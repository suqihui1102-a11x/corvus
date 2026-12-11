// Collectors & ProjectResolver 单元测试（支持 node --experimental-strip-types --test 与 orca plugin test）

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type {
  CollectorStoreSink,
  ProjectMeta,
  RawRecordInput,
  SourceKind,
  UpsertRawOptions
} from '../types'
import { discoverClaudeFiles } from './claude'
import { scanJsonlFileIncremental } from './codex'
import { CollectorManager } from './manager'
import { ProjectResolver, slugifyProjectName } from './project-resolver'

class MemoryCollectorSink implements CollectorStoreSink {
  records: RawRecordInput[] = []
  deletedFiles: string[] = []
  deletedSessions: Array<{ sourceKind: SourceKind; sessionId: string }> = []
  relocations: Array<{ sourceKind: SourceKind; sessionId: string; newFilePath: string }> = []
  upsertOptionsLog: Array<UpsertRawOptions | undefined> = []
  backfillCalls: Array<{ sourceKind: SourceKind; sessionId: string; projectSlug: string }> = []
  overrides = new Map<string, string | null>()
  projectMetas: ProjectMeta[] = []
  indexGeneration?: string

  upsertRawRecords(batch: RawRecordInput[], options?: UpsertRawOptions): number {
    this.upsertOptionsLog.push(options)
    let insertedOrUpdated = 0
    for (const rec of batch) {
      const idx = this.records.findIndex(
        (r) =>
          r.source_kind === rec.source_kind &&
          r.session_id === rec.session_id &&
          r.ordinal === rec.ordinal
      )
      if (idx >= 0) {
        if (options?.keepFirst) continue
        this.records[idx] = { ...rec }
        insertedOrUpdated += 1
      } else {
        this.records.push({ ...rec })
        insertedOrUpdated += 1
      }
    }
    return insertedOrUpdated
  }

  deleteRawRecordsForFile(filePath: string): number {
    this.deletedFiles.push(filePath)
    const before = this.records.length
    this.records = this.records.filter((r) => r.file_path !== filePath)
    return before - this.records.length
  }

  deleteRawRecordsForSession(sourceKind: SourceKind, sessionId: string): number {
    this.deletedSessions.push({ sourceKind, sessionId })
    const before = this.records.length
    this.records = this.records.filter(
      (r) => !(r.source_kind === sourceKind && r.session_id === sessionId)
    )
    return before - this.records.length
  }

  rebindCodexFile(filePath: string, sessionId: string): void {
    for (const r of this.records) if (r.source_kind === 'codex' && r.file_path === filePath) r.session_id = sessionId
  }

  relocateSessionFile(sourceKind: SourceKind, sessionId: string, newFilePath: string): number {
    this.relocations.push({ sourceKind, sessionId, newFilePath })
    let count = 0
    for (const r of this.records) {
      if (r.source_kind === sourceKind && r.session_id === sessionId) {
        r.file_path = newFilePath
        count += 1
      }
    }
    return count
  }

  getSessionProjectOverride(sourceKind: SourceKind, sessionId: string): string | null {
    return this.overrides.get(`${sourceKind}:${sessionId}`) ?? null
  }

  backfillSessionProjectIfNull(
    sourceKind: SourceKind,
    sessionId: string,
    projectSlug: string
  ): number {
    this.backfillCalls.push({ sourceKind, sessionId, projectSlug })
    let updated = 0
    for (const r of this.records) {
      if (r.source_kind === sourceKind && r.session_id === sessionId && r.project_slug === null) {
        r.project_slug = projectSlug
        updated += 1
      }
    }
    return updated
  }

  getIndexGeneration(): string {
    return this.indexGeneration ?? ''
  }

  upsertProjectMeta(meta: ProjectMeta): void {
    this.projectMetas.push(meta)
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function readExactSlice(filePath: string, byteOffset: number, byteLen: number): string {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(byteLen)
    const n = fs.readSync(fd, buf, 0, byteLen, byteOffset)
    assert.equal(n, byteLen)
    return buf.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

test('ProjectResolver: slugify、Host 映射、git common-dir 归一与文本启发式', async () => {
  assert.equal(slugifyProjectName('  Corvus_Memory / v2.0! '), 'corvus_memory-v2-0')
  assert.equal(slugifyProjectName('---My-App---'), 'my-app')

  let gitCalls = 0
  const resolver = new ProjectResolver({
    homeDir: '/Users/tester',
    listProjects: async () => ({
      projects: [
        {
          id: 'proj-corvus',
          name: 'Corvus',
          kind: 'git',
          hostId: 'local',
          path: '/Users/tester/github/corvus'
        },
        {
          id: 'proj-app',
          name: 'App',
          kind: 'git',
          hostId: 'local',
          path: '/Users/tester/repo/app'
        }
      ]
    }),
    listWorkspaces: async () => ({
      workspaces: [
        {
          id: 'ws-corvus-wt1',
          kind: 'worktree',
          name: 'feat-fts',
          project: 'Corvus',
          projectId: 'proj-corvus',
          path: '/Users/tester/worktrees/corvus-fts',
          branch: 'feat/fts',
          hostId: 'local'
        }
      ]
    }),
    listSessions: async () => ({
      sessions: [
        {
          sessionId: 'sess-override-1',
          agent: 'codex',
          title: 'FTS work',
          workspaceId: 'ws-corvus-wt1',
          hostId: 'local',
          branch: 'feat/fts',
          createdAt: 1700000000000,
          updatedAt: 1700000001000,
          messageCount: 10,
          totalTokens: 500,
          running: false
        }
      ]
    }),
    execGitCommonDir: (cwd) => {
      gitCalls += 1
      if (cwd === '/Users/tester/worktrees/corvus-other') {
        return '/Users/tester/github/corvus/.git'
      }
      if (cwd === '/Users/tester/github/corvus') {
        return '/Users/tester/github/corvus/.git'
      }
      return null
    }
  })

  const projects = await resolver.refreshFromHost()
  assert.equal(projects.length, 2)

  // sessionId 优先级最高
  assert.equal(resolver.resolveForCwd('/some/other/dir', 'sess-override-1'), 'corvus')
  // 工作区子路径最长前缀命中
  assert.equal(resolver.resolveForCwd('/Users/tester/worktrees/corvus-fts/src'), 'corvus')
  // 边界防护：/repo/app-v2 不能误命中 /repo/app
  assert.equal(resolver.resolveForCwd('/Users/tester/repo/app-v2'), 'app-v2')
  // git common-dir 归一且带缓存
  const beforeGit = gitCalls
  assert.equal(resolver.resolveForCwd('/Users/tester/worktrees/corvus-other'), 'corvus')
  assert.equal(resolver.resolveForCwd('/Users/tester/worktrees/corvus-other'), 'corvus')
  assert.equal(gitCalls, beforeGit + 1)
  // 跳过通用根目录
  assert.equal(resolver.resolveForCwd('/'), null)
  assert.equal(resolver.resolveForCwd('/Users/tester'), null)

  // Antigravity 文本启发式
  assert.equal(
    resolver.guessProjectFromText('Running read_file on /Users/tester/worktrees/corvus-fts/panel/app.js'),
    'corvus'
  )
  assert.equal(resolver.guessProjectFromText('Touching /Users/tester/repo/app-v2/index.ts'), null)
  assert.equal(resolver.guessProjectFromText('General chat without any project path'), null)

  // 活跃工作区映射
  assert.equal(resolver.resolveActiveWorkspaceProject({ workspaceId: 'ws-corvus-wt1' }), 'corvus')
  assert.equal(resolver.resolveActiveWorkspaceProject({ displayName: 'feat-fts' }), 'corvus')
  assert.equal(resolver.resolveActiveWorkspaceProject(null), null)

  // Host 单个能力报错时优雅降级
  const resilient = new ProjectResolver({
    listProjects: async () => {
      throw new Error('capability_denied')
    },
    listWorkspaces: async () => {
      throw new Error('unavailable')
    },
    listSessions: async () => {
      throw new Error('capability_denied')
    }
  })
  assert.deepEqual(await resilient.refreshFromHost(), [])
})

test('Codex 采集器: 注入剥离、去重、精确 UTF-8 字节偏移、半行保护、归档重定位与截断重建', async () => {
  const root = makeTempDir('corvus-codex-test-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    const archivedDir = path.join(root, 'archived_sessions')
    const nestedDir = path.join(sessionsDir, '2026', '12', '03')
    fs.mkdirSync(nestedDir, { recursive: true })
    fs.mkdirSync(archivedDir, { recursive: true })

    const filePath = path.join(nestedDir, 'rollout-codex-1.jsonl')
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-03T10:00:00.000Z',
        payload: { id: 'codex-sess-001', cwd: '/Users/tester/github/corvus' }
      }),
      // developer 角色应被丢弃
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T10:00:01.000Z',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Internal system rule' }]
        }
      }),
      // event_msg:item_completed 重复事件应被丢弃
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T10:00:02.000Z',
        payload: { type: 'item_completed', text: 'duplicate event' }
      }),
      // role=user 含 AGENTS.md + <environment_context> + <SYSTEM_MESSAGE> + 多字节中文和 emoji
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T10:00:03.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: [
                '# AGENTS.md instructions for /Users/tester/github/corvus',
                '<INSTRUCTIONS>secret boilerplate</INSTRUCTIONS>',
                '<environment_context><cwd>/Users/tester/github/corvus</cwd></environment_context>',
                '<SYSTEM_MESSAGE>system notice</SYSTEM_MESSAGE>',
                '排查中文多字节🚀与混合 n-gram 检索问题'
              ].join('\n')
            }
          ]
        }
      }),
      // assistant 回复（含多字节字符与 emoji）
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T10:00:05.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '确认完成 ✅：已用 Buffer 精确计算 UTF-8 偏移' }]
        }
      })
    ]

    // 末尾故意追加一行未写完的半行 JSON（无 \n 且非法 JSON）
    const partialLine = '{"type":"response_item","payload":{"type":"message","role":"user"'
    fs.writeFileSync(filePath, `${lines.join('\n')}\n${partialLine}`, 'utf8')

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })
    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: archivedDir,
      antigravityBrainDir: path.join(root, 'empty-brain')
    })

    const tick1 = await manager.runTick()
    assert.equal(tick1.filesScanned, 1)
    assert.equal(sink.records.length, 2)

    const [userRec, asstRec] = sink.records
    assert.equal(userRec.source_kind, 'codex')
    assert.equal(userRec.session_id, 'codex-sess-001')
    assert.equal(userRec.project_slug, 'corvus')
    assert.equal(userRec.role, 'user')
    assert.equal(userRec.index_text, '排查中文多字节🚀与混合 n-gram 检索问题')
    assert.ok(!userRec.index_text.includes('AGENTS.md'))
    assert.ok(!userRec.index_text.includes('environment_context'))
    assert.ok(!userRec.index_text.includes('SYSTEM_MESSAGE'))

    // 验证 byte_offset / byte_len 对多字节 UTF-8 + emoji 完全精确
    assert.equal(readExactSlice(filePath, userRec.byte_offset, userRec.byte_len), lines[3])
    assert.equal(readExactSlice(filePath, asstRec.byte_offset, asstRec.byte_len), lines[4])

    // 补全末尾半行后再增量扫描，应只新增这 1 条
    const completedTail = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:08.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '补全后的尾部消息 🎉' }]
      }
    })
    fs.writeFileSync(filePath, `${lines.join('\n')}\n${completedTail}\n`, 'utf8')

    const tick2 = await manager.runTick()
    assert.equal(tick2.filesScanned, 1)
    assert.equal(sink.records.length, 3)
    const tailRec = sink.records[2]
    assert.equal(tailRec.index_text, '补全后的尾部消息 🎉')
    assert.equal(readExactSlice(filePath, tailRec.byte_offset, tailRec.byte_len), completedTail)

    // 模拟归档：从 sessions/ 移动到 archived_sessions/
    const archivedPath = path.join(archivedDir, 'rollout-codex-1.jsonl')
    fs.renameSync(filePath, archivedPath)

    const tick3 = await manager.runTick()
    assert.equal(tick3.filesScanned, 1)
    assert.equal(sink.relocations.length, 1)
    assert.deepEqual(sink.relocations[0], {
      sourceKind: 'codex',
      sessionId: 'codex-sess-001',
      newFilePath: archivedPath
    })
    assert.ok(sink.records.every((r) => r.file_path === archivedPath))

    // 模拟文件截断 / 首行变更 -> 触发 deleteRawRecordsForFile 并干净重建
    const rewrittenLines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-03T11:00:00.000Z',
        payload: { id: 'codex-sess-001', cwd: '/Users/tester/github/corvus' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-03T11:00:01.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '截断重建后的唯一新记录' }]
        }
      })
    ]
    fs.writeFileSync(archivedPath, `${rewrittenLines.join('\n')}\n`, 'utf8')

    const tick4 = await manager.runTick()
    assert.equal(tick4.filesScanned, 1)
    assert.ok(sink.deletedFiles.includes(archivedPath))
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].index_text, '截断重建后的唯一新记录')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Antigravity 采集器: full 优先、fork step_index 去重、系统消息过滤、null 归属与启发式/手动覆盖', async () => {
  const root = makeTempDir('corvus-agy-test-')
  try {
    const dataDir = path.join(root, 'data')
    const brainDir = path.join(root, 'brain')

    // 会话 1：同时有 transcript.jsonl 与 transcript_full.jsonl，且为 fork（step_index 从 59 开始，并含重复 59）
    const conv1Logs = path.join(brainDir, 'conv-fork-1', '.system_generated', 'logs')
    fs.mkdirSync(conv1Logs, { recursive: true })
    fs.writeFileSync(
      path.join(conv1Logs, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 59,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'SHOULD_NOT_BE_READ_FROM_COMPACT'
      })}\n`,
      'utf8'
    )
    const conv1FullPath = path.join(conv1Logs, 'transcript_full.jsonl')
    const conv1Lines = [
      JSON.stringify({
        step_index: 58,
        source: 'SYSTEM_SDK',
        type: 'SYSTEM_MESSAGE',
        content: 'system prompt ignored'
      }),
      JSON.stringify({
        step_index: 59,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-03T09:00:00.000Z',
        content: '帮我看一下当前架构'
      }),
      // 重复的 step_index: 59 应被去重
      JSON.stringify({
        step_index: 59,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-03T09:00:00.000Z',
        content: '重复的 59 步应被跳过'
      }),
      JSON.stringify({
        step_index: 60,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T09:00:05.000Z',
        content: '正在读取项目文件',
        tool_calls: [{ name: 'read_file', arguments: { Path: '/Users/tester/github/corvus/src/worker.ts' } }]
      })
    ]
    fs.writeFileSync(conv1FullPath, `${conv1Lines.join('\n')}\n`, 'utf8')

    // 会话 2：只有 transcript.jsonl，无任何项目路径 -> project_slug 应保持 null
    const conv2Logs = path.join(brainDir, 'conv-unassigned-2', '.system_generated', 'logs')
    fs.mkdirSync(conv2Logs, { recursive: true })
    fs.writeFileSync(
      path.join(conv2Logs, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        content: '普通闲聊，没有任何仓库路径'
      })}\n`,
      'utf8'
    )

    // 会话 3：手动归档覆盖优先于启发式与 null
    const conv3Logs = path.join(brainDir, 'conv-override-3', '.system_generated', 'logs')
    fs.mkdirSync(conv3Logs, { recursive: true })
    fs.writeFileSync(
      path.join(conv3Logs, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        content: '未提路径但已被人工归档'
      })}\n`,
      'utf8'
    )

    const sink = new MemoryCollectorSink()
    sink.overrides.set('antigravity:conv-override-3', 'manual-proj')

    const resolver = new ProjectResolver({
      homeDir: '/Users/tester',
      listProjects: async () => [
        {
          id: 'p1',
          name: 'Corvus',
          kind: 'git',
          hostId: 'local',
          path: '/Users/tester/github/corvus'
        }
      ],
      execGitCommonDir: () => null
    })
    await resolver.refreshFromHost()

    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: path.join(root, 'no-codex'),
      codexArchivedDir: path.join(root, 'no-archived'),
      antigravityBrainDir: brainDir
    })

    const tick = await manager.runTick()
    assert.equal(tick.filesScanned, 3)

    const conv1Recs = sink.records.filter((r) => r.session_id === 'conv-fork-1')
    assert.equal(conv1Recs.length, 2)
    assert.deepEqual(
      conv1Recs.map((r) => r.ordinal),
      [59, 60]
    )
    assert.ok(conv1Recs.every((r) => r.file_path === conv1FullPath))
    // 第 60 步 tool_calls 命中 corvus 后，回填第 59 步也归属 corvus
    assert.ok(conv1Recs.every((r) => r.project_slug === 'corvus'))
    assert.equal(conv1Recs[0].index_text, '帮我看一下当前架构')
    assert.equal(readExactSlice(conv1FullPath, conv1Recs[0].byte_offset, conv1Recs[0].byte_len), conv1Lines[1])

    const conv2Recs = sink.records.filter((r) => r.session_id === 'conv-unassigned-2')
    assert.equal(conv2Recs.length, 1)
    assert.equal(conv2Recs[0].project_slug, null)

    const conv3Recs = sink.records.filter((r) => r.session_id === 'conv-override-3')
    assert.equal(conv3Recs.length, 1)
    assert.equal(conv3Recs[0].project_slug, 'manual-proj')

    // 测试从 transcript.jsonl 升级为 transcript_full.jsonl 时清理旧文件记录
    const conv2OldPath = path.join(conv2Logs, 'transcript.jsonl')
    const conv2FullPath = path.join(conv2Logs, 'transcript_full.jsonl')
    fs.writeFileSync(
      conv2FullPath,
      `${JSON.stringify({
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        content: '来自完整版的转录内容'
      })}\n`,
      'utf8'
    )
    await manager.runTick()
    assert.ok(sink.deletedFiles.includes(conv2OldPath))
    const conv2After = sink.records.filter((r) => r.session_id === 'conv-unassigned-2')
    assert.equal(conv2After.length, 1)
    assert.equal(conv2After[0].file_path, conv2FullPath)
    assert.equal(conv2After[0].index_text, '来自完整版的转录内容')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CollectorManager: 时间窗优先级、maxFilesPerTick、暂停/恢复回填与游标持久化重载', async () => {
  const root = makeTempDir('corvus-manager-test-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })

    const fixedNow = Date.parse('2026-12-03T12:00:00.000Z')
    const dayMs = 86_400_000

    const writeCodexFile = (name: string, sid: string, msg: string, ageDays: number): string => {
      const p = path.join(sessionsDir, name)
      const content = [
        JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: '/Users/tester/github/corvus' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: msg }] }
        })
      ].join('\n')
      fs.writeFileSync(p, `${content}\n`, 'utf8')
      const mtime = new Date(fixedNow - ageDays * dayMs)
      fs.utimesSync(p, mtime, mtime)
      return p
    }

    writeCodexFile('old-60d.jsonl', 's-old-60', '60 天前旧记录', 60)
    writeCodexFile('old-45d.jsonl', 's-old-45', '45 天前旧记录', 45)
    writeCodexFile('recent-10d.jsonl', 's-recent-10', '10 天前近期记录', 10)
    writeCodexFile('recent-1d.jsonl', 's-recent-1', '1 天前最新记录', 1)

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })

    const manager1 = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain'),
      initialBackfillDays: 30,
      maxFilesPerTick: 2,
      now: () => fixedNow
    })

    // 第一轮只允许扫 2 个文件，必须先扫 30 天内最新的两个（1d, 10d）
    const r1 = await manager1.runTick()
    assert.equal(r1.filesScanned, 2)
    assert.equal(r1.pendingFiles, 2)
    assert.deepEqual(
      sink.records.map((r) => r.session_id),
      ['s-recent-1', 's-recent-10']
    )

    // 暂停历史回填后，超窗旧文件不会被处理
    manager1.pauseBackfill()
    assert.equal(manager1.isBackfillPaused(), true)
    const rPaused = await manager1.runTick()
    assert.equal(rPaused.filesScanned, 0)
    assert.equal(rPaused.pendingFiles, 2)

    // 恢复历史回填后，按时间倒序先扫 45d 再扫 60d
    manager1.resumeBackfill()
    assert.equal(manager1.isBackfillPaused(), false)
    const r2 = await manager1.runTick()
    assert.equal(r2.filesScanned, 2)
    assert.equal(r2.pendingFiles, 0)
    assert.deepEqual(
      sink.records.map((r) => r.session_id),
      ['s-recent-1', 's-recent-10', 's-old-45', 's-old-60']
    )

    const status = manager1.getStatus()
    assert.equal(status.backfill_paused, false)
    assert.equal(status.backfill_progress.completed_files, 4)
    assert.equal(status.backfill_progress.total_files, 4)
    assert.equal(status.backfill_progress.window_days, 30)
    assert.equal(status.collectors.codex.files_scanned, 4)

    // 确认 cursors.json 持久化并可由新实例加载（无变更时不重复扫描）
    const cursorsFile = path.join(dataDir, '.index', 'cursors.json')
    assert.ok(fs.existsSync(cursorsFile))

    const manager2 = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain'),
      initialBackfillDays: 30,
      maxFilesPerTick: 2,
      now: () => fixedNow
    })
    const rReload = await manager2.runTick()
    assert.equal(rReload.filesScanned, 0)
    assert.equal(rReload.pendingFiles, 0)

    // resetCursors 清空磁盘游标并触发重扫
    manager2.resetCursors()
    assert.equal(fs.existsSync(cursorsFile), false)
    const rAfterReset = await manager2.runTick()
    assert.equal(rAfterReset.filesScanned, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Codex 增量扫描: 尾部无换行完整 JSON 后补 \\n 与次行时 ordinal 与全量重扫完全一致', async () => {
  const root = makeTempDir('corvus-trailing-nl-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const filePath = path.join(sessionsDir, 'rollout-trailing.jsonl')

    const line0 = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-03T10:00:00.000Z',
      payload: { id: 'sess-trail-1', cwd: '/Users/tester/github/corvus' }
    })
    const line1 = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一条无尾随换行' }] }
    })
    const line2 = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:02.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二条紧随换行' }] }
    })
    const line3 = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:03.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第三条 CRLF 换行后' }] }
    })

    // 阶段 1：写入 line0\n + line1（故意不带 \n）
    fs.writeFileSync(filePath, `${line0}\n${line1}`, 'utf8')

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })
    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain')
    })

    await manager.runTick()
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].ordinal, 1)

    // 阶段 2：追加 \n + line2（也不带 \n）
    fs.appendFileSync(filePath, `\n${line2}`, 'utf8')
    await manager.runTick()
    assert.equal(sink.records.length, 2)
    assert.equal(sink.records[1].ordinal, 2)

    // 阶段 3：追加 \r\n + line3 + \n
    fs.appendFileSync(filePath, `\r\n${line3}\n`, 'utf8')
    await manager.runTick()
    assert.equal(sink.records.length, 3)

    // 与从 offset=0 全量扫描的结果逐条比对 ordinal、byteOffset、byteLen
    const fullScan = scanJsonlFileIncremental(filePath, undefined)
    assert.equal(fullScan.lines.length, 4)
    assert.deepEqual(
      sink.records.map((r) => ({ ordinal: r.ordinal, byte_offset: r.byte_offset, byte_len: r.byte_len })),
      fullScan.lines.slice(1).map((l) => ({
        ordinal: l.lineIndex,
        byte_offset: l.byteOffset,
        byte_len: l.byteLen
      }))
    )
    assert.equal(fullScan.nextOrdinal, 4)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Codex 增量扫描: 同长度原地覆写（mtime 变更）通过 tailHash 检测并触发重建；归档迁移同时检测', async () => {
  const root = makeTempDir('corvus-tailhash-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    const archivedDir = path.join(root, 'archived')
    fs.mkdirSync(sessionsDir, { recursive: true })
    fs.mkdirSync(archivedDir, { recursive: true })

    const filePath = path.join(sessionsDir, 'rollout-inplace.jsonl')
    const header = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-03T10:00:00.000Z',
      payload: { id: 'sess-inplace-1', cwd: '/Users/tester/github/corvus' }
    })
    const msgA = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'payload-AAAA-1111' }] }
    })
    const msgB = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'payload-BBBB-2222' }] }
    })
    const msgC = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'payload-CCCC-3333' }] }
    })
    assert.equal(Buffer.byteLength(msgA), Buffer.byteLength(msgB))
    assert.equal(Buffer.byteLength(msgA), Buffer.byteLength(msgC))

    const t1 = new Date('2026-12-03T10:01:00.000Z')
    const t2 = new Date('2026-12-03T10:02:00.000Z')
    const t3 = new Date('2026-12-03T10:03:00.000Z')
    const t4 = new Date('2026-12-03T10:04:00.000Z')

    fs.writeFileSync(filePath, `${header}\n${msgA}\n`, 'utf8')
    fs.utimesSync(filePath, t1, t1)

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })
    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: archivedDir,
      antigravityBrainDir: path.join(root, 'brain')
    })

    await manager.runTick()
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].index_text, 'payload-AAAA-1111')

    // 仅 touch mtime 但内容未变：不应触发 reset / deleteRawRecordsForFile
    fs.utimesSync(filePath, t2, t2)
    await manager.runTick()
    assert.equal(sink.deletedFiles.length, 0)
    assert.equal(sink.records[0].index_text, 'payload-AAAA-1111')

    // 同长度原地覆写（首行一致、总字节数完全一致，仅第二行改变且 mtime 更新）
    fs.writeFileSync(filePath, `${header}\n${msgB}\n`, 'utf8')
    fs.utimesSync(filePath, t3, t3)

    await manager.runTick()
    assert.ok(sink.deletedFiles.includes(filePath))
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].index_text, 'payload-BBBB-2222')

    // 归档迁移到 archived_sessions/ 且在迁移同时发生同长度内容修改 + mtime 变化
    const archivedPath = path.join(archivedDir, 'rollout-inplace.jsonl')
    fs.unlinkSync(filePath)
    fs.writeFileSync(archivedPath, `${header}\n${msgC}\n`, 'utf8')
    fs.utimesSync(archivedPath, t4, t4)

    await manager.runTick()
    assert.equal(sink.relocations.length, 1)
    assert.ok(sink.deletedFiles.includes(archivedPath))
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].file_path, archivedPath)
    assert.equal(sink.records[0].index_text, 'payload-CCCC-3333')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Codex 增量扫描: 超长单行（> maxLineBytes）流式跳过不卡死，继续索引后续行与后续文件', async () => {
  const root = makeTempDir('corvus-oversized-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })

    const file1 = path.join(sessionsDir, 'rollout-oversized-1.jsonl')
    const file2 = path.join(sessionsDir, 'rollout-normal-2.jsonl')

    const meta1 = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-03T10:00:00.000Z',
      payload: { id: 'sess-huge-1', cwd: '/Users/tester/github/corvus' }
    })
    // 构造超过 128 KiB 的超大单行（跨越多个 64 KiB skip chunk）
    const hugeLine = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:01.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A'.repeat(140_000) }] }
    })
    const normalAfterHuge = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:00:02.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '超长行之后的正常消息' }] }
    })

    fs.writeFileSync(file1, `${meta1}\n${hugeLine}\n${normalAfterHuge}\n`, 'utf8')

    const meta2 = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-03T09:59:00.000Z',
      payload: { id: 'sess-next-2', cwd: '/Users/tester/github/corvus' }
    })
    const msg2 = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T09:59:05.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二个文件未被饿死' }] }
    })
    fs.writeFileSync(file2, `${meta2}\n${msg2}\n`, 'utf8')

    // 直接验证 scanJsonlFileIncremental 跳过超长行且推进到 EOF
    const directScan = scanJsonlFileIncremental(file1, undefined, { maxLineBytes: 1024 })
    assert.equal(directScan.skippedOversizedLines, 1)
    assert.equal(directScan.eofReached, true)
    assert.equal(directScan.lines.length, 2)
    assert.equal(directScan.lines[1].lineIndex, 2)

    // 端到端验证 CollectorManager 在 maxLineBytes: 1024 下顺利处理 file1 和 file2 且下轮不再重复扫
    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })
    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain'),
      maxLineBytes: 1024
    })

    const t1 = await manager.runTick()
    assert.equal(t1.filesScanned, 2)
    assert.equal(t1.pendingFiles, 0)
    assert.equal(sink.records.length, 2)
    assert.ok(sink.records.some((r) => r.session_id === 'sess-huge-1' && r.index_text === '超长行之后的正常消息' && r.ordinal === 2))
    assert.ok(sink.records.some((r) => r.session_id === 'sess-next-2' && r.index_text === '第二个文件未被饿死'))

    const t2 = await manager.runTick()
    assert.equal(t2.filesScanned, 0)

    // 再验证 EOF 无换行的超长行不会无限重试，且补全换行后的下一行可正常索引
    const eofHuge = path.join(sessionsDir, 'rollout-eof-huge.jsonl')
    const meta3 = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-03T10:10:00.000Z',
      payload: { id: 'sess-eof-huge-3', cwd: '/Users/tester/github/corvus' }
    })
    fs.writeFileSync(eofHuge, `${meta3}\n${'{"huge":"' + 'Z'.repeat(3000)}`, 'utf8')
    const t3 = await manager.runTick()
    assert.equal(t3.filesScanned, 1)
    assert.equal(t3.pendingFiles, 0)

    const t4 = await manager.runTick()
    assert.equal(t4.filesScanned, 0)

    const afterEofHuge = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-03T10:10:05.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'EOF 超长行收尾后的新消息' }] }
    })
    fs.appendFileSync(eofHuge, `${'Z'.repeat(500)}"}\n${afterEofHuge}\n`, 'utf8')
    const t5 = await manager.runTick()
    assert.equal(t5.filesScanned, 1)
    assert.ok(
      sink.records.some(
        (r) => r.session_id === 'sess-eof-huge-3' && r.index_text === 'EOF 超长行收尾后的新消息' && r.ordinal === 2
      )
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Antigravity 采集器: 跨批次重复 step_index 传 keepFirst 保留首见记录，且后续批次推断项目时回填早期 null 记录', async () => {
  const root = makeTempDir('corvus-agy-crossbatch-')
  try {
    const dataDir = path.join(root, 'data')
    const brainDir = path.join(root, 'brain')
    const logsDir = path.join(brainDir, 'conv-cross-1', '.system_generated', 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const logPath = path.join(logsDir, 'transcript_full.jsonl')

    // 第一批：step 10 没有提到任何项目路径 -> project_slug 应为 null
    fs.writeFileSync(
      logPath,
      `${JSON.stringify({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-03T10:00:00.000Z',
        content: '第一批首次出现的第 10 步'
      })}\n`,
      'utf8'
    )

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({
      homeDir: '/Users/tester',
      listProjects: async () => [
        {
          id: 'p-corvus',
          name: 'Corvus',
          kind: 'git',
          hostId: 'local',
          path: '/Users/tester/github/corvus'
        }
      ],
      execGitCommonDir: () => null
    })
    await resolver.refreshFromHost()

    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: path.join(root, 'no-codex'),
      codexArchivedDir: path.join(root, 'no-archived'),
      antigravityBrainDir: brainDir
    })

    await manager.runTick()
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].ordinal, 10)
    assert.equal(sink.records[0].index_text, '第一批首次出现的第 10 步')
    assert.equal(sink.records[0].project_slug, null)
    assert.deepEqual(sink.upsertOptionsLog[0], { keepFirst: true })
    assert.equal(sink.backfillCalls.length, 0)

    // 第二批：追加重复的 step 10（不同文本）以及提及 corvus 路径的 step 11
    const batch2 = [
      JSON.stringify({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-03T10:00:01.000Z',
        content: '第二批重复的第 10 步不应覆盖首见记录'
      }),
      JSON.stringify({
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:02.000Z',
        content: '查看 /Users/tester/github/corvus/panel/app.js 完成排查'
      })
    ]
    fs.appendFileSync(logPath, `${batch2.join('\n')}\n`, 'utf8')

    await manager.runTick()

    assert.equal(sink.records.length, 2)
    // 跨批次 keepFirst: true 保证第 10 步保留第一批原文
    const step10 = sink.records.find((r) => r.ordinal === 10)!
    const step11 = sink.records.find((r) => r.ordinal === 11)!
    assert.equal(step10.index_text, '第一批首次出现的第 10 步')
    assert.ok(sink.upsertOptionsLog.every((opt) => opt?.keepFirst === true))

    // 第二批推断出 corvus 后，调用 backfillSessionProjectIfNull 回填早期 null 记录
    assert.equal(sink.backfillCalls.length, 1)
    assert.deepEqual(sink.backfillCalls[0], {
      sourceKind: 'antigravity',
      sessionId: 'conv-cross-1',
      projectSlug: 'corvus'
    })
    assert.equal(step10.project_slug, 'corvus')
    assert.equal(step11.project_slug, 'corvus')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ProjectResolver: 两个不同路径的同名 Orca 项目生成不同稳定 slug，并保持映射一致', async () => {
  let reversedOrder = false
  const projectA = {
    id: 'proj-work-repo',
    name: 'repo',
    kind: 'git' as const,
    hostId: 'local',
    path: '/Users/tester/work/repo'
  }
  const projectB = {
    id: 'proj-personal-repo',
    name: 'repo',
    kind: 'git' as const,
    hostId: 'local',
    path: '/Users/tester/personal/repo'
  }

  const resolver = new ProjectResolver({
    homeDir: '/Users/tester',
    listProjects: async () => (reversedOrder ? [projectB, projectA] : [projectA, projectB]),
    listWorkspaces: async () => [
      {
        id: 'ws-work-1',
        kind: 'worktree',
        name: 'main',
        project: 'repo',
        projectId: 'proj-work-repo',
        path: '/Users/tester/work/repo-wt',
        branch: 'main',
        hostId: 'local'
      },
      {
        id: 'ws-personal-1',
        kind: 'worktree',
        name: 'main',
        project: 'repo',
        projectId: 'proj-personal-repo',
        path: '/Users/tester/personal/repo-wt',
        branch: 'main',
        hostId: 'local'
      }
    ],
    execGitCommonDir: () => null
  })

  const firstProjects = await resolver.refreshFromHost()
  assert.equal(firstProjects.length, 2)

  const slugA = resolver.resolveForCwd('/Users/tester/work/repo/src')
  const slugB = resolver.resolveForCwd('/Users/tester/personal/repo/src')
  assert.ok(slugA)
  assert.ok(slugB)
  assert.notEqual(slugA, slugB)
  assert.ok(slugA === 'repo' || /^repo-[0-9a-f]{6}$/.test(slugA))
  assert.ok(slugB === 'repo' || /^repo-[0-9a-f]{6}$/.test(slugB))
  assert.ok(slugA === 'repo' || slugB === 'repo')
  assert.ok(/^repo-[0-9a-f]{6}$/.test(slugA) || /^repo-[0-9a-f]{6}$/.test(slugB))

  // 工作区路径与活跃工作区上下文各自精确映射到对应消歧后的 slug
  assert.equal(resolver.resolveForCwd('/Users/tester/work/repo-wt/lib'), slugA)
  assert.equal(resolver.resolveForCwd('/Users/tester/personal/repo-wt/lib'), slugB)
  assert.equal(resolver.resolveActiveWorkspaceProject({ workspaceId: 'ws-work-1' }), slugA)
  assert.equal(resolver.resolveActiveWorkspaceProject({ workspaceId: 'ws-personal-1' }), slugB)
  // 同名歧义的 displayName 不应误猜
  assert.equal(resolver.resolveActiveWorkspaceProject({ displayName: 'main' }), null)
  assert.equal(resolver.resolveActiveWorkspaceProject({ displayName: 'repo' }), null)

  // 即使后续 Host 返回顺序反转，已分配的稳定 slug 必须保持不变
  reversedOrder = true
  await resolver.refreshFromHost()
  assert.equal(resolver.resolveForCwd('/Users/tester/work/repo/src'), slugA)
  assert.equal(resolver.resolveForCwd('/Users/tester/personal/repo/src'), slugB)
  assert.equal(resolver.resolveActiveWorkspaceProject({ workspaceId: 'ws-work-1' }), slugA)
  assert.equal(resolver.resolveActiveWorkspaceProject({ workspaceId: 'ws-personal-1' }), slugB)
})

test('CollectorManager: 检测 SQLite index_generation 变化后自动清空陈旧 cursors.json 并全量重扫', async () => {
  const root = makeTempDir('corvus-indexgen-')
  try {
    const dataDir = path.join(root, 'data')
    const sessionsDir = path.join(root, 'sessions')
    fs.mkdirSync(sessionsDir, { recursive: true })

    const filePath = path.join(sessionsDir, 'rollout-gen.jsonl')
    fs.writeFileSync(
      filePath,
      `${[
        JSON.stringify({ type: 'session_meta', payload: { id: 'sess-gen-1', cwd: '/Users/tester/github/corvus' } }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '索引代际校验记录' }] }
        })
      ].join('\n')}\n`,
      'utf8'
    )

    const sink = new MemoryCollectorSink()
    sink.indexGeneration = 'gen-001'
    const resolver = new ProjectResolver({ homeDir: '/Users/tester', execGitCommonDir: () => null })

    const manager1 = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain')
    })

    const r1 = await manager1.runTick()
    assert.equal(r1.filesScanned, 1)
    assert.equal(sink.records.length, 1)

    const cursorsFile = path.join(dataDir, '.index', 'cursors.json')
    const persisted1 = JSON.parse(fs.readFileSync(cursorsFile, 'utf8'))
    assert.equal(persisted1.indexGeneration, 'gen-001')

    // 模拟 fts.db 被外部删除/重建（新 generation = gen-002，且库内 records 为空），重启 CollectorManager
    sink.records = []
    sink.indexGeneration = 'gen-002'

    const manager2 = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: sessionsDir,
      codexArchivedDir: path.join(root, 'archived'),
      antigravityBrainDir: path.join(root, 'brain')
    })

    const persistedAfterLoad = JSON.parse(fs.readFileSync(cursorsFile, 'utf8'))
    assert.equal(persistedAfterLoad.indexGeneration, 'gen-002')
    assert.deepEqual(persistedAfterLoad.files, {})

    const r2 = await manager2.runTick()
    assert.equal(r2.filesScanned, 1)
    assert.equal(sink.records.length, 1)
    assert.equal(sink.records[0].index_text, '索引代际校验记录')

    // 模拟运行期 generation 变化（未重启 manager2），runTick 开头应立即感知并重扫
    sink.records = []
    sink.indexGeneration = 'gen-003'
    const r3 = await manager2.runTick()
    assert.equal(r3.filesScanned, 1)
    assert.equal(sink.records.length, 1)

    const persisted3 = JSON.parse(fs.readFileSync(cursorsFile, 'utf8'))
    assert.equal(persisted3.indexGeneration, 'gen-003')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Claude Code 采集器: 目录发现（含深度/隐藏/环路防护）、清洗、增量回填与状态统计', async () => {
  const root = makeTempDir('corvus-claude-test-')
  try {
    const dataDir = path.join(root, 'data')
    const claudeDir = path.join(root, 'claude-projects')
    const projDir = path.join(claudeDir, '-Users-tester-github-corvus')
    const subagentsDir = path.join(projDir, 'claude-sess-main', 'subagents')
    const tooDeepDir = path.join(subagentsDir, 'too-deep')
    const hiddenDir = path.join(claudeDir, '.hidden-proj')
    fs.mkdirSync(subagentsDir, { recursive: true })
    fs.mkdirSync(tooDeepDir, { recursive: true })
    fs.mkdirSync(hiddenDir, { recursive: true })

    // 创建隐藏文件、超深目录文件与符号链接环路，验证发现逻辑全部安全跳过
    fs.writeFileSync(path.join(hiddenDir, 'ignored.jsonl'), '{}\n', 'utf8')
    fs.writeFileSync(path.join(projDir, '.hidden.jsonl'), '{}\n', 'utf8')
    fs.writeFileSync(path.join(tooDeepDir, 'deep.jsonl'), '{}\n', 'utf8')
    fs.symlinkSync(claudeDir, path.join(projDir, 'loop-link'))

    // 会话 1：前两行是 queue-operation（不含 cwd），后续行才出现 cwd，且包含 <system-reminder>、thinking、tool_use 与 tool_result
    const mainFile = path.join(projDir, 'claude-sess-main.jsonl')
    const batch1Lines = [
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-12-06T08:00:00.000Z',
        sessionId: 'claude-sess-main'
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-sess-main',
        timestamp: '2026-12-06T08:00:01.000Z',
        message: {
          role: 'user',
          content: '<system-reminder>internal injected reminder</system-reminder>\n请帮我排查 Claude 采集器早期无 cwd 的会话'
        }
      })
    ]
    fs.writeFileSync(mainFile, `${batch1Lines.join('\n')}\n`, 'utf8')

    // 子代理文件（深度 3，无显式 sessionId 字段时应从文件名推导 fallback sessionId）
    const subFile = path.join(subagentsDir, 'agent-helper-01.jsonl')
    const subLine = JSON.stringify({
      type: 'assistant',
      cwd: '/Users/tester/github/corvus',
      timestamp: '2026-12-06T08:01:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '这段内部思考不应被索引' },
          { type: 'text', text: '子代理已确认核心逻辑 ✅' },
          { type: 'tool_use', name: 'Read', input: { file_path: '/Users/tester/github/corvus/panel/app.js' } }
        ]
      }
    })
    fs.writeFileSync(subFile, `${subLine}\n`, 'utf8')

    const discovered = discoverClaudeFiles(claudeDir)
    assert.equal(discovered.length, 2)
    assert.ok(discovered.every((f) => f.source === 'claude'))
    assert.ok(discovered.some((f) => f.filePath === mainFile))
    assert.ok(discovered.some((f) => f.filePath === subFile))

    const sink = new MemoryCollectorSink()
    const resolver = new ProjectResolver({
      homeDir: '/Users/tester',
      listProjects: async () => [
        {
          id: 'proj-corvus',
          name: 'Corvus',
          kind: 'git',
          hostId: 'local',
          path: '/Users/tester/github/corvus'
        }
      ],
      execGitCommonDir: () => null
    })
    await resolver.refreshFromHost()

    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: path.join(root, 'no-codex'),
      codexArchivedDir: path.join(root, 'no-archived'),
      claudeProjectsDir: claudeDir,
      antigravityBrainDir: path.join(root, 'no-brain')
    })

    // 第一轮：mainFile 尚未出现 cwd -> project_slug 为 null；subFile 已有 cwd -> corvus
    const t1 = await manager.runTick()
    assert.equal(t1.filesScanned, 2)
    assert.equal(t1.pendingFiles, 0)

    const mainRecs1 = sink.records.filter((r) => r.session_id === 'claude-sess-main')
    assert.equal(mainRecs1.length, 1)
    assert.equal(mainRecs1[0].source_kind, 'claude')
    assert.equal(mainRecs1[0].project_slug, null)
    assert.equal(mainRecs1[0].role, 'user')
    assert.equal(mainRecs1[0].index_text, '请帮我排查 Claude 采集器早期无 cwd 的会话')
    assert.ok(!mainRecs1[0].index_text.includes('system-reminder'))
    assert.equal(readExactSlice(mainFile, mainRecs1[0].byte_offset, mainRecs1[0].byte_len), batch1Lines[1])

    const subRecs = sink.records.filter((r) => r.session_id === 'sub:agent-helper-01')
    assert.equal(subRecs.length, 1)
    assert.equal(subRecs[0].project_slug, 'corvus')
    assert.ok(subRecs[0].index_text.includes('子代理已确认核心逻辑 ✅'))
    assert.ok(subRecs[0].index_text.includes('[tool_calls] Read('))
    assert.ok(!subRecs[0].index_text.includes('这段内部思考不应被索引'))

    // 回归测试：子代理携带父会话相同 sessionId 时绝不可触发 relocate/互删父记录，且结构化 password 与 tool_result 注入均被清洗
    const sameIdSubFile = path.join(subagentsDir, 'agent-shared-id.jsonl')
    fs.writeFileSync(
      sameIdSubFile,
      [
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-sess-main',
          cwd: '/Users/tester/github/corvus',
          timestamp: '2026-12-06T08:01:30.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', name: 'Login', input: { username: 'alice', password: 'plain-secret-password-999' } }]
          }
        }),
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-sess-main',
          cwd: '/Users/tester/github/corvus',
          timestamp: '2026-12-06T08:01:35.000Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', content: '<system-reminder>FORBIDDEN_HOST_REMINDER</system-reminder>\nreal tool output ok' }]
          }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const tSub = await manager.runTick()
    assert.equal(tSub.filesScanned, 1)
    assert.equal(sink.records.filter((r) => r.session_id === 'claude-sess-main').length, 1)
    const sharedSubRecs = sink.records.filter((r) => r.session_id === 'claude-sess-main:sub:agent-shared-id')
    assert.equal(sharedSubRecs.length, 2)
    assert.ok(!sharedSubRecs[0].index_text.includes('plain-secret-password-999'))
    assert.ok(sharedSubRecs[0].index_text.includes('[REDACTED_SECRET]'))
    assert.ok(!sharedSubRecs[1].index_text.includes('FORBIDDEN_HOST_REMINDER'))
    assert.ok(sharedSubRecs[1].index_text.includes('real tool output ok'))

    // 第二轮：向 mainFile 追加含 cwd 的第 3/4/5 行（含 tool_use、tool_result 与 isMeta 跳过）
    const batch2Lines = [
      JSON.stringify({
        type: 'user',
        isMeta: true,
        sessionId: 'claude-sess-main',
        cwd: '/Users/tester/github/corvus',
        timestamp: '2026-12-06T08:02:00.000Z',
        message: { role: 'user', content: '元指令消息应被跳过' }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-sess-main',
        cwd: '/Users/tester/github/corvus',
        timestamp: '2026-12-06T08:02:05.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '隐藏推理过程' },
            { type: 'tool_use', name: 'Bash', input: { command: 'orca plugin test .' } }
          ]
        }
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-sess-main',
        cwd: '/Users/tester/github/corvus',
        timestamp: '2026-12-06T08:02:10.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'all 12 tests passed' }]
        }
      })
    ]
    fs.appendFileSync(mainFile, `${batch2Lines.join('\n')}\n`, 'utf8')

    const t2 = await manager.runTick()
    assert.equal(t2.filesScanned, 1)

    const mainRecs2 = sink.records.filter((r) => r.session_id === 'claude-sess-main')
    assert.equal(mainRecs2.length, 3)
    assert.deepEqual(
      mainRecs2.map((r) => r.role),
      ['user', 'tool_call', 'tool_result']
    )
    // 验证 cwd 后续到达时回填了早期 null 记录
    assert.ok(mainRecs2.every((r) => r.project_slug === 'corvus'))
    assert.ok(
      sink.backfillCalls.some(
        (c) => c.sourceKind === 'claude' && c.sessionId === 'claude-sess-main' && c.projectSlug === 'corvus'
      )
    )
    assert.ok(mainRecs2.every((r) => !r.index_text.includes('元指令消息应被跳过')))
    assert.ok(mainRecs2.every((r) => !r.index_text.includes('隐藏推理过程')))

    const status = manager.getStatus()
    assert.equal(status.collectors.claude.source, 'claude')
    assert.equal(status.collectors.claude.files_scanned, 4)
    assert.equal(status.collectors.claude.records_indexed, 6)
    assert.equal(status.collectors.claude.pending_files, 0)
    assert.equal(status.collectors.claude.last_error, null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Antigravity 增强归属: resolveBySessionId、SYSTEM_MESSAGE 路径线索（不入库）、tool_calls 与真实 git worktree 解析', async () => {
  const root = makeTempDir('corvus-agy-attr-')
  try {
    const dataDir = path.join(root, 'data')
    const brainDir = path.join(root, 'brain')
    const mainRepo = path.join(root, 'repos', 'corvus')
    const worktreeDir = path.join(root, 'worktrees', 'agy-subagent-wt')
    fs.mkdirSync(mainRepo, { recursive: true })
    fs.mkdirSync(path.dirname(worktreeDir), { recursive: true })

    // 初始化真实主仓库与独立 git worktree，验证 guessProjectFromPath 的 git-common-dir 解析
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@corvus.local'], { cwd: mainRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Corvus Test'], { cwd: mainRepo, stdio: 'ignore' })
    fs.writeFileSync(path.join(mainRepo, 'README.md'), '# corvus\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'ignore' })
    execFileSync('git', ['worktree', 'add', '-b', 'feat-subagent', worktreeDir], {
      cwd: mainRepo,
      stdio: 'ignore'
    })
    const worktreeSrcDir = path.join(worktreeDir, 'src')
    fs.mkdirSync(worktreeSrcDir, { recursive: true })
    const worktreeFile = path.join(worktreeSrcDir, 'panel.tsx')
    fs.writeFileSync(worktreeFile, 'export {}\n', 'utf8')

    // 会话 A：无任何路径文本，但 Orca agent.listSessions 已知该 sessionId 属于 corvus
    const convALogs = path.join(brainDir, 'conv-by-session-a', '.system_generated', 'logs')
    fs.mkdirSync(convALogs, { recursive: true })
    fs.writeFileSync(
      path.join(convALogs, 'transcript_full.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-06T09:00:00.000Z',
        content: '纯概念讨论，没有任何文件路径'
      })}\n`,
      'utf8'
    )

    // 会话 B：仅在 SYSTEM_MESSAGE 的 Active Workspaces 中携带主仓/worktree 路径；验证归属成功且 SYSTEM_MESSAGE 绝不入 L0
    const convBLogs = path.join(brainDir, 'conv-by-sysmsg-b', '.system_generated', 'logs')
    fs.mkdirSync(convBLogs, { recursive: true })
    fs.writeFileSync(
      path.join(convBLogs, 'transcript_full.jsonl'),
      `${[
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          content: [
            '<user_information>',
            'Active Workspaces:',
            `- ${worktreeDir}`,
            `Command Working Directory: ${worktreeDir}`,
            'SECRET_SYSTEM_MARKER_NEVER_INDEX',
            '</user_information>'
          ].join('\n')
        }),
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-06T09:05:00.000Z',
          content: '帮我检查当前分支改动'
        })
      ].join('\n')}\n`,
      'utf8'
    )

    // 会话 C：仅在 tool_calls 参数中出现 worktree 文件路径（非 Orca 注册目录，依赖 git-common-dir 归属到主仓 corvus）
    const convCLogs = path.join(brainDir, 'conv-by-toolcall-c', '.system_generated', 'logs')
    fs.mkdirSync(convCLogs, { recursive: true })
    fs.writeFileSync(
      path.join(convCLogs, 'transcript_full.jsonl'),
      `${[
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-06T09:10:00.000Z',
          content: '先看一眼侧栏面板文件'
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-06T09:10:05.000Z',
          content: '读取面板源码',
          tool_calls: [{ name: 'read_file', arguments: { Path: worktreeFile } }]
        })
      ].join('\n')}\n`,
      'utf8'
    )

    const resolver = new ProjectResolver({
      homeDir: '/Users/tester',
      listProjects: async () => [
        {
          id: 'proj-corvus',
          name: 'Corvus',
          kind: 'git',
          hostId: 'local',
          path: mainRepo
        }
      ],
      listWorkspaces: async () => [
        {
          id: 'ws-corvus-main',
          kind: 'worktree',
          name: 'main',
          project: 'Corvus',
          projectId: 'proj-corvus',
          path: mainRepo,
          branch: 'main',
          hostId: 'local'
        }
      ],
      listSessions: async () => [
        {
          sessionId: 'conv-by-session-a',
          agent: 'antigravity',
          title: 'Session A',
          workspaceId: 'ws-corvus-main',
          hostId: 'local',
          branch: 'main',
          createdAt: 1796547600000,
          updatedAt: 1796547600000,
          messageCount: 1,
          totalTokens: 100,
          running: false
        }
      ]
    })
    await resolver.refreshFromHost()

    // 验证 ProjectResolver 新方法与边界保护（绝不为 /tmp 或相对路径制造假 slug）
    assert.equal(resolver.resolveBySessionId('conv-by-session-a'), 'corvus')
    assert.equal(resolver.resolveBySessionId('unknown-session'), null)
    assert.equal(resolver.guessProjectFromPath(worktreeDir), 'corvus')
    assert.equal(resolver.guessProjectFromPath(worktreeFile), 'corvus')
    assert.equal(resolver.guessProjectFromPath('/tmp'), null)
    assert.equal(resolver.guessProjectFromPath('/tmp/random-unregistered-dir'), null)
    assert.equal(resolver.guessProjectFromPath('panel/app.js'), null)

    const sink = new MemoryCollectorSink()
    const manager = new CollectorManager({
      dataDir,
      sink,
      resolver,
      codexSessionsDir: path.join(root, 'no-codex'),
      codexArchivedDir: path.join(root, 'no-archived'),
      claudeProjectsDir: path.join(root, 'no-claude'),
      antigravityBrainDir: brainDir
    })

    const tick = await manager.runTick()
    assert.equal(tick.filesScanned, 3)

    // 会话 A 通过 resolveBySessionId 归属 corvus
    const recsA = sink.records.filter((r) => r.session_id === 'conv-by-session-a')
    assert.equal(recsA.length, 1)
    assert.equal(recsA[0].project_slug, 'corvus')

    // 会话 B 通过 SYSTEM_MESSAGE Active Workspaces（且经过 worktree git-common-dir）归属 corvus，且 SYSTEM_MESSAGE 绝不入 L0
    const recsB = sink.records.filter((r) => r.session_id === 'conv-by-sysmsg-b')
    assert.equal(recsB.length, 1)
    assert.equal(recsB[0].ordinal, 1)
    assert.equal(recsB[0].project_slug, 'corvus')
    assert.equal(recsB[0].index_text, '帮我检查当前分支改动')
    assert.ok(sink.records.every((r) => !r.index_text.includes('SECRET_SYSTEM_MARKER_NEVER_INDEX')))

    // 会话 C 通过 tool_calls 里的 worktree 文件路径归属 corvus，并回填第 1 步
    const recsC = sink.records.filter((r) => r.session_id === 'conv-by-toolcall-c')
    assert.equal(recsC.length, 2)
    assert.ok(recsC.every((r) => r.project_slug === 'corvus'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('宿主失败和截断保留历史归属，派发只选本轮确认的项目', async t => {
  const root = makeTempDir('corvus-resolve-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'repository'))
  fs.symlinkSync(path.join(root, 'repository'), path.join(root, 'alias'))
  let state = 0
  const resolver = new ProjectResolver({
    execGitCommonDir: () => null,
    initialProjects: [{ slug: 'disk', name: 'Disk', repo_root: '/work', worktree_paths: [], orca_project_id: 'old', updated_at: '' }],
    listProjects: async () => {
      if (state === 1) throw new Error('Host unavailable')
      return { projects: state === 0 ? [{ id: 'one', name: 'Alpha', kind: 'folder', path: path.join(root, 'repository'), hostId: 'local' }] : [], truncated: state === 2 }
    },
    listWorkspaces: async () => {
      if (state === 1) throw new Error('Host unavailable')
      return { workspaces: state === 0 ? [{ id: 'ws', projectId: 'one', name: 'worktree', kind: 'folder', path: '/checkout', branch: null, hostId: 'local' }] : [], truncated: state === 2 }
    },
    listSessions: async () => {
      if (state === 1) throw new Error('Host unavailable')
      return { sessions: state === 0 ? [{ sessionId: 's', workspaceId: 'ws', agent: 'codex', title: '', hostId: 'local',
        branch: null, createdAt: null, updatedAt: 0, messageCount: 0, totalTokens: 0, running: true }] : [], truncated: state === 2 }
    }
  })
  for (state = 0; state < 3; state++) {
    await resolver.refreshFromHost()
    assert.deepEqual(resolver.getKnownProjects(true).map(p => p.slug), state === 0 ? ['alpha'] : [])
    assert.equal(resolver.resolveForCwd(path.join(root, 'alias')), 'alpha')
    assert.equal(resolver.resolveForCwd('/checkout/sub'), 'alpha')
    assert.equal(resolver.resolveBySessionId('s'), 'alpha')
    assert.equal(resolver.guessProjectFromText('see /work/file'), 'disk')
    assert.equal(resolver.guessProjectFromText('/Users/a/tmp/work/file'), null)
    assert.equal(resolver.guessProjectFromText('/checkout/a plus /work/b'), null)
    assert.equal(resolver.guessProjectFromText('/checkout/a', ['/work/b']), null)
  }
})

test('热采集只探测已知文件及活跃目录，防抖、并存 session、过期游标和私有权限', async t => {
  const root = makeTempDir('corvus-hot-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'sessions')
  fs.mkdirSync(dir)
  const first = path.join(dir, 'first.jsonl')
  const second = path.join(dir, 'second.jsonl')
  const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: 'same' } }) + '\n'
  const row = (text: string) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: text } }) + '\n'
  fs.writeFileSync(first, meta + row('first'))
  let now = Date.now()
  const sink = new MemoryCollectorSink()
  const resolver = new ProjectResolver({ execGitCommonDir: () => null })
  const manager = new CollectorManager({ dataDir: root, codexSessionsDir: dir, codexArchivedDir: path.join(root, 'archive'),
    antigravityBrainDir: path.join(root, 'brain'), resolver, sink, now: () => now })
  await manager.runTick()
  const cursors = path.join(root, '.index', 'cursors.json')
  assert.equal(fs.statSync(cursors).mode & 0o777, 0o600)
  const discover = t.mock.method(manager, 'discoverAllFiles' as never, () => { throw new Error('热路径不应全盘发现') })
  const refresh = t.mock.method(resolver, 'refreshFromHost', () => { throw new Error('热路径不应请求宿主') })
  fs.writeFileSync(second, meta + row('second'))
  fs.utimesSync(dir, now / 1000 + 1, now / 1000 + 1)
  fs.appendFileSync(first, row('first update'))
  assert.equal(manager.syncHotFiles().recordsIndexed, 2)
  const ids = new Set(sink.records.map(r => r.session_id))
  assert.equal(ids.size, 2)
  fs.appendFileSync(second, row('second update'))
  assert.equal(manager.syncHotFiles().filesScanned, 0)
  now += 2001
  assert.equal(manager.syncHotFiles().recordsIndexed, 1)
  assert.deepEqual(new Set(sink.records.map(r => r.session_id)), ids)
  assert.deepEqual(sink.relocations, [])
  assert.deepEqual(sink.deletedFiles, [])
  assert.equal(discover.mock.callCount(), 0)
  assert.equal(refresh.mock.callCount(), 0)
  discover.mock.restore()
  fs.unlinkSync(second)
  await manager.runTick()
  now += 86_400_001
  await manager.runTick()
  const saved = JSON.parse(fs.readFileSync(cursors, 'utf8'))
  assert.equal(saved.files[second], undefined)
  assert.ok(!Object.values(saved.sessionFiles).includes(second))
  assert.ok(saved.files[first])
})

test('Codex 首行哈希最多读取 1 MiB，迟到的 cwd 回填前批空归属', async t => {
  const root = makeTempDir('corvus-header-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { readFirstLineInfo } = await import('./codex')
  const file = path.join(root, 'large')
  fs.writeFileSync(file, 'x'.repeat(3 * 1024 * 1024))
  const fd = fs.openSync(file, 'r')
  const reads = t.mock.method(fs, 'readSync')
  try {
    readFirstLineInfo(fd, fs.statSync(file).size)
    assert.equal(reads.mock.calls.reduce((sum, call) => sum + Number(call.result), 0), 1024 * 1024)
  } finally { reads.mock.restore(); fs.closeSync(fd) }

  const log = path.join(root, 'logs')
  fs.mkdirSync(log)
  const rollout = path.join(log, 's.jsonl')
  fs.writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: '待归属' } }) + '\n')
  const sink = new MemoryCollectorSink()
  const manager = new CollectorManager({ dataDir: root, codexSessionsDir: log, codexArchivedDir: path.join(root, 'archive'),
    antigravityBrainDir: path.join(root, 'brain'), resolver: new ProjectResolver({ execGitCommonDir: () => null }), sink })
  await manager.runTick()
  assert.equal(sink.records[0].project_slug, null)
  fs.appendFileSync(rollout, JSON.stringify({ type: 'turn_context', payload: { cwd: '/repo/confirmed' } }) + '\n')
  await manager.runTick()
  assert.equal(sink.records[0].project_slug, 'confirmed')
})

test('Antigravity 归属仅来自清洗后的完整正文及结构化路径，注入不能触发回填', async t => {
  const root = makeTempDir('corvus-ag-routing-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sink = new MemoryCollectorSink()
  const resolver = new ProjectResolver({ execGitCommonDir: () => null,
    initialProjects: ['alpha', 'beta'].map(slug => ({ slug, name: slug, orca_project_id: slug,
      repo_root: '/repo/' + slug, worktree_paths: [], updated_at: '' })) })
  const injection = '<environment_context>cwd /repo/beta/hidden</environment_context>'
  const cases = [
    ['only-injection', { source: 'USER', content: '继续对话 ' + injection, arbitrary: '/repo/beta/metadata' }, null],
    ['real-path', { source: 'USER', content: '检查 /repo/alpha/file ' + injection }, 'alpha'],
    ['fake-argument', { source: 'MODEL', tool_calls: [{ name: 'tool', arguments: { description: '/repo/beta/untrusted' } }] }, null],
    ['structured', { source: 'MODEL', content: injection, tool_calls: [{ name: 'read', arguments: { Path: '/repo/alpha/main' } }] }, 'alpha'],
    ['truncated-ambiguous', { source: 'MODEL', type: 'GENERIC', content: '/repo/alpha/a ' + 'x'.repeat(2500) + ' /repo/beta/b ' + 'y'.repeat(2500) }, null]
  ] as const
  for (const [id, row] of cases) {
    const logs = path.join(root, 'brain', id, '.system_generated', 'logs')
    fs.mkdirSync(logs, { recursive: true })
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), [
      { source: 'USER', content: '早期会话', step_index: 0 }, { ...row, step_index: 1 }
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
  }
  const manager = new CollectorManager({ dataDir: root, sink, resolver, codexSessionsDir: path.join(root, 'sessions'),
    codexArchivedDir: path.join(root, 'archived'), antigravityBrainDir: path.join(root, 'brain') })
  await manager.runTick()
  for (const [id, , expected] of cases) {
    assert.deepEqual(sink.records.filter(r => r.session_id === id).map(r => r.project_slug), [expected, expected], id)
  }
})

test('Codex 并存文件按非归档和路径排序绑定 ID，mtime 逆序重建仍返回同一原文', async t => {
  const { CorvusStore } = await import('../core/store.ts')
  const root = makeTempDir('corvus-codex-binding-')
  const store = new CorvusStore(root)
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const sessions = path.join(root, 'sessions')
  const archive = path.join(root, 'archive')
  for (const dir of [sessions, archive]) fs.mkdirSync(dir)
  const files = [path.join(sessions, 'a.jsonl'), path.join(sessions, 'b.jsonl'), path.join(archive, '0.jsonl')]
  const write = (i: number) => fs.writeFileSync(files[i], [
    { type: 'session_meta', payload: { session_id: 'same', cwd: '/repo/alpha' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'stable ' + i } }
  ].map(r => JSON.stringify(r)).join('\n') + '\n')
  const now = Date.now()
  const options = { dataDir: root, sink: store, resolver: new ProjectResolver({ execGitCommonDir: () => null }),
    codexSessionsDir: sessions, codexArchivedDir: archive, antigravityBrainDir: path.join(root, 'brain'), maxFilesPerTick: 1 }
  let manager = new CollectorManager(options)
  const refs = () => Object.fromEntries(store.search({ query: 'stable' }).hits.map(h => [h.preview, h.ref]))
  // 先只有归档副本，加入另外两个文件后必须迁移旧指针，避免相同 ordinal 被覆盖。
  write(2)
  await manager.runTick()
  assert.equal(refs()['stable 2'], 'codex:same#ord:1')
  write(0)
  write(1)
  for (let i = 0; i < 3; i++) await manager.runTick()
  const original = refs()
  assert.equal(original['stable 0'], 'codex:same#ord:1')
  assert.equal(new Set(Object.values(original)).size, 3)
  for (const order of [[2, 1, 0], [1, 0, 2]]) {
    store.rebuildIndex({ clearRaw: true })
    for (const [i, n] of order.entries()) fs.utimesSync(files[n], (now - i * 2000) / 1000, (now - i * 2000) / 1000)
    manager = new CollectorManager(options)
    for (const n of order) {
      assert.equal((await manager.runTick()).recordsIndexed, 1)
      assert.equal(refs()['stable ' + n], original['stable ' + n])
    }
    assert.deepEqual(refs(), original)
  }
})

test('单文件读取失败仅消耗小额预算，同轮健康文件推进，退避后重试', async t => {
  const root = makeTempDir('corvus-collector-io-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'sessions')
  fs.mkdirSync(dir)
  let now = Date.now()
  for (const id of ['broken', 'healthy']) {
    const file = path.join(dir, id + '.jsonl')
    fs.writeFileSync(file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: id } }) + '\n')
    const ts = (now - (id === 'broken' ? 0 : 1000)) / 1000
    fs.utimesSync(file, ts, ts)
  }
  const sink = new MemoryCollectorSink()
  const manager = new CollectorManager({ dataDir: root, sink, resolver: new ProjectResolver(), now: () => now,
    codexSessionsDir: dir, codexArchivedDir: path.join(root, 'archive'), antigravityBrainDir: path.join(root, 'brain'),
    maxBytesPerTick: 64 * 1024, maxFilesPerTick: 2 })
  const original = fs.openSync
  const hook = t.mock.method(fs, 'openSync', (...args: Parameters<typeof original>) => {
    if (args[0] === path.join(dir, 'broken.jsonl')) throw new Error('模拟单文件读取失败')
    return original(...args)
  })
  const batch = await manager.runTick()
  assert.equal(batch.recordsIndexed, 1)
  assert.deepEqual(sink.records.map(r => r.index_text), ['healthy'])
  assert.match(manager.getStatus().collectors.codex.last_error!, /单文件读取失败/)
  hook.mock.restore()
  assert.equal((await manager.runTick()).filesScanned, 0)
  now += 60_001
  assert.equal((await manager.runTick()).recordsIndexed, 1)
  assert.deepEqual(sink.records.map(r => r.index_text), ['healthy', 'broken'])
  assert.equal(manager.getStatus().collectors.codex.last_error, null)
})

test('宿主项目移动目录或重启后，同一 projectId 沿用 slug，另一个同名项目独立', async () => {
  let moved = false
  const options = { listProjects: async () => ({ truncated: false, projects: [
    { id: 'id-A', name: 'Project', kind: 'folder' as const, hostId: 'local', path: moved ? '/repo/moved' : '/repo/initial' },
    { id: 'id-B', name: 'Project', kind: 'folder' as const, hostId: 'local', path: '/repo/second' }
  ] }) }
  const resolver = new ProjectResolver(options)
  const before = await resolver.refreshFromHost()
  const slug = resolver.resolveForCwd('/repo/initial')!
  moved = true
  for (const current of [resolver, new ProjectResolver({ ...options, initialProjects: before })]) {
    const projects = await current.refreshFromHost()
    assert.equal(projects.length, 2)
    assert.equal(current.resolveForCwd('/repo/moved'), slug)
    assert.equal(current.guessProjectFromPath('/repo/initial/file'), null)
    assert.equal(projects.find(p => p.orca_project_id === 'id-A')?.repo_root, '/repo/moved')
    assert.notEqual(current.resolveForCwd('/repo/second'), slug)
  }
})

test('pi、研读笔记共用 FTS 与原文回读，笔记改写移除旧段落并保持游标幂等', async t => {
  const { CorvusStore } = await import('../core/store')
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'corvus-personal-'))
  const piDir = path.join(root,'pi')
  const notesRoot = path.join(root,'notes-root')
  const notes = path.join(notesRoot,'notes')
  fs.mkdirSync(path.join(piDir,'nested','repo'),{ recursive: true })
  fs.mkdirSync(notes,{ recursive: true })
  const store = new CorvusStore(path.join(root,'data'))
  t.after(() => { store.close(); fs.rmSync(root,{ recursive: true, force: true }) })
  const message = (role: string, content: unknown) => ({ type: 'message', message: { role, content } })
  const messages = [message('system','系统禁入'), message('assistant',[{ type: 'toolCall', text: '工具禁入' },{ type: 'text', text: '助手注解' }]),
    message('user',[{ type: 'text', text: '按段落核验原文' }]), message('toolResult','巨大输出')]
  for (const [id,cwd] of [['source',path.join(root,'repo')],['study',notes]]) {
    fs.writeFileSync(path.join(piDir,'nested','repo',id + '.jsonl'),[{ type: 'session', id, cwd },...messages].map(m => JSON.stringify(m)).join('\n')+'\n')
  }
  const file = path.join(notes,'研究.md')
  const original = '# 混合索引\n\n只有短词走前缀。\n\n## 开销\n读取源文件。\n'
  fs.writeFileSync(file,original)
  const options = { dataDir: store.dataDir, sink: store, resolver: new ProjectResolver({ execGitCommonDir: () => null }),
    codexSessionsDir: '', codexArchivedDir: '', antigravityBrainDir: '', piSessionsDir: piDir, notesDir: notesRoot }
  const manager = new CollectorManager(options)
  await manager.runTick()
  assert.equal((await manager.runTick()).recordsIndexed,0)
  const search = (query: string) => store.search({ query, scope: 'l0' }).hits
  assert.equal(search('禁入').length,0)
  assert.equal(search('巨大输出').length,0)
  assert.deepEqual(search('按段落核验原文').map(r => r.project).sort(),['personal','repo'])
  const ref = search('只有短词')[0].ref
  assert.equal(store.verifyQuote(ref,'短词走前缀','personal'),true)
  assert.equal(store.verifyQuote(ref,'短词走前缀','repo'),false)
  assert.equal(store.verifyQuote('pi:source#ord:3','段落核验原文','personal'),true)
  assert.equal(store.verifyQuote('pi:source#ord:3','段落核验原文','another'),false)
  assert.equal(store.verifyQuote('pi:source#ord:2','助手注解','personal'),false)
  assert.equal(fs.readFileSync(file,'utf8'),original)
  fs.writeFileSync(file,'# 新标题\n\n笔记内容已替换。')
  await new CollectorManager(options).runTick()
  assert.equal(search('只有短词').length,0)
  assert.equal(search('内容已替换').length,1)
  assert.throws(() => store.getContext(ref))
  assert.equal((await new CollectorManager(options).runTick()).recordsIndexed,0)
})

test('研读笔记按预算与段落上限退避，等长改写后拒绝旧引用并重新发现新版本', async t => {
  const { CorvusStore } = await import('../core/store')
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'corvus-note-budget-'))
  const notes = path.join(root,'notes')
  fs.mkdirSync(notes)
  const store = new CorvusStore(path.join(root, 'data'))
  t.after(() => { store.close(); fs.rmSync(root,{ recursive: true, force: true }) })
  const manager = new CollectorManager({ dataDir: store.dataDir, sink: store, resolver: new ProjectResolver(),
    codexSessionsDir: '', codexArchivedDir: '', antigravityBrainDir: '', notesDir: notes, maxBytesPerTick: 65536, maxLineBytes: 512 })
  const file = path.join(notes,'valid.md')
  fs.writeFileSync(file,'第一段保持不变\n\n第二段修改之前')
  fs.writeFileSync(path.join(notes,'big.md'), 'x'.repeat(65537))
  fs.writeFileSync(path.join(notes,'section.md'), '中'.repeat(200))
  await manager.runTick()
  const cursorPath = path.join(store.dataDir,'.index','cursors.json')
  const cursors = JSON.parse(fs.readFileSync(cursorPath,'utf8')).files
  for (const name of ['big.md','section.md']) assert.ok(cursors[path.join(notes,name)].rejectedVersion)
  assert.equal((await manager.runTick()).filesScanned,0)
  const ref = store.search({ query: '第一段保持不变' }).hits[0].ref
  assert.ok(store.verifyQuote(ref,'第一段保持','personal'))
  fs.writeFileSync(file,'第一段保持不变\n\n第二段修改之后')
  assert.equal(store.verifyQuote(ref,'第一段保持','personal'),false)
  assert.throws(() => store.getContext(ref),/变更/)
  assert.deepEqual(store.takeStalePersonalFiles(),[file])
  assert.equal(store.verifyQuote(ref,'第一段保持','personal'),false)
  await manager.runTick()
  const next = store.search({ query: '第一段保持不变' }).hits[0].ref
  assert.notEqual(next,ref)
  assert.ok(store.verifyQuote(next,'第一段保持','personal'))
  fs.writeFileSync(path.join(notes,'section.md'),'现已缩短到预算内')
  assert.equal((await manager.runTick()).recordsIndexed,1)
})

test('个人采集器拒绝符号链接和不可读目录，坏 pi 会话头保留旧索引且按文件版本退避', async t => {
  const { CorvusStore } = await import('../core/store')
  const { discoverPersonalFiles } = await import('./pi')
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'corvus-raw-root-'))
  const pi = path.join(root,'pi'), notes = path.join(root,'notes'), outside = path.join(root,'outside')
  for (const dir of [pi,notes,outside]) fs.mkdirSync(dir)
  const file = path.join(pi,'study.jsonl'), note = path.join(notes,'study.md')
  const session = (id: string) => [JSON.stringify({ type: 'session', id, cwd: root }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: '从原文核对会话' } })].join('\n')+'\n'
  fs.writeFileSync(file,session('s1'))
  fs.writeFileSync(note,'从原文核对笔记')
  fs.mkdirSync(path.join(outside,'nested'))
  fs.writeFileSync(path.join(outside,'nested','escaped.md'),'不可采集')
  fs.symlinkSync(outside,path.join(notes,'linked'))
  assert.deepEqual(discoverPersonalFiles(path.join(notes,'linked','nested'),'learning_note'),[])
  const blocked = path.join(notes, 'removed')
  fs.mkdirSync(blocked)
  const list = fs.readdirSync
  const denied = t.mock.method(fs,'readdirSync', (dir: string, ...args: any[]) => {
    if (dir === blocked) throw Object.assign(new Error('无权访问'),{ code: 'EACCES' })
    return Reflect.apply(list,fs,[dir,...args])
  })
  assert.deepEqual(discoverPersonalFiles(notes,'learning_note').map(r => r.filePath),[note])
  denied.mock.restore()
  const store = new CorvusStore(path.join(root,'data'))
  t.after(() => { store.close(); fs.rmSync(root,{ recursive: true, force: true }) })
  const options = { dataDir: store.dataDir, sink: store, resolver: new ProjectResolver({ execGitCommonDir: () => null }),
    codexSessionsDir: '', codexArchivedDir: '', antigravityBrainDir: '', piSessionsDir: pi, notesDir: notes }
  const manager = new CollectorManager(options)
  await manager.runTick()
  const search = (q: string) => store.search({ query: q }).hits[0].ref
  const piRef = search('核对会话'), noteRef = search('核对笔记')
  for (const [name,ref,quote] of [[file,piRef,'核对会话'],[note,noteRef,'核对笔记']]) {
    const target = path.join(outside,path.basename(name))
    fs.renameSync(name,target)
    fs.symlinkSync(target,name)
    assert.equal(store.verifyQuote(ref,quote,'personal'),false)
    assert.throws(() => store.getContext(ref))
    fs.unlinkSync(name)
    fs.renameSync(target,name)
  }
  fs.writeFileSync(file,'{"type":"broken"}\n')
  await manager.runTick()
  assert.ok(store.getRawRecordTimestamp(piRef))
  assert.match(manager.getStatus().collectors.pi.last_error!,/会话头/)
  assert.equal((await new CollectorManager(options).runTick()).filesScanned,0)
  fs.writeFileSync(file,session('s2'))
  await manager.runTick()
  assert.equal(store.getRawRecordTimestamp(piRef),undefined)
  assert.ok(store.verifyQuote('pi:s2#ord:1','核对会话','personal'))
})

test('未配置 notesDir 时不扫描默认家目录，切换或清空后自动清理旧索引且支持切回重采', async t => {
  const { CorvusStore } = await import('../core/store')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corvus-notes-opt-'))
  const notes1 = path.join(root, 'notes-one')
  const notes2 = path.join(root, 'notes-two')
  fs.mkdirSync(notes1, { recursive: true })
  fs.mkdirSync(notes2, { recursive: true })
  fs.writeFileSync(path.join(notes1, 'guide.md'), '# 原则\n\n保持配置可选且默认关闭。\n')
  fs.writeFileSync(path.join(notes2, 'handbook.md'), '# 切换\n\n新目录笔记应当即时可检索。\n')
  const store = new CorvusStore(path.join(root, 'data'))
  const prevEnv = process.env.CORVUS_NOTES_DIR
  process.env.CORVUS_NOTES_DIR = '   '
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CORVUS_NOTES_DIR
    else process.env.CORVUS_NOTES_DIR = prevEnv
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const manager = new CollectorManager({
    dataDir: store.dataDir, sink: store, resolver: new ProjectResolver({ execGitCommonDir: () => null }),
    codexSessionsDir: '', codexArchivedDir: '', claudeProjectsDir: '', antigravityBrainDir: '', piSessionsDir: ''
  })
  // 1. 空白环境变量视作未配置，不扫家目录
  const first = await manager.runTick()
  assert.equal(first.filesScanned, 0)
  assert.equal(manager.getStatus().collectors.learning_note.records_indexed, 0)

  // 2. 切入目录 1，可检索
  manager.setNotesDir(notes1)
  assert.equal((await manager.runTick()).filesScanned, 1)
  assert.equal(store.search({ query: '保持配置可选且默认关闭', scope: 'l0' }).hits.length, 1)

  // 3. 切换到目录 2：旧目录记录与游标自动清理，新目录可检索
  manager.setNotesDir(notes2)
  assert.equal((await manager.runTick()).filesScanned, 1)
  assert.equal(store.search({ query: '保持配置可选且默认关闭', scope: 'l0' }).hits.length, 0)
  assert.equal(store.search({ query: '新目录笔记应当即时可检索', scope: 'l0' }).hits.length, 1)

  // 4. 清空停用：目录 2 记录清零
  manager.setNotesDir('')
  assert.equal((await manager.runTick()).filesScanned, 0)
  assert.equal(store.search({ query: '新目录笔记应当即时可检索', scope: 'l0' }).hits.length, 0)

  // 5. 切回目录 1：因游标已清理，能够重新采集恢复检索
  manager.setNotesDir(notes1)
  assert.equal((await manager.runTick()).filesScanned, 1)
  assert.equal(store.search({ query: '保持配置可选且默认关闭', scope: 'l0' }).hits.length, 1)
})
