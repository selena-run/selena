import { describe, expect, it } from 'vitest'
import { FUNC_CALL_RULE, withFunctionCalls } from './monaco-func-tokens'

// 真分词要起 Monaco(jsdom 里起不来),这里钉三件纯数据的事;「真的画出了 --code-func」由
// e2e/labs 里手账皮的界面实拍量具(②) 在真窗口里采像素证明。
describe('withFunctionCalls', () => {
  const base = () => ({
    keywords: ['if'],
    tokenizer: { root: [{ include: 'common' }], common: [[/x/, 'identifier']] }
  })

  it('把函数名规则插在 common 最前面(在 identifier 那条之前才抢得到)', () => {
    const out = withFunctionCalls(base())
    expect(out.tokenizer.common[0]).toBe(FUNC_CALL_RULE)
    expect(out.tokenizer.common).toHaveLength(2)
  })

  it('不改原对象 —— javascript.js 和 typescript.js 共用同一个 tokenizer', () => {
    const src = base()
    withFunctionCalls(src)
    expect(src.tokenizer.common).toHaveLength(1)
  })

  it('前瞻只认紧跟 ( 的小写开头标识符', () => {
    const re = new RegExp('^(?:' + (FUNC_CALL_RULE as [RegExp])[0].source + ')')
    expect(re.exec('solve(x)')?.[0]).toBe('solve')
    expect(re.exec('log (1)')?.[0]).toBe('log')
    expect(re.exec('#priv()')?.[0]).toBe('#priv')
    expect(re.exec('value + 1')).toBeNull()
    expect(re.exec('Foo()')).toBeNull() // 大写开头留给 type.identifier
  })

  it('语法里没有 common 状态就原样放行', () => {
    const src = { tokenizer: { root: [] } }
    expect(withFunctionCalls(src)).toBe(src)
  })
})
