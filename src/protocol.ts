// Panel <-> Worker RPC 契约定义（panel/ HTML Frame 与 src/worker.ts 共用）
import type {
  AutomationAgentKind,
  ContextResponse,
  CorvusStatus,
  DailyTokenUsage,
  DreamingDraft,
  DreamingRunRecord,
  EntityContextResponse,
  EntityKind,
  FeishuAutoLevel,
  FeishuChatCandidate,
  FeishuConfig as StoredFeishuConfig,
  FeishuHealthStatus,
  FeishuMode,
  FeishuTriageItem,
  KbEntity,
  MemoryCommitResult,
  MemoryItem,
  MemoryKind,
  MemoryStatus,
  ModelProviderConfig,
  OutboundKind,
  PendingOutboundItem,
  ProjectListItem,
  ProviderTestResult,
  SearchResponse,
  SearchScope,
  SourceKind,
  TriagePriority,
  UnassignedSessionSummary
} from './types'

/** 老版本 Panel 草稿可以缺省新增开关，保存时由 Worker 填充默认值。 */
export type FeishuConfig = Omit<StoredFeishuConfig, 'lookup_allow_non_whitelist_chats'> &
  Partial<Pick<StoredFeishuConfig, 'lookup_allow_non_whitelist_chats'>>

export type {
  AutomationAgentKind,
  ContextResponse,
  CorvusStatus,
  DailyTokenUsage,
  DreamingDraft,
  DreamingRunRecord,
  EntityContextResponse,
  EntityKind,
  FeishuAutoLevel,
  FeishuChatCandidate,
  FeishuHealthStatus,
  FeishuMode,
  FeishuTriageItem,
  KbEntity,
  MemoryCommitResult,
  MemoryItem,
  MemoryKind,
  MemoryStatus,
  ModelProviderConfig,
  OutboundKind,
  PendingOutboundItem,
  ProjectListItem,
  ProviderTestResult,
  SearchResponse,
  SearchScope,
  SourceKind,
  TriagePriority,
  UnassignedSessionSummary
}

import type { TaskStatus, TaskInput, StoredTask, TaskUpdate, TaskReviewInput } from './types'
import type { CandidateDecision, MemoryCandidate } from './types'
import type { CandidateFilter, CandidateProjection } from './core/candidates'
import type { DigestConfig, DigestSnapshot } from './digest/engine'
import type { TaskStore } from './tasks/store'
import type { DraftPage } from './dreaming/engine'

export type TaskListItem = Pick<StoredTask, 'horizon' | 'priority' | 'due_at' | 'source_kind' | 'origin_title' | 'id' | 'status' | 'title' | 'project_slug' | 'updated_at' | 'assigned_agent' |
  'summary_ref' | 'review_feedback' | 'current_attempt_id' | 'workspace_id' | 'terminal_id' | 'latest_outcome' | 'latest_summary' | 'plan_steps' | 'source_triage_id'>
export type TaskFilter = 'in_review' | 'working' | 'active' | 'done' | 'archived'

declare module 'orca' {
  interface PluginRequests {
    'corvus.frontier.get': { input: { triage_id: string; inputs_limit?: number; reports_limit?: number; outbound_limit?: number;
      inputs_offset?: number; reports_offset?: number; outbound_offset?: number }; output: { has_more?: boolean; run: Omit<import('./types').FrontierRun, 'token_hash'> | null; reports: import('./types').FrontierReport[]; inputs: import('./types').FrontierInput[]; outbound: Array<PendingOutboundItem & { content_truncated?: boolean }> } }
    'corvus.frontier.investigate': { input: { triage_id: string }; output: { run_id: string; workspace_id: string; terminal_id: string } }
    'corvus.frontier.feedback': { input: { run_id: string; useful: boolean; action_taken?: string }; output: { run: Omit<import('./types').FrontierRun, 'token_hash'> } }
    'corvus.supervision.list': { input: { include_ended?: boolean; limit?: number; offset?: number } | undefined; output: { items: import('./types').SupervisionItem[]; next_offset?: number | null } }
    'corvus.supervision.guide': { input: { id: string; text: string; expected_attempt_id?: string }; output: { ok: true; revision: number } }
    'corvus.supervision.resume': { input: { id: string }; output: { terminal_id: string; started: boolean } }
    'corvus.supervision.takeover': { input: { id: string }; output: { focused: boolean } }
    'corvus.metrics.get': { input: { days?: 7 | 30 } | undefined; output: { metrics: import('./types').NorthStarMetrics } }
    'corvus.feishu.remotePair': { input: { expected_binding_id?: string | null } | undefined; output: { binding: import('./types').FeishuRemoteBinding; otpauth_uri: string; secret_base32: string } }
    'corvus.feishu.remoteVerifyTotp': { input: { code: string }; output: { verified: true; binding: import('./types').FeishuRemoteBinding } }
    'corvus.feishu.remoteUnpair': { input: { expected_binding_id?: string } | undefined; output: { unpaired: true } }
    'corvus.guardrails.rollover': { input: { project_slug?: string; used_tokens?: number; context_window?: number } | undefined;
      output: ReturnType<typeof import('./guardrails/rollover').buildRolloverHandoff> }
    'corvus.guardrails.hook': { input: { copy?: boolean }; output: string }
    'corvus.feishu.copyDraft': { input: { id: string; expected_version: number }; output: boolean }
    'corvus.guardrails.resolve': { input: { id: string; action: 'apply' | 'cancel'; answer?: string }; output: { status: 'applied' | 'cancelled' | 'escalated' } }
    'corvus.cli.pending': { output: { id: string; summary: string }[] }
    'corvus.cli.confirm': { input: { id: string }; output: string }
    'corvus.feed.promote': { input: { id: string }; output: { id: string } }
    'corvus.digest.get': { output: { snapshot: DigestSnapshot; config: DigestConfig } }
    'corvus.digest.refresh': { output: { snapshot: DigestSnapshot; config: DigestConfig } }
    'corvus.digest.saveConfig': { input: DigestConfig; output: DigestConfig }
    'corvus.candidates.list': { input: CandidateFilter | undefined; output: ReturnType<CandidateProjection['list']> }
    'corvus.candidates.text': { input: { id: string; project_slug: string | null; page: number }; output: { text: string; page: number; has_more: boolean } }
    'corvus.candidates.source': { input: { id: string }; output: string }
    'corvus.candidates.accept': { input: CandidateDecision; output: MemoryCandidate }
    'corvus.candidates.dismiss': { input: { id: string }; output: MemoryCandidate }
    'corvus.tasks.list': { input: (NonNullable<Parameters<TaskStore['list']>[0]> & { filter?: TaskFilter }) | undefined; output: Omit<ReturnType<TaskStore['list']>, 'items'> & { items: TaskListItem[] } }
    'corvus.tasks.get': { input: { id: string }; output: ReturnType<TaskStore['get']> }
    'corvus.tasks.create': { input: Partial<Pick<TaskInput, 'title' | 'description' | 'plan_steps' | 'project_slug' | 'horizon' | 'priority' | 'due_at'>> & { triage_id?: string }; output: ReturnType<TaskStore['get']> }
    'corvus.tasks.dispatch': { input: { id: string; agent: AutomationAgentKind; predecessor_attempt_id?: string; target_workspace_id?: string; open_workspace?: boolean };
      output: { workspace_id: string; terminal_id: string; warning?: string } }
    'corvus.tasks.review': { input: TaskReviewInput; output: ReturnType<TaskStore['get']> }
    'corvus.tasks.focus': { input: { id: string }; output: { focused: boolean } }
    'corvus.tasks.update': { input: { id: string } & TaskUpdate; output: ReturnType<TaskStore['get']> }
    'corvus.tasks.updateStatus': { input: { id: string; status: TaskStatus }; output: ReturnType<TaskStore['get']> }
    'corvus.feishu.adoptMemory': { input: { triage_id: string; project_slug: string; source_ref?: string; kind?: MemoryKind; text?: string }; output: MemoryCommitResult }
    'corvus.feishu.bookmarkDoc': { input: { triage_id: string; project_slug: string; url?: string };
      output: { items: { entity: KbEntity; sync_error: string | null }[] } }
    /** 读取当前 Corvus 状态、索引进度与项目列表 */
    'corvus.bootstrap': {
      output: {
        status: CorvusStatus
        projects: ProjectListItem[]
      }
    }
    /** 联合搜索 L0 会话原文与 L1 结构化记忆 */
    'corvus.search': {
      input: {
        query: string
        cursor?: string
        scope?: SearchScope
        project_slug?: string | null
        source_kind?: SourceKind
        limit?: number
        offset?: number
      }
      output: SearchResponse
    }
    /** 读取指定 L0 或 L1 引用的上下文详情 */
    'corvus.context': {
      input: {
        ref: string
        before?: number
        after?: number
      }
      output: ContextResponse
    }
    /** 列出项目记忆条目（支持按项目、状态过滤与分页） */
    'corvus.memories.list': {
      input:
        | {
            project_slug?: string | null
            include_inactive?: boolean
            limit?: number
            offset?: number
          }
        | undefined
      output: {
        items: MemoryItem[]
        has_more?: boolean
        total?: number
      }
    }
    /** 在 Panel 中新增人类决策（唯一可产出 user_decided 的路径） */
    'corvus.memories.create': {
      input: {
        project_slug: string
        kind: MemoryKind
        text: string
        reason?: string
        supersedes_id?: string
        pinned?: boolean
        tags?: string[]
      }
      output: MemoryCommitResult
    }
    /** 置顶或取消置顶记忆条目 */
    'corvus.memories.pin': {
      input: {
        id: string
        pinned: boolean
      }
      output: {
        item: MemoryItem
      }
    }
    /** 人工确认某条记忆为主人拍板（user_decided） */
    'corvus.memories.promote': {
      input: {
        id: string
      }
      output: {
        item: MemoryItem
      }
    }
    /** 归档或标记旧记忆已失效 */
    'corvus.memories.status': {
      input: {
        id: string
        status: MemoryStatus
      }
      output: {
        item: MemoryItem
      }
    }
    /** 读取项目摘要（kb/projects/<slug>/summary.md） */
    'corvus.summary.get': {
      input: {
        project_slug: string
      }
      output: {
        project_slug: string
        summary_md: string
        byte_length: number
        content_hash: string
      }
    }
    /** 更新项目摘要（硬限 ≤1.5KB UTF-8，带 expected_hash 乐观锁防覆盖磁盘手改） */
    'corvus.summary.set': {
      input: {
        project_slug: string
        summary_md: string
        expected_hash?: string
      }
      output: {
        project_slug: string
        summary_md: string
        byte_length: number
        content_hash: string
      }
    }
    /** 列出尚未归属项目的会话（Antigravity 等 project_slug=null） */
    'corvus.sessions.unassigned': {
      input:
        | {
            limit?: number
          }
        | undefined
      output: {
        sessions: UnassignedSessionSummary[]
      }
    }
    /** 手动将未归属会话归档到指定项目 */
    'corvus.sessions.assign': {
      input: {
        source_kind: SourceKind
        session_id: string
        project_slug: string | null
      }
      output: {
        updated_records: number
      }
    }
    /** 触发立即增量扫描 */
    'corvus.index.sync': {
      output: {
        status: CorvusStatus
      }
    }
    /** 暂停或恢复历史回填 */
    'corvus.index.toggleBackfill': {
      input:
        | {
            paused?: boolean
          }
        | undefined
      output: {
        status: CorvusStatus
      }
    }
    /** 重建 SQLite FTS 索引 */
    'corvus.index.rebuild': {
      output: {
        status: CorvusStatus
      }
    }
    /** 读取模型提供方配置、当日 Token 用量与系统 Keyring 状态 */
    'corvus.providers.get': {
      output: {
        config: ModelProviderConfig
        usage: DailyTokenUsage
        keyring_status: 'os-keyring' | 'unavailable'
      }
    }
    /** 保存模型提供方配置（API Key 单独写入 orca.secrets，null 表示删除）并同步 Automation 定时任务 */
    'corvus.providers.save': {
      input: {
        config: ModelProviderConfig
        api_keys?: Record<string, string | null>
      }
      output: {
        config: ModelProviderConfig
        automation_sync_error: string | null
      }
    }
    /** 测试指定 BYOK Profile 连通性（支持传入当前草稿地址/模型/密钥，避免错发密钥到旧端点） */
    'corvus.providers.test': {
      input: {
        profile_id: string
        override_api_key?: string | null
        override_base_url?: string
        override_model?: string
        clear_api_key?: boolean
      }
      output: ProviderTestResult
    }
    /** 读取 Dreaming 草稿箱与最近运行记录（默认有界分页防超过 1 MiB 宿主响应上限） */
    'corvus.dreaming.status': {
      input:
        | {
            runs_limit?: number
            drafts_offset?: number
            metadata_only?: boolean
            drafts_limit?: number
          }
        | undefined
      output: {
        pending_count?: number
        draft_metadata?: DraftPage['draft_metadata']
        total?: number
        has_more?: boolean
        drafts: DreamingDraft[]
        runs: DreamingRunRecord[]
        automation_configured: boolean
      }
    }
    /** 手动触发一次 Dreaming 离线整理（BYOK 直接运行，Automation 模式提示或校验） */
    'corvus.dreaming.run': {
      input:
        | {
            project_slug?: string | null
            lookback_hours?: number
          }
        | undefined
      output: {
        run: DreamingRunRecord
        draft: DreamingDraft | null
      }
    }
    /** 审批通过或驳回熔断拦截的 Dreaming 草稿（仅限 Panel 人工手势） */
    'corvus.dreaming.resolveDraft': {
      input: {
        draft_id: string
        action: 'approve' | 'reject'
      }
      output: {
        draft: DreamingDraft
        run: DreamingRunRecord
      }
    }
    /** 读取飞书配置、连接健康、前线分诊列表、Write Gate 待审队列与实体知识库 */
    'corvus.feishu.get': {
      input:
        | {
            triage_previews?: boolean
            outbound_previews?: boolean
            include_entities?: boolean
            triage_offset?: number
            outbound_offset?: number
            triage_limit?: number
            outbound_limit?: number
          }
        | undefined
      output: {
        config: FeishuConfig
        health: FeishuHealthStatus
        pending_outbound?: number
        needs_you?: number
        frontier_followups?: number
        triage_total?: number
        outbound_total?: number
        triage: FeishuTriageItem[]
        outbound: Array<PendingOutboundItem & { content_truncated?: boolean }>
        entities: KbEntity[]
      }
    }
    /** 保存飞书双模式配置（App Secret 单独写入 orca.secrets，null 表示清除） */
    'corvus.feishu.saveConfig': {
      input: {
        config: Omit<FeishuConfig, 'lookup_allow_non_whitelist_chats'> & { lookup_allow_non_whitelist_chats?: boolean }
        changed_keys?: (keyof FeishuConfig)[]
        app_secret?: string | null
      }
      output: {
        config: FeishuConfig
        health: FeishuHealthStatus
      }
    }
    /** 测试飞书接入连通性（支持传入未保存草稿路径或自建应用凭证） */
    'corvus.feishu.test': {
      input:
        | {
            override_mode?: FeishuMode
            override_cli_path?: string
            override_app_id?: string
            override_app_secret?: string | null
            clear_app_secret?: boolean
          }
        | undefined
      output: {
        ok: boolean
        health: FeishuHealthStatus
        error?: string
      }
    }
    /** 立即触发一次飞书拉取与分诊合批刷新 */
    'corvus.feishu.pollNow': {
      output: {
        fetched: number
        archived: number
        triaged: number
        health: FeishuHealthStatus
      }
    }
    /** 忽略某条飞书分诊记录 */
    'corvus.feishu.dismissTriage': {
      input: {
        triage_id: string
      }
      output: {
        item: FeishuTriageItem
      }
    }
    /** Auto-L1 人工点击派发：创建/打开工作区并拉起 Agent，且将 memory_brief 直拼 prompt */
    'corvus.feishu.dispatch': {
      input: {
        triage_id: string
        project_slug: string
        agent: AutomationAgentKind
        create_worktree?: boolean
        open_workspace?: boolean
      }
      output: {
        item: FeishuTriageItem
        workspace_id: string
        terminal_id: string
      }
    }
    /** Write Gate 人工审批发送或驳回飞书外发提案（仅限 Panel 人工手势） */
    'corvus.feishu.resolveOutbound': {
      input: {
        outbound_id: string
        expected_version: number
        action: 'approve' | 'reject'
        reason?: string
      }
      output: {
        item: PendingOutboundItem
      }
    }
    /** 从 Panel 手动新增一条外发提案进入 Write Gate 队列 */
    'corvus.feishu.proposeOutbound': {
      input: {
        kind: OutboundKind
        target_type: 'chat_id' | 'user_id' | 'message_id'
        target_id: string
        target_label?: string
        reply_to_message_id?: string
        content: string
        reason?: string
        project_slug?: string
      }
      output: {
        item: PendingOutboundItem
      }
    }
    /** 编辑前读取完整实体及当前版本。 */
    'corvus.entities.get': {
      input: { kind: EntityKind; slug: string }
      output: { entity: KbEntity }
    }
    /** 独立读取知识实体预览分页。 */
    'corvus.entities.list': {
      input: { offset?: number; limit?: number } | undefined
      output: { items: KbEntity[]; total: number }
    }
    'corvus.feishu.getOutbound': {
      input: { outbound_id: string }
      output: { item: PendingOutboundItem }
    }
    'corvus.feishu.editOutbound': {
      input: { outbound_id: string; expected_version: number; content: string }
      output: { item: PendingOutboundItem }
    }
    /** 新增实体或按原 slug 更新。 */
    'corvus.entities.upsert': {
      input: {
        kind: EntityKind
        slug?: string
        expected_updated_at?: string
        name: string
        project_slugs?: string[]
        external_ref?: string | null
        summary: string
      }
      output: {
        entity: KbEntity
      }
    }
    /** 删除 people / docs / topics 实体知识条目 */
    'corvus.entities.delete': {
      input: {
        kind: EntityKind
        slug: string
      }
      output: {
        deleted: boolean
      }
    }
    /** 通过本机 lark-cli 列出或按关键词搜索飞书群聊（供侧栏勾选，免手填 chat_id） */
    'corvus.feishu.listChats': {
      input: {
        query?: string
        override_cli_path?: string
      } | undefined
      output: {
        chats: FeishuChatCandidate[]
      }
    }
    /** 将已绑定飞书链接/token 的 docs 实体一键拉取最新正文摘要并刷新索引 */
    'corvus.entities.syncDoc': {
      input: {
        slug: string
      }
      output: {
        entity: KbEntity
        synced_bytes: number
        truncated: boolean
      }
    }
  }

  interface PluginPanelEvents {
    'corvus.tasks.changed': {}
    'corvus.feishu.accountChanged': {}
    'corvus.status': CorvusStatus
    'corvus.memories.changed': {
      project_slug: string
    }
    'corvus.dreaming.changed': {
      pending_drafts: number
    }
    'corvus.feishu.changed': {
      pending_outbound: number
      needs_you: number
    }
  }
}
