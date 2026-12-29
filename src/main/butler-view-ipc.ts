// 秘书独立 WebContentsView 的生命周期 + 主题热更新 IPC(见 channels.ts `butlerView`/`theme`
// 那两段头注的拆分说明):
//   · `butlerView:sync`(主窗口发):该不该显示。
//   · `butlerView:report-size`(秘书自己的文档发):`.butler-drawer` 量出来的真实宽高。
//   · `theme:sync`(主窗口发):skin/theme 变了,转给秘书自己的文档(仅这两个字段热更新)。
//   · `butler-view:hanger-sync`(主窗口发):吊挂装饰的样式 + 算好的 `--bh-hang`,转给秘书
//     自己的文档(见 channels.ts 同名那段头注,这个字段破例热更新的理由也写在那儿)。
//
// ⚠️ 懒创建:第一次收到 `butler-view:sync(visible=true)` 才 `attach()`,不是窗口一开就建——见
// butler-view.ts 文件头「一个窗口最多一个秘书 view」那段,这台机器内存有限,不该让每扇
// 窗口平白多背一个原生渲染进程。

import { ipcMain } from 'electron'
import type { IpcContext } from './ipc-context'
import { ButlerViewManager } from './butler-view'
import { coerceKeybindings } from './store'
import { CH } from '../shared/api/channels'

/** CSS px → DIP,和 preview-ipc.ts 的 `preview:sync` 同一条换算(页面缩放倍率)。 */
function zoomOf(sender: Electron.WebContents): number {
  try {
    return sender.getZoomFactor() || 1
  } catch {
    return 1 // 渲染层正在销毁
  }
}

export function registerButlerViewHandlers(ctx: IpcContext): void {
  const { butlerViews } = ctx

  // ── butler-view:sync(主窗口发)──────────────────────────────────────────────
  // ⚠️ 2026-10-04 补:payload 从单个 `visible` 布尔值改成 `{open, leaving}`——原生可见性
  // 看 `open || leaving`(退场动画播完之前原生 view 不下线),这两位本身原样转发给秘书自己的
  // 文档去驱动 `<ButlerHub open leaving>`,见 channels.ts `CH.butlerView.sync` 头注。
  //
  // ⚠️ 同日第三笔:`selfOpened`。它有两个消费者,别只接一半——
  //   · 转发给秘书文档(`<ButlerHub selfOpened>`),决定 DOM 这一层抢不抢输入框;
  //   · 留在 main 这边,决定要不要给这块原生 view **真正的键盘焦点**(见 setVisible 的
  //     `focusOnShow`)。两件事缺一不可:DOM 的 activeElement 对了而原生 view 没拿到焦点,
  //     打字会落进主窗口;反过来则是光标不在框里。
  ipcMain.on(CH.butlerView.sync, (event, raw: unknown): void => {
    const entry = butlerViews.get(event.sender.id)
    if (!entry) return
    const o = raw as Partial<{ open: boolean; leaving: boolean; selfOpened: boolean }> | null
    if (!o || typeof o.open !== 'boolean' || typeof o.leaving !== 'boolean') return
    const { manager, win } = entry
    const visible = o.open || o.leaving
    // 缺字段按 false 读 = "当你叫的",和这位补进来之前的行为一致(同 preload 那边的口径)。
    const selfOpened = o.selfOpened === true
    const wasAttached = manager.hasView()
    if (!wasAttached) {
      if (!visible) return // 还没建过、这一下又是"该隐藏"——没必要为了隐藏去建一个
      manager.attach(win)
    }
    manager.setVisible(visible, { open: o.open, focusOnShow: o.open && !selfOpened })
    // 刚 attach() 那一下不用推:秘书文档首次渲染默认就是 open=true/leaving=false(view 只在
    // "要打开"时才懒创建,这个默认值天然对),这时候页面也还没加载完、send 送不到任何监听者。
    if (wasAttached) manager.pushOpenState({ open: o.open, leaving: o.leaving, selfOpened })
  })

  // ── butler-view:report-size(秘书自己的文档发)────────────────────────────────
  // 发送方是秘书 view 自己的 webContents,不是主窗口——按 `event.sender.id` 反查是哪个
  // ButlerViewManager(`butlerViews` 那张表是按主窗口 id 查的,查不到这个)。
  ipcMain.on(CH.butlerView.reportSize, (event, size: unknown): void => {
    const manager = ButlerViewManager.forContentsId(event.sender.id)
    if (!manager) return
    if (!size || typeof size !== 'object') return
    const o = size as Record<string, unknown>
    if (typeof o['width'] !== 'number' || typeof o['height'] !== 'number') return
    const z = zoomOf(event.sender)
    manager.reportSize({ width: o['width'] * z, height: o['height'] * z })
  })

  // ── Stage 3d:回调转 IPC,发送方都是秘书自己的 webContents,一律反查 + 转发给主窗口 ──────
  // 主窗口那半边(App.tsx 的 window.api.butlerView.onXxx)负责真正执行(openTasks()/
  // openProjectPane()/setSettingsOpen()/setButlerBusy()/setButlerHold())。
  ipcMain.on(CH.butlerView.openTasks, (event): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.openTasks)
  })
  ipcMain.on(CH.butlerView.openProject, (event, projectId: unknown): void => {
    if (typeof projectId !== 'string') return
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.openProject, projectId)
  })
  ipcMain.on(CH.butlerView.openSettings, (event): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.openSettings)
  })
  ipcMain.on(CH.butlerView.closeRequest, (event): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.closeRequest)
  })
  ipcMain.on(CH.butlerView.busyChange, (event, busy: unknown): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.busyChange, busy === true)
  })
  ipcMain.on(CH.butlerView.holdChange, (event, hold: unknown): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.holdChange, hold === true)
  })
  ipcMain.on(CH.butlerView.activityPing, (event): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.activityPing)
  })
  ipcMain.on(CH.butlerView.hoverChange, (event, inside: unknown): void => {
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.hoverChange, inside === true)
  })
  ipcMain.on(CH.butlerView.openLink, (event, url: unknown): void => {
    if (typeof url !== 'string') return
    ButlerViewManager.forContentsId(event.sender.id)?.hostWebContents()?.send(CH.butlerView.openLink, url)
  })

  // ── theme:sync(主窗口发,Stage 3b)───────────────────────────────────────────
  // 只在秘书 view 已经建好时才转发——还没建过就没有目标文档可推,初始值另有来源
  // (buildBoot() 每次 attach() 都现读一份最新的,见 channels.ts `CH.theme` 头注)。
  ipcMain.on(CH.theme.sync, (event, raw: unknown): void => {
    const entry = butlerViews.get(event.sender.id)
    if (!entry || !entry.manager.hasView()) return
    if (!raw || typeof raw !== 'object') return
    const o = raw as Record<string, unknown>
    if (typeof o['skinId'] !== 'string' || typeof o['theme'] !== 'string') return
    entry.manager.pushTheme({ skinId: o['skinId'], theme: o['theme'] })
  })

  // ── butler-view:keybindings-sync(主窗口发)──────────────────────────────────
  // 同上:没建过就不推,初始值在 buildBoot() 里。
  ipcMain.on(CH.butlerView.keybindingsSync, (event, raw: unknown): void => {
    const entry = butlerViews.get(event.sender.id)
    if (!entry || !entry.manager.hasView()) return
    entry.manager.pushKeybindings(coerceKeybindings(raw))
  })

  // ── butler-view:hanger-sync(主窗口发)──────────────────────────────────────
  ipcMain.on(CH.butlerView.hangerSync, (event, raw: unknown): void => {
    const entry = butlerViews.get(event.sender.id)
    if (!entry || !entry.manager.hasView()) return
    if (!raw || typeof raw !== 'object') return
    const o = raw as Record<string, unknown>
    if (typeof o['style'] !== 'string' || typeof o['anim'] !== 'string') return
    if (o['hang'] !== null && typeof o['hang'] !== 'number') return
    if (typeof o['gap'] !== 'number' || !Number.isFinite(o['gap'])) return
    entry.manager.pushHanger({
      style: o['style'],
      anim: o['anim'],
      hang: o['hang'] as number | null,
      gap: o['gap'],
      toolbarOpen: o['toolbarOpen'] === true
    })
  })
}
