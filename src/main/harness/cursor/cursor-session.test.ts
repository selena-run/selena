import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptItem } from '../../../shared/agent'
import type { SessionMcpOpener } from '../session-mcp'
import { cursorErrorText } from './cursor-session'
import { rig, type Rig } from './cursor-session.testutil'
import type { FakeTurn } from './host/fake-sdk.testutil'

let r: Rig
afterEach(() => r?.close())

const text = (t: string) => ({ type: 'text-delta', text: t })
const started = (callId: string, type: string, args: Record<string, unknown>) => ({ type: 'tool-call-started', callId, toolCall: { type, args } })
const completed = (callId: string, type: string, args: Record<string, unknown>, value: unknown = {}) => ({ type: 'tool-call-completed', callId, toolCall: { type, args, result: { status: 'success' as const, value } } })
const DIFF = '--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-旧\n+新\n'

describe('Grok Build 会话:一轮', () => {
  it('新开 → 说话 → 正文、用量、空闲都到,id 是自己起的', async () => {
    r = rig({
      script: (t) => {
        t.delta(text('你'))
        t.delta(text('好'))
        return { usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } }
      }
    })
    const threads: string[] = []
    const s = r.open({ model: 'composer-2' }, { onThread: (id) => void threads.push(id) })
    s.send('在吗')
    await r.idle()
    expect(r.sdk.sent).toEqual(['在吗'])
    expect(r.of('assistant-text').map((e) => e.text)).toEqual(['你好'])
    expect(r.of('usage').at(-1)).toMatchObject({ turnTokens: 105, sessionTokens: 105 })
    const id = r.of('session')[0].sessionId
    expect(id).toMatch(/^agent-/)
    expect(threads).toEqual([id])
    expect(s.resumeId?.()).toBe(id)
    expect(r.of('rewindPoint')).toHaveLength(1)
    expect(r.of('busy').map((e) => e.busy)).toEqual([true, false])
  })

  it('第二句用同一个 agent;模型、强度、方案模式跟着下一句走', async () => {
    const seen: unknown[] = []
    r = rig({
      models: [{ id: 'm1', parameters: [{ id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'high' }] }] }, { id: 'composer-2' }],
      script: (t) => void seen.push([t.opts.model, t.opts.mode])
    })
    const s = r.open({ model: 'composer-2' })
    s.send('一')
    await r.idle()
    await s.setModel('m1')
    await s.setEffort('high', false)
    await s.setMode('plan')
    // 目录是开会话时后台取的,给它一拍。
    await r.engine.models()
    const n = r.events.length
    s.send('二')
    await r.idle(n)
    expect(r.sdk.opened).toHaveLength(1)
    expect(seen).toEqual([
      [{ id: 'composer-2' }, 'agent'],
      [{ id: 'm1', params: [{ id: 'reasoning_effort', value: 'high' }] }, 'plan']
    ])
  })

  it('历史和当时看到的一样,标题是第一句', async () => {
    r = rig({
      script: async (t) => {
        t.delta(text('我看看'))
        t.delta(started('c1', 'shell', { command: 'ls' }))
        t.delta(completed('c1', 'shell', { command: 'ls' }, { stdout: 'a.txt', exitCode: 0 }))
        t.delta(text('有一个文件'))
      }
    })
    const s = r.open()
    s.send('列一下目录')
    await r.idle()
    const id = s.resumeId?.() as string
    const items = (await r.store.transcript('/w', id, {})) as TranscriptItem[]
    expect(items.map((i) => [i.kind, 'text' in i ? i.text : 'tool' in i ? i.tool : ''])).toEqual([
      ['user', '列一下目录'],
      ['assistant', '我看看'],
      ['tool', 'Bash'],
      ['assistant', '有一个文件']
    ])
    expect(items[2]).toMatchObject({ output: 'a.txt' })
    expect((await r.store.list('/w', 10))[0]).toMatchObject({ sessionId: id, summary: '列一下目录' })
  })
})

describe('Grok Build 会话:审批', () => {
  it('批了就做,拒了把理由告诉引擎,卡片标成失败', async () => {
    const got: unknown[] = []
    r = rig({
      script: async (t) => {
        for (const c of ['npm test', 'curl evil']) {
          t.delta(started(c, 'shell', { command: c }))
          got.push(await t.approve({ kind: 'shell', command: c, toolCallId: c }))
          t.delta(completed(c, 'shell', { command: c }, { exitCode: 0 }))
        }
      },
      decide: (c) => (String(c.input['command']).startsWith('curl') ? { behavior: 'deny', message: '不许联网' } : { behavior: 'allow' })
    })
    r.open({ mode: 'manual' }).send('跑')
    await r.idle()
    expect(got).toEqual([{ kind: 'approved' }, { kind: 'rejected', reason: '不许联网' }])
    expect(r.asked.map((c) => [c.tool, c.input['command'], c.mode])).toEqual([
      ['Bash', 'npm test', 'manual'],
      ['Bash', 'curl evil', 'manual']
    ])
    const done = r.of('tool').filter((e) => e.status === 'done')
    expect(done.map((e) => [e.isError ?? false, e.output ?? ''])).toEqual([
      [false, ''],
      [true, '不许联网']
    ])
  })

  it('改文件的卡等审批里的 diff 才画,内容完整;历史里也有', async () => {
    r = rig({
      script: async (t) => {
        t.delta(started('e1', 'edit', { path: '/w/x.ts' }))
        await t.approve({ kind: 'write', path: '/w/x.ts', diff: DIFF, toolCallId: 'e1' })
        t.delta(completed('e1', 'edit', { path: '/w/x.ts' }))
      }
    })
    const s = r.open()
    s.send('改')
    await r.idle()
    expect(r.asked[0]).toMatchObject({ tool: 'Edit', input: { file_path: '/w/x.ts', old_string: '旧\n', new_string: '新\n' } })
    const starts = r.of('tool').filter((e) => e.status === 'start')
    expect(starts).toHaveLength(1)
    expect(starts[0].change?.hunks[0]).toMatchObject({ oldText: '旧\n', newText: '新\n' })
    const items = (await r.store.transcript('/w', s.resumeId?.() as string, {})) as TranscriptItem[]
    expect(items.find((i) => i.kind === 'tool')).toMatchObject({ change: { hunks: [{ oldText: '旧\n', newText: '新\n' }] } })
  })

  it('在别的目录跑命令按「每次都问」走', async () => {
    r = rig({ script: async (t) => void (await t.approve({ kind: 'shell', command: 'ls', workingDirectory: '/etc' })) })
    r.open({ mode: 'edit' }).send('看')
    await r.idle()
    expect(r.asked[0]).toMatchObject({ mode: 'manual', foreignCwd: true })
  })

  it('项目路径是软链接:引擎给的是解开后的写法,不算别的目录', async () => {
    r = rig({ script: async (t) => void (await t.approve({ kind: 'shell', command: 'ls', workingDirectory: real })) })
    const real = join(r.dir, 'real')
    const link = join(r.dir, 'link')
    mkdirSync(real)
    symlinkSync(real, link)
    r.open({ mode: 'edit', cwd: link }).send('看')
    await r.idle()
    expect(r.asked[0]).toMatchObject({ mode: 'edit', foreignCwd: false })
  })

  it('改成了却没来问过:提醒一次;问过的、工作区外的、没改成的不提醒', async () => {
    const edit = async (t: FakeTurn, id: string, path: string, ask: boolean): Promise<void> => {
      t.delta(started(id, 'edit', { path }))
      if (ask) await t.approve({ kind: 'write', path, diff: '- 旧\n+ 新', toolCallId: id })
      // 完成事件里不一定还带着路径。
      t.delta(completed(id, 'edit', {}))
    }
    const told = () => r.of('notice').filter((e) => e.level === 'error' && /没有先来问过/.test(e.text)).map((e) => e.text)
    r = rig({
      script: async (t) => {
        await edit(t, 'a', '/w/a.ts', true)
        await edit(t, 'b', '/tmp/b.ts', false)
        t.delta(started('c', 'edit', { path: '/w/c.ts' }))
        t.delta({ type: 'tool-call-completed', callId: 'c', toolCall: { type: 'edit', args: {}, result: { status: 'error', error: { message: 'x' } } } })
        if (t.message !== '坏') return
        await edit(t, 'd', '/w/d.ts', false)
        await edit(t, 'e', '/w/e.ts', false)
      }
    })
    const s = r.open()
    s.send('好')
    await r.idle()
    expect(told()).toEqual([])
    const n = r.events.length
    s.send('坏')
    await r.idle(n)
    expect(told()).toHaveLength(1)
    expect(told()[0]).toContain('/w/d.ts')
  })

  it('认不出的请求:拒,不去问闸', async () => {
    let got: unknown
    r = rig({ script: async (t) => void (got = await t.approve({ kind: 'teleport' } as never)) })
    r.open().send('x')
    await r.idle()
    expect(got).toMatchObject({ kind: 'rejected' })
    expect(r.asked).toHaveLength(0)
  })

  it('Selena 自己挂的 MCP 在 bridge 上过闸,别的 MCP 在这里问', async () => {
    const mcp: SessionMcpOpener = async () => ({ servers: [{ key: 'selena', url: 'http://127.0.0.1:1/x', headers: { Authorization: 'Bearer t' } }], close: () => {} }) as never
    r = rig({
      script: async (t) => {
        await t.approve({ kind: 'mcp', serverName: 'selena', toolName: 'a', args: {} })
        await t.approve({ kind: 'mcp', serverName: 'other', toolName: 'b', args: { q: 1 } })
      }
    })
    r.open({}, { mcp }).send('x')
    await r.idle()
    expect(r.asked.map((c) => c.tool)).toEqual(['mcp__other__b'])
    expect(r.sdk.opened[0].opts['mcpServers']).toEqual({ selena: { type: 'http', url: 'http://127.0.0.1:1/x', headers: { Authorization: 'Bearer t' } } })
  })
})

describe('Grok Build 会话:停止、插话、续接', () => {
  it('停止:引擎那轮停下,挂着的审批立即有结论', async () => {
    let verdict: unknown
    r = rig({
      script: async (t) => {
        verdict = await t.approve({ kind: 'shell', command: 'sleep 99' })
        await t.cancelled
      },
      decide: (c) => new Promise((res) => c.signal?.addEventListener('abort', () => res({ behavior: 'deny', message: '停了' })))
    })
    const s = r.open()
    s.send('跑')
    await vi.waitFor(() => expect(r.asked).toHaveLength(1))
    await s.interrupt()
    await r.idle()
    expect(verdict).toMatchObject({ kind: 'rejected' })
    expect(r.of('notice').map((e) => e.text)).toContain('已停止。')
    expect(s.isAlive?.()).toBe(true)
  })

  it('还在开会话时就点停止:这一句不发出去', async () => {
    r = rig()
    const s = r.open()
    s.send('跑')
    await s.interrupt()
    await r.idle()
    expect(r.sdk.sent).toEqual([])
  })

  it('点停止时还没送到的话不发、说一声;停了以后再说的照发', async () => {
    let answer = (): void => {}
    r = rig({
      steer: () => new Promise((res) => (answer = () => res('revert_to_followup'))) as never,
      script: async (t) => void (t.message === '一' && (await t.cancelled))
    })
    const s = r.open()
    s.send('一')
    await vi.waitFor(() => expect(r.sdk.sent).toEqual(['一']))
    s.send('在路上的')
    s.send('带图的', [{ mediaType: 'image/png', dataBase64: 'AA' }])
    await new Promise((res) => setTimeout(res, 10))
    const stopping = s.interrupt()
    s.send('停了以后的')
    answer()
    await stopping
    await vi.waitFor(() => expect(r.sdk.sent).toHaveLength(2))
    await new Promise((res) => setTimeout(res, 20))
    expect(r.sdk.sent).toEqual(['一', '停了以后的'])
    expect(r.of('notice').filter((e) => /没有发出去/.test(e.text))).toHaveLength(1)
  })

  it('插话进得去就进这一轮;引擎不收就当下一句', async () => {
    let release = (): void => {}
    const steers: string[][] = []
    r = rig({
      steer: (t) => (t === '收' ? 'complete_delivered' : 'revert_to_followup'),
      script: async (t) => {
        if (t.message !== '一') return
        await new Promise<void>((res) => (release = res))
        steers.push([...t.steers])
      }
    })
    const s = r.open()
    s.send('一')
    await vi.waitFor(() => expect(r.sdk.sent).toEqual(['一']))
    s.send('收')
    s.send('不收')
    await vi.waitFor(async () => {
      const items = (await r.store.transcript('/w', s.resumeId?.() as string, {})) ?? []
      expect(items.filter((i) => i.kind === 'user')).toHaveLength(2)
    })
    await new Promise((res) => setTimeout(res, 20))
    release()
    await vi.waitFor(() => expect(r.sdk.sent).toEqual(['一', '不收']))
    expect(steers).toEqual([['收', '不收']])
  })

  it('接着聊走 resume;同一段先关再开要排队', async () => {
    r = rig()
    const a = r.open()
    a.send('一')
    await r.idle()
    const id = a.resumeId?.() as string
    a.end()
    const n = r.events.length
    const b = r.open({ resume: id })
    b.send('二')
    await r.idle(n)
    expect(r.sdk.opened.map((o) => o.how)).toEqual(['create', 'resume'])
    expect(r.sdk.closed).toEqual([id])
    expect(r.sdk.sent).toEqual(['一', '二'])
    expect(r.of('notice').filter((e) => e.level === 'error')).toEqual([])
  })

  it('SDK 那边找不到了:从头开始,并说一声', async () => {
    r = rig({
      onOpen: (how) => {
        if (how === 'resume') throw Object.assign(new Error('Agent not found'), { name: 'AgentNotFoundError', code: 'agent_not_found' })
      }
    })
    const s = r.open({ resume: 'agent-old' })
    s.send('还在吗')
    await r.idle()
    expect(r.sdk.sent).toEqual(['还在吗'])
    expect(r.of('notice').some((e) => /从头开始/.test(e.text))).toBe(true)
  })

  it('进程崩了:报一次、转空闲、这段会话算死', async () => {
    r = rig({ script: async (t) => t.cancelled as never })
    const s = r.open()
    s.send('跑')
    await vi.waitFor(() => expect(r.sdk.sent).toHaveLength(1))
    r.children[0].exit(1, null)
    await r.idle()
    expect(r.of('notice').filter((e) => e.level === 'error')).toHaveLength(1)
    expect(s.isAlive?.()).toBe(false)
    // 不会再来 end():票要自己还,不然下一个进程永远不会闲置退出。
    expect(r.tickets()).toBe(0)
  })

  it('进程没起来:说原因,不说成「意外退出」', async () => {
    r = rig({ loadError: 'GLIBC 太旧' })
    r.open().send('跑')
    await r.idle()
    const errors = r.of('notice').filter((e) => e.level === 'error').map((e) => e.text)
    expect(errors[0]).toMatch(/没能启动.*GLIBC 太旧/)
    expect(errors.join()).not.toContain('意外')
  })
})

describe('Grok Build 会话:系统提示、出错、压缩', () => {
  it('账号没开通系统提示:不带它重开,说明放在这句话前面;下一段不再撞', async () => {
    r = rig({ sendError: (_m, opts) => (opts['systemPrompt'] ? new Error('Custom system prompt is not enabled for this account.') : null) })
    const s = r.open({}, { systemAppend: '你在 Selena 里' })
    s.send('嗨')
    await r.idle()
    expect(r.sdk.sent).toHaveLength(1)
    expect(r.sdk.sent[0]).toMatch(/你在 Selena 里[\s\S]*嗨$/)
    expect(r.of('notice').filter((e) => e.level === 'error')).toEqual([])
    expect(r.of('rewindPoint')).toHaveLength(1)
    let n = r.events.length
    s.send('再来')
    await r.idle(n)
    expect(r.sdk.sent[1]).toBe('再来')
    const opens = r.sdk.opened.length
    n = r.events.length
    r.open({}, { systemAppend: '你在 Selena 里' }).send('第二段')
    await r.idle(n)
    expect(r.sdk.opened).toHaveLength(opens + 1)
    expect(r.sdk.sent[2]).toMatch(/你在 Selena 里[\s\S]*第二段$/)
  })

  it('没跑完的那一轮不算数:说明跟着下一句再带一次', async () => {
    r = rig({
      sendError: (_m, opts) => (opts['systemPrompt'] ? new Error('Custom system prompt is not enabled for this account.') : null),
      script: (t) => (t.message.endsWith('一') ? { status: 'error', error: { message: '断了' } } : undefined)
    })
    const s = r.open({}, { systemAppend: '你在 Selena 里' })
    for (const m of ['一', '二', '三']) {
      const n = r.events.length
      s.send(m)
      await r.idle(n)
    }
    expect(r.sdk.sent.map((m) => m.includes('你在 Selena 里'))).toEqual([true, true, false])
  })

  it.each([
    [{ message: 'x', code: 'AUTH_TOKEN_EXPIRED' }, false, /还没登录,或者登录过期/, true],
    [{ message: 'x', code: 'unauthenticated' }, false, /还没登录,或者登录过期/, true],
    [{ message: 'x', code: 'BAD_USER_API_KEY' }, true, /API key/, false],
    [{ message: 'x', code: 'PRO_USER_USAGE_LIMIT' }, false, /额度用完/, false],
    [{ message: 'x', code: 'resource_exhausted' }, false, /额度用完/, false],
    [{ message: '要升级', code: 'PRO_USER_ONLY' }, false, /套餐.*要升级/, false],
    [{ message: 'x', code: 'NETWORK_ERROR' }, false, /连不上/, false],
    [{ message: '别的', code: 'WHATEVER' }, false, /^别的$/, false]
  ])('跑到一半出错,只有 code:%j', (e, hasKey, text, login) => {
    const got = cursorErrorText(e, hasKey)
    expect(got.text).toMatch(text)
    expect(got.login).toBe(login)
  })

  it('没登录:说人话,并让界面给登录按钮;排着的话不硬发', async () => {
    r = rig({ sendError: () => Object.assign(new Error('unauthorized'), { name: 'AuthenticationError', status: 401 }) })
    const s = r.open()
    s.send('嗨')
    await r.idle()
    expect(r.of('auth-required')[0]).toMatchObject({ runtime: 'cursor' })
    expect(r.of('notice').find((e) => e.level === 'error')?.text).toContain('还没登录')
  })

  it('/compact:只发压缩,不留用户消息;没有的话不当一轮', async () => {
    r = rig({
      summarize: (t) => {
        t.delta({ type: 'summary-started' })
        t.delta({ type: 'summary-completed' })
      }
    })
    const s = r.open()
    s.send('/compact')
    await r.idle()
    expect(r.sdk.sent).toEqual([])
    const c = r.of('compacting')
    // 点下去报一次、引擎真开始再报一次:对外只有一次。
    expect(c.map((e) => e.active)).toEqual([true, false])
    expect(c.at(-1)).toMatchObject({ active: false, ok: true })
    expect(r.of('rewindPoint')).toHaveLength(0)
  })

  it('带图的话:图片送到;项目配置没读时说一声', async () => {
    let images = 0
    r = rig({ script: (t) => void (images = t.images) })
    r.open({}, { settings: { sources: ['user'], notice: '没读项目配置' }, disallowedTools: ['webSearch'] }).send('看图', [{ mediaType: 'image/png', dataBase64: 'AAAA' } as never])
    await r.idle()
    expect(images).toBe(1)
    expect(r.of('notice').map((e) => e.text)).toContain('没读项目配置')
    const opts = r.sdk.opened[0].opts
    expect((opts['local'] as Record<string, unknown>)['settingSources']).toEqual(['user'])
    expect(opts['disallowedTools']).toEqual(['webSearch'])
  })

  it('子代理:挂在 task 卡下面,里面的事一条条列出来', async () => {
    r = rig({
      script: (t) => {
        t.delta(started('k1', 'task', { description: '查一下', prompt: '查' }))
        t.delta({ type: 'tool-call-delta', callId: 'k1', taskUpdate: started('g1', 'grep', { pattern: 'foo' }) })
        t.delta({ type: 'tool-call-delta', callId: 'k1', taskUpdate: completed('g1', 'grep', { pattern: 'foo' }) })
        t.delta({ type: 'tool-call-delta', callId: 'k1', taskUpdate: text('找到了') })
        t.delta(completed('k1', 'task', { description: '查一下' }, { durationMs: 7 }))
      }
    })
    r.open().send('派')
    await r.idle()
    expect(r.of('subagent').map((e) => e.entry.kind)).toEqual(['tool', 'tool', 'text'])
    expect(r.of('subtask').map((e) => e.phase)).toEqual(['started', 'notification'])
    expect(r.of('subtask').at(-1)).toMatchObject({ status: 'completed', summary: '找到了', toolUses: 1, durationMs: 7 })
    expect(r.of('bg-tasks').at(-1)?.tasks).toEqual([])
  })
})
