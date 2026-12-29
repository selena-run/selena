// @vitest-environment jsdom
//
// 秘书猜的项目 —— 渲染层(task-project-guess-ui.tsx)。钉两件事:
//  1. 哪些行该列(挂上项目的、删掉的、标签已不在的不列;同名会议合一行);
//  2. 「可能」档默认不勾,「归上」只送勾着的、每组只送一个 id;「不是」单独送 accept:false。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { OrgTask } from '../../shared/tasks'
import type { TaskProject } from '../../shared/task-sched'
import type { ProjectGuess } from '../../shared/task-project-guess'
import type { UndoRun } from './task-undo'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const decide = vi.fn(async (items: { taskId: string; accept: boolean }[]) => ({ applied: items.length, failed: [] }))
/** 主进程那边此刻的样子(撤销前会去读一次)。 */
let stored: OrgTask[] = []
const update = vi.fn(async (id: string, _patch: Partial<OrgTask>) => stored.find((t) => t.id === id) ?? null)
const list = vi.fn(async () => ({ tasks: stored }))
;(window as unknown as { api: unknown }).api = { platform: 'darwin', tasks: { decideProjectGuesses: decide, update, list } }

const { ProjectGuessStrip, guessRows } = await import('./task-project-guess-ui')

const PROJECTS: TaskProject[] = [
  { tag: '多云', color: '#3a7' },
  { tag: '故障定位', color: '#a73' }
]
const task = (id: string, title: string, over: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const meet = (id: string, title: string): OrgTask => task(id, title, { source: { kind: 'feishu-calendar' } } as Partial<OrgTask>)
const sure = (tag: string, why = '具体'): ProjectGuess => ({ tag, by: 'model', why })
const maybe = (tag: string, why = '像'): ProjectGuess => ({ tag, by: 'model', why, maybe: true })

describe('guessRows', () => {
  it('同名会议合一行(×N);挂了项目 / 删了 / 标签不在了的不列;有把握的排前', () => {
    const tasks = [
      meet('a', 'Q4 攻坚'),
      meet('b', 'Q4 攻坚'),
      task('c', '已经手选了', { userTags: ['多云'] }),
      task('d', '删了', { deletedAt: '2026-11-02T00:00:00.000Z' }),
      task('e', '标签没了'),
      task('f', '多活评审')
    ]
    const rows = guessRows(tasks, { a: maybe('多云'), b: maybe('多云'), c: sure('故障定位'), d: sure('多云'), e: sure('已删'), f: sure('多云') }, PROJECTS)
    expect(rows.map((r) => [r.task.id, r.n, !!r.guess.maybe])).toEqual([
      ['f', 1, false],
      ['a', 2, true]
    ])
  })
})

let host: HTMLDivElement
let root: Root
const toasts: { text: string; undo?: UndoRun }[] = []
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
  })
}
const btn = (label: RegExp): HTMLButtonElement => {
  const b = [...document.querySelectorAll('button')].find((x) => label.test(x.textContent ?? ''))
  if (!b) throw new Error(`找不到按钮 ${label}`)
  return b
}
const click = async (el: HTMLElement): Promise<void> => {
  act(() => el.click())
  await flush()
  await flush()
}
const render = (tasks: OrgTask[], guesses: Record<string, ProjectGuess>): void => {
  stored = tasks
  act(() => root.render(<ProjectGuessStrip tasks={tasks} guesses={guesses} projects={PROJECTS} onToast={(t) => toasts.push(t)} />))
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  decide.mockClear()
  update.mockClear()
  toasts.length = 0
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

describe('ProjectGuessStrip', () => {
  it('没有猜测 ⇒ 整条不在', () => {
    render([task('f', '多活评审')], {})
    expect(host.textContent).toBe('')
  })

  it('「可能」默认不勾;「归上」只送勾着的,同名会议只送一个 id', async () => {
    const tasks = [task('f', '多活评审'), meet('a', 'Q4 攻坚'), meet('b', 'Q4 攻坚')]
    render(tasks, { f: sure('多云'), a: maybe('故障定位'), b: maybe('故障定位') })
    expect(host.textContent).toContain('助理猜了 2 条待办的项目归属')
    expect(host.textContent).toContain('1 条只是可能')
    await click(btn(/^核对$/))
    const boxes = [...document.querySelectorAll<HTMLInputElement>('.pg-list input[type=checkbox]')]
    expect(boxes.map((b) => b.checked)).toEqual([true, false])
    expect(document.querySelector('.pg-list')!.textContent).toContain('×2')
    stored = tasks.map((t) => (t.id === 'f' ? { ...t, userTags: ['多云'] } : t))
    await click(btn(/^归上勾着的 1 条$/))
    expect(decide).toHaveBeenCalledWith([{ taskId: 'f', accept: true }])
    expect(toasts.at(-1)?.text).toBe('1 条归了项目')
    // 撤销 = 把 userTags 写回归之前的样子(原来没有就抹掉)
    expect(await toasts.at(-1)!.undo!()).toBeUndefined()
    expect(update).toHaveBeenCalledWith('f', { userTags: null })
  })

  it('归完之后那条的标签又被改过 ⇒ 撤销不硬盖,说一句', async () => {
    const tasks = [task('f', '多活评审')]
    render(tasks, { f: sure('多云') })
    await click(btn(/^核对$/))
    stored = [{ ...tasks[0]!, userTags: ['多云'] }]
    await click(btn(/^全部归上 · 1 条$/))
    stored = [{ ...tasks[0]!, userTags: ['多云', '我自己加的'] }]
    expect(await toasts.at(-1)!.undo!()).toBe('没撤:「多活评审」的标签后来又改过,没动')
    expect(update).not.toHaveBeenCalled()
  })

  it('把「可能」那条勾上 ⇒ 全部归上;同名会议按 2 条报', async () => {
    const tasks = [task('f', '多活评审'), meet('a', 'Q4 攻坚'), meet('b', 'Q4 攻坚')]
    render(tasks, { f: sure('多云'), a: maybe('故障定位'), b: maybe('故障定位') })
    await click(btn(/^核对$/))
    const boxes = [...document.querySelectorAll<HTMLInputElement>('.pg-list input[type=checkbox]')]
    await click(boxes[1]!)
    await click(btn(/^全部归上 · 2 条$/))
    expect(decide).toHaveBeenCalledWith([
      { taskId: 'f', accept: true },
      { taskId: 'a', accept: true }
    ])
    expect(toasts.at(-1)?.text).toBe('3 条归了项目')
  })

  it('点项目换一个 ⇒ 就地列出全部项目;选了自动勾上,「归上」带上他选的 tag;外层浮层不收', async () => {
    const tasks = [task('f', '多活评审'), task('g', '组件元数据脏数据')]
    render(tasks, { f: sure('多云'), g: maybe('故障定位') })
    await click(btn(/^核对$/))
    const rowG = [...document.querySelectorAll('.pg-list > li')].find((li) => li.textContent?.includes('组件元数据'))!
    expect(rowG.textContent).toContain('可能')
    await click(rowG.querySelector<HTMLButtonElement>('.pg-to')!)
    const opts = [...rowG.querySelectorAll<HTMLButtonElement>('.pg-pick__o')]
    expect(opts.map((o) => [o.textContent, o.getAttribute('aria-pressed')])).toEqual([
      ['多云', 'false'],
      ['故障定位', 'true']
    ])
    // AnchoredPopover 听的是 mousedown 捕获,el.click() 不派发它 —— 补一下,才真验到「点选项不算点在外面」
    act(() => {
      opts[0]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await click(opts[0]!)
    // 选完收起、行还在(浮层没被当成「点在外面」关掉),显示改后的项目,「可能」不再挂着
    expect(document.querySelector('.pg-list')).not.toBeNull()
    expect(rowG.querySelector('.pg-pick')).toBeNull()
    expect(rowG.querySelector('.pg-to')!.textContent).toContain('多云')
    expect(rowG.textContent).not.toContain('可能')
    expect(rowG.textContent).toContain('助理猜的是「故障定位」')
    await click(btn(/^全部归上 · 2 条$/))
    expect(decide).toHaveBeenCalledWith([
      { taskId: 'f', accept: true },
      { taskId: 'g', accept: true, tag: '多云' }
    ])
  })

  it('换回猜的那个 ⇒ 不带 tag', async () => {
    render([task('f', '多活评审')], { f: sure('多云') })
    await click(btn(/^核对$/))
    await click(document.querySelector<HTMLButtonElement>('.pg-to')!)
    await click(document.querySelectorAll<HTMLButtonElement>('.pg-pick__o')[1]!)
    await click(document.querySelector<HTMLButtonElement>('.pg-to')!)
    await click(document.querySelectorAll<HTMLButtonElement>('.pg-pick__o')[0]!)
    await click(btn(/^全部归上 · 1 条$/))
    expect(decide).toHaveBeenCalledWith([{ taskId: 'f', accept: true }])
  })

  it('「不是」单独送 accept:false', async () => {
    render([task('f', '多活评审')], { f: maybe('多云') })
    await click(btn(/^核对$/))
    await click(btn(/^不是$/))
    expect(decide).toHaveBeenCalledWith([{ taskId: 'f', accept: false }])
    expect(toasts.at(-1)?.text).toContain('以后不再这么猜')
  })
})
