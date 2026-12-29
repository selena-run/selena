// 补齐通道的两条不变量:**只问一次**、**补齐排在实时之前**。
//
// 两条都是「同一段对话画两遍」那一族(设计文档 §4.2,以及手机端刚修完的
// `net.ts` 单飞 socket)。`applyEvent` 不幂等 —— 重放一批 backlog 就是多一批卡片。
//
// ⚠️ 每条都做过变异验证(把 catch-up.ts 里对应那一行删掉/改掉,对应的用例必须翻红):
//    · `if (asked) return { events: [], gap: false }` 删掉 ⇒ 前两条红
//    · `asked = true` 挪到 `return ask()` 之后 ⇒ 「还在飞的时候」那条红(同 tick 两趟都能过)
//    · `if (opened) return` 删掉 ⇒ 「第二批一条都不认」红
//    · `live` 里的 `else held.push(e)` 改成无条件 `apply(e)` ⇒ 「先攒着」那两条红

import { describe, it, expect, vi } from 'vitest'
import type { AgentEvent } from '../../shared/agent'
import { catchUpOnce, landBacklog, orderedIntake, __resetCatchUpForTest, type CatchUp, type OrderedIntake } from './catch-up'

const ev = (text: string): AgentEvent => ({ kind: 'user', runId: 'tab-1', text })
const texts = (list: AgentEvent[]): string[] => list.map((e) => ('text' in e ? e.text : e.kind))

describe('catchUpOnce —— 一个文档只许问一次', () => {
  it('★★ StrictMode 双跑(同一 tick 连着两趟)⇒ 只问 main 一次,第二趟空手回来', async () => {
    __resetCatchUpForTest()
    const reply: CatchUp = { events: [ev('手机上说的'), ev('她回的')], gap: false }
    const ask = vi.fn(async () => reply)

    // 挂载 → 清理 → 再挂载。清理撤得掉订阅,撤不掉飞在路上的 invoke,所以两趟都会回来。
    const [first, second] = await Promise.all([catchUpOnce(ask), catchUpOnce(ask)])

    expect(ask).toHaveBeenCalledTimes(1)
    expect(texts(first.events)).toEqual(['手机上说的', '她回的'])
    // 第二趟必须是空的 —— 拿到同一批就等于 apply 两遍。
    expect(second.events).toEqual([])
    expect(second.gap).toBe(false)
  })

  it('★ 第一趟还在飞的时候第二趟就来了 ⇒ 也不许再问(旗子立在 await 之前)', async () => {
    __resetCatchUpForTest()
    let release = (): void => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const ask = vi.fn(async (): Promise<CatchUp> => {
      await gate
      return { events: [ev('补的')], gap: true }
    })

    const first = catchUpOnce(ask) // 还没回来
    const second = await catchUpOnce(ask) // 这一趟当场空手回
    expect(ask).toHaveBeenCalledTimes(1)
    expect(second.events).toEqual([])

    release()
    expect(texts((await first).events)).toEqual(['补的'])
  })

  it('问失败了也算问过 —— 宁可少补也不能重复画', async () => {
    __resetCatchUpForTest()
    const boom = vi.fn(async (): Promise<CatchUp> => {
      throw new Error('ipc 挂了')
    })
    await expect(catchUpOnce(boom)).rejects.toThrow('ipc 挂了')
    const again = vi.fn(async (): Promise<CatchUp> => ({ events: [ev('x')], gap: false }))
    expect((await catchUpOnce(again)).events).toEqual([])
    expect(again).not.toHaveBeenCalled()
  })

  it('整页重载后(模块重新求值)重新问 —— 那是一块空白界面,它真的又缺那一段了', async () => {
    __resetCatchUpForTest()
    const ask = vi.fn(async (): Promise<CatchUp> => ({ events: [ev('补的')], gap: false }))
    await catchUpOnce(ask)
    __resetCatchUpForTest() // ≡ 模块被重新求值
    expect(texts((await catchUpOnce(ask)).events)).toEqual(['补的'])
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

describe('orderedIntake —— 补齐排在实时之前', () => {
  it('★★ 往返途中到的实时事件先攒着 ⇒ 落地顺序是「补齐 → 攒着的 → 之后的」', () => {
    const seen: AgentEvent[] = []
    const intake = orderedIntake((e) => seen.push(e))

    // 订阅已经建好、invoke 还在路上:这时候手机那一轮正在流式吐字。
    intake.live(ev('实时①'))
    intake.live(ev('实时②'))
    expect(seen).toEqual([]) // 一条都不许先落地

    intake.backlog([ev('补齐①'), ev('补齐②')])
    intake.live(ev('实时③'))

    expect(texts(seen)).toEqual(['补齐①', '补齐②', '实时①', '实时②', '实时③'])
  })

  it('★ 什么都不用补(空数组)也要放闸,不然实时那批永远卡着', () => {
    const seen: AgentEvent[] = []
    const intake = orderedIntake((e) => seen.push(e))
    intake.live(ev('实时①'))
    intake.backlog([])
    intake.live(ev('实时②'))
    expect(texts(seen)).toEqual(['实时①', '实时②'])
  })

  it('★★ 第二批 backlog 一条都不认 —— catchUpOnce 之后的第二道网', () => {
    const seen: AgentEvent[] = []
    const intake = orderedIntake((e) => seen.push(e))
    intake.backlog([ev('补齐①')])
    intake.backlog([ev('补齐①')]) // 双跑漏过来的那一份
    intake.live(ev('实时①'))
    expect(texts(seen)).toEqual(['补齐①', '实时①'])
  })

  it('放行攒着的那批时 apply 又同步产生了 live ⇒ 走直通,不会被漏在数组里', () => {
    const seen: AgentEvent[] = []
    const intake: OrderedIntake = orderedIntake((e) => {
      seen.push(e)
      // thinking-stop 那条路会 setTimeout 回来再 apply;这里模拟"放行过程中又来一条"。
      if ('text' in e && e.text === '实时①') intake.live(ev('实时①的尾巴'))
    })
    intake.live(ev('实时①'))
    intake.backlog([ev('补齐①')])
    expect(texts(seen)).toEqual(['补齐①', '实时①', '实时①的尾巴'])
  })
})

// 2026-12-10:补齐那批原来是「问到就落」,今天不出事只因为 hydrate 那几趟 invoke 碰巧先回来
// (理由见 catch-up.ts 的 landBacklog)。现在是早问晚落,序是显式的。
describe('landBacklog —— 补齐要等 hydrate 落地', () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
    let resolve!: (v: T) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
    return { promise, resolve, reject }
  }
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
  const notice = (): AgentEvent => ({ kind: 'notice', runId: 'tab-1', level: 'warn', text: '缺了一段' })

  it('★ 补齐先回来、hydrate 还没落 ⇒ 一条都不落;hydrate 一落,补齐在前、攒着的实时在后', async () => {
    const seen: AgentEvent[] = []
    const intake = orderedIntake((e) => seen.push(e))
    const hydrated = deferred<void>()
    const done = landBacklog(Promise.resolve({ events: [ev('补齐①')], gap: false }), hydrated.promise, intake, notice)

    intake.live(ev('实时①'))
    await flush()
    expect(seen).toEqual([]) // ← 这时候落下去就是落在临时 tabs 上

    hydrated.resolve()
    await done
    expect(texts(seen)).toEqual(['补齐①', '实时①'])
  })

  it('gap ⇒ 末尾挂那条提示(在 hydrate 之后才取,挂得上当前那条 tab)', async () => {
    const seen: AgentEvent[] = []
    let active = '临时'
    const hydrated = deferred<void>()
    const done = landBacklog(
      Promise.resolve({ events: [ev('补齐①')], gap: true }),
      hydrated.promise,
      orderedIntake((e) => seen.push(e)),
      () => ({ kind: 'notice', runId: active, level: 'warn', text: '缺了一段' })
    )
    active = 'tab-7' // hydrate 把选中的那条换成了存档里的
    hydrated.resolve()
    await done
    expect(texts(seen)).toEqual(['补齐①', '缺了一段'])
    expect(seen[1].runId).toBe('tab-7')
  })

  it('问 main 失败也放闸 —— 但同样等 hydrate', async () => {
    const seen: AgentEvent[] = []
    const intake = orderedIntake((e) => seen.push(e))
    const hydrated = deferred<void>()
    const done = landBacklog(Promise.reject(new Error('ipc')), hydrated.promise, intake, notice)
    intake.live(ev('实时①'))
    await flush()
    expect(seen).toEqual([])
    hydrated.resolve()
    await done
    expect(texts(seen)).toEqual(['实时①'])
    intake.live(ev('实时②'))
    expect(texts(seen)).toEqual(['实时①', '实时②'])
  })
})
