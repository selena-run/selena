import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { serveHarnessNode, type NodeTransport } from './serve'
import type { NodeMsg } from '../transport'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from '../driver'
import type { Harness } from '../../../shared/harness'
import type { AgentMode, RawLogEntry } from '../../../shared/agent'
import type { PermissionRules } from '../../../shared/perm-rules'

// ─────────────────────────────────────────────────────────────────────────────
// serveHarnessNode —— 节点桥。这一组用**假 driver + 假 session** 把桥的每条职责钉死,
// 完全不需要 colima:桥本身不认识引擎,只认 driver.ts 的两个中立接口。
// ─────────────────────────────────────────────────────────────────────────────
//
// 最要紧的两组是「权限/提问的 fail-closed」和「多路复用按 runId 路由」——它们是 transport.ts
// 头里那两条安全不变式在节点侧的**唯一执行点**。桥错一点,就可能出现「VM 里那轮 agent 的危险
// 工具调用没等到人确认就放行了」,而这正是整个远程 harness 设计最不能破的地方。

const RUN = 'tab-1'
const RUN2 = 'tab-2'
const CID = 'c1'

/** 一个可控的假 session:记录每次调用,同步 getter 可由测试改写。 */
function makeFakeSession() {
  const calls: string[] = []
  // `mode` 初值刻意是 undefined(= driver 还没报告过工作方式):pushState 对没值的字段不推,
  // 所以首推那条 state 的形状和加这个 getter 之前逐字节相同。
  const state = {
    sessionId: null as string | null,
    effort: undefined as 'low' | 'high' | undefined,
    ultra: false,
    mode: undefined as AgentMode | undefined
  }
  let raw: RawLogEntry[] = []
  const session: AgentSession = {
    send: (prompt, images) => {
      calls.push(`send:${prompt}:${images ? images.length : 0}`)
    },
    interrupt: async () => {
      calls.push('interrupt')
    },
    setModel: async (m) => {
      calls.push(`setModel:${m ?? '(default)'}`)
    },
    setEffort: async (e, u) => {
      calls.push(`setEffort:${e}:${u}`)
      state.effort = e as 'low' | 'high'
      state.ultra = u
    },
    setMode: async (m) => {
      calls.push(`setMode:${m ?? '(default)'}`)
      state.mode = m
    },
    sessionId: () => state.sessionId,
    currentEffort: () => state.effort,
    currentUltra: () => state.ultra,
    currentMode: () => state.mode,
    getUsage: async () => ({ available: true, subscriptionType: 'team', windows: [] }),
    supportedModels: async () => [{ id: 'claude-opus-4-8', label: 'Opus' }] as never,
    rawLog: () => raw,
    rewind: async (id) => {
      calls.push(`rewind:${id}`)
      return { ok: true } as never
    },
    rewindPreview: async (id) => {
      calls.push(`rewindPreview:${id}`)
      return { files: [] } as never
    },
    fork: async (id, title, before) => {
      calls.push(`fork:${id}:${title ?? ''}${before ? ':before' : ''}`)
      return { sessionId: 'forked' } as never
    },
    end: () => {
      calls.push('end')
    }
  }
  return {
    session,
    calls,
    state,
    setRaw: (r: RawLogEntry[]) => {
      raw = r
    }
  }
}

/** 假 driver:捕获最后一次 createSession 的 config/handlers;可配置成抛错。 */
function makeFakeDriver(sessionFactory: () => AgentSession) {
  const seen: Array<{ config: SessionConfig; handlers: SessionHandlers }> = []
  let throwOnce = false
  const harness: Harness = { id: 'colima', name: 'colima', runtime: 'claude-code', location: 'remote' }
  const driver: HarnessDriver = {
    harness,
    capabilities: () => ({}) as never,
    createSession: (config, handlers) => {
      seen.push({ config, handlers })
      if (throwOnce) {
        throwOnce = false
        throw new Error('boom-create')
      }
      return sessionFactory()
    }
  }
  return {
    driver,
    seen,
    last: () => seen[seen.length - 1],
    failNextCreate: () => {
      throwOnce = true
    }
  }
}

function makeSink() {
  const sent: NodeMsg[] = []
  const transport: NodeTransport = { send: (m) => sent.push(m) }
  return { transport, sent, ofType: <T extends NodeMsg['t']>(t: T) => sent.filter((m) => m.t === t) as Array<Extract<NodeMsg, { t: T }>> }
}

const CREATE = (runId = RUN): unknown => ({ t: 'create', config: { cwd: '/w', runId } })

describe('serveHarnessNode · 会话生命周期', () => {
  it('create 转调 driver.createSession(带 config),并首推一次 state(sessionId=null)', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)

    node.handle(CREATE())
    expect(drv.seen).toHaveLength(1)
    expect(drv.last().config.runId).toBe(RUN)
    const states = sink.ofType('state')
    expect(states).toHaveLength(1)
    expect(states[0]).toEqual({ t: 'state', runId: RUN, sessionId: null, ultra: false })
  })

  it('create 撞到同名 runId = 重启:先 end 旧 session 再建新', () => {
    const first = makeFakeSession()
    const second = makeFakeSession()
    let n = 0
    const drv = makeFakeDriver(() => (n++ === 0 ? first.session : second.session))
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)

    node.handle(CREATE())
    node.handle(CREATE())
    expect(first.calls).toContain('end') // 旧的被拆
    expect(drv.seen).toHaveLength(2)
  })

  it('driver.createSession 抛错 → fatal,不留半个会话', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    drv.failNextCreate()
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)

    node.handle(CREATE())
    const fatals = sink.ofType('fatal')
    expect(fatals).toHaveLength(1)
    expect(fatals[0].error).toContain('boom-create')
    // 会话没建成:后续 send 应被静默丢(不抛)
    expect(() => node.handle({ t: 'send', runId: RUN, prompt: 'hi' })).not.toThrow()
    expect(fake.calls).not.toContain('send:hi:0')
  })

  it('end 拆会话:调 session.end,之后发给它的 send 被丢', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)

    node.handle(CREATE())
    node.handle({ t: 'end', runId: RUN })
    expect(fake.calls).toContain('end')
    node.handle({ t: 'send', runId: RUN, prompt: 'late' })
    expect(fake.calls).not.toContain('send:late:0')
  })
})

describe('serveHarnessNode · 回合输入与事件流', () => {
  it('send 转调 session.send(prompt, images),不产生 result', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'send', runId: RUN, prompt: 'hello', images: [{ mediaType: 'image/png', dataBase64: 'AA', id: 'i' }] })
    expect(fake.calls).toContain('send:hello:1')
    expect(sink.ofType('result')).toHaveLength(0)
  })

  it('session.onEvent → event NodeMsg;sessionId 变化时补推 state', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    fake.state.sessionId = 'sess-42' // SDK 报出了会话 id
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'hi' } as never)

    expect(sink.ofType('event')).toHaveLength(1)
    // 首推(sessionId:null)+ 这次变化推(sessionId:'sess-42')
    const states = sink.ofType('state')
    expect(states.map((s) => s.sessionId)).toEqual([null, 'sess-42'])
  })

  it('sessionId 没变时不重复推 state(缺席=别动缓存)', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'a' } as never)
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'b' } as never)
    // 只有首推那一次(两次事件都没改 sessionId/effort/ultra/mode)
    expect(sink.ofType('state')).toHaveLength(1)
  })

  // 远程会话里**模型自己**调 EnterPlanMode/ExitPlanMode 换工作方式时,节点侧 driver 只会悄悄
  // 改自己的 currentMode —— 不经 setMode、不发任何事件。它能传回控制面的唯一通路就是这次 diff
  // 推送;断了的话 composer 那个「工作方式」选择器会一直停在用户上次手动选的档上。
  it('模型自己换了工作方式 → 下一次事件把 state.mode 推回控制面(没再变就不重复推)', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()
    // 首推那条不带 mode:此刻 driver 还没报告过工作方式(undefined = 不报告,不推 undefined)。
    expect(sink.ofType('state')[0]).not.toHaveProperty('mode')

    fake.state.mode = 'plan' // ← 模型批了自己的 EnterPlanMode
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'hi' } as never)
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'still planning' } as never)

    const withMode = sink.ofType('state').filter((s) => s.mode !== undefined)
    expect(withMode).toHaveLength(1)
    expect(withMode[0].mode).toBe('plan')

    fake.state.mode = 'edit' // ← 用户批了 ExitPlanMode,SDK 转 acceptEdits
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'coding' } as never)
    expect(sink.ofType('state').filter((s) => s.mode !== undefined).map((s) => s.mode)).toEqual(['plan', 'edit'])
  })

  // 引擎进程死了,ws 还通着:控制面光看连接看不出来,只能靠这一格知道下一句该重建而不是续发。
  it('★ 会话死了 → 赶在 busy:false **前面**报 alive:false(控制面收到 busy:false 就可能立刻发下一句),只报一次', () => {
    const fake = makeFakeSession()
    let alive = true
    fake.session.isAlive = () => alive
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'hi' } as never)
    expect(sink.ofType('state').filter((s) => 'alive' in s), '活着时不带这一格').toEqual([])

    alive = false
    const from = sink.sent.length
    handlers.onEvent({ kind: 'busy', runId: RUN, busy: false, turnEnd: true } as never)
    handlers.onEvent({ kind: 'notice', runId: RUN, level: 'error', text: '死了' } as never)
    expect(sink.sent.slice(from).map((m) => (m.t === 'event' ? m.event.kind : m))).toEqual([
      { t: 'state', runId: RUN, alive: false },
      'busy',
      'notice'
    ])
  })

  // 闲着的时候死的(引擎升级了、登录换了、被别的会话带崩):一条事件都没有,没有上面那一趟可搭。
  it('★ 没有事件的死(onStateChange)→ 照样报 alive:false,只报一次', () => {
    const fake = makeFakeSession()
    let alive = true
    fake.session.isAlive = () => alive
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const from = sink.sent.length
    alive = false
    drv.last().handlers.onStateChange?.()
    drv.last().handlers.onStateChange?.()
    expect(sink.sent.slice(from)).toEqual([{ t: 'state', runId: RUN, alive: false }])
  })

  it('不报死活的 driver(没有 isAlive)→ 从不带 alive', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    fake.state.sessionId = 'sess-1'
    drv.last().handlers.onEvent({ kind: 'busy', runId: RUN, busy: false, turnEnd: true } as never)
    expect(sink.ofType('state')).toHaveLength(2)
    expect(sink.ofType('state').some((s) => 'alive' in s)).toBe(false)
  })

  // 引擎收摊是异步的:end 之后它还会补一条 busy:false。控制面这时可能已经用同一个 runId 重建了
  // (换账号、重新登录),而 state 只认 runId —— 旧的那份说「死了」会把新的判死,于是下一句又重建,没完没了。
  it('★ 被拆掉的旧会话迟到的收尾事件 → 不带出任何 state,不把同名重建的新会话判死', () => {
    const made: Array<{ ended: boolean }> = []
    const drv = makeFakeDriver(() => {
      const it = { ended: false }
      made.push(it)
      const { session } = makeFakeSession()
      return { ...session, isAlive: () => !it.ended, end: () => void (it.ended = true) }
    })
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    node.handle({ t: 'end', runId: RUN })
    node.handle(CREATE())
    expect(made.map((m) => m.ended)).toEqual([true, false])
    const states = sink.ofType('state').length

    drv.seen[0].handlers.onEvent({ kind: 'busy', runId: RUN, busy: false, turnEnd: true } as never)
    expect(sink.ofType('state')).toHaveLength(states)
    expect(sink.ofType('state').some((s) => 'alive' in s)).toBe(false)
  })

  it('send 抛错 → fatal', () => {
    const fake = makeFakeSession()
    fake.session.send = () => {
      throw new Error('boom-send')
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'send', runId: RUN, prompt: 'x' })
    const fatals = sink.ofType('fatal')
    expect(fatals).toHaveLength(1)
    expect(fatals[0].error).toContain('boom-send')
  })
})

describe('serveHarnessNode · 权限确认(fail-closed 是安全红线)', () => {
  it('requestPermission → permission-request 发出;permission-reply 到达即以该 decision 落定', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const p = handlers.requestPermission({ runId: RUN, requestId: 'r1', tool: 'Bash' } as never, ac.signal)
    expect(sink.ofType('permission-request')).toHaveLength(1)

    node.handle({ t: 'permission-reply', runId: RUN, requestId: 'r1', decision: { behavior: 'allow' } })
    await expect(p).resolves.toEqual({ behavior: 'allow' })
  })

  it('等待期间被 abort → 落定成 deny,绝不放行', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const p = handlers.requestPermission({ runId: RUN, requestId: 'r1', tool: 'Bash' } as never, ac.signal)
    ac.abort()
    await expect(p).resolves.toEqual({ behavior: 'deny', message: '已停止。' })
  })

  it('信号进来就已 abort → 直接 deny,连 permission-request 都不发', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    ac.abort()
    const p = handlers.requestPermission({ runId: RUN, requestId: 'r1', tool: 'Bash' } as never, ac.signal)
    await expect(p).resolves.toEqual({ behavior: 'deny', message: '已停止。' })
    expect(sink.ofType('permission-request')).toHaveLength(0)
  })

  it('reply 的 runId 对不上 → 丢弃,promise 不落定(不会跨会话串答复)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const p = handlers.requestPermission({ runId: RUN, requestId: 'r1', tool: 'Bash' } as never, ac.signal)
    node.handle({ t: 'permission-reply', runId: RUN2, requestId: 'r1', decision: { behavior: 'allow' } })

    let settled = false
    void p.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
  })
})

describe('serveHarnessNode · 澄清提问', () => {
  it('requestAnswer → answer-request;answer-reply 到达即落定', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const p = handlers.requestAnswer({ runId: RUN, requestId: 'q1', questions: [] } as never, ac.signal)
    expect(sink.ofType('answer-request')).toHaveLength(1)
    node.handle({ t: 'answer-reply', runId: RUN, requestId: 'q1', answer: { kind: 'answer', answers: { a: 'b' } } })
    await expect(p).resolves.toEqual({ kind: 'answer', answers: { a: 'b' } })
  })

  it('abort → 落定成 cancel(fail-closed)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const p = handlers.requestAnswer({ runId: RUN, requestId: 'q1', questions: [] } as never, ac.signal)
    ac.abort()
    await expect(p).resolves.toEqual({ kind: 'cancel' })
  })
})

describe('serveHarnessNode · sudo 密码请求(P2,N 注入器)', () => {
  it('requestAskpassPassword → askpass-request;askpass-reply 到达即落定', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const info = { runId: RUN, requestId: 'a1', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    const p = handlers.requestAskpassPassword?.(info as never, ac.signal)
    expect(sink.ofType('askpass-request')).toHaveLength(1)
    expect(sink.ofType('askpass-request')[0].info).toEqual(info)
    node.handle({ t: 'askpass-reply', runId: RUN, requestId: 'a1', password: 'hunter2' })
    await expect(p).resolves.toBe('hunter2')
  })

  it('用户取消(password:null)原样落定', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const info = { runId: RUN, requestId: 'a2', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    const p = handlers.requestAskpassPassword?.(info as never, ac.signal)
    node.handle({ t: 'askpass-reply', runId: RUN, requestId: 'a2', password: null })
    await expect(p).resolves.toBeNull()
  })

  it('abort → 落定成 null(fail-closed,等价于取消)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    const info = { runId: RUN, requestId: 'a3', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    const p = handlers.requestAskpassPassword?.(info as never, ac.signal)
    ac.abort()
    await expect(p).resolves.toBeNull()
  })

  it('信号进来就已 abort → 直接落 null,连 askpass-request 都不发', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    const ac = new AbortController()
    ac.abort()
    const info = { runId: RUN, requestId: 'a4', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    await expect(handlers.requestAskpassPassword?.(info as never, ac.signal)).resolves.toBeNull()
    expect(sink.ofType('askpass-request')).toHaveLength(0)
  })
})

describe('serveHarnessNode · 异步方法 → result(按 cid 配对)', () => {
  it('interrupt → 无值 result(ok:true)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'interrupt', runId: RUN, cid: CID })
    await Promise.resolve()
    expect(fake.calls).toContain('interrupt')
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('set-effort → result + 补推 state(effort/ultra 变了)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-effort', runId: RUN, cid: CID, effort: 'high', ultracode: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(fake.calls).toContain('setEffort:high:true')
    const states = sink.ofType('state')
    // 首推 + set-effort 成功后那次(带 effort:'high', ultra:true)
    const last = states[states.length - 1]
    expect(last.effort).toBe('high')
    expect(last.ultra).toBe(true)
  })

  it('rewind / fork / get-usage / supported-models → 带 value 的 result', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'rewind', runId: RUN, cid: 'a', userMessageId: 'u1' })
    node.handle({ t: 'fork', runId: RUN, cid: 'b', upToMessageId: 'u2', title: 'T' })
    node.handle({ t: 'get-usage', runId: RUN, cid: 'c' })
    node.handle({ t: 'supported-models', runId: RUN, cid: 'd' })
    await new Promise((r) => setTimeout(r, 0))

    const byCid = Object.fromEntries(sink.ofType('result').map((r) => [r.cid, r]))
    expect(byCid['a']).toMatchObject({ ok: true, value: { ok: true } })
    expect(byCid['b']).toMatchObject({ ok: true, value: { sessionId: 'forked' } })
    expect(byCid['c']).toMatchObject({ ok: true, value: { available: true } })
    expect(byCid['d']).toMatchObject({ ok: true, value: [{ id: 'claude-opus-4-8' }] })
  })

  it('fork 带 before ⇒ 原样转给 session.fork 第三个参数(✎ 改写重发切在原提问之前)', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    node.handle({ t: 'fork', runId: RUN, cid: 'b', upToMessageId: 'u2', title: 'T', before: true })
    node.handle({ t: 'fork', runId: RUN, cid: 'c', upToMessageId: 'u3' })
    await new Promise((r) => setTimeout(r, 0))
    expect(fake.calls).toContain('fork:u2:T:before')
    expect(fake.calls).toContain('fork:u3:')
  })

  // 名单是「同一份设置在本机和 VM 里表现必须一样」的载体:节点手里是 create 那一刻的快照,
  // 这条消息是唯一能让「用户加了一条永不允许」对**正在跑的**远程会话生效的路。
  it('set-perms → 转调 session.setPermissions(名单原样),回无值 result', async () => {
    const fake = makeFakeSession()
    const got: PermissionRules[] = []
    fake.session.setPermissions = (rules) => {
      got.push(rules)
      fake.calls.push('setPermissions')
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-perms', runId: RUN, cid: CID, permissions: { allow: ['Bash(*)'], deny: ['WebFetch'] } })
    await new Promise((r) => setTimeout(r, 0))
    expect(got).toEqual([{ allow: ['Bash(*)'], deny: ['WebFetch'] }])
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('session 没实现 setPermissions(可选方法)→ 仍回 ok:true,不当失败', async () => {
    // 默认的假 session 就没有这个方法 —— 正好是「本机 driver / 老节点」那一形状。
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-perms', runId: RUN, cid: CID, permissions: { allow: [], deny: ['WebFetch'] } })
    await new Promise((r) => setTimeout(r, 0))
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('★ set-fast → 转调 session.setFast(关也照传),回无值 result', async () => {
    const fake = makeFakeSession()
    const got: boolean[] = []
    fake.session.setFast = async (on) => {
      got.push(on)
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-fast', runId: RUN, cid: CID, fast: true })
    node.handle({ t: 'set-fast', runId: RUN, cid: 'c2', fast: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(got).toEqual([true, false])
    expect(sink.ofType('result')).toEqual([
      { t: 'result', cid: CID, ok: true },
      { t: 'result', cid: 'c2', ok: true }
    ])
  })

  // 桌面每一轮都带着这一格(关着就是 false),引擎没有这一档(Claude)时报失败 = 每句话弹一条提示。
  it('引擎没有快档(没实现 setFast)→ 仍回 ok:true,不当失败', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-fast', runId: RUN, cid: CID, fast: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  // P4(§6.5.3/§6.5.5):同 set-perms 的写法,`servers` 原样转给 session.setMcp——真正的
  // setMcpServers/toggleMcpServer 分支在 headless-query-driver 自己那份测试里钉(见
  // headless-gateway-mcp.test.ts),这里只管"转调对不对、参数传全没传全"。
  it('set-mcp(开)→ 转调 session.setMcp(id, true, {}, servers),回无值 result', async () => {
    const fake = makeFakeSession()
    const got: unknown[] = []
    fake.session.setMcp = async (id, enabled, allOverrides, wireServers) => {
      got.push({ id, enabled, allOverrides, wireServers })
      fake.calls.push('setMcp')
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    const servers = { pg: { name: 'Postgres', trustTier: 'readonly' as const, config: { type: 'stdio' as const, command: 'true', args: [], env: {} } } }
    node.handle({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: true, servers })
    await new Promise((r) => setTimeout(r, 0))
    expect(got).toEqual([{ id: 'pg', enabled: true, allOverrides: {}, wireServers: servers }])
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('set-mcp(关)→ 转调时 wireServers 是 undefined(信封里没带 servers)', async () => {
    const fake = makeFakeSession()
    const got: unknown[] = []
    fake.session.setMcp = async (id, enabled, allOverrides, wireServers) => {
      got.push({ id, enabled, allOverrides, wireServers })
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(got).toEqual([{ id: 'pg', enabled: false, allOverrides: {}, wireServers: undefined }])
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('session 没实现 setMcp(可选方法)→ 仍回 ok:true,不当失败', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'set-mcp', runId: RUN, cid: CID, id: 'pg', enabled: false })
    await new Promise((r) => setTimeout(r, 0))
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: true }])
  })

  it('异步方法打到不存在的会话 → result(ok:false, no such session)', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    // 没 create,直接 interrupt
    node.handle({ t: 'interrupt', runId: RUN, cid: CID })
    expect(sink.ofType('result')).toEqual([{ t: 'result', cid: CID, ok: false, error: `no such session: ${RUN}` }])
  })

  it('异步方法内部 reject → result(ok:false, 带 message)', async () => {
    const fake = makeFakeSession()
    fake.session.interrupt = async () => {
      throw new Error('boom-interrupt')
    }
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())

    node.handle({ t: 'interrupt', runId: RUN, cid: CID })
    await Promise.resolve()
    await Promise.resolve()
    const results = sink.ofType('result')
    expect(results[0]).toMatchObject({ cid: CID, ok: false })
    expect((results[0] as { error: string }).error).toContain('boom-interrupt')
  })
})

describe('serveHarnessNode · 多路复用与入站校验', () => {
  it('两段会话:事件与 permission-reply 各回各的 runId', async () => {
    const s1 = makeFakeSession()
    const s2 = makeFakeSession()
    let n = 0
    const drv = makeFakeDriver(() => (n++ === 0 ? s1.session : s2.session))
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)

    node.handle(CREATE(RUN))
    node.handle(CREATE(RUN2))
    const h1 = drv.seen[0].handlers
    const h2 = drv.seen[1].handlers

    const p2 = h2.requestPermission({ runId: RUN2, requestId: 'r', tool: 'Bash' } as never, new AbortController().signal)
    // 用 RUN 的 reply 去答 RUN2 的请求 —— 必须不生效
    node.handle({ t: 'permission-reply', runId: RUN, requestId: 'r', decision: { behavior: 'allow' } })
    let settled = false
    void p2.then(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false)
    // 正确的 runId 才落定
    node.handle({ t: 'permission-reply', runId: RUN2, requestId: 'r', decision: { behavior: 'allow' } })
    await expect(p2).resolves.toEqual({ behavior: 'allow' })

    h1.onEvent({ kind: 'assistant-text', runId: RUN, text: 'x' } as never)
    expect(sink.ofType('event').map((e) => (e.event as { runId: string }).runId)).toContain(RUN)
  })

  it('coerce 不过的入站(垃圾/未知 t)整条丢弃,不抛不发', () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    for (const junk of [null, 'x', 42, {}, { t: 'nope' }, { t: 'send' /* 缺 runId/prompt */ }]) {
      expect(() => node.handle(junk)).not.toThrow()
    }
    expect(sink.sent).toHaveLength(0)
  })

  it('dispose:所有会话被 end,所有挂起请求 fail-closed 落定', async () => {
    const fake = makeFakeSession()
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()
    const perm = handlers.requestPermission({ runId: RUN, requestId: 'r', tool: 'Bash' } as never, new AbortController().signal)
    const ans = handlers.requestAnswer({ runId: RUN, requestId: 'q', questions: [] } as never, new AbortController().signal)
    const askpass = handlers.requestAskpassPassword?.(
      { runId: RUN, requestId: 'a', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 } as never,
      new AbortController().signal
    )

    node.dispose()
    expect(fake.calls).toContain('end')
    await expect(perm).resolves.toEqual({ behavior: 'deny', message: '会话已结束。' })
    await expect(ans).resolves.toEqual({ kind: 'cancel' })
    await expect(askpass).resolves.toBeNull()
  })
})

describe('serveHarnessNode · raw-log 尾部去抖', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('一段事件风暴合并成一次 raw-log 快照推送', () => {
    const fake = makeFakeSession()
    fake.setRaw([{ ts: 1, json: '{}' }])
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()

    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'a' } as never)
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'b' } as never)
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'c' } as never)
    // 去抖窗口内:还没推
    expect(sink.ofType('raw-log')).toHaveLength(0)

    vi.advanceTimersByTime(1000) // > RAW_LOG_THROTTLE_MS
    const logs = sink.ofType('raw-log')
    expect(logs).toHaveLength(1)
    expect(logs[0].entries).toEqual([{ ts: 1, json: '{}' }])
  })

  it('会话在去抖窗口内被 end → 那次 raw-log 不再发', () => {
    const fake = makeFakeSession()
    fake.setRaw([{ ts: 1, json: '{}' }])
    const drv = makeFakeDriver(() => fake.session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle(CREATE())
    const { handlers } = drv.last()
    handlers.onEvent({ kind: 'assistant-text', runId: RUN, text: 'a' } as never)
    node.handle({ t: 'end', runId: RUN })

    vi.advanceTimersByTime(1000)
    expect(sink.ofType('raw-log')).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// requestHostExec —— 请控制面动手那条**反方向**的消息(2026-09-09 才有人看着)
// ─────────────────────────────────────────────────────────────────────────────
//
// ★ 这一组是变异测试逼出来的:把 `handlers.requestHostExec` 里那行 `...(request.sync === 'reuse' …)`
//   删掉,全仓 8500+ 条测试**一条都没红** —— 而症状是 agent 明确要了 `reuse`,到 wire 上就没了,
//   于是照旧全量 rsync + `--delete`,把她上一趟跑出来的结果文件清掉。
//   顺手把 `hostExec` 这个开关本身、以及 command/why/background 一起钉上:在这之前
//   `config.hostExec === true` 那整段分支在本文件里一条测试都没有。
describe('serveHarnessNode · requestHostExec', () => {
  /** 建一段**开了通道**的会话,返回节点拿到的 handlers + 发出去的帧。 */
  function open(): { handlers: SessionHandlers; frames: () => Array<Extract<NodeMsg, { t: 'host-exec-request' }>> } {
    const drv = makeFakeDriver(() => makeFakeSession().session)
    const sink = makeSink()
    const node = serveHarnessNode(drv.driver, sink.transport)
    node.handle({ t: 'create', config: { cwd: '/w', runId: RUN, hostExec: true } })
    return { handlers: drv.last().handlers, frames: () => sink.ofType('host-exec-request') }
  }

  it('控制面没开通道 → 连 handler 都不挂(agent 那侧就看不见 run_on_host)', () => {
    const drv = makeFakeDriver(() => makeFakeSession().session)
    const node = serveHarnessNode(drv.driver, makeSink().transport)
    node.handle(CREATE())
    expect(drv.last().handlers.requestHostExec).toBeUndefined()
    expect(drv.last().handlers.requestHostRunCtl).toBeUndefined()
  })

  it('开了通道 → 调一次就发一帧,runId 和 command 照原样带上', () => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'npm run e2e' }, new AbortController().signal)
    expect(frames()).toHaveLength(1)
    expect(frames()[0]).toMatchObject({ runId: RUN, command: 'npm run e2e' })
  })

  // ★ 变异测试钉出来的那一位。
  it('★ sync=reuse 进 wire', () => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'ls .selena-out', sync: 'reuse' }, new AbortController().signal)
    expect(frames()[0].sync).toBe('reuse')
  })

  // 缺席就该**连字段都不出现**(而不是补一个 'refresh'),理由同 remote-client.test.ts 那一段:
  // 显式塞进 wire 等于在这一层替她做了个她没做的决定,以后默认档一改这里就悄悄拧了。
  it.each([
    ['缺席', undefined],
    ['显式 refresh', 'refresh' as const]
  ])('%s → wire 上没有 sync 这个字段', (_why, sync) => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'true', ...(sync ? { sync } : {}) }, new AbortController().signal)
    expect('sync' in frames()[0]).toBe(false)
  })

  // 同一类"悄悄丢字段"的风险,一起钉住。
  it('why / background 也照样带上,而 background:false 不占字段', () => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'npm run dev', why: '本地跑不了', background: true }, new AbortController().signal)
    expect(frames()[0]).toMatchObject({ why: '本地跑不了', background: true })
    void handlers.requestHostExec?.({ command: 'true', background: false }, new AbortController().signal)
    expect('background' in frames()[1]).toBe(false)
  })

  it('回合已经停了 → 一帧都不发,直接落 timeout', async () => {
    const { handlers, frames } = open()
    const ac = new AbortController()
    ac.abort()
    const r = await handlers.requestHostExec?.({ command: 'true' }, ac.signal)
    expect(frames()).toHaveLength(0)
    expect(r).toMatchObject({ ok: false, error: 'timeout' })
  })

  // ★ 2026-10-10 补的,和 sync 那条是同一类失效:`artifacts` 在这里被漏掉过(连同
  //   transport.ts 的信封类型 + remote-client.ts 转给 runner 那两处),症状是 agent 点名要带
  //   回截图/报告,wire 上就没了这个字段,collectArtifacts 从未被调用,图片/文本静默消失。
  it('★ artifacts 进 wire', () => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'ls .selena-out', artifacts: ['.selena-out/*.png'] }, new AbortController().signal)
    expect(frames()[0].artifacts).toEqual(['.selena-out/*.png'])
  })

  it('不给 artifacts → wire 上没有这个字段(缺席 = 一个都不带)', () => {
    const { handlers, frames } = open()
    void handlers.requestHostExec?.({ command: 'true' }, new AbortController().signal)
    expect('artifacts' in frames()[0]).toBe(false)
  })
})
