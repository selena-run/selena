// 把富文本摊平成一串字 —— 和输入框的 `value` 同一个形状。
//
// 「一个词到哪儿为止」(emacs/word.ts 的 wordEdge)、「大小写改成什么」(text-edit.ts 的 editPatch)都是
// 照「一串字 + 偏移」写的。富文本里的一个词却可能横跨好几个节点(后半个词加粗、一段是链接),
// 在单个节点里数会数短。所以先摊平、照那两份规则算出偏移,再落回节点上。
//
//   · 段与段之间、段内强制换行各占一个 `\n` —— 和输入框一样,按词走会跨过去;
//   · 图片、分隔线、表格、代码块各占一个空格:光标越得过去,但它们不是字,`holes` 记着位置,
//     要剪字的人自己避开(剪贴环里放不下它们)。
//
// `$` 开头 = 只能在 Lexical 的读 / 写回合里调(Lexical 自己的命名约定)。

import {
  $getRoot,
  $isDecoratorNode,
  $isElementNode,
  $isTextNode,
  $setSelection,
  type LexicalNode,
  type PointType,
  type RangeSelection
} from 'lexical'

export interface FlatText {
  text: string
  /** 图片、表格这类整块的东西占的那几格。 */
  holes: number[]
  /** 每一片叶子(文字、换行、整块的东西、空段落)占着 `[from, to]`。 */
  leaves: { node: LexicalNode; from: number; to: number }[]
}

export function $flattenText(): FlatText {
  const flat: FlatText = { text: '', holes: [], leaves: [] }
  let last: LexicalNode | null = null
  const visit = (node: LexicalNode): void => {
    if ($isElementNode(node) && !node.isEmpty()) return node.getChildren().forEach(visit)
    let block = $isElementNode(node) ? node : node.getParentOrThrow()
    while (block.isInline()) block = block.getParentOrThrow()
    if (last && !block.is(last)) flat.text += '\n'
    last = block
    const from = flat.text.length
    if ($isDecoratorNode(node)) flat.holes.push(from)
    flat.text += $isDecoratorNode(node) ? ' ' : node.getTextContent()
    flat.leaves.push({ node, from, to: flat.text.length })
  }
  visit($getRoot())
  return flat
}

/** 选区的一头在那串字里是第几个。 */
export function $offsetOf(flat: FlatText, point: PointType): number {
  const node = point.getNode()
  const leaf = (n: LexicalNode): FlatText['leaves'][number] => flat.leaves.find((l) => l.node.is(n))!
  if (point.type === 'text' || !$isElementNode(node)) return leaf(node).from + point.offset
  // 元素型的点落在两个孩子之间:取后面那个的开头,后面没有了就取最后一片叶子的末尾。
  const next = node.getChildAtIndex(point.offset)
  if (next) return leaf(($isElementNode(next) && next.getFirstDescendant()) || next).from
  return leaf(node.getLastDescendant() ?? node).to
}

/** 把选区的一头放到第 `at` 个。 */
export function $setOffset(flat: FlatText, point: PointType, at: number): void {
  const fits = flat.leaves.filter((l) => l.from <= at && at <= l.to)
  const { node, from } = fits.find((l) => $isTextNode(l.node)) ?? fits[0]
  if ($isTextNode(node)) point.set(node.getKey(), at - from, 'text')
  else if ($isElementNode(node)) point.set(node.getKey(), 0, 'element')
  else point.set(node.getParentOrThrow().getKey(), node.getIndexWithinParent() + (at > from ? 1 : 0), 'element')
}

export function $select(flat: FlatText, selection: RangeSelection, anchor: number, focus = anchor): void {
  $setOffset(flat, selection.anchor, anchor)
  $setOffset(flat, selection.focus, focus)
}

/**
 * 删掉 `[from, to)`,光标停在那儿。
 *
 * ⚠️ 别把当前选区摆成这一段再 `removeText`:Lexical(0.48)把后一段并上来时会拿当前选区对位,
 * 而那时它的一头还指着已经截短的那片文字 —— 从空段落删到下一段中间就抛错,这一记之后编辑器
 * 整个乱掉。所以当前选区先收到开头,删的活交给一份副本。
 */
export function $removeRange(flat: FlatText, selection: RangeSelection, from: number, to: number): void {
  const range = selection.clone()
  $select(flat, range, from, to)
  $select(flat, selection, from)
  range.removeText()
  $setSelection(range)
}

/**
 * 改好几段(`cuts` 从前往后、互不重叠,不碰换行和整块的东西),各片文字的格式不动。光标由调用方另摆。
 * 从后往前改:前面那几片的位置就还是摊平时的。光是插字的,跟着它前面那片文字的格式走。
 */
export function $replaceAll(flat: FlatText, selection: RangeSelection, cuts: readonly (readonly [number, number, string])[]): void {
  for (const [from, to, insert] of [...cuts].reverse()) {
    if (from < to) $rewrite(flat, selection, { from, to, insert })
    else {
      const texts = flat.leaves.filter((l) => $isTextNode(l.node) && l.from <= from && from <= l.to)
      const leaf = texts.find((l) => l.from < from) ?? texts[0]
      if (leaf && $isTextNode(leaf.node)) leaf.node.spliceText(from - leaf.from, 0, insert)
    }
  }
}

/** 把 `[from, to)` 改成 `insert`,各片文字的格式不动,光标停在改完的末尾。 */
export function $rewrite(
  flat: FlatText,
  selection: RangeSelection,
  { from, to, insert }: { from: number; to: number; insert: string }
): void {
  const hit = flat.leaves.filter((l) => $isTextNode(l.node) && l.from < to && l.to > from)
  for (const l of hit) {
    const a = Math.max(l.from, from)
    const b = Math.min(l.to, to)
    // 长度变了的(ß → SS)多出来的都归最后一片。
    const piece = insert.slice(a - from, l === hit.at(-1) ? undefined : b - from)
    if ($isTextNode(l.node) && piece !== flat.text.slice(a, b)) l.node.spliceText(a - l.from, b - a, piece)
  }
  $select($flattenText(), selection, from + insert.length)
}
