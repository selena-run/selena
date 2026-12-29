// 撞 5 小时额度 → 停车 → 到点自动续跑。判定全在 shared/limit-resume.ts,这里是 IO 半边:
// 停车表 + 落盘 + 定时器 + 广播。
//
// ── 信号从哪来 ──────────────────────────────────────────────────────────────
// 翻译层每次被拒都发一条 `rate-limited`(不走 notice 那道边沿闸,理由见 agent-translate),
// ipc-context 的 onEvent 截下来交给 `noteRateLimited`,**不广播**。本机 / 远程节点两条 driver
// 共用同一个翻译层,所以都覆盖到(远程节点要跑新 bundle 才会发这条,旧节点就是不续跑,不会更坏)。
// 另一路:一轮被 `<synthetic>` 的 error:'rate_limit' 掐断时,翻译层拿最近一次 rejected 的窗口/
// resetsAt 补发一条带 `cutTurn` 的 —— 后台子代理撞墙时主线常是空闲的,真正被打断的是随后叫醒
// 她的那一轮,而那一轮不一定再有 rate_limit_event(2026-12-11 实测)。
// ⚠️ 这块的代价:这一刻撞墙主线是空闲的、而后台子代理撞墙后**没有**叫醒她 —— 仍然不停车。
//
// ── 为什么落盘 ──────────────────────────────────────────────────────────────
// 5 小时里 Selena 被重启 / 打新包是常事。只靠内存里一个 setTimeout,重启一次这段任务就永远停着了,
// 而界面上没有任何东西提醒你它本来要自己接着跑。
//
// ── 为什么不只靠 setTimeout ─────────────────────────────────────────────────
// 笔记本合盖睡眠时定时器不走(macOS 上 Chromium 的定时器按单调时钟算,睡眠期间不计),醒来后
// 要晚一个睡眠时长才响。判据一律是「墙钟 ≥ fireAt」,定时器只是叫醒自己的手段之一:
// 另外挂 powerMonitor 的 resume / unlock-screen,再加一个低频巡检兜底。
//
// ── 什么时候作废 ────────────────────────────────────────────────────────────
//  · 人自己在这段对话里发了话(桌面或手机,都走 runTurn)—— 人接手了,别替他再说一句;
//  · 标签关了(endSession);
//  · 点了「取消」;
//  · 连续 MAX_STRIKES 次续跑都又撞墙 —— 交给人。

import { app, powerMonitor } from 'electron'
import { join } from 'node:path'
import { broadcast } from './fanout'
import { createWriter, readJson } from './store-file'
import { CH } from '../shared/api/channels'
import type { AgentEvent } from '../shared/agent'
import {
  coerceParked,
  describeFireAt,
  dueSchedule,
  fireAtFor,
  nextStrike,
  RESUME_PROMPT,
  shouldAutoResume,
  strikesExhausted,
  MAX_STRIKES,
  type ParkedEntry,
  type Strike
} from '../shared/limit-resume'

/** 真正去发那句话的函数 —— agent-ipc 注册时挂上来(它手里有 runTurn)。返回 false = 这条标签已经不在了。 */
export type Resumer = (tabId: string, text: string) => Promise<boolean>

let resumer: Resumer | null = null
let parked: Map<string, ParkedEntry> | null = null
const strikes = new Map<string, Strike>()
let timer: ReturnType<typeof setTimeout> | null = null
let sweep: ReturnType<typeof setInterval> | null = null
/** 正在按错峰顺序发的那几条(已经从 parked 里摘掉了)。防止巡检和定时器同时响时重复发。 */
const firing = new Set<string>()

/** 兜底巡检的间隔。定时器 + 唤醒事件已经覆盖绝大多数情况,这条只防「两样都没响」。 */
const SWEEP_MS = 60_000
/** setTimeout 的上限是 int32 毫秒(约 24.8 天),超了会被当成 1ms 立刻响。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

function file(): string {
  return join(app.getPath('userData'), 'limit-resume.json')
}

const writer = createWriter(file, () => [...table().values()])

function table(): Map<string, ParkedEntry> {
  if (!parked) {
    parked = new Map()
    for (const e of readJson(file(), coerceParked)) parked.set(e.tabId, e)
  }
  return parked
}

function persist(): void {
  writer.schedule()
}

function announce(tabId: string, at: number | null): void {
  broadcast(CH.agent.event, { kind: 'auto-resume', runId: tabId, at } satisfies AgentEvent)
}

function notice(tabId: string, level: 'info' | 'warn', text: string): void {
  broadcast(CH.agent.event, { kind: 'notice', runId: tabId, level, text } satisfies AgentEvent)
}

/** 按最早的 fireAt 重新上弦。 */
function arm(): void {
  if (timer) clearTimeout(timer)
  timer = null
  let next = Infinity
  for (const e of table().values()) next = Math.min(next, e.fireAt)
  if (next === Infinity) return
  timer = setTimeout(check, Math.min(Math.max(0, next - Date.now()), MAX_TIMEOUT_MS))
}

/** 到点的都发掉(错峰)。墙钟为准,谁叫醒的都一样。 */
function check(): void {
  const now = Date.now()
  const plan = dueSchedule([...table().values()], now)
  for (const { tabId, at } of plan) {
    // 先摘掉再发:发的过程中又撞墙,那条新的停车记录要能落进来,不能被这条旧的挡住/覆盖。
    table().delete(tabId)
    firing.add(tabId)
    setTimeout(() => void fire(tabId), Math.max(0, at - now))
  }
  if (plan.length > 0) persist()
  arm()
}

async function fire(tabId: string): Promise<void> {
  // 错峰等待期间人可能已经接手了(cancelAutoResume 会把它从 firing 里摘掉)。
  if (!firing.delete(tabId)) return
  announce(tabId, null)
  if (!resumer) {
    // 理论上不会:agent-ipc 注册早于第一次 check(见 initLimitResume 的延时)。真碰上了就说出来,
    // 别默默丢 —— 人回来看到的应该是"没续上",而不是以为它续过了。
    notice(tabId, 'warn', '到点了,但这会儿还没法自动续跑(应用还没准备好)。发一句「继续」就能接着做。')
    return
  }
  strikes.set(tabId, nextStrike(strikes.get(tabId), Date.now()))
  try {
    const ok = await resumer(tabId, RESUME_PROMPT)
    if (!ok) strikes.delete(tabId) // 标签已经不在了,静默收掉
  } catch (err) {
    console.warn(`[limit-resume] 续跑没发出去(${tabId}):${err instanceof Error ? err.message : String(err)}`)
    notice(tabId, 'warn', '到点了,但自动续跑没发出去。发一句「继续」就能接着做。')
  }
}

/**
 * 翻译层说「这一轮被额度拒了」。
 * @param busy 这一刻这段会话是不是正在跑一轮。不在跑时撞的墙(比如空闲时某个旁路请求)不代表有活
 *             被打断,续跑只会让她莫名其妙地回一句"没什么要继续的"。
 */
export function noteRateLimited(tabId: string, window: string, resetsAtSec: number, busy: boolean): void {
  if (!shouldAutoResume(window) || !busy || !(resetsAtSec > 0)) return
  const now = Date.now()
  if (strikesExhausted(strikes.get(tabId), now)) {
    strikes.delete(tabId)
    if (table().delete(tabId)) persist()
    announce(tabId, null)
    notice(tabId, 'warn', `连续 ${MAX_STRIKES} 次到点续跑都又撞上了额度,不再自动续跑了。额度恢复后发一句「继续」就能接着做。`)
    return
  }
  const fireAt = fireAtFor(resetsAtSec, now)
  const prev = table().get(tabId)
  // 同一轮里可能连来好几帧(并行的子代理各撞一次)—— 已经停着、时刻也没变就什么都不做。
  if (prev && prev.fireAt === fireAt) return
  table().set(tabId, { tabId, window, resetsAt: resetsAtSec, fireAt, parkedAt: prev?.parkedAt ?? now })
  persist()
  arm()
  announce(tabId, fireAt)
  if (!prev) notice(tabId, 'info', `已停下等额度:${describeFireAt(fireAt, now)}会自动发一句「继续」接着做。不想等可以在输入框上方取消。`)
}

/**
 * 不等了。`reason`:
 *  · `user`   —— 人自己发了话(runTurn 入口调)。不插 notice:他刚说的那句话就是最好的留痕;
 *  · `cancel` —— 点了「取消」;
 *  · `closed` —— 标签关了。不广播,没有屏幕需要知道。
 * 没在停车就什么都不做(runTurn 每一句都会调到这儿,绝大多数时候是空操作)。
 */
export function cancelAutoResume(tabId: string, reason: 'user' | 'cancel' | 'closed'): void {
  if (reason !== 'user') strikes.delete(tabId)
  // 表还没载入 ⇒ initLimitResume 没跑过(单测里只起了 agent-ipc 那一半),不可能有停着的车。
  // 正式启动时 initLimitResume 紧跟 IPC 注册同步载入,早于任何一句发送,所以这里不会漏判。
  // 不走 table():runTurn 每一句都会调到这里,别让它在没 mock app.getPath 的环境里去读盘。
  if (!parked && firing.size === 0) return
  const had = table().delete(tabId) || firing.delete(tabId)
  if (!had) return
  persist()
  arm()
  if (reason === 'closed') return
  announce(tabId, null)
  if (reason === 'cancel') notice(tabId, 'info', '已取消自动续跑。')
}

/** 「现在就继续」—— 不等 fireAt。额度没恢复的话会再撞一次、再停一次车(那是如实的结果)。 */
export function resumeNow(tabId: string): void {
  if (!table().delete(tabId)) return
  persist()
  arm()
  firing.add(tabId)
  void fire(tabId)
}

/** 渲染层 hydrate 用。 */
export function autoResumeList(): Array<{ tabId: string; at: number }> {
  return [...table().values()].map((e) => ({ tabId: e.tabId, at: e.fireAt }))
}

export function setResumer(fn: Resumer): void {
  resumer = fn
}

/**
 * 启动时调一次(app ready 且 IPC handler 都注册完之后)。
 * 第一次检查推后一点:重启之前就该续跑的那几条,别赶在窗口 hydrate 之前发 —— 那样界面上
 * 先冒出一个没头没尾的用户气泡,倒计时条却从来没出现过。
 */
export function initLimitResume(firstCheckDelayMs = 15_000): void {
  table()
  setTimeout(check, firstCheckDelayMs)
  if (!sweep) {
    sweep = setInterval(check, SWEEP_MS)
    sweep.unref?.()
  }
  powerMonitor.on('resume', check)
  powerMonitor.on('unlock-screen', check)
}
