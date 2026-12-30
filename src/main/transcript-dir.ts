// ─────────────────────────────────────────────────────────────────────────────
// 「一个项目的会话记录躺在哪」+「有几段」—— 控制面和执行节点**共用的同一份**。 (§5.6 / B4.5)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这两个函数本来长在 `transcript.ts` 里(它现在从这儿重新导出,调用点一行没改)。搬出来的
// 唯一理由是**节点侧也要用它**:`node/rpc.ts` 的 `sessions.count` 得在 VM 里数同一种文件,
// 而 `transcript.ts` 一路 import 到 `./images`(Electron 的 app.getPath)—— 那个进不了节点 bundle。
//
// ⚠️ 纪律照 rpc.ts 顶注第 3 条:节点侧**不许**自己再写一遍 slug 算法。它只有两行,正因为
//    只有两行才会被人顺手抄一份 —— 而两份分叉的表现是「同一个项目,电脑上说 231 段、
//    手机上说 0 段」,且没有任何报错。所以这里是唯一的一份,两边都 import 它。
//
// 本文件只许依赖 node:fs / node:os / node:path(节点 bundle 里能有的东西)。

import { existsSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/** 会话 id 是 uuid 形状;这道判据同时挡掉用 id 做路径穿越。 */
export const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

/**
 * Selena 自己持有的 Claude Code 配置目录(设计文档 §3.P2)——有
 * `CLAUDE_CONFIG_DIR` 就用它,没有就退回系统默认的 `homedir()/.claude`。
 *
 * `CLAUDE_CONFIG_DIR` 只在 mac 主进程设过(`claude-auth.ts` 的 `initClaudeConfigDir`,
 * 在 `index.ts` 启动早期调一次,钉死成 `userData/claude-home`);colima 执行节点从不设它
 * ——`headless-query-driver.ts` 自己组 env,VM 有它自己独立的 `~/.claude`。所以这个函数
 * 在两侧天然给出不同答案,不用传参区分「这是哪台机器」。
 *
 * ⚠️ 实测(`e2e/claude-config-dir-probe.mjs`,CLI 2.1.220):设了 `CLAUDE_CONFIG_DIR` 之后,
 * 凭据解析、会话记录落点**完全跟着它走,不回落 HOME/.claude**——不是"镜像两份",是整个
 * 家目录概念的搬家:`.credentials.json` / `.claude.json` / `projects/` / `history.jsonl`
 * 都直接躺在这个目录**里面**(不是它的父目录)。
 *
 * ⚠️ 只读 env,不依赖 Electron ——这份要进节点 bundle(见文件头)。
 */
export function claudeHomeDir(): string {
  return process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude')
}

/**
 * CLI 在这台机器上给**当前用户**开的那个临时目录 —— `<os.tmpdir()>/claude-<uid>`。
 *
 * 会话里真会出现的落点是 Bash 后台任务的输出:
 * `<claudeTmpDir()>/<slug(cwd)>/<sessionId>/tasks/<handle>.output`。那条路径会原样出现在
 * 工具卡上(「Read b0ev4qof8.output」),点一下就是要打开它 —— 而它既不在项目里、也不在
 * `claudeHomeDir()` 里,于是在远程项目上一直是一句「这个路径在本项目里不存在」。
 *
 * ⚠️ 判据来源分两段,别混:
 *   · **实测**(2026-10-22,这台 Linux 节点):目录名就是 `claude-501`,而 `process.getuid()`
 *     正是 501,`os.tmpdir()` 是 `/tmp`(`TMPDIR` 没设);
 *   · **继承关系**(所以两侧算出来必然一致):CLI 是节点进程 fork 出来的子进程,`TMPDIR`
 *     原样继承 —— 否则这个函数会算出另一台机器/另一个会话的目录,而那是**静默**错的。
 *
 * `CLAUDE_CONFIG_DIR` 不影响它(那个搬的是家目录,不是临时目录),所以这里刻意不读那个 env。
 *
 * 没有 `getuid` 的平台(Windows)回 `null` —— 猜一个 uid 拼出来的目录只会是一条谁也不在的
 * 路径,而调用方要的是「这台机器上没有这回事」这个答案本身。
 */
export function claudeTmpDir(): string | null {
  const uid = process.getuid?.()
  return uid === undefined ? null : join(tmpdir(), `claude-${uid}`)
}

/**
 * The CLI's transcript directory for a project — `<claudeHomeDir()>/projects/<slug(cwd)>`.
 *
 * ⚠️ The slug is what the CLI derives from the **cwd** it was launched with: every
 * non-alphanumeric byte collapsed to `-`. Verified against the real tree
 * (`/Users/x/workspace/selena` → `-Users-x-workspace-selena`); e2e/cleanup.mjs derives
 * the same slug to find its own artifacts, so the two must agree. Confirmed unchanged by
 * `CLAUDE_CONFIG_DIR`(同一份探针实测过)——搬的只是根,不是算法。
 *
 * Lossy on purpose (`-` collapses `/`, `.`, `_`, …) — so it can be computed FORWARD from a
 * known cwd but never inverted. Don't try to read a project path back out of a directory name.
 *
 * ⚠️ `claudeHomeDir()` 读的是**这个进程**的 env / home。在节点侧那就是 VM 里的 home —— 这正是
 *    我们要的(远程项目的会话记录本来就在 VM 里)。别试图把宿主的 home 传进来。
 */
export function transcriptDirFor(cwd: string): string {
  return join(claudeHomeDir(), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
}

/**
 * 一个项目的「记忆」目录 —— agent 替这个项目攒的那份笔记。
 *
 * ⚠️ **全仓库唯一一处把「记忆」落到具体路径的地方**,两侧共用同一份(理由同这个文件顶注:
 *    抄第二份的表现是「电脑上看得见、手机上说没有」,且不报错)。今天的答案是 Claude Code
 *    的约定 —— 和会话记录同一个 `projects/<slug>/` 目录下的 `memory/`。以后接第二种 harness
 *    时要分叉的是**这一个函数**,不是面板、不是 IPC、也不是 wire 类型;`NotesState.dir`
 *    留的那个 `null` 档就是给"这个 harness 没有这回事"用的。
 *
 * 只回路径,不碰盘:存不存在由调用方自己 `existsSync`(节点侧和控制面本机那支各判各的机器)。
 */
export function notesDirFor(cwd: string): string {
  return join(transcriptDirFor(cwd), 'memory')
}

/**
 * How many past sessions a project really has — counts `<id>.jsonl` files, never opens one.
 *
 * Cheap on purpose (one readdir, no stat, no parse): it's called per project on every
 * phone chat-list refresh, and a real project can hold 200+ sessions. 0 when the directory
 * doesn't exist yet (a project nobody has talked in).
 */
/**
 * 这段会话的记录**在不在这个项目下**(一次 existsSync,不读内容)。
 *
 * 用处只有一个:手机端接回一段历史时手上只有 sessionId(`chat.resume-session` 的入参就这一个),
 * 而"要在哪台机器上读"取决于它属于哪个项目 —— 所以先用这条便宜的判据逐个项目问一遍。
 * 见 `session-repo.projectDirForSession`。
 */
export function sessionFileExists(cwd: string, sessionId: string): boolean {
  if (!SAFE_SESSION_ID.test(sessionId) || sessionId.includes('..')) return false
  try {
    return existsSync(join(transcriptDirFor(cwd), `${sessionId}.jsonl`))
  } catch {
    return false
  }
}

export function countProjectSessions(cwd: string): number {
  try {
    return readdirSync(transcriptDirFor(cwd)).filter(
      (f) => f.endsWith('.jsonl') && SAFE_SESSION_ID.test(f.slice(0, -6))
    ).length
  } catch {
    return 0
  }
}
