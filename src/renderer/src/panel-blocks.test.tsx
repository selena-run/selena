// @vitest-environment jsdom
//
// 盯进度用的块(panel-blocks.tsx):格子怎么合并、曲线的缺数和指针、贴底输入框的回车。
// 占满剩余高度、按高度收起来这些是样式,jsdom 量不出,在 e2e/plugin-panel-probe.mjs。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { IntegBlock } from '../../shared/integrations'
import { AskLine, laneText, LanesBlock, PaneBlock, StepsBlock, TrendBlock, trendPath, trendTop } from './panel-blocks'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
type B<K extends IntegBlock['kind']> = Extract<IntegBlock, { kind: K }>
let host: HTMLDivElement
let root: Root
const draw = async (el: React.ReactNode): Promise<void> => act(async () => root.render(el))
const $$ = (s: string): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(s)]
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('批次条', () => {
  const b: B<'lanes'> = {
    kind: 'lanes',
    stopAfter: 1,
    lanes: [
      { label: '第 1 批', cells: [{ state: 'done', n: 2 }, { state: 'bad', n: 1 }], current: true },
      { label: '第 2 批', cells: [{ state: 'done', n: 10 }, { state: 'todo', n: 30 }] }
    ]
  }
  it('少的一格一台;多的按状态合成一条,按台数占宽', async () => {
    await draw(<LanesBlock b={b} />)
    const lanes = $$('.integ-lane')
    expect(lanes.map((l) => l.querySelectorAll('.integ-cell').length)).toEqual([3, 2])
    expect([...lanes[1]!.querySelectorAll<HTMLElement>('.integ-cell')].map((c) => c.style.flexGrow)).toEqual(['10', '30'])
    expect(lanes.map((l) => l.className)).toEqual(['integ-lane is-now is-stop', 'integ-lane'])
  })
  it('颜色之外有字:每段各有多少台', () => {
    expect(laneText(b.lanes[0]!)).toBe('第 1 批:已完成 2,有问题 1')
    expect(laneText({ label: 'x', cells: [] })).toBe('x:空的')
  })
})

describe('对比曲线', () => {
  it('★ 没有数的时刻断开,不画成 0;孤点也看得见', () => {
    expect(trendPath([0, 5, null, 10], 10)).toBe('M0.00 100.00L33.33 50.00M100.00 0.00h0.01')
    expect(trendPath([null, null], 10)).toBe('')
  })
  it('纵轴从 0 起;上限离得远就不画,不然线被压扁', () => {
    expect(trendTop({ label: 'a', fresh: [10], base: [8], limit: 12 })).toEqual({ top: 12 * 1.08, limit: true })
    expect(trendTop({ label: 'a', fresh: [10], base: [8], limit: 100 })).toEqual({ top: 10 * 1.08, limit: false })
    expect(trendTop({ label: 'a', fresh: [null], base: [0] }).top).toBe(1)
  })
  const trend: B<'trend'> = {
    kind: 'trend',
    from: new Date(2026, 11, 28, 15, 0).getTime(),
    step: 60_000,
    legend: { fresh: '新版本', base: '旧版本' },
    items: [
      { label: '内存', unit: 'GB', fresh: [null, 1, 3], base: [1, 1.5, 2] },
      { label: '耗时', unit: 'ms', fresh: [null, null, null], base: [20, 21, null] }
    ]
  }
  const heads = (): string[] => $$('figcaption').map((x) => [...x.children].map((c) => c.textContent).join('|'))
  it('大字是最后一个有数的;还没有新实例时报旧的,不写成 0', async () => {
    await draw(<TrendBlock b={trend} />)
    expect(heads()).toEqual(['内存|3 GB|旧版本 2 GB', '耗时|21 ms|'])
  })
  it('只有一条线的:不画第二条的图例', async () => {
    await draw(<TrendBlock b={{ ...trend, legend: { fresh: '全服务' }, items: [{ label: '失败率', unit: '%', fresh: [0.1, 0.2, 0.3], base: [null, null, null] }] }} />)
    expect($$('.integ-key').map((x) => x.textContent)).toEqual(['全服务'])
    expect(heads()).toEqual(['失败率|0.3 %|'])
  })
  it('★ 指着哪一刻,几条一起报那一刻;移开恢复', async () => {
    await draw(<TrendBlock b={trend} />)
    const plot = $$('.integ-curve__plot')[0]!
    plot.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect
    await act(async () => void plot.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 52 })))
    expect(heads()).toEqual(['内存|15:01  1 GB|旧版本 1.5 GB', '耗时|15:01  21 ms|'])
    // React 用 pointerout 合成 pointerleave
    await act(async () => void $$('.integ-trend')[0]!.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body })))
    expect(heads()[0]).toBe('内存|3 GB|旧版本 2 GB')
  })
  it('竖线落在时间轴外面就不画;图例在 pane 里只画一份', async () => {
    await draw(<PaneBlock b={{ kind: 'pane', title: '新旧对比', blocks: [{ ...trend, mark: { at: 0, text: '换好' } }] }} />)
    expect($$('.is-mark')).toHaveLength(0)
    expect($$('.integ-key').map((x) => x.textContent)).toEqual(['新版本', '旧版本'])
    await draw(<TrendBlock b={{ ...trend, mark: { at: trend.from + 60_000, text: '换好' } }} />)
    expect($$('.is-mark')).toHaveLength(2)
    expect($$('.integ-axis')[0]!.textContent).toBe('15:00换好')
  })
})

it('步骤:记号有读得出来的名字', async () => {
  await draw(<StepsBlock b={{ kind: 'steps', items: [{ state: 'now', text: '看日志' }, { state: 'info', text: '说明' }] }} />)
  expect($$('li > i').map((x) => x.getAttribute('aria-label'))).toEqual(['正在做', null])
})

describe('贴底的输入框', () => {
  const enter = async (el: HTMLInputElement, init: KeyboardEventInit = {}): Promise<void> => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })))
  const type = async (el: HTMLInputElement, v: string): Promise<void> => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  it('★ 回车发出去并清空;选字时的回车和空白不发', async () => {
    const send = vi.fn()
    await draw(<AskLine ask={{ action: 'say', placeholder: '跟它说' }} send={send} />)
    const el = $$('input')[0] as HTMLInputElement
    await enter(el)
    await type(el, ' 发完这批先停 ')
    await enter(el, { isComposing: true })
    expect(send).not.toHaveBeenCalled()
    await enter(el)
    expect(send.mock.calls).toEqual([['发完这批先停']])
    expect(el.value).toBe('')
  })
})
