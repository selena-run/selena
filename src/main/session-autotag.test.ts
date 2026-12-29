import { describe, expect, it } from 'vitest'
import { createSessionAutoTagger } from './session-autotag'
import type { AgentEvent } from '../shared/agent'

const ev = (e: Record<string, unknown>): AgentEvent => ({ runId: 'r', ...e }) as AgentEvent
const turnEnd = ev({ kind: 'busy', busy: false, turnEnd: true })
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

function rig(existing: Record<string, string[]> = {}) {
  const asked: string[] = []
  const set: Array<[string, string[]]> = []
  const t = createSessionAutoTagger({
    classify: async (text) => (asked.push(text), ['会议']),
    presetTags: () => [],
    existingTags: (sid) => existing[sid],
    setTags: (sid, tags) => set.push([sid, tags])
  })
  return { t, asked, set }
}

describe('session-autotag(评审 2-1,行为照搬 agent.ts 原来那段)', () => {
  it('第一轮收住就判一次,之后的轮次不再判;没拿到 sessionId 之前不判也不算用掉', async () => {
    const { t, asked, set } = rig()
    t.noteUser('帮我把今天的会议纪要整理一下')
    t.onEvent(turnEnd) // 还没有 session
    t.onEvent(ev({ kind: 'session', sessionId: 's1' }))
    t.onEvent(ev({ kind: 'assistant-text', text: '好的,先读一下纪要。' }))
    t.onEvent(turnEnd)
    t.onEvent(turnEnd)
    await flush()
    expect(asked).toHaveLength(1)
    expect(set).toEqual([['s1', ['会议']]])
  })

  it('busy:false 但不是一轮收尾(比如整理记忆)不判', async () => {
    const { t, asked } = rig()
    t.onEvent(ev({ kind: 'session', sessionId: 's1' }))
    t.noteUser('一段足够长足够长足够长的话,超过二十个字')
    t.onEvent(ev({ kind: 'busy', busy: false }))
    await flush()
    expect(asked).toEqual([])
  })

  it('已经有标签(续接的)跳过;文字不够 20 字跳过且用掉这一次', async () => {
    const a = rig({ s1: ['旧'] })
    a.t.onEvent(ev({ kind: 'session', sessionId: 's1' }))
    a.t.noteUser('一段足够长足够长足够长的话,超过二十个字')
    a.t.onEvent(turnEnd)
    const b = rig()
    b.t.onEvent(ev({ kind: 'session', sessionId: 's2' }))
    b.t.noteUser('短')
    b.t.onEvent(turnEnd)
    b.t.noteUser('第二轮说了很多很多很多很多很多很多很多的话')
    b.t.onEvent(turnEnd)
    await flush()
    expect(a.asked).toEqual([])
    expect(b.asked).toEqual([])
  })

  it('摘要只留最后 8000 字', async () => {
    const { t, asked } = rig()
    t.onEvent(ev({ kind: 'session', sessionId: 's1' }))
    t.noteUser('开头' + 'x'.repeat(9000))
    t.onEvent(ev({ kind: 'assistant-text', text: '结尾' }))
    t.onEvent(turnEnd)
    await flush()
    expect(asked[0]!.length).toBeLessThanOrEqual(8000)
    expect(asked[0]).not.toContain('开头')
    expect(asked[0]!.endsWith('助手: 结尾')).toBe(true)
  })
})
