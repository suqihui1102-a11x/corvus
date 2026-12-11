import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateMemoryAdmission } from './admission.ts'

const old = { project: 'alpha', id: 'old', status: 'active' as const, text: '禁止 A，允许 B' }
const decide = (text: string, extra: Partial<Parameters<typeof evaluateMemoryAdmission>[0]> = {}) =>
  evaluateMemoryAdmission({ project_slug: 'alpha', text, ...extra }, [old])
const constraints = ['禁用直推', '禁止推送', '线上严禁跑 migrate', '必须验签', '只读', '不能删库', '仅支持 TLS',
  '已提交，后续发布必须双人验收', '正在排查日志。默认只保留七天', '先重启试一下，根因是旧配置', 'Never force push']
const receipts = ['', '   ', '🔥👍', '！？', '1️⃣', '收到', '好的', '明白', 'ＯＫ！', '+1', '谢谢', '辛苦了', '知道了', '好的，谢谢！']
const process = ['刚才改了第 32 行', '正在排查日志', '先重启试一下', '已拉取分支', '已提交代码。']
const reusable = ['退款口径按支付时间计算', '双写期间按订单键去重', '根因是连接池持有过期句柄', '里程碑验收以回放通过为准']

test('固定黄金集统计短硬约束召回、噪声分类、反义对与精确重复', () => {
  const accepted = constraints.filter(text => decide(text).accepted).length
  const labeled = [
    ...receipts.map(text => [text, 'empty_or_trivial'] as const),
    ...process.map(text => [text, 'ephemeral_process_noise'] as const)
  ]
  const correct = labeled.filter(([text, reason]) => decide(text).reason === reason).length
  assert.equal(accepted / constraints.length, 1)
  assert.equal(correct / labeled.length, 1)
  for (const text of reusable) assert.equal(decide(text).accepted, true, text)
  assert.equal(decide('允许 A，禁止 B').accepted, true)
  assert.equal(decide('禁止 Ａ，允许 ｂ').reason, 'exact_duplicate')
  assert.equal(decide(old.text, { supersedes_id: old.id }).accepted, true)
  assert.equal(decide(old.text, { project_slug: 'beta' }).accepted, true)
  assert.equal(decide(constraints[0], { durability: 'ephemeral' }).reason, 'ephemeral_process_noise')
  assert.equal(evaluateMemoryAdmission({ project_slug: 'alpha', text: old.text }, [{ ...old, status: 'archived' }]).accepted, true)
  const near = decide('禁止 A，允许 B 和 C')
  assert.deepEqual(near.similar_existing_ids, ['old'])
  assert.ok(near.accepted)
  const reverse = { ...old, text: '允许 A，禁止 B' }
  assert.ok(evaluateMemoryAdmission({ text: old.text, project_slug: old.project }, [reverse]).accepted)
})

test('跨项目引语不抬高可复用结论的权威，同项目逐字证据才升为已核验', async t => {
  const { CorvusStore } = await import('./store.ts')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'corvus-admission-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const quote = '网关仅允许内网访问'
  const line = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: quote } })
  const file = join(dir, 'gateway.jsonl')
  writeFileSync(file, line)
  store.upsertRawRecords([{ project_slug: 'alpha', source_kind: 'codex', session_id: 'gateway', ordinal: 1,
    ts: 1, role: 'user', file_path: file, byte_offset: 0, byte_len: Buffer.byteLength(line), preview: quote, index_text: quote }])
  const fact = { text: '仅支持内网', kind: 'decision' as const, source_ref: 'codex:gateway#ord:1', quote }
  assert.equal(store.commitMemoryFromMcp({ ...fact, project_slug: 'beta' }).item.authority, 'agent_reported')
  assert.equal(store.commitMemoryFromMcp({ ...fact, project_slug: 'alpha' }).item.authority, 'verified_result')
})
