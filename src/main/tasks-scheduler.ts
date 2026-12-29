// Reminder scheduler for the task manager — MAIN PROCESS ONLY. The app had no
// scheduler; this is a lightweight coarse-grained tick (there's no persistent job
// queue — that's future work). It (1) advances the clock heartbeat so a dangling
// clock caps correctly after a restart, and (2) fires a reminder the moment a task's
// scheduled/deadline time passes, exactly once (edge-triggered on the window between
// ticks, so startup doesn't backfire every overdue task).
//
// 提醒有两条通道,刻意分工(BUTLER-BACKLOG G2):
//   * 系统通知 —— app 在后台/没在看时的那一声。
//   * 应用内 🔔 —— 走 butler 的 `emitNotice`,**以秘书的身份说话**(是她在提醒你,不是"系统"
//     在报警)。渲染层收到 butler 'notice' 事件就进通知,所以这里发一条、那边就一条;
//     `emitDue` 的 task 事件只用来驱动 UI(不再在 App.tsx 里额外 pushNotice,否则同一件事两条)。

import { notifyEvent } from './notify-event'
import { DEFAULT_PROFILE, isCalendarTask } from '../shared/butler'
import { isTrashedTask } from '../shared/tasks'
import { isPinnedTask } from '../shared/task-capacity'
import { dueAlert } from './attention-plan'
import { getSnapshot as getButler } from './butler'
import { noteTaskDue } from './butler-attention'
import { emitDue, getSnapshot, heartbeat } from './tasks'
import { tickClockAutopilot } from './clock-autopilot'
import { tickMs } from './test-clock'

/**
 * 扫一遍到期。e2e 档缩到 1.5s(见 test-clock.ts)—— 那条「到点提醒只有一条」的用例此前要
 * 等两个真实 tick(95 秒),于是长期挂在 `--slow` 后面、几乎从不跑;而它守的正是重复通知这类
 * 最烦人的回归。缩了之后它回到默认套件里,天天有人守。默认值由本文件的单测钉住。
 */
const TICK_MS = tickMs(45_000, 1_500)
let timer: ReturnType<typeof setInterval> | null = null
let lastTick = 0

/**
 * 发这一声。`src` 是「需要你关注」里对应那条的 id(由下面的 `dueAlert` 现算,和 `noteTaskDue`
 * 登记的是同一个 id)—— 有了它,你把这件事办掉之后 🔔 角标会自己减一,不必再回来点掉这条通知。
 * 它同时就是这次事件的 `key`:🔔 那条和系统横幅从此认得对方,点掉一个另一个跟着暗。
 *
 * 横幅点开落在**待办视图并选中这一条**:提醒说的是"这件事到点了",而能对它做点什么(改期、
 * 开始计时、打勾)的地方只有那儿。
 */
function fire(title: string, which: 'scheduled' | 'deadline', src: string, taskId: string): void {
  const label = which === 'deadline' ? '截止时间到了' : '到点了'
  const name = getButler().profile?.name?.trim() || DEFAULT_PROFILE.name
  notifyEvent({
    key: src,
    // `src` 真的是一条 attention 条目的 id(`noteTaskDue` 登记的那条),所以这里填 true。
    attentionItem: true,
    title: `${label}:${title}`,
    body: `${name}提醒你一声。`,
    target: { kind: 'tasks', taskId }
  })
}

/**
 * 一跳。**永不抛**(设计文档 P1-2)。
 *
 * 为什么这层包装是必需的:定时器回调里抛出的异常没人接 → uncaughtException →
 * `app.exit(1)`。也就是说在此之前,任何一条待办的数据把 `fire`/`noteTaskDue` 弄崩,
 * 代价都是**整个应用当场退出**(还会顺带撞上落盘的截断窗口,见 P0-2)。
 *
 * 两层:外层保住 app;内层**逐条待办**隔离 —— 一条坏数据不该让后面所有人的提醒都不响。
 */
function tick(): void {
  try {
    heartbeat()
  } catch {
    /* 心跳失败不该挡住提醒 */
  }
  // 离开停表 / 回来续上 / 会后接回(见 clock-autopilot.ts)。它自己永不抛。
  tickClockAutopilot()
  const now = Date.now()
  const prev = lastTick || now
  lastTick = now
  let s: ReturnType<typeof getSnapshot>
  try {
    s = getSnapshot()
  } catch {
    return // 读不到快照这一跳就跳过,下一跳再来
  }
  const active = new Set(s.workflow.active)
  for (const t of s.tasks) {
    // 回收站里的 state 还是 TODO(软删除只盖一个 deletedAt)—— 只看 state 的话,删掉的事到点照样喊。
    if (!active.has(t.state) || isTrashedTask(t)) continue
    // 计划时间到点只给**钉住的**提醒(设计文档 §7.1 第 7 条)。
    // 理由:未钉住的钟点是 AI 排期 / 「重排」现算出来的建议,随时会被挪,不是"这一刻必须做";
    // 照旧到点就喊,一天会被一串"建议时刻"轮番打扰。日历来源的(时间归外部日历管)和重复的(规则管
    // 日期)本来就不归 AI 排期管,等同钉住,照旧提醒。
    // 后果(已知、接受):现有那些带钟点、没钉住的待办,从此不再到点提醒。
    // `deadline` 不受影响 —— 截止是硬约束,不是排期的产物,有就喊。
    const remindScheduled = isPinnedTask(t) || isCalendarTask(t) || !!t.recurrence
    for (const which of ['scheduled', 'deadline'] as const) {
      if (which === 'scheduled' && !remindScheduled) continue
      const iso = t[which]
      if (!iso) continue
      const ts = Date.parse(iso)
      if (Number.isFinite(ts) && ts > prev && ts <= now) {
        try {
          // dueAlert 是纯函数(attention-plan),这里只借它算出条目 id —— 登记还是下面
          // `noteTaskDue` 干的,两边算出来的必须是同一个 id,所以刻意共用它。
          fire(t.title, which, dueAlert(t, which, ts, now).id, t.id)
          emitDue(t.id, which)
          // 顺带在秘书抽屉的「需要你关注」里留一行,直到你把它办掉或点「知道了」——
          // 上面那条 🔔 会被后面的通知盖过去,而"到期"这件事需要一个待办得掉的落点。
          // `noteTaskDue` **不会**再发通知(否则同一件事两条铃,见文件头)。
          noteTaskDue(t, which)
        } catch {
          /* 这一条提醒发不出去,别连累后面的 */
        }
      }
    }
  }
}

export function startTaskScheduler(): void {
  if (timer) return
  lastTick = Date.now() // don't backfire everything overdue at launch
  timer = setInterval(tick, TICK_MS)
}

export function stopTaskScheduler(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
