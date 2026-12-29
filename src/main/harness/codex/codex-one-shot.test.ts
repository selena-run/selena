import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EngineChild } from '../engine-connection'
import { FakeChild } from '../fake-engine-child.testutil'
import { createCodexEngine, type CodexEngine } from './codex-engine'
import { codexAccountModels, codexSlotModel, CodexOneShotAbortError, CodexOneShotTurnError, createCodexOneShot, finalText, LEAN_BASE_INSTRUCTIONS, LEAN_CONFIG, ONE_SHOT_CONFIG } from './codex-one-shot'

type Responder = (params: Record<string, unknown>, n: number) => unknown

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
async function until(pred: () => boolean, n = 300): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (pred()) return
    await tick()
  }
  throw new Error('until: 条件一直没成立')
}

const engines: CodexEngine[] = []
afterEach(async () => {
  for (const e of engines.splice(0)) await e.dispose()
})

/** 缺省剧本:一条正文 + 用量 + completed。 */
function defaultScript(tid: string, c: FakeChild): void {
  c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
  c.send({ method: 'item/completed', params: { threadId: tid, turnId: 'U', item: { type: 'agentMessage', id: 'm', text: ' ok ', phase: null } } })
  c.send({ method: 'thread/tokenUsage/updated', params: { threadId: tid, turnId: 'U', tokenUsage: { total: { totalTokens: 1234 } } } })
  c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'completed', error: null, items: [] } } })
}

/**
 * 假 app-server。`script` 在 turn/start 回包之后按 thread 发通知(缺省 {@link defaultScript})。
 * thread/start 第 n 次回 thread `T<n>`。
 */
function rig(over: { responders?: Record<string, Responder>; script?: (tid: string, c: FakeChild, n: number) => void } = {}) {
  const children: FakeChild[] = []
  const counts: Record<string, number> = {}
  const script = over.script ?? defaultScript
  const responders: Record<string, Responder> = {
    initialize: () => ({ userAgent: 'fake' }),
    'thread/start': (_p, n) => ({ thread: { id: `T${n}` }, model: 'gpt-x' }),
    'turn/start': () => ({ turn: { id: 'U', status: 'inProgress' } }),
    'turn/interrupt': () => ({}),
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    ...over.responders
  }
  const engine = createCodexEngine({
    spawn: () => {
      const c = new FakeChild(7000 + children.length)
      children.push(c)
      c.on('line', (m: Record<string, unknown>) => {
        const method = m['method']
        if (typeof method !== 'string' || m['id'] === undefined) return
        const n = (counts[method] = (counts[method] ?? 0) + 1)
        const r = responders[method]
        if (!r) return
        const p = (m['params'] ?? {}) as Record<string, unknown>
        let out: unknown
        try {
          out = r(p, n)
        } catch (e) {
          c.send({ id: m['id'], error: { code: -32000, message: (e as Error).message } })
          return
        }
        if (out === 'hold') return
        c.send({ id: m['id'], result: out })
        if (method === 'turn/start') setImmediate(() => script(p['threadId'] as string, c, n))
      })
      return c as unknown as EngineChild
    },
    clientVersion: 't',
    idleMs: 1000,
    killGraceMs: 20
  })
  engines.push(engine)
  const c = (): FakeChild => children[children.length - 1] as FakeChild
  const sent = (method: string): Record<string, unknown>[] =>
    children.flatMap((ch) => ch.lines.filter((l) => l['method'] === method && l['id'] !== undefined)).map((l) => (l['params'] ?? {}) as Record<string, unknown>)
  return { engine, children, c, sent }
}

const failedTurn = (tid: string, c: FakeChild): void => {
  c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
  c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'failed', error: { message: 'Instructions are not valid', codexErrorInfo: 'badRequest', additionalDetails: null }, items: [] } } })
}

describe('codex-one-shot:一轮问答', () => {
  it('ephemeral + read-only + never + 关工具 + 精简提示;文字跟图片;schema → outputSchema;拿到正文和用量;收尾 unsubscribe', async () => {
    const r = rig()
    const ask = createCodexOneShot(r.engine)
    const schema = { type: 'object' }
    const out = await ask({ prompt: 'q', images: ['data:image/png;base64,AA'], cwd: '/u', model: 'gpt-mini', schema })
    expect(out).toEqual({ text: 'ok', tokens: 1234 })
    expect(r.sent('thread/start')[0]).toEqual({
      cwd: '/u',
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      config: { ...ONE_SHOT_CONFIG, ...LEAN_CONFIG },
      baseInstructions: LEAN_BASE_INSTRUCTIONS,
      model: 'gpt-mini'
    })
    expect(r.sent('turn/start')[0]).toEqual({
      threadId: 'T1',
      input: [
        { type: 'text', text: 'q', text_elements: [] },
        { type: 'image', url: 'data:image/png;base64,AA' }
      ],
      // 写死字面量:换成 minimal 之前要先核订阅模型收不收(见 ONE_SHOT_EFFORT 的注释)。
      effort: 'low',
      outputSchema: schema
    })
    await until(() => r.sent('thread/unsubscribe').length === 1)
    expect(r.sent('thread/unsubscribe')[0]).toEqual({ threadId: 'T1' })
  })

  it('只认 agentMessage(别的 item 带 text 也不算正文);收尾撤掉监听,只撤一次', async () => {
    const r = rig({ script: (tid, c) => {
      c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
      c.send({ method: 'item/completed', params: { threadId: tid, turnId: 'U', item: { type: 'agentMessage', id: 'm', text: 'answer', phase: null } } })
      c.send({ method: 'item/completed', params: { threadId: tid, turnId: 'U', item: { type: 'reasoning', id: 'r', text: 'hmm', summary: [], content: [] } } })
      c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'completed', error: null, items: [] } } })
    } })
    let detached = 0
    const attach = r.engine.attach.bind(r.engine)
    r.engine.attach = (tid, sink) => {
      const off = attach(tid, sink)
      return () => {
        detached++
        off()
      }
    }
    expect((await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' })).text).toBe('answer')
    expect(detached).toBe(1)
  })

  it('不传 model / schema 就不带这两个键', async () => {
    const r = rig()
    await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' })
    expect(r.sent('thread/start')[0]).not.toHaveProperty('model')
    expect(r.sent('turn/start')[0]).not.toHaveProperty('outputSchema')
  })

  it('最终回答:有 final_answer 只拼它们;没有就取最后一条', () => {
    const m = (text: string, phase: string | null) => ({ type: 'agentMessage', id: text, text, phase }) as never
    expect(finalText([m('thinking aloud', 'commentary'), m('A', 'final_answer'), m('B', 'final_answer')])).toBe('A\nB')
    expect(finalText([m('first', null), m(' last ', null)])).toBe('last')
    expect(finalText([])).toBe('')
  })

  it('审批类服务端请求一律回错误(不批)', async () => {
    let reply: Record<string, unknown> | undefined
    const r = rig({
      script: (tid, c) => {
        c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
        c.send({ id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: tid, turnId: 'U', itemId: 'x', command: 'ls' } })
        void c.next((l) => l['id'] === 99 && !('method' in l)).then((l) => {
          reply = l
          c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'completed', error: null, items: [] } } })
        })
      }
    })
    await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' })
    expect(reply?.['error']).toBeTruthy()
    expect(reply).not.toHaveProperty('result')
  })
})

describe('codex-one-shot:精简提示失败时退回', () => {
  it('带精简提示的一轮失败 → 不带再试;成功后这个引擎不再带', async () => {
    const r = rig({ script: (tid, c, n) => (n === 1 ? failedTurn(tid, c) : defaultScript(tid, c)) })
    const ask = createCodexOneShot(r.engine)
    expect((await ask({ prompt: 'q', cwd: '/u' })).text).toBe('ok')
    expect(r.sent('thread/start').map((p) => 'baseInstructions' in p)).toEqual([true, false])
    expect(ask.lean).toBe(false)
    await ask({ prompt: 'q2', cwd: '/u' })
    expect(r.sent('thread/start').map((p) => 'baseInstructions' in p)).toEqual([true, false, false])
  })

  it('thread/start 带精简提示被拒(RPC 错)也退回', async () => {
    const r = rig({
      responders: {
        'thread/start': (p, n) => {
          if (p['baseInstructions']) throw new Error('bad instructions')
          return { thread: { id: `T${n}` } }
        }
      }
    })
    const ask = createCodexOneShot(r.engine)
    expect((await ask({ prompt: 'q', cwd: '/u' })).text).toBe('ok')
    expect(ask.lean).toBe(false)
  })

  it('不带也失败 → 不是提示的锅:照抛(人话 + 原文),下次仍带精简提示', async () => {
    const r = rig({ script: failedTurn })
    const ask = createCodexOneShot(r.engine)
    const err = await ask({ prompt: 'q', cwd: '/u' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CodexOneShotTurnError)
    expect((err as CodexOneShotTurnError).detail).toBe('Instructions are not valid')
    expect((err as Error).message).not.toBe('')
    expect(r.sent('thread/start')).toHaveLength(2)
    expect(ask.lean).toBe(true)
  })

  it('turn 没带 error 时用最后一条不再重试的 error 通知;willRetry 的不算', async () => {
    const r = rig({
      script: (tid, c) => {
        c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
        c.send({ method: 'error', params: { threadId: tid, turnId: 'U', willRetry: false, error: { message: 'real cause', codexErrorInfo: null, additionalDetails: null } } })
        c.send({ method: 'error', params: { threadId: tid, turnId: 'U', willRetry: true, error: { message: 'transient', codexErrorInfo: null, additionalDetails: null } } })
        c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'failed', error: null, items: [] } } })
      }
    })
    const err = await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' }).catch((e: unknown) => e)
    expect((err as CodexOneShotTurnError).detail).toBe('real cause')
  })
})

describe('codex-one-shot:小活用轻量模型(12-23)', () => {
  const LUNA = { id: 'luna', model: 'luna', hidden: false, isDefault: false, description: 'Fast and affordable model for easier tasks.', supportedReasoningEfforts: [] }
  const signedIn = (type: string): Record<string, Responder> => ({ 'account/read': () => ({ account: { type } }), 'model/list': () => ({ data: [LUNA] }) })
  const models = (r: ReturnType<typeof rig>): unknown[] => r.sent('thread/start').map((p) => p['model'])

  it('订阅登录 + light:换成目录里的轻量模型;没要 light / 指定了模型的不换', async () => {
    const r = rig({ responders: signedIn('chatgpt') })
    const ask = createCodexOneShot(r.engine)
    await ask({ prompt: 'q', cwd: '/u', light: true })
    await ask({ prompt: 'q', cwd: '/u' })
    await ask({ prompt: 'q', cwd: '/u', light: true, model: 'mine' })
    expect(models(r)).toEqual(['luna', undefined, 'mine'])
  })

  it('API key 登录:不换(不知道那边有没有这个模型)', async () => {
    const r = rig({ responders: signedIn('apiKey') })
    await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', light: true })
    expect(models(r)).toEqual([undefined])
    expect(r.sent('model/list')).toHaveLength(0)
  })

  it('轻量那一次失败:和精简提示、多关的功能一起退回,不带模型再试', async () => {
    const r = rig({ responders: signedIn('chatgpt'), script: (tid, c, n) => (n === 1 ? failedTurn(tid, c) : defaultScript(tid, c)) })
    expect((await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', light: true })).text).toBe('ok')
    expect(models(r)).toEqual(['luna', undefined])
    expect(r.sent('thread/start')[1]?.['config']).toEqual({ ...ONE_SHOT_CONFIG })
  })

  it('挑模型的那一下超时了:按超时算,不再开线程', async () => {
    const r = rig({ responders: { 'account/read': () => 'hold' } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const p = createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', light: true, timeoutMs: 1000 }).catch((e: unknown) => e)
      await until(() => r.sent('account/read').length > 0)
      vi.advanceTimersByTime(3_500)
      expect(await p).toBeInstanceOf(CodexOneShotAbortError)
      expect(r.sent('thread/start')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('codex-one-shot:超时 / 取消 / 进程没了', () => {
  it('turn/started 之前超时:先拒,turn/started 到了再 interrupt;不重试', async () => {
    let fire: (() => void) | undefined
    const r = rig({ script: (tid, c) => (fire = () => c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })) })
    const p = createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', timeoutMs: 30 })
    await expect(p).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    expect(r.sent('thread/start')).toHaveLength(1)
    // 还挂着等 turn/started:没 unsubscribe
    expect(r.sent('thread/unsubscribe')).toHaveLength(0)
    fire?.()
    await until(() => r.sent('turn/interrupt').length === 1)
    expect(r.sent('turn/interrupt')[0]).toEqual({ threadId: 'T1', turnId: 'U' })
    expect(r.sent('thread/unsubscribe')).toHaveLength(0)
    r.c().send({ method: 'turn/completed', params: { threadId: 'T1', turn: { id: 'U', status: 'interrupted', error: null, items: [] } } })
    await until(() => r.sent('thread/unsubscribe').length === 1)
  })

  it('turn/start 被自己中止(拿不到回包):interrupt 用 turn/started 里的 id', async () => {
    let fire: (() => void) | undefined
    const r = rig({
      responders: { 'turn/start': (p) => {
        fire = () => r.c().send({ method: 'turn/started', params: { threadId: p['threadId'], turn: { id: 'U9' } } })
        return 'hold'
      } }
    })
    await expect(createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', timeoutMs: 30 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    fire?.()
    await until(() => r.sent('turn/interrupt').length === 1)
    expect(r.sent('turn/interrupt')[0]).toEqual({ threadId: 'T1', turnId: 'U9' })
  })

  it('一直等不到 turn/started:兜底超时后照样收尾;进程没了也收尾', async () => {
    const r = rig({ script: () => {} })
    await expect(createCodexOneShot(r.engine, { lingerMs: 20 })({ prompt: 'q', cwd: '/u', timeoutMs: 20 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(r.sent('thread/unsubscribe')).toHaveLength(0)
    await new Promise((res) => setTimeout(res, 40))
    expect(r.sent('thread/unsubscribe')).toHaveLength(1)

    const r2 = rig({ script: () => {} })
    let held = 0
    const acquire = r2.engine.acquire.bind(r2.engine)
    r2.engine.acquire = () => {
      held++
      const rel = acquire()
      return () => {
        held--
        rel()
      }
    }
    await expect(createCodexOneShot(r2.engine)({ prompt: 'q', cwd: '/u', timeoutMs: 20 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(held).toBe(1) // 还挂着等 turn/started
    r2.c().exit(1, null)
    await until(() => held === 0)
  })

  it('turn/started 之后被取消:立刻 interrupt', async () => {
    const r = rig({ script: (tid, c) => c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } }) })
    const ac = new AbortController()
    const p = createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', signal: ac.signal })
    await until(() => r.sent('turn/start').length === 1)
    await tick()
    await tick()
    ac.abort()
    await expect(p).rejects.toBeInstanceOf(CodexOneShotAbortError)
    await until(() => r.sent('turn/interrupt').length === 1)
  })

  it('thread/start 还在飞时超时 → AbortError(不是 RPC 错,也不重试)', async () => {
    const r = rig({ responders: { 'thread/start': () => 'hold' } })
    const ask = createCodexOneShot(r.engine)
    await expect(ask({ prompt: 'q', cwd: '/u', timeoutMs: 30 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(r.sent('thread/start')).toHaveLength(1)
    expect(ask.lean).toBe(true)
  })

  it('已经取消的 signal:一个请求都不发', async () => {
    const r = rig()
    const ac = new AbortController()
    ac.abort()
    await expect(createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', signal: ac.signal })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(r.children).toHaveLength(0)
  })

  it('回合中途进程没了:抛(不重试),不挂住', async () => {
    const r = rig({ script: (tid, c) => {
      c.send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'U' } } })
      setImmediate(() => c.exit(1, null))
    } })
    const err = await createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(CodexOneShotTurnError)
    expect(String(err)).toContain('codex 进程退出')
    expect(r.sent('thread/start')).toHaveLength(1)
    // 进程没了就不 unsubscribe(不然会为这一个请求再拉起一个 codex)
    await new Promise((res) => setTimeout(res, 20))
    expect(r.children).toHaveLength(1)
  })

  it('timeoutMs 0:直接超时,一个进程都不起', async () => {
    const r = rig()
    await expect(createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', timeoutMs: 0 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    expect(r.children).toHaveLength(0)
  })

  it('turn/started 没带 id:interrupt 用 turn/start 回包里的 id;两边都没有就不发', async () => {
    const r = rig({ script: (tid, c) => c.send({ method: 'turn/started', params: { threadId: tid, turn: {} } }) })
    const ac = new AbortController()
    const p = createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u', signal: ac.signal })
    await until(() => r.sent('turn/start').length === 1)
    await tick()
    await tick()
    ac.abort()
    await expect(p).rejects.toBeInstanceOf(CodexOneShotAbortError)
    await until(() => r.sent('turn/interrupt').length === 1)
    expect(r.sent('turn/interrupt')[0]).toEqual({ threadId: 'T1', turnId: 'U' })

    let fire: (() => void) | undefined
    const r2 = rig({ responders: { 'turn/start': (q) => {
      fire = () => r2.c().send({ method: 'turn/started', params: { threadId: q['threadId'], turn: {} } })
      return 'hold'
    } } })
    await expect(createCodexOneShot(r2.engine, { lingerMs: 30 })({ prompt: 'q', cwd: '/u', timeoutMs: 20 })).rejects.toBeInstanceOf(CodexOneShotAbortError)
    fire?.()
    await new Promise((res) => setTimeout(res, 60))
    expect(r2.sent('thread/unsubscribe')).toHaveLength(1)
    expect(r2.sent('turn/interrupt')).toHaveLength(0)
  })

  it('被中断的一轮(interrupted)→ AbortError', async () => {
    const r = rig({ script: (tid, c) => c.send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'U', status: 'interrupted', error: null, items: [] } } }) })
    await expect(createCodexOneShot(r.engine)({ prompt: 'q', cwd: '/u' })).rejects.toBeInstanceOf(CodexOneShotAbortError)
  })
})

describe('codexSlotModel:一次性问答用哪个模型', () => {
  const openai = (models: Record<string, string>) => ({ protocol: 'openai' as const, models })
  it('只认引擎自己钉的 openai 账号里明写的那一格;去空白', () => {
    expect(codexSlotModel(openai({ classify: ' gpt-mini ' }), 'classify')).toBe('gpt-mini')
    expect(codexSlotModel(openai({ butler: 'gpt-x' }), 'classify')).toBeUndefined()
    expect(codexSlotModel(openai({ classify: '  ' }), 'classify')).toBeUndefined()
  })
  it('没账号 / anthropic 账号:不传(不拿 Claude 命名空间的名字给 Codex)', () => {
    expect(codexSlotModel(undefined, 'classify')).toBeUndefined()
    expect(codexSlotModel({ protocol: 'anthropic', models: { classify: 'claude-haiku' } }, 'classify')).toBeUndefined()
  })
  it('待办排期没配跟秘书;配了用自己的', () => {
    expect(codexSlotModel(openai({ butler: 'gpt-b' }), 'schedule')).toBe('gpt-b')
    expect(codexSlotModel(openai({ butler: 'gpt-b', schedule: 'gpt-s' }), 'schedule')).toBe('gpt-s')
    expect(codexSlotModel(openai({ butler: ' ' }), 'schedule')).toBeUndefined()
  })
})

describe('codexAccountModels:网关账号的模型单子由账号说了算', () => {
  const gw = (models: Record<string, string>, items?: string[]) => ({
    protocol: 'openai' as const,
    kind: 'gateway' as const,
    models,
    ...(items ? { modelCatalog: { fetchedAt: 1, items: items.map((id) => ({ id })) } } : {})
  })
  it('拉过目录:默认 + 目录全部(去重)', () => {
    const r = codexAccountModels(gw({ main: 'm1' }, ['m1', 'm2', 'm2']))
    expect(r?.map((m) => m.id)).toEqual(['', 'm1', 'm2'])
    expect(r?.[0]?.desc).toContain('m1')
  })
  it('没拉过目录:默认 + 各格明写的(去空白、去重、空格子不算)', () => {
    expect(codexAccountModels(gw({ main: ' m1 ', butler: 'm1', classify: 'm3', reply: '  ' }))?.map((m) => m.id)).toEqual(['', 'm1', 'm3'])
    expect(codexAccountModels(gw({}))?.map((m) => m.id)).toEqual([''])
  })
  it('订阅账号 / anthropic 网关 / 没账号:不管(照问 model/list)', () => {
    expect(codexAccountModels({ protocol: 'openai', kind: 'subscription', models: { main: 'x' } })).toBeNull()
    expect(codexAccountModels({ protocol: 'anthropic', kind: 'gateway', models: { main: 'x' } })).toBeNull()
    expect(codexAccountModels(undefined)).toBeNull()
  })
})
