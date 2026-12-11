import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promises as dns } from 'node:dns'
import { assertSafeResolvedAddresses, ByokChatClient, createDefaultProviderConfig, DEFAULT_PROVIDER_PROFILES, ProviderConfigStore, validateProviderBaseUrl } from './client.ts'

const messages = [{ role: 'user' as const, content: '回答 JSON' }]
const key = 'opaque-test-credential-987654321'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? process.env.TEMP ?? '/tmp', 'corvus-provider-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const configStore = new ProviderConfigStore(dir)
  const config = configStore.loadConfig()
  return { dir, config, configStore }
}

function reply(content: string, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  return Response.json({ choices: [{ message: { content } }], usage })
}

test('四个预设互相独立，配置按白名单保存，Keyring 键由服务端生成', t => {
  const { dir, config, configStore } = setup(t)
  assert.deepEqual(config.profiles, DEFAULT_PROVIDER_PROFILES)
  assert.deepEqual(config.profiles.map(p => [p.id, p.name, p.base_url, p.model]), [
    ['deepseek', 'DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-chat'],
    ['openrouter', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini'],
    ['ollama', '本地 Ollama', 'http://127.0.0.1:11434/v1', 'qwen2.5:14b'],
    ['custom', '自定义 OpenAI 兼容', '', '']
  ])
  assert.equal(config.mode, 'automation')
  assert.equal(config.primary_profile_id, 'deepseek')
  assert.equal(config.fallback_profile_id, null)
  assert.equal(config.daily_token_limit, 200000)
  assert.deepEqual(config.automation, { agent: 'codex', schedule: '0 3 * * *', timezone: 'Asia/Shanghai', enabled: false, automation_id: null })
  Object.assign(config, { api_key: key })
  Object.assign(config.profiles[0], { has_api_key: true, api_key: key, secret_key: key, api_key_required: false, id: 'work/one' })
  Object.assign(config.automation, { password: key })
  config.primary_profile_id = 'work/one'
  configStore.saveConfig(config)
  const path = join(dir, 'providers.json')
  const raw = readFileSync(path, 'utf8')
  assert.ok(!raw.includes(key))
  assert.doesNotMatch(raw, /"has_api_key"|"api_key"|"password"/)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const saved = new ProviderConfigStore(dir).loadConfig()
  assert.equal(saved.profiles[0].secret_key, 'corvus.provider.work_one.apiKey')
  assert.equal(saved.profiles[0].api_key_required, true)
  assert.equal(saved.profiles[2].secret_key, 'corvus.provider.ollama.apiKey')
  assert.equal(createDefaultProviderConfig().profiles[0].id, 'deepseek')
  saved.profiles[0].base_url = 'https://user:' + key + '@api.deepseek.com'
  assert.throws(() => configStore.saveConfig(saved), /Unsafe provider/)
  assert.equal(readFileSync(path, 'utf8'), raw)
})

test('出站 URL 限制协议、凭证、元数据地址与本地链路', () => {
  for (const url of ['file:///etc/passwd', 'invalid', 'http://example.com', 'http://169.254.169.254',
    'https://169.254.1.7', 'https://[fe80::1]', 'https://0.0.0.0', 'https://metadata.google.internal.',
    'https://[::ffff:169.254.169.254]', 'https://user:pass@api.deepseek.com', 'http://127.0.0.2',
    'http://127.1', 'http://localhost.example.com']) assert.throws(() => validateProviderBaseUrl(url), url)
  for (const url of ['https://api.deepseek.com/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:11434/v1',
    'http://[::1]:11434/v1']) assert.equal(validateProviderBaseUrl(url).href, url)
})

for (const failure of ['HTTP 500', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'timeout', 'invalid JSON', 'missing key']) {
  test('主模型失败后切换到无密钥的 Ollama：' + failure, async t => {
    const { configStore, config } = setup(t)
    config.fallback_profile_id = 'ollama'
    configStore.saveConfig(config)
    const calls: string[] = []
    const client = new ByokChatClient({
      configStore, timeoutMs: 10, readSecret: async name => failure === 'missing key' || name === 'corvus.provider.ollama.apiKey' ? null : key,
      fetchFn: async (url, init) => {
        calls.push(String(url))
        assert.equal(init?.redirect, 'error')
        assert.equal(init?.method, 'POST')
        const headers = new Headers(init.headers)
        assert.equal(headers.get('Content-Type'), 'application/json')
        const body = JSON.parse(String(init.body))
        assert.deepEqual(body.response_format, { type: 'json_object' })
        assert.deepEqual(body.messages, messages)
        assert.equal(body.max_tokens, 64)
        assert.equal(body.temperature, 0.2)
        if (body.model === 'deepseek-chat') {
          assert.equal(headers.get('Authorization'), 'Bearer ' + key)
          if (failure === 'HTTP 500') return new Response(key, { status: 500 })
          if (failure === 'invalid JSON') return reply('invalid')
          if (failure === 'timeout') return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error(key))))
          throw new TypeError('fetch failed', { cause: Object.assign(new Error(key), { code: failure }) })
        }
        assert.equal(headers.has('Authorization'), false)
        return reply('```json\n{"ok":true}\n```', { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 })
      }
    })
    assert.deepEqual(await client.completeJson(messages, { maxTokens: 64, temperature: 0.2 }), {
      data: { ok: true }, provider_id: 'ollama', model: 'qwen2.5:14b', usage: { input: 5, output: 3, total: 8 }
    })
    const urls = ['https://api.deepseek.com/v1/chat/completions', 'http://127.0.0.1:11434/v1/chat/completions']
    assert.deepEqual(calls, failure === 'missing key' ? urls.slice(1) : urls)
    assert.equal(configStore.getTodayUsage().requests, ['ECONNREFUSED','ENOTFOUND','EAI_AGAIN','missing key'].includes(failure) ? 1 : 2)
  })
}

test('预算达到上限后停止请求，UTC 跨天重置并保留前一日用量', async t => {
  const { configStore, config, dir } = setup(t)
  let now = new Date('2026-12-03T23:59:59Z')
  let calls = 0
  let reads = 0
  config.daily_token_limit = 8
  config.fallback_profile_id = 'deepseek'
  configStore.saveConfig(config)
  const client = new ByokChatClient({ configStore, now: () => now, readSecret: async () => { reads++; return key },
    fetchFn: async () => { calls++; return reply('{}', { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 }) } })
  await client.completeJson([], { maxTokens: 7 })
  await assert.rejects(client.completeJson([], { maxTokens: 7 }), /budget/i)
  assert.equal(calls, 1)
  assert.equal(reads, 1)
  assert.deepEqual(new ProviderConfigStore(dir).getTodayUsage(now), { date: '2026-12-03', requests: 1, input_tokens: 3, output_tokens: 5, total_tokens: 8 })
  now = new Date('2026-12-04T00:00:00Z')
  assert.equal(configStore.getTodayUsage(now).total_tokens, 0)
  await client.completeJson([], { maxTokens: 7 })
  assert.equal(calls, 2)
  const usage = join(dir, 'dreaming', 'usage.json')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(usage, 'utf8'))), ['2026-12-03', '2026-12-04'])
  assert.equal(statSync(usage).mode & 0o777, 0o600)
})

test('无用量的错误回答也估算入账，回退前重查预算，主备相同时只尝试一次', async t => {
  const { config, configStore } = setup(t)
  let calls = 0
  const client = new ByokChatClient({ configStore, readSecret: async () => key, fetchFn: async () => {
    calls++
    return reply('invalid')
  } })
  config.daily_token_limit = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 2) + 3
  config.fallback_profile_id = 'ollama'
  configStore.saveConfig(config)
  await assert.rejects(client.completeJson(messages, { maxTokens: 3 }), /budget/i)
  assert.equal(calls, 1)
  assert.ok(configStore.getTodayUsage().total_tokens > 1)
  config.daily_token_limit = 0
  config.fallback_profile_id = config.primary_profile_id
  configStore.saveConfig(config)
  await assert.rejects(client.completeJson(messages, { maxTokens: 3 }), /Invalid completion JSON/)
  assert.equal(calls, 2)
})

test('连通性测试使用临时模型和密钥；失败诊断剥离上游正文和异常', async t => {
  const { configStore } = setup(t)
  let calls = 0
  const client = new ByokChatClient({ configStore, readSecret: async () => key, fetchFn: async (_, init) => {
    const body = JSON.parse(String(init?.body))
    calls++
    if (calls === 1) {
      assert.equal(body.model, 'trial-model')
      assert.equal(body.max_tokens, 32)
      assert.match(body.messages[0].content, /JSON/)
      assert.deepEqual(body.response_format, { type: 'json_object' })
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer temp-' + key)
      return reply('{"ok":true}')
    }
    if (calls === 2) return new Response(key, { status: 429 })
    throw new Error('upstream: ' + key)
  } })
  const ok = await client.testProfile('deepseek', 'temp-' + key, { model: 'trial-model' })
  assert.ok(ok.ok && ok.latency_ms >= 0)
  assert.equal(ok.model, 'trial-model')
  assert.equal(ok.profile_id, 'deepseek')
  const failed = await client.testProfile('deepseek', '')
  assert.equal(failed.ok, false)
  assert.match(failed.error!, /429/)
  assert.ok(!failed.error!.includes(key))
  await assert.rejects(client.completeJson(messages), (e: Error) => /network/.test(e.message) && !e.message.includes(key))
})

test('同一 UTC 日并发请求先预留 8 tokens，跨日独立预留，按请求所属日结算', async t => {
  const { configStore, config } = setup(t)
  config.daily_token_limit = 8
  configStore.saveConfig(config)
  const yesterday = new Date('2026-12-03T23:59:59Z')
  const tomorrow = new Date('2026-12-04T00:00:00Z')
  let now = yesterday
  const pending: Array<(r: Response) => void> = []
  const client = new ByokChatClient({ configStore, now: () => now, readSecret: async () => key,
    fetchFn: async () => new Promise<Response>(resolve => pending.push(resolve)) })
  const send = () => client.completeJson([], { maxTokens: 7 })
  const first = send()
  await assert.rejects(send(), /Daily token budget exhausted/)
  assert.equal(pending.length, 1)
  now = tomorrow
  const second = send()
  await assert.rejects(send(), /Daily token budget exhausted/)
  assert.equal(pending.length, 2)
  for (const resolve of pending) resolve(reply('{}', { prompt_tokens: 3, completion_tokens: 5, total_tokens: 0 }))
  for (const r of await Promise.all([first, second])) assert.equal(r.usage.total, 8)
  for (const d of [yesterday, tomorrow]) assert.equal(configStore.getTodayUsage(d).total_tokens, 8)
})

test('旧版付费用量迁移到 dreaming，重建索引后保留；200 响应解析或回读失败仍计费', async t => {
  const { dir } = setup(t)
  const date = new Date().toISOString().slice(0, 10)
  mkdirSync(join(dir, '.index'))
  writeFileSync(join(dir, '.index', 'provider-usage.json'), JSON.stringify({ [date]: {
    date, input_tokens: 3, output_tokens: 2, total_tokens: 5, requests: 1
  } }), { mode: 0o600 })
  const configStore = new ProviderConfigStore(dir)
  rmSync(join(dir, '.index'), { recursive: true })
  let calls = 0
  const client = new ByokChatClient({ configStore, readSecret: async () => key, fetchFn: async (_, init) => {
    assert.equal(JSON.parse(String(init?.body)).max_tokens, 2048)
    if (++calls === 1) return new Response('{"choices":')
    return new Response(new ReadableStream({ pull(controller) { controller.error(new Error(key)) } }))
  } })
  for (let i = 0; i < 2; i++) await assert.rejects(client.completeJson(messages), /Invalid provider response JSON/)
  const promptEstimate = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 2)
  const day = JSON.parse(readFileSync(join(dir, 'dreaming', 'usage.json'), 'utf8'))[date]
  assert.deepEqual(day, {
    date,
    input_tokens: 3 + 2 * promptEstimate,
    output_tokens: 2 + 2 * 2048,
    total_tokens: 5 + 2 * (promptEstimate + 2048),
    requests: 3
  })
  assert.deepEqual(new ProviderConfigStore(dir).getTodayUsage(), day)
})

test('读取流式响应超过 2 MiB 后立即取消，恰好 2 MiB 仍可解析', async t => {
  const { configStore } = setup(t)
  let cancelled = false
  let calls = 0
  const client = new ByokChatClient({ configStore, readSecret: async () => key, fetchFn: async () => {
    if (++calls === 1) return new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(1024 * 1024)) }, cancel() { cancelled = true }
    }))
    return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }).padEnd(2 * 1024 * 1024))
  } })
  await assert.rejects(client.completeJson(messages), /Provider response too large/)
  assert.equal(cancelled, true)
  assert.deepEqual((await client.completeJson(messages)).data, {})
  assert.equal(configStore.getTodayUsage().requests, 2)
})

test('连通性草稿按 origin 和清除标记隔离已保存的密钥，Ollama 支持可选凭证', async t => {
  const { configStore } = setup(t)
  const reads: string[] = []
  const sent: Array<[string, string | null]> = []
  const client = new ByokChatClient({ configStore, readSecret: async name => { reads.push(name); return key },
    fetchFn: async (url, init) => {
      sent.push([String(url), new Headers(init?.headers).get('Authorization')])
      return reply('{"ok":true}')
    } })
  const base_url = 'https://other.example/v1'
  assert.equal((await client.testProfile('deepseek', null, { base_url })).ok, false)
  assert.equal((await client.testProfile('deepseek', null, { clear_api_key: true })).ok, false)
  assert.equal(configStore.getTodayUsage().requests, 0)
  assert.equal(reads.length, 0)
  assert.equal(sent.length, 0)
  assert.equal((await client.testProfile('deepseek', 'fresh', { base_url })).ok, true)
  assert.equal((await client.testProfile('ollama', null, { base_url })).ok, true)
  assert.equal((await client.testProfile('ollama', null, { clear_api_key: true })).ok, true)
  assert.equal(reads.length, 0)
  assert.equal((await client.testProfile('ollama')).ok, true)
  assert.equal((await client.testProfile('deepseek', null, { base_url: 'https://api.deepseek.com:443/v2' })).ok, false)
  assert.deepEqual(reads, ['corvus.provider.ollama.apiKey'])
  assert.deepEqual(sent.map(([, auth]) => auth), ['Bearer fresh', null, null, 'Bearer ' + key])
  assert.equal(sent.at(-1)![0], 'http://127.0.0.1:11434/v1/chat/completions')
})

test('DNS 的所有 A / AAAA 结果均须通过地址校验', () => {
  for (const address of ['169.254.169.254', '0.0.0.0', 'fe80::1', 'febf::ff', 'fe80::1%lo0',
    '::', '0:0:0:0:0:0:0:0', '::ffff:169.254.1.1', '::ffff:0.0.0.0']) {
    assert.throws(() => assertSafeResolvedAddresses([{ address: '8.8.8.8' }, { address }]), /Unsafe provider address/)
  }
  assert.throws(() => assertSafeResolvedAddresses([]))
  assert.doesNotThrow(() => assertSafeResolvedAddresses([{ address: '1.1.1.1', family: 4 }, { address: '2606:4700::1111', family: 6 }]))
})

test('默认 fetch 通道在发送前检查全部 DNS 结果，拒绝时释放预留额度', async t => {
  const { configStore, config } = setup(t)
  config.daily_token_limit = 8
  configStore.saveConfig(config)
  let safe = false
  const checks: string[] = []
  t.mock.method(dns, 'lookup', async (hostname: string, options: object) => {
    checks.push(hostname)
    assert.deepEqual(options, { all: true })
    return [{ address: '192.0.2.1', family: 4 }, { address: safe ? '2001:db8::1' : 'fe80::1', family: 6 }]
  })
  const outbound = t.mock.method(globalThis, 'fetch', async () => reply('{}', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }))
  const client = new ByokChatClient({ configStore, readSecret: async () => key })
  await assert.rejects(client.completeJson([], { maxTokens: 7 }), /Unsafe provider address/)
  assert.equal(outbound.mock.callCount(), 0)
  assert.equal(configStore.getTodayUsage().requests, 0)
  safe = true
  assert.deepEqual((await client.completeJson([], { maxTokens: 7 })).data, {})
  assert.deepEqual(checks, ['api.deepseek.com', 'api.deepseek.com'])
  assert.equal(outbound.mock.callCount(), 1)
})

test('在 Keyring 返回前取消可立即结束并释放全部预算', async t => {
  const { config, configStore } = setup(t)
  config.daily_token_limit = 8
  configStore.saveConfig(config)
  const controller = new AbortController()
  const client = new ByokChatClient({ configStore, readSecret: () => new Promise(() => {}),
    fetchFn: async () => { throw new Error('不应发起请求') } })
  const task = client.completeJson([], { maxTokens: 7, signal: controller.signal })
  controller.abort()
  await assert.rejects(task, /cancelled/)
  assert.equal(configStore.getTodayUsage().requests, 0)
  configStore.reserveBudget(config, 8)()
})

test('400 明确不支持 JSON 模式才共享预留和超时重试，探针同样剥离完整 think 块', async t => {
  const { configStore } = setup(t)
  const bodies: Record<string, unknown>[] = []
  const signals: (AbortSignal | null | undefined)[] = []
  let status = 400
  let diagnostic = 'response_format json_object is not supported for this model'
  const client = new ByokChatClient({ configStore, readSecret: async () => key, fetchFn: async (_, init) => {
    const payload = JSON.parse(String(init!.body))
    bodies.push(payload)
    signals.push(init!.signal)
    if (payload.response_format) return new Response(diagnostic, { status })
    return reply('<think>内部分析</think>\n```json\n{"ok":true}\n```')
  } })
  assert.deepEqual((await client.completeJson(messages)).data, { ok: true })
  assert.equal(signals[0], signals[1])
  const { response_format, ...original } = bodies[0]
  assert.deepEqual(bodies[1], original)
  assert.equal((await client.testProfile('deepseek')).ok, true)
  assert.equal(bodies.length, 4)
  assert.equal(configStore.getTodayUsage().requests, 2)
  diagnostic = 'invalid model'
  for (status of [400,401,403,404,429,502,503]) {
    const before = configStore.getTodayUsage()
    await assert.rejects(client.completeJson(messages), new RegExp(String(status)))
    const after = configStore.getTodayUsage()
    assert.equal(after.requests - before.requests, status >= 500 ? 1 : 0)
    assert.equal(after.total_tokens > before.total_tokens, status >= 500)
  }
  status = 400
  diagnostic = JSON.stringify({ error: { message: 'unsupported model', param: 'response_format' } })
  await assert.rejects(client.completeJson(messages), /400/)
  assert.equal(bodies.length, 12)
  assert.equal(configStore.getTodayUsage().requests, 4)
})
