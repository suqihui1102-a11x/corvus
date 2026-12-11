import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CorvusStore } from '../core/store.ts'
import { computeNorthStarMetrics } from './metrics.ts'
import { DigestEngine } from './engine.ts'
import type { FeishuTriageItem, PendingOutboundItem } from '../types.ts'

test('按账号和本地自然日统计，跨渠道去重，审计恢复与空分母', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-metrics-'))
  const s = new CorvusStore(dir)
  t.after(() => { s.close(); rmSync(dir, {recursive:true, force:true}) })
  const now = Date.parse('2026-11-03T11:00:00Z')
  t.mock.timers.enable({apis:['Date'], now})
  const identity = 'A', zone = 'America/New_York'
  const f = s.frontier
  const run = f.start({ triage_id:'t', conversation_key:'topic', source_mode:'lark-cli', source_identity:identity, workspace_id:'ws',
    target_label:'assistant', agent:'codex', project_slug:null, initial_revision:1 })
  f.report(run.run_id, { context_revision:1, verdict:'actionable', summary:'修复', evidence_refs:[], outbound_ids:[],
    action_options:[], needs_human_decision:true, needs_code_change:false }, () => true)
  f.feedback({ run_id:run.run_id, triage_id:'t', source_identity:identity, useful:true, actor:'panel' })
  for (const [i, channel, outcome, reason] of [
    [1,'desktop','delivered','reported'],[2,'feishu_self_dm','delivered','reported'],[3,'desktop','failed','triage'],
    [4,'feishu_self_dm','delivered','remote_reply']
  ] as const) await f.notify({ notice_key:String(i), triage_id:'t', source_identity:identity, channel, reason }, async () => outcome)
  const triages = [{id:'first', source_identity:'A', created_at:'2026-10-28T04:00:00Z', close_reason:'noise'},
    {id:'second', source_identity:'A', created_at:'2026-10-28T03:59:59Z', close_reason:'manual'}] as FeishuTriageItem[]
  const outbound = [{id:'old',expected_identity:identity}] as PendingOutboundItem[]
  for (const [id, owner, action] of [['old',undefined,'rejected'],['new','A','approved_sent'],['new','A','approved_sent'],['foreign','B','approved_failed']] as const)
    s.appendOutboundAudit({ outbound_id:id, owner_identity:owner, action, target_type:'chat_id', target_id:'c', reply_to_message_id:null,
      idempotency_key:id, content_preview:'draft', error:null })
  const calc = (id: string | null, tz: string, ts: number, days: 7 | 30) => computeNorthStarMetrics(s, triages, outbound, id, tz, ts, days)
  const expected = { window_days:7, from_iso:'2026-10-28T04:00:00.000Z', to_iso:new Date(now).toISOString(),
    interruptions_per_useful_prework:1, proactive_interruptions:1, channel_deliveries:{ desktop:1, feishu_self_dm:1, failed:1, unknown:0 },
    auto_l2_started:1, auto_l2_reported:1, auto_l2_hit_rate:1, auto_l2_feedback_count:1, auto_l2_useful_count:1, auto_l2_unrated_count:0,
    auto_l2_useful_rate:1, drafts_approved:1, drafts_rejected:1, draft_approval_rate:0.5, triages_created:1,
    triages_noise_auto_closed:1, auto_noise_ratio:1, close_reasons:{noise:1,manual:0,expired:0,self_replied:0} }
  assert.deepEqual(calc(identity,zone,now,7), expected)
  const digest = new DigestEngine(dir,s,{ identity:async()=>identity, observedAccount:()=>({identity,revision:1}), metrics:calc,
    changed:()=>{}, desktop:async()=>{}, selfDm:async()=>{} })
  digest.saveConfig({ ...(await digest.refresh()).config, timezone:zone })
  assert.deepEqual((await digest.refresh(now)).snapshot.metrics,expected)
  assert.equal(digest.metrics(identity,30,now).triages_created,2)
  const empty = calc(null,zone,now,7)
  for (const key of ['interruptions_per_useful_prework','auto_l2_hit_rate','auto_l2_useful_rate','draft_approval_rate','auto_noise_ratio'] as const)
    assert.equal(empty[key],null)
})

test('新旧分诊逐卡逐动作合并，旧卡关闭事件保留创建计数', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-mixed-metrics-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const ts = '2026-12-08T00:00:00Z'
  const legacy = Array.from({ length: 10 }, (_, i) => ({ id: 'legacy-' + i, source_identity: 'A', created_at: ts })) as FeishuTriageItem[]
  const calc = () => computeNorthStarMetrics(store, legacy, [], 'A', 'UTC', Date.parse(ts))
  store.appendTriageMetric({ triage_id: 'new', source_identity: 'A', action: 'created', ts })
  assert.equal(calc().triages_created, 11)
  legacy[0].close_reason = 'noise'
  store.appendTriageMetric({ triage_id: legacy[0].id, source_identity: 'A', action: 'closed', close_reason: 'noise', ts })
  store.appendTriageMetric({ triage_id: legacy[1].id, source_identity: 'A', action: 'created', ts })
  store.appendTriageMetric({ triage_id: 'other', source_identity: 'B', action: 'created', ts })
  assert.equal(calc().triages_created, 11)
  assert.deepEqual(calc().close_reasons, { noise: 1, manual: 0, expired: 0, self_replied: 0 })
})
