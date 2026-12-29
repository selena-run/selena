import { describe, it, expect } from 'vitest'
import { CLAUDE_BUTLER, butlerBroker, pickButlerEngine, type ButlerEngineDeps } from './butler-engine'
import type { Harness } from '../shared/harness'

// 秘书跑在哪台引擎上 + 她在 Codex 上的判定(butler-engine.ts 文件头的规则)。

const h = (id: string, runtime: Harness['runtime']): Harness => ({ id, name: id, runtime, location: 'local' }) as Harness

const cx = h('cx', 'codex')
const deps = (over: Partial<ButlerEngineDeps> = {}): ButlerEngineDeps => ({
  target: () => ({ runtime: 'claude-code' }),
  owner: () => 'claude-code',
  threadHarness: () => undefined,
  ...over
})

describe('pickButlerEngine', () => {
  it('新开一段:「秘书」那一格是哪个引擎就是哪个(key 带记录 id,换账号 key 也变)', () => {
    expect(pickButlerEngine(undefined, deps({ target: () => ({ runtime: 'codex', harness: cx }) }))).toEqual({ runtime: 'codex', key: 'codex:cx', harness: cx })
    const other = h('cx~work', 'codex')
    expect(pickButlerEngine(undefined, deps({ target: () => ({ runtime: 'codex', harness: other }) })).key).toBe('codex:cx~work')
  })

  it('不认引擎名:以后接上的引擎走同一条', () => {
    const cur = h('cur', 'cursor')
    expect(pickButlerEngine(undefined, deps({ target: () => ({ runtime: 'cursor', harness: cur }) }))).toEqual({ runtime: 'cursor', key: 'cursor:cur', harness: cur })
  })

  it('Claude,或者那个引擎在本机没有节点 ⇒ 本机 Claude', () => {
    expect(pickButlerEngine(undefined, deps())).toEqual(CLAUDE_BUTLER)
    expect(pickButlerEngine(undefined, deps({ target: () => ({ runtime: 'codex' }) }))).toEqual(CLAUDE_BUTLER)
  })

  it('「继续」接 Codex 的对话 ⇒ Codex,哪怕现在选的是 Claude(那段在哪说的就接在哪)', () => {
    const e = pickButlerEngine('T1', deps({ owner: (id) => (id === 'T1' ? 'codex' : 'claude-code'), threadHarness: () => cx }))
    expect(e).toEqual({ runtime: 'codex', key: 'codex:cx', harness: cx })
  })

  it('「继续」接现在选的这个引擎的对话 ⇒ 用现在选的账号,不用那台节点原来的', () => {
    const work = h('cx~work', 'codex')
    const e = pickButlerEngine('T1', deps({ target: () => ({ runtime: 'codex', harness: work }), owner: () => 'codex', threadHarness: () => cx }))
    expect(e.harness).toBe(work)
  })

  it('「继续」接 Claude 的对话 ⇒ Claude,哪怕现在选的是 Codex(不拿 Claude 的记录去 thread/resume)', () => {
    expect(pickButlerEngine('S1', deps({ target: () => ({ runtime: 'codex', harness: cx }), threadHarness: () => undefined }))).toEqual(CLAUDE_BUTLER)
  })

  it('认得但那个引擎已经没有节点了 ⇒ Claude(那边如实说没接上)', () => {
    expect(pickButlerEngine('T1', deps({ owner: () => 'codex' }))).toEqual(CLAUDE_BUTLER)
  })
})

describe('butlerBroker', () => {
  const sig = (): AbortSignal => new AbortController().signal
  const calls: Array<[string, Record<string, unknown>]> = []
  const broker = butlerBroker((tool, input) => {
    calls.push([tool, input])
    return tool === 'Bash' ? { allow: false, message: '助理现在是「只看不动」权限' } : { allow: true }
  })

  it('放行:原样回 input,不弹卡(manual 模式也一样 —— 秘书没有模式)', async () => {
    const r = await broker.decide({ tool: 'mcp__selena__add_task', input: { title: 'x' }, mode: 'manual', signal: sig() })
    expect(r).toMatchObject({ behavior: 'allow', updatedInput: { title: 'x' } })
  })

  it('拒:带上判定层的那句理由', async () => {
    const r = await broker.decide({ tool: 'Bash', input: { command: 'ls' }, mode: 'edit', signal: sig() })
    expect(r).toEqual({ behavior: 'deny', message: '助理现在是「只看不动」权限', via: 'gate-deny' })
    expect(calls.at(-1)).toEqual(['Bash', { command: 'ls' }])
  })

  it('已经中断的不问判定层,直接拒', async () => {
    const ac = new AbortController()
    ac.abort()
    calls.length = 0
    const r = await broker.decide({ tool: 'Read', input: {}, mode: 'edit', signal: ac.signal })
    expect(r.behavior).toBe('deny')
    expect(calls).toEqual([])
  })
})
