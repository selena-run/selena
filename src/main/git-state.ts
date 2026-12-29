// ─────────────────────────────────────────────────────────────────────────────
// magit status buffer 的一帧 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 一次 IPC 拿全:HEAD / 上游 / 未推未拉的**提交列表** / 文件 / 冲突 / stash / **中间态** / 钩子。
//
// ## 为什么要聚合
//
// 现在一次刷新是 11 个 spawn(status 5 条 + branches 5 条 + stash 1 条),而且信息还不够 ——
// magit 要的"你正停在一次 rebase 中间"根本没人问。改用 `status --porcelain=v2 --branch`
// 之后一条命令同时给出 branch.oid / branch.head / branch.upstream / branch.ab 和逐文件的
// **模式位、rename 分数、子模块标记**,整帧压到 ~6 个 spawn。
//
// ## ⚠️ 不动 `git:status`(v1)
//
// 经典面板与顶部工具条都在用它。让一个稳定件跟着换解析器是拿它去赌 —— 而两套 UI 对同一个
// 仓库说两种话是最难查的那类 bug。两者的一致性由 git-state.test.ts 里那条交叉矩阵钉住。

import { readdirSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import type { GitLogCommit, GitStashEntry } from '../shared/git'
import type { GitConflictFile, GitRepoState, GitSequencer, GitSequencerActions, GitStateFile, UntrackedListResult } from '../shared/git-state'
import { run } from './git-run'
import { hasHook } from './git-run'
import { sequencerAt } from './git-fs'

// 中间态的读取整份搬去了 `git-sequencer.ts`(electron-free,VM 里的执行节点 import 同一份)。
// 这里原样再导出:调用点和测试还认这个名字,而「它住在哪个文件」不是它们该关心的事。
//
// ⚠️ 它是**本机**那一支。要"这个仓库现在停在哪儿"、而仓库可能在远程执行节点上时,用
//    `git-fs.ts` 的 {@link sequencerAt}(它按路径分流,远程走一次 `git.sequencer` RPC)。
//    直接调 readSequencer 在远程项目上会安静地回 `{kind:'none'}` —— 长得和"没事"一模一样。
export { readSequencer } from './git-sequencer'

// `--no-optional-locks` 是 git 的**顶层**选项,必须排在子命令之前。理由见 git-ipc 里同名
// 包装上的注释(不为只读刷新去抢 index.lock)。
const git = (args: string[], cwd: string, probe = false): ReturnType<typeof run> =>
  run(['--no-optional-locks', ...args], { cwd, class: 'read-fast', expectFailure: probe })

// ── porcelain=v2 的解析 ───────────────────────────────────────────────────────
//
// 记录形状(`-z`,每条以 NUL 结束):
//   `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
//   `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>` **再跟一个 NUL 段是 <origPath>**
//   `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
//   `? <path>` / `! <path>`
//   `# branch.oid|head|upstream|ab …`
//
// ⚠️ **`2` 记录多吃一个 NUL 段**(2026-08-12 实测确认:`…R100 新路径\0旧路径\0`)。漏掉这一步
// 不会报错 —— 它会把旧路径当成下一条记录去解析,于是**从那儿往后每一条都错位一格**,而错位
// 后的记录多半仍然"看起来像"一条合法记录。这是这个解析器唯一能静默毁掉整帧的地方。

export interface ParsedPorcelain {
  oid: string
  branch: string
  detached: boolean
  unborn: boolean
  upstreamRef: string
  ahead: number
  behind: number
  hasAb: boolean
  files: GitStateFile[]
  conflicts: GitConflictFile[]
}

/** 模式位 160000 = 子模块(gitlink)。numstat 判不出来,只有模式位认得。 */
const SUBMODULE_MODE = '160000'

/**
 * porcelain v2 每条记录的第三格。普通文件是 `N...`;子模块是 `S<c><m><u>`,
 * 三位分别是「指向的提交变了 / 它自己的工作区脏了 / 它里面有未跟踪文件」,不占位时是 `.`。
 *
 * ⚠️ 这一格 git **一直在给**,而我们一直丢着。见 GitStateFile.sub 的注释:丢掉它之后
 * 「该在外层提交」和「该进去处理」这两件事在界面上长得一模一样。
 */
function subState(field: string | undefined): Pick<GitStateFile, 'sub'> {
  if (!field || field[0] !== 'S') return {}
  return {
    sub: {
      commitChanged: field[1] === 'C',
      modified: field[2] === 'M',
      untracked: field[3] === 'U'
    }
  }
}

export function parsePorcelainV2(raw: string): ParsedPorcelain {
  const out: ParsedPorcelain = {
    oid: '',
    branch: '',
    detached: false,
    unborn: false,
    upstreamRef: '',
    ahead: 0,
    behind: 0,
    hasAb: false,
    files: [],
    conflicts: []
  }
  // 末尾那个 NUL 会切出一个空段,filter 掉;但**不能** trim 每一段(路径可以有前后空格)。
  const recs = raw.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]
    if (!r) continue
    const tag = r[0]
    if (tag === '#') {
      const [, key, ...rest] = r.split(' ')
      const val = rest.join(' ')
      if (key === 'branch.oid') {
        // 未出生的 HEAD 这一格是字面量 `(initial)`。
        out.unborn = val === '(initial)'
        out.oid = out.unborn ? '' : val
      } else if (key === 'branch.head') {
        out.detached = val === '(detached)'
        out.branch = out.detached ? '' : val
      } else if (key === 'branch.upstream') {
        out.upstreamRef = val
      } else if (key === 'branch.ab') {
        // `+1 -0`。⚠️ 没有上游时这一行**整条不出现** —— 那正是 hasUpstream:false 的判据,
        // 不要用 ahead===0&&behind===0 去猜(「已同步」和「没有上游」完全是两回事)。
        const m = /^\+(\d+)\s+-(\d+)$/.exec(val)
        if (m) {
          out.ahead = Number(m[1])
          out.behind = Number(m[2])
          out.hasAb = true
        }
      }
      continue
    }
    if (tag === '?' || tag === '!') {
      if (tag === '!') continue // 忽略被 ignore 的
      const p = r.slice(2)
      out.files.push({
        path: p,
        x: '?',
        y: '?',
        modeHead: '',
        modeIndex: '',
        modeWorktree: '',
        untracked: true,
        // 尾斜杠是 porcelain 的既定写法:整个目录都没跟踪时它折成一条 `dir/`。
        ...(p.endsWith('/') ? { isDir: true as const } : {})
      })
      continue
    }
    if (tag === '1' || tag === '2') {
      const f = r.split(' ')
      // 1: [tag, XY, sub, mH, mI, mW, hH, hI, ...path]
      // 2: [tag, XY, sub, mH, mI, mW, hH, hI, Xscore, ...path]
      const pathAt = tag === '1' ? 8 : 9
      if (f.length <= pathAt) continue
      const xy = f[1]
      const path = f.slice(pathAt).join(' ') // 路径里可以有空格
      const entry: GitStateFile = {
        path,
        x: xy[0],
        y: xy[1],
        modeHead: f[3],
        modeIndex: f[4],
        modeWorktree: f[5],
        ...(f[3] === SUBMODULE_MODE || f[4] === SUBMODULE_MODE ? { submodule: true as const } : {}),
        ...subState(f[2])
      }
      if (tag === '2') {
        const score = Number(f[8]?.slice(1))
        if (Number.isFinite(score)) entry.score = score
        // ⚠️ 就是这一步:旧路径是**下一个 NUL 段**。吃掉它,否则后面全部错位。
        entry.origPath = recs[++i] ?? ''
      }
      out.files.push(entry)
      continue
    }
    if (tag === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const f = r.split(' ')
      if (f.length <= 10) continue
      out.conflicts.push({
        path: f.slice(10).join(' '),
        xy: f[1],
        base: f[7],
        ours: f[8],
        theirs: f[9]
      })
    }
  }
  return out
}

// ── 中间态 ───────────────────────────────────────────────────────────────────
// `readSequencer` / `parseTodo` 见 `git-sequencer.ts`(文件顶上已 re-export)。

/**
 * 这个中间态**实际支持**哪几个动作。
 *
 * ⚠️ 由主进程从状态推导,**不由渲染层指定**:界面手上的状态可能是旧的,而
 * `git merge --skip` 根本不存在、`rebase --quit` 和 `--abort` 的后果完全不同。
 * 一个打到不存在的子命令的按钮,只有在你按下去的那一刻才会报错。
 */
export function sequencerActions(s: GitSequencer): GitSequencerActions {
  switch (s.kind) {
    case 'rebase':
    case 'am':
    case 'cherry-pick':
    case 'revert':
      return { canContinue: true, canSkip: true, canAbort: true, canQuit: true }
    case 'merge':
      // merge 没有 --skip 也没有 --quit。
      return { canContinue: true, canSkip: false, canAbort: true, canQuit: false }
    case 'bisect':
      // bisect 的词汇不一样:good/bad/skip/reset,没有 continue。
      return { canContinue: false, canSkip: true, canAbort: true, canQuit: false }
    default:
      return { canContinue: false, canSkip: false, canAbort: false, canQuit: false }
  }
}

// ── 一帧 ─────────────────────────────────────────────────────────────────────

const LOG_FMT = '%H\x1f%P\x1f%D\x1f%an\x1f%at\x1f%s'

function parseSideLog(raw: string): { left: GitLogCommit[]; right: GitLogCommit[] } {
  const left: GitLogCommit[] = []
  const right: GitLogCommit[] = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    // `%m` 给出 '<'(左侧独有 = upstream 有我没有 = 未拉)或 '>'(右侧 = 我有远端没有 = 未推)。
    const side = line[0]
    const f = line.slice(1).split('\x1f')
    if (f.length < 6) continue
    const c: GitLogCommit = {
      hash: f[0],
      parents: f[1] ? f[1].split(' ') : [],
      refs: f[2] ? f[2].split(', ').map((s) => s.trim()).filter(Boolean) : [],
      author: f[3],
      date: Number(f[4]) || 0,
      subject: f[5],
      changed: 0
    }
    if (side === '<') left.push(c)
    else if (side === '>') right.push(c)
  }
  return { left, right }
}

function parseStash(raw: string): GitStashEntry[] {
  const out: GitStashEntry[] = []
  for (const rec of raw.split('\x1e')) {
    const f = rec.replace(/^\n/, '').split('\x1f')
    if (f.length < 4) continue
    const m = /stash@\{(\d+)\}/.exec(f[0])
    if (!m) continue
    out.push({ index: Number(m[1]), date: Number(f[1]) || 0, hash: f[2], message: f[3] })
  }
  return out
}

let generation = 0
/** 写操作 / `git:changed` 之后调一次 —— 界面据此丢弃过期响应,diff 缓存据此作废。 */
export function bumpGitGeneration(): number {
  return ++generation
}

/** 仓库根 / gitdir 的解析结果。变得很少,但 `git worktree`、`git init` 会改它。 */
export interface RepoLayout {
  root: string
  gitDir: string
  commonDir: string
  isLinkedWorktree: boolean
  /** `dir` 相对仓库根的前缀(`--show-prefix`,带结尾 `/`;`dir` 就是仓库根时为空串)。见 GitRepoState.prefix。 */
  prefix: string
}

/**
 * 一次 `rev-parse` 问五件事。输出是五行,顺序与参数一致(2026-08-12 实测四行;`--show-prefix`
 * 2026-11-07 加在最后)。
 *
 * ⚠️ `--git-dir` / `--git-common-dir` 可能是**相对路径**(普通仓库里就是字面量 `.git`),
 * 要相对 cwd 解析成绝对路径 —— 中间态那些文件是拿它去拼的,相对路径在别的 cwd 下会指错地方。
 *
 * ⚠️ prefix 那一行**不 trim**(按位置取原样):目录名首尾可以是空格,trim 掉就是另一个目录;
 *    在仓库根时它是空行。同 git-ipc/shared.ts 的 repoAt。
 */
export async function repoLayout(dir: string): Promise<RepoLayout | null> {
  const r = await git(
    ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel', '--is-inside-work-tree', '--show-prefix'],
    dir,
    true
  )
  if (!r.ok) return null
  const raw = r.stdout.split('\n')
  const lines = raw.map((s) => s.trim())
  if (lines[3] !== 'true') return null
  const abs = (p: string): string => (p && isAbsolute(p) ? p : resolve(dir, p || '.'))
  const gitDir = abs(lines[0])
  const commonDir = abs(lines[1])
  return {
    root: lines[2] || dir,
    gitDir,
    commonDir,
    // linked worktree 的 gitdir 在 `<主仓>/.git/worktrees/<name>`,与 common dir 不同。
    isLinkedWorktree: gitDir !== commonDir,
    prefix: raw[4] ?? ''
  }
}

const EMPTY: GitRepoState = {
  isRepo: false,
  root: '',
  projectDir: '',
  prefix: '',
  gitDir: '',
  commonDir: '',
  isLinkedWorktree: false,
  head: { oid: '', branch: '', detached: false, unborn: false },
  unpushed: [],
  unpulled: [],
  files: [],
  conflicts: [],
  stashes: [],
  sequencer: { kind: 'none' },
  sequencerActions: { canContinue: false, canSkip: false, canAbort: false, canQuit: false },
  hooks: { preCommit: false, prePush: false },
  generation: 0,
  partial: []
}

/**
 * 从 `git config --get-regexp` 的输出里挑出这条分支的 pushRemote。
 *
 * 优先级照 git 自己的:`branch.<当前分支>.pushRemote` 赢过 `remote.pushDefault`。
 *
 * ⚠️ 纯函数 + 单独一个名字,是为了能**脱离仓库**逐条断言:这里挑错的后果是按 `P p` 把改动
 * 推到另一个远端上(fork 工作流里那是别人的仓库),而屏幕上完全看不出来。
 * ⚠️ git config 的**键名一律小写存**(`branch.X.pushRemote` 存成 `branch.X.pushremote`),
 * 但**分支名那一段保持原样** —— 所以匹配时键名比小写、分支名比原样。
 */
export function pushRemoteOf(branch: string, configOut: string): string {
  let fallback = ''
  for (const line of configOut.split('\n')) {
    const sp = line.indexOf(' ')
    if (sp <= 0) continue
    const key = line.slice(0, sp).trim()
    const val = line.slice(sp + 1).trim()
    if (!val) continue
    if (key.toLowerCase() === 'remote.pushdefault') fallback = val
    else if (branch && key.toLowerCase() === `branch.${branch.toLowerCase()}.pushremote`) {
      // ⚠️ 直接 return:分支自己配的**永远赢**,不管它在输出里排第几。
      return val
    }
  }
  return fallback
}

/** 取一帧。**永不抛** —— 取不全的部分落进 `partial`,而不是让整帧失败。 */
export async function repoState(projectDir: string | null): Promise<GitRepoState> {
  if (!projectDir) return { ...EMPTY }
  const layout = await repoLayout(projectDir)
  if (!layout) return { ...EMPTY, projectDir }
  // ⚠️ 之后所有命令的 cwd 都用**仓库根**,不是项目目录:porcelain 与 diff 输出的路径都是
  // 仓库根相对的,在子目录里跑 `git apply` 会全线失败,而报错长得像「文件不存在」。
  const cwd = layout.root
  const partial: string[] = []

  const [statusR, stashR, sideR, preCommit, prePush, pushR, seq] = await Promise.all([
    git(['status', '--porcelain=v2', '--branch', '-z'], cwd),
    git(['stash', 'list', '--format=%gd\x1f%at\x1f%H\x1f%gs\x1e'], cwd),
    // 一条命令出两侧:`%m` 标 '<'(未拉)/'>'(未推)。没有上游时它失败 —— 那不是错误。
    git(['log', '--left-right', `--format=%m${LOG_FMT}`, '--max-count=200', '@{upstream}...HEAD'], cwd, true),
    hasHook(cwd, 'pre-commit'),
    hasHook(cwd, 'pre-push'),
    // pushRemote 要看两个键(见 GitRepoState.pushRemote)。
    // ⚠️ **一条 `--get-regexp` 全量读**,不是"按分支名去问":分支名要等 porcelain 解析完才
    //    知道,而这些命令是并行发的。两条命令(先问分支再问全局)也不行 —— 这一整段每次文件
    //    变动都跑,多一个 spawn 就是每次都多一个。
    // ⚠️ 失败(两个键都没配)**不是错误**:那是最常见的情形,所以第三个参数给 true(容错)。
    git(['config', '--get-regexp', '^branch\\..*\\.pushremote$|^remote\\.pushdefault$'], cwd, true),
    // 中间态(rebase / merge / bisect …)。**并进这一批**而不是等它们跑完再读:本机它就是几次
    // readFileSync(等于零成本),而远程项目上它是一趟隧道往返 —— 串在后面的话,每次 fs-watch
    // tick 都要多等一个 RTT。(§8.2 / H7)
    sequencerAt(layout.gitDir)
  ])

  if (!statusR.ok) partial.push('status')
  if (!stashR.ok) partial.push('stashes')
  const p = parsePorcelainV2(statusR.stdout)
  const sides = sideR.ok ? parseSideLog(sideR.stdout) : { left: [], right: [] }

  // pushRemote 那一侧的未推/未拉(见 GitRepoState.push)。
  // ⚠️ **串在上面那批之后、而且是有条件的**:它要的 `<pushRemote>/<分支>` 得等 config 和
  //    porcelain 两个结果都回来才拼得出来,所以进不了上面那个 Promise.all。代价是多一次
  //    子进程 + 一个来回的延迟 —— 所以只在**真的两条 ref 不一样**时才发:没配 pushRemote、
  //    或者配了但推的就是上游那条(绝大多数仓库),这里一个 spawn 都不多。
  const pushRemote = pushRemoteOf(p.branch, pushR.ok ? pushR.stdout : '')
  const pushRef = pushRemote && p.branch ? `${pushRemote}/${p.branch}` : ''
  // ⚠️ 和 upstream 同一条时**不给**:给了就是把同一份提交在状态页上画两遍。
  const pushSideR =
    pushRef && pushRef !== p.upstreamRef
      ? await git(['log', '--left-right', `--format=%m${LOG_FMT}`, '--max-count=200', `${pushRef}...HEAD`], cwd, true)
      : null
  // ⚠️ 命令失败最常见的原因是**那条 remote-tracking ref 本地根本没有**(配了 pushRemote 却
  //    从没 fetch 过)。这时候不能当成"没什么没推的" —— 那是句假话。记进 partial,不给字段。
  if (pushSideR && !pushSideR.ok) partial.push('push')
  const pushSides = pushSideR?.ok ? parseSideLog(pushSideR.stdout) : null

  return {
    isRepo: true,
    root: layout.root,
    projectDir,
    prefix: layout.prefix,
    gitDir: layout.gitDir,
    commonDir: layout.commonDir,
    isLinkedWorktree: layout.isLinkedWorktree,
    head: { oid: p.oid, branch: p.branch, detached: p.detached, unborn: p.unborn },
    // 没有上游时**整个 upstream 字段不给**(而不是给一个 ahead/behind 都是 0 的对象):
    // 「已同步」和「没有上游」是完全不同的两件事,合成一个形状就分不开了。
    ...(p.upstreamRef && p.hasAb
      ? { upstream: { ref: p.upstreamRef, ahead: p.ahead, behind: p.behind } }
      : {}),
    ...(pushRemote ? { pushRemote } : {}),
    unpushed: sides.right,
    unpulled: sides.left,
    ...(pushSides ? { push: { ref: pushRef, unpushed: pushSides.right, unpulled: pushSides.left } } : {}),
    files: p.files,
    conflicts: p.conflicts,
    stashes: stashR.ok ? parseStash(stashR.stdout) : [],
    sequencer: seq,
    sequencerActions: sequencerActions(seq),
    hooks: { preCommit, prePush },
    generation,
    partial
  }
}

/** 未跟踪目录展开(porcelain 把整个目录折成一条 `dir/`)。有上限,超了要说出来。 */
export async function untrackedList(
  prefix: string,
  limit: number,
  dir: string
): Promise<UntrackedListResult> {
  const n = Math.max(1, Math.min(limit || 200, 2000))
  const r = await git(['ls-files', '-o', '--exclude-standard', '-z', '--', prefix], dir)
  if (!r.ok) return { paths: [], truncated: false }
  const all = r.stdout.split('\0').filter(Boolean)
  return { paths: all.slice(0, n), truncated: all.length > n }
}

/** 目录里有没有这个文件 —— 给单测断言中间态判据用(不导出会让它们只能靠 repoState 间接看)。 */
export function __gitDirEntries(gitDir: string): string[] {
  try {
    return readdirSync(gitDir)
  } catch {
    return []
  }
}
