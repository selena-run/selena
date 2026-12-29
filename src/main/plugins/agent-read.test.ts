import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  asked: [] as Array<{ slot: string; prompt: string; opts: Record<string, any> }>, // eslint-disable-line @typescript-eslint/no-explicit-any
  answer: (async () => '结论') as (o: any) => Promise<string>, // eslint-disable-line @typescript-eslint/no-explicit-any
  warn: null as string | null,
  missing: [] as string[],
  account: undefined as undefined | Record<string, unknown>
}))
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }))
vi.mock('../ask-once', () => ({
  askOnce: (slot: string, prompt: string, opts: Record<string, unknown>) => {
    h.asked.push({ slot, prompt, opts })
    return h.answer(opts)
  }
}))
vi.mock('../model-config', () => ({ modelUnconfiguredWarning: () => h.warn, effectiveAccount: () => h.account }))
vi.mock('../git-ipc/project-code', () => ({
  openProjectCode: async (id: string) => (id === 'p' ? { ok: true, code: { missing: async () => h.missing } } : { ok: false, error: '项目目录现在打不开' })
}))

import { agentRead, codeToolRunner, CODE_TOOLS, type AgentReadRequest } from './agent-read'

const req = (o: Partial<AgentReadRequest> = {}): AgentReadRequest => ({ projectId: 'p', plugin: 'p', prompt: '看看', revs: [], timeoutMs: 60_000, signal: new AbortController().signal, onProgress: () => {}, ...o })
const untilAborted = (o: { signal: AbortSignal }): Promise<string> => new Promise((_, no) => o.signal.addEventListener('abort', () => no(new Error('sdk aborted'))))

beforeEach(() => {
  h.asked = []
  h.answer = async () => '结论'
  h.warn = null
  h.missing = []
  h.account = undefined
})

describe('agentRead', () => {
  it('★ 内建工具一个不留,只放行自己那五个', async () => {
    expect(await agentRead(req())).toBe('结论')
    const { slot, opts } = h.asked[0]!
    expect(slot).toBe('plugin')
    expect(opts.tools).toEqual([])
    expect(opts.allowedTools).toEqual(CODE_TOOLS.map((t) => `mcp__code__${t.name}`))
    expect(Object.keys(opts.mcpServers)).toEqual(['code'])
    expect(await opts.canUseTool('Bash', {})).toMatchObject({ behavior: 'deny' })
    expect(await opts.canUseTool('mcp__code__search', { a: 1 })).toEqual({ behavior: 'allow', updatedInput: { a: 1 } })
  })

  it('项目打不开、缺提交、没配模型:都不开会话', async () => {
    await expect(agentRead(req({ projectId: 'x' }))).rejects.toThrow('打不开')
    h.missing = ['abc']
    await expect(agentRead(req({ revs: ['abc'] }))).rejects.toThrow('本地没有这个提交:abc,先拉取一下代码')
    h.warn = '还没选模型'
    await expect(agentRead(req())).rejects.toThrow('还没选模型')
    expect(h.asked).toEqual([])
  })

  it('★ 清单要 Opus:换成账号里的名字;账号没有就不开会话;中途被换成别的模型,回答作废', async () => {
    h.account = { kind: 'subscription', name: '我', models: { main: 'claude-opus-5-6', plugin: 'claude-haiku-5-5' } }
    await agentRead(req())
    expect(h.asked[0]!.opts).not.toHaveProperty('model')
    const used = (...m: string[]) => async (o: { onResult: (r: unknown) => void }) => (o.onResult({ subtype: 'success', modelUsage: Object.fromEntries(m.map((x) => [x, {}])) }), '结论')
    h.answer = used('claude-haiku-5-5', 'claude-opus-5-6')
    expect(await agentRead(req({ agentModel: 'opus' }))).toBe('结论')
    expect(h.asked[1]!.opts.model).toBe('claude-opus-5-6')
    h.answer = used('claude-sonnet-5-6')
    await expect(agentRead(req({ agentModel: 'opus' }))).rejects.toThrow(/^用不了 Opus:这次实际用的是 claude-sonnet-5-6/)

    h.asked = []
    h.account = { kind: 'gateway', name: '网关', models: { main: 'tencent/glm-5' } }
    await expect(agentRead(req({ agentModel: 'opus' }))).rejects.toThrow(/^用不了 Opus:账号「网关」/)
    expect(h.asked).toEqual([])
  })

  it('★ 用户给这个插件选的压过清单:选了别的模型就照他的用,不查 Opus;选给别的插件的不算', async () => {
    h.account = { kind: 'gateway', name: '网关', models: {}, pluginModels: { release: 'tencent/glm-5', other: 'x' } }
    h.answer = async (o) => (o.onResult({ subtype: 'success', modelUsage: { 'tencent/glm-5': {} } }), '结论')
    h.warn = '还没选模型'
    expect(await agentRead(req({ plugin: 'release', agentModel: 'opus' }))).toBe('结论')
    expect(await agentRead(req({ plugin: 'release' }))).toBe('结论')
    expect(h.asked.map((a) => a.opts.model)).toEqual(['tencent/glm-5', 'tencent/glm-5'])
    await expect(agentRead(req({ plugin: 'third' }))).rejects.toThrow('还没选模型')
  })

  it('没结论不当结论:空回答、轮数用完', async () => {
    h.answer = async () => ''
    await expect(agentRead(req())).rejects.toThrow('没给出结论')
    h.answer = async (o) => (o.onResult({ subtype: 'error_max_turns' }), '半句话')
    await expect(agentRead(req())).rejects.toThrow('太多轮')
  })

  it('超时和取消分得开', async () => {
    h.answer = untilAborted
    await expect(agentRead(req({ timeoutMs: 5 }))).rejects.toThrow('没读完')
    const ac = new AbortController()
    const p = agentRead(req({ signal: ac.signal }))
    setTimeout(() => ac.abort(), 5)
    await expect(p).rejects.toThrow('取消了')
  })
})

describe('codeToolRunner', () => {
  const file = CODE_TOOLS.find((t) => t.name === 'read_file')!
  it('报进度;出错回给模型,不往外抛;看够总量就不再读', async () => {
    const said: string[] = []
    let n = 0
    const code = { file: async () => (++n === 1 ? 'x'.repeat(10) : Promise.reject(new Error('没有这个文件'))) }
    const run = codeToolRunner(code as never, (t) => said.push(t), 10)
    expect(await run(file, { rev: 'a', path: 'src/a/Foo.java' })).toEqual({ content: [{ type: 'text', text: 'x'.repeat(10) }] })
    expect(said).toEqual(['看 Foo.java'])
    expect(await run(file, { rev: 'a', path: 'b' })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('用完了') }] })
    expect(n).toBe(1)
    const again = codeToolRunner(code as never, () => {})
    expect(await again(file, { rev: 'a', path: 'b' })).toEqual({ isError: true, content: [{ type: 'text', text: '没有这个文件' }] })
  })
})
