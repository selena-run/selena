import { describe, expect, it } from 'vitest'
import type { Harness } from '../../../shared/harness'
import { CODEX_CAPS, CodexDriver, type CodexDriverDeps } from './codex-driver'

// 能力表里「用户自配的 MCP 有几台挂得上」(B6):渲染层拿它和配了几台比,判「这台引擎用不上你的 MCP」。
// 自配的经 bridge 挂之后,这个数跟 Claude 驱动一样现算;没注入就是底值 0。

const harness = { id: 'cx', name: 'cx', runtime: 'codex', location: 'local' } as Harness
const base = { engine: () => null as never, brokerFor: () => null as never } satisfies CodexDriverDeps

describe('CodexDriver.capabilities', () => {
  it('mcpUsable 每次现算(设置里加一台,能力表跟着变),其余格原样', () => {
    let n = 2
    const d = new CodexDriver(harness, { ...base, mcpUsable: () => n })
    expect(d.capabilities()).toEqual({ ...CODEX_CAPS, mcpUsable: 2 })
    n = 3
    expect(d.capabilities().mcpUsable).toBe(3)
  })

  it('没注入 → 0', () => {
    expect(new CodexDriver(harness, base).capabilities().mcpUsable).toBe(0)
  })
})
