// ─────────────────────────────────────────────────────────────────────────────
// Selena 自己的 `GIT_SEQUENCE_EDITOR` —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// `git rebase -i` 的入口只有一个:它把 todo 文件的路径丢给 `GIT_SEQUENCE_EDITOR`,**等那个
// 命令退出**,再照着盘上的 todo 往下跑。这个"编辑器"有**两种**模式:
//
//  · **停住**(默认,`r i`)—— 在第一条指令前插一行 `break`,让人在 magit buffer 里排;
//  · **标记一条**(`r m` / `r k`)—— 把某条提交那一行的动作换成 `edit` / `drop`,**不插
//    break**。那是 magit 的 `m`(停下来改这一条)和 `k`(删掉这一条):它们要的是"一步到位",
//    而不是"停下来让我自己改"。
//
// ⚠️ 两种模式**不能合成一种**:插了 break 的话 `k`(删掉一条)会停在第一条上等人,而人按
//    那个键的预期是"删完就完了"。
//
// `break`(git 2.20+)是 todo 里的一条指令,rebase 执行到它就停下来、一条 pick 都不跑。停下
// 之后剩下的全是已经有的东西:{@link readSequencer} 把 `.git/rebase-merge/git-rebase-todo`
// 读成「进行中」那一段,`p r e s f d` 改动作、`⌥↑↓` 换顺序(git-rebase-todo.ts),排完按
// `r` 继续。
//
// ## 为什么不是一句 shell
//
// 最短的写法是把 `GIT_SEQUENCE_EDITOR` 设成 `sed -i '1i break'` 之类。不走那条的理由是**平台
// 分叉**:macOS 的 `sed -i` 要跟一个空串参数(`-i ''`)、GNU 的不要,`1i` 的语法两边也不一样。
// 这个仓库反复吃过的正是这种亏 —— 只在别人机器上发作,而且失败时看起来像"rebase 起不来"。
//
// 走这条则是同一份 JS 在三个平台上跑:命令行是 `<Selena 自己的二进制> <脚本> <todo>`,靠
// `ELECTRON_RUN_AS_NODE=1` 让那颗二进制当 node 用 —— 不需要机器上装 node,也不需要把脚本
// 打进 asar(打进去反而要赌 asar 在 node 模式下的行为)。
//
// ## ⚠️ 这里是全仓**唯一**一处会变成 shell 字符串的东西
//
// git-run.ts 文件头那条「参数永远是 args 数组,从不是 shell 字符串」说的例外就是这一条 ——
// 而这不是我们的选择:git 自己会把 editor 那个字符串塞进 `sh -c "<它> \"$@\""`(run-command.c
// 的 `prepare_shell_cmd`,只要字符串里有空格之类的元字符就走 shell,而路径里必然有空格)。
// 既然躲不掉,那就**只有一处**、而且两个部分都过 {@link shQuote}:命令里没有任何一段来自
// 用户输入,execPath 和脚本路径都是我们自己算出来的。
//
// `ELECTRON_RUN_AS_NODE=1` 写成命令行前缀而不是塞进 git 的环境,是为了**把它关在这一个进程
// 里**:塞进 env 的话 git 派生的每个子进程(钩子!)都会带着它。停在 `break` 上的这一趟不跑
// 任何钩子,但下一个人加一条命令时不会记得回来收这个口子。

import { join } from 'node:path'
import { writeFileAtomic } from './store-file'

/**
 * 脚本本体。**唯一的一份** —— 单测直接把这个字符串写出去用真 node 跑,所以不存在
 * "测的是另一份拷贝"那种分歧。
 *
 * 刻意写成 ES5 的样子(`var` / 无箭头函数 / 无可选链):它不经过我们的构建,是原样落盘的,
 * 而落盘之后由**用户机器上的** Electron 当 node 跑 —— 语法档次压低一点,少一种失败方式。
 *
 * 三条边界:
 *  · 拿不到路径参数 → 退 2。git 会说"editor 出问题了"并放弃整次 rebase,这比"静默地跑完
 *    一次没停下的 rebase"好得多 —— 后者会直接改写历史。
 *  · todo 是 `noop`(没有可排的东西)→ **不插**。插了的话 rebase 会停在一次什么都不做的
 *    编排上,而人按 `r i` 的预期是"没东西可排就直接结束"。
 *  · 写盘走 tmp + rename。半截的 todo 会让 git 少跑几条提交,而且看起来像正常结束。
 */
export const SEQ_EDITOR_JS = `'use strict'
// 这个文件由 Selena 自动写出,每次交互式 rebase 前都会重写一遍 —— 手改会被覆盖。
// 用法:<node> seq-editor.cjs [<sha>:<动作>] <git-rebase-todo 的路径>
//  · 只给 todo 路径      → 在第一条指令前插一行 break(停下来等人编排);
//  · 前面多一个 <sha>:<动作> → 把那条提交那一行的动作换掉,**不插 break**。
var fs = require('fs')
var args = process.argv.slice(2)
var mark = args.length > 1 ? args[0] : ''
var target = args.length > 1 ? args[1] : args[0]
if (!target) {
  process.stderr.write('selena: 没收到 todo 文件的路径\\n')
  process.exit(2)
}
try {
  var lines = fs.readFileSync(target, 'utf8').split('\\n')
  var changed = false
  if (mark) {
    var sep = mark.indexOf(':')
    var sha = mark.slice(0, sep)
    var cmd = mark.slice(sep + 1)
    for (var j = 0; j < lines.length; j++) {
      var parts = lines[j].trim().split(/\\s+/)
      // todo 的一行长这样:\`pick <sha> <标题>\`。**比前缀**而不是全等 —— todo 里是短 sha,
      // 而我们手上是全长的那个。
      if (parts.length >= 2 && parts[0] && parts[0].charAt(0) !== '#' && sha.indexOf(parts[1]) === 0) {
        parts[0] = cmd
        lines[j] = parts.join(' ')
        changed = true
        break
      }
    }
    if (!changed) {
      // 找不到那一行 = 它不在这次 rebase 的范围里。**退非 0**:让 git 放弃整次 rebase,
      // 而不是照原样跑完 —— 后者会静默地什么都没改,而人以为改了。
      process.stderr.write('selena: 这次 rebase 的 todo 里没有那条提交\\n')
      process.exit(3)
    }
  } else {
    var at = -1
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim()
      if (!t || t.charAt(0) === '#') continue
      if (t === 'noop') break
      at = i
      break
    }
    if (at >= 0) {
      lines.splice(at, 0, 'break')
      changed = true
    }
  }
  if (changed) {
    var tmp = target + '.selena-tmp'
    fs.writeFileSync(tmp, lines.join('\\n'))
    fs.renameSync(tmp, target)
  }
  process.exit(0)
} catch (e) {
  process.stderr.write('selena: 改不动 rebase 的 todo:' + (e && e.message) + '\\n')
  process.exit(1)
}
`

/** 脚本落在 userData 下的哪儿。分一层 `git/` 是为了让 userData 根目录别再多一个散文件。 */
export function seqEditorPath(userDataDir: string): string {
  return join(userDataDir, 'git', 'seq-editor.cjs')
}

/**
 * 把脚本写出去,回它的绝对路径;写不动回 null(调用方据此拒绝,而不是起一次不会停的 rebase)。
 *
 * ⚠️ **每次都重写**,不做"存在就跳过"。理由:升级之后盘上那份是旧的,而这份脚本的错误形态是
 * "rebase 没停下来" —— 一次静默的历史改写。几百字节的写盘换掉这种可能,划算。
 */
export function ensureSeqEditor(userDataDir: string): string | null {
  const path = seqEditorPath(userDataDir)
  return writeFileAtomic(path, SEQ_EDITOR_JS) ? path : null
}

/**
 * 把一段文本包成 sh 的单引号字面量。
 *
 * 单引号里 shell 什么都不解释,**除了**单引号本身 —— 所以每个 `'` 要写成 `'\\''`
 * (闭合、贴一个转义的单引号、再开)。空格、`$`、反斜杠、中文路径全都不用管。
 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

/**
 * 远程项目上,这个脚本落在哪儿。  (§8.2 / H7)
 *
 * ⚠️ 落在 **gitDir 里**而不是 userData:userData 是这台 mac 上的目录,而这个脚本要由**执行
 *    节点**去跑。gitDir 一定在沙箱根内(节点的 `raw.write` 只认根内的路径),而且它和 todo
 *    文件同一层 —— 这次 rebase 结束后 git 自己会把 `rebase-merge/` 清掉,这个脚本留在 gitDir
 *    根上不碍事,下一次照样重写。
 */
export function remoteSeqEditorPath(gitDir: string): string {
  // 分隔符写死 `/`:gitDir 是**执行节点(Linux)**上的路径。
  return `${gitDir}/selena-seq-editor.cjs`
}

/**
 * 远程那一侧的 `GIT_SEQUENCE_EDITOR` 值 —— 和 {@link seqEditorCommand} 同形,只是解释器不同。
 *
 * ⚠️ 用**裸 `node`**,不是 `ELECTRON_RUN_AS_NODE=1 <execPath>`:后者两样东西都是这台 mac 上的
 *    (Electron 二进制在 VM 里根本不存在)。节点进程自己就是 node 起的,它的 `PATH` 里有 node,
 *    而 git 派生 editor 时继承的正是那份环境。
 * ⚠️ 万一 VM 里 `node` 不在 PATH 上:editor 退非 0 ⇒ **git 放弃整次 rebase**并把那句
 *    "not found" 打进 stderr。也就是说最坏是"起不来 + 有话说",不是"静默跑完一次没停的 rebase"
 *    (后者会改写历史)。这个失败方向是刻意选的。
 */
export function remoteSeqEditorCommand(scriptPath: string, mark?: string): string {
  const tail = mark ? ` ${shQuote(mark)}` : ''
  return `node ${shQuote(scriptPath)}${tail}`
}

/**
 * 给 git 的 `GIT_SEQUENCE_EDITOR` 值。
 *
 * git 会把它变成 `sh -c "<这串> \\"$@\\"" <这串> <todo 路径>`,于是实际跑的是
 * `ELECTRON_RUN_AS_NODE=1 '<execPath>' '<脚本>' '<todo>'`。
 */
export function seqEditorCommand(execPath: string, scriptPath: string, mark?: string): string {
  // ⚠️ `mark` 也过 shQuote:它是 `<sha>:<动作>`,两段都由主进程自己拼(sha 过 safeHash、
  //    动作是字面量),但这一处是全仓唯一会变成 shell 字符串的地方 —— 闸要开在**每一段**上,
  //    而不是"这一段我知道它是安全的"。
  const tail = mark ? ` ${shQuote(mark)}` : ''
  return `ELECTRON_RUN_AS_NODE=1 ${shQuote(execPath)} ${shQuote(scriptPath)}${tail}`
}
