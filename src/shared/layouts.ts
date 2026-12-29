// 布局预设 —— **一记把四块面板一起摆好。**
//
// 四块面板各有一个开关(⌘⌥T / B / L / R,见 ./panels.ts),而日常真正在切的不是"某一块",
// 是**三种场合**:写东西时只想看对话、改代码时要会话加代码、排查时四块全开。用单个开关走到
// 那三种场合要按两到四记,而且要先在脑子里算出"现在哪几块是开的"—— 这张表把那笔账省掉。
//
// ⚠️ **四个单独开关一个都不删**(用户 2026-08-17 的原话)。预设是快捷方式不是替代品:
//    "把终端收掉、别的不动"这种一次性动作没有预设,也不该有。
//
// 一条条目往外派生:
//   ① 可改绑动作      shared/store.ts    KEYBIND_ACTIONS / KEYBIND_KINDS / defaultKeybindings
//   ② 中文名          shared/keybinds.ts KEYBIND_LABELS + KEYBIND_SHORT(设置页 + which-key)
//   ③ 前缀键路径      本表的 leaderKey   shared/leader.ts 的 DEFAULT_LEADER_KEYS 从这儿并进去
//   ④ 主进程的通道    main/index.ts      KEYBIND_CHANNELS(一条通道 + action id 当载荷)
//   ⑤ 桥的白名单      preload/api/shortcuts.ts   isLayoutAction
//   ⑥ 渲染层的落点    renderer/src/App.tsx       onLayoutPreset → 逐块 panels.set
//   ⑦ 标题栏那个下拉  renderer/src/App.tsx       LayoutPicker(名字与顺序都读这张表)
// 漏接了哪一样,由 shared/layouts.test.ts 报出来。
//
// ⚠️ **预设只管四块面板的显隐,不碰右侧面板里显示什么。** 试过让「开发」顺带把右侧切到代码
//    (openEditorFor),撤了 —— 那正是 App.tsx 的 togglePreview 上 2026-08-04 那条注释记着的
//    坑:写 rightMode 会盖掉用户显式选的预览,还会让 dev-server 自动切预览的那条 effect
//    永远不触发(判据是"rightMode 有没有值")。预设是**布局**,不是"替你决定看什么"。

import { PANEL_IDS, type PanelId } from './panels'

// ⚠️ **表的顺序 = 下拉里的行序**。按"开的面板从少到多"排,读起来是一根滑杆。
export const LAYOUTS = [
  {
    id: 'focus',
    action: 'layout-focus',
    label: '专注',
    hint: '四块全收,只留会话',
    // `w` 是面板组(见 shared/leader.ts 的 LEADER_GROUPS),三条预设和四块面板同组 ——
    // 它们操作的是同一个对象。组内 t/b/l/r 已被四块面板占着,取三个说得出口的:f = focus、
    // D = dev(小写的 `w d` 照 Spacemacs 是收起当前这一块)、a = all。
    //
    // ⚠️ backlog 里写的是 `⌘1/2/3`,**那条做不了**:⌘1-9、⌘⌥1-9 这两族数字键
    //    已经整族分给了几条标签条(见 shared/store.ts 的 TAB_NUM_FAMILIES),抢一记就等于
    //    在那一族里挖个洞。预设默认因此**不占直接键**,只走前缀树 —— 想要直接键的话
    //    设置→快捷键里录一个就是了(它们和别的命令一样是可改绑动作)。
    leaderKey: 'w f',
    open: { toolbar: false, terminal: false, history: false, right: false }
  },
  {
    id: 'dev',
    action: 'layout-dev',
    label: '开发',
    // 「工具条」也算进来:项目命令(起服务、跑测试)是改代码时一直要够到的东西,
    // 而它是那些命令**唯一**的入口。
    hint: '会话 + 代码,留着工具条',
    leaderKey: 'w shift+d',
    open: { toolbar: true, terminal: false, history: false, right: true }
  },
  {
    id: 'full',
    action: 'layout-full',
    label: '全开',
    hint: '四块都开(排查时用)',
    leaderKey: 'w a',
    open: { toolbar: true, terminal: true, history: true, right: true }
  }
] as const satisfies readonly {
  id: string
  action: string
  label: string
  hint: string
  /** 前缀键之后的路径(空格分隔)。合法性与冲突由 shared/leader.ts + leader.test.ts 把关。 */
  leaderKey: string
  /**
   * 这个预设下每块面板开不开。
   *
   * ⚠️ **必须写全四块**(`Record<PanelId, boolean>` 逼着写):加一块新面板时,这三条
   * 各自"它该开还是该关"是一个必须有人回答的问题,而漏答的表现是那块面板在预设之间
   * 随机残留 —— 于是 matchLayout 永远匹配不上,下拉常年显示「自定」。
   */
  open: Record<PanelId, boolean>
}[]

export type LayoutDef = (typeof LAYOUTS)[number]
export type LayoutId = LayoutDef['id']
/** 布局类动作的联合 —— 并进 shared/store.ts 的 KeybindAction。 */
export type LayoutAction = LayoutDef['action']

export const LAYOUT_IDS: readonly LayoutId[] = LAYOUTS.map((l) => l.id)
export const LAYOUT_ACTIONS: readonly LayoutAction[] = LAYOUTS.map((l) => l.action)

/** IPC 载荷来自另一个进程 —— 进渲染层之前先过这道(同 isPanelId 的理由)。 */
export function isLayoutAction(v: unknown): v is LayoutAction {
  return typeof v === 'string' && (LAYOUT_ACTIONS as readonly string[]).includes(v)
}

/** 按动作 id 取那一条。不认识给 undefined —— 调用方多半来自跨进程载荷。 */
export function layoutForAction(action: string): LayoutDef | undefined {
  return LAYOUTS.find((l) => l.action === action)
}

/**
 * 此刻这套开合正好是哪个预设?都不是给 null —— 那就是下拉上的「自定」。
 *
 * ⚠️ 判据是**四块全对**,不是"包含"。松一档(比如只看右侧面板)的话,「开发」会在终端
 * 也开着的时候仍然显示成「开发」,而那时按一下「开发」屏幕会变 —— 一个"当前值"控件
 * 显示着一个按下去还会变的值,是这块界面唯一不能犯的错。
 */
export function matchLayout(open: Record<PanelId, boolean>): LayoutDef | null {
  return LAYOUTS.find((l) => PANEL_IDS.every((id) => l.open[id] === open[id])) ?? null
}
