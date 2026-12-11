import { createHash } from 'node:crypto'
import type { ArchivedFeishuMessage } from './archive.ts'
import type { CorvusStore } from '../core/store.ts'
import { clipUtf8 } from '../core/entities.ts'
import { redactSecrets } from '../shared/redact.ts'
import { PERSONAL_PROJECT_SLUG, type FeishuConfig } from '../types.ts'

export type Grade = 'P0' | 'P1' | 'P2'
export interface FeedAssessment {
  grade: Grade
  title: string
  estimated_minutes: number
  why_relevant: string
  summary_bullets: string[]
  needs_translation: boolean
}
export interface FeedItem extends FeedAssessment {
  id: string
  url: string
  model_grade?: Grade
  source_identity: string
  source_groups: string[]
  mention_count: number
  source_refs: string[]
  peer_comments: { speaker: string; text: string; source_ref: string }[]
  updated_at: string
}
export function extractFeedUrls(text: string): string[] {
  const result = new Set<string>()
  for (const [match] of text.matchAll(/https?:\/\/[^\s<>"'[\]，。；、【】（）]+/giu)) {
    let url: URL
    let value = match.replace(/[.,!?:;\]}]+$/, '')
    let balance = 0
    for (const ch of value) balance += ch === '(' ? 1 : ch === ')' ? -1 : 0
    while (balance < 0 && value.endsWith(')')) {
      value = value.slice(0, -1)
      balance++
    }
    try { url = new URL(value) } catch { continue }
    if (url.username || url.password || url.href.length > 2000 ||
        /\.(?:png|jpe?g|gif|webp|svg|avif|ico|bmp)$/i.test(url.pathname) ||
        /(?:^|[./_-])(?:emoji|emoticon|oauth2?|callback|login)(?:[./_-]|$)/i.test(url.hostname + url.pathname) ||
        /(?:^|\.)mmbiz\.qpic\.cn$/i.test(url.hostname) ||
        url.searchParams.has('access_token') || (url.searchParams.has('code') && url.searchParams.has('state'))) continue
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.*|spm|fbclid|gclid|from|isappinstalled|scene|clicktime)$/i.test(key)) url.searchParams.delete(key)
    }
    if (!/^#!?\/|^#.*=/.test(url.hash)) url.hash = ''
    url.pathname = url.pathname.replace(/\/+$/, '')
    url.searchParams.sort()
    result.add(url.pathname === '/' ? url.origin + url.search + url.hash : url.href)
  }
  return [...result]
}

type GradeLink = (item: FeedItem) => Promise<FeedAssessment | null>
export async function ingestFeedMention(store: CorvusStore, message: ArchivedFeishuMessage,
    adjacent: ArchivedFeishuMessage[], cfg: FeishuConfig, classify?: GradeLink, current = () => true) {
  const identity = message.source_identity
  if (!identity || message.msg_type === 'system') return
  for (const url of extractFeedUrls(message.text)) {
    if (!current()) return
    const hash = createHash('sha256').update(url).digest('hex')
    const id = 'feishu_feed:' + identity + ':' + hash
    const previous = store.feedItem(id, identity)
    const comments = new Map(previous?.peer_comments.map(c => [c.source_ref, c]))
    for (const peer of adjacent) {
      if (peer.source_identity !== identity || peer.chat_id !== message.chat_id || peer.ref === message.ref ||
          peer.msg_type === 'system' || peer.sender_type === 'app' || extractFeedUrls(peer.text).includes(url)) continue
      if ((peer.parent_id || peer.root_id || peer.thread_id) &&
          peer.parent_id !== message.message_id && peer.root_id !== message.message_id &&
          !(peer.root_id && peer.root_id === message.root_id) &&
          !(peer.thread_id && peer.thread_id === message.thread_id)) continue
      const text = clipUtf8(redactSecrets(peer.text).replace(/https?:\/\/\S+/g, '').trim(), 360)
      if (text && comments.size < 6) comments.set(peer.ref, { speaker: clipUtf8(redactSecrets(peer.sender_name || peer.sender_id), 96), text, source_ref: peer.ref })
    }
    const source_refs = [...new Set([...(previous?.source_refs ?? []), message.ref])]
    const peer_comments = [...comments.values()]
    const strong = source_refs.length >= 2 || peer_comments.some(c => c.text.length >= 16) ||
      /(^|\.)(github\.com|arxiv\.org|mp\.weixin\.qq\.com)$/.test(new URL(url).hostname) || /\/(?:docx|wiki)\//.test(new URL(url).pathname)
    const item: FeedItem = { title: clipUtf8(url, 360), url, estimated_minutes: 10, why_relevant: '群内分享', summary_bullets: [],
      needs_translation: false, ...previous, grade: previous?.grade === 'P0' ? 'P0' : previous?.model_grade === 'P2' ? 'P2' : previous?.grade === 'P1' || strong ? 'P1' : 'P2',
      id, source_identity: identity, mention_count: source_refs.length, source_refs, peer_comments,
      source_groups: [...new Set([...(previous?.source_groups ?? []), message.chat_id])],
      updated_at: new Date(Math.max(message.ts, Date.parse(previous?.updated_at ?? '') || 0)).toISOString() }
    if (!previous && classify) {
      const grade = await classify(item)
      if (!current()) return
      if (grade && ['P0','P1','P2'].includes(grade.grade) && typeof grade.title === 'string' && grade.title.trim() &&
          typeof grade.why_relevant === 'string' && Number.isFinite(grade.estimated_minutes) && Array.isArray(grade.summary_bullets) &&
          grade.summary_bullets.every(s => typeof s === 'string') && typeof grade.needs_translation === 'boolean') {
        item.title = clipUtf8(redactSecrets(grade.title), 480)
        item.estimated_minutes = Math.max(1, Math.min(480, Math.round(grade.estimated_minutes)))
        item.why_relevant = clipUtf8(redactSecrets(grade.why_relevant), 720)
        item.summary_bullets = grade.summary_bullets.slice(0, 5).map(s => clipUtf8(redactSecrets(s), 320))
        item.needs_translation = grade.needs_translation
        item.model_grade = grade.grade
        item.grade = grade.grade === 'P0' ? 'P1' : grade.grade
      }
    }
    if (store.tasks.hasItemKey(id)) item.grade = 'P0'
    if (JSON.stringify(previous) !== JSON.stringify(item)) store.saveFeed(item)
    if (item.model_grade === 'P0' && !store.tasks.hasItemKey(id) && store.tasks.learningCreatedToday(identity) < (cfg.feed_daily_p0_limit ?? 2)) promoteFeedItem(store, id, identity, cfg, 'system')
  }
}

export function promoteFeedItem(store: CorvusStore, id: string, identity: string | null, config: FeishuConfig,
    actor: 'system' | 'cli' | 'panel' = 'panel') {
  const item = store.feedItem(id, identity)
  if (!item || item.grade === 'P2') throw new Error('请选择当前账号的 P1 快报')
  return store.tasks.create({ project_slug: PERSONAL_PROJECT_SLUG, task_kind: 'learning', title: item.title,
    description: item.why_relevant, source_url: item.url, source_item_key: id, feed_item_id: id, source_kind: 'feishu_feed',
    estimated_minutes: item.estimated_minutes, source_identity: identity, source_refs: item.source_refs.slice(0, 6),
    peer_comments: item.peer_comments.map(c => c.speaker + '：' + c.text) }, actor, config.learning_ttl_days ?? 7)
}
