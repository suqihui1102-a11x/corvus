import { MAX_NOTE_SECTION_BYTES } from './personal-file.ts'
// 共享 L0 JSONL 单行解析与清洗模块
// 采集写入索引与按字节偏移回读共用同一套规则，保证 FTS5、二段精确复核、QuoteVerify 与上下文回读一致

import type { FeishuRawMessage, RawRole, SourceKind } from '../types'
import { redactFrontierTokens, redactPrivateBlocks, redactSecrets } from './redact'

export const MAX_PREVIEW_CHARS = 240
export const MAX_TOOL_OUTPUT_EDGE_CHARS = 1536

const TRUNCATION_MARKER_RE = /\n\.\.\. \[truncated \d+ chars\] \.\.\.\n/g
const REDACTION_MARKER_RE = /\[REDACTED(?:_[A-Z_]+|:private-guidance)\]/g

export interface ParsedRawLine {
  ordinal: number
  role: RawRole
  ts: number
  text: string
  preview: string
  /** 可用于 QuoteVerify 的真实原文连续分段（剔除截断提示、脱敏占位符与合成前缀） */
  verifiable_segments: string[]
  /** 飞书归档行中保存的原始项目归属，供重建索引时保留历史项目边界 */
  project_slug?: string | null
  /** 飞书原档注明的采集身份；旧记录可能缺省。 */
  source_identity?: string | null
}

export interface CodexMetaInfo {
  session_id: string | null
  cwd: string | null
  ts: number | null
}

/** 截断超长工具输出，保留首尾各 MAX_TOOL_OUTPUT_EDGE_CHARS 字符 */
export function truncateToolOutput(text: string, edgeChars = MAX_TOOL_OUTPUT_EDGE_CHARS): string {
  if (text.length <= edgeChars * 2 + 40) return text
  const head = text.slice(0, edgeChars)
  const tail = text.slice(text.length - edgeChars)
  const omitted = text.length - edgeChars * 2
  return `${head}\n... [truncated ${omitted} chars] ...\n${tail}`
}

/** 构造 ≤240 字符的单行预览（按 code point 切分，避免拆断代理对） */
export function makePreview(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const compact = redactFrontierTokens(text).replace(/\s+/g, ' ').trim()
  if (compact.length <= maxChars) return compact
  const cps = Array.from(compact)
  if (cps.length <= maxChars) return compact
  return `${cps.slice(0, maxChars - 1).join('')}…`
}

/** 将已脱敏/截断的文本拆分为不含任何合成占位符的连续原文证据片段 */
export function splitVerifiableSegments(redactedText: string): string[] {
  if (!redactedText) return []
  const chunks: string[] = []
  for (const part of redactedText.split(TRUNCATION_MARKER_RE)) {
    for (const seg of part.split(REDACTION_MARKER_RE)) {
      const trimmed = seg.trim()
      if (trimmed.length > 0) chunks.push(trimmed)
    }
  }
  return chunks
}

const TAGGED_INJECTION_BLOCKS: ReadonlyArray<RegExp> = [
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<SKILL>[\s\S]*?<\/SKILL>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi
]

const INJECTION_SPLIT_MARKER = '\u0000CORVUS_SPLIT\u0000'

/**
 * 剥离单个文本块中混入的非人类注入，并返回彼此独立的原始连续分段：
 * - 先剥离各类系统/环境/技能标签块（防止 <INSTRUCTIONS> 内示例 <USER_REQUEST> 抢先命中）
 * - 若剩余内容包含 <USER_REQUEST>...</USER_REQUEST>，仅保留其中的真实用户请求
 * - 若整块以 `# AGENTS.md instructions` 开头且无 `<INSTRUCTIONS>` 闭合标签，视为旧格式注入整块丢弃
 * - 移除中间注入标签时保留分段边界，避免非连续原文拼接后通过 QuoteVerify
 */
export function stripCodexUserInjectionsToSegments(text: string): string[] {
  if (!text) return []

  const trimmedStart = text.trimStart()
  // 旧格式 AGENTS.md 注入：以 `# AGENTS.md instructions` 起头且不含 <INSTRUCTIONS> 闭合边界，整块丢弃
  if (
    /^#\s*AGENTS\.md instructions\b/i.test(trimmedStart) &&
    !/<\/INSTRUCTIONS>/i.test(trimmedStart)
  ) {
    return []
  }

  let out = text
  if (out.includes('<')) {
    for (const re of TAGGED_INJECTION_BLOCKS) out = out.replace(re, INJECTION_SPLIT_MARKER)
  }

  // 清除剥离 <INSTRUCTIONS> 后遗留的 `# AGENTS.md instructions...` 孤立标题行
  out = out.replace(/^\s*#\s*AGENTS\.md instructions[^\n]*$/gim, INJECTION_SPLIT_MARKER)

  const segments: string[] = []
  for (const rawPart of out.split(INJECTION_SPLIT_MARKER)) {
    const cleanedPart = rawPart.replace(/\n{3,}/g, '\n\n').trim()
    if (!cleanedPart) continue
    const userReqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(cleanedPart)
    const candidate = userReqMatch ? userReqMatch[1].trim() : cleanedPart
    if (candidate) segments.push(candidate)
  }

  return segments
}

export function stripCodexUserInjections(text: string): string {
  return stripCodexUserInjectionsToSegments(text).join('\n').trim()
}

function extractCodexContentBlocks(content: unknown): string[] {
  if (typeof content === 'string') return content ? [content] : []
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item)
      continue
    }
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (typeof obj.text === 'string' && obj.text.length > 0) {
      parts.push(obj.text)
    } else if (typeof obj.content === 'string' && obj.content.length > 0) {
      parts.push(obj.content)
    }
  }
  return redactPrivateBlocks(parts)
}

// 原始块、被移除的注入以及截断窗口都是证据边界。脱敏占位符即使只露出一半也不能作证。
function parseToolOutput(blocks: string[], stripHost = false) {
  if (stripHost) {
    // 在连续原文中识别整段注入，等长遮盖使跨块标签也能投影回各自的原始块。
    let masked = blocks.join('')
    if (masked.includes('<')) {
      for (const re of TAGGED_INJECTION_BLOCKS) masked = masked.replace(re, match => '\0'.repeat(match.length))
    }
    let offset = 0
    blocks = blocks.flatMap(block => {
      const fragment = masked.slice(offset, offset + block.length)
      offset += block.length
      return fragment.split(/\0+/).flatMap(stripCodexUserInjectionsToSegments)
    })
  }
  // 用原文中不存在的空白分隔符保留边界。跨块密钥由一次脱敏完整替换，幸存的边界再还原为换行。
  let boundary = '\u2028'
  while (blocks.some(block => block.includes(boundary + '\u2029'))) boundary += boundary
  const separator = boundary + '\u2029'
  const clean = redactSecrets(blocks.map(block => block.trim()).filter(Boolean).join(separator)).split(separator)
  const joined = clean.join('\n')
  const text = truncateToolOutput(joined)
  const evidence: string[] = []
  let start = 0
  for (const block of clean) {
    const mask = (marker: string) => '\0'.repeat(marker.length)
    const trusted = block.replace(REDACTION_MARKER_RE, mask).replace(TRUNCATION_MARKER_RE, mask)
    const visible = text === joined ? [trusted] : [
      trusted.slice(0, Math.max(0, MAX_TOOL_OUTPUT_EDGE_CHARS - start)),
      trusted.slice(Math.max(0, joined.length - MAX_TOOL_OUTPUT_EDGE_CHARS - start))
    ]
    for (const part of visible) evidence.push(...part.split(/\0+/).map(s => s.trim()).filter(Boolean))
    start += block.length + 1
  }
  return { text, evidence }
}

function parseTimestampMs(raw: unknown, fallback = 0): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000)
  }
  if (typeof raw === 'string' && raw.length > 0) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/** 从 Codex JSONL 的 session_meta / turn_context 行提取会话 ID 与 cwd */
export function extractCodexSessionMeta(line: string): CodexMetaInfo | null {
  if (!line || (!line.includes('"session_meta"') && !line.includes('"turn_context"'))) return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const payload = obj.payload
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  if (obj.type === 'session_meta') {
    const sid = typeof p.session_id === 'string' ? p.session_id : typeof p.id === 'string' ? p.id : null
    const cwd = typeof p.cwd === 'string' ? p.cwd : null
    return {
      session_id: sid,
      cwd,
      ts: parseTimestampMs(obj.timestamp ?? p.timestamp, 0) || null
    }
  }
  if (obj.type === 'turn_context' && typeof p.cwd === 'string') {
    return {
      session_id: null,
      cwd: p.cwd,
      ts: parseTimestampMs(obj.timestamp, 0) || null
    }
  }
  return null
}

/** 解析单条 Codex JSONL 行；丢弃 event_msg:item_completed、reasoning、developer/system 注入等 */
export function parseCodexLine(line: string, fallbackOrdinal = 0): ParsedRawLine | null {
  if (!line || line[0] !== '{') return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }

  // 严格只索引 response_item，直接丢弃重复的 event_msg:item_completed 及 token/world_state 元事件
  if (obj.type !== 'response_item') return null
  const payload = obj.payload
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  const pType = typeof p.type === 'string' ? p.type : ''

  const ordinal =
    typeof obj.ordinal === 'number' && Number.isInteger(obj.ordinal) && obj.ordinal >= 0
      ? obj.ordinal
      : fallbackOrdinal
  const ts = parseTimestampMs(obj.timestamp, 0)

  if (pType === 'message') {
    const rawRole = typeof p.role === 'string' ? p.role : ''
    if (rawRole !== 'user' && rawRole !== 'assistant') return null
    const blocks = extractCodexContentBlocks(p.content)
    const cleanedBlocks: string[] = []
    const verifiableSegments: string[] = []
    for (const block of blocks) {
      const segs = rawRole === 'user' ? stripCodexUserInjectionsToSegments(block) : block.trim() ? [block.trim()] : []
      if (segs.length === 0) continue
      const redactedSegs = segs.map((s) => redactSecrets(s))
      cleanedBlocks.push(redactedSegs.join('\n'))
      if (rawRole === 'user') for (const seg of redactedSegs) {
        verifiableSegments.push(...splitVerifiableSegments(seg))
      }
    }
    const clean = cleanedBlocks.join('\n').trim()
    if (!clean) return null
    return {
      ordinal,
      role: rawRole,
      ts,
      text: clean,
      preview: makePreview(clean),
      verifiable_segments: rawRole === 'user' ? verifiableSegments : []
    }
  }

  if (pType === 'function_call' || pType === 'custom_tool_call') {
    const rawName = typeof p.name === 'string' ? p.name : 'tool'
    const redactedName = redactSecrets(rawName)
    const rawArgs =
      typeof p.arguments === 'string'
        ? p.arguments
        : typeof p.input === 'string'
          ? p.input
          : p.input != null
            ? JSON.stringify(p.input)
            : ''
    // 先对完整工具名与参数脱敏再截断，避免凭据跨截断边界或通过工具名残留
    const redactedArgs = rawArgs ? redactSecrets(rawArgs) : ''
    const truncatedArgs = redactedArgs ? truncateToolOutput(redactedArgs, 1024) : ''
    const summary = truncatedArgs ? `${redactedName}: ${truncatedArgs}` : redactedName
    const clean = summary.trim()
    if (!clean) return null
    return {
      ordinal,
      role: 'tool_call',
      ts,
      text: clean,
      preview: makePreview(clean),
      verifiable_segments: []
    }
  }

  if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
    const { text, evidence } = parseToolOutput(extractCodexContentBlocks(p.output))
    if (!text) return null
    return { ordinal, role: 'tool_result', ts, text, preview: makePreview(text), verifiable_segments: evidence }
  }

  return null
}

/** 解析单条 Antigravity transcript / transcript_full JSONL 行 */
export function parseAntigravityLine(line: string, fallbackOrdinal = 0, includeProjectText = false):
  (ParsedRawLine & { projectText?: string }) | null {
  if (!line || line[0] !== '{') return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }

  const source = typeof obj.source === 'string' ? obj.source : ''
  const msgType = typeof obj.type === 'string' ? obj.type : ''

  // 跳过所有系统注入消息
  if (source === 'SYSTEM' || source === 'SYSTEM_SDK' || msgType === 'SYSTEM_MESSAGE') {
    return null
  }

  const ordinal =
    typeof obj.step_index === 'number' && Number.isInteger(obj.step_index) && obj.step_index >= 0
      ? obj.step_index
      : fallbackOrdinal
  const ts = parseTimestampMs(obj.created_at ?? obj.timestamp, 0)

  let role: RawRole
  if (source === 'USER' || source === 'USER_EXPLICIT' || (!source && msgType === 'USER_INPUT')) {
    role = 'user'
  } else if (msgType === 'PLANNER_RESPONSE') {
    role = 'assistant'
  } else if (source === 'MODEL' && msgType === 'GENERIC') {
    role = 'tool_result'
  } else if (source === 'MODEL') {
    role = 'assistant'
  } else {
    return null
  }

  let projectText = ''
  const displayParts: string[] = []
  const verifiableSegments: string[] = []

  if (typeof obj.content === 'string' && obj.content.trim().length > 0) {
    const rawContent = obj.content.trim()
    const segs = role === 'user' ? stripCodexUserInjectionsToSegments(rawContent) : [rawContent]
    if (segs.length > 0) {
      const redactedSegs = segs.map((s) => redactSecrets(s))
      const joined = redactedSegs.join('\n')
      if (includeProjectText) projectText = role === 'user' ? joined : stripCodexUserInjections(joined)
      const finalContent =
        role === 'tool_result' ? truncateToolOutput(joined, MAX_TOOL_OUTPUT_EDGE_CHARS) : joined
      displayParts.push(finalContent)
      if (role === 'user') {
        for (const seg of redactedSegs) {
          verifiableSegments.push(...splitVerifiableSegments(seg))
        }
      }
    }
  }

  // 若模型响应包含 tool_calls，补充简洁调用命令行便于检索工具名与参数路径
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
    const callSummaries: string[] = []
    for (const tc of obj.tool_calls) {
      if (!tc || typeof tc !== 'object') continue
      const t = tc as Record<string, unknown>
      const rawName = typeof t.name === 'string' ? t.name : typeof t.tool_name === 'string' ? t.tool_name : ''
      const redactedName = rawName ? redactSecrets(rawName) : ''
      const argsVal = t.arguments ?? t.args ?? t.input
      const argsStr =
        typeof argsVal === 'string'
          ? argsVal
          : argsVal != null
            ? JSON.stringify(argsVal)
            : ''
      if (redactedName || argsStr) {
        const redactedArgs = argsStr ? redactSecrets(argsStr) : ''
        const truncatedArgs = redactedArgs ? truncateToolOutput(redactedArgs, 512) : ''
        const snippet = truncatedArgs ? `${redactedName}(${truncatedArgs})` : redactedName
        callSummaries.push(snippet)
      }
    }
    if (callSummaries.length > 0) {
      if (!displayParts.length) role = 'tool_call'
      displayParts.push(`[tool_calls] ${callSummaries.join('; ')}`)
    }
  }

  const text = displayParts.join('\n').trim()
  if (!text) return null

  return {
    ordinal,
    role,
    ts,
    text,
    preview: makePreview(text),
    verifiable_segments: verifiableSegments,
    ...(includeProjectText && { projectText })
  }
}

const FEISHU_META_RE = /<!--\s*corvus-feishu:(\{[\s\S]*\})\s*-->$/

/** 格式化飞书原始消息为单行可读 Markdown（尾部附带结构化注释供按字节偏移无损回读与 QuoteVerify） */
export function formatFeishuArchiveLine(meta: {
  ordinal: number
  message_id: string
  chat_id: string
  sender_id: string
  sender_name: string
  ts: number
  text: string
  project_slug?: string | null
  source_identity?: string | null
  parent_id?: string | null
  root_id?: string | null
  sender_type?: string | null
  msg_type?: string | null
  context_only?: boolean
  chat_type?: FeishuRawMessage['chat_type']
  message_position?: number | null
  thread_id?: string | null
  thread_message_position?: number | null
}): string {
  const safeSender = meta.sender_name.replace(/[\r\n*`<>]+/g, ' ').trim() || meta.sender_id || 'unknown'
  const redactedText = redactSecrets(meta.text)
  const displayOneLine = redactedText.replace(/\s+/g, ' ').trim()
  const iso = Number.isFinite(meta.ts) && meta.ts > 0 ? new Date(meta.ts).toISOString() : new Date(0).toISOString()
  const payload = JSON.stringify({
    ordinal: meta.ordinal,
    message_id: meta.message_id,
    chat_id: meta.chat_id,
    sender_id: meta.sender_id,
    sender_name: safeSender,
    ts: meta.ts,
    ...(meta.project_slug !== undefined ? { project_slug: meta.project_slug } : {}),
    ...(meta.source_identity ? { source_identity: meta.source_identity } : {}),
    ...(typeof meta.message_position === 'number' ? { message_position: meta.message_position } : {}),
    ...(meta.chat_type ? { chat_type: meta.chat_type } : {}),
    ...(meta.context_only ? { context_only: true } : {}),
    ...(meta.parent_id ? { parent_id: meta.parent_id } : {}),
    ...(meta.root_id ? { root_id: meta.root_id } : {}),
    ...(meta.sender_type ? { sender_type: meta.sender_type } : {}),
    ...(meta.msg_type ? { msg_type: meta.msg_type } : {}),
    ...(meta.thread_id ? { thread_id: meta.thread_id } : {}),
    ...(typeof meta.thread_message_position === 'number' ? { thread_message_position: meta.thread_message_position } : {}),
    text: redactedText
  }).replace(/-->/g, '--\\u003e')
  return `- [${iso}] **${safeSender}**: ${displayOneLine} <!-- corvus-feishu:${payload} -->`
}

/** 解析单行飞书归档 Markdown（优先结构化注释，兼容手工编辑的普通 Markdown 列表行） */
export function parseFeishuLine(line: string, fallbackOrdinal = 0): (ParsedRawLine & {
  message?: FeishuRawMessage
  context_only?: boolean
}) | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null

  const metaMatch = FEISHU_META_RE.exec(trimmed)
  if (metaMatch) {
    try {
      const obj = JSON.parse(metaMatch[1]) as Record<string, unknown>
      const rawText = typeof obj.text === 'string' ? obj.text : ''
      const redacted = redactSecrets(rawText).trim()
      if (!redacted) return null
      const ordinal =
        typeof obj.ordinal === 'number' && Number.isSafeInteger(obj.ordinal) && obj.ordinal >= 0
          ? obj.ordinal
          : fallbackOrdinal
      const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : 0
      const senderName =
        typeof obj.sender_name === 'string' && obj.sender_name.trim()
          ? obj.sender_name.trim()
          : typeof obj.sender_id === 'string' && obj.sender_id.trim()
            ? obj.sender_id.trim()
            : 'unknown'
      const role: RawRole = `person:${senderName}`
      const project_slug =
        obj.project_slug === null
          ? null
          : typeof obj.project_slug === 'string' && obj.project_slug.trim()
            ? obj.project_slug.trim()
            : undefined
      const stringField = (key: string) => typeof obj[key] === 'string' ? obj[key] as string : null
      const position = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) ? v : null
      const message: FeishuRawMessage | undefined = typeof obj.message_id === 'string' && typeof obj.chat_id === 'string' ? {
        message_id: obj.message_id, chat_id: obj.chat_id, chat_name: null, chat_type: obj.chat_type === 'p2p' ? 'p2p' : 'group',
        sender_type: stringField('sender_type'), sender_id: stringField('sender_id') ?? '', sender_name: senderName, ts, text: redacted, is_at_me: false,
        parent_id: stringField('parent_id'), root_id: stringField('root_id'), msg_type: stringField('msg_type'),
        thread_id: stringField('thread_id'), message_position: position(obj.message_position),
        thread_message_position: position(obj.thread_message_position)
      } : undefined
      return {
        message, source_identity: stringField('source_identity'), context_only: obj.context_only === true,
        ordinal,
        role,
        ts,
        text: redacted,
        preview: makePreview(redacted),
        verifiable_segments: splitVerifiableSegments(redacted),
        ...(project_slug !== undefined ? { project_slug } : {})
      }
    } catch {
      // 解析失败时降级按普通 Markdown 行处理
    }
  }

  const plainMatch = /^-\s+\[([^\]]+)\]\s+\*\*([^*]+)\*\*:\s*(.+)$/.exec(trimmed)
  if (!plainMatch) return null
  const tsParsed = Date.parse(plainMatch[1])
  const sender = plainMatch[2].trim() || 'unknown'
  const redacted = redactSecrets(plainMatch[3]).trim()
  if (!redacted) return null
  return {
    ordinal: fallbackOrdinal,
    role: `person:${sender}`,
    ts: Number.isFinite(tsParsed) ? tsParsed : 0,
    text: redacted,
    preview: makePreview(redacted),
    verifiable_segments: splitVerifiableSegments(redacted)
  }
}

/** 从 Claude Code JSONL 行提取会话 ID 与 cwd */
export function extractClaudeSessionMeta(line: string): CodexMetaInfo | null {
  if (!line || line[0] !== '{') return null
  if (!line.includes('"cwd"') && !line.includes('"sessionId"')) return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const sid = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : null
  const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : null
  if (!sid && !cwd) return null
  return {
    session_id: sid,
    cwd,
    ts: parseTimestampMs(obj.timestamp ?? obj.sentAtMs, 0) || null
  }
}

const SENSITIVE_OBJECT_KEY_RE =
  /(?:^|[_-])(?:pass(?:word|wd)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|auth(?:orization)?|cookie|credential)(?:$|[_-])/i

/** 递归对工具调用的结构化参数对象按字段名与字符串值脱敏，避免 JSON 引号绕过文本正则 */
function redactStructuredValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[REDACTED_DEPTH]'
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map((item) => redactStructuredValue(item, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_OBJECT_KEY_RE.test(k) && v != null && v !== '') {
        out[k] = '[REDACTED_SECRET]'
      } else {
        out[k] = redactStructuredValue(v, depth + 1)
      }
    }
    return out
  }
  return value
}

/** 解析单条 Claude Code（~/.claude/projects JSONL）日志行 */
export function parseClaudeLine(line: string, fallbackOrdinal = 0): ParsedRawLine | null {
  if (!line || line[0] !== '{') return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }

  const msgType = typeof obj.type === 'string' ? obj.type : ''
  if (msgType !== 'user' && msgType !== 'assistant') return null
  if (obj.isMeta === true) return null

  const message = obj.message
  if (!message || typeof message !== 'object') return null
  const m = message as Record<string, unknown>
  const rawRole = typeof m.role === 'string' ? m.role : msgType
  if (rawRole !== 'user' && rawRole !== 'assistant') return null

  const ordinal =
    typeof obj.ordinal === 'number' && Number.isInteger(obj.ordinal) && obj.ordinal >= 0
      ? obj.ordinal
      : fallbackOrdinal
  const ts = parseTimestampMs(obj.timestamp ?? obj.sentAtMs, 0)
  const content = m.content

  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (!trimmed) return null
    const segs = rawRole === 'user' ? stripCodexUserInjectionsToSegments(trimmed) : [trimmed]
    if (segs.length === 0) return null
    const redactedSegs = segs.map((s) => redactSecrets(s))
    const text = redactedSegs.join('\n').trim()
    if (!text) return null
    const verifiableSegments: string[] = []
    for (const seg of redactedSegs) verifiableSegments.push(...splitVerifiableSegments(seg))
    return {
      ordinal,
      role: rawRole,
      ts,
      text,
      preview: makePreview(text),
      verifiable_segments: rawRole === 'user' ? verifiableSegments : []
    }
  }

  if (!Array.isArray(content)) return null

  const textParts: string[] = []
  const toolCalls: string[] = []
  const toolResults: string[] = []
  const verifiableSegments: string[] = []

  for (const item of content) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (!trimmed) continue
      const segs = rawRole === 'user' ? stripCodexUserInjectionsToSegments(trimmed) : [trimmed]
      for (const s of segs) {
        const redacted = redactSecrets(s)
        textParts.push(redacted)
        if (rawRole === 'user') verifiableSegments.push(...splitVerifiableSegments(redacted))
      }
      continue
    }
    if (!item || typeof item !== 'object') continue
    const b = item as Record<string, unknown>
    const bType = typeof b.type === 'string' ? b.type : ''

    if (bType === 'thinking' || bType === 'redacted_thinking') continue

    if (bType === 'text' && typeof b.text === 'string' && b.text.trim()) {
      const segs = rawRole === 'user' ? stripCodexUserInjectionsToSegments(b.text.trim()) : [b.text.trim()]
      for (const s of segs) {
        const redacted = redactSecrets(s)
        textParts.push(redacted)
        if (rawRole === 'user') verifiableSegments.push(...splitVerifiableSegments(redacted))
      }
      continue
    }

    if (bType === 'tool_use') {
      const rawName = typeof b.name === 'string' ? b.name : 'tool'
      const redactedName = redactSecrets(rawName)
      const redactedInput =
        typeof b.input === 'string'
          ? redactSecrets(b.input)
          : b.input != null
            ? redactSecrets(JSON.stringify(redactStructuredValue(b.input)))
            : ''
      const truncatedInput = redactedInput ? truncateToolOutput(redactedInput, 512) : ''
      toolCalls.push(truncatedInput ? `${redactedName}(${truncatedInput})` : redactedName)
      continue
    }

    if (bType === 'tool_result') {
      const blocks = extractCodexContentBlocks(b.content)
      // 先剥离宿主注入（如 <system-reminder>），再脱敏和截断，防止宿主指令进入可核验引语分段
      const { text, evidence } = parseToolOutput(blocks, true)
      if (text) toolResults.push(text)
      verifiableSegments.push(...evidence)
    }
  }

  let role: RawRole = rawRole
  const displayParts: string[] = [...textParts]
  if (toolCalls.length > 0) {
    if (textParts.length === 0 && rawRole === 'assistant') {
      role = 'tool_call'
      displayParts.push(toolCalls.join('; '))
    } else {
      displayParts.push(`[tool_calls] ${toolCalls.join('; ')}`)
    }
  }
  if (toolResults.length > 0) {
    if (textParts.length === 0 && toolCalls.length === 0) {
      role = 'tool_result'
    }
    displayParts.push(...toolResults)
  }

  const text = displayParts.join('\n').trim()
  if (!text) return null

  return {
    ordinal,
    role,
    ts,
    text,
    preview: makePreview(text),
    verifiable_segments: verifiableSegments
  }
}

/** 从 Antigravity 行提取工作区/文件路径线索（systemOnly=true 时仅接受可信 SYSTEM_MESSAGE 头部字段） */
export function extractAntigravityPathHints(line: string, options?: { systemOnly?: boolean }): string[] {
  if (!line || line[0] !== '{') return []
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return []
  }

  const isSystemMsg = obj.source === 'SYSTEM' && obj.type === 'SYSTEM_MESSAGE'
  if (options?.systemOnly && !isSystemMsg) return []

  const hints: string[] = []
  const push = (val: unknown): void => {
    if (typeof val !== 'string') return
    const trimmed = val.trim()
    if (trimmed.length >= 2) hints.push(trimmed)
  }

  if (isSystemMsg && typeof obj.content === 'string' && obj.content.length > 0) {
    const content = obj.content
    // 仅从真实 SYSTEM_MESSAGE 中提取 Active Workspaces 与 Command Working Directory
    const cwdMatch = /Command Working Directory:\s*([^\n\r]+)/i.exec(content)
    if (cwdMatch) push(cwdMatch[1])
    const activeBlock = /Active Workspaces:\s*([\s\S]*?)(?:\n(?:Command Working Directory|Files relating|App Data Directory)|<\/user_information>|$)/i.exec(
      content
    )
    if (activeBlock) {
      for (const ln of activeBlock[1].split(/\r?\n/)) {
        const m = /^\s*-\s+((?:\/|[A-Za-z]:\\).+)$/.exec(ln)
        if (m) push(m[1])
      }
    }
  }

  if (!options?.systemOnly && Array.isArray(obj.tool_calls)) {
    const pathKeys = ['Path', 'path', 'file_path', 'DirectoryPath', 'SearchPath', 'Cwd', 'cwd', 'TargetFile', 'TargetDirectory']
    for (const tc of obj.tool_calls) {
      if (!tc || typeof tc !== 'object') continue
      const t = tc as Record<string, unknown>
      const argsVal = t.arguments ?? t.args ?? t.input
      if (argsVal && typeof argsVal === 'object' && !Array.isArray(argsVal)) {
        const rec = argsVal as Record<string, unknown>
        for (const key of pathKeys) push(rec[key])
      } else if (typeof argsVal === 'string') {
        try {
          const parsed = JSON.parse(argsVal) as Record<string, unknown>
          if (parsed && typeof parsed === 'object') {
            for (const key of pathKeys) push(parsed[key])
          }
        } catch {
          // 忽略非 JSON 参数
        }
      }
    }
  }

  return hints
}

export interface MeetingLine {
  minute_token: string
  ordinal: number
  source_identity: string
  project_slug: string | null
  title: string
  note_id: string | null
  app_link: string | null
  ts: number
  item_kind: 'summary' | 'todo'
  version_hash: string
  text: string
  todo_id?: string
  owner_id?: string | null
  owner_ids?: string[]
  owner_name?: string | null
  due_at?: string | null
  is_done?: boolean
}

export function meetingSession(identity: string, token: string) {
  return encodeURIComponent(identity) + ':' + encodeURIComponent(token)
}

export function parseMeetingLine(line: string) {
  const marker = ' <!-- corvus-meeting:'
  const start = line.lastIndexOf(marker)
  const end = line.trimEnd()
  if (start < 0 || !end.endsWith(' -->')) return null
  try {
    const m: MeetingLine = JSON.parse(end.slice(start + marker.length, -4))
    if (!m || !Number.isSafeInteger(m.ordinal) || m.ordinal < 0 || !Number.isFinite(m.ts) ||
        typeof m.source_identity !== 'string' || !m.source_identity || typeof m.minute_token !== 'string' || !m.minute_token ||
        !['summary', 'todo'].includes(m.item_kind) || typeof m.text !== 'string' || typeof m.title !== 'string' ||
        typeof m.version_hash !== 'string' || (m.item_kind === 'todo' && !m.todo_id)) return null
    const text = redactSecrets(m.text)
    const title = redactSecrets(m.title)
    const body = title ? title + '\n' + text : text
    return { meeting: m, source_identity: m.source_identity, project_slug: m.project_slug,
      ordinal: m.ordinal, ts: m.ts, role: 'person:飞书会议' as const, text: body, preview: makePreview(body),
      verifiable_segments: [...splitVerifiableSegments(title), ...splitVerifiableSegments(text)] }
  } catch { return null }
}

/** 统一的按源解析入口，供采集器与 Store 按偏移回读共用 */
export function parseRawJsonlLine(
  sourceKind: SourceKind,
  line: string,
  fallbackOrdinal = 0
): ParsedRawLine | null {
  if (sourceKind === 'pi') {
    let obj
    try { obj = JSON.parse(line) } catch { return null }
    const msg = obj?.message
    if (obj?.type !== 'message' || !msg || !['assistant', 'user'].includes(msg.role)) return null
    const blocks = Array.isArray(msg.content) ? msg.content.filter((b: { type?: string; text?: string } | null) => b?.type === 'text' && typeof b.text === 'string') : msg.content
    return parseCodexLine(JSON.stringify({ type: 'response_item', timestamp: obj.timestamp,
      payload: { type: 'message', role: msg.role, content: blocks } }), fallbackOrdinal)
  }
  if (sourceKind === 'learning_note') {
    if (Buffer.byteLength(line) > MAX_NOTE_SECTION_BYTES) return null
    const text = redactSecrets(line.trim())
    return text ? { role: 'user', ts: 0, ordinal: fallbackOrdinal, text, preview: makePreview(text),
      verifiable_segments: splitVerifiableSegments(text) } : null
  }
  if (sourceKind === 'feishu_feed') return parseFeishuLine(line, fallbackOrdinal)
  if (sourceKind === 'codex') return parseCodexLine(line, fallbackOrdinal)
  if (sourceKind === 'claude') return parseClaudeLine(line, fallbackOrdinal)
  if (sourceKind === 'antigravity') return parseAntigravityLine(line, fallbackOrdinal)
  if (sourceKind === 'feishu_meeting') return parseMeetingLine(line)
  if (sourceKind === 'feishu_msg') return parseFeishuLine(line, fallbackOrdinal)
  return null
}
