import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const MAX_NOTE_BYTES = 2 * 1024 * 1024
export const MAX_NOTE_SECTION_BYTES = 64 * 1024

export class PersonalFileVersionError extends Error {
  readonly bytesRead: number
  constructor(message: string, bytesRead = 0) { super(message); this.bytesRead = bytesRead }
}

export function insideRoot(root: string, file: string) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export function openPersonalFile(file: string, root: string | null | undefined) {
  const denied = () => Object.assign(new Error('个人资料路径超出已登记的采集根目录'), { code: 'EACCES' })
  if (!root || !insideRoot(root, fs.realpathSync(file))) throw denied()
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const real = fs.realpathSync(file)
    const opened = fs.fstatSync(fd, { bigint: true })
    const stat = fs.statSync(real, { bigint: true })
    if (!insideRoot(root, real) || !opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw denied()
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

export function readNoteBytes(fd: number, limit: number) {
  const size = fs.fstatSync(fd).size
  if (size > Math.min(MAX_NOTE_BYTES, limit)) throw new PersonalFileVersionError('研读笔记超过单文件字节预算')
  const bytes = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const count = fs.readSync(fd, bytes, offset, size - offset, offset)
    if (!count) throw new Error('读取期间研读笔记已变更')
    offset += count
  }
  return bytes
}

export function noteSession(file: string, bytes: Buffer) {
  const hash = createHash('sha256').update(bytes).digest('hex')
  return createHash('sha256').update(file).update('\0').update(hash).digest('hex')
}
