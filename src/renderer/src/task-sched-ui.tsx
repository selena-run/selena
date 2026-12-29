// 待办排期的几枚共用小件:项目胶囊、预估徽标、容量条、几颗图标。
//
// 清单行(task-row)、排期看板(task-board)、详情(task-detail)、设置页、FAB 预览五处都画这几样,
// **同一份组件** —— 两处各画一份的话,文件夹图标/胶囊底色迟早漂开(来源图标那次的教训)。
// 设计稿第四轮定稿。

import type { DayLoad } from '../../shared/task-capacity'
import { fmtEffort } from '../../shared/task-capacity'
import type { TaskProject } from '../../shared/task-sched'

export function IconFolder({ size = 11 }: { size?: number }) {
  return (
    <svg data-glyph="sched-folder" className="proj-ic" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3.4l1.6 1.6H13A1.5 1.5 0 0 1 14.5 5.6V12A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12z" />
    </svg>
  )
}

/** AI 的记号(✦ 两颗星)—— 「AI 排期」按钮、卡上「有理由可看」、气泡头三处共用。 */
export function IconSparkle({ size = 14 }: { size?: number }) {
  return (
    <svg data-glyph="sparkle" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 1.5l1.4 3.6L13 6.5 9.4 7.9 8 11.5 6.6 7.9 3 6.5l3.6-1.4z" />
      <path d="M12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" opacity=".7" />
    </svg>
  )
}

export function IconPin({ size = 10 }: { size?: number }) {
  return (
    <svg data-glyph="sched-pin" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M9.8 1.5l4.7 4.7-1.4.4-2.4 2.4.2 3.2-1.4 1.4-2.8-2.8-3.6 3.6-.7-.7 3.6-3.6L3.2 7.3l1.4-1.4 3.2.2 2.4-2.4z" />
    </svg>
  )
}

export function IconCal({ size = 12 }: { size?: number }) {
  return (
    <svg data-glyph="calendar" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} aria-hidden="true">
      <rect x="2" y="3" width="12" height="11" rx="2" />
      <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" />
    </svg>
  )
}

/** 项目胶囊:文件夹图标(项目色)+ 名字,底色是项目色的 13%。名字长了省略号,悬停看全名。 */
export function ProjectPill({ project, className }: { project: TaskProject; className?: string }) {
  return (
    <span
      className={`tp-pill${className ? ` ${className}` : ''}`}
      style={{ ['--pc' as string]: project.color }}
      title={`项目:${project.tag}`}
    >
      <IconFolder />
      <span>{project.tag}</span>
    </span>
  )
}

/**
 * 预估的几种状态(设计稿 §5 那张表):
 *  - 没计过时:`≈2h`(muted);
 *  - 计时中:进度条 + `0:45 / 3h`(accent,进度 = 已计时 ÷ 预估);
 *  - 停了没做完:进度条 + `1:12 / 2h`;
 *  - 超时:同上但 warn 色 —— 不用 err:超时不算出错,只是预估偏了;
 *  - 跨天的事在日视图里:`≈2h30m / 5h`(分到这天的那份 + 总预估)。
 * 没预估的待办:`≈?` 半透明,提示"这条还没估"(按 e 设)。
 */
export function EffortBadge({
  effortMin,
  spentMs,
  running,
  shareMin
}: {
  effortMin: number | undefined
  spentMs: number
  running: boolean
  /** 跨天的事分到这天的那份(只在日视图里给)。 */
  shareMin?: number
}) {
  if (!effortMin) {
    return (
      <span className="tv-eff is-none" title="还没估时 —— 按 e 设预估">
        ≈?
      </span>
    )
  }
  const spentMin = Math.floor(spentMs / 60000)
  if (spentMin <= 0 && !running) {
    return (
      <span className="tv-eff" title={`预估 ${fmtEffort(effortMin)}`}>
        ≈{fmtEffort(shareMin ?? effortMin)}
        {shareMin !== undefined && shareMin !== effortMin && <small> / {fmtEffort(effortMin)}</small>}
      </span>
    )
  }
  const over = spentMin > effortMin
  const pct = Math.min(100, Math.round((spentMin / effortMin) * 100))
  const hm = `${Math.floor(spentMin / 60)}:${String(spentMin % 60).padStart(2, '0')}`
  return (
    <span
      className={`tv-eff${running ? ' is-run' : ''}${over ? ' is-over' : ''}`}
      title={over ? `超出预估 ${fmtEffort(spentMin - effortMin)}` : `还剩 ${fmtEffort(effortMin - spentMin) || '0m'}`}
    >
      <span className="tv-eff__bar" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
      {hm} / {fmtEffort(effortMin)}
    </span>
  )
}

export interface CapSeg {
  id: string
  title: string
  min: number
  color?: string
}

/**
 * 一天的容量条:斜纹灰 = 会议、浅灰 = 留出、彩色段 = 活(按项目着色,**顺序和卡片先后一致**)、
 * 竖线 = 当天容量、红色斜纹 = 超出。比例尺取 max(容量, 已用) × 1.04,超出时竖线左移、红段露出来。
 *
 * ⚠️ 不靠 border 画任何东西:倒影皮 `--bw` 是 0(见那条「月历今日圆环在零描边皮下消失」的记忆)。
 */
export function CapBar({ load, segs, thin }: { load: DayLoad; segs: readonly CapSeg[]; thin?: boolean }) {
  const cap = load.capMin
  const work = segs.reduce((a, s) => a + Math.max(0, s.min), 0)
  const used = load.blockMin + load.reserveMin + work
  const scale = Math.max(cap, used, 1) * 1.04
  const pct = (m: number): string => `${(m / scale) * 100}%`
  let acc = load.blockMin + load.reserveMin
  const parts: React.ReactNode[] = []
  for (const s of segs) {
    if (s.min <= 0) continue
    const inCap = Math.max(0, Math.min(s.min, cap - acc))
    const over = s.min - inCap
    if (inCap > 0)
      parts.push(
        <i
          key={s.id}
          className="t"
          style={{ ['--pc' as string]: s.color ?? 'var(--muted)', width: `calc(${pct(inCap)} - 1px)` }}
          title={`${s.title} ${fmtEffort(s.min)}`}
        />
      )
    if (over > 0) parts.push(<i key={`${s.id}-ov`} className="ov" style={{ width: `calc(${pct(over)} - 1px)` }} title={`超出 ${fmtEffort(over)}`} />)
    acc += s.min
  }
  return (
    // --cap-w / --cap-hr:容量在条上的位置、一小时占容量的百分比。基座不用;给想按小时画格子的皮
    // (手账的打卡格)—— 条的比例尺每天不一样,一小时多宽 CSS 自己算不出来。
    <div
      className={`tp-cap${thin ? ' is-thin' : ''}`}
      style={{ ['--cap-w' as string]: pct(cap), ['--cap-hr' as string]: `${(60 / Math.max(cap, 1)) * 100}%` }}
      aria-hidden="true"
    >
      <i className="m" style={{ width: pct(load.blockMin) }} title={`会议 ${fmtEffort(load.blockMin) || '0m'}`} />
      {load.reserveMin > 0 && <i className="r" style={{ width: `calc(${pct(load.reserveMin)} - 1px)` }} title={`留出 ${fmtEffort(load.reserveMin)}`} />}
      {parts}
      <span className="tp-cap__line" style={{ left: pct(cap) }} />
    </div>
  )
}

/** 「剩 1h30m」/「超 45m」—— 剩不到 1h 用 warn,超了用 err。 */
export function LeftLabel({ left }: { left: number }) {
  const cls = left < 0 ? ' is-over' : left < 60 ? ' is-tight' : ''
  return <span className={`tp-left${cls}`}>{left < 0 ? `超 ${fmtEffort(-left)}` : `剩 ${fmtEffort(left) || '0m'}`}</span>
}

/** 会议算不算进容量 —— 定义挪到了 shared(主进程 AI 排期要同一条口径),这里转出去免得改一圈 import。 */
export { blockCounts } from '../../shared/task-capacity'
