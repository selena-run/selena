// ─────────────────────────────────────────────────────────────────────────────
// 「仓库正停在哪一种做了一半的状态里」—— 纯 fs 读,**零 electron、零 spawn**。  (§8.2 / H7)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一整份原本住在 `git-state.ts` 里。抽出来只为一件事:它是 git 那一层**唯一**绕过
// `git-run.run()` 直接摸盘的实质逻辑,而远程项目的盘在 VM 里。抽成一个零依赖模块之后,
// 节点侧 import 同一个文件、在 VM 内跑一次,控制面一个 RPC 往返就拿到整帧
// (`git.sequencer`),而不是把这里的十来次 existsSync/readFileSync 拆成十来个往返 ——
// 那样每次 fs-watch tick 都要过一趟隧道,面板会肉眼可见地卡。
//
// ⚠️ 别往这里加 `run()` / electron / 认识「项目」的东西:节点侧打包体检对
//    `require('electron')` 硬失败(scripts/build-harness-node.mjs),那道红线守的就是这条。

import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { parseBisectLog } from '../shared/git'
import type { GitSequencer, GitTodoItem } from '../shared/git-state'

function readIf(p: string): string {
  try {
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : ''
  } catch {
    return ''
  }
}

/** rebase 的 todo / done 文件 → 条目。认不出的行(注释、空行)跳过。 */
export function parseTodo(text: string): GitTodoItem[] {
  const out: GitTodoItem[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const m = /^(\w+)\s+(\S+)\s*(.*)$/.exec(t)
    if (!m) continue
    // git 2.56 起 todo 行写成 `pick <oid> # 标题`(老版本是 `pick <oid> 标题`)。剥掉那个 `# `,
    // 否则进行中那一段的每条标题前面都多出一个 `# `。只剥「井号 + 空格」:老格式里以 `#123`
    // 开头的标题不受影响(代价:老格式下标题恰好以「# 」开头的会被剥掉,可以接受)。
    out.push({ cmd: m[1], oid: m[2], subject: m[3].replace(/^# /, '') })
  }
  return out
}

/**
 * 仓库正停在哪一种"做了一半"的状态里 —— **纯 fs 读,0 个 spawn**。
 *
 * ⚠️ `gitDir` 必须是 **per-worktree** 的那个(`rev-parse --git-dir`),不是 `--git-common-dir`。
 * 这些文件都住在各自 worktree 的 gitdir 里;读 common dir 的话,在 linked worktree 里 rebase
 * 会得出「没有正在进行的 rebase」—— 一个**静默的错误答案**,继续/放弃的按钮根本不出现。
 * 普通仓库里两者相同,所以**开发机上永远测不出来**(git-state.test.ts 里造了一个 worktree)。
 */
export function readSequencer(gitDir: string): GitSequencer {
  const at = (n: string): string => join(gitDir, n)

  // rebase 的 merge 后端(现代默认)与交互式都用这个目录。
  if (existsSync(at('rebase-merge'))) {
    const d = (n: string): string => readIf(join(gitDir, 'rebase-merge', n))
    const total = Number(d('end')) || 0
    const step = Number(d('msgnum')) || 0
    const stopped = d('stopped-sha')
    return {
      kind: 'rebase',
      // ⚠️ 这里**不看** `interactive` 那个文件 —— git 2.49 实测:普通 rebase 也有它
      // (现代 git 默认走 merge 后端)。理由写在 GitSequencer 的类型注释里。
      onto: d('onto'),
      headName: d('head-name').replace(/^refs\/heads\//, ''),
      ...(stopped ? { stoppedSha: stopped } : {}),
      step,
      total,
      todo: parseTodo(d('git-rebase-todo'))
    }
  }
  // apply 后端的 rebase,**或者** `git am`。区别是有没有 head-name。
  if (existsSync(at('rebase-apply'))) {
    const d = (n: string): string => readIf(join(gitDir, 'rebase-apply', n))
    const headName = d('head-name')
    const step = Number(d('next')) || 0
    const total = Number(d('last')) || 0
    if (headName)
      return {
        kind: 'rebase',
        onto: d('onto'),
        headName: headName.replace(/^refs\/heads\//, ''),
        step,
        total,
        todo: []
      }
    return { kind: 'am', step, total }
  }
  if (existsSync(at('MERGE_HEAD'))) {
    const heads = readIf(at('MERGE_HEAD')).split('\n').filter(Boolean)
    return { kind: 'merge', heads }
  }
  if (existsSync(at('CHERRY_PICK_HEAD'))) return { kind: 'cherry-pick', head: readIf(at('CHERRY_PICK_HEAD')) }
  if (existsSync(at('REVERT_HEAD'))) return { kind: 'revert', head: readIf(at('REVERT_HEAD')) }
  if (existsSync(at('BISECT_LOG')) || existsSync(at('BISECT_START'))) {
    // ⚠️ 账本**直接读文件**,不跑 `git bisect log` —— 那条命令做的就是把这个文件打出来,
    //    而这里已经为了判"在不在 bisect 里"摸过它一次了。多一次子进程换同一份字节,
    //    而 repoState 是每次 fs-watch 都要重跑的那一帧。
    // ⚠️ 截 20000:`bisect log` 会随标记次数线性变长,而它整份要过一次 IPC 结构化克隆。
    //    和 `bisectState()` 取同一个上限,两边对同一次 bisect 说的话才一样长。
    const log = readIf(at('BISECT_LOG')).slice(0, 20000)
    return { kind: 'bisect', tally: parseBisectLog(log), log }
  }
  return { kind: 'none' }
}
