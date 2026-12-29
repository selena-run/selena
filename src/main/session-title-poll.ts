// 一段对话的「智能标题」轮询 —— **本机和远程只此一份**。
//
// 背景(E15):CLI 会给每段落盘的会话自动起一行标题(JSONL 里的 `ai-title`,`getSessionInfo().summary`
// 读得出来;还没生成时 summary 退回第一句话)。SDK 的消息流里**没有**对应的推送事件(整个 SDKMessage
// 联合翻过),只能读文件 —— 所以每轮结束后按一串先密后疏的间隔去问,问到真标题就停。
//
// ⚠️ 为什么挪到 driver 外面(2026-12-09):原来这段写在 agent.ts 里,只有**本机 driver** 跑它;
//    远程那条(节点上的 headless-query-driver)一句 `title` 都不发。远程 tab 唯一的标题来源变成了
//    渲染层「每轮结束刷一次历史列表、按 sessionId 抄真标题」那条补救(App.tsx 的 reconcile effect)——
//    而那份列表**只有桌面当前项目**的会话。于是桌面停在别的项目时,远程项目的对话永远拿不到标题:
//    手机列表退到第一句话、会话页退到「新对话」(用户实测)。
//    现在挂在 ipc-context 的 onEvent 包装层上,认的是 driver 都会发的两种事件(`session` / `busy:false`),
//    读走 `sessionInfoAt` —— 它按项目路径分流到真正跑这段会话的那台机器。
//
// 为什么先密后疏:标题通常一两秒就落盘(交互式 CLI 里就是这么快),偶尔 10 秒以上。每一档只是一次
// 本地文件读(远程是一次 RPC,`ifLive` 不叫醒睡着的引擎)。新一轮开始就作废旧的那串(代数计数),
// 后面的轮次可能改标题(last-wins),`lastTitle` 负责只在变了时才发。

import type { AgentEvent } from '../shared/agent'

export const TITLE_POLL_DELAYS_MS = [600, 900, 1_200, 1_800, 2_500, 4_000, 6_000, 10_000, 18_000, 30_000, 45_000, 60_000] as const

export interface TitleInfo {
  summary?: string
  firstPrompt?: string
}

export interface TitlePollerDeps {
  /** 读那段会话的元数据。抛 / 回 null 都当"这一档没问到",接着下一档。 */
  read: (sessionId: string) => Promise<TitleInfo | null>
  /** 问到一个新的真标题。 */
  emit: (title: string) => void
  /**
   * 这段会话还是不是这个 tab 的那一段。false ⇒ 整串作废,一个字都不发。
   * 不查的话:会话被拆掉、同一个 tab 又开了一段新的,旧那串的标题会落到新对话头上。
   */
  isCurrent: () => boolean
  delays?: readonly number[]
  setTimer?: (fn: () => void, ms: number) => unknown
}

export interface TitlePoller {
  /** 喂 driver 发出来的每一条事件(只认 `session` 和 `busy:false`)。 */
  onEvent(ev: AgentEvent): void
}

export function createTitlePoller(deps: TitlePollerDeps): TitlePoller {
  const delays = deps.delays ?? TITLE_POLL_DELAYS_MS
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  let sessionId: string | null = null
  let lastTitle = ''
  let gen = 0

  const start = (): void => {
    const my = ++gen
    const attempt = (i: number): void => {
      if (i >= delays.length) return
      setTimer(() => {
        if (my !== gen || !deps.isCurrent()) return
        const sid = sessionId
        // 还没拿到 session id(一句都没跑到 init)⇒ 下一档再看,别整串放弃 ——
        // `session` 事件一到会重开一串,这里只是别在它之前白白收场。
        if (!sid) return attempt(i + 1)
        deps
          .read(sid)
          .then((info) => {
            if (my !== gen || !deps.isCurrent() || sid !== sessionId) return
            const title = info?.summary?.trim()
            // summary === firstPrompt 说明"还没生成标题"(那是 SDK 的退回值)—— 接着等。
            const isReal = Boolean(title) && title !== info?.firstPrompt?.trim()
            if (title && isReal) {
              if (title !== lastTitle) {
                lastTitle = title
                deps.emit(title.slice(0, 120))
              }
              return // 问到了 —— 这一串收场
            }
            attempt(i + 1)
          })
          .catch(() => attempt(i + 1))
      }, delays[i]!)
    }
    attempt(0)
  }

  return {
    onEvent(ev) {
      if (ev.kind === 'session') {
        // 换了一段(resume 失败退成新会话、fork 之类)⇒ 上一段的标题不算数。
        if (ev.sessionId && ev.sessionId !== sessionId) {
          sessionId = ev.sessionId
          lastTitle = ''
        }
        // resume 回来的会话通常已经有标题了 —— 现在就去问,不等这一轮跑完。
        start()
      } else if (ev.kind === 'busy' && ev.busy === false) {
        start()
      }
    }
  }
}
