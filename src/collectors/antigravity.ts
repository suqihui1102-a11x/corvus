// Antigravity L0 transcript / transcript_full JSONL 采集器

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractAntigravityPathHints, parseAntigravityLine } from '../shared/raw-line'
import type { CollectorStoreSink, RawRecordInput } from '../types'
import {
  scanJsonlFileIncremental,
  type DiscoveredFile,
  type FileCursor,
  type SingleFileCollectResult
} from './codex'
import type { ProjectResolver } from './project-resolver'

export const DEFAULT_ANTIGRAVITY_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')

const UPSERT_BATCH_SIZE = 200

/**
 * 发现所有 Antigravity 会话日志文件：
 * - 每个 <conversation_id>/.system_generated/logs/ 优先选择 transcript_full.jsonl
 * - 不存在时回退 transcript.jsonl
 * - 同一 conversation_id 绝不同时索引两份文件
 */
export function discoverAntigravityFiles(brainDir = DEFAULT_ANTIGRAVITY_BRAIN_DIR): DiscoveredFile[] {
  const results: DiscoveredFile[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return results
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const conversationId = entry.name
    const logsDir = path.join(brainDir, conversationId, '.system_generated', 'logs')
    const fullPath = path.join(logsDir, 'transcript_full.jsonl')
    const compactPath = path.join(logsDir, 'transcript.jsonl')

    let chosenPath: string | null = null
    let chosenStat: fs.Stats | null = null

    try {
      const st = fs.statSync(fullPath)
      if (st.isFile()) {
        chosenPath = fullPath
        chosenStat = st
      }
    } catch {
      // transcript_full.jsonl 不存在，回退检查 transcript.jsonl
    }

    if (!chosenPath) {
      try {
        const st = fs.statSync(compactPath)
        if (st.isFile()) {
          chosenPath = compactPath
          chosenStat = st
        }
      } catch {
        continue
      }
    }

    if (chosenPath && chosenStat) {
      results.push({
        source: 'antigravity',
        filePath: chosenPath,
        mtimeMs: chosenStat.mtimeMs,
        size: chosenStat.size,
        conversationId
      })
    }
  }

  return results
}

function inferConversationId(file: DiscoveredFile): string {
  if (file.conversationId) return file.conversationId
  // <brain>/<conversation_id>/.system_generated/logs/transcript*.jsonl
  const logsDir = path.dirname(file.filePath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  return path.basename(convDir)
}

export interface AntigravityScanContext {
  sink: CollectorStoreSink
  resolver: ProjectResolver
  cursors: Map<string, FileCursor>
  sessionFiles: Map<string, string>
  maxBytes?: number
  strictBudget?: boolean
  maxLineBytes?: number
}

/**
 * 增量采集单个 Antigravity 会话日志：
 * - 支持从 transcript.jsonl 平滑升级到 transcript_full.jsonl（先清旧文件记录）
 * - 基于 conversation_id + step_index 去重（跨批次传 keepFirst: true 保证首见记录胜出）
 * - project_slug 允许为 null；优先手动归档覆盖，其次启发式路径匹配并回填同会话先前 null 记录
 */
export function collectAntigravityFile(
  file: DiscoveredFile,
  ctx: AntigravityScanContext
): SingleFileCollectResult {
  const conversationId = inferConversationId(file)
  const sessionKey = `antigravity:${conversationId}`
  const prevPath = ctx.sessionFiles.get(sessionKey)
  let upgradedFromOldFile = false

  const existingCursor = ctx.cursors.get(file.filePath)
  const scan = scanJsonlFileIncremental(file.filePath, existingCursor, {
    maxBytes: ctx.maxBytes,
    strictBudget: ctx.strictBudget,
    maxLineBytes: ctx.maxLineBytes
  })

  // 若同一会话从 transcript.jsonl 切换为 transcript_full.jsonl（或反之），先清旧文件记录避免残留
  if (prevPath && prevPath !== file.filePath) {
    ctx.sink.deleteRawRecordsForFile(prevPath)
    ctx.cursors.delete(prevPath)
    upgradedFromOldFile = true
  }

  if (scan.reset) {
    ctx.sink.deleteRawRecordsForFile(file.filePath)
  }

  ctx.sessionFiles.set(sessionKey, file.filePath)

  const overrideProject = ctx.sink.getSessionProjectOverride('antigravity', conversationId)
  const prevCursorProject = scan.reset ? null : (existingCursor?.projectSlug ?? null)
  let detectedProject: string | null = overrideProject ?? prevCursorProject
  let shouldBackfillNulls = false

  // 1. 优先复用 Orca agent.listSessions 已知的会话归属（零猜测）
  if (detectedProject === null) {
    const bySession = ctx.resolver.resolveBySessionId(conversationId)
    if (bySession) {
      detectedProject = bySession
      shouldBackfillNulls = true
    }
  }

  // 单次扫描内按 step_index 去重，保留首次出现的规范记录
  const seenOrdinals = new Set<number>()
  const pendingItems: Array<{ record: RawRecordInput; projectHint: string | null }> = []

  for (const row of scan.lines) {
    const parsed = parseAntigravityLine(row.lineText, row.lineIndex, detectedProject === null)
    if (!parsed) {
      // 仅从真实 SYSTEM_MESSAGE 头部提取无歧义工作区路径，绝不从任意丢弃行反推项目归属
      if (detectedProject === null) {
        const hints = extractAntigravityPathHints(row.lineText, { systemOnly: true })
        const matchedProjects = new Set<string>()
        for (const hint of hints) {
          const matched = ctx.resolver.guessProjectFromPath(hint)
          if (matched) matchedProjects.add(matched)
        }
        if (matchedProjects.size === 1) {
          detectedProject = [...matchedProjects][0]
          shouldBackfillNulls = true
        }
      }
      continue
    }
    if (seenOrdinals.has(parsed.ordinal)) continue
    seenOrdinals.add(parsed.ordinal)

    // 仅将清洗后的正文及结构化路径用于归属，原始 JSON 可能包含已剥离的注入。
    const projectHint = detectedProject === null
      ? ctx.resolver.guessProjectFromText(parsed.projectText ?? '', extractAntigravityPathHints(row.lineText))
      : null
    pendingItems.push({
      record: {
        source_kind: 'antigravity',
        session_id: conversationId,
        project_slug: detectedProject,
        ordinal: parsed.ordinal,
        role: parsed.role,
        ts: parsed.ts || Math.trunc(file.mtimeMs),
        file_path: file.filePath,
        byte_offset: row.byteOffset,
        byte_len: row.byteLen,
        preview: parsed.preview,
        index_text: parsed.text
      },
      projectHint
    })
  }

  let recordsIndexed = 0

  if (detectedProject !== null) {
    // 已有明确归属时统一赋给本批记录并按批写入，减少事务次数
    for (const item of pendingItems) {
      item.record.project_slug = detectedProject
    }
    for (let i = 0; i < pendingItems.length; i += UPSERT_BATCH_SIZE) {
      const chunk = pendingItems.slice(i, i + UPSERT_BATCH_SIZE).map((item) => item.record)
      recordsIndexed += ctx.sink.upsertRawRecords(chunk, { keepFirst: true })
    }
  } else {
    // 尚未确认归属时，先定位首条包含项目路径线索的候选并单独校验是否被 keepFirst 真正接纳，避免被拒绝的 fork 副本污染归属
    const bulkQueue: RawRecordInput[] = []
    const flushBulk = (): void => {
      for (let i = 0; i < bulkQueue.length; i += UPSERT_BATCH_SIZE) {
        const chunk = bulkQueue.slice(i, i + UPSERT_BATCH_SIZE)
        recordsIndexed += ctx.sink.upsertRawRecords(chunk, { keepFirst: true })
      }
      bulkQueue.length = 0
    }

    for (const { record: rec, projectHint: guessed } of pendingItems) {
      if (detectedProject !== null) {
        rec.project_slug = detectedProject
        bulkQueue.push(rec)
        continue
      }
      if (!guessed) {
        bulkQueue.push(rec)
        continue
      }
      flushBulk()
      rec.project_slug = guessed
      const inserted = ctx.sink.upsertRawRecords([rec], { keepFirst: true })
      recordsIndexed += inserted
      if (inserted > 0) {
        detectedProject = guessed
        shouldBackfillNulls = true
      }
    }
    flushBulk()
  }

  // 若无手动归属覆盖且本轮确定出归属项目，回填该会话此前索引为 project_slug=null 的历史行
  if (overrideProject === null && shouldBackfillNulls && detectedProject !== null) {
    ctx.sink.backfillSessionProjectIfNull?.('antigravity', conversationId, detectedProject)
  }

  const nextCursor: FileCursor = {
    source: 'antigravity',
    filePath: file.filePath,
    offset: scan.newOffset,
    firstLineHash: scan.firstLineHash,
    tailHash: scan.tailHash,
    mtimeMs: scan.mtimeMs,
    nextOrdinal: scan.nextOrdinal,
    awaitingNewline: scan.awaitingNewline,
    skippingOversizedLine: scan.skippingOversizedLine,
    sessionId: conversationId,
    projectSlug: detectedProject
  }
  ctx.cursors.set(file.filePath, nextCursor)

  return {
    recordsIndexed,
    bytesRead: scan.bytesRead,
    cursor: nextCursor,
    relocated: upgradedFromOldFile,
    reset: scan.reset
  }
}
