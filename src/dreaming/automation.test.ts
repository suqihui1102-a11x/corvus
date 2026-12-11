// Corvus v0.2-A: DreamingAutomationBridge 单元测试
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AutomationDreamingConfig } from '../types'
import {
  CORVUS_DREAMING_AUTOMATION_NAME,
  CORVUS_DREAMING_CREATION_KEY,
  DreamingAutomationBridge,
  MISSING_TARGET_ERROR,
  TRUNCATED_LIST_ERROR,
  isValidCronSchedule,
  type AutomationHostAdapter,
  type OrcaAutomationRow
} from './automation'

interface MockHostState {
  rows: OrcaAutomationRow[]
  truncated: boolean
  callOrder: Array<'list' | 'create' | 'update' | 'delete'>
  createCalls: Parameters<AutomationHostAdapter['create']>[0][]
  updateCalls: Parameters<AutomationHostAdapter['update']>[0][]
  deleteCalls: Parameters<AutomationHostAdapter['delete']>[0][]
  nextUpdateResult?: { updated: boolean; reason?: 'cancelled' | 'consent-unavailable' | 'changed' }
  nextDeleteResult?: { deleted: boolean; reason?: 'cancelled' | 'consent-unavailable' | 'changed' }
  throwOnList?: Error
  throwOnCreate?: Error
  throwOnUpdate?: Error
  throwOnDelete?: Error
}

function makeRow(overrides: Partial<OrcaAutomationRow> = {}): OrcaAutomationRow {
  return {
    id: 'auto-1',
    name: CORVUS_DREAMING_AUTOMATION_NAME,
    agent: 'codex',
    prompt: 'Consolidate memory',
    promptTruncated: false,
    projectId: null,
    hostId: null,
    workspaceId: null,
    workspaceMode: 'existing',
    schedule: '0 3 * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    nextRunAt: 1796340000000,
    lastRunAt: 1796253600000,
    createdByThisPlugin: true,
    ...overrides
  }
}

function createMockAdapter(initialRows: OrcaAutomationRow[] = []): {
  adapter: AutomationHostAdapter
  state: MockHostState
} {
  let idSeq = 100
  const state: MockHostState = {
    rows: initialRows.map((r) => ({ ...r })),
    truncated: false,
    callOrder: [],
    createCalls: [],
    updateCalls: [],
    deleteCalls: []
  }

  const adapter: AutomationHostAdapter = {
    list: async () => {
      state.callOrder.push('list')
      if (state.throwOnList) throw state.throwOnList
      return {
        automations: state.rows.map((r) => ({ ...r })),
        truncated: state.truncated
      }
    },
    create: async (params) => {
      state.callOrder.push('create')
      state.createCalls.push(params)
      if (state.throwOnCreate) throw state.throwOnCreate
      const automationId = `auto-${++idSeq}`
      state.rows.push(
        makeRow({
          id: automationId,
          name: params.name,
          agent: params.agent,
          prompt: params.prompt,
          projectId: params.projectId ?? null,
          hostId: params.hostId ?? null,
          workspaceId: params.workspaceId ?? null,
          schedule: params.schedule,
          timezone: params.timezone ?? 'UTC',
          enabled: params.enabled ?? true,
          createdByThisPlugin: true
        })
      )
      return { automationId }
    },
    update: async (params) => {
      state.callOrder.push('update')
      state.updateCalls.push(params)
      if (state.throwOnUpdate) throw state.throwOnUpdate
      if (state.nextUpdateResult) {
        const res = state.nextUpdateResult
        state.nextUpdateResult = undefined
        return res
      }
      const row = state.rows.find((r) => r.id === params.automationId)
      if (!row) return { updated: false, reason: 'changed' }
      if (params.name !== undefined) row.name = params.name
      if (params.prompt !== undefined) row.prompt = params.prompt
      if (params.schedule !== undefined) row.schedule = params.schedule
      if (params.timezone !== undefined) row.timezone = params.timezone
      if (params.enabled !== undefined) row.enabled = params.enabled
      return { updated: true }
    },
    delete: async (params) => {
      state.callOrder.push('delete')
      state.deleteCalls.push(params)
      if (state.throwOnDelete) throw state.throwOnDelete
      if (state.nextDeleteResult) {
        const res = state.nextDeleteResult
        state.nextDeleteResult = undefined
        return res
      }
      const before = state.rows.length
      state.rows = state.rows.filter((r) => r.id !== params.automationId)
      return { deleted: state.rows.length < before }
    }
  }

  return { adapter, state }
}

function baseConfig(overrides: Partial<AutomationDreamingConfig> = {}): AutomationDreamingConfig {
  return {
    agent: 'codex',
    schedule: '0 3 * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    automation_id: null,
    ...overrides
  }
}

test('启用 Automation 模式时携带 projectId/hostId 与作用域化 creationKey 创建托管任务，并能读取状态', async () => {
  const { adapter, state } = createMockAdapter()
  const bridge = new DreamingAutomationBridge(adapter)

  const res = await bridge.syncConfig(baseConfig(), 'Run dreaming consolidation', true, {
    projectId: 'proj-corvus',
    hostId: 'local'
  })
  assert.equal(res.synced, true)
  assert.equal(res.error, null)
  assert.equal(res.automation_id, 'auto-101')

  assert.equal(state.createCalls.length, 1)
  assert.deepEqual(state.createCalls[0], {
    name: CORVUS_DREAMING_AUTOMATION_NAME,
    prompt: 'Run dreaming consolidation',
    agent: 'codex',
    projectId: 'proj-corvus',
    hostId: 'local',
    schedule: '0 3 * * *',
    timezone: 'Asia/Shanghai',
    enabled: true,
    creationKey: `${CORVUS_DREAMING_CREATION_KEY}:codex:proj-corvus@local`
  })

  const status = await bridge.getStatus(res.automation_id)
  assert.equal(status.configured, true)
  assert.equal(status.automation_id, 'auto-101')
  assert.equal(status.enabled, true)
  assert.equal(status.next_run_at, 1796340000000)
  assert.equal(status.last_run_at, 1796253600000)
})

test('首次创建缺少活跃项目或工作区目标时返回明确错误且不调用 adapter.create', async () => {
  const { adapter, state } = createMockAdapter()
  const bridge = new DreamingAutomationBridge(adapter)

  const noTargetRes = await bridge.syncConfig(baseConfig(), 'Run dreaming consolidation', true)
  assert.deepEqual(noTargetRes, {
    automation_id: null,
    synced: false,
    error: MISSING_TARGET_ERROR
  })

  const onlyHostRes = await bridge.syncConfig(baseConfig(), 'Run dreaming consolidation', true, {
    hostId: 'local'
  })
  assert.deepEqual(onlyHostRes, {
    automation_id: null,
    synced: false,
    error: MISSING_TARGET_ERROR
  })
  assert.equal(state.createCalls.length, 0)
})

test('已创建时幂等更新 schedule/prompt；切换 agent 时安全替换，切换 Panel 项目时保留启动目标', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({
      id: 'auto-existing',
      agent: 'codex',
      projectId: 'proj-a',
      hostId: 'local',
      schedule: '0 3 * * *',
      prompt: 'old prompt'
    })
  ])
  const bridge = new DreamingAutomationBridge(adapter)

  // 同 agent 同 target：走 update 幂等更新
  const updated = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-existing', schedule: '30 4 * * 1-5' }),
    'new prompt',
    true,
    { projectId: 'proj-a', hostId: 'local' }
  )
  assert.deepEqual(updated, {
    automation_id: 'auto-existing',
    synced: true,
    error: null
  })
  assert.equal(state.updateCalls.length, 1)
  assert.equal(state.deleteCalls.length, 0)
  assert.equal(state.createCalls.length, 0)
  assert.equal(state.rows[0].schedule, '30 4 * * 1-5')
  assert.equal(state.rows[0].prompt, 'new prompt')

  // 切换 agent（codex -> claude）：必须先建停用态新任务，再删旧，确认后再启用新任务
  state.callOrder = []
  const recreated = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-existing', agent: 'claude', schedule: '0 2 * * *' }),
    'claude prompt',
    true,
    { projectId: 'proj-a', hostId: 'local' }
  )
  assert.equal(recreated.synced, true)
  assert.equal(recreated.error, null)
  assert.equal(recreated.automation_id, 'auto-101')
  assert.deepEqual(state.callOrder, ['list', 'create', 'delete', 'update'])
  assert.equal(state.createCalls.length, 1)
  assert.equal(state.createCalls[0].agent, 'claude')
  assert.equal(state.createCalls[0].enabled, false)
  assert.equal(state.createCalls[0].projectId, 'proj-a')
  assert.equal(state.createCalls[0].hostId, 'local')
  assert.equal(state.createCalls[0].creationKey, `${CORVUS_DREAMING_CREATION_KEY}:claude:proj-a@local`)
  assert.equal(state.deleteCalls.length, 1)
  assert.deepEqual(state.deleteCalls[0], { automationId: 'auto-existing' })
  assert.deepEqual(state.updateCalls.at(-1), { automationId: 'auto-101', enabled: true })

  // 切换侧栏项目只更新原调度。
  state.callOrder = []
  const retargeted = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-101', agent: 'claude', schedule: '0 2 * * *' }),
    'claude prompt proj-b',
    true,
    { projectId: 'proj-b', hostId: 'ssh-dev' }
  )
  assert.equal(retargeted.synced, true)
  assert.equal(retargeted.error, null)
  assert.equal(retargeted.automation_id, 'auto-101')
  assert.deepEqual(state.callOrder, ['list','update'])
  assert.equal(state.createCalls.length, 1)
  assert.equal(state.rows[0].projectId, 'proj-a')
})

test('安全替换：新任务 create 失败时绝不删除旧任务并保留旧 automation_id', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({
      id: 'auto-live',
      agent: 'codex',
      projectId: 'proj-a',
      hostId: 'local'
    })
  ])
  const bridge = new DreamingAutomationBridge(adapter)

  state.throwOnCreate = new Error('host rejected create')
  const failRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-live', agent: 'antigravity' }),
    'new prompt',
    true,
    { projectId: 'proj-b', hostId: 'ssh-2' }
  )

  assert.equal(failRes.synced, false)
  assert.equal(failRes.automation_id, 'auto-live')
  assert.match(failRes.error ?? '', /host rejected create/)
  assert.equal(state.createCalls.length, 1)
  assert.equal(state.deleteCalls.length, 0)
  assert.equal(state.rows.length, 1)
  assert.equal(state.rows[0].id, 'auto-live')
})

test('安全替换：新任务 create 成功但清理旧任务被拒或抛错时回滚停用新任务并保留旧 automation_id', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({
      id: 'auto-old',
      agent: 'codex',
      projectId: 'proj-a',
      hostId: 'local'
    })
  ])
  const bridge = new DreamingAutomationBridge(adapter)

  state.nextDeleteResult = { deleted: false, reason: 'consent-unavailable' }
  const partialRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-old', agent: 'antigravity' }),
    'prompt',
    true,
    { projectId: 'proj-a', hostId: 'local' }
  )
  assert.equal(partialRes.synced, false)
  assert.equal(partialRes.automation_id, 'auto-old')
  assert.match(partialRes.error ?? '', /已保留原调度任务/)
  assert.match(partialRes.error ?? '', /auto-old/)
  assert.equal(state.createCalls.length, 1)
  assert.equal(state.createCalls[0].enabled, false)
  assert.equal(state.deleteCalls.length, 2)
  assert.deepEqual(state.deleteCalls, [{ automationId: 'auto-old' }, { automationId: 'auto-101' }])
  assert.deepEqual(state.callOrder, ['list', 'create', 'delete', 'delete'])

  // 删除抛错时同样不启用新任务并保留原 automation_id
  state.throwOnDelete = new Error('delete timeout')
  const partialThrowRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-old', agent: 'claude' }),
    'prompt',
    true,
    { projectId: 'proj-a', hostId: 'local' }
  )
  assert.equal(partialThrowRes.synced, false)
  assert.equal(partialThrowRes.automation_id, 'auto-old')
  assert.match(partialThrowRes.error ?? '', /delete timeout/)
  assert.match(partialThrowRes.error ?? '', /auto-old/)
})

test('automation.list 截断且当前页未找到托管任务时诚实报错，绝不假装不存在或假装停用成功', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({ id: 'other-user-auto', name: 'Other', createdByThisPlugin: false })
  ])
  state.truncated = true
  const bridge = new DreamingAutomationBridge(adapter)

  // 启用路径：不得重复创建，保留原 automation_id
  const enableRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-offpage', enabled: true }),
    'prompt',
    true,
    { projectId: 'proj-a' }
  )
  assert.deepEqual(enableRes, {
    automation_id: 'auto-offpage',
    synced: false,
    error: TRUNCATED_LIST_ERROR
  })
  assert.equal(state.createCalls.length, 0)
  assert.equal(state.updateCalls.length, 0)

  // 停用/切 BYOK 路径：不得清空 automation_id 或报告 synced=true
  const disableRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'auto-offpage', enabled: false }),
    'prompt',
    false
  )
  assert.deepEqual(disableRes, {
    automation_id: 'auto-offpage',
    synced: false,
    error: TRUNCATED_LIST_ERROR
  })
  assert.equal(state.updateCalls.length, 0)

  // getStatus 也诚实回报 truncated 与已知 automation_id
  const status = await bridge.getStatus('auto-offpage')
  assert.deepEqual(status, {
    configured: true,
    automation_id: 'auto-offpage',
    enabled: false,
    next_run_at: null,
    last_run_at: null,
    truncated: true,
    error: TRUNCATED_LIST_ERROR
  })
})

test('切换到 BYOK 模式或关闭 enabled 开关时停用托管 Automation', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({ id: 'auto-live', enabled: true })
  ])
  const bridge = new DreamingAutomationBridge(adapter)

  // 切到 BYOK 模式（modeActive = false）
  const byokRes = await bridge.syncConfig(baseConfig({ automation_id: 'auto-live', enabled: true }), 'p', false)
  assert.deepEqual(byokRes, {
    automation_id: 'auto-live',
    synced: true,
    error: null
  })
  assert.equal(state.updateCalls.length, 1)
  assert.deepEqual(state.updateCalls[0], { automationId: 'auto-live', enabled: false })
  assert.equal(state.rows[0].enabled, false)

  // 已经停用后再次同步不再重复调用 update
  const secondRes = await bridge.syncConfig(baseConfig({ automation_id: 'auto-live', enabled: false }), 'p', true)
  assert.deepEqual(secondRes, {
    automation_id: 'auto-live',
    synced: true,
    error: null
  })
  assert.equal(state.updateCalls.length, 1)
})

test('用户取消授权、非法 Cron 或宿主抛错均优雅返回错误且不抛异常', async () => {
  const { adapter, state } = createMockAdapter([
    makeRow({ id: 'auto-1', agent: 'codex', enabled: true })
  ])
  const bridge = new DreamingAutomationBridge(adapter)

  // 1. update 被用户取消
  state.nextUpdateResult = { updated: false, reason: 'cancelled' }
  const cancelRes = await bridge.syncConfig(baseConfig({ automation_id: 'auto-1' }), 'prompt', true)
  assert.equal(cancelRes.synced, false)
  assert.equal(cancelRes.automation_id, 'auto-1')
  assert.match(cancelRes.error ?? '', /取消/)

  // 2. 非法 Cron 与非法 Agent 校验
  assert.equal(isValidCronSchedule('0 3 * * *'), true)
  assert.equal(isValidCronSchedule('*/15 1-5 1,15 * MON-FRI'), true)
  assert.equal(isValidCronSchedule('0 3 * *'), false)
  assert.equal(isValidCronSchedule('61 3 * * *'), false)
  assert.equal(isValidCronSchedule('invalid cron expr here now'), false)

  const badCronRes = await bridge.syncConfig(baseConfig({ schedule: '0 3 * *' }), 'prompt', true)
  assert.equal(badCronRes.synced, false)
  assert.match(badCronRes.error ?? '', /Cron/)

  const badAgentRes = await bridge.syncConfig(
    baseConfig({ agent: 'unknown-agent' as AutomationDreamingConfig['agent'] }),
    'prompt',
    true
  )
  assert.equal(badAgentRes.synced, false)
  assert.match(badAgentRes.error ?? '', /Agent/)

  // 3. 宿主抛错不崩溃
  state.throwOnList = new Error('capability_denied: automation:read')
  const errRes = await bridge.syncConfig(baseConfig({ automation_id: 'auto-1' }), 'prompt', true)
  assert.equal(errRes.synced, false)
  assert.equal(errRes.automation_id, 'auto-1')
  assert.match(errRes.error ?? '', /capability_denied/)

  const errStatus = await bridge.getStatus('auto-1')
  assert.deepEqual(errStatus, {
    configured: false,
    automation_id: null,
    enabled: false,
    next_run_at: null,
    last_run_at: null
  })
})

test('绝不触碰非本插件创建的 Automation（即便同名或命中 preferredId）', async () => {
  const userOwnedSameName = makeRow({
    id: 'user-auto-1',
    name: CORVUS_DREAMING_AUTOMATION_NAME,
    agent: 'codex',
    enabled: true,
    createdByThisPlugin: false
  })
  const userOwnedPreferred = makeRow({
    id: 'user-auto-2',
    name: 'My Personal Cron',
    agent: 'claude',
    enabled: true,
    createdByThisPlugin: false
  })
  const { adapter, state } = createMockAdapter([userOwnedSameName, userOwnedPreferred])
  const bridge = new DreamingAutomationBridge(adapter)

  // findManagedAutomation 应返回 null
  assert.equal(await bridge.findManagedAutomation('user-auto-2'), null)
  assert.equal(await bridge.findManagedAutomation(null), null)

  // 关闭/切 BYOK 时不得修改用户自己的 Automation
  const disableRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'user-auto-2', enabled: false }),
    'prompt',
    false
  )
  assert.deepEqual(disableRes, { automation_id: null, synced: true, error: null })
  assert.equal(state.updateCalls.length, 0)
  assert.equal(state.deleteCalls.length, 0)

  // 启用时应新建插件自己的 Automation，而非修改或删除用户同名任务
  const enableRes = await bridge.syncConfig(
    baseConfig({ automation_id: 'user-auto-2', agent: 'antigravity' }),
    'dreaming prompt',
    true,
    { workspaceId: 'ws-corvus' }
  )
  assert.equal(enableRes.synced, true)
  assert.equal(enableRes.automation_id, 'auto-101')
  assert.equal(state.updateCalls.length, 0)
  assert.equal(state.deleteCalls.length, 0)
  assert.equal(state.createCalls.length, 1)
  assert.equal(state.createCalls[0].workspaceId, 'ws-corvus')
  assert.equal(state.rows.find((r) => r.id === 'user-auto-1')?.enabled, true)
  assert.equal(state.rows.find((r) => r.id === 'user-auto-2')?.enabled, true)
})
