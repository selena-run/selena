import './cpu-prof' // ← 必须是第一个 import,见该文件文首(SELENA_MAIN_CPUPROF 才有动作)
import { join } from 'path'
import { pathToFileURL } from 'url'
import { backgroundMode } from './background'
import { bootMark } from './boot-trace'
import { traceBuildStamp } from './build-stamp'
import { warmShellEnv } from './shell-env'
import { syncCodexStore } from './harness/codex-local'
import { syncCursorStore } from './harness/cursor-local'
import { forgetWindow, noteWindowOpened } from './fanout'
import { installCrashHandlers, logFatal, REAL_CRASH_REASONS } from './crash-log'
import { installLogBus, noteExternalLog } from './log-bus'
import { applyUserDataProfile } from './user-data'
import { initToolPath } from './bin-path'
import { initClaudeConfigDir } from './claude-auth'
import { flushAllStores, setStoreErrorReporter } from './store-file'
import { isStallEnabled } from './stall-store'
import { startStallWatchdog } from './stall-watchdog'
import { ensureSeedAccounts } from './account-store'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  session,
  type BrowserWindowConstructorOptions
} from 'electron'
import { registerIpcHandlers, setPreview, clearPreview, setButlerView, clearButlerView } from './ipc'
import { initLimitResume } from './limit-resume'
import { askOnceFallbackWhy, setAskOnceFallbackListener } from './ask-once'
import { notifyEvent } from './notify-event'
import { installAppMenu } from './menu'
import { PreviewRegistry } from './preview'
import { isInMainWindow, profileOf } from './web-surfaces'
import { attachSurfaceGuards } from './window-open'
import { ButlerViewManager } from './butler-view'
import { bringToFront, mainUiWindow, navigateTo, registerNavWindow } from './nav'
import { loadState, stateHasInlineLogs } from './store'
import { loadAllColdLogs } from './tab-cold'
import {
  clearUiRendererIfCurrent,
  editFromMenu,
  handleButlerInput,
  handlePreviewInput,
  notePreviewFocus,
  handleWindowInput,
  onWindowBlurOrHide,
  registerShortcutIpc,
  setUiRenderer,
  trackModsFor
} from './shortcut-router'
import { wireWindowActive } from './window-active'
import { attachDoubleTap, attachSwipe, cursorInContent, gestureDebug } from './gestures'
import { IMAGE_SCHEME, gcImages, registerImageProtocol } from './images'
import { HTML_PREVIEW_SCHEME, registerHtmlPreviewProtocol } from './html-preview'
import { initMemory } from './memory'
import { initScratch, onQuitScratch } from './scratch'
import { killLspServers } from './lsp-ipc'
import { startTaskScheduler } from './tasks-scheduler'
import { startActivitySampler } from './activity-sampler'
import { startActivityAutoclock } from './activity-autoclock'
import { startReconcileTrigger } from './activity-reconcile'
import { sendToButler } from './butler-ipc'
import { setRuleAsker } from './butler-rules'
import { startButlerScheduler } from './butler-scheduler'
import { startIntegrations } from './integrations'
import { pluginQuitHooksPending, runPluginQuitHooks, startPlugins, stopPlugins } from './plugins'
import { QUIT_HOOKS_BUDGET_MS } from './plugins/protocol'
import { startMeetingClock } from './meeting-clock'
import { startAttentionWatch } from './butler-attention'
import { startAutoTagging } from './task-autotag'
import { startProjectGuessing } from './task-project-guess'
import { maybeAutostartRemote } from './phone-ipc'
import { startWidgetBridge } from './widget-bridge'
import { parseSelenaUrl } from './selena-url'
import { clockIn, clockOut, completeTask, getSnapshot as getTasksSnapshot, onTasksChanged } from './tasks'
import { shutdownRemoteHarnesses } from './harness/registry'
import { getSnapshot as getButlerSnapshot } from './butler'
import { attachTrafficLights } from './traffic-lights'
import { engineLabel } from '../shared/engines'
import { DEFAULT_SKIN_ID } from '../shared/store'
import { BUILTIN_SKINS } from '../shared/skin-catalog'
import { SKIN_BOOT_ARG, bootBackground, type SkinBoot } from '../shared/skin-boot'
import { resolveSkinForBoot, startSkins } from './skins'
import { CH } from '../shared/api/channels'
import {
  askQuitWithFallback,
  consumeScriptedQuitMarker,
  createQuitGuard,
  draftTotal,
  forgetDraftSender,
  noteDraftCount,
  planCloseConfirm,
  type CloseText,
  type QuitAskPort,
  type QuitExemption,
  type QuitLosses
} from './quit-guard'
import { busyRunIds } from './run-busy'
import { bgWorkRunIds } from './bg-work'
import { livePromptIds } from './pending'

// 上面那一串 import 求值完了 = electron 起进程 + require 完 1.6MB 的 CJS bundle。
// 只在 SELENA_BOOT_TRACE=1 时出声,见 boot-trace.ts。
bootMark('modules-evaluated')

// 进程级兜底 + stderr 自爆防护。必须在任何可能抛的东西之前(见 crash-log.ts 的 P0-1 注释)。
installCrashHandlers()

// userData 归属。**必须在任何 sidecar 落盘之前** —— 所以紧跟崩溃兜底、排在 installLogBus
// (logs.jsonl 的第一次写)前面。调试实例默认换 `selena-dev`,不再和正式实例抢标签页状态和
// 手机远程的端口;理由和代价见 user-data.ts。
const USER_DATA = applyUserDataProfile()

// 接管 console:终端照打,同时收进一条可筛选、能留痕的流(设置→日志)。装得越早,
// 前面那段启动日志才不会漏 —— 模块顶层的 console 在 import 求值时就已经跑过了,
// 所以这一行必须紧跟 installCrashHandlers,不能挪到 whenReady 里。
//
// ⚠️ 上面那句 `applyUserDataProfile()` 是**唯一**允许插在中间的:它自己一个字都不打
//    (要打的那句在下面),而它必须比 logs.jsonl 的第一次写更早 —— 不然日志会落进真实目录。
//    再往这中间加东西之前先问一句:它打日志吗?打就得挪到下面去。
installLogBus()

// 日志接管之后才打 —— 换了目录这件事必须留痕,否则"我的项目/待办怎么没了"会查半天。
if (USER_DATA.isDev) console.warn('[user-data] 调试实例,独立目录:', USER_DATA.path, '(要真实数据用 npm run dev:live)')

// 把 homebrew 那两个前缀补进**本进程**的 PATH。从 Dock 起的 app 继承的是 launchd 那份极简
// PATH(`/usr/bin:/bin:/usr/sbin:/sbin`),而我们要 spawn 的东西里有一半是 brew 装的、或者是
// `#!/usr/bin/env node` 的脚本 —— 理由和三次事故记在 bin-path.ts 的文件头。**放在这里**是因为
// 它要打日志(得在 installLogBus 之后),而它必须早于第一次 spawn(最早也是 whenReady 之后)。
// 打这条日志不是话多:PATH 变过这件事,排查"到底用的哪个 node/claude"时是第一个要知道的。
const PATH_ADDED = initToolPath()
if (PATH_ADDED.length > 0) console.warn('[bin-path] PATH 里补上了', PATH_ADDED.join(' '), '(从 Dock 起的 app 继承不到)')

// 「我现在跑的是哪一份源码」。**无条件打**(不像 bootMark 要 env 开关)—— 它要管用的场合
// 恰恰是事后:"怎么改了没反应"回头翻日志,第一眼对指纹,一秒钟排掉"跑的是旧包"这半个方向。
// 和 bin-path 那条同理,放这儿是因为它要进 logs.jsonl(得在 installLogBus 之后)。
traceBuildStamp((s) => console.warn(s))

// Selena 自己的 Claude Code 配置目录(设计文档 §3.P2)。不必挤进上面那段
// "只许 applyUserDataProfile 插队"的窗口——它不打日志,但也用不着比 installLogBus 更早;
// 只要早于第一次真的 spawn claude / 建 SDK 会话就行,而那最早也是 whenReady 之后的事。
// 设完这个进程级 env,`transcript-dir.ts` 的 `claudeHomeDir()`、`terminal.ts` 派生的登录 pty、
// `model-config.ts` 的 `buildSdkEnv` 全靠 `process.env` 展开自动继承,不用各自记得传。
initClaudeConfigDir(USER_DATA.path)

// sidecar 写盘失败 / 读到坏文件时留一条痕。此前这些全是空 catch —— 用户数据静默降级成默认值,
// 事后连"发生过"都查不到。刻意不 app.exit:落盘失败是可降级的,崩掉只会让情况更糟。
setStoreErrorReporter((path, err) => {
  logFatal('store-write-failed', err instanceof Error ? new Error(`${path}: ${err.message}`) : new Error(`${path}: ${String(err)}`))
})

// The chat-image sidecar scheme must be declared privileged BEFORE app ready (this
// runs at module load, ahead of whenReady). `secure`+`standard` let `<img>` load
// selena-img:// URLs; the handler itself is registered in whenReady.
protocol.registerSchemesAsPrivileged([
  { scheme: IMAGE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  // 编辑器里 .html 的预览 iframe(html-preview.ts)。`standard` 是关键的一条:只有标准
  // scheme 才有真正的源和路径层级 —— 相对路径 `./x.css` 才解析得出来,文档也才不会去
  // 继承嵌入方那份 CSP(继承了的话生产版里内联 <script> 一行都跑不了)。
  { scheme: HTML_PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }
])

// App icon (Selena crescent moon). __dirname is out/main in both `dev` and
// `preview`, so ../../resources resolves to the project-root resources/ dir.
// createFromPath returns an EMPTY image if the file is missing (e.g. a future
// asar-packaged build where the path differs) — callers guard on isEmpty().
const appIcon = nativeImage.createFromPath(join(__dirname, '../../resources/icon.png'))

// 后台模式(自动化/e2e 用):窗口一帧都不上屏、macOS 上不进 Dock 也不激活应用。
// 只由环境变量开启 —— 正常双击启动的用户永远走不到这条路。
//
// 判据本身搬去 `background.ts` 了(2026-08-18):同一句判断有四个执行者(这里、notify.ts、
// browser.ts、nav.ts),而搬家之前后两个压根没守。顺带多了 `!app.isPackaged` 这层兜底,
// 理由见那个文件。
const BACKGROUND_MODE = backgroundMode()

// 整个应用正在退出(⌘Q / Dock→退出 / 最后一扇窗关掉后的自动退出),而且**已经过了 ⌘Q 那道
// 确认**(或者这次退出被豁免、不问)—— 它在 before-quit 里 quitGuard.intercept 放行之后才立起来。
//
// 只有一个读者:窗口的 close 守卫 —— 退出时窗口当然要关,那时再弹一句"真的要关整扇窗吗"
// 是重复的:要不要走,上游那道 ⌘Q 确认已经问过了(或者这次是关机这类豁免场景)。
//
// ── 立场变了(用户 2026-11-07 拍板,UX-2 ①)──────────────────────────────────────
// 这里原先写的是「⌘Q 人已经按过一次我要走了,再问是**二次打扰**」,于是退出一路放行 ——
// 跑着的对话被杀、停在卡上的那条跟着没、输入框草稿(只住在渲染层)全丢。现在改成
// **问一次**:起初(11-07)是有对话在跑 / 有卡在等你答 / 有输入框带草稿才问,11-11 用户改成
// 和关窗一样**每次都问**(正文照旧带计数)。判据和状态机在 quit-guard.ts,接线在下面的 quitGuard 与 before-quit。
// "不二次打扰"这半句仍然成立,只是换了个落点:**确认过一次就不再问**(close 守卫看 appQuitting,
// 异步收尾那条路再触发的 before-quit 看 quitGuard 的 'proceeding')。
//
// ⚠️ 不要复用下面那个 `asyncStopQuitting`:它是**异步收尾**(插件退出回调)那条路的"拦没拦过"
//    记号,只在有东西要等时才置位。没有插件登记退出回调时它永远是 false,拿它当"正在退出"用,
//    ⌘Q 会先被 close 守卫拦下弹窗 —— 而那个弹窗在退出流程里根本没人看。
let appQuitting = false

// ⌘Q 那道确认(UX-2 ①)不拦的场景之一:**测试 harness 的退出**。e2e 收尾走的是 app.quit()
// (Playwright 的 ElectronApplication.close()),和 ⌘Q 是同一条路 —— 不豁免的话,11-11 起
// 每一支探针收尾都会挂在一个没人按的框上(不再只是输入框留着字 / 对话还在跑的那几支)。
//
// 判据只认环境变量,而且只在**未打包**时认(同 background.ts 的那层兜底):
//   · `SELENA_QUIT_GUARD=0` —— e2e/harness.mjs 的 launchApp 默认就设它(macOS 后台档和 Linux
//     前台档都设:Linux 上 harness 不开后台模式,只看 BACKGROUND_MODE 会漏掉整个 Linux 档);
//   · BACKGROUND_MODE —— 窗口一帧都不上屏的实例,框弹出来也没人看得见;
//   · `SELENA_QUIT_GUARD=1` 压过上面两条 —— 专门验这道确认的探针(quit-confirm-probe.mjs)
//     要在后台档里把它打开。
// 打包版一律不看这两个变量:正常双击启动的用户永远走不到豁免。
const QUIT_GUARD_TEST_EXEMPT: QuitExemption | null = (() => {
  if (app.isPackaged) return null
  const v = process.env['SELENA_QUIT_GUARD']
  if (v === '1') return null
  return v === '0' || BACKGROUND_MODE ? 'test-harness' : null
})()

/**
 * ⌘Q / Dock→退出 / 菜单栏「Selena → 退出」之前那句确认(UX-2 ①)。状态机与文案在 quit-guard.ts。
 *
 * 每次都问(11-11 起);会丢的三样只决定正文怎么写,每一样都在**主进程同步**数得出来 ——
 * 退出那一刻不等任何人:
 *   · running —— run-busy 的电平(一轮在跑)∪ bg-work 的电平(名下还有后台活,子代理跨轮跑)。
 *     两张表都挂在 fanout 的 broadcast 那唯一的咽喉上,本机和远程节点的事件都从那儿过
 *     (ipc-context.ts 的 onEvent 不分 harness),所以远程节点上跑着的那条也数得到。
 *   · cards —— pending 表里所有还活着的卡(livePromptIds 不筛投递体,四种卡都算)。
 *   · drafts —— 渲染层推上来的计数之和(quit-guard.ts 的草稿计数表)。
 *
 * 框**先画在界面里**(2026-11-11 起,用户嫌系统框丑、要和关窗那个统一):主界面那扇窗在、
 * 渲染层活着就发 `close-guard:quit-ask`,界面挂 QuitConfirm(和 CloseConfirm 同一套卡片)。
 * 原生 `dialog.showMessageBox` 降成**兜底**,三种情况才上:没有窗口(macOS 上关了窗应用还活着,
 * 对话照跑)、渲染层 1.5s 内没应声(白屏 / 卡死)、问到一半那扇窗没了。状态机在 quit-guard.ts
 * 的 askQuitWithFallback。原生框**不挂父窗口**,理由同关窗兜底那个 askNative。
 */
/** 等界面那声 quit-showing 的时限 —— 同关窗那道的 CLOSE_ACK_MS,理由也相同。 */
const QUIT_ACK_MS = 1500

/**
 * 此刻关掉/退出会牵动的东西 —— ⌘Q 那句和关窗那句**数的是同一份**(2026-11-11 合成一处:
 * 两个框说的计数不一致,比两个框都不说更糟)。
 */
function currentLosses(): QuitLosses {
  return {
    running: new Set([...busyRunIds(), ...bgWorkRunIds()]).size,
    cards: livePromptIds().length,
    drafts: draftTotal()
  }
}

/**
 * ⌘Q 确认框的界面端口:主界面那扇窗(nav.ts 登记的那扇)。没有窗口 / 渲染进程不在 ⇒ null,
 * askQuitWithFallback 直接走原生框。每次发问现取 —— 窗口可能在两次 ⌘Q 之间关掉又重开。
 */
function quitAskPort(): QuitAskPort | null {
  const w = mainUiWindow()
  if (!w) return null
  const wc = w.webContents
  if (wc.isDestroyed() || wc.isCrashed()) return null
  return {
    send: (d) => {
      if (wc.isDestroyed() || wc.isCrashed()) return false
      // 窗口可能缩在 Dock 里 / 被藏起来 / 应用不在前台:框在窗口**里面**,窗口不在眼前它就等于
      // 不存在。bringToFront 后台模式早退(e2e 不抢焦点),其余情况摆正 + 拉到前台。
      bringToFront(w)
      wc.send(CH.closeGuard.quitAsk, { message: d.message, detail: d.detail })
      return true
    },
    dismiss: () => {
      if (!wc.isDestroyed()) wc.send(CH.closeGuard.quitDismiss)
    },
    listen: (on) => {
      // 只认**这扇窗**的回话 —— 秘书 view 是另一份文档,别的窗口也可能挂着同一套界面。
      const onShowing = (e: Electron.IpcMainEvent): void => {
        if (e.sender === wc) on.showing()
      }
      const onAnswer = (e: Electron.IpcMainEvent, raw: unknown): void => {
        if (e.sender === wc) on.answer(raw === true)
      }
      const onGone = (): void => on.gone()
      ipcMain.on(CH.closeGuard.quitShowing, onShowing)
      ipcMain.on(CH.closeGuard.quitAnswer, onAnswer)
      wc.once('destroyed', onGone)
      wc.on('render-process-gone', onGone)
      return () => {
        ipcMain.removeListener(CH.closeGuard.quitShowing, onShowing)
        ipcMain.removeListener(CH.closeGuard.quitAnswer, onAnswer)
        if (wc.isDestroyed()) return
        wc.removeListener('destroyed', onGone)
        wc.removeListener('render-process-gone', onGone)
      }
    }
  }
}

const quitGuard = createQuitGuard({
  losses: currentLosses,
  staticExemption: () => QUIT_GUARD_TEST_EXEMPT,
  ask: (dialogSpec, abortSignal) =>
    askQuitWithFallback(
      {
        port: quitAskPort(),
        native: (d, signal) => {
          // Dock→退出 时应用可能不在前台,不挂父窗口的框会画在别的应用后面。人刚说了要退这个应用,
          // 把它拉到前面不算抢焦点。走 nav.ts 的 bringToFront(null):后台模式(e2e)第一行就早退,
          // darwin 上 `app.focus({ steal: true })`,不碰窗口 —— 主进程里抢前台只许走那几个受守卫的
          // 落点(background-window.test.ts 点名),别在这儿另写一份。
          bringToFront(null)
          // ⚠️ `signal` 只在 Linux / Windows 上管用:macOS 上不挂父窗口的框是**同步** runModal,
          //    Electron 文档明写它不认 signal。所以 mac 上"框开着时系统要关机"撤不掉那个框 ——
          //    最坏情况是关机被这个框挡一下、人看见它点一下「退出」。见下面 powerMonitor 那段。
          //    (界面那条路没有这个问题:撤框就是发一声 quit-dismiss。)
          return dialog.showMessageBox({ ...d, signal }).then((r) => r.response)
        },
        ackMs: QUIT_ACK_MS
      },
      dialogSpec,
      abortSignal
    ),
  quit: () => app.quit()
})

/** 不问、直接退。给"不是人想走"的那几条退出路用(见 quit-guard.ts 文件头的清单)。 */
function quitWithoutAsking(reason: QuitExemption): void {
  quitGuard.exempt(reason)
  app.quit()
}

// 键盘快捷键的路由(前缀键状态机、项目切换预览态、宏、分层 keymap 解析……)P4-8
// (2026-09-06)整体搬去了 `shortcut-router.ts` —— 那份文件自己的头注释里有完整说明。
// 这里只留 7 个入口函数,createWindow / web-contents-created / whenReady 三处调它们。

// ── `selena://` 深链 ─────────────────────────────────────────────────────────
//
// 唯一的调用方是通知中心小组件(它那个 `+`,以及点空白处的「打开 Selena」)。
// 认得的动作只有两条,白名单和"为什么不能往里加动作"写在 selena-url.ts。
//
// ⚠️ `open-url` 必须在 **whenReady 之前**就挂上:macOS 会在 app 还没 ready 的时候就把
// URL 投过来(冷启动那一下就是),晚挂 = 那一次点击静默丢掉。所以先攒着,ready 之后再放。
let urlQueue: string[] = []
let appReady = false

function handleSelenaUrl(raw: string): void {
  if (!appReady) {
    urlQueue.push(raw)
    return
  }
  const action = parseSelenaUrl(raw)
  if (!action) {
    console.log('[url] 不认的 selena:// 动作,忽略:', raw)
    return
  }
  // **走 navigateTo,不自己 show/focus** —— 把窗口顶到眼前全仓只有 nav.ts 一个落点
  // (background-window.test.ts 数着的),而且 nav.ts 文件头 2026-08-18 那段注释就预判了
  // 这个调用方:「哪天多一个调用点(IPC 唤起、**命令行深链**、手机端点一条推送)」。
  // 白捡的还有冷启动那一下:一扇窗都没有时它会把 target 存进 pending,窗口建好再补投 ——
  // 自己写的话这里就得再发明一次那套排队。
  navigateTo(action.kind === 'task-new' ? { kind: 'tasks', create: true } : { kind: 'app' })
}

app.on('open-url', (event, url) => {
  event.preventDefault()
  handleSelenaUrl(url)
})

function createWindow(): BrowserWindow {
  // 开机配色快照 —— **必须在建窗口之前**取(loadState() 是同步的,见 store.ts)。
  // 用两路:下面的 backgroundColor,和 webPreferences.additionalArguments。
  // 治的是"选了点阵皮,启动先闪一段 Selena 浅色"那个 bug,三段成因见 shared/skin-boot.ts。
  const bootState = loadState()
  bootMark('load-state')
  const bootSkin = bootState.skinId ?? DEFAULT_SKIN_ID
  const boot: SkinBoot = {
    skinId: bootSkin,
    theme: bootState.theme,
    // theme==='auto' 时"算不算深"只有 OS 知道 —— 主进程这边的答案是 nativeTheme。
    dark: bootState.theme === 'dark' || (bootState.theme === 'auto' && nativeTheme.shouldUseDarkColors)
  }
  const bootSkinDecl = resolveSkinForBoot(boot.skinId)
  const bootBg = bootBackground(bootSkinDecl.bootBg, boot.theme, nativeTheme.shouldUseDarkColors)
  if (!BUILTIN_SKINS.some((x) => x.id === bootSkinDecl.id)) boot.bg = bootBg

  // macOS: hide the OS title bar (traffic lights stay, inset) and give the window
  // a frosted (vibrancy) backdrop. Our custom .titlebar becomes the drag region and
  // pads left for the floating traffic lights — see styles.css [data-platform="darwin"].
  // Other platforms keep the standard frame + solid background.
  const platformChrome: BrowserWindowConstructorOptions =
    process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          // ⚠️ 灯的位置**不再写在这儿**。原来是 `trafficLightPosition: { x: 16, y: 14 }` ——
          //    一个按 selena 皮条高 47 手算的常数,而它要对付的是三个变量:四套皮的条高
          //    (实测 47/48/47/40)、倒影皮那档由字体度量撑出来的高、以及渲染层缩放
          //    (⌘+/⌘-,menu.ts 的 zoomIn/zoomOut role)。一个常数对不上,实测四套皮里只有
          //    倒影是准的,另外三套常态偏 6px;zoom≠1 时四套全偏。
          //    改成运行时下发:渲染层量出磁贴中心 → 主进程乘 zoomFactor →
          //    `setWindowButtonPosition`。见 ../shared/traffic-lights.ts 与 ./traffic-lights.ts。
          vibrancy: 'sidebar',
          visualEffectState: 'active',
          backgroundColor: '#00000000'
        }
      : // Windows/Linux draw the window icon from this option (taskbar + title bar);
        // macOS ignores it and uses the Dock icon set via app.dock below.
        //
        // ⚠️ backgroundColor 原来写死 `#f5f6f8`(= Selena 浅色档的 --bg)。窗口在渲染层画出
        //    第一帧**之前**就用它铺底,所以存档里是点阵皮时,启动必然先闪一片浅色。
        //    现在按实际生效的皮 + 明暗态取,色值是皮肤清单的 `bootBg`(shared/skin-catalog.ts,
        //    配了机器断言盯着它和 CSS 的 --bg 不许漂)。插件皮的 bootBg 由加载闸 G4 盯着
        //    (main/skins/gate.ts),没过闸 / 插件停用时这里解出来的就是 selena,和渲染层画的一致。
        //    macOS 那一支**刻意不动**:它是 `#00000000` + vibrancy,底色由毛玻璃给,填一个
        //    实色进去就把毛玻璃盖死了。
        {
          backgroundColor: bootBg,
          ...(appIcon.isEmpty() ? {} : { icon: appIcon })
        }

  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 450,
    minHeight: 600,
    show: false,
    title: 'Selena',
    autoHideMenuBar: true,
    ...platformChrome,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 开机配色快照,给 preload 同步读(→ window.api.boot → main.tsx 在挂 React 之前就
      // 盖到 <html> 上)。**不开新 channel**:这是一个只在开机存在、之后再也不变的值,
      // 走 argv 就不可能有"渲染层先画一帧、IPC 才回来"的时序(那正是这个 bug 的成因 ③)。
      additionalArguments: [SKIN_BOOT_ARG + JSON.stringify(boot)],
      // Secure defaults — stated explicitly to document intent and guard against
      // any future change to Electron's defaults (设计文档 §3 / ADR #2).
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // 编辑器里 .pdf 的预览**只靠这一个开关成立** —— Chromium 的 PDF 阅读器是个内建插件,
      // 关着的时候那枚 iframe 拿到的是 `ERR_BLOCKED_BY_CLIENT`(不是下载、不是白屏,是一条
      // 只在 did-fail-load 里看得见的失败),屏幕上就是一片空白。2026-08-19 实测四组:
      //
      //   plugins=off + sandbox="allow-scripts"           → BLOCKED_BY_CLIENT,空白
      //   plugins=on  + sandbox="allow-scripts"           → 一样 BLOCKED
      //   plugins=on  + sandbox="… allow-same-origin"     → 一样 BLOCKED
      //   plugins=on  + **不带 sandbox 属性**              → 渲出来了(阅读器底色 #353535、纸面白)
      //
      // 所以 pdf 那枚 iframe 刻意**不带** sandbox(见 editor/index.tsx 的预览分支),html 那枚
      // 照旧带 —— 两者的取舍不一样,别顺手统一。
      // 打开插件多出来的面只有 PDFium 这一个(PPAPI/NaCl/Flash 早就从 Chromium 里删干净了),
      // 而它读得到的字节仍然被 selena-preview: 的 allowedRoots 关着。
      plugins: true
    }
  })

  // ⚠️ **必须在窗口能收到广播的那一刻记下事件环的位置**(不是渲染层挂载的时候):
  // 窗口从存在起就收得到每一条,所以它只缺「上一次 store:save → 现在」这一段。
  // 记晚了就会把它已经收过的那些再补一遍,而 applyEvent 不幂等(会多出卡片)。
  // ⚠️ **id 必须在这儿先取出来**。`destroyed` 烧到的时候窗口已经拆了,而 `BrowserWindow` 的
  //    `.webContents` 取值器对已销毁的窗口是**抛** `TypeError: Object has been destroyed` ——
  //    抛在 EventEmitter 的 onceWrapper 里没有任何人接,直接 uncaughtException → `app.exit(1)`。
  //    症状是"关掉一扇窗,整个应用跟着退",而看起来像是随机崩(2026-08-27 实测到过一次)。
  bootMark('new-browserwindow')
  // 红黄绿灯跟着品牌磁贴走(macOS only)。必须在这儿、在窗口刚造好时接 —— 它头一件事就是
  // 把开机兜底位置摆上,晚了就会先闪一下 macOS 的默认位置。
  attachTrafficLights(mainWindow)
  const openedId = mainWindow.webContents.id
  noteWindowOpened(openedId)
  mainWindow.webContents.once('destroyed', () => forgetWindow(openedId))

  // 点通知要送到哪扇窗户。**登记而不是现场 getAllWindows()[0] 猜** —— 应用内浏览器和登录
  // 终端也会开 BrowserWindow,猜错就是把用户正看的网页窗口抢到前台(见 nav.ts 文件头)。
  registerNavWindow(mainWindow)

  // 渲染层的 console 收进同一条流。**它此前没有任何留痕** —— 渲染进程的 console 不进
  // `npm run dev` 那个终端(它在 DevTools 里),而打包版根本开不了 DevTools。于是渲染层
  // 那些 catch 里的 warn 是真的写给谁都看不见的地方。
  //
  // ⚠️ 刻意挂在**主窗口**上,不挂 `app.on('web-contents-created')`:后者会把项目预览、
  //    应用内浏览器 —— 也就是**用户自己打开的网页** —— 的 console 也收进来。那既是噪音,
  //    也是一条"把外部页面的内容写进本机日志"的路,不该顺手打开。
  mainWindow.webContents.on('console-message', (details) => {
    const level = details.level === 'warning' ? 'warn' : details.level === 'error' ? 'error' : details.level
    // dev 期的固定噪音,一条不落地滤掉:Vite HMR 每次热更都来一遍;React 那句
    // 「Download the React DevTools」每次启动一条,而且它是 `console.log('%c…', css)` ——
    // Electron 给的是**没代入参数的原始格式串**,那个 `%c` 和末尾的 `font-weight:bold`
    // 会原样进日志,读起来像坏了。
    const msg = details.message
    if (msg.startsWith('[vite]') || msg.includes('react.dev/link/react-devtools')) return
    // 手势调试档:渲染层那一侧的分派打点(`[gesture] tap pt=… hit=…`)**额外**印到 stderr。
    // 日志总线只往内存/日志面板里记,不进终端 —— 而手势是真机上唯一能定性的东西,那条
    // 「事件到了但没命中」的证据必须和主进程那几行 `[gesture]` 出现在同一条流里才对得上。
    if (gestureDebug() && msg.startsWith('[gesture]')) console.error(`${msg} (ui)`)
    noteExternalLog(level, msg, 'ui')
  })

  mainWindow.on('ready-to-show', () => {
    // SELENA_BACKGROUND=1 (e2e / 自动化):**一帧都不上屏** —— 这里什么都不做,窗口
    // 自始至终没有被 show 过。跑测试时用户还在别的窗口里干活,而一轮套件有二十几次
    // 冷启动,每次闪一下 + 一段缩进 Dock 的动画是不可接受的。
    //
    // 「不 show 就不出帧了吧?」—— 不会。**脱开调试器**单独量的三态对照(复跑脚本见
    // scratchpad 里的 never2.cjs 思路,判据同 e2e/invisible-probe.mjs 的 IV2/IV3):
    //
    //   从来没 show 过        visibilityState=visible   rAF 60/s   capturePage 跟得上
    //   showInactive+minimize visibilityState=hidden    rAF  0/s   帧差一步
    //   show 之后再 hide()    visibilityState=hidden    rAF  0/s   帧差一步
    //
    // 原因:minimize()/hide() 会把 WebContents **显式**标成 hidden(rAF 停摆、合成不再
    // 提交);而从来没 show 过的窗口,Chromium 仍认为自己可见、照常出帧,只是那张 NSWindow
    // 从没被 order in —— 屏幕上一个像素都没有。
    //
    // ⚠️ **但别把这张表读成"旧做法把 e2e 测糊了"** —— 那是错的,已实测:Playwright 的
    // CDP 连接一挂上,最小化的窗口照样报 visible、rAF 照样 60/s(关掉焦点模拟、detach 掉
    // 额外 session 都改不了这一点,主连接本身就是驱动通道)。也就是说这行差异**只在没有
    // 调试器时**显现,而 e2e 里永远有。所以这一改的收益就是它字面上那句:**0 帧上屏**;
    // 渲染这条轴上它"不比旧做法差"(有调试器时一样,没调试器时更好),不要给它多记功劳。
    // 派生的一条:这也意味着"谁把 minimize 加回去"在运行期抓不到 —— 那道闸只能在源码层,
    // 见 background-window.test.ts。
    //
    // 刻意不用另外三条路:offscreen 渲染(掉 GPU 合成/vibrancy,而这套断言里有一批量的
    // 正是 backdrop-filter 与物理像素)、挪到屏幕外(macOS 会把窗口夹回来,总留一条边)、
    // show 之后 setOpacity(0)(一块看不见但仍在的窗口,更糟)。「放到第 2 个桌面(Space)」
    // 没有公开 API —— macOS 只让用户自己拖,Electron 只给了"在所有桌面都可见"的反面。
    //
    // 想亲眼看着测试跑:`SELENA_E2E_FOREGROUND=1 npm run e2e`(harness 那时不设本变量)。
    bootMark('ready-to-show')
    if (!BACKGROUND_MODE) mainWindow.show()
  })

  mainWindow.webContents.once('did-finish-load', () => {
    // 启动计时:渲染层把首屏那批模块都拉完了。SELENA_BOOT_TRACE=1 之外什么都不做。
    bootMark('did-finish-load')
    // Linux 的 Wayland 会话里 `ready-to-show` 时有时无(electron/electron#48859,到 Electron 44 仍没修):
    // 不来的那次窗口就永远不出现,进程却好好活着 —— 用户看到的是"点了图标,什么都没有"。
    // 2026-12-30 在 Ubuntu 26.04 / GNOME 50 上实测 7 次启动有 6 次不来。页面加载完还没上屏就在这儿补一次。
    if (process.platform !== 'linux' || mainWindow.isVisible()) return
    if (!BACKGROUND_MODE) mainWindow.show()
  })

  // App keyboard shortcuts — intercepted BEFORE OS/menu accelerators. Routing itself
  // lives in shortcut-router.ts (handleWindowInput); also attached to the preview
  // view below so they fire even when the native preview has focus.
  // Capture the webContents (and its id) while the window is ALIVE. The 'closed'
  // handler below runs AFTER the window is destroyed, and `mainWindow.webContents`
  // is a getter that throws "Object has been destroyed" at that point — so the
  // handler must reference these captured locals, never re-read off mainWindow.
  const wc = mainWindow.webContents
  const wcId = wc.id
  setUiRenderer(wc)
  wc.on('before-input-event', (event, input) => {
    if (handleWindowInput(input, wc)) event.preventDefault()
  })
  // 焦点离开这个窗口以后就不会再有 keyUp —— 编号必须在这里熄灭,否则回来时还亮着。
  // 前缀键的等待态同理:键盘焦点都不在这儿了,「正等着你按下一记」就不成立了。
  mainWindow.on('blur', () => onWindowBlurOrHide(wc))
  mainWindow.on('hide', () => onWindowBlurOrHide(wc))
  // UX-1 横幅的「人看不看得见」:窗口这一层的前台 / 后台推给渲染层(理由见 window-active.ts)。
  wireWindowActive(mainWindow, wc)

  // The UI renderer crashed (blanks the window instead of closing it). Record the
  // reason — same rationale as the main-process crash logger above.
  //
  // 只记真崩溃:'clean-exit' 是我们自己关窗/退出时渲染进程的正常离场,把它也记下来既是噪音,
  // 又恰好是 2026-07-27 那场 25 GB 洪水的**引信**(日志里第一条就是它)。判据与上面
  // child-process-gone 同源。
  wc.on('render-process-gone', (_e, details) => {
    if (!REAL_CRASH_REASONS.has(details.reason)) return
    logFatal('ui-render-process-gone', new Error(`reason=${details.reason} exitCode=${details.exitCode}`))
  })

  // Embedded previews: a registry of native WebContentsViews (one per right-side
  // site tab), each pinned to the renderer's right-pane host rect (bounds fed over
  // IPC). Registered so IPC handlers can drive it.
  // 秘书独立 WebContentsView(2026-10-01,Stage 1)——一个窗口最多一个,懒创建,见
  // butler-view.ts 文件头。这里只是把 manager 实例登记进 ctx,真正建原生 view 要等第一条
  // `butler-view:sync`(butler-view-ipc.ts)。
  const butlerView = new ButlerViewManager()
  setButlerView(wcId, butlerView, mainWindow)

  const preview = new PreviewRegistry(
    mainWindow,
    (viewId, err) => {
      if (!wc.isDestroyed()) wc.send(CH.preview.error, { viewId, ...err })
    },
    // ⌘F 在预览容器里的战果(命中数 + 停在第几个)。查找栏拿它画 `3/17` —— 那两个数字
    // 渲染层自己算不出来:那份文档不在这个进程里。
    (viewId, r) => {
      if (!wc.isDestroyed()) wc.send(CH.preview.found, { viewId, ...r })
    },
    // 新开一个 site 标签页 = 新建一块原生 view,天然排在秘书前面(=盖住秘书)——秘书 view
    // 如果已经建过,这里让它重新顶到最前。还没建过(懒创建还没触发)就什么都不用做。
    () => {
      if (butlerView.hasView()) butlerView.bringToFront()
    },
    // 预览里的页面开了同站标签(被收养成新视图)/ 页面自己关掉了 —— 标签条在渲染层,得告诉它。
    {
      onPopupOpened: (e) => {
        if (!wc.isDestroyed()) wc.send(CH.preview.popupOpened, e)
      },
      onViewGone: (viewId) => {
        if (!wc.isDestroyed()) wc.send(CH.preview.viewGone, viewId)
      }
    }
  )
  setPreview(wcId, preview)

  // ── Magic Mouse / 触控板的两个手势(2026-09-09,整段背景在 gestures.ts 文件头)──────
  //
  // ① 双指轻点 → 只是**报一声**给渲染层:"点在哪块面板上"由它按自己记的指针位置去判
  //    (事件里没有坐标)。⚠️ 原生预览视图那块**不走这条路** —— 它的鼠标事件压根不进渲染
  //    进程,双指轻点接在那块视图自己的 webContents 上(见 preview.ts 的 attachDoubleTap)。
  // ② 横扫 → 先问**原生** site 预览:指针压在某块看得见的预览视图上、而且那一页还退得动,
  //    就走那一页自己的浏览历史;否则把方向**报给渲染层**,由它按指针位置决定要不要动
  //    (只有压在 md/html/图片那类预览面板上才前进后退,见 renderer/gesture-zoom.ts)。
  //    这个先后不能反:预览铺开时它占着大半个窗口,那时人横扫要的显然是那一页。
  //
  // ⚠️ 这里原先是"否则一律 `fireGestureNav(nav)`"—— 即没命中原生预览就直接推跳转环。
  //    那一版在**对话上横扫也会跳**,而用户的原话是「左右扫前进后退我希望是在预览中」。
  //    根因不是通道选错,是**只有渲染层知道指针压着哪块面板**(那几块是 DOM,不是原生视图)。
  attachDoubleTap(wc, () => {
    if (!wc.isDestroyed()) wc.send(CH.gesture.doubleTap)
  })
  attachSwipe(mainWindow, (nav) => {
    const pt = cursorInContent(mainWindow)
    if (pt && preview.navAt(pt.x, pt.y, nav)) return
    if (!wc.isDestroyed()) wc.send(CH.gesture.swipe, nav)
  })

  // 关整扇窗之前问一句。**第二层**防护 —— 第一层是 menu.ts 把 ⌘W 从「关闭窗口」手里拿走了,
  // 那才是「很容易误操作」的根因。剩下这两条路仍然一按就没:红灯、以及新的 ⇧⌘W。
  // 关掉的是整扇窗:所有对话、所有面板、右侧预览一起没,而它没有撤销。
  //
  // ── 这句话现在由**界面自己**说(2026-08-16 换的)────────────────────────────────
  // 在此之前是 `dialog.showMessageBox` 弹的系统面板:Electron 图标、系统按钮、系统字体,
  // 和 Selena 整套皮完全两回事 —— 用户的原话是「测试过程中关闭窗口会有系统弹窗」。
  // 现在的形状是**主进程发问 → 渲染层画框 → 渲染层作答**(shared/api/system.ts 的 CloseGuardApi)。
  // 原生框只剩**兜底**一个身份,见 askNative:渲染层死了 / 白屏了 / 没在 ACK 内应声时才上。
  //
  // 三种情况一次都不问,每一条都不是可选的:
  //  · BACKGROUND_MODE —— e2e 里没人按按钮,弹一次就是整套套件挂死在那儿(20+ 次冷启动)。
  //  · appQuitting —— ⌘Q / Dock→退出,而且**已经过了上游那道 ⌘Q 确认**(quit-guard.ts)。
  //    这里原先的理由是「人已经按过一次"我要走了",再问是二次打扰」——用户 2026-11-07 拍板
  //    改了那个立场(11-11 起每次都问):⌘Q **要问一次**,只是
  //    问在 before-quit 那一层,不在这儿。到这儿时要不要走已经问过了,再问"关不关整扇窗"
  //    才是真的二次打扰。
  //  · closeConfirmed —— 问是**异步**的,所以确认之后要自己再 close() 一次;
  //    那一次必须放行,否则就是个关不掉的窗口。
  //  · closeAsking —— 框已经在屏幕上了就别再弹一个。没有这道闸,连按几次 ⇧⌘W 会叠出
  //    一摞一模一样的确认框,得一个个点掉才走得掉。
  //
  // ⚠️ `closeAsking` 是**三态**不是布尔:'renderer'(在等界面回话)/ 'native'(已经退回原生框)/
  //    null(没在问)。两态不够用 —— ACK 超时退回原生之后,渲染层那句迟到的回答仍然会到,
  //    而那时窗口的去留已经交给原生框了。分不清是谁在问,就会出现"点了原生框的取消、
  //    窗口却被那句迟到的确认关掉"。
  const CLOSE_ACK_MS = 1500
  let closeConfirmed = false
  let closeAsking: 'renderer' | 'native' | null = null
  let closeAckTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 这次关窗该怎么问 —— 和 ⌘Q 那句同一套计数,后果按实际情况写(quit-guard.ts 的 planCloseConfirm)。
   * 每次关窗现算:数会变,"是不是最后一扇窗"也会变(应用内浏览器、登录终端也是 BrowserWindow)。
   * ⚠️ 数不出来(抛)也照样问,只是正文换成不带计数的那句 —— 守卫绝不能因为数数失败就放行。
   */
  const closeText = (): CloseText => {
    let losses: QuitLosses | null = null
    try {
      losses = currentLosses()
    } catch (err) {
      console.warn('[close-guard] 数不出关窗会牵动什么,正文改用不带计数的那句:', err)
    }
    // 非 macOS 上关掉最后一扇窗 ⇒ window-all-closed ⇒ 直接退出(不再问 ⌘Q 那句),框得照实说。
    const others = BrowserWindow.getAllWindows().filter((w) => w !== mainWindow && !w.isDestroyed()).length
    return planCloseConfirm(losses, { willQuit: process.platform !== 'darwin' && others === 0, darwin: process.platform === 'darwin' })
  }

  const clearAckTimer = (): void => {
    if (closeAckTimer === null) return
    clearTimeout(closeAckTimer)
    closeAckTimer = null
  }

  /**
   * 兜底的原生确认框。渲染层不能作答时唯一的出路 —— 丑,但**一定看得见**。
   *
   * ⚠️ **刻意不传 `mainWindow`。** 传了就是 window-modal sheet —— 它从父窗口标题栏下缘
   *    滑出、绘制寄生在父窗口的窗口层上,而这扇窗是 `titleBarStyle:'hiddenInset'` +
   *    `backgroundColor:'#00000000'` + `vibrancy:'sidebar'`(见上面 BrowserWindow 的
   *    darwin 档),透明无标题栏窗口上挂 sheet 在 macOS 上是已知的脆弱组合。
   *    2026-08-16 用户报的正是这个形状:「⇧⌘W 没有关闭窗口的效果,但会失焦」——
   *    失焦说明 sheet 确实挂上了(挂上就抢走 key window),没关掉说明他压根没看见它。
   *    不传 parent 拿到的是一扇独立的应用级模态面板,自己绘制、**一定看得见**。
   */
  const askNative = (t: CloseText): void => {
    closeAsking = 'native'
    void dialog
      .showMessageBox({
        type: 'warning',
        // ⚠️ 顺序就是屏幕上从左到右的顺序,而 defaultId / cancelId 是**下标**。
        //    防误触的闸只有一条:默认项必须是"什么都不发生"那一个 —— 回车和 Esc 都落在取消上。
        //    (应用内那个框守同一条纪律,见 renderer/overlays.tsx 的 CloseConfirm。)
        buttons: ['取消', t.ok],
        defaultId: 0,
        cancelId: 0,
        message: t.message,
        // 正文和界面那张卡同一份(closeText,拼法见 quit-guard.ts 的 planCloseConfirm)。
        detail: t.detail
      })
      .then(({ response }) => {
        closeAsking = null
        if (response !== 1) return
        closeConfirmed = true
        mainWindow.close()
      })
      .catch((err: unknown) => {
        // ⚠️ 弹不出来时**什么都不关**。这里第一版写的是"宁可关掉,也不要一扇关不掉的窗",
        //    2026-08-16 的 e2e 当场打脸:探针里真 dialog 一 reject,整扇窗**一声不吭地
        //    消失了** —— 那正是这个守卫存在的意义所反对的事(所有对话、面板、预览一起没,
        //    没有撤销,而且连那句"要关吗"都没来得及问出口)。
        //
        //    原来那句担心("会不会把人锁在一扇关不掉的窗里")站不住脚:⌘Q / Dock 右键退出 /
        //    菜单栏「Selena → 退出」走的是 `appQuitting`,这个守卫**第一行就放行**。
        //    退路一直都在,从来不存在锁死(2026-11-11 起 ⌘Q 每次都会先问一句
        //    「退出 Selena?」,但那个框弹不出来时是**照样退**,见 quit-guard.ts —— 退路仍在)。
        //    两害相权 —— "这一次没关掉"是可逆的(再按一次),
        //    "没问就关了"不可逆。
        //
        //    console 已经被 log-bus 接管(installLogBus),所以这一句进得了日志页;
        //    它是"我按了 ⇧⌘W 没反应"这个报告唯一的线索。
        closeAsking = null
        console.error('[close-guard] 确认框弹不出来,这次不关窗:', err)
      })
  }

  // 「框已经在屏幕上了」。收到它才把兜底计时器撤掉 —— 在此之前,"渲染层白屏了"和
  // "人还没决定"在主进程这边长得一模一样,而前者必须退回原生框,后者必须一直等下去。
  const onCloseShowing = (e: Electron.IpcMainEvent): void => {
    if (e.sender !== wc || closeAsking !== 'renderer') return
    clearAckTimer()
  }

  const onCloseAnswer = (e: Electron.IpcMainEvent, raw: unknown): void => {
    // `closeAsking !== 'renderer'` 挡的是**迟到的回答**:ACK 超时之后窗口的去留已经交给
    // 原生框了,这时候再认渲染层那一句,就成了"点了原生框的取消、窗口却被关掉"。
    if (e.sender !== wc || closeAsking !== 'renderer') return
    clearAckTimer()
    closeAsking = null
    if (raw !== true) return
    closeConfirmed = true
    mainWindow.close()
  }

  ipcMain.on(CH.closeGuard.showing, onCloseShowing)
  ipcMain.on(CH.closeGuard.answer, onCloseAnswer)

  mainWindow.on('close', (e) => {
    if (BACKGROUND_MODE || appQuitting || closeConfirmed) return
    e.preventDefault()
    if (closeAsking) return
    const text = closeText()
    // 窗口可能正缩在 Dock 里(⌘M 之后从菜单栏点的「关闭窗口」)。不摆正的话,框画出来了
    // 人也看不见它 —— 应用内的框在窗口**里面**,窗口不在屏幕上它就等于不存在
    // (这一点比原生框更严格:那个是应用级面板,窗口缩着也照样浮出来)。
    if (mainWindow.isMinimized()) mainWindow.restore()
    // 渲染进程已经不在了(崩溃 / 正在销毁)⇒ 连问都问不出去,直接走兜底。
    if (wc.isDestroyed() || wc.isCrashed()) {
      console.warn('[close-guard] 渲染进程不可用,直接用原生确认框')
      askNative(text)
      return
    }
    closeAsking = 'renderer'
    wc.send(CH.closeGuard.ask, text)
    closeAckTimer = setTimeout(() => {
      closeAckTimer = null
      if (closeAsking !== 'renderer') return
      // 没应声 = 渲染层挂了 / 白屏了 / 那段 JS 根本没跑起来。**不能**就这么算了:
      // 那样这扇窗会变成"关不掉,而且连问都问不出来"。退回原生框,它不依赖渲染层。
      console.warn(`[close-guard] 渲染层 ${CLOSE_ACK_MS}ms 内没应声,退回原生确认框`)
      askNative(text)
    }, CLOSE_ACK_MS)
  })

  // ⌘Q 那道确认不拦的场景:**Windows 的注销 / 关机 / 重启**。那边没有 powerMonitor 'shutdown'
  // (它只在 linux/darwin 上发),系统结束会话的通知是挂在窗口上的这两个事件。
  // 收到 query-session-end 就豁免,不等 session-end:前者是"系统在问能不能结束",那时退出
  // 就可能开始了。代价是别的应用否决了这次注销时,Selena 之后的 ⌘Q 不再问 —— 不对称地
  // 偏向"别挡关机",那是更不能接受的那一边。(这台产品只在 macOS 上用,这段没有真机验证过。)
  if (process.platform === 'win32') {
    mainWindow.on('query-session-end', () => quitGuard.exempt('system-shutdown'))
    mainWindow.on('session-end', () => quitGuard.exempt('system-shutdown'))
  }

  mainWindow.on('closed', () => {
    clearUiRendererIfCurrent(wc)
    clearAckTimer()
    // macOS 上点 Dock 会再建一扇窗(app.on('activate')),那时会再挂一对同名监听 ——
    // 不摘的话它们会越堆越多,而旧的那对捏着**已经销毁**的 mainWindow。
    ipcMain.removeListener(CH.closeGuard.showing, onCloseShowing)
    ipcMain.removeListener(CH.closeGuard.answer, onCloseAnswer)
    clearPreview(wcId)
    preview.destroyAll()
    clearButlerView(wcId)
  })

  // electron-vite convention: in `dev` it injects ELECTRON_RENDERER_URL (the Vite
  // dev-server URL, with HMR); in build/preview it is unset, so load the bundled
  // HTML from out/renderer.
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) {
    void mainWindow.loadURL(rendererUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
  bootMark('load-url-issued')
  return mainWindow
}

/**
 * 启动期的图片边车 GC —— 挪到第一个窗口 `ready-to-show` 之后、让出一拍再跑(2026-10-30)。
 *
 * 原先它挡在 `createWindow()` 前面同步跑:`loadState()` 读+解析整份 selena-state.json、
 * 递归走一遍、再对 images/ 下每个没被引用的文件 stat 一次 —— 这些全压在首屏之前,而 GC
 * 晚几秒对谁都没有影响。
 *
 * **为什么挪得动**(逐条核过的顺序依赖):
 *  ① 窗口起来之后渲染层可能新存图 —— 新文件 mtime 在 `GC_GRACE_MS`(10 分钟)以内,一律不删;
 *  ② 渲染层已经 `store:save` 过的话,`loadState()` 回的是内存里那份 `pending`(比盘上新);
 *  ③ 调用方手里的引用只可能来自盘上那份 state 或刚存的图,前者被扫到、后者被 ① 放过。
 *     唯一的缝是"老孤儿被再存一次"(内容寻址,文件已在就不重写,mtime 还是几天前)——
 *     这条缝原先被"GC 在一切之前"挡着,挪了之后靠 `saveImageBytes` 命中已有文件时把 mtime
 *     拨到现在来堵(images.test.ts「老孤儿被再存一次」钉着);
 *  ④ `registerImageProtocol()` 和 GC 无关,仍留在窗口之前(首屏就要按协议取图)。
 *
 * 只跑一次(dock 点开重建窗口不再跑);窗口迟迟不 ready(加载失败等)时 15 秒兜底照跑。
 * `SELENA_BOOT_TRACE=1` 时 `image-gc` 那一行的增量就是 GC 本身的耗时。
 */
function scheduleStartupImageGc(win: BrowserWindow): void {
  let done = false
  const run = (): void => {
    if (done) return
    done = true
    clearTimeout(fallback)
    bootMark('image-gc-start')
    // 聊天记录里的图片 id 在 tab-cold/ 里,不在 state 里了 —— 漏掉这一份就是把所有聊天截图当孤儿删掉。
    // 读盘走线程池(通常 store:load 已经读过,全是缓存命中)。
    const st = loadState()
    void loadAllColdLogs(st.tabs.map((t) => t.id)).then((logs) => {
      gcImages([st, [...logs.values()], getButlerSnapshot(), getTasksSnapshot()])
      bootMark('image-gc')
    })
  }
  const fallback = setTimeout(run, 15_000)
  win.once('ready-to-show', () => setImmediate(run))
}

// Global lockdown for EVERY webContents (main window, preview views, popups, the in-app
// browser). Window-open routing and the top-level navigation guard live in window-open.ts
// (rules: web-surfaces.ts) — ONE setWindowOpenHandler per webContents, never another one
// elsewhere (a second one silently overrides this). Dev-safe: the initial loadURL/loadFile
// do not fire will-navigate, Vite HMR runs over websockets (not a top-level nav), and a
// full page reload is same-origin so it is allowed.
app.on('web-contents-created', (_event, contents) => {
  // Forward app shortcuts captured while the native preview view has focus to the
  // main UI renderer (the main window has its own handler). Membership is checked at
  // input time, by which point the preview's id is registered.
  contents.on('before-input-event', (event, input) => {
    // 编号的浮现/熄灭:主窗口里的**每一个**内嵌 view 都数(预览、以后新加的任何一种)——
    // 焦点一旦落进去,渲染层就一个键盘事件都收不到,而「松手了没有」漏判一次数字就赖着不走
    // (用户实测报的正是这个)。只读修饰键、不拦事件,所以对不吃快捷键的 view 也无副作用。
    // 应用内浏览器、页面开出来的子窗是**另一扇窗**,它们的按键与这边的标签无关,跳过。
    const preview = profileOf(contents.id).kind === 'preview'
    const butler = preview ? undefined : ButlerViewManager.forContentsId(contents.id)
    if (isInMainWindow(contents.id))
      trackModsFor(input, { id: contents.id, kind: preview ? 'preview' : butler ? 'butler' : 'page' })
    if (preview) {
      // 走到这一句就说明焦点确实在**原生预览视图**里(上一行已经按登记表筛过)——
      // handlePreviewInput 自己会用 PREVIEW_LAYERS,不看渲染层报的那一格(它报的是"渲染层里
      // 焦点在哪块面板",而此刻焦点根本不在渲染层)。
      if (handlePreviewInput(input)) event.preventDefault()
      return
    }
    // 秘书自己是独立 WebContentsView(Stage 4,见 shortcut-router.ts 的 handleButlerInput 头
    // 注),有自己真实的 DOM 和层报,不走 PREVIEW_LAYERS 那种代判。
    if (butler && handleButlerInput(input, contents, () => butler.takeKeyboard())) event.preventDefault()
  })
  contents.on('focus', () => {
    if (profileOf(contents.id).kind === 'preview') notePreviewFocus()
  })
  attachSurfaceGuards(contents)
})

app
  .whenReady()
  .then(() => {
    bootMark('app-ready')
    // selena-state.json 还是旧格式(tabs[].log 内联)⇒ 提示跑一次性迁移脚本,然后退出。
    // **不在这里迁移**(迁移是独立脚本,不进 Selena 的逻辑),也**不能硬着头皮起来** ——
    // coerce 不认内联 log,第一次保存就会拿一份没有聊天记录的 state 把旧文件盖掉。
    // app.exit 不发 before-quit,flushAllStores 不会跑,盘上一个字节都不动。
    if (stateHasInlineLogs()) {
      const dir = app.getPath('userData')
      dialog.showMessageBoxSync({
        type: 'error',
        message: '聊天记录还是旧格式,需要先迁移一次',
        detail:
          `${join(dir, 'selena-state.json')} 里还带着内联的聊天记录。\n\n` +
          `在 Selena 仓库里运行(迁移前会自动备份成 selena-state.json.pre-split):\n` +
          `node scripts/migrate-state-split.mjs "${dir}"\n\n然后重新打开 Selena。`
      })
      app.exit(1)
      return
    }
    // 语音输入需要麦克风;放行 media/audioCapture,其余设备/媒体权限一律拒绝,
    // 免得未来某个依赖偷偷弹窗。(macOS 打包时还需在 Info.plist 补
    // NSMicrophoneUsageDescription + 音频输入 entitlement,否则系统会直接拒绝。)
    const allowMic = (permission: string): boolean => permission === 'media' || permission === 'audioCapture'
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(allowMic(permission))
    })
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowMic(permission))

    // ⑥d — production CSP hardening. In `dev`, index.html's permissive
    // meta CSP stays (Vite HMR needs 'unsafe-inline' + ws:). In prod we ALSO inject a
    // strict CSP response header; the browser enforces the INTERSECTION of header + meta,
    // so prod effectively gets: script-src 'self' (no inline), connect-src 'self' (no ws:),
    // plus base-uri/form-action 'self'. style-src 'unsafe-inline' (React/Monaco/xterm
    // inline styles), worker-src blob: (Monaco), img-src data: selena-img:, font-src data:
    // MUST stay. SCOPED to the app's own renderer files (under out/renderer) via URL prefix
    // so preview WebContentsViews — which render UNTRUSTED user sites — are never
    // constrained by our policy. (⚠️ 那些视图 2026-08-27 起**不在这个 session 里**了:它们搬去
    // 了一个不落盘的分区,理由见 preview.ts 文件头的「会话」那段。于是这条 URL 前缀作用域今天
    // 是双保险 —— 但**别把它删掉**:分区那一步管的是不落盘,不是给 CSP 用的,两件事各有各的命。
    // 同理,那个分区的权限 handler 也在 preview.ts 里自己挂了一份。)⚠️ Verify with `npm run build && npm start`
    // (DevTools console: no CSP violations from Monaco/xterm; user previews still render) —
    // this cannot be checked headlessly.
    if (!process.env['ELECTRON_RENDERER_URL']) {
      const rendererBase = pathToFileURL(join(__dirname, '../renderer/')).toString()
      // 与 electron.vite.config.ts 的 build-time meta 保持**逐字一致**:两者取交集,任何一边
      // 少一个 scheme 都等于被禁。(曾为 WebGL 真玻璃的 html-to-image 放开过 img-src blob: 与
      // connect-src selena-img:;那套方案已退成原生 backdrop-filter,依赖与 createObjectURL
      // 都已不在,故一并收回 —— 若日后再引入栅格化快照,两处要同时加回。)
      const PROD_CSP =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data: selena-img:; font-src 'self' data:; connect-src 'self'; " +
        "worker-src 'self' blob:; frame-src 'self' selena-preview:; media-src 'self' selena-preview:; " +
        "base-uri 'self'; form-action 'self'"
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        if (!details.url.startsWith(rendererBase)) {
          callback({ responseHeaders: details.responseHeaders })
          return
        }
        callback({
          responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [PROD_CSP] }
        })
      })
    }

    // macOS: the Dock icon comes from the running app, not the BrowserWindow — set
    // it explicitly so `dev`/`start` show the Selena icon instead of the default
    // Electron icon. (A packaged .app would instead carry icon.icns in its bundle.)
    if (process.platform === 'darwin' && app.dock && !appIcon.isEmpty()) {
      app.dock.setIcon(appIcon)
    }
    // 后台模式:摘掉 Dock 图标 = 变成 accessory 应用,启动时不会把自己切到前台
    // (光有 showInactive 还不够:macOS 会在应用首次激活时把窗口带到最前)。
    if (BACKGROUND_MODE && process.platform === 'darwin' && app.dock) {
      void app.dock.hide()
    }

    // 应用菜单 —— 把 ⌘W 从系统的「关闭窗口」手里要回来给「关闭标签」
    // (2026-08-15 之前的收款方是「复制区域」M-w,⌥ 接过 Meta 之后它搬去了 ⌥W),
    // 「编辑」里的撤销 / 重做改走我们自己那份历史。
    // **必须在 createWindow 之前**:菜单是应用级的,窗口建好之后再换,那扇窗在中间这一段
    // 仍按旧加速键响应。理由的全文在 menu.ts 文件头。
    installAppMenu(editFromMenu)

    // 设计文档 §10 第 9 条:没有账号迁移——账号表第一次不存在时只种两条
    // 种子账号(订阅/网关),不读、不改老版本的 model-config.json/harnesses.json。
    // `account-store.ts` 自己的 `load()` 里也有同一个幂等 gate 当双保险,但这里才是真正决定
    // 执行顺序的地方(必须在 registerIpcHandlers() 之前,才能保证这颗种子先于任何 IPC 落盘)。
    ensureSeedAccounts()

    // 设计文档 §10 第 11 条:MCP 那条"继承 Claude Code"的自动迁移也砍了——
    // 换成设置/扩展页一个常态按钮(`mcp:sync-claude-code`),用户自己随时点、点多少次都行,
    // 不再有启动时自动跑一次的逻辑,这里不需要再调用什么。

    bootMark('seed-accounts')

    registerIpcHandlers()
    bootMark('ipc-handlers')
    // 外部集成(项目管理平台…):登记 + 自己那组 IPC + 回读定时器(首次回读延后 20s,不抢启动)。
    startIntegrations()
    bootMark('integrations')
    // 插件:登记 IPC + 异步起插件宿主(utilityProcess),不等它。见 main/plugins/index.ts 文件头。
    startPlugins()
    bootMark('plugins')
    // 皮肤目录(内置 + 插件皮):必须在 startPlugins 之后(要读插件计划)、createWindow 之前
    // (建窗口时按实际生效那套皮的 bootBg 铺首帧底色)。
    startSkins()
    // 撞 5 小时额度后停着等的那几段对话(落盘的),重启后接着等。必须在 registerIpcHandlers 之后:
    // 真正去发话的那个函数是 agent-ipc 注册时挂上去的。
    initLimitResume()
    // 后台问答(起名 / 分类 / 秘书简报 / 插件 llm.ask…)选的是别的引擎、这一次却退回 Claude 时,
    // 记一条 🔔 说清楚为什么在花 Claude 的额度(0-9)。每种原因每个进程只记一次,见 ask-once.ts。
    setAskOnceFallbackListener((e) =>
      notifyEvent({
        key: `askonce:fallback:${e.runtime}:${e.fallback}:${e.ok ? 'ok' : 'fail'}`,
        title: e.ok ? '后台问答退回了 Claude' : '后台问答两个引擎都没答成',
        body: e.ok
          ? `${engineLabel(e.runtime)} ${askOnceFallbackWhy(e.fallback)}(${e.slot}),这一次改由 Claude 回答,用的是 Claude 的额度。同类情况本次运行不再提示。`
          : `${engineLabel(e.runtime)} ${askOnceFallbackWhy(e.fallback)}(${e.slot}),退回 Claude 也失败了:${e.error ?? '未知错误'}`,
        level: e.ok ? 'info' : 'warn',
        target: { kind: 'app' },
        banner: false
      })
    )

    // ── ⌘Q 那道确认(UX-2 ①)的两根线 ───────────────────────────────────────────
    //
    // ① 草稿计数:渲染层在数变了时推上来(shared/api/system.ts 的 reportDrafts),这里只记,
    //    退出时同步求和。文档没了就把它那份清掉 —— 草稿跟着那份文档一起没了,留着就是一个
    //    永远在问"你有草稿"的假数。渲染进程崩了也清:崩掉的那份 JS 堆里的草稿同样回不来,
    //    重新载入之后它挂载时会再报一次初值。
    const draftWatched = new WeakSet<Electron.WebContents>()
    ipcMain.on(CH.closeGuard.drafts, (e, source: unknown, count: unknown) => {
      noteDraftCount(e.sender.id, source, count)
      const sender = e.sender
      if (draftWatched.has(sender)) return
      draftWatched.add(sender)
      const id = sender.id
      sender.once('destroyed', () => forgetDraftSender(id))
      sender.on('render-process-gone', () => forgetDraftSender(id))
    })

    // ② 不拦的场景:**系统关机 / 注销 / 重启**。macOS 上这几样也会走 before-quit(系统给每个
    //    应用发退出事件),拦下来就是 "Selena 中断了关机"。powerMonitor 'shutdown' 在 linux/darwin
    //    上发(Windows 那半在 createWindow 里挂 session-end);收到就豁免,框正开着的话撤掉它直接退。
    //
    //    ⚠️ **先后是推断,没有真机验证过**:macOS 上这个事件挂的是 NSWorkspaceWillPowerOffNotification,
    //       按 Apple 文档它在"用户已经确认注销/关机"时发,应当早于发给各应用的退出事件 —— 但文档
    //       没写死先后。万一 before-quit 先到(11-11 起 ⌘Q 每次都问,不再只在有东西可丢时),最坏的结果是关机被这个框
    //       挡一下(人点「退出」就过了,框默认项虽是「取消」,系统那边的关机倒计时也会提示)。
    //       证伪的办法:mac 上留一条在跑的对话,直接点「关机」,看框弹不弹、日志里
    //       `[quit-guard]` 那几行的先后。
    //    ⚠️ powerMonitor 只能在 ready 之后用,所以挂在这儿而不是模块顶层。
    powerMonitor.on('shutdown', () => {
      console.warn('[quit-guard] 系统要关机/注销/重启,这次退出不再确认')
      quitGuard.exempt('system-shutdown')
    })

    // Serve persisted chat images over selena-img://. 没人引用的边车文件的清扫(GC)
    // 挪到了窗口 ready-to-show 之后,见 scheduleStartupImageGc —— 它扫 [state, butler 快照,
    // tasks 快照] 三份:butler 那份管自定义头像(存在 butler.json,不在渲染层的 state 里),
    // tasks 那份管待办笔记里粘的截图(漏了它每次启动都会把它们当孤儿删掉,2026-09-22 实测
    // 一份笔记里 5 张全没了,刷新也救不回来)。
    registerImageProtocol()
    // 编辑器 .html 预览的取文件通道(闸门在 fs-ipc:只有被放行过的根目录能读)。
    registerHtmlPreviewProtocol()
    bootMark('protocols')

    // 长期记忆:把旧 `PersistedState.memory` 一次性搬进 sidecar。**必须在建窗口之前** ——
    // 渲染层已经不再往那个 blob 里写 memory,它下一次整块覆写就会把旧数组写成空;晚一步搬就是
    // 静默丢掉用户手打过的所有记忆(见 main/memory.ts 的 initMemory)。
    initMemory()

    // 草稿纸:把上次崩溃前那份捡回来(正常退出时那个文件已经被删掉了,这一句什么都不做)。
    // 必须在建窗口之前 —— 渲染层一挂载就会来问 `scratch:get`。
    initScratch()
    bootMark('memory+scratch')

    // Task-manager reminder scheduler (org SCHEDULED/DEADLINE → system notifications;
    // also advances the clock heartbeat so a dangling clock caps correctly on restart).
    startTaskScheduler()
    bootMark('task-scheduler')

    // 常驻规矩的 `ask_butler` 档:把"交给秘书去办一段"这个能力注入进去。
    // **刻意用注入而不是让 butler-rules 直接 import `sendToButler`** —— 那会形成
    // butler-jobs → butler-rules → butler-ipc → butler-jobs 的模块环,而 butler-ipc 在模块顶层
    // 建 ipcMain 句柄,不值得赌它的求值顺序(见 butler-rules.ts 里那段注释)。
    setRuleAsker((prompt) => sendToButler(prompt, []))

    // 秘书调度器:遍历后台任务(核心的几条 + 插件声明的),只在 app 开着时跑,带开机补扫。
    // 常驻规矩(「按你立的规矩盯着」)也是它下面的一条 job,每分钟一跳。
    startButlerScheduler()
    bootMark('butler-scheduler')

    // 常驻卡顿探测(设置→诊断→卡顿监测):只在用户开过这个开关时才起,默认不采——
    // 见 stall-watchdog.ts 文件头。开关本身的即时启停走 stall-ipc.ts。
    if (isStallEnabled()) startStallWatchdog()
    bootMark('stall-watchdog')

    // 会议自动计时:比上面两个调度器更细的一跳(20s),会议开始/结束时自动 clock in/out。
    // 同步本身是插件的后台任务,这里只管"到点了动时钟"。
    startMeetingClock()

    // 活动采样器(只在 macOS 上起):每 20s 记一跳「在干什么」,写成分钟时间线,给后面的
    // 自动归属 / 日结对账用。见 设计文档。
    startActivitySampler()
    // 采样器之上的两层(同一份方案稿 P4-P5):实时开钟订阅它的分钟流、离开一小时以上回来时出对账卡。
    // 证据由插件推(evidence-sources.ts)。
    startActivityAutoclock()
    startReconcileTrigger()

    // 「需要你关注」:每 30s 从待办快照现算"会议快开始了/待办快到期了",到点让秘书自己把抽屉
    // 推开。刻意**不**挂在上面那个 20s tick 上 —— 它在两个日历开关都关时会早返回,提醒会跟着
    // 一起没了。插件的那几类(消息未回复之类)由插件自己推。
    startAttentionWatch()
    // 待办的语义自动标签:没有自己的 tick —— 订 `onTasksChanged`,清单变了攒几秒判一趟。
    // 一趟限 12 个指纹,冷启动也就慢慢把历史补完,不会一口气把整库烧掉。
    startAutoTagging()
    // 秘书猜待办的项目标签(只是建议,他点「是」才写)。同一个开关,见 task-project-guess.ts 头注释。
    startProjectGuessing()
    bootMark('watches')

    // 手机远程:**挂在 app 上,不挂在窗口上** —— 所以 macOS 上关掉窗口(app 还活着)时
    // 手机照常能用,而且不必偷偷建一个隐藏窗口。默认关;没开的话这一句里面什么都不做,
    // 连服务端模块都不会被 import。
    maybeAutostartRemote()

    // 通知中心小组件的落点。同样挂在 app 上而不是窗口上 —— 小组件要能在所有窗口都关掉之后
    // 照常启停计时。只在 macOS(通知中心小组件是它独有的),端口被别的 Selena 实例占了就
    // 安静地不起(理由见 widget-bridge.ts)。不 await:它绑的是回环口,几毫秒的事,
    // 但没道理让它挡在建窗口前面。
    if (process.platform === 'darwin') {
      void startWidgetBridge({
        snapshot: getTasksSnapshot,
        clockIn: (id) => clockIn(id),
        clockOut: () => clockOut(),
        complete: (id) => completeTask(id),
        onChanged: onTasksChanged
      })
    }

    // 快捷键子系统自己的 5 条 ipcMain.on —— 实现全部搬进 shortcut-router.ts 了,这里只是
    // 保持原来的调用顺序(必须在 createWindow 之前,理由同下面 createWindow 那句)。
    registerShortcutIpc()
    bootMark('pre-window')

    const firstWindow = createWindow()
    bootMark('create-window')
    scheduleStartupImageGc(firstWindow)

    // `selena://` 的注册 + 把冷启动那一下攒下的 URL 放出来(见 handleSelenaUrl 的 ⚠️)。
    // 打包后的 app 还要靠 electron-builder.yml 的 `mac.protocols` 往 Info.plist 里写
    // CFBundleURLTypes —— **两处都要有**:这一句管的是"谁是默认打开方",plist 管的是
    // "系统知不知道有这个 scheme"。
    app.setAsDefaultProtocolClient('selena')
    appReady = true
    const queued = urlQueue
    urlQueue = []
    for (const u of queued) handleSelenaUrl(u)

    /* 用户 shell 的环境:**现在**去解析一次,别等到人点「运行」那一下。
     *
     * 刻意在 `createWindow()` **之后**、且刻意**不 await**:它要 fork 一个真的
     * `zsh -i -l`(mac 实测 1.09s),挡在窗口前面等于把这 1s 加到启动上 —— 而这一步的收益
     * 全在"点运行的那一刻已经算好了"。fire-and-forget 之后,谁没热好就自己走慢路,
     * 判据在 `shell-env.ts` 的 `runCommandArgv` 里,不需要谁在这儿等它。
     *
     * `.catch` 只是形式上的:`warmShellEnv` 自己不 reject(探测失败一律给 null)。留着是因为
     * 这里是 `whenReady().then(...)` 链的最后几行,一个漏网的 rejection 会走到下面那个
     * `.catch(app.quit)` —— 那可就为了一次 PATH 探测把整个 app 关了。
     */
    // Cursor 的会话记录只是读盘,不用等 PATH。
    syncCursorStore()
    // Codex 的会话记录(有本机 codex 引擎才登记)要在 PATH 热好之后才找得到二进制。
    void warmShellEnv()
      .then(() => syncCodexStore())
      .catch(() => {})

    // macOS: re-create a window when the dock icon is clicked and none are open.
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })
  .catch((err) => {
    console.error('[main] startup failed', err)
    // ⌘Q 确认不拦:启动就失败了,没有人在"想走"—— 这一下是兜底收场,弹框只会让一个
    // 半初始化的应用再卡在一个问题上。
    quitWithoutAsking('startup-failed')
  })

// macOS: keep the app running after all windows are closed (until Cmd+Q).
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // ⌘Q 确认不拦:这条退出是**关窗**带出来的,而关窗有它自己那套确认(createWindow 里的
    // close 守卫)。人已经在那个框上点过「关闭窗口」了,再问"退出 Selena?"才是真的二次打扰。
    quitWithoutAsking('last-window-closed')
  }
})

/**
 * 退出前要做的两件事,**顺序写死在同一个处理器里**(P4-8,2026-09-06 从两个各自独立的
 * `app.on('before-quit', ...)` 合并过来 —— 之前两段效果全靠 Electron「谁先注册谁先跑」
 * 这条隐式顺序撑着:落盘/收摊那段必须先跑完,插件退出回调那段才拦得住退出;分成两段读者
 * 看不出这个依赖,挪一下注册顺序(比如中间插进第三个 `before-quit`)行为就会悄悄变。
 * 合并成一个函数、显式先后写清楚,不改变原来的效果。
 *
 * 2026-11-07 在这两件事**前面**又加了第零段:⌘Q 的确认(quit-guard.ts;11-11 起每次都问)。它拦下的退出
 * 一样收摊都不能做,所以只能排第一 —— 同一个"顺序写死在一个处理器里"的理由。
 *
 * ⚠️ **两段真的会跑两遍**,这不是这次合并引入的新行为,是原来就有的:插件退出回调那段
 *    `e.preventDefault()` 之后跑完回调会再调一次 `app.quit()`,那会让这整个
 *    'before-quit' **再触发一次** —— 于是下面「落盘/收摊」那段有插件登记了退出回调的这条路上
 *    会被跑两遍。都是幂等操作(flushAllStores/shutdownRemoteHarnesses/
 *    onQuitScratch 各自内部都有 try 或者本身就是"清空"这种幂等动作),第二遍无害。
 *
 * 第一段(落盘 + 收摊)自己的理由:落盘是 250ms 去抖的,而**退出时 Node 的待定 timer 根本
 * 不会跑** —— 所以此前「打勾一件待办 → 立刻 Cmd+Q」这 250ms 内的改动是直接丢的,不是丢在
 * 崩溃里,是正常退出就丢。挂的是 `'before-quit'` 而不是 `'will-quit'`:前者在窗口开始关闭
 * 之前触发,那时渲染层最后一次 store:save 已经到了 main(IPC 是同序的)。flushAllStores
 * 内部逐个 try,一个失败不挡别的。
 */
let asyncStopQuitting = false
app.on('before-quit', (e) => {
  // ── 第零段:⌘Q 每次都确认一次(UX-2 ①,用户 11-07 / 11-11 拍板,见 quitGuard 的声明处)──
  // **必须是第一行**,排在下面所有收摊动作前面:人可能按「取消」,而第一段里有不可逆的
  // (拆远程节点的承载 = 远程那条对话当场没了、删草稿纸的崩溃保险、杀语言服务)。拦下来就
  // 整个 return,一样都不跑;appQuitting 也不立 —— 否则取消之后关窗再也不问。
  // 不拦的场景(关机 / 测试 harness / 关最后一扇窗 / 启动失败)由 quitGuard 自己认;
  // 插件退出回调那段跑完会**再触发一次** before-quit,那时 quitGuard 已是 'proceeding',直接过。
  // 重装脚本(scripts/package.sh --install)发的退出:它先在 userData 里放标记再 osascript quit,
  // 这一次不问(quit-guard.ts 的 consumeScriptedQuitMarker)。必须在 intercept 之前。
  if (consumeScriptedQuitMarker(app.getPath('userData'))) {
    console.log('[quit-guard] 重装脚本发起的退出,不弹确认')
    quitGuard.exempt('relaunch')
  }
  if (quitGuard.intercept(e)) return

  // ── 第一段:落盘 + 收摊(设计文档 P0-2,详细理由见上面那段 doc-comment)──────
  // 先立旗:退出路上关窗口不该再被 close 守卫拦一次(见 appQuitting 的声明处)。
  // 放在收摊最前面 —— 后面 flushAllStores 万一抛了,旗子也已经立起来了。
  appQuitting = true
  flushAllStores()
  // 拆掉远程 harness 承载:关每条 ws + 杀 colima 的 SSH 子进程(隧道拆除 + VM 内 node 收 SIGHUP 退出,
  // 不留孤儿)。同步、幂等 —— 和 flushAllStores 并列,一个抛不挡另一个(各自内部 try)。
  shutdownRemoteHarnesses()
  // ⚠️ 草稿纸这条是**删**不是刷,和上面那句正好相反:它那份 recovery 是**崩溃保险**,
  // 正常退出就不该留下任何痕迹 —— 留着的话下次启动会弹一句"上次没退干净",而其实退干净了。
  // 别照着 flushAllStores 的直觉把它改成"退出前再写一次"(main/scratch.ts 上有同一条警告)。
  onQuitScratch()
  // language server 子进程。**同步杀**:spawn 出来的
  // 子进程不随主进程一起死,而一个 tsserver 就能占几百 MB。不在这儿杀的话,用户关掉
  // Selena 之后活动监视器里还挂着一堆他根本认不出来是谁起的进程。
  killLspServers()
  // 插件宿主:发 shutdown 让插件跑 deactivate,不等(utilityProcess 会随主进程一起结束)。
  // ⚠️ 有插件登记了退出回调(ctx.onQuit)时**这一遍先不停**:宿主一收 shutdown 就跑完 deactivate 退出,
  //    第二段要等的退出回调就没人接了。第二段跑完回调会 app.quit(),这整个处理器再来一遍,那时
  //    pluginQuitHooksPending() 已经是 false,在这儿停。
  if (!pluginQuitHooksPending()) stopPlugins()

  // ── 第二段:等插件的退出回调 ────────────────────────────────────────────────
  //
  // 必须**先拦一次退出**:before-quit 之后待定的 Promise 不再跑,不拦的话插件的退出回调一行都执行不到 ——
  // 而它们收拾的多半是自己起的子进程(某插件起的安卓模拟器:`adb emu kill` 异步、要几秒;spawn 出来的
  // 子进程不随主进程一起死,不关就是一台占 0.4-0.9GB 内存、还在烧 CPU 的孤儿虚拟机)。
  // 回调只**发起**一次(`asyncStopQuitting`);合计封顶 QUIT_HOOKS_BUDGET_MS,超时只记日志 —— 退出不能被一个插件卡住。
  // ⚠️ 末尾那句 `app.quit()` 会让整个 before-quit 再跑一遍,包括第零段的 ⌘Q 确认 —— 那一次
  //    quitGuard 已经是 'proceeding'(这里能走到就说明第零段放行过了),不会再弹框。
  // 回调**还没跑完**时又来的退出(再按一次 ⌘Q、关最后一扇窗、系统关机)也要拦:不拦的话这一遍不 preventDefault,
  // 进程当场退,回调被腰斩 —— 插件钩子里等着的收尾命令没做完,它起的子进程成孤儿(2026-12-20 查出)。
  // 代价:那几秒里连按 ⌘Q 不再「强退」;最长等 QUIT_HOOKS_BUDGET_MS,跑完那句 app.quit() 照常放行。
  if (asyncStopQuitting) {
    if (pluginQuitHooksPending()) e.preventDefault()
    return
  }
  if (!pluginQuitHooksPending()) return
  asyncStopQuitting = true
  e.preventDefault()
  void runPluginQuitHooks(QUIT_HOOKS_BUDGET_MS).finally(() => app.quit())
})
