import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, extname, resolve, relative, sep } from 'node:path'
import { beforeEach, test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createDefaultFeishuConfig } from './feishu/config'
import { createDefaultProviderConfig } from './providers/client'

const root = process.cwd()
const panel = resolve(root, 'panel')
const frame = (file: string) => import(pathToFileURL(resolve(panel, file)).href)
const source = (path: string) => readFileSync(path, 'utf8')
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(dir, entry.name)
    return entry.isDirectory() ? files(path) : [path]
  })
}

test('HTML Frame 只加载本地模块和样式，禁止内联脚本、事件属性及外部资源', () => {
  const html = source(resolve(panel, 'index.html'))
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1]
  assert.equal(csp, "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'")
  assert.doesNotMatch(html, /unsafe-eval|<script\b(?![^>]*\bsrc=)/i)
  function checkAsset(file: string, spec: string) {
    assert.match(spec, /^\.\.?\//)
    const asset = resolve(dirname(file), spec)
    assert.ok(asset.startsWith(panel + sep) && existsSync(asset), `${file} → ${spec}`)
  }
  for (const file of files(panel).filter(p => ['.html','.css','.js'].includes(extname(p)))) {
    const body = source(file)
    assert.doesNotMatch(body, /<style\b|[\s"'`]style\s*=|<script\b(?![^>]*\bsrc=)/i, file)
    assert.doesNotMatch(body, /https?:\/\/|(?:src|href)\s*=\s*["']\/\/|url\(\s*['"]?\/\//i, file)
    assert.doesNotMatch(body, /[\s"'`]on[a-z][\w:-]*\s*=/i, file)
    if (file.endsWith('.js')) {
      for (const m of body.matchAll(/\b(?:import|export)\s+(?:[^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/g)) checkAsset(file,m[1])
      assert.doesNotMatch(body, /\bimport\s*\(/)
    } else if (file.endsWith('.html')) {
      for (const m of body.matchAll(/\b(?:src|href)=["']([^'"]+)["']/g)) checkAsset(file,m[1])
    }
  }
})

test('每个 Frame RPC 调用都使用 PluginRequests 声明的字面方法名', () => {
  const contract = source(resolve(root,'src/protocol.ts')).split('interface PluginRequests {')[1].split('interface PluginPanelEvents')[0]
  const names = new Set([...contract.matchAll(/^\s*'corvus\.([\w.]+)'\s*:/gm)].map(m => m[1]))
  const called = new Set<string>()
  for (const file of files(panel).filter(f => f.endsWith('.js') && f !== resolve(panel,'rpc.js'))) {
    const body = source(file)
    assert.doesNotMatch(body, /\.request\s*\(/, relative(root,file))
    for (const call of body.matchAll(/\brpc\s*\(\s*(?:['"]([\w.]+)['"]\s*[,)]|)/g)) {
      assert.ok(call[1] && names.has(call[1]), `${relative(root,file)} · ${call[0]}`)
      called.add(call[1])
    }
  }
  for (const name of ['search','context','candidates.list','candidates.text','candidates.source','candidates.accept','candidates.dismiss',
    'summary.get','summary.set','memories.list','memories.create','memories.pin','memories.promote','memories.status',
    'entities.list','entities.get','entities.upsert','entities.delete','entities.syncDoc','dreaming.status','dreaming.run','dreaming.resolveDraft',
    'feishu.get','feishu.saveConfig','feishu.test','feishu.listChats','feishu.pollNow','feishu.remotePair','feishu.remoteVerifyTotp','feishu.remoteUnpair',
    'guardrails.hook','guardrails.rollover','providers.get','providers.test','providers.save','digest.get','digest.refresh','digest.saveConfig',
    'index.sync','index.toggleBackfill','index.rebuild','sessions.unassigned','sessions.assign']) assert.ok(called.has(name),name)
})

beforeEach(async () => {
  const { resetAccount, state, setRenderer } = await frame('state.js')
  resetAccount()
  state.tab = 'now'
  setRenderer(() => {})
})

const payloads = ['<img src=x onerror=alert(1)>','"><script>evil()</script>','javascript:alert(1)']
const triageRow = (text: string) => ({id:'row',title:'有直接发给你的消息',summary:text,preview:text,status:'open',priority:'needs_you',chat_name:text})
function safe(html: string) {
  assert.doesNotMatch(html, /<img\b|<script\b|\bonerror\s*=|(?:src|href)\s*=\s*["']\s*javascript:/i)
}
test('格式化器、四个页签、搜索高亮和原文抽屉均转义不可信数据', async () => {
  const [{state:s},fmt,now,front,mem,settings,drawers] = await Promise.all(
    ['state.js','format.js','views/now.js','views/frontier.js','views/memory.js','views/settings.js','views/drawers.js'].map(frame))
  for (const text of payloads) {
    const t = triageRow(text)
    const config = {...createDefaultFeishuConfig(),mode:'app-ws',app_id:text,whitelist_chats:[{chat_id:text,name:text}]}
    s.projects = [{slug:text,name:text}]
    s.feishu = {triage:[t],outbound:[],config}
    s.runs = [{id:'run',title:text,target_label:text,phase:'working',kind:'task'}]
    s.memory.project = text
    s.memory.summary = {project_slug:text,summary_md:text}
    s.memory.candidates = {items:[{id:text,text,quote:text}],pending_count:1}
    s.memory.entities = {items:[{name:text,slug:text,kind:'docs'}]}
    s.stack = [{kind:'context',id:text,data:{layer:'l0',entries:[{text,role:text}]}}]
    for (const html of [fmt.escapeHtml(text),fmt.displayTriageTitle(t),fmt.formatFilmChips(text),now.renderNow(),
      front.renderFrontier(),mem.renderMemory(),settings.renderSettings(),drawers.renderDrawers()]) {
      safe(html)
      assert.ok(html.includes(fmt.escapeHtml(text)), '夹具必须实际出现在输出中')
    }
    s.memory.query = 'img'
    s.memory.search = {hits:[{ref:text,preview:text}]}
    safe(mem.renderMemory())
    if (text.includes('img')) assert.match(mem.renderMemory(), /&lt;<mark>img<\/mark>/)
    s.memory.query = ''
  }
})

test('预览标题、重复摘要、长编号 / LogID 胶片和可见行中的 UUID', async () => {
  const [{state:s},fmt,{renderNow}] = await Promise.all(['state.js','format.js','views/now.js'].map(frame))
  for (const title of ['有直接发给你的消息','讨论中有待确认的问题']) {
    const t = {...triageRow('部署时间已确认'),title,preview:'张三：部署时间已确认',sender_names:['张三']}
    assert.equal(fmt.displayTriageTitle(t),'部署时间已确认')
    assert.equal(fmt.displayTriageExcerpt(t),'')
  }
  const uuid = '12345678-abcd-4abc-8765-123456789abc'
  const visible = (html: string) => html.replace(/<[^>]+>/g,'')
  const text = 'REQ1000000000000004321 20260101000000000000000000000001A ' + uuid
  const chips = fmt.formatFilmChips(text)
  assert.match(visible(chips),/REQ…4321 LogID…000001A ID…789abc/)
  assert.match(chips,/data-action="copy"/)
  s.feishu = {triage:[triageRow(text)],outbound:[]}
  assert.doesNotMatch(visible(renderNow()),new RegExp(uuid))
})

type Request = (name: string, input?: any) => unknown
function bridge(request: Request) {
  const listeners = new Map<string,(payload: unknown) => void>()
  const plugin = {request,on:(name: string, cb: (payload: unknown) => void) => {
    listeners.set(name,cb)
    return {dispose:() => listeners.delete(name)}
  }}
  Object.assign(globalThis, {window:{orca:{plugin}}})
  return listeners
}
const idle = async () => { await new Promise<void>(resolve => setImmediate(resolve)) }
const noop = async () => {}
function button(fields: Record<string,unknown> = {}) {
  const root = {querySelector:(selector: string) => fields[selector.match(/"([^"]+)"/)?.[1] ?? ''] ?? null}
  return {closest:() => root}
}

test('桥接层移除深层 undefined，保留 null、false 和 0', async () => {
  const {rpc} = await frame('rpc.js')
  let captured
  bridge((...args) => { captured = args })
  await rpc('search',{a:undefined,nested:{keep:null,skip:undefined},items:[undefined,{zero:0,skip:undefined},false]})
  assert.deepEqual(captured,['corvus.search',{nested:{keep:null},items:[{zero:0},false]}])
  await rpc('bootstrap')
  assert.deepEqual(captured,['corvus.bootstrap'])
  await rpc('index.sync',undefined,{timeoutMs:120000})
  assert.deepEqual(captured,['corvus.index.sync',null,{timeoutMs:120000}])
})

test('编辑摘要沿用打开时的 hash，过期写入保留草稿', async () => {
  const [{state:s},{memoryAction}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  Object.assign(s.memory,{project:'alpha',summary:{summary_md:'旧摘要',content_hash:'v1'}})
  await memoryAction('m-edit-summary','',button(),noop)
  s.memory.summaryEdit.text = '🪶新摘要'
  s.memory.summary = {summary_md:'另一面板更新',content_hash:'v2'}
  bridge((method,input) => {
    assert.equal(method,'corvus.summary.set')
    assert.deepEqual(input,{project_slug:'alpha',summary_md:'🪶新摘要',expected_hash:'v1'})
    throw new Error('conflict')
  })
  await assert.rejects(memoryAction('m-save-summary','',button(),noop), /conflict/)
  assert.equal(s.memory.summaryEdit.text,'🪶新摘要')
})

test('搜索续扫携带原查询和游标，晚到的旧搜索不会覆盖新项目结果', async () => {
  const [{state:s},{searchMemory}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  const calls: unknown[] = []
  let release!: (value: unknown) => void
  bridge((method,input) => {
    assert.equal(method,'corvus.search')
    calls.push(input)
    if (input.query === '旧') return new Promise(r => { release = r })
    return {hits:[{ref:input.cursor ?? 'first'}],next_cursor:input.cursor ? undefined : 'next'}
  })
  Object.assign(s.memory,{query:'旧',scope:'l0',project:'p'})
  const old = searchMemory()
  s.memory.query = '新'
  await searchMemory()
  await searchMemory(true)
  release({hits:[{ref:'stale'}]})
  await old
  assert.deepEqual(calls[2],{query:'新',scope:'l0',project_slug:'p',cursor:'next',offset:0,limit:20})
  assert.deepEqual(s.memory.search.hits,[{ref:'first'},{ref:'next'}])
})

test('编辑外发后按新版本审批，拒绝过期表单', async () => {
  const [{state:s},{outboundAction}] = await Promise.all(['state.js','views/now.js'].map(frame))
  const item = {id:'letter',version:3,status:'pending'}
  s.feishu = {outbound:[item]}
  s.outboundEdits.set(item.id,{version:3,text:'更新后的正文'})
  const calls: unknown[] = []
  bridge((method,input) => {
    calls.push([method,input])
    return {item:{...item,version:4,status:method.endsWith('editOutbound') ? 'pending' : 'sent'}}
  })
  await outboundAction('approve',item.id,{dataset:{version:'3'},querySelector:() => ({value:'更新后的正文'})})
  assert.deepEqual(calls,[
    ['corvus.feishu.editOutbound',{outbound_id:'letter',expected_version:3,content:'更新后的正文'}],
    ['corvus.feishu.resolveOutbound',{outbound_id:'letter',expected_version:4,action:'approve'}]
  ])
  await assert.rejects(outboundAction('approve',item.id,{dataset:{version:'3'},querySelector:() => ({value:'更新后的正文'})}),/新版/)
  assert.equal(calls.length,2)
})

test('配对密钥只在待核验界面出现，核验成功清除，解除配对提交显示的绑定版本', async () => {
  const [{state:s},{settingsAction,renderSettings}] = await Promise.all(['state.js','views/settings.js'].map(frame))
  const binding = {owner_identity:'self',binding_id:'binding-42',self_chat_id:'private-self-chat-1234',totp_verified:false}
  s.feishu = {health:{identity_open_id:'self'},config:{...createDefaultFeishuConfig(),mode:'lark-cli'}}
  const calls: unknown[] = []
  bridge((method,input) => {
    calls.push([method,input])
    if (method.endsWith('remotePair')) return {binding,secret_base32:'ONETIME42',otpauth_uri:'otpauth:example'}
    if (method.endsWith('remoteVerifyTotp')) return {binding:{...binding,totp_verified:true},verified:true}
    return {unpaired:true}
  })
  const el = button({totp:{value:'123456'}})
  await settingsAction('cfg-pair','',el,noop)
  assert.deepEqual(calls[0],['corvus.feishu.remotePair',{expected_binding_id:null}])
  await assert.rejects(settingsAction('cfg-pair','',el,noop),/配对状态已变更/)
  assert.match(renderSettings(),/ONETIME42/)
  assert.doesNotMatch(renderSettings(),/private-self-chat/)
  await settingsAction('cfg-verify','',el,noop)
  assert.equal(s.remotePairing,null)
  assert.doesNotMatch(renderSettings(),/ONETIME42|otpauth:example/)
  assert.match(renderSettings(),/已配对 · TOTP 已核验/)
  await settingsAction('cfg-unpair',binding.binding_id,el,noop)
  assert.deepEqual(calls.slice(1),[
    ['corvus.feishu.remoteVerifyTotp',{code:'123456'}],
    ['corvus.feishu.remoteUnpair',{expected_binding_id:'binding-42'}]
  ])
})

// 保留真实 app 入口、事件委托和刷新循环，只替换宿主挂载点与测试输入节点。
async function mountFrame(t: TestContext) {
  const handlers = new Map<string,(event: any) => void>()
  const fields = new Map<string,any>()
  const textareas: Array<{value:string; defaultValue:string; dataset:{outboundContent:string}}> = []
  const select = (selector: string) => fields.get(selector) ?? null
  const mount = {contains:() => false,childNodes:[],replaceChildren:() => {},querySelectorAll:() => [],querySelector:select}
  const view = {...mount,querySelectorAll:() => textareas.slice(0,1)}
  const overlay = {...mount,querySelectorAll:() => textareas.slice(1)}
  const document = {activeElement:null as unknown,querySelector:(sel: string) => sel === '#view' ? view : sel === '#overlay' ? overlay : fields.has(sel) ? fields.get(sel) : sel.startsWith('#') && !sel.includes(' ') ? mount : null,
    querySelectorAll:() => textareas,createElement:() => ({content:{childNodes:[]},remove:() => {}}),
    addEventListener:(event: string, handler: (event: unknown) => void) => handlers.set(event,handler)}
  const win = globalThis.window as unknown as {orca:object;addEventListener:unknown}
  Object.assign(win.orca,{on:() => ({dispose:() => {}})})
  win.addEventListener = () => {}
  Object.assign(globalThis,{document})
  t.after(() => { Reflect.deleteProperty(globalThis,'document'); Reflect.deleteProperty(globalThis,'window') })
  await import(pathToFileURL(resolve(panel,'app.js')).href + '?' + encodeURIComponent(t.name))
  await idle()
  const click = async (action:string,id = '',closest: (selector:string) => unknown = () => null) => {
    const el = {dataset:{action,id},closest}
    handlers.get('click')!({target:{closest:() => el}})
    await idle()
  }
  return {handlers,fields,textareas,document,click}
}

function frameResponse(name:string) {
  switch (name) {
    case 'corvus.bootstrap': return {status:{},projects:[]}
    case 'corvus.feishu.get': return {config:createDefaultFeishuConfig(),triage:[],outbound:[]}
    case 'corvus.digest.get': return {snapshot:{},config:{}}
    case 'corvus.cli.pending': return []
    default: return {items:[]}
  }
}

test('真实 app.js 飞书换号订阅同步清除账号数据，丢弃上一账号尚未返回的请求', async t => {
  const [{state:s},{rpc,StaleAccount}] = await Promise.all(['state.js','rpc.js'].map(frame))
  let release!: (v: unknown) => void
  const listeners = bridge((method) => {
    if (method === 'corvus.feishu.remotePair') return new Promise(r => { release = r })
    return frameResponse(method)
  })
  const {handlers} = await mountFrame(t)
  listeners.get('corvus.status')!({active_project:'alpha'})
  assert.equal(s.memory.project,'alpha')
  handlers.get('change')!({target:{dataset:{field:'memoryProject'},value:''}})
  listeners.get('corvus.status')!({active_project:'beta'})
  assert.equal(s.memory.project,'')
  s.stack = [{kind:'triage',id:'previous',data:{inputs:['private']}}]
  s.guidanceDrafts.set('previous','private')
  s.outboundEdits.set('previous',{text:'private',version:1})
  s.remotePairing = {otpauth_uri:'previous-uri',secret_base32:'previous-secret'}
  const pending = rpc('feishu.remotePair')
  assert.ok(listeners.has('corvus.feishu.accountChanged'))
  listeners.get('corvus.feishu.accountChanged')!({})
  assert.deepEqual(s.stack,[])
  assert.equal(s.guidanceDrafts.size,0)
  assert.equal(s.outboundEdits.size,0)
  assert.equal(s.remotePairing,null)
  release({secret_base32:'old'})
  await assert.rejects(pending, StaleAccount)
  await idle()
})

test('候选全文按页读取，个人原则和编辑后的正文随人工拍板提交', async () => {
  const [{state:s},{memoryAction,renderMemory}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  s.memory.candidates = {items:[{id:'c',project_slug:'alpha',text:'节选',text_truncated:true,quote_verified:true}]}
  const requests: unknown[] = []
  bridge((name,input) => {
    requests.push([name,input])
    if (name.endsWith('.text')) return {text:input.page ? '第二段' : '第一段',has_more:input.page === 0}
    if (name.endsWith('.source')) return '原文证据'
    return {}
  })
  await memoryAction('m-edit-candidate','c',button(),noop)
  assert.match(renderMemory(),/第一段第二段/)
  s.tab = 'memory'
  await memoryAction('m-source','c',button(),noop)
  assert.equal(s.stack.at(-1).source,'原文证据')
  await memoryAction('m-accept','c',button({candidateText:{value:'人工改写'},candidateProject:{value:'personal'},personalPrinciple:{checked:true}}),noop)
  assert.deepEqual(requests,[
    ['corvus.candidates.text',{id:'c',project_slug:'alpha',page:0}],
    ['corvus.candidates.text',{id:'c',project_slug:'alpha',page:1}],
    ['corvus.candidates.source',{id:'c'}],
    ['corvus.candidates.accept',{id:'c',text:'人工改写',project_slug:'personal',personal_principle:true}]
  ])
})

test('实体从全文编辑，过期版本拒绝保存时保留编辑器', async () => {
  const [{state:s},{memoryAction}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  const entity = {kind:'docs',slug:'memo',name:'资料',summary:'完整摘要',project_slugs:['alpha'],updated_at:'2026-12-01'}
  bridge((method,input) => {
    if (method === 'corvus.entities.get') return {entity}
    assert.equal(method,'corvus.entities.upsert')
    assert.deepEqual(input,{kind:'docs',slug:'memo',name:'新资料',external_ref:'ref',project_slugs:['alpha','b'],summary:'新摘要',expected_updated_at:entity.updated_at})
    throw new Error('实体已更新')
  })
  await memoryAction('m-edit-entity',JSON.stringify(['docs','memo']),button(),noop)
  assert.equal(s.memory.entityEdit.summary,'完整摘要')
  const form = button({entityName:{value:'新资料'},entityProjects:{value:'alpha, b'},entitySummary:{value:'新摘要'},entityRef:{value:'ref'}})
  await assert.rejects(memoryAction('m-save-entity','',form,noop),/实体已更新/)
  assert.equal(s.memory.entityEdit.updated_at,entity.updated_at)
})

test('逐页审阅 Dreaming，超过正文预算的条目保留位置并禁止盲批', async () => {
  const [{state:s},{readMemory,renderMemory}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  const meta = {draft_id:'large',status:'pending',project_slug:'alpha',adds:0,supersedes:0,archives:1}
  const draft = {...meta,draft_id:'d',previous_summary_md:'旧版',plan:{summary_update:'新版',adds:[],supersedes:[],archives:[]},
    blocked_ops:[{op_type:'archive',reason:'已置顶'}],circuit_breaker:{total_active:10,proposed_eliminations:4,elimination_ratio:0.4}}
  bridge((name,input) => {
    assert.equal(name,'corvus.dreaming.status')
    assert.equal(input.drafts_limit,1)
    return {draft_metadata:[input.drafts_offset === 0 ? meta : draft],drafts:input.drafts_offset === 0 ? [] : [draft],pending_count:2}
  })
  s.memory.dream = await readMemory('dream',false)
  assert.doesNotMatch(renderMemory(),/data-action="m-approve-dream"/)
  s.memory.dream = await readMemory('dream',true)
  const html = renderMemory()
  for (const value of ['旧版','新版','已置顶','40%','data-action="m-approve-dream" data-id="d"']) assert.ok(html.includes(value))
  assert.equal(s.memory.dream.items.length,2)
})

test('飞书保存保留服务端绑定及未编辑字段，Auto-L2 未确认风险时不提交', async () => {
  const [{state:s},{settingsInput,settingsAction}] = await Promise.all(['state.js','views/settings.js'].map(frame))
  const config = {...createDefaultFeishuConfig(),mode:'lark-cli',remote_report_self_dm:true,remote_control_enabled:true,whitelist_chats:[{chat_id:'oc_1',name:'群聊',role:'work',project_slug:null}]}
  s.feishu = {config}
  const change = (model: string, name: string, value: string, id = '') => settingsInput({
    dataset:{field:name},type:'select-one',value,closest:() => ({dataset:{model,id}})
  })
  change('chat','role','feed','oc_1')
  change('chat','project_slug','alpha','oc_1')
  change('feishu','auto_level','auto-l2')
  const binding = {binding_id:'new-binding',owner_identity:'owner'}
  s.feishu.config = {...config,remote_binding:binding,remote_report_self_dm:false,remote_control_enabled:false}
  const el = {closest:() => ({querySelector:() => null,querySelectorAll:() => []})}
  const calls: unknown[] = []
  bridge((name,input) => { calls.push([name,input]); return {config:input.config,health:{}} })
  await assert.rejects(settingsAction('cfg-feishu-save','',el,noop),/确认/)
  assert.equal(calls.length,0)
  settingsInput({dataset:{field:'auto_l2_acknowledged'},type:'checkbox',checked:true,closest:() => ({dataset:{model:'feishu'}})})
  await settingsAction('cfg-feishu-save','',el,noop)
  assert.deepEqual(calls,[['corvus.feishu.saveConfig',{config:{...config,auto_level:'auto-l2',auto_l2_acknowledged:true,
    remote_binding:binding,remote_report_self_dm:false,remote_control_enabled:false,whitelist_chats:[{chat_id:'oc_1',name:'群聊',role:'feed',project_slug:'alpha'}]},
    changed_keys:['whitelist_chats','auto_level','auto_l2_acknowledged']}]])
})

test('模型测试使用编辑中的端点与密钥，保存后清空密钥输入', async () => {
  const [{state:s},{settingsInput,settingsAction,renderSettings}] = await Promise.all(['state.js','views/settings.js'].map(frame))
  const config = createDefaultProviderConfig()
  config.mode = 'byok'
  const profile = config.profiles[0]
  s.settings.providers = {config,usage:{total_tokens:123}}
  const scope = {dataset:{model:'profile',id:profile.id}}
  const password = {value:'test-key-only',closest:() => scope}
  const root = {querySelector:(selector: string) => selector.includes('apiKey') ? password : null,
    querySelectorAll:(selector: string) => selector === '[data-field="apiKey"]' ? [password] : []}
  const el = {closest:() => root}
  settingsInput({dataset:{field:'base_url'},type:'text',value:'local-endpoint',closest:() => scope})
  const calls: Array<[string,any]> = []
  bridge((name,input) => { calls.push([name,input]); return {ok:true,latency_ms:2,config:input.config} })
  assert.doesNotMatch(renderSettings(),/test-key-only/)
  await settingsAction('cfg-test-profile',profile.id,el,noop)
  assert.deepEqual(calls[0],['corvus.providers.test',{profile_id:profile.id,override_api_key:'test-key-only',override_model:profile.model,override_base_url:'local-endpoint'}])
  await settingsAction('cfg-provider-save','',el,noop)
  assert.deepEqual(calls[1][1].api_keys,{[profile.id]:'test-key-only'})
  assert.equal(calls[1][1].config.profiles[0].base_url,'local-endpoint')
  assert.equal(password.value,'')
})

test('同一外发在主列表与抽屉交替编辑，主列表只批准点击时看到的正文', async t => {
  const [{state:s,renderInto},{outboundAction,letter},{renderDrawers}] =
    await Promise.all(['state.js','views/now.js','views/drawers.js'].map(frame))
  let row = {id:'letter',version:2,status:'pending',content:'原稿'}
  const writes: unknown[] = []
  bridge((name,input) => {
    if (name === 'corvus.feishu.get') return {config:createDefaultFeishuConfig(),triage:[triageRow('原文')],outbound:[row]}
    if (name === 'corvus.frontier.get') return {inputs:[],reports:[],outbound:[row]}
    if (name === 'corvus.feishu.editOutbound') {
      writes.push(input)
      row = {...row,version:3,content:input.content}
      return {item:row}
    }
    if (name === 'corvus.feishu.resolveOutbound') {
      writes.push(input)
      return {item:row = {...row,status:'sent'}}
    }
    return frameResponse(name)
  })
  const ui = await mountFrame(t)
  assert.match(letter(row),/textarea[^>]*data-outbound-content="letter"/)
  const card = {dataset:{version:'2'},querySelector:() => main}
  const editor = () => ({dataset:{id:'letter',field:'outbound',outboundContent:'letter'},value:'原稿',defaultValue:'原稿',closest:() => card})
  const main = editor(), detail = editor()
  ui.textareas.push(main)
  const type = (node: typeof main,value:string) => {
    ui.document.activeElement = node
    node.value = value
    ui.handlers.get('input')!({target:node})
  }
  type(main,'A')
  await ui.click('triage','row')
  assert.match(renderDrawers(),/textarea[^>]*data-outbound-content="letter"[^>]*>A<\/textarea>/)
  ui.textareas.push(detail)
  renderInto(ui.document.querySelector('#overlay'),renderDrawers())
  assert.equal(detail.value,'A')
  type(detail,'B')
  assert.equal(main.value,'B')
  // 已编辑的 textarea 修改 defaultValue 不会修改 value，复用节点时也要同步。
  const view = ui.document.querySelector('#view')
  renderInto(view,letter(row))
  main.value = 'A'
  await assert.rejects(outboundAction('approve','letter',card),/所见正文/)
  assert.deepEqual(writes,[])
  renderInto(view,letter(row))
  assert.equal(main.value,'B')
  ui.textareas.pop()
  await ui.click('back')
  assert.equal(main.value,'B')
  await ui.click('approve','letter',() => card)
  assert.deepEqual(writes,[{outbound_id:'letter',expected_version:2,content:'B'},
    {outbound_id:'letter',expected_version:3,action:'approve'}])
  assert.equal(s.feishu.outbound[0].content,'B')
})

test('指导绑定打开时的任务轮次，迟到的成功响应不清除新草稿或关闭编辑器', async t => {
  const [{state:s},{renderDrawers,loadDrawer}] = await Promise.all(['state.js','views/drawers.js'].map(frame))
  const submitted: unknown[] = []
  let resolveGuide!: () => void
  let attempt = 'first'
  bridge((name,input) => {
    if (name === 'corvus.tasks.get') return {id:'task',status:'in_progress',current_attempt_id:attempt}
    if (name === 'corvus.supervision.guide') {
      submitted.push(input)
      return new Promise<void>(r => { resolveGuide = r })
    }
    return frameResponse(name)
  })
  const ui = await mountFrame(t)
  s.runs = [{kind:'task',id:'task',attempt_id:attempt,phase:'working'}]
  // 点击第一轮运行行时，Worker 已推进到第二轮。
  attempt = 'second'
  await ui.click('task','task',() => ({dataset:{attemptId:'first'}}))
  assert.match(renderDrawers(),/data-attempt-id="first"/)
  await loadDrawer(s.stack.at(-1))
  assert.match(renderDrawers(),/data-attempt-id="first"/)
  await ui.click('back')
  await ui.click('guide-box','task',() => ({dataset:{runKind:'task',attemptId:'second'}}))
  assert.match(renderDrawers(),/data-attempt-id="second"/)
  const key = JSON.stringify(['task','second'])
  const input = {dataset:{key,field:'guidance',attemptId:'second'},value:'原指导',readOnly:false}
  ui.fields.set('[data-field="guidance"]',input)
  ui.handlers.get('input')!({target:input})
  await ui.click('guide','task')
  assert.deepEqual(submitted,[{id:'task',text:'原指导',expected_attempt_id:'second'}])
  assert.equal(input.readOnly,true)
  assert.match(renderDrawers(),/rows="1" readonly/)
  input.value = '后写的另一条指导'
  ui.handlers.get('input')!({target:input})
  resolveGuide()
  await idle()
  assert.equal(input.readOnly,false)
  assert.equal(s.guidanceDrafts.get(key),input.value)
  assert.equal(s.stack.at(-1).kind,'guide-box')
  await ui.click('guide','task')
  resolveGuide()
  await idle()
  assert.equal(s.guidanceDrafts.has(key),false)
  assert.equal(s.stack.length,0)
})

test('任务验收的节选须加载同项目全部分页，读完后才可勾选', async t => {
  const {renderDrawers} = await frame('views/drawers.js')
  const pages: unknown[] = []
  bridge((name,input) => {
    if (name === 'corvus.tasks.get') return {id:'task',status:'in_review',project_slug:'alpha',current_attempt_id:'attempt'}
    if (name === 'corvus.candidates.list') return {items:[
      {id:'candidate',project_slug:'alpha',text:'片段',text_truncated:true},
      {id:'foreign',project_slug:'other',text:'其他项目的候选'}]}
    if (name === 'corvus.candidates.text') {
      pages.push(input)
      return {text:input.page === 0 ? '第一页' : '<完整证据>',has_more:input.page === 0}
    }
    return frameResponse(name)
  })
  const ui = await mountFrame(t)
  await ui.click('task','task')
  const preview = renderDrawers()
  assert.match(preview,/type="checkbox" disabled/)
  assert.match(preview,/节选/)
  assert.match(preview,/data-action="review-full"[^>]*>查看全文/)
  assert.doesNotMatch(preview,/其他项目的候选/)
  await ui.click('review-full','candidate')
  assert.deepEqual(pages,[0,1].map(page => ({id:'candidate',project_slug:'alpha',page})))
  assert.match(renderDrawers(),/第一页&lt;完整证据&gt;/)
  assert.doesNotMatch(renderDrawers(),/type="checkbox" disabled|查看全文/)
})

test('历史预研保留可读行，恢复与接管只属于当前运行', async () => {
  const [{state:s},{renderFrontier}] = await Promise.all(['state.js','views/frontier.js'].map(frame))
  const base = {kind:'frontier',triage_id:'thread',session_id:'session',phase:'ended'}
  s.runs = [{...base,id:'old',title:'历史记录',is_latest:false},{...base,id:'new',title:'当前记录',is_latest:true}]
  const rows = renderFrontier().match(/<article\b[\s\S]*?<\/article>/g)!
  assert.equal(rows.length,2)
  assert.match(rows[0],/历史记录/)
  assert.doesNotMatch(rows[0],/恢复会话|桌面接管|追研/)
  assert.match(rows[1],/恢复会话/)
  assert.match(rows[1],/桌面接管/)
})

test('更多信笺加载历史回执与失败原因，待签发信笺保持独立', async t => {
  const {renderNow} = await frame('views/now.js')
  const rows = Array.from({length:20},(_,i) => ({id:String(i),status:'pending',content:'待发送'}))
  const history = [{id:'s',status:'sent',sent_message_id:'receipt-12'},{id:'r',status:'rejected',reason:'人工取消'},
    {id:'f',status:'failed',error:'服务不可用'}]
  bridge((name,input) => name === 'corvus.feishu.get' ? {
    config:createDefaultFeishuConfig(),triage:[],outbound:input.outbound_offset === 20 ? history : rows,
    outbound_total:23,triage_total:0
  } : frameResponse(name))
  const ui = await mountFrame(t)
  assert.match(renderNow(),/更多信笺/)
  const details = {open:false}
  ui.fields.set('#view [data-key="outbound-history"]', details)
  await ui.click('more-outbound')
  assert.equal(details.open,true)
  const html = renderNow()
  const [pending,processed] = html.split('<details data-key="outbound-history">')
  assert.match(pending,/签发发送/)
  for (const label of ['已处理信笺 · 3','已发送','receipt-12','人工取消','已驳回','发送失败','服务不可用']) assert.ok(processed.includes(label),label)
  assert.doesNotMatch(processed,/签发发送|更多信笺/)
})

test('取代活跃记忆时展示原文并锁定原项目和 supersedes_id', async () => {
  const [{state:s},{renderMemory,memoryAction}] = await Promise.all(['state.js','views/memory.js'].map(frame))
  s.memory.ledger = {items:[{id:'old',text:'上一版决策',project:'project-A',status:'active',kind:'decision'},
    {id:'archived',text:'归档版',status:'archived'}]}
  assert.match(renderMemory(),/data-action="m-replace" data-id="old"/)
  assert.doesNotMatch(renderMemory(),/data-action="m-replace" data-id="archived"/)
  await memoryAction('m-replace','old',button(),noop)
  assert.match(renderMemory(),/取代 project-A 的记忆<\/div><blockquote>上一版决策/)
  let sent
  bridge((name,input) => { assert.equal(name,'corvus.memories.create'); sent = input })
  await memoryAction('m-create','',button({text:{value:'新版'},kind:{value:'decision'},reason:{value:''},pinned:{checked:false}}),noop)
  assert.deepEqual(sent,{project_slug:'project-A',supersedes_id:'old',kind:'decision',text:'新版',pinned:false})
  assert.equal(s.memory.composer,false)
})

test('新建和编辑任务传递周期、优先级、截止日期，支持保留精确时间或清空日期', async t => {
  const {renderDrawers} = await frame('views/drawers.js')
  const calls: Array<[string,any]> = []
  const task = {id:'task',title:'计划',status:'todo',priority:'low',horizon:'long_term',due_at:'2026-12-16T14:15:00Z'}
  bridge((name,input) => {
    if (['corvus.tasks.create','corvus.tasks.update'].includes(name)) { calls.push([name,input]); return task }
    if (name === 'corvus.tasks.get') return task
    return frameResponse(name)
  })
  const ui = await mountFrame(t)
  await ui.click('create')
  for (const name of ['horizon','priority','due_at']) assert.ok(renderDrawers().includes('data-field="'+name+'"'))
  const values = {title:'计划',description:'说明',project:'alpha',horizon:'long_term',priority:'low',due_at:'2026-12-16'}
  for (const [key,value] of Object.entries(values)) ui.fields.set('[data-field="'+key+'"]',{value})
  await ui.click('create-task')
  const edit = renderDrawers()
  assert.match(edit,/<option value="low" selected/)
  assert.match(edit,/<option value="long_term" selected/)
  assert.match(edit,/data-field="due_at" value="2026-12-16"/)
  await ui.click('edit-task','task')
  ui.fields.get('[data-field="due_at"]').value = ''
  ui.fields.get('[data-field="priority"]').value = 'high'
  await ui.click('edit-task','task')
  assert.deepEqual(calls,[['corvus.tasks.create',{title:'计划',description:'说明',project_slug:'alpha',horizon:'long_term',priority:'low',due_at:'2026-12-16'}],
    ['corvus.tasks.update',{id:'task',title:'计划',description:'说明',horizon:'long_term',priority:'low',due_at:task.due_at}],
    ['corvus.tasks.update',{id:'task',title:'计划',description:'说明',horizon:'long_term',priority:'high',due_at:null}]])
})

test('飞书与模型密码留空表示不改，只有明确选择清除的凭据才发送 null', async () => {
  const [{state:s},{settingsInput,settingsAction,renderSettings}] = await Promise.all(['state.js','views/settings.js'].map(frame))
  s.feishu = {config:{...createDefaultFeishuConfig(),mode:'app-ws',app_id:'app',has_app_secret:true}}
  const config = createDefaultProviderConfig()
  config.mode = 'byok'
  const [profile,other] = config.profiles
  profile.has_api_key = other.has_api_key = true
  s.settings.providers = {config,usage:{total_tokens:0}}
  assert.match(renderSettings(),/data-field="clearAppSecret"/)
  assert.match(renderSettings(),/data-field="clearApiKey"/)
  const passwords = [profile,other].map(p => ({value:'',closest:() => ({dataset:{model:'profile',id:p.id}})}))
  const root = {querySelector:() => ({value:''}),querySelectorAll:(sel:string) => sel === '[data-field="apiKey"]' ? passwords : []}
  const el = {closest:() => root}
  const calls: any[] = []
  bridge((name,input) => { calls.push(input); return {config:input.config,health:{}} })
  await settingsAction('cfg-feishu-save','',el,noop)
  await settingsAction('cfg-provider-save','',el,noop)
  assert.ok(!('app_secret' in calls[0]) && !('api_keys' in calls[1]))
  settingsInput({type:'checkbox',checked:true,dataset:{field:'clearAppSecret'},closest:() => ({dataset:{model:'feishu'}})})
  settingsInput({type:'checkbox',checked:true,dataset:{field:'clearApiKey'},closest:passwords[0].closest})
  await settingsAction('cfg-feishu-save','',el,noop)
  await settingsAction('cfg-provider-save','',el,noop)
  assert.equal(calls[2].app_secret,null)
  assert.deepEqual(calls[3].api_keys,{[profile.id]:null})
  assert.equal(s.settings.clearAppSecretFor,null)
  assert.equal(s.settings.clearApiKeys.size,0)
})

test('此刻徽标优先采用 Worker 计数，缺少计数时排除轻消息并包含已派发待跟进', async () => {
  const [{state:s},{renderNow,lens}] = await Promise.all(['state.js','views/now.js'].map(frame))
  s.digest = {}
  s.feishu = {outbound:[],triage:[triageRow('需预研'),{...triageRow('轻消息'),needs_agent:false},
    {...triageRow('等拍板'),status:'dispatched',latest_report:{needs_human_decision:true}},
    {...triageRow('已处理'),status:'dismissed'}]}
  assert.match(lens(),/<sup>2<\/sup>/)
  assert.match(renderNow(),/已替你挡下 <b>1<\/b> 条参阅/)
  s.feishu.needs_you = 4
  s.feishu.frontier_followups = 2
  assert.match(lens(),/<sup>6<\/sup>/)
  s.status = {feishu_needs_you:0}
  assert.match(renderNow(),/飞书 2 · 待签发/)
})
