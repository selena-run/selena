// ─────────────────────────────────────────────────────────────────────────────
// 找命令行工具 / 给子进程一份够用的 PATH —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 一句话:**Electron 主进程继承的是 launchd 那份极简 PATH**(`/usr/bin:/bin:/usr/sbin:/sbin`),
// `/opt/homebrew/bin` 和 `/usr/local/bin` 都不在里面。从 Dock/Finder 起的 app 一定是这样,
// 而在终端里手敲同一条命令永远是好的(zsh 的 PATH 是全的)—— 所以这个坑只在打包后的 app 里
// 现形,本地 `npm run dev` 也照不出来。
//
// 这两件事**要分开做,少做一件就只解决一半**:
//
//   ① `resolveTool()` —— 我们够不够得到那个工具。裸 `spawn('<某 CLI>')` 会 ENOENT,
//      所以先按绝对路径找。`existsSync` 而不是 `which`:`which` 自己也得在 PATH 里,
//      而且它的答案还是那份缺了 homebrew 的 PATH,用它等于把要解决的问题当成解法。
//
//   ② `augmentedPath()` —— **那个工具自己够不够得到它要的东西**。绝对路径只解决半个问题:
//      子进程拿的是继承来的 PATH。两次实测都栽在这半边:
//        · 2026-08-25 colima:`resolveTool` 拿到了绝对路径,可 colima 自己要 spawn `limactl`,
//          报 `exec: "limactl": executable file not found in $PATH`;
//        · 2026-09-02 会议室插件:它调的 CLI 是 `#!/usr/bin/env node` 的脚本,PATH 里没有 node,
//          于是内核连脚本都没跑起来 —— `env` 往 stderr 打 37 个字节
//          `env: node: No such file or directory`、退出码 127。上层看到的是「输出不是 JSON」,
//          于是一整天五场会全部「查不到会议室」,而同一条命令在终端里一次就通。
//      **凡是 spawn brew 装的东西,env.PATH 就得走这个函数**,别再靠 `{ ...process.env }`。

import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * 除了 PATH 之外还要找的目录。**不是**魔法路径:这两个是 Homebrew 在 Apple Silicon /
 * Intel 上的标准前缀。
 */
export const EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

/**
 * 找一个可执行文件的绝对路径:先 PATH,再 Homebrew 那两个前缀。找不到回 null。
 */
export function resolveTool(name: string, opts?: { pathEnv?: string; exists?: (p: string) => boolean }): string | null {
  const exists = opts?.exists ?? existsSync
  const fromPath = (opts?.pathEnv ?? process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  for (const dir of [...fromPath, ...EXTRA_BIN_DIRS]) {
    const p = join(dir, name)
    if (exists(p)) return p
  }
  return null
}

/**
 * 子进程该拿的那份 PATH:原样的 PATH **后面**补上 homebrew 两个前缀(已经在里面的不重复加)。
 *
 * 追加而不是前置:用户 PATH 里排在前面的东西是他自己排的,我们只负责「找不到的时候还有个地方找」,
 * 不负责改优先级。去重不是洁癖 —— PATH 里同一个目录出现两次,以后排查「到底用的哪个」时
 * 会平白多一份噪声。
 */
export function augmentedPath(base?: string): string {
  const cur = (base ?? process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  const add = EXTRA_BIN_DIRS.filter((d) => !cur.includes(d))
  return [...cur, ...add].join(delimiter)
}

/**
 * **进程级**把 PATH 补齐 —— 启动早期调一次(`index.ts`,紧跟 `installLogBus`)。
 *
 * 为什么在逐个调用点用 `augmentedPath()` 之外还要这么一手:那条纪律**已经漏了三次**
 * (colima 2026-08-25、插件用的外部 CLI 2026-09-02,以及这次顺手查出来的 `claude-auth.ts`),
 * 而真正致命的是**我们根本管不到的那些 spawn**:
 *
 *   · MCP 的 stdio 服务器 —— 配置里写的是 `npx -y @foo/bar` / `uvx …`,由 SDK(其实是
 *     `claude` CLI)去 spawn;我们只递 `{command, args, env}`,`env` 里只有密钥。PATH 里
 *     没有 `/opt/homebrew/bin` 时它们**全部**起不来,报的还是各自五花八门的错。
 *   · 用户自己写的 hook 命令(`hook-shell.ts` 的 `/bin/sh -c`)—— 里面爱写什么写什么。
 *   · SDK 会话自己派生的子进程。
 *
 * 这些地方没有"调用点"可以改,唯一能拧的螺丝就是这个进程的 `process.env.PATH`。
 * 逐点的 `augmentedPath()` **仍然保留**:它有单测钉着契约,而且不依赖"启动顺序没被人挪过"——
 * 两层都在的时候第二层是幂等的(去重),不会把 PATH 越拼越长。
 *
 * 只**追加**、不前置(同 `augmentedPath` 的理由:不改用户自己排的优先级)。返回加了哪几个,
 * 空数组 = 本来就齐(在终端里起的 app 就是这样,所以这一行在开发机上通常什么都不做)。
 */
export function initToolPath(): string[] {
  const before = process.env['PATH'] ?? ''
  const after = augmentedPath(before)
  if (after === before) return []
  process.env['PATH'] = after
  return EXTRA_BIN_DIRS.filter((d) => !before.split(delimiter).includes(d))
}
