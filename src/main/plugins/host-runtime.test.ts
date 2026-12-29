// 宿主进程那一半(第 2 期加的部分):待办镜像 + 变更事件、工具调用 + 取消、按能力挂 ctx。
// 用假的 send / load 在裸 node 里驱动;主进程那一侧由这里扮演(收 req 就回 res)。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PluginContext, PluginModule } from '../../plugin-api'
import type { PluginCapability } from '../../shared/plugins'
import { createHostRuntime } from './host-runtime'
import { CALL_ACCOUNT, CALL_ATTENTION_RUN, CALL_CHIP, CALL_DRAFT_SEND, CALL_EVIDENCE_PROVIDE, CALL_FOREGROUND, CALL_JOB, CALL_PANEL_RENDER, CALL_PANEL_SHOW, CALL_QUIT, CALL_TOOL, CALL_TOOL_DESCRIBE, EVENT_AGENT_PROGRESS, EVENT_TASKS_CHANGED, type HostToMain, type MainToPlugin, type PluginToMain } from './protocol'
import type { HostLine } from './host-runtime'

/** 专线上发出的 req,记进同一个 `sent` 里方便按顺序断言;`plugin` 是测试按线补上的,线上并不带。 */
type Req = PluginToMain & { plugin: string }
type Sent = HostToMain | Req

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const VIEW = (title: string) => ({ tasks: [{ id: 't1', title }], workflow: { active: ['TODO'], done: ['DONE'] } })

async function boot(caps: PluginCapability[], mod: PluginModule) {
  const sent: Sent[] = []
  const answers: Record<string, unknown> = { 'tasks.snapshot': VIEW('初始') }
  const rt = createHostRuntime({
    send: (m) => {
      sent.push(m)
      // 扮演主进程:activating → go
      if (m.t === 'activating') queueMicrotask(() => rt.onMessage({ t: 'go', plugin: m.plugin }))
    },
    load: () => mod,
    exit: () => {}
  })
  // 扮演主进程那一端的专线:req → res
  let onRes: (m: MainToPlugin) => void = () => {}
  const line: HostLine = {
    post: (m) => {
      sent.push({ ...m, plugin: 'p' })
      queueMicrotask(() => onRes({ t: 'res', id: m.id, ok: true, value: answers[m.method] ?? null }))
    },
    onMessage: (cb) => void (onRes = cb),
    close: () => {}
  }
  const dir = mkdtempSync(join(tmpdir(), 'hostrt-'))
  rt.onMessage({ t: 'init', apiVersion: '0.1.0', plugins: [{ id: 'p', version: '1.0.0', dir, main: join(dir, 'main.cjs'), storagePath: join(dir, 'data'), capabilities: caps, requires: [] }] }, [line])
  for (let i = 0; i < 20 && !sent.some((m) => m.t === 'settled'); i++) await tick()
  const res = (id: number) => sent.find((m): m is Extract<HostToMain, { t: 'res' }> => m.t === 'res' && m.id === id)
  return { rt, sent, res, answers }
}

describe('专线(0-2)', () => {
  it('req 只走专线,共用通道上一条都没有;init 没给专线的插件不加载', async () => {
    const { sent } = await boot(['secrets'], { activate: async (c) => void (await c.secrets!.get('k')) })
    expect(sent.some((m) => m.t === 'req' && m.method === 'secrets.get' && m.plugin === 'p')).toBe(true)
    // 共用通道(send)上发出去的消息,type 里已经没有 req;运行时也真的没发。
    const shared: HostToMain[] = []
    let loaded = false
    const rt = createHostRuntime({
      send: (m) => {
        shared.push(m)
        if (m.t === 'activating') queueMicrotask(() => rt.onMessage({ t: 'go', plugin: m.plugin }))
      },
      load: () => ({ activate: () => void (loaded = true) }),
      exit: () => {}
    })
    const dir = mkdtempSync(join(tmpdir(), 'hostrt-'))
    rt.onMessage({ t: 'init', apiVersion: '0.1.0', plugins: [{ id: 'q', version: '1.0.0', dir, main: join(dir, 'main.cjs'), storagePath: join(dir, 'data'), capabilities: [], requires: [] }] })
    for (let i = 0; i < 20 && !shared.some((m) => m.t === 'settled'); i++) await tick()
    expect(loaded).toBe(false)
    expect(shared).toContainEqual({ t: 'activated', plugin: 'q', ok: false, error: expect.stringContaining('专线') })
  })
})

describe('ctx 按能力挂', () => {
  it('只声明 tools:tasks / integration / attention 都是 undefined;openExternal 一直有', async () => {
    let seen: PluginContext | null = null
    await boot(['tools'], { activate: (c) => void (seen = c) })
    const c = seen as unknown as PluginContext
    expect(c.tools).toBeDefined()
    expect(c.tasks).toBeUndefined()
    expect(c.integration).toBeUndefined()
    expect(c.attention).toBeUndefined()
    expect(typeof c.openExternal).toBe('function')
  })
  it('有 tasks.read 没 events:onChanged 当场抛', async () => {
    let err = ''
    await boot(['tasks.read'], {
      activate: (c) => {
        try {
          c.tasks!.onChanged(() => {})
        } catch (e) {
          err = (e as Error).message
        }
      }
    })
    expect(err).toContain('events')
  })
})

describe('待办镜像', () => {
  it('activate 之前已经拉好快照;tasks.changed 事件换镜像并回调订阅者', async () => {
    let ctx: PluginContext | null = null
    let atActivate = ''
    const fired: string[] = []
    const { rt, sent } = await boot(['tasks.read', 'events'], {
      activate: (c) => {
        ctx = c
        atActivate = c.tasks!.snapshot().tasks[0]!.title
        c.tasks!.onChanged(() => fired.push(c.tasks!.snapshot().tasks[0]!.title))
      }
    })
    expect(atActivate).toBe('初始')
    expect(sent.findIndex((m) => m.t === 'req' && m.method === 'tasks.snapshot')).toBeLessThan(sent.findIndex((m) => m.t === 'activated'))
    rt.onMessage({ t: 'event', plugin: 'p', name: EVENT_TASKS_CHANGED, payload: VIEW('改过') })
    expect(fired).toEqual(['改过'])
    expect((ctx as unknown as PluginContext).tasks!.snapshot().tasks[0]!.title).toBe('改过')
  })
})

describe('工具调用', () => {
  it('integration.register 把元数据(含设置页落点)发给主进程,方法本身只报有没有', async () => {
    const settingsPage = { name: '构建', index: [{ label: '证书', anchor: 'cert' }] }
    const { sent } = await boot(['ui.cards'], {
      activate: (c) => c.integration!.register({ name: 'X', glyph: 'x', alias: 'a', settingsPage, settings: async () => ({ integrationId: 'p', id: 's', title: 't', blocks: [], buttons: [] }) })
    })
    const reg = sent.find((m) => m.t === 'req' && m.method === 'integration.register') as Req
    expect(reg.params).toEqual({ name: 'X', glyph: 'x', alias: 'a', settingsPage, has: { section: false, settings: true, layer: false, runAction: false } })
  })

  it('tools.register 只把元数据发给主进程(run 留在宿主);call 跑 run,参数和 butler 原样带过去', async () => {
    const got: unknown[] = []
    const { rt, sent, res } = await boot(['tools'], {
      activate: (c) => {
        c.tools!.register([
          { name: 'echo', description: 'd', inputSchema: { type: 'object' }, class: 'read', butler: true, run: async (input, info) => (got.push([input, info.butler]), { content: [{ type: 'text', text: 'ok' }] }) }
        ])
        c.tools!.describe((t, input) => ({ title: `T ${t}`, summary: JSON.stringify(input) }))
      }
    })
    const reg = sent.find((m) => m.t === 'req' && m.method === 'tools.register') as Req
    expect(reg.params).toEqual({ tools: [{ name: 'echo', description: 'd', inputSchema: { type: 'object' }, class: 'read', butler: true }] })

    rt.onMessage({ t: 'call', id: 900, plugin: 'p', method: CALL_TOOL, params: { name: 'echo', input: { a: 1 }, butler: true } })
    await tick()
    expect(res(900)).toMatchObject({ ok: true, value: { content: [{ type: 'text', text: 'ok' }] } })
    expect(got).toEqual([[{ a: 1 }, true]])

    rt.onMessage({ t: 'call', id: 901, plugin: 'p', method: CALL_TOOL_DESCRIBE, params: { tool: 'echo', input: { a: 1 } } })
    await tick()
    expect(res(901)).toMatchObject({ ok: true, value: { title: 'T echo', summary: '{"a":1}' } })
  })

  it('cancel 打掉正在跑的工具(signal.aborted);工具抛了回 isError 而不是 ok:false', async () => {
    let aborted = false
    const { rt, res } = await boot(['tools'], {
      activate: (c) =>
        c.tools!.register([
          {
            name: 'slow',
            description: 'd',
            inputSchema: { type: 'object' },
            run: (_i, { signal }) =>
              new Promise((resolve) =>
                signal.addEventListener('abort', () => {
                  aborted = true
                  resolve({ content: [{ type: 'text', text: '停了' }], isError: true })
                })
              )
          },
          {
            name: 'boom',
            description: 'd',
            inputSchema: { type: 'object' },
            run: async () => {
              throw new Error('炸了')
            }
          }
        ])
    })
    rt.onMessage({ t: 'call', id: 910, plugin: 'p', method: CALL_TOOL, params: { name: 'slow', input: {} } })
    await tick()
    expect(res(910)).toBeUndefined()
    rt.onMessage({ t: 'cancel', id: 910 })
    await tick()
    expect(aborted).toBe(true)
    expect(res(910)).toMatchObject({ ok: true, value: { isError: true } })

    rt.onMessage({ t: 'call', id: 911, plugin: 'p', method: CALL_TOOL, params: { name: 'boom', input: {} } })
    await tick()
    expect(res(911)).toMatchObject({ ok: true, value: { isError: true, content: [{ type: 'text', text: '炸了' }] } })
  })

  it('激活失败的插件:它登记过的工具不留(call 回「没在运行」)', async () => {
    const { rt, res } = await boot(['tools'], {
      activate: (c) => {
        c.tools!.register([{ name: 'x', description: 'd', inputSchema: { type: 'object' }, run: async () => ({ content: [] }) }])
        throw new Error('activate 半路炸了')
      }
    })
    rt.onMessage({ t: 'call', id: 920, plugin: 'p', method: CALL_TOOL, params: { name: 'x' } })
    await tick()
    expect(res(920)).toMatchObject({ ok: false, error: expect.stringContaining('没在运行') })
  })
})

describe('秘书 chip', () => {
  it('ctx.actions 只在声明 ui.actions 时有;chips() 只发元数据,run 留在宿主;chip.run 只回 message / ask', async () => {
    let none: PluginContext | null = null
    await boot(['tools'], { activate: (c) => void (none = c) })
    expect((none as unknown as PluginContext).actions).toBeUndefined()

    const { rt, sent, res } = await boot(['ui.actions'], {
      activate: (c) => {
        c.actions!.chips([
          { id: 'play', label: '放点音乐', busyLabel: '放着呢…', run: async () => ({ message: '在放了', extra: 'x' }) as never },
          { id: 'bad', label: '没有 run' } as never
        ])
      }
    })
    const req = sent.find((m): m is Req => m.t === 'req' && m.method === 'actions.chips')
    expect(req?.params).toEqual({ chips: [{ id: 'play', label: '放点音乐', busyLabel: '放着呢…' }] })
    rt.onMessage({ t: 'call', id: 900, plugin: 'p', method: CALL_CHIP, params: { id: 'play' } })
    await tick()
    expect(res(900)).toMatchObject({ ok: true, value: { message: '在放了' } })
    rt.onMessage({ t: 'call', id: 901, plugin: 'p', method: CALL_CHIP, params: { id: 'bad' } })
    await tick()
    expect(res(901)).toMatchObject({ ok: false })
  })
})

describe('第 3 期:核心服务的 ctx', () => {
  it('llm / notify / inbox / evidence / prompt / events 按能力挂,调用变成对应的 req', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['llm.ask', 'notify', 'inbox.propose', 'evidence', 'prompt', 'events'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    await c.llm!.ask('问一句', { slot: 'scan', timeoutMs: 5 })
    c.notify!({ title: '提醒' })
    expect(await c.inbox!.propose([{ title: '候选' }])).toEqual({ added: 0, proposals: [] })
    c.evidence!.set([{ at: '2026-12-20T00:00:00Z', kind: 'msg', label: 'x' }])
    c.prompt!.set([{ slot: 'sources', lines: ['一行'] }])
    await tick()
    const reqs = sent.filter((m): m is Req => m.t === 'req').map((m) => [m.method, m.params])
    expect(reqs).toEqual([
      ['llm.ask', { prompt: '问一句', timeoutMs: 5, slot: 'scan' }],
      ['notify', { title: '提醒' }],
      ['inbox.propose', { drafts: [{ title: '候选' }] }],
      ['evidence.set', { items: [{ at: '2026-12-20T00:00:00Z', kind: 'msg', label: 'x' }] }],
      ['prompt.set', { fragments: [{ slot: 'sources', lines: ['一行'] }] }]
    ])
  })

  it('llm.ask / 工具结果里的图:Uint8Array / Buffer 在宿主这边换成 base64 字符串,字符串原样', async () => {
    let ctx: PluginContext | null = null
    const { rt, sent, res } = await boot(['llm.ask', 'tools'], {
      activate: (c) => {
        ctx = c
        c.tools!.register([
          { name: 'pic', description: 'd', inputSchema: { type: 'object' }, run: async () => ({ content: [{ type: 'text', text: 't' }, { type: 'image', data: new Uint8Array([1, 2, 3]) }] }) }
        ])
      }
    })
    const c = ctx as unknown as PluginContext
    void c.llm!.ask('看', { images: [{ data: Buffer.from('ab') }, { data: 'Y2Q=' }] })
    await tick()
    const ask = sent.find((m) => m.t === 'req' && m.method === 'llm.ask') as Req
    expect(ask.params).toEqual({ prompt: '看', images: [{ data: 'YWI=' }, { data: 'Y2Q=' }] })
    rt.onMessage({ t: 'call', id: 920, plugin: 'p', method: CALL_TOOL, params: { name: 'pic', input: {} } })
    await tick()
    expect(res(920)).toMatchObject({ ok: true, value: { content: [{ type: 'text', text: 't' }, { type: 'image', data: 'AQID' }] } })
  })

  it('没声明就没有', async () => {
    let ctx: PluginContext | null = null
    await boot(['tools'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    expect([c.llm, c.notify, c.inbox, c.evidence, c.prompt, c.events]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
  })

  it('events.on:app.focus 带载荷;tasks.changed 不带载荷且要 tasks.read;不认识的事件名当场抛;取消订阅后不再回调', async () => {
    let ctx: PluginContext | null = null
    const { rt } = await boot(['events'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    const got: unknown[] = []
    const off = c.events!.on('app.focus', (p) => got.push(p))
    expect(() => c.events!.on('tasks.changed', () => {})).toThrow('tasks.read')
    expect(() => c.events!.on('nope' as 'app.focus', () => {})).toThrow('没有这个事件')
    rt.onMessage({ t: 'event', plugin: 'p', name: 'app.focus', payload: { focused: true } })
    off()
    rt.onMessage({ t: 'event', plugin: 'p', name: 'app.focus', payload: { focused: false } })
    expect(got).toEqual([{ focused: true }])

    let c2: PluginContext | null = null
    const b2 = await boot(['events', 'tasks.read'], { activate: (x) => void (c2 = x) })
    const args: unknown[] = []
    ;(c2 as unknown as PluginContext).events!.on('tasks.changed', (p) => args.push(p))
    b2.rt.onMessage({ t: 'event', plugin: 'p', name: EVENT_TASKS_CHANGED, payload: VIEW('新') })
    expect(args).toEqual([undefined])
    expect((c2 as unknown as PluginContext).tasks!.snapshot().tasks[0]!.title).toBe('新')
  })
})

describe('第 3 期:jobs / onQuit', () => {
  it('jobs.register 只发元数据,run 留在宿主;job.run 按 id 找到并跑;没这条回错', async () => {
    const runs: string[] = []
    const { rt, sent, res } = await boot(['jobs'], {
      activate: (c) =>
        c.jobs!.register([
          { id: 'poll', name: '轮询', description: '每 5 分钟…', everyMin: 5, retryMin: 2, run: () => void runs.push('poll') },
          { id: 'daily', name: '日报', description: '每天…', dailyAt: '09:00', run: async () => void runs.push('daily') }
        ])
    })
    const reg = sent.find((m): m is Req => m.t === 'req' && m.method === 'jobs.register')
    expect(reg?.params).toEqual({
      jobs: [
        { id: 'poll', name: '轮询', description: '每 5 分钟…', everyMin: 5, retryMin: 2 },
        { id: 'daily', name: '日报', description: '每天…', dailyAt: '09:00' }
      ]
    })
    rt.onMessage({ t: 'call', id: 900, plugin: 'p', method: CALL_JOB, params: { id: 'daily' } })
    rt.onMessage({ t: 'call', id: 901, plugin: 'p', method: CALL_JOB, params: { id: 'gone' } })
    await tick()
    expect(runs).toEqual(['daily'])
    expect(res(900)).toMatchObject({ ok: true })
    expect(res(901)).toMatchObject({ ok: false, error: expect.stringContaining('gone') })
  })

  it('onQuit:只在第一条时告诉主进程;quit.run 逆序跑全部,一条抛了后面照跑、错误汇总回去', async () => {
    const order: string[] = []
    const { rt, sent, res } = await boot(['quitHook'], {
      activate: (c) => {
        c.onQuit!(() => void order.push('1'))
        c.onQuit!(() => {
          order.push('2')
          throw new Error('第二条坏了')
        })
        c.onQuit!(async () => void order.push('3'))
      }
    })
    expect(sent.filter((m) => m.t === 'req' && m.method === 'quit.register')).toHaveLength(1)
    rt.onMessage({ t: 'call', id: 910, plugin: 'p', method: CALL_QUIT, params: {} })
    await tick()
    expect(order).toEqual(['3', '2', '1'])
    expect(res(910)).toMatchObject({ ok: false, error: '第二条坏了' })
  })

  it('没声明 jobs / quitHook 就没有', async () => {
    let ctx: PluginContext | null = null
    await boot(['tools'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    expect([c.jobs, c.onQuit]).toEqual([undefined, undefined])
  })

  it('bashPolicy / askpass:只有 set 一个口子,原样发给主进程;没声明就没有', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['bash.policy', 'askpass.provider'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    expect(Object.keys(c.bashPolicy!)).toEqual(['set'])
    expect(Object.keys(c.askpass!)).toEqual(['set'])
    c.bashPolicy!.set({ redlines: [{ id: 'r', program: 'x.sh', reason: 'r' }] })
    c.askpass!.set([{ id: 's', program: 'x.sh', env: 'X_MFA', kind: 'mfa' }])
    await tick()
    const reqs = sent.filter((m): m is Req => m.t === 'req').map((m) => [m.method, m.params])
    expect(reqs).toEqual([
      ['bash.policy.set', { redlines: [{ id: 'r', program: 'x.sh', reason: 'r' }] }],
      ['askpass.set', { steps: [{ id: 's', program: 'x.sh', env: 'X_MFA', kind: 'mfa' }] }]
    ])
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (x) => void (bare = x) })
    const b = bare as unknown as PluginContext
    expect([b.bashPolicy, b.askpass]).toEqual([undefined, undefined])
  })

  it('mirror.sync:整批原样发给主进程,回包只取四个计数(缺的补 0);没声明就没有', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['tasks.mirror'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    const batch = { kind: 'acme-cal', label: 'Acme', items: [{ externalId: 'e1', title: '会' }] }
    expect(await c.mirror!.sync(batch)).toEqual({ added: 0, updated: 0, removed: 0, kept: 0 })
    const reqs = sent.filter((m): m is Req => m.t === 'req').map((m) => [m.method, m.params])
    expect(reqs).toEqual([['tasks.mirror.sync', batch]])
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (x) => void (bare = x) })
    expect((bare as unknown as PluginContext).mirror).toBeUndefined()
  })

  it('terminal.open:参数原样发给主进程;回包只认四种 reason,认不出当 failed;没声明就没有', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['terminal.open'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    // 假主进程回 null ⇒ 认不出 ⇒ failed / -1(插件那边的 await 不会拿到 undefined)
    expect(await c.terminal!.open({ claude: ['auth', 'login'], title: '登录' })).toEqual({ code: -1, reason: 'failed' })
    const reqs = sent.filter((m): m is Req => m.t === 'req').map((m) => [m.method, m.params])
    expect(reqs).toEqual([['terminal.open', { claude: ['auth', 'login'], title: '登录' }]])
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (x) => void (bare = x) })
    expect((bare as unknown as PluginContext).terminal).toBeUndefined()
  })

  it('accounts.register:只发元数据(函数留在宿主);account.run 按 id + op 分派,账号原样递给插件;没声明就没有', async () => {
    const seen: unknown[] = []
    let ctx: PluginContext | null = null
    const { rt, sent, res } = await boot(['account.provider'], {
      activate: (c) => {
        ctx = c
        c.accounts!.register([
          {
            id: 'lite',
            label: 'LiteLLM',
            kind: 'gateway',
            fetchCatalog: async (a) => (seen.push(a), [{ id: 'm1' }]),
            fetchUsage: async () => ({ spent: 1, limit: null, window: '1mo', resetAt: null })
          },
          { id: 'term', label: '终端', kind: 'subscription', login: { label: '登录', run: async () => ({ message: '好了' }) } }
        ])
      }
    })
    const reg = sent.find((m): m is Req => m.t === 'req' && m.method === 'account.providers.set')
    expect(reg?.params).toEqual({
      providers: [
        { id: 'lite', label: 'LiteLLM', kind: 'gateway', catalog: true, usage: true },
        { id: 'term', label: '终端', kind: 'subscription', catalog: false, usage: false, login: { label: '登录' } }
      ]
    })
    rt.onMessage({ t: 'call', id: 910, plugin: 'p', method: CALL_ACCOUNT, params: { id: 'lite', op: 'catalog', account: { baseUrl: 'https://gw', token: 'sk' } } })
    rt.onMessage({ t: 'call', id: 911, plugin: 'p', method: CALL_ACCOUNT, params: { id: 'term', op: 'login' } })
    rt.onMessage({ t: 'call', id: 912, plugin: 'p', method: CALL_ACCOUNT, params: { id: 'term', op: 'catalog', account: {} } })
    rt.onMessage({ t: 'call', id: 913, plugin: 'p', method: CALL_ACCOUNT, params: { id: 'gone', op: 'usage' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(seen).toEqual([{ baseUrl: 'https://gw', token: 'sk' }])
    expect(res(910)).toMatchObject({ ok: true, value: [{ id: 'm1' }] })
    expect(res(911)).toMatchObject({ ok: true, value: { message: '好了' } })
    expect(res(912)).toMatchObject({ ok: false, error: expect.stringContaining('不支持') })
    expect(res(913)).toMatchObject({ ok: false, error: expect.stringContaining('gone') })
    // 再登记一次是整份替换:旧的 id 跟着没了
    ;(ctx as unknown as PluginContext).accounts!.register([])
    rt.onMessage({ t: 'call', id: 914, plugin: 'p', method: CALL_ACCOUNT, params: { id: 'lite', op: 'usage', account: {} } })
    for (let i = 0; i < 5; i++) await tick()
    expect(res(914)).toMatchObject({ ok: false })
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (x) => void (bare = x) })
    expect((bare as unknown as PluginContext).accounts).toBeUndefined()
  })

  it('attention.onRun:attention.run 按名字分派,带原始条目 id;回 ok:false 原样回,抛错算失败,没登记的说没接', async () => {
    const seen: string[] = []
    const { rt, res } = await boot(['attention'], {
      activate: (c) => {
        c.attention!.onRun('ok', (id) => void seen.push(id))
        c.attention!.onRun('no', () => ({ ok: false, error: '不行' }))
        c.attention!.onRun('boom', async () => {
          throw new Error('炸了')
        })
        const off = c.attention!.onRun('gone', () => {})
        off()
      }
    })
    rt.onMessage({ t: 'call', id: 920, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'ok', item: 'a' } })
    rt.onMessage({ t: 'call', id: 921, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'no', item: 'a' } })
    rt.onMessage({ t: 'call', id: 922, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'boom', item: 'a' } })
    rt.onMessage({ t: 'call', id: 923, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'gone', item: 'a' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(seen).toEqual(['a'])
    expect(res(920)).toMatchObject({ ok: true, value: { ok: true } })
    expect(res(921)).toMatchObject({ ok: true, value: { ok: false, error: '不行' } })
    expect(res(922)).toMatchObject({ ok: false, error: expect.stringContaining('炸了') })
    expect(res(923)).toMatchObject({ ok: true, value: { ok: false, error: expect.stringContaining('onRun') } })
  })

  it('attention.onRun:butlerCan 读主进程递来的 can 表(表里没有 = false);回的 ask 原样带回,空白的不带', async () => {
    const asked: Array<[boolean, boolean, boolean]> = []
    const { rt, res } = await boot(['attention'], {
      activate: (c) => {
        c.attention!.onRun('probe', (_id, info) => {
          asked.push([info.butlerCan('Bash'), info.butlerCan('mcp__obs__note'), info.butlerCan('没给的')])
          return { ok: true, ask: '帮我查一下' }
        })
        c.attention!.onRun('blank', () => ({ ok: true, ask: '  ' }))
      }
    })
    rt.onMessage({ t: 'call', id: 930, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'probe', item: 'a', can: { Bash: false, mcp__obs__note: true } } })
    rt.onMessage({ t: 'call', id: 931, plugin: 'p', method: CALL_ATTENTION_RUN, params: { run: 'blank', item: 'a' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(asked).toEqual([[false, true, false]])
    expect(res(930)).toMatchObject({ ok: true, value: { ok: true, ask: '帮我查一下' } })
    expect(res(931)).toEqual(expect.objectContaining({ ok: true, value: { ok: true } }))
  })
})

describe('drafts', () => {
  it('ctx.drafts:add / list / markAnswered 走 req;onSend 登记 / 注销各发一次', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['drafts'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    await c.drafts!.add({ ref: 'm-1', text: '好的' })
    await c.drafts!.list()
    await c.drafts!.markAnswered(['r1'])
    const off = c.drafts!.onSend(async () => ({ ok: true }))
    off()
    off()
    for (let i = 0; i < 5; i++) await tick()
    const reqs = sent.filter((m): m is Req => m.t === 'req' && m.method.startsWith('drafts.')).map((m) => [m.method, m.params])
    expect(reqs).toEqual([
      ['drafts.add', { ref: 'm-1', text: '好的' }],
      ['drafts.list', {}],
      ['drafts.markAnswered', { ids: ['r1'] }],
      ['drafts.onSend', { on: true }],
      ['drafts.onSend', { on: false }]
    ])
  })

  it('★ drafts.send 交给 onSend:草稿 + 正文原样;回执只留 ok/where/hint;没登记 / 回 ok:false / 抛错各自说清', async () => {
    const got: Array<[string, string]> = []
    let n = 0
    const { rt, res } = await boot(['drafts'], {
      activate: (c) => {
        c.drafts!.onSend(async (d, text) => {
          got.push([d.id, text])
          n += 1
          if (n === 2) return { ok: false, error: '对方已退群' }
          if (n === 3) throw new Error('网断了')
          return { ok: true, where: '项目群', extra: 1 } as never
        })
      }
    })
    const draft = { id: 'r1', ref: 'm-1', to: '', thread: '', quote: '', text: '原稿', createdAt: '2026-12-20T10:00:00.000Z' }
    for (const id of [940, 941, 942]) {
      rt.onMessage({ t: 'call', id, plugin: 'p', method: CALL_DRAFT_SEND, params: { draft, text: '改过的' } })
      for (let i = 0; i < 5; i++) await tick()
    }
    expect(got).toEqual([
      ['r1', '改过的'],
      ['r1', '改过的'],
      ['r1', '改过的']
    ])
    expect(res(940)).toMatchObject({ ok: true, value: { ok: true, where: '项目群' } })
    expect((res(940) as { value: Record<string, unknown> }).value).not.toHaveProperty('extra')
    expect(res(941)).toMatchObject({ ok: true, value: { ok: false, error: '对方已退群' } })
    expect(res(942)).toMatchObject({ ok: false, error: expect.stringContaining('网断了') })
  })

  it('没登记 onSend:回「插件没接发送」', async () => {
    const { rt, res } = await boot(['drafts'], { activate: () => {} })
    rt.onMessage({ t: 'call', id: 950, plugin: 'p', method: CALL_DRAFT_SEND, params: { draft: {}, text: 'x' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(res(950)).toMatchObject({ ok: true, value: { ok: false, error: expect.stringContaining('onSend') } })
  })
})

describe('evidence 现拉 / 会中', () => {
  it('ctx.evidence.provide 登记 / 注销各发一次;meeting 原样发', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['evidence'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    const off = c.evidence!.provide(async () => ({}))
    off()
    off()
    c.evidence!.meeting({ topic: '周会' })
    c.evidence!.meeting(null)
    for (let i = 0; i < 5; i++) await tick()
    const reqs = sent.filter((m): m is Req => m.t === 'req' && m.method.startsWith('evidence.')).map((m) => [m.method, m.params])
    expect(reqs).toEqual([
      ['evidence.provide', { on: true }],
      ['evidence.provide', { on: false }],
      ['evidence.meeting', { state: { topic: '周会' } }],
      ['evidence.meeting', { state: null }]
    ])
  })

  it('★ evidence.provide 交给登记的函数(窗口原样);缺的字段补成空数组;没登记回空', async () => {
    const seen: Array<[string, string]> = []
    const { rt, res } = await boot(['evidence'], {
      activate: (c) => {
        c.evidence!.provide(async (from, to) => {
          seen.push([from, to])
          return { notes: [{ at: from, where: 'g', text: 't' }] }
        })
      }
    })
    rt.onMessage({ t: 'call', id: 960, plugin: 'p', method: CALL_EVIDENCE_PROVIDE, params: { from: 'F', to: 'T' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(seen).toEqual([['F', 'T']])
    expect(res(960)).toMatchObject({ ok: true, value: { items: [], notes: [{ at: 'F', where: 'g', text: 't' }] } })
    const other = await boot(['evidence'], { activate: () => {} })
    other.rt.onMessage({ t: 'call', id: 961, plugin: 'p', method: CALL_EVIDENCE_PROVIDE, params: { from: 'F', to: 'T' } })
    for (let i = 0; i < 5; i++) await tick()
    expect(other.res(961)).toMatchObject({ ok: true, value: { items: [], notes: [] } })
  })
})

describe('0.1.3 前台采样:foreground / evidence.imApps', () => {
  it('ctx.foreground 只在声明了 foreground 时有;provide 登记 / 注销各发一次;imApps 原样发', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['foreground', 'evidence'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    const off = c.foreground!.provide(async () => null)
    off()
    off()
    c.evidence!.imApps!([{ label: '某某 IM', names: ['某某'] }])
    for (let i = 0; i < 5; i++) await tick()
    const reqs = sent
      .filter((m): m is Req => m.t === 'req' && /^(foreground|evidence)\./.test(m.method))
      .map((m) => [m.method, m.params])
    expect(reqs).toEqual([
      ['foreground.provide', { on: true }],
      ['foreground.provide', { on: false }],
      ['evidence.imApps', { rules: [{ label: '某某 IM', names: ['某某'] }] }]
    ])
    let bare: PluginContext | null = null
    await boot(['evidence'], { activate: (c2) => void (bare = c2) })
    expect((bare as unknown as PluginContext).foreground).toBeUndefined()
  })

  it('★ 采样器来问 ⇒ 交给登记的函数,原样回(消毒在主进程);没登记 / 回 undefined 都是 null', async () => {
    const { rt, res } = await boot(['foreground'], {
      activate: (c) => {
        c.foreground!.provide(async () => ({ app: 'Chrome', tab: { status: 'ok', host: 'a.com', title: 't' } }))
      }
    })
    rt.onMessage({ t: 'call', id: 970, plugin: 'p', method: CALL_FOREGROUND, params: {} })
    for (let i = 0; i < 5; i++) await tick()
    expect(res(970)).toMatchObject({ ok: true, value: { app: 'Chrome', tab: { status: 'ok', host: 'a.com', title: 't' } } })
    const none = await boot(['foreground'], { activate: () => {} })
    none.rt.onMessage({ t: 'call', id: 971, plugin: 'p', method: CALL_FOREGROUND, params: {} })
    const undef = await boot(['foreground'], { activate: (c) => void c.foreground!.provide(async () => undefined as never) })
    undef.rt.onMessage({ t: 'call', id: 972, plugin: 'p', method: CALL_FOREGROUND, params: {} })
    for (let i = 0; i < 5; i++) await tick()
    expect(none.res(971)).toMatchObject({ ok: true, value: null })
    expect(undef.res(972)).toMatchObject({ ok: true, value: null })
  })
})

describe('memory.feedback', () => {
  it('ctx.memory.feedbackHints 走 req,回 text;回的不是字符串就当空串;没声明就没有', async () => {
    let ctx: PluginContext | null = null
    const { sent, answers } = await boot(['memory.feedback'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    answers['memory.feedbackHints'] = { text: '他留下了…' }
    expect(await c.memory!.feedbackHints()).toBe('他留下了…')
    answers['memory.feedbackHints'] = { text: 42 }
    expect(await c.memory!.feedbackHints()).toBe('')
    expect(sent.filter((m) => m.t === 'req' && m.method === 'memory.feedbackHints')).toHaveLength(2)
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (c2) => void (bare = c2) })
    expect((bare as unknown as PluginContext).memory).toBeUndefined()
  })
})

describe('usage.read / workcal.read / weather.read', () => {
  it('★ 各自按能力挂,走对应的 req,主进程回什么交什么;没声明就没有', async () => {
    let ctx: PluginContext | null = null
    const { sent, answers } = await boot(['usage.read', 'workcal.read', 'weather.read'], { activate: (c) => void (ctx = c) })
    const c = ctx as unknown as PluginContext
    answers['usage.get'] = { available: true, windows: [], fetchedAt: 1, receivedAt: 2, stale: false }
    answers['workcal.day'] = { date: '2026-12-21', workday: true, kind: 'work', source: 'official', spans: [] }
    answers['weather.today'] = { ok: false, reason: 'off' }
    expect(await c.usage!.get()).toEqual(answers['usage.get'])
    expect(await c.workcal!.day()).toEqual(answers['workcal.day'])
    await c.workcal!.day('2026-12-22')
    expect(await c.weather!.today()).toEqual({ ok: false, reason: 'off' })
    const reqs = sent.filter((m): m is Req => m.t === 'req' && ['usage.get', 'workcal.day', 'weather.today'].includes(m.method))
    expect(reqs.map((m) => [m.method, m.params])).toEqual([
      ['usage.get', null],
      ['workcal.day', {}],
      ['workcal.day', { date: '2026-12-22' }],
      ['weather.today', null]
    ])
    let bare: PluginContext | null = null
    await boot(['tools'], { activate: (c2) => void (bare = c2) })
    const b = bare as unknown as PluginContext
    expect([b.usage, b.workcal, b.weather]).toEqual([undefined, undefined, undefined])
  })
})

describe('tools.supersede', () => {
  it('ctx.tools.supersede 原样发', async () => {
    let ctx: PluginContext | null = null
    const { sent } = await boot(['tools'], { activate: (c) => void (ctx = c) })
    ;(ctx as unknown as PluginContext).tools!.supersede(['lark'], '自带')
    await tick()
    const reqs = sent.filter((m): m is Req => m.t === 'req' && m.method === 'tools.supersede').map((m) => m.params)
    expect(reqs).toEqual([{ names: ['lark'], reason: '自带' }])
  })
})

describe('ui.panel', () => {
  it('没声明就没有 ctx.panels;声明了能登记,主进程的调用转到面板', async () => {
    let c1: PluginContext | null = null
    await boot(['ui.cards'], { activate: (c) => void (c1 = c) })
    expect((c1 as unknown as PluginContext).panels).toBeUndefined()
    const { rt, sent, res } = await boot(['ui.panel'], {
      activate: (c) => c.panels!.register({ id: 'rel', title: '发布', glyph: '发', render: (p) => ({ id: 'x', title: p.project.name, blocks: [], buttons: [] }) })
    })
    expect(sent.find((m) => m.t === 'req' && m.method === 'panels.register')).toMatchObject({ params: { id: 'rel', title: '发布', glyph: '发' } })
    rt.onMessage({ t: 'call', id: 7, plugin: 'p', method: CALL_PANEL_RENDER, params: { panel: 'rel', instance: 'rel@pA', project: { id: 'pA', name: 'A' } } })
    await tick()
    expect(res(7)).toMatchObject({ ok: true, value: { card: { title: 'A' } } })
  })

  it('shutdown:面板先收(onClose),再跑 onDispose 和 deactivate,最后才 bye', async () => {
    const order: string[] = []
    const { rt, sent } = await boot(['ui.panel'], {
      activate: (c) => {
        c.panels!.register({ id: 'rel', title: '发布', glyph: '发', render: () => ({ id: 'x', title: '', blocks: [], buttons: [] }), onHide: () => void order.push('hide'), onClose: () => void order.push('close') })
        c.onDispose(() => void order.push('dispose'))
      },
      deactivate: () => void order.push('deactivate')
    })
    rt.onMessage({ t: 'call', id: 7, plugin: 'p', method: CALL_PANEL_SHOW, params: { panel: 'rel', instance: 'rel@pA', project: { id: 'pA', name: 'A' } } })
    await tick()
    rt.onMessage({ t: 'shutdown' })
    for (let i = 0; i < 20 && !sent.some((m) => m.t === 'bye'); i++) await tick()
    expect(order).toEqual(['hide', 'close', 'dispose', 'deactivate'])
    expect(sent.at(-1)).toEqual({ t: 'bye' })
  })
})

describe('0.1.6 agent.read', () => {
  it('按能力挂;进度按号送到发起的那一段;取消只发号,结束后不再送', async () => {
    let none!: PluginContext
    await boot(['llm.ask'], { activate: (c) => void (none = c) })
    expect(none.agent).toBeUndefined()

    let ctx!: PluginContext
    const { rt, sent, answers } = await boot(['agent.read'], { activate: (c) => void (ctx = c) })
    answers['agent.read'] = '结论'
    const reqs = (m: string): Array<Record<string, unknown>> => sent.filter((x): x is Req => x.t === 'req' && x.method === m).map((x) => x.params as Record<string, unknown>)
    const got: string[] = []
    const ac = new AbortController()
    const p = ctx.agent!.read({ projectId: 'a', prompt: '看', revs: ['x'], signal: ac.signal, onProgress: (t) => got.push(t) })
    const { run, ...rest } = reqs('agent.read')[0]!
    expect(rest).toEqual({ projectId: 'a', prompt: '看', revs: ['x'], timeoutMs: undefined })
    rt.onMessage({ t: 'event', plugin: 'p', name: EVENT_AGENT_PROGRESS, payload: { run, text: '看 a.ts' } })
    rt.onMessage({ t: 'event', plugin: 'p', name: EVENT_AGENT_PROGRESS, payload: { run: '别的', text: 'x' } })
    ac.abort()
    expect(reqs('agent.cancel')).toEqual([{ run }])
    expect(await p).toBe('结论')
    rt.onMessage({ t: 'event', plugin: 'p', name: EVENT_AGENT_PROGRESS, payload: { run, text: '晚到的' } })
    expect(got).toEqual(['看 a.ts'])
    await expect(ctx.agent!.read({ projectId: 'a', prompt: '看', signal: ac.signal })).rejects.toThrow('取消了')
    expect(reqs('agent.read')).toHaveLength(1)
  })
})
