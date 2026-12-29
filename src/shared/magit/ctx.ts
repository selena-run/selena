// 一次刷新里反复要用的仓库底子:分支 / 远端 / 配置 / HEAD。一趟取齐,别的地方只查表。

/** 引擎只经这一个口子摸仓库 —— 生产里接 git-run(本机与执行节点都认),测试里接裸 git。 */
export interface GitIo {
  root: string
  /** 只读 git。失败回 null(很多探测拿失败当答案)。 */
  read(args: string[], opts?: { stdin?: string; okCodes?: number[] }): Promise<string | null>
  file(path: string): Promise<string | null>
  list(dir: string): Promise<string[]>
}

export interface Ref {
  name: string
  oid: string
  sym: string
}

export interface Ctx {
  io: GitIo
  gitDir: string
  /** 当前分支短名;HEAD 分离时为 null。 */
  branch: string | null
  /** HEAD 的完整 hash;还没有提交时为 null。 */
  head: string | null
  refs: Map<string, Ref>
  cfg(key: string): string | null
  cfgAll(key: string): string[]
  remotes: string[]
  /** 缩写 hash 的长度。 */
  abbrev: number
}

/** magit 每条 git 前都带的那几个 `-c`(少了 `--no-pager`:子进程没有终端)。 */
export const GLOBAL_ARGS = [
  '-c', 'core.preloadIndex=true',
  '-c', 'log.showSignature=false',
  '-c', 'color.ui=false',
  '-c', 'color.diff=false',
  '-c', 'diff.noPrefix=false',
  '-c', 'core.quotePath=false'
]

export const lines = (s: string | null): string[] => (s ? s.replace(/\n$/, '').split('\n').filter((x, _i, a) => x !== '' || a.length > 1) : [])
export const first = (s: string | null): string => (s ?? '').split('\n')[0]

export async function loadCtx(io: GitIo): Promise<Ctx> {
  const [refsOut, cfgOut, sym, head, dir] = await Promise.all([
    io.read(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)']),
    io.read(['config', '--list', '-z']),
    io.read(['symbolic-ref', '--short', '-q', 'HEAD']),
    io.read(['rev-parse', '--verify', '-q', 'HEAD']),
    io.read(['rev-parse', '--absolute-git-dir'])
  ])
  const refs = new Map<string, Ref>()
  for (const l of lines(refsOut)) {
    const [name, oid, s] = l.split('\0')
    if (name) refs.set(name, { name, oid, sym: s ?? '' })
  }
  const conf = new Map<string, string[]>()
  for (const e of (cfgOut ?? '').split('\0')) {
    if (!e) continue
    const i = e.indexOf('\n')
    // 没有等号的键(`[a] b`)在 -z 里没有换行,含义是 true。
    const k = i < 0 ? e : e.slice(0, i)
    const v = i < 0 ? 'true' : e.slice(i + 1)
    const had = conf.get(k)
    if (had) had.push(v)
    else conf.set(k, [v])
  }
  const cfgAll = (key: string): string[] => conf.get(normKey(key)) ?? []
  const remotes = [...conf.keys()].flatMap((k) => /^remote\.(.+)\.(url|fetch)$/.exec(k)?.[1] ?? [])
  const short = head ? first(await io.read(['rev-parse', '--short', 'HEAD'])) : ''
  return {
    io,
    gitDir: first(dir),
    branch: first(sym) || null,
    head: first(head) || null,
    refs,
    cfg: (k) => cfgAll(k).at(-1) ?? null,
    cfgAll,
    remotes: [...new Set(remotes)].sort(),
    abbrev: short.length || 7
  }
}

/** git 把「段」和「变量」两头小写,中间(分支名、远端名)原样。 */
export function normKey(key: string): string {
  const a = key.indexOf('.')
  const b = key.lastIndexOf('.')
  if (a < 0) return key.toLowerCase()
  return key.slice(0, a).toLowerCase() + key.slice(a, b) + key.slice(b).toLowerCase()
}

/** `branch@{upstream}` 的短名;没有(或那条 ref 不在)回 null。 */
export function upstreamOf(c: Ctx, branch: string | null = c.branch): string | null {
  if (!branch) return null
  const remote = c.cfg(`branch.${branch}.remote`)
  const merge = c.cfg(`branch.${branch}.merge`)
  if (!remote || !merge) return null
  if (remote === '.') return c.refs.has(merge) ? merge.replace(/^refs\/heads\//, '') : null
  for (const spec of c.cfgAll(`remote.${remote}.fetch`)) {
    const [src, dst] = spec.replace(/^\+/, '').split(':')
    if (!dst) continue
    const star = src.indexOf('*')
    let full: string | null = null
    if (star < 0) full = src === merge ? dst : null
    else if (merge.startsWith(src.slice(0, star)) && merge.endsWith(src.slice(star + 1)))
      full = dst.replace('*', merge.slice(star, merge.length - (src.length - star - 1)))
    if (full && c.refs.has(full)) return full.replace(/^refs\/(remotes|heads)\//, '')
  }
  return null
}

export function pushRemoteOf(c: Ctx, branch: string | null = c.branch): string | null {
  return (branch && c.cfg(`branch.${branch}.pushremote`)) || c.cfg('remote.pushdefault')
}

/** 推送目标 `<remote>/<branch>`(不保证存在)。 */
export function pushTargetOf(c: Ctx, branch: string | null = c.branch): string | null {
  const r = pushRemoteOf(c, branch)
  return r && branch ? `${r}/${branch}` : null
}

export const hasRemoteRef = (c: Ctx, short: string | null): boolean => !!short && c.refs.has(`refs/remotes/${short}`)
