#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Agent, request } from 'node:http'
import { parseArgs } from 'node:util'

async function main() {
  const options = Object.fromEntries(['days','used-tokens','context-window','data-dir','port','kind','status','project','grade','limit','offset','attempt','feedback','adopt','confirm','text','agent']
    .map(k => [k, { type: 'string' }]))
  for (const k of ['json','accept','reject']) options[k] = { type: 'boolean' }
  const { values: v, positionals: [cmd, sub, target, ...rest] } = parseArgs({ options, allowPositionals: true })
  const dir = v['data-dir'] ?? join(homedir(), '.corvus')
  let port = v.port
  if (!port) {
    try { port = readFileSync(join(dir, 'mcp-port'), 'utf8').trim() }
    catch (e) { if (e.code !== 'ENOENT') throw e; port = '43917' }
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('端口无效')
  let path, body
  if (cmd === 'metrics' && !sub) {
    if (!['7','30'].includes(v.days ?? '7')) throw new Error('--days 必须为 7 或 30')
    path = 'metrics?days=' + (v.days ?? '7')
  } else if (cmd === 'runs' && !sub) path = 'runs'
  else if (['run','frontier'].includes(cmd) && sub && !target)
    path = cmd + '?' + new URLSearchParams({ [cmd === 'run' ? 'id' : 'triage_id']: sub })
  else if (cmd === 'rollover' && !target) {
    const query = new URLSearchParams()
    if (sub ?? v.project) query.set('project_slug', sub ?? v.project)
    if (v['used-tokens'] !== undefined) query.set('used_tokens', v['used-tokens'])
    if (v['context-window'] !== undefined) query.set('context_window', v['context-window'])
    path = 'rollover?' + query
  } else if (cmd === 'delegate' && ['cancel','apply'].includes(sub) && target) {
    path = 'delegate/' + sub
    body = { id: target, text: v.text }
  } else if (['guardrails','digest','tasks','candidates','feed'].includes(cmd) && !sub) {
    const query = new URLSearchParams()
    for (const [key,value] of Object.entries({ task_kind: v.kind, status: v.status, project_slug: v.project, grade: v.grade, limit: v.limit, offset: v.offset }))
      if (value !== undefined) query.set(key, value)
    path = cmd + '?' + query
  } else if (cmd === 'challenge' && sub && target) {
    path = 'challenge'
    if (v.accept && v.reject) throw new Error('请选择一种验收决定')
    body = { action: sub, target_id: target, agent: v.agent, project_slug: v.project, text: v.text,
      decision: v.reject ? 'reject' : v.accept ? 'accept' : undefined, feedback: v.feedback, adopt_candidate_ids: v.adopt?.split(',') }
  } else if (cmd === 'review' && sub && !target && v.attempt && !!v.accept !== !!v.reject) {
    path = 'tasks/review'
    body = { task_id: sub, expected_attempt_id: v.attempt, decision: v.accept ? 'accept' : 'reject', feedback: v.feedback,
      adopt_candidate_ids: v.adopt?.split(',') }
  } else if (cmd === 'candidate' && ['accept','dismiss'].includes(sub) && target) {
    path = 'candidates/' + sub
    body = { id: target, project_slug: v.project, text: v.text }
  } else if (cmd === 'dispatch' && sub && !target) {
    path = 'tasks/dispatch'
    body = { id: sub, project_slug: v.project, agent: v.agent }
  } else if (cmd === 'feed' && sub === 'promote' && target) {
    path = 'feed/promote'
    body = { id: target }
  } else throw new Error('用法：corvus runs | run <id> | frontier <triage_id> | metrics [--days 7|30] | digest | tasks | candidates | feed | challenge | review | candidate | dispatch | guardrails | rollover [project] | delegate')
  if (rest.length) throw new Error('多余的位置参数')
  if (body && cmd !== 'challenge') {
    if (!/^\d{6}$/.test(v.confirm ?? '')) throw new Error('请提供 --confirm 和六位确认码')
    body.confirm_code = v.confirm
  }
  const token = readFileSync(join(dir, '.cli-token'), 'utf8')
  const expected = readFileSync(join(dir, 'mcp-instance'), 'utf8')
  if (!/^[0-9a-f-]{36}$/.test(expected)) throw new Error('无效的 Worker 实例标记')
  // 两个请求必须复用同一连接，避免探活后端口易主或令牌轮换。
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const connect = agent.createConnection.bind(agent)
  let connected = false
  agent.createConnection = (...args) => {
    if (connected) throw new Error('Worker 连接已变更，请重试')
    connected = true
    return connect(...args)
  }
  const json = (path, options, data) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, agent, ...options }, res => {
      let size = 0
      const chunks = []
      res.on('error', reject)
      res.on('data', chunk => {
        size += chunk.length
        if (size > 1024 * 1024) res.destroy(new Error('响应过大'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks))
          if (res.statusCode !== 200) throw new Error(value.error ?? 'HTTP ' + res.statusCode)
          resolve(value)
        } catch (error) { reject(error) }
      })
    })
    req.setTimeout(15000, () => req.destroy(new Error('Worker 请求超时')))
    req.on('error', reject)
    req.end(data)
  })
  try {
    const health = await json('/health', { method: 'GET' })
    if (health.server !== 'corvus-memory' || health.instance_id !== expected)
      throw new Error('Worker 实例不匹配，请检查端口')
    const result = await json('/cli/' + path, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, body && JSON.stringify(body))
    const output = JSON.stringify(result, cmd === 'metrics' && !v.json ? (_, v) => v === null ? '—' : v : null, cmd === 'rollover' || v.json ? undefined : 2) + '\n'
    if (cmd === 'rollover' && Buffer.byteLength(output) > 64 * 1024) throw new Error('交接包超过 64 KiB')
    process.stdout.write(output)
  } finally { agent.destroy() }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
