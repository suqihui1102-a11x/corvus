import { redactFrontierTokens } from '../shared/redact.ts'
import type { FeishuConfig, FeishuHealthStatus, FeishuRawMessage } from '../types.ts'
import { normalizeMessage } from './lark-cli.ts'
import { replyTarget, type SendRequest } from './write-gate.ts'

export interface FeishuWsFrame {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: { key: string; value: string }[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  logIdNew?: string
}

function varint(value: bigint) {
  if (value < 0n || value > 0xffffffffffffffffn) throw new Error('无效的 Protobuf 整数')
  const bytes = []
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128)
    value >>= 7n
  }
  return Buffer.from([...bytes, Number(value)])
}

function bytesField(tag: number, value: Uint8Array | string) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value
  return Buffer.concat([Buffer.from([tag * 8 + 2]), varint(BigInt(bytes.length)), bytes])
}

export function encodeWsFrame(frame: FeishuWsFrame): Uint8Array {
  const fields = [frame.seqId, frame.logId, BigInt.asUintN(64, BigInt(frame.service)), BigInt.asUintN(64, BigInt(frame.method))]
    .flatMap((n, i) => [Buffer.from([(i + 1) * 8]), varint(n)])
  for (const h of frame.headers) fields.push(bytesField(5, Buffer.concat([bytesField(1, h.key), bytesField(2, h.value)])))
  for (const [i, value] of [frame.payloadEncoding, frame.payloadType, frame.payload, frame.logIdNew].entries()) {
    if (value !== undefined) fields.push(bytesField(6 + i, value))
  }
  return Buffer.concat(fields)
}

function* fields(buf: Uint8Array) {
  let pos = 0
  function readInt() {
    let value = 0n
    for (let shift = 0n; shift <= 63n && pos < buf.length; shift += 7n) {
      const b = buf[pos++]
      if (shift === 63n && b > 1) break
      value |= BigInt(b & 127) << shift
      if (b < 128) return value
    }
    throw new Error('无效的 Protobuf varint')
  }
  while (pos < buf.length) {
    const tag = Number(readInt())
    if (!Number.isSafeInteger(tag) || tag < 8 || tag > 0xffffffff) throw new Error('无效的 Protobuf 字段')
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (wire === 0) { yield { field, value: readInt() }; continue }
    const size = wire === 2 ? Number(readInt()) : wire === 5 ? 4 : wire === 1 ? 8 : -1
    if (size < 0 || size > buf.length - pos) throw new Error('无效的 Protobuf 字段长度')
    if (wire === 2) yield { field, value: buf.subarray(pos, pos + size) }
    pos += size
  }
}

export function decodeWsFrame(buf: Uint8Array): FeishuWsFrame {
  const frame: FeishuWsFrame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] }
  for (const { field, value } of fields(buf)) {
    if (typeof value === 'bigint') {
      if (field === 1) frame.seqId = value
      if (field === 2) frame.logId = value
      if (field === 3) frame.service = Number(BigInt.asIntN(32, value))
      if (field === 4) frame.method = Number(BigInt.asIntN(32, value))
    } else if (field === 5) {
      const header = { key: '', value: '' }
      for (const h of fields(value)) {
        if (typeof h.value === 'bigint') continue
        if (h.field === 1) header.key = Buffer.from(h.value).toString()
        if (h.field === 2) header.value = Buffer.from(h.value).toString()
      }
      frame.headers.push(header)
    } else if (field === 8) frame.payload = value
    else if (field === 6) frame.payloadEncoding = Buffer.from(value).toString()
    else if (field === 7) frame.payloadType = Buffer.from(value).toString()
    else if (field === 9) frame.logIdNew = Buffer.from(value).toString()
  }
  return frame
}

const coverage = '模式 2（飞书自建应用 WebSocket）：机器人所在白名单群秒级实时到达；原理上收不到机器人不在的群中的 @我。'
const maxBytes = 4 * 1024 * 1024
function safeUrl(raw: string, ws: boolean) {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('无效的飞书连接地址') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || !(url.protocol === (ws ? 'wss:' : 'https:') ||
      (loopback && url.protocol === (ws ? 'ws:' : 'http:')))) throw new Error('飞书连接需要安全地址')
  return url
}

type Options = { botOpenId?: string; fetchFn?: typeof fetch; webSocketFactory?: (url: string) => WebSocket; apiBaseUrl?: string; now?: () => number }
export class FeishuAppWsAdapter {
  private readonly options: Options
  private readonly base: string
  private readonly now: () => number
  private tokens = new Map<string, { value: string; expires: number }>()
  private run?: AbortController
  private socket?: WebSocket
  reconnectExhausted = false
  private ping?: ReturnType<typeof setInterval>
  private reconnect?: ReturnType<typeof setTimeout>
  constructor(options: Options = {}) {
    this.options = options
    this.base = safeUrl(options.apiBaseUrl ?? 'https://open.feishu.cn', false).origin
    this.now = options.now ?? Date.now
  }

  private async request(path: string, body: object | undefined, token?: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(10000)
    try {
      const res = await (this.options.fetchFn ?? fetch)(this.base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
        body: JSON.stringify(body) })
      if (!res.ok || !res.body || Number(res.headers.get('Content-Length')) > maxBytes) {
        void res.body?.cancel().catch(() => {})
        throw new Error()
      }
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.length
          if (size > maxBytes) { void reader.cancel().catch(() => {}); throw new Error() }
          chunks.push(value)
        }
      } finally { reader.releaseLock() }
      const data = JSON.parse(Buffer.concat(chunks).toString())
      if (data.code !== 0) throw new Error()
      return data
    } catch { throw new Error('飞书接口请求失败') }
  }

  private async token(appId: string, secret: string, probe = false) {
    const cached = this.tokens.get(appId)
    if (!probe && cached && cached.expires > this.now() + 300000) return cached.value
    const result = await this.request('/open-apis/auth/v3/tenant_access_token/internal', { app_id: appId, app_secret: secret })
    if (typeof result.tenant_access_token !== 'string' || !result.tenant_access_token) throw new Error('飞书鉴权响应无效')
    this.tokens.set(appId, { value: result.tenant_access_token, expires: this.now() + Number(result.expire) * 1000 })
    return result.tenant_access_token as string
  }

  async testConnection(appId: string, appSecret: string): Promise<FeishuHealthStatus> {
    const h: FeishuHealthStatus = { mode: 'app-ws', status: 'healthy', coverage_note: coverage, resolved_cli_path: null,
      identity_open_id: null, identity_name: appId, ws_connected: this.socket?.readyState === 1, last_error: null, last_poll_at: null }
    try { await this.token(appId, appSecret, true) }
    catch { h.status = 'error'; h.last_error = '飞书应用鉴权失败' }
    return h
  }

  async getMessageMeta(messageId: string, appId: string, secret: string) {
    if (!/^om_[\w-]+$/.test(messageId)) throw new Error('消息 ID 无效')
    const result = await this.request('/open-apis/im/v1/messages/' + messageId, undefined, await this.token(appId, secret))
    const rows: unknown = result.data?.items
    const chatId: unknown = Array.isArray(rows) && rows.find(row => row?.message_id === messageId)?.chat_id
    if (typeof chatId !== 'string' || !/^oc_[\w-]+$/.test(chatId)) throw new Error('无法核验消息所属会话')
    return { chat_id: chatId }
  }

  async sendMessage(appId: string, appSecret: string, req: SendRequest) {
    const reply = replyTarget(req)
    const path = reply ? '/open-apis/im/v1/messages/' + encodeURIComponent(reply) + '/reply' :
      '/open-apis/im/v1/messages?receive_id_type=' + (req.target_type === 'user_id' ? 'open_id' : 'chat_id')
    const result = await this.request(path, { ...(!reply && { receive_id: req.target_id }), msg_type: 'text',
      content: JSON.stringify({ text: redactFrontierTokens(req.content) }), uuid: req.idempotency_key.slice(0, 50) }, await this.token(appId, appSecret))
    return { sent_message_id: typeof result.data?.message_id === 'string' ? result.data.message_id as string : null }
  }

  async start(config: FeishuConfig, appSecret: string, onMessage: (msg: FeishuRawMessage) => void | Promise<void>,
      onStateChange?: (state: { connected: boolean; error: string | null; botOpenId?: string }) => void) {
    this.stop()
    const run = this.run = new AbortController()
    run.signal.addEventListener('abort', () => onStateChange?.({ connected: false, error: null }), { once: true })
    const chats = new Map(config.whitelist_chats.map(c => [c.chat_id, c.name]))
    let botOpenId = this.options.botOpenId
    this.reconnectExhausted = false
    let failures = 0
    const retry = (error: string) => {
      if (run.signal.aborted) return
      if (failures >= 8) {
        this.reconnectExhausted = true
        onStateChange?.({ connected: false, error: '飞书 WebSocket 重连次数已耗尽，可点击立即轮询重新连接' })
        return
      }
      onStateChange?.({ connected: false, error })
      if (run.signal.aborted) return
      const delay = Math.min(60000, 1000 * 2 ** failures++)
      this.reconnect = setTimeout(() => { void connect().catch(() => retry('飞书 WebSocket 重连失败')) }, delay)
      this.reconnect.unref?.()
    }
    const connect = async () => {
      if (!botOpenId) {
        const token = await this.token(config.app_id, appSecret)
        const info = await this.request('/open-apis/bot/v3/info', undefined, token, run.signal)
        botOpenId = info.bot?.open_id ?? info.data?.bot?.open_id
        if (typeof botOpenId !== 'string' || !botOpenId) throw new Error('飞书应用未返回机器人 open_id')
      }
      const response = await this.request('/callback/ws/endpoint', { AppID: config.app_id, AppSecret: appSecret }, undefined, run.signal)
      if (run.signal.aborted) return
      const url = safeUrl(response.data?.URL, true)
      const interval = Number(response.data?.ClientConfig?.PingInterval)
      let socket: WebSocket
      try { socket = this.options.webSocketFactory?.(url.href) ?? new WebSocket(url.href) }
      catch { throw new Error('飞书 WebSocket 连接失败') }
      this.socket = socket
      socket.binaryType = 'arraybuffer'
      const active = () => !run.signal.aborted && this.socket === socket
      socket.addEventListener('open', () => {
        if (!active()) return
        this.ping = setInterval(() => {
          if (active() && socket.readyState === 1) {
            socket.send(encodeWsFrame({ seqId: 0n, logId: 0n, service: Number(url.searchParams.get('service_id')) || 0,
              method: 0, headers: [{ key: 'type', value: 'ping' }] }))
          }
        }, (Number.isFinite(interval) && interval > 0 ? Math.min(interval, 3600) : 120) * 1000)
        this.ping.unref?.()
        onStateChange?.({ connected: true, error: null, botOpenId })
      })
      const fragments = new Map<string, { parts: Map<number, Uint8Array>; expires: number; total: number; size: number }>()
      let bufferedBytes = 0
      socket.addEventListener('message', async event => {
        if (!active()) return
        for (const [id, batch] of fragments) {
          if (batch.expires <= this.now()) {
            bufferedBytes -= batch.size
            fragments.delete(id)
          }
        }
        try {
          const raw = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data
          if (!active() || !(raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) || raw.byteLength > maxBytes) return
          const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          const frame = decodeWsFrame(bytes)
          failures = 0
          const headers = new Map(frame.headers.map(h => [h.key, h.value]))
          if (frame.method !== 1 || headers.get('type') !== 'event' || !frame.payload) return
          let payload = frame.payload
          const total = Number(headers.get('sum') ?? 1)
          if (total !== 1) {
            const id = headers.get('message_id')
            const index = Number(headers.get('seq') ?? NaN)
            if (!id || !Number.isInteger(total) || total < 2 || total > 128 || !Number.isInteger(index) || index < 0 || index >= total) return
            const batch = fragments.get(id) ?? { parts: new Map<number, Uint8Array>(), expires: this.now() + 60000, total, size: 0 }
            if (batch.total !== total || (!fragments.has(id) && fragments.size >= 16)) return
            const delta = payload.length - (batch.parts.get(index)?.length ?? 0)
            if (bufferedBytes + delta > maxBytes) return
            // 仅保存分片本身，避免子视图保留整帧的底层内存。
            batch.parts.set(index, Buffer.from(payload))
            batch.size += delta
            bufferedBytes += delta
            fragments.set(id, batch)
            if (batch.parts.size < total) return
            payload = Buffer.concat(Array.from({ length: total }, (_, i) => batch.parts.get(i)!))
            bufferedBytes -= batch.size
            fragments.delete(id)
          }
          const envelope = JSON.parse(Buffer.from(payload).toString())
          if (envelope.header?.event_type === 'im.message.receive_v1') {
            const { message, sender } = envelope.event
            const msg = normalizeMessage({ ...message, sender }, { chatName: chats.get(message.chat_id),
              parseJsonContent: true, openId: botOpenId })
            if (msg && (chats.has(msg.chat_id) || msg.chat_type === 'p2p' || msg.is_at_me)) await onMessage(msg)
          }
          if (active()) socket.send(encodeWsFrame({ ...frame, payload: Buffer.from(JSON.stringify({ code: 200 })) }))
        } catch { /* 解析或归档失败时不确认，让飞书重投。 */ }
      })
      const disconnected = (error: string) => {
        if (!active()) return
        this.socket = undefined
        clearInterval(this.ping)
        fragments.clear()
        bufferedBytes = 0
        retry(error)
      }
      socket.addEventListener('close', () => disconnected('飞书 WebSocket 连接已关闭'))
      socket.addEventListener('error', () => {
        if (!active()) return
        disconnected('飞书 WebSocket 连接错误')
        socket.close()
      })
    }
    try { await connect() }
    catch (error) {
      retry('飞书 WebSocket 初次连接失败')
      throw error
    }
  }

  stop() {
    this.run?.abort()
    clearTimeout(this.reconnect)
    clearInterval(this.ping)
    this.socket?.close()
    this.socket = undefined
  }
}
