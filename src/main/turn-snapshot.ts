// ─────────────────────────────────────────────────────────────────────────────
// 「这一轮改了什么」的**真 diff** —— 每轮首尾各拍一张工作区快照。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 会话导航条上那枚 ⛁(renderer/turn-changes.ts)是从聊天记录里**推**出来的清单:Edit/Write
// 卡上有行数,Bash 里的 `sed -i`、跑生成脚本只有个文件名,而且拿不到 git 意义上的 hunk ——
// 于是没法"逐块看、逐块暂存/丢弃"。这个模块补上那一半:在一轮**开始**(runTurn 把话交给会话
// 之前)和**结束**(`busy:false`)各把整个工作区拍成一个 git 提交对象,两张一对比就是这一轮
// 在盘上真正发生的事,不管是哪个工具干的。
//
// 形制照 Codex 的 ghost commit,细节是这个仓库自己的:
//
//  ① **不碰真索引**。用 gitDir 里一份**常驻**的私有索引(`selena-turn-index`)拍:
//     `add -u` 把已跟踪文件叠上去、未跟踪的过一道闸再加、`write-tree`、`commit-tree`。
//     真索引全程不加锁 —— 这一步要是去抢 `index.lock`,撞上的是 agent 自己正在跑的 `git add`,
//     它那边报的是一句莫名其妙的 "index.lock exists"。
//     常驻(而不是每次新建)是为了**stat 缓存**:新建的索引没有 stat 信息,`add -u` 要把每个
//     已跟踪文件重读一遍(本仓 3.6k 文件 217ms,大仓是秒级);常驻的只重读变过的那几个。
//     代价:这份索引会"记得"以前加进来的未跟踪文件,哪怕后来被 .gitignore 了 —— 它们在首尾
//     两张里一模一样,不出现在 diff 里,只是多占一点树。
//     它不会自己知道真索引 / HEAD 里后来多了什么(pull、切分支、提交),所以每次拍都先补进来:
//     不补的话,那些文件要当成未跟踪的去过下面那道闸,一次多出两千个就整批看不见。
//  ② **未跟踪文件过闸**。`git add` 会把文件整个哈希进对象库:一个没被 ignore 的 2GB 数据文件
//     每轮都会被读一遍、写一份。所以单个超过 {@link SNAP_UNTRACKED_BYTES_CAP} 的跳过,一次冒出
//     超过 {@link SNAP_UNTRACKED_COUNT_CAP} 个的整批跳过(多半是装依赖装进了没 ignore 的目录)。
//     跳过的个数如实报上去,界面据此说"有 N 个未跟踪文件没拍进来"。
//     例外是调用方点名要的(`keep`):回退刚写回去的、撤销要认的那几个,拍不进来就再也找不回来。
//     盘上有、这张里没有的(连同被忽略的)另存一份清单,名字挂在提交说明里:回退时靠它分清
//     「那之后新建的」(该删)和「那时就在、只是没拍」(不许删)。见 {@link unsnappedAt}。
//     被忽略的零散文件太多(按扩展名忽略的数据集,几十万个)就不列了,清单里只写一条「全都说不准」。
//  ③ 快照是**提交对象**,不是裸树:`rangeDetail` 那批现成的东西认 `^{commit}`,而且
//     `git show <sha>` 能直接拿来查。父提交挂当时的 HEAD,纯为了查的时候有个上下文。
//  ④ **不建 ref**。refs/ 下多一串东西会出现在 `git log --all`、magit 的 refs 视图、别的 git
//     客户端里 —— 那是在用户的仓库里乱扔东西。代价是它们是"不可达对象",`git gc` 会回收两周前
//     的:老会话点开时看到的是一句"快照已经被回收了",而不是一份错的 diff。
//
// ⚠️ 已知的不精确(界面要照实说):同一个目录里**同时**跑着的别的会话、人自己在编辑器里改的,
//    都会落进这两张快照之间 —— 快照拍的是工作区,不认是谁改的。

import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { gitHostFor, run, type GitRun } from './git-run'
import { gitExists, gitUnlink } from './git-fs'
import { loadRemoteFs } from './git-where'
import { repoLayout } from './git-state'
import type { AgentEvent } from '../shared/agent-events'

/** 单个未跟踪文件超过这个大小就不拍进快照。同 Codex ghost commit 的默认值。 */
export const SNAP_UNTRACKED_BYTES_CAP = 10 * 1024 * 1024
/** 一次冒出这么多个未跟踪文件 ⇒ 整批不拍(多半是依赖装进了没 ignore 的目录)。 */
export const SNAP_UNTRACKED_COUNT_CAP = 2000
/** 「没拍进来的」清单最多这么大。它要整份写回对象库,远程那一跳的请求体只收 16MB。 */
const UNSNAPPED_BYTES_CAP = 8 * 1024 * 1024
/** 列文件的命令最多吐这么多(执行节点封顶也是这个数):大仓库稀疏检出时,范围外的文件都会列出来。 */
const LIST_BYTES_CAP = 64 * 1024 * 1024
/** 路径按参数传给 git 时最多这么长,再长就不限定路径。 */
const ARGS_BYTES_CAP = 64 * 1024
/** 私有索引的锁放了这么久 ⇒ 是被硬杀的 git 留下的(一条命令最多跑一分钟)。 */
const STALE_LOCK_MS = 5 * 60_000
/** gitDir 里那份常驻私有索引的文件名。 */
export const SNAP_INDEX_NAME = 'selena-turn-index'
/**
 * 执行节点自己拍的时候用的那份。控制面也会给同一个远程仓库拍(经 RPC 在同一台 VM 上写 {@link SNAP_INDEX_NAME}),
 * 下面的 `chains` 只排得住本进程的 —— 两边共用一份索引会互相撞 `.lock`。
 */
export const SNAP_INDEX_NAME_NODE = 'selena-turn-index-node'

/**
 * 快照提交的身份。⚠️ **必须自己给**:没配 user.name/email 的仓库上 `commit-tree` 会直接拒
 * ("Please tell me who you are"),而这件事和人有没有配身份毫无关系。
 */
const IDENT = {
  GIT_AUTHOR_NAME: 'Selena',
  GIT_AUTHOR_EMAIL: 'selena@localhost',
  GIT_COMMITTER_NAME: 'Selena',
  GIT_COMMITTER_EMAIL: 'selena@localhost'
}
/** 对比提交钉死时间戳 ⇒ 同一对 (from,to) 每次拼出**同一个 sha**(见 {@link turnPairCommit})。 */
const FIXED_DATE = { GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' }

export type TurnSnapResult =
  | { ok: true; sha: string; /** 没拍进来的未跟踪文件个数(超大 / 太多 / 读不到大小)。 */ skipped: number }
  | { ok: false; /** 不是 git 仓库 —— 不算失败,调用方什么都不发。 */ notGit?: true; error: string }

/**
 * 同一份私有索引上的快照**排队**。两条标签开在同一个仓库里时,两次 `add -u` 同时写一份索引,
 * 后写的那个会被 git 的 `.lock` 拒掉(报的是失败,不是错数据 —— 但那一轮就没有快照了)。
 */
const chains = new Map<string, Promise<unknown>>()
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.catch(() => undefined)
  chains.set(key, tail)
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key)
  })
  return next
}

/**
 * 回退 / 撤销一整段(拍 → 比 → 动手 → 再拍)独占这个仓库:两个标签同时退,后动手的那个手里是过期的清单;
 * 别的标签这时开始新一轮,拍到的是新旧混着的一张。只排得住本进程的。
 */
const inside = new AsyncLocalStorage<string>()
const restoring = (gitDir: string): string => `restore:${gitDir}`
export async function exclusively<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const layout = await repoLayout(dir)
  if (!layout) return fn()
  return serial(restoring(layout.gitDir), () => inside.run(layout.gitDir, fn))
}

/** 并发上限 `n` 地对 `xs` 逐个跑 `f`,保持顺序。远程那支每个 stat 是一趟 RPC,不能一口气全发。 */
async function mapLimit<T, R>(xs: readonly T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(xs.length)
  let i = 0
  const worker = async (): Promise<void> => {
    while (i < xs.length) {
      const k = i++
      out[k] = await f(xs[k])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker))
  return out
}

/**
 * 一个文件的大小和修改时间。读不到 ⇒ `null`(未跟踪文件那边当"不拍",保守那一侧)。
 * ⚠️ 本机用 **lstat**:符号链接拍进去的是链接本身(git 也是这么存的),跟着它去量目标
 *    会把一个指向 /dev/zero 之类的链接量成"无限大"或者卡住。
 */
async function statOf(abs: string): Promise<{ size: number; mtimeMs: number } | null> {
  const host = gitHostFor(abs)
  if (!host) {
    try {
      return lstatSync(abs)
    } catch {
      return null
    }
  }
  const remoteFs = await loadRemoteFs()
  const st = await remoteFs(host, { op: 'raw.stat', path: abs })
  return st?.exists ? st : null
}

/** `.git` 所在的盘分不分大小写(mac 默认不分)。只看本机。 */
export const foldsCase = (gitDir: string): boolean => existsSync(join(gitDir, 'head'))

/** 大小写不敏感的盘上,这些名字里和盘上写法对不上的(`Button.tsx` 已经改名成 `button.tsx`)。 */
function misspelled(root: string, files: readonly string[]): string[] {
  const names = new Map<string, Set<string>>()
  // mac 上 git 会把盘上的名字换成 NFC 再存。
  const inDir = (dir: string, name: string): boolean => {
    let have = names.get(dir)
    if (!have) names.set(dir, (have = new Set(readdirSync(join(root, dir)).map((n) => n.normalize('NFC')))))
    return have.has(name.normalize('NFC'))
  }
  return files.filter((f) => {
    try {
      for (let p = f; p !== '.'; p = dirname(p)) if (!inDir(dirname(p), basename(p))) return true
    } catch {
      // 列完之后那个目录没了:不归这里管。
    }
    return false
  })
}

/**
 * 把工作区**此刻**的样子拍成一个提交对象。**永不抛**。
 *
 * 只读 + 只写对象库和那份私有索引:真索引、HEAD、refs、工作区一个字节不动。
 *
 * `keep`(相对 `dir`,盘上必须都在)不过未跟踪那道闸:被忽略的、太大的、太多的也拍。
 */
export async function snapshotWorktree(dir: string, indexName: string = SNAP_INDEX_NAME, keep: readonly string[] = []): Promise<TurnSnapResult> {
  try {
    const layout = await repoLayout(dir)
    if (!layout) return { ok: false, notGit: true, error: '不是 git 仓库。' }
    if (inside.getStore() !== layout.gitDir) await chains.get(restoring(layout.gitDir))
    const idx = join(layout.gitDir, indexName)
    return await serial(idx, () => snapIn(layout.root, idx, { dir, files: keep }))
  } catch (err) {
    return { ok: false, error: `拍快照时出错:${err instanceof Error ? err.message : String(err)}` }
  }
}

/** 提交说明里挂「没拍进来的」那份清单的那一行。 */
const UNSNAPPED = 'unsnapped '

/** 清单里的这一条 = 整个仓库都说不准。 */
const ANYTHING = '/'

/** 清单里有没有 `rel`(整个目录收成 `目录/` 一条)。 */
function listed(list: ReadonlySet<string>, rel: string): boolean {
  if (list.has(rel) || list.has(ANYTHING)) return true
  for (let i = rel.indexOf('/'); i > 0; i = rel.indexOf('/', i + 1)) if (list.has(rel.slice(0, i + 1))) return true
  return false
}

const lines0 = (out: string): string[] => out.split('\0').filter((s) => s !== '')

/**
 * 拍 `sha` 那张快照时,哪些文件在盘上、却没拍进去。返回的函数认相对 `dir` 的路径。
 * 没有清单(加这份清单之前拍的)⇒ 一律 false;清单读不出来 ⇒ null。
 */
export async function unsnappedAt(dir: string, sha: string): Promise<((rel: string) => boolean) | null> {
  const g = (args: string[]): Promise<GitRun> => run(args, { cwd: dir, class: 'read-heavy', env: 'no-edit', expectFailure: true })
  const [body, prefix] = await Promise.all([g(['show', '-s', '--format=%b', sha]), g(['rev-parse', '--show-prefix'])])
  if (!body.ok || !prefix.ok) return null
  const at = body.stdout.split('\n').find((l) => l.startsWith(UNSNAPPED))
  if (!at) return () => false
  const blob = await g(['cat-file', 'blob', at.slice(UNSNAPPED.length).trim()])
  if (!blob.ok) return null
  const list = new Set(lines0(blob.stdout))
  const pre = prefix.stdout.replace(/\n$/, '')
  return (rel) => listed(list, pre + rel)
}

/** 出错还能再来几次:`redo` 原样再来,`rebuild` 删掉私有索引重建。各一次,互不占用。 */
interface Tries {
  redo: boolean
  rebuild: boolean
}

async function snapIn(root: string, idx: string, named: { dir: string; files: readonly string[] }, tries: Tries = { redo: true, rebuild: true }): Promise<TurnSnapResult> {
  const g = (args: string[], o: { stdin?: string; cwd?: string; env?: Record<string, string>; maxBuffer?: number } = {}): Promise<GitRun> =>
    // sparse-checkout 开着时,git 会拒绝收范围外的文件 —— 而盘上有什么就该拍什么。
    run(['-c', 'core.sparseCheckout=false', ...args], {
      cwd: o.cwd ?? root,
      // ⚠️ 不走 'write':那一档按 cwd **排队**,前面要是有一次带钩子的提交在跑,这一张"开始"
      //    快照就会排到 agent 已经动手改文件之后。这几条只写对象库和私有索引,不和真索引抢锁。
      class: 'read-heavy',
      env: 'no-edit',
      extraEnv: o.env ?? { GIT_INDEX_FILE: idx },
      expectFailure: true,
      ...(o.maxBuffer === undefined ? {} : { maxBuffer: o.maxBuffer }),
      ...(o.stdin === undefined ? {} : { stdin: o.stdin })
    })
  // `--literal-pathspecs`:文件名里的 `*` `?` `[` 是字面字符,不是通配 —— 不然一个叫 `[a].txt`
  // 的文件会去匹配 `a.txt`。走 stdin 而不是 argv:几千个路径会撑爆命令行。
  const add = (files: readonly string[], cwd: string, ...flags: string[]): Promise<GitRun> =>
    g(['--literal-pathspecs', 'add', ...flags, '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: files.join('\0'), cwd })
  const fail = async (what: string, r: GitRun, reset = true): Promise<TurnSnapResult> => {
    if (r.bufferOverflow) return { ok: false, error: `${what}失败:这个仓库里的文件太多,列不完。` }
    // 私有索引坏了(写到一半被杀、git 版本降级读不懂、里面的对象被 gc 收走)是最可能的"每次都失败"原因 ——
    // 删掉重建一次。重建后还失败就照实报,但坏的那份同样不留:留着下一轮还是它。
    // `reset: false` = 不是索引的锅,原样再来一遍(删了它就丢了 stat 缓存,下一次要把整个仓库重读一遍)。
    if (reset) {
      await gitUnlink(idx)
      const lock = await statOf(`${idx}.lock`)
      if (lock && Date.now() - lock.mtimeMs > STALE_LOCK_MS) await gitUnlink(`${idx}.lock`)
    }
    if (reset ? tries.rebuild : tries.redo) return snapIn(root, idx, named, { ...tries, [reset ? 'rebuild' : 'redo']: false })
    return { ok: false, error: `${what}失败:${r.stderr.trim().slice(0, 300) || '(git 没说原因)'}` }
  }

  const headRun = await g(['rev-parse', '--verify', '-q', 'HEAD^{commit}'])
  const head = headRun.ok ? headRun.stdout.trim() : ''
  if (!(await gitExists(idx))) {
    // 第一次:从 HEAD 的树起步(空仓库从空树起步)。之后这份索引一直留着,见文件头 ①。
    const seed = await g(['read-tree', head || '--empty'])
    if (!seed.ok) return fail('建私有索引', seed)
  }

  const upd = await g(['add', '-u'])
  if (!upd.ok) return fail('叠上已跟踪文件', upd)

  // 盘上有、私有索引里没有的。只有被忽略的**目录**收成一条(node_modules 不能逐个列),别的都逐个文件:
  // 收早了,之后在那个目录里新建的文件就分不出来了。空目录不列,同理。
  let blind = false
  const list = async (): Promise<GitRun> => {
    // `dirty` 而不是 `all`:都不进子模块里看,但 `all` 连索引里新多出来的嵌套仓库也不列(下面要认它)。
    const st = ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--no-renames']
    if (!blind) {
      const r = await g([...st, '--ignored=matching'], { maxBuffer: LIST_BYTES_CAP })
      blind = r.bufferOverflow === true || (r.ok && Buffer.byteLength(all(r).join('\0')) > UNSNAPPED_BYTES_CAP)
      if (!blind) return r
    }
    return g(st, { maxBuffer: LIST_BYTES_CAP })
  }
  const pick = (r: GitRun, ...marks: string[]): string[] => lines0(r.stdout).flatMap((l) => (marks.includes(l.slice(0, 3)) ? [l.slice(3)] : []))
  /** 全部,连同读不了的目录(权限 000):git 只在 stderr 里提一句,里面有什么不知道,不能当成什么都没有。 */
  const all = (r: GitRun): string[] => [...pick(r, '?? ', '!! '), ...[...r.stderr.matchAll(/could not open directory '(.*?)\/?': /g)].map((m) => `${m[1]}/`)]
  /** 索引(默认私有那份)和 HEAD 差在哪:`[旧模式, 新模式, 旧, 新, 路径]`。`only` 短才拿来限定范围。 */
  const versus = async (filter: 'A' | 'D', only: readonly string[] | null, env?: Record<string, string>): Promise<GitRun & { rows: string[][] }> => {
    const paths = only && only.join(' ').length <= ARGS_BYTES_CAP ? only : []
    const r = await g(['--literal-pathspecs', 'diff-index', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', `--diff-filter=${filter}`, head, '--', ...paths], { maxBuffer: LIST_BYTES_CAP, ...(env ? { env } : {}) })
    // `:<旧模式> <新模式> <旧> <新> <状态>\0<路径>\0` 成对。
    const parts = r.stdout.split('\0')
    const rows: string[][] = []
    for (let i = 0; i + 1 < parts.length; i += 2) rows.push([...parts[i].slice(1).split(' ').slice(0, 4), parts[i + 1]])
    return { ...r, rows }
  }
  const unlist = (paths: string[]): Promise<GitRun> => g(['update-index', '--force-remove', '-z', '--stdin'], { stdin: paths.join('\0') })
  const folds = !gitHostFor(root) && foldsCase(dirname(idx))
  let others = await list()
  if (!others.ok) return fail('列未跟踪文件', others)

  // 私有索引里记着、盘上已经不是那么回事的:`.git` 被删掉的嵌套仓库(git 还当它是别的仓库,里面一个文件都不列)、
  // 大小写不敏感的盘上改过大小写的名字(git 还拿旧名字认它)。去掉它们,里面 / 新名字那份下面自然会列出来。
  if (head && pick(others, 'A  ').length > 0) {
    const mine = await versus('A', null)
    if (!mine.ok) return fail('列未跟踪文件', mine)
    const links = mine.rows.filter((f) => f[1] === '160000').map((f) => f[4])
    const bare = (await mapLimit(links, 16, (p) => gitExists(join(root, p, '.git')))).map((there, i) => (there ? '' : links[i]))
    const stale = [...bare.filter(Boolean), ...(folds ? misspelled(root, mine.rows.map((f) => f[4])) : [])]
    if (stale.length > 0) {
      const drop = await unlist(stale)
      if (!drop.ok) return fail('列未跟踪文件', drop)
      others = await list()
      if (!others.ok) return fail('列未跟踪文件', others)
    }
  }

  // 其中 git 早就认得的(见文件头 ①)补进来。盘上没有的不补 —— 那是删掉的;说不准的全补,第二遍 `add -u` 会把盘上没有的去掉。
  const here = blind ? null : new Set(all(others))
  const isHere = (p: string): boolean => !here || listed(here, p)
  const gone = pick(others, 'D  ').filter(isHere)
  const [inHead, staged] = await Promise.all([
    gone.length > 0 ? versus('D', here && gone) : null,
    // 真索引里新 add 的(`add -f` 的被忽略文件只有它知道)。只读它,不加锁。
    head && here?.size !== 0 ? versus('A', here && [...here], {}) : null
  ])
  for (const r of [inHead, staged]) if (r && !r.ok) return fail('列未跟踪文件', r)
  const missing = [...(inHead?.rows ?? []).map((f) => [f[0], f[2], f[4]]), ...(staged?.rows ?? []).map((f) => [f[1], f[3], f[4]])].filter((f) => isHere(f[2]))
  if (missing.length > 0) {
    const put = await g(['update-index', '--add', '--replace', '-z', '--index-info'], { stdin: missing.map(([mode, sha, p]) => `${mode} ${sha}\t${p}\0`).join('') })
    if (!put.ok) return fail('补上已跟踪文件', put)
    const again = await g(['add', '-u'])
    if (!again.ok) return fail('叠上已跟踪文件', again)
  }
  if (named.files.length > 0) {
    const r = await add(named.files, named.dir, '-f')
    if (!r.ok) return fail('加指定的文件', r, false)
  }
  if (missing.length > 0 || named.files.length > 0) others = await list()
  if (!others.ok) return fail('列未跟踪文件', others)

  // 相对**私有索引**算,所以列出来的只是"上次快照之后新冒出来的"那几个(加上以前
  // 因为太大被跳过、现在还在的那几个)—— 常态下是个很短的单子。
  const loose = pick(others, '?? ')
  let skipped = loose.length
  if (loose.length > 0 && loose.length <= SNAP_UNTRACKED_COUNT_CAP) {
    const sizes = await mapLimit(loose, 16, async (p) => (await statOf(join(root, p)))?.size ?? Infinity)
    const keep = loose.filter((_, i) => sizes[i] <= SNAP_UNTRACKED_BYTES_CAP)
    if (keep.length > 0) {
      // `--ignore-errors`:一个加不进去的(没权限读、刚 `git init` 还没提交过的子目录)不该让整张都没有。
      const r = await add(keep, root, '--ignore-errors')
      // ⚠️ 最常见的失败是列完之后、加之前那个文件**没了**(构建产物被清掉):整条 add 直接
      //    fatal。重来一遍(重新列)就好;`fail` 里那次重试正好是这个。
      if (!r.ok && tries.redo) return fail('加未跟踪文件', r, false)
      others = await list()
      if (!others.ok) return fail('列未跟踪文件', others)
      skipped = pick(others, '?? ').length
    }
  }

  // 盘不分大小写、`core.ignorecase` 却关着(没配就是关着):改名之后 git 说新旧两个名字都在(提交过也一样),一个文件
  // 就记了两份。只留盘上那个写法 —— 每张都理,不然前后两张对不上,回退和撤销会不肯做。
  if (folds && (await g(['config', '--type=bool', 'core.ignorecase'])).stdout.trim() !== 'true') {
    const ls = await g(['ls-files', '-z'], { maxBuffer: LIST_BYTES_CAP })
    if (!ls.ok) return fail('列已拍文件', ls)
    const names = new Map<string, string[]>()
    for (const f of lines0(ls.stdout)) names.set(f.toLowerCase(), [...(names.get(f.toLowerCase()) ?? []), f])
    const twice = misspelled(
      root,
      [...names.values()].flatMap((v) => (v.length > 1 ? v : []))
    )
    const drop = twice.length > 0 ? await unlist(twice) : ls
    if (!drop.ok) return fail('列已拍文件', drop)
  }

  const tree = await g(['write-tree'])
  if (!tree.ok || !tree.stdout.trim()) return fail('写树', tree)
  const left = blind ? [ANYTHING] : all(others)
  let note = ''
  if (left.length > 0) {
    const blob = await g(['hash-object', '-w', '--stdin'], { stdin: left.join('\0') })
    if (!blob.ok) return fail('存没拍进来的清单', blob, false)
    note = `\n\n${UNSNAPPED}${blob.stdout.trim()}`
  }
  const c = await g(['commit-tree', '--no-gpg-sign', tree.stdout.trim(), ...(head ? ['-p', head] : []), '-m', `selena turn snapshot${note}`], {
    env: { GIT_INDEX_FILE: idx, ...IDENT }
  })
  if (!c.ok || !c.stdout.trim()) return { ok: false, error: `建快照提交失败:${c.stderr.trim().slice(0, 300) || '(git 没说原因)'}` }
  return { ok: true, sha: c.stdout.trim(), skipped }
}

/**
 * 拼一条「父 = from、树 = to 的树」的对比提交 —— 它相对父提交的 diff **就是**这一轮的改动,
 * 于是 magit 那套现成的「看一条提交」(commitFullDiff)和「把提交里的一块搬过来/反做掉」
 * (applyFromCommit)原样能用,不用为"两张快照之间"再写一套取 diff + 生成补丁 + 校验凭据。
 *
 * 时间戳和身份钉死 ⇒ 同一对 (from,to) 每次拼出**同一个 sha**:applyFromCommit 拿 sha 重取 diff
 * 比凭据,渲染层手里那个 sha 必须一直认得出来。
 *
 * ⚠️ `from` / `to` 到这一层时必须已经过了 `safeHash`(它们会拼进 `<sha>^{tree}` 和 `-p`)。
 */
export async function turnPairCommit(
  dir: string,
  from: string,
  to: string
): Promise<{ ok: true; hash: string } | { ok: false; gone?: true; error: string }> {
  const layout = await repoLayout(dir)
  if (!layout) return { ok: false, error: '这个项目不是 git 仓库。' }
  const g = (args: string[], extra: Record<string, string> = {}): Promise<GitRun> =>
    run(args, { cwd: layout.root, class: 'read-fast', env: 'no-edit', extraEnv: extra, expectFailure: true })
  for (const sha of [from, to]) {
    const r = await g(['rev-parse', '--verify', '-q', `${sha}^{commit}`])
    if (!r.ok) {
      return {
        ok: false,
        gone: true,
        error: '这一轮的快照已经不在了 —— 它们没有挂在任何分支上,git gc 会回收两周前的这类对象。'
      }
    }
  }
  const c = await g(['commit-tree', '--no-gpg-sign', `${to}^{tree}`, '-p', from, '-m', 'selena turn diff'], { ...IDENT, ...FIXED_DATE })
  if (!c.ok || !c.stdout.trim()) return { ok: false, error: `拼对比提交失败:${c.stderr.trim().slice(0, 300) || '(git 没说原因)'}` }
  return { ok: true, hash: c.stdout.trim() }
}

/**
 * 拍一张快照并把结果作为 `turn-snapshot` 事件发出去。**永不抛、永不 reject**(两个调用点都是
 * `void` 掉它的:runTurn 在 `ipcMain.on` 里,`busy:false` 在会话的事件回调里)。
 *
 * 不是 git 仓库 ⇒ 什么都不发(界面上也就没有「逐块看」的入口,不用每轮报一句"不是仓库")。
 */
export async function snapTurnEdge(
  p: { tabId: string; cwd: string; edge: 'start' | 'end'; echoId?: string },
  emit: (ev: AgentEvent) => void
): Promise<void> {
  try {
    const r = await snapshotWorktree(p.cwd)
    if (!r.ok && r.notGit) return
    emit({
      kind: 'turn-snapshot',
      runId: p.tabId,
      edge: p.edge,
      ...(r.ok ? { sha: r.sha, ...(r.skipped ? { skipped: r.skipped } : {}) } : { error: r.error }),
      ...(p.echoId ? { echoId: p.echoId } : {})
    })
  } catch (err) {
    console.warn(`[turn-snapshot] ${p.edge} 没拍成(${p.tabId}):${err instanceof Error ? err.message : String(err)}`)
  }
}
