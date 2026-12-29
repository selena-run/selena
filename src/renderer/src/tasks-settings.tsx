// 设置面板拆文件(P3-3,2026-09-05)拆出来的一块:设置→待办(状态流 + 日常工作台预设标签)。
import { useEffect, useMemo, useState } from 'react'
import type { TaskWorkflow } from '../../shared/tasks'
import { DEFAULT_WORKFLOW, MAX_STATE_LEN, MAX_WORKFLOW_STATES, isTrashedTask, taskTags } from '../../shared/tasks'
import { DEFAULT_PCOL_EM, PCOL_EM_MAX, PCOL_EM_MIN, PROJECT_SWATCHES, nextSwatch, type TaskProject } from '../../shared/task-sched'
import { DEFAULT_PLAN_RULES, MAX_PLAN_RULES } from '../../shared/task-plan'
import {
  MAX_WORK_SPANS,
  fmtClockMin,
  fmtEffort,
  normalizeSpans,
  parseClockMin,
  spansTotal,
  type WorkSpan
} from '../../shared/task-capacity'
import { fieldId } from './settings-shared'
import { ProjectPill } from './task-sched-ui'
import { useSchedPrefs } from './use-sched-prefs'
import { useWorkcal } from './use-workcal'
import { coveredYears, getWorkcal, type WorkcalSnapshot } from '../../shared/workcal'
import './tasks-sched.css'

/** Configure the task manager's status keyword workflow (org TODO sequence). Self-
 *  contained: loads the main-owned workflow and saves via window.api.tasks. The `|` bar
 *  splits 进行中 (open) from 完成 (terminal) states; the ✓ action moves to the first
 *  完成 keyword and reopens recurring tasks to the first 进行中 keyword. */
export function TaskWorkflowSettings() {
  const [active, setActive] = useState<string[]>([...DEFAULT_WORKFLOW.active])
  const [done, setDone] = useState<string[]>([...DEFAULT_WORKFLOW.done])
  const [addActive, setAddActive] = useState('')
  const [addDone, setAddDone] = useState('')

  useEffect(() => {
    let alive = true
    window.api.tasks
      .list()
      .then((s) => {
        if (!alive) return
        setActive(s.workflow.active)
        setDone(s.workflow.done)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const save = (next: TaskWorkflow): void => {
    setActive(next.active)
    setDone(next.done)
    void window.api.tasks.setWorkflow(next)
  }
  const total = active.length + done.length
  const addTo = (which: 'active' | 'done', raw: string): void => {
    const v = raw.trim().slice(0, MAX_STATE_LEN)
    if (!v || total >= MAX_WORKFLOW_STATES) return
    if (active.includes(v) || done.includes(v)) return
    if (which === 'active') save({ active: [...active, v], done })
    else save({ active, done: [...done, v] })
  }
  const removeFrom = (which: 'active' | 'done', s: string): void => {
    if (which === 'active') {
      if (active.length <= 1) return // keep ≥1 open state
      save({ active: active.filter((x) => x !== s), done })
    } else {
      if (done.length <= 1) return // keep ≥1 done state
      save({ active, done: done.filter((x) => x !== s) })
    }
  }

  const chips = (which: 'active' | 'done', list: string[]): React.ReactNode => (
    <div className="task-editor__tags">
      {list.map((s) => (
        <button key={s} type="button" className="task-editor__tagchip is-on" title="移除" onClick={() => removeFrom(which, s)}>
          {s} ×
        </button>
      ))}
      <input
        className="task-editor__taginput"
        value={which === 'active' ? addActive : addDone}
        placeholder="加状态…"
        onChange={(e) => (which === 'active' ? setAddActive(e.target.value) : setAddDone(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            addTo(which, which === 'active' ? addActive : addDone)
            if (which === 'active') setAddActive('')
            else setAddDone('')
          }
        }}
      />
    </div>
  )

  return (
    <div className="settings__field" id={fieldId('workflow')}>
      <span className="settings__label">待办状态流</span>
      <span className="settings__hint">
        待办用到的状态关键词。默认只有「TODO」和「DONE / CANCELLED」两档 —— 原先那套 GTD 六档里,「SOMEDAY」说的就是没填日期、「NEXT」说的就是排在最近,日期字段已经在表达它们了;「在等别人」(GTD 的 Waiting For:球在别人手上)也不再是状态,它是待办行上一点即得的旗子。想要更多档自己加回来即可。✓ 完成会把待办移到第一个「完成」状态,重复的待办则前移到下个周期并重开为第一个「进行中」状态;直接把状态改成「完成」类则只关闭、不触发重复。「CANCELLED」建议留着:源头日历里被删掉、而你已经在上面记过东西的会议会被标成它。
      </span>
      <div className="settings__subfield">
        <span className="settings__sublabel">进行中(未完成)</span>
        {chips('active', active)}
      </div>
      <div className="settings__subfield">
        <span className="settings__sublabel">完成(终态)</span>
        {chips('done', done)}
      </div>
      <button
        type="button"
        className="btn btn--ghost"
        onClick={() => save({ active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] })}
      >
        恢复默认
      </button>
    </div>
  )
}
/**
 * 待办的语义自动标签开关(设置→待办)。
 *
 * ⚠️ 和下面的 `TagSettings`(会话的预设词表)**是两件事**,这里的说明必须自己说清楚是哪一条 ——
 * 两块都叫「标签」,挨着放,不说清就只能靠猜。待办这条链路刻意不读那张预设清单
 * (那份是照会话写的,对一池子工作会议只会硬凑废词,见 plan §5.5)。
 */
export function TaskAutoTagSettings({ on, onChange }: { on: boolean; onChange: (next: boolean) => void }) {
  return (
    <div className="settings__field" id={fieldId('task-autotag')}>
      <span className="settings__label">待办自动打标签</span>
      <span className="settings__hint">
        助理按待办的标题和内容猜几个主题词,标在待办行上 —— <b>点线下划线</b>的那几个就是它猜的,还没算数。
        在待办详情里点词本身 = 收下(它就变成你自己的标签),点 × = 否掉(以后不再给这条猜这个词)。
        它<b>只加不删</b>:你自己打的、从日历等来源同步过来的标签,它一个都不碰。
      </span>
      <label className="mcp__flag">
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
        <span>让助理猜(默认开启)</span>
      </label>
      <span className="settings__hint">
        关掉之后已经猜出来的词<b>留在原地</b>(那是既有的判断结果,不该被一个开关顺手毁掉),只是不再猜新的。
        它走的是「自动打标签」那个模型槽位 —— 不指定模型的话是 Haiku,一条待办判一次、标题改了才重判,不会反复烧。
      </span>
    </div>
  )
}

/**
 * 设置→待办→「项目」:哪些标签算项目(+颜色),以及工作时间段(每天的容量由它算)。
 *
 * 列出的是**待办里实际用到的**标签(人加的 + 外部日历镜像的,不含秘书还没认领的猜测),按条数排;
 * 已经设成项目、但当前没有待办在用的也留在表里(不然关掉一个就再也找不回来)。
 * 数据在主进程的 sidecar(main/task-sched-prefs.ts),这里改一格就整份写回 —— 只有设置页和
 * 待办面板两个写方,`byTitle` 不经这里(setSchedPrefs 不带它就沿用旧的)。
 */
export function TaskProjectSettings() {
  const prefs = useSchedPrefs()
  const [counts, setCounts] = useState<Map<string, number>>(new Map())
  // 拖滑块时只改本地草稿(清单那边每一格都重排一遍太吵),松手 / 键盘抬起 / 失焦才写一次。
  const [pcolDraft, setPcolDraft] = useState<number | null>(null)
  const commitPcol = (): void => {
    if (pcolDraft === null) return
    const v = pcolDraft
    setPcolDraft(null)
    if (v !== prefs.pcolEm) void window.api.tasks.setSchedPrefs({ pcolEm: v })
  }
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.api.tasks
        .list()
        .then((s) => {
          if (!alive) return
          const m = new Map<string, number>()
          for (const t of s.tasks) {
            if (isTrashedTask(t)) continue
            for (const g of taskTags(t)) m.set(g, (m.get(g) ?? 0) + 1)
          }
          setCounts(m)
        })
        .catch(() => {})
    }
    load()
    const off = window.api.tasks.onChange(() => load())
    return () => {
      alive = false
      off()
    }
  }, [])

  const projects = prefs.projects
  const rows = useMemo(() => {
    const tags = [...counts.keys()]
    for (const p of projects) if (!counts.has(p.tag)) tags.push(p.tag)
    const isProj = new Set(projects.map((p) => p.tag))
    // 项目在前(按设置里的顺序),其余按条数。
    return tags.sort((a, b) => {
      const pa = isProj.has(a)
      const pb = isProj.has(b)
      if (pa !== pb) return pa ? -1 : 1
      if (pa) return projects.findIndex((p) => p.tag === a) - projects.findIndex((p) => p.tag === b)
      return (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b, 'zh')
    })
  }, [counts, projects])

  const save = (next: TaskProject[]): void => void window.api.tasks.setSchedPrefs({ projects: next })
  const toggle = (tag: string): void => {
    if (projects.some((p) => p.tag === tag)) save(projects.filter((p) => p.tag !== tag))
    else save([...projects, { tag, color: nextSwatch(projects) }])
  }
  const recolor = (tag: string, color: string): void => save(projects.map((p) => (p.tag === tag ? { ...p, color } : p)))

  return (
    <div className="settings__field" id={fieldId('task-projects')}>
      <span className="settings__label">项目与容量</span>
      <span className="settings__hint">
        把一个标签设成「项目」之后,带它的待办在清单行首那一列出一枚带颜色的文件夹胶囊,排期看板的容量条也按项目着色。
        给一场同步来的会议打上项目标签,<b>以后同名的会自动继承</b>(按标题精确匹配,不经过模型)。
        一条待办挂了两个项目标签的,取你自己加的那几个里靠前的一个。
      </span>
      <WorkSpansEditor spans={prefs.workSpans} />
      <HolidaySettings />
      <div className="settings__subfield">
        <span className="settings__sublabel">项目列宽</span>
        <span className="tp-cap-in">
          <input
            type="range"
            aria-label="清单里项目那一列的宽度"
            min={PCOL_EM_MIN}
            max={PCOL_EM_MAX}
            step={0.2}
            value={pcolDraft ?? prefs.pcolEm}
            onChange={(e) => setPcolDraft(Number(e.target.value))}
            onPointerUp={commitPcol}
            onKeyUp={commitPcol}
            onBlur={commitPcol}
          />
          <span className="settings__hint">
            {/* 7.2em ≈ 图标 + 5 个汉字;每多 1em 多一个字。 */}
            约 {Math.max(1, Math.round((pcolDraft ?? prefs.pcolEm) - 2.2))} 个字 —— 更长的名字截成省略号,悬停看全名。
            {prefs.pcolEm !== DEFAULT_PCOL_EM && (
              <>
                {' '}
                <button type="button" className="pane__header-btn" onClick={() => void window.api.tasks.setSchedPrefs({ pcolEm: DEFAULT_PCOL_EM })}>
                  恢复默认
                </button>
              </>
            )}
          </span>
        </span>
      </div>
      <div className="settings__subfield">
        <span className="settings__sublabel">标签 → 项目</span>
        {rows.length === 0 ? (
          <span className="settings__hint">还没有待办用过标签。</span>
        ) : (
          <div className="tp-admin" role="list">
            {rows.map((tag) => {
              const p = projects.find((x) => x.tag === tag)
              return (
                <div className="tp-admin__row" role="listitem" key={tag}>
                  <span className="tp-admin__name">
                    {p ? <ProjectPill project={p} /> : <span className="tp-admin__tag">#{tag}</span>}
                    <span className="tp-admin__n">{counts.get(tag) ?? 0} 条</span>
                  </span>
                  <span className={`tp-swatches${p ? '' : ' is-off'}`} aria-hidden={!p}>
                    {PROJECT_SWATCHES.map((c) => (
                      <button
                        key={c}
                        type="button"
                        tabIndex={p ? 0 : -1}
                        className={p?.color === c ? 'is-on' : ''}
                        style={{ ['--c' as string]: c }}
                        aria-label={`换成 ${c}`}
                        onClick={() => recolor(tag, c)}
                      />
                    ))}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!!p}
                    aria-label={`把 ${tag} 设成项目`}
                    className={`tp-sw${p ? ' is-on' : ''}`}
                    onClick={() => toggle(tag)}
                  />
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 设置→待办→「AI 排期规则」:排期提示词里 `## 规则` 下面那段(shared/task-plan.ts 的 `DEFAULT_PLAN_RULES`)。
 *
 * 照「人设」那格的做法:本地草稿,失焦才写一次。主进程那头等于默认 / 空的都不存
 * (`normalizePlanRules`),所以「恢复默认」= 发一个空串,以后默认改了照样跟上。
 * 草稿等主进程回包再清 —— 先清的话会闪一下旧值(同 WorkSpansEditor)。
 */
export function TaskPlanRulesSettings() {
  const prefs = useSchedPrefs()
  const [draft, setDraft] = useState<string | null>(null)
  const saved = prefs.planRules ?? DEFAULT_PLAN_RULES
  const text = draft ?? saved
  const customized = text.trim() !== DEFAULT_PLAN_RULES
  // `shown` = 回包前先摆着的字:恢复默认发的是空串,摆出来的得是默认那段,不然会闪一下空框。
  const save = (next: string, shown = next): void => {
    setDraft(shown)
    const clear = (): void => setDraft((d) => (d === shown ? null : d))
    window.api.tasks.setSchedPrefs({ planRules: next }).then(clear, clear)
  }
  const commit = (): void => {
    if (draft === null) return
    if (draft.trim() === saved) setDraft(null)
    else save(draft)
  }
  return (
    <div className="settings__field" id={fieldId('task-plan-rules')}>
      <span className="settings__label">AI 排期规则</span>
      <span className="settings__hint">
        排期看板上「AI 排期」交给模型的规则 —— 想让它按你的习惯排(比如「周五下午不排写代码的活」),在这里加一条。改完点别处即保存。
      </span>
      <textarea
        className="settings__input tp-rules"
        rows={10}
        spellCheck={false}
        maxLength={MAX_PLAN_RULES}
        aria-label="AI 排期规则"
        value={text}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(null)
        }}
      />
      <span className="settings__hint">
        每天的情况、要排的待办、补充要求这几段数据,以及模型要回的 JSON 格式,由程序填写,这里改不了。
      </span>
      {customized && (
        <button
          type="button"
          className="btn btn--ghost tp-rules__reset"
          title="换回 Selena 自带的规则(会覆盖上面这段)"
          onClick={() => save('', DEFAULT_PLAN_RULES)}
        >
          恢复默认
        </button>
      )}
    </div>
  )
}

/** 时间段编辑器里一行的草稿(原样保留人敲的字,读不懂的就地标红)。 */
interface SpanDraft {
  start: string
  end: string
}

/**
 * 草稿 → 时间段 + 哪几格读不懂(`${行}:start` / `${行}:end`)。两格都空的那行当没加过、跳过;
 * 结束不晚于开始的两格一起标红(`normalizeSpans` 会把它默默丢掉,人看不出哪去了)。
 * 一段都没有也算错 —— 不然 `normalizeSpans` 会悄悄换回默认两段。
 */
function parseSpanDrafts(rows: readonly SpanDraft[]): { spans: WorkSpan[]; errs: Set<string> } {
  const spans: WorkSpan[] = []
  const errs = new Set<string>()
  rows.forEach((r, i) => {
    if (!r.start.trim() && !r.end.trim()) return
    const a = parseClockMin(r.start)
    const b = parseClockMin(r.end)
    if (a === null) errs.add(`${i}:start`)
    if (b === null) errs.add(`${i}:end`)
    if (a === null || b === null) return
    if (b <= a) {
      errs.add(`${i}:start`)
      errs.add(`${i}:end`)
      return
    }
    spans.push({ start: a, end: b })
  })
  if (spans.length === 0 && errs.size === 0) {
    errs.add('0:start')
    errs.add('0:end')
  }
  return { spans, errs }
}

const spansToDrafts = (spans: readonly WorkSpan[]): SpanDraft[] =>
  spans.map((s) => ({ start: fmtClockMin(s.start), end: fmtClockMin(s.end) }))

/**
 * 设置→待办→工作时间段(§7):容量由它算,取代原来的「每个工作日可排 N 小时」。
 *
 * 改动先留在本地草稿里,**焦点离开整块编辑器 / 回车 / 删一段**才提交:逐格提交的话,从「开始」
 * Tab 到「结束」那一下就会写一次,`normalizeSpans` 的排序 / 合并还会让行在人手底下换位置。
 * 有读不懂的格子就标红、整份不提交(不替人猜);Esc 放弃草稿。
 */
function WorkSpansEditor({ spans }: { spans: readonly WorkSpan[] }) {
  const [draft, setDraft] = useState<SpanDraft[] | null>(null)
  const [bad, setBad] = useState(false)
  // 新加的那一行挂载时抢焦点(autoFocus 只在挂载那一下生效)。
  const [addedAt, setAddedAt] = useState(-1)
  const rows = draft ?? spansToDrafts(spans)
  const parsed = parseSpanDrafts(rows)
  const total = spansTotal(parsed.errs.size === 0 ? normalizeSpans(parsed.spans) : spans)

  const commit = (next: SpanDraft[]): void => {
    setAddedAt(-1)
    const { spans: got, errs } = parseSpanDrafts(next)
    if (errs.size > 0) {
      setDraft(next)
      setBad(true)
      return
    }
    setBad(false)
    const norm = normalizeSpans(got)
    if (JSON.stringify(norm) === JSON.stringify(spans)) {
      setDraft(null)
      return
    }
    // 规整后的样子先留在草稿里,等主进程回包再清 —— 先清的话会闪一下旧值。
    const shown = spansToDrafts(norm)
    setDraft(shown)
    const clear = (): void => setDraft((d) => (d === shown ? null : d))
    window.api.tasks.setSchedPrefs({ workSpans: norm }).then(clear, clear)
  }
  const edit = (i: number, key: keyof SpanDraft, v: string): void =>
    setDraft(rows.map((r, k) => (k === i ? { ...r, [key]: v } : r)))
  const cancel = (): void => {
    setAddedAt(-1)
    setDraft(null)
    setBad(false)
  }
  const cell = (i: number, key: keyof SpanDraft, label: string): React.ReactNode => (
    <input
      className={`tp-in${bad && parsed.errs.has(`${i}:${key}`) ? ' is-err' : ''}`}
      inputMode="numeric"
      placeholder="HH:MM"
      aria-label={`第 ${i + 1} 段${label}`}
      autoFocus={key === 'start' && i === addedAt}
      value={rows[i]?.[key] ?? ''}
      onChange={(e) => edit(i, key, e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(rows)
        if (e.key === 'Escape') cancel()
      }}
    />
  )

  return (
    <div className="settings__subfield">
      <span className="settings__sublabel">工作时间(每个工作日)</span>
      <div
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10 }}
        onBlur={(e) => {
          if (draft !== null && !e.currentTarget.contains(e.relatedTarget as Node | null)) commit(draft)
        }}
      >
        {rows.map((_, i) => (
          <span className="tp-cap-in" key={i}>
            {cell(i, 'start', '开始')}
            <span className="settings__hint" aria-hidden>
              –
            </span>
            {cell(i, 'end', '结束')}
            <button
              type="button"
              className="pane__header-btn"
              disabled={rows.length <= 1}
              aria-label={`删掉第 ${i + 1} 段`}
              title={rows.length <= 1 ? '至少留一段' : undefined}
              onClick={() => commit(rows.filter((__, k) => k !== i))}
            >
              删掉
            </button>
          </span>
        ))}
        <span className="tp-cap-in">
          <button
            type="button"
            className="pane__header-btn"
            disabled={rows.length >= MAX_WORK_SPANS}
            title={rows.length >= MAX_WORK_SPANS ? `最多 ${MAX_WORK_SPANS} 段` : undefined}
            onClick={() => {
              setAddedAt(rows.length)
              setDraft([...rows, { start: '', end: '' }])
            }}
          >
            + 加一段
          </button>
          <span className="settings__hint">每天 {fmtEffort(total)}</span>
        </span>
      </div>
      <span className="settings__hint">容量由工作时间算;会议只扣落在这些时段里的部分;今天从此刻往后算。</span>
    </div>
  )
}

/** ISO → `11-20 14:35`。 */
const fmtAt = (iso: string): string => {
  const d = new Date(iso)
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 设置→待办→法定节假日:收录了哪几年、上次联网检查、最近哪一年新增 / 更新了(带国务院原文链接)、
 * 人手标过的日子。表本身在 userData/holidays-cn/(main/holidays.ts),这里只看 + 「立即检查」+ 去掉覆盖。
 */
function HolidaySettings() {
  useWorkcal()
  const snap = getWorkcal()
  const [busy, setBusy] = useState(false)
  const years = coveredYears()
  const papers = new Map(snap.years.map((y) => [y.year, y.papers[0]]))
  const overrides = Object.entries(snap.overrides).sort(([a], [b]) => a.localeCompare(b))
  const check = (): void => {
    setBusy(true)
    const done = (): void => setBusy(false)
    void (window.api.tasks.workcalRefresh?.() ?? Promise.resolve(null as unknown as WorkcalSnapshot)).then(done, done)
  }
  return (
    <div className="settings__subfield">
      <span className="settings__sublabel">法定节假日</span>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
        <span className="settings__hint">
          已收录 {years.length ? years.join('、') : '(无)'} 年
          {snap.checkedAt ? ` · 上次检查 ${fmtAt(snap.checkedAt)}` : ' · 还没联网检查过'}
          {snap.checkError ? <span className="is-warn"> · 上次没检查成:{snap.checkError}</span> : null}
        </span>
        {snap.changes.slice(0, 3).map((c) => (
          <span className="settings__hint" key={`${c.year}-${c.at}`}>
            {fmtAt(c.at)} {c.year} 年放假安排{c.kind === 'added' ? '已收录' : '已更新'}
            {papers.get(c.year) ? (
              <>
                {' · '}
                <a href={papers.get(c.year)} target="_blank" rel="noreferrer">
                  国务院原文
                </a>
              </>
            ) : null}
          </span>
        ))}
        {overrides.length > 0 && (
          <span className="settings__hint">
            手动标过:
            {overrides.map(([date, o], i) => (
              <span key={date}>
                {i > 0 && '、'}
                {date.slice(5)} {o.off ? o.name ?? '休息' : '上班'}
                <button
                  type="button"
                  className="pane__header-btn"
                  style={{ marginLeft: 4 }}
                  aria-label={`去掉 ${date} 的手动标记`}
                  onClick={() => void window.api.tasks.workcalSetOverride?.(date, null)}
                >
                  去掉
                </button>
              </span>
            ))}
          </span>
        )}
        <button type="button" className="pane__header-btn" disabled={busy} onClick={check}>
          {busy ? '检查中…' : '立即检查'}
        </button>
      </div>
      <span className="settings__hint">
        数据来自国务院办公厅每年的放假通知(经 holiday-cn 整理),每周联网检查一次:新的年份收进来,改过的整年更新。
        看板列头右键可以把某天标成休息(年假)或上班,联网更新不会覆盖你标的。
      </span>
    </div>
  )
}

/** Editor for the preset tags used to auto-classify daily-workspace conversations. */
export function TagSettings({ tags, onChange }: { tags: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const t = draft.trim().slice(0, 16)
    if (t && !tags.includes(t)) onChange([...tags, t])
    setDraft('')
  }
  return (
    <div className="settings__field" id={fieldId('tags')}>
      <span className="settings__label">预设标签</span>
      <span className="settings__hint">
        日常工作台的对话会自动打上标签,方便之后在会话历史里按标签检索。这里列了标签,AI
        就只从清单里选;清单留空,它自己拟(2-6 字的主题词)。两种情况下都是拿不准就不打。
      </span>
      <div className="butler__addrow">
        <input
          className="settings__input butler__input"
          placeholder="加一个标签,回车添加"
          maxLength={16}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add()
          }}
        />
        <button className="pane__header-btn" type="button" onClick={add}>
          添加
        </button>
      </div>
      <ul className="butler__list">
        {tags.map((t) => (
          <li key={t} className="butler__item">
            <span className="butler__text">{t}</span>
            <button
              className="butler__del"
              type="button"
              aria-label="删除"
              onClick={() => onChange(tags.filter((x) => x !== t))}
            >
              ×
            </button>
          </li>
        ))}
        {tags.length === 0 && <li className="mcp__empty empty-state">清单为空 —— AI 会自己拟标签。</li>}
      </ul>
    </div>
  )
}
