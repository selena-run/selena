// `C-u` 前缀参数在渲染层的这一半:活着的那个等待态 + 订阅。
//
// 纯状态机在 `renderer/emacs/prefix-arg.ts`(4 → 16 → 64、数字怎么拼、上限、那句提示文案);
// 这里管三件它管不了的事:**谁是当前的等待态**、**界面怎么知道它变了**,以及**谁来取**。
//
// ── 一条命令只取一次,取在进门的地方 ─────────────────────────────────────────
// Emacs 里参数只归紧接着的那一条命令,那条命令认不认数字都算用掉了。命令从两个门进来:
//   · **按键** —— 渲染层自己认出来的那些,由各自的分发器取(emacs-keys.ts / use-keymap.ts /
//     editor/emacs-keys.ts),取完传给执行的那个函数;
//   · **主进程送来的** —— ⌥M 前缀树、M-x、宏重放、⌘1,全走 `window.api.shortcuts.onXxx`。
//     `startCommandArgs` 抢在所有订阅者前面取走,处理的人用 `commandArg()` 读。不认数字的
//     什么都不用做:它已经被取走丢掉了。
// 两个门都没人来取的(按了个谁都不认的键、焦点走了、前缀键按到一半取消),由下面 `set` 里
// 那几道兜底收掉 —— 底栏那句 `C-u 3-` 挂着不走,后面打的数字就一个个不见了。

import {
  describeArg,
  finishArg,
  NO_ARG,
  numberOf,
  pressDigit,
  pressDigitKey,
  pressMinus,
  pressMinusKey,
  pressUniversal,
  toArg,
  type Arg,
  type Given,
  type PrefixArg
} from './emacs/prefix-arg'
import { message } from './echo'
import { REPEATABLE_ACTIONS } from '../../shared/commands'
import { KEYBIND_SHORT } from '../../shared/keybinds'
import type { KeybindAction } from '../../shared/store'

let cur: PrefixArg | null = null
const subs = new Set<(hint: string) => void>()

/**
 * 换等待态的**唯一**出口。
 *
 * 等着的时候顺带听两样,平时一个监听都没有:
 *   · 焦点一走参数就作废 —— 不然在编辑器里按了 ⌃U,点进输入框打的第一个数字会被吃掉。
 *     会挪走焦点的命令(M-x、底栏问一句)要在挪之前就把它取走,见 `carryArg`;
 *   · 一记键按完了还没人动它,也作废(`expire`)。
 */
function set(next: PrefixArg | null): void {
  if (!!next !== !!cur && typeof window !== 'undefined') {
    if (next) {
      window.addEventListener('focusout', dropArg, true)
      window.addEventListener('keydown', expire, true)
    } else {
      window.removeEventListener('focusout', dropArg, true)
      window.removeEventListener('keydown', expire, true)
    }
  }
  cur = next
  const hint = cur ? describeArg(cur) : ''
  for (const f of subs) f(hint)
}

function dropArg(): void {
  set(null)
}

/** 单按这些不算一记键 —— ⌃U 之后按住 ⌃ 正要按 N,参数得留着。 */
export const MODIFIERS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Fn'])

/** 这一刻的参数过 `ms` 还原样在那儿就收掉。又打了一位数字的话 `cur` 已经是另一个对象了。 */
function dropIfUntouched(ms = 0): void {
  const was = cur
  if (was) setTimeout(() => cur === was && set(null), ms)
}

/**
 * 按了一记谁都不认的键(列表里的方向键、焦点停在按钮上按字母)。
 *
 * 等这一记派发完再看,所以是宏任务 —— 微任务会插在两个监听之间跑,那时该来取的还没轮到。
 */
function expire(e: KeyboardEvent): void {
  if (!MODIFIERS.has(e.key)) dropIfUntouched()
}

/**
 * 订阅"等待态变了" —— 界面靠它把 `C-u 5-` 画出来。返回取消订阅。
 *
 * ⚠️ **这句提示不是装饰。** 等待态会吃掉裸数字键,而吃掉按键的状态不画出来,
 * 表现就是"按了 ⌃U 之后键盘不好使了" —— 和前缀键的提示面板是同一条纪律。
 */
export function onPrefixArg(f: (hint: string) => void): () => void {
  subs.add(f)
  f(cur ? describeArg(cur) : '')
  return () => {
    subs.delete(f)
  }
}

/** 此刻在等吗。 */
export function argPending(): boolean {
  return cur !== null
}

/** 按下 `⌃U`。 */
export function pushUniversal(): void {
  set(pressUniversal(cur))
}

/** 在等待态里按下 `-`。它此刻不是负号(没在等、或者已经打过数字)就返回 false。 */
export function pushMinus(): boolean {
  const next = cur ? pressMinus(cur) : undefined
  if (next === undefined) return false
  set(next)
  return true
}

/** 在等待态里按下一个数字。不在等待态、或者参数已经收口,就返回 false(这一记不该被吃)。 */
export function pushDigit(d: number): boolean {
  if (!cur || cur.closed) return false
  // 摊一份新的:数字到顶时 pressDigit 原样还回来,而 `expire` 靠"换没换对象"认这一记有没有人接。
  set({ ...pressDigit(cur, d) })
  return true
}

/** 按下 `⌃5`。没在等就从它开始等。 */
export function pushDigitKey(d: number): void {
  set({ ...pressDigitKey(cur, d) })
}

/** 按下 `⌃-`。 */
export function pushMinusKey(): void {
  set(pressMinusKey(cur))
}

/**
 * **取走**参数并结束等待态。没有参数给 `NO_ARG`。
 *
 * 叫 take 不叫 get 是因为它有副作用 —— 一个参数只作用于**紧接着的那一条命令**
 * (emacs 的语义)。留着不清的话下一条无关命令会莫名其妙地跑 5 遍。
 */
export function takeFullArg(): Arg {
  const arg = peekFullArg()
  if (carried) dropCarried()
  if (cur) set(null)
  if (arg.given) used = arg
  return arg
}

/** 只要数的:没给是 `null` —— 翻屏、切标签那些要分得清「没给」和「给了 1」。 */
export function takeOptionalArg(): number | null {
  return numberOf(takeFullArg())
}

/**
 * 同上,没给就当 1 —— 「重复 N 次」那些用它。
 *
 * ⚠️ 可能是 0 或负数(`⌃U 0`、`⌃U - 3`)。`'x'.repeat(-3)` 会抛,循环要写成 `i < n`。
 */
export function takeArg(): number {
  return takeFullArg().n
}

/** 看一眼下一条命令会拿到什么,不取走(录宏那一步先于命令到,得知道带没带参数)。 */
export function peekFullArg(): Arg {
  return carried ?? (cur ? finishArg(cur) : NO_ARG)
}

export function peekArg(): number | null {
  return numberOf(peekFullArg())
}

// ── ⌃X z 重复的时候,上一条命令带着几 ─────────────────────────────────────────
//
// Emacs 的 `repeat` 连参数一起重复:⌃U 4 ⌃N 之后每按一下 z 都再下四行。「上一条是谁」由主进程记
// (shortcut-router.ts 的 lastCommand),数字只有这儿知道。每来一条新命令先清掉,有人取走才记上 ——
// 新命令从两个门进来(见文件头),所以清也有两处:下一记按键,和主进程送来的下一条。

let used: Arg | null = null

/** 刚跑完的那条命令取走了什么(录宏要连着参数一起记)。没带是 null。 */
export const usedArg = (): Arg | null => used

/** 要再等一记键才做得完的(⌃Q):那一记不是新命令,把它带着的参数记回来,`⌃X z` 才照样重复。 */
export function keepUsedArg(arg: Arg): void {
  used = arg.given ? arg : null
}

function forgetUsed(e: KeyboardEvent): void {
  if (!pressing && !MODIFIERS.has(e.key)) used = null
}

/** 接下来这一下是鼠标点的,和上一记键带着几没关系。 */
export function dropUsedArg(): void {
  used = null
}

/**
 * 主进程要把 `last` 再发一遍,这是抢在它前面的那一声。肯重复的把数挂好,紧跟着来的那条命令会
 * 照常取走;不肯的在这儿说清楚 —— 按了 ⌃X z 却什么都没发生,和坏了没有区别。
 */
function onRepeat(last: string): void {
  if (!last) message('没有可以重复的命令(打的字不算)')
  else if (REPEATABLE_ACTIONS.has(last as KeybindAction)) carryArg(peekFullArg().given ? peekFullArg() : used)
  else message(`「${KEYBIND_SHORT[last as KeybindAction] ?? last}」不会连着重复 —— 要再来一次,按它自己的键`)
}

// ── 参数跟着命令走过一段异步 ────────────────────────────────────────────────
//
// M-x 得先把参数取走才能开输入框(焦点一挪等待态就作废),等人选中了哪条,命令又要去主进程
// 绕一圈才回来。这一格就是那一路上的参数:它不是等待态,不画提示、不吃数字键。

let carried: Arg | null = null

function dropCarried(): void {
  carried = null
  window.removeEventListener('keydown', dropCarried, true)
}

/**
 * 把参数交给**紧接着要发给主进程的那条命令**(在 `runCommand` 前一行调)。`null` = 没有。
 *
 * 有些命令在主进程里就做完了,不会有人回来取 —— 所以人再按下任何一记键它就作废。
 */
export function carryArg(given: Given): void {
  if (carried) dropCarried()
  const arg = toArg(given)
  if (!arg.given) return
  carried = arg
  window.addEventListener('keydown', dropCarried, true)
}

let pressing = false

/** 此刻派发的这一记是命令替人按的,不是人又按了一记 —— 「按了别的键就退出」的那些监听要放过它。 */
export const pressingForCommand = (): boolean => pressing

/** 当场合成一记键的那种(context-commands.ts):参数只在 `run` 跑着的时候有效。 */
export function withArg<T>(given: Given, run: () => T): T {
  const arg = toArg(given)
  carried = arg.given ? arg : null
  pressing = true
  try {
    return run()
  } finally {
    carried = null
    pressing = false
  }
}

/** 主进程送来的这一条带着几。`null` = 没给参数。只在订阅回调里**同步**读。 */
export function commandArg(): number | null {
  return numberOf(handed)
}

/** 同上,连「是不是光一个 ⌃U」一起 —— 要转手给别人执行的(M-x、就地命令)用它,别在半路丢掉。 */
export function fullCommandArg(): Arg {
  return handed
}

let handed: Arg = NO_ARG
let started = false

/** 这几条是通知,不是命令:前缀面板开合、⌘ 按住、录下一步、「这记键是什么」的回话、刚按完哪几记、要重复哪一条。 */
const NOT_COMMANDS: ReadonlySet<string> = new Set([
  'onLeader',
  'onModsFamily',
  'onMacroStep',
  'onDescribeKey',
  'onLossage',
  'onRepeat'
])

/** 这几条送来了也不算「又按了一条命令」:只是通报一声,或者(录宏开关)要由订阅的那边自己排先后。 */
const NOT_ARRIVALS: ReadonlySet<string> = new Set(['onMacroRecord', 'onZoomed', 'onLeaderUndefined'])

/** 等着的时候又来了这几条:它们是接着攒(⌃U ⌥M u = 16),不是拿这个参数去跑一条命令。留给它们自己接。 */
const ADDS_TO_ARG = /^(universal-argument|negative-argument|digit-argument \d)$/

const arrivals = new Set<(what: unknown) => void>()

/**
 * 主进程送来一条命令、还没有人执行它的那一刻。正占着键盘的临时态(isearch)靠它先收场:这类命令
 * 没有一记按键可听,不收的话 ⌃X U 撤销的就是那个看不见的框。`what` 是那条通道的载荷。
 */
export function onCommandArrive(f: (what: unknown) => void): () => void {
  arrivals.add(f)
  return () => {
    arrivals.delete(f)
  }
}

/**
 * 主进程送来的每一条命令都在这儿取一次参数。
 *
 * ⚠️ **必须抢在所有订阅者之前**(main.tsx 在挂 React 之前调):同一条通道上监听按登记先后跑,
 *    晚了的话处理的人读到的还是上一条命令的数。以后新加的 `onXxx` 自动算进来,不用登记。
 *
 * `other` = 来了一条自己不报名字的命令(连按到此为止,见 command-chain.ts)。就地执行的那些
 * 自己会报,而且 `⌃X z` 重复 `⌃L` 走的也是它,得接着往下数。
 */
export function startCommandArgs(other?: () => void): void {
  if (started) return // 开发时热更新会再跑一遍;订两份的话第二份取到的恒是空
  started = true
  for (const [name, on] of Object.entries(window.api.shortcuts) as [string, unknown][]) {
    if (!/^on[A-Z]/.test(name) || NOT_COMMANDS.has(name)) continue
    ;(on as (f: (what?: unknown) => void) => void)((what) => {
      used = null
      handed = cur && ADDS_TO_ARG.test(String(what)) ? NO_ARG : takeFullArg()
      if (name !== 'onLocalCommand') other?.()
      if (!NOT_ARRIVALS.has(name)) for (const f of [...arrivals]) f(what)
    })
  }
  window.addEventListener('keydown', forgetUsed, true)
  window.api.shortcuts.onRepeat(onRepeat)
  // 前缀键按到一半取消了(⌃G / 超时 / 按错):Emacs 里连参数一起作废。按成了的话,命令紧跟在
  // 这个信号后面就到,所以等一小会儿再看还在不在。
  window.api.shortcuts.onLeader((view) => {
    if (!view) dropIfUntouched(100)
  })
}

/**
 * **人按了 ⌃G / Esc** 要取消。返回"本来在不在等"。
 *
 * 只有这一条要说一声:按了个不认识的键、焦点切走那两种,人正在看自己按出来的结果。
 */
export function cancelArg(): boolean {
  if (!cur) return false
  set(null)
  message('数字参数取消了')
  return true
}

/** 带着参数的那一条没做成:正文不动(emacs 也是要么全做、要么不做),说一声。 */
export function sayNoRoom(arg: Arg): void {
  message(arg.n === 0 ? '参数是 0,什么都没动' : '没有那么多可以动的,这一下没做')
}

/** 参数是 0 或负数,而这一下是要打字。 */
export function sayNoText(n: number): void {
  message(`字打不出 ${n} 个,这一下没打`)
}

/** 重置(单测用)。 */
export function resetPrefixArg(): void {
  subs.clear()
  arrivals.clear()
  if (carried) dropCarried()
  used = null
  handed = NO_ARG
  started = false
  if (typeof window !== 'undefined') window.removeEventListener('keydown', forgetUsed, true)
  set(null)
}
