// @vitest-environment jsdom
//
// md 预览里选中一段评论(doc-comment.tsx)。选区 → 锚点 → 插槽那套和会话共用,由 chat-comment.test
// 钉;这里钉文档独有的:存成 `path:line · 小节`、正文整片重写后跟着走、面板卸了再挂回来接着写、
// 没有对话 / 验证镜像不给评、不和块编辑打架。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})
const { MarkdownView } = await import('./ui-shared')
const { DocCommentLayer } = await import('./doc-comment')
const { ReviewKeyCtx, ReviewSendCtx } = await import('./review-ui')
const { formatReviewMessage, getComments, resetReviewComments } = await import('./review-comments')

const SRC = '# 方案\n\n第一段。\n\n## 端口\n\n默认监听 8790 端口。\n\n收尾。\n'

let host: HTMLDivElement
let root: Root
let sent: string[]
let seq = 0
let KEY = ''
const onEdit = vi.fn()

function Pane({ text = SRC, path = 'docs/a.md', k = KEY }: { text?: string; path?: string; k?: string }): ReactNode {
  return (
    <ReviewSendCtx.Provider value={(x) => sent.push(x)}>
      <ReviewKeyCtx.Provider value={k}>
        <input className="composer" />
        <div className="editor__doc" data-focus-region="doc" tabIndex={-1}>
          <div className="editor__mdzoom">
            <MarkdownView className="editor__mdview" path={path} text={text} zoom={1} onEdit={onEdit} />
            <DocCommentLayer path={path || undefined} text={text} />
          </div>
        </div>
      </ReviewKeyCtx.Provider>
    </ReviewSendCtx.Provider>
  )
}
const show = async (el: ReactNode): Promise<void> => {
  act(() => root.render(el))
  await flush()
}
const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40))
  })
}
const q = <T extends Element = HTMLElement>(s: string): T | null => host.querySelector<T>(s)
function select(needle: string): void {
  const w = document.createTreeWalker(q('[data-find-doc]')!, NodeFilter.SHOW_TEXT)
  for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
    const i = t.data.indexOf(needle)
    if (i < 0) continue
    const r = document.createRange()
    r.setStart(t, i)
    r.setEnd(t, i + needle.length)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(r)
    return
  }
  throw new Error(`没找到 ${needle}`)
}
async function openOn(needle: string): Promise<HTMLTextAreaElement> {
  select(needle)
  act(() => void document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  await flush()
  act(() => document.querySelector<HTMLButtonElement>('.rvsel__btn')!.click())
  await flush()
  return q<HTMLTextAreaElement>('.rvchat-slot textarea')!
}
const type = (el: HTMLTextAreaElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = async (el: EventTarget, init: KeyboardEventInit): Promise<void> => {
  act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })))
  await flush()
}

beforeEach(async () => {
  resetReviewComments()
  resetCancelStack()
  sent = []
  onEdit.mockReset()
  KEY = `t${++seq}` // 没写完的框按对话留着,用例之间别串
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await show(<Pane />)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('存成什么', () => {
  it('框开在那一段底下、焦点进框;Enter 存进当前对话,带路径、行号、小节、原文', async () => {
    const ta = await openOn('8790')
    expect(document.activeElement).toBe(ta)
    expect(ta.closest('.rvchat-slot')!.previousElementSibling!.textContent).toBe('默认监听 8790 端口。')
    expect(q('.rvedit__where')!.textContent).toBe('docs/a.md:7 · 端口 · 「8790」 · 重新拖选可以改范围')
    type(ta, '改成 8791')
    await press(ta, { key: 'Enter' })
    const [c] = getComments(KEY)
    expect(c).toMatchObject({ source: 'doc', path: 'docs/a.md', line: 7, section: '端口', quote: '8790', text: '改成 8791' })
    expect(formatReviewMessage([c])).toBe(
      '我在文档上留了 1 条评论,请逐条处理:\n\n1. docs/a.md:7 · 端口\n> 8790\n改成 8791'
    )
    expect(q('.rvcard')).not.toBeNull()
    // 框关了,焦点还给这块面板 —— 掉到 body 上的话 ⌘F 会去搜会话。
    expect(document.activeElement).toBe(q('.editor__doc'))
  })

  it('⌘⇧⏎ 存完当场发', async () => {
    const ta = await openOn('8790')
    type(ta, '改')
    await press(ta, { key: 'Enter', metaKey: true, shiftKey: true })
    expect(sent).toEqual([KEY])
  })
})

describe('正文会变', () => {
  const NEXT = SRC.replace('第一段。', '第一段。\n\n中间插了一段。\n\n又一段。')

  it('整片重写:卡片跟到新位置,行号跟着改;那段字没了就不画,评论还在', async () => {
    const ta = await openOn('8790')
    type(ta, '改')
    await press(ta, { key: 'Enter' })
    await show(<Pane text={NEXT} />)
    expect(q('.rvchat-slot')!.previousElementSibling!.textContent).toBe('默认监听 8790 端口。')
    expect(getComments(KEY)[0].line).toBe(11)
    await show(<Pane text={'# 方案\n\n没了\n'} />)
    expect(q('.rvcard')).toBeNull()
    expect(getComments(KEY)).toHaveLength(1)
  })

  it('正打着字时被重写:还是同一个框,焦点还在', async () => {
    const ta = await openOn('8790')
    type(ta, '写到一半')
    await show(<Pane text={NEXT} />)
    expect(q('.rvchat-slot textarea')).toBe(ta)
    expect(ta.isConnected).toBe(true)
    expect(document.activeElement).toBe(ta)
  })

  it('人已经去别处打字了:重写不把焦点抢回来', async () => {
    await openOn('8790')
    q('.composer')!.focus()
    await show(<Pane text={NEXT} />)
    expect(document.activeElement).toBe(q('.composer'))
  })
})

describe('面板会卸', () => {
  it('切走再切回来:没写完的接着写,但不抢焦点;切文件各是各的', async () => {
    const ta = await openOn('8790')
    type(ta, '写到一半')
    await show(null)
    await show(<Pane path="docs/b.md" />)
    expect(q('.rvchat-slot')).toBeNull()
    await show(<Pane />)
    expect(q<HTMLTextAreaElement>('.rvchat-slot textarea')!.value).toBe('写到一半')
    expect(document.activeElement).toBe(document.body)
  })

  it('切到另一个对话:看不到这边的评论', async () => {
    const ta = await openOn('8790')
    type(ta, '改')
    await press(ta, { key: 'Enter' })
    await show(<Pane k="别的对话" />)
    expect(q('.rvcard')).toBeNull()
    await show(<Pane />)
    expect(q('.rvcard')).not.toBeNull()
  })
})

describe('不给评 / 不打架', () => {
  it.each([
    ['没有对话', <Pane key="a" k="" />],
    ['没给路径(验证镜像)', <Pane key="b" path="" />]
  ])('%s ⇒ 选中了也不浮', async (_n, el) => {
    await show(el)
    select('8790')
    act(() => void document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    await flush()
    expect(document.querySelector('.rvsel')).toBeNull()
  })

  // 卡片在顶层时块对齐要跳过它;嵌在列表里时它在那个列表**里面**,双击会算到列表头上 —— 两条路各钉一次。
  it.each([
    ['顶层', '甲', 'DIV'],
    ['列表里', '乙', 'UL']
  ])('卡片在%s:双击卡片不开块编辑,双击正文照样改对那一块', async (_n, needle, parent) => {
    await show(<Pane text={'甲段。\n\n第一段。\n\n- 乙\n- 丙\n'} />)
    const ta = await openOn(needle)
    expect(q('.rvchat-slot')!.parentElement!.tagName).toBe(parent)
    type(ta, '改')
    await press(ta, { key: 'Enter' })
    // jsdom 量不出几何(全 0),块编辑框拿不到尺寸就不开 —— 补一个。
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20))
    const dbl = (el: Element): void => act(() => void el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    dbl(q('.rvcard__text')!)
    expect(q('.mdview-edit')).toBeNull()
    dbl(host.querySelectorAll('[data-find-doc] > p')[1])
    expect(q<HTMLTextAreaElement>('.mdview-edit__input')!.value).toBe('第一段。')
    spy.mockRestore()
  })
})
