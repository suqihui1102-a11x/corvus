import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { remoteSecretKey } from './remote.ts'
import { assertSafeSlug } from '../core/entities.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import type { FeishuConfig } from '../types.ts'

export const FEISHU_APP_SECRET_KEY = 'corvus.feishu.appSecret'

export function feishuAppSecretKey(appId: string): string {
  const id = appId.trim()
  return id ? FEISHU_APP_SECRET_KEY + '.' + createHash('sha256').update(id).digest('hex').slice(0, 16) : FEISHU_APP_SECRET_KEY
}

export function createDefaultFeishuConfig(): FeishuConfig {
  return { remote_control_enabled: false, remote_report_self_dm: false, remote_binding: null, enable_slash_c: true, delegate_mode: 'suggest_only', delegate_countdown_sec: 180, lookup_enabled: true, lookup_allow_non_whitelist_chats: true, lookup_bound_identity: null, mode: 'disabled', lark_cli_path: '', app_id: '', app_secret_key: FEISHU_APP_SECRET_KEY,
    feed_daily_p0_limit: 2, learning_ttl_days: 7, whitelist_chats: [], poll_at_me: true, poll_dm: true, poll_meetings: true, meeting_poll_sec: 900, min_poll_sec: 30, max_poll_sec: 120,
    batch_window_sec: 300, urgent_keywords: ['紧急', 'P0', '故障', '阻塞', 'oncall'], auto_level: 'auto-l1',
    auto_l2_acknowledged: false, auto_l2_agent: 'codex', auto_l2_target_workspace: '', auto_l2_min_confidence: 0.85,
    auto_l2_max_per_hour: 3, notify_on_triage: true, notify_self_dm: false }
}

function clamp(n: number, min: number, max: number, integral = true) {
  if (!Number.isFinite(n)) throw new Error('配置数值必须是有限数字')
  return Math.min(max, Math.max(min, integral ? Math.trunc(n) : n))
}

export class FeishuConfigStore {
  private readonly path: string
  constructor(dataDir: string) { this.path = join(dataDir, 'feishu', 'config.json') }

  prepareConfig(c: Omit<FeishuConfig, 'lookup_allow_non_whitelist_chats'> & { lookup_allow_non_whitelist_chats?: boolean }): FeishuConfig {
    if (!['disabled', 'lark-cli', 'app-ws'].includes(c.mode) || !['auto-l1', 'auto-l2'].includes(c.auto_level) ||
        !['codex', 'claude', 'antigravity'].includes(c.auto_l2_agent)) throw new Error('无效的飞书模式或 Agent 类型')
    if (c.auto_level === 'auto-l2' && c.auto_l2_acknowledged !== true) {
      throw new Error('启用 Auto-L2 前必须明确勾选知晓只读权限边界的风险确认')
    }
    for (const key of ['remote_control_enabled', 'remote_report_self_dm', 'enable_slash_c', 'lookup_enabled', 'lookup_allow_non_whitelist_chats', 'poll_meetings', 'notify_on_triage'] as const) {
      if (c[key] !== undefined && typeof c[key] !== 'boolean') throw new Error(key + ' 必须是布尔值')
    }
    if (c.auto_l2_target_workspace !== undefined && typeof c.auto_l2_target_workspace !== 'string') {
      throw new Error('auto_l2_target_workspace 必须是字符串')
    }
    const auto_l2_target_workspace = (c.auto_l2_target_workspace ?? '').trim().slice(0, 240)
    const seen = new Set<string>()
    const whitelist_chats = c.whitelist_chats.flatMap(chat => {
      const chat_id = chat.chat_id.trim()
      if (!chat_id || seen.has(chat_id)) return []
      if (chat.project_slug !== null) assertSafeSlug(chat.project_slug)
      if (typeof chat.name !== 'string') throw new Error('无效的群名称')
      if (chat.role !== undefined && chat.role !== 'work' && chat.role !== 'feed') throw new Error('无效的群角色')
      seen.add(chat_id)
      return [{ ...(chat.role && { role: chat.role }), chat_id, name: chat.name, project_slug: chat.project_slug }]
    })
    if (typeof c.lark_cli_path !== 'string' || typeof c.app_id !== 'string' ||
        !Array.isArray(c.urgent_keywords) || !c.urgent_keywords.every(k => typeof k === 'string')) throw new Error('无效的飞书配置')
    const min_poll_sec = clamp(c.min_poll_sec, 10, 600)
    if (c.delegate_mode !== undefined && !['off', 'suggest_only', 'auto_after_180s'].includes(c.delegate_mode)) throw new Error('无效代答模式')
    const binding = c.remote_binding
    if (binding && binding.totp_secret_key !== remoteSecretKey(binding.binding_id) &&
        (binding.cli_profile || binding.totp_secret_key !== remoteSecretKey(createHash('sha256').update(binding.owner_identity).digest('hex').slice(0, 16))))
      throw new Error('配对密钥引用无效')
    return { remote_control_enabled: c.remote_control_enabled === true, remote_report_self_dm: c.remote_report_self_dm === true,
      remote_binding: c.remote_binding ?? null, enable_slash_c: c.enable_slash_c ?? true, delegate_mode: c.delegate_mode ?? 'suggest_only',
      delegate_countdown_sec: clamp(c.delegate_countdown_sec ?? 180, 30, 600), lookup_enabled: c.lookup_enabled ?? true,
      lookup_allow_non_whitelist_chats: c.lookup_allow_non_whitelist_chats ?? true,
      lookup_bound_identity: typeof c.lookup_bound_identity === 'string' ? c.lookup_bound_identity : null,
      mode: c.mode, lark_cli_path: c.lark_cli_path, app_id: c.app_id, app_secret_key: feishuAppSecretKey(c.app_id),
      poll_meetings: c.poll_meetings ?? true, meeting_poll_sec: clamp(c.meeting_poll_sec ?? 900, 120, 3600),
      feed_daily_p0_limit: clamp(c.feed_daily_p0_limit ?? 2, 1, 10), learning_ttl_days: clamp(c.learning_ttl_days ?? 7, 1, 30),
      whitelist_chats, poll_at_me: c.poll_at_me === true, poll_dm: c.poll_dm === true, min_poll_sec,
      max_poll_sec: clamp(c.max_poll_sec, min_poll_sec, 1800), batch_window_sec: clamp(c.batch_window_sec, 30, 3600),
      urgent_keywords: c.urgent_keywords.filter(k => k.trim()), auto_level: c.auto_level,
      auto_l2_acknowledged: c.auto_l2_acknowledged === true, auto_l2_agent: c.auto_l2_agent,
      auto_l2_target_workspace,
      auto_l2_min_confidence: clamp(c.auto_l2_min_confidence, 0.5, 1, false),
      auto_l2_max_per_hour: clamp(c.auto_l2_max_per_hour, 1, 20),
      notify_on_triage: c.notify_on_triage !== false,
      notify_self_dm: c.notify_self_dm === true }
  }

  loadConfig() {
    const config = readPrivateJson(this.path, createDefaultFeishuConfig())
    // 旧版的停用配置从未授予独立查询权限。
    if (config.lookup_enabled === undefined && config.mode === 'disabled') config.lookup_enabled = false
    return this.prepareConfig(config)
  }

  saveConfig(config: FeishuConfig) {
    const prepared = this.prepareConfig(config)
    writePrivateJson(this.path, prepared)
    return prepared
  }
}
