// 输入框灰字(「猜你下一句」,SDK `promptSuggestions`)的**额度闸** —— 用量到了设置里那条线就暂停。
//
// ── 为什么 Selena 要自己接管这道闸 ─────────────────────────────────────────────────────
// CLI 自己有一道:账号的 rate-limit 状态只要不是 `allowed`(7 天窗口过 75% 就进 `allowed_warning`)
// 就不生成灰字,而且**一个字都不说**(2026-12-04 用户报「怎么不在输入框给提示了」,实测 7 天 97%,
// 关→开→关交替三趟:不设 env 没灰字、设 `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=true` 立刻出)。
// 那条线是服务端定的,改不了 —— 用户要的是「线在哪我来定」+「停了要看得出为什么停」。
//
// ── 能用的开关只有一个 env,而且只在 CLI 起进程时读一次 ──────────────────────────────────
//  · `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=true`  → CLI 跳过它那道 warning 闸(`rejected` 仍拦);
//  · `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false` → 每轮结束直接不生成;
//  · 不设 → 原样走 CLI 自己的判断。
//  运行时的 `setPromptSuggestionsPaused()` 在 2.1.332 上**不生效**(实测:ack 了,下一轮照出 ——
//  sdk.d.ts 自己写了 "a CLI build where this is not yet enabled acknowledges and keeps generating")。
//  所以会话进程启动那一刻定下 on/off({@link spawnSuggestGate}),之后跨线只能靠界面兜:
//  界面按**实时**用量决定显不显示({@link suggestPauseOf}),那段会话起进程时的决定盖在
//  `session` 事件上,两样合起来决定输入框里写什么。
//
// ⚠️ 已知代价(设置页那段说明里写给用户了):开着的会话里用量涨过线,CLI 仍然会生成(env 是 on),
//    只是不显示;反过来,起进程时就在线上的会话,额度回落或者把线调高之后也不会恢复,要新开对话。

import type { AccountUsage } from './agent'
import { isUsageStale, pickUsageLegs, tightestLeg, usageLegShortLabel, usagePillPct } from './usage'

/** 默认 75 —— 和 CLI 现在的行为对齐(服务端 7 天窗口的 `surpassedThreshold` 实测就是 0.75)。 */
export const SUGGEST_PAUSE_DEFAULT = 75
export const SUGGEST_PAUSE_MIN = 50
/** 拖到最右 = 不按用量暂停(额度真用完时 CLI 那道 `rejected` 闸照样拦,那不归这条线管)。 */
export const SUGGEST_PAUSE_OFF = 100
export const SUGGEST_PAUSE_STEP = 5

/** 磁盘 / IPC 来的值兜底:非数 → 默认;夹到 [MIN, 100] 并按步长取整。 */
export function coerceSuggestPauseAt(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return SUGGEST_PAUSE_DEFAULT
  const stepped = Math.round(v / SUGGEST_PAUSE_STEP) * SUGGEST_PAUSE_STEP
  return Math.min(SUGGEST_PAUSE_OFF, Math.max(SUGGEST_PAUSE_MIN, stepped))
}

/** 「现在暂停着」的那一格:哪个窗口、用了多少、线在哪。 */
export interface SuggestPause {
  /** 窗口短名(「5 小时」/「7 天」/…),同顶栏 pill 的口径。 */
  window: string
  /** 已用百分比(向下取整,和顶栏 pill 同一口径 {@link usagePillPct};只用于显示,判定用的是原值)。 */
  pct: number
  pauseAt: number
}

/** 起进程时注入给 CLI 的决定。`undefined` = 不表态(不注入 env,走 CLI 自己那道闸)。 */
export type SuggestGate = 'on' | 'off'

/** 这份快照能不能拿来判 —— 判不了的一律「没意见」,不替用户拍暂停。 */
function usable(usage: AccountUsage | null, now: number): usage is AccountUsage {
  return !!usage && usage.available && !isUsageStale(usage, now)
}

/**
 * 按**此刻**的用量,灰字该不该暂停。`null` = 不暂停(没到线 / 线拖到了最右 / 用量判不了)。
 *
 * 看哪几格:和顶栏 pill 同一份({@link pickUsageLegs} → {@link tightestLeg}),「先撞上的那道墙」。
 * 自己的 `resetsAt` 已经过去的那格不算 —— 它的利用率是重置前的,拿它判会在重置之后还说「额度紧张」。
 */
export function suggestPauseOf(usage: AccountUsage | null, pauseAt: number, now: number = Date.now()): SuggestPause | null {
  if (pauseAt >= SUGGEST_PAUSE_OFF || !usable(usage, now)) return null
  const legs = pickUsageLegs(usage).filter((w) => {
    const t = w.resetsAt ? new Date(w.resetsAt).getTime() : NaN
    return !(Number.isFinite(t) && t <= now)
  })
  const leg = tightestLeg(legs)
  if (!leg || leg.utilization < pauseAt) return null
  return { window: usageLegShortLabel(leg), pct: usagePillPct(leg.utilization), pauseAt }
}

/** 起一段会话进程时该注入什么。用量判不了 → `undefined`,和这道闸存在之前逐字节相同。 */
export function spawnSuggestGate(usage: AccountUsage | null, pauseAt: number, now: number = Date.now()): SuggestGate | undefined {
  if (!usable(usage, now)) return undefined
  return suggestPauseOf(usage, pauseAt, now) ? 'off' : 'on'
}

/** 把决定写进子进程 env(原地改,返回同一个对象)。`undefined` 不碰 —— 也不删继承来的同名变量。 */
export function applySuggestGateEnv<T extends Record<string, string | undefined>>(env: T, gate: SuggestGate | undefined): T {
  if (gate) (env as Record<string, string | undefined>)['CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION'] = gate === 'on' ? 'true' : 'false'
  return env
}

/**
 * 输入框空着时那一行字(借 placeholder 画,和灰字同一个位置 —— 灰字不在了,原因就写在它本来在的地方)。
 * 空串 = 没有要说的。
 *
 * @param now      此刻按实时用量判出来的暂停(全局一份)
 * @param spawnOff 这段对话的 CLI 进程起来时就被关了灰字(`session` 事件上的章)
 */
export function suggestPauseHint(now: SuggestPause | null, spawnOff: boolean): string {
  // 用户可见的名字是「猜你想说」(设置页那栏同名);代码和注释里沿用「灰字」。
  if (now) return `额度紧张,猜你想说已暂停 —— ${now.window}已用 ${now.pct}%(到 ${now.pauseAt}% 暂停,可在设置 → 模型里调)`
  if (spawnOff) return '猜你想说已暂停 —— 这段对话开始时额度紧张,新开对话后恢复'
  return ''
}
