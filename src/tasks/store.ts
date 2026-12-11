import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { taskDateMillis, taskStatuses, type AutomationAgentKind, type StoredTask, type SupervisionItem, type TaskMetadata, type TaskUpdate, type TaskAttempt, type TaskEvent, type TaskInput, type TaskStatus, type TaskReviewInput, type TaskReviewRecord } from '../types.ts'
import { foldText } from '../core/ngram.ts'
import { redactSecrets } from '../shared/redact.ts'

export function meetingExtractionKey(origin: string, title: string) {
  const normalized = foldText(redactSecrets(title)).trim().replace(/\s+/gu, ' ')
  return origin + ':extracted:' + createHash('sha256').update(normalized).digest('hex')
}

type Lesson = { task_id: string; attempt_id: string; title: string; project_slug: string | null; source_identity: string | null; feedback: string | null; summary: string | null }
type Guidance = Extract<TaskEvent, { type: 'task.guidance' }>['payload']
type Row = { guidance?: Guidance[]; receipt_token_hash?: string; lessons?: Lesson[]; lastRejection?: TaskReviewRecord; archivedFromReview?: boolean; review?: TaskReviewRecord; task: StoredTask; attempts: TaskAttempt[]; token_hash: string | null }
type EventData<E extends TaskEvent> = E extends TaskEvent ? Pick<E, 'type' | 'payload'> : never
export interface TaskObservation {
  terminalId?: string | null
  sessionId?: string | null
  workspaceListId?: string | null
  workspaceId?: string | null
  snapshot?: boolean
  state: 'working' | 'blocked' | 'waiting' | 'done'
  receivedAt: number
  mainAgent?: { outcome?: string; stateStartedAt: number }
}
function field(value: string, max: number) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max) throw new Error('Invalid task text')
  return redactSecrets(value)
}
function strings(values: string[] = []) {
  if (!Array.isArray(values) || values.length > 100) throw new Error('Invalid task list')
  return values.map(v => field(v, 2048))
}
function taskMetadata(input: Partial<TaskMetadata> & { source_triage_id?: string | null }): TaskMetadata {
  return { task_kind: input.task_kind ?? 'work',
    ...(input.task_kind === 'learning' && { expires_at: input.expires_at, source_url: input.source_url,
      estimated_minutes: input.estimated_minutes, peer_comments: input.peer_comments, feed_item_id: input.feed_item_id }),
    horizon: input.horizon ?? 'short_term', priority: input.priority ?? 'medium', due_at: input.due_at ?? null,
    source_kind: input.source_kind ?? (input.source_triage_id ? 'feishu_msg' : 'manual'),
    source_item_key: input.source_item_key ?? null, source_identity: input.source_identity ?? null, origin_title: input.origin_title ?? null }
}
function editable(input: TaskUpdate): TaskUpdate {
  const changes: TaskUpdate = {}
  if (input.title !== undefined) {
    changes.title = field(input.title, 512)
    if (!changes.title.trim()) throw new Error('Missing task title')
  }
  if (input.description !== undefined) changes.description = field(input.description, 16384)
  if (input.horizon !== undefined) {
    if (!['short_term', 'long_term'].includes(input.horizon)) throw new Error('Invalid task horizon')
    changes.horizon = input.horizon
  }
  if (input.priority !== undefined) {
    if (!['high', 'medium', 'low'].includes(input.priority)) throw new Error('Invalid task priority')
    changes.priority = input.priority
  }
  if (input.due_at !== undefined) {
    if (input.due_at !== null && taskDateMillis(input.due_at) === null) throw new Error('Invalid task due_at')
    changes.due_at = input.due_at
  }
  return changes
}
export function taskVisibleTo(task: Pick<TaskMetadata, 'source_kind' | 'source_identity'>, identity: string | null) {
  return task.source_identity ? task.source_identity === identity : task.source_kind === 'manual'
}

export class TaskStore {
  // 心跳只更新内存中的乱序水位，详情与可重放的状态只取账本记录。
  private readonly heartbeats = new Map<string, { at: number; received: number }>()
  private readonly pendingAdoptions = new Map<string, TaskReviewRecord & { actor: 'panel' | 'cli' }>()
  private readonly idsByItem = new Map<string, string>()
  private rows = new Map<string, Row>()
  constructor(private readonly append: (event: TaskEvent) => void, private readonly project: (slug: string) => string) {}
  delegateReceipts?: (taskId: string, identity: string | null) => Map<string, import('../guardrails/delegate.ts').DelegateReceipt>
  clear() { this.pendingAdoptions.clear(); this.rows.clear(); this.idsByItem.clear(); this.heartbeats.clear() }
  private write(change: EventData<TaskEvent>, actor: TaskEvent['actor']) {
    this.append({ ...change, event_id: randomUUID(), ts: new Date().toISOString(), actor })
  }
  private row(id: string) {
    const row = this.rows.get(id)
    if (!row) throw new Error('Task not found')
    return row
  }
  apply(e: TaskEvent): void {
    if (e.type === 'task.create') {
      const key = e.payload.source_item_key
      if (key) {
        this.idsByItem.set(key, e.payload.id)
        // 旧账本只有数组位置，用创建时的标题恢复指纹，人工改名不影响重试。
        const legacy = e.payload.source_kind === 'feishu_meeting' && /^(feishu_meeting:.+):extracted:\d+$/.exec(key)
        if (legacy) this.idsByItem.set(meetingExtractionKey(legacy[1], e.payload.title), e.payload.id)
      }
      this.rows.set(e.payload.id, { task: { ...structuredClone(e.payload), ...taskMetadata(e.payload),
        ...(e.payload.task_kind === 'learning' && { creation_origin: e.payload.creation_origin ?? (e.actor === 'system' ? 'auto' : 'manual') }) }, attempts: [], token_hash: null })
      return
    }
    const row = this.row(e.payload.id)
    const t = row.task
    const a = row.attempts.at(-1)
    switch (e.type) {
      case 'task.attempt.start': {
        if (e.payload.project_slug) t.project_slug = e.payload.project_slug
        if (a) { a.ended = true; this.heartbeats.delete(a.attempt_id) }
        const attempt = structuredClone(e.payload.attempt)
        row.attempts.push(attempt)
        row.receipt_token_hash = row.token_hash = e.payload.token_hash
        Object.assign(t, { status: 'in_progress', current_attempt_id: attempt.attempt_id, assigned_agent: attempt.agent,
          workspace_id: null, terminal_id: null, session_id: null, latest_outcome: null, latest_summary: null, summary_ref: null, next_step: null })
        break
      }
      case 'task.guidance': (row.guidance ??= []).push(e.payload); break
      case 'task.update': Object.assign(t, e.payload.changes); break
      case 'task.review':
        row.review = e.payload
        if (e.payload.decision === 'reject') row.lastRejection = e.payload
        else if (row.lastRejection && row.lastRejection.attempt_id !== e.payload.attempt_id) {
          (row.lessons ??= []).push({ task_id: t.id, attempt_id: e.payload.attempt_id, title: t.title,
            project_slug: t.project_slug, source_identity: t.source_identity ?? row.lastRejection.reviewer_identity,
            feedback: row.lastRejection.feedback, summary: t.latest_summary })
          delete row.lastRejection
        }
        t.review_feedback = e.payload.feedback
        t.last_reviewed_at = e.ts
        if (e.payload.adopt_candidate_ids.length) this.pendingAdoptions.set(e.payload.attempt_id, { ...e.payload, actor: e.actor === 'cli' ? 'cli' : 'panel' })
        t.status = e.payload.decision === 'accept' ? 'done' : 'needs_input'
        if (a) a.ended = true
        row.token_hash = null
        break
      case 'task.status':
        // 旧账本曾把验收嵌入状态事件，同样走验收投影。
        if (e.payload.review)
          return this.apply({ ...e, type: 'task.review', payload: { id: e.payload.id, ...e.payload.review } })
        row.archivedFromReview = e.payload.status === 'archived' && (t.status === 'in_review' || row.archivedFromReview)
        t.status = e.payload.status
        if (e.payload.reason) t.archive_reason = e.payload.reason
        else delete t.archive_reason
        if (e.payload.close && a) { a.ended = true; row.token_hash = null }
        break
      case 'task.attempt.attached':
        if (!a || a.attempt_id !== e.payload.attempt_id) return
        t.workspace_id = a.workspace_id = e.payload.workspace_id
        t.terminal_id = a.terminal_id = e.payload.terminal_id
        break
      case 'task.attempt.update': {
        const p = e.payload
        if (!a || a.attempt_id !== p.attempt_id) return
        t.status = p.status
        if (p.host_state) a.host_state = p.host_state
        if (p.acked_revision !== undefined) a.acked_revision = p.acked_revision
        if (e.actor === 'mcp') a.reported_revision = p.reported_revision ?? row.guidance?.length ?? 0
        if (p.human_taken_over) a.human_taken_over = true
        if (p.session_id) t.session_id = a.session_id = p.session_id
        if (p.summary !== undefined) t.latest_summary = a.summary = p.summary
        if (p.summary_ref) t.summary_ref = a.summary_ref = p.summary_ref
        if (p.next_step !== undefined) t.next_step = a.next_step = p.next_step
        if (p.outcome !== undefined) t.latest_outcome = a.outcome = p.outcome
        if (p.observed_at !== undefined) a.observed_at = p.observed_at
        if (p.received_at !== undefined) a.received_at = p.received_at
        if (p.observed_at !== undefined) this.heartbeats.delete(a.attempt_id)
        if (p.awaiting_outcome !== undefined) a.awaiting_outcome = p.awaiting_outcome
        if (p.ended) a.ended = true
        if (a.ended || a.awaiting_outcome || e.actor === 'mcp') row.token_hash = null
        break
      }
    }
    t.updated_at = e.ts
  }
  create(input: TaskInput & { project_slug: string; source_item_key?: null }): ReturnType<TaskStore['get']> & { project_slug: string }
  create(input: TaskInput, actor?: 'system' | 'panel' | 'cli', learningTtlDays?: number): ReturnType<TaskStore['get']>
  create(input: TaskInput, actor: 'system' | 'panel' | 'cli' = 'panel', learningTtlDays = 7) {
    const project_slug = input.project_slug === null ? null : this.project(input.project_slug)
    const source_triage_id = input.source_triage_id ?? null
    if (input.source_item_key) {
      const existing = this.idsByItem.get(input.source_item_key)
      if (existing) return this.get(existing)
    } else if (source_triage_id) {
      for (const { task } of this.rows.values()) {
        if (task.source_triage_id !== source_triage_id) continue
        if (task.project_slug !== project_slug) throw new Error('Triage already belongs to another project')
        return this.get(task.id)
      }
    }
    const now = new Date().toISOString()
    const metadata = taskMetadata(input)
    if (metadata.task_kind === 'learning') {
      metadata.creation_origin = actor === 'system' ? 'auto' : 'manual'
      metadata.expires_at ??= new Date(Date.parse(now) + learningTtlDays * 86400_000).toISOString()
      if (!metadata.source_identity || !Number.isFinite(Date.parse(metadata.expires_at))) throw new Error('学习待办缺少账号或有效期限')
    }
    if (metadata.origin_title) metadata.origin_title = redactSecrets(metadata.origin_title)
    if (typeof input.title !== 'string') throw new Error('Missing task title')
    const fields = editable(input)
    const task: StoredTask = { ...metadata, ...fields, id: randomUUID(), project_slug,
      title: fields.title!, description: fields.description ?? '',
      plan_steps: strings(input.plan_steps), source_triage_id, source_refs: strings(input.source_refs),
      context_refs: strings(input.context_refs), referenced_docs: strings(input.referenced_docs), status: 'todo',
      current_attempt_id: null, assigned_agent: null, workspace_id: null, terminal_id: null, session_id: null,
      latest_outcome: null, latest_summary: null, next_step: null, summary_ref: null, created_at: now, updated_at: now }
    this.write({ type: 'task.create', payload: task }, actor)
    return this.get(task.id)
  }
  update(id: string, input: TaskUpdate, actor: 'panel' | 'cli' = 'panel') {
    const { task } = this.row(id)
    if (task.status === 'archived') throw new Error('已归档任务不可编辑')
    const changes = editable(input)
    if (input.project_slug !== undefined && input.project_slug !== task.project_slug) {
      if (task.current_attempt_id) throw new Error('已派发任务不可变更项目')
      changes.project_slug = input.project_slug === null ? null : this.project(input.project_slug)
    }
    if (Object.entries(changes).some(([k, v]) => task[k as keyof TaskUpdate] !== v))
      this.write({ type: 'task.update', payload: { id, changes } }, actor)
    return this.get(id)
  }
  get(id: string) {
    const { task, attempts } = this.row(id)
    const handoffs = attempts.slice(1).map((attempt, index) => ({
      from_attempt_id: attempts[index].attempt_id, to_attempt_id: attempt.attempt_id,
      from_workspace_id: attempts[index].workspace_id, to_workspace_id: attempt.workspace_id,
      created_at: attempt.started_at
    }))
    const receipts = this.delegateReceipts?.(id, task.source_identity)
    const delegate_receipt = task.current_attempt_id && receipts?.get(task.current_attempt_id)
    return structuredClone({ ...task, attempts: attempts.map(a => {
      const receipt = receipts?.get(a.attempt_id)
      return { ...a, ...(receipt && { delegate_receipt: receipt }) }
    }), handoffs, ...(delegate_receipt && { delegate_receipt }) })
  }
  list(opts: { task_kind?: 'work' | 'learning'; status?: TaskStatus; project_slug?: string | null; horizon?: TaskMetadata['horizon']; priority?: TaskMetadata['priority'];
    source_identity?: string | null; sort_by?: 'due_at'; offset?: number; limit?: number } = {}, visibleIdentity?: string | null) {
    const counts = { todo: 0, in_progress: 0, needs_input: 0, in_review: 0, done: 0, archived: 0 }
    const rows = [...this.rows.values()].map(r => r.task).filter(t => (opts.project_slug === undefined || t.project_slug === opts.project_slug) &&
      (!opts.task_kind || t.task_kind === opts.task_kind) && (!opts.horizon || t.horizon === opts.horizon) && (!opts.priority || t.priority === opts.priority) &&
      (opts.source_identity === undefined || t.source_identity === opts.source_identity) &&
      (visibleIdentity === undefined || taskVisibleTo(t, visibleIdentity)))
    for (const t of rows) counts[t.status]++
    const filtered = rows.filter(t => !opts.status || t.status === opts.status).sort((a,b) =>
      (opts.sort_by === 'due_at' ? (a.due_at ? Date.parse(a.due_at) : Infinity) - (b.due_at ? Date.parse(b.due_at) : Infinity) : 0) ||
      b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
    const offset = Math.max(0, opts.offset ?? 0)
    const items = filtered.slice(offset, offset + Math.min(100, Math.max(1, opts.limit ?? 30))).map(t => ({
      task_kind: t.task_kind, ...(t.task_kind === 'learning' && { estimated_minutes: t.estimated_minutes, source_url: t.source_url,
        expires_at: t.expires_at, peer_comments: t.peer_comments, why_relevant: t.description, feed_item_id: t.feed_item_id }),
      id: t.id, project_slug: t.project_slug, status: t.status, title: t.title, updated_at: t.updated_at, assigned_agent: t.assigned_agent,
      horizon: t.horizon, priority: t.priority, due_at: t.due_at, source_kind: t.source_kind, origin_title: t.origin_title
    }))
    return { items, counts, total: filtered.length, has_more: offset + items.length < filtered.length }
  }
  refreshPeerComments(key: string, comments: string[]) {
    const id = this.idsByItem.get(key)
    if (id) this.row(id).task.peer_comments = comments
  }
  hasItemKey(key: string) { return this.idsByItem.has(key) }
  learningCreatedToday(identity: string, now = Date.now()) {
    const day = new Date(now).toDateString()
    let count = 0
    for (const { task } of this.rows.values()) if (task.task_kind === 'learning' && task.creation_origin === 'auto' && task.source_identity === identity &&
      new Date(task.created_at).toDateString() === day) count++
    return count
  }
  expireLearning(now: number) {
    let count = 0
    for (const { task } of this.rows.values()) {
      if (task.task_kind !== 'learning' || task.status !== 'todo' || !task.expires_at || Date.parse(task.expires_at) > now) continue
      this.write({ type: 'task.status', payload: { id: task.id, status: 'archived', close: true, reason: 'ttl_expired' } }, 'system')
      count++
    }
    return count
  }
  expiredRecently(identity: string | null, now: number) {
    let count = 0
    for (const { task } of this.rows.values()) if (task.source_identity === identity && task.status === 'archived' &&
      task.archive_reason === 'ttl_expired' && Date.parse(task.updated_at) >= now - 7 * 86400_000) count++
    return count
  }
  *acceptedRework() {
    for (const row of this.rows.values()) yield* row.lessons ?? []
  }

  resolvedRejection(id: string, attempt: string | null) {
    return this.row(id).lessons?.find(lesson => lesson.attempt_id === attempt)
  }

  foreignSessions(identity: string | null) {
    const ids = new Set<string>()
    for (const { task, attempts } of this.rows.values()) {
      if (taskVisibleTo(task, identity)) continue
      for (const attempt of attempts) if (attempt.session_id) ids.add(attempt.session_id)
    }
    return [...ids]
  }

  addGuidance(id: string, text: string, identity: string | null, actor: 'panel' | 'feishu_remote' = 'panel') {
    const row = this.row(id)
    const attempt = row.attempts.at(-1)
    if (!attempt || attempt.ended || row.task.status === 'archived') throw new Error('当前任务没有在途轮次')
    if (!taskVisibleTo(row.task, identity) || typeof text !== 'string' || !text.trim() || Array.from(text).length > 2000) throw new Error('任务指导来源或长度无效')
    const revision = (row.guidance?.length ?? 0) + 1
    this.write({ type: 'task.guidance', payload: { id, revision, text: redactSecrets(text), actor, created_at: new Date().toISOString() } }, actor === 'panel' ? 'panel' : 'system')
    return revision
  }

  addTaskGuidance = this.addGuidance

  markTakenOver(id: string, attempt_id: string) {
    const { task } = this.row(id)
    if (task.current_attempt_id !== attempt_id) throw new Error('任务轮次已变更')
    this.write({ type: 'task.attempt.update', payload: { id, attempt_id, status: task.status, human_taken_over: true } }, 'panel')
  }

  supervision(identity: string | null | undefined): SupervisionItem[] {
    const items: SupervisionItem[] = []
    for (const {task, attempts, guidance} of this.rows.values()) {
      const a = attempts.at(-1)
      if (!a || identity !== undefined && !taskVisibleTo(task, identity)) continue
      const revision = guidance?.length ?? 0
      items.push({ kind: 'task', id: task.id, attempt_id: a.attempt_id, triage_id: task.source_triage_id,
        title: task.title, project_slug: task.project_slug, target_label: task.project_slug, agent: a.agent, workspace_id: a.workspace_id,
        terminal_id: a.terminal_id, session_id: a.session_id, started_at: a.started_at, observed_at: a.observed_at ? new Date(a.observed_at).toISOString() : a.started_at,
        phase: a.ended ? 'ended' : task.status === 'needs_input' ? 'waiting_human' : a.terminal_id ? 'working' : 'starting',
        host_state: a.host_state ?? null, host_outcome: a.outcome, current_revision: revision, acked_revision: a.acked_revision ?? 0,
        reported_revision: a.reported_revision ?? 0, pending_guidance: revision - (a.acked_revision ?? 0),
        has_report: a.reported_revision !== undefined, human_taken_over: !!a.human_taken_over })
    }
    return items
  }

  readGuidance(id: string, token: string, identity: string | null, after = 0) {
    this.readReportReceipt(id, token, identity)
    const all = this.row(id).guidance ?? []
    if (!Number.isSafeInteger(after) || after < 0 || after > all.length) throw new Error('指导游标越界')
    const entries = all.slice(after, after + 16)
    const {task, attempts} = this.row(id)
    const a = attempts.at(-1)!
    if (entries.length && after <= (a.acked_revision ?? 0) && after + entries.length > (a.acked_revision ?? 0))
      this.write({ type: 'task.attempt.update', payload: { id, attempt_id: a.attempt_id, status: task.status, acked_revision: after + entries.length } }, 'system')
    return { entries: structuredClone(entries), current_revision: all.length, next_revision: after + entries.length, has_more: after + entries.length < all.length }
  }

  readReportReceipt(id: string, token: string, identity: string | null) {
    const { task, receipt_token_hash } = this.row(id)
    if (!receipt_token_hash || !taskVisibleTo(task, identity) ||
        !timingSafeEqual(Buffer.from(receipt_token_hash, 'hex'), createHash('sha256').update(token).digest()))
      throw new Error('Invalid or expired report token')
    return { id, status: task.status, attempt_id: task.current_attempt_id,
      delegate_receipt: this.get(id).delegate_receipt ?? null }
  }

  staleTerminals(identity: string | null, now: number) {
    return [...this.rows.values()].flatMap(({ task }) =>
      (task.status === 'in_review' || task.status === 'done') && task.terminal_id && taskVisibleTo(task, identity) &&
        Date.parse(task.updated_at) < now - 1800_000 ? [{ id: task.id, title: task.title, terminal_id: task.terminal_id }] : [])
  }

  *openWork(identity: string | null) {
    for (const { task } of this.rows.values())
      if (task.task_kind !== 'learning' && taskVisibleTo(task, identity) && task.status !== 'done' && task.status !== 'archived') yield task
  }
  *digestTasks(identity: string | null) {
    for (const task of this.openWork(identity)) {
      const { id, title, project_slug, status, assigned_agent, current_attempt_id, horizon, priority, due_at } = task
      yield { id, title, project_slug, status, assigned_agent, current_attempt_id, horizon, priority, due_at,
        latest_summary: task.latest_summary?.slice(0, 480) ?? null }
    }
  }
  start(id: string, agent: AutomationAgentKind, predecessor: string | null = null, actor: 'cli' | 'panel' = 'panel', project?: string) {
    const { task } = this.row(id)
    if (task.task_kind === 'learning') throw new Error('学习待办不能派发 Agent')
    if (project && project !== task.project_slug && task.current_attempt_id) throw new Error('已派发任务不可变更项目')
    if (!(project ?? task.project_slug)) throw new Error('请先选择任务项目')
    if (task.status === 'in_review') throw new Error('请先验收或打回任务')
    if (!['codex','antigravity','claude'].includes(agent) || task.status === 'archived' || task.current_attempt_id !== predecessor)
      throw new Error('Invalid agent, archived task or stale attempt')
    const report_token = 't-' + randomBytes(32).toString('hex')
    const attempt: TaskAttempt = { attempt_id: randomUUID(), predecessor_id: predecessor, agent, started_at: new Date().toISOString(),
      workspace_id: null, terminal_id: null, session_id: null, observed_at: 0, received_at: 0, summary: null, summary_ref: null, outcome: null, next_step: null, ended: false }
    this.write({ type: 'task.attempt.start', payload: { id, attempt, ...(project && { project_slug: this.project(project) }), token_hash: createHash('sha256').update(report_token).digest('hex') } }, actor)
    return { attempt_id: attempt.attempt_id, report_token }
  }
  attach(id: string, attempt_id: string, workspace_id: string, terminal_id: string | null) {
    const { task } = this.row(id)
    if (task.current_attempt_id === attempt_id && (task.workspace_id !== workspace_id || task.terminal_id !== terminal_id))
      this.write({ type: 'task.attempt.attached', payload: { id, attempt_id, workspace_id, terminal_id } }, 'system')
  }
  launchFailed(id: string, attempt_id: string, summary = '派发未确认，请核查宿主') {
    const { task, attempts } = this.row(id)
    if (task.current_attempt_id === attempt_id && !attempts.at(-1)?.ended)
      this.write({ type: 'task.attempt.update', payload: { id, attempt_id, status: 'needs_input', ended: true, summary } }, 'system')
  }
  recoverReviewAdoptions(identity: string | null, resolve: (id: string, actor: 'cli' | 'panel') => boolean) {
    for (const [attempt, review] of this.pendingAdoptions) {
      if (review.reviewer_identity !== identity) continue
      review.adopt_candidate_ids = review.adopt_candidate_ids.filter(id => !resolve(id, review.actor))
      if (!review.adopt_candidate_ids.length) this.pendingAdoptions.delete(attempt)
    }
  }
  review(input: TaskReviewInput, adopt: (ids: string[]) => void, identity: string | null = null, actor: 'cli' | 'panel' = 'panel') {
    const { task, review } = this.row(input.task_id)
    if (!input.expected_attempt_id || task.current_attempt_id !== input.expected_attempt_id)
      throw new Error('验收轮次已变更，请刷新任务')
    if (input.decision !== 'accept' && input.decision !== 'reject') throw new Error('无效验收决定')
    const feedback = input.feedback === undefined ? null : field(input.feedback, 8192)
    const ids = [...new Set(input.adopt_candidate_ids)]
    if (input.decision === 'reject' && (!feedback?.trim() || ids.length)) throw new Error('打回时请填写验收意见且勿选择候选')
    if (task.status !== 'in_review') {
      // 同一验收回执仅允许重放已经明确勾选的候选，中断后可以继续完成拍板。
      if (task.status === 'done' && review?.attempt_id === input.expected_attempt_id && review.decision === 'accept' &&
          input.decision === 'accept' && review.reviewer_identity === identity && review.feedback === feedback && ids.length === review.adopt_candidate_ids.length &&
          ids.every(id => review.adopt_candidate_ids.includes(id))) {
        adopt(ids)
        this.pendingAdoptions.delete(review.attempt_id)
        return this.get(task.id)
      }
      throw new Error('任务当前不待验收')
    }
    const record: TaskReviewRecord = { reviewer_identity: identity, attempt_id: input.expected_attempt_id, decision: input.decision,
      feedback, workspace_id: task.workspace_id, adopt_candidate_ids: ids }
    this.write({ type: 'task.review', payload: { id: task.id, ...record } }, actor)
    if (input.decision === 'accept') {
      adopt(ids)
      this.pendingAdoptions.delete(record.attempt_id)
    }
    return this.get(task.id)
  }
  setStatus(id: string, status: TaskStatus) {
    const { task, archivedFromReview } = this.row(id)
    if (task.task_kind === 'learning' && !['todo','done','archived'].includes(status)) throw new Error('学习待办仅支持待阅读、已读或归档')
    if (!taskStatuses.includes(status)) throw new Error('Invalid task status')
    if (status !== task.status && status !== 'archived' && (task.status === 'in_review' || archivedFromReview))
      throw new Error('待验收任务只能验收、打回或归档')
    if (task.status !== status && (status === 'in_review' || status === 'done' && task.current_attempt_id))
      throw new Error('已派发任务必须经由任务验收')
    if (task.status !== status) this.write({ type: 'task.status', payload: { id, status, close: ['todo','done','archived'].includes(status) } }, 'panel')
    return this.get(id)
  }
  report(id: string, token: string, status?: 'needs_input' | 'done', summary?: string, next_step?: string) {
    const { task, token_hash, attempts } = this.row(id)
    if (!token_hash || attempts.at(-1)?.ended || task.status === 'archived' || typeof token !== 'string' ||
        !timingSafeEqual(Buffer.from(token_hash, 'hex'), createHash('sha256').update(token).digest()))
      throw new Error('Invalid or expired report token')
    if ((status !== undefined && status !== 'done' && status !== 'needs_input') || !(status || summary || next_step)) throw new Error('Invalid task report')
    const heartbeat = this.heartbeats.get(task.current_attempt_id!)
    this.write({ type: 'task.attempt.update', payload: { id, attempt_id: task.current_attempt_id!,
      ...(heartbeat && { observed_at: heartbeat.at, received_at: heartbeat.received }), status: status === 'done' ? 'in_review' : status ?? task.status,
      reported_revision: this.row(id).guidance?.length ?? 0, ended: status === 'done', summary: summary === undefined ? undefined : field(summary, 8192),
      next_step: next_step === undefined ? undefined : field(next_step, 2048) } }, 'mcp')
    return { id, status: task.status, attempt_id: task.current_attempt_id }
  }
  recoverUnattachedAttempts() {
    for (const { task, attempts } of this.rows.values()) {
      const attempt = attempts.at(-1)
      if (attempt && !attempt.ended && !attempt.terminal_id) this.launchFailed(task.id, attempt.attempt_id)
    }
  }
  activeWorkspaces() {
    return new Set([...this.rows.values()].filter(r => !r.attempts.at(-1)?.ended && r.task.workspace_id &&
      ['in_progress','needs_input'].includes(r.task.status)).map(r => r.task.workspace_id!))
  }
  observe(event: TaskObservation, finalSummary: (task: StoredTask, session: string) => { summary: string; summary_ref: string } | null) {
    const at = event.mainAgent?.stateStartedAt ?? event.receivedAt
    for (const { task, attempts } of this.rows.values()) {
      const a = attempts.at(-1)
      if (!a || a.ended || task.status === 'archived') continue
      if (a.awaiting_outcome && (event.snapshot || event.state !== 'done' || !event.mainAgent?.outcome)) continue
      const heartbeat = this.heartbeats.get(a.attempt_id)
      const last = heartbeat?.at ?? a.observed_at
      if (((event.workspaceListId || event.workspaceId) && a.workspace_id !== event.workspaceListId && a.workspace_id !== event.workspaceId) ||
          (event.terminalId && a.terminal_id && event.terminalId !== a.terminal_id) ||
          (event.sessionId && a.session_id && event.sessionId !== a.session_id) ||
          (event.sessionId && !a.session_id && attempts.some(old => old !== a && old.session_id === event.sessionId)) ||
          !(event.terminalId && event.terminalId === a.terminal_id || event.sessionId && event.sessionId === a.session_id) ||
          at < Math.max(last, Date.parse(a.started_at)) ||
          (at === last && event.receivedAt < (heartbeat?.received ?? a.received_at))) continue
      const provisional = event.snapshot === true && event.state === 'done' && !event.mainAgent?.outcome
      const ended = event.state === 'done'
      const status = event.state === 'working' ? 'in_progress' : ended && event.mainAgent?.outcome === 'success' ? 'in_review' : 'needs_input'
      const notify = (status === 'needs_input' || status === 'in_review') && task.status !== status
      if (!ended && (!event.snapshot || a.observed_at === at) && a.host_state === event.state && task.status === status && (!event.sessionId || a.session_id === event.sessionId)) {
        this.heartbeats.set(a.attempt_id, { at, received: event.receivedAt })
        return
      }
      const session = event.sessionId ?? a.session_id
      const summary = ended && session ? finalSummary(task, session) : null
      const pendingSummary = a.awaiting_outcome && a.summary ? a.summary :
        a.summary ? '摘要待补\n上次报告：' + a.summary : '摘要待补'
      this.write({ type: 'task.attempt.update', payload: { id: task.id, attempt_id: a.attempt_id, status, host_state: event.state, ended: ended && !provisional, awaiting_outcome: provisional,
        observed_at: at, received_at: event.receivedAt, session_id: event.sessionId ?? undefined, ...(ended && { outcome: event.mainAgent?.outcome ?? null,
          summary: summary?.summary ?? pendingSummary, summary_ref: summary?.summary_ref }) } }, 'system')
      return notify ? task.id : undefined
    }
  }
}
