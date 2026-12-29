// ─────────────────────────────────────────────────────────────────────────────
// 常驻规则的**驱动** —— MAIN PROCESS ONLY(取数、驻留态、动作派发、落盘记账)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 分工照既有那对:这儿是 butler-attention.ts 的位置(有副作用),判定在 rules-plan.ts(纯、单测
// 用假时钟钉死)。调度不在这儿 —— 它是 butler-jobs.ts 里的第 8 条 job,借调度器那一跳 60 秒。
//
// ── 三条成本纪律(照回复判断的那三条翻译到本地取数上)──────────────────
//
//  ① **零规矩 = 零开销**:没有开着的规矩时一次快照都不读,直接返回。绝大多数用户在绝大多数
//     时间里就是这个状态,而这条 job 每分钟都跑。
//  ② **只取被引用到的信号**:六个信号里 `attention` 那个要一次 listAttention() 重算,没人引用
//     就别调。其余五个是纯字段读,但也照这个规矩走 —— 免得下一个人加一个贵的信号时没有先例。
//  ③ **刻意不 markJobRan**:那个函数每次都 persist() + emitChange(),每分钟给所有窗口和已连
//     手机广播一份含 200 条 proposals 的完整快照 = 纯噪音。见 shared/butler.ts 的 JOB_RULES。
//
// ── 两样东西刻意**只在内存**里 ───────────────────────────────────────────────
//
//  · **驻留态**(`spells`):它计的是"app 开着且条件连续成立"的时长。落盘就会把 app 关着的
//    12 小时算进去,于是每天早上开机第一跳把所有 when 型规矩一次点着。这与 tasks.ts 的
//    `reconcileDanglingClock`(app 关着的时间不计入工时)是同一条纪律。
//  · **上次求值结果**(`evals`):每分钟每条规矩都在变,落盘等于每分钟写一次盘 + 广播。它的价值
//    在于回答"**现在**为什么没响",重启后为空是可接受的。
//
// 真正需要落盘的只有"响过没有"(rules 的 RuleState)—— 那是稀疏事件,而且开机不该重响。

import type { AttentionItem, RuleEvalView, RunRulesResult } from '../shared/butler'
import type { RuleSignal, ScheduleRule } from '../shared/rules'
import { isMuted } from './attention-plan'
import {
  getAttentionState,
  getPermissions,
  getRuleState,
  getRules,
  getSnapshot,
  markRuleFired,
  noteRuleFireKey
} from './butler'
import { listAttention, noteRuleItems } from './butler-attention'
import { decideButlerTool } from './butler-permissions'
import { runningTaskId, selectButlerTasks } from './butler-task-view'
import { notifyEvent } from './notify-event'
import { STALE_GAP_MS, buildRuleAskPrompt, evaluateRule, ruleAlert, type RuleFacts, type Spell } from './rules-plan'
import { getSnapshot as getTasks } from './tasks'

/** 每条规矩的驻留态(见文件头:进程内,不落盘)。key = 规矩 id。 */
const spells = new Map<string, Spell>()

/** 每条规矩上次求值的结果 —— 设置页那行「现在为什么没响」读它(见文件头:只在内存)。 */
const evals = new Map<string, { at: number; why: string; fired: boolean }>()

/**
 * `action:'attention'` 已经挂出去的条目,按规矩 id 索引 —— **冷却期间要把它留住**。
 *
 * ⚠️ 为什么记成品条目而不是"用 lastFiredAt 反推 id":条目 id 里的时刻必须和第一次挂出去时
 * **逐毫秒相同**,而 `markRuleFired` 盖的 `lastFiredAt` 走的是它自己的 `Date.now()` ——
 * 和这一跳的 `facts.now` 差几毫秒。反推出来的 id 每跳都不一样,于是 butler-attention 那套
 * "按 id 求差认新条目"会判定它每次都是新的 → **每 30 秒弹一次**(正是 AttentionItem 注释里
 * 警告的那个坑)。存下来是唯一可靠的做法。
 */
const held = new Map<string, { item: AttentionItem; at: number }>()

/**
 * `'at'` 型规矩挂出来的条目留多久。
 *
 * 和 when 型不一样:when 型有"条件"这个概念,所以能**精确**撤(条件一断就撤,见 liveItemFor);
 * 而 at 型是个一次性的到点事件,没有"还成立吗"可问 —— 只能像 butler-attention 的 dueItems
 * 那样给个 TTL,让它自然消失而不必用户逐条点「知道了」。数值也照那边(6 小时)。
 */
const AT_ITEM_TTL_MS = 6 * 3600_000

/**
 * ⚠️ **不要在这儿 import `sendToButler`**(butler-ipc.ts)—— 那会形成
 * `butler-jobs → butler-rules → butler-ipc → butler-jobs` 的模块环。同形的模块环
 * 安全的条件是"只在函数体里互相调用、模块顶层
 * 绝不取对面的值";但这条环多绕一层 ipc(它在模块顶层建 ipcMain 句柄),不值得赌。
 *
 * 所以用一个注入点:`index.ts` 起进程时把 `sendToButler` 塞进来。没塞就是"这一档没有 ask 能力",
 * 如实早返回而不是静默什么都不做。
 */
type Asker = (prompt: string) => void
let asker: Asker | null = null

/** 由 index.ts 在启动时接线(见文件里那段模块环的注释)。 */
export function setRuleAsker(fn: Asker): void {
  asker = fn
}

// ── 取数 ─────────────────────────────────────────────────────────────────────

/** 这批规矩总共引用了哪些信号 —— 只取这几个(成本纪律②)。 */
function signalsUsed(rules: readonly ScheduleRule[]): Set<RuleSignal> {
  const out = new Set<RuleSignal>()
  for (const r of rules) if (r.trigger.kind === 'when') out.add(r.trigger.signal)
  return out
}

/**
 * 读这一跳的事实。
 *
 * 每个信号包在 try 里、失败就进 `blind` —— 这套信号全是本机快照的纯读,"读不到"意味着 app
 * 本身已经坏了,但那时的正确行为是**不判、不响**(fail-closed,理由见 rules-plan.ts 文件头),
 * 而不是让整跳抛异常把后面所有规矩一起废掉。
 */
function readFacts(now: Date, rules: readonly ScheduleRule[]): RuleFacts {
  const used = signalsUsed(rules)
  const blind = new Set<RuleSignal>()
  const f: RuleFacts = {
    now: now.getTime(),
    running: false,
    open_today: 0,
    overdue: 0,
    inbox: 0,
    drafts: 0,
    attention: 0,
    muted: false,
    blind
  }

  // 待办那三个信号共用一次快照读(一次 getTasks + 一次 selectButlerTasks)。
  if (used.has('task_running') || used.has('open_today') || used.has('overdue')) {
    try {
      const snap = getTasks()
      f.running = !!runningTaskId(snap.clocks)
      if (used.has('open_today') || used.has('overdue')) {
        const sel = selectButlerTasks(snap.tasks, { scope: 'today', activeStates: snap.workflow.active, now })
        f.open_today = sel.total
        f.overdue = sel.overdue
      }
    } catch {
      for (const s of ['task_running', 'open_today', 'overdue'] as const) if (used.has(s)) blind.add(s)
    }
  }

  if (used.has('inbox') || used.has('drafts')) {
    try {
      const snap = getSnapshot()
      f.inbox = snap.proposals.length
      f.drafts = snap.replyDrafts.length
    } catch {
      if (used.has('inbox')) blind.add('inbox')
      if (used.has('drafts')) blind.add('drafts')
    }
  }

  // ⚠️ 唯一有重算成本的一个 —— 没人引用就绝不调(成本纪律②)。
  if (used.has('attention')) {
    try {
      f.attention = listAttention().length
    } catch {
      blind.add('attention')
    }
  }

  try {
    f.muted = isMuted(getAttentionState(), f.now)
  } catch {
    // 读不到静音状态时按"没静音"走:它只压 notify/ask_butler,而漏压一次的代价远小于
    // 因为读不到就把所有提醒都掐掉(那会让人以为功能坏了)。
  }
  return f
}

// ── 派发 ─────────────────────────────────────────────────────────────────────

/** 真触发时干的事。返回这条规矩要挂的 attention 条目(不是 attention 档就没有)。 */
function fire(rule: ScheduleRule, f: RuleFacts): AttentionItem | null {
  switch (rule.action.kind) {
    case 'attention':
      // 通知不在这儿发 —— 条目挂上去之后由 butler-attention 的 announce() 统一发(那儿传的
      // `src` 是对的:条目真在列表里,所以办掉它之后 🔔 里那条会自动跟着消失)。
      return ruleAlert(rule, f.now)

    case 'notify': {
      const { title, body } = rule.action
      // ⚠️ **绝不传 `attentionItem`**:它会把 key 同时当 `src` 用,而 renderer/notices.ts 的
      //    resolveHandled 会把"带 src 但不在 attention 列表里"的通知当场标成已读 —— 于是角标
      //    永不亮、通知悄悄变灰。这一档没有对应条目(有条目的是上面 'attention' 那一档)。
      //
      // key 带上 `f.now`:同一条规矩明天再响是**另一件事**,不该被今天那次的「点过了」连坐。
      // 这一档没有 attention 条目可去,落点就是秘书抽屉本身 —— 规矩是她在替你守的,
      // 而抽屉里那条同文的 🔔 记录是它唯一的"事后还能翻到"的地方。
      notifyEvent({
        key: `rule:${rule.id}:${f.now}`,
        title,
        body: body ?? '',
        level: 'warn',
        target: { kind: 'butler' }
      })
      return null
    }

    case 'ask_butler': {
      if (!asker) {
        console.log('[butler:rules] 没接上 asker,这条 ask 跳过', rule.id)
        return null
      }
      // 提示里不许点名一个会被拒的工具(butler-session.test.ts 有条同样的不变式)——
      // 所以现读一次权限,让 buildRuleAskPrompt 按档改口。
      const canPush = decideButlerTool('mcp__selena__push_notice', undefined, getPermissions()).allow
      asker(buildRuleAskPrompt(rule, f, canPush))
      return null
    }
  }
}

// ── 一跳 ─────────────────────────────────────────────────────────────────────

/**
 * 走一遍所有开着的规矩。**永不抛** —— 定时器回调里抛异常 = `app.exit(1)`(见 tasks-scheduler.ts
 * 那条),所以两层 try:外层保住 app,内层**逐条隔离**(一条坏规矩不该让后面所有规矩都不响)。
 *
 * 返回值给「立即检查一次」那颗按钮显示,也是 e2e 的抓手。
 */
export function runRules(now = new Date()): RunRulesResult {
  let rules: ScheduleRule[]
  try {
    rules = getRules().filter((r) => r.enabled)
  } catch {
    return { checked: 0, fired: 0, skipped: 0 }
  }
  // 成本纪律①:零规矩就一次快照都不读。
  if (rules.length === 0) {
    noteRuleItems([])
    return { checked: 0, fired: 0, skipped: 0 }
  }

  const facts = readFacts(now, rules)
  const items: AttentionItem[] = []
  let fired = 0
  let skipped = 0

  for (const rule of rules) {
    try {
      const { outcome, spell } = evaluateRule(rule, getRuleState(rule.id), spells.get(rule.id), facts, now)
      if (spell) spells.set(rule.id, spell)
      else spells.delete(rule.id)
      evals.set(rule.id, {
        at: facts.now,
        why: outcome.act === 'fire' ? '刚触发' : outcome.why,
        fired: outcome.act === 'fire'
      })

      if (outcome.act !== 'fire') {
        // 「'at' 型错过太久,今天作罢」那一条路:只写去重键,**不算一次触发**。
        if (outcome.fireKey) noteRuleFireKey(rule.id, outcome.fireKey)
        skipped += 1
        // ⚠️ 已经挂出去的条目在冷却/驻留不够那几跳要**留住** —— 否则一条刚挂上、他还没看的
        //    提醒会在下一跳自己消失。只有条件真的不成立/窗口关了才该撤(见 liveItem)。
        const live = liveItem(rule, spell, facts.now)
        if (live) items.push(live)
        continue
      }

      const item = fire(rule, facts)
      if (item) {
        items.push(item)
        held.set(rule.id, { item, at: facts.now })
      }
      markRuleFired(rule.id, outcome.fireKey)
      fired += 1
    } catch (e) {
      console.log('[butler:rules] 这条判不了,跳过', rule.id, e)
      skipped += 1
    }
  }

  noteRuleItems(items)
  return { checked: rules.length, fired, skipped }
}

/**
 * 已经挂出去的那条 attention 条目,这一跳还该留着吗。
 *
 * 这是两条要求的交点:
 *   · 「条件不再成立就自动撤掉」—— 他一开始计时,那条「现在没有在做的事」就该消失,不用点
 *     「知道了」(同 butler-attention 的 dueStillLive:「办完了还催我」是最快让人关掉提醒的体验);
 *   · 「冷却中别把已挂的撤掉」—— 一条刚挂上、他还没看的提醒不该在下一跳自己消失。
 *
 * 两种 trigger 的撤法**刻意不同**:
 *   · `when` 型看 `spell` —— 还有驻留段就说明条件此刻成立(evaluateRule 在条件不成立或窗口外
 *     都会清段),所以能**精确**撤;
 *   · `at` 型没有"还成立吗"可问(它是一次性到点事件),只能按 TTL 撤(见 AT_ITEM_TTL_MS)。
 */
function liveItem(rule: ScheduleRule, spell: Spell | undefined, now: number): AttentionItem | null {
  const rec = held.get(rule.id)
  if (!rec) return null
  if (rule.trigger.kind === 'when') {
    if (!spell) {
      held.delete(rule.id) // 条件断了/窗口关了 → 撤
      return null
    }
    return rec.item
  }
  if (now - rec.at > AT_ITEM_TTL_MS) {
    held.delete(rule.id)
    return null
  }
  return rec.item
}

/** 每条规矩上次求值的结果(设置页显示「现在为什么没响」)。 */
export function listRuleEvals(): Record<string, RuleEvalView> {
  const out: Record<string, RuleEvalView> = {}
  for (const [id, e] of evals) out[id] = { at: new Date(e.at).toISOString(), why: e.why, fired: e.fired }
  return out
}

/** 只给测试用:清掉进程内那三张表(它们跨用例会互相污染)。 */
export function resetRuleRuntime(): void {
  spells.clear()
  evals.clear()
  held.clear()
}

/** 驻留态的容差 —— re-export 给调用方/测试,免得它们去 import rules-plan 的内部常量。 */
export { STALE_GAP_MS }
