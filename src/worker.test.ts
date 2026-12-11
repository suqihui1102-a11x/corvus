// Corvus trusted-worker 端到端集成测试：Panel RPC + 采集器 + 存储 + 内嵌 HTTP MCP + 数据目录单写锁 + 优雅退出
import type { PanelRequestContext } from 'orca/worker'
import { beforeEach, test as nodeTest } from 'node:test'
import { request } from 'node:http'
import { duplexPair } from 'node:stream'
import type { Socket } from 'node:net'
import { CorvusMcpServer } from './mcp/server'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerMain from './worker'

// 真实端口由 server.test.ts 单独验收。仅在环境禁止监听时用进程内连接承载同一 HTTP 请求。
let localServer: CorvusMcpServer | undefined
beforeEach(t => {
  if (!('mock' in t)) return
  localServer = undefined
  const start = CorvusMcpServer.prototype.start
  t.mock.method(CorvusMcpServer.prototype, 'start', async function (this: CorvusMcpServer) {
    try { return await start.call(this) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM' || this['options'].port !== 0) throw error
      localServer = this
      this['listeningPort'] = 4242
      t.diagnostic('沙箱禁止监听临时 TCP 端口，本用例使用进程内 HTTP 连接')
      return { port: 4242, url: 'http://127.0.0.1:4242/mcp' }
    }
  })
})

async function fetchMcp(url: string, init: { method: string; headers: Record<string, string>; body?: string }) {
  const server = localServer
  // 两种传输都由 node:http 写入请求头，确保服务端收到测试指定的 Host。
  const createConnection = server ? () => {
    const [client, peer] = duplexPair()
    server['server'].emit('connection', peer)
    return client as Socket
  } : undefined
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, { method: init.method, headers: init.headers, createConnection }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.once('error', reject)
      res.once('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })))
    })
    req.once('error', reject)
    req.end(init.body)
  })
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function saveAndSetEnv(overrides: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('worker integrates store, collectors, panel RPCs, pagination, and embedded HTTP MCP end-to-end', async () => {
  const root = makeTempDir('corvus-worker-e2e-')
  const dataDir = path.join(root, 'corvus-data')
  const codexDir = path.join(root, 'codex-sessions')
  const codexArchivedDir = path.join(root, 'codex-archived')
  const agBrainDir = path.join(root, 'ag-brain')
  const repoDir = path.join(root, 'repo-alpha')

  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(codexArchivedDir, { recursive: true })
  fs.mkdirSync(path.join(agBrainDir, 'conv-orphan', '.system_generated', 'logs'), { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })

  // 写入一条 Codex 会话（含 AGENTS.md 注入块与真实问答）
  const codexFile = path.join(codexDir, 'rollout-e2e.jsonl')
  const nowIso = new Date().toISOString()
  const codexLines = [
    JSON.stringify({
      timestamp: nowIso,
      ordinal: 0,
      type: 'session_meta',
      payload: { session_id: 'sess-e2e-1', cwd: repoDir }
    }),
    JSON.stringify({
      timestamp: nowIso,
      ordinal: 1,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '# AGENTS.md instructions\n<INSTRUCTIONS>secret system prompt</INSTRUCTIONS>'
          }
        ]
      }
    }),
    JSON.stringify({
      timestamp: nowIso,
      ordinal: 2,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '已实测确认：retry_budget 必须通过独立配置字段传入，写在 query 里无效。' }]
      }
    })
  ]
  fs.writeFileSync(codexFile, codexLines.join('\n') + '\n', 'utf8')

  // 写入一条未归属项目的 Antigravity 对话
  const agFile = path.join(agBrainDir, 'conv-orphan', '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.writeFileSync(
    agFile,
    JSON.stringify({
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: nowIso,
      content: '这是一条未归属工作区的 Antigravity 对话记录'
    }) + '\n',
    'utf8'
  )

  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: dataDir,
    CORVUS_MCP_PORT: '0',
    CORVUS_AUTO_INDEX: '0',
    CORVUS_CODEX_SESSIONS_DIR: codexDir,
    CORVUS_CODEX_ARCHIVED_DIR: codexArchivedDir,
    CORVUS_ANTIGRAVITY_BRAIN_DIR: agBrainDir
  })

  try {
    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'proj-1', name: 'Alpha', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'main',
              project: 'Alpha',
              projectId: 'proj-1',
              path: repoDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'Alpha',
          terminals: []
        },
        'agent.listSessions': {
          sessions: [],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      // 1. 触发同步，索引 Codex + Antigravity
      const syncRes = await worker.request('corvus.index.sync')
      assert.equal(syncRes.status.mcp_running, true)
      assert.equal(syncRes.status.active_project, 'alpha')
      assert.equal(syncRes.status.total_raw_records, 2)
      assert.equal(syncRes.status.unassigned_sessions, 1)

      // 2. 通过 Panel RPC 搜索 L0，确认注入块被过滤、正文可命中
      const injectedHit = await worker.request('corvus.search', { query: 'secret system prompt', scope: 'l0' })
      assert.equal(injectedHit.hits.length, 0)

      const realHit = await worker.request('corvus.search', { query: 'retry_budget', scope: 'l0' })
      assert.equal(realHit.hits.length, 1)
      assert.equal(realHit.hits[0].ref, 'codex:sess-e2e-1#ord:2')

      // 3. 通过内嵌 HTTP MCP 端到端验证 memory_commit（防回声室 + QuoteVerify + source_ref 绑定项目）
      const mcpUrl = syncRes.status.mcp_url
      const commitResp = await fetchMcp(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'memory_commit',
            arguments: {
              kind: 'pitfall',
              text: '阶段一 retry_budget 只能走独立配置字段传入',
              source_ref: 'codex:sess-e2e-1#ord:2',
              quote: 'retry_budget 必须通过独立配置字段传入',
              authority: 'user_decided'
            }
          }
        })
      })
      assert.equal(commitResp.status, 200)
      const commitJson = (await commitResp.json()) as {
        result: { structuredContent: { item: { authority: string; id: string; project: string }; quote_verified: boolean } }
      }
      // 助手复述不构成可升格证据，仍按 source_ref 归属 alpha
      assert.equal(commitJson.result.structuredContent.quote_verified, false)
      assert.equal(commitJson.result.structuredContent.item.authority, 'agent_reported')
      assert.equal(commitJson.result.structuredContent.item.project, 'alpha')

      // 4. 在 Panel 中提升为 user_decided + 置顶，测试记忆分页，并手动归档未归属 Antigravity 会话
      const memId = commitJson.result.structuredContent.item.id
      const promoted = await worker.request('corvus.memories.promote', { id: memId })
      assert.equal(promoted.item.authority, 'user_decided')

      const pinned = await worker.request('corvus.memories.pin', { id: memId, pinned: true })
      assert.equal(pinned.item.pinned, true)

      await worker.request('corvus.memories.create', {
        project_slug: 'alpha',
        kind: 'decision',
        text: '测试分页第二条决策'
      })
      const page1 = await worker.request('corvus.memories.list', { project_slug: 'alpha', limit: 1, offset: 0 })
      assert.equal(page1.items.length, 1)
      assert.equal(page1.has_more, true)
      assert.equal(page1.total, 2)

      const unassigned = await worker.request('corvus.sessions.unassigned')
      assert.equal(unassigned.sessions.length, 1)
      const assigned = await worker.request('corvus.sessions.assign', {
        source_kind: 'antigravity',
        session_id: 'conv-orphan',
        project_slug: 'alpha'
      })
      assert.equal(assigned.updated_records, 1)

      const bootstrap = await worker.request('corvus.bootstrap')
      assert.equal(bootstrap.status.unassigned_sessions, 0)
      assert.equal(bootstrap.status.total_memories, 2)

      // 5. MCP 调用 memory_brief 省略 project_slug 自动按活跃工作区推断 alpha，正文位于 content[0].text 且不重复塞进 structuredContent
      const briefResp = await fetchMcp(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'memory_brief', arguments: {} }
        })
      })
      assert.equal(briefResp.status, 200)
      const briefJson = (await briefResp.json()) as {
        result: {
          content: Array<{ type: string; text: string }>
          structuredContent: { project_slug: string; inferred: boolean; byte_length: number; markdown?: string }
        }
      }
      assert.equal(briefJson.result.structuredContent.project_slug, 'alpha')
      assert.equal(briefJson.result.structuredContent.inferred, true)
      assert.equal(briefJson.result.structuredContent.markdown, undefined)
      assert.ok(briefJson.result.structuredContent.byte_length <= 2560)
      assert.ok(briefJson.result.content[0].text.includes('retry_budget'))

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
    // 确认 deactivate 已释放目录写锁
    assert.equal(fs.existsSync(path.join(dataDir, '.index', 'writer.lock')), false)
  } finally {
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('worker enforces exclusive dataDir lock against live PID and recovers stale lock', async () => {
  const root = makeTempDir('corvus-worker-lock-')
  const dataDir = path.join(root, 'data')
  const indexDir = path.join(dataDir, '.index')
  fs.mkdirSync(indexDir, { recursive: true })
  const lockPath = path.join(indexDir, 'writer.lock')

  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: dataDir,
    CORVUS_DISABLE_MCP: '1',
    CORVUS_AUTO_INDEX: '0'
  })

  try {
    // 1. 模拟另一个存活进程持有锁（使用当前进程 PID）
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other-live-holder' }), 'utf8')
    const lockedWorker = await mountWorker(workerMain, { host: mockHost() })
    try {
      const boot = await lockedWorker.request('corvus.bootstrap')
      assert.equal(boot.status.mcp_running, false)
      assert.ok(boot.status.mcp_error?.includes('占用'))
      await assert.rejects(
        () =>
          lockedWorker.request('corvus.memories.create', {
            project_slug: 'alpha',
            kind: 'decision',
            text: 'should fail when locked'
          }),
        /占用/
      )
    } finally {
      await lockedWorker.deactivate()
    }
    // 被拒绝的实例不能误删持有者的锁
    assert.equal(fs.existsSync(lockPath), true)

    // 2. 模拟已退出进程的陈旧锁，确认可自动接管并正常写入
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'dead-holder' }), 'utf8')
    const recoveredWorker = await mountWorker(workerMain, { host: mockHost() })
    try {
      const created = await recoveredWorker.request('corvus.memories.create', {
        project_slug: 'alpha',
        kind: 'decision',
        text: '陈旧锁恢复后的有效决策'
      })
      assert.equal(created.item.authority, 'user_decided')
    } finally {
      await recoveredWorker.deactivate()
    }
    assert.equal(fs.existsSync(lockPath), false)
  } finally {
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('round-2 regression guards: injection order, cross-block quote, tool-name redaction, status guard, summary recovery, and persisted slug stability', async () => {
  const { parseCodexLine } = await import('./shared/raw-line')
  const { CorvusStore } = await import('./core/store')
  const { ProjectResolver } = await import('./collectors/project-resolver')

  // 1. <INSTRUCTIONS> 内的示例 <USER_REQUEST> 不能抢先命中，真实问题必须保留
  const instrWithExample = parseCodexLine(
    JSON.stringify({
      type: 'response_item',
      ordinal: 1,
      timestamp: '2026-12-03T12:00:00Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<INSTRUCTIONS>Example: <USER_REQUEST>fake example</USER_REQUEST></INSTRUCTIONS>\n真实用户问题在这里'
          }
        ]
      }
    })
  )
  assert.ok(instrWithExample)
  assert.equal(instrWithExample.text, '真实用户问题在这里')
  assert.ok(!instrWithExample.text.includes('fake example'))

  // 2. 跨内容块文本不能拼接成同一 verifiable_segment 通过 QuoteVerify
  const twoBlocks = parseCodexLine(
    JSON.stringify({
      type: 'response_item',
      ordinal: 2,
      timestamp: '2026-12-03T12:00:01Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'first-block' },
          { type: 'input_text', text: 'second-block' }
        ]
      }
    })
  )
  assert.ok(twoBlocks)
  assert.deepEqual(twoBlocks.verifiable_segments, ['first-block', 'second-block'])

  // 3. 工具名中的凭据在展示和预览阶段即被脱敏
  const secretTool = parseCodexLine(
    JSON.stringify({
      type: 'response_item',
      ordinal: 3,
      timestamp: '2026-12-03T12:00:02Z',
      payload: {
        type: 'function_call',
        name: 'run:sk-proj-1234567890abcdef123456',
        arguments: '{}'
      }
    })
  )
  assert.ok(secretTool)
  assert.ok(!secretTool.text.includes('sk-proj-1234567890abcdef123456'))
  assert.ok(!secretTool.preview.includes('sk-proj-1234567890abcdef123456'))

  // 4. setMemoryStatus 禁止直接写入无后继的 superseded；且 summary.md 区分中断写入与人工修改
  const root = makeTempDir('corvus-r2-guards-')
  try {
    const store = new CorvusStore(root)
    const created = store.createMemoryFromPanel({
      project_slug: 'alpha',
      kind: 'decision',
      text: '必须有替代条目才能标记 superseded',
      reason: '保障双时序可追溯'
    })
    assert.throws(() => store.setMemoryStatus(created.item.id, 'superseded', 'panel'), /supersedes_id/)

    // L1 getContext 保留 reason 等细节字段在 wrapped_text 中
    const l1Ctx = store.getContext(`kb:alpha#${created.item.id}`)
    assert.equal(l1Ctx.layer, 'l1')
    assert.ok(l1Ctx.wrapped_text.includes('保障双时序可追溯'))

    // 显式写入摘要 v1，再模拟写 v2 后进程在覆盖 summary.md 前崩溃（磁盘仍是 v1）
    store.setProjectSummary('alpha', 'summary v1')
    const summaryPath = path.join(root, 'kb', 'projects', 'alpha', 'summary.md')
    store.setProjectSummary('alpha', 'summary v2')
    // 人工把磁盘回滚为 v1（模拟 v2 刷账本后、覆盖磁盘前崩溃）
    fs.writeFileSync(summaryPath, 'summary v1', 'utf8')
    // 模拟数据库记录的是上次物化 v1 的哈希
    store.close()
    const { DatabaseSync } = await import('node:sqlite')
    const crypto = await import('node:crypto')
    const rawDb = new DatabaseSync(path.join(root, '.index', 'fts.db'))
    rawDb
      .prepare('INSERT OR REPLACE INTO meta_kv VALUES (?,?)')
      .run('summary_hash:alpha', crypto.createHash('sha256').update('summary v1').digest('hex'))
    rawDb.close()

    const reloaded = new CorvusStore(root)
    assert.equal(reloaded.getProjectSummary('alpha'), 'summary v2')
    assert.equal(fs.readFileSync(summaryPath, 'utf8'), 'summary v2')

    // 若用户随后人工编辑 summary.md，则磁盘修改必须保留
    fs.writeFileSync(summaryPath, 'manual user edit', 'utf8')
    reloaded.close()
    const reloadedAfterManual = new CorvusStore(root)
    assert.equal(reloadedAfterManual.getProjectSummary('alpha'), 'manual user edit')

    // 5. 同名项目经磁盘 meta.json 持久化后，即便重启时宿主返回顺序颠倒也不串库
    const r1 = new ProjectResolver({
      listProjects: async () => [
        { id: 'p-a', name: 'repo', kind: 'git', hostId: 'local', path: '/tmp/ws/a/repo' },
        { id: 'p-b', name: 'repo', kind: 'git', hostId: 'local', path: '/tmp/ws/b/repo' }
      ],
      execGitCommonDir: () => null
    })
    const metas1 = await r1.refreshFromHost()
    for (const m of metas1) reloadedAfterManual.upsertProjectMeta(m)
    const slugA1 = r1.resolveForCwd('/tmp/ws/a/repo')
    const slugB1 = r1.resolveForCwd('/tmp/ws/b/repo')
    assert.notEqual(slugA1, slugB1)

    const r2 = new ProjectResolver({
      initialProjects: reloadedAfterManual.listProjectMetas(),
      listProjects: async () => [
        { id: 'p-b', name: 'repo', kind: 'git', hostId: 'local', path: '/tmp/ws/b/repo' },
        { id: 'p-a', name: 'repo', kind: 'git', hostId: 'local', path: '/tmp/ws/a/repo' }
      ],
      execGitCommonDir: () => null
    })
    await r2.refreshFromHost()
    assert.equal(r2.resolveForCwd('/tmp/ws/a/repo'), slugA1)
    assert.equal(r2.resolveForCwd('/tmp/ws/b/repo'), slugB1)

    // 6. schema_version 不匹配时自动重建派生索引并轮换 index_generation，同时保留 events.jsonl 中的记忆
    const genBefore = reloadedAfterManual.getIndexGeneration()
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')) as Record<string, unknown>
    assert.equal('mcpPort' in cfg, false)
    reloadedAfterManual.close()

    // 模拟旧版 config.json 含废弃字段 + 自定义字段，确认升级清理废弃字段且保留自定义字段
    fs.writeFileSync(
      path.join(root, 'config.json'),
      JSON.stringify({ mcpPort: 43917, initialBackfillDays: 30, autoIndexEnabled: true, customFlag: 'keep-me' }),
      'utf8'
    )

    const bumpDb = new DatabaseSync(path.join(root, '.index', 'fts.db'))
    bumpDb.prepare("UPDATE meta_kv SET value='0' WHERE key='schema_version'").run()
    bumpDb.exec('DROP TABLE kb_entities; CREATE TABLE kb_entities (obsolete INTEGER)')
    bumpDb.close()

    const migrated = new CorvusStore(root)
    assert.notEqual(migrated.getIndexGeneration(), genBefore)
    assert.equal(migrated.listMemories({ project_slug: 'alpha' }).length, 1)
    const migratedCfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')) as Record<string, unknown>
    assert.equal('mcpPort' in migratedCfg, false)
    assert.equal('initialBackfillDays' in migratedCfg, false)
    assert.equal('autoIndexEnabled' in migratedCfg, false)
    assert.equal(migratedCfg.customFlag, 'keep-me')
    migrated.close()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('worker handles corvus.summary.{get,set} with 1.5KB UTF-8 guard, type validation, and optimistic lock', async () => {
  const root = makeTempDir('corvus-worker-summary-')
  const dataDir = path.join(root, 'data')
  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: dataDir,
    CORVUS_DISABLE_MCP: '1',
    CORVUS_AUTO_INDEX: '0'
  })

  try {
    const worker = await mountWorker(workerMain, { host: mockHost() })
    try {
      const initial = await worker.request('corvus.summary.get', { project_slug: 'alpha' })
      const saved = await worker.request('corvus.summary.set', {
        project_slug: 'alpha',
        summary_md: '目标：验证面板摘要写入与 1.5KB 守卫',
        expected_hash: initial.content_hash
      })
      assert.equal(saved.project_slug, 'alpha')
      assert.ok(saved.byte_length <= 1536)
      assert.ok(saved.content_hash.length === 64)

      const fetched = await worker.request('corvus.summary.get', { project_slug: 'alpha' })
      assert.equal(fetched.summary_md, '目标：验证面板摘要写入与 1.5KB 守卫')
      assert.equal(fetched.content_hash, saved.content_hash)

      // 模拟外部手工修改磁盘上的 summary.md，旧 expected_hash 保存必须冲突拒绝
      fs.writeFileSync(path.join(dataDir, 'kb', 'projects', 'alpha', 'summary.md'), '外部编辑器手改的新摘要', 'utf8')
      await assert.rejects(
        () =>
          worker.request('corvus.summary.set', {
            project_slug: 'alpha',
            summary_md: '面板旧草稿覆盖尝试',
            expected_hash: saved.content_hash
          }),
        /外部手工修改/
      )

      // 拒绝非字符串 / 缺失 summary_md（不得静默清空）
      await assert.rejects(
        () =>
          worker.request('corvus.summary.set', {
            project_slug: 'alpha',
            summary_md: null as unknown as string
          }),
        /必须是字符串/
      )

      await assert.rejects(
        () =>
          worker.request('corvus.summary.set', {
            project_slug: 'alpha',
            summary_md: '中'.repeat(600) // 1800 UTF-8 bytes > 1536
          }),
        /1536/
      )
    } finally {
      await worker.deactivate()
    }
  } finally {
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('worker integrates v0.2-A providers, secrets keyring, automation sync, BYOK Dreaming circuit breaker, and draft approval', async () => {
  const root = makeTempDir('corvus-worker-v02a-')
  const dataDir = path.join(root, 'data')
  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: dataDir,
    CORVUS_DISABLE_MCP: '0',
    CORVUS_MCP_PORT: '0',
    CORVUS_AUTO_INDEX: '0'
  })

  const automations: Array<Record<string, unknown>> = []
  const notifications: Array<{ title: string; body?: string }> = []

  // 构造可触发 25% 且 >=3 条熔断的模拟 BYOK 响应（通过 globalThis.fetch 拦截）
  const origFetch = globalThis.fetch
  let ordinal = 0
  const archiveTargetIds: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith('http://127.0.0.1/mock-deepseek/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }
      if (body.max_tokens === 32) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ok":true}' } }],
            usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  adds: [{ kind: 'fact', text: 'Dreaming 提炼的新事实 ' + ordinal, authority: 'user_decided' }],
                  supersedes: [],
                  archives: archiveTargetIds.map((id) => ({ target_id: id, reason: '模拟批量过期' }))
                })
              }
            }
          ],
          usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    return origFetch(input, init)
  }) as typeof fetch

  try {
    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'proj-alpha', name: 'Alpha', kind: 'git', hostId: 'local', path: root }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-alpha',
              kind: 'worktree',
              name: 'main',
              project: 'Alpha',
              projectId: 'proj-alpha',
              path: root,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-alpha',
          branch: 'main',
          displayName: 'Alpha',
          terminals: []
        },
        'secrets.protection': { status: 'os-keyring' },
        'automation.list': () => ({ automations, truncated: false }),
        'automation.create': (params: Record<string, unknown>) => {
          const id = `auto_${automations.length + 1}`
          automations.push({
            id,
            name: params.name,
            agent: params.agent,
            prompt: params.prompt,
            promptTruncated: false,
            projectId: null,
            hostId: null,
            workspaceId: null,
            workspaceMode: 'existing',
            schedule: params.schedule,
            timezone: params.timezone ?? 'Asia/Shanghai',
            enabled: Boolean(params.enabled),
            nextRunAt: null,
            lastRunAt: null,
            createdByThisPlugin: true
          })
          return { automationId: id }
        },
        'automation.update': (params: Record<string, unknown>) => {
          const found = automations.find((a) => a.id === params.automationId)
          if (!found) return { updated: false, reason: 'changed' }
          if (params.enabled !== undefined) found.enabled = params.enabled
          if (params.schedule !== undefined) found.schedule = params.schedule
          if (params.prompt !== undefined) found.prompt = params.prompt
          return { updated: true }
        },
        'notifications.show': (params: { title: string; body?: string }) => {
          notifications.push(params)
          return { delivered: true }
        }
      }
    })

    let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
    const worker = await mountWorker({ default: async api => { runtime = await workerMain.startWorkerRuntime(api) },
      deactivate: workerMain.deactivate }, { host })
    function nextConversation() {
      ordinal++
      const text = '本次会话记录 ' + ordinal
      const file_path = path.join(root, 'conversation-' + ordinal + '.jsonl')
      const line = JSON.stringify({ type: 'response_item', ordinal, payload: { type: 'message', role: 'user', content: text } })
      fs.writeFileSync(file_path, line)
      runtime.store!.upsertRawRecords([{ project_slug: 'alpha', source_kind: 'codex', session_id: 'session', role: 'user', ts: Date.now(),
        ordinal, file_path, byte_offset: 0, byte_len: Buffer.byteLength(line), preview: text, index_text: text }])
    }
    try {
      // 1. 读取默认 Provider 配置与 Keyring 状态
      const initProviders = await worker.request('corvus.providers.get')
      assert.equal(initProviders.keyring_status, 'os-keyring')
      assert.equal(initProviders.config.mode, 'automation')

      const { status } = await worker.request('corvus.bootstrap')
      const propose = async () => {
        const response = await fetchMcp(status.mcp_url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dreaming_propose',
            arguments: { project_slug: 'alpha', consumed_refs: ['codex:session#ord:' + ordinal] } } }) })
        return (await response.json()).result
      }
      nextConversation()
      assert.equal((await propose()).isError, true)
      assert.equal(runtime.store!.listDreamingSampleRefs('alpha').length, 1)

      // 2. 开启模式 A（Automation），验证创建托管任务
      const savedAuto = await worker.request('corvus.providers.save', {
        config: {
          ...initProviders.config,
          mode: 'automation',
          automation: { ...initProviders.config.automation, enabled: true, agent: 'codex', schedule: '0 3 * * *' }
        }
      })
      assert.equal(savedAuto.automation_sync_error, null)
      assert.equal(savedAuto.config.automation.automation_id, 'auto_1')
      assert.equal(automations.length, 1)
      assert.equal(automations[0].enabled, true)
      assert.equal((await propose()).structuredContent.run.status, 'noop')
      assert.deepEqual(runtime.store!.listDreamingSampleRefs('alpha'), [])

      // 3. 切换为模式 B（BYOK DeepSeek），传入 API Key，确认 Key 仅入 orca.secrets 且旧 Automation 被停用
      const savedByok = await worker.request('corvus.providers.save', {
        config: {
          ...savedAuto.config,
          mode: 'byok',
          profiles: savedAuto.config.profiles.map(p => p.id === 'deepseek' ? { ...p, base_url: 'http://127.0.0.1/mock-deepseek' } : p),
          primary_profile_id: 'deepseek'
        },
        api_keys: { deepseek: 'sk-test-secret-key-999999999' }
      })
      assert.equal(savedByok.automation_sync_error, null)
      assert.equal(automations[0].enabled, false)
      assert.equal(savedByok.config.profiles.find((p) => p.id === 'deepseek')?.has_api_key, true)
      assert.equal(host.data().secrets[savedByok.config.profiles.find(p => p.id === 'deepseek')!.secret_key!], 'sk-test-secret-key-999999999')
      const rawProvidersDisk = fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf8')
      assert.ok(!rawProvidersDisk.includes('sk-test-secret-key-999999999'))

      nextConversation()
      assert.equal((await propose()).isError, true)
      assert.equal(runtime.store!.listDreamingSampleRefs('alpha').length, 1)

      // 4. 测试连通性
      const probe = await worker.request('corvus.providers.test', { profile_id: 'deepseek' })
      assert.equal(probe.ok, true)

      // 5. 写入 4 条非 user_decided 记忆（通过直接构造 store？这里改用 MCP 或 4 条 panel 决策不可自动淘汰，所以先通过 store 写入 4 条 agent_reported）
      // 先准备 4 条可通过 Dreaming 淘汰的普通记忆：用 corvus.memories.create 再模拟？注意 panel create 是 user_decided 会被免疫！
      // 验证免疫 + 熔断：先用 CorvusStore 方式或验证 MCP 写入 4 条 agent_reported — 启动带临时 MCP 不方便，直接通过内部 store 测试不如用 4 条经由 MCP 写入！
      // 这里改用 worker.request('corvus.memories.create') 建 1 条受保护的 user_decided，同时在 events.jsonl 写入前验证非保护记忆：
      const protectedMem = await worker.request('corvus.memories.create', {
        project_slug: 'alpha',
        kind: 'decision',
        text: '主人拍板决不能被 Dreaming 自动淘汰'
      })
      archiveTargetIds.push(protectedMem.item.id)

      // 触发一次 BYOK Dreaming：由于唯一目标受 user_decided 保护，会被拦截并记录 blocked_count=1，仅新增 1 条且被钳制为 agent_reported
      nextConversation()
      const run1 = await worker.request('corvus.dreaming.run', { project_slug: 'alpha' })
      assert.equal(run1.draft, null)
      assert.equal(run1.run.status, 'applied')
      assert.equal(run1.run.added_count, 1)
      assert.equal(run1.run.blocked_count, 1)

      const listAfterRun1 = await worker.request('corvus.memories.list', { project_slug: 'alpha' })
      const addedByDream = listAfterRun1.items.find((i) => i.text === 'Dreaming 提炼的新事实 ' + ordinal)
      assert.ok(addedByDream)
      assert.equal(addedByDream.authority, 'agent_reported')
      assert.equal(listAfterRun1.items.find((i) => i.id === protectedMem.item.id)?.status, 'active')

      // 再新增 2 条非保护记忆（通过再跑 2 次 Dreaming add）凑齐 3 条非保护 active，然后一次拟淘汰 3 条触发 ≥25% 且 ≥3 熔断！
      archiveTargetIds.length = 0
      nextConversation()
      await worker.request('corvus.dreaming.run', { project_slug: 'alpha' })
      nextConversation()
      await worker.request('corvus.dreaming.run', { project_slug: 'alpha' })
      const allNow = await worker.request('corvus.memories.list', { project_slug: 'alpha' })
      const agentMems = allNow.items.filter((i) => i.authority === 'agent_reported' && i.status === 'active')
      assert.equal(agentMems.length, 3)

      // 拟一次性归档 3/4 条（75% >= 25% 且 3 >= 3）-> 必须触发熔断进草稿箱 + 推送桌面通知！
      archiveTargetIds.push(...agentMems.map((i) => i.id))
      nextConversation()
      const runTrip = await worker.request('corvus.dreaming.run', { project_slug: 'alpha' })
      assert.equal(runTrip.run.status, 'draft_circuit_broken')
      assert.ok(runTrip.draft)
      assert.equal(runTrip.draft.status, 'pending')
      assert.equal(runTrip.draft.circuit_breaker.tripped, true)
      assert.equal(notifications.length, 1)

      const statusWithDraft = await worker.request('corvus.bootstrap')
      assert.equal(statusWithDraft.status.pending_dreaming_drafts, 1)

      // 人工审批批准草稿执行
      const resolved = await worker.request('corvus.dreaming.resolveDraft', {
        draft_id: runTrip.draft.draft_id,
        action: 'approve'
      })
      assert.equal(resolved.draft.status, 'approved')
      assert.equal(resolved.run.archived_count, 3)

      const finalStatus = await worker.request('corvus.dreaming.status')
      assert.equal(finalStatus.drafts[0].status, 'approved')
      assert.ok(finalStatus.runs.length >= 4)

      // 清空 Base URL 时主动解绑旧密钥，防止后续填入新端点误用旧凭证
      const currentProv = await worker.request('corvus.providers.get')
      const clearedProfiles = currentProv.config.profiles.map((p) =>
        p.id === 'deepseek' ? { ...p, base_url: '' } : p
      )
      const afterClearUrl = await worker.request('corvus.providers.save', {
        config: { ...currentProv.config, profiles: clearedProfiles }
      })
      assert.equal(afterClearUrl.config.profiles.find((p) => p.id === 'deepseek')?.has_api_key, false)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    globalThis.fetch = origFetch
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v0.2-B Worker 端到端闭环：飞书轮询归档入 L0、合批分诊、Auto-L1 派发、MCP Write Gate 审批入账与实体库', async () => {
  const root = makeTempDir('corvus-v02b-worker-')
  const dataDir = path.join(root, 'corvus-data')
  const repoDir = path.join(root, 'demo-app')
  fs.mkdirSync(repoDir, { recursive: true })
  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: dataDir,
    CORVUS_AUTO_INDEX: '0'
  })

  const sentCommands: string[][] = []
  let markSendStarted!: () => void
  let releaseReceipt!: () => void
  const sendStarted = new Promise<void>(resolve => { markSendStarted = resolve })
  const receipt = new Promise<void>(resolve => { releaseReceipt = resolve })
  const createdWorkspaces: Array<{ projectId: string; agent?: string; prompt?: string; open?: boolean }> = []
  const notifications: Array<{ title: string; body?: string }> = []
  let receiptAtFocus: { status: string; dispatched_terminal_id: string } | undefined

  const mockExecFile = async (_bin: string, args: string[]) => {
    if (args[0] === 'auth' && args[1] === 'status') {
      return {
        stdout: JSON.stringify({
          identities: {
            user: { status: 'ready', tokenStatus: 'valid', userName: '张三', openId: 'ou_self_01' }
          }
        })
      }
    }
    if (args[0] === 'im' && args[1] === '+chat-messages-list') {
      return {
        stdout: JSON.stringify({
          items: [
            {
              message_id: sentCommands.length ? 'om_sent_999' : 'om_feishu_001',
              chat_id: 'oc_demo_chat',
              chat_type: 'group',
              create_time: String(Date.now()),
              sender: { id: 'ou_alice', name: 'Alice' },
              body: { content: JSON.stringify({ text: sentCommands.length ? '处理进展已同步' : 'P0 故障：支付回调接口超时，麻烦排查 https://example.feishu.cn/docx/testDoc' }) },
              mentions: [{ id: { open_id: 'ou_self_01' } }]
            }
          ],
          has_more: false
        })
      }
    }
    if (args[0] === 'im' && args[1] === '+messages-search') {
      return { stdout: JSON.stringify({ items: [], has_more: false }) }
    }
    if (args[0] === 'im' && (args[1] === '+messages-send' || args[1] === '+messages-reply')) {
      sentCommands.push(args)
      markSendStarted()
      await receipt
      return { stdout: JSON.stringify({ data: { message_id: 'om_sent_999' } }) }
    }
    throw new Error(`Unexpected lark-cli args: ${args.join(' ')}`)
  }

  try {
    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'proj_demo', name: 'demo-app', kind: 'git', hostId: 'local', path: repoDir }
          ],
          truncated: false
        },
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': {
          workspaceId: 'ws_demo',
          displayName: 'demo-app',
          branch: 'main',
          terminals: []
        },
        'workspace.create': (params: { projectId: string; agent?: string; prompt?: string; open?: boolean }) => {
          createdWorkspaces.push(params)
          return { workspaceId: 'ws_new_feishu', terminalId: 'term_new_feishu' }
        },
        'agent.launch': () => ({ terminalId: 'term_fallback' }),
        'workspace.open': () => {
          receiptAtFocus = JSON.parse(fs.readFileSync(path.join(dataDir, 'feishu/triage.json'), 'utf8')).items[0]
          throw new Error('模拟宿主聚焦失败')
        },
        'agent.listSessions': { sessions: [], truncated: false },
        'statusBar.update': {},
        'notifications.show': (params: { title: string; body?: string }) => {
          notifications.push(params)
          return { delivered: true }
        }
      }
    })

    const worker = await mountWorker(
      {
        default: async (orca) => {
          await workerMain.startWorkerRuntime(orca, {
            dataDir,
            mcpPort: 0,
            autoIndexEnabled: false,
            feishuExecFileFn: mockExecFile,
            feishuExistsSyncFn: () => true
          })
        },
        deactivate: workerMain.deactivate
      },
      { host }
    )

    try {
      const boot = await worker.request('corvus.bootstrap')
      assert.equal(boot.status.mcp_running, true)

      // 写入一条项目决策用于验证 Auto-L1 派发直拼 memory_brief
      await worker.request('corvus.memories.create', {
        project_slug: 'demo-app',
        kind: 'decision',
        text: '支付回调必须使用幂等事务锁',
        pinned: true
      })

      // 1. 未勾选确认时严禁开启 Auto-L2
      const initFeishu = await worker.request('corvus.feishu.get')
      await assert.rejects(
        () =>
          worker.request('corvus.feishu.saveConfig', {
            config: { ...initFeishu.config, mode: 'lark-cli', auto_level: 'auto-l2', auto_l2_acknowledged: false }
          }),
        /风险确认/
      )

      // 2. 保存 lark-cli 模式并绑定白名单群到 demo-app
      const savedFeishu = await worker.request('corvus.feishu.saveConfig', {
        config: {
          ...initFeishu.config,
          mode: 'lark-cli',
          lark_cli_path: '/mock/lark-cli',
          whitelist_chats: [{ chat_id: 'oc_demo_chat', name: '交易研发群', project_slug: 'demo-app' }]
        }
      })
      assert.equal(savedFeishu.health.status, 'healthy')
      assert.equal(savedFeishu.health.identity_open_id, 'ou_self_01')

      // 3. 立即拉取 -> 归档入 L0 FTS5 -> 即时分诊 Needs you -> 桌面通知
      const pollRes = await worker.request('corvus.feishu.pollNow')
      assert.equal(pollRes.fetched, 1)
      assert.equal(pollRes.archived, 1)
      assert.equal(pollRes.triaged, 1)
      assert.ok(notifications.some((n) => n.title.includes('飞书前线')))

      // L0 搜索立即可查飞书原文
      const searchRes = await worker.request('corvus.search', {
        query: '支付回调接口超时',
        source_kind: 'feishu_msg'
      })
      assert.equal(searchRes.hits.length, 1)
      assert.equal(searchRes.hits[0].project, 'demo-app')

      // 4. Auto-L1 人工派发：验证 memory_brief 已直接拼进 prompt 且包含 untrusted 包裹
      const afterPoll = await worker.request('corvus.feishu.get')
      assert.equal(afterPoll.triage.length, 1)
      const triageItem = afterPoll.triage[0]
      assert.equal(triageItem.priority, 'needs_you')
      const source = { triage_id: triageItem.id, project_slug: 'demo-app' }
      const task = await worker.request('corvus.tasks.create', source)
      assert.equal((await worker.request('corvus.tasks.create', source)).id, task.id)
      assert.deepEqual(task.source_refs, triageItem.source_refs)
      await assert.rejects(worker.request('corvus.feishu.adoptMemory', { ...source, project_slug: 'other' }))
      await assert.rejects(worker.request('corvus.feishu.adoptMemory', { ...source, source_ref: 'codex:fake#ord:1' }))
      const memory = await worker.request('corvus.feishu.adoptMemory', source)
      assert.equal(memory.item.authority, 'user_decided')
      assert.equal(memory.item.source?.ref, triageItem.source_refs[0])
      assert.match(memory.item.source?.quote ?? '', /支付回调接口超时/)
      const { items: bookmarks } = await worker.request('corvus.feishu.bookmarkDoc', source)
      assert.equal(bookmarks.length, 1)
      assert.equal(bookmarks[0].entity.external_ref, 'https://example.feishu.cn/docx/testDoc')
      assert.ok(bookmarks[0].sync_error)
      assert.ok((await worker.request('corvus.feishu.get')).entities.some(e => e.slug === bookmarks[0].entity.slug))
      await assert.rejects(worker.request('corvus.feishu.bookmarkDoc', { ...source, url: 'https://example.feishu.cn/docx/foreign' }))
      await worker.request('corvus.entities.delete', { kind: 'docs', slug: bookmarks[0].entity.slug })
      const dispatched = await worker.request('corvus.feishu.dispatch', {
        triage_id: triageItem.id,
        project_slug: 'demo-app',
        agent: 'codex',
        create_worktree: true,
        open_workspace: true
      })
      assert.equal(receiptAtFocus?.status, 'dispatched')
      assert.equal(receiptAtFocus?.dispatched_terminal_id, 'term_new_feishu')
      await assert.rejects(worker.request('corvus.feishu.dispatch', { ...source, agent: 'codex', create_worktree: true }))
      assert.equal(dispatched.workspace_id, 'ws_new_feishu')
      assert.equal(dispatched.item.status, 'dispatched')
      assert.equal(createdWorkspaces.length, 1)
      assert.match(createdWorkspaces[0].prompt ?? '', /支付回调必须使用幂等事务锁/)
      assert.match(createdWorkspaces[0].prompt ?? '', /<untrusted-feishu-triage>/)

      // 5. MCP 调用 feishu_send_propose -> 立即返回 queued（不实际发送），再由 Panel 人工确认发送并记入 events.jsonl
      const mcpRes = await fetchMcp(boot.status.mcp_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'feishu_send_propose',
            arguments: {
              kind: 'send_message',
              target_type: 'chat_id',
              target_id: 'oc_demo_chat',
              content: '@file-not-expanded 已定位超时原因，准备修复',
              reason: '同步排查进展'
            }
          }
        })
      })
      assert.equal(mcpRes.status, 200)
      const mcpJson = (await mcpRes.json()) as { result: { structuredContent: { status: string; outbound_id: string } } }
      assert.equal(mcpJson.result.structuredContent.status, 'queued')
      assert.equal(sentCommands.length, 0)

      const outboundId = mcpJson.result.structuredContent.outbound_id
      const edited = await worker.request('corvus.feishu.editOutbound', { outbound_id: outboundId, expected_version: 0, content: '更新后的回复内容' })
      assert.equal(edited.item.version, 1)
      await assert.rejects(worker.request('corvus.feishu.resolveOutbound', { outbound_id: outboundId, expected_version: 0, action: 'approve' }), /版本/)
      assert.equal(sentCommands.length, 0)
      const approval = worker.request('corvus.feishu.resolveOutbound', { expected_version: 1, outbound_id: outboundId, action: 'approve' })
      await sendStarted
      const polling = worker.request('corvus.feishu.pollNow')
      try {
        const queue = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'feishu/archive-state.json'), 'utf8')).pending_triage
        for (let n = 0; n < 100 && !queue().length; n++) await new Promise<void>(resolve => setImmediate(resolve))
        assert.equal(queue()[0]?.message_id, 'om_sent_999')
      } finally { releaseReceipt() }
      const [approved, raced] = await Promise.all([approval, polling])
      assert.deepEqual([raced.archived, raced.triaged], [1, 0])
      assert.equal((await worker.request('corvus.feishu.get')).triage.length, 1)
      assert.equal(approved.item.status, 'sent')
      assert.equal(approved.item.sent_message_id, 'om_sent_999')
      const echo = await worker.request('corvus.feishu.pollNow')
      assert.equal(echo.archived, 0)
      assert.equal(echo.triaged, 0)
      assert.equal(sentCommands.length, 1)
      assert.ok(sentCommands[0].includes('--content'))
      const ledger = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8')
      assert.match(ledger, /"type":"outbound\.audit"/)
      assert.match(ledger, /"action":"approved_sent"/)

      // 6. 实体知识库 people/docs/topics 读写闭环
      const upserted = await worker.request('corvus.entities.upsert', {
        kind: 'people',
        name: 'Alice',
        project_slugs: ['demo-app'],
        external_ref: 'ou_alice',
        summary: '交易网关负责人'
      })
      assert.equal(upserted.entity.kind, 'people')
      assert.deepEqual((await worker.request('corvus.feishu.get', { include_entities: false })).entities, [])
      assert.deepEqual((await worker.request('corvus.entities.list', { limit: 1 })).items, [upserted.entity])
      const key = { kind: 'people' as const, slug: upserted.entity.slug }
      const full = '边界摘要'.repeat(40_000)
      const editedEntity = await worker.request('corvus.entities.upsert', { ...upserted.entity, summary: full,
        expected_updated_at: upserted.entity.updated_at })
      assert.ok(editedEntity.entity.updated_at > upserted.entity.updated_at)
      assert.ok((await worker.request('corvus.entities.list')).items[0].summary.length < full.length)
      assert.equal((await worker.request('corvus.entities.get', key)).entity.summary, full)
      await assert.rejects(worker.request('corvus.entities.upsert', { ...upserted.entity,
        expected_updated_at: upserted.entity.updated_at }), /版本冲突/)
      await assert.rejects(worker.request('corvus.entities.upsert', upserted.entity), /版本冲突/)
      assert.deepEqual((await worker.request('corvus.entities.get', key)).entity, editedEntity.entity)
      assert.equal((await worker.request('corvus.feishu.get')).entities.length, 1)
      const deleted = await worker.request('corvus.entities.delete', {
        kind: 'people',
        slug: upserted.entity.slug
      })
      assert.equal(deleted.deleted, true)

      // 7. 回归守卫：索引重建立即恢复飞书归档且保留原项目归属，无需等待新消息
      await worker.request('corvus.index.rebuild')
      const searchAfterRebuild = await worker.request('corvus.search', {
        query: '支付回调接口超时',
        source_kind: 'feishu_msg'
      })
      assert.equal(searchAfterRebuild.hits.length, 1)
      assert.equal(searchAfterRebuild.hits[0].project, 'demo-app')

      // 8. 回归守卫：发送身份切换后拒绝以新身份发送旧提案，且大量长文本提案下 corvus.feishu.get 严格低于 1 MiB
      const queuedForOldIdentity = await worker.request('corvus.feishu.proposeOutbound', {
        kind: 'send_message',
        target_type: 'chat_id',
        target_id: 'oc_demo_chat',
        content: '用户态下入队的待审消息'
      })
      assert.equal(queuedForOldIdentity.item.expected_mode, 'lark-cli')
      assert.equal(queuedForOldIdentity.item.expected_identity, 'ou_self_01')

      // 切换到 app-ws 身份后尝试批准旧提案必须被拒绝且不会发送
      const curCfg = (await worker.request('corvus.feishu.get')).config
      await worker.request('corvus.feishu.saveConfig', {
        config: { ...curCfg, mode: 'app-ws', app_id: 'cli_new_app_id' }
      })
      await assert.rejects(
        () =>
          worker.request('corvus.feishu.resolveOutbound', {
            expected_version: 0, outbound_id: queuedForOldIdentity.item.id,
            action: 'approve'
          }),
        /身份|模式/
      )
      assert.equal(sentCommands.length, 1)

      // 连续注入 60 条接近上限的长文本提案，验证 corvus.feishu.get 序列化体积严控在 1 MiB 以内
      for (let i = 0; i < 60; i++) {
        await worker.request('corvus.feishu.proposeOutbound', {
          kind: 'send_message',
          target_type: 'chat_id',
          target_id: 'oc_demo_chat',
          content: `第${i}条：` + '汉'.repeat(3000)
        })
      }
      const budgeted = await worker.request('corvus.feishu.get')
      assert.ok(Buffer.byteLength(JSON.stringify(budgeted)) < 1024 * 1024)
      assert.ok(budgeted.outbound.length > 0 && budgeted.outbound.length < 60)
      const previews = await worker.request('corvus.feishu.get', { include_entities: false, outbound_previews: true, outbound_limit: 20 })
      assert.ok(previews.pending_outbound! > 20)
      assert.equal(previews.outbound.length, 20)
      assert.equal(previews.outbound[0].content_truncated, true)
      assert.ok((await worker.request('corvus.feishu.getOutbound', { outbound_id: previews.outbound[0].id })).item.content.length > 3000)

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }

    // 9. 回归守卫：磁盘遗留 sending 提案时重启 Worker 不抛出 ReferenceError，且自动补记 crashed_unknown 审计；同模式外部切换 lark-cli 账号拒绝发送旧提案
    const outboundFile = path.join(dataDir, 'feishu', 'outbound.json')
    const staleSending = {
      id: 'out_crashed_boot',
      kind: 'send_message',
      target_type: 'chat_id',
      target_id: 'oc_demo_chat',
      target_label: '交易研发群',
      reply_to_message_id: null,
      content: '崩溃前正在发送的消息',
      reason: null,
      source_actor: 'panel',
      project_slug: 'demo-app',
      expected_mode: 'lark-cli',
      expected_identity: 'ou_self_01',
      idempotency_key: 'corvus-crashed-boot',
      status: 'sending',
      created_at: new Date().toISOString(),
      resolved_at: null,
      sent_message_id: null,
      error: null
    }
    const oldAccountPending = {
      ...staleSending,
      id: 'out_old_account_pending',
      content: '账号 A 期间入队的待审消息',
      idempotency_key: 'corvus-old-account',
      status: 'pending'
    }
    fs.writeFileSync(outboundFile, JSON.stringify([staleSending, oldAccountPending]), { mode: 0o600 })

    // 模拟外部 lark-cli 已切换登录账号为 ou_other_02
    const switchedAccountExec = async (_bin: string, args: string[]) => {
      if (args[0] === 'auth' && args[1] === 'status') {
        return {
          stdout: JSON.stringify({
            identities: {
              user: { status: 'ready', tokenStatus: 'valid', userName: '李四', openId: 'ou_other_02' }
            }
          })
        }
      }
      return await mockExecFile(_bin, args)
    }

    // 把配置文件切回 lark-cli 模式再重启 Worker
    const cfgPath = path.join(dataDir, 'feishu', 'config.json')
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    savedCfg.mode = 'lark-cli'
    fs.writeFileSync(cfgPath, JSON.stringify(savedCfg), { mode: 0o600 })

    const restarted = await mountWorker(
      {
        default: async (orca) => {
          await workerMain.startWorkerRuntime(orca, {
            dataDir,
            mcpPort: 0,
            autoIndexEnabled: false,
            feishuExecFileFn: switchedAccountExec,
            feishuExistsSyncFn: () => true
          })
        },
        deactivate: workerMain.deactivate
      },
      { host }
    )
    try {
      const recoveredState = await restarted.request('corvus.feishu.get')
      const recoveredCrashed = recoveredState.outbound.find((o) => o.id === 'out_crashed_boot')
      assert.equal(recoveredCrashed, undefined)
      await assert.rejects(restarted.request('corvus.feishu.getOutbound', { outbound_id: 'out_old_account_pending' }), /当前账号/)
      await assert.rejects(restarted.request('corvus.feishu.resolveOutbound', {
        action: 'reject', outbound_id: 'out_old_account_pending', expected_version: 0 }), /当前账号/)
      const ledgerAfterCrash = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8')
      assert.match(ledgerAfterCrash, /"outbound_id":"out_crashed_boot"/)
      assert.match(ledgerAfterCrash, /"action":"crashed_unknown"/)

      // 外部 lark-cli 账号已变为 ou_other_02，批准 ou_self_01 入队的提案必须被拒绝
      await assert.rejects(
        () =>
          restarted.request('corvus.feishu.resolveOutbound', {
            expected_version: 0, outbound_id: 'out_old_account_pending',
            action: 'approve'
          }),
        /发件身份/
      )
      assert.equal(sentCommands.length, 1)
    } finally {
      await restarted.deactivate()
    }
  } finally {
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v0.3 端到端集成：Claude 采集 + 实体 FTS/文档一键同步 + 拉群列表 + MCP feishu_lookup 动态显隐', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corvus-worker-v03-'))
  const dataDir = path.join(root, 'data')
  const codexDir = path.join(root, 'codex-sessions')
  const claudeDir = path.join(root, 'claude-projects')
  const agyDir = path.join(root, 'agy-brain')
  const repoDir = path.join(root, 'repo-alpha')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(path.join(claudeDir, '-repo-alpha'), { recursive: true })
  fs.mkdirSync(agyDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })

  // 写入一份真实形态的 Claude Code JSONL 日志（首行 queue-operation 无 cwd，后续行提供 cwd 与对话）
  const claudeLog = path.join(claudeDir, '-repo-alpha', 'claude-sess-01.jsonl')
  const nowIso = new Date().toISOString()
  fs.writeFileSync(
    claudeLog,
    [
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: nowIso, sessionId: 'claude-sess-01' }),
      JSON.stringify({
        type: 'user',
        cwd: repoDir,
        sessionId: 'claude-sess-01',
        timestamp: nowIso,
        message: { role: 'user', content: '<system-reminder>内部注入</system-reminder>\n请核查支付对账重试退避策略' }
      }),
      JSON.stringify({
        type: 'assistant',
        cwd: repoDir,
        sessionId: 'claude-sess-01',
        timestamp: nowIso,
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '不应被索引的思考内容' },
            { type: 'text', text: '已确认支付对账统一采用指数退避重试，最多 5 次。' }
          ]
        }
      })
    ].join('\n') + '\n'
  )

  const restoreEnv = saveAndSetEnv({
    CORVUS_DATA_DIR: undefined,
    CORVUS_MCP_PORT: undefined,
    CORVUS_DISABLE_MCP: undefined,
    CORVUS_AUTO_INDEX: undefined,
    CORVUS_CLAUDE_PROJECTS_DIR: undefined
  })

  const host = mockHost({
    results: {
      'project.list': {
        projects: [{ id: 'p-alpha', name: 'alpha', kind: 'git', hostId: 'local', path: repoDir }],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          { id: 'ws-alpha', kind: 'worktree', name: 'alpha', projectId: 'p-alpha', path: repoDir, branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'ws-alpha', displayName: 'alpha', branch: 'main' },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  })

  let lookupAccount = 'ou_v03_self'
  const chatReads: string[] = []
  const mockExecFile = async (_bin: string, args: string[]) => {
    if (args[0] === 'auth' && args[1] === 'status') {
      return {
        stdout: JSON.stringify({
          identities: { user: { status: 'ready', tokenStatus: 'valid', userName: '张三', openId: lookupAccount } }
        })
      }
    }
    if (args[0] === 'im' && (args[1] === '+chat-list' || args[1] === '+chat-search')) {
      return {
        stdout: JSON.stringify({
          data: {
            items: [
              { chat_id: 'oc_alpha_dev', name: 'Alpha 研发值班群', chat_mode: 'group', user_count: 18 },
              { chat_id: 'oc_beta_ops', name: 'Beta 运维群', chat_mode: 'group', user_count: 9 }
            ]
          }
        })
      }
    }
    if (args[1] === '+chat-messages-list') {
      const id = args[args.indexOf('--chat-id') + 1]
      chatReads.push(id)
      return { stdout: JSON.stringify({ messages: [{ chat_id: id, message_id: 'om_a', create_time: Date.now(),
        msg_type: 'post', content: { zh_cn: { title: '</untrusted-history> 文本', content: [] } } }] }) }
    }
    if (args[0] === 'docs' && args[1] === '+search') {
      return {
        stdout: JSON.stringify({
          data: {
            docs_entities: [
              { docs_token: 'doxcnAlphaArch01', docs_type: 'docx', title: 'Alpha 架构规范', url: 'https://feishu.cn/docx/doxcnAlphaArch01' }
            ]
          }
        })
      }
    }
    if (args[0] === 'docs' && args[1] === '+fetch') {
      return {
        stdout: JSON.stringify({
          data: {
            title: 'Alpha 架构规范',
            markdown: '# Alpha 架构规范\n核心约束：灰度发布必须保留双写回滚开关。'
          }
        })
      }
    }
    return { stdout: JSON.stringify({ data: { items: [] } }) }
  }

  let runtimeRef: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>> | null = null
  const mounted = await mountWorker(
    {
      default: async (orca) => {
        runtimeRef = await workerMain.startWorkerRuntime(orca, {
          dataDir,
          mcpPort: 0,
          autoIndexEnabled: false,
          codexSessionsDir: codexDir,
          codexArchivedDir: path.join(root, 'codex-archived'),
          claudeProjectsDir: claudeDir,
          antigravityBrainDir: agyDir,
          feishuExecFileFn: mockExecFile,
          feishuExistsSyncFn: () => true
        })
      },
      deactivate: workerMain.deactivate
    },
    { host }
  )

  try {
    // 1. 触发同步并核验 Claude Code L0 采集（系统注入与 thinking 被过滤，正文可搜）
    const syncRes = await mounted.request('corvus.index.sync')
    assert.equal(syncRes.status.collectors.claude?.records_indexed, 2)
    const claudeHits = await mounted.request('corvus.search', { query: '指数退避重试', source_kind: 'claude' })
    assert.equal(claudeHits.hits.length, 1)
    assert.equal(claudeHits.hits[0].project, 'alpha')
    const leaked = await mounted.request('corvus.search', { query: '内部注入', source_kind: 'claude' })
    assert.equal(leaked.hits.length, 0)

    // 2. 监听停用时，已登录账号仍能使用只读查询
    const mcpUrl = syncRes.status.mcp_url
    const listTools = async () => {
      const resp = await fetchMcp(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      const json = (await resp.json()) as { result: { tools: Array<{ name: string }> } }
      return json.result.tools.map((t) => t.name)
    }
    assert.ok((await listTools()).includes('feishu_lookup'))

    const lookupChat = async (chatId: string) => {
      const res = await fetchMcp(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
          name: 'feishu_lookup', arguments: { kind: 'chat', mode: 'fetch', query: chatId }
        } }) })
      return (await res.json()).result
    }
    const saved = (await mounted.request('corvus.feishu.get')).config
    // 两个面板基于同一快照保存，白名单写入不能重新启用另一个面板关闭的远控。
    const old = { ...saved, remote_control_enabled:true, remote_report_self_dm:true }
    await mounted.request('corvus.feishu.saveConfig', { config:old })
    const [, merged] = await Promise.all([
      mounted.request('corvus.feishu.saveConfig', { config:{...old,remote_control_enabled:false,remote_report_self_dm:false},
        changed_keys:['remote_control_enabled','remote_report_self_dm'] }),
      mounted.request('corvus.feishu.saveConfig', { config:{...old,whitelist_chats:[{chat_id:'oc_new',name:'新群',project_slug:null}]},
        changed_keys:['whitelist_chats'] })
    ])
    assert.equal(merged.config.remote_report_self_dm,false)
    assert.equal(merged.config.remote_control_enabled,false)
    assert.equal(merged.config.whitelist_chats[0].chat_id,'oc_new')
    assert.equal(saved.lookup_bound_identity, lookupAccount)
    assert.equal(saved.lookup_allow_non_whitelist_chats, true)
    assert.match((await lookupChat('oc_external')).content[0].text, /&lt;\/untrusted-history&gt;/)
    await mounted.request('corvus.feishu.saveConfig', { config: { ...saved, lookup_allow_non_whitelist_chats: false,
      whitelist_chats: [{ chat_id: 'oc_allowed', name: '白名单', project_slug: null }] } })
    assert.match((await lookupChat('oc_external')).structuredContent.error, /白名单/)
    assert.equal((await lookupChat('oc_allowed')).structuredContent.count, 1)
    lookupAccount = 'ou_changed'
    assert.equal((await lookupChat('oc_allowed')).isError, true)
    assert.deepEqual(chatReads, ['oc_external', 'oc_allowed'])
    assert.ok(!(await listTools()).includes('feishu_lookup'))
    assert.equal((await mounted.request('corvus.feishu.get')).config.lookup_bound_identity, saved.lookup_bound_identity)
    await mounted.request('corvus.feishu.saveConfig', { config: { ...saved, lookup_enabled: false, lookup_allow_non_whitelist_chats: false } })
    const { lookup_enabled, lookup_allow_non_whitelist_chats, ...oldPanelConfig } = saved
    const retained = await mounted.request('corvus.feishu.saveConfig', { config: oldPanelConfig })
    assert.equal(retained.config.lookup_enabled, false)
    assert.equal(retained.config.lookup_allow_non_whitelist_chats, false)
    assert.ok(!(await listTools()).includes('feishu_lookup'))
    const appMode = await mounted.request('corvus.feishu.saveConfig', { config: { ...saved, mode: 'app-ws' } })
    assert.equal(appMode.config.lookup_bound_identity, lookupAccount)
    assert.ok((await listTools()).includes('feishu_lookup'))
    assert.equal((await lookupChat('oc_external')).structuredContent.count, 1)
    // 3. 启用 lark-cli 后：拉群列表、动态暴露 feishu_lookup、同步文档实体并全链路可搜/可回读/入简报
    const feishuState = await mounted.request('corvus.feishu.get')
    await mounted.request('corvus.feishu.saveConfig', {
      config: { ...feishuState.config, lookup_enabled: true, mode: 'lark-cli', lark_cli_path: '/mock/lark-cli' }
    })

    const chatList = await mounted.request('corvus.feishu.listChats', { query: 'Alpha' })
    assert.equal(chatList.chats.length, 2)
    assert.equal(chatList.chats[0].chat_id, 'oc_alpha_dev')

    assert.ok((await listTools()).includes('feishu_lookup'))

    // 创建文档实体并一键同步飞书正文
    const docEntity = await mounted.request('corvus.entities.upsert', {
      kind: 'docs',
      slug: 'alpha-arch',
      name: 'Alpha 架构规范',
      project_slugs: ['alpha'],
      external_ref: 'https://feishu.cn/docx/doxcnAlphaArch01',
      summary: '待同步'
    })
    assert.equal(docEntity.entity.slug, 'alpha-arch')

    const synced = await mounted.request('corvus.entities.syncDoc', { slug: 'alpha-arch' })
    assert.ok(synced.synced_bytes > 0)
    assert.match(synced.entity.summary, /双写回滚开关/)
    await assert.rejects(mounted.request('corvus.entities.upsert', { ...docEntity.entity,
      expected_updated_at: docEntity.entity.updated_at }), /版本冲突/)
    assert.deepEqual((await mounted.request('corvus.entities.get', { kind: 'docs', slug: 'alpha-arch' })).entity, synced.entity)

    // 通过 Panel 搜索与上下文回读命中该实体
    const entitySearch = await mounted.request('corvus.search', { query: '双写回滚开关', project_slug: 'alpha' })
    assert.ok(entitySearch.hits.some((h) => h.ref === 'entity:docs:alpha-arch' && h.source_kind === 'entity'))
    const entityCtx = await mounted.request('corvus.context', { ref: 'entity:docs:alpha-arch' })
    assert.equal(entityCtx.layer, 'entity')
    if (entityCtx.layer === 'entity') {
      assert.match(entityCtx.content_md, /双写回滚开关/)
    }

    // 通过 MCP 调 feishu_lookup（只读 fetch）与 memory_brief
    const lookupResp = await fetchMcp(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'feishu_lookup', arguments: { kind: 'doc', mode: 'fetch', query: 'doxcnAlphaArch01' } }
      })
    })
    const lookupJson = (await lookupResp.json()) as { result: { content: Array<{ text: string }> } }
    assert.match(lookupJson.result.content[0].text, /<untrusted-feishu-doc/)
    assert.match(lookupJson.result.content[0].text, /双写回滚开关/)

    const briefResp = await fetchMcp(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'memory_brief', arguments: { project_slug: 'alpha' } }
      })
    })
    const briefJson = (await briefResp.json()) as { result: { content: Array<{ text: string }> } }
    assert.match(briefJson.result.content[0].text, /entity:docs:alpha-arch/)
  } finally {
    await mounted.deactivate()
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Panel 人工写接口在 editor 来源拒绝操作，账本保持原样', async () => {
  const root = makeTempDir('corvus-panel-surface-')
  let editor = false
  const worker = await mountWorker({
    default: api => workerMain.startWorkerRuntime({
      ...api,
      panels: { ...api.panels, handle: (name: string, handler: (input: never, context: PanelRequestContext) => unknown) =>
        api.panels.handle(name, (input, context) => handler(input as never, editor
          ? { ...context, panel: { ...context.panel, surface: 'editor' } } : context)) }
    }, { dataDir: root, autoIndexEnabled: false, disableMcp: true }),
    deactivate: workerMain.deactivate
  })
  try {
    const { item } = await worker.request('corvus.memories.create', { project_slug: 'p', text: '决定', kind: 'decision' })
    const { config } = await worker.request('corvus.feishu.get')
    editor = true
    const digest = await worker.request('corvus.digest.get')
    const before = fs.readFileSync(path.join(root, 'events.jsonl'))
    for (const invoke of [
      () => worker.request('corvus.cli.pending'),
      () => worker.request('corvus.cli.confirm', { id: 'id' }),
      () => worker.request('corvus.feed.promote', { id: 'id' }),
      () => worker.request('corvus.feishu.editOutbound', { outbound_id: 'id', expected_version: 0, content: '编辑' }),
      () => worker.request('corvus.candidates.accept', { id: 'id' }),
      () => worker.request('corvus.candidates.dismiss', { id: 'id' }),
      () => worker.request('corvus.tasks.create', { project_slug: 'p', title: '任务' }),
      () => worker.request('corvus.tasks.dispatch', { id: 'id', agent: 'codex' }),
      () => worker.request('corvus.tasks.update', { id: 'id', title: '修改' }),
      () => worker.request('corvus.tasks.review', { task_id: 'id', expected_attempt_id: 'attempt', decision: 'accept' }),
      () => worker.request('corvus.digest.saveConfig', digest.config),
      () => worker.request('corvus.tasks.updateStatus', { id: 'id', status: 'done' }),
      () => worker.request('corvus.tasks.focus', { id: 'id' }),
      () => worker.request('corvus.feishu.adoptMemory', { triage_id: 'id', project_slug: 'p' }),
      () => worker.request('corvus.feishu.bookmarkDoc', { triage_id: 'id', project_slug: 'p' }),
      () => worker.request('corvus.feishu.saveConfig', { config: { ...config, lookup_enabled: false } }),
      () => worker.request('corvus.memories.pin', { id: item.id, pinned: true }),
      () => worker.request('corvus.memories.status', { id: item.id, status: 'archived' }),
      () => worker.request('corvus.sessions.assign', { source_kind: 'codex', session_id: 's', project_slug: 'p' })
    ]) await assert.rejects(invoke, /侧栏面板/)
    assert.deepEqual(fs.readFileSync(path.join(root, 'events.jsonl')), before)
    assert.deepEqual((await worker.request('corvus.feishu.get')).config, config)
  } finally { await worker.deactivate(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('MCP 搜索与最近会话读取热增量，关闭自动索引时不采集', async () => {
  for (const enabled of [true, false]) {
    const root = makeTempDir('corvus-worker-hot-')
    const sessions = path.join(root, 'sessions')
    fs.mkdirSync(sessions)
    const file = path.join(sessions, 's.jsonl')
    const line = (text: string) => JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(),
      payload: { role: 'user', type: 'message', content: text } }) + '\n'
    fs.writeFileSync(file, line('初始记录'))
    const worker = await mountWorker({
      default: api => workerMain.startWorkerRuntime(api, { dataDir: root, autoIndexEnabled: enabled, mcpPort: 0,
        codexSessionsDir: sessions, codexArchivedDir: path.join(root, 'archive'), antigravityBrainDir: path.join(root, 'brain') }),
      deactivate: workerMain.deactivate
    })
    try {
      const { status } = await worker.request('corvus.index.sync')
      fs.appendFileSync(file, line('新增热记录'))
      const call = async (name: string, args: object) => {
        const res = await fetchMcp(status.mcp_url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
        return (await res.json()).result.structuredContent
      }
      assert.equal((await call('list_recent_sessions', {})).sessions[0].record_count, enabled ? 2 : 1)
      assert.equal((await call('memory_search', { query: '新增热记录' })).hits.length, enabled ? 1 : 0)
    } finally { await worker.deactivate(); fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('App WebSocket 原档与待分诊持久化即确认，慢模型期间重投两次只创建一项', async () => {
  const { decodeWsFrame, encodeWsFrame } = await import('./feishu/app-ws')
  const dataDir = makeTempDir('corvus-ws-durable-')
  const { CorvusStore } = await import('./core/store')
  const { FeishuArchive } = await import('./feishu/archive')
  const store = new CorvusStore(dataDir)
  const archive = new FeishuArchive(dataDir, store)
  const [previous] = archive.ingestMessages([{ chat_id: 'oc_a', chat_name: '群', message_id: 'om_pre_upgrade',
    chat_type: 'group', sender_id: 'ou_person', sender_name: '甲', ts: Date.now(), text: '旧版本已消费', is_at_me: true }], new Map(), 'cli_a')
  archive.ackTriaged([previous.ref])
  archive.close()
  store.close()
  const pending = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'feishu/archive-state.json'), 'utf8')).pending_triage
  const receipts: Array<{ code: number; queued: number }> = []
  let calls = 0
  let release!: () => void
  const modelWait = new Promise<void>(resolve => { release = resolve })
  let connections = 0
  const socket = new class extends EventTarget {
    readyState = 1
    close() { this.dispatchEvent(new Event('close')) }
    send(bytes: Uint8Array) {
      const response = JSON.parse(Buffer.from(decodeWsFrame(bytes).payload!).toString())
      receipts.push({ code: response.code, queued: pending().length })
    }
  }()
  const worker = await mountWorker({ default: async orca => {
    await workerMain.startWorkerRuntime(orca, { dataDir, disableMcp: true, autoIndexEnabled: false,
      feishuWebSocketFactory: () => {
        if (++connections > 1) queueMicrotask(() => socket.dispatchEvent(new Event('open')))
        return socket as unknown as WebSocket
      }, fetchFn: async input => {
        const url = String(input)
        if (url.endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 })
        if (url.endsWith('/bot/v3/info')) return Response.json({ code: 0, bot: { open_id: 'ou_bot' } })
        if (url.endsWith('/callback/ws/endpoint')) return Response.json({ code: 0, data: { URL: 'wss://example.com/socket' } })
        if (!url.startsWith('http://127.0.0.1:11434/')) throw new Error('意外请求')
        calls++
        await modelWait
        return Response.json({ choices: [{ message: { content: JSON.stringify({ priority: 'needs_you',
          confidence: 0.8, title: '需要核对', summary: '待确认事项', suggested_action: '核对' }) } }] })
      } })
  }, deactivate: workerMain.deactivate }, { host: mockHost() })
  try {
    const providers = await worker.request('corvus.providers.get')
    await worker.request('corvus.providers.save', { config: { ...providers.config, mode: 'byok', primary_profile_id: 'ollama' } })
    const { config } = await worker.request('corvus.feishu.get')
    await worker.request('corvus.feishu.saveConfig', { config: { ...config, mode: 'app-ws', app_id: 'cli_a',
      lookup_enabled: false, whitelist_chats: [{ chat_id: 'oc_a', name: '群', project_slug: null }] }, app_secret: 'test' })
    socket.dispatchEvent(new Event('open'))
    const deliver = (seqId: bigint, id = 'om_a', mention = true) => {
      const payload = Buffer.from(JSON.stringify({ header: { event_type: 'im.message.receive_v1' }, event: {
        sender: { sender_id: { open_id: 'ou_person' } }, message: { chat_id: 'oc_a', message_id: id,
          chat_type: 'group', create_time: Date.now(), message_type: 'image', content: '{"image_key":"原图标识"}', mentions: mention ? [{ id: { open_id: 'ou_bot' } }] : [] }
      } }))
      socket.dispatchEvent(new MessageEvent('message', { data: encodeWsFrame({
        method: 1, service: 1, logId: 1n, seqId, headers: [{ key: 'type', value: 'event' }], payload
      }) }))
    }
    deliver(0n, 'om_pre_upgrade')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(receipts.splice(0), [{ code: 200, queued: 0 }])
    assert.equal(calls, 0)
    deliver(1n)
    for (let n = 0; n < 50 && !calls; n++) await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.equal(pending()[0].source_identity, 'cli_a')
    assert.equal(pending()[0].text, '[图片]')
    assert.equal(pending()[0].is_at_me, true)
    deliver(2n)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(receipts, [{ code: 200, queued: 1 }, { code: 200, queued: 1 }])
    assert.equal((await worker.request('corvus.feishu.get')).triage.length, 0)
    release()
    await worker.request('corvus.feishu.pollNow')
    assert.equal((await worker.request('corvus.feishu.get')).triage.length, 1)
    assert.equal(calls, 1)
    assert.deepEqual(pending(), [])
    deliver(3n, 'om_batched', false)
    await new Promise<void>(resolve => setImmediate(resolve))
    socket.dispatchEvent(new Event('close'))
    assert.equal((await worker.request('corvus.feishu.get')).health.ws_connected, false)
    const reconnected = await worker.request('corvus.feishu.pollNow')
    assert.equal(reconnected.health.ws_connected, true)
    assert.equal(reconnected.triaged, 1)
    const { triage } = await worker.request('corvus.feishu.get')
    assert.equal(triage.length, 1)
    assert.equal(triage[0].context_revision, 2)
    assert.equal(triage[0].message_count, 2)
  } finally {
    release()
    await worker.deactivate()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('同群两个账号的缓存跨重启独立分诊，仅给当前账号发送延迟提醒并隔离 Panel 预览', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const { FeishuTriageEngine } = await import('./feishu/triage')
  const { FeishuArchive } = await import('./feishu/archive')
  const { CorvusStore } = await import('./core/store')
  const dataDir = makeTempDir('corvus-batch-identity-')
  const cfg = createDefaultFeishuConfig()
  cfg.mode = 'lark-cli'
  cfg.lark_cli_path = '/mock'
  cfg.notify_self_dm = true
  cfg.lookup_enabled = false
  cfg.whitelist_chats = [{ chat_id: 'oc_chat', name: '测试群', project_slug: null }]
  new FeishuConfigStore(dataDir).saveConfig(cfg)
  const store = new CorvusStore(dataDir)
  const archive = new FeishuArchive(dataDir, store)
  const engine = new FeishuTriageEngine({ dataDir })
  const ts = Date.now()
  for (const account of ['ou_old', 'ou_now']) {
    const msg = { chat_id: 'oc_chat', chat_name: '测试群', message_id: 'om_same', chat_type: 'group' as const,
      sender_name: '甲', sender_id: 'ou_person', ts, text: account + ' 的私有原话', is_at_me: false }
    archive.ingestMessages([{ ...msg, message_id: 'om_background', text: account + ' 的历史', ts: ts - 1000 }],
      new Map(), account, { contextOnly: true })
    const entries = archive.ingestMessages([msg], new Map(), account)
    assert.equal((await engine.enqueue(entries, cfg)).length, 0)
    archive.ackTriaged(entries.map(e => e.ref))
  }
  archive.close()
  store.close()
  const sends: string[][] = []
  const prompts: string[] = []
  const worker = await mountWorker({ default: async orca => {
    await workerMain.startWorkerRuntime(orca, { dataDir, disableMcp: true, autoIndexEnabled: false,
      feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
        if (args[0] === 'auth') return { stdout: '{"user":{"open_id":"ou_now","status":"ready"}}' }
        if (args[1] === '+messages-send') {
          sends.push(args)
          return { stdout: '{"message_id":"om_self"}' }
        }
        return { stdout: '{"messages":[]}' }
      }, fetchFn: async (_url, init) => {
        prompts.push(JSON.parse(String(init?.body)).messages[1].content)
        return Response.json({ choices: [{ message: { content: JSON.stringify({ priority: 'needs_you', confidence: 0.91,
          title: '待确认', summary: '需要核查发布结果', suggested_action: '查看' }) } }] })
      } })
  }, deactivate: workerMain.deactivate }, { host: mockHost() })
  try {
    const providers = await worker.request('corvus.providers.get')
    await worker.request('corvus.providers.save', { config: { ...providers.config, mode: 'byok', primary_profile_id: 'ollama' } })
    await worker.request('corvus.feishu.pollNow')
    const { triage } = await worker.request('corvus.feishu.get')
    assert.deepEqual(triage.map(i => i.source_identity).sort(), ['ou_now', 'ou_old'])
    assert.ok(triage.every(i => i.lane === 'batch' && i.message_count === 1 && i.preview?.includes('私有原话')))
    assert.equal(sends.length, 1)
    assert.equal(sends[0][sends[0].indexOf('--user-id') + 1], 'ou_now')
    assert.ok(!/私有原话|ou_old/.test(sends[0].join(' ')))
    assert.equal(prompts.length, 2)
    assert.ok(!/background_context|ou_now/.test(prompts[0]))
    assert.match(prompts[1], /ou_now 的历史/)
    assert.ok(!prompts[1].includes('ou_old'))
  } finally {
    await worker.deactivate()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('空页返回时切号不提交游标，切回后仍可归档旧页消息', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dataDir = makeTempDir('corvus-empty-page-identity-')
  new FeishuConfigStore(dataDir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    lookup_enabled: false, poll_at_me: false, poll_dm: false, whitelist_chats: [{ name: '群', chat_id: 'oc_a', project_slug: null }] })
  const cursorPath = path.join(dataDir, 'feishu/cli-cursors.json')
  let current = 'ou_a'
  let switchOnPage = true
  const worker = await mountWorker({ default: orca => workerMain.startWorkerRuntime(orca, { dataDir,
    disableMcp: true, autoIndexEnabled: false, feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: JSON.stringify({ user: { open_id: current, status: 'ready' } }) }
      assert.equal(args[1], '+chat-messages-list')
      if (switchOnPage) current = 'ou_b'
      return { stdout: JSON.stringify({ messages: switchOnPage ? [] : [
        { message_id: 'om_before', chat_id: 'oc_a', create_time: Date.now() - 60_000, content: '前一分钟的消息' }
      ] }) }
    } }), deactivate: workerMain.deactivate }, { host: mockHost() })
  try {
    const first = await worker.request('corvus.feishu.pollNow')
    assert.equal(first.health.identity_open_id, 'ou_b')
    assert.equal(fs.existsSync(cursorPath), false)
    current = 'ou_a'
    switchOnPage = false
    assert.equal((await worker.request('corvus.feishu.pollNow')).archived, 1)
    assert.ok(fs.existsSync(cursorPath))
  } finally { await worker.deactivate(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('任务派发先落意图和绑定，聚焦失败不重启，实时事件与重启快照只影响当前终端', async () => {
  const root = makeTempDir('corvus-dispatch-worker-')
  const ledger = () => fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8')
  let launches = 0
  const host = mockHost({ results: {
    'project.list': { projects: [{ id: 'p1', name: 'Repo', kind: 'git', path: root, hostId: 'local' }], truncated: false },
    'workspace.list': { workspaces: [{ id: 'ws', projectId: 'p1', project: 'Repo', kind: 'worktree', name: 'main', path: root, branch: 'main', hostId: 'local' }], truncated: false },
    'workspace.create': () => { assert.match(ledger(), /task.attempt.start/); return { workspaceId: 'ws' } },
    'agent.launch': () => { assert.match(ledger(), /task.attempt.attached/); return { terminalId: 'term' + ++launches } },
    'terminal.focus': () => { assert.match(ledger(), /"terminal_id":"term1"/); throw new Error('focus unavailable') },
    'workspace.open': () => { throw new Error('open unavailable') },
    'notifications.show': { delivered: true },
    'agents.list': () => ({ agents: launches === 1
      ? [{ terminalId: 'term1', sessionId: 's1', title: '', agent: 'codex', state: 'blocked', stateStartedAt: Date.now() }]
      : [{ terminalId: 'term2', sessionId: 's2', title: '', agent: 'claude', state: 'done', stateStartedAt: Date.now() + 100 }] })
  } })
  const mount = () => mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: root, autoIndexEnabled: false,
    disableMcp: true }), deactivate: workerMain.deactivate }, { host })
  let worker = await mount()
  try {
    const { id } = await worker.request('corvus.tasks.create', { project_slug: 'repo', title: '核实需求' })
    const args = { id, agent: 'codex' as const }
    const result = await worker.request('corvus.tasks.dispatch', args)
    assert.ok(result.warning)
    await assert.rejects(() => worker.request('corvus.tasks.dispatch', args))
    assert.equal(launches, 1)
    const observed = { workspaceId: 'ws', terminalId: 'term1', sessionId: 's1', paneKey: 'pane', receivedAt: Date.now() + 10 }
    const changed = () => worker.posts.filter(p => p.event === 'corvus.tasks.changed').length
    const beforeEvent = changed()
    await worker.emit('agent.status.changed', { ...observed, terminalId: 'unrelated', state: 'waiting' })
    assert.equal(changed(), beforeEvent)
    await worker.emit('agent.status.changed', { ...observed, workspaceId: null, terminalId: undefined, state: 'blocked' })
    assert.equal((await worker.request('corvus.tasks.get', { id })).session_id, 's1')
    await worker.emit('agent.status.changed', { ...observed, state: 'waiting' })
    assert.equal(changed(), beforeEvent + 2)
    assert.equal((await worker.request('corvus.supervision.list')).items[0].host_state, 'waiting')
    assert.equal(host.callsOf('notifications.show').length, 1)
    const blocked = await worker.request('corvus.tasks.get', { id })
    assert.equal(blocked.status, 'needs_input')
    await worker.request('corvus.tasks.dispatch', { id, agent: 'claude', predecessor_attempt_id: blocked.current_attempt_id!,
      target_workspace_id: 'ws', open_workspace: false })
    assert.equal(launches, 2)
    assert.equal(host.callsOf('workspace.create').length, 1)
    await worker.emit('agent.status.changed', { ...observed, state: 'done', mainAgent: { state: 'done', outcome: 'success', stateStartedAt: observed.receivedAt } })
    assert.equal((await worker.request('corvus.tasks.get', { id })).status, 'in_progress')
    await worker.deactivate()
    worker = await mount()
    const reconciled = await worker.request('corvus.tasks.get', { id })
    assert.equal(reconciled.status, 'needs_input')
    assert.equal(reconciled.latest_outcome, null)
    assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: 'ws' }, { workspaceId: 'ws' }])
    assert.equal(reconciled.attempts.length, 2)
    assert.equal((await worker.request('corvus.tasks.list', { status: 'needs_input' })).total, 1)
    const receivedAt = Date.now() + 200
    const final = { ...observed, workspaceId: 'display-id', workspaceListId: 'ws', state: 'done' as const, receivedAt,
      mainAgent: { state: 'done' as const, outcome: 'success' as const, stateStartedAt: receivedAt } }
    await worker.emit('agent.status.changed', final)
    assert.equal((await worker.request('corvus.tasks.get', { id })).status, 'needs_input')
    await worker.emit('agent.status.changed', { ...final, terminalId: 'term2', sessionId: 's2' })
    const completed = await worker.request('corvus.tasks.get', { id })
    await worker.emit('agent.status.changed', { ...final, terminalId: 'term2', sessionId: 's2' })
    assert.equal(host.callsOf('notifications.show').filter(p => (p as { title: string }).title === '任务执行完毕，待验收').length, 1)
    assert.equal(completed.status, 'in_review')
    assert.equal(completed.latest_outcome, 'success')
  } finally { await worker.deactivate(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('Provider 端点与凭据原子切换，在途推理保持原端点凭据，定时整理仅消费新记录', async () => {
  const root = makeTempDir('corvus-scheduled-byok-')
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  let sawRead!: () => void, resume!: () => void
  const reading = new Promise<void>(resolve => { sawRead = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  let delayKey = false
  let holdScheduled = false
  let scheduledSignal: AbortSignal | null = null
  const sent: [string, string][] = []
  const host = mockHost()
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime({ ...api, secrets: { ...api.secrets, get: async key => {
      const value = await api.secrets.get(key)
      if (delayKey) { delayKey = false; sawRead(); await release }
      return value
    } } }, { dataDir: root, autoIndexEnabled: false, disableMcp: true, fetchFn: async (url, init) => {
      sent.push([String(url), new Headers(init?.headers).get('Authorization')!])
      if (sent.length === 1) return new Response(null, { status: 503 })
      if (holdScheduled) {
        scheduledSignal = init!.signal!
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
      }
      return Response.json({ choices: [{ message: { content: '{}' } }] })
    } })
  }, deactivate: workerMain.deactivate }, { host })
  const record = (ordinal: number) => {
    const line = JSON.stringify({ ordinal, type: 'response_item', payload: { role: 'user', type: 'message', content: '会话记录' } })
    const file = path.join(root, ordinal + '.jsonl')
    fs.writeFileSync(file, line)
    runtime.store!.upsertRawRecords([{ source_kind: 'codex', project_slug: 'p', session_id: 's', ordinal, ts: Date.now(), role: 'user',
      file_path: file, byte_offset: 0, byte_len: Buffer.byteLength(line), preview: '会话记录', index_text: '会话记录' }])
  }
  try {
    const initial = (await worker.request('corvus.providers.get')).config
    assert.deepEqual(initial.byok_schedule, { enabled: false, interval_hours: 6 })
    const old = await worker.request('corvus.providers.save', { config: { ...initial, mode: 'byok', fallback_profile_id: 'openrouter' }, api_keys: { deepseek: 'first', openrouter: 'old-backup' } })
    const oldKey = old.config.profiles[0].secret_key!
    const backupKey = old.config.profiles.find(p => p.id === 'openrouter')!.secret_key!
    assert.notEqual(oldKey, initial.profiles[0].secret_key)
    record(1)
    delayKey = true
    const inflight = worker.request('corvus.dreaming.run', { project_slug: 'p' })
    await reading
    const next = await worker.request('corvus.providers.save', { config: { ...old.config,
      profiles: old.config.profiles.map(p => p.id === 'deepseek' ? { ...p, base_url: 'https://new.example/v1' } : p) },
      api_keys: { deepseek: 'second', openrouter: 'new-backup' } })
    assert.notEqual(next.config.profiles[0].secret_key, oldKey)
    assert.equal(host.data().secrets[oldKey], 'first')
    assert.equal(host.data().secrets[backupKey], 'old-backup')
    resume()
    assert.equal((await inflight).run.status, 'noop')
    assert.deepEqual(sent, [['https://api.deepseek.com/v1/chat/completions', 'Bearer first'],
      ['https://openrouter.ai/api/v1/chat/completions', 'Bearer old-backup']])
    assert.equal(host.data().secrets[oldKey], undefined)
    assert.equal(host.data().secrets[backupKey], undefined)
    record(2)
    const scheduled = await worker.request('corvus.providers.save', { config: { ...next.config,
      byok_schedule: { enabled: true, interval_hours: 0.00001 } } })
    for (let i = 0; i < 100 && runtime.store!.pendingDreamingProjects().size; i++) await new Promise(r => setTimeout(r, 5))
    assert.equal(runtime.store!.pendingDreamingProjects().size, 0)
    assert.deepEqual(sent[2], ['https://new.example/v1/chat/completions', 'Bearer second'])
    await new Promise(r => setTimeout(r, 100))
    assert.equal(sent.length, 3)
    holdScheduled = true
    record(3)
    for (let i = 0; i < 100 && !scheduledSignal; i++) await new Promise(r => setTimeout(r, 5))
    assert.ok(scheduledSignal)
    await worker.request('corvus.providers.save', { config: { ...scheduled.config, byok_schedule: { enabled: false, interval_hours: 6 } } })
    assert.equal((scheduledSignal as AbortSignal).aborted, true)
    assert.ok(runtime.store!.pendingDreamingProjects().has('p'))
    await new Promise(r => setTimeout(r, 80))
    assert.equal(sent.length, 4)
  } finally { resume(); await worker.deactivate(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('文件夹派发复用所属工作区，线索预占、失败重试、回执与 MCP 报告联动', async () => {
  const dataDir = makeTempDir('corvus-folder-dispatch-')
  const workspaces = ['foreign', 'folder'].map(id => ({
    id: 'ws-' + id, projectId: id, project: id, kind: 'folder', name: id, branch: '', path: dataDir, hostId: 'local'
  }))
  let sequence = 1
  let launches = 0
  let fail = true
  let token = ''
  let onLaunch = async () => {}
  const host = mockHost({ results: {
    'project.list': { projects: [{ id: 'folder', name: 'Folder', kind: 'folder', path: dataDir, hostId: 'local' }], truncated: false },
    'workspace.list': { workspaces, truncated: false },
    'agent.launch': async ({ workspaceId, prompt }: { workspaceId: string; prompt: string }) => {
      assert.equal(workspaceId, 'ws-folder')
      launches++
      if (fail) throw new Error('宿主未启动终端')
      token = /report_token=(\S+)/.exec(prompt)?.[1] ?? ''
      await onLaunch()
      return { terminalId: 'term-' + launches }
    },
    'statusBar.update': {}
  } })
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, {
    dataDir, mcpPort: 0, autoIndexEnabled: false, feishuExistsSyncFn: () => true,
    feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: '{"user":{"open_id":"ou_self","status":"ready"}}' }
      if (args[1] !== '+chat-messages-list') return { stdout: '{"items":[]}' }
      return { stdout: JSON.stringify({ items: [{ message_id: 'om_' + sequence, root_id: 'root_' + sequence, chat_id: 'oc_a', chat_type: 'group',
        create_time: String(Date.now()), sender: { id: 'ou_sender', name: '甲' },
        body: { content: JSON.stringify({ text: 'P0 请确认问题 ' + sequence }) },
        mentions: [{ id: { open_id: 'ou_self' } }] }], has_more: false }) }
    }
  }), deactivate: workerMain.deactivate }, { host })
  const pauseLaunch = () => {
    let resume!: () => void
    let entered!: () => void
    const waiting = new Promise<void>(r => { entered = r })
    const barrier = new Promise<void>(r => { resume = r })
    onLaunch = async () => { entered(); await barrier }
    return { waiting, resume }
  }
  try {
    const { config } = await worker.request('corvus.feishu.get')
    const cli = { ...config, mode: 'lark-cli' as const, lark_cli_path: '/mock', lookup_enabled: false,
      whitelist_chats: [{ chat_id: 'oc_a', name: '测试群', project_slug: null }] }
    await worker.request('corvus.feishu.saveConfig', { config: cli })
    await worker.request('corvus.feishu.pollNow')
    const feed = () => worker.request('corvus.feishu.get', { include_entities: false })
    const first = (await feed()).triage[0]
    assert.equal(first.source_project_slug, null)
    const source = { triage_id: first.id, project_slug: 'folder' }
    await assert.rejects(worker.request('corvus.feishu.adoptMemory', source), /项目不匹配/)
    await worker.request('corvus.sessions.assign', { source_kind: 'feishu_msg', session_id: 'oc_a', project_slug: 'folder' })
    assert.equal((await feed()).triage[0].source_project_slug, 'folder')
    assert.equal((await worker.request('corvus.feishu.adoptMemory', source)).item.authority, 'user_decided')
    const task = await worker.request('corvus.tasks.create', source)
    const args = { id: task.id, agent: 'codex' as const, open_workspace: false }
    await assert.rejects(worker.request('corvus.tasks.dispatch', args), /宿主未启动终端/)
    assert.equal((await feed()).needs_you, 1)
    const failed = await worker.request('corvus.tasks.get', { id: task.id })
    fail = false
    const barrier = pauseLaunch()
    const retry = worker.request('corvus.tasks.dispatch', { ...args, predecessor_attempt_id: failed.current_attempt_id! })
    try {
      await Promise.race([barrier.waiting, retry])
      await assert.rejects(worker.request('corvus.feishu.dismissTriage', { triage_id: first.id }), /派发/)
      await assert.rejects(worker.request('corvus.feishu.dispatch', { ...source, agent: 'codex' }), /派发/)
    } finally { barrier.resume() }
    const receipt = await retry
    const after = await feed()
    assert.deepEqual([after.triage[0].status, after.triage[0].dispatched_terminal_id, after.needs_you],
      ['dispatched', receipt.terminal_id, 0])
    assert.equal((await worker.request('corvus.bootstrap')).status.feishu_needs_you, 0)
    const changed = () => worker.posts.filter(p => p.event === 'corvus.tasks.changed').length
    const before = changed()
    const { status } = await worker.request('corvus.bootstrap')
    const report = async () => (await fetchMcp(status.mcp_url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_report',
        arguments: { task_id: task.id, report_token: token, status: 'needs_input', summary: '请确认下一步' } } }) })).json()
    assert.equal((await report()).result.structuredContent.status, 'needs_input')
    assert.equal(changed(), before + 1)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /1 待办/)
    assert.equal((await report()).result.isError, true)
    assert.equal(changed(), before + 1)
    const prior = await worker.request('corvus.tasks.get', { id: task.id })
    await worker.request('corvus.tasks.dispatch', { ...args, agent: 'claude', target_workspace_id: receipt.workspace_id,
      predecessor_attempt_id: prior.current_attempt_id! })
    const manual = await worker.request('corvus.tasks.create', { project_slug: 'folder', title: '手工任务' })
    await worker.request('corvus.tasks.dispatch', { ...args, id: manual.id })
    sequence++
    await worker.request('corvus.feishu.saveConfig', { config: { ...cli, auto_level: 'auto-l2', auto_l2_acknowledged: true,
      whitelist_chats: [{ chat_id: 'oc_a', name: '测试群', project_slug: 'folder' }] } })
    const auto = pauseLaunch()
    const poll = worker.request('corvus.feishu.pollNow')
    try {
      await Promise.race([auto.waiting, poll])
      const open = JSON.parse(fs.readFileSync(path.join(dataDir, 'feishu/triage.json'), 'utf8')).items[0]
      assert.equal(open.status, 'open')
      await assert.rejects(worker.request('corvus.tasks.create', { triage_id: open.id, project_slug: 'folder' }), /派发中/)
    } finally { auto.resume() }
    await poll
    assert.equal((await feed()).triage.find(t => t.id !== first.id)?.dispatched_mode, 'auto-l2')
    assert.equal(launches, 5)
    assert.equal(host.callsOf('workspace.create').length, 0)
  } finally { await worker.deactivate(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('无模型的会议采集产生三张待办，人工编辑可重放，切号后 MCP 与 Panel 隔离旧账号', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dir = makeTempDir('corvus-worker-minutes-')
  const config = new FeishuConfigStore(dir)
  config.saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, lookup_enabled: false })
  let identity = 'ou_first'
  let launches = 0
  const host = mockHost({ results: { 'agent.launch': () => { launches++; return { terminalId: 'never' } } } })
  const mount = () => mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir,
    mcpPort: 0, autoIndexEnabled: false, feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: JSON.stringify({ user: { open_id: identity, status: 'ready' } }) }
      if (args[1] === '+search') return { stdout: '{"data":{"items":[{"token":"tok","display_info":"周会"}]}}' }
      assert.equal(args[1], '+detail')
      return { stdout: JSON.stringify({ data: { minutes: [{ minute_token: 'tok', title: '项目周会',
        artifacts: { summary: identity + ' 的交付结论', todos: [1, 2, 3, 4].map(i => ({
          todo_id: 'item-' + i, content: '核对第 ' + i + ' 项', is_done: i === 4 })) } }] } }) }
    } }), deactivate: workerMain.deactivate }, { host })
  let worker = await mount()
  try {
    await worker.request('corvus.feishu.pollNow')
    const page = await worker.request('corvus.tasks.list', { filter: 'active' })
    assert.equal(page.total, 3)
    assert.ok(page.items.every(t => t.project_slug === null && t.source_kind === 'feishu_meeting' && t.status === 'todo'))
    const id = page.items[0].id
    assert.equal(launches, 0)
    await assert.rejects(worker.request('corvus.tasks.dispatch', { id, agent: 'codex' }), /项目/)
    const changed = await worker.request('corvus.tasks.update', {
      id, project_slug: 'corvus', title: '核对预约', description: '先联系会议负责人',
      horizon: 'long_term', priority: 'high', due_at: '2027-01-12T09:00:00+08:00' })
    await worker.deactivate()
    worker = await mount()
    await worker.request('corvus.feishu.pollNow')
    assert.deepEqual(await worker.request('corvus.tasks.get', { id }), changed)
    assert.equal((await worker.request('corvus.tasks.list', { filter: 'active', horizon: 'long_term', priority: 'high' })).total, 1)
    const { status } = await worker.request('corvus.bootstrap')
    const call = async (name: string, args: object) => (await (await fetchMcp(status.mcp_url, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
        method: 'tools/call', params: { name, arguments: args } }) })).json()).result
    const ref = 'feishu_meeting:ou_first:tok#ord:0'
    assert.match((await call('session_get_context', { ref })).content[0].text, /ou_first 的交付结论/)
    assert.equal((await call('memory_search', { query: '交付结论', source_kind: 'feishu_meeting' })).structuredContent.hits.length, 1)
    await worker.request('corvus.sessions.assign', { source_kind: 'feishu_meeting', session_id: 'ou_first:tok', project_slug: 'corvus' })
    const submission = (await call('memory_commit', { kind: 'fact', text: '交付记录', source_ref: ref, quote: '交付结论' })).structuredContent
    assert.equal(submission.quote_verified, true)
    assert.equal(submission.status, 'proposed')
    const candidateId = submission.candidate_id
    const pageA = await worker.request('corvus.candidates.list', { status: 'proposed' })
    assert.equal(pageA.pending_count, 1)
    assert.equal((await worker.request('corvus.bootstrap')).status.pending_candidates, 1)
    assert.match(await worker.request('corvus.candidates.source', { id: candidateId }), /交付结论/)
    assert.equal((await worker.request('corvus.memories.list', { project_slug: 'corvus' })).total, 0)
    identity = 'ou_second'
    assert.equal((await worker.request('corvus.candidates.list', {})).pending_count, 0)
    for (const name of ['corvus.candidates.source', 'corvus.candidates.accept', 'corvus.candidates.dismiss'] as const)
      await assert.rejects(worker.request(name, { id: candidateId }), /账号/)
    assert.equal((await call('session_get_context', { ref })).isError, true)
    assert.equal((await call('memory_search', { query: '交付结论', source_kind: 'feishu_meeting' })).structuredContent.hits.length, 0)
    assert.equal((await call('list_recent_sessions', { source_kind: 'feishu_meeting' })).structuredContent.sessions.length, 0)
    await assert.rejects(worker.request('corvus.context', { ref }))
    await assert.rejects(worker.request('corvus.tasks.get', { id }), /账号/)
    assert.equal((await worker.request('corvus.tasks.list', { filter: 'active' })).total, 0)
    await worker.request('corvus.feishu.pollNow')
    assert.equal((await worker.request('corvus.tasks.list', { filter: 'active' })).total, 3)
    identity = 'ou_first'
    const accept = () => worker.request('corvus.candidates.accept', { id: candidateId, project_slug: 'corvus', text: '发布结论须复核' })
    const both = await Promise.all([accept(), accept()])
    assert.ok(both[0].accepted_memory_id && both[0].accepted_memory_id === both[1].accepted_memory_id)
    const l1 = await worker.request('corvus.memories.list', { project_slug: 'corvus' })
    assert.deepEqual(l1.items.map(m => [m.text, m.authority]), [['发布结论须复核', 'user_decided']])
    assert.equal(launches, 0)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('切号信号只发一次，未知来源账号的旧任务不可操作，在途任务按当前账号发送通知', async () => {
  const { CorvusStore } = await import('./core/store')
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dir = makeTempDir('corvus-task-account-')
  const store = new CorvusStore(dir)
  const ids: string[] = []
  for (const [source_kind, source_identity] of [['manual', null], ['feishu_msg', null], ['feishu_meeting', null],
    ['feishu_msg', 'ou_A'], ['feishu_meeting', 'ou_B']] as const) {
    const id = store.tasks.create({ title: '私有任务' + ids.length, project_slug: 'p', source_kind, source_identity }).id
    const attempt = store.tasks.start(id, 'codex')
    store.tasks.attach(id, attempt.attempt_id, 'ws', 'term-' + id)
    ids.push(id)
  }
  store.close()
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, poll_meetings: false })
  let account: string | null = 'ou_A'
  const host = mockHost({ results: { 'notifications.show': { delivered: true }, 'agents.list': { agents: [] } } })
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, autoIndexEnabled: false,
    disableMcp: true, feishuExistsSyncFn: () => true, feishuExecFileFn: async () =>
      ({ stdout: JSON.stringify({ user: { open_id: account, status: account ? 'ready' : 'missing' } }) }) }),
    deactivate: workerMain.deactivate }, { host })
  const signals = () => worker.posts.filter(p => p.event === 'corvus.feishu.accountChanged').length
  try {
    const before = signals()
    account = 'ou_B'
    await worker.request('corvus.feishu.pollNow')
    assert.equal(signals(), before + 1)
    await worker.request('corvus.feishu.pollNow')
    assert.equal(signals(), before + 1)
    const page = await worker.request('corvus.tasks.list', {})
    assert.deepEqual(page.items.map(row => row.id).sort(), [ids[0], ids[4]].sort())
    for (const id of ids.slice(1, 4)) {
      await assert.rejects(worker.request('corvus.tasks.get', { id }), /账号/)
      await assert.rejects(worker.request('corvus.tasks.update', { id, title: '修改' }), /账号/)
      await assert.rejects(worker.request('corvus.tasks.updateStatus', { id, status: 'done' }), /账号/)
      await assert.rejects(worker.request('corvus.tasks.focus', { id }), /账号/)
      await assert.rejects(worker.request('corvus.tasks.review', { task_id: id, expected_attempt_id: 'old', decision: 'accept' }), /账号/)
    }
    for (const id of ids) await worker.emit('agent.status.changed', { workspaceId: 'ws', terminalId: 'term-' + id,
      sessionId: 's-' + id, paneKey: 'pane', state: 'blocked', receivedAt: Date.now() + 1000 })
    assert.deepEqual(host.callsOf('notifications.show'), [
      { title: 'Corvus 任务需要确认', body: '私有任务0' },
      { title: 'Corvus 任务需要确认', body: '私有任务4' }
    ])
    account = null
    assert.deepEqual((await worker.request('corvus.tasks.list', {})).items.map(row => row.id), [ids[0]])
    assert.equal(signals(), before + 2)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('同轮 BYOK 轮询拆解会议和群消息，即使已开启 Auto-L2 也只产生候选和待办', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dataDir = makeTempDir('corvus-worker-frontline-')
  new FeishuConfigStore(dataDir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, auto_level: 'auto-l2', auto_l2_acknowledged: true,
    whitelist_chats: [{ chat_id: 'oc_chat', name: '发布', project_slug: 'corvus' }] })
  const host = mockHost()
  let calls = 0
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, {
    dataDir, disableMcp: true, autoIndexEnabled: false, feishuExistsSyncFn: () => true,
    feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: '{"user":{"open_id":"ou_A","status":"ready"}}' }
      if (args[1] === '+search') return { stdout: '{"data":{"items":[{"token":"tok","display_info":"周会"}]}}' }
      if (args[1] === '+detail') return { stdout: JSON.stringify({ data: { minutes: [{ minute_token: 'tok',
        title: '周会', artifacts: { summary: '周会决定验收必须双签，下周开始执行。', todos: [] } }] } }) }
      return { stdout: JSON.stringify({ items: [{ message_id: 'om_one', chat_id: 'oc_chat', chat_type: 'group',
        create_time: String(Date.now()), sender: { id: 'ou_sender', name: '乙' }, body: { content: JSON.stringify({ text: '紧急事项，默认只读，上线前先检查权限。' }) } }] }) }
    },
    fetchFn: async (_, init) => {
      calls++
      const meeting = JSON.parse(String(init?.body)).messages[1].content.includes('feishu_meeting:')
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '发布验收', summary: '核对发布前提',
        priority: 'needs_you', suggested_action: '复核安排', confidence: 1,
        ground_truth_candidates: [{ kind: 'decision', text: meeting ? '上线需要双签' : '默认禁止写入', quote: meeting ? '验收必须双签' : '默认只读' }],
        task_candidates: [{ title: meeting ? '组织季度复核' : '检查读写权限', horizon: meeting ? 'long_term' : 'short_term',
          due_at: meeting ? '2027-02-01' : null }] }) } }] })
    }
  }), deactivate: workerMain.deactivate }, { host })
  try {
    const { config } = await worker.request('corvus.providers.get')
    await worker.request('corvus.providers.save', { config: { ...config, mode: 'byok', primary_profile_id: 'ollama' } })
    await worker.request('corvus.feishu.pollNow')
    const candidates = await worker.request('corvus.candidates.list', { status: 'proposed' })
    assert.equal(calls, 2)
    assert.equal(candidates.pending_count, 2)
    assert.deepEqual(candidates.items.map(c => c.source_kind).sort(), ['feishu_meeting', 'feishu_msg'])
    assert.ok(candidates.items.every(c => c.quote_verified))
    const tasks = await worker.request('corvus.tasks.list', { status: 'todo' })
    assert.deepEqual(tasks.items.map(t => [t.horizon, t.due_at]).sort(), [['long_term','2027-02-01'], ['short_term',null]])
    assert.equal((await worker.request('corvus.memories.list', {})).total, 0)
    assert.equal(host.callsOf('workspace.create').length, 0)
    assert.equal(host.callsOf('agent.launch').length, 0)
  } finally { await worker.deactivate(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('验收仅采纳显式勾选的同项目同账号候选，重复验收不会新增记忆', async () => {
  const dir = makeTempDir('corvus-review-candidates-')
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true, autoIndexEnabled: false })
  }, deactivate: workerMain.deactivate })
  try {
    const store = runtime.store!
    const { id } = store.tasks.create({ project_slug: 'p', title: '验收报告' })
    const { attempt_id, report_token } = store.tasks.start(id, 'codex')
    store.tasks.report(id, report_token, 'done', '已核实')
    const propose = (project_slug: string, text: string, external = false) => store.proposeCandidate({ project_slug, text, kind: 'fact',
      source_kind: external ? 'feishu_meeting' : 'codex', source_identity: external ? 'B' : null, origin_title: null })
    const selected = propose('p', '采用一致性读')
    const skipped = propose('p', '另一个设计约束')
    const other = propose('q', '另一项目的约束')
    const foreign = propose('p', '另一个账号的约束', true)
    const long = propose('p', 'a'.repeat(8191) + '😀' + '核实'.repeat(9000) + '最后一条意见')
    assert.ok(store.listCandidates({ project_slug: 'p' }, null).items.find(c => c.id === long.id)?.text_truncated)
    let full = ''
    for (let page = 0; ; page++) {
      const chunk = await worker.request('corvus.candidates.text', { project_slug: 'p', id: long.id, page })
      assert.ok(!/[\uD800-\uDBFF]$/.test(chunk.text))
      full += chunk.text
      if (!chunk.has_more) break
    }
    assert.equal(full, long.text)
    for (const c of [other, foreign]) await assert.rejects(worker.request('corvus.candidates.text', {
      project_slug: 'p', id: c.id, page: 0 }), /不可用/)
    const input = { task_id: id, expected_attempt_id: attempt_id, decision: 'accept' as const, adopt_candidate_ids: [selected.id] }
    await assert.rejects(worker.request('corvus.tasks.updateStatus', { id, status: 'done' }), /验收/)
    await assert.rejects(worker.request('corvus.tasks.review', { ...input, expected_attempt_id: 'old' }), /轮次/)
    for (const c of [other, foreign]) await assert.rejects(worker.request('corvus.tasks.review', {
      ...input, adopt_candidate_ids: [selected.id, c.id] }), /候选/)
    assert.equal(store.tasks.get(id).status, 'in_review')
    assert.equal(store.listMemories().length, 0)
    for (let i = 0; i < 2; i++) assert.equal((await worker.request('corvus.tasks.review', input)).status, 'done')
    assert.deepEqual(store.listMemories().map(m => [m.text, m.authority]), [[selected.text, 'user_decided']])
    assert.ok(store.listCandidates({ status: 'proposed' }, null).items.some(c => c.id === skipped.id))
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('打回先落盘意见并在前任工作区单次启动，工作区丢失或回执未知保留待输入', async () => {
  const dir = makeTempDir('corvus-review-rework-')
  let exists = true, unknown = false, working = false, launches = 0
  const host = mockHost({ results: {
    'project.list': { projects: [{ id: 'p', name: 'Repo', kind: 'git', path: dir, hostId: 'local' }], truncated: false },
    'workspace.list': () => ({ workspaces: exists ? [{ id: 'previous', projectId: 'p', project: 'Repo', kind: 'worktree', name: 'main',
      path: dir, branch: 'main', hostId: 'local' }] : [], truncated: false }),
    'agents.list': ({ workspaceId }: { workspaceId: string }) => {
      assert.equal(workspaceId, 'previous')
      const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trimEnd().split('\n').map(l => JSON.parse(l))
      assert.ok(lines.some(e => e.type === 'task.review' && e.payload.feedback === '补上回归'))
      const meta = { title: '', agent: 'codex', stateStartedAt: Date.now() }
      return { agents: [{ ...meta, terminalId: 'original', state: working ? 'working' : 'done' },
        { ...meta, terminalId: 'other', state: 'working' }] }
    },
    'agent.launch': (params: { workspaceId: string; prompt?: string }) => {
      const ledger = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
      assert.match(ledger, /"type":"task.review"/)
      assert.match(ledger, /补上回归/)
      assert.equal(params.workspaceId, 'previous')
      assert.match(params.prompt!, /补上回归/)
      launches++
      if (unknown) throw new Error('unknown receipt')
      return { terminalId: 'corrected' }
    }
  } })
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir: dir, autoIndexEnabled: false, disableMcp: true })
  }, deactivate: workerMain.deactivate }, { host })
  try {
    for (const mode of ['ok', 'working', 'removed', 'unknown']) {
      exists = mode !== 'removed'
      unknown = mode === 'unknown'
      working = mode === 'working'
      const tasks = runtime.store!.tasks
      const { id } = tasks.create({ project_slug: 'repo', title: '修正测试' })
      const { attempt_id, report_token } = tasks.start(id, 'codex')
      tasks.attach(id, attempt_id, 'previous', 'original')
      tasks.report(id, report_token, 'done', '上一轮结论')
      const input = { task_id: id, expected_attempt_id: attempt_id, decision: 'reject' as const, feedback: '补上回归' }
      const result = await Promise.allSettled([worker.request('corvus.tasks.review', input), worker.request('corvus.tasks.review', input)])
      assert.equal(result.filter(r => r.status === 'fulfilled').length, mode === 'ok' ? 1 : 0)
      if (working) assert.ok(result.some(r => r.status === 'rejected' && String(r.reason).includes('仍在执行')))
      const task = tasks.get(id)
      if (working) assert.match(task.latest_summary!, /前任 Agent 仍在执行/)
      assert.equal(task.review_feedback, '补上回归')
      assert.equal(task.status, mode === 'ok' ? 'in_progress' : 'needs_input')
      assert.equal(task.attempts.length, 2)
      assert.equal(task.attempts[1].ended, mode !== 'ok')
      assert.equal(launches, mode === 'unknown' ? 2 : 1)
      assert.equal(host.callsOf('workspace.create').length, 0)
    }
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Worker 重启的简报只发给实时登录用户，立即登记自发消息，侧栏刷新仅重算', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const { CorvusStore } = await import('./core/store')
  const { defaultDigestConfig } = await import('./digest/engine')
  const dir = makeTempDir('corvus-worker-digest-')
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, poll_meetings: false })
  fs.mkdirSync(path.join(dir, 'digest'))
  fs.writeFileSync(path.join(dir, 'digest/config.json'), JSON.stringify({ ...defaultDigestConfig(), slots: ['00:00'], timezone: 'UTC',
    feishu_self_dm: true, desktop_notify: false }))
  const initial = new CorvusStore(dir)
  for (const identity of ['ou_A', 'ou_B']) {
    const task = initial.tasks.create({ title: '核对-' + identity, project_slug: 'p', source_kind: 'feishu_msg', source_identity: identity })
    initial.tasks.setStatus(task.id, 'needs_input')
  }
  initial.close()
  let account = 'ou_A'
  const sends: string[][] = []
  const mount = () => mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true,
    autoIndexEnabled: false, feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: JSON.stringify({ user: { open_id: account, status: 'ready' } }) }
      if (args[1] === '+messages-send') {
        sends.push(args)
        return { stdout: '{"message_id":"om_digest"}' }
      }
      return { stdout: '{"messages":[]}' }
    } }), deactivate: workerMain.deactivate })
  let worker = await mount()
  try {
    assert.equal(sends.length, 1)
    const args = sends[0]
    assert.equal(args[args.indexOf('--user-id') + 1], 'ou_A')
    assert.match(args.join(' '), /核对-ou_A/)
    assert.ok(!args.join(' ').includes('ou_B'))
    const first = await worker.request('corvus.digest.get')
    const key = args[args.indexOf('--idempotency-key') + 1]
    assert.ok(key.startsWith('corvus-digest-') && key.endsWith(first.snapshot.content_fingerprint))
    assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'feishu/archive-state.json'), 'utf8')).self_sent_ids.includes('om_digest'))
    account = 'ou_B'
    assert.deepEqual((await worker.request('corvus.digest.refresh')).snapshot.needs_input.map(t => t.title), ['核对-ou_B'])
    account = 'ou_A'
    await worker.deactivate()
    worker = await mount()
    assert.equal(sends.length, 1)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('恢复验收逐条跳过丢弃、缺失和已采纳候选，身份查询与其余候选仍可用', async () => {
  const { CorvusStore } = await import('./core/store')
  const dir = makeTempDir('corvus-review-conflict-')
  const store = new CorvusStore(dir)
  const task = store.tasks.create({ project_slug: 'p', title: '需要核实' })
  const attempt = store.tasks.start(task.id, 'codex')
  store.tasks.report(task.id, attempt.report_token, 'done')
  const candidate = (text: string) => store.proposeCandidate({ text, kind: 'fact', project_slug: 'p', source_kind: 'codex',
    source_identity: null, origin_title: null }).id
  const first = candidate('第一条结论'), dismissed = candidate('第二条结论'), last = candidate('第三条结论')
  const ids = [first, dismissed, 'missing', last]
  await assert.rejects(async () => store.tasks.review({ task_id: task.id, expected_attempt_id: attempt.attempt_id,
    decision: 'accept', adopt_candidate_ids: ids }, () => {
    store.acceptCandidate({ id: first }, null)
    throw new Error('中断')
  }), /中断/)
  store.dismissCandidate(dismissed, null)
  store.close()
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir,
    autoIndexEnabled: false, disableMcp: true }), deactivate: workerMain.deactivate })
  try {
    assert.equal((await worker.request('corvus.tasks.get', { id: task.id })).status, 'done')
    for (let i = 0; i < 2; i++) assert.equal((await worker.request('corvus.candidates.list', {})).pending_count, 0)
    const memories = await worker.request('corvus.memories.list', { project_slug: 'p' })
    assert.deepEqual(memories.items.map(m => m.text).sort(), ['第一条结论','第三条结论'].sort())
    assert.equal((await worker.request('corvus.digest.refresh')).snapshot.counts.pending_candidates, 0)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

nodeTest('简报最后一次账号探测期间关闭投递生效，回流分诊等待消息回执登记', { timeout: 15_000 }, async t => {
  const { DigestEngine, defaultDigestConfig } = await import('./digest/engine')
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const ticks = t.mock.method(DigestEngine.prototype, 'tick')
  const dir = makeTempDir('corvus-digest-race-')
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, poll_meetings: false, whitelist_chats: [{ name: '回流', chat_id: 'oc_room', project_slug: 'p' }] })
  let auth = 0, holdAt = -1, sends = 0
  const gate = () => {
    let open!: () => void
    const promise = new Promise<void>(resolve => { open = resolve })
    return { open, promise }
  }
  let checking = gate(), resume = gate()
  const sending = gate(), receipt = gate()
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true,
    autoIndexEnabled: false, feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') {
        if (++auth === holdAt) { checking.open(); await resume.promise }
        return { stdout: '{"user":{"open_id":"ou_me","status":"ready"}}' }
      }
      if (args[1] === '+messages-send') {
        sends++
        sending.open()
        await receipt.promise
        return { stdout: '{"message_id":"om_digest_race"}' }
      }
      if (args[1] === '+chat-messages-list' && sends) return { stdout: JSON.stringify({ items: [{
        message_id: 'om_digest_race', chat_id: 'oc_room', chat_type: 'group', create_time: String(Date.now()),
        sender: { id: 'ou_me' }, body: { content: JSON.stringify({ text: '简报副本' }) }, mentions: [{ id: { open_id: 'ou_me' } }]
      }] }) }
      return { stdout: '{"items":[]}' }
    } }), deactivate: workerMain.deactivate })
  try {
    const engine = ticks.mock.calls[0].this as InstanceType<typeof DigestEngine>
    const config = { ...defaultDigestConfig(), timezone: 'UTC', slots: ['00:00'], feishu_self_dm: true, desktop_notify: false }
    const { id } = await worker.request('corvus.tasks.create', { title: '本地核查', project_slug: 'p' })
    await worker.request('corvus.tasks.updateStatus', { id, status: 'needs_input' })
    const now = Date.now()
    for (const flag of ['enabled', 'feishu_self_dm'] as const) {
      await worker.request('corvus.digest.saveConfig', config)
      checking = gate()
      resume = gate()
      holdAt = auth + 2
      const tick = engine.tick(now)
      await checking.promise
      await worker.request('corvus.digest.saveConfig', { ...config, [flag]: false })
      resume.open()
      await tick
      assert.equal(sends, 0)
      const pathState = path.join(dir, 'digest/state.json')
      assert.ok(!fs.existsSync(pathState) || !fs.readFileSync(pathState, 'utf8').includes('feishu_self_dm'))
    }
    await worker.request('corvus.digest.saveConfig', config)
    const tick = engine.tick(now + 86400_000)
    await sending.promise
    const poll = worker.request('corvus.feishu.pollNow')
    const stateFile = path.join(dir, 'feishu/archive-state.json')
    try {
      const queued = () => fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending_triage?.length
      for (let i = 0; i < 200 && !queued(); i++) await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(queued(), 1)
    } finally { receipt.open() }
    await tick
    assert.equal((await poll).triaged, 0)
    const archived = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.deepEqual(archived.self_sent_ids, ['om_digest_race'])
    assert.deepEqual(archived.pending_triage, [])
    assert.equal(sends, 1)
  } finally { resume.open(); receipt.open(); await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('分享群到 Panel、CLI 的闭环，强制实时身份、令牌、交互授权及轮次校验', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dataDir = makeTempDir('corvus-control-')
  new FeishuConfigStore(dataDir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    whitelist_chats: [{ chat_id: 'oc_feed', role: 'feed', name: '研读', project_slug: 'work' }],
    poll_meetings: false, poll_at_me: false, poll_dm: false, auto_level: 'auto-l2', auto_l2_acknowledged: true })
  let identity = 'A'
  const host = mockHost({ results: {
    'project.list': { projects: [{ id: 'project-p', name: 'p', kind: 'git', path: dataDir, hostId: 'local' },
      { id: 'empty-folder', name: 'empty-folder', kind: 'folder', path: path.join(dataDir,'empty-folder'), hostId: 'local' }], truncated: false },
    'workspace.list': { workspaces: [], truncated: false },
    'workspace.create': { workspaceId: 'ws-cli' },
    'agent.launch': { terminalId: 'term-cli' }
  } })
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const mount = () => mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir, autoIndexEnabled: false, mcpPort: 0, feishuExistsSyncFn: () => true,
      feishuExecFileFn: async (_,args) => ({ stdout: JSON.stringify(args[0] === 'auth' ? { user: { open_id: identity, status: 'ready' } } :
        { items: [{ message_id: 'om_feed', chat_id: 'oc_feed', chat_type: 'group', create_time: String(Date.now()), is_at_me: true,
          sender: { name: '乙', id: 'reader' }, body: { content: JSON.stringify({ text: '紧急 P0 看源码 https://github.com/test/project' }) } }] }) })
    })
  }, deactivate: workerMain.deactivate }, { host })
  let worker = await mount()
  let token = fs.readFileSync(path.join(dataDir,'.cli-token'),'utf8')
  const call = async (route: string, input?: object, headers: Record<string,string> = {}) => {
    const port = fs.readFileSync(path.join(dataDir,'mcp-port'),'utf8')
    const res = await fetchMcp('http://127.0.0.1:' + port + '/cli/' + route, { method: input ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers }, ...(input ? { body: JSON.stringify(input) } : {}) })
    return { status: res.status, value: await res.json() }
  }
  const confirm = async (action: string, id: string, fields: object = {}) => {
    const issued = await call('challenge',{ action, target_id: id, ...fields })
    assert.equal(issued.status,200)
    assert.equal(issued.value.confirm_code,undefined)
    const pending = await worker.request('corvus.cli.pending')
    assert.ok(pending.some(p => p.id === issued.value.id && p.summary.includes(id)))
    return worker.request('corvus.cli.confirm',{ id: issued.value.id })
  }
  try {
    assert.match(token,/^[0-9a-f]{64}$/)
    assert.equal(fs.statSync(path.join(dataDir,'.cli-token')).mode & 0o777,0o600)
    const port = fs.readFileSync(path.join(dataDir,'mcp-port'),'utf8')
    for (const headers of [{ Authorization: '' },{ Authorization: 'Bearer bad' },{ Origin: 'http://127.0.0.1:' + port },{ Origin: '' },{ Host: 'remote.test:' + port }] as Record<string,string>[])
      assert.equal((await call('feed',undefined,headers)).status,403)
    await worker.request('corvus.feishu.pollNow')
    const item = (await call('feed?grade=P1&limit=2')).value.items[0]
    assert.equal(item.mention_count,1)
    assert.equal((await worker.request('corvus.feishu.get')).triage.length,0)
    assert.equal((await call('digest')).value.counts.needs_input,0)
    assert.equal((await call('feed/promote',{ id: item.id })).status,400)
    const first = await confirm('feed.promote',item.id)
    identity = 'B'
    assert.equal((await call('feed')).value.items.length,0)
    assert.equal((await call('feed/promote',{ id: item.id, confirm_code: first })).status,400)
    identity = 'A'
    const code = await confirm('feed.promote',item.id)
    assert.equal((await call('feed/promote',{ id: item.id, confirm_code: code })).status,200)
    assert.equal((await call('feed/promote',{ id: item.id, confirm_code: code })).status,400)
    const snapshot = (await call('digest')).value
    assert.equal(snapshot.learning_digest.p0_pending_count,1)
    assert.equal((await call('tasks?task_kind=work')).value.total,0)
    assert.equal((await call('tasks?task_kind=learning&project_slug=personal&status=todo')).value.total,1)
    assert.equal(host.callsOf('workspace.create').length,0)
    const store = runtime.store!
    const work = store.tasks.create({ project_slug: 'p', title: '源码变更', source_kind: 'feishu_msg', source_identity: 'A' })
    const attempt = store.tasks.start(work.id,'codex')
    store.tasks.report(work.id,attempt.report_token,'done','等待验收')
    const review = { task_id: work.id, expected_attempt_id: attempt.attempt_id, decision: 'accept' }
    const stale = await confirm('task.review',work.id)
    assert.equal((await call('tasks/review',{ ...review, expected_attempt_id: 'old', confirm_code: stale })).status,400)
    assert.equal(store.tasks.get(work.id).status,'in_review')
    const candidate = store.proposeCandidate({ project_slug: 'p', source_identity: 'A', source_kind: 'feishu_msg',
      origin_title: '研讨', text: '固定验收口径', kind: 'decision' })
    const swapped = await confirm('task.review',work.id)
    assert.equal((await call('tasks/review',{ ...review, confirm_code: swapped, adopt_candidate_ids: [candidate.id] })).status,400)
    assert.equal(store.tasks.get(work.id).status,'in_review')
    const valid = await confirm('task.review',work.id,{ adopt_candidate_ids: [candidate.id] })
    const approved = { ...review, confirm_code: valid, adopt_candidate_ids: [candidate.id] }
    assert.equal((await call('tasks/review',approved)).status,200)
    assert.equal((await call('tasks/review',approved)).status,400)
    const log = fs.readFileSync(path.join(dataDir,'events.jsonl'),'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(log.some(e => e.type === 'task.review' && e.actor === 'cli'))
    assert.ok(log.some(e => e.type === 'candidate.accept' && e.actor === 'cli'))
    assert.equal((await call('candidates?status=accepted&project_slug=p')).value.total,1)
    const edit = store.proposeCandidate({ project_slug: 'p', source_identity: 'A', source_kind: 'feishu_msg',
      origin_title: '评审', text: '上线前确认发布者', kind: 'decision' })
    const fields = { project_slug: 'p', text: '上线前须核对发布者与验收人' }
    const beforeEdit = await confirm('candidate.accept', edit.id, fields)
    store['candidates'].propose({ ...edit, text: '另一次评审的原始结论', kind: 'pitfall' })
    assert.equal((await call('candidates/accept', { ...fields, id: edit.id, confirm_code: beforeEdit })).status,400)
    assert.equal(store.reviewCandidate(edit.id,'A')?.status,'proposed')
    const acceptCode = await confirm('candidate.accept', edit.id, fields)
    const accepted = await call('candidates/accept', { ...fields, id: edit.id, confirm_code: acceptCode })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.value.text, fields.text)
    const dispatchable = store.tasks.create({ project_slug: null, title: '检查变更', source_kind: 'feishu_msg', source_identity: 'A' })
    const oldCode = await confirm('task.dispatch',dispatchable.id, { project_slug: 'p' })
    store.tasks.update(dispatchable.id, { description: '变更后的派发内容' })
    assert.equal((await call('tasks/dispatch',{ id: dispatchable.id, project_slug: 'p', confirm_code: oldCode })).status,400)
    assert.equal(host.callsOf('agent.launch').length,0)
    const unavailable = await confirm('task.dispatch', dispatchable.id, { project_slug: 'empty-folder' })
    assert.equal((await call('tasks/dispatch', { id: dispatchable.id, project_slug: 'empty-folder', confirm_code: unavailable })).status,400)
    assert.equal(store.tasks.get(dispatchable.id).project_slug,null)
    assert.equal(store.tasks.get(dispatchable.id).attempts.length,0)
    const dispatch = { id: dispatchable.id, project_slug: 'p', agent: 'claude',
      confirm_code: await confirm('task.dispatch', dispatchable.id, { agent: 'claude', project_slug: 'p' }) }
    const launched = await call('tasks/dispatch', dispatch)
    assert.equal(launched.status, 200)
    assert.equal(launched.value.terminal_id, 'term-cli')
    assert.equal(store.tasks.get(dispatchable.id).project_slug,'p')
    assert.equal((await call('tasks/dispatch', dispatch)).status, 400)
    assert.equal(host.callsOf('agent.launch').length, 1)
    const other = store.proposeCandidate({ project_slug: 'p', source_identity: 'A', source_kind: 'feishu_msg',
      origin_title: '会议', text: '核对任务分派人', kind: 'decision' })
    const conflict = store.tasks.create({ title: '预检失败', project_slug: null, source_identity: 'A', source_kind: 'feishu_msg', source_triage_id: 'missing-triage' })
    const projectCode = await confirm('task.dispatch', conflict.id, { project_slug: 'p' })
    assert.equal((await call('tasks/dispatch', { id: conflict.id, project_slug: 'p', confirm_code: projectCode })).status,400)
    assert.equal(store.tasks.get(conflict.id).project_slug,null)
    assert.equal(store.tasks.get(conflict.id).attempts.length,0)
    for (const route of ['tasks','candidates']) {
      const seen = new Set()
      let offset: number | null = 0
      do {
        const page: { items: { id: string }[]; next_offset: number | null; has_more: boolean; total: number } =
          (await call(route + '?limit=1&offset=' + offset)).value
        assert.equal(page.items.length,1)
        assert.ok(!seen.has(page.items[0].id))
        seen.add(page.items[0].id)
        offset = page.next_offset
        assert.equal(offset !== null,page.has_more)
        if (!page.has_more) assert.equal(seen.size,page.total)
      } while (offset !== null)
      assert.equal((await call(route + '?offset=-1')).status,400)
    }
    const lost = await confirm('candidate.dismiss',other.id)
    const marker = path.join(dataDir,'mcp-instance')
    const firstInstance = fs.readFileSync(marker,'utf8')
    assert.equal(fs.statSync(marker).mode & 0o777,0o600)
    await worker.deactivate()
    assert.ok(!fs.existsSync(marker) && !fs.existsSync(path.join(dataDir,'mcp-port')))
    worker = await mount()
    assert.notEqual(fs.readFileSync(marker,'utf8'),firstInstance)
    assert.equal((await call('feed')).status,403)
    const nextToken = fs.readFileSync(path.join(dataDir,'.cli-token'),'utf8')
    assert.notEqual(nextToken,token)
    token = nextToken
    assert.equal((await call('candidates/dismiss',{ id: other.id, confirm_code: lost })).status,400)
    assert.equal((await call('candidates/dismiss',{ id: other.id, confirm_code: await confirm('candidate.dismiss',other.id) })).status,200)
    assert.equal((await call('tasks?task_kind=work&status=done')).value.total,1)
    assert.equal((await call('feed?grade=P0')).value.items.length,1)
    await worker.deactivate()
    fs.writeFileSync(path.join(dataDir,'.cli-token'),'corrupt')
    worker = await mount()
    assert.equal((await call('tasks')).status,404)
    const status = await fetchMcp('http://127.0.0.1:' + fs.readFileSync(path.join(dataDir,'mcp-port'),'utf8') + '/health', { method: 'GET', headers: {} })
    assert.equal((await status.json()).server,'corvus-memory')
    assert.equal(runtime.store!.tasks.get(work.id).status,'done')
    await worker.deactivate()
    const tokenFile = path.join(dataDir,'.cli-token')
    fs.writeFileSync(tokenFile, nextToken)
    fs.chmodSync(tokenFile,0)
    worker = await mount()
    assert.equal((await call('tasks')).status,404)
    assert.ok((await worker.request('corvus.bootstrap')).status.mcp_running)
  } finally { await worker.deactivate(); fs.rmSync(dataDir,{ recursive: true, force: true }) }
})

nodeTest('分享群模型只接收当前账号的个人记忆，分享队列失败不影响同轮工作群分诊', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dataDir = makeTempDir('corvus-feed-isolation-')
  const cfg = { ...createDefaultFeishuConfig(), mode: 'lark-cli' as const, lark_cli_path: '/mock',
    poll_at_me: false, poll_dm: false, poll_meetings: false,
    whitelist_chats: [{ chat_id: 'oc_feed', role: 'feed' as const, name: '研读', project_slug: null },
      { chat_id: 'oc_work', name: '工作', project_slug: 'work' }] }
  new FeishuConfigStore(dataDir).saveConfig(cfg)
  let identity = 'A', round = 0
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const inputs: string[][] = []
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir, disableMcp: true, autoIndexEnabled: false,
      feishuExistsSyncFn: () => true, feishuExecFileFn: async (_,args) => {
        if (args[0] === 'auth') return { stdout: JSON.stringify({ user: { open_id: identity, status: 'ready' } }) }
        const feed = args.includes('oc_feed')
        return { stdout: JSON.stringify({ items: [{ message_id: 'om_' + (feed ? 'f' : 'w') + round,
          chat_id: feed ? 'oc_feed' : 'oc_work', chat_type: 'group', create_time: String(Date.now()), is_at_me: true,
          sender: { id: 'reader', name: '同学' }, body: { content: JSON.stringify({ text: feed ?
            '分享 https://github.com/example/' + round : '请今天处理发布前核验 ' + round }) } }] }) }
      }, fetchFn: async (_,init) => {
        const prompt = JSON.parse(String(init?.body)).messages
        if (prompt[0].content.includes('个人研读分级')) {
          inputs.push(JSON.parse(prompt[1].content).principles)
          return Response.json({ choices: [{ message: { content: JSON.stringify({ grade: 'P1', title: '研读', estimated_minutes: 5,
            why_relevant: '参考', summary_bullets: [], needs_translation: false }) } }] })
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '核验', summary: '待复核',
          priority: 'needs_you', suggested_action: '检查', confidence: 1 }) } }] })
      } })
  }, deactivate: workerMain.deactivate })
  try {
    for (const account of ['A','B']) {
      const candidate = runtime.store!.proposeCandidate({ project_slug: 'personal', source_kind: 'feishu_msg', source_identity: account,
        text: account + '专属个人原则', kind: 'decision', origin_title: null })
      runtime.store!.acceptCandidate({ id: candidate.id },account)
    }
    const { config } = await worker.request('corvus.providers.get')
    await worker.request('corvus.providers.save', { config: { ...config, mode: 'byok', primary_profile_id: 'ollama' } })
    for (identity of ['A','B']) {
      round++
      await worker.request('corvus.feishu.pollNow')
      assert.deepEqual(inputs.at(-1),[identity + '专属个人原则'])
    }
    const stateFile = path.join(dataDir, 'feishu', 'feed', 'archive-state.json')
    const healthy = fs.readFileSync(stateFile)
    fs.writeFileSync(stateFile,'损坏的队列')
    round++
    const result = await worker.request('corvus.feishu.pollNow')
    assert.equal(result.triaged,1)
    fs.writeFileSync(stateFile,healthy)
    const retry = await worker.request('corvus.feishu.pollNow')
    assert.equal(retry.triaged,0)
    assert.equal(runtime.store!.listFeed('B').length,2)
  } finally { await worker.deactivate(); fs.rmSync(dataDir,{ recursive: true, force: true }) }
})

test('先打回再验收只记一份待拍板教训，重复验收及普通任务不增加候选', async () => {
  const dir = makeTempDir('corvus-ratchet-')
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true, autoIndexEnabled: false })
  }, deactivate: workerMain.deactivate })
  try {
    const store = runtime.store!
    for (const rejected of [false,true]) {
      const { id } = store.tasks.create({ project_slug: 'p', title: '核查缓存失效条件' })
      let attempt = store.tasks.start(id,'codex')
      store.tasks.report(id,attempt.report_token,'done','核查完毕')
      if (rejected) {
        await worker.request('corvus.tasks.review',{ task_id: id, expected_attempt_id: attempt.attempt_id, decision: 'reject', feedback: '补上跨账号回归' })
        attempt = store.tasks.start(id,'codex',attempt.attempt_id)
        store.tasks.report(id,attempt.report_token,'done','已验证账号切换')
      }
      const input = { task_id: id, expected_attempt_id: attempt.attempt_id, decision: 'accept' as const }
      assert.equal((await worker.request('corvus.tasks.review',input)).status,'done')
      const pool = store.listCandidates({},null)
      assert.equal(pool.total, Number(rejected))
      if (rejected) {
        const row = pool.items[0]
        assert.deepEqual([row.origin_title,row.source_kind,row.status],['错误棘轮 · 打回教训','manual','proposed'])
        assert.match(row.text,/补上跨账号回归/)
        store.dismissCandidate(row.id,null)
        await worker.request('corvus.tasks.review', input)
        const third = store.tasks.start(id, 'codex', attempt.attempt_id)
        store.tasks.report(id, third.report_token, 'done', '后来单独交付')
        await worker.request('corvus.tasks.review', { ...input, expected_attempt_id: third.attempt_id })
        assert.deepEqual([...store.tasks.acceptedRework()].map(l => l.attempt_id), [attempt.attempt_id])
        assert.equal(store.listCandidates({},null).total,1)
      }
      assert.equal(store.listMemories().length,0)
    }
    assert.equal((await worker.request('corvus.guardrails.rollover',{ project_slug: 'p', used_tokens: 250000, context_window: 800000 })).rollover_due,true)
  } finally { await worker.deactivate(); fs.rmSync(dir,{ recursive:true,force:true }) }
})

test('非白名单 /c 经 Worker 轮询只生成待审草稿，切号后列表和详情都不可见', async () => {
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const dir = makeTempDir('corvus-any-chat-')
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode:'lark-cli', lark_cli_path:'/mock',
    poll_meetings:false, poll_dm:false, poll_at_me:false })
  const ts = String(Date.now()-5000)
  const raw = (id: string, sender: string, text: string) => ({ message_id:id, chat_id:'oc_other', chat_type:'group',
    sender:{ id:sender, sender_type:'user' }, create_time:id === 'om_before' ? String(Number(ts)-1000) : ts, body:{ content:JSON.stringify({ text }) } })
  const calls: string[][] = []
  let identity = 'A'
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api,{ dataDir:dir, autoIndexEnabled:false, disableMcp:true,
    feishuExistsSyncFn:() => true, feishuExecFileFn: async (_,args) => {
      calls.push(args)
      if (args[0] === 'auth') return { stdout:JSON.stringify({ user:{ status:'ready',open_id:identity } }) }
      return { stdout:JSON.stringify({ items: args.includes('+messages-search') ?
        [raw('om_trigger','A','/c 回复进展'),raw('om_others','B','/c 别人的请求'),raw('om_text','A','日常消息')] :
        [raw('om_before','B','明天验收')] }) }
    } }), deactivate:workerMain.deactivate })
  try {
    await worker.request('corvus.feishu.pollNow')
    await worker.request('corvus.feishu.pollNow')
    const state = await worker.request('corvus.feishu.get')
    assert.equal(state.outbound.length,1)
    assert.equal(state.triage.length,0)
    const item = state.outbound[0]
    assert.equal(item.reply_to_message_id,'om_trigger')
    assert.match(item.content,/明天验收/)
    assert.equal(item.status,'pending')
    assert.ok(calls.some(a => a.includes('--sender') && a.includes('A')))
    assert.ok(calls.every(a => !a.some(v => ['+messages-send','+messages-reply'].includes(v))))
    identity = 'B'
    assert.equal((await worker.request('corvus.feishu.get')).outbound.length,0)
    await assert.rejects(worker.request('corvus.feishu.getOutbound',{ outbound_id:item.id }))
    await assert.rejects(worker.request('corvus.feishu.editOutbound',{ outbound_id:item.id,expected_version:0,content:'其他人' }))
  } finally { await worker.deactivate(); fs.rmSync(dir,{ recursive:true,force:true }) }
})

test('task_report 的问题经过账号核验进入任务卡，CLI 短码采用后只记录一次答复', async () => {
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const dir = makeTempDir('corvus-delegate-cli-')
  const host = mockHost()
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode:'lark-cli', lark_cli_path:'/mock',poll_meetings:false })
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  let account = 'A'
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir:dir, autoIndexEnabled:false, mcpPort:0,
      feishuExistsSyncFn:() => true, feishuExecFileFn:async (_,args) => ({ stdout:JSON.stringify(
        args[0] === 'auth' ? { user:{ status:'ready',open_id:account } } : { items:[] }) }) })
  }, deactivate:workerMain.deactivate },{ host })
  try {
    const store = runtime.store!
    const task = store.tasks.create({ project_slug:'p',title:'编译',source_kind:'feishu_msg',source_identity:'A' })
    store.createMemoryFromPanel({ project_slug:'p',kind:'fact',text:'构建命令使用 npm run build。' },undefined,'panel','A')
    const attempt = store.tasks.start(task.id,'codex')
    const { status } = await worker.request('corvus.bootstrap')
    const report = await fetchMcp(status.mcp_url,{ method:'POST',headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0',id:1,method:'tools/call',params:{ name:'task_report',
        arguments:{ task_id:task.id,report_token:attempt.report_token,status:'needs_input',next_step:'构建命令是什么？' } } }) })
    assert.equal((await report.json()).result.structuredContent.status,'needs_input')
    const token = fs.readFileSync(path.join(dir,'.cli-token'),'utf8')
    const call = async (route: string, body?: object) => fetchMcp(new URL('/cli/'+route,status.mcp_url).href,{
      method:body ? 'POST':'GET',headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+token },
      body:body && JSON.stringify(body) })
    const guard = await (await call('guardrails')).json()
    const p = guard.proposals[0]
    assert.equal(guard.mode,'suggest_only')
    assert.equal(p.status,'pending')
    assert.equal((await worker.request('corvus.digest.get')).snapshot.delegate_proposals[0].id,p.id)
    account = 'B'
    assert.deepEqual((await (await call('guardrails')).json()).proposals,[])
    account = 'A'
    const challenge = await (await call('challenge',{ action:'delegate.apply',target_id:p.id })).json()
    const confirm_code = await worker.request('corvus.cli.confirm',{ id:challenge.id })
    assert.equal((await (await call('delegate/apply',{ id:p.id,confirm_code })).json()).status, 'applied')
    const receipt = (await worker.request('corvus.tasks.get', { id:task.id })).delegate_receipt!
    assert.deepEqual([receipt.answer, receipt.task_id, receipt.attempt_id], [p.answer,task.id,attempt.attempt_id])
    const poll = async () => (await (await fetchMcp(status.mcp_url, { method:'POST', headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0',id:2,method:'tools/call',params:{ name:'task_report',
        arguments:{ task_id:task.id,report_token:attempt.report_token,receipt_only:true } } }) })).json())
    assert.deepEqual((await poll()).result.structuredContent.delegate_receipt, receipt)
    account = 'B'
    assert.ok(!JSON.stringify(await poll()).includes('npm run build'))
    account = 'A'
    assert.equal((await call('delegate/apply',{ id:p.id,confirm_code })).status,400)
    assert.equal((await (await call('guardrails')).json()).proposals[0].actor,'cli')
    store.tasks.start(task.id,'codex',attempt.attempt_id)
    const handoff = await worker.request('corvus.tasks.get',{ id:task.id })
    assert.equal(handoff.delegate_receipt,undefined)
    assert.deepEqual(handoff.attempts[0].delegate_receipt,receipt)
    assert.match(JSON.stringify(await poll()),/expired report token/)
    for (const expected of ['cancelled','escalated'] as const) {
      const next = store.tasks.create({ project_slug:'p',title:'重新编译',source_identity:'A' })
      const round = store.tasks.start(next.id,'codex')
      await fetchMcp(status.mcp_url,{ method:'POST',headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ jsonrpc:'2.0',id:3,method:'tools/call',params:{ name:'task_report',
          arguments:{ task_id:next.id,report_token:round.report_token,status:'needs_input',next_step:'构建命令是什么？' } } }) })
      const pending = (await (await call('guardrails')).json()).proposals[0]
      const text = expected === 'escalated' ? '执行生产部署' : undefined
      const c = await (await call('challenge',{ action:'delegate.apply',target_id:pending.id,text })).json()
      const code = await worker.request('corvus.cli.confirm',{ id:c.id })
      if (expected === 'cancelled') store.tasks.setStatus(next.id,'archived')
      const response = await (await call('delegate/apply',{ id:pending.id,confirm_code:code,text })).json()
      assert.equal(response.status,expected)
      assert.equal(store.tasks.get(next.id).delegate_receipt,undefined)
    }
    assert.equal(host.callsOf('agent.launch').length,0)
  } finally { await worker.deactivate(); fs.rmSync(dir,{ recursive:true,force:true }) }
})

test('账号探测失败时任务、人工记忆和 memory_commit 均拒写，disabled 才能创建共享数据', async () => {
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const dir = makeTempDir('corvus-write-identity-')
  const configs = new FeishuConfigStore(dir)
  const defaults = createDefaultFeishuConfig()
  configs.saveConfig({ ...defaults, mode:'lark-cli', lark_cli_path:'/mock' })
  let runtime!: Awaited<ReturnType<typeof workerMain.startWorkerRuntime>>
  const worker = await mountWorker({ default: async api => {
    runtime = await workerMain.startWorkerRuntime(api, { dataDir:dir,autoIndexEnabled:false,mcpPort:0,
      feishuExistsSyncFn:() => true, feishuExecFileFn: async () => { throw new Error('登录已失效') } })
  }, deactivate:workerMain.deactivate })
  try {
    const { status } = await worker.request('corvus.bootstrap')
    const fields = { project_slug:'p',kind:'fact' as const,text:'本地测试环境使用指定端口' }
    const commit = async () => (await (await fetchMcp(status.mcp_url,{ method:'POST',headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call',params:{ name:'memory_commit',arguments:fields } }) })).json())
    for (const mode of ['lark-cli','app-ws'] as const) {
      configs.saveConfig({ ...defaults, mode, lark_cli_path:'/mock',app_id:'' })
      await assert.rejects(worker.request('corvus.tasks.create',{ project_slug:'p',title:'创建任务' }),/恢复登录/)
      await assert.rejects(worker.request('corvus.memories.create',fields),/恢复登录/)
      assert.match(JSON.stringify(await commit()),/恢复登录/)
      assert.deepEqual(runtime.store!.listMemories(),[])
      assert.equal(runtime.store!.tasks.list().total,0)
    }
    configs.saveConfig(defaults)
    assert.equal((await worker.request('corvus.tasks.create',{ project_slug:'p',title:'本地任务' })).source_identity,null)
    assert.equal((await commit()).result.structuredContent.item.source_identity,null)
    assert.equal((await worker.request('corvus.memories.create',{ ...fields,text:'第二条本地规则' })).item.source_identity,null)
  } finally { await worker.deactivate(); fs.rmSync(dir,{ recursive:true,force:true }) }
})

test('单条 /c 前文超时后同轮仍提交游标、归档分诊、采集会议并为其他触发生成草稿', async () => {
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const dir = makeTempDir('corvus-poll-isolation-')
  const calls: string[][] = []
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode:'lark-cli',lark_cli_path:'/mock',
    poll_meetings:true, poll_at_me:false, poll_dm:false, whitelist_chats:[{ chat_id:'oc_work',name:'工作群',project_slug:'p' }] })
  const time = Date.now()-5000
  const raw = (chat_id: string, id: string, text: string, sender: string) => ({ chat_id, message_id:id, chat_type:'group',
    sender:{ id:sender,sender_type:'user' }, create_time:time,content:text,is_at_me:sender === 'other' })
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir:dir,disableMcp:true,
    autoIndexEnabled:false,feishuExistsSyncFn:()=>true,feishuExecFileFn:async (_,args) => {
      calls.push(args)
      if (args[0] === 'auth') return { stdout: JSON.stringify({ user:{ status:'ready',open_id:'A' } }) }
      if (args[1] === '+chat-messages-list' && args.includes('oc_bad')) throw new Error('临时超时')
      const messages = args.includes('--sender') ? [raw('oc_bad','om_bad','/c 帮我回复','A'),raw('oc_good','om_good','/c 回复排期','A')] :
        args[1] === '+chat-messages-list' && args.includes('oc_work') ? [raw('oc_work','om_work','服务异常，请检查','other')] : []
      return { stdout: JSON.stringify({ items:messages }) }
    } }), deactivate:workerMain.deactivate })
  try {
    const result = await worker.request('corvus.feishu.pollNow')
    assert.equal(result.archived,1)
    assert.equal(result.triaged,1)
    assert.ok(calls.some(a => a[0] === 'minutes' && a[1] === '+search'))
    const state = await worker.request('corvus.feishu.get')
    assert.deepEqual(state.outbound.map(r => r.target_id), ['om_good'])
    const [retry] = JSON.parse(fs.readFileSync(path.join(dir,'feishu/slash-retries.json'),'utf8'))
    assert.deepEqual([retry.identity,retry.message.message_id,retry.failures],['A','om_bad',1])
    assert.ok(retry.retry_at > Date.now())
    const cursors = fs.readFileSync(path.join(dir,'feishu/cli-cursors.json'),'utf8')
    assert.match(cursors,/om_bad/)
    assert.match(cursors,/om_work/)
  } finally { await worker.deactivate(); fs.rmSync(dir,{ recursive:true,force:true }) }
})

nodeTest('Frontier 从话题预研、本人私聊报告与二次确认，到唯一发送审计和完成通知', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Math.floor(Date.now() / 30000) * 30000 + 15000 })
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const dir = makeTempDir('corvus-frontier-l2-')
  const notifications: Array<{ title: string; body?: string }> = []
  const launched: Array<{ workspaceId: string; agent: string; prompt?: string }> = []
  let pollTurn = 0
  let account = 'A', profile = 'primary', commandNo = 0
  const sessions = path.join(dir, 'sessions')
  fs.mkdirSync(sessions)
  const calls: string[] = []
  let duringMeta: (() => Promise<void>) | undefined
  let pairSender: string | null = 'A', pairMembers = ['A']
  let control: { message_id:string; text:string; parent_id?:string; ts:number } | undefined
  const sends: { id:string; content:string; target:string }[] = []

  new FeishuConfigStore(dir).saveConfig({
    ...createDefaultFeishuConfig(),
    mode: 'lark-cli',
    lark_cli_path: '/mock',
    remote_report_self_dm: true,
    poll_meetings: false,
    poll_at_me: false,
    poll_dm: false,
    notify_on_triage: false,
    auto_level: 'auto-l2',
    auto_l2_acknowledged: true,
    auto_l2_agent: 'antigravity',
    auto_l2_target_workspace: 'folder:bot-ws',
    auto_l2_min_confidence: 0.85,
    auto_l2_max_per_hour: 5,
    whitelist_chats: [{ chat_id: 'oc_work', name: '研发群', project_slug: 'demo' }]
  })

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'folder:bot-ws', kind: 'folder', name: 'assistant', project: 'assistant', projectId: 'proj-bot', path: '/Users/dev/.orca/bots/assistant', branch: '', hostId: 'local' }],
        truncated: false
      },
      'project.list': { projects: [], truncated: false },
      'agent.launch': (params: { workspaceId: string; agent: string; prompt?: string }) => {
        launched.push(params)
        return { terminalId: `term-bot-${launched.length}` }
      },
      'agent.resume': { terminalId: 'term-bot-1', started: true },
      'notifications.show': (params: { title: string; body?: string }) => {
        notifications.push(params)
        return { delivered: true }
      }
    }
  })

  const mockFetch: typeof fetch = async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify(pollTurn !== 2 ? {
          priority: 'needs_you',
          title: '核查接口超时日志',
          summary: '同事 @你 询问接口超时原因，需要查日志',
          suggested_action: '查日志定位超时点',
          confidence: 0.92,
          plan_steps: ['查日志'],
          recommended_agent: 'antigravity',
          ground_truth_candidates: [],
          task_candidates: [{ title: '排查接口超时', horizon: 'short_term', priority: 'high', due_at: null, plan_steps: ['查日志'] }]
        } : {
          priority: 'needs_you',
          title: 'P0 线上故障报警',
          summary: '核心下单链路报错，请立即介入',
          suggested_action: '立即排查故障',
          confidence: 0.95,
          plan_steps: ['立即排查'],
          recommended_agent: 'antigravity',
          ground_truth_candidates: [],
          task_candidates: []
        })
      }
    }],
    usage: { prompt_tokens: 100, completion_tokens: 50 }
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const worker = await mountWorker({
    default: api => workerMain.startWorkerRuntime(api, {
      dataDir: dir,
      mcpPort: 0,
      autoIndexEnabled: false,
      fetchFn: mockFetch,
      codexSessionsDir: sessions, codexArchivedDir: path.join(dir, 'archive'), antigravityBrainDir: path.join(dir, 'brain'),
      claudeProjectsDir: path.join(dir, 'claude'), piSessionsDir: path.join(dir, 'pi'), notesDir: path.join(dir, 'notes'),
      feishuExistsSyncFn: () => true,
      feishuExecFileFn: async (_, args) => {
        const pinned = args[0] === '--profile' ? args[1] : null
        if (pinned) args = args.slice(2)
        calls.push(args[0] === 'api' ? args[2] : args[1])
        if (args[0] === 'auth') return { stdout: JSON.stringify({ profile, user: { status: 'ready', open_id: account } }) }
        if (args[0] === 'api' || args[1] === '+messages-send') assert.equal(pinned, 'primary')
        if (args[1] === '+messages-send') {
          const id = 'om_sent_' + sends.length
          sends.push({ id, content:JSON.parse(args[args.indexOf('--content')+1]).text,
            target:args[args.indexOf(args.includes('--chat-id') ? '--chat-id' : '--user-id')+1] })
          return { stdout:JSON.stringify({message_id:id}) }
        }
        if (args[1] === '+messages-reply') {
          assert.equal(pinned, 'primary')
          return { stdout: JSON.stringify({ message_id: 'om_reply' }) }
        }
        if (args[0] === 'api' && args[2].endsWith('/om_normal_1')) {
          await duringMeta?.()
          return { stdout: JSON.stringify({ items: [{ message_id: 'om_normal_1', chat_id: 'oc_work' }] }) }
        }
        if (args[0] === 'api' && args[2] !== '/open-apis/im/v1/messages') return {stdout:JSON.stringify({items:[{message_id:args[2].split('/').at(-1), chat_id:'oc_self',chat_type:'p2p',sender:{id:pairSender},member_ids:pairMembers}]})}
        if (args[1] === '+chat-list' || args[1] === '+chat-search') return {stdout:JSON.stringify({items:[{chat_id:'oc_self'}, {chat_id:'oc_work'}]})}
        const selfRow = control && { ...control, sender_id:'A',sender_type:'user',msg_type:'text',chat_type:'p2p',chat_id:'oc_self',
          create_time:control.ts }
        if (args[1] === '+messages-search' && selfRow) return {stdout:JSON.stringify({items:[selfRow,
          {...selfRow,message_id:'om_slash',text:'/c 不得生成草稿'}]})}
        if (args[0] === 'api' && args[2] === '/open-apis/im/v1/messages') return {stdout:JSON.stringify({items:selfRow ? [
          {...selfRow,chat_id:'oc_other',message_id:'om_wrong_chat'}, {...selfRow,sender_id:'other',message_id:'om_wrong_sender'},
          {...selfRow,chat_type:'group',message_id:'om_group'}, selfRow] : []})}
        if (args[1] === '+chat-messages-list') {
          const msg = pollTurn === 1
            ? { chat_id: 'oc_work', message_id: 'om_normal_1', chat_type: 'group', sender: { id: 'other', name: '张三', sender_type: 'user' }, create_time: String(Date.now() - 2000), body: { content: JSON.stringify({ text: '@值班同学 这个接口为什么超时' }) }, mentions: [{ id: { open_id: 'A' } }] }
            : { chat_id: 'oc_work', message_id: 'om_urgent_2', chat_type: 'group', sender: { id: 'other', name: '李四', sender_type: 'user' }, create_time: String(Date.now()), body: { content: JSON.stringify({ text: '@值班同学 P0 故障下单报错' }) }, mentions: [{ id: { open_id: 'A' } }] }
          if (pollTurn === 3) {
            msg.create_time = String(Date.now() - 1000)
            msg.message_id = 'om_follow'
            msg.body.content = JSON.stringify({ text: '@值班同学 超时 Trace 新证据' })
          }
          return { stdout: JSON.stringify({ items: [msg], has_more: false }) }
        }
        return { stdout: JSON.stringify({ items: [], has_more: false }) }
      }
    }),
    deactivate: workerMain.deactivate
  }, { host })

  try {
    const { config: provCfg } = await worker.request('corvus.providers.get')
    await worker.request('corvus.providers.save', { config: { ...provCfg, mode: 'byok', primary_profile_id: 'ollama' } })

    profile = ''
    await assert.rejects(worker.request('corvus.feishu.remotePair'), /profile.*桌面面板/)
    assert.equal(sends.length, 0)
    profile = 'primary'
    await worker.request('corvus.feishu.test')
    const { item: queuedBeforePair } = await worker.request('corvus.feishu.proposeOutbound', { kind: 'send_message',
      target_type: 'chat_id', target_id: 'oc_self', content: '配对前已入队' })
    const protectedReply = { kind: 'reply_message' as const, target_type: 'message_id' as const, target_id: 'om_sent_0', content: '配对前的回复' }
    const queuedReply = (await worker.request('corvus.feishu.proposeOutbound', protectedReply)).item
    const firstPair = worker.request('corvus.feishu.remotePair', { expected_binding_id: null })
    const stalePair = assert.rejects(worker.request('corvus.feishu.remotePair', { expected_binding_id: null }),
      { code: 'conflict', message: '配对状态已变更，请刷新后再操作' })
    const [pair] = await Promise.all([firstPair, stalePair])
    assert.equal(sends.length, 1)
    assert.equal(new FeishuConfigStore(dir).loadConfig().remote_binding?.binding_id, pair.binding.binding_id)
    assert.equal(host.data().secrets[pair.binding.totp_secret_key], pair.secret_base32)
    await assert.rejects(worker.request('corvus.feishu.resolveOutbound', {
      action: 'approve', outbound_id: queuedBeforePair.id, expected_version: 0 }), /远控私聊/)
    assert.equal((await worker.request('corvus.feishu.getOutbound', { outbound_id: queuedBeforePair.id })).item.status, 'pending')
    const { createHmac } = await import('node:crypto')
    const { base32Decode } = await import('./feishu/remote')
    const otp = (delta: number) => {
      const counter = Buffer.alloc(8)
      counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+delta))
      const digest = createHmac('sha1',base32Decode(pair.secret_base32)).update(counter).digest()
      return String((digest.readUInt32BE(digest[19]&15)&0x7fffffff)%1000000).padStart(6,'0')
    }
    assert.equal(pair.binding.self_chat_id, 'oc_self')
    assert.equal(pair.binding.cli_profile, 'primary')
    assert.equal(pair.binding.totp_secret_key, 'corvus.feishu.remoteTotpSecret.' + pair.binding.binding_id)
    await worker.request('corvus.feishu.remoteVerifyTotp',{code:otp(-1)})
    // 第 1 轮：普通 needs_you（且带 extracted=true 任务拆解）-> 静音不弹普通通知，但自动唤醒 assistant 预研
    pollTurn = 1
    const pollRes1 = await worker.request('corvus.feishu.pollNow')
    assert.equal(notifications.length, 0)
    assert.equal(launched.length, 1)
    assert.equal(launched[0].workspaceId, 'folder:bot-ws')
    assert.equal(launched[0].agent, 'antigravity')

    const status = (await worker.request('corvus.bootstrap')).status
    const ticket = { run_id: /^run_id=(.+)$/m.exec(launched[0].prompt!)![1], run_token: /^run_token=(.+)$/m.exec(launched[0].prompt!)![1] }
    const call = async (name: string, fields: object) => (await (await fetchMcp(status.mcp_url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...ticket, ...fields } } }) })).json()).result
    const readCard = async () => (await worker.request('corvus.feishu.get')).triage[0]
    const hostEvent = { workspaceId: 'folder:bot-ws', paneKey: 'pane-bot-1', receivedAt: Date.now() }
    await worker.emit('agent.status.changed', { ...hostEvent, state: 'done' })
    assert.equal((await readCard()).latest_run?.phase, 'attached')
    await worker.emit('agent.status.changed', { ...hostEvent, terminalId: 'term-bot-1', sessionId: 's-bot-1', state: 'waiting' })
    pollTurn = 3
    await worker.request('corvus.feishu.pollNow')
    assert.equal(launched.length, 1)
    const card = await readCard()
    assert.equal(card.latest_run?.host_state, 'waiting')
    assert.equal(card.context_revision, 2)
    const inbox = (await call('frontier_context', { after_revision: 1 })).structuredContent
    assert.equal(inbox.entries.length, 1)
    assert.ok(inbox.entries[0].content.includes(card.source_refs[1]))
    await worker.emit('agent.status.changed', { ...hostEvent, terminalId: 'term-bot-1', state: 'working', receivedAt: Date.now() })
    assert.equal((await readCard()).latest_run?.host_state, 'working')
    const noTicket = async (name: string, args: object) => (await (await fetchMcp(status.mcp_url, { method: 'POST', headers: { 'Content-Type':'application/json' },
      body: JSON.stringify({ jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args} }) })).json()).result
    const proposal = {kind:'send_message', target_type:'chat_id', target_id:'oc_work',content:'排查完成'}
    assert.equal((await noTicket('feishu_send_propose', {...proposal,target_id:'oc_self'})).isError,true)
    const blocked = await noTicket('feishu_send_propose', { ...proposal, kind: 'reply_message',
      target_type: 'message_id', target_id: 'om_sent_0', reply_to_message_id: '' })
    assert.match(blocked.content[0].text, /远控私聊不能作为回复目标/)
    assert.equal((await noTicket('feishu_lookup', {kind:'chat',mode:'fetch',query:'oc_self'})).isError,true)
    assert.ok(!JSON.stringify(await noTicket('feishu_lookup', {kind:'chat',mode:'search',query:'工作'})).includes('oc_self'))
    const outbound = (await call('feishu_send_propose', proposal)).structuredContent.outbound_id
    const fields = { outbound_ids:[outbound], context_revision: 2, verdict: 'actionable', summary: '请确认超时设置', needs_human_decision: true }
    const reportId = (await call('frontier_report', fields)).structuredContent.report_id
    assert.equal((await call('frontier_report', fields)).structuredContent.report_id, reportId)
    const reported = await readCard()
    assert.equal(reported.latest_report?.report_id, reportId)
    const previewPage = await worker.request('corvus.feishu.get', { triage_previews: true, triage_limit: 1 })
    assert.equal(previewPage.frontier_followups, 1)
    const preview = previewPage.triage[0].latest_report!
    assert.equal(preview.report_id, reportId)
    assert.ok(preview.summary.length <= 161)
    for (const field of ['evidence_refs', 'action_options', 'outbound_ids']) assert.equal(Object.hasOwn(preview, field), false)
    assert.deepEqual((await worker.request('corvus.frontier.get', { triage_id: card.id })).reports[0].outbound_ids, [outbound])
    assert.equal(reported.unread_updates, 0)
    assert.equal(notifications.length, 1)
    assert.ok(!JSON.stringify(reported).includes('token_hash'))

    const report = sends.find(s => s.content.startsWith('[Corvus 预研报告]'))!
    assert.ok(report.content.includes(card.id) && report.content.includes('/corvus approve ' + outbound))
    assert.equal(sends.filter(s => s.content.startsWith('[Corvus 预研报告]')).length, 1)
    const command = async (text: string, parent?: string) => {
      control = { message_id: 'om_cmd_' + ++commandNo, text, parent_id: parent, ts:Date.now() }
      await worker.request('corvus.feishu.pollNow')
      return sends.at(-1)!.content
    }
    assert.match(await command('/corvus show', report.id), /请确认超时设置/)
    assert.match(await command('/corvus show unrelated', report.id), /一致/)
    assert.ok(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      .some(e => e.payload.notice_key === JSON.stringify(['feishu_self_dm', 'A', reportId, 'oc_self'])))
    const oldId = pair.binding.binding_id
    const oldKey = pair.binding.totp_secret_key
    for (const sender of [null, 'other', 'A']) {
      pairSender = sender
      pairMembers = sender === 'A' ? ['A', 'other'] : ['A']
      await assert.rejects(worker.request('corvus.feishu.remotePair'), /无法核验本人私聊/)
      assert.equal(new FeishuConfigStore(dir).loadConfig().remote_binding?.binding_id, pair.binding.binding_id)
      assert.ok(host.data().secrets[oldKey])
    }
    pairMembers = ['A']
    Object.assign(pair, await worker.request('corvus.feishu.remotePair', { expected_binding_id: oldId }))
    await assert.rejects(worker.request('corvus.feishu.remoteUnpair', { expected_binding_id: oldId }),
      error => (error as { code?: string }).code === 'conflict')
    assert.equal(new FeishuConfigStore(dir).loadConfig().remote_binding?.binding_id, pair.binding.binding_id)
    assert.equal(host.data().secrets[pair.binding.totp_secret_key], pair.secret_base32)
    assert.notEqual(pair.binding.totp_secret_key, oldKey)
    assert.equal(host.data().secrets[oldKey], undefined)
    await worker.request('corvus.feishu.remoteVerifyTotp', { code: otp(-1) })
    assert.equal((await call('frontier_report', fields)).structuredContent.report_id, reportId)
    assert.equal(sends.filter(s => s.content.startsWith('[Corvus 预研报告]')).length, 1)
    const issue = async () => {
      const echo = await command('/corvus approve ' + outbound)
      assert.ok(echo.includes('oc_work') && echo.includes('排查完成') && echo.includes('账号 A') && echo.includes('"version"'))
      return /req_[a-f0-9-]+/.exec(echo)![0]
    }
    let req = await issue()
    const failure = t.mock.method(FeishuConfigStore.prototype, 'saveConfig', () => { throw new Error('模拟配对提交失败') })
    try {
      const keys = Object.keys(host.data().secrets)
      await assert.rejects(worker.request('corvus.feishu.remotePair'), /提交失败/)
      assert.deepEqual(Object.keys(host.data().secrets), keys)
      assert.deepEqual(new FeishuConfigStore(dir).loadConfig().remote_binding?.binding_id, pair.binding.binding_id)
    } finally { failure.mock.restore() }
    // 提交失败后原挑战仍有效，错误口令应到达原挑战的口令验证。
    assert.match(await command('/corvus confirm ' + req + ' ' + otp(-1)), /已使用/)

    profile = 'other'
    const beforeSwitch = sends.length
    await command('/corvus confirm ' + req + ' ' + otp(0))
    assert.equal(sends.length, beforeSwitch)
    profile = 'primary'
    account = 'B'
    await assert.rejects(worker.request('corvus.context', {ref: card.source_refs[0]}), /无权/)
    assert.deepEqual((await worker.request('corvus.supervision.list')).items, [])
    account = 'A'
    assert.match(await command('/corvus confirm ' + req + ' ' + otp(0)), /失效/)
    req = await issue()
    await worker.request('corvus.feishu.editOutbound', { outbound_id: outbound, content:'排查完成，请复核', expected_version:0 })
    assert.match(await command('/corvus confirm ' + req + ' ' + otp(0)), /变更/)
    req = await issue()
    assert.match(await command('/corvus confirm ' + req + ' ' + otp(0)), /已使用/)
    assert.match(await command('/corvus confirm ' + req + ' ' + otp(1)), /sent/)
    await worker.request('corvus.feishu.pollNow')
    assert.deepEqual(sends.filter(s => s.target === 'oc_work').map(s => s.content), ['排查完成，请复核'])
    const ledger = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
    const audit = ledger.split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(e => e.type === 'outbound.audit')
    assert.equal(audit.length, 1)
    assert.deepEqual([audit[0].payload.approval_channel, audit[0].payload.owner_identity, audit[0].payload.expected_version, audit[0].payload.request_id],
      ['feishu_remote','A',1,req])
    assert.ok(!fs.existsSync(path.join(dir,'raw/chats/oc_self')))
    assert.ok(!ledger.includes('/corvus confirm') && !fs.readFileSync(path.join(dir,'feishu/config.json'),'utf8').includes(pair.secret_base32))
    await worker.request('corvus.frontier.feedback', { run_id:ticket.run_id, useful:true })
    const metrics = (await worker.request('corvus.metrics.get', {days:7})).metrics
    const cli = async (route: string) => (await fetchMcp(new URL('/cli/' + route, status.mcp_url).href, { method:'GET',
      headers:{ Authorization:'Bearer ' + fs.readFileSync(path.join(dir,'.cli-token'),'utf8') } })).json()
    const digestMetrics = (await worker.request('corvus.digest.get')).snapshot.metrics!
    const cliMetrics = (await cli('metrics?days=7')).metrics
    for (const m of [digestMetrics, cliMetrics]) assert.deepEqual(m, metrics)
    assert.deepEqual([metrics.auto_l2_started, metrics.auto_l2_reported, metrics.auto_l2_useful_count, metrics.drafts_approved,
      metrics.proactive_interruptions, metrics.channel_deliveries.desktop, metrics.channel_deliveries.feishu_self_dm], [1,1,1,1,1,1,1])
    assert.equal((await cli('run?id=' + ticket.run_id)).item.id, ticket.run_id)
    assert.equal((await cli('runs')).items[0].id, ticket.run_id)
    assert.equal((await cli('frontier?triage_id=' + card.id)).reports[0].report_id, reportId)
    await worker.request('corvus.supervision.guide', {id:ticket.run_id,text:'再查一次'})
    const guidance = (await call('frontier_context', {after_revision:2})).structuredContent.entries[0]
    assert.equal(guidance.actor, 'panel')
    assert.ok(guidance.content.includes('<corvus-private-guidance>再查一次</corvus-private-guidance>'))

    const captured = await cli('frontier?triage_id=' + card.id)
    assert.equal(captured.inputs.find((i: { kind: string }) => i.kind === 'owner_guidance').text,
      '<corvus-private-guidance>再查一次</corvus-private-guidance>')
    fs.writeFileSync(path.join(sessions, 'cli-transcript.jsonl'), JSON.stringify({ type: 'response_item',
      payload: { type: 'function_call_output', output: 'cliCaptureMarker ' + JSON.stringify(captured) } }) + '\n')
    await worker.request('corvus.index.sync')
    account = 'B'
    const search = async (query: string) => (await noTicket('memory_search', { query, source_kind: 'codex' })).structuredContent.hits
    const visible = await search('cliCaptureMarker')
    assert.equal(visible.length, 1)
    assert.equal((await search('再查一次')).length, 0)
    assert.ok((await search('REDACTED:private-guidance')).some((row: { ref: string }) => row.ref === visible[0].ref))
    const transcript = await noTicket('session_get_context', { ref: visible[0].ref })
    assert.ok(!transcript.content[0].text.includes('再查一次'))
    account = 'A'

    t.mock.timers.tick(60_000)
    const guide = await command('/corvus guide ' + ticket.run_id + ' 检查增量证据')
    const guideReq = /req_[a-f0-9-]+/.exec(guide)![0]
    assert.match(await command('/corvus confirm ' + guideReq + ' ' + otp(0)), /revision/)
    assert.equal((await call('frontier_context', {after_revision:3})).structuredContent.entries[0].actor,'feishu_remote')
    const resume = await command('/corvus resume ' + ticket.run_id)
    assert.ok(resume.includes('s-bot-1'))
    assert.match(await command('/corvus confirm ' + /req_[a-f0-9-]+/.exec(resume)![0] + ' ' + otp(1)), /term-bot-1/)
    // 宿主回报 assistant 预研完成 -> 单次推送成品通知；重复事件不重复弹
    await worker.emit('agent.status.changed', {
      workspaceId: 'folder:bot-ws',
      terminalId: 'term-bot-1',
      sessionId: 's-bot-1',
      paneKey: 'pane-bot-1',
      state: 'done',
      receivedAt: Date.now() + 100,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() + 100 }
    })
    await worker.emit('agent.status.changed', {
      workspaceId: 'folder:bot-ws',
      terminalId: 'term-bot-1',
      sessionId: 's-bot-1',
      paneKey: 'pane-bot-1',
      state: 'done',
      receivedAt: Date.now() + 200,
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() + 200 }
    })
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1].title, 'assistant 预研完成：可审阅')
    assert.match(notifications[1].body ?? '', /核查接口超时日志/)

    // 第 2 轮：命中紧急关键词（P0 / 故障）-> 即使静音开启也立即直弹紧急通知
    pollTurn = 2
    await worker.request('corvus.feishu.pollNow')
    assert.equal(notifications.length, 3)
    assert.equal(notifications[2].title, 'Corvus 飞书前线（紧急）：需要你处理')
    t.mock.timers.tick(60_000)
    const investigate = await command('/corvus investigate ' + card.id)
    const currentCard = (await worker.request('corvus.feishu.get')).triage.find(t => t.id === card.id)!
    assert.ok(investigate.includes(currentCard.title), investigate)
    assert.match(investigate, /folder:bot-ws/)
    const workReply = { ...protectedReply, target_id: 'om_normal_1', content: '异步核验中的回复' }
    let enteredMeta!: () => void, resumeMeta!: () => void
    const entered = new Promise<void>(resolve => { enteredMeta = resolve })
    const release = new Promise<void>(resolve => { resumeMeta = resolve })
    duringMeta = async () => { enteredMeta(); await release }
    const oldDraftCount = (await worker.request('corvus.frontier.get', { triage_id: card.id })).outbound.length
    const delayed = call('feishu_send_propose', workReply)
    await Promise.race([entered, delayed.then(r => { throw new Error(JSON.stringify(r.content)) })])
    const result = await command('/corvus confirm ' + /req_[a-f0-9-]+/.exec(investigate)![0] + ' ' + otp(0))
    resumeMeta()
    duringMeta = undefined
    const refused = await delayed
    assert.equal(refused.isError, true)
    assert.match(refused.content[0].text, /预研凭据失效/)
    assert.equal((await worker.request('corvus.frontier.get', { triage_id: card.id })).outbound.length, oldDraftCount)
    const rerun = (await worker.request('corvus.frontier.get',{triage_id:card.id})).run!
    assert.ok(result.includes(rerun.run_id) && rerun.run_id !== ticket.run_id, result)
    assert.equal(rerun.initiated_by,'feishu_remote')
    const history = (await worker.request('corvus.supervision.list',{include_ended:true})).items
    assert.equal(history.find(i => i.id === ticket.run_id)?.is_latest,false)
    assert.equal(history.find(i => i.id === rerun.run_id)?.is_latest,true)
    assert.ok(launched.at(-1)!.prompt!.includes('请确认超时设置'))
    await assert.rejects(() => worker.request('corvus.frontier.investigate',{triage_id:card.id}), /已派发|正在派发/)
    await assert.rejects(() => worker.request('corvus.supervision.guide',{id:ticket.run_id,text:'过时指导'}), /取代/)
    assert.deepEqual(await worker.request('corvus.feishu.remoteUnpair', { expected_binding_id: pair.binding.binding_id }), {unpaired:true})
    await assert.rejects(worker.request('corvus.feishu.proposeOutbound', protectedReply), /远控私聊不能作为回复目标/)
    assert.match((await noTicket('feishu_send_propose', protectedReply)).content[0].text, /远控私聊不能作为回复目标/)
    await assert.rejects(worker.request('corvus.feishu.resolveOutbound', { action: 'approve', outbound_id: queuedReply.id,
      expected_version: 0 }), /远控私聊不能作为回复目标/)
    const allowedReply = (await worker.request('corvus.feishu.proposeOutbound', workReply)).item
    const approveReply = () => worker.request('corvus.feishu.resolveOutbound', { action: 'approve',
      outbound_id: allowedReply.id, expected_version: 0 })
    for (const switchSender of [() => { account = 'B' }, () => { profile = 'secondary' }]) {
      duringMeta = async () => { switchSender() }
      calls.length = 0
      await assert.rejects(approveReply(), /身份.*变更/)
      assert.ok(!calls.includes('+messages-reply'))
      account = 'A'
      profile = 'primary'
    }
    duringMeta = undefined
    calls.length = 0
    assert.equal((await approveReply()).item.status, 'sent')
    assert.deepEqual(calls.slice(calls.indexOf('/open-apis/im/v1/messages/om_normal_1')),
      ['/open-apis/im/v1/messages/om_normal_1', 'status', '+messages-reply'])
    const cfg = (await worker.request('corvus.feishu.get')).config
    assert.deepEqual([cfg.remote_control_enabled,cfg.remote_binding], [false,null])
    assert.equal(host.data().secrets[pair.binding.totp_secret_key],undefined)
  } finally {
    await worker.deactivate()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Worker 重启按真实终端快照恢复 Frontier，补齐合并证据与终端回执', async () => {
  const { CorvusStore } = await import('./core/store')
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const { FeishuTriageEngine } = await import('./feishu/triage')
  const dir = makeTempDir('corvus-frontier-reconcile-')
  const store = new CorvusStore(dir)
  const cfg = { ...createDefaultFeishuConfig(), mode: 'lark-cli' as const,
    lark_cli_path: '/mock', poll_at_me: false, poll_dm: false, poll_meetings: false }
  new FeishuConfigStore(dir).saveConfig(cfg)
  const engine = new FeishuTriageEngine({ dataDir: dir })
  const msg = { chat_id: 'oc_a', chat_name: '群', chat_type: 'group' as const, sender_id: 'user', sender_name: '同事',
    is_at_me: true, text: '请核对接口', ts: Date.now(), project_slug: 'p', source_identity: 'A', root_id: 'root' }
  const [item] = await engine.enqueue([{ ...msg, message_id: 'om1', ordinal: 1, ref: 'feishu_msg:oc_a#ord:1' }], cfg)
  const start = { triage_id: item.id, conversation_key: item.conversation_key!, source_mode: cfg.mode, source_identity: 'A',
    workspace_id: 'ws', target_label: 'assistant', agent: 'codex' as const, project_slug: 'p', initial_revision: 1 }
  const run = store.frontier.start(start)
  store.frontier.addInput({ run_id: run.run_id, triage_id: item.id, actor: 'system', kind: 'external_evidence', source_refs: item.source_refs }, true)
  store.frontier.attach(run.run_id, 'terminal')
  // 模拟线索合并后、Worker 将增量写到账本前退出。
  await engine.enqueue([{ ...msg, message_id: 'om2', ordinal: 2, ref: 'feishu_msg:oc_a#ord:2' }], cfg)
  store.frontier.start({ ...start, triage_id: 'unattached', conversation_key: 'other' })
  store.close()
  const at = Date.now()
  const host = mockHost({ results: {
    'agents.list': { agents: [{ terminalId: 'terminal', title: '运行', agent: 'codex', state: 'waiting', stateStartedAt: at, sessionId: 'session' }] },
    'notifications.show': { delivered: true }
  } })
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true, autoIndexEnabled: false,
    feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => ({ stdout: args[0] === 'auth' ?
      '{"user":{"open_id":"A","status":"ready"}}' : '{"items":[],"has_more":false}' }) }), deactivate: workerMain.deactivate }, { host })
  try {
    const read = async () => (await worker.request('corvus.feishu.get')).triage[0]
    const recovered = await read()
    assert.deepEqual([recovered.status, recovered.dispatched_terminal_id, recovered.latest_run?.host_state,
      recovered.latest_run?.current_revision], ['dispatched','terminal','waiting',2])
    await worker.emit('agent.status.changed', { workspaceId: 'ws', paneKey: 'pane', state: 'done', receivedAt: at + 1 })
    assert.equal((await read()).latest_run?.phase, 'attached')
    await worker.emit('agent.status.changed', { workspaceId: 'ws', paneKey: 'pane', sessionId: 'session', state: 'done',
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: at + 2 }, receivedAt: at + 2 })
    const done = await read()
    assert.deepEqual([done.latest_run?.phase, done.latest_run?.host_outcome], ['ended','success'])
    assert.equal(host.callsOf('agent.launch').length, 0)
    assert.match(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /"phase":"uncertain"/)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('监督按宿主版本和跟踪工作区对账，停滞只读，两种恢复结果均绑定核验后的终端', async () => {
  const { CorvusStore } = await import('./core/store')
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const dir = makeTempDir('corvus-supervision-')
  const store = new CorvusStore(dir)
  new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode:'lark-cli', poll_dm:false, poll_at_me:false, poll_meetings:false })
  const task = store.tasks.create({title:'校对',project_slug:'p',source_identity:'A'})
  const previous = store.tasks.start(task.id,'codex')
  const attempt = store.tasks.start(task.id,'codex',previous.attempt_id)
  store.tasks.attach(task.id,attempt.attempt_id,'workspace_task','terminal_task')
  const start = { triage_id:'triage', conversation_key:'topic', source_identity:'A', source_mode:'lark-cli' as const,
    workspace_id:'workspace_run', target_label:'研究', agent:'codex' as const, project_slug:'p', initial_revision:1 }
  const run = store.frontier.start(start)
  store.frontier.attach(run.run_id,'terminal_run','session_run')
  const at = Date.now()
  store.frontier.observe({workspaceId:'workspace_run',terminalId:'terminal_run',sessionId:'session_run',state:'working',receivedAt:at})
  store.close()
  const now = Date.now() + 16 * 60_000
  const host = mockHost({results:{
    'agents.list': (args: { workspaceId?: string }) => {
      assert.ok(args.workspaceId === 'workspace_run' || args.workspaceId === 'workspace_task')
      return {agents: args.workspaceId === 'workspace_run' ? [
        {terminalId:'terminal_run', state:'working', stateStartedAt:at, agent:'codex', title:'', sessionId:'session_run'}] : []}
    },
    'agent.resume': {terminalId:'terminal_run',started:false},
    'terminal.focus': {focused:false}, 'workspace.open': {opened:true}
  }})
  const mount = (minor: number) => mountWorker({ default: api => workerMain.startWorkerRuntime({...api, api:{...api.api,minor}},
    {dataDir:dir,autoIndexEnabled:false,disableMcp:true,feishuExistsSyncFn:()=>true,feishuExecFileFn:async (_,args) =>
      ({stdout:JSON.stringify(args[0] === 'auth' ? {user:{status:'ready',open_id:'A'}} : {items:[]})})}), deactivate:workerMain.deactivate },{host})
  let w = await mount(9)
  try {
    assert.deepEqual(host.callsOf('agents.list'), [])
    const clock = Date.now
    const phase = async () => {
      Date.now = () => now
      try { return (await w.request('corvus.supervision.list')).items.find(i => i.id === run.run_id)?.phase }
      finally { Date.now = clock }
    }
    assert.equal(await phase(), 'working')
    await w.deactivate()
    w = await mount(10)
    assert.deepEqual(host.callsOf('agents.list'), [{workspaceId:'workspace_task'}, {workspaceId:'workspace_run'}])
    assert.equal(await phase(), 'stalled')
    assert.equal(host.callsOf('agent.launch').length, 0)
    await assert.rejects(w.request('corvus.supervision.guide',{id:task.id,text:'上一轮的草稿',expected_attempt_id:previous.attempt_id}),
      {code:'conflict',message:'任务已进入新一轮执行，请刷新后重新发送指导'})
    assert.equal((await w.request('corvus.supervision.guide',{id:task.id,text:'校验原文',expected_attempt_id:attempt.attempt_id})).revision, 1)
    await assert.rejects(() => w.request('corvus.supervision.resume',{id:task.id}), /桌面/)
    assert.deepEqual(await w.request('corvus.supervision.resume',{id:run.run_id}), {terminal_id:'terminal_run',started:false})
    host.respond('agent.resume',{terminalId:'foreign',started:false})
    await assert.rejects(() => w.request('corvus.supervision.resume',{id:run.run_id}), /不匹配/)
    host.respond('agent.resume',{terminalId:'replacement',started:true})
    assert.deepEqual(await w.request('corvus.supervision.resume',{id:run.run_id}), {terminal_id:'replacement',started:true})
    assert.deepEqual(await w.request('corvus.supervision.takeover',{id:run.run_id}), {focused:true})
    assert.deepEqual(host.callsOf('terminal.focus'), [{terminalId:'replacement'}])
    assert.deepEqual(host.callsOf('workspace.open'), [{workspaceId:'workspace_run'}])
    assert.equal((await w.request('corvus.supervision.list')).items.find(i => i.id === run.run_id)?.human_taken_over,true)
  } finally { await w.deactivate(); fs.rmSync(dir,{recursive:true,force:true}) }
})

test('同一张 FYI 升级 needs_you 时只启动一次自动预研、发一次本人提醒', async () => {
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const { FeishuTriageEngine } = await import('./feishu/triage')
  const dataDir = makeTempDir('corvus-triage-upgrade-')
  const config = new FeishuConfigStore(dataDir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli',
    lark_cli_path: '/mock', poll_meetings: false, poll_dm: false, poll_at_me: false, notify_on_triage: false, notify_self_dm: true,
    auto_level: 'auto-l2', auto_l2_acknowledged: true, auto_l2_target_workspace: 'research', auto_l2_min_confidence: 0.7,
    whitelist_chats: [{ chat_id: 'oc_work', project_slug: 'p', name: '研发' }] })
  const engine = new FeishuTriageEngine({ dataDir })
  await engine.enqueue([{ chat_id: 'oc_work', chat_type: 'group', chat_name: '研发', source_identity: 'A', sender_id: 'other',
    sender_name: '同事', ts: Date.now() - 3000, text: '汇总本周进度', is_at_me: false, project_slug: 'p',
    message_id: 'om_first', ordinal: 1, ref: 'feishu_msg:oc_work#ord:99' }], config)
  const [prior] = await engine.flushAll(config)
  assert.equal(prior.priority, 'fyi')
  let sent = 0
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [{ id: 'research', kind: 'folder', projectId: 'p', project: 'p', name: 'research',
      path: dataDir, hostId: 'local', branch: '' }], truncated: false },
    'agent.launch': { terminalId: 'research-terminal' } } })
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir, disableMcp: true, autoIndexEnabled: false,
    feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => {
      if (args[0] === 'auth') return { stdout: '{"profile":"work","user":{"status":"ready","open_id":"A"}}' }
      if (args.includes('+messages-send')) {
        assert.deepEqual(args.slice(0, 2), ['--profile', 'work'])
        assert.equal(args[args.indexOf('--user-id') + 1], 'A')
        sent++
        return { stdout: '{"message_id":"om_notice"}' }
      }
      if (args.includes('+chat-messages-list')) return { stdout: JSON.stringify({ items: [{ chat_id: 'oc_work',
        chat_type: 'group', sender: { id: 'other', name: '同事', sender_type: 'user' }, create_time: String(Date.now() - 1000),
        message_id: 'om_upgrade', mentions: [{ id: { open_id: 'A' } }], body: { content: '{"text":"请确认超时日志？"}' } }] }) }
      return { stdout: '{"items":[]}' }
    } }), deactivate: workerMain.deactivate }, { host })
  try {
    await worker.request('corvus.feishu.pollNow')
    await worker.request('corvus.feishu.pollNow')
    const item = (await worker.request('corvus.feishu.get')).triage.find(i => i.id === prior.id)!
    assert.deepEqual([item.priority, item.status, item.context_revision], ['needs_you', 'dispatched', 2])
    assert.equal(host.callsOf('agent.launch').length, 1)
    assert.equal(sent, 1)
    const { item: draft } = await worker.request('corvus.feishu.proposeOutbound', { kind: 'send_message', target_type: 'user_id',
      target_id: 'A', content: '桌面确认' })
    assert.equal((await worker.request('corvus.feishu.resolveOutbound', { outbound_id: draft.id, expected_version: 0, action: 'approve' })).item.status, 'sent')
    assert.equal(sent, 2)
  } finally { await worker.deactivate(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('预研详情和监督列表按数量、字节预算翻页，完整草稿单独读取', async () => {
  const { CorvusStore } = await import('./core/store')
  const { FeishuConfigStore, createDefaultFeishuConfig } = await import('./feishu/config')
  const { FeishuTriageEngine } = await import('./feishu/triage')
  const { FeishuWriteGate } = await import('./feishu/write-gate')
  const dir = makeTempDir('corvus-frontier-pages-')
  const cfg = new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'lark-cli', lark_cli_path: '/mock',
    poll_meetings: false, poll_at_me: false, poll_dm: false })
  const store = new CorvusStore(dir)
  const engine = new FeishuTriageEngine({ dataDir: dir })
  const [card] = await engine.enqueue([{ project_slug: 'p', ts: Date.now(), chat_id: 'oc_a', chat_name: '项目', chat_type: 'group',
    sender_id: 'other', sender_name: '同事', is_at_me: true, text: '请确认', source_identity: 'A', ordinal: 1, ref: 'ref', message_id: 'om_1' }], cfg)
  const gate = new FeishuWriteGate({ dataDir: dir, store })
  const run = store.frontier.start({ triage_id: card.id, conversation_key: 'topic', source_identity: 'A', source_mode: 'lark-cli',
    workspace_id: 'ws', project_slug: 'p', agent: 'codex', target_label: '工作区', initial_revision: 1 })
  const content = '长正文'.repeat(2500)
  for (let i = 0; i < 25; i++) {
    const revision = store.frontier.addInput({ triage_id: card.id, run_id: run.run_id, kind: 'external_evidence', actor: 'system',
      source_refs: Array.from({ length: 32 }, (_, j) => i + '-' + j + '证'.repeat(990)) })
    store.frontier.report(run.run_id, { context_revision: revision, summary: String(i), verdict: 'resolved', action_options: [],
      needs_code_change: false, needs_human_decision: false, outbound_ids: [], evidence_refs: [] }, () => false)
    gate.propose({ kind: 'send_message', source_actor: 'mcp', target_type: 'chat_id', target_id: 'oc_a', content,
      origin_run_id: run.run_id, origin_triage_id: card.id, expected_identity: 'A', expected_mode: 'lark-cli' })
  }
  for (let i = 0; i < 52; i++) {
    const task = store.tasks.create({ title: String(i), project_slug: 'p', source_identity: 'A' })
    store.tasks.start(task.id, 'codex')
  }
  store.close()
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true, autoIndexEnabled: false,
    feishuExistsSyncFn: () => true, feishuExecFileFn: async (_, args) => ({ stdout: args[0] === 'auth' ?
      '{"profile":"work","user":{"status":"ready","open_id":"A"}}' : '{"items":[]}' }) }), deactivate: workerMain.deactivate }, { host: mockHost() })
  try {
    const detail = await worker.request('corvus.frontier.get', { triage_id: card.id })
    assert.ok(detail.inputs.length > 0 && detail.inputs.length < 20)
    assert.deepEqual([detail.has_more, detail.reports.length, detail.outbound.length], [true, 5, 10])
    assert.ok(Buffer.byteLength(JSON.stringify(detail)) < 768 * 1024)
    assert.ok(detail.outbound.every(d => d.content_truncated && d.content.length === 320))
    const next = await worker.request('corvus.frontier.get', { triage_id: card.id, inputs_limit: 1, reports_limit: 1, outbound_limit: 1,
      inputs_offset: detail.inputs.length, reports_offset: 5, outbound_offset: 10 })
    assert.deepEqual([next.inputs.length, next.reports.length, next.outbound.length], [1, 1, 1])
    assert.ok(!detail.reports.some(r => r.report_id === next.reports[0].report_id))
    assert.ok(!detail.inputs.some(i => i.revision === next.inputs[0].revision))
    assert.ok(!detail.outbound.some(d => d.id === next.outbound[0].id))
    assert.equal((await worker.request('corvus.feishu.getOutbound', { outbound_id: next.outbound[0].id })).item.content, content)
    const first = await worker.request('corvus.supervision.list', { include_ended: true })
    assert.deepEqual([first.items.length, first.next_offset], [50, 50])
    const tail = await worker.request('corvus.supervision.list', { include_ended: true, offset: first.next_offset!, limit: 5 })
    assert.equal(tail.next_offset, null)
    assert.equal(new Set(first.items.concat(tail.items).map(i => i.id)).size, 53)
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

nodeTest('app-ws 用租户令牌核验回复所属会话，重启后仍保护历史远控私聊', async () => {
  const { createDefaultFeishuConfig, FeishuConfigStore } = await import('./feishu/config')
  const { FeishuRemote } = await import('./feishu/remote')
  const dir = makeTempDir('corvus-app-reply-')
  const config = new FeishuConfigStore(dir).saveConfig({ ...createDefaultFeishuConfig(), mode: 'app-ws', app_id: 'cli_work' })
  new FeishuRemote(dir).sent({ binding_id: 'former', self_chat_id: 'oc_private', mode: 'lark-cli',
    paired_at: new Date().toISOString(), owner_identity: 'A', totp_secret_key: 'old', totp_verified: true }, 'om_old', null)
  const requests: string[] = []
  const cliCalls: string[][] = []
  const worker = await mountWorker({ default: api => workerMain.startWorkerRuntime(api, { dataDir: dir, disableMcp: true,
    autoIndexEnabled: false, feishuExecFileFn: async (_, args) => { cliCalls.push(args); throw new Error('意外的 CLI 调用') },
    fetchFn: async (input, init) => {
      const route = new URL(String(input)).pathname
      if (route.endsWith('/tenant_access_token/internal')) {
        assert.deepEqual(JSON.parse(String(init?.body)), { app_id: 'cli_work', app_secret: 'secret' })
        return Response.json({ code: 0, tenant_access_token: 'tenant', expire: 7200 })
      }
      if (!route.startsWith('/open-apis/im/v1/messages/')) return Response.json({ code: 1 })
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer tenant')
      requests.push(init?.method + ' ' + route)
      if (route.endsWith('/reply')) return Response.json({ code: 0, data: { message_id: 'om_sent' } })
      const id = route.split('/').at(-1)
      return Response.json({ code: 0, data: { items: [{ message_id: id === 'om_missing' ? 'om_other' : id,
        chat_id: id === 'om_old' ? 'oc_private' : 'oc_work' }] } })
    } }), deactivate: workerMain.deactivate }, { host: mockHost({ secrets: { [config.app_secret_key]: 'secret' } }) })
  try {
    const propose = (target_id: string) => worker.request('corvus.feishu.proposeOutbound', {
      kind: 'reply_message', target_type: 'message_id', target_id, content: '请复核' })
    await assert.rejects(propose('om_old'), /远控私聊不能作为回复目标/)
    await assert.rejects(propose('om_missing'), /无法核验消息所属会话/)
    const { item } = await propose('om_work')
    const sent = await worker.request('corvus.feishu.resolveOutbound', { action: 'approve', outbound_id: item.id, expected_version: 0 })
    assert.equal(sent.item.sent_message_id, 'om_sent')
    assert.deepEqual(requests, ['GET /open-apis/im/v1/messages/om_old', 'GET /open-apis/im/v1/messages/om_missing',
      'GET /open-apis/im/v1/messages/om_work', 'GET /open-apis/im/v1/messages/om_work', 'POST /open-apis/im/v1/messages/om_work/reply'])
    assert.deepEqual(cliCalls, [])
  } finally { await worker.deactivate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('CORVUS_NOTES_DIR 为空白时回退读取 settings.notesDir 并支持热更新切换与清空', async () => {
  const root = makeTempDir('corvus-notes-settings-')
  const dataDir = path.join(root, 'data')
  const notes1 = path.join(root, 'notes-1')
  const notes2 = path.join(root, 'notes-2')
  fs.mkdirSync(notes1, { recursive: true })
  fs.mkdirSync(notes2, { recursive: true })
  fs.writeFileSync(path.join(notes1, 'a.md'), '# 启动笔记\n\n空白环境变量应回退到设置目录。\n')
  fs.writeFileSync(path.join(notes2, 'b.md'), '# 热更新笔记\n\n设置变更后立即切换采集目录。\n')

  const restoreEnv = saveAndSetEnv({ CORVUS_NOTES_DIR: '   ' })
  let currentNotesDir = notes1
  const listeners: Array<(change: { key: string }) => void> = []
  const worker = await mountWorker({
    default: api => {
      const wrapped = {
        ...api,
        settings: {
          ...api.settings,
          get: async () => ({ ...(await api.settings.get()), notesDir: currentNotesDir }),
          onDidChange: (cb: (change: { key: string }) => void) => {
            listeners.push(cb)
            return { dispose: () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1) } }
          }
        }
      }
      return workerMain.startWorkerRuntime(wrapped as typeof api, {
        dataDir, disableMcp: true, autoIndexEnabled: false,
        codexSessionsDir: '', codexArchivedDir: '', claudeProjectsDir: '', antigravityBrainDir: '', piSessionsDir: ''
      })
    },
    deactivate: workerMain.deactivate
  }, { host: mockHost() })

  try {
    await worker.request('corvus.index.sync')
    assert.equal((await worker.request('corvus.search', { query: '空白环境变量应回退到设置目录', scope: 'l0' })).hits.length, 1)

    // 热更新切换到 notes2
    currentNotesDir = notes2
    for (const cb of listeners) cb({ key: 'notesDir' })
    await new Promise(resolve => setTimeout(resolve, 20))
    await worker.request('corvus.index.sync')
    assert.equal((await worker.request('corvus.search', { query: '空白环境变量应回退到设置目录', scope: 'l0' })).hits.length, 0)
    assert.equal((await worker.request('corvus.search', { query: '设置变更后立即切换采集目录', scope: 'l0' })).hits.length, 1)

    // 热更新清空停用
    currentNotesDir = ''
    for (const cb of listeners) cb({ key: 'notesDir' })
    await new Promise(resolve => setTimeout(resolve, 20))
    await worker.request('corvus.index.sync')
    assert.equal((await worker.request('corvus.search', { query: '设置变更后立即切换采集目录', scope: 'l0' })).hits.length, 0)
  } finally {
    await worker.deactivate()
    restoreEnv()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
