// @vitest-environment jsdom
//
// 钉住全屏阅读(doc-fullscreen.tsx)的状态链:按钮进出、Esc 走取消链、iframe 转出来的 Esc、
// 面板被切走时自动退出,以及它在取消链上**比查找栏外、比正在跑的活儿内**这条层级。
//
// ⚠️ jsdom 没有排版,也不认 `:has()` 之外的层叠结果 —— "铺满后矩形 = 窗口、最顶上是它"
//    那半边在真 Electron 探针里量(e2e/doc-fullscreen-probe.mjs),这里只测状态。
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CANCEL_LEVEL, fireCancel, registerCancel, resetCancelStack } from '../cancel-stack'
// 桥必须先立:glyphs → ui-shared 在模块顶层读 window.api.platform(同 glyphs.test.tsx)。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { DOC_FULL_CLASS, DocFullscreenButton, docIsFull, toggleDocFullscreenByKey, useDocFullscreen } = await import('./doc-fullscreen')
const { DOC_ESC_EVENT } = await import('./html-doc-bridge')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Harness({ allowed }: { allowed: boolean }) {
  const f = useDocFullscreen(allowed)
  return (
    <div className={`box${f.full ? ` ${DOC_FULL_CLASS}` : ''}`} ref={f.ref}>
      <DocFullscreenButton full={f.full} onToggle={f.toggle} />
      <div className="inner" data-doc-path="a.html" />
    </div>
  )
}

let host: HTMLDivElement
let root: Root
const render = (allowed = true): void => {
  act(() => root.render(<Harness allowed={allowed} />))
}
const box = (): HTMLElement => host.querySelector('.box') as HTMLElement
const btn = (): HTMLButtonElement => host.querySelector('[data-doc-fullscreen]') as HTMLButtonElement
const isFull = (): boolean => box().classList.contains(DOC_FULL_CLASS)

beforeEach(() => {
  resetCancelStack()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetCancelStack()
})

describe('全屏阅读', () => {
  it('按钮进、同一颗按钮出;图标/标签跟着当前状态', () => {
    render()
    expect(isFull()).toBe(false)
    expect(btn().getAttribute('aria-pressed')).toBe('false')
    act(() => btn().click())
    expect(isFull()).toBe(true)
    expect(btn().getAttribute('aria-pressed')).toBe('true')
    expect(btn().title).toContain('退出')
    act(() => btn().click())
    expect(isFull()).toBe(false)
  })

  it('Esc(取消链)退出;没在全屏时这一条不认领', () => {
    render()
    // 没全屏:取消链上压根没有它(enabled=false),fireCancel 落空。
    expect(fireCancel()).toBe(false)
    act(() => btn().click())
    let handled = false
    act(() => {
      handled = fireCancel()
    })
    expect(handled).toBe(true)
    expect(isFull()).toBe(false)
    expect(fireCancel()).toBe(false)
  })

  it('层级:查找栏(PANEL)先撤,第二下才退全屏;正在跑的活儿(RUNNING)排在它后面', () => {
    render()
    act(() => btn().click())
    const log: string[] = []
    const offRun = registerCancel(CANCEL_LEVEL.RUNNING, () => {
      log.push('running')
      return true
    })
    let findOpen = true
    const offFind = registerCancel(CANCEL_LEVEL.PANEL, () => {
      if (!findOpen) return false
      findOpen = false
      log.push('find')
      return true
    })
    act(() => {
      fireCancel()
    })
    expect(log).toEqual(['find'])
    expect(isFull()).toBe(true)
    act(() => {
      fireCancel()
    })
    expect(log).toEqual(['find'])
    expect(isFull()).toBe(false)
    offRun()
    offFind()
  })

  it('iframe 里转出来的 Esc(DOC_ESC_EVENT,从内层冒泡上来)退出', () => {
    render()
    act(() => btn().click())
    const inner = host.querySelector('.inner') as HTMLElement
    act(() => {
      inner.dispatchEvent(new CustomEvent(DOC_ESC_EVENT, { bubbles: true }))
    })
    expect(isFull()).toBe(false)
  })

  it('不在全屏时 DOC_ESC_EVENT 什么都不做(不会反过来把它打开)', () => {
    render()
    const inner = host.querySelector('.inner') as HTMLElement
    act(() => {
      inner.dispatchEvent(new CustomEvent(DOC_ESC_EVENT, { bubbles: true }))
    })
    expect(isFull()).toBe(false)
  })

  it('面板被切走(allowed → false)自动退出,回来时不会还在全屏里', () => {
    render(true)
    act(() => btn().click())
    expect(isFull()).toBe(true)
    render(false)
    expect(isFull()).toBe(false)
    render(true)
    expect(isFull()).toBe(false)
  })
})

// ── ⌘⇧F 落到哪一份(toggleDocFullscreenByKey)─────────────────────────────────
//
// jsdom 没有排版:getClientRects 恒空、checkVisibility 不存在。这里装一个按 `hidden` 祖先判的
// checkVisibility —— 真实里"藏着"是 display:none,在这儿用 hidden 属性当它的替身。
describe('⌘⇧F 的目标挑选', () => {
  type CV = { checkVisibility?: () => boolean }
  const proto = HTMLElement.prototype as unknown as CV
  const saved = proto.checkVisibility
  beforeEach(() => {
    proto.checkVisibility = function (this: HTMLElement) {
      return this.closest('[hidden]') === null
    }
  })
  afterEach(() => {
    if (saved) proto.checkVisibility = saved
    else delete proto.checkVisibility
  })

  function Pane({ id, hidden, can = true }: { id: string; hidden?: boolean; can?: boolean }) {
    const f = useDocFullscreen(true, can)
    return (
      <div hidden={hidden}>
        <div className={`pane-${id}${f.full ? ` ${DOC_FULL_CLASS}` : ''}`} ref={f.ref}>
          <input className={`in-${id}`} />
        </div>
      </div>
    )
  }
  const full = (id: string): boolean =>
    (host.querySelector(`.pane-${id}`) as HTMLElement).classList.contains(DOC_FULL_CLASS)
  const press = (): boolean => {
    let r = false
    act(() => {
      r = toggleDocFullscreenByKey()
    })
    return r
  }

  it('同一记进、同一记出', () => {
    act(() => root.render(<Pane id="a" />))
    expect(press()).toBe(true)
    expect(full('a')).toBe(true)
    expect(press()).toBe(true)
    expect(full('a')).toBe(false)
  })

  it('藏着的那份(别的项目 / 没激活的标签)不接;只剩看得见的那份', () => {
    act(() =>
      root.render(
        <>
          <Pane id="vis" />
          <Pane id="hid" hidden />
        </>
      )
    )
    press()
    expect(full('vis')).toBe(true)
    expect(full('hid')).toBe(false)
  })

  it('此刻不能铺满(canEnter=false,比如源码视图)就不接;一份都没有时返回 false', () => {
    act(() => root.render(<Pane id="a" can={false} />))
    expect(press()).toBe(false)
    expect(full('a')).toBe(false)
  })

  it('两份都看得见:焦点在谁里面挑谁,都不沾挑最后挂上的', () => {
    act(() =>
      root.render(
        <>
          <Pane id="a" />
          <Pane id="b" />
        </>
      )
    )
    act(() => (host.querySelector('.in-a') as HTMLInputElement).focus())
    press()
    expect(full('a')).toBe(true)
    expect(full('b')).toBe(false)
    press()
    ;(document.activeElement as HTMLElement | null)?.blur()
    press()
    expect(full('b')).toBe(true)
    expect(full('a')).toBe(false)
  })

  it('★ docIsFull:铺着的那份露着才算;藏在别的项目里的不算', () => {
    act(() => root.render(<Pane id="a" />))
    expect(docIsFull()).toBe(false)
    press()
    expect(docIsFull()).toBe(true)
    act(() => root.render(<Pane id="a" hidden />))
    expect(docIsFull()).toBe(false)
  })

  it('卸载后不再是目标(不会去翻一份已经不在的)', () => {
    act(() => root.render(<Pane id="a" />))
    act(() => root.render(<></>))
    expect(press()).toBe(false)
  })
})
