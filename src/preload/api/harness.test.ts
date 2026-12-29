// P4-7(2026-09-06):`harness:provision-log` 以前是 `(_e, payload) => cb(payload)` ——
// 类型标注哄的是 tsc,IPC 那头真给的是 `unknown`,形状漂了(main 那边改了字段名)渲染层拿到的
// 就是 `undefined.chunk` 那种运行时炸裂,而不是一次"认不出、丢掉"的静默降级。
import { describe, expect, it } from 'vitest'
import { coerceProvisionLogEvent } from './harness'

describe('coerceProvisionLogEvent', () => {
  it('harnessId/step/chunk 都齐、都是字符串才收', () => {
    expect(coerceProvisionLogEvent({ harnessId: 'h1', step: 'tooling', chunk: '$ brew install colima\n' })).toEqual({
      harnessId: 'h1',
      step: 'tooling',
      chunk: '$ brew install colima\n'
    })
  })

  it('缺字段或类型不对 ⇒ 拒', () => {
    expect(coerceProvisionLogEvent({ harnessId: 'h1', step: 'tooling' })).toBeNull()
    expect(coerceProvisionLogEvent({ harnessId: 'h1', chunk: 'x' })).toBeNull()
    expect(coerceProvisionLogEvent({ step: 'tooling', chunk: 'x' })).toBeNull()
    expect(coerceProvisionLogEvent({ harnessId: 1, step: 'tooling', chunk: 'x' })).toBeNull()
  })

  it('压根不是对象 ⇒ 拒,而不是抛', () => {
    for (const junk of [null, undefined, 'h1', 42, []]) expect(coerceProvisionLogEvent(junk)).toBeNull()
  })
})
