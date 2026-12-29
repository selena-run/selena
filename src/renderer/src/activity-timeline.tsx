// 活动时间线的明细 —— 待办页右侧时间栏里「明细」开关后面那张表(activity-timecol.tsx),
// 给他核对采样器判得准不准:按时间顺序一行一个状态,离开 / 没采到 / 没有采样(gap)都原样露出来,
// 不像对账那样把它们过滤掉。上面加一排图例,点一个只看那一种。
//
// 时间线本身不落账。行尾标着这一段在对账口径下去哪儿了(`TimelineRun.ledger`):时间线上一行 ≠
// 卡上一段(卡会桥接漏采、并掉短段、扣掉钟盖住的分钟),不标的话他对着一条 1 分钟的行找不到它去哪了。
//
// 数据来自 `window.api.activity.timeline(day)`(主进程读 userData/activity/<day>.jsonl 折出来的,
// 见 main/activity-view.ts),由时间栏读好传进来。

import { useState } from 'react'
import type { ActivityTimelineView, TimelineKind, TimelineLedger, TimelineRun } from '../../shared/activity'
import { fmtTime } from './task-types'
import { fmtMinutes } from './activity-pending'

/** 能往回翻几天 —— 和主进程的保留期(KEEP_DAYS)一致,再往前没有文件。 */
export const TIMELINE_KEEP_DAYS = 30
/** 今天那一页多久自动重读一次(采样器一分钟落一行)。 */
export const TIMELINE_REFRESH_MS = 60_000

export const KIND_LABEL: Record<TimelineKind, string> = {
  away: '离开',
  phone: '手机',
  selena: 'Selena',
  browser: '浏览器',
  im: 'IM',
  vc: '临时会议',
  app: '其他应用',
  clock: '钟在走',
  unknown: '没采到',
  gap: '没有采样'
}
/** 图例 / 明细里的顺序:先"人在不在",再"在哪儿",最后"数据本身有没有问题"。 */
const KIND_ORDER: TimelineKind[] = ['away', 'phone', 'clock', 'selena', 'browser', 'im', 'vc', 'app', 'unknown', 'gap']

const ORIGIN_LABEL = { manual: '手动', meeting: '会议', inferred: '自动' } as const

// ── 纯函数(导出给单测) ─────────────────────────────────────────────────────

const pad = (n: number): string => String(n).padStart(2, '0')

/** 本地 `YYYY-MM-DD`。 */
export function localDayOf(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** `YYYY-MM-DD` 前后挪 delta 天(按本地日历,不是 ±86400s —— 夏令时那天不是 24 小时)。 */
export function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  return localDayOf(new Date(y, m - 1, d + delta).getTime())
}

export function runLabel(r: TimelineRun): string {
  if (r.kind === 'clock') return `${r.label}${r.origin ? ` · ${ORIGIN_LABEL[r.origin]}开` : ''}`
  return r.label
}

/**
 * 明细行里「状态名」后面跟的那一句。和状态名重复的不再写一遍(IM / 临时会议 / 离开 / 没采到 / 没有采样),
 * 临时会议只留主题,手机只留项目名。没有可说的 ⇒ 空串。
 */
export function rowDetail(r: TimelineRun): string {
  const text = runLabel(r)
  if (r.kind === 'vc') return text.replace(/^临时会议 · /, '') === '临时会议' ? '' : text.replace(/^临时会议 · /, '')
  if (r.kind === 'phone') return text.replace(/^手机(?: · )?/, '')
  return text === KIND_LABEL[r.kind] || r.kind === 'away' || r.kind === 'gap' || r.kind === 'unknown' ? '' : text
}

/** 行尾那一小句 + 悬停时的解释。 */
export function ledgerText(l: TimelineLedger): { text: string; hint: string } {
  switch (l.k) {
    case 'card':
      return { text: '待对账', hint: '这段还没算给任何待办 —— 点轴上那块琥珀色的,或者把它拖到清单里的一条待办上' }
    case 'clocked':
      return { text: `已算给 ${l.task}`, hint: '这段时间有钟在走,已经记在这件待办上了' }
    case 'ignored':
      return { text: '丢过', hint: '对账时点过「丢」,不再出现在卡上' }
    case 'short':
      return { text: '太短,不上卡', hint: '和前后合并后仍不到 5 分钟,或前后都不挨着,对账卡不收' }
  }
}

/** 合计那一行:有的状态才列,按固定顺序。 */
export function totalsOf(view: ActivityTimelineView): Array<{ kind: TimelineKind; minutes: number }> {
  return KIND_ORDER.filter((k) => (view.totals[k] ?? 0) > 0).map((k) => ({ kind: k, minutes: view.totals[k] as number }))
}

// ── 组件 ──────────────────────────────────────────────────────────────────────

/** 图例(兼筛选)+ 按时间顺序的明细行。 */
export function TimelineRows({ view }: { view: ActivityTimelineView }): React.JSX.Element {
  const [only, setOnly] = useState<TimelineKind | null>(null)
  const shown = view.runs.filter((r) => !only || r.kind === only)
  return (
    <div className="tv-tl">
      <div className="tv-tl__legend" role="group" aria-label="按状态筛选">
        {totalsOf(view).map((t) => (
          <button
            key={t.kind}
            type="button"
            className={`tv-tl__chip${only === t.kind ? ' is-on' : ''}`}
            aria-pressed={only === t.kind}
            onClick={() => setOnly((o) => (o === t.kind ? null : t.kind))}
          >
            <i className={`tv-tl__dot k-${t.kind}`} aria-hidden="true" />
            {KIND_LABEL[t.kind]} {fmtMinutes(t.minutes)}
          </button>
        ))}
      </div>
      <ol className="tv-tl__list">
        {shown.map((r, i) => (
          <li key={i} className={`tv-tl__row k-${r.kind}`} data-kind={r.kind}>
            <span className="tv-tl__time">
              {fmtTime(r.start)}–{fmtTime(r.end)}
            </span>
            <span className="tv-tl__dur">{fmtMinutes(r.minutes)}</span>
            <i className={`tv-tl__dot k-${r.kind}`} aria-hidden="true" />
            <span className="tv-tl__what">
              <span className="tv-tl__kind">{KIND_LABEL[r.kind]}</span>
              {rowDetail(r) && <span className="tv-tl__label">{rowDetail(r)}</span>}
              {r.ledger && (
                <span className={`tv-tl__ledger l-${r.ledger.k}`} title={ledgerText(r.ledger).hint}>
                  {ledgerText(r.ledger).text}
                </span>
              )}
              {r.titles.length > 0 && <span className="tv-tl__titles">{r.titles.join(' · ')}</span>}
            </span>
          </li>
        ))}
      </ol>
    </div>
  )
}
