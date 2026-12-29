// P5:实时开钟 —— MAIN PROCESS ONLY。
//
// 方案稿:设计文档 §3.0(D6)、§3.2 第 3 步、§4 P5。
// 采样器每定下一分钟就推一行过来(`onMinute`);这里看最近几行是不是一直指向**同一件有绑定的待办**,
// 是就替他开钟,不用等到日结对账。
//
// 规则(`planAutoclock` 一条一条对应):
//  1. **人开的 / 会议开的钟在走 ⇒ 不管**(D6)。他已经说了这段算谁的,我们的猜测只会更差。
//     采样器此时记的是 k=clock,本来也没有可判的东西;离开停表归 clock-autopilot。
//  2. 每一行 → 一件目标待办(`contextOf` + `boundTaskFor`,只有 Selena 项目绑定才有目标)。
//     只认**连续**的分钟:中间断了(采样器没跑 / 机器睡了)就重新数。
//  3. 没有钟在走:连续 STREAK_MIN 分钟指向同一件 ⇒ 开它,开始时间回填到这一串的第一分钟。
//  4. inferred 钟挂在 T 上,连续 STREAK_MIN 分钟指向另一件 T' ⇒ 切到 T'(clockIn 会把 T 截在 T' 开始处)。
//  5. inferred 钟挂在 T 上,连续 STALE_MIN 分钟没有一行指向 T ⇒ 停表,停在这串的第一分钟。
//  6. clock-autopilot 手里有等着接回的那件 ⇒ 不开钟:会后接回 / 离开回来由它负责,它知道人被打断
//     之前在做什么。
//
// 防抖(连续 3 分钟)是 §3.2 定的:来回切 tab 不该把工时切成碎片。代价是开钟总比实际晚 3 分钟
// 才发生 —— 用回填把这 3 分钟补回去,账上看不出延迟。
//
// 规则之外多一条「他停过的就别再开」(`vetoed`):照上面五条,他手动停掉一个钟、人还待在那个项目里,
// 下一分钟最近 3 行仍然指向它,规则 3 会立刻把它重新开起来 —— 停一次开一次,永远停不掉。所以看到
// 一个钟**不是我们停的**却停了,就记下那件,直到他离开、或者去了另一件有绑定的事,才重新允许自动开它。

import { clockOrigin, type ClockEntry, type TasksSnapshot } from '../shared/tasks'
import { boundTaskFor } from './activity-bindings'
import { onMinute, type MinuteLine } from './activity-sampler'
import { contextOf, minuteMs } from './activity-timeline'
import { hasPendingResume } from './clock-autopilot'
import { notifyEvent } from './notify-event'
import { listProjects } from './projects'
import { clockIn, clockOut, getSnapshot } from './tasks'

/** 连续这么多分钟指向同一件才开 / 切钟。 */
export const STREAK_MIN = 3
/** inferred 钟挂着的那件,连续这么多分钟都没被指向 ⇒ 停表。 */
export const STALE_MIN = 10

const MINUTE_MS = 60_000

/** 一分钟的判定结果。`target` = 这一分钟指向的待办(没有绑定 / 不可归属 ⇒ null)。 */
export interface RecentMinute {
  ms: number
  target: string | null
  /** 指向 target 的是哪个项目 —— 通知里要说"因为你在哪个项目里"。 */
  projectId: string | null
}

export interface AutoclockState {
  /** 最近连续的若干分钟(最多 STALE_MIN 条),中间断了就从头数。 */
  recent: RecentMinute[]
  /** 上一行处理时正在走的钟挂在哪件上 —— 用来发现"钟被别人停了"。 */
  lastRunning: string | null
  /** 他亲手停过、暂时不许自动再开的那件(见文件头)。 */
  vetoed: string | null
}

export const initialAutoclockState = (): AutoclockState => ({ recent: [], lastRunning: null, vetoed: null })

export interface AutoclockPlan {
  /** 先停这件(规则 5)。`at` = 停在哪一刻(ms)。 */
  stop?: { taskId: string; at: number }
  /** 再开这件(规则 3 / 4)。`at` = 回填到哪一刻(ms);`from` = 切钟时被切掉的那件。 */
  start?: { taskId: string; at: number; projectId: string | null; minutes: number; from?: string }
  /** 下一行要用的状态。执行层**照执行结果**改 `lastRunning`(见 `applyPlan`)。 */
  state: AutoclockState
}

export interface PlanInput {
  line: MinuteLine
  snap: TasksSnapshot
  state: AutoclockState
  pendingResume: boolean
}

/** 这一行之后该做什么。纯函数:不碰引擎、不看时钟。 */
export function planAutoclock(i: PlanInput): AutoclockPlan {
  const { line, snap } = i
  const running: ClockEntry | undefined = snap.clocks.find((c) => c.end === null)
  const ms = minuteMs(line.m)
  let { vetoed } = i.state
  // 钟没了,而上一行时还在 ⇒ 被停了。我们自己停的在执行层已经把 lastRunning 清掉,走不到这里;
  // P0 的离开停表那一刻这一行会是 away,下面也会清。剩下的就是他(或会议结束)停的。
  if (!running && i.state.lastRunning) vetoed = i.state.lastRunning
  const lastRunning = running ? running.taskId : null

  // 规则 1:人开的 / 会议开的钟在走,或者这一分钟是钟 / 离开 ⇒ 什么都不做,连击清零。
  // 离开同时解除 vetoed:人走了又回来,算重新开始。
  // 手机那一分钟同样是"人不在电脑前"(2026-11-22):不替他开钟 —— 离开停表的 clock-autopilot 会
  // 立刻把它停掉,两边来回打架;手机上那段归谁由对账卡问他。
  if (line.k === 'away' || line.k === 'phone') return { state: { recent: [], lastRunning, vetoed: null } }
  if ((running && clockOrigin(running) !== 'inferred') || line.k === 'clock' || ms === null) {
    return { state: { recent: [], lastRunning, vetoed } }
  }

  // 规则 2:这一分钟指向谁;只接在连续的分钟后面。
  const ctx = contextOf(line)
  const target = ctx ? boundTaskFor(ctx, snap) : null
  const projectId = ctx?.kind === 'selena' ? ctx.projectId : null
  const prev = i.state.recent[i.state.recent.length - 1]
  const recent = prev && ms - prev.ms === MINUTE_MS ? [...i.state.recent, { ms, target, projectId }] : [{ ms, target, projectId }]
  if (recent.length > STALE_MIN) recent.splice(0, recent.length - STALE_MIN)
  // 去了另一件有绑定的事 ⇒ 他停的那件可以重新自动开了。去浏览器 / 没绑定的 App 不算:查一分钟
  // 资料回来,不该把刚停掉的钟又开起来。
  if (target && target !== vetoed) vetoed = null

  const plan: AutoclockPlan = { state: { recent, lastRunning, vetoed } }
  let current = running ? running.taskId : null // 这里只可能是 inferred 的钟

  // 规则 5:inferred 钟挂着的那件,连续 STALE_MIN 分钟没人指向 ⇒ 停在这串的第一分钟。
  // 先于规则 4 判:两条同时成立时,T 停在 10 分钟前、T' 从 3 分钟前开,中间那 7 分钟不算给 T。
  if (current && recent.length >= STALE_MIN && recent.every((r) => r.target !== current)) {
    plan.stop = { taskId: current, at: recent[0].ms }
    current = null
  }

  // 规则 3 / 4:最近 STREAK_MIN 分钟一直指向同一件,且不是正挂着的那件。
  const tail = recent.slice(-STREAK_MIN)
  const t = tail[0].target
  if (tail.length === STREAK_MIN && t && t !== current && t !== vetoed && !i.pendingResume && tail.every((r) => r.target === t)) {
    plan.start = {
      taskId: t,
      at: tail[0].ms,
      projectId: tail[tail.length - 1].projectId,
      minutes: STREAK_MIN,
      ...(current ? { from: current } : {})
    }
  }
  return plan
}

// ── 执行 ────────────────────────────────────────────────────────────────────

let state: AutoclockState = initialAutoclockState()
let unsubscribe: (() => void) | null = null

export function _resetAutoclockForTest(): void {
  state = initialAutoclockState()
  unsubscribe?.()
  unsubscribe = null
}

function projectName(id: string | null): string {
  if (!id) return ''
  try {
    return listProjects().projects.find((p) => p.id === id)?.name ?? id
  } catch {
    return id
  }
}

function hhmm(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 回填多少分钟:从 `at` 到现在。行是在下一分钟的第一跳才定下来的,所以这总是 ≥ 规则里的分钟数。 */
const minutesSince = (at: number, now: number): number => Math.max(0, (now - at) / MINUTE_MS)

/** 处理一行。**永不抛**:实时开钟出错绝不影响采样器和 app。 */
export function handleMinute(line: MinuteLine, now = Date.now()): void {
  try {
    const snap = getSnapshot()
    const plan = planAutoclock({ line, snap, state, pendingResume: hasPendingResume() })
    state = plan.state
    if (plan.stop) {
      const e = clockOut(plan.stop.taskId, { minutesAgo: minutesSince(plan.stop.at, now) })
      // 我们自己停的,不算"他停的" —— 不然这件会被 vetoed,他回到这个项目也不再自动开。
      state = { ...state, lastRunning: null }
      console.log(`[autoclock] ${STALE_MIN} 分钟没在做 ${plan.stop.taskId} → 停表于 ${e?.end ?? '(没停成)'}`)
    }
    if (plan.start) {
      const s = plan.start
      const entry = clockIn(s.taskId, { origin: 'inferred', minutesAgo: minutesSince(s.at, now) })
      if (!entry) {
        console.log(`[autoclock] 想开 ${s.taskId} 但引擎没接(待办没了?)`)
        return
      }
      state = { ...state, lastRunning: s.taskId }
      console.log(`[autoclock] ${s.from ? `${s.from} → ` : ''}开钟 ${s.taskId}(inferred,start ${entry.start})`)
      const title = snap.tasks.find((t) => t.id === s.taskId)?.title ?? ''
      const proj = projectName(s.projectId)
      const fromTitle = s.from ? snap.tasks.find((t) => t.id === s.from)?.title : undefined
      notifyEvent({
        key: `autoclock:${s.taskId}:${entry.start}`,
        level: 'info',
        title: '已自动开始计时',
        body:
          `「${title}」—— 你在项目「${proj}」里待了 ${s.minutes} 分钟,按绑定从 ${hhmm(entry.start)} 开始计` +
          (fromTitle ? `(「${fromTitle}」停在同一刻)` : '') +
          '。不对的话在待办里停掉或换一件,停掉后在这个项目里不会再自动开它。',
        target: { kind: 'tasks', taskId: s.taskId }
      })
    }
  } catch (e) {
    console.warn('[autoclock] 这一分钟处理失败', e)
  }
}

/** 订阅采样器的 onMinute,开始实时开钟。 */
export function startActivityAutoclock(): void {
  if (unsubscribe) return
  unsubscribe = onMinute((line) => handleMinute(line))
}
