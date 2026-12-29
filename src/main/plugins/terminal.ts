// ─────────────────────────────────────────────────────────────────────────────
// 插件的 `terminal.open`:按插件给的命令和 env 开一路**核心的**终端(方案 §4.3 ③)。
// 不 import electron —— 窗口、pty 都由 index.ts 注入,这里只管状态和清洗,好在 vitest 里直接跑。
// ─────────────────────────────────────────────────────────────────────────────
//
// 时序:插件 open() → 这里登记一条 pending(命令和 env **只留在主进程**)→ 告诉渲染层「有一个插件
// 终端要开」(只带 termId / 标题 / 插件名)→ 渲染层把浮层挂上、量好行列,拿 termId 回来要 start
// → 这里按登记的命令起 pty。渲染层手上从来没有命令字符串,也就没有「改一下再发回来」这条路
// (和登录终端问 `auth:login-command` 是同一个理由)。
//
// open() 的 Promise 在 pty 退出、用户关掉浮层、插件被停、起不来这四种情况下回来,**一定回来**:
// 插件那边多半是 `await` 着它等「登录完了再查状态」。
//
// 每个插件同时只有一路。上一路已经结束、浮层还开着(用户在读最后几行输出)时再开,旧的那块让位。

import type { PluginTerminalView } from '../../shared/plugins'
export type { PluginTerminalView }

export interface PluginTerminalResult {
  /** pty 的退出码;没跑起来 / 被杀 = -1。 */
  code: number
  /** exit = 自己跑完;signal = 被杀(插件停了 / 窗口没了);closed = 用户关了浮层;failed = 起不来。 */
  reason: 'exit' | 'signal' | 'closed' | 'failed'
}

export interface PluginTerminalOpen {
  plugin: string
  owner: string
  title: string
  /** 已经拼好的整条命令(`claude` 那种也在 index.ts 里拼好了)。 */
  command: string
  env: Record<string, string>
}

/** index.ts 给的:渲染层拿 termId 回来要 start 时,用它那个 sender 起 pty。回 stop 函数;起不来回 null。 */
export type PluginTerminalStarter = (spec: {
  command: string
  env: Record<string, string>
  onExit: (info: { code: number; reason: 'exit' | 'signal' }) => void
}) => (() => void) | null

interface Entry {
  view: PluginTerminalView
  command: string
  env: Record<string, string>
  resolve: (r: PluginTerminalResult) => void
  stop: (() => void) | null
  done: boolean
}

export interface PluginTerminals {
  open(req: PluginTerminalOpen): Promise<PluginTerminalResult>
  /** 渲染层要 start。不认识 / 已经起过 / 已经结束的一律回 false(不重开)。 */
  attach(termId: string, start: PluginTerminalStarter): boolean
  /** 用户关了浮层。 */
  close(termId: string): void
  /** 插件停了:它那一路杀掉、浮层收掉。 */
  closeAllOf(plugin: string): void
  /** 还没起 pty 的那些(渲染层重载后补挂浮层用)。 */
  pending(): PluginTerminalView[]
}

export function pluginTermId(plugin: string): string {
  return `plugin-term:${plugin}`
}

export function createPluginTerminals(deps: {
  /** 有窗口能挂浮层吗。没有就当场拒 —— 不然 open() 会一直吊着。 */
  hasWindow(): boolean
  announce(view: PluginTerminalView): void
  /** 告诉渲染层这块浮层收掉。 */
  dismissed(termId: string): void
}): PluginTerminals {
  const entries = new Map<string, Entry>()

  const finish = (e: Entry, r: PluginTerminalResult): void => {
    if (e.done) return
    e.done = true
    e.resolve(r)
  }
  const drop = (termId: string): void => {
    if (entries.delete(termId)) deps.dismissed(termId)
  }

  return {
    open(req) {
      const termId = pluginTermId(req.plugin)
      const prev = entries.get(termId)
      if (prev && !prev.done) return Promise.reject(new Error('terminal.open:已经开着一路终端,等它结束或把它关掉'))
      if (!deps.hasWindow()) return Promise.reject(new Error('terminal.open:现在没有窗口,开不了终端'))
      if (prev) drop(termId)
      return new Promise<PluginTerminalResult>((resolve) => {
        const view: PluginTerminalView = { termId, plugin: req.plugin, owner: req.owner, title: req.title }
        entries.set(termId, { view, command: req.command, env: req.env, resolve, stop: null, done: false })
        deps.announce(view)
      })
    },
    attach(termId, start) {
      const e = entries.get(termId)
      if (!e || e.done || e.stop) return false
      const stop = start({
        command: e.command,
        env: e.env,
        onExit: ({ code, reason }) => finish(e, { code, reason })
      })
      if (!stop) {
        finish(e, { code: -1, reason: 'failed' })
        return false
      }
      e.stop = stop
      return true
    },
    close(termId) {
      const e = entries.get(termId)
      if (!e) return
      // 先认定是「用户关的」,再杀:杀的时候 onExit 会叫一声 signal,那一声不该盖掉 closed。
      finish(e, { code: -1, reason: 'closed' })
      e.stop?.()
      drop(termId)
    },
    closeAllOf(plugin) {
      const termId = pluginTermId(plugin)
      const e = entries.get(termId)
      if (!e) return
      finish(e, { code: -1, reason: 'signal' })
      e.stop?.()
      drop(termId)
    },
    pending() {
      return [...entries.values()].filter((e) => !e.done && !e.stop).map((e) => e.view)
    }
  }
}

// ── 清洗(bridge 用) ──────────────────────────────────────────────────────────

export const TERMINAL_COMMAND_MAX = 4000
export const TERMINAL_ENV_MAX = 32
export const TERMINAL_TITLE_MAX = 40
export const TERMINAL_CLAUDE_ARGS_MAX = 16
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export type TerminalOpenParams =
  | { title: string; env: Record<string, string>; command: string; claudeArgs?: undefined }
  | { title: string; env: Record<string, string>; command?: undefined; claudeArgs: string[] }

/**
 * `command`(交给 shell 跑的整条)和 `claude`(Selena 自带那份 claude 的参数)二选一。
 * env 不许 `SELENA_` 开头 —— 那是核心自己的口子(askpass 的 socket / helper 就挂在这上面),插件
 * 盖掉它们没有正当理由。
 */
export function sanitizeTerminalOpen(raw: unknown): TerminalOpenParams | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: '要一个对象 { command | claude, title?, env? }' }
  const o = raw as Record<string, unknown>
  const title = typeof o['title'] === 'string' ? o['title'].trim().slice(0, TERMINAL_TITLE_MAX) : ''
  const env: Record<string, string> = {}
  if (o['env'] !== undefined) {
    if (!o['env'] || typeof o['env'] !== 'object' || Array.isArray(o['env'])) return { error: 'env 要是 { 名字: 字符串 }' }
    const pairs = Object.entries(o['env'] as Record<string, unknown>)
    if (pairs.length > TERMINAL_ENV_MAX) return { error: `env 最多 ${TERMINAL_ENV_MAX} 个` }
    for (const [k, v] of pairs) {
      if (!ENV_KEY_RE.test(k)) return { error: `env 名字不合法:${k.slice(0, 64)}` }
      if (/^SELENA_/i.test(k)) return { error: `env 不能用 SELENA_ 开头(${k}),那是核心自己的` }
      if (typeof v !== 'string' || v.includes('\0') || v.length > TERMINAL_COMMAND_MAX) return { error: `env ${k} 的值要是不带 NUL、不超过 ${TERMINAL_COMMAND_MAX} 字的字符串` }
      env[k] = v
    }
  }
  const hasCmd = o['command'] !== undefined
  const hasClaude = o['claude'] !== undefined
  if (hasCmd === hasClaude) return { error: 'command 和 claude 要给且只给一个' }
  if (hasCmd) {
    const c = o['command']
    if (typeof c !== 'string' || !c.trim() || c.includes('\0') || c.length > TERMINAL_COMMAND_MAX) return { error: `command 要是非空、不带 NUL、不超过 ${TERMINAL_COMMAND_MAX} 字的字符串` }
    return { title, env, command: c }
  }
  const a = o['claude']
  if (!Array.isArray(a) || a.length > TERMINAL_CLAUDE_ARGS_MAX || a.some((x) => typeof x !== 'string' || x.includes('\0') || x.length > 200)) {
    return { error: `claude 要是不超过 ${TERMINAL_CLAUDE_ARGS_MAX} 个参数的字符串数组(每个 ≤200 字)` }
  }
  return { title, env, claudeArgs: a as string[] }
}
