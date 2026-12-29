// **分层 keymap** —— 「这一记按键此刻是哪条命令」的唯一裁决处。
//
// emacs 的查找链是 `global-map → major-mode-map → minor-mode-map`:**同一记按键在不同
// 上下文解析成不同命令**,而且顺序是明确的、可自省的(`C-h k` 会告诉你它此刻解析到谁)。
// 用户配置里最能说明这条价值的是他给 `s-f` / `s-b` 的绑法 —— go-mode 里是「跳定义 / 跳回来」,
// org-mode 里是「打开链接 / 回到 mark」:同一对键、同一个语义、不同实现。
//
// 本仓此前只有 `global | family | context` 三分,而 `context` 类是**硬编码在各自 surface 里**、
// 并且被明确挡在前缀树之外(见 ./leader.ts 的 isLeaderEligible)。挡它的理由写得很诚实:
// 「前缀态住在主进程,主进程分不清此刻焦点在哪块 DOM 里」。这个文件就是来回答那个问题的。
//
// ── 纯函数,不碰 Electron ────────────────────────────────────────────────────
// 理由和 ./leader.ts 文件头写的一模一样:**主进程数键盘那一路没有 e2e**
// (CDP / Playwright 派发的按键不经过 before-input-event)。能被自动化守住的,
// 只有不需要 Electron 就能跑的那部分 —— 所以判断全在这儿,可变状态在主进程。
//
// ── 一条已有的先例 ──────────────────────────────────────────────────────────
// renderer/emacs-scroll.ts 的**栈式注册**(最近挂载的滚动容器接管翻屏)其实就是一次
// 局部的分层实践,先于本文件存在。那也是 'scroll' 这一层不被钉死在 'chat' 上的原因。

import { COMMANDS, isTerminalAltKey, layersOf, TERMINAL_ALT_ACTIONS, type Command, type CommandId } from './commands'
import { followFocus } from './focus-tabs'
import { helmOwnsKey } from './helm-keys'
import { directCandidates, pickByLayer } from './key-aliases'
import { isConcreteLayer, type ConcreteLayerId } from './layers'
import { digitArgOf } from './digit-arg'
import { leaderLevel, leaderRootAt, resolveLeaderKey, type LeaderNode } from './leader'
import type { KeybindAction } from './store'

/**
 * 此刻活着的层,**从外到内**排 —— 最内层在**最后**。
 *
 * 「内」= 离键盘焦点更近。焦点在代码编辑器里时是 `['global', 'editor']`;
 * 焦点在原生预览视图里时是 `['global', 'preview']`(这一条由主进程自己判定,不等渲染层报)。
 *
 * ⚠️ 元素类型是 **ConcreteLayerId 而不是 LayerId** —— 抽象层(`text` / `text-edit` / `list`,
 * 见 layers.ts)进不了这里。它们不是界面上的任何一块地方,没有"此刻活着"这回事;
 * 混进来的话 `commandsInStack` 会把一整族命令报成可用,而它们其实一个落点都没有。
 */
export type LayerStack = readonly ConcreteLayerId[]

/**
 * 这个串能不能出现在层栈里。
 *
 * ⚠️ **2026-08-17 从 `isLayerId` 改名而来,而且语义收窄了** —— 它现在拒绝抽象层。
 * 改名是因为旧名字会骗人:`'text'` 确确实实是一个合法的 LayerId(命令声明得了它),
 * 但它**不是**一个层栈里能出现的东西。这两个问题从此各有各的函数。
 */
export { isConcreteLayer }

/**
 * 跨进程来的层栈(不可信输入)—— 认识的留下,不认识的丢掉,顺序不动。
 *
 * **形状不对时给 `['global']` 而不是抛**:这条状态是尽力而为的(见 normalizeStack 上面
 * 那段),收不到 / 收到垃圾时退化成「只有全局层」,行为等同分层之前 —— 那是一个**安全**的
 * 降级,不是一个需要报警的错误。同 shared/nav.ts 的 isNavTarget、shared/panels.ts 的
 * isPanelId 一个路数。
 */
export function coerceLayerStack(raw: unknown): LayerStack {
  if (!Array.isArray(raw)) return ['global']
  const out: ConcreteLayerId[] = []
  // 抽象层在这儿被丢掉(isConcreteLayer 不认它们)。这不是防谁作恶 —— 渲染层压根不会报,
  // 它只会报 `data-focus-region` 翻译出来的那些。这道闸是**防手滑**:哪天有人往
  // REGION_TO_LAYER 里写了个 'text',表现会是"这块面板里一大批命令莫名其妙全活了",
  // 而那种活是假的(命令的执行器根本不在这块面板上)。
  for (const v of raw) if (isConcreteLayer(v)) out.push(v)
  return normalizeStack(out)
}

/**
 * 收拾一个层栈:**'global' 恒在栈底,重复的层只留最内那次**。
 *
 * ① global 恒在 —— 渲染层报不报都一样。少了它,`⌘W 关闭对话`这种"哪儿都该能按"的命令会
 *    在某块面板拿焦点时突然失灵,而这种失效**没有任何报错**,只表现为"快捷键有时候不好使"。
 * ② 去重留最内 —— 同一层出现两次不该让它被查两遍;留最内那次是因为查找从内往外走,
 *    位置越靠后优先级越高。
 */
export function normalizeStack(stack: LayerStack): LayerStack {
  const seen = new Set<ConcreteLayerId>()
  const out: ConcreteLayerId[] = []
  // 从内往外扫,第一次见到的那次(= 最内的那次)留下,然后再翻回从外到内的排列。
  for (let i = stack.length - 1; i >= 0; i--) {
    const l = stack[i]
    if (l === 'global' || seen.has(l)) continue
    seen.add(l)
    out.push(l)
  }
  out.push('global')
  return out.reverse()
}

/** 字此刻是打给终端的。上面又叠了搜索面板 / 底栏(pushLayer)就不算。 */
const inTerminal = (layers: LayerStack): boolean => layers[layers.length - 1] === 'terminal'

/**
 * 一记签名在这个栈里解析到哪条命令。**从内往外查,先命中先赢** —— 这就是 emacs 的
 * keymap 查找顺序,也是「同一记键在不同面板是不同命令」得以成立的全部原因。
 *
 * `bindings` 是**当前生效的键位**(默认值 + 用户覆盖),不是写死的那张表 —— 用户改过绑定
 * 之后这里必须跟着变,否则会出现「设置里显示 ⌘S、按下去却是别的」。
 *
 * ⚠️ **不管 `num` 那一族(⌘1-9 标签编号)。** 它们在主进程的路由里有自己的分支,而那个
 * 分支带着一条**不能挪窝的纪律**:那三条要「发出去但返回 false」(不 preventDefault),
 * 否则这一串按键的 keyUp 全都不再派发、标签编号会永远赖在屏幕上(实测,用户连报三次)。
 * 把它们并进这里就等于把那条纪律绕过去了。见 main/index.ts 里 `digit` 那一段。
 */
export function resolveKey(
  sig: string,
  stack: LayerStack,
  bindings: Readonly<Record<KeybindAction, string>>
): CommandId | null {
  // 空签名永远不匹配。未绑定的动作在 bindings 里是空串(见 store.ts 的 defaultKeybindings),
  // 而一记真实按键的签名总是以某个键结尾 —— 但还是说出来:少了这一句,一个空签名会命中
  // 表里第一条没绑键的命令。
  if (!sig) return null
  const layers = normalizeStack(stack)
  // 终端里的 ⌥ 键归 shell,名单上那几条除外。放在循环前面:这一记归谁和哪条命令绑着它无关。
  if (inTerminal(layers) && isTerminalAltKey(sig)) return TERMINAL_ALT_ACTIONS.find((id) => bindings[id] === sig) ?? null
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]
    for (const cmd of COMMANDS) {
      // `includes` 而不是 `===`:一条命令可以属于好几层(见 commands.ts 的 Command.layers)。
      // 外层这个从内往外的循环仍然是唯一的优先级来源 —— 一条多层命令在**它出现的最内那层**
      // 被找到,和单层命令没有任何区别。
      if (!cmd.bindable || !cmd.layers.includes(layer)) continue
      if (bindings[cmd.id] === sig) return cmd.id
    }
  }
  // 终端里连附加键一起让出去:F3 / F4 在 htop、mc 里各有各的用处。
  if (inTerminal(layers)) return null
  // 附加键排在后面也不会改变谁赢:它和任何一条主键都不会落在同一记上(撞了就整格让位)。
  return pickByLayer(directCandidates(sig, bindings), layers)?.action ?? null
}

/**
 * 这个栈里此刻**能执行**哪些命令。
 *
 * M-x 面板拿它当过滤器,which-key / canFire 拿它判断「这一条该不该列」——
 * 三处读同一个函数,否则迟早出现「面板列了一条、按下去没反应」,而本仓反复写着的那句是:
 * **面板撒谎比面板不存在更糟**。
 *
 * 行序按 COMMANDS(= KEYBIND_ACTIONS 的顺序),**不按层的远近排** —— 那两块面板都是
 * 空间记忆,同一条命令每次落在不同格子里的话它们就白画了。
 */
export function commandsInStack(stack: LayerStack): Command[] {
  const active = new Set(normalizeStack(stack))
  // 多层命令**只要有一层活着就算数**。它和 resolveKey 的区别值得说清楚:那边要的是
  // 「在哪一层被找到」(有优先级),这边只问「算不算数」(没有优先级)。
  return COMMANDS.filter((c) => c.layers.some((l) => active.has(l)))
}

/** 这条命令此刻按得动吗。`canFire` 那一路的判据,单独导出是为了让调用处读起来是句人话。 */
export function isCommandActive(id: CommandId, stack: LayerStack): boolean {
  const active = new Set(normalizeStack(stack))
  return layersOf(id).some((l) => active.has(l))
}

// ── 自省:这一记键此刻是什么 ────────────────────────────────────────────────
//
// emacs 的 `C-h k`。它和 which-key 是**方向相反**的两件事:which-key 回答「接下来能按
// 什么」(给你一张地图),这个回答「我刚按的这记是什么」(指着地图上的一个点问路)。
// 本仓在这之前只有前者 —— 想知道一记键干什么,只能去设置页那张长表里翻。

export const PREFIX_KEY_MEANINGS = ['cancel', 'back', 'expand'] as const
export type PrefixKeyMeaning = (typeof PREFIX_KEY_MEANINGS)[number]

/**
 * 一记签名此刻的身份。
 *
 * `layers` 只在 `command` 一档里有意义 —— 它是这条命令的归属层,而**不是**"此刻活着的层";
 * 两者的差别正是 `active` 那个字段要说的事(绑着、但此刻按不动)。
 */
export type KeyDescription =
  /** 前缀键自己。 */
  | { kind: 'leader' }
  /**
   * 解析到一条命令。`active` = 它此刻在活跃层里吗(false 就是"绑着但按不动")。
   *
   * `layers` 是**复数**:一条命令可以属于好几层(「前进一个字」在编辑器 / 对话 / 输入框里
   * 是同一条)。只报一个层就是在隐瞒,而这功能的全部价值就是别隐瞒 —— 同 alsoIn 的理由。
   *
   * `alsoIn` = **同一记签名在别的层上还绑着的那些命令**。一记键在多层绑着是分层之后的
   * 常态(⌘S:编辑器里保存文件、草稿纸里存成 junk 文件),而那时「这记键是什么」有不止
   * 一个答案。此刻能按得动时它是空的:那种情况下答案是确定的一条,列出别的只会添乱。
   */
  | { kind: 'command'; id: CommandId; layers: readonly ConcreteLayerId[]; active: boolean; alsoIn: CommandId[] }
  /** ⌘1-9 那一族(标签编号),和 `digit-argument`(那一条是 0-9)。`digit` 是按下的那个数字。 */
  | { kind: 'family'; id: CommandId; digit: number }
  /** 前缀按到一半时有固定意思的那几记:取消(⌃G / Esc)、退一层(⌫)、全列出来(⌃H / ?)。 */
  | { kind: 'prefix'; does: PrefixKeyMeaning }
  /** 终端拿着焦点,这一记交给里面的程序。`id` = 出了终端它是哪条命令(哪条都不是就是 null)。 */
  | { kind: 'terminal'; id: CommandId | null }
  /** Git 状态页拿着焦点,而这一记不归 Selena —— 那一页有自己整套键位表,主进程看不见。 */
  | { kind: 'magit' }
  /** 搜索面板开着,这一记是它自己写死的那些之一(shared/helm-keys.ts)。 */
  | { kind: 'helm' }
  /** 谁都不是。 */
  | { kind: 'none' }

/**
 * 这一记签名此刻是什么。**判断顺序照抄 routeShortcut 的分支顺序** —— 两处不一致的话,
 * 这个功能就成了"告诉你一件不会发生的事",比没有它更坏。
 *
 * @param digit 这一记是主键盘数字键(`Digit0`–`Digit9`)时的那个数字,否则 null。族的匹配只能靠它
 *              (macOS 上按住 ⌥ 时 `key` 会被合成成别的字符,数字要从 `code` 取 ——
 *              main/index.ts 里那段注释讲的是同一件事)。
 */
export function describeKey(
  sig: string,
  digit: number | null,
  stack: LayerStack,
  bindings: Readonly<Record<KeybindAction, string>>,
  leaderSig: string
): KeyDescription {
  if (!sig) return { kind: 'none' }
  // ① 前缀键自己 —— routeShortcut 里它也排在最前面(在 family 分支之前,理由见那儿)。
  if (leaderSig && sig === leaderSig) return { kind: 'leader' }
  // ② 编号那一族。整族 1-9 用一个 `num` token 占位,所以要单独比。
  //    族一定带修饰键(裸数字不进这一族),所以 `mods` 为空就直接跳过。
  //    数字参数不在这儿答:它认层(终端里不是它),而且要让着单独绑在这一记上的命令。
  if (digit) {
    const mods = sig.slice(0, sig.lastIndexOf(String(digit)))
    if (mods) {
      const familySig = `${mods}num`
      for (const a of COMMANDS) {
        if (a.id !== 'digit-argument' && bindings[a.id] === familySig) return { kind: 'family', id: followFocus(a.id, stack), digit }
      }
    }
  }
  if (helmOwnsKey(sig, stack)) return { kind: 'helm' }
  // ③ **先走 resolveKey** —— 它带分层优先级(从内往外、先命中先赢)。
  //    自己再遍历一遍 COMMANDS 取"第一条绑着的"是不行的:两条命令可能在不同层上共用同一记
  //    签名,那样答出来的就不是**此刻真会执行的那一条** —— 一个会说谎的自省比没有更坏。
  const resolved = followFocus(resolveKey(sig, stack, bindings), stack)
  if (resolved) {
    return { kind: 'command', id: resolved, layers: layersOf(resolved), active: true, alsoIn: [] }
  }
  const arg = digit === null ? null : digitArgOf(sig, `Digit${digit}`, bindings)
  if (arg !== null) {
    if (isCommandActive('digit-argument', stack)) return { kind: 'family', id: 'digit-argument', digit: arg }
    if (inTerminal(normalizeStack(stack))) return { kind: 'terminal', id: 'digit-argument' }
    return { kind: 'command', id: 'digit-argument', layers: layersOf('digit-argument'), active: false, alsoIn: [] }
  }
  // ④ 层里没有,但**表上绑着** —— 这也是一个该说出来的答案:
  //    「⌘S 是保存文件,只是你现在不在编辑器里」比「⌘S 什么都不是」有用得多。
  //
  //    ⚠️ 可能**不止一条**(⌘S 同时绑在编辑器层和草稿层上)。第一条当主答案(按登记表
  //    顺序,所以是确定的),其余进 alsoIn —— 只报一条就是在隐瞒,而这功能的价值就是别隐瞒。
  const bound = COMMANDS.filter((c) => c.bindable && bindings[c.id] === sig).map((c) => c.id)
  if (bound.length === 0) bound.push(...directCandidates(sig, bindings).map((c) => c.action))
  if (bound.length > 0) {
    // 在终端里它不是「按不动」,是**交给里面的程序了**。带 ⌘ 的例外:程序收不到那种键。
    if (inTerminal(normalizeStack(stack)) && !sig.includes('meta+')) return { kind: 'terminal', id: bound[0] }
    return {
      kind: 'command',
      id: bound[0],
      layers: layersOf(bound[0]),
      active: false,
      alsoIn: bound.slice(1)
    }
  }
  const inner = normalizeStack(stack)
  if (!sig.includes('meta+')) {
    if (inTerminal(inner)) return { kind: 'terminal', id: null }
    if (inner[inner.length - 1] === 'magit') return { kind: 'magit' }
  }
  return { kind: 'none' }
}

/** 「这记键是什么」的答案。`seq` 是问的那一整串签名,打头那记也在里面(画成键帽用)。 */
export interface DescribeAnswer {
  seq: readonly string[]
  desc: KeyDescription
  /** 只在底栏答一行(emacs 的 `C-h c`),不摊开那块说明。 */
  brief?: boolean
}

/**
 * 最近按过的一串键和它跑了什么(emacs 的 `C-h l`)。**只有带修饰的键和前缀序列**,打的字不在里面。
 *
 * `own` = 没有登记成命令的一记,归焦点所在那块地方自己处理(或者真没绑);`undefined` = 前缀后面没有这一串;
 * `cancel` = 前缀按到一半撤了;`refused` = 是这条命令,但那会儿在那儿用不了。
 */
export interface PressedKeys {
  seq: readonly string[]
  action: KeybindAction | null
  end: 'ran' | 'own' | 'undefined' | 'cancel' | 'refused'
}

/** 问键问到哪儿了:还没到底(接着读下一记),或者有答案了。`seq` 恒是**完整**的一串,打头那记也在里面。 */
export type DescribeStep = { kind: 'more'; seq: string[] } | { kind: 'done'; seq: string[]; desc: KeyDescription }

/**
 * 「这记键是什么」读到了一记。emacs 的 `C-h k` 读的是**一整串**:落在前缀上就接着等,直到走到
 * 一条命令、或者走到没绑的地方。
 *
 * **没有「取消」这一记**(真 emacs 也没有,`C-h k C-g` 答的是 keyboard-quit):每一记都是被问的键。
 * 等待因此一定会结束 —— 树是有限深的,而不在树上的那一记当场就有答案。
 *
 * 前缀里的每一步都问 resolveLeaderKey,不另写一份:两边一分岔,答的就是一件不会发生的事。
 */
export function describeStep(p: {
  /** 已经按过的那几记;空 = 这是第一记。 */
  seq: readonly string[]
  sig: string
  digit: number | null
  stack: LayerStack
  bindings: Readonly<Record<KeybindAction, string>>
  leaderKeys: Partial<Record<KeybindAction, string>>
  /** 前缀键在设置里开着吗。 */
  leaderOn: boolean
  /** ⌃C 只在 mac 上是前缀根。 */
  mac: boolean
}): DescribeStep {
  const { sig, digit, bindings, leaderKeys } = p
  const seq = [...p.seq, sig]
  const leaderSig = bindings['leader']
  if (p.seq.length === 0) {
    if (p.leaderOn && sig && (sig === leaderSig || leaderRootAt(sig, p.stack, p.mac))) return { kind: 'more', seq }
    return { kind: 'done', seq, desc: describeKey(sig, digit, p.stack, bindings, leaderSig) }
  }
  // 用户那个前缀键不算路径的一段,⌃X 这种根算(见 leader.ts 的 leaderCrumbs)。
  const path = p.seq[0] === leaderSig ? p.seq.slice(1) : p.seq
  const d = resolveLeaderKey({
    // 前缀树里的 num 是 1–9(第几个标签),没有第 0 个。
    sig, key: '', repeat: false, digit: digit || null, path, leaderSig, cancelSig: bindings['cancel'], leaderKeys, layers: p.stack
  })
  const done = (desc: KeyDescription): DescribeStep => ({ kind: 'done', seq, desc })
  switch (d.kind) {
    case 'descend':
      return { kind: 'more', seq }
    case 'fire':
    case 'elsewhere': {
      if (d.kind === 'fire' && d.digit !== null) return done({ kind: 'family', id: d.action, digit: d.digit })
      const level = leaderLevel(path, leaderKeys)
      const node = level.find((n) => n.key === sig) ?? level.find((n) => n.key === 'num')
      const all = (node as Extract<LeaderNode, { kind: 'action' }>).candidates
      const { layers } = all.find((c) => c.action === d.action) ?? all[0]
      const active = d.kind === 'fire'
      return done({
        kind: 'command', id: d.action, layers, active, alsoIn: active ? [] : all.map((c) => c.action).filter((a) => a !== d.action)
      })
    }
    case 'ascend':
      return done({ kind: 'prefix', does: 'back' })
    case 'expand':
      return done({ kind: 'prefix', does: 'expand' })
    case 'exit':
      if (d.reason === 'cancel') return done({ kind: 'prefix', does: 'cancel' })
      // 前缀后面反手一记 ⌘ 组合:前缀作废,那一记按它自己的意思走 —— 答案也是它自己的。
      return d.retry ? describeStep({ ...p, seq: [] }) : done({ kind: 'none' })
    case 'page':
    case 'stay':
      // 到不了:翻页要面板摊开着(这里没传 full),单独的修饰键、输入法吃掉的那一记、自动重复
      // 调用方已经挡在外面了。
      return { kind: 'more', seq: [...p.seq] }
  }
}
