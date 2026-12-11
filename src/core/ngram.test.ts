import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import type { RawRecordInput } from '../types.ts'
import { buildFtsQuery, buildIndexTokens, foldText } from './ngram.ts'

// 原生 Node 要求扩展名；只为共享解析器已有的相对导入补全，Orca 自带解析器。
if (process.execArgv.includes('--experimental-strip-types')) registerHooks({
  resolve(id, ctx, next) { return next(id === './redact' && ctx.parentURL?.endsWith('/shared/raw-line.ts') ? './redact.ts' : id, ctx) }
})

test('混合 gram 保留宽窄边界、尾部前缀、分隔符和代理对', () => {
  assert.equal(buildIndexTokens('ab中文cd'), 'ab中 b中 中文 文c cd d')
  assert.equal(buildIndexTokens('ＡＢＣ，𠮷🚀！ＡＢＣ'), 'abc bc c 𠮷🚀 🚀')
  assert.equal(buildFtsQuery('ab').matchExpr, '"ab"*')
  assert.equal(buildFtsQuery('b中文c').matchExpr, '"b中" "中文" "文c" "c"*')
  assert.equal(buildFtsQuery('【，】').matchExpr, null)
})

test('真实 FTS5 与独立暴力扫描对照：穷举混合字母表和语料的所有连续子串', async t => {
  const { CorvusStore } = await import('./store.ts')
  const { parseRawJsonlLine } = await import('../shared/raw-line.ts')
  const dir = mkdtempSync(join(tmpdir(), 'corvus-grams-'))
  const store = new CorvusStore(dir)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const docs = [
    'abcdef', 'ab中文cd', 'xab中文y', 'ab中文cde', '阶段1测试', 'MCP协议', '中文跨界检索',
    'ＡＢＣ １２３', '，。、！？（）【】', '🚀𠮷👨‍👩‍👧‍👦🚀', 'é Ω 가나다 ひらがな 🇨🇳 👍🏽',
    'retry_budget', 'src/worker.ts', '@scope/pkg', '#ord:142', '$HOME', 'foo-bar.baz:8080',
    'abc bcd cdQ', 'a?b', '真实用户请求', 'word" OR "other', 'ŉ ＡＢ', 'İABC'
  ]
  let frontier = ['']
  for (let n = 1; n <= 4; n++) {
    frontier = frontier.flatMap(s => ['a', '中', '🚀'].map(c => s + c))
    docs.push(...frontier)
  }
  const records: RawRecordInput[] = []
  const lines: string[] = []
  const file = join(dir, 'session.jsonl')
  let offset = 0
  for (const [ordinal, expected] of docs.entries()) {
    const content = expected === '真实用户请求' ?
      '# AGENTS.md instructions for secret-path\n<INSTRUCTIONS>hiddenagent</INSTRUCTIONS>\n<environment_context>hiddenenv</environment_context>\n<SYSTEM_MESSAGE>hiddensystem</SYSTEM_MESSAGE>\n' + expected : expected
    const line = JSON.stringify({ ordinal, type: 'response_item', payload: { type: 'message', role: 'user', content } })
    const parsed = parseRawJsonlLine('codex', line, ordinal)!
    assert.equal(parsed.text, expected)
    records.push({ source_kind: 'codex', session_id: 's', project_slug: 'p', ordinal, role: parsed.role,
      ts: ordinal, file_path: file, byte_offset: offset, byte_len: Buffer.byteLength(line), preview: parsed.preview, index_text: parsed.text })
    lines.push(line)
    offset += Buffer.byteLength(line) + 1
  }
  writeFileSync(file, lines.join('\n'))
  store.upsertRawRecords(records)
  const queries = new Set(['secret-path', 'AGENTS.md', 'hiddenenv', 'hiddensystem', 'hiddenagent', '<SYSTEM_MESSAGE>',
    'ABC １２３', '阶 测', 'b中 c', 'a!b', 'abcd', 'abcde', '🚀🚀🚀🚀🚀', 'ab 中', 'src ts', 'OTP', '!!!'])
  for (const doc of docs) {
    const cps = Array.from(doc)
    for (let i = 0; i < cps.length; i++) {
      for (let end = i + 1; end <= cps.length; end++) queries.add(cps.slice(i, end).join(''))
    }
  }
  for (const query of queries) {
    const terms = query.match(/\S+/gu) ?? []
    const expected = docs.flatMap((doc, i) => terms.every(term => foldText(doc).includes(foldText(term))) ? [i] : [])
    const actual: number[] = []
    let more
    do {
      const page = store.search({ query, scope: 'l0', limit: 50, offset: actual.length })
      actual.push(...page.hits.map(h => h.ordinal!))
      more = page.has_more
      assert.ok(!more || page.hits.length > 0)
    } while (more)
    assert.deepEqual(actual.sort((a,b) => a-b), expected, JSON.stringify(query))
  }
  t.diagnostic(`${docs.length} 篇原文 × ${queries.size} 个查询，召回与精确复核均与暴力扫描一致`)
})

test('按块剥离旧版注入，保留真实 Markdown 标题；跨截断边界的凭据先脱敏', async () => {
  const { parseCodexLine } = await import('../shared/raw-line.ts')
  const parse = (payload: object) => parseCodexLine(JSON.stringify({ type: 'response_item', payload }))
  const old = '# AGENTS.md instructions for repo\n旧注入内容'
  const heading = '# My Heading\n真实正文'
  assert.equal(parse({ type: 'message', role: 'user', content: old }), null)
  for (const content of [[{ text: old }, { text: heading }], ['<INSTRUCTIONS>旧注入内容</INSTRUCTIONS>\n' + heading]]) {
    const parsed = parse({ type: 'message', role: 'user', content })!
    assert.equal(parsed.text, heading)
    assert.deepEqual(parsed.verifiable_segments, [heading])
  }
  const credential = 'sk-' + 'fake'.repeat(12)
  for (const [field, type, edge] of [['output', 'function_call_output', 1536], ['arguments', 'function_call', 1024]] as const) {
    const value = 'x'.repeat(edge - 9) + ' ' + credential + ' ' + 'z'.repeat(edge * 3)
    const parsed = parse({ type, name: 'inspect', [field]: value })!
    assert.ok(!parsed.text.includes('sk-fake'))
    assert.ok(parsed.text.includes('[truncated '))
    assert.ok(parsed.verifiable_segments.every(s => !s.includes('sk-fake')))
  }
})
