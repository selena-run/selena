// 到点提醒的 tick。这里只钉**一条**性质,但它很贵(设计文档 P1-2):
//
//   定时器回调抛出的异常没有任何人接 → uncaughtException → `app.exit(1)`。
//
// 也就是说在加隔离之前,任何一条待办的数据把 `fire`/`noteTaskDue` 弄崩,代价是**整个应用
// 当场退出**;而退出又恰好会撞上落盘的截断窗口(P0-2)—— 一个提醒的小 bug 能演变成丢对话。
//
// 隔离必须是两层:外层保住 app,内层**逐条待办** —— 一条坏数据不该让后面所有人的提醒都不响。
//
// ⚠️ 下面「失败隔离」「节拍」两组的夹具都带 `pinned: true`:计划时间到点只给钉住的提醒
//    (§7.1 第 7 条,见文件末那一组)。不带的话它们会因为「没钉住不响」而红/假绿,和要钉的性质无关。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const notices: string[] = []
const dued: string[] = []
const noted: string[] = []
let tasks: Array<Record<string, unknown>> = []
let throwOnTitle = ''

vi.mock('electron', () => ({
  Notification: Object.assign(
    class {
      show(): void {}
    },
    { isSupported: () => false }
  )
}))
vi.mock('./butler', () => ({
  emitNotice: (t: string) => {
    if (throwOnTitle && t.includes(throwOnTitle)) throw new Error('这条提醒炸了')
    notices.push(t)
  },
  getSnapshot: () => ({ profile: { name: '小助' } })
}))
vi.mock('./butler-attention', () => ({
  noteTaskDue: (t: { title: string }) => noted.push(t.title)
}))
vi.mock('./tasks', () => ({
  getSnapshot: () => ({ tasks, workflow: { active: ['TODO', 'NEXT'] } }),
  heartbeat: () => undefined,
  emitDue: (id: string) => dued.push(id)
}))

const past = (): string => new Date(Date.now() - 1000).toISOString()

async function freshTick(): Promise<() => void> {
  vi.resetModules()
  const mod = await import('./tasks-scheduler')
  // tick 不是导出的 —— 经 start/stop 驱动它。start 会把 lastTick 设成"现在",所以要先启动、
  // 再把到期时间设在**启动之后**才会触发……那样测起来很绕。改用假时钟推进 interval。
  mod.startTaskScheduler()
  return () => mod.stopTaskScheduler()
}

beforeEach(() => {
  notices.length = 0
  dued.length = 0
  noted.length = 0
  throwOnTitle = ''
  tasks = []
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('tick 的失败隔离', () => {
  it('正常路径:到点的待办会发提醒 + 记一条「需要你关注」', async () => {
    const stop = await freshTick()
    // 启动时 lastTick=now;把到期时间放在启动之后、下一跳之前
    tasks = [{ id: 't1', title: '交周报', state: 'TODO', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices.some((n) => n.includes('交周报'))).toBe(true)
    expect(dued).toContain('t1')
    expect(noted).toContain('交周报')
    stop()
  })

  it('**一条待办把提醒弄崩,后面的照常响**(内层隔离)', async () => {
    const stop = await freshTick()
    const soon = (): string => new Date(Date.now() + 1000).toISOString()
    tasks = [
      { id: 'bad', title: '坏数据', state: 'TODO', pinned: true, scheduled: soon() },
      { id: 'good', title: '好待办', state: 'TODO', pinned: true, scheduled: soon() }
    ]
    throwOnTitle = '坏数据'
    await vi.advanceTimersByTimeAsync(46_000)
    // 坏的那条没发出去 —— 但好的那条必须发出去
    expect(notices.some((n) => n.includes('好待办'))).toBe(true)
    expect(dued).toContain('good')
    stop()
  })

  it('**tick 整体永不抛** —— 抛出去就是 uncaughtException → app.exit(1)', async () => {
    const stop = await freshTick()
    tasks = [{ id: 'x', title: '会炸的', state: 'TODO', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]
    throwOnTitle = '会炸的'
    // advanceTimersByTimeAsync 会把定时器回调里的同步抛出原样丢出来 —— 不抛才算过
    let threw: unknown = null
    try {
      await vi.advanceTimersByTimeAsync(46_000)
    } catch (e) {
      threw = e
    }
    expect(threw).toBeNull()
    stop()
  })

  it('时钟继续走:崩过一跳之后,下一跳照常工作', async () => {
    const stop = await freshTick()
    tasks = [{ id: 'x', title: '会炸的', state: 'TODO', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]
    throwOnTitle = '会炸的'
    await vi.advanceTimersByTimeAsync(46_000)

    throwOnTitle = ''
    tasks = [{ id: 'y', title: '后来的', state: 'TODO', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices.some((n) => n.includes('后来的'))).toBe(true)
    stop()
  })

  it('已完成/不在工作流 active 里的待办不会响', async () => {
    const stop = await freshTick()
    tasks = [{ id: 'done', title: '已经做完了', state: 'DONE', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices).toHaveLength(0)
    stop()
  })

  // B4:软删除后 state 还是 TODO —— 只看 state 的话,删进回收站的待办到点照样喊你。
  // 两条除了 deletedAt 以外完全同形(同状态、同一时刻到期),活的那条是对照:它必须响,
  // 证明这一跳确实扫到了那个时刻,回收站那条的"没响"才有意义。
  it('回收站里的待办到点不响、不进「需要你关注」;同一时刻的活待办照常响', async () => {
    const stop = await freshTick()
    const soon = new Date(Date.now() + 1000).toISOString()
    tasks = [
      { id: 'gone', title: '删掉了的', state: 'TODO', pinned: true, scheduled: soon, deletedAt: new Date().toISOString() },
      { id: 'live', title: '还活着的', state: 'TODO', pinned: true, scheduled: soon }
    ]
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices.some((n) => n.includes('还活着的')), '对照:活的那条该响').toBe(true)
    expect(notices.some((n) => n.includes('删掉了的'))).toBe(false)
    expect(dued).not.toContain('gone')
    expect(noted).not.toContain('删掉了的')
    stop()
  })

  it('启动时不会把历史到期的全喊一遍(lastTick 从"现在"起算)', async () => {
    tasks = [{ id: 'old', title: '上周就该做的', state: 'TODO', pinned: true, scheduled: past() }]
    const stop = await freshTick()
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices).toHaveLength(0)
    stop()
  })
})

// 上面每条都写着 `advanceTimersByTimeAsync(46_000)`,那个 46 秒是**有含义**的:扫描节拍是 45s。
// 但没有一条说破它,于是"节拍变成 5 分钟"这种回归只会让上面几条一起超时红掉,报错却指向
// "提醒没发出来" —— 找错地方。更要紧的是:e2e 现在跑在加速档(1.5s),那边已经不守节拍了。
// 这一条把节拍本身钉成显式断言,红的时候直接告诉你是节拍变了。
describe('到期扫描的节拍(默认档 = 用户装的那一版)', () => {
  it('45 秒一跳 —— 44 秒时还没跳,46 秒时跳了', async () => {
    const stop = await freshTick()
    tasks = [{ id: 't1', title: '交周报', state: 'TODO', pinned: true, scheduled: new Date(Date.now() + 1000).toISOString() }]

    await vi.advanceTimersByTimeAsync(44_000)
    expect(notices, '44 秒:第一跳还没到').toHaveLength(0)

    await vi.advanceTimersByTimeAsync(2_000) // → 46s
    expect(notices.some((n) => n.includes('交周报')), '46 秒:该跳了').toBe(true)
    stop()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 到点提醒只给钉住的(设计文档 §7.1 第 7 条)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 未钉住的钟点是排期现算的建议,随时会被挪,到点不喊;钉住的 / 会议形状的 / 日历来源的 / 重复的照喊;
// `deadline` 不看钉没钉。全部放在**同一跳、同一时刻**到期 —— 每个「该响」的都是「不响」那条的对照:
// 它们响了,证明这一跳确实扫到了那个时刻,未钉住那条的"没响"才有意义。
describe('计划时间到点只提醒钉住的', () => {
  it('未钉住带钟点的不响;钉住 / 会议形状 / 日历来源 / 重复的照响;deadline 照响', async () => {
    const stop = await freshTick()
    const soonMs = Date.now() + 1000
    const soon = new Date(soonMs).toISOString()
    const later = new Date(soonMs + 30 * 60_000).toISOString()
    tasks = [
      { id: 'loose', title: '没钉住的', state: 'TODO', scheduled: soon },
      { id: 'pinned', title: '钉住的', state: 'TODO', pinned: true, scheduled: soon },
      // 会议形状(钟点 + scheduledEnd)—— 手动建的,只靠 isBlockTask 这一支认出来
      { id: 'block', title: '会议形状的', state: 'TODO', scheduled: soon, scheduledEnd: later, source: { kind: 'manual' } },
      // 日历来源但没有 scheduledEnd —— 只靠 isCalendarTask 这一支认出来
      { id: 'cal', title: '日历来的', state: 'TODO', scheduled: soon, source: { kind: CALENDAR_SOURCE_KIND, externalId: 'ev' }, mirror: MEETING_MIRROR },
      { id: 'rec', title: '重复的', state: 'TODO', scheduled: soon, recurrence: { every: 1, unit: 'day', from: 'scheduled' } },
      { id: 'dl', title: '截止的', state: 'TODO', deadline: soon }
    ]
    await vi.advanceTimersByTimeAsync(46_000)
    for (const title of ['钉住的', '会议形状的', '日历来的', '重复的', '截止的']) {
      expect(notices.some((n) => n.includes(title)), `${title}该响`).toBe(true)
    }
    expect(dued).toEqual(expect.arrayContaining(['pinned', 'block', 'cal', 'rec', 'dl']))
    expect(notices.some((n) => n.includes('没钉住的'))).toBe(false)
    expect(dued).not.toContain('loose')
    expect(noted).not.toContain('没钉住的')
    stop()
  })

  it('没钉住但有 deadline:计划时间不响,截止时间照响', async () => {
    const stop = await freshTick()
    const soon = new Date(Date.now() + 1000).toISOString()
    tasks = [{ id: 'both', title: '两头都有的', state: 'TODO', scheduled: soon, deadline: soon }]
    await vi.advanceTimersByTimeAsync(46_000)
    expect(notices.filter((n) => n.includes('两头都有的'))).toHaveLength(1)
    expect(notices.some((n) => n.includes('截止时间到了'))).toBe(true)
    expect(notices.some((n) => n.includes('到点了'))).toBe(false)
    stop()
  })
})
