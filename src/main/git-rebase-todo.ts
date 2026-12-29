// 改写一次停在半路的交互式 rebase 的 todo 列表 —— MAIN PROCESS ONLY。
//
// 这是全套里**唯一一处我们直接写 git 自己的状态文件**的地方(别的都是喂 git 命令)。
// `git rebase --continue` 会重新读 `.git/rebase-merge/git-rebase-todo`,所以写它就是改
// 接下来会发生什么。`git rebase --edit-todo` 做的正是同一件事(它只是替你开个编辑器)。
//
// ## 🔴 `exec` 行是任意命令执行
//
// todo 里的 `exec <shell>` 会**原样丢给 shell 跑**。所以渲染层**永远不许**送命令文本 ——
// 它只送 `{oid, cmd}`,而 `cmd` 走一张六项的白名单。两条相互独立的闸:
//
//  ① **白名单**:`pick|reword|edit|squash|fixup|drop`。`exec` / `label` / `merge` / `reset`
//     / `break` 一个都不在里面 —— 它们要么能执行命令,要么会改变 rebase 的拓扑(而我们的
//     界面根本没有表达那种拓扑的东西,让它过去只会写出一份自相矛盾的 todo)。
//  ② **oid 必须是现有那份 todo 里已经有的**,而且一个不多、一个不少(允许 drop 掉的除外)。
//     换句话说渲染层能做的只有「重排 + 改动作 + 丢弃」,**造不出新行**。
//
// ⚠️ 现有 todo 里但凡有一条非白名单命令(比如别人用 `git rebase -i --exec` 起的),
// 这里**整个拒绝编辑**并说清原因。保留那些行再让其余的重排,听起来更周到,实际上是在
// 用一堆特例去猜用户的意图 —— 而猜错的代价是一次跑错顺序的 rebase。

import { join } from 'node:path'
// ⚠️ 读写都走 git-fs 那两个:远程项目的 todo 在**执行节点**的盘上(§8.2 / H7)。
//    直接 readFileSync 的话那边一律 ENOENT,而这里把读不到解释成"没有正在进行的交互式
//    rebase" —— 一句听起来完全正常、实际彻底错了的话。
import { gitReadFile, gitWriteFile } from './git-fs'
import { repoLayout } from './git-state'
import type { GitOpResult } from '../shared/git'

/** 渲染层能设的动作。**六项,一个都不能多** —— 见文件头那条。 */
export const TODO_CMDS = ['pick', 'reword', 'edit', 'squash', 'fixup', 'drop'] as const
export type TodoCmd = (typeof TODO_CMDS)[number]

/** 一条 todo 在盘上的样子。`rest` 是 oid 后面那一截(通常是标题),**原样带回去**。 */
interface RawTodo {
  cmd: string
  oid: string
  rest: string
}

/**
 * 解析 todo 文件。
 *
 * ⚠️ 注释行(`#` 开头)和空行**不进列表,但也不保留** —— 我们重写整个文件时只写指令行。
 * git 自己也是这么干的(`--edit-todo` 存盘后注释就没了),而那些注释是 git 每次生成 todo 时
 * 现加的帮助文本,不是用户内容。
 */
export function parseTodoFile(text: string): { items: RawTodo[]; unsupported: string[] } {
  const items: RawTodo[] = []
  const unsupported: string[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    // ⚠️ 单字母简写(`p` / `r` / `f` …)也要认:别人在终端里编辑过的 todo 里全是简写,
    //    只认全写的话我们会把整份 todo 判成"不支持",而它其实完全正常。
    const m = /^(\S+)\s+(\S+)(.*)$/.exec(t)
    if (!m) {
      unsupported.push(t)
      continue
    }
    const cmd = expandCmd(m[1])
    if (!cmd) {
      unsupported.push(t)
      continue
    }
    items.push({ cmd, oid: m[2], rest: m[3] })
  }
  return { items, unsupported }
}

/** 简写 → 全写;不是白名单里的东西给 null。 */
function expandCmd(raw: string): TodoCmd | null {
  const short: Record<string, TodoCmd> = { p: 'pick', r: 'reword', e: 'edit', s: 'squash', f: 'fixup', d: 'drop' }
  const lower = raw.toLowerCase()
  if (short[lower]) return short[lower]
  return (TODO_CMDS as readonly string[]).includes(lower) ? (lower as TodoCmd) : null
}

export interface TodoEdit {
  oid: string
  cmd: TodoCmd
}

/**
 * 把新的 todo 写回盘上。
 *
 * `next` 是**完整的新列表**(顺序就是执行顺序)。校验:
 *  · 必须正停在一次 rebase 中间(有 `rebase-merge/git-rebase-todo`);
 *  · 现有 todo 里不能有非白名单命令(有就整个拒绝,见文件头);
 *  · `next` 里的每个 oid 都必须在现有 todo 里,且不重复;
 *  · `next` 不能是空的 —— 那等于"把剩下的全丢掉",而那件事有专门的说法(`!` 里的放弃/退出),
 *    从这条路做只会让人以为自己只是清了个列表。
 *
 * ⚠️ **不校验"一个都不能少"**:少了就是 drop 掉那几条,那是合法且常用的编辑。但正因为它
 * 合法,界面那边必须把"这一条会被丢掉"画出来 —— 静默少一条提交是这套东西最坏的失效。
 */
export async function writeRebaseTodo(gitDir: string, next: readonly TodoEdit[]): Promise<GitOpResult> {
  const path = join(gitDir, 'rebase-merge', 'git-rebase-todo')
  const raw = await gitReadFile(path)
  if (raw === null) {
    return { ok: false, error: '现在没有正在进行的交互式 rebase(读不到 git-rebase-todo)。', kind: 'nothing-to-do' }
  }
  const { items, unsupported } = parseTodoFile(raw)
  if (unsupported.length) {
    return {
      ok: false,
      // 说出**是哪一条** —— 光说"有不支持的命令"没法让人判断下一步。
      error: `这份 todo 里有这里不支持的指令,整个不给编辑(去终端 \`git rebase --edit-todo\`):${unsupported
        .slice(0, 3)
        .join(' / ')}`,
      kind: 'other'
    }
  }
  if (!next.length) return { ok: false, error: '新的 todo 是空的 —— 要放弃这次 rebase 请用 ! 菜单里的「放弃」。', kind: 'other' }

  const have = new Map(items.map((i) => [i.oid, i]))
  const seen = new Set<string>()
  const lines: string[] = []
  for (const e of next) {
    const cur = have.get(e.oid)
    if (!cur) return { ok: false, error: `todo 里没有这条提交(${e.oid.slice(0, 7)})—— 列表可能旧了,按 g 刷新后重来。`, kind: 'other' }
    if (seen.has(e.oid)) return { ok: false, error: `同一条提交出现了两次(${e.oid.slice(0, 7)})。`, kind: 'other' }
    if (!(TODO_CMDS as readonly string[]).includes(e.cmd)) return { ok: false, error: `不认识的动作:${e.cmd}`, kind: 'other' }
    seen.add(e.oid)
    // `drop` 就是把这一行去掉。写成 `drop <oid>` 也行(git 认),但去掉更干净:
    // 留着的话 `rebase.missingCommitsCheck` 那套提示会对不上号。
    if (e.cmd === 'drop') continue
    lines.push(`${e.cmd} ${e.oid}${cur.rest}`)
  }
  if (!lines.length) return { ok: false, error: '这样会把剩下的提交全部丢掉 —— 要放弃整次 rebase 请用 ! 菜单里的「放弃」。', kind: 'other' }

  // ⚠️ **原子写**(写临时文件 + rename),不是裸 `writeFileSync`。这条仓库规矩在这里格外对:
  //    裸写会**先把文件截断**,进程在那一瞬间死掉就留下一份半截的 todo —— 而 git 会照着它
  //    继续跑。半份 todo 的后果是"少执行了几条提交",而且看起来像是 rebase 正常结束了。
  // ⚠️ 末尾那个换行不能省:git 按行读,最后一行没有换行时**某些版本会漏掉它** ——
  //    表现是最后一条提交凭空消失,而且不报错。
  if (!(await gitWriteFile(path, lines.join('\n') + '\n'))) {
    return { ok: false, error: '写不进 todo(盘上那个文件动不了)。', kind: 'other' }
  }
  return { ok: true, error: '' }
}

/** 给 IPC 用的薄壳:从项目目录找到 gitDir 再写。 */
export async function rebaseTodoFor(projectDir: string | null, next: readonly TodoEdit[]): Promise<GitOpResult> {
  if (!projectDir) return { ok: false, error: '不知道是哪个项目。' }
  const layout = await repoLayout(projectDir)
  if (!layout) return { ok: false, error: '这个项目不是 git 仓库。' }
  // ⚠️ **per-worktree 的 gitDir**,不是 commonDir —— 中间态那些文件住在各自 worktree 里
  //    (同 readSequencer 那条:读错的话在 linked worktree 里会说"没有正在进行的 rebase")。
  return writeRebaseTodo(layout.gitDir, next)
}
