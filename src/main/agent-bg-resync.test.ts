// 后台电平补拍看门狗。两条 driver(mac 本机 agent.ts / VM 里的 headless-query-driver)共用这一份
// 判据,所以这里每一条断言都同时守着两条路 —— 这正是把它抽出来的理由(同 agent-stall.test.ts)。
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  bgResyncMs,
  createBgResyncWatchdog,
  INITIAL_BG_RESYNC_STATE,
  nextBgResyncState,
  shouldArmBgResync
} from './agent-bg-resync'
import type { AgentEvent } from '../shared/agent'

const RUN = 'r1'
const ev = (e: Partial<AgentEvent> & { kind: AgentEvent['kind'] }): AgentEvent => ({ runId: RUN, ...e }) as AgentEvent
/** n 件普通后台活(可带若干件 ambient 杂务)的一份电平快照。 */
const snapshot = (n: number, ambient = 0): AgentEvent =>
  ev({
    kind: 'bg-tasks',
    tasks: [
      ...Array.from({ length: n }, (_, i) => ({ taskId: `t${i}`, taskType: 'Task', description: '干活' })),
      ...Array.from({ length: ambient }, (_, i) => ({ taskId: `a${i}`, taskType: 'Task', description: '杂务', ambient: true }))
    ]
  })

const KEY = 'SELENA_E2E_FAST_CLOCK'
const restore = process.env[KEY]
afterEach(() => {
  if (restore === undefined) delete process.env[KEY]
  else process.env[KEY] = restore
  vi.useRealTimers()
})

describe('bgResyncMs — 节拍', () => {
  // ⚠️ 同 stallMs 那条:`tickMs(real, fast)` 写反的话,用户装的那一版会在第 3 秒就打一发
  //    reinitialize(而那一下是有代价的,见文件头),e2e 恰好跑在 fast 档、永远看不见。
  it('默认档 = 60 秒(给人用的那个值)', () => {
    delete process.env[KEY]
    expect(bgResyncMs()).toBe(60_000)
  })
  it('e2e 加速档 = 3 秒', () => {
    process.env[KEY] = '1'
    expect(bgResyncMs()).toBe(3_000)
  })
})

describe('nextBgResyncState / shouldArmBgResync — 判据', () => {
  const after = (...events: AgentEvent[]): ReturnType<typeof nextBgResyncState> =>
    events.reduce(nextBgResyncState, INITIAL_BG_RESYNC_STATE)

  it('什么都没发生 ⇒ 不挂弦', () => {
    expect(shouldArmBgResync(INITIAL_BG_RESYNC_STATE)).toBe(false)
  })

  it('有后台活 + 主循环闲着 ⇒ 挂弦', () => {
    expect(shouldArmBgResync(after(snapshot(2), ev({ kind: 'busy', busy: false })))).toBe(true)
  })

  it('⚠️ 前台在跑时不挂弦 —— 那一刻陈旧的计数根本看不见,而代价最贵(纪律①)', () => {
    // 标签画的是 `t.running ? 快弧 : 慢转`(chat-views.tsx),前台在跑时慢转那档压根不显示;
    // 而后台子代理此刻正在调工具、可能卡在 PreToolUse 上 —— 没有收益,风险最高。
    expect(shouldArmBgResync(after(snapshot(2), ev({ kind: 'busy', busy: true })))).toBe(false)
  })

  it('后台活干完了(空快照到了)⇒ 不挂弦 —— 本来就没病', () => {
    expect(shouldArmBgResync(after(snapshot(2), ev({ kind: 'busy', busy: false }), snapshot(0)))).toBe(false)
  })

  it('⚠️ ambient 的杂务不算(SDK 要求把它排除在活动指示器之外)', () => {
    // 算进去的话,秘书的后台巡检会让每条会话都"有后台活",于是每一轮静默都白打一发。
    expect(shouldArmBgResync(after(snapshot(0, 3), ev({ kind: 'busy', busy: false })))).toBe(false)
  })

  it('session 事件 ⇒ 计数归零(电平按 CLI 进程算,纪律③)', () => {
    const s = after(snapshot(2), ev({ kind: 'busy', busy: false }), ev({ kind: 'session', sessionId: 's2' }))
    expect(s.bg).toBe(0)
    expect(shouldArmBgResync(s)).toBe(false)
  })

  it('补拍过一次就不再挂弦,直到下一轮 busy:true 把额度续上(纪律②)', () => {
    const used = { ...after(snapshot(2), ev({ kind: 'busy', busy: false })), resynced: true }
    expect(shouldArmBgResync(used)).toBe(false)
    const nextTurn = nextBgResyncState(used, ev({ kind: 'busy', busy: true }))
    expect(shouldArmBgResync(nextBgResyncState(nextTurn, ev({ kind: 'busy', busy: false })))).toBe(true)
  })

  it('⚠️ 同一进程新一轮的 session(procStart:false)⇒ 计数和额度都不动', () => {
    // init 每一轮都来;清掉的话,电平真卡住的那段会话只要用户再说一句,看门狗就再也不挂弦。
    const used = { ...after(snapshot(2), ev({ kind: 'busy', busy: false })), resynced: true }
    const s = nextBgResyncState(used, ev({ kind: 'session', sessionId: 's1', procStart: false }))
    expect(s).toEqual(used)
  })

  it('session 事件也把补拍额度还回来 —— 新进程值得一次新机会', () => {
    const used = { ...after(snapshot(2), ev({ kind: 'busy', busy: false })), resynced: true }
    const s = nextBgResyncState(used, ev({ kind: 'session', sessionId: 's2' }))
    expect(s.resynced).toBe(false)
  })
})

describe('createBgResyncWatchdog — 真跑一遍', () => {
  /** 用户 2026-10-09 报的那条:一轮收工了,电平停在 2,之后一个字都没有。 */
  const stuck = (w: ReturnType<typeof createBgResyncWatchdog>): void => {
    w.note(snapshot(2))
    w.note(ev({ kind: 'busy', busy: false }))
  }

  it('静默到点才补拍', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    vi.advanceTimersByTime(59_999)
    expect(fired, '还没到点就打 = 给正常跑着的后台活白掷一次骰子').toBe(0)
    vi.advanceTimersByTime(1)
    expect(fired).toBe(1)
  })

  it('⚠️ 后台活还在发事件就一直续期 —— 真在跑的永远走不到这儿', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    // 子代理每隔一会儿报一次进度(subtask / tool-heartbeat),每一条都把弦重新上满。
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(50_000)
      w.note(ev({ kind: 'subtask', taskId: 't0', phase: 'updated' }))
    }
    expect(fired, '活得好好的后台活被打了一发').toBe(0)
    // 它一停,静默期才真正开始计。
    vi.advanceTimersByTime(60_000)
    expect(fired).toBe(1)
  })

  it('★★ 一轮静默期只打一发 —— 补拍回来的快照不会把弦重新上满', () => {
    // 不设这道闸,一个安静跑十分钟的后台 bash 会让我们每 60 秒打一发:补拍 → 回来一条非空
    // `bg-tasks` → 重新挂弦 → 再补拍…… 长明灯。
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => {
      fired++
      w.note(snapshot(2)) // CLI 回的快照:这两件活是真的还在跑
    }, 60_000)
    stuck(w)
    vi.advanceTimersByTime(600_000)
    expect(fired).toBe(1)
  })

  it('下一轮开跑会把补拍额度续上', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    vi.advanceTimersByTime(60_000)
    expect(fired).toBe(1)
    // 用户又说了一句话,这一轮完了之后仍然挂着两件活 —— 该再给一次机会。
    w.note(ev({ kind: 'busy', busy: true }))
    w.note(ev({ kind: 'busy', busy: false }))
    vi.advanceTimersByTime(60_000)
    expect(fired).toBe(2)
  })

  it('空快照到了(电平自己好了)⇒ 不再补拍', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    vi.advanceTimersByTime(30_000)
    w.note(snapshot(0)) // 正常收尾:全干完了
    vi.advanceTimersByTime(600_000)
    expect(fired).toBe(0)
  })

  it('用户又发了一句(busy:true)⇒ 当场摘弦,不在回合中间打', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    vi.advanceTimersByTime(30_000)
    w.note(ev({ kind: 'busy', busy: true }))
    vi.advanceTimersByTime(600_000)
    expect(fired, '回合跑着的时候打了 —— 那一刻后台子代理可能正卡在 PreToolUse 上').toBe(0)
  })

  it('clear 之后到点不打(会话拆了)', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    stuck(w)
    w.clear()
    vi.advanceTimersByTime(600_000)
    expect(fired).toBe(0)
  })

  it('从没有过后台活的会话,静默再久也不打', () => {
    vi.useFakeTimers()
    let fired = 0
    const w = createBgResyncWatchdog(() => fired++, 60_000)
    w.note(ev({ kind: 'busy', busy: true }))
    w.note(ev({ kind: 'assistant-text', text: '好了' }))
    w.note(ev({ kind: 'busy', busy: false }))
    vi.advanceTimersByTime(600_000)
    expect(fired).toBe(0)
  })
})
