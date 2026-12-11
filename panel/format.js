const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '=': '&#61;' }
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"'=]/g, char => escapes[char])
}
const placeholders = new Set(['有直接发给你的消息', '讨论中有待确认的问题', '需要跟进紧急事项', '群内讨论更新', '问候与简短确认'])
function cleanPreview(item) {
  return (item.preview ?? '').trim().split(/\r?\n/).map(line => {
    const prefix = /^([^：:]{1,80})[：:]\s{0,}/.exec(line)
    return prefix && (item.sender_names?.includes(prefix[1]) || (!item.sender_names?.length && prefix[0].includes('：')))
      ? line.slice(prefix[0].length) : line
  }).join(' ').replace(/\s+/g, ' ').trim()
}
export function triageTitleText(item) {
  if (!placeholders.has(item.title)) return item.title
  const chars = Array.from(cleanPreview(item))
  if (!chars.length) return item.title
  return chars.length > 42 ? chars.slice(0, 42).join('') + '…' : chars.join('')
}
export function displayTriageTitle(item) {
  return formatFilmChips(triageTitleText(item))
}
export function displayTriageExcerpt(item) {
  if (item.latest_report?.summary) return ''
  const title = triageTitleText(item)
  const preview = cleanPreview(item)
  const summary = /^共 \d+ 条消息，/.test(item.summary) && placeholders.has(item.title) ? '' : item.summary
  const normalize = value => String(value ?? '').replace(/[\s\p{P}]/gu, '').toLowerCase()
  const similar = (a, b) => {
    a = normalize(a)
    b = normalize(b)
    if (!a || !b) return false
    if (a.includes(b) || b.includes(a)) return true
    const grams = new Set(Array.from(b.slice(1), (_, i) => b.slice(i, i + 2)))
    let hits = 0
    for (let i = 1; i < a.length; i++) if (grams.has(a.slice(i - 1, i + 1))) hits++
    return hits > 0.8 * (a.length - 1)
  }
  if (preview && !similar(preview, title) && !similar(preview, summary)) return preview
  return summary && !similar(summary, title) ? summary : ''
}
export function filmChip(label, full, short) {
  return `<button class="idc" data-action="copy" data-id="${escapeHtml(full)}" title="${escapeHtml(full)} · 点击复制"><b>${escapeHtml(label)}</b>${escapeHtml(short)}</button>`
}
export function formatFilmChips(value) {
  const text = String(value ?? '')
  const pattern = /\bLog[_ ]?ID\s*[:=：]?\s*([a-z\d_-]{7,})\b|\b([A-Z]{2,5})[-_]?\d{10,}\b|\b\d{18,}[a-z\d]*\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi
  let html = '', end = 0
  for (const match of text.matchAll(pattern)) {
    html += escapeHtml(text.slice(end, match.index))
    const full = match[1] ?? match[0]
    const prefix = match[2] ? match[2].toUpperCase() : ''
    const uuid = !match[1] && !prefix && full.length === 36 && full[8] === '-'
    html += filmChip(prefix || (uuid ? 'ID' : 'LogID'), full, '…' + full.slice(prefix ? -4 : uuid ? -6 : -7))
    end = match.index + match[0].length
  }
  return html + escapeHtml(text.slice(end))
}
export function formatRelativeTime(value, now = Date.now()) {
  if (value == null) return '—'
  const ms = new Date(value).getTime() - now
  if (!Number.isFinite(ms)) return '—'
  const minutes = Math.floor(Math.abs(ms) / 60000)
  if (!minutes) return ms > 0 ? '即将开始' : '刚刚'
  const unit = minutes < 60 ? [minutes, '分钟'] : minutes < 1440 ? [Math.floor(minutes / 60), '小时'] : [Math.floor(minutes / 1440), '天']
  return unit.join(' ') + (ms > 0 ? '后' : '前')
}
export function formatBytes(n) {
  if (!Number.isFinite(n)) return '—'
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`
}
export function formatRate(n) {
  return Number.isFinite(n) ? `${Math.round(100 * n)}%` : '—'
}
export function parseCorvusRef(value) {
  const ref = String(value ?? '').trim()
  const kb = /^kb:([^#]+)(?:#(.+))?$/s.exec(ref)
  if (kb) return { layer: 'l1', project: kb[1], ...(kb[2] && { memory_id: kb[2] }) }
  const entity = /^entity:(people|docs|topics):([a-z0-9][a-z0-9._-]{0,63})$/i.exec(ref)
  if (entity && !entity[2].includes('..')) return { layer: 'l1', entity_kind: entity[1], entity_slug: entity[2] }
  const raw = /^(codex|claude|antigravity|pi|learning_note|feishu_feed|feishu_msg|feishu_meeting):(.+)#(?:ord|step):(\d+)$/.exec(ref)
  return raw && Number.isSafeInteger(Number(raw[3])) ? { layer: 'l0', source_kind: raw[1], session_id: raw[2], ordinal: Number(raw[3]) } : null
}
export const phases = { starting: '启动中', working: '运行中', waiting_human: '等你输入', stalled: '已停滞', ended: '已结束', uncertain: '状态待核实' }
export const agents = { codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' }
export const statuses = { todo: '待处理', in_progress: '进行中', needs_input: '待输入', in_review: '待验收', done: '已完成', archived: '已归档' }
export const tabs = { now: '此刻', frontier: '预研', memory: '记忆', settings: '设置' }
export function seal(verdict) {
  const labels = { actionable: '可行动', resolved: '已解决', inconclusive: '待定', noise: '噪音' }
  return Object.hasOwn(labels, verdict) ? `<span class="verdict v-${escapeHtml(verdict)}">${labels[verdict]}</span>` : ''
}
export function button(action, label, id = '', cls = 'btn', disabled = false) {
  return `<button type="button" class="${escapeHtml(cls)}" data-action="${escapeHtml(action)}" data-id="${escapeHtml(id)}"${disabled ? ' disabled' : ''}>${escapeHtml(label)}</button>`
}
export function section(label, count, extra = '', hot = false) {
  return `<header class="sec${hot ? ' hot' : ''}"><span class="sec-l">${escapeHtml(label)}</span><span class="sec-n">${escapeHtml(count)}</span><span class="sec-rule"></span>${extra}</header>`
}
