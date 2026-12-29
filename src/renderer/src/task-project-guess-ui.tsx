// 秘书猜的项目标签 —— 渲染层的两个入口(主进程在 main/task-project-guess.ts,纯逻辑在 shared/)。
//
//  1. 清单顶上一条「秘书猜了 N 条待办的项目归属 · 核对」→ 浮层逐条勾选(猜错的点项目就地换一个),一次归上;
//  2. 详情「项目」那一行:没挂项目、又有猜测时,跟一句「秘书猜「X」· 理由 [是] [不是]」。
//
// 猜测只是建议:主进程不写待办,他点「是」才写 userTags(同详情页手选项目那条路)。
// 有把握的默认勾上;「可能」档默认不勾 —— bench 上模型给的几乎全是这一档,默认勾等于替他拍板。

import { useEffect, useMemo, useRef, useState } from 'react'
import type { OrgTask } from '../../shared/tasks'
import { projectOf, type TaskProject } from '../../shared/task-sched'
import { groupKey, type ProjectGuess } from '../../shared/task-project-guess'
import type { ProjectGuessDecideResult } from '../../shared/api/tasks'
import { AnchoredPopover } from './ui-shared'
import { ProjectPill } from './task-sched-ui'
import { pushTaskUndo, undoSince, type UndoRun } from './task-undo'

type Guesses = Record<string, ProjectGuess>

/**
 * 订阅猜测。桥上没有这几个方法(jsdom 单测只桩了一部分)⇒ 安静地退回空表,同 useSchedPrefs。
 */
export function useProjectGuesses(): Guesses {
  const [g, setG] = useState<Guesses>({})
  useEffect(() => {
    let alive = true
    const api = window.api?.tasks as Partial<typeof window.api.tasks> | undefined
    api?.projectGuesses?.()
      .then((v) => {
        if (alive) setG(v)
      })
      .catch(() => {})
    const off = api?.onProjectGuesses?.((v) => {
      if (alive) setG(v)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [])
  return g
}

/** 一行 = 一组(同名会议 / 同一件事的几份合成一行),送裁决时只送组里第一条的 id(主进程按组写)。 */
export interface GuessRow {
  key: string
  task: OrgTask
  n: number
  guess: ProjectGuess
  project: TaskProject
}

/**
 * 猜测 × 当前清单 → 要核对的行。挂上项目的(他刚手选了,主进程还没推新表)、
 * 删掉的、猜的项目已经不在项目表里的,都不列。
 */
export function guessRows(tasks: readonly OrgTask[], guesses: Guesses, projects: readonly TaskProject[]): GuessRow[] {
  const rows = new Map<string, GuessRow>()
  for (const t of tasks) {
    const guess = guesses[t.id]
    if (!guess || t.deletedAt) continue
    if (projectOf(t, projects)) continue
    const project = projects.find((p) => p.tag === guess.tag)
    if (!project) continue
    const key = groupKey(t)
    const hit = rows.get(key)
    if (hit) hit.n++
    else rows.set(key, { key, task: t, n: 1, guess, project })
  }
  // 有把握的在前;同档按项目聚在一起,扫一眼就知道每个项目归进去了什么。
  return [...rows.values()].sort(
    (a, b) => Number(!!a.guess.maybe) - Number(!!b.guess.maybe) || a.project.tag.localeCompare(b.project.tag) || a.task.title.localeCompare(b.task.title)
  )
}

async function decide(items: { taskId: string; accept: boolean }[]): Promise<ProjectGuessDecideResult | null> {
  try {
    return await window.api.tasks.decideProjectGuesses(items)
  } catch {
    return null
  }
}

/** 撤销「归上」:把这几组的 userTags 写回归之前的样子。猜测不会回来(那一组已经判过了)。 */
const undoAccept = (keys: ReadonlySet<string>, before: readonly OrgTask[]): Promise<UndoRun> =>
  undoSince(before.filter((t) => keys.has(groupKey(t))), ['userTags'])

// ── 清单顶上那一条 ───────────────────────────────────────────────────────────

export function ProjectGuessStrip({
  tasks,
  guesses,
  projects,
  onToast
}: {
  tasks: readonly OrgTask[]
  guesses: Guesses
  projects: readonly TaskProject[]
  onToast: (t: { text: string; undo?: UndoRun }) => void
}): React.JSX.Element | null {
  const rows = useMemo(() => guessRows(tasks, guesses, projects), [tasks, guesses, projects])
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement | null>(null)
  if (rows.length === 0) return null
  const sure = rows.filter((r) => !r.guess.maybe).length
  return (
    <div className="pg-strip">
      <span className="pg-strip__t">
        助理猜了 <b>{rows.length}</b> 条待办的项目归属
        {sure < rows.length && <span className="pg-strip__m">{sure ? `(${rows.length - sure} 条只是可能)` : '(都只是可能)'}</span>}
      </span>
      <button ref={btn} type="button" className="tc-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        核对
      </button>
      {open && btn.current && (
        <GuessPopover anchor={btn.current} rows={rows} tasks={tasks} projects={projects} onToast={onToast} onClose={() => setOpen(false)} />
      )}
    </div>
  )
}

function GuessPopover({
  anchor,
  rows,
  tasks,
  projects,
  onToast,
  onClose
}: {
  anchor: HTMLElement
  rows: readonly GuessRow[]
  tasks: readonly OrgTask[]
  projects: readonly TaskProject[]
  onToast: (t: { text: string; undo?: UndoRun }) => void
  onClose: () => void
}): React.JSX.Element {
  // 勾着的组键。「可能」档默认不勾(见文件头)。
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set(rows.filter((r) => !r.guess.maybe).map((r) => r.key)))
  // 他把猜的项目改成了别的:组键 → 他选的标签。和猜的一样就不记。
  const [picked, setPicked] = useState<ReadonlyMap<string, string>>(() => new Map())
  // 哪一行的项目选择展开着。就地展开在行下面,不另开浮层 —— 嵌一层 AnchoredPopover 会 portal 到
  // body,点它算「点在外面」,外层核对浮层当场就收了。
  const [menu, setMenu] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 浮层开着时主进程推了新表(别的入口裁决了几条)⇒ 只保留还在的。
  const live = rows.filter((r) => on.has(r.key))
  const toggle = (k: string): void =>
    setOn((cur) => {
      const next = new Set(cur)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  const targetOf = (row: GuessRow): TaskProject => {
    const tag = picked.get(row.key)
    return (tag && projects.find((p) => p.tag === tag)) || row.project
  }
  // 选了项目 = 他拍了板 ⇒ 顺手勾上(不然改完还得再去点一下勾,而且「可能」档默认是不勾的)。
  const pick = (row: GuessRow, tag: string): void => {
    setPicked((cur) => {
      const next = new Map(cur)
      if (tag === row.project.tag) next.delete(row.key)
      else next.set(row.key, tag)
      return next
    })
    setOn((cur) => new Set(cur).add(row.key))
    setMenu(null)
  }
  const report = (r: ProjectGuessDecideResult | null, ok: string, undo?: UndoRun): void => {
    if (!r) onToast({ text: '没改成:主进程没响应' })
    else if (r.failed.length) onToast({ text: `${ok};${r.failed.length} 条没改成(${r.failed[0]!.reason})`, ...(undo ? { undo } : {}) })
    else onToast({ text: ok, ...(undo ? { undo } : {}) })
  }
  const accept = async (): Promise<void> => {
    if (busy || live.length === 0) return
    setBusy(true)
    const r = await decide(
      live.map((x) => {
        const tag = picked.get(x.key)
        return tag ? { taskId: x.task.id, accept: true, tag } : { taskId: x.task.id, accept: true }
      })
    )
    // `tasks` 是按下去那一刻的那份(闭包里的),所以拿它当「归之前」。
    const undo = r ? await undoAccept(new Set(live.map((x) => x.key)), tasks) : undefined
    setBusy(false)
    const n = live.reduce((s, x) => s + x.n, 0)
    report(r, `${n} 条归了项目`, undo)
    onClose()
  }
  const reject = async (row: GuessRow): Promise<void> => {
    const r = await decide([{ taskId: row.task.id, accept: false }])
    report(r, `「${row.task.title}」不是「${row.project.tag}」—— 以后不再这么猜`)
  }
  return (
    <AnchoredPopover anchor={anchor} className="tv-pop tc-pop tc-bulk pg-pop" onClose={onClose}>
      <div className="tc-pop-h">
        助理猜的项目 <b>{rows.length}</b> 条
      </div>
      <ul className="tc-bulk-list pg-list">
        {rows.map((row) => {
          const checked = on.has(row.key)
          const to = targetOf(row)
          const changed = to.tag !== row.project.tag
          const open = menu === row.key
          return (
            <li key={row.key} className={checked ? '' : 'is-off'}>
              <input type="checkbox" checked={checked} aria-label={`把「${row.task.title}」归进「${to.tag}」`} onChange={() => toggle(row.key)} />
              <span className="pg-list__t" title={row.task.title}>
                <b>{row.task.title || '(无标题)'}</b>
                {row.n > 1 && <span className="pg-list__n">×{row.n}</span>}
                <em className="tc-bulk-why">{changed ? `助理猜的是「${row.project.tag}」,改成了这个` : row.guess.why}</em>
              </span>
              <span className="pg-list__to">
                <button
                  type="button"
                  className="pg-to"
                  aria-expanded={open}
                  // 内容只有项目名(药丸),动作「换一个项目」只在 title 里 —— 读屏只念得出一个名字,
                  // 不知道按下去做什么。可见的项目名放在最前(WCAG 2.5.3:名字里要含看得见的字,语音控制靠它点)。
                  aria-label={`${to.tag},换一个项目`}
                  title="猜得不对?点这儿换一个项目"
                  onClick={() => setMenu(open ? null : row.key)}
                >
                  <ProjectPill project={to} />
                  <span className="pg-to__caret" aria-hidden="true">▾</span>
                </button>
                {row.guess.maybe && !changed && <span className="pg-maybe">可能</span>}
              </span>
              <button type="button" className="pg-no" title="不是这个项目(以后不再这么猜)" onClick={() => void reject(row)}>
                不是
              </button>
              {open && (
                <div className="pg-pick" role="group" aria-label={`「${row.task.title}」归进哪个项目`}>
                  {projects.map((p) => (
                    <button
                      key={p.tag}
                      type="button"
                      className={`pg-pick__o${p.tag === to.tag ? ' is-on' : ''}`}
                      aria-pressed={p.tag === to.tag}
                      onClick={() => pick(row, p.tag)}
                    >
                      <ProjectPill project={p} />
                    </button>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      <div className="tc-pop-tip">
        「可能」那几条助理没把握,默认没勾 —— 看一眼对的再勾上;猜错了点项目换一个。同名会议归上之后,以后同名的自动跟着归。
      </div>
      <div className="tc-pop-acts">
        <button type="button" className="tc-btn is-primary" disabled={busy || live.length === 0} onClick={() => void accept()}>
          {busy ? '在归…' : live.length === rows.length ? `全部归上 · ${rows.length} 条` : `归上勾着的 ${live.length} 条`}
        </button>
        <button type="button" className="tc-btn" onClick={onClose}>
          先不
        </button>
      </div>
    </AnchoredPopover>
  )
}

// ── 详情「项目」那一行的尾巴 ─────────────────────────────────────────────────

export function ProjectGuessHint({ task, projects }: { task: OrgTask; projects: readonly TaskProject[] }): React.JSX.Element | null {
  const guesses = useProjectGuesses()
  const [busy, setBusy] = useState(false)
  const row = guessRows([task], guesses, projects)[0]
  if (!row) return null
  const go = async (accept: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    const before = accept ? (await window.api.tasks.list()).tasks : []
    const r = await decide([{ taskId: task.id, accept }])
    if (accept && r?.applied) pushTaskUndo(`把「${task.title}」归进「${row.project.tag}」`, await undoAccept(new Set([row.key]), before))
    setBusy(false)
  }
  return (
    <div className="pg-hint" title={row.guess.why}>
      <span className="pg-hint__t">
        助理猜{row.guess.maybe ? '可能是' : '是'}
        <ProjectPill project={row.project} />
        <span className="pg-hint__why">{row.guess.why}</span>
      </span>
      <button type="button" className="tc-btn" disabled={busy} onClick={() => void go(true)}>
        是
      </button>
      <button type="button" className="pg-no" disabled={busy} onClick={() => void go(false)}>
        不是
      </button>
    </div>
  )
}
