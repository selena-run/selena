// 首响应看门狗。两条 driver(mac 本机 agent.ts / VM 里的 headless-query-driver)共用这一份判据,
// 所以这里每一条断言都同时守着两条路 —— 这正是把它抽出来的理由。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createStallWatchdog, stallAction, stallMs } from './agent-stall'
import type { AgentEvent } from '../shared/agent'

const RUN = 'r1'
const ev = (e: Partial<AgentEvent> & { kind: AgentEvent['kind'] }): AgentEvent => ({ runId: RUN, ...e }) as AgentEvent

const KEY = 'SELENA_E2E_FAST_CLOCK'
const restore = process.env[KEY]
afterEach(() => {
  if (restore === undefined) delete process.env[KEY]
  else process.env[KEY] = restore
  vi.useRealTimers()
})

describe('stallMs — 节拍', () => {
  // ⚠️ 这条是 test-clock.test.ts「调用点登记」那一节的同款:`tickMs(fast, real)` 写反的话,
  //    用户装的那一版会在**第 3 秒**就喊"等了 3 秒还没开始回",而 e2e 恰好跑在 fast 档、
  //    永远看不见。默认档必须是给人用的那个值。
  // ⓘ 40 秒(2026-09-10 从 20 秒抬的):这把钟现在只盖「首字节之前」那一段,而 1M 上下文的
  //   prefill 超过 20 秒是常态 —— 用户报的误报就是这个。理由全在 agent-stall.ts 文件头那个框里。
  it('默认档 = 40 秒(给人用的那个值)', () => {
    delete process.env[KEY]
    expect(stallMs()).toBe(40_000)
  })
  it('e2e 加速档 = 3 秒', () => {
    process.env[KEY] = '1'
    expect(stallMs()).toBe(3_000)
  })
  it('读的是**调用当时**的 env(不是模块 import 那一刻)', () => {
    delete process.env[KEY]
    expect(stallMs()).toBe(40_000)
    process.env[KEY] = '1'
    expect(stallMs()).toBe(3_000)
  })

  // ⚠️ 回归钉子:2026-09-10 当天短暂把节拍改成"按 effort 分档"(high/xhigh → 40s,其余 20s),
  //    同日改回来 —— effort 影响的是 `message_start` **之后**的思考时长,而那段每 1.5 秒有一条
  //    `thinking_tokens` 心跳、压根走不到这把钟。按 effort 分档买的是相关性不是因果。
  //    这条断言就是防止有人再照"大上下文更慢"的直觉把 effort 塞回签名里。
  it('⚠️ 不按 effort 分档 —— 多传参数也不改变节拍', () => {
    delete process.env[KEY]
    expect((stallMs as (e?: string) => number)('high')).toBe(40_000)
    expect((stallMs as (e?: string) => number)('low')).toBe(40_000)
  })
})

describe('stallAction — 判据', () => {
  it('整理记忆开始 → 摘弦;整理记忆结束 → **重新上弦**', () => {
    // 这一对是「20 秒误报」那个 bug 的全部内容:压缩期间 CLI 一条消息都不发,而 150K 窗口压一次
    // 远不止 20 秒 —— 不让路的话每次整理记忆都会准点弹一句"可能是网络不通",而那是假话。
    expect(stallAction(ev({ kind: 'compacting', active: true }))).toBe('clear')
    // 压完还要接着干,那之后再卡住仍然该有人喊。
    expect(stallAction(ev({ kind: 'compacting', active: false }))).toBe('arm')
  })

  it('一轮收工(busy:false)→ 摘弦', () => {
    expect(stallAction(ev({ kind: 'busy', busy: false }))).toBe('clear')
  })

  it('刚发出去(busy:true)不摘弦 —— 那一刻正是要开始等的时候', () => {
    expect(stallAction(ev({ kind: 'busy', busy: true }))).toBe('none')
  })

  it('「还什么都没发生」的那几种不摘弦', () => {
    // 实测:服务地址连不上时,一轮里只会出现 session + thinking-start,然后彻底安静。
    expect(stallAction(ev({ kind: 'thinking-start' }))).toBe('none')
    expect(stallAction(ev({ kind: 'title', title: 'x' }))).toBe('none')
  })

  it('真有动静的摘弦', () => {
    expect(stallAction(ev({ kind: 'assistant-delta', text: 'hi' }))).toBe('clear')
    expect(stallAction(ev({ kind: 'usage', turnTokens: 1, sessionTokens: 1 }))).toBe('clear')
  })

  // ⚠️ 这两条守的是「说了真话就不再补猜测」那条不变式(整段理由在 stallAction 的 ⓘ 里)。
  //  · `notice` 是 api_retry 落地的形态(agent-translate 把它翻成一条说清原因的 notice)。
  //    它必须摘弦 —— 否则用户会先看到准确的「账号被暂停了」,40 秒后再收到一句自相矛盾的
  //    「多半是正在排队」。
  //  · `thinking_tokens` 落地成 `usage`(上一条已覆盖),那是「模型在算」的心跳。
  it('⚠️ notice(= api_retry 说完真话)必须摘弦', () => {
    expect(stallAction(ev({ kind: 'notice', level: 'error', text: '账号被暂停了。' }))).toBe('clear')
    expect(stallAction(ev({ kind: 'notice', level: 'warn', text: '服务正忙(过载)。' }))).toBe('clear')
  })

  it('auth-required 也摘弦 —— 登录窗口都弹出来了,再猜网络就是废话', () => {
    expect(stallAction(ev({ kind: 'auth-required' }))).toBe('clear')
  })
})

describe('createStallWatchdog — 真跑一遍', () => {
  it('上弦后到点才喊,而且喊的秒数由节拍派生', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    vi.advanceTimersByTime(19_999)
    expect(fired, '还没到点就喊 = 正常回合被误报').toEqual([])
    vi.advanceTimersByTime(1)
    // 秒数必须来自 ms(而不是那句话里写死的 20)—— 写死过一次,fast 档下当场对不上。
    expect(fired).toEqual([20])
  })

  it('中途有实质事件就不喊了', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    vi.advanceTimersByTime(5_000)
    w.note(ev({ kind: 'assistant-delta', text: '在想了' }))
    vi.advanceTimersByTime(60_000)
    expect(fired).toEqual([])
  })

  it('⚠️ 整理记忆:开始时让路、结束后重新上弦,压完再卡住仍然有人喊', () => {
    // 这条守的正是「三支必须是 if/else 链」那个坑:并列写的话 `compacting active:false` 先上弦、
    // 当场又被"compacting 也算实质事件"那支摘掉,于是压完之后真卡死就再也没人喊了。
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    w.note(ev({ kind: 'compacting', active: true }))
    vi.advanceTimersByTime(120_000) // 压了两分钟 —— 一声都不该出
    expect(fired, '整理记忆期间误报(用户报过的那条)').toEqual([])
    w.note(ev({ kind: 'compacting', active: false }))
    vi.advanceTimersByTime(20_000)
    expect(fired, '压完之后卡住了,却没人喊').toEqual([20])
  })

  it('收工之后再等多久都不喊', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    w.note(ev({ kind: 'busy', busy: false }))
    vi.advanceTimersByTime(60_000)
    expect(fired).toEqual([])
  })

  it('只喊一次(到点后不重新上弦)', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    vi.advanceTimersByTime(200_000)
    expect(fired).toEqual([20])
  })

  it('clear 之后到点不喊', () => {
    vi.useFakeTimers()
    const fired: number[] = []
    const w = createStallWatchdog((sec) => fired.push(sec), 20_000)
    w.arm()
    w.clear()
    vi.advanceTimersByTime(60_000)
    expect(fired).toEqual([])
  })
})
