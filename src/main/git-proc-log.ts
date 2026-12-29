// ─────────────────────────────────────────────────────────────────────────────
// git 命令日志 —— magit 的 `$`(process buffer)。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 每一条真正跑过的 git:参数原文、退出码、耗时、喂进去的补丁头部。用户是工程师,
// 要看的正是命令、路径、行号;它也是 hunk 暂存出问题时**唯一有用的物证** —— 补丁长什么样、git 到底怎么回的。
//
// 挂在 {@link ./git-run} 那个唯一的咽喉上,所以不存在"某条命令忘了记"。
//
// ## 为什么不并进 log-bus
//
// log-bus 接管 console,是**全应用**的诊断流:内存环 3000 条 + 盘上 4 MB JSONL,「重启后还
// 查得到」是它的核心性质。而 git 命令跟着 fs-watch tick 走 —— AI 连着改文件时一秒好几跳,
// 一次刷新 4~6 条命令,四个常驻项目面板 ⇒ 每秒几十条。并进去会:
//   ① 一分钟内把那 3000 条环冲干净(IM、会议室插件、崩溃的线索全被挤掉);
//   ② 几分钟内滚完盘上那 4 MB,「重启后还查得到」直接作废。
// 这正是 log-bus 文件头③那条「日志器必须没有能力搞垮磁盘」的同一形状,只是这次撑爆的是
// **别人的**日志。
//
// **但留一条桥**:失败的 / 联网的 / 写操作会额外打一行 `console.warn` 走 log-bus 落盘 ——
// 于是"出过什么错"重启后仍然查得到,而海量成功的读操作只活在这个内存环里。
//
// ## 不落盘
//
// 刻意的。这条流的用途是"刚才那下发生了什么",不是审计;而它的量级(每秒几十条)决定了
// 落盘就得有滚存策略、就得占磁盘 —— 为一个平时关着的面板付那个代价不值。

import { redactArgv, redactSecrets } from './git-redact'
import type { GitProcEntry, GitProcPage } from '../shared/git-proc'

/**
 * 环的容量,**条数与字节双上限**。
 *
 * 只有条数上限挡不住:一条 `apply` 的补丁头部能有 8 KB,而一次 `log` 的 stdout 头部 4 KB ——
 * 500 条全是那种就是 6 MB 常驻内存。字节上限是真正的那道闸。
 */
const RING_CAP = 500
const RING_MAX_BYTES = 2 * 1024 * 1024

/** 正文只留头部。⚠️ 同时**总是**记完整字节数 —— 见 {@link GitProcEntry} 上的注释。 */
const OUT_HEAD = 4000
const STDIN_HEAD = 8000

const MAX_LIMIT = 2000
const DEFAULT_LIMIT = 300

let ring: GitProcEntry[] = []
let bytes = 0
let seq = 0

/** 一条记录占多少字节(粗算,只数会长的那几格)。 */
function sizeOf(e: GitProcEntry): number {
  return e.argv.join(' ').length + e.stdoutHead.length + e.stderrHead.length + (e.stdinHead?.length ?? 0) + 200
}

export interface NoteGitProcInput {
  /** 触发它的 IPC 通道('git:status' / 'git:apply-selection' …)。 */
  channel: string
  /** 一次**逻辑操作**的分组 id —— 一次 repo-state 刷新是好几条命令,`$` 里要能折起来。 */
  opId: string
  projectId: string
  /** 仓库根的**绝对路径**。刻意不脱敏 —— 本地路径正是要给他看的。 */
  cwd: string
  argv: readonly string[]
  envKind: string
  /** ⚠️ 这次**真用的**那个上限,不是常量。classifyNet 已经为"两处各写一遍"栽过一次。 */
  timeoutMs: number
  ms: number
  code: number | null
  signal: string | null
  timedOut: boolean
  bufferOverflow: boolean
  stdout: string
  stderr: string
  stdin?: string
}

/** 记一条。**永不抛** —— 一个日志器不该有能力让它记录的操作失败。 */
export function noteGitProc(input: NoteGitProcInput): void {
  try {
    const a = redactArgv(input.argv)
    const so = redactSecrets(input.stdout.slice(0, OUT_HEAD))
    const se = redactSecrets(input.stderr.slice(0, OUT_HEAD))
    const si = input.stdin === undefined ? undefined : redactSecrets(input.stdin.slice(0, STDIN_HEAD))
    const entry: GitProcEntry = {
      seq: ++seq,
      at: Date.now(),
      channel: input.channel,
      opId: input.opId,
      projectId: input.projectId,
      cwd: input.cwd,
      argv: a.argv,
      envKind: input.envKind,
      timeoutMs: input.timeoutMs,
      ms: input.ms,
      code: input.code,
      signal: input.signal,
      timedOut: input.timedOut,
      bufferOverflow: input.bufferOverflow,
      stdoutBytes: input.stdout.length,
      stdoutHead: so.text,
      stderrBytes: input.stderr.length,
      stderrHead: se.text,
      ...(input.stdin === undefined ? {} : { stdinBytes: input.stdin.length, stdinHead: si?.text ?? '' }),
      redacted: a.redacted || so.redacted || se.redacted || (si?.redacted ?? false)
    }
    ring.push(entry)
    bytes += sizeOf(entry)
    // 两道上限各自逐出最旧的,直到都满足。
    while (ring.length > RING_CAP || (bytes > RING_MAX_BYTES && ring.length > 1)) {
      const gone = ring.shift()
      if (!gone) break
      bytes -= sizeOf(gone)
    }
  } catch {
    /* 记日志失败绝不能变成一次新的异常 */
  }
}

/**
 * 取一页。契约**逐字照抄** `listLogs`(log-bus.ts)—— 包括那条 `truncated`:
 * 「只显示最近 N 条」和「一共就这么多」长得一模一样,而把后者读成前者是这里唯一会骗人的地方。
 */
export function listGitProc(opts: { since?: number; limit?: number; projectId?: string } = {}): GitProcPage {
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT))
  const latest = seq
  let items = ring
  if (typeof opts.since === 'number' && Number.isFinite(opts.since)) items = items.filter((e) => e.seq > opts.since!)
  if (opts.projectId) items = items.filter((e) => e.projectId === opts.projectId)
  return { entries: items.slice(-limit), latest, truncated: items.length > limit }
}

/** 单测用 —— 生产里这是进程级单例。 */
export function __resetGitProcForTest(): void {
  ring = []
  bytes = 0
  seq = 0
}
