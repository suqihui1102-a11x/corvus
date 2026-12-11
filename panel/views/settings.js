import { state as s, schedule } from '../state.js'
import { rpc } from '../rpc.js'
import { escapeHtml as e, button as b, agents, formatRelativeTime } from '../format.js'
import { check, field, input, options, projects, select } from '../forms.js'

export const settingsKeys = ['providers','dreamHistory','unassigned']
const agentOptions = Object.entries(agents)
const choose = (label,name,choices,value) => select(label,name,options(choices,value))
const group = (label,rows) => `<div class="grp-cap">${e(label)}</div><div class="grp">${rows}</div>`
function row(key,icon,title,summary,body) {
  return `<details class="setting" data-key="${e(key)}"><summary class="set"><span class="ico" aria-hidden="true">${e(icon)}</span>
    <span class="tx"><b>${e(title)}</b><span>${e(summary)}</span></span><span class="chev">›</span></summary><div class="sx">${body}</div></details>`
}
function model(name,body,id = '') {
  return `<div data-model="${e(name)}" data-id="${e(id)}" data-key="${e(JSON.stringify([name,id]))}">${body}</div>`
}
const saveFeishu = () => b('cfg-feishu-save','保存飞书配置','','btn pri')
const saveProvider = () => b('cfg-provider-save','保存模型配置','','btn pri')
const wait = '<p class="muted">等待 Worker 数据</p>'
const numeric = (label,name,value,min,max,step = 1) => input(label,name,value,'number',
  `required min="${min}" ${max == null ? '' : `max="${max}"`} step="${step}"`)
function chats(cfg) {
  const selected = new Map(cfg.whitelist_chats.map(chat => [chat.chat_id,chat]))
  const all = new Map([...cfg.whitelist_chats,...s.settings.chats].map(chat => [chat.chat_id,chat]))
  return `<div class="subcap">监听白名单</div>${input('搜索群聊','chatQuery',s.settings.chatQuery)}${b('cfg-chats','查找群聊','','btn line')}
    <div class="chatl">${[...all.values()].map(chat => {
    const bound = selected.get(chat.chat_id)
    return model('chat',check(bound?.name || chat.name || chat.chat_id,'included',!!bound) + (bound ?
      choose('用途','role',[['work','工作群'],['feed','分享群']],bound.role ?? 'work') +
      select('绑定项目','project_slug',projects(bound.project_slug || '','不绑定')) : ''),chat.chat_id)
  }).join('')}</div>`
}
function feishuConfig() {
  return s.feishu?.config && {...s.feishu.config,...s.settings.feishuDraft}
}
function feishu(cfg) {
  if (!cfg) return wait
  const cli = cfg.mode === 'lark-cli'
  const modeFields = cli ? input('CLI 路径','lark_cli_path',cfg.lark_cli_path) : cfg.mode === 'app-ws' ?
    input('App ID','app_id',cfg.app_id) + `<div data-key="secret-${e(cfg.app_id)}">` +
    input(cfg.has_app_secret ? 'App Secret（已保存，可替换）' : 'App Secret','appSecret','','password') +
    (cfg.has_app_secret ? check('清除已存密钥（保存后生效）','clearAppSecret',s.settings.clearAppSecretFor === cfg.app_id) : '') + '</div>' : ''
  return model('feishu',choose('接入方式','mode',['disabled','lark-cli','app-ws'],cfg.mode) + modeFields +
    `<div class="a">${b('cfg-feishu-test','测试连接')}${b('cfg-poll','立即拉取')}</div>` +
    chats(cfg) + choose('自动化等级','auto_level',[['auto-l1','Auto-L1 · 人工派发'],['auto-l2','Auto-L2 · 自动预研']],cfg.auto_level) +
    (cfg.auto_level === 'auto-l2' ? check('我已知晓 Codex / Antigravity 无法强制只读','auto_l2_acknowledged',cfg.auto_l2_acknowledged) +
      choose('默认 Agent','auto_l2_agent',agentOptions,cfg.auto_l2_agent) +
      input('目标工作区','auto_l2_target_workspace',cfg.auto_l2_target_workspace,'text','placeholder="assistant 或 folder:…"') +
      numeric('最低置信度','auto_l2_min_confidence',cfg.auto_l2_min_confidence,0.5,1,0.01) +
      numeric('每小时派发上限','auto_l2_max_per_hour',cfg.auto_l2_max_per_hour,1,20) : '') +
    [['notify_on_triage','分诊桌面提醒'],['notify_self_dm','分诊提醒本人私聊'],['lookup_enabled','允许只读查询'],
      ['lookup_allow_non_whitelist_chats','允许查询非白名单群'],['poll_at_me','轮询 @我'],['poll_dm','轮询私聊'],
      ['poll_meetings','轮询会议'],['enable_slash_c','启用 /c 草拟回复']].map(([key,label]) => check(label,key,cfg[key])).join('') + saveFeishu())
}
function currentBinding() {
  const binding = s.feishu?.config.remote_binding
  if (!binding) return null
  if (s.remotePairing?.binding_id === binding.binding_id) return binding
  return binding.owner_identity && binding.owner_identity === s.feishu.health?.identity_open_id ? binding : null
}
function remote(cfg) {
  const binding = currentBinding()
  const pair = s.remotePairing
  const current = pair && pair.binding_id === binding?.binding_id
  const ready = s.feishu?.config.mode === 'lark-cli'
  return model('feishu',check('启用本人私聊远控','remote_control_enabled',cfg.remote_control_enabled) +
    check('将结果发给本人私聊','remote_report_self_dm',cfg.remote_report_self_dm) + saveFeishu()) +
    (!ready ? '<p class="muted">先保存 lark-cli 接入方式，再开始配对。</p>' : !binding ?
      b('cfg-pair','配对本人私聊（生成 TOTP）','','btn pri') :
      `<div class="pair-state">${binding.totp_verified ? '已配对 · TOTP 已核验' : '已配对 · 待核验'} · 私聊 ••••${e(binding.self_chat_id.length > 4 ? binding.self_chat_id.slice(-4) : '')}</div>` +
      (current ? `<div class="secret"><code>${e(pair.otpauth_uri)}</code>${b('cfg-copy-uri','复制配对 URI')}
        <code>${e(pair.secret_base32)}</code>${b('cfg-copy-secret','复制密钥')}</div>` : '') +
      (!binding.totp_verified ? input('6 位动态码','totp','','text','autocomplete="one-time-code" inputmode="numeric" maxlength="6" pattern="[0-9]{6}"') +
        b('cfg-verify','核验动态码','','btn pri') : '') + b('cfg-unpair','解除配对',binding.binding_id))
}
function guard(cfg) {
  return (cfg ? model('feishu',choose('L2 技术代答','delegate_mode',[['off','关闭'],['suggest_only','仅建议'],['auto_after_180s','倒计时后采用']],cfg.delegate_mode) +
    numeric('倒计时（秒）','delegate_countdown_sec',cfg.delegate_countdown_sec ?? 180,30,600) + saveFeishu()) : wait) +
    `<div class="subcap">L1 · Claude Code PermissionRequest</div>${b('cfg-hook','预览 Hook')}${b('cfg-copy-hook','复制 Hook')}
    ${s.settings.hook ? `<pre>${e(s.settings.hook)}</pre>` : ''}<div class="subcap">250k 会话交接包</div>${b('cfg-rollover','预览当前项目交接包')}
    ${s.settings.rollover ? `<pre>${e(JSON.stringify(s.settings.rollover,null,2))}</pre>` : ''}`
}
function provider(cfg) {
  if (!cfg) return wait
  const mode = choose('推理方式','mode',[['automation','Orca Automation'],['byok','自带 API（BYOK）']],cfg.mode)
  const auto = cfg.automation
  if (cfg.mode === 'automation') return model('provider',mode) + model('automation',
    choose('Agent','agent',agentOptions,auto.agent) + input('Cron 表达式','schedule',auto.schedule) +
    input('时区','timezone',auto.timezone) + check('启用定时任务','enabled',auto.enabled)) + saveProvider()
  const choices = cfg.profiles.map(p => [p.id,p.name])
  return model('provider',mode + choose('首选模型','primary_profile_id',choices,cfg.primary_profile_id) +
    choose('备用模型','fallback_profile_id',[['','无'],...choices],cfg.fallback_profile_id ?? '') +
    numeric('每日 Token 上限（0 为不限）','daily_token_limit',cfg.daily_token_limit,0)) +
    `<div class="usage">今日已用 ${e(s.settings.providers?.usage.total_tokens ?? 0)} tokens</div>` +
    cfg.profiles.map(p => model('profile',input('名称','name',p.name) + input('Base URL','base_url',p.base_url) + input('模型','model',p.model) +
      input(p.has_api_key ? 'API Key（已保存，可替换）' : 'API Key','apiKey','','password') +
      (p.has_api_key ? check('清除已存密钥（保存后生效）','clearApiKey',s.settings.clearApiKeys.has(p.id)) : '') +
      `<div class="a">${b('cfg-test-profile','测试连接',p.id,'btn line',!s.settings.providers?.config.profiles.some(saved => saved.id === p.id))}
      ${b('cfg-drop-profile','删除配置',p.id)}</div>`,p.id)).join('') +
    b('cfg-add-profile','＋ 新增模型') + saveProvider()
}
function digest(cfg) {
  if (!cfg) return wait
  return model('digest',check('启用定时简报','enabled',cfg.enabled) + input('时区','timezone',cfg.timezone) +
    cfg.slots.map((time,i) => model('slot',input('投递时间','time',time,'time','required') + b('cfg-drop-slot','移除时段',i),i)).join('') +
    b('cfg-add-slot','＋ 添加时段','','btn line',cfg.slots.length >= 4) + check('桌面通知','desktop_notify',cfg.desktop_notify) +
    check('飞书本人私聊','feishu_self_dm',cfg.feishu_self_dm) + b('cfg-digest-save','保存简报配置','','btn pri') + b('cfg-digest-refresh','刷新简报'))
}
function dreaming(cfg) {
  const schedule = cfg?.byok_schedule
  return b('cfg-dream-run','立即整理一次','','btn line',s.settings.providers?.config.mode !== 'byok') + (cfg?.mode === 'byok' ? model('byok',
    check('启用定时整理','enabled',schedule?.enabled) + numeric('整理间隔（小时）','interval_hours',schedule?.interval_hours ?? 6,1,168)) + saveProvider() : '') +
    (s.settings.dream?.runs ?? []).map(run => `<p class="history"><b>${e(run.project_slug)}</b> · ${e(formatRelativeTime(run.ts))}<br>${e(run.status)} · 新增 ${e(run.added_count)} · 归档 ${e(run.archived_count)} ${e(run.error)}</p>`).join('')
}
function indexView() {
  const labels = {codex:'Codex',claude:'Claude',antigravity:'Antigravity',pi:'Pi',learning_note:'Notes'}
  return Object.entries(labels).map(([key,label]) => {
    const stats = s.status?.collectors?.[key]
    return `<div class="stat"><b>${label}</b><span>${stats ? `${e(stats.records_indexed)} 条 · 待扫 ${e(stats.pending_files)} 文件` : '无采集数据'}</span></div>${stats?.last_error ? `<p class="warn">${e(stats.last_error)}</p>` : ''}`
  }).join('') + b('cfg-sync','立即同步') + b('cfg-backfill',s.status?.backfill_paused ? '恢复回填' : '暂停回填') + b('cfg-rebuild','重建 FTS 索引')
}
export function renderSettings() {
  const st = s.settings
  const f = feishuConfig()
  const p = st.providerDraft ?? st.providers?.config
  const d = st.digestDraft ?? st.digestConfig
  return `<fieldset class="frame-fields" ${s.busy ? 'disabled' : ''}>` +
    group('连接',row('feishu','✉','飞书前线监听',f ? `${f.mode} · ${f.whitelist_chats.length} 个白名单群` : '读取接入配置',feishu(f)) +
      (f?.mode === 'lark-cli' ? row('remote','⌾','本人私聊远控与 TOTP 配对',currentBinding()?.totp_verified ? '已核验' : '配对与动态口令',remote(f)) : '')) +
    group('自动化',row('guard','◇','护栏与 250k 交接',f?.delegate_mode || '权限与会话交接',guard(f)) +
      row('model','◈','模型 Provider',p?.mode || '推理与用量',provider(p))) +
    group('节奏',row('digest','☼','定时简报',d?.enabled ? `${d.slots.join(' / ')} · ${d.timezone}` : '未启用',digest(d)) +
      row('dream','☾','Dreaming 整理',`${st.dream?.pending_count ?? '—'} 份待审草稿`,dreaming(p))) +
    group('索引',row('index','▤','L0 原文索引',`${s.status?.total_raw_records ?? '—'} 条已索引`,indexView()) +
      row('sessions','▱','未归属会话',`${s.status?.unassigned_sessions ?? st.sessions.length} 个会话`,st.sessions.map(item => {
        const id = JSON.stringify([item.source_kind,item.session_id])
        return `<article data-key="${e(id)}"><p>${e(item.preview || item.session_id)}</p>${select('归属项目','assignProject',projects(s.status?.active_project || '','选择项目'))}${b('cfg-assign','归入项目',id,'btn line')}</article>`
      }).join('') || '<p class="muted">暂无未归属会话</p>')) + '</fieldset>'
}

function providerDraft() {
  const st = s.settings
  return st.providerDraft ??= structuredClone(st.providers.config)
}
export function settingsInput(el) {
  const st = s.settings
  const scope = el.closest('[data-model]')
  if (!scope) return
  const name = el.dataset.field
  if (!name || ['appSecret','apiKey'].includes(name)) return
  if (name === 'chatQuery') { st.chatQuery = el.value; return }
  const value = el.type === 'checkbox' ? el.checked : el.type === 'number' ? el.valueAsNumber : el.value
  const {model,id} = scope.dataset
  if (name === 'clearAppSecret') { st.clearAppSecretFor = value ? feishuConfig().app_id : null; return }
  if (name === 'clearApiKey') {
    if (value) st.clearApiKeys.add(id)
    else st.clearApiKeys.delete(id)
    return
  }
  if (model === 'feishu' || model === 'chat') {
    const cfg = st.feishuDraft
    if (model === 'feishu') cfg[name] = value
    else {
      cfg.whitelist_chats ??= structuredClone(s.feishu.config.whitelist_chats)
      const chat = cfg.whitelist_chats.find(c => c.chat_id === id)
      if (name === 'included') {
        if (!value) cfg.whitelist_chats = cfg.whitelist_chats.filter(c => c.chat_id !== id)
        else if (!chat) cfg.whitelist_chats.push({chat_id:id,name:st.chats.find(c => c.chat_id === id)?.name || id,role:'work',project_slug:null})
      } else if (chat) chat[name] = value || null
    }
  } else if (model === 'digest' || model === 'slot') {
    const cfg = st.digestDraft ??= structuredClone(st.digestConfig)
    if (model === 'slot') cfg.slots[Number(id)] = value
    else cfg[name] = value
  } else {
    const cfg = providerDraft()
    if (model === 'byok') (cfg.byok_schedule ??= {enabled:false,interval_hours:6})[name] = value
    if (model === 'automation') cfg.automation[name] = value
    if (model === 'profile') cfg.profiles.find(p => p.id === id)[name] = value
    if (model === 'provider') cfg[name] = name === 'fallback_profile_id' ? value || null : value
  }
}

export async function settingsAction(action,id,el,load,copy) {
  const st = s.settings
  const f = feishuConfig()
  const root = el.closest('fieldset')
  const secret = field(root,'appSecret')
  const clearAppSecret = f?.mode === 'app-ws' && st.clearAppSecretFor === f.app_id
  const opts = {timeoutMs:120000}
  const checkedModels = {'cfg-feishu-save':['feishu'], 'cfg-provider-save':['provider','byok'], 'cfg-digest-save':['slot']}
  for (const scope of checkedModels[action] ?? []) {
    for (const node of root.querySelectorAll(`[data-model="${scope}"] input`)) {
      if (!node.checkValidity()) throw new Error(`${node.labels[0]?.textContent || '输入值'} · ${node.validationMessage}`)
    }
  }
  if (action === 'cfg-feishu-save') {
    if (f.mode !== 'disabled' && f.auto_level === 'auto-l2' && !f.auto_l2_acknowledged) throw new Error('请先确认 Auto-L2 自动预研风险')
    const result = await rpc('feishu.saveConfig',{config:f,changed_keys:Object.keys(st.feishuDraft),app_secret:clearAppSecret ? null : secret?.value || undefined})
    s.feishu.config = result.config
    s.feishu.health = result.health
    st.feishuDraft = {}
    st.clearAppSecretFor = null
    if (secret) secret.value = ''
    await load('feishu')
    return '飞书配置已保存'
  }
  if (action === 'cfg-feishu-test') {
    const result = await rpc('feishu.test',{override_mode:f.mode,override_cli_path:f.lark_cli_path,override_app_id:f.app_id,override_app_secret:clearAppSecret ? undefined : secret?.value || undefined,clear_app_secret:clearAppSecret || undefined})
    if (!result.ok) throw new Error(result.error || result.health.status)
    return '飞书连接正常'
  }
  if (action === 'cfg-poll') {
    const result = await rpc('feishu.pollNow',undefined,opts)
    await load('feishu')
    return `已拉取 ${result.fetched} 条，归档 ${result.archived} 条`
  }
  if (action === 'cfg-chats') {
    st.chats = (await rpc('feishu.listChats',{query:st.chatQuery,override_cli_path:f.lark_cli_path})).chats
    return `找到 ${st.chats.length} 个群聊`
  }
  if (action === 'cfg-copy-uri' || action === 'cfg-copy-secret') {
    if (s.remotePairing) await copy(action === 'cfg-copy-uri' ? s.remotePairing.otpauth_uri : s.remotePairing.secret_base32)
    return
  }
  if (['cfg-pair','cfg-verify','cfg-unpair'].includes(action)) {
    let binding
    if (action === 'cfg-pair') {
      const expected = currentBinding()?.binding_id ?? null
      if ((id || null) !== expected) throw new Error('配对状态已变更，请刷新后再操作')
      const result = await rpc('feishu.remotePair',{expected_binding_id:expected})
      binding = result.binding
      s.remotePairing = {binding_id:binding.binding_id,otpauth_uri:result.otpauth_uri,secret_base32:result.secret_base32}
    } else if (action === 'cfg-verify') {
      const code = field(root,'totp').value
      if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位动态码')
      binding = (await rpc('feishu.remoteVerifyTotp',{code})).binding
      s.remotePairing = null
    } else {
      await rpc('feishu.remoteUnpair',{expected_binding_id:id})
      binding = null
      s.remotePairing = null
    }
    schedule()
    const patch = {remote_binding:binding,...(action !== 'cfg-verify' && {remote_control_enabled:action === 'cfg-pair'})}
    Object.assign(s.feishu.config,patch)
    if (action !== 'cfg-verify') delete st.feishuDraft.remote_control_enabled
    await load('feishu')
    return
  }
  if (action === 'cfg-hook' || action === 'cfg-copy-hook') {
    st.hook = await rpc('guardrails.hook',{copy:action === 'cfg-copy-hook'})
    return action === 'cfg-copy-hook' ? 'Hook 已复制' : ''
  }
  if (action === 'cfg-rollover') { st.rollover = await rpc('guardrails.rollover',{project_slug:s.status?.active_project || undefined}); return }
  if (action === 'cfg-add-profile' || action === 'cfg-drop-profile') {
    const cfg = providerDraft()
    if (action === 'cfg-add-profile') {
      const profile = {id:crypto.randomUUID(),name:'新模型',model:'',base_url:'',preset:'custom',secret_key:null,api_key_required:true}
      cfg.profiles.push(profile)
      cfg.primary_profile_id ??= profile.id
    } else {
      cfg.profiles = cfg.profiles.filter(p => p.id !== id)
      st.clearApiKeys.delete(id)
      if (cfg.primary_profile_id === id) cfg.primary_profile_id = cfg.profiles[0]?.id ?? null
      if (cfg.fallback_profile_id === id) cfg.fallback_profile_id = null
    }
    return
  }
  if (action === 'cfg-test-profile') {
    const p = providerDraft().profiles.find(p => p.id === id)
    const clear = st.clearApiKeys.has(id)
    const result = await rpc('providers.test',{profile_id:id,override_api_key:clear ? undefined : field(el.closest('[data-model]'),'apiKey').value || undefined,
      override_base_url:p.base_url,override_model:p.model,clear_api_key:clear || undefined})
    if (!result.ok) throw new Error(result.error || '模型连接失败')
    return `连接正常 · ${result.latency_ms} ms`
  }
  if (action === 'cfg-provider-save') {
    const config = providerDraft()
    const inputs = [...root.querySelectorAll('[data-field="apiKey"]')]
    const api_keys = Object.fromEntries(inputs.filter(i => i.value).map(i => [i.closest('[data-model]').dataset.id,i.value]))
    for (const id of st.clearApiKeys) api_keys[id] = null
    const result = await rpc('providers.save',{config,api_keys:Object.keys(api_keys).length ? api_keys : undefined})
    st.providers.config = result.config
    st.providerDraft = null
    st.clearApiKeys.clear()
    for (const i of inputs) i.value = ''
    await load('providers')
    return result.automation_sync_error || '模型配置已保存'
  }
  if (action === 'cfg-add-slot' || action === 'cfg-drop-slot') {
    const d = st.digestDraft ??= structuredClone(st.digestConfig)
    if (action === 'cfg-drop-slot') d.slots.splice(Number(id),1)
    else if (d.slots.length < 4) d.slots.push('')
    return
  }
  if (action === 'cfg-digest-save') {
    st.digestConfig = await rpc('digest.saveConfig',st.digestDraft ?? st.digestConfig)
    st.digestDraft = null
    await load('digest')
    return '简报配置已保存'
  }
  if (action === 'cfg-digest-refresh') { await load('digest',true); return }
  if (action === 'cfg-dream-run') {
    const {run} = await rpc('dreaming.run',{project_slug:s.status?.active_project || undefined},opts)
    await load('dreamHistory')
    return run.error || `整理结果 · ${run.status}`
  }
  if (action === 'cfg-assign') {
    const project_slug = field(el.closest('article'),'assignProject').value
    if (!project_slug) throw new Error('请选择归属项目')
    const [source_kind,session_id] = JSON.parse(id)
    await rpc('sessions.assign',{source_kind,session_id,project_slug})
    await Promise.all([load('unassigned'),load('boot')])
    return '会话已归入项目'
  }
  let result
  if (action === 'cfg-sync') result = await rpc('index.sync',undefined,opts)
  if (action === 'cfg-backfill') result = await rpc('index.toggleBackfill',{paused:!s.status?.backfill_paused},opts)
  if (action === 'cfg-rebuild') result = await rpc('index.rebuild',undefined,opts)
  if (result) { s.status = result.status; await load('unassigned'); return '索引状态已更新' }
}
