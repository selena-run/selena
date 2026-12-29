// **连按态** —— 按完一条命令不退出,接着只按一个键就能再来(Spacemacs 的 transient state、
// Emacs 的 `C-x e e` / `C-x z z`)。这里是表和判断,可变状态仍在 main/leader.ts。
//
// 它长在前缀等待态上面(LeaderState 的 hold):焦点在网页预览里时渲染层收不到键盘,而等待态本来就
// 是「主进程先看每一记键」,退出的那几条路(Esc、失焦、鼠标、超时)也是现成的。
//
// 和普通等待态的差别只有一条,但很要紧:**不认的键不吞**。连按态是「顺手再来几下」,接下来那一记
// 多半是正事 —— 退出,并且照常执行(Emacs 也是这样:`C-x z z C-p` 的 ⌃P 真的往上走一行)。
//
// ── 哪些进得来 ──────────────────────────────────────────────────────────────
// 只有**明着要的**:专门的入口(⌥M t . / z x / z f),和表里标了的那几条(⌥M w ]、⌥M T n、⌃X z、⌃X e、
// ⌃X ⌃+)。
// 普通的 ⌥M t l 不进 —— 切完标签多半就要打字,留在里面会把 n、p、d 吃掉。
//
// ⚠️ 依赖方向:store → **transient** → key-aliases → leader。这里不许反过来 import 那两个。

import type { KeybindAction } from './store'

export type TransientId = 'tabs' | 'pane' | 'font' | 'zoom' | 'skin' | 'repeat' | 'macro' | 'indent' | 'drag' | 'inflect' | 'multiline'

export interface TransientKey {
  /** 按哪几记(写法同前缀路径里的一段)。第一个是主键,其余是别名。 */
  sigs: readonly string[]
  /** 也认、但面板上不列的写法:从 ⌃X ⌃+ 进来的人,手还按着 ⌃。列出来只会让那一格变成一长串。 */
  also?: readonly string[]
  action: KeybindAction
  /**
   * 按住不放算不算一直按。只给「多几下也无妨」的:调宽、放大、换标签。关标签不给 ——
   * 手指慢抬半拍就关掉一排。不给的那几个,自动重复一律吞掉。
   */
  held?: true
}

export interface Transient {
  /** 面板抬头写的那个名字。 */
  name: string
  keys: readonly TransientKey[]
  /** `q` 退出。没有的那几个照 Emacs:那几个态不认 `q`,按下去就是退出、再打一个 q。 */
  q: boolean
}

export const TRANSIENTS: Readonly<Record<TransientId, Transient>> = {
  // 键照 Spacemacs 的 buffer 态:n / → 往后、p / N / ← 往前、d 关、数字直达;[ ] 和 u 是自取的。
  tabs: {
    name: '对话标签',
    q: true,
    keys: [
      { sigs: [']', 'n', 'arrowright'], action: 'next-tab', held: true },
      { sigs: ['[', 'p', 'arrowleft', 'shift+n'], action: 'prev-tab', held: true },
      { sigs: ['num'], action: 'select-tab' },
      { sigs: ['d'], action: 'close-tab' },
      { sigs: ['u'], action: 'reopen-tab' }
    ]
  },
  pane: {
    name: '调宽高',
    q: true,
    keys: [
      { sigs: [']'], action: 'pane-wider', held: true },
      { sigs: ['['], action: 'pane-narrower', held: true },
      { sigs: ['shift+]'], action: 'pane-taller', held: true },
      { sigs: ['shift+['], action: 'pane-shorter', held: true }
    ]
  },
  // 下面两张的键和 Spacemacs 的 scale-font / zoom-frm 一字不差。`=` 是没按 ⇧ 的 `+`。
  font: {
    name: '编辑器字号',
    q: true,
    keys: [
      { sigs: ['shift+=', '=', 'k'], also: ['ctrl+shift+=', 'ctrl+='], action: 'font-bigger', held: true },
      // ⌃⇧- 不在:它是撤销的第二个键(key-aliases.ts),连按到一半按它要的就是撤销。
      { sigs: ['-', 'shift+-', 'j'], also: ['ctrl+-'], action: 'font-smaller', held: true },
      { sigs: ['0'], also: ['ctrl+0'], action: 'font-reset' }
    ]
  },
  zoom: {
    name: '界面缩放',
    q: true,
    keys: [
      { sigs: ['shift+=', '=', 'k'], action: 'zoom-in', held: true },
      { sigs: ['-', 'shift+-', 'j'], action: 'zoom-out', held: true },
      { sigs: ['0'], action: 'zoom-reset' }
    ]
  },
  // Spacemacs 的 theme 态。那边还有 t / ↑(列出来挑):那要开一块带输入框的面板,留在态里会把打的字
  // 吃掉,所以挑一套走 ⌥M T s。
  skin: {
    name: '风格包',
    q: true,
    keys: [
      { sigs: ['n', 'arrowright'], action: 'next-skin' },
      { sigs: ['shift+n', 'p', 'arrowleft'], action: 'prev-skin' }
    ]
  },
  repeat: { name: '重复上一条', q: false, keys: [{ sigs: ['z'], action: 'repeat-last', held: true }] },
  macro: { name: '重放宏', q: false, keys: [{ sigs: ['e'], action: 'macro-play' }] },
  // h l H L 是 Spacemacs 往 Emacs 那张 indent-rigidly-map 里加的。`⇥` 和 `→` 分开写:带进来的那一记就是 ⇥,
  // 手指慢抬半拍不能一路往右挪。
  indent: {
    name: '挪缩进',
    q: false,
    keys: [
      { sigs: ['arrowleft', 'h'], action: 'indent-rigidly-left', held: true },
      { sigs: ['arrowright', 'l'], action: 'indent-rigidly-right', held: true },
      { sigs: ['tab'], action: 'indent-rigidly-right' },
      { sigs: ['shift+arrowleft', 'shift+h'], action: 'indent-rigidly-left-to-tab-stop', held: true },
      { sigs: ['shift+arrowright', 'shift+l'], action: 'indent-rigidly-right-to-tab-stop', held: true }
    ]
  },
  drag: {
    name: '挪行、挪词',
    q: true,
    keys: [
      { sigs: ['j', 'shift+j', 'arrowdown'], action: 'drag-stuff-down', held: true },
      { sigs: ['k', 'shift+k', 'arrowup'], action: 'drag-stuff-up', held: true },
      { sigs: ['h', 'shift+h', 'arrowleft'], action: 'drag-stuff-left', held: true },
      { sigs: ['l', 'shift+l', 'arrowright'], action: 'drag-stuff-right', held: true }
    ]
  },
  inflect: { name: '换命名写法', q: false, keys: [{ sigs: ['i'], action: 'string-inflection-all-cycle' }] },
  multiline: { name: '拆并括号', q: false, keys: [{ sigs: ['n'], action: 'multi-line' }] }
}

/** 改字的那几个态:改不改得了只有渲染层知道,做不成时由它来收(cancelLeader 的 `textOnly`)。 */
export const TEXT_TRANSIENTS: ReadonlySet<TransientId> = new Set<TransientId>(['indent', 'drag', 'inflect', 'multiline'])

/**
 * 专门进连按态的那几条,从 M-x 选中也一样进。`indent-rigidly` 带着 ⌃U n 时还真的挪一下,挪完就不留在态里了
 * (renderer/text-ops-run.ts);别的几条自己什么都不做。
 */
export const TRANSIENT_ENTRIES: Readonly<Partial<Record<KeybindAction, TransientId>>> = {
  'tab-transient': 'tabs',
  'font-transient': 'font',
  'zoom-transient': 'zoom',
  'indent-rigidly': 'indent',
  'drag-stuff-transient': 'drag',
  'inflection-transient': 'inflect',
  'multi-line-transient': 'multiline'
}

/**
 * 从前缀键按到这几条之后留在哪个态里(上面那几条入口也算)。跟着**命令**走 —— 用户把路径
 * 改到别处也一样留得下来。
 *
 * 只有某一处才留的(macro-play:⌃X e 留,⌥M k k 不留)写在 key-aliases.ts 那一格的 `stay` 上。
 */
export const STAY_AFTER: Readonly<Partial<Record<KeybindAction, TransientId>>> = {
  ...TRANSIENT_ENTRIES,
  'pane-narrower': 'pane',
  'pane-wider': 'pane',
  'pane-shorter': 'pane',
  'pane-taller': 'pane',
  'repeat-last': 'repeat',
  'drag-stuff-down': 'drag',
  'drag-stuff-up': 'drag'
}

/** 连按态里的一记键。各字段的含义同 leader.ts 的 LeaderPress。 */
export interface TransientPress {
  sig: string
  digit: number | null
  repeat: boolean
  cancelSig: string
}

export type TransientDecision =
  /** 再来一次,留在态里。 */
  | { kind: 'fire'; action: KeybindAction; digit: number | null }
  /** 什么都不做,留在态里,吞掉。 */
  | { kind: 'stay' }
  /** 退出。`retry` = 不是这个态的键,退出之后按它本来的意思接着走。 */
  | { kind: 'exit'; retry: boolean }

/** 连按态里这一记键该怎么办。单按修饰键、输入法吃掉的那种不到这儿(leader.ts 先挡掉)。 */
export function resolveTransientKey(id: TransientId, p: TransientPress): TransientDecision {
  const { keys, q } = TRANSIENTS[id]
  const fire = (k: TransientKey, digit: number | null): TransientDecision =>
    p.repeat && !k.held ? { kind: 'stay' } : { kind: 'fire', action: k.action, digit }
  const own = keys.find((k) => k.sigs.includes(p.sig) || k.also?.includes(p.sig))
  if (own) return fire(own, null)
  const nums = keys.find((k) => k.sigs.includes('num'))
  if (nums && p.digit !== null && p.sig === String(p.digit)) return fire(nums, p.digit)
  // 不是自己的键又在自动重复 ⇒ 只能是把人带进来的那一记还没松手(⌥M t . 的 `.`)。别的键第一下
  // 就已经退出了。放行的话,按得慢一点输入框里就多一串点。
  if (p.repeat) return { kind: 'stay' }
  const quit = p.sig === 'escape' || (!!p.cancelSig && p.sig === p.cancelSig) || (q && p.sig === 'q')
  return { kind: 'exit', retry: !quit }
}
