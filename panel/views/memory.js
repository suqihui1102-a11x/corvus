import { fullCandidateText } from '../candidates.js'
import { state as s } from '../state.js'
import { escapeHtml as e, button as b, section, formatRate } from '../format.js'
import { area, check, field, input, options, projects, select } from '../forms.js'
import { rpc } from '../rpc.js'
import { openDrawer } from './drawers.js'

const kinds = [['decision','决策'],['pitfall','避坑'],['outcome','结果'],['fact','事实'],['preference','偏好']]
const entityKinds = [['people','人物'],['docs','文档'],['topics','主题']]
const auth = { user_decided:'◆ 拍板', verified_result:'✓ 核验', agent_reported:'◌ 自报' }
function ledgerButton(action, label, id, symbol) {
  return `<button class="ib" data-action="${e(action)}" data-id="${e(id)}" aria-label="${e(label)}" title="${e(label)}">${e(symbol)}</button>`
}
const byteLength = text => new TextEncoder().encode(text).length
export const memoryKeys = ['ledger','summary','candidates','entities','dream']

export async function readMemory(key, more) {
  const m = s.memory
  const previous = more ? m[key] : null
  const offset = previous?.items.length ?? 0
  const project_slug = m.project || undefined
  if (key === 'summary') return project_slug ? rpc('summary.get',{project_slug}) : null
  let page
  if (key === 'ledger') page = await rpc('memories.list',{project_slug,offset,limit:20})
  if (key === 'candidates') page = await rpc('candidates.list',{project_slug,status:'proposed',offset,limit:10})
  if (key === 'entities') page = await rpc('entities.list',{offset,limit:30})
  if (key === 'dream') {
    const result = await rpc('dreaming.status',{drafts_offset:offset,drafts_limit:1,runs_limit:0})
    // 单份计划超过 IPC 正文预算时仍显示元信息，让后续草稿可以继续翻页。
    const rows = result.draft_metadata ?? result.drafts
    page = {items:rows.filter(d => d.status === 'pending').map(d => result.drafts.find(full => full.draft_id === d.draft_id) ?? d),total:result.pending_count}
  }
  return {...page,items:[...(previous?.items ?? []),...page.items]}
}
export async function searchMemory(more = false) {
  const m = s.memory
  const ticket = m.searchTicket = Symbol()
  const query = m.query.trim()
  const prior = more ? m.search : null
  if (!prior) m.search = null
  if (!query) return
  const cursor = prior?.next_cursor
  const offset = cursor ? prior.offset : prior?.hits.length ?? 0
  const page = await rpc('search',{query,scope:m.scope,project_slug:m.project || undefined,cursor,offset,limit:20})
  if (m.searchTicket === ticket) m.search = {...page,offset,hits:[...(prior?.hits ?? []),...page.hits]}
}
function highlight(text, query) {
  const terms = query.trim().split(/\s+/u).filter(Boolean).sort((a,b) => b.length-a.length)
  if (!terms.length) return e(text)
  const literal = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')
  return String(text).split(new RegExp(`(${literal})`,'giu')).map((part,i) =>
    i % 2 ? `<mark>${e(part)}</mark>` : e(part)).join('')
}
function moreButton(key, page) {
  if (!page || !(page.has_more || page.items.length < page.total)) return ''
  return b('m-more',key === 'dream' ? '更多待审草稿' : '加载更多',key,'more')
}
function candidate(row) {
  const m = s.memory
  const edit = m.candidateEdit?.id === row.id ? m.candidateEdit : null
  const text = m.expanded.get(row.id) ?? row.text
  return `<article class="cand" data-key="candidate-${e(row.id)}">
    <div class="k">${e(Object.fromEntries(kinds)[row.kind])} · ${e(row.origin_title || row.source_kind)} · ${e(row.project_slug || '未归属')}</div>
    ${edit ? area('候选正文','candidateText',edit.text) + select('项目','candidateProject',projects(edit.project_slug,'请选择项目')) +
      check('作为跨项目个人原则','personalPrinciple',edit.personal_principle) : `<div class="tx pre">${e(text)}</div>`}
    <div class="qt"><span class="${row.quote_verified ? 'ok' : 'warn'}">${row.quote_verified ? '✓ 原文核验' : '◌ Agent自报'}</span>${row.quote ? `<code>${e(row.quote)}</code>` : ''}</div>
    <div class="a">${!edit && row.text_truncated && !m.expanded.has(row.id) ? b('m-full','展开全文',row.id) : ''}
    ${row.source_ref ? b('m-source','原文',row.id) : ''}${b('m-dismiss','不采纳',row.id)}
    ${b('m-edit-candidate',edit ? '取消编辑' : '编辑',row.id,'btn line')}${b('m-accept','拍板采纳',row.id,'btn pri')}</div></article>`
}
function summary(m) {
  const row = m.summary
  if (!row || row.project_slug !== m.project) return ''
  const edit = m.summaryEdit
  const text = edit?.text ?? row.summary_md
  const bytes = byteLength(text)
  return section('项目摘要','',b('m-edit-summary',edit ? '取消编辑' : '编辑','','act')) +
    `<div class="note" data-key="summary-${e(m.project)}"><div class="h">summary.md<span class="meter-b"><meter aria-label="摘要字节预算" min="0" max="1536" value="${bytes}"></meter>${bytes} B / 1.5 KB</span></div>
    ${edit ? area('摘要正文','summaryText',text) + b('m-save-summary','保存摘要','','btn pri',bytes > 1536) :
    `<div class="pre">${e(text || '暂无项目摘要')}</div>`}</div>`
}
function entityForm(edit) {
  return `<div class="note" data-key="entity-edit-${e(edit.kind)}-${e(edit.slug)}">
    ${edit.slug ? '' : select('类型','entityKind',options(entityKinds,edit.kind))}
    ${input('名称','entityName',edit.name)}${input('关联项目（逗号分隔）','entityProjects',edit.project_slugs.join(', '))}
    ${input('外部链接或文档 token','entityRef',edit.external_ref)}${area('摘要','entitySummary',edit.summary)}
    <div class="a">${b('m-close-entity','取消')}${edit.slug ? b('m-delete-entity','删除实体') : ''}${edit.kind === 'docs' && edit.slug && edit.external_ref ? b('m-sync-doc','同步飞书文档') : ''}
    ${b('m-save-entity','保存实体','','btn pri')}</div></div>`
}
function dreamCard(draft) {
  const {plan,circuit_breaker:stats} = draft
  if (!plan) return `<article class="cand"><div class="k">${e(draft.project_slug)} · 待审草稿</div>
    <p>拟新增 ${e(draft.adds)} 条 · 取代 ${e(draft.supersedes)} 条 · 归档 ${e(draft.archives)} 条。计划正文超过单次读取上限。</p>
    <div class="a">${b('m-reject-dream','驳回',draft.draft_id)}</div></article>`
  return `<article class="cand"><div class="k">${e(draft.project_slug)} · ${draft.kind === 'summary_update' ? '摘要更新' : '安全熔断'}</div>
    <div class="tx">拟淘汰 ${e(stats.proposed_eliminations)} / ${e(stats.total_active)} 条 · ${e(formatRate(stats.elimination_ratio))}</div>
    ${stats.reason ? `<p>${e(stats.reason)}</p>` : ''}
    ${plan.summary_update != null ? `<div class="diff"><small>原摘要</small><pre>${e(draft.previous_summary_md)}</pre><small>拟更新摘要</small><pre>${e(plan.summary_update)}</pre></div>` : ''}
    ${[['新增',plan.adds],['取代',plan.supersedes],['归档',plan.archives],['已拦截',draft.blocked_ops]].map(([label,rows]) =>
      rows.map(r => `<p class="plan-op"><b>${e(label)}</b> ${e([r.op_type,r.target_id,r.text,r.reason].filter(Boolean).join(' · '))}</p>`).join('')).join('')}
    <div class="a">${b('m-reject-dream','驳回',draft.draft_id)}${b('m-approve-dream','批准',draft.draft_id,'btn pri')}</div></article>`
}
export function renderMemory() {
  const m = s.memory
  const top = `<div class="search"><span aria-hidden="true">⌕</span><input type="search" data-field="memoryQuery" aria-label="搜索记忆与会话原文" placeholder="搜索记忆与会话原文…" value="${e(m.query)}">${b('m-search','搜索','','act')}</div>
    <div class="mem-sub"><span class="seg">${[['all','全部'],['l1','记忆'],['l0','会话']].map(([id,label]) => b('m-scope',label,id,id === m.scope ? 'on' : '')).join('')}</span>
    <select class="projsel" data-field="memoryProject" aria-label="项目">${projects(m.project,'全部项目')}</select></div>`
  if (m.query.trim()) return top + (m.search ? section('搜索结果',m.search.hits.length) +
    m.search.hits.map(hit => `<button class="hit" data-action="context" data-id="${e(hit.ref)}"><span class="h">${e(hit.project)} · ${e(hit.source_kind)}</span><span class="t">${highlight(hit.preview,m.query)}</span></button>`).join('') +
    (m.search.next_cursor || m.search.has_more ? b('m-search-more',m.search.next_cursor ? '继续扫描' : '更多结果','','more') : !m.search.hits.length ? '<p class="empty">没有找到匹配内容</p>' : '') : '<p class="done-line">等待检索结果</p>')
  const ledger = m.ledger?.items ?? []
  const old = m.replacement
  return top + `<fieldset class="frame-fields" data-key="memory-${e(m.project)}" ${s.busy ? 'disabled' : ''}>` +
    section('待拍板候选事实',m.candidates?.pending_count ?? '—','',Boolean(m.candidates?.items.length)) +
    (m.candidates?.items.map(candidate).join('') || '<p class="done-line">暂无待拍板候选</p>') + moreButton('candidates',m.candidates) +
    `<div class="quick">${b('m-compose',m.composer ? '取消记录' : '＋ 记一条主人拍板的决策','','quick-add')}</div>` +
    (m.composer ? `<div class="note" data-key="composer-${e(old?.id ?? '')}">${old ? `<div class="h">取代 ${e(old.project)} 的记忆</div><blockquote>${e(old.text)}</blockquote>` : ''}
    ${select('类型','kind',options(kinds,old?.kind ?? 'decision'))}${old ? '' : select('项目','project',projects(m.project || s.status?.active_project || 'personal'))}
    ${area('正文','text','')}${input('原因（可选）','reason','')}${check('置顶','pinned',false)}${b('m-create','保存拍板','','btn pri')}</div>` : '') +
    summary(m) + section('项目记忆台账',m.ledger?.total ?? ledger.length) + ledger.map(row =>
      `<article class="mem" data-key="mem-${e(row.id)}"><span class="auth ${row.authority === 'user_decided' ? 'user' : row.authority === 'verified_result' ? 'verified' : 'agent'}">${e(auth[row.authority]?.[0])}</span>
      <div><div class="tx">${e(row.text)}</div><div class="me">${e(auth[row.authority])} · ${e(row.project)}${row.pinned ? ' · ★ 置顶' : ''}${row.source?.ref ? b('context','查看来源',row.source.ref,'act') : ''}</div></div>
      <div class="ops">${ledgerButton('m-pin',row.pinned ? '取消置顶' : '置顶',row.id,row.pinned ? '★' : '☆')}${row.authority !== 'user_decided' ? ledgerButton('m-promote','升格为拍板',row.id,'◆') : ''}${row.status === 'active' ? ledgerButton('m-replace','取代',row.id,'↻') : ''}${ledgerButton('m-archive','归档',row.id,'⊟')}</div></article>`).join('') +
    (ledger.length ? '' : '<p class="done-line">暂无项目记忆</p>') + moreButton('ledger',m.ledger) +
    section('知识实体',m.entities?.total ?? '—',b('m-new-entity','＋ 新建','','act')) + entityKinds.map(([kind,label]) =>
      `<details class="ent-group" data-key="${kind}"><summary>${label}</summary><div class="ents">${(m.entities?.items ?? []).filter(v => v.kind === kind).map(v =>
      b('m-edit-entity',v.name,JSON.stringify([v.kind,v.slug]),'ent')).join('') || '暂无记录'}</div></details>`).join('') +
    moreButton('entities',m.entities) + (m.entityEdit ? entityForm(m.entityEdit) : '') +
    (m.dream?.items.length ? section('Dreaming 整理草稿',m.dream.total,'',true) + m.dream.items.map(dreamCard).join('') + moreButton('dream',m.dream) : '') + '</fieldset>'
}

export async function memoryAction(action,id,el,load) {
  const m = s.memory
  const root = el?.closest('article,.note')
  const value = name => field(root,name).value
  const keys = (...names) => Promise.all(names.map(name => load(name)))
  const row = m.candidates?.items.find(item => item.id === id)
  if (action === 'm-more') return load(id,false,true)
  if (action === 'm-compose') { m.replacement = null; m.composer = !m.composer; return }
  if (action === 'm-replace') {
    const old = m.ledger.items.find(row => row.id === id && row.status === 'active')
    if (!old) throw new Error('记忆已更新，请重新读取')
    m.replacement = old
    m.composer = true
    return
  }
  if (action === 'm-edit-summary') {
    m.summaryEdit = m.summaryEdit ? null : {text:m.summary.summary_md,hash:m.summary.content_hash}
    return
  }
  if (action === 'm-save-summary') {
    if (!m.summaryEdit || byteLength(m.summaryEdit.text) > 1536) throw new Error('项目摘要最多 1536 字节')
    const updated = await rpc('summary.set',{project_slug:m.project,summary_md:m.summaryEdit.text,expected_hash:m.summaryEdit.hash})
    m.summary = updated
    m.summaryEdit = null
    return keys('summary')
  }
  if (action === 'm-create') {
    if (!value('text').trim()) throw new Error('请填写记忆正文')
    await rpc('memories.create',{text:value('text'),kind:value('kind'),project_slug:m.replacement?.project ?? value('project'),supersedes_id:m.replacement?.id,reason:value('reason') || undefined,pinned:field(root,'pinned').checked})
    m.composer = false
    m.replacement = null
    return keys('ledger')
  }
  if (action === 'm-source') {
    const source = await rpc('candidates.source',{id})
    if (m === s.memory && s.tab === 'memory') openDrawer('candidate-source',id,{source})
    return
  }
  if (action === 'm-full' || action === 'm-edit-candidate') {
    if (m.candidateEdit?.id === id) { m.candidateEdit = null; return }
    if (!m.expanded.has(id) && (action === 'm-full' || row.text_truncated)) {
      m.expanded.set(id,await fullCandidateText(row))
    }
    if (action === 'm-edit-candidate') m.candidateEdit = {id,text:m.expanded.get(id) ?? row.text,project_slug:row.project_slug || m.project}
    return
  }
  if (action === 'm-accept' || action === 'm-dismiss') {
    if (action === 'm-dismiss') await rpc('candidates.dismiss',{id})
    else {
      const edit = m.candidateEdit?.id === id
      const project_slug = edit ? value('candidateProject') : row.project_slug || m.project
      if (!project_slug) throw new Error('请点编辑，选择候选归属项目')
      const text = edit ? value('candidateText') : undefined
      if (edit && !text.trim()) throw new Error('候选正文不能为空')
      await rpc('candidates.accept',{id,project_slug,text,personal_principle:edit && project_slug === 'personal' && field(root,'personalPrinciple').checked})
    }
    if (m.candidateEdit?.id === id) m.candidateEdit = null
    m.expanded.delete(id)
    return keys('candidates','ledger')
  }
  if (action === 'm-pin' || action === 'm-promote' || action === 'm-archive') {
    if (action === 'm-pin') await rpc('memories.pin',{id,pinned:!m.ledger.items.find(v => v.id === id).pinned})
    else if (action === 'm-promote') await rpc('memories.promote',{id})
    else await rpc('memories.status',{id,status:'archived'})
    return keys('ledger')
  }
  if (action === 'm-new-entity') { m.entityEdit = {kind:'people',project_slugs:m.project ? [m.project] : []}; return }
  if (action === 'm-close-entity') { m.entityEdit = null; return }
  if (action === 'm-edit-entity') {
    const [kind,slug] = JSON.parse(id)
    m.entityEdit = (await rpc('entities.get',{kind,slug})).entity
    return
  }
  if (['m-save-entity','m-delete-entity','m-sync-doc'].includes(action)) {
    const {kind,slug,updated_at} = m.entityEdit
    if (action === 'm-save-entity') {
      if (!value('entityName').trim()) throw new Error('请填写实体名称')
      await rpc('entities.upsert',{kind:slug ? kind : value('entityKind'),slug,expected_updated_at:updated_at,
        name:value('entityName'),external_ref:value('entityRef') || null,summary:value('entitySummary'),
        project_slugs:value('entityProjects').split(/[,，]/).map(v => v.trim()).filter(Boolean)})
    } else if (action === 'm-delete-entity') await rpc('entities.delete',{kind,slug})
    else await rpc('entities.syncDoc',{slug})
    m.entityEdit = null
    return keys('entities')
  }
  if (action === 'm-approve-dream' || action === 'm-reject-dream') {
    await rpc('dreaming.resolveDraft',{draft_id:id,action:action === 'm-approve-dream' ? 'approve' : 'reject'})
    return keys('dream','ledger','summary','candidates')
  }
}
