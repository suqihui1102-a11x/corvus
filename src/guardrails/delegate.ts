import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CorvusStore } from '../core/store.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { redactSecrets } from '../shared/redact.ts'
import { formatKbRef, type FeishuConfig } from '../types.ts'

export interface DelegateProposal {
  id: string
  task_id: string
  attempt_id: string
  source_identity: string | null
  question: string
  answer: string
  citations: { ref: string; quote: string }[]
  created_at: string
  expires_at: string
  resolved_at?: string
  actor?: 'panel' | 'cli' | 'timer'
  auto_eligible?: boolean
  status: 'pending' | 'cancelled' | 'applied' | 'escalated'
  reason: string
}

export type DelegateReceipt = Pick<DelegateProposal, 'task_id' | 'attempt_id' | 'answer' | 'citations' | 'resolved_at' | 'actor'> & { proposal_id: string; status: 'applied' }

const redLine = /权限|审批|授权|提权|外发|发给|推送|转发|发(?:送|布|信|邮件|消息|评论)|群发|回复|评论|通知客户|上线|生产|部署|删库|删除|清空|覆盖|不可逆|回滚|合并|需求|业务|目标|口径|账号|账户|登录|密钥|凭据|密码|令牌|\b(?:sudo|permission|approv\w*|authoriz\w*|send|post|email|reply|comment|deploy\w*|prod\w*|publish|delete|drop|truncate|reset|remove|force|irreversible|requirement|scope|business|account|secret|credential|password|token|api.key)\b/i
const hasQuestion = /[？?]|请确认|请问|请选择|请提供|是多少|是什么|用哪个|如何|是否|\b(?:what|which|how)\b/iu
const technical = /命令|测试|构建|编译|端口|路径|目录|文件名|超时|版本|参数|配置键|\b(?:command|test|build|port|path|timeout|version|flag)\b/i
function questionOf(task: ReturnType<CorvusStore['tasks']['get']>) {
  return [task.next_step, task.latest_summary].filter((v): v is string => !!v).join('\n')
}

// 只采纳明确描述所问技术项的原句；多个不同答案也交还真人。
function evidence(store: CorvusStore, project: string | null, identity: string | null, question: string) {
  const subject = question.toLowerCase().replace(/[？?。.!！]+$/u, '').trim()
    .replace(/^(?:请问|请确认|what(?: is| are)(?: the)?\s+|which\s+)/iu, '')
    .replace(/^(?:本项目|当前项目|这个项目)(?:的)?/u, '')
    .replace(/(?:应该|应当)?(?:是多少|是什么|用什么|用哪个|选哪个|怎么配|呢)$/u, '').trim()
  if (subject.length < 2 || !technical.test(subject)) return []
  const rows = store.listMemories({ source_identity: identity }).flatMap(m => {
    if ((m.source_identity ?? null) !== identity || (m.project !== project && m.project !== 'personal') || m.status !== 'active') return []
    const quote = m.authority === 'user_decided' ? m.text : m.authority === 'verified_result' ? m.source?.quote : null
    if (m.authority === 'verified_result' && !store.verifyQuote(m.source?.ref, quote, m.project, identity, m.personal_principle)) return []
    if (!quote || quote.length > 2048 || !quote.toLowerCase().startsWith(subject) ||
        !/^(?:\s*(?:[:：=]|使用|采用|必须|固定|默认|设为|为|是)\s*\S|\s+(?:is|are|uses?)\s+\S)/iu.test(quote.slice(subject.length)) ||
        /[？?]|待确认|尚未确定|未核实/u.test(quote)) return []
    return [{ ref: formatKbRef(m.project, m.id), quote }]
  })
  if (new Set(rows.map(m => m.quote)).size !== 1 || rows.some(m => redLine.test(m.quote))) return []
  return rows.slice(0, 3)
}

export class DelegateDesk {
  private rows: DelegateProposal[]
  private readonly path: string
  constructor(private readonly store: CorvusStore) {
    this.path = join(store.dataDir, 'guardrails/delegates.json')
    this.rows = readPrivateJson(this.path, [])
    // 回执直接读取已持久化的采用记录，避免任务账本与建议文件双写。
    store.tasks.delegateReceipts = (taskId, identity) => {
      const receipts = new Map<string, DelegateReceipt>()
      for (const p of this.rows) {
        if (p.task_id !== taskId || p.source_identity !== identity || p.status !== 'applied' || receipts.has(p.attempt_id)) continue
        receipts.set(p.attempt_id, { proposal_id: p.id, task_id: taskId, attempt_id: p.attempt_id, status: 'applied',
          answer: p.answer, citations: p.citations, resolved_at: p.resolved_at, actor: p.actor })
      }
      return receipts
    }
  }
  private save(row: DelegateProposal) {
    const rows = [row, ...this.rows.filter(p => p.id !== row.id)]
    writePrivateJson(this.path, rows)
    this.rows = rows
    return structuredClone(row)
  }
  list(identity: string | null, offset = 0, limit = 100) {
    const rows = this.rows.filter(p => p.source_identity === identity)
    return structuredClone([...rows.filter(p => p.status === 'pending'),
      ...rows.filter(p => p.status !== 'pending').slice(offset, offset + limit)])
  }
  configChanged(config: FeishuConfig) {
    if (config.delegate_mode === 'auto_after_180s' || !this.rows.some(p => p.status === 'pending')) return
    const rows = this.rows.map(p => p.status !== 'pending' ? p : { ...p, auto_eligible: false,
      ...(config.delegate_mode === 'off' && { status: 'cancelled' as const, actor: 'panel' as const,
        resolved_at: new Date().toISOString(), reason: '已关闭代答' }) })
    writePrivateJson(this.path, rows)
    this.rows = rows
  }
  consider(id: string, identity: string | null, config: FeishuConfig, now = Date.now()) {
    const t = this.store.tasks.get(id)
    if (config.delegate_mode === 'off' || t.status !== 'needs_input' || !t.current_attempt_id ||
        ((t.source_identity ?? null) !== identity) || t.attempts.at(-1)?.ended) return
    const question = questionOf(t)
    if (!question || !hasQuestion.test(question) || (!identity && config.mode !== 'disabled')) return
    const previous = this.rows.find(p => p.task_id === id && p.attempt_id === t.current_attempt_id && p.question === question)
    if (previous) return
    const citations = redLine.test(question) || (question.match(/[？?]/gu)?.length ?? 0) > 1 ? [] : evidence(this.store, t.project_slug, identity,
      [t.next_step, t.latest_summary].find(v => v && hasQuestion.test(v)) ?? question)
    return this.save({ id: randomUUID(), task_id: id, attempt_id: t.current_attempt_id, source_identity: identity,
      auto_eligible: config.delegate_mode === 'auto_after_180s', question, answer: citations[0]?.quote ?? '', citations, created_at: new Date(now).toISOString(),
      expires_at: new Date(now + (citations.length ? (config.delegate_countdown_sec ?? 180) * 1000 : 0)).toISOString(),
      status: citations.length ? 'pending' : 'escalated', reason: citations.length ? '有已确认的技术依据' : 'escalate_human' })
  }
  resolve(id: string, identity: string | null, action: 'cancel' | 'apply', config: FeishuConfig,
      actor: 'cli' | 'panel' | 'timer', answer?: string, now = Date.now()) {
    const p = this.rows.find(p => p.id === id && p.source_identity === identity)
    if (!p || p.status !== 'pending' || !['cancel','apply'].includes(action)) throw new Error('无此待处理代答建议')
    if (answer !== undefined && (typeof answer !== 'string' || !answer.trim() || answer.length > 2048)) throw new Error('无效的人工改答')
    if (actor === 'timer' && action === 'apply' && (!p.auto_eligible || config.delegate_mode !== 'auto_after_180s' || now < Date.parse(p.expires_at))) return
    let status: DelegateProposal['status'] = action === 'cancel' ? 'cancelled' : 'applied'
    const task = this.store.tasks.get(p.task_id)
    if (task.current_attempt_id !== p.attempt_id || task.status !== 'needs_input' || task.attempts.at(-1)?.ended ||
        questionOf(task) !== p.question || config.delegate_mode === 'off') status = 'cancelled'
    if (status === 'applied') {
      const current = evidence(this.store, task.project_slug, identity,
        [task.next_step, task.latest_summary].find(v => v && hasQuestion.test(v)) ?? p.question)
      if (redLine.test(p.question) || redLine.test(answer ?? p.answer) ||
          !current.some(c => c.quote === p.answer && p.citations.some(old => old.ref === c.ref && old.quote === c.quote))) status = 'escalated'
    }
    return this.save({ ...p, status, ...(status === 'applied' && answer && { answer: redactSecrets(answer) }),
      actor, ...(status === 'escalated' && { reason: 'escalate_human' }), resolved_at: new Date(now).toISOString() })
  }
  tick(identity: string | null, config: FeishuConfig, now = Date.now()) {
    let changed = false
    for (const row of this.rows) {
      if (row.status !== 'pending' || row.source_identity !== identity) continue
      const t = this.store.tasks.get(row.task_id)
      if (config.delegate_mode === 'off' || t.status !== 'needs_input' || t.current_attempt_id !== row.attempt_id || questionOf(t) !== row.question) {
        this.resolve(row.id, identity, 'cancel', config, 'timer', undefined, now)
        changed = true
      } else if (this.resolve(row.id, identity, 'apply', config, 'timer', undefined, now)) changed = true
    }
    return changed
  }
  needsSweep(identity: string | null, now: number) {
    return this.rows.some(p => p.source_identity === identity && p.status === 'pending' && p.auto_eligible && Date.parse(p.expires_at) <= now)
  }
}
