// Corvus 共享领域类型与跨模块接口契约

export const MAX_SLUG_LENGTH = 64

export const PERSONAL_PROJECT_SLUG = 'personal'

export type SourceKind = 'codex' | 'claude' | 'antigravity' | 'feishu_msg' | 'feishu_meeting' | 'pi' | 'learning_note' | 'feishu_feed'

export type RawRole = 'user' | 'assistant' | 'tool_call' | 'tool_result' | `person:${string}`

export type MemoryKind = 'decision' | 'pitfall' | 'outcome' | 'fact' | 'preference'

export type Durability = 'long_term' | 'milestone' | 'ephemeral'

export interface GroundTruthInput {
  kind: MemoryKind
  text: string
  reason?: string
  reuse_when?: string
  durability?: Durability
  source_ref?: string
  quote?: string
}

export interface MemoryCandidate {
  source_item_key?: string
  id: string
  project_slug: string | null
  kind: MemoryKind
  text: string
  reason: string | null
  reuse_when: string | null
  durability: Exclude<Durability, 'ephemeral'>
  source_kind: SourceKind | 'manual'
  source_ref: string | null
  quote: string | null
  quote_verified: boolean
  source_identity: string | null
  origin_title: string | null
  similar_existing_ids: string[]
  suggested_supersedes_id: string | null
  status: 'proposed' | 'accepted' | 'dismissed'
  accepted_memory_id: string | null
  created_at: string
  resolved_at: string | null
}

export interface CandidateDecision {
  personal_principle?: boolean
  id: string
  project_slug?: string
  kind?: MemoryKind
  text?: string
  reason?: string
  supersedes_id?: string
  pinned?: boolean
}

export type MemoryAuthority = 'user_decided' | 'verified_result' | 'agent_reported'

export type MemoryStatus = 'active' | 'superseded' | 'archived'

export interface MemorySource {
  type: string
  ref?: string
  quote?: string
}

export interface MemoryItem {
  source_identity?: string | null
  personal_principle?: boolean
  reuse_when?: string
  durability?: Exclude<Durability, 'ephemeral'>
  id: string
  project: string
  kind: MemoryKind
  text: string
  reason: string | null
  authority: MemoryAuthority
  status: MemoryStatus
  pinned: boolean
  valid_from: string
  valid_until: string | null
  supersedes_id: string | null
  superseded_by: string | null
  source: MemorySource | null
  tags: string[]
  created_at: string
  updated_at: string
}

export interface ProjectMeta {
  slug: string
  name: string
  orca_project_id: string | null
  repo_root: string | null
  worktree_paths: string[]
  updated_at: string
}

export type MemoryEventActor = 'mcp' | 'panel' | 'cli' | 'system'

export interface DreamingPublication {
  run: DreamingRunRecord
  drafts: DreamingDraft[]
}

export interface MemoryCreatePayload {
  source_identity?: string | null
  personal_principle?: boolean
  reuse_when?: string
  durability?: Exclude<Durability, 'ephemeral'>
  id: string
  project: string
  kind: MemoryKind
  text: string
  reason: string | null
  authority: MemoryAuthority
  pinned: boolean
  supersedes_id: string | null
  source: MemorySource | null
  tags: string[]
}

export interface TriageMetric {
  triage_id: string
  source_identity: string | null
  action: 'created' | 'closed'
  close_reason?: FeishuTriageItem['close_reason']
  ts: string
}

export type MemoryEvent =
  | { event_id: string; ts: string; actor: 'system'; type: 'triage.metric'; payload: TriageMetric }
  | TaskEvent
  | FrontierEvent
  | { event_id: string; ts: string; actor: 'system'; type: 'feed.upsert'; payload: import('./feishu/feed.ts').FeedItem }
  | { event_id: string; ts: string; actor: 'system'; type: 'candidate.propose'; payload: MemoryCandidate }
  | { event_id: string; ts: string; actor: 'panel' | 'cli'; type: 'candidate.dismiss'; payload: { id: string } }
  | { event_id: string; ts: string; actor: 'panel' | 'cli'; type: 'candidate.accept'; payload: { id: string; memory: MemoryCreatePayload } }
  | { event_id: string; ts: string; actor: 'system'; type: 'dreaming.begin' }
  | { event_id: string; ts: string; actor: 'system'; type: 'dreaming.published'; payload: { run_id: string } }
  | { event_id: string; ts: string; actor: 'system'; type: 'dreaming.rebind'; payload: {
        file_path: string; session_id: string; moves: { project: string; session_id: string; ordinal: number }[]
    } }
  | { event_id: string; ts: string; actor: 'system'; type: 'dreaming.consumed'; payload: { project: string; refs: string[]; publication?: DreamingPublication } }
  | {
      event_id: string
      type: 'memory.create'
      ts: string
      actor: MemoryEventActor
      payload: MemoryCreatePayload
    }
  | {
      event_id: string
      type: 'memory.pin'
      ts: string
      actor: MemoryEventActor
      payload: {
        id: string
        pinned: boolean
      }
    }
  | {
      event_id: string
      type: 'memory.status'
      ts: string
      actor: MemoryEventActor
      payload: {
        id: string
        status: MemoryStatus
        superseded_by?: string | null
      }
    }
  | {
      event_id: string
      type: 'memory.promote'
      ts: string
      actor: 'panel'
      payload: {
        id: string
        authority: 'user_decided'
      }
    }
  | {
      event_id: string
      type: 'project.summary'
      ts: string
      actor: MemoryEventActor
      payload: {
        project: string
        expected_hash?: string
        summary_md: string
      }
    }
  | {
      event_id: string
      type: 'session.assign_project'
      ts: string
      actor: MemoryEventActor
      payload: {
        source_kind: SourceKind
        session_id: string
        project_slug: string | null
      }
    }
  | {
      event_id: string
      type: 'outbound.audit'
      ts: string
      actor: MemoryEventActor | 'feishu_remote'
      payload: {
        approval_channel?: 'panel' | 'feishu_remote'
        owner_identity?: string | null
        expected_version?: number
        request_id?: string | null
        outbound_id: string
        action: 'approved_sent' | 'approved_failed' | 'rejected' | 'crashed_unknown'
        target_type: 'chat_id' | 'user_id' | 'message_id'
        target_id: string
        reply_to_message_id: string | null
        idempotency_key: string
        content_preview: string
        error: string | null
      }
    }

export interface RawRecordInput {
  personal_root?: string | null
  section_hash?: string | null
  source_identity?: string | null
  source_kind: SourceKind
  session_id: string
  project_slug: string | null
  ordinal: number
  role: RawRole
  ts: number
  file_path: string
  byte_offset: number
  byte_len: number
  preview: string
  /** 经清洗与脱敏后的索引正文，仅用于生成 FTS5 tokens，不存入 raw_records */
  index_text: string
}

export interface RawRecord {
  personal_root?: string | null
  section_hash?: string | null
  source_identity?: string | null
  id: number
  source_kind: SourceKind
  session_id: string
  project_slug: string | null
  ordinal: number
  role: RawRole
  ts: number
  file_path: string
  byte_offset: number
  byte_len: number
  preview: string
}

export type SearchScope = 'all' | 'l0' | 'l1'

export interface SearchQuery {
  cursor?: string
  relaxed?: boolean
  query: string
  scope?: SearchScope
  project_slug?: string | null
  source_kind?: SourceKind
  /** 排除指定会话 ID，避免 Agent 搜索历史时把当前会话自己捞回 */
  exclude_session_id?: string | null
  since?: number | string
  limit?: number
  offset?: number
  include_inactive?: boolean
}

export interface RecentSessionSummary {
  source_kind: SourceKind
  session_id: string
  project: string | null
  latest_ts: number
  record_count: number
  preview: string
  ref: string
}

export interface SearchHit {
  matched_terms?: string[]
  layer: 'l0' | 'l1'
  ref: string
  source_kind: SourceKind | 'kb' | 'entity'
  project: string | null
  ts: number
  role: string
  preview: string
  score: number
  authority?: MemoryAuthority
  status?: MemoryStatus
  pinned?: boolean
  session_id?: string
  ordinal?: number
  memory_id?: string
  entity_kind?: EntityKind
  entity_slug?: string
  external_ref?: string | null
}

export interface SearchResponse {
  partial?: boolean
  stop_reason?: 'scan_budget'
  next_cursor?: string
  relaxed?: boolean
  hits: SearchHit[]
  has_more: boolean
  query: string
}

export interface L0ContextEntry {
  ordinal: number
  role: string
  ts: number
  text: string
  truncated: boolean
}

export interface L0ContextResponse {
  layer: 'l0'
  ref: string
  source_kind: SourceKind
  session_id: string
  project: string | null
  center_ordinal: number
  entries: L0ContextEntry[]
  wrapped_text: string
}

export interface L1ContextResponse {
  layer: 'l1'
  ref: string
  project: string
  summary_md: string
  items: MemoryItem[]
  truncated: boolean
  wrapped_text: string
}

export interface EntityContextResponse {
  layer: 'entity'
  ref: string
  project: string | null
  entity: KbEntity
  content_md: string
  truncated: boolean
  wrapped_text: string
}

export type ContextResponse = L0ContextResponse | L1ContextResponse | EntityContextResponse

export interface MemoryBriefResponse {
  personal_principles?: Pick<MemoryItem, 'id' | 'kind' | 'text' | 'authority'>[]
  project_slug: string | null
  inferred: boolean
  byte_length: number
  markdown: string
  counts: {
    decisions: number
    pitfalls: number
    outcomes: number
  }
}

export interface MemoryCommitInput extends GroundTruthInput {
  personal_principle?: boolean
  project_slug?: string
  supersedes_id?: string
  tags?: string[]
  /** 仅用于测试验证：MCP 层收到此字段时必须强制忽略并钳制 */
  authority?: string
}

export interface MemoryCommitResult {
  similar_existing_ids?: string[]
  item: MemoryItem
  quote_verified: boolean
  superseded_id: string | null
}

export interface UnassignedSessionSummary {
  source_kind: SourceKind
  session_id: string
  record_count: number
  latest_ts: number
  preview: string
}

export interface CollectorSourceStatus {
  source: 'codex' | 'claude' | 'antigravity' | 'pi' | 'learning_note'
  files_scanned: number
  records_indexed: number
  pending_files: number
  last_scan_at: number | null
  last_error: string | null
}

export interface CorvusStatus {
  mcp_url: string
  mcp_port: number
  mcp_running: boolean
  mcp_error: string | null
  data_dir: string
  active_project: string | null
  backfill_paused: boolean
  backfill_progress: {
    completed_files: number
    total_files: number
    window_days: number
  }
  total_raw_records: number
  total_memories: number
  unassigned_sessions: number
  pending_dreaming_drafts?: number
  pending_outbound?: number
  pending_candidates?: number
  tasks_in_review?: number
  tasks_needs_input?: number
  feishu_needs_you?: number
  feishu_mode?: FeishuMode
  feishu_health?: FeishuHealthStatus['status']
  collectors: {
    codex: CollectorSourceStatus
    pi?: CollectorSourceStatus
    learning_note?: CollectorSourceStatus
    claude?: CollectorSourceStatus
    antigravity: CollectorSourceStatus
  }
}

// ---------- v0.2-A: Model Provider & Dreaming 共享契约 ----------

export type ProviderMode = 'automation' | 'byok'

export type ProviderPresetId = 'deepseek' | 'openrouter' | 'ollama' | 'custom'

export type AutomationAgentKind = 'codex' | 'claude' | 'antigravity'

export interface ByokProviderProfile {
  id: string
  name: string
  preset: ProviderPresetId
  base_url: string
  model: string
  /** 对应 orca.secrets 的键名；真实 API Key 永不落明文 JSON */
  secret_key: string | null
  /** 仅用于展示是否已配置 Key，不回传明文 */
  has_api_key?: boolean
  api_key_required: boolean
  max_tokens?: number
  temperature?: number
}

export interface AutomationDreamingConfig {
  agent: AutomationAgentKind
  schedule: string
  timezone: string
  enabled: boolean
  automation_id: string | null
}

export interface ModelProviderConfig {
  byok_schedule?: { enabled: boolean; interval_hours: number }
  mode: ProviderMode
  primary_profile_id: string | null
  fallback_profile_id: string | null
  /** 每日 BYOK 总 Token 预算上限（0 表示不限） */
  daily_token_limit: number
  profiles: ByokProviderProfile[]
  automation: AutomationDreamingConfig
}

export interface DailyTokenUsage {
  date: string
  input_tokens: number
  output_tokens: number
  total_tokens: number
  requests: number
}

export interface ProviderTestResult {
  ok: boolean
  profile_id: string
  model: string
  latency_ms: number
  error?: string
}

export interface DreamingAddOp extends GroundTruthInput {
  tags?: string[]
  /** 仅用于防回声室测试：服务端必须无条件忽略并钳制 */
  authority?: string
}

export interface DreamingSupersedeOp extends GroundTruthInput {
  target_id: string
  tags?: string[]
  /** 仅用于防回声室测试：服务端必须无条件忽略并钳制 */
  authority?: string
}

export interface DreamingArchiveOp {
  target_id: string
  reason?: string
}

export interface DreamingPlan {
  project_slug: string
  adds: DreamingAddOp[]
  supersedes: DreamingSupersedeOp[]
  archives: DreamingArchiveOp[]
  summary_update?: string | null
}

export interface DreamingBlockedOp {
  op_type: 'add' | 'supersede' | 'archive' | 'summary_update'
  target_id?: string
  reason: string
}

export interface DreamingCircuitBreakerStats {
  tripped: boolean
  total_active: number
  proposed_eliminations: number
  elimination_ratio: number
  reason: string | null
}

export interface DreamingDraft {
  source_identity?: string | null
  kind?: 'summary_update'
  previous_summary_md?: string
  expected_hash?: string
  draft_id: string
  project_slug: string
  created_at: string
  source_mode: ProviderMode | 'mcp'
  status: 'pending' | 'approved' | 'rejected'
  circuit_breaker: DreamingCircuitBreakerStats
  plan: DreamingPlan
  blocked_ops: DreamingBlockedOp[]
  /** 已成功落账的操作键（用于崩溃恢复后幂等继续审批，不重复写入） */
  applied_op_keys?: string[]
  resolved_at: string | null
}

export interface DreamingRunRecord {
  source_identity?: string | null
  proposed_candidates?: number
  blocked_ops?: DreamingBlockedOp[]
  run_id: string
  project_slug: string
  ts: string
  mode: ProviderMode | 'mcp'
  provider_id: string | null
  model: string | null
  status: 'applied' | 'draft_summary_update' | 'draft_circuit_broken' | 'approved' | 'rejected' | 'noop' | 'failed'
  added_count: number
  superseded_count: number
  archived_count: number
  blocked_count: number
  quote_verified_count: number
  draft_id: string | null
  error?: string | null
}

// ---------- v0.2-B：飞书双模式前线收件箱、异步 Write Gate、Auto-L1/L2 与实体知识库 ----------

export type FeishuMode = 'disabled' | 'lark-cli' | 'app-ws'

export type FeishuAutoLevel = 'auto-l1' | 'auto-l2'

export interface FeishuWhitelistChat {
  role?: 'work' | 'feed'
  chat_id: string
  name: string
  project_slug: string | null
}

export type DelegateMode = 'off' | 'suggest_only' | 'auto_after_180s'

export interface FeishuConfig {
  remote_control_enabled?: boolean
  remote_report_self_dm?: boolean
  remote_binding?: FeishuRemoteBinding | null
  enable_slash_c?: boolean
  delegate_mode?: DelegateMode
  delegate_countdown_sec?: number
  feed_daily_p0_limit?: number
  learning_ttl_days?: number
  mode: FeishuMode
  lookup_enabled?: boolean
  lookup_allow_non_whitelist_chats: boolean
  lookup_bound_identity?: string | null
  /** 可选 lark-cli 绝对路径（解决 GUI 环境缺 nvm PATH） */
  lark_cli_path: string
  /** 飞书自建应用 App ID（非敏感） */
  app_id: string
  /** 服务端生成的 orca.secrets 键名 */
  app_secret_key: string
  /** 运行时由 Worker 填充：当前是否已配置 App Secret（不落盘明文） */
  has_app_secret?: boolean
  whitelist_chats: FeishuWhitelistChat[]
  /** 模式 1（用户态 lark-cli）下定时查询全量 @我 */
  poll_at_me: boolean
  /** 模式 1（用户态 lark-cli）下定时查询私聊 */
  poll_meetings?: boolean
  meeting_poll_sec?: number
  poll_dm: boolean
  /** 群轮询最小间隔（秒，活跃期默认 30s） */
  min_poll_sec: number
  /** 群轮询最大退避间隔（秒，静默期默认 120s） */
  max_poll_sec: number
  /** 群×时间窗合批分诊时长（秒，默认 300s） */
  batch_window_sec: number
  /** 命中即时分诊通道的关键词 */
  urgent_keywords: string[]
  /** 前线自动化分级：auto-l1（默认人点派发）| auto-l2（实验自动预研） */
  auto_level: FeishuAutoLevel
  /** 必须显式确认已知晓 Orca 无法对 Codex/Antigravity 强制只读后才允许开启 Auto-L2 */
  auto_l2_acknowledged: boolean
  /** Auto-L2 自动派发使用的 Agent 类型 */
  auto_l2_agent: AutomationAgentKind
  /** 可选：Auto-L2 统一路由到的 Frontier Agent 工作区（如 folder:...、目录路径或工作区名称）；留空按项目 Worktree 派发 */
  auto_l2_target_workspace?: string
  /** Auto-L2 自动派发最低置信度阈值（0-1，默认 0.85） */
  auto_l2_min_confidence: number
  /** Auto-L2 每小时最多自动派发次数（防消息风暴，默认 3） */
  auto_l2_max_per_hour: number
  /** 收到普通 Needs you 时是否立即弹桌面通知（默认 true；关闭后仅紧急关键词或预研完成时提醒） */
  notify_on_triage?: boolean
  /** 收到 Needs you 时是否额外通过飞书私聊提醒自己（仅用户显式启用） */
  notify_self_dm: boolean
}

export interface FeishuHealthStatus {
  profile?: string | null
  mode: FeishuMode
  status: 'disabled' | 'healthy' | 'expired' | 'missing_cli' | 'disconnected' | 'error'
  resolved_cli_path: string | null
  identity_name: string | null
  identity_open_id: string | null
  ws_connected: boolean
  /** 如实告知当前模式的监听边界 */
  coverage_note: string
  last_poll_at: string | null
  last_error: string | null
}

export interface FeishuRawMessage {
  message_id: string
  chat_id: string
  chat_name: string | null
  chat_type: 'group' | 'p2p'
  sender_id: string
  sender_name: string
  /** 发送者类型（lark-cli 返回 'user' | 'app'，水合仅针对人工发言） */
  sender_type?: string | null
  /** 飞书消息类型（text / post / interactive 等） */
  msg_type?: string | null
  ts: number
  text: string
  is_at_me: boolean
  root_id?: string | null
  parent_id?: string | null
  /** 飞书话题 ID（omt_xxx） */
  thread_id?: string | null
  /** 群内单调递增消息序号（解决 create_time 仅精确到分钟的排序问题） */
  message_position?: number | null
  /** 话题内单调递增消息序号 */
  thread_message_position?: number | null
}

export type TriagePriority = 'needs_you' | 'fyi' | 'noise'

export function hasFrontierFollowup(item: Pick<FeishuTriageItem, 'status' | 'latest_run' | 'latest_report'>): boolean {
  return item.status === 'dispatched' && (!!item.latest_run && (item.latest_run.phase !== 'ended' || !item.latest_report) ||
    !!item.latest_report?.needs_human_decision || item.latest_report?.verdict === 'actionable')
}

export type TriageStatus = 'open' | 'dispatched' | 'dismissed'

export interface FeishuTriageItem {
  conversation_key?: string
  topic_aliases?: string[]
  message_ids?: string[]
  context_message_ids?: string[]
  context_revision?: number
  last_activity_at?: string
  close_reason?: 'noise' | 'expired' | 'self_replied' | 'manual' | null
  latest_run_id?: string | null
  latest_run?: Pick<FrontierRun, 'run_id' | 'phase' | 'host_state' | 'host_outcome' | 'current_revision' | 'acked_revision' | 'reported_revision'> | null
  latest_report?: Omit<FrontierReport, 'evidence_refs' | 'action_options' | 'outbound_ids'> &
    Partial<Pick<FrontierReport, 'evidence_refs' | 'action_options' | 'outbound_ids'>> | null
  unread_revision?: number
  unread_updates?: number
  prefetch_hints?: { ref: string; preview: string }[]
  manual_dispatch_only?: boolean
  /** 是否值得自动唤醒 Agent 做只读预研（false 时仅入收件箱/待办，不触发 Auto-L2） */
  needs_agent?: boolean
  extracted?: boolean
  /** Panel 查询时附带已经转化的内部任务。 */
  task_id?: string
  /** Panel 回读首条来源的实际归属，供采纳记忆时核对。 */
  source_project_slug?: string | null
  source_identity?: string | null
  /** 仅供侧栏展示，不传入派发提示或自提醒。 */
  preview?: string
  id: string
  chat_id: string
  chat_name: string
  chat_type: 'group' | 'p2p'
  priority: TriagePriority
  lane: 'instant' | 'batch'
  title: string
  summary: string
  suggested_action: string
  /** 结构化多步行动计划（v0.3 新增，供人工审阅与派发带入上下文） */
  plan_steps?: string[]
  /** 建议优先处理的 Agent 类型（可选） */
  recommended_agent?: AutomationAgentKind | null
  project_slug: string | null
  confidence: number
  message_count: number
  source_refs: string[]
  /** 按消息顺序排好序的前文上下文 L0 引用句柄（供 Auto-L1 派发直接回读，不依赖 ordinal 邻居） */
  context_refs?: string[]
  /** 正则提取的关联飞书文档链接（零 API 成本，供 Agent 按需调 feishu_lookup） */
  referenced_docs?: string[]
  sender_names: string[]
  created_at: string
  latest_msg_ts: number
  status: TriageStatus
  dispatched_at: string | null
  dispatched_workspace_id: string | null
  dispatched_terminal_id: string | null
  dispatched_mode: FeishuAutoLevel | null
}

export interface FeishuChatCandidate {
  chat_id: string
  name: string
  chat_mode?: string | null
  member_count?: number | null
}

export interface FeishuDocHit {
  token: string
  doc_type: string
  title: string
  url: string | null
  owner: string | null
  updated_at: string | null
}

export interface FeishuDocContent {
  token: string
  title: string
  url: string | null
  markdown: string
  truncated: boolean
}

export interface FeishuDocPage extends FeishuDocContent {
  content_hash: string
  next_offset: number | null
  total_bytes: number
}

export type OutboundKind = 'send_message' | 'reply_message'

export type OutboundStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'rejected'

export interface PendingOutboundItem {
  approval_audit?: import('./feishu/write-gate.ts').ApprovalAudit
  origin_run_id?: string | null
  origin_triage_id?: string | null
  source?: 'slash_c'
  source_identity?: string
  /** 旧提案从版本 0 开始。 */
  version?: number
  id: string
  kind: OutboundKind
  target_type: 'chat_id' | 'user_id' | 'message_id'
  target_id: string
  target_label: string | null
  reply_to_message_id: string | null
  content: string
  reason: string | null
  source_actor: 'mcp' | 'panel' | 'cli' | 'system'
  project_slug: string | null
  /** 入队时绑定的发送模式与发件身份，防止切换账号/模式后误用新身份发送旧提案 */
  expected_mode?: FeishuMode | null
  expected_identity?: string | null
  idempotency_key: string
  status: OutboundStatus
  created_at: string
  resolved_at: string | null
  sent_message_id: string | null
  error: string | null
}

export type EntityKind = 'people' | 'docs' | 'topics'

export interface KbEntity {
  kind: EntityKind
  slug: string
  name: string
  project_slugs: string[]
  external_ref: string | null
  summary: string
  updated_at: string
}

export interface ProjectListItem {
  latest_ts?: number | null
  slug: string
  name: string
  active_memories: number
  total_memories: number
  raw_records: number
  repo_root: string | null
}

export interface UpsertRawOptions {
  replaceFile?: string
  /** 为 true 时，若 (source_kind, session_id, ordinal) 已存在则保留首条记录（供 Antigravity 确定性去重） */
  keepFirst?: boolean
}

/** 采集器与 Worker 共享的最小 Store 写入/查询抽象，便于模块解耦与单测替身 */
export interface CollectorStoreSink {
  takeStalePersonalFiles?(): string[]
  upsertRawRecords(records: RawRecordInput[], options?: UpsertRawOptions): number
  deleteRawRecordsForFile(filePath: string): number
  deleteRawRecordsForSession(sourceKind: SourceKind, sessionId: string): number
  rebindCodexFile(filePath: string, sessionId: string): void
  relocateSessionFile(sourceKind: SourceKind, sessionId: string, newFilePath: string): number
  getSessionProjectOverride(sourceKind: SourceKind, sessionId: string): string | null
  backfillSessionProjectIfNull?(sourceKind: SourceKind, sessionId: string, projectSlug: string): number
  getIndexGeneration?(): string
  upsertProjectMeta(meta: ProjectMeta): void
}

export interface ParsedRef {
  layer: 'l0' | 'l1'
  source_kind?: SourceKind
  session_id?: string
  ordinal?: number
  project?: string
  memory_id?: string
  entity_kind?: EntityKind
  entity_slug?: string
}

export function formatRawRef(sourceKind: SourceKind, sessionId: string, ordinal: number): string {
  if (sourceKind === 'antigravity') {
    return `antigravity:${sessionId}#step:${ordinal}`
  }
  return `${sourceKind}:${sessionId}#ord:${ordinal}`
}

export function formatKbRef(projectSlug: string, memoryId?: string): string {
  return memoryId ? `kb:${projectSlug}#${memoryId}` : `kb:${projectSlug}`
}

export function formatEntityRef(kind: EntityKind, slug: string): string {
  return `entity:${kind}:${slug}`
}

export function isFeishuRef(ref: unknown): boolean {
  return typeof ref === 'string' && /^feishu_(?:msg|meeting|feed):/.test(ref.trimStart())
}

export function parseRef(ref: string): ParsedRef | null {
  const trimmed = ref.trim()
  if (trimmed.startsWith('kb:')) {
    const rest = trimmed.slice(3)
    if (!rest) return null
    const hashIdx = rest.indexOf('#')
    if (hashIdx === -1) {
      return { layer: 'l1', project: rest }
    }
    const project = rest.slice(0, hashIdx)
    const memoryId = rest.slice(hashIdx + 1)
    if (!project || !memoryId) return null
    return { layer: 'l1', project, memory_id: memoryId }
  }

  const em = /^entity:(people|docs|topics):([a-z0-9][a-z0-9._-]{0,63})$/i.exec(trimmed)
  if (em && !em[2].includes('..')) {
    return {
      layer: 'l1',
      entity_kind: em[1] as EntityKind,
      entity_slug: em[2]
    }
  }

  const m = /^(codex|claude|antigravity|pi|learning_note|feishu_feed|feishu_msg|feishu_meeting):(.+)#(ord|step):(\d+)$/.exec(trimmed)
  if (!m) return null
  const ordinal = Number.parseInt(m[4], 10)
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null
  return {
    layer: 'l0',
    source_kind: m[1] as SourceKind,
    session_id: m[2],
    ordinal
  }
}

export const taskStatuses = ['todo', 'in_progress', 'needs_input', 'in_review', 'done', 'archived'] as const
export type TaskStatus = typeof taskStatuses[number]
export interface TaskMetadata {
  creation_origin?: 'auto' | 'manual'
  task_kind?: 'work' | 'learning'
  expires_at?: string | null
  estimated_minutes?: number | null
  source_url?: string | null
  peer_comments?: string[]
  feed_item_id?: string | null
  archive_reason?: 'ttl_expired'
  horizon: 'short_term' | 'long_term'
  priority: 'high' | 'medium' | 'low'
  due_at: string | null
  source_kind: 'manual' | 'feishu_msg' | 'feishu_meeting' | 'feishu_feed'
  source_item_key: string | null
  source_identity: string | null
  origin_title: string | null
}
/** 截止日期允许仅指定日；拒绝 Date.parse 自动进位的无效日期。 */
export function taskDateMillis(value: unknown): number | null {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return null
  const day = value.slice(0, 10)
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(day).toJSON()?.slice(0, 10) !== day) return null
  return time
}

export interface TaskInput extends Partial<TaskMetadata> {
  project_slug: string | null
  title: string
  description?: string
  plan_steps?: string[]
  source_triage_id?: string | null
  source_refs?: string[]
  context_refs?: string[]
  referenced_docs?: string[]
}
// 派发入口只接受已归属项目的任务，旧账本可能缺少新增元数据。
export interface Task<Project extends string | null = string> extends Required<Omit<TaskInput, keyof TaskMetadata | 'project_slug'>>, Partial<TaskMetadata> {
  project_slug: Project
  id: string
  status: TaskStatus
  review_feedback?: string | null
  last_reviewed_at?: string | null
  current_attempt_id: string | null
  assigned_agent: AutomationAgentKind | null
  workspace_id: string | null
  terminal_id: string | null
  session_id: string | null
  latest_outcome: string | null
  latest_summary: string | null
  summary_ref: string | null
  next_step: string | null
  created_at: string
  updated_at: string
}
export type StoredTask = Task<string | null> & TaskMetadata
export type TaskUpdate = Partial<Pick<StoredTask, 'title' | 'description' | 'project_slug' | 'horizon' | 'priority' | 'due_at'>>
export interface TaskAttempt {
  attempt_id: string
  predecessor_id: string | null
  agent: AutomationAgentKind
  started_at: string
  workspace_id: string | null
  terminal_id: string | null
  session_id: string | null
  summary: string | null
  summary_ref: string | null
  outcome: string | null
  next_step: string | null
  ended: boolean
  host_state?: FrontierRun['host_state']
  acked_revision?: number
  reported_revision?: number
  human_taken_over?: boolean
  awaiting_outcome?: boolean
  observed_at: number
  received_at: number
}
export interface TaskReviewInput {
  task_id: string
  expected_attempt_id: string
  decision: 'accept' | 'reject'
  feedback?: string
  adopt_candidate_ids?: string[]
}

export interface TaskReviewRecord {
  reviewer_identity: string | null
  attempt_id: string
  decision: TaskReviewInput['decision']
  feedback: string | null
  workspace_id: string | null
  adopt_candidate_ids: string[]
}

export type TaskEvent = { event_id: string; ts: string; actor: MemoryEventActor } & (
  | { type: 'task.create'; payload: Task<string | null> }
  | { type: 'task.guidance'; payload: { id: string; revision: number; text: string; actor: 'panel' | 'feishu_remote'; created_at: string } }
  | { type: 'task.update'; payload: { id: string; changes: TaskUpdate } }
  | { type: 'task.attempt.start'; payload: { id: string; attempt: TaskAttempt; project_slug?: string; token_hash: string } }
  | { type: 'task.attempt.attached'; payload: { id: string; attempt_id: string; workspace_id: string; terminal_id: string | null } }
  | { type: 'task.review'; payload: TaskReviewRecord & { id: string } }
  | { type: 'task.status'; payload: { id: string; status: TaskStatus; close: boolean; reason?: 'ttl_expired'; review?: TaskReviewRecord & { type: 'task.review' } } }
  | { type: 'task.attempt.update'; payload: { id: string; attempt_id: string; status: TaskStatus; ended?: boolean;
      acked_revision?: number; reported_revision?: number; human_taken_over?: boolean; host_state?: FrontierRun['host_state']; awaiting_outcome?: boolean; observed_at?: number; received_at?: number; session_id?: string; summary?: string; summary_ref?: string; outcome?: string | null; next_step?: string } }
)

export interface FrontierReport {
  report_id: string
  run_id: string
  triage_id: string
  context_revision: number
  verdict: 'actionable' | 'resolved' | 'noise' | 'inconclusive'
  summary: string
  evidence_refs: string[]
  action_options: string[]
  outbound_ids: string[]
  needs_human_decision: boolean
  needs_code_change: boolean
  reported_at: string
}

export interface FrontierStarted {
  initiated_by?: 'auto_l2' | 'panel' | 'feishu_remote'
  run_id: string
  triage_id: string
  conversation_key: string
  source_mode: Exclude<FeishuMode, 'disabled'>
  source_identity: string
  workspace_id: string
  target_label: string
  agent: AutomationAgentKind
  project_slug: string | null
  initial_revision: number
  token_hash: string
  started_at: string
}

export interface FrontierRun extends Omit<FrontierStarted, 'initial_revision'> {
  terminal_id: string | null
  session_id: string | null
  phase: 'starting' | 'attached' | 'ended' | 'uncertain'
  host_state: 'working' | 'blocked' | 'waiting' | 'done' | null
  host_outcome: string | null
  observed_at: string
  current_revision: number
  acked_revision: number
  reported_revision: number
  latest_report: FrontierReport | null
  feedback: 'useful' | 'not_useful' | null
  human_taken_over: boolean
}

export interface FrontierInput {
  triage_id: string
  run_id?: string
  revision: number
  kind: 'external_evidence' | 'owner_guidance'
  source_refs?: string[]
  text?: string
  actor: 'system' | 'panel' | 'feishu_remote'
  created_at: string
}

export interface NoticeDelivery {
  notice_key: string
  source_identity: string
  triage_id?: string
  run_id?: string
  reason: string
  channel: 'desktop' | 'feishu_self_dm'
  outcome: 'delivered' | 'failed' | 'unknown' | 'skipped'
  revision?: number
  sent_message_id?: string
  ts: string
}

export interface FrontierPayloads {
  'frontier.started': FrontierStarted
  'frontier.attached': { run_id: string; terminal_id: string; session_id?: string; attached_at: string }
  'frontier.observed': { run_id: string; phase: FrontierRun['phase']; terminal_id?: string; host_state?: FrontierRun['host_state']; host_outcome?: string | null; session_id?: string; observed_at: string }
  'frontier.takeover': { run_id: string; actor: 'panel' }
  'frontier.input': FrontierInput
  'frontier.acked': { run_id: string; acked_revision: number; acked_at: string }
  'frontier.reported': { report: FrontierReport }
  'frontier.feedback': { run_id: string; triage_id: string; source_identity: string; useful: boolean; action_taken?: string | null; actor: 'panel' | 'feishu_remote' | 'cli'; created_at: string }
  'notice.delivery': NoticeDelivery
}
export type FrontierChange = { [K in keyof FrontierPayloads]: { type: K; payload: FrontierPayloads[K] } }[keyof FrontierPayloads]
export type FrontierEvent = FrontierChange & { event_id: string; ts: string; actor: MemoryEventActor }

export interface FeishuRemoteBinding {
  cli_profile?: string | null
  mode: 'lark-cli'
  owner_identity: string
  self_chat_id: string
  binding_id: string
  paired_at: string
  totp_verified: boolean
  totp_secret_key: string
}

export interface SupervisionItem {
  is_latest?: boolean
  kind: 'frontier' | 'task'
  id: string
  triage_id?: string | null
  attempt_id?: string | null
  title: string
  project_slug: string | null
  workspace_id: string | null
  target_label: string | null
  agent: AutomationAgentKind | null
  terminal_id: string | null
  session_id: string | null
  phase: 'starting' | 'working' | 'waiting_human' | 'stalled' | 'ended' | 'uncertain'
  host_state: FrontierRun['host_state']
  host_outcome: string | null
  started_at: string
  observed_at: string
  current_revision: number
  acked_revision: number
  reported_revision: number
  pending_guidance: number
  has_report: boolean
  verdict?: FrontierReport['verdict'] | null
  human_taken_over: boolean
}

export interface NorthStarMetrics {
  window_days: 7 | 30
  from_iso: string
  to_iso: string
  interruptions_per_useful_prework: number | null
  proactive_interruptions: number
  channel_deliveries: { desktop: number; feishu_self_dm: number; failed: number; unknown: number }
  auto_l2_started: number
  auto_l2_reported: number
  auto_l2_hit_rate: number | null
  auto_l2_feedback_count: number
  auto_l2_useful_count: number
  auto_l2_unrated_count: number
  auto_l2_useful_rate: number | null
  drafts_approved: number
  drafts_rejected: number
  draft_approval_rate: number | null
  triages_created: number
  triages_noise_auto_closed: number
  auto_noise_ratio: number | null
  close_reasons: Record<'noise' | 'expired' | 'self_replied' | 'manual', number>
}
