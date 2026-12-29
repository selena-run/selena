// 设置 →「待办」页的到点自动计时(`MeetingClockSettings`):日历会议开始/结束时替你开始与停止计时。
//
// 归「待办」页的判据是**这个开关改的是什么** —— 改的是待办的计时与完成状态,会议只是触发它的那件事。

import { useEffect, useState } from 'react'
import type { CalendarOptions } from '../../shared/butler'
import { DEFAULT_CALENDAR_OPTIONS } from '../../shared/butler'

/**
 * 「待办」页的到点自动计时 —— 会议开始/结束时替你开始与停止计时。
 *
 * 刻意**自己拉自己订**,不从别的面板传 props 进来:那是另一个面板的局部状态,
 * 跨面板穿线只会让两边都变脆。
 */
export function MeetingClockSettings(): React.ReactElement {
  const [calendar, setCalendar] = useState<CalendarOptions>(DEFAULT_CALENDAR_OPTIONS)

  useEffect(() => {
    let alive = true
    window.api.butler
      .get()
      .then((s) => {
        if (alive && s.calendar) setCalendar(s.calendar)
      })
      .catch(() => {})
    const offButler = window.api.butler.onChange((ev) => {
      if (ev.kind === 'change' && ev.snapshot.calendar) setCalendar(ev.snapshot.calendar)
    })
    return () => {
      alive = false
      offButler()
    }
  }, [])

  /** 自动计时开关(乐观更新 + 落盘;main 会 coerce 并广播回来)。 */
  const saveCalendar = (p: Partial<CalendarOptions>): void => {
    setCalendar((c) => ({ ...c, ...p }))
    void window.api.butler.setCalendarOptions({ ...calendar, ...p }).catch(() => {})
  }

  return (
    <div className="settings__field" id="set-clock">
      <span className="settings__label">到点自动计时</span>
      <span className="settings__hint">
        针对日历插件同步进来的会议:到点自动开始/结束计时。两个开关分开 ——
        计时只是记录,自动完成会真的把事项划掉。
      </span>
      <label className="mcp__flag butler__job">
        <input type="checkbox" checked={calendar.autoClockIn} onChange={(e) => saveCalendar({ autoClockIn: e.target.checked })} />
        <span className="butler__job-text">
          <span className="butler__job-name">会议开始时自动开始计时</span>
          <span className="settings__hint">同一时刻只有一个计时,所以开会时原本在计时的事项会先停下;会议结束、你回到电脑前时自动接回(期间手动动过计时,或者被打断超过 4 小时,就不接了)。</span>
        </span>
      </label>
      <label className="mcp__flag butler__job">
        <input type="checkbox" checked={calendar.autoComplete} onChange={(e) => saveCalendar({ autoComplete: e.target.checked })} />
        <span className="butler__job-text">
          <span className="butler__job-name">会议结束时停止计时并标记完成</span>
          <span className="settings__hint">只补最近 12 小时内结束的会;你手动改过状态或已完成的不动。</span>
        </span>
      </label>
    </div>
  )
}
