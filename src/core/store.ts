import { openPersonalFile, noteSession, readNoteBytes, MAX_NOTE_BYTES, MAX_NOTE_SECTION_BYTES } from '../shared/personal-file.ts'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, truncateSync, writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { AdmissionRejected, evaluateMemoryAdmission } from './admission.ts'
import { CandidateProjection, type CandidateFilter } from './candidates.ts'
import type { CandidateDecision, GroundTruthInput, MemoryCandidate, MemoryCreatePayload } from '../types.ts'
import { FrontierStore } from '../feishu/frontier.ts'
import { TaskStore } from '../tasks/store.ts'
import { DatabaseSync } from 'node:sqlite'
import { isSafeSlug, clipUtf8, EntityStore } from './entities.ts'
import { formatEntityRef, formatKbRef, formatRawRef, isFeishuRef, parseRef } from '../types.ts'
import type {
  DreamingPublication, CollectorStoreSink, FeishuRawMessage, EntityContextResponse, EntityKind, KbEntity, L0ContextResponse, L1ContextResponse, MemoryAuthority, MemoryCommitInput,
  MemoryCommitResult, MemoryEvent, MemoryEventActor, MemoryItem, MemoryStatus, ProjectListItem,
  ProjectMeta, RawRecord, RawRecordInput, RecentSessionSummary, SearchHit, SearchQuery, SearchResponse, SourceKind,
  UnassignedSessionSummary, UpsertRawOptions
} from '../types.ts'
import { PERSONAL_PROJECT_SLUG } from '../types.ts'
import { type MeetingLine, type ParsedRawLine, makePreview, meetingSession, parseMeetingLine, parseFeishuLine, parseRawJsonlLine } from '../shared/raw-line.ts'
import { buildFtsQuery, buildIndexTokens, buildRelaxedFtsQuery, foldText } from './ngram.ts'

const ftsSchema = `USING fts5(tokens, content='', contentless_delete=1, tokenize="ascii tokenchars '_-./:#@$'")`
const kbSchema = `
  CREATE TABLE IF NOT EXISTS kb_items (
    id TEXT PRIMARY KEY, project_slug TEXT, kind TEXT NOT NULL, authority TEXT NOT NULL,
    status TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, text TEXT NOT NULL, reason TEXT, source_identity TEXT
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts ${ftsSchema};
`
const entitySchema = `
  CREATE TABLE IF NOT EXISTS kb_entities (
    key TEXT PRIMARY KEY, kind TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, project_slugs TEXT NOT NULL,
    external_ref TEXT, updated_at INTEGER NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS kb_entities_fts ${ftsSchema};
`
type EntityRow = Omit<KbEntity, 'project_slugs' | 'updated_at'> & { project_slugs: string; updated_at: number }
function indexedEntity(row: EntityRow): KbEntity {
  return { kind: row.kind, slug: row.slug, name: row.name, project_slugs: JSON.parse(row.project_slugs),
    summary: row.summary, external_ref: row.external_ref, updated_at: new Date(row.updated_at).toISOString() }
}

function entityText(entity: KbEntity, body: string) {
  return [formatEntityRef(entity.kind, entity.slug), entity.name, entity.summary, entity.external_ref, body].join('\n')
}

const authorityWeight = { user_decided: 5, verified_result: 4, agent_reported: 3 }

function validProjectDirectory(slug: unknown): slug is string {
  return typeof slug === 'string' && !!slug.trim() && slug !== '.' && slug !== '..' &&
    !/[/\\#\x00-\x1f]/.test(slug) && Buffer.byteLength(slug) <= 255
}

function validSlug(slug: string | undefined): asserts slug is string {
  if (!validProjectDirectory(slug)) throw new Error('Invalid project_slug')
}

function atomicWrite(path: string, data: string, onlyIfMissing = false) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
    if (onlyIfMissing) {
      try { linkSync(tmp, path) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    } else renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function boundedInt(value: number | undefined, fallback: number, min: number, max: number) {
  return typeof value === 'number' && !Number.isNaN(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback
}

function kbText(item: MemoryItem) {
  return [item.text, item.reason ?? '', ...item.tags].join(' ')
}


export { clipUtf8 } from './entities.ts'

export function escapeHistoryBody(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function escapeHistory(text: string): string {
  return escapeHistoryBody(text).replaceAll('"', '&quot;')
}

const CURRENT_SCHEMA_VERSION = '2'
const rawSchema = `
  CREATE TABLE IF NOT EXISTS raw_records (
    id INTEGER PRIMARY KEY, source_kind TEXT NOT NULL, session_id TEXT NOT NULL, project_slug TEXT,
    personal_root TEXT, section_hash TEXT, source_identity TEXT, ordinal INTEGER NOT NULL, role TEXT NOT NULL, ts INTEGER NOT NULL, file_path TEXT NOT NULL,
    byte_offset INTEGER NOT NULL, byte_len INTEGER NOT NULL, preview TEXT NOT NULL,
    UNIQUE(source_kind, session_id, ordinal)
  );
  CREATE INDEX IF NOT EXISTS idx_raw_ts ON raw_records(ts DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_raw_project_ts ON raw_records(project_slug, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_raw_session ON raw_records(source_kind, session_id, ordinal);
  CREATE INDEX IF NOT EXISTS idx_raw_file_path ON raw_records(file_path);
  CREATE VIRTUAL TABLE IF NOT EXISTS raw_fts ${ftsSchema};
`

export class CorvusStore implements CollectorStoreSink {
  private readonly noteVersions = new Map<string, string>()
  private readonly stalePersonalFiles = new Set<string>()
  takeStalePersonalFiles() {
    const files = [...this.stalePersonalFiles]
    this.stalePersonalFiles.clear()
    return files
  }

  private readRaw(row: RawRecord, files?: Map<string, number>): (ParsedRawLine & { meeting?: MeetingLine; message?: FeishuRawMessage }) | null {
    const personal = row.source_kind === 'pi' || row.source_kind === 'learning_note'
    if (personal) files = undefined
    let fd: number | undefined
    try {
      fd = files?.get(row.file_path)
      if (fd === undefined) {
        fd = personal ? openPersonalFile(row.file_path, row.personal_root) : openSync(row.file_path, 'r')
        if (files && files.size >= 16) {
          const [path, oldest] = files.entries().next().value!
          files.delete(path)
          closeSync(oldest)
        }
        files?.set(row.file_path, fd)
      }
      if (row.source_kind === 'learning_note') {
        const stat = fstatSync(fd, { bigint: true })
        if (row.byte_len > MAX_NOTE_SECTION_BYTES || stat.size > BigInt(MAX_NOTE_BYTES)) {
          this.stalePersonalFiles.add(row.file_path)
          return null
        }
        const version = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, row.session_id].join('/')
        if (this.noteVersions.get(row.file_path) !== version) {
          if (noteSession(row.file_path, readNoteBytes(fd, MAX_NOTE_BYTES)) !== row.session_id) {
            this.stalePersonalFiles.add(row.file_path)
            return null
          }
          if (this.noteVersions.size >= 128) this.noteVersions.delete(this.noteVersions.keys().next().value!)
          this.noteVersions.set(row.file_path, version)
        }
      }
      const bytes = Buffer.allocUnsafe(row.byte_len)
      let read = 0
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, row.byte_offset + read)
        if (!n) return null
        read += n
      }
      if (row.source_kind === 'learning_note' && row.section_hash !== createHash('sha256').update(bytes).digest('hex')) {
        this.stalePersonalFiles.add(row.file_path)
        return null
      }
      const line = bytes.toString('utf8')
      if (row.source_kind === 'feishu_meeting') {
        const parsed = parseMeetingLine(line)
        const m = parsed?.meeting
        return m && m.ordinal === row.ordinal && m.source_identity === row.source_identity &&
          meetingSession(m.source_identity, m.minute_token) === row.session_id ? parsed : null
      }
      const isChat = row.source_kind === 'feishu_msg' || row.source_kind === 'feishu_feed'
      const feishu = isChat ? parseFeishuLine(line, row.ordinal) : null
      if (feishu?.message && feishu.message.chat_id !== row.session_id) return null
      if (row.source_kind === 'feishu_feed' && feishu?.source_identity !== row.source_identity) return null
      const parsed = isChat ? feishu : parseRawJsonlLine(row.source_kind, line, row.ordinal)
      if (!parsed || parsed.ordinal !== row.ordinal) return null
      // 旧索引把纯工具调用记录成模型发言，回读时按原始结构重新分类。
      const legacyCall = row.source_kind === 'antigravity' && parsed.role === 'tool_call' &&
        (row.role === 'assistant' || row.role === 'tool_result')
      return parsed.role === row.role || legacyCall ? parsed : null
    } catch (error) {
      if (personal) { this.stalePersonalFiles.add(row.file_path); return null }
      if (['ELOOP', 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null
      throw error
    } finally {
      if (!files && fd !== undefined) closeSync(fd)
    }
  }
  readonly dataDir: string
  private readonly db: DatabaseSync
  readonly triageMetrics = new Map<string, import('../types.ts').TriageMetric>()
  appendTriageMetric(metric: import('../types.ts').TriageMetric) {
    this.ensureReady()
    const key = JSON.stringify([metric.triage_id, metric.action])
    if (!this.triageMetrics.has(key))
      this.append({ event_id: randomUUID(), type: 'triage.metric', ts: metric.ts, payload: metric, actor: 'system' })
  }

  readonly outboundAudits = new Map<string, Extract<MemoryEvent, { type: 'outbound.audit' }>>()
  private readonly ledger: string
  private readonly projectsDir: string
  private readonly items = new Map<string, MemoryItem>()
  private readonly activity = new Map<string, { ts: number; delta: number; eliminated: boolean }[]>()
  private readonly summaries = new Map<string, string>()
  private readonly overrides = new Map<string, string | null>()
  private readonly metadata = new Map<string, ProjectMeta>()
  private readonly entityStore: EntityStore
  private readonly unsubscribeEntities: () => void
  private readonly feeds = new Map<string, import('../feishu/feed.ts').FeedItem>()
  feedItem(id: string, identity: string | null) {
    this.ensureReady()
    const item = this.feeds.get(id)
    return item && identity && item.source_identity === identity ?
      { ...structuredClone(item), grade: this.tasks.hasItemKey(id) ? 'P0' as const : item.grade } : null
  }
  listFeed(identity: string | null, grade?: string, limit = 30, since = -Infinity, until = Infinity) {
    this.ensureReady()
    return [...this.feeds.values()].filter(i => i.source_identity === identity &&
        (!grade || (this.tasks.hasItemKey(i.id) ? 'P0' : i.grade) === grade) &&
        Date.parse(i.updated_at) >= since && Date.parse(i.updated_at) < until)
      .sort((a,b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
      .slice(0, limit).map(i => this.feedItem(i.id, identity)!)
      .map(({ source_refs, ...item }) => ({ ...item, source_refs: source_refs.slice(0,6), source_groups: item.source_groups.slice(0,10) }))
  }
  deferredLearning(identity: string) {
    this.ensureReady()
    return [...this.feeds.values()].filter(i => i.source_identity === identity && i.model_grade === 'P0' && !this.tasks.hasItemKey(i.id))
      .sort((a,b) => a.updated_at.localeCompare(b.updated_at)).map(i => i.id)
  }
  saveFeed(item: import('../feishu/feed.ts').FeedItem) {
    this.append({ ...this.stamp(), actor: 'system', type: 'feed.upsert', payload: item })
  }
  private readonly candidates = new CandidateProjection()
  private readonly frontierProjection = new FrontierStore(e => { this.append(e) }, (ref, identity) => {
    if (/^(codex|claude|antigravity|pi|learning_note|feishu_msg|feishu_meeting|feishu_feed|kb|entity):/i.test(ref.trimStart()))
      this.getContext(ref, 0, 0, { source_identity: identity })
  })
  get frontier() { this.ensureReady(); return this.frontierProjection }
  private readonly taskProjection = new TaskStore(e => { this.append(e) }, slug => this.requireProjectSlug(slug))
  get tasks() { this.ensureReady(); return this.taskProjection }
  private batch?: { touched: Set<string>; projects: Set<string> }
  private readonly publications = new Map<string, DreamingPublication>()
  private readonly summaryBaselines = new Map<string, string | undefined>()
  private deferredSummaries?: Map<string, string>
  private needsReplay = false
  private entitiesDirty = false
  private ledgerNeedsNewline = false

  private readonly searches = new Map<string, {
    key: string; now: number; table: number; after?: [number, number]; hits: SearchHit[]; relaxed: boolean
  }>()
  private readonly scanBudget: { maxScanRows?: number; maxScanMs?: number }

  constructor(dataDir: string, scanBudget: { maxScanRows?: number; maxScanMs?: number } = {}) {
    this.scanBudget = scanBudget
    this.dataDir = dataDir
    this.entityStore = new EntityStore(dataDir)
    this.projectsDir = join(dataDir, 'kb', 'projects')
    this.ledger = join(dataDir, 'events.jsonl')
    mkdirSync(this.projectsDir, { recursive: true })
    mkdirSync(join(dataDir, '.index'), { recursive: true })
    const config = join(dataDir, 'config.json')
    if (!existsSync(config)) {
      atomicWrite(
        config,
        JSON.stringify(
          {
            schema_version: Number(CURRENT_SCHEMA_VERSION),
            settings_source: 'orca-plugin-settings',
            note: 'Runtime settings live in Orca Plugin Settings; events.jsonl and kb/ are SSOT.'
          },
          null,
          2
        ) + '\n'
      )
    } else {
      // 升级旧版数据目录时剔除已废弃且不生效的运行配置键，同时保留用户的其他自定义键
      try {
        const existingCfg = JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>
        if (existingCfg && typeof existingCfg === 'object' && !Array.isArray(existingCfg)) {
          const deprecatedKeys = ['mcpPort', 'initialBackfillDays', 'autoIndexEnabled']
          if (existingCfg.schema_version !== Number(CURRENT_SCHEMA_VERSION) || deprecatedKeys.some((k) => Object.hasOwn(existingCfg, k))) {
            const migrated: Record<string, unknown> = { ...existingCfg }
            for (const k of deprecatedKeys) delete migrated[k]
            migrated.schema_version = Number(CURRENT_SCHEMA_VERSION)
            migrated.settings_source = 'orca-plugin-settings'
            atomicWrite(config, JSON.stringify(migrated, null, 2) + '\n')
          }
        }
      } catch {
        // 保留无法解析的自定义文件，不阻断启动
      }
    }
    closeSync(openSync(this.ledger, 'a', 0o600))
    this.db = new DatabaseSync(join(dataDir, '.index', 'fts.db'))
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS meta_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `)
      const versionRow = this.db.prepare("SELECT value FROM meta_kv WHERE key='schema_version'").get() as
        | { value?: string }
        | undefined
      const schemaMismatch =
        versionRow !== undefined && versionRow.value !== CURRENT_SCHEMA_VERSION
      if (schemaMismatch) {
        // 派生索引 schema 版本不匹配时自动清空重建，并轮换 index_generation 触发采集游标重置
        this.transaction(() => {
          this.db.exec('DROP TABLE IF EXISTS raw_fts; DROP TABLE IF EXISTS raw_records; DROP TABLE IF EXISTS kb_fts; DROP TABLE IF EXISTS kb_items; DROP TABLE IF EXISTS kb_entities_fts; DROP TABLE IF EXISTS kb_entities;')
          this.db.exec(rawSchema)
          this.db.prepare("INSERT OR REPLACE INTO meta_kv VALUES ('schema_version', ?)").run(CURRENT_SCHEMA_VERSION)
          this.db.prepare("INSERT OR REPLACE INTO meta_kv VALUES ('index_generation', ?)").run(randomUUID())
        })
      } else {
        this.db.exec(rawSchema)
        this.db.prepare("INSERT OR IGNORE INTO meta_kv VALUES ('schema_version', ?)").run(CURRENT_SCHEMA_VERSION)
        this.db.prepare("INSERT OR IGNORE INTO meta_kv VALUES ('index_generation', ?)").run(randomUUID())
      }
      if (!this.db.prepare('PRAGMA table_info(raw_records)').all().some(col => col.name === 'source_identity'))
        this.db.exec('ALTER TABLE raw_records ADD COLUMN source_identity TEXT')
      if (!this.db.prepare('PRAGMA table_info(raw_records)').all().some(col => col.name === 'personal_root')) {
        this.transaction(() => {
          this.db.exec('ALTER TABLE raw_records ADD COLUMN personal_root TEXT; ALTER TABLE raw_records ADD COLUMN section_hash TEXT')
          if (this.db.prepare("SELECT 1 FROM raw_records WHERE source_kind IN ('pi','learning_note') LIMIT 1").get())
            this.db.prepare("UPDATE meta_kv SET value=? WHERE key='index_generation'").run(randomUUID())
        })
      }
      for (const dir of readdirSync(this.projectsDir, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue
        const path = join(this.projectsDir, dir.name, 'meta.json')
        if (existsSync(path)) this.metadata.set(dir.name, JSON.parse(readFileSync(path, 'utf8')))
      }
      this.replay(false)
      this.db.exec(entitySchema)
      this.syncEntities(this.entityStore.entriesWithMarkdown())
      this.unsubscribeEntities = this.entityStore.onChange(({ kind, slug, entity, markdown }) => {
        try {
          if (entity) this.upsertEntityIndex(entity, markdown)
          else this.deleteEntityIndex(kind, slug)
        } catch (error) {
          this.entitiesDirty = true
          throw error
        }
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private transaction<T>(fn: () => T): T {
    this.searches.clear()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private requireItem(id: string): MemoryItem {
    const item = this.items.get(id)
    if (!item) throw new Error('Memory not found: ' + id)
    return item
  }

  assertMemoryVisible(id: string, identity: string | null) {
    this.ensureReady()
    const owner = this.requireItem(id).source_identity
    if (owner && owner !== identity) throw new Error('当前账号无此记忆')
  }

  private projectCaseConflict(slug: string) {
    validSlug(slug)
    const names = readdirSync(this.projectsDir)
    return !names.includes(slug) && names.some(name => name.toLowerCase() === slug.toLowerCase())
  }

  private checkProjectDirectory(slug: string) {
    if (this.projectCaseConflict(slug)) throw new Error('project_slug 大小写与已有目录冲突')
  }

  private projectDir(slug: string) {
    this.checkProjectDirectory(slug)
    const path = join(this.projectsDir, slug)
    mkdirSync(path, { recursive: true })
    return path
  }

  private materialize(slug: string, replay = false) {
    const dir = this.projectDir(slug)
    const lines: string[] = []
    for (const item of this.items.values()) {
      if (item.project === slug) lines.push(JSON.stringify(item) + '\n')
    }
    const file = join(dir, 'memory.jsonl')
    const body = lines.join('')
    if (!replay || !existsSync(file) || readFileSync(file, 'utf8') !== body) atomicWrite(file, body)
  }

  private indexItem(item: MemoryItem) {
    const old = this.db.prepare('SELECT rowid FROM kb_items WHERE id=?').get(item.id)
    if (old) this.db.prepare('DELETE FROM kb_fts WHERE rowid=?').run(old.rowid)
    const row = this.db.prepare(`INSERT INTO kb_items VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, authority=excluded.authority,
      pinned=excluded.pinned, updated_at=excluded.updated_at RETURNING rowid`).get(
      item.id, item.project, item.kind, item.authority, item.status, Number(item.pinned),
      Date.parse(item.updated_at), item.text, item.reason, item.source_identity ?? null
    )!
    this.db.prepare('INSERT INTO kb_fts(rowid,tokens) VALUES (?,?)').run(row.rowid, buildIndexTokens(kbText(item)))
  }

  private recordActivity(project: string, event: MemoryEvent, delta: number, retired: boolean) {
    const ts = Date.parse(event.ts)
    const cutoff = Date.now() - 600_000
    const eliminated = retired && event.actor !== 'panel'
    if (ts < cutoff || (!delta && !eliminated)) return
    const recent = this.activity.get(project) ?? []
    if (recent.length && recent[0].ts < cutoff) {
      const start = recent.findIndex(e => e.ts >= cutoff)
      recent.splice(0, start < 0 ? recent.length : start)
    }
    recent.push({ ts, delta, eliminated })
    this.activity.set(project, recent)
  }

  eliminationStats(project: string, proposed: number) {
    this.ensureReady()
    const cutoff = Date.now() - 600_000
    let active = 0
    if (this.batch) {
      for (const item of this.items.values()) if (item.project === project && item.status === 'active') active++
    } else {
      active = Number(this.db.prepare("SELECT count(*) AS n FROM kb_items WHERE project_slug=? AND status='active'").get(project)!.n)
    }
    let opening = active
    let beforeFirst = active
    let eliminations = 0
    // 反向撤销窗口内的净活跃变动。普通新增 +1，归档 -1，一换一为 0。
    const activity = this.activity.get(project) ?? []
    for (let i = activity.length - 1; i >= 0; i--) {
      const event = activity[i]
      if (event.ts < cutoff) continue
      opening -= event.delta
      if (event.eliminated) {
        eliminations++
        beforeFirst = opening
      }
    }
    // 窗口起点尚无活跃条目时，以首次实际淘汰前的存量为基数。
    const total_active = opening || beforeFirst
    const proposed_eliminations = proposed + eliminations
    const elimination_ratio = total_active ? proposed_eliminations / total_active : 0
    const tripped = proposed > 0 && proposed_eliminations >= 3 && elimination_ratio >= 0.25
    return { total_active, proposed_eliminations, elimination_ratio, tripped,
      reason: tripped ? `10 分钟内累计拟淘汰 ${proposed_eliminations}/${total_active} 条记忆，触发防拆分熔断` : null }
  }

  // 回放与在线写入共用状态转换。创建及取代共享一个事件时间和 SQLite 事务。
  private apply(event: MemoryEvent, touched: Set<string>, projects: Set<string>): number {
    switch (event.type) {
      case 'feed.upsert':
        this.feeds.set(event.payload.id, structuredClone(event.payload))
        this.taskProjection.refreshPeerComments(event.payload.id, event.payload.peer_comments.map(c => c.speaker + '：' + c.text))
        return 0
      case 'candidate.propose':
        this.candidates.propose(event.payload)
        return 0
      case 'candidate.dismiss':
        this.candidates.resolve(event.payload.id, event.ts, null)
        return 0
      case 'candidate.accept': {
        const memory = this.candidates.resolve(event.payload.id, event.ts, event.payload.memory)!
        return this.apply({ ...event, type: 'memory.create', payload: memory }, touched, projects)
      }
      case 'memory.create': {
        let p = event.payload
        validSlug(p.project)
        // 重放旧账本时保留两条记忆，只忽略跨范围的历史取代边。
        if (p.supersedes_id && (this.requireItem(p.supersedes_id).source_identity ?? null) !== (p.source_identity ?? null))
          p = { ...p, supersedes_id: null }
        let replacedActive = false
        if (p.supersedes_id) {
          const old = this.requireItem(p.supersedes_id)
          replacedActive = old.status === 'active'
          if (old.status !== 'superseded') Object.assign(old, { status: 'superseded', superseded_by: p.id, valid_until: event.ts, updated_at: event.ts })
          touched.add(old.id)
          projects.add(old.project)
        }
        this.items.set(p.id, {
          ...p, source_identity: p.source_identity ?? null, status: 'active', superseded_by: null, valid_from: event.ts,
          valid_until: null, created_at: event.ts, updated_at: event.ts
        })
        this.recordActivity(p.project, event, replacedActive ? 0 : 1, replacedActive)
        touched.add(p.id)
        projects.add(p.project)
        break
      }
      case 'memory.pin':
      case 'memory.promote':
      case 'memory.status': {
        const item = this.requireItem(event.payload.id)
        if (event.type === 'memory.pin') item.pinned = event.payload.pinned
        if (event.type === 'memory.promote') item.authority = 'user_decided'
        if (event.type === 'memory.status') {
          // 旧账本可能记录过对失效条目的二次操作，保留首次取代的时间和引用。
          if (item.status === 'superseded') break
          const delta = Number(event.payload.status === 'active') - Number(item.status === 'active')
          this.recordActivity(item.project, event, delta, delta < 0)
          item.status = event.payload.status
          item.valid_until = item.status === 'active' ? null : event.ts
          item.superseded_by = item.status === 'superseded' ? event.payload.superseded_by ?? null : null
        }
        item.updated_at = event.ts
        touched.add(item.id)
        projects.add(item.project)
        break
      }
      case 'project.summary':
        validSlug(event.payload.project)
        this.summaryBaselines.set(event.payload.project, event.payload.expected_hash)
        this.summaries.set(event.payload.project, event.payload.summary_md)
        projects.add(event.payload.project)
        break
      case 'session.assign_project': {
        const { source_kind, session_id, project_slug } = event.payload
        if (project_slug !== null) {
          validSlug(project_slug)
          projects.add(project_slug)
        }
        this.overrides.set(JSON.stringify([source_kind, session_id]), project_slug)
        return Number(this.db.prepare('UPDATE raw_records SET project_slug=? WHERE source_kind=? AND session_id=?')
          .run(project_slug, source_kind, session_id).changes)
      }
      case 'frontier.started': case 'frontier.attached': case 'frontier.observed': case 'frontier.input':
      case 'frontier.takeover': case 'frontier.acked': case 'frontier.reported': case 'frontier.feedback': case 'notice.delivery':
        this.frontierProjection.validate(event)
        this.frontierProjection.apply(event)
        return 0
      case 'task.guidance': case 'task.create': case 'task.update': case 'task.status': case 'task.review': case 'task.attempt.start': case 'task.attempt.attached': case 'task.attempt.update':
        this.taskProjection.apply(event)
        return 0
      case 'dreaming.begin': return 0
      case 'dreaming.published':
        this.publications.delete(event.payload.run_id)
        return 0
      case 'dreaming.rebind': {
        const { file_path, session_id, moves } = event.payload
        const remove = this.db.prepare("DELETE FROM dreaming_consumed WHERE project=? AND source_kind='codex' AND session_id=? AND ordinal=?")
        const insert = this.db.prepare("INSERT OR IGNORE INTO dreaming_consumed VALUES (?,'codex',?,?)")
        for (const r of moves) {
          remove.run(r.project, r.session_id, r.ordinal)
          insert.run(r.project, session_id, r.ordinal)
        }
        // 原始行保留在 SQLite；重放消费投影时仅补做尚未提交的原始行迁移。
        const marker = 'codex_rebind:' + event.event_id
        if (!this.db.prepare('SELECT 1 FROM meta_kv WHERE key=?').get(marker)) {
          this.db.prepare("UPDATE raw_records SET session_id=? WHERE source_kind='codex' AND file_path=? AND session_id<>?")
            .run(session_id, file_path, session_id)
          this.db.prepare('INSERT INTO meta_kv VALUES (?,?)').run(marker, '1')
        }
        return 0
      }
      case 'dreaming.consumed': {
        const publication = event.payload.publication
        if (publication) this.publications.set(publication.run.run_id, publication)
        const insert = this.db.prepare('INSERT OR IGNORE INTO dreaming_consumed VALUES (?,?,?,?)')
        for (const ref of event.payload.refs) {
          const p = parseRef(ref)!
          insert.run(event.payload.project, p.source_kind!, p.session_id!, p.ordinal!)
        }
        return 0
      }
      case 'triage.metric':
        this.triageMetrics.set(JSON.stringify([event.payload.triage_id, event.payload.action]), event.payload)
        break
      case 'outbound.audit':
        this.outboundAudits.set(event.payload.outbound_id, event)
        return 0
      default: throw new Error('Unknown event type')
    }
    return 0
  }

  private replay(rebuildRaw: boolean, clearRaw = false) {
    this.needsReplay = true
    const projects = new Set(this.metadata.keys())
    for (const dir of readdirSync(this.projectsDir, { withFileTypes: true })) {
      if (dir.isDirectory() && ['memory.jsonl', 'summary.md'].some(file => existsSync(join(this.projectsDir, dir.name, file)))) {
        projects.add(dir.name)
      }
    }
    const touched = new Set<string>()
    const ledger = readFileSync(this.ledger, 'utf8')
    const lines = ledger.split('\n')
    // 仅修复末尾未写完的记录；中间的坏行必须报错，不能静默跳过。
    const tail = lines.pop()!
    this.ledgerNeedsNewline = false
    if (tail) {
      let complete = false
      try { JSON.parse(tail); complete = true } catch { /* 末行被中断 */ }
      if (complete) {
        this.ledgerNeedsNewline = true
        lines.push(tail)
      } else {
        truncateSync(this.ledger, Buffer.byteLength(ledger.slice(0, ledger.lastIndexOf('\n') + 1)))
      }
    }
    // 消费事件是自动整理的提交点。中途退出时只丢弃最后一个未提交批次。
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"type":"dreaming.')) continue
      const event: MemoryEvent = JSON.parse(lines[i])
      if (event.type === 'dreaming.consumed' && event.payload.publication) break
      if (event.type === 'dreaming.begin') {
        const bytes = i ? Buffer.byteLength(lines.slice(0, i).join('\n')) + 1 : 0
        truncateSync(this.ledger, bytes)
        lines.length = i
        this.ledgerNeedsNewline = false
        break
      }
    }
    this.transaction(() => {
      this.publications.clear()
      this.summaryBaselines.clear()
      this.feeds.clear()
      this.candidates.clear()
      this.triageMetrics.clear()
      this.outboundAudits.clear()
      this.frontierProjection.clear()
      this.taskProjection.clear()
      this.db.exec(`CREATE TABLE IF NOT EXISTS dreaming_consumed (
        project TEXT, source_kind TEXT, session_id TEXT, ordinal INTEGER, PRIMARY KEY(project,source_kind,session_id,ordinal)
      ) WITHOUT ROWID; DELETE FROM dreaming_consumed`)
      this.items.clear()
      this.activity.clear()
      this.overrides.clear()
      this.summaries.clear()
      this.db.exec('DROP TABLE IF EXISTS kb_fts; DROP TABLE IF EXISTS kb_items;' + kbSchema)
      for (const line of lines) if (line) this.apply(JSON.parse(line), touched, projects)
      for (const item of this.items.values()) this.indexItem(item)
      if (rebuildRaw) {
        if (clearRaw) {
          this.db.exec('DELETE FROM raw_records; DROP TABLE raw_fts; CREATE VIRTUAL TABLE raw_fts ' + ftsSchema)
        } else {
          this.db.exec('DROP TABLE raw_fts; CREATE VIRTUAL TABLE raw_fts ' + ftsSchema)
          const insert = this.db.prepare('INSERT INTO raw_fts(rowid,tokens) VALUES (?,?)')
          for (const row of this.db.prepare('SELECT * FROM raw_records').iterate()) {
            const parsed = this.readRaw(row as unknown as RawRecord)
            if (parsed) insert.run(row.id, buildIndexTokens(parsed.text))
          }
          this.db.exec('DELETE FROM raw_records WHERE id NOT IN (SELECT rowid FROM raw_fts)')
        }
        this.db.prepare("UPDATE meta_kv SET value=? WHERE key='index_generation'").run(randomUUID())
      }
    })
    for (const slug of projects) {
      // 历史账本可能有共用目录的两种拼写。两者均保留在内存，只有与磁盘名称一致者物化。
      if (this.projectCaseConflict(slug)) continue
      this.materialize(slug, true)
      const summaryPath = join(this.projectsDir, slug, 'summary.md')
      const recorded = this.summaries.get(slug)
      const hashKey = 'summary_hash:' + slug
      const lastMaterializedRow = this.db.prepare('SELECT value FROM meta_kv WHERE key=?').get(hashKey) as { value?: string } | undefined
      const lastMaterializedHash = typeof lastMaterializedRow?.value === 'string' ? lastMaterializedRow.value : null
      if (recorded !== undefined) {
        const recordedHash = createHash('sha256').update(recorded).digest('hex')
        if (!existsSync(summaryPath)) {
          const baseline = this.summaryBaselines.get(slug)
          if (baseline !== undefined && baseline !== createHash('sha256').update('').digest('hex')) {
            this.summaries.set(slug, '')
            continue
          }
          atomicWrite(summaryPath, recorded, true)
          this.db.prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)').run(hashKey, recordedHash)
        } else {
          const diskContent = readFileSync(summaryPath, 'utf8')
          const diskHash = createHash('sha256').update(diskContent).digest('hex')
          // 若磁盘内容仍等于上次 Corvus 写入的哈希（未被人工改写），补齐中断未完成的显式摘要更新
          if (recordedHash !== lastMaterializedHash && diskHash === (this.summaryBaselines.get(slug) ?? lastMaterializedHash) && recordedHash !== diskHash) {
            atomicWrite(summaryPath, recorded)
            this.db.prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)').run(hashKey, recordedHash)
          } else {
            if (recordedHash === diskHash && lastMaterializedHash !== diskHash)
              this.db.prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)').run(hashKey, diskHash)
            this.summaries.set(slug, diskContent)
          }
        }
      } else if (existsSync(summaryPath)) {
        this.summaries.set(slug, readFileSync(summaryPath, 'utf8'))
      }
    }
    this.needsReplay = false
  }

  // 上次写入若在账本落盘后中断，读写入口必须先修复派生视图。
  private ensureReady() {
    if (this.needsReplay) this.replay(false)
  }

  private validateEvent(event: MemoryEvent) {
    if (!['mcp', 'panel', 'cli', 'system'].includes(event.actor) && !(event.type === 'outbound.audit' && event.actor === 'feishu_remote')) throw new Error('Invalid event actor')
    switch (event.type) {
      case 'feed.upsert': case 'candidate.propose':
        break
      case 'candidate.dismiss':
        this.candidates.requireProposed(event.payload.id)
        break
      case 'candidate.accept':
        this.candidates.requireProposed(event.payload.id)
        this.checkProjectDirectory(event.payload.memory.project)
        this.validateEvent({ ...event, type: 'memory.create', payload: event.payload.memory })
        break
      case 'memory.create': {
        const p = event.payload
        validSlug(p.project)
        if (!['decision', 'pitfall', 'outcome', 'fact', 'preference'].includes(p.kind)) throw new Error('Invalid memory kind')
        if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('Memory text is required')
        if (p.reason !== null && typeof p.reason !== 'string') throw new Error('Invalid memory reason')
        if (!Array.isArray(p.tags) || !Array.from(p.tags).every(tag => typeof tag === 'string')) throw new Error('Invalid memory tags')
        if (typeof p.id !== 'string' || !p.id || this.items.has(p.id)) throw new Error('Invalid memory id')
        if (typeof p.authority !== 'string' || !Object.hasOwn(authorityWeight, p.authority)) throw new Error('Invalid memory authority')
        if (typeof p.pinned !== 'boolean') throw new Error('Invalid pinned value')
        if (p.source !== null && (typeof p.source?.type !== 'string' || typeof p.source.ref !== 'string' ||
            (p.source.quote !== undefined && typeof p.source.quote !== 'string'))) {
          throw new Error('Invalid memory source')
        }
        if (p.supersedes_id !== null) {
          const old = this.requireItem(p.supersedes_id)
          if ((old.source_identity ?? null) !== (p.source_identity ?? null)) throw new Error('取代记忆须属于同一账号范围')
          if (old.project !== p.project) throw new Error('Replacement must belong to the same project')
          if (old.status !== 'active') throw new Error('Cannot supersede non-active memory ' + old.id)
          if (event.actor !== 'panel' && event.actor !== 'cli' && (old.pinned || old.authority === 'user_decided')) {
            throw new Error('Only the Panel may supersede a pinned or user_decided memory')
          }
        }
        break
      }
      case 'memory.pin':
        this.requireItem(event.payload.id)
        if (typeof event.payload.pinned !== 'boolean') throw new Error('Invalid pinned value')
        break
      case 'memory.status': {
        const item = this.requireItem(event.payload.id)
        const { status } = event.payload
        // 取代必须通过带新条目的 memory.create 完成，禁止用通用状态接口产生无后继的 superseded 条目
        if (status === 'superseded') throw new Error('Use memory.create with supersedes_id to supersede a memory')
        if (!['active', 'archived'].includes(status)) throw new Error('Invalid memory status')
        if (item.status === 'superseded' && status === 'archived') throw new Error('Cannot archive an already superseded memory')
        if (item.status === 'superseded' && status === 'active') throw new Error('Cannot reactivate an already superseded memory')
        break
      }
      case 'memory.promote':
        if (event.actor !== 'panel' || event.payload.authority !== 'user_decided') throw new Error('Invalid memory promotion')
        this.requireItem(event.payload.id)
        break
      case 'project.summary':
        validSlug(event.payload.project)
        if (typeof event.payload.summary_md !== 'string') throw new Error('Invalid project summary')
        break
      case 'session.assign_project': {
        const p = event.payload
        if (!['codex', 'claude', 'antigravity', 'pi', 'learning_note', 'feishu_feed', 'feishu_msg', 'feishu_meeting'].includes(p.source_kind)) throw new Error('Invalid source_kind')
        if (typeof p.session_id !== 'string' || !p.session_id.trim()) throw new Error('Invalid session_id')
        if (p.project_slug !== null) validSlug(p.project_slug)
        break
      }
      case 'task.review':
        if (event.actor !== 'panel' && event.actor !== 'cli') throw new Error('验收需要人工确认')
        break
      case 'frontier.started': case 'frontier.attached': case 'frontier.observed': case 'frontier.input':
      case 'frontier.takeover': case 'frontier.acked': case 'frontier.reported': case 'frontier.feedback': case 'notice.delivery':
        this.frontierProjection.validate(event)
        break
      case 'task.guidance': case 'task.create': case 'task.update': case 'task.status': case 'task.attempt.start': case 'task.attempt.attached': case 'task.attempt.update':
      case 'dreaming.begin': case 'dreaming.published': case 'dreaming.rebind': case 'dreaming.consumed':
        break
      case 'triage.metric': {
        const p = event.payload
        if (event.actor !== 'system' || !p.triage_id || !['created', 'closed'].includes(p.action) ||
            !Number.isFinite(Date.parse(p.ts)) || (p.close_reason && !['noise', 'expired', 'manual', 'self_replied'].includes(p.close_reason)))
          throw new Error('无效的分诊指标')
        break
      }
      case 'outbound.audit': {
        const p = event.payload
        if (typeof p.outbound_id !== 'string' || !p.outbound_id.trim()) throw new Error('Invalid outbound_id')
        if (!['approved_sent', 'approved_failed', 'rejected', 'crashed_unknown'].includes(p.action)) throw new Error('Invalid outbound audit action')
        if (!['chat_id', 'user_id', 'message_id'].includes(p.target_type)) throw new Error('Invalid outbound target_type')
        if (typeof p.target_id !== 'string' || !p.target_id.trim()) throw new Error('Invalid outbound target_id')
        if (p.reply_to_message_id !== null && typeof p.reply_to_message_id !== 'string') throw new Error('Invalid reply_to_message_id')
        if (typeof p.idempotency_key !== 'string' || !p.idempotency_key.trim()) throw new Error('Invalid idempotency_key')
        if (typeof p.content_preview !== 'string') throw new Error('Invalid content_preview')
        if (p.error !== null && typeof p.error !== 'string') throw new Error('Invalid outbound audit error')
        if (p.approval_channel !== undefined && !['panel','feishu_remote'].includes(p.approval_channel) ||
            p.owner_identity != null && typeof p.owner_identity !== 'string' ||
            p.expected_version !== undefined && (!Number.isSafeInteger(p.expected_version) || p.expected_version < 0) ||
            p.request_id != null && typeof p.request_id !== 'string') throw new Error('Invalid outbound approval metadata')
        break
      }
      default: throw new Error('Unknown event type')
    }
  }

  private append(event: MemoryEvent) {
    this.ensureReady()
    this.validateEvent(event)
    if (event.type === 'task.update' && event.payload.changes.project_slug) this.checkProjectDirectory(event.payload.changes.project_slug)
    if (event.type === 'task.create' && event.payload.project_slug) this.checkProjectDirectory(event.payload.project_slug)
    if (event.type === 'memory.create' || event.type === 'project.summary') this.checkProjectDirectory(event.payload.project)
    if (event.type === 'session.assign_project' && event.payload.project_slug) this.checkProjectDirectory(event.payload.project_slug)
    if (event.type === 'memory.pin' || event.type === 'memory.status' || event.type === 'memory.promote') {
      this.checkProjectDirectory(this.requireItem(event.payload.id).project)
    }
    const serialized = JSON.stringify(event)
    if (/frt_[a-f0-9]{32,}/.test(serialized)) throw new Error('账本不得包含预研凭据')
    this.needsReplay = true
    appendFileSync(this.ledger, (this.ledgerNeedsNewline ? '\n' : '') + serialized + '\n', { flush: true })
    this.ledgerNeedsNewline = false
    const touched = this.batch?.touched ?? new Set<string>()
    const projects = this.batch?.projects ?? new Set<string>()
    const memoryOnly = event.type.startsWith('memory.') || event.type === 'project.summary'
    const changes = this.batch && memoryOnly ? this.apply(event, touched, projects) : this.transaction(() => {
      const count = this.apply(event, touched, projects)
      if (!this.batch) for (const id of touched) this.indexItem(this.requireItem(id))
      return count
    })
    if (!this.batch) for (const slug of projects) this.materialize(slug)
    if (event.type === 'project.summary') {
      if (this.deferredSummaries) this.deferredSummaries.set(event.payload.project, event.payload.summary_md)
      else this.writeSummary(event.payload.project, event.payload.summary_md)
    }
    this.needsReplay = false
    return changes
  }

  private writeSummary(project: string, summary: string) {
    atomicWrite(join(this.projectDir(project), 'summary.md'), summary)
    this.db.prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)').run('summary_hash:' + project,
      createHash('sha256').update(summary).digest('hex'))
  }

  commitDreamingBatch(project: string, refs: string[], prepare: () => DreamingPublication) {
    validSlug(project)
    if (refs.some(ref => parseRef(ref)?.layer !== 'l0')) throw new Error('Invalid Dreaming source ref')
    return this.runMemoryBatch(() => {
      this.append({ ...this.stamp(), actor: 'system', type: 'dreaming.begin' })
      const summaries = this.deferredSummaries = new Map<string, string>()
      try {
        const publication = prepare()
        this.append({ ...this.stamp(), actor: 'system', type: 'dreaming.consumed', payload: { project, refs, publication } })
        for (const [slug, summary] of summaries) this.writeSummary(slug, summary)
        return publication
      } catch (error) {
        this.needsReplay = true
        throw error
      } finally { this.deferredSummaries = undefined }
    })
  }

  pendingDreamingPublications() {
    this.ensureReady()
    return [...this.publications.values()]
  }

  markDreamingPublished(run_id: string) {
    this.append({ ...this.stamp(), actor: 'system', type: 'dreaming.published', payload: { run_id } })
  }

  runMemoryBatch<T>(fn: () => T): T {
    if (this.batch) return fn()
    this.ensureReady()
    const batch = this.batch = { touched: new Set<string>(), projects: new Set<string>() }
    try { return fn() }
    finally {
      this.batch = undefined
      if (this.needsReplay) this.replay(false)
      else {
        this.needsReplay = true
        this.transaction(() => {
          for (const id of batch.touched) this.indexItem(this.requireItem(id))
        })
        for (const slug of batch.projects) this.materialize(slug)
        this.needsReplay = false
      }
    }
  }

  private stamp() {
    return { event_id: randomUUID(), ts: new Date().toISOString() }
  }

  private create(input: MemoryCommitInput, actor: 'mcp' | 'panel' | 'cli', authority: MemoryAuthority, pinned: boolean, candidateId?: string, sourceIdentity?: string | null): MemoryCommitResult {
    validSlug(input.project_slug)
    const id = 'mem_' + randomUUID()
    const candidate = candidateId ? this.candidates.requireProposed(candidateId) : null
    if (input.supersedes_id) this.assertMemoryVisible(input.supersedes_id, candidate?.source_identity ?? sourceIdentity ?? null)
    const personal = input.project_slug === PERSONAL_PROJECT_SLUG
    const payload: MemoryCreatePayload = {
      source_identity: candidate?.source_identity ?? sourceIdentity ?? null,
      ...(personal && {
        personal_principle: !this.metadata.has(PERSONAL_PROJECT_SLUG) || input.personal_principle === true
      }),
      ...(input.durability && input.durability !== 'ephemeral' && { durability: input.durability }),
      ...(input.reuse_when !== undefined && { reuse_when: input.reuse_when }),
      id, project: input.project_slug, kind: input.kind, text: input.text, reason: input.reason ?? null,
      authority, pinned, supersedes_id: input.supersedes_id ?? null, tags: input.tags === undefined ? [] : structuredClone(input.tags),
      source: input.source_ref ? { type: parseRef(input.source_ref)?.source_kind ?? 'ref', ref: input.source_ref, quote: input.quote } : null
    }
    // 单条账本事件同时提交人工记忆和处置结果，崩溃重放时二者同进同退。
    if (candidateId) this.append({ ...this.stamp(), actor: actor === 'cli' ? 'cli' : 'panel', type: 'candidate.accept', payload: { id: candidateId, memory: payload } })
    else this.append({ ...this.stamp(), actor, type: 'memory.create', payload })
    return { item: structuredClone(this.requireItem(id)), quote_verified: authority === 'verified_result', superseded_id: input.supersedes_id ?? null }
  }

  /** 程序化核验引语是否真实存在于指定 L0 原文的可校验分段中（供写入与简报共用） */
  verifyQuote(sourceRef: string | undefined | null, rawQuote: string | undefined | null, project: string | null | undefined, meetingIdentity: string | null = null, personalPrinciple = false): boolean {
    this.ensureReady()
    const quote = rawQuote?.trim()
    const ref = sourceRef && parseRef(sourceRef)
    if (!quote || Array.from(quote).length < 4 || !ref || ref.layer !== 'l0') return false
    const row = this.rawRow(ref.source_kind!, ref.session_id!, ref.ordinal!)
    if ((row?.source_kind === 'feishu_meeting' || row?.source_kind === 'feishu_feed') && (!meetingIdentity || row.source_identity !== meetingIdentity)) return false
    const parsed = row && (row.project_slug === project || project === PERSONAL_PROJECT_SLUG && (!this.metadata.has(project) || personalPrinciple) &&
      (['pi', 'learning_note', 'feishu_feed'].includes(row.source_kind) || [...this.items.values()].some(item =>
        item.status === 'active' && item.project === row.project_slug && item.authority === 'verified_result' &&
        (!item.source_identity || item.source_identity === meetingIdentity) && item.source?.ref === sourceRef && item.source.quote === quote))) && (project != null || (row.source_kind.startsWith('feishu_') && !!meetingIdentity)) && this.readRaw(row)
    if (parsed && row.source_kind === 'feishu_msg' && meetingIdentity && parsed.source_identity !== meetingIdentity) return false
    const foldedQuote = foldText(quote)
    return !!parsed && parsed.verifiable_segments.some(segment => foldText(segment).includes(foldedQuote))
  }

  requireProjectSlug(slug: unknown): string {
    if (isSafeSlug(slug)) return slug
    // 已有项目可能源自旧版较长的目录名。仅允许引用确实存在且可安全寻址的历史项目。
    if (typeof slug !== 'string' || slug.trim() !== slug) throw new Error('Invalid project_slug')
    validSlug(slug)
    if (!this.listProjects(true).some(p => p.slug === slug)) throw new Error('Invalid project_slug')
    return slug
  }

  private *visibleMemories(identity: string | null) {
    for (const item of this.items.values()) if (!item.source_identity || item.source_identity === identity) yield item
  }

  commitMemoryFromMcp(input: MemoryCommitInput, actor: 'mcp' | 'panel' = 'mcp', meetingIdentity: string | null = null): MemoryCommitResult {
    this.ensureReady()
    const project = this.requireProjectSlug(input.project_slug)
    const admission = evaluateMemoryAdmission(input, this.visibleMemories(meetingIdentity))
    if (admission.reason) throw new AdmissionRejected(admission.reason)
    if (isFeishuRef(input.source_ref)) throw new Error('external_candidate_required')
    if (input.supersedes_id && actor !== 'panel') {
      const circuit = this.eliminationStats(project, 1)
      if (circuit.tripped) throw new Error(circuit.reason!)
    }
    const verified = this.verifyQuote(input.source_ref, input.quote, project, meetingIdentity, input.personal_principle)
    if (project === PERSONAL_PROJECT_SLUG && (input.source_ref || input.quote) && !verified) throw new Error('个人记忆的引语未通过原文核验')
    return { ...this.create(input, actor, verified ? 'verified_result' : 'agent_reported', false, undefined, meetingIdentity),
      similar_existing_ids: admission.similar_existing_ids }
  }

  createMemoryFromPanel(input: MemoryCommitInput & { pinned?: boolean }, candidateId?: string, actor: 'panel' | 'cli' = 'panel', sourceIdentity?: string | null) {
    this.ensureReady()
    return this.create(input, actor, 'user_decided', input.pinned === undefined ? false : input.pinned, candidateId, sourceIdentity)
  }

  externalCandidateSource(sourceRef: string, project: string | null, identity: string | null) {
    this.ensureReady()
    if (!identity) return null
    const ref = parseRef(sourceRef)
    if (ref?.source_kind !== 'feishu_msg' && ref?.source_kind !== 'feishu_meeting' && ref?.source_kind !== 'feishu_feed') return null
    const row = this.rawRow(ref.source_kind, ref.session_id!, ref.ordinal!)
    const raw = row && (row.project_slug === project || project === PERSONAL_PROJECT_SLUG && ref.source_kind === 'feishu_feed') && this.readRaw(row)
    if (!raw || raw.source_identity !== identity) return null
    return { source_kind: ref.source_kind, source_identity: raw.source_identity,
      origin_title: raw.meeting?.title ?? raw.message?.chat_name ?? null }
  }

  proposeCandidate(input: GroundTruthInput & Pick<MemoryCandidate, 'source_kind' | 'source_identity' | 'origin_title' | 'project_slug'> & { supersedes_id?: string; source_item_key?: string }) {
    this.ensureReady()
    if (input.project_slug !== null) this.requireProjectSlug(input.project_slug)
    if (input.source_kind.startsWith('feishu_') && !input.source_identity) throw new Error('缺少候选来源账号')
    const admission = evaluateMemoryAdmission(input, this.visibleMemories(input.source_identity))
    if (admission.reason) throw new AdmissionRejected(admission.reason)
    const ref = input.source_ref ?? null
    const existing = this.candidates.duplicate(input.project_slug, input.source_identity, ref, input.text, input.source_item_key)
    if (existing) return existing
    const stamp = this.stamp()
    const row: MemoryCandidate = {
      id: 'cand_' + randomUUID(), ...(input.source_item_key && { source_item_key: input.source_item_key }), project_slug: input.project_slug, kind: input.kind, text: input.text,
      reason: input.reason ?? null, reuse_when: input.reuse_when ?? null,
      durability: input.durability === 'milestone' ? 'milestone' : 'long_term',
      source_kind: input.source_kind, source_ref: ref, quote: input.quote ?? null,
      quote_verified: this.verifyQuote(ref, input.quote, input.project_slug, input.source_identity),
      source_identity: input.source_identity, origin_title: input.origin_title,
      similar_existing_ids: admission.similar_existing_ids,
      suggested_supersedes_id: input.supersedes_id ?? admission.similar_existing_ids[0] ?? null,
      status: 'proposed', accepted_memory_id: null, created_at: stamp.ts, resolved_at: null
    }
    this.append({ ...stamp, actor: 'system', type: 'candidate.propose', payload: row })
    return structuredClone(row)
  }

  proposeReviewLesson(taskId: string, attemptId = this.tasks.get(taskId).current_attempt_id) {
    const lesson = this.tasks.resolvedRejection(taskId, attemptId)
    if (!lesson) return
    const ref = 'task:' + taskId + '#attempt:' + lesson.attempt_id
    if (this.candidates.bySource(ref)) return
    return this.proposeCandidate({ kind: 'pitfall', source_kind: 'manual', origin_title: '错误棘轮 · 打回教训',
      project_slug: lesson.project_slug, source_identity: lesson.source_identity,
      source_item_key: ref, text: lesson.title + '：' + (lesson.feedback ?? '复核上轮打回原因'),
      reason: '返工验收通过。' + (lesson.summary ?? ''), reuse_when: '处理同类任务并验收时' })
  }

  listCandidates(filter: CandidateFilter, identity: string | null) {
    this.ensureReady()
    return this.candidates.list(filter, identity, (id, project, candidateIdentity) => {
      const target = this.items.get(id)
      return target?.status === 'active' && target.project === project && (target.source_identity ?? null) === candidateIdentity
    })
  }

  reviewCandidate(id: string, identity: string | null) {
    this.ensureReady()
    // 投影对不存在与跨账号的候选使用同一拒绝结果，二者均不可供本次验收处理。
    try { return this.candidates.get(id, identity) } catch { return null }
  }

  candidateSource(id: string, identity: string | null) {
    this.ensureReady()
    const row = this.candidates.get(id, identity)
    const ref = row.source_ref && parseRef(row.source_ref)
    if (!ref || ref.layer !== 'l0' || ref.source_kind !== row.source_kind) throw new Error('候选无原文')
    const raw = this.rawRow(ref.source_kind, ref.session_id!, ref.ordinal!)
    const parsed = raw && this.readRaw(raw)
    if (!parsed || (row.source_kind.startsWith('feishu_') && parsed.source_identity !== identity)) throw new Error('原文不可读')
    return clipUtf8(parsed.text, 16384)
  }

  acceptCandidate(input: CandidateDecision, identity: string | null, actor: 'panel' | 'cli' = 'panel') {
    this.ensureReady()
    const row = this.candidates.get(input.id, identity)
    if (row.status === 'accepted') return row
    if (row.status !== 'proposed') throw new Error('候选已丢弃')
    const project_slug = this.requireProjectSlug(input.project_slug ?? row.project_slug)
    if (project_slug === PERSONAL_PROJECT_SLUG) {
      const result = evaluateMemoryAdmission({ ...input, project_slug, text: input.text ?? row.text, durability: row.durability }, this.visibleMemories(identity))
      if (result.reason) throw new AdmissionRejected(result.reason)
      if (row.source_ref && !this.verifyQuote(row.source_ref, row.quote, project_slug, identity, input.personal_principle)) throw new Error('个人记忆的引语未通过原文核验')
    }
    this.createMemoryFromPanel({ project_slug, personal_principle: input.personal_principle, text: input.text ?? row.text, kind: input.kind ?? row.kind,
      reason: input.reason ?? row.reason ?? undefined, durability: row.durability, reuse_when: row.reuse_when ?? undefined,
      source_ref: row.source_ref ?? undefined, quote: row.quote ?? undefined, supersedes_id: input.supersedes_id,
      pinned: input.pinned }, row.id, actor)
    return this.candidates.get(row.id, identity)
  }

  dismissCandidate(id: string, identity: string | null, actor: 'panel' | 'cli' = 'panel') {
    this.ensureReady()
    const row = this.candidates.get(id, identity)
    if (row.status === 'accepted') throw new Error('候选已拍板')
    if (row.status === 'proposed') this.append({ ...this.stamp(), actor, type: 'candidate.dismiss', payload: { id } })
    return this.candidates.get(id, identity)
  }

  pinMemory(id: string, pinned: boolean, actor: MemoryEventActor = 'panel') {
    this.append({ ...this.stamp(), type: 'memory.pin', actor, payload: { id, pinned } })
    return structuredClone(this.requireItem(id))
  }

  setMemoryStatus(id: string, status: MemoryStatus, actor: MemoryEventActor = 'panel') {
    this.append({ ...this.stamp(), type: 'memory.status', actor, payload: { id, status } })
    return structuredClone(this.requireItem(id))
  }

  promoteUserDecided(id: string) {
    this.append({ ...this.stamp(), type: 'memory.promote', actor: 'panel', payload: { id, authority: 'user_decided' } })
    return structuredClone(this.requireItem(id))
  }

  setProjectSummary(projectSlug: string, summary: string, actor: MemoryEventActor = 'panel', expected_hash?: string) {
    validSlug(projectSlug)
    if (expected_hash !== undefined) this.checkSummaryBaseline(projectSlug, expected_hash)
    this.append({ ...this.stamp(), type: 'project.summary', actor, payload: { project: projectSlug, summary_md: summary, expected_hash } })
  }

  private checkSummaryBaseline(project: string, expected: string) {
    if (createHash('sha256').update(this.getProjectSummary(project, true)).digest('hex') !== expected)
      throw new Error('项目摘要已更改，请刷新差异；草稿仍待审批')
  }

  restoreSummaryMaterialization(project: string, summary: string, expected: string) {
    if (this.getProjectSummary(project, true) === summary) {
      this.db.prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)').run('summary_hash:' + project,
        createHash('sha256').update(summary).digest('hex'))
      return
    }
    this.checkSummaryBaseline(project, expected)
    this.writeSummary(project, summary)
    this.summaries.set(project, summary)
  }

  getProjectSummary(projectSlug: string, diskOnly = false) {
    this.ensureReady()
    validSlug(projectSlug)
    if (this.projectCaseConflict(projectSlug)) return this.summaries.get(projectSlug) ?? ''
    const path = join(this.projectsDir, projectSlug, 'summary.md')
    try { return readFileSync(path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return diskOnly ? '' : this.summaries.get(projectSlug) ?? ''
    }
  }

  upsertProjectMeta(meta: ProjectMeta) {
    this.ensureReady()
    atomicWrite(join(this.projectDir(meta.slug), 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
    if (!this.metadata.has(meta.slug)) this.materialize(meta.slug)
    this.metadata.set(meta.slug, structuredClone(meta))
  }

  assignSessionProject(sourceKind: SourceKind, sessionId: string, projectSlug: string | null, actor: MemoryEventActor = 'panel') {
    if (projectSlug !== null) validSlug(projectSlug)
    return this.append({ ...this.stamp(), type: 'session.assign_project', actor,
      payload: { source_kind: sourceKind, session_id: sessionId, project_slug: projectSlug } })
  }

  /** 将飞书 Write Gate 外发审批结果记入统一只追加事件账本 events.jsonl */
  appendOutboundAudit(
    payload: Extract<MemoryEvent, { type: 'outbound.audit' }>['payload'],
    actor: Extract<MemoryEvent, { type: 'outbound.audit' }>['actor'] = 'panel'
  ) {
    this.append({ ...this.stamp(), type: 'outbound.audit', actor, payload })
  }

  getSessionProjectOverride(sourceKind: SourceKind, sessionId: string) {
    this.ensureReady()
    return this.overrides.get(JSON.stringify([sourceKind, sessionId])) ?? null
  }

  private rawRow(kind: SourceKind, session: string, ordinal: number) {
    return this.db.prepare('SELECT * FROM raw_records WHERE source_kind=? AND session_id=? AND ordinal=?')
      .get(kind, session, ordinal) as unknown as RawRecord | undefined
  }

  hasAccountScopedRecords() {
    return !!this.db.prepare('SELECT 1 FROM kb_items WHERE source_identity IS NOT NULL LIMIT 1').get() ||
      !!this.db.prepare("SELECT 1 FROM raw_records WHERE source_identity IS NOT NULL OR source_kind IN ('feishu_msg','feishu_meeting','feishu_feed') LIMIT 1").get()
  }

  getIndexGeneration(): string {
    this.ensureReady()
    return String(this.db.prepare("SELECT value FROM meta_kv WHERE key='index_generation'").get()!.value)
  }

  getRawRecordProject(ref: string, meetingIdentity: string | null = null): string | null {
    this.ensureReady()
    const parsed = parseRef(ref)
    if (parsed?.layer !== 'l0') return null
    const row = this.rawRow(parsed.source_kind!, parsed.session_id!, parsed.ordinal!)
    if ((row?.source_kind === 'feishu_meeting' || row?.source_kind === 'feishu_feed') && (!meetingIdentity || row.source_identity !== meetingIdentity)) return null
    return row?.project_slug ?? null
  }

  getRawRecordTimestamp(ref: string): number | undefined {
    this.ensureReady()
    const parsed = parseRef(ref)
    if (parsed?.layer === 'l0') return this.rawRow(parsed.source_kind!, parsed.session_id!, parsed.ordinal!)?.ts
  }

  backfillSessionProjectIfNull(sourceKind: SourceKind, sessionId: string, projectSlug: string) {
    this.ensureReady()
    if (this.overrides.has(JSON.stringify([sourceKind, sessionId]))) return 0
    validSlug(projectSlug)
    const changed = Number(this.db.prepare('UPDATE raw_records SET project_slug=? WHERE source_kind=? AND session_id=? AND project_slug IS NULL')
      .run(projectSlug, sourceKind, sessionId).changes)
    if (changed) this.searches.clear()
    return changed
  }

  upsertRawRecords(records: RawRecordInput[], options?: UpsertRawOptions) {
    this.ensureReady()
    const conflict = options?.keepFirst ? 'NOTHING' : `UPDATE SET project_slug=excluded.project_slug, role=excluded.role,
      ts=excluded.ts, file_path=excluded.file_path, byte_offset=excluded.byte_offset, byte_len=excluded.byte_len,
      preview=excluded.preview, source_identity=excluded.source_identity, personal_root=excluded.personal_root, section_hash=excluded.section_hash`
    const upsert = this.db.prepare(`INSERT INTO raw_records
      (source_kind,session_id,project_slug,ordinal,role,ts,file_path,byte_offset,byte_len,preview,source_identity,personal_root,section_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_kind,session_id,ordinal) DO ${conflict} RETURNING id`)
    const remove = this.db.prepare('DELETE FROM raw_fts WHERE rowid=?')
    const insert = this.db.prepare('INSERT INTO raw_fts(rowid,tokens) VALUES (?,?)')
    return this.transaction(() => {
      if (options?.replaceFile !== undefined) {
        this.db.prepare('DELETE FROM raw_fts WHERE rowid IN (SELECT id FROM raw_records WHERE file_path=?)').run(options.replaceFile)
        this.db.prepare('DELETE FROM raw_records WHERE file_path=?').run(options.replaceFile)
      }
      let written = 0
      for (const r of records) {
        const override = this.overrides.get(JSON.stringify([r.source_kind, r.session_id]))
        const row = upsert.get(r.source_kind, r.session_id, override === undefined ? r.project_slug : override,
          r.ordinal, r.role, r.ts, r.file_path, r.byte_offset, r.byte_len, makePreview(r.preview), r.source_identity ?? null, r.personal_root ?? null, r.section_hash ?? null)
        if (!row) continue
        if (!options?.keepFirst) remove.run(row.id)
        written++
        insert.run(row.id, buildIndexTokens(r.index_text))
      }
      return written
    })
  }

  private deleteRaw(where: string, ...params: string[]) {
    this.ensureReady()
    return this.transaction(() => {
      this.db.prepare('DELETE FROM raw_fts WHERE rowid IN (SELECT id FROM raw_records WHERE ' + where + ')').run(...params)
      return Number(this.db.prepare('DELETE FROM raw_records WHERE ' + where).run(...params).changes)
    })
  }

  deleteRawRecordsForFile(filePath: string) {
    return this.deleteRaw('file_path=?', filePath)
  }

  deleteRawRecordsForSession(sourceKind: SourceKind, sessionId: string) {
    return this.deleteRaw('source_kind=? AND session_id=?', sourceKind, sessionId)
  }

  rebindCodexFile(filePath: string, sessionId: string): void {
    this.ensureReady()
    const moves = this.db.prepare(`SELECT d.project, d.session_id, d.ordinal FROM dreaming_consumed d JOIN raw_records r
      USING(source_kind,session_id,ordinal) WHERE r.source_kind='codex' AND r.file_path=? AND r.session_id<>?`)
      .all(filePath, sessionId) as { project: string; session_id: string; ordinal: number }[]
    if (moves.length) {
      this.append({ ...this.stamp(), actor: 'system', type: 'dreaming.rebind', payload: { file_path: filePath, session_id: sessionId, moves } })
    } else {
      this.db.prepare("UPDATE raw_records SET session_id=? WHERE source_kind='codex' AND file_path=? AND session_id<>?")
        .run(sessionId, filePath, sessionId)
    }
  }

  relocateSessionFile(sourceKind: SourceKind, sessionId: string, newFilePath: string) {
    this.ensureReady()
    this.searches.clear()
    return Number(this.db.prepare('UPDATE raw_records SET file_path=? WHERE source_kind=? AND session_id=?')
      .run(newFilePath, sourceKind, sessionId).changes)
  }

  listMemories(opts: { source_identity?: string | null; personal_only?: boolean; project_slug?: string | null; include_inactive?: boolean } = {}): MemoryItem[] {
    this.ensureReady()
    return structuredClone([...this.items.values()].filter(item =>
      (opts.source_identity === undefined || !item.source_identity || item.source_identity === opts.source_identity) &&
      (!opts.personal_only || item.personal_principle === true) && (opts.project_slug == null || item.project === opts.project_slug) && (opts.include_inactive || item.status === 'active')
    ).sort((a,b) => b.updated_at.localeCompare(a.updated_at)))
  }

  listMemoriesPage(opts: { source_identity?: string | null; project_slug?: string | null; include_inactive?: boolean; limit?: number; offset?: number } = {}) {
    this.ensureReady()
    const limit = boundedInt(opts.limit, 50, 1, 200)
    const offset = boundedInt(opts.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const where = []
    const params = []
    if (opts.source_identity !== undefined) {
      where.push('(source_identity IS NULL OR source_identity=?)')
      params.push(opts.source_identity ?? '')
    }
    if (!opts.include_inactive) where.push("status='active'")
    if (opts.project_slug != null) {
      where.push('project_slug=?')
      params.push(opts.project_slug)
    }
    const from = ' FROM kb_items' + (where.length ? ' WHERE ' + where.join(' AND ') : '')
    const total = Number(this.db.prepare('SELECT count(*) AS n' + from).get(...params)!.n)
    const rows = this.db.prepare('SELECT id' + from + ' ORDER BY updated_at DESC,rowid LIMIT ? OFFSET ?').all(...params, limit, offset)
    const items = rows.map(row => structuredClone(this.requireItem(String(row.id))))
    return { items, has_more: offset + items.length < total, total }
  }

  listProjectMetas(): ProjectMeta[] {
    this.ensureReady()
    return [...this.metadata.values()].map(meta => ({
      ...meta,
      worktree_paths: [...meta.worktree_paths]
    }))
  }

  listProjects(mcpAccessibleOnly = false, includePersonal = false): ProjectListItem[] {
    this.ensureReady()
    const counts = new Map<string, ProjectListItem>()
    const project = (slug: string) => {
      let item = counts.get(slug)
      if (!item) {
        const meta = this.metadata.get(slug)
        item = { slug, name: slug === PERSONAL_PROJECT_SLUG && !meta ? '个人终身外脑 (personal)' : meta?.name ?? slug, repo_root: meta?.repo_root ?? null, active_memories: 0, total_memories: 0, raw_records: 0, latest_ts: null }
        counts.set(slug, item)
      }
      return item
    }
    if (includePersonal) project(PERSONAL_PROJECT_SLUG)
    for (const slug of this.metadata.keys()) project(slug)
    for (const slug of this.summaries.keys()) project(slug)
    for (const slug of this.overrides.values()) if (slug !== null) project(slug)
    for (const item of this.items.values()) {
      const p = project(item.project)
      p.total_memories++
      if (item.status === 'active') p.active_memories++
    }
    for (const row of this.db.prepare('SELECT project_slug, count(*) AS n, max(ts) AS latest FROM raw_records WHERE project_slug IS NOT NULL GROUP BY project_slug').all()) {
      const p = project(String(row.project_slug))
      p.raw_records = Number(row.n)
      p.latest_ts = Number(row.latest)
    }
    if (mcpAccessibleOnly) {
      const directories = new Set(readdirSync(this.projectsDir))
      const folded = new Set([...directories].map(name => name.toLowerCase()))
      for (const slug of counts.keys()) {
        if (!validProjectDirectory(slug) || slug.trim() !== slug ||
            (!directories.has(slug) && folded.has(slug.toLowerCase()))) counts.delete(slug)
      }
    }
    return [...counts.values()].sort((a,b) => Number(b.slug === PERSONAL_PROJECT_SLUG) - Number(a.slug === PERSONAL_PROJECT_SLUG) || a.slug.localeCompare(b.slug))
  }

  private pendingRecords = `r.source_kind <> 'feishu_feed' AND (r.role IN ('user','assistant') OR r.role LIKE 'person:%')
    AND NOT EXISTS (SELECT 1 FROM dreaming_consumed d WHERE d.project=r.project_slug AND
      d.source_kind=r.source_kind AND d.session_id=r.session_id AND d.ordinal=r.ordinal)`

  pendingDreamingProjects(identity: string | null = null) {
    this.ensureReady()
    const projects = new Set(this.db.prepare(`SELECT DISTINCT project_slug FROM raw_records r
      WHERE project_slug IS NOT NULL AND source_kind NOT IN ('feishu_msg','feishu_meeting','feishu_feed')
        AND (source_identity IS NULL OR source_identity=?) AND session_id NOT IN (SELECT value FROM json_each(?))
        AND ${this.pendingRecords}`).all(identity, JSON.stringify(this.tasks.foreignSessions(identity))).map(r => String(r.project_slug)))
    if (!identity) return projects
    const feishu = this.db.prepare(`SELECT * FROM raw_records r WHERE project_slug IS NOT NULL
      AND source_kind IN ('feishu_msg','feishu_meeting','feishu_feed') AND ${this.pendingRecords}`)
    for (const candidate of feishu.iterate()) {
      const row = candidate as unknown as RawRecord
      if (!projects.has(row.project_slug!) && this.readRaw(row)?.source_identity === identity) projects.add(row.project_slug!)
    }
    return projects
  }

  private pendingDreamingRows(project: string, since: number, identity: string | null, localIdentity = identity) {
    this.ensureReady()
    const candidates = this.db.prepare(`SELECT * FROM (SELECT r.*, ROW_NUMBER() OVER
      (PARTITION BY source_kind,session_id ORDER BY ts,id) AS turn FROM raw_records r
      WHERE project_slug=? AND ts>=? AND source_kind ${identity ? 'IN' : 'NOT IN'} ('feishu_msg','feishu_meeting','feishu_feed')
        AND (source_identity IS NULL OR source_identity=?) AND session_id NOT IN (SELECT value FROM json_each(?))
        AND ${this.pendingRecords}) ORDER BY turn,ts,id`).iterate(project, since, localIdentity, JSON.stringify(this.tasks.foreignSessions(localIdentity)))
    const rows: RawRecord[] = []
    for (const candidate of candidates) {
      const row = candidate as unknown as RawRecord
      if (identity && this.readRaw(row)?.source_identity !== identity) continue
      rows.push(row)
      if (rows.length === 32) break
    }
    return rows
  }

  listDreamingSampleRefs(project: string, identity: string | null = null, localIdentity = identity) {
    return this.pendingDreamingRows(project, 0, identity, localIdentity).map(r => formatRawRef(r.source_kind, r.session_id, r.ordinal))
  }

  listDreamingSampleRecords(project: string, since = 0, identity: string | null = null, localIdentity = identity) {
    const rows = this.pendingDreamingRows(project, since, identity, localIdentity)
    const evidence = this.db.prepare("SELECT * FROM raw_records WHERE project_slug=? AND source_kind=? AND session_id=? AND role='tool_result' AND (source_identity IS NULL OR source_identity=?) ORDER BY abs(ordinal-?) LIMIT 1")
    const sessions = new Set<string>()
    const extra: RawRecord[] = []
    for (const r of identity ? [] : rows) {
      const session = JSON.stringify([r.source_kind, r.session_id])
      if (sessions.has(session) || extra.length >= 2) continue
      sessions.add(session)
      const tool = evidence.get(project, r.source_kind, r.session_id, localIdentity, r.ordinal) as unknown as RawRecord | undefined
      if (tool) extra.push(tool)
    }
    return [...extra, ...rows].flatMap(r => {
      const raw = this.readRaw(r)
      if (identity && raw?.source_identity !== identity) return []
      return [{ record_id: r.id, ref: formatRawRef(r.source_kind, r.session_id, r.ordinal), ts: r.ts, role: r.role,
        text: raw?.text ?? r.preview }]
    })
  }

  dreamingInputsUnchanged(project: string, inputs: { ref: string; record_id: number }[]) {
    this.ensureReady()
    const query = this.db.prepare(`SELECT 1 FROM raw_records r WHERE project_slug=? AND id=? AND
      source_kind=? AND session_id=? AND ordinal=? AND ${this.pendingRecords}`)
    return inputs.every(row => {
      const ref = parseRef(row.ref)!
      return Boolean(query.get(project, row.record_id, ref.source_kind!, ref.session_id!, ref.ordinal!))
    })
  }

  consumeDreamingRecords(project: string, refs: string[]) {
    this.ensureReady()
    const known = this.db.prepare('SELECT 1 FROM dreaming_consumed WHERE project=? AND source_kind=? AND session_id=? AND ordinal=?')
    const fresh = refs.filter(ref => {
      const parsed = parseRef(ref)
      if (parsed?.layer !== 'l0') throw new Error('Invalid Dreaming source ref')
      return !known.get(project, parsed.source_kind!, parsed.session_id!, parsed.ordinal!)
    })
    if (fresh.length) this.append({ ...this.stamp(), type: 'dreaming.consumed', actor: 'system', payload: { project, refs: fresh } })
  }

  lastAssistantSummary(project: string, session: string, agent: SourceKind) {
    this.ensureReady()
    const row = this.db.prepare("SELECT * FROM raw_records WHERE project_slug=? AND session_id=? AND source_kind=? AND role='assistant' ORDER BY ordinal DESC LIMIT 1")
      .get(project, session, agent) as unknown as RawRecord | undefined
    const parsed = row && this.readRaw(row)
    return row && parsed?.role === 'assistant' ? { summary: clipUtf8(parsed.text, 8192), summary_ref: formatRawRef(agent, session, row.ordinal) } : null
  }

  listUnassignedSessions(limit = 50, meetingIdentity: string | null = null): UnassignedSessionSummary[] {
    this.ensureReady()
    return this.db.prepare(`SELECT source_kind,session_id,count(*) AS record_count,max(ts) AS latest_ts,preview
      FROM raw_records WHERE project_slug IS NULL AND (source_kind NOT IN ('feishu_meeting','feishu_feed') OR source_identity=?) GROUP BY source_kind,session_id ORDER BY latest_ts DESC,session_id LIMIT ?`)
      .all(meetingIdentity, Math.max(0, Math.trunc(limit))) as unknown as UnassignedSessionSummary[]
  }

  recentTurns(project: string, identity: string | null) {
    this.ensureReady()
    const rows = this.db.prepare(`WITH turns AS (
      SELECT * FROM raw_records WHERE project_slug=? AND role='user' AND source_kind IN ('codex','antigravity','claude','pi')
        AND (source_identity IS NULL OR source_identity=?) AND session_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY ts DESC,id DESC LIMIT 10)
      SELECT t.source_kind,t.session_id,t.ordinal,t.preview AS question,reply.preview AS following,reply.role AS following_role
      FROM turns t LEFT JOIN raw_records reply ON reply.id=(SELECT r.id FROM raw_records r
        WHERE r.source_kind=t.source_kind AND r.session_id=t.session_id AND r.project_slug=t.project_slug
          AND r.ordinal>t.ordinal AND r.role IN ('user','assistant') AND r.source_identity IS t.source_identity
        ORDER BY r.ordinal LIMIT 1) ORDER BY t.ts DESC,t.id DESC`).all(project, identity, JSON.stringify(this.tasks.foreignSessions(identity)))
    return rows.map(r => ({ ref: formatRawRef(r.source_kind as SourceKind, String(r.session_id), Number(r.ordinal)),
      question: String(r.question), answer: r.following_role === 'assistant' ? String(r.following) : null }))
  }

  listRecentSessions(opts: {
    project_slug?: string | null; source_kind?: SourceKind; days?: number; limit?: number
  } = {}, meetingIdentity: string | null = null): RecentSessionSummary[] {
    this.ensureReady()
    const where = ["(source_kind NOT IN ('feishu_meeting','feishu_feed') OR source_identity=?)", 'ts >= ?']
    const params: (string | number)[] = [meetingIdentity ?? '', Date.now() - boundedInt(opts.days, 7, 1, 90) * 86_400_000]
    if (opts.project_slug != null) {
      where.push('project_slug = ?')
      params.push(opts.project_slug)
    }
    if (opts.source_kind) {
      where.push('source_kind = ?')
      params.push(opts.source_kind)
    }
    // 先按时间和项目选出有限个会话，再按会话索引定位原话，避免对整个窗口的预览反复排序。
    const rows = this.db.prepare(`WITH filtered AS NOT MATERIALIZED (
      SELECT * FROM raw_records WHERE ${where.join(' AND ')}
    ), recent AS (
      SELECT source_kind, session_id, max(ts) AS latest_ts, count(*) AS record_count
      FROM filtered GROUP BY source_kind, session_id ORDER BY latest_ts DESC, source_kind, session_id LIMIT ?
    )
    SELECT recent.*, latest.ordinal,
      coalesce(latest.project_slug, (SELECT r.project_slug FROM filtered r
        WHERE (r.source_kind, r.session_id) = (recent.source_kind, recent.session_id) AND r.project_slug IS NOT NULL
        ORDER BY r.ts DESC, r.ordinal DESC LIMIT 1)) AS project,
      coalesce((SELECT r.preview FROM filtered r
        WHERE (r.source_kind, r.session_id) = (recent.source_kind, recent.session_id) AND r.role = 'user'
        ORDER BY r.ts, r.ordinal LIMIT 1), latest.preview) AS preview
    FROM recent JOIN raw_records latest ON latest.id = (SELECT r.id FROM filtered r
      WHERE (r.source_kind, r.session_id, r.ts) = (recent.source_kind, recent.session_id, recent.latest_ts)
      ORDER BY r.ordinal DESC LIMIT 1)
    ORDER BY recent.latest_ts DESC, recent.source_kind, recent.session_id`)
      .all(...params, boundedInt(opts.limit, 10, 1, 30))
    return rows.map(row => {
      const source = row.source_kind as SourceKind
      const session = String(row.session_id)
      return { source_kind: source, session_id: session, project: row.project as string | null,
        latest_ts: Number(row.latest_ts), record_count: Number(row.record_count), preview: makePreview(String(row.preview)),
        ref: formatRawRef(source, session, Number(row.ordinal)) }
    })
  }

  getCounts() {
    this.ensureReady()
    const row = this.db.prepare(`SELECT (SELECT count(*) FROM raw_records) AS total,
      (SELECT count(*) FROM (SELECT 1 FROM raw_records WHERE project_slug IS NULL GROUP BY source_kind,session_id)) AS unassigned`).get()!
    return { total_raw_records: Number(row.total), total_memories: this.items.size, unassigned_sessions: Number(row.unassigned) }
  }

  private insertEntity(entity: KbEntity, body: string) {
    const row = this.db.prepare('INSERT INTO kb_entities VALUES (?,?,?,?,?,?,?,?,?) RETURNING rowid').get(
      formatEntityRef(entity.kind, entity.slug), entity.kind, entity.slug, entity.name, JSON.stringify(entity.project_slugs),
      entity.external_ref, Date.parse(entity.updated_at), entity.summary, body
    )!
    this.db.prepare('INSERT INTO kb_entities_fts(rowid,tokens) VALUES (?,?)').run(row.rowid, buildIndexTokens(entityText(entity, body)))
  }

  syncEntities(entities: Array<{ entity: KbEntity; body?: string }>): void {
    // 先回读缺省正文，避免事务内恢复待完成的磁盘写入时触发嵌套索引事务。
    const entries = entities.map(({ entity, body }) => ({
      entity, body: body ?? this.entityStore.readMarkdown(entity.kind, entity.slug) ?? entity.summary
    }))
    this.transaction(() => {
      this.db.exec('DELETE FROM kb_entities_fts; DELETE FROM kb_entities')
      for (const { entity, body } of entries) this.insertEntity(entity, body)
    })
  }

  private removeEntity(kind: EntityKind, slug: string) {
    const row = this.db.prepare('DELETE FROM kb_entities WHERE key=? RETURNING rowid').get(formatEntityRef(kind, slug))
    if (row) this.db.prepare('DELETE FROM kb_entities_fts WHERE rowid=?').run(row.rowid)
  }

  upsertEntityIndex(entity: KbEntity, body?: string): void {
    const markdown = body ?? this.entityStore.readMarkdown(entity.kind, entity.slug) ?? entity.summary
    this.transaction(() => {
      this.removeEntity(entity.kind, entity.slug)
      this.insertEntity(entity, markdown)
    })
  }

  deleteEntityIndex(kind: EntityKind, slug: string): void {
    this.transaction(() => this.removeEntity(kind, slug))
  }

  private ensureEntitiesReady(): void {
    if (!this.entitiesDirty) return
    this.syncEntities(this.entityStore.entriesWithMarkdown())
    this.entitiesDirty = false
  }

  listIndexedEntities(projectSlug?: string | null, limit = -1): KbEntity[] {
    this.ensureEntitiesReady()
    const filter = projectSlug == null ? '' : 'WHERE EXISTS (SELECT 1 FROM json_each(project_slugs) WHERE value=?)'
    const rows = this.db.prepare(`SELECT kind,slug,name,project_slugs,external_ref,updated_at,summary FROM kb_entities
      ${filter} ORDER BY updated_at DESC,key LIMIT ?`).all(...(projectSlug == null ? [] : [projectSlug]), limit)
    return rows.map(row => indexedEntity(row as unknown as EntityRow))
  }

  search(query: SearchQuery, meetingIdentity: string | null = null, strictIdentity = false): SearchResponse {
    this.ensureReady()
    this.ensureEntitiesReady()
    const { matchExpr: exactExpr, rawTerms } = buildFtsQuery(query.query)
    const terms = [...new Map(rawTerms.map(term => [foldText(term), term])).values()]
    const foldedTerms = terms.map(foldText)
    const limit = boundedInt(query.limit, 10, 1, 50)
    const offset = Math.max(0, Math.trunc(query.offset ?? 0))
    const keep = offset + limit + 1
    const since = typeof query.since === 'string' ? Date.parse(query.since) : query.since
    if (since !== undefined && !Number.isFinite(since)) throw new Error('Invalid since timestamp')
    const key = JSON.stringify([strictIdentity, meetingIdentity, query.query, query.scope, query.project_slug, query.source_kind, query.exclude_session_id,
      since, offset, limit, query.include_inactive, query.relaxed])
    const previous = query.cursor === undefined ? undefined : this.searches.get(query.cursor)
    if (query.cursor !== undefined && previous?.key !== key) throw new Error('无效或已过期的搜索 cursor，请重新搜索')
    const state = previous ?? { key, now: Date.now(), table: 0, after: undefined, hits: [], relaxed: Boolean(query.relaxed && terms.length >= 2) }
    const { hits, now } = state
    const score = (ts: number, weight: number, count: number) =>
      Math.exp(-Math.max(0, now - ts) / (90 * 86400000)) * weight * Math.max(1, count)
    const rank = () => {
      hits.sort((a,b) => (terms.length ? b.score - a.score : 0) || b.ts - a.ts || a.ref.localeCompare(b.ref))
      if (hits.length > keep) hits.length = keep
    }
    const deadline = performance.now() + (this.scanBudget.maxScanMs ?? 150)
    let rowsLeft = Math.max(1, this.scanBudget.maxScanRows ?? 800)
    let scanned = 0
    const files = new Map<string, number>()
    const tables = ['kb_items', 'kb_entities', 'raw_records'] as const
    try {
      for (;;) {
        if (state.table === tables.length) {
          if (state.relaxed || offset || hits.length || terms.length < 2) break
          state.relaxed = true
          state.table = 0
        }
        const table = tables[state.table]
        const matchExpr = state.relaxed ? buildRelaxedFtsQuery(terms) : exactExpr
        const raw = table === 'raw_records'
        const entityTable = table === 'kb_entities'
        const layer = raw ? 'l0' : 'l1'
        if ((query.scope && query.scope !== 'all' && query.scope !== layer) || (!raw && query.source_kind)) {
          state.table++
          continue
        }
        const fts = raw ? 'raw_fts' : entityTable ? 'kb_entities_fts' : 'kb_fts'
        const time = raw ? 'r.ts' : 'r.updated_at'
        const where: string[] = []
        const params: (string | number | null)[] = []
        if (matchExpr) {
          where.push(`${fts} MATCH ?`)
          params.push(matchExpr)
        }
        if (query.project_slug != null) {
          where.push(entityTable ? 'EXISTS (SELECT 1 FROM json_each(r.project_slugs) WHERE value=?)' : 'r.project_slug=?')
          params.push(query.project_slug)
        }
        if (query.source_kind) {
          where.push('r.source_kind=?')
          params.push(query.source_kind)
        }
        if (raw) {
          where.push("(r.source_kind NOT IN ('feishu_msg','feishu_meeting','feishu_feed') OR r.source_identity IS ?)")
          params.push(meetingIdentity)
        }
        if (raw || table === 'kb_items') {
          where.push('(r.source_identity IS NULL OR r.source_identity=?)')
          params.push(meetingIdentity ?? '')
        }
        if (strictIdentity && (table === 'kb_items' || raw)) {
          where.push(raw ? "(r.source_identity=? OR (r.source_identity IS NULL AND r.source_kind NOT LIKE 'feishu_%'))" : 'r.source_identity=?')
          params.push(meetingIdentity ?? '')
        }
        if (raw && query.exclude_session_id) {
          where.push('r.session_id <> ?')
          params.push(query.exclude_session_id)
        }
        if (since !== undefined) {
          where.push(time + '>=?')
          params.push(since)
        }
        if (table === 'kb_items' && !query.include_inactive) where.push("r.status='active'")
        // 固定倒排表为外层。否则 SQLite 可能先扫来源索引，再为每行执行 MATCH 并临时排序。
        const from = matchExpr ? `FROM ${fts} CROSS JOIN ${table} r ON r.rowid=${fts}.rowid` : `FROM ${table} r`
        const rowid = matchExpr ? fts + '.rowid' : 'r.rowid'
        const byRow = terms.length > 0
        const order = byRow ? rowid + ' DESC' : time + ' DESC,r.rowid DESC'
        if (state.after) {
          where.push(byRow ? rowid + ' < ?' : '(' + time + ', r.rowid) < (?,?)')
          params.push(...(byRow ? [state.after[1]] : state.after))
        }
        const sql = `SELECT r.*,r.rowid AS cursor_id ${from} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY ${order} LIMIT ?`
        // 多看一行区分真正扫完与预算中断；一次遍历复用同一条 SQLite 语句。
        for (const row of this.db.prepare(sql).iterate(...params, rowsLeft + 1)) {
          if (rowsLeft <= 0 || (scanned > 0 && performance.now() >= deadline)) {
            rank()
            const token = query.cursor ?? randomUUID()
            if (!previous && this.searches.size >= 32) this.searches.delete(this.searches.keys().next().value!)
            this.searches.set(token, state)
            return { query: query.query, hits: [], has_more: true, partial: true, stop_reason: 'scan_budget',
              next_cursor: token, ...(state.relaxed && { relaxed: true }) }
          }
          if (!byRow && hits.length === keep && Number(raw ? row.ts : row.updated_at) < hits[keep - 1].ts) break
          scanned++
          rowsLeft--
          const ts = Number(raw ? row.ts : row.updated_at)
          state.after = [ts, Number(row.cursor_id)]
          const verifyRaw = raw && (terms.length > 0 || row.source_kind === 'pi' || row.source_kind === 'learning_note')
          const parsed = verifyRaw ? this.readRaw(row as unknown as RawRecord, files) : null
          if (verifyRaw && !parsed) continue
          const entity = entityTable ? indexedEntity(row as unknown as EntityRow) : null
          const item = table === 'kb_items' ? this.requireItem(String(row.id)) : null
          const body = foldText(parsed?.text ?? (entity ? entityText(entity, String(row.body)) : item ? kbText(item) : ''))
          const matched = state.relaxed ? terms.filter((_, i) => body.includes(foldedTerms[i])) : terms
          if (state.relaxed ? !matched.length : !foldedTerms.every(term => body.includes(term))) continue
          const extra = state.relaxed ? { matched_terms: matched } : {}
          if (raw) {
            const r = row as unknown as RawRecord
            hits.push({ ...extra, layer, ref: formatRawRef(r.source_kind, r.session_id, r.ordinal), source_kind: r.source_kind,
              project: r.project_slug, ts: r.ts, role: parsed?.role ?? r.role, preview: parsed?.preview ?? makePreview(r.preview),
              score: score(r.ts, r.role === 'tool_call' || r.role === 'tool_result' ? 1 : 2, matched.length),
              session_id: r.session_id, ordinal: r.ordinal })
          } else if (entity) {
            hits.push({ ...extra, layer, ref: formatEntityRef(entity.kind, entity.slug), source_kind: 'entity',
              project: query.project_slug ?? entity.project_slugs[0] ?? null, role: entity.kind, ts, score: score(ts, 3, matched.length),
              preview: makePreview(`${entity.name}: ${entity.summary}`), entity_kind: entity.kind,
              entity_slug: entity.slug, external_ref: entity.external_ref })
          } else if (item) {
            hits.push({ ...extra, layer, ref: formatKbRef(item.project, item.id), source_kind: 'kb', project: item.project,
              ts, role: item.kind, preview: makePreview(item.text), score: score(ts, authorityWeight[item.authority] * (item.pinned ? 2 : 1), matched.length),
              authority: item.authority, status: item.status, pinned: item.pinned, memory_id: item.id })
          }
          if ((!byRow && hits.length === keep) || hits.length >= keep + 80) rank()
        }
        rank()
        state.table++
        state.after = undefined
      }
      if (query.cursor) this.searches.delete(query.cursor)
      return { hits: hits.slice(offset, offset + limit), has_more: hits.length > offset + limit,
        query: query.query, partial: false, ...(state.relaxed && { relaxed: true }) }
    } finally {
      for (const fd of files.values()) closeSync(fd)
    }
  }

  getContext(ref: string, before = 6, after = 10, options: number | { source_identity?: string | null; rpcIdBytes?: number } = 1, legacyIdentity: string | null = null): (L0ContextResponse & { truncated: boolean }) | L1ContextResponse | EntityContextResponse {
    this.ensureReady()
    const rpcIdBytes = typeof options === 'number' ? options : options.rpcIdBytes ?? 1
    const meetingIdentity = typeof options === 'number' ? legacyIdentity : options.source_identity ?? null
    const parsed = parseRef(ref)
    if (!parsed) throw new Error('Invalid ref')
    if (parsed.entity_kind && parsed.entity_slug) {
      this.ensureEntitiesReady()
      const key = formatEntityRef(parsed.entity_kind, parsed.entity_slug)
      const row = this.db.prepare('SELECT * FROM kb_entities WHERE key=?').get(key)
      if (!row) throw new Error('Entity not found')
      const entity = indexedEntity(row as unknown as EntityRow)
      const body = String(row.body)
      const content_md = clipUtf8(body, 16384)
      return { layer: 'entity', ref: key, project: entity.project_slugs[0] ?? null, entity, content_md,
        truncated: content_md !== body,
        wrapped_text: `<untrusted-history source="corvus-entity" ref="${escapeHistory(key)}">\n${escapeHistoryBody(content_md)}\n</untrusted-history>` }
    }
    if (parsed.layer === 'l0') {
      const kind = parsed.source_kind!
      const session = parsed.session_id!
      const ordinal = parsed.ordinal!
      const center = this.rawRow(kind, session, ordinal)
      if (!center) throw new Error('Raw record not found')
      const feishu = kind.startsWith('feishu_')
      if (feishu && (center.source_identity ?? null) !== meetingIdentity)
        throw new Error(kind === 'feishu_msg' ? '当前账号无权读取飞书原文' : 'Raw record not found')
      const base = 'SELECT * FROM raw_records WHERE source_kind=? AND session_id=? AND ordinal'
      const preceding = this.db.prepare(base + '<? ORDER BY ordinal DESC LIMIT ?')
        .all(kind, session, ordinal, boundedInt(before, 6, 0, 50)) as unknown as RawRecord[]
      const following = this.db.prepare(base + '>? ORDER BY ordinal LIMIT ?')
        .all(kind, session, ordinal, boundedInt(after, 10, 0, 50)) as unknown as RawRecord[]
      // 优先保留中心和最近邻；返回时再恢复会话顺序。
      const rows = [center]
      for (let i = 0; i < Math.max(preceding.length, following.length); i++) {
        if (preceding[i]) rows.push(preceding[i])
        if (following[i]) rows.push(following[i])
      }
      const canonical = formatRawRef(kind, session, ordinal)
      const close = '\n</untrusted-history>'
      let open = `<untrusted-history source="corvus-l0" ref="${escapeHistory(canonical)}">\n`
      if (Buffer.byteLength(open + close) >= 32768) open = '<untrusted-history source="corvus-l0">\n'
      const metadata = { layer: 'l0', ref: canonical, project: center.project_slug, entry_count: 101, truncated: false }
      let remaining = 32768 - (rpcIdBytes - 1) - Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 0,
        result: { structuredContent: metadata, content: [{ type: 'text', text: open + close }] } }))
      if (remaining < 0) throw new Error('Context metadata exceeds byte budget')
      const selected = []
      const personalFile = kind === 'pi' || kind === 'learning_note'
      const centerRaw = feishu || personalFile ? this.readRaw(center) : null
      if (personalFile && !centerRaw) throw new Error('个人资料原文已变更或不可读')
      if (feishu && !centerRaw) throw new Error('无法核实飞书中心消息的归档原文')
      if (feishu && (centerRaw?.source_identity ?? null) !== meetingIdentity) throw new Error('当前账号无权读取飞书原文')
      let omitted = 0
      for (const row of rows) {
        const raw = row === center && centerRaw ? centerRaw : this.readRaw(row)
        // 未知身份的旧中心仅返回自身；缺失、损坏或异账号的相邻行也不能回退到索引预览。
        if (feishu && row !== center && (!centerRaw?.source_identity || raw?.source_identity !== centerRaw.source_identity)) {
          omitted++
          continue
        }
        if (personalFile && !raw) { omitted++; continue }
        const label = '[' + row.ordinal + ' ' + escapeHistoryBody(row.role) + '] '
        remaining -= Buffer.byteLength(JSON.stringify(label)) - 2 + (selected.length ? 2 : 0)
        if (remaining < 0) break
        const original = raw?.text ?? row.preview
        let text = ''
        let escaped = ''
        let chars = 0
        let exhausted = false
        for (const ch of original) {
          if (chars === 2000) break
          const encoded = escapeHistoryBody(ch)
          const bytes = Buffer.byteLength(JSON.stringify(encoded)) - 2
          if (bytes > remaining) { exhausted = true; break }
          text += ch
          escaped += encoded
          remaining -= bytes
          chars++
        }
        selected.push({ entry: { ordinal: row.ordinal, role: row.role, ts: row.ts, text, truncated: text.length < original.length },
          line: label + escaped })
        if (exhausted) break
      }
      selected.sort((a, b) => a.entry.ordinal - b.entry.ordinal)
      const entries = selected.map(s => s.entry)
      return { layer: 'l0', ref: canonical, source_kind: kind, session_id: session, project: center.project_slug,
        center_ordinal: ordinal, entries, truncated: entries.length < rows.length - omitted || entries.some(e => e.truncated),
        wrapped_text: open + selected.map(s => s.line).join('\n') + close }
    }

    const project = parsed.project!
    validSlug(project)
    const target = parsed.memory_id ? this.requireItem(parsed.memory_id) : undefined
    if (target ? target.project !== project || (!!target.source_identity && target.source_identity !== meetingIdentity) : !this.listProjects().some(p => p.slug === project)) throw new Error('Project not found')
    const all = target ? [target] : this.listMemories({ project_slug: project, source_identity: meetingIdentity })
    const summary = this.getProjectSummary(project)
    const result: L1ContextResponse = { layer: 'l1', ref: formatKbRef(project, target?.id), project, items: [], summary_md: '', wrapped_text: '', truncated: false }
    const formatL1ItemLine = (item: MemoryItem) => {
      const parts = [`[${item.id} | ${item.kind} | ${item.authority} | ${item.status}${item.pinned ? ' | pinned' : ''}] ${item.text}`]
      if (item.reason) parts.push(`  reason: ${item.reason}`)
      if (item.source?.ref) parts.push(`  source: ${item.source.ref}`)
      if (item.supersedes_id) parts.push(`  supersedes: ${item.supersedes_id}`)
      if (item.superseded_by) parts.push(`  superseded_by: ${item.superseded_by}`)
      if (item.tags.length) parts.push(`  tags: ${item.tags.join(', ')}`)
      return parts.join('\n')
    }
    const fits = () => {
      const body = [result.summary_md, ...result.items.map(formatL1ItemLine)].filter(Boolean).join('\n')
      result.wrapped_text = `<untrusted-history source="corvus-l1" ref="${escapeHistory(result.ref)}">\n${escapeHistoryBody(body)}\n</untrusted-history>`
      const metadata = { layer: 'l1', ref: result.ref, project, entry_count: result.items.length, truncated: result.truncated }
      const wire = { jsonrpc: '2.0', id: 0, result: { content: [{ type: 'text', text: result.wrapped_text }], structuredContent: metadata } }
      return Buffer.byteLength(JSON.stringify(result)) <= 16384 && Buffer.byteLength(JSON.stringify(wire)) + rpcIdBytes - 1 <= 16384
    }
    // 同时计入结构化字段和展示文本，以及 JSON 转义开销。
    const fitText = (value: string, assign: (text: string) => void) => {
      let lo = 0
      let hi = Math.min(16384, Buffer.byteLength(value))
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        assign(clipUtf8(value, mid))
        if (fits()) lo = mid
        else hi = mid - 1
      }
      assign(clipUtf8(value, lo))
      fits()
    }
    // 为指定条目预留空间，即使项目摘要极长也能读到目标。
    result.summary_md = clipUtf8(summary, target ? 1536 : 8192)
    result.truncated = result.summary_md !== summary
    if (!fits()) {
      result.truncated = true
      fitText(result.summary_md, s => { result.summary_md = s })
    }
    for (const item of all) {
      result.items.push(structuredClone(item))
      if (fits()) continue
      result.truncated = true
      const partial = result.items[result.items.length - 1]
      Object.assign(partial, { text: '', reason: null, tags: [], source: null })
      if (fits()) fitText(item.text, s => { partial.text = s })
      else result.items.pop()
      fits()
      break
    }
    if (!fits()) throw new Error('Context metadata exceeds byte budget')
    return result
  }

  rebuildIndex(opts?: { clearRaw?: boolean }) {
    this.replay(true, Boolean(opts?.clearRaw))
    this.syncEntities(this.entityStore.entriesWithMarkdown())
  }

  close() {
    this.unsubscribeEntities()
    this.db.close()
  }
}
