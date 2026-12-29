// @vitest-environment jsdom
//
// 「在 AI 回答上选中一段评论」(chat-comment.tsx)。钉的是:
//   ① 什么选区算数:同一条、已说完的回答;跨条 / 流式中 / 提问气泡 / 只选了空白都不算;两头空白收掉;
//   ② 选中 → 松手浮起「评论」→ 点它就地开框(插在选区末尾那一块底下;表格行插在整张表后面);
//   ③ Enter 存进**这条会话**那一格:source / 小节 / 引用 / 锚点 / pin 都对,卡片多一行引文;
//   ④ ⌘⇧M 有合格选区才认,没有就放过去(不 preventDefault);⌘⇧⏎ 存完立刻整篮发出;
//   ⑤ 插槽被冲掉(虚拟列表卸了又挂)会补回来;前面的字数变了靠 pin 找回原处;找不到就不画,但还在篮子里。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { ChatCommentLayer, pickFromSelection } = await import('./chat-comment')
const { rangeAt, streamText } = await import('./text-comment')
const { ReviewSendCtx } = await import('./review-ui')
const { addComment, getComments, resetReviewComments } = await import('./review-comments')

const KEY = 't1'
const ANSWER = `
  <h2>原因</h2>
  <p><code>mapLimit</code> 是按场景并发的,峰值大概是 48 份 transcript 同时驻留。</p>
  <h2>两种改法</h2>
  <ol><li>并发单位改成对</li><li>每条 arm 跑完立刻落盘,改动更小</li></ol>
  <table><tbody><tr><td>甲</td><td>乙</td></tr></tbody></table>
  <button class="msg__copy">复制</button>`

let log: HTMLDivElement
let host: HTMLDivElement
let root: Root
let sent: string[]

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40)) // 两帧 rAF 的余量
  })
}

const msg = (id = '7'): HTMLElement => log.querySelector(`[data-row="${id}"] .msg--assistant`)!

/** 在某条回答里选中一段字(必须在同一个文字节点里)。 */
function select(needle: string, id = '7'): void {
  const w = document.createTreeWalker(msg(id), NodeFilter.SHOW_TEXT)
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

const type = (el: HTMLTextAreaElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = (el: EventTarget, init: KeyboardEventInit): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => void el.dispatchEvent(e))
  return e
}

/** 选中 → 松手 → 点「评论」。 */
async function openOn(needle: string): Promise<HTMLTextAreaElement> {
  select(needle)
  act(() => void document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
  await flush()
  const btn = document.querySelector<HTMLButtonElement>('.rvsel__btn')
  expect(btn, '选区上方该浮起「评论」').not.toBeNull()
  act(() => btn!.click())
  await flush()
  return log.querySelector<HTMLTextAreaElement>('.rvchat-slot textarea')!
}

beforeEach(() => {
  resetReviewComments()
  resetCancelStack()
  sent = []
  log = document.createElement('div')
  log.className = 'chat__log'
  log.innerHTML = `
    <div class="chat__row msg msg--user" data-row="6"><p>OOM 了怎么回事?</p></div>
    <div class="tl chat__row" data-row="7"><div class="msg msg--assistant md">${ANSWER}</div></div>
    <div class="tl chat__row" data-row="8"><div class="tl__body"><div class="msg msg--assistant md"><p>另一条回答</p></div><div class="tl__time"><span>09:18</span><span>用时 3 分钟</span></div></div></div>
    <div class="tl chat__row" data-row="9"><div class="msg msg--assistant md is-streaming"><p>还在说的话</p></div></div>`
  document.body.appendChild(log)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() =>
    root.render(
      <ReviewSendCtx.Provider value={(k) => sent.push(k)}>
        <ChatCommentLayer rootRef={{ current: log }} storeKey={KEY} active />
      </ReviewSendCtx.Provider>
    )
  )
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  log.remove()
  getSelection()?.removeAllRanges()
})

describe('哪些选区算数', () => {
  it('同一条回答里的一段:小节取前面最近的标题,pin 是文字流里的原样', () => {
    select('48 份 transcript')
    const p = pickFromSelection(log)!
    expect(p).toMatchObject({ scopeId: '7', section: '原因', pin: '48 份 transcript', quote: '48 份 transcript' })
    expect(streamText(msg()).slice(p.start, p.end)).toBe('48 份 transcript')
    // 复制钮的字不进文字流
    expect(streamText(msg())).not.toContain('复制')
  })

  it('两头的空白收掉', () => {
    select(' 是按场景')
    expect(pickFromSelection(log)!.pin).toBe('是按场景')
  })

  it('跨两条回答 / 流式中 / 提问气泡 / 只有空白 ⇒ 不算', () => {
    const r = document.createRange()
    r.setStart(msg('7').querySelector('p')!.lastChild!, 2)
    r.setEnd(msg('8').querySelector('p')!.firstChild!, 2)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(r)
    expect(pickFromSelection(log)).toBeNull()

    select('还在说', '9')
    expect(pickFromSelection(log)).toBeNull()

    const u = document.createRange()
    u.selectNodeContents(log.querySelector('.msg--user p')!)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(u)
    expect(pickFromSelection(log)).toBeNull()

    const ws = document.createRange()
    const t = msg().querySelector('p')!.lastChild as Text
    const i = t.data.indexOf(' ')
    ws.setStart(t, i)
    ws.setEnd(t, i + 1)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(ws)
    expect(pickFromSelection(log)).toBeNull()
  })

  // 三击 = 选中整段。Chromium 实测(Electron,sendInputEvent clickCount 3):最后一段的终点是
  // `P@0 in 下一行的 <p>`;紧挨着不算正文的东西时终点会落进那东西里。两种都该认。
  const setSel = (sn: Node, so: number, en: Node, eo: number): void => {
    const r = document.createRange()
    r.setStart(sn, so)
    r.setEnd(en, eo)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(r)
  }

  it('三击最后一段:终点越到下一行开头(中间隔着「用时」)⇒ 收回到这条末尾,引文不带「用时」', async () => {
    setSel(msg('8').querySelector('p')!.firstChild!, 0, msg('9').querySelector('p')!, 0)
    const p = pickFromSelection(log)!
    expect(p).toMatchObject({ scopeId: '8', pin: '另一条回答', quote: '另一条回答' })
    act(() => void document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })))
    await flush()
    expect(document.querySelector('.rvsel__btn'), '三击整段也该浮起「评论」').not.toBeNull()
  })

  it('越出去那截真选中了下一行的字 ⇒ 不算(只放过时间线零碎)', () => {
    setSel(msg('8').querySelector('p')!.firstChild!, 0, msg('9').querySelector('p')!.firstChild!, 1)
    expect(pickFromSelection(log)).toBeNull()
  })

  it('三击紧挨复制钮的那块:终点落进不算正文的东西里 ⇒ 算到它前面为止', () => {
    const td = msg().querySelector('td')!
    setSel(td.firstChild!, 0, msg().querySelector('.msg__copy')!, 0)
    expect(pickFromSelection(log)).toMatchObject({ scopeId: '7', pin: '甲乙' })
  })

  it('rangeAt:起点落在上一个节点末尾时从下一个节点开头画起', () => {
    const text = streamText(msg())
    const s = text.indexOf('是按')
    const r = rangeAt(msg(), s, s + 2)!
    expect(r.toString()).toBe('是按')
    expect(rangeAt(msg(), 0, text.length + 5)).toBeNull()
  })
})

describe('选中 → 评论 → 存', () => {
  it('就地开框插在那一段底下;Enter 存进这条会话那一格,卡片带引文', async () => {
    const ta = await openOn('峰值大概是 48 份')
    const p = msg().querySelector('p')!
    expect(p.nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)
    expect(log.querySelector('.rvedit__where')?.textContent).toBe('回答 · 原因 · 「峰值大概是 48 份」 · 重新拖选可以改范围')
    expect(document.activeElement).toBe(ta)
    expect(document.querySelector('.rvsel'), '开了框,浮钮该收掉').toBeNull()

    type(ta, '48 份是怎么算的?')
    press(ta, { key: 'Enter' })
    await flush()
    const [c] = getComments(KEY)
    expect(c).toMatchObject({
      source: 'chat',
      section: '原因',
      quote: '峰值大概是 48 份',
      pin: '峰值大概是 48 份',
      text: '48 份是怎么算的?'
    })
    expect(c.anchor).toMatch(/^chat:7:\d+-\d+$/)
    expect(log.querySelector('.rvchat-slot textarea')).toBeNull()
    expect(log.querySelector('.rvcard__quote')?.textContent).toBe('「峰值大概是 48 份」')
    expect(log.querySelector('.rvcard__text')?.textContent).toBe('48 份是怎么算的?')
  })

  it('列表项里选 ⇒ 小节是那一节、框在那一项底下;表格里选 ⇒ 框在整张表后面', async () => {
    const ta = await openOn('改动更小')
    expect(msg().querySelectorAll('li')[1].nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)
    expect(log.querySelector('.rvedit__where')?.textContent).toContain('回答 · 两种改法')
    type(ta, 'x')
    press(ta, { key: 'Enter' })
    await flush()

    await openOn('乙')
    expect(msg().querySelector('table')!.nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)
    expect(msg().querySelectorAll('tr .rvchat-slot, tbody > div')).toHaveLength(0)
  })

  it('⌘⇧⏎:存完立刻把这一格整篮发出去', async () => {
    const ta = await openOn('同时驻留')
    type(ta, '先确认是不是没释放')
    press(ta, { key: 'Enter', metaKey: true, shiftKey: true })
    expect(getComments(KEY)).toHaveLength(1)
    expect(sent).toEqual([KEY])
  })

  it('Esc / 取消:框收掉,什么都没存', async () => {
    await openOn('同时驻留')
    act(() => log.querySelector<HTMLButtonElement>('.rvedit .rvbtn')!.click())
    await flush()
    expect(log.querySelector('.rvchat-slot')).toBeNull()
    expect(getComments(KEY)).toHaveLength(0)
  })
})

describe('⌘⇧M', () => {
  it('有合格选区 ⇒ 直接开框并吞掉这一记;没有 ⇒ 放过去', async () => {
    getSelection()!.removeAllRanges()
    const miss = press(document.body, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true })
    expect(miss.defaultPrevented).toBe(false)

    select('还在说', '9') // 流式中那条也不算
    expect(press(document.body, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true }).defaultPrevented).toBe(false)

    select('峰值大概')
    const hit = press(document.body, { key: 'M', code: 'KeyM', metaKey: true, shiftKey: true })
    expect(hit.defaultPrevented).toBe(true)
    await flush()
    expect(log.querySelector('.rvchat-slot textarea')).not.toBeNull()
  })
})

describe('锚点经得起正文变动', () => {
  const seed = (pin: string, start: number): void => {
    addComment(KEY, { source: 'chat', section: '原因', quote: pin, pin, text: '评', anchor: `chat:7:${start}-${start + pin.length}` })
  }

  it('插槽被整片冲掉 ⇒ 补回去', async () => {
    const s = streamText(msg()).indexOf('同时驻留')
    act(() => seed('同时驻留', s))
    await flush()
    const p = msg().querySelector('p')!
    expect(p.nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)
    // 模拟虚拟列表卸掉又挂回这一条:正文整片重写
    msg().innerHTML = ANSWER
    await flush()
    expect(msg().querySelector('p')!.nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)
    expect(msg().querySelectorAll('.rvcard')).toHaveLength(1)
  })

  it('前面的字数变了 ⇒ 靠 pin 找回原处;原文没了 ⇒ 不画,但还在篮子里', async () => {
    const s = streamText(msg()).indexOf('同时驻留')
    act(() => seed('同时驻留', s))
    await flush()
    // 前面那块多出几个字(比如一张图从代码块变成了 SVG)
    msg().querySelector('h2')!.textContent = '原因(补充说明)'
    await flush()
    expect(msg().querySelectorAll('.rvcard')).toHaveLength(1)
    expect(msg().querySelector('p')!.nextElementSibling?.classList.contains('rvchat-slot')).toBe(true)

    msg().querySelector('p')!.textContent = '整段换掉了'
    await flush()
    expect(log.querySelectorAll('.rvcard')).toHaveLength(0)
    expect(getComments(KEY)).toHaveLength(1)
  })

  it('删 ⇒ 卡片和插槽一起走', async () => {
    act(() => seed('同时驻留', streamText(msg()).indexOf('同时驻留')))
    await flush()
    act(() => log.querySelector<HTMLButtonElement>('.rvcard [aria-label="删除这条评论"]')!.click())
    await flush()
    expect(getComments(KEY)).toHaveLength(0)
    expect(log.querySelector('.rvchat-slot')).toBeNull()
  })
})
