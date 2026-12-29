// ─────────────────────────────────────────────────────────────────────────────
// 执行节点上的会话历史:`sessions.*` 那几条 RPC 的真身。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 和本机 session-repo.ts 同一个分法:Claude Code 打头,别家(Codex、Cursor)登记进 session-store 后按 id 认领。
// 入参校验、条数上限、id 形状都在 rpc.ts 里做完了,这里收到的 `cwd` 是 realpath 过、在沙箱根内的绝对路径。
//
// ⚠️ 每条都带着 cwd,而且**只在这个项目里找**:jsonl 直接按 cwd 算目录,不像本机那样扫遍 `~/.claude/projects/*`;
//    Codex 的线程按 id 就能读到,所以多核对一次它开在哪个目录。别的项目的会话在这里等于「没有这段」。
//
// ⚠️ SDK 走**动态 import**:它在 `scripts/build-harness-node.mjs` 里是 external,靠 VM 里那份 node_modules 解析。
//    静态 import 会让整个 rpc 模块在加载期就依赖它,`fs.list` 这种毫无关系的 op 会因为 SDK 装坏而全挂。
//
// ⚠️ Claude 的历史读不到就让它抛:rpc.ts 兜底变成 `{ok:false, reason}`,控制面报「读不到」。回空数组等于替它说
//    「这个项目没聊过」。

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { forkAtPoint } from '../../fork-point'
import type { RewindPreview } from '../../../shared/agent'
import type { NodeRecentSession, NodeSessionRow } from '../../harness-fs'
import {
  extraStoreOwning,
  extraStores,
  mergedCount,
  mergedList,
  mergedMtimes,
  mergedRecentIn,
  undoRewindIn,
  type LocalSessionStore
} from '../../session-store'
import { countProjectSessions, SAFE_SESSION_ID, transcriptDirFor } from '../../transcript-dir'
import { parseTranscript } from '../../transcript-parse'
import { codexStoreReady } from './node-codex'
import { nodeCursorStore } from './node-cursor'
import { rewindDetached } from './rewind'
import { refreshClaudeLoginEnv } from './claude-login-env'

/**
 * `sessions.recent` 一次最多报几条(`sinceMs` 是 UNTRUSTED 的,给个 0 就是全部历史,每条一次 statSync)。
 * 留的是最新的那些;真撞上了会 `console.error` 喊一声。
 */
const RECENT_CAP = 5000

async function sdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  return await import('@anthropic-ai/claude-agent-sdk')
}

/**
 * 一段 Claude 会话的 jsonl。这个目录**不在沙箱根内**(节点用户的 `~/.claude/` 下),安全性由 rpc.ts 的
 * `SAFE_SESSION_ID` + `..` 检查兜:文件名是白名单字符集,拼不出穿越。
 */
const jsonlOf = (cwd: string, sessionId: string): string => join(transcriptDirFor(cwd), `${sessionId}.jsonl`)

/** 判据和本机 `transcript.ts:scanTranscriptDir` 逐条对齐(后缀、id 形状、mtime `>=`、新的在前)。 */
function recentClaude(cwd: string, sinceMs: number): NodeRecentSession[] {
  const dir = transcriptDirFor(cwd)
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return [] // 这个项目在这台机器上还没聊过
  }
  const out: NodeRecentSession[] = []
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue
    const id = f.slice(0, -6)
    // `..` 也挡:报上去的 id 会被控制面原样递回来,rpc.ts 那道闸认 `..` 就拒 ⇒ 屏幕上一句假的「读不到正文」。
    if (!SAFE_SESSION_ID.test(id) || id.includes('..')) continue
    try {
      const st = statSync(join(dir, f))
      if (st.mtimeMs >= sinceMs) out.push({ sessionId: id, mtimeMs: st.mtimeMs })
    } catch {
      /* 读不了这一份 —— 跳过它 */
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

const CLAUDE_STORE: LocalSessionStore = {
  runtime: 'claude-code',
  owns: (cwd, id) => existsSync(jsonlOf(cwd, id)),
  pathOf: jsonlOf,
  list: async (cwd, limit) => await (await sdk()).listSessions({ dir: cwd, limit }),
  info: async (cwd, id) => (await (await sdk()).getSessionInfo(id, { dir: cwd })) ?? null,
  count: (cwd) => countProjectSessions(cwd),
  transcript: async (cwd, id) => {
    let raw: string
    try {
      raw = readFileSync(jsonlOf(cwd, id), 'utf8')
    } catch {
      return null // 这台机器上没有这个 id
    }
    // **不传 saveImage**:边车图库在 mac 的 userData 下,节点这边没有。远程历史里的图退回「🖼 ×N」占位。
    return parseTranscript(raw)
  },
  remove: (cwd, id) => {
    try {
      unlinkSync(jsonlOf(cwd, id))
      return true
    } catch {
      return false
    }
  },
  mtimes: (cwd, ids) => {
    const out = new Map<string, number>()
    for (const id of ids) {
      try {
        out.set(id, statSync(jsonlOf(cwd, id)).mtimeMs)
      } catch {
        /* 还没落盘 / 读不了 —— 不给时间,界面那一格就不显示(别编一个) */
      }
    }
    return out
  },
  recentIn: recentClaude,
  // 没有「全机」这条 op:控制面按项目问,节点不替它扫没登记的目录。
  recentEverywhere: () => [],
  fork: async (cwd, id, upToMessageId, title, before) => {
    const m = await sdk()
    return await forkAtPoint({ forkSession: m.forkSession, getSessionMessages: m.getSessionMessages }, id, {
      dir: cwd,
      upToMessageId,
      before: before === true,
      title
    })
  },
  // 瘦 query,用完即 abort。永不抛,失败翻成 `error` 字段。
  rewind: (cwd, sessionId, userMessageId, dryRun) => {
    refreshClaudeLoginEnv()
    return rewindDetached({ cwd, sessionId, userMessageId, dryRun })
  }
}

/** 别家的会话库都登记好。 */
async function storesReady(): Promise<void> {
  nodeCursorStore()
  await codexStoreReady()
}

const realDir = (dir: string): string => {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}

/**
 * 这段会话归哪家管;`null` = 别家有这段,但开在别的目录。都不认就是 Claude 的。
 * jsonl 在就不惊动别家 —— 标题轮询天天问,不该为它把 codex 叫起来。
 */
export async function nodeStoreFor(cwd: string, id: string): Promise<LocalSessionStore | null> {
  if (existsSync(jsonlOf(cwd, id))) return CLAUDE_STORE
  await storesReady()
  let store = extraStoreOwning(cwd, id)
  if (!store) {
    // 索引只装了最近的一批;更早的要问一次才知道是不是它的(问到了它自己会记进索引)。
    for (const s of extraStores()) if (await s.info(cwd, id).catch(() => null)) store = s
  }
  if (!store) return CLAUDE_STORE
  const dir = store.cwdOf?.(id)
  return dir && realDir(dir) !== cwd ? null : store
}

/** 撤销一次回退(session-store 的 undoRewindIn);那几家要先登记进来。 */
export async function nodeUndoRewind(cwd: string, id: string, token: string, dryRun: boolean): Promise<RewindPreview> {
  await storesReady()
  return undoRewindIn(cwd, id, token, dryRun)
}

export async function nodeSessionList(cwd: string, limit: number): Promise<NodeSessionRow[]> {
  await storesReady()
  return await mergedList(CLAUDE_STORE, cwd, limit)
}

export async function nodeSessionCount(cwd: string): Promise<number> {
  await storesReady()
  return await mergedCount(CLAUDE_STORE, cwd)
}

export async function nodeSessionMtimes(cwd: string, ids: readonly string[]): Promise<Record<string, number>> {
  if (ids.some((id) => !existsSync(jsonlOf(cwd, id)))) await storesReady()
  return Object.fromEntries(await mergedMtimes(CLAUDE_STORE, cwd, ids))
}

export async function nodeSessionRecent(cwd: string, sinceMs: number): Promise<NodeRecentSession[]> {
  await storesReady()
  const rows = await mergedRecentIn(CLAUDE_STORE, cwd, sinceMs)
  if (rows.length <= RECENT_CAP) return rows
  // 说出口:静默截断的表现是"索引好像少了一截老会话",和"当时就没聊过"看不出区别。
  console.error(`[rpc] sessions.recent: ${cwd} 有 ${rows.length} 段落在窗口内,只报最新的 ${RECENT_CAP} 段`)
  return rows.slice(0, RECENT_CAP)
}
