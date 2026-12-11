import { foldText } from './ngram.ts'
import type { Durability, MemoryItem } from '../types.ts'

export type AdmissionReason = 'empty_or_trivial' | 'ephemeral_process_noise' | 'exact_duplicate'
type Existing = Pick<MemoryItem, 'id' | 'status' | 'project' | 'text'>
type Input = { project_slug?: string | null; text: string; durability?: Durability; supersedes_id?: string }

const receipt = /^(?:(?:收到|好的?|明白|知道了|谢谢|辛苦了|你好|ok(?:ay)?|\+1)[\s\p{P}\p{Extended_Pictographic}\ufe0f]*)+$/u
const rule = /必须|禁止|严禁|禁用|不得|不要|不能|只能|仅支持|约定|根因|避坑|默认|上限|规则|规范|策略|口径|始终|\b(?:never|must|only)\b/u
const progress = /^(?:(?:刚才|刚刚)?改了第\s*\d+\s*行|正在(?:排查|查看)日志|先重启(?:试一下|试试)|已(?:经)?(?:拉取(?:了)?分支|提交(?:了)?代码|提交))[。.!！]?$/u

function bigrams(text: string) {
  const grams = new Set<string>()
  let previous = ''
  for (const char of text) {
    if (previous) grams.add(previous + char)
    previous = char
  }
  return grams
}

export function evaluateMemoryAdmission(input: Input, existing: Iterable<Existing> = []) {
  const text = foldText(input.text)
  const value = text.trim()
  let reason: AdmissionReason | null = null
  const similar_existing_ids: string[] = []
  if (input.durability === 'ephemeral') reason = 'ephemeral_process_noise'
  else if (!/[\p{L}\p{N}]/u.test(value.replace(/[#*0-9]\ufe0f?\u20e3/gu, '')) || receipt.test(value)) reason = 'empty_or_trivial'
  else if (!rule.test(value) && progress.test(value)) reason = 'ephemeral_process_noise'
  if (!reason && input.project_slug) {
    const query = bigrams(text)
    for (const item of existing) {
      if (item.project !== input.project_slug || item.status !== 'active') continue
      const other = foldText(item.text)
      if (other === text) {
        if (!input.supersedes_id) reason = 'exact_duplicate'
        similar_existing_ids.push(item.id)
        continue
      }
      const tokens = bigrams(other)
      let shared = 0
      for (const token of query) if (tokens.has(token)) shared++
      if (shared && shared / (query.size + tokens.size - shared) >= 0.45) similar_existing_ids.push(item.id)
    }
  }
  return { accepted: reason === null, reason, similar_existing_ids }
}

export class AdmissionRejected extends Error {
  readonly reason: AdmissionReason
  constructor(reason: AdmissionReason) {
    super('admission_rejected:' + reason)
    this.reason = reason
  }
}
