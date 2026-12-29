// 命令看得见的世界:point 在哪、选中了什么、菜单带了哪些参数、怎么问人、怎么跑 git。
// 命令本身是纯逻辑(不碰 electron / DOM),渲染层和测试各给一份 Cx 就能跑同一份代码。
import type { BufferReq, Section, Span } from './buffer'
import type { Ctx, GitIo } from './ctx'
import { spanText } from './buffer'
import { upstreamOf } from './ctx'
import { MENUS } from './spec.gen'

export interface GitOut {
  ok: boolean
  code: number
  out: string
  err: string
}

/** 交互式 rebase 的 todo 列表怎么改;不给就交给人编辑。 */
export type Todo =
  | { act: 'keep' }
  /** 只动第一条 pick(选中的提交永远排在最前)。 */
  | { act: 'edit' | 'reword' | 'remove' }
  | { act: 'drop'; hashes: string[] }

export interface RunOpts {
  stdin?: string
  /** 用一份临时索引(名字),不碰仓库自己的。 */
  index?: string
  /** GIT_COMMITTER_DATE。 */
  date?: string
  todo?: Todo
  /** 提交说明不问人,原样收下(GIT_EDITOR=true)。 */
  noedit?: boolean
  /** `-c commit.gpgsign=false`。 */
  nosign?: boolean
  /** 换个目录跑(子模块 / 刚 clone 出来的库);相对路径从仓库根算。 */
  dir?: string
  /** 失败不当回事(magit-call-git 后面不看退出码的那些)。 */
  quiet?: boolean
}

export type FsOp =
  | { op: 'trash'; files: string[] }
  | { op: 'append'; where: 'top' | 'gitdir' | 'system' | { sub: string }; line: string }
  | { op: 'write'; path: string; text: string }
  | { op: 'mv'; from: string; to: string }
  | { op: 'mkdir'; path: string }
  | { op: 'exists'; path: string }
  | { op: 'move-reflog'; from: string; to: string }
  | { op: 'drop-index'; index: string }
  | { op: 'bisect-output'; text: string | null }

export interface ReadOpts {
  def?: string | null
  init?: string | null
  /** 必须是候选之一。 */
  must?: boolean
  /** 逗号等分隔的多选。 */
  multi?: boolean
}

export interface Cx {
  cmd: string
  /** C-u → 4,C-u C-u → 16,数字就是数字;没按是 null。 */
  arg: number | null
  /** 从哪张菜单里点出来的。 */
  menu: string | null
  buf: BufferReq
  /** 根 → point 所在段。 */
  at: Section[]
  /** point 压着的那一小段文字。 */
  span: Span | null
  /** point 在 hunk 正文的第几行(raw 的下标);在标题上是 null。 */
  raw: number | null
  /** point 在这一行的第几列。 */
  col: number
  /** 选中的同级段(按画面顺序)。 */
  region: Section[] | null
  /** hunk 正文里选中的行 [起, 止](含两端)。 */
  lines: [number, number] | null
  c: Ctx
  io: GitIo
  /** 重取仓库底子(前一步改过分支 / 配置之后)。 */
  fresh(): Promise<Ctx>
  /** 菜单上开着的参数;不是从那张菜单来的,给它存下来的默认值。 */
  args(menu: string): string[]
  files(menu: string): string[]
  read(prompt: string, choices: string[], o?: ReadOpts): Promise<string>
  text(prompt: string, o?: ReadOpts): Promise<string>
  num(prompt: string, def?: number): Promise<number>
  /** 问一个路径。`dir` 真 = 目录。 */
  path(prompt: string, o?: { dir?: boolean; def?: string; base?: string; must?: boolean }): Promise<string>
  yn(prompt: string): Promise<boolean>
  char(prompt: string, keys: string): Promise<string>
  git(argv: string[], o?: RunOpts): Promise<GitOut>
  fs(op: FsOp): Promise<{ ok: boolean; out?: string; error?: string }>
  /** 打开一屏;`focus` 是打开后把 point 放到哪个提交上。 */
  open(req: BufferReq, focus?: string): void
  /** 只改当前这一屏的参数再刷新,不进前进 / 后退的历史。 */
  set(patch: Partial<BufferReq>): void
  /** 看一份文件:rev 给 `{worktree}` 是工作区那份,`{index}` 是暂存区,其余是提交。 */
  visit(file: string, rev: string, line?: number, col?: number): void
  /** 两份并排比(ediff)。rev 的写法同 visit。 */
  compare(a: { file: string; rev: string }, b: { file: string; rev: string }): void
  /** 一屏纯文字(shortlog、request-pull …)。 */
  show(title: string, text: string): void
  /** 打开另一个目录的 status(worktree / submodule)。 */
  status(dir: string): void
  msg(s: string): void
  copy(s: string): void
  browse(url: string): void
  /** 让人在 log 里挑一个提交(`%p` 换成选中键)。 */
  pick(msg: string, initial?: string | null): Promise<string>
  /** point 挪到第一个这种类型(、这个值)的段上;没有给 false。 */
  jump(type: string, v?: string, expand?: boolean): boolean
  /** 换一条命令接着跑。 */
  call(cmd: string): Promise<void>
  /** 界面自己的事(光标、折叠、margin …),名字就是 magit 命令名。 */
  ui(cmd: string, v?: string): void
  other(mode: BufferReq['mode']): BufferReq | null
}

export type Cmd = (x: Cx) => Promise<void>
export type Cmds = Record<string, Cmd>

/** 按 C-g / Esc。什么都不说。 */
export class Quit extends Error {
  constructor() { super('Quit') }
}
/** magit 的 user-error:一句话,底部显示。 */
export class UserError extends Error {}

export function die(msg: string): never {
  throw new UserError(msg)
}

export const here = (x: Cx): Section | undefined => x.at.at(-1)
export const valueIf = (x: Cx, ...types: string[]): string | null => {
  const s = here(x)
  return s && types.includes(s.t) ? s.v ?? null : null
}
export const parent = (x: Cx, n = 1): Section | undefined => x.at.at(-1 - n)
export const within = (x: Cx, t: string): boolean => x.at.some((s) => s.t === t)

/** 选中的那几段的值;类型对不上(或 `many` 时只有一段)就当没选。 */
export function regionValues(x: Cx, types: string[], many = false): string[] | null {
  const r = x.region
  if (!r?.length || !r.every((s) => types.includes(s.t))) return null
  if (many && r.length < 2) return null
  return r.map((s) => s.v ?? '')
}

export async function q(x: Cx, ...args: string[]): Promise<string | null> {
  const r = await x.io.read(args)
  return r === null ? null : r.replace(/\n$/, '')
}
export async function qLines(x: Cx, ...args: string[]): Promise<string[]> {
  return ((await q(x, ...args)) ?? '').split('\n').filter(Boolean)
}
export async function qItems(x: Cx, ...args: string[]): Promise<string[]> {
  return ((await x.io.read(args)) ?? '').split('\0').filter(Boolean)
}

/** git 失败就停在这里(消息已经由 host 显示)。 */
export async function must(x: Cx, argv: string[], o?: RunOpts): Promise<GitOut> {
  const r = await x.git(argv, o)
  if (!r.ok) throw new GitFailed(r)
  return r
}
export class GitFailed extends Error {
  constructor(readonly res: GitOut) { super(res.err || `git exited with ${res.code}`) }
}

// ── 仓库里有什么 ────────────────────────────────────────────────────────────────

const short = (x: Cx, prefix: string): string[] =>
  [...x.c.refs.values()].filter((r) => r.name.startsWith(prefix) && !r.sym).map((r) => r.name.slice(prefix.length))

export const localBranches = (x: Cx): string[] => short(x, 'refs/heads/')
export const remoteBranches = (x: Cx, remote?: string): string[] =>
  short(x, 'refs/remotes/').filter((b) => !remote || b.startsWith(remote + '/'))
export const branches = (x: Cx): string[] => [...localBranches(x), ...remoteBranches(x)]
export const tags = (x: Cx): string[] => short(x, 'refs/tags/').sort(versionDesc)
export const refnames = (x: Cx): string[] => [...branches(x), ...tags(x)]

function versionDesc(a: string, b: string): number {
  const pa = a.split(/(\d+)/), pb = b.split(/(\d+)/)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const u = pa[i] ?? '', v = pb[i] ?? ''
    if (u === v) continue
    const nu = Number(u), nv = Number(v)
    return i % 2 && nu !== nv ? nv - nu : u < v ? 1 : -1
  }
  return 0
}

export async function specials(x: Cx): Promise<string[]> {
  const have = new Set(await x.io.list(x.c.gitDir))
  return ['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].filter((n) => have.has(n))
}

export const upstream = (x: Cx, b?: string | null): string | null => upstreamOf(x.c, b ?? x.c.branch)
export const splitRemote = (x: Cx, b: string): [string, string] | null => {
  const r = x.c.remotes.filter((m) => b.startsWith(m + '/')).sort((p, s) => s.length - p.length)[0]
  return r ? [r, b.slice(r.length + 1)] : null
}

export function mainBranch(x: Cx): string | null {
  const have = localBranches(x)
  return [x.c.cfg('init.defaultBranch'), 'main', 'master', 'trunk', 'development'].find((b) => b && have.includes(b)) ?? null
}

export async function previousBranch(x: Cx): Promise<string | null> {
  for (let i = 1; i <= 20; i++) {
    const h = await q(x, 'rev-parse', '--verify', '-q', `@{-${i}}`)
    if (!h) return null
    const b = await q(x, 'rev-parse', '--abbrev-ref', `@{-${i}}`)
    if (b && b !== x.c.branch && b !== 'HEAD') return b
  }
  return null
}

export function primaryRemote(x: Cx): string | null {
  return [x.c.cfg('magit.primaryRemote'), 'upstream', 'origin'].find((r) => r && x.c.remotes.includes(r)) ?? null
}
export function branchRemote(x: Cx, b: string | null = x.c.branch): string | null {
  const r = b && x.c.cfg(`branch.${b}.remote`)
  return r && r !== '.' && x.c.remotes.includes(r) ? r : null
}
/** magit-get-current-remote */
export const currentRemote = (x: Cx): string | null =>
  branchRemote(x) ?? (x.c.remotes.length === 1 ? x.c.remotes[0] : primaryRemote(x))
/** magit-get-some-remote */
export const someRemote = (x: Cx): string | null => {
  const m = mainBranch(x)
  return branchRemote(x) ?? (m ? branchRemote(x, m) : null) ?? primaryRemote(x) ?? x.c.remotes[0] ?? null
}

export const isAncestor = async (x: Cx, a: string, b: string): Promise<boolean> =>
  (await q(x, 'merge-base', '--is-ancestor', a, b)) !== null
export const revParse = async (x: Cx, r: string): Promise<string | null> =>
  (await q(x, 'rev-parse', '--verify', '-q', r)) || null
export const revEq = async (x: Cx, a: string, b: string): Promise<boolean> => {
  const [p, s] = await Promise.all([revParse(x, a), revParse(x, b)])
  return !!p && p === s
}
export const revShort = async (x: Cx, r: string): Promise<string> => (await q(x, 'rev-parse', '--short', r)) || r
export const revFormat = async (x: Cx, f: string, r = 'HEAD', ...more: string[]): Promise<string> =>
  (await q(x, 'log', '-1', '--no-walk', `--format=${f}`, ...more, r, '--')) ?? ''
/** 短名补全成 refs/…;对不上给 null。 */
export const fullRef = (x: Cx, name: string): string | null =>
  [name, `refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`].find((n) => x.c.refs.has(n)) ?? null
export const isBranch = (x: Cx, b: string): boolean => x.c.refs.has(`refs/heads/${b}`) || x.c.refs.has(`refs/remotes/${b}`)

export const stagedFiles = (x: Cx): Promise<string[]> => qItems(x, 'diff', '-z', '--name-only', '--cached')
export const unstagedFiles = (x: Cx, ...files: string[]): Promise<string[]> =>
  qItems(x, 'diff', '-z', '--name-only', ...(files.length ? ['--', ...files] : []))
export const untrackedFiles = (x: Cx, all = false, ...files: string[]): Promise<string[]> =>
  qItems(x, 'ls-files', '-z', '--others', ...(all ? [] : ['--exclude-standard']), ...(files.length ? ['--', ...files] : []))
export const trackedFiles = (x: Cx): Promise<string[]> => qItems(x, 'ls-files', '-z')
export const unmergedFiles = (x: Cx): Promise<string[]> => qItems(x, 'diff', '-z', '--name-only', '--diff-filter=U')
export const anyStaged = async (x: Cx, ...f: string[]): Promise<boolean> =>
  (await qItems(x, 'diff', '-z', '--name-only', '--cached', ...(f.length ? ['--', ...f] : []))).length > 0
export const anyUnstaged = async (x: Cx, ...f: string[]): Promise<boolean> => (await unstagedFiles(x, ...f)).length > 0
export const anyModified = async (x: Cx, skipModules = false): Promise<boolean> => {
  const f = skipModules ? ['--ignore-submodules'] : []
  return !!(await q(x, 'diff', '--name-only', '--cached', ...f)) || !!(await q(x, 'diff', '--name-only', ...f))
}

/** `文件 → [原名, X, Y]`(porcelain v1)。 */
export async function fileStatus(x: Cx, ...files: string[]): Promise<Map<string, [string | null, string, string]>> {
  const items = await qItems(x, 'status', '--porcelain', '-z', '--untracked-files=all', ...(files.length ? ['--', ...files] : []))
  const m = new Map<string, [string | null, string, string]>()
  for (let i = 0; i < items.length; i++) {
    const e = items[i]
    const X = e[0], Y = e[1]
    const f = e.slice(3)
    m.set(f, [X === 'R' || X === 'C' ? items[++i] : null, X, Y])
  }
  return m
}

/** 已经在公共分支上的提交,改它要先确认。 */
export async function publishedIn(x: Cx, rev = 'HEAD'): Promise<string[]> {
  const out: string[] = []
  for (const b of ['origin/master', 'origin/main']) if (x.c.refs.has(`refs/remotes/${b}`) && (await isAncestor(x, rev, b))) out.push(b)
  return out
}

export const inGitDir = async (x: Cx, p: string): Promise<boolean> => {
  const i = p.lastIndexOf('/')
  const dir = i < 0 ? x.c.gitDir : `${x.c.gitDir}/${p.slice(0, i)}`
  return (await x.io.list(dir)).includes(p.slice(i + 1))
}
export const gitDirLine = async (x: Cx, p: string): Promise<string | null> =>
  (await x.io.file(`${x.c.gitDir}/${p}`))?.split('\n')[0] || null
export const rebasing = async (x: Cx): Promise<boolean> =>
  (await inGitDir(x, 'rebase-merge')) || (await inGitDir(x, 'rebase-apply/onto'))
export const applying = (x: Cx): Promise<boolean> => inGitDir(x, 'rebase-apply/applying')
const todoIs = async (x: Cx, w: string): Promise<boolean> => ((await gitDirLine(x, 'sequencer/todo')) ?? '').startsWith(w)
export const picking = async (x: Cx): Promise<boolean> => (await inGitDir(x, 'CHERRY_PICK_HEAD')) || todoIs(x, 'pick')
export const reverting = async (x: Cx): Promise<boolean> => (await inGitDir(x, 'REVERT_HEAD')) || todoIs(x, 'revert')
export const merging = (x: Cx): Promise<boolean> => inGitDir(x, 'MERGE_HEAD')
export const bisecting = (x: Cx): Promise<boolean> => inGitDir(x, 'BISECT_LOG')

// ── point 上是什么 ──────────────────────────────────────────────────────────────

function painted(x: Cx, kind?: 'local' | 'remote'): string | null {
  const s = x.span
  if (!s || typeof s === 'string') return null
  const faces = s[1].split(' ')
  if (kind !== 'remote' && faces.some((f) => f === 'magit-branch-local' || f === 'magit-branch-current')) {
    const t = spanText(s)
    if (localBranches(x).includes(t)) return t
    return splitRemote(x, t)?.[1] ?? null
  }
  if (kind !== 'local' && faces.some((f) => f === 'magit-branch-remote' || f === 'magit-branch-remote-head')) {
    const t = spanText(s)
    return remoteBranches(x).includes(t) ? t : null
  }
  return null
}

/** 提交恰好是某条分支的头,就用分支名称呼它。 */
export async function nameBranch(x: Cx, rev: string, kind?: 'local' | 'remote' | 'tag'): Promise<string | null> {
  const spaces = kind === 'local' ? ['heads'] : kind === 'remote' ? ['remotes'] : kind === 'tag' ? ['tags'] : ['heads', 'remotes']
  for (const ns of spaces) {
    const n = await q(x, 'name-rev', '--name-only', '--no-undefined', `--refs=refs/${ns}/*`, rev)
    if (n && !/[~^]/.test(n)) return n.replace(/^(remotes|heads|tags)\//, '')
  }
  return null
}

const pushRef = (s: Section): string => (s.v ?? '').replace(/\.\.\.?/, '')
/** unpushed / unpulled 段的值里那个 ref 的短名。 */
const abbrevRef = async (x: Cx, r: string): Promise<string> => (await q(x, 'rev-parse', '--abbrev-ref', r)) || r

export async function branchAt(x: Cx): Promise<string | null> {
  const s = here(x)
  if (!s) return null
  if (s.t === 'branch') return s.v ?? null
  if (s.t === 'commit') return painted(x) ?? nameBranch(x, s.v ?? '')
  if (s.t === 'related-refs') return painted(x)
  if (s.t === 'unpulled' || s.t === 'unpushed') return abbrevRef(x, pushRef(s))
  return null
}
export async function localBranchAt(x: Cx): Promise<string | null> {
  const s = here(x)
  if (s?.t === 'branch') return s.v && localBranches(x).includes(s.v) ? s.v : null
  if (s?.t === 'commit') return painted(x, 'local') ?? nameBranch(x, s.v ?? '', 'local')
  return null
}
export async function remoteBranchAt(x: Cx): Promise<string | null> {
  const s = here(x)
  if (s?.t === 'branch') return s.v && remoteBranches(x).includes(s.v) ? s.v : null
  if (s?.t === 'commit') return painted(x, 'remote') ?? nameBranch(x, s.v ?? '', 'remote')
  return null
}

const bufRev = (x: Cx): string | null =>
  ['stash', 'merge-preview', 'revision', 'blob'].includes(x.buf.mode) ? x.buf.revs?.[0] ?? null : null
/** point 压着一串 hash。 */
const hashAt = (x: Cx): string | null => {
  const s = x.span
  return s && typeof s !== 'string' && s[1].includes('magit-hash') && /^[0-9a-f]{7,}$/.test(s[0]) ? s[0] : null
}

export const commitAt = (x: Cx): string | null => valueIf(x, 'commit') ?? hashAt(x) ?? valueIf(x, 'chunk') ?? (x.buf.mode === 'blob' ? null : bufRev(x))
export async function branchOrCommitAt(x: Cx): Promise<string | null> {
  const s = here(x)
  if (s?.t === 'branch') return s.v ?? null
  if (s?.t === 'commit') return painted(x) ?? (await nameBranch(x, s.v ?? '')) ?? s.v ?? null
  if (s?.t === 'tag') return s.v ?? null
  if (s?.t === 'unpulled' || s?.t === 'unpushed') return abbrevRef(x, pushRef(s))
  return hashAt(x) ?? valueIf(x, 'chunk') ?? bufRev(x)
}
export const stashAt = (x: Cx): string | null => valueIf(x, 'stash')
export const remoteAt = (x: Cx): string | null => {
  const s = here(x)
  if (s?.t === 'remote') return s.v ?? null
  return s?.t === 'branch' && parent(x)?.t === 'remote' ? parent(x)?.v ?? null : null
}
export async function tagAt(x: Cx): Promise<string | null> {
  const s = here(x)
  if (s?.t === 'tag') return s.v ?? null
  return s?.t === 'commit' ? nameBranch(x, s.v ?? '', 'tag') : null
}
/** 正在看的那份文件(blob / blame 屏)。 */
export const fileOf = (x: Cx): string | null => (x.buf.mode === 'blob' || x.buf.mode === 'blame' ? x.buf.files?.[0] ?? null : null)
export const fileAt = (x: Cx): string | null => {
  const s = here(x)
  if (s?.t === 'file') return s.v ?? null
  if (s?.t === 'hunk') return parent(x)?.v ?? null
  return fileOf(x)
}

// ── 问 ref ─────────────────────────────────────────────────────────────────────

const uniq = <T>(a: T[]): T[] => [...new Set(a)]
const without = (a: string[], ...b: (string | null | undefined)[]): string[] => a.filter((v) => !b.includes(v))

/** 以 `-` 开头的 revision 会被 git 当成参数,一律不收。 */
async function ref(x: Cx, prompt: string, choices: string[], o: ReadOpts): Promise<string> {
  const v = await x.read(prompt, uniq(choices), o)
  if (v.startsWith('-')) die(`Not a valid revision: ${v}`)
  return v
}

export async function readBranch(x: Cx, p: string, def?: string | null): Promise<string> {
  return ref(x, p, branches(x), { must: true, def: (await branchAt(x)) ?? def ?? x.c.branch })
}
export async function readBranchOrCommit(x: Cx, p: string, def?: string | null, ex?: string | null): Promise<string> {
  const b = await branchAt(x)
  const c = commitAt(x)
  const bp = b === ex ? null : b
  const names = without([...refnames(x), ...(await specials(x))], ex)
  return ref(x, p, c && !bp ? [c, ...names] : names, { def: bp ?? c ?? def ?? (x.c.branch === ex ? null : x.c.branch) })
}
export async function readOtherBranch(x: Cx, p: string, ex?: string | null, def?: string | null): Promise<string> {
  const cur = x.c.branch, e = ex ?? cur, at = await branchAt(x)
  return ref(x, p, without(branches(x), e), {
    must: true, def: (at !== e ? at : null) ?? (cur !== e ? cur : null) ?? def ?? (await previousBranch(x))
  })
}
export async function readOtherBranchOrCommit(x: Cx, p: string, ex?: string | null, def?: string | null): Promise<string> {
  const cur = x.c.branch, e = ex ?? cur
  let at = await branchOrCommitAt(x)
  if (at === e || (at && !cur && (await revEq(x, at, 'HEAD')))) at = null
  return ref(x, p, without(refnames(x), e), { def: at ?? (cur !== e ? cur : null) ?? def ?? (await previousBranch(x)) })
}
export async function readLocalBranch(x: Cx, p: string, def?: string | null): Promise<string> {
  return ref(x, p, localBranches(x), { must: true, def: (await localBranchAt(x)) ?? def ?? x.c.branch })
}
export async function readOtherLocalBranch(x: Cx, p: string, ex?: string | null, def?: string | null): Promise<string> {
  const cur = x.c.branch, e = ex ?? cur, at = await localBranchAt(x)
  return ref(x, p, without(localBranches(x), e), {
    must: true, def: (at !== e ? at : null) ?? (cur !== e ? cur : null) ?? def ?? (await previousBranch(x))
  })
}
export async function readLocalOrCommit(x: Cx, p: string): Promise<string> {
  const c = commitAt(x)
  return ref(x, p, [...(c ? [c] : []), ...localBranches(x), ...(await specials(x))], { def: (await localBranchAt(x)) ?? c })
}
export async function readUpstream(x: Cx, b: string, p = `Change upstream of ${b} to`): Promise<string> {
  const list = without(branches(x), b)
  const has = (v: string | null): string | null => (v && list.includes(v) ? v : null)
  const m = mainBranch(x)
  return ref(x, p, list, {
    must: true,
    def: has(await localBranchAt(x)) ?? has(await remoteBranchAt(x)) ?? (m ? has(m) ?? has(`origin/${m}`) : null) ?? has(await previousBranch(x))
  })
}
export async function readStart(x: Cx, p: string, b?: string | null, def?: string | null): Promise<string> {
  const heads = (await x.io.list(x.c.gitDir)).filter((f) => f.endsWith('_HEAD')).sort()
  return ref(x, `${p}${b ? ` ${b}` : ''} starting at`, ['HEAD', ...refnames(x), ...heads], {
    def: def ?? stashAt(x) ?? (await branchOrCommitAt(x)) ?? x.c.branch
  })
}
export async function readTag(x: Cx, p: string): Promise<string> {
  return ref(x, p, tags(x), { must: true, def: await tagAt(x) })
}
export async function readRemote(x: Cx, p: string, def?: string | null, only = false): Promise<string> {
  const r = x.c.remotes
  if (only && r.length === 1) return r[0]
  return ref(x, p, r, { must: true, def: def ?? remoteAt(x) ?? branchRemote(x) })
}
export async function readRemoteOrUrl(x: Cx, p: string): Promise<string> {
  return ref(x, p, [...x.c.remotes, 'https://', 'git://', 'git@'], { def: remoteAt(x) ?? branchRemote(x) })
}
export async function readRemoteBranch(x: Cx, p: string, o: { def?: string | null; local?: string | null; must?: boolean } = {}): Promise<[string, string]> {
  const v = await ref(x, p, uniq([...(o.local ? x.c.remotes.map((r) => `${r}/${o.local}`) : []), ...remoteBranches(x)]), { def: o.def, must: o.must })
  const s = splitRemote(x, v) ?? /^([^/]+)\/(.+)$/.exec(v)?.slice(1)
  if (!s) die(`\`${v}' doesn't have the form REMOTE/BRANCH`)
  return [s[0], s[1]]
}
export async function readStash(x: Cx, p: string): Promise<string> {
  const list = (await qLines(x, 'stash', 'list', '--format=%gd%x00%s')).map((l) => l.replace('\0', ' '))
  const at = stashAt(x)
  const v = await x.read(p, list, { must: true, def: at ? list.find((l) => l.startsWith(at + ' ')) ?? at : null })
  return v.split(' ')[0]
}
export async function readFileFrom(x: Cx, rev: string, p: string, dirs = false): Promise<string> {
  const files = rev === 'HEAD' || rev === '{index}' || rev === '{worktree}'
    ? await trackedFiles(x) : await qItems(x, 'ls-tree', '-r', '-z', '--name-only', rev)
  const all = dirs ? uniq(files.flatMap((f) => [...f.matchAll(/\//g)].map((m) => f.slice(0, (m.index ?? 0) + 1)).concat(f))) : files
  const at = fileAt(x)
  return x.read(p, all, { must: true, def: at && files.includes(at) ? at : null })
}
/** magit-read-file-choice:一个都没有就报错,只有一个不问。 */
export async function readChoice(x: Cx, p: string, files: string[], none = 'No file choices'): Promise<string> {
  if (!files.length) die(none)
  if (files.length === 1) return files[0]
  const at = fileAt(x)
  return x.read(p, files, { must: true, def: at && files.includes(at) ? at : null })
}
export async function readTracked(x: Cx, p: string): Promise<string> {
  return readFileFrom(x, 'HEAD', p)
}
/** 名字里不许有空白(magit-read-string-ns)。 */
export async function readName(x: Cx, p: string, init?: string | null): Promise<string> {
  const v = (await x.text(p, { init })).trim()
  if (!v) die('Need non-empty input')
  if (/\s/.test(v)) die('Whitespace is not allowed in the input')
  if (v.startsWith('-')) die(`Invalid name: ${v}`)
  return v
}
/** `[起点, 名字]`,顺序同 magit(先问起点)。 */
export async function readNewBranch(x: Cx, p: string, def?: string | null): Promise<{ name: string; start: string }> {
  const start = await readStart(x, p, null, def)
  if (!(await revParse(x, start))) die(`Not a valid starting-point: ${start}`)
  const tail = start.split('/').slice(1).join('/')
  const init = remoteBranches(x).includes(start) && !localBranches(x).includes(tail) ? tail : null
  return { name: await readName(x, 'Name for new branch', init), start }
}

export async function confirm(x: Cx, prompt: string): Promise<void> {
  if (!(await x.yn(/\?\s*$/.test(prompt) ? prompt : `${prompt}? `))) die('Abort')
}
/** 一个写名字;多个先列出来,最后一行问。 */
export const itemsPrompt = (one: (item: string) => string, many: (n: number) => string, items: string[]): string =>
  items.length === 1 ? `${one(items[0])}? ` : `${items.join('\n')}\n\n${many(items.length)}? `
export const confirmFiles = (x: Cx, verb: string, files: string[]): Promise<void> =>
  files.length ? confirm(x, itemsPrompt((f) => `${verb} "${f}"`, (n) => `${verb} ${n} files`, files)) : Promise.resolve()

export const defaults = (menu: string): string[] => MENUS[menu]?.value ?? []
export const setConfig = (x: Cx, key: string, v: string): Promise<GitOut> => x.git(['config', key, v])
export const unsetConfig = (x: Cx, key: string): Promise<GitOut> => x.git(['config', '--unset', key], { quiet: true })

/** magit-commit-amend-assert:改写已经发布出去的提交之前问一句。 */
export async function assertAmend(x: Cx, rev = 'HEAD'): Promise<void> {
  const pub = await publishedIn(x, rev)
  if (!pub.length) return
  const what = pub.length === 1 ? pub[0] : `${pub.length} public branches`
  await confirm(x, `${pub.length > 1 ? pub.join('\n') + '\n\n' : ''}This commit has already been published to ${what}.\nDo you really want to modify it`)
}
