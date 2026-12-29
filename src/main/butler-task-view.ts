// ─────────────────────────────────────────────────────────────────────────────
// 秘书看待办清单的「取景器」—— 纯函数,MAIN PROCESS(但不碰 electron / SDK,可单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// `mcp__selena__list_tasks` 要把清单变成几行给模型看的文本。筛选与截断**必须在主进程做**:
// 把整份清单塞进去会每回合涨 token 且很快过期(BUTLER-BACKLOG G组「不做」第 3 条)。
//
// 输出里每行都带真实 id —— 这是 G1 的关键:她后续 complete/reschedule 必须用 list 拿到的 id,
// 不能凭记忆猜(系统提示里也立了这条规矩)。

import type { BriefItem } from '../shared/butler'
import { isCalendarTask, isMirrorTask, mirrorLabel } from '../shared/butler'
import type { OrgTask, ClockEntry } from '../shared/tasks'
import { isTrashedTask, isWaitingTask, taskTags } from '../shared/tasks'
import { rankPath } from '../shared/path-match'

/** 取景范围。'all' 只含未完成(要看已完成的传 state)。 */
export type TaskScope = 'today' | 'week' | 'overdue' | 'all'

export const TASK_SCOPES: readonly TaskScope[] = ['today', 'week', 'overdue', 'all']

/** 默认 20 行、硬上限 50 行:再多模型也读不动,且挤占对话上下文。 */
export const DEFAULT_TASK_LIMIT = 20
export const MAX_TASK_LIMIT = 50

const DAY_MS = 86_400_000

export interface SelectOpts {
  scope: TaskScope
  /** 工作流里的"未完成"关键词(tasks 快照的 workflow.active)。 */
  activeStates: string[]
  now: Date
  tag?: string
  /** 精确状态过滤(给了就只看这个状态,含已完成的关键词)。 */
  state?: string
  /**
   * 按**标题**找那一条(模糊,见 {@link titleTierOf})。
   *
   * 为什么要有:输入框的 `@` 选一条待办,落到正文里的只有标题这一个词
   * (renderer/mention-sources.ts 的 `mentionText`)。引擎拿着那句话回查时,原来只能
   * `scope:'all'` 拉一屏再自己眼对 —— 清单一长就对不全,而对不全的表现是"没找到这条待办",
   * 跟"这条待办不存在"一模一样。
   */
  title?: string
  limit?: number
}

export interface SelectResult {
  items: OrgTask[]
  /** 命中筛选的总条数(items 可能被 limit 截断)。 */
  total: number
  /** 逾期条数 —— 与 scope 无关,好在 today 视图里补一句"另有 N 件逾期"。 */
  overdue: number
}

/** 待办的"有效时间":计划优先,没有则用截止。返回 ms;两者都没有/非法 → undefined。 */
export function taskTime(t: OrgTask): number | undefined {
  for (const iso of [t.scheduled, t.deadline]) {
    if (typeof iso !== 'string') continue
    const ms = Date.parse(iso)
    if (!Number.isNaN(ms)) return ms
  }
  return undefined
}

const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/**
 * 标题命中了第几档:0 = 整段包含 / 1 = 逐字顺序出现(模糊)/ null = 不算命中。
 *
 * ⚠️ 用的是 `shared/path-match` 的 `rankPath` —— **故意**和 ⌘P、helm、输入框 `@` 同一把尺子:
 *    她回查的那个标题就是 `@` 菜单里给用户看的那一行,两边用不同的匹配规则的话,菜单里排第一
 *    的那条在她这儿可能根本搜不到。标题里没有 `/`,所以 rankPath 的 0/1 两档在这里会塌成
 *    一档(basename === 整条),2 档就是子序列 —— 这里把它压成 0/1。
 */
function titleTierOf(q: string, title: string): number | null {
  const t = rankPath(q, title.toLowerCase())
  if (t < 0) return null
  return t === 2 ? 1 : 0
}

/** 按范围 + 标签 + 状态 + 标题挑待办,按时间升序(无时间的排最后),再截断。 */
export function selectButlerTasks(all: OrgTask[], opts: SelectOpts): SelectResult {
  // 回收站里的一条都不进来(B4,2026-11-07)—— 不管 scope/state/title 怎么给:软删除之后它的
  // state 还是 TODO,只靠下面的 isOpen 会被当成活的,于是简报计数、meta 里的标题、list_tasks、
  // 小组件、主动提醒的「今天几件」全都把用户删掉的事又念了一遍。显式给 state 也不放行:回收站只有
  // 他本人能在待办页捞回来,她看见了也动不了(没有 restore 工具),念出来只会让她去催一件删掉的事。
  const tasks = all.filter((t) => !isTrashedTask(t))
  const active = new Set(opts.activeStates)
  const dayStart = startOfDay(opts.now)
  const isOpen = (t: OrgTask): boolean => active.has(t.state)

  // 「逾期」= 未完成且时间早于**今天零点** —— 与待办面板的 agenda 分组同口径
  // (renderer/task-types.ts `bucketOf`:今天早些时候没做的事仍归"今天",不是"逾期")。
  // 顺带让 today 与 overdue 两组互斥,list_tasks 的"另有 N 件逾期"不会把已列出的又数一遍。
  const isOverdue = (t: OrgTask): boolean => {
    if (!isOpen(t)) return false
    const ms = taskTime(t)
    return ms !== undefined && ms < dayStart
  }
  const overdue = tasks.filter(isOverdue).length

  const tag = opts.tag?.trim().toLowerCase()
  const state = opts.state?.trim()
  const title = opts.title?.trim().toLowerCase()
  const titleTier = new Map<string, number>()

  const hit = tasks.filter((t) => {
    // 状态:显式给了就精确匹配(可用来查已完成的);否则只看未完成。
    if (state) {
      if (t.state !== state) return false
    } else if (!isOpen(t)) return false
    // 按**并集**筛(镜像的 ∪ 人自己加的)—— 她替你找「#容量规划」时不该因为那条是会议就漏掉。
    if (tag && !taskTags(t).some((x) => x.toLowerCase() === tag)) return false
    if (title) {
      const tier = titleTierOf(title, t.title)
      if (tier === null) return false
      titleTier.set(t.id, tier)
    }
    const ms = taskTime(t)
    switch (opts.scope) {
      case 'today':
        // 今天该干的 = 落在今天这一天里的(含今天早些时候已过点的)。昨天以前的另算。
        return ms !== undefined && ms >= dayStart && ms < dayStart + DAY_MS
      case 'week':
        return ms !== undefined && ms >= dayStart && ms < dayStart + 7 * DAY_MS
      case 'overdue':
        return isOverdue(t)
      default:
        return true
    }
  })

  hit.sort((a, b) => {
    // 按标题搜的时候,**命中得多准**比"哪件事更近"重要:她手上是一个词,要的是那一条,不是
    // 一份日程。同档之内才落回原来的时间序(下面这一段一字未动)。
    if (title) {
      const d = (titleTier.get(a.id) ?? 1) - (titleTier.get(b.id) ?? 1)
      if (d !== 0) return d
    }
    const x = taskTime(a)
    const y = taskTime(b)
    if (x === undefined && y === undefined) return a.createdAt < b.createdAt ? -1 : 1
    if (x === undefined) return 1 // 无时间的沉到最后
    if (y === undefined) return -1
    return x - y
  })

  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_TASK_LIMIT)), MAX_TASK_LIMIT)
  return { items: hit.slice(0, limit), total: hit.length, overdue }
}

const UNIT_CN: Record<string, string> = { day: '天', week: '周', month: '个月', year: '年' }

/** 本地时间的紧凑写法:今天只给 HH:mm,其它给 M/D HH:mm。 */
export function formatTaskTime(ms: number, now: Date): string {
  const d = new Date(ms)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return startOfDay(d) === startOfDay(now) ? `今天 ${hhmm}` : `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`
}

function parseIso(iso: string | undefined): number | undefined {
  if (typeof iso !== 'string') return undefined
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? undefined : ms
}

const whenText = (ms: number, now: Date): string => {
  const when = formatTaskTime(ms, now)
  return ms < now.getTime() ? `${when}(已过)` : when
}

/**
 * 一条待办 → 一行给模型看的文本(**带 id**,她后续改动要用)。
 *
 * 镜像来的(会议等)要打上标记:它的时间归源头管、`reschedule_task` 会如实拒掉 —— 她得**事前**就知道,
 * 否则唯一的线索只有 `imp:<来源>:` 的 id 前缀(没人告诉过她那是什么意思),她会先去试
 * 一次被拒的调用,白烧一个回合还留一张红色失败卡。
 */
export function formatTaskLine(t: OrgTask, now: Date, runningTaskId?: string): string {
  const bits = [t.id, t.state, t.title]
  // 计划与截止**分开写、各带标签**(2026-12-01)。原来只给一个 `taskTime`(scheduled ?? deadline)
  // 且不标是哪种:两个都有时截止被吞掉,只有截止时又被读成"开始时间",她分不出"没配截止"和"看不到截止"。
  // 所以截止**永远占一格** —— 没设就明写「截止 未设置」,有值解析不了也照实说,不和"没设"混成一句。
  const sched = parseIso(t.scheduled)
  if (sched !== undefined) bits.push(`计划 ${whenText(sched, now)}`)
  if (t.deadline === undefined || t.deadline === '') bits.push('截止 未设置')
  else {
    const dl = parseIso(t.deadline)
    bits.push(dl === undefined ? `截止 无法解析(${t.deadline})` : `截止 ${whenText(dl, now)}`)
  }
  // 「等别人」是个旗标而不是状态(见 shared/tasks.ts 的 OrgTask.waiting)—— 不露出来的话
  // 她只看得到一条普通 TODO,会去催一件其实卡在别人手上的事。
  if (isWaitingTask(t)) bits.push('在等别人')
  if (isMirrorTask(t)) bits.push(`${mirrorLabel(t)}(时间改不了)`)
  if (t.recurrence) bits.push(`每${t.recurrence.every > 1 ? t.recurrence.every : ''}${UNIT_CN[t.recurrence.unit] ?? t.recurrence.unit}`)
  if (runningTaskId && t.id === runningTaskId) bits.push('⏱ 正在计时')
  return `- ${bits.join(' · ')}`
}

/** 当前在跑的时钟对应的待办 id(单一全局时钟,见 tasks.ts clockIn)。 */
export function runningTaskId(clocks: ClockEntry[]): string | undefined {
  return clocks.find((c) => c.end === null)?.taskId
}

// ── 「他此刻在做什么」──────────────────────────────────────────────────────────
//
// ⚠️ 这一段是修一个真 bug 的(2026-08-17 用户报的):她在 18:27 调过一次 clock_in,两个半小时后
// 还在说「计时还挂在『ops-mcp 接入 pagerbell』上」—— 而那条钟 18:48 就被会议自动计时切走、
// 19:07 就收了。她的上下文里只有"我当时调了 clock_in"这个**动作**,而钟之后会被
//   ① 会议自动计时换掉/收掉(meeting-clock.ts 的 20s tick),
//   ② 用户在待办面板上点 ⏱ / ✓,
//   ③ 别的会话里的她自己
// 改动,这三件事一个字都不会回到她的对话里。凭记忆断言一个别人能改的状态,和草稿那个 bug
// (见 butler-session.ts panelLines 的注释)是同一个形状。
//
// 所以真相有两条路给她:`current_task` 工具(她主动问)+ 每回合前缀里那行 `[计时:…]`(她不问也看得见)。

/** 此刻在跑的那一段计时(单一全局时钟)。 */
export interface RunningClock {
  task: OrgTask
  /** 这一段的开始时刻(ms)。 */
  startMs: number
  /** 到 now 已经计了多少分钟(向下取整,不足一分钟算 1 —— 「0 分钟」读起来像没在跑)。 */
  minutes: number
}

/** 一段已经收掉的计时(给"最近一段是什么"用)。 */
export interface FinishedClock extends RunningClock {
  endMs: number
}

const clockMinutes = (fromMs: number, toMs: number): number => Math.max(1, Math.floor((toMs - fromMs) / 60_000))

/**
 * 此刻正在计时的那件事。没有开着的钟(或它指向一条已经不存在的待办)→ undefined。
 *
 * start 解析不出来时**仍然返回**:钟确实在跑,少报一个时长比谎报"没在计时"轻得多。
 */
export function runningClock(tasks: OrgTask[], clocks: ClockEntry[], now: Date): RunningClock | undefined {
  const open = clocks.find((c) => c.end === null)
  if (!open) return undefined
  const task = tasks.find((t) => t.id === open.taskId)
  if (!task) return undefined
  const startMs = Date.parse(open.start)
  if (Number.isNaN(startMs)) return { task, startMs: now.getTime(), minutes: 1 }
  return { task, startMs, minutes: clockMinutes(startMs, now.getTime()) }
}

/**
 * 最近**已经收掉**的那一段计时(按结束时刻取最晚的一段)。
 *
 * 为什么要它:「此刻没在计时」单独说出来是个歧义句 —— 是他一整天没点过 ⏱,还是刚刚才收的钟?
 * 后者才是"他刚干完那件事"。少了这半句,她会把"没在计时"当成"他闲着",然后去催一件刚做完的事。
 */
export function lastFinishedClock(tasks: OrgTask[], clocks: ClockEntry[]): FinishedClock | undefined {
  let best: FinishedClock | undefined
  for (const c of clocks) {
    if (!c.end) continue
    const endMs = Date.parse(c.end)
    const startMs = Date.parse(c.start)
    if (Number.isNaN(endMs) || Number.isNaN(startMs)) continue
    if (best && endMs <= best.endMs) continue
    const task = tasks.find((t) => t.id === c.taskId)
    if (!task) continue
    best = { task, startMs, endMs, minutes: clockMinutes(startMs, endMs) }
  }
  return best
}

/** 只给时刻(HH:mm),不带日期 —— 计时区间两头都在同一天的情况占绝大多数。 */
function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 每回合盖在用户消息前面的那行 `[计时:…]` —— 计时状态的**唯一真相**。
 *
 * 和 `panelLines` 的「没有行就是没有草稿」相反,这里**永远输出一行**:她翻车的那次恰恰是
 * "钟已经收了"(空状态),空状态只能靠一句明说才纠正得了她的记忆。这一行~30 token,而且前缀里
 * 本来就有每回合都变的 `[此刻:…]`,所以不额外废掉任何 prompt cache。
 *
 * 规矩(「以这行为准,别按记忆说」)刻意不写在这里,而是写在系统提示里(buildButlerToolGuide)——
 * 事实每回合新鲜,规矩只需要说一次。
 */
export function clockLine(tasks: OrgTask[], clocks: ClockEntry[], now: Date): string {
  const run = runningClock(tasks, clocks, now)
  if (run) {
    const meeting = isCalendarTask(run.task) ? `,是场${mirrorLabel(run.task)}(开会自动计时开的钟)` : ''
    return `[计时:他此刻正在做「${run.task.title}」—— ${hhmm(run.startMs)} 起算,已 ${run.minutes} 分钟(id ${run.task.id}${meeting})]`
  }
  const last = lastFinishedClock(tasks, clocks)
  const tail = last
    ? `;最近收掉的一段是「${last.task.title}」${formatTaskTime(last.startMs, now)}–${hhmm(last.endMs)}(${last.minutes} 分钟)`
    : ''
  return `[计时:此刻**没有任何待办在计时**(⏱ 是空的)${tail}]`
}

// ── 当日简报的条目拼装(butler-briefing 的本地部分,放这儿是为了可单测)──────────

export interface BriefInput {
  tasks: OrgTask[]
  clocks: ClockEntry[]
  /** tasks 快照的 workflow.active。 */
  activeStates: string[]
  /** 「待裁决」里的条数。 */
  proposals: number
  now: Date
}

/**
 * 简报的本地条目 + 喂给问候模型的一句概况。
 *
 * `summary` **刻意不含"正在计时"那条**:它随用户 clock in/out 频繁翻转,而 summary 参与问候的
 * 记忆化 key —— 进去就等于每次开始/停止计时都重调一次 haiku,白花钱。
 *
 * 每条都带一个 **`id` = 这条说的那个"事实"**(见 `BriefItem.id`)。简报不是提醒队列 ——
 * 它是每次开抽屉现数出来的一份状态,所以"你看过了"只能绑在事实上,不能绑在条目的位置上:
 * 逾期从 1 件变 2 件、计时换了另一件事、或者到了第二天,那都是新的事实,该重新说一次。
 * 收起的逻辑在渲染层(内存里,重开就忘),这里只负责把身份算对。
 */
export function buildBriefItems(input: BriefInput): { items: BriefItem[]; summary: string } {
  const items: BriefItem[] = []
  const forSummary: string[] = []
  const push = (item: BriefItem, inSummary = true): void => {
    items.push(item)
    if (inSummary) forSummary.push(item.text)
  }
  // 日期维度:数字一天没变也该在第二天重新提一次(「昨天看过了」不该让今天闭嘴)。
  const day = `${input.now.getFullYear()}-${input.now.getMonth() + 1}-${input.now.getDate()}`

  // 待办清单(G2:此前简报只数待裁决条数,今日到期/逾期一条不看,"主动性"名不副实)。
  const today = selectButlerTasks(input.tasks, { scope: 'today', activeStates: input.activeStates, now: input.now })
  if (today.overdue > 0) push({ id: `overdue:${today.overdue}@${day}`, icon: 'task', text: `有 ${today.overdue} 件事逾期了`, action: 'tasks' })
  if (today.total > 0) {
    const first = today.items[0]
    const ms = first ? taskTime(first) : undefined
    push({
      // 第一件事也进 id:件数没变但"最早那件"换了人(前一件办掉了),这条讲的就是另一回事了。
      id: `today:${today.total}:${first?.id ?? ''}@${day}`,
      icon: 'task',
      text: `今天有 ${today.total} 件事`,
      ...(first ? { meta: `${ms === undefined ? '' : `${formatTaskTime(ms, input.now)} · `}${first.title}` } : {}),
      action: 'tasks'
    })
  }
  const running = runningTaskId(input.clocks)
  // ⚠️ 这里**刻意不筛回收站**(和上面 selectButlerTasks 相反):软删除不收钟,删掉一条正在计时的
  //    待办之后那只钟真的还在走 —— 那是事实,该说;不说的话就没人提醒他去停。
  const runningTask = running ? input.tasks.find((x) => x.id === running) : undefined
  // 计时那条**不带日期**:一段计时跨过午夜也还是同一段,不该在零点后再提一次。
  if (runningTask) push({ id: `clock:${runningTask.id}`, icon: 'task', text: `「${runningTask.title}」还在计时`, action: 'tasks' }, false)

  if (input.proposals > 0) push({ id: `inbox:${input.proposals}@${day}`, icon: 'inbox', text: `「待裁决」里有 ${input.proposals} 条等你点头`, action: 'inbox' })

  return { items, summary: forSummary.length ? forSummary.join(';') : '今天暂时没有待跟进的事' }
}
