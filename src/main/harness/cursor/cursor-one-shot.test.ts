import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCursorOneShot, CursorOneShotAbortError } from './cursor-one-shot'
import { rig, type Rig } from './cursor-session.testutil'

let r: Rig
afterEach(() => r?.close())

describe('一次性问答', () => {
  it('不给任何工具,答完关掉;小活用轻量模型', async () => {
    let opts: Record<string, unknown> = {}
    r = rig({ models: [{ id: 'composer-2' }, { id: 'composer-2-fast' }], script: (t) => ((opts = t.agentOpts), { result: ' 名字 ', usage: { inputTokens: 3, outputTokens: 2 } }) })
    const out = await createCursorOneShot(r.engine)({ prompt: '起名', cwd: '/w', light: true })
    expect(out).toEqual({ text: '名字', tokens: 5 })
    expect(opts['model']).toEqual({ id: 'composer-2-fast' })
    expect(r.sdk.closed).toHaveLength(1)
  })

  it('模型不认 schema:不带再问一次', async () => {
    r = rig({ sendError: (_m, o) => (r.sdk.opened.length === 1 && o ? new Error('structured output is not supported by this model') : null), script: () => ({ result: '{"a":1}' }) })
    expect((await createCursorOneShot(r.engine)({ prompt: 'x', cwd: '/w', model: 'm', schema: { type: 'object' } })).text).toBe('{"a":1}')
    expect(r.sdk.opened).toHaveLength(2)
  })

  it('超时:抛得出是超时,宿主那头也停', async () => {
    let stopped = false
    r = rig({ script: async (t) => (await t.cancelled, void (stopped = true)) })
    await expect(createCursorOneShot(r.engine)({ prompt: 'x', cwd: '/w', model: 'm', timeoutMs: 30 })).rejects.toThrow(CursorOneShotAbortError)
    await vi.waitFor(() => expect(stopped).toBe(true))
  })
})
