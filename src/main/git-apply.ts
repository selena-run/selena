// hunk / 行级暂存的主进程一侧 —— 取 diff、算凭据、生成补丁、喂 `git apply`。MAIN PROCESS ONLY.
//
// 纯变换规则在 `main/git-patch.ts`(能脱离 git 直接断言);这一份负责的是**和真实仓库
// 打交道时的那些坑**:配置污染、编码、并发、以及"什么时候干脆拒绝做"。
//
// ## 取 diff 的那一长串 `-c`,每一条都挡一种**静默失效**
//
//  · `core.quotepath=false` —— 不关的话中文路径变成 `"\346\226\207"`,apply 报「文件不存在」,
//    而人会去查文件权限。
//  · `diff.noprefix=false` / `diff.mnemonicPrefix=false` —— 用户的 `~/.gitconfig` 能把 `a/ b/`
//    改成 `i/ w/` 或者干脆去掉,我们按 `-p1` 剥前缀必然错位,**同样表现为「文件不存在」,
//    而且只在他自己的机器上发作**。
//  · `diff.external=` —— 配了 difftastic / delta 之类的话,输出根本不是 unified diff。
//  · `diff.submodule=short` —— 子模块的 diff 有好几种格式,只有 short 是可预期的。
//  · `--no-textconv` —— textconv 过滤器会把二进制"渲染"成文本,那种 diff **贴不回去**。
//  · `-U<n>` **显式**给上下文行数(默认 3)—— 不给的话用户在 `diff.context` 里的设置会悄悄
//    改掉它,而补丁的上下文行数变了之后我们算的 `@@` 计数照样是对的、apply 也会成功,
//    只是**匹配的位置可能不同**。这个数现在可由界面调(magit 的 `+` / `-` / `0`),但"看"和
//    "贴"用的是**同一份 diff**,而 token 是 diff 正文的 sha1 —— 换了上下文之后旧坐标会被
//    凭据闸直接拒掉,不会拿新上下文的编号去贴旧选择。
//
// ## 明确不给 `git apply` 的四个参数
//
// 见 `main/git-patch.ts` 头部那一段(`--recount` / `--3way` / `--ignore-whitespace` /
// `--reject`,四条理由各不相同)。这里配一条守卫单测断言 argv 里不出现它们。

import { createHash } from 'node:crypto'
import { run } from './git-run'
import { classifyLocal } from './git-classify'
import { repoLayout } from './git-state'
import {
  emptyDiff,
  parseMultiFileDiff,
  parseUnifiedDiff,
  whyTuneBlocksApply,
  type GitApplyResult,
  type GitDiffFile,
  type GitDiffTune
} from '../shared/git-diff'
import { buildPatch, type PatchDirection, type PatchSelection } from './git-patch'
import type { GitFailKind } from '../shared/git'

/** 单个文件的 diff 上限。超了只给整文件操作,并且**说出它有多大**。 */
export const DIFF_BYTES_CAP = 1024 * 1024
/** 单个文件的 hunk 数上限 —— 一万个 hunk 的界面没法用,而且渲染层会卡死。 */
export const HUNK_CAP = 2000

/**
 * 取 diff 时钉死的那一串**顶层**配置。少一条都会开一个静默失效的口子。
 *
 * ⚠️ 外部 diff 程序**不能**用 `-c diff.external=` 关 —— 空字符串对 git 来说是"外部程序叫
 * 空名字",它会真的去 exec 它,然后报 `error: cannot run : No such file or directory`。
 * 正确的写法是给 `git diff` 加 **`--no-ext-diff`** 这个子命令选项(见 DIFF_FLAGS)。
 */
const DIFF_CONFIG = ['-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.submodule=short']

/**
 * `git diff` 自己那几个选项。
 *
 *  · `--no-ext-diff` 关掉 difftastic / delta 之类 —— 它们的输出根本不是 unified diff;
 *  · `--no-textconv` textconv 会把二进制"渲染"成文本,那种 diff **贴不回去**;
 *  · `-U<n>` 钉死上下文行数 —— **一定要显式给**,否则用户 `~/.gitconfig` 里的 `diff.context`
 *    会悄悄改掉它,而那会让同一份改动在他机器上分成不同数量的 hunk。
 *
 * ⚠️ 行数现在可调(magit 的 `+` / `-` / `0`),但**默认值仍然是 3**,而且调的是"看"和"贴"
 * 同一份:token 是 diff 正文的 sha1,上下文一变它就变 —— 也就是说拿旧上下文选中的坐标去
 * apply 会被 ② 那道凭据闸直接拒掉,而不是贴错地方。这正是 token 存在的意义。
 */
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv']

/** 上下文行数的默认值与上限。**主进程自己夹一次** —— 渲染层送什么都不信。 */
export const DEFAULT_CONTEXT = 3
const MAX_CONTEXT = 24

/**
 * 把外面送来的上下文行数夹成一个能进 argv 的整数。
 *
 * ⚠️ 非数字 / NaN / 负数一律回**默认值**,不是 0。`-U0` 是一个完全合法但语义截然不同的
 * 请求(零上下文),把"参数坏了"翻译成"零上下文"等于替他做了一个他没做过的决定。
 */
export function clampContext(n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_CONTEXT
  return Math.min(MAX_CONTEXT, Math.max(0, Math.floor(n)))
}

/**
 * `ignoreWhitespace` 的三档各自是哪个 git 开关。表在这里,免得三处各写一遍 if。
 *
 * ⚠️ 键写全 —— 少一档的话 TS 只会在**用到那一档**的地方报错,而这里是 `Record`,少写
 *    一个键当场就红。类型本身(`GitDiffTune`)住在 shared,因为 IPC 两侧都要认它。
 */
const WS_FLAG: Record<NonNullable<GitDiffTune['ignoreWhitespace']>, string> = {
  all: '--ignore-all-space',
  change: '--ignore-space-change',
  eol: '--ignore-space-at-eol'
}

/**
 * 把 tune 翻成 argv。
 *
 * ⚠️ **探测命令(numstat / raw)也要带上它** —— 否则会出现"numstat 说这文件二进制/有改动,
 * 而正文那条按忽略空白算出来是空的"这种两边不一致,而不一致的表现是界面上一片空白。
 */
function tuneFlags(t: GitDiffTune): string[] {
  const out: string[] = []
  if (t.ignoreWhitespace) out.push(WS_FLAG[t.ignoreWhitespace])
  if (t.algorithm) out.push(`--diff-algorithm=${t.algorithm}`)
  return out
}

const diffFlags = (context: number, tune: GitDiffTune = {}): string[] => [...DIFF_FLAGS, `-U${context}`, ...tuneFlags(tune)]

const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex')

export type DiffSide = 'staged' | 'unstaged' | 'untracked'

/**
 * 这份 diff 是**哪两棵树之间**的。
 *
 * 工作区那三侧和"一条已经提交的改动"共用整条取 diff 的管线(大小闸、二进制探测、
 * 子模块探测、`HUNK_CAP`、token),只有最里面那条 git 命令不同 —— 所以分岔点收在这一个类型上,
 * 而不是复制一份 `fileHunks`。复制的那一版迟早只有一边跟着改。
 */
export type DiffSource =
  | { kind: 'side'; side: DiffSide }
  /**
   * `origPath` 是改名前的路径。
   *
   * ⚠️ **不给它,改名就检测不出来**(2026-08-13 实测):`-M` 要同时看得见两侧才配得成对,
   * 而我们按 `-- <path>` 限定了 pathspec —— 只给新名字时 git 把整份文件当成**新增**打出来。
   * 一个改了一行的重命名会显示成"新增 400 行",而且 `ok` 为真、`blocked` 为空,**完全不报错**。
   * 这和 `unstage(path, renamedFrom)` 要两侧一起传是同一条。
   */
  | { kind: 'commit'; hash: string; origPath?: string }
  /**
   * **两条 ref 之间**(magit 的 `d r`)。`origPath` 同上,少了它改名会显示成"整份新增"。
   *
   * ⚠️ `symmetric` 是 `A...B`(三个点)—— 它比的是**从共同祖先到 B**,也就是"这条分支自己
   * 干了什么";两个点的 `A..B` 里还混着 A 上那些 B 没有的改动的**反向**。两者的差别在分支
   * 落后主干时非常大,而**两边都不报错**,所以它是一格明确的状态,不是一个可以省的默认。
   */
  | { kind: 'range'; from: string; to: string; symmetric: boolean; origPath?: string }

/**
 * 一条提交的 diff 命令前缀 —— **三种提交(根 / 普通 / 合并)共用这一条形式**。
 *
 * ⚠️ `--diff-merges=first-parent` 不能省,而且不能拿 `-m --first-parent` 顶替(2026-08-13
 * 在 git 2.49 上实测):
 *  · 什么都不加时,`diff-tree` 对**合并提交打印空**,退出码还是 0 —— 界面上就是"展开是空的",
 *    一个不报错的死胡同;
 *  · `-m --first-parent` **不限制到第一父**:它按每个父各出一段、只是把空的那些省掉了。
 *    实测那个合并里 `f.txt` 被打出了一段,而那一段其实是 vs **第二父**的 —— 于是文件列表
 *    (`commitDetail` 用 `diff <h>^1 <h>` 算的)和这里的 diff **各说各的**,而两边都不报错。
 * 加上它之后,合并提交的 numstat 与 `diff <h>^1 <h>` 逐字一致(实测)。
 *
 * `--root` 让根提交也走同一条(否则它同样打印空)。
 */
const COMMIT_DIFF_ARGS = ['diff-tree', '--no-commit-id', '-r', '--root', '-M', '--diff-merges=first-parent']

/** 这一次要限定哪几条路径。改名时**两侧都要给**,否则 `-M` 配不成对(见 DiffSource)。 */
function pathspec(src: DiffSource, path: string): string[] {
  const orig = src.kind === 'side' ? undefined : src.origPath
  return orig && orig !== path ? ['--', path, orig] : ['--', path]
}

/** 两条 ref 之间那一段的写法 —— 三点还是两点,只有这一处决定。 */
const rangeSpec = (src: { from: string; to: string; symmetric: boolean }): string[] =>
  // ⚠️ 拼成 `A...B` **一个** token,不是分开两个:分开传时 git 当成两个独立的 rev,
  //    比出来的是 `A..B` 的东西 —— 而它照样成功。
  [`${src.from}${src.symmetric ? '...' : '..'}${src.to}`]

/** 探测类命令(numstat / raw)的参数:工作区按侧走 `diff`,提交走 `diff-tree`,两条 ref 之间走 `diff A..B`。 */
function probeArgs(src: DiffSource, extra: string[], path: string): string[] {
  if (src.kind === 'commit') return [...COMMIT_DIFF_ARGS, ...extra, src.hash, ...pathspec(src, path)]
  if (src.kind === 'range') return ['diff', ...extra, '-M', ...rangeSpec(src), ...pathspec(src, path)]
  return ['diff', ...(src.side === 'staged' ? ['--cached'] : []), ...extra, ...pathspec(src, path)]
}

function readGit(args: string[], cwd: string, probe = false): ReturnType<typeof run> {
  return run(['--no-optional-locks', ...args], { cwd, class: 'read-heavy', expectFailure: probe })
}

/**
 * 一个文件在某一侧的原始 diff 文本。
 *
 * 未跟踪文件走 `diff --no-index -- /dev/null <path>`,整个文件变成一个全 `+` 的 hunk ——
 * **和已跟踪文件走同一条代码路径**,不特例。
 *
 * ⚠️ `--no-index` 有差异时**退出码就是 1**。`run()` 把 `code` 原样暴露出来正是为了这里:
 * 只看 `ok` 的话未跟踪文件唯一的 diff 来源根本没法用。
 */
async function rawDiff(
  root: string,
  path: string,
  src: DiffSource,
  context: number,
  tune: GitDiffTune = {}
): Promise<{ ok: boolean; text: string; err: string }> {
  const flags = diffFlags(context, tune)
  if (src.kind === 'commit') {
    const r = await run([...DIFF_CONFIG, '--no-optional-locks', ...COMMIT_DIFF_ARGS, ...flags, '-p', src.hash, ...pathspec(src, path)], {
      cwd: root,
      class: 'read-heavy'
    })
    if (!r.ok) return { ok: false, text: '', err: r.stderr }
    return { ok: true, text: r.stdout, err: '' }
  }
  if (src.kind === 'range') {
    const r = await run([...DIFF_CONFIG, '--no-optional-locks', 'diff', ...flags, '-M', ...rangeSpec(src), ...pathspec(src, path)], {
      cwd: root,
      class: 'read-heavy'
    })
    if (!r.ok) return { ok: false, text: '', err: r.stderr }
    return { ok: true, text: r.stdout, err: '' }
  }
  const side = src.side
  if (side === 'untracked') {
    const r = await run([...DIFF_CONFIG, '--no-optional-locks', 'diff', ...flags, '--no-index', '--', '/dev/null', path], {
      cwd: root,
      class: 'read-heavy',
      // 有差异 = 退出码 1,这是**正常**结果,不是失败。
      expectFailure: true
    })
    if (r.code !== 0 && r.code !== 1) return { ok: false, text: '', err: r.stderr }
    return { ok: true, text: r.stdout, err: '' }
  }
  const args = [...DIFF_CONFIG, '--no-optional-locks', 'diff', ...flags]
  if (side === 'staged') args.push('--cached')
  args.push('--', path)
  const r = await run(args, { cwd: root, class: 'read-heavy' })
  if (!r.ok) return { ok: false, text: '', err: r.stderr }
  return { ok: true, text: r.stdout, err: '' }
}

/**
 * 行级的**工作区**操作安不安全。
 *
 * `git diff` 比的是**过滤后**的内容。索引那两条路(暂存 / 取消暂存)安全 —— 补丁和索引
 * 都在规范化空间里;**工作区那条不安全**:补丁是 LF、工作区是 CRLF,要么匹配失败,
 * 要么匹配上了顺手把整个文件的换行改掉。
 *
 * 宁可说「我不做」,不要做一半 —— 所以这里返回的是**拒绝的理由**,不是一个布尔。
 */
async function lineOpsBlocker(root: string, path: string): Promise<string> {
  const a = await run(['--no-optional-locks', 'check-attr', '-z', 'text', 'eol', 'working-tree-encoding', 'filter', '--', path], {
    cwd: root,
    class: 'read-fast',
    expectFailure: true
  })
  if (a.ok && a.stdout) {
    // `-z` 的输出是 `<path>\0<attr>\0<value>\0` 三段一组。
    const seg = a.stdout.split('\u0000')
    const hits: string[] = []
    for (let i = 0; i + 2 < seg.length; i += 3) {
      const attr = seg[i + 1]
      const val = seg[i + 2]
      if (!val || val === 'unspecified' || val === 'unset') continue
      if (attr === 'text' && val === 'auto') continue // `text=auto` 本身不改工作区的换行
      hits.push(`${attr}=${val}`)
    }
    // ⚠️ **全部列出来**,不是命中一条就 return。`* text eol=crlf` 会同时命中 `text=set` 和
    // `eol=crlf`,而只报第一条时人看到的是「text=set」—— 那句话既不指向真正的原因、也没法
    // 照着改,真正有用的那一半恰好排在后面。
    if (hits.length) {
      return `这个文件受 .gitattributes 的 \`${hits.join('` `')}\` 影响 —— git 比的是过滤后的内容,按行改工作区会连整份文件的换行/编码一起改掉。整文件操作没问题。`
    }
  }
  const cr = await run(['config', '--get', 'core.autocrlf'], { cwd: root, class: 'read-fast', expectFailure: true })
  const v = cr.stdout.trim().toLowerCase()
  if (v === 'true' || v === 'input') {
    return `仓库开了 \`core.autocrlf=${v}\` —— git 比的是规范化后的内容,按行改工作区会把整份文件的换行一起改掉。整文件操作没问题。`
  }
  return ''
}

/**
 * 取一个文件在某一侧的 hunk 列表。
 *
 * **永不抛。** 做不了的情况一律落进 `blocked` + `blockedWhy`,而且每一条都得说出**为什么**:
 * 「有改动但展开是空的、按什么都没反应」是这一层最容易造出来的死胡同。
 */
export function fileHunks(
  projectDir: string | null,
  path: string,
  side: DiffSide,
  context: number = DEFAULT_CONTEXT,
  tune: GitDiffTune = {}
): Promise<GitDiffFile> {
  return hunksFrom(projectDir, path, { kind: 'side', side }, context, tune)
}

/**
 * 取**一条提交**里某个文件的 hunk 列表(magit 阶段 4 的 `RET`)。
 *
 * 与 {@link fileHunks} 共用同一个内核 —— 大小闸、二进制/子模块探测、`HUNK_CAP`、token 全都
 * 一模一样,只有最里面那条 git 命令不同。**刻意不复制一份**:复制的那一版迟早只有一边跟着改,
 * 而这条管线上每一格都是踩出来的。
 *
 * ⚠️ 结果的 `side` 是 `'commit'`,**不可 apply**(见 GitDiffFile.side 的注释)。
 */
export function commitHunks(
  projectDir: string | null,
  hash: string,
  path: string,
  origPath?: string,
  context: number = DEFAULT_CONTEXT,
  tune: GitDiffTune = {}
): Promise<GitDiffFile> {
  return hunksFrom(projectDir, path, { kind: 'commit', hash, ...(origPath ? { origPath } : {}) }, context, tune)
}

/** 一整条提交(不限定某个文件)的 diff 字节上限 —— 比单文件的 {@link DIFF_BYTES_CAP} 大一档:
 *  这是"一次性看一整条提交"的读场景(magit 分栏),不是逐文件按行操作的写场景。 */
export const COMMIT_FULL_DIFF_BYTES_CAP = 8 * 1024 * 1024

/**
 * 一条提交**所有文件**的 diff,一次 `git diff-tree -p`(不带 pathspec)取回来再切开。
 *
 * magit 分栏(`SPC` 展示的 revision buffer,对齐 emacs-magit)专用 —— 和 {@link commitHunks}
 * 的关系:那个是"点开一个文件才发一次 IPC"的两级懒加载,这个是一次性摊开整条提交,只在
 * 打开分栏那一刻发一次,省下按文件数发的 N 次往返。
 *
 * ⚠️ **不走** {@link hunksFrom} 那条二进制/子模块/mode-only 探测流水线 —— 那套探测是为了给
 * "能不能按行 stage/discard"这类**交互动作**下判断(`side:'commit'` 的 diff 本来就已经标了
 * 不可 apply,见 `magit-tree.ts` 的 `whyNotApplyable`)。分栏是纯展示:二进制文件在 `-p` 输出里
 * 本来就是一行 `Binary files a/… and b/… differ` 纯文本,子模块指针变化是一段普通的单行
 * hunk —— `parseUnifiedDiff` 已有的二进制识别足够,子模块照普通 diff 显示就是 magit 自己的画法。
 *
 * ⚠️ `context`/`tune` 由调用方(`git-ipc/diff.ts`)先 `clampContext`/白名单过一遍 —— 和
 * {@link commitHunks} 同一条规矩,这一层信任传进来的值。
 */
export async function commitFullDiff(
  projectDir: string | null,
  hash: string,
  context: number = DEFAULT_CONTEXT,
  tune: GitDiffTune = {}
): Promise<{ ok: true; files: GitDiffFile[] } | { ok: false; error: string }> {
  if (!projectDir) return { ok: false, error: '不知道是哪个项目。' }
  const layout = await repoLayout(projectDir)
  if (!layout) return { ok: false, error: '这个项目不是 git 仓库。' }
  const flags = diffFlags(context, tune)
  const r = await run([...DIFF_CONFIG, '--no-optional-locks', ...COMMIT_DIFF_ARGS, ...flags, '-p', hash], {
    cwd: layout.root,
    class: 'read-heavy'
  })
  if (!r.ok) return { ok: false, error: `取 diff 失败:${r.stderr.trim().slice(0, 300) || '(git 没说原因)'}` }
  if (r.stdout.length > COMMIT_FULL_DIFF_BYTES_CAP) {
    return {
      ok: false,
      error: `这条提交的改动有 ${(r.stdout.length / 1024 / 1024).toFixed(1)} MB(上限 ${(
        COMMIT_FULL_DIFF_BYTES_CAP /
        1024 /
        1024
      ).toFixed(0)} MB)—— 用终端看:git show ${hash}`
    }
  }
  return { ok: true, files: parseMultiFileDiff(r.stdout) }
}

/**
 * 取**两条 ref 之间**某个文件的 hunk 列表(magit 的 `d r`)。
 *
 * 同样共用上面那个内核 —— 只有最里面那条 git 命令不同。结果的 `side` 是 `'commit'`,
 * **不可 apply**。
 *
 * ⚠️ `from` / `to` 到这一层时**必须已经校验过**(git-ipc 的 `safeRef`):它们是原样拼进
 * `A..B` 一个 token 的,一个 `-` 开头的字符串在这里就是一个选项。
 */
export function rangeHunks(
  projectDir: string | null,
  from: string,
  to: string,
  symmetric: boolean,
  path: string,
  origPath?: string,
  context: number = DEFAULT_CONTEXT,
  tune: GitDiffTune = {}
): Promise<GitDiffFile> {
  return hunksFrom(projectDir, path, { kind: 'range', from, to, symmetric, ...(origPath ? { origPath } : {}) }, context, tune)
}

/**
 * 上面那两个入口共用的内核。
 *
 * **永不抛。** 做不了的情况一律落进 `blocked` + `blockedWhy`,而且每一条都得说出**为什么**:
 * 「有改动但展开是空的、按什么都没反应」是这一层最容易造出来的死胡同。
 */
async function hunksFrom(
  projectDir: string | null,
  path: string,
  src: DiffSource,
  context: number,
  tune: GitDiffTune = {}
): Promise<GitDiffFile> {
  // `side` 只是**画出来的那一格**(渲染层拿它区分「已暂存/未暂存/未跟踪/这条提交里」),
  // 取 diff 走的是 `src`。提交那一档一律记成 `'commit'` —— 它**不可 apply**,而那道拒绝
  // 正是按这一格判的(见 magit-tree 的 whyNotApplyable)。
  // ⚠️ 两条 ref 之间那一档也记成 `'commit'` —— 它和一条提交一样**不可 apply**(索引里根本
  //    没有对应的东西可暂存)。新加一格 `'range'` 的话,渲染层每一处 `side === 'commit'`
  //    的判断都得跟着加一条,而漏掉的那处表现是"按 s 贴出一个没人要的补丁"。
  const side: GitDiffFile['side'] = src.kind === 'side' ? src.side : 'commit'
  const out = emptyDiff(path, side)
  if (!projectDir) {
    out.ok = false
    out.blocked = 'failed'
    out.blockedWhy = '不知道是哪个项目。'
    return out
  }
  const layout = await repoLayout(projectDir)
  if (!layout) {
    out.ok = false
    out.blocked = 'failed'
    out.blockedWhy = '这个项目不是 git 仓库。'
    return out
  }
  const root = layout.root

  // ① 先用 numstat 探大小 —— 便宜(没有正文),而且它是"二进制"和"多大"两件事的同一个答案。
  //    直接去读正文再判断的话,一个 200MB 的文件会先把 16MB 的 maxBuffer 撑爆,
  //    而那个失败在别处的旧含义是「未跟踪」。
  // ⚠️ 探测那两条也带上 tune —— 见 tuneFlags 上面那段:不带的话会出现 numstat 说"有改动"
  //    而正文按忽略空白算出来是空的,界面上就是一片什么都没有。
  const probe = tuneFlags(tune)
  if (side !== 'untracked') {
    const ns = await readGit(probeArgs(src, ['--numstat', '-z', ...probe], path), root, true)
    if (ns.ok && ns.stdout) {
      const seg = ns.stdout.split('\u0000')
      // `-` `-` 是 git 对二进制的写法。
      if (seg[0] === '-' && seg[1] === '-') {
        out.blocked = 'binary'
        out.blockedWhy = '二进制文件 —— 没有可选的行,只能整文件暂存或丢弃。'
        return out
      }
    }
  }

  // ② 子模块:靠 `--raw` 的 160000 模式位判。**numstat 判不出来** —— 子模块的 diff 看起来
  //    就是一行普通文本改动(`-Subproject commit <sha>`),行级操作对它没有意义。
  const raw = await readGit(probeArgs(src, ['--raw', ...probe], path), root, true)
  if (raw.ok && /^:(160000|\d{6}) 160000 /.test(raw.stdout.trim())) {
    out.blocked = 'submodule'
    // ⚠️ **说出从哪到哪**。「它的改动在另一个仓库里」是句正确的废话 —— 人接下来要判断的是
    //    "该不该把这个新指针提上去",而那要看新旧两个 sha。两个 sha 就在 diff 正文的
    //    `-Subproject commit …` / `+Subproject commit …` 里(`diff.submodule=short` 保证了
    //    这个格式,见 DIFF_CONFIG),再跑一条命令去问是白跑。
    const d = await rawDiff(root, path, src, context, tune)
    const from = /^-Subproject commit ([0-9a-f]+)/m.exec(d.text)?.[1]
    const to = /^\+Subproject commit ([0-9a-f]+)(-dirty)?/m.exec(d.text)
    out.blockedWhy = from && to
      ? `子模块:指向的提交从 ${from.slice(0, 7)} 换成了 ${to[1].slice(0, 7)}${
          to[2] ? '(而且那个仓库里还有没提交的改动)' : ''
        } —— 要不要把这个新指针提上去,在这里整条暂存;子模块自己的改动得进那个目录处理。`
      : '这是一个子模块 —— 它的改动在另一个仓库里,这里只能整条暂存。'
    return out
  }

  const d = await rawDiff(root, path, src, context, tune)
  if (!d.ok) {
    out.ok = false
    out.blocked = 'failed'
    out.blockedWhy = `取 diff 失败:${d.err.trim().slice(0, 300) || '(git 没说原因)'}`
    return out
  }
  if (d.text.length > DIFF_BYTES_CAP) {
    out.blocked = 'too-large'
    // ⚠️ **必须说出多大**。「太大了」等于没说 —— 人分不清是 1.1MB 还是 400MB,
    // 也就判断不了"要不要换个做法"。
    out.blockedWhy = `这个文件的 diff 有 ${(d.text.length / 1024 / 1024).toFixed(1)} MB(上限 ${(
      DIFF_BYTES_CAP /
      1024 /
      1024
    ).toFixed(0)} MB)—— 按行操作会把界面卡死,只能整文件暂存或丢弃。`
    return out
  }

  const parsed = parseUnifiedDiff(d.text, path, side)
  parsed.token = sha1(d.text)
  if (parsed.blocked) return parsed

  if (parsed.hunks.length > HUNK_CAP) {
    parsed.blocked = 'too-large'
    parsed.blockedWhy = `这个文件有 ${parsed.hunks.length} 处改动(上限 ${HUNK_CAP})—— 只能整文件暂存或丢弃。`
    parsed.hunks = []
    return parsed
  }

  // ③ 纯 chmod:0 个 hunk 但确实有改动。不特判的话界面上就是「有改动、展开是空的、
  //    按什么都没反应」—— 那是最纯粹的死胡同。
  if (parsed.hunks.length === 0 && /^(old|new) mode /m.test(parsed.fileHeader)) {
    parsed.blocked = 'mode-only'
    const m = /new mode (\d+)/.exec(parsed.fileHeader)
    parsed.blockedWhy = `只改了权限位${m ? `(→ ${m[1]})` : ''} —— 没有可选的行,整文件暂存即可。`
    return parsed
  }

  // ④ 行级**工作区**操作的闸。索引那两条路不受影响,所以这里只是一条说明,不是 blocked。
  if (side === 'unstaged') {
    const why = await lineOpsBlocker(root, path)
    if (why) parsed.lineOpsBlockedWhy = why
  }

  // ⑤ 忽略空白时**整份**不可 apply(见 GitDiffFile.applyBlockedWhy)。
  //
  // ⚠️ 只在工作区那三侧挂 —— 提交那一档本来就不可 apply,再挂一条会让界面在同一个位置
  //    说两个不同的理由,而先说的那个不是真正的原因。
  //    ⚠️ 算法(`--diff-algorithm=`)**不挂**:它只改怎么切块,每一行的内容和普通 diff 一致,
  //    补丁照贴不误。把两件事一起挡掉是省事,但那会让人以为换个算法也危险。
  //    ⚠️ 话由 shared 的 `whyTuneBlocksApply` 出 —— 渲染层按 `s` 时先拦的那一道念的是同一句。
  if (src.kind === 'side') {
    const why = whyTuneBlocksApply(tune)
    if (why) parsed.applyBlockedWhy = why
  }
  return parsed
}

export type ApplyAction =
  /** 暂存选中的部分(工作区 → 索引)。 */
  | 'stage'
  /** 取消暂存选中的部分(索引 → 工作区)。 */
  | 'unstage'
  /** **丢弃**工作区里选中的部分。全套里唯二真会丢数据的操作。 */
  | 'discard'

export interface ApplyRequest {
  path: string
  action: ApplyAction
  selection: PatchSelection
  /** 拿到 diff 时的凭据。对不上就整个拒绝、一个字节不动。 */
  token: string
  /**
   * 拿到那份 diff 时用的上下文行数(`+` / `-` / `0` 调过的话)。
   *
   * ⚠️ **必须原样带回来**,而且不能省。重取那一步(② 比凭据)要拿**同一个**上下文重跑,
   * 否则 token 必然对不上 —— 于是每一次暂存都报一句「这个文件在你选中之后又变过了」,
   * 而文件根本没变。省略时按默认 3,那和渲染层没调过是一回事。
   */
  context?: number
  /** `discard` 必须显式带上 —— 主进程不认就拒绝。 */
  confirmDestructive?: boolean
}

/**
 * 结果的形状住在 `shared/git-diff.ts`(渲染层要读它),这里只把 `kind` 收窄回真正的枚举。
 *
 * `undoSha` 的由来:丢弃之前 `git stash create` 造一个提交对象 —— 只造对象、不改工作区、
 * 也不进 stash 列表。这正是 `stashDrop` 注释里那次「靠 `git diff <被 drop 的 stash>` 才复原
 * 回来」的可复用形态,区别是这一次**事先**就留好了,不用去 reflog 里刨。
 */
export type ApplyResult = Omit<GitApplyResult, 'kind'> & { kind?: GitFailKind }

const applyFail = (error: string, extra: Partial<ApplyResult> = {}): ApplyResult => ({
  ok: false,
  error,
  added: 0,
  removed: 0,
  ...extra
})

/**
 * `git apply` 的 argv。
 *
 * ⚠️ 这里**故意**没有 `--recount` / `--3way` / `--ignore-whitespace` / `--reject`,
 * 四条理由各不相同,见 main/git-patch.ts 头部。守卫单测逐条断言它们不出现。
 */
export function applyArgv(action: ApplyAction): string[] {
  const a = ['apply', '--whitespace=nowarn', '-p1']
  // stage / unstage 只动**索引**;discard 只动**工作区**。
  //  · `--cached` = 只碰索引,不碰工作区 —— 这正是"暂存"的定义;
  //  · discard 不给 `--cached`、也不给 `--index`(给了会连索引一起改,那不是丢弃是回退)。
  if (action !== 'discard') a.push('--cached')
  // unstage / discard 都是把补丁**反着**贴回去。
  if (action !== 'stage') a.push('--reverse')
  a.push('-')
  return a
}

/**
 * 把选中的部分应用上去。
 *
 * 五道闸,顺序有讲究:
 *  ① 参数卫生 → ② **重取 diff 比凭据**(乐观并发)→ ③ 行级工作区的编码闸 →
 *  ④ 生成补丁(`\ No newline` 的配对在这一步被拦)→ ⑤ discard 先留后悔 sha,再动手。
 */
export async function applySelection(projectDir: string | null, req: ApplyRequest): Promise<ApplyResult> {
  if (!projectDir) return applyFail('不知道是哪个项目。')
  if (req.action === 'discard' && !req.confirmDestructive) {
    // 渲染层那道两步确认是**好看**,这道才是防线 —— IPC 是可以被直接调的。
    return applyFail('丢弃会真的删掉这些改动,必须显式确认。')
  }
  // ★ 零上下文的补丁**贴不回去**(2026-08-13 实测,git 2.49):`git apply` 默认要求至少一行
  //   上下文,零上下文时直接报 `patch does not apply`。让它过去的唯一办法是 `--unidiff-zero`,
  //   而那等于**关掉全部上下文校验** —— 和 `--recount` / `--3way` / `--ignore-whitespace` 是
  //   同一类"让 git 猜"的参数,本仓明确一个都不给(见 main/git-patch.ts 头部)。
  //   所以 `-U0` 是**只能看、不能贴**的一档,而这句话必须说出该按哪个键,不能只说"不行"。
  if (clampContext(req.context) === 0) {
    return applyFail('0 行上下文的 diff 只能看、不能贴 —— git 拒绝没有上下文的补丁,而绕过它要关掉全部上下文校验。先按 + 或 0 把上下文调回来再动手。')
  }
  const layout = await repoLayout(projectDir)
  if (!layout) return applyFail('这个项目不是 git 仓库。')
  const root = layout.root

  const side: DiffSide = req.action === 'unstage' ? 'staged' : 'unstaged'
  // ② 重取一次、重算凭据。**坐标会滑动,凭据必须是内容。**
  const fresh = await fileHunks(projectDir, req.path, side, clampContext(req.context))
  if (!fresh.ok) return applyFail(fresh.blockedWhy || '取不到这个文件的 diff。')
  if (fresh.blocked) return applyFail(fresh.blockedWhy || '这个文件不支持按行操作。')
  if (!req.token || fresh.token !== req.token) {
    return applyFail('这个文件在你选中之后又变过了 —— 什么都没做。按 g 刷新后重来。', { stale: true })
  }

  // ③ 行级工作区闸。整块选中(`lines` 省略)也算行级 —— 只要不是整文件操作,补丁就要匹配
  //    工作区的字节,而那正是 CRLF 会咬人的地方。
  if (req.action === 'discard' && fresh.lineOpsBlockedWhy) return applyFail(fresh.lineOpsBlockedWhy)

  const dir: PatchDirection = req.action === 'stage' ? 'forward' : 'reverse'
  const built = buildPatch(fresh, req.selection, dir)
  if (!built.ok) return applyFail(built.error || '生成补丁失败。')

  // ⑤ 丢弃之前先造一个后悔用的提交对象。**造不出来就不许往下走** —— 唯一会真丢数据的
  //    那条路上,"兜底失败了但操作照做"是最坏的组合。
  let undoSha: string | undefined
  if (req.action === 'discard') {
    const s = await run(['stash', 'create', '丢弃前的自动备份'], { cwd: root, class: 'write' })
    undoSha = s.stdout.trim()
    if (!s.ok || !undoSha) {
      return applyFail(`丢弃前没能留下备份(${s.stderr.trim().slice(0, 200) || '原因不明'})—— 所以这次什么都没做。`)
    }
  }

  const r = await run(applyArgv(req.action), { cwd: root, class: 'write', stdin: built.patch })
  if (!r.ok) {
    // `classifyLocal` 给的是**能照着做的下一步**,比生的 stderr 有用;但 `index.lock` 这类
    // 归类之外的原话也要留着 —— apply 失败时 git 的 `error: patch failed: a.txt:12` 那一行
    // 本身就是最有价值的信息。
    const f = classifyLocal(r.stderr, r.timedOut ?? false)
    return applyFail(f.error || r.stderr.trim() || '应用补丁失败。', { kind: f.kind })
  }
  return {
    ok: true,
    error: '',
    added: built.added,
    removed: built.removed,
    ...(undoSha ? { undoSha } : {})
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// magit 的 `a` / `v` —— 把**一条旧提交里**的一块搬到工作区
// ─────────────────────────────────────────────────────────────────────────────
//
// 和上面那条 `applySelection` 是两件事,刻意不合并:
//  · 那一条的源是"工作区/索引现在的样子",这一条的源是**历史里某条提交**;
//  · 那一条动的是索引(stage/unstage)或工作区(discard),这一条**只动工作区**;
//  · 那一条的 `discard` 会删掉你没提交的东西,这一条**只往工作区里加**一处改动 ——
//    `git apply` 是全有或全无的:贴不上就整个失败、一个字节不动,不存在"贴了一半"。
//
// ⚠️ 正因为最后这一条,它**不配两步确认**。真正会丢东西的是 discard 和 reset --hard,
//    给一个丢不了东西的操作也套一道确认,只会让那两道也变成闭眼按的。留的是**退路**
//    (动手前的快照 + 页脚原样打印),那才是真出事时用得上的东西。

export interface CommitApplyRequest {
  /** 源提交。 */
  hash: string
  path: string
  /** 改名前的路径 —— 不给的话 `-M` 配不成对(同 DiffSource 那条)。 */
  origPath?: string
  selection: PatchSelection
  /** 拿到那份提交 diff 时的凭据。 */
  token: string
  /** 拿到那份 diff 时的上下文行数。 */
  context?: number
  /** `'forward'` = 把这块改动**照搬**到工作区;`'reverse'` = 把它**反做**掉。 */
  direction: PatchDirection
  /**
   * 贴到哪儿。缺省 `'worktree'`(magit 的 `a` / `v`)。
   *
   * `'index'` 是「逐块看这一轮的 diff」(main/turn-snapshot.ts)那块的**暂存**:把这一轮里的一块
   * 照搬进索引(`forward`),或者从索引里撤回(`reverse`,即撤销暂存)。⚠️ 只动索引、不碰工作区
   * —— 这一轮的改动本来就已经在工作区里了,暂存的意思是"把它记进下一次提交"。
   * 不留备份:索引上的这两步互为逆操作,而且不丢任何工作区内容。
   */
  target?: 'worktree' | 'index'
  /**
   * 「这条提交本身就是备份」—— 只对工作区生效,不另造 stash。前提是补丁两侧的每一行都原样
   * 躺在这条提交和它的父提交里:`reverse` 掉的照 `forward` 再来一次就回来,反之亦然。
   *
   * 为什么需要它:一轮里**新建的文件**是未跟踪的,`stash create` 不收未跟踪文件、什么都不输出,
   * 照"造不出备份就不许往下走"那条规矩,「丢掉她这一轮新建的文件」这个最常见的用法会直接被拒
   * (撤销那次丢弃 —— `forward` —— 撞的是同一堵墙)。一轮的对比提交(turn-snapshot.ts)正好
   * 满足前提;magit 的 `a`/`v` 不传,行为不变。
   */
  sourceIsBackup?: boolean
}

/** `a` / `v` 的 argv。缺省**没有 `--cached`** —— 这条路只动工作区;`'index'` 才只动索引。 */
export function commitApplyArgv(direction: PatchDirection, target: 'worktree' | 'index' = 'worktree'): string[] {
  const a = ['apply', '--whitespace=nowarn', '-p1']
  if (target === 'index') a.push('--cached')
  if (direction === 'reverse') a.push('--reverse')
  a.push('-')
  return a
}

export async function applyFromCommit(
  projectDir: string | null,
  req: CommitApplyRequest
): Promise<ApplyResult> {
  if (!projectDir) return applyFail('不知道是哪个项目。')
  const context = clampContext(req.context)
  // 同 applySelection 那条:零上下文的补丁 git 根本不收(见那边的长注释)。
  if (context === 0) {
    return applyFail('0 行上下文的 diff 只能看、不能贴 —— git 拒绝没有上下文的补丁。先按 + 或 0 把上下文调回来再动手。')
  }
  const layout = await repoLayout(projectDir)
  if (!layout) return applyFail('这个项目不是 git 仓库。')
  const root = layout.root

  // ② 重取一次比凭据。⚠️ 这一步看起来多余(一条提交的内容是不可变的),但**不能省**:
  //    凭据对不上意味着渲染层送来的坐标属于**另一份 diff** —— 比如上下文行数在这期间被
  //    调过了,或者那条 sha 根本不是它以为的那条。照着贴就是把一段不相干的改动贴进工作区。
  const fresh = await commitHunks(projectDir, req.hash, req.path, req.origPath, context)
  if (!fresh.ok) return applyFail(fresh.blockedWhy || '取不到这条提交里这个文件的 diff。')
  if (fresh.blocked) return applyFail(fresh.blockedWhy || '这个文件不支持按块操作。')
  if (!req.token || fresh.token !== req.token) {
    return applyFail('这份 diff 和你选中时的不是同一份了(上下文行数变了?)—— 什么都没做,按 g 刷新后重来。', { stale: true })
  }

  const built = buildPatch(fresh, req.selection, req.direction)
  if (!built.ok) return applyFail(built.error || '生成补丁失败。')

  if (req.target === 'index') {
    const r = await run(commitApplyArgv(req.direction, 'index'), { cwd: root, class: 'write', stdin: built.patch })
    if (!r.ok) {
      const f = classifyLocal(r.stderr, r.timedOut ?? false)
      // 最常见的两种:这一块**已经**暂存过了(再贴一次对不上),或者这个文件在索引里还是一轮之前
      // 的旧样子、和这一块的上下文接不上(这一轮之前就有没暂存的改动)。都不是"坏了"。
      return applyFail(
        `${f.error || r.stderr.trim() || '贴不上去'} —— 这一块和索引现在的样子对不上(已经暂存过了?),索引一个字节都没动。`,
        { kind: f.kind }
      )
    }
    return { ok: true, error: '', added: built.added, removed: built.removed }
  }

  if (req.sourceIsBackup) {
    const r = await run(commitApplyArgv(req.direction), { cwd: root, class: 'write', stdin: built.patch })
    if (!r.ok) {
      const f = classifyLocal(r.stderr, r.timedOut ?? false)
      return applyFail(
        `${f.error || r.stderr.trim() || '贴不上去'} —— 这一块和工作区现在的样子对不上(这一轮之后又被改过?),一个字节都没动。`,
        { kind: f.kind }
      )
    }
    return { ok: true, error: '', added: built.added, removed: built.removed }
  }

  // 退路。⚠️ 两种形状,而且**这个文件**脏不脏才是判据 —— 整棵树干净时 `stash create`
  //    什么都不输出,照 discard 那条"造不出备份就不许往下走"会让最常见的用法直接失败
  //    (见 resetFile 那条一模一样的坑)。
  const dirty = (await run(['--no-optional-locks', 'status', '--porcelain', '--', req.path], { cwd: root, class: 'read-fast' })).stdout.trim().length > 0
  let undoSha: string
  let undoKind: 'stash' | 'head' = 'head'
  if (dirty) {
    const s = await run(['stash', 'create', '把提交里的一块搬进工作区之前的自动备份'], { cwd: root, class: 'write' })
    undoSha = s.stdout.trim()
    if (!s.ok || !undoSha) {
      return applyFail(`动手前没能留下备份(${s.stderr.trim().slice(0, 200) || '原因不明'})—— 所以这次什么都没做。`)
    }
    undoKind = 'stash'
  } else {
    const h = await run(['rev-parse', 'HEAD'], { cwd: root, class: 'read-fast', expectFailure: true })
    if (!h.ok) return applyFail('读不到 HEAD —— 所以这次什么都没做。')
    undoSha = h.stdout.trim()
  }

  const r = await run(commitApplyArgv(req.direction), { cwd: root, class: 'write', stdin: built.patch })
  if (!r.ok) {
    const f = classifyLocal(r.stderr, r.timedOut ?? false)
    // ⚠️ 这条路最常见的失败是"贴不上去"(工作区那一段已经不是补丁期待的样子),而那**不是
    //    错误**、也不是仓库坏了 —— 是这块改动和现在的代码对不上。这句话要说清楚,不然人会
    //    以为功能坏了,然后反复按。
    return applyFail(
      `${f.error || r.stderr.trim() || '贴不上去'} —— 这一块和工作区现在的样子对不上,一个字节都没动。`,
      { kind: f.kind }
    )
  }
  return { ok: true, error: '', added: built.added, removed: built.removed, undoSha, undoKind }
}
