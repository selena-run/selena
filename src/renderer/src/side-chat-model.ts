// 「岔开问一句」(side chat)那块面板的纯逻辑 —— 拆出来只为了能不挂 DOM 地测。
// 渲染在 chat-views.tsx 的 SideChat;后端链路(IPC → 主进程 → 远程节点 → SDK askSideQuestion)
// 的头注在 shared/agent.ts 的 SideQaTurn 上。
import { SIDE_HISTORY_MAX, SIDE_RESPONSE_MAX, type SideAnswer, type SideQaTurn } from '../../shared/agent'

/**
 * 面板里的一轮。`state`:
 *  · `pending`   已发出,还没回来
 *  · `done`      答上来了(`synthetic` = CLI 自己垫的一句,不是模型答的)
 *  · `empty`     调用成功但没有回答(SDK 返回 null)—— 照实说,不画成错误也不假装答了
 *  · `error`     失败(会话没连着、节点旧、网络…),`error` 是给人看的那句
 *  · `cancelled` 人点了取消
 */
export interface SideTurn {
  /** 同时是 IPC 的 reqId 和 React key。 */
  id: string
  question: string
  state: 'pending' | 'done' | 'empty' | 'error' | 'cancelled'
  text?: string
  synthetic?: boolean
  error?: string
}

/**
 * 续问时带给 SDK 的历史:只收**模型真答上来的**那几轮(done 且不是 synthetic)。
 *
 * synthetic 不带:那是 CLI 在模型没给出东西时自己垫的话,喂回去等于让模型以为自己说过它。
 * 失败 / 取消 / 空的轮次同理 —— 模型那边根本没见过它们。
 * ⚠️ 截长度不是可选的:主进程的 coerceSideHistory 对任何一轮超长都是**整条拒**(不猜不截),
 *    一段超长回答会让之后的每一次续问都失败。所以在这儿截,截掉的是尾巴(开头才是答案)。
 * ⚠️ 只留最近 SIDE_HISTORY_MAX 轮,理由同上(超了整条拒)。
 */
export function sideHistoryOf(turns: readonly SideTurn[]): SideQaTurn[] {
  const out: SideQaTurn[] = []
  for (const t of turns) {
    if (t.state !== 'done' || t.synthetic || typeof t.text !== 'string') continue
    out.push({ question: t.question, response: t.text.slice(0, SIDE_RESPONSE_MAX) })
  }
  return out.slice(-SIDE_HISTORY_MAX)
}

/** 把 IPC 的回话落进那一轮。只改 pending 的 —— 已经落定的轮次(比如先被取消了)不再被迟到的回话覆盖。 */
export function settleSideTurn(turn: SideTurn, r: SideAnswer): SideTurn {
  if (turn.state !== 'pending') return turn
  if (!r.ok) return r.cancelled ? { ...turn, state: 'cancelled' } : { ...turn, state: 'error', error: r.error }
  if (r.text === null || !r.text.trim()) return { ...turn, state: 'empty' }
  return { ...turn, state: 'done', text: r.text, synthetic: r.synthetic }
}

/**
 * 主输入框里的 `/btw …` —— Claude Code 用户的手指记忆,在这儿改道去侧问,不发进主对话。
 * 返回 `null` = 不是这条命令;`''` = 光敲了 `/btw`(打开面板等人输入)。
 * 认的形状严格:`/btw` 后面要么什么都没有,要么是空白 —— `/btwx` 不是它。
 */
export function parseBtw(input: string): string | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/.exec(input.trim())
  if (!m) return null
  return (m[1] ?? '').trim()
}

let seq = 0
/** reqId 要过主进程的 isCorrelationId(`[A-Za-z0-9_-]{1,32}`)。 */
export function newSideReqId(): string {
  seq = (seq + 1) % 1_000_000
  return `sq${Date.now().toString(36)}${seq.toString(36)}`
}
