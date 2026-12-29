// @vitest-environment jsdom
//
// 待办的 ⌃C ⌃O(打开这条的链接)、⌃C ⌃Z 与 `z`(写备注)、⌃C ⌃D(改截止)、录入框里的 ⌃C ⌃K(放弃),
// 还有加标签框的 ⏎。
//
// 真渲染整块 TasksPane,命令从 runContextCommand 进来 —— 和按 ⌃C 前缀、从 M-x 选同一个入口。
// 焦点落在哪一条上、备注编辑器接没接住光标,都要真的挂出来才看得见。脚手架同 tasks-keys.test.tsx。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'

vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date(2026, 0, 15, 12, 0, 0))
afterAll(() => void vi.useRealTimers())

const openExternal = vi.fn()
const runCommand = vi.fn()
const tasksApi: Record<string, ReturnType<typeof vi.fn>> = {}
;(window as unknown as { api: unknown }).api = { platform: 'darwin', tasks: tasksApi, browser: { openExternal }, shortcuts: { runCommand } }
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
// jsdom 不排版,Lexical 滚光标进眼里时要量它。
Range.prototype.getBoundingClientRect = () => new DOMRect()
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {}
})) as unknown as typeof window.matchMedia
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const TasksPane = (await import('./tasks')).default
const { clearMessage, currentMessage, onMessage } = await import('./echo')
const { runContextCommand } = await import('./context-commands')
const { layersForElement } = await import('./layer-report')
const { taskAtHand } = await import('./task-commands')

const WF: TaskWorkflow = { active: ['TODO'], done: ['DONE', 'CANCELLED'] }
const at = (d: number, h: number): string => new Date(2026, 0, d, h, 0, 0).toISOString()
const task = (id: string, over: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title: `事 ${id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(10, 9),
  source: { kind: 'manual' },
  scheduled: at(15, 15),
  ...over
})
const meeting = (id: string, over: Partial<OrgTask> = {}): OrgTask =>
  task(id, { mirror: { ownerName: '飞书', noun: '会议', event: true } as OrgTask['mirror'], ...over })

let host: HTMLDivElement
let root: Root
let tasks: OrgTask[]
type PaneProps = React.ComponentProps<typeof TasksPane>
const draw = (active = true, over: Partial<PaneProps> = {}): void =>
  act(() => root.render(<TasksPane {...over} active={active} snapshot={{ version: 2, tasks, clocks: [], workflow: WF }} running={null} />))
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await act(async () => {})
}
const mount = async (list: OrgTask[]): Promise<void> => {
  tasks = list
  draw()
  await flush()
}
const get = (id: string): OrgTask => tasks.find((t) => t.id === id)!
const row = (id: string): HTMLElement => host.querySelector<HTMLElement>(`[data-tid="${id}"]`)!
const focus = (el: HTMLElement | null | undefined): void => act(() => el!.focus())
const run = async (id: string): Promise<string | null> => {
  let why: string | null = null
  await act(async () => void (why = await runContextCommand(id)))
  await flush()
  return why
}
const press = async (key: string, mods: KeyboardEventInit = {}): Promise<boolean> => {
  const ev = new KeyboardEvent('keydown', { key, code: /^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, ...mods })
  act(() => void document.activeElement!.dispatchEvent(ev))
  await flush()
  return ev.defaultPrevented
}
const notes = (): HTMLElement | null => host.querySelector<HTMLElement>('.tv-detail .tv-mdx-body')
/** 光标到正文开头有几个字。 */
const caret = (): number => {
  const s = window.getSelection()!
  const r = document.createRange()
  r.setStart(notes()!, 0)
  r.setEnd(s.focusNode!, s.focusOffset)
  return r.toString().length
}
const pop = (): HTMLElement | null => document.querySelector<HTMLElement>('.wp-pop')

beforeEach(() => {
  localStorage.clear()
  openExternal.mockClear()
  runCommand.mockClear()
  clearMessage()
  const update = async (id: string, p: Record<string, unknown>): Promise<OrgTask> => {
    tasks = tasks.map((t) =>
      t.id !== id ? t : (Object.fromEntries(Object.entries({ ...t, ...p }).filter(([, v]) => v !== null)) as unknown as OrgTask)
    )
    draw()
    return get(id)
  }
  tasksApi.update = vi.fn(update)
  tasksApi.updateMany = vi.fn(async (ps: { id: string; patch: Record<string, unknown> }[]) => {
    for (const p of ps) await update(p.id, p.patch)
    return { tasks: ps.map((p) => get(p.id)), undo: [], refused: [] }
  })
  tasksApi.list = vi.fn(async () => ({ version: 2, tasks, clocks: [], workflow: WF }))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('⌃C ⌃O 打开这条的链接', () => {
  const SECRET = 'https://vc.example.cn/j/1?ticket=SECRET'

  it('光标停在会议上:打开会议链接,哪句话里都没有网址', async () => {
    await mount([meeting('m', { sourceInfo: `${SECRET} · 三楼` }), task('a')])
    focus(row('m'))
    const said: string[] = []
    const off = onMessage((t) => said.push(t))
    expect(await run('task-open-link')).toBeNull()
    off()
    expect(openExternal.mock.calls).toEqual([[SECRET]])
    expect(said.filter(Boolean)).toEqual(['打开了会议链接'])
  })

  it('看的是光标那一行,不是右边正摊着的那条', async () => {
    await mount([task('a', { notes: 'https://a.com/1' }), task('b', { notes: 'https://b.com/2' })])
    act(() => row('a').click())
    await flush()
    focus(row('b'))
    await run('task-open-link')
    expect(openExternal.mock.calls).toEqual([['https://b.com/2']])
  })

  it('光标在详情里:就是详情这一条', async () => {
    await mount([task('a', { notes: 'https://a.com/1' }), task('b')])
    act(() => row('a').click())
    await flush()
    focus(host.querySelector<HTMLElement>('.tv-detail .tv-tagin'))
    expect(await run('task-open-link')).toBeNull()
    expect(openExternal.mock.calls).toEqual([['https://a.com/1']])
    expect(currentMessage()).toBe('打开了备注里的链接')
  })

  it('没有链接:说没有', async () => {
    await mount([task('a', { notes: '字' })])
    focus(row('a'))
    expect(await run('task-open-link')).toBe('这一条里没有链接')
    expect(currentMessage()).toBe('这一条里没有链接')
  })

  it.each([
    ['搜索框里', () => host.querySelector<HTMLElement>('.tv-search input, input[type="search"]')],
    ['录入框里', () => document.querySelector<HTMLElement>('.tp-qa textarea')]
  ])('光标在%s:右边摊着哪条都不算,说一句', async (_n, el) => {
    await mount([task('a', { notes: 'https://a.com/1' })])
    act(() => row('a').click())
    await flush()
    if (!el()) await press('+', { shiftKey: true })
    if (!el()) act(() => document.querySelector<HTMLElement>('.tp-fab')?.click())
    expect(el(), '没找到那个框').toBeTruthy()
    focus(el())
    expect(await run('task-open-link')).toContain('先把光标停到一条待办上')
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('待办收着:说只在待办能用', async () => {
    await mount([task('a', { notes: 'https://a.com/1' })])
    draw(false)
    expect(await run('task-open-link')).toBe('「开这条的链接」只在待办里能用')
    expect(openExternal).not.toHaveBeenCalled()
  })
})

describe('写备注:z、⌃C ⌃Z', () => {
  it.each([
    ['z', () => press('z')],
    ['⌃C ⌃Z', () => run('task-add-note')]
  ])('%s:摊开详情,光标在备注末尾;Esc 回原来那一行', async (_n, go) => {
    await mount([task('a'), task('b', { notes: '第一段\n\n第二段' }), task('c')])
    focus(row('b'))
    await go()
    expect(document.activeElement).toBe(notes())
    expect(caret()).toBe('第一段第二段'.length)
    // 只是送光标,没改字:不落盘。
    expect(tasksApi.update).not.toHaveBeenCalled()
    await press('Escape')
    expect(host.querySelector('.tv-detail')).toBeNull()
    expect(document.activeElement).toBe(row('b'))
  })

  it('进去过一次、光标停在开头的,再按还是到末尾', async () => {
    await mount([task('b', { notes: '第一段\n\n第二段' })])
    focus(row('b'))
    await press('z')
    act(() => window.getSelection()!.collapse(notes()!.querySelector('span')!.firstChild, 1))
    await act(async () => new Promise((r) => setTimeout(r, 0)))
    focus(row('b'))
    await press('z')
    expect(caret()).toBe('第一段第二段'.length)
  })

  it('会议的备注也进得去', async () => {
    await mount([meeting('m', { notes: '我记的' })])
    focus(row('m'))
    await press('z')
    expect(document.activeElement).toBe(notes())
    expect(caret()).toBe(3)
  })

  it('右边切去时间栏再切回来,不再抢一次光标', async () => {
    await mount([task('b', { notes: '字' })])
    focus(row('b'))
    await press('z')
    const [time, detail] = host.querySelectorAll<HTMLElement>('.tv-side__tabs button')
    act(() => time.click())
    await flush()
    focus(detail)
    act(() => detail.click())
    await flush()
    expect(notes()).toBeTruthy()
    expect(document.activeElement).not.toBe(notes())
  })

  it('看板上:开的是完整详情那一栏,Esc 回那张卡', async () => {
    localStorage.setItem('selena.tasks.mode', 'board')
    await mount([task('a'), task('b', { notes: '字' })])
    focus(row('b'))
    await press('z')
    expect(host.querySelector('aside.tv-detail')).toBeTruthy()
    expect(document.activeElement).toBe(notes())
    await press('Escape')
    expect(host.querySelector('.tv-detail')).toBeNull()
    expect(document.activeElement).toBe(row('b'))
  })
})

it('★ 开始计时认的是同一条:光标那一行 → 摊开的详情;待办关着时没有', async () => {
  await mount([task('a', { notes: '一句' }), task('b')])
  act(() => row('a').click())
  await flush()
  focus(row('b'))
  expect(taskAtHand()).toBe('b')
  focus(host.querySelector<HTMLElement>('.tv-detail button'))
  expect(taskAtHand(), '光标在 a 的详情里').toBe('a')
  draw(false)
  expect(taskAtHand()).toBeUndefined()
})

describe('⌃C ⌃D 改截止', () => {
  it('光标那一行弹时间选择器,改的是截止,撤得回来;收起后光标还在那一行', async () => {
    await mount([task('a'), task('b')])
    focus(row('b'))
    expect(await run('task-deadline')).toBeNull()
    expect(pop()).toBeTruthy()
    expect(currentMessage()).toBe('「事 b」的截止时间')
    act(() => pop()!.querySelector<HTMLElement>('.wp-quick button')!.click())
    await flush()
    const saved = get('b')
    expect(saved.deadline).toBeTruthy()
    expect(saved.scheduled).toBe(at(15, 15))
    await press('Escape')
    expect(pop()).toBeNull()
    expect(document.activeElement).toBe(row('b'))
    await press('/', { ctrlKey: true, code: 'Slash' })
    expect(get('b').deadline).toBeUndefined()
  })

  it('会议:说归源头管,不弹', async () => {
    await mount([meeting('m')])
    focus(row('m'))
    expect(await run('task-deadline')).toBe('「事 m」是同步来的,日期归它的源头管')
    expect(pop()).toBeNull()
  })

  it('从备注里叫出来:改的是这一条,收起后光标回备注', async () => {
    await mount([task('a'), task('b', { notes: '字' })])
    focus(row('b'))
    await press('z')
    await run('task-deadline')
    expect(pop()).toBeTruthy()
    await press('Escape')
    expect(pop()).toBeNull()
    expect(document.activeElement).toBe(notes())
  })
})

describe('录入框里的 ⌃C ⌃K:放弃这份草稿', () => {
  const box = (): HTMLTextAreaElement | null => host.querySelector<HTMLTextAreaElement>('.tp-qa__ta')
  const badge = (): string | undefined => host.querySelector('.tp-fab__dot')?.textContent ?? undefined
  const type = async (text: string, at = text.length): Promise<void> => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box()!, text)
      box()!.setSelectionRange(at, at)
      box()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
  }
  const undoBtn = (): HTMLElement | null =>
    [...host.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.trim().startsWith('撤销')) ?? null
  const open = async (): Promise<void> => {
    await mount([task('a')])
    focus(row('a'))
    await press('a')
    expect(document.activeElement).toBe(box())
  }

  // 前缀键在哪几层算数由主进程按这份层栈定:报不出「待办」,⌃C ⌃C、⌃C ⌃K 根本到不了这儿。
  it('光标在录入框里也算在待办里', async () => {
    await open()
    expect(layersForElement(box())).toEqual(['global', 'task-text', 'tasks'])
  })

  it('清空并收起,光标回原来那一行;点「撤销」字和光标都回来', async () => {
    await open()
    await type('买牛奶\n取快递 #家', 2)
    expect(await run('cancel')).toBeNull()
    expect(box()).toBeNull()
    expect(badge(), '草稿该没了').toBeUndefined()
    expect(document.activeElement).toBe(row('a'))
    expect(host.textContent).toContain('放弃了 2 行草稿')
    act(() => undoBtn()!.click())
    await flush()
    expect(box()!.value).toBe('买牛奶\n取快递 #家')
    expect(document.activeElement).toBe(box())
    expect(box()!.selectionStart).toBe(2)
  })

  it('用鼠标点「撤销」不把光标带走:再按 Esc,回到按 a 之前的那一行', async () => {
    await mount([task('a'), task('b')])
    focus(row('b'))
    await press('a')
    await type('买牛奶')
    await run('cancel')
    // jsdom 点按钮不挪焦点,真浏览器按下鼠标那一刻就挪了 —— 照它的规矩补上。
    const btn = undoBtn()!
    act(() => {
      if (btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))) btn.focus()
      btn.click()
    })
    await flush()
    expect(box()!.value).toBe('买牛奶')
    await press('Escape')
    expect(box()).toBeNull()
    expect(document.activeElement).toBe(row('b'))
  })

  it('⌃/ 也撤得回来', async () => {
    await open()
    await type('买牛奶')
    await run('cancel')
    await press('/', { ctrlKey: true, code: 'Slash' })
    expect(box()?.value).toBe('买牛奶')
  })

  it('撤销之前又写了新的:接在后面,两份都在', async () => {
    await open()
    await type('旧的', 1)
    await run('cancel')
    await press('a')
    await type('新的')
    act(() => undoBtn()!.click())
    await flush()
    expect(box()!.value).toBe('旧的\n新的')
    expect(box()!.selectionStart).toBe(1)
  })

  it.each([
    ['空的', ''],
    ['只有空行', '\n  \n']
  ])('%s:只收起,不出「撤销」', async (_n, text) => {
    await open()
    if (text) await type(text)
    expect(await run('cancel')).toBeNull()
    expect(box()).toBeNull()
    expect(undoBtn()).toBeNull()
    await press('a')
    expect(box()!.value).toBe('')
  })

  it('补全菜单开着:一下就放弃,不是先关菜单', async () => {
    await open()
    await type('买牛奶 @')
    expect(host.querySelector('.tp-qc'), '补全菜单没开,这条就白测了').toBeTruthy()
    await run('cancel')
    expect(box()).toBeNull()
    expect(badge()).toBeUndefined()
  })

  it.each([
    ['Esc', () => press('Escape')],
    ['✕', async () => act(() => host.querySelector<HTMLElement>('.tp-qa .tp-x')!.click())]
  ])('%s 照旧收起、留稿', async (_n, close) => {
    await open()
    await type('买牛奶')
    await close()
    await flush()
    expect(box()).toBeNull()
    expect(badge()).toBe('1')
    expect(undoBtn()).toBeNull()
  })

  it('光标在别的框里:不动录入框里那份草稿', async () => {
    await open()
    await type('买牛奶')
    act(() => row('a').click())
    await flush()
    focus(host.querySelector<HTMLElement>('.tv-detail .tv-tagin'))
    await run('cancel')
    expect(box()?.value ?? badge(), '草稿还在').toBeTruthy()
    expect(undoBtn()).toBeNull()
  })

  it('⌥M a a 临时叫出来的:待办层跟着收,「撤销」交给外面那条提示,点了再叫出来', async () => {
    const onCaptureDone = vi.fn()
    const onAppToast = vi.fn()
    const over = { capture: { nonce: 1, transient: true }, captureOnly: true, onCaptureDone, onAppToast }
    tasks = [task('a')]
    draw(true, over)
    await flush()
    await type('买牛奶')
    await run('cancel')
    expect(onCaptureDone).toHaveBeenCalledTimes(1)
    expect(onAppToast).toHaveBeenCalledTimes(1)
    const { text, undo } = onAppToast.mock.calls[0][0] as { text: string; undo: () => void }
    expect(text).toBe('放弃了 1 行草稿')
    draw(false, over)
    act(() => undo())
    expect(runCommand.mock.calls).toEqual([['capture-task']])
    // 主进程绕一圈回来:层重新开着,录入框重新叫出来。
    draw(true, { ...over, capture: { nonce: 2, transient: true } })
    await flush()
    expect(box()!.value).toBe('买牛奶')
  })

  it.each([
    ['darwin', true],
    ['linux', false]
  ])('框底提示(%s):⌃C 那两记只在按得出来的地方写', async (platform, shown) => {
    const api = window.api as unknown as { platform: string }
    api.platform = platform
    try {
      await open()
      const foot = host.querySelector('.tp-qa__foot .tp-qa__keys')!.textContent!
      expect(foot).toContain('⌘⏎')
      expect(foot).toContain('Esc 收起')
      expect(foot.includes('⌃C ⌃C 加入')).toBe(shown)
      expect(foot.includes('⌃C ⌃K 放弃')).toBe(shown)
    } finally {
      api.platform = 'darwin'
    }
  })
})

describe('加标签框的 ⏎', () => {
  const box = (): HTMLInputElement => host.querySelector<HTMLInputElement>('.tv-detail .tv-tagin')!
  const typed = async (): Promise<void> => {
    await mount([task('a')])
    act(() => row('a').click())
    await flush()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box(), 'yun')
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    focus(box())
  }

  it('没在组字:加上', async () => {
    await typed()
    expect(await press('Enter')).toBe(true)
    expect(get('a').userTags).toEqual(['yun'])
  })

  it.each([
    ['isComposing', { isComposing: true }],
    ['keyCode 229(有的输入法只给这个)', { keyCode: 229 }]
  ])('组字中(%s):归输入法,不把半截拼音加成标签', async (_n, mods) => {
    await typed()
    expect(await press('Enter', mods as KeyboardEventInit), '这一下没让给输入法').toBe(false)
    expect(tasksApi.update).not.toHaveBeenCalled()
  })
})
