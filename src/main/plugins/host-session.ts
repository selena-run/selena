// 主进程这一侧:一个插件宿主进程的**一代**。起进程 → 等 ready → 发 init → 收激活结果 → 转发
// 插件发来的 req → 退出时报告怎么退的。重启 = 扔掉这一代、开新的一代(manager.ts 决定什么时候)。
//
// 进程本身由 `spawn` 给(生产是 host-process.ts 的 utilityProcess,单测是假的),所以这里不碰 electron。

import type { HostPluginSpec, HostToMain, LinePort, MainToHost, MainToPlugin, PluginToMain } from './protocol'
import { CALL_TIMEOUT_MS } from './protocol'
import { reapChildren, type ChildNote } from './host-children'

/** 主进程这一端的插件专线。 */
export type MainLine = LinePort<PluginToMain, MainToPlugin>

/** 宿主进程的最小接口。utilityProcess 和测试里的假进程都实现它。 */
export interface HostProc {
  readonly pid: number | undefined
  postMessage(msg: MainToHost): void
  /**
   * 发 `init`,同时开 `msg.plugins.length` 条专线、把宿主那一端随消息转交过去;返回主进程这一端,
   * 顺序和 `msg.plugins` 一一对应。插件的 `req` 只从这里来(protocol.ts 文件头的「身份」)。
   */
  postInit(msg: Extract<MainToHost, { t: 'init' }>): MainLine[]
  onMessage(cb: (msg: HostToMain) => void): void
  onExit(cb: (code: number | null) => void): void
  onStderr(cb: (chunk: string) => void): void
  kill(): void
}

export interface HostExitInfo {
  code: number | null
  /** 是我们让它退的(stop)还是自己死的。 */
  expected: boolean
  stderrTail: string
  /** 退出那一刻正在 activate 的插件 —— 多半就是凶手。 */
  activating: string | null
}

export interface HostSessionEvents {
  onActivating(plugin: string): void
  onActivated(plugin: string, ok: boolean, error?: string, detail?: string): void
  onSettled(): void
  onLog(plugin: string | null, level: 'info' | 'warn' | 'error', text: string): void
  onExit(info: HostExitInfo): void
}

export interface HostSessionOptions {
  spawn: () => HostProc
  apiVersion: string
  specs: HostPluginSpec[]
  /** 插件调 Selena API。抛出的错误原文回给插件。能力闸在调用方(manager)里做。 */
  handleRequest: (plugin: string, method: string, params: unknown) => Promise<unknown>
  events: HostSessionEvents
  /** 等 ready 的上限。宿主连 ready 都发不出来 = 入口本身坏了(产物缺文件之类)。 */
  readyTimeoutMs?: number
  /** stop() 等它自己收尾的上限,过了就 kill。 */
  stopTimeoutMs?: number
  /** 回收插件子进程用的 kill(单测换掉);缺省 process.kill。 */
  killPid?: (pid: number, signal?: NodeJS.Signals | 0) => unknown
}

export interface HostSession {
  readonly pid: number | undefined
  alive(): boolean
  /** `signal` 中止 = 发 `cancel` 给宿主并立刻以「已取消」拒掉。 */
  call(plugin: string, method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>
  /** 单向事件(见 protocol.ts 的 `event`)。进程没了就丢掉。 */
  notify(plugin: string, name: string, payload: unknown): void
  /** 让它收尾退出;超时就 kill。resolve 时进程已经没了。 */
  stop(): Promise<void>
}

const STDERR_TAIL_MAX = 4096

export function startHostSession(opts: HostSessionOptions): HostSession {
  const proc = opts.spawn()
  const ev = opts.events
  let alive = true
  let stopping = false
  let activating: string | null = null
  let stderrTail = ''
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const exitWaiters: Array<() => void> = []
  /** 插件起的、还没报退出的子进程。 */
  const children = new Map<number, ChildNote>()
  const lines: MainLine[] = []
  let inited = false

  /** 一条专线上来的 `req`:是谁由线定,消息里自报什么都不看。 */
  function serveLine(plugin: string, line: MainLine): void {
    line.onMessage((msg) => {
      if (msg?.t !== 'req') return
      const { id, method, params } = msg
      opts.handleRequest(plugin, method, params).then(
        (value) => alive && line.post({ t: 'res', id, ok: true, value: value ?? null }),
        (e: unknown) => alive && line.post({ t: 'res', id, ok: false, error: e instanceof Error ? e.message : String(e) })
      )
    })
  }

  const readyTimer = setTimeout(() => {
    stderrTail += `\n[selena] 插件宿主 ${Math.round((opts.readyTimeoutMs ?? 10_000) / 1000)} 秒内没有就绪,强制结束`
    proc.kill()
  }, opts.readyTimeoutMs ?? 10_000)

  proc.onStderr((chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_MAX)
  })

  proc.onMessage((msg) => {
    switch (msg.t) {
      case 'ready': {
        clearTimeout(readyTimer)
        if (inited) return // 只 init 一次:再来的 ready 是伪造的
        inited = true
        const got = proc.postInit({ t: 'init', apiVersion: opts.apiVersion, plugins: opts.specs })
        opts.specs.forEach((s, i) => {
          const line = got[i]
          if (!line) return
          lines.push(line)
          serveLine(s.id, line)
        })
        return
      }
      case 'activating':
        activating = msg.plugin
        ev.onActivating(msg.plugin)
        proc.postMessage({ t: 'go', plugin: msg.plugin })
        return
      case 'activated':
        if (activating === msg.plugin) activating = null
        if (msg.ok) ev.onActivated(msg.plugin, true)
        else ev.onActivated(msg.plugin, false, msg.error, msg.detail)
        return
      case 'settled':
        activating = null
        ev.onSettled()
        return
      case 'log':
        ev.onLog(msg.plugin, msg.level, msg.text)
        return
      case 'res': {
        const p = pending.get(msg.id)
        if (!p) return
        pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.value)
        else p.reject(new Error(msg.error))
        return
      }
      case 'bye':
        return
      case 'child':
        children.set(msg.pid, { pid: msg.pid, group: msg.group, plugin: msg.plugin })
        return
      case 'child-exit':
        children.delete(msg.pid)
        return
      default: {
        // 共用通道上的 `req`(以前的格式,或者插件拿 process.parentPort 冒充别人)走不到 handleRequest。
        const t = (msg as { t?: unknown }).t
        ev.onLog(null, 'warn', `插件宿主的共用通道上来了不认的消息(t=${String(t)}),已丢弃 —— 插件调 API 只走自己的专线`)
        return
      }
    }
  })

  proc.onExit((code) => {
    if (!alive) return
    alive = false
    clearTimeout(readyTimer)
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error('插件宿主进程已退出'))
    }
    pending.clear()
    for (const line of lines.splice(0)) line.close()
    // 插件留下的子进程:宿主已经没了,deactivate 能收的都收过了,剩下的由这里收(host-children.ts)。
    for (const k of reapChildren([...children.values()], opts.killPid)) {
      ev.onLog(k.plugin, 'warn', `插件宿主退出时,插件起的子进程 ${k.pid}${k.group ? '(进程组)' : ''} 还活着,已结束它`)
    }
    children.clear()
    ev.onExit({ code, expected: stopping, stderrTail, activating })
    for (const w of exitWaiters.splice(0)) w()
  })

  return {
    get pid() {
      return proc.pid
    },
    alive: () => alive,
    call(plugin, method, params, timeoutMs = CALL_TIMEOUT_MS, signal) {
      if (!alive) return Promise.reject(new Error('插件宿主进程没在跑'))
      if (signal?.aborted) return Promise.reject(new Error('已取消'))
      const id = nextId++
      return new Promise((resolve, reject) => {
        const onAbort = (): void => {
          const p = pending.get(id)
          if (!p) return
          pending.delete(id)
          clearTimeout(p.timer)
          if (alive) proc.postMessage({ t: 'cancel', id })
          reject(new Error('已取消'))
        }
        const done =
          <T>(f: (v: T) => void) =>
          (v: T): void => {
            signal?.removeEventListener('abort', onAbort)
            f(v)
          }
        const timer = setTimeout(() => {
          pending.delete(id)
          signal?.removeEventListener('abort', onAbort)
          if (alive) proc.postMessage({ t: 'cancel', id })
          reject(new Error(`插件 ${plugin} 的 ${method} ${Math.round(timeoutMs / 1000)} 秒没回`))
        }, timeoutMs)
        pending.set(id, { resolve: done(resolve), reject: done(reject), timer })
        signal?.addEventListener('abort', onAbort, { once: true })
        proc.postMessage({ t: 'call', id, plugin, method, params })
      })
    },
    notify(plugin, name, payload) {
      if (!alive) return
      proc.postMessage({ t: 'event', plugin, name, payload })
    },
    stop() {
      if (!alive) return Promise.resolve()
      stopping = true
      return new Promise<void>((resolve) => {
        exitWaiters.push(resolve)
        try {
          proc.postMessage({ t: 'shutdown' })
        } catch {
          proc.kill()
        }
        setTimeout(() => {
          if (alive) proc.kill()
        }, opts.stopTimeoutMs ?? 3_000)
      })
    }
  }
}
