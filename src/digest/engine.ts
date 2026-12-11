import type { MeetingCard } from './prefetch.ts'
import type { DelegateProposal } from '../guardrails/delegate.ts'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { CorvusStore } from '../core/store.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import type { StoredTask, NorthStarMetrics } from '../types.ts'

export interface DigestConfig {
  enabled: boolean
  slots: string[]
  timezone: string
  desktop_notify: boolean
  feishu_self_dm: boolean
}

export function defaultDigestConfig(): DigestConfig {
  return { enabled: true, slots: ['09:30', '18:30'], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    desktop_notify: true, feishu_self_dm: false }
}

function validateConfig(config: DigestConfig) {
  if (!config || !['enabled', 'desktop_notify', 'feishu_self_dm'].every(key => typeof config[key as keyof DigestConfig] === 'boolean') ||
      !Array.isArray(config.slots) || config.slots.length > 4 ||
      !Array.from(config.slots).every(slot => typeof slot === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(slot)) ||
      new Set(config.slots).size !== config.slots.length) throw new Error('最多可填写四个不同的 HH:MM 时间槽')
  if (typeof config.timezone !== 'string' || !config.timezone) throw new Error('缺少简报时区')
  new Intl.DateTimeFormat('en', { timeZone: config.timezone })
  return { enabled: config.enabled, desktop_notify: config.desktop_notify, feishu_self_dm: config.feishu_self_dm,
    timezone: config.timezone, slots: [...config.slots].sort() }
}

function localClock(timezone: string) {
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  return (ms: number) => fmt.format(ms).replace(' ', 'T')
}

type DigestTask = Pick<StoredTask, 'id' | 'title' | 'project_slug' | 'assigned_agent' | 'latest_summary' |
  'current_attempt_id' | 'horizon' | 'priority' | 'due_at'>
type DueGroup = 'overdue' | 'due_today' | 'upcoming_48h'

export function buildDigestSnapshot(store: CorvusStore, identity: string | null, timezone: string, now = Date.now()) {
  const local = localClock(timezone)
  const today = local(now).slice(0, 10)
  const end = now + 48 * 3600_000
  // 把结束瞬间映射为配置时区的墙上时间，同无偏移输入按毫秒精度比较。
  const wallEnd = Date.parse(local(end) + 'Z') + new Date(end).getUTCMilliseconds()
  const review: DigestTask[] = []
  const needs: DigestTask[] = []
  const due: (DigestTask & { group: DueGroup })[] = []
  for (const task of store.tasks.digestTasks(identity)) {
    const { status, ...row } = task
    if (status === 'in_review') review.push(row)
    if (status === 'needs_input') needs.push(row)
    if (!row.due_at) continue
    // 仅指定日期或未带偏移的时间属于配置时区，带偏移的时间按真实瞬间比较。
    const absolute = /(?:Z|[+-]\d\d:\d\d)$/.test(row.due_at)
    const ms = Date.parse(absolute || row.due_at.length === 10 ? row.due_at : row.due_at + 'Z')
    const day = (absolute ? local(ms) : row.due_at).slice(0, 10)
    const group = day < today ? 'overdue' : day === today ? 'due_today' :
      ms <= (absolute ? end : wallEnd) ? 'upcoming_48h' : null
    if (group) due.push({ ...row, group })
  }

  const candidates: { id: string; project_slug: string | null; text: string; source: string }[] = []
  const candidateIds: string[] = []
  for (let offset = 0; ;) {
    const page = store.listCandidates({ status: 'proposed', offset, limit: 100 }, identity)
    for (const c of page.items) {
      candidateIds.push(c.id)
      if (candidates.length < 8) candidates.push({ id: c.id, project_slug: c.project_slug, text: c.text.slice(0, 240),
        source: c.source_kind === 'feishu_meeting' ? '会议纪要' : c.source_kind === 'feishu_msg' ? '飞书消息' : '对话' })
    }
    if (!page.has_more || !page.items.length) break
    offset += page.items.length
  }
  const byId = (a: DigestTask, b: DigestTask) => a.id.localeCompare(b.id)
  review.sort(byId)
  needs.sort(byId)
  due.sort(byId)
  // lark-cli 的幂等键最多 50 字符，保留 114 位摘要，完整指纹可与时槽一起传递。
  const content_fingerprint = createHash('sha256').update(JSON.stringify([review, due, needs, candidateIds.sort()]))
    .digest('base64url').slice(0, 19)
  // 每组最多占 40 KiB，为计数、配置和 RPC 包装留出空间。先计算全量指纹和计数，再截取预览。
  function preview<T>(items: T[]) {
    let bytes = 0
    const rows: T[] = []
    for (const item of items.slice(0, 20)) {
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1
      if (bytes > 40 * 1024) break
      rows.push(item)
    }
    return rows
  }
  const counts = { in_review: review.length, due_tasks: due.length, due_today_or_overdue: due.filter(t => t.group !== 'upcoming_48h').length,
    needs_input: needs.length, pending_candidates: candidateIds.length }
  const learning = store.tasks.list({ task_kind: 'learning', status: 'todo', limit: 20 }, identity)
  const todayBriefs = store.listFeed(identity, 'P1', 20, now - 2 * 86400_000)
    .filter(i => local(Date.parse(i.updated_at)).slice(0,10) === today)
  const learning_digest = { p0_pending_count: learning.total, p0_items: preview(learning.items),
    p1_briefs: preview(todayBriefs), expired_recently_count: store.tasks.expiredRecently(identity, now) }
  const stale = store.tasks.staleTerminals(identity, now)
  return { learning_digest, stale_terminal_tasks: { count: stale.length, items: preview(stale) },
    upcoming_meetings: [] as MeetingCard[], delegate_proposals: [] as DelegateProposal[],
    generated_at: new Date(now).toISOString(), counts, in_review: preview(review), due_tasks: preview(due), needs_input: preview(needs),
    pending_candidates: { total: candidateIds.length, items: preview(candidates) }, content_fingerprint }
}
export type DigestSnapshot = ReturnType<typeof buildDigestSnapshot> & { metrics?: NorthStarMetrics }

interface DigestDelivery {
  metrics?(identity: string | null, timezone: string, now: number, days: 7 | 30): NorthStarMetrics
  identity(): Promise<string | null>
  meetingCards?(identity: string, now: number): Promise<MeetingCard[]>
  proposals?(identity: string | null): DelegateProposal[]
  observedAccount(): { identity: string | null; revision: number }
  desktop(body: string, begin: () => boolean): Promise<void>
  selfDm(identity: string, body: string, key: string, begin: () => boolean): Promise<void>
  changed(): void
}

export class DigestEngine {
  private config: DigestConfig
  private readonly state: Record<string, { slot: string; fingerprint: string | null }>
  private checked: { slot: string; revision: number } | null = null
  private sidebarDay = ''
  private busy = false

  constructor(private readonly dir: string, private readonly store: CorvusStore, private readonly delivery: DigestDelivery) {
    this.config = validateConfig(readPrivateJson(join(dir, 'digest/config.json'), defaultDigestConfig()))
    this.state = readPrivateJson(join(dir, 'digest/state.json'), {})
  }

  saveConfig(config: DigestConfig) {
    const validated = validateConfig(config)
    writePrivateJson(join(this.dir, 'digest/config.json'), validated)
    this.config = validated
    this.checked = null
    return structuredClone(validated)
  }

  metrics(identity: string | null, days: 7 | 30 = 7, now = Date.now()) {
    if (!this.delivery.metrics) throw new Error('未配置指标来源')
    return this.delivery.metrics(identity, this.config.timezone, now, days)
  }

  async refresh(now = Date.now()) {
    const identity = await this.delivery.identity()
    const meetings = identity && this.delivery.meetingCards ? await this.delivery.meetingCards(identity, now) : []
    const current = this.delivery.observedAccount().identity
    const snapshot: DigestSnapshot = buildDigestSnapshot(this.store, current, this.config.timezone, now)
    if (this.delivery.metrics) snapshot.metrics = this.metrics(current, 7, now)
    if (current === identity) snapshot.upcoming_meetings = meetings
    snapshot.delegate_proposals = this.delivery.proposals?.(current) ?? []
    return { config: structuredClone(this.config), snapshot }
  }

  async tick(now = Date.now()) {
    const config = this.config
    if (this.store.tasks.expireLearning(now)) this.delivery.changed()
    if (this.busy) return
    const clock = localClock(config.timezone)(now)
    const day = clock.slice(0, 10)
    const dayChanged = !!this.sidebarDay && this.sidebarDay !== day
    this.sidebarDay = day
    if (dayChanged) this.delivery.changed()
    if (!config.enabled || !config.slots.length) return
    const slot = config.slots.filter(s => s <= clock.slice(11, 16)).at(-1)
    const previousDay = new Date(Date.parse(day) - 86400_000).toISOString().slice(0, 10)
    const key = slot ? day + 'T' + slot : previousDay + 'T' + config.slots.at(-1)
    if (this.checked?.slot === key && this.checked.revision === this.delivery.observedAccount().revision) return
    this.busy = true
    try {
      const identity = await this.delivery.identity()
      const account = this.delivery.observedAccount()
      if (this.config !== config || account.identity !== identity) return
      const snapshot = buildDigestSnapshot(this.store, identity, config.timezone, now)
      if (!dayChanged) this.delivery.changed()
      const { counts, in_review, due_tasks, needs_input, pending_candidates, content_fingerprint } = snapshot
      const empty = !counts.in_review && !counts.due_tasks && !counts.needs_input && !counts.pending_candidates
      const line = (label: string, titles: string[], count: number) =>
        label + ' ' + count + (titles.length ? ' · ' + titles.slice(0, 3).join('、') : '')
      const body = [
        line('待验收', in_review.map(t => t.title), counts.in_review), line('临期或逾期', due_tasks.map(t => t.title), counts.due_tasks),
        line('待输入', needs_input.map(t => t.title), counts.needs_input), line('待拍板事实', pending_candidates.items.map(c => c.text), pending_candidates.total)
      ].join('\n')
      for (const channel of ['desktop_notify', 'feishu_self_dm'] as const) {
        if (this.config !== config || !config[channel] || (channel === 'feishu_self_dm' && !identity)) continue
        const scope = JSON.stringify([identity ?? '', config.timezone, channel])
        const last = this.state[scope]
        if (last && last.slot >= key) continue
        if (empty) {
          // 清除已消失内容的指纹，后续重新出现时才能提醒。
          if (last?.fingerprint) {
            const reset = { slot: key, fingerprint: null }
            writePrivateJson(join(this.dir, 'digest/state.json'), { ...this.state, [scope]: reset })
            this.state[scope] = reset
          }
          continue
        }
        if (last?.fingerprint === content_fingerprint) continue
        // 渠道在最后一次异步检查之后同步调用 begin，落盘成功后才可发起发送。
        const begin = () => {
          if (this.config !== config || !this.config.enabled || !this.config[channel] ||
              this.delivery.observedAccount().revision !== account.revision) return false
          const next = { slot: key, fingerprint: content_fingerprint }
          writePrivateJson(join(this.dir, 'digest/state.json'), { ...this.state, [scope]: next })
          this.state[scope] = next
          return true
        }
        try {
          if (channel === 'desktop_notify') await this.delivery.desktop(body, begin)
          else if (identity) await this.delivery.selfDm(identity, body, 'corvus-digest-' + key + '-' + content_fingerprint, begin)
        } catch { /* 已发起但回执不明时保留发送意图。 */ }
      }
      if (this.config === config && this.delivery.observedAccount().revision === account.revision) this.checked = { slot: key, revision: account.revision }
    } finally { this.busy = false }
  }
}
