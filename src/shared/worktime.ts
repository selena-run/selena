// ─────────────────────────────────────────────────────────────────────────────
// 「工作时间」的唯一判据 —— 纯函数,只 import 同样是纯函数的 workcal.ts(可直接单测)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 边界照常见作息(默认值写在 renderer/butler-chips.ts:82-83 的那几行):
// 上班 10:00(10:10 早会)、午休 12:30–14:00、19:00 下班、晚上最多加到 20:00。
//
// ⚠️ **这不是 `slotOf`,别拿那个当工作时间判据**(renderer/butler-chips.ts:155)。
// 那个函数回答的是另一个问题("现在是一天里的哪种氛围",用于 chip 抽样种子与应景加分),
// 而且它的 `morning` 含 07:00–10:00 的**没上班**时段、`afternoon` 含 12:30–14:00 的**午休** ——
// 用它判"在不在工作时间"必然错。两个函数刻意并存,各有各的用途;`slotOf` 留在渲染层原地
// (把它提到这里只会让下一个人更容易误用它)。
//
// 「哪天上班」不在这里判:法定节假日 + 调休补班 + 人手覆盖统一走 shared/workcal.ts。
//
// ⚠️ 还有两处**独立的**作息真值,这次刻意不动(那会把一个功能变更混成一次跨层重构):
//   · renderer/when-parse.ts:17-23  —— scheduled 默认 10:30 / deadline 默认 19:00
//   · renderer/task-types.ts:277-288 —— Daypart 按 12/18 分
// 它们暂时无害:一个管自然语言解析的默认时刻、一个管抽签加分,**都不是判据**。真要收成一处时,
// 从这里 import 常量即可。

import { isWorkday as isWorkdayMs } from './workcal'

/** 10:00 上班。 */
export const WORK_START_MIN = 10 * 60
/** 12:30 午休开始。 */
export const LUNCH_START_MIN = 12 * 60 + 30
/** 14:00 午休结束。 */
export const LUNCH_END_MIN = 14 * 60
/** 19:00 下班。 */
export const WORK_END_MIN = 19 * 60
/** 20:00 —— 晚上最多加到这儿(不参与 {@link isWorkHours},给 RuleWindow 的 from/to 当参考)。 */
export const OVERTIME_END_MIN = 20 * 60

/** 本地时的"当天第几分钟"(0–1439)。下面几个判据共用它。 */
export function minutesOfDay(now: Date): number {
  return now.getHours() * 60 + now.getMinutes()
}

/** **日历上的**周末?(getDay():0=周日 6=周六)—— 上不上班问 isWorkday。 */
export function isWeekend(now: Date): boolean {
  const d = now.getDay()
  return d === 0 || d === 6
}

/** 上班的日子?= 平常工作日 + 调休补班,减掉法定假 / 人手标的休息(shared/workcal.ts)。 */
export function isWorkday(now: Date): boolean {
  return isWorkdayMs(now.getTime())
}

/**
 * 现在是不是工作时间。
 *
 * 定义:**工作日** && 10:00–19:00 && **不在午休 12:30–14:00 里**。
 *
 * 午休排除是刻意的:那段时间本来就不该有待办在计时,不排除的话「没在做事」这类规则每天
 * 13:00 准点开一炮。要把 19:00–20:00 的加班算进来的,用 `RuleWindow` 的 `from`/`to` 显式写
 * (见 shared/rules.ts)—— 这里只留**一个**定义、不给可选参数:两个定义早晚会分叉,而"到底
 * 算不算工作时间"是这类规则里最不该有歧义的一件事。
 */
export function isWorkHours(now: Date): boolean {
  if (!isWorkday(now)) return false
  const m = minutesOfDay(now)
  if (m < WORK_START_MIN || m >= WORK_END_MIN) return false
  return m < LUNCH_START_MIN || m >= LUNCH_END_MIN
}

/**
 * 本地 `YYYY-MM-DD` —— 「今天只响一次」的去重键。
 *
 * ⚠️ 与 main/butler-jobs.ts 的私有 `dateKey` **逐字同形**(单测钉住了这一点)。刻意放在
 * shared 而不是从 butler-jobs 导出:那个文件通过 `./butler` 拉进 electron,而 rules-plan.ts
 * 要保持可裸测。
 */
export function dayKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** `'HH:mm'` → 当天第几分钟;格式不对回 null(**绝不猜**,同 when-parse 的纪律)。 */
export function parseHhMm(raw: unknown): number | null {
  if (typeof raw !== 'string') return null
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim())
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/** 当天第几分钟 → `'HH:mm'`(给 describeRule 念回去用)。 */
export function formatHhMm(mins: number): string {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.floor(mins)))
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** 星期几的中文名(0=周日)。给 describeRule 用,不在 UI 里硬编码。 */
export const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 「工作日 10:00–19:00(午休 12:30–14:00 不算)」—— 一处真值,工具说明与设置页都念这句。 */
export const WORK_HOURS_LABEL = `工作日 ${formatHhMm(WORK_START_MIN)}–${formatHhMm(WORK_END_MIN)}(午休 ${formatHhMm(LUNCH_START_MIN)}–${formatHhMm(LUNCH_END_MIN)}不算)`
