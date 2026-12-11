import { createHash } from 'node:crypto'
import { clipUtf8 } from '../core/entities.ts'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { redactFrontierTokens, redactSecrets } from '../shared/redact.ts'
import type { FeishuChatCandidate, FeishuDocPage, FeishuDocHit, FeishuConfig, FeishuHealthStatus, FeishuRawMessage } from '../types.ts'
import { replyTarget, type SendRequest } from './write-gate.ts'

const coverage = '模式 1（用户态 lark-cli 轮询）：覆盖白名单群（30s-120s 退避轮询）及全量 @我 / 私聊定时查询；无秒级推送。'
type Exec = (bin: string, args: string[], opts: { shell: false; timeout: number; maxBuffer: number; encoding: 'utf8' }) => Promise<{ stdout: string }>
type ProfileOptions = { profile?: string | null }
function profileArgs(options?: ProfileOptions) { return options?.profile ? ['--profile', options.profile] : [] }

type Options = { dataDir?: string; execFileFn?: Exec; existsSyncFn?: (path: string) => boolean; now?: () => number }
type Cursor = { nextPollAt: number; intervalSec: number; lastCursorIso: string; boundaryIds: string[]
  continuation?: { token: string; endIso: string; latest: number; boundaryIds: string[] } }
type PollOptions = { scanOwnCommands?: boolean; force?: boolean; ignoreMessageIds?: ReadonlySet<string> }

function str(value: unknown): string { return typeof value === 'string' ? value : '' }
function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function lookupRows(data: unknown, keys: string[]): unknown[] {
  if (Array.isArray(data)) return data
  for (const key of keys) {
    const rows = obj(data)[key]
    if (Array.isArray(rows)) return rows
  }
  throw new Error('飞书查询结果格式无效')
}

function businessError(value: unknown) {
  const row = obj(value)
  if (row.ok !== false && (row.code == null || Number(row.code) === 0)) return null
  const nested = obj(row.error)
  const fields = [obj(nested.details).code, nested.api_code, row.code, row.msg, row.error, nested.code, nested.type, nested.message, nested.msg]
  const details = fields.filter(v => typeof v === 'string' || typeof v === 'number').join(' ')
  return new Error('lark-cli 请求失败 ' + redactSecrets(details).slice(0, 1024))
}

function checkQuery(query: string) {
  if (!query || /^-|[\x00-\x1f\x7f]/u.test(query)) throw new Error('飞书查询词无效')
}

/** 格式化为 lark-cli 要求的 RFC 3339 本地偏移时间（不带毫秒和 Z，避免飞书 99992402 校验失败） */
export function formatLarkIso(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`
}

function normalizeCursorIso(iso: string | undefined, fallbackMs: number): string {
  const parsed = iso ? Date.parse(iso) : NaN
  return formatLarkIso(Number.isFinite(parsed) ? parsed : fallbackMs)
}

function parseIntField(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return null
}

function precedesTrigger(message: FeishuRawMessage, trigger: FeishuRawMessage) {
  if (message.chat_id !== trigger.chat_id || message.message_id === trigger.message_id) return false
  if (message.thread_id && message.thread_id === trigger.thread_id &&
      message.thread_message_position != null && message.thread_message_position >= 0 &&
      trigger.thread_message_position != null && trigger.thread_message_position >= 0)
    return message.thread_message_position < trigger.thread_message_position
  if (message.message_position != null && message.message_position >= 0 &&
      trigger.message_position != null && trigger.message_position >= 0)
    return message.message_position < trigger.message_position
  return message.ts < trigger.ts
}

/** 按与比较对象无关的严格弱序键排序（时间 -> 群内正序号优先 -> 位置/话题序号 -> message_id），杜绝循环比较 */
export function sortFeishuMessages<T extends FeishuRawMessage>(messages: T[]): T[] {
  const keyOf = (m: FeishuRawMessage): [number, number, number, string, string] => {
    const hasMainPos = typeof m.message_position === 'number' && m.message_position >= 0
    const primaryPos = hasMainPos
      ? m.message_position!
      : typeof m.thread_message_position === 'number'
        ? m.thread_message_position
        : Number.MAX_SAFE_INTEGER
    return [m.ts, hasMainPos ? 0 : 1, primaryPos, m.thread_id ?? '', m.message_id]
  }
  return [...messages].sort((a, b) => {
    const ka = keyOf(a)
    const kb = keyOf(b)
    if (ka[0] !== kb[0]) return ka[0] - kb[0]
    if (ka[1] !== kb[1]) return ka[1] - kb[1]
    if (ka[2] !== kb[2]) return ka[2] - kb[2]
    if (ka[3] !== kb[3]) return ka[3].localeCompare(kb[3])
    return ka[4].localeCompare(kb[4])
  })
}

export function classifyFeishuResource(ref: string) {
  const match = /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/(docx?|docs|wiki|sheets|base|bitable|minutes)\/([\w-]+)\/?(?:[?#][^\s\\]*)?$/iu.exec(ref)
  if (!match || /[\s\p{Cc}\\]/u.test(ref)) return null
  const path = match[1].toLowerCase()
  const kind = path === 'sheets' || path === 'minutes' ? path : ['base', 'bitable'].includes(path) ? 'base' : 'doc'
  return { kind, token: match[2] }
}

const attachmentLabels = new Map([
  ['image', '[图片]'], ['file', '[文件]'], ['audio', '[音频]'],
  ['video', '[视频]'], ['media', '[视频]'], ['sticker', '[表情]']
])

function visibleMessageText(content: unknown, type: string | null, parseJson: boolean) {
  if (type === 'merge_forward') return '[合并转发消息]'
  const attachment = attachmentLabels.get(type ?? '')
  const rich = type === 'post' || type === 'interactive'
  if (typeof content === 'string') {
    if (!(rich || parseJson || attachment) || !/^[{\[]/u.test(content.trimStart())) return content.trim() ? content : attachment ?? ''
    if (content.length > 1024 * 1024) return attachment ?? (rich ? '[富消息过长]' : '')
    try { content = JSON.parse(content) }
    catch { return attachment ?? (rich ? '[富消息格式异常]' : str(content)) }
  }
  if (!rich) return str(obj(content).text) || attachment || ''
  const parts: string[] = []
  let remaining = 16384
  let nodes = 0
  function visit(value: unknown, depth: number) {
    if (depth > 16 || ++nodes > 4096 || remaining <= 0) return
    if (typeof value === 'string') {
      const part = value.slice(0, remaining)
      if (part.trim()) { parts.push(part); remaining -= part.length + 1 }
      return
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        if (nodes >= 4096 || remaining <= 0) break
        visit(child, depth + 1)
      }
      return
    }
    const n = obj(value)
    if (n.tag === 'at') visit(n.user_name ?? n.name ?? n.user_id, depth + 1)
    for (const key of ['post', 'zh_cn', 'en_us', 'header', 'title', 'body', 'elements', 'columns', 'fields', 'text', 'content']) {
      if (n[key] !== undefined) visit(n[key], depth + 1)
    }
    if (n.tag === 'a') visit(n.href, depth + 1)
  }
  visit(content, 0)
  return parts.join(' ').trim() || (type === 'post' ? '[富文本消息]' : '[互动卡片]')
}

export function normalizeMessage(raw: unknown, defaults: { chatId?: string; chatName?: string; dm?: boolean; atMe?: boolean; openId?: string | null; parseJsonContent?: boolean } = {}): FeishuRawMessage | null {
  const m = obj(raw)
  const sender = obj(m.sender)
  const id = str(m.message_id)
  const chat = str(m.chat_id) || defaults.chatId
  const time = m.create_time ?? m.ts
  const num = typeof time === 'number' || /^\d+$/.test(str(time)) ? Number(time) : NaN
  const ts = Number.isFinite(num) ? (num < 1e11 ? num * 1000 : num) : Date.parse(str(time))
  if (!id || !chat || !Number.isFinite(new Date(ts).getTime()) || m.deleted === true) return null
  const bodyContent = obj(m.body).content
  const content = bodyContent ?? m.content ?? m.text
  const msg_type = str(m.msg_type) || str(m.message_type) || null
  const text = visibleMessageText(content, msg_type, bodyContent != null || defaults.parseJsonContent === true)
  if (!text.trim()) return null
  const sender_id = str(obj(sender.sender_id).open_id) || str(obj(sender.id).open_id) || str(sender.id) || str(m.sender_id)
  const sender_type = str(sender.sender_type) || str(sender.type) || str(m.sender_type) || null
  const mentioned = defaults.openId && Array.isArray(m.mentions) && m.mentions.some(value => {
    const mention = obj(value)
    return mention.id === defaults.openId || obj(mention.id).open_id === defaults.openId
  })
  // lark-cli 实际把被回复消息 ID 放在 reply_to、话题 ID 放在 thread_id
  const parent_id = str(m.reply_to) || str(m.parent_id) || null
  const thread_id = str(m.thread_id) || null
  const root_id = str(m.root_id) || null
  return { message_id: id, chat_id: chat, chat_name: str(m.chat_name) || defaults.chatName || null,
    chat_type: defaults.dm || m.chat_type === 'p2p' ? 'p2p' : 'group', sender_id,
    sender_name: str(sender.name) || str(m.sender_name) || sender_id || 'unknown',
    sender_type, msg_type, ts, text,
    is_at_me: Boolean(defaults.atMe || mentioned || m.is_at_me === true),
    root_id, parent_id, thread_id,
    message_position: parseIntField(m.message_position),
    thread_message_position: parseIntField(m.thread_message_position) }
}

export class LarkCliAdapter {
  private readonly exec: Exec
  private readonly exists: (path: string) => boolean
  private readonly now: () => number
  private cached?: string
  private cursors = new Map<string, Cursor>()
  private readonly cursorPath?: string
  private readonly confidential = new Map<string, number>()
  private polling: Promise<unknown> = Promise.resolve()
  constructor(options: Options = {}) {
    if (options.dataDir) {
      this.cursorPath = join(options.dataDir, 'feishu', 'cli-cursors.json')
      this.cursors = new Map(readPrivateJson<[string, Cursor][]>(this.cursorPath, []))
    }
    this.exec = options.execFileFn ?? promisify(execFile)
    this.exists = options.existsSyncFn ?? existsSync
    this.now = options.now ?? Date.now
  }

  async resolveBinary(configuredPath?: string) {
    const path = configuredPath?.trim()
    if (path) {
      if (!this.exists(path)) throw Object.assign(new Error('找不到指定的 lark-cli'), { code: 'ENOENT' })
      return path
    }
    if (this.cached) return this.cached
    try {
      const result = await this.exec(process.env.SHELL || '/bin/zsh', ['-lc', 'command -v lark-cli'],
        { shell: false, timeout: 3000, maxBuffer: 65536, encoding: 'utf8' })
      const found = result.stdout.trim().split('\n').at(-1)
      if (found?.startsWith('/')) this.cached = found
    } catch { /* 下次重新探测登录 Shell。 */ }
    return this.cached ?? 'lark-cli'
  }

  private async run(bin: string, args: string[], allowMarkdown = false, timeoutMs = 20000) {
    let result
    try { result = await this.exec(bin, args, { shell: false, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }) }
    catch (error) {
      const failed = error as { stdout?: string; stderr?: string }
      for (const output of [failed.stdout, failed.stderr]) {
        if (!output?.trimStart().startsWith('{')) continue
        let envelope
        try { envelope = JSON.parse(output) } catch { continue }
        const detail = businessError(envelope)
        if (detail) throw detail
      }
      throw error
    }
    let parsed
    try { parsed = JSON.parse(result.stdout) }
    catch (error) {
      if (allowMarkdown) return result.stdout
      throw error
    }
    if (allowMarkdown && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
      return typeof parsed === 'string' ? parsed : result.stdout
    }
    const error = businessError(parsed)
    if (error) throw error
    return parsed?.data ?? parsed
  }

  private classifyLookupError(err: unknown): Error {
    const e = err as { code?: string; killed?: boolean; signal?: string; message?: string; stderr?: string } | null
    const code = e?.code ?? ''
    const detail = `${e?.message ?? ''} ${e?.stderr ?? ''}`.toLowerCase()
    if (code === 'ENOENT') return new Error('找不到 lark-cli，请确认已安装或在配置中填写绝对路径')
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || detail.includes('maxbuffer')) {
      return new Error('飞书返回内容过大，已超过单次读取缓冲上限')
    }
    if (code === 'ETIMEDOUT' || e?.killed || e?.signal === 'SIGTERM') {
      return new Error('lark-cli 查询超时，请稍后重试')
    }
    if (/(?:rate.limit|too many|frequency|限流|99991400|\b429\b)/i.test(detail)) return new Error('飞书查询限流，请稍后重试')
    if (/(?:permission|forbidden|scope|no_permission|99991672|1770032)/i.test(detail)) {
      return new Error('缺少飞书资源的只读访问权限')
    }
    if (/(?:token expired|invalid.*token|auth|login|expired|99991663|99991668|99991677)/i.test(detail)) {
      return new Error('lark-cli 登录凭证已失效或未登录，请重新登录飞书')
    }
    return new Error('lark-cli 只读查询失败')
  }

  private async lookup(configuredPath: string | undefined, args: string[], allowMarkdown = false) {
    try {
      // 统一复用 resolveBinary（含登录 Shell PATH 探测与缓存），避免 GUI 环境首次拉群找不到 nvm 路径
      const bin = await this.resolveBinary(configuredPath)
      return await this.run(bin, args, allowMarkdown)
    } catch (err) {
      throw this.classifyLookupError(err)
    }
  }

  async searchMinutes(path: string, start: string, end: string, filter: '--participant-ids' | '--owner-ids', token?: string) {
    const page = await this.lookup(path, ['minutes', '+search', '--as', 'user', filter, 'me',
      '--start', start, '--end', end, '--page-size', '15', '--format', 'json', ...(token ? ['--page-token', token] : [])])
    const items = lookupRows(page, ['items']).map(raw => {
      const row = obj(raw)
      const token = str(row.token ?? row.minute_token)
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(token)) throw new Error('无效的妙记 token')
      return { token, title: str(row.title ?? row.display_info ?? obj(row.meta_data).description),
        app_link: str(obj(row.meta_data).app_link), time: row.create_time ?? row.update_time }
    })
    const next = str(page.page_token ?? page.next_page_token)
    if (page.has_more && !next) throw new Error('妙记搜索缺少下一页游标')
    return { items, next: page.has_more === false ? '' : next }
  }

  async detailMinutes(path: string, tokens: string[]) {
    const data = await this.lookup(path, ['minutes', '+detail', '--as', 'user', '--minute-tokens', tokens.join(','),
      '--summary', '--todo', '--format', 'json'])
    const remaining = new Set(tokens)
    const minutes = lookupRows(data, ['minutes']).map(raw => {
      const row = obj(raw)
      const artifacts = obj(row.artifacts)
      if (!remaining.delete(str(row.minute_token)) || (artifacts.todos != null && !Array.isArray(artifacts.todos)))
        throw new Error('无效的妙记详情')
      return { token: str(row.minute_token), title: str(row.title), note_id: str(row.note_id), summary: str(artifacts.summary),
        todos: ((artifacts.todos ?? []) as unknown[]).map(rawTodo => {
          const todo = obj(rawTodo)
          if ((todo.owner_id != null && typeof todo.owner_id !== 'string') ||
              (todo.is_done != null && typeof todo.is_done !== 'boolean')) throw new Error('无效的妙记待办')
          const ids = new Set<string>()
          if (todo.owner_id) ids.add(str(todo.owner_id))
          for (const owners of [todo.assignees, todo.owner_ids, todo.owners]) {
            if (owners == null) continue
            if (!Array.isArray(owners)) throw new Error('无效的妙记负责人列表')
            for (const owner of owners) {
              const entry = obj(owner)
              const id = typeof owner === 'string' ? owner :
                str(entry.open_id ?? entry.owner_id ?? obj(entry.user_id).open_id ?? entry.user_id ?? obj(entry.id).open_id ?? entry.id)
              if (!id.trim()) throw new Error('无法识别妙记负责人')
              ids.add(id)
            }
          }
          return { todo_id: str(todo.todo_id), content: str(todo.content), owner_ids: [...ids].sort(),
            owner_name: str(todo.owner_name), is_done: todo.is_done === true, due_time: todo.due_time }
        }) }
    })
    if (remaining.size) throw new Error('妙记详情缺少请求的 token')
    return minutes
  }

  async listChats(configuredPath?: string, options?: { query?: string; limit?: number }): Promise<FeishuChatCandidate[]> {
    const query = options?.query?.trim()
    if (query) checkQuery(query)
    const requested = options?.limit ?? 50
    const limit = Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : 50
    const pageSize = Math.max(1, Math.min(50, limit || 50))
    const args = query
      ? ['+chat-search', '--as', 'user', '--query', query.slice(0, 60), '--page-size', String(pageSize)]
      : ['+chat-list', '--as', 'user', '--page-size', String(pageSize)]
    const data = await this.lookup(configuredPath, ['im', ...args, '--format', 'json'])
    const chats = new Map<string, FeishuChatCandidate>()
    for (const item of lookupRows(data, ['items', 'chats'])) {
      if (chats.size >= limit) break
      const row = obj(item)
      const id = str(row.chat_id ?? row.id)
      if (!id || chats.has(id)) continue
      const count = row.member_count ?? row.user_count
      chats.set(id, { chat_id: id, name: str(row.name ?? row.chat_name) || id, chat_mode: str(row.chat_mode) || null,
        member_count: typeof count === 'number' || /^\d+$/.test(str(count)) ? Number(count) : null })
    }
    return [...chats.values()]
  }

  async searchDocs(query: string, configuredPath?: string, limit = 10): Promise<FeishuDocHit[]> {
    const keyword = query.trim()
    checkQuery(keyword)
    const size = Number.isFinite(limit) ? Math.max(1, Math.min(20, Math.trunc(limit))) : 10
    const data = await this.lookup(configuredPath, ['docs', '+search', '--as', 'user', '--query',
      Array.from(keyword).slice(0, 30).join(''), '--page-size', String(size), '--format', 'json'])
    const docs: FeishuDocHit[] = []
    for (const item of lookupRows(data, ['items', 'results', 'res_units', 'docs'])) {
      const row = obj(item)
      const meta = obj(row.result_meta)
      const token = str(row.token ?? row.doc_token ?? row.document_id ?? row.obj_token ?? meta.token ?? row.entity_id)
      if (!token) continue
      const owner = row.owner ?? row.owner_name ?? meta.owner_name ?? meta.owner_id
      const updated = row.updated_at ?? meta.update_time_iso ?? meta.update_time ?? row.update_time
      docs.push({ token, doc_type: str(row.doc_type ?? meta.doc_types ?? row.entity_type),
        title: str(row.title ?? meta.title) || str(row.title_highlighted).replace(/<\/?hb?>/gu, ''), url: str(row.url ?? meta.url) || null,
        owner: str(owner) || str(obj(owner).name) || null, updated_at: typeof updated === 'number' ? String(updated) : str(updated) || null })
      if (docs.length === size) break
    }
    return docs
  }

  async searchContacts(query: string, configuredPath: string | undefined, limit: number) {
    checkQuery(query)
    const data = await this.lookup(configuredPath, ['contact', '+search-user', '--as', 'user', '--query',
      Array.from(query).slice(0, 50).join(''), '--page-size', String(limit), '--json'])
    return lookupRows(data, ['users']).slice(0, limit).map(obj).map(row => ({
      name: redactSecrets(str(row.name) || str(row.localized_name)), open_id: str(row.open_id)
    }))
  }

  async getMessageMeta(messageId: string, configuredPath?: string, options?: ProfileOptions) {
    if (!/^om_[\w-]+$/.test(messageId)) throw new Error('消息 ID 无效')
    const data = await this.lookup(configuredPath, [...profileArgs(options), 'api', 'GET', '/open-apis/im/v1/messages/' + messageId, '--as', 'user'])
    const msg = lookupRows(data, ['items']).map(obj).find(m => m.message_id === messageId)
    if (!msg || !/^oc_[\w-]+$/.test(str(msg.chat_id))) throw new Error('无法核验消息所属会话')
    return { chat_id: str(msg.chat_id), chat_type: str(msg.chat_type), sender_id: str(obj(msg.sender).open_id) || str(obj(msg.sender).id),
      member_ids: msg.member_ids, is_self_chat: msg.is_self_chat }
  }

  async verifySelfChat(meta: Awaited<ReturnType<LarkCliAdapter['getMessageMeta']>>, owner: string, configuredPath?: string, options?: ProfileOptions) {
    if (!owner || meta.sender_id !== owner || meta.is_self_chat === false) return false
    const chatType = meta.chat_type || str((await this.lookup(configuredPath,
      [...profileArgs(options), 'api', 'GET', '/open-apis/im/v1/chats/' + meta.chat_id, '--as', 'user'])).chat_mode)
    if (chatType !== 'p2p') return false
    if (meta.member_ids !== undefined)
      return Array.isArray(meta.member_ids) && meta.member_ids.length > 0 && meta.member_ids.every(id => id === owner)
    if (meta.is_self_chat === true) return true
    const page = await this.lookup(configuredPath, [...profileArgs(options), 'api', 'GET',
      '/open-apis/im/v1/chats/' + meta.chat_id + '/members', '--as', 'user', '--params', '{"member_id_type":"open_id"}'])
    const members = lookupRows(page, ['items'])
    return !page.has_more && members.length > 0 && members.every(member => (obj(member).member_id ?? obj(member).open_id) === owner)
  }

  async controlMessages(chatId: string, start: number, end: number, configuredPath?: string, options?: ProfileOptions) {
    const messages: FeishuRawMessage[] = []
    let token = ''
    const seen = new Set<string>()
    do {
      // 原始消息保留毫秒时间、发送者类型和实际 chat_id，配对边界不能依赖格式化展示时间。
      const params = { container_id_type: 'chat', container_id: chatId, sort_type: 'ByCreateTimeAsc',
        start_time: String(Math.floor(start / 1000)), end_time: String(Math.ceil(end / 1000)), page_size: 50,
        ...(token && { page_token: token }) }
      const page = await this.lookup(configuredPath, [...profileArgs(options), 'api', 'GET', '/open-apis/im/v1/messages', '--as', 'user', '--params', JSON.stringify(params)])
      for (const raw of lookupRows(page, ['items'])) {
        const msg = normalizeMessage(raw, { dm: obj(raw).chat_type !== 'group' })
        if (msg && msg.chat_id === chatId && msg.ts >= start && msg.ts <= end) messages.push(msg)
      }
      token = page.has_more ? str(page.page_token) : ''
      if (page.has_more && (!token || seen.has(token))) throw new Error('本人私聊分页游标无效')
      seen.add(token)
    } while (token)
    return sortFeishuMessages(messages)
  }

  async fetchChat(chatId: string, configuredPath: string | undefined, limit: number) {
    if (!/^oc_[\w-]+$/u.test(chatId)) throw new Error('读取群消息需要有效的 chat_id')
    const data = await this.lookup(configuredPath, ['im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId,
      '--order', 'desc', '--page-size', String(limit), '--no-reactions', '--json'])
    return lookupRows(data, ['messages', 'items']).flatMap(row => {
      const msg = normalizeMessage(row, { chatId })
      return msg && msg.chat_id === chatId ? [{ message_id: msg.message_id, ts: msg.ts,
        sender: redactSecrets(msg.sender_name), text: redactSecrets(msg.text) }] : []
    }).slice(0, limit)
  }

  async fetchDoc(docRef: string, configuredPath?: string, maxBytes = 12288, offset = 0, expectedHash?: string): Promise<FeishuDocPage> {
    const resource = classifyFeishuResource(docRef)
    if (!resource && (!/^[\w-]+$/u.test(docRef) || docRef.startsWith('-') || /\s/u.test(docRef))) {
      throw new Error('飞书资源 URL 或 token 无效或类型不支持')
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('无效的文档字节范围')
    }
    if (offset > 0 && !expectedHash) throw new Error('续读时必须提供上一页的 content_hash')
    if (expectedHash !== undefined && (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash))) throw new Error('无效的 content_hash')
    const token = resource?.token ?? docRef
    let body: string
    let title = ''
    let resultToken = token
    let url = resource ? docRef : null
    if (resource && resource.kind !== 'doc') {
      const args = resource.kind === 'sheets' ? ['sheets', '+workbook-info', '--spreadsheet-token', token]
        : resource.kind === 'base' ? ['base', '+table-list', '--base-token', token]
        : ['minutes', '+detail', '--minute-tokens', token, '--summary']
      const data = await this.lookup(configuredPath, [...args, '--as', 'user', '--json'])
      if (resource.kind === 'minutes') {
        const minute = obj(lookupRows(data, ['minutes'])[0])
        title = str(minute.title)
        body = str(obj(minute.artifacts).summary) || title || '该妙记暂无摘要'
      } else {
        title = resource.kind === 'sheets' ? '电子表格工作表' : '多维表格数据表'
        const rows = lookupRows(data, ['sheets', 'tables', 'items']).map(obj)
        body = [title, ...rows.map(row => str(row.title ?? row.sheet_name ?? row.name ?? row.table_name))].join('\n')
      }
    } else {
      const data = await this.lookup(configuredPath, ['docs', '+fetch', '--as', 'user', '--doc', docRef,
        '--doc-format', 'markdown', '--detail', 'simple'], true)
      const doc = obj(data?.document ?? data)
      const raw = typeof data === 'string' ? data : doc.markdown ?? doc.content
      if (typeof raw !== 'string') throw new Error('飞书文档缺少 Markdown 正文')
      if (doc.truncated === true || data?.truncated === true) throw new Error('飞书未返回完整正文，无法按字节续读')
      body = raw
      title = str(doc.title) || /^# (.+)$/m.exec(body)?.[1] || token
      resultToken = str(doc.token ?? doc.document_id ?? doc.doc_token ?? doc.doc_id) || token
      url = str(doc.url) || url
    }
    const bytes = Buffer.from(redactSecrets(body))
    const content_hash = createHash('sha256').update(bytes).digest('hex')
    if (expectedHash !== undefined && expectedHash !== content_hash) throw new Error('文档内容已变更，请从第一页重新读取')
    if (offset > bytes.length || (bytes[offset] & 0xc0) === 0x80) throw new Error('offset_bytes 超出正文或不在 UTF-8 字符边界')
    let end = Math.min(offset + maxBytes, bytes.length)
    while (end > offset && (bytes[end] & 0xc0) === 0x80) end--
    if (end === offset && end < bytes.length) throw new Error('max_bytes 不足以容纳下一个 UTF-8 字符')
    return { token: resultToken, content_hash, title: clipUtf8(redactSecrets(title), 256), url: url && redactSecrets(url),
      markdown: bytes.toString('utf8', offset, end), truncated: end < bytes.length,
      next_offset: end < bytes.length ? end : null, total_bytes: bytes.length }
  }

  async checkHealth(configuredPath?: string, resolveProfile = false): Promise<FeishuHealthStatus> {
    const h: FeishuHealthStatus = { mode: 'lark-cli', status: 'error', resolved_cli_path: null, identity_name: null,
      identity_open_id: null, ws_connected: false, coverage_note: coverage, last_poll_at: null, last_error: null }
    try {
      const bin = h.resolved_cli_path = await this.resolveBinary(configuredPath)
      let auth = await this.run(bin, ['auth', 'status', '--json'])
      h.profile = str(auth.profile) || null
      if (resolveProfile && !h.profile) {
        const who = await this.run(bin, ['whoami']).catch(() => null)
        if (str(who?.profile)) {
          // 用同一 profile 再读身份，避免两次默认账号探测间切换。
          h.profile = who.profile
          auth = await this.run(bin, [...profileArgs(h), 'auth', 'status', '--json'])
          if (auth.profile && auth.profile !== h.profile) throw new Error('profile 已变更')
        }
      }
      const u = auth.identities?.user ?? auth.user ?? auth
      const token = u.tokenStatus ?? u.token_status
      const valid = token === undefined ? u.status === 'ready' || u.logged_in === true : ['valid', 'needs_refresh'].includes(token)
      h.status = valid && u.available !== false && u.status !== 'missing' ? 'healthy' : 'expired'
      h.identity_name = str(u.userName ?? u.name) || null
      h.identity_open_id = str(u.openId ?? u.userOpenId ?? u.open_id) || null
      if (h.status === 'expired') h.last_error = '请检查 lark-cli 用户登录状态'
    } catch (err) {
      h.status = (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing_cli' : 'error'
      h.last_error = h.status === 'missing_cli' ? '找不到 lark-cli' : '读取 lark-cli 登录状态失败'
    }
    return h
  }

  poll(config: FeishuConfig, options: PollOptions = {}) {
    // 手动刷新与定时轮询共用游标，避免较慢的旧查询覆盖新进度。
    const task = this.polling.then(() => this.pollOnce(config, options))
    this.polling = task.catch(() => {})
    return task
  }

  private async pollOnce(config: FeishuConfig, options: PollOptions) {
    const health = await this.checkHealth(config.lark_cli_path)
    const messages = new Map<string, FeishuRawMessage>()
    const ownMessages: FeishuRawMessage[] = []
    if (health.status !== 'healthy') return { ownMessages, messages: [], health, hasCursorUpdates: false, commitCursors() {} }
    const now = this.now()
    const updates = new Map<string, { before?: Cursor; after: Cursor }>()
    const streams = config.whitelist_chats.map(chat => ({ key: 'chat:' + chat.chat_id,
      args: ['+chat-messages-list', '--as', 'user', '--chat-id', chat.chat_id, '--order', 'asc'],
      defaults: { chatId: chat.chat_id, chatName: chat.name } as NonNullable<Parameters<typeof normalizeMessage>[1]> }))
    if (options.scanOwnCommands && config.enable_slash_c !== false && config.mode === 'lark-cli' && health.identity_open_id)
      streams.push({ key: 'own', args: ['+messages-search', '--as', 'user', '--sender', health.identity_open_id, '--chat-type', 'group'], defaults: {} })
    if (config.poll_at_me) streams.push({ key: 'at', args: ['+messages-search', '--as', 'user', '--is-at-me'], defaults: { atMe: true } })
    if (config.poll_dm) streams.push({ key: 'dm', args: ['+messages-search', '--as', 'user', '--chat-type', 'p2p'], defaults: { dm: true } })
    for (const { key, args, defaults } of streams) {
      const streamId = JSON.stringify([health.identity_open_id, key])
      if (defaults.chatId && this.cooling(health.identity_open_id, defaults.chatId)) continue
      const prior = this.cursors.get(streamId)
      if (!options.force && prior && prior.nextPollAt > now) continue
      const startIso = normalizeCursorIso(prior?.lastCursorIso, now - 86400000)
      const start = Date.parse(startIso)
      const previousIds = new Set(prior?.boundaryIds)
      const pageState = prior?.continuation
      const endIso = normalizeCursorIso(pageState?.endIso, now)
      let latest = pageState?.latest ?? start
      let boundary = new Set(pageState?.boundaryIds ?? previousIds)
      let token = pageState?.token ?? ''
      const tokens = new Set([token])
      const found: FeishuRawMessage[] = []
      try {
        // 分页期间固定时间窗；搜索可能倒序返回，末页归档后才能推进时间游标。
        for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
          let page
          try {
            page = await this.run(health.resolved_cli_path!, ['im', ...args, '--no-reactions', '--json',
              '--start', startIso, '--end', endIso, ...(token ? ['--page-token', token] : [])])
          } catch (error) {
            if (!pageState || pageNumber !== 0) throw error
            // 休眠后分页票据可能已失效，从同一时间窗开头重读，归档按消息 ID 去重。
            token = ''
            tokens.clear()
            latest = start
            boundary = new Set(previousIds)
            continue
          }
          const rows = page.messages ?? page.items ?? page
          if (!Array.isArray(rows)) throw new Error('飞书消息列表格式无效')
          for (const row of rows) {
            const msg = normalizeMessage(row, { ...defaults, openId: health.identity_open_id })
            if (!msg || msg.ts < start || (msg.ts === start && previousIds.has(msg.message_id))) continue
            if (msg.ts > latest) { latest = msg.ts; boundary = new Set() }
            if (msg.ts === latest) boundary.add(msg.message_id)
            if (!options.ignoreMessageIds?.has(msg.message_id)) found.push(msg)
          }
          token = page.has_more ? str(page.page_token) : ''
          if (!page.has_more) break
          if (!token || tokens.has(token)) throw new Error('飞书分页游标无效')
          tokens.add(token)
        }
        for (const msg of found) {
          if (key === 'own') {
            if (msg.sender_id === health.identity_open_id && /^\/c /u.test(msg.text)) ownMessages.push(msg)
            continue
          }
          const other = messages.get(msg.message_id)
          if (other) {
            for (const key of ['chat_name', 'thread_id', 'parent_id', 'root_id', 'sender_type', 'msg_type'] as const) {
              msg[key] = other[key] || msg[key] || null
            }
            msg.message_position = other.message_position ?? msg.message_position
            msg.thread_message_position = other.thread_message_position ?? msg.thread_message_position
            if (other.sender_name && other.sender_name !== 'unknown') msg.sender_name = other.sender_name
            msg.sender_id = other.sender_id || msg.sender_id
          }
          if (other?.is_at_me) msg.is_at_me = true
          if (other?.chat_type === 'p2p') msg.chat_type = 'p2p'
          messages.set(msg.message_id, msg)
        }
        const intervalSec = found.length || token ? config.min_poll_sec : Math.min(config.max_poll_sec, 2 * (prior?.intervalSec ?? config.min_poll_sec))
        const completedIso = latest === start && !boundary.size ? endIso : formatLarkIso(latest)
        const after: Cursor = { intervalSec, nextPollAt: now + intervalSec * 1000,
          lastCursorIso: token ? startIso : completedIso,
          boundaryIds: token ? [...previousIds] : [...boundary] }
        if (token) after.continuation = { token, endIso, latest, boundaryIds: [...boundary] }
        updates.set(streamId, { before: prior, after })
      } catch (error) {
        if (defaults.chatId && this.coolOnDenial(error, health.identity_open_id, defaults.chatId)) continue
        health.status = 'error'
        health.last_error = '飞书轮询失败，已保留失败查询的游标'
      }
    }
    health.last_poll_at = new Date(now).toISOString()
    const commitCursors = () => {
      if (!updates.size) return
      const next = new Map(this.cursors)
      for (const [key, { before, after }] of updates) {
        if (next.get(key) === before) next.set(key, after)
      }
      if (this.cursorPath) writePrivateJson(this.cursorPath, [...next])
      this.cursors = next
      updates.clear()
    }
    return { ownMessages, messages: [...messages.values()], health, hasCursorUpdates: updates.size > 0, commitCursors }
  }

  private cooling(identity: string | null | undefined, chat: string) {
    return (this.confidential.get(JSON.stringify([identity, chat])) ?? 0) > this.now()
  }

  private coolOnDenial(error: unknown, identity: string | null | undefined, chat: string) {
    if (!/\b231203\b/.test(String(error))) return false
    this.confidential.set(JSON.stringify([identity, chat]), this.now() + 3600_000)
    return true
  }

  private async threadBefore(trigger: FeishuRawMessage, read: (args: string[]) => Promise<Record<string, unknown> | null>) {
    const found = new Map<string, FeishuRawMessage>()
    const tokens = new Set<string>()
    let token = ''
    for (let n = 0; n < 8 && found.size < 10; n++) {
      const page = await read(['im', '+threads-messages-list', '--as', 'user', '--thread', trigger.thread_id!,
        '--order', 'desc', '--page-size', '10', '--no-reactions', '--json', ...(token ? ['--page-token', token] : [])])
      if (!page) break
      for (const raw of lookupRows(page, ['messages', 'items'])) {
        const msg = normalizeMessage(raw, { chatId: trigger.chat_id, chatName: trigger.chat_name ?? undefined })
        if (!msg || msg.thread_id && msg.thread_id !== trigger.thread_id) continue
        msg.thread_id ??= trigger.thread_id
        if (precedesTrigger(msg, trigger)) found.set(msg.message_id, msg)
      }
      token = str(page.page_token ?? page.next_page_token)
      if (!page.has_more || !token || tokens.has(token)) break
      tokens.add(token)
    }
    const rows = [...found.values()]
    if (rows.every(r => r.thread_message_position != null && r.thread_message_position >= 0))
      return rows.sort((a,b) => a.thread_message_position! - b.thread_message_position!).slice(-10)
    return sortFeishuMessages(rows).slice(-10)
  }

  /** 在独立调用预算内补拉前文，不读写正式轮询游标。 */
  async hydrateContextForMessages(
    targets: FeishuRawMessage[],
    options: {
      configuredPath?: string
      whitelistChatIds: ReadonlySet<string>
      openId?: string | null
      hasArchived?: (chatId: string, messageId: string) => boolean
      maxCalls?: number
      perCallTimeoutMs?: number
      totalBudgetMs?: number
    }
  ): Promise<{
    contextMessages: FeishuRawMessage[]
    contextOnlyNonWhitelist: FeishuRawMessage[]
    callsUsed: number
  }> {
    const eligible = targets.filter(msg => !this.cooling(options.openId, msg.chat_id) && (msg.chat_type === 'p2p' ||
      (options.whitelistChatIds.has(msg.chat_id) ? msg.parent_id || msg.root_id : msg.is_at_me && msg.sender_type === 'user')))
    if (!eligible.length) {
      return { contextMessages: [], contextOnlyNonWhitelist: [], callsUsed: 0 }
    }

    const maxCalls = Math.max(0, Math.min(8, options.maxCalls ?? 4))
    const perCallTimeoutMs = Math.max(500, options.perCallTimeoutMs ?? 8000)
    const totalBudgetMs = Math.max(0, options.totalBudgetMs ?? 15000)
    if (maxCalls === 0 || totalBudgetMs < 500) {
      return { contextMessages: [], contextOnlyNonWhitelist: [], callsUsed: 0 }
    }
    const deadline = this.now() + totalBudgetMs

    let bin: string
    try {
      bin = await this.resolveBinary(options.configuredPath)
    } catch {
      return { contextMessages: [], contextOnlyNonWhitelist: [], callsUsed: 0 }
    }

    const targetIds = new Set(targets.map((m) => m.message_id))
    const collected = new Map<string, FeishuRawMessage>()
    let callsUsed = 0

    const remainingTimeout = (): number => Math.min(perCallTimeoutMs, deadline - this.now())
    const canCall = (): boolean => callsUsed < maxCalls && remainingTimeout() >= 500
    const ingestRows = (rows: unknown, defaults: { chatId?: string; chatName?: string; dm?: boolean },
        accept: (m: FeishuRawMessage) => boolean, limit = 10) => {
      let accepted = 0
      for (const raw of lookupRows(rows, ['messages', 'items'])) {
        const msg = normalizeMessage(raw, { ...defaults, openId: options.openId })
        if (!msg || (defaults.chatId && defaults.chatId !== msg.chat_id) || !accept(msg) || targetIds.has(msg.message_id)) continue
        if (!collected.has(msg.message_id)) {
          collected.set(msg.message_id, msg)
          if (++accepted === limit) break
        }
      }
    }

    const references = new Map<string, string>()
    function wantReference(msg: FeishuRawMessage, id?: string | null) {
      if (id && /^om_[\w-]+$/.test(id) && !targetIds.has(id) && !collected.has(id) && !options.hasArchived?.(msg.chat_id, id)) {
        references.set(id, msg.chat_id)
      }
    }
    const fetchReferences = async () => {
      for (const chat of new Set(references.values())) {
        if (!canCall()) break
        if (this.cooling(options.openId, chat)) continue
        const ids = [...references.keys()].filter(id => references.get(id) === chat).slice(0, 50)
        callsUsed++
        try {
          const page = await this.run(bin, ['im', '+messages-mget', '--as', 'user', '--message-ids', ids.join(','),
            '--no-reactions', '--json'], false, remainingTimeout())
          ingestRows(page, {}, m => ids.includes(m.message_id) && references.get(m.message_id) === m.chat_id, ids.length)
        } catch (error) { this.coolOnDenial(error, options.openId, chat) }
      }
      references.clear()
    }
    for (const msg of eligible) {
      if (options.whitelistChatIds.has(msg.chat_id)) {
        wantReference(msg, msg.parent_id)
        wantReference(msg, msg.root_id)
      } else if (!msg.thread_id) wantReference(msg, msg.parent_id)
    }
    await fetchReferences()

    for (const trigger of eligible) {
      if (!canCall()) break
      if (trigger.chat_type !== 'group' || options.whitelistChatIds.has(trigger.chat_id) || !trigger.thread_id ||
          !/^omt?_[a-zA-Z0-9_-]+$/.test(trigger.thread_id) || this.cooling(options.openId, trigger.chat_id)) continue
      try {
        const rows = await this.threadBefore(trigger, async args => {
          if (!canCall()) return null
          callsUsed++
          return this.run(bin, args, false, remainingTimeout())
        })
        for (const row of rows) if (!targetIds.has(row.message_id)) collected.set(row.message_id, row)
      } catch (error) { this.coolOnDenial(error, options.openId, trigger.chat_id) }
    }

    for (const msg of eligible) {
      if (msg.thread_id && !options.whitelistChatIds.has(msg.chat_id)) wantReference(msg, msg.root_id)
    }
    await fetchReferences()

    const recent = new Map<string, FeishuRawMessage>()
    for (const msg of eligible) {
      if (msg.chat_type !== 'p2p' && options.whitelistChatIds.has(msg.chat_id)) continue
      // 私聊按触发时间回溯，不能让同轮稍后的消息挤掉早一条消息的前文。
      const window = msg.chat_type === 'p2p' ? JSON.stringify([msg.chat_id, msg.ts]) : msg.chat_id
      const previous = recent.get(window)
      if (!previous || previous.ts < msg.ts) recent.set(window, msg)
    }
    for (const trigger of recent.values()) {
      const chatId = trigger.chat_id
      if (this.cooling(options.openId, chatId)) continue
      if (!canCall()) break
      callsUsed++
      const dm = trigger.chat_type === 'p2p'
      const start = dm ? [] : ['--start', formatLarkIso(trigger.ts - 30 * 60_000)]
      try {
        const page = await this.run(bin, ['im', '+chat-messages-list', '--as', 'user', '--chat-id', chatId,
          ...start, '--end', formatLarkIso(trigger.ts + 60_000), '--order', 'desc', '--page-size', '10', '--no-reactions', '--json'],
          false, remainingTimeout())
        ingestRows(page, { chatId, chatName: trigger.chat_name ?? undefined, dm }, m => precedesTrigger(m, trigger))
      } catch (error) { this.coolOnDenial(error, options.openId, chatId) }
    }

    const sorted = sortFeishuMessages([...collected.values()].filter(m => !this.cooling(options.openId, m.chat_id)))
    const contextOnlyNonWhitelist = sorted.filter((m) => !options.whitelistChatIds.has(m.chat_id))
    return { contextMessages: sorted, contextOnlyNonWhitelist, callsUsed }
  }

  async slashContext(trigger: FeishuRawMessage, identity: string, configuredPath?: string) {
    if (this.cooling(identity, trigger.chat_id)) return null
    try {
      const bin = await this.resolveBinary(configuredPath)
      if (trigger.thread_id) return await this.threadBefore(trigger, args => this.run(bin, args))
      const result = await this.run(bin, ['im', '+chat-messages-list', '--chat-id', trigger.chat_id,
        '--end', formatLarkIso(trigger.ts + 1000), '--as', 'user', '--order', 'desc', '--page-size', '12', '--no-reactions', '--json'])
      return sortFeishuMessages(lookupRows(result, ['messages', 'items']).flatMap(row => {
        const msg = normalizeMessage(row, { chatId: trigger.chat_id })
        return msg && precedesTrigger(msg, trigger) ? [msg] : []
      }))
    } catch (error) {
      if (!this.coolOnDenial(error, identity, trigger.chat_id)) throw error
      return null
    }
  }

  async agenda(now: number, configuredPath?: string) {
    try {
      const data = await this.run(await this.resolveBinary(configuredPath), ['calendar', '+agenda', '--as', 'user',
        '--start', formatLarkIso(now), '--end', formatLarkIso(now + 1800_000), '--json'], false, 5000)
      return lookupRows(data, ['events', 'items'])
    } catch { return [] }
  }

  async sendMessage(req: SendRequest, configuredPath?: string, options?: ProfileOptions) {
    const reply = replyTarget(req)
    const args = reply ? ['+messages-reply', '--as', 'user', '--message-id', reply] :
      ['+messages-send', '--as', 'user', req.target_type === 'user_id' ? '--user-id' : '--chat-id', req.target_id]
    // JSON 对象以 { 开头，避免 lark-cli 将正文的 @file 或 - 解释为文件或标准输入。
    try {
      const result = await this.run(await this.resolveBinary(configuredPath), [...profileArgs(options), 'im', ...args, '--msg-type', 'text',
        '--content', JSON.stringify({ text: redactFrontierTokens(req.content) }), '--idempotency-key', req.idempotency_key.slice(0, 50), '--json'])
      return { sent_message_id: str(result.message_id ?? result.message?.message_id) || null }
    } catch { throw new Error('lark-cli 发送失败') }
  }
}
