// ─────────────────────────────────────────────────────────────────────────────
// 把工作区还原到一张轮次快照(turn-snapshot.ts 拍的那种)—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 给**没有自带检查点**的引擎用(Codex,多引擎方案 §4.8「rewind(代码)靠 turn-snapshot」)。
// Claude Code 的回退是 SDK 自己记的文件备份(`rewindFiles`),不走这里。
//
// 做法:此刻再拍一张(同一份私有索引、同样的未跟踪文件闸),`now → 快照` 的差异就是回退要做的事:
//   · 快照里有的(改过的 / 被删掉的)→ 用一份**临时索引** `read-tree` + `checkout-index` 铺回去;
//   · 快照里没有、现在有的(那之后新建的)→ 删掉。那时就在盘上、只是没拍进去的(被忽略、太大)不算新建,
//     一律不动,报出去(`kept`)—— 不然 AI 改掉一条 .gitignore 规则,回退就会把 .env 当新文件删了。
// 走临时索引而不是 `git restore`:后者要锁真索引(agent 正好在 `git add` 就整条失败)、认 skip-worktree
// (那种文件它说「没这个路径」),还会按 `submodule.recurse` 把子模块里没提交的改动冲掉。真索引全程不碰,
// 人自己 add 过的东西原样留着,和 Claude 的回退一样只管盘上的文件。
// 只管**项目目录**以下(`--relative`):项目开在一个大仓库的子目录里时,仓库别处不碰。
//
// 半路出错(目录没有写权限、盘满、超时)就当场放回原样 —— 退了一半的目录比没退更难收拾。连放回去都没成,
// 就记下此刻每个文件的样子(`left`):他把盘腾出来之后,撤销靠它认出「还是我弄坏的那份,没人再动过」。
//
// 整段(拍 → 比 → 动手 → 再拍)独占这个仓库,见 turn-snapshot 的 exclusively。
//
// 能撤销一次:动手之前那一张(`before`)就是回退前的样子,{@link undoRestore} 拿它把**这次回退动过的那几个**
// 放回去。所以动手前先核一遍:盘上有、`before` 里却没有的文件,一个都不许被盖掉(见 unseenIn)。
// 动完再拍一张(`after`),撤销时拿它认「之后又改过没有」;顺带把刚写回去的收进私有索引 —— 被忽略的、太大的
// 不点名就拍不进去,往后每一张快照都看不见它们。
// 撤销按**原字节**写回,不过过滤器和行尾换算;盘上的字节和 git 存的不是一回事的(CRLF、LFS、nbstripout 这类),
// 原字节另存一份(`raw`)。
//
// 自带 `.git` 的目录(子模块、clone 下来的仓库、项目里的 worktree)在快照里只是一个提交号,里面的东西
// 一个字节都没存:一律不动(`nested` 报出去,确认页点名);非得把它换掉才能还原的,整个不做。
//
// ⚠️ 照实说的代价(确认页上列出的文件就是全部):
//   · 快照拍的是工作区,不认是谁改的 —— 那之后**人自己改的、别的会话改的**也一起回去;
//   · .gitignore 掉的文件两张快照里都没有,不碰;超大 / 一次冒太多的未跟踪文件同理(turn-snapshot ②);
//   · git 存的是过滤、换算过的内容,**回退**出来的是它再铺出来的样子:开了 autocrlf / `text=auto` 的仓库里
//     CRLF 变 LF,nbstripout 管着的 notebook 没有输出。撤销不受影响,除非要另存的那份超过 10MB;
//   · 回退把删掉的文件找回来时,权限只剩可不可执行(git 只记这个):600 的私钥回来是 644;
//   · 拍快照时读不了的目录(权限 000)看不出里面变没变;
//   · 快照没挂 ref,两周后可能被 git gc 回收 —— 那时如实说"回不去了",不猜。

import { chmodSync, lstatSync, readdirSync, readlinkSync, type Stats } from 'node:fs'
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { HOOKED_TIMEOUT_MS, run, type GitRun } from './git-run'
import { repoLayout } from './git-state'
import { exclusively, foldsCase, SNAP_INDEX_NAME, SNAP_UNTRACKED_BYTES_CAP, SNAP_UNTRACKED_COUNT_CAP, snapshotWorktree, unsnappedAt, type TurnSnapResult } from './turn-snapshot'

interface Moves {
  /** 要从快照里取回的(改过 / 被删的)。 */
  restore: string[]
  /** 快照之后才有的、要删掉的。 */
  remove: string[]
}

export interface RestorePlan extends Moves {
  /** 会被还原 / 删除的文件(相对项目目录),按 git 输出顺序。 */
  files: string[]
  /** 回退会**加回**多少行(git 口径;二进制文件不计)。 */
  insertions: number
  /** 回退会**去掉**多少行。 */
  deletions: number
  /** 有变化、但不跟着动的:自带 git 仓库的目录。 */
  nested: string[]
  /** 现在有、快照里没有,但那时就在盘上(被忽略、太大、太多,没拍进去):不动。 */
  kept: string[]
}

/** 撤销一次回退要的全部东西。整份存进回退点表(codex-checkpoints)。 */
export interface UndoPoint {
  /** 动手前那一刻的快照。 */
  before: string
  /** 回退到的那张。 */
  to: string
  /** 动完之后的快照。没拍成就没有,撤销时退回拿 `to` 比。 */
  after?: string
  /** 动过的文件原来的权限(git 只记可不可执行):只记和 git 铺出来的不一样的,比如 600 的私钥。 */
  perms?: Record<string, number>
  /** 动过的文件原来的字节(blob):只记和 `before` 里存的不一样的。`''` = 太大没存,撤销时只能照 git 铺。 */
  raw?: Record<string, string>
  /** 动完之后盘上的字节(见 bytes):只记和 `to` 里存的不一样的(过滤器、行尾换算)。之后又改过没有,git 自己看不全。 */
  disk?: Record<string, string>
  /** 半路出错又没能放回去:停下来那一刻每个文件的样子(见 bytes)。 */
  left?: Record<string, string>
}

/** 成了给 `undo`(什么都没动就没有)。没成一般等于没动过;例外是半路出错又没能放回去,那时也带着 `undo`。 */
export type RestorePlanResult = { ok: true; plan: RestorePlan; undo?: UndoPoint } | Refused
interface Refused {
  ok: false
  notGit?: true
  gone?: true
  undo?: UndoPoint
  error: string
}

/** 拍「此刻」用哪个。节点上要换成它自己那份私有索引(node-codex 注入),不然和 mac 侧抢同一把锁。 */
export type Snap = (dir: string, keep?: readonly string[]) => Promise<TurnSnapResult>
const localSnap: Snap = (dir, keep) => snapshotWorktree(dir, SNAP_INDEX_NAME, keep)

export const RESTORE_NOT_GIT = '这个项目不是 git 仓库 —— 这里的回退靠 git 快照记下发消息前的样子,用不了。'
export const RESTORE_GONE = '这一轮之前的快照已经不在了 —— 它没有挂在任何分支上,git gc 会回收两周前的这类对象。'

/** `sha` 到这一层之前必须是一串十六进制(它会拼进 `<sha>^{commit}`)。 */
const SHA_RE = /^[0-9a-f]{7,64}$/
/** git 里「这儿是另一个仓库」的模式位。 */
const GITLINK = '160000'
const LINK = '120000'

function g(dir: string, args: string[], stdin?: string, index?: string): Promise<GitRun> {
  return run(['-c', 'core.sparseCheckout=false', ...args], {
    cwd: dir,
    // 不走 'write':那一档要排在推送、带钩子的提交后面(最长五分钟),而「此刻」是排队之前拍的 ——
    // 等的时候写进来的就被盖掉了。这里碰的是临时索引,不和谁抢锁。
    class: 'read-heavy',
    env: 'no-edit',
    expectFailure: true,
    // 被墙钟掐断的那个文件只写了一半:宁可多等。
    ...(index ? { timeoutMs: HOOKED_TIMEOUT_MS, extraEnv: { GIT_INDEX_FILE: index } } : {}),
    ...(stdin === undefined ? {} : { stdin })
  })
}

/** 两张快照都还在,而且 `dir` 是 git 仓库 ⇒ null;否则是要说的那句。 */
async function missing(dir: string, shas: string[]): Promise<Refused | null> {
  if (!shas.every((s) => SHA_RE.test(s))) return { ok: false, error: '回退点的格式不对。' }
  if (!(await repoLayout(dir))) return { ok: false, notGit: true, error: RESTORE_NOT_GIT }
  for (const sha of shas) {
    if (!(await g(dir, ['rev-parse', '--verify', '-q', `${sha}^{commit}`])).ok) return { ok: false, gone: true, error: RESTORE_GONE }
  }
  return null
}

const why = (r: GitRun): string => r.stderr.trim().slice(0, 300) || '(git 没说原因)'
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** `a/b/c` → `a`、`a/b`。 */
const parents = (rel: string): string[] => rel.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))

/** 盘上这个路径本身。没有 ⇒ undefined;半路上是个链接也算没有 —— 那头的同名文件不是它。 */
function at(dir: string, rel: string): Stats | undefined {
  try {
    return parents(rel).every((p) => lstatSync(join(dir, p)).isDirectory()) ? lstatSync(join(dir, rel)) : undefined
  } catch {
    return undefined
  }
}

/** 两个只差大小写的名字,在盘上是不是同一个文件(大小写不敏感的盘)。 */
function same(dir: string, a: string, b: string): boolean {
  const [x, y] = [at(dir, a), at(dir, b)]
  return !!x && !!y && x.ino === y.ino && x.dev === y.dev
}

/** 一张快照里的一个文件。 */
interface Blob {
  mode: string
  sha: string
}

interface Diff {
  plan: RestorePlan
  /** 清单上的文件在 `from` / `to` 里各是什么。没有这个文件就没有这一项。 */
  from: Map<string, Blob>
  to: Map<string, Blob>
  /** `from` 里没有、`to` 里有的。 */
  added: Set<string>
  /** 现在是另一个 git 仓库,而还原非得把它换掉 / 写到它里面去。 */
  blocked: string[]
}

/** `from → to` 在项目目录里的差异。`only` = 只看这些路径(撤销用:都是那次回退动过的,动手前核过,没有「那时就在、只是没拍」的)。 */
async function diff(dir: string, from: string, to: string, only?: ReadonlySet<string>): Promise<({ ok: true } & Diff) | { ok: false; error: string }> {
  // --ignore-submodules=none:用户配过 `ignore = all` 的话,自带 git 仓库的目录在差异里会整个隐身。
  const base = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--relative', '--no-abbrev', '-z']
  // 方向是 现在 → 快照:numstat 的「加」就是回退会加回的行(RewindPreview.insertions 的口径)。
  const [raw, num] = await Promise.all([g(dir, [...base, '--raw', from, to, '--', '.']), g(dir, [...base, '--numstat', from, to, '--', '.'])])
  if (!raw.ok || !num.ok) return { ok: false, error: `比对快照失败:${why(raw.ok ? num : raw)}` }
  // --raw -z:`:<旧模式> <新模式> <旧> <新> <状态>\0<路径>\0` 成对(--no-renames 下没有三段的)。
  const parts = raw.stdout.split('\0')
  const rows: Array<{ path: string; st: string; was: string; will: string; a: string; b: string }> = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [was = '', will = '', a = '', b = '', st = ''] = (parts[i] ?? '').slice(1).split(' ')
    rows.push({ path: parts[i + 1] ?? '', st, was, will, a, b })
  }
  const old = !only && rows.some((r) => r.st === 'D') ? await unsnappedAt(dir, to) : () => false
  if (!old) return { ok: false, error: '比对快照失败:读不出那一刻没拍进来的文件有哪些。' }
  const repos = rows.filter((r) => r.was === GITLINK || r.will === GITLINK)
  const nested = new Set(repos.map((r) => r.path))
  // 快照里是另一个仓库的地方,现在散在那儿的文件是它留下来的(比如 `.git` 被删了):同样不动。
  const theirs = new Set(repos.filter((r) => r.will === GITLINK).map((r) => r.path))
  const plan: RestorePlan = { files: [], insertions: 0, deletions: 0, restore: [], remove: [], nested: [], kept: [] }
  const added = new Set<string>()
  const inFrom = new Map<string, Blob>()
  const inTo = new Map<string, Blob>()
  const blocked = new Set<string>()
  for (const { path, st, was, will, a, b } of rows) {
    if (will === GITLINK || (was === GITLINK && st === 'D') || parents(path).some((p) => theirs.has(p))) continue
    if (only && !only.has(path)) continue
    if (st === 'D' && old(path)) {
      plan.kept.push(path)
      continue
    }
    plan.files.push(path)
    if (st !== 'A') inFrom.set(path, { mode: was, sha: a })
    if (st !== 'D') inTo.set(path, { mode: will, sha: b })
    // now → 快照 里的 D = 现在有、快照里没有 ⇒ 那之后新建的。
    if (st === 'D') {
      plan.remove.push(path)
      continue
    }
    plan.restore.push(path)
    if (st === 'A') added.add(path)
    for (const p of [path, ...parents(path)]) if (nested.has(p)) blocked.add(p)
    for (const r of repos) if (r.path.startsWith(`${path}/`)) blocked.add(r.path)
  }
  plan.nested = only ? [] : [...nested].filter((p) => !blocked.has(p))
  // --numstat -z:`<加>\t<减>\t<路径>\0`;二进制是 `-\t-`。
  const listed = new Set(plan.files)
  for (const rec of num.stdout.split('\0')) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(rec)
    if (!m || m[1] === '-' || !listed.has(m[3] ?? '')) continue
    plan.insertions += Number(m[1])
    plan.deletions += Number(m[2])
  }
  return { ok: true, plan, from: inFrom, to: inTo, added, blocked: [...blocked] }
}

/**
 * 要取回的路径上,盘上现在有、刚拍的快照里却没有的文件(超大、一次冒出太多、被忽略 —— turn-snapshot ②)。
 * 盖掉它们就再也找不回来了。从上往下逐层看:半路上挡着一个文件 / 链接,或者路径上现在是个目录,
 * git 都会把它整个换掉,所以算它们头上。
 */
function unseenIn(dir: string, d: Diff): string[] {
  const seen = new Set(d.plan.remove)
  const out = new Set<string>()
  // 自己往下走,不用 readdir 的 recursive:那个会跟进指向目录的链接,workspace 互相链着的 node_modules 走不到头。
  // 够说明「存不下」就停。
  const walk = (d: string): void => {
    for (const e of readdirSync(join(dir, d), { withFileTypes: true })) {
      const p = `${d}/${e.name}`
      if (out.size > SNAP_UNTRACKED_COUNT_CAP) return
      if (e.isDirectory()) walk(p)
      else if (!seen.has(p)) out.add(p)
    }
  }
  for (const rel of d.added) {
    for (const p of [...parents(rel), rel]) {
      const st = lstatSync(join(dir, p), { throwIfNoEntry: false })
      if (!st) break
      if (!st.isDirectory()) {
        out.add(p)
        break
      }
      if (p === rel) walk(p)
    }
  }
  // 只改了大小写的改名:盘上就一个文件,现在的名字下已经存过了。
  const fold = new Map([...seen].map((f) => [f.toLowerCase(), f]))
  return [...out].filter((f) => {
    const twin = fold.get(f.toLowerCase())
    return twin === undefined || !(twin === f || same(dir, f, twin))
  })
}

/**
 * 拍此刻,比到 `to`。没拍进来的里头,有些本来就是要还原的那个文件(构建产物提交过、又被忽略了;上一轮删掉
 * 这一轮重新生成):只要存得下,就点名补进去再拍一张 —— 不必因为它拒掉整个回退。
 */
async function look(dir: string, to: string, snap: Snap, only?: ReadonlySet<string>): Promise<({ ok: true; sha: string; unseen: string[] } & Diff) | { ok: false; error: string }> {
  let keep: string[] = []
  for (;;) {
    const now = await snap(dir, keep)
    if (!now.ok) return { ok: false, error: now.error }
    const d = await diff(dir, now.sha, to, only)
    if (!d.ok) return d
    const unseen = d.blocked.length > 0 ? [] : unseenIn(dir, d)
    const small = unseen.filter((f) => d.added.has(f) && (at(dir, f)?.size ?? Infinity) <= SNAP_UNTRACKED_BYTES_CAP)
    if (keep.length > 0 || small.length === 0 || small.length < unseen.length || small.length > SNAP_UNTRACKED_COUNT_CAP) return { ...d, sha: now.sha, unseen }
    keep = small
  }
}

/** 「a、b 等 5 个文件」。 */
const some = (files: readonly string[]): string => (files.length > 3 ? `${files.slice(0, 3).join('、')} 等 ${files.length} 个文件` : files.join('、'))

/** 算出「还原到 `sha`」要动哪些文件。**不改任何东西**(只多拍一张快照,写对象库和私有索引)。 */
export async function planRestore(dir: string, sha: string, snap: Snap = localSnap): Promise<RestorePlanResult> {
  const r = await exclusively(dir, () => prepare(dir, sha, snap))
  return r.ok ? { ok: true, plan: r.plan } : r
}

async function prepare(dir: string, sha: string, snap: Snap): Promise<({ ok: true; sha: string } & Diff) | Refused> {
  try {
    const no = await missing(dir, [sha])
    if (no) return no
    const now = await look(dir, sha, snap)
    if (!now.ok) return now
    if (now.blocked.length > 0) return { ok: false, error: `${some(now.blocked)} 现在是一个单独的 git 仓库,里面的东西没法先存一份,回退会把它换掉,所以没有动。先把它挪开再回退。` }
    if (now.unseen.length > 0) return { ok: false, error: `${some(now.unseen)} 现在的样子没法先存一份(太大、一次冒出来太多,或者被 .gitignore 忽略了),回退会把它盖掉、撤销不了,所以没有动。先把它挪开再回退。` }
    return now
  } catch (err) {
    return { ok: false, error: `算回退清单时出错:${msg(err)}` }
  }
}

const umask = process.umask()

/** 这些文件现在的权限,只记和 git 铺出来的不一样的。 */
function permsOf(dir: string, files: ReadonlyMap<string, Blob>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [f, b] of files) {
    const st = at(dir, f)
    if (st?.isFile() && (st.mode & 0o777) !== ((b.mode === '100755' ? 0o777 : 0o666) & ~umask)) out[f] = st.mode & 0o777
  }
  return out
}

/** `exact` = 就是这些权限;否则只有读写位照它们,可不可执行听快照的(= git 刚铺出来的那份)。 */
function givePerms(dir: string, files: readonly string[], perms: Record<string, number>, exact: boolean): void {
  for (const f of files) {
    const old = perms[f]
    const st = old === undefined ? undefined : at(dir, f)
    if (old === undefined || !st?.isFile()) continue
    const rw = old & 0o666
    chmodSync(join(dir, f), exact ? old : st.mode & 0o100 ? rw | ((rw & 0o444) >> 2) : rw)
  }
}

let seq = 0

/** 整张快照读进一份临时索引。放在 .git 里:git 给索引文件加锁、改名,跨文件系统会出问题(同 magit 的 `X w`)。 */
async function indexOf(dir: string, gitDir: string, sha: string): Promise<{ index: string; error?: string }> {
  const index = join(gitDir, `selena-restore-index-${process.pid}-${++seq}`)
  const r = await g(dir, ['read-tree', sha], undefined, index)
  return { index, ...(r.ok ? {} : { error: `读快照失败:${why(r)}` }) }
}

const dropIndex = async (index: string): Promise<void> => {
  for (const f of [index, `${index}.lock`]) await rm(f, { force: true })
}

/**
 * 这些文件此刻在盘上的样子:普通文件是字节的 blob 号(不过过滤器,也不写进对象库),链接是它指哪儿,
 * 没有是 `''`,认不出(目录、读不了)是 `?`。
 */
async function bytes(dir: string, files: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const plain: string[] = []
  for (const f of files) {
    const st = at(dir, f)
    if (st?.isFile() && !f.includes('\n')) plain.push(f)
    else out.set(f, !st ? '' : st.isSymbolicLink() ? `-> ${readlinkSync(join(dir, f))}` : '?')
  }
  if (plain.length > 0) {
    // 绝对路径:`--stdin-paths` 在子目录里不认当前目录,还会把 `"` 开头的名字当成转义过的。
    const r = await g(dir, ['hash-object', '--no-filters', '--stdin-paths'], plain.map((f) => join(dir, f)).join('\n') + '\n')
    const shas = r.ok ? r.stdout.trim().split('\n') : []
    plain.forEach((f, i) => out.set(f, shas[i] ?? '?'))
  }
  return out
}

/** 盘上的字节和 `from` 里存的不一样的,原字节存进对象库(太大、认不出的记 `''`)。写不进去 ⇒ null。 */
async function rawOf(dir: string, d: Diff, orig: ReadonlyMap<string, string>): Promise<Record<string, string> | null> {
  const odd = [...d.from].filter(([f, b]) => b.mode !== LINK && orig.get(f) !== b.sha).map(([f]) => f)
  const out = Object.fromEntries(odd.map((f) => [f, '']))
  const fit = odd.filter((f) => /^[0-9a-f]+$/.test(orig.get(f) ?? '') && (at(dir, f)?.size ?? Infinity) <= SNAP_UNTRACKED_BYTES_CAP)
  if (fit.length === 0) return out
  const r = await g(dir, ['hash-object', '-w', '--no-filters', '--stdin-paths'], fit.map((f) => join(dir, f)).join('\n') + '\n')
  const shas = r.stdout.trim().split('\n')
  if (!r.ok || shas.length !== fit.length) return null
  fit.forEach((f, i) => (out[f] = shas[i] ?? ''))
  return out
}

/**
 * 按原字节写回去。先铺在 .git 里一个空目录下,那儿没有 .gitattributes,过滤器和行尾换算都不会来。
 * 返回头一个错和没写成的那些。
 */
async function putRaw(gitDir: string, dir: string, files: ReadonlyArray<{ rel: string } & Blob>): Promise<{ error?: string; rest: string[] }> {
  const box = join(gitDir, `selena-restore-raw-${process.pid}-${++seq}`)
  const index = `${box}.index`
  const inBox = (args: string[], stdin?: string): Promise<GitRun> =>
    g(box, ['-c', 'core.autocrlf=false', '-c', 'core.attributesFile=/dev/null', '--git-dir', gitDir, '--work-tree', box, ...args], stdin, index)
  try {
    await mkdir(box)
    const put = await inBox(['update-index', '--add', '-z', '--index-info'], files.map((f, i) => `${f.mode} ${f.sha}\t${i}\0`).join(''))
    const out = put.ok ? await inBox(['checkout-index', '-a']) : put
    if (!out.ok) return { error: `还原文件失败:${why(out)}`, rest: files.map((f) => f.rel) }
    let error: string | undefined
    const rest: string[] = []
    for (const [i, { rel }] of files.entries()) {
      try {
        const dest = join(dir, rel)
        const wall = parents(rel).find((p) => lstatSync(join(dir, p), { throwIfNoEntry: false })?.isDirectory() === false)
        // 挡路的才先删:原来那个文件由改名直接换掉,半路进程没了也不会两头都没有。
        if (wall !== undefined || at(dir, rel)?.isDirectory()) await rm(wall === undefined ? dest : join(dir, wall), { recursive: true, force: true })
        await mkdir(dirname(dest), { recursive: true })
        // .git 可能在另一个盘上(worktree)。先删再抄:那儿要是个链接,抄会抄进它指着的文件里。
        await rename(join(box, String(i)), dest).catch(async () => {
          await rm(dest, { force: true })
          await copyFile(join(box, String(i)), dest)
        })
      } catch (err) {
        error ??= `还原文件失败:${msg(err)}`
        rest.push(rel)
      }
    }
    return { error, rest }
  } catch (err) {
    return { error: `还原文件失败:${msg(err)}`, rest: files.map((f) => f.rel) }
  } finally {
    await rm(box, { recursive: true, force: true })
    await dropIndex(index)
  }
}

/** `apply` 往哪儿走:目标快照的临时索引、清单上每个文件在那张里是什么、盘上现在的权限。 */
interface Goal {
  index: string
  blobs: ReadonlyMap<string, Blob>
  perms?: Record<string, number>
  /** 给了 = 放回原样:字节、权限都照这一份;没给 = 照 git 铺。 */
  was?: Pick<UndoPoint, 'perms' | 'raw'>
}

/** 照清单动手,能做的都做完。返回 null = 全成了,否则是头一个错。 */
async function apply(dir: string, gitDir: string, m: Moves, to: Goal): Promise<string | null> {
  try {
    const errors: string[] = []
    const out = async (files: string[]): Promise<void> => {
      if (files.length === 0) return
      // 走 stdin:几千个路径会撑爆命令行。`-f` 连挡路的文件 / 目录 / 链接一起换掉(换掉的都在 before 里,见 unseenIn)。
      const r = await g(dir, ['checkout-index', '-f', '-z', '--stdin'], files.join('\0'), to.index)
      if (!r.ok) errors.push(`还原文件失败:${why(r)}`)
    }
    // 大小写不敏感的盘上,要删的名字和要留的可能只差大小写,是同一个文件:改名,不删。
    const names = m.remove.length > 0 && foldsCase(gitDir) ? (await g(dir, ['ls-files', '-z'], undefined, to.index)).stdout.split('\0') : []
    const twins = new Map(names.map((f) => [f.toLowerCase(), f]))
    // 被刚取回来的换掉了的不用再删(`foo` ↔ `foo/x`):那儿现在是目录,或者半路上不是目录了。
    const drop = async (files: string[]): Promise<void> => {
      for (const f of files) {
        if (at(dir, f)?.isDirectory() !== false) continue
        const twin = twins.get(f.toLowerCase())
        if (twin && same(dir, f, twin)) await rename(join(dir, f), join(dir, twin))
        else await rm(join(dir, f), { force: true })
      }
    }
    // 过滤器、行尾换算认的是盘上那份 .gitattributes:它先到位,再铺别的。
    const rules = (f: string): boolean => f === '.gitattributes' || f.endsWith('/.gitattributes')
    const lay = async (files: string[]): Promise<void> => {
      const exact = files.flatMap((rel) => {
        const b = to.was && to.blobs.get(rel)
        const sha = b && b.mode !== LINK ? (to.was?.raw?.[rel] ?? b.sha) : ''
        return b && sha ? [{ rel, mode: b.mode, sha }] : []
      })
      const r = exact.length > 0 ? await putRaw(gitDir, dir, exact) : { rest: [] }
      if (r.error) errors.push(r.error)
      // 原字节写不成的(盘满)退回照 git 铺:有总比没有强。错照报。
      const done = new Set(exact.map((x) => x.rel))
      await out([...files.filter((f) => !done.has(f)), ...r.rest])
    }
    await drop(m.remove.filter(rules))
    await lay(m.restore.filter(rules))
    await lay(m.restore.filter((f) => !rules(f)))
    givePerms(dir, m.restore, to.perms ?? {}, false)
    givePerms(dir, m.restore, to.was?.perms ?? {}, true)
    await drop(m.remove)
    return errors[0] ?? null
  } catch (err) {
    return `还原文件时出错:${msg(err)}`
  }
}

/** 刚写回去的收进私有索引,并拍下动完之后的样子。 */
async function settle(dir: string, m: Moves, snap: Snap): Promise<string | undefined> {
  const r = await snap(
    dir,
    m.restore.filter((f) => at(dir, f))
  )
  return r.ok ? r.sha : undefined
}

type Carried = { ok: true; undo: UndoPoint } | { ok: false; error: string; half?: UndoPoint }

/**
 * 从 `from` 走到 `to`。半路出错就放回 `from` 的样子;连这个也没成才回 `half`。
 * `had` = 这是在撤销那一次。`begin` 在动手之前叫一次:凭据先落盘,做到一半进程没了也还撤得掉。
 */
async function carry(dir: string, from: string, to: string, d: Diff, had: UndoPoint | null, snap: Snap, begin?: (u: UndoPoint) => void): Promise<Carried> {
  const layout = await repoLayout(dir)
  if (!layout) return { ok: false, error: RESTORE_NOT_GIT }
  const perms = permsOf(dir, d.from)
  const orig = await bytes(dir, d.plan.files)
  const modes = new Map(d.plan.files.map((f) => [f, at(dir, f)?.mode]))
  const raw = await rawOf(dir, d, orig)
  if (!raw) return { ok: false, error: '现在的样子没能先存一份(盘满了?),所以没有动。' }
  const undo: UndoPoint = { before: from, to, ...(Object.keys(perms).length > 0 ? { perms } : {}), ...(Object.keys(raw).length > 0 ? { raw } : {}) }
  // 两头的索引都在动手之前备好:真写满了盘,放回去那一步连索引都写不出来。
  const there = await indexOf(dir, layout.gitDir, to)
  const here = await indexOf(dir, layout.gitDir, from)
  try {
    const no = there.error ?? here.error
    if (no) return { ok: false, error: no }
    begin?.(undo)
    const error = await apply(dir, layout.gitDir, d.plan, { index: there.index, blobs: d.to, perms, ...(had ? { was: had } : {}) })
    if (!error) {
      const disk = [...(await bytes(dir, [...d.to.keys()]))].filter(([f, v]) => d.to.get(f)?.mode !== LINK && d.to.get(f)?.sha !== v)
      const after = await settle(dir, d.plan, snap)
      return { ok: true, undo: { ...undo, ...(disk.length > 0 ? { disk: Object.fromEntries(disk) } : {}), ...(after ? { after } : {}) } }
    }
    // 只管变了样的。先把它们删掉再铺:写坏的那半截可能正占着最后一点空间。
    const now = await bytes(dir, d.plan.files)
    const off = d.plan.files.filter((f) => now.get(f) !== orig.get(f) || at(dir, f)?.mode !== modes.get(f))
    const back: Moves = { restore: off.filter((f) => d.from.has(f)), remove: off.filter((f) => !d.from.has(f)) }
    for (const f of off) if (at(dir, f)?.isDirectory() === false) await rm(join(dir, f), { force: true }).catch(() => {})
    if (!(await apply(dir, layout.gitDir, back, { index: here.index, blobs: d.from, was: { perms, raw } }))) {
      await settle(dir, back, snap)
      return { ok: false, error: `${error}(已经放回原来的样子)` }
    }
    return { ok: false, error: `${error}(已经动了一部分文件,没能全部放回去)`, half: { ...undo, left: Object.fromEntries(await bytes(dir, d.plan.files)) } }
  } finally {
    await dropIndex(there.index)
    await dropIndex(here.index)
  }
}

/**
 * 把项目目录还原到 `sha` 那张快照。plan 是**实际动过的**清单(和预览同一套算法,但这里重算一遍 ——
 * 预览和确认之间人可能又改了东西)。`begin` 见 {@link carry}。永不抛。
 */
export function restoreWorktree(dir: string, sha: string, snap: Snap = localSnap, begin?: (u: UndoPoint) => void): Promise<RestorePlanResult> {
  return exclusively(dir, async () => {
    const p = await prepare(dir, sha, snap)
    if (!p.ok) return p
    if (p.plan.files.length === 0) return { ok: true, plan: p.plan }
    try {
      const r = await carry(dir, p.sha, sha, p, null, snap, begin)
      return r.ok ? { ok: true, plan: p.plan, undo: r.undo } : { ok: false, error: r.error, ...(r.half ? { undo: r.half } : {}) }
    } catch (err) {
      return { ok: false, error: `还原文件时出错:${msg(err)}`, undo: { before: p.sha, to: sha } }
    }
  })
}

/**
 * 撤销一次回退:把**那次动过的文件**放回 `before` 的样子。别的文件一概不碰。
 * 那次之后又被改过的,放回去就把新改的盖掉了 —— 有一个就整个不做,说出是哪几个。
 * 做到一半失败又没能放回去 ⇒ 带着换过的 `undo`,下次要拿它来撤。
 * `dryRun` 只算清单。永不抛。
 */
export function undoRestore(dir: string, u: UndoPoint, dryRun: boolean, snap: Snap = localSnap): Promise<RestorePlanResult> {
  return exclusively(dir, async () => {
    try {
      const no = await missing(dir, [u.before, u.to])
      if (no) return no
      const touched = await diff(dir, u.before, u.to)
      if (!touched.ok) return touched
      const back = await look(dir, u.before, snap, new Set(touched.plan.files))
      if (!back.ok) return back
      // 和回退后的样子对得上(= 没再动过)才放回去。上次停在半路的,对的是停下来那一刻。
      const since = await diff(dir, back.sha, u.after ?? u.to, new Set(back.plan.files))
      if (!since.ok) return since
      let changed = since.plan.files
      const left = u.left
      if (left) {
        const now = await bytes(dir, changed)
        changed = changed.filter((f) => left[f] === undefined || left[f] !== now.get(f))
      }
      // 过滤器会把一部分改动藏起来(nbstripout 剥掉的输出):git 说没变的,再照字节核一遍。
      else if (u.after) {
        const now = await bytes(dir, back.plan.files)
        const off = (f: string, b = touched.to.get(f)): boolean => !!b && b.mode !== LINK && now.get(f) !== (u.disk?.[f] ?? b.sha)
        changed = [...changed, ...back.plan.files.filter((f) => off(f))]
      }
      const lost = [...new Set([...changed, ...back.blocked, ...back.unseen])]
      if (lost.length > 0) return { ok: false, error: `回退之后 ${some(lost)} 又改过,撤销会把新改的盖掉,所以没有动。` }
      if (!dryRun && back.plan.files.length > 0) {
        const r = await carry(dir, back.sha, u.before, back, u, snap)
        if (!r.ok) return { ok: false, error: r.error, ...(r.half ? { undo: { ...u, left: { ...left, ...r.half.left } } } : {}) }
      }
      return { ok: true, plan: back.plan }
    } catch (err) {
      return { ok: false, error: `撤销回退时出错:${msg(err)}` }
    }
  })
}
