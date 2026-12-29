// codex-session 各测试文件共用的台子:假的 codex 进程(按方法名应答)+ 记下发出去的请求和冒出来的事件。
import { afterEach } from 'vitest'
import type { AgentEvent, ModelChoice } from '../../../shared/agent'
import type { ApprovalBroker, BrokerCall } from '../../approval-broker'
import type { EngineChild } from '../engine-connection'
import type { SessionConfig, SessionHandlers } from '../driver'
import { FakeChild } from '../fake-engine-child.testutil'
import { createCodexEngine, type CodexEngine } from './codex-engine'
import type { SessionMcpOpener } from '../session-mcp'
import { createCodexSession, type CodexSessionDeps } from './codex-session'
import type { CodexCheckpoints } from './codex-fork'
import type { CodexSessionSecrets } from './codex-secrets'

export type Responder = (params: Record<string, unknown>) => unknown | { __error: string } | 'hold'

export const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
export async function until(pred: () => boolean, n = 200): Promise<void> {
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

export function rig(over: { config?: Partial<SessionConfig>; responders?: Record<string, Responder>; decide?: (c: BrokerCall) => boolean; answer?: SessionHandlers['requestAnswer']; developerInstructions?: string; mcp?: SessionMcpOpener; onThread?: (id: string, cwd: string, path: string | null) => void; models?: () => ModelChoice[] | null; checkpoints?: CodexCheckpoints; secrets?: CodexSessionSecrets; goalGapMs?: number; deps?: Partial<CodexSessionDeps>; onStateChange?: () => void; spawn?: () => EngineChild } = {}) {
  const children: FakeChild[] = []
  const responders: Record<string, Responder> = {
    initialize: () => ({ userAgent: 'fake' }),
    'thread/start': () => ({ thread: { id: 'T1' }, model: 'gpt-x' }),
    'thread/resume': (p) => ({ thread: { id: p['threadId'] }, model: 'gpt-x' }),
    'thread/read': (p) => ({ thread: { id: p['threadId'], modelProvider: 'openai' } }),
    'config/read': () => ({ config: { model_provider: null } }),
    'turn/start': () => ({ turn: { id: 'U1' } }),
    'turn/steer': () => ({ turnId: 'U1' }),
    'turn/interrupt': () => ({}),
    'thread/backgroundTerminals/clean': () => ({}),
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    ...over.responders
  }
  const engine = createCodexEngine({
    spawn: () => {
      if (over.spawn) return over.spawn()
      const c = new FakeChild(5000 + children.length)
      children.push(c)
      c.on('line', (m: Record<string, unknown>) => {
        const method = m['method']
        if (typeof method !== 'string' || m['id'] === undefined) return
        const r = responders[method]
        if (!r) return
        const out = r((m['params'] ?? {}) as Record<string, unknown>)
        if (out === 'hold') return
        if (out && typeof out === 'object' && '__error' in out) c.send({ id: m['id'], error: { code: -32000, message: (out as { __error: string }).__error } })
        else c.send({ id: m['id'], result: out })
      })
      return c as unknown as EngineChild
    },
    clientVersion: 't',
    idleMs: 1000,
    killGraceMs: 20
  })
  engines.push(engine)
  const events: AgentEvent[] = []
  const calls: BrokerCall[] = []
  const broker: ApprovalBroker = {
    decide: async (c) => {
      calls.push(c)
      return (over.decide ?? (() => true))(c) ? { behavior: 'allow', updatedInput: c.input, via: 'card', forceAsk: false } : { behavior: 'deny', message: 'no', via: 'card' }
    },
    allowAllReversible: false
  }
  const handlers: SessionHandlers = {
    onEvent: (e) => events.push(e),
    requestPermission: async () => ({ behavior: 'deny' }) as never,
    requestAnswer: over.answer ?? (async () => ({ kind: 'cancel' })),
    ...(over.onStateChange ? { onStateChange: over.onStateChange } : {})
  }
  const session = createCodexSession({ cwd: '/w', runId: 'r', mode: 'edit', ...over.config }, handlers, {
    engine,
    broker,
    ...(over.developerInstructions ? { developerInstructions: over.developerInstructions } : {}),
    ...(over.mcp ? { mcp: over.mcp } : {}),
    ...(over.onThread ? { onThread: over.onThread } : {}),
    ...(over.models ? { models: over.models } : {}),
    ...(over.checkpoints ? { checkpoints: over.checkpoints } : {}),
    ...(over.secrets ? { secrets: over.secrets } : {}),
    ...(over.goalGapMs !== undefined ? { goalGapMs: over.goalGapMs } : {}),
    ...over.deps
  })
  const c = (): FakeChild => children[children.length - 1] as FakeChild
  const sent = (method: string): Record<string, unknown>[] => children.flatMap((ch) => ch.lines.filter((l) => l['method'] === method && l['id'] !== undefined))
  const params = (method: string, i = 0): Record<string, unknown> => (sent(method)[i]?.['params'] ?? {}) as Record<string, unknown>
  const kinds = (): string[] => events.map((e) => e.kind)
  /** 服务端发一个请求,等 Selena 的应答。 */
  async function serverRequest(id: number, method: string, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    c().send({ id, method, params: p })
    return c().next((m) => m['id'] === id && !('method' in m))
  }
  /** 同一个进程上再开一段接回 T1 的会话(关掉标签又打开)。 */
  function reopen(deps: Partial<CodexSessionDeps> = {}, config: Partial<SessionConfig> = {}): { session: ReturnType<typeof createCodexSession>; events: AgentEvent[] } {
    const events: AgentEvent[] = []
    const session = createCodexSession({ cwd: '/w', runId: 'r2', mode: 'edit', resume: 'T1', ...config }, { ...handlers, onEvent: (e) => events.push(e) }, { engine, broker, ...deps })
    return { session, events }
  }
  /** 给一条压着没回的请求('hold')补回包。 */
  function reply(method: string, result: unknown = {}, i = 0): void {
    c().send({ id: sent(method)[i]?.['id'], result })
  }
  return { engine, session, events, calls, children, c, sent, params, kinds, serverRequest, reopen, reply }
}

/** send 一句,等 turn/start 回来。 */
export async function started(r: ReturnType<typeof rig>, text = 'hi'): Promise<void> {
  const before = r.sent('turn/start').length
  r.session.send(text)
  await until(() => r.sent('turn/start').length > before)
  await tick()
  await tick()
}

/** 回合激活(turn/started 到了 —— 之前 Codex 拒 interrupt / steer)。 */
export async function activate(r: ReturnType<typeof rig>, id = 'U1'): Promise<void> {
  r.c().send(note('turn/started', { turn: { id } }))
  await tick()
  await tick()
}

export const note = (method: string, p: Record<string, unknown>): Record<string, unknown> => ({ method, params: { threadId: 'T1', turnId: 'U1', ...p } })
export const cmdItem = (id: string, command: string): Record<string, unknown> => ({ type: 'commandExecution', id, command, cwd: '/w', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null })
