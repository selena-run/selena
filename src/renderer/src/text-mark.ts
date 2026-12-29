// 输入框(textarea / input)里的 mark 与它的历史:谁是当前这个框的那一份、字改了怎么跟着挪、
// 什么时候失活。环怎么长、怎么转在 `emacs/mark-ring.ts`。
//
// ── 什么时候失活 ────────────────────────────────────────────────────────────
// 改了字(打字、删字、剪切、粘贴)、复制了、在框里点了鼠标。和代码编辑器同一套规则
// (editor/emacs-keys.ts),只差一条:焦点走了**不算** —— 浏览器把输入框的选区原样留着,
// 从 M-x 回来那段还亮着,这时说它没选中,屏幕和行为就对不上了。
//
// ⚠️ 失活不动画面上那段高亮。⌘C 之后浏览器本来就留着它,而点鼠标、改字它自己会收。
//
// ── 有人绕过事件写值怎么办 ──────────────────────────────────────────────────
// 发送后清空、换草稿是 React 直接换掉 value,一个事件都没有。认法和撤销环一样(undo-ring.ts):
// 记住上次亲眼看到的值,对不上就整份作废 —— 上一份草稿里的位置在这一份里什么都不是。

import {
  moveMarks, noMarks, pushMark, shiftPos, shiftSpots, spliceOf, squeezes, undoneCut, unsqueeze,
  type Marks, type Splice, type Squeeze
} from './emacs/mark-ring'

type Field = HTMLTextAreaElement | HTMLInputElement

const held = new WeakMap<Field, { marks: Marks<number>; seen: string }>()

/** 一趟换了好几处的:从 `before` 到 `after`,每一处怎么换的。 */
interface Sweep {
  before: string
  after: string
  spots: readonly Splice[]
}
/** 近的在前,只留最近几趟:每趟都存着前后两份全文。 */
const sweeps = new WeakMap<Field, readonly Sweep[]>()
const SWEEPS = 8

/**
 * 逐个替换换到这会儿,整趟是 `sweep`。撤销、重做一步走完整趟,光看前后两份文字只推得出「从头一处到末一处
 * 都变了」,夹在中间的标记会全挤到头一处。
 */
export function noteSweep(el: Field, sweep: Sweep): void {
  const older = (sweeps.get(el) ?? []).filter((w) => w.before !== sweep.before)
  sweeps.set(el, [sweep, ...older].slice(0, SWEEPS))
}

/**
 * 把标记挤到一起的那几刀,近的在前。删字一记一条,而一步撤最多合着 20 记(undo-ring.ts),所以留得比
 * `SWEEPS` 多;同样存着前后两份全文,贴了一大份日志的草稿纸按总字数少留几条。
 */
const squeezed = new WeakMap<Field, readonly Squeeze<string>[]>()
const CUTS = 50
const CUT_CHARS = 2_000_000

let undoing = false
/** 撤销往框里写字包在这里头:写回来的是剪掉的那一段,还是粘了一段一样的,光看前后文字分不出。 */
export function whileUndoing(write: () => void): void {
  undoing = true
  try {
    write()
  } finally {
    undoing = false
  }
}

/** 光标在选区的哪一头。没选中时两头是同一处。 */
export function fieldPoint(el: Field): number {
  return (el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd) ?? 0
}

/** 这个框此刻的 mark 与历史。 */
export function fieldMarks(el: Field): Marks<number> {
  const h = held.get(el)
  if (!h) return noMarks()
  if (h.seen !== el.value) {
    held.delete(el)
    return noMarks()
  }
  return h.marks
}

export function setFieldMarks(el: Field, marks: Marks<number>): void {
  held.set(el, { marks, seen: el.value })
}

/** 记下 `at`,不开始选 —— `⌃Y`、`⌥<`、搜索落定之前的位置都从这儿进历史。 */
export function pushFieldMark(el: Field, at: number): void {
  setFieldMarks(el, pushMark(fieldMarks(el), at))
}

function onEvent(e: Event): void {
  const el = e.target as Field
  const h = held.get(el)
  if (!h) return
  // beforeinput:字还没改,只看一眼有没有人从外面换过值。
  if (e.type === 'beforeinput') {
    fieldMarks(el)
    return
  }
  if (e.type === 'input' && h.seen !== el.value) {
    const goes = (from: string, to: string): Sweep | undefined => sweeps.get(el)?.find((w) => w.before === from && w.after === to)
    const back = goes(el.value, h.seen)
    const sweep = back ?? goes(h.seen, el.value)
    const cut = spliceOf(h.seen, el.value, fieldPoint(el))
    const shift = (p: number): number => (sweep ? shiftSpots(p, sweep.spots, !!back) : shiftPos(p, cut))
    const [before, after, was] = [h.seen, el.value, h.marks]
    const cuts = squeezed.get(el) ?? []
    const undone = undoing && !sweep && undoneCut(cuts, before, (c) => c.before === after)
    h.marks = undone ? unsqueeze(was, undone, shift) : moveMarks(was, shift)
    // 撤掉一次粘贴也是删字,前后两份还和剪那一刀一模一样 —— 撤销本身不记,记了就把那一刀顶掉。
    if (!undoing && !sweep && squeezes(was, cut)) {
      const others = cuts.filter((c) => c.before !== before || c.after !== after)
      squeezed.set(el, [{ before, after, was, now: h.marks }, ...others].slice(0, Math.max(SWEEPS, Math.min(CUTS, CUT_CHARS / before.length))))
    }
    h.seen = el.value
  }
  h.marks = { ...h.marks, active: false }
}

const EVENTS = ['beforeinput', 'input', 'mousedown', 'copy']

// 挂捕获阶段,理由同 undo-ring.ts:要赶在 React 的处理函数之前,它可能当场换掉值。
if (typeof document !== 'undefined') {
  for (const type of EVENTS) document.addEventListener(type, onEvent, true)
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      for (const type of EVENTS) document.removeEventListener(type, onEvent, true)
    })
  }
}
