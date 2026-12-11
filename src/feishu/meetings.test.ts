import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CorvusStore } from '../core/store.ts'
import { createDefaultFeishuConfig } from './config.ts'
import { formatLarkIso, LarkCliAdapter } from './lark-cli.ts'
import { FeishuTriageEngine } from './triage.ts'
import { MeetingCollector } from './meetings.ts'

const now = Date.parse('2026-12-08T12:00:00Z')
const cfg = { ...createDefaultFeishuConfig(), mode: 'lark-cli' as const, lark_cli_path: '/mock/lark-cli' }
const searchItem = { token: 'min_123', display_info: '周会', meta_data: { app_link: 'https://meeting.example/min_123', description: '本周议题' } }
const todos = [
  { todo_id: 'one', content: '复查发布', owner_id: 'ou_A', owner_name: '甲', due_time: String(now / 1000) },
  { todo_id: 'two', content: '整理文档' },
  { content: '检查分支' },
  { todo_id: 'four', content: '已确认结算', is_done: true }
]
function fixture(t: TestContext, reply: (args: string[]) => unknown,
    withExtraction?: (store: CorvusStore, dir: string) => FeishuTriageEngine) {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-meetings-'))
  const cli = new LarkCliAdapter({ existsSyncFn: () => true, execFileFn: async (_, args) => ({ stdout: JSON.stringify(reply(args)) }) })
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const makeCollector = () => {
    const triage = withExtraction?.(store, dir)
    return new MeetingCollector(dir, store, cli, undefined, triage?.extractMeeting.bind(triage))
  }
  let collector = makeCollector()
  return { dir, get store() { return store }, poll: (time = now, force = true, id = 'ou_A') =>
    collector.poll(cfg, id, force, () => true, time), restart() {
      store.close()
      store = new CorvusStore(dir)
      collector = makeCollector()
      collector.recover()
    } }
}
const auth = (id: string) => ({ user: { open_id: id, status: 'ready' } })

test('真实妙记协议固定分页窗口、单条幂等及追加版本，重启补齐原文和任务', async t => {
  const secret = 'sk-proj-abcdefghijklmnopqrst'
  let summary = '初版纪要\n' + secret
  let items = todos
  let list = true
  const searches: string[][] = []
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') {
      searches.push(args)
      const more = list && !args.includes('--page-token')
      return { data: { items: list ? [searchItem] : [], has_more: more, page_token: more ? 'p2' : '' } }
    }
    assert.deepEqual(args, ['minutes', '+detail', '--as', 'user', '--minute-tokens', 'min_123', '--summary', '--todo', '--format', 'json'])
    return { data: { minutes: [{ minute_token: 'min_123', note_id: 'note_1', title: '交付周会', artifacts: { summary, todos: items } }] } }
  })
  assert.equal(await f.poll(), 5)
  const first = ['minutes', '+search', '--as', 'user', '--participant-ids', 'me', '--start', formatLarkIso(now - 48 * 3600_000),
    '--end', formatLarkIso(now), '--page-size', '15', '--format', 'json']
  const owner = first.map(arg => arg === '--participant-ids' ? '--owner-ids' : arg)
  assert.deepEqual(searches, [first, [...first, '--page-token', 'p2'], owner, [...owner, '--page-token', 'p2']])
  const tasks = f.store.tasks.list().items.map(row => f.store.tasks.get(row.id))
  assert.equal(tasks.length, 3)
  assert.equal(new Set(tasks.map(task => task.source_item_key)).size, 3)
  assert.ok(tasks.every(task => task.source_kind === 'feishu_meeting' && task.status === 'todo' && !task.attempts.length && task.project_slug === null))
  assert.equal(tasks.find(task => task.title === '复查发布')?.due_at, new Date(now).toISOString())
  assert.equal(tasks.find(task => task.title === '检查分支')?.due_at, null)
  assert.equal(await f.poll(now + 1, false), 0)
  const dir = join(f.dir, 'raw/meetings')
  const file = join(dir, readdirSync(dir)[0])
  const initial = readFileSync(file, 'utf8')
  assert.ok(!initial.includes(secret))
  const ref = 'feishu_meeting:ou_A:min_123#ord:0'
  const context = () => f.store.getContext(ref, 0, 0, 1, 'ou_A').wrapped_text
  const original = context()
  assert.match(original, /初版纪要/)
  assert.match(original, /REDACTED_API_KEY/)

  items = [...todos].reverse()
  assert.equal(await f.poll(now + 10), 0)
  assert.equal(readFileSync(file, 'utf8'), initial)
  // 模拟原档已落盘、任务账本末条尚未写入及下一条原档中途退出。
  const ledger = join(f.dir, 'events.jsonl')
  const events = readFileSync(ledger, 'utf8').trimEnd().split('\n')
  writeFileSync(ledger, events.slice(0, -1).join('\n') + '\n')
  appendFileSync(file, '- incomplete')
  f.restart()
  assert.equal(f.store.tasks.list().total, 3)
  assert.equal(readFileSync(file, 'utf8'), initial)
  list = false
  summary = '更新后的交付结论'
  assert.equal(await f.poll(now + 900_000), 1)
  assert.ok(readFileSync(file, 'utf8').startsWith(initial))
  assert.equal(context(), original)
  assert.equal(f.store.search({ query: '交付结论', source_kind: 'feishu_meeting' }, 'ou_A').hits.at(0)?.ordinal, 5)
  assert.equal(f.store.search({ query: '交付结论' }, 'ou_B').hits.length, 0)
  f.store.assignSessionProject('feishu_meeting', 'ou_A:min_123', 'corvus')
  assert.ok(f.store.listDreamingSampleRefs('corvus', 'ou_A').includes(ref))
  assert.deepEqual(f.store.listDreamingSampleRefs('corvus', 'ou_B'), [])
  assert.deepEqual(f.store.listDreamingSampleRecords('corvus'), [])
  assert.ok(f.store.verifyQuote(ref, '初版纪要', 'corvus', 'ou_A'))
  assert.equal(f.store.verifyQuote(ref, '初版纪要', 'corvus', 'ou_B'), false)
  assert.equal(f.store.verifyQuote(ref, 'REDACTED_API_KEY', 'corvus', 'ou_A'), false)
  f.store.rebuildIndex({ clearRaw: true })
  f.restart()
  assert.equal(context(), original)
  assert.equal(f.store.tasks.list().total, 3)
})

test('未就绪妙记按最近 20 场持续复查，迟到的摘要、他人待办仅归档，超龄后停止', async t => {
  let first = true
  let requested: string[] = []
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') return { data: { items: first ? Array.from({ length: 23 }, (_, i) => ({
      minute_token: 'min_' + i, create_time: now - i * 1000, title: '例会' })) : [] } }
    const tokens = args[args.indexOf('--minute-tokens') + 1].split(',')
    assert.ok(tokens.length <= 15)
    requested.push(...tokens)
    return { data: { minutes: tokens.map(token => ({ minute_token: token,
      artifacts: !first && token === 'min_0' ? { summary: '迟到结论', todos: [
        { todo_id: 'b', content: '他人的工作', owner_id: 'ou_B' }, { content: '   ' }] } : {} })) } }
  })
  assert.equal(await f.poll(), 0)
  assert.equal(requested.length, 23)
  first = false
  requested = []
  f.restart()
  assert.equal(await f.poll(now + 900_000), 2)
  assert.equal(requested.length, 20)
  assert.ok(!requested.includes('min_20'))
  assert.equal(f.store.tasks.list().total, 0)
  assert.equal(f.store.search({ query: '他人的工作' }, 'ou_A').hits.length, 1)
  requested = []
  await f.poll(now + 49 * 3600_000)
  assert.deepEqual(requested, [])
})

test('搜索中或详情中切号整轮丢弃，同 token 不同账号各有独立游标与原文窗口', async t => {
  let current = 'ou_A'
  let flip = ''
  let detailCalls = 0
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth(current)
    if (args[1] === flip) current = 'ou_B'
    if (args[1] === '+search') return { data: { items: [searchItem] } }
    detailCalls++
    return { data: { minutes: [{ minute_token: searchItem.token, artifacts: { summary: current + ' 的结论' } }] } }
  })
  for (const command of ['+search', '+detail']) {
    current = 'ou_A'
    flip = command
    await assert.rejects(f.poll(), /账号/)
    if (command === '+search') assert.equal(detailCalls, 0)
    assert.equal(existsSync(join(f.dir, 'feishu/meetings')), false)
    assert.equal(f.store.getCounts().total_raw_records, 0)
  }
  flip = ''
  for (current of ['ou_B', 'ou_A']) await f.poll(now, true, current)
  assert.equal(readdirSync(join(f.dir, 'feishu/meetings')).length, 2)
  const ref = 'feishu_meeting:ou_A:min_123#ord:0'
  assert.throws(() => f.store.getContext(ref, 0, 50, 1, 'ou_B'), /not found/)
  assert.throws(() => f.store.getContext(ref), /not found/)
  assert.doesNotMatch(f.store.getContext(ref, 10, 10, 1, 'ou_A').wrapped_text, /ou_B/)
})

test('重复分页游标与详情异常保留成功水位，重试从同一起点开始', async t => {
  let failure = ''
  const starts: string[] = []
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') {
      starts.push(args[args.indexOf('--start') + 1])
      return { data: { items: [searchItem], has_more: failure === 'page', page_token: 'stuck' } }
    }
    if (failure === 'detail') return { code: 99991672 }
    return { data: { minutes: [{ minute_token: searchItem.token, artifacts: {} }] } }
  })
  await f.poll()
  const dir = join(f.dir, 'feishu/meetings')
  const file = join(dir, readdirSync(dir)[0])
  const state = readFileSync(file, 'utf8')
  for (failure of ['page', 'detail']) {
    await assert.rejects(f.poll(now + 900_000))
    assert.equal(readFileSync(file, 'utf8'), state)
  }
  failure = ''
  await f.poll(now + 1800_000)
  assert.ok(starts.slice(2).every(start => start === formatLarkIso(now)))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).end, now + 1800_000)
})

test('两类搜索独立翻页并按 token 合并，包括仅拥有和仅参与的会议', async t => {
  const details: string[][] = []
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') {
      const filter = args.includes('--owner-ids') ? 'owned' : 'joined'
      const more = !args.includes('--page-token')
      if (!more) assert.equal(args.at(-1), 'next-' + filter)
      return { data: { items: [{ token: more ? 'shared' : filter }], has_more: more, page_token: 'next-' + filter } }
    }
    const tokens = args[args.indexOf('--minute-tokens') + 1].split(',')
    details.push(tokens)
    return { data: { minutes: tokens.map(token => ({ minute_token: token, artifacts: { todos: [{ content: token }] } })) } }
  })
  assert.equal(await f.poll(), 3)
  assert.deepEqual(details, [['shared', 'joined', 'owned']])
  assert.deepEqual(f.store.tasks.list().items.map(row => row.title).sort(), ['joined', 'owned', 'shared'])
})

test('长时间停用按 25 天分段提交，批量详情漏回第 31 场时仅重试未完成窗口', async t => {
  const day = 86400_000
  let missing = true
  const windows: number[][] = []
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') {
      const start = Date.parse(args[args.indexOf('--start') + 1])
      const end = Date.parse(args[args.indexOf('--end') + 1])
      windows.push([start, end])
      assert.ok(end - start <= 25 * day)
      const tokens = start === now ? ['first'] : start === now + 25 * day
        ? Array.from({ length: 31 }, (_, i) => 'm_' + i) : []
      return { data: { items: tokens.map(token => ({ token, create_time: start })) } }
    }
    const tokens = args[args.indexOf('--minute-tokens') + 1].split(',')
    return { data: { minutes: tokens.filter(token => !missing || token !== 'm_30')
      .map(token => ({ minute_token: token, artifacts: { todos: [{ content: token }] } })) } }
  })
  await f.poll()
  const dir = join(f.dir, 'feishu/meetings')
  const cursor = () => JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).end
  const stop = now + 66 * day
  await assert.rejects(f.poll(stop), /详情缺少/)
  assert.equal(cursor(), now + 25 * day)
  assert.deepEqual(f.store.tasks.list().items.map(row => row.title), ['first'])
  f.restart()
  missing = false
  windows.length = 0
  await f.poll(stop)
  assert.deepEqual(windows, [[now + 25 * day, now + 50 * day], [now + 25 * day, now + 50 * day],
    [now + 50 * day, stop], [now + 50 * day, stop]])
  assert.equal(cursor(), stop)
  assert.equal(f.store.tasks.list().total, 32)
})

test('多负责人、同文无 ID 项和非法截止时间在重排与恢复后保持各自归属', async t => {
  const content = '核对结果'
  let rows = [
    { content, assignees: ['ou_B'] },
    { content, owners: [{ open_id: 'ou_A' }, { open_id: 'ou_B' }], owner_id: 'ou_C', due_time: '2026-02-30' },
    { content, owner_ids: ['ou_A'], due_time: 1796760000000000 },
    { content, owner_ids: ['ou_A'], due_time: 1796760000000000 },
    { content: '跨年边界', due_time: '9999-12-31T23:59:59-10:00' },
    { content: '单人', owner_id: 'ou_D' },
    { content: '只有负责人姓名', owner_name: '乙' },
    { content: '补全需求扩量数据 @潘钰霞', assignees: [] },
    { content: '核对本人跟进事项 @甲', assignees: [] },
    { content: '有期限', assignees: [], due_time: '2028-02-29' }
  ]
  const f = fixture(t, args => args[0] === 'auth' ? { user: { open_id: 'ou_A', name: '甲', status: 'ready' } } : args[1] === '+search'
    ? { data: { items: [searchItem] } } : { data: { minutes: [{ minute_token: searchItem.token, artifacts: { todos: rows } }] } })
  assert.equal(await f.poll(), 10)
  const tasks = f.store.tasks.list().items.map(row => f.store.tasks.get(row.id))
  assert.equal(tasks.length, 6)
  assert.equal(new Set(tasks.map(task => task.source_item_key)).size, 6)
  assert.ok(!tasks.some(task => task.title.includes('@潘钰霞')))
  assert.ok(tasks.some(task => task.title.includes('@甲')))
  assert.equal(tasks.filter(task => task.title === content).length, 3)
  assert.ok(tasks.every(task => task.due_at === (task.title === '有期限' ? '2028-02-29' : null)))
  const dir = join(f.dir, 'raw/meetings')
  const file = join(dir, readdirSync(dir)[0])
  const initial = readFileSync(file, 'utf8')
  assert.match(initial, /"owner_ids":\["ou_A","ou_B","ou_C"\]/)
  assert.match(initial, /"owner_ids":\["ou_B"\]/)
  assert.doesNotMatch(initial, /\+0\d{5}-|2026-02-30/)
  rows = rows.reverse()
  f.restart()
  assert.equal(await f.poll(now + 1000), 0)
  assert.equal(readFileSync(file, 'utf8'), initial)
  assert.deepEqual(f.store.tasks.list().items.map(row => row.id), tasks.map(row => row.id))

  // 上个版本可能已将超出四位年份的日期写入原档，并在建单时中断。
  rmSync(join(f.dir, 'events.jsonl'))
  const historical = initial.replaceAll('"due_at":null', '"due_at":"+058906-05-01T00:00:00.000Z"')
  writeFileSync(file, historical)
  f.restart()
  assert.equal(f.store.tasks.list().total, 6)
  assert.equal(readFileSync(file, 'utf8'), historical)
})

test('同文匿名待办迟到时保留旧任务的幂等键和原文引用', async t => {
  const rows = [{ content: '核对预算', owners: ['ou_A'] }]
  const f = fixture(t, args => args[0] === 'auth' ? auth('ou_A') : args[1] === '+search'
    ? { data: { items: [searchItem] } } : { data: { minutes: [{ minute_token: searchItem.token, artifacts: { todos: rows } }] } })
  assert.equal(await f.poll(), 1)
  const original = f.store.tasks.list().items[0]
  const detail = f.store.tasks.get(original.id)
  rows.unshift({ content: '核对预算', owners: ['ou_0'] })
  f.restart()
  assert.equal(await f.poll(now + 1000), 1)
  assert.deepEqual(f.store.tasks.get(original.id), detail)
  assert.deepEqual(f.store.tasks.list().items, [original])
  rows.reverse()
  assert.equal(await f.poll(now + 2000), 0)
})

test('会议摘要复用双路分诊，未归属证据可核验，重启与轮询不重复建单', async t => {
  let calls = 0
  let revision = ''
  const f = fixture(t, args => {
    if (args[0] === 'auth') return auth('ou_A')
    if (args[1] === '+search') return { data: { items: [searchItem] } }
    return { data: { minutes: [{ minute_token: 'min_123', artifacts: { summary: '本次评审确定后续发布必须双人签字，同时安排季度验收。' + revision, todos: todos.slice(0, 1) } }] } }
  }, (store, dataDir) => new FeishuTriageEngine({ store, dataDir, getProviderConfig: () => ({ mode: 'byok' }),
    byokClient: { completeJson: async <T>() => {
      calls++
      return { data: { priority: 'fyi', confidence: 0.9, summary: '会议明确复核人要求', suggested_action: '编排验收日程', title: '验收跟进',
        ground_truth_candidates: [{ kind: 'decision', text: '版本上线一律双签', quote: '必须双人签字', reuse_when: '发布审批时' }],
        task_candidates: [...(revision ? [{ title: '核对回滚值班人' }] : []), { title: revision ? '制定  Q1 验收安排' : '制定 Ｑ１ 验收安排', horizon: 'long_term', due_at: '2027-01-10' }] } as T,
        provider_id: 'test', model: 'test', usage: { input: 1, output: 1, total: 2 } }
    } } }))
  await f.poll()
  f.restart()
  await f.poll(now + 10)
  assert.equal(calls, 1)
  assert.equal(f.store.listCandidates({}, 'ou_A').total, 1)
  const [candidate] = f.store.listCandidates({}, 'ou_A').items
  assert.deepEqual([candidate.source_ref, candidate.quote_verified, candidate.project_slug],
    ['feishu_meeting:ou_A:min_123#ord:0', true, null])
  assert.equal(f.store.listMemories().length, 0)
  const tasks = f.store.tasks.list().items.map(row => f.store.tasks.get(row.id))
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(t => t.status === 'todo' && !t.attempts.length))
  assert.ok(tasks.some(t => /^feishu_meeting:ou_A:min_123:extracted:[a-f0-9]{64}$/.test(t.source_item_key ?? '') && t.due_at === '2027-01-10' && t.horizon === 'long_term'))
  // 模拟旧版本仅按下标建单的账本，在改名、重启和摘要换版后仍识别同一待办。
  const ledger = join(f.dir, 'events.jsonl')
  const original = tasks.find(t => t.horizon === 'long_term')!
  f.store.tasks.update(original.id, { title: '已由负责人改名' })
  writeFileSync(ledger, readFileSync(ledger, 'utf8').replace(original.source_item_key!, 'feishu_meeting:ou_A:min_123:extracted:0'))
  f.restart()
  revision = '本次新增回滚负责人事项。'
  await f.poll(now + 900_000)
  assert.equal(calls, 2)
  assert.deepEqual(f.store.tasks.list().items.map(t => t.title).sort(), ['复查发布', '已由负责人改名', '核对回滚值班人'].sort())
  f.restart()
  await f.poll(now + 1_800_000)
  assert.equal(f.store.tasks.list().total, 3)
})
