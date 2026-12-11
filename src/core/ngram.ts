export function foldText(s: string): string {
  return s.normalize('NFKC').toLowerCase()
}

// ASCII 豁免字符与 SQLite tokenizer 一致。连接符与变体选择符保留在 emoji 序列中。
const segments = /[a-z0-9_./:#@$\-\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200d]+/gu
const narrow = /^[a-z0-9_./:#@$-]$/

function* grams(segment: string) {
  const chars = Array.from(segment)
  for (let i = 0; i < chars.length; i++) {
    const width = !narrow.test(chars[i]) || (i + 1 < chars.length && !narrow.test(chars[i + 1])) ? 2 : 3
    yield { token: chars.slice(i, i + width).join(''), partial: i + width > chars.length }
  }
}

export function buildIndexTokens(text: string): string {
  const tokens = new Set<string>()
  for (const [segment] of foldText(text).matchAll(segments)) {
    for (const { token } of grams(segment)) tokens.add(token)
  }
  return [...tokens].join(' ')
}

export function buildFtsQuery(rawQuery: string): { matchExpr: string | null; terms: string[]; rawTerms: string[] } {
  const rawTerms = rawQuery.match(/\S+/gu) ?? []
  const terms = rawTerms.flatMap(term => foldText(term).match(segments) ?? [])
  const clauses = new Set<string>()
  for (const segment of terms) {
    for (const { token, partial } of grams(segment)) {
      // 子串内部的后继字符与原文相同；末尾缺少后继时，原文同位置的 gram 一定以 token 开头。
      clauses.add('"' + token.replaceAll('"', '""') + '"' + (partial ? '*' : ''))
      if (partial) break // 更短的尾部已包含在该前缀中
    }
  }
  return { matchExpr: [...clauses].join(' ') || null, terms, rawTerms }
}

export function matchesAllTerms(docText: string, rawTerms: string[]): boolean {
  const folded = foldText(docText)
  return rawTerms.every(term => folded.includes(foldText(term)))
}

// 任一查询词没有 gram 时，OR 的候选必须包含未进倒排表的纯符号记录。
export function buildRelaxedFtsQuery(terms: string[]): string | null {
  const clauses = terms.map(term => buildFtsQuery(term).matchExpr)
  return clauses.every(Boolean) ? clauses.map(expr => '(' + expr + ')').join(' OR ') : null
}
