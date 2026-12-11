// Claude Code L0 JSONL 采集器（~/.claude/projects）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractClaudeSessionMeta, parseClaudeLine } from '../shared/raw-line'
import type { CollectorStoreSink, RawRecordInput } from '../types'
import {
  HOT_HEADER_BYTES,
  readFirstLineInfo,
  scanJsonlFileIncremental,
  type DiscoveredFile,
  type FileCursor,
  type SingleFileCollectResult
} from './codex'
import type { ProjectResolver } from './project-resolver'

export const DEFAULT_CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects')

const MAX_DISCOVERY_DEPTH = 3
const UPSERT_BATCH_SIZE = 200

/**
 * 发现 ~/.claude/projects 下的 Claude Code 会话 JSONL 文件：
 * - 最大递归深度为 3（兼容 <project>/<session>.jsonl 及 <project>/<session>/subagents/<agent>.jsonl）
 * - 跳过隐藏目录/文件与符号链接环路，仅采集 .jsonl 文件
 */
export function discoverClaudeFiles(projectsDir = DEFAULT_CLAUDE_PROJECTS_DIR): DiscoveredFile[] {
  const results: DiscoveredFile[] = []
  if (!projectsDir) return results

  const visitedDirs = new Set<string>()

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DISCOVERY_DEPTH) return

    let canonicalDir: string
    try {
      canonicalDir = fs.realpathSync(dir)
    } catch {
      return
    }
    if (visitedDirs.has(canonicalDir)) return
    visitedDirs.add(canonicalDir)

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(dir, entry.name)

      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      let stat: fs.Stats | null = null

      if (entry.isSymbolicLink()) {
        try {
          stat = fs.statSync(fullPath)
          isDir = stat.isDirectory()
          isFile = stat.isFile()
        } catch {
          // 跳过失效符号链接
          continue
        }
      }

      if (isDir) {
        if (depth < MAX_DISCOVERY_DEPTH) {
          walk(fullPath, depth + 1)
        }
      } else if (isFile && entry.name.endsWith('.jsonl')) {
        try {
          const st = stat ?? fs.statSync(fullPath)
          results.push({
            source: 'claude',
            filePath: fullPath,
            mtimeMs: st.mtimeMs,
            size: st.size
          })
        } catch {
          // 文件可能在扫描间隙被移动或删除，静默跳过
        }
      }
    }
  }

  walk(projectsDir, 0)
  return results
}

function fallbackClaudeSessionId(filePath: string): string {
  return path.basename(filePath, '.jsonl')
}

function peekClaudeHeaderMeta(filePath: string, strictBudget?: boolean): { sessionId: string | null; cwd: string | null } {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    const { text } = readFirstLineInfo(fd, stat.size, strictBudget ? HOT_HEADER_BYTES : undefined)
    const meta = extractClaudeSessionMeta(text)
    return {
      sessionId: meta?.session_id ?? null,
      cwd: meta?.cwd ?? null
    }
  } catch {
    return { sessionId: null, cwd: null }
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

export interface ClaudeScanContext {
  sink: CollectorStoreSink
  resolver: ProjectResolver
  cursors: Map<string, FileCursor>
  sessionFiles: Map<string, string>
  maxBytes?: number
  strictBudget?: boolean
  maxLineBytes?: number
}

function qualifyClaudeSessionId(rawSessionId: string, filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.includes('/subagents/')) {
    const stem = fallbackClaudeSessionId(filePath)
    return rawSessionId === stem ? `sub:${stem}` : `${rawSessionId}:sub:${stem}`
  }
  return rawSessionId
}

/**
 * 增量采集单个 Claude Code JSONL 会话文件：
 * - 复用精确 UTF-8 字节扫描器，支持文件重定位、截断重建与分批写入
 * - 为 subagents/ 子代理日志构造独立 session_id，且仅在旧文件已不存在时才迁移游标，防止主/子日志互删
 * - 真实 Claude 日志前 1~2 行常为不含 cwd 的 queue-operation，当后续行出现 cwd 时自动回填历史 null 行
 */
export function collectClaudeFile(
  file: DiscoveredFile,
  ctx: ClaudeScanContext
): SingleFileCollectResult {
  let existingCursor = ctx.cursors.get(file.filePath)
  let sessionId = existingCursor?.sessionId ?? null
  let cwd = existingCursor?.cwd ?? null
  let relocated = false

  if (!existingCursor) {
    const header = peekClaudeHeaderMeta(file.filePath, ctx.strictBudget)
    sessionId = qualifyClaudeSessionId(header.sessionId ?? fallbackClaudeSessionId(file.filePath), file.filePath)
    cwd = header.cwd

    const sessionKey = `claude:${sessionId}`
    const prevPath = ctx.sessionFiles.get(sessionKey)
    if (prevPath && prevPath !== file.filePath) {
      if (!fs.existsSync(prevPath)) {
        ctx.sink.relocateSessionFile('claude', sessionId, file.filePath)
        relocated = true
        const prevCursor = ctx.cursors.get(prevPath)
        if (prevCursor) {
          existingCursor = {
            ...prevCursor,
            filePath: file.filePath
          }
          cwd = cwd ?? prevCursor.cwd ?? null
          ctx.cursors.delete(prevPath)
        }
      } else {
        // 两个并存文件携带相同 sessionId 时追加文件名区分，绝不互相覆盖
        const stem = fallbackClaudeSessionId(file.filePath)
        sessionId = `${sessionId}:file:${stem}`
      }
    }
  } else if (!sessionId) {
    const header = peekClaudeHeaderMeta(file.filePath, ctx.strictBudget)
    sessionId = qualifyClaudeSessionId(header.sessionId ?? fallbackClaudeSessionId(file.filePath), file.filePath)
    cwd = cwd ?? header.cwd
  }

  const scan = scanJsonlFileIncremental(file.filePath, existingCursor, {
    maxBytes: ctx.maxBytes,
    strictBudget: ctx.strictBudget,
    maxLineBytes: ctx.maxLineBytes
  })

  if (scan.reset) {
    ctx.sink.deleteRawRecordsForFile(file.filePath)
    cwd = null
  }

  // 第一遍先提取本批最早出现的 sessionId 与 cwd，避免前几行 queue-operation 缺少 cwd 时丢失归属
  let rawMetaSessionId: string | null = null
  for (const row of scan.lines) {
    const meta = extractClaudeSessionMeta(row.lineText)
    if (meta) {
      if (!rawMetaSessionId && meta.session_id) rawMetaSessionId = meta.session_id
      if (!cwd && meta.cwd) cwd = meta.cwd
    }
  }
  if (rawMetaSessionId && !existingCursor?.sessionId) {
    sessionId = qualifyClaudeSessionId(rawMetaSessionId, file.filePath)
  }

  let finalSessionId = sessionId ?? qualifyClaudeSessionId(fallbackClaudeSessionId(file.filePath), file.filePath)
  let sessionKey = `claude:${finalSessionId}`
  const knownPath = ctx.sessionFiles.get(sessionKey)
  if (knownPath && knownPath !== file.filePath && !relocated) {
    if (!fs.existsSync(knownPath)) {
      ctx.sink.relocateSessionFile('claude', finalSessionId, file.filePath)
      relocated = true
      ctx.cursors.delete(knownPath)
    } else {
      const stem = fallbackClaudeSessionId(file.filePath)
      finalSessionId = `${finalSessionId}:file:${stem}`
      sessionKey = `claude:${finalSessionId}`
    }
  }
  ctx.sessionFiles.set(sessionKey, file.filePath)

  const prevCursorProject = scan.reset ? null : (existingCursor?.projectSlug ?? null)
  const overrideProject = ctx.sink.getSessionProjectOverride('claude', finalSessionId)
  const resolveProject = (currentCwd: string | null, fallbackSlug: string | null): string | null =>
    overrideProject ??
    ctx.resolver.resolveBySessionId(finalSessionId) ??
    ctx.resolver.resolveForCwd(currentCwd, finalSessionId) ??
    fallbackSlug

  let projectSlug = resolveProject(cwd, prevCursorProject)

  let recordsIndexed = 0
  let batch: RawRecordInput[] = []

  const flushBatch = (): void => {
    if (batch.length === 0) return
    recordsIndexed += ctx.sink.upsertRawRecords(batch)
    batch = []
  }

  for (const row of scan.lines) {
    const meta = extractClaudeSessionMeta(row.lineText)
    if (meta?.cwd) {
      cwd = meta.cwd
    }
    const parsed = parseClaudeLine(row.lineText, row.lineIndex)
    if (!parsed) continue

    const effectiveProject = resolveProject(cwd, projectSlug)
    if (projectSlug === null && effectiveProject !== null) {
      projectSlug = effectiveProject
    }

    batch.push({
      source_kind: 'claude',
      session_id: finalSessionId,
      project_slug: effectiveProject,
      ordinal: parsed.ordinal,
      role: parsed.role,
      ts: parsed.ts || Math.trunc(file.mtimeMs),
      file_path: file.filePath,
      byte_offset: row.byteOffset,
      byte_len: row.byteLen,
      preview: parsed.preview,
      index_text: parsed.text
    })

    if (batch.length >= UPSERT_BATCH_SIZE) {
      flushBatch()
    }
  }

  flushBatch()

  // 当 cwd 在后续批次才出现（此前游标归属为 null）且无人工覆盖时，回填该会话先前索引为 null 的行
  if (overrideProject === null && prevCursorProject === null && projectSlug !== null) {
    ctx.sink.backfillSessionProjectIfNull?.('claude', finalSessionId, projectSlug)
  }

  const nextCursor: FileCursor = {
    source: 'claude',
    filePath: file.filePath,
    offset: scan.newOffset,
    firstLineHash: scan.firstLineHash,
    tailHash: scan.tailHash,
    mtimeMs: scan.mtimeMs,
    nextOrdinal: scan.nextOrdinal,
    awaitingNewline: scan.awaitingNewline,
    skippingOversizedLine: scan.skippingOversizedLine,
    sessionId: finalSessionId,
    cwd,
    projectSlug
  }
  ctx.cursors.set(file.filePath, nextCursor)

  return {
    recordsIndexed,
    bytesRead: scan.bytesRead,
    cursor: nextCursor,
    relocated,
    reset: scan.reset
  }
}
