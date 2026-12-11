import { rpc } from '../rpc.js'
import { state as s, liveDraft, projectName } from '../state.js'
import { escapeHtml as e, formatFilmChips as film, displayTriageTitle, displayTriageExcerpt, formatRelativeTime as relative, formatRate, agents, statuses, tabs, seal, button as b, section } from '../format.js'

export function needsAttention(t) {
  if (t.status === 'open') return t.priority === 'needs_you' && t.needs_agent !== false
  return t.status === 'dispatched' && ((t.latest_run && (t.latest_run.phase !== 'ended' || !t.latest_report)) ||
    t.latest_report?.needs_human_decision || t.latest_report?.verdict === 'actionable')
}
function counts() {
  const d = s.digest?.counts
  const rows = s.feishu?.triage ?? []
  const open = s.status?.feishu_needs_you ?? s.feishu?.needs_you ?? rows.filter(t => t.status === 'open' && needsAttention(t)).length
  const feishu = open + (s.feishu?.frontier_followups ?? rows.filter(t => t.status === 'dispatched' && needsAttention(t)).length)
  const drafts = s.feishu?.pending_outbound ?? 0
  const review = (d?.in_review ?? 0) + (d?.needs_input ?? 0)
  const approvals = s.challenges.filter(v => !s.codes.has(v.id)).length + (s.digest?.delegate_proposals ?? []).filter(p => p.status === 'pending').length
  return { feishu, drafts, review, approvals, total: feishu + drafts + review + approvals }
}
export function mast(standalone) {
  const health = s.feishu?.health
  const healthNames = { disabled: '飞书未启用', expired: '飞书登录过期', missing_cli: '缺少飞书 CLI', disconnected: '飞书未连接', error: '飞书连接异常' }
  const sync = health?.status === 'healthy' ? '飞书' + (health.last_poll_at ? ' ' + relative(health.last_poll_at) + '同步' : '已连接') : healthNames[health?.status] || '飞书状态待查'
  const ready = s.status?.mcp_running
  return `${logo}<div class="brand"><b>Corvus</b><span class="health"><i class="hdot ${ready ? '' : 'off'}"></i>${ready ? '就绪' : s.status ? '服务未就绪' : standalone ? '离线预览' : '连接中'}<i class="dotsep"></i><span class="proj">${e(projectName(s.status?.active_project))}</span><i class="dotsep"></i><span title="${e(health?.last_error || sync)}">${e(sync)}</span></span></div>
    <button class="ib" data-action="palette" aria-label="搜索命令 ⌘K"><svg class="i" viewBox="0 0 24 24"><circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/></svg></button>
    <button class="ib" data-action="refresh" aria-label="刷新面板"><svg class="i" viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0-1 7M20 4v6h-6"/></svg></button>${standalone ? b('theme','◐','','ib') : ''}`
}
export function lens() {
  return Object.entries(tabs).map(([key,label]) => `<button data-action="tab" data-id="${key}" class="${s.tab === key ? 'on' : ''}" aria-current="${s.tab === key ? 'page' : 'false'}">${label}${key === 'now' && counts().total ? `<sup>${e(counts().total)}</sup>` : ''}</button>`).join('') + '<span class="grow"></span><button class="hint" data-action="palette" aria-label="命令面板"><span class="kbd">⌘K</span></button>'
}
function triageRow(item) {
  const who = item.sender_names?.at(-1) || '飞书'
  const run = item.latest_run
  const rep = item.latest_report
  const supervision = s.runs.find(r => r.id === run?.run_id)
  const text = displayTriageExcerpt(item)
  return `<article tabindex="0" data-row data-action="triage" data-id="${e(item.id)}" class="row ${item.priority === 'needs_you' ? 'urgent unread' : ''}">
    <span class="av">${e(Array.from(who)[0])}</span><div class="row-main"><div class="row-meta"><b>${film(who)}</b><i class="dotsep"></i><span class="chat">${film(item.chat_name || '飞书会话')}</span><time>${e(relative(item.latest_msg_ts))}</time></div>
    <h3>${displayTriageTitle(item)}</h3>${text ? `<p class="snip">${film(text)}</p>` : ''}
    ${run || rep ? `<div class="agent"><div class="agent-h"><span>◉</span><span>${e(agents[supervision?.agent] || 'Agent')} ${rep ? '预研完成' : run?.phase === 'ended' ? '预研已结束' : '预研跟进中'}</span>${seal(rep?.verdict)}<span class="sp"></span>${item.unread_updates > 0 ? `<span class="fresh">+${e(item.unread_updates)} 新消息</span>` : ''}</div>${rep ? `<p>${film(rep.summary)}</p>` : ''}</div>` : ''}</div>
    <div class="rail">${item.status === 'open' ? b('dispatch-feishu','派发',item.id,'pri') : ''}${b('triage','原文',item.id)}${b('dismiss','忽略',item.id)}</div></article>`
}
export function letter(row) {
  const item = liveDraft(row)
  const edit = s.outboundEdits.get(item.id)
  const pending = item.status === 'pending'
  const version = item.version ?? 0
  const conflict = Boolean(edit && edit.version !== version)
  const versionKey = e(`${item.id}:${edit?.version ?? version}`)
  const controls = item.content_truncated ? b('load-draft','查看全文',item.id,'btn line') : ''
  if (!pending) {
    const label = {sending:'发送中',sent:'已发送',rejected:'已驳回',failed:'发送失败'}[item.status]
    return `<article class="receipt" data-key="letter-${e(item.id)}" data-letter="${e(item.id)}" data-version="${e(version)}">
      <header><b>${e(label)}</b> · ${film(item.target_label || item.target_id)} <time>${e(relative(item.resolved_at))}</time></header>
      <p>${e(item.content)}</p>${item.sent_message_id ? `<small>发送回执 · ${film(item.sent_message_id)}</small>` : ''}
      ${item.reason ? `<p>${e(item.reason)}</p>` : ''}${item.error ? `<p class="stale">${e(item.error)}</p>` : ''}${controls}</article>`
  }
  return `<article class="letter" data-key="letter-${e(item.id)}" data-letter="${e(item.id)}" data-version="${e(version)}">
    <div class="lt-h">✉ <b>待签发</b></div>
    <div class="lt-to">收件人 · ${film(item.target_label || item.target_id)}</div><div class="postmark">CORVUS<br>WRITE GATE</div>
    ${item.content_truncated ? `<p class="lt-body">${e(item.content)}</p>` : `<textarea class="lt-body" rows="3" aria-label="外发草稿" data-field="outbound" data-outbound-content="${e(item.id)}" data-id="${e(item.id)}" data-key="edit-${versionKey}" ${s.busy ? 'readonly' : ''}>${e(edit?.text ?? item.content)}</textarea>`}
    ${conflict ? `<div class="stale">草稿已有新版本。${b('discard-edit','读取新版',item.id)}</div>` : ''}
    ${item.reason ? `<div class="lt-to">${e(item.reason)}</div>` : ''}${item.error ? `<p class="stale">${e(item.error)}</p>` : ''}
    <div class="lt-f">${controls}
    ${edit ? b('save-draft','保存',item.id,'btn',conflict) : ''}${b('copy-draft','复制',item.id,'btn',conflict)}
    ${b('reject-box','驳回',item.id)}${b('approve','签发发送',item.id,'btn seal',Boolean(item.content_truncated || conflict))}</div>
    ${s.rejected.has(item.id) ? `<div class="reject-box"><input data-field="reason" data-id="${e(item.id)}" aria-label="驳回原因" placeholder="驳回原因（选填）">${b('reject','确认驳回',item.id,'btn line',conflict)}</div>` : ''}</article>`
}
// 编辑、全文读取和审批共享同一版本。迟到的全文响应不能把已签发信笺改回待签发。
function rememberDraft(item) {
  const latest = liveDraft(item)
  const rows = [s.feishu,...s.stack.map(d => d.data)].filter(data => Array.isArray(data?.outbound))
  const snapshots = [latest,...rows.map(data => data.outbound.find(o => o.id === item.id)).filter(Boolean)]
  if (snapshots.some(o => (o.version ?? 0) > (item.version ?? 0) || (o.status !== 'pending' && item.status === 'pending'))) {
    throw new Error('草稿已变化，请重新读取')
  }
  s.fullDrafts.set(item.id,item)
  for (const data of rows) data.outbound = data.outbound.map(o => o.id === item.id ? item : o)
}
export async function outboundAction(action, id, card, drawer) {
  const item = drawer?.data?.outbound?.find(o => o.id === id) || s.feishu?.outbound.find(o => o.id === id)
  if (!item) throw new Error('草稿已更新，请重新读取')
  if (action === 'load-draft' || action === 'discard-edit') {
    const result = await rpc('feishu.getOutbound',{ outbound_id:id })
    rememberDraft(result.item)
    if (action === 'discard-edit') s.outboundEdits.delete(id)
    return
  }
  const row = liveDraft(item)
  const edit = s.outboundEdits.get(id)
  let version = Number(card.dataset.version)
  if ((row.version ?? 0) !== version || (edit && edit.version !== version) || row.status !== 'pending') throw new Error('草稿已有新版，请重新查看')
  if (row.content_truncated && ['save-draft','approve'].includes(action)) throw new Error('请先查看完整草稿')
  const visible = card.querySelector('textarea[data-outbound-content]')
  if (visible && action !== 'reject' && visible.value !== (edit?.text ?? row.content))
    throw new Error('所见正文与草稿不一致，请核对后重试')
  if (edit && action !== 'reject') {
    const result = await rpc('feishu.editOutbound',{outbound_id:id,expected_version:version,content:edit.text})
    version = result.item.version ?? 0
    rememberDraft(result.item)
    s.outboundEdits.delete(id)
  }
  if (action === 'save-draft') return '草稿已保存'
  if (action === 'copy-draft') {
    if (!await rpc('feishu.copyDraft',{id,expected_version:version})) throw new Error('复制草稿失败')
    return '已复制草稿'
  }
  const result = await rpc('feishu.resolveOutbound',{outbound_id:id,expected_version:version,action,
    reason:action === 'reject' ? card.querySelector('[data-field="reason"]')?.value || undefined : undefined})
  rememberDraft(result.item)
  s.outboundEdits.delete(id)
  s.rejected.delete(id)
  if (result.item.status === 'failed') throw new Error(result.item.error || '发送失败')
  return result.item.status === 'sent' ? '信笺已发送' : result.item.status === 'rejected' ? '信笺已驳回' : '已提交，等待发送回执'
}
function taskRow(t, extra) {
  return `<article tabindex="0" data-row data-action="task" data-id="${e(t.id)}" class="run"><span class="ph-working">◉</span><div><div class="ti">${film(t.title)}</div><div class="me">${film(projectName(t.project_slug))} · ${e(statuses[t.status] || extra)}</div></div><div class="rt">${t.status === 'in_review' ? b('task','验收',t.id) : t.workspace_id ? b('focus','聚焦',t.id) : b('dispatch-task','派发',t.id)}</div></article>`
}
function meetings() {
  return (s.digest?.upcoming_meetings ?? []).map(m => `<details data-key="${e(JSON.stringify([m.starts_at,m.title]))}"><summary class="meet"><span class="t">${e(new Date(m.starts_at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}))}</span><span class="n">${e(m.title)}</span><span class="left"><i></i>${e(relative(m.starts_at))}</span></summary>
    <div class="ammo"><span class="cap">会前准备</span><ul>${m.tasks.map(t => `<li>${b('task',t.title,t.id)}</li>`).join('')}${m.facts.map(f => `<li>${b('context',f.text,f.ref)}</li>`).join('')}</ul>${m.tasks.length || m.facts.length ? '' : '暂无关联任务或项目记忆'}</div></details>`).join('')
}
function instrument() {
  const m = s.metrics
  const metrics = [['命中率','auto_l2_hit_rate'],['有用率','auto_l2_useful_rate'],['草稿批准率','draft_approval_rate'],['自动去噪率','auto_noise_ratio']]
  return `<section class="inst"><div class="inst-h"><span class="cap">北极星仪表</span><div class="seg">${[7,30].map(n => b('days',n+'天',n,s.days === n ? 'on' : '')).join('')}</div></div>
    <div class="north"><span class="v">${Number.isFinite(m?.interruptions_per_useful_prework) ? e(m.interruptions_per_useful_prework.toFixed(1)) : '—'}</span><span class="l">每有用预研打扰<br>次 / 份</span></div>
    <div class="meters">${metrics.map(([label,key]) => `<div class="meter"><div class="k">${label}</div><div class="vv">${formatRate(m?.[key])}</div><meter aria-label="${label}" min="0" max="1" value="${e(m?.[key] ?? 0)}"></meter></div>`).join('')}</div></section>`
}
function learning(l) {
  const p0 = l?.p0_items ?? [], p1 = l?.p1_briefs ?? []
  return section('P0 · 必读',l?.p0_pending_count ?? 0) + p0.map(t => `<article class="read"><div class="k">约 ${e(t.estimated_minutes ?? 10)} 分钟</div><h4>${film(t.title)}</h4><p>${e(t.why_relevant)}</p>${(t.peer_comments ?? []).map(c => `<blockquote>${e(c)}</blockquote>`).join('')}<div class="a">${t.source_url ? b('external','阅读原文',t.source_url,'btn line') : ''}${b('task','任务详情',t.id)}</div></article>`).join('') +
    section('P1 · 今日快报',p1.length) + p1.map(t => `<article class="brief"><div class="t">${film(t.title)}</div><ul>${t.summary_bullets.map(v => `<li>${e(v)}</li>`).join('')}</ul><div class="m">${b('external','阅读原文',t.url)}${b('promote','升格为必读',t.id,'btn line')}</div></article>`).join('') + (!p0.length && !p1.length ? '<p class="done-line">暂无学习待办或快报</p>' : '')
}
export function renderNow() {
  const c = counts(), l = s.digest?.learning_digest, study = s.mode === 'learning'
  const loaded = study ? Boolean(l) : Boolean(s.digest && s.feishu)
  const total = study ? l?.p0_pending_count ?? 0 : c.total
  const hero = `<section class="pulse"><div class="dateline">${e(new Date().toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'}))}<span class="seg">${b('mode','工作','work',study ? '' : 'on')}${b('mode','学习','learning',study ? 'on' : '')}</span></div>
    <div class="pulse-main"><span class="big ${total ? '' : 'zero'}">${loaded ? e(total) : '—'}</span><div class="txt"><b>${study ? '篇必读在等你' : '件事在等你'}</b><span>${!loaded ? (s.errors.size ? '部分数据尚未读取' : '等待 Worker 数据') : study ? `${e(l?.p1_briefs?.length ?? 0)} 条今日快报` : `飞书 ${e(c.feishu)} · 待签发 ${e(c.drafts)} · 任务 ${e(c.review)}${c.approvals ? ' · 授权 '+e(c.approvals) : ''}`}</span></div></div>${study ? '' : meetings()}</section>`
  if (study) return hero + learning(l)
  const all = s.feishu?.triage ?? [], hot = all.filter(needsAttention)
  const fyi = all.filter(t => t.status === 'open' && (t.priority === 'fyi' || (t.priority === 'needs_you' && t.needs_agent === false)))
  const noise = all.filter(t => t.priority === 'noise')
  const letters = (s.feishu?.outbound ?? []).filter(d => d.status === 'pending')
  const history = (s.feishu?.outbound ?? []).filter(item => item.status !== 'pending')
  const proposals = s.digest?.delegate_proposals ?? []
  const tasks = new Map(s.tasks.map(t => [t.id,t]))
  const due = new Map([...(s.digest?.due_tasks ?? []), ...(s.digest?.needs_input ?? []), ...(s.digest?.in_review ?? []), ...s.tasks.filter(t => ['in_review','needs_input'].includes(t.status))].map(t => [t.id,tasks.get(t.id) ?? t]))
  const running = s.tasks.filter(t => t.status === 'in_progress' && !due.has(t.id))
  const challenges = new Map([...s.challenges.map(v => [v.id,v]), ...s.codes])
  return hero + section('需要你',hot.length,hot.some(t => t.status === 'open') ? b('clear','清空','','act') : '',true) +
    (hot.map(triageRow).join('') || '<p class="done-line">暂无需要你跟进的飞书消息</p>') +
    (all.length < s.feishu?.triage_total ? b('more-triage','加载更多','','more') : '') +
    (challenges.size ? section('命令行待你授权',challenges.size) : '') +
    [...challenges.values()].map(v => `<article class="authz"><div class="tx"><b>命令行授权</b><span title="${e(v.summary)}">${film(v.summary)}</span></div>${v.code ? `<output class="code">${e(v.code)}</output>${b('hide-code','收起',v.id)}` : b('confirm-cli','授权并显示短码',v.id,'btn line')}</article>`).join('') +
    (letters.length ? section('待签发',s.feishu?.pending_outbound ?? letters.length) + letters.map(letter).join('') : '') +
    (history.length ? `<details data-key="outbound-history"><summary class="quiet">已处理信笺 · ${e(history.length)}</summary>${history.map(letter).join('')}</details>` : '') +
    ((s.feishu?.outbound.length ?? 0) < s.feishu?.outbound_total ? b('more-outbound','更多信笺','','more') : '') +
    (proposals.length ? section('L2 技术代答待处理',proposals.length) : '') + proposals.map(p => `<article class="read"><b>${e(p.question)}</b>${p.status === 'pending' ? `<textarea data-field="answer" data-id="${e(p.id)}" aria-label="建议答复">${e(p.answer)}</textarea><blockquote>${e(p.citations.map(c => c.quote).join(' · '))}</blockquote>${b('apply','采用答复',p.id,'btn line')}${b('cancel','取消代答',p.id)}` : b('task','需要本人回答',p.task_id)}</article>`).join('') +
    (running.length ? section('Agent 在跑',running.length) + running.map(t => taskRow(t,'运行中')).join('') : '') +
    (due.size ? section('待输入 · 待验收与临期任务',due.size) + [...due.values()].map(t => taskRow(t,t.due_at || '待跟进')).join('') : '') +
    `<details data-key="quiet"><summary class="quiet">已替你挡下 <b>${fyi.length}</b> 条参阅 · <b>${noise.length}</b> 条噪音<span class="go">展开 ›</span></summary><div class="fyi">${[...fyi,...noise].map(t => `<div class="r"><span class="c">${film(t.chat_name)}</span><span class="t">${displayTriageTitle(t)}</span>${b('triage','查看',t.id)}${t.status === 'open' ? b('convert','转待办',t.id) + b('dispatch-feishu','派发',t.id) : ''}</div>`).join('') || '<p class="done-line">暂无参阅或噪音</p>'}</div></details>` + instrument()
}
const logo = `<svg class="logo" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="currentColor"/><path d="M8.2 21.8c1.6-5.6 5.6-9.3 10.7-9.3 1.6 0 2.9.4 3.8 1.2l3.3.6-2.8 1.5c-.4 4.3-4.2 7.6-9 7.6H8.2z" fill="var(--panel)"/><circle cx="20.6" cy="14.6" r="1" fill="currentColor"/><path d="M8.2 21.8l-2 2.4" stroke="var(--panel)" stroke-width="1.4" stroke-linecap="round"/><circle cx="24.5" cy="8.2" r="1.6" fill="var(--seal)"/></svg>`;
