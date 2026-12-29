// 活动采样器 —— 被动记下「每一分钟在干什么」。MAIN PROCESS ONLY,只在 macOS 上跑。
//
// 方案稿:设计文档(§3.0 D6 的闸、§3.1 采样器)。
// 这一层**只记录、不开钟**:归属(分钟 → 待办)、日结对账、实时开钟都是后面几期的事,
// 它们读的就是这里写下的时间线。
//
// 每 20s 一跳,判定顺序就是方案里那条链,一步都不多走:
//   0. 人不在电脑前(或电脑锁着屏)、而手机 app 在前台 ⇒ 这一跳记「手机」(2026-11-22)。他锁着屏
//      拿手机驱动 Selena 开发的那段原来全记成「离开」,休息时间里还会被规则直接建议丢掉。
//      前台与否是手机自己报的(phone-presence.ts),不是猜的;锁屏没满 5 分钟也算 —— 锁屏这件事
//      本身就说明人不在键盘前,而手机在前台说明他在干什么。
//   1. 人不在电脑前 ⇒ 这一跳记「离开」。离开检测永远做(它防的是"忘了停",只读 powerMonitor)。
//   2. **D6 的闸**:有钟在走、且不是推断开的(人开的 / 会议开的 / P0 接回的)⇒ 归属已经由人给了,
//      记「钟」就停,**不往下探测**。
//   3. 在视频会里(日历上没有的临时会;日历会议有 meeting 钟,已经在上一步停了)⇒ 记「会」。
//      这一路由插件推(`ctx.evidence.meeting`,见 evidence-sources.ts),核心自己不问。
//      然后:电脑锁着屏 ⇒ 记「离开」(2026-12-24),不等满第 1 步的 5 分钟。排在钟和会后面,是因为
//      锁着屏开会、人开的钟在走,那两样说的才是他在干什么。
//   4. 前台是 Selena(焦点在我们的窗口上)⇒ 不看外面(D4),按注意力记项目(D1)。
//   5. 否则问插件前台是谁(能力 `foreground`,见 foreground-sources.ts):插件声明过的 IM 只记一笔 `im`
//      (内容由证据去补),浏览器记标签页(host + 标题),其他 App 记名字 + 前台窗口的标题。
//      **核心自己不往外探测** —— 没装 / 没启用这类插件,这一跳就记「没采到」(unknown)。
//      插件说前台是锁屏界面(`LOCK_SCREEN_BUNDLE`)的,同样记「离开」。
//
// 每定下一分钟,除了落盘还会交给 `onMinute` 的订阅者(P5 实时开钟就挂在这儿)。
//
// 落盘:一分钟一行,`userData/activity/YYYY-MM-DD.jsonl`(本地日期),保留 30 天。
// 只存 App 名 / bundle id / 域名 / 标题 / 项目 id —— 不存 URL 路径、不存任何正文。窗口标题里夹着的
// URL 和密钥在桥上就抹掉了(bridge.ts 的 `sanitizeForeground`)。

import { appendFile, mkdirSync, readdirSync, unlinkSync } from 'fs'
import { join } from 'path'
import { app, BrowserWindow, powerMonitor } from 'electron'
import { clockOrigin } from '../shared/tasks'
import { interactionsBetween, type Interaction } from './attention-signal'
import { presenceOf, type Presence } from './clock-autopilot'
import { externalMeeting } from './evidence-sources'
import { imAppLabel, sampleForeground, type ForegroundSample } from './foreground-sources'
import { phoneForeground } from './phone-presence'
import { currentProjectId } from './projects'
import { getSnapshot as getTasks } from './tasks'

export const SAMPLE_MS = 20_000
export const KEEP_DAYS = 30
const DIR = 'activity'
/**
 * macOS 的锁屏界面(登录窗口)。它在前台 = 屏幕锁着,不是「在用一个叫 loginwindow 的应用」。
 * 光靠 `locked()` 不够:实测 31 天的时间线里有连续 13 分钟的 loginwindow,而锁屏满 5 分钟本该
 * 已经判成离开 —— 说明那段时间 powerMonitor 没有报 `locked`(原因没查明)。所以两个判据都要。
 */
export const LOCK_SCREEN_BUNDLE = 'com.apple.loginwindow'

/** 一跳采到的东西。`k` 是种类,其余字段按种类出现;字段名短是因为一天要写上千行。 */
export type Sample =
  | { k: 'away' }
  /** 人不在电脑前、手机 app 在前台。`p` = 手机上正打开着的那段对话归哪个项目(没开对话就没有)。 */
  | { k: 'phone'; p?: string }
  | { k: 'clock'; task: string; origin: 'manual' | 'meeting' | 'inferred' }
  | { k: 'selena'; p: string }
  | { k: 'browser'; app: string; host?: string; title?: string; tab?: 'denied' | 'error' | 'unsupported' }
  /**
   * 前台是插件声明过的 IM(`ctx.evidence.imApps`)。`label` = 那条声明给的名字。
   * 0.1.3 之前写盘的是 `{ k: 'lark' }`,读盘时当成没有 label 的 `im`(activity-timeline 的 coerceMinuteLine)。
   */
  | { k: 'im'; label?: string }
  | { k: 'vc'; topic?: string }
  /** `title` = 前台窗口的标题。读不到(没授权屏幕录制)、或者标题就是应用名时没有。 */
  | { k: 'app'; app: string; bid?: string; title?: string }
  | { k: 'unknown' }

/** 落盘的一行 = 一分钟。`m` 是这一分钟的本地时间 `YYYY-MM-DDTHH:MM`。 */
export type MinuteLine = Sample & { m: string }

// ── 纯函数 ──────────────────────────────────────────────────────────────────

/**
 * Selena 里这一分钟算哪个项目(D1「按注意力」):这一分钟里最后交互过的那个;这一分钟没交互就沿用
 * 上一分钟的;都没有就退回「当前项目」。后台 agent 自己跑不在 `interactions` 里,所以天然不算。
 */
export function attendedProject(interactions: readonly Interaction[], carried: string | null, fallback: string): string {
  const last = interactions[interactions.length - 1]
  return last?.projectId ?? carried ?? fallback
}

/**
 * 一分钟里的几跳 → 这一分钟记什么。规则:**全是离开才算离开**(有一跳在就说明人在);
 * 否则取最后一跳不是离开的那一次(这一分钟最后在干的事)。
 */
export function decideMinute(samples: readonly Sample[]): Sample | null {
  if (!samples.length) return null
  for (let i = samples.length - 1; i >= 0; i--) if (samples[i].k !== 'away') return samples[i]
  return { k: 'away' }
}

/** `YYYY-MM-DDTHH:MM`(本地时间)。 */
export function minuteKey(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

// ── 一跳 ────────────────────────────────────────────────────────────────────

/** 一跳要用到的外部世界。全部可注入,单测不碰 electron / spawn / 磁盘。 */
export interface SampleDeps {
  now(): number
  presence(): Presence
  /** 电脑此刻锁着屏(不管锁了多久)。 */
  locked(): boolean
  /** 此刻有没有一台手机 app 在前台(见 phone-presence.ts)。 */
  phone(): { projectId?: string } | null
  /** 正在走的钟(没有就 null)。 */
  runningClock(): { taskId: string; origin: 'manual' | 'meeting' | 'inferred' } | null
  /** 焦点在不是在 Selena 的某个窗口上。 */
  selenaFocused(): boolean
  interactions(since: number, until: number): Interaction[]
  currentProject(): string
  /** 前台是谁(插件回答的,已消毒)。没有插件 / 插件说不上来 ⇒ null。 */
  foreground(): Promise<ForegroundSample | null>
  /** 这个 App 是不是插件声明过的 IM:是 ⇒ 显示名;不是 ⇒ null。 */
  imApp(name: string, bundleId: string): string | null
  /** 此刻在不在视频会里(真实实现:插件推来的,见 evidence-sources 的 externalMeeting)。 */
  activeMeeting(): Promise<{ topic: string } | null>
}

let carriedProject: string | null = null

/** 手机 app 在前台 ⇒ 这一跳记「手机」;不在 ⇒ null。 */
function phoneSample(d: SampleDeps): Sample | null {
  const ph = d.phone()
  if (!ph) return null
  return ph.projectId ? { k: 'phone', p: ph.projectId } : { k: 'phone' }
}

/** 采一跳。**永不抛**:任何一步出错这一跳就记 unknown。 */
export async function takeSample(d: SampleDeps): Promise<Sample> {
  try {
    const presence = d.presence()
    if (presence === 'away' || d.locked()) {
      const ph = phoneSample(d)
      if (ph) return ph
    }
    if (presence === 'away') return { k: 'away' }
    const clock = d.runningClock()
    if (clock && clock.origin !== 'inferred') return { k: 'clock', task: clock.taskId, origin: clock.origin }
    const vc = await d.activeMeeting()
    if (vc) return vc.topic ? { k: 'vc', topic: vc.topic } : { k: 'vc' }
    if (d.locked()) return { k: 'away' }
    const now = d.now()
    if (d.selenaFocused()) {
      const p = attendedProject(d.interactions(now - SAMPLE_MS, now), carriedProject, d.currentProject())
      carriedProject = p
      return { k: 'selena', p }
    }
    const front = await d.foreground()
    if (!front) return { k: 'unknown' }
    // powerMonitor 没报锁屏、但前台就是锁屏界面:和上面两处锁屏同一个判法(手机在前台就记手机)。
    if (front.bundleId === LOCK_SCREEN_BUNDLE) return phoneSample(d) ?? { k: 'away' }
    const im = d.imApp(front.app, front.bundleId ?? '')
    if (im !== null) return im ? { k: 'im', label: im } : { k: 'im' }
    if (front.tab) {
      const t = front.tab
      if (t.status === 'ok') return { k: 'browser', app: front.app, ...(t.host ? { host: t.host } : {}), ...(t.title ? { title: t.title } : {}) }
      return { k: 'browser', app: front.app, tab: t.status }
    }
    return { k: 'app', app: front.app, ...(front.bundleId ? { bid: front.bundleId } : {}), ...(front.title ? { title: front.title } : {}) }
  } catch {
    return { k: 'unknown' }
  }
}

// ── 分钟聚合 + 落盘 ─────────────────────────────────────────────────────────

let bucketKey: string | null = null
let bucket: Sample[] = []

/** 喂一跳;跨分钟时把上一分钟定下来交给 `flush`。返回被定下来的那一行(测试用)。 */
export function feed(sample: Sample, at: number, flush: (line: MinuteLine) => void): MinuteLine | null {
  const key = minuteKey(at)
  let done: MinuteLine | null = null
  if (bucketKey && key !== bucketKey) {
    const s = decideMinute(bucket)
    if (s) {
      done = { m: bucketKey, ...s }
      flush(done)
    }
    bucket = []
  }
  bucketKey = key
  bucket.push(sample)
  return done
}

export function _resetSamplerForTest(): void {
  bucketKey = null
  bucket = []
  carriedProject = null
  lastSkipLog = ''
}

function dir(): string {
  return join(app.getPath('userData'), DIR)
}

let dirReady = false
function writeLine(line: MinuteLine): void {
  try {
    if (!dirReady) {
      mkdirSync(dir(), { recursive: true })
      dirReady = true
    }
    appendFile(join(dir(), `${line.m.slice(0, 10)}.jsonl`), JSON.stringify(line) + '\n', () => undefined)
  } catch {
    /* 写不进就丢这一分钟,不影响 app */
  }
}

/** 删掉超过 `KEEP_DAYS` 天的文件。文件名就是日期,按字符串比就行。 */
export function expiredFiles(names: readonly string[], now: number, keepDays = KEEP_DAYS): string[] {
  const cutoff = minuteKey(now - keepDays * 86_400_000).slice(0, 10)
  return names.filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) < cutoff)
}

function prune(): void {
  try {
    for (const n of expiredFiles(readdirSync(dir()), Date.now())) unlinkSync(join(dir(), n))
  } catch {
    /* 目录还没建,或者删不掉:下次启动再说 */
  }
}

// ── 真实依赖 ────────────────────────────────────────────────────────────────

const realDeps: SampleDeps = {
  now: () => Date.now(),
  presence: () => {
    try {
      return presenceOf(powerMonitor.getSystemIdleTime(), powerMonitor.getSystemIdleState(300))
    } catch {
      return 'unclear'
    }
  },
  locked: () => {
    try {
      return powerMonitor.getSystemIdleState(300) === 'locked'
    } catch {
      return false
    }
  },
  phone: () => phoneForeground(),
  runningClock: () => {
    const c = getTasks().clocks.find((x) => x.end === null)
    return c ? { taskId: c.taskId, origin: clockOrigin(c) } : null
  },
  selenaFocused: () => BrowserWindow.getFocusedWindow() !== null,
  interactions: interactionsBetween,
  currentProject: currentProjectId,
  // 插件回答的(`ctx.foreground.provide`,foreground-sources.ts);超时在桥那头(FOREGROUND_TIMEOUT_MS)。
  foreground: sampleForeground,
  imApp: imAppLabel,
  // 插件推来的(`ctx.evidence.meeting`,evidence-sources.ts)。
  activeMeeting: async () => externalMeeting()
}

// ── 订阅:每定下一分钟通知一次 ────────────────────────────────────────────────

type MinuteListener = (line: MinuteLine) => void
const minuteListeners = new Set<MinuteListener>()

/** 订阅「又定下了一分钟」。返回退订函数。订阅者抛错不影响落盘和别的订阅者。 */
export function onMinute(fn: MinuteListener): () => void {
  minuteListeners.add(fn)
  return () => {
    minuteListeners.delete(fn)
  }
}

function flushLine(line: MinuteLine): void {
  writeLine(line)
  for (const fn of minuteListeners) {
    try {
      fn(line)
    } catch (e) {
      console.warn('[activity] onMinute 订阅者出错', e)
    }
  }
}

/** D6 跳过时打一行日志 —— 只在状态**变化**时打,不然 20s 一行刷屏。 */
let lastSkipLog = ''
function logTransition(s: Sample): void {
  const key = s.k === 'clock' ? `clock:${s.task}:${s.origin}` : s.k
  if (key === lastSkipLog) return
  if (s.k === 'clock') console.log(`[activity] 钟在走(${s.origin} · ${s.task})→ 跳过外部探测,只做离开检测`)
  else if (lastSkipLog.startsWith('clock:')) console.log(`[activity] 钟停了 → 恢复探测(${s.k})`)
  lastSkipLog = key
}

let timer: ReturnType<typeof setInterval> | null = null
let busy = false

async function tick(): Promise<void> {
  if (busy) return // 上一跳的 spawn 还没回来(机器很卡时),这一跳让掉
  busy = true
  try {
    const at = Date.now()
    const s = await takeSample(realDeps)
    logTransition(s)
    feed(s, at, flushLine)
  } catch {
    /* 永不抛 */
  } finally {
    busy = false
  }
}

/**
 * 启动采样。**只在 macOS 上跑**:「前台是谁」那一半现在由插件回答,但目前只有 macOS 上的插件
 * (plugins/public/foreground,靠 `lsappinfo` + AppleScript);在别的平台上跑只会产出一整天的 unknown,
 * 还白白占一个定时器。哪天有了别的平台的前台插件,再放开这道闸。
 */
export function startActivitySampler(): void {
  if (timer || process.platform !== 'darwin') return
  prune()
  timer = setInterval(() => void tick(), SAMPLE_MS)
}

export function stopActivitySampler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
