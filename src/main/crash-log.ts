// ─────────────────────────────────────────────────────────────────────────────
// 崩溃日志 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// The renderer is sandboxed, but an unhandled throw / rejection in MAIN (an IPC handler,
// an Agent SDK stream callback, an event listener) terminates Node → Electron tears down
// → the window vanishes and the GPU/network children get SIGTERM. macOS writes NO .ips
// for this (a clean-ish process exit, not a native signal crash), so the actual stack is
// easily lost in terminal scrollback. Capture it to a durable file (and stderr).
//
// ⚠️ 这个文件出过一次很贵的事故,改之前先读 P0-1 那段注释(下面 installCrashHandlers 里)。
//
// 从 index.ts 抽出来是因为**渲染层也要往这儿写**(ErrorBoundary 经 diag:renderer-error 上报),
// 而 system-ipc 不能反向 import index.ts(会成环)。

import { join } from 'path'
import { tmpdir } from 'node:os'
import { app } from 'electron'
import { appendBounded } from './logfile'
import { noteExternalLog } from './log-bus'

function crashLogPath(): string {
  try {
    return join(app.getPath('userData'), 'crash.log')
  } catch {
    // Pre-`ready`(或 userData 不可用)—— 退到系统临时目录。
    return join(tmpdir(), 'selena-crash.log')
  }
}

/** 记一条。**永不抛**。同一份 kind+detail 在 5s 内只落一条(后续折叠计数)。 */
export function logFatal(kind: string, err: unknown): void {
  const at = new Date().toISOString()
  const detail = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err)
  const entry = `\n[${at}] ${kind}\n${detail}\n`
  process.stderr.write(entry)
  // 纵深:即便再出一个谁也没想到的写放大,代价上限也是 8 MB×2 而不是整块盘。dedupeKey 用
  // kind+detail(不含时间戳 —— 否则每条都"不同",折叠永远不生效)。
  appendBounded(crashLogPath(), entry, { dedupeMs: 5_000, dedupeKey: `${kind}\n${detail}` })
  // 同一条也进「设置→日志」那条流。**不是替代 crash.log**:那份是崩溃时唯一还写得动的东西
  // (这条路要经过更多代码),两份并存是刻意的。这里只是让"进程刚才炸过一次"能在界面上看见 ——
  // 此前它只在终端和一个没人会去翻的文件里。
  noteExternalLog('error', `[crash] ${kind}: ${detail}`, 'crash')
}

/** 渲染层 ErrorBoundary 抓到的异常(经 diag:renderer-error 送过来)。 */
export function reportRendererError(area: string, detail: string): void {
  logFatal('renderer-error', new Error(`[${area}]\n${detail}`))
}

/**
 * 只有这些 reason 才算真崩溃。
 *
 * 此前 `child-process-gone` 放行了**所有**非 clean 的 reason,而我们自己每天都在杀子进程:
 * dev server 重启、pty 关闭、切项目时的 killForProject、CLI 子进程收尾 —— 于是崩溃日志里
 * 混进大量常态噪音,真崩溃反而被淹。
 */
export const REAL_CRASH_REASONS = new Set(['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure'])

/** 装上进程级兜底 + 让 stderr 不再能自爆。在 app ready 之前调一次。 */
export function installCrashHandlers(): void {
  // ⚠️ 这两行是 P0-1 的**主修法**,别删(设计文档 P0-1)。
  //
  // 2026-07-27 这个日志器把自己写成了 **25 GB**:终端一消失,logFatal 里的 `stderr.write` 就以
  // EPIPE/EIO 失败,而**未处理的流 'error' 事件 = 一次 uncaughtException** → 又调 logFatal →
  // 又写 stderr → 又失败。每一圈都在生产下一圈的输入,3780 万圈,0.92 MB/s,磁盘吃到 99%。
  //
  // `app.exit(1)` 拦不住它:实测 app.exit **不同步终结进程**(它后面那行代码照样执行),自喂的
  // error 队列比退出快。同步的「重入闸」也拦不住:重入发生在下一个 tick,闸早复位了。
  // (两条都在真 Electron 里量过:3003 条撞护栏 vs 修后 2 条。)
  //
  // 唯一有效且成本为零的是给流本身挂 error 处理器 —— 从此 stderr 写失败只是静默丢一行。刻意
  // **不**按错误码过滤:EPIPE / EBADF / 磁盘满时的 ENOSPC 是同一个形状,一行杀掉整类。
  // 取舍上也站得住:两个 sink 里 stderr 是不重要的那个,文件才是留痕的;终端都没了,往它写的
  // 便利价值恰好为零。
  process.stderr.on('error', () => {})
  process.stdout.on('error', () => {})

  process.on('uncaughtException', (err) => {
    logFatal('uncaughtException', err)
    app.exit(1)
  })
  process.on('unhandledRejection', (reason) => {
    logFatal('unhandledRejection', reason)
    app.exit(1)
  })
  app.on('child-process-gone', (_e, details) => {
    if (REAL_CRASH_REASONS.has(details.reason)) {
      logFatal(
        'child-process-gone',
        new Error(`type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`)
      )
    }
  })
}
