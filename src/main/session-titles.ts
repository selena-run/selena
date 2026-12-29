// User-set custom titles for past sessions (history sidebar「重命名」). MAIN PROCESS ONLY.
//
// The SDK's on-disk session logs carry an auto-generated one-line summary we can't
// rewrite in place, so a rename is kept as a small sidecar override map
// (sessionId → title) in userData and merged OVER the SDK title when listing sessions
// (see listProjectSessions). Deleting a session also drops its override.
//
// Everything here is UNTRUSTED (renderer-supplied + user-editable on disk), so reads
// and writes coerce: bad ids/titles are dropped, never thrown.

import { mkdirSync, readFileSync } from 'node:fs'
import { createWriter } from './store-file'
import { join } from 'node:path'
import { app } from 'electron'

// Session ids are uuid-ish; this guard also blocks path-traversal via a crafted id.
const SAFE_ID = /^[A-Za-z0-9._-]+$/
const MAX_TITLE = 80

function filePath(): string {
  const dir = app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'session-titles.json')
}

// P4-2:原来 read() 每次现读盘、write() 每次同步落盘,两次调用之间没有中间态。接
// createWriter 的去抖之后,若不补一层缓存,连续两次快速调用(比如短时间内重命名/删除
// 两段不同会话)会各自现读磁盘——第二次读不到第一次还没落盘的那条,后写的会把先写的覆盖掉。
// 补的这层缓存让 read() 优先返回内存里已经合并过的最新态,createWriter 只负责把落盘这个
// 动作去抖 + 加跨实例锁,不影响"改了立刻在内存里可见"这条。
let cache: Record<string, string> | null = null
const writer = createWriter(filePath, () => cache ?? {})

function read(): Record<string, string> {
  if (cache) return cache
  try {
    const raw = JSON.parse(readFileSync(filePath(), 'utf8')) as unknown
    const out: Record<string, string> = {}
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (SAFE_ID.test(k) && typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, MAX_TITLE)
      }
    }
    cache = out
  } catch {
    cache = {}
  }
  return cache
}

function write(map: Record<string, string>): void {
  cache = map
  writer.schedule()
}

/** 测试用:丢掉内存缓存,下次 `read()` 重新读盘。 */
export function __resetSessionTitlesForTest(): void {
  cache = null
}

/** All custom titles (sessionId → title), for merging into the session list. */
export function sessionTitles(): Record<string, string> {
  return read()
}

/** Set (empty title ⇒ clear) a session's custom title. Returns the applied title, or
 *  null when cleared / the id is invalid. */
export function setSessionTitle(sessionId: string, title: string): string | null {
  if (!SAFE_ID.test(sessionId)) return null
  const map = read()
  const t = title.trim().slice(0, MAX_TITLE)
  if (t) map[sessionId] = t
  else delete map[sessionId]
  write(map)
  return t || null
}

/** Drop a session's custom title (called when the session itself is deleted). */
export function clearSessionTitle(sessionId: string): void {
  if (!SAFE_ID.test(sessionId)) return
  const map = read()
  if (sessionId in map) {
    delete map[sessionId]
    write(map)
  }
}
