// ─────────────────────────────────────────────────────────────────────────────
// 首响应看门狗 —— 「发出去之后一直没动静」的唯一判据。两条 driver 共用一份。
// ─────────────────────────────────────────────────────────────────────────────
//
// 病:服务地址配错 / 网络断了 / VM 出不去外网时,消费循环一直 await、`busy` 永远为真,界面就是
// 「思考中…」无限转 —— 用户完全无从判断是在想、还是根本没连上。SDK 不给超时,只能自己看门。
//
// ⚠️ 这份代码 2026-08-29 之前**只长在 agent.ts 里**(= 只有 mac 本机那条 driver 有)。代价是
//    用户在 colima 引擎上撞到「VM 里连不上 api.anthropic.com」时,整整 245 秒一个字都没有,最后
//    只等到 CLI 自己吐的一句英文。抽到这里就是为了让 headless-query-driver(VM 那侧)也挂上同
//    一把钟 —— 判据只有一份,两条路不会再漂开。
//
// ⓘ 只**补一句话**,不自动中断:慢网络也可能是真的慢,停不停由用户决定。
//
// ══ 2026-09-10 大幅缩小职责,读之前先看这段 ═════════════════════════════════════════
// 这个文件原来的立论是「CLI 会**活着静默重试**:不吐消息、不退出、stderr 一个字不写」。
// **那句话对现在这版 SDK 已经不成立**,而它撑起的判据因此一直在误报。三条实测(SDK 版本
// 0.3.259 / CLI 2.1.259):
//
//  ① 思考期间有心跳:`system`/`thinking_tokens` 约 1.5 秒一条(SDKThinkingTokensMessage,
//     sdk.d.ts;文档原话点明它就是为了"API 此时只发 ping"这个场景存在的)。它经
//     agent-translate 的 liveUsage() 变成 `usage` 事件 —— 实质事件,**每 1.5 秒摘一次弦**。
//     所以「模型想得久」根本不可能触发这条报警,别再往那个方向归因。
//  ② 工具执行期间也有心跳:`tool_progress.heartbeat`(同样已接,→ `tool-heartbeat`)。
//  ③ 真连不上时**有明确信号**:`system`/`api_retry`(SDKAPIRetryMessage),带 attempt /
//     max_retries / retry_delay_ms / error_status / 11 值 error 枚举。此前全项目一处没接,
//     于是账单欠费、账号暂停、模型不存在这些**跟网络毫无关系**的错,统统被这里那句
//     「可能是网络不通」盖掉了。现在它在 agent-translate 里翻成一条说真话的 `notice`,
//     而 `notice` 是实质事件 → 顺带摘弦(真话说了就不再补猜测)。
//
// 于是这把钟剩下的职责只有**一段窗口**:从发出去到「首字节」(`message_start`)之间。
// 那段的长度由 prefill(输入 token 量)、排队、限流退避决定 —— agent-translate 里那条
// 「message_start 可以滞后 3-6s」的注释说的就是它。
//
// ⚠️ 别再拿 `effort` 当键(2026-09-10 短暂这么干过,当天改回来):effort 影响的是
//    `message_start` **之后**的思考时长,而那段有 ①的心跳、压根不会触发这里。按 effort 抬
//    阈值买的是相关性(爱选「仔细」的人也爱开大上下文),不是因果。真正相关的是上下文大小。
// ═══════════════════════════════════════════════════════════════════════════════════

import type { AgentEvent } from '../shared/agent'
import { isSubstantiveEvent } from './agent-helpers'
import { tickMs } from './test-clock'

/**
 * 等多久才喊。e2e 档缩到 3s(见 test-clock.ts):那条用例守的是「卡住了会给一句大白话」,
 * 不是「那句话在第 40 秒到」。后者由 agent-stall.test.ts 用假时钟钉住默认值。
 *
 * ⚠️ 是**函数**不是模块级常量:`tickMs` 读的是调用当时的 env,写成 `const X = tickMs(...)`
 *    会把值固定在**模块被 import 的那一刻**,单测里两档就各验不了一次。
 *
 * ⓘ 40 秒不是 20 秒(2026-09-10 抬的):它现在只盖「首字节之前」那一段窗口(见文件头),
 *   而 1M 上下文的 prefill 超过 20 秒是常态 —— 用户报的那次误报就是这个。真出事的形态
 *   已经由 `api_retry` 那条路当场说明,不再需要靠这把钟去抢时间。
 */
export function stallMs(): number {
  return tickMs(40_000, 3_000)
}

/** 这条事件对看门狗意味着什么:上弦 / 摘弦 / 不关它的事。 */
export type StallAction = 'arm' | 'clear' | 'none'

/**
 * 看门狗对一条出站事件的判据。**纯函数**,所以两条 driver 的行为差异不可能藏在这儿。
 *
 * ⚠️ 三条必须是 if/else 链,顺序也不能换:
 *  ① `compacting` —— 整理记忆是**真的会静默几十秒到几分钟**的(CLI 在这段时间里一条消息都不
 *     发:手动 `/compact` 那一轮从头到尾只有开头一条 status:'compacting',直到结束时的
 *     compact_boundary),而 150K 窗口压一次远不止 20 秒。不让路的话,「等了 20 秒还没有任何
 *     回应,可能是网络不通」会在每次整理记忆时准点误报 —— 用户报过的就是这条。它不中断任何
 *     东西,但它说的是假话。压完**重新上弦**:自动压缩发生在一轮中间,压完还要接着干。
 *     ⚠️ `compacting` 在 isSubstantiveEvent 里算"实质事件",所以这条**必须在第三条之前**、
 *        且不能和它并列 —— 否则刚上的弦当场被 'clear' 摘掉,压完之后的卡死就再也没人喊了。
 *  ② `busy:false` —— 一轮结束(含整理记忆的收尾)也下岗:没有下一句要等了,再喊就是无中生有。
 *     手动 `/compact` 到此为止靠的正是这条(它紧跟在 ①的 arm 之后)。
 *  ③ 其余实质事件 —— 有动静就摘弦。
 *
 * ⓘ 第三条**顺带**承担了一件关键的事,别把它当巧合优化掉:`api_retry` 在 agent-translate 里
 *   翻成一条 `notice`(说清是限流/过载/欠费/登录过期还是真的没连上),而 `notice` 是实质事件
 *   → 落到 ③ → 摘弦。于是「真话已经说了就不再补那句猜测」是自动成立的,不需要第四条分支。
 *   反过来说:**如果哪天把 api_retry 改成一种非实质事件**(或新造一种 kind),就必须在这里
 *   补一条显式分支,否则用户会先看到准确的「账号被暂停了」、再看到一句自相矛盾的
 *   「可能是网络不通」。整段背景在文件头那个 2026-09-10 的框里。
 */
export function stallAction(event: AgentEvent): StallAction {
  if (event.kind === 'compacting') return event.active ? 'clear' : 'arm'
  if (event.kind === 'busy' && !event.busy) return 'clear'
  return isSubstantiveEvent(event.kind) ? 'clear' : 'none'
}

export interface StallWatchdog {
  /** 上弦(发出一轮之后调一次)。重复调 = 重新计时。 */
  arm(): void
  /** 摘弦。会话结束 / 打断 / 收工都要调,定时器不该拖着进程。 */
  clear(): void
  /** 把一条出站事件喂进来(放在 driver 的**唯一出口**上,判据就不会漏掉某条路)。 */
  note(event: AgentEvent): void
}

/**
 * @param fire 到点了说什么 —— 参数是**秒数**,由这里从 ms 派生。写死过一次就会和常数漂开
 *             (fast 档下更是当场对不上),所以那句话里的数字必须来自这里。
 * @param ms   节拍,默认 {@link stallMs}。
 */
export function createStallWatchdog(fire: (stallSec: number) => void, ms: number = stallMs()): StallWatchdog {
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
      fire(Math.round(ms / 1000))
    }, ms)
    // 这把计时器不该拖着进程不退(同 remote-client 的调用超时)。
    timer.unref?.()
  }
  return {
    arm,
    clear,
    note(event) {
      const action = stallAction(event)
      if (action === 'arm') arm()
      else if (action === 'clear') clear()
    }
  }
}
