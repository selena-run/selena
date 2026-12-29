/**
 * @vitest-environment jsdom
 *
 * 「代码面板不许抢正在打字的人的焦点」—— 用户报的事故:在聊天输入框打字时焦点被右侧编辑器
 * 抢走,敲的字替换掉了跳转时选中的那段代码。这一组把判据钉死。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { shouldTakeFocus } from './focus-guard'

/** 造一个真的能拿到焦点的元素并让它获焦,返回它。 */
function focused(tag: 'input' | 'textarea' | 'button' | 'div', contentEditable = false): HTMLElement {
  const el = document.createElement(tag)
  if (contentEditable) {
    el.setAttribute('contenteditable', 'true')
    // jsdom 不从 contenteditable 属性推导 isContentEditable(它整个不实现 editing),
    // 手动补上 —— 被测的就是「读这个属性」这件事。
    Object.defineProperty(el, 'isContentEditable', { value: true })
  }
  if (tag === 'div' && !contentEditable) el.tabIndex = 0
  document.body.appendChild(el)
  el.focus()
  return el
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('shouldTakeFocus —— 该不该把焦点抢过来', () => {
  it('没人在打字(焦点在 body)→ 拿走', () => {
    expect(document.activeElement).toBe(document.body)
    expect(shouldTakeFocus(null)).toBe(true)
  })

  it('★ 焦点在聊天输入框(textarea)里 → 不抢', () => {
    focused('textarea')
    expect(shouldTakeFocus(null)).toBe(false)
  })

  it('★ 焦点在单行输入框(树上的重命名框、搜索框)里 → 不抢', () => {
    focused('input')
    expect(shouldTakeFocus(null)).toBe(false)
  })

  it('★ 焦点在 contenteditable 里 → 不抢', () => {
    focused('div', true)
    expect(shouldTakeFocus(null)).toBe(false)
  })

  it('★ 焦点已经在这块编辑器内部(Monaco 的隐藏 textarea)→ 算「本来就在这儿」,照常拿', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const inner = document.createElement('textarea') // Monaco 自己那个隐藏 textarea
    host.appendChild(inner)
    inner.focus()
    expect(shouldTakeFocus(host)).toBe(true)
    // 同一个 textarea,但不在传进来的 host 里 → 就是别人的输入框,不抢。
    expect(shouldTakeFocus(document.createElement('div'))).toBe(false)
  })

  it('焦点在不可输入的控件(按钮、可 tab 的容器)上 → 拿走', () => {
    focused('button')
    expect(shouldTakeFocus(null)).toBe(true)
    document.body.innerHTML = ''
    focused('div')
    expect(shouldTakeFocus(null)).toBe(true)
  })
})
