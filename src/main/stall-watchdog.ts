// ─────────────────────────────────────────────────────────────────────────────
// 常驻卡顿探测 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 背景:Electron 里窗口事件分发、输入派发、
// 回 WM 的存活探测全走主进程;主进程一旦被同步代码堵住几秒,表现就是"鼠标转圈、窗口标成
// 无响应"——而这几秒渲染层一帧不卡,没法从界面上判断是不是主进程的锅。
//
// 2026-09-29 那次排查(main-process-stalls-first-seconds)留下的诊断法是"人工定长采样":
// `SELENA_MAIN_CPUPROF=<path> SELENA_MAIN_CPUPROF_MS=<ms> <起应用>`,卡顿过后再用
// `e2e/cpuprof-top.mjs` 分析。问题是人没法预判"这一次启动会不会恰好撞上卡顿",等注意到
// 转圈,那次启动早就没开采样——10 秒以内结束的卡顿,人反应过来的时候证据已经采不到了。
//
// 这个模块把"要不要采"从人的判断挪到机器自己身上:
//  ① CPU 采样常驻、每 ROTATE_MS 滚动一次(V8 的采样器跑在独立线程,主线程同步阻塞期间照样
//     能采)。滚动用的是**重叠**的两份:先开新的、再收旧的,见 openWindow();
//  ② `perf_hooks.monitorEventLoopDelay` 同样用独立线程测事件循环延迟,不需要主线程在
//     阻塞期间执行任何 JS——主线程恢复后读一次 `histogram.max`,就是刚才那段阻塞的时长;
//  ③ 探测到超过阈值,把"当前这个滚动窗口"落盘,采样不断。
//
// 和 cpu-prof.ts 的 `SELENA_MAIN_CPUPROF` 是两件事、互斥:那个是开发时人工定长采一次,
// 这个是生产期常驻、自动判断什么时候该留证据。那边在采的时候这边直接不启动(手动诊断优先),
// 免得两份采样叠在一起互相拖慢。

import { Session, console as inspectorConsole } from 'node:inspector'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import { cpus, loadavg } from 'node:os'
import { writeFileAtomic } from './store-file'
import { addStallEvent, diagDir, type StallCause } from './stall-store'
import { peakBusyMs } from './stall-analyze'
import { join } from 'node:path'

/** 滚动窗口长度。覆盖日常反映的"几秒到 10 秒"卡顿还留足余量,又不至于让内存里攒太多样本。 */
const ROTATE_MS = 30_000
/** 多久读一次 event loop delay histogram。 */
const POLL_MS = 2_000
/** 超过这个才算"卡顿"——日常 GC 停顿、锁竞争够不到这个数,别把它们也当证据落盘。 */
const STALL_THRESHOLD_MS = 500

let session: Session | null = null
let histogram: IntervalHistogram | null = null
let rotateTimer: ReturnType<typeof setInterval> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null

export function isStallWatchdogRunning(): boolean {
  return session != null
}

/** 当前窗口的名字。`console.profile` 按名字认份,滚动时新旧两份要同时在,不能重名。 */
let windowTitle = ''
let windowSeq = 0
/** 收一份窗口时,它的 profile 交给谁。`consoleProfileFinished` 是事件,按名字对回来。 */
const onFinished = new Map<string, (profile: unknown) => void>()

/**
 * 开一个新的采样窗口,返回它的名字。
 *
 * ⚠️ 用 `console.profile` 而不是 `Profiler.start`,是为了**重叠**:V8 的采样器在"一份都没有"
 * 时会整个拆掉,下次再开要把进程里所有已编译的函数重新登记一遍 —— 在这个主进程里那是每次
 * 113–127ms 的主线程停顿,原来每 30 秒来一次。一个查卡顿的东西自己在制造卡顿。
 * `Profiler.start` 同一时刻只能有一份,没法先开后关;`console.profile` 按名字可以并存,
 * 份数从不归零,一次滚动实测 0.1–0.2ms(Electron 44)。
 *
 * 用 `node:inspector` 导出的那个 console 而不是全局的:全局的可能被包过一层,而这个只认 V8,
 * 得有一个开着 Profiler 域的 session 在才有效,结果从 `Profiler.consoleProfileFinished` 出来。
 */
function openWindow(): string {
  const title = `selena-stall-${++windowSeq}`
  inspectorConsole.profile(title)
  return title
}

/** 先开下一个窗口,再收当前这个 —— 顺序不能反,见 openWindow。 */
function rotateProfiler(onStopped?: (profile: unknown) => void): void {
  if (!session) return
  const prev = windowTitle
  windowTitle = openWindow()
  // 单纯滚动的窗口没有卡顿要记,不登记回调 = 直接丢弃,不然内存里会无限攒 profile。
  if (onStopped) onFinished.set(prev, onStopped)
  inspectorConsole.profileEnd(prev)
}

/**
 * 主线程忙到这个比例以上,才算"是我们自己把循环占住的"。
 *
 * 为什么不是 1.0:采样间隔 1ms、事件循环延迟和 profile 的时间轴是两套钟,两边对不齐是常态;
 * 而且一次卡顿里常常是"忙一下、等一下 I/O、再忙一下",中间那些 idle 把连续段切开了。
 * 为什么不更低:低于一半就说明这段时间里主线程大半时候无事可做,那它就不是被我们堵住的。
 */
const APP_BUSY_RATIO = 0.5

/** 导出只为可测 —— 这条判据搞反的话,界面会反过来诬告应用,而它看起来一切正常。 */
export function attribute(profile: unknown, stallMs: number): { cause: StallCause; busyMs: number } {
  // 只看 profile 末尾这一段:卡顿是在上一个 poll 周期里被发现的,所以它结束在 profile 的
  // 最后 POLL_MS 之内、最早不会早于那之前 stallMs。更早的忙段是别的事,不能拿来顶罪。
  const busyMs = peakBusyMs(profile, POLL_MS + stallMs)
  if (busyMs == null) return { cause: 'unknown', busyMs: 0 } // profile 读不出来,不猜
  return { cause: busyMs >= stallMs * APP_BUSY_RATIO ? 'app' : 'machine', busyMs }
}

function dumpStall(stallMs: number): void {
  rotateProfiler((profile) => {
    const id = new Date().toISOString().replace(/[:.]/g, '-')
    const fileName = `${id}.cpuprofile`
    const ok = writeFileAtomic(join(diagDir(), fileName), JSON.stringify(profile))
    const { cause, busyMs } = attribute(profile, stallMs)
    addStallEvent({
      id,
      at: new Date().toISOString(),
      stallMs,
      files: ok ? [fileName] : [],
      cause,
      busyMs,
      load1: Math.round(loadavg()[0] * 100) / 100,
      cpus: cpus().length
    })
  })
}

function poll(): void {
  if (!histogram) return
  const maxMs = histogram.max / 1e6
  histogram.reset()
  if (maxMs >= STALL_THRESHOLD_MS) dumpStall(Math.round(maxMs))
}

export function startStallWatchdog(): void {
  if (session) return
  // 手动诊断(SELENA_MAIN_CPUPROF)优先。
  if (process.env['SELENA_MAIN_CPUPROF']) return
  session = new Session()
  session.connect()
  session.post('Profiler.enable')
  session.post('Profiler.setSamplingInterval', { interval: 1000 })
  session.on('Profiler.consoleProfileFinished', ({ params }) => {
    const title = params.title ?? ''
    const cb = onFinished.get(title)
    onFinished.delete(title)
    cb?.(params.profile)
  })
  windowTitle = openWindow()

  histogram = monitorEventLoopDelay({ resolution: 20 })
  histogram.enable()

  rotateTimer = setInterval(() => rotateProfiler(), ROTATE_MS)
  rotateTimer.unref?.()
  pollTimer = setInterval(poll, POLL_MS)
  pollTimer.unref?.()
}

export function stopStallWatchdog(): void {
  if (rotateTimer) {
    clearInterval(rotateTimer)
    rotateTimer = null
  }
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (histogram) {
    histogram.disable()
    histogram = null
  }
  const s = session
  session = null
  onFinished.clear() // 关掉之后收上来的那份不要了
  if (s) {
    try {
      inspectorConsole.profileEnd(windowTitle)
    } catch {
      /* 停止失败也无所谓,进程继续跑 */
    }
    try {
      s.disconnect()
    } catch {
      /* ignore */
    }
  }
}
