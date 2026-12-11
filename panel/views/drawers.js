import { rpc, StaleAccount } from '../rpc.js'
import { state as s, drawer, triage, schedule, projectName } from '../state.js'
import { escapeHtml as e, formatFilmChips as film, displayTriageTitle, triageTitleText, formatRelativeTime, parseCorvusRef, seal, agents, phases, tabs, statuses, button as b } from '../format.js'
import { fullCandidateText } from '../candidates.js'
import { letter } from './now.js'

const block = (heading, html) => `<section class="blk"><div class="blk-l">${e(heading)}</div>${html}</section>`
const plan = values => `<ol class="plan">${values.map(v => `<li>${film(v)}</li>`).join('')}</ol>`
const refLink = ref => parseCorvusRef(ref) ? b('context',ref,ref,'evidence') : `<span class="evidence plain">${e(ref)}</span>`
const technical = fields => `<details class="blk"><summary>技术信息</summary><dl>${Object.entries(fields).filter(([,v]) => v != null).map(([k,v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl></details>`
const opts = (rows, selected) => rows.map(([value,label]) => `<option value="${e(value)}"${value === selected ? ' selected' : ''}>${e(label)}</option>`).join('')
const projectSelect = (selected, locked = false) => `<select aria-label="项目" data-field="project" ${locked ? 'disabled' : ''}>${opts([['','选择项目'],...s.projects.map(p => [p.slug,p.name || p.slug])],selected)}</select>`

export async function loadDrawer(d, more = false) {
  const seq = d.seq = (d.seq ?? 0) + 1
  const current = () => d.seq === seq && s.stack.includes(d)
  try {
    if (d.kind === 'task') {
      const task = await rpc('tasks.get',{ id:d.id })
      if (!current()) return
      if (d.data?.current_attempt_id !== task.current_attempt_id) {
        d.candidates = []
        d.candidateTexts = new Map()
      }
      d.guidanceAttempt ??= task.current_attempt_id
      d.data = task
      const candidates = []
      if (task.status === 'in_review' && task.project_slug) {
        let offset = 0
        for (;;) {
          const page = await rpc('candidates.list',{ project_slug:task.project_slug, status:'proposed', offset, limit:100 })
          if (!current()) return
          candidates.push(...page.items.filter(c => c.project_slug === task.project_slug))
          if (!page.has_more || !page.items.length) break
          offset += page.items.length
        }
      }
      d.candidates = candidates
    } else if (d.kind === 'triage') {
      const prior = more ? d.data : null
      const data = await rpc('frontier.get',{ triage_id:d.id, inputs_offset:prior?.inputs.length, reports_offset:prior?.reports.length, outbound_offset:prior?.outbound.length })
      if (!current()) return
      d.data = prior && prior.run?.run_id === data.run?.run_id ? { ...data,
        inputs:[...prior.inputs,...data.inputs], reports:[...prior.reports,...data.reports], outbound:[...prior.outbound,...data.outbound] } : data
      let t = triage(d.id) ?? d.item
      let offset = s.feishu?.triage.length ?? 0
      while (!t && (!s.feishu || offset < s.feishu.triage_total)) {
        const page = await rpc('feishu.get',{ triage_previews:true, include_entities:false, triage_offset:offset, triage_limit:40, outbound_limit:0 })
        if (!current()) return
        t = page.triage.find(v => v.id === d.id)
        offset += page.triage.length
        if (!page.triage.length || offset >= page.triage_total) break
      }
      d.item = t
      schedule()
      if (t) await loadOriginals(d)
    } else if (d.kind === 'context') {
      const data = await rpc('context',{ ref:d.id })
      if (!current()) return
      d.data = data
    }
    if (current()) d.error = ''
  } catch (err) {
    if (current() && !(err instanceof StaleAccount)) d.error = err.message || String(err)
  } finally {
    if (current()) schedule()
  }
}
export async function loadOriginals(d, more = false) {
  const refs = d.item?.source_refs ?? []
  const count = d.sourceCount = Math.min(refs.length,(d.sourceCount || 4) + (more ? 4 : 0))
  d.originals ??= new Map()
  await Promise.all(refs.slice(0,count).filter(ref => !d.originals.has(ref)).map(async ref => {
    const context = await rpc('context',{ ref, before:0, after:0 })
    if (s.stack.includes(d)) d.originals.set(ref,context.entries?.find(v => v.ordinal === context.center_ordinal))
  }))
  if (s.stack.includes(d)) schedule()
}
export function openDrawer(kind, id = '', fields = {}) {
  const d = { kind,id,...fields }
  s.stack.push(d)
  schedule()
  if (['triage','task','context'].includes(kind)) void loadDrawer(d)
  return d
}
export function closeDrawer() {
  s.stack.pop()
  schedule()
}
export async function expandReviewCandidate(d,id) {
  const row = d.candidates.find(c => c.id === id && c.project_slug === d.data.project_slug)
  if (!row) throw new Error('候选列表已更新')
  const texts = d.candidateTexts ??= new Map()
  texts.set(id,await fullCandidateText(row))
}

function guidanceField(id,attempt) {
  const key = JSON.stringify([id,attempt ?? null])
  return `<textarea data-field="guidance" data-id="${e(id)}" data-attempt-id="${e(attempt)}" data-key="${e(key)}"
    aria-label="补充指导" placeholder="补充指导，Agent 下一轮会读到…" rows="1" ${s.submittingGuidance === key ? 'readonly' : ''}>${e(s.guidanceDrafts.get(key))}</textarea>`
}
function composer(r, t, attempt) {
  const guide = r && !['ended','uncertain'].includes(r.phase)
  return `<footer class="composer"><div class="box"${r ? ` data-key="${e(r.attempt_id || r.id)}"` : ''}>
    ${guide ? guidanceField(r.id,attempt) : ''}
    <div class="row2">${r?.session_id && !(r.kind === 'task' && r.phase === 'ended') ? b('resume','恢复会话',r.id) : ''}${r ? b('takeover','接管终端',r.id) : ''}
    ${t && t.status !== 'dismissed' && (t.latest_report || ['ended','uncertain'].includes(r?.phase)) ? b('investigate','追研',t.id,'btn line') : ''}
    ${guide ? b('guide','补充指导 ⌘↵',r.id,'btn pri') : t?.status === 'open' ? b('dispatch-feishu','派发给 Agent',t.id,'btn pri') : ''}</div></div></footer>`
}
function reportCard(report, run) {
  const latest = report.run_id === run?.run_id
  return `<div class="runc" data-key="${e(report.report_id)}"><div class="runc-h">前线预研<span class="sp"></span><time>${e(formatRelativeTime(report.reported_at))}</time></div><div class="runc-b">
    ${latest && report.context_revision < run.current_revision ? `<div class="stale">预研之后新增 ${e(run.current_revision-report.context_revision)} 次更新，此报告基于 rev ${e(report.context_revision)}。</div>` : ''}
    <div class="vrow">${seal(report.verdict)}<span class="flag">${report.needs_code_change ? '需改代码' : '无需改代码'}${report.needs_human_decision ? ' · 需你拍板' : ''}</span></div>
    <p class="rsum">${film(report.summary)}</p>${report.evidence_refs.length ? `<div class="evs">${report.evidence_refs.map(refLink).join('')}</div>` : ''}
    ${report.action_options.length ? block('可选行动',plan(report.action_options)) : ''}
    <div class="fb">这份预研有用吗？<span class="sp"></span>${b('useful','有用',report.run_id,'btn'+(latest && run.feedback === 'useful' ? ' on' : ''))}${b('useless','无用',report.run_id,'btn'+(latest && run.feedback === 'not_useful' ? ' on bad' : ''))}</div></div></div>`
}
function triageDetail(d) {
  const t = triage(d.id) || d.item
  const data = d.data
  const run = data?.run
  const r = s.runs.find(v => v.id === run?.run_id)
  const refs = t?.source_refs ?? []
  const original = refs.slice(0,d.sourceCount ?? 4).map(ref => {
    const msg = d.originals?.get(ref)
    const input = data?.inputs.find(i => i.source_refs?.includes(ref))
    const fresh = run && input && input.revision > run.reported_revision
    return `<div class="q ${fresh ? 'new' : ''}"><div class="qm">${e(msg?.role || '飞书消息')} ${msg ? e(formatRelativeTime(msg.ts)) : ''}${fresh ? '<span class="fresh">预研之后新增</span>' : ''}</div>${msg ? film(msg.text) : ''}${b('context','查看上下文',ref)}</div>`
  }).join('')
  const menu = t ? b('convert',t.task_id ? '查看关联任务' : '转为任务',t.id) + b('adopt','采纳为记忆',t.id) + (t.referenced_docs?.length ? b('bookmark','收藏关联文档',t.id) : '') + (t.status !== 'dismissed' ? b('dismiss','忽略',t.id) : '') : ''
  const body = `<h2 class="sh-title">${film(t ? triageTitleText(t) : r?.title || '前线预研')}</h2><div class="sh-meta">${e(t?.sender_names?.join('、'))} · ${e(t?.chat_name || run?.target_label || '')}</div>
    ${t ? block('原文',original || `<p class="q">${film(t.preview || t.summary)}</p>`) : ''}
    ${refs.length > (d.sourceCount ?? 4) ? b('more-originals','更多原文','','more') : ''}${t?.plan_steps?.length ? block('建议做法',plan(t.plan_steps)) : ''}
    ${run ? block('运行状态',`<div class="agent"><div class="agent-h">◉ ${e(agents[run.agent])} · ${e(phases[r?.phase] || ({attached:'已连接',starting:'启动中',ended:'已结束',uncertain:'待核实'})[run.phase])}</div><p>${film(run.target_label || projectName(run.project_slug))}${run.human_taken_over ? ' · 已在桌面接管' : ''}</p></div>`) : ''}
    ${(data?.reports ?? []).map(report => block('预研报告',reportCard(report,run))).join('')}
    ${data?.inputs.length ? block('增量时间线',data.inputs.map(i => `<div class="q ${run && i.revision > run.reported_revision ? 'new' : ''}"><div class="qm">rev ${e(i.revision)} · ${i.kind === 'owner_guidance' ? '补充指导' : '新增证据'} · ${e(formatRelativeTime(i.created_at))}${run && i.revision > run.reported_revision ? ' · 预研之后新增' : ''}</div>${film(i.text)}${(i.source_refs ?? []).map(refLink).join('')}</div>`).join('')) : ''}
    ${data?.outbound?.length ? block('关联信笺',data.outbound.map(letter).join('')) : ''}
    ${data?.has_more ? b('more-frontier','更多报告、输入与信笺','','more') : ''}
    ${technical({ triage_id:d.id, workspace:run?.workspace_id ?? t?.dispatched_workspace_id, terminal:run?.terminal_id ?? t?.dispatched_terminal_id, run_id:run?.run_id, session:run?.session_id, current_revision:run?.current_revision, reported_revision:run?.reported_revision, acked_revision:run?.acked_revision })}`
  return { body, menu, foot:r || t?.status === 'open' || t?.latest_report ? composer(r,t) : '' }
}
function taskSchedule(t = {}) {
  return `<label>计划周期<select data-field="horizon">${opts([['short_term','短期'],['long_term','长期']],t.horizon ?? 'short_term')}</select></label>
    <label>优先级<select data-field="priority">${opts([['high','高'],['medium','中'],['low','低']],t.priority ?? 'medium')}</select></label>
    <label>截止日期<input type="date" data-field="due_at" value="${e(t.due_at?.slice(0,10))}"></label>`
}
function taskDetail(d) {
  const t = d.data
  const r = s.runs.find(r => r.kind === 'task' && r.id === t.id)
  const allowed = t.task_kind === 'learning' ? ['todo','done','archived'] : t.status === 'in_review' ? ['in_review','archived'] :
    Object.keys(statuses).filter(k => k === t.status || (k !== 'in_review' && (k !== 'done' || !t.current_attempt_id)))
  return { body:`<h2 class="sh-title">${film(t.title)}</h2><div class="sh-meta">${film(projectName(t.project_slug))} · ${e(statuses[t.status])} · ${e(agents[t.assigned_agent] || '未派发')}${t.due_at ? ' · '+e(t.due_at) : ''}</div>
    ${t.description ? block('任务说明',`<p>${film(t.description)}</p>`) : ''}${t.plan_steps?.length ? block('计划步骤',plan(t.plan_steps)) : ''}
    ${t.latest_summary || t.summary_ref ? block('最近摘要',`<p>${film(t.latest_summary)}</p>${t.summary_ref ? refLink(t.summary_ref) : ''}`) : ''}
    ${t.review_feedback ? block('最近验收反馈',film(t.review_feedback)) : ''}
    ${block('运行',`${r ? e(phases[r.phase]) : e(statuses[t.status])} ${t.workspace_id ? b('focus','聚焦工作区',t.id) : ''}${!['in_review','archived','done'].includes(t.status) && t.task_kind !== 'learning' ? b('dispatch-task','派发',t.id,'btn line') : ''}`)}
    ${t.status === 'in_review' && t.current_attempt_id ? block('验收',`<div data-key="${e(t.current_attempt_id)}" data-attempt="${e(t.current_attempt_id)}">
      ${(d.candidates ?? []).map(c => {
        const excerpt = c.text_truncated && !d.candidateTexts?.has(c.id)
        return `<div data-key="candidate-${e(c.id)}"><label class="candidate"><input data-field="candidate" data-id="${e(c.id)}" type="checkbox" ${excerpt ? 'disabled' : ''}>${e(d.candidateTexts?.get(c.id) ?? c.text)}</label>
          ${excerpt ? `<small>节选</small> ${b('review-full','查看全文',c.id)}` : ''}</div>`
      }).join('')}
      <textarea data-field="feedback" placeholder="验收反馈或重做要求" aria-label="验收反馈"></textarea>
      ${b('accept','验收通过',t.id,'btn jade')}${b('rework','打回重做',t.id,'btn line')}</div>`) : ''}
    <details class="blk"><summary>编辑任务与状态</summary><label>标题<input data-field="title" value="${e(t.title)}"></label><label>说明<textarea data-field="description">${e(t.description)}</textarea></label>${taskSchedule(t)}${b('edit-task','保存修改',t.id,'btn line')}
    <label>状态<select data-field="status">${opts(allowed.map(k => [k,statuses[k]]),t.status)}</select></label>${b('task-status','更新状态',t.id,'btn line')}</details>
    ${technical({ task_id:t.id, workspace:t.workspace_id, terminal:t.terminal_id, attempt:t.current_attempt_id, session:t.session_id })}`, foot:r && d.guidanceAttempt ?
      (d.guidanceAttempt !== t.current_attempt_id ? '<p class="stale">此指导属于上一轮任务。关闭后重新打开，可指导当前轮次。</p>' : '') +
      composer(r,undefined,d.guidanceAttempt) : '' }
}
function contextDetail(c) {
  if (c.layer === 'l0') return block('会话原文',c.entries.map(m => `<article class="q ${m.ordinal === c.center_ordinal ? 'new' : ''}"><div class="qm">${e(m.role)} · ${e(formatRelativeTime(m.ts))}${m.ordinal === c.center_ordinal ? ' · 引用位置' : ''}</div><div class="pre">${film(m.text)}</div></article>`).join(''))
  if (c.layer === 'l1') return block(projectName(c.project),`<div class="pre">${e(c.summary_md)}</div>${c.items.map(m => `<p class="q">${e(m.text)}</p>`).join('')}`)
  return block(c.entity.name,`<div class="pre">${e(c.content_md)}</div>`)
}
function dispatchSheet(d) {
  const task = d.kind === 'dispatch-task'
  const item = d.item
  const reuse = item.workspace_id || (d.reusable?.project === d.project && d.reusable?.id)
  const lock = task ? Boolean(item.current_attempt_id) : Boolean(item.project_slug)
  return { body:`<section class="blk"><h3>${film(task ? item.title : triageTitleText(item))}</h3><div class="blk-l">Agent</div><div class="pick">${Object.entries(agents).map(([key,name]) => `<button data-action="agent" data-id="${key}" class="${key === d.agent ? 'on' : ''}"><span class="gl">${name[0]}</span>${name}</button>`).join('')}</div>
    <label>派发项目${projectSelect(d.project,lock)}</label><label class="fld"><input type="checkbox" data-field="worktree"${d.worktree ? ' checked' : ''}${task && !reuse ? ' disabled' : ''}>${task && !reuse ? '由宿主按项目分配工作区' : '新建 Worktree 隔离改动'}</label>${task && !d.worktree && reuse ? `<p class="muted">复用 ${film(item.workspace_id ? projectName(item.project_slug) + ' · 前任工作区' : d.reusable.name)}</p>` : ''}</section>`,
    foot:`<footer class="composer">${b('dispatch','派发给 '+agents[d.agent],d.id,'btn pri wide',!d.project)}</footer>` }
}
export function renderDrawers() {
  const d = drawer()
  if (!d) return ''
  const half = d.kind.startsWith('dispatch-') || ['create','adopt','bookmark','convert','clear','guide-box'].includes(d.kind)
  const names = { triage:'飞书 · 前线预研', task:'内部任务', context:'引用上下文', 'candidate-source':'候选原文', create:'新建任务', 'guide-box':'补充指导', clear:'清空当前线索', convert:'转为任务', adopt:'采纳为项目记忆', bookmark:'收藏关联文档' }
  const title = names[d.kind] || '派发给 Agent'
  let body = '', foot = '', menu = ''
  if (d.kind === 'triage') ({body,foot,menu} = triageDetail(d))
  else if (d.kind === 'task' && d.data) ({body,foot} = taskDetail(d))
  else if (d.kind === 'candidate-source') body = block('来源正文',`<div class="pre">${e(d.source)}</div>`)
  else if (d.kind === 'context' && d.data) body = contextDetail(d.data)
  else if (d.kind.startsWith('dispatch-')) ({body,foot} = dispatchSheet(d))
  else if (d.kind === 'create') body = block('任务',`<label>标题<input data-field="title"></label><label>说明<textarea data-field="description"></textarea></label><label>项目${projectSelect(s.status?.active_project)}</label>${taskSchedule()}${b('create-task','创建任务','','btn pri')}`)
  else if (d.kind === 'clear') body = block('需要你',`<p>忽略当前已加载的 ${e(d.ids.length)} 条待处理消息？</p>${b('clear-confirm','确认清空','','btn seal')}`)
  else if (d.kind === 'guide-box') body = block('发给 Agent',guidanceField(d.id,d.guidanceAttempt) + b('guide','发送指导 ⌘↵',d.id,'btn pri'))
  else if (['convert','adopt','bookmark'].includes(d.kind)) body = block(title,`<p>${displayTriageTitle(d.item)}</p>${projectSelect(d.project,Boolean(d.item.project_slug))}${d.kind === 'adopt' ? `<label>记忆正文<textarea data-field="memory">${e(d.item.summary)}</textarea></label>` : ''}${b('triage-project-action','确认'+title,d.id,'btn pri')}`)
  const error = d.error ? `<div class="stale">${e(d.error)}${b('retry-detail','重试')}</div>` : ''
  return `<div class="layer open" data-key="${e(JSON.stringify([d.kind,d.id]))}"><div class="scrim" data-action="back"></div><section class="sheet ${half ? 'half' : ''}" role="dialog" aria-modal="true" aria-label="${title}">${half ? '<div class="grab"></div>' : ''}<header class="sh-h">${b('back','‹','','ib')}<span class="crumb">${title}</span>${menu ? b('menu','⋯','','ib') : ''}${menu && d.menu ? `<div class="menu">${menu}</div>` : ''}</header><div class="sh-b">${error}${body || (error ? '' : '<p class="empty">正在读取…</p>')}</div>${foot || ''}</section></div>`
}
export function paletteItems(query) {
  const choices = [
    ...Object.entries(tabs).map(([id,label]) => ['tab',id,label,'视图']),
    ['poll','','立即拉取飞书','操作'], ['sync','','同步会话索引','操作'], ['refresh','','刷新简报','操作'], ['create','','新建任务','操作'],
    ...(s.feishu?.triage ?? []).map(t => ['triage',t.id,triageTitleText(t),t.chat_name]),
    ...s.tasks.map(t => ['task',t.id,t.title,projectName(t.project_slug)])
  ]
  const q = query.toLowerCase()
  return choices.filter(([, ,label,group]) => (label+' '+group).toLowerCase().includes(q))
}
export function paletteView() {
  if (!s.palette) return ''
  const {query,index} = s.palette
  const items = paletteItems(query)
  return `<div class="pal open" data-action="close-palette"><section class="pal-c" role="dialog" aria-label="命令面板" aria-modal="true"><div class="pal-i"><input data-field="query" aria-label="搜索操作、任务与飞书线索" placeholder="搜索操作、任务与飞书线索…" value="${e(query)}"><kbd class="kbd">Esc</kbd></div>
    <div class="pal-l">${items.map(([, ,label,group],i) => `<button data-action="choose" data-id="${i}" class="${index === i ? 'on' : ''}">${e(label.replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '…'))}<small class="k">${e(group)}</small></button>`).join('') || '<p class="empty">没有匹配项</p>'}</div></section></div>`
}
