// 撤销环的纯逻辑 —— 环怎么长、检查点怎么记、撤销/重做怎么走。DOM 相关的那几件事
// (谁是当前这个字段的环、打的字哪些合成一步、写值本身)归渲染层那一半管
// (src/renderer/src/undo-ring.ts),范围也写在那个文件头上。

/** 一个检查点:某一刻这个字段的值 + 光标/选区。 */
export interface UndoSnapshot {
  value: string
  selectionStart: number
  selectionEnd: number
  /**
   * 这一步**另一头**的光标:在 past 里是改完之后停在哪儿,在 future 里是改之前。撤销和重做都落在
   * 改动的那一处,不落在按下键那一刻光标碰巧待着的地方(Emacs 就是这样)。
   */
  far?: readonly [start: number, end: number]
}

/** 一个字段自己的撤销环:past 是能撤的(越靠后越新),future 是能重做的。 */
export interface UndoRing {
  readonly past: readonly UndoSnapshot[]
  readonly future: readonly UndoSnapshot[]
}

export function emptyUndoRing(): UndoRing {
  return { past: [], future: [] }
}

/**
 * 环的深度上限。真正的 emacs 的 undo-list 理论上不限长度,这儿设一个上限纯粹是防内存——
 * 草稿纸/输入框这种寿命长的字段,不设上限的话一天下来能攒出成百上千条快照。
 * 200 步对日常使用绰绰有余,真攒到这个数,最早那几条多半也没人会去撤了。
 */
const MAX_DEPTH = 200

/**
 * 一个字段的历史总共能占多少字。每一步存的都是**整份正文**,只按步数封顶的话,草稿纸里贴
 * 一份 1MB 的日志再打几分钟字就是几百 MB。
 */
const MAX_CHARS = 2_000_000

/**
 * 记一个检查点(**改动之前**的状态)。任何新的改动都会清空 `future` ——
 * 分叉之后旧的「重做」不再对得上此刻的内容,留着只会撤/重做到一个不连贯的中间态。
 * emacs 自己的 undo-in-region 有更复杂的分叉保留规则,这儿不做那么深(具名边界)。
 *
 * 两道上限(步数、总字数)都从最旧的丢;最新那一条恒留着,哪怕它自己就超了 ——
 * 正文再大,刚做的那一步也得撤得回来。
 */
export function pushUndo(ring: UndoRing, snapshot: UndoSnapshot): UndoRing {
  const past = [...ring.past, snapshot].slice(-MAX_DEPTH)
  let from = past.length - 1
  let chars = snapshot.value.length
  while (from > 0 && (chars += past[from - 1].value.length) <= MAX_CHARS) from--
  return { past: past.slice(from), future: [] }
}

/** 最近记下的那一步改完了,光标停在 `caret`。 */
export function landed(ring: UndoRing, caret: UndoSnapshot): UndoRing {
  const top = ring.past.length - 1
  if (top < 0) return ring
  const far = [caret.selectionStart, caret.selectionEnd] as const
  return { ...ring, past: [...ring.past.slice(0, top), { ...ring.past[top], far }] }
}

/** 走过一步:`to` 是要恢复成的那份,`current` 换到对面那一摞去,光标记成这一步自己的那一头。 */
function turn(to: UndoSnapshot, current: UndoSnapshot): { snapshot: UndoSnapshot; back: UndoSnapshot } {
  const { far, ...snapshot } = to
  const [selectionStart, selectionEnd] = far ?? [current.selectionStart, current.selectionEnd]
  return {
    snapshot,
    back: { value: current.value, selectionStart, selectionEnd, far: [to.selectionStart, to.selectionEnd] }
  }
}

/**
 * 撤销一步。`current` 是撤销前的实际状态——要推进 `future` 里去,重做才找得回来。
 * `past` 空 = 没什么可撤,返回 `null`。
 */
export function undoStep(
  ring: UndoRing,
  current: UndoSnapshot
): { ring: UndoRing; snapshot: UndoSnapshot } | null {
  if (ring.past.length === 0) return null
  const { snapshot, back } = turn(ring.past[ring.past.length - 1], current)
  const past = ring.past.slice(0, -1)
  const future = [...ring.future, back]
  return { ring: { past, future }, snapshot }
}

/** 重做一步,形状和 `undoStep` 完全对称(past/future 对调)。 */
export function redoStep(
  ring: UndoRing,
  current: UndoSnapshot
): { ring: UndoRing; snapshot: UndoSnapshot } | null {
  if (ring.future.length === 0) return null
  const { snapshot, back } = turn(ring.future[ring.future.length - 1], current)
  const future = ring.future.slice(0, -1)
  const past = [...ring.past, back]
  return { ring: { past, future }, snapshot }
}
