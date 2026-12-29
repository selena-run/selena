// Auto-assigned + user-adjusted tags for past sessions (history classification/filter).
// MAIN PROCESS ONLY.
//
// Mirrors session-titles.ts: the SDK's on-disk session logs have no tag field, so tags
// are kept as a small sidecar map (sessionId → string[]) in userData, merged into the
// session list (see listProjectSessions) and dropped when the session is deleted. Tags
// are auto-assigned by the classifier (classify.ts) for daily-workspace sessions and can
// be adjusted by the user in the history sidebar.
//
// Everything here is UNTRUSTED (renderer-supplied + user-editable on disk), so reads and
// writes coerce: bad ids/tags are dropped, never thrown.

import { mkdirSync, readFileSync } from 'node:fs'
import { createWriter } from './store-file'
import { join } from 'node:path'
import { app } from 'electron'

// Session ids are uuid-ish; this guard also blocks path-traversal via a crafted id.
const SAFE_ID = /^[A-Za-z0-9._-]+$/
const MAX_TAGS = 6
const MAX_TAG_LEN = 16

function filePath(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'session-tags.json')
}

/** Coerce an untrusted value into a clean tag list: strings only, trimmed, de-duped,
 *  per-tag length-capped and count-capped. */
function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const t of v) {
    if (typeof t !== 'string') continue
    const s = t.trim().slice(0, MAX_TAG_LEN)
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= MAX_TAGS) break
  }
  return out
}

// P4-2:同 session-titles.ts 那条注释——原来 read()/write() 每次现读现写、无中间态,
// 接 createWriter 的去抖之后必须补一层缓存,否则连续两次快速调用(短时间内改两段不同
// 会话的 tag)会互相踩掉对方还没落盘的那次改动。
let cache: Record<string, string[]> | null = null
const writer = createWriter(filePath, () => cache ?? {})

function read(): Record<string, string[]> {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(filePath(), 'utf8')) as unknown
    const out: Record<string, string[]> = {}
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!SAFE_ID.test(k)) continue
        const tags = cleanTags(v)
        if (tags.length) out[k] = tags
      }
    }
    cache = out
  } catch {
    cache = {}
  }
  return cache
}

function write(map: Record<string, string[]>): void {
  cache = map
  writer.schedule()
}

/** 测试用:丢掉内存缓存,下次 `read()` 重新读盘。 */
export function __resetSessionTagsForTest(): void {
  cache = null
}

/** All tags (sessionId → tags), for merging into the session list. */
export function sessionTags(): Record<string, string[]> {
  return read()
}

/** Tags of one session (never throws). */
export function getSessionTags(sessionId: string): string[] {
  if (!SAFE_ID.test(sessionId)) return []
  return read()[sessionId] ?? []
}

/** Set (empty ⇒ clear) a session's tags. Returns the applied (cleaned) list. */
export function setSessionTags(sessionId: string, tags: string[]): string[] {
  if (!SAFE_ID.test(sessionId)) return []
  const map = read()
  const clean = cleanTags(tags)
  if (clean.length) map[sessionId] = clean
  else delete map[sessionId]
  write(map)
  return clean
}

/** Drop a session's tags (called when the session itself is deleted). */
export function clearSessionTags(sessionId: string): void {
  if (!SAFE_ID.test(sessionId)) return
  const map = read()
  if (sessionId in map) {
    delete map[sessionId]
    write(map)
  }
}
