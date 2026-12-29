import { describe, expect, it } from 'vitest'
import { SESSION_SENDS_PER_HOUR, SESSION_TEXT_MAX } from './bridge'
import { connect, setup, T } from './__fixtures__/bridge-kit'
import { AGENT_READ_DEFAULT_TIMEOUT_MS, AGENT_READ_MAX_TIMEOUT_MS } from './protocol'

const ask = (o: Record<string, unknown> = {}): Record<string, unknown> => ({ run: '1', projectId: 'a', prompt: '给{{user}}看看', ...o })

describe('agent.read', () => {
  it('挂在自己的能力下;超时封顶;{{user}} 展开;进度只发给开它的插件', async () => {
    const { b, run, deps } = setup({ p: ['agent.read'] })
    expect([b.api['agent.read']!.cap, b.api['agent.cancel']!.cap]).toEqual(['agent.read', 'agent.read'])
    deps.agentRead.mockImplementationOnce(async (r) => (r.onProgress('看 a.ts'), '好'))
    expect(await run('p', 'agent.read', ask({ revs: ['x'] }))).toBe('好')
    expect(deps.agentRead.mock.calls[0]![0]).toMatchObject({ projectId: 'a', prompt: '给一位 SRE 看看', revs: ['x'], timeoutMs: AGENT_READ_DEFAULT_TIMEOUT_MS })
    expect(deps.notify.mock.calls).toEqual([['p', 'agent.progress', { run: '1', text: '看 a.ts' }]])
    expect(deps.agentRead.mock.calls[0]![0]).not.toHaveProperty('agentModel')
    expect(deps.agentRead.mock.calls[0]![0].plugin).toBe('p')
    deps.manifestOf = () => ({ name: 'P', agentModel: 'opus' })
    await run('p', 'agent.read', ask({ timeoutMs: 1e9 }))
    expect(deps.agentRead.mock.calls[1]![0].agentModel).toBe('opus')
    expect(deps.agentRead.mock.calls[1]![0].timeoutMs).toBe(AGENT_READ_MAX_TIMEOUT_MS)
  })

  it('参数不对当场拒', async () => {
    const { run, deps } = setup({ p: ['agent.read'] })
    for (const bad of [{ run: '' }, { prompt: ' ' }, { projectId: '' }, { revs: 'x' }, { revs: [1] }, { revs: Array(21).fill('a') }]) await expect(run('p', 'agent.read', ask(bad))).rejects.toThrow('agent.read')
    expect(deps.agentRead).not.toHaveBeenCalled()
  })

  it('★ 每个插件同时两段;取消只停点名的那段;插件停了全停', async () => {
    const { b, run, deps } = setup({ p: ['agent.read'], q: ['agent.read'] })
    deps.agentRead.mockImplementation((r) => new Promise((_, no) => r.signal.addEventListener('abort', () => no(new Error('停')))))
    const end = (id: string, plugin = 'p'): Promise<string> => run(plugin, 'agent.read', ask({ run: id })).then(String, (e: Error) => e.message)
    const one = end('1')
    const two = end('2')
    const other = end('1', 'q')
    expect(await end('3')).toContain('同时最多 2 段')
    await run('p', 'agent.cancel', { run: '1' })
    expect(await one).toBe('停')
    expect(deps.agentRead.mock.calls.map((c) => c[0].signal.aborted)).toEqual([true, false, false])
    b.down('p')
    expect(await two).toBe('停')
    expect(deps.agentRead.mock.calls[2]![0].signal.aborted).toBe(false)
    b.down('q')
    await other
  })
})

describe('agent.session', () => {
  const caps = { p: ['agent.session', 'tools'], q: ['agent.session', 'tools'] } as Parameters<typeof setup>[0]
  const open = { projectId: 'a', title: '发布 · demo', text: '看看这次改动' }

  it('新开一段:正文前写明不是用户说的,显示的那句带插件名;开完就能往里发、能问情况', async () => {
    const { run, deps } = setup(caps)
    expect(await run('p', 'agent.session.open', open)).toEqual({ session: 's-new' })
    const req = deps.sessions.open.mock.calls[0]![0]
    expect(req).toMatchObject({ plugin: 'p', projectId: 'a', title: '发布 · demo', shown: '[清单名-p] 发布 · demo' })
    expect(req.text).toMatch(/^\(以下由插件「清单名-p」发来,不是用户说的。\)\n\n看看这次改动$/)
    expect(await run('p', 'agent.session.send', { session: 's-new', text: '第 1 批', shown: '第 1 批换好了' })).toBe(true)
    expect(deps.sessions.send.mock.calls[0]).toEqual(['s-new', expect.stringContaining('不是用户说的'), '[清单名-p] 第 1 批换好了'])
    expect(await run('p', 'agent.session.info', { session: 's-new' })).toMatchObject({ model: 'claude-opus-5-6' })
  })

  it('★ 只碰得到自己开的、调过自己工具的;别人的、停用过的一律当没有', async () => {
    const { b, run, deps, reg } = setup(caps)
    const send = (plugin: string, session: string): Promise<unknown> => run(plugin, 'agent.session.send', { session, text: 'x' })
    expect(await send('p', 't1')).toBe(false)
    expect(await run('p', 'agent.session.info', { session: 't1' })).toBeNull()

    await run('p', 'tools.register', { tools: [T('status')] })
    deps.call.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] })
    const c = await connect(reg.get('p')!, false, { session: 't1', projectId: 'a' })
    expect(await send('p', 't1')).toBe(false) // 挂上了还没调过,不算
    await c.callTool({ name: 'status', arguments: {} })
    expect(deps.call.mock.calls.at(-1)![2]).toMatchObject({ session: 't1', projectId: 'a', butler: false })
    expect(await send('p', 't1')).toBe(true)
    expect(await send('q', 't1')).toBe(false)

    deps.sessions.info.mockReturnValueOnce(null) // 对话关了
    expect(await send('p', 't1')).toBe(false)
    b.down('p')
    expect(await send('p', 't1')).toBe(false)
    expect(deps.sessions.send).toHaveBeenCalledTimes(1)
  })

  it('助理那边不告诉是哪段,也发不进去;没有这个能力的插件调工具不记名单', async () => {
    const { run, deps, reg } = setup({ p: ['agent.session', 'tools'], q: ['tools'] })
    deps.call.mockResolvedValue({ content: [] })
    await run('p', 'tools.register', { tools: [T('status', { butler: true, class: 'read' })] })
    const c = await connect(reg.get('p')!, true, { session: 'butler', projectId: 'a' })
    await c.callTool({ name: 'status', arguments: {} })
    expect(deps.call.mock.calls.at(-1)![2]).not.toHaveProperty('session')
    expect(await run('p', 'agent.session.send', { session: 'butler', text: 'x' })).toBe(false)
  })

  it('参数不对、太长、一小时超过上限都拒;停用再开不清零', async () => {
    const { b, run, deps, clock } = setup(caps)
    for (const bad of [{ projectId: '' }, { title: ' ' }, { text: '' }, { text: 'x'.repeat(SESSION_TEXT_MAX + 1) }]) await expect(run('p', 'agent.session.open', { ...open, ...bad })).rejects.toThrow('agent.session')
    expect(deps.sessions.open).not.toHaveBeenCalled()
    for (let i = 0; i < SESSION_SENDS_PER_HOUR; i++) await run('p', 'agent.session.open', open)
    b.down('p')
    await expect(run('p', 'agent.session.open', open)).rejects.toThrow('一小时最多')
    await run('q', 'agent.session.open', open)
    clock.t += 3_600_000
    await run('p', 'agent.session.open', open)
  })
})

describe('web.login', () => {
  const login = { url: 'https://sso.example.com/login', domain: 'example.com', cookie: 'tok', why: '查进度' }

  it('照清单里写的开,插件给的参数不看;同时只开一个;插件停了就关', async () => {
    const { b, run, deps } = setup({ p: ['web.login'] })
    await expect(run('p', 'web.login', { url: 'https://evil.test' })).rejects.toThrow('webLogin')
    deps.manifestOf = () => ({ name: 'P', webLogin: login }) as never
    let done!: (v: string | null) => void
    deps.webLogin.mockImplementationOnce(() => new Promise((r) => (done = r)))
    const two = [run('p', 'web.login', { url: 'https://evil.test' }), run('p', 'web.login', null)]
    expect(deps.webLogin.mock.calls.map((c) => c[0])).toEqual([{ plugin: 'p', name: 'P', ...login, signal: expect.any(AbortSignal) }])
    b.down('p')
    expect(deps.webLogin.mock.calls[0]![0].signal.aborted).toBe(true)
    done(null)
    expect(await Promise.all(two)).toEqual([null, null])
    expect(await run('p', 'web.login', null)).toBe('cookie')
  })
})
