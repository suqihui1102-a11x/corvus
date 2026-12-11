import { state, triage, projectName } from '../state.js'
import { escapeHtml as e, formatFilmChips as film, filmChip, triageTitleText, agents, phases, seal, section, button as b, formatRelativeTime } from '../format.js'

export function runControls(r) {
  if (!r || r.is_latest === false) return ''
  return `${!['ended','uncertain'].includes(r.phase) ? b('guide-box','补充指导',r.id) : ''}
    ${r.session_id && !(r.kind === 'task' && r.phase === 'ended') ? b('resume','恢复会话',r.id) : ''}
    ${b('takeover','桌面接管',r.id)}`
}
function category(r) {
  if (r.phase === 'stalled' || r.phase === 'uncertain') return 'stalled'
  if (r.phase === 'waiting_human') return 'waiting'
  return r.phase === 'ended' ? 'ended' : 'running'
}
function row(r) {
  const t = triage(r.triage_id)
  const isTask = r.kind === 'task'
  const title = isTask ? state.tasks.find(t => t.id === r.id)?.title ?? r.title : t ? triageTitleText(t) : r.title
  const target = r.target_label || projectName(r.project_slug)
  return `<article class="run" data-run-kind="${e(r.kind)}" data-attempt-id="${e(r.attempt_id)}" tabindex="0" data-row data-action="${isTask ? 'task' : 'triage'}" data-id="${e(isTask ? r.id : r.triage_id)}">
    <span class="indicator ph-${e(r.phase)}" aria-hidden="true">◉</span><div><div class="ti">${film(title)}</div><div class="me">${e(agents[r.agent] || 'Agent')} · ${film(target)}</div></div>
    <div class="rt">${seal(r.verdict) || e(phases[r.phase])}<time>${e(formatRelativeTime(r.observed_at))}</time></div>
    <div class="run-tools">${r.workspace_id ? filmChip('工作区',r.workspace_id,r.workspace_id.replace(/^folder:/,'').slice(0,6)) : ''}${runControls(r)}
    ${!isTask && r.is_latest !== false && (r.has_report || ['ended','uncertain'].includes(r.phase)) ? b('investigate','追研',r.triage_id) : ''}</div></article>`
}
export function renderFrontier() {
  const options = { all:'全部', running:'运行中', waiting:'等你', stalled:'停滞', ended:'已结束' }
  const counts = { all:state.runs.length, running:0, waiting:0, stalled:0, ended:0 }
  state.runs.forEach(r => counts[category(r)]++)
  let x = 0
  const segments = Object.keys(counts).slice(1).map(key => {
    const width = 100 * counts[key] / (counts.all || 1)
    const rect = `<rect class="segment-${key}" x="${x}" width="${width}" height="6"></rect>`
    x += width
    return rect
  })
  const selected = state.runs.filter(r => state.filter === 'all' || category(r) === state.filter)
  return `<div class="fr-top"><svg class="phasebar" width="100%" height="6" viewBox="0 0 100 6" preserveAspectRatio="none" aria-label="预研状态分布">${segments.join('')}</svg>
    <div class="chips">${Object.entries(options).map(([key,label]) => b('filter',`${label} ${counts[key]}`,key,'chip'+(state.filter === key ? ' on' : ''))).join('')}</div></div>` +
    ['需要你看一眼','运行中','已结束'].map(label => {
      const rows = selected.filter(r => {
        const attention = ['waiting','stalled'].includes(category(r)) || r.verdict === 'actionable'
        return label === (attention ? '需要你看一眼' : r.phase === 'ended' ? '已结束' : '运行中')
      })
      return rows.length ? section(label,rows.length,'',label === '需要你看一眼') + rows.map(row).join('') : ''
    }).join('') + (!selected.length ? '<p class="empty">暂无符合条件的预研或任务运行</p>' : '')
}
