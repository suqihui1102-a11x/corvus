import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryEvent, RawRecordInput, SearchQuery } from '../types.ts'

if (process.execArgv.includes('--experimental-strip-types')) registerHooks({
  resolve(id, ctx, next) { return next(id === './redact' && ctx.parentURL?.endsWith('/shared/raw-line.ts') ? './redact.ts' : id, ctx) }
})

async function setup(t: TestContext, scanBudget?: { maxScanRows?: number; maxScanMs?: number }) {
  const { CorvusStore } = await import('./store.ts')
  const { buildMemoryBrief } = await import('./brief.ts')
  const dir = mkdtempSync(join(tmpdir(), 'corvus-store-'))
  let store = new CorvusStore(dir, scanBudget)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const file = join(dir, 'session.jsonl')
  const texts = ['首行🚀', '真实引语 ABCD 🚀', '很长🚀'.repeat(1000)]
  let offset = 0
  const rows: RawRecordInput[] = texts.map((text, i) => {
    const ordinal = i * 5
    const line = JSON.stringify({ ordinal, type: 'response_item', payload: { type: 'message', role: 'user', content: text } }) + '\n'
    appendFileSync(file, line)
    const row: RawRecordInput = { source_kind: 'codex', session_id: 's', project_slug: null, ordinal, role: 'user',
      ts: Date.now() + i, file_path: file, byte_offset: offset, byte_len: Buffer.byteLength(line), preview: 'preview ' + i, index_text: text }
    offset += row.byte_len
    return row
  })
  store.upsertRawRecords(rows)
  return { store, dir, file, rows, buildMemoryBrief, reopen(budget = scanBudget) { store.close(); store = new CorvusStore(dir, budget); return store } }
}

test('引语必须命中原文，只有 Panel 能确认；取代、置顶、摘要与归属可重放', async t => {
  const f = await setup(t)
  let store = f.store
  const base = { project_slug: 'p', kind: 'decision' as const, text: '旧决定', authority: 'user_decided' }
  const old = store.commitMemoryFromMcp(base)
  assert.equal(old.item.authority, 'agent_reported')
  const ref = 'codex:s#ord:5'
  for (const [source_ref, quote] of [[ref, '虚构的引语'], [ref, 'ABC'], ['codex:missing#ord:5', '真实引语'], ['kb:p', '真实引语']]) {
    const result = store.commitMemoryFromMcp({ ...base, kind: 'fact', text: source_ref + quote, source_ref, quote })
    assert.equal(result.quote_verified, false)
    assert.equal(result.item.authority, 'agent_reported')
  }
  assert.equal(store.assignSessionProject('codex', 's', 'p', 'panel'), 3)
  const replacement = store.commitMemoryFromMcp({ ...base, text: '替代决定', supersedes_id: old.item.id, source_ref: ref, quote: ' ａｂｃｄ ' })
  assert.equal(replacement.item.authority, 'verified_result')
  assert.equal(replacement.quote_verified, true)
  const human = store.createMemoryFromPanel({ ...base, text: '人工决定' }).item
  assert.equal(human.authority, 'user_decided')
  const pending = store.commitMemoryFromMcp({ ...base, text: '暂定决定' }).item
  const promoted = store.commitMemoryFromMcp({ ...base, kind: 'outcome', text: '改为确认' }).item
  assert.equal(store.promoteUserDecided(promoted.id).authority, 'user_decided')
  store.pinMemory(replacement.item.id, true)
  store.setMemoryStatus(human.id, 'archived')
  store.setProjectSummary('p', '项目摘要')
  const before = store.listMemories({ include_inactive: true })
  const previous = before.find(item => item.id === old.item.id)!
  assert.equal(previous.status, 'superseded')
  assert.equal(previous.valid_until, replacement.item.valid_from)
  assert.equal(previous.superseded_by, replacement.item.id)
  const ledger = join(f.dir, 'events.jsonl')
  const events = readFileSync(ledger, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as MemoryEvent)
  assert.equal(events.length, 14)
  assert.equal(events.find(e => e.type === 'memory.promote')?.actor, 'panel')
  assert.equal(events.find(e => e.type === 'memory.create' && e.payload.id === human.id)?.actor, 'panel')
  writeFileSync(join(f.dir, 'kb/projects/p/memory.jsonl'), 'stale')
  appendFileSync(ledger, '{"partial":')
  store = f.reopen()
  const check = () => {
    assert.deepEqual(store.listMemories({ include_inactive: true }), before)
    const brief = f.buildMemoryBrief(store, 'p', true)
    assert.deepEqual(brief.counts, { decisions: 2, pitfalls: 0, outcomes: 1 })
    assert.doesNotMatch(brief.markdown, /旧决定|人工决定/)
    assert.match(brief.markdown, /\[待确认\].*暂定决定/)
    for (const text of ['替代决定', '改为确认']) {
      const line = brief.markdown.split('\n').find(l => l.includes(text))!
      assert.ok(line && !line.includes('[待确认]'))
    }
    const hits = store.search({ query: '决定', scope: 'l1' }).hits
    assert.ok(hits.some(h => h.memory_id === replacement.item.id && h.pinned))
    assert.ok(hits.some(h => h.memory_id === pending.id))
    assert.ok(!hits.some(h => h.memory_id === old.item.id || h.memory_id === human.id))
    assert.ok(store.search({ query: '决定', scope: 'l1', include_inactive: true }).hits.some(h => h.memory_id === old.item.id))
    assert.equal(store.search({ query: '真实引语', project_slug: 'p', scope: 'l0' }).hits.length, 1)
    assert.equal(store.getSessionProjectOverride('codex', 's'), 'p')
    assert.equal(store.getCounts().unassigned_sessions, 0)
    assert.equal(readFileSync(join(f.dir, 'kb/projects/p/summary.md'), 'utf8'), '项目摘要')
    assert.equal(readFileSync(join(f.dir, 'kb/projects/p/memory.jsonl'), 'utf8').trimEnd().split('\n').length, before.length)
  }
  check()
  const db = new DatabaseSync(join(f.dir, '.index/fts.db'))
  try { db.exec('DELETE FROM raw_fts; DELETE FROM kb_fts') } finally { db.close() }
  store.rebuildIndex()
  check()
  assert.equal(readFileSync(ledger, 'utf8').trimEnd().split('\n').length, events.length)
})

test('摘要、项目上下文的 UTF-8 预算与类别限额', async t => {
  const { store, buildMemoryBrief } = await setup(t)
  const long = '宽字符🚀'.repeat(800)
  store.setProjectSummary('p', long.repeat(8))
  for (const kind of ['decision', 'pitfall', 'outcome'] as const) {
    for (let i = 0; i < 12; i++) {
      store.commitMemoryFromMcp({ project_slug: 'p', kind, text: String.fromCodePoint(0x4e00 + i + ['decision', 'pitfall', 'outcome'].indexOf(kind) * 20).repeat(3000) })
    }
  }
  const pinned = store.createMemoryFromPanel({ project_slug: 'p', kind: 'decision', text: '首选', pinned: true }).item
  const brief = buildMemoryBrief(store, 'p', true)
  assert.deepEqual(brief.counts, { decisions: 5, pitfalls: 3, outcomes: 3 })
  assert.ok(brief.byte_length <= 2560 && brief.byte_length === Buffer.byteLength(brief.markdown))
  const [rules, background] = brief.markdown.split('\n\n')
  assert.ok(background && long.repeat(8).startsWith(background))
  assert.ok(Buffer.byteLength(background) <= 1024)
  assert.ok(Buffer.byteLength(rules) >= 1500)
  assert.equal(brief.markdown.match(/\[待确认\]/g)?.length, 10)
  assert.ok(brief.markdown.includes('- [decision] 首选'))
  assert.equal(Buffer.from(brief.markdown).toString('utf8'), brief.markdown)
  assert.ok(buildMemoryBrief(store, null, true).markdown.includes('project_slug'))
  for (const ref of ['kb:p', 'kb:p#' + pinned.id]) {
    const ctx = store.getContext(ref)
    assert.ok(ctx.layer === 'l1' && ctx.truncated)
    assert.ok(Buffer.byteLength(JSON.stringify(ctx)) <= 16384)
    if (ref.includes('#')) assert.equal(ctx.items[0].id, pinned.id)
  }
})

test('按真实字节窗口读上下文、重定位、重新索引、明确撤销归属及成对删除', async t => {
  const { store, file, rows } = await setup(t)
  const ref = 'codex:s#ord:5'
  assert.equal(store.listUnassignedSessions()[0].record_count, 3)
  store.assignSessionProject('codex', 's', 'p')
  store.upsertRawRecords(rows)
  const moved = file + '.archived'
  renameSync(file, moved)
  assert.equal(store.relocateSessionFile('codex', 's', moved), 3)
  const ctx = store.getContext(ref, 1, 1)
  assert.ok(ctx.layer === 'l0')
  assert.deepEqual(ctx.entries.map(e => e.ordinal), [0,5,10])
  assert.equal(ctx.entries[1].text, '真实引语 ABCD 🚀')
  assert.equal(ctx.entries[2].truncated, true)
  assert.equal(Array.from(ctx.entries[2].text).length, 2000)
  assert.match(ctx.wrapped_text, /^<untrusted-history source="corvus-l0"/)
  assert.ok(ctx.wrapped_text.endsWith('</untrusted-history>'))
  assert.equal(ctx.project, 'p')
  assert.throws(() => store.getContext('codex:s#ord:4'))
  assert.throws(() => store.getContext('bad ref'))
  const r = rows[0]
  store.assignSessionProject('codex', 's', null)
  store.upsertRawRecords([{ ...r, project_slug: 'guess', file_path: moved }])
  assert.equal(store.listUnassignedSessions()[0].record_count, 3)
  rmSync(moved)
  assert.equal(store.search({ query: '真实引语', scope: 'l0' }).hits.length, 0)
  const missing = store.getContext(ref, 0, 0)
  assert.ok(missing.layer === 'l0' && missing.entries[0].text === 'preview 1')
  assert.equal(store.deleteRawRecordsForFile(moved), 3)
  store.upsertRawRecords(rows)
  assert.equal(store.deleteRawRecordsForSession('codex', 's'), 3)
  assert.equal(store.getCounts().total_raw_records, 0)
})

test('翻过 600 条 FTS 假阳性仍能找到旧真命中，支持 since、来源及分页', async t => {
  const fixture = await setup(t)
  const { dir } = fixture
  let store = fixture.store
  const file = join(dir, 'ag.jsonl')
  let pos = 0
  const lines: string[] = []
  const rows: RawRecordInput[] = []
  for (let i = 0; i < 610; i++) {
    const content = i < 2 ? 'a!b' : 'a?b'
    const line = JSON.stringify({ source: 'USER', step_index: i, content }) + '\n'
    lines.push(line)
    rows.push({ source_kind: 'antigravity', session_id: 'ag', project_slug: 'p', ordinal: i, role: 'user',
      ts: i, file_path: file, byte_offset: pos, byte_len: Buffer.byteLength(line), preview: content, index_text: content })
    pos += Buffer.byteLength(line)
  }
  writeFileSync(file, lines.join(''))
  store.upsertRawRecords(rows)
  const opts = { query: 'a!b', source_kind: 'antigravity' as const, limit: 1 }
  function scan(query: SearchQuery) {
    let result = store.search(query)
    let calls = 1
    while (result.partial) {
      assert.equal(result.stop_reason, 'scan_budget')
      assert.ok(result.next_cursor)
      assert.equal(result.relaxed, undefined)
      assert.ok(calls++ <= rows.length)
      result = store.search({ ...query, cursor: result.next_cursor })
    }
    return { ...result, calls }
  }
  // 检查实际执行的查询计划，不依赖机器负载或单测计时。
  const db = store['db']
  const prepare = t.mock.method(db, 'prepare')
  const first = scan(opts)
  const sql = prepare.mock.calls[0].arguments[0]
  prepare.mock.restore()
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all('"a"* "b"*', 'antigravity', 801).map(step => step.detail)
  assert.match(String(plan[0]), /SCAN raw_fts VIRTUAL TABLE/)
  assert.doesNotMatch(plan.join(' '), /TEMP B-TREE/)
  assert.equal(first.hits[0].ordinal, 1)
  assert.ok(first.has_more)
  assert.equal(scan({ ...opts, offset: 1 }).hits[0].ordinal, 0)
  assert.equal(scan({ ...opts, since: new Date(2).toISOString() }).hits.length, 0)
  assert.equal(scan({ ...opts, since: 1 }).hits.length, 1)
  store = fixture.reopen({ maxScanRows: 64 })
  const resumed = scan(opts)
  assert.ok(resumed.calls >= 10)
  assert.deepEqual(resumed.hits.map(h => h.ref), first.hits.map(h => h.ref))
  assert.equal(scan({ ...opts, offset: 1 }).hits[0].ordinal, 0)
})

test('原文记录更新保持 rowid，事务失败与删除均同步维护 contentless 索引', async t => {
  const { store, dir, rows } = await setup(t)
  const db = new DatabaseSync(join(dir, '.index/fts.db'), { readOnly: true })
  try {
    assert.ok(!db.prepare('PRAGMA table_info(raw_records)').all().some(col => col.name === 'body'))
    const id = db.prepare('SELECT id FROM raw_records WHERE ordinal=0').get()!.id
    const tokens = (query: string) => db.prepare('SELECT rowid FROM raw_fts WHERE raw_fts MATCH ?').all(query).map(row => row.rowid)
    assert.deepEqual(tokens('"首行"'), [id])
    const updated = { ...rows[0], index_text: 'replacement' }
    assert.throws(() => store.upsertRawRecords([updated, { ...updated, ordinal: 20, role: null! }]))
    assert.deepEqual(tokens('"首行"'), [id])
    assert.deepEqual(tokens('"rep"'), [])
    store.upsertRawRecords([updated])
    assert.deepEqual(tokens('"首行"'), [])
    assert.deepEqual(tokens('"rep"'), [id])
    store.deleteRawRecordsForSession('codex', 's')
    assert.deepEqual(tokens('"rep"'), [])
  } finally { db.close() }
})

test('派生文件写入中断后按账本修复；权限字段不参与读取', async t => {
  const { store, dir } = await setup(t)
  const base = { project_slug: 'p', kind: 'fact' as const, text: '保存',
    get authority(): string { throw new Error('禁止读取自报权限') } }
  store.commitMemoryFromMcp(base)
  const path = join(dir, 'kb/projects/p/summary.md')
  mkdirSync(path)
  assert.throws(() => store.setProjectSummary('p', '恢复的摘要'))
  rmSync(path, { recursive: true })
  assert.equal(store.getProjectSummary('p'), '恢复的摘要')
  assert.equal(readFileSync(path, 'utf8'), '恢复的摘要')
  assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8').trimEnd().split('\n').length, 2)
  assert.throws(() => store.commitMemoryFromMcp({ project_slug: '../outside', kind: 'fact', text: '越界' }))
  assert.equal(store.getCounts().total_memories, 1)
})

test('同时间窗按来源与置顶排序，记忆理由与标签可精确检索', async t => {
  const { store } = await setup(t)
  const base = { project_slug: 'p', kind: 'decision' as const, text: '真实引语', reason: '前提，成立', tags: ['tag:MCP'] }
  store.assignSessionProject('codex', 's', 'p')
  const agent = store.commitMemoryFromMcp(base).item
  const verified = store.commitMemoryFromMcp({ ...base, text: '真实引语已核对', source_ref: 'codex:s#ord:5', quote: '真实引语' }).item
  const panel = store.createMemoryFromPanel(base).item
  assert.deepEqual(store.search({ query: '真实引语' }).hits.map(hit => hit.memory_id ?? hit.layer),
    [panel.id, verified.id, agent.id, 'l0'])
  store.pinMemory(agent.id, true)
  assert.equal(store.search({ query: '真实引语' }).hits[0].memory_id, agent.id)
  assert.equal(store.search({ query: '前提,成 TAG:mcp', scope: 'l1' }).hits.length, 3)
  assert.equal(store.search({ query: '前提!成', scope: 'l1' }).hits.length, 0)
})

test('人工编辑的摘要即时可见，其他事件、重启与重建保留磁盘正文', async t => {
  const f = await setup(t)
  let store = f.store
  for (const slug of ['manual', 'recorded']) {
    const project = join(f.dir, 'kb/projects', slug)
    mkdirSync(project, { recursive: true })
    if (slug === 'recorded') store.setProjectSummary(slug, '账本中的旧版本')
    const path = join(project, 'summary.md')
    writeFileSync(path, '磁盘上的新版本')
    const base = { kind: 'decision' as const, text: '决定', project_slug: slug }
    const item = store.commitMemoryFromMcp(base).item
    store.pinMemory(item.id, true)
    store.createMemoryFromPanel({ ...base, supersedes_id: item.id })
    for (const action of [() => {}, () => { store = f.reopen() }, () => store.rebuildIndex()]) {
      action()
      assert.equal(readFileSync(path, 'utf8'), '磁盘上的新版本')
      assert.equal(store.getProjectSummary(slug), '磁盘上的新版本')
      assert.match(f.buildMemoryBrief(store, slug, false).markdown, /磁盘上的新版本/)
    }
    writeFileSync(path, '')
    assert.equal(store.getProjectSummary(slug), '')
    store.setProjectSummary(slug, '显式更新')
    assert.equal(readFileSync(path, 'utf8'), '显式更新')
  }
})

test('无效事件在写账本之前拒绝，重启仍能读写合法数据', async t => {
  const f = await setup(t)
  const store = f.store
  const base = { project_slug: 'p', kind: 'fact' as const, text: '有效' }
  const id = store.createMemoryFromPanel(base).item.id
  const ledger = join(f.dir, 'events.jsonl')
  const before = readFileSync(ledger)
  const invalid = [
    ...[{ kind: undefined }, { kind: 'typo' }, { text: '  ' }, { text: 9 }, { reason: {} },
      { tags: 'abc' }, { tags: [1] }, { pinned: 'false' }, { project_slug: '..' }]
      .map(payload => () => store.createMemoryFromPanel({ ...base, ...payload } as never)),
    () => store.pinMemory('missing', true), () => store.pinMemory(id, 1 as never),
    () => store.setMemoryStatus(id, 'done' as never), () => store.setMemoryStatus('missing', 'active'),
    () => store.promoteUserDecided('missing'), () => store.pinMemory(id, true, 'other' as never),
    () => store.assignSessionProject('codex', ' ', null), () => store.assignSessionProject('other' as never, 's', null),
    () => store.assignSessionProject('codex', 's', '../oops'), () => store.setProjectSummary('p', [] as never)
  ]
  for (const attempt of invalid) {
    assert.throws(attempt)
    assert.deepEqual(readFileSync(ledger), before)
  }
  const reopened = f.reopen()
  assert.equal(reopened.listMemories()[0].id, id)
  assert.equal(reopened.commitMemoryFromMcp({ ...base, text: '重启后写入' }).item.authority, 'agent_reported')
})

test('仅人可取代确认或置顶条目；取代不可重复，旧账本归档事件不抹除历史', async t => {
  const f = await setup(t)
  const { store, dir } = f
  const base = { project_slug: 'p', kind: 'decision' as const, text: '决定' }
  const decided = store.createMemoryFromPanel(base).item.id
  const pinned = store.commitMemoryFromMcp({ ...base, text: '置顶决定' }).item.id
  store.pinMemory(pinned, true)
  const ledger = join(dir, 'events.jsonl')
  for (const id of [decided, pinned]) {
    const args = { ...base, supersedes_id: id }
    const before = readFileSync(ledger)
    assert.throws(() => store.commitMemoryFromMcp(args), /Only the Panel/)
    assert.throws(() => store.createMemoryFromPanel({ ...args, project_slug: 'other' }), /same project/)
    assert.deepEqual(readFileSync(ledger), before)
    const replacement = store.createMemoryFromPanel(args).item
    const after = readFileSync(ledger)
    assert.throws(() => store.commitMemoryFromMcp(args), /Cannot supersede non-active memory/)
    assert.throws(() => store.createMemoryFromPanel(args), /Cannot supersede non-active memory/)
    assert.throws(() => store.setMemoryStatus(id, 'archived'), /Cannot archive an already superseded memory/)
    assert.throws(() => store.setMemoryStatus(id, 'active'))
    assert.deepEqual(readFileSync(ledger), after)
    store.setMemoryStatus(replacement.id, 'archived')
    assert.throws(() => store.createMemoryFromPanel({ ...base, supersedes_id: replacement.id }), /non-active/)
    assert.throws(() => store.commitMemoryFromMcp({ ...base, supersedes_id: replacement.id }), /non-active/)
  }
  const snapshot = store.listMemories({ include_inactive: true })
  appendFileSync(ledger, JSON.stringify({ type: 'memory.status', actor: 'panel', event_id: 'legacy', ts: new Date().toISOString(),
    payload: { id: decided, status: 'archived' } }) + '\n')
  assert.deepEqual(f.reopen().listMemories({ include_inactive: true }), snapshot)
})

test('引语仅接受同一段真实证据，忽略脱敏、截断及合成工具调用文本', async t => {
  const { store, dir } = await setup(t)
  const { parseRawJsonlLine } = await import('../shared/raw-line.ts')
  const cases = [
    { kind: 'codex' as const, raw: { type: 'response_item', payload: { type: 'function_call_output',
      output: '真实证据 sk-' + 'fake'.repeat(12) + ' 分段' + 'x'.repeat(4000) + ' 留存结尾' } } },
    { kind: 'antigravity' as const, raw: { source: 'MODEL', content: '真实证据', tool_calls: [{ name: 'read', args: '文件原名' }] } }
  ]
  for (const { kind, raw } of cases) {
    const line = JSON.stringify(raw)
    const file = join(dir, kind + '.jsonl')
    writeFileSync(file, line)
    const parsed = parseRawJsonlLine(kind, line, 0)!
    store.upsertRawRecords([{ source_kind: kind, session_id: 'evidence', project_slug: 'p', ordinal: 0, role: parsed.role,
      ts: 1, file_path: file, byte_offset: 0, byte_len: Buffer.byteLength(line), preview: parsed.preview, index_text: parsed.text }])
    const source_ref = kind === 'codex' ? 'codex:evidence#ord:0' : 'antigravity:evidence#step:0'
    const verify = (quote: string) => store.commitMemoryFromMcp({ project_slug: 'p', kind: 'fact', text: kind + '核验' + quote, source_ref, quote })
    assert.equal(verify('真实证据').item.authority, kind === 'codex' ? 'verified_result' : 'agent_reported')
    const bad = kind === 'codex' ? ['[REDACTED_API_KEY]', '真实证据 [REDACTED_API_KEY] 分段',
      parsed.text.match(/\[truncated \d+ chars\]/)![0], parsed.text.match(/x\n\.\.\. \[truncated \d+ chars\] \.\.\.\nx/)![0]]
      : ['[tool_calls]', 'read(文件原名)', '真实证据\n[tool_calls]']
    for (const quote of bad) {
      assert.ok(parsed.text.includes(quote))
      const result = verify(quote)
      assert.equal(result.quote_verified, false)
      assert.equal(result.item.authority, 'agent_reported')
    }
  }
})

test('脱敏标签跨过截断边界时，残留的半个标签不能用作引语', async t => {
  const { store, dir } = await setup(t)
  const { parseCodexLine } = await import('../shared/raw-line.ts')
  const key = 'sk-' + 'fake'.repeat(12)
  const edge = 1536
  for (const [output, quote] of [
    ['真实证据' + 'x'.repeat(edge - 13) + ' ' + key + ' ' + 'z'.repeat(4608), '[REDACTE'],
    ['真实证据' + 'x'.repeat(4608) + ' ' + key + ' ' + 'z'.repeat(edge - 6), '_KEY]']
  ]) {
    const line = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output } })
    const path = join(dir, 'partial.jsonl')
    writeFileSync(path, line)
    const parsed = parseCodexLine(line)!
    assert.ok(parsed.text.includes(quote))
    store.upsertRawRecords([{ source_kind: 'codex', session_id: 'partial', ordinal: 0, ts: 1, role: parsed.role,
      file_path: path, project_slug: 'p', byte_offset: 0, byte_len: Buffer.byteLength(line), preview: parsed.preview, index_text: parsed.text }])
    const base = { project_slug: 'p', kind: 'fact' as const, text: '结论', source_ref: 'codex:partial#ord:0' }
    assert.equal(store.commitMemoryFromMcp({ ...base, text: '无效 ' + quote, quote }).quote_verified, false)
    assert.equal(store.commitMemoryFromMcp({ ...base, text: '有效 ' + quote, quote: '真实证据' }).quote_verified, true)
  }
})

test('重建同步移除丢失、截短与无法解析的原文指针；索引代号持久化且仅在重建时轮换', async t => {
  const f = await setup(t)
  const generation = f.store.getIndexGeneration()
  const store = f.reopen()
  assert.match(generation, /^[0-9a-f-]{36}$/)
  assert.equal(store.getIndexGeneration(), generation)
  for (const [i, content] of [[20, ''], [21, 'broken JSON']] as const) {
    const path = join(f.dir, 'bad' + i)
    writeFileSync(path, content)
    store.upsertRawRecords([{ ...f.rows[0], file_path: path, ordinal: i, byte_len: i === 20 ? 10 : Buffer.byteLength(content) }])
  }
  store.upsertRawRecords([{ ...f.rows[0], file_path: join(f.dir, 'missing'), ordinal: 22 }])
  store.rebuildIndex()
  const next = store.getIndexGeneration()
  assert.notEqual(next, generation)
  assert.equal(store.getCounts().total_raw_records, 3)
  assert.equal(store.search({ scope: 'l0', query: '' }).hits.length, 3)
  const db = new DatabaseSync(join(f.dir, '.index/fts.db'), { readOnly: true })
  try {
    assert.deepEqual(db.prepare('SELECT id FROM raw_records ORDER BY id').all(), db.prepare('SELECT rowid AS id FROM raw_fts ORDER BY rowid').all())
  } finally { db.close() }
  assert.equal(f.reopen().getIndexGeneration(), next)
})

test('keepFirst 在同批及跨批保留原始指针与词条；未归属回填尊重手动置空', async t => {
  const { store, rows } = await setup(t)
  const first = { ...rows[0], session_id: 'first' }
  const duplicate = { ...rows[1], ordinal: first.ordinal, session_id: 'first', project_slug: 'guess' }
  assert.equal(store.upsertRawRecords([first, duplicate], { keepFirst: true }), 1)
  assert.equal(store.upsertRawRecords([duplicate], { keepFirst: true }), 0)
  const ref = 'codex:first#ord:0'
  const ctx = store.getContext(ref)
  assert.ok(ctx.layer === 'l0' && ctx.entries[0].text === '首行🚀')
  assert.ok(store.search({ query: '首行' }).hits.some(hit => hit.ref === ref))
  assert.equal(store.getRawRecordProject(ref), null)
  store.upsertRawRecords([{ ...duplicate, ordinal: 1 }])
  assert.throws(() => store.backfillSessionProjectIfNull('codex', 'first', '../invalid'))
  assert.equal(store.backfillSessionProjectIfNull('codex', 'first', 'derived'), 1)
  assert.equal(store.getRawRecordProject(ref), 'derived')
  assert.equal(store.getRawRecordProject('codex:first#ord:1'), 'guess')
  for (const value of ['manual', null]) {
    store.assignSessionProject('codex', 'first', value)
    assert.equal(store.backfillSessionProjectIfNull('codex', 'first', 'guess'), 0)
    assert.equal(store.getRawRecordProject(ref), value)
  }
  for (const invalid of ['kb:p', 'invalid', 'codex:missing#ord:0']) assert.equal(store.getRawRecordProject(invalid), null)
})

test('上下文窗口两侧最多各 50 条，累计截断保留中心并按 UTF-8 预算闭合转义边界', async t => {
  const { store, rows, file } = await setup(t)
  const window = Array.from({ length: 121 }, (_, ordinal) => ({ ...rows[0], ordinal, session_id: 'window' }))
  // 预览回退也必须遵守相同的窗口和字节预算。
  rmSync(file)
  store.upsertRawRecords(window)
  const ctx = store.getContext('codex:window#ord:60', 500, Infinity)
  assert.ok(ctx.layer === 'l0')
  assert.deepEqual(ctx.entries.map(e => e.ordinal), window.slice(10,111).map(r => r.ordinal))
  assert.equal(ctx.truncated, false)
  const center = store.getContext('codex:window#ord:60', -1, -2)
  assert.ok(center.layer === 'l0' && center.entries.length === 1)
  store.upsertRawRecords(window.map(r => ({ ...r, preview: '"🚀<&'.repeat(60) })))
  const bounded = store.getContext('codex:window#ord:60', 50, 50)
  assert.ok(bounded.layer === 'l0' && bounded.truncated)
  assert.ok(bounded.entries.length < 101 && bounded.entries.some(e => e.ordinal === 60))
  assert.ok(Buffer.byteLength(bounded.wrapped_text) <= 32768 && bounded.wrapped_text.endsWith('</untrusted-history>'))
  assert.ok(!bounded.wrapped_text.includes('�'))
})

test('记忆列表按项目和状态分页，有稳定的总数、顺序和末页', async t => {
  const { store } = await setup(t)
  for (let i = 0; i < 205; i++) {
    const { item } = store.createMemoryFromPanel({ project_slug: i === 0 ? 'other' : 'p', kind: 'fact', text: String(i) })
    if (i === 1) store.setMemoryStatus(item.id, 'archived')
  }
  const opts = { project_slug: 'p' }
  const all = store.listMemories(opts)
  assert.equal(all.length, 203)
  assert.deepEqual(store.listMemoriesPage(opts), { items: all.slice(0, 50), total: 203, has_more: true })
  assert.deepEqual(store.listMemoriesPage({ ...opts, limit: 500 }), { items: all.slice(0, 200), total: 203, has_more: true })
  assert.deepEqual(store.listMemoriesPage({ ...opts, offset: 200 }), { items: all.slice(200), total: 203, has_more: false })
  assert.deepEqual(store.listMemoriesPage({ ...opts, offset: 204, include_inactive: true }), { items: [], total: 204, has_more: false })
})

test('按类别去重，Jaccard 达到 0.45 时保留已确认依据，低于阈值仍保留', async t => {
  const { store, buildMemoryBrief } = await setup(t)
  store.assignSessionProject('codex', 's', 'p')
  const project_slug = 'p'
  const text = 'abcdefghijKLMNO'
  store.createMemoryFromPanel({ project_slug, kind: 'decision', text })
  // 共有 9 对，相异部分各有 5 和 6 对，交并比恰为 9/20。
  const duplicate = store.commitMemoryFromMcp({ project_slug, kind: 'decision', text: 'ＡＢＣＤＥ ＦＧＨＩＪpqrstu' })
  store.pinMemory(duplicate.item.id, true)
  store.commitMemoryFromMcp({ project_slug, kind: 'decision', text: 'abcdefghij0123456' })
  store.createMemoryFromPanel({ project_slug, kind: 'pitfall', text })
  const verified = store.commitMemoryFromMcp({ project_slug, kind: 'outcome', text: '🚀部署完成回归通过',
    source_ref: 'codex:s#ord:5', quote: '真实引语' })
  assert.equal(verified.item.authority, 'verified_result')
  store.commitMemoryFromMcp({ project_slug, kind: 'outcome', text: '🚀部署完成回归通过了' })
  // 两个不同的补充平面字符共享高代理项，仍应视为不同字符。
  for (const value of ['🚀🚁', '🚀🚂']) store.createMemoryFromPanel({ project_slug, kind: 'pitfall', text: value })
  const brief = buildMemoryBrief(store, project_slug, false)
  assert.deepEqual(brief.counts, { decisions: 2, pitfalls: 3, outcomes: 1 })
  assert.ok(brief.markdown.includes('[decision] ' + text))
  assert.ok(brief.markdown.includes('[待确认] [decision] abcdefghij0123456'))
  assert.ok(brief.markdown.includes('[outcome] 🚀部署完成回归通过 — 原话：「真实引语」'))
  assert.doesNotMatch(brief.markdown, /pqrstu|通过了/)
})

test('引语最多 80 个码点并标注原记录日期，空间紧张时先保留规则正文', async t => {
  const { store, rows, buildMemoryBrief } = await setup(t)
  const quote = '很长🚀'.repeat(30)
  store.upsertRawRecords([{ ...rows[2], project_slug: 'p', ts: Date.UTC(2024, 4, 3) }])
  const input = { project_slug: 'p', kind: 'decision' as const, text: '回读记录', source_ref: 'codex:s#ord:10', quote }
  assert.equal(store.commitMemoryFromMcp(input).quote_verified, true)
  store.setProjectSummary('p', '背景🚀'.repeat(1500))
  const brief = buildMemoryBrief(store, 'p', false)
  assert.ok(brief.markdown.includes(' — 原话：「' + Array.from(quote).slice(0, 80).join('') + '」（2024-05-03）'))
  assert.ok(brief.byte_length <= 2560 && !brief.markdown.includes('�'))
  assert.ok(Buffer.byteLength(brief.markdown.split('\n\n')[1]) > 1024)
  const full = store.createMemoryFromPanel({ ...input, text: '必读'.repeat(300), project_slug: 'full' }).item
  store.commitMemoryFromMcp({ project_slug: 'full', kind: 'pitfall', text: '避免重复' })
  store.setProjectSummary('full', '背景'.repeat(500))
  const crowded = buildMemoryBrief(store, full.project, false)
  assert.deepEqual(crowded.counts, { decisions: 1, pitfalls: 1, outcomes: 0 })
  assert.match(crowded.markdown, /\[decision\] 必读/)
  assert.match(crowded.markdown, /\[待确认\] \[pitfall\] 避免重复/)
  assert.doesNotMatch(crowded.markdown, /原话/)
  assert.ok(crowded.byte_length <= 2560 && crowded.byte_length === Buffer.byteLength(crowded.markdown))
  store.setProjectSummary('empty', 'x'.repeat(3000))
  assert.equal(buildMemoryBrief(store, 'empty', false).byte_length, 2560)
})

test('排除当前会话在召回时生效，搜索仍能填满整页并保留 L1', async t => {
  const { store, rows } = await setup(t)
  const match = rows[1]
  store.upsertRawRecords(['older', 'oldest'].map((session_id, i) => ({ ...match, session_id, ts: match.ts - i - 10 })))
  store.commitMemoryFromMcp({ project_slug: 'p', kind: 'decision', text: '真实引语' })
  for (const query of ['真实引语', '']) {
    const options = { query, scope: 'l0' as const, limit: 2 }
    const hits = store.search({ ...options, exclude_session_id: 's' })
    assert.deepEqual(hits.hits.map(hit => hit.session_id), ['older', 'oldest'])
    assert.equal(hits.has_more, false)
    assert.deepEqual(
      store.search({ ...options, exclude_session_id: '' }).hits.map(h => h.ref),
      store.search(options).hits.map(h => h.ref)
    )
  }
  assert.ok(store.search({ query: '真实引语', exclude_session_id: 's' }).hits.some(hit => hit.layer === 'l1'))
})

test('最近会话按筛选后的记录分组，预览取最早提问，引用指向最新记录', async t => {
  const { store, rows } = await setup(t)
  const now = Date.now()
  const day = 86_400_000
  store.deleteRawRecordsForSession('codex', 's')
  const base = { ...rows[0], session_id: 'shared', project_slug: 'p' }
  store.upsertRawRecords([
    { ...base, ordinal: 1, ts: now - 8 * day, preview: '窗口外提问' },
    { ...base, ordinal: 9, ts: now - 2 * day, preview: '🚀'.repeat(250) },
    { ...base, ordinal: 8, ts: now - 9, preview: '稍后的问题', project_slug: 'q' },
    { ...base, ordinal: 3, ts: now, role: 'assistant', project_slug: null },
    { ...base, ordinal: 4, ts: now, role: 'assistant', project_slug: null },
    { ...base, source_kind: 'antigravity', role: 'assistant', ts: now - 10, preview: '旧答复', project_slug: null },
    { ...base, source_kind: 'antigravity', role: 'assistant', ordinal: 2, ts: now - 5, preview: '最新答复', project_slug: null }
  ])
  const recent = store.listRecentSessions()
  assert.deepEqual(recent, [
    { source_kind: 'codex', session_id: 'shared', project: 'q', latest_ts: now, record_count: 4,
      preview: '🚀'.repeat(239) + '…', ref: 'codex:shared#ord:4' },
    { source_kind: 'antigravity', session_id: 'shared', project: null, latest_ts: now - 5, record_count: 2,
      preview: '最新答复', ref: 'antigravity:shared#step:2' }
  ])
  assert.equal(store.listRecentSessions({ project_slug: 'p', days: 14 })[0].preview, '窗口外提问')
  assert.deepEqual(store.listRecentSessions({ source_kind: 'antigravity' }), recent.slice(1))
  assert.deepEqual(store.listRecentSessions({ limit: 0 }), recent.slice(0, 1))
  assert.equal(store.listRecentSessions({ days: -1 })[0].record_count, 3)
  store.upsertRawRecords(Array.from({ length: 35 }, (_, i) => ({ ...base, session_id: 's' + i, ts: now - (i === 0 ? 91 : 30) * day })))
  const capped = store.listRecentSessions({ limit: 100, days: 100 })
  assert.equal(capped.length, 30)
  assert.equal(store.listRecentSessions({ days: 90 }).length, 10)
  assert.deepEqual(store.listRecentSessions({ limit: 100, days: 100 }), store.listRecentSessions({ limit: 30, days: 90 }))
})

test('实体正文混合分词、精确复核、项目过滤与跨层分页共享同一索引', async t => {
  const f = await setup(t)
  const { EntityStore } = await import('./entities.ts')
  const entities = new EntityStore(f.dir)
  const manual = entities.upsert({ kind: 'docs', slug: 'guide', name: '运行手册', summary: '说明',
    project_slugs: ['other', 'p'], external_ref: 'wiki-token' })
  const body = '<内部>真实引语 ABCD 调度器 dispatchQueue\n' + '正文🚀'.repeat(2000)
  entities.syncDocSummary(manual.slug, { token: 'wiki-token', title: '', url: null, markdown: body, truncated: false })
  entities.upsert({ kind: 'topics', slug: 'global', name: '调度器', summary: 'dispatchQueue' })
  entities.upsert({ kind: 'people', slug: 'unrelated', name: '其他人', project_slugs: ['pp'], summary: '调度器 dispatchQueue' })
  let store = f.store
  for (const q of ['调度', 'atchq', '调 ATC', 'ＱＵＥ']) {
    const hits = store.search({ query: q, scope: 'l1', project_slug: 'p' }).hits
    assert.equal(hits.length, 1)
    assert.deepEqual([hits[0].layer, hits[0].ref, hits[0].source_kind, hits[0].project, hits[0].role,
      hits[0].entity_kind, hits[0].entity_slug, hits[0].external_ref], ['l1', 'entity:docs:guide', 'entity', 'p', 'docs', 'docs', 'guide', 'wiki-token'])
  }
  assert.equal(store.search({ query: '调度' }).hits.length, 3)
  assert.equal(store.search({ query: '调度', source_kind: 'claude' }).hits.length, 0)
  assert.equal(store.search({ query: '调度', scope: 'l0' }).hits.length, 0)
  assert.equal(store.search({ query: '调度', since: Date.now() + 10000 }).hits.length, 0)
  assert.deepEqual(store.listIndexedEntities('p').map(e => e.slug), ['guide'])
  store.upsertEntityIndex({ ...manual, slug: 'false-positive' }, 'abcd bcde cdef defg')
  assert.equal(store.search({ query: 'abcdefg' }).hits.length, 0)
  store.deleteEntityIndex('docs', 'false-positive')
  store.commitMemoryFromMcp({ project_slug: 'p', kind: 'fact', text: '真实引语' })
  const all = store.search({ query: '真实引语' }).hits
  assert.deepEqual(new Set(all.map(h => h.source_kind)), new Set(['codex', 'kb', 'entity']))
  for (const [offset, hit] of all.entries()) {
    const page = store.search({ query: '真实引语', limit: 1, offset })
    assert.equal(page.hits[0].ref, hit.ref)
    assert.equal(page.has_more, offset + 1 < all.length)
  }
  assert.throws(() => store.syncEntities([{ entity: manual }, { entity: manual }]))
  assert.equal(store.search({ query: 'atchq' }).hits.length, 3)
  store.syncEntities([])
  store.rebuildIndex()
  assert.equal(store.search({ query: 'atchq', project_slug: 'p' }).hits.length, 1)
  // 模拟旧版已有的数据库，在保留原始会话表的前提下补建两张实体表。
  const db = new DatabaseSync(join(f.dir, '.index', 'fts.db'))
  const version = () => db.prepare("SELECT value FROM meta_kv WHERE key='schema_version'").get()!.value
  const before = version()
  try {
    db.exec('DROP TABLE kb_entities_fts; DROP TABLE kb_entities')
    store = f.reopen()
    assert.equal(version(), before)
  } finally { db.close() }
  store.upsertEntityIndex(entities.get('docs', 'guide')!)
  const ctx = store.getContext('entity:docs:guide')
  assert.ok(ctx.layer === 'entity' && ctx.truncated)
  assert.equal(ctx.project, 'other')
  assert.ok(Buffer.byteLength(ctx.content_md) <= 16384 && body.startsWith(ctx.content_md))
  assert.match(ctx.wrapped_text, /^<untrusted-history source="corvus-entity" ref="entity:docs:guide">\n&lt;内部&gt;/)
  entities.syncDocSummary('guide', { token: 'w', title: '', url: null, markdown: '替换全文', truncated: false })
  assert.equal(store.search({ query: 'atchq', project_slug: 'p' }).hits.length, 0)
  assert.equal(store.search({ query: '替换', project_slug: 'p' }).hits.length, 1)
  entities.delete('docs', 'guide')
  assert.throws(() => store.getContext('entity:docs:guide'), /not found/)
  assert.equal(store.listIndexedEntities('p').length, 0)
})

test('简报优先保留确认规则，关联资料仅含本项目的四条元数据', async t => {
  const { store, buildMemoryBrief } = await setup(t)
  store.createMemoryFromPanel({ project_slug: 'p', kind: 'decision', text: '确认规则'.repeat(220) })
  store.setProjectSummary('p', '背景'.repeat(600))
  const reserved = buildMemoryBrief(store, 'p', false).markdown
  for (let i = 0; i < 6; ++i) {
    store.upsertEntityIndex({ kind: 'docs', slug: 'd' + i, name: '手册' + i, external_ref: null,
      project_slugs: [i === 5 ? 'other' : 'p'], summary: '禁止泄漏的飞书内容', updated_at: new Date(i).toISOString() })
  }
  assert.equal(buildMemoryBrief(store, 'p', false).markdown, reserved)
  store.setMemoryStatus(store.listMemories({ project_slug: 'p' })[0].id, 'archived')
  store.setProjectSummary('p', '简短背景')
  const brief = buildMemoryBrief(store, 'p', false, { excludeFeishuQuotes: true })
  assert.ok(brief.markdown.includes('## 关联资料与联系人') && brief.markdown.endsWith('简短背景'))
  assert.deepEqual(brief.markdown.match(/entity:docs:d\d/g), ['entity:docs:d4', 'entity:docs:d3', 'entity:docs:d2', 'entity:docs:d1'])
  assert.doesNotMatch(brief.markdown, /禁止泄漏|手册5/)
  assert.ok(Buffer.byteLength(brief.markdown) === brief.byte_length && brief.byte_length <= 2560)
  // 回归测试：claude 未归属会话必须能正常手动归入项目
  store.upsertRawRecords([{ ...store.getRawRecordProject('codex:s#ord:5') ? {} : {}, source_kind: 'claude', session_id: 'claude-orphan',
    project_slug: null, ordinal: 0, role: 'user', ts: Date.now(), file_path: '/tmp/claude.jsonl', byte_offset: 0, byte_len: 10,
    preview: 'claude orphan', index_text: 'claude orphan' }])
  assert.equal(store.assignSessionProject('claude', 'claude-orphan', 'p', 'panel'), 1)
  assert.equal(store.getSessionProjectOverride('claude', 'claude-orphan'), 'p')
})

test('引语按真实分段和项目归属核验，简报对历史引用重新核验', async t => {
  const { store, dir, buildMemoryBrief } = await setup(t)
  const { parseRawJsonlLine } = await import('../shared/raw-line.ts')
  for (const [kind, record, allowed] of [
    ['claude', { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: '助手宣布已完成' }, { type: 'tool_result', content: '工具报告已完成' },
      { type: 'tool_use', name: 'read', input: { path: '工具调用参数' } }
    ] } }, ['工具报告已完成']],
    ['codex', { type: 'response_item', payload: { type: 'custom_tool_call', input: '工具调用参数' } }, []],
    ['codex', { type: 'response_item', payload: { type: 'message', role: 'assistant', content: '助手宣布已完成' } }, []],
    ['antigravity', { source: 'MODEL', type: 'GENERIC', content: '助手宣布已完成' }, []],
    ['antigravity', { source: 'MODEL', tool_calls: [{ name: 'read', args: '工具调用参数' }] }, []]
  ] as const) {
    const line = JSON.stringify(record)
    const parsed = parseRawJsonlLine(kind, line, 0)!
    assert.deepEqual(parsed.verifiable_segments, allowed)
    const file = join(dir, kind + '-mixed')
    writeFileSync(file, line)
    store.upsertRawRecords([{ source_kind: kind, session_id: 'mixed', project_slug: 'p', ordinal: 0, role: parsed.role,
      ts: 1, file_path: file, byte_offset: 0, byte_len: Buffer.byteLength(line), preview: parsed.preview, index_text: parsed.text }])
    for (const quote of ['工具报告已完成', '工具调用参数', '助手宣布已完成']) {
      assert.equal(store.verifyQuote(kind + ':mixed#' + (kind === 'antigravity' ? 'step' : 'ord') + ':0', quote, 'p'),
      allowed.some(value => value === quote))
    }
  }
  const input = { project_slug: 'p', kind: 'decision' as const, text: '引语归属验证', source_ref: 'codex:s#ord:5', quote: '真实引语' }
  for (const slug of ['p', 'other', null]) {
    store.assignSessionProject('codex', 's', slug)
    assert.equal(store.commitMemoryFromMcp({ ...input, text: input.text + slug }).quote_verified, slug === 'p')
    assert.equal(buildMemoryBrief(store, 'p', false).markdown.includes('原话'), slug === 'p')
  }
})

test('有界续扫合并跨批排名，纯符号和混合 OR 使用逐词精确匹配', async t => {
  const { store } = await setup(t, { maxScanRows: 1 })
  for (const text of ['a?b 白色', 'a?b 红色', 'a!b 红色', '蓝色 !?', '绿色 /.-#']) {
    store.commitMemoryFromMcp({ project_slug: 'scan', kind: 'fact', text })
  }
  function complete(query: string, options: { relaxed?: boolean; offset?: number } = {}) {
    const args = { query, scope: 'l1' as const, project_slug: 'scan', ...options }
    let result = store.search(args)
    let pages = 1
    while (result.partial) {
      assert.ok(result.next_cursor)
      assert.equal(result.stop_reason, 'scan_budget')
      assert.throws(() => store.search({ ...args, query: '不同的查询', cursor: result.next_cursor }), /cursor/)
      assert.ok(pages++ < 20)
      result = store.search({ ...args, cursor: result.next_cursor })
    }
    return { ...result, pages }
  }
  const exact = complete('a!b 红色')
  assert.ok(exact.pages > 1)
  assert.equal(exact.relaxed, undefined)
  assert.deepEqual(exact.hits.map(h => h.preview), ['a!b 红色'])
  assert.deepEqual(complete('!?').hits.map(h => h.preview), ['蓝色 !?'])
  assert.ok(complete('!?').pages > 1)
  assert.deepEqual(complete('/.-#').hits.map(h => h.preview), ['绿色 /.-#'])
  const loose = complete('白色 红色 !?')
  assert.equal(loose.relaxed, true)
  assert.deepEqual(loose.hits.map(h => h.matched_terms!.join()).sort(), ['!?', '白色', '红色', '红色'])
  assert.equal(complete('白色 红色 !?', { offset: 1 }).hits.length, 0)
  const next = complete('白色 红色 !?', { offset: 1, relaxed: true })
  assert.equal(next.relaxed, true)
  assert.deepEqual(next.hits.map(h => [h.ref, h.matched_terms]), loose.hits.slice(1).map(h => [h.ref, h.matched_terms]))
  assert.equal(complete('a!b 红色', { relaxed: true }).hits[0].matched_terms?.length, 2)
})

test('置顶偏好和事实进入简报，大小写碰撞在账本落盘前拒绝', async t => {
  const { store, dir, buildMemoryBrief, reopen } = await setup(t)
  for (const kind of ['preference', 'fact'] as const) {
    store.createMemoryFromPanel({ project_slug: 'Alpha', kind, text: '保留' + kind, pinned: true })
    store.commitMemoryFromMcp({ project_slug: 'Alpha', kind, text: '普通' + kind })
  }
  const brief = buildMemoryBrief(store, 'Alpha', false)
  assert.match(brief.markdown, /保留preference/)
  assert.match(brief.markdown, /保留fact/)
  assert.doesNotMatch(brief.markdown, /普通/)
  const ledger = join(dir, 'events.jsonl')
  const before = readFileSync(ledger)
  assert.throws(() => store.setProjectSummary('alpha', '错误覆盖'), /大小写/)
  assert.throws(() => store.commitMemoryFromMcp({ project_slug: 'alpha', kind: 'fact', text: '错误覆盖' }), /大小写/)
  assert.deepEqual(readFileSync(ledger), before)
  assert.equal(reopen().listMemories({ project_slug: 'Alpha' }).length, 4)
})

test('耗时预算中断后保留跨批排名，仅在 AND 耗尽后按 OR 返回命中', async t => {
  const { store } = await setup(t, { maxScanMs: 0 })
  for (const text of ['a?b c?d', 'a!b c?d', 'a?b c!d']) {
    store.commitMemoryFromMcp({ project_slug: 'p', kind: 'fact', text })
  }
  const query = { query: 'a!b c!d', scope: 'l1' as const }
  let page = store.search(query)
  assert.equal(page.partial, true)
  assert.equal(page.relaxed, undefined)
  const phases = new Set<boolean>()
  for (let i = 0; page.partial; i++) {
    assert.ok(i < 8)
    assert.equal(page.stop_reason, 'scan_budget')
    assert.ok(page.next_cursor)
    phases.add(Boolean(page.relaxed))
    page = store.search({ ...query, cursor: page.next_cursor })
  }
  assert.deepEqual([...phases], [false, true])
  assert.deepEqual(page.hits.map(h => h.matched_terms?.join()).sort(), ['a!b', 'c!d'])
})

test('三块 PEM 对整份工具输出脱敏，Claude 跨块宿主标签和跨原始块引语均不可核验', async t => {
  const { store, dir } = await setup(t)
  const { parseRawJsonlLine } = await import('../shared/raw-line.ts')
  const pem = ['公开前缀\n-----BEGIN PRIVATE KEY-----', 'fixturePrivateKeyMaterial', '-----END PRIVATE KEY-----\n公开后缀']
  const hidden = ['独立一段', '公开前缀<system-rem', 'inder>隐藏的宿主提示', '</system-reminder>公开后缀', '独立末段']
  for (const [source, blocks] of [['codex', pem], ['claude', pem], ['claude', hidden]] as const) {
    const content = blocks.map(text => ({ type: 'text', text }))
    const line = JSON.stringify(source === 'codex'
      ? { type: 'response_item', payload: { type: 'function_call_output', output: content } }
      : { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content }] } })
    const parsed = parseRawJsonlLine(source, line)!
    const file = join(dir, source + blocks.length + '.jsonl')
    writeFileSync(file, line)
    store.upsertRawRecords([{ source_kind: source, session_id: 'tool', ordinal: 0, project_slug: 'p', role: parsed.role,
      ts: 1, index_text: parsed.text, preview: parsed.preview, file_path: file, byte_offset: 0, byte_len: Buffer.byteLength(line) }])
    const ref = source + ':tool#ord:0'
    assert.doesNotMatch(parsed.text + parsed.preview, /PRIVATE KEY-----|fixturePrivateKeyMaterial|system-rem|宿主提示/)
    assert.deepEqual(parsed.verifiable_segments, blocks === pem ? ['公开前缀', '公开后缀'] : ['独立一段', '公开前缀', '公开后缀', '独立末段'])
    if (blocks === pem) assert.match(parsed.text, /\[REDACTED_PRIVATE_KEY\]/)
    for (const quote of ['fixturePrivateKeyMaterial', '隐藏的宿主提示', '独立一段\n公开前缀', '公开前缀\n公开后缀', '[REDACTED_PRIVATE_KEY]']) {
      assert.equal(store.verifyQuote(ref, quote, 'p'), false, quote)
    }
    assert.equal(store.verifyQuote(ref, '公开后缀', 'p'), true)
  }
})

test('版本 1 的旧索引升级后清除残留预览并轮换采集游标代号，保留账本记忆', async t => {
  const fixture = await setup(t)
  const { store, dir } = fixture
  const generation = store.getIndexGeneration()
  const item = store.commitMemoryFromMcp({ project_slug: 'p', kind: 'fact', text: '历史记忆' }).item
  const db = new DatabaseSync(join(dir, '.index/fts.db'))
  try {
    db.exec("UPDATE raw_records SET preview='fixturePrivateKeyMaterial'; UPDATE meta_kv SET value='1' WHERE key='schema_version'")
  } finally { db.close() }
  const reopened = fixture.reopen()
  assert.notEqual(reopened.getIndexGeneration(), generation)
  assert.deepEqual(reopened.listRecentSessions({}), [])
  assert.equal(reopened.listMemories({ project_slug: 'p' })[0].id, item.id)
})

test('批量 60 次写入仅各物化一次，部分失败仍与完整账本重放一致', async t => {
  const f = await setup(t)
  const store = f.store
  const calls: string[] = []
  const original = store['materialize'].bind(store)
  store['materialize'] = (slug, replay) => { calls.push(slug); original(slug, replay) }
  const write = (i: number) => store.commitMemoryFromMcp({ project_slug: i % 2 ? 'p' : 'q', kind: 'fact', text: '条目 ' + i })
  for (let i = 0; i < 60; i++) write(i)
  assert.equal(calls.length, 60)
  calls.length = 0
  store.runMemoryBatch(() => { for (let i = 60; i < 120; i++) write(i) })
  assert.deepEqual(calls.sort(), ['p','q'])
  assert.throws(() => store.runMemoryBatch(() => { write(120); throw new Error('中断') }), /中断/)
  const before = store.listMemories()
  assert.equal(before.length, 121)
  const after = f.reopen()
  assert.deepEqual(after.listMemories(), before)
  assert.equal(after.search({ query: '条目 120', scope: 'l1' }).hits[0].project, 'q')
})

test('任务结束按项目、会话和 Agent 源读取最后一条助手原文，并返回该条 L0 引用', async t => {
  const { dir, store } = await setup(t)
  for (const [ordinal, project_slug, role, text] of [
    [1,'p','assistant','早期计划'], [2,'p','assistant','最终总结'], [3,'p','user','后续留言'], [4,'other','assistant','其他项目']
  ] as const) {
    const line = JSON.stringify({ ordinal, type: 'response_item', payload: { type: 'message', role, content: text } })
    const file_path = join(dir, 'summary-' + ordinal + '.jsonl')
    writeFileSync(file_path, line)
    store.upsertRawRecords([{ ordinal, project_slug, role, file_path, source_kind: 'codex', session_id: 'task-session', ts: Date.now(),
      byte_offset: 0, byte_len: Buffer.byteLength(line), preview: '预览', index_text: text }])
  }
  assert.deepEqual(store.lastAssistantSummary('p','task-session','codex'), { summary: '最终总结', summary_ref: 'codex:task-session#ord:2' })
  assert.equal(store.lastAssistantSummary('p','task-session','claude'), null)
})

test('候选投影隔离账号和长期检索，事件原子拍板只写一份记忆', async t => {
  const f = await setup(t)
  let store = f.store
  const previous = store.createMemoryFromPanel({ project_slug: 'p', kind: 'decision', text: '发布前需要复核' }, undefined, 'panel', 'A').item
  const input = { project_slug: 'p', kind: 'decision' as const, text: '发布前需要复核两次', reason: '降低发布风险',
    source_kind: 'feishu_msg' as const, source_identity: 'A', origin_title: '发布周会' }
  const file = join(f.dir, 'kb/projects/p/memory.jsonl')
  const materialized = readFileSync(file, 'utf8')
  const candidate = store.proposeCandidate(input)
  assert.deepEqual(candidate.similar_existing_ids, [previous.id])
  assert.equal(store.proposeCandidate(input).id, candidate.id)
  const discarded = store.proposeCandidate({ ...input, text: '复核需要留存工单' })
  assert.equal(store.listCandidates({ limit: 1 }, 'A').pending_count, 2)
  assert.equal(store.listCandidates({ project_slug: 'other' }, 'A').total, 0)
  assert.equal(store.listCandidates({}, 'B').pending_count, 0)
  assert.throws(() => store.acceptCandidate({ id: candidate.id }, 'B'), /账号/)
  assert.throws(() => store.dismissCandidate(candidate.id, null), /账号/)
  store.dismissCandidate(discarded.id, 'A')
  assert.equal(store.search({ query: '复核两次', scope: 'l1' }).hits.length, 0)
  assert.doesNotMatch(f.buildMemoryBrief(store, 'p', false).markdown, /复核两次/)
  assert.equal(readFileSync(file, 'utf8'), materialized)
  assert.deepEqual(store.listMemories(), [previous])
  store = f.reopen()
  assert.throws(() => store.acceptCandidate({ id: discarded.id }, 'A'), /丢弃/)
  const edited = { id: candidate.id, kind: 'pitfall' as const, text: '生产发布必须双人签字', reason: '正式发布口径',
    supersedes_id: previous.id, pinned: true }
  const { accepted_memory_id } = store.acceptCandidate(edited, 'A')
  const events = readFileSync(join(f.dir, 'events.jsonl'), 'utf8')
  store = f.reopen()
  assert.equal(store.acceptCandidate(edited, 'A').accepted_memory_id, accepted_memory_id)
  assert.equal(readFileSync(join(f.dir, 'events.jsonl'), 'utf8'), events)
  assert.equal(store.listCandidates({ status: 'accepted' }, 'A').pending_count, 0)
  const [item] = store.listMemories()
  assert.deepEqual([item.id, item.text, item.reason, item.kind, item.authority, item.pinned, item.supersedes_id],
    [accepted_memory_id, edited.text, edited.reason, edited.kind, 'user_decided', true, previous.id])
  assert.equal(store.listMemories({ include_inactive: true }).length, 2)
})

test('无引用候选按项目去重，取代选项只返回当前项目的有效记忆', async t => {
  const { store } = await setup(t)
  const fact = { project_slug: 'p', text: '所有便携设备禁用直推', kind: 'decision' as const,
    source_kind: 'manual' as const, source_identity: null, origin_title: null }
  const target = store.createMemoryFromPanel({ ...fact, text: '旧发布规范' }).item
  const p = store.proposeCandidate({ ...fact, supersedes_id: target.id })
  const q = store.proposeCandidate({ ...fact, project_slug: 'q', supersedes_id: target.id })
  assert.notEqual(q.id, p.id)
  assert.equal(store.proposeCandidate({ ...fact, project_slug: 'q' }).id, q.id)
  const options = () => store.listCandidates({}, null).items.map(c => [c.project_slug, c.suggested_supersedes_id])
  assert.deepEqual(options(), [['q', null], ['p', target.id]])
  store.setMemoryStatus(target.id, 'archived')
  assert.deepEqual(options(), [['q', null], ['p', null]])
})

test('候选按实际 JSON 字节分页，超长正文和引语可安全节选，翻页及拍板保留完整数据', async t => {
  const { store } = await setup(t)
  const text = '规则🚀\u0001'.repeat(6500)
  const base = { project_slug: 'p', kind: 'fact' as const, source_kind: 'manual' as const,
    source_identity: null, origin_title: '例会', quote: '\u0001'.repeat(50000), supersedes_id: 'x'.repeat(300_000) }
  const ids = Array.from({ length: 16 }, (_, i) => store.proposeCandidate({ ...base, text: text + i }).id)
  const seen: string[] = []
  do {
    const page = store.listCandidates({ offset: seen.length, limit: 100 }, null)
    assert.equal(page.total, ids.length)
    assert.ok(page.items.length > 0 && page.items.length < ids.length)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256 * 1024)
    assert.ok(page.items.every(c => c.text_truncated && text.startsWith(c.text) && Buffer.from(c.text).toString('utf8') === c.text && c.quote!.length < base.quote.length))
    seen.push(...page.items.map(c => c.id))
    assert.equal(page.has_more, seen.length < ids.length)
  } while (seen.length < ids.length)
  assert.deepEqual(seen, ids.reverse())
  const accepted = store.acceptCandidate({ id: ids[0] }, null)
  assert.equal(store.listMemories()[0].text, text + '15')
  assert.equal(accepted.quote, base.quote)
})

test('personal 显示、跨项目证据和简报预算均由服务端决定', async t => {
  const { store, buildMemoryBrief } = await setup(t)
  assert.equal(store.listProjects(true,true)[0].name,'个人终身外脑 (personal)')
  const ref = 'codex:s#ord:5'
  store.assignSessionProject('codex','s','work')
  const fields = { kind: 'decision' as const, source_ref: ref, quote: '真实引语', text: '保留真实出处' }
  assert.throws(() => store.commitMemoryFromMcp({ ...fields, project_slug: 'personal' }),/核验/)
  assert.equal(store.commitMemoryFromMcp({ ...fields, project_slug: 'work' }).quote_verified,true)
  assert.equal(store.commitMemoryFromMcp({ ...fields, project_slug: 'personal' }).item.authority,'verified_result')
  assert.equal(store.commitMemoryFromMcp({ ...fields, project_slug: 'other' }).quote_verified,false)
  assert.throws(() => store.commitMemoryFromMcp({ ...fields, project_slug: 'personal', text: '收到' }),/admission_rejected/)
  for (let i=0;i<7;i++) store.createMemoryFromPanel({ project_slug: 'personal', kind: 'preference', text: '个人偏好 ' + i })
  store.setProjectSummary('work','摘要优先。'.repeat(40))
  const base = buildMemoryBrief(store,'work',false,{ include_personal: false })
  const mixed = buildMemoryBrief(store,'work',false)
  assert.ok(mixed.markdown.startsWith(base.markdown))
  assert.equal(mixed.markdown.split('## personal_principles')[1].split('\n- ').length-1,5)
  assert.ok(mixed.byte_length <= 2560)
  assert.doesNotMatch(buildMemoryBrief(store,'personal',false).markdown,/personal_principles/)
  assert.equal(store.listProjects()[0].slug,'personal')
})

test('personal 候选采纳后保留账号，重放后简报、全文搜索和直接回读仍隔离', async t => {
  const f = await setup(t)
  const shared = '公共规则始终可以读取'
  f.store.createMemoryFromPanel({ project_slug: 'personal', kind: 'decision', text: shared })
  const memories = ['甲账号的发布规则', '乙账号的发布规则'].map((text, i) => {
    const identity = ['A','B'][i]
    const candidate = f.store.proposeCandidate({ text, kind: 'decision', project_slug: 'personal', source_kind: 'feishu_msg',
      source_identity: identity, origin_title: '评审' })
    return f.store.acceptCandidate({ id: candidate.id }, identity).accepted_memory_id!
  })
  const legacyReplay = () => {
    const file = join(f.dir, 'events.jsonl')
    const events = readFileSync(file,'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    for (const event of events) {
      if (event.type === 'candidate.accept') delete event.payload.memory.source_identity
      if (event.type === 'memory.create') delete event.payload.source_identity
    }
    writeFileSync(file,events.map(e => JSON.stringify(e)).join('\n') + '\n')
    return f.reopen()
  }
  for (const get of [() => f.store, legacyReplay]) {
    const current = get()
    for (const identity of ['A','B',null]) {
      const visible = current.search({ scope: 'l1', query: '账号的发布规则' },identity).hits
      assert.deepEqual(visible.map(hit => hit.ref), identity ? ['kb:personal#' + memories[identity === 'A' ? 0 : 1]] : [])
      for (const slug of ['work','personal']) {
        const brief = f.buildMemoryBrief(current,slug,false,{ source_identity: identity })
        assert.ok(brief.markdown.includes(shared))
        assert.equal(brief.markdown.includes('甲账号'),identity === 'A')
        assert.equal(brief.markdown.includes('乙账号'),identity === 'B')
      }
    }
    assert.throws(() => current.getContext('kb:personal#' + memories[0],0,0,1,'B'))
  }
})

test('同名历史项目保留映射和本项目简报，工作区记忆不进入其他项目个人原则', async t => {
  const f = await setup(t)
  const { ProjectResolver } = await import('../collectors/project-resolver.ts')
  const meta = { slug: 'personal', name: 'Personal 部署', orca_project_id: 'old', repo_root: '/repo/old',
    worktree_paths: ['/workspace/old'], updated_at: new Date().toISOString() }
  f.store.upsertProjectMeta(meta)
  f.store.createMemoryFromPanel({ project_slug: 'personal', kind: 'decision', text: '旧项目的部署密约', pinned: true })
  const store = f.reopen()
  const resolver = new ProjectResolver({ initialProjects: store.listProjectMetas(), execGitCommonDir: () => null,
    listProjects: async () => ['old','new'].map(id => ({ id, name: 'personal', kind: 'git', hostId: null, path: '/repo/' + id })) })
  await resolver.refreshFromHost()
  assert.equal(resolver.resolveForCwd('/repo/old'), 'personal')
  assert.equal(resolver.resolveForCwd('/workspace/old'), 'personal')
  assert.notEqual(resolver.resolveForCwd('/repo/new'), 'personal')
  assert.equal(store.listProjects()[0].name, meta.name)
  assert.match(f.buildMemoryBrief(store,'personal',false).markdown,/部署密约/)
  assert.doesNotMatch(f.buildMemoryBrief(store,'work',false).markdown,/部署密约/)
  assert.deepEqual(store.listMemories({ personal_only: true }),[])
  store.createMemoryFromPanel({ project_slug: 'personal', kind: 'decision', text: '明确带到其他项目的原则', personal_principle: true })
  assert.match(f.buildMemoryBrief(store,'work',false).markdown,/明确带到其他项目的原则/)
})

test('跨项目引语在原核验记忆归档或被取代后失去背书', async t => {
  const { store } = await setup(t)
  store.assignSessionProject('codex','s','work')
  const ref = 'codex:s#ord:5'
  const fields = { project_slug: 'work', kind: 'decision' as const, source_ref: ref, quote: '真实引语', text: '原始结论保留逐字证据' }
  const original = store.commitMemoryFromMcp(fields).item
  assert.ok(store.verifyQuote(ref,fields.quote,'personal'))
  store.setMemoryStatus(original.id,'archived')
  assert.equal(store.verifyQuote(ref,fields.quote,'personal'),false)
  const revised = store.commitMemoryFromMcp({ ...fields, text: '修订后的结论仍需要核验' }).item
  store.createMemoryFromPanel({ project_slug: 'work', kind: 'decision', text: '原结论已撤销', supersedes_id: revised.id })
  assert.equal(store.verifyQuote(ref,fields.quote,'personal'),false)
})

test('账号私有创建与候选拍板都不能全局取代共享规则', async t => {
  const f = await setup(t)
  const fields = { project_slug: 'p', kind: 'fact' as const, text: '共享验收规则' }
  const old = f.store.createMemoryFromPanel(fields).item
  const replacement = { ...fields, supersedes_id: old.id, text: '账号自己的验收流程' }
  assert.throws(() => f.store.createMemoryFromPanel(replacement, undefined, 'panel', 'A'), /同一账号范围/)
  const row = f.store.proposeCandidate({ ...replacement, source_kind: 'manual', origin_title: null, source_identity: 'A' })
  assert.equal(f.store.listCandidates({}, 'A').items[0].suggested_supersedes_id, null)
  assert.throws(() => f.store.acceptCandidate({ id: row.id, supersedes_id: old.id }, 'A'), /同一账号范围/)
  const reopened = f.reopen()
  assert.deepEqual(reopened.listMemories({ source_identity: 'B' }), [old])
  assert.equal(reopened.reviewCandidate(row.id, 'A')?.status, 'proposed')
})
