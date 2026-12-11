import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { CorvusStore } from '../core/store.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { makePreview } from '../shared/raw-line.ts'
import { redactFrontierTokens, redactSecrets } from '../shared/redact.ts'
import type { FeishuMode, PendingOutboundItem } from '../types.ts'

export type OutboundProposal = Pick<PendingOutboundItem, 'kind' | 'target_type' | 'target_id' | 'content' | 'source_actor'> &
  Partial<Pick<PendingOutboundItem, 'origin_run_id' | 'origin_triage_id' | 'source' | 'target_label' | 'reply_to_message_id' | 'reason' | 'project_slug' | 'expected_mode' | 'expected_identity'>>
export type SendRequest = Pick<PendingOutboundItem, 'kind' | 'target_type' | 'target_id' | 'content' | 'idempotency_key'> &
  Partial<Pick<PendingOutboundItem, 'reply_to_message_id'>>

export function replyTarget(req: Pick<SendRequest, 'kind' | 'target_type' | 'target_id' | 'reply_to_message_id'>) {
  const explicit = req.reply_to_message_id?.trim() ? req.reply_to_message_id : null
  if (req.kind === 'send_message') {
    if (explicit || req.target_type === 'message_id') throw new Error('发送新消息不能指定回复目标')
    return null
  }
  if (req.target_type === 'message_id' && explicit && req.target_id !== explicit) throw new Error('回复目标消息不一致')
  const target = explicit ?? (req.target_type === 'message_id' ? req.target_id : null)
  if (!target?.trim()) throw new Error('消息回复必须指定目标消息')
  return target
}

export function draftVisibleTo(item: PendingOutboundItem, identity: string | null) {
  if (item.expected_identity) return item.expected_identity === identity
  return !item.origin_run_id && item.source !== 'slash_c'
}

export type FeishuSender = { mode: FeishuMode; identity: string | null }

type GateOptions = { dataDir: string; store: Pick<CorvusStore, 'appendOutboundAudit'>; onChanged?: () => void; recordSelfSentId?: (id: string) => void }

export interface ApprovalAudit {
  approval_channel: 'panel' | 'feishu_remote'
  owner_identity?: string | null
  expected_version?: number
  request_id?: string | null
}
type Resolution = { audit?: ApprovalAudit; item: PendingOutboundItem; action: Parameters<CorvusStore['appendOutboundAudit']>[0]['action']; ledgerOffset: number }

export class FeishuWriteGate {
  private readonly options: GateOptions
  private readonly path: string
  private readonly receipt: string
  private readonly ledger: string
  private items: PendingOutboundItem[]
  constructor(options: GateOptions) {
    this.options = options
    this.path = join(options.dataDir, 'feishu', 'outbound.json')
    this.receipt = join(options.dataDir, 'feishu', '.outbound-resolution.json')
    this.ledger = join(options.dataDir, 'events.jsonl')
    this.items = readPrivateJson(this.path, [])
    this.recoverResolution()
    for (const item of this.items) {
      if (item.status === 'sent' && item.sent_message_id) options.recordSelfSentId?.(item.sent_message_id)
    }
    for (const item of this.items.filter(i => i.status === 'sending')) {
      // 构造期崩溃恢复不触发 onChanged 回调，避免 Worker 尚未完成实例赋值时同步回读抛出 ReferenceError
      this.resolve({ ...item, status: 'failed',
        error: '上次发送在进程中断时未完成，送达状态未知，请核实飞书端后再决定是否重发，已补记审计' }, 'crashed_unknown', false, item.approval_audit)
    }
  }

  private ordered(items: PendingOutboundItem[], limit: number) {
    const active = items.filter(i => i.status === 'pending' || i.status === 'sending')
    const resolved = items.filter(i => i.status !== 'pending' && i.status !== 'sending')
    resolved.sort((a, b) => (b.resolved_at ?? '').localeCompare(a.resolved_at ?? ''))
    return active.concat(resolved.slice(0, Math.max(0, limit - active.length)))
  }

  private save(items: PendingOutboundItem[]) {
    const kept = this.ordered(items, 200)
    writePrivateJson(this.path, kept)
    this.items = kept
  }

  propose(input: OutboundProposal) {
    if (!['reply_message', 'send_message'].includes(input.kind) || !['chat_id', 'message_id', 'user_id'].includes(input.target_type) ||
        !['mcp', 'panel', 'system'].includes(input.source_actor) || typeof input.target_id !== 'string' || !input.target_id.trim() ||
        typeof input.content !== 'string' || !input.content.trim() || Array.from(input.content).length > 8000) throw new Error('无效的外发提案')
    const reply_to_message_id = replyTarget(input)
    if (input.source === 'slash_c' && (!reply_to_message_id || input.expected_mode !== 'lark-cli' || !input.expected_identity))
      throw new Error('/c 草稿缺少原消息或发件身份')
    const id = 'out_' + randomUUID()
    const item: PendingOutboundItem = { id, ...(input.origin_run_id && { origin_run_id: input.origin_run_id, origin_triage_id: input.origin_triage_id }), ...(input.source && { source: input.source, source_identity: input.expected_identity! }), kind: input.kind, target_type: reply_to_message_id ? 'message_id' : input.target_type,
      target_id: reply_to_message_id ?? input.target_id,
      target_label: reply_to_message_id ? null : input.target_label ?? null, reply_to_message_id, content: redactFrontierTokens(input.content), reason: input.reason ? redactFrontierTokens(input.reason) : null,
      source_actor: input.source_actor, project_slug: input.project_slug ?? null, idempotency_key: ('corvus-' + id.slice(4, 36)).slice(0, 48),
      expected_mode: input.expected_mode ?? null, expected_identity: input.expected_identity ?? null,
      status: 'pending', created_at: new Date().toISOString(), resolved_at: null, sent_message_id: null, error: null }
    this.save([item, ...this.items])
    this.options.onChanged?.()
    return { ...item }
  }

  list(limit = this.items.length) { return this.ordered(this.items, limit).map(i => ({ ...i })) }
  get(id: string) { const item = this.items.find(i => i.id === id); return item ? { ...item } : null }
  getPendingCount(identity?: string | null) {
    return this.items.filter(i => i.status === 'pending' && (identity === undefined || draftVisibleTo(i, identity))).length
  }

  private pending(id: string) {
    this.recoverResolution()
    const item = this.get(id)
    if (item?.status !== 'pending') throw new Error('仅可审批待处理的飞书提案')
    return item
  }

  editContent(id: string, content: string, expectedVersion: number) {
    const item = this.pending(id)
    if ((item.version ?? 0) !== expectedVersion) throw new Error('外发正文版本已变化，请重新核对')
    if (typeof content !== 'string' || !content.trim() || Array.from(content).length > 8000) throw new Error('无效的外发正文')
    const edited = { ...item, content: redactFrontierTokens(content), version: expectedVersion + 1 }
    this.save(this.items.map(row => row.id === id ? edited : row))
    this.options.onChanged?.()
    return { ...edited }
  }

  recoverResolution() {
    const receipt = readPrivateJson<Resolution | null>(this.receipt, null)
    if (!receipt) return
    // 单写者同步追加审计。恢复时只检查写入前偏移处的第一条事件，避免重复记账。
    let audited = false
    if ((statSync(this.ledger, { throwIfNoEntry: false })?.size ?? 0) > receipt.ledgerOffset) {
      const fd = openSync(this.ledger, 'r')
      try {
        const chunks: Buffer[] = []
        const chunk = Buffer.alloc(8192)
        let position = receipt.ledgerOffset
        for (;;) {
          const n = readSync(fd, chunk, 0, chunk.length, position)
          if (n === 0) break
          position += n
          let bytes = chunk.subarray(0, n)
          if (!chunks.length && bytes[0] === 10) bytes = bytes.subarray(1)
          const end = bytes.indexOf(10)
          chunks.push(Buffer.from(end < 0 ? bytes : bytes.subarray(0, end)))
          if (end >= 0) break
        }
        const line = Buffer.concat(chunks).toString()
        try {
          const event = JSON.parse(line)
          audited = event.type === 'outbound.audit' && event.payload.outbound_id === receipt.item.id && event.payload.action === receipt.action
        } catch { /* 中断可能只留下了部分事件。 */ }
      } finally { closeSync(fd) }
    }
    this.finishResolution(receipt, audited)
  }

  private finishResolution(receipt: Resolution, audited: boolean) {
    const { item, action } = receipt
    this.save(this.items.map(i => i.id === item.id ? item : i))
    // 登记失败保留回执，恢复时重试登记与审计，不再调用发送接口。
    if (item.status === 'sent' && item.sent_message_id) this.options.recordSelfSentId?.(item.sent_message_id)
    if (!audited) {
      const { target_type, target_id, reply_to_message_id, idempotency_key, error } = item
      const offset = statSync(this.ledger, { throwIfNoEntry: false })?.size ?? 0
      if (offset !== receipt.ledgerOffset) writePrivateJson(this.receipt, { ...receipt, ledgerOffset: offset })
      this.options.store.appendOutboundAudit({ outbound_id: item.id, action, target_type, target_id, reply_to_message_id,
        idempotency_key, content_preview: makePreview(redactSecrets(item.content)), error, approval_channel: 'panel',
        owner_identity: null, ...receipt.audit }, receipt.audit?.approval_channel ?? 'panel')
    }
    rmSync(this.receipt)
  }

  private resolve(item: PendingOutboundItem, action: Resolution['action'], notify = true, audit?: ApprovalAudit) {
    this.recoverResolution()
    item.resolved_at = new Date().toISOString()
    const receipt = { item, action, audit, ledgerOffset: statSync(this.ledger, { throwIfNoEntry: false })?.size ?? 0 }
    writePrivateJson(this.receipt, receipt)
    try { this.finishResolution(receipt, false) }
    finally { if (notify) this.options.onChanged?.() }
    return { ...item }
  }

  async approve(id: string, executor: (item: PendingOutboundItem) => Promise<{ sent_message_id: string | null }>, currentSender?: FeishuSender, expectedVersion = 0, audit?: ApprovalAudit) {
    const item = this.pending(id)
    if ((item.version ?? 0) !== expectedVersion) throw new Error('外发正文版本已变化，请重新核对')
    if (audit?.approval_channel === 'feishu_remote' && (!currentSender || currentSender.mode !== 'lark-cli' ||
        !audit.owner_identity || audit.owner_identity !== currentSender.identity)) throw new Error('远控审批缺少已核验的本人账号')
    if ((item.expected_identity || item.source === 'slash_c' || item.origin_run_id) && !currentSender) throw new Error('草稿审批必须核对实时发件身份')
    if (currentSender) {
      const hasBoundIdentity = Boolean(item.expected_mode && typeof item.expected_identity === 'string' && item.expected_identity.trim())
      const hasLiveIdentity = Boolean(currentSender.mode !== 'disabled' && typeof currentSender.identity === 'string' && currentSender.identity.trim())
      if (!hasBoundIdentity || !hasLiveIdentity || item.expected_mode !== currentSender.mode || item.expected_identity !== currentSender.identity) {
        throw new Error('飞书发送模式或发件身份已变更或缺失，请驳回旧提案并在确认发件身份后重新提案')
      }
    }
    const reply = replyTarget(item)
    if (reply && (item.target_type !== 'message_id' || item.target_id !== reply)) {
      throw new Error('旧提案展示的目标与回复消息不一致，请重新提案')
    }
    item.approval_audit = { approval_channel: 'panel', ...audit, owner_identity: currentSender?.identity ?? null, expected_version: expectedVersion }
    item.status = 'sending'
    this.save(this.items.map(i => i.id === id ? { ...item } : i))
    try {
      const result = await executor({ ...item })
      item.sent_message_id = result.sent_message_id
    } catch {
      // 外部错误可能包含鉴权凭据或命令行正文，仅记录可安全展示的提示。
      item.error = '飞书发送失败，请核实飞书端是否已送达'
      item.status = 'failed'
      return this.resolve(item, 'approved_failed', true, item.approval_audit)
    }
    item.status = 'sent'
    return this.resolve(item, 'approved_sent', true, item.approval_audit)
  }

  reject(id: string, reason?: string, expectedVersion = 0, audit?: ApprovalAudit) {
    const item = this.pending(id)
    if ((item.version ?? 0) !== expectedVersion) throw new Error('外发正文版本已变化，请重新核对')
    if (audit?.approval_channel === 'feishu_remote' && (item.expected_mode !== 'lark-cli' ||
        !audit.owner_identity || item.expected_identity !== audit.owner_identity)) throw new Error('草稿不属于远控账号')
    if (!draftVisibleTo(item, audit?.owner_identity ?? null)) throw new Error('当前账号无此外发提案')
    item.status = 'rejected'
    item.error = reason === undefined ? null : redactSecrets(reason)
    return this.resolve(item, 'rejected', true, { approval_channel: 'panel', ...audit, expected_version: expectedVersion })
  }
}
