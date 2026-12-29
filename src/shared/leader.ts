// 前缀键(leader)的**全部判断** —— 纯函数,没有定时器、没有 IPC、不碰 Electron。
//
// emacs which-key 那一套:按一下 ⌥M 进入等待态,面板列出这一层能按什么;按下去要么**执行**
// (叶子),要么**下沉一层**(组,面板上写成 `+面板` 那样);Esc 取消。
//
// ⚠️ 本文件里写的 ⌥M 都只是**默认值**(mac 上 = emacs 的 `M-m`,2026-08-15 从 ⌘M 挪过来的;
//    非 mac 是 ⌃M)。前缀键是 `leader` 这个普通动作,用户在设置→快捷键里能录成任何一记 ——
//    这台状态机压根不知道自己被哪个键唤醒,它只从「已经进了等待态」那一刻开始数。
//    所以下面所有 `⌥M x y` 的写法读作「前缀键之后按 x 再按 y」。
//
// 可变状态和副作用在 main/leader.ts,那边只管「此刻在等待态的哪一层、什么时候推给渲染层」。
//
// 为什么判断要单独拆出来:主进程数键盘这一路**没有 e2e** —— CDP / Playwright 派发的按键
// 不经过 before-input-event(整套 e2e 里一条快捷键都跑不到,只能用 sendInputEvent)。
// 所以这台状态机唯一能被自动化守住的方式,就是把它写成不需要 Electron 就能跑的纯函数。
// 闸在 shared/leader.test.ts。
//
// ── 一个动作的前缀路径长什么样 ───────────────────────────────────────────────
// `leaderKeys[action]` 是一条**空格分隔的路径**,每一段是一个完整签名:
//
//     'w t'          ⌥M 之后按 w,再按 t
//     'w ctrl+d'     后续键可以带修饰键(emacs 里的 C-d)
//     'w shift+t'    也可以带 shift(emacs 显示成大写 T)
//     't num'        num 是「1-9 整族」那个 token,和 family 签名里的是同一个
//
// 组不单独存 —— 它是**从路径里长出来的**:只要有两条路径共享同一个前缀,那个前缀就是组。
// 组的**名字**在下面的 LEADER_GROUPS 里(人起的名字推不出来)。这样加一条绑定只改一处,
// 不会出现「树上有这个节点但组表里没有它」的半拉状态。
//
// ── 为什么后续键是**独立字段**而不是塞进签名(`'meta+k w t'`)──────────────────
// 一个 action 只有一个签名字段。塞进去意味着「给 ⌘W 配上 ⌥M t w」等于**拿掉 ⌘W**,而这两个
// 该并存。更要命的是向后兼容:旧版本读到那种签名时 isValidKeySignature 判假 →
// coerceKeybindings **静默丢掉用户的直接键位**(panels.ts 顶上反复警告的失效模式)。
// 独立字段则是老版本压根不认识 leaderKeys 这个键、原样跳过,直接键一根毫毛不动。

import type { ConcreteLayerId } from './layers'
import { LAYOUTS } from './layouts'
import { PANELS } from './panels'
import { isMinibufferAction, KEYBIND_ACTIONS, KEYBIND_KINDS, signaturesConflict, type KeybindAction } from './store'
// 依赖方向:leader → key-aliases → commands → keybinds → {panels, store},没有环 —— 那几个都不认识 leader。
import { PATH_ALIASES, aliasLayers, pathLayersOf, pickByLayer, type KeyCandidate, type PathAlias } from './key-aliases'
import { STAY_AFTER, resolveTransientKey, type TransientId } from './transient'

// ── ⌥M 之外的根:`C-x`、`C-h`、`C-c`、`M-g`、`M-s` ──────────────────────────────
//
// 加根而不是在 ⌥M 底下再开一组,是因为它们在 emacs 里**本来就是另外几棵树** ——
// `C-x C-f` 是一记完整的和弦,写成 `⌥M x C-f` 就不是那条键位了,肌肉记忆一个字都对不上。
//
// ⚠️ 根**不可改绑**,和 CLOSE_WINDOW_SIGNATURE 同一档待遇。理由不是懒:
// 让它可改绑意味着设置页要多出「前缀根」这个概念,而且录制器得对每一记 ⌃字母 做冲突
// 检查(根一旦立起来,它下面整棵子树的入口就跟着搬家)。`C-x` 是 emacs 的常量,
// 把它当常量处理比给它一格谁都不会去动的设置项诚实。

export interface LeaderRoot {
  /** 唤醒它的那一记键(完整签名)。 */
  sig: string
  /**
   * **最里面那一层**是这几个之一时不接管这一记 —— 原样放给它。
   *
   * ⌥M 没有这一格(它是 `M-m`,没人会在终端里按),`C-x` 必须有:nano 的退出就是 `C-x`,
   * 终端里吞掉它等于让人退不出编辑器。这正是 layers.ts 里「终端一个父都不认」那条纪律
   * 的同一件事 —— 只是前缀根不走 keymap 那条路,得自己声明一次。
   *
   * magit 让的是另一件事:它自己就有 C-x o / C-x k / C-x C-s 那一套(shared/magit/keys.ts)。
   * 它不认的那几串(C-x C-f …)会原样交回来,在这同一棵树上接着走(见 shortcut-router.ts 的
   * leaderWalk),所以让路不会让任何一条命令按不到。
   *
   * ⚠️ 只看最里面那一层,不看整个栈:magit 上面开着 M-x 时,键归 M-x。
   */
  yieldTo: readonly ConcreteLayerId[]
  /** 只在 mac 上是根。别的平台上 ⌃C 就是复制,立成前缀等于复制不了。 */
  macOnly?: true
}

export const LEADER_ROOTS: readonly LeaderRoot[] = [
  { sig: 'ctrl+x', yieldTo: ['terminal', 'magit'] },
  { sig: 'ctrl+h', yieldTo: ['terminal', 'magit'] },
  // helm 的 ⌃C ⌃E 是批量编辑,批量编辑里的 ⌃C ⌃C 是写回 —— 那两块各有自己的一组 ⌃C。
  { sig: 'ctrl+c', yieldTo: ['terminal', 'magit', 'helm', 'agedit'], macOnly: true },
  { sig: 'alt+g', yieldTo: ['terminal', 'magit'] },
  { sig: 'alt+s', yieldTo: ['terminal', 'magit'] }
]

/** 这记签名是某个前缀根吗。只认写法,不管平台(那一问见 reachableHere)。 */
export function isLeaderRootSig(sig: string | undefined): boolean {
  return sig !== undefined && LEADER_ROOTS.some((r) => r.sig === sig)
}

/** 这个平台上按得出这条路径吗 —— 根不在这个平台上开的(⌃C),它底下的都按不出来,界面上也别列。 */
export function reachableHere(path: string, mac: boolean): boolean {
  return mac || !LEADER_ROOTS.some((r) => r.macOnly && r.sig === leaderSteps(path)[0])
}

/** 这一记此刻开得出哪棵根的树。根让给别人的那几层只问**最里面那一层**(magit 上面开着 M-x 时归 M-x)。 */
export function leaderRootAt(sig: string, layers: readonly ConcreteLayerId[], mac: boolean): LeaderRoot | undefined {
  return LEADER_ROOTS.find((r) => r.sig === sig && (mac || !r.macOnly) && !r.yieldTo.includes(layers[layers.length - 1]))
}

/**
 * 面包屑该怎么画:`head` 是抬头那记键的**完整签名**(走 formatSignature),`rest` 是它
 * 后面的一段段(走 formatLeaderStep)。
 *
 * 为什么要这么一个函数:等待态的 `path` 里**带着根**(`['ctrl+x']`)—— 那是状态机查表要用的
 * (leaderLevel 得知道自己在 `C-x` 那一层)。但画出来不能是「⌥M ⌃X」,那是两个入口叠在一起,
 * 读者会以为真要先按 ⌥M。所以画的时候把根提成抬头,而**判断只有这一处**。
 */
export function leaderCrumbs(
  prefix: string,
  path: readonly string[]
): { head: string; rest: readonly string[] } {
  if (isLeaderRootSig(path[0])) return { head: path[0], rest: path.slice(1) }
  return { head: prefix, rest: path }
}

/**
 * 路径里**一段**的合法形状:可选修饰键 + 一个普通键(或 `num` 这个 token)。
 *
 * 比直接键多收 空格 / Tab / 方向键:前缀键按过之后它们不再是「打一个空格」「挪一格」,而
 * emacs 与 spacemacs 的前缀树里它们是常客(`C-x <left>`、`SPC SPC`、`SPC TAB`)。
 * 修饰键**允许**带 —— which-key 里 `C-d`、`C-v` 是常客,而且分组一深,单层的裸键位就不够分了。
 * `?` `+` `{` `}` 写成 `shift+/` `shift+=` `shift+[` `shift+]`:keySignature 从物理键位取键,
 * 上档字符本身不会出现在签名里。
 *
 * ⚠️ **回车、退格、Esc 不收**:Esc 是取消、退格是退一层(resolveLeaderKey 的 ②/②b,都排在查表
 *    前面),录进来就是一条永远按不到的路径;回车是录制器里「保存」那一记。
 */
const LEADER_STEP_RE =
  /^(meta\+)?(ctrl\+)?(alt\+)?(shift\+)?([a-z0-9]|[`\-=[\]\\;',./]|space|tab|arrow(left|right|up|down)|num)$/

/** 路径里的一段合法吗? */
export function isValidLeaderStep(step: string): boolean {
  return LEADER_STEP_RE.test(step)
}

/** 整条路径(空格分隔)合法吗?空串 = 「这个动作不进前缀空间」,也算合法。 */
export function isValidLeaderPath(path: string): boolean {
  if (path === '') return true
  const steps = path.split(' ')
  return steps.length > 0 && steps.every((s) => s !== '' && isValidLeaderStep(s))
}

/** 拆成一段段。空串给空数组。 */
export const leaderSteps = (path: string): string[] => (path === '' ? [] : path.split(' '))

/**
 * 这个动作能不能进前缀空间?
 *
 * ── 2026-08-14:context 类**放开了**,但那条禁令背后的危险一点没变 ──────────────
 *
 * 原文写的是「context 类不能,这是硬规则不是暂时的」,理由是:它们的语义是「只在自己那块
 * 界面里生效」(输入框里的 Enter、代码编辑器里的 ⌘S),而**前缀态住在主进程,主进程分不清
 * 此刻焦点在哪块 DOM 里** —— 让 `⌥M f s` 在秘书对话框里触发「保存文件」,是比没有这个键
 * 更坏的事。
 *
 * 那句话没有说错,它只是描述了一个**当时还没解决的问题**。现在解决了:渲染层把「此刻活着的
 * keymap 层」报给主进程(`window.api.shortcuts.setLayers`),主进程按层解析每一记按键
 * (shared/keymap.ts 的 resolveKey / isCommandActive)。于是那句警告变成了这条纪律:
 *
 *   ⚠️ **层栈必须准确。** 一块面板拿到焦点却没报自己那一层,它的局部命令就按不动(表现是
 *      "这个键有时候不好使");反过来,失去焦点却没撤下自己那一层,就正好复现原文警告的那
 *      一幕 —— 一条只该在编辑器里生效的键在别处也触发了。
 *
 * 层栈是**尽力而为**的(丢了就退化成 `['global']`,等同分层之前)。按到一条此刻的层里用不上
 * 的命令时不发、也不装作没绑,而是说清楚它在哪儿能用(resolveLeaderKey 的 `elsewhere`)。
 *
 * 「保存文件」是个例外:走前缀路径时它**哪儿都按得动**(key-aliases.ts 的 PATH_LAYERS)——
 * 存的恒是当前项目开着的那个文件,人在哪儿都答得上来。
 *
 * 前缀键自己当然仍然不行:它已经是那一记了。
 *
 * ── 渲染层就地执行的那些(`renderer-local`)也进得来 ──────────────────────────
 * 曾经挡在 ⌥M 那棵树外面,理由是「多按一记前缀,比直接键慢」。对移动光标那一族这话没错,所以它们出厂
 * 不给路径;可 Spacemacs 的 `SPC x`(改字)、`SPC ;`(注释)、`SPC u`(参数)本来就长在 SPC 底下,
 * 手指记的就是那几串。给不给路径是键位表的事,这里不替它挡。
 *
 * 底栏输入框自己的那几条不行:底栏开着的时候没有前缀态可进,录下来是一条永远按不出来的键。
 */
export function isLeaderEligible(action: KeybindAction): boolean {
  return action !== 'leader' && !isMinibufferAction(action)
}

/**
 * 组的名字。键是**路径前缀**(空格分隔),值是面板上显示的那个词。
 *
 * 只放名字,不放结构 —— 结构从 DEFAULT_LEADER_KEYS 的路径里长出来(见文件头)。没在这里
 * 登记的组会以它的键本身作名字兜底,不会消失。
 */
export const LEADER_GROUPS: Record<string, string> = {
  w: '面板',
  t: '对话标签',
  // 2026-09-29 新开。`w`(面板)管的是**面板本身**——四块的显隐、三档布局预设、铺满;
  // `v` 管的是**右侧面板里的标签**。这条边界说得清,所以它们是两个组而不是一个。
  //
  // ⚠️ 为什么不是 `r`(right 的首字母,助记最顺的那个):`r` 照 Spacemacs 是「找回」。
  //    `v` = view,顶层空着。
  v: '右侧标签',
  // Spacemacs 的 `SPC b`(buffer):对话标签和右侧标签在这一组里不分家,按焦点在哪一边算。
  // 两边各自的全套还在 `t` / `v`。
  b: '标签',
  p: '项目',
  // ⌃X 底下的四个组,字母是 emacs 自己的(project.el / 书签和寄存器 / tab-bar / vc)。
  'ctrl+x p': '项目',
  'ctrl+x r': '书签',
  'ctrl+x t': '对话标签',
  'ctrl+x v': '版本',
  // Spacemacs 的 `SPC l`(layouts)—— 一套打开着的标签就是一个项目。
  l: '切项目',
  j: '跳到',
  s: '搜索',
  // Spacemacs 的 `SPC x`(text):改手上这段字。选中了管选中的,没选中的各按自己的规矩。
  x: '文字',
  'x a': '对齐',
  'x d': '删空白',
  'x i': '命名写法',
  'x l': '整行',
  'x t': '对调',
  'x w': '词',
  // Spacemacs 的 `SPC r`(registers / rings / resume):刚才那块列表、走过的位置。
  r: '找回',
  e: '诊断',
  g: '代码库',
  m: '模型',
  // 三种东西住在一起:这条对话里的消息(c = chat)、Spacemacs `SPC c` 的跑命令和停命令
  // (c = compile)、终端的拷贝模式。
  c: '对话与命令',
  // `SPC $` 是 Spacemacs 放 AI 的那一格(`SPC $ d i` 插入 @引用)。只收了这一条,照原样的路径放着。
  'shift+4': 'AI',
  'shift+4 d': '加进输入框',
  // 2026-08-14 新增:分层之后「保存文件」进得了前缀树,`f` 才够格当组(见 DEFAULT_LEADER_KEYS)。
  f: '文件',
  'f y': '复制路径',
  k: '键盘宏',
  // Spacemacs 的 `SPC T`(UI toggles / themes):换整套外观。
  'shift+t': '风格',
  // Spacemacs 的 `SPC z`(zoom):字号和整个界面的大小。
  z: '缩放',
  // 2026-12-19:待办(`a a` 记待办 / `a j` 跳到待办)。a = agenda,理由见 DEFAULT_LEADER_KEYS 那段。
  a: '待办',
  // `SPC a o C …`(org-clock)的全路径。
  'a o': 'Org',
  'a o shift+c': '计时',
  // 2026-08-16:`h` 从叶子升成组(describe-key + describe-bindings),对上 emacs 的 `C-h`。
  h: '帮助',
  'h d': '说明'
}

/**
 * 默认的前缀树。**人手写死,不从直接键运行时派生。**
 *
 * 为什么不派生:⌘T(新建对话)与 ⌘⌥T(项目工具条)都会派生出 `t`,任何自动裁决规则
 * (比如「表里排前面的赢」)都是**看不见的**;更糟的是用户一改直接键,他的前缀键会跟着
 * **悄悄搬家** —— 一个会自己换位置的键位比没有还差。
 *
 * 分组按**对象**分(面板 / 对话标签 / 项目 / 文件),不按动作类型:顶层只剩六项,一眼看得完;
 * 以后加东西往对应组里塞就行,不用去抢顶层那几个字母。
 *
 * ⚠️ which-key 语义下**一个键要么是组要么是叶子,不能兼任** —— 所以顶层的 `w` 是面板组,
 * 「关闭对话」只能落在 `t w`,不能再占一个顶层的 `w`。这条由 leader.test.ts 守着。
 *
 * 四块面板那几条写在 PANELS 表里(加一块面板只改那张表,见 panels.ts 顶上的派生清单⑥)。
 */
export const DEFAULT_LEADER_KEYS: Partial<Record<KeybindAction, string>> = {
  // 面板组:t(top) / b(bottom) / l(left) / r(right),和它们的 ⌘⌥ 直接键同一个助记。
  ...Object.fromEntries(PANELS.map((p) => [p.action, p.leaderKey])),
  // 布局预设(专注 / 开发 / 全开)—— 和四块面板**同组**,因为它们操作的是同一个对象:
  // 一记摆好四块,而不是一块一块按。f = focus / d = dev / a = all,组内空着的字母里
  // 挑的三个说得出口的(t/b/l/r 给了面板;`num` 2026-09-29 空了出来 —— 右侧标签整族搬去了
  // `v`,见下面那段)。「开发」是大写的 `D`:小写的 `w d` 照 Spacemacs 是收起当前这一块。
  //
  // ⚠️ backlog 里写的直接键 `⌘1/2/3` **做不了**:⌘1-9 / ⌥1-9 / ⌘⌥1-9 这三族数字键已经
  //    整族分给了三条标签条(见 store.ts 的 TAB_NUM_FAMILIES),抢一记等于在那一族里挖个洞。
  //    所以预设默认只有前缀键,没有直接键 —— 想要的话设置→快捷键里自己录一个。
  ...Object.fromEntries(LAYOUTS.map((l) => [l.action, l.leaderKey])),
  // 撤回上一次面板变动(Spacemacs 的 `SPC w u`)。同组的 `w w` / `w d` / `w m`(换一块 / 收起 /
  // 占满)是 ⌃X O / 0 / 1 的第二条路径,在 key-aliases.ts。助理面板没有前缀路径:它有 ⌘.,而
  // `m` 在 Spacemacs 里是最大化。
  'layout-undo': 'w u',
  // 回到上一块待过的(Spacemacs 的 `SPC w TAB`),和按屏幕上的位置往四个方向走(`SPC w` 加方向键)。
  // 同一组的 h / j / k 在附加路径里;l 不是「往右」,它是左边那块面板的开关(和 t / b / r 一族)。
  'last-panel': 'w tab',
  'panel-left': 'w arrowleft',
  'panel-down': 'w arrowdown',
  'panel-up': 'w arrowup',
  'panel-right': 'w arrowright',
  // 数字直接到第几块(Spacemacs 的 `SPC 1`–`9`),次序和 `w w` 转的是同一圈。
  'select-panel': 'num',
  // 右侧面板铺满 —— **`w z`,z = zoom**。macOS 的「窗口 → 缩放」用的就是这个词,而它
  // 干的正是这件事(把窗口撑到可用区域,不是 fullscreen)。和 `w m` 不是一条:那条看光标在
  // 哪一块,这条不管光标在哪儿都是右侧。
  // ⚠️ 不叫 `w r`(那是右侧面板开关)也不做成 `w r` 的子组:`w r` 必须保持是叶子,
  //    做成组之后 ⌥M w r 就不再能直接开合右侧面板了。
  // ⚠️ 2026-09-29 右侧**标签**整族搬去 `v` 组之后,这一条**留在 `w`**:它管的是右侧面板
  //    多大,不是面板里有哪几个标签 —— 和四块面板开关、三档布局是同一个对象。
  'maximize-preview': 'w z',
  // 光标所在那一栏的宽和高 —— 键照 Spacemacs 的 `SPC w [` `]` `{` `}`。按完留在连按态里
  // (transient.ts):接着只按 [ ] { } 就行,不用每次从 ⌥M 起。
  'pane-narrower': 'w [',
  'pane-wider': 'w ]',
  'pane-shorter': 'w shift+[',
  'pane-taller': 'w shift+]',
  // 文档全屏 —— **`w o`,o = only**(vim 的 `:only` / emacs `C-x 1` 那个意思:只留这一个)。
  // 组内 t/b/l/r/f/d/a/m/z 都占了;它和 `w z` 同组,因为管的都是"右侧那块多大"。
  'doc-fullscreen': 'w o',
  // ── 右侧标签组 `v` ────────────────────────────────────────────────────────
  // 2026-09-29:这一族从「只有一条 `w num` 寄在面板组里」变成和 `t`(对话标签)**逐条对称**
  // 的一个组。直接键有 ⌃⇧W / ⌃⇧T,前缀树这边不跟上的话,同一件事会有两套说不通的分法。
  //
  // 组内字母**逐个抄 `t` 组**:num 选 / w 关 / u 撤销 / n 新建 / l 右 / h 左。抄是目的本身 ——
  // 按 `⌥M t` 和按 `⌥M v` 之后见到的是同一张表,那才叫对称;在这儿另发明一套助记,等于让
  // 人为同一件事记两遍。
  //
  // ⚠️ **`select-right-tab` 是从 `w num` 搬过来的**,这是一次用户可见的搬家(手上那记
  //    `⌥M w 数字` 要改成 `⌥M v 数字`)。为什么不留在原地:`DEFAULT_LEADER_KEYS` 是
  //    `Record<action, string>`,一个动作只能挂一条路径,两边都挂做不到;而"选在面板组、
  //    关在标签组"比现在还乱。搬家的代价一次付清,分岔的代价要付一辈子。
  // ⚠️ **`w w` 不是备选**(哪怕当初不搬家也不用它):`t w` 已经是"关标签",而
  //    `close-project` 当年刻意取 `p d` 而不是 `p w`,理由就写在下面那条 —— 两个"关"用
  //    同一个字母,是迟早要按错的一对。
  'select-right-tab': 'v num',
  'close-right-tab': 'v w',
  'reopen-right-tab': 'v u',
  'new-right-tab': 'v n',
  'next-right-tab': 'v l',
  'prev-right-tab': 'v h',
  // 对话标签组。
  'new-tab': 't n',
  'close-tab': 't w',
  'select-tab': 't num',
  // 相邻步进与撤销关闭(2026-08-16 三条一起补)。助记刻意不取 emacs ——
  // 这一组管的是**标签**这个界面概念,emacs 里根本没有对应物(它那边是 buffer 与窗口)。
  //  · `t l` / `t h` —— 取的是 vim 的左右(h 左 l 右),这是横排东西上最少歧义的一对;
  //    刻意不用 `t n` / `t p`(next/prev),`t n` 已经归「新建」了,而那才是手指最先想到的。
  //  · `t u` —— undo。和 `t w`(关闭)紧挨着,正好是"关错了"那一刻的下一记。
  'next-tab': 't l',
  'prev-tab': 't h',
  'reopen-tab': 't u',
  // 标签连按态的入口:进去之后 [ ] 换、d 关、u 找回。Spacemacs 的 `.` 就是「进连按态」那一记
  // (`SPC b .` `SPC w .`)。
  'tab-transient': 't .',
  // 回到上一个标签,连着按就是两个来回(Spacemacs 的 `SPC TAB`)。
  'last-tab': 'tab',
  // 项目组。本仓把 spacemacs 的**两个**组合到了这一个里:`SPC p`(projectile,管"在项目
  // 里做事")和 `SPC l`(layouts,管"项目本身的开关与切换")。合得起来是因为 Selena 里
  // 这两件事是同一个东西 —— 一个项目**就是**一套打开的标签,没有"同一个项目的两套布局"。
  // `p p` = **切项目**(含没打开的),取的是 spacemacs 的 `SPC p p`
  // (`projectile-switch-project`)—— 用户按了几年的就是这一记,不能拿来当别的用。
  //
  // ⚠️ 这一格 2026-09-18 之前是 `cycle-project-back`(切回上一个)。`toggle-workspace`
  //   的 `p n` 同日一起**撤掉前缀路径**,两条都只留直接键 ⌘/ 和 ⌘⇧/。撤的理由不是键位
  //   不够用,是**它们不该有第二条路**:相邻步进要按住 ⌘ 连按才快(松开才提交,见
  //   project-switch.ts 那套 Cmd+Tab 式预览),而前缀树天生是"按一记走一步"——
  //   同一个动作从前缀树走一遍,得到的是一个又慢又没有预览的劣化版。
  'switch-project': 'p p',
  'select-project': 'p num',
  // 关闭当前项目 —— spacemacs 的 `SPC l d`(Layouts Transient State 里的 delete)。取 `d`
  // 是用户按了几年的那一记,不取 `w`:`w` 在本仓已经是"关标签"(`t w`),两个"关"用同一个
  // 字母、关掉的东西差一个数量级,是迟早要按错的一对。
  //
  // ⚠️ 这条**只关标签,不动列表** —— 项目还在「+」菜单里,对话也留着。真正不可逆的
  //   「移出列表」(project.remove)**刻意没有键盘入口**:它的误按代价和撤销代价不对称,
  //   只留鼠标那条带代价清单的路。
  'close-project': 'p d',
  // 回到刚才那个项目 —— spacemacs 的 `SPC l <tab>` / `l l`。本仓取 `l`:它正是 spacemacs
  // 那个组的字母本身。
  'last-project': 'p l',
  // 改名 —— spacemacs 的 `SPC l R`(layouts 里的 rename)。⚠️ 那边的 `SPC p R` 是另一回事:
  // 项目内替换(`projectile-replace`);按错了这边只弹一个改名框,动不了任何文件。
  // **本仓第一条带 shift 的前缀路径**(文件头第 23 行那个例子本人),which-key 会把它画成
  // 大写 `R`。取大写而不是 `r`:这一记的助记全在"和 spacemacs 一样"上 —— 换个字母就等于没继承。
  'rename-project': 'p shift+r',
  // 新建项目 / 打开文件夹(2026-10-21)—— 在这之前这两件事只有鼠标入口(标签条「+」菜单)。
  // `n` = new、`o` = open,和标签条「+」菜单里那两行的次序一致。两个字母顶层都没被占
  // (`p` 组今天是 p/num/d/l/shift+r/shift+t/c/u/a/s,没有裸 `n`/`o`)。
  'new-project': 'p n',
  'open-project-folder': 'p o',
  // 跑这个项目的测试 / 构建 / 开发命令。
  //   · `p T` = spacemacs 的 `SPC p T`(projectile-test-project),一字不差。小写的 `p t`
  //     在那边是「在文件树里打开这个项目」,这儿也是。
  //   · `p c` = spacemacs 的 `SPC p c`(projectile-compile-project),一字不差。
  //   · `p u` = spacemacs 的 `SPC p u`(projectile-run-project),一字不差。它是这三条中
  //     **最常按的那一条**。
  'run-test': 'p shift+t',
  'run-build': 'p c',
  'run-dev': 'p u',
  // 实现 ↔ 测试互跳 —— spacemacs 的 `SPC p a`(a = alternate file)。一字不差地继承:
  // `a` 这个字母本身毫无助记可言,它的全部价值就在"手指已经会了"。
  'toggle-impl-test': 'p a',
  // **找文件的两条**(2026-12-25 照原版分开):
  //   · `C-x C-f` = find-file:从手上那个文件所在的目录开始,一级一级走;
  //   · `⌥M p f` = projectile-find-file:在整个项目里按文件名找(原来那块三档面板)。
  // 2026-08-17 到那天之前,`C-x C-f` 挂的是后一条 —— 键是 emacs 的,行为不是。
  //
  // ⚠️ ⌘P(2026-08-17 从 quick-open 上解绑)**没有再分配给别人** —— 空着比塞一个新用途好:
  //    手指还记得它,按下去什么都不发生远好过按下去开出一块没想要的面板。
  'find-file': 'ctrl+x ctrl+f',
  'quick-open': 'p f',
  // 用户自己绑的 helm-ls-git。
  'helm-ls-git': 'ctrl+x ctrl+l',
  // `C-x` 根下的一条 renderer-local 命令。
  //
  // 它是 `set-mark`(⌃⎵)的另一半:一路往下选完发现起点选多了,按它跳到区域另一头改起点。
  // 没有直接键 —— 这一串两记和弦就是它在 emacs 里的样子,再编一个单记键谁都不会按。
  //
  // ⚠️ 它能待在这儿,靠的是 resolveLeaderKey 不把「根之后再按一次根」一律判成取消,动之前先读那处的注释。
  // ⚠️ 它也不会在 ⌥M 顶层冒出来:leaderLevel 里那句 `path.length === 0 && isLeaderRootSig`
  //    把根开头的路径整条挡在 ⌥M 顶层之外(和 quick-open 同一条路)。
  'exchange-point-and-mark': 'ctrl+x ctrl+x',
  // `C-x` 根下另外几条改字的,emacs 里就只有这一条路(注释那条是第二个入口,emacs 的 C-x C-;)。
  'mark-whole-buffer': 'ctrl+x h',
  'delete-blank-lines': 'ctrl+x ctrl+o',
  'transpose-lines': 'ctrl+x ctrl+t',
  // Spacemacs 的 `SPC x t s` / `SPC x t p`。同组的 c w l e 另有直接键或 ⌃X 路径,登记在 key-aliases.ts。
  'transpose-sentences': 'x t s',
  'transpose-paragraphs': 'x t p',
  'upcase-region': 'ctrl+x ctrl+u',
  'comment-line': 'ctrl+x ctrl+;',
  // Spacemacs 的 `SPC x`(text),键一字不差。早就有别的主路径的那几条(⌃X ⌃U、⌥T……)在这底下的第二条路
  // 写在 key-aliases.ts。
  //
  // 那边还有三组没有收:`x g` 要把手上的字发给外面的翻译服务;`x r` 是 Emacs Lisp 正则和 PCRE 互转,这里没有
  // Emacs Lisp 正则;`x j` 两端对齐、居中,都要往行里补空格,markdown 会当成代码块。
  'indent-rigidly': 'x tab',
  'downcase-region': 'x u',
  align: 'x a a',
  'align-current': 'x a c',
  'align-repeat': 'x a r',
  'align-repeat-math-oper': 'x a m',
  'align-repeat-percent': 'x a shift+5',
  'align-repeat-ampersand': 'x a shift+7',
  'align-repeat-left-paren': 'x a shift+9',
  'align-repeat-right-paren': 'x a shift+0',
  'align-repeat-comma': 'x a ,',
  'align-repeat-decimal': 'x a .',
  'align-repeat-colon': 'x a shift+;',
  'align-repeat-semicolon': 'x a ;',
  'align-repeat-equal': 'x a =',
  'align-repeat-left-square-brace': 'x a [',
  'align-repeat-backslash': 'x a \\',
  'align-repeat-right-square-brace': 'x a ]',
  'align-repeat-left-curly-brace': 'x a shift+[',
  'align-repeat-bar': 'x a shift+\\',
  'align-repeat-right-curly-brace': 'x a shift+]',
  'sort-lines-reverse': 'x l shift+s',
  'sort-lines-by-column': 'x l c',
  'sort-lines-by-column-reverse': 'x l shift+c',
  'kill-back-to-indentation': 'x l k',
  'randomize-lines': 'x l r',
  'randomize-words': 'x w r',
  'string-inflection-kebab-case': 'x i -',
  'string-inflection-lower-camelcase': 'x i c',
  'string-inflection-camelcase': 'x i shift+c',
  'string-inflection-underscore': 'x i shift+-',
  'string-inflection-upcase': 'x i shift+u',
  // 后面三条进连按态:i 接着换、j k 接着挪、n 接着拆并。
  'inflection-transient': 'x i i',
  'drag-stuff-transient': 'x .',
  'multi-line-transient': 'x n',
  'drag-stuff-down': 'x shift+j',
  'drag-stuff-up': 'x shift+k',
  // `C-x` 底下 emacs 有、别处没有入口的几条。别的命令挂在 `C-x` 上的第二条路径在 key-aliases.ts。
  'write-file': 'ctrl+x ctrl+w',
  'scratch-eval': 'ctrl+x ctrl+e',
  'bookmark-set': 'ctrl+x r m',
  'bookmark-jump': 'ctrl+x r b',
  'bookmark-list': 'ctrl+x r l',
  // `SPC x` 里和改字无关的几条:链接(link-hint,小写说光标处的,大写说眼前看得见的)、
  // quickrun、查词(osx-dictionary)、单独改一个字符串(string-edit)。
  'link-open': 'x shift+o',
  'link-copy': 'x shift+y',
  'link-open-at-point': 'x o',
  'link-copy-at-point': 'x y',
  'link-open-many': 'x m',
  'link-open-all': 'x shift+a',
  'quickrun': 'x x',
  'look-up-word': 'x w d',
  'string-edit': 'x e',
  'file-history': 'ctrl+x v l',
  'other-panel': 'ctrl+x o',
  'close-panel': 'ctrl+x 0',
  'toggle-maximize': 'ctrl+x 1',
  'open-right-panel': 'ctrl+x 3',
  // 跳转组 —— **把焦点送进某块区域**,纯键盘操作的地基。
  //
  // 它和 `w`(面板)组的区别值得说清楚:`w` 管的是那块面板**显不显示**,`j` 管的是光标
  // **去不去那儿**。开着但焦点不在里面的面板,对键盘用户等于不存在 —— 这正是「命令按得出来
  // 却选不中要操作的那一行」的根子。
  // `j j` = 跳到**屏幕上那个东西**(avy),与下面六条「跳到某块区域」并列在同一组里 ——
  // 它们回答的是同一个问题的两半:去哪块面板 / 去那面板里的哪一行。
  'avy-jump': 'j j',
  // 跳转栈也归 `j` 组 —— 它和上面那些是同一个问题的两半:那些是「去哪儿」,这两条是「回来」。
  // 直接键才是日常入口,前缀路径是给忘了键位的时候用的。
  // ⚠️ 那两个直接键 2026-08-15 换过:原先是 ⌥B / ⌥F(照搬他 emacs 里的 `s-b`/`s-f`,那会儿
  //    他的 ⌥ 是 super),⌥ 接过 Meta 之后它们成了 `M-b`/`M-f`(后退/前进一个词)的地盘,
  //    于是跳转栈挪到 **⌥, / ⌃⌥,** —— emacs 的 `M-,` / `C-M-,`(xref 的后退 / 前进)。
  'jump-back': 'j b',
  // ⚠️ 改 `j` 组时别动它:终端里 ⌃⌥, 归 shell,那儿往前走只有这条路。
  'jump-forward': 'j f',
  // 跳到定义。`d` = definition。和上面两条同在 `j` 组,因为按 ⌥M j 看面板的人要的就是
  // "跳转这一族有哪几件事" —— 跳定义是其中一件,放到别的组里等于藏起来。
  'goto-definition': 'j d',
  // 找引用。`r` = references。同在 `j` 组,理由同上:按 ⌥M j 看面板的人要的是
  // "跳转这一族有哪几件事",这条和跳定义是同一条 LSP 管道的两种请求,不能分家。
  // 这条**同时也有直接键**(`alt+shift+/`,见 store.ts)—— 前缀路径是备用,不是唯一入口。
  'find-references': 'j r',
  // 跳符号(也在 ⌥G i 上)。`s` = symbol。同在 `j` 组,但⚠️ **只有前缀路径,没有直接键**(用户:emacs 里
  // imenu 没有出厂全局键,先不占一个键,用一阵子再看,见 store.ts 的 defaultKeybindings)。
  'goto-symbol': 'j s',
  // 改名。`n` = name。放在 `j` 组是个**将就**,而且要说明白:它不是"跳"那一族的 ——
  // 它会改文件。放这儿只因为按 ⌥M j 的人要找的是"LSP 这一族有哪几件事",而那张面板是
  // 这几条唯一一处被摆在一起的地方。`r` 已经被找引用占了,所以取 name 的 n。
  // ⚠️ 这条**同时也有直接键**(`alt+shift+r`,见 store.ts)—— 前缀路径是备用,不是唯一入口。
  'rename-symbol': 'j n',
  // 「走过的位置」(2026-09-08)—— 跳转栈的第三条,自然也在 `j` 组,而且**紧挨着**它那
  // 两个兄弟:忘了这张单子怎么开的时候,人会去按 ⌥M j 然后看面板,那一屏上 b/f/l 三个
  // 挨在一起才读得出"这一族有三件事"。
  // `l` = list —— 同一份文件里 `macro-play-saved` 的 `k l` 取的也是 list 那个 l。
  // ⚠️ 这条**只有前缀路径,没有直接键**(同 helm 那四条,见 store.ts 的 defaultKeybindings)。
  'jump-list': 'j l',
  'focus-input': 'j i',
  'focus-chat': 'j c',
  'focus-git': 'j g',
  'focus-editor': 'j e',
  // `p` = preview。落到右侧面板此刻摊着的那份文档,进去之后是 view-mode 那套单键。
  'focus-doc': 'j p',
  // ⚠️ 「跳到待办」**不在 `j` 组了**:2026-12-18 用户定搬进待办组(见下面那段),原来的
  //    `j k` 没了 —— 这张表里一个动作只有一条路径。它是跳转一族里唯一不在 `j` 组的,leader.test.ts
  //    那条「每个 focus-* 都在跳转组里」点名放过它。
  'focus-tasks': 'a j',
  'focus-terminal': 'j t',
  // `h` = history。侧栏收着就先展开。
  'focus-history': 'j h',
  // `a` = answer。卡在哪条对话里就去哪条。
  'focus-pending': 'j a',
  // 诊断组 —— Spacemacs 的 `SPC e`。光标在编辑器里走这份文件的,别处按诊断面板的次序走。
  'next-error': 'e n',
  'previous-error': 'e p',
  'list-errors': 'e l',
  // 去这份文件的第几行(Emacs 的 `M-g g`)、回到上次改动的那一处(那边没有出厂的键,`l` = last)。
  'goto-line': 'alt+g g',
  'goto-last-change': 'alt+g l',
  // 待办组 —— `a` 取 agenda(Spacemacs 的 org 在 `SPC a o` 底下)。2026-12-18 先落在 `o`(org),
  // 2026-12-19 用户改定 `a`;顶层的 `a` 原来是 helm-mini 的叶子,一个键不能既是组又是叶子,
  // helm-mini 随之搬去 `b`(见 helm 那段)。没取 `t`(todo):顶层的 `t` 是对话标签组。
  //   · `a a` 记待办:在哪儿都能叫出录入框,记完 / Esc 收回(待办层原本关着的话)。组内的 `a`
  //     对的是待办面板里按 `a` 记一条。
  //   · `a j` 跳到待办:从 `j k` 搬来,同时让这一组不是单成员组(leader.test.ts 钉着)。
  'capture-task': 'a a',
  // 通知中心借住在这一组:Spacemacs 的 `a` 是「打开某样东西」那一组,`n` = notifications。
  'open-notifications': 'a n',
  // 计时 —— Spacemacs 的 `SPC a o C o`(org-clock-out)、`j`(-goto)、`i`(-in)、`c`(-cancel)。
  // 开计时要先有一条待办:待办面板里就是光标那条,别处按就摆出来挑。
  'clock-out': 'a o shift+c o',
  'clock-goto': 'a o shift+c j',
  'clock-in': 'a o shift+c i',
  'clock-cancel': 'a o shift+c c',
  // org-agenda 里的 `C-c C-o` / `C-c C-z` / `C-c C-d`。⌃C 只在 mac 上是前缀,别的平台上它们从 M-x 选。
  'task-open-link': 'ctrl+c ctrl+o',
  'task-add-note': 'ctrl+c ctrl+z',
  'task-deadline': 'ctrl+c ctrl+d',
  // 代码库组 —— 在改动列表里真正干活的那几下。
  //
  // 助记一律取中文动作的**英文名首字母**(stage / commit / push / pull / fetch / branch),
  // 刻意不学 magit 的 `f` 取回 / `F` 拉取 —— 那一套靠 shift 区分一对语义相近的命令,
  // 按错的代价(取回是只读的,拉取会动工作区)和它省下的一个字母不成比例。
  // `g s` / `g S` 是例外:这一对就是 Spacemacs 的 `SPC g s`(magit-status)/ `SPC g S`(magit-stage-files),
  // 而且按错了也不贵 —— 一个只打开来看,一个先问暂存哪些文件,答之前什么都不动。
  //
  // ⚠️ `g p` 是**推送**不是拉取:推送是这组里唯一难撤销的一条,它该占最好按的那个位置,
  // 而且面板那边给了两步确认(第一下把按钮填成"确认",第二下才真的推)。
  'git-stage': 'g s',
  'git-stage-files': 'g shift+s',
  'git-commit': 'g c',
  'git-push': 'g p',
  'git-pull': 'g l',
  'git-fetch': 'g f',
  'git-branch': 'g b',
  // 模型组 —— 「这次让谁、用多大力气想、动手前问不问你」那三颗按钮。
  //
  // 三条都是**把选单摆出来并把焦点送进去**,不是直接换档:模型单子是服务端给的、长度不定,
  // 「下一个模型」那种循环命令在一个会变长的单子上是盲按;而工作方式与用心程度虽然档数固定,
  // 摆出来才看得见自己现在在哪一档 —— 改档位这件事,看不见当前值就等于在赌。
  'pick-model': 'm m',
  'pick-effort': 'm e',
  'pick-mode': 'm p',
  // 消息那两条 —— 作用在**光标所在**的那一条上(⌥M j c 跳进对话记录,↑↓ 走消息)。
  // 没有光标时退回最后一条:那正是「复制刚才那段回答」的意思,不是瞎猜。
  'copy-message': 'c c',
  'message-actions': 'c f',
  // 展开 / 收起输入框(2026-12-15;直接键 ⌘E)。`c` 是 chat,`e` = expand。它是 context 类
  // (只在 chat / composer 层),进得了树靠的是走通道投递(isLeaderEligible);别的层上
  // 面板不列它(leaderPush 的 canFire)。
  'toggle-composer-big': 'c e',
  // 终端的拷贝模式(vterm 是 `C-c C-t`)。只在终端里列得出来;`c` 对上 copy,`t` 对上 terminal。
  'terminal-copy-mode': 'c t',
  // 命令 —— Spacemacs 的 `SPC c r`(recompile)、`SPC c k`(kill-compilation):把这个项目上一条
  // 跑过的再跑一遍 / 停掉正在跑的。第一次跑从 `p T` / `p c` / `p u` 进。
  'rerun-command': 'c r',
  'stop-command': 'c k',
  // 把手上这段代码 / 这个文件写进输入框。Spacemacs 是 `SPC $ d i`(附加路径里也有),这儿给一条短的。
  'send-to-chat': 'c i',
  // 文件组。**2026-08-16 换了一半成员**:「快速打开」搬去了 `p f`(见上面项目组那条),
  // 同一天补进来的「新建文件」接上了它空出来的位置。
  //
  // 这不是凑数:那条「一个单成员的组就是白按一次键」的原则依然拦着(leader.test.ts 有
  // 一条断言钉死了它),而 `f` 组现在的两个成员恰好是 Spacemacs `SPC f` 那一档的原样 ——
  // `f s` = save-buffer、`f n` = 新建。搬走的那条本来就不属于这儿(它只在当前项目里找,
  // 是 projectile 而不是 find-file)。
  'save-file': 'f s',
  // **新建文件**(2026-08-16 新增)。它是 `context` 类、只在文件树那一层活着 ——
  // 而 context 类进得了前缀树靠的是分层 keymap(isLeaderEligible),和 `f s` 同一条路。
  // 直接键是 ⌘N(macOS 上「新建」恒是这一记),见 store.ts。
  'new-file': 'f n',
  // 当前这个文件改名 / 删除 —— Spacemacs 的 `SPC f R`、`SPC f d`(会先问一句)。
  'rename-file': 'f shift+r',
  'delete-file': 'f d',
  // 用系统里默认的那个程序打开 —— Spacemacs 的 `SPC f o`。
  'open-externally': 'f o',
  // 复制一份 —— Spacemacs 的 `SPC f c`(save-as)。
  'copy-file': 'f c',
  // 在访达里显示 —— Spacemacs 的 `SPC b f`。它在标签那一组,因为那边说的是「这个 buffer 的文件」。
  'reveal-in-finder': 'b f',
  // 复制路径 —— 字母照 Spacemacs 的 `SPC f y`:y 整条、Y 从项目根算、n 只要文件名、l 带行号、
  // c 带行号和列号、d 所在的目录。大写 L 在那边没有,跟着 Y 的规矩取:相对路径带行号。
  'copy-path': 'f y y',
  'copy-path-relative': 'f y shift+y',
  'copy-path-line': 'f y l',
  'copy-path-relative-line': 'f y shift+l',
  'copy-path-name': 'f y n',
  'copy-path-line-column': 'f y c',
  'copy-path-dir': 'f y d',
  // **在文件树中定位当前文件**(2026-12-14)。`t` = tree,手指记忆是 Spacemacs 的
  // `SPC f t`(treemacs)一族;落点是 VSCode 的 Reveal in Explorer —— 切到文件档、摊开祖先、
  // 滚到正中、焦点落到那一行。
  'reveal-in-tree': 'f t',
  // **本对话文件**(2026-10-31,用户拍板 `f r`)。手指记忆是 Spacemacs 的 `SPC f r`(recentf,
  // "刚才碰过的那几个文件");区别是这里只列活跃那条会话里她碰过的,不是全局 —— 抬头写的是
  // 「本对话文件」,不会读成 recentf。
  // ⚠️ 没用 `C-x C-b`:那在 emacs 里是 list-buffers(编辑器开着哪些 buffer),语义不同,
  //    而 `C-x` 这棵树只收和 emacs 一字不差的键位(见 LEADER_ROOTS 那段)。
  'session-files': 'f r',
  // 这个项目最近打开过的 —— Spacemacs 的 `SPC p r`(helm-projectile-recentf)。
  'recent-files': 'p r',
  // M-x —— 照 Spacemacs 的 `SPC SPC`。mac 上 ⌥X 一记就到,别的平台没有直接键,这条是主路。
  // 顶层的 `x` 是文字组(`SPC x`)。
  'run-command': 'space',
  // helm 那几条照 Spacemacs 各回各组:`SPC b b`(helm-mini)、`SPC r l`(helm-resume)。
  // 顶层的 `b` / `r` 因此是组。比直接开多按一记,换来的是 `b d` `b n` `b s` 这一整排都在手指
  // 记得的地方;helm-mini 另有 ⌃X B 一记到位。
  'helm-mini': 'b b',
  'helm-resume': 'r l',
  // **顶层 `/` = 在当前项目里按内容搜**(2026-11-11 用户点名改)。手指记忆是 Spacemacs 的
  // `SPC /`(spacemacs/helm-project-smart-do-search)—— 那一记在 Spacemacs 里就是项目全文搜,
  // 不是 swoop。
  'helm-ag': '/',
  // `SPC *`:拿选中的字(没选就是光标处的词)去搜。
  'helm-ag-at-point': 'shift+8',
  // 换个范围搜 —— `SPC s b`(开着的那几个)、`SPC s d`(手上这个文件所在的目录)。
  'search-open-files': 's b',
  'search-dir': 's d',
  // `SPC s s` = swoop。`c s`(c = chat)还按得动,在附加路径里。对话区的裸键 `/` 与 ⌃S 也是它
  // (⌃S 在输入框、编辑器、草稿纸里也是)。
  'helm-swoop': 's s',
  // emacs 的 `M-s w`:搜到一半改成只找整词。只有这一个入口。
  'isearch-toggle-word': 'alt+s w',
  // 帮助组 —— 顶层的 `h`(help),两条正好是 emacs 的 `C-h k` 与 `C-h b`。
  // ⌃H 那棵树上也有它们(⌃H k / ⌃H b / ⌃H m,附加路径);⌃H c 和 ⌃H l 只在那边。
  // ⚠️ 顶层的 `?` 照 Spacemacs 也是全键位表(附加路径)。它同时是「把这一层底下的全列出来」
  // (resolveLeaderKey 的 ⑥),绑了命令的那一层让给命令 —— 顶层要展开按 ⌃H,往下走一层之后
  // `?` 照旧是展开。
  //
  // 2026-08-16 `h` 从叶子升成组。升组的**前提**是它有两个成员(下面那条「单成员的组
  // 就是白按一次键」由 leader.test.ts 钉着),而第二个成员正是同一天新加的
  // describe-bindings —— which-key 顶层撤掉参考区之后(见 keybinds.ts 的
  // buildLeaderView),那张全表必须仍然按得出来。
  'describe-key': 'h k',
  'describe-key-briefly': 'ctrl+h c',
  'describe-bindings': 'h b',
  // 2026-08-17:帮助组补齐第三条,字母照抄 emacs 的 `C-h m`(describe-mode)。
  // 它在**能打字的地方是唯一的入口** —— 裸键那条 `?` 故意没登记在 text 层,
  // 因为那儿 `?` 必须打得出来(见 renderer/emacs/bare-keys.ts 的 `?`)。
  'describe-mode': 'h m',
  // 光标处的类型和文档 —— Spacemacs 的 `SPC h h`(lsp 那边是悬停文档)。
  'describe-at-point': 'h h',
  // 最近按过的键 —— Emacs 的 `C-h l`(view-lossage)。
  'view-lossage': 'ctrl+h l',
  // 草稿纸 —— Spacemacs 的 `SPC b s`(*scratch* 也是一个 buffer)。纸上那几条(存成文件、工具菜单、
  // 换大小)是它自己的直接键,不进前缀树;算一行在 `C-x C-e`。
  'toggle-scratch': 'b s',
  // 键盘宏组。emacs 用 F3/F4,那两个键也认(key-aliases.ts),但笔记本键盘上出厂归系统
  // (调度中心 / 聚焦),不按着 fn 到不了这儿 —— 所以前缀键这条路是主路径。`k` = kbd macro;顶层的 `k` 之前空着(当时 `j k` 是"跳到待办",不冲突;那条后来搬去了 `a j`)。
  'macro-record': 'k s', // start/stop
  // Emacs 的 `C-x (` / `C-x )`。
  'macro-start': 'ctrl+x shift+9',
  'macro-end': 'ctrl+x shift+0',
  'macro-play': 'k k',
  'macro-play-n': 'k n',
  'macro-play-lines': 'k r', // region
  'macro-save': 'k w', // write —— 同 emacs `name-last-kbd-macro` 之后 `insert-kbd-macro` 的意思
  'macro-play-saved': 'k l', // load —— 从存过的宏里挑一个放(问名字,不是"刚录的那段")
  // 重复上一条命令,之后只按 z 接着重复。Emacs 的 `C-x z`。
  'repeat-last': 'ctrl+x z',
  // 缩放组。x / f 照 Spacemacs(`SPC z x` 字号、`SPC z f` 整个窗口);进去之后 + - = 0。
  // 真正放大缩小的那六条没有自己的路径:从 M-x 选得到,而走前缀树每放大一档要按三记。
  'font-transient': 'z x',
  'zoom-transient': 'z f',
  'open-settings': ','
}

/**
 * 等待态的安全阀。**不是交互,不做设置项。**
 *
 * 前缀态会**吃掉裸键**,所以任何一条退出路径漏掉都等于键盘失灵。它兜的是「Esc、失焦、
 * 鼠标点击三条全都没发生」这种本不该出现的情况 —— 没有人该去调它。
 *
 * 用户能调的那个「停多久才弹面板」是另一件事(纯 UI,在渲染层)。
 */
export const LEADER_TIMEOUT_MS = 10_000

/**
 * 只按下了修饰键本身时,`input.key` 就是这几个字面量之一。
 *
 * 导出是给 main 的 `C-h k`(「这记键是什么」)用的:它同样要放过纯修饰键 —— 用户按 ⌘S 时
 * 先到的是一记单独的 Meta,把它当成答案的话那个功能永远只会回答「⌘」。同一个坑两处都得躲,
 * 所以是同一张表。渲染层的面板(which-key.tsx)也认这张:两边一边留、一边撤就对不上了。
 *
 * capslock 也在里面:mac 上它常被用来切中英,前缀按到一半发现在中文里、先切一下再按是正常动作。
 */
export const BARE_MOD = new Set(['meta', 'control', 'alt', 'shift', 'capslock', 'fn'])

/**
 * 输入法把这一记键**吃掉了**时,`input.key` 就是这个字面量(Chromium 对 IME 组字中的
 * keydown 一律报 `Process`,DOM 那边同一件事另见 renderer/isearch.ts 顶上那段)。
 *
 * 小写是因为 resolveLeaderKey 拿到的 `key` 已经 `.toLowerCase()` 过。
 */
export const IME_PROCESS_KEY = 'process'

/**
 * 前缀树上的一个节点 —— 要么执行一个动作(叶子),要么下沉一层(组)。
 *
 * 叶子存的是**候选**:同一串键在不同的层里可以是不同的命令(⌃X K 在右侧面板里关右侧标签,别处
 * 关对话标签),此刻是哪一条由 pickByLayer 按层栈定。`action` = 第一个候选,给不关心层的人用。
 */
export type LeaderNode =
  | { kind: 'action'; key: string; action: KeybindAction; candidates: readonly KeyCandidate[] }
  | { kind: 'group'; key: string; name: string }

/**
 * 走到 `path` 这一层时,**接下来能按什么**。
 *
 * 同时是「这个键是组还是叶子」的唯一裁决处:面板画什么、按下去干什么,读的都是它 ——
 * 两处各算一遍的话,迟早出现「面板列了一个键、按下去没反应」,而**面板撒谎比面板不存在更糟**。
 *
 * 顺序按 KEYBIND_ACTIONS、附加路径接在后面,所以同一层的条目次序是稳定的(面板要的是空间记忆)。
 * 组排在它第一个成员出现的位置上。
 *
 * 一次要问好几层的(面板得知道每个组底下有没有按得动的)自己先取一份 `aliases` 带进来:
 * 附加路径还算不算数要和每条主路径挨个比,每一层都重比一遍的话,按一记 ⌥M 要算几十毫秒。
 */
export function leaderLevel(
  path: readonly string[],
  keys: Partial<Record<KeybindAction, string>>,
  aliases: readonly PathAlias[] = liveLeaderAliases(keys)
): LeaderNode[] {
  const out = new Map<string, LeaderNode>()
  const add = (raw: string, cand: KeyCandidate, alias: boolean): void => {
    const steps = leaderSteps(raw)
    if (steps.length <= path.length) return
    // ⌥M 的**顶层**不列别的根底下的东西:`C-x C-f` 有自己的入口键,在这儿再冒出来一个
    // `+ctrl+x` 组就是两个入口通向同一处 —— 而 which-key 面板是块空间记忆,顶层多一行
    // 谁都不会去按的东西,代价是每一次扫视都要跳过它。
    if (path.length === 0 && isLeaderRootSig(steps[0])) return
    if (path.some((step, i) => steps[i] !== step)) return
    const key = steps[path.length]
    const seen = out.get(key)
    if (seen) {
      // 同一个键在这一层只登记一次(组的第一个成员定义了它)。附加路径例外:它们可以按层共用
      // 一格 —— 能走到这儿的附加路径都没撞上主路径,所以 seen 是另一条附加路径。
      if (alias && seen.kind === 'action') out.set(key, { ...seen, candidates: [...seen.candidates, cand] })
      return
    }
    if (steps.length === path.length + 1) {
      out.set(key, { kind: 'action', key, action: cand.action, candidates: [cand] })
    } else {
      out.set(key, { kind: 'group', key, name: LEADER_GROUPS[[...path, key].join(' ')] ?? key })
    }
  }
  for (const action of KEYBIND_ACTIONS) {
    const raw = keys[action]
    if (raw && isLeaderEligible(action)) add(raw, { action, layers: pathLayersOf(action) }, false)
  }
  for (const al of aliases) add(al.path, { action: al.action, layers: aliasLayers(al), stay: al.stay }, true)
  return [...out.values()]
}

/** 等待态里收到的一记按键。`key` 是**原始** input.key 的小写,专门用来认出纯修饰键。 */
export interface LeaderPress {
  /** 完整签名(main 的 inputSignature / 渲染层的 eventSignature 拼出来的那个)。 */
  sig: string
  /** input.key.toLowerCase() —— 纯修饰键的判断只能靠它,签名里认不出来。 */
  key: string
  /**
   * 这一记是**键盘自动重复**发出来的吗(Electron 的 `input.isAutoRepeat` /
   * DOM 的 `KeyboardEvent.repeat`)。见 resolveLeaderKey 的分支 ⓪。
   */
  repeat: boolean
  /** code 是 Digit1-9 时的那个数字,否则 null。 */
  digit: number | null
  /** 此刻已经按到哪一层了(顶层是空数组)。 */
  path: readonly string[]
  /** 前缀键自己的签名(用户可能改绑过)。 */
  leaderSig: string
  /** 「算了」那条命令此刻绑着的签名(出厂 ⌃G,用户可能改绑过、也可能清空)。 */
  cancelSig: string
  /** 当前生效的前缀树。 */
  leaderKeys: Partial<Record<KeybindAction, string>>
  /** 此刻的层栈(从外到内)—— 同一串键在不同的层里是不同的命令,见 LeaderNode。 */
  layers: readonly ConcreteLayerId[]
  /** 屏上那块面板已经全摊开了(按过 ⌃H / ?)—— 只有这时翻页键才算数。 */
  full?: boolean
  /** 停在哪个连按态里(transient.ts)。有它的话这一记只对那张小表查,`path` / `leaderKeys` 不看。 */
  staying?: TransientId | null
}

/**
 * 全摊开之后翻页的键。⌃N / ⌃P 是 emacs which-key 的;PageDown / PageUp 是兜底 —— 前缀路径里
 * 写不出这两个键(LEADER_STEP_RE),所以 ⌃N 在这一层绑了命令时照样翻得动。
 */
const LEADER_PAGE_KEYS: Readonly<Record<string, 1 | -1 | undefined>> = { 'ctrl+n': 1, pagedown: 1, 'ctrl+p': -1, pageup: -1 }

export type LeaderExitReason =
  | 'fired'
  | 'cancel'
  | 'unknown'
  | 'passthrough'
  | 'timeout'
  | 'blur'
  | 'capture'
  | 'mouse'

export type LeaderDecision =
  /** 执行。`stay` = 执行完不退出,留在那个连按态里(见 transient.ts)。 */
  | { kind: 'fire'; action: KeybindAction; digit: number | null; stay?: TransientId }
  /** 这一串绑着命令,但在此刻的层里用不上 —— 退出、吞掉,由调用方说清楚它在哪儿能用。 */
  | { kind: 'elsewhere'; action: KeybindAction }
  /** 下沉一层 —— 这一记是个组。 */
  | { kind: 'descend'; key: string }
  /** 退回上一层(⌫)。只在上面还有一层时给得出来 —— 顶层的 ⌫ 是 cancel。 */
  | { kind: 'ascend' }
  /** 停在原地,把这一层底下的命令全列出来(⌃H / ?)。 */
  | { kind: 'expand' }
  /** 全摊开的那块面板一屏装不下,往后 / 往前翻一页。 */
  | { kind: 'page'; by: 1 | -1 }
  | {
      kind: 'exit'
      reason: LeaderExitReason
      /** 调用方要不要 preventDefault 掉这一记。 */
      swallow: boolean
      /** 退出之后,这一记还要不要按普通快捷键再走一遍常规路由。 */
      retry: boolean
    }
  /** 留在等待态,什么都不做。`swallow` = 调用方要不要 preventDefault 掉这一记。 */
  | { kind: 'stay'; swallow: boolean }

/**
 * 等待态里的每一记 keyDown 该怎么办。**顺序就是优先级**,别重排。
 */
export function resolveLeaderKey(p: LeaderPress): LeaderDecision {
  // ① 只按下了修饰键本身 —— 用户还在想。既不能当"不认识的键"退出,更**不能 preventDefault**:
  //    那会把这一串按键的 keyUp 全部掐掉(Chromium 的行为,见 main 的 clearMods ②),
  //    而这时候根本没必要付那个代价。
  //
  //    ⚠️ **必须排在 ⓪ 前面**:⓪ 是 swallow: true,而修饰键那一记吞不得(同上)。
  //    macOS 上纯修饰键不自动重复,所以这个顺序目前不改变任何行为 —— 它是给别的平台留的闸。
  if (BARE_MOD.has(p.key)) return { kind: 'stay', swallow: false }

  // ①b **输入法把这一记吃掉了**(中文模式下的裸字母)—— 和 ① 是同一件事的两种发作:
  //    **还没有一记真正的按键到达**,不能因此把等待态撤掉。
  //
  //    在这之前它会掉到 ⑧「不认识的键 → 退出并吞掉」,表现正是用户报的那一幕:
  //    「⌥M 面板弹出来了,再按下一个字母面板立刻就没」。
  //
  //    ⚠️ **不猜**。从 `input.code`(`KeyW`)把物理键还原出来是做得到的,但那只会让
  //    「面板照常下沉」和「拼音照常落进输入框」同时发生 —— macOS 的 IME 在 NSView 那层
  //    就消费了按键,比 Chromium 的任何一道闸都早,组字这件事**应用层拦不住**。
  //    真正的修法是让焦点元素不再是文本输入上下文(renderer/leader-ime.ts),那之后到这儿
  //    的就是一记正常的 `w` 了。这条分支兜的是它够不着的那一下:摘掉输入上下文要经一次 IPC +
  //    一次 TextInputState 同步,那几十毫秒的缝。
  //
  //    ⚠️ **不吞**(swallow: false):吞了也阻止不了已经开始的组字,却会让渲染层收不到这记
  //    keydown —— 而 which-key.tsx 那边靠 `isComposing` 判断要不要撤面板,收不到就判不了。
  //    两边一致地"当它没发生过"是唯一自洽的处理。
  if (p.key === IME_PROCESS_KEY) return { kind: 'stay', swallow: false }

  // ①c **连按态** —— 认的键、怎么退全在 transient.ts。排在 ⓪ 前面:那儿一律不收自动重复,而在这个
  //     态里按住 `]` 不放就是要一直加宽。
  if (p.staying) {
    const d = resolveTransientKey(p.staying, p)
    if (d.kind === 'fire') return { ...d, stay: p.staying }
    if (d.kind === 'stay') return { kind: 'stay', swallow: true }
    return d.retry
      ? { kind: 'exit', reason: 'passthrough', swallow: false, retry: true }
      : { kind: 'exit', reason: 'cancel', swallow: true, retry: false }
  }

  // ⓪ **键盘自动重复** —— 手指按住前缀键没松。等待态里这没有任何合理语义:面板列的是
  //    「接下来按什么」,而人正在读它。
  //
  //    这条不是洁癖,它修的是一个天天撞见的现场 —— 用户报的「leader 面板有时候出不来,
  //    频率还挺高」:
  //      t=0      按下 ⌥M    → 进入等待态,渲染层排一个 400ms 的定时器准备画面板
  //      t≈500ms  ⌥M 自动重复 → 分支 ③「又按了一次前缀键 = 关掉」→ 面板刚出来就被撤
  //    (macOS「键重复前的延迟」出厂约 500ms,调到最短约 250ms —— 那一档下面板压根来不及出现。)
  //    究竟撞不撞得上,取决于这一次手指按住了多久 —— 于是表现成「有时候」。
  //
  //    **吞掉**(swallow: true):放行的话 macOS 会把 ⌥M 合成的 `µ` 打进输入框。第一记
  //    keyDown 早就被 preventDefault 过了,这一串的 keyUp 本来就已经不来了(见 ① 里那条
  //    Chromium 行为),所以这里再吞一次不额外付代价。
  //
  //    ⚠️ 只在**等待态里**禁重复。等待态之外的自动重复是有用的 —— 按住 ⌥F 连着前进几个词
  //    正是 emacs 的行为,那条路走的是常规路由,不经过这里。
  if (p.repeat) return { kind: 'stay', swallow: true }

  // ② Esc —— 平台通用的取消,设置页的录制器也依赖同一条约定。
  //    ⚠️ 一路退到底,不是退一层:多级之后「退一层」听着更体贴,但用户按 Esc 的意思是
  //    「算了」,让他为了取消连按三下是更糟的体验。想改主意重新按一次前缀键就是了。
  if (p.sig === 'escape') return { kind: 'exit', reason: 'cancel', swallow: true, retry: false }

  // ②b ⌫ —— **退一层**(2026-08-16 加,配合面板抬头那句 `⌫ 退一层`)。
  //
  //    它和 Esc 是**两件事**,不是同一件事的两种写法:Esc 是「算了」(一路退到底),⌫ 是
  //    「按错了那一记」——「⌥M g 之后发现要的是 t 组」时,退一层比"取消再重来"少按两记键。
  //    面板深一层之后,那句「怎么回去」是用户唯一会问的问题,而在这之前答案只有 Esc。
  //
  //    ⚠️ **顶层的 ⌫ 是取消**,不是空操作:退无可退时把等待态留着,面板会僵在那儿等一记
  //    永远不来的键 —— 那是"按了没反应"里最坏的一种。`C-x` 那棵树的顶层是 `['ctrl+x']`
  //    而不是空数组:从它再退就掉进 ⌥M 那棵树了,而用户根本没按过 ⌥M。
  //    ⚠️ 一律 swallow:放行的话这一记会落进输入框,表现成「按了 ⌥M 之后莫名其妙删掉一个字」
  //    (同 ⑧)。
  if (p.sig === 'backspace') {
    if (leaderCrumbs('', p.path).rest.length === 0) return { kind: 'exit', reason: 'cancel', swallow: true, retry: false }
    return { kind: 'ascend' }
  }

  // ③ 又按了一次**用户那个**前缀键(⌥M)= 关掉(读作开关)。
  //
  //    ⚠️ 只判 `leaderSig` 这一条。前缀**根**那条一模一样的判断在 ④ 后面(⑥b)—— 理由写在那儿。
  if (p.leaderSig && p.sig === p.leaderSig) {
    return { kind: 'exit', reason: 'cancel', swallow: true, retry: false }
  }

  // ④ **先查当前层**。这一记(连修饰键一起)在这一层绑着吗?
  //
  //    这一步排在下面每一条有固定意思的键之前:emacs 里 `C-d`、`C-v` 这类带修饰键的后续键是
  //    常客,而取消键、⌃H、`?` 在哪一层真绑了命令,那一层就让给命令(`C-x C-g` 同理)。
  //
  //    绑着、但此刻的层里一个候选都不算数 ⇒ `elsewhere`,**不往下落**:落到 ⑤ 之后就成了
  //    「没有绑定」,而它明明绑着,只是得换个地方按。
  const level = leaderLevel(p.path, p.leaderKeys)
  const pick = (node: Extract<LeaderNode, { kind: 'action' }>, digit: number | null): LeaderDecision => {
    const hit = pickByLayer(node.candidates, p.layers)
    if (!hit) return { kind: 'elsewhere', action: node.action }
    const stay = hit.stay ?? STAY_AFTER[hit.action]
    return { kind: 'fire', action: hit.action, digit, ...(stay ? { stay } : {}) }
  }
  for (const node of level) {
    if (node.key !== p.sig) continue
    return node.kind === 'group' ? { kind: 'descend', key: node.key } : pick(node, null)
  }
  // num 那一族:整族 1-9 用一个 token 占位,单独走一趟。
  //
  // **两趟是刻意的** —— 合成一趟的话,「谁排在 KEYBIND_ACTIONS 前面谁赢」这种看不见的顺序
  // 依赖就会决定 ⌥M t 3 到底是什么意思(精确绑的 `3` 必须赢过 `num`)。
  if (p.digit !== null && p.sig === String(p.digit)) {
    for (const node of level) {
      if (node.key !== 'num' || node.kind !== 'action') continue
      if (KEYBIND_KINDS[node.action] !== 'family') continue
      return pick(node, p.digit)
    }
  }

  // ⑤ **取消键**(出厂 ⌃G,用户改过就是改过的那一记)—— 和 ② 的 Esc 同等:一路退到底,吞掉。
  //    放行的话它会接着去撤外面一层:面板没了,底下开着的浮层 / 设置页也跟着关掉,而人只是
  //    不要这个前缀了。
  if (p.cancelSig && p.sig === p.cancelSig) {
    return { kind: 'exit', reason: 'cancel', swallow: true, retry: false }
  }

  // ⑥ **⌃H / `?`** —— 停在原地,把这一层底下的命令全列出来(emacs 里 `C-x C-h` 就是问
  //    「C-x 后面都有什么」)。面板平时只列一层,组里有什么得走进去才看得见。
  if (p.sig === 'ctrl+h' || p.sig === 'shift+/') return { kind: 'expand' }
  const by = p.full ? LEADER_PAGE_KEYS[p.sig] : undefined
  if (by) return { kind: 'page', by }

  // ⑥b 又按了一次**前缀根**(`C-x` 之后再按一记 `C-x`)= 关掉。
  //
  //    ⚠️ **它排在 ④ 之后而不是 ③ 里,这个顺序就是一次裁决**:
  //    让「这一层精确绑着的东西」赢过「再按一次 = 关掉」。当事人是 emacs 的 `C-x C-x`
  //    (跳到选中那段的另一头)—— 那是三十年的肌肉记忆,而"再按一次关掉"是本仓白送的便利,
  //    并且取消这件事**已经有几条路**(Esc、⌃G、⌫),都在上面。
  //    真要改回去,先想清楚 `C-x C-x` 之后还有没有别的入口(今天没有,它连直接键都没有)。
  if (isLeaderRootSig(p.path[0]) && p.sig === p.path[0]) {
    return { kind: 'exit', reason: 'cancel', swallow: true, retry: false }
  }

  // ⑦ 这一层没绑的 **⌘** 组合:等待态到此为止,**这一记按它本来的意思走**(retry)——
  //    误按 ⌥M 又反手 ⌘W 的人要的是关掉标签,而 emacs 里没有 ⌘ 这一层,没有肌肉记忆要照顾。
  if (p.sig.startsWith('meta+')) {
    return { kind: 'exit', reason: 'passthrough', swallow: false, retry: true }
  }

  // ⑧ 其余一律退出并**吞掉**,由调用方在底栏回显一句「⌃X ⌃K 没有绑定」。
  //    放行的话这一记会被单独当真:`⌃X ⌃K` 剪掉一行,`⌥M` 之后的裸字母落进输入框 ——
  //    而 emacs 里一串没绑的键什么都不做,只说一句 undefined。
  return { kind: 'exit', reason: 'unknown', swallow: true, retry: false }
}

/**
 * 存档里的前缀树(不可信输入)。
 *
 * ⚠️ `''` **放行**(直接键那张表也一样):它是「我不要这条路径,让它空出来」,丢掉的话那条
 * 命令下次启动又长回默认路径。空串在 leaderLevel 里永远不会生成节点(leaderSteps('') 是
 * 空数组),所以放行是安全的。
 */
export function coerceLeaderKeys(raw: unknown): Partial<Record<KeybindAction, string>> {
  const out: Partial<Record<KeybindAction, string>> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const action of KEYBIND_ACTIONS) {
    const v = (raw as Record<string, unknown>)[action]
    if (typeof v !== 'string') continue
    if (!isLeaderEligible(action)) continue
    if (isValidLeaderPath(v)) out[action] = v
  }
  return out
}

/**
 * 一条**新录的**路径和这棵树上已有的东西撞不撞。设置页的录制器按它拒绝保存。
 *
 * 三类,顺序就是判定顺序:
 *  · `same`   一模一样 —— 两个动作抢同一条路径,按下去只有排在前面那个会赢
 *  · `prefix` 一条是另一条的前缀 —— **which-key 里一个键要么是组要么是叶子,不能兼任**。
 *             `w` 和 `w t` 并存的话,按下 w 之后状态机既该执行、又该等下一记,
 *             而实际发生的事取决于 KEYBIND_ACTIONS 的排列顺序 —— 一条看不见的规则。
 *  · `level`  同一层上 `num` 和一个具体数字撞车(`num` 吃掉整族 1-9)。
 *
 * 为什么必须是**纯函数**而不是写在设置页里:这三条正是 leader.test.ts 给默认树上的闸。
 * 录制器要是自己另写一套判断,用户就能录出一棵默认树永远不允许的形状,而测试全绿。
 *
 * ⚠️ 只和前缀空间**内部**比。`⌥M g` 和 `⌘G` 不冲突 —— 两记不同的按键、两个不同的状态。
 */
export type LeaderConflict = {
  action: KeybindAction
  kind: 'same' | 'prefix' | 'level'
  /** 撞上的那条路径(拿去写提示语,免得调用方再查一次表)。 */
  path: string
}

/** 上面那三类,只比两条路径本身。空路径和谁都不撞。 */
export function pathClash(a: string, b: string): LeaderConflict['kind'] | null {
  const mine = leaderSteps(a)
  const theirs = leaderSteps(b)
  if (mine.length === 0 || theirs.length === 0) return null
  const n = Math.min(mine.length, theirs.length)
  let i = 0
  while (i < n && mine[i] === theirs[i]) i++
  // 短的那条一路都对得上:要么完全相同,要么一条是另一条的前缀。
  if (i === n) return mine.length === theirs.length ? 'same' : 'prefix'
  // 第一个不同的那一段还在**同一层**上(前面都相同)—— num 与具体数字在这里算撞。
  return signaturesConflict(mine[i], theirs[i]) ? 'level' : null
}

/**
 * 此刻还算数的附加路径 —— 和任何一条主路径撞上(三类都算)的整格让位,理由见 key-aliases.ts。
 *
 * 只要一条命令的就给 `only`。要跟几百条主路径挨个比,列键位表时每行都比完整张再挑,一次重画要一秒。
 */
export function liveLeaderAliases(keys: Partial<Record<KeybindAction, string>>, only?: KeybindAction): readonly PathAlias[] {
  const some = only ? PATH_ALIASES.filter((al) => al.action === only) : PATH_ALIASES
  if (some.length === 0) return some
  const mains = KEYBIND_ACTIONS.filter((a) => isLeaderEligible(a)).map((a) => keys[a] ?? '')
  return some.filter((al) => isLeaderEligible(al.action) && !mains.some((m) => pathClash(m, al.path)))
}

export function leaderPathConflict(
  path: string,
  action: KeybindAction,
  keys: Partial<Record<KeybindAction, string>>
): LeaderConflict | null {
  // 空 = 「把这个动作移出前缀树」,和谁都不撞(pathClash 对空路径给 null)。
  for (const other of KEYBIND_ACTIONS) {
    if (other === action) continue
    const raw = keys[other] ?? ''
    if (!isLeaderEligible(other)) continue
    const kind = pathClash(path, raw)
    if (kind) return { action: other, kind, path: raw }
  }
  return null
}

/**
 * 默认值 + 用户覆盖。main 与渲染层各调各的,规则是同一份。
 *
 * **出厂的路径撞上用户自己录过的就让位**(那条命令没有路径,不是换一条)。录制器当场会拦,
 * 能走到这儿的只有一种情形:出厂的树后来改了 —— 他把某条录成过 `s x`,这一版 `s` 长成了一个组。
 * 两条都留着的话,谁赢看 KEYBIND_ACTIONS 的次序;而他自己录的那条必须还按得动。
 */
export function effectiveLeaderKeys(
  overrides: Partial<Record<KeybindAction, string>>
): Partial<Record<KeybindAction, string>> {
  const out = { ...DEFAULT_LEADER_KEYS, ...overrides }
  const own = Object.values(overrides).filter((p) => p)
  if (own.length === 0) return out
  for (const a of KEYBIND_ACTIONS) {
    if (overrides[a] === undefined && own.some((p) => pathClash(p, out[a] ?? ''))) out[a] = ''
  }
  return out
}
