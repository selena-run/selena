// P3-5(见 设计文档)拆出来的一个域:二分查找 + 克隆 +
// git config 读写。三件事彼此并不相关,归成一个文件纯粹是因为各自体量都小,单独成文件没必要。
import { existsSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { sequencerAt } from '../git-fs'
import { classifyNet } from '../git-classify'
import { repoLayout } from '../git-state'
import { addFolderProject, isRemoteProjectPath } from '../projects'
import { parseBisectLog } from '../../shared/git'
import type { ConfigReadResult, GitBisectState, GitNetResult, GitOpResult } from '../../shared/git'
import { git, gitWrite, gitNet, withRepoDir, opResult, NOT_REPO, BAD_INPUT, afterWrite, on } from './shared'
import { safeBranchName, safeDepth, safeGitUrl, safeRef, safeRemote, safeWorktreePath } from './args'
import { CH } from '../../shared/api/channels'

// ── 二分找坏提交(magit 的 `B`)───────────────────────────────────────────────
// 这一族和别的写操作不一样的地方在于:它**不改任何内容**,只是反复把 HEAD 挪到某条待测的
// 提交上。所以危险不在"做错了改坏什么",而在"人以为完事了、其实还停在半路的 detached HEAD 上"。
// 界面上那句话比命令本身重要 —— 见 GitBisectState 的注释。

/**
 * 现在这次 bisect 走到哪儿了。**不在 bisect 里不是错误**,回一份 `active:false` 的空表。
 *
 * 数字全部从 `git bisect log` 数出来 —— 那是 git 自己维护的账本(`.git/BISECT_LOG`),
 * 每标一次它就多一行 `# good: [sha] 标题`。定位到之后它还会多一行 `# first bad commit:`。
 *
 * ⚠️ "还剩几步"(`Bisecting: N revisions left`)**不在这份账里** —— 那句只出现在每次
 * good / bad 的**命令输出**里。所以它走 {@link bisectRun} 的 `note`,不进这份状态。
 */
async function bisectState(pid: unknown): Promise<GitBisectState> {
  const empty = {
    ok: true,
    active: false,
    log: '',
    good: 0,
    bad: 0,
    skipped: 0,
    firstBad: '',
    firstBadSubject: '',
    error: ''
  }
  return withRepoDir(pid, { ...empty, ok: false, error: '这个项目不是 git 仓库。' }, async (dir) => {
    // 失败即答案:没在 bisect 里时 `bisect log` 退 1(说 "You need to start by...")。
    const r = await git(['bisect', 'log'], dir, true)
    if (!r.ok) return empty
    const log = r.stdout.slice(0, 20000)
    // ⚠️ 数数走 `parseBisectLog`(shared/git.ts)—— 状态页那一帧用的是**同一个**解析器,
    //    在这儿另抄一份的话两处迟早对同一次 bisect 报出两组数字。
    return { ok: true, active: true, log, ...parseBisectLog(log), error: '' }
  })
}

/**
 * 开一次 bisect(magit 的 `B B`)。两端**都要给**:哪条是坏的、哪条还是好的。
 *
 * ⚠️ 参数顺序是 `start <bad> <good>` —— 反过来写不会报错,git 会老老实实按"坏的那条在
 * 历史更早处"去二分,然后给出一条完全错误的结论。这是这条命令唯一真正的坑,所以两个参数
 * 在这一层就是**两个具名的形参**,不是一个数组。
 */
async function bisectStart(bad: unknown, good: unknown, pid: unknown): Promise<GitOpResult> {
  const b = safeRef(bad)
  const g = safeRef(good)
  if (!b || !g) return { ok: false, error: '坏的那条和好的那条都要给,而且得是合法的提交。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // ⚠️ 走 gitWrite 而不是 git():它要挪 HEAD(等于一次 checkout),post-checkout 钩子会跑。
    const r = await gitWrite(['bisect', 'start', b, g], dir, ['post-checkout'])
    if (!r.ok) return opResult(r)
    return { ok: true, error: '', note: bisectSay(r.stdout + r.stderr) }
  })
}

/**
 * 给当前这条提交表个态,或者收摊(magit 的 `B b` / `B g` / `B k` / `B r`)。
 *
 * `ref` 留空 = 就说当前这条(最常用的一种);给了就是说那一条。
 */
async function bisectMark(action: unknown, ref: unknown, pid: unknown): Promise<GitOpResult> {
  const a = action === 'good' || action === 'bad' || action === 'skip' || action === 'reset' ? action : null
  if (!a) return BAD_INPUT
  const at = ref === undefined || ref === null || ref === '' ? null : safeRef(ref)
  if (ref && !at) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    // ⚠️ 不在 bisect 里就先拦下来:`git bisect good` 那时会印一句英文 usage 并退 1,而屏幕上
    //    看起来就是"按了没反应"。`reset` 是唯一的例外 —— 收摊本来就该允许在半路上按。
    if (a !== 'reset' && (await sequencerAt(layout.gitDir)).kind !== 'bisect')
      return { ok: false, error: '现在没有正在进行的二分查找。先按 B B 开一次。', kind: 'nothing-to-do' }
    const r = await gitWrite(['bisect', a, ...(at ? [at] : [])], dir, ['post-checkout'])
    if (!r.ok) return opResult(r)
    return { ok: true, error: '', note: a === 'reset' ? '回到出发的那条分支了。' : bisectSay(r.stdout + r.stderr) }
  })
}

/**
 * 从一次 bisect 命令的输出里挑出**唯一值得说的那句**。
 *
 * 两种:还在走(`Bisecting: N revisions left…`)/ 定位到了(`<sha> is the first bad commit`)。
 * 后者要额外把"还得按 r 才回得去"补上 —— git 自己不说这句,而它正是最容易被漏掉的一步。
 */
export function bisectSay(out: string): string {
  // git 2.56 起是 `is the first 'bad' commit`(术语加了引号),老版本没有引号 —— 两种都认。
  const done = /^([0-9a-f]{7,40}) is the first '?bad'? commit/m.exec(out)
  if (done) return `找到了:${done[1].slice(0, 7)} 是第一条坏的。⚠️ 还没结束 —— 按 r 收摊才回得到原来那条分支。`
  const left = /^Bisecting: .*$/m.exec(out)
  return left ? left[0] : ''
}

// ── 克隆(magit 的 `C`)──────────────────────────────────────────────────────

/**
 * 克一个仓库下来,并把它**登记成一个项目**。
 *
 * ⚠️ 这条和这一层别的所有命令都不一样:它**不在当前项目里跑**(当前项目只用来定个默认的
 * 落脚处),`cwd` 是目标的**父目录**。所以 `dirForRequest` 那一套在这儿只出现在渲染层
 * 给默认值的时候,主进程这边一个字都不看。
 *
 * ⚠️ 目标目录**必须还不存在**:`git clone` 撞见一个非空目录会拒绝,而撞见一个空目录会
 * 直接用 —— 后者听起来没问题,但那个空目录可能是人手滑打错的路径,克完就散在盘上没人管。
 * 所以这里比 git 更严一格。
 */
async function cloneRepo(url: unknown, dest: unknown, opts: { bare?: unknown; depth?: unknown }, pid: unknown): Promise<GitNetResult> {
  const u = safeGitUrl(url)
  const d = safeWorktreePath(dest)
  if (!u || !d) return { ok: false, error: '地址和落脚的目录都要给,而且不能以 - 开头。' }
  if (!isAbsolute(d)) return { ok: false, error: '落脚的目录要给绝对路径。' }
  // ⚠️ 克到**远程执行节点**里本期不支持,而且必须**明说**(§8.2 / H7)。放它过去的话:
  //    `existsSync` 在这台 mac 上一律 false → clone 真的在 VM 里跑起来 → 最后那句
  //    `addFolderProject(d)` 把一个 VM 里的路径登记成**本机项目** —— 一个从此哪个面板都
  //    打不开、而且看不出为什么的项目。宁可在这儿拦住。
  if (isRemoteProjectPath(d)) {
    return { ok: false, error: '这个落脚目录在远程执行节点里 —— 克隆到远程本期还不支持,请在 VM 里直接 git clone。' }
  }
  if (existsSync(d)) return { ok: false, error: `${d} 已经在了 —— 换一个还不存在的目录。` }
  const depth = opts.depth === undefined || opts.depth === null || opts.depth === '' ? null : safeDepth(opts.depth)
  if (opts.depth && depth === null) return { ok: false, error: '只取最近几条:得是 1 到 100000 的整数。' }
  const parent = dirname(d)
  if (!existsSync(parent)) return { ok: false, error: `${parent} 不在 —— 先建好上一层。` }
  const args = ['clone', ...(opts.bare ? ['--bare'] : []), ...(depth ? ['--depth', String(depth)] : []), '--', u, d]
  const r = await gitNet(args, parent)
  if (!r.ok) return { ok: false, ...classifyNet(r.stderr, r.timedOut) }
  // ⚠️ bare 仓库**不登记成项目** —— 项目那一侧要的是一个能打开、能编辑的工作区,
  //    而 bare 里根本没有工作区。克下来就完事,路径告诉人自己。
  if (opts.bare) return { ok: true, summary: `克到 ${d} 了(bare,没有工作区,所以没登记成项目)。` }
  const p = addFolderProject(d)
  void pid
  return {
    ok: true,
    summary: p
      ? `克到 ${d} 了,已经登记成项目「${p.name}」—— 在项目切换里能直接打开(这一屏还停在原来的项目上)。`
      : `克到 ${d} 了。⚠️ 登记成项目那一步没成,自己去「打开文件夹」加一下。`
  }
}

// ── git config 的读写(magit 的 `b C` / `f C` / `F C` / `P C` / `M C`)───────

/**
 * 允许被这一层读写的 config 键 —— **白名单,不是黑名单**。
 *
 * ⚠️ 这是整条路唯一的闸,而且必须是白名单:放开成"任意键"等于把 `core.editor`、
 * `core.hooksPath`、`credential.helper` 都交给渲染层 —— 那三个各自都能变成一次远程代码执行
 * 或者一次凭据泄露。这一层的全部纪律是"渲染层只送结构化意图",一个能写任意 config 的口子
 * 会把它整个作废。
 *
 * `<x>` 那一段(分支名 / 远端名)由调用方填,各自过 `safeBranchName` / `safeRemote`。
 */
const CONFIG_KEYS = {
  branch: ['description', 'rebase', 'pushRemote', 'remote', 'merge'],
  remote: ['url', 'fetch', 'pushurl', 'push', 'tagOpt'],
  repo: ['pull.rebase', 'remote.pushDefault', 'merge.ff', 'rebase.autoStash']
} as const

/** 把一次请求翻成真正的 config 键;不合法回 null(**绝不**拼一个没验过的键)。 */
function configKeyOf(scope: unknown, name: unknown, key: unknown): string | null {
  const k = typeof key === 'string' ? key.trim() : ''
  if (scope === 'repo') return (CONFIG_KEYS.repo as readonly string[]).includes(k) ? k : null
  if (scope === 'branch') {
    const b = safeBranchName(name)
    return b && (CONFIG_KEYS.branch as readonly string[]).includes(k) ? `branch.${b}.${k}` : null
  }
  if (scope === 'remote') {
    const r = safeRemote(name)
    return r && (CONFIG_KEYS.remote as readonly string[]).includes(k) ? `remote.${r}.${k}` : null
  }
  return null
}

/** 读一批 config(白名单内的)。读不到的**不给键**,而不是给空串 —— "没配"和"配成空"不一样。 */
async function configRead(scope: unknown, name: unknown, pid: unknown): Promise<ConfigReadResult> {
  return withRepoDir<ConfigReadResult>(pid, { ok: false, values: {}, error: '这个项目不是 git 仓库。' }, async (dir) => {
    const list =
      scope === 'repo' ? CONFIG_KEYS.repo : scope === 'branch' ? CONFIG_KEYS.branch : scope === 'remote' ? CONFIG_KEYS.remote : null
    if (!list) return { ok: false, values: {}, error: '不认识这个配置范围。' }
    const values: Record<string, string> = {}
    for (const k of list) {
      const full = configKeyOf(scope, name, k)
      if (!full) continue
      // 失败即答案:这个键没配过(`--get` 找不到时退出码 1)。
      const r = await git(['config', '--get', full], dir, true)
      if (r.ok && r.stdout.trim()) values[k] = r.stdout.trim()
    }
    return { ok: true, values, error: '' }
  })
}

/** 写一个 config。**值为空 = 删掉这一项**(`--unset`)—— 那是"恢复默认"的正确表达。 */
async function configWrite(scope: unknown, name: unknown, key: unknown, value: unknown, pid: unknown): Promise<GitOpResult> {
  const full = configKeyOf(scope, name, key)
  if (!full) return { ok: false, error: '不认识这个配置项(只认那几个白名单里的)。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const v = typeof value === 'string' ? value.trim() : ''
    if (v.length > 500 || /[\x00-\x1f]/.test(v)) return { ok: false, error: '值太长或者含控制字符。' }
    if (!v) {
      // `--unset` 在"本来就没配"时退出码是 5 —— 那不是错误,是"已经是默认了"。
      const r = await gitWrite(['config', '--unset', full], dir)
      return r.ok || /\bexit 5\b/.test(r.stderr) ? { ok: true, error: '' } : opResult(r)
    }
    return opResult(await gitWrite(['config', full, v], dir))
  })
}

export function registerBisectCloneConfigHandlers(): void {
  // bisect:除了纯读那条,全部走 afterWrite —— 它们每一条都在挪 HEAD,状态页上"在哪条分支上"
  // 那一行会跟着变(而且多半会变成 detached)。
  on(CH.git.bisectState, (_e, pid: unknown): Promise<GitBisectState> => bisectState(pid))
  on(CH.git.bisectStart, (_e, bad: unknown, good: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(bisectStart(bad, good, pid))
  )
  on(CH.git.bisectMark, (_e, action: unknown, ref: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(bisectMark(action, ref, pid))
  )
  // clone **不过 afterWrite**:它压根没动当前项目 —— 刷新当前仓库的状态是白跑一趟。
  on(CH.git.clone, (_e, url: unknown, dest: unknown, opts: unknown, pid: unknown): Promise<GitNetResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return cloneRepo(url, dest, { bare: o['bare'] === true, depth: o['depth'] }, pid)
  })
  on(CH.git.configRead, (_e, scope: unknown, name: unknown, pid: unknown) => configRead(scope, name, pid))
  on(CH.git.configWrite, (_e, scope: unknown, name: unknown, key: unknown, value: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(configWrite(scope, name, key, value, pid))
  )
}
