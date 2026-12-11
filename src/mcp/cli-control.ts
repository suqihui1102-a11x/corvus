import type { PluginRequests } from 'orca'
import { createHash } from 'node:crypto'
import { clipUtf8 } from '../core/entities.ts'
import { privateGuidance } from '../shared/redact.ts'
import { escapeHistoryBody, type CorvusStore } from '../core/store.ts'
import type { DigestEngine } from '../digest/engine.ts'
import { candidatePreview } from '../core/candidates.ts'
import { cliActions, CliChallenges, type CliAction } from './cli.ts'
import { taskStatuses, type AutomationAgentKind, type TaskReviewInput, type TaskStatus } from '../types.ts'
import type { CandidateFilter } from '../core/candidates.ts'

interface Control {
  supervision(identity: string | null, includeEnded?: boolean): import('../types.ts').SupervisionItem[]
  frontierDetail(id: string, identity: string | null): PluginRequests['corvus.frontier.get']['output']
  rollover(input: { project_slug?: string; used_tokens?: number; context_window?: number }): Promise<unknown>
  guardrails(identity: string | null, offset?: number, limit?: number): { mode: import('../types.ts').DelegateMode; countdown_sec: number;
    proposals: import('../guardrails/delegate.ts').DelegateProposal[] }
  resolveDelegate(id: string, identity: string, action: 'apply' | 'cancel', answer?: string): import('../guardrails/delegate.ts').DelegateProposal | undefined
  store: CorvusStore
  challenges: CliChallenges
  identity(): Promise<string | null>
  digest: DigestEngine
  review(input: TaskReviewInput, identity: string): Promise<unknown>
  dispatch(id: string, agent: AutomationAgentKind, project: string | undefined, attempt: string | null): Promise<unknown>
  promote(id: string, identity: string): unknown
  changed(project?: string | null): void
}
export async function cliRequest(api: Control, route: string, method: string, args: Record<string, unknown>) {
  const str = (key: string, required = false): string | undefined => {
    const v = args[key]
    if (v === undefined && !required) return
    if (typeof v !== 'string' || !v || v.length > 16384) throw new Error('无效字段 ' + key)
    return v
  }
  const choice = <T extends string>(key: string, allowed: readonly T[]) => {
    const v = str(key)
    if (v !== undefined && !allowed.includes(v as T)) throw new Error('无效字段 ' + key)
    return v as T | undefined
  }
  if (method === 'GET' && route === '/cli/digest') return (await api.digest.refresh()).snapshot
  const identity = await api.identity()
  const store = api.store
  if (method === 'GET') {
    const limit = Number(args.limit ?? 20)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit 必须为 1..100')
    const offset = Number(args.offset ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset 必须为非负整数')
    const project_slug = str('project_slug')
    if (route === '/cli/runs') return { items: api.supervision(identity) }
    if (route === '/cli/run') {
      const id = str('id', true)
      const item = api.supervision(identity, true).find(t => t.id === id)
      if (!item) throw new Error('当前账号无此运行')
      return { item }
    }
    if (route === '/cli/frontier') {
      const detail = api.frontierDetail(str('triage_id', true)!, identity)
      return { ...detail, inputs: detail.inputs.map(input => input.kind === 'owner_guidance' && input.text !== undefined
        ? { ...input, text: privateGuidance(escapeHistoryBody(input.text)) } : input) }
    }
    if (route === '/cli/metrics') {
      const days = choice('days', ['7','30'] as const)
      return { metrics: api.digest.metrics(identity, days === '30' ? 30 : 7) }
    }
    if (route === '/cli/guardrails') return api.guardrails(identity, offset, limit)
    if (route === '/cli/rollover') return api.rollover({ project_slug,
      ...(args.used_tokens !== undefined && { used_tokens: Number(args.used_tokens) }),
      ...(args.context_window !== undefined && { context_window: Number(args.context_window) }) })
    if (route === '/cli/tasks') {
      const page = store.tasks.list({ project_slug, task_kind: choice('task_kind', ['work','learning'] as const),
        status: choice<TaskStatus>('status', taskStatuses), offset, limit }, identity)
      let bytes = 0
      page.items = page.items.map(item => ({ ...item,
        origin_title: item.origin_title && clipUtf8(item.origin_title, 2048),
        ...(item.task_kind === 'learning' && {
          why_relevant: clipUtf8(item.why_relevant ?? '', 4096),
          source_url: item.source_url && clipUtf8(item.source_url, 8192),
          peer_comments: item.peer_comments?.slice(0,6).map(comment => clipUtf8(comment, 1024))
        }) })).filter(i => (bytes += Buffer.byteLength(JSON.stringify(i)) + 1) <= 250 * 1024)
      const next = offset + page.items.length
      return { ...page, has_more: next < page.total, next_offset: next < page.total ? next : null }
    }
    if (route === '/cli/candidates') {
      const page = store.listCandidates({ project_slug, offset, limit,
        status: choice<NonNullable<CandidateFilter['status']>>('status', ['proposed','accepted','dismissed']) }, identity)
      return { ...page, next_offset: page.has_more ? offset + page.items.length : null }
    }
    if (route === '/cli/feed') {
      let bytes = 0
      return { items: store.listFeed(identity, choice('grade',['P0','P1','P2']), limit)
        .filter(i => (bytes += Buffer.byteLength(JSON.stringify(i)) + 1) <= 250 * 1024) }
    }
    throw new Error('未知只读接口')
  }
  if (method !== 'POST' || !identity) throw new Error('无法确认当前飞书身份')
  const challenge = route === '/cli/challenge'
  const action = challenge ? choice<CliAction>('action', Object.values(cliActions)) :
    Object.hasOwn(cliActions, route) ? cliActions[route as keyof typeof cliActions] : undefined
  if (!action) throw new Error('未知写操作')
  const id = str(challenge ? 'target_id' : action === 'task.review' ? 'task_id' : 'id', true)!
  const project = str('project_slug')
  const agent = choice('agent', ['codex','claude','antigravity'] as const) ?? 'codex'
  const decision = choice('decision', ['accept','reject'] as const) ?? 'accept'
  const text = str('text')
  const feedback = str('feedback')
  const ids = args.adopt_candidate_ids ?? []
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string' || id.length > 256))
    throw new Error('无效候选列表')
  const bound = challenge ? null : api.challenges.consume(action, id, identity, args.confirm_code)
  let attempt: string | null = null
  let originalContent: unknown
  let summary: string
  if (action === 'task.review' || action === 'task.dispatch') {
    const task = store.tasks.get(id)
    if (task.source_identity !== identity || task.task_kind === 'learning') throw new Error('当前账号无此工作任务')
    originalContent = task
    const original = { title: task.title, description: task.description, project: task.project_slug, assigned_agent: task.assigned_agent }
    attempt = task.current_attempt_id
    if (action === 'task.review') {
      if (task.status !== 'in_review' || !attempt) throw new Error('此任务没有待验收轮次')
      if (decision === 'reject' && (!feedback?.trim() || ids.length)) throw new Error('打回时请填写意见并清空候选')
      const adopted = ids.map(id => {
        const row = store.reviewCandidate(id, identity)
        if (!row || row.status === 'dismissed' || !task.project_slug || row.project_slug !== task.project_slug)
          throw new Error('候选不属于当前账号或项目')
        return { id, text: row.text, kind: row.kind, project_slug: row.project_slug, status: row.status }
      })
      originalContent = { task, adopted }
      summary = (decision === 'accept' ? '验收通过' : '打回任务，可在原工作区启动返工') +
        ' · ' + JSON.stringify({ original, attempt, feedback, adopted })
    } else {
      if (task.status === 'in_review' || task.status === 'archived') throw new Error('此任务不能派发')
      summary = '派发任务 · ' + JSON.stringify({ original, project: project ?? task.project_slug, agent, attempt })
    }
  } else if (action === 'delegate.cancel' || action === 'delegate.apply') {
    const proposal = api.guardrails(identity).proposals.find(p => p.id === id && p.status === 'pending')
    if (!proposal) throw new Error('当前账号无此待处理代答')
    originalContent = proposal
    attempt = proposal.attempt_id
    summary = (action === 'delegate.cancel' ? '抢答取消' : '采用代答') + ' · ' + proposal.question + '\n' + (text ?? proposal.answer)
  } else if (action === 'feed.promote') {
    const item = store.feedItem(id, identity)
    if (!item || item.grade !== 'P1') throw new Error('当前账号无此 P1 快报')
    summary = '提升为学习待办 · ' + item.title + ' · ' + item.url
  } else {
    const row = store.reviewCandidate(id, identity)
    if (!row || row.status !== 'proposed' || row.source_identity !== identity) throw new Error('当前账号无此待处理候选')
    originalContent = { text: row.text, kind: row.kind, project_slug: row.project_slug, status: row.status }
    summary = action === 'candidate.accept' ? '采纳候选 · ' + JSON.stringify({ kind: row.kind, project: project ?? row.project_slug, text: text ?? row.text }) :
      '丢弃候选 · ' + row.text
  }
  summary = '账号 ' + identity + ' · ' + id + '\n' + summary
  if (Buffer.byteLength(JSON.stringify(summary)) > 128 * 1024) throw new Error('操作摘要过大，请分别确认')
  const fingerprint = createHash('sha256').update(JSON.stringify(originalContent ?? null)).digest('hex')
  if (challenge) return api.challenges.issue(action, id, identity, attempt, summary, fingerprint)
  if (!bound || bound.fingerprint !== fingerprint || bound.attempt !== attempt || bound.summary !== summary) throw new Error('操作或参数已变更，请按本次参数重新申请确认码')
  if (action === 'task.review') {
    if (!args.decision || str('expected_attempt_id', true) !== attempt || !attempt) throw new Error('验收决定或轮次无效')
    await api.review({ task_id: id, expected_attempt_id: attempt, decision, feedback, adopt_candidate_ids: ids }, identity)
  } else if (action === 'delegate.cancel' || action === 'delegate.apply') {
    const resolved = api.resolveDelegate(id, identity, action === 'delegate.apply' ? 'apply' : 'cancel', text)
    if (!resolved || resolved.status === 'pending') throw new Error('建议尚未处理')
    api.changed()
    return { id, action, status: resolved.status }
  } else if (action === 'task.dispatch') {
    return api.dispatch(id, agent, project, attempt)
  } else if (action === 'feed.promote') api.promote(id, identity)
  else if (action === 'candidate.accept') {
    const row = store.acceptCandidate({ id, project_slug: project, text }, identity, 'cli')
    api.changed(row.project_slug)
    return candidatePreview(row)
  } else store.dismissCandidate(id, identity, 'cli')
  api.changed()
  return { id, action, ok: true }
}
