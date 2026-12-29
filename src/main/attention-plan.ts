// ─────────────────────────────────────────────────────────────────────────────
// 「需要你关注」的判定 —— 纯函数,MAIN PROCESS(只吃数据、只吐数据,可单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 定位与 butler-task-view.ts 相同:凡是"什么算需要关注"的判据都在这儿,驱动层
// (butler-attention.ts)只管定时、取数、落盘、广播。这么分是因为自动弹窗的容错度极低 ——
// 误弹一次比漏一次更招人烦 —— 所以每条判据都要能被单测钉死,而不是埋在 tick 里。
//
// 这里只放**核心自己的**几类(会议 / 待办 / 本地放着没管的活)和抑制、排序、抢屏的口径。
// 外部来源的条目由各自的生产方拼好(`*-attention.ts`,插件化后搬进插件),一律走
// `kind:'rule'` + 通用载体(`AttentionItem.actions/tone/urgency`),核心不认厂商。
//
// 核心这几类信号刻意都是**确定性**的,没有一处调模型:
//   * 会议:镜像来的会议待办自带 `scheduled`,开始前 N 分钟就是算术。
//   * 待办:到期时刻本来就在任务上。

import type { AttentionItem, AttentionOptions, AttentionState } from '../shared/butler'
import { ATTENTION_DISMISS_TTL_MS, ATTENTION_SNOOZE_MIN, isCalendarTask, isMirrorTask } from '../shared/butler'
import type { OrgTask } from '../shared/tasks'
import { formatTaskTime } from './butler-task-view'

export const MIN_MS = 60_000

/** 「N 分钟后 / 刚刚」这类相对说法(向上取整,"9分40秒后"说成 10 分钟比 9 分钟诚实)。 */
function inMinutes(ms: number): string {
  const m = Math.ceil(ms / MIN_MS)
  if (m <= 0) return '马上'
  if (m < 60) return `${m} 分钟后`
  const h = Math.floor(m / 60)
  return `${h} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}后`
}

/** 「N 分钟前」。 */
export function agoMinutes(ms: number): string {
  const m = Math.floor(ms / MIN_MS)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  return `${h} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}前`
}

// ── ① 会议要开始了 ───────────────────────────────────────────────────────────

// `meetingUrlOf` 2026-10-09 搬去了 `shared/tasks.ts` —— 手机那一屏也要用它(原来在那边另抄了
// 一份少了 `notes` 回落的正则)。这儿**原样再导出**:它的调用方和测试都写着这个路径,
// 而这个函数在语义上仍然属于"会议提醒"这件事。
import { isTrashedTask, meetingUrlOf } from '../shared/tasks'
export { meetingUrlOf }

/**
 * 会议开始前 `meetingLeadMin` 分钟内的日程待办。
 *
 * **已经开始的不报**:那一刻自动计时已经接管(meeting-clock.ts 的 20s tick),再弹一次抽屉
 * 是在你已经进会议室之后打扰你。所以窗口是 `[now, now + lead]` 而不是 `(-∞, now+lead]`。
 */
export function planMeetingAlerts(tasks: OrgTask[], activeStates: string[], now: number, opts: AttentionOptions): AttentionItem[] {
  if (opts.meetingLeadMin <= 0) return []
  const active = new Set(activeStates)
  const until = now + opts.meetingLeadMin * MIN_MS
  const out: AttentionItem[] = []
  for (const t of tasks) {
    if (!isCalendarTask(t)) continue
    // 回收站里的 state 还是 TODO —— 他自己删掉的会,不该再提醒他"快开始了"。
    if (!active.has(t.state) || isTrashedTask(t)) continue
    if (!t.scheduled) continue
    const ts = Date.parse(t.scheduled)
    if (!Number.isFinite(ts) || ts < now || ts > until) continue
    out.push(meetingAlert(t, ts, `${inMinutes(ts - now)}开始`))
  }
  return out
}

/**
 * 会议提醒的 id。**同一场会只有这一个 id**(不带时间戳):会前那条和到点那条因此是同一条,
 * 你在会前点过「知道了」,到点不会被同一场会再弹一次。
 *
 * 与待办的 `taskAlertId` 刻意不同 —— 待办的时间是可以改的,推到明天就该是新的一条;而会议的
 * 时间归源头管、我们这边改不动,所以"同一场会"就是一个稳定的身份。
 */
export function meetingAlertId(taskId: string): string {
  return `meeting:${taskId}`
}

/** 一条会议提醒(会前/到点共用,差别只在 meta)。 */
function meetingAlert(t: OrgTask, ts: number, meta: string): AttentionItem {
  const item: AttentionItem = {
    id: meetingAlertId(t.id),
    kind: 'meeting',
    title: t.title,
    meta,
    at: new Date(ts).toISOString(),
    taskId: t.id
  }
  const url = meetingUrlOf(t)
  if (url) item.url = url
  return item
}

// ── ② 待办快到期了 ───────────────────────────────────────────────────────────

/**
 * 待办**提前** N 分钟的预警。默认 `taskLeadMin = 0` 即整段关闭 —— 到期那一刻
 * tasks-scheduler 已经在提醒了(🔔 + 系统通知),它会反过来调 `noteTaskDue` 登记条目;
 * 这里只负责"想提前知道"的人。
 *
 * 排除日历来源:会议已经由 planMeetingAlerts 管,否则同一场会上下两行。
 */
export function planTaskLeadAlerts(tasks: OrgTask[], activeStates: string[], now: number, opts: AttentionOptions): AttentionItem[] {
  if (opts.taskLeadMin <= 0) return []
  const active = new Set(activeStates)
  const until = now + opts.taskLeadMin * MIN_MS
  const nowDate = new Date(now)
  const out: AttentionItem[] = []
  for (const t of tasks) {
    // 镜像来的不在这儿提前报:会议走上面那条,别的镜像的时间不归这边管(→明天改不动)。
    if (isMirrorTask(t)) continue
    if (!active.has(t.state) || isTrashedTask(t)) continue // 回收站:同上
    for (const which of ['scheduled', 'deadline'] as const) {
      const iso = t[which]
      if (!iso) continue
      const ts = Date.parse(iso)
      if (!Number.isFinite(ts) || ts < now || ts > until) continue
      out.push({
        id: taskAlertId(t.id, which, ts),
        kind: 'task',
        title: t.title,
        meta: `${which === 'deadline' ? '截止' : '计划'} ${formatTaskTime(ts, nowDate)} · ${inMinutes(ts - now)}`,
        at: new Date(ts).toISOString(),
        taskId: t.id
      })
    }
  }
  return out
}

/**
 * 到期条目的 id。**带上时间戳**:同一件事被推到明天后应当是新的一条,不该被昨天那次
 * 「知道了」连坐掉(而 `dismissed` 是按 id 记的)。
 */
export function taskAlertId(taskId: string, which: 'scheduled' | 'deadline', ts: number): string {
  return `task:${taskId}:${which}:${ts}`
}

/**
 * 到点提醒(由 tasks-scheduler 在既有的到期边沿反向登记)→ 一条注意力条目。
 *
 * **日历同步来的会议归 `kind:'meeting'`**,即便走的是"待办到期"这条通道:tasks-scheduler 遍历
 * 全部待办、不看来源,所以会议开始那一分钟也会从这儿冒出来一条。它要是挂成 `kind:'task'`,界面
 * 就会给出「✓完成 / →明天」——而会议的时间归源头管,→明天 只会被下一次同步改回去(那是静默
 * 的假成功)。挂成 meeting 拿到的是对的动作:「加入会议」。
 */
export function dueAlert(task: OrgTask, which: 'scheduled' | 'deadline', ts: number, now: number): AttentionItem {
  if (isCalendarTask(task)) {
    return meetingAlert(task, ts, `${which === 'deadline' ? '该结束了' : '开始了'} · ${formatTaskTime(ts, new Date(now))}`)
  }
  return {
    id: taskAlertId(task.id, which, ts),
    kind: 'task',
    title: task.title,
    meta: `${which === 'deadline' ? '截止时间到了' : '到点了'} · ${formatTaskTime(ts, new Date(now))}`,
    at: new Date(ts).toISOString(),
    taskId: task.id
  }
}

// ── 本地放着没管的活(未提交 / 未推)───────────────────────────────────────────

/** 一个项目的本地状态。I/O 在 local-signals.ts,这里只做判定(所以可单测)。 */
export interface LocalProjectState {
  projectId: string
  name: string
  /** 未提交的改动条数(按 porcelain 记录数算,rename 只算一条)。 */
  dirty: number
  /** 那堆改动里**最早**的 mtime(毫秒)。没有改动时不给。 */
  oldestDirtyAt?: number
  /** `@{upstream}..HEAD` 的提交数。没有 upstream 时是 0(那谈不上"忘了推")。 */
  unpushed: number
  /** 最早那个未推提交的时刻(毫秒)。 */
  oldestUnpushedAt?: number
}

/** 「多久算放着没管」。0 = 关掉这一类。 */
export interface LocalIdleOptions {
  idleHours: number
}

/** `N 天前` / `N 小时前` —— 给这一类的 meta 用(它的量级是天,不是分钟)。 */
export function agoCoarse(ms: number): string {
  const h = Math.floor(ms / 3_600_000)
  if (h < 24) return `${Math.max(1, h)} 小时`
  return `${Math.floor(h / 24)} 天`
}

/**
 * 「有活放在那儿没管」的条目。
 *
 * ⚠️ **当前正在看的那个项目一律跳过**(`currentProjectId`):你此刻就在里面改东西,未提交是**正常
 * 状态**,提醒它就是纯噪音。这一条比阈值更要紧 —— 阈值只管"多久",而这一条管"该不该说"。
 *
 * ⚠️ id 里**不带时间**:同一堆活在被处理掉之前每跳都在,带时间就等于每跳一条新提醒。稳定 id +
 * 「知道了」的 24h 抑制 = "今天不用再说了,明天再提一次",那正是这一类该有的节奏。
 */
export function planLocalAlerts(
  projects: LocalProjectState[],
  currentProjectId: string,
  now: number,
  opts: LocalIdleOptions
): AttentionItem[] {
  if (opts.idleHours <= 0) return []
  const ms = opts.idleHours * 3_600_000
  const out: AttentionItem[] = []
  for (const p of projects) {
    if (p.projectId === currentProjectId) continue
    if (p.dirty > 0 && p.oldestDirtyAt !== undefined && now - p.oldestDirtyAt >= ms) {
      out.push({
        id: `local:${p.projectId}:dirty`,
        kind: 'local',
        title: `${p.name}:${p.dirty} 处改动一直没提交`,
        meta: `最早那处 ${agoCoarse(now - p.oldestDirtyAt)}前动过`,
        at: new Date(p.oldestDirtyAt).toISOString(),
        projectId: p.projectId
      })
    }
    if (p.unpushed > 0 && p.oldestUnpushedAt !== undefined && now - p.oldestUnpushedAt >= ms) {
      out.push({
        id: `local:${p.projectId}:unpushed`,
        kind: 'local',
        title: `${p.name}:${p.unpushed} 个提交还没推`,
        // 说清后果 —— "没推"本身听起来无关痛痒,而它的意思是别人看不到、机器挂了就没了。
        meta: `最早那个 ${agoCoarse(now - p.oldestUnpushedAt)}前提交的 —— 别人看不到,也没有第二份`,
        at: new Date(p.oldestUnpushedAt).toISOString(),
        projectId: p.projectId
      })
    }
  }
  return out
}

// ── 抑制(知道了 / 稍后提醒 / 静音)与排序 ────────────────────────────────────

/**
 * 同一时刻的先后(时间相同才看它)。越"已经在出血"的排前面:
 *  · 0 —— 外部来源自报的「急」(线上告警这类):已经在造成损失,比到点的事还靠前。
 *         核心不认厂商,只认 urgency;「有人等你回」也报 urgent,所以它在平手时也排到会议前面
 *         —— 它的 at 是消息时刻(毫秒级),和会议整分钟的开始时刻真撞上几乎不可能,不为它再分一档;
 *  · 1 会议 / 2 待办 —— 到点的事;
 *  · 5 —— 新桌面端不再发的旧 kind(只在读旧数据时碰到,放中间不出格);
 *  · 6 —— 外部来源报的「不急」(该办但不急在这一分钟);
 *  · 7 —— 本地放着没管的活:只欠自己;
 *  · 8 —— 用户自己立的规矩(没填 urgency 的 rule):说的是他自己的节奏,而上面每一类都是外面的
 *         世界在等他。他立这条规矩是为了被轻推一下,不是为了让它盖住会议。
 */
function weightOf(it: AttentionItem): number {
  switch (it.kind) {
    case 'meeting':
      return 1
    case 'task':
      return 2
    case 'local':
      return 7
    case 'rule':
      return it.urgency === 'urgent' ? 0 : it.urgency === 'quiet' ? 6 : 8
    default:
      return 5
  }
}

/**
 * acked 的一律沉底;其余时间升序,同刻按 `weightOf`(越"已经在出血"的排前面)。
 *
 * ack **不让条目消失**(那是「知道了」干的),只把它挪出你的视线中心 —— 抽屉是窄浮层,
 * 上面那几行才是你真会看的。已经回应过的事还霸着第一行,等于每次开抽屉都要重新跳过它。
 */
export function sortAttention(items: AttentionItem[]): AttentionItem[] {
  return [...items].sort((a, b) => {
    if (!!a.acked !== !!b.acked) return a.acked ? 1 : -1
    const x = Date.parse(a.at)
    const y = Date.parse(b.at)
    if (x !== y && Number.isFinite(x) && Number.isFinite(y)) return x - y
    return weightOf(a) - weightOf(b)
  })
}

export interface Suppressed {
  /** 该显示在抽屉里的(去重 + 剔掉抑制中的 + 排好序)。 */
  visible: AttentionItem[]
  /** 正在静音中 —— 只压住自动弹出与通知,列表照旧(静音是"别弹",不是"别记")。 */
  muted: boolean
}

export function isMuted(state: AttentionState, now: number): boolean {
  const t = state.mutedUntil ? Date.parse(state.mutedUntil) : NaN
  return Number.isFinite(t) && t > now
}

/**
 * 按 id 去重 → 剔掉抑制中的 → **打 acked 标** → 排序。
 *
 * 「打标」刻意放在这一处:条目的生产者(planXxxAlerts)是纯规划函数,它们该回答的是
 * "这件事现在成不成立",不该知道用户点过什么。而这里本来就是唯一一个同时拿着
 * 条目列表和用户记忆(`AttentionState`)的地方 —— 两种抑制放在一起,口径才不会分叉。
 */
export function applySuppression(items: AttentionItem[], state: AttentionState, now: number): Suppressed {
  const byId = new Map<string, AttentionItem>()
  for (const it of items) if (!byId.has(it.id)) byId.set(it.id, it)
  const visible: AttentionItem[] = []
  for (const it of byId.values()) {
    const until = state.dismissed[it.id]
    const t = until ? Date.parse(until) : NaN
    if (Number.isFinite(t) && t > now) continue
    // ⚠️ acked 的**照常 push** —— 它只沉底/不抢屏,不像 dismissed 那样从列表里消失。
    //    写成 `continue` 的话,你点一下系统横幅「10 分钟后开会」就从抽屉里没了。
    visible.push(isAcked(state, it.id, now) ? { ...it, acked: true } : it)
  }
  return { visible: sortAttention(visible), muted: isMuted(state, now) }
}

/** 这条现在算"我回应过了"吗(到期即失效,同 dismissed 的读法)。 */
export function isAcked(state: AttentionState, id: string, now: number): boolean {
  const until = state.acked?.[id]
  const t = until ? Date.parse(until) : NaN
  return Number.isFinite(t) && t > now
}

/** 「我回应过了」的到期时刻。**和「知道了」同一个 TTL** —— 挂了一整天还没办的事值得重响一声。 */
export function ackUntil(now: number): string {
  return new Date(now + ATTENTION_DISMISS_TTL_MS).toISOString()
}

/**
 * 这一条**可以把抽屉推开**吗。
 *
 * 判据只有一条:**错过它有代价吗**(时限性)。
 *  · 会议要开始了 / 待办到点了 —— 过了这一刻就晚了 ⇒ 抢屏;
 *  · 有活没提交 —— "该办但不急在这一分钟" ⇒ 只安静地列着;
 *  · 外部来源的条目(`kind:'rule'`)由生产方用 `urgency` 表态:`'urgent'` 才抢屏,缺省不抢。
 *    缺省取"不抢"是刻意的:用户自己立的规矩(「你 5 分钟没在计时」)和没想清楚的新来源都落在
 *    这一档 —— 一个会为"你的 CI 五分钟前红了"把面板推到你眼前的提醒,会在你正想事情时打断你;
 *    被打断几次之后人就把自动弹出整个关掉了,连真会议一起失去。这才是真正的代价。
 *  · 旧 kind(新桌面端不再发)一律不抢。
 * ⚠️ 这**不影响**通知:attention 那条路的 announce() 照样发 🔔 + 系统横幅,只是不抢屏。
 */
export function autoOpens(it: AttentionItem): boolean {
  switch (it.kind) {
    case 'meeting':
    case 'task':
      return true
    case 'rule':
      return it.urgency === 'urgent'
    default:
      return false
  }
}

/**
 * 这一条**只安静地列着**吗:不抢屏,也不报(不响 🔔、不推系统横幅、秘书不说「提醒你一声」)。
 *
 * 只有外部来源显式写了 `urgency:'quiet'` 才算 —— 缺省档照旧会报。给"每几分钟扫一遍、条目常年挂着"
 * 的来源用(代码评审:等你 review 的 MR、CI 红了):它们是列表里的背景,每出现一条就响一声的话,
 * 一天能响几十次,人就会把通知整个关掉。
 */
export function quietItem(it: AttentionItem): boolean {
  return it.kind === 'rule' && it.urgency === 'quiet'
}

/** 这一批新条目里,有没有值得把抽屉推开的。 */
export function shouldAutoOpen(fresh: AttentionItem[]): boolean {
  // acked 的**绝不抢屏**:你已经在别处回应过这件事了,再把面板推到你眼前就是"办完了还催我"
  // (butler-attention.ts:321 那条纪律)。重启后 prevIds 为空 ⇒ 老条目会被判成 fresh,
  // 而它们正是最可能已经 acked 的那些 —— 这一句在那条路上尤其要紧。
  return fresh.some((it) => !it.acked && autoOpens(it))
}

/** 这一轮新出现的 id(驱动"只弹一次";全量列表照旧广播)。 */
export function freshIds(visible: AttentionItem[], prevIds: ReadonlySet<string>): AttentionItem[] {
  return visible.filter((it) => !prevIds.has(it.id))
}

/** 「知道了」的到期时刻(一天后)。 */
export function dismissUntil(now: number): string {
  return new Date(now + ATTENTION_DISMISS_TTL_MS).toISOString()
}

/** 「稍后提醒」的到期时刻。 */
export function snoozeUntil(now: number): string {
  return new Date(now + ATTENTION_SNOOZE_MIN * MIN_MS).toISOString()
}

/**
 * 清掉已经过期的抑制记录。返回新对象(不改入参)。
 *
 * 不清理的话 `dismissed` 会随着每天的会议/消息无限长大 —— 它是要落盘进 butler.json 的。
 */
export function pruneDismissed(state: AttentionState, now: number): AttentionState {
  const alive = (src: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [id, until] of Object.entries(src)) {
      const t = Date.parse(until)
      if (Number.isFinite(t) && t > now) out[id] = until
    }
    return out
  }
  const next: AttentionState = { dismissed: alive(state.dismissed) }
  // `acked` 和 `dismissed` 同形同命 —— 一起回收,别让它变成第二个会无限长大的字段。
  if (state.acked) {
    const acked = alive(state.acked)
    if (Object.keys(acked).length > 0) next.acked = acked
  }
  if (isMuted(state, now)) next.mutedUntil = state.mutedUntil
  return next
}
