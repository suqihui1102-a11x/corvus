import { PERSONAL_PROJECT_SLUG, isFeishuRef, formatEntityRef } from '../types.ts'
import type { MemoryBriefResponse, MemoryItem } from '../types.ts'
import { foldText } from './ngram.ts'
import { clipUtf8, type CorvusStore } from './store.ts'

const byteBudget = 2560
const reservedRuleBytes = 1536
const authorityWeight = { user_decided: 3, verified_result: 2, agent_reported: 1 }

function bigrams(text: string): Set<string> {
  const chars = Array.from(foldText(text).replace(/\s/gu, ''))
  if (chars.length < 2) return new Set(chars)
  const grams = new Set<string>()
  for (let i = 1; i < chars.length; i++) grams.add(chars[i - 1] + chars[i])
  return grams
}

function extractNumbers(text: string): string {
  return (foldText(text).match(/\d+(?:\.\d+)?/gu) ?? []).join(',')
}

function hasNegation(text: string): boolean {
  return /(?:禁止|不要|严禁|不能|不得|不可|勿|别|不[能要可允许该再]|\b(?:never|not|don't|cannot|no)\b)/iu.test(foldText(text))
}

function nearDuplicate(aText: string, a: Set<string>, bText: string, b: Set<string>): boolean {
  // 数值或否定条件不同的规则绝不视为重复（如“保留 7 天”与“保留 1 天”或正反约束）
  if (extractNumbers(aText) !== extractNumbers(bText)) return false
  if (hasNegation(aText) !== hasNegation(bText)) return false
  let overlap = 0
  for (const gram of a) if (b.has(gram)) overlap++
  const union = a.size + b.size - overlap
  return union === 0 || overlap / union >= 0.45
}

function quoteBacking(
  store: CorvusStore,
  item: MemoryItem,
  options?: { source_identity?: string | null; excludeFeishuQuotes?: boolean; include_personal?: boolean }
): string {
  const ref = item.source?.ref?.trim()
  const rawQuote = item.source?.quote?.trim()
  if (!ref || !rawQuote) return ''
  // Auto-L2 等后台派发简报严禁夹带飞书原话，仅保留引用句柄供按需安全回读
  if (options?.excludeFeishuQuotes && isFeishuRef(ref)) return ''
  // 仅当服务端程序化核验引语真实存在于原文件时才标为“原话”
  if (!store.verifyQuote(ref, rawQuote, item.project, options?.source_identity, item.personal_principle)) return ''
  // 只取同一行的连续原话，避免把多行拼接成看似逐字的引语。
  const firstLine = rawQuote.split(/[\r\n\u2028\u2029]/u, 1)[0]
  if (!firstLine) return ''
  const quote = Array.from(firstLine).slice(0, 80).join('')
  const ts = store.getRawRecordTimestamp(ref)
  const date = ts === undefined ? item.created_at : new Date(ts).toJSON() ?? item.created_at
  return ' — 原话：「' + quote + '」（' + date.slice(0, 10) + '）'
}

export function buildMemoryBrief(
  store: CorvusStore,
  projectSlug: string | null,
  inferred: boolean,
  options?: { source_identity?: string | null; excludeFeishuQuotes?: boolean; include_personal?: boolean }
): MemoryBriefResponse {
  const personal_principles: NonNullable<MemoryBriefResponse['personal_principles']> = []
  const counts = { decisions: 0, pitfalls: 0, outcomes: 0 }
  let markdown = projectSlug ? '# ' + projectSlug : '# 项目记忆\n未能推断当前项目，请提供 project_slug。'
  if (!projectSlug) {
    const slugs = store.listProjects(true).slice(0, 6).map(p => clipUtf8(p.slug, 255))
    if (slugs.length) markdown += '\n可选项目：' + slugs.join('、')
  }
  if (projectSlug) {
    const items = store.listMemories({ project_slug: projectSlug, source_identity: options?.source_identity ?? null }).sort((a, b) =>
      Number(b.pinned) - Number(a.pinned) || authorityWeight[b.authority] - authorityWeight[a.authority] ||
      b.updated_at.localeCompare(a.updated_at))
    const lines = items.filter(item => item.pinned && (item.kind === 'preference' || item.kind === 'fact'))
      .slice(0, 3).map(item => ({
        prefix: '\n- ' + (item.authority === 'agent_reported' ? '[待确认] ' : '') + '[' + item.kind + '] ',
        text: item.text, quote: quoteBacking(store, item, options), bytes: Buffer.byteLength(item.text)
      }))
    for (const [kind, count, max] of [['decision', 'decisions', 5], ['pitfall', 'pitfalls', 3], ['outcome', 'outcomes', 3]] as const) {
      const candidates = items.filter(item => item.kind === kind)
      const selected: Array<{ text: string; grams: Set<string> }> = []
      for (const item of candidates) {
        const grams = bigrams(item.text)
        if (selected.some(other => nearDuplicate(item.text, grams, other.text, other.grams))) continue
        // 即使待确认条目已置顶，同义的已确认结论仍优先代表这条规则。
        if (item.pinned && item.authority === 'agent_reported' && candidates.some(other =>
          other.authority !== 'agent_reported' && nearDuplicate(item.text, grams, other.text, bigrams(other.text)))) continue
        const prefix = '\n- ' + (item.authority === 'agent_reported' ? '[待确认] ' : '') + '[' + kind + '] '
        lines.push({ prefix, text: item.text, quote: quoteBacking(store, item, options), bytes: Buffer.byteLength(item.text) })
        selected.push({ text: item.text, grams })
        if (++counts[count] === max) break
      }
    }

    const available = byteBudget - Buffer.byteLength(markdown)
    const rulesBytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line.prefix + line.quote) + line.bytes, 0)
    const summary = store.getProjectSummary(projectSlug)
    const summaryBudget = available - Math.min(reservedRuleBytes, rulesBytes)
    const background = clipUtf8(summary, summaryBudget - 2)
    let remaining = available - (background ? Buffer.byteLength(background) + 2 : 0)
    for (const line of lines) remaining -= Buffer.byteLength(line.prefix)
    // 先满足短正文，再均分剩余字节给长正文；展示顺序仍按类别和优先级。
    const byLength = [...lines].sort((a, b) => a.bytes - b.bytes)
    for (const [i, line] of byLength.entries()) {
      line.text = clipUtf8(line.text, Math.floor(remaining / (lines.length - i)))
      remaining -= Buffer.byteLength(line.text)
    }
    for (const line of lines) {
      markdown += line.prefix + line.text
      const bytes = Buffer.byteLength(line.quote)
      if (bytes <= remaining) {
        markdown += line.quote
        remaining -= bytes
      }
    }
    // 规则和已选引语优先，资料块只使用剩余空间，标题之外的文档内容留给按需回读。
    let related = ''
    const labels = { docs: 'doc', people: 'person', topics: 'topic' }
    for (const entity of store.listIndexedEntities(projectSlug, 4)) {
      const name = clipUtf8(entity.name.replace(/\s+/gu, ' '), 120)
      const line = `\n- [${labels[entity.kind]}] ${name} (${formatEntityRef(entity.kind, entity.slug)})`
      const block = (related || '\n\n## 关联资料与联系人') + line
      if (Buffer.byteLength(block) <= remaining) related = block
    }
    markdown += related
    if (background) markdown += '\n\n' + background
    if (projectSlug !== PERSONAL_PROJECT_SLUG && options?.include_personal !== false) {
      const personal = store.listMemories({ project_slug: PERSONAL_PROJECT_SLUG, source_identity: options?.source_identity ?? null, personal_only: true })
        .filter(item => item.pinned || item.authority !== 'agent_reported' && ['preference','decision','pitfall'].includes(item.kind))
        .sort((a,b) => Number(b.pinned) - Number(a.pinned) || authorityWeight[b.authority] - authorityWeight[a.authority] || b.updated_at.localeCompare(a.updated_at))
      const maxCount = Math.min(5, 14 - lines.length)
      for (const item of personal) {
        if (personal_principles.length >= maxCount) break
        const line = (personal_principles.length ? '' : '\n\n## personal_principles') + '\n- ' +
          (item.authority === 'agent_reported' ? '[待确认] ' : '') + item.text
        const principle = { id: item.id, kind: item.kind, text: item.text, authority: item.authority }
        const metadataBytes = Buffer.byteLength(JSON.stringify({ personal_principles: [...personal_principles, principle] }))
        if (Buffer.byteLength(markdown + line) + metadataBytes <= byteBudget) {
          markdown += line
          personal_principles.push(principle)
        }
      }
    }
  }
  return { ...(personal_principles.length && { personal_principles }), markdown, byte_length: Buffer.byteLength(markdown), project_slug: projectSlug, inferred, counts }
}
