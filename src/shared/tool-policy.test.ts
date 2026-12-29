// `coerceToolPolicy` 是 driver 两侧(mac 本机 + headless VM 节点)共用的坏形状兜底,值得把
// 每种坏输入单独钉一遍:非对象整体、字段类型不对、数组里混进非字符串元素、空字符串被当空处理。
import { describe, it, expect } from 'vitest'
import { coerceToolPolicy } from './tool-policy'

describe('coerceToolPolicy', () => {
  it('null / undefined / 非对象 → 全部字段 undefined', () => {
    expect(coerceToolPolicy(null)).toEqual({ tools: undefined, disallowedTools: undefined, toolAliases: undefined })
    expect(coerceToolPolicy(undefined)).toEqual({ tools: undefined, disallowedTools: undefined, toolAliases: undefined })
    expect(coerceToolPolicy('a string')).toEqual({ tools: undefined, disallowedTools: undefined, toolAliases: undefined })
    expect(coerceToolPolicy(42)).toEqual({ tools: undefined, disallowedTools: undefined, toolAliases: undefined })
  })

  it('合法的三个字段原样(去空白)保留', () => {
    expect(coerceToolPolicy({ tools: ['Read', ' Grep '], disallowedTools: ['Bash'], toolAliases: { WebSearch: 'MySearch' } })).toEqual({
      tools: ['Read', 'Grep'],
      disallowedTools: ['Bash'],
      toolAliases: { WebSearch: 'MySearch' }
    })
  })

  it('tools 不是数组 → undefined', () => {
    expect(coerceToolPolicy({ tools: 'Read' }).tools).toBeUndefined()
  })

  it('tools 是空数组 → undefined(不是空数组——空数组对 SDK 语义不明确,统一按"没设置"处理)', () => {
    expect(coerceToolPolicy({ tools: [] }).tools).toBeUndefined()
  })

  it('tools 数组里混进非字符串 / 空白字符串元素 → 只留合法的', () => {
    expect(coerceToolPolicy({ tools: ['Read', 123, null, '  ', 'Grep'] }).tools).toEqual(['Read', 'Grep'])
  })

  it('tools 全部元素都非法 → undefined,不是空数组', () => {
    expect(coerceToolPolicy({ tools: [123, null, '   '] }).tools).toBeUndefined()
  })

  it('disallowedTools 同 tools 的规则', () => {
    expect(coerceToolPolicy({ disallowedTools: [1, 'Bash'] }).disallowedTools).toEqual(['Bash'])
  })

  it('toolAliases 不是对象 → undefined', () => {
    expect(coerceToolPolicy({ toolAliases: 'nope' }).toolAliases).toBeUndefined()
    expect(coerceToolPolicy({ toolAliases: ['a'] }).toolAliases).toBeUndefined()
  })

  it('toolAliases 里值不是字符串 / 键或值是空白 → 那一条被丢弃,其余保留', () => {
    expect(coerceToolPolicy({ toolAliases: { good: 'X', bad: 123, ' ': 'Y', empty: '  ' } }).toolAliases).toEqual({ good: 'X' })
  })

  it('toolAliases 全部键值都非法 → undefined,不是空对象', () => {
    expect(coerceToolPolicy({ toolAliases: { bad: 123 } }).toolAliases).toBeUndefined()
  })

  it('三个字段互相独立——只给一个,其余两个各自兜底成 undefined', () => {
    expect(coerceToolPolicy({ tools: ['Read'] })).toEqual({ tools: ['Read'], disallowedTools: undefined, toolAliases: undefined })
  })
})
