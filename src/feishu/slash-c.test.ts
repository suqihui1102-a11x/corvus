import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { slashInstruction, SlashDrafts } from './slash-c.ts'
import { createDefaultFeishuConfig } from './config.ts'
import { LarkCliAdapter } from './lark-cli.ts'
import { FeishuWriteGate } from './write-gate.ts'
import { CorvusStore } from '../core/store.ts'
import type { FeishuRawMessage } from '../types.ts'

const msg: FeishuRawMessage = { chat_id: 'oc_1', chat_name: '讨论', chat_type: 'group', message_id: 'om_1',
  sender_name: '本人', sender_id: 'A', sender_type: 'user', ts: 10, text: '/c 确认排期', is_at_me: false }
const config = { ...createDefaultFeishuConfig(), mode: 'lark-cli' as const }

test('/c 仅识别本人群里的命令，引用、系统消息和署名草稿跳过', () => {
  for (const changed of [{ sender_id: 'B' }, { sender_type: 'system' }, { msg_type: 'system' }, { chat_type: 'p2p' as const },
    { text: '`/c 确认`' }, { text: '/c 确认\n— Corvus' }, { text: '/c 确认【Corvus 草稿】' }, { text: '/other 回复' }])
    assert.equal(slashInstruction({ ...msg, ...changed }, 'A'), null)
  assert.equal(slashInstruction(msg, null), null)
  assert.equal(slashInstruction({ ...msg, text: '/c 回复进度' }, 'A'), '回复进度')
})

test('任意群草稿仅入 Write Gate，重复拉取、重启与账号切换均不串稿', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'slash-c-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const gate = new FeishuWriteGate({ dataDir: dir, store })
  const desk = () => new SlashDrafts(dir, store, gate)
  const context = async () => [{ ...msg, message_id: 'before', text: '周四交付' }, { ...msg, message_id: 'other', chat_id: 'oc_other', text: '秘密' }]
  for (let i = 0; i < 2; i++) await desk().process(config, msg, 'A', async () => true, context)
  assert.equal(gate.list().length, 1)
  const row = gate.list()[0]
  assert.deepEqual([row.source, row.status, row.source_identity, row.target_id], ['slash_c','pending','A','om_1'])
  assert.match(row.content, /周四交付/)
  assert.doesNotMatch(row.content, /秘密/)
  await assert.rejects(gate.approve(row.id, async () => assert.fail(), { mode: 'lark-cli', identity: 'B' }))
  let live = true
  const b = { ...msg, sender_id: 'B' }
  await desk().process(config, b, 'B', async () => live, context, async () => { live = false; return '过期结果' })
  assert.equal(gate.list().length, 1)
  await desk().process(config, b, 'B', async () => true, context, async () => '可以，周四见。')
  assert.deepEqual(gate.list().map(i => [i.source_identity, i.status]), [['B','pending'],['A','pending']])
  await desk().process({ ...config, enable_slash_c: false }, { ...msg, message_id: 'off' }, 'A', async () => true, async () => assert.fail())
})

test('保密群 231203 对同一账号静默冷却，其他群和另一账号继续读取', async () => {
  const calls: string[][] = []
  let now = 10
  const adapter = new LarkCliAdapter({ now: () => now, existsSyncFn: () => true, execFileFn: async (_, args) => {
    calls.push(args)
    return { stdout: JSON.stringify(args.includes('oc_1') ? { ok: false, error: { code: 231203 } } : { items: [] }) }
  } })
  for (let i = 0; i < 2; i++) assert.equal(await adapter.slashContext(msg, 'A', '/mock'), null)
  assert.equal(calls.length, 1)
  assert.deepEqual(await adapter.slashContext({ ...msg, chat_id: 'other' }, 'A', '/mock'), [])
  await adapter.slashContext(msg, 'B', '/mock')
  now += 3600_000
  await adapter.slashContext(msg, 'A', '/mock')
  assert.equal(calls.length, 4)
  assert.ok(calls.every(a => a[1] === '+chat-messages-list'))
})

test('逐条保存失败次数与重试时间，重启及切号不会阻塞或重复生成其他草稿', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'slash-retry-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const gate = new FeishuWriteGate({ dataDir: dir, store })
  let desk = new SlashDrafts(dir, store, gate)
  desk.enqueue('A', [msg, { ...msg, message_id: 'om_good' }])
  let fail = true
  const run = (m: FeishuRawMessage) => desk.process(config, m, 'A', async () => true, async () => {
    if (fail && m.message_id === msg.message_id) throw new Error('临时超时')
    return []
  })
  await desk.drain('A', run, 1)
  assert.deepEqual(gate.list().map(d => d.target_id), ['om_good'])
  desk = new SlashDrafts(dir, store, gate)
  await desk.drain('B', async () => assert.fail(), 40000)
  await desk.drain('A', async () => assert.fail(), 2)
  fail = false
  await desk.drain('A', run, 40000)
  assert.deepEqual(gate.list().map(d => d.target_id), ['om_1', 'om_good'])
})

test('话题分页按触发位置回溯，共享保密群冷却覆盖引用、话题与同群前文', async () => {
  let denied = false
  const calls: string[][] = []
  const ts = Date.now()
  const trigger = { ...msg, ts, thread_id: 'omt_x', thread_message_position: 8, is_at_me: true }
  const adapter = new LarkCliAdapter({ existsSyncFn: () => true, execFileFn: async (_, args) => {
    calls.push(args)
    const page = args.includes('--page-token') ? [8,7,6] : [11,10,9]
    return { stdout: JSON.stringify(denied ? { ok: false, error: { code: 231203 } } :
      args.includes('+threads-messages-list') ? { has_more: page[0] === 11, page_token:'next', messages: page.map(i =>
        ({ message_id: 'om_pos' + i, chat_id: trigger.chat_id, create_time: ts, content: '位置' + i, thread_message_position: i })) } : { messages: [] }) }
  } })
  const opts = { configuredPath: '/mock', openId: 'A', whitelistChatIds: new Set<string>() }
  assert.deepEqual((await adapter.slashContext(trigger,'A','/mock'))?.map(m => m.thread_message_position), [6,7])
  const hydrated = await adapter.hydrateContextForMessages([trigger], opts)
  assert.deepEqual(hydrated.contextMessages.map(m => m.thread_message_position), [6,7])
  denied = true
  calls.length = 0
  await adapter.hydrateContextForMessages([{ ...trigger, root_id:'om_root' }], opts)
  assert.equal(calls.length, 1)
  assert.equal(await adapter.slashContext(trigger, 'A','/mock'), null)
  assert.equal((await adapter.hydrateContextForMessages([trigger], opts)).callsUsed, 0)
  assert.equal(await adapter.slashContext(trigger, 'B','/mock'), null)
  assert.equal((await adapter.hydrateContextForMessages([trigger], { ...opts, openId:'B' })).callsUsed, 0)
  assert.equal(calls.length, 2)
})
