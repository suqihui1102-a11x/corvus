import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { type CorvusStore, clipUtf8 } from '../core/store.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { formatRawRef, taskDateMillis, type FeishuConfig } from '../types.ts'
import { meetingSession, parseMeetingLine, type MeetingLine } from '../shared/raw-line.ts'
import { redactSecrets } from '../shared/redact.ts'
import { formatLarkIso, type LarkCliAdapter } from './lark-cli.ts'

const maxSearchWindow = 25 * 86400_000
const retention = 48 * 3600_000
type Recent = { token: string; title: string; app_link: string; seen: number; pending: boolean; extracted_version?: string }
type Progress = { end: number; recent: Recent[] }
type TodoFields = Required<Pick<MeetingLine, 'text' | 'owner_ids' | 'owner_name' | 'is_done' | 'due_at'>>
function todoSignature(item: Pick<MeetingLine, 'text' | 'owner_ids' | 'owner_id' | 'owner_name' | 'is_done' | 'due_at'>) {
  return JSON.stringify([item.text, item.owner_ids ?? (item.owner_id ? [item.owner_id] : []),
    item.owner_name ?? null, item.is_done === true, item.due_at ?? null])
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function timestamp(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return taskDateMillis(value)
  const n = Number(value)
  const ms = n < 1e11 ? n * 1000 : n
  return n > 0 && Number.isFinite(new Date(ms).valueOf()) ? ms : null
}

function inlineOtherOwners(text: string, selfName: string | null): string | null {
  const mentions = [...new Set([...text.matchAll(/(?:^|[\s，。；、:：（(])@([\p{L}\p{N}_.-]{2,32})/gu)].map(m => m[1]))]
  if (!mentions.length) return null
  const self = selfName?.trim()
  if (self && mentions.includes(self)) return null
  return mentions.join(', ')
}

export class MeetingCollector {
  private readonly dir: string
  private needsRecovery = false
  private readonly lastAttempt = new Map<string, number>()
  constructor(private readonly root: string, private readonly store: CorvusStore, private readonly cli: LarkCliAdapter,
      private readonly onAccountObserved?: (identity: string | null) => void,
      private readonly extractSummary?: (summary: MeetingLine, checkAccount: () => Promise<void>) => Promise<boolean>) {
    this.dir = join(root, 'raw', 'meetings')
  }

  private materialize(file: string, line: string, offset: number) {
    const parsed = parseMeetingLine(line)
    if (!parsed) throw new Error('会议归档行损坏')
    const m = parsed.meeting
    const session = meetingSession(m.source_identity, m.minute_token)
    if (file !== join(this.dir, hash(session) + '.md')) throw new Error('会议归档身份不匹配')
    this.store.upsertRawRecords([{ source_kind: 'feishu_meeting', session_id: session, ordinal: m.ordinal,
      source_identity: m.source_identity, project_slug: m.project_slug, ts: m.ts, role: parsed.role, file_path: file,
      byte_offset: offset, byte_len: Buffer.byteLength(line), preview: parsed.preview, index_text: parsed.text }], { keepFirst: true })
    const owners = m.owner_ids ?? (m.owner_id ? [m.owner_id] : [])
    if (m.item_kind === 'todo' && !m.is_done && (owners.includes(m.source_identity) || (!owners.length && !m.owner_name))) {
      this.store.tasks.create({ project_slug: m.project_slug, title: clipUtf8(m.text, 512), description: clipUtf8(m.text, 16384),
        origin_title: clipUtf8(m.title, 1024), due_at: taskDateMillis(m.due_at) === null ? null : m.due_at, source_kind: 'feishu_meeting', source_identity: m.source_identity,
        source_item_key: 'feishu_meeting:' + session + ':todo:' + m.todo_id,
        source_refs: [formatRawRef('feishu_meeting', session, m.ordinal)] }, 'system')
    }
    return m
  }

  private readArchive(file: string, recover: boolean) {
    const latest = new Map<string, string>()
    const previousTodos = new Map<string, Map<string, string>>()
    let offset = 0
    let summary: MeetingLine | undefined
    let ordinal = 0
    if (existsSync(file)) {
      const bytes = readFileSync(file)
      while (offset < bytes.length) {
        const end = bytes.indexOf(10, offset)
        // 换行是提交标记。只清除崩溃留下的未提交尾片段，已提交行保持原字节偏移。
        if (end < 0) { truncateSync(file, offset); break }
        const line = bytes.toString('utf8', offset, end)
        const m = recover ? this.materialize(file, line, offset) : parseMeetingLine(line)?.meeting
        if (!m || m.ordinal !== ordinal) throw new Error('会议归档序号不连续')
        if (m.item_kind === 'summary') summary = m
        latest.set(m.item_kind === 'summary' ? 'summary' : 'todo:' + m.todo_id, m.version_hash)
        const base = m.todo_id?.match(/^(hash-[0-9a-f]{64})(?::\d+)?$/)?.[1]
        if (m.item_kind === 'todo' && base && m.todo_id) {
          const group = previousTodos.get(base) ?? new Map<string, string>()
          group.set(m.todo_id, todoSignature(m))
          previousTodos.set(base, group)
        }
        ordinal++
        offset = end + 1
      }
    }
    return { latest, previousTodos, ordinal, offset, summary }
  }

  recover() {
    if (existsSync(this.dir)) for (const file of readdirSync(this.dir)) {
      if (/^[a-f0-9]{64}\.md$/.test(file)) this.readArchive(join(this.dir, file), true)
    }
  }

  async poll(cfg: FeishuConfig, identity: string, force: boolean, stillActive: () => boolean, now = Date.now()) {
    if (cfg.mode !== 'lark-cli' || cfg.poll_meetings === false || !identity || !stillActive()) return 0
    const stateFile = join(this.root, 'feishu', 'meetings', hash(identity) + '.json')
    const state = readPrivateJson<Progress>(stateFile, { end: 0, recent: [] })
    const last = Math.max(state.end, this.lastAttempt.get(identity) ?? 0)
    if (!force && last && now < last + (cfg.meeting_poll_sec ?? 900) * 1000) return 0
    this.lastAttempt.set(identity, now)
    let start = state.end || now - retention
    let added = 0
    if (start > now) return 0
    do {
      const end = Math.min(now, start + maxSearchWindow)
      const result = await this.collectWindow(cfg, identity, stillActive, start, end, state, stateFile)
      added += result
      start = end
    } while (start < now)
    return added
  }

  private async collectWindow(cfg: FeishuConfig, identity: string, stillActive: () => boolean,
      startMs: number, endMs: number, state: Progress, stateFile: string) {
    let selfName: string | null = null
    const checkAccount = async () => {
      const live = await this.cli.checkHealth(cfg.lark_cli_path)
      if (!stillActive()) throw new Error('会议采集配置已变更')
      const current = live.status === 'healthy' ? live.identity_open_id : null
      if (current && live.identity_name) selfName = live.identity_name
      this.onAccountObserved?.(current)
      if (current !== identity) throw new Error('会议采集账号已变更')
    }
    const recent = new Map(state.recent.filter(m => m.seen >= endMs - retention).map(m => [m.token, m]))
    const start = formatLarkIso(startMs)
    const end = formatLarkIso(endMs)
    for (const filter of ['--participant-ids', '--owner-ids'] as const) {
      const seenPages = new Set<string>()
      let token = ''
      do {
        await checkAccount()
        const page = await this.cli.searchMinutes(cfg.lark_cli_path, start, end, filter, token)
        for (const m of page.items) {
          const prior = recent.get(m.token)
          recent.set(m.token, { ...prior, token: m.token, title: redactSecrets(m.title || prior?.title || ''),
            app_link: redactSecrets(m.app_link || prior?.app_link || ''), seen: timestamp(m.time) ?? prior?.seen ?? endMs, pending: true })
        }
        token = page.next
        if (token && seenPages.has(token)) throw new Error('会议搜索分页游标重复')
        seenPages.add(token)
      } while (token)
    }

    const tokens = [...recent.keys()]
    const details: Awaited<ReturnType<LarkCliAdapter['detailMinutes']>> = []
    for (let pos = 0; pos < tokens.length; pos += 15) {
      await checkAccount()
      details.push(...await this.cli.detailMinutes(cfg.lark_cli_path, tokens.slice(pos, pos + 15)))
    }
    await checkAccount()
    // 先同步落原档、索引与原生待办。摘要拆解另行核验账号后再提交游标。
    if (!stillActive()) throw new Error('会议采集配置已变更')
    if (this.needsRecovery) { this.recover(); this.needsRecovery = false }
    mkdirSync(this.dir, { recursive: true })
    let added = 0
    const summaries: { meta: Recent; summary: MeetingLine }[] = []
    for (const d of details) {
      const meta = recent.get(d.token)!
      meta.pending = !d.summary.trim() || !d.todos.some(todo => todo.content.trim())
      const result = this.archiveMeeting(identity, selfName, meta, d, endMs)
      added += result.added
      if (result.summary && meta.extracted_version !== result.summary.version_hash) summaries.push({ meta, summary: result.summary })
    }
    for (const { meta, summary } of summaries) {
      if (this.extractSummary && await this.extractSummary(summary, checkAccount)) meta.extracted_version = summary.version_hash
    }
    if (!stillActive()) throw new Error('会议采集配置已变更')
    state.end = endMs
    state.recent = [...recent.values()].filter(m => m.seen >= endMs - retention)
      .sort((a, b) => Number(b.pending) - Number(a.pending) || b.seen - a.seen).slice(0, 20)
    writePrivateJson(stateFile, state)
    return added
  }

  private archiveMeeting(identity: string, selfName: string | null, meta: Recent, d: Awaited<ReturnType<LarkCliAdapter['detailMinutes']>>[number], now: number) {
    let added = 0
    const session = meetingSession(identity, d.token)
    const file = join(this.dir, hash(session) + '.md')
    const archive = this.readArchive(file, false)
    const common = { source_identity: identity, minute_token: d.token, title: redactSecrets(d.title || meta.title),
      note_id: d.note_id || null, app_link: meta.app_link || null, project_slug: this.store.getSessionProjectOverride('feishu_meeting', session) }
    const append = (item: Pick<MeetingLine, 'item_kind' | 'text' | 'todo_id' | 'owner_ids' | 'owner_name' | 'due_at' | 'is_done'>) => {
      const key = item.item_kind === 'summary' ? 'summary' : 'todo:' + item.todo_id
      const version = hash(JSON.stringify([common.title, common.note_id, common.app_link, item]))
      if (archive.latest.get(key) === version) return
      const m: MeetingLine = { ...common, ...item, ts: archive.latest.has(key) ? now : meta.seen,
        ordinal: archive.ordinal, version_hash: version }
      const payload = JSON.stringify(m).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
      const line = '- ' + item.text.replace(/\s+/g, ' ').replaceAll('<', '&lt;') + ' <!-- corvus-meeting:' + payload + ' -->'
      try {
        appendFileSync(file, line + '\n', { mode: 0o600, flush: true })
        this.materialize(file, line, archive.offset)
        if (m.item_kind === 'summary') archive.summary = m
      } catch (error) {
        // 写盘成功但物化失败时，下次轮询须先补齐派生状态。
        this.needsRecovery = true
        throw error
      }
      archive.latest.set(key, version)
      archive.ordinal++
      archive.offset += Buffer.byteLength(line) + 1
      added++
    }
    if (d.summary.trim()) append({ item_kind: 'summary', text: redactSecrets(d.summary) })
    const anonymous = new Map<string, TodoFields[]>()
    for (const todo of d.todos) {
      if (!todo.content.trim()) continue
      const ms = timestamp(todo.due_time)
      const iso = ms === null ? null : new Date(ms).toISOString()
      const due = typeof todo.due_time === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todo.due_time) ? todo.due_time : iso
      const inferredOwner = !todo.owner_ids.length && !todo.owner_name ? inlineOtherOwners(todo.content, selfName) : null
      const fields = { text: redactSecrets(todo.content.trim()), owner_ids: todo.owner_ids,
        owner_name: redactSecrets(todo.owner_name || inferredOwner || '') || null, is_done: todo.is_done, due_at: taskDateMillis(due) === null ? null : due }
      if (todo.todo_id) append({ item_kind: 'todo', todo_id: todo.todo_id, ...fields })
      else {
        const base = 'hash-' + hash(todo.content.normalize('NFKC').trim().replace(/\s+/g, ' '))
        const group = anonymous.get(base) ?? []
        group.push(fields)
        anonymous.set(base, group)
      }
    }
    for (const [base, items] of anonymous) {
      // 先保留原档中未变待办的序号，再分配新增或修改项，避免迟到的一项挤占旧卡。
      const previous = archive.previousTodos.get(base) ?? new Map<string, string>()
      const bySignature = new Map<string, string[]>()
      for (const [id, signature] of previous) {
        const ids = bySignature.get(signature) ?? []
        ids.push(id)
        bySignature.set(signature, ids)
      }
      const ordered = items.map(fields => ({ fields, signature: todoSignature(fields) }))
        .sort((a, b) => a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0)
      const available = new Set(previous.keys())
      const matched = ordered.map(({ signature }) => {
        const id = bySignature.get(signature)?.shift()
        if (id) available.delete(id)
        return id
      })
      const unused = available.values()
      let count = previous.size
      ordered.forEach(({ fields }, i) => {
        const existing = matched[i] ?? unused.next().value
        const id = existing ?? (++count === 1 ? base : base + ':' + count)
        append({ item_kind: 'todo', todo_id: id, ...fields })
      })
    }
    return { added, summary: archive.summary && { ...archive.summary, project_slug: common.project_slug } }
  }

}
