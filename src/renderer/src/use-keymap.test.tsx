// @vitest-environment jsdom
//
// 裸键分发器(./use-keymap.ts)。
//
// 查表那半边归 renderer/emacs/bare-keys.test.ts(纯函数);这里守的是只有真跑一遍 React 才验得到的
// 四件事,而它们**全都是"错了不会报错"的那一类**:
//   ① 输入态让路 —— 漏了就是"某种输入框里打不出某个字母",而且静默;
//   ② 修饰键排除 —— 裸键不认 ⌘/⌃/⌥,否则会把已有的组合键抢走;
//   ③ 接不住就放行 —— 吞掉的表现是哑键(按下去什么都不发生,也没有提示);
//   ④ 注册栈 —— 卸载后不该还留在栈上,否则自省面板会答一块已经不在屏幕上的面板;而答哪一份
//      看**焦点在哪一层**,不看谁最后挂上(文件树一直开着,人却站在输入框里)。
//
// 跟着 which-key.test.tsx 的做法:文件级 jsdom,不引 @testing-library,直接 react-dom/client。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { BareImpls } from './use-keymap'
import type { ConcreteLayerId } from '../../shared/layers'

// ⚠️ 桥必须**先立、再动态 import**(同 emacs-keys.test.tsx / menu-nav.test.tsx 的做法)。
//    2026-09-14 起 use-keymap 会 import emacs-keys → ui-shared,而 ui-shared 在**模块加载
//    时**就读 `window.api.platform`(kbRef 的初值,那是刻意的早爆设计)。静态 import 会被
//    提到文件顶,于是桥还没立就先炸了 —— 这一行不是样板,是那条 import 链的直接代价。
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') }
}

const { currentLayer, liveKeymap, runPanelEdge, shouldYield, useKeymap } = await import('./use-keymap')
const { startLayerReporting } = await import('./layer-report')
const { resetEcho } = await import('./echo')
const { argPending, resetPrefixArg } = await import('./prefix-arg')

// 同 project-toolbar.test.tsx / motion.test.tsx:不设这个,每次 act 都会往 stderr 刷一行警告。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
/** 「焦点在哪一层」由层上报那一份记着(App 启动时挂上),这儿也得挂。 */
let stopReporting: () => void

beforeEach(() => {
  stopReporting = startLayerReporting(vi.fn())
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  stopReporting()
})

/** 挂一块面板:一个带 onKeyDown 的容器 + 里面一个输入框(测让路用),焦点放在容器上。 */
function mount(layer: ConcreteLayerId, impls: BareImpls): void {
  function Panel(): React.JSX.Element {
    const km = useKeymap(layer, impls)
    return (
      <div data-testid="panel" data-focus-region={layer} tabIndex={-1} onKeyDown={km.onKeyDown}>
        <input data-testid="input" />
        <div data-testid="rich" contentEditable suppressContentEditableWarning />
      </div>
    )
  }
  act(() => root.render(<Panel />))
  focus('panel')
}

const focus = (testid: string): void =>
  document.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!.focus()

/** 从某个元素上派发一记按键(冒泡到面板容器)。返回它有没有被 preventDefault。 */
function press(testid: string, key: string, mods: Partial<KeyboardEventInit> = {}): boolean {
  const el = host.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods })
  act(() => {
    el.dispatchEvent(ev)
  })
  return ev.defaultPrevented
}

describe('分发', () => {
  it('裸键落到对应的实现上', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    expect(press('panel', 'n')).toBe(true)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('继承来的键一样好使 —— tasks 自己没登记 n,是从 list 继承的', () => {
    const first = vi.fn()
    mount('tasks', { 'first-row': first })
    expect(press('panel', 'g')).toBe(true)
    expect(first).toHaveBeenCalledTimes(1)
  })

  it('大小写是两记不同的键', () => {
    const first = vi.fn()
    const last = vi.fn()
    mount('tasks', { 'first-row': first, 'last-row': last })
    press('panel', 'g')
    press('panel', 'G')
    expect(first).toHaveBeenCalledTimes(1)
    expect(last).toHaveBeenCalledTimes(1)
  })

  it('没登记的键不管', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    expect(press('panel', 'z')).toBe(false)
    expect(next).not.toHaveBeenCalled()
  })
})

// ── ⌃U:每块列表都一样,由框架接 ─────────────────────────────────────────────
describe('★ ⌃U N 传给那一条', () => {
  beforeEach(() => {
    resetPrefixArg()
    resetEcho()
  })
  const C_U: [string, Partial<KeyboardEventInit>] = ['u', { ctrlKey: true, code: 'KeyU' }]
  const digit = (d: string): boolean => press('panel', d, { code: `Digit${d}` })

  it.each<ConcreteLayerId>(['tasks', 'filetree', 'history', 'butler', 'git'])('%s:⌃U 1 2 n → 走 12 行', (layer) => {
    const next = vi.fn()
    mount(layer, { 'next-row': next })
    expect(press('panel', ...C_U)).toBe(true)
    expect([digit('1'), digit('2')]).toEqual([true, true])
    press('panel', 'n')
    expect(next.mock.calls).toEqual([[12, 12, 'n']])
    expect(argPending()).toBe(false)
  })

  it('没按 ⌃U 是 1,上一条的数字不留给它', () => {
    const next = vi.fn()
    const first = vi.fn()
    mount('tasks', { 'next-row': next, 'first-row': first })
    press('panel', ...C_U)
    press('panel', 'g') // 不认数字的也算用掉
    press('panel', 'n')
    expect(first).toHaveBeenCalledTimes(1)
    expect(next.mock.calls, '没给和给了 1 得分得清').toEqual([[1, null, 'n']])
  })

  it('⌃U 后头的 - 是负号,不当成那块面板的 -', () => {
    const lower = vi.fn()
    const next = vi.fn()
    mount('tasks', { 'priority-down': lower, 'next-row': next })
    press('panel', ...C_U)
    expect(press('panel', '-', { code: 'Minus' })).toBe(true)
    expect(digit('3')).toBe(true)
    press('panel', 'n')
    expect(next.mock.calls).toEqual([[-3, -3, 'n']])
    expect(lower).not.toHaveBeenCalled()
    expect(argPending()).toBe(false)
  })

  it('面板里的输入框不归它', () => {
    mount('tasks', { 'next-row': vi.fn() })
    expect(press('input', ...C_U)).toBe(false)
    expect(argPending()).toBe(false)
  })
})

// ── ① 输入态让路 ────────────────────────────────────────────────────────────
describe('★ 输入态让路', () => {
  it('输入框里按 n 就是打一个 n', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    expect(press('input', 'n'), '在输入框里被吞掉了 —— 那个字母就再也打不出来').toBe(false)
    expect(next).not.toHaveBeenCalled()
  })

  // contenteditable 这一类原先在 tasks.tsx 那段内联 onKeyDown 里是**漏着**的
  // (它只认了 input / textarea)。收进分发器的收益之一就是这种漏只需要补一处。
  it('contenteditable 里同样让路', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    expect(press('rich', 'n')).toBe(false)
    expect(next).not.toHaveBeenCalled()
  })
})

// ── ② 修饰键排除 ────────────────────────────────────────────────────────────
describe('⇧ 按着时 key 不变的那几记', () => {
  it('⇧← 是它自己那一条;⇧Tab 不当成 Tab', () => {
    const earlier = vi.fn()
    const peek = vi.fn()
    mount('tasks', { 'date-earlier': earlier, 'peek-item': peek })
    expect(press('panel', 'ArrowLeft')).toBe(false)
    expect(press('panel', 'ArrowLeft', { shiftKey: true })).toBe(true)
    expect(earlier).toHaveBeenCalledTimes(1)
    expect(press('panel', 'Tab', { shiftKey: true })).toBe(false)
    expect(peek).not.toHaveBeenCalled()
  })
})

describe('★ 裸键不认任何修饰键', () => {
  it('⌘N / ⌃N / ⌥N 都不算「下一行」', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    for (const mods of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      expect(press('panel', 'n', mods)).toBe(false)
    }
    expect(next, '带修饰键的组合被裸键抢走了').not.toHaveBeenCalled()
  })

  // ⇧ 是唯一的例外:字母那几记它已经体现在 e.key 里了(`G` 就是 `G`),方向键的由 bareActionFor 单问。
  // 这条钉住的是"别哪天顺手把 shiftKey 也加进排除列表",那会让 ⇧G 当场失灵。
  it('⇧ 不算修饰键', () => {
    const last = vi.fn()
    mount('tasks', { 'last-row': last })
    expect(press('panel', 'G', { shiftKey: true })).toBe(true)
    expect(last).toHaveBeenCalledTimes(1)
  })
})

describe('⇧ 按着 key 不变的那几个(⇧Tab、⇧空格)', () => {
  it('⇧Tab 与 Tab 是两件事', () => {
    const toggle = vi.fn()
    const all = vi.fn()
    mount('filetree', { 'toggle-row': toggle, 'collapse-all': all })
    expect(press('panel', 'Tab', { shiftKey: true })).toBe(true)
    expect(all).toHaveBeenCalledTimes(1)
    expect(toggle).not.toHaveBeenCalled()
    press('panel', 'Tab')
    expect(toggle).toHaveBeenCalledTimes(1)
  })

  it('没单独登记 ⇧ 那一记的,⇧ 按着照旧算原来那记', () => {
    const clock = vi.fn()
    mount('tasks', { 'toggle-clock': clock })
    expect(press('panel', ' ', { shiftKey: true })).toBe(true)
    expect(clock).toHaveBeenCalledTimes(1)
  })
})

it('组字中的键归输入法 —— 裸键一律不抢', () => {
  const next = vi.fn()
  mount('tasks', { 'next-row': next })
  expect(press('panel', 'n', { isComposing: true })).toBe(false)
  expect(press('panel', 'n', { keyCode: 229 })).toBe(false)
  expect(next).not.toHaveBeenCalled()
})

// ── `M-<` / `M->`:框架统一接住的第二个动作 ──────────────────────────────────
//
// ⚠️ 它**不是**上面那条「裸键不认任何修饰键」的例外 —— 它走的是另一条路,在那道闸之前就
//    自己 return 了。这一组守的是那条路独有的四件事,每一件错了都不报错。
describe('★ M-< / M-> 落到 first-row / last-row', () => {
  /** ⌥⇧, / ⌥⇧. —— 签名靠 `code` 回取(alt/shift 按着时 `key` 是合出来的字形)。 */
  const edge = (dir: 'first' | 'last'): Partial<KeyboardEventInit> => ({
    altKey: true,
    shiftKey: true,
    code: dir === 'first' ? 'Comma' : 'Period'
  })

  // ★ 这条是整组的主断言:`g`/`G` 和 `M-<`/`M->` 是**同一个动作的两条键路**,不是两份
  //   实现。落到两个不同的回调上的话,两条路迟早会漂(而漂了不报错)。
  it('和 g / G 落到同一个实现上', () => {
    const first = vi.fn()
    const last = vi.fn()
    mount('tasks', { 'first-row': first, 'last-row': last })
    expect(press('panel', '<', edge('first'))).toBe(true)
    expect(press('panel', '>', edge('last'))).toBe(true)
    expect(first).toHaveBeenCalledTimes(1)
    expect(last).toHaveBeenCalledTimes(1)
  })

  // 同裸键那条 ★:没实现就放行,不能变成哑键。
  it('面板没实现 first-row 时原样放行', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    expect(press('panel', '<', edge('first'))).toBe(false)
    expect(next).not.toHaveBeenCalled()
  })

  // ★ **层过滤不在这个文件里判** —— `perm` 一个父都不认(LAYER_PARENTS.perm = []),于是
  //   那两条命令的层集(POINT_EDGE_LAYERS)够不着它,`emacsCommandFor` 自己返回 null。
  //   这条钉住的是"别哪天把层判断抄一份进 use-keymap" —— 抄一份就是第二处记账。
  it('够不着的层上不响应 —— 权限卡不是「一串能逐行走的东西」', () => {
    const first = vi.fn()
    mount('perm', { 'first-row': first })
    expect(press('panel', '<', edge('first'))).toBe(false)
    expect(first).not.toHaveBeenCalled()
  })

  // 输入态那道闸对这条路同样管用 —— 它 2026-09-14 提到了两条路之前,就是为了这个。
  it('输入框里让路', () => {
    const first = vi.fn()
    mount('tasks', { 'first-row': first })
    expect(press('input', '<', edge('first'))).toBe(false)
    expect(first).not.toHaveBeenCalled()
  })
})

// M-x、前缀键、宏送来的「到最上面 / 到最下面」没有按键,得由焦点所在那块自己跑 —— 退回
// 「跑在对话里」的话,人站在文档预览里,滚的却是旁边那条对话。
describe('runPanelEdge —— 不是按键来的「到头 / 到尾」', () => {
  it('落到焦点所在那块面板的 first-row / last-row', () => {
    const first = vi.fn()
    const last = vi.fn()
    mount('doc', { 'first-row': first, 'last-row': last })
    expect(runPanelEdge('beginning-of-buffer')).toBe(true)
    expect(runPanelEdge('end-of-buffer')).toBe(true)
    expect(first).toHaveBeenCalledTimes(1)
    expect(last).toHaveBeenCalledTimes(1)
  })

  it('正文(对话记录)不归它 —— 那儿有光标可走', () => {
    const first = vi.fn()
    mount('chat', { 'first-row': first })
    expect(runPanelEdge('beginning-of-buffer')).toBe(false)
    expect(first).not.toHaveBeenCalled()
  })

  it('别的命令不归它', () => {
    mount('tasks', { 'first-row': vi.fn() })
    expect(runPanelEdge('next-line')).toBe(false)
  })
})

// ── ③ 接不住就放行 ──────────────────────────────────────────────────────────
describe('★ 接不住的一律放行,不留哑键', () => {
  it('这块面板没实现这个动作 —— 原样放行', () => {
    mount('tasks', { 'next-row': vi.fn() })
    // `/` 在 list 层登记着,但这块面板没提供实现。
    expect(press('panel', '/'), '表里有、没实现,却被吞掉了 —— 那就是一记哑键').toBe(false)
  })

  it('实现返回 false = 此刻接不住 —— 也放行', () => {
    const open = vi.fn(() => false)
    mount('tasks', { 'open-row': open })
    expect(press('panel', 'Enter')).toBe(false)
    expect(open, '实现还是要被调用的 —— 接不接得住只有它自己知道').toHaveBeenCalledTimes(1)
  })

  it('实现返回 undefined = 接住了', () => {
    mount('tasks', { 'open-row': () => undefined })
    expect(press('panel', 'Enter')).toBe(true)
  })

  it('已经被别人 preventDefault 掉的不抢', () => {
    const next = vi.fn()
    mount('tasks', { 'next-row': next })
    const el = host.querySelector<HTMLElement>('[data-testid="panel"]')!
    const ev = new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true })
    ev.preventDefault()
    act(() => {
      el.dispatchEvent(ev)
    })
    expect(next).not.toHaveBeenCalled()
  })
})

// ── ④ 就近注册栈 ────────────────────────────────────────────────────────────
describe('★ 「此刻能按什么」只报有实现的那些', () => {
  it('没实现的动作不出现在活键表里', () => {
    mount('tasks', { 'next-row': vi.fn(), 'open-row': vi.fn() })
    const live = liveKeymap()!
    expect(live.layer).toBe('tasks')
    const actions = live.rows.map((r) => r.action)
    expect(actions).toContain('next-row')
    expect(actions).toContain('open-row')
    // 这两条在 list 层登记着,但这块面板没提供实现 —— 列出来就是撒谎。
    expect(actions, '列了一条按下去没反应的键').not.toContain('find-in-panel')
    expect(actions, '列了一条按下去没反应的键').not.toContain('prev-row')
  })

  it('卸载之后不再留在栈上', () => {
    mount('tasks', { 'next-row': vi.fn() })
    expect(liveKeymap()).not.toBeNull()
    act(() => root.unmount())
    expect(liveKeymap(), '卸载了还答得出来 —— 自省面板会说一块不在屏幕上的面板').toBeNull()
    // afterEach 会再 unmount 一次,React 对此是幂等的。
    root = createRoot(host)
  })

  it('一个实现都没有的面板不报活键表(而不是报一张空表)', () => {
    mount('tasks', {})
    expect(liveKeymap()).toBeNull()
  })
})

// 真实场景:文件树一直开着(它最后挂上),人站在别处按 ⌥M h m / ⌥M h k。
describe('★ 答的是焦点所在的那一层,不是最后挂上的那块', () => {
  function Screen({ tasks }: { tasks: boolean }): React.JSX.Element {
    return (
      <>
        {tasks && <Panel layer="tasks" />}
        <Panel layer="filetree" />
        <div data-focus-region="composer">
          <textarea data-testid="composer" />
        </div>
        <div data-layer-transparent="">
          <input data-testid="minibuffer" />
        </div>
      </>
    )
  }
  function Panel({ layer }: { layer: ConcreteLayerId }): React.JSX.Element {
    // 两块会做的事不一样:挑错了哪一份,列出来的行就不对。
    const km = useKeymap(layer, layer === 'tasks' ? { 'scope-day': vi.fn() } : { 'next-row': vi.fn() })
    return <div data-testid={layer} data-focus-region={layer} tabIndex={-1} onKeyDown={km.onKeyDown} />
  }
  beforeEach(() => act(() => root.render(<Screen tasks />)))

  it('站在哪块面板里就答哪块', () => {
    const answer = (): unknown[] => [liveKeymap()?.layer, ...(liveKeymap()?.rows ?? []).map((r) => r.action)]
    focus('tasks')
    expect(answer()).toEqual(['tasks', 'scope-day'])
    focus('filetree')
    expect(answer()).toEqual(['filetree', 'next-row'])
  })

  it('输入框里没有单键可答 —— 给 null,不拿文件树顶上', () => {
    focus('composer')
    expect(liveKeymap()).toBeNull()
    expect(currentLayer()).toBe('composer')
  })

  it('底栏、M-x 这类叠上来的浮层不算挪了地方', () => {
    focus('tasks')
    focus('minibuffer')
    expect(liveKeymap()?.layer).toBe('tasks')
  })

  // 焦点离开时去了哪儿,主进程那边(layer-report)是跟着改口的;这儿慢半拍的话,同一刻
  // M-x 列的是全局命令,「这儿能按什么」却还在说待办。
  it('从面板点到空白处、再叫出底栏:答的是空白处,不是更早待过的那块', async () => {
    focus('tasks')
    ;(document.activeElement as HTMLElement).blur()
    await Promise.resolve()
    focus('minibuffer')
    expect(currentLayer()).toBe('global')
  })

  it('点进 html 预览的 iframe(没有 focusin,只有窗口 blur)、再叫出底栏:答的是那份文档', () => {
    focus('tasks')
    const doc = document.createElement('div')
    doc.dataset.focusRegion = 'doc'
    const frame = doc.appendChild(document.createElement('iframe'))
    document.body.append(doc)
    const active = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(frame)
    window.dispatchEvent(new Event('blur'))
    active.mockRestore()
    focus('minibuffer')
    expect(currentLayer()).toBe('doc')
    doc.remove()
  })

  it('原来那块已经不在屏幕上了,就不再答它', () => {
    focus('tasks')
    focus('minibuffer')
    act(() => root.render(<Screen tasks={false} />))
    expect(liveKeymap()).toBeNull()
    expect(currentLayer()).toBe('global')
  })

  it('alive 说的是**这一份**还挂着没有,和焦点去了哪儿无关', () => {
    focus('tasks')
    const km = liveKeymap()!
    focus('composer')
    expect(km.alive()).toBe(true)
    act(() => root.render(<Screen tasks={false} />))
    expect(km.alive()).toBe(false)
  })
})

// ── ⑤ enabled:藏起来的那一份根本不进栈 ─────────────────────────────────────
//
// 真实场景是对话记录:**每个标签都渲染一份** .chat__log,不活跃的用 display:none 藏着。
// 无条件注册的话答的会是最后挂载的那一份 —— 多半是个看不见的标签。
describe('★ enabled=false 的那一份既不进栈也不响应', () => {
  /** 两块同层的面板:一块活跃、一块藏着(后挂载 —— 同一层里正是它会被挑中)。 */
  function mountPair(liveImpls: BareImpls, deadImpls: BareImpls): void {
    function Pair(): React.JSX.Element {
      const live = useKeymap('chat', liveImpls, true)
      const dead = useKeymap('chat', deadImpls, false)
      return (
        <>
          <div data-testid="panel" data-focus-region="chat" tabIndex={-1} onKeyDown={live.onKeyDown} />
          <div data-testid="hidden" onKeyDown={dead.onKeyDown} />
        </>
      )
    }
    act(() => root.render(<Pair />))
    focus('panel')
  }

  it('答的是活跃的那一份,不是后挂载的那份', () => {
    mountPair({ 'next-row': vi.fn() }, { 'find-in-panel': vi.fn() })
    const live = liveKeymap()!
    const actions = live.rows.map((r) => r.action)
    expect(actions).toContain('next-row')
    expect(actions, '答的是藏起来的那个标签').not.toContain('find-in-panel')
  })

  it('藏起来的那一份收到按键也不做事', () => {
    const dead = vi.fn()
    mountPair({}, { 'next-row': dead })
    expect(press('hidden', 'n'), '吞掉了 —— 藏起来的面板不该抢任何一记键').toBe(false)
    expect(dead).not.toHaveBeenCalled()
  })

  it('只有 enabled 的都没了才算没有活键表', () => {
    mountPair({}, { 'next-row': vi.fn() })
    expect(liveKeymap(), '活跃那份一个实现都没有,却报了藏起来那份的表').toBeNull()
  })
})

describe('shouldYield', () => {
  it('三类能打字的地方都认', () => {
    const input = document.createElement('input')
    const area = document.createElement('textarea')
    const plain = document.createElement('div')
    expect(shouldYield(input)).toBe(true)
    expect(shouldYield(area)).toBe(true)
    expect(shouldYield(plain)).toBe(false)
    expect(shouldYield(null)).toBe(false)
  })

  it('勾选框和单选框也让路,除非面板写明这几记它都接了', () => {
    const radio = document.createElement('input')
    radio.type = 'radio'
    expect(shouldYield(radio)).toBe(true)
    radio.setAttribute('data-bare-keys', '')
    expect(shouldYield(radio)).toBe(false)
  })
})
