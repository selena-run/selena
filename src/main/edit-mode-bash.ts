// ─────────────────────────────────────────────────────────────────────────────
// edit 模式模拟里放行的 Bash 子集(多引擎 R2,P1a-4)—— 纯函数,无 electron
// ─────────────────────────────────────────────────────────────────────────────
//
// Claude 的 edit = SDK 的 acceptEdits。2026-12-22 用 SDK 0.3.346 自带 CLI 实测(`settingSources: []`,
// 没有 Selena 的 hook;方案稿 §4.4):acceptEdits 除了文件改动,还自动放行**项目目录内**的
// `mkdir`(含 -p)/ `touch` / `cp`(非递归)/ `rm`(含 -rf)/ `rmdir` / `sed -i` / `echo … > 文件`,
// 以及用 `&&` 串起来的这些;`mv`、`cp -r`、`chmod`、`ln -s`、`tee`、`git`、项目外路径照样问。
// 2026-12-23 升 SDK 0.3.356(CLI 2.1.356)后重测,同样设置:0.3.347 那条 breaking change 生效了一部分 ——
// 带 `$`(`touch "$PWD/x"`)、变量赋值(`X=1 touch x`)、方括号(`touch d/[b].txt`)的改成走 canUseTool;
// 但非 ASCII 文件名(`touch d/中文.txt`)和行尾注释(`touch x # note`)**仍然自动放行**,和 changelog 的
// 说法不一致,以实测为准。上面那批简单命令照旧自动放行。下面这套子集对这几类字符全都不放,比两个版本都严。
//
// Codex / Cursor 没有 acceptEdits,edit 模式由 Broker 第 6 步模拟。这里给的是**比 Claude 保守**的子集:
//   · 只认 mkdir / touch / cp / rm / rmdir,外加 `true`(`rmdir x || true` 这种收尾);
//   · 不认 `sed -i`:GNU sed 的 `e` 命令 / `s///e` 标志能执行任意命令,脚本内容没法靠这几十行判干净;
//   · 不认重定向(`>`、`2>`):目标可以是 `/dev/tcp/…`、`>&` 之类,另起一套解析不值;
//   · 不认递归(`rm -r`、`cp -r`、`rmdir -p`):一次删一棵树 Claude 那边也被 Selena 的 hook 拦成要问;
//   · 词里出现任何会被 shell 展开或改写的字符(通配、变量、引号、转义、花括号、波浪线)→ 不放:
//     路径判断必须判的是 shell 真正拿到的那个词;
//   · 每个路径参数都必须落在会话目录里(`..` 先归一化再判);`cd` 不在名单里,所以相对路径的基准就是会话目录;
//   · 路径落在 `.git`、`.codex`、`.cursor`、`.claude` 里的不放(isProtectedPath,和 Write/Edit 同一条)。
//
// 判不准一律回 false —— 不放行 = 弹一张卡,代价只是多问一次。符号链接(`touch link/x`,link 指向项目外或 `.git`)
// 字面上看不出来,由调用方给的 `lands` 去盘上核(broker 零文件系统)。以前这里写着「由 Codex 的 workspace-write
// 沙箱兜底」,不对:沙箱挡下之后会再来问一次「到沙箱外跑」,那一次走的还是同一条自动放行。

import { basename } from 'node:path'
import { splitBashSegments } from './bash-segments'
import { isInsideCwd, isProtectedPath } from './permission-core'

/** 每个命令认得的选项(都不带参数)。不在表里的选项 → 不放。 */
const COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['mkdir', new Set(['-p', '-v'])],
  ['touch', new Set<string>()],
  ['cp', new Set(['-f', '-n', '-v', '-p'])],
  ['rm', new Set(['-f', '-v'])],
  ['rmdir', new Set(['-v'])],
  ['true', new Set<string>()]
])

/** 参数 / 选项里只许出现这些字符。shell 元字符(`* ? [ ] { } $ ~ \` ' " \\ < > ( ) ; & | # =` …)一个都不放。 */
const PLAIN_WORD = /^[A-Za-z0-9._/+@%:,-]+$/

function segmentAllowed(text: string, cwd: string, lands: (path: string) => boolean): boolean {
  const words = text.split(' ').filter((w) => w !== '')
  const flags = COMMANDS.get(words[0] ?? '')
  if (!flags) return false
  const paths: string[] = []
  for (const w of words.slice(1)) {
    if (!PLAIN_WORD.test(w)) return false
    if (w.startsWith('-')) {
      if (!flags.has(w)) return false
      continue
    }
    if (!isInsideCwd(w, cwd)) return false
    paths.push(w)
  }
  // `true` 不带参数;别的至少要一个路径(`mkdir` 光杆会报错,放不放都行,但没必要放)。
  if (words[0] === 'true') return paths.length === 0
  if (paths.length === 0) return false
  // `cp config sub`:sub 是目录时真正写的是 `sub/config`,那儿可能已经躺着一条指到别处的链接;`cp config .git`
  // 那种字面上的已经拦了。sub 是不是目录这里不知道,两种都核。
  const into = words[0] === 'cp' ? paths.slice(0, -1).map((p) => `${paths[paths.length - 1]}/${basename(p)}`) : []
  return [...paths, ...into].every((p) => !isProtectedPath(p, cwd) && lands(p))
}

/**
 * edit 模式下这条命令能不能不问就跑。只回答「全部分段都在保守子集里」,别的判断(红线、名单)归调用方。
 * `lands`:往这个路径写,真正落的地方行不行(要碰盘,见文件头);不给就只按字面判。
 */
export function editModeBashAllowed(command: string, cwd: string, lands: (path: string) => boolean = () => true): boolean {
  if (!command.trim() || !cwd) return false
  const segs = splitBashSegments(command)
  if (!segs || segs.length === 0) return false
  // 至少有一段真的在改文件 —— 光一个 `true` 不归 edit 模式管。
  if (segs.every((s) => s.text === 'true')) return false
  // heredocs 那条是纵深:带 heredoc 的段文本里一定有 `<<`,PLAIN_WORD 已经拒了(变异时是等价变异)。
  return segs.every((s) => s.heredocs.length === 0 && segmentAllowed(s.text, cwd, lands))
}
