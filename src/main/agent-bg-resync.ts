// ─────────────────────────────────────────────────────────────────────────────
// 后台电平补拍看门狗 —— 「标签上那圈慢转的轨道灭不掉」的唯一出路。两条 driver 共用一份。
// ─────────────────────────────────────────────────────────────────────────────
//
// 病:`bg-tasks`(SDK 的 `background_tasks_changed`)是一条**电平**,整盘替换。它的好处写在
// agent-events.ts 上(漏一条边沿不会把指示灯焊死),代价是**它自己丢一帧就没有任何东西能纠正**:
// 最后那份"全干完了"的空快照没到,`Tab.bgTasks` 就一直停在 2 件,标签上那颗点永远慢转。
// App.tsx 里那句「bgTasks 和 running 不一样,它**没有自愈**」说的就是这个 —— 今天唯一会清零的
// 路径是关标签时确认子进程真死了,人不动手它不会好。2026-10-09 用户报的就是这条。
//
// ── 为什么不是"和边沿流对账" ────────────────────────────────────────────────────
// 因为 SDK 明令禁止。`sdk.d.ts` 那条 `SDKBackgroundTasksChangedMessage` 的文档原话:
// 「Ordering relative to the bookends for the same transition is unspecified … and the payload
// carries ids only, so **do not correlate it with the edge stream**.」拿 `subtask` 的终态去给
// 电平补刀不只是有风险,是直接违反契约 —— 而且那正是 2026-09-29 已经踩过一次的坑的镜像。
//
// ── 出路:SDK 自带一个补拍入口 ──────────────────────────────────────────────────
// 同一段文档的最后一句给了答案:
//   「A host that **re-initializes an already-running process** (a repeated `initialize` control
//    request) is sent a snapshot of the current set right behind the success response to that
//    request, **even when it is empty**, so it need not wait for a change.」
// 它暴露成 `Query.reinitialize()`(`sdk.d.ts` 的 Query 接口)。所以这里不发明任何启发式:
// **再问一次权威**,拿回来的快照顺着现成的那条路(agent-translate → `bg-tasks` → chat-log 的
// reducer)把 `Tab.bgTasks` 冲正。渲染层一行不用改。
//
// ⓘ 落点全在 driver 边界**之下**(两条 driver 各自持有自己的 `Query`),所以 driver.ts 的契约、
//   transport/serve/remote-client 那三层 wire 一个字都不用动 —— 远程会话的补拍在节点自己那侧完成。
//
// ── 为什么要等,不能收工就打 ────────────────────────────────────────────────────
// `reinitialize()` 不是免费的。它的文档注明会重新注册 hooks,并且**把 CLI 正在等的 hook 回调就地
// 结掉**:「denying a pending PreToolUse with a retry notice … Expect one denied-then-retried tool
// call or one prompt to re-send if the call races an unanswered hook.」而后台任务跑着的时候,
// 后台子代理**照样在调工具**、照样过 PreToolUse。每轮收工就打一发 = 定期给后台活掷一次骰子。
//
// 所以判据是「这段会话**彻底静默**了 N 秒」:真有活在跑的会不断发 `subtask`/`tool-heartbeat`
// (每来一条就续期,永远走不到这儿),真卡住的一个字都不发。这个阈值不是拍脑袋的数,它就是
// 上面那笔代价的闸门。
//
// ⓘ 误触发无害:真有活在跑时打一发,回来的是同一份非空快照,不会错杀。
//
// ── 三条纪律 ────────────────────────────────────────────────────────────────────
// ① **只在主循环闲着的时候打。** 前台在跑时标签画的是前台那道快弧(chat-views.tsx 里
//    `t.running ? 快弧 : 慢转`),陈旧的后台清单根本看不见 —— 而那一刻恰恰是上面那笔代价最贵的
//    时候(真有工具调用卡在 hook 上)。没有收益、风险最高,不打。
// ② **一轮静默期只打一发。** 补拍回来的快照自己也是一条 `bg-tasks`,会把弦重新上满 —— 不设这道
//    闸,一个安静跑十分钟的后台 bash 会让我们每 N 秒打一发,直到它结束。额度在下一次
//    `busy:true`(= 新一轮)时续上:每一轮给一次纠正机会,够了。
// ③ **`session` 事件清零。** 和 chat-log.ts / bg-work.ts 同一条既有纪律(电平按 CLI 进程算,
//    启动时不发任何东西),顺带把补拍额度也还回来 —— 新进程值得一次新的机会。只认
//    `procStart !== false` 的那条:init 每一轮都来,不是一个进程一条。

import type { AgentEvent } from '../shared/agent'
import { tickMs } from './test-clock'

/**
 * 静默多久才补拍。e2e 档缩到 3s(见 test-clock.ts):那条用例守的是「卡住的灯会自己灭」,
 * 不是「它在第 60 秒灭」。后者由 agent-bg-resync.test.ts 用假时钟钉住默认值。
 *
 * ⚠️ 是**函数**不是模块级常量,理由同 `stallMs()`:`tickMs` 读的是调用当时的 env。
 *
 * ⓘ 60 秒比首响应看门狗的 40 秒更长,是刻意的:那把钟赶的是"用户正盯着屏幕等回话",这把钟
 *   纠的是一个**没人在等**的指示灯。晚一分钟灭没有代价,而多等一会儿能让更多"其实在正常跑"
 *   的后台活自己把弦续掉,少掷一次 hook 的骰子(见文件头那条代价)。
 */
export function bgResyncMs(): number {
  return tickMs(60_000, 3_000)
}

/** 看门狗攒的全部状态。**只有这三格** —— 多一格就得解释它为什么不会和电平漂开。 */
export interface BgResyncState {
  /** 主循环此刻在不在跑(`busy` 电平)。 */
  busy: boolean
  /** 最近一份 `bg-tasks` 快照里**非 ambient** 的件数。判据只认它,不认任何边沿。 */
  bg: number
  /** 这一轮静默期已经补拍过了 —— 下一次 `busy:true` / `session` 之前不再打(纪律②)。 */
  resynced: boolean
}

export const INITIAL_BG_RESYNC_STATE: BgResyncState = { busy: false, bg: 0, resynced: false }

/**
 * 判据的前一半:一条事件怎么推进状态。**纯函数**,所以两条 driver 的行为差异不可能藏在这儿
 * (同 `stallAction` 的立论)。
 *
 * ⚠️ `ambient` 的不算 —— SDK 要求宿主把杂务排除在活动指示器之外,而这把钟纠正的正是那个指示器。
 *    算进去的话,秘书的后台巡检会让每条会话都"有后台活",于是每一轮静默都白打一发。
 */
export function nextBgResyncState(s: BgResyncState, e: AgentEvent): BgResyncState {
  if (e.kind === 'busy') {
    // 新一轮开跑 ⇒ 补拍额度续上(纪律②)。收工不动额度:这一轮已经打过就不该再打。
    return { ...s, busy: e.busy, resynced: e.busy ? false : s.resynced }
  }
  if (e.kind === 'bg-tasks') {
    return { ...s, bg: e.tasks.filter((t) => !t.ambient).length }
  }
  if (e.kind === 'session') {
    // 新的 CLI 进程 ⇒ 上一个进程的后台活跟着没了,额度也还回来(纪律③)。
    // ⚠️ 只认 `procStart`:init 每一轮都来,同一个进程里的那几条不能清(见 agent-events 的 `session`)。
    return e.procStart === false ? s : { ...s, bg: 0, resynced: false }
  }
  return s
}

/**
 * 判据的后一半:这个状态该不该把弦挂上。三个条件都写在文件头的纪律里。
 */
export function shouldArmBgResync(s: BgResyncState): boolean {
  return !s.busy && s.bg > 0 && !s.resynced
}

export interface BgResyncWatchdog {
  /** 摘弦。会话拆了要调,定时器不该拖着一条死会话。 */
  clear(): void
  /** 把一条出站事件喂进来(放在 driver 的**唯一出口**上,判据就不会漏掉某条路)。 */
  note(event: AgentEvent): void
}

/**
 * ⓘ 刻意**没有** `arm()`:这把钟完全由事件驱动,外部没有任何一个时刻该说"现在开始等"
 * (对比 `createStallWatchdog` —— 那把钟是 `send()` 那一下人为上弦的)。
 *
 * **每一条事件都会重新计时**(只要此刻该挂弦),这正是"彻底静默 N 秒"的实现:不筛
 * `isSubstantiveEvent`,因为在"主循环闲着"这个前提下,任何一条事件都只可能来自后台那几件活
 * —— 它们都是活着的证据。
 *
 * @param fire 到点了做什么(调用方填 `q.reinitialize()`)。**不传秒数**:这把钟不说话,
 *             没有任何一句用户可见的文案需要和节拍对齐。
 * @param ms   节拍,默认 {@link bgResyncMs}。
 */
export function createBgResyncWatchdog(fire: () => void, ms: number = bgResyncMs()): BgResyncWatchdog {
  let state = INITIAL_BG_RESYNC_STATE
  let timer: ReturnType<typeof setTimeout> | null = null
  const clear = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const arm = (): void => {
    clear()
    timer = setTimeout(() => {
      timer = null
      // 先记账再开火:补拍回来的那份快照自己也是一条 `bg-tasks`,会立刻走一遍 note() ——
      // 额度没先扣掉的话它当场把弦重新上满,就成了每 N 秒一发的长明灯(纪律②)。
      state = { ...state, resynced: true }
      fire()
    }, ms)
    // 这把计时器不该拖着进程不退(同 agent-stall / remote-client 的调用超时)。
    timer.unref?.()
  }
  return {
    clear,
    note(event) {
      state = nextBgResyncState(state, event)
      if (shouldArmBgResync(state)) arm()
      else clear()
    }
  }
}
