import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { appendFileSync, closeSync, existsSync, readSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { formatFeishuArchiveLine, parseFeishuLine } from '../shared/raw-line.ts'
import { formatRawRef, type CollectorStoreSink, type FeishuRawMessage, type RawRecordInput } from '../types.ts'
import { sortFeishuMessages } from './lark-cli.ts'

export interface ArchivedFeishuMessage extends FeishuRawMessage {
  ordinal: number
  ref: string
  project_slug: string | null
  /** 采集该消息时的登录身份（用户 open_id 或自建应用 app_id），防止跨账号恢复误发通知 */
  source_identity?: string | null
}

interface ContextOnlyRef { id: string; ordinal: number; ref: string; project_slug: string | null }
interface ChatState { next_ordinal: number; latest_ts: number; seen?: string[]; context_only_refs?: ContextOnlyRef[] }
interface Append { entry: ArchivedFeishuMessage; line: string; record: RawRecordInput; context_only?: boolean; promotion_offset?: number }
interface State { chats: Record<string, ChatState>; pending?: Append[]; index_generation?: string; pending_triage?: ArchivedFeishuMessage[]; self_sent_ids?: string[] }

function chatDirectory(root: string, id: string) {
  const safe = /^[a-z0-9_-]{1,160}$/.test(id) ? id : '~' + createHash('sha256').update(id).digest('hex')
  return join(root, safe, 'messages')
}

interface Location {
  ordinal: number; ref: string; project_slug: string | null; status: 'context_only' | 'triaged'
  file_path: string; byte_offset: number; byte_len: number
  chat_id: string; message_id: string; identity: string
}

function readIndexedMessage(row: Location) {
  const fd = openSync(row.file_path, 'r')
  try {
    const buf = Buffer.alloc(row.byte_len)
    if (readSync(fd, buf, 0, buf.length, row.byte_offset) !== buf.length) throw new Error('飞书归档行不完整')
    const parsed = parseFeishuLine(buf.toString(), -1)
    if (!parsed?.message || parsed.message.chat_id !== row.chat_id || parsed.message.message_id !== row.message_id ||
        parsed.ordinal !== row.ordinal || (parsed.source_identity ?? '') !== row.identity) {
      throw new Error('飞书归档行与索引身份或消息位置不一致，请重建索引')
    }
    return parsed
  } finally { closeSync(fd) }
}

export class FeishuArchive {
  private readonly dir: string
  private readonly path: string
  private readonly sink: CollectorStoreSink
  private readonly db: DatabaseSync
  private readonly find
  private readonly put
  constructor(dataDir: string, storeSink: CollectorStoreSink, private readonly source: 'feishu_msg' | 'feishu_feed' = 'feishu_msg') {
    this.dir = join(dataDir, 'raw', this.source === 'feishu_feed' ? 'feed' : 'chats')
    const stateDir = this.source === 'feishu_feed' ? 'feishu/feed' : 'feishu'
    this.path = join(dataDir, stateDir, 'archive-state.json')
    this.sink = storeSink
    const indexPath = join(dataDir, stateDir, 'message-index.sqlite')
    mkdirSync(dirname(indexPath), { recursive: true })
    closeSync(openSync(indexPath, 'a', 0o600))
    this.db = new DatabaseSync(indexPath)
    try {
      this.db.exec(`CREATE TABLE IF NOT EXISTS messages (
        identity TEXT, chat_id TEXT, message_id TEXT, ordinal INTEGER, ref TEXT, project_slug TEXT,
        status TEXT, file_path TEXT, byte_offset INTEGER, byte_len INTEGER, ts INTEGER,
        PRIMARY KEY(identity,chat_id,message_id)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS recent ON messages(chat_id,ts DESC,ordinal DESC)`)
      this.find = this.db.prepare('SELECT * FROM messages WHERE identity=? AND chat_id=? AND message_id=?')
      this.put = this.db.prepare('INSERT OR REPLACE INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      if (!this.db.prepare('PRAGMA user_version').get()?.user_version) {
        const state = this.load()
        this.finish(state)
        this.reindex(state)
        state.index_generation = this.sink.getIndexGeneration?.()
        writePrivateJson(this.path, state)
        this.db.exec('PRAGMA user_version=1')
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close() { this.db.close() }

  hasMessage(identity: string | null, chatId: string, messageId: string) {
    return !!this.find.get(identity ?? '', chatId, messageId)
  }

  triageMessages(item: { chat_id: string; source_identity?: string | null }, refs: string[]) {
    if (!refs.length) return []
    const rows = this.db.prepare('SELECT * FROM messages WHERE identity=? AND chat_id=? AND ref IN (SELECT value FROM json_each(?))')
      .all(item.source_identity ?? '', item.chat_id, JSON.stringify(refs)) as unknown as Location[]
    return rows.flatMap(row => {
      try {
        const parsed = readIndexedMessage(row)
        return parsed.message ? [parsed.message] : []
      } catch { return [] }
    })
  }

  private load() { return readPrivateJson<State>(this.path, { chats: {} }) }

  getPendingTriage(): ArchivedFeishuMessage[] {
    const state = this.load()
    this.finish(state)
    return state.pending_triage ?? []
  }

  ackTriaged(refs: string[]) {
    if (!refs.length) return
    const state = this.load()
    const ack = new Set(refs)
    state.pending_triage = (state.pending_triage ?? []).filter(entry => !ack.has(entry.ref))
    writePrivateJson(this.path, state)
  }

  selfSentIds() { return new Set(this.load().self_sent_ids ?? []) }
  recordSelfSentId(messageId: string) {
    if (!messageId) return
    const state = this.load()
    const known = state.self_sent_ids?.includes(messageId)
    const pending = state.pending_triage ?? []
    state.pending_triage = pending.filter(entry => entry.message_id !== messageId)
    if (known && pending.length === state.pending_triage.length) return
    if (!known) state.self_sent_ids = [...(state.self_sent_ids ?? []), messageId].slice(-500)
    writePrivateJson(this.path, state)
  }

  private finish(state: State): ArchivedFeishuMessage[] {
    const appends = state.pending ?? []
    if (!appends.length) return []
    // 先记录既定偏移，再写原文和索引。中断后按相同偏移重放，序号与文件均不会重复追加。
    const files = new Map<string, number>()
    try {
      for (const { line, record, promotion_offset } of appends) {
        let fd = files.get(record.file_path)
        if (fd === undefined) {
          mkdirSync(dirname(record.file_path), { recursive: true })
          try { fd = openSync(record.file_path, 'r+') }
          catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
            fd = openSync(record.file_path, 'wx+', 0o600)
          }
          files.set(record.file_path, fd)
        }
        const offset = promotion_offset ?? record.byte_offset
        if (fstatSync(fd).size < offset) throw new Error('飞书归档文件缺失前序消息')
        const bytes = Buffer.from(line + '\n')
        let written = 0
        while (written < bytes.length) {
          written += writeSync(fd, bytes, written, bytes.length - written, offset + written)
        }
      }
      for (const fd of files.values()) fsyncSync(fd)
    } finally { for (const fd of files.values()) closeSync(fd) }
    this.sink.upsertRawRecords(appends.filter(a => a.promotion_offset === undefined).map(a => a.record), { keepFirst: true })
    const promotions = appends.filter(a => a.promotion_offset !== undefined)
    if (promotions.length) this.sink.upsertRawRecords(promotions.map(a => a.record))
    this.db.exec('BEGIN')
    try {
      for (const { entry, record, context_only } of appends) {
        this.put.run(entry.source_identity ?? '', entry.chat_id, entry.message_id, entry.ordinal, entry.ref, entry.project_slug,
          context_only ? 'context_only' : 'triaged', record.file_path, record.byte_offset, record.byte_len, record.ts)
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    // context_only 补拉前文仅落盘与入 L0 索引，绝不塞进 pending_triage 避免触发分诊风暴
    const selfSent = new Set(state.self_sent_ids)
    const triageEntries = appends.filter(a => !a.context_only && !selfSent.has(a.entry.message_id)).map(a => a.entry)
    if (triageEntries.length) {
      state.pending_triage = (state.pending_triage ?? []).concat(triageEntries)
    }
    delete state.pending
    writePrivateJson(this.path, state)
    return appends.map(a => a.entry)
  }

  private reindex(state: State) {
    Object.setPrototypeOf(state.chats, null)
    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM messages')
      const dirs = existsSync(this.dir) ? readdirSync(this.dir, { withFileTypes: true }) : []
      const knownChats = new Map(Object.keys(state.chats).map(id => [chatDirectory(this.dir, id), id]))
      for (const folder of dirs) {
        const dir = join(this.dir, folder.name, 'messages')
        if (!folder.isDirectory() || !existsSync(dir)) continue
        for (const day of readdirSync(dir).filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))) {
          const file_path = join(dir, day)
          const bytes = readFileSync(file_path)
          // 晋升标记追加在同一日文件内，不改动原文与字节偏移。
          const promotions = new Map<number, string | null>()
          const legacyContext = new Set<number>()
          const migrated: number[] = []
          for (const line of bytes.toString().split('\n')) {
            const marker = /^<!-- corvus-context:(\d+) -->$/.exec(line)
            if (marker) legacyContext.add(Number(marker[1]))
            if (!line.startsWith('<!-- corvus-promoted:') || !line.endsWith(' -->')) continue
            try {
              const { ordinal, project_slug } = JSON.parse(line.slice('<!-- corvus-promoted:'.length, -4))
              if (Number.isSafeInteger(ordinal)) promotions.set(ordinal, project_slug)
            } catch { /* 跳过损坏标记。 */ }
          }
          let records: RawRecordInput[] = []
          for (let offset = 0; offset < bytes.length;) {
            const newline = bytes.indexOf(10, offset)
            const end = newline < 0 ? bytes.length : newline
            const line = bytes.toString('utf8', offset, end)
            const parsed = parseFeishuLine(line)
            const msg = parsed?.message
            const chatId = msg?.chat_id ?? knownChats.get(dir)
            if (parsed && chatId && chatDirectory(this.dir, chatId) === dir) {
              const chat = state.chats[chatId] ??= { next_ordinal: 0, latest_ts: 0 }
              chat.next_ordinal = Math.max(chat.next_ordinal, parsed.ordinal + 1)
              chat.latest_ts = Math.max(chat.latest_ts, parsed.ts)
              const promoted = promotions.has(parsed.ordinal)
              const project = this.sink.getSessionProjectOverride(this.source, chatId) ??
                (promoted ? promotions.get(parsed.ordinal) : parsed.project_slug) ?? null
              if (msg) {
                const oldContext = chat.context_only_refs?.some(row => row.ordinal === parsed.ordinal && row.id === msg.message_id)
                if (oldContext && !promoted && !parsed.context_only && !legacyContext.has(parsed.ordinal)) migrated.push(parsed.ordinal)
                const context = !promoted && (parsed.context_only || oldContext || legacyContext.has(parsed.ordinal))
                this.put.run(parsed.source_identity ?? '', chatId, msg.message_id, parsed.ordinal,
                  formatRawRef(this.source, chatId, parsed.ordinal), project, context ? 'context_only' : 'triaged',
                  file_path, offset, end - offset, parsed.ts)
              }
              records.push({ source_kind: this.source, source_identity: parsed.source_identity, session_id: chatId, project_slug: project, ordinal: parsed.ordinal,
                role: parsed.role, ts: parsed.ts, file_path, byte_offset: offset, byte_len: end - offset,
                preview: parsed.preview, index_text: parsed.text })
            }
            if (records.length === 256) { this.sink.upsertRawRecords(records, { keepFirst: true }); records = [] }
            offset = end + 1
          }
          if (records.length) this.sink.upsertRawRecords(records, { keepFirst: true })
          if (migrated.length) appendFileSync(file_path, migrated.map(n => `<!-- corvus-context:${n} -->\n`).join(''), { flush: true })
        }
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    for (const chat of Object.values(state.chats)) {
      delete chat.seen
      delete chat.context_only_refs
    }
  }

  /** 从本地按天归档逆序读取指定群最近若干条合格历史消息（复用脱敏解析并按采集身份隔离，防跨账号串背景） */
  readRecentChatMessages(
    chatId: string,
    options: {
      excludeRefs?: ReadonlySet<string>
      excludeMessageIds?: ReadonlySet<string>
      sourceIdentity?: string | null
      beforeTs?: number
      referenceIds?: ReadonlySet<string>
      limit?: number
    } = {}
  ): ArchivedFeishuMessage[] {
    const limit = Math.max(0, Math.min(30, options.limit ?? 12))
    if (!chatId || limit === 0) return []
    const collected: ArchivedFeishuMessage[] = []
    const picked = new Set<string>()
    const identity = options.sourceIdentity ?? ''
    const add = (row: Location) => {
      if (picked.has(row.ref) || options.excludeRefs?.has(row.ref) || options.excludeMessageIds?.has(row.message_id)) return
      let parsed
      try { parsed = readIndexedMessage(row) }
      catch { return }
      if (!parsed.message || parsed.ts > (options.beforeTs ?? Infinity)) return
      picked.add(row.ref)
      collected.push({ ...parsed.message, ordinal: row.ordinal, ref: row.ref, project_slug: row.project_slug,
        source_identity: parsed.source_identity })
    }
    for (const id of options.referenceIds ?? []) {
      if (collected.length >= limit) break
      const row = this.find.get(identity, chatId, id) as unknown as Location | undefined
      if (row) add(row)
    }
    const query = this.db.prepare(`SELECT * FROM messages WHERE chat_id=? AND ts<=? AND (? IS NULL OR identity=?)
      ORDER BY ts DESC, ordinal DESC`)
    for (const row of query.iterate(chatId, options.beforeTs ?? Number.MAX_SAFE_INTEGER,
      'sourceIdentity' in options ? identity : null, identity)) {
      if (collected.length >= limit) break
      add(row as unknown as Location)
    }
    return sortFeishuMessages(collected).slice(-limit)
  }

  neighbors(entry: ArchivedFeishuMessage, warn?: (warning: string) => void) {
    const query = (before: boolean) => this.db.prepare(`SELECT * FROM messages WHERE identity=? AND chat_id=?
      AND ordinal ${before ? '<' : '>'} ? ORDER BY ordinal ${before ? 'DESC' : 'ASC'} LIMIT 6`)
      .all(entry.source_identity ?? '', entry.chat_id, entry.ordinal) as unknown as Location[]
    return [...query(true), ...query(false)].sort((a,b) => Math.abs(a.ordinal-entry.ordinal) - Math.abs(b.ordinal-entry.ordinal))
      .flatMap(row => {
        let parsed
        try { parsed = readIndexedMessage(row) }
        catch (error) {
          warn?.('[corvus] 跳过损坏的分享群邻居 ' + row.ref + '：' + String(error))
          return []
        }
        return parsed.message ? [{ ...parsed.message, ordinal: row.ordinal, ref: row.ref, project_slug: row.project_slug,
          source_identity: parsed.source_identity }] : []
      })
  }

  ingestMessages(
    messages: FeishuRawMessage[],
    chatBindings: Map<string, string | null>,
    sourceIdentity: string | null = null,
    options: { contextOnly?: boolean } = {}
  ): ArchivedFeishuMessage[] {
    const state = this.load()
    Object.setPrototypeOf(state.chats, null)
    const recovered = this.finish(state)
    const generation = this.sink.getIndexGeneration?.()
    if (generation && generation !== state.index_generation) {
      this.reindex(state)
      state.index_generation = generation
      writePrivateJson(this.path, state)
    }
    const sizes = new Map<string, number>()
    const incoming = new Map<string, Set<string>>()
    const appends: Append[] = []
    const ignored = new Set(state.self_sent_ids)
    for (const msg of messages) {
      if (!msg.chat_id || !msg.message_id || ignored.has(msg.message_id) || !msg.text.trim()) continue
      const key = msg.chat_id
      const chat = state.chats[key] ??= { next_ordinal: 0, latest_ts: 0 }
      const ids = incoming.get(key) ?? new Set<string>()
      if (ids.has(msg.message_id)) continue
      ids.add(msg.message_id)
      incoming.set(key, ids)

      const project_slug = this.sink.getSessionProjectOverride(this.source, msg.chat_id) ?? chatBindings.get(msg.chat_id) ?? null
      const existing = this.find.get(sourceIdentity ?? '', msg.chat_id, msg.message_id) as unknown as Location | undefined
      if (existing) {
        if (options.contextOnly || existing.status === 'triaged') continue
        const parsed = readIndexedMessage(existing)
        const { ordinal, ref, file_path, byte_offset, byte_len } = existing
        const line = '<!-- corvus-promoted:' + JSON.stringify({ ordinal, project_slug }) + ' -->'
        const promotion_offset = sizes.get(file_path) ?? statSync(file_path).size
        sizes.set(file_path, promotion_offset + Buffer.byteLength(line) + 1)
        appends.push({ entry: { ...msg, text: parsed.text, project_slug, ordinal, ref, source_identity: sourceIdentity },
          line, promotion_offset, record: { source_kind: this.source, source_identity: sourceIdentity, session_id: msg.chat_id,
            project_slug, ordinal, role: parsed.role, ts: parsed.ts, file_path, byte_offset, byte_len,
            preview: parsed.preview, index_text: parsed.text } })
        continue
      }
      const file_path = join(chatDirectory(this.dir, msg.chat_id), new Date(msg.ts).toISOString().slice(0, 10) + '.md')
      const ordinal = chat.next_ordinal
      const sender_name = [msg.sender_name, msg.sender_id].map(n => n.replace(/[\r\n*`<>]+/g, ' ').trim()).find(Boolean) || 'unknown'
      const formatted = formatFeishuArchiveLine({ ...msg, ordinal, sender_name, project_slug, source_identity: sourceIdentity, context_only: options.contextOnly })
      // 展示区转义用户伪造的元数据注释起点，末尾的结构化注释保留原始正文。
      const split = formatted.lastIndexOf(' <!-- corvus-feishu:{"ordinal":' + ordinal + ',"message_id":')
      const line = formatted.slice(0, split).replaceAll('<!--', '&lt;!--') + formatted.slice(split)
      const parsed = parseFeishuLine(line)
      if (!parsed) continue
      const byte_len = Buffer.byteLength(line)
      const byte_offset = sizes.get(file_path) ?? statSync(file_path, { throwIfNoEntry: false })?.size ?? 0
      sizes.set(file_path, byte_offset + byte_len + 1)
      const ref = formatRawRef(this.source, msg.chat_id, ordinal)
      appends.push({ entry: { ...msg, text: parsed.text, project_slug, ordinal, ref, source_identity: sourceIdentity },
        line, record: { source_kind: this.source, source_identity: sourceIdentity, session_id: msg.chat_id, project_slug, ordinal, role: parsed.role,
          ts: msg.ts, file_path, byte_offset, byte_len, preview: parsed.preview, index_text: parsed.text },
        ...(options.contextOnly ? { context_only: true } : {}) })
      chat.next_ordinal++
      chat.latest_ts = Math.max(chat.latest_ts, msg.ts)
    }
    if (!appends.length) return recovered
    state.pending = appends
    writePrivateJson(this.path, state)
    return recovered.concat(this.finish(state))
  }
}
