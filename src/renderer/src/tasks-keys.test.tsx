// @vitest-environment jsdom
//
// **待办面板的键:排期看板走卡、⌃/ 撤改动、org-agenda 单键、时间栏走段**(2026-12-25)。
//
// 搜索框 / Esc 分级 / 清单上那批老键在 tasks-search.test.tsx,这儿不重复。脚手架同那一份:
// 真渲染整块 TasksPane,事件从真实的 DOM 节点上派发 —— 这些键的毛病都出在「按下去落到哪儿」。
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ReconcileSlot } from '../../shared/activity'
import type { ClockEntry, OrgTask, TasksSnapshot, TaskWorkflow } from '../../shared/tasks'

// 2026-01-15 是周四,钉在中午(只钉 Date,理由见 tasks-search.test.tsx)。
vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 0, 15, 12, 0, 0))
afterAll(() => {
  vi.useRealTimers()
})

const tasksApi: Record<string, ReturnType<typeof vi.fn>> = {}
;(window as unknown as { api: unknown }).api = { platform: 'darwin', tasks: tasksApi }
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const TasksPane = (await import('./tasks')).default
const { clearMessage, currentMessage } = await import('./echo')
const { liveKeymap } = await import('./use-keymap')
const { startLayerReporting } = await import('./layer-report')
const { runContextCommand } = await import('./context-commands')

const WF: TaskWorkflow = { active: ['TODO'], done: ['DONE', 'CANCELLED'] }
/** 本周 `d` 号的 `h` 点。 */
const at = (d: number, h: number): string => new Date(2026, 0, d, h, 0, 0).toISOString()
const task = (id: string, over: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title: `事 ${id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(10, 9),
  source: { kind: 'manual' },
  ...over
})

let host: HTMLDivElement
let root: Root
let snap: TasksSnapshot

type Props = Partial<React.ComponentProps<typeof TasksPane>>
const render = (over: Props = {}): void => {
  act(() => root.render(<TasksPane active snapshot={snap} running={null} {...over} />))
}
const mount = (tasks: OrgTask[], over: Props = {}): void => {
  snap = { version: 2, tasks, clocks: [], workflow: WF }
  render(over)
}
/**
 * 会真改数据的那种挂法:`tasksApi` 按主进程的口径写(null = 抹掉),写完推一份新快照进来重画。
 * 没有它的话「改了日期那一行挪走之后光标在哪」这种事根本测不出来。
 */
const live = (tasks: OrgTask[], over: Props = {}): void => {
  let props = over
  const push = (next: OrgTask[]): void => {
    snap = { ...snap, tasks: next }
    render(props)
  }
  const patch = (id: string, p: Record<string, unknown>): OrgTask | null => {
    const t = snap.tasks.find((x) => x.id === id)
    if (!t) return null
    const next = Object.fromEntries(
      Object.entries({ ...t, ...p }).filter(([, v]) => v !== null && v !== undefined)
    ) as unknown as OrgTask
    push(snap.tasks.map((x) => (x === t ? next : x)))
    return next
  }
  tasksApi.list = vi.fn(async () => snap)
  tasksApi.update = vi.fn(async (id: string, p: Record<string, unknown>) => patch(id, p))
  tasksApi.updateMany = vi.fn(async (ps: { id: string; patch: Record<string, unknown> }[]) => {
    const undo = ps.map((x) => ({
      id: x.id,
      patch: Object.fromEntries(Object.keys(x.patch).map((k) => [k, (get(x.id) as unknown as Record<string, unknown>)[k] ?? null]))
    }))
    return { tasks: ps.map((x) => patch(x.id, x.patch)), undo, refused: [] }
  })
  tasksApi.setState = vi.fn(async (id: string, state: string) => patch(id, { state, closedAt: null }))
  tasksApi.complete = vi.fn(async (id: string) => patch(id, { state: 'DONE', closedAt: at(15, 12) }))
  tasksApi.remove = vi.fn(async (id: string) => ({ ok: !!patch(id, { deletedAt: at(15, 12) }) }))
  tasksApi.restore = vi.fn(async (id: string) => patch(id, { deletedAt: null }))
  tasksApi.clockIn = vi.fn(async (id: string) => ({ id: 'c1', taskId: id, start: at(15, 12), end: null }))
  tasksApi.clockOut = vi.fn(async (id: string) => {
    props = { ...props, running: null }
    render(props)
    return { id: 'c1', taskId: id, start: at(15, 11), end: at(15, 12) }
  })
  mount(tasks, over)
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await act(async () => {})
}
/** 时间栏背后那份采样。不装的话 `window.api.activity` 就没有,时间栏是空壳。 */
const fakeActivity = (slots: ReconcileSlot[] = []): Record<string, ReturnType<typeof vi.fn>> => {
  const activity = {
    timeline: vi.fn(async (day: string) => ({ day, runs: [], totals: {}, pending: { segments: 0, minutes: 0 }, slots })),
    reconcile: vi.fn(async (day: string) => ({ day, segments: [] })),
    apply: vi.fn(async () => ({ applied: 1, failed: [] })),
    pending: vi.fn(async () => []),
    onPendingChanged: vi.fn(() => () => {}),
    undo: vi.fn(async () => ({ ok: true, failed: [] }))
  }
  Object.assign(window.api, { activity })
  return activity
}
const get = (id: string): OrgTask => snap.tasks.find((t) => t.id === id)!
const clicked = async (el: Element | null | undefined): Promise<void> => {
  act(() => (el as HTMLElement).click())
  await flush()
}
/** 在焦点所在处按一记。返回有没有被接住。 */
const press = (key: string, mods: KeyboardEventInit = {}): boolean => {
  let taken = false
  act(() => {
    const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key === '/' ? 'Slash' : key === ':' ? 'Semicolon' : key
    const ev = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods })
    document.activeElement!.dispatchEvent(ev)
    taken = ev.defaultPrevented
  })
  return taken
}
/** Esc 走统一取消链(cancel-stack 挂在 window 的捕获阶段)。 */
const esc = (): void => {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
}
/** 光标停在哪张卡 / 哪一行上。 */
const cur = (): string | undefined => (document.activeElement as HTMLElement | null)?.dataset.tid
const focusCard = (id: string): void => act(() => host.querySelector<HTMLElement>(`[data-tid="${id}"]`)!.focus())

beforeEach(() => {
  localStorage.clear()
  for (const k of Object.keys(tasksApi)) delete tasksApi[k]
  delete (window.api as unknown as Record<string, unknown>).activity
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('排期看板 —— 键盘走卡片', () => {
  // 待排两张、周一一张、今天(周四)两张、周五一张。
  const BOARD = [
    task('pool1', { priority: 'A' }),
    task('pool2'),
    task('mon', { scheduled: at(12, 10), pinned: true }),
    task('thu1', { scheduled: at(15, 14), pinned: true }),
    task('thu2', { scheduled: at(15, 16), pinned: true }),
    task('fri', { scheduled: at(16, 10), pinned: true })
  ]
  beforeEach(() => localStorage.setItem('selena.tasks.mode', 'board'))

  it('★ n / p 在同一列上下,到底接下一列、到顶接上一列', () => {
    mount(BOARD)
    focusCard('pool1')
    const seen = [cur()]
    for (let i = 0; i < 6; i++) {
      press('n')
      seen.push(cur())
    }
    expect(seen).toEqual(['pool1', 'pool2', 'mon', 'thu1', 'thu2', 'fri', 'fri'])
    press('p')
    press('p')
    press('p')
    expect(cur()).toBe('mon')
  })

  it('↓ ↑ 和 ⌃N ⌃P 走的是同一条路(到列底一样接下一列)', () => {
    mount(BOARD)
    focusCard('pool2')
    press('ArrowDown')
    expect(cur()).toBe('mon')
    press('n', { ctrlKey: true })
    expect(cur()).toBe('thu1')
    press('ArrowUp')
    expect(cur()).toBe('mon')
    press('p', { ctrlKey: true })
    expect(cur()).toBe('pool2')
  })

  it('g / G 到第一张 / 最后一张,→ ← 和 ⌃F ⌃B 换列', () => {
    mount(BOARD)
    focusCard('thu2')
    press('g')
    expect(cur()).toBe('pool1')
    press('G')
    expect(cur()).toBe('fri')
    press('ArrowLeft')
    expect(cur()).toBe('thu1')
    press('b', { ctrlKey: true })
    expect(cur()).toBe('mon')
    press('f', { ctrlKey: true })
    expect(cur()).toBe('thu1')
  })

  it('跨天那件事的续段不算一站,停在续段上按 n 走到它后面那张', () => {
    mount([...BOARD, task('span', { scheduled: at(15, 9), spanDays: 2, pinned: true })])
    const cont = host.querySelector<HTMLElement>('.tp-card.is-cont')!
    expect(cont, '周五该有一段续段').toBeTruthy()
    focusCard('thu2')
    press('n')
    expect(cur()).toBe('fri')
    act(() => cont.focus())
    press('n')
    expect(cur()).toBe('fri')
    act(() => cont.focus())
    press('p')
    expect(cur()).toBe('thu2')
  })

  it('打开看板,光标在今天那列第一张', () => {
    mount(BOARD)
    expect(cur()).toBe('thu1')
  })

  it('⌥M a j:翻到别的周了也回到今天那列第一张', () => {
    mount(BOARD, { jump: 0 })
    press('f') // 下一周
    render({ jump: 0 })
    expect(host.querySelector('[data-tid="thu1"]')).toBeNull()
    render({ jump: 1 })
    expect(cur()).toBe('thu1')
  })

  it('今天那列是空的:落在今天往后第一张', () => {
    mount(BOARD.filter((t) => !t.id.startsWith('thu')))
    expect(cur()).toBe('fri')
  })

  it('⌃V 是看板自己的翻屏:到了这一列的底就说一句,不报「这块面板不能用键盘翻屏」', () => {
    mount(BOARD)
    focusCard('thu1')
    expect(press('v', { ctrlKey: true })).toBe(true)
    expect(cur()).toBe('thu2')
    press('v', { ctrlKey: true })
    expect(cur()).toBe('thu2')
    expect(currentMessage()).toContain('底')
  })
})

const undoKey = { ctrlKey: true }
const shift = { shiftKey: true }

describe('⌃S 进搜索框,同 /', () => {
  it('清单上 ⌃S:光标进搜标题的框,旧词全选中;组字中的那一记不抢', () => {
    mount([task('a', { scheduled: at(15, 10) })])
    expect(press('s', { ctrlKey: true, isComposing: true })).toBe(false)
    expect(press('s', { ctrlKey: true })).toBe(true)
    const q = document.activeElement as HTMLInputElement
    expect(q.tagName).toBe('INPUT')
    expect(q.closest('.tasks-view, .tv-head, .tv')).toBeTruthy()
    // 已经在框里打字了:这一记归框自己。
    expect(press('n')).toBe(false)
  })

  it('从 M-x 选「找」也是进这个框', async () => {
    mount([task('a', { scheduled: at(15, 10) })])
    focusCard('a')
    await act(async () => runContextCommand('isearch-forward'))
    expect(document.activeElement?.tagName).toBe('INPUT')
  })

  it('看板上没有搜索框:说一句怎么找', () => {
    localStorage.setItem('selena.tasks.mode', 'board')
    mount([task('a')])
    press('s', { ctrlKey: true })
    expect(currentMessage()).toContain('看板上没有搜索框')
  })
})

describe('⌃/ 撤最近一次待办改动', () => {
  it('c 勾掉 → ⌃/ 撤回来,光标跟到那一条上', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    press('c')
    await flush()
    expect(get('a').state).toBe('DONE')
    expect(cur()).not.toBe('a')
    expect(press('/', undoKey)).toBe(true)
    await flush()
    expect(get('a').state).toBe('TODO')
    expect(currentMessage()).toBe('撤销了:把「事 a」标成完成')
    expect(cur()).toBe('a')
  })

  it('没得撤也说一句;面板收起再打开,之前的就不撤了', async () => {
    live([task('a', { scheduled: at(15, 10), priority: 'B' })])
    focusCard('a')
    press('/', undoKey)
    expect(currentMessage()).toBe('没有可以撤销的待办改动')
    expect(press('_', { ctrlKey: true, shiftKey: true, code: 'Minus' }), '⌃_ 是同一条').toBe(true)
    expect(press('z', { metaKey: true }), '⌘Z 也是').toBe(true)
    press('+')
    await flush()
    expect(get('a').priority).toBe('A')
    render({ active: false })
    render({ active: true })
    focusCard('a')
    press('/', undoKey)
    await flush()
    expect(get('a').priority).toBe('A')
    expect(currentMessage()).toBe('没有可以撤销的待办改动')
  })

  it('⇧D 删掉 → ⌃/ 从回收站恢复', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    press('D', shift)
    press('y')
    await flush()
    expect(get('a').deletedAt).toBeTruthy()
    press('/', undoKey)
    await flush()
    expect(get('a').deletedAt).toBeUndefined()
  })

  it('★ 从 M-x / ⌃X u / 宏里来的和按 ⌃/ 是同一条路:撤掉,光标照样跟过去', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    press('c')
    await flush()
    await act(async () => runContextCommand('undo'))
    await flush()
    expect(get('a').state).toBe('TODO')
    expect(cur()).toBe('a')
  })

  it('在搜索框里打字时 ⌃/ 不碰待办', async () => {
    live([task('a', { scheduled: at(15, 10), priority: 'B' })])
    focusCard('a')
    press('+')
    await flush()
    press('/')
    expect(document.activeElement?.tagName).toBe('INPUT')
    press('/', undoKey)
    await flush()
    expect(get('a').priority).toBe('A')
  })
})

describe('⇧← ⇧→ 把日期挪一天', () => {
  it('★ 连着按:那一条离开今天这一屏了,后几下仍然挪它;每一下都能一步步撤回来', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    press('ArrowRight', shift)
    await flush()
    press('ArrowRight', shift)
    await flush()
    expect(get('a').scheduled).toBe(at(17, 10))
    expect(get('b').scheduled).toBe(at(15, 11))
    expect(currentMessage()).toBe('「事 a」→ 1-17 周六')
    press('/', undoKey)
    await flush()
    expect(get('a').scheduled).toBe(at(16, 10))
    press('/', undoKey)
    await flush()
    expect(get('a').scheduled).toBe(at(15, 10))
    expect(cur()).toBe('a')
  })

  it('快照还没回来就按第二下:从刚写下去的那天接着算', () => {
    live([task('a', { scheduled: at(15, 10) })])
    tasksApi.update.mockImplementation(() => new Promise(() => {}))
    focusCard('a')
    press('ArrowLeft', shift)
    press('ArrowLeft', shift)
    expect(tasksApi.update).toHaveBeenLastCalledWith('a', { scheduled: at(13, 10) })
  })

  it('★ 挪完按别的键走开:再挪就是新停的那一条', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) }), task('c', { scheduled: at(15, 12) })])
    focusCard('a')
    press('ArrowRight', shift)
    await flush()
    press('n')
    const to = cur()!
    expect(['b', 'c']).toContain(to)
    press('ArrowRight', shift)
    await flush()
    expect(get(to).scheduled! > at(16, 0)).toBe(true)
    expect(get('a').scheduled).toBe(at(16, 10))
  })

  it('★ 没经过按键挪走的光标(字母跳转、点一下)也算走开', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) }), task('c', { scheduled: at(15, 12) })])
    focusCard('a')
    press('ArrowRight', shift)
    await flush()
    const to = cur() === 'b' ? 'c' : 'b'
    focusCard(to)
    press('ArrowRight', shift)
    await flush()
    expect(get(to).scheduled! > at(16, 0)).toBe(true)
    expect(get('a').scheduled).toBe(at(16, 10))
  })

  it('★ 隔了一会儿再按:挪的是光标眼下停着的那一条,不是已经离开这一屏的那条', async () => {
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    press('ArrowRight', shift)
    await flush()
    expect(cur()).toBe('b')
    vi.setSystemTime(Date.now() + 5000)
    press('ArrowRight', shift)
    await flush()
    vi.setSystemTime(new Date(2026, 0, 15, 12, 0, 0))
    expect(get('b').scheduled).toBe(at(16, 11))
    expect(get('a').scheduled).toBe(at(16, 10))
  })

  it.each<[string, Partial<OrgTask>, string]>([
    ['日历同步来的', { source: { kind: 'feishu-calendar' }, mirror: { event: true, noun: '会议', ownerName: '飞书' } } as Partial<OrgTask>, '归它的源头管'],
    ['重复的', { recurrence: { unit: 'day', every: 1 } as unknown as OrgTask['recurrence'] }, '是重复的'],
    ['做完了的', { state: 'DONE', closedAt: at(15, 11) }, '已经做完了']
  ])('%s不许挪,说为什么', (_n, over, why) => {
    live([task('a', { scheduled: at(15, 10), ...over })])
    // 做完的那条收在「已完成」里,默认折着 —— 先摊开才停得上去。
    if (over.closedAt) press('l')
    focusCard('a')
    expect(press('ArrowRight', shift)).toBe(true)
    expect(tasksApi.update).not.toHaveBeenCalled()
    expect(currentMessage()).toContain(why)
  })
})

describe('排期看板上改的,⌃/ 一样撤', () => {
  const COLS = [
    task('thu', { scheduled: at(15, 14), pinned: true }),
    task('thu2', { scheduled: at(15, 16), pinned: true }),
    task('fri', { scheduled: at(16, 10), pinned: true })
  ]
  beforeEach(() => localStorage.setItem('selena.tasks.mode', 'board'))

  it('⌥→ 换天(和拖过去是同一条路)→ ⌃/ 整批撤回来,光标跟回那张卡', async () => {
    live(COLS)
    focusCard('thu')
    press('ArrowRight', { altKey: true })
    await flush()
    expect(get('thu').scheduled! > at(16, 0)).toBe(true)
    focusCard('thu')
    press('/', undoKey)
    await flush()
    expect(snap.tasks.map((t) => t.scheduled)).toEqual(COLS.map((t) => t.scheduled))
    expect(currentMessage()).toContain('撤销了')
    expect(cur()).toBe('thu')
  })

  it('⇧→ 挪一天:光标跟着那张卡换列,→ ← 还是换列', async () => {
    live(COLS)
    focusCard('thu')
    press('ArrowRight', shift)
    await flush()
    expect(get('thu').scheduled).toBe(at(16, 14))
    expect(cur()).toBe('thu')
    press('ArrowLeft')
    expect(cur()).toBe('thu2')
  })
})

describe('I / O / X 计时', () => {
  const clock = (over: Partial<ClockEntry> = {}): ClockEntry => ({ id: 'c1', taskId: 'a', start: at(15, 11), end: null, ...over })
  const TWO = [task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })]

  it('I 开:已经在走的就说一句,不会关掉它;开别的一条说清停了哪条', async () => {
    live(TWO, { running: { task: TWO[0], entry: clock() } })
    focusCard('a')
    press('I', shift)
    expect(tasksApi.clockIn).not.toHaveBeenCalled()
    expect(currentMessage()).toBe('「事 a」已经在计时了')
    focusCard('b')
    press('I', shift)
    await flush()
    expect(tasksApi.clockIn).toHaveBeenCalledWith('b')
    expect(currentMessage()).toBe('停了「事 a」,开始给「事 b」计时')
  })

  it('O 停的是正在走的那只,光标在哪条上都一样;没在计时就说一句', async () => {
    live(TWO, { running: { task: TWO[0], entry: clock() } })
    focusCard('b')
    press('O', shift)
    await flush()
    expect(tasksApi.clockOut).toHaveBeenCalledWith('a')
    expect(currentMessage()).toBe('停了「事 a」的计时')
    press('O', shift)
    expect(tasksApi.clockOut).toHaveBeenCalledTimes(1)
    expect(currentMessage()).toBe('现在没有在计时')
  })

  it('★ X 先问一句:n 什么都不动;y 停钟并把那段记录删掉,光标回到原来那条', async () => {
    const { undo } = fakeActivity()
    live(TWO, { running: { task: TWO[0], entry: clock() } })
    focusCard('b')
    press('X', shift)
    expect(document.querySelector('.tv-danger')?.textContent).toContain('不要「事 a」这段计时了')
    press('n')
    await flush()
    expect(document.querySelector('.tv-danger')).toBeNull()
    expect(tasksApi.clockOut).not.toHaveBeenCalled()
    expect(cur()).toBe('b')
    press('X', shift)
    press('y')
    await flush()
    expect(tasksApi.clockOut).toHaveBeenCalledWith('a')
    expect(undo).toHaveBeenCalledWith({ removeClocks: ['c1'] })
    expect(cur()).toBe('b')
    // 计时的开始和结束不进撤销栈。
    press('/', undoKey)
    expect(currentMessage()).toBe('没有可以撤销的待办改动')
  })

  it('★ 问着的时候钟在别处停了:这一问作废,光标回到那一行;下次开始计时不会自己又冒出来', async () => {
    live(TWO, { running: { task: TWO[0], entry: clock() } })
    focusCard('b')
    press('X', shift)
    expect(document.querySelector('.tv-danger')).toBeTruthy()
    render({ running: null })
    await flush()
    expect(document.querySelector('.tv-danger')).toBeNull()
    expect(cur()).toBe('b')
    render({ running: { task: TWO[1], entry: clock({ taskId: 'b' }) } })
    await flush()
    expect(document.querySelector('.tv-danger')).toBeNull()
  })
})

describe('TAB / : / T', () => {
  const ROWS = [task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })]

  it('TAB 翻出详情,光标还在那一行;再按一次收起;⇧Tab 放行', async () => {
    live(ROWS)
    focusCard('a')
    expect(press('Tab', shift)).toBe(false)
    expect(press('Tab')).toBe(true)
    await flush()
    expect(host.querySelector('.tv-detail')).toBeTruthy()
    expect(cur()).toBe('a')
    press('n')
    expect(cur()).toBe('b')
    press('p')
    press('Tab')
    expect(host.querySelector('.tv-detail')).toBeNull()
    expect(cur()).toBe('a')
  })

  it(': 直接进「加标签」那个框,折着的那几行先摊开;在里头打字时单键让路', async () => {
    localStorage.setItem('selena.task-detail.fieldsOpen', '0')
    live(ROWS)
    focusCard('a')
    press(':', shift)
    await flush()
    expect(document.activeElement?.classList.contains('tv-tagin')).toBe(true)
    expect(press('n')).toBe(false)
    expect(press('T', shift)).toBe(false)
    expect(document.activeElement?.classList.contains('tv-tagin')).toBe(true)
    expect(localStorage.getItem('selena.task-detail.fieldsOpen'), '他折起来的偏好不改').toBe('0')
  })

  it('T 打开回收站:光标在第一条上,n / p 走,恢复掉一条接到下一条,再按 T 收起回到清单', async () => {
    live([...ROWS, task('x', { deletedAt: at(14, 9) }), task('y', { deletedAt: at(14, 8) }), task('z', { deletedAt: at(14, 7) })])
    focusCard('b')
    press('T', shift)
    await flush()
    const row = (): string | null | undefined => document.activeElement?.closest('.tv-trash__row, li')?.textContent
    expect(document.activeElement?.className).toBe('tv-trash__restore')
    const first = row()
    press('n')
    const second = row()
    expect(second).not.toBe(first)
    press('p')
    expect(row()).toBe(first)
    press('r')
    await flush()
    expect(snap.tasks.filter((t) => t.deletedAt)).toHaveLength(2)
    expect(row()).toBe(second)
    press('T', shift)
    await flush()
    expect(document.querySelector('.tv-pop--trash')).toBeNull()
    expect(cur()).toBe('b')
    // 恢复也是一步改动:撤 = 放回去。
    press('/', undoKey)
    await flush()
    expect(snap.tasks.filter((t) => t.deletedAt)).toHaveLength(3)
  })

  it('看板上也开得了回收站', async () => {
    localStorage.setItem('selena.tasks.mode', 'board')
    live([...ROWS, task('x', { deletedAt: at(14, 9) })])
    press('T', shift)
    await flush()
    expect(document.activeElement?.className).toBe('tv-trash__restore')
  })
})

describe('时间栏:o 换过去,n / p 走段,⏎ 开这一段', () => {
  const slot = (id: string, h: number): ReconcileSlot => ({
    id,
    start: at(15, h),
    end: new Date(2026, 0, 15, h, 40).toISOString(),
    minutes: 40,
    context: { kind: 'app', app: 'Xcode' },
    titles: []
  })
  const at_ = (): string | undefined => (document.activeElement as HTMLElement | null)?.dataset.slot
  const ROWS = [task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })]

  it('o 过去落在离现在最近的一段,n / p 按时间走,到头不绕;o 或 Esc 回到原来那一行', async () => {
    fakeActivity([slot('s8', 8), slot('s9', 9), slot('s10', 10)])
    live(ROWS)
    await flush()
    focusCard('b')
    press('o')
    await flush()
    expect(at_()).toBe('s10')
    press('n')
    expect(at_()).toBe('s10')
    press('p')
    press('ArrowUp')
    expect(at_()).toBe('s8')
    press('o')
    await flush()
    expect(cur()).toBe('b')
    press('o')
    await flush()
    expect(at_(), '再过去回到上次停的那一段').toBe('s8')
  })

  it('⏎(= 点它)打开这一段的浮层,光标在浮层里;浮层里按 n 不动清单', async () => {
    fakeActivity([slot('s8', 8), slot('s9', 9)])
    live(ROWS)
    await flush()
    focusCard('a')
    press('o')
    await flush()
    // jsdom 不把 ⏎ 翻成点击;它在浏览器里就是一次 detail = 0 的 click。
    const block = document.activeElement
    await clicked(block)
    expect(document.querySelector('.tc-pop')).toBeTruthy()
    expect(document.activeElement?.closest('.tc-pop')).toBeTruthy()
    press('n')
    expect(document.activeElement?.closest('.tc-pop')).toBeTruthy()
    // 浮层收起来:光标回到这一段上,不掉到清单里去。
    esc()
    await flush()
    expect(document.querySelector('.tc-pop')).toBeNull()
    expect(document.activeElement).toBe(block)
    // 再退一步才是回清单。
    esc()
    await flush()
    expect(cur()).toBe('a')
  })

  /** 往后每次读时间栏,给哪天的什么段由 `of` 定。 */
  const serve = (a: ReturnType<typeof fakeActivity>, of: (day: string) => ReconcileSlot[] | Promise<ReconcileSlot[]>): void =>
    void a.timeline.mockImplementation(async (day: string) => ({
      day,
      runs: [],
      totals: {},
      pending: { segments: 0, minutes: 0 },
      slots: await of(day)
    }))
  const onDay = (id: string, d: number): ReconcileSlot => ({ ...slot(id, 8), start: at(d, 8), end: new Date(2026, 0, d, 8, 40).toISOString() })
  const enter = async (): Promise<void> => {
    live(ROWS)
    await flush()
    focusCard('a')
    press('o')
    await flush()
  }

  it('★ 光标在时间栏里翻一天(b):新的一天读出来,光标落在它的段上', async () => {
    serve(fakeActivity(), (day) => (day.endsWith('14') ? [onDay('w8', 14)] : [slot('s10', 10), slot('s11', 11)]))
    await enter()
    expect(at_()).toBe('s11')
    press('b')
    await flush()
    expect(at_()).toBe('w8')
  })

  it('★ 连着按 b,头一天还没读完:人一直在时间栏里,读完落到第二天那一段', async () => {
    let done = (): void => {}
    const wait = new Promise<void>((r) => (done = r))
    serve(fakeActivity(), async (day) => {
      if (day.endsWith('15')) return [slot('s8', 8)]
      await wait
      return [onDay(`d${day.slice(-2)}`, Number(day.slice(-2)))]
    })
    await enter()
    press('b')
    await flush()
    expect(document.activeElement?.closest('.tc'), '还在读:停在这一列里').toBeTruthy()
    press('b')
    await flush()
    done()
    await flush()
    expect(at_()).toBe('d13')
  })

  it('★ 还没读完就按 Esc 回了清单:读完不再把光标拽回时间栏', async () => {
    let done = (): void => {}
    const wait = new Promise<void>((r) => (done = r))
    serve(fakeActivity(), async (day) => {
      if (!day.endsWith('15')) await wait
      return [onDay('any', Number(day.slice(-2)))]
    })
    await enter()
    press('b')
    await flush()
    esc()
    await flush()
    done()
    await flush()
    expect(host.querySelector('.tc-b.is-pend')).toBeTruthy()
    expect(document.activeElement?.closest('.tc')).toBeNull()
  })

  it('★ 翻到一段都没有的一天:说一句,人还在时间栏;翻回来又落回段上,Esc 回清单', async () => {
    serve(fakeActivity(), (day) => (day.endsWith('15') ? [slot('s8', 8)] : []))
    await enter()
    press('b')
    await flush()
    expect(currentMessage()).toContain('时间栏是空的')
    expect(document.activeElement?.closest('.tc')).toBeTruthy()
    press('f')
    await flush()
    expect(at_()).toBe('s8')
    press('b')
    await flush()
    esc()
    await flush()
    expect(document.activeElement?.closest('.tc')).toBeNull()
    expect(document.activeElement?.closest('.tv-body')).toBeTruthy()
  })

  // 上班点里的两段才各占一块(上班前的会并成一组)。
  const TWO_SLOTS = [slot('s10', 10), slot('s11', 11)]

  it('★ 在浮层里把这一段处理掉:光标接到剩下的段上', async () => {
    const act_ = fakeActivity(TWO_SLOTS)
    await enter()
    expect(at_()).toBe('s11')
    await clicked(document.activeElement)
    serve(act_, () => TWO_SLOTS.slice(0, 1))
    await clicked([...document.querySelectorAll('.tc-pop button')].find((b) => /丢/.test(b.textContent ?? '')))
    expect(act_.apply).toHaveBeenCalled()
    expect(document.querySelector('.tc-pop')).toBeNull()
    expect(at_()).toBe('s10')
  })

  it('人已经去了别的面板:时间栏自己重画,不把光标拽回来', async () => {
    const act_ = fakeActivity(TWO_SLOTS)
    await enter()
    const other = document.createElement('input')
    document.body.appendChild(other)
    act(() => other.focus())
    // 那块面板随后收了,焦点落在 body 上 —— 这时候主进程说「有变化」,时间栏重读一遍。
    act(() => other.remove())
    serve(act_, () => TWO_SLOTS.slice(0, 1))
    act(() => (act_.onPendingChanged.mock.calls as unknown as [() => void][]).forEach(([again]) => again()))
    await flush()
    expect(host.querySelectorAll('.tc-b.is-pend')).toHaveLength(1)
    expect(document.activeElement).toBe(document.body)
  })

  it('时间栏是空的:说一句,光标留在清单', async () => {
    fakeActivity([])
    live(ROWS)
    await flush()
    focusCard('b')
    press('o')
    await flush()
    expect(currentMessage()).toContain('时间栏')
    expect(cur()).toBe('b')
  })

  it('详情正开着:o 先把右边翻回时间栏再过去', async () => {
    fakeActivity([slot('s8', 8)])
    live(ROWS)
    await flush()
    focusCard('a')
    press('Tab')
    await flush()
    expect(host.querySelector('.tc')).toBeNull()
    press('o')
    await flush()
    expect(at_()).toBe('s8')
  })
})

/** 日历同步来的一场会。 */
const MEETING = { source: { kind: 'feishu-calendar' }, mirror: { event: true, noun: '会议', ownerName: '飞书' } } as Partial<OrgTask>
const body = (): HTMLElement => host.querySelector<HTMLElement>('.tv-body')!
/** 每按一记之前把底栏擦掉,免得上一句还挂着就算过了。 */
const said = (key: string, mods?: KeyboardEventInit): string => {
  act(() => clearMessage())
  press(key, mods)
  return currentMessage()
}

describe('s 改期:归源头管的不弹选择器', () => {
  it('★ 停在会议上按 s:当场说,和 ⇧→ 是同一句,选择器不出来', () => {
    live([task('m', { scheduled: at(15, 10), ...MEETING })])
    focusCard('m')
    const no = said('s')
    expect(no).toBe('「事 m」是同步来的,日期归它的源头管')
    expect(document.querySelector('.wp-pop')).toBeNull()
    expect(said('ArrowRight', { shiftKey: true })).toBe(no)
  })

  it('重复的照旧弹(⇧→ 就是叫人按 s 的)', () => {
    live([task('r', { scheduled: at(15, 10), recurrence: { unit: 'day', every: 1 } as unknown as OrgTask['recurrence'] })])
    focusCard('r')
    expect(press('s')).toBe(true)
    expect(document.querySelector('.wp-pop')).toBeTruthy()
  })
})

describe('做不了就说一句,键照样放行', () => {
  const ROWS = [task('a', { scheduled: at(15, 10) }), task('m', { scheduled: at(15, 11), ...MEETING })]
  const NO_ROW = '先把光标停到一条待办上(预告的那几行不算)'
  const NOT_HERE = '看板上没有这个,按 V 切到清单'

  it.each(['c', ' ', 't', 's', 'e', 'z', ',', '+', '-', 'D', 'I', ':'])('光标没停在哪一条上,按「%s」说先停上去', (key) => {
    live(ROWS)
    act(() => body().focus())
    expect(said(key)).toBe(NO_ROW)
    expect(press(key), '这一记不吞').toBe(false)
  })

  it('★ 空格和 ⏎ 停在按钮上是按那颗按钮:不拦、也不说', () => {
    live(ROWS)
    act(() => host.querySelector<HTMLElement>('.tv-stream .tv-card button')!.focus())
    for (const key of [' ', 'Enter']) {
      expect(said(key), `「${key}」归按钮,说「没做」就是假话`).toBe('')
      expect(press(key)).toBe(false)
    }
    expect(said('c'), '别的键照样说').toBe(NO_ROW)
  })

  it('★ 搜标题的框里打字:一句都不说,字也不拦', () => {
    live(ROWS)
    act(() => host.querySelector<HTMLElement>('[data-find-input]')!.focus())
    for (const key of ['c', ' ', 's', 'z', '.']) {
      expect(said(key)).toBe('')
      expect(press(key)).toBe(false)
    }
  })

  it('带 ⌘ / ⌃ 的一句都不说', () => {
    live(ROWS)
    act(() => body().focus())
    expect(said('c', { metaKey: true })).toBe('')
    expect(said('s', { ctrlKey: true, metaKey: true })).toBe('')
  })

  it('会议不给估时;没有在计时 J 说一句;已经在今天按 . 说一句', () => {
    live(ROWS)
    focusCard('m')
    expect(said('e')).toBe('会议本身就是时长,不用估')
    expect(said('J')).toBe('现在没有在计时')
    expect(said('.')).toBe('已经是今天了')
    focusCard('a')
    press('e')
    expect(document.querySelector('.tv-pop--eff')).toBeTruthy()
  })

  it('清单上看「全部」:往前往后翻、跳到某天都说为什么不行', () => {
    live(ROWS)
    focusCard('a')
    press('v')
    press('v')
    for (const key of ['f', 'b', 'j']) expect(said(key)).toContain('看的是全部')
  })

  it('★ 看板上没有的那几样:说去哪边按', () => {
    localStorage.setItem('selena.tasks.mode', 'board')
    live(ROWS)
    focusCard('a')
    for (const key of ['j', 'v', 'F', '|', 'l']) expect([key, said(key)]).toEqual([key, NOT_HERE])
    for (const key of ['R', 'o']) expect([key, said(key)]).toEqual([key, '看板上没有时间栏 —— 按 V 切到清单'])
  })
})

describe('看板上挪卡,挪不动就说为什么', () => {
  const alt = { altKey: true }
  beforeEach(() => localStorage.setItem('selena.tasks.mode', 'board'))

  it('★ 同步来的、重复的:说的和悬停在图钉上看到的是同一句,一条都不改', () => {
    live([
      task('m', { scheduled: at(15, 10), scheduledEnd: at(15, 11), ...MEETING }),
      task('f', { scheduled: at(15, 14), source: { kind: 'feishu-project' }, mirror: { noun: '工作项', ownerName: '飞书项目' } } as Partial<OrgTask>),
      task('r', { scheduled: at(16, 10), recurrence: { unit: 'day', every: 1 } as unknown as OrgTask['recurrence'] })
    ])
    focusCard('f')
    expect(said('ArrowRight', alt)).toBe('飞书项目同步来的,时间以源头为准。')
    expect(said('ArrowDown', alt)).toBe('飞书项目同步来的,时间以源头为准。')
    focusCard('r')
    expect(said('ArrowRight', alt)).toBe('重复的待办,挪它会改整个序列 —— 去详情里改。')
    expect(tasksApi.updateMany).not.toHaveBeenCalled()
  })

  it('★ 到头了:列里第一张往上、最后一张往下,待排那栏往左', () => {
    live([
      task('pool'),
      task('thu1', { scheduled: at(15, 14), pinned: true }),
      task('thu2', { scheduled: at(15, 16), pinned: true })
    ])
    focusCard('thu1')
    expect(said('ArrowUp', alt)).toBe('到头了')
    focusCard('thu2')
    expect(said('ArrowDown', alt)).toBe('到头了')
    focusCard('pool')
    expect(said('ArrowLeft', alt)).toBe('到头了')
    expect(said('ArrowUp', alt)).toContain('待排里不分先后')
    expect(said('0', { ...alt, code: 'Digit0' })).toBe('已经在待排里了')
    expect(said('ArrowLeft'), '← 换列也一样').toBe('到头了')
    expect(tasksApi.updateMany).not.toHaveBeenCalled()
  })

  it('光标没停在卡上:说先停上去,光标不跟着动;⌥ 加字母不归这儿', () => {
    live([task('pool')])
    act(() => body().focus())
    for (const key of ['ArrowRight', 'ArrowDown']) expect(said(key, alt)).toBe('先把光标停到一条待办上(预告的那几行不算)')
    expect(document.activeElement).toBe(body())
    expect(said('n', alt)).toBe('')
  })

  it('清单里没有挪卡这回事:⌥ 方向键一条都不改,也不说', () => {
    localStorage.setItem('selena.tasks.mode', 'list')
    live([task('a', { scheduled: at(15, 10) }), task('b', { scheduled: at(15, 11) })])
    focusCard('a')
    for (const key of ['ArrowDown', 'ArrowRight']) expect(said(key, alt)).toBe('')
    expect(tasksApi.updateMany).not.toHaveBeenCalled()
  })
})

describe('「?」此刻能按什么', () => {
  const live_ = (): string[] => liveKeymap()!.rows.map((r) => r.action)

  it('★ 清单和看板各列各的,切过去就换', () => {
    const stop = startLayerReporting(vi.fn())
    live([task('a', { scheduled: at(15, 10) })])
    focusCard('a')
    expect(live_()).toEqual(expect.arrayContaining(['scope-jump', 'scope-gran', 'open-filter', 'find-in-panel', 'change-state']))
    expect(live_().filter((a) => a.startsWith('card-') || a === 'switch-column')).toEqual([])
    press('V', { shiftKey: true })
    expect(live_()).toEqual(expect.arrayContaining(['card-order', 'card-day', 'card-span', 'card-unschedule', 'switch-column', 'change-state']))
    for (const a of ['scope-jump', 'scope-gran', 'open-filter', 'clear-filter', 'toggle-timecol', 'find-in-panel']) {
      expect(live_(), `看板上按了没用的 ${a} 还列着`).not.toContain(a)
    }
    stop()
  })
})
