import { describe, expect, it } from 'vitest'
import { codexContextBreakdown, codexSidePrompt, isStaleSampleAnchor } from './codex-extras'

const u = (input: number, win: number | null) => ({
  total: { totalTokens: 1, inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
  last: { totalTokens: input, inputTokens: input, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
  modelContextWindow: win
})

describe('codexContextBreakdown', () => {
  it('已用 = last.inputTokens;剩余 = 窗口 − 已用;超窗时剩余落 0', () => {
    expect(codexContextBreakdown(u(100, 1000), 'm')!.rows.map((r) => r.tokens)).toEqual([100, 900])
    expect(codexContextBreakdown(u(1200, 1000), 'm')!.rows.map((r) => r.tokens)).toEqual([1200, 0])
  })
  it('没有 usage / 窗口是 null 或 0 ⇒ null', () => {
    expect(codexContextBreakdown(null, 'm')).toBeNull()
    expect(codexContextBreakdown(u(1, null), 'm')).toBeNull()
    expect(codexContextBreakdown(u(1, 0), 'm')).toBeNull()
  })
})

describe('codexSidePrompt', () => {
  it('没有 history:说明 + 问题', () => {
    const p = codexSidePrompt('Q', [])
    expect(p.endsWith('\n\nQ')).toBe(true)
    expect(p).toContain('不要调用任何工具')
  })
  it('有 history:按顺序列出之前的问答,最后是这一问', () => {
    const p = codexSidePrompt('Q3', [
      { question: 'Q1', response: 'A1' },
      { question: 'Q2', response: 'A2' }
    ])
    expect(p.indexOf('Q1')).toBeLessThan(p.indexOf('A1'))
    expect(p.indexOf('A1')).toBeLessThan(p.indexOf('Q2'))
    expect(p.endsWith('现在的问题:Q3')).toBe(true)
  })
})

describe('isStaleSampleAnchor', () => {
  it('实测的三句锚点错认得;别的错误不认', () => {
    expect(isStaleSampleAnchor('sample source turn must be the latest finished turn')).toBe(true)
    expect(isStaleSampleAnchor('sample source must be idle')).toBe(true)
    expect(isStaleSampleAnchor('sample source turn must be the latest turn')).toBe(true)
    expect(isStaleSampleAnchor('sample canceled')).toBe(false)
    expect(isStaleSampleAnchor('requires a nonblank expectedTurnId and prompt')).toBe(false)
  })
})
