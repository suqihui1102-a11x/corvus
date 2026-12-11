import { insideRoot, PersonalFileVersionError } from '../shared/personal-file.ts'
// 增量回填调度器与持久化游标管理（按时间窗倒序优先索引近期会话，后台限速回填存量）

import { homedir } from 'node:os'
import { collectPiFile, discoverPersonalFiles } from './pi'
import { collectLearningFile } from './learning'
import fs from 'node:fs'
import path from 'node:path'
import type { CollectorSourceStatus, CollectorStoreSink } from '../types'
import {
  collectAntigravityFile,
  DEFAULT_ANTIGRAVITY_BRAIN_DIR,
  discoverAntigravityFiles
} from './antigravity'
import {
  collectClaudeFile,
  DEFAULT_CLAUDE_PROJECTS_DIR,
  discoverClaudeFiles
} from './claude'
import {
  collectCodexFile,
  codexHeaderId,
  reserveCodexPath,
  HOT_HEADER_BYTES,
  TAIL_HASH_WINDOW_BYTES,
  DEFAULT_CODEX_ARCHIVED_DIR,
  DEFAULT_CODEX_SESSIONS_DIR,
  discoverCodexFiles,
  type DiscoveredFile,
  type FileCursor
} from './codex'
import type { ProjectResolver } from './project-resolver'

const DAY_MS = 86_400_000
const DEFAULT_INITIAL_BACKFILL_DAYS = 30
const DEFAULT_MAX_FILES_PER_TICK = 8
const DEFAULT_MAX_BYTES_PER_TICK = 8 * 1024 * 1024

interface PersistedCursorFile {
  version: 1
  indexGeneration?: string
  files: Record<string, FileCursor>
  sessionFiles: Record<string, string>
}

export interface CollectorManagerOptions {
  dataDir: string
  sink: CollectorStoreSink
  resolver: ProjectResolver
  codexSessionsDir?: string
  codexArchivedDir?: string
  piSessionsDir?: string
  notesDir?: string
  claudeProjectsDir?: string
  antigravityBrainDir?: string
  initialBackfillDays?: number
  maxFilesPerTick?: number
  maxBytesPerTick?: number
  maxLineBytes?: number
  now?: () => number
}

export interface CollectorTickResult {
  filesScanned: number
  recordsIndexed: number
  pendingFiles: number
}

export interface CollectorManagerStatus {
  backfill_paused: boolean
  backfill_progress: {
    completed_files: number
    total_files: number
    window_days: number
  }
  collectors: {
    pi: CollectorSourceStatus
    learning_note: CollectorSourceStatus
    codex: CollectorSourceStatus
    claude: CollectorSourceStatus
    antigravity: CollectorSourceStatus
  }
}

function inaccessible(error: unknown) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
}

export class CollectorManager {
  private readonly cursorsPath: string
  private readonly sink: CollectorStoreSink
  private readonly resolver: ProjectResolver
  private readonly codexSessionsDir: string
  private readonly codexArchivedDir: string
  private readonly piDir: string
  private notesDir: string
  private readonly claudeProjectsDir: string
  private readonly antigravityBrainDir: string
  private initialBackfillDays: number
  private readonly maxFilesPerTick: number
  private readonly maxBytesPerTick: number
  private readonly maxLineBytes?: number
  private readonly now: () => number

  private readonly cursors = new Map<string, FileCursor>()
  private readonly sessionFiles = new Map<string, string>()
  private readonly canonicalCodexFiles = new Map<string, string>()
  private pendingHeaders = new Map<string, { size: number; mtime: number; id: string }>()
  private readonly retryAfter = new Map<string, number>()
  private persistedIndexGeneration: string | undefined

  private cursorsDirty = false
  private hotFiles: DiscoveredFile[] = []
  private readonly directories = new Map<string, number>()
  private lastHotSync = -Infinity
  private readonly missingSince = new Map<string, number>()

  private backfillPaused = false
  private totalFiles = 0
  private completedFiles = 0
  private readonly sourceStatus: Record<DiscoveredFile['source'], CollectorSourceStatus> = {
    pi: { source: 'pi', files_scanned: 0, records_indexed: 0, pending_files: 0, last_scan_at: null, last_error: null },
    learning_note: { source: 'learning_note', files_scanned: 0, records_indexed: 0, pending_files: 0, last_scan_at: null, last_error: null },
    codex: {
      source: 'codex',
      files_scanned: 0,
      records_indexed: 0,
      pending_files: 0,
      last_scan_at: null,
      last_error: null
    },
    claude: {
      source: 'claude',
      files_scanned: 0,
      records_indexed: 0,
      pending_files: 0,
      last_scan_at: null,
      last_error: null
    },
    antigravity: {
      source: 'antigravity',
      files_scanned: 0,
      records_indexed: 0,
      pending_files: 0,
      last_scan_at: null,
      last_error: null
    }
  }

  constructor(options: CollectorManagerOptions) {
    this.cursorsPath = path.join(options.dataDir, '.index', 'cursors.json')
    this.sink = options.sink
    this.resolver = options.resolver
    this.codexSessionsDir = options.codexSessionsDir ?? DEFAULT_CODEX_SESSIONS_DIR
    this.codexArchivedDir = options.codexArchivedDir ?? DEFAULT_CODEX_ARCHIVED_DIR
    const explicitClaudeDir = options.claudeProjectsDir ?? process.env.CORVUS_CLAUDE_PROJECTS_DIR
    // 兼容仅覆盖 Codex 与 Antigravity 目录的隔离测试调用方，避免误扫宿主机 ~/.claude/projects
    const sandboxedWithoutClaude =
      explicitClaudeDir === undefined &&
      options.codexSessionsDir !== undefined &&
      options.antigravityBrainDir !== undefined
    const isolated = options.codexSessionsDir !== undefined && options.antigravityBrainDir !== undefined
    this.piDir = options.piSessionsDir ?? (isolated ? '' : path.join(homedir(), '.pi/agent/sessions'))
    this.notesDir = (options.notesDir ?? (process.env.CORVUS_NOTES_DIR?.trim() || '')).trim()
    this.claudeProjectsDir = sandboxedWithoutClaude
      ? ''
      : (explicitClaudeDir ?? DEFAULT_CLAUDE_PROJECTS_DIR)
    this.antigravityBrainDir = options.antigravityBrainDir ?? DEFAULT_ANTIGRAVITY_BRAIN_DIR
    this.initialBackfillDays = Math.max(1, options.initialBackfillDays ?? DEFAULT_INITIAL_BACKFILL_DAYS)
    this.maxFilesPerTick = Math.max(1, options.maxFilesPerTick ?? DEFAULT_MAX_FILES_PER_TICK)
    this.maxBytesPerTick = Math.max(64 * 1024, options.maxBytesPerTick ?? DEFAULT_MAX_BYTES_PER_TICK)
    this.maxLineBytes = options.maxLineBytes
    this.now = options.now ?? (() => Date.now())

    this.loadCursors()
    this.syncIndexGeneration()
  }

  /**
   * 执行单轮时间窗倒序增量扫描：
   * - 阶段 1：优先扫描最近 initialBackfillDays 天内变动的文件（按 mtime DESC）
   * - 阶段 2：在未暂停回填且非 recentOnly 时，按每轮文件数/字节上限限速回填历史文件
   */
  async runTick(opts: { recentOnly?: boolean } = {}): Promise<CollectorTickResult> {
    this.syncIndexGeneration()

    for (const file of this.sink.takeStalePersonalFiles?.() ?? []) {
      const cursor = this.cursors.get(file)
      if (cursor && !cursor.rejectedVersion) cursor.refreshRequested = true
    }
    const discovered = this.discoverAllFiles()
    for (const [file, retry] of this.retryAfter) if (retry <= this.now()) this.retryAfter.delete(file)
    const cutoffMs = this.now() - this.initialBackfillDays * DAY_MS

    const recentPending: DiscoveredFile[] = []
    const olderPending: DiscoveredFile[] = []

    for (const file of discovered) {
      if (!this.needsScan(file)) continue
      if (file.mtimeMs >= cutoffMs) {
        recentPending.push(file)
      } else {
        olderPending.push(file)
      }
    }

    recentPending.sort((a, b) => b.mtimeMs - a.mtimeMs)
    olderPending.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const includeOlder = !opts.recentOnly && !this.backfillPaused
    const queue = includeOlder ? [...recentPending, ...olderPending] : recentPending

    const result = this.scanFiles(queue, this.maxFilesPerTick, this.maxBytesPerTick)
    this.hotFiles = discovered.filter(file => file.source !== 'learning_note' && file.mtimeMs >= cutoffMs && this.cursors.has(file.filePath))
      .sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 12)
    this.directories.clear()
    for (const file of this.hotFiles) {
      const dir = path.dirname(file.filePath)
      try { this.directories.set(dir, fs.statSync(dir).mtimeMs) }
      catch (error) { if (!inaccessible(error)) throw error }
    }
    // 为归档移动预留下一轮发现与重定位的时间。
    const known = new Set(discovered.map(file => file.filePath))
    let pruned = false
    for (const key of this.cursors.keys()) {
      if (this.cursors.get(key)?.source === 'learning_note' && !known.has(key)) {
        const outsideNotes = !this.notesDir || !insideRoot(path.resolve(this.notesDir), path.resolve(key))
        if (outsideNotes) {
          this.sink.deleteRawRecordsForFile(key)
          this.cursors.delete(key)
          this.retryAfter.delete(key)
          pruned = true
          continue
        }
        try { fs.lstatSync(key) }
        catch (error) {
          if (!inaccessible(error)) throw error
          if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) {
            this.sink.deleteRawRecordsForFile(key)
            this.cursors.delete(key)
            this.retryAfter.delete(key)
            pruned = true
          }
        }
        continue
      }
      if (known.has(key) || fs.existsSync(key)) { this.missingSince.delete(key); continue }
      const since = this.missingSince.get(key) ?? this.now()
      if (this.now() - since < DAY_MS) this.missingSince.set(key, since)
      else {
        this.cursors.delete(key)
        for (const [session, file] of this.sessionFiles) if (file === key) this.sessionFiles.delete(session)
        this.missingSince.delete(key)
        pruned = true
      }
    }
    if (pruned || this.cursorsDirty) this.saveCursors()
    return { ...result, pendingFiles: this.recomputeProgress(discovered) }
  }

  syncHotFiles(budget: { maxFiles?: number; maxBytes?: number; maxMs?: number } = {}) {
    const now = this.now()
    if (now - this.lastHotSync < 2000) return { filesScanned: 0, recordsIndexed: 0 }
    this.lastHotSync = now
    const deadline = performance.now() + Math.min(50, budget.maxMs ?? 50)
    const files = new Map(this.hotFiles.map(file => [file.filePath, file]))
    for (const [dir, mtime] of this.directories) {
      if (performance.now() >= deadline) break
      try {
        const stat = fs.statSync(dir, { throwIfNoEntry: false })
        if (!stat || stat.mtimeMs === mtime) continue
        this.directories.set(dir, stat.mtimeMs)
        const sibling = this.hotFiles.find(file => path.dirname(file.filePath) === dir)!
        if (!sibling) continue
        if (sibling.source === 'antigravity') {
          const full = path.join(dir, 'transcript_full.jsonl')
          if (fs.existsSync(full)) {
            files.delete(path.join(dir, 'transcript.jsonl'))
            files.set(full, { ...sibling, filePath: full })
          }
          continue
        }
        // 只查看活跃目录的直接子文件，大目录中剩余的新文件由完整 tick 发现。
        const handle = fs.opendirSync(dir)
        try {
          for (let i = 0; i < 64 && performance.now() < deadline; i++) {
            const entry = handle.readSync()
            if (!entry) break
            if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.jsonl')) continue
            const filePath = path.join(dir, entry.name)
            if (!files.has(filePath)) files.set(filePath, { ...sibling, filePath })
          }
        } finally { handle.closeSync() }
      } catch (error) {
        if (!inaccessible(error)) throw error
      }
    }
    const candidates: DiscoveredFile[] = []
    for (const file of files.values()) {
      if (performance.now() >= deadline) break
      try {
        const st = fs.statSync(file.filePath, { throwIfNoEntry: false })
        if (st?.isFile()) candidates.push({ ...file, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs })
      } catch (error) {
        if (!inaccessible(error)) throw error
      }
    }
    this.hotFiles = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 12)
    return this.scanFiles(this.hotFiles.filter(file => this.needsScan(file)), Math.min(6, budget.maxFiles ?? 6),
      Math.min(512 * 1024, budget.maxBytes ?? 512 * 1024), deadline)
  }

  private scanFiles(queue: DiscoveredFile[], maxFiles: number, maxBytes: number, deadline = Infinity) {
    let filesScanned = 0
    let recordsIndexed = 0
    let bytesProcessed = 0
    const failedSources = new Set<DiscoveredFile['source']>()
    let attempted = 0
    const hot = Number.isFinite(deadline)

    for (const file of queue) {
      if (attempted >= maxFiles || performance.now() >= deadline) break
      if (bytesProcessed >= maxBytes) break

      // 热扫描同时计入首行探测、前后两次尾部校验以及换行探测的最大读量。
      if ((this.retryAfter.get(file.filePath) ?? -Infinity) > this.now()) continue
      const overhead = hot ? 2 * Math.min(file.size, HOT_HEADER_BYTES) + 2 * Math.min(file.size, TAIL_HASH_WINDOW_BYTES) + 2 : 0
      if (overhead >= maxBytes - bytesProcessed) continue
      const remainingBytes = Math.min(maxBytes - bytesProcessed - overhead, hot ? 64 * 1024 : Infinity)
      if (file.source === 'learning_note' && file.size <= maxBytes && file.size > remainingBytes) continue
      attempted++
      const status = this.sourceStatus[file.source]

      try {
        const scanCtx = {
          sink: this.sink,
          resolver: this.resolver,
          cursors: this.cursors,
          sessionFiles: this.sessionFiles,
          canonicalFiles: this.canonicalCodexFiles,
          archivedDir: this.codexArchivedDir,
          maxBytes: remainingBytes,
          strictBudget: hot,
          maxLineBytes: this.maxLineBytes
        }
        const res =
          file.source === 'codex'
            ? collectCodexFile(file, scanCtx)
            : file.source === 'claude'
              ? collectClaudeFile(file, scanCtx)
              : file.source === 'pi' ? collectPiFile(file, scanCtx, this.notesDir)
              : file.source === 'learning_note' ? collectLearningFile(file, scanCtx)
              : collectAntigravityFile(file, scanCtx)

        filesScanned += 1
        recordsIndexed += res.recordsIndexed
        bytesProcessed += overhead + res.bytesRead
        this.cursorsDirty = true

        status.files_scanned += 1
        status.records_indexed += res.recordsIndexed
        status.last_scan_at = this.now()
        this.retryAfter.delete(file.filePath)
        if (!failedSources.has(file.source)) status.last_error = null
      } catch (err) {
        if (err instanceof PersonalFileVersionError && (file.source === 'pi' || file.source === 'learning_note')) {
          bytesProcessed += overhead + err.bytesRead
          this.cursors.set(file.filePath, { offset: 0, firstLineHash: '', nextOrdinal: 0, ...this.cursors.get(file.filePath),
            filePath: file.filePath, source: file.source, mtimeMs: file.mtimeMs,
            rejectedVersion: [file.size, file.mtimeMs, file.ctimeMs].join('/') })
          this.cursorsDirty = true
        } else {
          bytesProcessed += Math.min(4096, Math.ceil(remainingBytes / 16))
          this.retryAfter.set(file.filePath, this.now() + 60_000)
        }
        failedSources.add(file.source)
        status.last_error = err instanceof Error ? err.message : String(err)
        status.last_scan_at = this.now()
      }
    }

    if (!hot && this.cursorsDirty) this.saveCursors()

    return { filesScanned, recordsIndexed }
  }

  /** 刷新 Orca 项目映射并立即执行一轮近期优先扫描 */
  async syncNow(): Promise<void> {
    const projects = await this.resolver.refreshFromHost()
    for (const meta of projects) {
      this.sink.upsertProjectMeta(meta)
    }
    await this.runTick({ recentOnly: this.backfillPaused })
  }

  pauseBackfill(): void {
    this.backfillPaused = true
  }

  resumeBackfill(): void {
    this.backfillPaused = false
  }

  isBackfillPaused(): boolean {
    return this.backfillPaused
  }

  /** 动态调整近期优先回填时间窗（天） */
  setInitialBackfillDays(days: number): void {
    if (typeof days === 'number' && Number.isFinite(days) && days >= 1) {
      this.initialBackfillDays = Math.trunc(days)
    }
  }

  /** 动态更新可选本地 Markdown 笔记目录（传空串停用笔记采集） */
  setNotesDir(dir: string): void {
    this.notesDir = dir.trim()
  }

  /** 清空内存与磁盘游标（供重建索引使用） */
  resetCursors(): void {
    this.retryAfter.clear()
    this.pendingHeaders.clear()
    this.canonicalCodexFiles.clear()
    this.hotFiles = []
    this.directories.clear()
    this.missingSince.clear()
    this.cursors.clear()
    this.sessionFiles.clear()
    this.persistedIndexGeneration = this.sink.getIndexGeneration?.()
    this.completedFiles = 0
    this.totalFiles = 0
    for (const key of ['codex', 'claude', 'antigravity', 'pi', 'learning_note'] as const) {
      this.sourceStatus[key].files_scanned = 0
      this.sourceStatus[key].records_indexed = 0
      this.sourceStatus[key].pending_files = 0
      this.sourceStatus[key].last_error = null
    }
    try {
      if (fs.existsSync(this.cursorsPath)) {
        fs.unlinkSync(this.cursorsPath)
      }
    } catch {
      // 忽略删除失败
    }
  }

  latestUsage(project: string) {
    let latest: FileCursor['usage']
    for (const c of this.cursors.values())
      if (c.projectSlug === project && c.usage && (!latest || c.usage.ts > latest.ts)) latest = c.usage
    return latest
  }

  getStatus(): CollectorManagerStatus {
    return {
      backfill_paused: this.backfillPaused,
      backfill_progress: {
        completed_files: this.completedFiles,
        total_files: this.totalFiles,
        window_days: this.initialBackfillDays
      },
      collectors: {
        pi: { ...this.sourceStatus.pi }, learning_note: { ...this.sourceStatus.learning_note },
        codex: { ...this.sourceStatus.codex },
        claude: { ...this.sourceStatus.claude },
        antigravity: { ...this.sourceStatus.antigravity }
      }
    }
  }

  private discoverAllFiles(): DiscoveredFile[] {
    const codexFiles = discoverCodexFiles(this.codexSessionsDir, this.codexArchivedDir)
    this.canonicalCodexFiles.clear()
    const headers: typeof this.pendingHeaders = new Map()
    for (const file of codexFiles) {
      const cursor = this.cursors.get(file.filePath)
      const cached = this.pendingHeaders.get(file.filePath)
      let id = cursor?.declaredSessionId
      if (!id) {
        id = cached && cached.size === file.size && cached.mtime === file.mtimeMs ? cached.id : codexHeaderId(file.filePath)
        headers.set(file.filePath, { size: file.size, mtime: file.mtimeMs, id })
      }
      reserveCodexPath(this.canonicalCodexFiles, id, file.filePath, this.codexArchivedDir)
    }
    this.pendingHeaders = headers
    const claudeFiles = discoverClaudeFiles(this.claudeProjectsDir)
    const agyFiles = discoverAntigravityFiles(this.antigravityBrainDir)
    return [...codexFiles, ...claudeFiles, ...agyFiles, ...discoverPersonalFiles(this.piDir, 'pi'),
      ...(this.notesDir ? discoverPersonalFiles(this.notesDir, 'learning_note') : [])]
  }

  private needsScan(file: DiscoveredFile): boolean {
    const cursor = this.cursors.get(file.filePath)
    if (!cursor) return true
    if (cursor.rejectedVersion) return cursor.rejectedVersion !== [file.size, file.mtimeMs, file.ctimeMs].join('/')
    if (cursor.refreshRequested || cursor.offset !== file.size) return true
    if (cursor.mtimeMs !== file.mtimeMs || (file.source === 'pi' || file.source === 'learning_note') && file.ctimeMs !== cursor.ctimeMs) return true
    return false
  }

  private isFileCompleted(file: DiscoveredFile): boolean {
    const cursor = this.cursors.get(file.filePath)
    if (!cursor) return false
    return cursor.offset >= file.size
  }

  private recomputeProgress(discovered: DiscoveredFile[]): number {
    this.totalFiles = discovered.length
    let completed = 0
    for (const status of Object.values(this.sourceStatus)) status.pending_files = 0
    for (const file of discovered) {
      if (this.isFileCompleted(file)) completed++
      else this.sourceStatus[file.source].pending_files++
    }
    this.completedFiles = completed
    return discovered.length - completed
  }

  /** 校验 cursors.json 与当前 SQLite index_generation 是否一致；若外部删库/重建则清空陈旧游标 */
  private syncIndexGeneration(): void {
    const currentGen = this.sink.getIndexGeneration?.()
    if (!currentGen) return
    if (this.persistedIndexGeneration === currentGen) return

    const hasExistingCursorState =
      this.cursors.size > 0 ||
      this.sessionFiles.size > 0 ||
      this.persistedIndexGeneration !== undefined ||
      fs.existsSync(this.cursorsPath)

    if (hasExistingCursorState) {
      this.cursors.clear()
      this.sessionFiles.clear()
      this.persistedIndexGeneration = currentGen
      this.saveCursors()
      return
    }

    this.persistedIndexGeneration = currentGen
  }

  private loadCursors(): void {
    try {
      if (!fs.existsSync(this.cursorsPath)) return
      const raw = fs.readFileSync(this.cursorsPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedCursorFile>
      if (typeof parsed.indexGeneration === 'string' && parsed.indexGeneration.length > 0) {
        this.persistedIndexGeneration = parsed.indexGeneration
      }
      if (parsed.files && typeof parsed.files === 'object') {
        for (const [filePath, cursor] of Object.entries(parsed.files)) {
          if (cursor && typeof cursor.offset === 'number') {
            this.cursors.set(filePath, cursor)
          }
        }
      }
      if (parsed.sessionFiles && typeof parsed.sessionFiles === 'object') {
        for (const [k, v] of Object.entries(parsed.sessionFiles)) {
          if (typeof v === 'string') {
            this.sessionFiles.set(k, v)
          }
        }
      }
    } catch {
      // 游标文件损坏时安全清空重来，避免阻塞采集
      this.cursors.clear()
      this.sessionFiles.clear()
      this.persistedIndexGeneration = undefined
    }
  }

  private saveCursors(): void {
    const dir = path.dirname(this.cursorsPath)
    fs.mkdirSync(dir, { recursive: true })
    const payload: PersistedCursorFile = {
      version: 1,
      ...(this.persistedIndexGeneration ? { indexGeneration: this.persistedIndexGeneration } : {}),
      files: Object.fromEntries(this.cursors.entries()),
      sessionFiles: Object.fromEntries(this.sessionFiles.entries())
    }
    const tmpPath = `${this.cursorsPath}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600, flag: 'wx' })
      fs.renameSync(tmpPath, this.cursorsPath)
      this.cursorsDirty = false
    } finally { fs.rmSync(tmpPath, { force: true }) }
  }
}
