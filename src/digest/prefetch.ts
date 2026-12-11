import type { CorvusStore } from '../core/store.ts'
import { formatKbRef } from '../types.ts'

export type MeetingCard = { title: string; starts_at: string; tasks: { id: string; title: string }[];
  facts: { ref: string; text: string }[] }

function agendaTime(value: unknown): number {
  if (value && typeof value === 'object') return agendaTime((value as Record<string, unknown>).timestamp ??
    (value as Record<string, unknown>).date_time)
  if (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value))
    return Number(value) * (Number(value) < 1e11 ? 1000 : 1)
  return typeof value === 'string' && value.length > 10 ? Date.parse(value) : NaN
}

export function upcomingMeetingCards(store: CorvusStore, identity: string | null, rows: unknown[], now: number): MeetingCard[] {
  if (!identity) return []
  const cards: MeetingCard[] = []
  for (const raw of rows.slice(0, 100)) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const title = row.summary ?? row.title
    const start = agendaTime(row.start_time ?? row.start ?? row.starts_at)
    if (row.status === 'cancelled' || typeof title !== 'string' || !title.trim() || !Number.isFinite(start) || start < now || start > now + 1800_000) continue
    const terms = title.toLowerCase().match(/[a-z0-9_.-]{2,}|[\p{Script=Han}]{2,}/gu) ?? []
    const topics = terms.map(t => t.replace(/(?:同步会|讨论会|例会|周会|复盘会|会议)$/u, ''))
      .filter(t => t.length >= 2 && !['会议','讨论','同步','meeting','sync','review'].includes(t))
    const match = (text: string) => topics.some(t => text.toLowerCase().includes(t))
    const tasks: MeetingCard['tasks'] = []
    const projects = new Set<string>()
    for (const task of store.tasks.openWork(identity)) {
      if (task.source_identity !== identity || !match(task.title + ' ' + task.description)) continue
      if (task.project_slug) projects.add(task.project_slug)
      if (tasks.length < 5) tasks.push({ id: task.id, title: task.title })
    }
    const facts = store.listMemories({ source_identity: identity }).filter(m => m.source_identity === identity &&
      m.authority !== 'agent_reported' && (match(m.text) || match(m.project) || projects.has(m.project)))
      .slice(0, 4).map(m => ({ ref: formatKbRef(m.project, m.id), text: m.text.slice(0, 240) }))
    cards.push({ title: title.slice(0, 240), starts_at: new Date(start).toISOString(), tasks, facts })
  }
  return cards.sort((a,b) => a.starts_at.localeCompare(b.starts_at)).slice(0, 10)
}

export function oncallQueries(text: string) {
  const terms = [...text.matchAll(/(?:log[_ ]?id|trace[_ ]?id)\s*[:=：]\s*([\w-]+)|\b(2026\d{10,}[\w-]*)\b/gi)]
    .map(m => m[1] ?? m[2])
  const errors = text.match(/\b(?:[A-Z]+Error|E[A-Z]{3,}|timeout|panic|exception|error|failed)\b|超时|报错|故障|异常|失败/gi) ?? []
  return [...new Set([...terms, ...errors])].slice(0, 5)
}

export function oncallHints(store: CorvusStore, queries: string[], project: string | null, identity: string | null, exclude: Set<string>) {
  if (!identity) return []
  const hints = new Map<string, { ref: string; preview: string }>()
  for (const query of queries) {
    const hits = store.search({ query, project_slug: project, limit: 12 }, identity, true).hits
    for (const hit of hits) {
      if (exclude.has(hit.ref) || hit.source_kind === 'entity' || hit.authority === 'agent_reported') continue
      hints.set(hit.ref, { ref: hit.ref, preview: hit.preview.slice(0, 240) })
      if (hints.size === 3) return [...hints.values()]
    }
  }
  return [...hints.values()]
}
