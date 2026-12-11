import { evaluateMemoryAdmission } from '../core/admission.ts'
import { isFeishuRef, parseRef } from '../types.ts'
import { foldText } from '../core/ngram.ts'
import { createHash } from 'node:crypto'
import type { CorvusStore } from '../core/store.ts'
import type {
  DreamingAddOp, DreamingArchiveOp, DreamingBlockedOp, DreamingCircuitBreakerStats,
  DreamingPlan, DreamingSupersedeOp, MemoryItem, MemoryKind
} from '../types.ts'

export interface DreamingEvaluation {
  sourceIdentity: string | null
  project_slug: string
  externalOps: (DreamingAddOp & { supersedes_id?: string })[]
  addIndices: number[]
  validAdds: DreamingAddOp[]
  validSupersedes: DreamingSupersedeOp[]
  validArchives: DreamingArchiveOp[]
  validSummaryUpdate: string | null
  summaryProposal?: { previous: string; proposed: string }
  blocked_ops: DreamingBlockedOp[]
  circuit_breaker: DreamingCircuitBreakerStats
}

export interface ApplyDreamingResult {
  added_count: number
  superseded_count: number
  archived_count: number
  blocked_count: number
  quote_verified_count: number
}

const kinds = new Set<MemoryKind>(['decision', 'pitfall', 'outcome', 'fact', 'preference'])

function memoryFields(op: DreamingAddOp): DreamingAddOp | null {
  if (!op || !kinds.has(op.kind) || typeof op.text !== 'string' ||
      ![op.reason, op.source_ref, op.quote, op.reuse_when].every(v => v === undefined || typeof v === 'string') ||
      (op.durability !== undefined && !['long_term', 'ephemeral', 'milestone'].includes(op.durability)) ||
      (op.tags !== undefined && !(Array.isArray(op.tags) && op.tags.every(t => typeof t === 'string')))) return null
  const { kind, text, reason, source_ref, quote, tags } = op
  return { kind, text, ...(op.durability && { durability: op.durability }), ...(op.reuse_when !== undefined && { reuse_when: op.reuse_when }), ...(reason !== undefined && { reason }), ...(source_ref !== undefined && { source_ref }),
    ...(quote !== undefined && { quote }), ...(tags && { tags: [...tags] }) }
}

function targetProblem(item?: MemoryItem) {
  if (!item || item.status !== 'active') return 'invalid_or_inactive_target'
  if (item.pinned || item.authority === 'user_decided') return 'protected_user_or_pinned'
  return null
}

function screenPlan(plan: DreamingPlan, problem: (id: string) => string | null, active: MemoryItem[] = [], applied?: Set<string>, consumed?: string[]) {
  const { adds, supersedes, archives, summary_update } = plan
  if (![adds, supersedes, archives].every(Array.isArray)) throw new Error('Invalid Dreaming operation lists')
  const cited = [...adds, ...supersedes].flatMap(op => op?.source_ref ? [op.source_ref] : [])
  const externalBatch = consumed?.some(isFeishuRef) || cited.some(isFeishuRef)
    ? new Set(consumed?.length ? consumed : cited) : undefined
  const seen = new Set<string>()
  const blocked_ops: DreamingBlockedOp[] = []
  const validAdds: DreamingAddOp[] = []
  const validSupersedes: DreamingSupersedeOp[] = []
  const validArchives: DreamingArchiveOp[] = []

  function acceptTarget(id: string, op_type: 'supersede' | 'archive') {
    const reason = typeof id !== 'string' ? 'invalid_or_inactive_target' : seen.has(id) ? 'duplicate_target' : problem(id)
    if (typeof id === 'string') seen.add(id)
    if (reason) blocked_ops.push({ op_type, target_id: typeof id === 'string' ? id : undefined, reason })
    return !reason
  }

  const externalOps: DreamingEvaluation['externalOps'] = []
  const addIndices: number[] = []
  const newTexts = new Set<string>()
  function screenMemory(op: DreamingAddOp, target_id?: string) {
    const fields = memoryFields(op)
    let reason = 'invalid_memory_fields'
    if (fields) {
      const verdict = evaluateMemoryAdmission({ ...fields, project_slug: plan.project_slug, supersedes_id: target_id }, active)
      const text = foldText(fields.text)
      const rejected = verdict.reason ?? (!target_id && newTexts.has(text) ? 'exact_duplicate' : null)
      if (!rejected) {
        // 混有飞书原文的批次不能靠省略或改写来源，把外部结论写入长期记忆。
        if (externalBatch) {
          if (!fields.source_ref && externalBatch.size === 1) fields.source_ref = [...externalBatch][0]
          if (!fields.source_ref || !externalBatch.has(fields.source_ref) || !isFeishuRef(fields.source_ref)) {
            blocked_ops.push({ op_type: target_id ? 'supersede' : 'add', target_id, reason: 'external_source_required' })
            return null
          }
        }
        if (fields.source_ref && isFeishuRef(fields.source_ref)) {
          if (!parseRef(fields.source_ref)) {
            blocked_ops.push({ op_type: target_id ? 'supersede' : 'add', target_id, reason: 'invalid_source_ref' })
            return null
          }
          externalOps.push({ ...fields, supersedes_id: target_id })
          return null
        }
        newTexts.add(text)
        return fields
      }
      reason = 'admission_rejected:' + rejected
    }
    blocked_ops.push({ op_type: target_id ? 'supersede' : 'add', target_id, reason })
    return null
  }
  for (const [index, op] of adds.entries()) {
    if (applied?.has('add:' + index)) continue
    const fields = screenMemory(op)
    if (fields) { validAdds.push(fields); addIndices.push(index) }
  }
  for (const op of supersedes) {
    if (!acceptTarget(op?.target_id, 'supersede')) continue
    const fields = screenMemory(op, op.target_id)
    if (fields) validSupersedes.push({ ...fields, target_id: op.target_id })
  }
  for (const op of archives) {
    if (!acceptTarget(op?.target_id, 'archive')) continue
    if (externalBatch) blocked_ops.push({ op_type: 'archive', target_id: op.target_id, reason: 'external_source_requires_review' })
    else if (op.reason !== undefined && typeof op.reason !== 'string') blocked_ops.push({ op_type: 'archive', target_id: op.target_id, reason: 'invalid_memory_fields' })
    else validArchives.push({ target_id: op.target_id, ...(op.reason !== undefined && { reason: op.reason }) })
  }

  let validSummaryUpdate: string | null = null
  if (summary_update != null) {
    if (typeof summary_update !== 'string') blocked_ops.push({ op_type: 'summary_update', reason: 'invalid_summary' })
    else if (summary_update.trim()) {
      if (externalBatch) blocked_ops.push({ op_type: 'summary_update', reason: 'external_source_requires_review' })
      else if (Buffer.byteLength(summary_update) > 1536) blocked_ops.push({ op_type: 'summary_update', reason: 'summary_exceeds_1536_bytes' })
      else validSummaryUpdate = summary_update
    }
  }

  return { externalOps, addIndices, validAdds, validSupersedes, validArchives, validSummaryUpdate, blocked_ops }
}

export function candidatePlan(project_slug: string, fields: ReturnType<typeof screenPlan>): DreamingPlan {
  return { project_slug, adds: fields.validAdds, supersedes: fields.validSupersedes,
    archives: fields.validArchives, summary_update: fields.validSummaryUpdate }
}

// 旧草稿包含未经筛选的原计划。按当时记录的拦截原因恢复候选集，已解封的目标也不能重新加入。
export function recoverDraftPlan(plan: DreamingPlan, blocked: DreamingBlockedOp[]) {
  const excluded = new Map(blocked.filter(b => b.target_id &&
    ['invalid_or_inactive_target', 'protected_user_or_pinned'].includes(b.reason)).map(b => [b.target_id!, b.reason]))
  const fields = screenPlan(plan, id => excluded.get(id) ?? null)
  if (blocked.some(b => b.reason === 'existing_summary_preserved')) fields.validSummaryUpdate = null
  return candidatePlan(plan.project_slug, fields)
}

export function evaluateDreamingPlan(store: CorvusStore, plan: DreamingPlan, inputSummary?: string, applied?: Set<string>, consumed?: string[], sourceIdentity: string | null = null): DreamingEvaluation {
  const { project_slug } = plan
  // getProjectSummary 同时校验 slug 并读取磁盘上的人工摘要。
  const currentSummary = store.getProjectSummary(project_slug)
  const summary = inputSummary ?? currentSummary
  const active = store.listMemories({ project_slug, source_identity: sourceIdentity })
  const targets = new Map(active.filter(m => (m.source_identity ?? null) === sourceIdentity).map(item => [item.id, item]))
  const fields = screenPlan(plan, id => targetProblem(targets.get(id)), active, applied, consumed)
  if (sourceIdentity && fields.validSummaryUpdate) {
    fields.validSummaryUpdate = null
    fields.blocked_ops.push({ op_type: 'summary_update', reason: 'private_input_shared_summary' })
  }
  let summaryProposal: DreamingEvaluation['summaryProposal']
  if ((summary.trim() || currentSummary !== summary) && fields.validSummaryUpdate) {
    if (fields.validSummaryUpdate.trim() !== summary.trim()) summaryProposal = { previous: summary, proposed: fields.validSummaryUpdate }
    fields.validSummaryUpdate = null
  }
  const proposed = fields.validSupersedes.length + fields.validArchives.length
  return { project_slug, sourceIdentity, ...fields, summaryProposal, circuit_breaker: store.eliminationStats(project_slug, proposed) }
}

export function applyDreamingEvaluation(store: CorvusStore, evaluation: DreamingEvaluation,
    progress?: DraftProgress): ApplyDreamingResult {
  return store.runMemoryBatch(() => applyCandidates(store, evaluation, progress))
}

type DraftProgress = { applied: Set<string>; before: (key: string) => void; after: (key: string, verified: boolean) => void }
function applyCandidates(store: CorvusStore, evaluation: DreamingEvaluation, progress?: DraftProgress): ApplyDreamingResult {
  const { project_slug, validAdds, validSupersedes, validArchives, validSummaryUpdate } = evaluation
  const result = { added_count: 0, superseded_count: 0, archived_count: 0, blocked_count: evaluation.blocked_ops.length, quote_verified_count: 0 }
  // 单写者同步执行；快照覆盖从评估到应用期间发生的置顶、人工确认和归档。
  const live = new Map(store.listMemories({ project_slug, source_identity: evaluation.sourceIdentity }).filter(m => (m.source_identity ?? null) === evaluation.sourceIdentity).map(item => [item.id, item]))
  function commit(op: DreamingAddOp, supersedes_id?: string) {
    const { kind, text, reason, source_ref, quote, tags } = op
    const written = store.commitMemoryFromMcp({ project_slug, kind, text, reason, source_ref,
      quote, tags, durability: op.durability, reuse_when: op.reuse_when, supersedes_id }, progress ? 'panel' : 'mcp', evaluation.sourceIdentity)
    if (written.quote_verified) result.quote_verified_count++
    return written.quote_verified
  }
  for (const [index, op] of validAdds.entries()) {
    const key = 'add:' + evaluation.addIndices[index]
    if (progress?.applied.has(key)) continue
    progress?.before(key)
    const verified = commit(op)
    progress?.after(key, verified)
    result.added_count++
  }
  for (const op of validSupersedes) {
    if (targetProblem(live.get(op.target_id))) { result.blocked_count++; continue }
    const key = 'sup:' + op.target_id
    progress?.before(key)
    const verified = commit(op, op.target_id)
    progress?.after(key, verified)
    live.delete(op.target_id)
    result.superseded_count++
  }
  for (const op of validArchives) {
    if (targetProblem(live.get(op.target_id))) { result.blocked_count++; continue }
    const key = 'arc:' + op.target_id
    progress?.before(key)
    store.setMemoryStatus(op.target_id, 'archived', progress ? 'panel' : 'system')
    progress?.after(key, false)
    live.delete(op.target_id)
    result.archived_count++
  }
  if (validSummaryUpdate !== null) {
    const previous = store.getProjectSummary(project_slug, true)
    if (previous.trim()) result.blocked_count++
    else {
      progress?.before('summary')
      store.setProjectSummary(project_slug, validSummaryUpdate, 'system', createHash('sha256').update(previous).digest('hex'))
      progress?.after('summary', false)
    }
  }
  return result
}
