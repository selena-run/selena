// 「在不在跑」的**电平**。
//
// 这块存在的全部理由是:`busy` 一轮只发两条(开跑 true、结束 false),中间几分钟没有任何
// 提醒 —— 所以谁想事后知道"现在在不在跑",都必须有人一直记着。原来的读法是从事件环里
// 往回扫,而扫的窗口会被水位线截断(见 run-busy.ts 顶上的说明)。
//
// 变异验证(逐条实测过):
//   · `busy.set(runId, true)` 改成无条件 set(不看 `p['busy'] === true`)→「一轮跑完 ⇒ 回到没在跑」变红
//   · 去掉 `typeof runId !== 'string'` 那道 → 「载荷缺 runId ⇒ 不记」变红
//   · `channel !== 'agent:event'` 那道去掉 → 「别的通道里带 kind:busy ⇒ 不认」变红

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isRunBusy, busyRunIds, busySnapshot, noteBroadcastForBusy, clearRunBusy, __resetRunBusyForTest } from './run-busy'

const send = (payload: Record<string, unknown>, channel = 'agent:event'): void => noteBroadcastForBusy(channel, payload)

beforeEach(() => {
  __resetRunBusyForTest()
})

describe('在不在跑', () => {
  it('没听说过这段 ⇒ 没在跑(而不是"不知道")', () => {
    expect(isRunBusy('t1')).toBe(false)
  })

  it('开跑那条 busy 之后,一直算在跑 —— 中间隔多少条别的事件都不影响', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    for (let i = 0; i < 500; i++) send({ kind: 'tool', runId: 't1', name: 'Bash' })
    // ★ 这条就是那个 bug 的形状:原来的实现在这里会因为"往回扫的窗口里没有 busy"而报 false。
    expect(isRunBusy('t1')).toBe(true)
  })

  it('一轮跑完 ⇒ 回到没在跑', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't1', busy: false })
    expect(isRunBusy('t1')).toBe(false)
  })

  // ★ 整理记忆的收尾清的那条 busy 是**一轮中间**的(自动压缩就发生在那儿),跟着删电平的话,
  //   手机在压缩那几秒里点进这段对话读到的是"闲着的" —— 而她正忙着。下面那条自愈迟早会把
  //   电平抬回来,但那要等她重新开口,中间这段空窗正是人会去点开看的时候。
  it('整理记忆的收尾不清电平 —— 那不是一轮的终点', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't1', busy: false, reason: 'compact' })
    expect(isRunBusy('t1')).toBe(true)
    // 这一轮真结束时(没有 reason)照常清。
    send({ kind: 'busy', runId: 't1', busy: false })
    expect(isRunBusy('t1')).toBe(false)
  })

  it('各段各算 —— 秘书那段停了不该把主对话说成停了', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 'butler', busy: true })
    send({ kind: 'busy', runId: 'butler', busy: false })
    expect(isRunBusy('t1')).toBe(true)
    expect(isRunBusy('butler')).toBe(false)
  })

  // ★ 载荷来自事件流(而将来会有新的 kind、新的通道)。认不出来的一律无视,不能把
  //   "看不懂的东西"记成"在跑" —— 那会让那行呼吸着永远不停。
  it('不是 agent:event 的通道 ⇒ 不认,哪怕长得一样', () => {
    send({ kind: 'busy', runId: 't1', busy: true }, 'tasks:event')
    expect(isRunBusy('t1')).toBe(false)
  })

  it('别的 kind / 缺 runId / 空 runId / null 载荷 ⇒ 不记也不炸', () => {
    send({ kind: 'notice', runId: 't1', busy: true })
    send({ kind: 'busy', busy: true })
    send({ kind: 'busy', runId: '', busy: true })
    noteBroadcastForBusy('agent:event', null)
    noteBroadcastForBusy('agent:event', 'not an object')
    expect(isRunBusy('t1')).toBe(false)
  })

  it('busy 不是布尔真 ⇒ 当没在跑(网线那头给什么都可能)', () => {
    send({ kind: 'busy', runId: 't1', busy: 'true' })
    expect(isRunBusy('t1')).toBe(false)
  })
})

// 给**中途入场**的客户端灌初值用的那份清单(手机每次锁屏回来都算一次入场)。
// `isRunBusy` 是"问某一段",这是"列出全部" —— 后者会被前者的测试全绿地掩护掉:
// 只要 Map 记对了,`isRunBusy` 就对,而 `busyRunIds` 可以照样把 false 的那些一起吐出来。
describe('此刻在跑的那些', () => {
  it('没人在跑 ⇒ 空数组(而不是 undefined —— 手机那头会当成"回包认不出")', () => {
    expect(busyRunIds()).toEqual([])
  })

  it('几段同时跑 ⇒ 都在里面', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 'butler', busy: true })
    expect([...busyRunIds()].sort()).toEqual(['butler', 't1'])
  })

  // ★ 停掉的那段必须**从清单里消失**。它只在这儿看得见:`isRunBusy('t1')` 早就回 false 了
  //   (Map 里 delete 过),而"把 false 的也列出来"这种写法要靠这条才抓得到。
  it('停掉的那段不在清单里了', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't2', busy: true })
    send({ kind: 'busy', runId: 't1', busy: false })
    expect(busyRunIds()).toEqual(['t2'])
  })

  it('认不出的载荷不会混进清单', () => {
    send({ kind: 'busy', runId: '', busy: true })
    send({ kind: 'delta', runId: 't9', busy: true })
    send({ kind: 'busy', runId: 't8', busy: true }, 'tasks:event')
    expect(busyRunIds()).toEqual([])
  })
})

// ★ 控制面确认一段会话彻底没了(窗口关了/项目移除/重新登录拆会话/远程连接判它已死)时调的
// 那一下。和"收到 busy:false"的区别:这条路径不靠任何广播,是唯一能清掉"没人再会发
// busy:false 的孤儿记录"的地方——没有它,一个在断线/崩溃那一刻恰好卡在 true 的 runId
// 会一直停在"进行中",直到进程重启。
describe('clearRunBusy —— 会话被判定彻底没了时的收尾', () => {
  it('清掉之后这段就不算在跑了', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    expect(isRunBusy('t1')).toBe(true)
    clearRunBusy('t1')
    expect(isRunBusy('t1')).toBe(false)
    expect(busyRunIds()).toEqual([])
  })

  it('只清它自己那一段,不动别人', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't2', busy: true })
    clearRunBusy('t1')
    expect(busyRunIds()).toEqual(['t2'])
  })

  it('没在跑的 runId 清一下也不炸', () => {
    expect(() => clearRunBusy('从没出现过')).not.toThrow()
  })
})

// ★ 渲染层重载之后靠它把 `Tab.running` 灌回去(agent:live-levels)。`since` 是标签上那个计时器的
// 起点 —— 拿重载那一刻当起点,跑了十分钟的一轮会显示成刚开始。
describe('busySnapshot —— 给重载后的渲染层灌初值', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('★ since = 这一轮第一次变成在跑的时刻;中途的自愈 / 重复 busy:true 不重置它', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    send({ kind: 'busy', runId: 't1', busy: true })
    vi.setSystemTime(1_600_000)
    send({ kind: 'assistant-delta', runId: 't1', text: '嗯' })
    send({ kind: 'busy', runId: 't1', busy: true })
    expect(busySnapshot()).toEqual([{ runId: 't1', since: 1_000_000 }])
  })

  it('自愈点亮的那一下也盖章(中途被误清过,从自愈那刻算起)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(2_000_000)
    send({ kind: 'tool', runId: 't1', status: 'start', name: 'Bash' })
    expect(busySnapshot()).toEqual([{ runId: 't1', since: 2_000_000 }])
  })

  it('一轮跑完再开一轮 ⇒ since 换成新一轮的', () => {
    vi.useFakeTimers()
    vi.setSystemTime(3_000_000)
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't1', busy: false })
    vi.setSystemTime(3_500_000)
    send({ kind: 'busy', runId: 't1', busy: true })
    expect(busySnapshot()).toEqual([{ runId: 't1', since: 3_500_000 }])
  })

  it('没在跑的不在里面', () => {
    send({ kind: 'busy', runId: 't1', busy: true })
    send({ kind: 'busy', runId: 't2', busy: true })
    send({ kind: 'busy', runId: 't2', busy: false })
    clearRunBusy('t1')
    expect(busySnapshot()).toEqual([])
  })
})
