// Project management IPC handlers (main owns id→dir; the renderer names by id only).
//
// NOTE: switching or opening a project deliberately does NOT stop anything it is running.
// The whole point of the strip is that the project you switch away from keeps going. A
// dev server is just one of its ptys now (I4 — main no longer spawns one itself), so it
// dies with the rest: on 关闭项目 / 移出列表, or when you stop that command in the toolbar.

import { BrowserWindow, ipcMain } from 'electron'
import {
  createManagedProject,
  createProjectInFolder,
  listProjects,
  openFolderProject,
  removeProject,
  renameProject,
  reorderProjects,
  setCurrentProject,
  setOpenProjectIds,
  setProjectLayer
} from './projects'
import { setProjectEngine } from './project-engine'
import { noteProjectSwitched } from './butler-attention'
import { noteInteraction } from './attention-signal'
import { stopWatchForProject } from './fs-ipc'
import { killTerminalsForProject } from './terminal'
import { removeProjectRunConfig } from './run-store'
import type { IpcContext } from './ipc-context'
import { clearRunBusy } from './run-busy'
import { clearBgWork } from './bg-work'
import { CH } from '../shared/api/channels'

export function registerProjectHandlers(ctx: IpcContext): void {
  const { sessions, sessionProjects, sessionAccounts } = ctx

  ipcMain.handle(CH.project.list, () => listProjects())
  // `dir`(可选)= 人在新建项目卡里另外挑的存放目录(`harness:pick-local-parent` 选出来的)。
  // 没给就是老路:建在 Selena 自己的 managedRoot 里。
  // `harnessId`(可选)= 新建项目卡上选的那台本机引擎;没给 = 设置里的默认引擎(0-10,见 projects.ts)。
  ipcMain.handle(CH.project.create, (_event, name: unknown, dir: unknown, harnessId: unknown) => {
    const rawName = typeof name === 'string' ? name : undefined
    const engine = typeof harnessId === 'string' && harnessId ? harnessId : undefined
    if (typeof dir === 'string' && dir.trim()) createProjectInFolder(dir, rawName, engine)
    else createManagedProject(rawName, engine)
    return listProjects()
  })
  ipcMain.handle(CH.project.openFolder, async (event, harnessId: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return null
    const project = await openFolderProject(win, typeof harnessId === 'string' && harnessId ? harnessId : undefined)
    if (!project) return null
    return listProjects()
  })
  // 标签条的顺序 = 注册表数组的顺序。拖拽落位、以及「重新打开的项目排到最后」都走这条。
  // 纯排序:不新增、不删除、不改 currentProjectId,所以它不需要 sweepProjectResources。
  // 改名。**不动文件夹**(理由在 projects.ts 的 renameProject 上)—— 所以这里不用
  // sweepProjectResources,正在跑的对话 / 终端 / 文件监听一个都不受影响。
  ipcMain.handle(CH.project.rename, (_event, id: unknown, name: unknown) => {
    if (typeof id !== 'string') return null
    return renameProject(id, name) ? listProjects() : null
  })
  ipcMain.handle(CH.project.reorder, (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return listProjects()
    return reorderProjects(ids)
  })
  ipcMain.handle(CH.project.setCurrent, (_event, id: unknown) => {
    if (typeof id === 'string' && setCurrentProject(id)) {
      // 「有活放着没管」把当前项目排除在外(你正在它里面,不用提)。判据是现算的,但原先只有
      // 30s 的 tick 会去算 —— 于是切过去之后那几行还挂着最多半分钟,像是没认出你已经去了。
      noteProjectSwitched()
      // 切过去这一下本身就是「人在这个项目上」(attention-signal.ts):哪怕切过去之后还没打字,
      // 活动采样器也该把这一分钟归给它,而不是沿用上一个项目。
      noteInteraction(id, 'switch')
    }
    return listProjects()
  })
  // 标签条上摆着哪几个项目 —— 渲染层一变就发一次,主进程只存副本(见 projects.ts 那段)。
  // `ipcMain.on` 不是 `handle`:这是通知,没有回值。非数组 / 非字符串元素一律滤掉,
  // 但**空数组照收** —— 「一个都没开」和「还没告诉过我」在下游是两种不同的处置。
  ipcMain.on(CH.project.setOpen, (_event, ids: unknown) => {
    if (!Array.isArray(ids)) return
    setOpenProjectIds(ids.filter((x): x is string => typeof x === 'string'))
  })
  // 工具条项目药丸(设计文档 §6.6②③):写项目层的账号 / MCP 覆盖。
  // `raw: null` = 清掉整层(恢复跟随「节点 → 全局」);其余走 coerceLayerSettings 兜底。
  // 未知 id 时 setProjectLayer 回 null,这里不特殊处理 —— 回的 listProjects() 本来就没变。
  // 打字心跳(渲染层 typing-heartbeat.ts 节流后发来,每个项目最多 15s 一次)。只带项目 id,
  // 不带按键内容。非字符串 / 空串由 noteInteraction 自己挡掉;这里不校验项目存不存在 ——
  // 发送方只有本进程的渲染层,而一个对不上号的 id 在采样器那头只是一条归不了属的记录。
  ipcMain.on(CH.project.typing, (_event, projectId: unknown) => {
    noteInteraction(projectId, 'typing')
  })
  ipcMain.handle(CH.project.setEngine, (_event, id: unknown, pick: unknown) => setProjectEngine(id, pick))
  ipcMain.handle(CH.project.setLayer, (_event, id: unknown, raw: unknown) => {
    if (typeof id === 'string') setProjectLayer(id, raw)
    return listProjects()
  })
  /**
   * Let go of everything this process holds open for one project. Shared by 关闭项目 and
   * 移出列表 — the difference between those two is the REGISTRY, not the resources: an
   * agent still running, a `npm run dev` still serving, a recursive watcher still firing
   * for a project the user has taken off the strip are all invisible work.
   *
   * ⚠️ This ENDS live agent sessions (their CLI subprocesses die). The conversations
   * themselves survive on the renderer side and can resume — see project:close.
   */
  function sweepProjectResources(senderId: number, id: string): void {
    // 1. Live agent sessions of that project's conversations (their cwd is frozen to it).
    //    ⚠️ 2026-08-03 b0307f8 把会话键从 `${webContentsId}:${tabId}` 改成了 `local:<tabId>`
    //    (对话属于这台机器,不属于某个窗口)之后,这里不该再按 senderId 前缀筛——`sessionProjects`
    //    这张表本来就是 key → projectId,直接按 projectId 比对就是全部该收的。按 senderId 筛
    //    会让这条分支永远匹配不上(2026-10-16 发现:自那次重构起,关闭/移出项目就再没真正
    //    杀过它名下的会话,只是看着像杀了——文件监听/终端那两步没受影响,唯独这步静默失效)。
    for (const [key, projectId] of [...sessionProjects.entries()]) {
      if (projectId !== id) continue
      sessions.get(key)?.end()
      sessions.delete(key)
      sessionProjects.delete(key)
      sessionAccounts.delete(key)
      // 同 ipc-context.ts 的 reapSessionsIfNobodyWatching:这段会话没有任何活着的 Query 了,
      // 这是唯一还能清掉「跑没跑」「有没有后台活」这两张表的地方。
      const runId = key.replace(/^local:/, '')
      clearRunBusy(runId)
      clearBgWork(runId)
    }
    // 2. 原先这里还要停掉这个项目的 dev server(主进程自己 spawn 的那个)。I4 之后没有
    //    那样一个进程了 —— 服务就跑在下面第 3/4 步要杀的那批 pty 里,一并收走。
    // 3/4. File watcher + any pty STAMPED with this project (belt-and-braces: the
    //      renderer's own unmount cleanup may land a tick later than this round-trip).
    //      ⚠️ 这一步会连**工具条起的命令**一起杀(它们同样盖了这个项目的章)。渲染层在
    //      确认框里已经点名说出还有几条在跑 —— 那句话是这一行的前提,别把它去掉。
    stopWatchForProject(id)
    killTerminalsForProject(senderId, id)
  }

  // ── project:close ─────────────────────────────────────────────────────────────
  // 关闭项目 — stop working on it. The registry entry STAYS (it keeps showing up in the
  // project list, ready to reopen); only the running work is let go.
  ipcMain.handle(CH.project.close, (event, id: unknown) => {
    if (typeof id !== 'string' || !id) return false
    sweepProjectResources(event.sender.id, id)
    return true
  })

  // ── project:remove ────────────────────────────────────────────────────────────
  // 移出列表 — the registry entry goes too, so the project stops existing as far as
  // Selena is concerned. Nothing on disk is touched: not the project folder, not its
  // `~/.claude/projects/<slug>` transcripts.
  ipcMain.handle(CH.project.remove, (event, id: unknown) => {
    if (typeof id !== 'string' || !id) return null
    const list = removeProject(id)
    if (!list) return null
    sweepProjectResources(event.sender.id, id)
    // 项目不存在了,它那一节命令配置(排序/钉住/改过的名)也就没有意义了 —— 不清的话
    // sidecar 里会一直攒着永远匹配不上的死条目。
    removeProjectRunConfig(id)
    return list
  })
}
