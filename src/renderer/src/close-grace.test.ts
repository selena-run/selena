// 守 close-grace 的四件事:**到点真落刀**、**撤销真拦得住**、**flush 只落它挑中的那些**、
// 以及 `cancelKill` 的返回值分得清"拦住了"和"已经晚了"。
//
// 这四条里最值钱的是第三条和第四条 —— 它们坏掉的样子在屏幕上都看不出来:
//   · flush 不带 pick ⇒ 关项目 A 顺手掐了项目 B 里正在宽限的会话,人几分钟后才发现;
//   · cancelKill 恒返回 true ⇒ 一个已经死透的 session 被当成"还活着",perms/asks 照原样
//     还原上去,那些权限请求点下去没有任何人接。
//
// 这里全程用假时钟:真等 8 秒是 8 秒的 CI 时间,而且 setTimeout 的抖动会让"到点了没有"变成
// 一道概率题。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BgTask } from './chat-types'
import {
  CLOSE_GRACE_MS,
  LIVE_WINDOW_MS,
  __resetCloseGraceForTest,
  cancelKill,
  closeGraceText,
  flushKills,
  needsCloseGrace,
  pendingKillIds,
  scheduleKill,
} from './close-grace'

beforeEach(() => {
  vi.useFakeTimers()
  __resetCloseGraceForTest()
})

afterEach(() => {
  __resetCloseGraceForTest()
  vi.useRealTimers()
})


/** n 件假后台活;0 件就是缺席(和 reducer 的存法同形)。 */
const bgN = (n: number): BgTask[] | undefined =>
  n ? Array.from({ length: n }, (_, i) => ({ taskId: `t${i}`, taskType: 'local_bash', description: `cmd ${i}` })) : undefined

describe('needsCloseGrace —— 哪些关闭值得欠一刀', () => {
  it('这一轮在跑 ⇒ 要', () => {
    expect(needsCloseGrace({ running: true })).toBe(true)
  })

  it('★ 这一轮没在跑、但后台还有活 ⇒ 要(这正是这个功能存在的理由)', () => {
    expect(needsCloseGrace({ running: false, bgTasks: bgN(2) })).toBe(true)
  })

  it('闲着的 ⇒ 不要,当场关掉别打扰人', () => {
    expect(needsCloseGrace({ running: false })).toBe(false)
    expect(needsCloseGrace({ running: false, bgTasks: bgN(0) })).toBe(false)
  })

  // ── 电平塌陷那一路(2026-10-21 的事故)──────────────────────────────────────
  // 这一组才是这次修的东西:`running` 在一轮中间被误清,人看着「思考中…」关掉,旧判据
  // 把它当成"闲着的" ⇒ 当场掐 session、连浮条都没有。分辨力靠 `running: false` —— 去掉
  // `lastLiveAt` 那条判据,下面第一条立刻变红。
  it('★★ running 被误清、但她刚才还在产出 ⇒ 仍然要(修的就是这一条)', () => {
    const now = 1_000_000
    expect(needsCloseGrace({ running: false, bgTasks: bgN(0), lastLiveAt: now - 1000 }, now)).toBe(true)
  })

  it('★ 时刻还没过窗口就一直算数 —— 自动压缩可以跑好几分钟,那整段这一轮都还活着', () => {
    const now = 1_000_000
    expect(needsCloseGrace({ running: false, lastLiveAt: now - (LIVE_WINDOW_MS - 1) }, now)).toBe(true)
  })

  it('★ 窗口熬过去了 ⇒ 不要。`result` 没来过(子进程崩了)也不能让它永远欠一刀', () => {
    const now = 1_000_000
    expect(needsCloseGrace({ running: false, lastLiveAt: now - LIVE_WINDOW_MS }, now)).toBe(false)
    expect(needsCloseGrace({ running: false, lastLiveAt: now - LIVE_WINDOW_MS * 10 }, now)).toBe(false)
  })

  it('时刻被清掉了(= 这一轮权威地结束过)⇒ 不要', () => {
    const now = 1_000_000
    expect(needsCloseGrace({ running: false, lastLiveAt: null }, now)).toBe(false)
  })
})

describe('closeGraceText —— 说清楚牺牲的是什么', () => {
  it('后台那几件活要点名,且带上数量', () => {
    expect(closeGraceText({ running: false, bgTasks: bgN(3) })).toContain('3 件活')
    expect(closeGraceText({ running: true, bgTasks: bgN(1) })).toContain('1 件活')
  })

  it('只是这一轮在跑 ⇒ 不提后台', () => {
    const s = closeGraceText({ running: true, bgTasks: bgN(0) })
    expect(s).not.toContain('件活')
    expect(s).toContain('正在跑')
  })
})

describe('scheduleKill / cancelKill', () => {
  it('到点落刀,落完就不在待办里了', () => {
    const kill = vi.fn()
    scheduleKill('t1', kill)

    vi.advanceTimersByTime(CLOSE_GRACE_MS - 1)
    expect(kill).not.toHaveBeenCalled()
    expect(pendingKillIds()).toEqual(['t1'])

    vi.advanceTimersByTime(1)
    expect(kill).toHaveBeenCalledTimes(1)
    expect(pendingKillIds()).toEqual([])
  })

  it('★ 撤销之后再怎么走时钟也不落刀', () => {
    const kill = vi.fn()
    scheduleKill('t1', kill)

    expect(cancelKill('t1')).toBe(true)
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 10)
    expect(kill).not.toHaveBeenCalled()
  })

  it('★★ cancelKill 的返回值分得清「拦住了」和「已经晚了」—— App 拿它决定要不要还原 perms/asks', () => {
    const kill = vi.fn()
    scheduleKill('t1', kill)
    vi.advanceTimersByTime(CLOSE_GRACE_MS)

    // 刀已经落了,session 死透了 ⇒ false,还原出来只能是个空壳
    expect(cancelKill('t1')).toBe(false)
    // 压根没进过宽限期的也一样
    expect(cancelKill('never-scheduled')).toBe(false)
  })

  it('同一个 id 再排一次 ⇒ 以后一条为准,前一把刀不能还留着', () => {
    const first = vi.fn()
    const second = vi.fn()
    scheduleKill('t1', first)
    vi.advanceTimersByTime(CLOSE_GRACE_MS / 2)
    scheduleKill('t1', second)

    // 走满第一把刀原本的到点时刻
    vi.advanceTimersByTime(CLOSE_GRACE_MS / 2)
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()

    vi.advanceTimersByTime(CLOSE_GRACE_MS / 2)
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
  })

  it('自定义时长照走', () => {
    const kill = vi.fn()
    scheduleKill('t1', kill, 100)
    vi.advanceTimersByTime(100)
    expect(kill).toHaveBeenCalledTimes(1)
  })
})

describe('flushKills', () => {
  it('不带 pick ⇒ 全落,而且是立刻,不用等时钟', () => {
    const a = vi.fn()
    const b = vi.fn()
    scheduleKill('a', a)
    scheduleKill('b', b)

    flushKills()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
    expect(pendingKillIds()).toEqual([])
  })

  it('★★ 带 pick ⇒ 只落挑中的;关项目 A 不能掐掉项目 B 里正在宽限的那条', () => {
    const inA = vi.fn()
    const inB = vi.fn()
    scheduleKill('tab-in-A', inA)
    scheduleKill('tab-in-B', inB)

    flushKills((id) => id.endsWith('-A'))
    expect(inA).toHaveBeenCalledTimes(1)
    expect(inB).not.toHaveBeenCalled()
    expect(pendingKillIds()).toEqual(['tab-in-B'])

    // 没被挑中的那把刀仍然按原计划到点落下 —— flush 不该顺手把它的定时器也清了
    vi.advanceTimersByTime(CLOSE_GRACE_MS)
    expect(inB).toHaveBeenCalledTimes(1)
  })

  it('落过的不会再落第二次(定时器得一起清掉)', () => {
    const kill = vi.fn()
    scheduleKill('t1', kill)
    flushKills()
    vi.advanceTimersByTime(CLOSE_GRACE_MS * 2)
    expect(kill).toHaveBeenCalledTimes(1)
  })
})
