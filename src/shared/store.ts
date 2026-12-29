// Persisted app state — plain JSON on disk in the user's data dir. The renderer
// hydrates on launch and saves on change through the narrow `store` bridge. Every
// field is plain/cloneable (contextBridge only proxies plain values). Versioned so
// a future shape change can migrate forward. This is metadata only — the chat log
// itself is NOT persisted here; a restored tab reopens empty and resumes its SDK
// session (see AgentRunOptions.resume) on the next turn.

import type { AgentEffort, AgentMode } from './agent'
import { LAYOUTS, type LayoutAction } from './layouts'
import { PANELS, type PanelAction } from './panels'
import type { PermissionRules } from './perm-rules'
import type { HarnessRuntime } from './harness'
import type { SkinId } from './skin-catalog'

/**
 * Bump when the persisted shape changes incompatibly (loadState coerces older/garbage → defaults).
 * 2:tabs[].log 搬去 tab-cold/(scripts/migrate-state-split.mjs)。⚠️ 主进程**不按这个数判**
 * 迁没迁 —— 判据是"盘上还有非空的内联 log"(store.ts 的 stateHasInlineLogs),版本号只是记号。
 */
export const STORE_VERSION = 2

/** The effort choice as the renderer models it (adds an 'ultracode' position). */
export type EffortChoice = AgentEffort | 'ultracode'

/** Color theme preference. 'auto' follows the OS; 'light'/'dark' force one. */
export type ThemeChoice = 'auto' | 'light' | 'dark'

/** html 预览专用,比 `ThemeChoice` 多两档 'skin' / 'native'(见 `PersistedState.previewTheme`)。 */
export type PreviewColorMode = ThemeChoice | 'skin' | 'native'

/** md 预览配色(见 `PersistedState.mdPreviewTheme`)。 */
export type MdPreviewMode = 'skin' | 'light' | 'dark'

/**
 * 风格包(skin)—— 见 设计文档。'selena' 是默认包,取值就是 styles.css 现状的
 * `:root` 本身,不是一份覆盖。
 *
 * `SkinId` 是 `string`:哪些 id 合法由皮肤目录(`shared/skin-catalog.ts`)决定,不由类型决定。
 * 存档里原样保存用户选的值,实际生效的那套由 `resolveSkin` 算(目录里没有就画 selena)。
 */
export { DEFAULT_SKIN_ID, type SkinId } from './skin-catalog'

/**
 * 标签条样式 —— 会话标签条和右侧面板标签条**共用这一个选择**(两条都是 `.tabbar`/`.tab`,
 * 见 chat-views.tsx 的 ChatTabbar 与 App.tsx 右侧面板那条)。
 *
 *  - 'chrome'    活动标签**焊在内容体上**(底部外翻圆角);标签轨比内容深一档、非活动标签
 *                没有底块、相邻两个之间一条竖线。唯一保住「这一片就是这个对话」的隐喻。
 *  - 'safari'    **默认**。轨独立于内容;活动标签是浮起的**全圆角胶囊**、标题居中。最像原生 macOS。
 *  - 'firefox'   轨独立;活动标签是浮起的圆角矩形、标题左对齐。宽度不随活动状态变。
 *  - 'editor'    VS Code / Xcode 风:方角、零间隙、活动标签顶部一条强调线。密度最高。
 *  - 'underline' 只有一条 2px 底线跟着活动标签走。噪音最低,但最不像"能关掉的标签"。
 *
 * 每种风格各自的代价在比稿时写过。
 */
export type TabStyle = 'chrome' | 'safari' | 'firefox' | 'editor' | 'underline'

/** 缺字段(老存档)与非法值都回落到这里。**必须**和 main/store.ts 的 DEFAULT_STATE.tabStyle
 *  以及 App() 里那个 useState 初值是同一个值 —— 三处不一致会让"没存过"和"存了脏值"落到不同档。 */
export const DEFAULT_TAB_STYLE: TabStyle = 'safari'

/**
 * 动效强度(设置 → 外观 → 动效)。落成 `:root[data-motion]`,由 styles.css 那边把
 * `--dur-*` 整体缩放/归零。
 *
 *  - 'full'    **默认**。转场按设计的节奏走。
 *  - 'reduced' 时长砍半 —— 还看得出"从哪来到哪去",但不占时间。
 *  - 'off'     `--dur-*` 全部归零,转场变成瞬时。
 *
 * ⚠️ 三条边界,写在这里省得每次都要重新推:
 *   ① **系统的"减弱动态效果"是另一条更硬的轴**,它一直生效(styles.css 开头那张全局网),
 *      和这个选择是"或"的关系,不是这个选择的一档。所以这里没有 'auto'。
 *   ② **管不到秘书面板** —— 那块用自己的 `--butler-*` 时长(2026-08-14 起是禁区)。设置项的
 *      hint 里如实写了这句话。要扩过去得先改它那 11 处 reduced-motion 局部补丁。
 *   ③ **管不到"正在进行"的循环动画**(转圈、脉冲)。那些是状态指示不是转场,时长归零 =
 *      图标卡住 = 读成"死机了",正好是它们要否认的那件事。理由详见 styles.css 里
 *      `@keyframes selena-spin` 上面那段。
 */
export type MotionChoice = 'full' | 'reduced' | 'off'

/** 缺字段(老存档)与非法值的回落档。同 DEFAULT_TAB_STYLE 那条纪律:三处必须是同一个值。 */
export const DEFAULT_MOTION: MotionChoice = 'full'

/**
 * 秘书面板的「吊挂装饰」—— 面板不是凭空浮着的,它被吊在标题栏那颗秘书按钮下面。
 *
 * `style` 决定吊法(见 styles.css「秘书面板 · 吊挂装饰」块):
 *  - 'k1' 单孔单结:卡片顶边钻一个**真的透空**的孔,绳子穿过去,孔下打一个结
 *  - 'k3' 双孔穿绳:两个孔,绳子岔成两股各穿一个,一孔一结
 *  - 'v3' 青藤铺满:不打孔,藤沿顶边铺满整条标题带,再从两侧垂下(右重左轻)
 *
 * `anim` 决定它落下来的动作:
 *  - 'bounce' 弹落:落过头一点再收回来,绳子跟着被拉长
 *  - 'sway'   摆落:落到位之后像招牌一样左右摆两下,幅度逐次减半
 */
export type HangerStyle = 'k1' | 'k3' | 'v3'
export type HangerAnim = 'bounce' | 'sway'

/**
 * 青藤那版('v3')落下来时藤自己的物理参数 —— 横向主藤拱一下再恢复、两侧垂藤跟着甩。
 * 只有 v3 用得上;k1/k3 的绳子仍然纯 CSS。算法见 renderer/butler-vine-physics.ts,
 * 在 设置 → 秘书 → 吊挂装饰 里有一个小舞台可以现调现看。
 *
 * 存进来是因为**没有一组数对所有人都对**:同一段动画,有人要的是"几乎看不出来但有生气",
 * 有人要的是"藤真的在甩"。幅度全靠这 11 个数定,写死就只能改代码。
 */
export interface VineParams {
  /** 横藤硬度(波速 px/s)—— 定拱起的频率:基频 ≈ c/(4L) */
  c: number
  /** 横藤阻尼 1/s:多久晃完 */
  g: number
  /** 惯性响应:体力 −K·a 的系数,藤有多"沉"。拱起的幅度主要归它管 */
  k: number
  /** 下层次藤跟随主藤的比例(越下层受力越小) */
  lay: number
  /** 垂藤波速 —— 定鞭梢滞后:末端滞后 ≈ 藤长/cv */
  cv: number
  /** 垂藤阻尼 */
  gv: number
  /** 甩动强度:纵向加速度 × 藤自身偏角 的耦合系数 */
  whip: number
  /** 鞭梢:末端相对根部的放大指数 */
  tip: number
  /** 垂藤纵向抻长(末端跟不上根部) */
  kv: number
  /** 叶片颤动幅度 */
  leafAmp: number
  /** 叶片颤动频率 Hz */
  leafHz: number
}

export interface HangerChoice {
  style: HangerStyle
  anim: HangerAnim
  /** 旧的持久化状态里没有,读回来按 DEFAULT_VINE 补齐 */
  vine?: VineParams
}

/** 现场调出来的一组(2026-08-09):比最初量出来的那档更活 —— 藤更软(c 低)、
 *  甩得更开(whip 高),但阻尼也更大(γ 7.4)所以收得快,不会拖泥带水。 */
export const DEFAULT_VINE: VineParams = {
  c: 1900,
  g: 7.4,
  k: 1.1,
  lay: 0.82,
  cv: 830,
  gv: 3.3,
  whip: 3.55,
  tip: 1.6,
  kv: 0.5,
  leafAmp: 0.45,
  leafHz: 5,
}

export const DEFAULT_HANGER: HangerChoice = { style: 'k1', anim: 'bounce', vine: DEFAULT_VINE }

/**
 * 每个参数的可用区间。滑杆的 min/max 和主进程落盘时的夹取**共用这一份** ——
 * 两处各写一遍的话,总有一天 UI 能拖出主进程不收的值,存了个寂寞。
 * 区间是照实测给的:再往外调不是看不出差别就是直接失真(K 到 4 拱起接近 30px,
 * 像被人扯了一把;c 低于 300 藤软成一根面条)。
 */
export const VINE_LIMITS: Record<keyof VineParams, [number, number]> = {
  c: [300, 4000],
  g: [0.5, 14],
  k: [0, 4],
  lay: [0, 1],
  cv: [120, 2000],
  gv: [0.4, 8],
  whip: [0, 6],
  tip: [0.8, 2.6],
  kv: [0, 3],
  leafAmp: [0, 3],
  leafHz: [3, 20],
}

/**
 * 把一份不可信的 vine 收成完整可用的一份:**逐键**校验,坏的那一个退回默认、越界的夹住。
 *
 * 逐键而不是「整块要么全收要么全弃」有两个理由:
 *  ① 以后往 VineParams 里加参数,老存档缺新键 —— 整块沿用的话新参数是 undefined,
 *    物理里一乘就是 NaN,藤直接消失;
 *  ② 手改存档写坏一个数,不该把另外十个也一起丢掉。
 */
export function coerceVine(raw: unknown): VineParams {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out = { ...DEFAULT_VINE }
  for (const key of Object.keys(DEFAULT_VINE) as (keyof VineParams)[]) {
    const v = o[key]
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    const [lo, hi] = VINE_LIMITS[key]
    out[key] = Math.min(hi, Math.max(lo, v))
  }
  return out
}

/** 读回来的存档补齐成完整的一份(style/anim 只认已知值,vine 走 coerceVine)。 */
export function normalizeHanger(v?: Partial<HangerChoice> | null): HangerChoice {
  return {
    style: v?.style ?? DEFAULT_HANGER.style,
    anim: v?.anim ?? DEFAULT_HANGER.anim,
    vine: coerceVine(v?.vine),
  }
}

/**
 * 代码库管理的七条命令。
 *
 * 单独立一张表(而不是直接写在下面那串里)是因为它有**第二个身份**:主进程把这七个动作发到
 * **同一条** IPC 通道上、用 action id 当载荷(见 main 的 KEYBIND_CHANNELS 里的 `arg`),
 * 所以桥那一层需要一个运行时的白名单去 coerce 跨进程来的 unknown。
 *
 * 两张表各写一遍的话,加第八条命令时漏掉白名单 = 它在设置页里列着、在提示面板里画着、
 * 按下去却被桥静默丢掉。所以下面的 CORE_KEYBIND_ACTIONS 直接把它摊进去。
 */
export const GIT_COMMANDS = [
  'git-stage',
  'git-stage-files',
  'git-commit',
  'git-push',
  'git-pull',
  'git-fetch',
  'git-branch'
] as const
export type GitCommand = (typeof GIT_COMMANDS)[number]
export function isGitCommand(v: unknown): v is GitCommand {
  return typeof v === 'string' && (GIT_COMMANDS as readonly string[]).includes(v)
}

/**
 * 「界面上那颗按钮」这一族 —— 模型 / 用心程度 / 工作方式,消息级的两条,以及输入框放大角标。
 *
 * 和 GIT_COMMANDS 分成两张表、两条通道,不是为了整齐,是因为**投递方式根本不同**:
 * git 那七条要穿过懒挂载的组件树(App → 编辑器面板 → 改动面板,中间两个 pending 槽),
 * 这一族的落点就在主界面上、一直挂着,渲染层拿到就能干活。合成一条通道只统一了名字,
 * 分发那一头照样是两套 —— 而那时"为什么这条命令走这条路"就没地方写了。
 *
 * 共同点是它们**都不自己实现动作**:一律去点界面上那颗真实存在的按钮(见渲染层的
 * clickAndFocus)。分开写的话,「点推送」和「⌥M g p」迟早变成两件不完全一样的事。
 */
export const UI_COMMANDS = [
  'pick-model',
  'pick-effort',
  'pick-mode',
  'copy-message',
  'message-actions',
  // 输入框放大/收起(⌘E,2026-12-15)。同一条纪律:去点输入框右上角那颗角标
  // (`.composer__grow`),不另写一份 setComposerBig —— 角标的 onClick 顺手 focus 输入框,
  // 「焦点在对话记录里按 ⌘E 也把光标送进框」就是白捡的。
  'toggle-composer-big'
] as const
export type UiCommand = (typeof UI_COMMANDS)[number]
export function isUiCommand(v: unknown): v is UiCommand {
  return typeof v === 'string' && (UI_COMMANDS as readonly string[]).includes(v)
}

/**
 * 「调大小」这一族 —— 焦点那一栏的宽高(emacs 的 `C-x {` / `C-x }` / `C-x ^`)和代码编辑器的字号。
 *
 * 一条通道 + action id 当载荷,同上面几族:落点都在 App 自己手里(栏宽、终端高、编辑器字号都是
 * 它的 state)。界面缩放不在这儿 —— 那是整扇窗的事,主进程当场就做完了(main/shortcut-router.ts)。
 *
 * 出厂只能从连按态里按到(`⌥M w ]`、`⌥M z x +`,shared/transient.ts),或者 M-x。
 */
export const RESIZE_COMMANDS = [
  'pane-narrower',
  'pane-wider',
  'pane-shorter',
  'pane-taller',
  'font-bigger',
  'font-smaller',
  'font-reset'
] as const
export type ResizeCommand = (typeof RESIZE_COMMANDS)[number]
export function isResizeCommand(v: unknown): v is ResizeCommand {
  return typeof v === 'string' && (RESIZE_COMMANDS as readonly string[]).includes(v)
}

/**
 * **主要从 M-x 叫**的那一族:一年按不了几回、不值得占一串键的动作 —— 换风格包、深浅色、自动换行、
 * 给对话改名、停下回答、静音、打开插件面板。
 *
 * 出厂没有主键(直接键、主路径都没有),要键的人自己去设置页绑;真 Emacs / Spacemacs 里本来就有键的
 * 那几条,那一处写在 key-aliases.ts。名字和中文名都登记着,所以 M-x 搜得到;落点全在 App 手里
 * (renderer/mx-commands.ts),一条通道 + action id 当载荷。
 *
 * ⚠️ 加进来之前先问一句:真的不常按吗?常按的该去前缀树上占一格,放在这儿等于藏起来。
 */
export const MX_COMMANDS = [
  'pick-skin',
  'next-skin',
  'prev-skin',
  'toggle-dark',
  'toggle-word-wrap',
  'rename-chat',
  'stop-answer',
  'mute-attention',
  'open-plugin-panel'
] as const
export type MxCommand = (typeof MX_COMMANDS)[number]
export function isMxCommand(v: unknown): v is MxCommand {
  return typeof v === 'string' && (MX_COMMANDS as readonly string[]).includes(v)
}

/**
 * 「窗口」这一族 —— emacs 的 `C-x o` / `C-x 0` / `C-x 1` / `C-x 3`,Spacemacs 的 `SPC w TAB`(回上一块)
 * 和 `SPC w` 加方向键,对象是界面上的几块面板。
 *
 * 一条通道 + action id 当载荷,同上;也和调大小那一族一样多带一个「按键那一刻在哪一层」——
 * 换块、收起、最大化说的都是**焦点所在的那一块**,而从网页预览、助理那边按过来的,焦点已经被
 * 抢回主窗口,渲染层那时再问就问错了。做法全在 renderer/pane-cycle.ts(该动哪一块)和 App.tsx。
 */
export const WINDOW_COMMANDS = [
  'other-panel',
  'close-panel',
  'toggle-maximize',
  'open-right-panel',
  'last-panel',
  'panel-left',
  'panel-down',
  'panel-up',
  'panel-right'
] as const
export type WindowCommand = (typeof WINDOW_COMMANDS)[number]
export function isWindowCommand(v: unknown): v is WindowCommand {
  return typeof v === 'string' && (WINDOW_COMMANDS as readonly string[]).includes(v)
}

/**
 * 「对着当前这份文件」的那两条:另存为、看它的提交历史。
 *
 * 落点都在代码编辑器那块里(要穿过懒挂载的组件树),所以不和窗口那一族合成一条通道。
 */
export const FILE_COMMANDS = ['write-file', 'file-history'] as const
export type FileCommand = (typeof FILE_COMMANDS)[number]
export function isFileCommand(v: unknown): v is FileCommand {
  return typeof v === 'string' && (FILE_COMMANDS as readonly string[]).includes(v)
}

/**
 * 落点就在 App 自己手里、又不成别的一族的那些:上一个标签、撤回面板变动,当前文件的路径 / 改名 /
 * 删除 / 复制一份 / 用系统程序打开 / 在访达里显示,跳到某一行、上次改动处,重跑和停命令,诊断,计时,
 * 最近按过的键,逐个问的替换,书签。
 *
 * 一条通道 + action id 当载荷,同上;也带着按键那一刻所在的那层(复制路径要知道人在不在文件树上)。
 */
export const APP_COMMANDS = [
  'last-tab',
  'layout-undo',
  'copy-path',
  'copy-path-relative',
  'copy-path-line',
  'copy-path-relative-line',
  'copy-path-name',
  'rename-file',
  'delete-file',
  'send-to-chat',
  'describe-at-point',
  'complete-at-point',
  'goto-line',
  'goto-last-change',
  'open-externally',
  'view-lossage',
  'rerun-command',
  'stop-command',
  'next-error',
  'previous-error',
  'list-errors',
  'clock-out',
  'clock-goto',
  'query-replace',
  'bookmark-set',
  'bookmark-jump',
  'bookmark-list',
  'copy-path-line-column',
  'copy-path-dir',
  'copy-file',
  'reveal-in-finder',
  'clock-in',
  'clock-cancel',
  // ⌥M x 里认链接、跑文件、查词、改字符串的那几条。
  'link-open',
  'link-copy',
  'link-open-at-point',
  'link-copy-at-point',
  'link-open-many',
  'link-open-all',
  'quickrun',
  'look-up-word',
  'string-edit'
] as const
export type AppCommand = (typeof APP_COMMANDS)[number]
export function isAppCommand(v: unknown): v is AppCommand {
  return typeof v === 'string' && (APP_COMMANDS as readonly string[]).includes(v)
}

/**
 * 待办里**打着字也按得动**的那几条:打开这一条里的链接、写备注、改截止。
 *
 * 清单上那批单键(`t`、`s`、`z`……)在 emacs/bare-keys.ts 里,光标一进标题框、备注就全让给打字了;
 * 这几条走 ⌃C 前缀,作用在光标停着的那条上,不在清单上就是正摊开详情的那条。
 * 只在待办里算数,由渲染层就地做(renderer/task-commands.ts)。
 */
export const TASK_COMMANDS = ['task-open-link', 'task-add-note', 'task-deadline'] as const
export type TaskCommand = (typeof TASK_COMMANDS)[number]
export function isTaskCommand(v: unknown): v is TaskCommand {
  return typeof v === 'string' && (TASK_COMMANDS as readonly string[]).includes(v)
}

/**
 * **只挪眼前看到的地方**这一族 —— 对话里按提问走、焦点不动滚另一侧。
 *
 * 和 UI_COMMANDS 分开,是因为那一族的共同点(一律去点界面上真实存在的那颗按钮)在这儿不成立:
 * 提问条上那两颗 ▲▼ 不一定挂着,滚另一侧压根没有按钮。它们由渲染层就地做。
 */
export const VIEW_COMMANDS = ['prev-prompt', 'next-prompt', 'scroll-other', 'scroll-other-down'] as const
export type ViewCommand = (typeof VIEW_COMMANDS)[number]
export function isViewCommand(v: unknown): v is ViewCommand {
  return typeof v === 'string' && (VIEW_COMMANDS as readonly string[]).includes(v)
}

/**
 * **helm 的入口**这一族(2026-08-17 三期)—— 开一块贴底面板,里面装几个「源」。
 *
 * 一张表 + 一条通道,同 GIT_COMMANDS 的范式。它们够格自成一族的理由和上面两族一样是
 * **投递方式相同**:三条都落在 App 顶层那一个 `<Helm />` 上(命令式的 `openHelm`,
 * 没有懒挂载、没有 pending 槽),渲染层拿到 id 就能开。
 *
 * ⚠️ M-x(`run-command`)**不在这张表里**,尽管它 2026-08-17 之后画的也是一块 helm。
 * 它有自己那条 `shortcut:command-palette` 通道和自己的历史;合过来只省一行代码,
 * 却要把一条已经跑绿了的路重接一遍。**这张表是"新入口",不是"所有 helm"**。
 *
 * 每加一条 helm 入口要动的地方:这张表、KEYBIND_KINDS、defaultKeybindings、
 * keybinds.ts 两处中文名、leader.ts 的路径、commands.ts 的 READS_MINIBUFFER_ACTIONS、
 * main/index.ts 的 KEYBIND_CHANNELS、渲染层 App 那个 switch。八处 —— 少一处的表现是
 * 「设置页里看得见、按下去没反应」,所以 store.test.ts 那条穷尽断言必须一起改。
 *
 * ⚠️ **这张表按「怎么投递」分族,不按名字。** `jump-list`(2026-09-08)没有 `helm-` 前缀
 * ——它是跳转那一族的第三条(`jump-back` / `jump-forward` 的兄弟,前缀路径也在 `j` 组里),
 * 但它开出来的东西是一块正经 helm,走的就是上面那条通道。按名字分族的话它得自己再拉一条
 * channel + preload + router,四个文件换一个前缀,不值。
 */
export const HELM_COMMANDS = [
  'helm-mini',
  'helm-resume',
  'helm-swoop',
  'helm-ag',
  // 同一块面板,查询串先替你填好(⌥M *)。
  'helm-ag-at-point',
  'jump-list',
  'switch-project',
  // 「本对话文件」(2026-10-31,⌥M f r):这条会话里她新建 / 改过 / 读过的文件,三档。
  // 同 jump-list 的理由没有 `helm-` 前缀 —— 这张表按投递方式分族。
  'session-files',
  // 「找文件」(2026-12-25,⌃X ⌃F):从目录开始一级一级走,emacs 的 find-file。
  // 按文件名在整个项目里找的那条是 `quick-open`(⌥M p f)。
  'find-file',
  // 手上这个仓库的东西一次摆齐(⌃X ⌃L):改动的文件、分支、开着的、全部文件、放一边的改动。
  'helm-ls-git',
  // 这个项目最近打开过的文件(⌥M p r)。和 session-files 是两件事:那份是这条对话里碰过的。
  'recent-files',
  // helm-ag 换个范围:只搜右侧开着的那几个(⌥M s b)/ 手上这个文件所在的目录(⌥M s d)。
  'search-open-files',
  'search-dir'
] as const
export type HelmCommand = (typeof HELM_COMMANDS)[number]
export function isHelmCommand(v: unknown): v is HelmCommand {
  return typeof v === 'string' && (HELM_COMMANDS as readonly string[]).includes(v)
}

/**
 * **跑这个项目的哪一档命令** —— `shortcut:run-kind` 的载荷(leader `p T` / `p c` / `p u`)。
 *
 * 值就是 `shared/run-commands.ts` 的 `RunKind` 里的三个,但这张表**不 import 那个类型**:
 * store.ts 是被 preload 和主进程都吃进去的那一层,而 run-commands.ts 拖着 run-discover
 * 和 run-labels。三个字面串在这儿抄一遍的代价,由 run-commands.test.ts 那条
 * 「RUN_KIND_COMMANDS ⊂ RunKind」断言兜着。
 *
 * ⚠️ 只有这三档有快捷键,**不是全部六档**。`deploy` / `change` 是不可逆的那两档 ——
 * 它们在工具条上有二段确认,给一记盲按的键位就是把那道确认的意义抵消掉;`other` 是
 * 兜底档,一个项目里往往十几条,预筛之后跟没筛一样。
 */
export const RUN_KIND_COMMANDS = ['test', 'build', 'dev'] as const
export type RunKindCommand = (typeof RUN_KIND_COMMANDS)[number]
export function isRunKindCommand(v: unknown): v is RunKindCommand {
  return typeof v === 'string' && (RUN_KIND_COMMANDS as readonly string[]).includes(v)
}

/**
 * ⌘F 搜的是**哪一块容器** —— `shortcut:find-in-page` 的载荷。
 *
 * 这几个值不是"几块界面",是**几种搜法**,底下的机制完全不同:
 *  · `chat` —— 对话记录。渲染层自己在 DOM 上找(复用 isearch 的平串 ⇄ PointAddr 那套)。
 *  · `doc` —— 右面板里那份**渲染层自己画的**文档(md 文件预览 / 方案)。找法和 `chat`
 *    **逐字是同一套**(find-doc.ts 直接调 runChatFind),差别只在搜哪个容器 —— 它单独
 *    占一档而不是并进 `chat`,理由同下面 `tasks` 那条:并进去的表现正是用户 2026-09-14
 *    报的那条 bug,「在预览页按 ⌘F,查找框弹在会话面板上」。
 *  · `preview` —— 那块原生 `WebContentsView`。**只能**走 Chromium 自己的
 *    `webContents.findInPage`:那份文档不在渲染进程里,渲染层连它的 DOM 都碰不到。
 *    ⚠️ 和上面那条 `doc` 的区别是**进程**,不是"哪块面板" —— 两者长在右面板同一个槽里。
 *  · `tasks` —— 待办面板(2026-09-04)。**这一档根本不开那条查找栏**:待办 head 上已经
 *    有一个「搜标题」框,⌘F 是把光标送进那个框(App.tsx 里 `focusFindInput`)。
 *    它在这里占一档而不是被并进 `chat`,是因为"该往哪儿送焦点"必须分得出来 ——
 *    并进去的表现是"在待办里按 ⌘F,弹出一条搜对话的栏"。
 *
 * ⚠️ 值由**主进程**给(fireAction 里按 `fromPreview` 与层栈现算),不是渲染层猜的。
 *    理由在 shared/commands.ts 的 CONTEXT_LAYERS['find-in-page'] 上:渲染层没有任何一处
 *    读得出"焦点在不在那块原生视图里"。
 */
export const FIND_SCOPES = ['chat', 'doc', 'preview', 'tasks'] as const
export type FindScope = (typeof FIND_SCOPES)[number]
export function isFindScope(v: unknown): v is FindScope {
  return typeof v === 'string' && (FIND_SCOPES as readonly string[]).includes(v)
}

/**
 * 「这一记 ⌘F 该搜哪一块」—— 主进程 fireAction 现算载荷时用的那条判据。
 *
 * 抽成一个**纯函数放在 shared 里**,而不是写在 main/index.ts 的 fireAction 里:那个文件
 * 一加载就要建窗口,单测 import 不进去(所以 close-guard.test.ts 只能拿正则去读它的源码)。
 * 判据本身是"层栈 → 搜哪块"的映射,和进程无关。
 *
 * 几条的**优先级是有讲究的**:
 *  ① `fromPreview` 排最前 —— 这一层是主进程自己判定的(那记键根本没经过渲染层),
 *     比渲染层报上来的层栈可靠。而且预览视图拿着焦点时,渲染层上报的层栈是**过期的**
 *     (它停在焦点离开渲染层之前那一格),照着它判必错。
 *  ② `tasks` 次之。
 *  ③ `doc` 再次之(2026-09-14 补)。`tasks` 和 `doc` 之间的先后其实无所谓 —— 两块区域
 *     互斥,层栈里不可能同时有;写死一个顺序只是别让"谁赢"取决于 includes 的调用次序。
 *  ④ 其余一律 `chat` —— 包括 `composer`(在输入框里按 ⌘F 要搜的是上面那份时间线,
 *     输入框本身不是一块可搜的容器)。
 *
 * ⚠️ 不写成 `layers.at(-1)` 那种"取最内层"的形状:minibuffer / helm 是**叠**上去的
 *    (层栈 `[global, tasks, helm]`),取最内层会得到一个压根没登记这条命令的层。
 *
 * ⚠️ **默认那条 `chat` 是会骗人的**,这是 2026-09-14 那条 bug 的全部成因:一块新面板只要
 *    没有自己的 `data-focus-region` → 层栈塌成 `['global']` → 这里安静地答 `chat`,于是
 *    「在这块面板里按 ⌘F」表现为「查找框弹在会话面板上」,一行报错都没有。给新面板接
 *    ⌘F 时,DOM 锚点(layer-report.ts 的 REGION_TO_LAYER)和这里的判据**必须一起加**。
 *
 * ── 覆盖到这儿为止(2026-09-15 用户拍板)────────────────────────────────────
 * **秘书抽屉不接 ⌘F,这是决定,不是遗漏。** 那块确实也有 MarkdownView(butler-hub.tsx 的
 * `case 'assistant'`),接法也是现成的(四步:锚点 + 这里加一档 + 给消息打 data-row + 开栏),
 * 但用户的判断是那儿基本不会用到搜索 —— 而每多一档 scope 就多一条"⌘F 此刻到底搜哪儿"的
 * 分支,那是这条链上最容易出错的地方(上面那条 ⚠️ 就是它出的事)。
 * ⚠️ 顺带一提:秘书抽屉**至今没有 `data-focus-region` 锚点**(REGION_TO_LAYER 里 `butler`
 *    那条表里有、DOM 里没有)。那是另一件事(层栈/键位),别因为这条决定就认为它不用修。
 */
export function findScopeFor(fromPreview: boolean, layers: readonly string[]): FindScope {
  if (fromPreview) return 'preview'
  if (layers.includes('tasks')) return 'tasks'
  if (layers.includes('doc')) return 'doc'
  return 'chat'
}

/**
 * **相邻标签切换**(2026-08-16)—— 往右一格 / 往左一格,走到头绕回去。
 *
 * 在此之前对话标签只有 `select-tab`(⌘1–9 定位第 N 个):那是随机访问,而日常最频繁的
 * 动作是"往旁边走一格";第 10 个之后的标签更是键盘完全到不了(tab-numbers 那条规矩)。
 *
 * 单开一张表而不是手写进 CORE_KEYBIND_ACTIONS,理由和 GIT_COMMANDS 上那段逐字相同:
 * 它们共用一条通道(`shortcut:step-tab`)、用 action id 当载荷,所以桥那一层需要一个
 * **运行时白名单**去 coerce 跨进程来的 unknown —— 两张表各写一遍,加第三条时就会漏掉
 * 白名单,表现是它在设置页里列着、按下去被桥静默丢掉。
 */
export const TAB_STEPS = ['next-tab', 'prev-tab'] as const
export type TabStep = (typeof TAB_STEPS)[number]
export function isTabStep(v: unknown): v is TabStep {
  return typeof v === 'string' && (TAB_STEPS as readonly string[]).includes(v)
}

/**
 * **右侧标签的五条** —— 关 / 重新打开 / 新建 / 往右 / 往左。和 `select-right-tab`(`family` 类,
 * 走自己那条通道)合起来,右侧这一族和对话标签那一族逐条对称。
 *
 * 焦点在右侧时 ⌘W / ⇧⌘T / ⌘1–9 说的就是这一族(换过去的那一步在 shared/focus-tabs.ts);它们自己的
 * 键(⌃⇧W、⌥M v …)和 M-x 是点了名的,在哪儿按都是右侧。
 *
 * 单开一张表的理由逐字同 TAB_STEPS:五条共用一条通道(`shortcut:right-tab-command`)、
 * 用 action id 当载荷,桥那一层需要一个运行时白名单去 coerce 跨进程来的 unknown。
 */
export const RIGHT_TAB_COMMANDS = [
  'close-right-tab',
  'reopen-right-tab',
  'new-right-tab',
  'next-right-tab',
  'prev-right-tab'
] as const
export type RightTabCommand = (typeof RIGHT_TAB_COMMANDS)[number]
export function isRightTabCommand(v: unknown): v is RightTabCommand {
  return typeof v === 'string' && (RIGHT_TAB_COMMANDS as readonly string[]).includes(v)
}

/**
 * **emacs 的基础键位:光标(point)与标记(mark)那一族。**
 *
 * 单独一张表而不是散在 CORE_KEYBIND_ACTIONS 里,是因为它们有**三件事完全一致**、
 * 而那三件事各自都在别处派生:
 *   ① 全是 `context` 类(见 KEYBIND_KINDS 的展开)
 *   ② 全走 `renderer-local` 投递(见 shared/commands.ts 的 RENDERER_LOCAL_ACTIONS)
 *   ③ 全在同样那几层里活着(见 shared/commands.ts 的 CONTEXT_LAYERS)
 * 三处各抄一遍名单 = 三处各漏一条的机会。这张表是它们唯一的真相。
 *
 * ⚠️ 顺序 = M-x 面板里这一族的行序(那块面板是空间记忆),按 emacs 手册里介绍它们的
 * 顺序排:字符 → 行 → 行首尾 → 词 → 句 → 括号 → 缓冲区两头 → 段 → 标记 → 选一段 / 全选 → 重新居中。
 */
export const EMACS_POINT_ACTIONS = [
  'forward-char',
  'backward-char',
  'next-line',
  'previous-line',
  'beginning-of-line',
  'end-of-line',
  'forward-word',
  'backward-word',
  // `M-e` / `M-a`。中文按「。！？；…」断,英文按 .?! 后面跟空白断;段落的头尾也算句子的头尾。
  'forward-sentence',
  'backward-sentence',
  // `C-M-f` / `C-M-b` 一段一段走(一对括号、一对引号或一个词),`C-M-n` / `C-M-p` 只在同一层的括号之间走,
  // `C-M-u` 往外一层,`C-M-d` 往里一层。认什么括号见 renderer/emacs/sexp.ts。
  'forward-sexp',
  'backward-sexp',
  'forward-list',
  'backward-list',
  'backward-up-list',
  'down-list',
  'beginning-of-buffer',
  'end-of-buffer',
  'forward-paragraph',
  'backward-paragraph',
  'set-mark',
  // `C-@`(⌃⇧2)—— **`set-mark` 的第二个键**,不是一条新命令(2026-11-20 用户要求)。
  //
  // 为什么要第二个键:macOS 上 ⌃⎵ 是系统「切换输入法」的出厂快捷键,中文用户手上这一记
  // 多半被系统先吃掉了,`set-mark` 等于按不出来。emacs 里 `C-@` 和 `C-SPC` 本来就绑着
  // 同一条 `set-mark-command`(终端里 C-SPC 发的字节就是 C-@ 那个 NUL),这是标准而不是发明。
  //
  // ⚠️ 为什么做成一条**别名动作**而不是让 `set-mark` 绑两个键:键位表是「一个动作一个签名」,
  //    主进程路由、设置页录制、冲突检测、describe-key 全建在这条契约上,改成多签名是整套重写。
  //    别名动作只多一行设置项,而且两记键可以**各自**改绑/解绑。
  // ⚠️ 摆在这一族里是为了**层、kind、renderer-local 投递、非 mac 留空**全部自动跟 `set-mark`
  //    一样(四处都从这张表派生)——「所有有正文的地方都能按」就是这么来的。
  //    执行时由 EMACS_POINT_ALIASES 解成 `set-mark`,下游的 switch 从来见不到它。
  'set-mark-alt',
  // `C-x C-x` —— **跳到区域的另一头**(mark 和 point 对调,选中那段原样留着)。
  //
  // ⚠️ 它是 `set-mark` 的另一半,而不是一条独立的便利键:⌃⎵ 之后一路往下选,发现起点选多了
  //    ——没有这一条就只能取消重来。emacs 里它和 C-SPC 是成对介绍的。
  // ⚠️ **它没有直接键**(defaultKeybindings 里是空串),入口只有前缀路径 `C-x C-x` ——
  //    这一族里唯一一条这样的。emacs 用户对这条命令的肌肉记忆本来就是那一串两记和弦,
  //    给它再编一个单记直接键(试过 `⌃⇧⎵`)等于凭空多一个谁都不会按的键位。
  //    ⚠️ 它按得到,靠的是 resolveLeaderKey(shared/leader.ts)不把「根之后再按一次根」一律判成取消。
  'exchange-point-and-mark',
  // `M-h`:选中光标所在那一段,连按一段一段往下扩。对话里的「段」是一个气泡。
  'mark-paragraph',
  // `C-M-SPC`:从光标选到下一段括号 / 引号 / 词的末尾,连按往后再要一段。
  'mark-sexp',
  // `C-x h`:全选。对话里选的是当前这一条消息,不是整段对话 —— 那一层没有「全部」可拿,
  // 屏幕外的消息不在页面上。
  'mark-whole-buffer',
  'recenter',
  // `M-r`:光标去这一屏的正中 / 最上 / 最下一行(连按轮着来),画面不动 —— 和 `C-l` 正好反过来。
  'move-to-window-line-top-bottom',
  // `C-u` —— **前缀参数**。`⌃U 5 ⌃N` = 下移五行;不带数字时是 4,再按一次是 16。
  //
  // ⚠️ 它是这一族里唯一一条**不干活**的命令:按下去只是进入一个等待态,真正发生什么
  //    取决于下一记。所以它也是唯一一条**必须把状态画出来**的(回显区那句 `C-u 5-`)——
  //    等待态会吃掉裸数字键,不画出来的表现就是"键盘突然不好使了"。
  // ⚠️ 归在这张表里(而不是另开一张)是因为它的**层**和这一族完全一样:有正文可走的
  //    四块地方。终端里 ⌃U 是 readline 的「删到行首」,不能抢。
  'universal-argument'
] as const
export type EmacsPointAction = (typeof EMACS_POINT_ACTIONS)[number]
export function isEmacsPointAction(v: unknown): v is EmacsPointAction {
  return typeof v === 'string' && (EMACS_POINT_ACTIONS as readonly string[]).includes(v)
}

/**
 * 光标族里的**别名动作 → 真正执行的那条**。别名只是「同一条命令的另一个键」(见 `set-mark-alt`)。
 *
 * ⚠️ 解析发生在**认出按键的那一刻**(renderer/emacs-keys.ts 的 emacsCommandFor / 宏重放),
 *    所以 point.ts / editor/emacs-keys.ts / 录进宏的 id 看到的都是 `set-mark` 本人 ——
 *    「⌃@ 设的 mark 用 ⌃⎵ 取消」这种交叉用法因此天然成立,不用每个 switch 各认一遍。
 */
export const EMACS_POINT_ALIASES: Readonly<Partial<Record<EmacsPointAction, EmacsPointAction>>> = {
  'set-mark-alt': 'set-mark'
}

/** 别名解成它指向的那条;不是别名就原样返回。 */
export function canonicalPointAction<T extends string>(a: T): T | EmacsPointAction {
  return (EMACS_POINT_ALIASES as Record<string, EmacsPointAction | undefined>)[a] ?? a
}

/**
 * **杀死环那一族**(emacs 的剪切 / 复制 / 粘贴)。规则见 renderer/emacs/kill-ring.ts。
 *
 * 和上面那张 point 表分开,是因为它们**层不一样**:
 *   · point 那族在**四层**里活着,对话记录(只读)也算 —— 移动光标不需要能改字。
 *   · 这一族里除了「复制区域」以外全都**要改内容**,所以只在能改字的三层里活
 *     (编辑器 / 输入框 / 草稿纸)。在只读的对话记录里给出一个「剪切」是撒谎。
 * 合成一张表就得给每条单独标层,那正好把"整族一个样"这个性质弄丢了。
 */
export const EMACS_KILL_ACTIONS = [
  /** `C-k` 剪到行尾。连按会**追加到同一条**(kill-ring.ts 的 append)。 */
  'kill-line',
  /** `M-k` 剪到句尾。连按同样接在一起。 */
  'kill-sentence',
  /** `C-M-k` 剪到下一段括号 / 引号 / 词的末尾。连按同样接在一起。 */
  'kill-sexp',
  /** `M-z` 问一个字,从光标剪到那个字(含)。没找到就不动。 */
  'zap-to-char',
  /** `C-w` 剪掉选中那段(⌃⎵ 设标记之后的那段);没选中就往回剪一个词,和 ⌥⌫ 一样。 */
  'kill-region',
  /** `M-w` 复制选中那段;没选中就复制到行尾。**唯一一条在只读正文里也有意义的** —— 见 KILL_READONLY_OK。 */
  'kill-ring-save',
  /** `C-y` 粘。粘之前会先把系统剪贴板接进环(见 kill-ring.ts 那条硬不变式)。 */
  'yank',
  /** `M-y` 紧接着 yank / yank-pop 时往回翻一条;别的时候打开粘贴列表,挑一条粘进来。 */
  'yank-pop',
  /** `M-d` 剪掉后面一个词。 */
  'kill-word',
  /**
   * `M-DEL` 剪掉**前面**一个词。
   *
   * ⚠️ 它 2026-08-17 之前是**做不出来的**,原因不在语义而在签名系统:`PLAIN_KEY` 那张
   *    token 表只收字母数字标点和 F1-F12,`backspace` 拼不出一个合法签名 ⇒ 默认键位存不进
   *    存档、设置页也录不进去。同一天把 backspace / delete 收进了那张表(见下面 PLAIN_KEY
   *    上的那段),这一条才有了当事人。
   * ⚠️ **macOS 原生的 ⌥⌫ 也删一个词,但它不进杀死环** —— 删完 ⌃Y 取不回来。所以这里必须
   *    自己做并吞掉那一记,不能像 ⌃A/⌃E 那样让给系统(TEXTAREA_HANDLED 上那条纪律的反例)。
   */
  'backward-kill-word',
  /** `C-M-w` 自己什么都不剪:下一次剪切接到上一条后面(往回剪的接前面),粘出来是一整段。 */
  'append-next-kill',
  /** 剪到这一行头一个字(光标在它前面就往后剪)。Spacemacs 的 `SPC x l k`。 */
  'kill-back-to-indentation'
] as const
export type EmacsKillAction = (typeof EMACS_KILL_ACTIONS)[number]
export function isEmacsKillAction(v: unknown): v is EmacsKillAction {
  return typeof v === 'string' && (EMACS_KILL_ACTIONS as readonly string[]).includes(v)
}

/**
 * 这一族里**在只读正文(对话记录)里也该活着**的那些。
 *
 * 「复制区域」:读一段对话、⌃⎵ 选中、⌥W 拿走 —— 那正是用户 2026-08-14
 * 说的「能通过命令来选择文字」的收尾动作。「下一次接上」跟着它:隔着几段分别选、攒成一条拿走。
 * 其余的都会改内容,而对话记录改不了。
 *
 * ⚠️ 别图省事把整族都放进 chat 层:那样「⌃K 剪到行尾」会在对话里列出来、按下去
 * 什么都不发生 —— 本仓反复写的那句「面板撒谎比面板不存在更糟」。
 */
export const KILL_READONLY_OK: readonly EmacsKillAction[] = ['kill-ring-save', 'append-next-kill']

/**
 * **就地改字那一族**(emacs 的 `C-d` / `C-t` / `M-t` / `M-u` / `M-l` / `M-c`,和按行、按空白来的那些)。
 *
 * 又是一张独立的表 —— 这次的理由要说清楚,因为它看上去和上面两族都沾边:
 *   · **不能摊进 EMACS_KILL_ACTIONS**:那族的每一条都进杀死环(⌃Y 取得回来),而这些
 *     一个都不进。摊进去意味着 `runKillCommand` 的 append 链、`yank-pop` 的"上一条是不是
 *     yank"全都要给它们编一个不存在的答案 —— 那是撒谎,不是复用。
 *   · **不能摊进 EMACS_POINT_ACTIONS**:那族有一条硬性质 ——「移动光标不需要能改字」,
 *     所以它在**只读**的对话记录层里也活着。这些改内容,进去就把那条性质弄丢了,
 *     而丢掉的表现是对话记录里列出一条按下去什么都不发生的「首字母大写」。
 *
 * ⚠️ 顺序 = M-x 面板里的行序,按作用范围排:一个字符 → 对调 → 大小写 → 空白 → 行 → 段 → 补全 → 括号。
 *
 * ⓘ 只对多行有意义的那几条(并到上一行、对调两行……)在单行框里也登记着:少登记的话,那儿按下去
 *   只剩字形闸把字符吞掉,什么都不说;登记了,它会说一句「只有一行」。
 */
export const EMACS_EDIT_ACTIONS = [
  /**
   * `C-d` 删掉后一个字符。**有选中时删选中那段**(emacs 的 delete-selection-mode)。
   *
   * ⚠️ 终端里 `C-d` 是 EOF(按下去退出 shell / Python REPL),抢不得。挡它的不是这里的
   *    名单,是**层**:这一族展开到 `text-line`,而终端一个抽象层都不认(layers.ts 那条纪律)。
   */
  'delete-char',
  /** `C-t` 把光标前后两个字符对调(打字打颠倒了那一刻的手指记忆)。 */
  'transpose-chars',
  /** `M-t` 把光标前后两个**词**对调。 */
  'transpose-words',
  /** `M-u` 从光标到词尾改成大写,并把光标留在词尾。 */
  'upcase-word',
  /** `M-l` 同上,改成小写。 */
  'downcase-word',
  /** `M-c` 同上,首字母大写、其余小写。 */
  'capitalize-word',
  /** `C-x C-u` 选中那段变大写。 */
  'upcase-region',
  /** 变小写。真 Emacs 的 `C-x C-l`;那一格在这儿是列 git 文件,所以只有 `SPC x u`。 */
  'downcase-region',
  /** `M-\` 删掉光标两侧的空白。 */
  'delete-horizontal-space',
  /** `M-SPC` 光标两侧的空白并成一个空格。 */
  'just-one-space',
  /** `M-^` 这一行并到上一行。中文之间不加空格,英文之间留一个。 */
  'delete-indentation',
  /** `C-x C-o` 连着几个空行并成一个。 */
  'delete-blank-lines',
  /** `C-x C-t` 这一行和上一行对调。 */
  'transpose-lines',
  /** `M-q` 段里的硬换行并掉。不按列重新折行:这儿的正文都是软换行的。 */
  'unfill-paragraph',
  /** `M-/` 光标前面写了半个词,照前文里有过的把它补全。连着按换下一个(renderer/dabbrev.ts)。 */
  'dabbrev-expand',
  /** `M-%`:用户自己 Emacs 里的 goto-match-paren —— 停在括号上就跳到另一半,不在就打一个 %。 */
  'goto-match-paren',
  /** `C-M-t` 光标前后两段(一对括号、一对引号或一个词)对调;认什么算一段和 `C-M-f` 同一份规则。 */
  'transpose-sexps',
  /** 光标所在那一句和后一句对调。Emacs 里没有键,这儿照 Spacemacs 走 ⌥M x t s。 */
  'transpose-sentences',
  /** 光标所在那一段和后一段对调。⌥M x t p。 */
  'transpose-paragraphs',
  /** `C-o` 在光标处断开一行,光标留在原处。 */
  'open-line',
  /** `C-q` 下一个键照字面插进去;打数字是按八进制编码插(renderer/quoted-insert.ts)。 */
  'quoted-insert'
] as const
export type EmacsEditAction = (typeof EMACS_EDIT_ACTIONS)[number]
export function isEmacsEditAction(v: unknown): v is EmacsEditAction {
  return typeof v === 'string' && (EMACS_EDIT_ACTIONS as readonly string[]).includes(v)
}

/**
 * **只有代码编辑器认得的那几条**:多光标、函数、扩选、折叠 —— 输入框和草稿纸是一块 textarea,
 * 没有第二个光标,也没有语法。整族只在 `editor` 层,由 editor/emacs-keys.ts 就地做。
 *
 * 出厂没有键的那几条只从 M-x 叫,判据同 {@link MX_COMMANDS}。
 */
export const CODE_ACTIONS = [
  /** 下一处 / 上一处同样的字上也放一个光标(用户 Emacs 里 multiple-cursors 的 `C->` `C-<`)。 */
  'mark-next-like-this',
  'mark-previous-like-this',
  /** 全部同样的字。multiple-cursors 里是 `C-c C-<`。 */
  'mark-all-like-this',
  /** 选中的每一行各一个光标(`C-S-c C-S-c`,这儿一记就够)。 */
  'edit-lines',
  /** `C-M-a` / `C-M-e` / `C-M-h`。范围问语言服务要,没有就按缩进猜。 */
  'beginning-of-defun',
  'end-of-defun',
  'mark-defun',
  'expand-region',
  'contract-region',
  'fold-toggle',
  'fold-all',
  'unfold-all'
] as const
export type CodeAction = (typeof CODE_ACTIONS)[number]
export function isCodeAction(v: unknown): v is CodeAction {
  return typeof v === 'string' && (CODE_ACTIONS as readonly string[]).includes(v)
}

/**
 * **按行整理的那几条**:排序、反转、去重、复制一行、去行尾空白、排版 JSON、数字数。选中了就只动选中的那几行,
 * 没选中是整份。能写多行字的地方都认(算法在 renderer/emacs/line-ops.ts),都只从 M-x 叫。
 */
export const LINE_ACTIONS = [
  'sort-lines',
  'reverse-region',
  'delete-duplicate-lines',
  'duplicate-line',
  'delete-trailing-whitespace',
  'json-pretty-print',
  'count-words'
] as const
export type LineAction = (typeof LINE_ACTIONS)[number]
export function isLineAction(v: unknown): v is LineAction {
  return typeof v === 'string' && (LINE_ACTIONS as readonly string[]).includes(v)
}

/**
 * **Spacemacs `SPC x`(text)里改字的那一批**:挪缩进、对齐、打乱、换命名写法、挪行、拆并一对括号里的几项。
 * 和 {@link LINE_ACTIONS} 一样能写多行字的地方都认;算法在 renderer/emacs/text-ops.ts 那几个文件里,
 * 输入框和代码编辑器用的是同一份。
 *
 * 末尾三条自己什么都不做,只是进连按态(shared/transient.ts);`indent-rigidly` 带了 ⌃U n 就直接挪,不带也是进那个态。
 */
export const TEXT_ACTIONS = [
  'indent-rigidly',
  'indent-rigidly-left',
  'indent-rigidly-right',
  'indent-rigidly-left-to-tab-stop',
  'indent-rigidly-right-to-tab-stop',
  'align',
  'align-current',
  'align-repeat',
  'align-repeat-math-oper',
  'align-repeat-percent',
  'align-repeat-ampersand',
  'align-repeat-left-paren',
  'align-repeat-right-paren',
  'align-repeat-comma',
  'align-repeat-decimal',
  'align-repeat-colon',
  'align-repeat-semicolon',
  'align-repeat-equal',
  'align-repeat-left-square-brace',
  'align-repeat-backslash',
  'align-repeat-right-square-brace',
  'align-repeat-left-curly-brace',
  'align-repeat-bar',
  'align-repeat-right-curly-brace',
  'sort-lines-reverse',
  'sort-lines-by-column',
  'sort-lines-by-column-reverse',
  'randomize-lines',
  'randomize-words',
  'string-inflection-kebab-case',
  'string-inflection-lower-camelcase',
  'string-inflection-camelcase',
  'string-inflection-underscore',
  'string-inflection-upcase',
  'string-inflection-all-cycle',
  'drag-stuff-down',
  'drag-stuff-up',
  'drag-stuff-left',
  'drag-stuff-right',
  'multi-line',
  'drag-stuff-transient',
  'inflection-transient',
  'multi-line-transient'
] as const
export type TextAction = (typeof TEXT_ACTIONS)[number]
export function isTextAction(v: unknown): v is TextAction {
  return typeof v === 'string' && (TEXT_ACTIONS as readonly string[]).includes(v)
}

/**
 * 待办里打字的地方(备注、标题、录入框)也做得了的那几条:换命名写法、打乱词、左右挪。
 *
 * 别的在备注那种富文本里做不了:对齐、挪缩进靠的是一串空格,markdown 里存不下;挪行、排序、打乱行、拆并括号
 * 都要增减换行,而那儿的一行可能是列表的一条、一个标题,接断了格式就跟着变。
 */
export const RICH_TEXT_ACTIONS: ReadonlySet<TextAction> = new Set<TextAction>([
  ...TEXT_ACTIONS.filter((id) => id.startsWith('string-inflection-')),
  'inflection-transient',
  'drag-stuff-transient',
  'drag-stuff-left',
  'drag-stuff-right',
  'randomize-words'
])

/**
 * **撤销/重做那两条**(emacs 的 `C-/` `C-_`)。
 *
 * 又是一张独立的表,理由这次很直接:它们的判据和 EMACS_EDIT_ACTIONS 一样是「这一行的字
 * 能改」,层集(见 shared/commands.ts 的 layersOf)也确实**直接复用 EDIT_LAYERS** ——
 * 但不能摊进那张表本身,因为它们不产出 `EditPatch`(text-edit.ts 的 `editPatch` 是一个
 * `(v, from, to, cmd) => 变换` 的纯函数,撤销/重做要的是"翻这个字段自己那份历史",
 * 摊进去会逼 `editPatch` 的穷尽 switch 给它们编一个不存在的"变换")。
 *
 * **范围是「这个输入框里发生的每一次改动」**:改字命令(⌃K ⌃W ⌥U……)和打字、删字、粘贴、
 * 组字进同一条历史,⌃/ 按先后一步步往回走(怎么合成一步写在 renderer 的 undo-ring.ts 头上)。
 * 只记命令不记打字的话,「⌃K 之后打一段字再 ⌃/」会把后打的字一起抹掉。
 *
 * ⚠️ ⌘Z / ⌘⇧Z 是**同一条**:它们是这两条命令的附加键(shared/key-aliases.ts)。不能放给浏览器
 * 自己那份历史 —— 它**看不见改字命令**(text-edit.ts 的 `replaceIn` 写值要绕过 React 的受控
 * 输入框,那个写法不进 Chromium 的撤销历史),发送之后还能把发出去的话重做回来。
 *
 * ⚠️ `editor` 层(Monaco)**不用**渲染层这份环:Monaco 自己的撤销历史一直是对的
 * (它的编辑走 `executeEdits`/模型事务,不经过那个绕开 React 的原生 setter),这两条
 * 命令在 Monaco 里直接转发给它自己的 `undo`/`redo`(editor/emacs-keys.ts 里那两行),
 * 不然会出现"同一个字段有两份互相不知道对方存在的撤销历史"这种更糟的局面。
 *
 * ⚠️ `tasks` 层也**不用**这份环:那儿没有字可撤,⌃/ 撤的是最近一次待办改动,历史在
 * renderer 的 task-undo.ts。只有 `undo` 进这一层,`redo` 没有(见 commands.ts 的 UNDO_LAYERS)。
 */
export const EMACS_UNDO_ACTIONS = ['undo', 'redo'] as const
export type EmacsUndoAction = (typeof EMACS_UNDO_ACTIONS)[number]
export function isEmacsUndoAction(v: unknown): v is EmacsUndoAction {
  return typeof v === 'string' && (EMACS_UNDO_ACTIONS as readonly string[]).includes(v)
}

/**
 * 光标族里**在单行输入框里也说得通**的那几条(底栏 minibuffer、helm 的查询框)。
 *
 * 判据是「这条命令在一个只有一行、只有几十个字的框里,按下去有没有可观察的结果」:
 *   · 收进来的 —— 前后一个字符、行首行尾、前后一个词、选这一段、全选 —— 在单行里全都成立
 *     (前后一句也成立,但它不进对话记录,层集另给,见 commands.ts 的 SENTENCE_LAYERS)。
 *   · **上下行 / 缓冲区两头 / 前后一段**这几对没收:单行里没有第二行,`end-of-buffer` 和
 *     `end-of-line` 是同一件事,登记它们等于给同一个位置发两张票。
 *   · **`set-mark` 没收**:helm 自己把 ⌃⎵ 用在「标记这条候选」上了(helm.tsx 的候选态分支),
 *     而那是 helm 的核心操作。让继承来的设标记和它抢,输的一定是用户。
 *   · **`exchange-point-and-mark` 跟着 set-mark 一起没收**:单行里没有设 mark 的键,它几乎总是空的。
 *   · **`universal-argument` 没收**:⌃U 之后是个吃掉裸数字的等待态,而在底栏里打数字
 *     (跳第几行、选第几个)是常事 —— 那个等待态会把它们吃掉,表现是"底栏里打不出数字"。
 *   · `recenter` 没收:一个一行高的框滚不动。
 *
 * ⚠️ 它们和 helm 自己那五记(⌃N/⌃P 走候选、⌃O 换源、⌃⎵ 标记、⌃J 预览)**零交集** ——
 *    这不是巧合,上面每一条排除都是为了它。再加之前先把那张单子核一遍。helm 的 ⌥A(全标记)
 *    盖住「句首」是具名的遮蔽,同 ⌥U:在它的面板里面板自己的键先赢。
 *
 * 形状照 KILL_READONLY_OK 的先例:一张子集名单,由 shared/commands.ts 的 layersOf 分派。
 */
export const POINT_LINE_OK: readonly EmacsPointAction[] = [
  'forward-char',
  'backward-char',
  'beginning-of-line',
  'end-of-line',
  'forward-word',
  'backward-word',
  'mark-paragraph',
  'mark-whole-buffer'
]

/**
 * 直接敲数字参数的那两条:emacs 的 `digit-argument`(mac 上 `⌃5`)和 `negative-argument`(`⌃-`)。
 * 和 `⌃U` 攒的是同一份参数(renderer/prefix-arg.ts),只是省掉开头那一记。
 *
 * 单独一张表,是因为它们的层比 `⌃U` 宽:底栏和搜索面板里也按得动。`⌃U` 进不去那两处(它之后
 * 裸数字全归参数,在底栏里就打不出数字了),带着 ⌃ 的数字一记就说清了自己是参数。
 *
 * `digit-argument` 是编号那一类(绑的是「修饰键 + num」),但认的是 **0–9**,别的几族是 1–9
 * —— 见 ./digit-arg.ts。
 */
export const ARG_ACTIONS = ['digit-argument', 'negative-argument'] as const
export type ArgAction = (typeof ARG_ACTIONS)[number]
export function isArgAction(v: unknown): v is ArgAction {
  return typeof v === 'string' && (ARG_ACTIONS as readonly string[]).includes(v)
}

/**
 * 光标族里**在「一串能逐行走的东西」上也说得通**的那几条 —— `M-<` / `M->`(缓冲区两头),
 * 和 `⌃U`(后面那一步走几行)。
 *
 * 两头那两条的判据是**「这块地方有没有两头」**,不是「有没有字可走」。这个区别是这张名单存在的全部理由:
 * magit / 待办 / 历史会话 / 文件树那几块是 `list` 不是 `text`(见 shared/layers.ts 的家谱),
 * 它们没有"前一个字"可言 —— 但它们**有第一行和最后一行**,而 emacs 里 `M-<` 在 magit
 * buffer、dired、ibuffer 里跳的正是那儿。两头这件事对"行列表"和"一篇正文"是同一件事。
 *
 * ⌃U 不是移动,它是「接下来那一记做几遍」,而 n / p / ⌃N / ⌃V 在列表里都数得出几行。
 *
 * ⚠️ **只收这三条,其余的一条都不能跟过来**,尤其是 `next-line` / `previous-line`:
 *    那两条在列表面板里**早就有自己那套**(renderer/list-nav.ts 的 ⌃N/⌃P),两套叠在一起
 *    是「一下走两格」。commands.ts 的 POINT_LAYERS 上那段注释记的就是这件事,它仍然成立 ——
 *    这张名单是把「两头」从那条理由里摘出来,不是推翻它。
 * ⚠️ 同理 `forward-char` / `beginning-of-line` / `forward-word` / `set-mark` / `recenter`
 *    也都不收:行列表上没有"字"、没有"词",也没有可滚到中间的正文。
 *
 * ⚠️ 它和 `POINT_LINE_OK` **必须互斥**(commands.ts 的 layersOf 按先后分派,这两条排在前面)。
 *    今天确实不交叠 —— 缓冲区两头正是 POINT_LINE_OK 明确没收的那一对(理由见上面那条:
 *    单行里 `end-of-buffer` 和 `end-of-line` 是同一个位置)。commands.test.ts 有一条钉着。
 *
 * 形状照 POINT_LINE_OK / KILL_READONLY_OK 的先例:一张子集名单,由 layersOf 分派。
 */
export const POINT_EDGE_OK: readonly EmacsPointAction[] = [
  'beginning-of-buffer',
  'end-of-buffer',
  'universal-argument'
]

/**
 * **增量搜索那四条**(emacs 的 `C-s` / `C-r` / `C-M-s` / `C-M-r`)。
 *
 * 又是一张独立的表,理由和上面几族一样:三件事整族一致(全是 `context`、全走
 * `renderer-local`、活在同样的几层里)。
 *
 * ⚠️ 它们和上面那两族**不能合表**:
 * isearch 不是"按一下动一下"的命令,它按下去是**进入一个带自己 keymap 的临时态** ——
 * 后续的每一记按键(包括裸字母)都归那个态,直到 Enter / ⌃G / 失焦。所以它的执行器
 * 和 point 那族根本不是同一种东西(runEmacsInText 返回"动没动",它返回"进没进")。
 * 摊进 EMACS_POINT_ACTIONS 的代价是 `timesFor`(renderer/emacs-keys.ts)那套重复 N 次的语义会顺手套到它头上,
 * 而 `⌃U 5 ⌃S` 在 emacs 里是「往下找第 5 个」,不是「进五次搜索态」。
 *
 * ⚠️ **一律不含 terminal** —— 终端里 `⌃S` 是 XOFF(冻住输出)、`⌃R` 是 readline 的
 * 反向历史搜索。这两记是整套 emacs 键位里最不能抢的两个。
 */
export const ISEARCH_ACTIONS = [
  'isearch-forward',
  'isearch-backward',
  'isearch-forward-regexp',
  'isearch-backward-regexp'
] as const
export type IsearchAction = (typeof ISEARCH_ACTIONS)[number]
export function isIsearchAction(v: unknown): v is IsearchAction {
  return typeof v === 'string' && (ISEARCH_ACTIONS as readonly string[]).includes(v)
}

/**
 * **minibuffer 的历史环那三条**(emacs 的 `M-p` / `M-n` / `M-r`)。
 *
 * 单独一张表的理由和上面两族一样:它们三件事完全一致(全是 `context`、全走
 * `renderer-local`、全只在 `minibuffer` 那一层活着),而那三件事各自在别处派生。
 *
 * ⚠️ **它们是「minibuffer 该不该是一层」这个问题的全部答案。** 除掉它们,minibuffer
 * 完全可以是个 `data-layer-transparent` 的浮层。
 *
 * ⚠️ 这个答案 2026-08-15 换过一次论证,结论没变:
 *   · 以前它们默认绑 **⌘P / ⌘N**,而 ⌘P 在外面是「快速打开」—— 分层是**分辨**同一记键
 *     在两个地方的两种意思,那时这张表的入表标准是「它在 minibuffer 外面是不是已经有别的
 *     意思了」。
 *   · 现在默认是 **⌥P / ⌥N**(= `M-p` / `M-n`)。输入框里同样这两记是 `composer-history-prev`
 *     / `-next`,翻的是另一摞东西(这段对话里发过的话),由分层分辨。标准换成了
 *     **「它翻的是不是这条底栏自己的历史环」**:出了底栏,这一对命令就没有东西可翻。
 * 别往这张表里加别的东西 —— 一条新命令进来之前先拿新标准问一遍。
 */
export const MINIBUFFER_ACTIONS = ['minibuffer-history-prev', 'minibuffer-history-next', 'minibuffer-history-search'] as const
export type MinibufferAction = (typeof MINIBUFFER_ACTIONS)[number]
export function isMinibufferAction(v: unknown): v is MinibufferAction {
  return typeof v === 'string' && (MINIBUFFER_ACTIONS as readonly string[]).includes(v)
}

/**
 * Rebindable app shortcuts. Each maps to one recorded key signature (below).
 * Three kinds:
 *  - global  — routed by main's before-input-event (works whichever view has focus)
 *  - family  — numbered tab switching: the binding stores the MODIFIER set with the
 *              literal token `num` as key (e.g. 'meta+num' = ⌘1-9); recording takes
 *              修饰键+any digit and generalizes the digit
 *  - context — matched in the renderer inside one surface only (composer / editor),
 *              so conventions like bare Enter or Shift+Tab are safe to bind
 * Esc (关闭弹层/取消) stays fixed — it's the platform-wide cancel convention and the
 * recorder itself relies on it to abort a capture.
 *
 * An action's DEFAULT may be the empty string = 未绑定: the action still exists and is still
 * listed in 设置→快捷键 so it can be bound, it just ships without a key. Empty never routes
 * (a keystroke's signature always has a key). As an OVERRIDE it means 用户把这个键清空了 ——
 * 与「没改过」(不在表里 = 用默认键)是两回事;老版本读到它会当成坏值丢掉,退回默认键。
 *
 * **窗口面板的显隐动作不在下面这张表里** —— 它们由 ./panels.ts 的 PANELS 派生进来(见
 * KEYBIND_ACTIONS 的拼接)。加一块面板只改那张表,这里不用动。
 */
const CORE_KEYBIND_ACTIONS = [
  // 前缀键(leader):按一下进入「等待后续键」态,再按一记裸键执行 —— emacs 的 C-x 那一套。
  // 它**刻意不进** main 的 KEYBIND_CHANNELS:它不发给渲染层,而是被 routeShortcut 拦在
  // 最前面、交给前缀状态机(见 shared/leader.ts)。那张表是 Partial,不填不报错。
  'leader',
  'close-tab',
  // **重开刚关掉的那条对话**(2026-08-16)。默认 ⌘⇧T —— 浏览器惯例,和 ⌘W 正好一对。
  //
  // 它补的**不只是一个键位,是一个能力**:在这之前 `closeTab` 是不可撤销的(会话被掐、
  // 草稿当场删掉),而 ⌘W 是零确认的一记。栈住在渲染层(App 的 closedTabsRef),
  // 这里只登记"有这么一条命令"。
  'reopen-tab',
  'new-tab',
  // **相邻标签切换**(2026-08-16)。名单在上面的 TAB_STEPS ——
  // 那张表同时喂这里和桥的运行时白名单,各抄一遍就是漏一处的机会(同 GIT_COMMANDS)。
  //
  // 默认 ⌘⇧] / ⌘⇧[ —— Safari / Chrome / Terminal / iTerm 在 macOS 上统一的那一对。
  // 刻意不用 ⌃Tab:那是 Windows 血统的写法,而且 ⌃ 这一整档在本仓归 emacs。
  ...TAB_STEPS,
  // 进**标签连按态**:之后 `n` / `p` 前后切、`d` 关、`u` 找回、数字直达,不用每次重按前缀
  // (shared/transient.ts)。自己什么都不做。
  'tab-transient',
  // **回到刚才那个标签**(Spacemacs 的 `SPC TAB`)。按的是来路不是标签条顺序,所以连着按就是在
  // 两个之间来回 —— 和 `last-project` 之于项目是同一件事。
  'last-tab',
  // 「把焦点送到某个区域」这一族。它们是**纯键盘操作的地基**:前缀键给的是「触发一个命令」,
  // 而在 Git 改动列表里选中哪一行、在文件树里走到哪个文件,靠的是焦点先落进那块区域。
  //
  // 默认**不给直接键**(defaultKeybindings 里是空串)—— 一个动作占一组修饰键的成本很高,
  // 而这一族天生适合走前缀键(⌥M j …)。想给某一条配直接键,设置里录一个就是了。
  'focus-input',
  'focus-chat',
  'focus-git',
  'focus-editor',
  'focus-doc',
  'focus-tasks',
  'focus-terminal',
  'focus-history',
  // 去正在等你答复的那张卡(提问卡 / 权限卡 / 等你拍板的方案),在别的对话里就切过去。
  'focus-pending',
  // 打开通知中心,焦点进列表。
  'open-notifications',
  // **记待办**(2026-12-18,org-capture 那一记):在哪儿都能叫出待办的录入框,记完 / Esc 收回。
  // 默认不占直接键,走前缀键 `⌥M a a`(见 shared/leader.ts 的 `o` 组)。
  'capture-task',
  // 停表 / 跳到正在计时的那条 / 开始计时 / 取消这次计时(org-clock-out / -goto / -in / -cancel)。
  'clock-out',
  'clock-goto',
  'clock-in',
  'clock-cancel',
  ...TASK_COMMANDS,
  // 代码库管理的七条命令(前缀键的 g 组)。它们和上面那一族的关系是「跳过去」与「在那儿干活」:
  // `j g` 把焦点送进改动列表,这七条才是在那儿干活的。
  //
  // 默认同样**不给直接键** —— 七个动作各占一组修饰键是不可能的,而它们天生适合走前缀键。
  // 全都是 global:焦点可能正在原生预览视图、终端、或者代码编辑器里,而「推送」不该挑地方。
  ...GIT_COMMANDS,
  // 模型 / 用心程度 / 工作方式,以及消息级那两条。同样默认不占直接键,只走前缀键的 m / c 组。
  ...UI_COMMANDS,
  // 对话里上 / 下一条提问(只在对话记录里),焦点不动滚另一侧(哪儿都能按)。
  ...VIEW_COMMANDS,
  'quick-open',
  // **M-x** —— 按名字找一条命令并执行它(见 renderer/helm-sources.ts 的 commandSource)。
  //
  // 它和 quick-open 是**同一个形状、两种内容**:那个找文件,这个找**能力**。
  // emacs 里 M-x 之所以是地基,是因为绝大多数命令根本没有键位 —— 键位是命令的可选属性,
  // 而这条入口让"没配键位的能力"仍然找得到、按得出来。
  //
  // mac 上默认就是 **⌥X**(= emacs 的 `M-x` 本人);2026-08-15 之前它绑在 ⌘X 上,
  // 那记键在 macOS 上是「剪切」,抢得很难受 —— ⌥ 接过 Meta 之后这条不再是妥协。
  // 非 mac 默认仍留空,走前缀键的 ⌥M ⎵(Spacemacs 的 `SPC SPC`)。
  //
  // ⚠️ 2026-08-17 起它**画的是一块 helm**(一个 `commandSource` 的 helm),不再是自己那块
  //    面板。行为上多出 ⌃Z(这条命令还能怎么用:执行 / 复制命令名;2026-11-11 前是 ⇥)与 ⌃⎵(标记),少掉的
  //    是那块面板自己的那份焦点抢夺与 markHits —— 那正是 helm 这一层要消掉的重复。
  'run-command',
  // **helm 的五条入口**(2026-08-17 三期三条 + 四期一条,2026-09-08 再加一条)。它们和上面两条是同一族:都是
  // "开一块贴底面板找东西",区别只在**里面装几个源**。
  //
  //   · `helm-mini` —— 五个源一个框(打开的对话 / 最近关掉的 / 历史对话 / 文件 / 命令)。
  //     ⌥M b b / ⌃X B:buffer,Spacemacs 的 `SPC b b` / emacs 的 `C-x b`。
  //   · `helm-resume` —— 把上一块原样开回来,查询串一起(emacs 的 helm-resume)。
  //     它**只在内存**:重启之后恢复一份指向已改文件的结果集是撒谎,见 renderer/helm.tsx。
  //   · `helm-swoop` —— 在这条对话里找。swoop 另有两个入口(对话区裸键 `/`、⌃S),
  //     这条是**第三个,而且是唯一不挑焦点的那个**:裸键要求焦点在对话记录里,⌃S 搜的是
  //     手边那块(输入框里也搜对话,但编辑器搜文件、草稿纸搜那张纸)。前缀键 ⌥M s s(`SPC s s`),
  //     ⌥M c s 也是它。
  //   · `helm-ag` —— 在这个项目里搜内容(四期)。它是这一族里**唯一源集合随查询串变**的
  //     那个:一个命中文件一个源(走 HelmSession.sourcesFor),于是 ⌃O 就是"跳到下一个
  //     文件"。编辑器里那个「搜索」tab 不动 —— 它是常驻视图,这条是浮层,两边共用同一个
  //     后端(`fs.search`)。
  //
  //   · `jump-list` —— **走过的位置**(2026-09-08),emacs 的 `helm-mark-ring`。跳转环
  //     (⌥, / ⌥.)摊平成一张能挑的单子,配 follow:高亮走到哪就把那个位置摆出来、
  //     **不抢焦点**,回车才真的跳。它解决的不是"少按几下",而是一格格按时**每一步都
  //     真的落地**(openFile 一趟 IPC + 渲染一整份 markdown + 抢焦点)—— 要从环底跳到第
  //     六条,中间那五个位置会被真的跳一遍。
  //     ⚠️ 名字没有 `helm-` 前缀,理由在 HELM_COMMANDS 上面那段:那张表按投递方式分族。
  //
  // 五条**都不给直接键**:新入口先靠前缀树活着,用顺手了再考虑抢一记 ⌘。
  ...HELM_COMMANDS,
  // **⌘F —— 在这一屏里找**(2026-09-04 用户要的)。浏览器那条查找栏:一个输入框、
  // `3/17`、↑↓ 走命中、Esc 收起。
  //
  // ⚠️ **它推翻了 2026-08-15 那条「⌘F 先空着,查找只留 ⌃S」**(原话在 defaultKeybindings
  //    里 forward-word 上面那段,已改写)。为什么当初空着现在要填:那时能搜的只有对话
  //    记录,而 ⌃S / swoop 两条入口都在;⌘F 唯一多出来的东西是"和别的软件一样"。
  //    现在多出来的是**预览容器** —— 那块 `WebContentsView` 里的网页,⌃S 和 swoop 一个
  //    字都搜不到(它们都在渲染层的 DOM 上找,而那块视图的内容根本不在这份文档里)。
  //
  // 它和 isearch / swoop **不是三份重复**,三条答的是三个问题:
  //   · ⌃R(isearch)—— 无输入框的临时态,⌃G 回得到出发的地方。
  //   · ⌃S(swoop)—— 把命中**列出来**挑一条(几千行的对话里"哪一处才是我要的")。
  //   · ⌘F(这条)—— 就地高亮 + 数出总数,而且**是唯一能搜预览容器的**。
  //
  // ⚠️ 它是 `context` 类,活在 chat / composer / preview 三层(commands.ts 的
  //    CONTEXT_LAYERS)。**刻意不含 editor / terminal**:编辑器里 ⌘F 是 Monaco 自己那个
  //    查找框(键在 monaco.ts);终端里 ⌘F 得让给 pty。归 global 的话,这两处会被主进程吞掉那一记,而且搜的还是
  //    **对话记录** —— 那是"按了有反应但反应错了",比没反应更难查。
  'find-in-page',
  // **C-h k** —— 「我刚按的这记键是什么」。按下之后再按任意一记,它告诉你那记此刻解析到
  // 哪条命令、属于哪一层、以及**此刻按不按得动**。
  //
  // 它和提示面板(which-key)是**方向相反**的两件事:面板给的是一张地图(接下来能按什么),
  // 这条是指着地图上一个点问路(我按的这个是什么)。本仓在这之前只有前者 —— 想知道一记键
  // 干什么,只能去设置页那张长表里翻。
  'describe-key',
  // **C-h c** —— 同一问,答案只占底栏一行,不弹面板。
  'describe-key-briefly',
  // **C-h b**(describe-bindings)—— 「把此刻能按的键**全部**列出来」。
  //
  // 2026-08-16 新增,起因是 which-key 顶层改成了「只画接着按」(见 keybinds.ts 的
  // buildLeaderView):那块面板原来兼着一张参考表(直接键 17 条 + 标签编号 + 只在某处生效
  // + 固定不变),摊在顶层把真正要读的 11 行挤成了一栏。撤掉参考区的**前提**是那张全表
  // 仍然按得出来 —— 否则就是把信息藏了,不是把面板理干净了。
  //
  // 它不自己画表,而是把设置→输入→快捷键那一节直接摆到你面前(那儿本来就是全表的家)。
  // 没有直接键:这是"偶尔要查"的东西,占一记全局键不值当,⌥M h b 两下就到。
  'describe-bindings',
  // **C-h m**(describe-mode)—— 「**这块面板**能按什么」。
  //
  // 它和上面两条凑成 emacs 的帮助三件套,而三条问的是三件不同的事:
  //   · `h k` 指着一个点问路(我按的这记是什么)
  //   · `h b` 摊开整张地图(全部键位)
  //   · `h m` 问「**我现在站的这块地方**有什么」—— 前两条都答不了这个
  //
  // 答案来自渲染层的注册栈(use-keymap.ts 的 liveKeymap),所以它只报**真的有实现**的行。
  // 它和裸键 `?` 是同一块面板的两条路:`?` 顺手但进不了能打字的地方(text 层一条裸键都
  // 没登记),这条哪儿都按得动 —— 两条都要有,理由写在 bare-keys.ts 的 `?` 那一条上。
  'describe-mode',
  // 光标处那个符号的类型和文档 —— 代码编辑器的悬停卡,用键盘叫出来。⌃G 收掉。
  'describe-at-point',
  // **C-h l** —— 最近按过的键各跑了什么。「刚才手滑按到了什么」只有它答得上来。
  'view-lossage',
  // **C-M-i** —— 光标处的补全单子,不等它自己弹。
  'complete-at-point',
  // **草稿纸**(emacs 的 `*scratch*`)—— 一张随手可以写、**零承诺**的纸:不问文件名、
  // 不问存哪、不落盘。⌥M b s 开关。
  'toggle-scratch',
  // 草稿层里的**局部**命令(只在那张纸拿着焦点时活着,见 shared/commands.ts 的 'scratch' 层)。
  // 它是分层 keymap 的第三个验收点:同一记 ⌘S,在编辑器里是「保存文件」,在草稿纸里是
  // 「存成 junk 文件」(emacs 的 open-junk-file)。
  //
  // ⚠️ 「把草稿摊成右侧标签」**这一批没做**,所以这里也没有它。做它要先把 `RightTab` 的
  // `doc` 那一种泛化 —— 它今天写死读 `Tab.plan`(chat-types.ts),而那条路和方案模式的
  // planOnScreen / planWaiting 纠缠在一起,是独立的一块。
  // 登记一条按下去什么都不发生的命令,正是本仓一直在防的那种撒谎。
  'scratch-save-junk',
  // 选中一段文字、呼出「JSON / 计算 / 编码 / 文本」工具菜单,选一项原地替换选区。
  // 同样是**局部**命令,和 `scratch-save-junk` 一个模子:主进程解析得出来但没有投递通道,
  // 原样放行到渲染层,由 scratch.tsx 就地匹配、就地执行(见那边 onKeyDown 里的注释)。
  // 算法在 renderer/scratch-tools.ts,是一张纯函数表,不掺 DOM。
  'scratch-tools',
  // 「铺满 / 左半屏 / 右半屏」三态循环,同样是**局部**命令:主进程解析得出来但没有投递
  // 通道,原样放行到 scratch.tsx 就地匹配(大小记在 renderer/scratch-layout.ts)。默认铺满,
  // 按这一记依次切到左半屏、右半屏、再回到铺满。
  'scratch-fullscreen',
  // **C-x C-e** —— 算出选中的式子或光标那一行,带 ⌃U 写在后面(renderer/scratch-eval.ts)。没有直接键。
  'scratch-eval',
  // 终端的拷贝模式(vterm 的 `C-c C-t`):键盘暂时不归 shell,用来在那段输出里走动、选、复制。
  // 同样没有投递通道,做事的是 renderer/term-copy-mode.ts。没有直接键 —— 终端里的键都是 shell 的,
  // 进去只靠前缀路径 `⌥M c t` 和 M-x。
  'terminal-copy-mode',
  // **键盘宏**(emacs 的 F3 / F4)。录一串命令,重放 N 遍。
  //
  // 录的是**命令序列不是按键**(键位可改绑,录按键的话改一次绑定所有宏就废了),
  // 而这反过来是命令层的完备性压力测试:**一个能力没做成命令,就录不进宏**。命令之外只另收
  // 打的字和搜索,写法与录不到的那些都在 renderer/emacs/kbd-macro.ts 文件头。
  'macro-record', // 开始 / 结束录制(同一条,开关式)
  // 只管一头的那一对(emacs 的 `C-x (` / `C-x )`)。按反了只说一句,不当开关用:录到一半以为没在录、
  // 又按了一次「开始」,开关会把录好的那段收掉。
  'macro-start',
  'macro-end',
  'macro-end-or-play', // F4:在录就停,没在录就放一遍
  'macro-play', // 重放一遍;带着 ⌃U 就是那么多遍,⌃U 0 = 放到出错为止
  'macro-play-n', // 重放 N 遍(没带 ⌃U 就在底栏问一个次数)
  'macro-play-lines', // 选区里每一行放一遍(emacs 的 `apply-macro-to-region-lines`)
  'macro-save', // 给刚录的那个起名存下来 —— 存完它**自己就成了一条能被 M-x 搜到的命令**
  'macro-play-saved', // 从存过的宏里挑一个放(名字上是「存了能取回来」的另一半 —— 没有它,存下来的宏一条都拿不出来用)
  // **把上一条命令再来一次**(emacs 的 `C-x z`)。做过什么由主进程记着,哪些允许重复见
  // shared/commands.ts 的 REPEATABLE_ACTIONS。
  'repeat-last',
  // **跳转 / 返回栈**(emacs 的 mark-ring / xref-pop)。
  //
  // 键位是 **⌥, / ⌃⌥,**:emacs 的 `xref-go-back` / `xref-go-forward` 就是 `M-,` / `C-M-,`。
  //
  // 2026-08-15 从 ⌥B / ⌥F 挪过来。原来那对取的是用户 emacs 里的 `s-b` / `s-f`
  // (当时他 `mac-option-modifier 'super`,所以 `s-` 按的是 ⌥),而这一轮 ⌥ 接过了 Meta,
  // alt+b / alt+f 必须让给 `backward-word` / `forward-word` —— 那才是 M-b / M-f 的本职。
  // 换过来反而更正统:xref 那一对是 emacs 出厂就有的,不是谁的自定义。
  //
  // ✅ 实测过 `keySignature({key:'ƒ', code:'KeyF', alt:true})` → `alt+f`:macOS 上 ⌥+字母
  //    会把 key 合成成 ƒ / ∫,但签名走的是 `code`,拼得出来(store.ts 顶上那段注释说的就是它)。
  //    ⌥, 打出的 `≤` 同理,靠 CODE_PUNCT 里的 Comma 回取。
  'jump-back',
  'jump-forward',
  // **跳到定义**(2026-10-20)—— emacs 的 `M-.` 本职。
  //
  // emacs 里 `M-.` 是 xref-find-definitions(跳到定义),`M-,` 是跳回来,一去一回正好一对。
  'goto-definition',
  // **找引用**(P1,2026-10-21)—— emacs 的 `M-?`(xref-find-references)。和上面
  // `goto-definition` 同一条 LSP 管道上的另一种请求:跳定义落点是"这个符号在哪儿声明",
  // 这条落点是"还有哪些地方用了它"(结果可能一条、可能一屏,helm 单子挑)。
  // 出厂**两个入口都给**:直接键 `alt+shift+/`(M-? 的字面对应)和前缀路径 `⌥M j r`。
  'find-references',
  // **跳符号**(P1,2026-10-21)—— emacs 的 imenu(当前文件内的符号列表,不是全项目)。
  // 和上面两条不同:它不问 LSP server"定义/引用在哪",而是问"这个文件里有哪些符号",
  // 落点永远是**同一个文件**内的另一处,不会跳到别的文件。光标在文档里列标题、在对话里列
  // 我的提问(renderer/outline.ts)。
  // ⚠️ 只给前缀路径 `⌥M j s`(和 emacs 的 `M-g i`),**不给直接键**(用户:emacs 里 imenu 没有
  // 出厂全局键,先不占一个键,用一阵子再看要不要升)。
  'goto-symbol',
  // **改名**(P3-c1,2026-10-22)—— emacs lsp-mode 的 `M-x lsp-rename`。
  // 和上面三条同一条 LSP 管道,但它是这一族里**唯一会改文件的**:前三条最坏是"没跳成",
  // 这一条最坏是"改了一半"。所以它那条路上多了两道上面三条没有的闸 —— 先问一次
  // `prepareRename`、落盘前把清单摆出来给人看(renderer/editor/code-nav.ts 的 `renameSymbol`)。
  'rename-symbol',
  // 诊断:光标在编辑器里走这份文件的,别处按诊断面板的次序一个文件接一个文件走。
  'next-error',
  'previous-error',
  'list-errors',
  // **M-g g** / Spacemacs 的 `SPC j c`:去第几行、回到上次改动的那一处。
  'goto-line',
  'goto-last-change',
  // **C-g** —— emacs 的「算了」。它不是"关弹层",是一条**分级链**:
  // 先撤最内层的浮层 / 前缀等待态,再停录音、停正在放的宏。AI 的回答它不停,那是 ⌃C ⌃K。
  //
  // 价值不在某一档,而在那条不变式:**任何时候按它,都回到一个已知的安全状态**。
  // Esc 仍然管用(平台惯例,而且录制器依赖它);这一条是给同一条链加的第二个入口,
  // 因为 ⌃G 是他二十年的手指记忆。规则与栈在 renderer/cancel-stack.ts。
  'cancel',
  // 「打两个字符跳过去」—— emacs 的 avy / ace-pinyin(见 renderer/avy-jump.tsx)。
  //
  // 它和上面那一族 focus-* 的分工:focus-* 是**去哪块区域**(六个固定目的地),这一条是
  // **去屏幕上那一处**(目的地是你眼睛正看着的任意一个字、任意一颗按钮)。
  'avy-jump',
  // ── emacs 的基础键位:光标(point)与标记(mark)────────────────────────────
  //
  // 2026-08-15 用户拍板「**⌥ 就是 Meta,⌘ 单独留给现代键位**」(macOS 版 Emacs 的
  // `ns-alternate-modifier` 出厂默认就是 `meta`,这是回到标准而不是发明)。这一族因此分两半:
  //   · **⌃ 家族**忠实还原(⌃F ⌃B ⌃N ⌃P ⌃A ⌃E ⌃⎵ ⌃L)—— ⌃ 在 macOS 上基本是空的
  //   · **⌥ 家族**字面对应 M-(⌥F ⌥B ⌥W ⌥D ⌥Y ⌥V ⌥X ⌥P ⌥N ⌥⇧, ⌥⇧. ⌥⇧[ ⌥⇧])
  //     ⚠️ ⌥+字母 在 macOS 上合成字形(ƒ ∫ ∑ ∂ ¥ √ ≈ π µ),签名靠 keySignature 从 `code`
  //        回取;渲染层必须 preventDefault,否则那个字符会漏进输入框。
  //     ⚠️ ⌥N 是 **dead key**(组合波浪号),这一族里唯一需要在真机上验的一记。
  //   · **⌘ 一整档不碰** —— ⌘C/⌘V/⌘X/⌘A/⌘Z/⌘W 全是系统与现代惯例的位置。
  //     (2026-08-14 到 08-15 之间试过让 ⌘ 当 Meta:那五笔全得让位,⌘V 尤其重。
  //      ⌥ 接过 Meta 之后全部还回去了,唯一没退的是 ⌘F —— 用户要它先空着,查找只留 ⌃S。
  //      **2026-09-04 ⌘F 也归位了**:它现在是 `find-in-page`,理由是预览容器 isearch 搜不到。
  //      ⌘ 这一档因此仍然只装"现代惯例",没有一记被 Meta 借走。)
  //
  // ⚠️ 它们全部走 **renderer-local** 投递(见 shared/commands.ts 的 CommandDeliver):
  //    主进程只解析、不投递,渲染层就地执行。一记移动一趟 IPC 等于键盘发涩。
  // ⚠️ 它们的 layer **一律不含 terminal** —— 终端里 ⌃A/⌃E/⌃K 是 readline 的键、
  //    ⌃S 是 XOFF(冻住输出)。commands.test.ts 有一条断言钉着这件事。
  //
  // 名单在上面的 EMACS_POINT_ACTIONS(那张表同时喂 KEYBIND_KINDS / CONTEXT_LAYERS /
  // RENDERER_LOCAL_ACTIONS 三处 —— 各抄一遍就是各漏一条的机会)。
  ...EMACS_POINT_ACTIONS,
  ...ARG_ACTIONS,
  // 杀死环那一族(⌃K ⌃W ⌥W ⌃Y ⌥Y ⌥D ⌥⌫)。同样三处派生,同样只有一张名单。
  ...EMACS_KILL_ACTIONS,
  // 就地改字那一族(⌃D ⌃T ⌥T ⌥U ⌥L ⌥C)。见 EMACS_EDIT_ACTIONS 上那段"为什么另起一张表"。
  ...EMACS_EDIT_ACTIONS,
  // 撤销/重做(⌃/ ⌃⇧/)。见 EMACS_UNDO_ACTIONS 上那段。
  ...EMACS_UNDO_ACTIONS,
  // 增量搜索(⌃S / ⌃R / ⌃⌥S)。见 ISEARCH_ACTIONS —— 它进的是一个**临时态**,不是走一步。
  ...ISEARCH_ACTIONS,
  // 搜着的时候开关「只找整词」(⌥S W)。不进上面那张名单:那几条都是「搜起来」。
  'isearch-toggle-word',
  // minibuffer 的历史环(⌥P / ⌥N = emacs 的 M-p / M-n)。只在 `minibuffer` 层里活着 ——
  // 出了那条底栏这一对就没有东西可翻,同样两记键在输入框里是 composer-history-*。
  // 见 MINIBUFFER_ACTIONS 上那段,以及下面 KEYBIND_KINDS 那处。
  ...MINIBUFFER_ACTIONS,
  'open-settings',
  'toggle-workspace',
  'cycle-project-back',
  // 关掉当前项目(标签条上那颗 ×)。**默认没有直接键,只挂在 leader 的 `p d` 上** ——
  // spacemacs 的 `SPC l d` 是用户按了几年的那一记,而本仓把项目和 layout 合到了同一个
  // `p` 组里。不给直接键是因为它旁边没有安全的空位:⌘W 是关对话标签,再近一档就会变成
  // "想关一条对话、关掉了整个项目"。
  'close-project',
  // 回到**刚才待过的那个**项目 —— spacemacs 的 `SPC l <tab>`。它和 ⌘⇧/(上一个)不是
  // 一回事:那条按的是**标签条顺序**,这条按的是**你自己的来路**。两个项目来回倒腾时
  // 它们恰好重合,而那正是最容易让人以为「已经有了」的场景 —— 第三个项目一进来就分家。
  'last-project',
  // 给项目改个名 —— spacemacs 的 `SPC p R`。**大写 R**:要的就是 spacemacs 那一记本身。
  // 只改显示名,文件夹不动。
  'rename-project',
  // 新建项目 / 打开一个已有目录(2026-10-21)。在这之前这两件事**只有鼠标入口**——标签条
  // 「+」菜单里的那两颗按钮,纯键盘操作者够不着。两条都不自己实现动作,调的是那两颗按钮
  // 背后同一个函数(useProjects.ts 的 createProject / openProjectFolder):多节点时先弹卡
  // 问跑在哪台上,单节点(= 今天大多数人)直接走老路。
  'new-project',
  'open-project-folder',
  // ── 跑这个项目的命令 ──────────────────────────────────────────────────────
  // spacemacs 的 `SPC p t`(test-project)/ `SPC p c`(compile-project)。第三条 `p u`
  // 是本仓自己的:spacemacs 那边没有"起 dev server"这回事,而这里它是**最常按的那一条**。
  //
  // 三条共用一条投递通道 `shortcut:run-kind`(载荷就是 RunKind),理由同 GIT_COMMANDS:
  // 投递方式完全一样,分成三条 channel 是三份 preload + 三份订阅换零收益。
  //
  // ⚠️ 它们**不是** helm 入口,尽管撞上多条候选时开的确实是一块 helm:一条命中就直接
  //    跑了,没有任何面板。放进 HELM_COMMANDS 会让那张表的注释("开一块贴底面板")当场
  //    变成假话,而那张表正是靠"投递方式 + 这句话"自洽的。
  'run-test',
  'run-build',
  'run-dev',
  // 把上一条跑过的再跑一遍 / 停掉正在跑的(emacs 的 recompile / kill-compilation)。
  'rerun-command',
  'stop-command',
  // 实现 ↔ 测试互跳 —— spacemacs 的 `SPC p a`(projectile-toggle-between-implementation-and-test)。
  // 名字叫 `toggle-impl-test` 而不是 `jump-test`:`jump-*` 在本仓已经是"走过的位置"那一族
  // (jump-back / jump-forward / jump-list,前缀路径在 `j` 组里),蹭那个前缀会让人以为
  // 它也进那个环。它不进 —— 它就是打开另一个文件。
  'toggle-impl-test',
  'toggle-butler',
  // **右侧面板铺满主区**(2026-09-04 用户要的)。它和 `toggle-preview` 是一对:那条管
  // "有没有",这条管"多大"。两条都要,理由是它们解决的不是同一件事 —— 收起再展开会回到
  // 原来那个宽度,而这条要的是"这一屏我只看文档"。
  //
  // ⚠️ 名字里的 `preview` 沿用 `toggle-preview` 的**历史口径** = 右侧面板整体(不是
  //    site 标签那一种预览)。别为了"更准"改成 maximize-right:action id 是用户改绑的
  //    存盘键,改名 = coerceKeybindings 认不出 = 静默丢掉他录过的键位(panels.ts 顶上
  //    那条纪律,对这里一字不差地适用)。
  //
  // ⚠️ **不进 PANELS、也不进 LAYOUTS**。前者一条要派生出显隐状态 + 主进程路由分支 +
  //    桥接契约六样东西,而这不是一块新面板;后者管的是"四块面板各自开不开",而这条
  //    一块面板都不开关。它就是一条普通命令。
  'maximize-preview',
  // **右侧那份文档铺满整个窗口**(2026-11-20,editor/doc-fullscreen.tsx)。和上面那条是两档:
  // `maximize-preview` 让右侧面板盖住主区、标题栏还在;这条让 md / html / pdf / svg / csv
  // 那一份预览连标题栏一起盖掉。开关式,同一记键进出。
  'doc-fullscreen',
  // 换块 / 收起 / 最大化 / 打开右侧 / 回上一块 / 往四个方向走。名单在 WINDOW_COMMANDS。
  ...WINDOW_COMMANDS,
  // 撤回上一次面板变动(Spacemacs 的 `SPC w u`)/ 直接到第几块(`SPC 1`–`9`,次序同 `other-panel`)。
  'layout-undo',
  'select-panel',
  // 焦点那一栏的宽高、代码编辑器的字号。名单在 RESIZE_COMMANDS。
  ...RESIZE_COMMANDS,
  // 主要从 M-x 叫的那几条。名单在 MX_COMMANDS。
  ...MX_COMMANDS,
  // 整扇窗放大 / 缩小。菜单里也有一份(⌘+ / ⌘- / ⌘0,main/menu.ts),登记在这儿 M-x 才搜得到。
  'zoom-in',
  'zoom-out',
  'zoom-reset',
  // 这两条自己什么都不做,只是进连按态(shared/transient.ts):`⌥M z x` 之后 + - 0 调字号,
  // `⌥M z f` 之后 + - 0 调缩放。
  'font-transient',
  'zoom-transient',
  'select-tab',
  'select-right-tab',
  // 右侧标签的另外五条(关 / 重新打开 / 新建 / 往右 / 往左)—— **整族对称到对话标签那边**,
  // 见 RIGHT_TAB_COMMANDS。
  ...RIGHT_TAB_COMMANDS,
  'select-project',
  'cycle-mode',
  'send',
  // emacs 的 `C-j`:换行,并缩进到和这一行一样。
  //
  // 输入框、草稿纸、代码编辑器都认:输入框里裸回车是发送,换行就靠它;草稿纸的裸回车不带
  // 缩进;代码编辑器里裸回车已经会缩进,认它是因为不认的话 ⌃J 会落给 Monaco 自带的「并行」。
  // 各处自己接(写进去的方式不一样),没有投递通道。
  // ⚠️ **不摊进任何一族 emacs 表**:它既不挪光标、不进杀死环、不是"就地改一小段"——
  // 就一件事,插一个 `\n`,和 `send`/`cycle-mode` 一样是「一条命令一个样」,归手写的
  // CONTEXT_LAYERS,不归 layersOf 里那几支。
  // ⚠️ **不像 modEnterSig(⌘⏎/Ctrl+⏎)那样写死**:那条是照抄主流 IM 的固定习惯,不给用户改;
  // 这条是 emacs 手指记忆,理应可以在 设置→快捷键 里跟别的键位一样改绑/查/搜。
  'insert-newline',
  // `M-;` / `C-M-\`。只有代码编辑器里有「注释」和「缩进规则」这回事,所以不进上面那几族。
  'comment-line',
  'indent-region',
  ...CODE_ACTIONS,
  ...LINE_ACTIONS,
  ...TEXT_ACTIONS,
  // 输入框里翻这段对话中发过的话(emacs comint 的 `M-p` / `M-n`)。和上面几条同一类:只在
  // composer 有意义,不走通道,由输入框自己的 onKeyDown 接。对话记录里同样的两记键是
  // **另一对命令**,靠分层分辨。
  'composer-history-prev',
  'composer-history-next',
  'save-file',
  // 另存为 / 当前文件的提交历史。名单在 FILE_COMMANDS。
  ...FILE_COMMANDS,
  // **新建文件**(2026-08-16)。默认 ⌘N —— macOS 上「新建」恒是这一记,而这个仓库直到
  // 2026-08-15「⌥ 接管 Meta」之前根本腾不出 ⌘ 来放它。
  //
  // 它和 `save-file` 是同一个形状:`context` 类、只在 `editor` 层活着、有投递通道。
  // 在此之前「新建文件」只在文件树的**右键菜单**里(editor/index.tsx 的 startCreate)——
  // 一个只有鼠标能到的能力,在一个以键盘为主的应用里等于半个能力。
  'new-file',
  // **在文件树中定位当前文件**(2026-12-14)。同 new-file 的形状:context 类、editor 层、
  // 有投递通道;默认只有前缀键 ⌥M f t。
  'reveal-in-tree',
  // 当前这个文件(焦点在文件树上就是光标那一行):路径七种写法、复制一份、改名、删除、送进输入框、
  // 用系统里默认的那个程序打开、在访达里显示。
  'copy-path',
  'copy-path-relative',
  'copy-path-line',
  'copy-path-relative-line',
  'copy-path-name',
  'copy-path-line-column',
  'copy-path-dir',
  'copy-file',
  'reveal-in-finder',
  'rename-file',
  'delete-file',
  'send-to-chat',
  // **逐个问的替换**(⌃⌥⇧5,emacs 的 query-replace-regexp)。编辑器、输入框、草稿纸各换各的。
  'query-replace',
  // **书签**(⌃X r)—— 和 jump-back 那条环是两件事:环是走过就有、旧的自己掉,书签是人点名留下的。
  'bookmark-set',
  'bookmark-jump',
  'bookmark-list',
  // **链接**(⌥M x o / y / m,link-hint)、**跑手上这个文件**(⌥M x x)、**查词**(⌥M x w d)、**单独改一个字符串**(⌥M x e)。
  'link-open',
  'link-copy',
  'link-open-at-point',
  'link-copy-at-point',
  'link-open-many',
  'link-open-all',
  'quickrun',
  'look-up-word',
  'string-edit',
  'open-externally',
  'page-down',
  'page-up'
] as const
export type KeybindAction = (typeof CORE_KEYBIND_ACTIONS)[number] | PanelAction | LayoutAction
/**
 * 全部可改绑动作 = 固有的 + 每块面板一个显隐动作 + 每个布局预设一条。
 *
 * ⚠️ 后两族**不摊进上面那张 `as const` 里**,是因为它们是从表里 `map` 出来的 —— 那给不出
 * 字面量元组,摊进去会把整张表的字面量类型塌成 `string[]`。所以它们从类型那一侧
 * 用联合并进来(同 PanelAction 从 2026-07 起就是这么做的)。
 */
export const KEYBIND_ACTIONS: readonly KeybindAction[] = [
  ...CORE_KEYBIND_ACTIONS,
  ...PANELS.map((p) => p.action),
  ...LAYOUTS.map((l) => l.action)
]

/**
 * 三条各自编号的标签条 —— 与上面三个 `family` 绑定一一对应(见 renderer/tab-numbers.tsx)。
 * 'chat' = 左边的对话标签,'right' = 右边那排(「代码」「记忆」也占号),'project' = 顶上的项目条。
 */
export const TAB_NUM_FAMILIES = ['chat', 'right', 'project'] as const
export type TabNumFamily = (typeof TAB_NUM_FAMILIES)[number]
export const TAB_NUM_ACTION: Record<TabNumFamily, KeybindAction> = {
  chat: 'select-tab',
  right: 'select-right-tab',
  project: 'select-project'
}

/**
 * 此刻按住的修饰键绑的是哪一族编号?都没对上给 null。读的是**当前生效的键位**,不是写死的 ⌘/⌥。
 *
 * ⚠️ 这一步不知道焦点在哪边。要问「此刻该亮哪一排」用 shared/focus-tabs.ts 的 `tabFamilyAt` ——
 *    主进程和渲染层都问那一个,免得一边亮一边不亮。
 */
export function familyForMods(
  mods: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean },
  bindings: Record<KeybindAction, string>
): TabNumFamily | null {
  let sig = ''
  if (mods.meta) sig += 'meta+'
  if (mods.ctrl) sig += 'ctrl+'
  if (mods.alt) sig += 'alt+'
  if (mods.shift) sig += 'shift+'
  if (!sig) return null // 一个修饰键都没按 —— 编号该灭
  sig += 'num'
  return TAB_NUM_FAMILIES.find((fam) => bindings[TAB_NUM_ACTION[fam]] === sig) ?? null
}

export type KeybindKind = 'global' | 'family' | 'context'
export const KEYBIND_KINDS: Record<KeybindAction, KeybindKind> = {
  // 面板显隐一律 global:哪个 view 拿着焦点都得能收放它(尤其原生预览视图拿着焦点时)。
  ...(Object.fromEntries(PANELS.map((p) => [p.action, 'global'])) as Record<PanelAction, KeybindKind>),
  // 布局预设同理,而且更硬:「专注」要做的第一件事就是把右侧那块原生预览视图收掉,
  // 而按下它的那一刻焦点常常正在那块 view 里 —— 归 context 的话它在最该用的那一刻按不动。
  ...(Object.fromEntries(LAYOUTS.map((l) => [l.action, 'global'])) as Record<LayoutAction, KeybindKind>),
  // 前缀键必须是 global:焦点落在原生预览视图里时渲染层一个键盘事件都收不到,而
  // 「⌥M R 收起右侧面板」恰恰是它最典型的用法。
  leader: 'global',
  'close-tab': 'global',
  // 重开刚关的那条。global 的理由同 close-tab:关标签这件事在哪儿都按得动,那撤销它
  // 当然也得在哪儿都按得动 —— 尤其"刚才手一滑"那一刻,焦点常常并不在标签条上。
  'reopen-tab': 'global',
  'new-tab': 'global',
  // 相邻标签切换。global 的理由同 select-tab 那一族:按下那一刻焦点可能正在**原生预览视图**
  // 里(渲染层那时一个键盘事件都收不到),而"换一个对话"这件事从来不挑焦点在哪儿。
  'next-tab': 'global',
  'prev-tab': 'global',
  'tab-transient': 'global',
  // 说的是「光标停着的那条待办」,出了待办就没有这一条。
  ...(Object.fromEntries(TASK_COMMANDS.map((c) => [c, 'context'])) as Record<TaskCommand, KeybindKind>),
  // 一律 global:在哪儿都按得动,没东西可做的(手上没有文件、没在计时)说一句。
  ...(Object.fromEntries(APP_COMMANDS.map((c) => [c, 'global'])) as Record<AppCommand, KeybindKind>),
  // 跳转一族必须 global:目的地本身可能是原生预览视图旁边的面板,而且触发时焦点可能正在
  // 任何地方(包括原生 view 里 —— 那时渲染层收不到键盘事件)。
  'focus-input': 'global',
  'focus-chat': 'global',
  'focus-git': 'global',
  'focus-editor': 'global',
  'focus-doc': 'global',
  'focus-tasks': 'global',
  'focus-terminal': 'global',
  'focus-history': 'global',
  'focus-pending': 'global',
  'open-notifications': 'global',
  // 记待办:理由同跳转一族 —— 想记一笔的那一刻焦点在哪儿都有可能(Monaco、终端旁、预览视图)。
  'capture-task': 'global',
  // 代码库管理的七条命令。global 而不是 context:它们该在任何地方都按得动(改完代码想推送时,
  // 焦点通常正在 Monaco 里),而且 context 类**进不了前缀树**(见 shared/leader.ts 的
  // isLeaderEligible)—— 而前缀键是它们唯一的入口。
  'git-stage': 'global',
  'git-stage-files': 'global',
  'git-commit': 'global',
  'git-push': 'global',
  'git-pull': 'global',
  'git-fetch': 'global',
  'git-branch': 'global',
  // 界面按钮那一族。global 而不是 context:改档位这件事从来不挑焦点在哪儿 —— 人常常是
  // 在代码编辑器里读了一半才决定"这个得让 Fable 来"。而 context 类进不了前缀树。
  'pick-model': 'global',
  'pick-effort': 'global',
  'pick-mode': 'global',
  'copy-message': 'global',
  'message-actions': 'global',
  // ⌘E 放大/收起输入框。**这一条是这一族里唯一的 context**,判据和 ⌘F 同一个:它的执行器
  // 是一块具体的东西(眼前那条会话的输入框),而 ⌘E 在别处有主人 —— Monaco 在 mac 上把它
  // 绑成「用选中的字查找」。归 global 的话编辑器里那一记会被主进程吞掉、转头去展开对话
  // 输入框,按了有反应而反应错了。层名单(chat / composer)在 commands.ts 的 CONTEXT_LAYERS。
  // 前缀路径是 `⌥M c e`(它走通道投递,isLeaderEligible 放它进树,同 save-file 的 `f s`)。
  'toggle-composer-big': 'context',
  // 上 / 下一条提问只在对话记录里有意义:同一对键(⌥P / ⌥N)在底栏里是翻历史。
  'prev-prompt': 'context',
  'next-prompt': 'context',
  // 滚另一侧不挑焦点在哪儿 —— 焦点在哪儿决定的是滚哪一侧。终端里那一记键归 shell
  // (⌥ 键在终端里走白名单,见 commands.ts 的 TERMINAL_ALT_ACTIONS)。
  'scroll-other': 'global',
  'scroll-other-down': 'global',
  'quick-open': 'global',
  // M-x。global 而不是 context:「按名字找一条命令」这件事从来不挑焦点在哪儿 ——
  // 恰恰相反,焦点在哪儿决定的是**它列出哪些命令**(见 shared/keymap.ts 的 commandsInStack),
  // 而不是它自己能不能被叫出来。
  'run-command': 'global',
  // helm 的三条入口。global 的理由**逐字同 M-x**:「开一块面板找东西」这件事不挑焦点在
  // 哪儿,恰恰相反 —— 焦点在哪儿决定的是它**列出什么**(helm-mini 的命令源读的正是
  // commandsInStack,swoop 找的是当前那条对话)。
  'helm-mini': 'global',
  'find-file': 'global',
  'helm-ls-git': 'global',
  'helm-resume': 'global',
  'helm-swoop': 'global',
  'helm-ag': 'global',
  'helm-ag-at-point': 'global',
  // 「走过的位置」同理,而且它有一条自己的理由:环里混着 chat / git / 待办的区域位置,
  // 这张单子在**任何一块面板上**都该叫得出来 —— 同 jump-back / jump-forward 也是 global。
  'jump-list': 'global',
  'switch-project': 'global',
  // 「本对话文件」:列的是**活跃那条会话**的,和焦点在哪块面板无关 —— 人常常是在编辑器里
  // 看着代码,想回头挑她刚才碰过的另一个文件。
  'session-files': 'global',
  'recent-files': 'global',
  'search-open-files': 'global',
  'search-dir': 'global',
  // ⌘F。**context 而不是 global**,而这一条的判据和上面那四条正好相反:helm 那族"叫出来"
  // 与"焦点在哪儿"无关,而这一条的执行器**就是一块具体容器**(对话记录的 DOM / 预览那块
  // 原生视图),没有容器就没有东西可搜。归 global 的话,编辑器和终端里那一记会被主进程
  // 吞掉、然后去搜对话记录 —— 按了有反应而反应错了,比没反应更难查。层名单在
  // commands.ts 的 CONTEXT_LAYERS。
  'find-in-page': 'context',
  // C-h k。global 的理由和 M-x 一样:「这记键是什么」这件事从来不挑焦点在哪儿 ——
  // 恰恰相反,焦点在哪儿决定的是**它的答案**(同一记键在不同层是不同命令)。
  'describe-key': 'global',
  'describe-key-briefly': 'global',
  // C-h b。同上 —— 「全部键位长什么样」不挑焦点在哪儿。
  'describe-bindings': 'global',
  // C-h m。也是 global,而且理由和上面两条**一模一样**:这条命令本身哪儿都叫得出来,
  // 焦点在哪儿决定的是**它的答案**(答的就是"你此刻所在的这块面板")。
  // 写成 context 是这里最容易犯的错 —— 那会让它只在登记过裸键的那几层才按得动,
  // 于是在没有裸键的地方(终端、Monaco 正文)按下去毫无反应,而那时人最想问的正是
  // 「这儿到底能按什么」,答案"这块地方没有专属键位"必须说得出口。
  'describe-mode': 'global',
  // 草稿纸的开关是 global(随手一张纸,哪儿都该叫得出来);它**层内**那两条是 context ——
  // 具体在哪一层由 shared/commands.ts 的 CONTEXT_LAYERS 说了算。
  'toggle-scratch': 'global',
  'scratch-save-junk': 'context',
  'scratch-tools': 'context',
  'scratch-fullscreen': 'context',
  'scratch-eval': 'context',
  'terminal-copy-mode': 'context',
  // 宏那几条一律 global:录制 / 重放这件事从来不挑焦点在哪儿。
  // (**录进去的**那些命令各有各的层,那是重放时才判的事 —— 见 runMacro 里"停下"那段。)
  'macro-record': 'global',
  'macro-start': 'global',
  'macro-end': 'global',
  'macro-end-or-play': 'global',
  'macro-play': 'global',
  'macro-play-n': 'global',
  'macro-play-lines': 'global',
  'macro-save': 'global',
  'macro-play-saved': 'global',
  // 上一条命令可能在任何一块面板上按的。
  'repeat-last': 'global',
  // 跳转栈。global:目的地可能在任何一块面板上,而按下那一刻焦点常常正在原生预览视图里。
  'jump-back': 'global',
  'jump-forward': 'global',
  // 跳定义同理 global:按下那一刻焦点在编辑器里,但**落点**可能是另一块面板上的另一个
  // 文件 —— 而且 focusFirst 要抢回渲染层,否则原生预览视图拿着焦点时这一记静默失效。
  'goto-definition': 'global',
  // 找引用 / 跳符号:同上两条的理由 —— 按下那一刻焦点在编辑器里,落点可能在别的面板
  // (找引用的结果列表)或至少要抢回渲染层(跳符号),focusFirst 的道理一样适用。
  'find-references': 'global',
  'goto-symbol': 'global',
  // 改名同理 global + focusFirst:按下那一刻焦点在编辑器里,但这一记要弹输入框和
  // helm 预览(落点在别的面板上),而且原生预览视图拿着焦点时不抢回来就是静默失效。
  'rename-symbol': 'global',
  // C-g:**context** 而不是 global —— 这是关键。
  //
  // 它必须**让得掉**:终端里 ⌃G 有自己的含义(shell 的 bell / readline),Monaco 里也可能
  // 有绑定。做成 global 的话主进程会在 before-input-event 里抢在终端之前吃掉它。
  // 做成 context + 归 'global' 层(见 shared/commands.ts 的 CONTEXT_LAYERS)之后:
  // 主进程解析得到它、但**没有投递通道** ⇒ canFire 假 ⇒ 原样放行给渲染层,
  // 由渲染层那个捕获阶段的监听按栈分发。终端拿着焦点时它自己会先吃掉。
  cancel: 'context',
  // global:跳转目标可能在任何一块面板上,而触发那一刻焦点常常正在原生预览视图里
  // (渲染层那时一个键盘事件都收不到)。
  'avy-jump': 'global',
  'open-settings': 'global',
  'toggle-workspace': 'global',
  'cycle-project-back': 'global',
  'close-project': 'global',
  'last-project': 'global',
  'rename-project': 'global',
  // 同上:新建 / 打开项目从来不挑焦点在哪儿,按下那一刻焦点常在编辑器或原生预览视图里。
  'new-project': 'global',
  'open-project-folder': 'global',
  // global:最常按到它们的时刻,焦点在编辑器里(刚改完一行,想跑一遍测试)。做成 context
  // 的话 Monaco 拿着焦点时这三记就是死的 —— 而那正是它们存在的场景。
  'run-test': 'global',
  'run-build': 'global',
  'run-dev': 'global',
  // global,理由同上那三条,而且更硬:这一记**几乎只在编辑器里按**。
  'toggle-impl-test': 'global',
  'toggle-butler': 'global',
  // 铺满右侧面板。**global,而且这一条格外要紧**:它最常被按下的那一刻,焦点正在
  // 原生预览视图里(你正在看一张 archify 画的 html 架构图,发现太挤)。做成 context
  // 的话那时渲染层压根收不到键盘事件、层栈也报不上来,这一记就是死的。
  'maximize-preview': 'global',
  // global,理由和 maximize-preview 同一条:人读文档时焦点常常在对话输入框里(边看边打字),
  // 或者在 html 预览那枚 iframe 里 —— 后者渲染层**收不到**父文档的键盘事件,只有主进程
  // before-input-event 那一路看得见。草稿纸里同一记 ⌘⇧F 是 scratch-fullscreen:那条是
  // context、挂在 scratch 层,resolveKey 从内往外查,在纸上它先命中,不会被这条抢走。
  'doc-fullscreen': 'global',
  // 换块、收起、最大化:人在哪一块按,说的就是哪一块。
  ...(Object.fromEntries(WINDOW_COMMANDS.map((c) => [c, 'global'])) as Record<WindowCommand, KeybindKind>),
  // 调大小、缩放:焦点在网页预览里时最想调的正是那一栏,渲染层那时收不到键盘。
  ...(Object.fromEntries(RESIZE_COMMANDS.map((c) => [c, 'global'])) as Record<ResizeCommand, KeybindKind>),
  ...(Object.fromEntries(MX_COMMANDS.map((c) => [c, 'global'])) as Record<MxCommand, KeybindKind>),
  'zoom-in': 'global',
  'zoom-out': 'global',
  'zoom-reset': 'global',
  'font-transient': 'global',
  'zoom-transient': 'global',
  'select-panel': 'family',
  'select-tab': 'family',
  'select-right-tab': 'family',
  // 右侧标签那五条。**global,理由逐字同会话族的 close-tab / next-tab**:按下它们那一刻
  // 焦点常常正在右侧那块原生预览视图里 —— 那正是"想关掉眼前这个预览"最典型的姿势,而
  // 归 context 的话渲染层那时一个键盘事件都收不到,这一族会在它唯一重要的场合里全是死的。
  // 从表派生(同 PANELS / LAYOUTS 两族):加第六条时不必回来改这儿。
  ...(Object.fromEntries(RIGHT_TAB_COMMANDS.map((c) => [c, 'global'])) as Record<RightTabCommand, KeybindKind>),
  'select-project': 'family',
  'digit-argument': 'family',
  'negative-argument': 'context',
  'cycle-mode': 'context',
  send: 'context',
  // `C-j`。`context` 的理由和 send/cycle-mode 一样:只在 composer 那一层有意义,
  // 层闸负责"出了输入框这记键该原样放行",不然它会在别处平白吞掉一个 `j`。
  'insert-newline': 'context',
  // 只在代码编辑器那一层。
  'comment-line': 'context',
  'indent-region': 'context',
  ...(Object.fromEntries([...CODE_ACTIONS, ...LINE_ACTIONS, ...TEXT_ACTIONS].map((c) => [c, 'context'])) as Record<
    CodeAction | LineAction | TextAction,
    KeybindKind
  >),
  // 同上:出了输入框,这两记键是别的命令的。
  'composer-history-prev': 'context',
  'composer-history-next': 'context',
  'save-file': 'context',
  // 说的恒是当前项目开着的那个文件,人在哪儿按都答得上来;没有就说一声没有。
  ...(Object.fromEntries(FILE_COMMANDS.map((c) => [c, 'global'])) as Record<FileCommand, KeybindKind>),
  // 新建文件。`context` 而不是 global,理由和 save-file 逐字相同:它只在 `editor` 层有意义
  // (没开编辑器时"在哪个目录里新建"是个没有答案的问题),而 context 类那道层闸会保证
  // 焦点不在编辑器里时这一记根本不路由 —— ⌘N 于是在别处原样放行,不会被我们悄悄吃掉。
  'new-file': 'context',
  'reveal-in-tree': 'context',
  'page-down': 'context',
  'page-up': 'context',
  // emacs 的基础键位:**全是 context**。两条理由,缺一不可 ——
  //  ① 它们只在"有正文可走"的地方有意义(编辑器 / 对话 / 输入框 / 草稿纸),
  //     具体是哪几层由 shared/commands.ts 的 CONTEXT_LAYERS 说了算;
  //  ② `context` 这一类在本仓的真正含义是「**主进程可以不把它发走**」——
  //     终端里 ⌃A/⌃E/⌃K 是 readline 的键,⌃S 是 XOFF。归 global 的话主进程会替终端做主,
  //     而那是个没有任何报错的失效(同 `cancel` 那条注释说的事)。
  ...(Object.fromEntries(EMACS_POINT_ACTIONS.map((a) => [a, 'context'])) as Record<
    (typeof EMACS_POINT_ACTIONS)[number],
    KeybindKind
  >),
  // 杀死环那一族同理(而且更要紧:终端里 ⌃K / ⌃W / ⌃Y 全是 readline 的键)。
  ...(Object.fromEntries(EMACS_KILL_ACTIONS.map((a) => [a, 'context'])) as Record<
    (typeof EMACS_KILL_ACTIONS)[number],
    KeybindKind
  >),
  // 就地改字那一族同理,而且这里有整套 emacs 键位里**最不能抢的一记**:终端里 ⌃D 是 EOF,
  // 按下去退出 shell。归 global = 主进程替终端做主 = 用户在终端里再也退不出 Python REPL。
  ...(Object.fromEntries(EMACS_EDIT_ACTIONS.map((a) => [a, 'context'])) as Record<
    EmacsEditAction,
    KeybindKind
  >),
  // 撤销/重做同理:它们和就地改字那一族共用同一组层,`context` 的理由也一样——
  // 没有层闸的话它们会在终端/预览这些够不着这一族的地方也"按得动"却什么都不改。
  ...(Object.fromEntries(EMACS_UNDO_ACTIONS.map((a) => [a, 'context'])) as Record<
    EmacsUndoAction,
    KeybindKind
  >),
  // 增量搜索那几条。`context` 在这里是**最要紧的一处**:终端里 ⌃S 是 XOFF ——
  // 归 global 的话主进程会把它发走,表现是"在终端里按 ⌃S 冻不住输出了",
  // 而那正是他用来验"我们一个字都没抢"的那一记(计划里的手验第 6 条)。
  ...(Object.fromEntries(ISEARCH_ACTIONS.map((a) => [a, 'context'])) as Record<IsearchAction, KeybindKind>),
  'isearch-toggle-word': 'context',
  // minibuffer 的历史环。`context` 是**必须**的,但 2026-08-15 之后理由换了一条:
  //   · 以前(默认键 ⌘P / ⌘N):⌘P 在外面是「快速打开」,而 global 类会被主进程无条件发走 ——
  //     那样在 minibuffer 里按 ⌘P 仍然弹文件搜索框,整个分层就白做了。**那是分辨。**
  //   · 现在(默认键 ⌥P / ⌥N):输入框里同样这两记翻的是发过的话(composer-history-*),
  //     又是同一记键两个意思。而且底栏一关就没有历史环了,归 global 会在别处悄悄触发一条
  //     无处可翻的命令。
  ...(Object.fromEntries(MINIBUFFER_ACTIONS.map((a) => [a, 'context'])) as Record<
    MinibufferAction,
    KeybindKind
  >)
}

// 默认键位表搬到了 keybind-defaults.ts(A4);这里 re-export,调用方不用改 import。
export { defaultKeybindings } from './keybind-defaults'

// Key tokens, shared by the settings recorder AND main's store coercion — they
// MUST agree, or a recorded binding would silently drop on the next reload.
//  - plain: letter/digit/punctuation, or F1-F12
//  - context surfaces may also bind the named keys `enter` / `tab`
//  - family bindings use the literal token `num` (= any digit 1-9)
/**
 * 按住 alt / shift 时,键名从 `code` 取的那张标点表。
 *
 * 起因(2026-08-10 实测):`meta+shift+/`(切到上一个项目)**从来没有响应过**。Shift+/ 的
 * `key` 是 `?` 不是 `/` —— 于是签名拼成 `meta+shift+?`,和存的 `meta+shift+/` 永远对不上;
 * 而 `?` 又不在 PLAIN_KEY 里,用户想手动录回来还会收到一句误导的「需要搭配修饰键」。
 * 探针量到的原话:`key="?" code="Slash" shift=true`。
 *
 * 为什么取 `code` 而不是把 `?` 收进 PLAIN_KEY:`code` 是**物理键位**,与布局和修饰键都无关
 * (alt 那一路早就是这么做的,理由一模一样 —— macOS 上 ⌥+字母 会在 `key` 里合成字形)。
 * 收 `?` 只能救 US 布局的这一个键,而 shift+每一个标点 都有同样的毛病。
 */
export const CODE_PUNCT: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/'
}

/** 一记按键里签名用得着的那几个字段。Electron.Input 与 DOM KeyboardEvent 各自适配到这个形状。 */
export interface KeyStroke {
  key: string
  code: string
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
}

/**
 * 一记按键的规范签名。**主进程的路由器和设置页的录制器共用这一个函数** —— 它们此前是两份
 * 镜像实现,靠注释维持一致,而上面 CODE_PUNCT 记的那个 bug 正是「改一处忘一处」的结果
 * (准确说是两处都没想到 shift)。合成一个之后,那类失效模式在类型层面就不存在了。
 *
 * 规范修饰键序:meta+ctrl+alt+shift+,然后是键名(小写)。
 */
export function keySignature(s: KeyStroke): string {
  let key = s.key.toLowerCase()
  // ── 空格:**无条件**从 code 取,不能塞进下面那个 alt/shift 分支 ──────────────
  // emacs 的 `C-SPC`(set-mark)是 `ctrl` + 空格,alt 和 shift 一个都没按 —— 走不到下面
  // 那个分支,于是 `key` 就是一个**字面空格字符**,拼出来的签名是 `'ctrl+ '`。
  // 那个串既过不了 PLAIN_KEY(它不收空格)、也没法在设置页里读给人看
  // (一个尾随空格,肉眼和 `ctrl+` 分不开)。所以在这里一次性翻成具名 token `space`,
  // 和 `enter` / `tab` 那两个具名键同一个路数。
  if (s.code === 'Space') key = 'space'
  // alt 或 shift 按着时一律改从 code 取:两者都会把 `key` 变成另一个字符
  // (⌥+字母 → 合成字形;⇧+标点 → 另一个标点),而我们要的是用户**按下的那个键**。
  else if (s.alt || s.shift) {
    const k = /^Key([A-Z])$/.exec(s.code)
    const d = /^Digit([0-9])$/.exec(s.code)
    if (k) key = k[1].toLowerCase()
    else if (d) key = d[1]
    else if (CODE_PUNCT[s.code]) key = CODE_PUNCT[s.code]
  }
  let sig = ''
  if (s.meta) sig += 'meta+'
  if (s.ctrl) sig += 'ctrl+'
  if (s.alt) sig += 'alt+'
  if (s.shift) sig += 'shift+'
  return sig + key
}

const MODS_RE = '(meta\\+)?(ctrl\\+)?(alt\\+)?(shift\\+)?'
/**
 * 键那一半的字符集。**这张 token 表决定了"哪些键在本仓存在"** —— 一记按键拼出来的签名
 * 过不了它,就既进不了默认键位、也录不进设置页(两处共用同一条正则,见文件头那句
 * "they MUST agree")。
 *
 * 三个**具名键**(space / backspace / delete)和字母数字那一档不同:它们拼不出一个可读的
 * 单字符签名(见 keySignature 里那段)。放在最前面只是为了读着清楚 —— 都锚在 ^$ 之间,
 * 交替顺序不影响匹配。三个**都不进 isBareSafe**:裸空格是打一个空格、裸退格是删一个字,
 * 绑上去等于键盘坏了。
 *
 * ── 2026-08-17:收进 backspace / delete ──────────────────────────────────────
 * 在那之前这张表只有字母数字标点和 F1-F12,后果是 emacs 的 `M-DEL`(backward-kill-word)
 * **根本做不出来** —— 不是没实现,是那条默认键位存不进存档、用户想手动录还会收到一句
 * 误导的「需要搭配修饰键」。同一个坑 `?` 踩过一次(见 CODE_PUNCT 那段),`space` 踩过
 * 第二次(2026-08-14 为 `C-SPC` 补的),这是第三次。
 *
 * ⚠️ **keySignature 一个字都不用改**:`input.key` 对这两记本来就是 `'Backspace'` /
 *    `'Delete'`,`.toLowerCase()` 直接给出 token。别以为漏了一行去补 ——
 *    补成 `if (s.code === 'Backspace')` 只是把同一个结果算第二遍。
 * ⚠️ 前缀空间**不收**它们:LEADER_STEP_RE 是另一条正则,而 resolveLeaderKey 把
 *    `backspace` 用在「退一层」上(分支 ②b)。那记键在等待态里已经有意思了。
 */
const PLAIN_KEY = "(space|backspace|delete|[a-z0-9]|f[1-9]|f1[0-2]|[`\\-=[\\]\\\\;',./])"
const GLOBAL_RE = new RegExp(`^${MODS_RE}${PLAIN_KEY}$`)
const CONTEXT_RE = new RegExp(`^${MODS_RE}(${PLAIN_KEY.slice(1, -1)}|enter|tab)$`)
const FAMILY_RE = new RegExp(`^${MODS_RE}num$`)

/**
 * 系统 / Electron 默认菜单已经占着的键位。
 *
 * 为什么只警告不拦死(设置页的用法):routeShortcut 挂在 before-input-event 上,**抢在**菜单
 * 加速键之前 —— 这些键我们是真抢得到的,抢完系统那个功能在 Selena 里就没了。想抢是用户的
 * 自由,但不能让他在不知情的情况下抢:⌘⌥H 被抢过去的表现是「窗口颜色莫名其妙变了」——
 * 那其实是 vibrancy 在「隐藏其他」之后采到了桌面壁纸,看着像渲染坏了。
 *
 * ⚠️ **上面那句「真抢得到」只对 channel 投递的命令成立。**(2026-08-14 踩到,代价是 ⌘W。)
 * renderer-local 那一族(emacs 的移动 / 杀死环)在 routeShortcut 末尾走的是「解析得出来但
 * `canFire` 为 false ⇒ **返回 false 放行**」—— 而 mac 上「放行」不等于「落回页面」,等于
 * **落进 NSMenu**。当时 `kill-ring-save` 绑着 `meta+w`,于是选中一段字按 ⌘W 关掉的是整扇窗,
 * 页面的 keydown 一次都没收到。给这一族让路只能靠**改菜单自己**(见 main/menu.ts)。
 * 那条教训照旧成立,只是当事人换了:2026-08-15 起 `M-w` 落在 ⌥W 上,`meta+w` 归
 * `close-tab`(channel 投递,抢得到)。`meta+w` 仍然**不在**这张表里 —— 理由从"让给
 * 复制区域"变成"我们自己的关闭标签",结论不变。
 *
 * 派生的一条:往这张表里加东西时先问一句「撞上的那条命令是哪种投递」——
 * 是 renderer-local 的话,登记在这里只是个警告,键还是抢不到。
 *
 * 同时也是**默认键位的闸**:panels.test.ts 会拿它验一遍 defaultKeybindings(见那条测试)。
 * 签名按 inputSignature 的规范序:meta+ctrl+alt+shift+key。
 */
export const RESERVED_SIGNATURES: ReadonlyArray<{ sig: string; darwin: boolean; what: string }> = [
  { sig: 'meta+alt+h', darwin: true, what: '系统的「隐藏其他」' },
  { sig: 'meta+h', darwin: true, what: '系统的「隐藏 Selena」' },
  { sig: 'meta+q', darwin: true, what: '系统的「退出」' },
  { sig: 'meta+m', darwin: true, what: '系统的「最小化」' },
  // 关闭窗口在 ⌥⌘W(main/menu.ts 的 CLOSE_WINDOW_ACCELERATOR),裸 ⌘W 是「关闭标签」。
  // ⚠️ 那道额外的修饰键是**用户自己要的防误触**(他原话:「很容易误操作」),不是给 Meta
  //    让位的副产物 —— 2026-08-15 ⌘W 从「复制区域」手里拿回来时,关窗**没有**跟着退回裸 ⌘W。
  // ⚠️ 2026-08-17 从 ⇧⌘W 换成 ⌥⌘W。**不是审美,是那一记键在 Electron 里根本收不到** ——
  //    主进程 before-input-event、渲染层 keydown、`mainWindow.on('close')` 三处全空,
  //    连把整个应用菜单摘掉都照样收不到(Chromium 的 reserved 表里 ⇧⌘W = Close Window)。
  //    实测表在 main/menu.ts 的 CLOSE_WINDOW_ACCELERATOR 上面,探针是 e2e/nsmenu-probe.mjs。
  //    ⚠️ **别想着换回去** —— 换回去就是把一个应用层拦不住的键装回来,而且是静默的。
  // 两处必须同步改 —— 这张表是设置页「这个键被占着」的唯一依据。
  { sig: 'meta+alt+w', darwin: true, what: '「关闭窗口」' },
  { sig: 'meta+alt+i', darwin: true, what: '开发者工具' },
  // 2026-08-16:「重新载入」从 ⌘R 挪到了这里(main/menu.ts 的 RELOAD_ACCELERATOR)。
  // ⚠️ 反过来 **`meta+r` 从此不再被任何菜单项占着** —— 它此前也从没登记在这张表里
  //    (那一记是 `role: 'viewMenu'` 白送的,谁都没经手),所以这次不是"删掉一条",
  //    是那条本来就没有。⌘R 现在是干净的空位。
  // ⚠️ **不是 `meta+alt+r`** —— 那一记是「右侧面板」的默认键位(panels.ts 的 toggle-preview)。
  //    第一版写成它,被下面那条闸(panels.test.ts 拿这张表验 defaultKeybindings)当场抓住。
  { sig: 'meta+ctrl+r', darwin: true, what: '「重新载入」' },
  { sig: 'meta+ctrl+f', darwin: true, what: '系统的「进入全屏」' },
  { sig: 'ctrl+shift+i', darwin: false, what: '开发者工具' },
  { sig: 'alt+f4', darwin: false, what: '系统的「关闭窗口」' }
]

const hasRealModifier = (sig: string): boolean => /(^|\+)(meta|ctrl|alt)\+/.test(`+${sig}`)
const isBareSafe = (sig: string): boolean => /^(shift\+)?(f([1-9]|1[0-2])|enter|tab)$/.test(sig)

/** 直接键不许清空的两条:一条是整棵前缀树的入口,一条是从半截事情里退出来的键。 */
export const MUST_BIND: ReadonlySet<KeybindAction> = new Set<KeybindAction>(['leader', 'cancel'])

/**
 * Is `sig` bindable for an action of `kind`?
 *  - global — needs meta/ctrl/alt (a bare/shift-only key would fire while typing);
 *             F1-F12 may bind alone
 *  - family — modifier set (incl. meta/ctrl/alt) + the `num` token
 *  - context — like global, but the non-typing keys enter/tab (± shift) may bind
 *              bare, since they only match inside their own surface
 */
export function isValidKeySignature(sig: string, kind: KeybindKind = 'global'): boolean {
  if (kind === 'family') return FAMILY_RE.test(sig) && hasRealModifier(sig)
  if (kind === 'context') return CONTEXT_RE.test(sig) && (hasRealModifier(sig) || isBareSafe(sig))
  return GLOBAL_RE.test(sig) && (hasRealModifier(sig) || /^(shift\+)?f([1-9]|1[0-2])$/.test(sig))
}

/**
 * 两条绑定撞不撞?同形状的直接比;单键 `mods+<数字>` 与族绑定 `mods+num`(同一组修饰键)
 * 算撞 —— 后者吃掉整族 1-9。
 *
 * 它同时服务两个空间:设置页录直接键时的冲突检测,以及**前缀空间内部**的冲突检测
 * (见 shared/leader.ts 的 leaderPathConflict)。后者是白捡的 —— 后续键沿用签名格式
 * (裸键就是它自己的签名),于是 `signaturesConflict('num', '3')` 已经返回 true
 * (famDigit 分支在修饰键前缀都是空串时照样成立),一行不用改。
 * 这条有单测锁着:它是「不发明两段式签名格式」这个决定的具体回报。
 *
 * ⚠️ 前缀空间只和**自己内部**比,不和直接键空间交叉比:`⌥M G` 和 `⌘G` 不冲突 —— 两记不同的
 * 按键、两个不同的状态,没有任何一刻需要在它们之间做选择。别"顺手补全"一条不存在的规则。
 *
 * ⚠️ 它住在 store.ts(而不是"呈现"那一侧的 keybinds.ts)是因为 leader.ts 要用它,而
 * keybinds.ts 是叶子模块 —— 规则层去 import 呈现层是反的,也会给 shared 埋一条环。
 */
export function signaturesConflict(a: string, b: string): boolean {
  if (a === b) return true
  const famDigit = (fam: string, single: string): boolean => {
    if (!fam.endsWith('num')) return false
    const m = /^((?:meta\+)?(?:ctrl\+)?(?:alt\+)?(?:shift\+)?)[1-9]$/.exec(single)
    return m !== null && `${m[1]}num` === fam
  }
  return famDigit(a, b) || famDigit(b, a)
}

/**
 * 一段对话自己的覆盖(设计文档 §6.5.7)。**只准出现 mcp / perm** ——
 * 账号 / 压缩阈值没有会话层:env 在 `query()` 起子进程那一刻就定死了,推了也不生效
 * (`71b9d3f` 的 commit message 记过同一条),画一个改了没反应的下拉比不给更糟。
 * 缺席 = 这一项跟随上层(项目 → 节点 → 全局),不是清空。
 */
export interface TabLayer {
  /** ∩ 交集语义:`serverId → true|false`,缺席 = 跟随全局那份 `enabled`。 */
  mcp?: Record<string, boolean>
  /** ⊕ 并集语义:并进全局/节点/项目三层合出来的结果,deny 压 allow。 */
  perm?: PermissionRules
}

/** One persisted conversation tab (settings + resumable session + rendered chat log). */
export interface PersistedTab {
  id: string
  title: string | null
  model: string
  effort: EffortChoice
  mode: AgentMode
  /** The project this conversation belongs to; the tab bar shows only the current project's tabs. */
  projectId: string
  /** SDK session id to resume this conversation after a restart, or null. */
  sessionId: string | null
  /** 这段对话建出来的时间(ISO)。老存档没有这个字段(建在这个字段加进来之前)——
   *  缺席按"不知道"处理,不补造一个假时间。 */
  createdAt?: string
  /**
   * 这段会话**绑着的账号 id**(`AgentEvent.session` 上主进程盖的那枚章)。缺席 = 老存档 /
   * 还没建过会话 —— 渲染层那时退回"按项目配置现算"。
   *
   * 为什么要落盘:账号是建会话那一刻烧进子进程 env 的,没有热切换;不存下来的话重启之后
   * composer 那颗 chip 只能按"项目现在配的是谁"画,而这段会话接着聊时烧的仍是旧账号。
   */
  acctId?: string
  /**
   * 这段会话**是哪个引擎写的**(`AgentEvent.session` 上主进程盖的运行时章,同 `acctId`)。
   * 缺席 = 老存档 / 还没建过会话 = Claude Code,不迁移。
   *
   * 用途是按会话的引擎读能力和模式(设计文档 §4.6)。
   * ⚠️ 它**不负责**历史路由(那条走各家 store 的 `owns`,见 main/session-store.ts),也不负责
   * 「续接时交给哪个引擎」—— 主进程 makeSession 自己按 `owns` 判,串了引擎就不续。
   */
  runtime?: HarnessRuntime
  /** 这段对话自己的 MCP / 放行名单覆盖(§6.5.7)。缺席 = 没有会话级覆盖。 */
  layer?: TabLayer
  /** Fast 档开着(见 `ModelChoice.fast`)。缺席 = 关。会多花额度,所以新标签不继承。 */
  fast?: boolean
  /** 色签(非负整数,渲染层 tab-tint.ts 分配、越界的它会重分)。缺席 = 老存档,读回时按顺序补。 */
  tint?: number
}

/** One remembered fact ("记住这个") injected into every session's system prompt. */
export interface MemoryItem {
  id: string
  text: string
  /** ISO created timestamp. */
  createdAt: string
}

/** One in-app notification (Butler Hub 通知). */
export interface AppNotification {
  id: string
  /** ISO timestamp. */
  ts: string
  title: string
  body: string
  read: boolean
  /** 这条要不要你处理:'info' = 纯记账(你亲眼看见的事也可能补记一条),'warn'/'error' = 需要
   *  你回头看一眼。**铃铛与 dock/任务栏角标都只数 warn 以上** —— 否则「任务完成」一多,角标就
   *  永远挂着一个大数字,真出事时反而看不出来。可选(旧的持久化状态里没有这个字段,读回来按
   *  'info' 算)。 */
  level?: 'info' | 'warn' | 'error'
  /** 同题合并的次数(≥2 才显示;见 renderer/notices.ts 的 addNotice)。 */
  count?: number
  /**
   * 这条通知**在等哪件事被办掉** —— 秘书「需要你关注」列表里那一项的 id
   * (`meeting:<taskId>` / `task:<taskId>:…` / `lark:<chatId>:<messageId>` / `plugin:<id>:<自己的 id>`)。
   *
   * 有 src 的通知,角标不是"看过就灭",而是跟着那件事本身走:你把待办办掉、把 IM 那条回了、
   * 或者点了「知道了」,那一项就从列表里消失 → 这条通知随之算处理完、从角标里扣掉
   * (见 renderer/notices.ts 的 `resolveHandled`)。反过来,只是打开通知面板瞄一眼**不算处理**,
   * 它会继续亮着 —— 那正是「提醒我的事我还没做」该有的样子。
   */
  src?: string
  /**
   * **事件身份** —— 这条通知说的是哪件事。同一件事的所有出口(这条 🔔、那张系统横幅、
   * 以后的手机推送)共用同一个 `key`,于是「你点掉其中一个,别处跟着暗」才有实现基础。
   *
   * ⚠️ **和上面的 `src` 不是一回事,两者不能互相顶替。** 它们回答的是两个不同的问题:
   *   · `src` = 「这条通知**在等哪件事被办掉**」—— 只有指向一条「需要你关注」条目时才填。
   *     `resolveHandled` 的判据是「有 `src` 且它不在当前 attention 列表里 ⇒ 判为已办完」,
   *     所以给一个非 attention 的值会让这条通知**一记进来就被标已读**、角标一下都不亮,
   *     而且没有任何报错。
   *   · `key` = 「这条通知**是哪件事**」—— 所有通知都有,与 attention 无关。
   * 对 attention 那一类,两者恰好是同一个字符串(见 notify-event.ts 的 `attentionItem`),
   * 但那是巧合不是等同。
   *
   * 可选:老的持久化状态里没有这个字段(读回来是 undefined ⇒ 那条不参与关联,只能自己点掉,
   * 也就是升级前的老行为)。
   */
  key?: string
  /**
   * 「我响应了」—— 你在**任一个出口**上回应过这条(点了系统横幅、在 🔔 里点了这一行、
   * 在秘书「需要你关注」里动过那一项)。
   *
   * ⚠️ **和 `read` 是两码事,别合并:**
   *   · `read` = 「我看过了」。打开 🔔 面板就会把纯记账那些标掉(`markSeen`),
   *     也可能由 `resolveHandled` 因为"那件事已经不成立"而标掉。
   *   · `acked` = 「我回应了」。**只由用户的显式动作产生**,而且它是跨出口传播的那一个:
   *     一处 ack,🔔 灰掉、角标扣掉、系统通知中心里那张横幅也撤掉。
   *
   * ⚠️ 也**不等于 `resolved`**:你点一下横幅并不会让那件事办完。所以 acked 的条目
   * 如果还挂在「需要你关注」里,那枚「待处理」小标要**继续显示**(只是跟着整行一起淡)——
   * 撤掉它等于骗人。语义是:淡 = 我知道了;徽章 = 但还没办完。
   *
   * 可选:老存档没有 ⇒ 按 false 读。
   */
  acked?: boolean
}

/** The whole persisted state blob. */
export interface PersistedState {
  version: number
  tabs: PersistedTab[]
  activeTabId: string | null
  /** The user's personal homepage (URL); opened from the titlebar brand. '' = unset. */
  homepage: string
  /** File-tree icon theme id (see renderer icons registry); '' / unknown → default. */
  iconTheme: string
  /** Color theme preference (auto follows OS). */
  theme: ThemeChoice
  /** html 预览(右侧面板里那几枚 `.editor__htmlview` iframe)吃到的深浅色,和 `theme`
   *  是两条**完全独立**的轴。'auto' = 跟着 Selena 自己的皮走(继承 `:root` 的
   *  `color-scheme`);light/dark 落成 `<html data-preview-theme>`,由样式表把
   *  `color-scheme` 写到 iframe 元素上截断继承。整个机制和取舍记在 App.tsx 那个
   *  `data-previewTheme` 效应上 —— 一句话:这治的是 Chromium 把宿主 color-scheme
   *  传播进 iframe,**不是** OS / nativeTheme 那条路。
   *
   *  第四档 'skin':在上面那条轴之外**另加一层**染色,让预览尽量贴近当前皮肤的具体颜色
   *  (而不只是深浅二元)。网页自己的 CSS 结构我们不认得,改不动它内部的选择器,所以不是
   *  逐元素重涂,是给 iframe 元素自己写 `mix-blend-mode`(styles.css 的
   *  `:root[data-preview-theme='skin'] .editor__htmlview` 那几条),让父容器
   *  `.editor__htmlzoom` 铺的 `var(--bg)` 当它的背板——iframe 作为 replaced element 参与
   *  父容器合成,和 `img { mix-blend-mode }` 那种 duotone 手法同一条路。`--bg` 是已经在
   *  页面上实时生效的变量,不用像皮肤清单的 bootBg 那样在主进程另抄一份。是"洗色调",不是真的
   *  重涂——达不到 md 预览那种逐元素精确着色,但换来了和 light/dark 两档一样的即时生效。
   *  ⚠️ **模式要和文档底色极性配对**:深色档 screen、浅色档 multiply,反了就变成"染文字、
   *     不染底"。整段判据(含实测数字)在 styles.css 那处,探针是
   *     e2e/labs/_preview-tint-diag.mjs。这一条 2026-09-17 连栽三版,全栽在这上头。
   *
   *  第五档 'native'(2026-10-28):「这份 html 在浏览器里长什么样就是什么样」—— iframe 的
   *  `color-scheme` 跟 **OS** 的 `prefers-color-scheme` 走(Selena 从不设 nativeTheme.themeSource,
   *  所以渲染层那条媒体查询就是系统的),不叠染色。注意它**不等于**"什么都不写":不写的话
   *  iframe 继承 `:root` 的 color-scheme,那正是 'auto'(跟皮肤)这一档。
   *
   *  这里存的是**默认档**。每个文件还能在预览工具栏上单独覆盖(只存渲染层 localStorage,
   *  见 editor/preview-theme.tsx),覆盖不写进这份状态。 */
  previewTheme: PreviewColorMode
  /** md 预览(右侧面板的 `.editor__mdview`)的默认配色。'skin' = 跟皮肤逐元素着色(原有行为,
   *  缺字段 = 老存档 → 'skin');'light' / 'dark' = 一张和皮肤无关的固定纸面(GitHub 那两套色),
   *  在预览容器上盖 `data-md-theme`、styles.css 在那棵子树里重定义 token。和 previewTheme 一样,
   *  每个文件能在工具栏上单独覆盖(editor/preview-theme.tsx)。 */
  mdPreviewTheme: MdPreviewMode
  /** 风格包(skin,见 设计文档)。缺字段 = 老存档 → DEFAULT_SKIN_ID。落成
   *  `<html data-skin>`,和 `theme` 是两条独立的轴(skin 目前不吸收明暗,§15 ⑩ 已推迟)。 */
  skinId?: SkinId
  /** Background wallpaper: content-id (`<sha256>.<ext>`) of a stored image, or '' = none.
   *  Resolved via selena-img: and painted behind the (translucent) panes. */
  backgroundImageId: string
  /** Wallpaper transparency 0–100 (higher = fainter; drives the scrim veil over the
   *  image). Default 50. Ignored when backgroundImageId is empty. */
  backgroundTransparency: number
  /**
   * @deprecated 已迁到 main 的 sidecar(userData/memory.json,见 main/memory.ts)。
   *
   * 为什么搬走:写入端现在不止渲染层 —— 她的 `remember` 工具和反馈信号都由**主进程**写,而这个
   * blob 的唯一入口是渲染层的 `store:save`(整块覆写),main 写进来会被下一次覆写抹掉。
   *
   * 字段保留是为了那一次性迁移(`initMemory()` 在启动期、建窗口之前搬走);此后渲染层不再写它,
   * 所以下一次保存就会变成空数组。别再往这里加东西。
   */
  memory?: MemoryItem[]
  /** In-app notification center feed (butler), newest first, capped. */
  notifications: AppNotification[]
  /** User overrides for rebindable shortcuts (action → recorded signature, `''` = 清空了).
   *  Only overrides are stored; absent actions use defaultKeybindings(). */
  keybindings: Partial<Record<KeybindAction, string>>
  /** Preset tags for auto-classifying daily-workspace conversations (设置→预设标签).
   *  User-editable; the classifier picks only from this list. */
  presetTags: string[]
  /**
   * 待办的**语义自动标签**开不开(设置→待办)。默认 **true**。
   *
   * ⚠️ 和上面的 `presetTags` **不是同一件事**,别在 UI 上把它们并成一组:那一份是**会话**的
   * 预设词表(日常工作台的对话按它归类);待办这条链路刻意不读它(词表是照会话写的,对一池子
   * 工作会议只会硬凑废词,见 设计文档 §5.5)。
   *
   * 落在这儿(而不是 tasks.json)是因为它是**偏好**不是待办数据:tasks.json 那份要跟外部日历同步
   * 做三方合并(`main/tasks.ts` 的 `iChangedWorkflow` 那段),往里加一个纯开关只是白担一次
   * 合并风险。主进程读它的先例是 `leaderEnabled`。
   *
   * 关掉 = `sweepAutoTags()` 当场返回 0,**订阅不撤**(改完不用重启就生效);已经猜出来的
   * `autoTags` 留在原地不删 —— 那是既有的判断结果,关一个开关不该顺手毁数据。
   */
  taskAutoTag?: boolean
  /** Whether the daily welcome-screen suggestions may use coarse IP-based location +
   *  weather (privacy toggle, default ON). When off, generation uses only date/weekday.
   *  (The generated chips themselves are cached in a main-only sidecar, not here — the
   *  renderer round-trips this whole blob and would otherwise clobber that cache.) */
  allowLocationWeather?: boolean
  /** Manually pinned city for today's weather (设置→每日灵感). When set, weather uses this
   *  city directly — no IP geolocation — so a VPN can't shift the detected location. Null /
   *  absent = auto-detect by network. `code` is a 中国天气网 weather code (see cn-cities). */
  weatherCity?: { name: string; code: string } | null
  /** 新建项目卡(H4i)「本机 create」分支的默认存放目录(设置→通用)。绝对路径字符串,
   *  null / 缺字段 = 没配,走老路(建在 Selena 自己的 managedRoot 里)。那张卡里还能
   *  再单独挑一次,只是省得每次都挑同一个地方。不校验路径是否还存在 —— 用到的那一刻
   *  main 侧会自己 realpathSync,挪了/删了照现有「建不出来」的错误路径显示,不在这儿假装能测。 */
  defaultProjectDir?: string | null
  /** 秘书面板的吊挂装饰(吊法 + 落下来的动作)。旧的持久化状态里没有这个字段,
   *  读回来按 DEFAULT_HANGER 算。 */
  butlerHanger?: HangerChoice
  /**
   * 标签编号(⌘1-9 / ⌥1-9 / ⌘⌥1-9 的那个号)要不要一直显示。
   *
   * 默认 false = **按住修饰键才浮现**:平时标签一个像素都不占,按住 ⌘ 的那一刻只有对话
   * 那条亮起来 —— 顺带就学会了哪个键管哪条。打开则常驻(安静的灰,不带键帽底),代价是
   * 每个标签多吃 21px、窗口一窄名字先被挤没。
   */
  showTabNumbers?: boolean
  /** 两条标签条(对话 / 右侧面板)长什么样。缺字段 = 老存档 → DEFAULT_TAB_STYLE。 */
  tabStyle?: TabStyle
  /** 转场动效的强度。缺字段 = 老存档 → DEFAULT_MOTION。 */
  motion?: MotionChoice
  /**
   * 会话区背景的**氛围装饰层**开不开。落成 `:root[data-deco]`(`'on'` / `'off'`)。
   *
   * 默认 **false = 关**。这一条和 `motion` 是两回事,别合并:`motion` 管的是"操作的
   * 反馈动画"(转场、开合),关掉是**降级**;这一条管的是"没人操作时背景自己在动"的
   * 纯装饰,它默认就不该开 —— 青绿皮的比稿页那节自己写的原话是
   * "长时间盯着写代码,背景有东西在动是干扰,不是氛围"。
   *
   * ⚠️ **目前只有青绿皮有东西挂在这个开关上**(「环境动效」,见青绿皮插件的 CSS)。
   * selena / 点阵皮两皮打开它什么都不会发生 —— 设置项的 hint 里如实写了这句话,不要
   * 因为"看着像个通用开关"就默认它对所有皮生效。
   */
  ambientDeco?: boolean
  /**
   * 前缀键之后按哪一记(action → 那记**裸键**)。只存**覆盖**,与 keybindings 同一条纪律。
   *
   * 为什么是独立字段而不是把两段塞进一个签名字符串(`'meta+k w'`):一个 action 只有一个
   * 签名字段,两段式会让「给 ⌘W 加上 ⌥M W」等于**拿掉 ⌘W**。而且旧版本读到那种签名时
   * `isValidKeySignature` 判假 → coerceKeybindings **静默丢掉用户的直接键位**(panels.ts
   * 顶上反复警告的正是这个失效模式)。独立字段则是老版本压根不认识、原样跳过。
   *
   * `''` 是有意义的值 = 用户把这条清空了(「我不要这个后续键,让它空出来给别的」)。
   * 见 shared/leader.ts 的 coerceLeaderKeys。
   */
  leaderKeys?: Partial<Record<KeybindAction, string>>
  /**
   * 前缀键整个功能开不开。默认 **true**。
   *
   * 关掉 = 前缀键那一记完全不做事(主进程连拦都不拦),不是「进等待态但不弹面板」——
   * 后者用户看不见就按不出来,等于坏的。
   *
   * 落在这儿(而不是 localStorage)是因为**主进程要读它**:它决定 routeShortcut 拦不拦
   * 那一记 ⌥M(mac 默认;它是可改的,主进程读的是 keybindings.leader 而不是一个写死的键)。
   * 面板的停顿时长与位置是纯 UI 偏好,那两个才在 localStorage 里。
   */
  leaderEnabled?: boolean
  /**
   * **M-x 的命令历史**,最近用过的在最前(见 renderer/emacs/command-match.ts)。
   *
   * emacs 的 `M-x` 按使用频率排,而那是它好不好用的分水岭 —— 一个四十条起步、以后只会更长
   * 的列表,每次都从头找的话没人会用第二次。
   *
   * 落在这儿(而不是 localStorage)是因为它是**用户数据**,跨窗口跨重启都该在;
   * localStorage 那一档在本仓是给纯渲染层偏好用的(面板宽度、提示面板停顿时长之类)。
   *
   * ⚠️ 里面可能有**早就删掉的命令 id**(改过版本之后)。读的时候一律过
   * `coerceRecentCommands` 丢掉不认识的 —— 留着它们会让面板排序里出现幽灵条目。
   */
  recentCommands?: string[]
  /**
   * **输入框 `/` 菜单的使用历史**,最近用过的在最前(见 renderer/slash-match.ts)。
   *
   * 和 `recentCommands` 分开两个字段,不合并:两者的**取值域不同** —— M-x 那份是本仓自己
   * 登记的 `CommandId`(有权威表,读的时候拿它筛掉幽灵条目),这一份是**引擎报上来的**
   * 命令名,随技能增删而变,渲染层压根没有那张表。合成一张的话,`coerceRecentCommands`
   * 会把所有斜杠命令当成"不认识的 id"全部丢掉 —— 而那是静默的。
   *
   * 全局一份、**不按项目分格** —— 同 `recentCommands`/`macros` 那条:命令是操作习惯,
   * 不是项目数据。(注意这和下面的 `recentFiles` 相反,那个必须分格。)
   */
  recentSlash?: string[]
  /**
   * **输入框 `/` 菜单里,每条命令被用过几次**(见 renderer/slash-match.ts 的 `hotSlashNames`)。
   *
   * 和上面那张最近表**刻意分成两份**,虽然它们记的是同一批动作:
   *  · `recentSlash`(顺序)回答「刚才在干什么」—— 菜单排序吃它,和 `@`、M-x 一条规矩;
   *  · 这一份(次数)回答「你**常用**哪几条」—— 火苗记号吃它。
   * 用户 2026-09-17 的原话:「挂火苗的应该是高频使用的,不是最近使用的」。一张表答不了两个
   * 问题:LRU 里的第一名可能是昨天偶然用过一次的命令,给它挂火苗就是在说谎。
   *
   * 同样全局一份、不按项目分格。
   */
  slashUseCount?: Record<string, number>
  /**
   * 起过名的**键盘宏**(见 renderer/emacs/kbd-macro.ts)。
   *
   * 全局一份、不按项目分格 —— 宏是操作习惯,不是项目数据。
   *
   * ⚠️ 里面可能有**早就删掉的命令 id**(改过版本之后)。`coerceMacros` 遇到一步不认识就
   * **整条丢掉**,不是跳过那一步 —— 少一步的宏跑出来和用户当初录的不是同一件事,
   * 而它会安安静静跑完。
   */
  macros?: unknown[]
  /**
   * **minibuffer 的历史环**(见 renderer/emacs/minibuffer.ts)。`historyKey` → 最近输过的在最前。
   *
   * 落在这儿(而不是 localStorage)的理由同 recentCommands:它是跨窗口跨重启的用户数据。
   * 读的时候一律过 `coerceHistories` —— 环的键是调用方拼出来的字符串,存档里可能留着
   * 早就不存在的那类提示。
   */
  minibufferHistory?: Record<string, string[]>
  /**
   * **最近碰过哪些文件**(见 renderer/frecency.ts),给 `⌥M p f` 的「新文件」/「最近打开」
   * 两档当候选。两张表都是 `projectId` → 最近的在最前。
   *
   *   · `written` —— **她新建**的文件。读的时候按 1 小时滑动窗口筛,所以这里存的可能
   *     已经过期了;不清理是有意的,清理要么起定时器要么在存档里写一次,都不划算。
   *   · `opened` —— **用户自己打开**过的文件(LRU)。agent 自己 Read 过的**不算**——
   *     那是她的工作痕迹,不是你的意图,混进来会把面板冲成一份工具日志。
   *
   * ⚠️ **必须按项目分格**,与 recentCommands / macros 那几条相反:命令和宏是操作习惯,
   * 文件路径不是 —— 不分格的话 A 项目的 `src/App.tsx` 会排进 B 项目的候选里。
   *
   * ⚠️ 里面存的是**项目相对路径**。绝对路径 `coerceRecentFiles` 会丢掉 —— 它在面板里
   * 就是一条点了打不开的行。
   */
  recentFiles?: { opened?: unknown; written?: unknown }
  /** **书签**(见 renderer/bookmarks.ts),`projectId` → 最近记的在最前。读的时候过 `coerceBookmarks`。 */
  bookmarks?: Record<string, unknown>
  /** 在哪个项目上亲手关掉过哪些插件面板(见 renderer/plugin-tabs.ts),`projectId` → 标签 id。读的时候过 `coerceClosedPanels`。 */
  closedPanels?: Record<string, unknown>
}

/**
 * 一个 tab 的聊天记录(渲染层自己的 ChatItem[] 形状,这里不透明 —— 纯可克隆值)。存下来是为了
 * 恢复的对话**看得见**历史,而不只是悄悄续上 SDK 上下文。空数组 = 还没有记录。
 *
 * 不在 `PersistedTab` 里:它住在 `userData/tab-cold/` 下每 tab 一个文件(main/tab-cold.ts),
 * selena-state.json 只放设置和 tab 元数据。2026-12-15 拆出来之前它占了那份文件 15.4MB / 20.7MB,
 * 每切一次 tab 都整份过一遍 IPC + 写盘。旧格式靠 scripts/migrate-state-split.mjs 一次性迁移。
 */
export type ColdLog = unknown[]

/** `store.load` 回给渲染层的那一份:tab 带上各自的聊天记录(主进程从 tab-cold/ 拼回来)。 */
export type LoadedTab = PersistedTab & { log: ColdLog }
export type LoadedState = Omit<PersistedState, 'tabs'> & { tabs: LoadedTab[] }

/**
 * `store.save` 的第二个参数:**这次变了的**那几条聊天记录。和 state 同一条 IPC 消息到达 ——
 * 主进程 `noteStateSaved()` 的水位线假设"这一刻冷底稿和渲染层一致",日志要是另走一条去抖的
 * 消息,那个假设就破了(见 fanout.ts)。只认 `state.tabs` 里有的 id。
 */
export interface TabLogDelta {
  id: string
  log: ColdLog
}
