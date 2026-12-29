// ─────────────────────────────────────────────────────────────────────────────
// 「需要你关注」的驱动层 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 判定全在 attention-plan.ts(纯函数、单测钉死);这里只负责四件事:定时、取数、落盘抑制、
// 广播。三类条目的来源刻意不同:
//   ① 会议 / 待办提前  —— 每 30s 从**待办快照**现算(零 I/O:日程早已同步成带 scheduled 的待办)。
//   ② 待办到点        —— 由 tasks-scheduler 在它既有的到期边沿反向调 `noteTaskDue` 登记。
//      **这里不再发通知**:那边已经发了 🔔 + 系统通知,两处都发就是同一件事两条铃
//      (tasks-scheduler.ts 文件头立的规矩,e2e 第 31 条守着)。
//   ③ 外部集成 / 插件 —— 各家整份推自己那一份(`noteIntegrationItems`),由 tick 掺进列表
//      (它们几分钟才变一次,却要跟着别的条目一起被抑制/排序)。
//
// 自动弹出的纪律:只在"这一轮出现了以前没有的条目"时才把 autoOpen 置真。每跳都置真的话,
// 抽屉会在你把它收起后 30 秒内自己弹回来 —— 那不是提醒,那是打架。

import { notifyEvent } from './notify-event'
import type { AttentionActionResult, AttentionItem } from '../shared/butler'
import { ATTENTION_MUTE_MIN, DEFAULT_PROFILE, isValidAttentionAction, type AttentionOptions } from '../shared/butler'
import type { OrgTask } from '../shared/tasks'
import { isTrashedTask } from '../shared/tasks'
import {
  ackUntil,
  applySuppression,
  dismissUntil,
  dueAlert,
  freshIds,
  isMuted,
  planMeetingAlerts,
  planTaskLeadAlerts,
  planLocalAlerts,
  type LocalProjectState,
  shouldAutoOpen,
  quietItem,
  pruneDismissed,
  snoozeUntil
} from './attention-plan'
import { emitAttention, getAttentionOptions, getAttentionState, getSnapshot as getButler, setAttentionState } from './butler'
import { onLocalWorkChanged, scanLocalProjects } from './local-signals'
import { currentProjectId } from './projects'
import { getSnapshot as getTasks, onTasksChanged } from './tasks'
import { tickMs } from './test-clock'

/**
 * 重算节拍。会议提醒的精度由它决定(30s ≈ 半分钟误差,对"10 分钟后开会"足够)。
 *
 * e2e 档缩到 2s(见 test-clock.ts)—— 那边守的是「到点了抽屉会自己弹」,不是「那个点是 30 秒
 * 后」。后者由 butler-attention.test.ts 用假时钟钉住,两层缺一层就是假绿。
 */
const TICK_MS = tickMs(30_000, 2_000)

/**
 * **兜底**:报到信号迟迟不来时,过多久自己静默补算一次(正常路径见 `noteRendererReady`)。
 *
 * ⚠️ 加速档故意设成 60s —— 比整套 e2e 里任何一条相关断言的上限都长,**等于在 e2e 里把兜底
 * 关掉**。这样 G9a/G9e(「她自己把面板推开」)就只可能由报到那条路点亮:握手一旦坏掉,它们
 * 会等到超时而红,而不是被兜底悄悄兜住、留下一个"看着还好"的假象。
 * 兜底本身由单测覆盖(butler-attention.test.ts「报到迟迟不来」那条)——两边各守一条路。
 */
const FIRST_SILENT_MS = tickMs(5_000, 60_000)

/**
 * 「输入变了 → 重算」这条路上的合并窗口。
 *
 * 30s 的 tick 管的是**时间走过去**带来的变化(会议要开始了),而这条管的是**输入被改了**
 * (你把待办推到明天、切了项目、改了阈值)。后者必须当场跟上 —— 否则用户看到的就是"点了没反应"。
 *
 * 为什么还要合并:一次日历同步会连着 `importTasks` 好几批,一次「全部完成」也会连发好几条
 * change。重算本身很便宜(全是纯函数),贵的是每次都往渲染层推一份全量列表。150ms 对人眼是
 * "立刻",对连发是"合成一次"。
 */
const COALESCE_MS = 150

/**
 * git 面板写完之后隔多久重扫本地项目。
 *
 * 比上面那个长得多:这一跳真的要 spawn 一堆 git(见 local-signals.ts 的成本那段),而 stage →
 * commit → push 是连着按的,2 秒能把一串按钮合成一次扫描。人对这一类的耐心也宽 —— 它说的是
 * "有活放着没管",不是"点了没反应"。
 */
const LOCAL_RESCAN_MS = tickMs(2_000, 300)

/** 待办到点登记的条目留多久(过了就自然消失,不必用户逐条点「知道了」)。 */
const DUE_ITEM_TTL_MS = 6 * 3600_000

let timer: ReturnType<typeof setInterval> | null = null
/** 输入变更那条路上的合并定时器(见 COALESCE_MS)。 */
let coalesceTimer: ReturnType<typeof setTimeout> | null = null
/** git 写操作之后那次重扫的合并定时器(见 LOCAL_RESCAN_MS)。 */
let rescanTimer: ReturnType<typeof setTimeout> | null = null
/** 正在跑的那次本地扫描(单飞 —— 半小时的 job 和提交后那一下可能撞上)。 */
let localScanInFlight: Promise<{ found: number }> | null = null
/** 订阅的退订函数(stopAttentionWatch 时解开 —— 否则单测里会跨用例互相污染)。 */
let unsubscribe: Array<() => void> = []
/** 上一轮广播过的 id —— 用来算"这轮有没有新东西"。 */
let prevIds = new Set<string>()
/**
 * 「有活放着没管」——存的是**扫描结果**(半小时一跳整份替换),条目每次读取时现算。
 *
 * ⚠️ 为什么不像 integrationItems 那样直接存成品条目:这一类的判据里有两个**随时会变、
 * 而且不该等半小时**的输入 —— ①当前项目(你切过去了就该立刻不提,e2e LS2 抓到的正是这个:
 * 切过去之后那几行还挂了半小时)②门槛小时数(设置里刚改完就该生效)。而扫描本身(spawn 一堆
 * git)才是贵的那一半,它照旧半小时一次。
 */
let localScan: LocalProjectState[] = []
/**
 * 当前该显示的「有活放着没管」条目 —— 拿最近一次扫描 + **此刻**的当前项目与门槛现算。
 *
 * ⚠️ 门槛**从调用方已经取好的 `opts` 里拿**,不在这儿再读一次 butler 快照:这是 `recompute`
 * 的热路径,而它里面任何一次抛异常都会让**整批**提醒发不出去(不只是本地这几条)。少一次读
 * 就少一个失效面 —— 而 `localIdleHours` 本来就在 AttentionOptions 里,`recompute` 早已取过。
 */
function localItemsNow(now: number, opts: AttentionOptions): AttentionItem[] {
  if (opts.localIdleHours <= 0) return []
  return planLocalAlerts(localScan, currentProjectId(), now, { idleHours: opts.localIdleHours })
}
/** tasks-scheduler 登记的到点条目(带登记时刻,过 TTL 自动清)。 */
const dueItems = new Map<string, { item: AttentionItem; at: number }>()

// ── 列表重算与广播 ───────────────────────────────────────────────────────────

function activeStatesOf(): { tasks: OrgTask[]; active: string[] } {
  const s = getTasks()
  return { tasks: s.tasks, active: s.workflow.active }
}

/**
 * 到点条目的活性校验:任务还在、还没做完、时间戳没被改过。
 *
 * 少了这条,你在待办面板里把事办掉之后,抽屉里那条提醒还会挂到 TTL 到期 —— 而"办完了还催我"
 * 是最快让人把提醒功能关掉的体验。
 */
function dueStillLive(item: AttentionItem, tasks: OrgTask[], active: Set<string>): boolean {
  const t = tasks.find((x) => x.id === item.taskId)
  // `!t` 是硬删除时代写的"删了 = 找不到";软删除之后删掉的那条还在、state 还是 TODO、时间戳也没动,
  // 只多一个 deletedAt —— 不单独认它,删进回收站的事那条到点提醒要挂满 TTL 才走(B4 ②)。
  if (!t || isTrashedTask(t) || !active.has(t.state)) return false
  const at = Date.parse(item.at)
  return [t.scheduled, t.deadline].some((iso) => iso && Date.parse(iso) === at)
}

/**
 * 清掉过期 / 已办完的到点条目。`recompute` 和 `listAttention` **都要调**。
 *
 * ⚠️ 只在 `recompute` 里清的话,「待办 → 办完」之后到下一次重算(`recomputeSoon` 合并 150ms)
 * 之前,`listAttention()` 还会把那条到点提醒原样吐出来。手机端「标记完成」后立刻拉一次列表,
 * 恰好落在这个窗口里 —— 提示不消失,要再点一下(那时重算已经跑过)才没。
 */
function pruneDueItems(now: number, tasks: OrgTask[], active: Set<string>): void {
  for (const [id, rec] of dueItems) {
    if (now - rec.at > DUE_ITEM_TTL_MS || !dueStillLive(rec.item, tasks, active)) dueItems.delete(id)
  }
}

/**
 * 现算全部条目 → 抑制 → 广播。
 *
 * `silent` 只掐**通知**(🔔 + 系统通知),**不掐自动弹出** —— 这个分工是刻意的:开机时若有
 * 一场会 6 分钟后开始,抽屉自己出来正是这功能的全部意义;而把积压的几条一次性喊成几声铃
 * 只是噪音。抑制动作(知道了/稍后/静音)后的重算也走 silent:那一下是用户自己按的,不该
 * 拿剩下的条目再喊一遍。
 */
function recompute(silent = false): void {
  const now = Date.now()
  const opts = getAttentionOptions()
  const { tasks, active } = activeStatesOf()
  const activeSet = new Set(active)

  pruneDueItems(now, tasks, activeSet)

  const items = [
    ...planMeetingAlerts(tasks, active, now, opts),
    ...planTaskLeadAlerts(tasks, active, now, opts),
    ...[...dueItems.values()].map((r) => r.item),
    ...localItemsNow(now, opts),
    ...ruleItems,
    ...integrationItems
  ]

  const state = getAttentionState()
  const { visible, muted } = applySuppression(items, state, now)
  const fresh = freshIds(visible, prevIds)
  prevIds = new Set(visible.map((it) => it.id))

  // 到点类不再发通知(scheduler 已发);其余的新条目由秘书说一声 + 一条系统通知兜后台。
  if (!silent && !muted) {
    for (const it of fresh) {
      if (dueItems.has(it.id)) continue
      if (quietItem(it)) continue
      announce(it)
    }
  }
  // ⚠️ 不是 `fresh.length > 0` —— 判据走 `shouldAutoOpen`(attention-plan 里那张显式的
  //    `AUTO_OPEN_KINDS` 表)。「有活放着没管」那一类**不该抢屏**:一个会为"你昨天有没提交的
  //    改动"弹出来的提醒,只会让人把自动弹出整个关掉,连真会议真告警一起失去。
  // 第三个参数是静音状态**唯一**的出口:静音不改 visible,所以它不搭这趟车就没人知道。
  emitAttention(visible, opts.autoOpen && !muted && shouldAutoOpen(fresh), muted ? state.mutedUntil : undefined)
}

/**
 * 输入变了 → 合并一小会儿再重算一次。
 *
 * ⚠️ **刻意不是 silent。** 两个坑各在一边,选的是掉进去代价小的那个:
 *   · 走 silent:这一跳里**第一次出现**的条目会被塞进 `prevIds` 却不响铃 —— 而"她同步到一场
 *     8 分钟后开始的会"正是走这条路(importTasks → change),那条会就此永远不响、抽屉也不弹。
 *     这和文件末尾 `noteRendererReady` 注释里那个"广播丢了导致自动弹出永久失效"是同一类失效,
 *     而且同样没有任何报错。
 *   · 不 silent:代价只有"本该 30 秒后响的那声,提前到现在响"—— 判据(`freshIds` / `shouldAutoOpen`)
 *     和 tick 那跳一模一样,所以不会多响一条 tick 不会响的。
 * 抑制类动作(知道了/稍后/静音)照旧走 silent,那几处的语义是"用户自己按的,别拿剩下的再喊一遍",
 * 而它们只会让列表变短、`fresh` 恒空,两条规矩不冲突。
 */
function recomputeSoon(): void {
  if (coalesceTimer) return
  coalesceTimer = setTimeout(() => {
    coalesceTimer = null
    try {
      recompute()
    } catch {
      /* 提醒不该让主进程崩 */
    }
  }, COALESCE_MS)
}

function announce(it: AttentionItem): void {
  const name = getButler().profile?.name?.trim() || DEFAULT_PROFILE.name
  const title = it.kind === 'meeting' ? `${it.meta ?? '快开始了'}:${it.title}` : it.title
  const body = it.kind === 'meeting' ? `${name}提醒你一声。` : `${it.meta ?? ''} —— ${name}提醒你一声。`.trim()
  // `key` = 这条条目的 id,同时当 `src` 用(`attentionItem: true`):办掉它(或点「知道了」)
  // 之后,🔔 里这条提醒也随之算处理完 —— 否则通知中心会攒着一堆"其实早办完了"的提醒,
  // 角标永远亮着,和没有角标一样无用。而当 key 还让 🔔 那条和系统横幅互相认得:点掉一个,
  // 另一个跟着暗(见 notify-event.ts)。
  //
  // 横幅点开落在**秘书抽屉**:这条条目就挂在她的「需要你关注」里,而那也是唯一能把它办掉
  // (「知道了」/改期/去回消息)的地方。刻意不按 kind 分流到待办视图 —— 待办那儿只看得到
  // 待办类的那几条,会议/插件那几类就没有落点了,而"点开去哪"不该看运气。
  notifyEvent({ key: it.id, attentionItem: true, title, body, target: { kind: 'butler' } })
}

// ── 外部入口 ─────────────────────────────────────────────────────────────────

/**
 * 用户自己立的常驻规矩(`action:'attention'`)当前该挂着的那些 —— 由 butler-rules.ts 每跳
 * **整份替换**(同 integrationItems 那个模式)。
 *
 * ⚠️ 整份替换正是"条件不再成立就自动撤掉"的实现:他一开始计时,那条「现在没有在做的事」下一跳
 * 就不在这份列表里了,**不用他去点「知道了」**。这条纪律和上面 `dueStillLive` 是同一条 ——
 * 「办完了还催我」是最快让人把提醒功能整个关掉的体验。
 */
let ruleItems: AttentionItem[] = []

/**
 * 规矩引擎那一跳的结果(整份替换)。
 *
 * 只在**列表真变了**的时候重算 —— 否则每分钟白跑一次 recompute(30s 那跳本来就在算)。
 * 比较按 id 序列:规矩条目的 id 在同一次触发期间是稳定的(见 rules-plan.ts 的 ruleAlert),
 * 所以"没变"这个判断是可靠的。
 *
 * 刻意走**非 silent** 的 recompute:新挂上来的条目该由 `announce()` 发一条 🔔 + 系统通知
 * (那儿传的 `src` 是对的 —— 条目真在列表里,不会被 notices.ts 的 resolveHandled 误标已读)。
 * 撤销那一跳 `fresh` 是空的,自然不会响。
 */
export function noteRuleItems(items: AttentionItem[]): void {
  const same = items.length === ruleItems.length && items.every((it, i) => ruleItems[i]?.id === it.id)
  ruleItems = items
  if (!same) recompute()
}

/**
 * 外部集成(src/main/integrations)当前该挂着的那些 —— 每家集成每次**整份替换**自己那一份
 * (同 ruleItems)。条目借 `kind:'rule'`(理由见 `AttentionItem.integ`)。
 */
const integrationByOwner = new Map<string, AttentionItem[]>()
let integrationItems: AttentionItem[] = []

export function noteIntegrationItems(integrationId: string, items: AttentionItem[]): void {
  const prev = integrationByOwner.get(integrationId) ?? []
  const same = items.length === prev.length && items.every((it, i) => prev[i]?.id === it.id && prev[i]?.title === it.title)
  integrationByOwner.set(integrationId, items)
  integrationItems = [...integrationByOwner.values()].flat()
  if (!same) recompute()
}

/** 当前该显示的列表(抽屉挂载时的冷启动路径,事件之外)。 */
export function listAttention(): AttentionItem[] {
  const now = Date.now()
  const opts = getAttentionOptions()
  const { tasks, active } = activeStatesOf()
  pruneDueItems(now, tasks, new Set(active))
  const items = [
    ...planMeetingAlerts(tasks, active, now, opts),
    ...planTaskLeadAlerts(tasks, active, now, opts),
    ...[...dueItems.values()].map((r) => r.item),
    ...localItemsNow(now, opts),
    ...ruleItems,
    ...integrationItems
  ]
  return applySuppression(items, getAttentionState(), now).visible
}

// ── 条目上的按钮(通用载体的 `run` 动作)─────────────────────────────────────

/** 一个 `run` 动作的执行者。拿到的是**主进程当前那一份**条目(参数从它身上取,不从调用方取)。 */
export type AttentionRunner = (item: AttentionItem) => AttentionActionResult | Promise<AttentionActionResult>

const runners = new Map<string, AttentionRunner>()

/**
 * 生产方登记自己条目上 `run` 动作的执行者(插件化后由插件经宿主登记)。返回注销函数。
 * 同一个 id 后登记的覆盖先登记的 —— 重复登记只会发生在模块被重载时,那时旧的本来就该作废。
 */
export function registerAttentionRunner(runId: string, fn: AttentionRunner): () => void {
  runners.set(runId, fn)
  return () => {
    if (runners.get(runId) === fn) runners.delete(runId)
  }
}

/**
 * 按下条目上的一颗按钮 —— 桌面抽屉(IPC)和手机(remote op)走的是**同一个函数**。
 *
 * 调用方只交条目 id + 按钮 id:条目和按钮都从**当前**列表里现找,渲染层 / 手机递不进任意
 * 参数(网络那头的东西一律不可信)。这里只办两件事:`run` 交给登记的执行者;`then` 顺手
 * 稍后 / 知道了。`open` / `ask` 是**按的那一端自己办**的(在手机上按「去看」该在手机上开),
 * 它们来这儿只为了 `then`。
 *
 * 条目已经不在了(刚恢复 / 刚被别处点掉)要如实说,而不是静默成功 —— 按了没反应是最差的那种。
 */
export async function runAttentionAction(itemId: string, actionId: string): Promise<AttentionActionResult> {
  const item = listAttention().find((it) => it.id === itemId)
  if (!item) return { ok: false, error: '这条提醒已经不在了。' }
  const act = item.actions?.find((a) => a.id === actionId)
  if (!act || !isValidAttentionAction(act)) return { ok: false, error: '这条提醒上没有这个按钮。' }
  if (act.run) {
    const fn = runners.get(act.run)
    if (!fn) return { ok: false, error: '这个按钮现在没人接(提供它的功能可能关掉了)。' }
    let r: AttentionActionResult
    try {
      r = await fn(item)
    } catch (e) {
      console.error('[butler:attention] run 失败', act.run, e)
      r = { ok: false, error: '没办成,出了点内部错误。' }
    }
    if (!r.ok) return r
  }
  if (act.then === 'snooze') snoozeAttention(item.id)
  else if (act.then === 'dismiss') dismissAttention(item.id)
  return { ok: true }
}

/**
 * 待办到点了(由 tasks-scheduler 在既有的到期边沿调用)。登记一条条目并立刻重算广播 ——
 * **不发通知**,那边已经发过了。
 */
export function noteTaskDue(task: OrgTask, which: 'scheduled' | 'deadline'): void {
  const iso = task[which]
  if (!iso) return
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return
  const now = Date.now()
  const item = dueAlert(task, which, ts, now)
  dueItems.set(item.id, { item, at: now })
  recompute()
}

/**
 * 你切到了别的项目。
 *
 * 「有活放着没管」把**当前项目**排除在外(你正在它里面,不用提)——判据现算(`localItemsNow`),
 * 但原先只有 30s 的 tick 会去算,于是切过去之后那几行还挂着最多半分钟。
 *
 * silent:这一下只会让列表**变短**;而"切走的那个项目现在反倒该提了"这类新条目属于
 * 「顺手提一句」那一档(`pollLocalIdle` 自己也用 silent),不该为一次切标签响铃。
 */
export function noteProjectSwitched(): void {
  recompute(true)
}

/**
 * 设置页里改了主动提醒的阈值(提前量 / 多久算没回 / 多久算放着没管)。
 *
 * 阈值本来就是每跳现读的(butler.ts `getAttentionOptions` 那条注释),所以这里不用做别的,
 * 只是把"生效"从"下一跳"提到"这一下" —— 尤其是把某一类调成 0(= 关掉)时,原先那些条目
 * 还会挂着最多半分钟,读起来像开关没生效。
 *
 * silent:同上,这是用户在设置页自己按的,不该拿现有条目再喊一遍。
 */
export function noteAttentionOptionsChanged(): void {
  recompute(true)
}

/** 「知道了」——一天内不再出现(id 自带时间维度,下一场会议/下一条消息是新的一条)。 */
export function dismissAttention(id: string): AttentionItem[] {
  if (typeof id !== 'string' || !id) return listAttention()
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  state.dismissed[id] = dismissUntil(now)
  setAttentionState(state)
  recompute(true)
  return listAttention()
}

/**
 * 「这件事我在某个出口上回应过了」—— 由 `notify:ack-here`(渲染层)和手机端那条路共同调用。
 *
 * ⚠️ **和 `dismissAttention` 的区别是这整件事的要害**:
 *   · 这里只让条目**沉底 + 不抢屏 + 不计 ✦ 角标**,它照常留在抽屉里等你办;
 *   · 「知道了」才是让它消失一天。
 * 写错成后者的表现是:你点一下系统横幅,「10 分钟后开会」就从抽屉里没了 —— 而你并没有
 * 说过这件事办完了。§5 风险表第一条(「ack 被当成 resolve」)说的就是这个。
 *
 * `key` 不是 attention 条目 id 时(绝大多数通知都不是 —— `notice:7`、`chat:tab-3:turn:…`)
 * 这里等于**空转**:记一条没人认领的 ack,一天后自己回收。刻意不校验"这个 id 存不存在" ——
 * 条目是整份替换的,此刻不在列表里不代表下一跳不在(插件那几类几分钟才换一次)。
 */
export function ackAttention(id: string): void {
  if (typeof id !== 'string' || !id) return
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  state.acked = { ...(state.acked ?? {}), [id]: ackUntil(now) }
  setAttentionState(state)
  // silent:这一下是**用户自己在别处按的**,不该拿剩下的条目再喊一遍(同抑制类动作的纪律)。
  recompute(true)
}

/** 「全部知道了」。 */
export function dismissAllAttention(): AttentionItem[] {
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  const until = dismissUntil(now)
  for (const it of listAttention()) state.dismissed[it.id] = until
  setAttentionState(state)
  recompute(true)
  return listAttention()
}

/** 「稍后提醒」—— 推后 10 分钟再出现(到时会重新算作"新条目",所以会再弹一次)。 */
export function snoozeAttention(id: string): AttentionItem[] {
  if (typeof id !== 'string' || !id) return listAttention()
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  state.dismissed[id] = snoozeUntil(now)
  setAttentionState(state)
  recompute(true)
  return listAttention()
}

/** 「静音 30 分钟」—— 只压自动弹出与通知,列表照旧(静音是"别弹",不是"别记")。 */
export function muteAttention(): AttentionItem[] {
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  state.mutedUntil = new Date(now + ATTENTION_MUTE_MIN * 60_000).toISOString()
  setAttentionState(state)
  recompute(true)
  return listAttention()
}

/**
 * 「取消静音」—— 抽屉里那颗按钮在静音中的第二态。
 *
 * 不是"再点一次 mute 就切回来":mute 是幂等地把到期时刻推到 now+30min,再点一次只会**续期**,
 * 而按钮上写着「静音中」时人想的是关掉它。所以要一个独立的动作。
 */
export function unmuteAttention(): AttentionItem[] {
  const now = Date.now()
  const state = pruneDismissed(getAttentionState(), now)
  delete state.mutedUntil
  setAttentionState(state)
  recompute(true)
  return listAttention()
}

/** 静音到什么时候(ISO;没静音 = undefined)。抽屉挂载时的冷启动路径,之后靠 attention 事件。 */
export function attentionMutedUntil(): string | undefined {
  const now = Date.now()
  const state = getAttentionState()
  return isMuted(state, now) ? state.mutedUntil : undefined
}

// ── 「有活放着没管」的轮询 job ────────────────────────────────────────────────

/**
 * 扫一遍所有项目,挑出"未提交 / 未推 放了很久"的。
 *
 * 半小时一跳(不是 30s 的 attention tick):"放了很久"不需要分钟级精度,而每跳都扫会给 4 个常驻
 * 项目 spawn 十几个 git。判定与 I/O 分开 —— 判据在 `planLocalAlerts`(纯函数、可单测),取数在
 * local-signals.ts。
 *
 * ⚠️ 读失败不清空:一次 git 抖动不该让"我的活都处理完了"这个印象凭空出现。
 */
export function pollLocalIdle(): Promise<{ found: number }> {
  // **单飞**:半小时那条 job、和你每次提交/推送后的那一下,完全可能撞在一起。撞上就复用同一次
  // 扫描 —— 少了它,连着按 提交→推送 会同时 spawn 两轮 git。
  if (!localScanInFlight) {
    localScanInFlight = runLocalIdleScan().finally(() => {
      localScanInFlight = null
    })
  }
  return localScanInFlight
}

async function runLocalIdleScan(): Promise<{ found: number }> {
  // 门槛为 0(= 关掉这一类)时连 git 都不用 spawn。条目那边 localItemsNow 也会返回空,
  // 所以这里**不需要**清 localScan —— 把门槛改回来时,上一次扫的结果立刻又算得出来。
  const opts = getAttentionOptions()
  if (opts.localIdleHours <= 0) return { found: 0 }
  localScan = await scanLocalProjects()
  recompute(true) // ← silent:这一类不发通知、也不抢屏(它只是"顺手提一句")
  return { found: localItemsNow(Date.now(), opts).length }
}

/**
 * 你在 git 面板里提交/推送/丢弃/stash 完了 —— 隔一小会儿重扫一遍。
 *
 * 不直接调 `pollLocalIdle()` 是因为这几个动作是**连着按**的(stage → commit → push),而每一跳
 * 都要 spawn 一堆 git。合并窗口见 LOCAL_RESCAN_MS。
 */
function rescanLocalSoon(): void {
  if (rescanTimer) return
  rescanTimer = setTimeout(() => {
    rescanTimer = null
    void pollLocalIdle().catch(() => {
      /* 扫不动就等半小时那条 job —— 一次 git 抖动不该往界面上糊错误 */
    })
  }, LOCAL_RESCAN_MS)
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

/** 渲染层报到过没有 —— 只用来决定兜底那一跳还要不要跑。 */
let rendererReady = false

/**
 * 渲染层挂上 `butler:event` 监听了(useButler 的 effect 里报到)。
 *
 * ⚠️ **这个握手是修一个真 bug 的,不是锦上添花。** 首次静默补算原先挂在一个纯定时器上
 * (启动后 5s),而那一跳是在**跟渲染层的加载赛跑**:广播出去时若还没人挂监听,这一条就
 * 悄无声息地丢了 —— 而 `recompute` 已经把 `prevIds` 填满,此后每一跳算出来的 `fresh`
 * 都是空集,`autoOpen` 再也不会为真。**自动弹出就此永久失效**,只能靠用户自己点开;
 * 而这功能的全部意义就是"会议快开始时她自己出来"。没有任何报错,查起来只有"她怎么不弹了"。
 * (2026-08-02:e2e 加速档把补算提前到 0.5s 时当场红过一次 —— 那就是这条竞态的现形。)
 *
 * 改成由渲染层报到来触发:**广播发出去时,确定有人在听**。
 *
 * 幂等,可以重复调:窗口重载后会再报一次,那时 `prevIds` 已经满了 ⇒ `fresh` 为空 ⇒ 不会
 * 把同一批条目再弹一遍(重载不该重新弹,这正是想要的)。
 */
export function noteRendererReady(): void {
  rendererReady = true
  try {
    recompute(true)
  } catch {
    /* best-effort */
  }
}

export function startAttentionWatch(): void {
  if (timer) return
  // ── 输入变更的三条订阅。**它们和 30s 的 tick 是两件事**:tick 管"时间走过去"(会议要开始了),
  //    订阅管"输入被改了"(待办被推到明天/勾掉了、git 面板刚提交完)。前者只能等,后者不该等。
  //    在这儿挂(而不是模块顶层)是为了跟 stop 配对:单测每个用例 start/stop 一次,挂在顶层
  //    会跨用例叠加,一次变更触发 N 次重算 —— 那种假绿/假红最难查。
  unsubscribe = [onTasksChanged(recomputeSoon), onLocalWorkChanged(rescanLocalSoon)]
  timer = setInterval(() => {
    try {
      recompute()
    } catch {
      /* 提醒不该让主进程崩 */
    }
  }, TICK_MS)
  // 兜底:报到信号迟迟不来(渲染层崩了、preload 对不上)也得有第一次静默补算 —— 让抽屉
  // 一打开就有内容,但不把开机那一刻的积压全喊一遍。正常路径走的是上面的 `noteRendererReady`。
  setTimeout(() => {
    if (rendererReady) return
    try {
      recompute(true)
    } catch {
      /* best-effort */
    }
  }, FIRST_SILENT_MS)
}

export function stopAttentionWatch(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  for (const off of unsubscribe) off()
  unsubscribe = []
  // 合并中的那两跳一起作废 —— 停了之后还广播一次,等于生命周期结束后又动了一下界面。
  if (coalesceTimer) {
    clearTimeout(coalesceTimer)
    coalesceTimer = null
  }
  if (rescanTimer) {
    clearTimeout(rescanTimer)
    rescanTimer = null
  }
  // 生命周期结束 = 下一次 start 是一次全新的开机,报到状态不该跨过去。
  rendererReady = false
}
