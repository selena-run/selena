// Bridge contract fragment: the `butlerView` namespace of window.api. See ./index.ts.
//
// 秘书独立 WebContentsView 的 bounds/可见性通道 —— 两条单向通道,两个不同的发送方,
// 详见 channels.ts 里 `CH.butlerView` 那段头注:主窗口只报"该不该显示",秘书自己的文档
// 只报"我量出来多大"。main 进程把两者拼起来算最终矩形(见 main/butler-view.ts)。
import type { KeybindAction } from '../store'

export interface ButlerViewApi {
  /** 主窗口发:秘书「真开着」/「正在退场」/「这次是她自弹的」(不带矩形——矩形由 main
   *  进程自己拼)。详见 channels.ts `CH.butlerView.sync` 那段头注——原生可见性由 main 进程按
   *  `open || leaving` 算,三位都原样转发给秘书自己的文档(见 `onOpenPush`)。 */
  sync: (open: boolean, leaving: boolean, selfOpened: boolean) => void
  /** 秘书自己的文档发:`.butler-drawer` 量出来的真实宽高(CSS px,未乘 zoom)。 */
  reportSize: (width: number, height: number) => void
  // ── Stage 3d:回调转 IPC,见 channels.ts `CH.butlerView` 那段头注的拆分说明 ──────────
  /** 秘书自己的文档发:摊开待办那一层。 */
  openTasks: () => void
  /** 秘书自己的文档发:「去看看」某个项目。 */
  openProject: (projectId: string) => void
  /** 秘书自己的文档发:打开设置页。 */
  openSettings: () => void
  /** 秘书自己的文档发:关掉整块面板(连按 Esc 到最外那一档)。 */
  closeRequest: () => void
  /** 秘书自己的文档发:她此刻在办事/闲下来了。 */
  busyChange: (busy: boolean) => void
  /** 秘书自己的文档发:别收我。 */
  holdChange: (hold: boolean) => void
  /** 秘书自己的文档发:她那边出现 focusin/pointerdown/keydown/wheel 之一——
   *  自动收起闸门 ②,详见 channels.ts `activityPing` 那段头注。 */
  activityPing: () => void
  /** 秘书自己的文档发:鼠标当前是否压在 `.butler-drawer` 上——闸门 ②/⑤,
   *  详见 channels.ts `hoverChange` 那段头注。 */
  hoverChange: (inside: boolean) => void
  /** 秘书自己的文档发(`<LinkLayer>` 的 `onLocal`):点到了一条 localhost 链接,
   *  交给主窗口的右侧预览面板,详见 channels.ts `openLink` 那段头注。 */
  openLink: (url: string) => void
  /** 主窗口订阅:秘书发来的「摊开待办」请求。 */
  onOpenTasks: (callback: () => void) => () => void
  /** 主窗口订阅:秘书发来的「去看看某个项目」请求。 */
  onOpenProject: (callback: (projectId: string) => void) => () => void
  /** 主窗口订阅:秘书发来的「打开设置页」请求。 */
  onOpenSettings: (callback: () => void) => () => void
  /** 主窗口订阅:秘书发来的「关掉整块面板」请求。 */
  onCloseRequest: (callback: () => void) => () => void
  /** 主窗口订阅:秘书上报的忙闲状态。 */
  onBusyChange: (callback: (busy: boolean) => void) => () => void
  /** 主窗口订阅:秘书上报的「别收我」状态。 */
  onHoldChange: (callback: (hold: boolean) => void) => () => void
  /** 主窗口订阅:秘书上报的「有人在用她」信号(无负载,来一次算一次)。 */
  onActivityPing: (callback: () => void) => () => void
  /** 主窗口订阅:秘书上报的「鼠标是否压在她身上」状态。 */
  onHoverChange: (callback: (inside: boolean) => void) => () => void
  /** 主窗口订阅:秘书发来的「点到一条 localhost 链接」请求。 */
  onOpenLink: (callback: (url: string) => void) => () => void
  /** 秘书自己的文档订阅:main 进程报的「主窗口内容区当前多宽多高」——用来钉死
   *  `--butler-vw-ref`/`--butler-vh-ref`,见 channels.ts `hostSize` 那段头注的死锁说明。 */
  onHostSize: (callback: (width: number, height: number) => void) => () => void
  /** 主窗口订阅:秘书 view 当前的 x/y/宽度/是否可见——`useHangerAnchor` 算 `--bh-hang` 和
   *  「按钮底边 → 卡顶边」那道缝用,见 channels.ts `bounds` 那段头注。view 还没建过时回调
   *  收到 `null`。 */
  onBounds: (callback: (rect: { x: number; y: number; width: number; visible: boolean } | null) => void) => () => void
  /** 主窗口发:吊挂装饰的样式 + 落法 + 算好的 `--bh-hang` + 那道缝 + 当前 `data-toolbar`
   *  (工具条开合驱动 `--butler-top` 两态 58/77,见 channels.ts `hangerSync` 那段头注——
   *  顺带搭的车,理由同一个:这份文档没法自己查到主窗口的 `data-toolbar`)。
   *
   *  ⚠️ `anim`(bounce/sway)是 2026-10-04 补的,别再漏:秘书文档从来没被盖过
   *  `data-hanger-anim`,于是 `:root[data-hanger-anim='bounce'] .butler-drawer.is-open`
   *  **永远不匹配**,卡退回老的 `butler-summon`(0.34s)在跑,而主窗口那半边的绳子跑的是
   *  `bh-bounce-cord`(0.62s,另一条曲线)——两头时长差了近一倍,读成"绳子和面板连不上"。
   *
   *  ⚠️ `gap`(秘书按钮底边 → 卡顶边那道缝,CSS px)是同日第二笔:绳身/顶篷/联机线整体搬
   *  进了秘书自己的文档(用户要求"绳子与面板放在一个进程主体中"),那边要在**它自己的**
   *  局部坐标系里摆这些东西。缝不能让秘书文档自己照 `--butler-top − --bh-top` 去算:
   *  `--butler-top` 有工具条两态(58/77),而 main 的 `TOP_MARGIN` 是常量 58、卡压根不跟着
   *  下去,照算会得到 35.5 这个屏幕上不存在的缝。真值只有 main 知道,所以由主窗口拿
   *  `onBounds` 回来的 `y` 减按钮底边算好再推过来。 */
  hangerSync: (style: string, anim: string, hang: number | null, gap: number, toolbarOpen: boolean) => void
  /** 秘书自己的文档订阅:该把 `data-hanger`/`data-hanger-anim`/`--bh-hang`/`--bh-gap`/
   *  `data-toolbar` 盖成什么。 */
  onHangerPush: (
    callback: (style: string, anim: string, hang: number | null, gap: number, toolbarOpen: boolean) => void
  ) => () => void
  /** 秘书自己的文档订阅:`<ButlerHub open leaving selfOpened>` 该传什么——`sync` 收到的那
   *  三位原样转发,见 channels.ts `openPush` 那段头注。 */
  onOpenPush: (callback: (open: boolean, leaving: boolean, selfOpened: boolean) => void) => () => void
  /** 主窗口发:用户改过的键位变了,main 进程转发给秘书 view(如果它已经创建)。 */
  keybindingsSync: (keybindings: Partial<Record<KeybindAction, string>>) => void
  /** 秘书自己的文档订阅:main 进程转发来的最新一份。 */
  onKeybindings: (callback: (keybindings: Partial<Record<KeybindAction, string>>) => void) => () => void
}
