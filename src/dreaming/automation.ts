// Corvus v0.2-A: Orca Automation 桥接层（模式 A：订阅复用定时 Dreaming 整理）
import type { AutomationAgentKind, AutomationDreamingConfig } from '../types'

export const CORVUS_DREAMING_CREATION_KEY = 'corvus-dreaming'
export const CORVUS_DREAMING_AUTOMATION_NAME = 'Corvus Dreaming Consolidation'
export const TRUNCATED_LIST_ERROR = 'Automation 列表已截断（超过 200 条），无法确认托管任务状态'
export const MISSING_TARGET_ERROR = '当前无法确认活跃项目或工作区，无法创建 Automation 定时任务'

const VALID_AUTOMATION_AGENTS = new Set<AutomationAgentKind>(['codex', 'claude', 'antigravity'])

export interface AutomationTarget {
  projectId?: string | null
  hostId?: string | null
  workspaceId?: string | null
}

export interface OrcaAutomationRow {
  id: string
  name: string
  agent: string
  prompt: string
  promptTruncated: boolean
  projectId: string | null
  hostId: string | null
  workspaceId: string | null
  workspaceMode: 'existing' | 'new-per-run'
  schedule: string | null
  timezone: string
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  createdByThisPlugin: boolean
}

export interface AutomationHostAdapter {
  list: () => Promise<{ automations: OrcaAutomationRow[]; truncated: boolean }>
  create: (params: {
    name: string
    prompt: string
    agent: string
    projectId?: string
    hostId?: string
    workspaceId?: string
    schedule: string
    timezone?: string
    enabled?: boolean
    creationKey?: string
  }) => Promise<{ automationId: string }>
  update: (params: {
    automationId: string
    name?: string
    prompt?: string
    schedule?: string
    timezone?: string
    enabled?: boolean
  }) => Promise<{ updated: boolean; reason?: 'cancelled' | 'consent-unavailable' | 'changed' }>
  delete: (params: {
    automationId: string
  }) => Promise<{ deleted: boolean; reason?: 'cancelled' | 'consent-unavailable' | 'changed' }>
}

export interface AutomationSyncResult {
  automation_id: string | null
  synced: boolean
  error: string | null
}

export interface AutomationBridgeStatus {
  configured: boolean
  automation_id: string | null
  enabled: boolean
  next_run_at: number | null
  last_run_at: number | null
  truncated?: boolean
  error?: string | null
}

const MONTH_NAMES = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'])
const DOW_NAMES = new Set(['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'])

function isValidCronAtom(token: string, min: number, max: number, names?: ReadonlySet<string>): boolean {
  if (/^\d+$/.test(token)) {
    const n = Number.parseInt(token, 10)
    return n >= min && n <= max
  }
  if (names && names.has(token.toUpperCase())) {
    return true
  }
  return false
}

function isValidCronField(field: string, min: number, max: number, names?: ReadonlySet<string>): boolean {
  if (!field) return false
  const segments = field.split(',')
  for (const segment of segments) {
    if (!segment) return false
    const slashParts = segment.split('/')
    if (slashParts.length > 2) return false
    const [base, step] = slashParts
    if (step !== undefined) {
      if (!/^\d+$/.test(step)) return false
      const stepNum = Number.parseInt(step, 10)
      if (!Number.isInteger(stepNum) || stepNum <= 0) return false
    }
    if (base === '*') continue
    if (base.includes('-')) {
      const rangeParts = base.split('-')
      if (rangeParts.length !== 2) return false
      const [start, end] = rangeParts
      if (!isValidCronAtom(start, min, max, names) || !isValidCronAtom(end, min, max, names)) {
        return false
      }
      continue
    }
    if (!isValidCronAtom(base, min, max, names)) {
      return false
    }
  }
  return true
}

/** 校验标准 5 段 Cron 表达式（分 时 日 月 周） */
export function isValidCronSchedule(schedule: string): boolean {
  const trimmed = schedule.trim()
  if (!trimmed) return false
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) return false
  return (
    isValidCronField(fields[0], 0, 59) &&
    isValidCronField(fields[1], 0, 23) &&
    isValidCronField(fields[2], 1, 31) &&
    isValidCronField(fields[3], 1, 12, MONTH_NAMES) &&
    isValidCronField(fields[4], 0, 7, DOW_NAMES)
  )
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

function formatRefusalReason(actionLabel: string, reason?: 'cancelled' | 'consent-unavailable' | 'changed'): string {
  if (reason === 'cancelled') return `${actionLabel}：用户已取消授权`
  if (reason === 'consent-unavailable') return `${actionLabel}：当前环境无法弹出授权确认`
  if (reason === 'changed') return `${actionLabel}：Automation 在确认期间发生变化，请重试`
  return `${actionLabel}：宿主未应用变更`
}

function hasExplicitTarget(target?: AutomationTarget): boolean {
  return Boolean(target?.projectId || target?.workspaceId)
}

function buildTargetParams(target?: AutomationTarget): {
  projectId?: string
  hostId?: string
  workspaceId?: string
} {
  if (!target) return {}
  if (target.projectId) {
    return {
      projectId: target.projectId,
      ...(target.hostId ? { hostId: target.hostId } : {}),
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {})
    }
  }
  if (target.workspaceId) {
    return {
      workspaceId: target.workspaceId,
      ...(target.hostId ? { hostId: target.hostId } : {})
    }
  }
  return {}
}

function buildCreationKey(
  agent: AutomationAgentKind,
  target: { projectId?: string; hostId?: string; workspaceId?: string }
): string {
  const scope = target.projectId ?? target.workspaceId ?? 'default'
  const hostSuffix = target.hostId ? `@${target.hostId}` : ''
  return `${CORVUS_DREAMING_CREATION_KEY}:${agent}:${scope}${hostSuffix}`
}

export class DreamingAutomationBridge {
  constructor(private readonly adapter: AutomationHostAdapter) {}

  private async findManagedAutomationStrict(
    preferredId?: string | null
  ): Promise<{ row: OrcaAutomationRow | null; truncated: boolean }> {
    const res = await this.adapter.list()
    const owned = res.automations.filter((row) => row.createdByThisPlugin === true)
    if (preferredId) {
      const byId = owned.find((row) => row.id === preferredId)
      if (byId) return { row: byId, truncated: Boolean(res.truncated) }
      // 列表已截断且未命中指定 ID 时，绝不回退到同名任务，避免误操作另一条残留任务
      if (res.truncated) return { row: null, truncated: true }
    }
    const byName = owned.find((row) => row.name === CORVUS_DREAMING_AUTOMATION_NAME) ?? null
    return { row: byName, truncated: Boolean(res.truncated) }
  }

  /**
   * 查找本插件托管的 Dreaming Automation：
   * 仅匹配 createdByThisPlugin === true 的条目，绝不触碰非本插件创建的 Automation。
   */
  async findManagedAutomation(preferredId?: string | null): Promise<OrcaAutomationRow | null> {
    try {
      const { row } = await this.findManagedAutomationStrict(preferredId)
      return row
    } catch {
      return null
    }
  }

  /**
   * 将 Dreaming Automation 配置同步到 Orca 宿主；
   * 任何参数不合法、用户取消或宿主错误均通过返回结构上报，永不抛异常导致配置保存崩溃。
   */
  async syncConfig(
    config: AutomationDreamingConfig,
    prompt: string,
    modeActive: boolean,
    target?: AutomationTarget
  ): Promise<AutomationSyncResult> {
    let knownId: string | null = config.automation_id ?? null

    try {
      if (modeActive && config.enabled) {
        if (!VALID_AUTOMATION_AGENTS.has(config.agent)) {
          return {
            automation_id: knownId,
            synced: false,
            error: `不支持的 Automation Agent：${String(config.agent)}`
          }
        }
        const schedule = config.schedule.trim()
        if (!isValidCronSchedule(schedule)) {
          return {
            automation_id: knownId,
            synced: false,
            error: `无效的 5 段 Cron 计划：${config.schedule || '(空)'}`
          }
        }
        if (!prompt.trim()) {
          return {
            automation_id: knownId,
            synced: false,
            error: 'Dreaming prompt 不能为空'
          }
        }

        const timezone = config.timezone.trim()
        const { row: existing, truncated } = await this.findManagedAutomationStrict(config.automation_id)
        if (!existing && truncated) {
          return {
            automation_id: knownId,
            synced: false,
            error: TRUNCATED_LIST_ERROR
          }
        }

        if (existing) {
          knownId = existing.id
          const needsReplace = existing.agent !== config.agent
          if (needsReplace) {
            // Orca automation.update 不支持修改 agent 或 target，必须先建新任务再清理旧任务，避免建新失败丢任务
            if (!existing.createdByThisPlugin) {
              return {
                automation_id: existing.id,
                synced: false,
                error: '拒绝替换非本插件创建的 Automation'
              }
            }
            const recreateTarget = buildTargetParams({ projectId: existing.projectId,
              hostId: existing.hostId, workspaceId: existing.workspaceId })
            // 先以停用状态创建替代任务，再删除/停用旧任务，确认旧任务退出后再启用新任务，杜绝双任务同时运行
            const created = await this.adapter.create({
              name: CORVUS_DREAMING_AUTOMATION_NAME,
              prompt,
              agent: config.agent,
              ...recreateTarget,
              schedule,
              ...(timezone ? { timezone } : {}),
              enabled: false,
              creationKey: buildCreationKey(config.agent, recreateTarget)
            })

            let oldRemovedOrDisabled = false
            let cleanupError: string | null = null
            try {
              const delRes = await this.adapter.delete({ automationId: existing.id })
              if (delRes.deleted) {
                oldRemovedOrDisabled = true
              } else {
                cleanupError = formatRefusalReason('清理旧 Automation 失败', delRes.reason)
              }
            } catch (delErr) {
              cleanupError = `清理旧 Automation 失败：${formatError(delErr)}`
            }

            if (!oldRemovedOrDisabled) {
              // 尽力停用旧任务失败时，不启用新任务并保留旧 ID 继续受管，避免双任务并行或失控
              try {
                await this.adapter.delete({ automationId: created.automationId })
              } catch {
                // ignore
              }
              return {
                automation_id: existing.id,
                synced: false,
                error: `${cleanupError ?? '清理旧 Automation 失败'}，已保留原调度任务（ID: ${existing.id}）`
              }
            }

            const enableRes = await this.adapter.update({
              automationId: created.automationId,
              enabled: true
            })
            if (!enableRes.updated) {
              return {
                automation_id: created.automationId,
                synced: false,
                error: formatRefusalReason('启用新 Automation 失败', enableRes.reason)
              }
            }

            return {
              automation_id: created.automationId,
              synced: true,
              error: null
            }
          }

          const updRes = await this.adapter.update({
            automationId: existing.id,
            name: CORVUS_DREAMING_AUTOMATION_NAME,
            prompt,
            schedule,
            ...(timezone ? { timezone } : {}),
            enabled: true
          })
          if (!updRes.updated) {
            return {
              automation_id: existing.id,
              synced: false,
              error: formatRefusalReason('更新 Automation 失败', updRes.reason)
            }
          }
          return {
            automation_id: existing.id,
            synced: true,
            error: null
          }
        }

        if (!hasExplicitTarget(target)) {
          return {
            automation_id: null,
            synced: false,
            error: MISSING_TARGET_ERROR
          }
        }

        const createTarget = buildTargetParams(target)
        const created = await this.adapter.create({
          name: CORVUS_DREAMING_AUTOMATION_NAME,
          prompt,
          agent: config.agent,
          ...createTarget,
          schedule,
          ...(timezone ? { timezone } : {}),
          enabled: true,
          creationKey: buildCreationKey(config.agent, createTarget)
        })
        return {
          automation_id: created.automationId,
          synced: true,
          error: null
        }
      }

      // 切到 BYOK 模式或关闭定时开关时，若存在启用中的托管 Automation 则停用
      const { row: existing, truncated } = await this.findManagedAutomationStrict(config.automation_id)
      if (!existing && truncated) {
        return {
          automation_id: knownId,
          synced: false,
          error: TRUNCATED_LIST_ERROR
        }
      }
      if (existing) {
        knownId = existing.id
        if (existing.enabled) {
          const updRes = await this.adapter.update({
            automationId: existing.id,
            enabled: false
          })
          if (!updRes.updated) {
            return {
              automation_id: existing.id,
              synced: false,
              error: formatRefusalReason('停用 Automation 失败', updRes.reason)
            }
          }
        }
      }
      return {
        automation_id: existing?.id ?? null,
        synced: true,
        error: null
      }
    } catch (err) {
      return {
        automation_id: knownId,
        synced: false,
        error: formatError(err)
      }
    }
  }

  /** 读取当前托管 Automation 的运行与调度状态 */
  async getStatus(preferredId?: string | null): Promise<AutomationBridgeStatus> {
    try {
      const { row: existing, truncated } = await this.findManagedAutomationStrict(preferredId)
      if (!existing) {
        if (truncated) {
          return {
            configured: Boolean(preferredId),
            automation_id: preferredId ?? null,
            enabled: false,
            next_run_at: null,
            last_run_at: null,
            truncated: true,
            error: TRUNCATED_LIST_ERROR
          }
        }
        return {
          configured: false,
          automation_id: null,
          enabled: false,
          next_run_at: null,
          last_run_at: null
        }
      }
      return {
        configured: true,
        automation_id: existing.id,
        enabled: existing.enabled,
        next_run_at: existing.nextRunAt,
        last_run_at: existing.lastRunAt
      }
    } catch {
      return {
        configured: false,
        automation_id: null,
        enabled: false,
        next_run_at: null,
        last_run_at: null
      }
    }
  }
}
