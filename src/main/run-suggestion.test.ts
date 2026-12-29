import { beforeEach, describe, expect, it } from 'vitest'
import { CH } from '../shared/api/channels'
import { noteBroadcastForSuggestion as note, runSuggestion, __resetRunSuggestionForTest } from './run-suggestion'
import { clearRunBusy } from './run-busy'

const ev = (p: Record<string, unknown>): void => note(CH.agent.event, { runId: 'r1', ...p })

describe('run-suggestion —— 手机打底用的「猜你下一句」电平', () => {
  beforeEach(() => __resetRunSuggestionForTest())

  it('收到 prompt-suggestion ⇒ 记下;后来的整条替换', () => {
    ev({ kind: 'prompt-suggestion', text: '跑一下测试' })
    expect(runSuggestion('r1')).toBe('跑一下测试')
    ev({ kind: 'prompt-suggestion', text: '提交吧' })
    expect(runSuggestion('r1')).toBe('提交吧')
    expect(runSuggestion('r2')).toBeUndefined()
  })

  // ★ 和渲染层 chat-log 的 clearsSuggestion 同一套判据:新一轮一有动静就作废。
  it.each([
    ['user', { kind: 'user', text: 'x' }],
    ['busy:true', { kind: 'busy', busy: true }],
    ['assistant-delta', { kind: 'assistant-delta', text: 'x' }],
    ['thinking-start', { kind: 'thinking-start' }],
    ['tool start', { kind: 'tool', status: 'start' }]
  ])('%s ⇒ 清', (_l, p) => {
    ev({ kind: 'prompt-suggestion', text: 's' })
    ev(p)
    expect(runSuggestion('r1')).toBeUndefined()
  })

  // 一轮结束之后照样会来的那些:清了的话,灰字一出现就被紧跟着的 busy:false / usage 抹掉。
  it.each([
    ['busy:false', { kind: 'busy', busy: false }],
    ['result', { kind: 'result', ok: true }],
    ['usage', { kind: 'usage' }],
    ['title', { kind: 'title', title: 't' }],
    ['tool done', { kind: 'tool', status: 'done' }]
  ])('%s ⇒ 不清', (_l, p) => {
    ev({ kind: 'prompt-suggestion', text: 's' })
    ev(p)
    expect(runSuggestion('r1')).toBe('s')
  })

  it('别的 runId 的动静不碰这一段', () => {
    ev({ kind: 'prompt-suggestion', text: 's' })
    note(CH.agent.event, { runId: 'r2', kind: 'user', text: 'x' })
    expect(runSuggestion('r1')).toBe('s')
  })

  it('非 agent:event 通道 / 空文本 / 没有 runId ⇒ 无视', () => {
    note('tasks:event', { runId: 'r1', kind: 'prompt-suggestion', text: 's' })
    ev({ kind: 'prompt-suggestion', text: '' })
    note(CH.agent.event, { kind: 'prompt-suggestion', text: 's' })
    expect(runSuggestion('r1')).toBeUndefined()
  })

  it('会话被判死(clearRunBusy)⇒ 一并摘掉', () => {
    ev({ kind: 'prompt-suggestion', text: 's' })
    clearRunBusy('r1')
    expect(runSuggestion('r1')).toBeUndefined()
  })
})
