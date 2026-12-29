// Bridge contract fragment: the `shortcuts` namespace of window.api. See ./index.ts.

import type { LayerId } from '../commands'
import type { DescribeAnswer, PressedKeys } from '../keymap'
import type { LeaderSignal, ProjectSwitchSignal } from '../keybinds'
import type { LayoutAction } from '../layouts'
import type { PanelId } from '../panels'
import type {
  AppCommand,
  MxCommand,
  FileCommand,
  FindScope,
  GitCommand,
  HelmCommand,
  ResizeCommand,
  RightTabCommand,
  RunKindCommand,
  TabStep,
  UiCommand,
  ViewCommand,
  WindowCommand
} from '../store'

/** 宏重放一步的回话:`sent` 发出去了;`local` 归渲染层自己执行;`refused` 此刻执行不了。 */
export type MacroReplayReply = 'sent' | 'local' | 'refused'

/**
 * 录进宏的一步在路上的样子:命令 id(编号那一族带着数字,同 runCommand);自带形状的是一段字、
 * 一次搜索,或者连着 ⌃U 参数一起记的命令。`late` = 主进程记过这一步了,这是后来答的那句。
 */
export type MacroNote = string | { kind: 'command' | 'text' | 'search'; [field: string]: unknown }

/** Keyboard shortcuts forwarded from the main process. Each returns an unsubscribe fn. */
export interface ShortcutsApi {
  /** Cmd/Ctrl+W — close the active tab. */
  onCloseTab: (callback: () => void) => () => void
  /** Cmd/Ctrl+T — open a new tab. */
  onNewTab: (callback: () => void) => () => void
  /**
   * ⌘⇧T — 重开**刚关掉**的那条对话(浏览器惯例,和 ⌘W 一对)。
   *
   * 栈整个住在渲染层(App 的 closedTabsRef):主进程手里既没有标签、也没有草稿。
   * 载荷是空的 —— 弹哪一条由渲染层按当前项目决定(见 App 的 reopenTab)。
   *
   * ⚠️ 这是**这次运行内**的撤销,不落盘。重启后找旧对话走历史侧栏,那是另一条路。
   */
  onReopenTab: (callback: () => void) => () => void
  /** Cmd/Ctrl+1-9 — select the Nth tab (1-based; clamps to the last). */
  onSelectTab: (callback: (index: number) => void) => () => void
  /**
   * ⌘⇧] / ⌘⇧[ — 往右 / 往左走一格对话标签,**走到头绕回去**。
   *
   * 与 onSelectTab 的分工:那条是随机访问(第 N 个),这条是相邻步进。两者刻意分开 ——
   * 一个吃索引、一个吃方向,合成一条通道就得发明一种"既是数字又是方向"的载荷。
   *
   * ⚠️ 绕回去(wrap)是**渲染层**的事:主进程不知道此刻这个项目下有几个标签
   * (标签是每项目一份、还会被过滤,见 App 的 selectTab)。载荷里只有方向。
   */
  onStepTab: (callback: (step: TabStep) => void) => () => void
  /** 右侧第 N 枚标签(1 起)。没有第 N 枚怎么说由渲染层定 —— 这一头不知道有几枚。 */
  onSelectRightTab: (callback: (index: number) => void) => () => void
  /** 键盘进了右侧那块原生网页(点进去的,或者它自己拿的)。 */
  onPreviewFocus: (callback: () => void) => () => void
  /**
   * 右侧标签的另外五条(⌃⇧W 关 / ⌃⇧T 重新打开 / 前缀键 `v n`·`v l`·`v h`)——
   * **一条通道,载荷是 action id**,同 onGitCommand 的范式。
   *
   * 落点是 App 顶层那个按 `rightStrip` 分发的路由函数(同 onSelectRightTab):右侧标签条是
   * 「代码」固定档 + 常驻区 + 会话区三段混排的,而这三段各归各的状态 —— "当前是哪一枚、
   * 它属于哪一段"只有渲染层算得出来,所以载荷里没有标签 id。
   *
   * ⚠️ 绕回去(wrap)与"哪些标签此刻在条上"同样是渲染层的事,理由逐字同 onStepTab:
   *    日常工作台会把 site 标签整类藏起来,主进程这边连数都数不对。
   */
  onRightTabCommand: (callback: (command: RightTabCommand) => void) => () => void
  /** Cmd/Ctrl+Alt+1-9 — switch to the Nth project (1 = 日常; clamps to the last). */
  onSelectProject: (callback: (index: number) => void) => () => void
  /** ⌥M 1–9 — 光标到第 N 块面板(次序见 renderer/pane-cycle.ts)。 */
  onSelectPanel: (callback: (index: number) => void) => () => void
  /** Cmd+I — focus the message input. */
  onFocusInput: (callback: () => void) => () => void
  /**
   * 「跳到某块区域」这一族(前缀键的 j 组)—— **把焦点真的送进去**,不只是把它显示出来。
   *
   * 与 notify 的 onGoto(NavTarget)刻意分开:那条管的是「点了通知,界面该落在哪儿」,它只切
   * 视图;这一族多做一件事 —— 切完之后**焦点要进到那块区域里**。开着但焦点不在里面的面板,
   * 对键盘用户等于不存在。
   *
   * 目的地没打开时由渲染层负责先打开(开面板 / 切标签),所以这里没有「先开再跳」两条通道。
   */
  onFocusChat: (callback: () => void) => () => void
  onFocusGit: (callback: () => void) => () => void
  onFocusEditor: (callback: () => void) => () => void
  /** ⌥M j p:落到右侧面板此刻摊着的那份文档。它是例外 —— 没有就说一声,不替人开一份。 */
  onFocusDoc: (callback: () => void) => () => void
  onFocusTasks: (callback: () => void) => () => void
  onFocusTerminal: (callback: () => void) => () => void
  /** ⌥M j h:对话历史,收着就先展开。 */
  onFocusHistory: (callback: () => void) => () => void
  /** ⌥M j a:正在等你答复的那张卡。没有就说一声。 */
  onFocusPending: (callback: () => void) => () => void
  /** ⌥M a n:打开通知中心,焦点进列表。 */
  onOpenNotifications: (callback: () => void) => () => void
  /**
   * 记待办(`⌥M a a`,2026-12-18)—— 叫出待办的录入框。待办层原本关着的,记完 / Esc 收起时
   * 连同待办层一起收回、焦点还回原处(org-capture 的手感);原本开着的就只开录入框。
   */
  onCaptureTask: (callback: () => void) => () => void
  /**
   * 代码库管理的七条命令(前缀键的 g 组:状态页 / 暂存文件 / 提交 / 推送 / 拉取 / 取回 / 分支)。
   *
   * **一条通道,载荷是 action id**,与 onTogglePanel 同一个范式 —— 一个命令一条 channel
   * 意味着每加一条都要动主进程、preload、契约三处,而三处里总有一处会漏。
   *
   * 命令**不带目标项目**:它落在当前项目的代码库面板上,而"当前是哪个项目"只有渲染层知道
   * (主进程这边连项目切换都是靠 IPC 返回值同步的)。渲染层收到后自己去开那块面板 ——
   * 面板可能还没挂载,那一段的 pending 槽见 App 的 editorRefsFor。
   */
  onGitCommand: (callback: (command: GitCommand) => void) => () => void
  /**
   * 「界面上那颗按钮」这一族(前缀键的 m 组与 c 组:模型 / 用心程度 / 工作方式 / 复制这条回答 /
   * 这条消息的分叉回退)。
   *
   * 与 onGitCommand **分成两条通道**是有理由的,不是没整理:那七条要穿过懒挂载的组件树
   * (App → 编辑器面板 → 改动面板,中间两个 pending 槽),这五条的落点一直挂在主界面上。
   * 合成一条只统一了名字,分发那一头照样是两套 —— 而那时"为什么这条走这条路"就没地方写了。
   *
   * 消息级那两条作用在**光标所在**的那条消息上(⌥M j c 跳进对话记录,↑↓ 走消息);没有光标
   * 时退回最后一条。哪条是"光标所在"只有渲染层知道(那是 document.activeElement),所以
   * 载荷里没有消息 id。
   */
  onUiCommand: (callback: (command: UiCommand) => void) => () => void
  /** 对话里上 / 下一条提问、焦点不动滚另一侧。分成单独一族的理由见 shared/store.ts 的 VIEW_COMMANDS。 */
  onViewCommand: (callback: (command: ViewCommand) => void) => () => void
  /**
   * 调大小(⌥M w ] 那四条、编辑器字号三条)。
   *
   * `layer` 是按键那一刻焦点所在的最里面那一层 —— 要调的就是它那一栏。渲染层别自己再问:焦点本来
   * 在网页预览里的话,主进程已经把它抢回来了,那时问到的是另一栏。
   */
  onResize: (callback: (command: ResizeCommand, layer: string) => void) => () => void
  /** 主要从 M-x 叫的那几条(换风格包、深浅色、给对话改名、停下回答……),载荷是 action id。 */
  onMxCommand: (callback: (command: MxCommand) => void) => () => void
  /** 换块、收起、最大化、打开右侧(⌃X o / 0 / 1 / 3)。`layer` 同上:说的是按键时焦点所在的那一块。 */
  onWindowCommand: (callback: (command: WindowCommand, layer: string) => void) => () => void
  /** 另存为、文件历史 —— 说的都是当前项目开着的那个文件。 */
  onFileCommand: (callback: (command: FileCommand) => void) => () => void
  /**
   * 落点在 App 自己手里的那一族(shared/store.ts 的 APP_COMMANDS):上一个标签、撤回面板变动、
   * 当前文件的路径与改名删除、重跑停命令、诊断、计时、逐个问的替换、书签、链接、跑文件、查词、改字符串。`layer` 同上。
   */
  onAppCommand: (callback: (command: AppCommand, layer: string) => void) => () => void
  /** 界面缩放变成了百分之几(主进程已经调好了,这一声只为了让人看见)。 */
  onZoomed: (callback: (percent: number) => void) => () => void
  /**
   * helm 的几条入口(⌥M b b 找任何东西 / ⌥M r l 开回上一块 / ⌥M s s 在这条对话里找;⌥M / 是项目全文搜 helm-ag)。
   *
   * **一条通道,载荷是 action id**,同 onGitCommand 的范式。落点是 App 顶层那一个
   * `<Helm />` —— 三条都不穿过懒挂载的组件树,所以这一族不需要 pending 槽。
   *
   * ⚠️ M-x 走的**不是**这条,是它自己那条 `onCommandPalette`(理由见 shared/store.ts 的
   *    HELM_COMMANDS)。两条通道开出来的都是 helm,但这一族是新入口,那条有自己的历史。
   */
  onHelmCommand: (callback: (command: HelmCommand) => void) => () => void
  /**
   * `p T` / `p c` / `p u` —— 跑这个项目归在这一档里的命令。
   *
   * 载荷是 **RunKind**(`'test' | 'build' | 'dev'`)而不是 action id:渲染层拿到它直接去
   * `commandsOfKind` 筛,中间不需要一张 action→kind 的映射表。三条动作共用这一条通道,
   * 范式同 onGitCommand。
   *
   * ⚠️ 它**不一定**开面板:这一档只有一条命令时直接就跑了,多条才摆出一块 helm 来挑。
   */
  onRunKind: (callback: (kind: RunKindCommand) => void) => () => void
  /** `p a` —— 在实现文件和它的测试之间跳。无载荷:跳哪儿由渲染层按"这个项目上次开的
   *  那个文件" + shared/impl-test.ts 的命名规则现算。 */
  onImplTest: (callback: () => void) => () => void
  /**
   * ⌘F — 摆出「在这一屏里找」那条查找栏。
   *
   * 载荷是**搜哪一块容器**('chat' | 'preview',见 shared/store.ts 的 FindScope),由主进程
   * 按这一记键从哪个 view 来现算。渲染层**不要自己推**:它读不出焦点在不在那块原生视图里,
   * 推错的表现是"在预览里按 ⌘F,高亮却出现在对话记录上"。
   *
   * ⚠️ 两块容器的搜法完全不同:对话记录在渲染层自己的 DOM 上找(复用 isearch 那套平串),
   *    预览容器只能走主进程的 `webContents.findInPage`(见 window.api.preview.find)。
   *    这条通道只负责"把栏打开、告诉它搜哪儿"。
   */
  onFindInPage: (callback: (scope: FindScope) => void) => () => void
  /**
   * 保存当前打开的文件(⌘S / ⌥M F S / ⌃X ⌃S)。
   *
   * 直接键只在编辑器那几层算数(见 shared/commands.ts);前缀那两串在哪一层都会发过来。
   *
   * ⚠️ 直接键 ⌘S 还有第二条路:Monaco 自己的 onKeyDown(editor/monaco-views.tsx)。
   * 两条路同时只有一条跑,第二条是降级(层栈没报上来时接住),见主进程那边
   * KEYBIND_CHANNELS 里 'save-file' 上的注释。
   */
  onSaveFile: (callback: () => void) => () => void
  /**
   * ⌘N / ⌥M f n — 在文件树里**就地**长出一个新文件的名字输入框。
   *
   * 与 onSaveFile 同层(`editor`)、同样没有 focusFirst,理由一样:能触发它就说明焦点
   * 已经在编辑器里了。
   *
   * ⚠️ 落点跟着**文件树里选中的那一项**走:选中的是文件夹就建在里面,是文件就建在它旁边
   * (和右键菜单那条 startCreate 逐字同一个规则 —— 两套规则迟早会走散)。什么都没选时
   * 建在项目根上。
   */
  onNewFile: (callback: () => void) => () => void
  /**
   * ⌥M f t — 在文件树中定位当前打开的文件。同 onNewFile:`editor` 层、没有 focusFirst;
   * 编辑器没挂载时渲染层什么都不做(没开着的编辑器里没有"当前文件")。
   */
  onRevealInTree: (callback: () => void) => () => void
  /** Cmd+P — 快速打开项目文件(浮层,按文件名模糊找 → 在代码 tab 打开). */
  onQuickOpen: (callback: () => void) => () => void
  /**
   * ⌥X / ⌥M ⎵ — 摆出 **M-x 命令面板**(按名字找一条命令并执行,见 renderer/command-palette.tsx)。
   *
   * 与 onQuickOpen 是同一个形状两种内容:那个找文件,这个找**能力**。
   */
  onCommandPalette: (callback: () => void) => () => void
  /**
   * 面板里选中了一条命令 —— **交回主进程执行**。
   *
   * ⚠️ 这条通道存在的全部理由:命令面板**不实现任何动作**,它只说出一个名字,由主进程走
   * 和快捷键完全同一条路(fireAction)把它发出去。渲染层自己去执行的话,「M-x 运行推送」
   * 和「⌥M g p」迟早变成两件不完全一样的事(shared/store.ts 的 UI_COMMANDS 上有同一条纪律)。
   *
   * 主进程收到后仍然会再验一遍「认不认识 + 此刻发不发得出去」—— 路由归它管。
   */
  runCommand: (id: string) => void
  /** 宏重放的一步(写法同上)。和 runCommand 走同一条路,只是要等一句回话 —— 哪一步没成就停在哪一步。 */
  replayCommand: (id: string) => Promise<MacroReplayReply>
  /**
   * 键盘宏的录制态变了(开始 / 结束)。主进程是这件事的**权威** —— 录制的挂钩点在它的
   * `fireAction` 上(直接键与前缀键共用的唯一咽喉)。
   */
  onMacroRecord: (callback: (recording: boolean) => void) => () => void
  /** 录进去一步。录制中每条被按出来的命令、每次打的字都会来一次。 */
  onMacroStep: (callback: (step: MacroNote) => void) => () => void
  /**
   * **一条由渲染层执行的命令刚跑完,或者刚打了几个字** —— 只用于记账(录进宏)。
   *
   * 那一族(光标 / 杀死环 / isearch)主进程认得但**不投递**(shared/commands.ts 的
   * `deliver: 'renderer-local'`),于是它们不经过 `fireAction`,而录制的挂钩点就在
   * `fireAction` 上 —— 不补这一条,宏里就永远录不到一记 ⌃N。
   *
   * ⚠️ **只在录制中发**。移动键的频率决定了这里不能有常态开销:非录制状态一条 IPC 都不发,
   * 渲染层自己拿 `onMacroRecord` 的结果当闸(见 renderer/emacs-keys.ts 的 setMacroRecording)。
   *
   * ⚠️ 记账走主进程而不是渲染层本地 append:**主进程是步序的唯一权威**,
   * 本地 append 会和 IPC 过来的步(那些走 fireAction 的命令)互相插队。
   */
  noteLocalCommand: (step: MacroNote) => void
  /**
   * 请在当前焦点处执行一条主进程没有通道的命令(从 M-x 选中的、前缀键按出来的)。
   *
   * ⚠️ **绝不能**挂进 fireAction 的按键路径 —— 按键时 fireAction 必须继续返回 false 让这一记
   * 落回渲染层,否则每记 ⌃N 都变成一趟 IPC。
   */
  onLocalCommand: (callback: (id: string) => void) => () => void
  /**
   * 「编辑」菜单里的撤销 / 重做(点的,或者页面没接住的那记 ⌘Z)。撤哪一份历史由渲染层按焦点定;
   * 该撤浏览器自己那份的(密码框、内嵌页面……)再用 `nativeUndo` 请主进程撤 —— 焦点在内嵌页面
   * 里的话,页面自己撤不到那里头去。
   */
  onEditUndo: (callback: (command: 'undo' | 'redo') => void) => () => void
  nativeUndo: (command: 'undo' | 'redo') => void
  /** 宏的几条命令(重放 / 放 N 遍 / 每行放一遍 / 起名存下……,以及开始、结束按反了)—— 一条通道 + id 当载荷,同 onGitCommand。 */
  onMacroCommand: (callback: (command: string) => void) => () => void
  /**
   * ⌃X z 要把哪一条再来一次(命令 id;`''` = 没有上一条)。**它不是命令本身** —— 主进程随后会把
   * 那一条照常发出来(肯重复的话,名单是 shared/commands.ts 的 REPEATABLE_ACTIONS)。渲染层借这一声
   * 把上回带着的 ⌃U 参数重新挂好,或者说一句为什么没重复。
   */
  onRepeat: (callback: (last: string) => void) => () => void
  /**
   * ⌥, — **跳转 / 返回栈**(emacs 的 mark-ring / xref:`M-,` 跳回来)。
   *
   * 不是新语义:用户 emacs 里 `s-b` / `s-f` 干的就是这件事(go-mode 里跳定义/跳回来、
   * org-mode 里打开链接/回到 mark),二十年的肌肉记忆。**但键位不同** ——
   * 2026-08-15「⌥ 接管 Meta」之后 alt+b / alt+f 归了 `backward-word` / `forward-word`,
   * 这一对搬到 emacs 出厂就有的 xref 键上(store.ts 的 jump-back / jump-forward)。
   */
  onJumpBack: (callback: () => void) => () => void
  /**
   * ⌃⌥,(`C-M-,`)— 跳转环**往前**。另外两个入口(⌥M j f、md 工具条那颗 →)也走这条。
   */
  onJumpForward: (callback: () => void) => () => void
  /**
   * ⌥. — **跳到定义**(emacs 的 `M-.` / xref-find-definitions)。
   *
   * 这一条和上面那对的关系是:⌥. 跳过去、⌥, 跳回来 —— 回来那半**复用的就是跳转环**
   * (跳之前 `pushJumpFor` 推一格),所以不需要第二套返回栈。
   *
   * 后端是主进程里跑的真 language server(`window.api.lsp.definition`),
   * 方案 设计文档。
   */
  onGotoDefinition: (callback: () => void) => () => void
  /**
   * ⌥⇧/(出厂)/ ⌥M j r(前缀)— **找引用**(emacs 的 `M-?` / xref-find-references)。
   *
   * 和 `onGotoDefinition` 是**同一条 LSP 管道上的另一种请求**:跳定义问"这个符号在哪儿
   * 声明",这条问"还有哪些地方在用它"——结果可能一条直接跳,可能一屏,走 helm 单子挑,
   * 和跳定义"多个候选进 helm 的 definitionSource"是同一套取舍。
   */
  onFindReferences: (callback: () => void) => () => void
  /**
   * ⌥G i、⌥M j s(只有前缀路径,⚠️ 没有直接键)— **跳符号**(emacs 的 imenu)。
   *
   * 和上面两条不同:它不问 LSP server"定义/引用在哪",而是问"这个文件里有哪些符号",
   * 落点永远是**当前文件**内的另一处,不会换文件。没给直接键是用户明确要求的
   * ——emacs 里 imenu 本来就没有出厂全局键,先不占一个位置,用一阵子再看要不要升
   * (store.ts 的 defaultKeybindings 里 `goto-symbol` 是空串,不是漏填)。
   */
  onGotoSymbol: (callback: () => void) => () => void
  /**
   * ⌥⇧R(出厂)/ ⌥M j n(前缀)— **改名**(emacs lsp-mode 的 `lsp-rename`)。
   *
   * ⚠️ 这是这一族里**唯一会改文件的**。另外三条最坏是"没跳成",这条最坏是"改了一半" ——
   *    所以它那条路上多了两道别人没有的闸:先 `prepareRename` 问一次能不能改,拿到清单
   *    之后**落盘前摆出来给人看**(helm 预览)。改完还分两路:开着的文件走编辑器
   *    (⌘Z 撤得回来),没开的才写磁盘。
   *
   * ⚠️ 键位**刻意不挨着跳转那三记**(⌥, / ⌥. / ⌃⌥,):那几记按错只是跳一下,这记按错
   *    会改文件。
   */
  onRenameSymbol: (callback: () => void) => () => void
  /**
   * ⌥M b s — **草稿纸**(emacs 的 `*scratch*`):没开就开,露着就过去,光标在上面才收。正文住主进程,见 ./scratch.ts。
   * `away` = 按键的人在助理或预览那两块独立的页面里,主窗口自己的焦点停在哪儿都不算「在上面」。
   */
  onToggleScratch: (callback: (away: boolean) => void) => () => void
  /**
   * ⌃H k、⌃H c、⌥M h k — 进入「**下一记键是什么**」的等待态(emacs 的 `C-h k`)。`seq` 是已经按过的那几记:
   * 空 = 刚开始;前缀后面每多读一记,再推一次。
   *
   * 这条只是让渲染层画一句「按一记键」;**答案由主进程算**(它才知道路由会拿那记键做什么),
   * 从 onDescribeKey 那条推回来。渲染层自己查一遍表得到的是"它以为的答案",两者一旦分岔
   * 这个功能就成了**一个会说谎的自省** —— 那比没有它更坏。
   */
  onDescribeArm: (callback: (seq: readonly string[]) => void) => () => void
  /** 答案来了。 */
  onDescribeKey: (callback: (answer: DescribeAnswer) => void) => () => void
  /**
   * 刚按完一记带修饰的键、或者一整串前缀(⌃H l 列的就是这些)。**先于命令本身到** —— 命令可能
   * 把焦点挪走,而「焦点在不在密码框里」要问按键那一刻的。
   */
  onLossage: (callback: (pressed: PressedKeys) => void) => () => void
  /**
   * ⌘J — avy 跳转:打两个字符,跳到屏幕上任意一处:正文里的字、能聚焦的东西(汉字按拼音首字母)。
   *
   * 载荷是空的 —— 打哪两个字符、屏幕上此刻有什么,全在渲染层(那是 DOM 的事)。主进程
   * 只负责"把这一记送到"。见 renderer/avy-jump.tsx 与 renderer/emacs/avy.ts。
   */
  onAvyJump: (callback: () => void) => () => void
  /**
   * 展开 / 收起一块**窗口面板**(⌘⌥L 历史栏 / ⌘⌥R 右侧 / ⌘⌥B 底部终端)。
   *
   * 三块面板共用这一条通道、用 `panelId` 区分,而不是各占一条 —— 面板是会继续加的,一块一条
   * channel 意味着每次都要动主进程、preload、契约三处。表在 shared/panels.ts。
   */
  onTogglePanel: (callback: (panelId: PanelId) => void) => () => void
  /**
   * 布局预设(⌥M w f 专注 / w d 开发 / w a 全开)—— **一记把四块面板一起摆好**。
   *
   * 载荷是 action id,渲染层拿它去 shared/layouts.ts 的 `layoutForAction` 查那张开合表,
   * 然后逐块 `panels.set(id, 值)`。
   *
   * ⚠️ 刻意**不复用 onTogglePanel**:那条的语义是"翻转某一块",而预设是"把四块设成
   *    某个值"。拆成四条 toggle 发过去的话,渲染层得先读当前状态才知道该不该翻,而它读到
   *    的那份和主进程此刻的判断之间隔着四次异步 —— 中间任何一次手动开合都会让结果乱掉。
   *
   * ⚠️ 预设**只管四块面板的显隐**,不碰右侧面板里显示什么(不写 rightMode)。理由写在
   *    shared/layouts.ts 的头注上。
   */
  onLayoutPreset: (callback: (action: LayoutAction) => void) => () => void
  /**
   * ⌘⌥⇧R / ⌥M w z — **右侧面板铺满整块主区**(再按一次还原)。
   *
   * 与 onTogglePanel('right') 是一对但不是一回事:那条管"面板在不在",这条管"它多大"。
   * 载荷是空的 —— 它是个开关,当前值住渲染层(App 的 previewMax,localStorage 持久化)。
   *
   * ⚠️ **没有 focusFirst**(主进程那边),而且是刻意的:按下这一记时焦点常常正在原生
   *    预览视图里(你正在看一张 archify 的 html 图),而这条命令只翻一个 state、
   *    不调任何 DOM 的 focus() —— 抢回来的唯一效果是你得再点一下页面才能继续滚。
   *    这是本仓第二条不要 focusFirst 的通道,理由和 save-file 那条**不同**:
   *    那条是"能触发就说明焦点已经对了",这条是"根本不需要焦点"。
   */
  onMaximizePreview: (callback: () => void) => () => void
  /**
   * ⌘⇧F — 右侧那份文档(md / html / pdf / svg / csv)铺满整个窗口 / 退出。纯信号,开关式;
   * 落到哪一份由渲染层的 editor/doc-fullscreen.tsx 判(看得见、能铺满的那一份)。
   * **没有 focusFirst**,理由同上一条:焦点常在 html 预览的 iframe 里,抢回来就得再点一下
   * 才能接着滚。
   */
  onDocFullscreen: (callback: () => void) => () => void
  /** Cmd+, — open the settings dialog. */
  onOpenSettings: (callback: () => void) => () => void
  /**
   * ⌃H b、⌥M h b — 把**全部键位**摆出来(emacs 的 `C-h b`):打开设置 → 输入 → 快捷键那一节。
   *
   * 与 onOpenSettings 分成两条通道,理由写在主进程 KEYBIND_CHANNELS 那行上:落点不同的
   * 两种行为,通道上就该分得清。它是 2026-08-16 which-key 撤掉参考区的**配套** ——
   * 那块面板不再兼着一张全表,全表得有一条按得出来的路。
   */
  onDescribeBindings: (callback: () => void) => () => void
  /**
   * ⌃H m、⌥M h m — 「**这块面板**能按什么」(emacs 的 `C-h m`):弹出自省面板。
   *
   * 与 onDescribeBindings 是两件事:那条摊开**整张**地图(设置里那张全表),这条只答
   * **你此刻站着的这一块** —— 答案来自渲染层的注册栈(use-keymap 的 liveKeymap),
   * 主进程根本不知道,所以它只能是一条纯信号。
   *
   * 它和裸键 `?` 通向同一块面板。两条路都要有:`?` 顺手但进不了能打字的地方
   * (text 层一条裸键都没登记),这条哪儿都按得动。
   */
  onDescribeMode: (callback: () => void) => () => void
  /**
   * ⌘/ ⌘⇧/ 的「预览再提交」(仿 Cmd+Tab,2026-08-20)——**按住 ⌘ 连按 / 或 ⇧/ 预览
   * 下一个/上一个项目,松开 ⌘ 才真正切**。
   *
   * 与旧的 onToggleWorkspace / onCycleProjectBack(按一下立刻切)相比,这条通道只报
   * `step`(方向)/ `commit`(松手,该切了)/ `cancel`(Esc 或失焦,放弃),候选项目的
   * 计算与最终的 `switchProject` 调用全部留在渲染层(renderer/project-switch.ts)——
   * 主进程压根不掌握已打开项目的顺序(那是渲染层的 localStorage 状态)。
   *
   * ⚠️ 这条**不 preventDefault**(main/index.ts 的 routeShortcut 里那段注释):`⌘` 自己的
   * keyUp 必须送到,commit 才等得到。渲染层要在捕获阶段自己吞掉这记 keydown,别让它漏进
   * Monaco(⌘/ 是「切换行注释」)。
   */
  onProjectSwitch: (callback: (signal: ProjectSwitchSignal) => void) => () => void
  /** Cmd/Ctrl+. — cycle the butler drawer (关 → 紧凑 → 全部 → 关). */
  onToggleButler: (callback: () => void) => () => void
  /**
   * leader `p d` —— 关掉当前项目(标签条上那颗 ×)。默认**没有直接键**。
   *
   * 载荷是空的:关哪个项目由渲染层自己决定(当前项目),而"有对话在跑要先确认一次"
   * 那道二段确认也住在渲染层 —— 同一个 `closeId`,鼠标点 × 和按这一记走的是同一条状态机。
   */
  onCloseProject: (callback: () => void) => () => void
  /** leader `p l` —— 回到刚才待过的那个项目(来路,不是标签条顺序)。 */
  onLastProject: (callback: () => void) => () => void
  /** leader `p R` —— 给当前项目改个名(底栏问一句)。 */
  onRenameProject: (callback: () => void) => () => void
  /**
   * leader `p n` —— 新建一个空项目。同标签条「+」菜单里的「新建项目」,调的是同一个函数
   * (useProjects.ts 的 createProject):多节点先弹卡问跑哪台,单节点直接建。
   */
  onNewProject: (callback: () => void) => () => void
  /** leader `p o` —— 打开一个已有的项目目录。同上,调的是 openProjectFolder。 */
  onOpenProjectFolder: (callback: () => void) => () => void
  /**
   * 此刻按住的修饰键指向哪条**编号标签条**('chat' / 'right' / 'project','' = 都没按)。
   *
   * 为什么要经主进程绕一圈,而不是渲染层自己听 keydown/keyup:切标签会把焦点挪走(⌥N 可能
   * 把焦点送进原生预览视图),那记 keyup 就再也不到渲染层 —— 编号会赖在屏幕上不走。
   * 主进程的 before-input-event 挂在**每一个** view 上,谁拿着焦点它都看得见按下和松开。
   */
  onModsFamily: (callback: (family: string) => void) => () => void
  /**
   * 前缀键(⌥M)的等待态。`null` = 退出等待态 —— **一条通道管开与关**,靠载荷区分,与
   * onTogglePanel 同一个范式:一种状态一条 channel 迟早失控。
   *
   * 载荷里的 `next` 是**主进程算出来的**那张「接下来能按什么」,不是渲染层自己查的。
   * 理由:路由归主进程管,渲染层猜一遍就会出现「面板列了一个键、按下去主进程不认」——
   * **面板撒谎比面板不存在更糟**(familyForMods 做成两边共用的也是这个理由)。
   *
   * 反过来,标签编号 / 只在某处生效 / 固定行为 这三类**不经前缀**,渲染层从当前生效键位
   * 自己推得出来 —— 同一份数据源、不存在分岔,不必让主进程把二十行小字符串搬过来。
   *
   * 载荷里也**没有**中文名和类别:渲染层拿 action id 去查编译期常量(shared/keybinds.ts 的
   * KEYBIND_LABELS、shared/store.ts 的 KEYBIND_KINDS),跨进程搬一遍只会多一处能对不上的地方。
   */
  onLeader: (callback: (signal: LeaderSignal | null) => void) => () => void
  /**
   * 鼠标点了别处 —— 让主进程退出等待态。
   *
   * 键盘那几条退出路径(Esc、再按一次前缀键、不认识的键、失焦、超时)全在主进程里;这一条是
   * **渲染层唯一看得见而主进程看不见的**,因为 before-input-event 只管键盘。
   *
   * `textOnly` = 改字的命令在这儿做不成,只退它自己那几个连按态(TEXT_TRANSIENTS)。人此刻可能停在
   * 「接着按 z」「接着按 e」里 —— 命令是它们放出来的,连它们一起退了,下一个 z 就打进正文。
   */
  cancelLeader: (textOnly?: boolean) => void
  /** 前缀后面按了一串没绑的键。给的是整串签名,从唤醒键起、空格分开(`ctrl+x ctrl+k`)。 */
  onLeaderUndefined: (callback: (sequence: string) => void) => () => void
  /**
   * 某块界面自己接管了前缀根(magit 的 ⌃X),而它的键位表里没有这一串 —— 交回主进程,在同一棵
   * 前缀树上接着走。给整串签名,同上;只有根那一记也行(= 进等待态)。
   *
   * `ask` = 那边的「这记键是什么」问到了这一串:只答(走 onDescribeKey),不执行。
   */
  walkLeader: (sequence: string, ask?: boolean) => void
  /** Pause/resume main's shortcut routing while the settings recorder captures keys. */
  setCapture: (on: boolean) => void
  /**
   * 此刻**活着的 keymap 层**,从外到内(最内层在最后)—— 焦点落进哪块面板,就把那一层报上来。
   *
   * 主进程靠它回答一个它自己答不上来的问题:**这一记键此刻是哪条命令**。
   * 在此之前 `context` 类命令(输入框里的 Enter、编辑器里的 ⌘S)被硬挡在前缀树之外,
   * 挡它的理由就是"主进程分不清焦点在哪块 DOM 里"(见 shared/leader.ts 的 isLeaderEligible)。
   *
   * 三条纪律,少一条都会出问题:
   *  ① **渲染层自己去重**,只在栈真的变了时才发 —— 焦点变化很频繁,不去重这条通道就成了噪音。
   *  ② **丢了不致命**。主进程收不到 / 收到垃圾时退化成 `['global']`,行为等同分层之前。
   *     所以它是**尽力而为**的状态,别把它当强一致的东西用(不要拿它做权限判断之类)。
   *  ③ 原生预览视图拿着焦点时**主进程自己知道**(那记按键根本不经过渲染层),不等这条上报。
   */
  setLayers: (layers: readonly LayerId[]) => void
}
