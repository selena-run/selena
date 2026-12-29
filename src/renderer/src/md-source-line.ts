// 「预览里选中的这段字,在 md 源文件的第几行」—— 给文档评论写 `path:line` 用(doc-comment.tsx)。
//
// 渲染出来的 HTML 上没有行号,往公共解析器里塞属性的代价见 md-blocks.ts 文件头。所以分两步对:
//   ① 顶层块:`blockSpans` + `alignBlocks`,和块编辑同一套,知道选区首尾各在哪一块的源区间里;
//   ② 块里面:拿选区那一端所在的**一整截可见文字**(代码块里是一整行)去源文本里找。同样的字
//      在这一块里可能出现好几次 —— 渲染那边和源文本这边**次数相等**时按次序对,不等(链接地址里
//      也有这几个字、被转义过)就认不准。
// 认不准就退一档报整块的行区间;连块都对不齐又找不准,就不给行号。报错行号比不报更坏:
// AI 会照着去改那一行。

import { alignBlocks, blockSpans, blockText, type BlockSpan } from './md-blocks'
import { pointOffset, streamText } from './text-comment'

const lineAt = (src: string, pos: number): number => {
  let n = 1
  for (let i = src.indexOf('\n'); i >= 0 && i < pos; i = src.indexOf('\n', i + 1)) n++
  return n
}

const allOf = (hay: string, needle: string): number[] => {
  const out: number[] = []
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i)
  return out
}

/** 正文里的一个字(`node` 的第 `off` 个)在源文本里的行号。`unit` ↔ `[from, to)` 是已经对上的那一块。 */
function exactLine(src: string, unit: Element, from: number, to: number, node: Text, off: number): number | null {
  const at = pointOffset(unit, node, off)
  if (at == null) return null
  // 代码块被高亮切成了一堆小 span,一个 span 里的字太短、到处都是 —— 按整行认。
  const pre = node.parentElement?.closest('pre')
  const box = pre && unit.contains(pre) ? streamText(pre) : node.data
  const inBox = pre && unit.contains(pre) ? pointOffset(pre, node, off)! : off
  const a = box.lastIndexOf('\n', inBox - 1) + 1
  const b = box.indexOf('\n', inBox)
  const line = box.slice(a, b < 0 ? box.length : b)
  const chunk = line.trim()
  if (!chunk) return null
  const seen = allOf(streamText(unit), chunk)
  const k = seen.indexOf(at - inBox + a + (line.length - line.trimStart().length))
  const real = allOf(src.slice(from, to), chunk)
  return k < 0 || real.length !== seen.length ? null : lineAt(src, from + real[k])
}

// 编辑框每敲一个字都会重画「评的是哪儿」,别每次都把整份文档重新切一遍。
let last: { src: string; spans: BlockSpan[] | null } | null = null
const spansOf = (src: string): BlockSpan[] | null => (last?.src === src ? last : (last = { src, spans: blockSpans(src) })).spans

/** 选中的那段(`range`,两端都在文字节点上)→ 源文件里的行区间(1 起,含尾)。认不出来 ⇒ {}。 */
export function sourceLines(src: string, host: Element, range: Range): { line?: number; endLine?: number } {
  const spans = spansOf(src)
  const els = spans && alignBlocks(host, spans)
  const at = (node: Node, off: number, edge: 'first' | 'last'): number | null => {
    const i = els ? els.findIndex((el) => el.contains(node)) : -1
    const span = i >= 0 ? spans![i] : null
    const hit =
      node.nodeType === Node.TEXT_NODE
        ? exactLine(src, i >= 0 ? els![i] : host, span?.start ?? 0, span?.end ?? src.length, node as Text, off)
        : null
    if (hit != null || !span) return hit
    return edge === 'first' ? lineAt(src, span.start) : lineAt(src, span.start + blockText(src, span).length)
  }
  const a = at(range.startContainer, range.startOffset, 'first')
  const b = at(range.endContainer, range.endOffset - 1, 'last')
  if (a == null || b == null || b < a) return {}
  return { line: a, ...(b !== a ? { endLine: b } : {}) }
}
