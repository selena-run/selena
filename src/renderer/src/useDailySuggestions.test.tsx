// @vitest-environment jsdom
//
// 每日灵感 chip(A1 从 App.tsx 搬出来的一簇)。两层:
//  ① 纯函数 —— 日期键、localStorage 镜像的读法、IPC 回包的归一;
//  ② hook —— 冷启动先画镜像(不闪)、一次会话只打一次生成器、「换一批」的两种提示、
//     以及 **refresh / reloadMeta 的引用稳定**(App 把它们往下传给空态组件,换引用就是白重渲)。
// 照 useMacros.test.tsx 的路子:真挂载 + Probe 组件把返回值捞出来,不引 testing-library。
//
// 「一次会话只拉一次」的闸是模块级变量,所以每条用例前 `vi.resetModules()` 再动态 import 一份新模块,
// 不然用例之间互相串(第一条拉过了,后面全都不拉)。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

type Mod = typeof import('./useDailySuggestions')
type Result = ReturnType<Mod['useDailySuggestions']>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const today = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', suggestions: { today } }

let mod: Mod
let host: HTMLDivElement
let root: Root
let latest: Result | null = null
const seen: Result[] = []

function Probe(): null {
  latest = mod.useDailySuggestions()
  seen.push(latest)
  return null
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const mirror = (dateKey: string, suggestions: unknown, meta: unknown = {}): void =>
  localStorage.setItem('selena:suggestions', JSON.stringify({ dateKey, suggestions, meta }))

beforeEach(async () => {
  vi.resetModules()
  mod = await import('./useDailySuggestions')
  today.mockReset()
  localStorage.clear()
  latest = null
  seen.length = 0
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('纯函数', () => {
  it('suggestTodayKey:本地日期、月日补零', () => {
    expect(mod.suggestTodayKey(new Date(2026, 0, 5))).toBe('2026-01-05')
    // 本地 23:59 —— 用 UTC 算的话东八区这里会已经是"明天"
    expect(mod.suggestTodayKey(new Date(2026, 11, 31, 23, 59))).toBe('2026-12-31')
  })

  it('parseSuggestResult:不足三条(空白/非字符串不算)⇒ null', () => {
    expect(mod.parseSuggestResult(null)).toBeNull()
    expect(mod.parseSuggestResult({ suggestions: ['a', '  ', 3, 'b'] })).toBeNull()
    expect(mod.parseSuggestResult({ suggestions: 'abc' })).toBeNull()
  })

  it('parseSuggestResult:只取前三条;meta 里不是字符串的字段丢掉', () => {
    expect(
      mod.parseSuggestResult({ suggestions: ['a', 'b', 'c', 'd'], meta: { weekdayLabel: '周五', city: 1, weather: '晴' } })
    ).toEqual({ chips: ['a', 'b', 'c'], meta: { weekdayLabel: '周五', city: undefined, weather: '晴' } })
  })

  it('readSuggestMirror:没有 / 不是今天 / 坏 JSON / 不足三条 ⇒ null;今天的 ⇒ 取出来', () => {
    expect(mod.readSuggestMirror()).toBeNull()
    mirror('1999-01-01', ['a', 'b', 'c'])
    expect(mod.readSuggestMirror()).toBeNull()
    localStorage.setItem('selena:suggestions', '{oops')
    expect(mod.readSuggestMirror()).toBeNull()
    mirror(mod.suggestTodayKey(), ['a', 'b'])
    expect(mod.readSuggestMirror()).toBeNull()
    mirror(mod.suggestTodayKey(), ['a', 'b', 'c', 'd'], { city: '北京' })
    expect(mod.readSuggestMirror()).toEqual({
      chips: ['a', 'b', 'c'],
      meta: { weekdayLabel: undefined, city: '北京', weather: undefined }
    })
  })
})

describe('useDailySuggestions', () => {
  it('冷启动:有今天的镜像就先画镜像(不闪兜底词);没有就画 EMPTY_EXAMPLES', async () => {
    today.mockReturnValue(new Promise(() => {})) // 生成器一直不回
    mirror(mod.suggestTodayKey(), ['x', 'y', 'z'], { weather: '雨' })
    act(() => root.render(<Probe />))
    expect(latest!.chips).toEqual(['x', 'y', 'z'])
    expect(latest!.meta.weather).toBe('雨')

    act(() => root.unmount())
    localStorage.clear()
    root = createRoot(host)
    act(() => root.render(<Probe />))
    expect(latest!.chips).toEqual(mod.EMPTY_EXAMPLES)
  })

  it('挂载时拉一次,换上新的并写回镜像;同一次会话再挂载不再拉', async () => {
    today.mockResolvedValue({ suggestions: ['n1', 'n2', 'n3'], meta: { city: '上海' } })
    act(() => root.render(<Probe />))
    await flush()
    expect(today).toHaveBeenCalledTimes(1)
    expect(latest!.chips).toEqual(['n1', 'n2', 'n3'])
    expect(mod.readSuggestMirror()?.chips).toEqual(['n1', 'n2', 'n3'])

    // 空态随切标签卸了又挂 —— 不该再打一次生成器
    act(() => root.unmount())
    root = createRoot(host)
    act(() => root.render(<Probe />))
    await flush()
    expect(today).toHaveBeenCalledTimes(1)
    // 而且第二次挂载直接从镜像起步
    expect(latest!.chips).toEqual(['n1', 'n2', 'n3'])
  })

  it('换一批:把眼前这三条当 avoid 传过去;回来一样的三条 ⇒「暂时没有更多灵感啦」', async () => {
    today.mockResolvedValue({ suggestions: ['a', 'b', 'c'] })
    act(() => root.render(<Probe />))
    await flush()
    today.mockClear()
    today.mockResolvedValue({ suggestions: ['a', 'b', 'c'] })
    act(() => latest!.refresh())
    expect(latest!.generating).toBe(true)
    await flush()
    expect(today).toHaveBeenCalledWith({ refresh: true, avoid: ['a', 'b', 'c'] })
    expect(latest!.generating).toBe(false)
    expect(latest!.hint).toBe('暂时没有更多灵感啦')
  })

  it('换一批:失败 / 回包不足三条 ⇒「换一批没成功」,chips 不动;提示 2.6s 后自己收', async () => {
    today.mockResolvedValue({ suggestions: ['a', 'b', 'c'] })
    act(() => root.render(<Probe />))
    await flush()
    vi.useFakeTimers()
    today.mockResolvedValue({ suggestions: ['only-one'] })
    act(() => latest!.refresh())
    await flush()
    expect(latest!.hint).toBe('换一批没成功,稍后再试')
    expect(latest!.chips).toEqual(['a', 'b', 'c'])
    act(() => vi.advanceTimersByTime(2600))
    expect(latest!.hint).toBeNull()

    today.mockRejectedValue(new Error('boom'))
    act(() => latest!.refresh())
    await flush()
    expect(latest!.hint).toBe('换一批没成功,稍后再试')
  })

  it('★ refresh / reloadMeta 跨渲染引用不变(App 往下传给空态,换引用 = 白重渲)', async () => {
    today.mockResolvedValue({ suggestions: ['a', 'b', 'c'] })
    act(() => root.render(<Probe />))
    await flush()
    today.mockResolvedValue({ suggestions: ['d', 'e', 'f'] })
    act(() => latest!.refresh())
    await flush()
    expect(latest!.chips).toEqual(['d', 'e', 'f']) // 中间确实重渲过好几轮
    expect(seen.length).toBeGreaterThan(2)
    expect(new Set(seen.map((r) => r.refresh)).size).toBe(1)
    expect(new Set(seen.map((r) => r.reloadMeta)).size).toBe(1)
  })
})
