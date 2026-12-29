// 加速时钟本身。看着像在测三元运算符,但它守的是一条会同时放倒所有调用点的不变式:
//
//   **没设 env 时必须返回 `real`。**
//
// 三元写反、env 名字打错、判据从 `=== '1'` 松成 truthy —— 任何一种都会让用户装的 Selena
// 跑在测试节拍上(注意力面板每 2 秒重算一次、看门狗 3 秒就喊"没有任何回应")。这类 bug 在
// e2e 里**永远看不见**,因为 e2e 恰好就是设了 env 的那一档。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { fastClock, tickMs } from './test-clock'

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/selena-test' }, shell: { openExternal: () => {} } }))

const KEY = 'SELENA_E2E_FAST_CLOCK'
const restore = process.env[KEY]

afterEach(() => {
  if (restore === undefined) delete process.env[KEY]
  else process.env[KEY] = restore
})

describe('加速时钟', () => {
  it('没设 env:拿到真实值(用户装的那一版走这条路)', () => {
    delete process.env[KEY]
    expect(fastClock()).toBe(false)
    expect(tickMs(30_000, 2_000)).toBe(30_000)
  })

  it('设成 1:拿到测试值', () => {
    process.env[KEY] = '1'
    expect(fastClock()).toBe(true)
    expect(tickMs(30_000, 2_000)).toBe(2_000)
  })

  it('**只认 "1"** —— 空串/0/false/随便一个字都算没开', () => {
    // 判据松成 truthy 的话,`SELENA_E2E_FAST_CLOCK=0` 反而会把加速档打开(经典陷阱),
    // 而写这行的人以为自己关掉了。
    for (const v of ['', '0', 'false', 'no', 'true', 'yes']) {
      process.env[KEY] = v
      expect(tickMs(30_000, 2_000), `env=${JSON.stringify(v)}`).toBe(30_000)
    }
  })

  it('读的是**调用当时**的 env,不是模块加载时缓存的一份', () => {
    // 缓存了的话,单测里两档就没法各验一次 —— 上面那几条会一起变成套套逻辑。
    delete process.env[KEY]
    expect(tickMs(9, 1)).toBe(9)
    process.env[KEY] = '1'
    expect(tickMs(9, 1)).toBe(1)
  })
})

// ── 调用点登记 ────────────────────────────────────────────────────────────────
//
// **每加一个 `tickMs` 调用点,就往这儿加一行。** 这一节看着像"断言常数等于它自己",但它精准
// 地守着这次改动**唯一**的新失误模式:`tickMs(fast, real)` 把两个参数写反 —— 那样用户装的
// 那一版会跑在测试节拍上(建议卡片 1.5 秒就降级到兜底、问候语永远是模板),**没有任何东西会
// 报错**,e2e 也看不见(它恰好就是加速那一档),只有用户觉得"她怎么越来越笨了"。
//
// 另外三个调用点(注意力重算/静默补算、到期扫描)用的是**行为**测试而不是这种值断言 ——
// 它们有 start/stop 入口,能用假时钟真跑一遍(butler-attention.test.ts、tasks-scheduler.test.ts)。
// 下面这两个是"等模型多久"的超时,真跑一遍要连 SDK 一起桩掉,不值;弱一档的守卫在这里够用,
// 因为它们改错的后果是**静默降级**而不是行为翻转。
describe('调用点:默认档必须是给人用的那个值', () => {
  it('建议卡片生成上限 = 12s', async () => {
    delete process.env[KEY]
    const { GEN_TIMEOUT_MS } = await import('./suggestions')
    expect(GEN_TIMEOUT_MS).toBe(12_000)
  })

  it('简报问候语上限 = 9s', async () => {
    delete process.env[KEY]
    const { GREETING_TIMEOUT_MS } = await import('./butler-briefing')
    expect(GREETING_TIMEOUT_MS).toBe(9_000)
  })
})
