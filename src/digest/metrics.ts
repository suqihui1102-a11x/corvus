import type { CorvusStore } from '../core/store.ts'
import type { FeishuTriageItem, NorthStarMetrics, PendingOutboundItem, TriageMetric } from '../types.ts'

export function computeNorthStarMetrics(store: CorvusStore, triageItems: FeishuTriageItem[], outboundItems: PendingOutboundItem[],
    identity: string | null, timezone: string, nowMs = Date.now(), days: 7 | 30 = 7): NorthStarMetrics {
  if (days !== 7 && days !== 30) throw new Error('窗口天数必须为 7 或 30')
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const firstDay = new Date(Date.parse(date.format(nowMs)) - (days - 1) * 86400_000).toISOString().slice(0, 10)
  // 按配置时区定位首日的第一个瞬间，涵盖夏令时跳变。
  let lo = nowMs - (days + 1) * 86400_000, hi = nowMs
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (date.format(mid) < firstDay) lo = mid + 1
    else hi = mid
  }
  const inside = (iso: string) => Date.parse(iso) >= lo && Date.parse(iso) <= nowMs
  const rate = (n: number, d: number) => d ? n / d : null
  const runs = store.frontier.list(identity).filter(r => (!r.initiated_by || r.initiated_by === 'auto_l2') && inside(r.started_at))
  const reported = runs.filter(r => r.latest_report && Date.parse(r.latest_report.reported_at) <= nowMs)
  const rated = reported.filter(r => r.feedback)
  const useful = rated.filter(r => r.feedback === 'useful').length
  const interruptions = new Set<string>()
  const channel_deliveries = { desktop: 0, feishu_self_dm: 0, failed: 0, unknown: 0 }
  for (const n of store.frontier.deliveries()) {
    if (n.source_identity !== identity || !inside(n.ts) || !['reported','completed','triage'].includes(n.reason)) continue
    if (n.outcome === 'delivered') {
      channel_deliveries[n.channel]++
      interruptions.add(JSON.stringify([identity, n.triage_id || n.run_id, n.reason, n.revision ?? 0]))
    } else if (n.outcome === 'unknown' || n.outcome === 'failed') channel_deliveries[n.outcome]++
  }
  const owned = new Set(outboundItems.filter(i => identity && i.expected_identity === identity).map(i => i.id))
  let approved = 0, rejected = 0
  for (const { ts, payload } of store.outboundAudits.values()) {
    if (!inside(ts) || !identity || !(payload.owner_identity ? payload.owner_identity === identity : owned.has(payload.outbound_id))) continue
    if (payload.action === 'rejected') rejected++
    else approved++
  }
  const close_reasons = { noise: 0, expired: 0, self_replied: 0, manual: 0 }
  let created = 0
  type ActionTime = Pick<TriageMetric, 'ts' | 'close_reason'>
  const actions = new Map<string, { created?: ActionTime; closed?: ActionTime }>()
  for (const item of triageItems) {
    if (!identity || item.source_identity !== identity) continue
    actions.set(item.id, { created: { ts: item.created_at },
      ...(item.close_reason && { closed: { ts: item.created_at, close_reason: item.close_reason } }) })
  }
  for (const event of store.triageMetrics.values()) {
    if (!identity || event.source_identity !== identity) continue
    const card = actions.get(event.triage_id) ?? {}
    card[event.action] = event
    actions.set(event.triage_id, card)
  }
  for (const card of actions.values()) {
    if (card.created && inside(card.created.ts)) created++
    if (card.closed?.close_reason && inside(card.closed.ts)) close_reasons[card.closed.close_reason]++
  }
  return { window_days: days, from_iso: new Date(lo).toISOString(), to_iso: new Date(nowMs).toISOString(),
    interruptions_per_useful_prework: rate(interruptions.size, useful), proactive_interruptions: interruptions.size, channel_deliveries,
    auto_l2_started: runs.length, auto_l2_reported: reported.length, auto_l2_hit_rate: rate(reported.length, runs.length),
    auto_l2_feedback_count: rated.length, auto_l2_useful_count: useful, auto_l2_unrated_count: reported.length - rated.length,
    auto_l2_useful_rate: rate(useful, rated.length), drafts_approved: approved, drafts_rejected: rejected,
    draft_approval_rate: rate(approved, approved + rejected), triages_created: created,
    triages_noise_auto_closed: close_reasons.noise, auto_noise_ratio: rate(close_reasons.noise, created), close_reasons }
}
