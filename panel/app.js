import { accountEpoch, rpc, StaleAccount, subscribe } from './rpc.js'
import { state as s, drawer, triage, resetAccount, memoryState, renderInto, syncOutboundTextareas, schedule, setRenderer, toast } from './state.js'
import { escapeHtml as e, triageTitleText } from './format.js'
import { mast, lens, renderNow, needsAttention, outboundAction } from './views/now.js'
import { renderFrontier } from './views/frontier.js'
import { renderMemory, memoryKeys, memoryAction, searchMemory, readMemory } from './views/memory.js'
import { renderSettings, settingsKeys, settingsAction, settingsInput } from './views/settings.js'
import { openDrawer, closeDrawer, expandReviewCandidate, loadDrawer, loadOriginals, renderDrawers, paletteItems, paletteView } from './views/drawers.js'

const $ = selector => document.querySelector(selector)
const field = (name, root = $('#overlay')) => root?.querySelector(`[data-field="${name}"]`)
const longRequest = { timeoutMs:120_000 }
const standalone = !window.orca
const views = { now:renderNow, frontier:renderFrontier, memory:renderMemory, settings:renderSettings }
let lastDrawer, lastPalette
const returnFocus = new WeakMap()
function render() {
  const d = drawer()
  const palette = s.palette
  const active = document.activeElement
  if (d && d !== lastDrawer && !returnFocus.has(d)) returnFocus.set(d,active)
  if (palette && !lastPalette) returnFocus.set(palette,active)
  renderInto($('#mast'),mast(standalone))
  renderInto($('#lens'),lens())
  const errors = [...s.errors].filter(([key]) => coreKeys.includes(key) || tabKeys().includes(key)).map(([key,msg]) => `<div class="stale" role="alert">${e(msg)}<button class="btn line" data-action="retry" data-id="${e(key)}">重试</button></div>`).join('')
  renderInto($('#view'),errors+views[s.tab]())
  renderInto($('#overlay'),renderDrawers())
  renderInto($('#palette'),paletteView())
  for (const id of ['mast','lens','view']) $('#'+id).inert = Boolean(d || palette)
  $('#overlay').inert = Boolean(palette)
  if (palette && !lastPalette) field('query',$('#palette'))?.focus()
  else if (!palette && lastPalette && returnFocus.get(lastPalette)?.isConnected) returnFocus.get(lastPalette).focus()
  else if (!palette && d !== lastDrawer) {
    const prior = lastDrawer && returnFocus.get(lastDrawer)
    if (prior?.isConnected) prior.focus()
    else if (d) (field('guidance') && d.kind === 'guide-box' ? field('guidance') : $('#overlay button'))?.focus()
    else $('#lens .on')?.focus()
  }
  lastDrawer = d
  lastPalette = palette
}
setRenderer(render)

const sequences = new Map()
async function feishuPage() {
  let result
  const triage = [], outbound = []
  do {
    const page = await rpc('feishu.get',{ triage_previews:true, outbound_previews:true, include_entities:false,
      triage_offset:triage.length, outbound_offset:outbound.length,
      triage_limit:Math.min(20,s.triageLimit-triage.length), outbound_limit:Math.min(20,s.outboundLimit-outbound.length) })
    result = page
    triage.push(...page.triage)
    outbound.push(...page.outbound)
    if (!page.triage.length && !page.outbound.length) break
  } while (triage.length < Math.min(s.triageLimit,result.triage_total) || outbound.length < Math.min(s.outboundLimit,result.outbound_total))
  return { ...result, triage:[...new Map(triage.map(t => [t.id,t])).values()], outbound:[...new Map(outbound.map(o => [o.id,o])).values()] }
}
async function items(readPage) {
  const all = []
  let offset = 0
  for (;;) {
    const page = await readPage(offset)
    all.push(...page.items)
    offset = page.next_offset ?? (page.has_more && page.items.length ? offset+page.items.length : null)
    if (offset == null) return all
  }
}
const sources = {
  boot:() => rpc('bootstrap'), feishu:feishuPage, tasks:() => items(offset => rpc('tasks.list',{ filter:'active', limit:50, offset })),
  runs:() => items(offset => rpc('supervision.list',{ include_ended:true, offset })), challenges:() => rpc('cli.pending'),
  digest:() => rpc('digest.get'), metrics:() => rpc('metrics.get',{ days:s.days })
}
const coreKeys = Object.keys(sources)
Object.assign(sources, Object.fromEntries(memoryKeys.map(key => [key, more => readMemory(key,more)])), {
  providers:() => rpc('providers.get'), dreamHistory:() => rpc('dreaming.status',{metadata_only:true}),
  unassigned:() => rpc('sessions.unassigned',{limit:50})
})
const tabKeys = () => s.tab === 'memory' ? memoryKeys : s.tab === 'settings' ? settingsKeys : []
const sourceNames = { ledger:'读取台账', summary:'读取项目摘要', candidates:'读取候选', entities:'读取实体', dream:'读取草稿', providers:'读取模型配置', dreamHistory:'读取整理记录', unassigned:'读取会话', boot:'连接 Worker', feishu:'读取飞书', tasks:'读取任务', runs:'读取预研', challenges:'读取命令行授权', digest:'读取简报', metrics:'读取指标' }
async function load(key, refreshDigest = false, more = false) {
  const ticket = Symbol()
  sequences.set(key,ticket)
  try {
    const value = refreshDigest && key === 'digest' ? await rpc('digest.refresh') : await sources[key](more)
    if (sequences.get(key) !== ticket) return
    if (key === 'boot') {
      s.status = value.status
      s.projects = value.projects
      if (!s.memory.manual) selectProject(value.status.active_project || '',false)
    } else if (memoryKeys.includes(key)) s.memory[key] = value
    else if (key === 'providers') s.settings.providers = value
    else if (key === 'dreamHistory') s.settings.dream = value
    else if (key === 'unassigned') s.settings.sessions = value.sessions
    else if (key === 'digest') { s.digest = value.snapshot; s.settings.digestConfig = value.config }
    else if (key === 'metrics') s.metrics = value.metrics
    else if (key === 'challenges') {
      s.challenges = value
      const pending = new Set(value.map(row => row.id))
      for (const id of s.codes.keys()) if (!pending.has(id)) s.codes.delete(id)
    } else {
      s[key] = value
      if (key === 'feishu' && s.remotePairing && (s.remotePairing.binding_id !== value.config.remote_binding?.binding_id ||
          value.config.remote_binding?.totp_verified)) s.remotePairing = null
    }
    s.errors.delete(key)
  } catch (err) {
    if (err instanceof StaleAccount || sequences.get(key) !== ticket) return
    s.errors.set(key,`${sourceNames[key]}失败 · ${err.message || String(err)}`)
  } finally { schedule() }
}
const reload = (keys = [...coreKeys,...tabKeys()], refreshDigest = false) => Promise.all(keys.map(key => load(key,refreshDigest)))
const dirty = new Set()
let eventTimer, searchTimer
function selectProject(project, manual) {
  const prior = s.memory
  prior.manual ||= manual
  if (prior.project === project) return
  s.memory = {...memoryState(), project, manual:prior.manual, query:prior.query, scope:prior.scope}
  memoryKeys.forEach(k => { sequences.delete(k); s.errors.delete(k) })
  if (s.tab === 'memory') {
    void reload(memoryKeys)
    if (prior.query) act('m-search')
  }
}

function changed(event, payload) {
  if (event === 'feishu.accountChanged') {
    clearTimeout(eventTimer)
    clearTimeout(searchTimer)
    dirty.clear()
    sequences.clear()
    resetAccount()
    $('#toasts').replaceChildren()
    // 同账号同名条目也不能复用上一账号的表单值。
    for (const id of ['mast','view','overlay','palette']) renderInto($('#'+id),'')
    render()
    void reload()
    return
  }
  if (event === 'status') {
    const projectChanged = s.status && s.status.active_project !== payload.active_project
    s.status = payload
    if (!s.memory.manual) selectProject(payload.active_project || '',false)
    if (projectChanged) dirty.add('boot')
    schedule()
  } else if (event === 'dreaming.changed') {
    if (s.tab === 'memory') dirty.add('dream')
    if (s.tab === 'settings') dirty.add('dreamHistory')
    if (s.status) s.status.pending_dreaming_drafts = payload.pending_drafts
    schedule()
  } else {
    const keys = event === 'tasks.changed' ? ['tasks','runs','digest','challenges'] :
      event === 'memories.changed' ? ['digest'] : ['feishu','runs','digest','challenges','metrics']
    if (s.tab === 'memory' && ['tasks.changed','memories.changed'].includes(event)) keys.push(...memoryKeys)
    keys.forEach(k => dirty.add(k))
    if (event === 'feishu.changed' && s.feishu) {
      s.feishu.pending_outbound = payload.pending_outbound
      s.feishu.needs_you = payload.needs_you
      if (s.status) s.status.feishu_needs_you = payload.needs_you
    }
    if (drawer() && ['task','triage','context'].includes(drawer().kind)) dirty.add('detail')
  }
  if (dirty.size) {
    clearTimeout(eventTimer)
    eventTimer = setTimeout(() => {
      const keys = [...dirty]
      dirty.clear()
      if (keys.includes('detail') && drawer()) void loadDrawer(drawer())
      void reload(keys.filter(k => k !== 'detail'))
    },70)
  }
}
const taskById = id => s.stack.findLast(d => d.kind === 'task' && d.id === id)?.data || s.tasks.find(t => t.id === id)
const triageById = id => triage(id) || s.stack.findLast(d => d.id === id && d.item)?.item

async function runAction(action, id, el) {
  const d = drawer()
  if (action === 'tab') {
    s.tab = id
    s.stack = []
    s.palette = null
    $('#view').scrollTop = 0
    if (id === 'memory' && s.memory.query && !s.memory.search) act('m-search')
    return reload(tabKeys())
  }
  if (action === 'mode') { s.mode = id; return }
  if (action === 'filter') { s.filter = id; return }
  if (action === 'palette') { s.palette = { query:'',index:0 }; return }
  if (action === 'close-palette') { s.palette = null; return }
  if (action === 'choose') {
    const item = paletteItems(s.palette.query)[Number(id)]
    if (item) { s.palette = null; return runAction(item[0],item[1]) }
    return
  }
  if (action === 'back') { closeDrawer(); return }
  if (action === 'menu') { d.menu = !d.menu; return }
  if (action === 'theme' && standalone) { previewTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark'); return }
  if (action === 'guide-box') {
    const run = el.closest('[data-run-kind]').dataset
    if (run.runKind === 'task' && !run.attemptId) throw new Error('请刷新任务轮次')
    openDrawer(action,id,{guidanceAttempt:run.attemptId || undefined})
    return
  }
  if (action === 'review-full') return expandReviewCandidate(d,id)
  if (action === 'task') {
    const attempt = el?.closest('[data-attempt-id]')?.dataset.attemptId || taskById(id)?.current_attempt_id
    openDrawer('task',id,{guidanceAttempt:attempt})
    return
  }
  if (['context','triage','create'].includes(action)) { openDrawer(action,id); return }
  if (action === 'retry-detail') return loadDrawer(d)
  if (action === 'retry') return load(id)
  if (action === 'days') { s.days = Number(id); s.metrics = null; schedule(); return load('metrics') }
  if (action === 'more-triage' || action === 'more-outbound') {
    s[action === 'more-triage' ? 'triageLimit' : 'outboundLimit'] += 20
    await load('feishu')
    const history = action === 'more-outbound' && $('#view [data-key="outbound-history"]')
    if (history) history.open = true
    return
  }
  if (action === 'agent') { d.agent = id; return }
  if (action === 'more-frontier') return loadDrawer(d,true)
  if (action === 'more-originals') return loadOriginals(d,true)
  if (action === 'hide-code') { s.codes.delete(id); return }
  if (action === 'reject-box') { if (!s.rejected.delete(id)) s.rejected.add(id); return }
  if (action === 'copy') {
    let copied = false
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(id); copied = true } catch { /* 隔离 Frame 可能只允许手势复制。 */ }
    }
    if (!copied) {
      const input = document.createElement('textarea')
      input.value = id
      document.body.append(input)
      input.select()
      const ok = document.execCommand('copy')
      input.remove()
      el?.focus()
      if (!ok) throw new Error('剪贴板不可用')
    }
    toast('已复制')
    return
  }
  if (action === 'external') {
    const url = new URL(id)
    if (!['http:','https:'].includes(url.protocol)) throw new Error('仅支持网页链接')
    if (!window.orca?.shell) throw new Error('当前宿主无法打开外部链接')
    await window.orca.shell.openExternal(url.href)
    return
  }
  if (action === 'dispatch-task' || action === 'dispatch-feishu') {
    const item = action === 'dispatch-task' ? taskById(id) ?? await rpc('tasks.get',{id}) : triageById(id)
    if (!item) throw new Error('线索已更新，请刷新后重试')
    const sheet = openDrawer(action,id,{ item, agent:item.recommended_agent || item.assigned_agent || 'codex',
      project:item.project_slug || s.status?.active_project || s.projects[0]?.slug || '', worktree:!item.workspace_id })
    if (action === 'dispatch-task' && !item.workspace_id && window.orca?.host?.has('workspace.readContext')) {
      const project = s.status?.active_project
      const workspace = await window.orca.host.call('workspace.readContext')
      if (s.stack.includes(sheet) && workspace?.workspaceId && s.status?.active_project === project) {
        sheet.reusable = { id:workspace.workspaceId, project, name:workspace.displayName }
      }
    }
    return
  }
  if (action === 'clear') {
    openDrawer('clear','',{ids:s.feishu.triage.filter(t => t.status === 'open' && needsAttention(t)).map(t => t.id)})
    return
  }
  if (['convert','adopt','bookmark'].includes(action)) {
    const item = triageById(id)
    if (action === 'convert' && item.task_id) { openDrawer('task',item.task_id); return }
    openDrawer(action,id,{item,project:item.project_slug || item.source_project_slug || s.status?.active_project})
    return
  }
  if (action === 'refresh') {
    await reload(undefined,true)
    if (d && d === drawer()) await loadDrawer(d)
    if (!s.errors.size) toast('简报已刷新')
    return
  }

  if (action === 'm-scope' || action === 'm-search' || action === 'm-search-more') {
    clearTimeout(searchTimer)
    if (action === 'm-scope') s.memory.scope = id
    return searchMemory(action === 'm-search-more')
  }
  if (s.busy) return
  s.busy = true
  schedule()
  const epoch = accountEpoch
  const finish = () => { if (d && d === drawer()) closeDrawer() }
  let message
  try {
    if (action.startsWith('m-')) {
      await memoryAction(action,id,el,load)
      return
    }
    if (action.startsWith('cfg-')) {
      const notice = await settingsAction(action,id,el,load,text => runAction('copy',text,el))
      if (notice && epoch === accountEpoch) toast(notice)
      return
    }
    if (['approve','reject','save-draft','copy-draft','load-draft','discard-edit'].includes(action)) {
      message = await outboundAction(action,id,el.closest('[data-letter]'),d)
    } else if (action === 'confirm-cli') {
      const challenge = s.challenges.find(c => c.id === id)
      const code = await rpc('cli.confirm',{id})
      if (challenge) s.codes.set(id,{...challenge,code})
      message = '已授权，短码已显示'
    } else if (action === 'clear-confirm') {
      for (const triage_id of d.ids) await rpc('feishu.dismissTriage',{triage_id})
      finish()
      message = '已清空所选线索'
    } else if (action === 'dismiss') {
      await rpc('feishu.dismissTriage',{triage_id:id})
      finish()
      message = '已忽略线索'
    } else if (action === 'promote') {
      await rpc('feed.promote',{id})
      message = '已升格为必读'
    } else if (action === 'apply' || action === 'cancel') {
      const result = await rpc('guardrails.resolve',{id,action,answer:action === 'apply' ? field('answer',el.closest('article'))?.value : undefined})
      message = {applied:'已采用答复',cancelled:'已取消代答',escalated:'请本人回答'}[result.status]
    } else if (action === 'guide') {
      const input = field('guidance')
      if (!input?.value.trim()) throw new Error('请填写指导内容')
      const submittedText = input.value
      const key = input.dataset.key
      s.guidanceDrafts.set(key,submittedText)
      s.submittingGuidance = key
      input.readOnly = true
      try {
        await rpc('supervision.guide',{id,text:submittedText,expected_attempt_id:input.dataset.attemptId || undefined})
        if (s.guidanceDrafts.get(key) === submittedText && input.value === submittedText) {
          input.value = ''
          s.guidanceDrafts.delete(key)
          if (d.kind === 'guide-box') finish()
        }
      } finally {
        if (epoch === accountEpoch) s.submittingGuidance = null
        input.readOnly = false
      }
      message = '指导已提交'
    } else if (action === 'resume' || action === 'takeover' || action === 'focus') {
      const result = action === 'focus' ? await rpc('tasks.focus',{id},longRequest) :
        action === 'resume' ? await rpc('supervision.resume',{id},longRequest) : await rpc('supervision.takeover',{id},longRequest)
      if (result.focused === false) throw new Error('未能聚焦终端或工作区')
      message = action === 'resume' ? result.started ? '会话已恢复' : '已打开现有会话' : '已切换至工作区'
    } else if (action === 'investigate') {
      await rpc('frontier.investigate',{triage_id:id},longRequest)
      message = '已启动追研'
    } else if (action === 'useful' || action === 'useless') {
      await rpc('frontier.feedback',{run_id:id,useful:action === 'useful'})
      message = '已记录预研反馈'
    } else if (action === 'triage-project-action') {
      const project_slug = field('project').value
      if (!project_slug) throw new Error('请选择项目')
      const input = {triage_id:id,project_slug}
      if (d.kind === 'convert') {
        const task = await rpc('tasks.create',{...input,title:triageTitleText(d.item)})
        finish()
        if (drawer()?.kind === 'triage') openDrawer('task',task.id)
        message = '已转为任务'
      } else if (d.kind === 'adopt') {
        await rpc('feishu.adoptMemory',{...input,text:field('memory').value})
        finish()
        message = '已采纳为项目记忆'
      } else {
        const result = await rpc('feishu.bookmarkDoc',input)
        finish()
        message = '已收藏 '+result.items.length+' 份文档'+(result.items.some(v => v.sync_error) ? '，部分正文同步失败' : '')
      }
    } else if (action === 'dispatch') {
      const project = field('project').value
      const worktree = field('worktree').checked
      if (!project) throw new Error('请选择派发项目')
      if (d.kind === 'dispatch-task') {
        if (project !== d.item.project_slug) {
          d.item = await rpc('tasks.update',{id,project_slug:project})
        }
        const result = await rpc('tasks.dispatch',{id,agent:d.agent,predecessor_attempt_id:d.item.current_attempt_id ?? undefined,
          target_workspace_id:worktree ? undefined : (d.item.workspace_id || d.reusable?.id)},longRequest)
        message = result.warning || '任务已派发'
      } else {
        await rpc('feishu.dispatch',{triage_id:id,project_slug:project,agent:d.agent,create_worktree:worktree},longRequest)
        message = '飞书线索已派发'
      }
      finish()
    } else if (action === 'create-task' || action === 'edit-task') {
      const date = field('due_at').value
      const prior = d.data?.due_at
      const input = {title:field('title').value,description:field('description').value,horizon:field('horizon').value,
        priority:field('priority').value,due_at:prior && prior.slice(0,10) === date ? prior : date || null}
      if (!input.title.trim()) throw new Error('请填写任务标题')
      if (action === 'create-task') {
        const task = await rpc('tasks.create',{...input,project_slug:field('project').value || null})
        if (drawer() === d) { finish(); openDrawer('task',task.id) }
      } else await rpc('tasks.update',{id,...input})
      message = '任务已保存'
    } else if (action === 'task-status') {
      await rpc('tasks.updateStatus',{id,status:field('status').value})
      message = '任务状态已更新'
    } else if (action === 'accept' || action === 'rework') {
      const review = el.closest('[data-attempt]')
      const feedback = field('feedback',review).value
      if (action === 'rework' && !feedback.trim()) throw new Error('请填写重做要求')
      const ids = [...review.querySelectorAll('input:checked:not(:disabled)')].map(node => node.dataset.id)
      await rpc('tasks.review',{task_id:id,expected_attempt_id:review.dataset.attempt,decision:action === 'accept' ? 'accept' : 'reject',
        feedback:feedback || undefined,adopt_candidate_ids:action === 'accept' ? ids : undefined},longRequest)
      message = action === 'accept' ? '验收已通过' : '已打回重做'
    } else if (action === 'sync' || action === 'poll') {
      if (action === 'sync') await rpc('index.sync',undefined,longRequest)
      else await rpc('feishu.pollNow',undefined,longRequest)
      message = action === 'sync' ? '已同步会话索引' : '已拉取飞书'
    } else return
    if (message) toast(message)
  } finally {
    if (epoch === accountEpoch) {
      s.busy = false
      if (!action.startsWith('m-') && !action.startsWith('cfg-')) void reload(['feishu','digest','tasks','runs','metrics','challenges'])
      if (drawer() && ['triage','task'].includes(drawer().kind)) void loadDrawer(drawer())
      schedule()
    }
  }
}

function act(action,id = '',el) {
  const epoch = accountEpoch
  void runAction(action,id,el).catch(err => {
    if (epoch === accountEpoch && !(err instanceof StaleAccount)) toast(err.message || String(err))
  }).finally(schedule)
  schedule()
}
document.addEventListener('click',event => {
  const el = event.target.closest('[data-action]')
  if (!el || el.disabled || (el.dataset.action === 'close-palette' && event.target !== el)) return
  act(el.dataset.action,el.dataset.id,el)
})
document.addEventListener('input',event => {
  const input = event.target
  if (s.tab === 'settings' && input.closest('[data-model]') && !['checkbox','select-one'].includes(input.type)) settingsInput(input)
  if (input.dataset.field === 'guidance') s.guidanceDrafts.set(input.dataset.key,input.value)
  if (input.dataset.field === 'summaryText') { s.memory.summaryEdit.text = input.value; schedule() }
  if (input.dataset.field === 'memoryQuery') {
    clearTimeout(searchTimer)
    s.memory.query = input.value
    s.memory.search = null
    s.memory.searchTicket = null
    if (!event.isComposing) searchTimer = setTimeout(() => act('m-search'),220)
    schedule()
  }
  if (input.dataset.field === 'query') {
    Object.assign(s.palette,{ query:input.value,index:0 })
    schedule()
  } else if (input.dataset.field === 'outbound') {
    const id = input.dataset.id
    const version = s.outboundEdits.get(id)?.version ?? Number(input.closest('[data-letter]').dataset.version)
    s.outboundEdits.set(id,{version,text:input.value})
    syncOutboundTextareas(document,input)
    schedule()
  }
})
document.addEventListener('change',event => {
  const el = event.target
  if (el.dataset.field === 'memoryProject') { selectProject(el.value,true); schedule(); return }
  if (s.tab === 'settings' && el.closest('[data-model]')) {
    if (['checkbox','select-one'].includes(el.type)) settingsInput(el)
    schedule()
    return
  }
  if (!drawer()?.kind.startsWith('dispatch-')) return
  if (event.target.dataset.field === 'project') {
    drawer().project = event.target.value
    if (drawer().kind === 'dispatch-task' && !drawer().item.workspace_id && drawer().reusable?.project !== drawer().project) drawer().worktree = true
  }
  if (event.target.dataset.field === 'worktree') drawer().worktree = event.target.checked
  schedule()
})
document.addEventListener('keydown',event => {
  if (event.isComposing) return
  const key = event.key, mod = event.metaKey || event.ctrlKey
  if (key === 'Enter' && event.target.dataset?.field === 'memoryQuery') {
    event.preventDefault()
    act('m-search')
  } else if (mod && key.toLowerCase() === 'k') {
    event.preventDefault()
    act(s.palette ? 'close-palette' : 'palette')
  } else if (key === 'Escape') {
    event.preventDefault()
    if (s.palette) act('close-palette')
    else if (drawer()?.menu) act('menu')
    else if (drawer()) act('back')
  } else if (s.palette && ['ArrowDown','ArrowUp','Enter'].includes(key)) {
    event.preventDefault()
    const count = paletteItems(s.palette.query).length
    if (!count) return
    if (key === 'Enter') act('choose',String(s.palette.index))
    else {
      s.palette.index = (s.palette.index + (key === 'ArrowDown' ? 1 : -1) + count) % count
      schedule()
      queueMicrotask(() => $('.pal-l .on')?.scrollIntoView({block:'nearest'}))
    }
  } else if (drawer() && mod && key === 'Enter') {
    const el = $('#overlay [data-action="guide"]') || $('#overlay [data-action="investigate"]')
    if (el) { event.preventDefault(); el.click() }
  } else if (!mod && !s.palette && !drawer() && !event.target.closest('input,textarea,select,[contenteditable="true"]')) {
    const rows = [...$('#view').querySelectorAll('[data-row]')]
    const row = event.target.closest('[data-row]')
    if (key === 'Enter' && row === event.target) { event.preventDefault(); row.click() }
    else if (rows.length && ['j','k','J','K'].includes(key)) {
      event.preventDefault()
      const i = rows.indexOf(row), step = key.toLowerCase() === 'j' ? 1 : -1
      rows[Math.max(0,Math.min(rows.length-1,i < 0 ? (step > 0 ? 0 : rows.length-1) : i+step))].focus()
    }
  }
})

function previewTheme(scheme) {
  document.documentElement.classList.toggle('dark',scheme === 'dark')
  document.documentElement.classList.toggle('light',scheme === 'light')
}
if (standalone) previewTheme(matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light')
else {
  const theme = window.orca.on('theme',({colorScheme}) => { document.documentElement.dataset.scheme = colorScheme; schedule() })
  const unsubscribe = subscribe(changed)
  window.addEventListener('pagehide',() => { unsubscribe(); theme.dispose(); clearTimeout(eventTimer) },{once:true})
  void reload()
}
render()
