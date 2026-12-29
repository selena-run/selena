// @vitest-environment jsdom
//
// 待办面板「没人动它的时候不该花钱」。2026-12-29 真机录的:开着计时,整块看板每秒重渲一遍,
// 一次 70–140ms(渲染 + 上千个元素重算样式 + 连接线逼出来的整页排版)。面板是常驻的,藏着也一样。
//
// 变异验证(真跑过,确认变红):
//   ① TasksPane 里 useMinuteTick(active) 换成 useTaskElapsedSec(running?.entry.start ?? null, active)
//      → 「开着计时」变红。
//   ② 去掉文件末尾的 memo → 「App 重渲」变红。
//   ③ 去掉 SpanLinks 里 runs.size === 0 的早退 → 「没有跨天的卡」变红。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'

vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
afterAll(() => {
  vi.useRealTimers()
})

// 桥和几个 jsdom 没有的东西,理由见 tasks-search.test.tsx 开头那几段。
;(window as unknown as { api: unknown }).api = { platform: 'darwin', tasks: {} }
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
window.matchMedia = ((media: string) => ({
  matches: false,
  media,
  addEventListener: () => {},
  removeEventListener: () => {}
})) as unknown as typeof window.matchMedia
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 看板画了几遍 —— 真的那块照画,只是在外面数一下。 */
const drawn = vi.hoisted(() => ({ n: 0 }))
vi.mock('./task-board', async (orig) => {
  const real = await orig<typeof import('./task-board')>()
  return {
    ...real,
    TaskBoard: (p: Parameters<typeof real.TaskBoard>[0]) => {
      drawn.n++
      return <real.TaskBoard {...p} />
    }
  }
})
const TasksPane = (await import('./tasks')).default

// 整分钟过 5 秒:往后走 30 秒不会跨分钟。周四。
const NOW = new Date(2026, 0, 15, 12, 0, 5).getTime()
const iso = (ms: number): string => new Date(NOW + ms).toISOString()
const task = (id: string, extra: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title: `事 ${id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  scheduled: iso(3_600_000),
  createdAt: iso(-86_400_000),
  source: { kind: 'manual' },
  ...extra
})
const snap = (tasks: OrgTask[]): TasksSnapshot => ({ version: 2, tasks, clocks: [], workflow: { active: ['TODO'], done: ['DONE'] } })

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.setSystemTime(NOW)
  localStorage.clear()
  localStorage.setItem('selena.tasks.mode', 'board')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('待办面板 · 没人动它的时候', () => {
  const a = task('a')
  const s = snap([a, task('b')])
  const running = { entry: { id: 'c1', taskId: 'a', start: iso(-60_000) }, task: a }

  it('开着计时:30 秒里看板一遍都不重画,跨过整分钟只画一遍', () => {
    act(() => root.render(<TasksPane active snapshot={s} running={running} />))
    expect(drawn.n).toBeGreaterThan(0) // 看板真的在场,不然下面是白绿的
    drawn.n = 0
    act(() => vi.advanceTimersByTime(30_000))
    expect(drawn.n).toBe(0)
    act(() => vi.advanceTimersByTime(30_000))
    expect(drawn.n).toBe(1)
  })

  it('App 重渲、给它的东西一样没变:不跟着重画', () => {
    const draw = (): void => act(() => root.render(<TasksPane active={false} snapshot={s} running={running} />))
    draw()
    drawn.n = 0
    draw()
    expect(drawn.n).toBe(0)
  })
})

describe('看板的跨天连接线', () => {
  const measured = (tasks: OrgTask[]): number => {
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    act(() => root.render(<TasksPane active snapshot={snap(tasks)} running={null} />))
    expect(host.querySelectorAll('.tp-days .tp-card').length).toBeGreaterThan(0)
    return spy.mock.contexts.filter((el) => (el as Element).classList.contains('tp-days')).length
  }

  it('没有跨天的卡:不去量位置(量一次就逼浏览器把整页排一遍)', () => {
    expect(measured([task('a')])).toBe(0)
  })
  it('有跨天的卡:照量', () => {
    expect(measured([task('a', { spanDays: 2 })])).toBeGreaterThan(0)
  })
})
