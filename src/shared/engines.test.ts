import { describe, expect, it } from 'vitest'
import { ENGINES, creatableRuntimes, engineLabel, isHarnessRuntime, modeForEngine, nextMode, pickMode } from './engines'
import { coerceHarness, harnessWhere } from './harness'

describe('引擎描述表(R4)', () => {
  it('每一格的 runtime 字段和它的键一致', () => {
    for (const [k, v] of Object.entries(ENGINES)) expect(v.runtime).toBe(k)
  })

  it('isHarnessRuntime 只认表里有的;原型链上的键不算', () => {
    expect(isHarnessRuntime('codex')).toBe(true)
    expect(isHarnessRuntime('cursor')).toBe(true)
    expect(isHarnessRuntime('gemini')).toBe(false)
    expect(isHarnessRuntime('toString')).toBe(false)
    expect(isHarnessRuntime(undefined)).toBe(false)
  })

  it('能新建的是 Claude Code 和 Codex(Grok Build 接上之前不放出)', () => {
    expect(creatableRuntimes()).toEqual(['claude-code', 'codex'])
  })

  it('只有 Claude 有 auto;别的引擎要 auto 时降到 edit,要有的就原样给', () => {
    expect(ENGINES['claude-code'].modes).toContain('auto')
    for (const r of ['codex', 'cursor', 'deepseek'] as const) {
      expect(ENGINES[r].modes).not.toContain('auto')
      expect(modeForEngine(r, 'auto')).toBe('edit')
      expect(modeForEngine(r, 'plan')).toBe('plan')
      expect(modeForEngine(r, 'manual')).toBe('manual')
    }
    expect(modeForEngine('claude-code', 'auto')).toBe('auto')
  })

  it('coerceHarness 不再丢新 runtime 的记录;不认识的照旧整条丢', () => {
    expect(coerceHarness({ id: 'cx', name: 'Codex', runtime: 'codex', location: 'local' })?.runtime).toBe('codex')
    expect(coerceHarness({ id: 'cu', name: 'Grok Build', runtime: 'cursor', location: 'local' })?.runtime).toBe('cursor')
    expect(coerceHarness({ id: 'g', name: 'G', runtime: 'gemini', location: 'local' })).toBeUndefined()
  })

  it('harnessWhere 读表里的显示名,不再把所有非 Claude 都说成 DeepSeek', () => {
    expect(harnessWhere({ id: 'cx', name: 'x', runtime: 'codex', location: 'local' })).toBe('Codex · 就地(本机进程)')
    expect(harnessWhere({ id: 'l', name: 'x', runtime: 'claude-code', location: 'local' })).toBe('Claude Code · 就地(本机进程)')
    expect(engineLabel('cursor')).toBe('Grok Build')
  })

  it('pickMode(列表版)和 modeForEngine(按 runtime 查表)对每个引擎、每一档都落到同一档', () => {
    // 渲染层模式选择器用 pickMode、主进程 makeSession 用 modeForEngine —— 两边不一致 = 输入框旁边显示的不是真正跑的
    for (const r of Object.keys(ENGINES) as Array<keyof typeof ENGINES>) {
      for (const m of ['manual', 'edit', 'plan', 'auto'] as const) expect(pickMode(ENGINES[r].modes, m)).toBe(modeForEngine(r, m))
    }
    // 没有 edit 时取第一档;空列表原样还回去(不造一个不存在的档)
    expect(pickMode(['manual', 'plan'], 'auto')).toBe('manual')
    expect(pickMode([], 'auto')).toBe('auto')
  })

  it('nextMode:只在引擎提供的档里转;当前档不在里面时从实际那档起步', () => {
    const ORDER = ['manual', 'edit', 'plan', 'auto'] as const
    // Claude:四档循环,和今天一样
    expect(nextMode(ENGINES['claude-code'].modes, 'plan', ORDER)).toBe('auto')
    expect(nextMode(ENGINES['claude-code'].modes, 'auto', ORDER)).toBe('manual')
    // Codex:plan 的下一档绕回 manual,不经过 auto
    expect(nextMode(ENGINES.codex.modes, 'plan', ORDER)).toBe('manual')
    // 记着 auto(实际跑 edit)⇒ 下一档是 plan,不是 manual
    expect(nextMode(ENGINES.codex.modes, 'auto', ORDER)).toBe('plan')
    expect(nextMode([], 'edit', ORDER)).toBe('edit')
  })
})
