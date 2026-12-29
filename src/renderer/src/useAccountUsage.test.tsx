// @vitest-environment jsdom
//
// 顶栏用量 pill 的数据层(A1 从 App() 拆出来的一簇)。`reconcileUsage` 的判断本身在
// shared/usage.test.ts 测过了,这里钉的是**接线**:
//  ① 纯函数 —— 冷启动缓存的读写(只缓存可用的那份)、从账号表取钉住的模型 id;
//  ② hook —— 冷启动先画缓存、45s 心跳(连带 usagePollTick 打拍子)、宽限期计数真的跨调用
//     攒得起来(这正是文件头那句"两个都必须是 ref"守的东西)、settingsOpen 一变就重读账号表、
//     卸载后心跳停;
//  ③ ★ 引用稳定 —— UsagePill 是 memo 组件,refreshUsage / usage / pinnedModelIds 在没有
//     新数据的重渲之间不许换引用。
// 照 useMacros.test.tsx 的路子:真挂载 + Probe 组件捞返回值,不引 testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Account } from '../../shared/account'
import type { AccountUsage } from '../../shared/agent'
import { UNAVAILABLE_GRACE } from '../../shared/usage'

const getUsage = vi.fn()
const list = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', agent: { getUsage }, account: { list } }

const { useAccountUsage, useUsagePolling, readCachedUsage, writeCachedUsage, pinnedModelIdsOf, USAGE_LS_KEY, USAGE_POLL_MS } =
  await import('./useAccountUsage')
type State = ReturnType<typeof useAccountUsage>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OK: AccountUsage = { available: true, subscriptionType: 'max', windows: [] }
const OFF: AccountUsage = { available: false, subscriptionType: null, windows: [] }

const acct = (id: string, kind: Account['kind'], models: Account['models']): Account => ({
  id, name: id, short: id, protocol: 'anthropic', kind, models
})

let host: HTMLDivElement
let root: Root
let latest: State | null = null
const seen: State[] = []

function Probe({ settingsOpen, wanted = true }: { settingsOpen: boolean; wanted?: boolean }): null {
  latest = useAccountUsage(settingsOpen)
  useUsagePolling(latest.poll, wanted)
  seen.push(latest)
  return null
}

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  getUsage.mockReset()
  list.mockReset()
  getUsage.mockResolvedValue(null)
  list.mockResolvedValue([])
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
  it('readCachedUsage:没有 / 坏 JSON ⇒ null', () => {
    expect(readCachedUsage()).toBeNull()
    localStorage.setItem(USAGE_LS_KEY, '{nope')
    expect(readCachedUsage()).toBeNull()
    localStorage.setItem(USAGE_LS_KEY, JSON.stringify(OK))
    expect(readCachedUsage()).toEqual(OK)
  })

  it('writeCachedUsage:只缓存可用的那份;不可用 / null ⇒ 删掉旧缓存(别让冷启动从坏值起步)', () => {
    writeCachedUsage(OK)
    expect(JSON.parse(localStorage.getItem(USAGE_LS_KEY)!)).toEqual(OK)
    writeCachedUsage(OFF)
    expect(localStorage.getItem(USAGE_LS_KEY)).toBeNull()
    writeCachedUsage(OK)
    writeCachedUsage(null)
    expect(localStorage.getItem(USAGE_LS_KEY)).toBeNull()
  })

  it('pinnedModelIdsOf:只看订阅账号,各槽位摊平,空白丢掉', () => {
    expect(
      pinnedModelIdsOf([
        acct('s', 'subscription', { main: 'claude-opus-5', butler: '  ' }),
        acct('g', 'gateway', { main: 'tencent/hunyuan' }),
        acct('s2', 'subscription', { main: 'claude-sonnet-5' })
      ])
    ).toEqual(['claude-opus-5', 'claude-sonnet-5'])
  })
})

describe('useAccountUsage', () => {
  it('冷启动先画缓存(探测还没回来时 pill 不空)', () => {
    localStorage.setItem(USAGE_LS_KEY, JSON.stringify(OK))
    getUsage.mockReturnValue(new Promise(() => {}))
    act(() => root.render(<Probe settingsOpen={false} />))
    expect(latest!.usage).toEqual(OK)
  })

  it('挂载即探一次、之后每 45s 一次,每拍 usagePollTick +1;可用的结果落 state 也落缓存', async () => {
    getUsage.mockResolvedValue(OK)
    act(() => root.render(<Probe settingsOpen={false} />))
    await flush()
    expect(getUsage).toHaveBeenCalledTimes(1)
    expect(latest!.usagePollTick).toBe(1)
    expect(latest!.usage).toEqual(OK)
    expect(readCachedUsage()).toEqual(OK)

    act(() => vi.advanceTimersByTime(USAGE_POLL_MS))
    await flush()
    expect(getUsage).toHaveBeenCalledTimes(2)
    expect(latest!.usagePollTick).toBe(2)
  })

  it('★ 不要 Claude 额度时一次都不问(拍子照打);变成要的那一刻立刻问,再变回不要就停', async () => {
    act(() => root.render(<Probe settingsOpen={false} wanted={false} />))
    await flush()
    act(() => vi.advanceTimersByTime(USAGE_POLL_MS * 2))
    await flush()
    expect(getUsage).not.toHaveBeenCalled()
    expect(latest!.usagePollTick).toBe(3)

    act(() => root.render(<Probe settingsOpen={false} wanted />))
    await flush()
    expect(getUsage).toHaveBeenCalledTimes(1)
    expect(latest!.usagePollTick).toBe(3) // 开关额度那条不该让拍子重新起头

    act(() => root.render(<Probe settingsOpen={false} wanted={false} />))
    act(() => vi.advanceTimersByTime(USAGE_POLL_MS * 2))
    await flush()
    expect(getUsage).toHaveBeenCalledTimes(1)
  })

  it('宽限期的连败计数跨调用攒得起来:连着 UNAVAILABLE_GRACE 次说不可用才清掉', async () => {
    getUsage.mockResolvedValue(OK)
    act(() => root.render(<Probe settingsOpen={false} />))
    await flush()
    getUsage.mockResolvedValue(OFF)
    for (let i = 1; i < UNAVAILABLE_GRACE; i++) {
      act(() => latest!.refreshUsage())
      await flush()
      expect(latest!.usage, `第 ${i} 次`).toEqual(OK) // 还在宽限期,pill 不闪
    }
    act(() => latest!.refreshUsage())
    await flush()
    expect(latest!.usage).toEqual(OFF)
    expect(localStorage.getItem(USAGE_LS_KEY)).toBeNull()
  })

  it('settingsOpen 一变就重读账号表(设置页里改了模型名,关掉面板就刷新)', async () => {
    list.mockResolvedValue([acct('s', 'subscription', { main: 'm1' })])
    act(() => root.render(<Probe settingsOpen={false} />))
    await flush()
    expect(latest!.pinnedModelIds).toEqual(['m1'])
    list.mockResolvedValue([acct('s', 'subscription', { main: 'm2' })])
    act(() => root.render(<Probe settingsOpen={true} />))
    await flush()
    expect(list).toHaveBeenCalledTimes(2)
    expect(latest!.pinnedModelIds).toEqual(['m2'])
  })

  it('卸载之后心跳停', async () => {
    act(() => root.render(<Probe settingsOpen={false} />))
    await flush()
    const n = getUsage.mock.calls.length
    act(() => root.unmount())
    act(() => vi.advanceTimersByTime(USAGE_POLL_MS * 3))
    expect(getUsage.mock.calls.length).toBe(n)
    root = createRoot(host) // afterEach 还要 unmount 一次
  })

  it('★ useAccountUsage 自己挂载时不发 getUsage —— 轮询只在 useUsagePolling 的调用点才起', async () => {
    function StateOnly(): null {
      useAccountUsage(false)
      return null
    }
    act(() => root.render(<StateOnly />))
    await flush()
    act(() => vi.advanceTimersByTime(USAGE_POLL_MS * 2))
    expect(getUsage).not.toHaveBeenCalled()
  })

  it('★ 挂载期次序跟着调用点走:两个 hook 之间声明的 effect,它的 IPC 先于 getUsage 发出', async () => {
    // 这正是拆成两个 hook 的理由:App 里两者之间隔着几十条 effect,冷启动的 getUsage 在 main
    // 那边要现起一段 idle SDK 会话,不该抢到它们前面(A1 初版把轮询挪进声明区,次序变了)。
    const order: string[] = []
    getUsage.mockImplementation(() => {
      order.push('getUsage')
      return Promise.resolve(null)
    })
    function Ordered(): null {
      const st = useAccountUsage(false)
      useEffect(() => {
        order.push('中间那条 effect')
      }, [])
      useUsagePolling(st.poll, true)
      return null
    }
    act(() => root.render(<Ordered />))
    await flush()
    expect(order).toEqual(['中间那条 effect', 'getUsage'])
  })

  it('★ 没有新数据的重渲之间,refreshUsage / usage / pinnedModelIds 都不换引用(UsagePill 是 memo 的)', async () => {
    getUsage.mockResolvedValue(OK)
    list.mockResolvedValue([acct('s', 'subscription', { main: 'm1' })])
    act(() => root.render(<Probe settingsOpen={false} />))
    await flush()
    const settled = seen.length
    // 后面几拍:探测回 null(= 没问出来,保持现状),只有 usagePollTick 在走
    getUsage.mockResolvedValue(null)
    for (let i = 0; i < 3; i++) {
      act(() => vi.advanceTimersByTime(USAGE_POLL_MS))
      await flush()
    }
    const after = seen.slice(settled - 1)
    expect(after.length).toBeGreaterThan(3) // 确实重渲了
    expect(new Set(after.map((s) => s.usagePollTick)).size).toBeGreaterThan(1)
    expect(new Set(seen.map((s) => s.refreshUsage)).size).toBe(1)
    // poll 一换引用,useUsagePolling 的 effect 就会拆了重装 —— 每次重渲都立刻多探一次、心跳也重新计时。
    expect(new Set(seen.map((s) => s.poll)).size).toBe(1)
    expect(new Set(after.map((s) => s.usage)).size).toBe(1)
    expect(new Set(after.map((s) => s.pinnedModelIds)).size).toBe(1)
  })
})
