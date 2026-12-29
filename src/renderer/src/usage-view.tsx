// 用量详情的**画法** —— pill 下拉里那块小的、和设置页里那份完整报告,共用这一份组件。
//
// 为什么共用而不是各写一份:两处说的是同一批数字,而"输出那段是哪个颜色""7 天怎么排"这种事
// 一旦分叉,同一时刻两个地方会给出看起来不一样的结论。判断在 shared/usage-detail.ts(纯函数,
// 有测试),画法在这里,两处只是组合方式不同。
//
// ⚠️ 图上堆的是**折算后的等效美元**,不是 token 数 —— 理由见 shared/usage-detail.ts 里
// `CostParts` 的注释(两者量级差 300 倍,按 token 堆的话输出那段只有 0.3 个像素)。
//
// 配色跑过 dataviz 的 validator(浅色 / 深色各一组,三槽全 PASS)。浅色那组的「缓存读」对白底
// 只有 2.74:1,低于 3:1 —— 按 relief 规则,每一段都必须**带可见的数字标签**,不能只靠颜色区分。
// 改颜色前先跑 validator,别凭眼睛调。

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { AccountUsage } from '../../shared/agent'
import { ENGINES } from '../../shared/engines'
import { formatReset, usageDetailPct } from '../../shared/usage'
import {
  paceAt,
  trendRate,
  trendVerdict,
  weekTrendView,
  weekWindow,
  type TrendVerdict,
  type WeekTrend,
  type WeekTrendView
} from '../../shared/usage-trend'
import {
  fmtPct,
  emptyBucket,
  emptyParts,
  fmtBucketUsd,
  fmtTokens,
  fmtUsd,
  habitAdvice,
  hitRate,
  priceUnknown,
  usageAdvice,
  USAGE_SOURCE_IDS,
  USAGE_SOURCES,
  WINDOW_DAYS,
  type ContextPercentiles,
  type CostParts,
  type UsageAdvice,
  type UsageBucket,
  type UsageDay,
  type UsageDetail,
  type UsageHabits,
  type UsageSource
} from '../../shared/usage-detail'
import { AccountDayColumns, hasAccountDays, type AccountDays } from './account-days'
import { Segmented } from './settings-controls'

type Cell = UsageBucket & CostParts

/** 三段的显示顺序 —— 图例、构成条、柱子里都按这个来,不能各排各的。 */
const SEGMENTS = [
  { key: 'usdCacheRead' as const, cls: 'is-read', name: '缓存读', of: (c: Cell) => c.cacheRead },
  { key: 'usdCacheWrite' as const, cls: 'is-write', name: '缓存写', of: (c: Cell) => c.cacheWrite1h + c.cacheWrite5m },
  { key: 'usdOutput' as const, cls: 'is-out', name: '新输入 + 输出', of: (c: Cell) => c.input + c.output }
]

/** 一条横向堆叠 —— 「额度花在哪」。 */
export function UsageSplitBar({ cell }: { cell: Cell }): React.JSX.Element {
  const total = cell.usdCacheRead + cell.usdCacheWrite + cell.usdOutput
  return (
    <>
      <div className="uzd__split">
        {SEGMENTS.map((s) => {
          const v = cell[s.key]
          if (v <= 0) return null
          return (
            <i
              key={s.key}
              className={`uzd__split-seg ${s.cls}`}
              style={{ flexGrow: v }}
              title={`${s.name} ${fmtUsd(v)}`}
            />
          )
        })}
      </div>
      <div className="uzd__legend">
        {SEGMENTS.map((s) => (
          <div className="uzd__legend-row" key={s.key}>
            <i className={`uzd__dot ${s.cls}`} />
            <span className="uzd__legend-name">{s.name}</span>
            <span className="uzd__legend-val">{fmtTokens(s.of(cell))}</span>
            <span className="uzd__legend-usd">{fmtUsd(cell[s.key])}</span>
            {/* 数字标签不是装饰:浅色下「缓存读」那格对比度不到 3:1,靠它才读得出来。 */}
            <span className="uzd__legend-pct">{total > 0 ? fmtPct(cell[s.key] / total, 0) : '—'}</span>
          </div>
        ))}
      </div>
    </>
  )
}

/** `2026-08-08` → `08` / 今天那根写「今天」。 */
function dayTick(date: string, isToday: boolean): string {
  return isToday ? '今天' : date.slice(8)
}

/**
 * 近 7 天,一天一根堆叠柱。
 *
 * 两个刻意的选择:
 *  * **没跑过的那天画成 0 也要留位**,不能从图上消失 —— 否则「周末没干活」看起来像「数据丢了」。
 *  * **今天那根压暗**,因为它还没走完:满格和半格摆在一起,不说明的话会读成"今天用得少"。
 */
export function UsageDayColumns({ days, height = 92 }: { days: readonly UsageDay[]; height?: number }): React.JSX.Element {
  const max = Math.max(...days.map((d) => d.usd), 0)
  return (
    <>
      <div className="uzd__cols" style={{ height }}>
        {days.map((d, i) => {
          const isToday = i === days.length - 1
          // 柱高按美元画,所以「跑过但全是价格未知的模型」那天也只有 3px —— 但提示里不能说成「没跑过」。
          const zero = d.usd <= 0
          const idle = d.requests === 0
          // 空的那天给 3px 的实线,不是 1px 的隐形占位 —— 见 `.uzd__col.is-zero` 的注释。
          const h = zero ? 3 : max > 0 ? Math.max(3, Math.round((d.usd / max) * height)) : 3
          return (
            <div
              className={`uzd__col${isToday ? ' is-today' : ''}${zero ? ' is-zero' : ''}`}
              key={d.date}
              style={{ height: h }}
            >
              {SEGMENTS.map((s) => {
                if (d[s.key] <= 0) return null
                return <i key={s.key} className={`uzd__col-seg ${s.cls}`} style={{ flexGrow: d[s.key] }} />
              })}
              <span className="uzd__tip">
                {d.date}
                {isToday ? ' · 今天(还在走)' : ''}
                <br />
                {idle ? '这天没跑过' : `${d.requests} 次请求 · ${fmtBucketUsd(d)}`}
                {!idle && (
                  <>
                    <br />
                    输出 {fmtTokens(d.output)} · 缓存读 {fmtTokens(d.cacheRead)}
                  </>
                )}
              </span>
            </div>
          )
        })}
      </div>
      <div className="uzd__xaxis">
        {days.map((d, i) => (
          <span key={d.date}>{dayTick(d.date, i === days.length - 1)}</span>
        ))}
      </div>
    </>
  )
}

// ── 本周期「7 天」趋势 ─────────────────────────────────────────────────────────────
// 数据和判断在 shared/usage-trend.ts(采样怎么合并、哪段算缺口、外推);这里只管画。

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']
const pad2 = (n: number): string => String(n).padStart(2, '0')
/** `11/17 周二 03:00` */
function fmtWhen(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} 周${WEEKDAY[d.getDay()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
/** `1 天 12 小时` / `5 小时`。 */
function fmtSpan(ms: number): string {
  const totalH = Math.max(0, Math.round(ms / 3600_000))
  const d = Math.floor(totalH / 24)
  const h = totalH % 24
  if (d <= 0) return `${h} 小时`
  return h ? `${d} 天 ${h} 小时` : `${d} 天`
}
function vsPace(u: number, pace: number): string {
  const diff = Math.round(u - pace)
  if (Math.abs(diff) <= 3) return '和匀速线基本持平'
  return diff > 0 ? `比匀速线快 ${diff} 个点` : `比匀速线慢 ${-diff} 个点`
}

/** 某一时刻图上是什么:一个已知值、一段缺口,或者还没发生。 */
function probeAt(
  v: WeekTrendView,
  t: number
): { kind: 'val'; u: number } | { kind: 'hole'; pre: boolean; reset: boolean } | { kind: 'future' } {
  if (t > v.last.t) return { kind: 'future' }
  const hole = v.holes.find((h) => t > h.t0 && t < h.t1)
  // 往下掉的缺口只可能是重置券(同一代里只有它会让值变小),不是"没开着"。
  if (hole) return { kind: 'hole', pre: hole.kind === 'pre', reset: hole.u1 < hole.u0 }
  let u = 0
  for (const r of v.runs) if (r.t0 <= t) u = r.u
  return { kind: 'val', u }
}

function TrendVerdictLine({ v, verdict, resetsAt }: { v: WeekTrendView; verdict: TrendVerdict; resetsAt: string | null }): React.JSX.Element {
  // 用过券的话,图上那根匀速线(0 → 100%)量的是一份额度,而这一周已经烧过不止一份:拿 21% 去比
  // 匀速线的 68% 说"慢 47 个点"是反的。改成直说券前用掉多少,快慢交给前半句的预计。
  const now = `现在 ${usageDetailPct(v.last.u)}%`
  const pace = v.spent > 0 ? `${now}(中途重置前已用掉 ${Math.round(v.spent)}%)` : `${now},${vsPace(v.last.u, paceAt(v, v.last.t))}`
  if (verdict.kind === 'full') {
    return (
      <div className="uzd-tr__verdict is-bad">
        <span className="uzd-tr__ico" aria-hidden="true">▲</span>
        <span>
          <b>本周期额度已经用满</b>
          {resetsAt ? `,${formatReset(resetsAt, 'hour')}。` : '。'}
        </span>
      </div>
    )
  }
  if (verdict.kind === 'early') {
    return (
      <div className="uzd-tr__verdict">
        <span className="uzd-tr__ico" aria-hidden="true">◆</span>
        <span>
          周期才开始 {fmtSpan(v.last.t - v.start)},还看不出节奏 —— 满一天后再按平均速度给预计。现在 {usageDetailPct(v.last.u)}%。
        </span>
      </div>
    )
  }
  if (verdict.kind === 'hit') {
    const d = new Date(verdict.hitAt)
    return (
      <div className="uzd-tr__verdict is-bad">
        <span className="uzd-tr__ico" aria-hidden="true">▲</span>
        <span>
          <b>
            按这个速度,{d.getMonth() + 1}/{d.getDate()} 周{WEEKDAY[d.getDay()]} {d.getHours()} 点前后撞满
          </b>
          ,比重置早 {fmtSpan(v.end - verdict.hitAt)}。{pace}。
        </span>
      </div>
    )
  }
  return (
    <div className="uzd-tr__verdict">
      <span className="uzd-tr__ico" aria-hidden="true">◆</span>
      <span>
        <b>按这个速度,重置时约用到 {Math.round(verdict.atReset)}%</b>,够用到周期结束。{pace}。
      </span>
    </div>
  )
}

/**
 * 本周期「7 天」那格是怎么涨上来的,以及按这个速度会不会提前撞满。
 *
 * 图上三条线:
 *  * **实线(台阶)** —— 采到的利用率。只增不减,所以是台阶;夜里没用就是平的。唯一的例外是重置券:
 *    同一周期里竖直掉下去一截(见 shared/usage-trend.ts 头注),掉下去的那截照样算进外推速度。
 *  * **斜虚线「匀速线」** —— 起点 0% 到重置 100%。实线在它上面 = 比"刚好用完一周"烧得快。
 *  * **「现在」之后的点线** —— 按本周期平均速度外推(为什么用这把尺见 trendVerdict)。会提前撞满时变红、画到撞满那一刻。
 *
 * 没采到的段画斜纹、悬停说"没记录",**不插值出一个数** —— 一个看起来精确的假数比空着更坏。
 * 缺口两端用细点线连起来:知道它涨了,不知道怎么涨的。
 */
export function UsageWeekTrend({ usage, trend }: { usage: AccountUsage | null; trend: WeekTrend | null }): React.JSX.Element | null {
  const boxRef = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(600)
  const [hover, setHover] = useState<number | null>(null) // 鼠标所在的时刻(ms)
  const hatchId = useId()
  const win = weekWindow(usage)
  const v = weekTrendView(trend, usage)
  const hasChart = v != null
  // 横轴按容器实宽画(文字是固定 px,不能靠 viewBox 拉伸)。图挂上 / 撤下时重新挂观察者。
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el) return
    const measure = (): void => setW(Math.max(240, Math.round(el.clientWidth)))
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [hasChart])

  // 这个订阅根本不发 seven_day —— 整块不出现,不画一个空架子(见 shared/usage.ts 头注)。
  if (!win) return null

  if (!v) {
    return (
      <div className="uzd-tr">
        <div className="uzd__h">
          <span>本周期 · 7 天</span>
        </div>
        {/* 不用 `.uzd__empty.is-loading`:那个类名专指"日志统计还在转",探针靠它分辨过程和结论。 */}
        <div className="uzd-tr__empty">
          还没采到本周期的数据。Selena 开着时每 45 秒记一笔,下一次轮询之后这里就有线了。
        </div>
      </div>
    )
  }

  const verdict = trendVerdict(v)
  const H = 120
  const padL = 30
  const padR = 8
  const padT = 10
  const padB = 20
  const span = v.end - v.start
  const X = (t: number): number => padL + ((t - v.start) / span) * (w - padL - padR)
  const Y = (u: number): number => padT + (1 - Math.min(100, Math.max(0, u)) / 100) * (H - padT - padB)
  const now = Math.max(v.last.t, Math.min(Date.now(), v.end))

  // 实线按缺口切段;每段内是台阶(先平着走到下一笔的时刻,再竖直上去)。
  // 零长度的段不出:起点那个虚拟的 0% 后面紧跟 pre 缺口时,它自己就是一个点,画出来是一条空 path。
  const segs: string[] = []
  let d = ''
  let t0 = 0
  let t1 = 0
  const flush = (): void => {
    if (d && t1 > t0) segs.push(d)
  }
  v.runs.forEach((r, i) => {
    const hole = i > 0 && v.holes.some((h) => h.t1 === r.t0)
    if (i === 0 || hole) {
      flush()
      d = `M${X(r.t0)},${Y(r.u)}`
      t0 = r.t0
    } else {
      d += `H${X(r.t0)}V${Y(r.u)}`
    }
    d += `H${X(r.t1)}`
    t1 = r.t1
  })
  flush()

  // 日界线 + 刻度:每天本地 00:00 一根,日期写在当天正午。
  const days: Array<{ t: number; label: string }> = []
  // 从起点**当天**的 00:00 开始数:周期 00:05 开始时,那一整天也要有刻度(线画不画由 t > start 决定)。
  const first = new Date(v.start)
  first.setHours(0, 0, 0, 0)
  for (let t = first.getTime(); t < v.end; t += 24 * 3600_000) {
    const dt = new Date(t)
    const isToday = now >= t && now < t + 24 * 3600_000
    days.push({ t, label: isToday ? '今天' : `${dt.getMonth() + 1}/${dt.getDate()}` })
  }

  const projBad = verdict.kind === 'hit'
  const proj =
    verdict.kind === 'ok'
      ? { t: v.end, u: verdict.atReset }
      : verdict.kind === 'hit'
        ? { t: verdict.hitAt, u: 100 }
        : null

  const nowLabelBelow = v.last.u > 85
  const probe = hover != null ? probeAt(v, hover) : null
  let tip: React.ReactNode = null
  let tipY = Y(100)
  if (hover != null && probe) {
    if (probe.kind === 'future') {
      const rate = trendRate(v)
      const pu = proj && rate != null ? Math.min(100, v.last.u + rate * (hover - v.last.t)) : null
      tip = (
        <>
          {fmtWhen(hover)}
          <br />
          还没到{pu != null ? ` · 外推 ≈ ${Math.round(pu)}%` : ''}
        </>
      )
    } else if (probe.kind === 'hole') {
      tip = (
        <>
          {fmtWhen(hover)}
          <br />
          {probe.pre
            ? '这段还没开始记录'
            : probe.reset
              ? '这段里额度重置过,具体哪一刻清零的没采到'
              : '这段没采到(Selena 没开着 / 机器睡了)'}
        </>
      )
    } else {
      const p = paceAt(v, hover)
      tipY = Y(probe.u)
      tip = (
        <>
          {fmtWhen(hover)}
          <br />
          <b>{usageDetailPct(probe.u)}%</b> · 匀速线 {Math.round(p)}%
        </>
      )
    }
  }

  const preHole = v.holes.find((h) => h.kind === 'pre')
  return (
    <div className="uzd-tr">
      {/* 图例和标题同一行 —— 单独占一行的话,最坏情况下详情要滚(usage-pill-4,实测超 5px)。
          周期起止不写:横轴有日期,重置时刻上面那根 7 天条已经说了。 */}
      <div className="uzd__h">
        <span>本周期 · 7 天</span>
        <span className="uzd__h-rng uzd-tr__key">
          {/* 图例小样是**同一套 SVG 描边**画的(CSS 里和图上那几条线并列成一个选择器),不是另拿
              border 模仿:之前那版 border-top 画的匀速线是 1.5px、外推线是 dotted,而图上分别是
              1.2px 透明 0.75 的 4-3 虚线和 1.5px 的 2-3 虚线;斜纹小样还多一圈图上没有的边框。
              ⚠️ 类名不复用 .uzd-tr__line 等:usage-detail-probe 拿它数"实线切成了几段"。 */}
          <span>
            <svg className="uzd-tr__sw" width="16" height="8" aria-hidden="true">
              <line className="uzd-tr__sw-line" x1="0" y1="4" x2="16" y2="4" />
            </svg>
            已用
          </span>
          <span>
            <svg className="uzd-tr__sw" width="16" height="8" aria-hidden="true">
              <line className="uzd-tr__sw-pace" x1="0" y1="4" x2="16" y2="4" />
            </svg>
            匀速线
          </span>
          {proj && (
            <span>
              <svg className="uzd-tr__sw" width="16" height="8" aria-hidden="true">
                <line className={`uzd-tr__sw-proj${projBad ? ' is-bad' : ''}`} x1="0" y1="4" x2="16" y2="4" />
              </svg>
              按平均速度外推
            </span>
          )}
          {v.holes.length > 0 && (
            <span>
              <svg className="uzd-tr__sw" width="16" height="8" aria-hidden="true">
                <rect width="16" height="8" fill={`url(#${hatchId})`} />
              </svg>
              没有记录
            </span>
          )}
        </span>
      </div>
      <div className="uzd-tr__chart" ref={boxRef}>
        <svg
          width={w}
          height={H}
          viewBox={`0 0 ${w} ${H}`}
          role="img"
          aria-label={`本周期 7 天用量:现在 ${usageDetailPct(v.last.u)}%,匀速线 ${Math.round(paceAt(v, v.last.t))}%`}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            const x = e.clientX - r.left
            if (x < padL || x > w - padR) return setHover(null)
            setHover(v.start + ((x - padL) / (w - padL - padR)) * span)
          }}
          onMouseLeave={() => setHover(null)}
        >
          <defs>
            <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line className="uzd-tr__hatch" x1="0" y1="0" x2="0" y2="6" />
            </pattern>
          </defs>
          {[0, 50, 100].map((g) => (
            <g key={g}>
              <line className={`uzd-tr__grid${g === 100 ? ' is-cap' : ''}`} x1={padL} x2={w - padR} y1={Y(g)} y2={Y(g)} />
              <text className="uzd-tr__ylab" x={padL - 6} y={Y(g) + 3.5} textAnchor="end">
                {g}%
              </text>
            </g>
          ))}
          {days.map((dd) => (
            <g key={dd.t}>
              {dd.t > v.start && <line className="uzd-tr__day" x1={X(dd.t)} x2={X(dd.t)} y1={Y(100)} y2={Y(0)} />}
              {/* 正午离两端不到 4 小时就不写:居中的字会撞上 y 轴的「0%」或探出右边。 */}
              {dd.t + 8 * 3600_000 > v.start && dd.t + 16 * 3600_000 < v.end && (
                <text className="uzd-tr__xlab" x={X(dd.t + 12 * 3600_000)} y={H - 5} textAnchor="middle">
                  {dd.label}
                </text>
              )}
            </g>
          ))}
          {/* 还没发生的那段压一层底 */}
          <rect className="uzd-tr__future" x={X(now)} y={Y(100)} width={Math.max(0, X(v.end) - X(now))} height={Y(0) - Y(100)} />
          {v.holes.map((h) => (
            <rect key={h.t0} x={X(h.t0)} y={Y(100)} width={X(h.t1) - X(h.t0)} height={Y(0) - Y(100)} fill={`url(#${hatchId})`} />
          ))}
          {/* 直接标在斜纹里,不进结论句(会折行)也不进图例(那是说"斜纹是什么",不是说"这一块为什么空")。 */}
          {preHole && X(preHole.t1) - X(preHole.t0) >= 56 && (
            <text className="uzd-tr__holelab" x={(X(preHole.t0) + X(preHole.t1)) / 2} y={Y(100) + 15} textAnchor="middle">
              开始记录前
            </text>
          )}
          <line className="uzd-tr__pace" x1={X(v.start)} y1={Y(0)} x2={X(v.end)} y2={Y(100)} />
          {v.holes.map((h) => (
            <line key={h.t0} className="uzd-tr__bridge" x1={X(h.t0)} y1={Y(h.u0)} x2={X(h.t1)} y2={Y(h.u1)} />
          ))}
          {segs.map((s, i) => (
            <g key={i}>
              <path className="uzd-tr__area" d={`${s}V${Y(0)}H${s.slice(1, s.indexOf(','))}Z`} />
              <path className="uzd-tr__line" d={s} />
            </g>
          ))}
          {proj && (
            <>
              <line
                className={`uzd-tr__proj${projBad ? ' is-bad' : ''}`}
                x1={X(v.last.t)}
                y1={Y(v.last.u)}
                x2={X(proj.t)}
                y2={Y(proj.u)}
              />
              <circle className={`uzd-tr__end${projBad ? ' is-bad' : ''}`} cx={X(proj.t)} cy={Y(proj.u)} r={projBad ? 4 : 3} />
              {projBad ? (
                <line className="uzd-tr__hit" x1={X(proj.t)} x2={X(proj.t)} y1={Y(100)} y2={Y(0)} />
              ) : (
                <text className="uzd-tr__endlab" x={X(proj.t) - 6} y={Y(proj.u) - 7} textAnchor="end">
                  重置时 ≈ {Math.round(proj.u)}%
                </text>
              )}
            </>
          )}
          <line className="uzd-tr__now" x1={X(v.last.t)} x2={X(v.last.t)} y1={Y(100)} y2={Y(0)} />
          <circle className="uzd-tr__dot" cx={X(v.last.t)} cy={Y(v.last.u)} r={4} />
          <text
            className="uzd-tr__nowlab"
            x={X(v.last.t) - 7}
            y={nowLabelBelow ? Y(v.last.u) + 15 : Y(v.last.u) - 8}
            textAnchor="end"
          >
            {usageDetailPct(v.last.u)}%
          </text>
          {hover != null && (
            <>
              <line className="uzd-tr__xh" x1={X(hover)} x2={X(hover)} y1={Y(100)} y2={Y(0)} />
              {probe?.kind === 'val' && <circle className="uzd-tr__dot" cx={X(hover)} cy={Y(probe.u)} r={3.5} />}
            </>
          )}
        </svg>
        {tip && (
          <span className="uzd-tr__tip" style={{ left: Math.min(w - 90, Math.max(90, X(hover as number))), top: tipY - 8 }}>
            {tip}
          </span>
        )}
      </div>
      <TrendVerdictLine v={v} verdict={verdict} resetsAt={win.resetsAt} />
    </div>
  )
}

/** `vertical` 给窄列用(pill 面板的右列):三张卡竖着排,横排会把列宽撑爆。 */
export function UsageStatCards({ cell, p50, vertical }: { cell: Cell; p50: number; vertical?: boolean }): React.JSX.Element {
  const hit = hitRate(cell)
  return (
    <div className={`uzd__stats${vertical ? ' uzd__stats--col' : ''}`}>
      <div className="uzd__stat">
        <div className="uzd__stat-n is-good">{fmtPct(hit)}</div>
        <div className="uzd__stat-l">缓存命中率</div>
      </div>
      <div className="uzd__stat">
        <div className="uzd__stat-n">{fmtTokens(p50)}</div>
        <div className="uzd__stat-l">上下文中位数</div>
      </div>
      <div className="uzd__stat">
        <div className="uzd__stat-n">{cell.requests.toLocaleString('en-US')}</div>
        <div className="uzd__stat-l">{WINDOW_DAYS} 天请求数</div>
      </div>
    </div>
  )
}

/**
 * 「怎么用」这一块 —— 上面几块回答钱花在哪,这块回答什么用法导致花成这样,而后者才有能改的动作。
 *
 * 分两栏是刻意的:一栏「可以改的」、一栏「保持住的」。只列问题的面板会被关掉,而且做对的事同样
 * 需要被指名 —— 不然下次就不知道该保住什么。
 */
export function UsageHabitsBlock({
  habits,
  context
}: {
  habits?: UsageHabits
  context: ContextPercentiles
}): React.JSX.Element | null {
  // 老缓存里没有这块(v3 → v4 会整份重扫,只有升级后第一次打开会短暂缺)。宁可不画,也别画个空壳。
  if (!habits) return null
  const all = habitAdvice(habits, context)
  const fix = all.filter((a) => a.tone === 'warn')
  const keep = all.filter((a) => a.tone !== 'warn')
  return (
    <div className="settings__field uzd">
      <div className="uzd__h">
        <span>你的用法</span>
        <span className="uzd__h-rng">
          {habits.sessions} 个对话会话
          {habits.backgroundSessions > 0 && ` · 另有 ${habits.backgroundSessions} 个后台会话未计入`}
        </span>
      </div>
      {fix.length > 0 && (
        <>
          <div className="uzd__sub">可以改的</div>
          <UsageAdviceList items={fix} />
        </>
      )}
      {keep.length > 0 && (
        <>
          <div className="uzd__sub">保持住的</div>
          <UsageAdviceList items={keep} />
        </>
      )}
      <span className="settings__hint">
        口径:只统计你自己发起的对话,Selena 跑的后台会话(告警过滤那类)不算。要注意的是,这里的工具
        调用是<strong>助手</strong>发出的,不是你敲的 —— 但用量算在你头上,而 CLAUDE.md 里的规矩和 hook 能改到它。
      </span>
    </div>
  )
}

export function UsageAdviceList({ items }: { items: readonly UsageAdvice[] }): React.JSX.Element {
  return (
    <div className="uzd__tips">
      {items.map((a) => (
        <div className={`uzd__advice is-${a.tone}`} key={a.id}>
          <span className="uzd__advice-ico" aria-hidden="true">
            ◆
          </span>
          <span>
            <b>{a.head}。</b>
            {a.body}
          </span>
        </div>
      ))}
    </div>
  )
}

/**
 * 金额免责 —— **每个显示美元的地方都必须带上它**。
 *
 * 这不是客套:订阅制下这些钱不是他要付的,而 5 小时 / 7 天那两格百分比按什么口径算,各家都没有公开。
 * 少了这句,「这周花了 $2,793」会被读成账单。
 */
export function UsageUsdNote({ source, short = false }: { source: UsageSource; short?: boolean }): React.JSX.Element {
  const { vendor, scope } = USAGE_SOURCES[source]
  return (
    <span className="uzd__note">
      {short
        ? `只含${scope};金额按 ${vendor} API 价目表折算,不是账单`
        : `金额按 ${vendor} 公开的 API 价目表折算,用来回答「额度花在哪」。用订阅的话付的是月费,而 5 小时 / 7 天那两格的百分比按什么口径计算并未公开;用 API key 或网关的话,以服务商的账单为准 —— 所以这个数字是参考,不是账单,也不等于配额消耗。`}
    </span>
  )
}

/** 读不到日志时的样子。**不画空图** —— 空图和「你没用过」长得一模一样。 */
export function UsageUnavailable({ detail }: { detail?: string }): React.JSX.Element {
  return <div className="uzd__empty empty-state">{detail ?? '读不到本机的会话日志。'}</div>
}

/**
 * 「有数据可看吗」—— 两种都不该画图,但**说法必须不一样**。
 *
 * `available:false` 是"读不到"(目录没了 / 没权限 / 统计没跑起来);而读到了、这 7 天里一次都
 * 没跑过,是另一回事。第一版把后者画成了 7 根 0 高的柱子加一堆 0 —— e2e 抓到的就是这个:
 * 一张全 0 的图和"读不到"在屏幕上长得一模一样,而它们要人做的事完全不同(一个该去查,
 * 一个什么都不用做)。
 */
function emptyReason(d: UsageDetail): string | null {
  if (!d.available) return d.detail ?? '读不到本机的会话日志。'
  if (d.total.requests === 0) return `近 ${WINDOW_DAYS} 天没有 ${USAGE_SOURCES[d.source].label} 的模型请求 —— 这段时间没在这台机器上用过它。`
  return null
}

/**
 * 「正在统计…」。
 *
 * 刻意和 {@link UsageUnavailable} **用不同的类名**:两者都是"图还没出来"的一行灰字,但一个是
 * 过程、一个是结论。同一个类名的话,外面(包括 e2e)分不出"还在转"和"它已经放弃了" —— 而后者
 * 正是最需要被认出来的那个状态。
 */
function UsageLoading(): React.JSX.Element {
  return <div className="uzd__empty is-loading empty-state">正在统计近 {WINDOW_DAYS} 天…首次要把本机的会话日志扫一遍,可能要一两秒。</div>
}

/**
 * 拉一次某个来源的详情。来过的来源留着,来回切不重扫。
 *
 * `enabled` 为假时不发请求 —— pill 里那块要等人真的点开「详情」才扫盘(首次要读几百 MB)。
 */
export function useUsageDetail(source: UsageSource, enabled: boolean): { data: UsageDetail | null; loading: boolean } {
  const [got, setGot] = useState<Partial<Record<UsageSource, UsageDetail>>>({})
  const data = got[source] ?? null
  useEffect(() => {
    if (!enabled || data) return
    let alive = true
    const put = (d: UsageDetail): void => {
      if (alive) setGot((m) => ({ ...m, [source]: d }))
    }
    window.api.agent
      .usageDetail(source)
      .then(put)
      .catch(() => {
        // 取不到就**说取不到**,别退化成一份全 0 的数据 —— 那是句读起来正常的假话。
        put({
          source,
          logsDir: '',
          available: false,
          detail: '统计没跑起来(主进程没应答)。',
          days: [],
          total: { ...emptyBucket(), ...emptyParts() },
          models: [],
          projects: [],
          context: { p50: 0, p75: 0, p90: 0, p99: 0 },
          savedUsd: 0,
          computedAt: new Date().toISOString(),
          scannedFiles: 0,
          droppedFiles: 0,
          unreadableFiles: 0,
          elapsedMs: 0
        })
      })
    return () => {
      alive = false
    }
  }, [source, enabled, data])
  return { data, loading: enabled && !data }
}

/** pill 下拉里展开的那块(方案 A)。`onFullReport` 跳设置页的用量分区。 */
export function UsageDetailBody({
  detail,
  loading,
  accountDays = null,
  onFullReport
}: {
  detail: UsageDetail | null
  loading: boolean
  /** 引擎能报整个账号每天的量时给它 —— 有就占「每天」那一格,没有才画会话日志里算的那份。 */
  accountDays?: AccountDays
  onFullReport: () => void
}): React.JSX.Element {
  if (loading || !detail) return <UsageLoading />
  const now = new Date()
  const account = accountDays && hasAccountDays(accountDays, now) ? <AccountDayColumns days={accountDays} now={now} /> : null
  const empty = emptyReason(detail)
  if (empty)
    return (
      <>
        {account}
        <UsageUnavailable detail={empty} />
      </>
    )

  // 小面板只放最要紧的两条 —— 塞满就没人读了,剩下的在完整报告里。
  const tips = usageAdvice(detail).slice(0, 2)
  return (
    <>
      {/* 两列。单列时内容 729px 高,而实际窗口只有 800px —— 减去标题栏和留白后**只剩 7px 余量**,
          建议文案多换一行就又要滚。分成两列后高度砍掉近一半,余量才是真的。
          列宽走 auto-fit:面板被 max-width 挤窄时自动退回单列,不用另写断点。 */}
      <div className="uzd__grid">
        <div>
          <div className="uzd__h">
            <span>额度花在哪</span>
            <span className="uzd__h-rng">{fmtBucketUsd(detail.total)}</span>
          </div>
          <UsageSplitBar cell={detail.total} />

          {account ?? (
            <>
              <div className="uzd__h">
                <span>每天</span>
                <span className="uzd__h-rng">近 {WINDOW_DAYS} 天</span>
              </div>
              <UsageDayColumns days={detail.days} />
            </>
          )}
        </div>

        <div>
          <UsageStatCards cell={detail.total} p50={detail.context.p50} vertical />
          <UsageAdviceList items={tips} />
        </div>
      </div>

      <div className="uzd__foot">
        <UsageUsdNote source={detail.source} short />
        <button type="button" className="uzd__link" onClick={onFullReport}>
          完整报告 →
        </button>
      </div>
    </>
  )
}

/** 一张排行表(项目 / 模型共用)。 */
function UsageRank({ rows, total }: { rows: UsageDetail['projects']; total: number }): React.JSX.Element {
  const max = Math.max(...rows.map((r) => r.usd), 0)
  return (
    <div className="uzd__rank">
      {rows.map((r) => (
        <div className="uzd__rank-row" key={r.key} title={r.hint ?? r.key}>
          <span className="uzd__rank-name">{r.label}</span>
          <span className="uzd__rank-bar">
            <i className="uzd__rank-fill" style={{ width: `${max > 0 ? (r.usd / max) * 100 : 0}%` }} />
          </span>
          <span className="uzd__rank-val">{fmtBucketUsd(r)}</span>
          <span className="uzd__rank-pct">{total > 0 && !priceUnknown(r) ? fmtPct(r.usd / total, 0) : '—'}</span>
        </div>
      ))}
    </div>
  )
}

/** 设置页里的完整报告(方案 C)。各引擎的账分开看;打开时停在当前项目用的那个引擎上。 */
export function UsageReport({ initialSource }: { initialSource: UsageSource }): React.JSX.Element {
  const [source, setSource] = useState<UsageSource>(initialSource)
  return (
    <>
      <div className="settings__field">
        <Segmented label="看哪个引擎的用量" value={source}>
          {USAGE_SOURCE_IDS.filter((id) => ENGINES[id].implemented || id === initialSource).map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={source === id}
              className={`segmented__btn${source === id ? ' is-active' : ''}`}
              onClick={() => setSource(id)}
            >
              {USAGE_SOURCES[id].label}
            </button>
          ))}
        </Segmented>
      </div>
      <UsageSourceReport source={source} />
    </>
  )
}

function UsageSourceReport({ source }: { source: UsageSource }): React.JSX.Element {
  const { data, loading } = useUsageDetail(source, true)

  if (loading || !data) {
    return (
      <div className="settings__field">
        <UsageLoading />
      </div>
    )
  }
  const empty = emptyReason(data)
  if (empty) {
    return (
      <div className="settings__field">
        <UsageUnavailable detail={empty} />
        <span className="settings__hint">
          这份统计读的是{USAGE_SOURCES[source].logs}。顶栏那颗用量条用的是另一个数据源(账号的额度接口),
          它只给百分比、没有 token 明细 —— 所以这两处互不影响,一个读不到不代表另一个也坏了。
        </span>
      </div>
    )
  }

  const t = data.total
  const write = t.cacheWrite1h + t.cacheWrite5m
  return (
    <>
      <div className="settings__field uzd uzd--report">
        <div className="uzd__h">
          <span>近 {WINDOW_DAYS} 天</span>
          <span className="uzd__h-rng">
            {t.requests.toLocaleString('en-US')} 次请求 · 等效 {fmtBucketUsd(t)}
          </span>
        </div>

        <div className="uzd__stats uzd__stats--wide">
          <div className="uzd__stat">
            <div className="uzd__stat-n">{fmtTokens(t.output)}</div>
            <div className="uzd__stat-l">输出</div>
          </div>
          <div className="uzd__stat">
            <div className="uzd__stat-n">{fmtTokens(t.cacheRead)}</div>
            <div className="uzd__stat-l">缓存读</div>
          </div>
          <div className="uzd__stat">
            <div className="uzd__stat-n">{fmtTokens(write)}</div>
            <div className="uzd__stat-l">缓存写</div>
          </div>
          <div className="uzd__stat">
            <div className="uzd__stat-n">{fmtTokens(t.input)}</div>
            <div className="uzd__stat-l">没命中的输入</div>
          </div>
          <div className="uzd__stat">
            <div className="uzd__stat-n is-good">{fmtPct(hitRate(t))}</div>
            <div className="uzd__stat-l">缓存命中率</div>
          </div>
        </div>

        <UsageDayColumns days={data.days} height={120} />
        <UsageSplitBar cell={t} />

        {/* 缓存省下的钱是这份报告里唯一一句好消息,而且数额很大 —— 值得单独占一行。 */}
        {data.savedUsd > 0 && (
          <div className="uzd__saved">
            缓存替你省下约 <b>{fmtUsd(data.savedUsd)}</b> —— 这些重读如果全按原价的输入计,要花{' '}
            {fmtUsd(data.savedUsd + t.usdCacheRead)}。
          </div>
        )}
      </div>

      <div className="settings__field uzd">
        <div className="uzd__h">
          <span>花在哪个项目</span>
        </div>
        <UsageRank rows={data.projects.slice(0, 8)} total={t.usd} />
        <span className="settings__hint">
          名字取自会话日志里记的启动目录,鼠标停上去看完整路径。两个目录末段同名时会自动往前多带一段
          (workspace/selena 和 other/selena),「Selena 后台」是 Selena 自己跑的定时会话。
        </span>
      </div>

      <div className="settings__field uzd">
        <div className="uzd__h">
          <span>用了哪些模型</span>
        </div>
        <UsageRank rows={data.models.slice(0, 8)} total={t.usd} />
      </div>

      <div className="settings__field uzd">
        <div className="uzd__h">
          <span>单次请求的上下文</span>
        </div>
        <div className="uzd__pcts">
          {(
            [
              ['中位', data.context.p50],
              ['p75', data.context.p75],
              ['p90', data.context.p90],
              ['p99', data.context.p99]
            ] as const
          ).map(([label, v]) => (
            <div className="uzd__pct" key={label}>
              <div className="uzd__pct-n">{fmtTokens(v)}</div>
              <div className="uzd__pct-l">{label}</div>
            </div>
          ))}
        </div>
        <span className="settings__hint">
          缓存读之所以能占掉大头,就是因为每次请求都要把这么大一坨历史重新带进去。这组数是近似值:分位数
          从直方图估出来(桶内插值),而且一个横跨窗口边界的会话,它窗口外那部分的上下文也会算进来。
        </span>
      </div>

      <div className="settings__field uzd">
        <div className="uzd__h">
          <span>值得留意的</span>
        </div>
        <UsageAdviceList items={usageAdvice(data)} />
      </div>

      <UsageHabitsBlock habits={data.habits} context={data.context} />

      <div className="settings__field">
        <span className="settings__hint">
          <UsageUsdNote source={source} />
        </span>
        <span className="settings__hint">
          数据源:{USAGE_SOURCES[source].logs} —— 本机 {data.logsDir}
          ,加上{source === 'claude-code' ? '每台远程节点上那些项目' : `登记着 ${USAGE_SOURCES[source].label} 的那些远程节点上`}的同一份日志(在那台机器上扫、只把摘要传回来)
          {source !== 'claude-code' && '。同一个账号在别处用掉的不在里面,Selena 后台那些一次性的小请求也不在(它们不写日志)'}
          。含手机远程发起的对话(同一份日志)。这一轮重扫了 {data.scannedFiles} 个文件,耗时 {data.elapsedMs}ms。
        </span>
        {/* 少算了就必须说 —— 「花了 X」和「至少花了 X」是两个结论(判据见 UsageDetail.unreadableFiles)。 */}
        {(data.unreadableFiles > 0 || data.droppedFiles > 0 || (data.unreachableEngines?.length ?? 0) > 0) && (
          <span className="settings__hint settings__hint--bad">
            ⚠️ 这份账是<strong>偏小</strong>的:
            {/* 整台节点缺席排在最前面:少几个文件和少一整台机器不是一个量级。 */}
            {(data.unreachableEngines?.length ?? 0) > 0 &&
              `节点「${data.unreachableEngines!.join('」「')}」整台读不到(没连上?),它上面所有项目的花费都不在这份账里`}
            {(data.unreachableEngines?.length ?? 0) > 0 && (data.unreadableFiles > 0 || data.droppedFiles > 0) && ';'}
            {data.unreadableFiles > 0 && `有 ${data.unreadableFiles} 份会话日志打不开(权限/刚被删/写坏了)`}
            {data.unreadableFiles > 0 && data.droppedFiles > 0 && '、'}
            {data.droppedFiles > 0 && `另有 ${data.droppedFiles} 份超出单轮扫描上限没算进来`}
            ,它们的花费没有计入上面任何一个数字。具体是哪些,去 设置→日志 里筛「用量」那一类。
          </span>
        )}
        {/* 价格未知和上面那条是两回事:那边是日志没读到,这边是读到了、但价目表里没这个模型。 */}
        {t.unpricedRequests > 0 && (
          <span className="settings__hint settings__hint--bad">
            ⚠️ 有 {t.unpricedRequests.toLocaleString('en-US')} 次请求用的模型<strong>价格未知</strong>(
            {data.models
              .filter((m) => m.unpricedRequests > 0)
              .map((m) => m.key)
              .join('、')}
            )—— 价目表里没有它们(网关模型,或者价目表之后才出的新模型)。token 照常统计,但花费没有算进任何金额,所以带「≥」的数字只是下限。
          </span>
        )}
      </div>
    </>
  )
}
