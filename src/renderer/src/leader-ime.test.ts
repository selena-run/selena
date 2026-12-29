// @vitest-environment jsdom
//
// 「等待态期间摘掉文本输入上下文」的闸。
//
// 这里守的是**代价**那一半 —— 摘了输入法就真的收不到键,那是浏览器的事(jsdom 里没有 IME,也没有
// EditContext),在 e2e/ime-park-probe.mjs 里对着真 Chromium 和真编辑器量。这里问的是会不会摘坏别人:
//   ① 焦点不动(整个方案的立身之本,blur 那条路就是因为这个被否掉的);
//   ② 本来就只读的输入框不碰 —— 还回去是无条件 `readOnly = false`,摘错一个就等于
//      **悄悄把只读输入框改成可写的**;
//   ③ 组字中不摘(会把半截拼音强行了结);
//   ④ 每一条还原路径都真的还了 —— 漏一条的表现是「突然打不了字」;代码编辑器要还**同一个**
//      EditContext,换一个新的 Monaco 不听,等于没还。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { LeaderSignal } from '../../shared/keybinds'
import {
  composingKey,
  imeComposing,
  isTextInputParked,
  parkTextInput,
  unparkTextInput,
  useLeaderImePark,
  withTextInput
} from './leader-ime'
import { withArg } from './prefix-arg'

function mountFocused(el: HTMLElement): HTMLElement {
  document.body.appendChild(el)
  el.focus()
  return el
}

const textarea = (): HTMLTextAreaElement => {
  const el = document.createElement('textarea')
  el.value = '你好世界'
  mountFocused(el)
  return el
}

/** Monaco 收字的那块:一个普通 div,输入法挂在它的 `editContext` 上。 */
type CodeInput = HTMLDivElement & { editContext: EventTarget | null }
function codeInput(): { el: CodeInput; context: EventTarget } {
  const context = new EventTarget()
  const el = Object.assign(document.createElement('div'), { editContext: context }) as CodeInput
  el.tabIndex = 0
  mountFocused(el)
  return { el, context }
}

/** 待办备注那种富文本。jsdom 的 CSS 属性表里没有 `-webkit-user-modify`,写了等于没写,这里替它记着。 */
const userModify = new Map<HTMLElement, string>()
function richText(): HTMLDivElement {
  const el = document.createElement('div')
  el.setAttribute('contenteditable', 'true')
  const own = (name: string): boolean => name === '-webkit-user-modify'
  vi.spyOn(el.style, 'getPropertyValue').mockImplementation((n) => (own(n) && userModify.get(el)) || '')
  vi.spyOn(el.style, 'setProperty').mockImplementation((n, v) => void (own(n) && userModify.set(el, v ?? '')))
  vi.spyOn(el.style, 'removeProperty').mockImplementation((n) => (own(n) && userModify.delete(el), ''))
  mountFocused(el)
  return el
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  unparkTextInput() // 模块级状态,别漏给下一条用例
})

describe('parkTextInput', () => {
  it('摘掉 textarea:置 readOnly,而焦点和光标都不动', () => {
    const el = textarea()
    el.setSelectionRange(2, 2)

    expect(parkTextInput({ composing: false })).toBe(true)
    expect(el.readOnly).toBe(true)
    expect(document.activeElement).toBe(el)
    expect(el.selectionStart).toBe(2)

    unparkTextInput()
    expect(el.readOnly).toBe(false)
    expect(document.activeElement).toBe(el)
  })

  it('input 同样摘得掉', () => {
    const el = document.createElement('input')
    mountFocused(el)
    expect(parkTextInput({ composing: false })).toBe(true)
    expect(el.readOnly).toBe(true)
  })

  it('★ 本来就只读的输入框不碰 —— 还回去不会把它变成可写的', () => {
    const el = textarea()
    el.readOnly = true

    expect(parkTextInput({ composing: false })).toBe(false)
    expect(isTextInputParked()).toBe(false)
    unparkTextInput()
    expect(el.readOnly).toBe(true) // 还是只读的,没被我们改掉
  })

  it('已禁用的也不碰', () => {
    const el = textarea()
    el.disabled = true
    expect(parkTextInput({ composing: false })).toBe(false)
  })

  it('组字中不摘 —— 半截拼音归输入法,不归我们', () => {
    const el = textarea()
    expect(parkTextInput({ composing: true })).toBe(false)
    expect(el.readOnly).toBe(false)
  })

  it('焦点不在输入框上时什么都不做', () => {
    const div = document.createElement('div')
    div.tabIndex = 0
    mountFocused(div)
    expect(parkTextInput({ composing: false })).toBe(false)
    expect(isTextInputParked()).toBe(false)
  })

  it('★ 代码编辑器:摘掉 editContext,焦点不动;还的是**同一个**对象', () => {
    const { el, context } = codeInput()
    const blurred = vi.fn()
    el.addEventListener('blur', blurred)

    expect(parkTextInput({ composing: false })).toBe(true)
    expect(el.editContext).toBe(null)
    expect(document.activeElement).toBe(el)

    unparkTextInput()
    expect(el.editContext).toBe(context)
    expect(document.activeElement).toBe(el)
    expect(blurred).not.toHaveBeenCalled()
  })

  it('代码编辑器组字中不摘', () => {
    const { el, context } = codeInput()
    expect(parkTextInput({ composing: true })).toBe(false)
    expect(el.editContext).toBe(context)
  })

  it('摘着的时候那块编辑器离开了页面:照样还 —— 待会儿它可能还要回来', () => {
    const { el, context } = codeInput()
    parkTextInput({ composing: false })
    el.remove()
    unparkTextInput()
    expect(el.editContext).toBe(context)
  })

  it('富文本:只动样式不动 contenteditable;补上的 tabindex 还的时候一起收走', () => {
    const el = richText()
    expect(document.activeElement).toBe(el)

    expect(parkTextInput({ composing: false })).toBe(true)
    expect(userModify.get(el)).toBe('read-only')
    expect(el.getAttribute('tabindex'), '没有 tabindex 的,摘了会丢焦点').toBe('-1')
    expect(el.getAttribute('contenteditable')).toBe('true')
    expect(document.activeElement).toBe(el)

    unparkTextInput()
    expect(userModify.has(el)).toBe(false)
    expect(el.hasAttribute('tabindex')).toBe(false)
    expect(document.activeElement).toBe(el)
  })

  it('富文本自己带着 tabindex 的,还回去原样留着', () => {
    const el = richText()
    el.tabIndex = 0
    parkTextInput({ composing: false })
    expect(el.tabIndex).toBe(0)
    unparkTextInput()
    expect(el.getAttribute('tabindex')).toBe('0')
  })

  it('富文本只读的时候(contenteditable="false")不碰', () => {
    const el = richText()
    el.tabIndex = 0
    el.setAttribute('contenteditable', 'false')
    expect(parkTextInput({ composing: false })).toBe(false)
    expect(userModify.has(el)).toBe(false)
  })

  it('幂等:下沉一层会再推一次信号,不能因此摘第二个元素', () => {
    const first = textarea()
    expect(parkTextInput({ composing: false })).toBe(true)

    const second = textarea() // 假想焦点跑了 —— 第二次仍然只认第一个
    expect(parkTextInput({ composing: false })).toBe(true)
    expect(second.readOnly).toBe(false)

    unparkTextInput()
    expect(first.readOnly).toBe(false)
  })

  it('没摘过时 unpark 是空操作,重复调用无害', () => {
    expect(() => {
      unparkTextInput()
      unparkTextInput()
    }).not.toThrow()
  })
})

describe('看门狗', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('主进程那条退出信号万一没到,超时也要还回去', () => {
    const el = textarea()
    parkTextInput({ composing: false })
    expect(el.readOnly).toBe(true)

    vi.advanceTimersByTime(11_999)
    expect(el.readOnly).toBe(true) // 安全阀是 10s + 2s 余量,别抢在主进程前面

    vi.advanceTimersByTime(2_000)
    expect(el.readOnly).toBe(false)
    expect(isTextInputParked()).toBe(false)
  })

  it('代码编辑器一样有看门狗', () => {
    const { el, context } = codeInput()
    parkTextInput({ composing: false })
    vi.advanceTimersByTime(11_999)
    expect(el.editContext).toBe(null)
    vi.advanceTimersByTime(2_000)
    expect(el.editContext).toBe(context)
  })

  it('正常还回去之后看门狗不该再响 —— 否则它会去还一个已经不归它的元素', () => {
    textarea()
    parkTextInput({ composing: false })
    unparkTextInput()

    const second = textarea()
    second.readOnly = true // 一个本来就只读的输入框
    vi.advanceTimersByTime(60_000)
    expect(second.readOnly).toBe(true)
  })
})

// ── 接线 ──────────────────────────────────────────────────────────────────────
//
// 三条信号 × 两个方向,少接一条的表现都不是报错:漏了 `null` 那条 = 输入框一直只读;
// 漏了 describeArm 那条 = 中文模式下 `C-h k` 永远回答「process 没有绑定」。

describe('useLeaderImePark', () => {
  let emitLeader: (signal: LeaderSignal | null) => void = () => undefined
  let emitArm: () => void = () => undefined
  let emitKey: () => void = () => undefined
  let root: Root
  let host: HTMLDivElement

  const SIGNAL: LeaderSignal = { prefix: 'alt+m', path: [], next: [] }

  beforeEach(() => {
    ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true
    ;(window as unknown as { api: unknown }).api = {
      shortcuts: {
        onLeader: (cb: (s: LeaderSignal | null) => void) => {
          emitLeader = cb
          return () => {
            emitLeader = () => undefined
          }
        },
        onDescribeArm: (cb: () => void) => {
          emitArm = cb
          return () => {
            emitArm = () => undefined
          }
        },
        onDescribeKey: (cb: () => void) => {
          emitKey = cb
          return () => {
            emitKey = () => undefined
          }
        }
      }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root.render(createElement(function Harness() {
        useLeaderImePark()
        return null
      }))
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
  })

  it('非空信号 → 摘;null → 还', () => {
    const el = textarea()
    act(() => emitLeader(SIGNAL))
    expect(el.readOnly).toBe(true)
    act(() => emitLeader(null))
    expect(el.readOnly).toBe(false)
  })

  it('下沉一层(再推一次非空信号)照旧摘着', () => {
    const el = textarea()
    act(() => emitLeader(SIGNAL))
    act(() => emitLeader({ ...SIGNAL, path: ['w'] }))
    expect(el.readOnly).toBe(true)
    expect(isTextInputParked()).toBe(true)
  })

  it('C-h k:「fire 先退等待态、紧接着 arm」这一串之后仍然摘着', () => {
    const el = textarea()
    act(() => emitLeader(SIGNAL))
    // 主进程真实顺序:leader.exit('fired') 推 null,然后 fireAction 发 describe-arm。
    act(() => emitLeader(null))
    act(() => emitArm())
    expect(el.readOnly).toBe(true)
    act(() => emitKey())
    expect(el.readOnly).toBe(false)
  })

  it('组字中收到信号 → 不摘', () => {
    const el = textarea()
    act(() => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    act(() => emitLeader(SIGNAL))
    expect(el.readOnly).toBe(false)

    act(() => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    act(() => emitLeader(SIGNAL))
    expect(el.readOnly).toBe(true)
  })

  // 代码编辑器的组字事件发在 EditContext 对象上,window 上什么也听不到。摘下去会把半截拼音强行上屏。
  it('★ 代码编辑器里组字中收到信号 → 不摘(挂上时焦点就在里面、和后来才进去的,都得听着)', () => {
    act(() => root.unmount())
    const check = ({ el, context }: ReturnType<typeof codeInput>): void => {
      context.dispatchEvent(new Event('compositionstart'))
      expect(imeComposing()).toBe(true)
      act(() => emitLeader(SIGNAL))
      expect(el.editContext).toBe(context)

      context.dispatchEvent(new Event('compositionend'))
      act(() => emitLeader(SIGNAL))
      expect(el.editContext).toBe(null)
      act(() => emitLeader(null))
    }
    const already = codeInput()
    root = createRoot(host)
    act(() =>
      root.render(createElement(function Harness() {
        useLeaderImePark()
        return null
      }))
    )
    check(already)
    check(codeInput())
  })

  // 不补这一下的话,拼音选完之后打的第一个字母又进了输入法。
  it('★ 组字中没摘成的,组完那一刻补上;那时已经退出了就不补', () => {
    const { el, context } = codeInput()
    const compose = (type: string): void => void context.dispatchEvent(new Event(type))
    compose('compositionstart')
    act(() => emitLeader(SIGNAL))
    expect(el.editContext).toBe(context)
    compose('compositionend')
    expect(el.editContext).toBe(null)
    act(() => emitLeader(null))
    expect(el.editContext).toBe(context)

    compose('compositionstart')
    act(() => emitLeader(SIGNAL))
    act(() => emitLeader(null))
    compose('compositionend')
    expect(el.editContext).toBe(context)
  })

  // 离开了页面的元素,事件冒不到 window —— 那一记 compositionend 永远等不来。
  it('★ 组字到一半那个框没了:焦点落到下一处,就不再当成在组字', () => {
    const gone = textarea()
    gone.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    gone.remove()
    const next = textarea()
    act(() => emitLeader(SIGNAL))
    expect(next.readOnly).toBe(true)
  })

  // 等不到 compositionend 的两种。还当它在组的话,Esc 和所有快捷键一起没反应,只有点一下别处才好。
  const key = { isComposing: false }
  it('★ 组字到一半框里的字被代码换掉:后面的键照常归我们,⌥M 也摘得掉', () => {
    const el = textarea()
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect([composingKey({ isComposing: true }), composingKey(key)]).toEqual([true, false])
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true })) // ⌥M 之前先到的那一记
    act(() => emitLeader(SIGNAL))
    expect(el.readOnly).toBe(true)
  })

  it('命令替人按的那一记不算数:真在组字的照旧不摘', () => {
    const el = textarea()
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    withArg(null, () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true })))
    act(() => emitLeader(SIGNAL))
    expect(el.readOnly).toBe(false)
  })

  it('★ 组字到一半那一处没了、焦点哪儿也没落:不再当成在组字', () => {
    const field = textarea()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.remove()
    expect(imeComposing()).toBe(false)

    const { el, context } = codeInput()
    context.dispatchEvent(new Event('compositionstart'))
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }))
    expect(composingKey(key), '代码编辑器里组字中的键 isComposing 恒是 false,不能拿它当组完了').toBe(true)
    el.remove()
    expect(composingKey(key)).toBe(false)
  })

  it('代码编辑器组字到一半整个应用重挂:不能从此都当成在组字', () => {
    const { context } = codeInput()
    context.dispatchEvent(new Event('compositionstart'))
    act(() => root.unmount())
    expect(imeComposing()).toBe(false)
    root = createRoot(host)
  })

  it('窗口失焦 → 还回去', () => {
    const el = textarea()
    act(() => emitLeader(SIGNAL))
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(el.readOnly).toBe(false)
  })

  // ── 连按态(shared/transient.ts)──────────────────────────────────────────────
  const STAY: LeaderSignal = { ...SIGNAL, stay: '对话标签' }

  it('连按态里焦点换到另一个框:原来那个还回去,摘新的', () => {
    const a = textarea()
    act(() => emitLeader(STAY))
    const b = textarea() // 挂上就拿走焦点,像切标签之后那样
    expect([a.readOnly, b.readOnly]).toEqual([false, true])
    act(() => emitLeader(null))
    expect(b.readOnly).toBe(false)
  })

  it('连按态里代码编辑器整块换成新的:旧的还回去,摘新的', () => {
    const a = codeInput()
    act(() => emitLeader(STAY))
    expect(a.el.editContext).toBe(null)
    a.el.remove()
    const b = codeInput()
    expect([a.el.editContext, b.el.editContext]).toEqual([a.context, null])
    act(() => emitLeader(null))
    expect(b.el.editContext).toBe(b.context)
  })

  it('普通等待态里焦点动了不跟着换 —— 那是一步就走的事', () => {
    const a = textarea()
    act(() => emitLeader(SIGNAL))
    const b = textarea()
    expect([a.readOnly, b.readOnly]).toEqual([true, false])
  })

  it('★ 退出并照常执行的那一记当场就把框还回去,不等主进程的信号', () => {
    const el = textarea()
    act(() => emitLeader(STAY))
    const press = (init: KeyboardEventInit): void => void el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }))
    press({ key: 'Shift' })
    press({ key: 'Process' })
    expect(el.readOnly, '单按修饰键、输入法那一记不算').toBe(true)
    let seen: boolean | null = null
    el.addEventListener('keydown', () => (seen = el.readOnly))
    press({ key: 'h' })
    expect(seen, '轮到输入框自己处理时已经可写').toBe(false)
  })

  it('★ 代码编辑器也是当场还:退出的那个字要进得去', () => {
    const { el, context } = codeInput()
    act(() => emitLeader(STAY))
    let seen: EventTarget | null = null
    el.addEventListener('keydown', () => (seen = el.editContext))
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }))
    expect(seen).toBe(context)
  })

  it('★ 命令替人按的那一记不算退出:做完照旧摘着,焦点换了框也还跟着', () => {
    const a = textarea()
    act(() => emitLeader(STAY))
    let seen: boolean | null = null
    a.addEventListener('keydown', () => (seen = a.readOnly))
    withTextInput(() =>
      withArg(null, () => a.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true })))
    )
    expect([seen, a.readOnly]).toEqual([false, true])
    const b = textarea()
    expect([a.readOnly, b.readOnly]).toEqual([false, true])
  })

  it('withTextInput:执行的那一刻可写,做完照旧摘着', () => {
    const el = textarea()
    act(() => emitLeader(STAY))
    expect(withTextInput(() => el.readOnly)).toBe(false)
    expect(el.readOnly).toBe(true)
    act(() => emitLeader(null))
    expect(withTextInput(() => el.readOnly)).toBe(false)
    expect(el.readOnly).toBe(false)
  })

  it('withTextInput:代码编辑器同样', () => {
    const { el, context } = codeInput()
    act(() => emitLeader(STAY))
    expect(withTextInput(() => el.editContext)).toBe(context)
    expect(el.editContext).toBe(null)
  })

  it('卸载时别让人家留在打不了字的样子', () => {
    const { el, context } = codeInput()
    act(() => emitLeader(SIGNAL))
    act(() => {
      root.unmount()
    })
    expect(el.editContext).toBe(context)
    root = createRoot(document.createElement('div')) // 给 afterEach 的 unmount 留个活的
  })
})
