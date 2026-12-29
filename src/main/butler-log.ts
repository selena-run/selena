// 秘书对话的**权威日志** —— MAIN PROCESS ONLY.
//
// ## 为什么非有它不可
//
// 秘书对话此前**在任何地方都不落盘**,而且连一份进程级的权威副本都没有:
//  · 桌面抽屉的那段是渲染层的 `useState(() => emptyTab(BUTLER_RUN_ID))`,纯内存;
//  · `butler-session` 不带 sessionId、不 resume,所以 CLI 那边也没有可回放的记录;
//  · `selena-state.json` 的 `tabs[]` 只装主对话。
//
// 于是它唯一的存在形式是「桌面那个窗口的内存 + main 里 1500 条的事件环」。后果有两个,
// 第二个是用户实测报上来的:
//  ① 桌面重启 → 秘书对话清空(在电脑前看不出来,因为那个窗口一直没关);
//  ② **手机上永远看不到历史**。主对话有 `chat.open` 拼冷底稿,秘书这一屏从来没有对应的东西,
//    `ButlerView.lines` 从空数组开始、只靠广播往里加。PWA 下必现 —— 游标存在 sessionStorage
//    里,从主屏图标启动是一个新的 browsing context,游标读到 0,而 `hello{since:0}` 在服务端
//    是**显式不补**的(见 remote-server 的那行三元)。
//
// 这个文件就是那份权威副本。**main 同时是广播的作者**,所以它比主对话那套简单得多:不存在
// 「冷底稿写到哪、环从哪接」的猜测(那边的日志作者是渲染层,只能靠 `store:save` 当水位线)——
// 这里日志和广播是同一次调用里发生的,接缝精确到序号。
//
// ## 三条刻意的选择
//
// ① **挂在 `fanout.broadcast` 上,不挂在 butler-session 的 emit 上。** 那是所有 agent 事件
//    唯一的咽喉(`noteBroadcastForBusy` 已经用了同一个位置,理由一样):秘书的事件不只来自
//    对话,还有后台巡视、常驻规矩、主动提醒那几条路。挂在咽喉上,以后新增的发射点自动进日志。
//
// ② **存折叠后的 `Line[]`,不存原始事件。** 一轮活跃对话是几百条 delta,存原始事件等于把
//    几百 KB 的 token 碎片写进盘;而 `pushEvent` 折出来的是几行。更要紧的是**忠实性**:
//    一轮被打断时 SDK 那条权威的 `assistant-text` 根本不会来(它来自流结束后的 `assistant`
//    消息),那半句话只存在于 delta 里 —— 存"去掉 delta 的原始事件"会把它整段丢掉,而折叠后的
//    行里它还在(就是那个 `live` 气泡)。折叠用的是 shared 那一份 `pushEvent`,所以盘上、
//    桌面上、手机上是**同一套读法**。
//
// ③ **读回来要 coerce。** 盘上的东西一律 UNTRUSTED(旧版本、手工改过、写坏了)。这里认不出的
//    行**整行扔掉**而不是补个默认值 —— 一行对话缺了 `who` 就没有"合理的默认"可言,而
//    `msgHtml` 拿到一个野 `who` 会画出一个谁都不认识的气泡。

import { app } from 'electron'
import { join } from 'path'
import { BUTLER_RUN_ID } from '../shared/butler'
import { MAX_LINES, pushEvent, type Line } from '../shared/chat-lines'
import { coerceLines } from './line-log'
import { createWriter, readJson } from './store-file'
import { CH } from '../shared/api/channels'

/** 落盘格式的版本。形状真变了才 +1(纯追加字段不用)。 */
const LOG_VERSION = 1

interface Persisted {
  version: number
  lines: Line[]
  /**
   * 折进 `lines` 的**最后一条广播的序号**。
   *
   * 手机拿它当接缝:`seq <= 这个数` 的实时事件已经在历史里,必须丢掉 —— `pushEvent` 不幂等,
   * 重放一条 tool start 会多出一张卡。
   *
   * ⚠️ **落盘的这个数跨进程没有意义**(序号是 `EventRing` 的进程内计数器,重启从 0 重新数),
   * 所以 `load()` 读回来时把它**清成 0**。留着才是真的错:重启后环从 1 开始数,而盘上那个数
   * 可能是 8000 —— 手机会把之后**每一条**实时事件都当成"已经在历史里"而丢掉,表现是
   * 「历史看得见,但她现在说的话一个字都不出来」。
   */
  seq: number
  /**
   * 最近一次 SDK 会话的 id —— 「继续」那颗按钮唯一的凭据。
   *
   * 它**跨进程有意义**(和 `seq` 相反):CLI 那边的记录以 sessionId 为名活在磁盘上,重启之后
   * 拿它 resume 仍然接得上。所以这一条读回来要留着。
   *
   * 秘书**默认不 resume**(她的需求零碎,上一段的上下文多半是噪音),这个字段只在用户明确
   * 按下「继续」时才被用到。
   */
  lastSessionId?: string
}

function coerce(raw: unknown): Persisted {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  // seq 清 0 —— 理由见 Persisted.seq 上那条 ⚠️。lastSessionId 相反,留着(理由见它上面)。
  const last = o['lastSessionId']
  return {
    version: LOG_VERSION,
    lines: coerceLines(o['lines'], MAX_LINES),
    seq: 0,
    ...(typeof last === 'string' && last ? { lastSessionId: last } : {})
  }
}

function logPath(): string {
  // 刻意**不塞进 butler.json**。那份是设置(名字/人设/权限/待裁决),读写节奏完全不同:
  // 对话每一轮都在长,设置几天不动一次 —— 混在一个文件里等于每轮对话都把整份设置重写一遍,
  // 而那份文件里有用户手打的人设,多一次写就多一次写坏的机会。
  return join(app.getPath('userData'), 'butler-log.json')
}

let state: Persisted | null = null

function load(): Persisted {
  if (state) return state
  state = readJson(logPath(), coerce)
  return state
}

const writer = createWriter(logPath, () => load())

/**
 * 吃一条广播 —— **由 `fanout.broadcast` 在 `ring.push` 之后调**,所以 `seq` 是这条广播的真序号。
 *
 * 只认秘书那一段(`agent:event` + `runId === BUTLER_RUN_ID`);别的原样放过。
 */
export function noteButlerBroadcast(channel: string, payload: unknown, seq: number): void {
  if (channel !== CH.agent.event) return
  const ev = payload as Record<string, unknown> | null
  if (!ev || typeof ev !== 'object' || ev['runId'] !== BUTLER_RUN_ID) return
  const s = load()
  s.lines = pushEvent(s.lines, ev)
  s.seq = seq
  // SDK 那条 `session` 事件本来就一直在广播里流过,只是从来没人接 —— 接住它,「继续」
  // 才有东西可 resume。放在这里而不是 butler-session 里,理由和整份日志一样:咽喉只有一个。
  if (ev['kind'] === 'session' && typeof ev['sessionId'] === 'string' && ev['sessionId']) {
    s.lastSessionId = ev['sessionId']
  }
  // ⚠️ **delta 不安排落盘。** 一轮几百条 delta,每条都 schedule 等于把这个文件在一轮里写
  //    上百遍(去抖只合并同一个 250ms 窗口内的)。而 delta 折出来的东西**下一条非 delta 事件
  //    一定会带上**(它改的是同一个 `live` 气泡,而 `assistant-text` / `result` / `busy` 紧跟
  //    在后面),所以跳过它们不会少存任何内容 —— 最坏情况是"最后半句话晚 250ms 上盘"。
  //
  //    `busy` 这条**要留**:它是一轮的收尾(`pushEvent` 认不出它、不会加行),但它正是
  //    「这一轮完了,该落盘了」这个时刻唯一可靠的信号。
  if (ev['kind'] === 'assistant-delta' || ev['kind'] === 'thinking-delta') return
  writer.schedule()
}

/** 手机要的那份:折好的行 + 接缝序号。`seq` 为 0 = 这次运行里她还没说过话。 */
export function butlerHistory(): { lines: Line[]; seq: number } {
  const s = load()
  return { lines: s.lines, seq: s.seq }
}

/** 「继续」要 resume 的那一段。没有(从没说过话 / 日志是空的)就返回 null。 */
export function lastButlerSessionId(): string | null {
  return load().lastSessionId ?? null
}

/** 单测用 —— 生产里这是进程级单例。 */
export function __resetButlerLogForTest(): void {
  state = null
}
