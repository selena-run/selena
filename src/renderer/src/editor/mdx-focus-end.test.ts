// @vitest-environment jsdom
//
// 编辑器比光标晚到的那一会儿:先打的字收着,到位了一起补在末尾,不落到背后那份清单上。
// 真挂一个 Lexical —— 「字补在哪儿」取决于它末尾是一段字还是一整块(代码块、分隔线)。
// 整块待办里按 z、⌃C ⌃Z 的那几条在 task-commands.test.tsx。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, createEditor, DecoratorNode, type LexicalEditor } from 'lexical'
import { focusNotesEnd } from './mdx-focus-end'

Range.prototype.getBoundingClientRect = () => new DOMRect()

class Block extends DecoratorNode<null> {
  static getType(): string {
    return 'block'
  }
  static clone(n: Block): Block {
    return new Block(n.__key)
  }
  createDOM(): HTMLElement {
    return document.createElement('hr')
  }
  updateDOM(): boolean {
    return false
  }
  isInline(): boolean {
    return false
  }
  decorate(): null {
    return null
  }
}

let row: HTMLButtonElement
let box: HTMLDivElement
/** 清单收到的键。 */
let heard: string[]
let stop: () => void
const done = vi.fn()

beforeEach(() => {
  row = document.createElement('button')
  box = document.createElement('div')
  document.body.append(row, box)
  heard = []
  row.onkeydown = (e) => void heard.push(e.key)
  done.mockClear()
  row.focus()
  stop = focusNotesEnd(box, done)
})
afterEach(() => {
  stop()
  document.body.replaceChildren()
})

/** 回「浏览器还会不会照常办这一记」。 */
const press = (key: string, over: KeyboardEventInit = {}): boolean =>
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...over }))

/** 编辑器画好了。 */
async function ready(fill: () => void): Promise<LexicalEditor> {
  const body = document.createElement('div')
  body.className = 'tv-mdx-body'
  body.contentEditable = 'true'
  body.tabIndex = 0
  const editor = createEditor({ nodes: [Block], onError: (e) => { throw e } })
  editor.setRootElement(body)
  editor.update(fill, { discrete: true })
  box.append(body)
  await vi.waitFor(() => expect(done).toHaveBeenCalled())
  return editor
}
const para = (text: string) => () => void $getRoot().clear().append($createParagraphNode().append($createTextNode(text)))
const read = (e: LexicalEditor): string => e.getEditorState().read(() => $getRoot().getTextContent())

describe('光标还没到位就打的字', () => {
  it('先收着,到位了接在末尾;清单一个都没收到', async () => {
    for (const k of ['h', 'x', 'Backspace', 'a', 'o', ' ', '!']) expect(press(k), k).toBe(false)
    const e = await ready(para('原来的'))
    expect(done.mock.calls).toEqual([[true]])
    expect(read(e)).toBe('原来的hao !')
    expect(heard).toEqual([])
    // 到位之后就不拦了。
    expect(press('b')).toBe(true)
  })

  it('打了回车:另起一段', async () => {
    for (const k of ['a', 'Enter', 'b']) press(k)
    expect(read(await ready(para('原来的')))).toBe('原来的a\n\nb')
  })

  it('末尾是一整块的:字放在它后面新的一段里', async () => {
    press('a')
    press('b')
    const e = await ready(() => void $getRoot().clear().append(new Block()))
    expect(e.getEditorState().read(() => $getRoot().getChildren().map((n) => [n.getType(), n.getTextContent()]))).toEqual([['block', ''], ['paragraph', 'ab']])
  })

  it('没打字:只送光标,一个字都不动', async () => {
    const changed = vi.fn()
    const e = await ready(() => void $getRoot().clear().append($createParagraphNode().append($createTextNode('一'), $createLineBreakNode())))
    e.registerTextContentListener(changed)
    expect(read(e)).toBe('一\n')
    expect(changed).not.toHaveBeenCalled()
  })

  it('Esc、带修饰键的、输入法组字中的照旧放行', () => {
    expect(press('Escape')).toBe(true)
    expect(press('g', { ctrlKey: true })).toBe(true)
    expect(press('c', { metaKey: true })).toBe(true)
    expect(press('x', { altKey: true })).toBe(true)
    expect(press('n', { isComposing: true })).toBe(true)
    expect(heard).toEqual(['Escape', 'g', 'c', 'x', 'n'])
  })

  it('不等了(详情关了、换了一条):立刻放手', () => {
    press('a')
    stop()
    expect(press('b')).toBe(true)
    expect(heard).toEqual(['b'])
  })
})
