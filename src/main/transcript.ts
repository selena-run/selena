// Read a PAST session's transcript (the Claude Code CLI's JSONL log) and flatten it into
// a readable TranscriptItem[] for the history browser's「继续」— so resuming a conversation
// SHOWS the prior messages, not just silently restores the model's context. MAIN PROCESS
// ONLY (filesystem, Electron 的边车图库).
//
// ⚠️ 这个文件只管**在这台 mac 上找文件**。真正的 parse 在 `./transcript-parse`,那一份是纯
//    函数、零 Electron —— 因为节点侧(colima VM 里)也要跑它:远程项目的那份 jsonl 在 VM 上,
//    只能在那边读、那边 parse,结果经隧道回来(`sessions.transcript`)。要按引擎路由的出口
//    在 `session-repo.ts`,别直接调本文件的函数(那就是原来那个"远程历史一片空白"的 bug)。
import { readFileSync, readdirSync, existsSync, unlinkSync, statSync, promises as fsp } from 'node:fs'
import { join } from 'node:path'
import type { TranscriptItem } from '../shared/agent'
import type { NodeRecentSession } from './harness-fs'
import { saveImageBytes } from './images'
import { parseTranscript } from './transcript-parse'
import { claudeHomeDir, countProjectSessions, transcriptDirFor } from './transcript-dir'

// Session ids are uuid-ish; this guard also blocks any path-traversal via the id.
const SAFE_ID = /^[A-Za-z0-9._-]+$/

/**
 * Locate <sessionId>.jsonl under ~/.claude/projects/<any>/ (encoding-independent).
 *
 * 导出是给 `session-repo.transcriptAt` 用的:它要把「这台机器上没有这个 id」和「有记录但
 * 没有可读内容」分成两句话,而 `readSessionTranscript` 对这两种都回 `[]`。
 */
export function findTranscriptPath(sessionId: string): string | null {
  if (!SAFE_ID.test(sessionId) || sessionId.includes('..')) return null
  const base = join(claudeHomeDir(), 'projects')
  let dirs: string[]
  try {
    dirs = readdirSync(base)
  } catch {
    return null
  }
  for (const d of dirs) {
    const p = join(base, d, `${sessionId}.jsonl`)
    if (existsSync(p)) return p
  }
  return null
}

// `transcriptDirFor` / `countProjectSessions` 搬去了 `./transcript-dir`(节点侧的
// `sessions.count` 要用同一份,而这个文件一路 import 到 Electron 的 app.getPath)。
// 这里原样再导出去,老调用点一行没改。
export { countProjectSessions, transcriptDirFor }

/**
 * Last-modified time (epoch ms) of specific sessions under one project — one stat each,
 * unreadable/missing ids simply absent from the map.
 *
 * Why the file's mtime and not something in our own state: `PersistedTab` carries no
 * timestamp at all (the renderer's `ChatItem`s aren't stamped either), and the transcript
 * is the thing that actually gets appended to on every turn. It's the same clock the
 * desktop history sidebar shows, so both screens can't disagree.
 */
export function sessionMtimes(cwd: string, ids: readonly string[]): Map<string, number> {
  const dir = transcriptDirFor(cwd)
  const out = new Map<string, number>()
  for (const id of ids) {
    if (!SAFE_ID.test(id) || id.includes('..')) continue
    try {
      out.set(id, statSync(join(dir, `${id}.jsonl`)).mtimeMs)
    } catch {
      /* 还没落盘 / 读不了 —— 不给时间,界面那一格就不显示(别编一个) */
    }
  }
  return out
}

/** Permanently delete a past session's JSONL log (history「删除」). Returns true if a
 *  file was actually removed. The id is validated against path-traversal (findTranscriptPath). */
export function deleteSessionFile(sessionId: string): boolean {
  const path = findTranscriptPath(sessionId)
  if (!path) return false
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Enumerate session transcripts touched since `sinceMs` (epoch ms), newest first. Walks
 * ~/.claude/projects/<any>/<sessionId>.jsonl and filters by file mtime — a cheap "what did
 * the user work on recently, across ALL projects" query (the SDK's listSessions is scoped to
 * one dir). Used by the 秘书 daily scan + the list_recent_sessions tool. Best-effort; never throws.
 *
 * ⚠️ 必须异步:他机器上几千份记录,逐个 `statSync` 一次把主进程堵 600–750ms,而 episodic 每 30 分钟
 *    就扫一趟(2026-12-29 看门狗抓到的),那段时间键盘鼠标全在排队。
 */
export async function listRecentTranscripts(sinceMs: number): Promise<NodeRecentSession[]> {
  const base = join(claudeHomeDir(), 'projects')
  let dirs: string[]
  try {
    dirs = await fsp.readdir(base)
  } catch {
    return []
  }
  const out: NodeRecentSession[] = []
  for (const d of dirs) out.push(...(await scanTranscriptDir(join(base, d), sinceMs)))
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out
}

/**
 * 同上,但**只扫一个项目**自己的那个目录 —— `session-repo.recentSessionsAt` 的本机那一支。
 *
 * 存在的理由:远程那侧只可能按项目问(节点上的 `sessions.recent` 收的就是 cwd),本机这侧
 * 得有一个同形状的对照,否则 `recentSessionsAt` 的两支返回的东西没法拿同一套测试钉住。
 */
export async function recentSessionsIn(cwd: string, sinceMs: number): Promise<NodeRecentSession[]> {
  const out = await scanTranscriptDir(transcriptDirFor(cwd), sinceMs)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out
}

/** 一次最多同时 stat 几份。线程池默认只有 4 条,再大也快不了,只会把别的异步读写挤在后面。 */
const STAT_BATCH = 32

/** 一个 `~/.claude/projects/<slug>/` 目录里 `sinceMs` 之后动过的那些(不排序)。读不了 ⇒ 空。 */
async function scanTranscriptDir(dir: string, sinceMs: number): Promise<NodeRecentSession[]> {
  let files: string[]
  try {
    files = await fsp.readdir(dir)
  } catch {
    return []
  }
  const ids: string[] = []
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue
    const id = f.slice(0, -6)
    // `..` 也挡掉(和 `findTranscriptPath` 那道闸同一个判据)。这里的目录内容是 UNTRUSTED 的
    // ——远程那侧尤其:VM 里那个目录谁都能放东西。报上去的 id 会被调用方原样递回
    // `transcriptAt`,而那一侧认 `..` 就拒 ⇒ 界面/日志上冒一句假的「读不到正文」,且水位
    // 不会推进,所以是**每一轮**都冒一次。宁可这里就不提它。
    if (!SAFE_ID.test(id) || id.includes('..')) continue
    ids.push(id)
  }
  const out: NodeRecentSession[] = []
  for (let i = 0; i < ids.length; i += STAT_BATCH) {
    const batch = ids.slice(i, i + STAT_BATCH)
    const stats = await Promise.all(batch.map((id) => fsp.stat(join(dir, `${id}.jsonl`)).catch(() => null)))
    batch.forEach((id, k) => {
      const st = stats[k] // null = 读不了,跳过
      if (st && st.mtimeMs >= sinceMs) out.push({ sessionId: id, mtimeMs: st.mtimeMs })
    })
  }
  return out
}

/**
 * `withImages` —— 要不要把提问里的图真的落盘取出来。
 *
 * **默认关**,只有历史「继续」那条路(`agent:session-transcript`)开它。理由是取图有代价
 * (base64 解码 + sha256 + 写盘),而另外两个调用方(episodic 建索引、秘书的
 * `list_recent_sessions`)只吃文本、一天要扫几十条会话 —— 给它们落一堆边车文件,只会被
 * `gcImages` 在下次启动时清掉,白写。
 *
 * 默认值选 false 而不是 true,是因为**两边的失败模式不一样**:忘了传 ⇒ 那条路上退回
 *「🖼 ×N」占位(眼睛立刻看得见);反过来忘了关 ⇒ 后台白写盘(没人看得见,慢性)。
 */
export function readSessionTranscript(sessionId: string, opts: { withImages?: boolean } = {}): TranscriptItem[] {
  const path = findTranscriptPath(sessionId)
  if (!path) return []
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  // `saveImageBytes` 只在这里注入 —— 它是 Electron 侧的东西(边车库在 userData 下),而
  // parser 要能进节点 bundle。节点侧调 parseTranscript 时不传它,远程历史里的图就退回
  //「🖼 ×N」占位:一个看得见的降级,不是静默少几轮。
  return parseTranscript(raw, opts.withImages ? { saveImage: saveImageBytes } : {})
}
