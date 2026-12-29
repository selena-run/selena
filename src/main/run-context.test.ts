import { beforeEach, describe, expect, it } from 'vitest'
import { CH } from '../shared/api/channels'
import { noteBroadcastForContext as note, runContext, __resetRunContextForTest } from './run-context'

const ev = (p: Record<string, unknown>): void => note(CH.agent.event, { runId: 'r1', ...p })

// 语义和渲染层 chat-log.ts 的 usage / context-ceiling / session / compacted 四支一一对应 ——
// 两边不一样,手机和电脑就报两个数。
describe('run-context —— 手机打底用的「记忆」读数', () => {
  beforeEach(() => __resetRunContextForTest())

  it('什么都没读到过 ⇒ undefined(手机那一格不画,不报 0)', () => {
    expect(runContext('r1')).toBeUndefined()
    ev({ kind: 'usage', turnTokens: 5 }) // 不带 contextTokens 的那种
    expect(runContext('r1')).toBeUndefined()
  })

  it('分子分母各自记,按 runId 分开', () => {
    ev({ kind: 'context-ceiling', ceiling: 160000, autoCompact: true })
    expect(runContext('r1')).toEqual({ ceiling: 160000, autoCompact: true })
    ev({ kind: 'usage', contextTokens: 40000 })
    expect(runContext('r1')).toEqual({ tokens: 40000, ceiling: 160000, autoCompact: true })
    expect(runContext('r2')).toBeUndefined()
  })

  it('usage 不带 contextTokens(轮中第一条主线请求还没开始)⇒ 留着上一个', () => {
    ev({ kind: 'usage', contextTokens: 40000 })
    ev({ kind: 'usage', turnTokens: 9 })
    expect(runContext('r1')?.tokens).toBe(40000)
  })

  // ★ 和渲染层一样:每轮都来的 init(procStart:false)不清分母,只有换进程才清。
  it('session:procStart=false 不清;换进程(true / 缺席)清分母、留分子', () => {
    ev({ kind: 'context-ceiling', ceiling: 160000, autoCompact: false })
    ev({ kind: 'usage', contextTokens: 40000 })
    ev({ kind: 'session', sessionId: 's', procStart: false })
    expect(runContext('r1')?.ceiling).toBe(160000)
    ev({ kind: 'session', sessionId: 's', procStart: true })
    expect(runContext('r1')).toEqual({ tokens: 40000 })
    ev({ kind: 'context-ceiling', ceiling: 900000, autoCompact: false })
    ev({ kind: 'session', sessionId: 's' })
    expect(runContext('r1')).toEqual({ tokens: 40000 })
  })

  // ★ 整理之后最后那个读数是整理**之前**的大小 —— 留着就显示"还是快满了"。
  it('compacted ⇒ 清分子、留分母', () => {
    ev({ kind: 'context-ceiling', ceiling: 160000, autoCompact: true })
    ev({ kind: 'usage', contextTokens: 150000 })
    ev({ kind: 'compacted' })
    expect(runContext('r1')).toEqual({ ceiling: 160000, autoCompact: true })
  })

  it('别的频道 / 没有 runId 的一律不理', () => {
    note('other:channel', { runId: 'r1', kind: 'usage', contextTokens: 1 })
    note(CH.agent.event, { kind: 'usage', contextTokens: 1 })
    note(CH.agent.event, null)
    expect(runContext('r1')).toBeUndefined()
  })

  it('给出去的是拷贝 —— 调用方改它不影响表', () => {
    ev({ kind: 'usage', contextTokens: 1 })
    runContext('r1')!.tokens = 999
    expect(runContext('r1')?.tokens).toBe(1)
  })
})
