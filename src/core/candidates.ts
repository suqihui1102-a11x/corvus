import type { MemoryCandidate, MemoryCreatePayload } from '../types.ts'
import { clipUtf8 } from './entities.ts'
import { foldText } from './ngram.ts'

export type CandidateFilter = { status?: MemoryCandidate['status']; project_slug?: string | null; offset?: number; limit?: number }
// 保留原账本，列表和处置回执只携带有界预览。项目和记忆 ID 由 Store 生成或校验。
type ActiveTarget = (id: string, project: string | null, identity: string | null) => boolean
export function candidatePreview(row: MemoryCandidate, activeTarget?: ActiveTarget) {
  const text = clipUtf8(row.text, 16 * 1024)
  const excerpt = (value: string | null) => value === null ? null : clipUtf8(value, 2048)
  const valid = (id: string) => Buffer.byteLength(id) <= 256 && (!activeTarget || activeTarget(id, row.project_slug, row.source_identity))
  return { ...row, text, ...(text !== row.text && { text_truncated: true }), quote: excerpt(row.quote),
    reason: excerpt(row.reason), reuse_when: excerpt(row.reuse_when), origin_title: excerpt(row.origin_title),
    source_ref: excerpt(row.source_ref), source_identity: excerpt(row.source_identity),
    similar_existing_ids: row.similar_existing_ids.filter(valid).slice(0, 50),
    suggested_supersedes_id: row.suggested_supersedes_id && valid(row.suggested_supersedes_id) ? row.suggested_supersedes_id : null }
}

export class CandidateProjection {
  private readonly rows = new Map<string, MemoryCandidate>()
  clear() { this.rows.clear() }
  propose(candidate: MemoryCandidate) { this.rows.set(candidate.id, candidate) }
  requireProposed(id: string) {
    const row = this.rows.get(id)
    if (!row || row.status !== 'proposed') throw new Error('候选不存在或已处置')
    return row
  }
  resolve(id: string, time: string, memory: MemoryCreatePayload | null) {
    const row = this.requireProposed(id)
    // 旧采纳事件可从同一候选的提案恢复来源账号；本地候选仍是共享记忆。
    if (memory && memory.source_identity === undefined)
      memory = { ...memory, source_identity: row.source_identity ?? null }
    Object.assign(row, { status: memory ? 'accepted' : 'dismissed', resolved_at: time, accepted_memory_id: memory?.id ?? null,
      ...(memory && { project_slug: memory.project, text: memory.text, kind: memory.kind, reason: memory.reason }) })
    return memory
  }
  bySource(ref: string) {
    for (const row of this.rows.values()) if (row.source_kind === 'manual' && row.source_item_key === ref) return row.id
  }
  duplicate(project: string | null, identity: string | null, ref: string | null, text: string, key?: string) {
    const folded = foldText(text)
    for (const row of this.rows.values()) {
      if (row.status === 'proposed' && row.source_item_key === key && row.project_slug === project && (row.source_identity ?? '') === (identity ?? '') &&
          (row.source_ref ?? '') === (ref ?? '') && foldText(row.text) === folded) return structuredClone(row)
    }
  }
  private visible(row: MemoryCandidate, identity: string | null) {
    if (row.source_identity) return row.source_identity === identity
    return !row.source_kind.startsWith('feishu_')
  }
  get(id: string, identity: string | null) {
    const row = this.rows.get(id)
    if (!row || !this.visible(row, identity)) throw new Error('当前账号无此候选')
    return structuredClone(row)
  }
  list(filter: CandidateFilter, identity: string | null, activeTarget?: ActiveTarget) {
    const visible = [...this.rows.values()].filter(row => this.visible(row, identity) &&
      (filter.project_slug === undefined || row.project_slug === filter.project_slug))
    const pending_count = visible.filter(row => row.status === 'proposed').length
    const selected = visible.filter(row => !filter.status || row.status === filter.status).reverse()
    const offset = Math.max(0, filter.offset ?? 0)
    const limit = Math.max(1, Math.min(100, filter.limit ?? 20))
    const items: ReturnType<typeof candidatePreview>[] = []
    const page = { items, pending_count, total: selected.length, has_more: false }
    let bytes = Buffer.byteLength(JSON.stringify(page))
    for (const row of selected.slice(offset, offset + limit)) {
      const item = candidatePreview(row, activeTarget)
      const size = Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0)
      if (bytes + size > 256 * 1024) break
      items.push(item)
      bytes += size
    }
    page.has_more = offset + items.length < selected.length
    return page
  }
}
