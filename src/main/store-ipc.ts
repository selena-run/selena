// 持久化 store 的 IPC(tabs/settings 那份冷底稿)—— 从 system-ipc.ts 拆出来
// (P4-9,2026-09-06)。原来跟 notify/clipboard/audit 一类"无共享状态的杂项"挤在一个文件里,
// 但这两条通道其实是唯一一对"读一份持久化状态、写回去还要顺手记水位线"的——跟 fanout 的
// noteStateSaved 有耦合,单独成一份域文件更符合 ipc.ts 顶注"每个域一个 register*Handlers
// 文件"的规矩,而不是继续算进"system"这个大杂烩。
//
// 2026-12-15 起聊天记录不在 selena-state.json 里了(tab-cold.ts):load 时从 tab-cold/ 拼回去,
// save 时只带变了的那几条(第二个参数),和 state 同一条消息到达 —— 水位线的前提见 fanout.ts。

import { ipcMain } from 'electron'
import { noteStateSaved } from './fanout'
import { loadState, onStateWritten, saveState } from './store'
import { coldLog, gcColdLogs, loadAllColdLogs, putColdLogs } from './tab-cold'
import { syncTabLogs } from './tab-log'
import { noteTabsLanded, pendingTabIds } from './phone-tabs'
import { CH } from '../shared/api/channels'
import type { LoadedState } from '../shared/store'

/** 拼回给渲染层的那一份:每个 tab 带上 tab-cold/ 里它的日志。 */
export async function loadStateWithLogs(): Promise<LoadedState> {
  const state = loadState()
  const logs = await loadAllColdLogs(state.tabs.map((t) => t.id))
  // await 期间可能来过一次 store:save(窗口重建后的第二次 load 时有可能)—— 以那一刻的 state 为准。
  const now = loadState()
  return { ...now, tabs: now.tabs.map((t) => ({ ...t, log: logs.get(t.id) ?? coldLog(t.id) })) }
}

/** 日志 GC 的保留集。三份缺一不可,理由见 tab-cold.ts 的 gcColdLogs。 */
function coldKeep(writtenIds: readonly string[]): Set<string> {
  return new Set([...writtenIds, ...loadState().tabs.map((t) => t.id), ...pendingTabIds()])
}

export function registerStoreHandlers(): void {
  ipcMain.handle(CH.store.load, async () => {
    const s = await loadStateWithLogs()
    // 启动 GC:上次退出前关掉、但还没来得及删的(或别的实例留下的)日志文件。
    gcColdLogs(coldKeep([]))
    return s
  })
  onStateWritten((ids) => gcColdLogs(coldKeep(ids)))
  ipcMain.on(CH.store.save, (_event, state: unknown, logs: unknown): void => {
    saveState(state)
    putColdLogs(logs, new Set(loadState().tabs.map((t) => t.id)))
    // 记下水位线:冷底稿只写到这一刻,之后的实时内容归事件环。手机拼历史时靠它对接缝
    // (见 fanout 的 noteStateSaved)。⚠️ 前提是上面那行已经把这次的日志收进内存 ——
    // 日志和 state 必须同一条消息到,别拆成两条。
    noteStateSaved()
    // 主对话权威日志的 coldLen 快照 + GC,同一个时机。理由的完整版在 tab-log.ts 的 syncTabLogs 文件头。
    const ids = loadState().tabs.map((t) => t.id)
    noteTabsLanded(ids)
    syncTabLogs(
      ids,
      (id) => coldLog(id).length,
      pendingTabIds()
    )
  })
}
