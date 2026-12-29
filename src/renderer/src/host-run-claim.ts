// ─────────────────────────────────────────────────────────────────────────────
// 把「这一路宿主执行」认到「时间线上那张 run_on_host 工具卡」上。RENDERER ONLY,纯函数。
// ─────────────────────────────────────────────────────────────────────────────
//
// ── 为什么配对在渲染层,而不是 main ───────────────────────────────────────────────
// 最干净的办法本来是让节点侧那个 in-process MCP handler 直接拿到 `tool_use_id` 一路带过来。
// **查过了,这条路不成立**:SDK 的 `tool()` 第二个参数在类型上就是 `extra: unknown`,而实际
// 跑的那个 CLI 二进制(2.1.259)里没有任何"调 in-process 工具时把 tool_use_id 塞进
// CallToolRequest / `_meta`"的痕迹。就算翻到了也不该用 —— 那是未文档、随版本漂的内部字段
// (同 设计文档 §10.1 的 MCP_TOOL_TIMEOUT 那一课)。
//
// 于是退到"按键配对"。而**渲染层是唯一同时拥有两样东西的地方**:工具卡(`agent:event` 折出来的)
// 和那两条广播(`hostExec:sync` / `hostExec:tab`)。放这儿,main 侧的协议一个字都不用改,只多
// 广播两个已经在手里的字段(runId / command)。
//
// ── 配对键为什么是 runId + 命令全文 ──────────────────────────────────────────────
//  · `runId` 把搜索范围收进**一段对话**——不然两段会话同时让她跑命令就是掷骰子;
//  · 命令全文来自广播,卡那头来自 `detail`(= `prettyJson(input)`,permission-core.ts,
//    **不截断**),所以 `detail.includes(JSON.stringify(command))` 是精确匹配,连命令里的
//    引号/换行都对得上(两边都走同一套 JSON 转义)。
//  · **不能拿 `label` 当键**:那是命令的 40 字截断版,`--only=a` 和 `--only=b` 截出来一样。
//
// ── 为什么是双向认领,而不是"卡一定先到" ────────────────────────────────────────────
// 两边根本不是一条流:工具卡走 `agent:event`,那条链在 App 里**攒批**之后才 reduce;广播是
// 另一条 IPC,收到就立刻 setState。所以"广播先到"是常态。赌时序 = 实时输出随机接不上。
//
// 双向的两头:
//  · 卡已经在了 → {@link claimHostRun} 当场合并;
//  · 卡还没画出来 → 进 `tab.pendingHostRuns` 排队,下一张工具卡落地时 {@link claimPendingHostRuns}
//    再来认一次。
//
// ── 一路会来好几条 ───────────────────────────────────────────────────────────────
// 开始同步 → 同步完(带耗时)→ pty 起来了(带 termId),三条**分属两条通道**、且前两条发生在
// termId 存在之前。所以认领的是 `HostRunSignal`(键 + 一块 patch),落到卡上是**合并**而不是
// 覆盖 —— 后到的 termId 不能把先到的 `sync` 抹掉,反之亦然。

import type { ExitReason } from '../../shared/api/terminal'
import { HOST_EXEC_MCP_TOOL } from '../../shared/host-exec'
import type { ChatItem, HostRunSignal, HostRunView, Tab } from './chat-types'

type ToolItem = Extract<ChatItem, { kind: 'tool' }>

/**
 * 待认领队列的上限。**不是性能考虑,是防漏**:一路的卡可能永远不会出现(比如那次调用发生在
 * 子代理内部 —— 桌面时间线上没有它的卡),那条记录就会一直排在队里,等到很久以后某张无关的
 * `run_on_host` 卡落地时被错认。只留最近几条,老的静默丢掉(丢掉的代价只是少一块实时输出,
 * tail 照常回到对话里)。
 */
const MAX_PENDING = 8

/** 这张卡是一次宿主执行吗。 */
function isHostExecCard(it: ChatItem): it is ToolItem {
  return it.kind === 'tool' && it.tool === HOST_EXEC_MCP_TOOL
}

/**
 * 这一条消息该落到哪张卡上。`-1` = 现在还没有能落的卡。
 *
 * 从后往前扫(最近的那张才是她刚发起的那次),四档,**越具体越优先**:
 *  ① termId 一模一样的卡 —— 当场返回。退出事件只认得 termId,这一档就是为它准备的;
 *  ② 还没主、命令全文对得上的卡(`byDetail`);
 *  ③ 已经有主、命令相同、还没结束的卡(`sameRun`)—— 同一路的后续消息走这儿,**哪怕卡已经
 *     `done`**(转后台的那种:工具早返回了,pty 还在跑);
 *  ④ 最近那张没主的卡(`fallback`)—— 兜 `detail` 缺席(从别处恢复的记录)和老版本 main 不给
 *     `command` 的情况。比不挂强,但不会跨过一张命令明确对得上的卡去抢。
 *
 * ②排在③前面是有意的:正常那三条消息里,同一路的后两条落地时**不存在**另一张命令相同的无主卡
 * (一次调用只有一张卡),所以②空着;②非空只可能是她把同一条命令又跑了一遍 —— 那时新卡才对。
 */
export function hostRunClaimIndex(items: readonly ChatItem[], command: string, termId?: string): number {
  const needle = command ? JSON.stringify(command) : ''
  let byDetail = -1
  let sameRun = -1
  let fallback = -1
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]
    if (!it || !isHostExecCard(it)) continue
    const run = it.hostRun
    if (run) {
      if (run.exit) continue
      if (termId && run.termId === termId) return i
      // 两边都报了 termId 却不是同一个 ⇒ 明确是另一路,不许合并。
      if (termId && run.termId) continue
      if (command && run.command === command && sameRun < 0) sameRun = i
      continue
    }
    if (it.done) continue
    if (needle && it.detail?.includes(needle)) {
      if (byDetail < 0) byDetail = i
    } else if (fallback < 0) fallback = i
  }
  if (byDetail >= 0) return byDetail
  if (sameRun >= 0) return sameRun
  return fallback
}

/** 把一条消息合并进第 `at` 张卡。**合并**不是覆盖:先到的 sync / 后到的 termId 都得留着。 */
function merge(items: readonly ChatItem[], at: number, sig: HostRunSignal): ChatItem[] {
  const it = items[at] as ToolItem
  const run: HostRunView = { ...(it.hostRun ?? {}), ...sig.patch, command: sig.command }
  const next = items.slice()
  next[at] = { ...it, hostRun: run }
  return next
}

/**
 * 队列去重 + 截断 + **就地合并**:同一路的第二条消息要并进队里那条,而不是排成两条 ——
 * 否则它们出队时会被 {@link hostRunClaimIndex} 分到两张卡上(第一条一挂,第二条就只剩
 * fallback 可挑了)。
 *
 * 认"同一路"的判据和上面同源:命令相同,且 termId 不冲突(没报过 termId 的那条随后补上 termId,
 * 正是最常见的一种)。
 */
function queue(prev: HostRunSignal[] | undefined, add: HostRunSignal): HostRunSignal[] {
  const list = prev ?? []
  const at = list.findIndex(
    (s) =>
      s.command === add.command &&
      (!s.patch.termId || !add.patch.termId || s.patch.termId === add.patch.termId)
  )
  const next =
    at >= 0
      ? list.map((s, i) => (i === at ? { ...s, patch: { ...s.patch, ...add.patch } } : s))
      : [...list, add]
  return next.length > MAX_PENDING ? next.slice(next.length - MAX_PENDING) : next
}

/** `pendingHostRuns` 空了就把这个键**删掉**,而不是留一个 `[]`(落盘比较/快照会多出一格)。 */
function withPending(tab: Tab, items: readonly ChatItem[], left: HostRunSignal[]): Tab {
  const next: Tab = { ...tab, items }
  if (left.length) next.pendingHostRuns = left
  else delete next.pendingHostRuns
  return next
}

/** 广播到了:能落就当场落,落不上就排队等那张卡。 */
export function claimHostRun(tab: Tab, sig: HostRunSignal): Tab {
  const at = hostRunClaimIndex(tab.items, sig.command, sig.patch.termId)
  if (at < 0) return { ...tab, pendingHostRuns: queue(tab.pendingHostRuns, sig) }
  const left = (tab.pendingHostRuns ?? []).filter(
    (s) => s.command !== sig.command || (s.patch.termId && sig.patch.termId && s.patch.termId !== sig.patch.termId)
  )
  return withPending(tab, merge(tab.items, at, sig), left)
}

/**
 * 新卡落地了:把队里等着的挨个再认一遍(每认一次都要重算落点,否则两路会挤到同一张卡上)。
 * 一条都没认到就原样返回 —— 这个函数在**每次** tool start 上都会跑一遍,不能凭空造新对象。
 */
export function claimPendingHostRuns(tab: Tab): Tab {
  const pending = tab.pendingHostRuns
  if (!pending?.length) return tab
  let items = tab.items
  const left: HostRunSignal[] = []
  for (const sig of pending) {
    const at = hostRunClaimIndex(items, sig.command, sig.patch.termId)
    if (at < 0) left.push(sig)
    else items = merge(items, at, sig)
  }
  if (items === tab.items) return tab
  return withPending(tab, items, left)
}

/**
 * 那一路 pty 结束了。
 *
 * 判成功的写法只有 `reason === 'exit' && code === 0`(见 ExitReason 的头注:被信号杀死时
 * exitCode 常常是 0)—— 这里只如实记下两个值,判断留给画面那一侧。
 *
 * 同时**把队里同一个 termId 的记录清掉**:一路已经结束、却从没认到卡的记录留着只会被后来
 * 某张无关的卡错认走,而它接上去也只能画一块黑屏。
 */
export function markHostRunExit(tab: Tab, termId: string, code: number, reason: ExitReason): Tab {
  const pending = tab.pendingHostRuns
  const left = pending?.filter((s) => s.patch.termId !== termId)
  const hit = tab.items.some((it) => it.kind === 'tool' && it.hostRun?.termId === termId)
  if (!hit) {
    if (!pending || left?.length === pending.length) return tab
    return withPending(tab, tab.items, left ?? [])
  }
  const items = tab.items.map((it) => {
    if (it.kind !== 'tool' || it.hostRun?.termId !== termId) return it
    // `detached` 一并撤掉:进程都退了,再说"仍在后台跑"就是一句假话。`sync` 留着 —— 那是
    // 这次执行**已经发生过**的事实,不随进程结束而失效。
    const { detached: _gone, ...rest } = it.hostRun
    return { ...it, hostRun: { ...rest, exit: { code, reason } } }
  })
  return withPending(tab, items, left ?? [])
}

/**
 * 这次调用**返回了**,但那一路 pty 还活着 ⇒ 它转后台了(host-exec.ts 的 DETACH_AFTER_EXEC_MS:
 * 进执行阶段 20 秒还没完,工具先把 tail 返回去,pty 接着跑)。
 *
 * 不需要为它加一条协议:"卡 done 了而 pty 没 exit"本身就是这件事的定义。反过来那一点点
 * 竞态(pty 的 exit 事件比 tool done 晚到)也不会留下假话 —— `markHostRunExit` 会把
 * `detached` 一起撤掉,而画面上"仍在后台跑"只认 `!exit && detached`。
 *
 * ⚠️ 只在**真的起了 pty** 的卡上打这个标。同步失败那种(只有 `sync`、从来没有 termId)也会
 * 走到 tool done,但它没有任何东西在后台跑。
 */
export function markHostRunDetachedIfAlive(item: ToolItem): ToolItem {
  const run = item.hostRun
  if (!run || !run.termId || run.exit || run.detached) return item
  return { ...item, hostRun: { ...run, detached: true } }
}
