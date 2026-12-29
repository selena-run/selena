// P3-5(见 设计文档)从 git-ipc.ts 拆出来的一域:
// 补丁(format-patch / am / apply)+ git init + notes。⚠️ amApply 依赖 sequence.ts 的
// `runSequenced` —— am 冲突时会落进和 rebase 一样的中间态(`.git/rebase-apply`)。

import { hookedTimeout, run } from '../git-run'
import { gitReaddir } from '../git-fs'
import { repoLayout } from '../git-state'
import { git, gitWrite, isRepo, withRepoDir, withProjectDir, forgetIsRepo, opResult, NOT_REPO, BAD_INPUT, afterWrite, on } from './shared'
import { safePatchName, safeHash, safeRef } from './args'
import { runSequenced } from './sequence'
import type { GitOpResult, GitSequenceStart, NoteReadResult, PatchFilesResult } from '../../shared/git'
import { CH } from '../../shared/api/channels'

// ── 补丁:生成与应用(magit 的 `W` / `w`)──────────────────────────────────────

/** 仓库根下的 `.patch` / `.diff` 文件 —— 给"应用哪个补丁"当候选。 */
async function patchFiles(pid: unknown): Promise<PatchFilesResult> {
  return withRepoDir<PatchFilesResult>(pid, { ok: false, files: [], error: '这个项目不是 git 仓库。' }, async (dir) => {
    // ⚠️ 只看**仓库根这一层**,不递归:补丁文件按惯例落在根上(我们自己导出的也落在那儿),
    //    而递归一个大仓库要走几万个目录。
    const all = await gitReaddir(dir)
    return { ok: true, files: all.filter((f) => /\.(patch|diff)$/i.test(f)).sort(), error: '' }
  })
}

/**
 * `git format-patch` —— 把一段提交导成 `.patch`(magit 的 `W c`)。
 *
 * `range` 是 `HEAD~3..HEAD` 这种,或者一个数字 N(= 最近 N 条,`-N`)。
 *
 * ⚠️ 输出**落在仓库根**,而且回带**文件名列表** —— 一句"导出成功"而不说导到哪儿等于没导。
 */
async function formatPatch(range: unknown, pid: unknown): Promise<GitOpResult & { files?: string[] }> {
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const raw = typeof range === 'string' ? range.trim() : ''
    if (!raw) return BAD_INPUT
    // 纯数字 = 最近 N 条(magit 也收这种写法)。
    const arg = /^\d+$/.test(raw) ? `-${raw}` : safeRef(raw)
    if (!arg) return BAD_INPUT
    const r = await gitWrite(['format-patch', arg], dir)
    if (!r.ok) return opResult(r)
    const files = r.stdout.split('\n').map((x) => x.trim()).filter(Boolean)
    // 一条都没生成 = 那个范围里没有提交。git 那时**退 0 且什么都不打**,不特判的话界面会说
    // "导出成功"而盘上一个文件都没有。
    if (files.length === 0) return { ok: false, error: `${raw} 这个范围里没有提交,一个补丁都没生成。`, kind: 'nothing-to-do' }
    return { ok: true, error: '', files }
  })
}

/**
 * `git am` —— 应用邮件补丁(magit 的 `w m` / `w w`)。**会产生提交**(说明来自补丁里的邮件头)。
 *
 * ⚠️ 和 `git apply` 是两件事:`apply` 只把改动铺到工作区,`am` 连作者、日期、说明一起还原。
 * 混起来的代价是历史里少了原作者 —— 而那不可见。
 *
 * ⚠️ 撞上冲突时它进**中间态**(`.git/rebase-apply`),我们的 sequencer 认得它(`kind: 'am'`),
 * 所以 `r` / `s` / `a` 那三条照旧能用。
 */
async function amApply(
  files: unknown,
  opts: { threeWay?: boolean; scissors?: boolean; keep?: boolean; keepNonPatch?: boolean; dates?: 'committer-is-author' | 'now'; strip?: unknown },
  pid: unknown
): Promise<GitSequenceStart> {
  const list = Array.isArray(files) ? files.map(safePatchName).filter((x): x is string => !!x) : []
  if (list.length === 0) return { ok: false, error: '没给补丁文件,或者文件名不合法(不能有 .. 、不能是绝对路径)。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const layout = await repoLayout(dir)
    if (!layout) return NOT_REPO
    const strip = opts.strip === undefined || opts.strip === null || opts.strip === '' ? null : Number(String(opts.strip).trim())
    if (opts.strip && (!Number.isInteger(strip) || strip! < 0 || strip! > 20))
      return { ok: false, error: '去掉几层路径:只能是 0 到 20 的整数。' }
    const args = [
      'am',
      ...(opts.threeWay ? ['--3way'] : []),
      ...(strip !== null ? [`-p${strip}`] : []),
      ...(opts.scissors ? ['--scissors'] : []),
      ...(opts.keep ? ['--keep'] : []),
      ...(opts.keepNonPatch ? ['--keep-non-patch'] : []),
      ...(opts.dates === 'committer-is-author' ? ['--committer-date-is-author-date'] : opts.dates === 'now' ? ['--ignore-date'] : []),
      ...list
    ]
    return runSequenced(args, dir, layout.gitDir, false)
  })
}

/**
 * `git apply` —— 只把补丁铺到工作区(magit 的 `w a`)。**不产生提交**。
 *
 * ⚠️ 默认**只动工作区**(不 `--index`):这条路的用处是"先看看这个补丁改了什么",而进了索引
 * 之后再想看就得先 unstage。要一起进索引是另一件事,不在这条键上。
 */
async function applyPatchFile(
  file: unknown,
  opts: { threeWay?: boolean; strip?: unknown; reverse?: boolean },
  pid: unknown
): Promise<GitOpResult> {
  const f = safePatchName(file)
  if (!f) return { ok: false, error: '文件名不合法(不能有 .. 、不能是绝对路径)。' }
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const strip = opts.strip === undefined || opts.strip === null || opts.strip === '' ? null : Number(String(opts.strip).trim())
    if (opts.strip && (!Number.isInteger(strip) || strip! < 0 || strip! > 20))
      return { ok: false, error: '去掉几层路径:只能是 0 到 20 的整数。' }
    const args = [
      'apply',
      ...(opts.threeWay ? ['--3way'] : []),
      ...(strip !== null ? [`-p${strip}`] : []),
      ...(opts.reverse ? ['--reverse'] : []),
      f
    ]
    return opResult(await gitWrite(args, dir))
  })
}

// ── git init / git notes(magit 的 `I` / `T`)────────────────────────────────

/**
 * 在**当前项目目录**里 `git init`(magit 的 `I`)。
 *
 * ⚠️ 只在这个项目**还不是仓库**时才做。已经是的话直接拒绝 —— `git init` 在一个已有仓库里
 * 是"重新初始化"(它会那么说),而那句话对着一个按了 `I` 的人毫无意义,还会让他以为出事了。
 *
 * ⚠️ 初始分支名**跟着用户的 `init.defaultBranch` 走**,我们不替他定。指定一个的话,
 * 这台机器上建出来的仓库会和他在终端里建的不一样,而那种不一致要很久才发现。
 */
async function initRepo(pid: unknown): Promise<GitOpResult> {
  // ⚠️ 用 withProjectDir 不是 withRepoDir:这条**只**要求"有目录",判"是不是仓库"的语义
  // 和 withRepoDir 正相反 —— 已经是仓库反倒要报错,不能套"非仓库就短路"。
  return withProjectDir(pid, { ok: false, error: '没有选中的项目。' }, async (dir) => {
    if (await isRepo(dir)) return { ok: false, error: '这个项目已经是 git 仓库了。', kind: 'nothing-to-do' }
    const r = await run(['init'], { cwd: dir, class: 'write', env: 'no-edit', timeoutMs: await hookedTimeout('write', dir, []) })
    if (!r.ok) return opResult(r)
    // ⚠️ 把那 5 秒的"是不是仓库"记忆**打掉** —— 不打的话刚 init 完的这几秒里,每条 handler 都
    //    还认为这儿不是仓库,而人看到的是"建好了但面板还是空的"。
    forgetIsRepo(dir)
    return { ok: true, error: '' }
  })
}

/** 一条提交的 note(`git notes show`)。没有 note 时**不是错误** —— 回空串。 */
async function noteRead(hash: unknown, pid: unknown): Promise<NoteReadResult> {
  const h = safeHash(hash)
  if (!h) return { ok: false, note: '', error: '不是一个合法的提交。' }
  return withRepoDir<NoteReadResult>(pid, { ok: false, note: '', error: '这个项目不是 git 仓库。' }, async (dir) => {
    // 失败即答案:这条提交没有 note(`notes show` 找不到时退出码非 0)。
    const r = await git(['notes', 'show', h], dir, true)
    return { ok: true, note: r.ok ? r.stdout.replace(/\n$/, '') : '', error: '' }
  })
}

/**
 * 给一条提交写 note(magit 的 `T`)。**空值 = 删掉它**。
 *
 * ⚠️ note **不会跟着推送走**(它在 `refs/notes/commits` 里,而默认的 refspec 不含它)——
 * 这句必须由界面说出来,否则人会以为写完别人就看得见。
 */
async function noteWrite(hash: unknown, message: unknown, pid: unknown): Promise<GitOpResult> {
  const h = safeHash(hash)
  if (!h) return BAD_INPUT
  return withRepoDir(pid, NOT_REPO, async (dir) => {
    const msg = typeof message === 'string' ? message.trim().slice(0, 5000) : ''
    if (!msg) {
      // ⚠️ `--ignore-missing`:本来就没有 note 时它**退 0**。不给的话 git 会说
      //    "Object HEAD has no note" 并退 1(2026-08-14 实测)—— 而"已经没有了"不是错误。
      //    比对 stderr 那句英文也能做,但那是**跟着 git 版本走**的字符串,不如让 git 自己表态。
      return opResult(await gitWrite(['notes', 'remove', '--ignore-missing', h], dir))
    }
    // `-f` 覆盖已有的那条。不给的话第二次写会撞上 "Cannot add notes. Found existing notes",
    // 而人按下去的意思就是"改成这个"。
    return opResult(await gitWrite(['notes', 'add', '-f', '-m', msg, h], dir))
  })
}

export function registerPatchNotesHandlers(): void {
  // ── 标签 / 远端(2026-08-13 照 magit 的 `t` / `M` 补的)──────────────────────
  on(CH.git.patchFiles, (_e, pid: unknown) => patchFiles(pid))
  on(CH.git.formatPatch, (_e, range: unknown, pid: unknown) => afterWrite(formatPatch(range, pid)))
  on(CH.git.am, (_e, files: unknown, opts: unknown, pid: unknown): Promise<GitSequenceStart> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      amApply(
        files,
        {
          threeWay: o['threeWay'] === true,
          scissors: o['scissors'] === true,
          keep: o['keep'] === true,
          keepNonPatch: o['keepNonPatch'] === true,
          // UNTRUSTED:两档日期只认字面量(同 rebase 那条)。
          dates: o['dates'] === 'committer-is-author' ? 'committer-is-author' : o['dates'] === 'now' ? 'now' : undefined,
          strip: o['strip']
        },
        pid
      )
    )
  })
  on(CH.git.applyPatch, (_e, file: unknown, opts: unknown, pid: unknown): Promise<GitOpResult> => {
    const o = (opts ?? {}) as Record<string, unknown>
    return afterWrite(
      applyPatchFile(file, { threeWay: o['threeWay'] === true, strip: o['strip'], reverse: o['reverse'] === true }, pid)
    )
  })
  on(CH.git.init, (_e, pid: unknown): Promise<GitOpResult> => afterWrite(initRepo(pid)))
  on(CH.git.noteRead, (_e, hash: unknown, pid: unknown) => noteRead(hash, pid))
  on(CH.git.noteWrite, (_e, hash: unknown, message: unknown, pid: unknown): Promise<GitOpResult> =>
    afterWrite(noteWrite(hash, message, pid))
  )
}
