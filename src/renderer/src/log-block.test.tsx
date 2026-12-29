// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogDelta, LogView } from '../../shared/log-lines'
import type { PluginPanelLog } from '../../shared/plugins'

const AT = { plugin: 'rel', panel: 'main', projectId: 'p1' }
let snaps: Array<(v: LogView | null) => void> = []
let push: (e: PluginPanelLog) => void = () => {}
const logClose = vi.fn()
const writeText = vi.fn()
;(window as unknown as { api: unknown }).api = {
  plugins: {
    panelLogOpen: () => new Promise<LogView | null>((r) => snaps.push(r)),
    panelLogClose: logClose,
    onPanelLog: (cb: typeof push) => ((push = cb), () => (push = () => {}))
  },
  clipboard: { writeText }
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const { LogBlock, PanelLive } = await import('./log-block')

const lines = (from: number, n: number): { text: string }[] => Array.from({ length: n }, (_, i) => ({ text: `第${from + i}行` }))
const snap = (n: number, over: Partial<LogView> = {}): LogView => ({ gen: 1, rev: 1, dropped: 0, lines: lines(0, n), tail: null, ...over })
const delta = (rev: number, from: number, n: number, over: Partial<LogDelta> = {}): LogDelta => ({ gen: 1, rev, dropped: 0, from, add: lines(from, n), tail: null, ...over })

let el: HTMLElement
let root: Root
const render = (live = true): void =>
  act(() =>
    root.render(
      <PanelLive value={live}>
        <LogBlock at={AT} id="out" title="构建" />
      </PanelLive>
    )
  )
const reply = (n: number, v: LogView | null): Promise<void> => act(async () => snaps[n](v))
const send = (d: LogDelta, over: Partial<PluginPanelLog> = {}): Promise<void> => act(async () => push({ ...AT, stream: 'out', delta: d, ...over }))
const box = (): HTMLElement => el.querySelector<HTMLElement>('.integ-log__box')!
const shown = (): string[] => [...el.querySelectorAll('.integ-log__pre > .integ-log__row')].map((r) => r.textContent ?? '')
const button = (text: string): HTMLElement | undefined => [...el.querySelectorAll('button')].find((b) => b.textContent === text)

/** jsdom 不排版:行高 18(兜底值)、视口 600,内容多高按行数给,scrollTop 照真的那样夹住。 */
function layout(rows: () => number): void {
  let top = 0
  const max = (): number => Math.max(0, rows() * 18 - 600)
  Object.defineProperties(box(), {
    clientHeight: { get: () => 600, configurable: true },
    scrollHeight: { get: () => Math.max(600, rows() * 18), configurable: true },
    scrollTop: { get: () => top, set: (v: number) => (top = Math.min(max(), Math.max(0, v))), configurable: true }
  })
}
const scrollTo = (y: number): void =>
  act(() => {
    box().scrollTop = y
    box().dispatchEvent(new Event('scroll', { bubbles: true }))
  })

beforeEach(() => {
  snaps = []
  logClose.mockClear()
  writeText.mockClear()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
})

describe('接日志流', () => {
  it('★ 快照还没回来时先到的增量不丢,也不和快照重复', async () => {
    render()
    await send(delta(2, 2, 2))
    await reply(0, snap(3))
    expect(shown()).toEqual(['第0行', '第1行', '第2行', '第3行'])
  })

  it('★ 中间缺了一段:重新要一份快照', async () => {
    render()
    await reply(0, snap(2))
    await send(delta(9, 7, 1))
    expect(snaps).toHaveLength(2)
    expect(shown()).toEqual(['第0行', '第1行'])
    await reply(1, snap(8, { rev: 9 }))
    expect(shown()).toHaveLength(8)
  })

  it('别的流、别的项目的增量不接', async () => {
    render()
    await reply(0, snap(1))
    await send(delta(2, 1, 1), { stream: 'err' })
    await send(delta(2, 1, 1), { projectId: 'p2' })
    expect(shown()).toEqual(['第0行'])
  })

  it('★ 面板看不见时不订;变成看得见才订,再看不见就退订', async () => {
    render(false)
    expect(snaps).toHaveLength(0)
    render(true)
    expect(snaps).toHaveLength(1)
    render(false)
    expect(logClose).toHaveBeenCalledWith(AT, 'out')
  })

  it('主进程没有这条流、还没有内容,各说各的', async () => {
    render()
    expect(el.textContent).toContain('读取中')
    await reply(0, null)
    expect(el.textContent).toContain('没有接上')
    act(() => root.unmount())
    root = createRoot(el)
    render()
    await reply(1, snap(0))
    expect(el.textContent).toContain('还没有日志')
  })
})

describe('滚动', () => {
  it('★ 在底部就一直跟着', async () => {
    let n = 100
    render()
    layout(() => n)
    await reply(0, snap(100))
    expect(box().scrollTop).toBe(1200)
    n = 150
    await send(delta(2, 100, 50))
    expect(box().scrollTop).toBe(2100)
    expect(shown().at(-1)).toBe('第149行')
  })

  it('★ 往上翻了就停在那儿,新行来了不拽;「回到底部」才回去', async () => {
    let n = 100
    render()
    layout(() => n)
    await reply(0, snap(100))
    scrollTo(180)
    expect(shown()).toContain('第10行')
    n = 150
    await send(delta(2, 100, 50))
    expect(box().scrollTop).toBe(180)
    act(() => button('回到底部')!.click())
    expect(box().scrollTop).toBe(2100)
    expect(button('回到底部')).toBeUndefined()
  })

  it('★ 往上翻着时前面的行被丢掉:眼前还是那几行', async () => {
    render()
    layout(() => 100)
    await reply(0, snap(100))
    scrollTo(720) // 顶上是第 40 行
    await send(delta(2, 100, 10, { dropped: 10 }))
    expect(box().scrollTop).toBe(540)
    expect(shown()).toContain('第40行')
    expect(el.textContent).toContain('前面 10 行已丢弃')
  })

  it('★ 只往上拨了一点点,紧跟着来的新行也不把它拽回底部', async () => {
    let n = 100
    render()
    layout(() => n)
    await reply(0, snap(100))
    act(() => void box().dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true })))
    n = 101
    await send(delta(2, 100, 1))
    expect(box().scrollTop).toBe(1200)
  })

  it('换了一代(清空、插件重启):重新跟着底部', async () => {
    let n = 100
    render()
    layout(() => n)
    await reply(0, snap(100))
    scrollTo(0)
    n = 80
    await send({ gen: 2, rev: 1, dropped: 0, from: 0, add: lines(0, 80), tail: null })
    if (snaps.length > 1) await reply(1, snap(80, { gen: 2 }))
    expect(box().scrollTop).toBe(840)
  })
})

it('只挂眼前那几十行', async () => {
  render()
  layout(() => 5000)
  await reply(0, snap(5000))
  expect(shown().length).toBeLessThan(60)
})

it('★ 复制的是整份纯文字:不带颜色,缺口和截断都写明', async () => {
  render()
  await reply(0, snap(0, { lines: [{ text: '\x1b[0;31m红\x1b[0m' }, { text: '', lost: 7 }, { text: '长', cut: 9 }], tail: { text: '半行' } }))
  expect(el.querySelector('.ansi-fg-1')?.textContent).toBe('红')
  act(() => button('复制')!.click())
  const text = writeText.mock.calls[0][0] as string
  expect(text.split('\n')).toEqual(['红', '(来得太快,这里有 7 行没收下)', '长…(后面还有 9 个字符)', '半行'])
})
