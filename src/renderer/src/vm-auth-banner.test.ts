import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../shared/agent-events'
import { VM_AUTH_EMPTY, isApiAnsweredUsage, visibleVmAuthEngine, vmAuthReduce, type VmAuthAction, type VmAuthState } from './vm-auth-banner'

const run = (...as: VmAuthAction[]): VmAuthState => as.reduce(vmAuthReduce, VM_AUTH_EMPTY)

describe('VM 登录横幅:按节点分格', () => {
  it('① 只在当前项目绑的那台上显示 —— 本机项目、别的节点都不挂', () => {
    const s = run({ t: 'failed', harnessId: 'stable' })
    expect(visibleVmAuthEngine(s, 'stable')).toBe('stable')
    expect(visibleVmAuthEngine(s, 'local')).toBeNull()
    expect(visibleVmAuthEngine(s, 'other-vm')).toBeNull()
    expect(visibleVmAuthEngine(s, undefined)).toBeNull()
  })

  it('② 忽略之后同一台再失败不重弹;另一台照常弹', () => {
    const s = run({ t: 'failed', harnessId: 'stable' }, { t: 'dismiss', harnessId: 'stable' }, { t: 'failed', harnessId: 'stable' }, { t: 'failed', harnessId: 'b' })
    expect(visibleVmAuthEngine(s, 'stable')).toBeNull()
    expect(visibleVmAuthEngine(s, 'b')).toBe('b')
  })

  it('② 忽略在那台成功跑过一轮后作废 —— 再失败又会弹', () => {
    const s = run(
      { t: 'failed', harnessId: 'stable' },
      { t: 'dismiss', harnessId: 'stable' },
      { t: 'succeeded', harnessId: 'stable' },
      { t: 'failed', harnessId: 'stable' }
    )
    expect(visibleVmAuthEngine(s, 'stable')).toBe('stable')
  })

  it('③ 那台成功一轮就自动收起,不碰别台', () => {
    const s = run({ t: 'failed', harnessId: 'stable' }, { t: 'failed', harnessId: 'b' }, { t: 'succeeded', harnessId: 'stable' })
    expect(visibleVmAuthEngine(s, 'stable')).toBeNull()
    expect(visibleVmAuthEngine(s, 'b')).toBe('b')
  })

  it('没变化时返回同一个对象(每个 usage 帧都会走一次 succeeded)', () => {
    const s = run({ t: 'failed', harnessId: 'stable' })
    expect(vmAuthReduce(s, { t: 'failed', harnessId: 'stable' })).toBe(s)
    expect(vmAuthReduce(s, { t: 'succeeded', harnessId: 'other' })).toBe(s)
    expect(vmAuthReduce(VM_AUTH_EMPTY, { t: 'succeeded', harnessId: 'stable' })).toBe(VM_AUTH_EMPTY)
  })
})

describe('isApiAnsweredUsage:哪一帧能证明那台节点的凭据是好的', () => {
  const usage = (turnTokens: number, contextTokens?: number): AgentEvent => ({
    kind: 'usage',
    runId: 't1',
    turnTokens,
    sessionTokens: 0,
    turnCostUsd: 0,
    sessionCostUsd: 0,
    ...(contextTokens === undefined ? {} : { contextTokens })
  })

  it('认证失败那一轮(API 没打到,全 0)不算', () => {
    expect(isApiAnsweredUsage(usage(0))).toBe(false)
    expect(isApiAnsweredUsage(usage(0, 0))).toBe(false)
  })

  it('有真 token 的结果帧算;轮中带 contextTokens 的 live 帧也算', () => {
    expect(isApiAnsweredUsage(usage(1234))).toBe(true)
    expect(isApiAnsweredUsage(usage(0, 52000))).toBe(true)
  })

  it('正文不算 —— 登录过期那句英文本身就是正文', () => {
    expect(isApiAnsweredUsage({ kind: 'assistant-text', runId: 't1', text: 'hi' })).toBe(false)
    expect(isApiAnsweredUsage({ kind: 'result', runId: 't1', ok: true, summary: '' })).toBe(false)
  })
})
