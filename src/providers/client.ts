import { randomUUID } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ByokProviderProfile, DailyTokenUsage, ModelProviderConfig, ProviderTestResult } from '../types.ts'

export const DEFAULT_PROVIDER_PROFILES: ByokProviderProfile[] = [
  { id: 'deepseek', name: 'DeepSeek', preset: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', secret_key: 'corvus.provider.deepseek.apiKey', api_key_required: true },
  { id: 'openrouter', name: 'OpenRouter', preset: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini', secret_key: 'corvus.provider.openrouter.apiKey', api_key_required: true },
  { id: 'ollama', name: '本地 Ollama', preset: 'ollama', base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', secret_key: 'corvus.provider.ollama.apiKey', api_key_required: false },
  { id: 'custom', name: '自定义 OpenAI 兼容', preset: 'custom', base_url: '', model: '', secret_key: 'corvus.provider.custom.apiKey', api_key_required: true }
]

export function createDefaultProviderConfig(): ModelProviderConfig {
  return {
    mode: 'automation', primary_profile_id: 'deepseek', fallback_profile_id: null, daily_token_limit: 200000,
    byok_schedule: { enabled: false, interval_hours: 6 },
    profiles: structuredClone(DEFAULT_PROVIDER_PROFILES),
    automation: { agent: 'codex', schedule: '0 3 * * *', timezone: 'Asia/Shanghai', enabled: false, automation_id: null }
  }
}

// 这些错误仅含本地生成的诊断，调用方可以安全地展示或持久化。
export class ProviderError extends Error {}

export function assertSafeResolvedAddresses(addresses: readonly (string | { address: string; family?: number })[]) {
  if (!addresses.length) throw new ProviderError('Provider DNS returned no addresses')
  for (const entry of addresses) {
    const ip = (typeof entry === 'string' ? entry : entry.address).split('%')[0]
    const family = isIP(ip)
    if (!family) throw new ProviderError('Invalid provider address')
    const host = family === 6 ? new URL('http://[' + ip + ']').hostname.slice(1, -1) : ip
    if (host === '::' || host === '0.0.0.0' || host.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(host) ||
        host === '::ffff:0:0' || host.startsWith('::ffff:a9fe:')) throw new ProviderError('Unsafe provider address')
  }
}

export function validateProviderBaseUrl(rawUrl: string): URL {
  let url: URL
  try { url = new URL(rawUrl) } catch { throw new ProviderError('Invalid provider base URL') }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (url.username || url.password || url.search || url.hash || host === 'metadata.google.internal') {
    throw new ProviderError('Unsafe provider base URL')
  }
  if (isIP(host)) assertSafeResolvedAddresses([host])
  // HTTP 只接受明确写出的回环地址，避免 URL 将 127.1 等别名自动折叠为允许的主机。
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/?#]|$)/i.test(rawUrl) &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new ProviderError('Provider URL requires HTTPS or an HTTP loopback host')
  }
  return url
}

export function writePrivateJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export function readPrivateJson<T>(path: string, initial: T): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return initial
    throw err
  }
}

function cleanProfile(profile: ByokProviderProfile): ByokProviderProfile {
  const { id, name, preset, base_url, model, max_tokens, temperature } = profile
  if (![id, name, base_url, model].every(v => typeof v === 'string') || !id ||
      !DEFAULT_PROVIDER_PROFILES.some(p => p.preset === preset)) throw new ProviderError('Invalid provider profile')
  const base = 'corvus.provider.' + id.replace(/[^a-zA-Z0-9_-]/g, '_') + '.apiKey'
  const suffix = profile.secret_key?.slice(base.length + 1)
  const versioned = profile.secret_key?.startsWith(base + '.') && suffix && /^[a-f0-9]{32}$/.test(suffix)
  const api_key_required = preset !== 'ollama' || profile.api_key_required === true
  return {
    id, name, preset, base_url, model, api_key_required,
    secret_key: versioned ? profile.secret_key : base,
    ...(Number.isSafeInteger(max_tokens) && { max_tokens }),
    ...(Number.isFinite(temperature) && { temperature })
  }
}

function cleanConfig(config: ModelProviderConfig): ModelProviderConfig {
  const { mode, primary_profile_id, fallback_profile_id, daily_token_limit, automation } = config
  const { agent, schedule, timezone, enabled, automation_id } = automation
  if (!['byok', 'automation'].includes(mode) || !Number.isSafeInteger(daily_token_limit) || daily_token_limit < 0 ||
      ![primary_profile_id, fallback_profile_id, automation_id].every(id => id === null || typeof id === 'string') ||
      !['codex', 'claude', 'antigravity'].includes(agent) || typeof schedule !== 'string' ||
      typeof timezone !== 'string' || typeof enabled !== 'boolean') throw new ProviderError('Invalid provider configuration')
  const profiles = config.profiles.map(cleanProfile)
  const keys = profiles.flatMap(p => p.secret_key ? [p.secret_key] : [])
  if (new Set(profiles.map(p => p.id)).size !== profiles.length || new Set(keys).size !== keys.length) {
    throw new ProviderError('Duplicate provider or secret identifier')
  }
  const scheduleConfig = config.byok_schedule ?? { enabled: false, interval_hours: 6 }
  if (typeof scheduleConfig.enabled !== 'boolean' || !Number.isFinite(scheduleConfig.interval_hours) ||
      scheduleConfig.interval_hours <= 0 || scheduleConfig.interval_hours * 3600000 < 1) throw new ProviderError('Invalid BYOK schedule')
  const byok_schedule = { enabled: scheduleConfig.enabled, interval_hours: scheduleConfig.interval_hours }
  return { mode, byok_schedule, primary_profile_id, fallback_profile_id, daily_token_limit, profiles, automation: { agent, schedule, timezone, enabled, automation_id } }
}

type Tokens = { input: number; output: number; total?: number }
function isCount(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 }

export class ProviderConfigStore {
  private configPath: string
  private usagePath: string
  private static readonly reservedTokens = new Map<string, number>()

  constructor(dataDir: string) {
    this.configPath = join(dataDir, 'providers.json')
    this.usagePath = resolve(dataDir, 'dreaming', 'usage.json')
    const legacy = join(dataDir, '.index', 'provider-usage.json')
    if (!existsSync(this.usagePath) && existsSync(legacy)) {
      mkdirSync(dirname(this.usagePath), { recursive: true })
      renameSync(legacy, this.usagePath)
    }
  }

  prepareConfig(config: ModelProviderConfig) {
    const clean = cleanConfig(config)
    for (const profile of clean.profiles) if (profile.base_url) validateProviderBaseUrl(profile.base_url)
    return clean
  }

  loadConfig() { return cleanConfig(readPrivateJson(this.configPath, createDefaultProviderConfig())) }

  saveConfig(config: ModelProviderConfig) {
    const clean = this.prepareConfig(config)
    writePrivateJson(this.configPath, clean)
    return clean
  }

  private dailyUsage(now: Date) {
    const date = now.toISOString().slice(0, 10)
    const days = readPrivateJson<Record<string, DailyTokenUsage>>(this.usagePath, {})
    const today = days[date] ?? { date, input_tokens: 0, output_tokens: 0, total_tokens: 0, requests: 0 }
    if (today.date !== date || ![today.input_tokens, today.output_tokens, today.total_tokens, today.requests].every(isCount)) {
      throw new ProviderError('Invalid daily token usage')
    }
    return { days, today }
  }

  getTodayUsage(now = new Date()) { return this.dailyUsage(now).today }

  recordUsage(tokens: Tokens, now = new Date()) {
    const total = Math.max(tokens.total ?? 0, tokens.input + tokens.output)
    if (![tokens.input, tokens.output, total].every(isCount)) throw new ProviderError('Invalid token counts')
    const { days, today } = this.dailyUsage(now)
    today.input_tokens += tokens.input
    today.output_tokens += tokens.output
    today.total_tokens += total
    today.requests++
    days[today.date] = today
    writePrivateJson(this.usagePath, days)
    return today
  }

  reserveBudget(config: ModelProviderConfig, amount: number, now = new Date()) {
    const today = this.getTodayUsage(now)
    const key = this.usagePath + '\0' + today.date
    const reservations = ProviderConfigStore.reservedTokens
    const reserved = reservations.get(key) ?? 0
    if (!isCount(amount)) throw new ProviderError('Invalid token reservation')
    if (config.daily_token_limit > 0 && today.total_tokens + reserved + amount > config.daily_token_limit) {
      throw new ProviderError('Daily token budget exhausted')
    }
    reservations.set(key, reserved + amount)
    const dispatchDay = new Date(now)
    let settled = false
    return (usage?: Tokens) => {
      if (settled) return
      if (usage) this.recordUsage(usage, dispatchDay)
      settled = true
      const remaining = reservations.get(key)! - amount
      if (remaining) reservations.set(key, remaining)
      else reservations.delete(key)
    }
  }

  checkDailyBudget(config: ModelProviderConfig, now = new Date()) {
    const today = this.getTodayUsage(now)
    if (config.daily_token_limit > 0 && today.total_tokens >= config.daily_token_limit) throw new ProviderError('Daily token budget exhausted')
    return today
  }
}

type Message = { role: 'system' | 'user' | 'assistant'; content: string }
interface ClientOptions {
  configStore: ProviderConfigStore
  readSecret: (key: string) => Promise<string | null>
  fetchFn?: typeof fetch
  timeoutMs?: number
  now?: () => Date
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

// Keyring 与系统 DNS 查询本身不接受 AbortSignal，取消后不再等它们，更不会继续发送请求。
async function untilAbort<T>(work: Promise<T>, signal: AbortSignal) {
  let cancel!: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new ProviderError('Provider request cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
  try { return await Promise.race([work, stopped]) }
  finally { signal.removeEventListener('abort', cancel) }
}

async function readReply(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) {
    const body = await response.text()
    if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new ProviderError('Provider response too large')
    return body
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return Buffer.concat(chunks, size).toString('utf8')
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        cancel()
        throw new ProviderError('Provider response too large')
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function rejectsJsonMode(body: string) {
  let diagnostic = body
  try {
    const error = JSON.parse(body)?.error
    if (error && typeof error === 'object') {
      if (['unsupported_parameter','unsupported_value','unknown_parameter'].includes(error.code) &&
          ['response_format','response_format.type'].includes(error.param)) return true
      diagnostic = typeof error.message === 'string' ? error.message : ''
    }
  } catch { /* 部分兼容端点直接返回纯文本诊断。 */ }
  const message = diagnostic.toLowerCase().replace(/["'`]/g, '')
  return /(?:unsupported|unknown|unrecognized|unexpected) (?:field|parameter|argument|option|value)?[ :]*(?:response_format|json_object)\b/.test(message) ||
    /(?:does not support|not support(?:ed)?|不支持)\s*(?:the )?(?:parameter |format )?(?:response_format|json_object)\b/.test(message) ||
    /(?:response_format(?:\.type)?|json_object)\b(?:[ :=]+(?:of type |parameter |value |type )?json_object)?[ :]*(?:(?:parameter|format|type) )?(?:is |are )?(?:unsupported|not supported|不支持)/.test(message)
}

function parseCompletion<T>(content: string): T {
  const text = content.replace(/^\s*(?:<think>[\s\S]*?<\/think>\s*)+/, '')
  const fenced = /^\s*```(?:json)?\s*\n?([\s\S]*?)\s*```\s*$/i.exec(text)
  try { return JSON.parse(fenced?.[1] ?? text) }
  catch { throw new ProviderError('Invalid completion JSON') }
}

type CompletionOptions = { beforeSend?: () => Promise<void>; maxTokens?: number; temperature?: number; signal?: AbortSignal }

function connectionNeverOpened(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error ? error.code : undefined
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(String(code))) return true
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(connectionNeverOpened)
  return 'cause' in error && error.cause !== error && connectionNeverOpened(error.cause)
}

export class ByokChatClient {
  private readonly borrowers = new Map<Promise<void>, Set<string | null>>()

  private retainCredentials(profiles: ByokProviderProfile[]) {
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    this.borrowers.set(done, new Set(profiles.map(p => p.secret_key)))
    return () => { this.borrowers.delete(done); release() }
  }

  async whenCredentialUnused(key: string) {
    await Promise.all([...this.borrowers].filter(([, keys]) => keys.has(key)).map(([done]) => done))
  }

  private options: ClientOptions
  constructor(options: ClientOptions) { this.options = options }

  private async request(profile: ByokProviderProfile, messages: Message[], config: ModelProviderConfig,
      opts: CompletionOptions & { probeKey?: string | null; probe?: boolean; skipStoredKey?: boolean }) {
    const url = validateProviderBaseUrl(profile.base_url)
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions'
    if (!profile.model) throw new ProviderError('Missing provider model')
    const maxTokens = opts.maxTokens ?? profile.max_tokens ?? 2048
    if (!isCount(maxTokens) || maxTokens < 1) throw new ProviderError('Invalid max_tokens')
    // 用保守上界（UTF-8 字节 / 2）预留输入预算，避免高密度数字/标点突破日上限
    const promptEstimate = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 2))
    const body = { model: profile.model, messages, max_tokens: maxTokens,
      temperature: opts.temperature ?? profile.temperature }
    const timeout = new AbortController()
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal
    const reserveNow = this.options.now?.() ?? new Date()
    const settle = this.options.configStore.reserveBudget(config, promptEstimate + maxTokens, reserveNow)
    const timer = setTimeout(() => timeout.abort(), opts.probe ? 15000 : this.options.timeoutMs ?? 60000)
    let usage: Required<Tokens> | undefined
    try {
      signal.throwIfAborted()
      let key = opts.probeKey
      if (!key && !opts.skipStoredKey && profile.secret_key) {
        try { key = await untilAbort(this.options.readSecret(profile.secret_key), signal) }
        catch { throw new ProviderError('Could not read provider key') }
      }
      if (!key && profile.api_key_required) throw new ProviderError('Missing provider API key')
      if (!this.options.fetchFn && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
        let addresses
        try { addresses = await untilAbort(dns.lookup(url.hostname.replace(/^\[|\]$/g, ''), { all: true }), signal) }
        catch { throw new ProviderError('Provider DNS lookup failed') }
        assertSafeResolvedAddresses(addresses)
      }
      signal.throwIfAborted()
      // 发起请求后先按最坏估算（输入 + maxTokens）保守记账，防止截断响应或异常退出漏计费
      usage = { input: promptEstimate, output: maxTokens, total: promptEstimate + maxTokens }
      const send = async (jsonMode: boolean) => {
        if (opts.beforeSend) {
          try { await untilAbort(opts.beforeSend(), signal) }
          catch (error) { usage = undefined; throw error }
        }
        signal.throwIfAborted()
        try {
          return await (this.options.fetchFn ?? fetch)(url.toString(), { method: 'POST', redirect: 'error', signal,
            headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
            body: JSON.stringify({ ...body, ...(jsonMode && { response_format: { type: 'json_object' } }) }) })
        } catch (error) {
          if (connectionNeverOpened(error)) usage = undefined
          throw new ProviderError('Provider network request failed')
        }
      }
      let response = await send(true)
      if (response.status === 400) {
        usage = undefined
        const diagnostic = await readReply(response, signal).catch(() => '')
        if (rejectsJsonMode(diagnostic)) {
          signal.throwIfAborted()
          usage = { input: promptEstimate, output: maxTokens, total: promptEstimate + maxTokens }
          response = await send(false)
        }
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        if ([400, 401, 403, 404, 429].includes(response.status)) usage = undefined
        throw new ProviderError('Provider HTTP ' + response.status)
      }
      let reply
      try { reply = JSON.parse(await readReply(response, signal)) }
      catch (err) {
        if (err instanceof ProviderError) throw err
        throw new ProviderError('Invalid provider response JSON')
      }
      const content = reply?.choices?.[0]?.message?.content
      const input = isCount(reply?.usage?.prompt_tokens) ? reply.usage.prompt_tokens : promptEstimate
      const output = isCount(reply?.usage?.completion_tokens) ? reply.usage.completion_tokens : Math.ceil(Buffer.byteLength(typeof content === 'string' ? content : '') / 2)
      const total = Math.max(isCount(reply?.usage?.total_tokens) ? reply.usage.total_tokens : 0, input + output)
      usage = { input, output, total }
      if (typeof content !== 'string') throw new ProviderError('Missing chat completion content')
      return { content, usage }
    } catch (err) {
      if (opts.signal?.aborted) throw new ProviderError('Provider request cancelled')
      if (timeout.signal.aborted) throw new ProviderError('Provider request timed out')
      throw err
    } finally {
      clearTimeout(timer)
      settle(usage)
    }
  }

  async completeJson<T>(messages: Message[], opts: CompletionOptions = {}) {
    let config: ModelProviderConfig
    try {
      config = this.options.configStore.loadConfig()
      this.options.configStore.checkDailyBudget(config, this.options.now?.())
    } catch (err) {
      if (err instanceof ProviderError) throw err
      throw new ProviderError('Provider usage or configuration unavailable')
    }
    const profiles = [...new Set([config.primary_profile_id, config.fallback_profile_id])]
      .flatMap(id => config.profiles.filter(p => p.id === id))
    const release = this.retainCredentials(profiles)
    try {
      let failure = 'No provider profile available'
      for (const profile of profiles) {
        try {
          const { content, usage } = await this.request(profile, messages, config, opts)
          const data = parseCompletion<T>(content)
          return { data, provider_id: profile.id, model: profile.model, usage }
        } catch (err) {
          if (!(err instanceof ProviderError)) throw new ProviderError('Provider usage or configuration unavailable')
          if (opts.signal?.aborted) throw new ProviderError('Provider request cancelled')
          failure = err.message
        }
      }
      throw new ProviderError(failure)
    } finally { release() }
  }

  async testProfile(profileId: string, overrideApiKey?: string | null, overrideProfile?: Partial<ByokProviderProfile> & { clear_api_key?: boolean }): Promise<ProviderTestResult> {
    const start = Date.now()
    let model = ''
    let release: (() => void) | undefined
    try {
      const config = this.options.configStore.loadConfig()
      const stored = config.profiles.find(p => p.id === profileId)
      if (!stored) throw new ProviderError('Unknown provider profile')
      release = this.retainCredentials([stored])
      const profile = { ...stored, base_url: overrideProfile?.base_url ?? stored.base_url, model: overrideProfile?.model ?? stored.model }
      const skipStoredKey = overrideProfile?.clear_api_key || profile.base_url !== stored.base_url
      model = profile.model
      const { content } = await this.request(profile, [{ role: 'user', content: 'Return the JSON object {"ok":true}' }],
        config, { maxTokens: 32, probe: true, probeKey: overrideApiKey, skipStoredKey })
      const data = parseCompletion<unknown>(content)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ProviderError('Invalid completion JSON object')
      return { ok: true, profile_id: profileId, model, latency_ms: Date.now() - start }
    } catch (err) {
      return { ok: false, profile_id: profileId, model, latency_ms: Date.now() - start,
        error: err instanceof ProviderError ? err.message : 'Provider test failed' }
    } finally { release?.() }
  }
}
