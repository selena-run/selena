// @vitest-environment jsdom
//
// 「这块地方能按什么」(panel-help.tsx)与「这记键是什么」(describe-key.tsx)答的是
// **焦点所在的那一层**。
//
// 布景照真实的样子搭:文件树一直开着、而且最后挂上,人站在别处。答错的表现不是报错,
// 是一本正经地把文件树的键念给站在输入框里的人听。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { defaultKeybindings } from '../../shared/store'
import type { ConcreteLayerId } from '../../shared/layers'

let openHelp: () => void = () => {}
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: {
    onDescribeMode: (fn: () => void) => {
      openHelp = fn
      return () => {}
    },
    onLocalCommand: () => () => {}
  }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { PanelHelp } = await import('./panel-help')
const { DescribeKey } = await import('./describe-key')
const { useKeymap } = await import('./use-keymap')
const { kbRef } = await import('./ui-shared')
const { startLayerReporting } = await import('./layer-report')

let host: HTMLDivElement
let root: Root
let stopReporting: () => void

/** 待办那块面板此刻是清单还是看板。 */
let view: 'list' | 'board' | undefined
function Panel({ layer }: { layer: ConcreteLayerId }): React.JSX.Element {
  const km = useKeymap(layer, { 'next-row': vi.fn(), 'delete-item': vi.fn(), 'scope-day': vi.fn(), 'open-filter': vi.fn(), 'card-day': vi.fn() }, true, view)
  return (
    <div id={layer} data-focus-region={layer} tabIndex={-1} onKeyDown={km.onKeyDown}>
      <input id={`${layer}-input`} />
    </div>
  )
}

function Screen(p: { tasks?: boolean; ask?: string; leaderKeys?: object | null }): React.JSX.Element {
  return (
    <>
      {p.tasks !== false && <Panel layer="tasks" />}
      <Panel layer="filetree" />
      {(['composer', 'terminal', 'code'] as const).map((r) => (
        <div key={r} data-focus-region={r}>
          <textarea id={r} />
        </div>
      ))}
      <button id="nowhere" />
      <PanelHelp leaderKeys={p.leaderKeys} />
      {p.ask && <DescribeKey seq={[p.ask]} desc={{ kind: 'none' }} leaderKeys={{}} mac onClose={() => {}} />}
    </>
  )
}

const render = (p: Parameters<typeof Screen>[0] = {}): void => act(() => root.render(<Screen {...p} />))
/** 站到某处,再打开那块面板。 */
const ask = (id: string): string => {
  document.getElementById(id)!.focus()
  act(() => openHelp())
  return text()
}
const text = (): string => document.querySelector('.panelhelp')?.textContent ?? ''
const titles = (): string[] => [...document.querySelectorAll('section > .panelhelp__title')].map((r) => r.textContent ?? '')
const rows = (): string[] => [...document.querySelectorAll('.panelhelp__row')].map((r) => r.textContent ?? '')

beforeEach(() => {
  view = undefined
  kbRef.current = defaultKeybindings('darwin')
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  stopReporting = startLayerReporting(vi.fn())
  render()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  stopReporting()
})

describe('★ 站在哪儿就答哪儿', () => {
  it('输入框:列这一层的命令键,一条文件树的都没有,任何地方都能按的也不列', () => {
    expect(ask('composer')).toContain('输入框能按什么')
    expect(rows()).toContain('⇧⇥换模式')
    expect(rows()).toContain('⌃K剪到行尾')
    expect(text()).not.toContain('下一行(')
    expect(text(), '文件树的裸键混进来了').not.toContain('删除')
    expect(text(), '全局命令混进来了').not.toContain('⌘W')
  })

  it('代码编辑器:有光标那一族,没有「发送」', () => {
    expect(ask('code')).toContain('编辑器能按什么')
    expect(rows(), '附加键也列').toContain('⌘S保存 ⌥M f s、⌃X ⌃S、⌃X s')
    expect(rows()).toContain('⌥F后一个词')
    expect(text()).not.toContain('发送')
  })

  it('待办:自己的单键在最上面,命令键排在后面', () => {
    expect(ask('tasks')).toContain('待办能按什么')
    const all = rows()
    expect(all[0]).toContain('删除')
    expect(all.findIndex((r) => r.includes('在这屏里找'))).toBeGreaterThan(all.findIndex((r) => r.includes('下一行')))
    expect(titles()).toEqual(['单键', '⌃ / ⌥ 键'])
    expect(text(), '停在清单上改不了字').not.toContain('选中变小写')
    ask('composer')
    expect(titles(), '没有单键的地方不画一个空段').toEqual(['⌃ / ⌥ 键'])
  })

  it('待办分清单和看板:各列各能用的,专用的那几行单列一组', () => {
    const groups = (): string[] => [...document.querySelectorAll('.panelhelp__grouptitle')].map((r) => r.textContent ?? '')
    view = 'list'
    render()
    ask('tasks')
    expect(groups()).toContain('只在清单里')
    expect(groups()).not.toContain('只在看板上')
    expect(text()).toContain('筛选')
    expect(text()).not.toContain('挪到前一天')
    view = 'board'
    render()
    ask('tasks')
    expect(groups()).toContain('只在看板上')
    expect(groups()).not.toContain('只在清单里')
    expect(rows().filter((r) => r.includes('挪到前一天'))).toEqual([expect.stringMatching(/^⌥← \/ ⌥→/)])
    expect(text()).not.toContain('筛选')
  })

  it('待办里的输入框:还是待办那一块,多列写字时做得了的那几条', () => {
    expect(ask('tasks-input')).toContain('待办能按什么')
    expect(rows().filter((r) => r.includes('⌥M x u'))).toHaveLength(1)
    expect(text(), '备注里做不了的不列').not.toContain('⌥M x a')
  })

  it('终端:说清楚键都归它自己,而不是「没有专属键位」', () => {
    expect(ask('terminal')).toContain('键都原样交给终端')
    expect(text()).toContain('只留 ⌥M ⌥X ⌥⇧/')
  })

  it('终端:怎么进拷贝模式、进去之后能按什么', () => {
    ask('terminal')
    expect(rows()[0]).toBe('⌥M c t终端拷贝模式')
    expect(rows()).toContain('⌃N下一行')
    expect(rows()).toContain('q退出,不复制')
  })

  it('哪块区域都不在:照旧给出去处', () => {
    expect(ask('nowhere')).toContain('没有专属键位')
  })
})

describe('命令键照实际绑定画', () => {
  it('没有直接键的画前缀路径,用户改过的照改过的画;两样都没有的不列', () => {
    kbRef.current = { ...kbRef.current, 'cycle-mode': '' }
    ask('composer')
    expect(rows()).toContain('⌃X ⌃X跳到另一头')
    expect(text(), '没绑键的列了出来').not.toContain('换模式')
    render({ leaderKeys: { 'exchange-point-and-mark': 'z' } })
    expect(rows()).toContain('⌥M z跳到另一头')
    render({ leaderKeys: null })
    expect(text(), '前缀键关着还教人按前缀').not.toContain('⌃X')
  })
})

describe('★ 只有正说着的那块面板走了才跟着收', () => {
  it('焦点挪开、别的面板变动都不收;它自己卸载了才收', () => {
    ask('tasks')
    document.getElementById('composer')!.focus()
    const other = createRoot(host.appendChild(document.createElement('div')))
    act(() => other.render(<Panel layer="history" />))
    act(() => other.unmount())
    expect(text(), '被误收了').toContain('待办能按什么')
    render({ tasks: false })
    expect(text()).toBe('')
  })
})

describe('★ q 关掉这块说明', () => {
  const q = (init: KeyboardEventInit = {}): KeyboardEvent => {
    const e = new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true, ...init })
    act(() => void document.activeElement!.dispatchEvent(e))
    return e
  }
  it('只关说明,底下那块面板收不到这一记(不然一记 q 关两层)', () => {
    const leave = vi.fn()
    host.addEventListener('keydown', leave)
    ask('tasks')
    q()
    expect(text()).toBe('')
    expect(leave).not.toHaveBeenCalled()
    q()
    expect(leave, '说明关了,q 就该归面板').toHaveBeenCalledTimes(1)
  })

  it('从输入框里打开的也一样:q 不会打进字里;组字中的、带修饰键的不抢', () => {
    ask('composer')
    q({ isComposing: true })
    q({ metaKey: true })
    expect(text()).not.toBe('')
    expect(q().defaultPrevented, 'q 打进输入框里了').toBe(true)
    expect(text()).toBe('')
  })

  it('开着的时候又叫出 M-x:那儿的 q 是在打字', () => {
    ask('tasks')
    document.getElementById('code')!.focus()
    expect(q().defaultPrevented).toBe(false)
    expect(text()).not.toBe('')
  })
})

describe('长了能滚、能过滤', () => {
  const press = (init: KeyboardEventInit): boolean => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    act(() => void document.activeElement!.dispatchEvent(e))
    return e.defaultPrevented
  }
  const box = (): HTMLElement => document.querySelector<HTMLElement>('.panelhelp')!
  const find = (): HTMLInputElement => document.querySelector<HTMLInputElement>('.panelhelp__find')!
  const type = (v: string): void =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(find(), v)
      find().dispatchEvent(new Event('input', { bubbles: true }))
    })

  it('空格 / ⌃V / ⌃N 滚的是这一块,底下那块收不到,字也打不进去', () => {
    const under = vi.fn()
    host.addEventListener('keydown', under)
    ask('code')
    let last = 0
    for (const k of [{ key: ' ', code: 'Space' }, { key: 'v', ctrlKey: true }, { key: 'n', ctrlKey: true }, { key: 'ArrowDown' }]) {
      expect(press(k), k.key).toBe(true)
      expect(box().scrollTop, k.key).toBeGreaterThan(last)
      last = box().scrollTop
    }
    press({ key: 'v', code: 'KeyV', altKey: true })
    press({ key: 'p', ctrlKey: true })
    expect(box().scrollTop).toBeLessThan(last)
    expect(under).not.toHaveBeenCalled()
  })

  it('/ 进过滤框,认名字、拼音、命令 id 和键;打 q 是打字;关掉之后焦点回到来的地方', () => {
    ask('code')
    expect(press({ key: '/', code: 'Slash' })).toBe(true)
    expect(document.activeElement).toBe(find())
    expect(press({ key: 'q' }), 'q 在过滤框里是一个字').toBe(false)
    expect(press({ key: ' ', code: 'Space' })).toBe(false)
    for (const q of ['保存', 'baocun', 'save-file', '⌃x ⌃s']) {
      type(q)
      expect(rows(), q).toContain('⌘S保存 ⌥M f s、⌃X ⌃S、⌃X s')
      expect(rows().length, q).toBeLessThan(5)
    }
    type('没有这个')
    expect(text()).toContain('没找到「没有这个」')
    act(() => openHelp())
    expect(find().value, '在过滤框里再按一次 ⌥M h m,打的字还在').toBe('没有这个')
    act(() => document.querySelector('.panelhelp__scrim')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    expect(document.activeElement).toBe(document.getElementById('code'))
    ask('code')
    expect(find().value, '下回打开从头来').toBe('')
  })
})

describe('★ 「这记键是什么」问单键,答的也是焦点那一块', () => {
  const answer = (id: string, sig: string): string => {
    document.getElementById(id)!.focus()
    render({ ask: sig })
    return document.querySelector('.descr')!.textContent ?? ''
  }

  it('待办里的 d 是切到日视图,不是文件树的「删除」', () => {
    expect(answer('tasks', 'd')).toContain('切到日视图')
    expect(answer('filetree', 'd')).toContain('删除')
  })

  it('输入框里的 d 就是没绑', () => {
    expect(answer('composer', 'd')).toContain('没有绑任何命令')
  })
})
