// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// "提交与改历史"——commit / commit-fixup / amend / discard / ignore-add / untrack /
// reset(worktree / file / 三档)这一串写操作。⚠️ 跨域一处:`commitFixup` 折叠(`instant`)
// 那一步是走一次自动 rebase,依赖 sequence.ts 导出的 `runSequenced`(fixup 本质就是
// "生成一条 fixup! 提交,再拿它去跑 --autosquash 的 rebase")。

import { join } from 'node:path'
import { classifyLocal } from '../git-classify'
import { gitReadFile, gitUnlink, gitWriteFile } from '../git-fs'
import { hookedTimeout, run } from '../git-run'
import { repoLayout } from '../git-state'
import type { GitOpResult, GitResetFileResult, GitRewriteResult, GitSequenceStart } from '../../shared/git'
import { safeHash, safeRef, safeRelPath } from './args'
import { runSequenced } from './sequence'
import { afterWrite, BAD_INPUT, ERR_CAP, git, gitWrite, NOT_REPO, on, opResult, withRepoDir } from './shared'
import { CH } from '../../shared/api/channels'

/**
 * 只把**工作区**换成某条提交的样子(magit 的 `X w`)——`HEAD` 和索引一个字节不动。
 *
 * ⚠️ git **没有**这个命令。magit 的做法(我们照抄):拿一个**临时索引**读进那条提交的树,
 * 再用它 `checkout-index --all --force` 铺到工作区上。用 `GIT_INDEX_FILE` 指向临时文件,
 * 所以真正的索引全程没被碰过 —— 这正是"索引不动"这句承诺的实现方式。
 *
 * ⚠️ 它**会覆盖工作区里没提交的改动**,所以和 `reset --hard` 同一档:必须显式确认。
 *
 * ⚠️ `checkout-index` **只铺那条提交里有的文件**:那条提交里没有、而工作区里有的(比如后来
 * 新增的文件)会**留在原地**。这和 `reset --hard` 不一样,而且是 git 层面的事实 —— 界面上
 * 必须说出来,否则人以为"工作区回到那时候了"。
 */
async function resetWorktree(ref: unknown, confirmDestructive: boolean, pid: unknown): Promise<GitOpResult> {
  const t = safeRef(ref)
  if (!t) return BAD_INPUT
  if (!confirmDestructive)
    return { ok: false, error: '只倒工作区会覆盖没提交的改动,必须显式确认。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const at = await git(['rev-parse', '--verify', '-q', `${t}^{commit}`], dir, true)
    if (!at.ok) return { ok: false, error: `解析不出 ${t} 是哪条提交。`, kind: 'not-found' }
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    // ⚠️ 临时索引放在 **.git 里**而不是系统临时目录:跨文件系统时 git 对索引文件的锁和 rename
    //    会出问题,而且 .git 本来就是这类中间产物该待的地方。
    const tmp = join(layout.gitDir, `selena-tmp-index-${process.pid}`)
    try {
      const readTree = await run(['read-tree', at.stdout.trim()], {
        cwd: dir,
        class: 'write',
        env: 'no-edit',
        timeoutMs: await hookedTimeout('write', dir, []),
        extraEnv: { GIT_INDEX_FILE: tmp }
      })
      if (!readTree.ok) return opResult(readTree)
      // ⚠️ 范围是**整个仓库**的工作区:`dir` 是仓库根(withRepoDir,2026-11-07 起)。之前 cwd 是
      //    项目目录,子目录项目里 `checkout-index --all` 只铺那棵子树(实测);现在连兄弟目录里
      //    没提交的改动也一起覆盖 —— 所以确认那句(gitWarn.checkoutOverwrite)写明「整个仓库」。
      const co = await run(['checkout-index', '--all', '--force'], {
        cwd: dir,
        class: 'write',
        env: 'no-edit',
        timeoutMs: await hookedTimeout('write', dir, []),
        extraEnv: { GIT_INDEX_FILE: tmp }
      })
      return opResult(co)
    } finally {
      // 留下一个临时索引不会坏事,但下一次跑会覆盖它 —— 还是清掉,别在 .git 里积垃圾。
      // (远程项目上这个文件是 git 在 VM 里造的,所以删也得在那边删。)
      await gitUnlink(tmp)
    }
  })
}

async function commitAll(
  message: unknown,
  stagedOnly: boolean,
  pid: unknown,
  noVerify = false,
  allowEmpty = false,
  author?: unknown,
  resetAuthor = false
): Promise<GitOpResult> {
  const msg = typeof message === 'string' ? message.trim().slice(0, 5000) : ''
  if (!msg) return { ok: false, error: '提交说明不能为空' }
  // ⚠️ 作者只挡两样:空白/控制字符(argv 里会被拆开)和开头的 `-`(会被当成选项)。**不校验
  //    格式** —— git 自己要求 `Name <email>` 并且会明确报出来,而我们多一道格式判断只会在
  //    它认而我们不认的写法上误伤(比如没有 email 的那种)。
  const who = author === undefined || author === null ? '' : typeof author === 'string' ? author.trim() : ''
  if (author !== undefined && author !== null && author !== '') {
    if (!who || who.length > 200 || who.startsWith('-') || /[\x00-\x1f]/.test(who))
      return { ok: false, error: '作者写法不合法(不能以 - 开头、不能有控制字符)。' }
  }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    if (!stagedOnly) {
      // `add` 自己一个钩子都不跑 —— 不给它放宽上限(见 gitWrite)。
      const add = await gitWrite(['add', '-A'], dir)
      if (!add.ok) return opResult(add)
    }
    // ⚠️ 这一条的墙钟里**包着 pre-commit 与 commit-msg**。2026-08-12 之前它和 status 共用 10s,
    // 于是本仓这种钩子要跑近百秒的仓库,提交必然被掐 —— 而被掐在写索引中途会留下 index.lock,
    // 之后每一条写操作永久失败。这正是 pre-push 那条教训在提交上的重演。
    // ⚠️ `--no-verify` 时**不给钩子上限**:它本来就不跑钩子,给了等于让一次卡住的提交把面板
    //    转五分钟(见 gitWrite 的注释)。
    const c = await gitWrite(
      [
        'commit',
        ...(noVerify ? ['--no-verify'] : []),
        ...(allowEmpty ? ['--allow-empty'] : []),
        ...(who ? [`--author=${who}`] : []),
        // ⚠️ `--reset-author` 只在**改写**上一条时才有意义(它把作者改成你、并把作者日期重置)。
        //    普通提交上给它 git 直接报错 —— 但那句报错说的是 amend 那一层的话,和界面上按下去
        //    的东西对不上。这里不拦:它和 `-A` 一样属于"你说了算",而 git 那句已经点名了 amend。
        ...(resetAuthor ? ['--reset-author'] : []),
        '-m',
        msg
      ],
      dir,
      noVerify ? [] : ['pre-commit', 'commit-msg']
    )
    // "nothing to commit" lands on STDOUT (exit 1), not stderr — fold both in.
    if (!c.ok) return { ok: false, error: (c.stderr.trim() || c.stdout.trim() || '操作失败').slice(0, ERR_CAP) }
    return { ok: true, error: '' }
  })
}

/**
 * 造一条 `fixup!` / `squash!` 提交,挂到某一条提交上;`instant` 的话造完**立刻**折进去。
 *
 * 这是 magit 最被称道的工作流之一:review 意见回来了,改完不必回头去 rebase,直接挂一条
 * fixup 到那条提交上,攒够了再一把 autosquash。
 *
 * ⚠️ `--autosquash` **必须带 `-i`**。这句从前写反了("git 2.49 实测不需要"),而本机是
 * **git 2.39.5**(Apple Git-154)—— 2.40 之前的 git 在**非交互** rebase 里根本不认
 * `--autosquash`,它会 exit 0、打出 "Successfully rebased",而那条 `fixup!` **原样留在
 * 历史里**。也就是说这条路在老 git 上是**静默无效**的:人按了 `c F`,面板说好了,历史没变。
 * (2026-08-13 实测对照:不带 `-i` → `fixup! base after base init`;带 `-i` →
 *  `after base init`。git-ipc.test.ts 里那两条一直红着,就是这个。)
 *
 * ⚠️ 带 `-i` 但**不给我们那个 sequence editor**:那个脚本会往 todo 最前面插一行 `break`
 * (给 `r i` 用的),这里要的恰恰是"照 autosquash 排好、别停"。不给的话走 `no-edit` 档里的
 * `GIT_SEQUENCE_EDITOR=true`,等于"编辑器什么都不改就退出" —— 正是 magit 的做法。
 *
 * ⚠️ 折进去那一步带 `--autostash`:工作区脏的时候 rebase 会直接拒绝,而这条路的**典型用法**
 * 就是"刚改完东西"。不带的话它会在最常见的那个场景下失败。
 */
async function commitFixup(
  hash: unknown,
  mode: 'fixup' | 'squash' | 'amend' | 'reword',
  instant: boolean,
  noVerify: boolean,
  pid: unknown,
  message?: unknown
): Promise<GitSequenceStart> {
  const h = safeHash(hash)
  if (!h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    // ⚠️ `reword` 那一档**不要求索引里有东西**(magit 的 `W`:只改说明、不动内容)。别的三档要 ——
    //    它们挂的是"这一处改动属于那条提交",没有改动就没有可挂的。
    if (mode !== 'reword') {
      const staged = await git(['diff', '--cached', '--quiet'], dir, true)
      // 失败即答案:`--quiet` 有差异时退出码非 0 ⇒ 索引里有东西。
      if (staged.ok) return { ok: false, error: '暂存区是空的 —— 先按 s 暂存要挂上去的改动。', kind: 'nothing-to-do' }
    }

    // `--fixup=amend:` / `--fixup=reword:` 是 git **2.32** 才有的写法(旧的 `--fixup <c>` 一直有)。
    // ⚠️ 它们和 `-m` **不能同用**(git 2.39 实测:`fatal: options '-m' and '--fixup:amend'
    //    cannot be used together`)—— 所以要自己写说明时,是**先生成、再 amend 换说明**。
    const flag =
      mode === 'amend' ? [`--fixup=amend:${h}`] : mode === 'reword' ? [`--fixup=reword:${h}`] : [`--${mode}`, h]
    const c = await gitWrite(
      ['commit', ...flag, ...(noVerify ? ['--no-verify'] : [])],
      dir,
      noVerify ? [] : ['pre-commit', 'commit-msg']
    )
    if (!c.ok) {
      const { kind } = classifyLocal(c.stderr, c.timedOut ?? false)
      return { ok: false, error: (c.stderr.trim() || c.stdout.trim() || '操作失败').slice(0, ERR_CAP), kind }
    }
    // 自己写说明:刚生成的那条是 `amend! <原标题>`(或 `squash! …`),把它 amend 成
    // 「第一行照旧 + 空行 + 你写的正文」—— autosquash 折进去时用的正是那段正文。
    // ⚠️ 走 `-F -`(stdin)不是 `-m`:多段说明拿 `-m` 拼要靠调用方自己插空行,插错的表现是
    //    autosquash **认不出它**(那条 `amend!` 就永远留在历史里了)。
    const msg = typeof message === 'string' ? message.trim().slice(0, 5000) : ''
    if (msg) {
      const head = await git(['log', '-1', '--format=%s'], dir, true)
      const first = head.ok ? head.stdout.trim() : ''
      if (first) {
        // ⚠️ `--allow-empty` 是**必需**的:`reword` 型的 `amend!` 本身就是一条空提交(它只换
        //    说明、不带内容),amend 它时 git 会拒绝「would make it empty」—— 而那句报错说的是
        //    amend 那一层的话,和人按下去的 `W` 完全对不上。别的三档带内容,给了也无害。
        const amend = await gitWrite(
          ['commit', '--amend', '--allow-empty', '-F', '-'],
          dir,
          ['commit-msg'],
          undefined,
          `${first}\n\n${msg}`
        )
        if (!amend.ok)
          return { ok: false, error: (amend.stderr.trim() || '改说明失败').slice(0, ERR_CAP) }
      }
    }
    if (!instant) return { ok: true, error: '' }
    // 折进去:从**目标的父**开始 rebase,这样目标自己也在被重放的范围里。
    // `-i` 见上面那条 ⚠️ —— 不给 sequenceEditor,走 no-edit 档的 `true`。
    return runSequenced(['rebase', '-i', '--autosquash', '--autostash', `${h}^`], dir, layout.gitDir, false)
  })
}

/** Throw away a file's UNSTAGED changes: restore the worktree from the INDEX
 *  (`checkout -- path`, so staged work survives — VSCode semantics), or delete an
 *  untracked file. Only the unstaged section offers ↺, so index-based is correct. */
async function discardChanges(relPath: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeRelPath(relPath)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // Tracked in the index? → restore from index; untracked → delete (worktree only).
    // 失败即答案:不在索引里 ⇒ 未跟踪,该走 clean 而不是 checkout。
    const tracked = await git(['ls-files', '--error-unmatch', '--', p], dir, true)
    // 单个文件的 checkout 不跑 post-checkout(那个只在切分支时跑),所以不给钩子。
    const r = tracked.ok
      ? await gitWrite(['checkout', '-q', '--', p], dir)
      : await gitWrite(['clean', '-qf', '--', p], dir)
    return opResult(r)
  })
}

// ── 改历史:reset / amend ─────────────────────────────────────────────────────
//
// 这两条是全套里**唯二会让已有提交从 ref 上消失**的操作(行级丢弃丢的是还没提交的东西,
// 量级不同)。共同的形状:
//   ① 动手前 `rev-parse HEAD` 回读,把**原来那条**的 sha 放进 `previous` 带回界面;
//   ② 界面**必须原样打出来** —— 那是唯一的退路(reflog 的 `HEAD@{1}` 会随下一次操作滑动,
//      不能当凭据,这和 stashDrop 那条「凭据必须是内容」是同一条);
//   ③ 真会丢工作区内容的那一档(`--hard`)要**显式** `confirmDestructive: true`,和
//      apply-selection 的丢弃一样只认字面 true。

/** reset 的三档。**白名单** —— 这个字串会直接进 argv。 */
type ResetMode = 'soft' | 'mixed' | 'hard' | 'keep'

/**
 * `git reset --soft|--mixed|--hard <ref>`。
 *
 * 三档的差别界面上说得清清楚楚,这里只说主进程管的那部分:**只有 `--hard` 会动工作区**,
 * 所以只有它要 `confirmDestructive`。soft / mixed 丢的都只是"HEAD 指向"和索引,工作区
 * 一个字节不动 —— 对它们也要一道确认,只会让人学会闭眼按确认。
 */
async function resetTo(
  mode: unknown,
  ref: unknown,
  confirmDestructive: boolean,
  pid: unknown
): Promise<GitRewriteResult> {
  const m: ResetMode | 'index' | null =
    mode === 'soft' || mode === 'mixed' || mode === 'hard' || mode === 'keep' || mode === 'index' ? mode : null
  const target = safeRef(ref)
  if (!m || !target) return BAD_INPUT
  if (m === 'hard' && !confirmDestructive) {
    // 走到这儿说明有人绕过界面直接调了这条通道 —— 那正是这道闸要挡的(界面那道两步确认
    // 是好看,这道才是防线)。
    return { ok: false, error: '`reset --hard` 会丢掉工作区里没提交的东西,必须显式确认。' }
  }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    // 目标必须真的解析成一条提交。⚠️ 这一步也顺手挡住了 `HEAD~1` 在 unborn 仓库里的情形
    // (那时它解析不出来),不用另写一条判断。
    const at = await git(['rev-parse', '--verify', '-q', `${target}^{commit}`], dir, true)
    if (!at.ok) return { ok: false, error: `解析不出 ${target} 是哪条提交。`, kind: 'not-found' }
    // ⚠️ `index` 是**另一类东西**:`git reset <ref> -- .` 只把索引换成那条提交的样子,HEAD 和
    //    工作区一个字节不动 —— 所以它**不带 `--<mode>`**,而且**不回带 `previous`**:历史一条
    //    没变,给一个"退回 HEAD"的 sha 只会让人以为刚才改写了什么。
    //    (`-- .` 里的 `.` 是相对 cwd 的 pathspec,而 cwd 就是仓库根 —— 见 withRepoDir 的路径约定。)
    if (m === 'index') return opResult(await gitWrite(['reset', '-q', at.stdout.trim(), '--', '.'], dir))
    // ⚠️ **先回读 HEAD 再动手**。反过来的话拿到的是 reset 之后的位置,而那正是退路要绕开的。
    const before = await git(['rev-parse', '--verify', '-q', 'HEAD'], dir, true)
    const previous = before.ok ? before.stdout.trim() : ''
    const r = await gitWrite(['reset', `--${m}`, at.stdout.trim()], dir)
    const out = opResult(r)
    return out.ok && previous ? { ...out, previous } : out
  })
}

/**
 * `git commit --amend` —— 把暂存的东西并进**上一条**提交。
 *
 * `noEdit=true`(magit 的 `c e` 扩展)沿用原说明;否则必须给 `message`(`c a` 修补 / `c w`
 * 改说明)。两种都**重写上一条**:原来那条从此只在 reflog 里,所以 `previous` 必回带。
 *
 * ⚠️ 主进程**不拦"这条已经推上去了"**。那件事渲染层判得更准(它手上有 `unpushed` 这一帧),
 * 而且拦掉是错的:改一条已推送的提交再 `--force-with-lease` 是个正当工作流。界面那边给的是
 * 一句说清后果的两步确认,不是禁止。
 */
async function commitAmend(message: unknown, noEdit: boolean, pid: unknown): Promise<GitRewriteResult> {
  const msg = typeof message === 'string' ? message.trim().slice(0, 5000) : ''
  if (!noEdit && !msg) return { ok: false, error: '提交说明不能为空(要沿用原说明就用「扩展」)。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const before = await git(['rev-parse', '--verify', '-q', 'HEAD'], dir, true)
    if (!before.ok) return { ok: false, error: '还没有任何提交,没有上一条可以修补。', kind: 'unborn' }
    const previous = before.stdout.trim()
    // 与 commitAll 同一档墙钟:这一条照样跑 pre-commit / commit-msg。
    // ⚠️ `--no-edit` 与 `-m` **互斥**,给两个 git 会用 `-m`、静默忽略 `--no-edit` —— 于是
    //    「扩展」会变成「用空说明重写」。所以这里是 if/else,不是"两个都拼上去"。
    const args = noEdit ? ['commit', '--amend', '--no-edit'] : ['commit', '--amend', '-m', msg]
    const c = await gitWrite(args, dir, ['pre-commit', 'commit-msg'])
    if (!c.ok) {
      const { kind } = classifyLocal(c.stderr, c.timedOut ?? false)
      return { ok: false, error: (c.stderr.trim() || c.stdout.trim() || '操作失败').slice(0, ERR_CAP), kind }
    }
    return { ok: true, error: '', previous }
  })
}

/**
 * 往 `.gitignore` 里加一条规则(magit 的 `i`)。
 *
 * ⚠️ **追加,不重写**:`.gitignore` 是用户的文件,里面有注释、分组、顺序。整份重写等于替他
 * 重新组织一遍,而那不是他按这个键的意思。
 * ⚠️ **已经有同样一条就不重复加** —— 连按两下 `i` 不该在文件里留两行一样的东西。
 * ⚠️ 规则原样进文件,所以它必须先过 `safeRelPath`:一条 `../../` 的规则写进去不会报错,
 *    只是从此这份 .gitignore 里躺着一句谁也看不懂的话。
 */
async function ignoreAdd(rule: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeRelPath(rule)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const file = join(layout.root, '.gitignore')
    const cur = (await gitReadFile(file)) ?? '' // 还没有这个文件 —— 建一个就是了
    if (cur.split('\n').some((l) => l.trim() === p)) {
      return { ok: false, error: `.gitignore 里已经有这条了:${p}`, kind: 'nothing-to-do' }
    }
    // 末尾没换行时先补一个,否则新规则会粘在上一行后面 —— 那一行从此两条都不生效。
    const next = cur && !cur.endsWith('\n') ? `${cur}\n${p}\n` : `${cur}${p}\n`
    if (!(await gitWriteFile(file, next))) return { ok: false, error: '写不进 .gitignore。' }
    return { ok: true, error: '' }
  })
}

/**
 * 让 git 不再跟踪一个文件,但**盘上留着**(magit 的 `K` / `git rm --cached`)。
 *
 * ⚠️ `--cached` 一个字都不能少。少了就是 `git rm` —— 那会**把文件从磁盘上删掉**,而这个键的
 * 全部意思恰恰是"文件我还要,只是别再让 git 管它"。这两条命令差三个字符、结果一个天一个地,
 * 所以这里写死,不接受任何来自渲染层的开关。
 * ⚠️ 未跟踪的文件按这个键要**拒绝**并说清:对它跑 `rm --cached` 会报「pathspec did not match」,
 * 那句话对着一个明明就在眼前的文件说,读起来像 git 出了毛病。
 */
async function untrackFile(relPath: unknown, pid: unknown): Promise<GitOpResult> {
  const p = safeRelPath(relPath)
  if (!p) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const known = await git(['ls-files', '--error-unmatch', '--', p], dir, true)
    if (!known.ok) {
      return { ok: false, error: `「${p}」本来就没被 git 跟踪 —— 不用取消跟踪。`, kind: 'nothing-to-do' }
    }
    // `-r` 是为了目录;`--` 之后是路径,挡住以 `-` 开头的文件名被当成选项。
    return opResult(await gitWrite(['rm', '--cached', '-r', '--', p], dir))
  })
}

/**
 * 把**一个文件**倒回某条提交的样子(magit 的 `X f` / `magit-reset-file`)。
 *
 * ⚠️ 它会**同时**覆盖索引和工作区里的那个文件 —— 也就是说它真的会丢东西,和 `reset --hard`
 * 是同一档,只是范围小。所以三道全套照走:显式 `confirmDestructive`、动手前先 `stash create`
 * 留一个后悔用的提交对象、**造不出来就不许往下走**。
 *
 * ⚠️ 后悔 sha 是**整棵工作树**的快照,不只是这一个文件 —— 说的时候必须说准。人以为
 * `git stash apply <sha>` 只会拿回那一个文件的话,他会在一棵已经改了别的东西的树上执行它。
 * ⚠️ 而那个文件**本来就干净**的时候,`stash create` 什么都不输出(没东西可存)。照 discard
 * 那条"造不出备份就不许往下走"的话,这条最常见的用法(倒回一个没动过的文件)会直接失败,
 * 而且报的是一句"没能留下备份" —— 完全看不出真相是"根本不需要备份"。所以先看**这个路径**
 * 脏不脏,分两条路走,退路的话也跟着分两句说(见 GitResetFileResult 的注释)。
 */
async function resetFile(
  relPath: unknown,
  ref: unknown,
  confirmDestructive: boolean,
  pid: unknown
): Promise<GitResetFileResult> {
  const p = safeRelPath(relPath)
  const target = safeRef(ref)
  if (!p || !target) return BAD_INPUT
  if (!confirmDestructive) {
    return { ok: false, error: '把一个文件倒回旧版本会覆盖它现在的内容,必须显式确认。' }
  }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const resolved = await git(['rev-parse', '--verify', `${target}^{commit}`], dir, true)
    if (!resolved.ok) return { ok: false, error: `解析不出这条提交:${target}` }
    // ⚠️ 下面三步(cat-file 的 `<rev>:<p>`、status 的 `-- p`、checkout 的 `-- p`)必须看**同一个**
    //    文件。`<rev>:<p>` 永远按仓库根解析,后两条 pathspec 按 cwd —— 这两个基准只在 cwd 是
    //    仓库根时重合(见 withRepoDir)。cwd 曾经是项目目录:子目录项目里查的是仓库根那份、
    //    判脏和改写的却是项目里那份同名文件,备份留错了对象,被覆盖的那份没有退路。
    const inThere = await git(['cat-file', '-e', `${target}:${p}`], dir, true)
    if (!inThere.ok) {
      // 说清是"那条提交里没有这个文件",而不是让 checkout 回一句 pathspec 的话 —— 后者读起来
      // 像路径打错了,而真相是这个文件在那时还不存在(或者叫别的名字)。
      return { ok: false, error: `${target.slice(0, 12)} 那时还没有「${p}」这个文件 —— 换一条提交,或者用 k 丢弃现在的改动。` }
    }
    const dirty = (await git(['status', '--porcelain', '--', p], dir)).stdout.trim().length > 0
    let undo: GitResetFileResult['undo']
    if (dirty) {
      const s = await gitWrite(['stash', 'create', '把文件倒回旧版本之前的自动备份'], dir)
      const sha = s.stdout.trim()
      if (!s.ok || !sha) {
        return { ok: false, error: `没能先留下备份(${s.stderr.trim().slice(0, 200) || '原因不明'})—— 所以这次什么都没做。` }
      }
      undo = { kind: 'stash', sha }
    } else {
      const h = await git(['rev-parse', 'HEAD'], dir, true)
      if (!h.ok) return { ok: false, error: '读不到 HEAD —— 所以这次什么都没做。' }
      undo = { kind: 'head', sha: h.stdout.trim() }
    }
    const r = await gitWrite(['checkout', resolved.stdout.trim(), '--', p], dir)
    if (!r.ok) return { ok: false, error: (r.stderr.trim() || '倒回失败').slice(0, ERR_CAP) }
    return { ok: true, error: '', undo }
  })
}

export function registerCommitHandlers(): void {
  on(CH.git.commit, (_event, message: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    // ⚠️ 老签名第二个参数是 `stagedOnly: boolean`,新的是 `{stagedOnly?, noVerify?}`。两种都收 ——
    //    经典面板那颗按钮传的是布尔,而中间隔着一层 preload,一次改全的代价是"有一处没改到
    //    就静默把 stagedOnly 当成了 false",那会把整个工作区一起提交进去。
    if (typeof opts === 'boolean' || opts === undefined || opts === null) {
      return afterWrite(commitAll(message, opts === true, pid))
    }
    const o = opts as Record<string, unknown>
    return afterWrite(
      commitAll(
        message,
        o['stagedOnly'] === true,
        pid,
        o['noVerify'] === true,
        o['allowEmpty'] === true,
        o['author'],
        o['resetAuthor'] === true
      )
    )
  })
  on(CH.git.commitFixup, (_e, hash: unknown, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // UNTRUSTED:四档只认字面量,别的一律当最普通的 `fixup`。
    const raw = o['mode']
    const mode =
      raw === 'squash' ? ('squash' as const) : raw === 'amend' ? ('amend' as const) : raw === 'reword' ? ('reword' as const) : ('fixup' as const)
    return afterWrite(commitFixup(hash, mode, o['instant'] === true, o['noVerify'] === true, pid, o['message']))
  })
  on(CH.git.discard, (_event, path: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(discardChanges(path, pid))
  )
  // ── 阶段 3:改历史 / 中间态 ────────────────────────────────────────────────
  on(CH.git.amend, (_event, opts: unknown, pid: unknown): Promise<GitRewriteResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    // `noEdit` 只认字面 true:它决定的是"用不用 -m",而落错一边的后果是**用空说明重写了
    // 上一条提交**(见 commitAmend 里那条互斥注释)。
    return afterWrite(commitAmend(o['message'], o['noEdit'] === true, pid))
  })
  on(CH.git.reset, (_event, opts: unknown, pid: unknown): Promise<GitRewriteResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(resetTo(o['mode'], o['ref'], o['confirmDestructive'] === true, pid))
  })
  on(CH.git.ignoreAdd, (_event, rule: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(ignoreAdd(rule, pid))
  )
  on(CH.git.untrack, (_event, relPath: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(untrackFile(relPath, pid))
  )
  on(CH.git.resetWorktree, (_e, ref: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(resetWorktree(ref, o['confirmDestructive'] === true, pid))
  })
  on(CH.git.resetFile, (_e, relPath: unknown, ref: unknown, opts: unknown, pid: unknown): Promise<GitResetFileResult> => {
    // UNTRUSTED:确认位只认字面 true(同 reset --hard / discard 那两条)。
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(resetFile(relPath, ref, o['confirmDestructive'] === true, pid))
  })
}
