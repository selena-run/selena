// Embedded preview IPC handlers: sync/close/reload native views, and load either the
// newest built HTML or a localhost URL into one. The per-window view registry (previews)
// comes through `ctx`. 起 dev server **不在这里** —— 见文件末尾那条 ⚠️。

import { isAbsolute, relative, resolve } from 'path'
import { pathToFileURL } from 'url'
import { app, ipcMain } from 'electron'
import { isAllowedPreviewUrl } from './preview'
import { findLatestHtml, listRecentHtml } from './latest-html'
import { listProjectPorts, type ProjectPort } from './listening-ports'
import { forwardedVmOf, portOfLocalUrl } from './harness/node-forward'
import { machineKeyOf } from './machine-key'
import { dirForRequest, harnessForRequest, isRemoteProjectPath, remoteHarnessForPath } from './projects'
import type { IpcContext } from './ipc-context'
import { CH } from '../shared/api/channels'

/**
 * 这个项目的根在**远程执行节点**上吗?是的话下面三个**走 `file://`** 的 handler 一律不办
 * (`load-latest` / `list-html` / `load-file`)。§8.2 / H7。
 *
 * ⚠️ 拦的不是"打不开"。这三条会被 `isAllowedPreviewUrl` 的 realpath 顺手挡住(节点上的路径在
 * mac 上不存在),但那是**巧合**:只要 mac 上恰好有一个同名目录,`preview:load-latest` 就会把
 * 那台机器上的 html 端上来 —— 而且是**读进宿主盘上的 Chromium**,「不落盘」的前提当场破。远程项目要
 * 看一个文件走的是另一条路:`selena-preview://` + 节点的 `GET /file`(§3.5(B),字节只过内存)。
 *
 * ── 2026-08-27:这段注释原先还有两句,现在都不成立了,连同 `preview:open-url` 的处置一起改 ──
 *
 * ① 原文说"渲染层已经不发这几条了(`activeCaps.preview` 为 false 时……)"。那一位 §3.5 之后
 *    在远程引擎上是 `true`,site 面板于是**照常渲染**。渲染层今天收掉的是那两颗走 `file://` 的
 *    按钮(「载入最新产物」/ 下拉),判据换成了"引擎在不在这台机器上"(App.tsx 的
 *    `activeEngineRemote`)。这里仍然是**后备闸** —— 一个没跟上的旧界面照样能发出来。
 * ② 原文说 `preview:open-url` 必然加载**这台 mac** 的那个端口,所以远程一律拒。这在 §3.5(A)
 *    之前是对的,之后错得很要命:嗅到端口后 `terminal.ts` 会在隧道上再挂一条 `ssh -N -L`,把
 *    地址改写成 `127.0.0.1:<本机口>` 再发 `run:url` —— 一律拒等于把 §3.5(A) 整条链的**最后
 *    一跳**掐死(预览 tab 开出来,永远空白)。所以那一条改成按端口判,见 `allowedForwardPort`。
 */
function isRemoteProject(pid: unknown): boolean {
  const dir = dirForRequest(pid)
  // 这是**闸**用途(决定要不要再查转发口),分不清哪台时必须仍算远程 —— 见 isRemoteProjectPath。
  return !!dir && isRemoteProjectPath(dir)
}

/**
 * 远程项目上,这条 localhost 地址指的**真是那台节点**吗 —— `preview:open-url` 的闸。
 *
 * 判据只有一条:URL 里那个端口此刻正被我们开着的一条转发占着,**而且那条转发通向这个项目
 * 所在的机器**(`forwardedVmOf`)。比的是机器而不是引擎记录:同一台 VM 上换了引擎,原来那条
 * dev server 和它的转发都还在。合上这条的正是 §3.5(A):`terminal.ts` 嗅到 VM 里的 5173 之后
 * 起 `ssh -N -L 60890:127.0.0.1:5173`,发出去的 `run:url` 里写的是 `127.0.0.1:60890`。
 *
 * ⚠️ 别把它放宽成"是不是 localhost"(本机项目那条的判据)。远程项目上,一条没经过改写的
 *    `http://localhost:5173` —— 她在聊天里打印的、用户手打的、旧界面转发来的 —— 指的是**这台
 *    mac 的** 5173。加载它的结果不是"打不开",是你对着另一个项目的页面找 bug,毫无征兆。
 * ⚠️ 也别放宽成"端口在 60890 以上":管子停掉之后那个口就是普通的 mac 端口了。簿记在
 *    `Forward.stop()` 和 ssh 的 `exit` 里当场删,所以问簿记是唯一准的问法。
 */
function allowedForwardPort(url: string, harnessId: string): boolean {
  const port = portOfLocalUrl(url)
  const vm = port === null ? null : forwardedVmOf(port)
  return vm !== null && vm === machineKeyOf(harnessId)
}

export function registerPreviewHandlers(ctx: IpcContext): void {
  const { previews } = ctx

  // ── preview:sync ──────────────────────────────────────────────────────────────
  // The renderer reports which view (viewId) is active + its host rect (DIPs) + whether
  // it should show (hidden when the pane is collapsed, a non-site tab is active, or a
  // DOM overlay is up — the native views always paint on top). viewId=null hides all.
  // The registry shows only this view and hides the rest. DESIGN §6.2.
  ipcMain.on(CH.preview.sync, (event, viewId: unknown, rect: unknown, visible: unknown): void => {
    const registry = previews.get(event.sender.id)
    if (!registry) return
    const id = typeof viewId === 'string' ? viewId : null
    let r = { x: 0, y: 0, width: 0, height: 0 }
    if (rect && typeof rect === 'object') {
      const o = rect as Record<string, unknown>
      if (
        typeof o['x'] === 'number' &&
        typeof o['y'] === 'number' &&
        typeof o['width'] === 'number' &&
        typeof o['height'] === 'number'
      ) {
        r = { x: o['x'], y: o['y'], width: o['width'], height: o['height'] }
      }
    }
    // ⚠️ **CSS px → DIP**(2026-09-09)。渲染层报的是 `getBoundingClientRect()`,单位是
    //    CSS px;`setBounds` 要的是 DIP,而两者之间差的正好是这块渲染层的**页面缩放倍率**
    //    (菜单里那组「放大 / 缩小 / 实际大小」= `role: zoomIn/zoomOut/resetZoom`,以及
    //    ⌘+ / ⌘-)。缩放不是 1 的时候不乘这一下,原生预览视图就整块错位/错尺寸 —— 而它是
    //    画在 DOM 之上的,看起来像"预览飘出去了",完全不像"缩放没跟上"。
    //    缩放恒为 1 时这一乘是恒等式,所以这条修正对默认状态零影响。
    //    (顺带:横扫手势按指针位置判"这一下是不是给预览"用的也是这个矩形,见 preview.ts
    //     的 containsPoint —— 那条判定因此和缩放无关。)
    let z = 1
    try {
      z = event.sender.getZoomFactor() || 1
    } catch {
      /* 渲染层正在销毁 —— 按 1 处理 */
    }
    if (z !== 1) r = { x: r.x * z, y: r.y * z, width: r.width * z, height: r.height * z }
    registry.activate(id, r, visible === true)
  })

  // ── preview:close ─────────────────────────────────────────────────────────────
  // Destroy one view when its tab (or conversation) closes.
  ipcMain.on(CH.preview.close, (event, viewId: unknown): void => {
    if (typeof viewId === 'string') previews.get(event.sender.id)?.close(viewId)
  })

  // ── preview:load-latest ───────────────────────────────────────────────────────
  // Load the newest HTML in the workspace (via file://) into `viewId`, validated to
  // the workspace. Scans the whole tree, not just the top level — see latest-html.ts
  // for which directories it skips and why.
  ipcMain.handle(CH.preview.loadLatest, (event, viewId: unknown, pid: unknown): { name: string } | null => {
    const registry = previews.get(event.sender.id)
    if (!registry || typeof viewId !== 'string') return null
    if (isRemoteProject(pid)) return null
    const dir = dirForRequest(pid)
    if (!dir) return null
    const found = findLatestHtml(dir)
    if (!found) return null
    const url = pathToFileURL(found.path).toString()
    if (!isAllowedPreviewUrl(url, dir)) return null
    registry.loadURL(viewId, url)
    // 相对路径而不是文件名:子目录一多,`index.html` 这个名字说明不了任何事。
    return { name: found.rel }
  })

  // ── preview:list-html ─────────────────────────────────────────────────────────
  // 「载入最新产物」旁边那颗下拉的数据源:最近改动的 N 个 html。只报路径和时间,加载仍旧
  // 走 preview:load-file(那道沙箱校验是**加载时**判的 —— 列表是给人看的,不是通行证)。
  ipcMain.handle(
    CH.preview.listHtml,
    (_event, pid: unknown, limit: unknown): Array<{ rel: string; mtimeMs: number }> => {
      if (isRemoteProject(pid)) return []
      const dir = dirForRequest(pid)
      if (!dir) return []
      const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 50) : 8
      return listRecentHtml(dir, n).map((f) => ({ rel: f.rel, mtimeMs: f.mtimeMs }))
    }
  )

  // ── preview:list-ports ────────────────────────────────────────────────────────
  // ▾ 端口选择器的第二个数据源:cwd 在项目目录里的本机监听进程(main/listening-ports.ts)。
  // 远程项目回空 —— 那些端口在执行节点上,这台 mac 上 lsof 看到的同号口是别人的。
  ipcMain.handle(CH.preview.listPorts, async (_event, pid: unknown): Promise<ProjectPort[]> => {
    if (isRemoteProject(pid)) return []
    const dir = dirForRequest(pid)
    // Selena 自己的全部进程(主/GPU/utility/渲染)—— 它们的监听 socket 会漏进 pty 子进程,
    // 要整口排除,见 listening-ports.ts 的 pickProjectPorts。
    return dir ? listProjectPorts(dir, app.getAppMetrics().map((m) => m.pid)) : []
  })

  // ── preview:load-file ─────────────────────────────────────────────────────────
  // Load ONE named HTML file (via file://) into `viewId`. 和 load-latest 的区别只在
  // "谁来选文件":那个按 mtime 扫全树,这个由调用方指名 —— 自动预览要的正是**这一轮 AI
  // 刚写的那个**,而不是"工作区里最新的那个"(dist/ 里一个刚构建出来的产物 mtime 更大,
  // 扫描版会把它顶上来,看到的就不是你让它做的东西)。
  //
  // 相对路径按项目根 resolve:主进程的 cwd 不是项目目录,直接 pathToFileURL 会解析到
  // 别处去 —— 那种路径本来也过不了下面的沙箱校验,但静默失败比解析对了更难查。
  // 校验仍是 isAllowedPreviewUrl 那一道(realpath,软链跑不出工作区;文件不存在直接拒)。
  ipcMain.handle(CH.preview.loadFile, (event, viewId: unknown, filePath: unknown, pid: unknown): { name: string } | null => {
    const registry = previews.get(event.sender.id)
    if (!registry || typeof viewId !== 'string' || typeof filePath !== 'string' || !filePath) return null
    if (isRemoteProject(pid)) return null
    const dir = dirForRequest(pid)
    if (!dir) return null
    const abs = isAbsolute(filePath) ? filePath : resolve(dir, filePath)
    const url = pathToFileURL(abs).toString()
    if (!isAllowedPreviewUrl(url, dir)) return null
    registry.loadURL(viewId, url)
    return { name: relative(dir, abs) }
  })

  // ── preview:reload ────────────────────────────────────────────────────────────
  ipcMain.on(CH.preview.reload, (event, viewId: unknown): void => {
    if (typeof viewId === 'string') previews.get(event.sender.id)?.reload(viewId)
  })

  // ── preview:capture ───────────────────────────────────────────────────────────
  // 「让位冻结帧」(方案 C):浮层要盖上来之前,渲染层先要一张这一页此刻的样子,铺在 DOM 里
  // 顶替马上要被藏掉的原生视图。和 find 同理不设沙箱校验:拍到的只有已经在眼前的东西,
  // 图片也只回到发起请求的这个窗口。远程项目同样放行 —— 这张图进的是渲染进程的内存(data URL),
  // 不落盘,不碰 §3.5 那条"代码不落宿主盘"的闸。
  ipcMain.handle(CH.preview.capture, (event, viewId: unknown): Promise<string | null> | null => {
    if (typeof viewId !== 'string') return null
    return previews.get(event.sender.id)?.capture(viewId) ?? null
  })

  // ── preview:find / preview:find-stop ──────────────────────────────────────────
  // ⌘F 查找栏的后端(2026-09-04)。**这两条没有沙箱校验,而那不是漏了**:它们碰不到文件
  // 系统、也决定不了加载什么 —— 载荷只是一个查找串,作用域是这块视图**已经**载着的那个
  // 页面。远程项目上同样放行,理由同上:能搜到的只有已经在眼前的东西。
  //
  // 回执是异步的另一条通道(`preview:found`,见 index.ts 建 PreviewRegistry 那儿),
  // 所以这两条是单向 send 而不是 invoke:findInPage 本来就要等 Chromium 扫完。
  ipcMain.on(CH.preview.find, (event, viewId: unknown, query: unknown, forward: unknown): void => {
    if (typeof viewId !== 'string' || typeof query !== 'string') return
    previews.get(event.sender.id)?.find(viewId, query, forward !== false)
  })

  ipcMain.on(CH.preview.findStop, (event, viewId: unknown): void => {
    if (typeof viewId === 'string') previews.get(event.sender.id)?.stopFind(viewId)
  })

  // ── preview:open-url ──────────────────────────────────────────────────────────
  // Load a localhost URL (e.g. a server the AGENT started itself) into `viewId`, so it
  // shows in the right pane instead of the external browser. Validated to localhost.
  ipcMain.on(CH.preview.openUrl, (event, viewId: unknown, url: unknown, pid: unknown, retries: unknown, keysToPage: unknown): void => {
    const registry = previews.get(event.sender.id)
    if (!registry || typeof viewId !== 'string' || typeof url !== 'string') return
    const dir = dirForRequest(pid)
    if (!dir || !isAllowedPreviewUrl(url, dir)) return
    // 远程项目:localhost 不够,必须是**我们给这台机器开着的那条转发口**(§3.5(A) 的最后一跳)。
    // 这道闸 2026-08-27 之前是"远程一律 return",那会把 §3.5(A) 掐死 —— 见 isRemoteProject 的 ②。
    const harnessId = remoteHarnessForPath(dir, harnessForRequest(pid))
    if (harnessId && !allowedForwardPort(url, harnessId)) return
    // 上限压在这一侧:重试是 setTimeout 链,渲染层递个 1e9 就是一条永不停的定时器。
    const n = typeof retries === 'number' && retries > 0 ? Math.min(Math.floor(retries), 20) : 0
    registry.loadURL(viewId, url, n, keysToPage === true)
  })

  // ⚠️ 这里原先还有 `preview:start-dev` / `preview:stop-dev` —— 主进程自己 spawn 一个
  //    dev server(DevServerManager)、把 URL 装进那个项目"最后点过实时预览"的 site 视图。
  //    **2026-08-18(I4)连同 devserver.ts 一起删掉了。** 两条理由:
  //    ① 它和「项目工具条」上那条 dev 命令是**两个进程抢同一个端口**,谁先起谁赢,另一个
  //       报 EADDRINUSE —— 而两边的界面都说不清是谁占着(那也是 busyProject 那段猜测性
  //       提示存在的原因,现在连猜都不必了)。
  //    ② 现在带端口的命令在 pty 里跑,输出被 main/dev-url.ts 嗅出地址,主进程发
  //       `run:url`,渲染层现开一个预览标签并 openUrl —— 起服务和看服务是同一条链。
  //    要恢复"一键起 dev"的话,该做的是往工具条里预置一条命令,不是把进程管理搬回主进程。
}
