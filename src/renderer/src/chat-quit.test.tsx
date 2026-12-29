// @vitest-environment jsdom
//
// 对话记录里的 `q`:回**当前这条会话**的输入框。每个标签都渲染着一份输入框,藏着的那几份
// `focus()` 静默无效 —— 拿错了的表现是按了没反应。
// 顺带钉「跳到这一条」(跳书签用的 rowSink)、长对话里的光标命令、空格 ⌫ `<` `>` `w` 这几记单键:
// 同一份时间线、同一套架子。

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const copied: string[] = []
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { readText: () => '', writeText: (t: string) => void copied.push(t) }
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
// jsdom 不做布局,这个方法干脆没有。
Range.prototype.getBoundingClientRect = () => new DOMRect()
Range.prototype.getClientRects = () => [] as unknown as DOMRectList
Element.prototype.scrollIntoView = () => {}
window.matchMedia = ((media: string) => ({
  matches: false,
  media,
  addEventListener: () => {},
  removeEventListener: () => {}
})) as unknown as typeof window.matchMedia

const { ChatTimeline, cursorRow, roundsIn } = await import('./chat-views')
const { clearMark, hasMark, placeAt, pointOf, regionBounds, runPointCommand, setPoint } = await import('./point')
const { currentMessage, resetEcho } = await import('./echo')
const { liveKeymap } = await import('./use-keymap')
const { startLayerReporting } = await import('./layer-report')
const { killText } = await import('./kill-ring')
const { runLocalCommandAtFocus } = await import('./emacs-keys')

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

type Props = React.ComponentProps<typeof ChatTimeline>
/** 每次渲染新的一份:和滚动位置有关的那两件事 App 知道了没有。 */
let app: { onManualJump: Mock<() => void>; onLatest: Mock<() => void> }
function render(items: unknown[], active = true, rowSink: Props['rowSink'] = { current: null }): void {
  const tab = { id: 't1', items, running: false, bgTasks: [] }
  const scroller = { current: host }
  app = { onManualJump: vi.fn(), onLatest: vi.fn(() => void (host.scrollTop = host.scrollHeight)) }
  act(() =>
    root.render(
      <>
        <textarea className="chat__input" />
        <textarea className="chat__input" data-active="true" />
        <ChatTimeline
          tab={tab as unknown as Props['tab']}
          active={active}
          scrollRef={scroller}
          leftAt={{ current: new Map() }} onWindow={() => {}}
          projectDir="/p"
          onEdit={vi.fn()}
          editingId={null}
          onRestore={vi.fn()}
          onPreview={vi.fn()}
          onFork={vi.fn()}
          onForkRewind={vi.fn()}
          onImageClick={vi.fn()}
          onOpenDetail={vi.fn()}
          swoopSink={{ current: () => {} }}
          rowSink={rowSink}
          {...app}
          perms={[]}
          onAnswerPerm={vi.fn()}
          asks={[]}
          onAnswerAsk={vi.fn()}
        />
      </>
    )
  )
}

it('q 回到看得见的那个输入框', () => {
  render([])
  const log = host.querySelector<HTMLElement>('.chat__log')!
  act(() => log.focus())
  expect(document.activeElement).toBe(log)
  act(() => void log.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true })))
  expect(document.activeElement).toBe(host.querySelectorAll('textarea')[1])
})

it('★ 跳到某一条:光标和焦点都过去;还没画出来的、藏着的那几份不认', () => {
  const said = (id: number, text: string): unknown => ({ id, kind: 'user', text })
  const sink: Props['rowSink'] = { current: null }
  render([said(1, '第一句'), said(2, '第二句')], false, sink)
  expect(sink.current).toBeNull()
  render([said(1, '第一句'), said(2, '第二句')], true, sink)
  expect(sink.current?.tab).toBe('t1')
  expect(sink.current?.go({ row: '9', offset: 0 })).toBe(false)
  act(() => void expect(sink.current?.go({ row: '2', offset: 1 })).toBe(true))
  const log = host.querySelector<HTMLElement>('.chat__log')!
  expect(document.activeElement).toBe(log)
  expect(pointOf(log)).toEqual({ row: '2', offset: 1 })
})

// ⌥P / ⌥N(⌃C ⌃P / ⌃C ⌃N)。数到哪一条由 chat-rows.ts 的 promptFrom 定,这儿钉的是接上之后的三件事:
// 光标和焦点真过去了、出发的地方记了一笔、到头那一下说话而且不记。
it('★ 上 / 下一条提问:光标落在它开头,走之前记一笔;到头说一句,不记', () => {
  const user = (id: number, text: string): unknown => ({ id, kind: 'user', text })
  const reply = (id: number, text: string): unknown => ({ id, kind: 'assistant', text })
  const sink: Props['rowSink'] = { current: null }
  render([user(1, '第一问'), reply(2, '第一答'), user(3, '第二问'), reply(4, '第二答')], true, sink)
  const log = host.querySelector<HTMLElement>('.chat__log')!
  const jumps: (string | undefined)[] = []
  const step = (dir: 1 | -1, n = 1): void =>
    act(() => sink.current!.stepPrompt(dir, n, () => jumps.push(pointOf(log)?.row)))
  resetEcho()

  step(-1)
  expect(pointOf(log)).toEqual({ row: '3', offset: 0 })
  expect(document.activeElement).toBe(log)
  step(-1)
  expect(pointOf(log)).toEqual({ row: '1', offset: 0 })
  expect(jumps).toEqual([undefined, '3'])
  expect(currentMessage()).toBe('')

  step(-1)
  expect(currentMessage()).toBe('已经是第一条提问了')
  expect(jumps).toHaveLength(2)
  step(1, 5)
  expect(pointOf(log)).toEqual({ row: '3', offset: 0 })
  step(1)
  expect(currentMessage()).toBe('已经是最后一条提问了')
  expect(jumps).toHaveLength(3)

  act(() => void placeAt(log, { row: '4', offset: 2 }))
  step(-1)
  expect(pointOf(log), '站在回答里往上,先到产生它的那条提问').toEqual({ row: '3', offset: 0 })
})

// 长对话只画眼前那几屏(900 条起)。要去的那条还没画出来时光标也得先记过去 —— 连按两下的第二下
// 是从第一下的目标往上数的,等画出来再记就只走一条。
function longChat(sink?: Props['rowSink']): { log: HTMLElement; drawn: (row: string) => boolean } {
  const items = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, kind: i % 100 ? 'assistant' : 'user', text: `第 ${i + 1} 条` }))
  Object.defineProperty(host, 'clientHeight', { value: 800 })
  // 一条估 80px,条与条之间 8px —— 要和时间线自己估的总高对得上,不然滚到底时它以为还没到底。
  Object.defineProperty(host, 'scrollHeight', { value: 88_000 })
  let top = 0
  Object.defineProperty(host, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      top = Math.min(v, 88_000 - 800)
      host.dispatchEvent(new Event('scroll'))
    }
  })
  render(items, true, sink)
  const log = host.querySelector<HTMLElement>('.chat__log')!
  return { log, drawn: (row) => !!log.querySelector(`[data-row="${row}"]`) }
}
const nextFrame = (): Promise<void> => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())))

it('★ 长对话里连按两下 ⌥P 走两条,画出来之后光标在那儿', async () => {
  const sink: Props['rowSink'] = { current: null }
  const { log, drawn } = longChat(sink)
  expect(drawn('801'), '要去的那条此刻没画').toBe(false)
  act(() => sink.current!.stepPrompt(-1, 1, () => {}))
  act(() => sink.current!.stepPrompt(-1, 1, () => {}))
  expect(pointOf(log)).toEqual({ row: '801', offset: 0 })
  for (let i = 0; i < 10 && !drawn('801'); i++) await nextFrame()
  expect(drawn('801')).toBe(true)
  // 选区只有画出来之后才摆得上,它落在哪一条就是人看见的光标。
  const at = getSelection()?.anchorNode
  expect((at instanceof Element ? at : at?.parentElement)?.closest('[data-row]')?.getAttribute('data-row')).toBe('801')
})

it('★ 长对话里 ⌥> 到最后一条、⌥< 回到第一条,当场就到(下一条命令马上要用这个落点)', () => {
  const { log, drawn } = longChat()
  expect(drawn('1000'), '末尾此刻没画').toBe(false)
  act(() => void runPointCommand('end-of-buffer', log))
  expect(pointOf(log)).toEqual({ row: '1000', offset: '第 1000 条'.length })
  expect(getSelection()?.anchorNode?.textContent).toBe('第 1000 条')
  // 到了末尾就接着跟新内容 —— 和「回到最新」是同一件事,而且是最后一步:前面挪视口那下会让跟随让路。
  expect(app.onLatest).toHaveBeenCalledTimes(1)
  expect(app.onLatest.mock.invocationCallOrder[0]).toBeGreaterThan(app.onManualJump.mock.invocationCallOrder.at(-1)!)

  act(() => void runPointCommand('beginning-of-buffer', log))
  expect(pointOf(log)).toEqual({ row: '1', offset: 0 })
  expect(host.scrollTop).toBe(0)
  expect(drawn('1000')).toBe(false)
  act(() => void runPointCommand('set-mark', log, { n: 4, given: true, bare: true }))
  expect(pointOf(log), '⌃U ⌃⎵ 回得去').toEqual({ row: '1000', offset: '第 1000 条'.length })
})

it('★ 长对话里的 ⌃U 5 ⌥> 和 ⌃U 30 ⌥}:按整条对话数,不是按画出来的那一截', () => {
  const { log } = longChat()
  act(() => void runPointCommand('end-of-buffer', log, { n: 5, given: true, bare: false }))
  expect(pointOf(log)).toEqual({ row: '501', offset: 0 })
  expect(app.onLatest).not.toHaveBeenCalled()
  act(() => {
    for (let i = 0; i < 30; i++) runPointCommand('forward-paragraph', log)
  })
  expect(pointOf(log)).toEqual({ row: '531', offset: 0 })
})

// ⌥M c c / ⌥M c f(App 的 pickAtCursor)的「这一轮」问的是它。真按下去在 e2e 的 RD-*.10 ~ .12。
it('★ 「这一轮」按整条对话算:没画出来的也在里头,提问打头;来了新的当场就有', () => {
  const { log, drawn } = longChat()
  const ends = (): string[] => roundsIn(log).map((r) => `${r[0].id}..${r.at(-1)!.id}`)
  expect(drawn('100'), '第一轮的最后一条此刻没画').toBe(false)
  expect([ends()[0], ends().at(-1), ends().length]).toEqual(['1..100', '901..1000', 10])
  render([{ id: 1, kind: 'assistant', text: '没有提问的开头' }, { id: 2, kind: 'user', text: '一问' }, { id: 3, kind: 'assistant', text: '一答' }])
  expect(ends()).toEqual(['1..1', '2..3'])
})

it('★ 滚轮翻远了、光标那一条已经卸掉:接着按不是没反应', async () => {
  const { log, drawn } = longChat()
  act(() => placeAt(log, { row: '1', offset: 0 }))
  act(() => void (host.scrollTop = 88_000))
  for (let i = 0; i < 10 && drawn('1'); i++) await nextFrame()
  expect(drawn('1')).toBe(false)
  act(() => void expect(runPointCommand('forward-paragraph', log)).toBe(true))
  expect(pointOf(log)).toEqual({ row: '2', offset: 0 })
})

it('★ 刚滚过去、这一截还没画出来(画面晚一帧):光标就在这一截里,接着按当场就走,不用等', () => {
  const { log, drawn } = longChat()
  act(() => setPoint(log, { row: '500', offset: 0 }))
  act(() => void (host.scrollTop = 499 * 88 - 200))
  expect(drawn('500')).toBe(false)
  act(() => void runPointCommand('forward-paragraph', log))
  expect(pointOf(log)).toEqual({ row: '501', offset: 0 })
})

it('★ 正选着时 ⌥>:一路选到末尾;收起选区之后时间线照旧只画眼前', () => {
  const { log, drawn } = longChat()
  act(() => placeAt(log, { row: '1', offset: 2 }))
  runPointCommand('set-mark', log)
  act(() => void runPointCommand('end-of-buffer', log))
  expect(regionBounds(log)).toEqual({ from: { row: '1', offset: 2 }, to: { row: '1000', offset: '第 1000 条'.length } })
  const picked = getSelection()!.toString()
  expect([picked.startsWith('1 条'), picked.includes('第 500 条'), picked.endsWith('第 1000 条')]).toEqual([true, true, true])
  act(() => {
    clearMark(log)
    document.dispatchEvent(new Event('selectionchange'))
  })
  expect([drawn('500'), drawn('1000')]).toEqual([false, true])
})

it('★ 长对话里 ⌥H:连按、⌃U 40 ⌥H 都选得出画好的那一截;真到底了才说没有了', () => {
  const { log, drawn } = longChat()
  const to = (): string | undefined => regionBounds(log)?.to.row
  act(() => placeAt(log, { row: '1', offset: 2 }))
  expect(drawn('41')).toBe(false)
  resetEcho()
  act(() => void runPointCommand('mark-paragraph', log, 40))
  expect([to(), drawn('1'), currentMessage()]).toEqual(['40', true, ''])
  expect(getSelection()!.toString().startsWith('第 1 条')).toBe(true)
  act(() => void runPointCommand('mark-paragraph', log))
  expect(to()).toBe('41')
  act(() => void runPointCommand('mark-paragraph', log, 2000))
  expect([to(), currentMessage()]).toEqual(['1000', ''])
  act(() => void runPointCommand('mark-paragraph', log))
  expect(currentMessage()).toBe('下面没有别的消息了')
})

it('★ 正选着一条一条往下走,标记那一条滚远了被卸掉:选中的那段还在,复制的是整段', async () => {
  const { log, drawn } = longChat()
  act(() => placeAt(log, { row: '1', offset: 2 }))
  runPointCommand('set-mark', log)
  for (let i = 0; i < 8; i++) act(() => void runPointCommand('forward-paragraph', log))
  act(() => void (host.scrollTop = 8 * 88))
  for (let i = 0; i < 10 && drawn('1'); i++) await nextFrame()
  expect([drawn('1'), drawn('9')]).toEqual([false, true])
  act(() => void runPointCommand('forward-paragraph', log))
  const picked = getSelection()!.toString()
  expect([picked.startsWith('1 条'), picked.includes('第 5 条'), picked.endsWith('第 9 条')]).toEqual([true, true, true])
})

describe('对话记录里的单键', () => {
  const user = (id: number, text: string): unknown => ({ id, kind: 'user', text })
  const reply = (id: number, text: string): unknown => ({ id, kind: 'assistant', text })
  const press = (key: string, more: KeyboardEventInit = {}, at: Element = document.activeElement!): boolean => {
    let native = true
    act(() => void (native = at.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }))))
    return !native
  }
  /** jsdom 不做布局:光标那一行假装就在视口里。 */
  const onScreen = (): void => void vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -5, 1, 10))
  const click = (row: string): void => {
    const el = log.querySelector<HTMLElement>(`[data-row="${row}"]`)!
    act(() => {
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      el.focus()
    })
  }
  const walked: string[] = []
  let log: HTMLElement
  beforeEach(() => {
    copied.length = walked.length = 0
    resetEcho()
    Object.defineProperty(host, 'clientHeight', { value: 800 })
    ;(Selection.prototype as unknown as { modify: unknown }).modify = (...a: string[]) => void walked.push(a.join(' '))
    render([user(1, '第一问'), reply(2, '**第一答**'), user(3, '第二问'), reply(4, '第二答')])
    log = host.querySelector<HTMLElement>('.chat__log')!
    act(() => log.focus())
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete (Selection.prototype as unknown as { modify?: unknown }).modify
  })

  it('这几记都列在「这儿能按什么」里,排在最前', () => {
    const stop = startLayerReporting(() => {})
    expect(liveKeymap()?.rows.slice(0, 5).map((r) => r.action)).toEqual([
      'screen-down',
      'screen-up',
      'buffer-start',
      'buffer-end',
      'copy-item'
    ])
    stop()
  })

  it('★ 只是在读:空格往下滚一屏,⇧空格、⌫ 往上;到头了说一声', () => {
    expect(press(' ')).toBe(true)
    expect(host.scrollTop).toBe(752)
    press(' ')
    expect(press(' ', { shiftKey: true })).toBe(true)
    expect(host.scrollTop).toBe(752)
    expect(currentMessage()).toBe('')
    expect(press('Backspace')).toBe(true)
    expect(host.scrollTop).toBe(0)
    vi.spyOn(host, 'scrollTop', 'set').mockImplementation(() => {}) // jsdom 的 scrollTop 没有上下限
    press('Backspace')
    expect(currentMessage()).toBe('已经在开头了')
    press(' ')
    expect(currentMessage()).toBe('已经到底了')
    expect(walked, '没有光标就不凭空落一个').toEqual([])
    expect(pointOf(log)).toBeNull()
  })

  it('★ 光标落下来了:翻屏挪的是光标;正选着就是多选一屏', () => {
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -5 - log.scrollTop, 1, 10))
    act(() => placeAt(log, { row: '2', offset: 0 }))
    press(' ')
    expect(walked[0]).toBe('move forward line')
    log.scrollTop = 0
    runPointCommand('set-mark', log)
    walked.length = 0
    press(' ')
    press('Backspace')
    expect([walked[0], walked.at(-1)]).toEqual(['extend forward line', 'extend backward line'])
    expect(hasMark(log)).toBe(true)
  })

  it('★ 滚轮翻远了、鼠标正拖选着一段:只滚,不把人拽回光标那儿,也不撤掉那段', () => {
    act(() => placeAt(log, { row: '1', offset: 0 }))
    press(' ')
    expect([host.scrollTop, walked.length]).toEqual([752, 0])
    onScreen()
    getSelection()!.selectAllChildren(log.querySelector('[data-row="4"]')!)
    press(' ')
    expect([host.scrollTop, walked.length]).toEqual([1504, 0])
    expect(getSelection()!.toString()).toContain('第二答')
  })

  it('★ < > 到头尾,接着按 n 从那儿数起;正选着就一路选过去', () => {
    onScreen()
    act(() => placeAt(log, { row: '3', offset: 1 }))
    expect(press('<')).toBe(true)
    expect(pointOf(log)).toEqual({ row: '1', offset: 0 })
    press('n')
    expect(document.activeElement?.getAttribute('data-row')).toBe('2')
    press('>')
    expect(pointOf(log)).toEqual({ row: '4', offset: 3 })
    expect(app.onLatest, '到了末尾就接着跟新内容').toHaveBeenCalledTimes(1)
    press('p')
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')

    runPointCommand('set-mark', log)
    press('<')
    expect(regionBounds(log)).toEqual({ from: { row: '1', offset: 0 }, to: { row: '3', offset: 0 } })
  })

  it('★ w 复制光标那一条的原文,说一声;点过别的一条就是那一条;没有光标是最后那条回答', async () => {
    killText('刚在别处剪的') // 不能接到它后面
    press('w')
    expect(currentMessage()).toBe('已复制这一条:第二答')
    act(() => placeAt(log, { row: '2', offset: 1 }))
    press('w')
    expect(currentMessage()).toBe('已复制这一条:**第一答**')
    click('3')
    press('w')
    act(() => log.focus())
    press('w')
    await vi.waitFor(() => expect(copied).toEqual(['刚在别处剪的', '第二答', '**第一答**', '第二问', '**第一答**']))
  })

  it('★ 没有光标、她还在写:w 复制的是写完了的最后那条,不是写到一半的', async () => {
    render([user(1, '一问'), reply(2, '写完了的'), { ...(reply(3, '写到一') as object), streaming: true }])
    act(() => log.focus())
    press('w')
    expect(currentMessage()).toBe('已复制这一条:写完了的')
    await vi.waitFor(() => expect(copied).toEqual(['写完了的']))
    render([user(1, '一问'), { ...(reply(3, '写到一') as object), streaming: true }])
    press('w')
    expect(currentMessage()).toBe('还没有写完的回答可以复制')
  })

  it('★ 点过哪一条,n / p 就从哪一条数起,光标看得见也一样;⌥W 不挪光标,焦点留在那一条上', () => {
    onScreen()
    act(() => placeAt(log, { row: '1', offset: 0 }))
    click('3')
    press('w', { code: 'KeyW', altKey: true })
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')
    press('n')
    expect(document.activeElement?.getAttribute('data-row')).toBe('4')
    press('p')
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')
  })

  it('★ Tab 到了别的一条里的按钮上(或 ⌘J 跳上去):n 从那一条数起,同点过它', () => {
    onScreen()
    act(() => placeAt(log, { row: '1', offset: 0 }))
    act(() => log.querySelector<HTMLElement>('[data-row="2"] button')!.focus())
    press('n')
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')
  })

  it('★ ⌥H / ⌃X h 选的和 w 复制的是同一条:点过第 3 条就选第 3 条;已经在选就接着往下扩', () => {
    const selected = (): [string, string] => {
      const { from, to } = regionBounds(log)!
      return [`${from.row}:${from.offset}`, `${to.row}:${to.offset}`]
    }
    const markThis = (): boolean => press('˙', { code: 'KeyH', altKey: true })
    click('3')
    expect(markThis(), '还没有光标').toBe(true)
    expect(selected()).toEqual(['3:0', '3:3'])

    act(() => {
      clearMark(log)
      placeAt(log, { row: '1', offset: 1 })
    })
    click('3')
    markThis()
    expect(selected(), '光标还在第 1 条').toEqual(['3:0', '3:3'])
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')
    click('1')
    markThis()
    expect(selected(), '正选着:点了别处也只是接着扩').toEqual(['3:0', '4:3'])

    act(() => {
      clearMark(log)
      placeAt(log, { row: '1', offset: 1 })
    })
    click('2')
    act(() => void runLocalCommandAtFocus('mark-whole-buffer', null))
    expect(selected(), '从 M-x 走的同一条').toEqual(['2:0', '2:3'])

    act(() => {
      clearMark(log)
      placeAt(log, { row: '1', offset: 1 })
    })
    click('3')
    act(() => placeAt(log, { row: '4', offset: 0 }))
    markThis()
    expect(selected(), '光标又动过就是光标那条').toEqual(['4:0', '4:3'])
  })

  // ⌥M c c / ⌥M c f(App 的 pickAtCursor)问的是同一个 cursorRow;它们在输入框里、从 M-x 里也按得出。
  it('★ 「这一条」:点过的那条;焦点去了输入框就只认光标;M-x 开着又收了还是那条', () => {
    const input = host.querySelectorAll('textarea')[1]
    expect(cursorRow(log), '哪儿都没停过').toBeNull()
    click('3')
    expect(cursorRow(log), '没有光标,只点过').toBe('3')
    act(() => input.focus())
    expect(cursorRow(log), '去打字了:光标没落下过').toBeNull()

    act(() => placeAt(log, { row: '1', offset: 0 }))
    click('3')
    const mx = document.createElement('div')
    mx.dataset.layerTransparent = ''
    mx.innerHTML = '<input>'
    document.body.append(mx)
    act(() => mx.querySelector('input')!.focus())
    act(() => mx.remove())
    expect(cursorRow(log), 'M-x 收了、焦点还没还回来').toBe('3')

    act(() => input.focus())
    expect(cursorRow(log)).toBe('1')
    click('3')
    act(() => placeAt(log, { row: '2', offset: 0 }))
    expect(cursorRow(log), '光标又动过').toBe('2')
  })

  it('★ 选着字时 w 复制选中的:⌃⎵ 走出来的和鼠标拖出来的都算,复制完收起', async () => {
    act(() => placeAt(log, { row: '1', offset: 1 }))
    runPointCommand('set-mark', log)
    act(() => void runPointCommand('end-of-buffer', log))
    press('w')
    expect(hasMark(log)).toBe(false)
    getSelection()!.selectAllChildren(log.querySelector('[data-row="3"]')!)
    const dragged = getSelection()!.toString()
    press('w')
    expect(getSelection()!.isCollapsed).toBe(true)
    expect(currentMessage()).toBe('已复制选中的:第二问')
    await vi.waitFor(() => expect(copied).toHaveLength(2))
    expect(copied[0].startsWith('一问')).toBe(true)
    expect(copied[0].endsWith('第二答')).toBe(true)
    expect(copied[1]).toBe(dragged)
  })

  it('没有文字的一条:说一声,不碰剪贴板', async () => {
    render([user(1, '')])
    act(() => placeAt(log, { row: '1', offset: 0 }))
    press('w')
    expect(currentMessage()).toBe('这一条没有文字可以复制')
    render([])
    act(() => log.focus())
    press('w')
    expect(currentMessage()).toBe('对话里还没有内容可以复制')
    await new Promise((r) => setTimeout(r))
    expect(copied).toEqual([])
  })

  it('★ 焦点在按钮上,空格是按它;长在对话里的确认卡没接的键不归对话', () => {
    const btn = document.createElement('button')
    log.append(btn)
    btn.focus()
    expect(press(' ')).toBe(false)
    expect(press('w'), '别的几记照旧').toBe(true)
    const card = document.createElement('div')
    card.dataset.focusRegion = 'perm'
    card.tabIndex = -1
    log.append(card)
    card.focus()
    for (const k of [' ', 'Backspace', '<', '>', 'w']) expect(press(k), k).toBe(false)
    expect(host.scrollTop).toBe(0)
    btn.remove()
    card.remove()
  })

  it('★ 光标离开了焦点停着的那一条:焦点收回来(滚远了会被卸掉,焦点掉了下一记就没人接),n 从光标数起', () => {
    onScreen()
    press('g')
    expect(document.activeElement?.getAttribute('data-row')).toBe('1')
    press('}', { code: 'BracketRight', altKey: true, shiftKey: true })
    expect([pointOf(log)?.row, document.activeElement]).toEqual(['2', log])
    press('n')
    expect(document.activeElement?.getAttribute('data-row')).toBe('3')
    press(' ')
    expect(document.activeElement).toBe(log)
    press('n')
    press('v', { code: 'KeyV', ctrlKey: true })
    expect(document.activeElement).toBe(log)
  })
})
