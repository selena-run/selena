// @vitest-environment jsdom
//
// 项目换了引擎之后,开着的对话按它自己那段会话的引擎算 —— 会话还在不在每次都问主进程。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { HarnessRuntime } from '../../shared/api'
import type { LiveSession } from '../../shared/api/agent'
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 主进程那张会话表。 */
let sessions: LiveSession[] = []
/** 每次问都先挂着;`answer()` 按问的先后放行。 */
let waiting: Array<() => void> = []
const liveSessions = vi.fn(() => {
  const now = sessions
  return new Promise<LiveSession[]>((r) => waiting.push(() => r(now)))
})
;(window as unknown as { api: unknown }).api = { agent: { liveSessions } }

const { engineDrift, engineOfNextTurn, useLiveEngines } = await import('./live-engines')
type Live = ReturnType<typeof useLiveEngines>

const harnesses = [
  { id: 'local', runtime: 'claude-code' },
  { id: 'cur', runtime: 'cursor' }
] as const
const tab = (id: string, runtime?: HarnessRuntime, running = false) => ({ id, projectId: 'p', runtime, running })

let root: Root
let got: Live
function Probe(p: { tabs: ReturnType<typeof tab>[]; engine: string; active: string }): null {
  got = useLiveEngines(p.tabs, [{ id: 'p', harnessId: p.engine }], harnesses, 'p', p.active)
  return null
}
const show = (tabs: ReturnType<typeof tab>[], engine: string, active = 't1'): void =>
  act(() => root.render(<Probe tabs={tabs} engine={engine} active={active} />))
const answer = (i = 0): Promise<void> => act(async () => waiting.splice(i, 1)[0]())
const live = (): Array<[string, HarnessRuntime]> => [...got.live]

beforeEach(() => {
  sessions = [{ runId: 't1', runtime: 'claude-code' }]
  waiting = []
  liveSessions.mockClear()
  root = createRoot(document.createElement('div'))
})
afterEach(() => act(() => root.unmount()))

describe('engineDrift', () => {
  it('没盖引擎章的老对话算 Claude Code;没归项目的按当前项目算', () => {
    const projects = [{ id: 'p', harnessId: 'cur' }]
    expect(engineDrift([tab('a'), tab('b', 'cursor')], projects, harnesses, 'p')).toBe('a::false')
    expect(engineDrift([{ ...tab('a'), projectId: '' }], projects, harnesses, 'p')).toBe('a::false')
    expect(engineDrift([{ ...tab('a'), projectId: '' }], projects, harnesses, 'q')).toBe('')
  })
})

describe('useLiveEngines', () => {
  it('没换过引擎就不问', () => {
    show([tab('t1', 'claude-code')], 'local')
    show([tab('t1', 'claude-code', true)], 'local')
    expect(liveSessions).not.toHaveBeenCalled()
  })

  it('★ 换引擎那一下问一次,答的是会话自己的引擎', async () => {
    show([tab('t1', 'claude-code')], 'local')
    show([tab('t1', 'claude-code')], 'cur')
    await answer()
    expect(live()).toEqual([['t1', 'claude-code']])
    show([tab('t1', 'claude-code')], 'cur')
    expect(liveSessions, '什么都没变就别再问').toHaveBeenCalledTimes(1)
  })

  it('★ 会话没了,切回来 / 一轮收场 / 重新登录之后都看得出来', async () => {
    const moves: Array<() => void> = [
      () => show([tab('t1', 'claude-code')], 'cur', 't2'),
      () => show([tab('t1', 'claude-code', true)], 'cur', 't2'),
      () => act(() => got.refresh())
    ]
    show([tab('t1', 'claude-code')], 'cur')
    await answer()
    for (const move of moves) {
      sessions = []
      move()
      await answer()
      expect(live()).toEqual([])
      sessions = [{ runId: 't1', runtime: 'claude-code' }]
      act(() => got.refresh())
      await answer()
      expect(live()).toHaveLength(1)
    }
  })

  it('★ 在新引擎上重建之后:旧答案清掉,路上那份也不算', async () => {
    show([tab('t1', 'claude-code')], 'cur')
    await answer()
    act(() => got.refresh())
    show([tab('t1', 'cursor')], 'cur')
    expect(live()).toEqual([])
    await answer()
    expect(live()).toEqual([])
  })
})

describe('engineOfNextTurn —— 项目从 Claude 换到 Grok Build 之后,老对话的下一句归谁', () => {
  const old = { ...tab('t1', 'claude-code'), sessionId: 's' }
  const next = (t: Parameters<typeof engineOfNextTurn>[0] = old) => engineOfNextTurn(t, 'cursor', got.live)

  it('★ 没问到 → 会话还开着 → 会话没了', async () => {
    show([old], 'cur')
    expect(next()).toEqual({ state: 'asking', runtime: 'claude-code', was: 'claude-code' })
    await answer()
    expect(next()).toEqual({ state: 'still', runtime: 'claude-code', was: 'claude-code' })
    sessions = []
    act(() => got.refresh())
    await answer()
    expect(next()).toEqual({ state: 'handover', runtime: 'cursor', was: 'claude-code' })
  })

  it('没聊过的、本来就是新引擎聊的:没有换不换这回事', () => {
    show([old], 'cur')
    for (const t of [{ ...old, sessionId: null }, { ...old, runtime: 'cursor' as const }]) expect(next(t).state).toBe('same')
  })

  it('问失败了也得有个说法(不然模型单子一直不去问);问到过的留着', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fail = (): void => void liveSessions.mockImplementationOnce(() => Promise.reject(new Error('x')))
    fail()
    await act(async () => show([old], 'cur'))
    expect(next().state).toBe('handover')
    act(() => got.refresh())
    await answer()
    fail()
    await act(async () => got.refresh())
    expect(next().state).toBe('still')
    warn.mockRestore()
  })
})
