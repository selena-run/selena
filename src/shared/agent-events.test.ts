import { describe, it, expect } from 'vitest'
import { stampAgentEvent } from './agent-events'

describe('stampAgentEvent(main 广播口给时间线事件盖的时刻)', () => {
  it('会建条目的那几类盖 ts,返回新对象、不改原对象', () => {
    const ev = { kind: 'user', runId: 'r', text: '问' }
    const out = stampAgentEvent(ev, 123)
    expect(out).toEqual({ ...ev, ts: 123 })
    expect(out).not.toBe(ev)
    expect('ts' in ev).toBe(false)
  })

  it('别的类原样放过(busy、usage…;auto-resume 自带意思不同的 at,更不能碰)', () => {
    for (const kind of ['busy', 'usage', 'auto-resume', 'session']) {
      const ev = { kind, runId: 'r' }
      expect(stampAgentEvent(ev, 1)).toBe(ev)
    }
  })

  it('已有 ts 不覆盖;非对象原样返回', () => {
    const ev = { kind: 'tool', runId: 'r', ts: 5 }
    expect(stampAgentEvent(ev, 9)).toBe(ev)
    expect(stampAgentEvent(null, 9)).toBe(null)
    expect(stampAgentEvent('x', 9)).toBe('x')
  })
})
