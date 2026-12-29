import { describe, it, expect } from 'vitest'
import {
  MAX_PERM_RULES,
  MAX_PERM_RULE_LEN,
  coercePermRules,
  coerceRuleList,
  emptyPermRules,
  samePermRules,
  unionPermRules
} from './perm-rules'

describe('coerceRuleList', () => {
  it('trims, dedupes and drops blanks', () => {
    expect(coerceRuleList([' Bash ', 'Bash', '', '   ', 'Write'])).toEqual(['Bash', 'Write'])
  })
  it('keeps the characters a tool name can actually contain', () => {
    expect(coerceRuleList(['mcp__cc:lark-mcp__*'])).toEqual(['mcp__cc:lark-mcp__*'])
  })
  it('DROPS prose rather than "repairing" it into a rule', () => {
    // 旧实现是删掉坏字符:这句「别让她用 Bash *」会被修成 `Bash*` —— 一条意思**相反**的
    // 放行规则(前缀通配还会连 BashOutput 一起吃掉)。整条丢掉才是对的。
    expect(coerceRuleList(['别让她用 Bash *'])).toEqual([])
    expect(coerceRuleList(['rm -rf / 这类命令仍然会被拦住', '# 注释', 'Bash;WebFetch'])).toEqual([])
  })
  it('keeps argument-scoped rules — Bash(curl*) is the whole point of them', () => {
    expect(coerceRuleList(['Bash(curl*)', 'Bash(npm install*)', 'Bash(git status)'])).toEqual([
      'Bash(curl*)',
      'Bash(npm install*)',
      'Bash(git status)'
    ])
  })
  it('keeps an env-prefixed command rule (what 永久允许 records for `FOO=1 cmd …`), still drops `=` outside parens', () => {
    expect(coerceRuleList(['Bash(SELENA_E2E_XVFB=1 xvfb-run*)', 'Bash(/usr/bin/ssh*)'])).toEqual([
      'Bash(SELENA_E2E_XVFB=1 xvfb-run*)',
      'Bash(/usr/bin/ssh*)'
    ])
    expect(coerceRuleList(['Bash=1', 'a=b(c)'])).toEqual([])
  })
  it('caps the rule count and each rule length', () => {
    const many = Array.from({ length: MAX_PERM_RULES + 10 }, (_, i) => `tool${i}`)
    expect(coerceRuleList(many)).toHaveLength(MAX_PERM_RULES)
    expect(coerceRuleList(['x'.repeat(MAX_PERM_RULE_LEN + 50)])[0]).toHaveLength(MAX_PERM_RULE_LEN)
  })
  it('never throws on garbage', () => {
    for (const junk of [undefined, null, 'Bash', 42, {}, [1, null, {}]])
      expect(coerceRuleList(junk as unknown)).toEqual([])
  })
})

describe('coercePermRules', () => {
  it('coerces both lists', () => {
    expect(coercePermRules({ allow: ['Read'], deny: [' Bash '] })).toEqual({ allow: ['Read'], deny: ['Bash'] })
  })
  it('degrades a broken/missing object to empty lists', () => {
    for (const junk of [undefined, null, 'nope', 7, { allow: 'Read', deny: null }])
      expect(coercePermRules(junk as unknown)).toEqual({ allow: [], deny: [] })
  })
})

// samePermRules 的唯一用途:判断「这次保存到底改了名单没有」——改了才把新名单推给正在跑的
// 远程会话。判**错成"一样"**是安全方向上的失效(用户新加的「永不允许」推不出去),所以两边
// 都钉:任何一条不同都要判不同。
describe('samePermRules', () => {
  it('逐条同 → true(含两边都空)', () => {
    expect(samePermRules({ allow: [], deny: [] }, { allow: [], deny: [] })).toBe(true)
    expect(samePermRules({ allow: ['Read'], deny: ['Bash'] }, { allow: ['Read'], deny: ['Bash'] })).toBe(true)
  })
  it('任一条 / 任一侧不同 → false', () => {
    expect(samePermRules({ allow: ['Read'], deny: [] }, { allow: ['Read', 'Write'], deny: [] })).toBe(false)
    expect(samePermRules({ allow: [], deny: ['WebFetch'] }, { allow: [], deny: [] })).toBe(false)
    expect(samePermRules({ allow: ['Read'], deny: [] }, { allow: ['read'], deny: [] })).toBe(false) // 大小写算不同
  })
  it('顺序变了也算变了(名单顺序是用户自己排的,推一次不亏)', () => {
    expect(samePermRules({ allow: ['A', 'B'], deny: [] }, { allow: ['B', 'A'], deny: [] })).toBe(false)
  })
})

// 设计文档 §6.5.2 / §9.1:这是那条"整副替换"真 bug 的回归测试。
// `deny` 存在的全部意义是"无论如何都不许",所以在任何层组合下都不能因为下层单独配过名单
// 就消失 —— 唯一允许的方向是下层往并集里**加**,不能**顶掉**。
describe('unionPermRules', () => {
  it('并集,不是替换:下层单独配 allow 时,上层的 deny 必须还在', () => {
    const base = { allow: [], deny: ['Bash(rm -rf *)'] }
    const override = { allow: ['Bash(git *)'], deny: [] }
    expect(unionPermRules(base, override)).toEqual({ allow: ['Bash(git *)'], deny: ['Bash(rm -rf *)'] })
  })
  it('两边都有的 deny 去重,不重复出现', () => {
    const base = { allow: ['Read'], deny: ['Bash'] }
    const override = { allow: ['Write'], deny: ['Bash'] }
    expect(unionPermRules(base, override)).toEqual({ allow: ['Read', 'Write'], deny: ['Bash'] })
  })
  it('两边都空 → 空', () => {
    expect(unionPermRules(emptyPermRules(), emptyPermRules())).toEqual({ allow: [], deny: [] })
  })
  it('顺序:base 在前、override 补在后面(用户排的顺序不重排,只追加新条目)', () => {
    expect(unionPermRules({ allow: ['B', 'A'], deny: [] }, { allow: ['C', 'A'], deny: [] })).toEqual({
      allow: ['B', 'A', 'C'],
      deny: []
    })
  })
})

describe('emptyPermRules', () => {
  it('hands out a fresh object each time (no shared mutable default)', () => {
    const a = emptyPermRules()
    a.allow.push('Bash')
    expect(emptyPermRules().allow).toEqual([])
  })
})
