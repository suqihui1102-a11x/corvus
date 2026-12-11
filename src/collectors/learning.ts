import { openPersonalFile, noteSession, readNoteBytes, MAX_NOTE_BYTES, MAX_NOTE_SECTION_BYTES, PersonalFileVersionError } from '../shared/personal-file.ts'
import { closeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { PERSONAL_PROJECT_SLUG, type RawRecordInput } from '../types'
import { parseRawJsonlLine } from '../shared/raw-line'
import type { ClaudeScanContext } from './claude'
import type { DiscoveredFile } from './codex'

export function collectLearningFile(file: DiscoveredFile, ctx: ClaudeScanContext) {
  const fd = openPersonalFile(file.filePath, file.personalRoot)
  let bytes: Buffer
  try { bytes = readNoteBytes(fd, ctx.maxBytes ?? MAX_NOTE_BYTES) } finally { closeSync(fd) }
  const session = noteSession(file.filePath, bytes)
  const previous = ctx.cursors.get(file.filePath)
  let recordsIndexed = 0
  if (previous?.sessionId !== session || previous.refreshRequested) {
    const records: RawRecordInput[] = []
    let start = 0
    const flush = (end: number) => {
      if (end - start > Math.min(ctx.maxLineBytes ?? MAX_NOTE_SECTION_BYTES, MAX_NOTE_SECTION_BYTES))
        throw new PersonalFileVersionError('研读笔记段落超过字节上限', bytes.length)
      const parsed = parseRawJsonlLine('learning_note', bytes.toString('utf8', start, end), records.length)
      if (parsed) records.push({ personal_root: file.personalRoot, section_hash: createHash('sha256').update(bytes.subarray(start, end)).digest('hex'), source_kind: 'learning_note', project_slug: PERSONAL_PROJECT_SLUG, session_id: session,
        ordinal: records.length, role: parsed.role, ts: Math.trunc(file.mtimeMs), file_path: file.filePath,
        byte_offset: start, byte_len: end - start, preview: parsed.preview, index_text: parsed.text })
    }
    for (let pos = 0; pos < bytes.length;) {
      const newline = bytes.indexOf(10, pos)
      const next = newline === -1 ? bytes.length : newline + 1
      const line = bytes.toString('utf8', pos, next)
      if (!line.trim() || /^#{1,6}\s/.test(line)) {
        flush(pos)
        start = line.trim() ? pos : next
      }
      pos = next
    }
    flush(bytes.length)
    recordsIndexed = ctx.sink.upsertRawRecords(records, { replaceFile: file.filePath })
  }
  ctx.cursors.set(file.filePath, { source: 'learning_note', filePath: file.filePath, offset: bytes.length,
    mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, nextOrdinal: 0, firstLineHash: session, sessionId: session })
  return { recordsIndexed, bytesRead: bytes.length }
}
