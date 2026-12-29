// @vitest-environment jsdom
//
// 方案上的按块评论(plan-review.tsx)。钉的是:
//   ① 哪些算一块、引什么原文(列表项不带子项,表格按行,选中半句就只引半句);
//   ② 悬停冒 +、点开就地写,卡片插在**那一块正下方**(表格行插到整张表后面,顺序跟行走);
//   ③ 「让 AI 调整」= 备注 + 整篮评论一次发出,发完清篮;有评论没发时不让批准;
//      没评论时行为和原来逐字一样(空备注 ⇒ undefined);
//   ④ ⌘⇧⏎ 在评论框里 = 添加并立刻走一次「让 AI 调整」;
//   ⑤ innerHTML 被重写(换主题)插槽会被补回来;方案换了一版,旧评论不往新正文上画但还在篮子里;
//   ⑥ 方案已经定了:不再冒 +,没发的评论能转进输入框那一篮;
//   ⑦ 卸载时插进正文的东西收干净。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'
import type { PlanDoc } from './chat-types'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
})

const { PlanView, PlanCommentLayer, planBlocks, blockQuote, planVersion } = await import('./plan-review')
const { addComment, getComments, planKey, resetReviewComments } = await import('./review-comments')

const MD = [
  '## 步骤一',
  '',
  '先改 A 文件。',
  '',
  '- 项一',
  '  - 子项',
  '- 项二',
  '',
  '| 列 | 值 |',
  '| --- | --- |',
  '| a | 1 |',
  '| b | 2 |',
  '',
  '## 步骤二',
  '',
  '再跑测试。',
  ''
].join('\n')

let host: HTMLDivElement
let root: Root
let adjusted: Array<string | undefined>
let approved: number

beforeEach(() => {
  adjusted = []
  approved = 0
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetCancelStack()
  resetReviewComments()
  window.getSelection()?.removeAllRanges()
})

function show(plan: PlanDoc = { requestId: 'r1', markdown: MD }): void {
  act(() =>
    root.render(<PlanView plan={plan} tabId="t1" onApprove={() => approved++} onAdjust={(m) => adjusted.push(m)} />)
  )
}

const doc = (): HTMLElement => host.querySelector<HTMLElement>('.planview__doc')!
const find = (sel: string, text: string): HTMLElement => {
  const el = [...doc().querySelectorAll<HTMLElement>(sel)].find((x) => x.textContent?.trim().startsWith(text))
  if (!el) throw new Error(`正文里没有 ${sel}「${text}」`)
  return el
}
const hover = (el: Element): void => {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
}
const plus = (): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>('.rvplan__plus')
const openOn = (el: Element): void => {
  hover(el)
  act(() => plus()!.click())
}
const editor = (): HTMLTextAreaElement | null => host.querySelector<HTMLTextAreaElement>('.rvedit__input')
const type = (el: HTMLTextAreaElement, value: string): void => {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const enter = (el: HTMLElement, init: KeyboardEventInit = {}): void => {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }))
  })
}
const comment = (el: Element, text: string): void => {
  openOn(el)
  type(editor()!, text)
  enter(editor()!)
}
const btn = (text: string): HTMLButtonElement => {
  const b = [...host.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent?.trim().startsWith(text))
  if (!b) throw new Error(`没有「${text}」按钮;有的是:${[...host.querySelectorAll('button')].map((x) => x.textContent).join(' / ')}`)
  return b
}

describe('① 哪些算一块、引什么', () => {
  it('段落 / 列表项 / 表格行 / 标题都是块;列表项不带子项;表格行用 | 连', () => {
    show()
    const blocks = planBlocks(doc())
    expect(blocks.map((b) => b.tagName)).toEqual(['H2', 'P', 'LI', 'LI', 'LI', 'TR', 'TR', 'TR', 'H2', 'P'])
    expect(blockQuote(find('li', '项一'))).toBe('项一')
    expect(blockQuote(blocks[6])).toBe('a | 1')
  })

  it('太长的块截断并标出来(不默默截)', () => {
    const p = document.createElement('p')
    p.textContent = '字'.repeat(400)
    const q = blockQuote(p)
    expect(q.length).toBe(281)
    expect(q.endsWith('…')).toBe(true)
  })
})

describe('② 悬停 + → 就地写 → 卡片插在那块底下', () => {
  it('段落:小节取最近的标题,引整段,锚点带方案指纹', () => {
    show()
    expect(plus()).toBeNull()
    const p = find('p', '先改')
    openOn(p)
    expect(p.classList.contains('rvplan-picked')).toBe(true)
    expect(p.nextElementSibling?.classList.contains('rvplan-slot')).toBe(true)
    expect(host.querySelector('.rvedit__where')?.textContent).toBe('方案 · 步骤一 · 先改 A 文件。')
    expect(document.activeElement).toBe(editor())
    type(editor()!, '先改 B')
    enter(editor()!)
    expect(getComments(planKey('t1'))).toEqual([
      expect.objectContaining({
        source: 'plan',
        section: '步骤一',
        quote: '先改 A 文件。',
        text: '先改 B',
        anchor: `plan:${planVersion(MD)}:1`
      })
    ])
    expect(p.classList.contains('rvplan-commented')).toBe(true)
    expect(p.nextElementSibling?.querySelector('.rvcard__text')?.textContent).toBe('先改 B')
    // 评论卡里的 <p> 不能被当成正文的一块(否则后面所有块的序号都挪一位)
    expect(planBlocks(doc())).toHaveLength(10)
  })

  it('先选中半句再点 + ⇒ 只引选中的那段', () => {
    show()
    const p = find('p', '先改')
    const text = p.firstChild as Text
    const range = document.createRange()
    range.setStart(text, 3)
    range.setEnd(text, 7)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    comment(p, 'x')
    expect(getComments(planKey('t1'))[0].quote).toBe('A 文件')
  })

  it('选区在别的块上 ⇒ 不拿它,引这一块自己', () => {
    show()
    const other = find('p', '再跑')
    const range = document.createRange()
    range.selectNodeContents(other)
    window.getSelection()!.addRange(range)
    comment(find('p', '先改'), 'x')
    expect(getComments(planKey('t1'))[0].quote).toBe('先改 A 文件。')
  })

  it('表格行:卡片插到整张表后面,按行的先后排(哪怕先评的是后一行)', () => {
    show()
    comment(find('tr', 'b'), '评 b')
    comment(find('tr', 'a'), '评 a')
    const table = doc().querySelector('table')!
    const s1 = table.nextElementSibling!
    const s2 = s1.nextElementSibling!
    expect(s1.textContent).toContain('评 a')
    expect(s2.textContent).toContain('评 b')
    expect(doc().querySelectorAll('tr .rvplan-slot, tbody > div')).toHaveLength(0)
  })

  it('悬停在评论卡上不换 +;移到不是块的地方 + 收掉', () => {
    show()
    comment(find('p', '先改'), '一')
    hover(find('p', '先改'))
    expect(plus()).not.toBeNull()
    hover(doc().querySelector('.rvcard__text')!)
    expect(plus()).not.toBeNull()
    hover(doc())
    expect(plus()).toBeNull()
  })
})

describe('③④ 让 AI 调整 / 批准', () => {
  it('没评论时和原来一样:空备注 ⇒ undefined,有备注 ⇒ 备注', () => {
    show()
    expect(btn('批准方案').disabled).toBe(false)
    act(() => btn('让 AI 调整').click())
    type(host.querySelector<HTMLTextAreaElement>('.planview__note')!, ' 再简单点 ')
    act(() => btn('让 AI 调整').click())
    expect(adjusted).toEqual([undefined, '再简单点'])
  })

  it('有评论:批准按钮锁住并说为什么;「让 AI 调整」带上备注 + 整篮,发完清篮', () => {
    show()
    comment(find('p', '先改'), '先改 B')
    comment(find('li', '项二'), '这步不要')
    expect(btn('批准方案').disabled).toBe(true)
    expect(btn('批准方案').title).toContain('还有 2 条评论没发')
    expect(host.querySelector('.planview__decide .rvbasket__count')?.textContent).toBe('2 条评论')
    type(host.querySelector<HTMLTextAreaElement>('.planview__note')!, '整体再简单点')
    act(() => btn('让 AI 调整(带 2 条评论)').click())
    expect(adjusted).toHaveLength(1)
    expect(adjusted[0]).toBe(
      [
        '整体再简单点',
        '',
        '我在方案上留了 2 条评论,请逐条处理:',
        '',
        '1. 方案 · 步骤一',
        '> 先改 A 文件。',
        '先改 B',
        '',
        '2. 方案 · 步骤一',
        '> 项二',
        '这步不要'
      ].join('\n')
    )
    expect(getComments(planKey('t1'))).toHaveLength(0)
    expect(btn('批准方案').disabled).toBe(false)
  })

  it('备注框 ⌘⏎:有评论时备注可以空着', () => {
    show()
    comment(find('p', '再跑'), '先别跑')
    enter(host.querySelector<HTMLTextAreaElement>('.planview__note')!, { metaKey: true })
    expect(adjusted[0]).toMatch(/^我在方案上留了 1 条评论/)
  })

  it('④ 评论框里 ⌘⇧⏎ = 添加并立刻发(连同之前攒的)', () => {
    show()
    comment(find('p', '先改'), '一')
    openOn(find('p', '再跑'))
    type(editor()!, '二')
    enter(editor()!, { metaKey: true, shiftKey: true })
    expect(adjusted).toHaveLength(1)
    expect(adjusted[0]).toContain('留了 2 条评论')
    expect(getComments(planKey('t1'))).toHaveLength(0)
  })

  it('批准照旧走 onApprove', () => {
    show()
    act(() => btn('批准方案').click())
    expect(approved).toBe(1)
  })
})

describe('⑤ 正文被重写 / 方案换了一版', () => {
  it('innerHTML 被整片重写(换主题)⇒ 插槽和标记补回来', async () => {
    show()
    comment(find('p', '先改'), '一')
    await act(async () => {
      doc().innerHTML = doc().innerHTML.replace(/<div class="rvplan-slot">[\s\S]*?<\/div><\/div>/, '')
      // 让 MutationObserver 的回调跑完
      await new Promise((r) => setTimeout(r, 0))
    })
    const p = find('p', '先改')
    expect(p.classList.contains('rvplan-commented')).toBe(true)
    expect(p.nextElementSibling?.classList.contains('rvplan-slot')).toBe(true)
    expect(p.nextElementSibling?.textContent).toContain('一')
    expect(doc().querySelectorAll('.rvplan-slot')).toHaveLength(1)
  })

  it('换了一版:旧评论不往新正文上画,但还在篮子里、照样随「让 AI 调整」发出', () => {
    show()
    comment(find('p', '先改'), '旧版上的')
    show({ requestId: 'r2', markdown: MD.replace('先改 A 文件。', '先改 C 文件。') })
    expect(doc().querySelector('.rvplan-slot')).toBeNull()
    expect(doc().querySelector('.rvplan-commented')).toBeNull()
    expect(host.querySelector('.rvbasket__count')?.textContent).toBe('1 条评论')
    act(() => btn('让 AI 调整').click())
    expect(adjusted[0]).toContain('旧版上的')
  })
})

describe('⑥ 方案已经定了', () => {
  it('不再冒 +;没发的评论能转进输入框那一篮', () => {
    show()
    comment(find('p', '先改'), '没来得及发')
    show({ requestId: 'r1', markdown: MD, decided: 'allow' })
    hover(find('p', '再跑'))
    expect(plus()).toBeNull()
    expect(host.querySelector('.rvbasket__hint')?.textContent).toBe('方案已经定了,这些没发出去')
    act(() => btn('转到输入框').click())
    expect(getComments(planKey('t1'))).toHaveLength(0)
    expect(getComments('t1')).toEqual([expect.objectContaining({ source: 'plan', text: '没来得及发', section: '步骤一' })])
  })
})

describe('⑦ 卸载收干净', () => {
  it('评论层卸掉 ⇒ 插槽和块上的标记都撤掉(正文那块 DOM 不归它管,但不能留垃圾)', () => {
    const planview = document.createElement('div')
    planview.className = 'planview'
    planview.innerHTML = '<div class="planview__doc"><h2>节</h2><p>正文</p></div>'
    const layerHost = document.createElement('div')
    planview.appendChild(layerHost)
    document.body.appendChild(planview)
    const md = '## 节\n\n正文\n'
    addComment('k', { source: 'plan', quote: '正文', text: 'x', anchor: `plan:${planVersion(md)}:1` })
    const r = createRoot(layerHost)
    act(() => r.render(<PlanCommentLayer root={planview} markdown={md} storeKey="k" />))
    const p = planview.querySelector('p')!
    expect(p.classList.contains('rvplan-commented')).toBe(true)
    expect(planview.querySelectorAll('.rvplan-slot')).toHaveLength(1)
    act(() => r.unmount())
    expect(p.classList.contains('rvplan-commented')).toBe(false)
    expect(planview.querySelectorAll('.rvplan-slot')).toHaveLength(0)
    planview.remove()
  })
})

it('空格翻方案正文;在备注框里它就是空格', () => {
  show()
  Object.defineProperty(doc(), 'clientHeight', { value: 400, configurable: true })
  Object.defineProperty(doc(), 'scrollHeight', { value: 2000, configurable: true })
  const space = (on: Element): boolean => {
    const e = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    act(() => void on.dispatchEvent(e))
    return e.defaultPrevented
  }
  expect(space(host.querySelector('.planview__note')!)).toBe(false)
  expect(document.activeElement).toBe(host.querySelector('.planview'))
  expect(space(document.activeElement!)).toBe(true)
  expect(doc().scrollTop).toBeGreaterThan(300)
})
