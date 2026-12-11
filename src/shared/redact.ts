// 常见密钥 / Token / 私钥脱敏（在 L0 索引写入与回读时统一执行）

const frontierToken = /frt_[a-f0-9]{32,}/g
export function redactFrontierTokens(text: string): string {
  return text.replace(frontierToken, '[REDACTED_TOKEN]')
}

export function privateGuidance(escapedText: string) {
  return '<corvus-private-guidance>' + escapedText + '</corvus-private-guidance>'
}

const privateGuidancePattern = /<corvus-private-guidance>[\s\S]*?(?:<\/corvus-private-guidance>|$)/g
const privateMarker = '[REDACTED:private-guidance]'

// 有些宿主把一个工具响应拆成多个文本块。先在连续原文定位标记，再分别遮盖各块，保留引语边界。
export function redactPrivateBlocks(parts: string[]): string[] {
  if (parts.length < 2) return parts
  const joined = parts.join('')
  if (!joined.includes('<corvus-private-guidance>')) return parts
  const masked = joined.replace(privateGuidancePattern, value => '\0'.repeat(value.length))
  let offset = 0
  return parts.map(part => {
    const start = offset
    offset += part.length
    return masked.slice(start, offset).replace(/\0+/g, privateMarker)
  })
}

const REDACTION_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: privateGuidancePattern, replacement: privateMarker },
  { pattern: frontierToken, replacement: '[REDACTED_TOKEN]' },
  // PEM 私钥块
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]'
  },
  // Bearer / Authorization 头
  {
    pattern: /(\bAuthorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replacement: '$1[REDACTED_TOKEN]'
  },
  {
    pattern: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{20,})/g,
    replacement: '$1[REDACTED_TOKEN]'
  },
  // OpenAI / Anthropic / GitHub / GitLab / Slack / AWS / Google API Key
  {
    pattern: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g,
    replacement: '[REDACTED_API_KEY]'
  },
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED_GH_TOKEN]'
  },
  {
    pattern: /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    replacement: '[REDACTED_SLACK_TOKEN]'
  },
  {
    pattern: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED_AWS_KEY]'
  },
  {
    pattern: /\b(AIza[0-9A-Za-z_-]{35})\b/g,
    replacement: '[REDACTED_GOOGLE_KEY]'
  },
  // 飞书应用与用户访问令牌，以及分享链接中的查询凭据
  { pattern: /\b[tu]-[A-Za-z0-9_-]{16,}/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /([?&](?:access_)?token=)[^&#\s"'<>]+/gi, replacement: '$1[REDACTED_TOKEN]' },
  { pattern: /([?&][A-Z0-9_]*(?:API_KEY|SECRET|AUTH_TOKEN|PRIVATE_TOKEN|PASSWORD)=)[^&#\s"'<>]+/gi, replacement: '$1[REDACTED_SECRET]' },
  // JWT
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]'
  },
  // 常见环境变量赋值形态（API_KEY=..., SECRET=..., TOKEN=...）
  {
    pattern: /(?<![?&])(\b(?:[A-Z0-9_]*(?:API_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_TOKEN|PASSWORD))\s*[=:]\s*["']?)([^\s"'`,;]{12,})(["']?)/gi,
    replacement: '$1[REDACTED_SECRET]$3'
  }
]

export function redactSecrets(text: string): string {
  if (!text) return text
  let out = text
  for (const rule of REDACTION_RULES) {
    out = out.replace(rule.pattern, rule.replacement)
  }
  return out
}
