import { clipUtf8, type CorvusStore } from '../core/store.ts'
import { formatKbRef } from '../types.ts'

export interface RolloverInput {
  project_slug: string
  source_identity: string | null
  used_tokens?: number
  context_window?: number
}
export function rolloverThreshold(window: number) {
  if (!Number.isSafeInteger(window) || window < 1) throw new Error('无效上下文窗口')
  return Math.min(Math.floor(window * 0.75), 250_000)
}

export function buildRolloverHandoff(store: CorvusStore, input: RolloverInput) {
  const project = store.requireProjectSlug(input.project_slug)
  const used = input.used_tokens ?? null
  const window = input.context_window ?? null
  if (used !== null && (!Number.isSafeInteger(used) || used < 0)) throw new Error('无效上下文用量')
  const threshold = window === null ? null : rolloverThreshold(window)
  // 按序列化后的 UTF-8 字节分配预算，保证中文与 JSON 转义都计入。
  function bounded<T>(rows: Iterable<T>, budget: number) {
    const kept: T[] = []
    for (const row of rows) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1
      if (size > budget) continue
      kept.push(row)
      budget -= size
    }
    return kept
  }
  const tasks = [...store.tasks.openWork(input.source_identity)].filter(t => t.project_slug === project && t.status !== 'todo')
  const packet = { project_slug: project, used_tokens: used, context_window: window, threshold,
    rollover_due: threshold !== null && used !== null ? used >= threshold : null,
    tasks: bounded(tasks.map(t => ({ id: t.id, title: t.title, status: t.status, summary: t.latest_summary?.slice(0, 480) })), 18 * 1024),
    constraints: bounded(store.listMemories({ source_identity: input.source_identity })
      .filter(m => m.authority === 'user_decided' && (m.project === project || m.personal_principle))
      .map(m => ({ ref: formatKbRef(m.project, m.id), text: clipUtf8(m.text, 2048) })), 18 * 1024),
    blockers: bounded(tasks.filter(t => t.status === 'needs_input').map(t => ({ id: t.id,
      question: t.next_step || t.latest_summary || t.title })), 10 * 1024),
    recent_turns: bounded(store.recentTurns(project, input.source_identity), 16 * 1024) }
  if (Buffer.byteLength(JSON.stringify(packet)) + 1 > 64 * 1024) throw new Error('交接包超过 64 KiB')
  return packet
}
