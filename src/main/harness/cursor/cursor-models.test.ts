import { describe, expect, it } from 'vitest'
import { CURSOR_FALLBACK_MODEL, cursorModelChoices, cursorModelRef, defaultCursorModel, effortParams, lightCursorModel } from './cursor-models'

const m = (id: string, values?: string[]) => ({ id, ...(values ? { parameters: [{ id: 'reasoning', values: values.map((value) => ({ value })) }] } : {}) })

describe('Grok Build 模型', () => {
  it('默认:auto > 最新的 composer(不带后缀)> 第一个 > 保底', () => {
    expect(defaultCursorModel([m('x'), m('auto')])).toBe('auto')
    expect(defaultCursorModel([m('gpt'), m('composer-2'), m('composer-10'), m('composer-10-fast')])).toBe('composer-10')
    expect(defaultCursorModel([m('gpt')])).toBe('gpt')
    expect(defaultCursorModel([])).toBe(CURSOR_FALLBACK_MODEL)
  })
  it('小活挑轻量的', () => {
    expect(lightCursorModel([m('composer-2'), m('gpt-mini'), m('composer-2-fast')])).toBe('composer-2-fast')
    expect(lightCursorModel([m('composer-2')])).toBe('composer-2')
  })
  it('强度:正好有就用,没有取不超过它的最高一档,从不落到「关」', () => {
    expect(effortParams(m('a', ['none', 'low', 'high']), 'medium', false)).toEqual([{ id: 'reasoning', value: 'low' }])
    expect(effortParams(m('a', ['none', 'high']), 'low', false)).toEqual([{ id: 'reasoning', value: 'high' }])
    expect(effortParams(m('a', ['low', 'high']), 'low', true)).toEqual([{ id: 'reasoning', value: 'high' }])
    expect(effortParams(m('a'), 'high', false)).toEqual([])
  })
  it('没有目录也给得出模型;单子第一行是默认', () => {
    expect(cursorModelRef(undefined, undefined, 'high', false)).toEqual({ id: CURSOR_FALLBACK_MODEL })
    expect(cursorModelChoices([{ id: 'auto', displayName: 'Auto' }])[0]).toMatchObject({ id: '', desc: expect.stringContaining('Auto') })
  })
})
