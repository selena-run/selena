// @vitest-environment jsdom
//
// 「记忆」那一档 —— 右侧标签条上「代码」右边那一枚的面板本体。(2026-10-13)
//
// 这份测试钉的是三件**在界面上长得一样、意思却完全不同**的事:
//   ① 「没有记忆这回事」/「还没记过」/「目录在但空的」—— 三档都是一块空白区,合并任意两档
//      就会把一句诚实的话换成一句误导的话(`shared/notes.ts` 的 NotesState 那段);
//   ② 「刷新」之后正文**真的重读了** —— 选中的还是同一份时,少一个依赖就只有清单在更新,
//      正文停在旧内容上;而这一档正是用来看她刚改了什么的,这种坏法无声无息;
//   ③ 「在编辑器中打开」递出去的是**绝对路径** —— 记忆在项目根之外,递相对路径的表现是
//      编辑器去项目根下找一个不存在的文件,也就是他最初报的那个 bug。
//
// 脚手架同 editor/verify-tab.test.tsx(文件级 docblock 开 jsdom、不引 @testing-library)。
// 这块面板不碰 monaco/xterm,所以那几个 Proxy 桩不需要。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsEntry, FsReadResult } from '../../shared/fs'
import type { NotesState } from '../../shared/notes'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 远程项目的记忆目录 —— 节点算出来的那条(控制面不自己拼,见 notes-ipc.ts)。 */
const DIR = '/home/vmuser/.claude/projects/-home-vmuser-selena-node-work-dune/memory'

const textFile = (content: string): FsReadResult => ({
  content,
  mtime: 1,
  truncated: false,
  binary: false,
  bytes: content.length
})

/** 每个 it 自己摆这三样,然后挂载。 */
let stateAnswer: NotesState
let listAnswer: FsEntry[]
/** 文件名 → 正文。`load()` 之间可以整份换掉,「刷新」那条用例就靠它。 */
let files: Record<string, string>

const notes = {
  state: vi.fn(async () => stateAnswer),
  list: vi.fn(async () => listAnswer),
  read: vi.fn(async (name: string) => (name in files ? textFile(files[name]) : null))
}

let host: HTMLDivElement
let root: Root
let NotesPane: typeof import('./notes-pane').NotesPane

beforeEach(async () => {
  stateAnswer = { dir: DIR, exists: true }
  listAnswer = [
    { name: 'MEMORY.md', type: 'file', size: 9 },
    { name: 'a-fact.md', type: 'file', size: 4 }
  ]
  files = { 'MEMORY.md': '- [一条事实](a-fact.md)', 'a-fact.md': '那条事实的正文' }
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { notes }
  NotesPane = (await import('./notes-pane')).NotesPane
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

const opened: string[] = []
async function mount(findBar?: React.ReactNode): Promise<void> {
  opened.length = 0
  await act(async () => {
    root.render(<NotesPane projectId="p1" onOpenFile={(abs) => opened.push(abs)} findBar={findBar} />)
  })
  await settle()
}

const q = (sel: string): HTMLElement | null => host.querySelector(sel)
const txt = (sel: string): string => q(sel)?.textContent ?? ''
const items = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('.notes__item')]
const btnByText = (label: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(label))
async function click(el: Element | null | undefined): Promise<void> {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

describe('三档空态 —— 每一档说的是不同的一句话', () => {
  it('★ 没有记忆这回事(节点没报出目录)⇒ 说「没有这回事」,而且压根不去列目录', async () => {
    stateAnswer = { dir: null, exists: false }
    await mount()
    expect(txt('.notes__empty')).toContain('没有「记忆」这回事')
    expect(notes.list).not.toHaveBeenCalled()
    // 路径那一截也不画 —— 没有路径可说的时候摆一个空的 span 比不摆更像坏了。
    expect(q('.notes__dir')).toBeNull()
  })

  it('★ 目录还不存在 ⇒ 说「还没记下什么」,这和上一条是两件事', async () => {
    stateAnswer = { dir: DIR, exists: false }
    await mount()
    expect(txt('.notes__empty')).toContain('还没在这个项目里记下什么')
    expect(notes.list).not.toHaveBeenCalled()
  })

  it('目录在、但里面是空的 ⇒ 第三句话', async () => {
    listAnswer = []
    await mount()
    expect(txt('.notes__empty')).toContain('里面是空的')
    // 这一档是真去列过的 —— 和上面两条的区别就在这一行。
    expect(notes.list).toHaveBeenCalledWith('p1')
  })
})

describe('正常那一档', () => {
  it('默认摊开 MEMORY.md(它是这堆文件的目录),清单去掉 .md 后缀', async () => {
    await mount()
    expect(items().map((b) => b.textContent)).toEqual(['MEMORY', 'a-fact'])
    expect(items()[0].className).toContain('is-selected')
    expect(txt('.notes__pre')).toBe('- [一条事实](a-fact.md)')
  })

  it('没有 MEMORY.md 时退回第一条,不是空着', async () => {
    listAnswer = [{ name: 'z.md', type: 'file', size: 1 }]
    files = { 'z.md': '只有这一条' }
    await mount()
    expect(txt('.notes__pre')).toBe('只有这一条')
  })

  it('点清单换正文', async () => {
    await mount()
    await click(items()[1])
    expect(txt('.notes__pre')).toBe('那条事实的正文')
    expect(notes.read).toHaveBeenLastCalledWith('a-fact.md', 'p1')
  })

  it('★ 刷新会**重读正文** —— 选中的没变也要读', async () => {
    await mount()
    expect(txt('.notes__pre')).toBe('- [一条事实](a-fact.md)')
    // 她在这期间改了这份文件(这一档没有 watcher,刷新是唯一的重读入口)。
    files['MEMORY.md'] = '- [一条事实](a-fact.md)\n- [又一条](b.md)'
    await click(btnByText('刷新'))
    // ⚠️ 这一格是关键:读正文那个 effect 的依赖里少了 `nonce` 的话,`sel` 还是 'MEMORY.md',
    //    effect 不重跑 —— 清单更新了、正文停在旧的那份,而界面上没有任何异样。
    expect(txt('.notes__pre')).toContain('又一条')
  })

  it('刷新不把人正在看的那条顶回 MEMORY.md', async () => {
    await mount()
    await click(items()[1])
    await click(btnByText('刷新'))
    expect(items()[1].className).toContain('is-selected')
    expect(txt('.notes__pre')).toBe('那条事实的正文')
  })

  it('刷新后那条文件没了 ⇒ 落回 MEMORY.md,不是停在一个不存在的选择上', async () => {
    await mount()
    await click(items()[1])
    listAnswer = [{ name: 'MEMORY.md', type: 'file', size: 9 }]
    await click(btnByText('刷新'))
    expect(items().map((b) => b.textContent)).toEqual(['MEMORY'])
    expect(txt('.notes__pre')).toBe('- [一条事实](a-fact.md)')
  })

  it('★ 「在编辑器中打开」递的是**绝对路径** —— 记忆在项目根之外,相对路径会被拿去项目根下找', async () => {
    await mount()
    await click(btnByText('在编辑器中打开'))
    expect(opened).toEqual([`${DIR}/MEMORY.md`])
  })

  it('读不出来的那一份如实说,不画一块空的正文', async () => {
    listAnswer = [{ name: '没了.md', type: 'file', size: 1 }]
    files = {}
    await mount()
    expect(txt('.notes__empty')).toContain('读不到这一份')
    expect(q('.notes__pre')).toBeNull()
  })

  it('截断时说一句,不假装这就是全部', async () => {
    notes.read.mockImplementationOnce(async () => ({ ...textFile('前面一段'), truncated: true }))
    await mount()
    expect(txt('.notes__trunc')).toContain('只显示了前面一段')
    expect(txt('.notes__pre')).toBe('前面一段')
  })

  // 点正文时浏览器把焦点给「最近的、能聚焦的祖先」。一个都没有就掉到 body 上,那之后 ⌃V 翻的是
  // 旁边的对话、⌘F 搜的也是对话。
  it('点一下正文,键盘就在这块面板里:焦点落在 doc 区上,正文认得出是可搜的文档', async () => {
    await mount()
    const at = q('.notes__pre')!.closest<HTMLElement>('[tabindex], button, input')
    expect(at?.dataset.focusRegion).toBe('doc')
    at!.focus()
    expect(document.activeElement).toBe(at)
    expect(at!.querySelector('[data-find-doc]')?.textContent).toBe('- [一条事实](a-fact.md)')
  })

  // 栏画在区域外面的话,它的输入框一拿到焦点就不算在文档里了,再按一记 ⌘F 会跑去开对话那条。
  it('⌘F 的查找栏画在这块面板里面', async () => {
    await mount(<i className="bar" />)
    expect(q('[data-focus-region="doc"] .bar')).not.toBeNull()
  })

  // 命中数和高亮都是上一条正文的,那些节点已经换掉了。同 App 里「换一份文档就重挂」那条规矩。
  it('换一条记忆,查找栏从头来过;只是刷新就不动它', async () => {
    await mount(<input className="bar" />)
    const bar = q('.bar')
    await click(btnByText('刷新'))
    expect(q('.bar')).toBe(bar)
    await click(items()[1])
    expect(q('.bar')).not.toBeNull()
    expect(q('.bar')).not.toBe(bar)
  })

  it('整条路径摆在脸上(是哪台机器的哪个 harness 全写在前缀里),title 里也是整条', async () => {
    await mount()
    expect(txt('.notes__dir')).toBe(DIR)
    expect(q('.notes__dir')?.getAttribute('title')).toBe(DIR)
  })
})

describe('它是「一份文档」:单键与查找栏', () => {
  const region = (): HTMLElement | null => q('[data-focus-region="doc"]')
  const press = (key: string): boolean => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    act(() => void document.activeElement!.dispatchEvent(e))
    return e.defaultPrevented
  }

  it('打开就拿到焦点,空格翻正文;换一条之后焦点回到正文,不留在那颗按钮上', async () => {
    await mount()
    expect(document.activeElement).toBe(region())
    const body = q('.notes__body')!
    Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(body, 'scrollHeight', { value: 2000, configurable: true })
    expect(press(' ')).toBe(true)
    expect(body.scrollTop).toBeGreaterThan(300)
    act(() => items()[1].focus())
    await click(items()[1])
    expect(document.activeElement).toBe(region())
  })

  it('一条都没有时不算文档:不抢焦点、不接单键', async () => {
    listAnswer = []
    await mount()
    expect(region()).toBeNull()
    expect(host.contains(document.activeElement)).toBe(false)
  })

  it('查找栏画在锚点里面,正文那层认得出是「可以搜的文档」', async () => {
    await act(async () => {
      root.render(<NotesPane projectId="p1" onOpenFile={() => {}} findBar={<div className="findbar" />} />)
    })
    await settle()
    expect(region()!.querySelector('.findbar')).not.toBeNull()
    expect(region()!.querySelector('[data-find-doc] .notes__pre')).not.toBeNull()
  })
})
