// 撤销环在**渲染层**的这一半:每个字段自己一份环、什么时候记一步、哪些字合成一步。
//
// 纯逻辑在 `emacs/undo-ring.ts`(环怎么长、撤销/重做怎么走);这里只管它管不了的事:
// **谁是当前这个字段的环**、从 DOM 上读快照、以及听浏览器自己改的那些字。
//
// ── 范围:这个框里发生的每一次改动 ────────────────────────────────────────
// 两个来源进**同一条**环,少一半都不行:
//   · 改字命令(⌃K ⌃Y ⌥U……)最终都调 text-edit.ts 的 `replaceIn`,它动手之前调
//     `checkpointBeforeEdit`;
//   · 打字、删字、粘贴、拖放、组字是浏览器自己改的,靠下面 document 上那几个监听记。
// 只记命令的话,「⌃K → 打一段字 → ⌃/」会把后打的字连同那次 ⌃K 一起抹掉 —— 环里根本
// 不知道中间打过字。
//
// ⌘Z 走的也是这一条。浏览器另有一份自己的历史,记着这些框的那份一律不用:它看不见改字命令,
// ⌃K 之后就撤不动了;又是整个页面共一份,光标在别处也会去改输入框的草稿;代码换过值它不知道,
// 发送之后撤几下再重做,发出去的话会翻回来、还重复一遍(都在 e2e/undo-one-history-probe.mjs
// 的对照组里量着)。键盘上的 ⌘Z 是 ⌃/ 的第二个键(shared/key-aliases.ts);「编辑」菜单和浏览器自己起的
// 那几路在 undo-routes.ts 拦下,转到这儿。密码框、数字框没有环,照旧用浏览器的。
//
// ── 为什么是 per-field,不是像杀死环那样全局一份 ──────────────────────────
// 真正的 emacs 里撤销历史是**每个 buffer 自己一份**(kill-ring 才是全局共享的,那是
// 它本来的设计:剪贴板式的东西天生该跨缓冲区)。草稿纸的撤销历史混进输入框的撤销历史
// 会是一个没人能用的功能,所以这儿按**字段本身**分——WeakMap,字段没了环跟着被回收,
// 不用再管清理。
//
// ── 哪些合成一步(照 emacs 的 amalgamate)─────────────────────────────────
// 一个一个打进去的字,最多 20 个一步;一个一个删掉的同样。换行、粘贴、拖放、一次进来
// 好几个字、光标跳走、跑过任何一条 emacs 命令、失焦,都断开。组字一次一步:从
// compositionstart 之前到 compositionend 之后,中间的拼音不进环。改字命令一条一步,
// 带着 ⌃U n 也是一步(它自己一次算完)。
//
// ── 有人绕过事件写值怎么办 ────────────────────────────────────────────────
// 发送后清空、换草稿都是 React 直接换掉 value,一个事件都没有。认法是记住
// **上次亲眼看到的值**(`seen`),下一次再看时对不上,就说明中间有人写过 —— 整条环作废。
// 宁可撤不动,也不能把发出去的话、另一份草稿撤回到眼前这个框里。
// 代码要**替人改同一份草稿**(选中一条候选、插一段文字)又想让它撤得回来,就走 text-edit.ts
// 的 `replaceIn`,别自己 setState:它派 input 事件,受控组件照样收得到。
//
// ⚠️ **这个模块不碰 DOM 的写**:真的把值写回 DOM 是 text-edit.ts 的 `writeValue`(写完告诉
// 这儿一声,见 `noteWritten`),这样避免两个文件互相导入。

import {
  emptyUndoRing,
  landed,
  pushUndo,
  undoStep,
  redoStep,
  type UndoRing,
  type UndoSnapshot
} from './emacs/undo-ring'

type Field = HTMLTextAreaElement | HTMLInputElement

interface Track {
  ring: UndoRing
  /** 上次亲眼看到的样子。它同时就是「这一次改动之前」的样子 —— 每次改动前后各看一眼。 */
  seen: UndoSnapshot | null
  /** 正在合的那一串:哪种改动、几个字了、接下来的一个该落在哪儿。`null` = 下一个字另起一步。 */
  run: { type: string; count: number; at: number } | null
  /** 组字开始之前的样子;`null` = 没在组字。 */
  composing: UndoSnapshot | null
}

/** 活着的环,一个字段一份。 */
const tracks = new WeakMap<Field, Track>()

/** emacs 的 `amalgamating-undo-limit`。 */
const AMALGAMATE = 20

/** 有选区、能打字的几种 input。number / date 那几种读不出选区;**password 刻意不在里面**。 */
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel'])

/**
 * 是不是一个「人在里面打字」的框。不算的:密码框,以及代码编辑器和终端藏着接键盘的那个
 * textarea(里面不是人看见的正文)。
 */
export function isTextField(el: EventTarget | null): el is Field {
  if (!(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && TEXT_TYPES.has(el.type)))) return false
  return !el.closest('.monaco-editor, .xterm')
}

/**
 * 这个字段的环;`null` = 不是打字的框,不记它,也不撤它。
 *
 * ⚠️ **不看 readOnly**。真只读的框人改不了字,本来就没有步可记;而 mac 上按 ⌥U(死键)时,
 * alt-glyph-guard 会把正在写的框**临时**置成只读 100ms,命令恰好在这段里改字 —— 照只读跳过
 * 的话,那次改字没记上,下一眼还会被当成外部写值、把整条历史清掉。撤不撤得动另说,见 `step`。
 */
function trackOf(el: EventTarget | null): Track | null {
  if (!isTextField(el)) return null
  let t = tracks.get(el)
  if (!t) tracks.set(el, (t = { ring: emptyUndoRing(), seen: null, run: null, composing: null }))
  return t
}

function snapshotOf(el: Field): UndoSnapshot {
  return {
    value: el.value,
    selectionStart: el.selectionStart ?? 0,
    selectionEnd: el.selectionEnd ?? 0
  }
}

/** 看一眼。和上次看到的对不上 = 有人绕过事件写过值,整条环作废(见文件头)。 */
function look(t: Track, el: Field): void {
  const now = snapshotOf(el)
  if (t.seen && t.seen.value !== now.value) {
    t.ring = emptyUndoRing()
    t.run = null
    t.composing = null
  }
  t.seen = now
}

type Typing = (el: Field, type: string, pre: UndoSnapshot, now: UndoSnapshot) => void
let onTyped: Typing | null = null

/** 浏览器每改完一次字就报一声(组字只在落定时报一次)。录宏在听;返回停下。 */
export function watchTyping(f: Typing): () => void {
  onTyped = f
  return () => {
    if (onTyped === f) onTyped = null
  }
}

/** 断开:后面的字另起一步。还在组字的话,那次组字到此为止,算一步(取消掉的不算)。 */
function settle(t: Track, el: Field): void {
  look(t, el)
  if (t.composing && t.composing.value !== el.value) {
    const now = snapshotOf(el)
    t.ring = landed(pushUndo(t.ring, t.composing), now)
    onTyped?.(el, 'insertCompositionText', t.composing, now)
  }
  t.composing = null
  t.run = null
}

/** 浏览器刚改完一次:接到正在合的那一串上,或者另起一步。 */
function record(t: Track, el: Field, type: string): void {
  const pre = t.seen
  const now = snapshotOf(el)
  t.seen = now
  if (!pre || pre.value === now.value) return
  onTyped?.(el, type, pre, now)
  const caretOnly = pre.selectionStart === pre.selectionEnd
  const put = now.value.slice(pre.selectionStart, now.selectionStart)
  // 按**真的进去了什么**判,不看事件的 `data`:execCommand 插换行时它是 null。
  const single =
    type === 'insertText'
      ? [...put].length === 1 &&
        put !== '\n' &&
        now.value.length === pre.value.length - (pre.selectionEnd - pre.selectionStart) + put.length
      : (type === 'deleteContentBackward' || type === 'deleteContentForward') && caretOnly
  const run = t.run
  if (single && caretOnly && run?.type === type && run.count < AMALGAMATE && run.at === pre.selectionStart) {
    run.count++
    run.at = now.selectionStart
    t.ring = landed(t.ring, now)
    return
  }
  // 在框里拖着文字挪位置是一删一插两记 input:插的那半并进删的那半,不然撤一步停在字没了的样子。
  const moved = type === 'insertFromDrop' && run?.type === 'deleteByDrag'
  t.ring = landed(moved ? t.ring : pushUndo(t.ring, pre), now)
  t.run = single || type === 'deleteByDrag' ? { type, count: 1, at: now.selectionStart } : null
}

/**
 * 在 `replaceIn` 真正改字**之前**调——记一个"改之前长这样"的检查点。
 *
 * ⚠️ 改字命令只有这一个写入口。单一入口才保证「改字管线上每一条命令都留了一步」这件事
 * 不会因为漏调而悄悄破了个洞(同 kill-ring.ts 的 noteOtherCommand 只有一个入口是同一条纪律)。
 */
export function checkpointBeforeEdit(el: Field): void {
  const t = trackOf(el)
  if (!t) return
  settle(t, el)
  t.ring = pushUndo(t.ring, snapshotOf(el))
}

/** 同上,但这一次改动算在最近那一步里,不另起一步(整块挪缩进,连着按几下算一次)。 */
export function continueStep(el: Field): void {
  const t = trackOf(el)
  if (!t) return
  settle(t, el)
  const top = t.ring.past.at(-1)
  if (!top) return checkpointBeforeEdit(el)
  // 「改完停在哪儿」抹掉,等下写完重新记。
  t.ring = { ...t.ring, past: [...t.ring.past.slice(0, -1), { ...top, far: undefined }] }
}

/** 最近记下的那一步。换了一个 = 中间有过改动,哪怕字又改回了原样(打一个字再退掉)。 */
export const lastStep = (el: Field): UndoSnapshot | undefined => trackOf(el)?.ring.past.at(-1)

/** `writeValue` 写完、派 input 之前调:这次是自己人写的,别当成外部写值,也别当成打字再记一步。 */
export function noteWritten(el: Field): void {
  const t = trackOf(el)
  if (!t) return
  t.seen = snapshotOf(el)
  // 还没记「改完停在哪儿」的只有刚被 checkpointBeforeEdit 记下的那一步;撤销自己写回来的早就有了。
  const top = t.ring.past[t.ring.past.length - 1]
  if (top && !top.far) t.ring = landed(t.ring, t.seen)
}

/** 正在这个框里组字吗。 */
export const composingIn = (el: Field): boolean => !!trackOf(el)?.composing

/** 跑了一条 emacs 命令(哪怕它没改字):连打断开。 */
export function undoBoundary(el: Field): void {
  const t = trackOf(el)
  if (t) settle(t, el)
}

/** 这个框的整条历史,交给另一个框接着用(见 `adoptHistory`)。 */
export function takeHistory(el: Field): UndoRing {
  const t = trackOf(el)
  if (!t) return emptyUndoRing()
  settle(t, el)
  return t.ring
}

/**
 * 接过另一个框的历史。只给「同一份字换了个框来装」用(草稿纸收起再打开),字得先摆好且一模一样 ——
 * 不一样的话,撤一步就把别处的字写进来了。这一条由调用方核。
 */
export function adoptHistory(el: Field, ring: UndoRing): void {
  const t = trackOf(el)
  if (!t) return
  settle(t, el)
  t.ring = ring
}

function step(el: Field, walk: typeof undoStep): UndoSnapshot | null {
  const t = trackOf(el)
  if (!t || el.readOnly || el.disabled) return null
  settle(t, el)
  const r = walk(t.ring, snapshotOf(el))
  if (!r) return null
  t.ring = r.ring
  return r.snapshot
}

/**
 * `C-/` 该恢复到的样子。`null` = 没什么可撤的。
 *
 * ⚠️ 只翻环、不写 DOM——调用方(emacs-keys.ts 的 runUndoCommand)负责真的把这份快照
 * 用 `writeValue` 写回字段。别用 `el.value = …` 写:那是外部写值,下一眼就把环作废了。
 */
export function computeUndo(el: Field): UndoSnapshot | null {
  return step(el, undoStep)
}

/** `C-⇧/` 的重做,形状和 `computeUndo` 完全对称。 */
export function computeRedo(el: Field): UndoSnapshot | null {
  return step(el, redoStep)
}

// ── 听浏览器自己改的那些字 ──────────────────────────────────────────────────
//
// 「改之前的样子」取自 keydown 和 beforeinput,两个都要:鼠标粘贴、拖放没有 keydown;
// `execCommand` 插的字(⌃J 换行、Tab 采用灰字)**没有 beforeinput**。真 Electron 里录过。
// 挂捕获阶段:要赶在 React 的 onKeyDown / onChange 之前看 —— 那里面随时可能换掉值。

function onEvent(e: Event): void {
  const t = trackOf(e.target)
  if (!t) return
  const el = e.target as Field
  if (e.type === 'compositionstart') {
    settle(t, el)
    t.composing = t.seen
    return
  }
  if (e.type === 'compositionend' || e.type === 'focusout') {
    settle(t, el)
    return
  }
  const { isComposing, inputType } = e as InputEvent
  if (t.composing) {
    if (isComposing) {
      // 只跟上、不记步:拼音不进环。
      if (e.type === 'input') t.seen = snapshotOf(el)
      return
    }
    // 组字中途被代码写了值,组字就无声收场了(不派 compositionend)。
    settle(t, el)
  }
  // 没有 inputType 的 input 是代码自己派的:自家的 `writeValue`(已经 noteWritten 过,看一眼
  // 什么都不会发生),或者别处写完值补的一记 —— 那就是外部写值。
  if (e.type === 'input' && inputType) record(t, el, inputType)
  else look(t, el)
}

const EVENTS = ['keydown', 'beforeinput', 'input', 'compositionstart', 'compositionend', 'focusout']

// 模块一加载就挂:要赶在任何一个框里打第一个字之前,等第一次按 ⌃/ 再挂就晚了。
// 主窗口和秘书那块独立 view 的入口都经 emacs-keys.ts 带到这儿。
if (typeof document !== 'undefined') {
  for (const type of EVENTS) document.addEventListener(type, onEvent, true)
  // 只在 dev 有:不摘的话热更新之后旧模块的监听还在,对着一份没人读的环白记。
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      for (const type of EVENTS) document.removeEventListener(type, onEvent, true)
    })
  }
}
