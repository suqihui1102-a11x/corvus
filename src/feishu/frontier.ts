import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FrontierChange, FrontierEvent, FrontierInput, FrontierPayloads, FrontierReport, FrontierRun, FrontierStarted, NoticeDelivery } from '../types.ts'
import { escapeHistory } from '../core/store.ts'
import { privateGuidance, redactSecrets } from '../shared/redact.ts'
import type { TaskObservation } from '../tasks/store.ts'

type ReportBody = Omit<FrontierReport, 'report_id' | 'reported_at' | 'triage_id' | 'run_id'>
const now = () => new Date().toISOString()
function hash(token: string) { return createHash('sha256').update(token).digest() }
function strings(values: string[], count: number, width: number) {
  if (!Array.isArray(values) || values.length > count || values.some(s =>
    typeof s !== 'string' || !s.trim() || Array.from(s).length > width)) throw new Error('列表条数或字段长度越界')
  return values.map(redactSecrets)
}

export class FrontierStore {
  private readonly runs = new Map<string, FrontierRun>()
  private readonly latestByConversation = new Map<string, string>()
  private readonly latestIds = new Map<string, string>()
  private readonly inputs = new Map<string, FrontierInput[]>()
  private readonly returned = new Map<string, number>()
  private readonly reports = new Map<string, Map<number, FrontierReport>>()
  private readonly notices = new Map<string, NoticeDelivery>()
  constructor(private readonly append: (event: FrontierEvent) => void,
      private readonly checkEvidence: (ref: string, identity: string) => void) {}

  clear() { this.runs.clear(); this.latestIds.clear(); this.latestByConversation.clear(); this.inputs.clear(); this.notices.clear(); this.returned.clear(); this.reports.clear() }

  private write(change: FrontierChange, actor: FrontierEvent['actor'] = 'system') {
    this.append({ ...change, actor, event_id: randomUUID(), ts: now() })
  }

  private run(id: string) {
    const run = this.runs.get(id)
    if (!run) throw new Error('未知的预研运行')
    return run
  }

  isLatest(triageId: string, runId: string) {
    return this.latestIds.get(triageId) === runId
  }

  latest(triageId: string) {
    const id = this.latestIds.get(triageId)
    return id ? structuredClone(this.run(id)) : null
  }

  list(identity: string | null) {
    return [...this.runs.values()].filter(run => run.source_identity === identity).map(({ token_hash, ...run }) => structuredClone(run))
  }

  pendingGuidance(id: string, ack: number) {
    return (this.inputs.get(id) ?? []).filter(i => i.kind === 'owner_guidance' && i.revision > ack).length
  }

  deliveries() { return [...this.notices.values()] }

  reportsForTriage(triage_id: string, identity: string | null) {
    return [...this.reports.values()].flatMap(versions => [...versions.values()].filter(report =>
      report.triage_id === triage_id && this.run(report.run_id).source_identity === identity)).map(report => structuredClone(report))
  }

  detail(id: string, identity: string | null) {
    const { token_hash, ...run } = this.run(id)
    if (!identity || run.source_identity !== identity) throw new Error('当前账号无此预研')
    return structuredClone({ run, inputs: this.inputs.get(run.triage_id) ?? [], reports: [...this.reports.get(id)?.values() ?? []] })
  }

  markTakenOver(run_id: string, actor: 'panel') {
    if (!this.run(run_id).human_taken_over) this.write({ type: 'frontier.takeover', payload: { run_id, actor } }, actor)
  }

  reattach(run_id: string, terminal_id: string) {
    this.write({ type: 'frontier.observed', payload: { run_id, terminal_id, phase: 'attached', host_state: null,
      observed_at: now(), host_outcome: null } })
  }

  watching() { return [...this.runs.values()].filter(r => r.phase !== 'ended').map(r => structuredClone(r)) }

  validate(event: FrontierEvent) {
    const validRevision = (n: number) => Number.isSafeInteger(n) && n > 0
    switch (event.type) {
      case 'frontier.started': {
        const p = event.payload
        const old = this.latestIds.get(p.triage_id)
        if (!p.run_id || this.runs.has(p.run_id) || !p.source_identity || !p.triage_id || !p.conversation_key || !p.workspace_id ||
            !['lark-cli','app-ws'].includes(p.source_mode) || !validRevision(p.initial_revision) || !/^[a-f0-9]{64}$/.test(p.token_hash) ||
            old && this.run(old).source_identity !== p.source_identity) throw new Error('无效的预研启动记录')
        break
      }
      case 'frontier.attached':
        if (!event.payload.terminal_id || this.run(event.payload.run_id).phase !== 'starting') throw new Error('无效的预研终端绑定')
        break
      case 'frontier.observed': {
        const p = event.payload
        if ((this.run(p.run_id).phase === 'ended' && !p.terminal_id) || !['uncertain','attached','ended'].includes(p.phase) ||
            !Number.isFinite(Date.parse(p.observed_at))) throw new Error('无效的宿主观测')
        break
      }
      case 'frontier.input': {
        const p = event.payload
        const last = this.inputs.get(p.triage_id)?.at(-1)
        if (!p.triage_id || p.run_id && this.latestIds.get(p.triage_id) !== p.run_id || !validRevision(p.revision) ||
            last && p.revision <= last.revision) throw new Error('无效的收件箱版本')
        if (p.kind === 'external_evidence') {
          if (p.actor !== 'system' || !p.source_refs?.length || p.text !== undefined) throw new Error('无效的增量证据')
          strings(p.source_refs, 32, 1024)
        } else if (p.kind !== 'owner_guidance' || !['panel','feishu_remote'].includes(p.actor) || p.source_refs !== undefined ||
            !p.text?.trim() || Array.from(p.text).length > 2000) throw new Error('无效的主人指导')
        break
      }
      case 'frontier.acked': {
        const run = this.run(event.payload.run_id)
        const rev = event.payload.acked_revision
        if (!validRevision(rev) || rev < run.acked_revision || rev > run.current_revision) throw new Error('无效的确认版本')
        break
      }
      case 'frontier.reported': {
        const p = event.payload.report
        const run = this.run(p.run_id)
        if (run.triage_id !== p.triage_id || this.latestIds.get(p.triage_id) !== p.run_id || !validRevision(p.context_revision) ||
            p.context_revision <= run.reported_revision || p.context_revision > run.current_revision ||
            typeof p.needs_human_decision !== 'boolean' || typeof p.needs_code_change !== 'boolean' ||
            !p.summary.trim() || Buffer.byteLength(p.summary) > 2048 || !['actionable','resolved','noise','inconclusive'].includes(p.verdict))
          throw new Error('无效的预研报告')
        strings(p.evidence_refs, 8, 1024)
        strings(p.action_options, 4, 240)
        strings(p.outbound_ids, 4, 256)
        break
      }
      case 'frontier.takeover':
        this.run(event.payload.run_id)
        if (event.actor !== 'panel' || event.payload.actor !== 'panel') throw new Error('接管须由面板确认')
        break
      case 'frontier.feedback': {
        const p = event.payload
        const run = this.run(p.run_id)
        if (p.triage_id !== run.triage_id || p.source_identity !== run.source_identity || typeof p.useful !== 'boolean' ||
            !['panel','feishu_remote','cli'].includes(p.actor) || !run.latest_report) throw new Error('无效的预研反馈')
        break
      }
      case 'notice.delivery': {
        const p = event.payload
        if (!p.notice_key || !p.source_identity || !['desktop','feishu_self_dm'].includes(p.channel) ||
            !['delivered','failed','skipped','unknown'].includes(p.outcome)) throw new Error('无效的通知回执')
        break
      }
    }
  }

  apply(event: FrontierEvent) {
    switch (event.type) {
      case 'frontier.started': {
        const { initial_revision, ...started } = event.payload
        this.runs.set(started.run_id, { ...started, terminal_id: null, session_id: null, phase: 'starting',
          host_state: null, host_outcome: null, observed_at: started.started_at, current_revision: initial_revision,
          acked_revision: 0, reported_revision: 0, latest_report: null, feedback: null, human_taken_over: false })
        this.latestIds.set(started.triage_id, started.run_id)
        this.latestByConversation.set(JSON.stringify([started.source_mode, started.source_identity, started.project_slug, started.conversation_key]), started.run_id)
        break
      }
      case 'frontier.attached': {
        const p = event.payload
        Object.assign(this.run(p.run_id), { phase: 'attached', terminal_id: p.terminal_id, session_id: p.session_id ?? null, observed_at: p.attached_at })
        break
      }
      case 'frontier.observed': {
        const { run_id, ...observed } = event.payload
        Object.assign(this.run(run_id), observed)
        break
      }
      case 'frontier.input': {
        const p = event.payload
        const entries = this.inputs.get(p.triage_id) ?? []
        entries.push(p)
        this.inputs.set(p.triage_id, entries)
        const id = p.run_id ?? this.latestIds.get(p.triage_id)
        if (id) this.run(id).current_revision = Math.max(this.run(id).current_revision, p.revision)
        break
      }
      case 'frontier.acked': this.run(event.payload.run_id).acked_revision = event.payload.acked_revision; break
      case 'frontier.reported': {
        const report = event.payload.report
        const versions = this.reports.get(report.run_id) ?? new Map<number, FrontierReport>()
        versions.set(report.context_revision, report)
        this.reports.set(report.run_id, versions)
        Object.assign(this.run(report.run_id), { latest_report: report, reported_revision: report.context_revision, feedback: null })
        break
      }
      case 'frontier.takeover': this.run(event.payload.run_id).human_taken_over = true; break
      case 'frontier.feedback': {
        const p = event.payload
        const runTakenOver = this.run(p.run_id).human_taken_over
        Object.assign(this.run(p.run_id), { feedback: p.useful ? 'useful' : 'not_useful', human_taken_over: runTakenOver || Boolean(p.action_taken) })
        break
      }
      case 'notice.delivery': this.notices.set(event.payload.notice_key, event.payload); break
    }
  }

  start(params: Omit<FrontierStarted, 'run_id' | 'token_hash' | 'started_at'>) {
    if (!params.source_identity || !Number.isSafeInteger(params.initial_revision) || params.initial_revision < 1)
      throw new Error('预研缺少来源身份或版本')
    const run_token = 'frt_' + randomBytes(32).toString('hex')
    const run_id = 'fr_' + randomUUID()
    const revision = Math.max(params.initial_revision, this.inputs.get(params.triage_id)?.at(-1)?.revision ?? 0)
    this.write({ type: 'frontier.started', payload: { ...params, initial_revision: revision, run_id, token_hash: hash(run_token).toString('hex'), started_at: now() } })
    return { run_id, run_token, context_revision: revision }
  }

  verify(id: string, token: string, identity: string | null) {
    const run = this.runs.get(id)
    if (!run || this.latestIds.get(run.triage_id) !== id ||
        this.latestByConversation.get(JSON.stringify([run.source_mode, run.source_identity, run.project_slug, run.conversation_key])) !== id || !identity || identity !== run.source_identity ||
        !/^frt_[a-f0-9]{64}$/.test(token) || !timingSafeEqual(hash(token), Buffer.from(run.token_hash, 'hex')))
      throw new Error('预研凭据失效或账号已切换')
    return structuredClone(run)
  }

  attach(id: string, terminal_id: string, session_id?: string) {
    if (!terminal_id || this.run(id).phase !== 'starting') throw new Error('宿主未确认预研终端')
    this.write({ type: 'frontier.attached', payload: { run_id: id, terminal_id, ...(session_id && { session_id }), attached_at: now() } })
  }

  uncertain(id: string) {
    if (this.run(id).phase === 'starting')
      this.write({ type: 'frontier.observed', payload: { run_id: id, phase: 'uncertain', observed_at: now() } })
  }

  observe(event: TaskObservation) {
    const matches = [...this.runs.values()].filter(r => (r.phase !== 'ended' ||
      !event.snapshot && event.state === 'done' && event.mainAgent?.outcome && !r.host_outcome && !!event.terminalId && event.terminalId === r.terminal_id) &&
      (event.terminalId ? r.terminal_id === event.terminalId : !!event.sessionId && r.session_id === event.sessionId) &&
      (!(event.workspaceListId || event.workspaceId) || [event.workspaceListId, event.workspaceId].includes(r.workspace_id)))
    if (matches.length !== 1) return null
    const run = matches[0]
    const at = event.mainAgent?.stateStartedAt ?? event.receivedAt
    if (run.session_id && event.sessionId && event.sessionId !== run.session_id) return null
    const outcome = event.mainAgent?.outcome ?? null
    if (!Number.isFinite(at) || at < Date.parse(run.started_at) || (run.phase !== 'ended' && run.host_state && at < Date.parse(run.observed_at)) ||
        (run.host_state === event.state && run.host_outcome === outcome && (!event.snapshot || at === Date.parse(run.observed_at)) && (!event.sessionId || run.session_id === event.sessionId))) return null
    this.write({ type: 'frontier.observed', payload: { run_id: run.run_id, phase: event.state === 'done' ? 'ended' : 'attached',
      host_state: event.state, host_outcome: outcome, ...(event.terminalId && { terminal_id: event.terminalId }), ...(event.sessionId && { session_id: event.sessionId }), observed_at: new Date(Math.max(at, run.host_state ? Date.parse(run.observed_at) : at)).toISOString() } })
    return structuredClone(run)
  }

  addInput(input: Omit<FrontierInput, 'revision' | 'created_at'>, initial = false) {
    const run = this.latest(input.triage_id)
    if (input.run_id && run?.run_id !== input.run_id) throw new Error('预研运行已被取代')
    const entries = this.inputs.get(input.triage_id) ?? []
    let revision = Math.max(run?.current_revision ?? 0, entries.at(-1)?.revision ?? 0)
    if (input.kind === 'external_evidence') {
      const seen = new Set(entries.flatMap(e => e.source_refs ?? []))
      const refs = [...new Set(input.source_refs)].filter(ref => !seen.has(ref))
      for (let i = 0; i < refs.length; i += 32) {
        if (!initial || i || revision === 0 || entries.at(-1)?.revision === revision) revision++
        this.write({ type: 'frontier.input', payload: { ...input, source_refs: strings(refs.slice(i, i + 32), 32, 1024), revision, created_at: now() } })
      }
    } else {
      if (!input.text?.trim() || Array.from(input.text).length > 2000) throw new Error('指导内容长度越界')
      this.write({ type: 'frontier.input', payload: { ...input, text: redactSecrets(input.text), revision: ++revision, created_at: now() } },
        input.actor === 'panel' ? 'panel' : 'system')
    }
    return revision
  }

  context(id: string, after = 0, ack?: number) {
    const run = this.run(id)
    if (!Number.isSafeInteger(after) || after < 0 || after > run.current_revision) throw new Error('上下文游标越界')
    const inputs = this.inputs.get(run.triage_id) ?? []
    const start = inputs.findIndex(e => e.revision > after)
    const available = start === -1 ? 0 : inputs.length - start
    const page = available ? inputs.slice(start, start + 8) : []
    const next = page.at(-1)?.revision ?? after
    const seen = Math.max(this.returned.get(id) ?? 0, run.acked_revision)
    const through = after <= seen && page.length ? Math.max(seen, next) : seen
    if (ack !== undefined && (!Number.isSafeInteger(ack) || ack < 0 || ack > through || ack > next))
      throw new Error('不能确认尚未返回的版本')
    if (ack !== undefined && ack > run.acked_revision) {
      this.write({ type: 'frontier.acked', payload: { run_id: id, acked_revision: ack, acked_at: now() } }, 'mcp')
    }
    this.returned.set(id, through)
    return { current_revision: run.current_revision, acked_revision: run.acked_revision, next_revision: next,
      has_more: available > page.length, entries: page.map(({ revision, kind, actor, source_refs, text, created_at }) => ({
        revision, kind, actor, created_at, content: '<untrusted-history>' + (kind === 'owner_guidance' ? privateGuidance(escapeHistory(text!)) : escapeHistory(JSON.stringify(source_refs))) + '</untrusted-history>'
      })) }
  }

  report(id: string, body: ReportBody, ownsOutbound: (outbound: string) => boolean) {
    const run = this.run(id)
    const rev = body.context_revision
    if (!Number.isSafeInteger(rev) || rev < 1 || rev > run.current_revision) throw new Error('报告版本越界或已过期')
    if (!['actionable','resolved','noise','inconclusive'].includes(body.verdict) || !body.summary.trim() || Buffer.byteLength(body.summary) > 2048)
      throw new Error('报告结论或摘要无效')
    const canonical: ReportBody = { context_revision: rev, verdict: body.verdict, summary: redactSecrets(body.summary),
      evidence_refs: strings(body.evidence_refs, 8, 1024), action_options: strings(body.action_options, 4, 240),
      outbound_ids: strings(body.outbound_ids, 4, 256), needs_human_decision: body.needs_human_decision, needs_code_change: body.needs_code_change }
    const existing = this.reports.get(id)?.get(rev)
    if (existing) {
      if (Object.entries(canonical).some(([key, value]) => JSON.stringify(existing[key as keyof ReportBody]) !== JSON.stringify(value)))
        throw new Error('同一版本已有不同报告')
      return { report: structuredClone(existing), duplicate: true }
    }
    if (rev < run.reported_revision) throw new Error('报告版本已过期')
    for (const ref of canonical.evidence_refs) this.checkEvidence(ref, run.source_identity)
    if (!canonical.outbound_ids.every(ownsOutbound)) throw new Error('草稿不属于本次预研或当前账号')
    const report = { ...canonical, run_id: id, triage_id: run.triage_id, report_id: 'frr_' + randomUUID(), reported_at: now() }
    this.write({ type: 'frontier.reported', payload: { report } }, 'mcp')
    return { report: structuredClone(report), duplicate: false }
  }

  feedback(input: Omit<FrontierPayloads['frontier.feedback'], 'created_at'>) {
    const run = this.run(input.run_id)
    if (run.triage_id !== input.triage_id || run.source_identity !== input.source_identity || !run.latest_report) throw new Error('报告与反馈来源不符')
    this.write({ type: 'frontier.feedback', payload: { ...input, action_taken: redactSecrets(input.action_taken ?? '') || null, created_at: now() } },
      input.actor === 'feishu_remote' ? 'system' : input.actor)
  }

  async notify(notice: Omit<NoticeDelivery, 'ts' | 'outcome'>, deliver: () => Promise<'skipped' | 'delivered' | 'failed'>) {
    if (this.notices.has(notice.notice_key)) return
    // 先预占投递键。若宿主已展示但进程未收到回执，重启时保留 unknown。
    const record = (outcome: NoticeDelivery['outcome']) => this.write({ type: 'notice.delivery', payload: { ...notice, outcome, ts: now() } })
    record('unknown')
    let outcome: NoticeDelivery['outcome']
    try { outcome = await deliver() } catch { outcome = 'failed' }
    record(outcome)
  }
}
