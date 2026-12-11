type Safety = { decision: 'allow' | 'deny' | 'ask'; reason: string; rule: string }

// 保持函数自包含，导出的 Hook 和 Worker 使用同一份可审计策略。
export function evaluateCommandSafety(command: string, workspaceRoot: string, customDeny: string[] = []): Safety {
  const deny = (rule: string, reason: string): Safety => ({ decision: 'deny', reason, rule })
  const ask: Safety = { decision: 'ask', reason: '请人工确认命令及参数', rule: 'manual' }
  if (customDeny.some(term => term && command.includes(term))) return deny('custom', '命中自定义禁用项')
  const plain = command.replace(/['"]/g, '')
  if (/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(?:--force(?:-with-lease)?\b|\s-[a-zA-Z]*f\b|\s\+\S)/.test(plain))
    return deny('force_push', '强制推送会改写远端历史')
  if (/\b(?:chmod|chown)\b[^;&|\n]*(?:\s|=)\/(?:etc|usr|bin|sbin|var|System|Library|boot|proc|sys|dev|root|private)(?:\/|\s|$)/.test(plain) ||
      /\b(?:chmod|chown)\b[^;&|\n]*\s\/(?:\s|$)/.test(plain)) return deny('system_permissions', '涉及系统路径权限')
  if (/(?:\.ssh\b|\.aws\b|\.env\b|\.npmrc\b|credentials|id_rsa|id_ed25519|\.pem\b|api[_-]?key|access[_-]?token)/i.test(plain) &&
      /\b(?:curl|wget|scp|rsync|ssh|nc|lark-cli|gh)\b/i.test(plain)) return deny('credential_transfer', '涉及凭据外传')
  if (/\bcurl\b[^;&|\n]*(?:\s(?:-X\s*|--request[ =])(?:POST|PUT|PATCH|DELETE)\b|\s(?:-d\b|-F\b|-T\b|--data\b|--form\b|--upload-file\b))/.test(plain) ||
      /\b(?:kubectl\s+(?:apply|delete|patch|replace|rollout|scale|set)|terraform\s+(?:apply|destroy)|npm\s+publish|git\s+push|gh\s+(?:pr|issue)\s+(?:comment|merge|create)|lark-cli\s+\S+\s+\+[^\s]*(?:send|reply|comment)|(?:drop|truncate)\s+(?:database|table))\b/i.test(plain))
    return deny('external_write', '涉及线上写入或对外发送')
  const root = workspaceRoot.replace(/\/+$/, '')
  const inside = (p: string) => !!root && root.startsWith('/') && !p.split('/').includes('..') &&
    !/^[~$]/.test(p) && (!p.startsWith('/') || p === root || p.startsWith(root + '/'))
  for (const match of plain.matchAll(/\brm\s+([^;&|\n]+)/g)) {
    const args = match[1].trim().split(/\s+/)
    const opts = args.filter(a => a.startsWith('-')).join('')
    if ((opts.includes('r') || opts.includes('R')) && opts.includes('f') &&
        args.some(a => !a.startsWith('-') && (!inside(a) || a === root || a === '.' || a === './' || /[$~*]/.test(a))))
      return deny('recursive_delete', '递归强删目标越界或无法限定')
  }
  if (!inside('.') || !/^[\w@%+.,:/= -]+$/.test(command)) return ask
  const words = command.trim().split(/ +/)
  if (words.some(w => !inside(w))) return ask
  const [bin, sub, ...args] = words
  const paths = (tokens: string[]) => tokens.every(w => !w.startsWith('-') && inside(w))
  let rule: string
  if (bin === 'git' && ['status','diff','log','show'].includes(sub) &&
      args.every(w => ['--short','--stat','--oneline','--cached','--staged','--','-p'].includes(w) || /^-\d+$/.test(w) || paths([w]))) rule = 'git_read'
  else if ((bin === 'cat' && words.length > 1 && paths(words.slice(1))) ||
      (bin === 'ls' && words.slice(1).every(w => /^-[alh]+$/.test(w) || paths([w]))) ||
      (['grep','rg'].includes(bin) && !!sub && words.slice(1).every(w => /^-[inwl]+$/.test(w) || w === '--files' || paths([w])))) rule = 'read'
  else return ask
  return { decision: 'allow', reason: '只读检查', rule }
}

export function renderClaudeHookScript(workspaceRoot: string) {
  const program = `const fs = require('node:fs'), path = require('node:path')
const input = JSON.parse(fs.readFileSync(0, 'utf8'))
const root = ${JSON.stringify(workspaceRoot)}
const command = input.tool_input?.command
if (input.tool_name !== 'Bash' || typeof command !== 'string') process.exit(0)
const verdict = (${evaluateCommandSafety.toString()})(command, root)
if (verdict.decision === 'allow') {
  if (!root || fs.realpathSync(input.cwd) !== fs.realpathSync(root)) process.exit(0)
  for (const arg of command.trim().split(/ +/)) {
    const p = path.resolve(root, arg)
    if (fs.existsSync(p) && path.relative(fs.realpathSync(root), fs.realpathSync(p)).split(path.sep)[0] === '..') process.exit(0)
  }
}
if (verdict.decision !== 'ask') console.log(JSON.stringify({hookSpecificOutput: {hookEventName: 'PermissionRequest',
  decision: {behavior: verdict.decision, ...(verdict.decision === 'deny' && {message: verdict.reason})}}}))`
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  return JSON.stringify({ hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [
    { type: 'command', command: 'node -e ' + quote(program) }
  ] }] } }, null, 2)
}
