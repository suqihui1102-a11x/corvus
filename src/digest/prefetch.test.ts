import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CorvusStore } from '../core/store.ts'
import { LarkCliAdapter } from '../feishu/lark-cli.ts'
import { buildDigestSnapshot } from './engine.ts'
import { upcomingMeetingCards, oncallHints, oncallQueries } from './prefetch.ts'

test('未来半小时会议匹配本人待办和已拍板结论，跨账号、过期和已完成项排除', t => {
  const dir = mkdtempSync(join(tmpdir(), 'prefetch-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const identity of ['A','B']) {
    store.tasks.create({ project_slug: 'p', title: '检索压测-' + identity, source_kind: 'feishu_msg', source_identity: identity })
    store.createMemoryFromPanel({ project_slug: 'p', text: '检索容量-' + identity, kind: 'decision' },undefined,'panel',identity)
  }
  const noise = store.tasks.create({ project_slug: 'p', title: '检索旧待办', source_identity: 'A' })
  store.tasks.setStatus(noise.id,'done')
  const now = Date.now()
  const rows = [-1,1,1801].map(delta => ({ summary: '检索周会', start_time: { timestamp: String(Math.floor(now / 1000) + delta) } }))
  const cards = upcomingMeetingCards(store,'A',rows,now)
  assert.equal(cards.length, 1)
  assert.deepEqual(cards[0].tasks.map(t => t.title),['检索压测-A'])
  assert.deepEqual(cards[0].facts.map(f => f.text),['检索容量-A'])
  assert.deepEqual(upcomingMeetingCards(store,null,rows,now),[])
})

test('calendar 未安装或缺少权限时返回空会议列表', async () => {
  for (const code of ['ENOENT',99991672]) {
    const cli = new LarkCliAdapter({ existsSyncFn: () => true, execFileFn: async (_, args) => {
      assert.deepEqual(args.slice(0,2),['calendar','+agenda'])
      if (code === 'ENOENT') throw Object.assign(new Error('missing'), { code })
      return { stdout: JSON.stringify({code}) }
    } })
    assert.deepEqual(await cli.agenda(Date.now(),'/mock'),[])
  }
})
test('LogID 与错误关键词只读检索真实 FTS5，以三条为限并排除其他账号与未核实记忆', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oncall-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const identity of ['A','B']) for (let i = 0; i < 5; i++)
    store.createMemoryFromPanel({ project_slug: 'p', text: '2026120900012345 连接超时，处理方式 ' + identity + i, kind: 'pitfall' },undefined,'panel',identity)
  const before = readFileSync(join(dir,'events.jsonl'),'utf8')
  const hints = oncallHints(store,oncallQueries('trace_id=2026120900012345 报错'),'p','A',new Set())
  assert.equal(hints.length,3)
  assert.ok(hints.every(h => h.preview.includes('方式 A') && h.ref.startsWith('kb:')))
  assert.deepEqual(oncallHints(store,oncallQueries('普通讨论'),'p','A',new Set()),[])
  assert.equal(readFileSync(join(dir,'events.jsonl'),'utf8'),before)
})
test('待验收和已完成终端超过三十分钟才提示，任务状态与终端保持可用', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cold-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const task = store.tasks.create({ project_slug:'p', title:'工作终端' })
  const a = store.tasks.start(task.id,'codex')
  store.tasks.attach(task.id,a.attempt_id,'ws','tty')
  store.tasks.report(task.id,a.report_token,'done','待验收')
  const at = Date.parse(store.tasks.get(task.id).updated_at)
  assert.equal(buildDigestSnapshot(store,null,'UTC',at+1800_000).stale_terminal_tasks.count,0)
  assert.equal(buildDigestSnapshot(store,null,'UTC',at+1800_001).stale_terminal_tasks.count,1)
  store.tasks.review({ task_id:task.id,expected_attempt_id:a.attempt_id,decision:'accept' }, () => {})
  assert.equal(buildDigestSnapshot(store,null,'UTC',Date.now()+2000_000).stale_terminal_tasks.items[0].terminal_id,'tty')
})
