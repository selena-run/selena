// ─────────────────────────────────────────────────────────────────────────────
// 把密钥 / sudo 送进一条 shell 命令(宿主这头)
// ─────────────────────────────────────────────────────────────────────────────
//
// 判定都在主进程(../cursor-secrets.ts),批准时随审批带回一份 `CursorShellGrant`;这里等 SDK 真的要跑那条命令时用上它:
// 换成改写过的命令、把值放进这一条的环境、边出边把输出里的值遮掉。
//
// 挂的位置是 SDK 执行 shell 的最里层(`shellCoreWrapper`):在审批**之后**、在写终端记录 / 回给模型**之前**,
// 所以值不会进 SDK 的存储和它写的日志文件。值走 `requestScopedEnv`,SDK 保证只给这一条,不进它替会话保存的 shell 状态。
// 这个选项不在 .d.ts 里(1.7.0 实测会原样传到)。升 SDK 版本要重核;没传到的话 `attached()` 是 false,用密钥的命令一律不放。
//
// R7:不许 import electron。

import type { CursorShellGrant } from '../cursor-protocol'

/** SDK 的 shell 执行器,只列用到的。 */
export interface ShellCoreEvent {
  type: string
  data?: string
  [k: string]: unknown
}
export interface ShellCoreOptions {
  command: string
  toolCallId?: string
  requestScopedEnv?: Record<string, string | undefined>
  outputFileFilter?: { write(s: string): string; end(): string }
  [k: string]: unknown
}
export interface ShellCore {
  execute(ctx: unknown, opts: ShellCoreOptions): AsyncIterable<ShellCoreEvent>
  getCwd(id?: unknown): unknown
  getWorkspacePath(): unknown
}

export interface ShellGrants {
  /** 交给 SDK 的包装。 */
  wrap: (core: ShellCore) => ShellCore
  /** SDK 真的用上了包装。 */
  attached(): boolean
  grant(toolCallId: string, g: CursorShellGrant): void
  /** 一轮结束:批了却没跑的作废(在跑的不动,后台命令可以比这一轮活得久)。 */
  settle(): void
}

/** 引用了密钥(和 secret-vault.ts 的 bashSecretRefs 同一个写法)。 */
const USES_SECRET = /\bSELENA_SECRET_(?!(?:NAMES|SOCK)\b)[A-Z]/

export function createShellGrants(onEnded: (toolCallId: string) => void): ShellGrants {
  const grants = new Map<string, CursorShellGrant>()
  let used = false

  async function* refuse(text: string): AsyncGenerator<ShellCoreEvent> {
    yield { type: 'stderr', data: `selena: ${text}\n` }
    yield { type: 'exit', code: 1, signal: null, aborted: false }
  }

  async function* run(core: ShellCore, ctx: unknown, opts: ShellCoreOptions, id: string, g: CursorShellGrant): AsyncGenerator<ShellCoreEvent> {
    try {
      if (opts.command !== g.original) {
        yield* refuse('要跑的命令和批准的不一样,没有执行。')
        return
      }
      const mask = g.mask ?? []
      const keep = g.keep ?? []
      const file = createStreamMask(mask, keep)
      const inner = opts.outputFileFilter
      const streams: Record<string, StreamMask> = { stdout: createStreamMask(mask, keep), stderr: createStreamMask(mask, keep) }
      const flush = function* (): Generator<ShellCoreEvent> {
        for (const type of ['stdout', 'stderr']) {
          const data = streams[type]!.end()
          if (data) yield { type, data }
        }
      }
      const events = core.execute(ctx, {
        ...opts,
        command: g.command,
        requestScopedEnv: { ...opts.requestScopedEnv, ...g.env },
        ...(mask.length
          ? {
              outputFileFilter: {
                write: (s: string) => (inner ? inner.write(file.write(s)) : file.write(s)),
                end: () => (inner ? inner.write(file.end()) + inner.end() : file.end())
              }
            }
          : {})
      })
      for await (const e of events) {
        const s = streams[e.type]
        if (s && typeof e.data === 'string') {
          const data = s.write(e.data)
          if (data) yield { ...e, data }
          continue
        }
        // 后面的输出被引擎截掉了:攒着的那一点可能是半个值,不要了。
        if (e.type === 'stdout_trimmed') streams['stdout']!.drop()
        else if (e.type === 'stderr_trimmed') streams['stderr']!.drop()
        else if (e.type === 'exit') yield* flush()
        yield e
      }
      yield* flush()
    } finally {
      onEnded(id)
    }
  }

  return {
    wrap(core) {
      used = true
      return {
        execute(ctx, opts) {
          const id = opts.toolCallId
          const g = id ? grants.get(id) : undefined
          if (id && g) {
            grants.delete(id)
            return run(core, ctx, opts, id, g)
          }
          // 没有批准带来的值:变量是空的,跑了也是错的。
          if (USES_SECRET.test(opts.command)) return refuse('这条命令引用了密钥,但没有经过 Selena 的注入,没有执行。')
          return core.execute(ctx, opts)
        },
        getCwd: (id) => core.getCwd(id),
        getWorkspacePath: () => core.getWorkspacePath()
      }
    },
    attached: () => used,
    grant: (id, g) => void grants.set(id, g),
    settle() {
      for (const id of [...grants.keys()]) {
        grants.delete(id)
        onEnded(id)
      }
    }
  }
}

export interface StreamMask {
  write(s: string): string
  end(): string
  /** 丢掉攒着的,之后照常。 */
  drop(): void
}

/**
 * 边出边遮。一个值可能被切在两块里,所以末尾「可能是某个值的开头」的那一截先攒着,等下一块来了再定。
 * `keep`(路径)原样放过,值恰好是路径的一段时不拆它 —— 规矩同 shared/secret-handles.ts 的 redactText。
 */
export function createStreamMask(mask: ReadonlyArray<readonly [string, string]>, keep: readonly string[]): StreamMask {
  // 同一个位置上:路径先于值,长的先于短的。
  const byLength = (a: { find: string }, b: { find: string }): number => b.find.length - a.find.length
  const pats = [
    ...keep.filter(Boolean).map((k) => ({ find: k, put: k })).sort(byLength),
    ...mask.filter(([n]) => n).map(([n, m]) => ({ find: n, put: m })).sort(byLength)
  ]
  const longest = Math.max(0, ...pats.map((p) => p.find.length))
  let buf = ''

  /** `from` 起,第一个「从这儿到末尾是某个串的开头(还没完)」的位置。 */
  function holdFrom(from: number): number {
    for (let i = Math.max(from, buf.length - longest + 1); i < buf.length; i++) {
      const c = buf.charCodeAt(i)
      const rest = buf.length - i
      if (pats.some((p) => p.find.length > rest && p.find.charCodeAt(0) === c && p.find.startsWith(buf.slice(i)))) return i
    }
    return buf.length
  }

  function take(final: boolean): string {
    let out = ''
    let pos = 0
    const next = pats.map((p) => buf.indexOf(p.find))
    let hold = final ? buf.length : holdFrom(0)
    for (;;) {
      let best = -1
      for (let i = 0; i < pats.length; i++) {
        if (next[i]! !== -1 && next[i]! < pos) next[i] = buf.indexOf(pats[i]!.find, pos)
        if (next[i]! !== -1 && (best === -1 || next[i]! < next[best]!)) best = i
      }
      if (best === -1 || next[best]! >= hold) break
      out += buf.slice(pos, next[best]!) + pats[best]!.put
      pos = next[best]! + pats[best]!.find.length
      if (!final && hold < pos) hold = holdFrom(pos)
    }
    out += buf.slice(pos, hold)
    buf = buf.slice(hold)
    return out
  }

  return {
    write(s) {
      if (!pats.length) return s
      buf += s
      return take(false)
    },
    end: () => take(true),
    drop: () => void (buf = '')
  }
}
