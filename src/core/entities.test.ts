import { deepEqual, equal, match, throws } from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EntityStore } from './entities.ts'

test('实体按类型隔离，Markdown 与私有索引支持覆盖、重载和删除', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-entities-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new EntityStore(dir)
  const entity = store.upsert({ kind: 'people', name: '周一', summary: '项目负责人', project_slugs: ['demo'], external_ref: 'ou_1' })
  const md = join(dir, 'kb', 'people', entity.slug + '.md')
  for (const text of [entity.name, entity.summary, entity.kind, 'demo', 'ou_1', entity.updated_at]) {
    equal(readFileSync(md, 'utf8').includes(text), true)
  }
  match(entity.slug, /^[a-z0-9-]+$/)
  equal(statSync(join(dir, 'kb', 'entities.json')).mode & 0o777, 0o600)
  equal(statSync(md).mode & 0o777, 0o600)
  const updated = store.upsert({ kind: 'people', name: '周一', summary: '已更新' })
  equal(updated.slug, entity.slug)
  store.upsert({ kind: 'docs', slug: entity.slug, name: '参考手册', summary: '手册' })
  const reopened = new EntityStore(dir)
  deepEqual(reopened.list('people'), [updated])
  deepEqual(reopened.get('people', entity.slug), updated)
  equal(reopened.list().length, 2)
  equal(reopened.delete('people', entity.slug), true)
  equal(existsSync(md), false)
  equal(reopened.delete('people', entity.slug), false)
  equal(reopened.list().length, 1)
})

test('实体拒绝越界路径、空名称与类型', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-slugs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new EntityStore(dir)
  const input = { kind: 'topics' as const, name: '索引', summary: '说明' }
  for (const slug of ['', '.', '..', 'a..b', '/a', 'a/b', 'a\\b', 'a'.repeat(65), '\nslug']) {
    throws(() => store.upsert({ ...input, slug }))
    throws(() => store.delete('topics', slug))
    throws(() => store.get('topics', slug))
  }
  throws(() => store.upsert({ ...input, name: '  ' }))
  throws(() => store.upsert({ ...input, kind: 'other' as never }))
  equal(store.list().length, 0)
})

test('Markdown 写入失败后重启可完成索引更新，拒绝仅大小写不同的重复路径', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-entity-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'kb', 'docs', 'Doc.md')
  mkdirSync(target, { recursive: true })
  const store = new EntityStore(dir)
  const input = { kind: 'docs' as const, slug: 'Doc', name: '手册', summary: '已更新' }
  throws(() => store.upsert(input))
  rmSync(target, { recursive: true })
  const reopened = new EntityStore(dir)
  equal(reopened.get('docs', 'Doc')?.summary, '已更新')
  match(readFileSync(target, 'utf8'), /已更新/)
  throws(() => reopened.upsert({ ...input, slug: 'doc' }), /大小写/)
  equal(reopened.list().length, 1)
})

test('飞书文档同步保留脱敏正文、限制字节，重放中断写入后仍可离线回读', t => {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-doc-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new EntityStore(dir)
  const entity = store.upsert({ kind: 'docs', slug: 'manual', name: '手册', summary: '旧摘要', project_slugs: ['p'] })
  const file = join(dir, 'kb/docs/manual.md')
  rmSync(file)
  match(store.readMarkdown('docs', 'manual')!, /旧摘要/)
  equal(store.readMarkdown('topics', 'manual'), null)
  const secret = 'sk-test-abcdefghijklmnopqr'
  const doc = { token: 'token', url: null, title: '标题', markdown: '# 手册\n' + secret + '🚀中'.repeat(6000), truncated: false }
  // 用同名目录模拟 Markdown 原子替换失败，重启后应重放同一份脱敏正文。
  mkdirSync(file)
  throws(() => store.syncDocSummary(entity.slug, doc))
  rmSync(file, { recursive: true })
  const reopened = new EntityStore(dir)
  const body = reopened.readMarkdown('docs', 'manual')!
  const summary = reopened.get('docs', 'manual')!.summary
  equal(body.includes(secret), false)
  equal(body.includes('�'), false)
  match(body, /\[REDACTED_API_KEY\]/)
  equal(body.startsWith(summary), true)
  equal(Buffer.byteLength(body) <= 32768 && Buffer.byteLength(body) > 32760, true)
  equal(Buffer.byteLength(summary) <= 1536, true)
  const result = reopened.syncDocSummary('manual', doc)
  equal(result.synced_bytes, Buffer.byteLength(body))
  equal(result.truncated, true)
  deepEqual(result.entity.project_slugs, ['p'])
  reopened.upsert({ ...result.entity, name: '新标题' })
  equal(reopened.readMarkdown('docs', 'manual'), body)
  equal(reopened.syncDocSummary('manual', { ...doc, markdown: '短文', truncated: true }).truncated, true)
  equal(reopened.syncDocSummary('manual', { ...doc, markdown: '短文' }).truncated, false)
  throws(() => reopened.syncDocSummary('missing', doc))

  // 回归测试：改绑 external_ref 必须清除旧文档正文，且并发过期 syncDocSummary 必须被拒绝
  const beforeRebind = reopened.get('docs', 'manual')!
  reopened.upsert({ ...beforeRebind, external_ref: 'doc_new_b', summary: '新文档摘要' })
  equal(reopened.readMarkdown('docs', 'manual')!.includes('短文'), false)
  equal(reopened.readMarkdown('docs', 'manual')!.includes('新文档摘要'), true)
  throws(() =>
    reopened.syncDocSummary('manual', { ...doc, markdown: '旧项目正文' }, {
      external_ref: beforeRebind.external_ref ?? '',
      updated_at: beforeRebind.updated_at
    })
  )
})
