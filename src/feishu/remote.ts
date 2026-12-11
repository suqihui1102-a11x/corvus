import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import type { FeishuRawMessage, FeishuRemoteBinding } from '../types.ts'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(bytes: Uint8Array) {
  let bits = 0, buffer = 0, text = ''
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) { bits -= 5; text += alphabet[(buffer >>> bits) & 31] }
  }
  return text + (bits ? alphabet[(buffer << (5 - bits)) & 31] : '')
}

export function base32Decode(secret: string) {
  if (!/^[A-Z2-7]+=*$/i.test(secret)) throw new Error('Base32 密钥无效')
  const value = secret.toUpperCase().replace(/=+$/, '')
  const bytes = []
  let bits = 0, buffer = 0
  for (const c of value) {
    buffer = (buffer << 5) | alphabet.indexOf(c)
    bits += 5
    if (bits >= 8) { bits -= 8; bytes.push((buffer >>> bits) & 255) }
  }
  const result = Buffer.from(bytes)
  if (base32Encode(result) !== value || (secret.includes('=') && secret.length !== Math.ceil(value.length / 8) * 8))
    throw new Error('Base32 密钥无效')
  return result
}

export function generateTotpSecret() { return base32Encode(randomBytes(20)) }
export function buildTotpUri(secretBase32: string, accountLabel: string) {
  return 'otpauth://totp/Corvus:' + encodeURIComponent(accountLabel) + '?' +
    new URLSearchParams({ secret: secretBase32, issuer: 'Corvus', algorithm: 'SHA1', digits: '6', period: '30' })
}
export function verifyTotp(secretBase32: string, code: string, nowMs: number, lastUsedStep = -1) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return { valid: false }
  const key = base32Decode(secretBase32)
  const current = Math.floor(nowMs / 30_000)
  for (const step of [current, current - 1, current + 1]) {
    if (step <= lastUsedStep || step < 0) continue
    const counter = Buffer.alloc(8)
    counter.writeBigUInt64BE(BigInt(step))
    const digest = createHmac('sha1', key).update(counter).digest()
    const binary = digest.readUInt32BE(digest[19] & 15) & 0x7fffffff
    if (timingSafeEqual(Buffer.from(code), Buffer.from(String(binary % 1_000_000).padStart(6, '0')))) return { valid: true, step }
  }
  return { valid: false }
}

export function remoteSecretKey(bindingId: string) {
  return 'corvus.feishu.remoteTotpSecret.' + bindingId
}

export interface RemoteIntent {
  action: 'approve' | 'reject' | 'guide' | 'resume' | 'investigate'
  target_id: string
  text: string
  expected_version: number
  content_sha256: string
  summary_sha256: string
}
interface Challenge extends RemoteIntent {
  request_id: string
  owner_identity: string
  binding_id: string
  transport_version: number
  expires_at: number
  failures: number
}
interface BindingState {
  chat: string
  cursor: number
  lastStep: number
  handled: string[]
  sent: Record<string, string | null>
}

export class FeishuRemote {
  private readonly file: string
  private states: Record<string, BindingState>
  private pending: Challenge | null = null
  constructor(dir: string) {
    this.file = join(dir, 'feishu/remote-state.json')
    this.states = readPrivateJson(this.file, {})
  }
  revoke() { this.pending = null }
  private save() { writePrivateJson(this.file, this.states) }
  state(b: FeishuRemoteBinding) {
    return this.states[b.binding_id] ??= { chat: b.self_chat_id, cursor: Date.parse(b.paired_at), lastStep: -1, handled: [], sent: {} }
  }
  discardBinding(id: string) {
    if (Object.hasOwn(this.states, id)) { delete this.states[id]; this.save() }
  }
  hasProtectedControlChats() { return Object.keys(this.states).length > 0 }
  isControlChat(id: string) { return Object.values(this.states).some(s => s.chat === id) }
  advance(b: FeishuRemoteBinding, ts: number) { this.state(b).cursor = Math.max(this.state(b).cursor, ts); this.save() }
  sent(b: FeishuRemoteBinding, id: string, triage: string | null) { this.state(b).sent[id] = triage; this.save() }
  claim(b: FeishuRemoteBinding, m: FeishuRawMessage, sent: ReadonlySet<string>) {
    const state = this.state(b)
    if (m.chat_id !== b.self_chat_id || m.chat_type !== 'p2p' || m.sender_id !== b.owner_identity || m.sender_type !== 'user' ||
        m.msg_type !== 'text' || m.ts < Date.parse(b.paired_at) || sent.has(m.message_id) || Object.hasOwn(state.sent, m.message_id) ||
        !/^\/corvus [^\r\n]+$/u.test(m.text) || state.handled.includes(m.message_id)) return false
    // 先写执行回执，再执行副作用。中断后的同一条命令不会触发第二次发送。
    state.handled.push(m.message_id)
    this.save()
    return true
  }
  issue(intent: RemoteIntent, b: FeishuRemoteBinding, transport_version: number, now = Date.now()) {
    if (!b.totp_verified) throw new Error('请先在面板核验动态口令')
    this.pending = { ...intent, request_id: 'req_' + randomUUID(), binding_id: b.binding_id, owner_identity: b.owner_identity,
      transport_version, expires_at: now + 300_000, failures: 0 }
    return this.pending.request_id
  }
  verify(b: FeishuRemoteBinding, secret: string, code: string, now = Date.now()) {
    const state = this.state(b)
    const result = verifyTotp(secret, code, now, state.lastStep)
    if (result.step === undefined) return false
    state.lastStep = result.step
    this.save()
    return true
  }
  confirm(id: string, b: FeishuRemoteBinding, version: number, secret: string, code: string, now = Date.now()) {
    const req = this.pending
    if (!b.totp_verified || !req || req.request_id !== id || req.binding_id !== b.binding_id || req.owner_identity !== b.owner_identity ||
        req.transport_version !== version || now >= req.expires_at) throw new Error('请求已失效，请重新申请')
    if (!this.verify(b, secret, code, now)) {
      if (++req.failures >= 5) this.revoke()
      throw new Error('动态口令无效或已使用')
    }
    this.revoke()
    return req
  }
}
