// 插件起的子进程:宿主登记、主进程兜底回收。
//
// 为什么要有(第 4 期前置 spike,e2e/labs/_plugin-subprocess-spike-probe.mjs,Linux + mac 实测):
// 插件在宿主里直接用 node:child_process。宿主一退(关 / 开任何一个插件都会整个重启宿主、宿主崩溃、
// app 退出),只要插件没在 deactivate 里自己收,子进程就成孤儿一直活着 —— detached 的、没 detached 的都一样
// (mac 上没有「父进程死了子进程跟着死」的机制)。还有一种插件自己收不了的:activate 超时的插件不进
// 「已加载」,deactivate 根本不会被叫,它起的东西全成孤儿(mac 上 `emulator -version` 一条就 11 秒)。
//
// 做法:宿主进程把 child_process 的 spawn / exec / execFile / fork 包一层,起一个就报一个 pid(归到插件),
// 退一个就销一个;主进程在宿主退出之后把账上还剩的统统收掉。顺序是故意的:deactivate 先有机会
// 体面地关(比如 `adb emu kill`),回收只管它没管到的。
//
// 收得到的:插件直接起的那一个进程;`detached: true` 起的,整个进程组。
// 收不到的:不 detached 的进程再起的孙进程(`exec('a | b')` 里 shell 底下那些)—— 要整棵收,插件自己
// 用 detached。`util.promisify(exec)` 走的是 Node 内部的 exec,不经过这层包装,登记不到(它是等结束的
// 短命令,成孤儿的机会很小)。
//
// ⚠️ 这个文件宿主和主进程两侧都 import:只许用 node 内置模块(见 host-runtime.ts 文件头)。

import type * as ChildProcessModule from 'node:child_process'

export interface ChildNote {
  pid: number
  /** 起的时候 `detached: true` —— 它自己是进程组长,回收时按组杀。 */
  group: boolean
  /** 从调用栈归到哪个插件;归不上是 null(照样回收)。 */
  plugin: string | null
}

const WRAPPED = ['spawn', 'exec', 'execFile', 'fork'] as const
const MARK = Symbol.for('selena.plugin-host.childTracked')

/**
 * 宿主进程启动时调一次(在任何插件 require 之前)。重复调用不会包两层。
 * `attribute` 用宿主现成的「按调用栈找插件目录」(host-runtime 的 `attribute`)。
 */
export function trackChildren(
  cp: typeof ChildProcessModule,
  hooks: { onSpawn(n: ChildNote): void; onExit(pid: number): void; attribute(stack: string | undefined): string | null }
): void {
  const mod = cp as unknown as Record<string, unknown> & { [MARK]?: true }
  if (mod[MARK]) return
  mod[MARK] = true
  for (const name of WRAPPED) {
    const orig = mod[name] as (...a: unknown[]) => ChildProcessModule.ChildProcess
    const wrapped = function (this: unknown, ...args: unknown[]): ChildProcessModule.ChildProcess {
      const child = orig.apply(this, args)
      const pid = child.pid
      // spawn 失败(ENOENT 之类)时 pid 是 undefined,随后只会来 'error',没有要收的东西。
      if (typeof pid === 'number') {
        const opts = args.find((a): a is { detached?: unknown } => !!a && typeof a === 'object' && !Array.isArray(a))
        hooks.onSpawn({
          pid,
          group: process.platform !== 'win32' && opts?.detached === true,
          plugin: hooks.attribute(new Error().stack)
        })
        child.once('exit', () => hooks.onExit(pid))
      }
      return child
    }
    // 带上原函数身上的东西(exec / execFile 的 util.promisify.custom),promisify 出来的形状不变。
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(orig))
    mod[name] = wrapped
  }
}

type KillFn = (pid: number, signal?: NodeJS.Signals | 0) => unknown

/** SIGTERM 之后等多久补 SIGKILL。app 退出时进程先没了,补刀不会发生 —— 那时只有 SIGTERM。 */
export const REAP_GRACE_MS = 2_000

/**
 * 宿主退出后,主进程收掉账上还活着的子进程。返回**真的还活着、发了信号的**那些(给日志用)。
 * `kill` 可换(单测);缺省是 process.kill。
 */
export function reapChildren(kids: ChildNote[], kill: KillFn = process.kill.bind(process), graceMs = REAP_GRACE_MS): ChildNote[] {
  const target = (k: ChildNote): number => (k.group ? -k.pid : k.pid)
  const live = kids.filter((k) => {
    try {
      kill(target(k), 0)
      return true
    } catch {
      return false
    }
  })
  for (const k of live) {
    try {
      kill(target(k), 'SIGTERM')
    } catch {
      /* 刚好自己退了 */
    }
  }
  if (live.length) {
    const t = setTimeout(() => {
      for (const k of live) {
        try {
          kill(target(k), 0)
          kill(target(k), 'SIGKILL')
        } catch {
          /* 已经退了 */
        }
      }
    }, graceMs)
    t.unref?.()
  }
  return live
}
