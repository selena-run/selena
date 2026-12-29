// 计时的「自动挡」—— 补上手动计时最常漏的两个口子。MAIN PROCESS ONLY.
//
//   A. **会后接回**:会议开始会抢走当前的钟(meeting-clock 的 `planClockActions`),而它结束时
//      原先「**不**恢复之前那件事」。真实使用里这正是"忘了开"的主要来源 —— 他一天十来场会,
//      每场都把手上那件事的钟关掉一次,开完会没人记得再开。现在被抢的那件记下来,会一结束接回去。
//   B. **离开停表、回来续上**:锁屏/长时间没输入时把钟截到「最后一次输入」那一刻(离开的时间不算
//      工时),回到电脑前再接着计同一件。
//
// 两件事共用**一个**槽位 `pending`:"被打断、等着接回去的那件事"。规则只有一条 ——
// **没有钟在走 + 人在电脑前 ⇒ 接回 `pending`**。于是"离开期间开了场会"这类组合不用单独写:
// 会开着时有钟在走(会议的),什么都不做;会结束了人还没回来,也什么都不做;人回来了才接。
//
// 刻意的取舍:
//  * **会议的钟不受 B 影响**。去会议室时电脑多半是锁着的,那段恰恰是在开会。
//  * **人手动动过钟,槽位就作废**(见 `planStep` 第 1 支)。手动的选择永远比我们的猜测优先。
//  * 槽位只在内存里,**app 重启就丢**。重启时开着的钟本来就会被 `reconcileDanglingClock` 收掉,
//    重启后再"自作主张"开一个钟,比不开更难解释;代价是开会/离开期间重启过的那次接不回来。
//  * 接回超过 `MAX_RESUME_AGE_MS` 就放弃:隔夜回来接着计昨天那件,多半是错的。

import { powerMonitor } from 'electron'
import { isCalendarTask } from '../shared/butler'
import { clockOrigin, type ClockEntry, type ClockOrigin, type OrgTask } from '../shared/tasks'
import { notifyEvent } from './notify-event'
import { clockIn, clockOut, getSnapshot } from './tasks'

/** 锁着屏超过这么久 ⇒ 算离开。短于它(去倒杯水)不切钟,免得工时被切成一地碎片。 */
export const AWAY_LOCKED_S = 5 * 60
/**
 * 没锁屏、但这么久没碰键鼠 ⇒ 算离开。比锁屏的阈值长得多:看文档、盯着 agent 跑一段,
 * 十来分钟不碰键盘是正常的工作状态,误停比漏停更讨厌(误停之后要他自己补回来)。
 */
export const AWAY_IDLE_S = 15 * 60
/** 回来的判据:没锁屏,且最近这么久内有过输入。介于「回来」和「离开」之间的是 'unclear',什么都不做。 */
export const HERE_IDLE_S = 60
/** 被打断超过这么久就不接了(午饭 + 一下午会还够,隔夜不够)。 */
export const MAX_RESUME_AGE_MS = 4 * 3600_000

export type Presence = 'here' | 'away' | 'unclear'

/** 纯函数。`state` 是 `powerMonitor.getSystemIdleState()` 的值('active' | 'idle' | 'locked' | 'unknown')。 */
export function presenceOf(idleSeconds: number, state: string): Presence {
  if (state === 'locked') return idleSeconds >= AWAY_LOCKED_S ? 'away' : 'unclear'
  if (idleSeconds >= AWAY_IDLE_S) return 'away'
  return idleSeconds < HERE_IDLE_S ? 'here' : 'unclear'
}

export interface Interrupted {
  taskId: string
  /** 被打断的时刻(ms)。离开 = 最后一次输入那一刻;会议 = 会议抢钟那一刻。 */
  at: number
  reason: 'meeting' | 'away'
  /**
   * 被打断那段是谁开的(`clockOrigin` 归一过)。接回时原样带上:接回的是他当初开的那件,
   * 不是我们新猜的 —— 记成 manual 会让 inferred 的钟接回后不再被探测纠正,反过来记成
   * inferred 又会让人开的钟在会后重新开始探测(D6)。
   */
  origin: ClockOrigin
}

export type Step =
  | { kind: 'none' }
  | { kind: 'drop' }
  | { kind: 'pause'; taskId: string; awaySince: number }
  | { kind: 'resume'; taskId: string }

export interface StepInput {
  tasks: readonly OrgTask[]
  clocks: readonly ClockEntry[]
  activeStates: ReadonlySet<string>
  pending: Interrupted | null
  now: number
  idleSeconds: number
  presence: Presence
}

/** 这一跳该做什么。纯函数,不碰引擎、不看时钟。 */
export function planStep(i: StepInput): Step {
  const running = i.clocks.find((c) => c.end === null)
  if (running) {
    const task = i.tasks.find((t) => t.id === running.taskId)
    // 会议的钟:B 不管它(人在会议室,电脑锁着是正常的);槽位留着,等会开完。
    if (isCalendarTask(task)) return { kind: 'none' }
    if (i.presence === 'away') return { kind: 'pause', taskId: running.taskId, awaySince: i.now - i.idleSeconds * 1000 }
    // 有一个非会议的钟在走,而槽位还在 ⇒ 他自己开过钟了(哪怕开的正是同一件),槽位作废。
    return i.pending ? { kind: 'drop' } : { kind: 'none' }
  }
  const p = i.pending
  if (!p) return { kind: 'none' }
  if (i.now - p.at > MAX_RESUME_AGE_MS) return { kind: 'drop' }
  const task = i.tasks.find((t) => t.id === p.taskId)
  if (!task || task.deletedAt || !i.activeStates.has(task.state)) return { kind: 'drop' }
  return i.presence === 'here' ? { kind: 'resume', taskId: p.taskId } : { kind: 'none' }
}

let pending: Interrupted | null = null

/**
 * 手里有没有等着接回的那件(只读)。P5 实时开钟(activity-autoclock.ts)看它让路:会后接回 / 离开
 * 回来续上由这里负责,它知道人被打断之前在做什么,比按项目绑定猜的更准。
 */
export function hasPendingResume(): boolean {
  return pending !== null
}

/** 测试用。 */
export function _pendingForTest(): Interrupted | null {
  return pending
}
export function _resetForTest(): void {
  pending = null
}

/**
 * 会议要抢钟了 —— meeting-clock.ts 在 `clockIn(会议)` **之前**调。被抢的是一件非会议的事才记;
 * 连着两场会的话被抢的是上一场会,不记,槽位里留着的仍是第一场会之前那件。
 */
export function noteMeetingPreempt(now = Date.now()): void {
  try {
    const s = getSnapshot()
    const running = s.clocks.find((c) => c.end === null)
    if (!running) return
    if (isCalendarTask(s.tasks.find((t) => t.id === running.taskId))) return
    pending = { taskId: running.taskId, at: now, reason: 'meeting', origin: clockOrigin(running) }
  } catch {
    /* 记不下来顶多接不回,不该挡住会议计时 */
  }
}

function readPresence(): { idleSeconds: number; presence: Presence } {
  try {
    const idleSeconds = powerMonitor.getSystemIdleTime()
    return { idleSeconds, presence: presenceOf(idleSeconds, powerMonitor.getSystemIdleState(AWAY_LOCKED_S)) }
  } catch {
    // 读不到 ⇒ 不知道,什么都不做(既不停也不接)。
    return { idleSeconds: 0, presence: 'unclear' }
  }
}

function fmtMinutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000))
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`
}

/** 跑一跳。到点提醒的 tick(45s)和会议计时的 tick(会一结束)都会调。**永不抛**。 */
export function tickClockAutopilot(now = Date.now()): void {
  try {
    const s = getSnapshot()
    const { idleSeconds, presence } = readPresence()
    const step = planStep({
      tasks: s.tasks,
      clocks: s.clocks,
      activeStates: new Set(s.workflow.active),
      pending,
      now,
      idleSeconds,
      presence
    })
    if (step.kind === 'drop') {
      pending = null
    } else if (step.kind === 'pause') {
      const entry = clockOut(step.taskId, { minutesAgo: (now - step.awaySince) / 60_000 })
      if (!entry) return
      pending = { taskId: step.taskId, at: Date.parse(entry.end as string), reason: 'away', origin: clockOrigin(entry) }
      console.log(`[clock:auto] away → paused ${step.taskId} at ${entry.end}`)
    } else if (step.kind === 'resume') {
      const p = pending as Interrupted
      pending = null
      if (!clockIn(step.taskId, { origin: p.origin })) return
      const title = s.tasks.find((t) => t.id === step.taskId)?.title ?? ''
      console.log(`[clock:auto] ${p.reason} over → resumed ${step.taskId}`)
      notifyEvent({
        key: `clock-resume:${step.taskId}:${now}`,
        level: 'info',
        title: `接着计时:${title}`,
        body:
          p.reason === 'meeting'
            ? '会开完了,接回会前在做的这件。不是这件的话在待办里停掉或换一件。'
            : `离开的 ${fmtMinutes(now - p.at)}没算进去。不是这件的话在待办里停掉或换一件。`,
        target: { kind: 'tasks', taskId: step.taskId }
      })
    }
  } catch {
    /* 自动挡失败绝不影响 app;下一跳再来 */
  }
}
