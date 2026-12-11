import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { base32Encode, base32Decode, buildTotpUri, FeishuRemote, generateTotpSecret, remoteSecretKey, verifyTotp } from './remote.ts'
import type { FeishuRawMessage, FeishuRemoteBinding } from '../types.ts'

const secret = base32Encode(Buffer.from('12345678901234567890'))
const b: FeishuRemoteBinding = { binding_id: 'binding', owner_identity: 'A', self_chat_id: 'oc_self', paired_at: new Date(0).toISOString(),
  mode: 'lark-cli', totp_verified: true, totp_secret_key: remoteSecretKey('A') }

test('RFC 4648 与 RFC 6238 SHA1 六位截断，允许相邻时间步并拒绝重放', () => {
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  assert.equal(base32Decode('MZXW6===').toString(), 'foo')
  assert.throws(() => base32Decode('MZXW7==='))
  assert.equal(base32Decode(generateTotpSecret()).length, 20)
  assert.match(buildTotpUri(secret, 'a:b'), /Corvus:a%3Ab\?secret=/)
  for (const [sec, code] of [[59,'287082'], [1111111109,'081804'], [1111111111,'050471'], [1234567890,'005924'],
    [2000000000,'279037'], [20000000000,'353130']] as const) {
    const step = Math.floor(sec / 30)
    for (const delta of [-30,0,30]) assert.deepEqual(verifyTotp(secret, code, (sec + delta) * 1000), { valid: true, step })
    assert.equal(verifyTotp(secret, code, sec * 1000, step).valid, false)
  }
})

test('指令按绑定和消息去重，五次失败锁定，换绑、超时、重启后旧请求不可执行', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-remote-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  let remote = new FeishuRemote(dir)
  const m = { message_id: 'm1', sender_id: 'A', sender_type: 'user', chat_id: 'oc_self', chat_type: 'p2p', ts: 10,
    msg_type: 'text', text: '/corvus approve out_1' } as FeishuRawMessage
  for (const overrides of [{chat_id:'other'}, {chat_type:'group'}, {sender_type:'app'}, {sender_id:'B'},
    {msg_type:'post'}, {ts:-1}, {text:'[Corvus 回执]\n/corvus approve a'}, {text:'x /corvus approve a'}])
    assert.equal(remote.claim(b, {...m, ...overrides} as FeishuRawMessage, new Set()), false)
  assert.equal(remote.claim(b, m, new Set(['m1'])), false)
  assert.equal(remote.claim(b, m, new Set()), true)
  const issue = () => remote.issue({ action:'approve', target_id:'o', expected_version:2, content_sha256:'hash', summary_sha256:'summary', text:'' }, b, 4, 59_000)
  const confirm = (id: string, code: string) => remote.confirm(id, b, 4, secret, code, 59_000)
  let id = issue()
  for (let i=0; i<5; i++) assert.throws(() => confirm(id, '000000'), /口令/)
  assert.throws(() => confirm(id, '287082'), /失效/)
  id = issue()
  assert.throws(() => remote.confirm(id, b, 5, secret, '287082', 59_000), /失效/)
  assert.throws(() => remote.confirm(id, {...b, owner_identity:'B'}, 4, secret, '287082', 59_000), /失效/)
  assert.throws(() => remote.confirm(id, b, 4, secret, '287082', 359_000), /失效/)
  assert.equal(confirm(id, '287082').expected_version, 2)
  id = issue()
  assert.throws(() => confirm(id, '287082'), /已使用/)
  remote = new FeishuRemote(dir)
  assert.equal(remote.claim(b, m, new Set()), false)
  assert.throws(() => confirm(id, '287082'), /失效/)
  assert.throws(() => confirm(issue(), '287082'), /已使用/)
  const state = readFileSync(join(dir, 'feishu/remote-state.json'), 'utf8')
  assert.ok(!state.includes(secret) && !state.includes('287082') && !state.includes('/corvus'))
})
