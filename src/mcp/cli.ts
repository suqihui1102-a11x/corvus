import { randomBytes, randomInt, randomUUID, timingSafeEqual, createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const cliActions = {
  '/cli/tasks/review': 'task.review', '/cli/tasks/dispatch': 'task.dispatch',
  '/cli/candidates/accept': 'candidate.accept', '/cli/candidates/dismiss': 'candidate.dismiss',
  '/cli/delegate/apply': 'delegate.apply', '/cli/delegate/cancel': 'delegate.cancel',
  '/cli/feed/promote': 'feed.promote'
} as const
export type CliAction = typeof cliActions[keyof typeof cliActions]

export function cliToken(dataDir: string) {
  const file = join(dataDir, '.cli-token')
  // 先核验遗留文件，损坏或不可读时保留现场。每次启动用独立私有文件原子轮换。
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size !== 64 || !(stat.mode & 0o400) || !/^[0-9a-f]{64}$/.test(readFileSync(fd, 'utf8')))
      throw new Error('无效的 CLI 令牌文件')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  } finally { if (fd !== undefined) closeSync(fd) }
  const token = randomBytes(32).toString('hex')
  const tmp = file + '.' + randomUUID()
  try {
    writeFileSync(tmp, token, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
  return token
}

export function matchesBearer(token: string, header = '') {
  const digest = (s: string) => createHash('sha256').update(s).digest()
  return timingSafeEqual(digest('Bearer ' + token), digest(header))
}

interface Challenge {
  id: string; action: CliAction; target: string; identity: string; attempt: string | null
  summary: string; fingerprint: string; expires: number; code: string; revealed: boolean
}
export class CliChallenges {
  private rows = new Map<string, Challenge>()
  clear() { this.rows.clear() }
  private prune(now: number) {
    for (const [key, c] of this.rows) if (c.expires <= now) this.rows.delete(key)
  }
  issue(action: CliAction, target: string, identity: string, attempt: string | null, summary: string, fingerprint = '', now = Date.now()) {
    this.prune(now)
    for (const c of this.rows.values()) if (c.target === target && c.action === action && c.identity === identity)
      throw new Error('此操作已有待确认请求')
    if (this.rows.size >= 32) throw new Error('待确认请求已满')
    const id = randomUUID()
    this.rows.set(id, { id, action, target, identity, attempt, summary, fingerprint, expires: now + 120000,
      code: randomInt(1000000).toString().padStart(6, '0'), revealed: false })
    return { id, summary, expires_at: new Date(now + 120000).toISOString(), confirmation: '请在 Corvus 任务侧栏核对操作并领取短码' }
  }
  list(identity: string | null) {
    this.prune(Date.now())
    let bytes = 0
    return [...this.rows.values()].filter(c => c.identity === identity &&
      (bytes += Buffer.byteLength(JSON.stringify(c.summary)) + 128) <= 240 * 1024).map(({ id, summary }) => ({ id, summary }))
  }
  reveal(id: string, identity: string | null) {
    this.prune(Date.now())
    const c = this.rows.get(id)
    if (!c || c.identity !== identity) throw new Error('确认请求已失效')
    c.revealed = true
    return c.code
  }
  consume(action: CliAction, target: string, identity: string, code: unknown, now = Date.now()) {
    this.prune(now)
    const c = [...this.rows.values()].find(c => c.action === action && c.target === target && c.identity === identity && c.revealed)
    if (!c) throw new Error('没有对应的人工确认')
    this.rows.delete(c.id)
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !timingSafeEqual(Buffer.from(c.code), Buffer.from(code)))
      throw new Error('确认码无效')
    return { attempt: c.attempt, summary: c.summary, fingerprint: c.fingerprint }
  }
}
