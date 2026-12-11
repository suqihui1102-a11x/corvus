import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CorvusStore } from '../core/store.ts'
import { buildDigestSnapshot } from '../digest/engine.ts'
import { FeishuArchive, type ArchivedFeishuMessage } from './archive.ts'
import { createDefaultFeishuConfig } from './config.ts'
import { extractFeedUrls, ingestFeedMention, promoteFeedItem, type FeedAssessment } from './feed.ts'

test('分享链接归一化保留文章标识，排除图片、登录与跟踪参数', () => {
  assert.deepEqual(extractFeedUrls('见 https://GitHub.com:443/A/B/?utm_medium=msg&spm=123#readme，https://github.com/A/B。' +
    ' https://mp.weixin.qq.com/s?mid=3&from=a&scene=2&__biz=t https://x.com/a/status/3 ' +
    'https://tenant.feishu.cn/docx/abc https://example.com/wiki/a https://bilibili.com/video/BV1 https://youtube.com/watch?v=3 ' +
    'https://mmbiz.qpic.cn/abc/0 https://a.com/i.PNG?s=1 https://a.com/oauth/callback?code=xx'), [
    'https://github.com/A/B','https://mp.weixin.qq.com/s?__biz=t&mid=3','https://x.com/a/status/3','https://tenant.feishu.cn/docx/abc',
    'https://example.com/wiki/a','https://bilibili.com/video/BV1','https://youtube.com/watch?v=3'])
})

test('分享群跨群、跨页点评和消息重投幂等，账号分别检索、阅读和重建索引', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-feed-'))
  let store = new CorvusStore(dir)
  let archive = new FeishuArchive(dir, store, 'feishu_feed')
  t.after(() => { archive.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const cfg = createDefaultFeishuConfig()
  const append = (chat: string, id: string, text: string, identity = 'A', msg_type = 'text') => archive.ingestMessages([{
    chat_id: chat, message_id: id, ts: Date.now(), sender_id: 'u', sender_name: id, msg_type, text, chat_name: chat, chat_type: 'group', is_at_me: true
  }], new Map([[chat,'personal']]), identity)[0]
  const url = 'https://example.com/paper'
  append('g','sys','系统隐私','A','system')
  const a = append('g','intro',url + '?utm_medium=a')
  await ingestFeedMention(store,a,archive.neighbors(a),cfg)
  assert.equal(store.listFeed('A')[0].grade, 'P2')
  append('g','reader','这一段解释了内存索引为什么只保存原文的字节偏移')
  const b = append('g2','other',url + '/#abc')
  const foreign = append('g','foreign','私有链接 ' + url, 'B')
  for (const msg of [a,b,b,foreign]) await ingestFeedMention(store,msg,archive.neighbors(msg),cfg)
  const item = store.listFeed('A')[0]
  assert.deepEqual([item.grade,item.mention_count,item.source_groups,item.peer_comments.map(p => p.speaker)], ['P1',2,['g','g2'],['reader']])
  assert.match(item.peer_comments[0].source_ref,/^feishu_feed:/)
  assert.equal(store.listFeed('B')[0].mention_count,1)
  assert.equal(store.listFeed(null).length,0)
  assert.throws(() => promoteFeedItem(store,item.id,'B',cfg))
  const query = { query: '私有链接', source_kind: 'feishu_feed' as const }
  assert.equal(store.search(query,'A').hits.length,0)
  assert.equal(store.search(query,'B').hits.length,1)
  assert.throws(() => store.getContext(foreign.ref,1,1,1,'A'))
  assert.equal(store.verifyQuote(foreign.ref,'私有链接','personal','A'),false)
  assert.equal(store.verifyQuote(foreign.ref,'私有链接','personal','B'),true)
  const task = promoteFeedItem(store,item.id,'A',cfg,'cli')
  assert.equal(promoteFeedItem(store,item.id,'A',cfg).id,task.id)
  assert.equal(Date.parse(task.expires_at!) - Date.parse(task.created_at),7*86400_000)
  assert.equal(task.source_item_key,item.id)
  assert.throws(() => store.tasks.start(task.id,'codex'),/学习/)
  archive.close(); store.close()
  store = new CorvusStore(dir)
  archive = new FeishuArchive(dir,store,'feishu_feed')
  store.rebuildIndex({ clearRaw: true })
  archive.ingestMessages([],new Map())
  assert.equal(store.search(query,'B').hits.length,1)
  assert.equal(store.listFeed('A')[0].grade,'P0')
  assert.equal(store.tasks.list({ task_kind: 'learning' },'A').total,1)
  assert.equal(store.tasks.list({ task_kind: 'learning' },'B').total,0)
  assert.match(readFileSync(join(dir,'events.jsonl'),'utf8'),/"actor":"cli"/)
})

test('BYOK 每链接一次分级，每日 P0 限额、显式提升、工作简报隔离与学习 TTL 回放', async t => {
  const dir = mkdtempSync(join(tmpdir(),'corvus-grading-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir,{ recursive: true, force: true }) })
  const cfg = createDefaultFeishuConfig()
  const assessment: FeedAssessment = { grade: 'P0', title: '细读实现', estimated_minutes: 12,
    why_relevant: '理解 FTS5 的精确召回', summary_bullets: ['回读原文'], needs_translation: true }
  let calls = 0
  const now = Date.now()
  for (const id of ['first','first','second','third']) {
    const msg: ArchivedFeishuMessage = { source_identity: 'A', message_id: id, ts: now, text: 'https://example.com/' + id,
      sender_id: 'u', sender_name: '甲', chat_type: 'group', chat_id: 'g', chat_name: '分享', is_at_me: true,
      project_slug: 'personal', ordinal: 0, ref: 'feishu_feed:' + id + '#ord:0' }
    await ingestFeedMention(store,msg,[],cfg,async () => { calls++; return assessment })
  }
  assert.equal(calls,3)
  assert.equal(store.listFeed('A','P0').length,2)
  const [held] = store.listFeed('A','P1')
  assert.equal(held.title,assessment.title)
  const digest = buildDigestSnapshot(store,'A','UTC',now)
  assert.deepEqual([digest.learning_digest.p0_pending_count,digest.learning_digest.p1_briefs.length],[2,1])
  assert.deepEqual([...digest.in_review,...digest.due_tasks,...digest.needs_input],[])
  const task = promoteFeedItem(store,held.id,'A',cfg)
  assert.equal(task.creation_origin,'manual')
  assert.equal(store.tasks.learningCreatedToday('A'),2)
  store.tasks.update(task.id,{ due_at: new Date(now).toISOString() })
  assert.equal(buildDigestSnapshot(store,'A','UTC').counts.due_tasks,0)
  store.tasks.setStatus(task.id,'done')
  store.tasks.create({ project_slug: 'p', title: '工作任务', due_at: new Date(now).toISOString() })
  assert.equal(store.tasks.expireLearning(now + 8 * 86400_000),2)
  assert.equal(store.tasks.expireLearning(now + 8 * 86400_000),0)
  store.close(); store = new CorvusStore(dir)
  assert.equal(store.tasks.learningCreatedToday('A'),2)
  assert.equal(store.tasks.get(task.id).creation_origin,'manual')
  const after = buildDigestSnapshot(store,'A','UTC')
  assert.equal(after.learning_digest.expired_recently_count,2)
  assert.equal(after.learning_digest.p0_pending_count,0)
  assert.equal(after.counts.due_tasks,1)
  assert.equal(store.tasks.get(task.id).status,'done')
  assert.ok(Buffer.byteLength(JSON.stringify(after)) <= 256 * 1024)
})

test('技术链接保留配对括号，只剥离多余的句末右括号与 Markdown 链接语法', () => {
  for (const end of ['',')','。',')),']) assert.deepEqual(extractFeedUrls('参见 (https://example.org/wiki/Foo_(bar)' + end), ['https://example.org/wiki/Foo_(bar)'])
  assert.deepEqual(extractFeedUrls('https://example.org/a_(b_(c)) https://example.org/plain)'), ['https://example.org/a_(b_(c))','https://example.org/plain'])
  assert.deepEqual(extractFeedUrls('[https://claude.dev/blog/unhobbling-agent-harnesses/](https://claude.dev/blog/unhobbling-agent-harnesses/) 与 [原文](https://research.meta.ai/blog/muse-ember-1-1)'), [
    'https://claude.dev/blog/unhobbling-agent-harnesses', 'https://research.meta.ai/blog/muse-ember-1-1'
  ])
})

test('群友点评尊重回复目标和话题，排除位置临近的其他话题', async t => {
  const dir = mkdtempSync(join(tmpdir(),'corvus-peer-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir,{ recursive: true, force: true }) })
  const message: ArchivedFeishuMessage = { message_id: 'article', chat_id: 'g', ts: Date.now(), text: 'https://github.com/example/repo',
    sender_id: 'owner', sender_name: '作者', chat_name: '分享', chat_type: 'group', is_at_me: false, project_slug: null, ordinal: 0, ref: 'article', source_identity: 'A', thread_id: 'thread', root_id: 'root' }
  const peers = [{}, { parent_id: 'article' }, { thread_id: 'thread' }, { root_id: 'root' },
    { parent_id: 'other' }, { root_id: 'other' }, { thread_id: 'other' }].map((reply,i) =>
    ({ ...message, thread_id: null, root_id: null, ...reply, text: '群友观点', ref: String(i), message_id: 'comment' + i }))
  await ingestFeedMention(store,message,peers,createDefaultFeishuConfig())
  assert.deepEqual(store.listFeed('A')[0].peer_comments.map(c => c.source_ref),['0','1','2','3'])
})

test('丢失的分享群邻居单独告警，同群其余邻居仍可用于点评', async t => {
  const dir = mkdtempSync(join(tmpdir(),'corvus-neighbors-'))
  const store = new CorvusStore(dir)
  const archive = new FeishuArchive(dir,store,'feishu_feed')
  t.after(() => { archive.close(); store.close(); rmSync(dir,{ recursive: true, force: true }) })
  const entries = [0,1,2].map(i => archive.ingestMessages([{ chat_id: 'g', message_id: 'id'+i, text: '分享记录'+i,
    ts: Date.UTC(2026,i,1), sender_id: 'user', sender_name: '同学', chat_type: 'group', chat_name: '分享', is_at_me: false }],new Map(),'A')[0])
  const file = archive['db'].prepare('SELECT file_path FROM messages WHERE message_id=?').get('id0')!.file_path as string
  rmSync(file)
  const warnings: string[] = []
  assert.deepEqual(archive.neighbors(entries[1],w => warnings.push(w)).map(m => m.message_id),['id2'])
  assert.equal(warnings.length,1)
  assert.ok(warnings[0].includes(entries[0].ref))
})

test('手动提升发生在自动分级之前也不占用当日自动名额', async t => {
  const dir = mkdtempSync(join(tmpdir(),'corvus-quota-origin-'))
  let store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir,{ recursive: true, force: true }) })
  const cfg = { ...createDefaultFeishuConfig(), feed_daily_p0_limit: 1 }
  const share = (id: string, grade: 'P0' | 'P1') => ingestFeedMention(store,
    { source_identity: 'A', message_id: id, ts: Date.now(), text: 'https://github.com/example/' + id, sender_id: 'user',
      chat_type: 'group', chat_name: '分享', chat_id: 'g', sender_name: '甲', is_at_me: false, ref: id, ordinal: 0, project_slug: 'personal' },
    [],cfg,async () => ({ grade, title: id, estimated_minutes: 5, why_relevant: '源码', summary_bullets: [], needs_translation: false }))
  await share('manual','P1')
  promoteFeedItem(store,store.listFeed('A','P1')[0].id,'A',cfg)
  store.close()
  store = new CorvusStore(dir)
  await share('automatic','P0')
  await share('held','P0')
  assert.deepEqual(store.listFeed('A','P0').map(item => item.title).sort(), ['automatic','manual'])
  assert.deepEqual(store.listFeed('A','P1').map(item => item.title), ['held'])
})
