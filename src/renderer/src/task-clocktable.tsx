// The clocktable body (org clocktable) inside the bottom stats sheet in tasks.tsx. The
// window (from/to) is driven by the period the parent selected, so it updates live.
//
// 左:按**项目**的环形图(2026-11-09,原先是按标签的条形图)。项目 = 排期设置里认定的项目
//    标签,一条待办只归一个(`projectSlices` 顶注),各份互斥、加起来就是总时长 —— 所以能画成饼。
//    颜色就是项目自己的颜色(清单行首胶囊、容量条分段用的同一个),不按排名另发一套:同一个项目
//    在面板里各处必须是同一个色。
//    ⚠️ 项目色板(`PROJECT_SWATCHES`)跑过分类色板校验,相邻对的色盲区分度不达标(红/绿那对
//    deutan ΔE≈5)—— 所以图例**每一行都写名字 + 时长 + 占比**,扇区色从来不是唯一的身份线索。
//    按标签那份统计(`computeReport` 的 `perTag`)**保留不删**,只是这里不再展示 —— 用户的意思是
//    "后面看是否有必要再放出来",要放回来时数据是现成的。
// 右:按事项的条形图(单一系列的量级比较,每根条都带数值),没动。

import { useState } from 'react'
import type { TasksSnapshot } from '../../shared/tasks'
import type { TaskProject } from '../../shared/task-sched'
import { computeReport, fmtDuration, projectSlices, type ProjectSlice } from './task-types'

/** 环的几何(viewBox 单位)。粗细取半径的 ~30%:细到看不出面积就退化成一圈描边了。 */
const SIZE = 132
const R = 50
const STROKE = 16
/** 扇区之间留的缝(弧长,viewBox 单位)—— 相邻同明度的两色靠它分开,不靠色差。 */
const GAP = 2

function pct(ms: number, total: number): string {
  const p = (ms / total) * 100
  return p >= 10 || p === 0 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`
}

function ProjectDonut({ slices, total, hasProjects }: { slices: ProjectSlice[]; total: number; hasProjects: boolean }) {
  const [hot, setHot] = useState<number | null>(null)
  const C = 2 * Math.PI * R
  const multi = slices.length > 1
  let acc = 0
  const arcs = slices.map((s, i) => {
    const len = (s.ms / total) * C
    const start = acc
    acc += len
    // 太窄的扇区扣掉缝之后就没了:至少留 0.5 让它在环上还看得见一道。
    const draw = multi ? Math.max(0.5, len - GAP) : len
    return { s, i, start, draw }
  })
  const focus = hot === null ? null : slices[hot] ?? null
  return (
    <div className="tv-ct-pie" onMouseLeave={() => setHot(null)}>
      <div className="tv-ct-donut">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} width={SIZE} height={SIZE} role="img" aria-label="按项目的时间占比">
          <circle className="tv-ct-donut-track" cx={SIZE / 2} cy={SIZE / 2} r={R} strokeWidth={STROKE} />
          <g transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}>
            {arcs.map(({ s, i, start, draw }) => (
              <circle
                key={s.tag ?? '\0none'}
                className={`tv-ct-arc${s.color ? '' : ' is-none'}${hot !== null && hot !== i ? ' is-dim' : ''}`}
                cx={SIZE / 2}
                cy={SIZE / 2}
                r={R}
                strokeWidth={STROKE}
                stroke={s.color ?? undefined}
                strokeDasharray={`${draw} ${C - draw}`}
                strokeDashoffset={-start}
                onMouseEnter={() => setHot(i)}
              >
                <title>{`${s.label} · ${fmtDuration(s.ms)} · ${pct(s.ms, total)}`}</title>
              </circle>
            ))}
          </g>
        </svg>
        {/* 圆心:平时是总时长;悬停某一份时换成那一份的时长 + 占比。 */}
        <div className="tv-ct-donut-c" aria-hidden="true">
          <b>{fmtDuration(focus ? focus.ms : total)}</b>
          <small>{focus ? pct(focus.ms, total) : '合计'}</small>
        </div>
      </div>
      <div className="tv-ct-legend">
        {slices.map((s, i) => (
          <div
            key={s.tag ?? '\0none'}
            className={`tv-ct-lg${hot === i ? ' is-hot' : ''}${hot !== null && hot !== i ? ' is-dim' : ''}`}
            onMouseEnter={() => setHot(i)}
          >
            <i className={`tv-ct-sw${s.color ? '' : ' is-none'}`} style={s.color ? { background: s.color } : undefined} />
            <span className="tv-ct-k" title={s.label}>
              {s.label}
            </span>
            <span className="tv-ct-v">{fmtDuration(s.ms)}</span>
            <span className="tv-ct-p">{pct(s.ms, total)}</span>
          </div>
        ))}
        {!hasProjects && <div className="tv-ct-hint">还没有设项目 —— 在 设置 › 待办 › 项目与容量 里把标签设成项目。</div>}
      </div>
    </div>
  )
}

export function Clocktable({
  snapshot,
  from,
  to,
  now,
  projects
}: {
  snapshot: TasksSnapshot
  from: string
  to: string
  now: number
  projects: readonly TaskProject[]
}) {
  const report = computeReport(snapshot, from, to, now)
  if (report.grandTotalMs === 0) return <div className="tv-ct-empty empty-state empty-state--panel">这个范围内还没有计时记录。</div>
  const slices = projectSlices(report, snapshot, projects)
  const maxTask = Math.max(1, ...report.perTask.map((r) => r.ms))
  const bar = (key: string, label: string, ms: number, max: number) => (
    <div key={key} className="tv-ct-row">
      <span className="tv-ct-k" title={label}>{label}</span>
      <span className="tv-ct-bar"><span className="tv-ct-fill" style={{ width: `${(ms / max) * 100}%` }} /></span>
      <span className="tv-ct-v">{fmtDuration(ms)}</span>
    </div>
  )
  return (
    <div className="tv-ct">
      <div className="tv-ct-group">
        <div className="tv-ct-cap">按项目</div>
        <ProjectDonut slices={slices} total={report.grandTotalMs} hasProjects={projects.length > 0} />
      </div>
      <div className="tv-ct-group">
        <div className="tv-ct-cap">按事项</div>
        {report.perTask.map((r) => bar(r.taskId, r.title || '(无标题)', r.ms, maxTask))}
      </div>
    </div>
  )
}
