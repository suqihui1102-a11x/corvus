import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CorvusStore } from '../core/store.ts'

test('任务意图、交接和报告可重放，双击、心跳和旧凭据均不改账本与记忆物化', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-task-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.setProjectSummary('repo', '项目摘要')
  const memory = join(dir, 'kb/projects/repo/memory.jsonl')
  const ino = statSync(memory).ino
  const ledger = () => readFileSync(join(dir, 'events.jsonl'), 'utf8')
  const input = { title: '追踪问题', project_slug: 'repo', source_triage_id: 'triage' }
  const { id } = store.tasks.create(input)
  const afterCreate = ledger()
  assert.equal(store.tasks.create(input).id, id)
  assert.equal(ledger(), afterCreate)
  const first = store.tasks.start(id, 'codex')
  assert.throws(() => store.tasks.start(id, 'codex'))
  store.tasks.attach(id, first.attempt_id, 'ws', 'terminal1')
  const time = Date.now() + 1
  const working = { state: 'working' as const, terminalId: 'terminal1', sessionId: 'session1', receivedAt: time }
  store.tasks.observe(working, () => null)
  const before = ledger()
  store.tasks.observe(working, () => null)
  assert.equal(ledger(), before)
  const blocked = { ...working, state: 'blocked' as const, receivedAt: time + 5 }
  assert.equal(store.tasks.observe(blocked, () => null), id)
  assert.equal(store.tasks.observe({ ...blocked, state: 'waiting' }, () => null), undefined)
  assert.equal(store.tasks.observe(working, () => null), undefined)
  assert.equal(store.tasks.get(id).status, 'needs_input')
  const second = store.tasks.start(id, 'claude', first.attempt_id)
  store.tasks.attach(id, second.attempt_id, 'ws', 'terminal2')
  store.tasks.observe({ ...blocked, state: 'done', mainAgent: { outcome: 'success', stateStartedAt: time + 6 } }, () => null)
  assert.equal(store.tasks.get(id).status, 'in_progress')
  assert.throws(() => store.tasks.report(id, first.report_token, 'done'), /token/)
  assert.throws(() => store.tasks.report(id, 'forged', 'done'), /token/)
  store.tasks.report(id, second.report_token, 'needs_input', '找到原因', '请确认范围')
  assert.throws(() => store.tasks.report(id, second.report_token, 'done'), /token/)
  const third = store.tasks.start(id, 'antigravity', second.attempt_id)
  store.tasks.setStatus(id, 'archived')
  assert.throws(() => store.tasks.report(id, third.report_token, 'done'), /token/)
  assert.equal(statSync(memory).ino, ino)
  const detail = store.tasks.get(id)
  assert.equal(detail.handoffs[0].from_attempt_id, first.attempt_id)
  assert.equal(detail.handoffs[0].to_attempt_id, second.attempt_id)
  assert.equal(detail.attempts[1].next_step, '请确认范围')
  assert.equal(detail.attempts[1].predecessor_id, first.attempt_id)
  for (const token of [first, second, third]) assert.ok(!ledger().includes(token.report_token))
  assert.ok(!JSON.stringify(detail).includes('token_hash'))
  store.close()
  store = new CorvusStore(dir)
  assert.deepEqual(store.tasks.get(id), detail)
  assert.equal(store.tasks.list({ status: 'archived' }).counts.archived, 1)
  assert.ok(!('attempts' in store.tasks.list().items[0]))
  assert.equal(store.tasks.create(input).id, id)
})

test('done 仅显式 success 完成，保留六类结果及缺失值，终态后忽略迟到事件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-outcome-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const outcome of ['success', 'failure', 'cancellation', 'superseded', 'interruption', 'unconfirmed', undefined]) {
    const { id } = store.tasks.create({ project_slug: 'p', title: '核查' })
    const { attempt_id } = store.tasks.start(id, 'codex')
    store.tasks.attach(id, attempt_id, 'ws', id)
    const receivedAt = Date.now() + 20
    const event = { terminalId: id, sessionId: 's-' + id, state: 'done' as const, receivedAt,
      mainAgent: outcome ? { outcome, stateStartedAt: receivedAt } : undefined }
    let reads = 0
    const final = () => { reads++; return outcome === 'success' ? { summary: '完成检查', summary_ref: 'codex:s#ord:7' } : null }
    assert.equal(store.tasks.observe(event, final), id)
    store.tasks.observe(event, final)
    store.tasks.observe({ ...event, state: 'working' }, final)
    const detail = store.tasks.get(id)
    assert.equal(reads, 1)
    assert.equal(detail.status, outcome === 'success' ? 'in_review' : 'needs_input')
    assert.equal(detail.latest_outcome, outcome ?? null)
    assert.equal(detail.latest_summary, outcome === 'success' ? '完成检查' : '摘要待补')
  }
})

test('摘要报告保留最近 working 心跳水位，跨重启仍拒绝乱序 blocked 和 done', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-task-order-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const { id } = store.tasks.create({ project_slug: 'repo', title: '时间水位' })
  const { attempt_id, report_token } = store.tasks.start(id, 'codex')
  store.tasks.attach(id, attempt_id, 'ws', 'term')
  const event = { workspaceId: 'display', workspaceListId: 'ws', terminalId: 'term', sessionId: 'session',
    state: 'working' as const, receivedAt: Date.now() + 1 }
  store.tasks.observe(event, () => null)
  store.tasks.observe({ ...event, receivedAt: event.receivedAt + 100 }, () => null)
  store.tasks.report(id, report_token, undefined, '进展')
  for (const restart of [false, true]) {
    if (restart) { store.close(); store = new CorvusStore(dir) }
    for (const state of ['blocked','done'] as const) store.tasks.observe({ ...event, state, receivedAt: event.receivedAt + 50,
      mainAgent: { outcome: 'success', stateStartedAt: event.receivedAt + 50 } }, () => null)
    assert.equal(store.tasks.get(id).status, 'in_progress')
    assert.equal(store.tasks.get(id).latest_summary, '进展')
  }
})

test('行动项按单条键去重，筛选和截止排序可组合，派发后锁定项目', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-task-items-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const base = { title: '任务', project_slug: null, source_triage_id: 'tri_1', priority: 'high' as const,
    horizon: 'long_term' as const, source_identity: 'A' }
  const first = store.tasks.create({ ...base, source_item_key: 'feishu_triage:tri_1:item:0' })
  const second = store.tasks.create({ ...base, due_at: '2026-12-20', source_item_key: 'feishu_triage:tri_1:item:1' })
  const third = store.tasks.create({ ...base, due_at: '2026-12-10', source_item_key: 'feishu_triage:tri_1:item:2' })
  assert.deepEqual(store.tasks.list({ horizon: 'long_term', priority: 'high', source_identity: 'A', sort_by: 'due_at' })
    .items.map(t => t.id), [third.id, second.id, first.id])
  assert.equal(store.tasks.list({ source_identity: 'B' }).total, 0)
  assert.throws(() => store.tasks.start(first.id, 'codex'), /项目/)
  store.tasks.update(first.id, { project_slug: 'repo' })
  assert.equal(store.tasks.create({ ...base, source_item_key: first.source_item_key }).id, first.id)
  store.tasks.start(first.id, 'codex')
  assert.throws(() => store.tasks.update(first.id, { project_slug: 'other' }), /项目/)
  assert.throws(() => store.tasks.update(first.id, { due_at: '下礼拜' }), /due_at/)
  store.tasks.setStatus(first.id, 'archived')
  assert.throws(() => store.tasks.update(first.id, { title: '修改' }), /归档/)
})

test('旧 task.create 回放补齐来源和时间字段，后续编辑跨重启保留', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-task-legacy-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const a = store.tasks.create({ project_slug: 'p', title: '旧线索', source_triage_id: 'old' })
  const b = store.tasks.create({ project_slug: 'p', title: '手动' })
  store.close()
  const file = join(dir, 'events.jsonl')
  const old = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => {
    const event = JSON.parse(line)
    for (const field of ['horizon', 'priority', 'due_at', 'source_kind', 'source_item_key', 'source_identity', 'origin_title'])
      delete event.payload[field]
    return JSON.stringify(event)
  }).join('\n') + '\n'
  writeFileSync(file, old)
  store = new CorvusStore(dir)
  assert.deepEqual(store.tasks.get(a.id), a)
  assert.deepEqual(store.tasks.get(b.id), b)
  for (const visibleIdentity of [null, 'ou_A', 'ou_B'])
    assert.deepEqual(store.tasks.list({}, visibleIdentity).items.map(task => task.id), [b.id])
  const change = { title: '变更', description: '细节', horizon: 'long_term' as const, priority: 'high' as const, due_at: '2027-01-02' }
  const updated = store.tasks.update(a.id, change)
  assert.ok(readFileSync(file, 'utf8').startsWith(old))
  store.close()
  store = new CorvusStore(dir)
  assert.deepEqual(store.tasks.get(a.id), updated)
  assert.deepEqual(store.tasks.get(b.id), b)
})

test('验收锁定当前轮次，拒绝跳过验收，候选拍板中断后可按同一选择重入', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-task-review-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const manual = store.tasks.create({ project_slug: 'p', title: '手动任务' })
  assert.equal(store.tasks.setStatus(manual.id, 'done').status, 'done')
  const { id } = store.tasks.create({ project_slug: 'p', title: '验收测试' })
  const { report_token, attempt_id } = store.tasks.start(id, 'codex')
  store.tasks.attach(id, attempt_id, 'ws', 'term')
  assert.equal(store.tasks.report(id, report_token, 'done', '测试通过').status, 'in_review')
  assert.ok(store.tasks.get(id).attempts.at(-1)?.ended)
  for (const status of ['todo','in_progress','needs_input','done'] as const)
    assert.throws(() => store.tasks.setStatus(id, status), /验收/)
  assert.throws(() => store.tasks.start(id, 'claude', attempt_id))
  assert.equal(store.tasks.get(id).status, 'in_review')
  const input = { task_id: id, expected_attempt_id: attempt_id, decision: 'accept' as const, feedback: '结果正确',
    adopt_candidate_ids: ['a', 'b'] }
  assert.throws(() => store.tasks.review({ ...input, expected_attempt_id: 'stale' }, () => {}), /轮次/)
  assert.throws(() => store.tasks.review({ ...input, decision: 'reject', feedback: '  ', adopt_candidate_ids: [] }, () => {}), /意见/)
  assert.throws(() => store.tasks.review(input, () => { throw new Error('中断') }), /中断/)
  store.close()
  store = new CorvusStore(dir)
  const before = readFileSync(join(dir, 'events.jsonl'), 'utf8')
  assert.throws(() => store.tasks.review({ ...input, adopt_candidate_ids: ['a', 'b', 'c'] }, () => {}), /不待验收/)
  store.tasks.recoverReviewAdoptions('B', () => assert.fail('其他账号不可续跑'))
  const recovered: string[] = []
  for (let i = 0; i < 2; i++) store.tasks.recoverReviewAdoptions(null, id => { recovered.push(id); return true })
  assert.deepEqual(recovered, ['a', 'b'])
  const done = store.tasks.review(input, ids => assert.deepEqual(ids, ['a', 'b']))
  assert.equal(done.status, 'done')
  assert.equal(done.review_feedback, '结果正确')
  assert.ok(done.last_reviewed_at)
  assert.equal(readFileSync(join(dir, 'events.jsonl'), 'utf8'), before)
  const lines = before.trimEnd().split('\n')
  const event = JSON.parse(lines.pop()!)
  assert.equal(event.type, 'task.review')
  assert.equal(event.payload.id, id)
  assert.equal(event.payload.attempt_id, attempt_id)
  assert.equal(event.payload.workspace_id, 'ws')
  store.close()
  const { id: taskId, ...review } = event.payload
  lines.push(JSON.stringify({ ...event, type: 'task.status', payload: { id: taskId, status: 'done', close: true,
    review: { type: 'task.review', ...review } } }))
  writeFileSync(join(dir, 'events.jsonl'), lines.join('\n') + '\n')
  store = new CorvusStore(dir)
  assert.deepEqual(store.tasks.get(id), done)
  assert.deepEqual(store.tasks.review(input, ids => assert.deepEqual(ids, ['a', 'b'])), done)
  const archived = store.tasks.create({ project_slug: 'p', title: '归档待验收任务' })
  const run = store.tasks.start(archived.id, 'codex')
  store.tasks.report(archived.id, run.report_token, 'done')
  assert.equal(store.tasks.setStatus(archived.id, 'archived').status, 'archived')
  store.close()
  store = new CorvusStore(dir)
  for (const status of ['todo','in_progress','needs_input','done'] as const)
    assert.throws(() => store.tasks.setStatus(archived.id, status), /验收/)
})

test('旧账本中已结束的 done 执行保持完成，回放不生成验收记录', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-legacy-done-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const { id } = store.tasks.create({ project_slug: 'p', title: '历史已完成' })
  const { attempt_id } = store.tasks.start(id, 'codex')
  store.close()
  const path = join(dir, 'events.jsonl')
  const legacy = JSON.stringify({ event_id: 'legacy-done', ts: new Date().toISOString(), actor: 'system', type: 'task.attempt.update',
    payload: { id, attempt_id, status: 'done', ended: true, outcome: 'success' } })
  writeFileSync(path, readFileSync(path, 'utf8') + legacy + '\n')
  store = new CorvusStore(dir)
  assert.equal(store.tasks.get(id).status, 'done')
  assert.equal(store.tasks.get(id).last_reviewed_at, undefined)
  assert.equal(store.tasks.list().counts.in_review, 0)
})
