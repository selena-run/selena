// ─────────────────────────────────────────────────────────────────────────────
// EngineConnection —— 一个常驻引擎进程的 JSONL / JSON-RPC 连接(多引擎 R5,P1b-1)
// ─────────────────────────────────────────────────────────────────────────────
//
// Codex 的 `codex app-server` 和 Cursor 的 `agent acp` 都是 stdio 上一行一个 JSON 的 JSON-RPC:
// 我们发请求 / 通知,对面回响应、推通知,还会**反过来向我们发请求**(审批、提问)。这一层只管这些,
// 不认任何方法名;握手(Codex 的 initialize + initialized、ACP 的 initialize)由调用方在 `handshake` 里做。
//
// 设计见方案稿 设计文档 §4.2:
//   · 懒启动:第一次 ensure / request 才起进程;并发的 ensure 共用同一次启动。
//   · 引用计数 + 空闲回收:会话 `acquire()` 拿一张票,最后一张票放掉后 idleMs 没人再要就关进程。
//   · 崩溃:进程意外退出 → state 'crashed',所有在等的请求带 EngineCrashedError 拒掉,服务端请求的
//     handler 收到 abort,exit 监听者收到通知(driver 据此给会话推错误事件);下一次 ensure 重新起。
//
// **判消息种类不能写 `if (m.id)`**:Codex 服务端请求的 id 从 0 开始(§2.1a 实测),和我们的请求 id 是
// 两套空间。有 method 有 id(哪怕是 0)= 服务端请求;有 method 没 id = 通知;没 method 有 id = 响应。
//
// R7:这个文件不许 import electron(边界测试 harness/engine-boundary.test.ts 守着)。子进程由调用方注入
// (`spawn`),这里连 node:child_process 都不碰,测试用假进程跑。

/** 子进程最少要有的东西。node 的 ChildProcess(stdio 全是 pipe 时)满足它。 */
export interface EngineChild {
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream
  stderr?: NodeJS.ReadableStream | null
  pid?: number
  kill(signal?: NodeJS.Signals): boolean
  once(event: 'exit', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  once(event: 'error', fn: (err: Error) => void): unknown
}

export type EngineState = 'idle' | 'starting' | 'ready' | 'crashed'

export type JsonRpcId = number | string

/** 对面回了 `error`。 */
export class EngineRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown
  ) {
    super(message)
    this.name = 'EngineRpcError'
  }
}

/** 进程没了(崩溃、被杀、起不来、被 dispose)。 */
export class EngineCrashedError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null = null,
    readonly signal: string | null = null
  ) {
    super(message)
    this.name = 'EngineCrashedError'
  }
}

export interface EngineExitInfo {
  /** 是不是我们自己关的(dispose / 空闲回收)。false = 崩溃。 */
  expected: boolean
  code: number | null
  signal: string | null
  /** 起进程失败(ENOENT 之类)时的错误。 */
  error?: Error
  /** stderr 末尾(最多 STDERR_TAIL 字),给报错和 rawLog。 */
  stderrTail: string
}

/** 服务端请求的处理函数。回值 = `result`;抛 EngineRpcError 用它的 code,抛别的回 -32603。 */
export type ServerRequestHandler = (params: unknown, ctx: { id: JsonRpcId; signal: AbortSignal }) => Promise<unknown> | unknown

/** 握手第一步最多等多久。正常是几百毫秒;到点还没回就是卡住了,不设上限的话排在它后面的(发话、读历史)全跟着等。 */
export const HANDSHAKE_WAIT_MS = 20_000

export interface HandshakeApi {
  /** `waitMs` 到了还没回包就算失败。要等人的那种(登录)别给。 */
  request: <T = unknown>(method: string, params?: unknown, waitMs?: number) => Promise<T>
  notify: (method: string, params?: unknown) => void
}

export interface EngineConnectionOptions {
  /** 起进程。每次(重)启动调一次。 */
  spawn: () => EngineChild
  /** 进程起来之后、state 变 ready 之前做的握手。抛错 = 启动失败(进程会被杀掉)。 */
  handshake?: (api: HandshakeApi) => Promise<void>
  /** 发出去的每条消息带 `"jsonrpc": "2.0"`。ACP 要;Codex app-server 不带也认(12-22 实测)。 */
  jsonrpcField?: boolean
  /** 最后一张票放掉后多久关进程。缺省 10 分钟(拍脑袋的,§7)。0 = 立刻关。 */
  idleMs?: number
  /** dispose 时先关 stdin,等这么久还没退就 SIGTERM,再等这么久 SIGKILL。缺省 2000。 */
  killGraceMs?: number
  /** 一行最长多少字节;超了按协议错误杀进程。缺省 64MB。 */
  maxLineBytes?: number
  /** 对面发了解析不了 / 认不得形状的东西。只记录,不断连接。 */
  onProtocolError?: (detail: string) => void
  /** stderr 原文(rawLog 用)。 */
  onStderr?: (chunk: string) => void
  /**
   * 来了一个没有 handler 的服务端请求(已经回了 -32601)。新版本加了新的审批类型时靠它在会话里说一声(§4.5):
   * 回错误是 fail-closed 的那一半,让人知道是另一半。
   */
  onUnhandledRequest?: (method: string, params: unknown) => void
}

export interface EngineConnection {
  readonly state: EngineState
  /** 当前进程 pid(没在跑 → undefined)。 */
  readonly pid: number | undefined
  ensure(): Promise<void>
  /**
   * `onId`:这条请求的 JSON-RPC id 一定下来(写出去之前)就回调一次 —— 有的协议按 id 取消
   * (Codex 的 `thread/sample/cancel {requestId}`),调用方要拿到它。
   */
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal, onId?: (id: JsonRpcId) => void): Promise<T>
  notify(method: string, params?: unknown): Promise<void>
  onNotification(fn: (method: string, params: unknown) => void): () => void
  /** 一个方法只能有一个 handler;后注册的顶掉先注册的(返回的退订只退自己)。没有 handler 的请求回 -32601。 */
  onServerRequest(method: string, handler: ServerRequestHandler): () => void
  onExit(fn: (info: EngineExitInfo) => void): () => void
  /** 拿一张票:有票就不做空闲回收。返回的函数放票(重复调用无效)。 */
  acquire(): () => void
  dispose(): Promise<void>
}

const DEFAULT_IDLE_MS = 10 * 60_000
const DEFAULT_KILL_GRACE_MS = 2000
const DEFAULT_MAX_LINE = 64 * 1024 * 1024
const STDERR_TAIL = 4000

/** JSON-RPC 里 "Method not found"。 */
export const RPC_METHOD_NOT_FOUND = -32601
const RPC_INTERNAL_ERROR = -32603

interface Pending {
  method: string
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  cleanup: () => void
}

interface Run {
  child: EngineChild
  /** 这一轮进程是我们要关的。 */
  stopping: boolean
  exited: boolean
  exitPromise: Promise<void>
  serverAborts: Map<JsonRpcId, AbortController>
}

export function createEngineConnection(opts: EngineConnectionOptions): EngineConnection {
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const maxLine = opts.maxLineBytes ?? DEFAULT_MAX_LINE

  let state: EngineState = 'idle'
  let run: Run | null = null
  let starting: Promise<void> | null = null
  let nextId = 1
  const pending = new Map<JsonRpcId, Pending>()
  const notifyFns = new Set<(method: string, params: unknown) => void>()
  const handlers = new Map<string, ServerRequestHandler>()
  const exitFns = new Set<(info: EngineExitInfo) => void>()
  let tickets = 0
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let stderrTail = ''

  const protocolError = (d: string): void => opts.onProtocolError?.(d)

  function write(r: Run, msg: Record<string, unknown>): void {
    const body = opts.jsonrpcField ? { jsonrpc: '2.0', ...msg } : msg
    r.child.stdin.write(JSON.stringify(body) + '\n')
  }

  function rawRequest<T>(r: Run, method: string, params: unknown, signal?: AbortSignal, onId?: (id: JsonRpcId) => void): Promise<T> {
    if (r.exited) return Promise.reject(new EngineCrashedError(`引擎进程已退出,${method} 没发出去`))
    if (signal?.aborted) return Promise.reject(abortError(method))
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        pending.delete(id)
        reject(abortError(method))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort)
      })
      onId?.(id)
      write(r, params === undefined ? { id, method } : { id, method, params })
    })
  }

  function handleMessage(r: Run, m: unknown): void {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return protocolError(`不是 JSON 对象:${preview(m)}`)
    const o = m as Record<string, unknown>
    const hasId = o['id'] !== undefined && o['id'] !== null
    const method = o['method']
    if (typeof method === 'string') {
      if (hasId) return void handleServerRequest(r, o['id'] as JsonRpcId, method, o['params'])
      for (const fn of [...notifyFns]) {
        try {
          fn(method, o['params'])
        } catch (err) {
          protocolError(`通知 ${method} 的监听者抛了:${String(err)}`)
        }
      }
      return
    }
    if (!hasId) return protocolError(`既没有 method 也没有 id:${preview(o)}`)
    const id = o['id'] as JsonRpcId
    const p = pending.get(id)
    if (!p) return protocolError(`收到没人等的响应 id=${String(id)}`)
    pending.delete(id)
    p.cleanup()
    const err = o['error']
    if (err && typeof err === 'object') {
      const e = err as { code?: unknown; message?: unknown; data?: unknown }
      p.reject(new EngineRpcError(p.method, typeof e.code === 'number' ? e.code : RPC_INTERNAL_ERROR, String(e.message ?? '未知错误'), e.data))
    } else {
      p.resolve(o['result'])
    }
  }

  async function handleServerRequest(r: Run, id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const handler = handlers.get(method)
    if (!handler) {
      write(r, { id, error: { code: RPC_METHOD_NOT_FOUND, message: `Selena 不处理 ${method}` } })
      opts.onUnhandledRequest?.(method, params)
      return
    }
    const ac = new AbortController()
    r.serverAborts.set(id, ac)
    let reply: Record<string, unknown>
    try {
      const result = await handler(params, { id, signal: ac.signal })
      reply = { id, result: result === undefined ? null : result }
    } catch (err) {
      reply =
        err instanceof EngineRpcError
          ? { id, error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } }
          : { id, error: { code: RPC_INTERNAL_ERROR, message: err instanceof Error ? err.message : String(err) } }
    } finally {
      r.serverAborts.delete(id)
    }
    // 进程已经没了(handler 在等人答的时候崩了)→ 答案没处送,丢掉。
    if (!r.exited) write(r, reply)
  }

  function attach(child: EngineChild): Run {
    let onExited!: () => void
    const r: Run = {
      child,
      stopping: false,
      exited: false,
      exitPromise: new Promise<void>((res) => (onExited = res)),
      serverAborts: new Map()
    }
    stderrTail = ''
    let buf = ''
    child.stdout.setEncoding?.('utf8')
    child.stdout.on('data', (chunk: string | Buffer) => {
      if (r.exited) return
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          protocolError(`不是 JSON:${line.slice(0, 200)}`)
          continue
        }
        handleMessage(r, parsed)
        if (r.exited) return
      }
      if (buf.length > maxLine) {
        protocolError(`一行超过 ${maxLine} 字节还没结束,按协议错误关掉进程`)
        buf = ''
        r.stopping = false // 算崩溃:不是我们要关的
        child.kill('SIGKILL')
      }
    })
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk: string | Buffer) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrTail = (stderrTail + s).slice(-STDERR_TAIL)
      opts.onStderr?.(s)
    })
    // 写进已关的管道(EPIPE)走 exit 那条路,别让它变成未处理的 error 事件。
    child.stdin.on('error', () => {})
    let spawnError: Error | undefined
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (r.exited) return
      r.exited = true
      onExited()
      const expected = r.stopping
      const why = spawnError
        ? `引擎进程起不来:${spawnError.message}`
        : `引擎进程${expected ? '已关闭' : '意外退出'}(code=${code ?? 'null'}, signal=${signal ?? 'null'})`
      for (const [id, p] of pending) {
        pending.delete(id)
        p.cleanup()
        p.reject(new EngineCrashedError(why, code, signal))
      }
      for (const ac of r.serverAborts.values()) ac.abort()
      r.serverAborts.clear()
      if (run === r) {
        run = null
        state = expected ? 'idle' : 'crashed'
      }
      const info: EngineExitInfo = { expected, code, signal, stderrTail, ...(spawnError ? { error: spawnError } : {}) }
      for (const fn of [...exitFns]) {
        try {
          fn(info)
        } catch {
          /* 监听者自己的错不影响别的监听者 */
        }
      }
    }
    child.once('error', (err: Error) => {
      // spawn 失败(ENOENT)只发 error 不发 exit;运行中的 error(kill 失败之类)后面还会有 exit。
      spawnError ??= err
      if (child.pid === undefined) finish(null, null)
    })
    child.once('exit', finish)
    return r
  }

  async function start(): Promise<void> {
    clearIdle()
    state = 'starting'
    let r: Run
    try {
      r = attach(opts.spawn())
    } catch (err) {
      state = 'crashed'
      throw new EngineCrashedError(`引擎进程起不来:${err instanceof Error ? err.message : String(err)}`)
    }
    run = r
    try {
      if (opts.handshake) {
        await opts.handshake({
          request: <T>(method: string, params?: unknown, waitMs?: number) => atMost(rawRequest<T>(r, method, params), waitMs, method),
          notify: (method: string, params?: unknown) => {
            if (!r.exited) write(r, params === undefined ? { method } : { method, params })
          }
        })
      }
    } catch (err) {
      if (!r.exited) {
        // 握手失败:这个进程不能用。按崩溃处理(state 'crashed'),下次 ensure 重起。
        r.child.kill('SIGKILL')
        await r.exitPromise
      }
      if (run === r) run = null
      state = 'crashed'
      throw err instanceof EngineCrashedError ? err : new EngineCrashedError(`引擎握手失败:${err instanceof Error ? err.message : String(err)}`)
    }
    if (r.exited) throw new EngineCrashedError('引擎进程在握手后立刻退出了')
    state = 'ready'
    scheduleIdle()
  }

  function ensure(): Promise<void> {
    if (state === 'ready' && run && !run.exited) return Promise.resolve()
    if (!starting) {
      starting = start().finally(() => {
        starting = null
      })
    }
    return starting
  }

  function clearIdle(): void {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
  }

  function scheduleIdle(): void {
    clearIdle()
    if (tickets > 0 || !run || state !== 'ready') return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (tickets === 0 && pending.size === 0) void stop()
      else scheduleIdle()
    }, idleMs)
    ;(idleTimer as { unref?: () => void }).unref?.()
  }

  async function stop(): Promise<void> {
    clearIdle()
    const r = run
    if (!r) return
    r.stopping = true
    try {
      r.child.stdin.end()
    } catch {
      /* 已经关了 */
    }
    const grace = (ms: number): Promise<boolean> =>
      Promise.race([r.exitPromise.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), ms))])
    if (!(await grace(killGraceMs))) {
      r.child.kill('SIGTERM')
      if (!(await grace(killGraceMs))) {
        r.child.kill('SIGKILL')
        await r.exitPromise
      }
    }
  }

  return {
    get state() {
      return state
    },
    get pid() {
      return run && !run.exited ? run.child.pid : undefined
    },
    ensure,
    async request<T>(method: string, params?: unknown, signal?: AbortSignal, onId?: (id: JsonRpcId) => void): Promise<T> {
      await ensure()
      const r = run
      if (!r) throw new EngineCrashedError(`引擎进程不在,${method} 没发出去`)
      clearIdle()
      try {
        return await rawRequest<T>(r, method, params, signal, onId)
      } finally {
        scheduleIdle()
      }
    },
    async notify(method: string, params?: unknown): Promise<void> {
      await ensure()
      const r = run
      if (!r) throw new EngineCrashedError(`引擎进程不在,${method} 没发出去`)
      write(r, params === undefined ? { method } : { method, params })
    },
    onNotification(fn) {
      notifyFns.add(fn)
      return () => void notifyFns.delete(fn)
    },
    onServerRequest(method, handler) {
      handlers.set(method, handler)
      return () => {
        if (handlers.get(method) === handler) handlers.delete(method)
      }
    },
    onExit(fn) {
      exitFns.add(fn)
      return () => void exitFns.delete(fn)
    },
    acquire() {
      tickets++
      clearIdle()
      let released = false
      return () => {
        if (released) return
        released = true
        tickets--
        scheduleIdle()
      }
    },
    async dispose() {
      if (starting) await starting.catch(() => {})
      await stop()
      state = 'idle'
    }
  }
}

function atMost<T>(work: Promise<T>, waitMs: number | undefined, method: string): Promise<T> {
  if (waitMs === undefined) return work
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等了 ${Math.round(waitMs / 1000)} 秒,${method} 一直没有回应`)), waitMs)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

function abortError(method: string): Error {
  const e = new Error(`${method} 已取消`)
  e.name = 'AbortError'
  return e
}

function preview(v: unknown): string {
  try {
    return JSON.stringify(v).slice(0, 200)
  } catch {
    return String(v)
  }
}
