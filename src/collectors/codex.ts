import { openPersonalFile } from '../shared/personal-file.ts'
// Codex L0 JSONL 采集器与通用 UTF-8 字节精确增量扫描器

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractCodexSessionMeta, parseCodexLine } from '../shared/raw-line'
import type { CollectorStoreSink, RawRecordInput } from '../types'
import type { ProjectResolver } from './project-resolver'

export const DEFAULT_CODEX_SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions')
export const DEFAULT_CODEX_ARCHIVED_DIR = path.join(os.homedir(), '.codex', 'archived_sessions')

const READ_CHUNK_BYTES = 256 * 1024
const SKIP_CHUNK_BYTES = 64 * 1024
export const TAIL_HASH_WINDOW_BYTES = 65536
const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024
export const HOT_HEADER_BYTES = 4096
const MAX_FIRST_LINE_HASH_BYTES = 1024 * 1024
const MAX_FIRST_LINE_TEXT_BYTES = 64 * 1024
const UPSERT_BATCH_SIZE = 200

export interface FileCursor {
  usage?: { used_tokens: number; context_window: number; ts: number }
  refreshRequested?: boolean
  rejectedVersion?: string
  ctimeMs?: number
  source: 'codex' | 'claude' | 'antigravity' | 'pi' | 'learning_note'
  filePath: string
  offset: number
  firstLineHash: string
  tailHash?: string
  mtimeMs: number
  nextOrdinal: number
  awaitingNewline?: boolean
  skippingOversizedLine?: boolean
  declaredSessionId?: string
  sessionId?: string | null
  cwd?: string | null
  projectSlug?: string | null
}

export interface ScannedJsonlLine {
  lineText: string
  byteOffset: number
  byteLen: number
  lineIndex: number
}

export interface IncrementalScanResult {
  reset: boolean
  firstLineHash: string
  tailHash: string
  mtimeMs: number
  newOffset: number
  nextOrdinal: number
  awaitingNewline: boolean
  skippingOversizedLine: boolean
  skippedOversizedLines: number
  bytesRead: number
  fileSize: number
  eofReached: boolean
  lines: ScannedJsonlLine[]
}

export interface DiscoveredFile {
  personalRoot?: string
  ctimeMs?: number
  source: 'codex' | 'claude' | 'antigravity' | 'pi' | 'learning_note'
  filePath: string
  mtimeMs: number
  size: number
  conversationId?: string
}

/** 计算 [max(0, offset - 65536), offset) 区间的 SHA-256，用于检测同长度原地覆写 */
export function computeTailHash(fd: number, offset: number): string {
  if (offset <= 0) return ''
  const start = Math.max(0, offset - TAIL_HASH_WINDOW_BYTES)
  const len = offset - start
  const buf = Buffer.allocUnsafe(len)
  let total = 0
  while (total < len) {
    const n = fs.readSync(fd, buf, total, len - total, start + total)
    if (n <= 0) break
    total += n
  }
  return crypto.createHash('sha256').update(buf.subarray(0, total)).digest('hex')
}

/** 读取文件第一行（不含 \r?\n）：仅散列首行前 1 MiB，保留文本受 MAX_FIRST_LINE_TEXT_BYTES 约束 */
export function readFirstLineInfo(fd: number, fileSize: number, limit = MAX_FIRST_LINE_HASH_BYTES): { hash: string; text: string } {
  if (fileSize <= 0) return { hash: '', text: '' }
  const hash = crypto.createHash('sha256')
  const textChunks: Buffer[] = []
  let textBytes = 0
  let pos = 0
  let pendingCr = false
  const buf = Buffer.allocUnsafe(Math.min(SKIP_CHUNK_BYTES, fileSize))

  const pushSlice = (slice: Buffer): void => {
    if (slice.length === 0) return
    hash.update(slice)
    if (textBytes < MAX_FIRST_LINE_TEXT_BYTES) {
      const keep = Math.min(slice.length, MAX_FIRST_LINE_TEXT_BYTES - textBytes)
      textChunks.push(Buffer.from(slice.subarray(0, keep)))
      textBytes += keep
    }
  }

  const end = Math.min(fileSize, MAX_FIRST_LINE_HASH_BYTES, limit)
  let foundEnd = false
  while (pos < end) {
    const toRead = Math.min(pos === 0 ? HOT_HEADER_BYTES : buf.length, end - pos)
    const n = fs.readSync(fd, buf, 0, toRead, pos)
    if (n <= 0) break
    const slice = buf.subarray(0, n)
    const nl = slice.indexOf(0x0a)
    if (nl !== -1) {
      foundEnd = true
      if (nl === 0) {
        pendingCr = false
      } else {
        if (pendingCr) {
          pushSlice(Buffer.from([0x0d]))
          pendingCr = false
        }
        const end = slice[nl - 1] === 0x0d ? nl - 1 : nl
        pushSlice(slice.subarray(0, end))
      }
      break
    }

    if (pendingCr) {
      pushSlice(Buffer.from([0x0d]))
      pendingCr = false
    }
    if (slice[slice.length - 1] === 0x0d) {
      pushSlice(slice.subarray(0, slice.length - 1))
      pendingCr = true
    } else {
      pushSlice(slice)
    }
    pos += n
  }

  if (!foundEnd && end < Math.min(fileSize, MAX_FIRST_LINE_HASH_BYTES)) throw new Error('首行超过热同步预算，留待完整扫描')
  if (pendingCr && !foundEnd) pushSlice(Buffer.from([0x0d]))
  const textBuf = textChunks.length === 1 ? textChunks[0] : Buffer.concat(textChunks)
  return { hash: hash.digest('hex'), text: textBuf.toString('utf8') }
}

/** 以固定 64 KiB 缓冲在预算内流式跳过超长行直到下一个 0x0a（\n）、预算耗尽或 EOF */
function skipToNextNewline(
  fd: number,
  startPos: number,
  fileSize: number,
  maxBytesBudget = Number.POSITIVE_INFINITY
): { foundNewline: boolean; nextOffset: number; bytesRead: number } {
  const skipBuf = Buffer.allocUnsafe(SKIP_CHUNK_BYTES)
  let pos = startPos
  let totalRead = 0
  const endLimit = Number.isFinite(maxBytesBudget)
    ? Math.min(fileSize, startPos + Math.max(0, Math.trunc(maxBytesBudget)))
    : fileSize

  while (pos < endLimit) {
    const toRead = Math.min(skipBuf.length, endLimit - pos)
    const n = fs.readSync(fd, skipBuf, 0, toRead, pos)
    if (n <= 0) break
    totalRead += n
    const nl = skipBuf.indexOf(0x0a)
    if (nl !== -1 && nl < n) {
      return {
        foundNewline: true,
        nextOffset: pos + nl + 1,
        bytesRead: totalRead
      }
    }
    pos += n
  }

  return {
    foundNewline: false,
    nextOffset: pos,
    bytesRead: totalRead
  }
}

/**
 * 基于 Buffer 的 UTF-8 字节精确增量 JSONL 扫描器：
 * - 以 0x0a 切分，严格计算每行（不含 \r?\n）的 byteOffset 与 byteLen
 * - 若文件截断、首行 hash 变化，或 mtime 变化且尾部 64 KiB 摘要变化，标记 reset=true 并从 0 全量重扫
 * - 未以换行结尾的尾部完整 JSON 消费后记录 awaitingNewline，下次遇到前导 \r?\n 时直接跳过不重复递增 lineIndex
 * - 单行超过 maxLineBytes 时以 64 KiB 缓冲流式跳过至下一 \n 或 EOF，避免游标永久卡死
 */
export function scanJsonlFileIncremental(
  filePath: string,
  cursor: FileCursor | undefined,
  options: { maxBytes?: number; maxLineBytes?: number; strictBudget?: boolean; personalRoot?: string } = {}
): IncrementalScanResult {
  const fd = options.personalRoot ? openPersonalFile(filePath, options.personalRoot) : fs.openSync(filePath, 'r')
  try {
    const stat = fs.fstatSync(fd)
    const fileSize = stat.size

    if (fileSize === 0) {
      return {
        reset: Boolean(cursor && cursor.offset > 0),
        firstLineHash: '',
        tailHash: '',
        mtimeMs: stat.mtimeMs,
        newOffset: 0,
        nextOrdinal: 0,
        awaitingNewline: false,
        skippingOversizedLine: false,
        skippedOversizedLines: 0,
        bytesRead: 0,
        fileSize: 0,
        eofReached: true,
        lines: []
      }
    }

    const { hash: firstLineHash } = readFirstLineInfo(fd, fileSize, options.strictBudget ? HOT_HEADER_BYTES : undefined)
    let needsReset = Boolean(
      cursor &&
        (fileSize < cursor.offset ||
          (cursor.firstLineHash.length > 0 && cursor.firstLineHash !== firstLineHash))
    )

    if (!needsReset && cursor && cursor.offset > 0 && stat.mtimeMs !== cursor.mtimeMs) {
      const currentTailAtCursor = computeTailHash(fd, cursor.offset)
      if (cursor.tailHash && currentTailAtCursor !== cursor.tailHash) {
        needsReset = true
      } else if (fileSize === cursor.offset) {
        return {
          reset: false,
          firstLineHash,
          tailHash: currentTailAtCursor,
          mtimeMs: stat.mtimeMs,
          newOffset: cursor.offset,
          nextOrdinal: cursor.nextOrdinal,
          awaitingNewline: Boolean(cursor.awaitingNewline),
          skippingOversizedLine: Boolean(cursor.skippingOversizedLine),
          skippedOversizedLines: 0,
          bytesRead: 0,
          fileSize,
          eofReached: true,
          lines: []
        }
      }
    }

    if (!needsReset && cursor && fileSize === cursor.offset) {
      const tailHash = cursor.tailHash || computeTailHash(fd, cursor.offset)
      return {
        reset: false,
        firstLineHash,
        tailHash,
        mtimeMs: stat.mtimeMs,
        newOffset: cursor.offset,
        nextOrdinal: cursor.nextOrdinal,
        awaitingNewline: Boolean(cursor.awaitingNewline),
        skippingOversizedLine: Boolean(cursor.skippingOversizedLine),
        skippedOversizedLines: 0,
        bytesRead: 0,
        fileSize,
        eofReached: true,
        lines: []
      }
    }

    let startOffset = needsReset ? 0 : (cursor?.offset ?? 0)
    let lineIndex = needsReset ? 0 : (cursor?.nextOrdinal ?? 0)
    let awaitingNewline = needsReset ? false : Boolean(cursor?.awaitingNewline)
    let skippingOversizedLine = needsReset ? false : Boolean(cursor?.skippingOversizedLine)
    let skippedOversizedLines = 0
    let bytesRead = 0

    const maxBytes =
      typeof options.maxBytes === 'number' && options.maxBytes > 0
        ? options.maxBytes
        : Number.POSITIVE_INFINITY
    const maxLineBytes =
      typeof options.maxLineBytes === 'number' && options.maxLineBytes > 0
        ? options.maxLineBytes
        : DEFAULT_MAX_LINE_BYTES

    // 上轮在超长行中途触及预算或 EOF：按剩余预算继续跳过直至补齐的换行符
    if (skippingOversizedLine && startOffset < fileSize) {
      const skipped = skipToNextNewline(fd, startOffset, fileSize, maxBytes)
      bytesRead += skipped.bytesRead
      startOffset = skipped.nextOffset
      if (skipped.foundNewline) {
        lineIndex += 1
        skippingOversizedLine = false
      }
    } else if (awaitingNewline && startOffset < fileSize) {
      // 上轮消费了无尾随换行的完整 JSON：跳过紧随其后的 \r\n 或 \n 且不递增 lineIndex
      const termBuf = Buffer.allocUnsafe(2)
      const termRead = fs.readSync(fd, termBuf, 0, Math.min(2, fileSize - startOffset), startOffset)
      if (termRead > 0 && termBuf[0] === 0x0a) {
        startOffset += 1
        bytesRead += 1
        awaitingNewline = false
      } else if (termRead > 0 && termBuf[0] === 0x0d) {
        if (termRead >= 2 && termBuf[1] === 0x0a) {
          startOffset += 2
          bytesRead += 2
          awaitingNewline = false
        } else if (startOffset + 1 >= fileSize) {
          startOffset += 1
          bytesRead += 1
          awaitingNewline = true
        } else {
          awaitingNewline = false
        }
      } else {
        awaitingNewline = false
      }
    }

    const remainingReadBudget = Number.isFinite(maxBytes) ? Math.max(0, maxBytes - bytesRead) : Number.POSITIVE_INFINITY
    let readLimit = Math.min(fileSize, startOffset + remainingReadBudget)
    const readBuf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, fileSize - startOffset)))

    const lines: ScannedJsonlLine[] = []
    let readPos = startOffset
    let carryParts: Buffer[] = []
    let carryLen = 0
    let carryStartOffset = startOffset
    let lastCompleteOffset = startOffset

    while (readPos < readLimit && !skippingOversizedLine) {
      const toRead = Math.min(readBuf.length, readLimit - readPos)
      const n = fs.readSync(fd, readBuf, 0, toRead, readPos)
      if (n <= 0) break

      bytesRead += n
      let chunkPos = 0
      let jumpedAfterSkip = false

      while (chunkPos < n) {
        const nl = readBuf.indexOf(0x0a, chunkPos)
        if (nl === -1 || nl >= n) {
          const segmentLen = n - chunkPos
          if (carryLen + segmentLen > maxLineBytes) {
            carryParts = []
            carryLen = 0
            const skipBudget = Number.isFinite(maxBytes) ? Math.max(0, maxBytes - bytesRead) : Number.POSITIVE_INFINITY
            const skipped = skipToNextNewline(fd, readPos + n, fileSize, skipBudget)
            bytesRead += skipped.bytesRead
            skippedOversizedLines += 1
            if (skipped.foundNewline) {
              lineIndex += 1
              lastCompleteOffset = skipped.nextOffset
              readPos = skipped.nextOffset
              skippingOversizedLine = false
            } else {
              lastCompleteOffset = skipped.nextOffset
              readPos = skipped.nextOffset
              skippingOversizedLine = true
            }
            jumpedAfterSkip = true
            break
          }

          const tail = Buffer.from(readBuf.subarray(chunkPos, n))
          if (carryLen === 0) {
            carryStartOffset = readPos + chunkPos
          }
          carryParts.push(tail)
          carryLen += tail.length
          break
        }

        const rawLineLen = carryLen + (nl - chunkPos)
        const endsWithCr =
          nl > chunkPos
            ? readBuf[nl - 1] === 0x0d
            : carryParts.length > 0 &&
              carryParts[carryParts.length - 1][carryParts[carryParts.length - 1].length - 1] === 0x0d
        const effectiveByteLen = endsWithCr ? rawLineLen - 1 : rawLineLen

        if (effectiveByteLen > maxLineBytes) {
          carryParts = []
          carryLen = 0
          skippedOversizedLines += 1
          lineIndex += 1
          lastCompleteOffset = readPos + nl + 1
          chunkPos = nl + 1
          continue
        }

        let lineBuf: Buffer
        let byteOffset: number
        if (carryLen > 0) {
          if (nl > chunkPos) {
            carryParts.push(Buffer.from(readBuf.subarray(chunkPos, nl)))
          }
          lineBuf = Buffer.concat(carryParts)
          byteOffset = carryStartOffset
          carryParts = []
          carryLen = 0
        } else {
          lineBuf = readBuf.subarray(chunkPos, nl)
          byteOffset = readPos + chunkPos
        }

        const byteLen =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
            ? lineBuf.length - 1
            : lineBuf.length

        if (byteLen > 0) {
          lines.push({
            lineText: lineBuf.subarray(0, byteLen).toString('utf8'),
            byteOffset,
            byteLen,
            lineIndex
          })
        }
        lineIndex += 1
        lastCompleteOffset = readPos + nl + 1
        chunkPos = nl + 1
      }

      if (!jumpedAfterSkip) {
        readPos += n
      }

      // 单行超过 maxBytes 但尚未触及 maxLineBytes 时继续读完当前行，超限则由上方流式跳过逻辑接管
      if (!options.strictBudget && readPos >= readLimit && lines.length === 0 && carryLen > 0 && readPos < fileSize) {
        readLimit = Math.min(fileSize, readLimit + READ_CHUNK_BYTES)
      }
    }

    const reachedEof = readPos >= fileSize
    let newOffset = lastCompleteOffset

    // 处理 EOF 时未以换行结尾的最后一行：仅当为完整合法 JSON 才消费，否则游标停在其起始字节前
    if (reachedEof && carryLen > 0) {
      const tailBuf = carryParts.length === 1 ? carryParts[0] : Buffer.concat(carryParts)
      const byteLen =
        tailBuf.length > 0 && tailBuf[tailBuf.length - 1] === 0x0d
          ? tailBuf.length - 1
          : tailBuf.length
      if (byteLen > maxLineBytes) {
        skippedOversizedLines += 1
        newOffset = fileSize
        skippingOversizedLine = true
        awaitingNewline = false
      } else if (byteLen > 0) {
        const text = tailBuf.subarray(0, byteLen).toString('utf8')
        let validJson = false
        try {
          JSON.parse(text)
          validJson = true
        } catch {
          validJson = false
        }
        if (validJson) {
          lines.push({
            lineText: text,
            byteOffset: carryStartOffset,
            byteLen,
            lineIndex
          })
          lineIndex += 1
          newOffset = carryStartOffset + tailBuf.length
          awaitingNewline = true
        } else {
          newOffset = carryStartOffset
          awaitingNewline = false
        }
      } else {
        newOffset = carryStartOffset + tailBuf.length
        awaitingNewline = false
      }
    }

    const tailHash = computeTailHash(fd, newOffset)

    return {
      reset: needsReset,
      firstLineHash,
      tailHash,
      mtimeMs: stat.mtimeMs,
      newOffset,
      nextOrdinal: lineIndex,
      awaitingNewline,
      skippingOversizedLine,
      skippedOversizedLines,
      bytesRead,
      fileSize,
      eofReached: reachedEof && newOffset >= fileSize,
      lines
    }
  } finally {
    fs.closeSync(fd)
  }
}

/** 递归扫描目录中的所有 .jsonl 文件 */
export function discoverCodexFiles(
  sessionsDir = DEFAULT_CODEX_SESSIONS_DIR,
  archivedDir = DEFAULT_CODEX_ARCHIVED_DIR
): DiscoveredFile[] {
  const results: DiscoveredFile[] = []
  const visitedDirs = new Set<string>()

  const walk = (dir: string): void => {
    const resolved = path.resolve(dir)
    if (visitedDirs.has(resolved)) return
    visitedDirs.add(resolved)

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const fullPath = path.join(resolved, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = fs.statSync(fullPath)
          results.push({
            source: 'codex',
            filePath: fullPath,
            mtimeMs: stat.mtimeMs,
            size: stat.size
          })
        } catch {
          // 文件可能在扫描间隙被移动或删除，静默跳过
        }
      }
    }
  }

  if (sessionsDir) walk(sessionsDir)
  if (archivedDir) walk(archivedDir)
  return results
}

function fallbackSessionIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, '.jsonl')
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(base)
  return uuidMatch ? uuidMatch[1] : base
}

function peekCodexHeaderMeta(filePath: string, strictBudget?: boolean): { sessionId: string | null; cwd: string | null } {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    const { text } = readFirstLineInfo(fd, stat.size, strictBudget ? HOT_HEADER_BYTES : MAX_FIRST_LINE_TEXT_BYTES)
    const meta = extractCodexSessionMeta(text)
    return {
      sessionId: meta?.session_id ?? null,
      cwd: meta?.cwd ?? null
    }
  } catch {
    return { sessionId: null, cwd: null }
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

// 完整发现和热采集共用同一排序，归档目录优先级最低，同级按绝对路径比较。
export function reserveCodexPath(owners: Map<string, string>, id: string, file: string, archivedDir: string) {
  const prior = owners.get(id)
  const archive = path.resolve(archivedDir) + path.sep
  const archived = file.startsWith(archive)
  if (!prior || (prior.startsWith(archive) === archived ? file < prior : !archived)) owners.set(id, file)
}

export function codexHeaderId(file: string): string {
  return peekCodexHeaderMeta(file).sessionId ?? fallbackSessionIdFromFilename(file)
}

function codexCopyId(id: string, file: string): string {
  return id + ':file:' + crypto.createHash('sha256').update(file).digest('hex').slice(0, 16)
}

export interface CodexScanContext {
  sink: CollectorStoreSink
  resolver: ProjectResolver
  cursors: Map<string, FileCursor>
  sessionFiles: Map<string, string>
  canonicalFiles: Map<string, string>
  archivedDir: string
  maxBytes?: number
  strictBudget?: boolean
  maxLineBytes?: number
}

export interface SingleFileCollectResult {
  recordsIndexed: number
  bytesRead: number
  cursor: FileCursor
  relocated: boolean
  reset: boolean
}

/** 增量采集单个 Codex JSONL 文件（支持归档重定位、截断重建、注入清洗与分批写入） */
export function collectCodexFile(
  file: DiscoveredFile,
  ctx: CodexScanContext
): SingleFileCollectResult {
  let existingCursor = ctx.cursors.get(file.filePath)
  let sessionId = existingCursor?.declaredSessionId ?? existingCursor?.sessionId ?? null
  let cwd = existingCursor?.cwd ?? null
  let relocated = false

  // 若是新路径（例如从 sessions/ 移至 archived_sessions/），先探测首行 session_meta 判断是否需要重定位
  if (!existingCursor) {
    const header = peekCodexHeaderMeta(file.filePath, ctx.strictBudget)
    sessionId = header.sessionId ?? fallbackSessionIdFromFilename(file.filePath)
    cwd = header.cwd

    const sessionKey = `codex:${sessionId}`
    const prevPath = ctx.sessionFiles.get(sessionKey)
    const canonical = ctx.canonicalFiles.get(sessionId)
    if ((!canonical || canonical === file.filePath || !fs.existsSync(canonical)) &&
        prevPath && prevPath !== file.filePath && !fs.existsSync(prevPath)) {
      ctx.sink.relocateSessionFile('codex', sessionId, file.filePath)
      relocated = true
      const prevCursor = ctx.cursors.get(prevPath)
      if (prevCursor) {
        existingCursor = {
          ...prevCursor,
          filePath: file.filePath
        }
        cwd = cwd ?? prevCursor.cwd ?? null
        ctx.cursors.delete(prevPath)
      }
    }
  } else if (!sessionId) {
    const header = peekCodexHeaderMeta(file.filePath, ctx.strictBudget)
    sessionId = header.sessionId ?? fallbackSessionIdFromFilename(file.filePath)
    cwd = cwd ?? header.cwd
  }

  const scan = scanJsonlFileIncremental(file.filePath, existingCursor, {
    maxBytes: ctx.maxBytes,
    strictBudget: ctx.strictBudget,
    maxLineBytes: ctx.maxLineBytes
  })

  if (scan.reset) {
    ctx.sink.deleteRawRecordsForFile(file.filePath)
    cwd = null
  }

  // 第一遍先补齐 session_id 与初始 cwd，避免首条消息早于 turn_context 时丢失项目归属
  for (const row of scan.lines) {
    const meta = extractCodexSessionMeta(row.lineText)
    if (meta) {
      if (meta.session_id) sessionId = meta.session_id
      if (!cwd && meta.cwd) cwd = meta.cwd
    }
  }

  const declared = sessionId ?? fallbackSessionIdFromFilename(file.filePath)
  const sessionKey = 'codex:' + declared
  const previous = ctx.sessionFiles.get(sessionKey)
  const reserved = ctx.canonicalFiles.get(declared)
  if (reserved && !fs.existsSync(reserved)) ctx.canonicalFiles.delete(declared)
  if (previous && previous !== file.filePath && fs.existsSync(previous)) {
    reserveCodexPath(ctx.canonicalFiles, declared, previous, ctx.archivedDir)
  }
  reserveCodexPath(ctx.canonicalFiles, declared, file.filePath, ctx.archivedDir)
  const owner = ctx.canonicalFiles.get(declared)
  const finalSessionId = owner === file.filePath ? declared : codexCopyId(declared, file.filePath)

  // 更高优先级的文件可能在热采集中才出现。先迁移旧指针，再写入规范 ID，避免覆盖同 ordinal 的记录。
  if (previous && previous !== owner && fs.existsSync(previous)) {
    const copy = codexCopyId(declared, previous)
    ctx.sink.rebindCodexFile(previous, copy)
    const cursor = ctx.cursors.get(previous)
    if (cursor) Object.assign(cursor, { sessionId: copy, declaredSessionId: declared })
    ctx.sessionFiles.set('codex:' + copy, previous)
    ctx.sessionFiles.delete(sessionKey)
  } else if (!relocated && owner === file.filePath && previous && previous !== file.filePath && !fs.existsSync(previous)) {
    ctx.sink.relocateSessionFile('codex', declared, file.filePath)
    relocated = true
    ctx.cursors.delete(previous)
  }
  if (existingCursor?.sessionId && existingCursor.sessionId !== finalSessionId) {
    ctx.sink.rebindCodexFile(file.filePath, finalSessionId)
    if (ctx.sessionFiles.get('codex:' + existingCursor.sessionId) === file.filePath) {
      ctx.sessionFiles.delete('codex:' + existingCursor.sessionId)
    }
  }
  ctx.sessionFiles.set('codex:' + finalSessionId, file.filePath)

  const overrideProject = ctx.sink.getSessionProjectOverride('codex', finalSessionId)
  const projectSlug = overrideProject ?? ctx.resolver.resolveForCwd(cwd, finalSessionId)

  let usage = scan.reset ? undefined : existingCursor?.usage
  let recordsIndexed = 0
  let batch: RawRecordInput[] = []

  const flushBatch = (): void => {
    if (batch.length === 0) return
    recordsIndexed += ctx.sink.upsertRawRecords(batch)
    batch = []
  }

  for (const row of scan.lines) {
    const meta = extractCodexSessionMeta(row.lineText)
    if (meta?.cwd) {
      cwd = meta.cwd
    }
    if (row.lineText.includes('"token_count"')) {
      try {
        const event = JSON.parse(row.lineText)
        const info = event.payload?.info
        if (event.type === 'event_msg' && event.payload?.type === 'token_count' &&
            Number.isSafeInteger(info?.last_token_usage?.total_tokens) && info.last_token_usage.total_tokens >= 0 &&
            Number.isSafeInteger(info.model_context_window) && info.model_context_window > 0)
          usage = { used_tokens: info.last_token_usage.total_tokens, context_window: info.model_context_window,
            ts: Date.parse(event.timestamp) || file.mtimeMs }
      } catch { /* 无效计量不影响正文采集。 */ }
    }
    const parsed = parseCodexLine(row.lineText, row.lineIndex)
    if (!parsed) continue

    const effectiveProject = overrideProject ?? ctx.resolver.resolveForCwd(cwd, finalSessionId) ?? projectSlug
    batch.push({
      source_kind: 'codex',
      session_id: finalSessionId,
      project_slug: effectiveProject,
      ordinal: parsed.ordinal,
      role: parsed.role,
      ts: parsed.ts || Math.trunc(file.mtimeMs),
      file_path: file.filePath,
      byte_offset: row.byteOffset,
      byte_len: row.byteLen,
      preview: parsed.preview,
      index_text: parsed.text
    })

    if (batch.length >= UPSERT_BATCH_SIZE) {
      flushBatch()
    }
  }

  flushBatch()

  if (projectSlug !== null && overrideProject === null && (scan.reset || !existingCursor?.projectSlug)) {
    ctx.sink.backfillSessionProjectIfNull?.('codex', finalSessionId, projectSlug)
  }

  const nextCursor: FileCursor = {
    ...(usage && { usage }),
    source: 'codex',
    filePath: file.filePath,
    offset: scan.newOffset,
    firstLineHash: scan.firstLineHash,
    tailHash: scan.tailHash,
    mtimeMs: scan.mtimeMs,
    nextOrdinal: scan.nextOrdinal,
    awaitingNewline: scan.awaitingNewline,
    skippingOversizedLine: scan.skippingOversizedLine,
    declaredSessionId: declared,
    sessionId: finalSessionId,
    cwd,
    projectSlug
  }
  ctx.cursors.set(file.filePath, nextCursor)

  return {
    recordsIndexed,
    bytesRead: scan.bytesRead,
    cursor: nextCursor,
    relocated,
    reset: scan.reset
  }
}
