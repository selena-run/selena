// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// "仓库状态 / 历史读取" —— 只读,不碰索引也不碰网络。负责这 9 条通道:
//   git:file-diff / git:status / git:log / git:commit-detail / git:commit-file-diff /
//   git:range-detail / git:file-log / git:repo-state / git:untracked-list

import { dirForRequest } from '../projects'
import { git, withRepoDir, readRange, badRange, ERR_CAP, on } from './shared'
import { safeRelPath, safeLogPattern, safeHash, safeRef } from './args'
import { repoState, untrackedList } from '../git-state'
import type { GitRepoState } from '../../shared/git-state'
import type {
  GitCommitDetail,
  GitCommitFile,
  GitCommitFileDiff,
  GitFileDiff,
  GitLogCommit,
  GitLogResult,
  GitRange,
  GitRangeDetail,
  GitRepoStatus,
  GitStatusFile
} from '../../shared/git'
import { CH } from '../../shared/api/channels'

// A diff payload cap — bigger/binary content shows a notice instead of a diff. Shared by
// the working-tree diff (fileDiff) and the commit diff (commitFileDiff) so the two views
// don't disagree about which files are "too big to compare".
const DIFF_CAP = 2 * 1024 * 1024

/**
 * 一个工作区文件的 HEAD 版本 —— 拿去和当前内容做 Monaco 对比。
 *
 * ⚠️ **「拿不到内容」和「没有内容」必须分开报**(见 GitFileDiff.blocked):二进制那条路以前是
 * 静默的,界面上和"这文件没改动"一模一样。
 *
 * 先 `cat-file -s` 再 `show`,多这一条 spawn 不是洁癖:`show` 走的是 16 MB 的 maxBuffer,一个
 * 大二进制会让它**失败**,而失败在这儿的旧含义是「未跟踪」—— 一个明明在 HEAD 里的文件会被说成
 * 新文件。`cat-file -s` 只吐一个数字,既是"HEAD 里有没有这个东西"的判据,也让我们在读之前就
 * 知道该不该读。
 */
async function fileDiff(relPath: string, pid: unknown): Promise<GitFileDiff> {
  const none: GitFileDiff = { isRepo: false, tracked: false, head: '', blocked: '', headBytes: 0 }
  if (!safeRelPath(relPath)) return none
  return withRepoDir(pid, none, async (dir) => {
    // `relPath` 按约定是仓库根相对(见 withRepoDir),和 `HEAD:<path>` 的解析基准是同一个。
    // 失败即答案:HEAD 里没有这个路径 ⇒ 未跟踪 / 新增文件。
    const size = await git(['cat-file', '-s', `HEAD:${relPath}`], dir, true)
    if (!size.ok) return { isRepo: true, tracked: false, head: '', blocked: '', headBytes: 0 } // untracked / newly added
    const headBytes = Number(size.stdout.trim()) || 0
    if (headBytes > DIFF_CAP) return { isRepo: true, tracked: true, head: '', blocked: 'too-big', headBytes }
    const show = await git(['show', `HEAD:${relPath}`], dir)
    if (!show.ok) return { isRepo: true, tracked: false, head: '', blocked: '', headBytes }
    // NUL ⇒ 二进制。utf8 解码既不会凭空造出 NUL、也不会吃掉它,所以在解出来的串上判等价于按字节判。
    if (show.stdout.includes('\0')) return { isRepo: true, tracked: true, head: '', blocked: 'binary', headBytes }
    return { isRepo: true, tracked: true, head: show.stdout, blocked: '', headBytes }
  })
}

/** Expand one porcelain XY pair into staged/unstaged entries (VSCode-style split:
 *  a path can appear in both sections). U/conflict entries are always unstaged. */
function pushStatusEntries(files: GitStatusFile[], x: string, y: string, path: string, orig?: string): void {
  if (x === '?') {
    const entry: GitStatusFile = { path, status: 'U', staged: false }
    // 尾斜杠是 porcelain 的既定写法:整个文件夹都没跟踪时它折成一条 `dir/`(见 GitStatusFile.isDir)。
    if (path.endsWith('/')) entry.isDir = true
    files.push(entry)
    return
  }
  // Any unmerged combination (UU/AA/DD/AU/…) reads as one conflict entry.
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    files.push({ path, status: 'C', staged: false })
    return
  }
  if (x !== ' ') {
    const s: GitStatusFile['status'] = x === 'A' ? 'A' : x === 'D' ? 'D' : x === 'R' ? 'R' : x === 'C' ? 'A' : 'M'
    const entry: GitStatusFile = { path, status: s, staged: true }
    if (orig) entry.renamedFrom = orig
    files.push(entry)
  }
  if (y !== ' ') {
    files.push({ path, status: y === 'D' ? 'D' : y === 'A' ? 'A' : 'M', staged: false })
  }
}

async function repoStatus(pid: unknown): Promise<GitRepoStatus> {
  const notRepo: GitRepoStatus = { isRepo: false, branch: '', unborn: false, files: [], ahead: 0, behind: 0, hasUpstream: false, stashes: 0, prefix: '' }
  return withRepoDir<GitRepoStatus>(pid, notRepo, async (dir, prefix) => {
    // `branch --show-current` works even on an unborn HEAD (fresh `git init`).
    //
    // 五条并发,不是串行 —— 墙钟还是最慢那一条。后两条是给顶部条那行常驻状态加的(见
    // GitRepoStatus 的注释:让顶部条改调 branches() 会白 spawn 两条分支列表命令)。
    const [branchR, headR, statusR, countsR, stashR] = await Promise.all([
      git(['branch', '--show-current'], dir),
      // 失败即答案:仓库还没有任何提交(unborn HEAD)。
      git(['rev-parse', '--verify', '-q', 'HEAD'], dir, true),
      git(['status', '--porcelain=v1', '-z'], dir),
      // 和 branchList 里那条**逐字相同**,含义也必须相同(见 GitRepoStatus 的同义警告)。
      // 没有 upstream 时它退出码非 0 —— 那正是 hasUpstream:false 的判据,不用另起一条。
      // 失败即答案:没有上游时这条必然非 0,那正是 hasUpstream:false 的判据。
      git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], dir, true),
      // 只要行数。`--format=%H` 是为了每组 stash 稳定占一行(默认格式带消息,消息里可以有换行)。
      git(['stash', 'list', '--format=%H'], dir)
    ])
    let branch = branchR.stdout.trim()
    if (!branch) {
      // Detached HEAD → show the short hash as the "branch".
      const short = await git(['rev-parse', '--short', 'HEAD'], dir)
      branch = short.ok ? `(${short.stdout.trim()})` : '(无分支)'
    }
    const files: GitStatusFile[] = []
    // -z format: `XY path\0` per entry; renames/copies append `origPath\0`.
    const tokens = statusR.stdout.split('\0')
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]
      if (t.length < 4) continue
      const x = t[0]
      const y = t[1]
      const path = t.slice(3)
      let orig: string | undefined
      if (x === 'R' || x === 'C' || y === 'R') {
        orig = tokens[i + 1] || undefined
        if (orig) i++
      }
      pushStatusEntries(files, x, y, path, orig)
    }
    // 输出形如 `3\t5`:左边 = upstream 独有的(我落后几个),右边 = HEAD 独有的(我领先几个)。
    const lr = /^(\d+)\s+(\d+)/.exec(countsR.stdout.trim())
    return {
      isRepo: true,
      branch,
      unborn: !headR.ok,
      files,
      behind: countsR.ok && lr ? Number(lr[1]) : 0,
      ahead: countsR.ok && lr ? Number(lr[2]) : 0,
      hasUpstream: countsR.ok && !!lr,
      // 没有 stash 时 `stash list` 成功但输出空 —— split('\n') 会给出一个空串,filter 掉。
      //
      // 读失败时给 0 —— 这里**刻意**不学 stashList 那样包一层报出来,因为消费方决定了代价不同:
      // 这个数只喂顶部工具条的 chip,而那条 chip 是 `> 0` 才画的(project-status.ts),失败 ⇒ 少
      // 一条 chip ⇒ 界面**什么都不说**。面板那条不一样:整段消失长得就像「你没有 stash」,人会
      // 照着它去切分支 —— 那才是纪律①要挡的。要把这个数也变可靠,走 git:repo-state 的 partial[]。
      stashes: stashR.ok ? stashR.stdout.split('\n').filter((s) => s.trim() !== '').length : 0,
      // `files` 是仓库根相对的;渲染层拿它换算回项目相对(文件树着色、在编辑器打开)。
      prefix
    }
  })
}

// %x1f (unit sep) between fields, %x1e (record sep) LEADING each commit — commit
// subjects can contain almost anything, so don't split on newlines. The record sep
// leads (not trails) so an appended --shortstat line stays inside its own commit's
// record instead of leaking into the next one's.
const LOG_FORMAT = '%x1e%H\x1f%P\x1f%D\x1f%an\x1f%at\x1f%s'

/** Sum insertions + deletions from a --shortstat tail ("N files changed, X
 *  insertions(+), Y deletions(-)"). Only looks past the subject's newline so a
 *  subject containing "insertions" can't false-match. */
function parseShortstat(subjectAndTail: string): number {
  const nl = subjectAndTail.indexOf('\n')
  if (nl === -1) return 0
  const tail = subjectAndTail.slice(nl + 1)
  const ins = /(\d+) insertion/.exec(tail)
  const del = /(\d+) deletion/.exec(tail)
  return (ins ? Number(ins[1]) : 0) + (del ? Number(del[1]) : 0)
}

/** 读历史失败时给界面的那句话。兜底文案不能是空串 —— `error` 为空的含义是「没失败」。 */
function logError(r: { stderr: string }): string {
  return r.stderr.trim().slice(0, ERR_CAP) || '读取提交历史失败'
}

function parseLog(raw: string): GitLogCommit[] {
  const commits: GitLogCommit[] = []
  for (const rec of raw.split('\x1e')) {
    const f = rec.replace(/^\n+/, '').split('\x1f')
    if (f.length < 6 || !f[0]) continue
    commits.push({
      hash: f[0],
      parents: f[1] ? f[1].split(' ') : [],
      refs: f[2]
        ? f[2]
            .split(', ')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
      author: f[3],
      date: Number(f[4]) || 0,
      // f[5] is the subject possibly followed by the --shortstat line(s).
      subject: f[5].split('\n')[0],
      changed: parseShortstat(f[5])
    })
  }
  return commits
}

async function repoLog(skip: number, limit: number, opts: unknown, pid: unknown): Promise<GitLogResult> {
  return withRepoDir<GitLogResult>(pid, { isRepo: false, commits: [], hasMore: false }, async (dir) => {
    const n = Math.min(Math.max(1, Math.floor(limit) || 1), 500)
    const s = Math.max(0, Math.floor(skip) || 0)
    // 筛子(magit 的 `L`)。⚠️ 每一格都**单独**校验、坏的那一格直接不加 —— 整个对象一起丢的话,
    //    一个打错的作者名会把同时开着的 --grep 一起吞掉,而屏幕上只会少几条提交。
    //    `o` 不是对象(没传 / 传了别的)时下面每一格都读到 undefined,结果就是从前那份行为。
    const o = (typeof opts === 'object' && opts !== null ? opts : {}) as Record<string, unknown>
    const author = safeLogPattern(o.author)
    const grep = safeLogPattern(o.grep)
    const filters: string[] = []
    if (author) filters.push(`--author=${author}`)
    if (grep) filters.push(`--grep=${grep}`)
    // 不分大小写只对上面那两条有意义 —— 一条都没开时加了是句废话,而废话会让下面那句
    // 「现在筛着什么」的回显多出一项人没开的东西。
    if (filters.length && o.ignoreCase === true) filters.push('--regexp-ignore-case')
    if (o.firstParent === true) filters.push('--first-parent')
    // --branches/--tags/--remotes instead of --all: --all would pull in refs/stash,
    // whose synthetic merge commits garble the graph. HEAD covers detached states;
    // on an unborn HEAD that ref errors, so retry without it (other branches may
    // still have commits, e.g. after `checkout --orphan`).
    // --shortstat gives each commit's insertions/deletions (for the graph dot's size);
    // merges show none by default, which is fine (they render at the minimum size).
    const base = [
      'log',
      '--topo-order',
      '--shortstat',
      `--skip=${s}`,
      `--max-count=${n + 1}`,
      `--format=${LOG_FORMAT}`,
      ...filters
    ]
    // 只看当前分支时**不能**再带 --branches/--tags/--remotes —— 那几个是"再加上这些 ref",
    // 加了等于没筛。这一格是全表唯一一个把 ref 集合整个换掉的开关。
    //
    // ⚠️ `--first-parent` 也走这条路,而且是**被迫**的:它是"从每个起点只走第一父",而侧枝
    //    自己的尖端也是一个起点 —— 带着 --branches 时那条侧枝照样整条列出来,开关等于没开
    //    (而且失败得很安静:少了几条合并进来的提交,看着像 --first-parent 生效了一半)。
    //    所以开了它就只从 HEAD 起走。菜单上那条标签必须把这句话说出来。
    const refs = o.headOnly === true || o.firstParent === true ? [] : ['--branches', '--tags', '--remotes']
    let r = await git([...base, 'HEAD', ...refs], dir)
    if (!r.ok && !refs.length) return { isRepo: true, commits: [], hasMore: false, error: logError(r) }
    if (!r.ok) r = await git([...base, ...refs], dir)
    // 失败要**说出来**,不能退化成一个空列表 —— 见 GitLogResult.error。注意这里已经重试过
    // 一次(去掉 HEAD,为未出生的 HEAD 留的路),所以走到这儿是两条都不行,确实是失败。
    if (!r.ok) return { isRepo: true, commits: [], hasMore: false, error: logError(r) }
    const commits = parseLog(r.stdout)
    const hasMore = commits.length > n
    return { isRepo: true, commits: hasMore ? commits.slice(0, n) : commits, hasMore }
  })
}

/**
 * 一条 `--raw` 记录的元信息:`:<srcmode> <dstmode> <srcsha> <dstsha> <status>`。
 *
 * ⚠️ 只认**一个**冒号。合并提交的组合 diff(`-c` / `--cc`)以 `::` 开头、列数也不同 ——
 * 我们从不请求那种格式(比的永远是第一父),这条正则顺带把它挡在外面而不是解歪。
 */
const RAW_META = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/

/** `--raw` 里"这一侧不存在"写成全 0 的 sha —— 那不是一个真的 commit,不能当 sha 用。 */
const nonZero = (sha: string): string | undefined => (/^0+$/.test(sha) ? undefined : sha)

/**
 * 解析 `git diff --raw -z`:记录形如 `:<m1> <m2> <sha1> <sha2> <st>\0path\0`,
 * 改名/复制多跟一个路径(`R100\0old\0new\0`)。
 *
 * ⚠️ **为什么不是 `--name-status`**(2026-09-20 换的):`--raw` 在**同一条本来就要跑的命令**里
 * 连模式位一起给回来,而模式位 160000 是"这是个子模块"的唯一可靠判据。用 name-status 的话
 * 这个事实只能丢掉(于是提交详情里点开子模块是一片空白),或者事后再补一条命令去问 ——
 * 而那条命令问的是同一棵树,纯属白跑。两个 sha 也是白送的,正好是人要判断的东西。
 *
 * ⚠️ 调用方**必须带 `--abbrev=40`**:`git diff --raw` 默认把 sha 缩到 7 位,而根提交那条分支
 * 走的 `diff-tree --raw` 给的是完整 40 位(实测)。不统一的话同一个字段会随"是不是根提交"
 * 变长度 —— 这种差别不会报错,只会在某天被拿去和一个完整 sha 比较时静悄悄地不相等。
 */
function parseRawDiff(raw: string): GitCommitFile[] {
  const tokens = raw.split('\0')
  const files: GitCommitFile[] = []
  for (let i = 0; i < tokens.length; i++) {
    const m = RAW_META.exec(tokens[i] ?? '')
    if (!m) continue
    const [, srcMode, dstMode, srcSha, dstSha, c] = m
    const sub: Partial<GitCommitFile> =
      srcMode === '160000' || dstMode === '160000'
        ? {
            submodule: true,
            ...(nonZero(srcSha) ? { subFrom: srcSha } : {}),
            ...(nonZero(dstSha) ? { subTo: dstSha } : {})
          }
        : {}
    if (c === 'R' || c === 'C') {
      const from = tokens[i + 1]
      const to = tokens[i + 2]
      if (to === undefined) break
      files.push({ path: to, status: 'R', renamedFrom: from, ...sub })
      i += 2
    } else if (c === 'M' || c === 'A' || c === 'D' || c === 'T') {
      const p = tokens[i + 1]
      if (p === undefined) break
      files.push({ path: p, status: c === 'T' ? 'M' : c, ...sub })
      i += 1
    }
  }
  return files
}

/**
 * 一次提交相对**第一父**(根提交则相对空树)的 `--raw` 原始输出。
 *
 * ⚠️ 有父的那条**必须**写成 `diff <parent> <hash>`:`diff-tree <merge>` 不带 `-m/-c/--cc`
 * 时对合并提交**一个字都不输出**,而"没输出"在上层会被读成"这条提交没有改动" ——
 * 一条合并提交因此整个变成空的,还不报错。
 */
function rawFilesOf(
  dir: string,
  hash: string,
  parentHash: string,
  paths: readonly string[] = []
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const flags = ['--raw', '-z', '-r', '-M', '--abbrev=40']
  const sel = ['--', ...paths]
  return parentHash
    ? git(['diff', ...flags, parentHash, hash, ...sel], dir)
    : git(['diff-tree', '--no-commit-id', ...flags, '--root', hash, ...sel], dir)
}

async function commitDetail(hash: string, pid: unknown): Promise<GitCommitDetail | null> {
  const h = safeHash(hash)
  if (!h) return null
  return withRepoDir(pid, null, async (dir) => {
    const meta = await git(['log', '-1', '--format=%H\x1f%P\x1f%an\x1f%ae\x1f%at\x1f%B', h, '--'], dir)
    if (!meta.ok) return null
    const f = meta.stdout.split('\x1f')
    if (f.length < 6) return null
    const parents = f[1] ? f[1].split(' ').filter(Boolean) : []
    // Changed files vs the FIRST parent (merge commits show their first-parent delta,
    // like GitHub's default view); a root commit diffs against the empty tree.
    const filesR = await rawFilesOf(dir, f[0], parents[0] ?? '')
    return {
      hash: f[0],
      parents,
      author: f[2],
      email: f[3],
      date: Number(f[4]) || 0,
      message: f[5].replace(/\n+$/, ''),
      files: filesR.ok ? parseRawDiff(filesR.stdout) : []
    }
  })
}

/**
 * 两条 ref 之间那一屏的头一帧。
 *
 * ⚠️ 两端先各自 `rev-parse --verify <x>^{commit}`,**解析不了就直说是哪一端**。少了这一步,
 * 一个打错的名字会一路走到 `diff A..B`,而那条命令的 stderr 是 git 的原话("unknown revision
 * or path not in the working tree")—— 它同时也是"这是个路径不是 ref"的说法,读的人分不清
 * 自己是打错了名字还是这两条 ref 真的没差别。
 */
async function rangeDetail(range: GitRange, pid: unknown): Promise<GitRangeDetail> {
  return withRepoDir(pid, badRange(range, '这个项目不是 git 仓库。'), async (dir) => {
    const ends = await Promise.all(
      [range.from, range.to].map((r) => git(['rev-parse', '--verify', '--quiet', `${r}^{commit}`], dir))
    )
    for (const [i, r] of ends.entries()) {
      if (!r.ok || !r.stdout.trim()) {
        const which = i === 0 ? range.from : range.to
        return badRange(range, `解析不了 \`${which}\` —— 它不是一条能找到的提交。`)
      }
    }
    const spec = `${range.from}${range.symmetric ? '...' : '..'}${range.to}`
    const [countR, filesR] = await Promise.all([
      // ⚠️ 条数**永远走两个点**,哪怕这一屏是三个点的 diff。`rev-list` 的 `A...B` 是
      //    **对称差**(A 独有的 + B 独有的都数),和 `diff` 的 `A...B`(共同祖先到 B)是
      //    两个完全不同的东西 —— 把 spec 直接递给 rev-list 会把主干那几条也算进来,
      //    显示成"这个分支做了 7 件事"而它只做了 1 件。而 `A..B` 恰好就是
      //    `merge-base(A,B)..B`,正是三个点那一屏想数的东西,所以一份写法两边都对。
      git(['rev-list', '--count', `${range.from}..${range.to}`, '--'], dir),
      // `--abbrev=40` / 模式位的理由见 parseRawDiff —— 这一屏和提交详情共用那个解析器,
      // 少给一个 flag 就会在这一屏得到半截 sha。
      git(['diff', '--raw', '-z', '-r', '-M', '--abbrev=40', spec, '--'], dir)
    ])
    // 两端都验过了,走到这儿还失败就是真出了别的事 —— 照实说,不要退化成空列表。
    if (!filesR.ok) return badRange(range, filesR.stderr.trim() || '取这一段的文件列表失败。')
    return {
      ...range,
      ok: true,
      fromHash: ends[0].stdout.trim(),
      toHash: ends[1].stdout.trim(),
      commits: countR.ok ? Number(countR.stdout.trim()) || 0 : 0,
      files: parseRawDiff(filesR.stdout)
    }
  })
}

async function commitFileDiff(
  hash: string,
  path: string,
  oldPath: string | undefined,
  pid: unknown
): Promise<GitCommitFileDiff> {
  const h = safeHash(hash)
  const p = safeRelPath(path)
  const op = oldPath === undefined ? null : safeRelPath(oldPath)
  if (!h || !p || (oldPath !== undefined && !op)) return { ok: false, before: '', after: '', truncated: false }
  return withRepoDir<GitCommitFileDiff>(pid, { ok: false, before: '', after: '', truncated: false }, async (dir) => {
    const parent = await git(['rev-list', '--parents', '-n', '1', h], dir)
    const parentHash = parent.ok ? (parent.stdout.trim().split(/\s+/)[1] ?? '') : ''
    // Missing on a side = added/deleted by this commit — an empty side is expected.
    // ⚠️ 两条都标 `probe`:对任何一个被这条提交**新增或删除**的文件,其中一侧必然失败 ——
    //    那是判据不是故障,不标的话每展开一个这样的文件都往 log-bus 里写一条预期内的红。
    const beforeR = parentHash
      ? await git(['show', `${parentHash}:${op ?? p}`], dir, true)
      : { ok: false, stdout: '' }
    const afterR = await git(['show', `${h}:${p}`], dir, true)
    // ⚠️ gitlink(子模块)没有 blob —— 上面两条 `show` 在**两侧都会失败**,而那个失败和
    //    「这一侧本来就没有这个文件」长得一模一样。不分辨的话这里会给出两个空串,界面上就是
    //    一片空白(图1 那个样子),而且不报错。判据是 `--raw` 的 160000 模式位,和
    //    git-apply.ts 判工作区子模块是同一条;同一条命令顺带把前后两个 sha 也给回来了。
    //
    //    ⚠️ 这个判断**必须留在这一侧**,不能让调用方把 GitCommitFile.submodule 传进来:
    //    「文件历史」那条路(git.tsx 的 fileHistory)自己造的 GitCommitFile 里根本没有那一格,
    //    指望调用方的话,从历史点进来的同一个子模块照样是一片空白。
    if (!beforeR.ok || !afterR.ok) {
      const rawR = await rawFilesOf(dir, h, parentHash, op && op !== p ? [op, p] : [p])
      const e = rawR.ok ? parseRawDiff(rawR.stdout).find((x) => x.path === p) : undefined
      // 格式对齐 git 自己的 `diff.submodule=short`(见 git-apply.ts 里解析它的那一处)。
      if (e?.submodule)
        return {
          ok: true,
          before: e.subFrom ? `Subproject commit ${e.subFrom}\n` : '',
          after: e.subTo ? `Subproject commit ${e.subTo}\n` : '',
          truncated: false
        }
    }
    const before = beforeR.ok ? beforeR.stdout : ''
    const after = afterR.ok ? afterR.stdout : ''
    const truncated =
      before.length > DIFF_CAP || after.length > DIFF_CAP || before.includes('\0') || after.includes('\0')
    return { ok: true, before: truncated ? '' : before, after: truncated ? '' : after, truncated }
  })
}

/** One file's commit history, following renames. Same paging contract as repoLog. */
async function fileLog(relPath: unknown, skip: number, limit: number, pid: unknown): Promise<GitLogResult> {
  const p = safeRelPath(relPath)
  if (!p) return { isRepo: false, commits: [], hasMore: false }
  return withRepoDir<GitLogResult>(pid, { isRepo: false, commits: [], hasMore: false }, async (dir) => {
    const n = Math.min(Math.max(1, Math.floor(limit) || 1), 500)
    const s = Math.max(0, Math.floor(skip) || 0)
    const r = await git(
      ['log', '--follow', `--skip=${s}`, `--max-count=${n + 1}`, `--format=${LOG_FORMAT}`, '--', p],
      dir
    )
    if (!r.ok) return { isRepo: true, commits: [], hasMore: false, error: logError(r) }
    const commits = parseLog(r.stdout)
    const hasMore = commits.length > n
    return { isRepo: true, commits: hasMore ? commits.slice(0, n) : commits, hasMore }
  })
}

export function registerStatusHandlers(): void {
  on(CH.git.fileDiff, (_event, relPath: unknown, pid: unknown): Promise<GitFileDiff> =>
    fileDiff(typeof relPath === 'string' ? relPath : '', pid)
  )
  on(CH.git.status, (_event, pid: unknown): Promise<GitRepoStatus> => repoStatus(pid))
  on(CH.git.log, (_event, skip: unknown, limit: unknown, opts: unknown, pid: unknown): Promise<GitLogResult> =>
    repoLog(typeof skip === 'number' ? skip : 0, typeof limit === 'number' ? limit : 200, opts, pid)
  )
  on(CH.git.commitDetail, (_event, hash: unknown, pid: unknown): Promise<GitCommitDetail | null> =>
    commitDetail(typeof hash === 'string' ? hash : '', pid)
  )
  on(
    CH.git.commitFileDiff,
    (_event, hash: unknown, path: unknown, oldPath: unknown, pid: unknown): Promise<GitCommitFileDiff> =>
      commitFileDiff(
        typeof hash === 'string' ? hash : '',
        typeof path === 'string' ? path : '',
        typeof oldPath === 'string' ? oldPath : undefined,
        pid
      )
  )
  on(
    CH.git.fileLog,
    (_event, path: unknown, skip: unknown, limit: unknown, pid: unknown): Promise<GitLogResult> =>
      fileLog(path, typeof skip === 'number' ? skip : 0, typeof limit === 'number' ? limit : 200, pid)
  )
  // ── magit status buffer 的一帧 ───────────────────────────────────────────
  //
  // ⚠️ 它**不替代** `git:status`(v1):经典面板与顶部工具条还在用那条,让一个稳定件跟着换
  // 解析器是拿它去赌。两者的一致性由 git-state.test.ts 的交叉矩阵钉住。
  on(CH.git.repoState, (_e, pid: unknown): Promise<GitRepoState> => repoState(dirForRequest(pid)))
  // ⚠️ 走 withRepoDir(cwd = 仓库根),不是 withProjectDir:`prefix` 是 repoState 吐出来的
  //    `dir/` —— 仓库根相对;而 `ls-files` 的 pathspec 和**输出**都按 cwd 算。cwd 留在子目录
  //    项目的目录上,问的是另一个目录、回来的路径也和 repoState 那一帧对不上。
  on(CH.git.untrackedList, (_e, prefix: unknown, limit: unknown, pid: unknown) =>
    withRepoDir(pid, { paths: [], truncated: false }, async (dir) => {
      const p = safeRelPath(prefix)
      if (p === null) return { paths: [], truncated: false }
      return untrackedList(p, typeof limit === 'number' ? limit : 200, dir)
    })
  )
  // ── 两条 ref 之间(magit 的 `d r`)────────────────────────────────────────
  on(CH.git.rangeDetail, (_e, range: unknown, pid: unknown): Promise<GitRangeDetail> => {
    const r = readRange(range, safeRef)
    if (!r) return Promise.resolve(badRange(null, '参数不合法(两端都要给,而且要说清是两个点还是三个点)。'))
    return rangeDetail(r, pid)
  })
}
