import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CorvusStore } from '../core/store.ts'
import { buildDigestSnapshot, defaultDigestConfig, DigestEngine } from './engine.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-digest-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store }
}

test('简报四组按实时账号隔离，按配置时区自然日与真实 48 小时分组，跨午夜更新指纹', t => {
  const { store } = fixture(t)
  const now = Date.parse('2026-12-08T04:59:00Z')
  const zone = 'America/New_York'
  const create = (title: string, due_at: string) => store.tasks.create({ title, due_at, project_slug: 'p', horizon: 'long_term', priority: 'high' })
  create('逾期', '2026-12-06')
  create('当地今天', '2026-12-08T03:00:00Z')
  create('明天', '2026-12-08')
  create('精确边界', '2026-12-10T04:59:00Z')
  create('边界之外', '2026-12-10T04:59:01Z')
  store.tasks.setStatus(create('归档', '2026-12-06').id, 'archived')
  for (const identity of ['A', 'B']) {
    const { id } = store.tasks.create({ title: '验收-' + identity, project_slug: 'p', source_kind: 'feishu_meeting', source_identity: identity })
    const { report_token } = store.tasks.start(id, 'codex')
    store.tasks.report(id, report_token, 'done', '执行摘要')
    const blocked = store.tasks.create({ title: '输入-' + identity, project_slug: 'p', source_kind: 'feishu_msg', source_identity: identity })
    store.tasks.setStatus(blocked.id, 'needs_input')
    store.proposeCandidate({ project_slug: 'p', kind: 'decision', text: '发布必须双签-' + identity,
      source_kind: 'feishu_meeting', source_identity: identity, origin_title: '例会' })
  }
  store.proposeCandidate({ project_slug: 'p', kind: 'fact', text: '本机代码事实', source_kind: 'codex', source_identity: null, origin_title: null })
  store.proposeCandidate({ project_slug: 'p', kind: 'fact', text: '群里约定', source_kind: 'feishu_msg', source_identity: 'A', origin_title: null })
  const before = buildDigestSnapshot(store, 'A', zone, now)
  assert.deepEqual(before.in_review.map(t => [t.title, t.assigned_agent, t.latest_summary]), [['验收-A', 'codex', '执行摘要']])
  assert.ok(before.in_review[0].current_attempt_id)
  assert.deepEqual(before.needs_input.map(t => t.title), ['输入-A'])
  assert.equal(before.pending_candidates.total, 3)
  assert.deepEqual(before.pending_candidates.items.map(c => c.source).sort(), ['会议纪要', '对话', '飞书消息'].sort())
  assert.deepEqual(Object.fromEntries(before.due_tasks.map(t => [t.title, t.group])),
    { '逾期': 'overdue', '当地今天': 'due_today', '明天': 'upcoming_48h', '精确边界': 'upcoming_48h' })
  assert.ok(before.due_tasks.every(t => t.horizon === 'long_term' && t.priority === 'high'))
  assert.equal(buildDigestSnapshot(store, 'A', zone, now + 1).content_fingerprint, before.content_fingerprint)
  const after = buildDigestSnapshot(store, 'A', zone, now + 60_000)
  assert.equal(after.due_tasks.find(t => t.title === '明天')?.group, 'due_today')
  assert.notEqual(after.content_fingerprint, before.content_fingerprint)
  const local = buildDigestSnapshot(store, null, zone, now)
  assert.equal(local.in_review.length + local.needs_input.length, 0)
  assert.equal(local.pending_candidates.total, 1)
})

test('错过多个时槽仅补最新一个，双渠道预记意图，重启和刷新不会重发', async t => {
  const { store, dir } = fixture(t)
  const logs: string[] = []
  const keys: string[] = []
  let probes = 0
  let unknown = false
  const delivery = {
    identity: async () => { probes++; return 'A' }, observedAccount: () => ({ identity: 'A', revision: 1 }),
    desktop: async (body: string, begin: () => boolean) => { assert.ok(begin()); logs.push(body) },
    selfDm: async (_: string, body: string, key: string, begin: () => boolean) => {
      assert.ok(begin())
      const state = readFileSync(join(dir, 'digest/state.json'), 'utf8')
      assert.ok(state.includes('feishu_self_dm'))
      keys.push(key)
      logs.push(body)
      if (unknown) throw new Error('unknown receipt')
      logs.push('om-self')
    },
    changed: () => {}
  }
  const make = () => new DigestEngine(dir, store, delivery)
  let engine = make()
  const cfg = engine.saveConfig({ ...defaultDigestConfig(), timezone: 'UTC', feishu_self_dm: true })
  for (const invalid of [{ slots: ['25:00'] }, { slots: Array(5).fill('01:00') }, { timezone: 'invalid' }])
    assert.throws(() => engine.saveConfig({ ...cfg, ...invalid }))
  const now = Date.parse('2026-12-05T19:00:00Z')
  await engine.tick(now)
  assert.deepEqual(logs, [])
  const { id } = store.tasks.create({ project_slug: 'p', title: '待签字' })
  store.tasks.setStatus(id, 'needs_input')
  engine = make()
  const later = now + 3 * 86400_000
  await Promise.all([engine.tick(later), engine.tick(later)])
  assert.match(keys[0], /^corvus-digest-2026-12-08T18:30-/)
  assert.equal(logs.length, 3)
  assert.equal(logs[2], 'om-self')
  const before = probes
  await engine.tick(later + 60_000)
  assert.equal(probes, before)
  await make().tick(later)
  await make().tick(later + 86400_000)
  assert.equal(keys.length, 1)
  store.tasks.update(id, { title: '需要再次确认' })
  await engine.refresh(later)
  assert.equal(logs.length, 3)
  unknown = true
  await make().tick(later + 2 * 86400_000)
  await make().tick(later + 2 * 86400_000)
  assert.equal(keys.length, 2)
  assert.equal(logs.length, 5)
})

test('私聊发送前账号切换拦截，默认关闭自私聊', async t => {
  const { store, dir } = fixture(t)
  store.tasks.setStatus(store.tasks.create({ project_slug: 'p', title: '本地核查' }).id, 'needs_input')
  let identity = 'A', sent = 0
  const engine = new DigestEngine(dir, store, { identity: async () => identity, observedAccount: () => ({ identity, revision: identity === 'A' ? 1 : identity === 'B' ? 2 : 0 }),
    desktop: async (_, begin) => { assert.ok(begin()); identity = 'B' }, selfDm: async (_, _body, _key, begin) => { if (begin()) sent++ }, changed: () => {} })
  assert.equal((await engine.refresh()).config.feishu_self_dm, false)
  engine.saveConfig({ ...defaultDigestConfig(), feishu_self_dm: true })
  await engine.tick()
  assert.equal(sent, 0)
})

test('候选总数与指纹覆盖预览之外的候选，验收轮次变更也会改变指纹', t => {
  const { store } = fixture(t)
  const proposed = Array.from({ length: 11 }, (_, i) => store.proposeCandidate({ project_slug: 'p', kind: 'fact',
    text: '已验证的接口约束 ' + i, source_kind: 'codex', source_identity: null, origin_title: null }))
  const { id } = store.tasks.create({ project_slug: 'p', title: '验证约束' })
  const first = store.tasks.start(id, 'codex')
  store.tasks.report(id, first.report_token, 'done', '验证通过')
  const snapshot = () => buildDigestSnapshot(store, null, 'UTC')
  const a = snapshot()
  assert.equal(a.pending_candidates.total, 11)
  assert.ok(!a.pending_candidates.items.some(c => c.id === proposed[0].id))
  store.dismissCandidate(proposed[0].id, null)
  const b = snapshot()
  assert.deepEqual(b.pending_candidates.items, a.pending_candidates.items)
  assert.notEqual(b.content_fingerprint, a.content_fingerprint)
  store.tasks.review({ task_id: id, expected_attempt_id: first.attempt_id, decision: 'reject', feedback: '再查一次' }, () => {})
  const next = store.tasks.start(id, 'codex', first.attempt_id)
  store.tasks.report(id, next.report_token, 'done', '验证通过')
  assert.notEqual(snapshot().content_fingerprint, b.content_fingerprint)
})

test('大简报限制各组的条目与 UTF-8 字节，计数和指纹覆盖未显示任务', async t => {
  const { dir, store } = fixture(t)
  const now = Date.parse('2026-12-08T12:00:00Z')
  for (let i = 0; i < 310; i++) {
    const { id } = store.tasks.create({ title: '任务' + i + '\u0001'.repeat(480), project_slug: 'p', due_at: '2026-12-08' })
    if (i < 25) {
      const attempt = store.tasks.start(id, 'codex')
      store.tasks.report(id, attempt.report_token, 'done', '完整结果'.repeat(120))
    } else store.tasks.setStatus(id, 'needs_input')
  }
  const body: string[] = []
  const engine = new DigestEngine(dir, store, { identity: async () => null, observedAccount: () => ({ identity: null, revision: 0 }),
    desktop: async (text, begin) => { if (begin()) body.push(text) }, selfDm: async () => assert.fail(), changed: () => {} })
  engine.saveConfig({ ...defaultDigestConfig(), timezone: 'UTC' })
  const response = await engine.refresh(now)
  const { snapshot } = response
  assert.deepEqual(snapshot.counts, { in_review: 25, due_tasks: 310, due_today_or_overdue: 310, needs_input: 285, pending_candidates: 0 })
  for (const group of [snapshot.in_review, snapshot.due_tasks, snapshot.needs_input])
    assert.ok(group.length > 0 && group.length <= 20 && Buffer.byteLength(JSON.stringify(group)) <= 60 * 1024 + 2)
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 256 * 1024)
  await engine.tick(now)
  assert.match(body[0], /待输入 285/)
  const shown = new Set([...snapshot.due_tasks, ...snapshot.needs_input, ...snapshot.in_review].map(task => task.id))
  const hidden = [...store.tasks.digestTasks(null)].find(task => !shown.has(task.id))!
  store.tasks.update(hidden.id, { title: '改动仅发生在未显示任务' })
  const next = (await engine.refresh(now)).snapshot
  assert.deepEqual(snapshot.due_tasks, next.due_tasks)
  assert.notEqual(snapshot.content_fingerprint, next.content_fingerprint)
})

test('同槽登录或切号检查对应账号，发送前撤销不占指纹，已发起但结果未知不重发', async t => {
  const { dir, store } = fixture(t)
  store.tasks.setStatus(store.tasks.create({ project_slug: 'p', title: '需要签字' }).id, 'needs_input')
  const attempts: string[] = []
  let identity: string | null = null
  let revision = 0, probes = 0
  let switchBeforeSend = false
  const engine = new DigestEngine(dir, store, { identity: async () => { probes++; return identity }, observedAccount: () => ({ identity, revision }),
    desktop: async () => assert.fail(), changed: () => {},
    selfDm: async (target, _body, _key, begin) => {
      if (switchBeforeSend) { identity = 'B'; revision++ }
      if (!begin()) return
      attempts.push(target)
      throw new Error('发送已发起，回执未知')
    } })
  engine.saveConfig({ ...defaultDigestConfig(), timezone: 'UTC', feishu_self_dm: true, desktop_notify: false })
  const now = Date.parse('2026-12-08T12:00Z')
  await engine.tick(now)
  identity = 'A'
  revision++
  switchBeforeSend = true
  await engine.tick(now)
  assert.deepEqual(attempts, [])
  assert.throws(() => readFileSync(join(dir, 'digest/state.json')), /ENOENT/)
  switchBeforeSend = false
  await engine.tick(now)
  identity = 'A'
  revision++
  await engine.tick(now)
  const beforeLogin = probes
  // 同一账号退出后重新登录，即使两次巡检之间没有看到空身份，也要重查本槽。
  revision += 2
  await engine.tick(now)
  assert.equal(probes, beforeLogin + 1)
  await engine.tick(now + 86400_000)
  assert.deepEqual(attempts, ['B', 'A'])
})

test('跨配置时区午夜刷新侧栏，不在午夜加发上一槽简报', async t => {
  const { dir, store } = fixture(t)
  store.tasks.create({ project_slug: 'p', title: '新加坡周二截止', due_at: '2026-12-08' })
  let changes = 0, sends = 0
  const engine = new DigestEngine(dir, store, { identity: async () => null, observedAccount: () => ({ identity: null, revision: 0 }),
    desktop: async (_, begin) => { if (begin()) sends++ }, selfDm: async () => assert.fail(), changed: () => { changes++ } })
  engine.saveConfig({ ...defaultDigestConfig(), timezone: 'Asia/Singapore' })
  const before = Date.parse('2026-12-07T15:59Z')
  await engine.tick(before)
  await engine.tick(before + 60_000)
  await engine.tick(before + 120_000)
  assert.equal(changes, 2)
  assert.equal(sends, 1)
  assert.equal((await engine.refresh(before + 60_000)).snapshot.due_tasks[0].group, 'due_today')
})

test('无偏移截止时间的分、秒和小数秒在 48 小时边界精确比较', t => {
  const { store } = fixture(t)
  const now = Date.parse('2026-12-08T01:30:00.250Z')
  for (const time of ['09:30', '09:30:00', '09:30:00.2', '09:30:00.250', '09:30:00.251'])
    store.tasks.create({ project_slug: 'p', title: time, due_at: '2026-12-10T' + time })
  const result = buildDigestSnapshot(store, null, 'Asia/Singapore', now)
  assert.deepEqual(result.due_tasks.map(t => t.title).sort(), ['09:30', '09:30:00', '09:30:00.2', '09:30:00.250'])
})
