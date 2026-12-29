import { CH } from '../shared/api/channels'
import { clearRunSuggestion } from './run-suggestion'
// 「这段对话此刻在不在跑」—— **电平**,不是边沿。
//
// `busy` 是个**边沿事件**:开跑时发一条 `busy:true`(agent.ts 的 `send()`),一轮结束发一条
// `busy:false`。中间那几分钟(她读文件、跑命令、想事情)一条 busy 都不会再有。
//
// 于是**任何"事后重建当前状态"的读法都必须有人记着电平**。第一版是从事件环里往回扫最后一条
// busy(`remote-chat.busyOf`),而扫的窗口是「上一次 `store:save` 之后」—— 渲染层在一轮里会
// 反复落盘,水位线一抬就把那条唯一的 `busy:true` 甩到窗口外面,于是手机点进一段**正在跑**的
// 对话读到的是 `busy: false`:「正在办…」那行不出现、「停一下」也没有(2026-08-05 用户实测,
// 截图里对话明明在跑)。这不是动画不生效,是状态是假的。
//
// ⚠️ **为什么不改成"扫整个环"**:环是有限的(EventRing 会丢老的),一段跑了十分钟的对话,
//    开头那条 `busy:true` 迟早被挤出去 —— 那只是把同一个洞推远一点,而推远的洞更难发现。
//    电平是 O(1) 的、也不会过期。
//
// ⚠️ **进程重启后是空的,而这正确**:run 和 main 同生共死,main 一重启就没有任何东西在跑。
//    空 Map ⇒ 处处 false ⇒ 没人在跑。不需要持久化。

/**
 * runId → 这一轮**从什么时候起**在跑(ms)。**只记在跑的那些**,不跑了直接删(map 不该随会话数
 * 无限长)。
 *
 * 记时刻而不只是 true:渲染层重载之后靠 {@link busySnapshot} 把 `running` 灌回去,标签上那个
 * 「已跑 N 分钟」得接着真实起点算 —— 拿重载那一刻当起点,一轮跑了十分钟的显示成刚开始,是一个
 * 会被误读的数。只在**第一次**变成在跑时盖章,中途的自愈不重置它(同渲染层 `startedAt` 的口径)。
 */
const busy = new Map<string, number>()

const markBusy = (runId: string): void => {
  if (!busy.has(runId)) busy.set(runId, Date.now())
}

/**
 * 从一条广播里认 busy。**挂在 `broadcast()` 那唯一的咽喉上** —— 每条 agent 事件都从那儿过
 * (主对话、秘书、手机开出来的那些,一条不漏),所以这里不会漏记。
 *
 * 非 `agent:event` 的通道、认不出的载荷一律无视 —— 它不是过滤器,是个旁听的。
 */
export function noteBroadcastForBusy(channel: string, payload: unknown): void {
  if (channel !== CH.agent.event) return
  const p = payload as Record<string, unknown> | null
  if (!p) return
  const runId = p['runId']
  if (typeof runId !== 'string' || !runId) return
  if (p['kind'] === 'busy') {
    if (p['busy'] === true) markBusy(runId)
    // 整理记忆的收尾**不是**一轮的终点(自动压缩发生在一轮中间,判据见 agent-events 的 busy)。
    // 这里跟着清的话,手机在压缩那几秒里看这段对话就是"闲着的" —— 而她正忙着。下面那条自愈
    // 迟早会把电平抬回来,但那要等她重新开口,中间这段空窗正是人会去点开看的时候。
    else if (p['reason'] !== 'compact') busy.delete(runId)
    return
  }
  // ★ 自愈:有几条路径会在**一轮中途**发出 `busy:false`(自动压缩上报的 compact_result、
  //   SDK 的 session_state_changed:idle),而 `busy:true` 一轮只发一条 —— 电平一旦被误清就
  //   再也回不来,这段对话在手机眼里就是闲着的(渲染层同一个洞:标签不转圈了)。
  //   所以"只有正在产出才会出现"的事件也当作一次 true。判据要严,理由见渲染层的 meansRunning:
  //   `notice`/`title`/`usage` 在一轮**结束之后**照样会来,收了就会错误点亮。
  if (meansRunning(p)) markBusy(runId)
}

/** 这条事件是不是「只有正在产出才会出现」的那种。与渲染层 chat-log.ts 的同名判据同一套。 */
function meansRunning(p: Record<string, unknown>): boolean {
  const kind = p['kind']
  if (kind === 'assistant-delta' || kind === 'thinking-delta' || kind === 'thinking-start') return true
  return kind === 'tool' && p['status'] === 'start'
}

/** 这段对话此刻在不在跑。不认识的 runId = 没在跑(而不是"不知道")。 */
export function isRunBusy(runId: string): boolean {
  return busy.has(runId)
}

/**
 * 这段会话被控制面确认**彻底没了**(窗口关了/项目移除/重新登录拆会话/远程连接判它已死)时调。
 *
 * ⚠️ 和"收到 `busy:false`"不是一回事:那是电平自己说"这一轮答完了",这儿是"再也没有
 *    `Query` 能来问了、也没有下一条广播能来纠正了"——电平的唯一出路(`session` 事件/
 *    `busy:false` 边沿)都要靠一条还活着的进程发出来。进程本身已经被控制面判了死刑的话,
 *    这条路径是它唯一还能被清掉的地方,不调就是一条永远卡在 true 的孤儿记录
 *    (手机上「进行中」长亮到你哪天重启这台机器为止)。
 */
export function clearRunBusy(runId: string): void {
  busy.delete(runId)
  // 同一个"会话彻底没了"的时刻,手机打底用的那行灰字也一并摘掉(见 run-suggestion.ts)。
  clearRunSuggestion(runId)
}

/**
 * 此刻在跑的那些 —— 给**中途入场**的客户端灌初值用(手机每次锁屏回来都是一次入场,
 * 而 busy 是边沿:只听边沿的话一段已经跑了五分钟的对话在它眼里是闲着的)。
 */
export function busyRunIds(): string[] {
  return [...busy.keys()]
}

/** 此刻在跑的那些 + 各自从什么时候起 —— 给桌面渲染层重载之后灌初值(`agent:live-levels`)。 */
export function busySnapshot(): Array<{ runId: string; since: number }> {
  return [...busy].map(([runId, since]) => ({ runId, since }))
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetRunBusyForTest(): void {
  busy.clear()
}
