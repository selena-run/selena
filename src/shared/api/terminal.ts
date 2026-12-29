// Bridge contract fragment: the `terminal` namespace of window.api. See ./index.ts.

import type { RunKind } from '../run-commands'

/**
 * pty 是**怎么**结束的。
 *
 * ⚠️ 这个字段不是锦上添花,它是「我停的」和「跑成功了」之间唯一的区别。两个独立的坑叠在
 * 一起造出了这个需求:① node-pty 在进程**被信号杀死**时 `exitCode` 常常是 0(POSIX 的
 * `WEXITSTATUS` 在 `WIFSIGNALED` 时本就无意义);② main 那边的 `kill()` 是先 dispose 监听器
 * 再杀,所以主动停止**根本不会**触发 pty 自己的 onExit。叠起来就是:用户点「停止」,界面
 * 画一个绿勾说「部署成功」。
 *
 * 所以它是 `onExit` 回调的**必填参数** —— 渲染层想只看 code 都写不出来。判成功的唯一写法是
 * `reason === 'exit' && code === 0`。
 */
export type ExitReason = 'exit' | 'signal' | 'killed'

/** 一路还活着的 pty。渲染层重载之后重建终端 tab 条,靠的就是这个。 */
export interface TermInfo {
  termId: string
  projectId: string
  /** 毫秒时间戳。 */
  startedAt: number
  /** `'shell'` 是那一路交互 shell;其余是命令按钮起的一次运行。 */
  kind: 'shell' | RunKind
  /** 命令按钮起的才有。 */
  commandId?: string
  label?: string
  /**
   * 这一路已经探到的本机监听地址(只有长跑命令会扫,见 StartSpec.watchUrl)。
   *
   * ⚠️ 它在这儿是因为 **`run:url` 那条事件补不回来**:⌘R 重载不换 webContents.id,main
   * 那张 pty 表原样活着,但新页面既不记得 termId、也收不到早就发过的事件 —— 少了这个字段,
   * 重载一次,那个正在跑的 dev server 的预览 tab 就永远回不来了。
   */
  url?: string
}

/**
 * Integrated terminal (node-pty) — a real shell in one project's dir (login shell, so
 * PATH is loaded). Devs can run `claude` for the native TUI.
 */
export interface TerminalApi {
  /** Start (or no-op if already running) the pty for `termId` at the given size.
   *  With `command`, the shell runs that command directly instead of an interactive
   *  prompt, and the pty exits when it exits (the in-app login terminal runs
   *  `claude auth login` this way).
   *  `projectId` sets the cwd AND stamps the pty as belonging to that project, so
   *  removing the project can reclaim it; omit it for terminals that belong to no
   *  project (they then run in the current project's dir and are never swept). */
  start: (termId: string, cols: number, rows: number, command?: string, projectId?: string) => void
  /** Send keystrokes / input to the pty. */
  write: (termId: string, data: string) => void
  /** Resize the pty. */
  resize: (termId: string, cols: number, rows: number) => void
  /** Kill the pty. */
  kill: (termId: string) => void
  /**
   * 这个窗口现在还活着的 pty(可按项目过滤)。
   *
   * 为什么是「列出全部」而不是「问某个 id 还活着吗」:⌘R 重载**不换 `webContents.id`**,
   * 所以 main 那张 pty 表原样活着,而新页面**不记得任何 termId** —— 逐个去问的形状方向就反了。
   * 它同时也是「移出项目」前说出"还有 2 条在跑"的依据。
   */
  list: (projectId?: string) => Promise<TermInfo[]>
  /**
   * 一路命令已经产生的输出(最后 64KB)。挂上 xterm 之前先 write 它,再接 onData。
   *
   * 少了它,重载之后一个跑了三分钟的 `package:install` 是一块黑屏加一行「运行中」——
   * 用户会去点停止再重跑。缓冲只能在 main:重载那一瞬间的输出**没人接收**
   * (Electron 对正在导航的 webContents 的 send 直接丢弃)。
   */
  replay: (termId: string) => Promise<string>
  /** Subscribe to pty output. Returns an unsubscribe fn. */
  onData: (callback: (termId: string, data: string) => void) => () => void
  /** 订阅 pty 退出。`reason` 是必填的 —— 见 {@link ExitReason},别只看 code。 */
  onExit: (callback: (termId: string, code: number, reason: ExitReason, signal: number) => void) => () => void
}
