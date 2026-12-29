import { describe, it, expect } from 'vitest'
import { DEFAULT_SUBSCRIPTION_ACCOUNT_ID, coerceCompactWindow, defaultModelConfig, DEFAULT_COMPACT_WINDOW } from './model-config'

// mergeModelConfig(带 permissions 并集语义的那个合并函数)搬去了 `shared/harness.ts` 的
// `mergeNodeLayer`(设计文档 §1 之后,`ModelConfig` 只剩全局层三样,
// 「用哪个服务/各槽位模型名」搬进了 `Account`)——那组回归测试见 `shared/harness.test.ts`。
describe('defaultModelConfig', () => {
  it('默认全局默认账号是订阅、压缩窗口是刻意的例外(150K),名单为空', () => {
    const cfg = defaultModelConfig()
    expect(cfg.accountId).toBe(DEFAULT_SUBSCRIPTION_ACCOUNT_ID)
    expect(cfg.compactWindow).toBe(DEFAULT_COMPACT_WINDOW)
    expect(cfg.permissions).toEqual({ allow: [], deny: [] })
  })
  it('不共享可变对象:调用方改了 permissions 不该污染下一份默认值', () => {
    const a = defaultModelConfig()
    a.permissions.allow.push('Bash')
    expect(defaultModelConfig().permissions.allow).toEqual([])
  })
})

describe('coerceCompactWindow', () => {
  it('缺字段/坏值 → 默认 150K,不是 0', () => {
    for (const junk of [undefined, null, '150000', NaN, Infinity]) expect(coerceCompactWindow(junk)).toBe(DEFAULT_COMPACT_WINDOW)
  })
  it('<=0 → 0(显式关闭,必须被尊重)', () => {
    expect(coerceCompactWindow(0)).toBe(0)
    expect(coerceCompactWindow(-1)).toBe(0)
  })
})
