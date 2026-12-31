import { afterEach, describe, expect, it } from 'vitest'
import type { AgentEvent, AgentMode } from '../../../shared/agent'
import type { ApprovalBroker, BrokerCall, BrokerOutcome } from '../../approval-broker'
import type { SessionConfig, SessionHandlers } from '../driver'
import type { EngineChild } from '../engine-connection'
import { FakeChild } from '../fake-engine-child.testutil'
import { createAcpEngine, type AcpEngine } from './acp-engine'
import { CODEX_ACP_PROFILE, type AcpProfile } from './acp-profile'
import type { SessionMcp, SessionMcpAuthorize, SessionMcpOpener } from '../session-mcp'
import { createAcpSession } from './acp-session'

type Responder = (params: Record<string, unknown>) => unknown | { __error: { code: number; message: string; data?: unknown } } | 'hold'

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
async function until(pred: () => boolean, n = 300): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (pred()) return
    await tick()
  }
  throw new Error('until: 条件一直没成立')
}

const engines: AcpEngine[] = []
afterEach(async () => {
  for (const e of engines.splice(0)) await e.dispose()
})

const CONFIG_OPTS = (collab = 'default', model = 'm-a') => [
  { id: 'mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'read-only' }, { value: 'auto' }] },
  { id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'm-a', name: 'A' }, { group: 'g', options: [{ value: 'm-b', name: 'B', description: 'bee' }] }] },
  { id: 'collaboration_mode', category: 'collaboration_mode', type: 'select', currentValue: collab, options: [{ value: 'default' }, { value: 'plan' }] }
]

const NEW_SESSION = {
  sessionId: 'S1',
  modes: { currentModeId: 'auto', availableModes: [{ id: 'read-only' }, { id: 'auto' }, { id: 'full-access' }] },
  configOptions: CONFIG_OPTS()
}

function rig(
  over: {
    config?: Partial<SessionConfig>
    profile?: Partial<AcpProfile>
    responders?: Record<string, Responder>
    decide?: (c: BrokerCall) => BrokerOutcome | 'hold'
    init?: Record<string, unknown>
    mcp?: SessionMcpOpener
  } = {}
) {
  const children: FakeChild[] = []
  const responders: Record<string, Responder> = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [], ...over.init }),
    'session/new': () => NEW_SESSION,
    'session/load': () => ({ modes: NEW_SESSION.modes, configOptions: CONFIG_OPTS() }),
    'session/set_mode': () => ({}),
    'session/set_config_option': (p) => ({ configOptions: CONFIG_OPTS(p['configId'] === 'collaboration_mode' ? String(p['value']) : 'default', p['configId'] === 'model' ? String(p['value']) : 'm-a') }),
    'session/set_model': () => ({}),
    'session/prompt': () => 'hold',
    ...over.responders
  }
  const engine = createAcpEngine({
    spawn: () => {
      const c = new FakeChild(7000 + children.length)
      children.push(c)
      c.on('line', (m: Record<string, unknown>) => {
        const method = m['method']
        if (typeof method !== 'string' || m['id'] === undefined) return
        const r = responders[method]
        if (!r) return
        const out = r((m['params'] ?? {}) as Record<string, unknown>)
        if (out === 'hold') return
        if (out && typeof out === 'object' && '__error' in out) c.send({ jsonrpc: '2.0', id: m['id'], error: (out as { __error: unknown }).__error })
        else c.send({ jsonrpc: '2.0', id: m['id'], result: out })
      })
      return c as unknown as EngineChild
    },
    profile: { ...CODEX_ACP_PROFILE, ...over.profile },
    clientVersion: 't',
    idleMs: 1000,
    killGraceMs: 20
  })
  engines.push(engine)
  const events: AgentEvent[] = []
  const calls: BrokerCall[] = []
  const modeChanges: AgentMode[] = []
  const broker: ApprovalBroker = {
    decide: (c) => {
      calls.push(c)
      const r = over.decide ? over.decide(c) : ({ behavior: 'allow', updatedInput: c.input, via: 'card', card: { behavior: 'allow' }, forceAsk: false } as BrokerOutcome)
      if (r !== 'hold') return Promise.resolve(r)
      return new Promise((res) => c.signal.addEventListener('abort', () => res({ behavior: 'deny', message: '已停止。', via: 'stopped' })))
    },
    allowAllReversible: false
  }
  const handlers: SessionHandlers = {
    onEvent: (e) => events.push(e),
    requestPermission: async () => ({ behavior: 'deny' }) as never,
    requestAnswer: async () => ({ kind: 'cancel' })
  }
  const session = createAcpSession({ cwd: '/w', runId: 'r', mode: 'edit', ...over.config }, handlers, { engine, broker, onModeChanged: (m) => modeChanges.push(m), ...(over.mcp ? { mcp: over.mcp } : {}) })
  const c = (): FakeChild => children[children.length - 1] as FakeChild
  const lines = (): Record<string, unknown>[] => children.flatMap((ch) => ch.lines)
  const sent = (method: string): Record<string, unknown>[] => lines().filter((l) => l['method'] === method)
  const params = (method: string, i = 0): Record<string, unknown> => (sent(method)[i]?.['params'] ?? {}) as Record<string, unknown>
  const order = (): string[] => lines().map((l) => String(l['method'] ?? '·reply')).filter((m) => m !== 'initialize')
  const kinds = (): string[] => events.map((e) => e.kind)
  const notices = (): string[] => events.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice').map((e) => e.text)
  const update = (u: Record<string, unknown>, sid = 'S1'): void => c().send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
  /** 回最近一个 session/prompt。 */
  function finishPrompt(result: Record<string, unknown> = { stopReason: 'end_turn' }, i?: number): void {
    const ps = sent('session/prompt')
    const p = ps[i ?? ps.length - 1]
    c().send({ jsonrpc: '2.0', id: p['id'], result })
  }
  async function permission(id: number, toolCall: Record<string, unknown>, options: Array<{ optionId: string; name?: string; kind: string }> = OPTS): Promise<Record<string, unknown>> {
    c().send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 'S1', toolCall, options } })
    return c().next((m) => m['id'] === id && !('method' in m))
  }
  return { engine, session, events, calls, modeChanges, children, c, sent, params, order, kinds, notices, update, finishPrompt, permission }
}

const OPTS = [
  { optionId: 'allow_once', name: 'Yes', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
  { optionId: 'cancel', name: 'No', kind: 'reject_once' }
]

async function prompting(r: ReturnType<typeof rig>, text = 'hi', n = 1): Promise<void> {
  r.session.send(text)
  await until(() => r.sent('session/prompt').length >= n)
}

const lastBusy = (evs: AgentEvent[]): AgentEvent | undefined => [...evs].reverse().find((e) => e.kind === 'busy')

describe('acp-session:开会话与回合', () => {
  it('第一句:session/new → session 事件 → set_mode 最严档 → session/prompt;返回时出 usage 并收 busy', async () => {
    const r = rig()
    await prompting(r)
    expect(r.params('session/new')).toEqual({ cwd: '/w', mcpServers: [] })
    expect(r.order()).toEqual(['session/new', 'session/set_mode', 'session/prompt'])
    expect(r.params('session/set_mode')).toEqual({ sessionId: 'S1', modeId: 'read-only' })
    expect(r.params('session/prompt')).toEqual({ sessionId: 'S1', prompt: [{ type: 'text', text: 'hi' }] })
    expect(r.events.slice(0, 2)).toEqual([
      { kind: 'busy', runId: 'r', busy: true },
      { kind: 'session', runId: 'r', sessionId: 'S1', procStart: true }
    ])
    r.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'yo' } })
    r.finishPrompt({ stopReason: 'end_turn', usage: { totalTokens: 12 } })
    await until(() => lastBusy(r.events)?.kind === 'busy' && (lastBusy(r.events) as { busy: boolean }).busy === false)
    expect(r.kinds()).toEqual(['busy', 'session', 'assistant-delta', 'assistant-text', 'usage', 'busy'])
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    // 第二轮:不再开会话、档位已对齐不再 set_mode。
    await prompting(r, 'again', 2)
    expect(r.order()).toEqual(['session/new', 'session/set_mode', 'session/prompt', 'session/prompt'])
    expect(r.session.sessionId()).toBe('S1')
  })

  it('agent 没有最严那档:不发 set_mode,警告一次(审批可能不完整)', async () => {
    const r = rig({ responders: { 'session/new': () => ({ ...NEW_SESSION, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }] } }) } })
    await prompting(r)
    expect(r.sent('session/set_mode')).toEqual([])
    expect(r.notices().filter((t) => t.includes('read-only'))).toHaveLength(1)
  })

  it('带图:agent 收图就带 image 块;不收就只发文字并说一声', async () => {
    const r = rig()
    r.session.send('看图', [{ dataBase64: 'AAAA', mediaType: 'image/png' }])
    await until(() => r.sent('session/prompt').length === 1)
    expect((r.params('session/prompt')['prompt'] as unknown[])[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/png' })
    const n = rig({ init: { agentCapabilities: { promptCapabilities: { image: false } } } })
    n.session.send('看图', [{ dataBase64: 'AAAA', mediaType: 'image/png' }])
    await until(() => n.sent('session/prompt').length === 1)
    expect(n.params('session/prompt')['prompt']).toEqual([{ type: 'text', text: '看图' }])
    expect(n.notices().some((t) => t.includes('不收图片'))).toBe(true)
  })

  it('空输入不发;进程退了再发 → 提示会重启', async () => {
    const r = rig()
    r.session.send('   ')
    expect(r.notices()).toEqual(['请先输入你想做的事情。'])
    await prompting(r)
    r.c().exit(1, null)
    await until(() => r.session.isAlive!() === false)
    r.session.send('x')
    expect(r.notices().at(-1)).toMatch(/进程已经退出了/)
  })
})

describe('acp-session:模式与模型', () => {
  it('plan:prompt 前打开 collaboration_mode=plan;切回 edit 下一轮关掉', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await prompting(r)
    expect(r.order()).toEqual(['session/new', 'session/set_mode', 'session/set_config_option', 'session/prompt'])
    expect(r.params('session/set_config_option')).toEqual({ sessionId: 'S1', configId: 'collaboration_mode', value: 'plan' })
    r.finishPrompt()
    await until(() => (lastBusy(r.events) as { busy: boolean }).busy === false)
    await r.session.setMode('edit')
    await prompting(r, 'go', 2)
    expect(r.params('session/set_config_option', 1)).toEqual({ sessionId: 'S1', configId: 'collaboration_mode', value: 'default' })
    expect(r.modeChanges).toEqual([])
  })

  it('agent 自己退出方案模式(config_option_update plan→default)→ 本地跟到 edit 并告诉界面;开会话时的 default 不算跳变', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await prompting(r)
    // set_mode 引出来的那条(collab 还是 default,本地是 plan):不能读成「退出了方案模式」。
    expect(r.modeChanges).toEqual([])
    r.update({ sessionUpdate: 'config_option_update', configOptions: CONFIG_OPTS('plan') })
    r.update({ sessionUpdate: 'config_option_update', configOptions: CONFIG_OPTS('default') })
    await until(() => r.modeChanges.length === 1)
    expect(r.modeChanges).toEqual(['edit'])
    expect(r.session.currentMode!()).toBe('edit')
  })

  it('agent 自己进方案模式(default→plan,本地不是 plan)→ 跟到 plan', async () => {
    const r = rig()
    await prompting(r)
    r.update({ sessionUpdate: 'config_option_update', configOptions: CONFIG_OPTS('plan') })
    await until(() => r.modeChanges.length === 1)
    expect(r.session.currentMode!()).toBe('plan')
  })

  it('profile 用 modes.plan(Grok Build 那种):plan → set_mode plan;agent 推 current_mode_update 离开 plan → 跟到 edit', async () => {
    const r = rig({
      config: { mode: 'plan' },
      profile: { modes: { strict: 'ask', plan: 'plan' }, planConfig: undefined },
      responders: { 'session/new': () => ({ sessionId: 'S1', modes: { currentModeId: 'agent', availableModes: [{ id: 'ask' }, { id: 'plan' }, { id: 'agent' }] } }) }
    })
    await prompting(r)
    expect(r.params('session/set_mode')).toEqual({ sessionId: 'S1', modeId: 'plan' })
    r.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
    r.update({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' })
    await until(() => r.modeChanges.length === 1)
    expect(r.modeChanges).toEqual(['edit'])
  })

  it('模型:category=model 的 config option 不一致才设;没有它时退到 session/set_model', async () => {
    const r = rig({ config: { model: 'm-b' } })
    await prompting(r)
    expect(r.sent('session/set_config_option').map((l) => l['params'])).toEqual([{ sessionId: 'S1', configId: 'model', value: 'm-b' }])
    const same = rig({ config: { model: 'm-a' } })
    await prompting(same)
    expect(same.sent('session/set_config_option')).toEqual([])
    const legacy = rig({
      config: { model: 'x' },
      responders: { 'session/new': () => ({ sessionId: 'S1', modes: NEW_SESSION.modes, models: { currentModelId: 'y', availableModels: [{ modelId: 'x' }] } }) }
    })
    await prompting(legacy)
    expect(legacy.params('session/set_model')).toEqual({ sessionId: 'S1', modelId: 'x' })
  })

  it('supportedModels:展开分组,前面加「默认」', async () => {
    const r = rig()
    await prompting(r)
    expect(await r.session.supportedModels()).toEqual([
      { id: '', name: '默认', desc: 'Codex(ACP) 当前配置的默认模型' },
      { id: 'm-a', name: 'A', desc: '' },
      { id: 'm-b', name: 'B', desc: 'bee' }
    ])
  })

  it('切档位失败:报错、收 busy,不发 prompt', async () => {
    const r = rig({ responders: { 'session/set_mode': () => ({ __error: { code: -32602, message: 'bad mode' } }) } })
    r.session.send('hi')
    await until(() => r.notices().length > 0)
    expect(r.notices()[0]).toMatch(/没能切换模式.*bad mode/)
    expect(r.sent('session/prompt')).toEqual([])
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
  })
})

describe('acp-session:接上一段(session/load)', () => {
  it('先 attach 再 load:回放的历史不翻译;load 回来才出 session 事件;之后的 update 正常翻译', async () => {
    const r = rig({ config: { resume: 'OLD' }, responders: { 'session/load': () => 'hold' } })
    r.session.send('continue')
    await until(() => r.sent('session/load').length === 1)
    expect(r.params('session/load')).toEqual({ sessionId: 'OLD', cwd: '/w', mcpServers: [] })
    r.update({ sessionUpdate: 'agent_message_chunk', messageId: 'h', content: { type: 'text', text: 'history' } }, 'OLD')
    r.update({ sessionUpdate: 'tool_call', toolCallId: 'old', kind: 'read', status: 'completed', locations: [{ path: '/w/a' }] }, 'OLD')
    await tick()
    await tick()
    r.c().send({ jsonrpc: '2.0', id: r.sent('session/load')[0]['id'], result: { modes: NEW_SESSION.modes, configOptions: CONFIG_OPTS() } })
    await until(() => r.sent('session/prompt').length === 1)
    expect(r.kinds()).toEqual(['busy', 'session'])
    expect(r.events[1]).toEqual({ kind: 'session', runId: 'r', sessionId: 'OLD', procStart: true })
    r.update({ sessionUpdate: 'agent_message_chunk', messageId: 'n', content: { type: 'text', text: 'new' } }, 'OLD')
    await until(() => r.kinds().includes('assistant-delta'))
    expect(r.session.resumeId!()).toBe('OLD')
    // 历史进了 rawLog(排查用),只是没出事件。
    expect(r.session.rawLog().some((x) => x.json.includes('"toolCallId":"old"'))).toBe(true)
  })

  it('load 失败:原话(data.details)带出来、收 busy、不 attach', async () => {
    const r = rig({ config: { resume: 'NOPE' }, responders: { 'session/load': () => ({ __error: { code: -32603, message: 'Internal error', data: { details: 'no rollout found for thread id NOPE' } } }) } })
    r.session.send('continue')
    await until(() => r.notices().length > 0)
    expect(r.notices()[0]).toBe('接不上上一段 Codex(ACP) 会话:Internal error(no rollout found for thread id NOPE)')
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    expect(r.session.sessionId()).toBeNull()
  })
})

describe('acp-session:审批', () => {
  it('命令:解掉外壳交给 Broker;批了回 allow_once', async () => {
    const r = rig()
    await prompting(r)
    const reply = await r.permission(1, { toolCallId: 'c1', kind: 'execute', title: 'printf', rawInput: { command: `/bin/bash -lc "printf 'hi' > a.txt"`, cwd: '/w' }, status: 'pending' })
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
    expect(r.calls.map((c) => [c.tool, c.input, c.mode])).toEqual([['Bash', { command: "printf 'hi' > a.txt" }, 'edit']])
  })

  it('拒了回 reject_once,工具行 done 带 Broker 的原话', async () => {
    const r = rig({ decide: () => ({ behavior: 'deny', message: '你没批。', via: 'card' }) })
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'execute', title: 'rm', rawInput: { command: 'rm x' }, status: 'in_progress' })
    const reply = await r.permission(1, { toolCallId: 'c1', kind: 'execute', rawInput: { command: 'rm x' }, status: 'pending' })
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    r.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' })
    await until(() => r.events.some((e) => e.kind === 'tool' && e.status === 'done'))
    expect(r.events.find((e) => e.kind === 'tool' && e.status === 'done')).toMatchObject({ isError: true, output: '你没批。' })
  })

  it('命令在会话目录外跑 → 按 manual 判(edit 模拟不放)', async () => {
    const r = rig()
    await prompting(r)
    await r.permission(1, { toolCallId: 'c1', kind: 'execute', rawInput: { command: 'touch x', cwd: '/elsewhere' } })
    expect(r.calls[0].mode).toBe('manual')
  })

  it('审批请求只带 locations:并上缓存的 tool_call 的 diff 再判(Edit 带真旧文 / 新文)', async () => {
    const r = rig()
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', title: 'Edit files', content: [{ type: 'diff', path: '/w/README.md', oldText: '# a\n', newText: '# a\nb\n' }], locations: [{ path: '/w/README.md' }] })
    await tick()
    await r.permission(1, { toolCallId: 'e1', kind: 'edit', title: 'Edit files', locations: [{ path: '/w/README.md' }], status: 'pending' })
    expect(r.calls.map((c) => [c.tool, c.input])).toEqual([['Edit', { file_path: '/w/README.md', old_string: '# a\n', new_string: '# a\nb\n' }]])
  })

  it('多文件:逐个判,一个不批就整条不批', async () => {
    const r = rig({ decide: (c) => (c.input['file_path'] === '/etc/x' ? { behavior: 'deny', message: 'no', via: 'card' } : { behavior: 'allow', updatedInput: c.input, via: 'mode-edit', forceAsk: false }) })
    await prompting(r)
    const reply = await r.permission(1, {
      toolCallId: 'e1',
      kind: 'edit',
      content: [
        { type: 'diff', path: '/w/a', oldText: 'x', newText: 'y' },
        { type: 'diff', path: '/etc/x', oldText: 'x', newText: 'y' }
      ]
    })
    expect(r.calls).toHaveLength(2)
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
  })

  it('信息不够判(execute 没命令)→ 不问 Broker 直接拒,并说一声', async () => {
    const r = rig()
    await prompting(r)
    const reply = await r.permission(1, { toolCallId: 'x', kind: 'execute', title: 'mystery' })
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    expect(r.calls).toEqual([])
    expect(r.notices().at(-1)).toMatch(/mystery.*已拒绝/)
  })

  it('对面没给 allow 选项 → 按取消回;没给 reject 选项的拒也按取消回', async () => {
    const r = rig()
    await prompting(r)
    const a = await r.permission(1, { toolCallId: 'c', kind: 'execute', rawInput: { command: 'ls' } }, [{ optionId: 'no', kind: 'reject_once' }])
    expect(a['result']).toEqual({ outcome: { outcome: 'cancelled' } })
    const d = rig({ decide: () => ({ behavior: 'deny', message: 'n', via: 'card' }) })
    await prompting(d)
    const b = await d.permission(2, { toolCallId: 'c', kind: 'execute', rawInput: { command: 'ls' } }, [{ optionId: 'ok', kind: 'allow_once' }])
    expect(b['result']).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('plan-review(switch_mode + rawInput.plan)→ ExitPlanMode;人点了允许 → 本地切 edit、告诉界面;选项按 allow_once 回', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await prompting(r)
    const reply = await r.permission(1, { toolCallId: 'plan-review:1', kind: 'switch_mode', title: 'Implement this plan?', rawInput: { plan: '# P' }, status: 'pending' }, [
      { optionId: 'implement_plan', kind: 'allow_once' },
      { optionId: 'keep_planning', kind: 'reject_once' }
    ])
    expect(r.calls.map((c) => [c.tool, c.input, c.mode])).toEqual([['ExitPlanMode', { plan: '# P' }, 'plan']])
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'implement_plan' } })
    expect(r.modeChanges).toEqual(['edit'])
    expect(r.session.currentMode!()).toBe('edit')
  })

  it('ExitPlanMode 被「全放行」放掉(不是人点的卡)→ 不在这儿切档位(等 agent 推状态)', async () => {
    const r = rig({ config: { mode: 'plan' }, decide: (c) => ({ behavior: 'allow', updatedInput: c.input, via: 'allow-all', forceAsk: false }) })
    await prompting(r)
    await r.permission(1, { toolCallId: 'plan-review:1', kind: 'switch_mode', rawInput: { plan: '# P' } })
    expect(r.modeChanges).toEqual([])
  })
})

describe('acp-session:停、插话、出错', () => {
  it('回合中停:发 session/cancel 通知;挂着的审批立即按取消回;stopReason cancelled 出「已停止。」', async () => {
    const r = rig({ decide: () => 'hold' })
    await prompting(r)
    const pending = r.permission(1, { toolCallId: 'c', kind: 'execute', rawInput: { command: 'rm -rf x' } })
    await until(() => r.calls.length === 1)
    await r.session.interrupt()
    expect(r.sent('session/cancel').map((l) => [l['id'], l['params']])).toEqual([[undefined, { sessionId: 'S1' }]])
    expect((await pending)['result']).toEqual({ outcome: { outcome: 'cancelled' } })
    r.finishPrompt({ stopReason: 'cancelled' })
    await until(() => r.notices().includes('已停止。'))
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
  })

  it('会话还没开好就停:不发 prompt,出「已停止。」并收 busy', async () => {
    const r = rig({ responders: { 'session/new': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('session/new').length === 1)
    await r.session.interrupt()
    r.c().send({ jsonrpc: '2.0', id: r.sent('session/new')[0]['id'], result: NEW_SESSION })
    await until(() => r.notices().includes('已停止。'))
    expect(r.sent('session/prompt')).toEqual([])
    expect(r.sent('session/cancel')).toEqual([])
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
  })

  it('回合中再发:排队(提示一次),这一轮结束后合成一句发出去;两条 busy 边沿各自成对', async () => {
    const r = rig()
    await prompting(r)
    r.session.send('second')
    r.session.send('third')
    expect(r.notices().filter((t) => t.includes('插话'))).toHaveLength(1)
    expect(r.sent('session/prompt')).toHaveLength(1)
    r.finishPrompt()
    await until(() => r.sent('session/prompt').length === 2)
    expect(r.params('session/prompt', 1)['prompt']).toEqual([{ type: 'text', text: 'second\n\nthird' }])
    const busy = r.events.filter((e): e is Extract<AgentEvent, { kind: 'busy' }> => e.kind === 'busy').map((e) => e.busy)
    expect(busy).toEqual([true, false, true])
  })

  it('prompt 报错:收口开着的工具、报原话、收 busy;排着的话不自动发', async () => {
    const r = rig()
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'execute', rawInput: { command: 'sleep 1' } })
    r.session.send('later')
    await until(() => r.kinds().includes('tool'))
    r.c().send({ jsonrpc: '2.0', id: r.sent('session/prompt')[0]['id'], error: { code: -32603, message: 'Internal error', data: { details: 'upstream 500' } } })
    await until(() => r.notices().some((t) => t.includes('upstream 500')))
    expect(r.events.find((e) => e.kind === 'tool' && e.status === 'done')).toMatchObject({ isError: true })
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    expect(r.notices().at(-1)).toMatch(/没有发出去/)
    await tick()
    expect(r.sent('session/prompt')).toHaveLength(1)
  })

  it('要登录(-32000 Authentication required)→ 出 auth-required', async () => {
    const r = rig({ responders: { 'session/new': () => ({ __error: { code: -32000, message: 'Authentication required' } }) } })
    r.session.send('hi')
    await until(() => r.kinds().includes('auth-required'))
    // 要带上引擎:缺席会被界面当成 Claude 登录过期,弹出一个登不好它的框。
    expect(r.events.find((e) => e.kind === 'auth-required')).toMatchObject({ runtime: 'codex' })
  })

  it('进程中途崩了:收口工具、报崩溃、收 busy、isAlive=false', async () => {
    const r = rig()
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'execute', rawInput: { command: 'sleep 1' } })
    await until(() => r.kinds().includes('tool'))
    r.c().exit(137, null)
    await until(() => r.notices().some((t) => t.includes('意外退出')))
    expect(r.events.find((e) => e.kind === 'tool' && e.status === 'done')).toMatchObject({ isError: true })
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    expect(r.session.isAlive!()).toBe(false)
    expect(r.session.resumeId!()).toBe('S1')
  })

  it('end():回合在跑就 cancel、收 busy;之后到的 update 不再出事件;对面再来审批回错误', async () => {
    const r = rig()
    await prompting(r)
    r.session.end()
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
    await until(() => r.sent('session/cancel').length === 1)
    const n = r.events.length
    r.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } })
    const reply = await r.permission(1, { toolCallId: 'c', kind: 'execute', rawInput: { command: 'ls' } })
    expect(reply['error']).toBeDefined()
    expect(r.events.length).toBe(n)
    expect(r.session.isAlive!()).toBe(false)
  })
})

describe('acp-session:边角(变异测试补的)', () => {
  it('开会话时不知道 agent 在不在方案模式 → 第一条 config_option_update 只当初值,不跟着切', async () => {
    const r = rig({ responders: { 'session/new': () => ({ sessionId: 'S1', modes: NEW_SESSION.modes }) } })
    await prompting(r)
    r.update({ sessionUpdate: 'config_option_update', configOptions: CONFIG_OPTS('plan') })
    r.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'x' } })
    await until(() => r.kinds().includes('assistant-delta'))
    expect(r.modeChanges).toEqual([])
    expect(r.session.currentMode!()).toBe('edit')
  })

  it('方案模式里改成 manual,下一轮关方案模式时 agent 推的 plan→default 不能把 manual 改成 edit', async () => {
    const box: { r?: ReturnType<typeof rig> } = {}
    const r = rig({
      config: { mode: 'plan' },
      responders: {
        'session/set_config_option': (p) => {
          const collab = p['configId'] === 'collaboration_mode' ? String(p['value']) : 'default'
          box.r?.update({ sessionUpdate: 'config_option_update', configOptions: CONFIG_OPTS(collab) })
          return { configOptions: CONFIG_OPTS(collab) }
        }
      }
    })
    box.r = r
    await prompting(r)
    r.finishPrompt()
    await until(() => (lastBusy(r.events) as { busy: boolean }).busy === false)
    await r.session.setMode('manual')
    await prompting(r, 'go', 2)
    expect(r.params('session/set_config_option', 1)).toMatchObject({ value: 'default' })
    expect(r.modeChanges).toEqual([])
    expect(r.session.currentMode!()).toBe('manual')
  })

  it('不批时 reject_once 优先于 reject_always(不让 agent 记住「总是拒绝」)', async () => {
    const r = rig({ decide: () => ({ behavior: 'deny', message: 'n', via: 'card' }) })
    await prompting(r)
    const reply = await r.permission(1, { toolCallId: 'c', kind: 'execute', rawInput: { command: 'ls' } }, [
      { optionId: 'never', kind: 'reject_always' },
      { optionId: 'no', kind: 'reject_once' },
      { optionId: 'ok', kind: 'allow_once' }
    ])
    expect(reply['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
  })

  it('plan-review 从没作为 tool_call 推过:审批时记下它,事后那条 completed 收口成 ExitPlanMode,不变成「一个操作」', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await prompting(r)
    await r.permission(1, { toolCallId: 'plan-review:1', kind: 'switch_mode', title: 'Implement this plan?', rawInput: { plan: '# P' }, status: 'pending' })
    r.update({ sessionUpdate: 'tool_call_update', toolCallId: 'plan-review:1', status: 'completed', rawOutput: 'User approved the plan.' })
    await until(() => r.kinds().includes('tool'))
    const tools = r.events.filter((e): e is Extract<AgentEvent, { kind: 'tool' }> => e.kind === 'tool')
    expect(tools.map((e) => [e.tool, e.status])).toEqual([
      ['ExitPlanMode', 'start'],
      ['ExitPlanMode', 'done']
    ])
  })

  it('切模式的请求还没回就停:回来后不发 prompt', async () => {
    const r = rig({ responders: { 'session/set_mode': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('session/set_mode').length === 1)
    await r.session.interrupt()
    r.c().send({ jsonrpc: '2.0', id: r.sent('session/set_mode')[0]['id'], result: {} })
    await until(() => r.notices().includes('已停止。'))
    expect(r.sent('session/prompt')).toEqual([])
    expect(lastBusy(r.events)).toEqual({ kind: 'busy', runId: 'r', busy: false, turnEnd: true })
  })

  it('进程崩了只报一次错(不再叠一条「没能开始这一轮」)', async () => {
    const r = rig()
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'execute', rawInput: { command: 'sleep 1' } })
    await until(() => r.kinds().includes('tool'))
    r.c().exit(137, null)
    await until(() => r.notices().some((t) => t.includes('意外退出')))
    await tick()
    await tick()
    const errors = r.events.filter((e) => e.kind === 'notice' && e.level === 'error')
    expect(errors).toHaveLength(1)
    expect(r.events.filter((e) => e.kind === 'tool' && e.status === 'done')).toHaveLength(1)
  })

  it('session/new 还没回就 end():回来后不认领、不出 session 事件', async () => {
    const r = rig({ responders: { 'session/new': () => 'hold' } })
    r.session.send('hi')
    await until(() => r.sent('session/new').length === 1)
    r.session.end()
    r.c().send({ jsonrpc: '2.0', id: r.sent('session/new')[0]['id'], result: NEW_SESSION })
    await tick()
    await tick()
    expect(r.kinds()).not.toContain('session')
  })
})

describe('acp-session:Selena 的 MCP(P3)', () => {
  const HTTP_CAPS = { agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true, sse: false } } }
  function mcpRig() {
    const st = { opened: 0, closed: 0, authorize: null as SessionMcpAuthorize | null }
    const handle: SessionMcp = { servers: [{ key: 'selena', url: 'http://127.0.0.1:9/mcp/selena', headers: { Authorization: 'Bearer tok' } }], close: () => void st.closed++ }
    const mcp: SessionMcpOpener = async (authorize) => {
      st.opened++
      st.authorize = authorize
      return handle
    }
    return { st, mcp }
  }
  const ENTRY = [{ type: 'http', name: 'selena', url: 'http://127.0.0.1:9/mcp/selena', headers: [{ name: 'Authorization', value: 'Bearer tok' }] }]
  const mcpCall = (server: string, tool = 'ping') => ({ toolCallId: 'c1', kind: 'execute', title: `${server}: ${tool}`, status: 'in_progress', rawInput: { server, tool, arguments: { text: 'hi' } }, _meta: { is_mcp_tool_call: true } })
  async function mcpPermission(r: ReturnType<typeof rig>, id: number, meta: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
    r.c().send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 'S1', toolCall: { toolCallId: 'c1', kind: 'execute', status: 'pending' }, options: OPTS, ...(meta ? { _meta: meta } : {}) } })
    return r.c().next((m) => m['id'] === id && !('method' in m))
  }

  it('agent 收 http:session/new 带 http 端点(headers 是 name/value 数组);end 时作废', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp })
    await prompting(r)
    expect(r.params('session/new')).toEqual({ cwd: '/w', mcpServers: ENTRY })
    expect(st.opened).toBe(1)
    r.session.end()
    expect(st.closed).toBe(1)
  })

  it('session/load 也带', async () => {
    const { mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp, config: { resume: 'S1' } })
    await prompting(r)
    expect(r.params('session/load')).toEqual({ sessionId: 'S1', cwd: '/w', mcpServers: ENTRY })
  })

  it('agent 不收 http:不登记、说一声、mcpServers 照旧是空的', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ mcp })
    await prompting(r)
    expect(st.opened).toBe(0)
    expect(r.params('session/new')).toEqual({ cwd: '/w', mcpServers: [] })
    expect(r.notices().some((t) => t.includes('http 方式的 MCP'))).toBe(true)
  })

  it('登记抛错:不挡开会话,说一声', async () => {
    const r = rig({
      init: HTTP_CAPS,
      mcp: async () => {
        throw new Error('bridge down')
      }
    })
    await prompting(r)
    expect(r.params('session/new')).toEqual({ cwd: '/w', mcpServers: [] })
    expect(r.notices().some((t) => t.includes('bridge down'))).toBe(true)
  })

  it('登记期间会话关了:立刻作废,不开会话', async () => {
    let release!: () => void
    let closed = 0
    const r = rig({
      init: HTTP_CAPS,
      mcp: async () => {
        await new Promise<void>((res) => (release = res))
        return { servers: [], close: () => void closed++ }
      }
    })
    r.session.send('hi')
    await until(() => release !== undefined)
    r.session.end()
    release()
    await until(() => closed === 1)
    await tick()
    expect(r.sent('session/new')).toHaveLength(0)
  })

  it('进程崩了:作废登记', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp })
    await prompting(r)
    expect(st.closed).toBe(0)
    r.c().exit(1, null)
    await until(() => st.closed === 1)
  })

  it('authorize 走 Broker:mcp__<key>__<tool>,按当前模式', async () => {
    const { st, mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp, config: { mode: 'plan' }, decide: (c) => (c.tool === 'mcp__selena__forget' ? { behavior: 'deny', message: 'no', via: 'card' } : { behavior: 'allow', updatedInput: c.input, via: 'card', forceAsk: false }) })
    await prompting(r)
    const signal = new AbortController().signal
    expect(await st.authorize!({ server: 'selena', tool: 'recall', args: { q: 1 }, signal })).toEqual({ ok: true })
    expect(await st.authorize!({ server: 'selena', tool: 'forget', args: {}, signal })).toMatchObject({ ok: false })
    expect(r.calls.map((c) => [c.tool, c.input, c.mode])).toEqual([
      ['mcp__selena__recall', { q: 1 }, 'plan'],
      ['mcp__selena__forget', {}, 'plan']
    ])
  })

  it('agent 来要 bridge 托管工具的审批(is_mcp_tool_approval):直接 allow_once,不问 Broker', async () => {
    const { mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp })
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', ...mcpCall('selena') })
    expect((await mcpPermission(r, 50, { is_mcp_tool_approval: true }))['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } })
    expect(r.calls).toEqual([])
  })

  it('别的 server / 没带 is_mcp_tool_approval / 没登记过:都走 Broker(mcp__<server>__<tool> + arguments)', async () => {
    const { mcp } = mcpRig()
    const r = rig({ init: HTTP_CAPS, mcp, decide: () => ({ behavior: 'deny', message: 'no', via: 'card' }) })
    await prompting(r)
    r.update({ sessionUpdate: 'tool_call', ...mcpCall('mine', 'rm') })
    expect((await mcpPermission(r, 51, { is_mcp_tool_approval: true }))['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    r.update({ sessionUpdate: 'tool_call', ...mcpCall('selena') })
    expect((await mcpPermission(r, 52, undefined))['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    expect(r.calls.map((c) => [c.tool, c.input])).toEqual([
      ['mcp__mine__rm', { text: 'hi' }],
      ['mcp__selena__ping', { text: 'hi' }]
    ])

    const r2 = rig({ init: HTTP_CAPS, decide: () => ({ behavior: 'deny', message: 'no', via: 'card' }) })
    await prompting(r2)
    r2.update({ sessionUpdate: 'tool_call', ...mcpCall('selena') })
    expect((await mcpPermission(r2, 53, { is_mcp_tool_approval: true }))['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    expect(r2.calls.map((c) => c.tool)).toEqual(['mcp__selena__ping'])
  })
})
