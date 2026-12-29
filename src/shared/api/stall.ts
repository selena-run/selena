// Bridge contract: 常驻卡顿诊断(设置→诊断→卡顿监测)。
// 机理与落盘面见 main/stall-watchdog.ts / main/stall-store.ts 文件头。

/**
 * 一次卡顿是谁的锅。
 *  · `app`     —— 主线程自己在同步地干活,把事件循环占住了。这种我们能修。
 *  · `machine` —— 主线程当时是 idle 的,操作系统没把 CPU 分给这个进程(别的程序在抢)。
 *  · `unknown` —— 老记录,或者那份 profile 读不出来。说不好就说说不好。
 * 判据与由来见 main/stall-store.ts 的 `StallCause`。
 */
export type StallCause = 'app' | 'machine' | 'unknown'

/** 一次被探测到的卡顿。 */
export interface StallEvent {
  id: string
  /** ISO 时刻。 */
  at: string
  /** 探测到的卡顿时长,毫秒(近似值)。 */
  stallMs: number
  cause: StallCause
  /** 这段时间里主线程连续忙的最长一段(毫秒)—— 上面那个结论的证据。 */
  busyMs: number
  /** 探测那一刻的 1 分钟系统负载,以及这台机器的核数。 */
  load1: number
  cpus: number
}

/** 离线分析里排进前几名的一个热点函数。 */
export interface StallHotEntry {
  /** 形如 `functionName @ file:line`。 */
  label: string
  /** 自身耗时,毫秒。 */
  ms: number
  /** 这个函数往上的调用栈,最多 6 层。 */
  stack: string[]
}

/** 一段「连续忙」的窗口。 */
export interface StallRun {
  /** 这段起点,相对 profile 开头,毫秒。 */
  startMs: number
  /** 这段连续忙了多久,毫秒。 */
  runMs: number
  hot: StallHotEntry[]
}

export interface StallApi {
  getEnabled: () => Promise<boolean>
  /** 打开会立刻起一个常驻 CPU 采样;关掉会立刻停,不等下次重启。 */
  setEnabled: (on: boolean) => Promise<void>
  /** 历史事件,最新的在前。 */
  list: () => Promise<StallEvent[]>
  /** 对某条事件的 .cpuprofile 做一次离线分析。文件已被清掉或分析失败时返回 `[]`。 */
  analyze: (id: string) => Promise<StallRun[]>
  /** 在访达/资源管理器里选中这条事件的 .cpuprofile。 */
  reveal: (id: string) => Promise<void>
  /** 清空历史事件(含盘上的 .cpuprofile)。 */
  clear: () => Promise<void>
}
