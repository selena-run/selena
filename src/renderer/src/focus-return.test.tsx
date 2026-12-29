// @vitest-environment jsdom
//
// **焦点栈** —— 浮层收起来之后焦点回到叫它出来的地方(focus-return.ts / floater.ts)。
//
// 盯的是 2026-09-21 用户报的那条:待办搜索框里打着字 → 开草稿纸 → Esc 收起 → 焦点掉在
// body 上 → 层栈塌成 `['global']` → 再按 ⌘F 弹出来的是对话查找栏,而不是回到那个搜索框。
// 「焦点回去了没有」是这条链的**第一环**,而且它是唯一能在 jsdom 里直接量的一环。
//
// ⚠️ 这份测专门包含一条"**别抢**":焦点已经被人挪到浮层外面的实体元素上时,收起浮层不该
//    把光标从他正在打字的地方拽走。原来 helm / minibuffer 那两份私有实现没有这条闸。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CANCEL_LEVEL, fireCancel, resetCancelStack } from './cancel-stack'
import { currentMessage, resetEcho } from './echo'
import { leavePanel, useFocusReturn } from './focus-return'
import { useEscClose, useFloater } from './floater'
import { resetPushedLayers } from './layer-report'

let host: HTMLDivElement
let root: Root
/** 浮层外面那个"叫它出来的地方" —— 待办的搜索框在这份测里就是它。 */
let caller: HTMLInputElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  caller = document.createElement('input')
  caller.id = 'caller'
  document.body.appendChild(caller)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  caller.remove()
  document.querySelectorAll('input[data-outsider]').forEach((el) => el.remove())
  resetCancelStack()
  resetPushedLayers()
})

/** 一块最小的浮层:挂载即把焦点抢进自己的输入框(真浮层都这么干)。 */
function Pad({ within = true }: { within?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useFocusReturn(within ? ref : undefined)
  return (
    <div ref={ref}>
      <input ref={inputRef} data-testid="pad-input" autoFocus />
    </div>
  )
}

/** 开关型(常驻挂载),而且**故意不给 `within`** —— 模拟"调用方忘了挂根节点 ref"。 */
function Switchable({ open }: { open: boolean }): React.JSX.Element {
  useFocusReturn(undefined, open)
  return (
    <div>
      <input data-testid="pad-input" autoFocus />
    </div>
  )
}

describe('useFocusReturn · 收起之后焦点回到叫它出来的地方', () => {
  it('卸载时还给来处', async () => {
    caller.focus()
    expect(document.activeElement).toBe(caller)
    await act(async () => root.render(<Pad />))
    expect(document.activeElement).toBe(host.querySelector('[data-testid="pad-input"]'))
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(caller)
  })

  it('来处已经被卸载了就不还 —— 对着游离节点 focus() 是静默无效的', async () => {
    caller.focus()
    await act(async () => root.render(<Pad />))
    caller.remove() // 那块面板被拆了(切项目、关面板)
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(document.body)
  })

  it('**别抢**:焦点已经落在浮层外面的实体元素上时,收起浮层不动它', async () => {
    caller.focus()
    await act(async () => root.render(<Pad />))
    // 草稿纸没有遮罩 —— 人可以点到底下的待办里去,再回头把纸关掉。
    const outsider = document.createElement('input')
    outsider.setAttribute('data-outsider', '')
    document.body.appendChild(outsider)
    outsider.focus()
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(outsider)
  })

  it('收起那一拍没还成,卸载时还会再试一次 —— 失败不该把唯一那次机会用掉', async () => {
    // `within` 不给(调用方忘了挂根节点 ref)。收起那一拍焦点还在浮层自己里面,
    // 闸②判成"别人的"、还不成;卸载之后焦点掉到 body 上,那次兜底该把它送回来。
    caller.focus()
    await act(async () => root.render(<Switchable open={true} />))
    expect(document.activeElement).toBe(host.querySelector('[data-testid="pad-input"]'))
    await act(async () => root.render(<Switchable open={false} />))
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(caller)
  })

  it('浮层内部换了焦点还是要还 —— "我的"不等于"那一个元素"', async () => {
    caller.focus()
    await act(async () => root.render(<Pad />))
    const second = document.createElement('button')
    host.querySelector('div')?.appendChild(second)
    second.focus()
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(caller)
  })
})

/** 走统一壳的浮层:`open` 变 false 那一拍就还焦点,不等卸载(退场动画那 0.18s)。 */
function Floater({ open }: { open: boolean }): React.JSX.Element {
  const fl = useFloater({
    id: 'scratch',
    open,
    layer: { kind: 'region', layer: 'scratch' },
    cancel: { level: CANCEL_LEVEL.PANEL, run: () => true },
    front: true
  })
  return (
    <div ref={fl.rootRef} style={{ zIndex: fl.zIndex }}>
      <div data-testid="box" {...fl.anchorProps}>
        <input data-testid="pad-input" autoFocus />
      </div>
    </div>
  )
}

describe('useFloater · 四件事一次登记', () => {
  it('open 变 false 就还焦点 —— 不等卸载(退场动画期间焦点不能悬在 body 上)', async () => {
    caller.focus()
    await act(async () => root.render(<Floater open={true} />))
    expect(document.activeElement).toBe(host.querySelector('[data-testid="pad-input"]'))
    // 还挂在 DOM 上(演退场),但已经不算数了
    await act(async () => root.render(<Floater open={false} />))
    expect(host.querySelector('[data-testid="pad-input"]')).not.toBeNull()
    expect(document.activeElement).toBe(caller)
  })

  it('open 为假时锚点摘掉 —— 正在消失的浮层不该还报着自己那一层', async () => {
    await act(async () => root.render(<Floater open={true} />))
    expect(host.querySelector('[data-testid="box"]')?.getAttribute('data-focus-region')).toBe('scratch')
    await act(async () => root.render(<Floater open={false} />))
    expect(host.querySelector('[data-testid="box"]')?.hasAttribute('data-focus-region')).toBe(false)
  })

  it('open 为假时退出取消链 —— 否则第二记 Esc 会被正在消失的浮层吃掉', async () => {
    await act(async () => root.render(<Floater open={true} />))
    expect(fireCancel()).toBe(true)
    await act(async () => root.render(<Floater open={false} />))
    expect(fireCancel()).toBe(false)
  })

  it('front 开着才写 zIndex,没开的话让 CSS 自己说了算', async () => {
    await act(async () => root.render(<Floater open={true} />))
    expect(host.querySelector('div')?.style.zIndex).toMatch(/^calc\(var\(--z-modal\)/)
  })
})

/** 锚点由子组件自己挂的那一档(待办 / magit):壳只登记身份,`anchorProps` 交白卷。 */
function ChildAnchored(): React.JSX.Element {
  const fl = useFloater({
    id: 'tasks',
    open: true,
    layer: { kind: 'region', layer: 'tasks', anchorInChild: true },
    cancel: { level: CANCEL_LEVEL.PANEL, run: () => true }
  })
  return (
    <div ref={fl.rootRef} data-testid="root" {...fl.anchorProps}>
      {/* 真正拿焦点的那层在"另一个文件"里,锚点写死在它身上 */}
      <div data-testid="body" data-focus-region="tasks">
        <input data-testid="pad-input" autoFocus />
      </div>
    </div>
  )
}

describe('useFloater · anchorInChild', () => {
  it('壳上不挂锚点 —— 挂两遍会让同一个 region 在栈里出现两层', async () => {
    await act(async () => root.render(<ChildAnchored />))
    expect(host.querySelector('[data-testid="root"]')?.hasAttribute('data-focus-region')).toBe(false)
    // 子组件那一个照旧在:壳交白卷不等于这块浮层没有层。
    expect(host.querySelector('[data-testid="body"]')?.getAttribute('data-focus-region')).toBe('tasks')
  })

  it('身份那一半照常登记 —— 取消链里还是有它', async () => {
    await act(async () => root.render(<ChildAnchored />))
    expect(fireCancel()).toBe(true)
  })

  it('焦点归还照常 —— 这一档只关锚点的事', async () => {
    caller.focus()
    await act(async () => root.render(<ChildAnchored />))
    expect(document.activeElement).toBe(host.querySelector('[data-testid="pad-input"]'))
    await act(async () => root.render(<></>))
    expect(document.activeElement).toBe(caller)
  })
})

/** `.perm-overlay` 那族模态的具名皮。`id` 之外的三个问题由它替调用方答了。 */
function Modal({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  // ref 挂到根节点上 —— 不挂的话焦点归还一次都不会发生,见那个 hook 的 @returns。
  const escRef = useEscClose('settings', onClose, open)
  return (
    <div ref={escRef}>
      <input data-testid="pad-input" autoFocus />
    </div>
  )
}

describe('useEscClose · 设置那族模态', () => {
  it('Esc 走取消链;退场期间(open=false)不再吃这一记', async () => {
    let closed = 0
    const onClose = (): void => void closed++
    await act(async () => root.render(<Modal open={true} onClose={onClose} />))
    expect(fireCancel()).toBe(true)
    expect(closed).toBe(1)
    // 关掉之后还要挂 0.18s 演退场 —— 那段时间里第二记 Esc 该穿到底下那层去。
    await act(async () => root.render(<Modal open={false} onClose={onClose} />))
    expect(fireCancel()).toBe(false)
    expect(closed).toBe(1)
  })

  it('收起之后焦点还给来处 —— 2026-09-21 之前设置 / 技术信息这两块漏的就是它', async () => {
    caller.focus()
    await act(async () => root.render(<Modal open={true} onClose={() => {}} />))
    expect(document.activeElement).toBe(host.querySelector('[data-testid="pad-input"]'))
    await act(async () => root.render(<Modal open={false} onClose={() => {}} />))
    expect(document.activeElement).toBe(caller)
  })
})

// 常驻面板没有「打开」那一拍可记来处,`q` 靠的是每块区域最后待过的那一处(行踪)。
describe('leavePanel · q 离开一块常驻面板', () => {
  /** 一块区域:容器本身能拿焦点,里面一个按钮当「某一行」。 */
  const region = (name: string, within: HTMLElement = host): { box: HTMLElement; row: HTMLElement } => {
    const box = document.createElement('div')
    box.setAttribute('data-focus-region', name)
    box.tabIndex = -1
    const row = document.createElement('button')
    box.appendChild(row)
    within.appendChild(box)
    return { box, row }
  }
  const composer = (active = true): HTMLTextAreaElement => {
    const el = document.createElement('textarea')
    el.className = 'chat__input'
    if (active) el.dataset.active = 'true'
    host.appendChild(el)
    return el
  }
  const here = (): Element | null => document.activeElement

  beforeEach(() => resetEcho())

  it('回到上一块待过的那一处,不是一律回输入框', () => {
    composer()
    const editor = region('code')
    const tree = region('filetree')
    editor.row.focus()
    tree.row.focus()
    leavePanel()
    expect(here()).toBe(editor.row)
  })

  it('那一行重画过(节点换了)就停在那块容器上', () => {
    const editor = region('code')
    const tree = region('filetree')
    editor.row.focus()
    tree.row.focus()
    editor.row.remove()
    leavePanel()
    expect(here()).toBe(editor.box)
  })

  it('来处拆掉了就回当前对话的输入框 —— 后台标签的那些不算', () => {
    composer(false)
    const input = composer()
    const editor = region('code')
    const tree = region('filetree')
    editor.row.focus()
    tree.row.focus()
    editor.box.remove()
    leavePanel()
    expect(here()).toBe(input)
  })

  it('连按两下 q 不在两块之间来回跳', () => {
    const input = composer()
    const tree = region('filetree')
    const doc = region('doc')
    tree.row.focus()
    doc.box.focus()
    leavePanel()
    expect(here()).toBe(tree.row)
    leavePanel()
    expect(here()).toBe(input)
  })

  it('长在这块里面的查找栏不算来处', () => {
    const input = composer()
    const doc = region('doc')
    const bar = region('find-bar', doc.box)
    doc.box.focus()
    bar.row.focus()
    doc.box.focus()
    leavePanel()
    expect(here()).toBe(input)
  })

  it('★ 每一行各是一块的面板(诊断列表):告诉它整块是哪儿,里面走过的几行都不算来处', () => {
    const input = composer()
    const tree = region('filetree')
    const panel = document.createElement('div')
    host.appendChild(panel)
    const [one, two] = [region('diag', panel), region('diag', panel)]
    tree.row.focus()
    one.row.focus()
    two.row.focus()
    leavePanel(panel)
    expect(here()).toBe(tree.row)
    // 走掉的那几行已经划掉了,再离开一次不会绕回去。
    leavePanel()
    expect(here()).toBe(input)
  })

  it('套在外面的那层(文件树外面的整列)也不算来处 —— 回到那儿等于没离开', () => {
    const input = composer()
    const column = region('editor')
    const tree = region('filetree', column.box)
    column.box.focus() // 跳进来时树还没列出来,焦点先停在整列上
    tree.row.focus()
    leavePanel()
    expect(here()).toBe(input)
  })

  it('从标题栏按钮进来的,回的是更早待过的那块', () => {
    const editor = region('code')
    const tree = region('filetree')
    editor.row.focus()
    caller.focus() // 不在任何区域里
    tree.row.focus()
    leavePanel()
    expect(here()).toBe(editor.row)
  })

  it('哪儿都回不去就说一声,焦点留在原地', () => {
    const tree = region('filetree')
    tree.row.focus()
    leavePanel()
    expect(here()).toBe(tree.row)
    expect(currentMessage()).toBe('没有别的地方可回')
  })
})
