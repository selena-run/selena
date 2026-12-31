// ─────────────────────────────────────────────────────────────────────────────
// Cursor 宿主:一个进程里管多段 `@cursor/sdk` 会话
// ─────────────────────────────────────────────────────────────────────────────
//
// 这个文件跑在单独的子进程里(host/entry.ts 起)。它只做转接:收 Selena 的请求、调 SDK、把 `onDelta` 和
// 审批转回去。不判权限、不存历史、不认识 Selena 的模式 —— 那些都在主进程那头。
//
// ── 审批的两条底线 ───────────────────────────────────────────────────────────
//  · `onToolApproval` **每次都要给**(create / resume / send 三处)。SDK 的规矩是不给就全部直接放行。
//  · `sandboxOptions` / `autoReview` **都不许开**。只有两个都关着,引擎才是「每次都问」;开了任何一个,
//    它就只来问被它拦下的那些,其余自己放行。
//  · 就算这样,工作区里改文件、读工作区外的文件它还是不问。那两个开关在 ask-gates.ts,由 entry.ts 在加载 SDK 之前打开。
//
// SDK 由调用方注入(测试给假的),这里只依赖 node 自带模块。R7:不许 import electron。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPROVAL_METHOD,
  CURSOR_RPC,
  type CursorAgentOpen,
  type CursorApprovalDecision,
  type CursorApprovalRequest,
  type CursorErrorInfo,
  type CursorMethod,
  type CursorModelItem,
  type CursorNotifications,
  type CursorOneShot,
  type CursorOneShotResult,
  type CursorRequests,
  type CursorShellGrant,
  type CursorSteerOutcome,
  type CursorTurnResult,
  type CursorTurnStart,
  type CursorUpdate,
  type CursorUsage
} from '../cursor-protocol'
import { createShellGrants, type ShellGrants } from './shell-secrets'

// ── 用到的 SDK 面 ────────────────────────────────────────────────────────────

export interface SdkRunResult {
  status: 'finished' | 'error' | 'cancelled'
  result?: string
  error?: { message: string; code?: string }
  durationMs?: number
  usage?: CursorUsage
  structuredOutput?: unknown
}

export interface SdkRun {
  id: string
  stream(): AsyncIterable<Record<string, unknown>>
  wait(): Promise<SdkRunResult>
  cancel(): Promise<void>
  steer?(text: string): Promise<'complete_delivered' | 'revert_to_followup' | { outcome: 'queued'; run?: SdkRun }>
}

export type SdkApproval = (req: CursorApprovalRequest, ctx: { signal: AbortSignal }) => Promise<CursorApprovalDecision>

export interface SdkSendOptions {
  model?: unknown
  mode?: 'agent' | 'plan'
  onDelta?: (args: { update: CursorUpdate }) => void | Promise<void>
  local?: { onToolApproval?: SdkApproval; force?: boolean }
  signal?: AbortSignal
  outputSchema?: unknown
}

export interface SdkAgent {
  agentId: string
  send(message: unknown, opts?: SdkSendOptions): Promise<SdkRun>
  summarize?(): Promise<SdkRun>
  close(): void
}

export interface CursorSdk {
  version?: string
  Agent: {
    create(opts: Record<string, unknown>): Promise<SdkAgent>
    resume(agentId: string, opts: Record<string, unknown>): Promise<SdkAgent>
  }
  Cursor: { models: { list(opts?: { apiKey?: string }): Promise<CursorModelItem[]> } }
  JsonlLocalAgentStore: new (root: string) => unknown
}

// ── 宿主 ─────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>

export interface CursorHostOptions {
  /** 第一次用到时才加载。加载不了就抛,原话会带回去。 */
  loadSdk: () => Promise<CursorSdk> | CursorSdk
  /** 往 Selena 发一条消息。 */
  send: (msg: Json) => void
  log?: (line: string) => void
  nodeVersion?: string
  tmpRoot?: string
}

export interface CursorHost {
  /** 收到一条消息(请求 / 通知 / 对审批的回话)。 */
  handle(msg: Json): void
  /** 关掉所有会话。之后就可以退进程了。 */
  closeAll(): Promise<void>
}

interface HostTurn {
  turnId: string
  abort: AbortController
  run: SdkRun | null
  cancelled: boolean
  /** 插话被引擎排在后面、带着自己的 run:这一轮要等它们也跑完。 */
  followups: SdkRun[]
}

interface HostAgent {
  agent: SdkAgent
  turn: HostTurn | null
  shells: ShellGrants
}

class HostError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
  }
}

export function createCursorHost(opts: CursorHostOptions): CursorHost {
  const log = opts.log ?? (() => {})
  const agents = new Map<string, HostAgent>()
  const oneShots = new Map<string, AbortController>()
  /** 在跑的一次性问答:退之前要等它们把临时目录清掉。 */
  const oneShotRuns = new Set<Promise<unknown>>()
  const asks = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let nextAsk = 0
  let approvalSeq = 0
  let sdkP: Promise<CursorSdk> | null = null
  let closed = false

  const sdk = (): Promise<CursorSdk> => {
    sdkP ??= Promise.resolve()
      .then(() => opts.loadSdk())
      .catch((e) => {
        // 装好了再来还能用,不留着失败的那次。
        sdkP = null
        throw new HostError(CURSOR_RPC.noSdk, `Grok Build SDK 加载不了:${errorText(e)}`)
      })
    return sdkP
  }

  function notify<M extends keyof CursorNotifications>(method: M, params: CursorNotifications[M]): void {
    if (!closed) opts.send({ method, params })
  }

  /** 反过来问 Selena。signal 先到就不等了。 */
  function ask(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (closed || signal.aborted) return Promise.reject(new Error('已停止'))
    const id = nextAsk++
    return new Promise((resolve, reject) => {
      const off = (): void => {
        asks.delete(id)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        off()
        reject(new Error('已停止'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      asks.set(id, {
        resolve: (v) => {
          off()
          resolve(v)
        },
        reject: (e) => {
          off()
          reject(e)
        }
      })
      opts.send({ id, method, params })
    })
  }

  /** 引擎来问能不能做。答不出来、停掉了、Selena 那头出错,一律是不批。 */
  function approvalFor(agentId: string): SdkApproval {
    return async (request, ctx) => {
      const a = agents.get(agentId)
      const turn = a?.turn
      if (!turn || turn.cancelled) return { kind: 'rejected', reason: '这一轮已经停了。' }
      const approvalId = `a${++approvalSeq}`
      const signal = anySignal([ctx?.signal, turn.abort.signal])
      try {
        const r = asRecord(await ask(APPROVAL_METHOD, { agentId, turnId: turn.turnId, approvalId, request: plain(request) }, signal))
        if (r['kind'] === 'approved') {
          const shell = r['shell'] as CursorShellGrant | undefined
          if (shell) {
            const id = request.toolCallId
            if (!id || !a.shells.attached()) {
              if (id) notify('shell/ended', { agentId, toolCallId: id })
              return { kind: 'rejected', reason: '这一版 Grok Build 没接上 Selena 的密钥通道,用密钥或 sudo 密码的命令没有执行。' }
            }
            a.shells.grant(id, shell)
          }
          return { kind: 'approved' }
        }
        return { kind: 'rejected', reason: typeof r['reason'] === 'string' && r['reason'] ? r['reason'] : '没有批准。' }
      } catch (e) {
        if (signal.aborted) {
          notify('approval/cancelled', { agentId, approvalId })
          // 答复和「不等了」可能在路上错过:那头已经为它开了密码通道的话,一并收掉。
          if (request.kind === 'shell' && request.toolCallId) notify('shell/ended', { agentId, toolCallId: request.toolCallId })
        } else log(`审批没有结论:${errorText(e)}`)
        return { kind: 'rejected', reason: signal.aborted ? '这一轮已经停了。' : 'Selena 没能给出结论,按不批处理。' }
      }
    }
  }

  function agentOf(agentId: string): HostAgent {
    const a = agents.get(agentId)
    if (!a) throw new HostError(CURSOR_RPC.noAgent, `没有打开的 Grok Build 会话 ${agentId}`)
    return a
  }

  async function open(p: CursorAgentOpen): Promise<Record<string, never>> {
    const s = await sdk()
    const old = agents.get(p.agentId)
    if (old?.turn) throw new HostError(CURSOR_RPC.busy, '这段会话还在跑,不能重开。')
    if (old) {
      agents.delete(p.agentId)
      closeQuietly(old.agent)
    }
    const shells = createShellGrants((toolCallId) => notify('shell/ended', { agentId: p.agentId, toolCallId }))
    const wrapShell = { shellCoreWrapper: shells.wrap }
    const options: Json = {
      agentId: p.agentId,
      ...(p.apiKey ? { apiKey: p.apiKey } : {}),
      model: p.model,
      ...(p.name ? { name: p.name } : {}),
      ...(p.systemAppend?.trim() ? { systemPrompt: { append: p.systemAppend } } : {}),
      ...(p.mcpServers ? { mcpServers: p.mcpServers } : {}),
      ...(p.agents && Object.keys(p.agents).length ? { agents: p.agents } : {}),
      ...(p.disallowedTools?.length ? { disallowedTools: p.disallowedTools } : {}),
      local: {
        cwd: p.cwd,
        store: new s.JsonlLocalAgentStore(p.storeDir),
        settingSources: p.settingSources ?? [],
        onToolApproval: approvalFor(p.agentId),
        resourceProviderOptions: wrapShell,
        // 子代理不继承上面那份,要另给。
        subagentInherit: { resourceProviderOptions: wrapShell },
        onConnectionStateChange: (state: unknown) => {
          const turn = agents.get(p.agentId)?.turn
          const what = typeof state === 'string' ? state : String(asRecord(state)['state'] ?? '')
          if (turn && what) notify('turn/status', { agentId: p.agentId, turnId: turn.turnId, status: what })
        }
      }
    }
    const { agentId: _id, ...resumeOptions } = options
    const agent = p.resume ? await s.Agent.resume(p.agentId, resumeOptions) : await s.Agent.create(options)
    if (closed) {
      closeQuietly(agent)
      throw new HostError(CURSOR_RPC.noAgent, '宿主正在退出')
    }
    // 两次 open 撞在一起时后到的赢,先到的那个要关掉,不然它的后台进程没人收。
    const raced = agents.get(p.agentId)
    if (raced) closeQuietly(raced.agent)
    agents.set(p.agentId, { agent, turn: null, shells })
    return {}
  }

  /** 开一轮(发话 / 压缩共用):起 run、跟到底、发 turn/ended。 */
  async function runTurn(agentId: string, turnId: string, start: (a: HostAgent, turn: HostTurn) => Promise<SdkRun>, onMessage?: (m: Json) => void): Promise<{ runId: string }> {
    const a = agentOf(agentId)
    if (a.turn) throw new HostError(CURSOR_RPC.busy, '上一轮还没结束。')
    const turn: HostTurn = { turnId, abort: new AbortController(), run: null, cancelled: false, followups: [] }
    a.turn = turn
    let run: SdkRun
    try {
      run = await start(a, turn)
    } catch (e) {
      if (a.turn === turn) a.turn = null
      throw e
    }
    turn.run = run
    // 起 run 的这段时间里点了停止:那时还没有 run 可停,这里补上。
    if (turn.cancelled) void run.cancel().catch((e) => log(`停止没有生效:${errorText(e)}`))
    void follow(agentId, a, turn, run, onMessage)
    return { runId: run.id }
  }

  async function follow(agentId: string, a: HostAgent, turn: HostTurn, first: SdkRun, onMessage?: (m: Json) => void): Promise<void> {
    let result: CursorTurnResult = { status: 'error', error: { message: 'Grok Build 没有给出结果。' } }
    const usages: CursorUsage[] = []
    let ms = 0
    let run: SdkRun | undefined = first
    let runId = first.id
    while (run) {
      const cur: SdkRun = run
      runId = cur.id
      const reading = readStream(cur, (m) => {
        onMessage?.(m)
        if (m['type'] !== 'status') return
        const status = String(m['status'] ?? '')
        notify('turn/status', { agentId, turnId: turn.turnId, status, ...(typeof m['message'] === 'string' && m['message'] ? { message: m['message'] } : {}) })
      })
      try {
        const r = await cur.wait()
        result = { status: r.status, ...(r.error ? { error: { message: r.error.message, ...(r.error.code ? { code: r.error.code } : {}) } } : {}) }
        if (r.usage) usages.push(r.usage)
        ms += r.durationMs ?? 0
      } catch (e) {
        result = { status: turn.cancelled ? 'cancelled' : 'error', error: errorInfo(e) }
      }
      // 流里可能还有最后几条没读完(压缩的 summary 就是),等它关;它不关也不能拖住收尾。
      await Promise.race([reading, sleep(1000)])
      run = turn.cancelled || result.status !== 'finished' ? undefined : turn.followups.shift()
    }
    if (a.turn === turn) a.turn = null
    turn.abort.abort()
    a.shells.settle()
    const usage = sumUsage(usages)
    notify('turn/ended', { agentId, turnId: turn.turnId, result: { ...result, runId, ...(usage ? { usage } : {}), ...(ms ? { durationMs: ms } : {}) } })
  }

  async function readStream(run: SdkRun, on: (m: Json) => void): Promise<void> {
    try {
      for await (const m of run.stream()) on(asRecord(m))
    } catch (e) {
      // 结果以 wait() 为准,这里只记。
      log(`读消息流出错:${errorText(e)}`)
    }
  }

  function startTurn(p: CursorTurnStart): Promise<{ runId: string }> {
    return runTurn(p.agentId, p.turnId, (a, turn) =>
      a.agent.send(p.images?.length ? { text: p.text, images: p.images.map((i) => ({ data: i.data, mimeType: i.mimeType })) } : p.text, {
        ...(p.model ? { model: p.model } : {}),
        mode: p.mode,
        signal: turn.abort.signal,
        onDelta: ({ update }) => notify('turn/delta', { agentId: p.agentId, turnId: p.turnId, update: plain(update) }),
        local: { onToolApproval: approvalFor(p.agentId) }
      })
    )
  }

  function compact(p: { agentId: string; turnId: string }): Promise<{ runId: string }> {
    const tell = (update: CursorUpdate): void => notify('turn/delta', { agentId: p.agentId, turnId: p.turnId, update })
    return runTurn(
      p.agentId,
      p.turnId,
      async (a) => {
        if (!a.agent.summarize) throw new HostError(CURSOR_RPC.sdk, '这个版本的 Grok Build SDK 不能压缩上下文。', { message: '这个版本的 Grok Build SDK 不能压缩上下文。' })
        return a.agent.summarize()
      },
      (m) => {
        if (m['type'] !== 'summary') return
        if (m['status'] === 'running') tell({ type: 'summary-started' })
        else tell({ type: 'summary-completed', ...(m['status'] === 'error' ? { failed: true } : {}) })
      }
    )
  }

  async function steer(p: { agentId: string; turnId: string; text: string }): Promise<{ outcome: CursorSteerOutcome }> {
    const turn = agentOf(p.agentId).turn
    if (!turn || turn.turnId !== p.turnId || !turn.run?.steer || turn.cancelled) return { outcome: 'followup' }
    const r = await turn.run.steer(p.text)
    if (r === 'complete_delivered') return { outcome: 'delivered' }
    if (r === 'revert_to_followup') return { outcome: 'followup' }
    if (r.run) turn.followups.push(r.run)
    return { outcome: 'queued' }
  }

  async function cancel(p: { agentId: string; turnId: string }): Promise<Record<string, never>> {
    const turn = agents.get(p.agentId)?.turn
    if (!turn || turn.turnId !== p.turnId) return {}
    turn.cancelled = true
    turn.abort.abort()
    for (const r of [turn.run, ...turn.followups]) if (r) await r.cancel().catch((e) => log(`停止没有生效:${errorText(e)}`))
    return {}
  }

  async function oneShot(p: CursorOneShot): Promise<CursorOneShotResult> {
    const s = await sdk()
    const ac = new AbortController()
    oneShots.set(p.id, ac)
    const dir = await mkdtemp(join(opts.tmpRoot ?? tmpdir(), 'selena-cursor-'))
    let agent: SdkAgent | null = null
    try {
      const deny: SdkApproval = async () => ({ kind: 'rejected', reason: '这里只要文字回答,不能用工具。' })
      agent = await s.Agent.create({
        ...(p.apiKey ? { apiKey: p.apiKey } : {}),
        model: p.model,
        // 只要文字:一个工具都不给。
        tools: [],
        local: { cwd: p.cwd, store: new s.JsonlLocalAgentStore(dir), settingSources: [], onToolApproval: deny }
      })
      if (ac.signal.aborted) throw new HostError(CURSOR_RPC.sdk, '已停止')
      let text = ''
      const run = await agent.send(p.images?.length ? { text: p.prompt, images: p.images } : p.prompt, {
        signal: ac.signal,
        local: { onToolApproval: deny },
        ...(p.schema ? { outputSchema: p.schema } : {}),
        onDelta: ({ update }) => {
          if (update.type === 'text-delta' && typeof update.text === 'string') text += update.text
        }
      })
      const stop = (): void => void run.cancel().catch(() => {})
      if (ac.signal.aborted) stop()
      else ac.signal.addEventListener('abort', stop, { once: true })
      const r = await run.wait()
      if (r.status !== 'finished') {
        const info: CursorErrorInfo = r.error ?? { message: r.status === 'cancelled' ? '已停止' : 'Grok Build 没有给出结果。' }
        throw new HostError(CURSOR_RPC.sdk, info.message, info)
      }
      return { text: r.result || text, ...(r.structuredOutput !== undefined ? { structured: r.structuredOutput } : {}), ...(r.usage ? { usage: r.usage } : {}) }
    } finally {
      oneShots.delete(p.id)
      if (agent) closeQuietly(agent)
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  const methods: { [M in CursorMethod]: (p: CursorRequests[M]['params']) => Promise<CursorRequests[M]['result']> } = {
    initialize: async () => ({ sdkVersion: (await sdk()).version ?? '', nodeVersion: opts.nodeVersion ?? process.versions.node }),
    'agent/open': open,
    'agent/close': async (p) => {
      const a = agents.get(p.agentId)
      if (!a) return {}
      if (a.turn) await cancel({ agentId: p.agentId, turnId: a.turn.turnId })
      agents.delete(p.agentId)
      closeQuietly(a.agent)
      return {}
    },
    'turn/start': startTurn,
    'turn/steer': steer,
    'turn/cancel': cancel,
    'agent/compact': compact,
    'models/list': async (p) => ({ models: plain(await (await sdk()).Cursor.models.list(p.apiKey ? { apiKey: p.apiKey } : undefined)) }),
    oneshot: (p) => {
      const run = oneShot(p)
      const seen = run.catch(() => undefined).finally(() => oneShotRuns.delete(seen))
      oneShotRuns.add(seen)
      return run
    },
    'oneshot/cancel': async (p) => {
      oneShots.get(p.id)?.abort()
      return {}
    }
  }

  function closeQuietly(a: SdkAgent): void {
    try {
      a.close()
    } catch (e) {
      log(`关会话出错:${errorText(e)}`)
    }
  }

  return {
    handle(msg) {
      const id = msg['id']
      const method = msg['method']
      const hasId = typeof id === 'number' || typeof id === 'string'
      if (typeof method !== 'string') {
        if (!hasId) return
        const w = asks.get(id as number)
        if (!w) return
        if (msg['error']) w.reject(new Error(String(asRecord(msg['error'])['message'] ?? '出错')))
        else w.resolve(msg['result'])
        return
      }
      if (!hasId) return
      const fn = Object.hasOwn(methods, method) ? (methods[method as CursorMethod] as (p: unknown) => Promise<unknown>) : undefined
      if (!fn) {
        opts.send({ id, error: { code: -32601, message: `不认识的方法 ${method}` } })
        return
      }
      Promise.resolve()
        .then(() => fn(asRecord(msg['params'])))
        .then(
          (result) => opts.send({ id, result }),
          (e) => {
            if (e instanceof HostError) opts.send({ id, error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } })
            else opts.send({ id, error: { code: CURSOR_RPC.sdk, message: errorText(e), data: errorInfo(e) } })
          }
        )
    },
    async closeAll() {
      if (closed) return
      for (const ac of oneShots.values()) ac.abort()
      const all = [...agents.values()]
      await Promise.race([
        Promise.all([
          ...oneShotRuns,
          ...all.map(async (a) => {
            const t = a.turn
            if (!t) return
            t.cancelled = true
            t.abort.abort()
            await t.run?.cancel().catch(() => {})
          })
        ]),
        sleep(1000)
      ])
      closed = true
      agents.clear()
      for (const a of all) closeQuietly(a.agent)
      for (const w of [...asks.values()]) w.reject(new Error('宿主退出'))
    }
  }
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

/** SDK 给的错误里 JSON-RPC 带得走的那部分。 */
export function errorInfo(e: unknown): CursorErrorInfo {
  const r = asRecord(e)
  return {
    message: errorText(e),
    ...(typeof r['code'] === 'string' ? { code: r['code'] } : {}),
    ...(e instanceof Error && e.name && e.name !== 'Error' ? { name: e.name } : {}),
    ...(typeof r['status'] === 'number' ? { status: r['status'] } : {}),
    ...(typeof r['isRetryable'] === 'boolean' ? { retryable: r['isRetryable'] } : {})
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message || e.name : String(e)
}

function sumUsage(list: CursorUsage[]): CursorUsage | undefined {
  if (!list.length) return undefined
  const out: CursorUsage = {}
  for (const u of list) for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'] as const) if (typeof u[k] === 'number') out[k] = (out[k] ?? 0) + u[k]
  return out
}

/** SDK 给的对象里可能有 bigint / 类实例,过一遍 JSON。 */
function plain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x)) ?? 'null') as T
}

function anySignal(list: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(list.filter((s): s is AbortSignal => !!s))
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms)
    t.unref?.()
  })
}

function asRecord(v: unknown): Json {
  return v && typeof v === 'object' ? (v as Json) : {}
}
