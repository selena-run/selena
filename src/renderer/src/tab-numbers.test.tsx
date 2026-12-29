// @vitest-environment jsdom
//
// 标签编号「按住 150ms 才浮现」的时机语义(SHOW_DELAY_MS)。真键盘路径、主进程那一路、浮层
// 零位移归 e2e/tabnum-probe.mjs;这里只守纯时序 —— 用假时钟,一毫秒一毫秒地钉:
//   ① 不到 150ms 不亮,到点亮;
//   ② 一按就松(⌘C 那个 ⌘)从头到尾不亮;
//   ③ 等待期间按了非修饰键 → 这一轮不亮,松手重按才恢复;
//   ④ 已经亮着时按数字 → 不灭(「切完标签、手还按着 → 数字留着」);
//   ⑤ 按住态(getHotFam,project-switch 读的)**不吃**延迟。
//
// ⚠️ ui-shared 在模块加载时就读 window.api.platform,桥必须在 import 之前立好 —— 所以动态 import
//    (同 which-key.test.tsx)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

let pushMods: (fam: string) => void = () => undefined
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  shortcuts: {
    onModsFamily: (cb: (fam: string) => void) => {
      pushMods = cb
      return () => {
        pushMods = () => undefined
      }
    },
    onLeader: () => () => undefined,
    onLeaderUndefined: () => () => undefined,
    cancelLeader: () => undefined
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { TabNum, useTabNumberKeys, getHotFam, SHOW_DELAY_MS, tabKeyShortcut } = await import('./tab-numbers')
const { startLayerReporting } = await import('./layer-report')

function Harness(): React.JSX.Element {
  useTabNumberKeys()
  return (
    <div>
      <TabNum i={0} fam="chat" always={false} />
      <TabNum i={1} fam="chat" always={false} />
      <TabNum i={0} fam="right" always={false} />
      <section data-layer="editor" tabIndex={-1} />
      <section data-layer="composer" tabIndex={-1} />
    </div>
  )
}

let host: HTMLDivElement
let root: Root
const lit = (): number => document.querySelectorAll('.tabnum.is-lit').length
const key = (type: 'keydown' | 'keyup', k: string, code: string, meta: boolean): void => {
  act(() => {
    window.dispatchEvent(new KeyboardEvent(type, { key: k, code, metaKey: meta, bubbles: true, cancelable: true }))
  })
}
const downMeta = (): void => key('keydown', 'Meta', 'MetaLeft', true)
const upMeta = (): void => key('keyup', 'Meta', 'MetaLeft', false)
const tick = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(<Harness />))
})
afterEach(() => {
  upMeta() // 模块级状态:每条用例收尾都松手,不留给下一条
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('按住 150ms 才浮现', () => {
  it('不到 150ms 不亮,到点亮;松手立刻灭', () => {
    expect(SHOW_DELAY_MS).toBe(150)
    downMeta()
    tick(SHOW_DELAY_MS - 1)
    expect(lit()).toBe(0)
    tick(1)
    expect(lit()).toBe(2)
    upMeta()
    expect(lit()).toBe(0)
  })

  it('一按就松:从头到尾不亮,松手后计时也不留尾巴', () => {
    downMeta()
    tick(SHOW_DELAY_MS - 1)
    upMeta()
    tick(1000)
    expect(lit()).toBe(0)
  })

  it('等待期间按了非修饰键(⌘C):这一轮不亮,松手重按恢复', () => {
    downMeta()
    tick(100)
    key('keydown', 'c', 'KeyC', true)
    key('keyup', 'c', 'KeyC', true)
    tick(1000)
    expect(lit()).toBe(0)
    // 手一直按着 ⌘ 又按一次修饰键(比如又碰了下 ⌘)也不该重新起表
    downMeta()
    tick(1000)
    expect(lit()).toBe(0)
    upMeta()
    downMeta()
    tick(SHOW_DELAY_MS)
    expect(lit()).toBe(2)
  })

  it('等待期间按的是本族数字(⌘2):不算「别的键」,计时照走 —— 否则 ⌘/ 熄掉之后接 ⌘1 是死结', () => {
    downMeta()
    tick(100)
    key('keydown', '2', 'Digit2', true)
    key('keyup', '2', 'Digit2', true)
    tick(SHOW_DELAY_MS - 100 - 1)
    expect(lit()).toBe(0)
    tick(1)
    expect(lit()).toBe(2)
  })

  it('主进程熄掉(⌘/ 之后的 clearMods)、手没松接着按 ⌘1 → 150ms 后编号回来', () => {
    downMeta()
    tick(SHOW_DELAY_MS)
    expect(lit()).toBe(2)
    act(() => pushMods('')) // ⌘/ 被 preventDefault,keyUp 不来了,主进程当场推熄灭
    expect(lit()).toBe(0)
    key('keydown', '1', 'Digit1', true)
    tick(SHOW_DELAY_MS)
    expect(lit()).toBe(2)
  })

  it('已经亮着时按数字:不灭(切完标签、手还按着 → 数字留着)', () => {
    downMeta()
    tick(SHOW_DELAY_MS)
    expect(lit()).toBe(2)
    key('keydown', '2', 'Digit2', true)
    key('keyup', '2', 'Digit2', true)
    tick(1000)
    expect(lit()).toBe(2)
  })

  it('按住态 getHotFam 不吃延迟 —— project-switch 判「松开了没」要即时', () => {
    downMeta()
    expect(getHotFam()).toBe('chat')
    expect(lit()).toBe(0)
    upMeta()
    expect(getHotFam()).toBe(null)
  })

  it('主进程那一路(焦点在内嵌视图里)同样要等 150ms,说松开就立刻灭', () => {
    act(() => pushMods('chat'))
    tick(SHOW_DELAY_MS - 1)
    expect(lit()).toBe(0)
    tick(1)
    expect(lit()).toBe(2)
    act(() => pushMods(''))
    expect(lit()).toBe(0)
  })
})

describe('★ 亮哪一排跟着焦点走', () => {
  let stop = (): void => undefined
  const focus = (layer: string): void => act(() => document.querySelector<HTMLElement>(`[data-layer="${layer}"]`)!.focus())
  const litFams = (): (string | null)[] =>
    [...document.querySelectorAll('.tabnum')].map((el, i) => (el.classList.contains('is-lit') ? (i < 2 ? 'chat' : 'right') : null))
  beforeEach(() => {
    stop = startLayerReporting(() => undefined)
  })
  afterEach(() => stop())

  it('在代码里按住 ⌘:亮右侧那排,对话不亮;在输入框里反过来', () => {
    focus('editor')
    downMeta()
    tick(SHOW_DELAY_MS)
    expect(litFams()).toEqual([null, null, 'right'])
    upMeta()
    focus('composer')
    downMeta()
    tick(SHOW_DELAY_MS)
    expect(litFams()).toEqual(['chat', 'chat', null])
  })

  it('在代码里 ⌘2 照样吞掉:那个数字不能打进正文', () => {
    focus('editor')
    downMeta()
    const e = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', metaKey: true, bubbles: true, cancelable: true })
    act(() => void window.dispatchEvent(e))
    expect(e.defaultPrevented).toBe(true)
  })

  it('读屏的快捷键也跟着:焦点在的那排才有', () => {
    focus('editor')
    expect(tabKeyShortcut(0, 'right')).toBeTruthy()
    expect(tabKeyShortcut(0, 'chat')).toBeFalsy()
    focus('composer')
    expect(tabKeyShortcut(0, 'chat')).toBeTruthy()
    expect(tabKeyShortcut(0, 'right')).toBeFalsy()
  })
})
