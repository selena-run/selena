// 「逐块看这一轮的 diff」在渲染层的两件纯事:
//  · 主进程发来的 `turn-snapshot`(一轮首/尾的工作区快照)挂到哪条用户气泡上;
//  · 某一段对话的 diff 该拿哪两张快照比,或者为什么比不了。
//
// 快照本身怎么拍见 main/turn-snapshot.ts;事件形状见 shared/agent-events.ts 的 `turn-snapshot`。

import type { AgentEvent } from '../../shared/agent'
import type { ChatItem, TurnSnapMark, UserChatItem } from './chat-types'

type SnapEvent = Extract<AgentEvent, { kind: 'turn-snapshot' }>

function markOf(ev: SnapEvent): TurnSnapMark {
  if (ev.error) return { error: ev.error }
  return { sha: ev.sha, ...(ev.skipped ? { skipped: ev.skipped } : {}) }
}

/**
 * 把一张快照挂到用户气泡上。挂不上(找不到该挂的那条)回 `null` —— 调用方原样返回 tab,
 * 不白推一次重渲染。
 *
 * `start`:
 *  · 带 `echoId` 且本屏有那条乐观气泡 ⇒ 挂它(发话的这一屏,绝大多数情况)。
 *  · 否则落在**最后一条**用户气泡上,而且只在它还没有 start 时才挂。
 *    ⚠️ 不学 `rewindPoint` 那样"往回找最近一条没挂过的":加载进来的老会话里所有气泡都没有
 *    快照(功能上线前发的),往回找会把这一张挂到一条几天前的气泡上,那一段的 diff 就成了
 *    "几天前到现在"—— 一张看起来完全可信、实际全错的图。最后一条已经有了 ⇒ 这张就不要了,
 *    那一轮的入口显示"没拍到",比显示错的好。
 *
 * `end`:落在最后一条用户气泡上,**后来的盖掉先来的** —— 一轮中途也会冒 `busy:false`
 * (自动压缩、idle,见 chat-log 的 applyEvent),主进程每次都拍,最后那张才是收尾的样子。
 */
export function attachTurnSnap(items: readonly ChatItem[], ev: SnapEvent): ChatItem[] | null {
  const mark = markOf(ev)
  let at = -1
  if (ev.edge === 'start' && ev.echoId) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'user' && it.echoId === ev.echoId) {
        at = i
        break
      }
    }
  }
  if (at < 0) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'user') {
        at = i
        break
      }
    }
    if (at < 0) return null
    if (ev.edge === 'start' && (items[at] as UserChatItem).snap) return null
  }
  const it = items[at] as UserChatItem
  const next = items.slice()
  next[at] = ev.edge === 'start' ? { ...it, snap: mark } : { ...it, snapEnd: mark }
  return next
}

export type TurnDiffRange =
  | {
      ok: true
      from: string
      to: string
      /** 收尾那张没拍进来的未跟踪文件个数(超大 / 太多)—— 它们的改动不在这份 diff 里。 */
      skipped: number
    }
  | {
      ok: false
      /** 一句人话,原样放进界面。 */
      why: string
      /** 这一轮还在跑 —— 不是坏了,等一下就有。 */
      pending?: true
    }

/**
 * 某一段对话(`user` 开的那一段)该拿哪两张快照比。
 *
 *  · `null` = 这一段压根没有快照(功能上线前的老气泡 / 不是 git 项目)—— 入口不出现。
 *  · 起点 = 它自己的 start;终点 = 它自己的 end,没有就借下一句话的 start(两者之间什么都
 *    没发生,是同一个工作区)。
 *  · `running` 只该在"这是最后一段、而且标签正在跑"时传 true —— 中途的 end 不是收尾。
 */
export function turnDiffRange(
  user: UserChatItem,
  nextUser: UserChatItem | undefined,
  running: boolean
): TurnDiffRange | null {
  const from = user.snap
  if (!from) return null
  if (from.error || !from.sha) return { ok: false, why: `这一轮开始时没拍成快照:${from.error || '没有结果'}` }
  if (running && !nextUser) return { ok: false, why: '这一轮还在跑,跑完再看。', pending: true }
  const to = user.snapEnd ?? nextUser?.snap
  if (!to) return { ok: false, why: '这一轮结束时没拍到快照。' }
  if (to.error || !to.sha) return { ok: false, why: `这一轮结束时没拍成快照:${to.error || '没有结果'}` }
  return { ok: true, from: from.sha, to: to.sha, skipped: to.skipped ?? 0 }
}
