import { openPersonalFile, insideRoot, PersonalFileVersionError } from '../shared/personal-file.ts'
import fs from 'node:fs'
import path from 'node:path'
import { homedir, tmpdir } from 'node:os'
import type { RawRecordInput } from '../types'
import { PERSONAL_PROJECT_SLUG } from '../types'
import { parseRawJsonlLine } from '../shared/raw-line'
import { scanJsonlFileIncremental, type DiscoveredFile, type FileCursor } from './codex'
import type { ClaudeScanContext } from './claude'

function isDiscoveryError(error: unknown) {
  return ['EACCES','EPERM','ENOENT','ENOTDIR','ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')
}

export function discoverPersonalFiles(root: string, source: 'pi' | 'learning_note'): DiscoveredFile[] {
  const files: DiscoveredFile[] = []
  if (!root) return files
  // 接受系统主目录、临时目录本身的路径别名，根目录内和通往根目录的用户符号链接都不能扩大采集范围。
  const absolute = path.resolve(root)
  const base = [tmpdir(), homedir(), '/tmp', path.parse(absolute).root].find(base => insideRoot(base, absolute))!
  const walk = (dir: string, anchor?: string) => {
    try {
      if (!fs.lstatSync(dir).isDirectory()) return
      const real = fs.realpathSync(dir)
      const personalRoot = anchor ?? path.resolve(fs.realpathSync(base), path.relative(base, absolute))
      if (!insideRoot(personalRoot, real)) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const filePath = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(filePath, personalRoot)
        else if (entry.isFile() && entry.name.endsWith(source === 'pi' ? '.jsonl' : '.md')) {
          try {
            const fd = openPersonalFile(filePath, personalRoot)
            try {
              const stat = fs.fstatSync(fd)
              files.push({ source, personalRoot, filePath, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs })
            } finally { fs.closeSync(fd) }
          } catch (error) { if (!isDiscoveryError(error)) throw error }
        }
      }
    } catch (error) { if (!isDiscoveryError(error)) throw error }
  }
  walk(root)
  return files
}

export function collectPiFile(file: DiscoveredFile, ctx: ClaudeScanContext, notesRoot = '') {
  const previous = ctx.cursors.get(file.filePath)
  if (!file.personalRoot) throw new Error('缺少 pi 采集根目录')
  const changedInPlace = previous?.offset === file.size && previous.ctimeMs !== file.ctimeMs
  const cursorForScan = previous?.rejectedVersion || previous?.refreshRequested || changedInPlace ? undefined : previous
  const scan = scanJsonlFileIncremental(file.filePath, cursorForScan, { ...ctx, personalRoot: file.personalRoot })
  let sessionId = previous?.sessionId
  let cwd = previous?.cwd
  const replacing = scan.reset || !cursorForScan?.sessionId
  if (replacing) {
    if (ctx.strictBudget && !scan.eofReached && !scan.lines.length) throw new Error('pi 会话头等待完整扫描')
    let header
    try { header = JSON.parse(scan.lines.find(row => row.lineIndex === 0)?.lineText ?? '') } catch { /* 统一按文件版本退避 */ }
    if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id.trim())
      throw new PersonalFileVersionError('无效的 pi 会话头', scan.bytesRead)
    sessionId = header.id
    cwd = typeof header.cwd === 'string' ? header.cwd : null
  }
  const records: RawRecordInput[] = []
  for (const row of scan.lines) {
    if (row.lineIndex === 0) continue
    const parsed = parseRawJsonlLine('pi', row.lineText, row.lineIndex)
    if (!parsed || !sessionId) continue
    const personal = Boolean(notesRoot && cwd && path.isAbsolute(cwd) && insideRoot(notesRoot, cwd))
    records.push({ personal_root: file.personalRoot, source_kind: 'pi', session_id: sessionId, ordinal: row.lineIndex,
      project_slug: personal ? PERSONAL_PROJECT_SLUG : ctx.sink.getSessionProjectOverride('pi', sessionId) ?? ctx.resolver.resolveForCwd(cwd ?? null, sessionId),
      role: parsed.role, ts: parsed.ts || Math.trunc(file.mtimeMs), file_path: file.filePath, byte_offset: row.byteOffset,
      byte_len: row.byteLen, preview: parsed.preview, index_text: parsed.text })
  }
  const recordsIndexed = ctx.sink.upsertRawRecords(records, replacing ? { replaceFile: file.filePath } : undefined)
  const cursor: FileCursor = { source: 'pi', filePath: file.filePath, offset: scan.newOffset, firstLineHash: scan.firstLineHash,
    tailHash: scan.tailHash, mtimeMs: scan.mtimeMs, ctimeMs: file.ctimeMs, nextOrdinal: scan.nextOrdinal, awaitingNewline: scan.awaitingNewline,
    skippingOversizedLine: scan.skippingOversizedLine, sessionId, cwd }
  ctx.cursors.set(file.filePath, cursor)
  return { recordsIndexed, bytesRead: scan.bytesRead }
}
