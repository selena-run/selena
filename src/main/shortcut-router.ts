// 键盘快捷键的路由 —— P4-8(2026-09-06)从 `index.ts` 抽出来的(那份文件当时 766 行 / 47%
// 是这一坨,而且它是**整个进程唯一一处调 tsc 都看不出问题的地方**:index.ts 顶层会建窗口、
// 注册协议、启动一堆调度器,单测根本 import 不进去,这份路由逻辑因此从写下来那天起就没有
// 任何自动化守着,全靠人肉读代码 + e2e(还只能覆盖 CDP 能模拟的那一半按键)。
//
// 搬过来之后这个文件本身依然**不建议直接单测每一条分支** —— 状态机的交叉(leader 等待态 ×
// 项目切换预览态 × 录制中 × describe-armed)组合太多,真正划算的是给 `routeShortcut`/
// `fireAction` 里委托出去的那些纯函数补测(它们大多已经在 shared/leader.ts、shared/keymap.ts、
// shared/store.ts 里,有单测)。这次搬家换来的是:①这个文件现在能被 `import` 进单测而不用
// 起 Electron app(挑一个假 WebContents 就能戳 `handleWindowInput` 之类的导出函数);
// ②`index.ts` 从 1644 行降到能一屏看完自己那半(窗口生命周期 + IPC 注册 + 启动排程)。
//
// ── 这个模块对外的真相面 ─────────────────────────────────────────────────────
// 所有可变状态(`uiRenderer`/`layersBySender`/`macroRecording`/…)都留在这个文件里当模块级
// 单例,不再散在 index.ts 里 —— index.ts 只通过下面几个导出函数和这份状态打交道:
//   · `registerShortcutIpc()` —— whenReady 里调一次,挂 7 条 `ipcMain.on`
//   · `setUiRenderer` / `clearUiRendererIfCurrent` —— createWindow 建窗口/关窗口时调
//   · `handleWindowInput` —— 主窗口的 `before-input-event`
//   · `handlePreviewInput` / `trackModsFor` —— `web-contents-created` 里给每个内嵌 view 挂
//   · `onWindowBlurOrHide` —— 主窗口的 `blur`/`hide`

import { BrowserWindow, ipcMain, Menu, webContents, type WebContents } from 'electron'
import type { AppCommand, KeybindAction, MxCommand, RightTabCommand, TaskCommand } from '../shared/store'
import {
  APP_COMMANDS,
  ARG_ACTIONS,
  MX_COMMANDS,
  KEYBIND_KINDS,
  RESIZE_COMMANDS,
  RIGHT_TAB_COMMANDS,
  TASK_COMMANDS,
  WINDOW_COMMANDS,
  findScopeFor,
  isAppCommand,
  isArgAction,
  isResizeCommand,
  isWindowCommand,
  keySignature
} from '../shared/store'
import { followFocus, homeLayer, tabFamilyAt } from '../shared/focus-tabs'
import {
  BARE_MOD,
  IME_PROCESS_KEY,
  isLeaderRootSig,
  leaderCrumbs,
  leaderLevel,
  leaderRootAt,
  liveLeaderAliases,
  reachableHere,
  resolveLeaderKey,
  type LeaderNode
} from '../shared/leader'
import {
  coerceLayerStack,
  describeStep,
  isCommandActive,
  resolveKey,
  type KeyDescription,
  type LayerStack,
  type PressedKeys
} from '../shared/keymap'
import {
  deliverOf,
  isCommandId,
  numberedCommand,
  parseRunCommand,
  readsMinibuffer,
  refusedCommand,
  REPEATABLE_ACTIONS
} from '../shared/commands'
import { digitArgOf } from '../shared/digit-arg'
import { pathLayersOf, pickByLayer } from '../shared/key-aliases'
import { helmOwnsKey } from '../shared/helm-keys'
import { TEXT_TRANSIENTS, TRANSIENT_ENTRIES, TRANSIENTS, type TransientId } from '../shared/transient'
import type { LeaderNextItem } from '../shared/keybinds'
import { PANELS, panelForSignature } from '../shared/panels'
import { LAYOUTS, type LayoutAction } from '../shared/layouts'
import { CH } from '../shared/api/channels'
import type { MacroReplayReply } from '../shared/api/shortcuts'
import { effectiveKeybindings, effectiveLeaderKeys, leaderEnabled } from './store'
import { LeaderState, type LeaderPush } from './leader'
import { ProjectSwitchState } from './project-switch'
import { CLOSE_WINDOW_SIGNATURE } from './menu'

// The main UI window's webContents — the target for forwarded keyboard shortcuts,
// including those captured while the native preview view has focus.
let uiRenderer: WebContents | null = null

/** 建好一扇窗之后登记它是「那扇会收快捷键的窗」。createWindow 在捕获 `wc` 局部量之后立刻调。 */
export function setUiRenderer(wc: WebContents): void {
  uiRenderer = wc
}

/** 窗口 `closed` 时调 —— 只在它确实还是当前登记的那一扇时才清空,防止晚到的 `closed`
 *  事件(macOS 多窗口场景)误删掉一扇更新的窗口刚设好的 uiRenderer。 */
export function clearUiRendererIfCurrent(wc: WebContents): void {
  if (uiRenderer === wc) uiRenderer = null
}

// While the settings recorder is capturing a new shortcut, routing is paused so the
// pressed combo reaches the page (instead of, say, ⌘W closing a tab mid-recording).
// `⌃Q` borrows it while waiting for the character to insert literally.
// Toggled over IPC by the renderer's recorder (registered in registerShortcutIpc below).
let shortcutCapture = false

/** GLOBAL rebindable actions → their renderer channel (family actions are routed
 *  separately below; context actions never reach main). focusFirst pulls native
 *  focus off the preview WebContentsView first (a DOM focus()/overlay can't steal
 *  focus from it).
 *
 *  `arg` 让**一组**动作共用一条通道、用载荷区分(代码库那七条就是这么走的)。范式来自
 *  onTogglePanel:一个动作一条 channel 意味着每加一条都要动主进程、preload、契约三处,
 *  而这三处里总有一处会漏。载荷是 action id 本身 —— 不再发明第二套命令名。 */
const KEYBIND_CHANNELS: Partial<
  Record<KeybindAction, { channel: string; focusFirst?: boolean; arg?: string }>
> = {
  'close-tab': { channel: CH.shortcut.closeTab },
  // 重开刚关的那条(⌘⇧T)。**focusFirst** —— 恢复回来的对话得看得见,而按下这一记时
  // 焦点常常正在原生预览视图里(不抢回来,渲染层那侧的滚动与聚焦是静默失效的)。
  'reopen-tab': { channel: CH.shortcut.reopenTab, focusFirst: true },
  // 相邻标签切换。一条通道 + 方向当载荷,同 onGitCommand / onTogglePanel 的范式 ——
  // 一个方向一条 channel 意味着每加一条都要动主进程、preload、契约三处。
  //
  // focusFirst 恒为真:切完标签之后该看得见新那条对话,而按下这一记时焦点常常正在
  // 原生预览视图里 —— 不先抢回来,渲染层那侧的滚动与聚焦是**静默失效**的(同 j 组)。
  // 载荷是 **action id 本身**('next-tab' / 'prev-tab'),不是自造的 'next' / 'prev' ——
  // 这张表顶上那条纪律:不再发明第二套命令名(git 那七条、界面那五条都照这个来)。
  'next-tab': { channel: CH.shortcut.stepTab, focusFirst: true, arg: 'next-tab' },
  'prev-tab': { channel: CH.shortcut.stepTab, focusFirst: true, arg: 'prev-tab' },
  'new-tab': { channel: CH.shortcut.newTab },
  // 右侧标签那五条(⌃⇧W 关 / ⌃⇧T 重新打开 / `v n` 新建 / `v l`·`v h` 步进)。一条通道 +
  // action id 当载荷,同上面那条纪律。
  //
  // **focusFirst 全给真**,而这一族比会话族更需要它:按下这五记的那一刻,焦点十有八九
  // 正在右侧那块原生预览视图里(你正看着一个预览,才会想关掉/换掉它)。不先把焦点从那块
  // view 上抢回渲染层,后面那些 DOM 侧的 focus()/滚动是**静默失效**的。
  ...(Object.fromEntries(
    RIGHT_TAB_COMMANDS.map((c) => [c, { channel: CH.shortcut.rightTabCommand, focusFirst: true, arg: c }])
  ) as Record<RightTabCommand, { channel: string; focusFirst: boolean; arg: string }>),
  // 跳转一族 —— **focusFirst 对它们尤其要紧**:目的地是 DOM 里的一块区域,而触发时焦点
  // 可能正在原生预览视图里。不先把焦点抢回渲染层,DOM 那侧的 focus() 是**静默失效**的
  // (原生 view 压在上面,谁也抢不走它的键盘焦点)。
  'focus-input': { channel: CH.shortcut.focusInput, focusFirst: true },
  'focus-chat': { channel: CH.shortcut.focusChat, focusFirst: true },
  'focus-git': { channel: CH.shortcut.focusGit, focusFirst: true },
  'focus-editor': { channel: CH.shortcut.focusEditor, focusFirst: true },
  'focus-doc': { channel: CH.shortcut.focusDoc, focusFirst: true },
  'focus-tasks': { channel: CH.shortcut.focusTasks, focusFirst: true },
  'focus-terminal': { channel: CH.shortcut.focusTerminal, focusFirst: true },
  'focus-history': { channel: CH.shortcut.focusHistory, focusFirst: true },
  'focus-pending': { channel: CH.shortcut.focusPending, focusFirst: true },
  'open-notifications': { channel: CH.shortcut.openNotifications, focusFirst: true },
  // 记待办:focusFirst 同跳转一族 —— 录入框是 DOM 里的 textarea,焦点在原生预览视图上时
  // 不先抢回来,它那一记同步 focus() 是静默失效的。
  'capture-task': { channel: CH.shortcut.captureTask, focusFirst: true },
  // 待办那三条由待办面板自己做(renderer/task-commands.ts)。给一条通道,用户自己配的直接键才到得了:
  // 没有通道的命令直接键原样放行,而那边没有人替它们接 keydown。不带 focusFirst:只在待办里算数,
  // 焦点本来就在那儿,抢一下反而会让备注里的光标挪位置。
  ...(Object.fromEntries(
    TASK_COMMANDS.map((c) => [c, { channel: CH.shortcut.localCommand, arg: c }])
  ) as Record<TaskCommand, { channel: string; arg: string }>),
  // 代码库管理的七条命令,一条通道 + action id 当载荷(见上面那段)。
  //
  // focusFirst 全为真:它们的回执(推送失败那句话、取回成功那句话)画在改动面板里,而原生
  // 预览视图拿着焦点时那块面板压根不在眼前 —— 一条按下去看不到结果的命令等于没执行。
  'git-stage': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-stage' },
  'git-stage-files': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-stage-files' },
  'git-commit': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-commit' },
  'git-push': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-push' },
  'git-pull': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-pull' },
  'git-fetch': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-fetch' },
  'git-branch': { channel: CH.shortcut.gitCommand, focusFirst: true, arg: 'git-branch' },
  // 界面按钮那一族(模型 / 用心程度 / 工作方式 / 消息级两条)。同一个 arg 范式,但**另一条通道**
  // —— 它们的落点一直挂在主界面上,不像 git 那七条要穿过懒挂载的组件树(理由写在
  // shared/store.ts 的 UI_COMMANDS 上)。
  //
  // focusFirst 全为真:这几条都要么摆出一颗下拉、要么把焦点送进一个菜单,而原生预览视图
  // 拿着键盘焦点时,DOM 那侧的 focus() 是**静默失效**的。
  'pick-model': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'pick-model' },
  'pick-effort': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'pick-effort' },
  'pick-mode': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'pick-mode' },
  'copy-message': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'copy-message' },
  'message-actions': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'message-actions' },
  // ⌘E 放大/收起输入框。它是 context 类(只在 chat / composer 层,见 commands.ts),
  // 预览里按不到它 —— focusFirst 照样给真,和这一族对齐,无害。
  'toggle-composer-big': { channel: CH.shortcut.uiCommand, focusFirst: true, arg: 'toggle-composer-big' },
  // 只从 M-x 叫的那几条。换风格包、给对话改名要在底栏问一句,焦点得先回到主窗口。
  ...(Object.fromEntries(
    MX_COMMANDS.map((c) => [c, { channel: CH.shortcut.mxCommand, focusFirst: true, arg: c }])
  ) as Record<MxCommand, { channel: string; focusFirst: boolean; arg: string }>),
  'prev-prompt': { channel: CH.shortcut.viewCommand, focusFirst: true, arg: 'prev-prompt' },
  'next-prompt': { channel: CH.shortcut.viewCommand, focusFirst: true, arg: 'next-prompt' },
  // 滚另一侧**不要 focusFirst**:这条命令的全部意思就是焦点留在原地。
  'scroll-other': { channel: CH.shortcut.viewCommand, arg: 'scroll-other' },
  'scroll-other-down': { channel: CH.shortcut.viewCommand, arg: 'scroll-other-down' },
  // 快速打开是个 DOM 浮层里的输入框 —— 原生预览视图拿着焦点时必须先把焦点抢回渲染层,
  // 否则浮层出来了但打字进不去。
  // 保存文件 —— 本仓**第一条有投递通道的 context 类命令**(2026-08-14,分层 keymap 之后)。
  //
  // 直接键只在编辑器那几层算数(shared/commands.ts 的 CONTEXT_LAYERS);前缀那两串(⌥M F S / ⌃X ⌃S)
  // 哪儿都按得动(key-aliases.ts 的 PATH_LAYERS)。
  //
  // **没有 focusFirst**:存一下不该挪动光标 —— 人在输入框里存完还要接着打字;本来就在编辑器里
  // 的话,target.focus() 还会把 Monaco 的光标位置搅一下。
  //
  // ⚠️ 直接键 ⌘S **仍然走 Monaco 自己的 onKeyDown**(monaco-views.tsx)。两条路同时只有
  // 一条会跑:这里路由成功 ⇒ 调用处 preventDefault ⇒ Monaco 收不到那一记;层栈没报上来
  // (尽力而为)⇒ 这里不认 ⇒ 原样放行 ⇒ Monaco 接住。**两条都留着就是这个降级**。
  'save-file': { channel: CH.shortcut.saveFile },
  // 新建文件(⌘N / ⌥M f n)。**没有 focusFirst**:能触发它就说明
  // editor 层是活的,焦点已经在渲染层的编辑器里了。
  //
  // ⚠️ 落地后焦点要进到树里新长出来的那个名字输入框 —— 那个 `<input autoFocus>` 挂载即聚焦
  //    (editor/index.tsx 的 TreeEditInput),所以这条路上**没有**任何等渲染的重试。
  'new-file': { channel: CH.shortcut.newFile },
  // 在文件树中定位当前文件(⌥M f t / ⌃X ⌃J)。走前缀时人在哪儿都按得动,焦点可能正在原生预览
  // 视图里,先抢回来;落到树里那一行由渲染层 revealFileInTree 自己做(它要等那一行长出来)。
  'reveal-in-tree': { channel: CH.shortcut.revealInTree, focusFirst: true },
  // 对着当前文件的那两条:另存为要开底栏打字,文件历史要把焦点送进编辑器的左列。
  'write-file': { channel: CH.shortcut.fileCommand, focusFirst: true, arg: 'write-file' },
  'file-history': { channel: CH.shortcut.fileCommand, focusFirst: true, arg: 'file-history' },
  'quick-open': { channel: CH.shortcut.quickOpen, focusFirst: true },
  // M-x。focusFirst 同 quick-open 的理由:它是个 DOM 浮层里的输入框,原生预览视图拿着
  // 焦点时不先抢回来的话,浮层出来了但打字进不去。
  'run-command': { channel: CH.shortcut.commandPalette, focusFirst: true },
  // helm 的三条入口。**一条通道 + action id 当载荷**,同 git 那七条的范式 —— 一条命令一条
  // channel 意味着每加一个 helm 入口都要动主进程、preload、契约三处,而三处里总有一处会漏。
  //
  // ⚠️ `shortcut:command-palette` **没有并进来**。那条通道是 M-x 独有的历史名字,渲染层
  //    那头也只订它一个;合过来只省一行,却要同时改探针里那条已经绿了的路。
  //
  // focusFirst 同 quick-open 的理由:它们都是 DOM 浮层里的输入框,原生预览视图(右侧那块
  // WebContentsView)拿着焦点时不先抢回来,面板出来了但打字进不去。
  'helm-mini': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-mini' },
  'find-file': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'find-file' },
  'helm-ls-git': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-ls-git' },
  'helm-resume': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-resume' },
  'helm-swoop': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-swoop' },
  'helm-ag': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-ag' },
  'helm-ag-at-point': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'helm-ag-at-point' },
  // 「走过的位置」(⌥M j l)。同一条通道 —— 它开的也是一块 helm。focusFirst 在这条上有
  // **双重**理由:除了上面那句(浮层里的输入框),它的候选还常常就在右侧那块原生预览视图
  // 上,而 follow 摆位置要动的正是渲染层的 DOM。
  'jump-list': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'jump-list' },
  'switch-project': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'switch-project' },
  'session-files': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'session-files' },
  'recent-files': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'recent-files' },
  'search-open-files': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'search-open-files' },
  'search-dir': { channel: CH.shortcut.helmCommand, focusFirst: true, arg: 'search-dir' },
  // 跑这个项目的测试 / 构建 / dev(`p T` / `p c` / `p u`)。载荷是 **RunKind**,不是 action id
  // —— 渲染层那边照这个值去 `commandsOfKind` 筛,少一层映射表。
  //
  // focusFirst 照给:撞上多条候选时开的是一块 helm(和上面那几条同形),而最常按到它们的
  // 时刻焦点正在编辑器或者右侧那块原生预览视图里。一条候选时它是个多余动作,但代价是零。
  'run-test': { channel: CH.shortcut.runKind, focusFirst: true, arg: 'test' },
  'run-build': { channel: CH.shortcut.runKind, focusFirst: true, arg: 'build' },
  'run-dev': { channel: CH.shortcut.runKind, focusFirst: true, arg: 'dev' },
  // `p a`。focusFirst:跳过去之后人要接着在那个文件里打字,而触发这一记时焦点可能
  // 在右侧那块原生预览视图里(正看着一份文档、想起来去看某个文件的测试)。
  'toggle-impl-test': { channel: CH.shortcut.implTest, focusFirst: true },
  // ⌘F「在这一屏里找」。
  //
  // ⚠️ **这一条的载荷不在表里**,是本表唯一的例外 —— `arg` 是个静态串,而这条要发的东西
  //    (搜对话记录、预览容器还是待办面板)取决于**这一记键从哪个 view 来的**加上此刻的
  //    层栈,前者只有 routeShortcut 的 `fromPreview` 知道。所以它在 fireAction 里现算
  //    (判据是 shared/store.ts 的 findScopeFor),见那儿。这里仍然登记一行,因为
  //    canFire 的第①道闸认的就是这张表 —— 不登记的话这条命令**压根不会被触发**
  //    (routeShortcut 里 `if (resolved && canFire(...))`),表现是"设置页里绑着、按下去没反应"。
  //
  // focusFirst 恒为真,而且这一条比谁都硬:焦点在原生预览视图里按 ⌘F 是它最典型的用法,
  // 而查找栏是**渲染层的 DOM**。不抢回焦点的话,栏出来了、光标不在里面,打字全打进网页里。
  'find-in-page': { channel: CH.shortcut.findInPage, focusFirst: true },
  // 草稿纸。focusFirst 同 quick-open 的理由:它是个 DOM 浮层里的输入区,原生预览视图
  // 拿着焦点时不先抢回来的话,纸出来了但打字进不去。
  'toggle-scratch': { channel: CH.shortcut.toggleScratch, focusFirst: true },
  // 宏那几条(开始 / 结束录制在 fireAction 里单独一支,不走这张表)。
  // 一条通道 + action id 当载荷,同 git 那七条的范式。
  'macro-play': { channel: CH.shortcut.macroCommand, focusFirst: true, arg: 'macro-play' },
  'macro-play-n': { channel: CH.shortcut.macroCommand, focusFirst: true, arg: 'macro-play-n' },
  'macro-play-lines': { channel: CH.shortcut.macroCommand, focusFirst: true, arg: 'macro-play-lines' },
  'macro-save': { channel: CH.shortcut.macroCommand, focusFirst: true, arg: 'macro-save' },
  'macro-play-saved': {
    channel: CH.shortcut.macroCommand,
    focusFirst: true,
    arg: 'macro-play-saved'
  },
  // 跳转栈(默认 ⌥, / ⌃⌥, —— emacs 的 `M-,` / `C-M-,`)。focusFirst 恒为真:目的地是渲染层里的一块区域,而按下
  // 那一记时焦点常常正在原生预览视图里 —— 不先抢回来,DOM 那侧的 focus() 是**静默失效**的
  // (同 j 组那几条)。
  'jump-back': { channel: CH.shortcut.jumpBack, focusFirst: true },
  // 前缀键 ⌥M j f 走的也是这条路由。
  'jump-forward': { channel: CH.shortcut.jumpForward, focusFirst: true },
  // 跳到定义(⌥.)。focusFirst 同上那两条:按下时焦点常在原生预览视图里,而落点是
  // 渲染层的编辑器 —— 不抢回来的话 DOM 那侧的 focus() 是静默失效的。
  'goto-definition': { channel: CH.shortcut.gotoDefinition, focusFirst: true },
  // 找引用 / 跳符号。focusFirst 理由同上一条(goto-definition):按下时焦点常在原生预览
  // 视图里,而落点是渲染层(找引用的结果列表 / 跳符号的当前文件) —— 不抢回来的话
  // DOM 那侧的 focus() 是静默失效的。
  'find-references': { channel: CH.shortcut.findReferences, focusFirst: true },
  'goto-symbol': { channel: CH.shortcut.gotoSymbol, focusFirst: true },
  'rename-symbol': { channel: CH.shortcut.renameSymbol, focusFirst: true },
  // 落点在 App 手里的那一族(当前文件、命令、诊断、计时)。focusFirst:目的地是 DOM 里的一块,
  // 或者要接着看底栏那句话。载荷后面还跟着最里面那层,在 fireAction 里现取。
  ...(Object.fromEntries(
    APP_COMMANDS.map((c) => [c, { channel: CH.shortcut.appCommand, focusFirst: true, arg: c }])
  ) as Record<AppCommand, { channel: string; focusFirst: boolean; arg: string }>),
  // avy 跳转。focusFirst 同 quick-open 的理由,而且对它更要紧:浮层靠 window 上的
  // keydown 收那两个字符,焦点若还在原生预览视图里,渲染层**一个键都收不到** ——
  // 浮层出来了、打字没反应,比没弹出来更让人以为坏了。
  'avy-jump': { channel: CH.shortcut.avyJump, focusFirst: true },
  // 面板显隐(历史栏 / 右侧 / 底部终端)**不在这张表里** —— 它们走单独一条带 panelId 的通道,
  // 见 routeShortcut 里的 panelForSignature 分支。
  //
  // 但**布局预设在**:一条通道 + action id 当载荷,同 git 那七条的范式。为什么不复用面板
  // 那条通道:那条一次只带一个 panelId、语义是"翻转它",而预设是"把四块一起设成某个值"——
  // 拆成四条 toggle 发过去,渲染层得先读当前状态才知道该不该翻,而它读到的那份状态和主
  // 进程此刻的判断之间隔着四次异步,中间任何一次用户手动开合都会让结果乱掉。
  //
  // ⚠️ **这张表是 Partial —— 编译器不守漏填**,所以三条从 LAYOUTS 派生,不手写。
  //    漏一条的表现是"设置页里看得见、按下去没反应",而那是没有任何报错的。
  //
  // focusFirst 恒为真,而且对「专注」尤其硬:它要做的第一件事就是把右侧那块原生
  // WebContentsView 收掉,而按下它的那一刻焦点常常正在那块 view 里 —— 不先抢回渲染层,
  // 这条 IPC 送到了也没人处理。
  ...(Object.fromEntries(
    LAYOUTS.map((l) => [l.action, { channel: CH.shortcut.layoutPreset, focusFirst: true, arg: l.action }])
  ) as Record<LayoutAction, { channel: string; focusFirst: boolean; arg: string }>),
  'open-settings': { channel: CH.shortcut.openSettings, focusFirst: true },
  // C-h b。**单独一条通道**而不是给 open-settings 挂个载荷:onOpenSettings 是无参数的
  // onSignal,给它加载荷得改契约、改桥、改渲染层那三处订阅 —— 而这两条落点不同的行为
  // (开在通用页 / 开在快捷键那一节)本来就该在通道上分得清。focusFirst 同 open-settings。
  'describe-bindings': { channel: CH.shortcut.describeBindings, focusFirst: true },
  // C-h m。**focusFirst 在这条上格外要紧**:它答的是"你此刻站在哪块面板",而那个答案
  // 来自渲染层的注册栈 —— 焦点若还留在原生预览视图里,渲染层根本收不到这条,浮层不会出来。
  'describe-mode': { channel: CH.shortcut.describeMode, focusFirst: true },
  'toggle-butler': { channel: CH.shortcut.toggleButler, focusFirst: true },
  // 关掉当前项目(leader `p d`)。**不要 focusFirst** —— 同 'maximize-preview' 的理由:
  // 它只翻渲染层的 state,一个 DOM 的 focus() 都不调。而且"有对话在跑"那道二段确认的
  // 第二记也从这条通道来,抢焦点只会在两记之间把预览视图的键盘吃掉一次。
  'close-project': { channel: CH.shortcut.closeProject },
  // 同上不要 focusFirst —— 它只翻渲染层的 state。
  'last-project': { channel: CH.shortcut.lastProject },
  // 改名要**抢焦点**:它开的是底栏那个输入框,焦点若还在原生预览视图里,那个框拿不到键盘。
  'rename-project': { channel: CH.shortcut.renameProject, focusFirst: true },
  // 新建项目 / 打开文件夹(`p n` / `p o`)。**抢焦点**:多节点时弹出的是一张 DOM 卡
  // (new-project.tsx,它会把焦点送进名字输入框 / 「取消」按钮),原生预览视图拿着焦点时
  // 不先抢回来,那张卡就是个收不到键盘的摆设。单节点时虽然不需要焦点(前者直接起 IPC、
  // 后者弹系统对话框),但 focusFirst 在那两种局面下都无害。
  'new-project': { channel: CH.shortcut.newProject, focusFirst: true },
  'open-project-folder': { channel: CH.shortcut.openProjectFolder, focusFirst: true },
  // 右侧面板铺满 / 还原。**本仓第二条不要 focusFirst 的通道**,而理由和 'save-file' 那条
  // 不一样:那条是"能触发就说明焦点已经在编辑器里了",这条是**根本不需要焦点** ——
  // 它只翻渲染层的一个 state,一个 DOM 的 focus() 都不调。
  //
  // 而且抢焦点在这条上是**有害的**:它最常被按下的场景就是"焦点正在原生预览视图里、
  // 你正看着一张挤成一团的 html 架构图"。抢回渲染层之后那块 view 就不再吃滚轮/键盘了,
  // 铺满之后你得先点一下页面才能继续读 —— 正好把这条命令要给你的东西抵消掉一半。
  // ⓘ 铺满之后原生视图的 bounds 由渲染层那个 ResizeObserver 自己跟上(App.tsx 的
  //   preview.sync effect),不需要主进程在这里做任何事。
  'maximize-preview': { channel: CH.shortcut.maximizePreview },
  // 文档全屏。**同样不要 focusFirst**,理由和上一条逐字相同:只翻渲染层一个 state;而按下
  // 它时焦点常在 html 预览那枚 iframe 里,抢回来之后铺满了却滚不动,得再点一下页面。
  'doc-fullscreen': { channel: CH.shortcut.docFullscreen }
  // 调大小那一族(栏的宽高、编辑器字号)和缩放三条**不在这张表里**:前者还要带上「焦点在哪一层」,
  // 后者主进程当场就做完了。都在 fireAction 里单独一支。
  // 'leader' **刻意不在这里** —— 前缀键不发给渲染层,它在 routeShortcut 里被拦下来交给
  // 前缀状态机。这张表是 Partial,不填不报错(面板那一族也是这么处理的)。
  //
  // 'toggle-workspace' / 'cycle-project-back' **也刻意不在这里**(2026-08-20 挪走)——
  // 这两条现在走「预览再提交」那条专门分支(routeShortcut 里 projectSwitch 那一段),
  // 和 family 数字键一样**不 preventDefault**,好让 ⌘ 松开的那记 keyUp 送得到。挤在这张
  // 表里发出去的话调用处会 `return true`,坑① 当场发作:⌘ 的 keyUp 从此不来,预览永远
  // 提交不了。
}

/**
 * 宏自己那几条命令 —— **录制时一律跳过**。
 *
 * 不跳的话宏会自己套自己:录到一半按「重放」会把重放也录进去,而存下来的宏跑起来会
 * 再触发一次重放…… 这类东西没有报错,只表现为"按一次跑了好多遍"。
 */
const MACRO_OWN_COMMANDS: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  'macro-record',
  'macro-start',
  'macro-end',
  'macro-end-or-play',
  'macro-play',
  'macro-play-n',
  'macro-play-lines',
  'macro-save',
  'macro-play-saved'
])

/** 只进连按态、自己什么都不做的那几条。`indent-rigidly` 不算:带着 ⌃U n 时它真的挪。 */
const ONLY_ENTRIES = (Object.keys(TRANSIENT_ENTRIES) as KeybindAction[]).filter((a) => a !== 'indent-rigidly')

/** 这几条自己不做事,是「去叫一条命令」或者问路 —— 叫出来的那条才记。 */
const NOT_A_STEP: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  'leader',
  'run-command',
  'describe-key',
  'describe-key-briefly',
  'repeat-last',
  'universal-argument', // 带着几记在它后面那条命令上(MacroStep 的 n)
  ...ARG_ACTIONS,
  ...ONLY_ENTRIES
])

/** 三条编号标签条:动作 → 通道。它们带一个数字载荷,所以不能挤进上面那张表。 */
const TAB_NUM_CHANNEL: Partial<Record<KeybindAction, string>> = {
  'select-tab': CH.shortcut.selectTab,
  'select-right-tab': CH.shortcut.selectRightTab,
  'select-project': CH.shortcut.selectProject,
  'select-panel': CH.shortcut.selectPanel
}

/**
 * 渲染层报上来的**活跃 keymap 层**(从外到内)—— 按**发信方**(`event.sender.id`)分桶。
 *
 * ⚠️ **2026-10-04 从模块级单例改成按 sender 分桶**:秘书(ButlerViewManager 管的那块独立
 * WebContentsView)接入层报(Stage 4)之后,主窗口和秘书是**两个不同的 webContents**,各自
 * 报各自焦点所在的层 —— 原来那个单一变量会被两边的上报互相覆盖,产生真实的路由错误(比如
 * 秘书输入框聚焦时按下的全局快捷键,被主窗口刚报的层覆盖掉,解析到错误的层)。分桶之后,
 * `handleWindowInput`/`handleButlerInput` 各自读自己那个 webContents id 对应的桶,互不干扰。
 *
 * 预览视图**不进这张表**——它没有自己的层栈,PREVIEW_LAYERS 是主进程自己代判的常量,
 * 不等渲染层上报。
 *
 * ⚠️ **尽力而为,丢了不致命**:某个 webContents 没报过 / 报晚了,它的桶是空的,`layersFor`
 * 兜底成 `['global']`,行为退化成分层之前那样。绝不要拿它做安全判断 —— 它只决定"这一记键
 * 解析到谁",而每条命令的真实权限仍然在各自的 handler 里。
 */
const layersBySender = new Map<number, LayerStack>()
const layersFor = (id: number): LayerStack => layersBySender.get(id) ?? ['global']

/**
 * 助理面板那一页的层栈。它的对话收着时(默认就是收着的,底下那条输入框照样打字)报上来的只有
 * `global`,而从那个页面送来的键不管落在哪一格,人都是在助理里 —— 所以这一层由主进程补上。
 */
function butlerLayers(id: number): LayerStack {
  const own = layersFor(id)
  return own.includes('butler') ? own : ['global', 'butler', ...own.filter((l) => l !== 'global')]
}

/**
 * 助理面板自己做的两条:发的是它那格草稿,停的是它正在写的回答。命令平常投给主窗口,而主窗口只认得
 * 当前标签的那条对话 —— 把「停下回答」投过去,停的就是另一条。
 */
const BUTLER_OWN: ReadonlySet<KeybindAction> = new Set<KeybindAction>(['send', 'stop-answer'])

/** 最近送来过键的那块助理面板。`takeKeyboard`:键盘还给它。 */
let butlerPage: { wc: WebContents; takeKeyboard: () => void } | null = null

/**
 * 屏幕上那张命令单(M-x、helm)是从助理或网页标签里叫出来的吗。单子开在主窗口里,选中的那句话也由主窗口
 * 说,只看是谁说的分辨不出人原来在哪儿。每次叫出来时重记。
 */
let listFrom: 'butler' | 'preview' | null = null

/** 键是在助理、网页标签里按的吗。助理那一页里头再分几块,对主窗口来说都是「在助理里」。 */
const outsideOf = (layers: LayerStack): typeof listFrom =>
  layers.includes('butler') ? 'butler' : layers.includes('preview') ? 'preview' : null

/**
 * 交给助理那一页去做。那一页没了就说做不了 —— 绝不退回去投给主窗口。
 *
 * 做完把键盘还回去:前缀一亮、命令单一开,焦点就去了主窗口,不还的话接着打的字全进了主对话。
 */
function fireInButler(action: KeybindAction, target: WebContents): void {
  if (!butlerPage || butlerPage.wc.isDestroyed()) return refuse(target, action)
  butlerPage.takeKeyboard()
  butlerPage.wc.send(CH.shortcut.localCommand, action)
}

/** 焦点在原生预览视图里时的层栈。**主进程自己知道**,不等渲染层上报(那记键根本没经过它)。 */
const PREVIEW_LAYERS: LayerStack = ['global', 'preview']

/**
 * 「下一记键请告诉我它是什么」—— emacs 的 `C-h k`(⌃H k、⌥M h k)。
 *
 * 为什么这台状态机住在主进程:要回答的问题是**主进程会拿这记键做什么**,而路由本来就在
 * 这儿。渲染层自己查一遍表得到的是"它以为的答案",两者一旦分岔,这个功能就成了
 * **一个会说谎的自省** —— 那比没有它更坏(同 leaderPush 里那句「面板撒谎比面板不存在更糟」)。
 *
 * 存的是**已经按过的那几记**(完整的一串,打头那记也在里面);null = 没在问。前缀中途接着等
 * 下一记,走到底才答(shared/keymap.ts 的 describeStep)。没有定时器:用户不按就一直等着,那正是
 * 他要的;每一记都推着它往下走,⌃G / Esc 也是被问的键。
 */
let describing: string[] | null = null

/**
 * 在网页预览 / 秘书里起手问的,记下那一处的层栈:提示一亮焦点就回了主窗口,被问的那几记从主窗口
 * 送来,而主窗口报的是它自己上次停在哪儿(同 enterLeader)。null = 就在主窗口里问的,按它此刻
 * 报的算;等的时候又点了主窗口别处(重新报了层)也回到这一档。
 */
let describeFrom: LayerStack | null = null
/** 这一问只要底栏一行答案(⌃H c),还是摊开那块说明(⌃H k)。 */
let describeBrief = false

/** ⌃C 只在 mac 上是前缀根 —— 每次现问:测试两边都要走。 */
const onMac = (): boolean => process.platform === 'darwin'

/** 问键读到了一记:没到底就让提示说「接着按」,到底了把答案推过去。 */
function describePress(sig: string, digit: number | null, layers: LayerStack, target: WebContents): void {
  const step = describeStep({
    seq: describing ?? [],
    sig,
    digit,
    stack: layers,
    bindings: effectiveKeybindings(),
    leaderKeys: effectiveLeaderKeys(),
    leaderOn: leaderEnabled(),
    mac: onMac()
  })
  describing = step.kind === 'more' ? step.seq : null
  if (step.kind === 'more') return target.send(CH.shortcut.describeArm, step.seq)
  // ⌥⌘W 恒是关窗,排在用户的键位之前(见 routeShortcut 里那一支)。
  const desc: KeyDescription = sig === CLOSE_WINDOW_SIGNATURE ? { kind: 'none' } : step.desc
  describeFrom = null
  target.send(CH.shortcut.describeKey, { seq: step.seq, desc, ...(describeBrief && { brief: true }) })
}

/**
 * 键盘宏正在录吗。
 *
 * **录制的挂钩点是 `fireAction`** —— 那是直接键与前缀键两条路共用的**唯一咽喉**
 * (见它上面那段注释)。挂在这儿的好处是:凡是能被按出来的命令,自动都能被录进宏,
 * 不需要每加一条命令就回来补一句。不经过它的只有两路,各自捎一步过来:渲染层就地执行的那些
 * (`shortcut:local-note`,打的字也走它),和 ⌘/ 那个「松手才切」的手势(noteProjectSwitch)。
 *
 * ⚠️ **重放时必须关掉**,否则宏会把自己重放出来的每一步又录一遍(无限长)。
 * 重放走的是 `shortcut:run-command` 那条(渲染层发起),它和这里是同一个 fireAction,
 * 所以那条路上要显式跳过录制 —— 见 registerShortcutIpc 里那个 handler。
 */
let macroRecording = false

/** 界面缩放每按一下走多少(Electron 的 zoomLevel,每 1 格是 1.2 倍)—— 和菜单那三项一样半格一走。 */
const ZOOM_STEP: Partial<Record<KeybindAction, number>> = { 'zoom-in': 0.5, 'zoom-out': -0.5, 'zoom-reset': 0 }

/** fireAction 里各自有一支、不查通道表的那些。canFire 得另外认下它们。 */
const SELF_HANDLED: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  'describe-key',
  'describe-key-briefly',
  'macro-record',
  'macro-start',
  'macro-end',
  'macro-end-or-play',
  'repeat-last',
  ...RESIZE_COMMANDS,
  ...WINDOW_COMMANDS,
  ...(Object.keys(ZOOM_STEP) as KeybindAction[]),
  ...(Object.keys(TRANSIENT_ENTRIES) as KeybindAction[])
])

/**
 * 上一条命令 —— ⌃X z 重复的就是它。`''` = 没有(刚启动,或者上一记是在打字)。
 *
 * 住在主进程,因为只有这儿看得见全部的键:走通道的在 fireAction 里记,由渲染层就地执行的
 * (⌃N、⌃K……)它也解析得出来,在 routeShortcut 末尾记。带着几(⌃U)由渲染层记,见 prefix-arg.ts。
 */
let lastCommand: KeybindAction | '' = ''

/** 上一记是 ⌃U / ⌃5 / ⌃-,或者正在打它后面的数字。 */
let typingArg = false

/** ⌃Q 的编码打了头一位:后面几位和收尾的 ⏎ / Esc 还是它的一部分(renderer/quoted-insert.ts 从那一位起把快捷键还回来)。 */
let typingCode = false

/** 这几条不算「上一条」:它们是「去叫一条命令」的那几下,不是命令本身。 */
const NOT_LAST: ReadonlySet<KeybindAction> = new Set<KeybindAction>([
  'leader',
  'run-command',
  'universal-argument',
  ...ARG_ACTIONS,
  'repeat-last',
  ...ONLY_ENTRIES
])

function noteCommand(action: KeybindAction): void {
  typingArg = action === 'universal-argument' || isArgAction(action)
  if (!NOT_LAST.has(action)) lastCommand = action
}

/** 主进程不管、放给渲染层的那一记。`resolved` = 它此刻是哪条命令,null = 不是命令,在打字。 */
function noteKey(input: Electron.Input, sig: string, resolved: KeybindAction | null, layers: LayerStack): void {
  if (BARE_MOD.has(input.key.toLowerCase())) return
  // 底栏和 helm 里按的键(M-x 打的名字、挑候选)都是外面那条命令的一部分。
  if (layers.includes('minibuffer') || layers.includes('helm')) return
  if (typingArg && /^[-0-9]$/.test(sig)) return // ⌃U 后面的数字是参数
  if (typingCode && /^[0-7]$/.test(sig)) return
  const ended = typingCode && /^(enter|escape)$/.test(sig)
  typingCode = false
  if (ended) return
  if (resolved) return noteCommand(resolved)
  typingArg = false
  lastCommand = ''
}

/**
 * 记进「最近按过的键」(⌃H l)。存在渲染层,那边还有一道:焦点在密码框里的不收。
 *
 * **打的字一个都不能进来**,所以只收两样:前缀的一整串,和单独一记带 ⌃ / ⌘ 的(⌥ 加字母在 mac 上
 * 打得出 ß 这种字,只有它真是一条命令时才算)。终端里的一概不记 —— 口令就是在那儿敲的。
 */
function noteLossage(target: WebContents, layers: LayerStack, pressed: PressedKeys): void {
  if (layers[layers.length - 1] === 'terminal') return
  target.send(CH.shortcut.lossage, pressed)
}

/** 不在前缀里的那一记。`action` = null 是主进程没认领的。 */
function noteLossageKey(
  input: Electron.Input,
  sig: string,
  action: KeybindAction | null,
  target: WebContents,
  fromPreview: boolean,
  layers: LayerStack
): void {
  const key = input.key.toLowerCase()
  if (input.isAutoRepeat || input.isComposing || BARE_MOD.has(key) || key === IME_PROCESS_KEY) return
  // 网页和 Git 状态页里没被 Selena 接走的键归它们自己:前者看不见焦点在不在密码框,后者的 ⌃F
  // 可能是它那串 ⌃X ⌃F 的后半截,照着单独一记报就是假话。数字参数在那儿也是同一件事,不算。
  const itsOwn = layers[layers.length - 1] === 'magit' && action && !isArgAction(action) && !canFire(action, layers, false)
  const mine = itsOwn ? null : action
  if (mine ? !/^(meta|ctrl|alt)\+/.test(sig) : fromPreview || !/^(meta\+|ctrl\+(?!alt\+))/.test(sig)) return
  noteLossage(target, layers, { seq: [sig], action: mine, end: mine ? 'ran' : 'own' })
}

/**
 * 这个动作**真的发得出去**吗?问的是直接键与 M-x / 宏重放;前缀路径按候选取命令,见 liveLeaf。
 *
 * 三道闸,缺一不可:
 *  ① **有没有投递通道** —— **只问直接键**。没有通道 ⇒ 放行,那一记落回渲染层由它自己那套
 *     处理(裸回车发送、⇧Tab 切模式正是这样活着的)。前缀键 / M-x / 宏重放那几条路上没有
 *     一记键可落回去(`keyless`),没通道的由 fireAction 请渲染层就地执行,所以恒发得出去。
 *  ② **此刻在不在活跃层里**(2026-08-14 加,分层 keymap)—— 「新建文件」在助理对话框里
 *     没有落点,⌘N 在那儿就不该动它。
 *  ③ **递归 minibuffer 的闸**(2026-08-16,见下面 blockedByMinibuffer)。
 */
const canFire = (a: KeybindAction, layers: LayerStack, keyless: boolean): boolean =>
  (keyless ||
    SELF_HANDLED.has(a) ||
    Boolean(TAB_NUM_CHANNEL[a] || PANELS.some((p) => p.action === a) || KEYBIND_CHANNELS[a])) &&
  isCommandActive(a, layers) &&
  !blockedByMinibuffer(a, layers)

/**
 * 底栏正问着话,而这条命令自己也要问一句 —— 拦下(emacs 的 `enable-recursive-minibuffers`,
 * 出厂 nil)。名单与判据在 shared/commands.ts 的 READS_MINIBUFFER_ACTIONS。
 *
 * ⚠️ **它是独立谓词,不是只写在 canFire 里的一句**:前缀键那条路按层取命令,但不认识
 *    这条闸,不在 fire 分支上再调一次的话,盲按 `⌥M p f` 照样开得出文件搜索框 ——
 *    提示面板只是**不列**它,没让人**按不动**它。
 *
 * ⚠️ 反过来也不能图省事把整个 canFire 塞进 leader 的 fire 分支:canFire 问的是命令自己的层,
 *    而前缀路径可以更宽(⌥M f s 哪儿都按得动,见 key-aliases.ts 的 PATH_LAYERS)。
 */
// 直接查栈、不过 normalizeStack:那个函数只补 'global' 和去重,对 'minibuffer' 在不在栈里
// 一个字都不改(见 shared/keymap.ts)。
const blockedByMinibuffer = (a: KeybindAction, layers: LayerStack): boolean =>
  readsMinibuffer(a) && layers.includes('minibuffer')

/**
 * Canonical signature of a keystroke.
 *
 * 规则本身在 shared/store.ts 的 keySignature —— 设置页的录制器调的是**同一个函数**。
 * 这里只做字段适配(Electron.Input 用 `control`,DOM 用 `ctrlKey`)。
 *
 * 以前这儿有一份自己的实现、录制器有另一份,靠注释维持一致:结果 `meta+shift+/`
 * (切到上一个项目)整整一个版本没有响应过 —— 两边都忘了 Shift+/ 的 `key` 是 `?`。
 */
function inputSignature(input: Electron.Input): string {
  return keySignature({
    key: input.key,
    code: input.code,
    meta: input.meta,
    ctrl: input.control,
    alt: input.alt,
    shift: input.shift
  })
}

/**
 * 「此刻按住的修饰键指向哪条编号标签条」—— 最后推给渲染层的值,只在变化时再推
 * (before-input-event 每个字符都来一次,不去重就是每键一条 IPC)。
 */
let lastModsFamily = ''

/** 一记键从哪一页送来。预览没有自己的层栈,助理那一页的要补上 `butler`,别的按那一页自己报的算。 */
export interface KeySource {
  id: number
  kind: 'page' | 'preview' | 'butler'
}
const stackAt = ({ id, kind }: KeySource): LayerStack =>
  kind === 'preview' ? PREVIEW_LAYERS : kind === 'butler' ? butlerLayers(id) : layersFor(id)

/** 修饰键最近一次的样子,和它是哪一页送来的。null = 松手那一记不会来了(见 clearMods),别再按它算。 */
let heldMods: { mods: Parameters<typeof tabFamilyAt>[0]; from: KeySource } | null = null

/**
 * 标签编号的浮现/熄灭信号(见 renderer/tab-numbers.tsx)。
 *
 * 为什么由主进程来数,而不是渲染层自己听 keydown/keyup:**切标签会把焦点挪走** ——
 * ⌥N 可能把焦点送进原生预览视图,那记松手的 keyup 就再也不到渲染层,编号会赖在屏幕上
 * 不走(用户报的正是这个)。而 before-input-event 挂在每一个 view 上:谁拿着焦点,
 * 按下和松开主进程都看得见。
 */
function trackMods(input: Electron.Input, sink: WebContents | null, from: KeySource): void {
  if (!sink || sink.isDestroyed()) return
  // keyDown / keyUp 都要看:松开修饰键时 input.meta/alt 已经变回 false,正是熄灭的时机。
  //
  // ⚠️ 别在这里加 `BrowserWindow.isFocused()` 之类的闸 —— 已实测:内嵌 view 拿着键盘焦点时
  // 窗口自己可能报 isFocused()===false,那道闸会把**松手那一记**一起丢掉,数字就永远赖着
  // (加过一次,正是用户第二次实测失败的原因)。「不是这扇窗的键」改由调用处按 view 类型筛。
  if (input.type !== 'keyDown' && input.type !== 'keyUp') return
  // 等待态里一律不亮:那时的 1-9 是**后续键**,不是标签号。
  //
  // ⚠️ 这道闸不是洁癖,是坑① 的**第二次发作**:进入等待态那记 ⌥M 被 preventDefault 之后,
  // 这一串按键的 keyUp 就全没了。此时若让编号亮起来,谁都没法再让它灭 —— 在等待态里按住 ⌘
  // 犹豫一下就足以复现。该不该在屏幕上提示 1-9 是**面板**的事(它自己会列出来)。
  heldMods = { mods: { meta: input.meta, ctrl: input.control, alt: input.alt, shift: input.shift }, from }
  pushFamily(sink)
}

/**
 * 按「此刻按着哪几个修饰键 + 焦点在哪块地方」算出该亮哪一排,变了才推。
 *
 * 单独一个函数是因为有两种时候要算:来了一记键,和**按住不放时焦点换了边**(⌘1–9 跟着焦点走,
 * 而那一刻没有键可等,见 `CH.shortcut.layers` 那一格)。
 */
function pushFamily(sink: WebContents): void {
  if (!heldMods) return
  const fam =
    shortcutCapture || leader.active
      ? ''
      : (tabFamilyAt(heldMods.mods, effectiveKeybindings(), stackAt(heldMods.from)) ?? '')
  if (fam === lastModsFamily) return
  lastModsFamily = fam
  sink.send(CH.shortcut.modsFamily, fam)
}

/**
 * 强制熄灭 —— 用在**「松手那一记注定不会来」**的每一处:
 *
 *  ① 窗口失焦 / 隐藏:焦点走了,keyUp 投不到任何一个 view;
 *  ② **刚 preventDefault 掉一记 keyDown**(见 routeShortcut 的调用处)—— Chromium 的行为是
 *     从那一刻起**这一串按键的 keyUp 全都不再派发**(keyDown 照旧),实测见
 *     e2e/shortcut-mods-probe.mjs 的 S2/S3/S4。
 *
 * 于是 tab-numbers 那条不变式要读作:数字在不在 = 修饰键此刻还按着吗 —— **除非这一记按键把
 * keyUp 通道掐断了**,那时只能当场熄灭。宁可早灭一步,也不能让数字赖在屏幕上不走(用户报的
 * 「⌘/ 切完项目、⌘. 切完秘书,数字不消失」就是这一幕:那时它只能等鼠标动一下才灭)。
 *
 * ⚠️ ⌘/⌥+数字 那三条 family 快捷键**不**走这里 —— 它们本来就不 preventDefault(正是 N14 的
 * 修法),keyUp 一路畅通,所以「切完标签手还按着 → 数字留着」那个行为不受影响(tabnum N13/N14)。
 */
function clearMods(sink: WebContents | null): void {
  heldMods = null
  if (!lastModsFamily) return
  lastModsFamily = ''
  if (sink && !sink.isDestroyed()) sink.send(CH.shortcut.modsFamily, '')
}

/**
 * 「⌘ 松手了」这一记,给项目切换预览态当提交信号用(见 routeShortcut 里 projectSwitch
 * 那一段、以及两处 before-input-event 调用处)。
 *
 * 认哪个键由**这一轮手势的键位签名**决定(`ProjectSwitchState.enter` 时从签名里取,见
 * project-switch.ts 的 `commitKeysFor`),不是按平台写死 —— 改绑成 `ctrl+/` 的 mac 上,
 * 松开的是 Ctrl。**不是**随便一个修饰键:`⌘⇧/` 松开 Shift 不该提交(用户手指经常先松
 * Shift、⌘ 还按着继续挑),只有松开签名里按住的那个才是「选定了,切」。这条键在
 * routeShortcut 里从不被 preventDefault(见那边的注释),所以这记 keyUp 保真能送到,
 * 不需要 clearMods 那种强制熄灭的兜底。
 */
function isProjectSwitchCommitKeyUp(input: Electron.Input): boolean {
  return input.type === 'keyUp' && projectSwitch.isCommitKey(input.key)
}

/**
 * 前缀键(⌥M)的等待态。判断在 shared/leader.ts,这一格可变状态在 main/leader.ts,
 * 这里只把它接上「往哪推」和「怎么熄灭编号」。
 *
 * **进程级单例,不分窗口不分 view**:预览那条路径调的是 handlePreviewInput,
 * 和主窗口那条操作同一份状态,所以「在预览里按 ⌥M、焦点被抢回来之后在主窗口按 W」连得上。
 * 后面那几记该按哪儿的层取命令,见 enterLeader。
 */
const leader = new LeaderState({
  push: (signal) => {
    if (uiRenderer && !uiRenderer.isDestroyed()) uiRenderer.send(CH.shortcut.leader, signal)
  },
  clearMods: () => clearMods(uiRenderer)
})

/**
 * ⌘/ ⌘⇧/ 的「预览再提交」等待态(仿 Cmd+Tab)。同样是进程级单例:预览视图那条路径调的是
 * `handlePreviewInput`,和主窗口共用同一份状态,焦点在预览和主窗口之间来回也连得上。
 *
 * ⚠️ **不接 clearMods** —— 这台状态机自己从不 preventDefault(见下面 routeShortcut 里
 * 那段注释),⌘ 的 keyUp 全程畅通,不存在「松手那一记注定不会来」这回事,不需要
 * clearMods 那种强制熄灭的兜底。
 */
const projectSwitch = new ProjectSwitchState({
  push: (signal) => {
    if (uiRenderer && !uiRenderer.isDestroyed()) uiRenderer.send(CH.shortcut.projectSwitch, signal)
  }
})

function setRecording(on: boolean, target: WebContents): void {
  macroRecording = on
  target.send(CH.shortcut.macroRecord, on)
}

/**
 * ⌘/ 松手落定了 —— 补记成「下一个 / 上一个项目」,走了几格记几步。取消的不记,转一圈回到原地的也不记。
 */
function noteProjectSwitch(moved: number): void {
  if (!macroRecording || !uiRenderer || uiRenderer.isDestroyed()) return
  for (let i = Math.abs(moved); i > 0; i--)
    uiRenderer.send(CH.shortcut.macroStep, moved > 0 ? 'toggle-workspace' : 'cycle-project-back')
}

/** 渲染层就地执行的那些(光标、改字、发送、草稿纸……)—— 主进程没有通道发给它们。 */
const runsInRenderer = (a: KeybindAction): boolean =>
  !KEYBIND_CHANNELS[a] &&
  !SELF_HANDLED.has(a) &&
  !TAB_NUM_CHANNEL[a] &&
  !PANELS.some((p) => p.action === a) &&
  a !== 'leader' &&
  a !== 'toggle-workspace' &&
  a !== 'cycle-project-back'

/**
 * 把一个动作发出去。**直接键与前缀键两条路共用这一个。**
 *
 * 分开写的话,「⌘W 关标签」和「⌥M W 关标签」迟早会变成两件不完全一样的事 —— 最典型的是
 * focusFirst 漏在其中一边(那半边的表现是:原生预览拿着焦点时按下去没反应)。
 *
 * 返回 true = 调用方该 preventDefault。
 */
function fireAction(
  action: KeybindAction,
  digit: number | null,
  target: WebContents,
  viaLeader: boolean,
  /**
   * 这一记键来自**原生预览视图**吗 —— 今天只有 `find-in-page` 读它(搜哪一块容器)。
   *
   * ⚠️ 必须一路传进来,不能在这儿从 `target` 反推:预览那条路调的是
   * `handlePreviewInput(input)`,`target` 恒是主渲染层(见那个函数)。从 target 上是分辨
   * 不出焦点在不在预览里的 —— 那正是那个参数存在的理由。
   */
  fromPreview: boolean,
  /**
   * 这一记键此刻生效的层栈 —— 调用方(`routeShortcut`/`registerShortcutIpc`)已经按发信方
   * 分桶算好,这里只管用,不再去读已经删掉的模块级 `activeLayers` 单例(2026-10-04,见
   * `layersBySender` 那段头注)。目前唯一的读者是 `find-in-page` 的 `findScopeFor`。
   */
  layers: LayerStack
): boolean {
  // F4:在录就停,没在录就放一遍。
  if (action === 'macro-end-or-play') action = macroRecording ? 'macro-end' : 'macro-play'
  noteCommand(action)
  // ── 助理面板自己做的那两条 ─────────────────────────────────────────────────
  // 在录制**之前**:宏是在主窗口里重放的,记下来的话放的就成了主窗口那条对话。
  // 「发送」的直接键(裸回车)走不到这儿:它没有投递通道,canFire 第①条就放行了,由那一页的输入框自己接。
  if (BUTLER_OWN.has(action) && layers.includes('butler')) {
    fireInButler(action, target)
    return true
  }
  // ── 录制:把这一步记下来 ────────────────────────────────────────────────────
  // **在所有分支之前**:下面好几支各走各的通道、当场返回,挂在它们后面就录漏了。
  // 编号那一族从 M-x 选中时还不知道是第几个,等渲染层问出来、带着数字再走一遍时才记。
  if (macroRecording && !MACRO_OWN_COMMANDS.has(action) && !NOT_A_STEP.has(action) && !(TAB_NUM_CHANNEL[action] && digit === null))
    target.send(CH.shortcut.macroStep, digit === null ? action : numberedCommand(action, digit))
  const numChannel = TAB_NUM_CHANNEL[action]
  if (numChannel) {
    if (digit === null) {
      if (!viaLeader) return false
      // 从 M-x 选中的没有数字可给 —— 请渲染层问一句「第几个」,它带着数字再走一遍 run-command。
      target.focus()
      target.send(CH.shortcut.localCommand, action)
      return true
    }
    // 项目条:切项目时原生预览可能正拿着焦点,不先抢回来焦点就落在一个已经不对的 view 上。
    // 换面板:落点是 DOM 里的一块,同跳转一族。从原生预览里换标签:它这就要被藏起来。
    if (fromPreview || action === 'select-project' || action === 'select-panel') target.focus()
    target.send(numChannel, digit)
    // ⚠️ 返回值**两条路故意不一样**,别"统一"掉:
    //  · 直接键(⌘1)返回 false = 不 preventDefault —— 标签编号要靠 ⌘/⌥ 的那记 keyUp 才能
    //    熄灭,拦下 keyDown 就等于把 keyUp 一起掐掉,数字会赖在屏幕上(实测 tabnum N14,
    //    用户连报三次)。
    //  · 前缀键(⌥M 3)返回 true —— 那记数字**没有修饰键**,编号本来就该是灭的
    //    (trackMods 在等待态里被闸住了),不吞掉反而会把 3 打进输入框。
    return viaLeader
  }
  const panel = PANELS.find((p) => p.action === action)
  if (panel) {
    // 恒为真:收起右侧面板时原生预览可能正拿着焦点,不先抢回渲染层,焦点就会落在一个
    // 已经不可见的 view 上 —— 之后**一个快捷键都不再响应**。
    target.focus()
    target.send(CH.shortcut.togglePanel, panel.id)
    return true
  }
  // C-h k:这一条**不是"做一件事",是"进入一个等待态"** —— 所以在这里单独一支,
  // 而不是走下面那张通道表。渲染层那边只负责画一句「按一记键」,答案由下一记按键在
  // routeShortcut 顶上那段算出来再推过去。
  if (action === 'describe-key' || action === 'describe-key-briefly') {
    target.focus() // 同 focusFirst 的理由:提示是个 DOM 浮层
    describing = []
    describeBrief = action === 'describe-key-briefly'
    describeFrom = layers === layersFor(target.id) ? null : layers
    target.send(CH.shortcut.describeArm, describing)
    return true
  }
  // 从 M-x 选中「前缀键」= 按了一下前缀键。直接键那条路不到这儿(routeShortcut 里单独一支)。
  if (action === 'leader') {
    if (!viaLeader || !leaderEnabled()) return false
    target.focus()
    enterLeader([], fromPreview, layers)
    return true
  }
  // 只为进连按态的那几条(⌥M t . 之类)。从前缀键来的已经停在里面了(pressInLeader),
  // 这一句管的是 M-x 选中的和用户自己配的直接键。
  const transient = TRANSIENT_ENTRIES[action]
  if (transient) {
    // 正在「接着按 z」的不换态:⌃X z 放出来的 `⌃U 4 ⌥M x ⇥` 之后还能接着按 z。
    if (leader.staying !== transient && leader.staying !== 'repeat') {
      target.focus() // 面板是 DOM,焦点在原生预览里时会被整块盖住
      holdTransient(transient, fromPreview, layers)
    }
    // 改字的那几个态,能不能改只有渲染层知道:改不了的由它说一句、把态收掉。
    if (deliverOf(action) === 'renderer-local') target.send(CH.shortcut.localCommand, action)
    return true
  }
  if (action === 'repeat-last') return repeatLast(target, fromPreview, layers)
  // 录宏的开关,和只管一头的那一对。按反了(在录又按开始、没在录又按结束)什么都不动,
  // 让渲染层说一句。
  if (action === 'macro-record' || action === 'macro-start' || action === 'macro-end') {
    const on = action === 'macro-record' ? !macroRecording : action === 'macro-start'
    target.focus()
    if (on === macroRecording) target.send(CH.shortcut.macroCommand, action)
    else setRecording(on, target)
    return true
  }
  // 录到一半就放(⌃X e、⌥M k k):先收住再放,放的就是刚录的这一段(Emacs 的 kmacro-end-and-call-macro)。
  // 放存过的也一样收住:宏里的步子不记账,接着录会少掉那一截。走到这儿的宏命令只剩放和存。
  // 只收 `macroRecording` 不够 —— 渲染层那份镜像也得跟着,不然它一直以为还在录。
  if (macroRecording && MACRO_OWN_COMMANDS.has(action)) setRecording(false, target)
  // ── 下一个 / 上一个项目 ────────────────────────────────────────────────────
  // ⌘/ 那条路在 routeShortcut 里单独一支(按住预览、松手才切)。这几条路上没有一记 ⌘ 可松,
  // 所以挑一步就当场提交 —— 只进预览的话那个框会挂满 10 秒安全阀,然后被**取消**。
  if (action === 'toggle-workspace' || action === 'cycle-project-back') {
    target.focus()
    projectSwitch.enter(action === 'toggle-workspace' ? 1 : -1)
    projectSwitch.commit()
    return true
  }
  // ── 调大小 ─────────────────────────────────────────────────────────────────
  // 带上最里面那一层:要调的是**按键时焦点所在**的那一栏,而从网页预览、秘书里按过来的,
  // 焦点已经被抢回主窗口,渲染层那时再问就问错了。
  if (isResizeCommand(action)) {
    target.send(CH.shortcut.resize, action, layers[layers.length - 1])
    return true
  }
  // ── 换块 / 收起 / 最大化 / 打开右侧 ────────────────────────────────────────
  // 同上带着层。这几条都要把焦点放到主窗口的某一块上,所以先把它从原生视图里抢回来。
  if (isWindowCommand(action)) {
    const from = homeLayer(layers)
    target.focus()
    target.send(CH.shortcut.windowCommand, action, from)
    return true
  }
  const zoom = ZOOM_STEP[action]
  if (zoom !== undefined) {
    // 和菜单里那三项同一个动作(Electron 的 zoomIn / zoomOut role 也是调 setZoomLevel)。
    // 夹在 Chromium 自己的 25%–500% 之内:超出去它不报错,只是数字接着涨、画面不动。
    const level = zoom === 0 ? 0 : Math.min(8.5, Math.max(-7.5, target.getZoomLevel() + zoom))
    target.setZoomLevel(level)
    target.send(CH.shortcut.zoomed, Math.round(1.2 ** level * 100))
    return true
  }
  // ── 没有通道,由渲染层就地执行 ──────────────────────────────────────────────
  // 两种来历:emacs 那几族(`renderer-local`,动的是渲染层的光标和杀死环),和发送 / 切模式 /
  // 草稿纸那几条(归各自那块界面处理,**故意**没有通道 —— 见 routeShortcut 末尾那段)。
  const route = KEYBIND_CHANNELS[action]
  if (!route) {
    // ⚠️ **直接键那条路不在这儿投递**(viaLeader 假),这一句不是防御性代码:
    //    ⌃N、裸回车那类直接键由渲染层自己的 keydown 接住(renderer/src/emacs-keys.ts、
    //    输入框、草稿纸)。主进程再发一趟 IPC 的话同一条命令执行两遍,而且 `return true`
    //    会把那一记 preventDefault 掉 —— 渲染层反倒收不到了。"什么都不做、返回 false = 放行"
    //    正是那条路要的答案。
    if (!viaLeader) return false
    // 前缀键(⌃X ⌃X)和 M-x / 宏重放那两条路上**没有那一记键落回渲染层**,得明说一声。
    // 位置在 macro-step 之后:该记的账先记完,两条路顺序一致。
    target.send(CH.shortcut.localCommand, digit === null ? action : numberedCommand(action, digit))
    return true
  }
  if (route.channel === CH.shortcut.commandPalette || route.channel === CH.shortcut.helmCommand) listFrom = outsideOf(layers)
  if (route.focusFirst) target.focus()
  // ⌘F 的载荷**现算**,表里那条是静态的(理由整段写在 KEYBIND_CHANNELS 里它自己那行上):
  // 搜对话记录、预览容器还是待办面板,取决于这一记键从哪个 view 来、以及此刻的层栈 ——
  // 渲染层那边没有任何一处读得出前半件事,猜的表现是"在预览里按 ⌘F,搜的却是对话"。
  //
  // findScopeFor 的第一条就是"fromPreview 优先、直接短路" —— fromPreview 为真时根本
  // 走不到读层栈那一步,所以这里直接传函数参数 `layers`(不再读已经删掉的模块级
  // `activeLayers` 单例)。判据本身是纯函数,单测在 shared/store.test.ts 里(这个文件自己
  // import 不进单测)。
  const arg = action === 'find-in-page' ? findScopeFor(fromPreview, layers) : route.arg
  // arg 没有时**别发** —— 纯信号通道的 preload 侧是 onSignal(忽略参数),多带一个 undefined
  // 不会出错,但会让 IPC 日志里的载荷变成噪音。
  // 焦点已经抢回主窗口,而这一族有几条要的是光标处的东西:人在助理、网页里的话,得让渲染层知道那不是它的光标。
  if (isAppCommand(action)) target.send(route.channel, action, outsideOf(layers) ?? layers[layers.length - 1])
  // 开还是收看光标在不在纸上。从助理、预览那两块独立的页面按来时,主窗口里停着的焦点说了不算。
  else if (action === 'toggle-scratch') target.send(route.channel, outsideOf(layers) !== null)
  else if (arg === undefined) target.send(route.channel)
  else target.send(route.channel, arg)
  return true
}

/**
 * 把上一条命令再发一遍(emacs 的 `repeat`)。走的就是 fireAction,所以录宏时录进去的是被重复的那条。
 *
 * 先告诉渲染层「要重复的是谁」:它把上回那个 ⌃U 的数重新挂好,或者说一句为什么不重复。
 * 两条消息同一条管道、挨着发,按住 z 连发也不会错位。
 */
function repeatLast(target: WebContents, fromPreview: boolean, layers: LayerStack): boolean {
  const last = lastCommand
  target.send(CH.shortcut.repeat, last)
  if (last && REPEATABLE_ACTIONS.has(last)) {
    // 助理面板是另一个页面:在那儿按 ⌃X 时焦点已经被抢回主窗口,接着「再跳到最前」跳的是主窗口里
    // 停着的那一块。挑地方的那些命令一律不从那儿发。
    const wrongPage = layers.includes('butler') && KEYBIND_KINDS[last] === 'context'
    if (!wrongPage && canFire(last, layers, true)) return fireAction(last, null, target, true, fromPreview, layers)
    refuse(target, last)
  }
  // 没得重复就别停在「接着按 z」里 —— 那时按 z 只会把同一句话再说一遍。
  leader.exit('fired')
  return true
}

/** 点了名却执行不了 —— 让底栏说一句为什么。**不许静默 return**:那和坏了没有区别。 */
function refuse(target: WebContents, id: string): void {
  target.send(CH.shortcut.localCommand, refusedCommand(id))
}

/**
 * 前缀树上的一片叶子此刻会执行哪一条 —— 面板列什么、按下去干什么都是它
 * (resolveLeaderKey 里用的是同一个 pickByLayer)。null = 这会儿按不动,别列。
 */
function liveLeaf(node: Extract<LeaderNode, { kind: 'action' }>, layers: LayerStack): KeybindAction | null {
  const action = pickByLayer(node.candidates, layers)?.action
  return action && !blockedByMinibuffer(action, layers) ? action : null
}

/** 此刻生效的前缀树:主路径,和还算数的附加路径。一次按键只取一份(理由见 leaderLevel)。 */
type LeaderTree = readonly [keys: ReturnType<typeof effectiveLeaderKeys>, aliases: ReturnType<typeof liveLeaderAliases>]
const leaderTree = (): LeaderTree => [effectiveLeaderKeys(), liveLeaderAliases(effectiveLeaderKeys())]

/** 这一组底下此刻有没有哪怕一条按得动的。一条都没有的组不列:走进去是一块空面板。 */
const groupAlive = (path: readonly string[], layers: LayerStack, tree: LeaderTree): boolean =>
  leaderLevel(path, ...tree).some((n) =>
    n.kind === 'group' ? groupAlive([...path, n.key], layers, tree) : liveLeaf(n, layers) !== null
  )

/**
 * 走到 `path` 这一层时推给渲染层的那张表。
 *
 * 结构由 shared/leader.ts 的 leaderLevel 算(面板画什么、按下去干什么读的是**同一个**函数);
 * 这里只多做一件主进程才知道的事:**此刻按不动的不列**,同一格上有几条的只列会执行的那条 ——
 * 面板撒谎比面板不存在更糟。
 */
function leaderPush(path: readonly string[], layers: LayerStack, tree = leaderTree()): LeaderPush {
  const next: LeaderNextItem[] = []
  for (const node of leaderLevel(path, ...tree)) {
    if (node.kind === 'group') {
      if (groupAlive([...path, node.key], layers, tree)) next.push({ kind: 'group', key: node.key, name: node.name })
      continue
    }
    const action = liveLeaf(node, layers)
    if (action) next.push({ kind: 'action', key: node.key, action })
  }
  return { prefix: effectiveKeybindings()['leader'], path: [...path], next }
}

/**
 * 同上,但把 `path` 底下**每一层**的命令全摊开(⌃H / ?)。键是从这一层起的一整串(`g p`),
 * 组本身不占行 —— 它底下的都已经列出来了。
 */
function leaderFullPush(path: readonly string[], layers: LayerStack): LeaderPush {
  const next: LeaderNextItem[] = []
  const tree = leaderTree()
  const walk = (at: readonly string[]): void => {
    for (const item of leaderPush(at, layers, tree).next) {
      if (item.kind === 'group') walk([...at, item.key])
      else next.push({ ...item, key: [...at.slice(path.length), item.key].join(' ') })
    }
  }
  walk(path)
  return { ...leaderPush(path, layers, tree), next, full: true }
}

/** 这一趟前缀是在哪儿起手的。只在等待态里有意义,每次进入都重写。 */
let leaderFrom: { fromPreview: boolean; layers: LayerStack } = { fromPreview: false, layers: ['global'] }

/**
 * 进入等待态。**四处入口都走这里**,因为起手那一刻的层栈得记下来:
 *
 * 在网页预览 / 秘书里按前缀键,焦点当场就被抢回主窗口(面板才看得见),后面几记于是从主窗口送来,
 * 而主窗口报的层是它自己上次停在哪儿。拿那一份取命令的话,在网页里按 ⌃X K,面板上写着
 * 「关闭右侧标签」,关掉的却是左边的对话。
 */
function enterLeader(path: readonly string[], fromPreview: boolean, layers: LayerStack): void {
  leaderFrom = { fromPreview, layers }
  leader.enter(leaderPush(path, layers))
}

/**
 * 停进连按态(shared/transient.ts)。已经在里面的,按一记推一遍 —— 安全阀跟着往后推。
 *
 * 起手那处同样要记:从 M-x 进来的本来不在等待态里,没人记过。
 */
function holdTransient(id: TransientId, fromPreview: boolean, layers: LayerStack): void {
  leaderFrom = { fromPreview, layers }
  const { name, keys } = TRANSIENTS[id]
  leader.hold(id, {
    prefix: effectiveKeybindings()['leader'],
    path: [],
    // 同一格的几记键空格隔开,which-key.tsx 画成「] / n / →」。
    next: keys.map((k) => ({ kind: 'action', key: k.sigs.join(' '), action: k.action })),
    stay: name
  })
}

/** 一整串签名,从唤醒键起(`alt+m p alt+q`)。底栏那句「没有绑定」按它画。 */
const leaderSequence = (path: readonly string[], sig: string, leaderSig: string): string => {
  const { head, rest } = leaderCrumbs(leaderSig, path)
  return [head, ...rest, sig].join(' ')
}

/**
 * 等待态里的一记键:判断全在 shared/leader.ts 的 resolveLeaderKey(逐条有单测),这里只按它的
 * 决定收尾。返回 `null` = 等待态到此为止,但这一记要按它本来的意思接着走常规路由
 * (误按 ⌥M 又反手 ⌘W 那种);否则是「吞不吞」。
 */
function pressInLeader(
  press: { sig: string; key: string; repeat: boolean; digit: number | null },
  target: WebContents
): boolean | null {
  // 起手那处的,不是送来这一记的那个 view 的 —— 见 enterLeader。
  const { fromPreview, layers } = leaderFrom
  const bindings = effectiveKeybindings()
  const path = leader.path
  const d = resolveLeaderKey({
    ...press,
    path,
    leaderSig: bindings['leader'],
    cancelSig: bindings['cancel'],
    leaderKeys: effectiveLeaderKeys(),
    layers,
    full: leader.full,
    staying: leader.staying
  })
  const seq = leader.staying ? [press.sig] : leaderSequence(path, press.sig, bindings['leader']).split(' ')
  const pressed = (action: KeybindAction | null, end: PressedKeys['end']): void => noteLossage(target, layers, { seq, action, end })
  switch (d.kind) {
    // 留在等待态。**吞不吞由它说了算**:纯修饰键那一记不能 preventDefault(会白掐掉这一串的
    // keyUp),而按住不放的自动重复必须吞(放行就把 `µ` 打进输入框)。见 resolveLeaderKey ①/⓪。
    case 'stay':
      return d.swallow
    // 按到一个组:下沉一层,面板换成那一层。等待态继续活着。
    case 'descend':
      leader.descend(leaderPush([...path, d.key], layers))
      return true
    // ⌫ 退一层。走的是同一条「换一层」的路(重新计时 + 重推面板),只是方向相反。
    case 'ascend':
      leader.ascend(leaderPush(path.slice(0, -1), layers))
      return true
    case 'expand':
      leader.expand(leaderFullPush(path, layers))
      return true
    case 'page':
      leader.page(d.by)
      return true
    case 'fire': {
      const blocked = blockedByMinibuffer(d.action, layers)
      // 要接着按的就停在那个态里。放在执行**之前**:执行到一半自己退出的(⌃X z 没得重复)才退得掉。
      if (d.stay && !blocked) holdTransient(d.stay, fromPreview, layers)
      else leader.exit('fired')
      // 底栏正问着话、而这条命令自己也要问一句 —— 不发(见 blockedByMinibuffer)。
      // **这道闸必须在这儿再来一次**:resolveLeaderKey 不认识它,leaderPush 只是不把那条
      // 列进面板,盲按 `⌥M p f` 一样走到这儿。等待态照常退出(那一记确实被消费了),
      // 但吞掉它 —— 走完前缀键还让 `f` 落进输入框是更坏的失效。
      pressed(d.action, blocked ? 'refused' : 'ran')
      if (blocked) {
        refuse(target, d.action)
        return true
      }
      return fireAction(d.action, d.digit, target, true, fromPreview, layers)
    }
    // 绑着、但这儿用不上 —— 说清楚在哪儿能用。吞掉它,理由同上。
    case 'elsewhere':
      leader.exit('fired')
      pressed(d.action, 'refused')
      refuse(target, d.action)
      return true
    case 'exit':
      leader.exit(d.reason)
      // 要按本意再走一遍的那种(⌥M 之后反手 ⌘W),下面常规路由会记它。
      if (!d.retry) pressed(null, d.reason === 'unknown' ? 'undefined' : 'cancel')
      if (d.reason === 'unknown') {
        target.send(CH.shortcut.leaderUndefined, leaderSequence(path, press.sig, bindings['leader']))
      }
      return d.retry ? null : d.swallow
  }
}

/**
 * Map a keyboard `before-input-event` to a renderer shortcut. Called from BOTH the
 * main window's handler AND the preview WebContentsView's handler (via
 * handleWindowInput / handlePreviewInput below), so shortcuts work no matter which
 * has focus. Returns true if handled (caller should preventDefault). Everything is
 * driven by the user-rebindable map (effectiveKeybindings, 设置→快捷键): single
 * `global` actions plus the two numbered `family` bindings ('mods+num' = mods+1-9).
 *
 * `context` 类(send / cycle-mode / save-file / 翻屏那两条)**仍然可以落到渲染层自己处理** ——
 * 见末尾那段:它们解析得出来,但只要没有投递通道就返回 false 放行。裸 Enter 不会被主进程
 * 拦下来正是靠这一条。
 *
 * `fromPreview` = 这记按键来自**原生预览视图**。必须显式传:那条路径调的是
 * `handlePreviewInput(input)`,所以 `target` 恒是主渲染层,**从它身上分辨不出焦点在不在
 * 预览里**。
 */
function routeShortcut(
  input: Electron.Input,
  target: WebContents,
  fromPreview: boolean,
  /** 此刻生效的层栈 —— 调用方算好传进来(主窗口/秘书各自按发信方分桶、预览恒为
   *  `PREVIEW_LAYERS`),见 `layersBySender` 那段头注。替换掉原来函数体内部那句
   *  `fromPreview ? PREVIEW_LAYERS : activeLayers` 的三元(那个三元现在挪到了调用方)。 */
  layers: LayerStack
): boolean {
  if (input.type !== 'keyDown' || target.isDestroyed()) return false
  if (shortcutCapture) {
    // 录制中让路。**顺带把等待态也退掉** —— 用户在设置页录键时一记 ⌥M 会把面板拉起来盖住
    // 录制行,而录制器又在捕获阶段吞掉所有键,那个等待态就再也退不掉了。
    leader.exit('capture')
    typingCode = lastCommand === 'quoted-insert' && /^[0-7]$/.test(inputSignature(input))
    return false // settings recorder is listening — let keys through
  }

  const bindings = effectiveKeybindings()

  // Numbered families: modifier set + any digit. Digits come from `code`
  // (Digit1..9) — on macOS holding Option composes a glyph into `key`, and `code`
  // stays layout/modifier-independent.
  const digit = /^Digit([1-9])$/.exec(input.code)
  const sig = inputSignature(input)
  const arg = digitArgOf(sig, input.code, bindings)

  // ── 「这记键是什么」(C-h k)────────────────────────────────────────────────
  // 排在**所有**路由之前(连等待态都在它后面):此刻用户要的是"告诉我",不是"执行它"。
  //
  // ⚠️ 纯修饰键要放过去 —— 用户按 ⌘S 时先到的是一记单独的 Meta,把它当成答案的话,
  //    这个功能永远只会回答「⌘」。同 resolveLeaderKey 的分支 ①(那儿栽过同一个坑)。
  if (describing) {
    if (BARE_MOD.has(input.key.toLowerCase())) return false
    // 输入法吃掉的那一记同样要放过 —— 同 resolveLeaderKey 的分支 ①b(理由整段写在那儿)。
    // 不放过的话中文模式下这个功能永远只会回答一句「process 没有绑定」。
    // 待答状态**留着**:摘输入上下文那一路(renderer/leader-ime.ts)也接在 describe-arm 上,
    // 所以用户再按一次就是一记正常的键了。
    if (input.key.toLowerCase() === IME_PROCESS_KEY) return false
    // 按住不放的重复不是又问了一记:⌥M h k 的 `k` 手指慢一点,答的就成了 `k` 自己。
    if (!input.isAutoRepeat) describePress(sig, digit ? Number(digit[1]) : arg, describeFrom ?? layers, target)
    // **吞掉**这一记:用户是来问路的,不是来执行的。放行的话「⌥M h 然后按 ⌘W」会一边
    // 告诉你那是「关闭当前对话」、一边真的把标签关掉。
    return true
  }

  // ── 等待态里的每一记按键 ─────────────────────────────────────────────────────
  // 放在最前面:等待态一旦活着,它对这记按键的解释优先于所有常规路由。怎么解释见 pressInLeader。
  if (leader.active) {
    const handled = pressInLeader(
      {
        sig,
        key: input.key.toLowerCase(),
        repeat: input.isAutoRepeat,
        digit: digit ? Number(digit[1]) : null
      },
      target
    )
    if (handled !== null) return handled
  }

  // ── 项目切换预览态里的 Esc:取消 ─────────────────────────────────────────────
  // 放在 leader 等待态之后、⌥⌘W 之前 —— 和 leader 那段一样,「正在预览」这件事一旦成立,
  // 它对这记按键的解释优先于常规路由。这一条**可以** preventDefault:Esc 不需要等一记
  // keyUp,取消不像 commit 那样非等 ⌘ 松手不可。
  if (projectSwitch.active && input.key === 'Escape') {
    projectSwitch.cancel()
    return true
  }

  // ── ⌥⌘W:关整扇窗 ─────────────────────────────────────────────────────────────
  // **这一记不走 NSMenu。** menu.ts 那一项还在(鼠标点得到、菜单栏上印着键帽),但键盘
  // 这条路由这里接管。
  //
  // ★ 2026-08-17 的实测把这件事的因果彻底翻了个个儿,值得留在这儿:
  //
  //  · 起初(08-16)把入口搬到这儿,理由写的是「before-input-event 是整条键盘链最前面的
  //    一环,谁在后面吞都绕不过去」。**那句话是错的,而且当时没有任何一支测试能证伪它** ——
  //    e2e 全套走 `webContents.sendInputEvent`,那是注进 Electron 内部的合成事件,天然
  //    绕过 NSMenu 和 Chromium 那一截。所以「搬过来之后 C8 变绿了」证明不了真机可用。
  //  · e2e/nsmenu-probe.mjs 补上了那一截(System Events 发真 CGEvent),量到的结论是:
  //    **⇧⌘W 这一记键在 Electron 里三处全空** —— 主进程 before-input-event 收不到、
  //    渲染层 keydown 收不到、`mainWindow.on('close')` 一次都没触发;把整个应用菜单
  //    `setApplicationMenu(null)` 摘掉之后照样收不到。而同一支探针里 ⌘P/⌘M/⌥M/⌘W/⇧⌘T/
  //    ⌥⌘W/⌃⌘W 全部收得到(⇧⌘T 是双修饰键的对照组,排除"发不出去"这种解释)。
  //  · 于是修法不是"换个入口",是**换键**:⌥⌘W 收得到,⇧⌘W 收不到,这一条应用层改不了。
  //
  // 键位定义在 menu.ts 的 CLOSE_WINDOW_ACCELERATOR / CLOSE_WINDOW_SIGNATURE(两处同步)。
  //
  // ⚠️ 位置:排在等待态**之后** —— 等待态里的 ⇧⌘W 该由 resolveLeaderKey 说了算
  //    (它会 exit + retry,然后掉到这儿再按本意执行一次)。排在它前面就等于"前缀键按到
  //    一半时 ⇧⌘W 仍然关窗",而那正是 leader 那套要避免的事。
  // ⚠️ 不判层:关窗是应用级动作,终端里、Monaco 里、预览里按下去都该是同一件事。
  //    它也不进 KEYBIND_ACTIONS —— `meta+shift+w` 在 RESERVED_SIGNATURES 里登记着,
  //    用户改不了它,那就没有"可改绑动作"这个身份。
  if (sig === CLOSE_WINDOW_SIGNATURE) {
    // 关的是**这记键所在的那扇窗**。`fromWebContents` 对主渲染层恒有值;预览那条路传进来的
    // target 本来就是 uiRenderer(见 handlePreviewInput),所以两条路都落在同一扇窗上。
    // 兜底取第 0 扇:一扇都找不到时什么都不做,总好过抛。
    const win = BrowserWindow.fromWebContents(target) ?? BrowserWindow.getAllWindows()[0]
    // close() 会走 mainWindow.on('close') 那个守卫 —— 问不问、怎么问全在那儿,这里不重复。
    win?.close()
    return true
  }

  // ── 进入等待态 ───────────────────────────────────────────────────────────────
  // 放在 family 数字分支**之前**:万一用户把前缀键改绑成 ⌘1,那个分支会先把它吃掉。
  if (leaderEnabled() && bindings['leader'] && sig === bindings['leader']) {
    // 焦点无条件抢回渲染层。**这不是为了收键,是为了让面板看得见** —— 原生 WebContentsView
    // 画在 DOM 之上,焦点在右侧预览里时一个 DOM 浮层会整块被盖住(与 focusFirst 同源的坑,
    // 只是这次的表现是「面板没出来」,更难查)。
    target.focus()
    enterLeader([], fromPreview, layers)
    // 必须 return true:调用处跟着的那句 clearMods 正是坑① 的防护 —— 前缀键自己带着 ⌘,
    // 这记 keyDown 被拦下之后 Meta 的 keyUp 就再也不来,标签编号会赖在屏幕上。
    return true
  }

  // ── 进入等待态:**别的前缀根**(⌃X ⌃H ⌃C ⌥G ⌥S)─────────────────────────────────
  // 和上面那条的差别只有两点,都在 shared/leader.ts 的 LEADER_ROOTS 里声明着:
  //  ① 根**不可改绑**(签名写死在那张表里,不读 effectiveKeybindings);
  //  ② 根**要让层** —— `C-x` 在终端里是 nano 的退出键、`C-c` 是中断,吞掉它等于让人退不出来;
  //     magit 里有它自己那套 `C-x o` / `C-c C-c`。⌥M 没有这一格是因为没人会在终端里按 `M-m`。
  //     只问**最里面那一层**:magit 上面开着 M-x 时,这一记归 M-x。
  //
  // 等待态的 path 从 `[根签名]` 起步(不是空数组):leaderLevel 得知道自己在哪棵树上。
  // 面板抬头画成「⌃X」而不是「⌥M ⌃X」,那一处判断在 shared/leader.ts 的 leaderCrumbs。
  // 组字中的那一记归输入法。
  if (leaderEnabled() && !input.isComposing && leaderRootAt(sig, layers, onMac())) {
    target.focus() // 同上:焦点在原生预览里时 DOM 浮层会被整块盖住
    enterLeader([sig], fromPreview, layers)
    return true
  }

  if (digit) {
    let mods = ''
    if (input.meta) mods += 'meta+'
    if (input.control) mods += 'ctrl+'
    if (input.alt) mods += 'alt+'
    if (input.shift) mods += 'shift+'
    const familySig = `${mods}num`
    // ⚠️ 这三条**发出去但返回 false**(= 不 preventDefault),和别的快捷键不一样。
    //
    // 为什么:实测(e2e/tabnum-probe.mjs N14)—— 一旦在 before-input-event 里
    // preventDefault 掉这记 keyDown,**这之后所有的 keyUp 就再也不来了**(keyDown 照旧来)。
    // 于是「⌘/⌥ 松开了没有」变成谁都看不见的事,标签编号只能永远赖在屏幕上 —— 用户连报三次
    // 的就是这个。编号只跟「修饰键此刻还按着吗」绑定,所以这记 keyUp 不能丢。
    //
    // 那 preventDefault 原本在防什么?① 菜单加速键 —— 本应用没有自定义菜单,Electron 默认
    // 菜单里也没有 ⌘/⌥+数字,所以没得可防;② 页面把 ⌥2 打成一个「™」进输入框,或者
    // Monaco / 终端把它当自己的键 —— 这一半改由**渲染层**在捕获阶段吞掉(见
    // renderer/tab-numbers.tsx 的 swallow),那里 preventDefault 不影响 keyUp 的投递。
    // 那条「返回 false」的纪律现在住在 fireAction 里(viaLeader=false ⇒ 返回 false)。
    for (const a of Object.keys(TAB_NUM_CHANNEL) as KeybindAction[]) {
      if (bindings[a] !== familySig) continue
      const to = followFocus(a, layers)
      noteLossageKey(input, sig, to, target, fromPreview, layers)
      return fireAction(to, Number(digit[1]), target, false, fromPreview, layers)
    }
  }

  // ── ⌘/ ⌘⇧/:项目切换「预览再提交」(仿 Cmd+Tab)────────────────────────────────
  // 这两条 2026-08-20 从 KEYBIND_CHANNELS 里挪出来了(见那张表旁边的注释),这里单独判断。
  //
  // **返回 false**,和上面的 family 数字键同一个理由(坑①):preventDefault 掉这记 keyDown
  // 会连 ⌘ 自己的 keyUp 一起掐掉,而「按住 ⌘ 连按 / 预览、松开才提交」这整套手势活下去的
  // 前提就是那记 keyUp 必须送到 —— 松手的信号靠它,不是靠这记 keyDown。渲染层自己在捕获
  // 阶段吞掉这记 keydown(renderer/project-switch.ts 的 swallow),不让它漏进 Monaco
  // (⌘/ 是编辑器「切换行注释」的键)。
  //
  // 「下一个/上一个是谁」不在这儿算 —— 主进程根本不掌握已打开项目的顺序(那是渲染层的
  // localStorage 状态),这里只报方向,candidate 的计算和最终 switchProject 调用都在渲染层。
  if (sig === bindings['toggle-workspace'] || sig === bindings['cycle-project-back']) {
    const cycle = sig === bindings['toggle-workspace'] ? 'toggle-workspace' : 'cycle-project-back'
    noteCommand(cycle)
    noteLossageKey(input, sig, cycle, target, fromPreview, layers)
    target.focus() // 同 focusFirst:预览可能正拿着焦点,HUD 是个 DOM 浮层,焦点得先抢回来
    const delta: 1 | -1 = sig === bindings['toggle-workspace'] ? 1 : -1
    if (projectSwitch.active) projectSwitch.step(delta)
    else projectSwitch.enter(delta, sig)
    return false
  }

  // 窗口面板的显隐 —— 一条通道带 panelId,而不是每块面板各占一条 channel。加一块面板就只在
  // shared/panels.ts 里加一行,这儿和 preload 都不用动(见那张表顶上的派生清单)。
  //
  // 放在下面那个通用循环**之前**只是为了让这一族读起来是一整块;两边的签名互斥由设置页的
  // 冲突检测(signaturesConflict)保证,不靠这里的先后。
  //
  // 面板命令哪一层都有,所以 resolveKey 答 null 只有一种意思:终端拿着焦点,这记 ⌥ 键归 shell。
  const panel = panelForSignature(sig, bindings)
  if (panel && resolveKey(sig, layers, bindings)) {
    noteLossageKey(input, sig, panel.action as KeybindAction, target, fromPreview, layers)
    return fireAction(panel.action as KeybindAction, null, target, false, fromPreview, layers)
  }

  // ── 分层解析(2026-08-14)────────────────────────────────────────────────────
  // 原先这里是一个遍历 KEYBIND_CHANNELS 的循环:**谁排在前面谁赢**,一条看不见的顺序规则。
  // 现在换成 shared/keymap.ts 的 resolveKey ——「**从内往外查,先命中先赢**」,也就是 emacs
  // 那条 global-map → major-mode-map 的查找链。同一记 ⌘S 在编辑器里是保存、在别处不是它,
  // 靠的就是这一句。
  //
  // ⚠️ **解析得出来 ≠ 发得出去**,这两件事必须分开,而且顺序不能反:
  //  · resolveKey 回答"这一记此刻是哪条命令"(纯语义,shared 里的纯函数)
  //  · canFire 回答"它此刻发得出去吗"(有没有投递通道 + 层对不对,只有主进程知道)
  // 解析到了却发不出去时**返回 false 放行**,这一记就落回渲染层由它自己那套处理 ——
  // `send` 绑的是裸 Enter,它正是靠这条才没有被主进程拦下来。少了这层区分,主进程会开始
  // 吞掉输入框里的每一记回车,而那是个**没有任何报错的失效**。
  // helm 开着时,面板自己那几记(⌥⇧R 改名、⌃J 看一眼 …)归面板 —— 它们在外面几层上绑着
  // 别的命令,不放行的话面板根本收不到。
  if (helmOwnsKey(sig, layers)) return false
  // 数字参数绑的是族签名(⌃num),resolveKey 查不到它。它没有投递通道:这儿只是认出来
  // (⌃H l、⌃X z 要知道这一记不是在打字),那一记照旧落回渲染层去攒。
  const resolved =
    followFocus(resolveKey(sig, layers, bindings), layers) ??
    (arg !== null && isCommandActive('digit-argument', layers) ? 'digit-argument' : null)
  noteLossageKey(input, sig, resolved, target, fromPreview, layers)
  if (resolved && canFire(resolved, layers, false)) {
    // focusFirst 的处理在 fireAction 里 —— 前缀键那条路要和这条**一模一样**。
    return fireAction(resolved, null, target, false, fromPreview, layers)
  }
  noteKey(input, sig, resolved, layers)
  return false
}

/**
 * 主窗口自己的 `before-input-event`。createWindow 挂的就是这个,`wc` 传的是那扇窗自己的
 * webContents(此刻也正是 `uiRenderer`,但这里不读那个模块级单例 —— 直接传局部量,同原来
 * 的写法,避免"窗口正在关、uiRenderer 已经被清了"那半拍的时间窗)。
 *
 * 返回 true = 调用方该 `event.preventDefault()`(随后自己调 clearMods,同原来的顺序 ——
 * trackMods 永远先跑一遍,不管这记键最后有没有被路由掉)。
 */
export function handleWindowInput(input: Electron.Input, wc: WebContents): boolean {
  trackMods(input, wc, { id: wc.id, kind: 'page' })
  if (projectSwitch.active && isProjectSwitchCommitKeyUp(input)) noteProjectSwitch(projectSwitch.commit())
  if (!routeShortcut(input, wc, false, layersFor(wc.id))) return false
  clearMods(wc)
  return true
}

/** 主窗口 `blur`/`hide` 时调 —— 两条事件都传 'blur' 这个 leader 退出原因,同原来的写法。 */
export function onWindowBlurOrHide(wc: WebContents): void {
  leader.exit('blur')
  clearMods(wc)
  projectSwitch.cancel()
}

/** `web-contents-created` 挂给**每一个** webContents(除了应用内浏览器那扇窗)—— 只管标签
 *  编号的浮现/熄灭,不管这记键最后有没有被路由(那是下面 handlePreviewInput 的活)。 */
export function trackModsFor(input: Electron.Input, from: KeySource): void {
  trackMods(input, uiRenderer, from)
}

/**
 * 键盘进了右侧那块原生网页:告诉渲染层把它那边的焦点也挪到右侧面板上。
 *
 * 不挪的话两边各说各的 —— 人在网页里,而主窗口的光标还停在输入框。网页那枚标签一关,键盘回到主窗口
 * 就落进输入框,连着按的第二下 ⌘W 关掉的是对话。
 */
export function notePreviewFocus(): void {
  if (uiRenderer && !uiRenderer.isDestroyed()) uiRenderer.send(CH.shortcut.previewFocus)
}

/**
 * 原生预览视图(右侧 WebContentsView)的 `before-input-event`。调用处已经用
 * 登记表(web-surfaces.ts)筛过("这确实是预览视图"),这里只管路由。
 *
 * `target` 恒是 `uiRenderer`(主渲染层)—— 预览视图自己没有快捷键面板,焦点在它里面按下的
 * 每一记都当成"从主渲染层发出、但来自预览"来处理(`fromPreview=true`)。`uiRenderer` 为
 * `null`(窗口正在关)时直接放行。
 */
export function handlePreviewInput(input: Electron.Input): boolean {
  if (projectSwitch.active && isProjectSwitchCommitKeyUp(input)) noteProjectSwitch(projectSwitch.commit())
  if (!uiRenderer || !routeShortcut(input, uiRenderer, true, PREVIEW_LAYERS)) return false
  clearMods(uiRenderer) // 同主窗口那一侧:拦下 keyDown 就等于放弃了 keyUp
  return true
}

/**
 * 秘书独立 WebContentsView 的 `before-input-event`。调用处已经用
 * `ButlerViewManager.forContentsId` 筛过("这确实是秘书视图")。
 *
 * `target` 恒是 `uiRenderer`(主渲染层)—— 和预览视图同一个理由:秘书自己没有快捷键面板,
 * 真正要执行命令(切标签、收面板……)的还是主窗口那份 DOM。但层栈**不**走 `PREVIEW_LAYERS`
 * 那种主进程代判的特例:秘书有自己真实的 DOM 和 `layer-report.ts` 上报,`fromPreview`
 * 恒为 `false`(`find-in-page` 之类读 `fromPreview` 的分支因此会走"非预览"那一支,这是对的
 * ——秘书面板不是预览容器,`findScopeFor` 不该把它当预览处理)。
 *
 * 例外是 BUTLER_OWN 那两条:「发送」「停下回答」投给它自己。
 */
export function handleButlerInput(input: Electron.Input, butlerWc: WebContents, takeKeyboard = (): void => butlerWc.focus()): boolean {
  if (projectSwitch.active && isProjectSwitchCommitKeyUp(input)) noteProjectSwitch(projectSwitch.commit())
  butlerPage = { wc: butlerWc, takeKeyboard }
  if (!uiRenderer || !routeShortcut(input, uiRenderer, false, butlerLayers(butlerWc.id))) return false
  clearMods(uiRenderer)
  return true
}

// ⚠️ **歧路,留着别再走一遍**(2026-09-09,同日删掉):这儿曾经有一个 `fireGestureNav(nav)`
//    —— 横扫手势直接从主进程 `fireAction('jump-back' / 'jump-forward')`。理由写得很像那么
//    回事:「和 ⌥, / ⌥.、md 工具条那两颗箭头完全是同一件事,挂同一个 fireAction,
//    `focusFirst` 自动跟着来」。它错在**答错了问题**:用户要的是「横扫只在预览里前进后退」,
//    而"指针此刻压着哪块面板"主进程压根答不出来(md/html/图片那几块是 DOM,不是原生视图),
//    于是那一版在对话上横扫也会跳。
//    现在的形状是:main/index.ts 把**方向**发到渲染层(`gesture:swipe`),命中预览面板时由
//    渲染层调 App 里那个 `jumpStep` —— 还是跳转环那同一个入口,"两条路分叉"并没有发生。
//    ⓘ 那一版顺带丢掉的是 `focusFirst`:焦点在原生预览视图里时,渲染层收不到键盘。这里不需要
//      它 —— 横扫走的是 IPC(不是按键),而收 IPC 不要求焦点在渲染层。

/**
 * 「编辑」菜单里的撤销 / 重做(menu.ts)。页面自己接住了 ⌘Z 就轮不到它:来的是鼠标点的,和页面没接的那些。
 *
 * 自家的页面(报过层栈的:主窗口、秘书)自己定撤哪一份历史;别的内容 —— 网页预览、开发者工具 —— 直接
 * 撤它自己的。哪个页面都没拿着焦点,就是系统的框(「存储为」里那格文件名),交给系统。
 */
export function editFromMenu(cmd: 'undo' | 'redo'): void {
  const wc = webContents.getFocusedWebContents()
  if (!wc) Menu.sendActionToFirstResponder(`${cmd}:`)
  else if (layersBySender.has(wc.id)) wc.send(CH.shortcut.editUndo, cmd)
  else wc[cmd]()
}

/**
 * 挂快捷键子系统自己的 7 条 `ipcMain.on` —— whenReady 里调一次(createWindow 之前,同原来
 * 的顺序:设置页录制器 / 层栈上报这些得在第一扇窗建好之前就能收)。
 */
export function registerShortcutIpc(): void {
  // Settings shortcut recorder: pause app-shortcut routing while capturing, so the
  // pressed combo reaches the page instead of triggering its current action.
  ipcMain.on(CH.shortcut.capture, (_event, on: unknown): void => {
    shortcutCapture = on === true
    // 面板已经在屏上时打开录制器:routeShortcut 那道闸只在**下一记按键**才生效,
    // 而录制器会在捕获阶段吞掉所有键 —— 不在这里退,等待态就卡死了。
    if (shortcutCapture) leader.exit('capture')
  })

  // 鼠标点了别处 —— 键盘那几条退出路径全在主进程里,这一条是**渲染层唯一看得见而主进程
  // 看不见的**(before-input-event 是键盘专属)。进入等待态时已经 target.focus() 过,
  // 所以鼠标一定落在渲染层。`textOnly` = 改字的命令没做成,只收它自己那几个态。
  ipcMain.on(CH.shortcut.leaderCancel, (_event, textOnly: unknown): void => {
    if (textOnly === true && !(leader.staying && TEXT_TRANSIENTS.has(leader.staying))) return
    leader.exit('mouse')
  })

  // magit 不认的那一串 ⌃X(`ctrl+x ctrl+f`)—— ⌃X 在 magit 里归它自己,它的键位表里没有
  // 的才交回来,在这儿的同一棵树上接着走(一步没走完就一步都没走,所以整串从头按)。
  // 走的就是手按那条路(pressInLeader),「有这条命令 / 没有绑定」因此不会有两种答案。
  //
  // `ask` = 那边的 C-h k 在问这一串是什么:只答,不执行。
  ipcMain.on(CH.shortcut.leaderWalk, (event, raw: unknown, ask: unknown): void => {
    if (typeof raw !== 'string' || !uiRenderer || uiRenderer.isDestroyed()) return
    const ui = uiRenderer
    const steps = raw.split(' ')
    if (!isLeaderRootSig(steps[0])) return
    const undefinedHere = (): void =>
      ask === true
        ? ui.send(CH.shortcut.describeKey, { seq: raw.split(' '), desc: { kind: 'none' } })
        : ui.send(CH.shortcut.leaderUndefined, raw)
    if (!leaderEnabled() || !reachableHere(raw, onMac())) return undefinedHere()
    const last = steps.length > 1 ? steps.pop()! : ''
    const key = last.slice(last.lastIndexOf('+') + 1)
    const digit = /^[1-9]$/.test(last) ? Number(last) : null
    // 最后一记得真在这棵树上才走。`?`、⌫ 这类在等待态里有固定意思的键,只在前缀面板亮着时算数,
    // 而 magit 里没亮过那块面板 —— 走进去的话会弹出 Selena 那一半,或者停在 Selena 的树上接着等。
    const known = leaderLevel(steps, effectiveLeaderKeys()).some((n) => n.key === last || (digit !== null && n.key === 'num'))
    if (last && !known) return undefinedHere()
    const layers = layersFor(event.sender.id)
    if (ask === true) {
      describing = steps
      describeBrief = false
      if (last) describePress(last, digit, layers, ui)
      else ui.send(CH.shortcut.describeArm, steps)
      return
    }
    enterLeader(steps, false, layers)
    if (last) pressInLeader({ sig: last, key, repeat: false, digit }, ui)
  })

  // 活跃的 keymap 层。渲染层在焦点变化时报上来(它自己去重,这里不再判"变没变")。
  //
  // **收进来先 coerce**:跨进程载荷一律不可信,而这一格会参与每一记按键的路由 ——
  // 塞进来一个不认识的层不会报错,只会让某些命令悄悄失灵。coerceLayerStack 把不认识的
  // 丢掉、形状不对时降级成 ['global'](等同分层之前),不抛。
  ipcMain.on(CH.shortcut.layers, (event, raw: unknown): void => {
    const now = coerceLayerStack(raw)
    layersBySender.set(event.sender.id, now)
    if (event.sender.id === uiRenderer?.id) {
      describeFrom = null
      if (heldMods) {
        heldMods.from = { id: event.sender.id, kind: 'page' }
        pushFamily(event.sender)
      }
    }
    // 连按到一半冒出一个等人打字的框(宏的最后一步是「切分支」「找文件」):接下来是在答它,
    // 再停在「接着按 e」里,打的第一个 e 就把宏又放一遍。
    const asks = (['minibuffer', 'helm'] as const).some((l) => now.includes(l) && !leaderFrom.layers.includes(l))
    if (leader.staying && asks) leader.exit('fired')
  })

  // 焦点在一个撤销归浏览器管的框里(密码框、内嵌页面):它那份历史只有从这儿撤得到。
  ipcMain.on(CH.shortcut.nativeUndo, (event, raw: unknown): void => {
    if (raw === 'undo' || raw === 'redo') event.sender[raw]()
  })

  // M-x 选中了一条命令 —— **回主进程走 fireAction**,而不是让渲染层自己去执行。
  //
  // 这是这个功能最重要的一条设计:命令面板**不实现任何动作**,它只说出一个名字。
  // 于是「M-x 运行推送」和「⌥M g p」从结构上就是同一件事,不可能变成两件不完全一样的
  // 事情(shared/store.ts 的 UI_COMMANDS 上写着同一条纪律,理由也一样)。
  //
  // 三道闸:
  //  ① 窗口还在不在 —— 只有这一道可以静默,没有地方可说了
  //  ② 认不认识这个 id(跨进程载荷不可信)
  //  ③ 此刻算不算数(canFire:层对不对、底栏是不是正问着话)—— 面板那边已经按层筛过一遍了,
  //     但那是**渲染层算的**,而路由归主进程管;两边各算一次、以主进程为准,同 leaderPush。
  ipcMain.on(CH.shortcut.runCommand, (event, raw: unknown): void => {
    if (!uiRenderer || uiRenderer.isDestroyed()) return
    const cmd = parseRunCommand(raw)
    if (cmd && listFrom === 'butler' && BUTLER_OWN.has(cmd.id)) {
      noteCommand(cmd.id)
      return fireInButler(cmd.id, uiRenderer)
    }
    const layers = layersFor(event.sender.id)
    if (!cmd || !canFire(cmd.id, layers, true)) return refuse(uiRenderer, cmd?.id ?? String(raw))
    // viaLeader=true:和前缀键那条路完全一样地投递(focusFirst、renderer-local 的
    // `shortcut:local-command` 等等)。没有按键要 preventDefault,返回值只剩一个意思:
    // false = 这一条此刻做不了(前缀键在设置里关着),要说出来。
    //
    // ⚠️ `viaLeader` 这个参数名到这儿已经名不副实了:它真正的含义是**「这条路上没有一记
    //    键会落回渲染层」**,所以主进程得把该做的事全做完。M-x 选中的、宏重放出来的
    //    都属于这一类。渲染层就地执行那条投递也在 fireAction 里 —— 别在这儿补第二份。
    // fromPreview=false:这条 IPC 是**渲染层**发起的,焦点按定义就在渲染层里。⌘F 从 M-x
    // 叫出来时因此搜的是对话记录 —— 那是对的:焦点在原生预览视图里时,M-x 那块面板压根
    // 开不出来(它自己也是 DOM)。
    // 选中的又是一张单子(M-x 里再叫 M-x):人还是从原来那处来的。
    const from = listFrom
    if (!fireAction(cmd.id, cmd.digit, uiRenderer, true, false, from && isAppCommand(cmd.id) ? [...layers, from] : layers)) refuse(uiRenderer, cmd.id)
    listFrom = from
  })

  // 宏重放的一步。和上面那条走同一个 fireAction,差在三处:
  //  · **要回话** —— 放 N 遍时哪一步没成就停在哪一步(emacs 的宏遇错也停)。`refused` = 此刻执行不了;
  //  · `local` = 归渲染层自己执行的那些:不再绕一趟 `shortcut:local-command`,放宏的那边就地跑、
  //    当场知道成没成;
  //  · **绝不能录**,也不算「上一条命令」(⌃X z 重复的是「重放」本身)。
  ipcMain.handle(CH.shortcut.replay, (event, raw: unknown): MacroReplayReply => {
    const cmd = parseRunCommand(raw)
    if (!uiRenderer || uiRenderer.isDestroyed() || !cmd) return 'refused'
    const layers = layersFor(event.sender.id)
    // 录的时候可能是从前缀路径按到的,而路径可以比命令自己的层更宽(在对话里按 ⌃X ⌃S 录得进去,
    // 就得放得出来)。
    const byPath = pathLayersOf(cmd.id).some((l) => layers.includes(l)) && !blockedByMinibuffer(cmd.id, layers)
    // 归渲染层自己执行的,成不成由它说:光看层说不准 —— 提交信息框、改名框里的改字键,列表里的
    // ⌃N ⌃P,处处能按的 ⌃V,登记的层里都没有那块面板。终端除外:替人按的那一记会原样喂给 shell。
    const local = runsInRenderer(cmd.id)
    const itsCall = local && !layers.includes('terminal') && !blockedByMinibuffer(cmd.id, layers)
    if (!byPath && !itsCall && !canFire(cmd.id, layers, true)) return 'refused'
    if (local) return 'local'
    const was = { recording: macroRecording, last: lastCommand }
    macroRecording = false
    try {
      return fireAction(cmd.id, cmd.digit, uiRenderer, true, false, layers) ? 'sent' : 'refused'
    } finally {
      macroRecording = was.recording
      lastCommand = was.last
    }
  })

  // 渲染层执行完一条 renderer-local 的命令 —— **只为记账**(录进宏)。
  //
  // 四道闸,和 shortcut:run-command 那三道同一条纪律(跨进程载荷不可信):
  //  ① 认不认识这个 id
  //  ② 它真的归渲染层自己执行吗 —— 别的族有自己的路(fireAction),从这儿混进来就是两份账
  //  ③ 此刻在不在录制 —— 渲染层那边也有一道闸(不录制时它一条 IPC 都不发),
  //     但那是**它算的**,以主进程为准,同 canFire
  //  ④ 宏自己的那几条命令不录(录了就是宏把"停止录制"也录了进去)
  //
  // 打的字和一次搜索也走这儿(载荷是个对象):绕这一圈只为了步序 —— 渲染层自己往后接的话,会和
  // 经 fireAction 来的那些步互相插队。形状由收的那一头验(kbd-macro.ts 的 coerceStep)。
  ipcMain.on(CH.shortcut.localNote, (_event, raw: unknown): void => {
    if (!macroRecording || !uiRenderer || uiRenderer.isDestroyed()) return
    if (typeof raw !== 'object' && !(isCommandId(raw) && runsInRenderer(raw))) return
    uiRenderer.send(CH.shortcut.macroStep, raw)
  })
}
