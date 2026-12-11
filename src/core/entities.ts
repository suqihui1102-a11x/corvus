import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { EntityKind, FeishuDocContent, KbEntity } from '../types.ts'
import { readPrivateJson, writePrivateJson } from '../providers/client.ts'
import { MAX_SLUG_LENGTH } from '../types.ts'
import { redactSecrets } from '../shared/redact.ts'

export function isSafeSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && slug === slug.trim() && slug.length <= MAX_SLUG_LENGTH &&
    /^[a-z0-9][a-z0-9._-]*$/i.test(slug) && !slug.includes('..')
}

export function assertSafeSlug(slug: unknown): asserts slug is string {
  if (!isSafeSlug(slug)) throw new Error('无效的 slug')
}

function assertKind(kind: EntityKind) {
  if (!['people', 'docs', 'topics'].includes(kind)) throw new Error('无效的实体类型')
}

type EntityInput = Pick<KbEntity, 'kind' | 'name' | 'summary'> &
  Partial<Pick<KbEntity, 'slug' | 'project_slugs' | 'external_ref'>> & { expected_updated_at?: string | null }

function nextUpdatedAt(previous?: KbEntity): string {
  return new Date(Math.max(Date.now(), previous ? Date.parse(previous.updated_at) + 1 : 0)).toISOString()
}

export function clipUtf8(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    bytes += Buffer.byteLength(ch)
    if (bytes > budget) break
    end += ch.length
  }
  return text.slice(0, end)
}

function generatedMarkdown(entity: KbEntity) {
  return [`# ${entity.name}`, '', `- kind: ${entity.kind}`, `- projects: ${entity.project_slugs.join(', ')}`,
    `- external_ref: ${entity.external_ref ?? ''}`, `- updated_at: ${entity.updated_at}`, '', entity.summary, ''].join('\n')
}

type EntityUpdate = { kind: EntityKind; slug: string; entity: KbEntity | null; markdown?: string }
// Worker 内同一目录的实体写入和索引共享同步通知，恢复未完成写入时也走同一路径。
const updates = new EventEmitter()

export class EntityStore {
  private readonly dir: string
  private readonly index: string
  private readonly pending: string
  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'kb')
    this.index = join(this.dir, 'entities.json')
    this.pending = join(this.dir, '.entity-update.json')
  }

  onChange(listener: (update: EntityUpdate) => void) {
    updates.on(this.dir, listener)
    return () => { updates.off(this.dir, listener) }
  }

  list(kind?: EntityKind): KbEntity[] {
    if (kind !== undefined) assertKind(kind)
    // 两个文件不能一起 rename；若上次进程中断，先完成同一笔增删再提供读取。
    const pending = readPrivateJson<EntityUpdate | null>(this.pending, null)
    if (pending) this.apply(pending)
    return readPrivateJson<KbEntity[]>(this.index, []).filter(entity => !kind || entity.kind === kind)
  }

  get(kind: EntityKind, slug: string): KbEntity | null {
    assertKind(kind)
    assertSafeSlug(slug)
    return this.list(kind).find(entity => entity.slug === slug) ?? null
  }

  private markdownFor(entity: KbEntity): string {
    assertKind(entity.kind)
    assertSafeSlug(entity.slug)
    try { return readFileSync(join(this.dir, entity.kind, entity.slug + '.md'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return generatedMarkdown(entity)
    }
  }

  readMarkdown(kind: EntityKind, slug: string): string | null {
    const entity = this.get(kind, slug)
    return entity ? this.markdownFor(entity) : null
  }

  entriesWithMarkdown() {
    return this.list().map(entity => ({ entity, body: this.markdownFor(entity) }))
  }

  syncDocSummary(
    slug: string,
    doc: FeishuDocContent,
    expected?: { external_ref?: string; updated_at?: string }
  ) {
    const previous = this.get('docs', slug)
    if (!previous) throw new Error('找不到文档实体')
    if (expected?.external_ref !== undefined && (previous.external_ref?.trim() ?? '') !== expected.external_ref) {
      throw new Error('文档链接已在同步期间变更，已放弃写入以防串文档')
    }
    if (expected?.updated_at !== undefined && previous.updated_at !== expected.updated_at) {
      throw new Error('文档实体已在同步期间被更新，请重新同步')
    }
    const sanitized = redactSecrets(doc.markdown)
    const markdown = clipUtf8(sanitized, 32768)
    const entity = { ...previous, summary: clipUtf8(markdown.trim(), 1536), updated_at: nextUpdatedAt(previous) }
    this.persist({ kind: 'docs', slug, entity, markdown })
    return { entity, synced_bytes: Buffer.byteLength(markdown), truncated: doc.truncated || markdown !== sanitized }
  }

  upsert(input: EntityInput): KbEntity {
    assertKind(input.kind)
    if (typeof input.name !== 'string' || !input.name.trim() || typeof input.summary !== 'string') {
      throw new Error('实体必须包含名称和摘要')
    }
    let slug = input.slug
    if (slug === undefined) {
      const readable = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
      slug = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.name) && !input.name.includes('..')
        ? input.name.toLowerCase() : (readable ? readable.slice(0, 50) + '-' : '') + createHash('sha256').update(input.name).digest('hex').slice(0, 12)
    }
    assertSafeSlug(slug)
    if (input.project_slugs !== undefined && !Array.isArray(input.project_slugs)) throw new Error('无效的项目列表')
    if (input.external_ref != null && typeof input.external_ref !== 'string') throw new Error('无效的外部引用')
    const project_slugs = [...new Set(input.project_slugs ?? [])]
    project_slugs.forEach(assertSafeSlug)
    const entries = this.list()
    const previous = entries.find(e => e.kind === input.kind && e.slug === slug)
    if (input.expected_updated_at !== undefined && (previous?.updated_at ?? null) !== input.expected_updated_at) {
      throw new Error('实体版本冲突，草稿已保留，请重新打开编辑并核对最新内容')
    }
    const entity: KbEntity = { kind: input.kind, slug, name: input.name, summary: input.summary,
      external_ref: input.external_ref ?? null, project_slugs, updated_at: nextUpdatedAt(previous) }
    if (entries.some(e => e.kind === entity.kind && e.slug !== slug && e.slug.toLowerCase() === slug.toLowerCase())) {
      throw new Error('实体 slug 仅大小写不同，在文件系统中可能冲突')
    }
    let markdown: string | undefined
    if (entity.kind === 'docs') {
      // 仅当文档绑定来源未变时保留已同步正文；改绑或清空 external_ref 时立刻失效旧正文防跨项目污染
      if (previous && (previous.external_ref?.trim() ?? '') === (entity.external_ref?.trim() ?? '')) {
        const body = this.markdownFor(previous)
        if (body !== generatedMarkdown(previous)) markdown = body
      }
    }
    this.persist({ kind: entity.kind, slug, entity, markdown })
    return entity
  }

  private persist(update: EntityUpdate) {
    writePrivateJson(this.pending, update)
    this.apply(update)
  }

  private apply(update: EntityUpdate) {
    const { kind, slug, entity } = update
    assertKind(kind)
    assertSafeSlug(slug)
    const remaining = readPrivateJson<KbEntity[]>(this.index, []).filter(e => e.kind !== kind || e.slug !== slug)
    const file = join(this.dir, kind, slug + '.md')
    let markdown = update.markdown
    if (entity) {
      markdown ??= generatedMarkdown(entity)
      mkdirSync(dirname(file), { recursive: true })
      const tmp = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(tmp, markdown, { flag: 'wx', mode: 0o600, flush: true })
        renameSync(tmp, file)
      } finally { rmSync(tmp, { force: true }) }
      remaining.unshift(entity)
    } else {
      rmSync(file, { force: true })
    }
    writePrivateJson(this.index, remaining)
    updates.emit(this.dir, { ...update, markdown })
    rmSync(this.pending)
  }

  delete(kind: EntityKind, slug: string): boolean {
    if (!this.get(kind, slug)) return false
    this.persist({ kind, slug, entity: null })
    return true
  }
}
