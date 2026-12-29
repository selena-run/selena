import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../../shared/agent'
import type { ApprovalBroker } from '../../approval-broker'
import { createCodexHeartbeat, HEARTBEAT_MS } from './codex-heartbeat'
import { activate, cmdItem, note, rig, started, until } from './codex-session.testutil'

const tool = (id: string, status: 'start' | 'done', name = 'Bash'): AgentEvent => ({ kind: 'tool', runId: 'r', toolUseId: id, tool: name, status, label: name })
const secs = (events: AgentEvent[], id: string): number[] => events.flatMap((e) => (e.kind === 'tool-heartbeat' && e.toolUseId === id ? [e.elapsedSeconds] : []))

describe('codex-heartbeat', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const make = () => {
    const out: AgentEvent[] = []
    return { out, hb: createCodexHeartbeat({ runId: 'r', now: Date.now, emit: (e) => out.push(e) }) }
  }

  it('默认 5 秒一次;短命令一条都没有;结束就停', () => {
    expect(HEARTBEAT_MS).toBe(5_000)
    const { out, hb } = make()
    hb.note(tool('a', 'start'))
    hb.note(tool('b', 'start'))
    vi.advanceTimersByTime(4_900)
    hb.note(tool('b', 'done'))
    vi.advanceTimersByTime(10_200)
    expect(secs(out, 'a')).toEqual([5, 10, 15])
    expect(secs(out, 'b')).toEqual([])
    hb.note(tool('a', 'done'))
    vi.advanceTimersByTime(30_000)
    expect(secs(out, 'a')).toEqual([5, 10, 15])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('等人批的时间不算;同一条等两张卡,都批完才接着数;放开多调一次无害', () => {
    const { out, hb } = make()
    hb.note(tool('a', 'start'))
    hb.note(tool('other', 'start'))
    const one = hb.hold({ itemId: 'a' })
    const two = hb.hold({ itemId: 'a' })
    vi.advanceTimersByTime(60_000)
    one()
    one()
    vi.advanceTimersByTime(10_000)
    expect(secs(out, 'a')).toEqual([])
    expect(secs(out, 'other').length).toBe(14)
    two()
    vi.advanceTimersByTime(10_000)
    expect(secs(out, 'a')).toEqual([5, 10])
  })

  it('一条改动拆成的几张卡一起停;MCP 按工具名停;等的时候已经结束的不复活', () => {
    const { out, hb } = make()
    hb.note(tool('f#0', 'start', 'Edit'))
    hb.note(tool('f#1', 'start', 'Edit'))
    hb.note(tool('m', 'start', 'mcp__s__t'))
    const offs = [hb.hold({ itemId: 'f' }), hb.hold({ tool: 'mcp__s__t' })]
    vi.advanceTimersByTime(20_000)
    expect(out).toEqual([])
    hb.note(tool('f#0', 'done', 'Edit'))
    for (const off of offs) off()
    vi.advanceTimersByTime(5_000)
    expect([secs(out, 'f#0'), secs(out, 'f#1'), secs(out, 'm')]).toEqual([[], [5], [5]])
  })

  it('一轮收了(busy:false)、会话关了:都停,不留定时器', () => {
    const { out, hb } = make()
    hb.note(tool('a', 'start'))
    hb.note({ kind: 'busy', runId: 'r', busy: false })
    expect(vi.getTimerCount()).toBe(0)
    hb.note(tool('b', 'start'))
    const off = hb.hold({ itemId: 'b' })
    hb.close()
    off()
    vi.advanceTimersByTime(20_000)
    expect(out).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('codex-session 接上心跳', () => {
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const beats = (r: { events: AgentEvent[] }): number => r.events.filter((e) => e.kind === 'tool-heartbeat').length
  const start = (r: ReturnType<typeof rig>): void => void r.c().send(note('item/started', { item: cmdItem('c1', 'sleep 9') }))

  it('命令跑着时有,完成就停', async () => {
    const r = rig({ deps: { heartbeatMs: 15 } })
    await started(r)
    await activate(r)
    start(r)
    await until(() => beats(r) >= 2, 100_000)
    expect(r.events.find((e) => e.kind === 'tool-heartbeat')).toMatchObject({ runId: 'r', toolUseId: 'c1' })
    r.c().send(note('item/completed', { item: { ...cmdItem('c1', 'sleep 9'), status: 'completed', exitCode: 0 } }))
    await until(() => r.events.some((e) => e.kind === 'tool' && e.status === 'done'))
    const n = beats(r)
    await wait(80)
    expect(beats(r)).toBe(n)
  })

  it('卡还没批时不数,批了才开始', async () => {
    let release = (): void => undefined
    const held = new Promise<void>((done) => (release = done))
    const broker = { decide: async (c: { input: Record<string, unknown> }) => (await held, { behavior: 'allow', updatedInput: c.input, via: 'card', forceAsk: false }), allowAllReversible: false } as unknown as ApprovalBroker
    const r = rig({ deps: { heartbeatMs: 40, broker } })
    await started(r)
    await activate(r)
    start(r)
    const reply = r.serverRequest(5, 'item/commandExecution/requestApproval', { threadId: 'T1', turnId: 'U1', itemId: 'c1', cwd: '/w', command: 'sleep 9' })
    await wait(200)
    expect(beats(r)).toBe(0)
    release()
    await reply
    await until(() => beats(r) >= 1, 100_000)
  })

  it('会话关了就停', async () => {
    const r = rig({ deps: { heartbeatMs: 15 } })
    await started(r)
    await activate(r)
    start(r)
    await until(() => beats(r) >= 1, 100_000)
    r.session.end()
    const n = beats(r)
    await wait(80)
    expect(beats(r)).toBe(n)
  })
})
