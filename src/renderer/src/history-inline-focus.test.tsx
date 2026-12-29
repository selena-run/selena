// @vitest-environment jsdom
//
// **会话列表的行内态不许把焦点丢在 body 上。**(2026-09-25 用户报的「触发标签菜单,选中标签
// 后还是失焦,无法进行其他操作,如 n 下一个」)
//
// 为什么这一份必须真渲染:病灶是这块列表的**形状** —— 改名 / 删除确认 / 标签编辑器都是把
// 那一行的 `<button>` 整个换掉,不是盖在它上面。于是开的那一拍,拿着焦点的正是被换走的那个
// 节点,焦点当场掉到 `body`。而侧栏的 onKeyDown 是**冒泡** handler、层栈又来自
// `activeElement.closest('[data-focus-region]')` —— 焦点在 body 时两条路同时断掉,整块面板
// 哑掉,**一声不吭**。读源码断言不了,e2e 里它长得像"键盘没反应"。
//
// 三种行内态各中一次,所以三条都钉:开的时候焦点该进去、关的时候该回到那一行。
//
// 脚手架跟 history-empty.test.tsx 一份:文件级 jsdom,不引 @testing-library。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionSummary } from '../../shared/agent'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
  matches: false,
  media: q,
  addEventListener: () => {},
  removeEventListener: () => {}
})
// jsdom 不做布局,没有 scrollIntoView。`focusRow` 聚焦之后紧跟着就调它 —— 不补的话
// 断言**之后**才抛,测试看着是绿的、控制台一片红(同 tasks-search.test.tsx 那条)。
Element.prototype.scrollIntoView = function scrollIntoView(): void {}

const { HistorySidebar } = await import('./history-sidebar')
const { currentMessage, clearMessage } = await import('./echo')

const sess = (id: string, title: string, tags: string[] = []): SessionSummary => ({
  id,
  title,
  realTitle: true,
  mtime: 1_700_000_000_000,
  tags
})

let host: HTMLDivElement
let root: Root
const onRetag = vi.fn()
const onRename = vi.fn()
const onDelete = vi.fn()
const onClose = vi.fn()

beforeEach(() => {
  onClose.mockClear()
  onRetag.mockClear()
  onRename.mockClear()
  onDelete.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const SESSIONS = [sess('s1', '改配色'), sess('s2', '写周报')]

function mount(
  sessions: SessionSummary[] = SESSIONS,
  presetTags: string[] = ['工作', '家里'],
  extra: { activeSessionId?: string; jump?: number; onOpen?: (id: string) => void } = {}
): void {
  act(() => {
    root.render(
      <HistorySidebar
        sessions={sessions}
        sessionsError={null}
        sessionsPartial={null}
        activeSessionId={extra.activeSessionId ?? null}
        jump={extra.jump}
        width={240}
        allTags={[]}
        tagFilter={null}
        onTagFilter={vi.fn()}
        presetTags={presetTags}
        onRetag={onRetag}
        onOpen={extra.onOpen ?? vi.fn()}
        onNew={vi.fn()}
        onRename={onRename}
        onDelete={onDelete}
        onSashDown={vi.fn()}
        historyDone={true}
        onLoadMore={vi.fn()}
        onClose={onClose}
      />
    )
  })
}

const rows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.sidebar__item-main[data-sid]')]
/** 光标落到第 i 行上(行本身是 <button>,焦点就是光标 —— 与待办、文件树同一个契约)。 */
const onRow = (i: number): HTMLElement => {
  const r = rows()[i]
  act(() => r.focus())
  return r
}
/** 走**真实**那条路:裸键挂在侧栏最外层的 onKeyDown 上,靠冒泡到达。 */
const press = (key: string, init: KeyboardEventInit = {}): void => {
  act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })
}
const active = (): Element | null => document.activeElement

describe('会话列表 · ⌃U N', () => {
  it('n / ⌃P / ⌃V 都走 N 行,用完就没了', () => {
    mount(['s1', 's2', 's3', 's4', 's5'].map((id) => sess(id, id)))
    const C_U = (n: string): void => {
      press('u', { code: 'KeyU', ctrlKey: true })
      press(n, { code: `Digit${n}` })
    }
    onRow(0)
    C_U('3')
    press('n')
    expect(active()).toBe(rows()[3])
    C_U('2')
    press('p', { code: 'KeyP', ctrlKey: true })
    expect(active()).toBe(rows()[1])
    C_U('2')
    press('v', { code: 'KeyV', ctrlKey: true })
    expect(active()).toBe(rows()[3])
    press('n')
    expect(active()).toBe(rows()[4])
  })
})

describe('会话列表 · 行内态的焦点', () => {
  // ★ 用户报的那一条,逐字复刻:t → 点标签 → 完成 → n。
  it('★ t 打标签:焦点进编辑器,收起后回到那一行,n 照旧走下一条', () => {
    mount()
    onRow(0)
    press('t')
    expect(host.querySelector('.sidebar__tagedit'), '标签编辑器该开着').toBeTruthy()
    // ① 开的时候焦点要**进去** —— 掉在 body 上的话下面每一步都是哑的
    expect(active()?.className, '焦点该落在第一颗标签上').toContain('sidebar__tagchip')
    expect(active()).not.toBe(document.body)

    // 选中一个标签(这就是用户说的"选中标签后")
    act(() => (active() as HTMLElement).click())
    expect(onRetag).toHaveBeenCalledWith('s1', ['工作'])

    // ② 收起:焦点回到**那一行**,不是 body
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__tagedit .sidebar__confirm-no')!.click())
    expect(host.querySelector('.sidebar__tagedit')).toBe(null)
    // ⚠️ 实测:收起后 `rows()[0]` 是一个**新的** DOM 节点(React 换回了另一棵子树),
    //    和按 t 之前那个不是同一个对象。这正是实现里"记 sid、回来时现查"而不是"记元素"
    //    的理由 —— 记元素的话闸① (`isConnected`) 会判掉,焦点静默留在 body 上。
    expect(active(), '焦点该回到刚才那一行').toBe(rows()[0])
    expect(active()?.getAttribute('data-sid')).toBe('s1')

    // ③ 于是 n 能接着走 —— 这一句才是用户真正报的那件事
    press('n')
    expect(active(), 'n 该走到下一条').toBe(rows()[1])
  })

  it('★ 行内态开着时 n / ⌃N 不许把光标甩到别行去(编辑器还开在原地)', () => {
    // 不下线的话表现比失焦更难懂:光标跑了、标签编辑器还留在上一行上。
    mount()
    onRow(0)
    press('t')
    const chip = active()
    press('n')
    expect(active(), 'n 该被行内态吞掉').toBe(chip)
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true })
      )
    })
    expect(active(), '⌃N 同理').toBe(chip)
  })

  // 一条都没配过标签时编辑器里只有一句提示 + 「完成」—— 焦点得有个落点,不能又掉回 body。
  it('设置里一个标签都没配:焦点落在「完成」上', () => {
    mount(SESSIONS, [])
    onRow(0)
    press('t')
    expect(host.querySelector('.sidebar__tagedit-empty')).toBeTruthy()
    expect(active()?.textContent).toBe('完成')
  })

  // ⚠️ 删除确认落在**「取消」**上,不是「删除」——「键盘不该比鼠标更容易误删」。
  //    这一条是安全断言:把 querySelector 写成 'button' 取第一个的话它当场红。
  it('★ d 删除确认:焦点落在「取消」上,不是「删除」', () => {
    mount()
    onRow(0)
    press('d')
    expect(active()?.className).toContain('sidebar__confirm-no')
    expect(active()?.textContent).toBe('取消')
    act(() => (active() as HTMLElement).click())
    expect(onDelete).not.toHaveBeenCalled()
    expect(active(), '取消之后回到那一行').toBe(rows()[0])
  })

  it('真删掉那一行之后,焦点退到列表容器上(层还在,n 照旧走得动)', () => {
    mount()
    onRow(0)
    press('d')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-yes')!.click())
    expect(onDelete).toHaveBeenCalledWith('s1')
    // 父组件还没把那条从 sessions 里摘掉(真实里是异步的),但焦点这一步已经要有落点:
    // 行还在就回行,行没了就回容器 —— 两种都不许是 body。
    expect(active()).not.toBe(document.body)
    expect(host.querySelector('.sidebar__list')!.contains(active())).toBe(true)
  })

  it('r 改名:autoFocus 那记 select() 不许被抢掉,Enter 之后焦点回到那一行', () => {
    mount()
    onRow(0)
    press('r')
    const input = host.querySelector<HTMLInputElement>('.sidebar__edit')!
    expect(active(), '焦点该在改名框里').toBe(input)
    // onFocus 里那记 select():整段选中 = 直接重打一个名字。effect 若再抢一次焦点,
    // 选区会被清成光标停在末尾。
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '改配色'.length])
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    expect(host.querySelector('.sidebar__edit')).toBe(null)
    expect(active(), '改完名字焦点该回到那一行').toBe(rows()[0])
  })

  it('鼠标点行上那颗「标签」键也走同一条路(同一个洞,只是鼠标用户不容易察觉)', () => {
    mount()
    const btn = host.querySelector<HTMLButtonElement>('.sidebar__act[aria-label="标签"]')!
    // 真实浏览器里 mousedown 会先把焦点给到这颗按钮;jsdom 的 .click() 不跑这一步,
    // 不补的话"焦点本来就没离开过"会让这条测试白送一个绿。
    act(() => {
      btn.focus()
      btn.click()
    })
    expect(active()?.className).toContain('sidebar__tagchip')
  })
})

describe('会话列表 · q 收起侧栏,焦点还给来处', () => {
  it('★ 从哪儿来就回哪儿去;行内态开着时 q 归那一行', () => {
    const came = document.createElement('textarea')
    const region = document.createElement('div')
    region.setAttribute('data-focus-region', 'composer')
    region.append(came)
    document.body.append(region)
    act(() => came.focus())
    mount()
    onRow(0)
    press('t')
    press('q')
    expect(onClose, '标签编辑器还开着就把侧栏收了').not.toHaveBeenCalled()
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__tagedit .sidebar__confirm-no')!.click())
    press('q')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(active()).toBe(came)
    region.remove()
  })
})

describe('会话列表 · 标几条一起删', () => {
  const FOUR = [sess('s1', '改配色'), sess('s2', '写周报'), sess('s3', '查接口'), sess('s4', '排版')]
  const marked = (): string[] =>
    [...host.querySelectorAll('.sidebar__item.is-marked .sidebar__item-main')].map((el) => el.getAttribute('data-sid')!)
  const count = (): string | null => host.querySelector('.sidebar__marks')?.textContent ?? null
  const at = (): string | null => active()?.getAttribute('data-sid') ?? null
  beforeEach(() => clearMessage())

  it('★ m 标记并下移,条数写在标题旁边;u 取消并下移,⇧U 全取消', () => {
    mount(FOUR)
    onRow(0)
    expect(count(), '一条没标时不该有这行字').toBeNull()
    press('m')
    press('m')
    expect(marked()).toEqual(['s1', 's2'])
    expect(at()).toBe('s3')
    expect(count()).toBe('已标记 2 条')
    onRow(0)
    press('u')
    expect(marked()).toEqual(['s2'])
    expect(at()).toBe('s2')
    press('U')
    expect(marked()).toEqual([])
    expect(count()).toBeNull()
  })

  it('最后一行上按 m:标上,停在原地(不绕回第一行)', () => {
    mount(FOUR)
    onRow(3)
    press('m')
    expect(marked()).toEqual(['s4'])
    expect(at()).toBe('s4')
  })

  it('★ 有标记时 d 只问一次,确认后标着的全删,光标那条没标就不动它', () => {
    mount(FOUR)
    onRow(0)
    press('m')
    press('m')
    press('d') // 光标此刻在 s3,它没标
    expect(host.querySelectorAll('.sidebar__confirm')).toHaveLength(1)
    expect(host.querySelector('.sidebar__confirm-text')!.textContent).toBe('删除标记的 2 条?')
    expect(active()?.textContent, '焦点落在「取消」上').toBe('取消')
    expect(onDelete).not.toHaveBeenCalled()
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-yes')!.click())
    expect(onDelete.mock.calls.map((c) => c[0])).toEqual(['s1', 's2'])
    expect(at(), '光标回到 s3').toBe('s3')
    expect(count()).toBeNull()
  })

  it('取消那一批:一条不删,标记还在', () => {
    mount(FOUR)
    onRow(1)
    press('m')
    press('d')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-no')!.click())
    expect(onDelete).not.toHaveBeenCalled()
    expect(marked()).toEqual(['s2'])
  })

  // 看不见的那几条不许跟着一起没:条数和要删的必须是同一份,都只算此刻列着的。
  it('★ 被筛走的标记不算数也不会被删,筛选放开后还在', () => {
    mount(FOUR)
    onRow(0)
    press('m')
    press('m')
    mount([FOUR[1], FOUR[2]]) // 上层按标签筛过之后只递下来这两条
    expect(count()).toBe('已标记 1 条')
    onRow(1)
    press('d')
    expect(host.querySelector('.sidebar__confirm-text')!.textContent).toBe('删除标记的 1 条?')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-yes')!.click())
    expect(onDelete.mock.calls.map((c) => c[0])).toEqual(['s2'])
    mount(FOUR)
    expect(marked()).toEqual(['s1'])
  })

  it('用上面那个搜索框筛走的也一样', () => {
    mount(FOUR)
    onRow(0)
    press('m')
    press('m')
    const box = host.querySelector<HTMLInputElement>('.sidebar__search input')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, FOUR[1].title)
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(count()).toBe('已标记 1 条')
    onRow(0)
    press('d')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-yes')!.click())
    expect(onDelete.mock.calls.map((c) => c[0])).toEqual(['s2'])
  })

  it('焦点停在列表上、没落在哪一行时,d 照样作用于标着的', () => {
    mount(FOUR)
    onRow(1)
    press('m')
    act(() => host.querySelector<HTMLElement>('.sidebar__list')!.focus())
    press('d')
    expect(host.querySelector('.sidebar__confirm-text')!.textContent).toBe('删除标记的 1 条?')
  })

  it('没标记时 d 还是问当前这一条;鼠标点那颗删除键也只管那一条', () => {
    mount(FOUR)
    onRow(0)
    press('d')
    expect(host.querySelector('.sidebar__confirm-text')!.textContent).toBe('删除这次对话?')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-no')!.click())
    press('m')
    act(() => host.querySelectorAll<HTMLButtonElement>('.sidebar__act[aria-label="删除"]')[2].click())
    expect(host.querySelector('.sidebar__confirm-text')!.textContent).toBe('删除这次对话?')
    act(() => host.querySelector<HTMLButtonElement>('.sidebar__confirm-yes')!.click())
    expect(onDelete.mock.calls.map((c) => c[0])).toEqual(['s3'])
  })

  it('按了没东西可做,底栏说一句', () => {
    mount(FOUR)
    act(() => host.querySelector<HTMLElement>('.sidebar__list')!.focus())
    press('m')
    expect(currentMessage()).toBe('先走到一条对话上(n / p)')
    clearMessage()
    press('U')
    expect(currentMessage()).toBe('一条都没标')
    onRow(0)
    clearMessage()
    press('u')
    expect(currentMessage()).toBe('这条没标')
  })
})

describe('⌥M j h:跳进对话历史', () => {
  const THREE = ['s1', 's2', 's3'].map((id) => sess(id, `对话 ${id}`))
  const at = (): string | undefined => (active() as HTMLElement).dataset.sid
  // 每条用例一个新的序号:它和 App 里那个计数一样只增不减。
  let jump = 0

  it('★ 焦点落在当前对话那一行;当前这条不在列表里就落第一行', () => {
    mount(THREE, [], { activeSessionId: 's2', jump: ++jump })
    expect(at()).toBe('s2')
    mount(THREE, [], { activeSessionId: 'gone', jump: ++jump })
    expect(at()).toBe('s1')
  })

  it('★ 列表还没读到时先停在列表上,读到了再落到那一行', () => {
    mount([], [], { activeSessionId: 's3', jump: ++jump })
    expect(active()).toBe(host.querySelector('.sidebar__list'))
    mount(THREE, [], { activeSessionId: 's3', jump })
    expect(at()).toBe('s3')
  })

  it('等列表的这会儿人去了搜索框,就不拽回来', () => {
    mount([], [], { jump: ++jump })
    act(() => host.querySelector<HTMLElement>('.sidebar__search-input')!.focus())
    mount(THREE, [], { jump })
    expect(active()).toBe(host.querySelector('.sidebar__search-input'))
  })

  it('★ 收起再用鼠标打开,不把上一次的跳转又做一遍', () => {
    mount(THREE, [], { jump: ++jump })
    act(() => root.unmount())
    root = createRoot(host)
    mount(THREE, [], { jump })
    expect(host.contains(active())).toBe(false)
  })
})

describe('搜索框 ⇄ 列表', () => {
  const FOUR = ['改配色', '写周报', '修登录', '周会纪要'].map((t, i) => sess(`s${i + 1}`, t))
  const at = (): string | undefined => (active() as HTMLElement).dataset.sid
  const box = (): HTMLInputElement => host.querySelector<HTMLInputElement>('.sidebar__search-input')!
  const type = (v: string): void =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box(), v)
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })

  it('★ / 和 ⌃S 进框,原来的词选中好重打', () => {
    mount(FOUR)
    type('周')
    onRow(0)
    press('/')
    expect(active()).toBe(box())
    expect([box().selectionStart, box().selectionEnd]).toEqual([0, 1])
    onRow(0)
    press('s', { code: 'KeyS', ctrlKey: true })
    expect(active()).toBe(box())
  })

  it('★ 框里 ↓ / ⌃N 到第一条结果,再往上回到框里', () => {
    mount(FOUR)
    onRow(2)
    press('/')
    type('周')
    press('ArrowDown')
    expect(at()).toBe('s2')
    press('ArrowUp')
    expect(active()).toBe(box())
    press('n', { code: 'KeyN', ctrlKey: true })
    expect(at()).toBe('s2')
    press('p', { code: 'KeyP', ctrlKey: true })
    expect(active(), '⌃P 和 ↑ 是同一记').toBe(box())
  })

  it('★ p 到第一条就停住,不进框 —— 按住 p 往上走,后面几个 p 会把搜索词顶掉', () => {
    mount(FOUR)
    type('周')
    onRow(1)
    press('p')
    expect(at()).toBe('s2')
    clearMessage()
    press('p')
    expect(at(), '光标进了搜索框,下一个 p 就是字').toBe('s2')
    expect(currentMessage()).toContain('第一条')
    // ⌃U 2 ⌃⇧V 是往上两行,同样不该翻进框里
    press('u', { code: 'KeyU', ctrlKey: true })
    press('2', { code: 'Digit2' })
    press('V', { code: 'KeyV', ctrlKey: true, shiftKey: true })
    expect(at()).toBe('s2')
  })

  it('★ ⏎ 打开第一条;一个字都没敲就只说一声', () => {
    const onOpen = vi.fn()
    mount(FOUR, [], { onOpen })
    act(() => box().focus())
    press('Enter')
    expect(onOpen).not.toHaveBeenCalled()
    expect(currentMessage()).toContain('先敲几个字')
    type('周')
    press('Enter')
    expect(onOpen.mock.calls.map((c) => c[0])).toEqual(['s2'])
    expect(at()).toBe('s2')
  })

  it('★ Esc 回到进框之前那一行,搜索词留着;那一行被筛走了就落第一条', () => {
    mount(FOUR)
    onRow(3)
    press('/')
    type('周')
    press('Escape')
    expect(at()).toBe('s4')
    expect(box().value).toBe('周')
    onRow(1)
    press('/')
    type('登录')
    press('Escape')
    expect(at()).toBe('s3')
  })

  it('一条都没匹配:说一声,焦点留在框里好改词', () => {
    mount(FOUR)
    act(() => box().focus())
    type('没有这个')
    clearMessage()
    for (const key of ['ArrowDown', 'Enter', 'Escape']) {
      press(key)
      expect(currentMessage()).toBe('没有匹配的对话')
      expect(active()).toBe(box())
    }
  })

  it('组字中的 ↓ ⏎ Esc 归输入法,不抢', () => {
    mount(FOUR)
    act(() => box().focus())
    type('周')
    for (const key of ['ArrowDown', 'Enter', 'Escape']) press(key, { isComposing: true })
    expect(active()).toBe(box())
  })

  it('正在改名时 ⌃S 不接 —— 焦点一走就等于提交了', () => {
    mount(FOUR)
    onRow(0)
    press('r')
    press('s', { code: 'KeyS', ctrlKey: true })
    expect(active()).toBe(host.querySelector('.sidebar__edit'))
    expect(onRename).not.toHaveBeenCalled()
  })
})
