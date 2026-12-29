// 输入框那颗模型下拉的单子:一个键问一次,问到就留着。
//
// 问不到(空回包 / 抛错)不等于没有:VM 上的引擎要等那台节点连上才答得出来,所以同一个标签页开着时隔一会儿
// 再问几次。以前只问一次,第一趟撞上「节点还没连上」,菜单就一直停在手写的那几行,直到人切走再切回来。
import { useEffect, useState } from 'react'
import type { ModelChoice } from '../../shared/agent'
import { liveModelRows } from '../../shared/agent-choices'
import type { HarnessRuntime } from '../../shared/harness'

/** 没问到时隔多久再问。问完这几次还没有就停,等 `nudge` 或键变了再说:一直连不上的节点不值得一直问。 */
export const RETRY_MS = [4_000, 8_000, 16_000, 32_000, 60_000]

/**
 * 单子按什么存。
 *
 * · 有会话 ⇒ `sessionPin`(会话 + 它绑的账号)。
 * · 没有会话 ⇒ `pre:<引擎>:<项目现在那个账号>`,前缀不能省,不然和 `sessionId:acctId` 有撞的可能。
 *   引擎自己的登录没有账号记录,键里就只有引擎;Claude 没账号 = 账号表还没读到,先不问。
 *   VM 上的再带上节点:那台机器里的引擎是另一份安装、另一份登录,单子可以和本机的不一样。
 * · 有会话、但下一句要换引擎开新的(`handover`,见 live-engines.ts)⇒ 按没有会话算,前面再带上会话:
 *   `sessionPin` 那一格存的是旧引擎的单子。
 */
export function modelsKeyOf(o: {
  sessionPin?: string
  handover?: boolean
  runtime: HarnessRuntime
  accountId?: string
  remoteHarnessId?: string
}): string | undefined {
  if (o.sessionPin && !o.handover) return o.sessionPin
  if (!o.accountId && o.runtime === 'claude-code') return undefined
  return `${o.sessionPin ? `${o.sessionPin}>` : ''}pre:${o.runtime}:${o.accountId ?? ''}${o.remoteHarnessId ? `@${o.remoteHarnessId}` : ''}`
}

export function useModelRows(o: {
  /** 账号还没读到就问,主进程会当成「用引擎自己的登录」,给网关账号的项目也另起一个 codex 进程(12-23 e2e CX11 抓到)。 */
  ready: boolean
  tabId: string | undefined
  key: string | undefined
  accountId: string | undefined
  runtime: HarnessRuntime
  projectId: string
  /** 变一次就从头再问一轮(已经有单子的不问)。重启后接着聊的旧对话键不变,它的引擎要到发了话才连上。 */
  nudge?: unknown
}): Record<string, ModelChoice[]> {
  const { ready, tabId, key, accountId, runtime, projectId, nudge } = o
  const [rows, setRows] = useState<Record<string, ModelChoice[]>>({})
  const have = key !== undefined && rows[key] !== undefined
  useEffect(() => {
    if (!ready || !tabId || !key || have) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = (n: number): void => {
      const again = (): void => {
        const wait = RETRY_MS[n]
        if (live && wait !== undefined) timer = setTimeout(() => ask(n + 1), wait)
      }
      void window.api.agent.models(tabId, accountId, runtime, projectId).then((list) => {
        if (!list || list.length === 0) return again()
        // 只归一 id,不动一个字的文案:以前在这里改写「默认」那一行,每修一次都在别处漏一个洞(agent-choices.ts 文件头)。
        // 按键存,所以标签切走之后才到的回包照收。
        setRows((prev) => ({ ...prev, [key]: liveModelRows(list) }))
      }, again)
    }
    ask(0)
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [ready, tabId, key, have, accountId, runtime, projectId, nudge])
  return rows
}
