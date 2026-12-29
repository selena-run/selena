// @vitest-environment jsdom
//
// 顶栏那颗账号用量。这里钉的全是「错了不会报错、只会悄悄说假话」那一类:
//  ① 取不到时**留着上一次的数并标脏** —— 抹掉是"顶栏的东西一会儿有一会儿没有",
//     而拿着旧数装成实时的更糟(人正是靠它决定还能不能再甩一件事下去);
//  ② 网线那头给的百分比要夹到 0–100:一个 320 会把条画出格子外面,而这不会报错;
//  ③ 没变就不重画 —— 顶栏重画在录音期间是禁忌(见 main.ts 文件头);
//  ④ 挑哪两格走的是 shared 那份(和电脑那颗同一个判断),这儿只验它确实接上了。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { coerceUsage, menuHtml, pillHtml, pillLabel, UsageBar, USAGE_POLL_MS } from './usage'
import type { AccountUsage } from '@shared/agent'
import type { Conn } from './net'

const usage = (five: number, week: number): AccountUsage => ({
  available: true,
  subscriptionType: 'max',
  windows: [
    { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: null },
    { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: null }
  ]
})

/** 只有 `ask` 是真用得上的 —— 别的方法这一层碰不到。 */
const connWith = (ask: (op: string) => Promise<unknown>): Conn => ({ ask } as unknown as Conn)

beforeEach(() => {
  localStorage.clear()
})

describe('回包的把关', () => {
  it('百分比夹到 0–100 —— 一个 320 会把条画出格子外面', () => {
    const got = coerceUsage({
      available: true,
      windows: [
        { key: 'five_hour', label: 'a', utilization: 320, resetsAt: null },
        { key: 'seven_day', label: 'b', utilization: -3, resetsAt: null }
      ]
    })
    expect(got?.windows.map((w) => w.utilization)).toEqual([100, 0])
  })

  it('没有 key 的窗口整条丢掉,不拿个空标签占一格', () => {
    const got = coerceUsage({ available: true, windows: [{ label: '没 key' }, { key: 'five_hour', utilization: 5 }] })
    expect(got?.windows).toHaveLength(1)
    // label 缺席时退到 key,不是 undefined —— 那会在面板上画出 "undefined"
    expect(got?.windows[0]).toMatchObject({ key: 'five_hour', label: 'five_hour', utilization: 5 })
  })

  it('utilization 认不出来当 0,但这一格还留着(服务端发了就是有这个窗口)', () => {
    const got = coerceUsage({ available: true, windows: [{ key: 'five_hour', utilization: '一半' }] })
    expect(got?.windows[0]?.utilization).toBe(0)
  })

  // ★ `available:false` 是**有效回答**(API-key / Bedrock 那类账号没有套餐窗口),
  //   不是"没取到" —— 当成没取到会让手机一直重试一个永远不会有的数。
  it('available:false 是有效回答,不是"没取到"', () => {
    expect(coerceUsage({ available: false })).toEqual({ available: false, subscriptionType: null, windows: [] })
  })

  it('形状不对一律当没有', () => {
    expect(coerceUsage(null)).toBeNull()
    expect(coerceUsage('45%')).toBeNull()
  })
})

describe('pill 上画什么', () => {
  it('两格,5 小时在前;百分比取整', () => {
    const html = pillHtml(usage(16.4, 45.6))
    expect(html.indexOf('5h 16%')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('7d 46%')).toBeGreaterThan(html.indexOf('5h 16%'))
  })

  // ★ 条的宽度必须来自百分比本身。写死/算错的表现是"条和数字对不上",而两个都在屏幕上。
  it('条宽跟着百分比走', () => {
    expect(pillHtml(usage(16, 45))).toContain('width:16%')
    expect(pillHtml(usage(16, 45))).toContain('width:45%')
  })

  it('90% 起变色 —— 快满了要看得出来', () => {
    expect(pillHtml(usage(89, 10))).not.toContain('is-high')
    expect(pillHtml(usage(90, 10))).toContain('is-high')
  })

  // ★ 没数据就整颗不画。画一格 0% 的假数据比不显示更糟:人会照着一个假的余量安排活。
  it('没数据 / 没有套餐窗口 → 空串(顶栏那颗整个不出现)', () => {
    expect(pillHtml(null)).toBe('')
    expect(pillHtml({ available: false, subscriptionType: null, windows: [] })).toBe('')
  })

  it('无障碍那一句走 shared 的同一句话', () => {
    expect(pillLabel(usage(16, 45))).toBe('账号用量 —— 5 小时 16% · 7 天 45%')
  })
})

describe('详情面板', () => {
  it('pill 上只有两格,面板里每个窗口都列(含 per-model 的周窗口)', () => {
    const u: AccountUsage = {
      ...usage(16, 45),
      windows: [...usage(16, 45).windows, { key: 'model:Fable', label: 'Weekly · Fable', utilization: 3, resetsAt: null }]
    }
    expect(pillHtml(u).match(/usage__leg/g)).toHaveLength(2)
    expect(menuHtml(u, false)).toContain('Weekly · Fable')
  })

  // ⚠️ **必须用假时钟**。真实时间下这条会偶发红:`formatReset` 是向下取整的,而全量跑
  //    (128 个文件并发)时,从造出 resetsAt 到断言之间掉个一两秒很正常 —— 20 分钟就成了
  //    19 分钟。挂的时候看起来像功能坏了,其实是测试自己不稳。
  it('还有多久重置写在行里', () => {
    vi.useFakeTimers()
    try {
      const u = usage(16, 45)
      u.windows[0]!.resetsAt = new Date(Date.now() + 20 * 60_000).toISOString()
      expect(menuHtml(u, false)).toContain('20 分钟后重置')
    } finally {
      vi.useRealTimers()
    }
  })

  // ★ 旧数就得明说是旧数 —— 一个断了网的手机拿着五分钟前的数字装成实时的,
  //   正是这颗 pill 唯一能造成实际损失的坏法。
  it('脏的时候明说「是上一次的数」', () => {
    expect(menuHtml(usage(16, 45), true)).toContain('上一次的数')
    expect(menuHtml(usage(16, 45), false)).not.toContain('上一次的数')
  })

  it('订阅类型来自服务端时会转义,不直接进 HTML', () => {
    const u = { ...usage(16, 45), subscriptionType: '<img>' }
    expect(menuHtml(u, false)).toContain('&lt;img&gt;')
    expect(menuHtml(u, false)).not.toContain('<img>')
  })
})

describe('UsageBar 的取数与降级', () => {
  it('取到了就画,并写进缓存(下次冷启动先有东西看)', async () => {
    const bar = new UsageBar()
    expect(await bar.refresh(connWith(async () => usage(16, 45)))).toBe(true)
    expect(bar.html()).toContain('5h 16%')
    expect(bar.isStale()).toBe(false)
    expect(localStorage.getItem('selena.usage')).toContain('five_hour')
  })

  it('冷启动从缓存捞出来的那份天然是脏的 —— 还没跟电脑对过', () => {
    localStorage.setItem('selena.usage', JSON.stringify(usage(16, 45)))
    const bar = new UsageBar()
    expect(bar.html()).toContain('5h 16%')
    expect(bar.isStale()).toBe(true)
  })

  // ★ 这条是这份文件里最值钱的一条:断线时把旧数抹掉,顶栏上的东西就会一会儿有一会儿没有。
  it('断线不清空,只标脏', async () => {
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => usage(16, 45)))
    await bar.refresh(
      connWith(() => {
        throw new Error('断了')
      })
    )
    expect(bar.html()).toContain('5h 16%')
    expect(bar.isStale()).toBe(true)
  })

  // ★ 电脑那边一段活会话都没有、探测也没成时给的是 null。那是"这一次没问出来",
  //   不是"用量归零了" —— 拿它覆盖手上那份会让顶栏当场空掉。
  it('电脑答 null 时不动手上那份', async () => {
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => usage(16, 45)))
    await bar.refresh(connWith(async () => null))
    expect(bar.snapshot()?.windows[0]?.utilization).toBe(16)
    expect(bar.isStale()).toBe(true)
  })

  // ★ e2e 实测到过的那一下:顶栏上好好的两格,点开面板的瞬间整颗变成「这个账号没有套餐
  //   用量窗口」—— 电脑那边的 idle 探测抖了一次就够。真换了账号类型的人重启一次就纠正,
  //   而"用着用着数字自己没了"是没法解释的。
  it('手上有窗口时,一句 available:false 不许把它抹掉', async () => {
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => usage(16, 45)))
    await bar.refresh(connWith(async () => ({ available: false })))
    expect(bar.html()).toContain('5h 16%')
    expect(bar.isStale()).toBe(true)
  })

  it('手上本来就没有窗口时,available:false 如实收下(那种账号本来就没有)', async () => {
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => ({ available: false })))
    expect(bar.snapshot()).toEqual({ available: false, subscriptionType: null, windows: [] })
    expect(bar.html()).toBe('')
    expect(bar.isStale()).toBe(false)
  })

  // ★ 顶栏重画在录音期间是禁忌(重建输入框会把打到一半的字弄没),所以"没变化"必须
  //   如实返回 false —— 一轮对话里这个函数会被调好几次。
  it('数字没变就不要求重画', async () => {
    const bar = new UsageBar()
    const conn = connWith(async () => usage(16, 45))
    expect(await bar.refresh(conn)).toBe(true)
    expect(await bar.refresh(conn)).toBe(false)
    expect(await bar.refresh(connWith(async () => usage(17, 45)))).toBe(true)
  })

  it('脏→干净也算变化 —— 面板上那句提示要跟着消失', async () => {
    localStorage.setItem('selena.usage', JSON.stringify(usage(16, 45)))
    const bar = new UsageBar()
    // 数字一模一样,变的只有"这份是不是刚跟电脑对过"
    expect(await bar.refresh(connWith(async () => usage(16, 45)))).toBe(true)
  })

  it('没连上时一次都不问', async () => {
    const ask = vi.fn()
    expect(await new UsageBar().refresh(null)).toBe(false)
    expect(ask).not.toHaveBeenCalled()
  })

  it('调的是 account.usage 这条 op', async () => {
    const ask = vi.fn(async () => usage(16, 45))
    await new UsageBar().refresh(connWith(ask as unknown as (op: string) => Promise<unknown>))
    expect(ask).toHaveBeenCalledWith('account.usage')
  })

  it('定时那条路:成功之后要等满一个间隔才再问', async () => {
    const bar = new UsageBar()
    const t0 = 1_000_000
    await bar.refresh(connWith(async () => usage(16, 45)), t0)
    expect(bar.due(t0 + USAGE_POLL_MS - 1)).toBe(false)
    expect(bar.due(t0 + USAGE_POLL_MS)).toBe(true)
  })

  // ★ 2026-08-19:自证过期的快照(它声称的 5 小时重置时刻早就过去了)当"没问出来"处理 ——
  //   电脑那边一圈会话全冻在上一个 5 小时块里时会把最不旧的那份发过来,收下就是两块屏
  //   对同一个账号报不同的余量。判断在 shared/usage.ts 的 isUsageStale。
  it('自证过期的快照不覆盖手上那份,只标脏', async () => {
    const NOW = Date.parse('2026-08-19T08:10:00Z')
    const at = (iso: string, week: number): AccountUsage => ({
      ...usage(20, week),
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: 20, resetsAt: iso },
        { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: null }
      ]
    })
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => at('2026-08-19T08:49:59Z', 70)), NOW)
    expect(bar.snapshot()?.windows[1]?.utilization).toBe(70)
    // 上一个 5 小时块里取的那份(03:50 重置)—— 丢掉,顶栏还是 70
    await bar.refresh(connWith(async () => at('2026-08-19T03:50:00Z', 62)), NOW + 1000)
    expect(bar.snapshot()?.windows[1]?.utilization).toBe(70)
    expect(bar.isStale()).toBe(true)
    // 而且不推进时间戳 —— 这一轮等于没问出来,下一轮该照常问
    expect(bar.due(NOW + 1000 + USAGE_POLL_MS)).toBe(true)
  })

  // ★ 2026-08-21:同一个症状复发(7 天在 90% 和 92% 之间跳),但这回那份旧快照和当前那份
  //   **在同一个 5 小时块里** —— 上面那道过期闸的分辨率只有一个块,完全判不出来。判据换成
  //   「同一代窗口里利用率只增不减」(shared/usage.ts 的 compareUsageRecency)。
  //   数字取自电脑上落盘的真实值:冻住那份 5h=9%/7d=90%、水位线是整秒 07:00:00.000Z
  //   (比当前那份的 06:59:59.98 还**晚** 0.2 秒);当前那份 5h=24%/7d=92%。
  //
  // 变异验证:把 usage.ts 里的 `older` 判定去掉 → 本条变红。
  it('★ 同一个块里取样更早的那份不覆盖手上那份,只标脏', async () => {
    const NOW = Date.parse('2026-08-21T03:34:00Z')
    const at = (five: number, week: number, fiveIso: string, weekIso: string): AccountUsage => ({
      ...usage(five, week),
      windows: [
        { key: 'five_hour', label: 'Session · 5 小时', utilization: five, resetsAt: fiveIso },
        { key: 'seven_day', label: 'Weekly · 7 天', utilization: week, resetsAt: weekIso }
      ]
    })
    const LIVE = at(24, 92, '2026-08-21T06:59:59.984613+00:00', '2026-08-22T11:59:59.984637+00:00')
    const FROZEN = at(9, 90, '2026-08-21T07:00:00.000Z', '2026-08-22T12:00:00.000Z')
    const bar = new UsageBar()
    await bar.refresh(connWith(async () => LIVE), NOW)
    expect(bar.snapshot()?.windows[1]?.utilization).toBe(92)
    await bar.refresh(connWith(async () => FROZEN), NOW + 1000)
    expect(bar.snapshot()?.windows[1]?.utilization).toBe(92) // ← 没这道闸这里会变成 90
    expect(bar.isStale()).toBe(true)
    expect(bar.due(NOW + 1000 + USAGE_POLL_MS)).toBe(true) // 等于没问出来,下一轮照常问
    // 反过来:真的往前走了就要收
    await bar.refresh(connWith(async () => at(25, 93, '2026-08-21T06:59:59.99+00:00', '2026-08-22T11:59:59.99+00:00')), NOW + 2000)
    expect(bar.snapshot()?.windows[1]?.utilization).toBe(93)
  })

  // ★ 失败**不推进时间戳**,否则一次断线会让接下来五分钟都不再重试。
  it('失败之后马上还能再问', async () => {
    const bar = new UsageBar()
    const t0 = 1_000_000
    await bar.refresh(connWith(async () => usage(16, 45)), t0)
    await bar.refresh(
      connWith(() => {
        throw new Error('断了')
      }),
      t0 + 10
    )
    expect(bar.due(t0 + USAGE_POLL_MS)).toBe(true)
  })
})
