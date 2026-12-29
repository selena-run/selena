// @vitest-environment jsdom
//
// 预览里选中的字 → 源文件行号(md-source-line.ts)。正文用**真的** renderMarkdown 渲,不手写 HTML ——
// 手写的那份对得上不说明真渲染出来的对得上。

import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})
const { renderMarkdown } = await import('./ui-shared')
const { sourceLines } = await import('./md-source-line')
const { rangeAt, streamText } = await import('./text-comment')

const SRC = [
  '# 标题', // 1
  '', // 2
  '第一段第一行,', // 3
  '第一段第二行有 **粗体** 和 [端口](http://x/端口)。', // 4
  '', // 5
  '- 条目一', // 6
  '- 条目二 `code`', // 7
  '- 条目三', // 8
  '', // 9
  '```ts', // 10
  'const a = 1', // 11
  'const b = 1', // 12
  '```', // 13
  '', // 14
  '| 甲 | 乙 |', // 15
  '| --- | --- |', // 16
  '| 重复 | 重复 |', // 17
  '| 重复 | 收尾格 |', // 18
  '', // 19
  '最后 a \\* b 段', // 20
  ''
].join('\n')

function host(src: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = renderMarkdown(src, true)
  return el
}
/** 选中第 k 处 `needle`(不给 = 第一处)。 */
function lines(src: string, needle: string, k = 0, el = host(src)): { line?: number; endLine?: number } {
  const text = streamText(el)
  let i = text.indexOf(needle)
  while (k-- > 0) i = text.indexOf(needle, i + 1)
  if (i < 0) throw new Error(`没找到 ${needle}`)
  return sourceLines(src, el, rangeAt(el, i, i + needle.length)!)
}

describe('sourceLines', () => {
  it('标题 / 软换行的段落 / 列表项 / 代码行:精确到那一行', () => {
    expect(lines(SRC, '标题')).toEqual({ line: 1 })
    expect(lines(SRC, '第一段第一行')).toEqual({ line: 3 })
    expect(lines(SRC, '粗体')).toEqual({ line: 4 })
    expect(lines(SRC, '条目二')).toEqual({ line: 7 })
    expect(lines(SRC, 'const b')).toEqual({ line: 12 })
  })

  it('跨行、跨块:首尾各报各的', () => {
    expect(lines(SRC, '第一行,\n第一段第二行')).toEqual({ line: 3, endLine: 4 })
    const el = host(SRC)
    const text = streamText(el)
    const r = rangeAt(el, text.indexOf('条目三'), text.indexOf('const a = 1') + 11)!
    expect(sourceLines(SRC, el, r)).toEqual({ line: 8, endLine: 11 })
  })

  it('同样的字出现几次:按次序对', () => {
    expect(lines(SRC, '重复', 1)).toEqual({ line: 17 })
    expect(lines(SRC, '重复', 2)).toEqual({ line: 18 })
  })

  it('认不准就报整块,不猜:链接地址里也有这几个字、被转义过', () => {
    expect(lines(SRC, '端口')).toEqual({ line: 3, endLine: 4 })
    expect(lines(SRC, 'a * b')).toEqual({ line: 20 })
  })

  it('块对不齐(正文里有裸 HTML):全文里认得准才给行号,认不准就不给', () => {
    const src = '<div align="center">图</div>\n\n独一份的话\n\n[端口](http://x/端口)\n'
    expect(lines(src, '独一份的话')).toEqual({ line: 3 })
    expect(lines(src, '端口')).toEqual({})
  })

  it('正文里插着评论卡:照样对得上', () => {
    const el = host(SRC)
    const slot = document.createElement('div')
    slot.className = 'rvchat-slot'
    slot.textContent = '条目二 const b'
    el.querySelector('p')!.after(slot)
    expect(lines(SRC, 'const b', 0, el)).toEqual({ line: 12 })
  })
})
