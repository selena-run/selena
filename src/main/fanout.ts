// 「谁该收到这条推送」—— 唯一入口。
//
// 在这之前,tasks / butler / memory / 会议室插件各自写了一遍同一个
// `for (const win of BrowserWindow.getAllWindows())` 循环。四份拷贝的问题不是重复本身,
// 是**再多一种客户端时要记得改四处**(而且第五处广播出现时没人会想起来去改)。
//
// 现在窗口只是 peer 的一种。`addPeer` 让非窗口的客户端(手机远程)接进同一条扇出,
// 广播方一行都不用改。

import { BrowserWindow } from 'electron'
import { EventRing } from './event-ring'
import { noteButlerBroadcast, __resetButlerLogForTest } from './butler-log'
import { noteTabBroadcast, __resetTabLogForTest } from './tab-log'
import { clearJournal, journalUpTo, noteJournalBroadcast, __resetTabJournalForTest } from './tab-journal'
import { noteBroadcastForBusy, __resetRunBusyForTest } from './run-busy'
import { noteBroadcastForSuggestion, __resetRunSuggestionForTest } from './run-suggestion'
import { noteBroadcastForContext, __resetRunContextForTest } from './run-context'
import { noteBroadcastForBgWork, __resetBgWorkForTest } from './bg-work'
import { noteBroadcastForModel, __resetRunModelForTest } from './run-model'
import { noteSessionFilesFromEvent, __resetSessionFilesForTest } from './session-files'
import { ButlerViewManager } from './butler-view'
import { CH } from '../shared/api/channels'
import { stampAgentEvent } from '../shared/agent-events'

/** 一个能收推送的客户端。窗口由 broadcast 自己枚举,这里登记的是别的。 */
export interface Peer {
  /** 稳定标识。窗口是 `w:<webContentsId>`,远程设备是 `r:<deviceId>` —— **按身份算,不按连接算**。 */
  readonly id: string
  /** `seq` 是这条广播的全局序号 —— 客户端记住它,断线重连时报上来续传(见 event-ring)。 */
  send(channel: string, payload: unknown, seq: number): void
  /** false ⇒ 下一次广播时被摘掉。 */
  alive(): boolean
}

const extra = new Map<string, Peer>()

/**
 * 最近广播过的东西,带序号。**只服务远程** —— 窗口断不了(它和 main 同生共死),
 * 而手机会:iOS 连后台标签页都会丢弃,重连回来必须补上错过的那一段。
 */
const ring = new EventRing()

/** `after` 之后错过的那些(见 EventRing.since 的语义,尤其 `gap`)。 */
export function backlogSince(after: number, channels?: ReadonlySet<string>): ReturnType<EventRing['since']> {
  return ring.since(after, channels)
}

/**
 * **水位线** —— 渲染层最后一次把日志写进 `selena-state.json` 时,事件流走到哪儿了。
 *
 * 冷底稿(磁盘上 tab-cold/ 里每 tab 一份)只写到这儿为止,之后的实时内容在环里。两者的接缝必须
 * **精确**:少接一段是"看着完整其实缺了一轮",多接一段会重复画(`pushEvent` 不幂等)。
 * 靠时间戳猜是猜不准的,而这个数是确定的 —— 渲染层的日志只有 `store:save` 一个入口能到 main。
 */
let watermark = 0
/**
 * 有没有落过盘。**和 `watermark === 0` 不是一回事** —— 后者还可能是"落盘那一刻恰好一条
 * 事件都还没有",而那时之后发生的事是真该补的。用一个数当两种含义,窄但真实的一类洞。
 */
let savedOnce = false

export function noteStateSaved(): void {
  watermark = ring.latest()
  savedOnce = true
  // 窗口补齐用的那份落盘日志同一刻清空 —— 冷底稿追上来了(见 tab-journal.ts)。
  clearJournal()
}

/** 这个进程收到过渲染层的落盘吗 —— 没有的话"冷底稿就是全部",不存在"断了"。 */
export function stateSavedOnce(): boolean {
  return savedOnce
}

export function stateWatermark(): number {
  return watermark
}

/**
 * 某个窗口是从哪个序号开始收到实时广播的。
 *
 * 用来给渲染层算"补齐范围",而且**避开重复**:窗口从存在的那一刻起就收得到每一条广播,
 * 所以它只缺 `(水位线, 建窗口那一刻]` 这一段 —— 再往后的它已经收过了,补了就是重复画
 * (`applyEvent` 不幂等,重放一条 tool start 会多一张卡)。
 */
const windowStart = new Map<number, number>()

export function noteWindowOpened(webContentsId: number): void {
  windowStart.set(webContentsId, ring.latest())
}

export function forgetWindow(webContentsId: number): void {
  windowStart.delete(webContentsId)
}

/**
 * 这个窗口错过的那一段 —— 窗口关着的时候(手机在用)发生的事,只含主对话的 `agent:event`。
 *
 * 没有它的话,那段内容**永久看不到**:渲染层的日志只在窗口活着时写盘,所以它不在
 * 冷底稿(tab-cold/)里。
 *
 * 来源是 `tab-journal.ts`(水位线之后那段的落盘版),**不是事件环** —— 环只活在内存里,
 * 重启之后它是空的;而且环这一版要求「这个进程落过盘」(`savedOnce`),否则分不清水位线 0
 * 是「什么都没错过」还是「错过了全部」,于是重启后开窗前手机上聊的那些一条都补不回来
 * (2026-12-10)。日志在 `store:save` 时清空,所以它天然就是「冷底稿之后」那一段,不用再拿
 * 水位线去截。`upTo` 照旧截:再往后的这个窗口实时收过了(`applyEvent` 不幂等)。
 */
export function catchUpFor(webContentsId: number): { events: unknown[]; gap: boolean } {
  const upTo = windowStart.get(webContentsId)
  // 没登记过(不该发生)⇒ 什么都不补。宁可少补也不能重复画。
  if (upTo === undefined) return { events: [], gap: false }
  return journalUpTo(upTo)
}

/** 接一个非窗口客户端进扇出。同 id 重复登记 = 替换(重连时就是这个语义)。 */
export function addPeer(peer: Peer): void {
  extra.set(peer.id, peer)
}

export function removePeer(id: string): void {
  extra.delete(id)
}

/** 当前接着的非窗口客户端数(桌面上那颗状态药丸要用)。 */
export function peerCount(): number {
  return extra.size
}

/** 推给所有窗口 + 所有已登记的客户端。任何一个抛错都不能影响其余。 */
export function broadcast(channel: string, payload: unknown): void {
  // 时间线条目的时刻(聊天里提问 / 回复挂的时间)盖在这里:唯一的咽喉,而且早于入环 ——
  // 环里那份和发出去的是同一个对象,补齐 backlog 重放时拿到的是原始时刻(见 AgentEventStamp)。
  if (channel === CH.agent.event) payload = stampAgentEvent(payload, Date.now())
  // ⚠️ **在发之前记 busy 电平**,而且记在这儿而不是某个调用方那儿:这是所有 agent 事件唯一
  //    的咽喉,挂在这里就一条都不会漏。理由(以及"为什么不能事后从环里往回扫")见 run-busy.ts。
  noteBroadcastForBusy(channel, payload)
  // 同一个咽喉、同一个理由:「猜你下一句」也是手机中途入场要灌的初值(见 run-suggestion.ts)。
  noteBroadcastForSuggestion(channel, payload)
  // 同上:「记忆 N%」的分子分母(见 run-context.ts)。
  noteBroadcastForContext(channel, payload)
  // 同上:这段对话实际在用哪个模型(见 run-model.ts)。
  noteBroadcastForModel(channel, payload)
  // ⚠️ 后台活是**另一条**电平,不是上面那条的一部分:`busy` 说的是"这一轮在不在跑",而派出去
  //    的子代理跨轮活着 —— 那两分钟里 busy 是 false 而她在办事。理由见 bg-work.ts。
  noteBroadcastForBgWork(channel, payload)
  // 同一个理由挂第二件事:她碰过哪些文件 —— 手机端打开文件的授权集合(见 session-files.ts)。
  // 挂在广播口而不是产生事件的那几处,是因为后者有好几个入口,漏一个的表现是"手机上那一行
  // 点不开",而没有任何报错说得出为什么。
  if (channel === CH.agent.event) noteSessionFilesFromEvent(payload)
  // ⚠️ **无论有没有人连着都要记。** 手机正是在"没连着"的那段时间里错过东西的 ——
  // 只在有 peer 时记,等于永远补不上任何东西。
  //
  // ⚠️ 这一步**必须在发给窗口之前**:窗口那边现在也拿序号了(秘书历史打底要靠它接缝,
  //    见 butler-log.ts),而序号只有 `ring.push` 之后才有。原先的顺序是先发窗口后 push,
  //    于是窗口收到的那条永远比它自己的序号早一步 —— 接缝按 `> seq` 筛,差一步就是
  //    「刚说的那句话在历史打底之后又出现一遍」。
  const seq = ring.push(channel, payload)
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload, seq)
  }
  // ⚠️ 2026-10-04(Stage 3e 收尾补的坑):秘书摘成独立 `WebContentsView` 之后,它不在
  // `BrowserWindow.getAllWindows()` 里——上面那个循环天生枚举不到它。这条广播是 agent/tasks/
  // butler/memory 事件唯一的咽喉(文件头注写的"再多一种客户端时要记得改这一处"),秘书这个
  // 新客户端不补进来的话,`<ButlerHub>` 的 `window.api.agent.onEvent` 等订阅永远收不到任何
  // 实时推送——聊天框安安静静,等多久都不会长出回答,也不报错。按 webContents 直接发送
  // (不走 `Peer`/序号续传那一套):秘书是懒创建、跟主窗口同生共死的本地文档,不是手机那种
  // 会断线的远程客户端,不需要 `ring`/`catchUpFor` 那套补课机制。
  for (const mgr of ButlerViewManager.all()) {
    const wc = mgr.webContents()
    if (wc && !wc.isDestroyed()) wc.send(channel, payload, seq)
  }
  // 秘书那一段还要另存一份**权威日志**(环只有 1500 条尾巴,拼不出一段对话)。放在 `ring.push`
  // **之后**是因为它要的正是这条广播的序号 —— 手机拿它当"历史到哪儿为止"的接缝,而序号只有
  // 这里知道。理由的完整版在 butler-log.ts 的文件头。
  noteButlerBroadcast(channel, payload, seq)
  // 主对话那半边的权威日志,同一个挂点规矩(序号只有这里知道)。按 tabId 分桶,和秘书那份
  // 互不打架 —— 理由的完整版在 tab-log.ts 的文件头。
  noteTabBroadcast(channel, payload, seq)
  // 窗口补齐那份(跨重启的),同一个挂点规矩 —— 它也要这条的真序号去和建窗口那一刻对接缝。
  noteJournalBroadcast(channel, payload, seq)
  if (extra.size === 0) return
  for (const peer of [...extra.values()]) {
    if (!peer.alive()) {
      extra.delete(peer.id)
      continue
    }
    try {
      peer.send(channel, payload, seq)
    } catch {
      // 一个客户端的 socket 挂了,不能让别人收不到这条广播。
      extra.delete(peer.id)
    }
  }
}

/** 测试用 —— 生产里这是进程级单例。 */
export function __resetPeersForTest(): void {
  extra.clear()
  __resetRunBusyForTest()
  __resetRunSuggestionForTest()
  __resetRunContextForTest()
  __resetRunModelForTest()
  __resetBgWorkForTest()
  __resetButlerLogForTest()
  __resetTabLogForTest()
  __resetTabJournalForTest()
  __resetSessionFilesForTest()
  ring.reset()
  watermark = 0
  savedOnce = false
  windowStart.clear()
}
