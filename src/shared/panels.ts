// 窗口面板的显隐 —— **加一块新面板,只改这张表。**
//
// 一条条目往外派生五样东西:
//   ① 可改绑动作          shared/store.ts   KEYBIND_ACTIONS / KEYBIND_KINDS / defaultKeybindings
//   ② 主进程的路由分支    main/index.ts     routeShortcut(命中就发单条 shortcut:toggle-panel)
//   ③ 桥接契约            shared/api/shortcuts.ts + preload/api/shortcuts.ts  onTogglePanel
//   ④ 渲染层的显隐状态    renderer/usePanels.ts(含 localStorage 持久化)
//   ⑤ 动作的中文名        shared/keybinds.ts     KEYBIND_LABELS(设置页那张表 + 前缀键提示面板共用)
//   ⑥ 前缀键之后的路径    本表的 leaderKey       shared/leader.ts 的 DEFAULT_LEADER_KEYS 从这儿并进去
// 漏接了哪一样,由 shared/panels.test.ts 报出来 —— 那条测试就是这张表的闸。
//
// ⚠️ `action` 沿用**历史 id**('toggle-history' / 'toggle-preview'),不要为了对齐 `id` 改名:
// 用户已经录过的改绑是按 action 存盘的,改名 = coerceKeybindings 认不出 = 静默丢掉他的键位。

/** 面板落在窗口的哪条边。只用于设置页的排序与默认键位的助记,不决定 DOM 结构。 */
export type PanelSlot = 'left' | 'right' | 'bottom' | 'top'

// ⚠️ **表的顺序 = 界面的顺序**:标题栏「布局」浮层的面板段(App.tsx LayoutPicker,map 本表)、
// 布局按钮 tooltip 里「开着:…」的列举、设置页快捷键那四行,全从这张表的顺序出来。
// 定成 顶 → 左 → 右 → 底(2026-11-27 用户指定,原为 上 → 下 → 左 → 右)。
export const PANELS = [
  {
    // 顶部工具条(项目命令)。上面那条「键位取位置而不是词首缩写」的注释就是为它留的:
    // 顶部 = T,⌘⌥T。(⌘T 是「新建对话」,两者签名不同,不冲突;meta+alt+t 也不在
    // RESERVED_SIGNATURES 里。)
    //
    // 叫「项目工具条」而不是「命令条」:第二个住户已经能看见了 —— 预览工具条上那句
    // `● 已上线 http://localhost:5173` 本来就是**项目级**的,不是某个 site tab 的,
    // 它挂在那儿是历史包袱。而 `action` 是用户改绑的存盘键,改名 = 静默丢掉他录过的键位,
    // 所以名字现在就得定死。
    id: 'toolbar',
    action: 'toggle-toolbar',
    label: '项目工具条',
    slot: 'top',
    defaultKey: 'mod+alt+t',
    // 前缀键之后的**路径**(空格分隔)。四块面板都在 `w`(面板)组里,组内取的同样是
    // **位置**(top/bottom/left/right),和 defaultKey 一个助记 —— ⌥M w t 与 ⌘⌥T 说的是同一件事。
    leaderKey: 'w t',
    // 另外三块默认关,是因为它们都是"额外的东西";工具条是这个功能唯一的入口,
    // 默认关等于功能默认不存在。
    defaultOpen: true
  },
  {
    id: 'history',
    action: 'toggle-history',
    label: '对话历史栏',
    slot: 'left',
    // 键位取的是**位置**(Left / Right / Bottom)而不是词首缩写 —— 加第四块面板时不用再想
    // 助记(顶部就是 T),也不会出现「H 到底是 History 还是 Hide」这种问题。
    // `mod` 由 defaultKeybindings 按平台展开成 meta / ctrl。
    //
    // 刻意避开的两个:⌥⌘H 是 macOS 的「隐藏其他」,⌥⌘I 是 Electron 默认菜单的 DevTools。
    // routeShortcut 挂在 before-input-event 上,抢得过菜单加速键 —— 正因为抢得过,才更不能抢。
    defaultKey: 'mod+alt+l',
    leaderKey: 'w l',
    defaultOpen: false
  },
  {
    id: 'right',
    action: 'toggle-preview',
    label: '右侧面板',
    slot: 'right',
    defaultKey: 'mod+alt+r',
    leaderKey: 'w r',
    defaultOpen: false
  },
  {
    id: 'terminal',
    action: 'toggle-terminal',
    label: '底部终端',
    slot: 'bottom',
    defaultKey: 'mod+alt+b',
    leaderKey: 'w b',
    defaultOpen: false
  }
] as const satisfies readonly {
  id: string
  action: string
  label: string
  slot: PanelSlot
  defaultKey: string
  /** 前缀键之后的路径(空格分隔,如 'w t')。合法性与冲突由 shared/leader.ts + panels.test.ts 把关。 */
  leaderKey: string
  defaultOpen: boolean
}[]

export type PanelDef = (typeof PANELS)[number]
export type PanelId = PanelDef['id']
/** 面板类动作的联合 —— 并进 shared/store.ts 的 KeybindAction。 */
export type PanelAction = PanelDef['action']

export const PANEL_IDS: readonly PanelId[] = PANELS.map((p) => p.id)
export const PANEL_ACTIONS: readonly PanelAction[] = PANELS.map((p) => p.action)

/** IPC 载荷来自另一个进程 —— 进渲染层的状态机之前先过这道。 */
export function isPanelId(v: unknown): v is PanelId {
  return typeof v === 'string' && (PANEL_IDS as readonly string[]).includes(v)
}

/** 哪块面板绑了这个签名?没有给 undefined。`bindings` 是**当前生效**的键位表,不是默认值 ——
 *  用户改过绑之后两者会不一样。 */
export function panelForSignature(sig: string, bindings: Record<string, string>): PanelDef | undefined {
  if (!sig) return undefined
  return PANELS.find((p) => bindings[p.action] === sig)
}
