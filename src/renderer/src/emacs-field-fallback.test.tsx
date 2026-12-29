// @vitest-environment jsdom
//
// 没有自己接 emacs 键的输入框:该接的接住、不归它的放行、已经自己接了的不处理两遍、
// 半路被组件 stopPropagation 拦下的也接得到。
//
// ⚠️ 桥必须先立、再动态 import(ui-shared 加载时就读 window.api.platform)。同 emacs-keys.test.ts。

import { act, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultKeybindings } from '../../shared/store'

;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
  shortcuts: { noteLocalCommand: vi.fn(), onRepeat: () => () => {}, onLeader: () => () => {} }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useFieldFallback } = await import('./emacs-field-fallback')
const { CANCEL_LEVEL, useCancelable } = await import('./cancel-stack')
const { emacsCommandFor, runEmacsInField } = await import('./emacs-keys')
const { hasTextMark } = await import('./point')
const { pushMinus, resetPrefixArg, startCommandArgs } = await import('./prefix-arg')
const { resetKillRing, ringSnapshot } = await import('./kill-ring')
const { currentMessage, resetEcho } = await import('./echo')
const { isearchActive, resetIsearch } = await import('./isearch')
const { kbRef } = await import('./ui-shared')
const { CommentEditor } = await import('./review-ui')
const { AvyJump } = await import('./avy-jump')
const { Helm, openHelm, resetHelm } = await import('./helm')

type Mods = Partial<Record<'ctrl' | 'alt' | 'shift' | 'composing', boolean>>
type Field = HTMLTextAreaElement | HTMLInputElement

let root: Root
let host: HTMLElement

function Harness({ children }: { children?: React.ReactNode }): JSX.Element {
  useFieldFallback()
  return <>{children}</>
}

/** 画出来,焦点放进 `.f`,光标放到 `at`。 */
function mount(node: React.ReactNode, at = 0): Field {
  act(() => root.render(<Harness>{node}</Harness>))
  const el = document.querySelector<Field>('.f')
  if (!el) throw new Error('没有 .f')
  el.focus()
  if (el.selectionStart !== null) el.setSelectionRange(at, at)
  return el
}

/** 按一下,返回有没有被接住。`key` 照 mac 实际给的写(⌥ 按下时是合成字形)。 */
function press(el: Element, key: string, code: string, mods: Mods = {}): boolean {
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    bubbles: true,
    cancelable: true,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    isComposing: !!mods.composing
  })
  act(() => void el.dispatchEvent(e))
  return e.defaultPrevented
}
const ctrl = (el: Element, k: string, mods: Mods = {}): boolean =>
  press(el, k, `Key${k.toUpperCase()}`, { ...mods, ctrl: true })
const alt = (el: Element, glyph: string, code: string, mods: Mods = {}): boolean =>
  press(el, glyph, code, { ...mods, alt: true })

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>'
  host = document.getElementById('root') as HTMLElement
  root = createRoot(host)
  kbRef.current = { ...defaultKeybindings('darwin') }
  resetPrefixArg()
  resetKillRing()
  resetEcho()
})
afterEach(() => act(() => root.unmount()))

describe('多行框', () => {
  const box = <textarea className="f" defaultValue={'hello world\nsecond line'} />

  it('剪、按词走、放 mark、撤销都认', () => {
    const el = mount(box, 0)
    expect(alt(el, 'ƒ', 'KeyF')).toBe(true)
    expect(el.selectionStart).toBe(5)
    expect(ctrl(el, 'k')).toBe(true)
    expect(el.value).toBe('hello\nsecond line')
    expect(ringSnapshot().entries[0]).toBe(' world')
    expect(press(el, '/', 'Slash', { ctrl: true })).toBe(true)
    expect(el.value).toBe('hello world\nsecond line')
    expect(press(el, ' ', 'Space', { ctrl: true })).toBe(true)
    expect(hasTextMark(el)).toBe(true)
  })

  it('⌃U 5 打一个字就是五个', () => {
    const el = mount(box, 0)
    expect(ctrl(el, 'u')).toBe(true)
    expect(press(el, '5', 'Digit5')).toBe(true)
    expect(press(el, 'x', 'KeyX')).toBe(true)
    expect(el.value.slice(0, 7)).toBe('xxxxxhe')
  })

  it('★ ⌃5 打一个字也是五个,后面还能接着打数字', () => {
    const el = mount(box, 0)
    expect(press(el, '5', 'Digit5', { ctrl: true })).toBe(true)
    expect(press(el, 'x', 'KeyX')).toBe(true)
    expect(el.value.slice(0, 7)).toBe('xxxxxhe')
    press(el, '1', 'Digit1', { ctrl: true })
    press(el, '2', 'Digit2')
    press(el, 'y', 'KeyY')
    expect(el.value).toBe(`xxxxx${'y'.repeat(12)}hello world\nsecond line`)
    expect(press(el, '-', 'Minus', { ctrl: true })).toBe(true)
    expect(alt(el, 'ƒ', 'KeyF')).toBe(true)
    expect(el.selectionStart).toBe(0)
  })

  it('没东西可撤就说一句', () => {
    expect(press(mount(box), '/', 'Slash', { ctrl: true })).toBe(true)
    expect(currentMessage()).toContain('撤销')
  })

  it('⌃S 往下、⌃R 往上边打边找;底栏里的多行框不接 —— 找的那句提示会被它盖住', () => {
    const el = mount(box, 0)
    expect(ctrl(el, 's')).toBe(true)
    for (const c of 'sec') press(document.activeElement!, c, `Key${c.toUpperCase()}`)
    expect(currentMessage()).toMatch(/^往下找:sec/)
    expect(press(document.activeElement!, 'Enter', 'Enter')).toBe(true)
    expect([document.activeElement, el.selectionStart, el.value]).toEqual([el, 15, 'hello world\nsecond line'])
    expect(ctrl(el, 'r')).toBe(true)
    expect(currentMessage()).toMatch(/^往上找:/)
    act(() => resetIsearch())

    const inBar = mount(<div data-layer-transparent="">{box}</div>)
    expect(ctrl(inBar, 's')).toBe(false)
    expect(isearchActive()).toBe(false)
  })

  it('给只找整词绑了直接键,没在搜也认', () => {
    kbRef.current['isearch-toggle-word'] = 'ctrl+alt+w'
    expect(ctrl(mount(box), 'w', { alt: true })).toBe(true)
    expect(currentMessage()).toMatch(/^往下找\(整词\):/)
    act(() => resetIsearch())
  })

  // mac 的 ⌥U 是死键:捕获阶段那道闸已经把框临时置成只读,到这儿时它看起来像个只读框。
  it('★ ⌥U(死键)照样改大写', () => {
    const el = mount(box, 0)
    expect(alt(el, 'Dead', 'KeyU')).toBe(true)
    expect(el.value.startsWith('HELLO world')).toBe(true)
  })
})

// 输入框里断行、对调、照字面插的细节对过真 Emacs(scripts/emacs-oracle 的 ol* tx* ts* tp* qi*),这儿看的是
// 按键接没接上、接住没有 —— mac 的文本框自己也认 ⌃O,漏过去就断两行。
describe('★ ⌃O 断开一行,光标不动', () => {
  const box = <textarea className="f" defaultValue={'hello world'} />

  it('只断一行;⌃U 3 断三行;一次撤销退一步', () => {
    const el = mount(box, 5)
    expect(ctrl(el, 'o')).toBe(true)
    expect([el.value, el.selectionStart]).toEqual(['hello\n world', 5])
    ctrl(el, 'u')
    press(el, '3', 'Digit3')
    ctrl(el, 'o')
    expect([el.value, el.selectionStart]).toEqual(['hello\n\n\n\n world', 5])
    press(el, '/', 'Slash', { ctrl: true })
    expect(el.value).toBe('hello\n world')
  })

  it('选着一段也只是断开,不把它换掉', () => {
    const el = mount(box, 0)
    el.setSelectionRange(0, 5)
    ctrl(el, 'o')
    expect(el.value).toBe('hello\n world')
  })

  it('份数是负的:不断,说一声', () => {
    const el = mount(box, 5)
    ctrl(el, 'u')
    pushMinus()
    expect(ctrl(el, 'o')).toBe(true)
    expect([el.value, !!currentMessage()]).toEqual(['hello world', true])
  })

  it('单行框里放不下第二行:说一声,字不动', () => {
    const el = mount(<input className="f" defaultValue="hello" />, 2)
    expect(ctrl(el, 'o')).toBe(true)
    expect([el.value, currentMessage()]).toEqual(['hello', '这个框只有一行,放不下'])
  })
})

describe('★ ⌃⌥T 对调;换不成说一声', () => {
  it('两段括号对调,光标到它们后面', () => {
    const el = mount(<textarea className="f" defaultValue="f(a) [b] c" />, 4)
    expect(press(el, 't', 'KeyT', { ctrl: true, alt: true })).toBe(true)
    expect([el.value, el.selectionStart]).toEqual(['f[b] (a) c', 8])
  })

  it('一头没有东西', () => {
    const el = mount(<textarea className="f" defaultValue="(a)" />, 2)
    expect(press(el, 't', 'KeyT', { ctrl: true, alt: true })).toBe(true)
    expect([el.value, el.selectionStart, currentMessage()]).toEqual(['(a)', 2, '光标前后没有两段可以对调'])
  })
})

describe('★ 只读的框:改字的命令说一声改不了,别的归浏览器', () => {
  it.each([<textarea key="1" className="f" readOnly defaultValue="ab cd" />, <input key="2" className="f" readOnly defaultValue="ab cd" />])(
    '%#',
    (node) => {
      const el = mount(node, 2)
      for (const k of ['o', 't', 'q', 'd']) {
        resetEcho()
        expect(ctrl(el, k), `⌃${k}`).toBe(true)
        expect(currentMessage(), `⌃${k}`).toBe('这份内容是只读的,改不了')
      }
      resetEcho()
      expect(['n', 'e', 'k'].map((k) => ctrl(el, k))).toEqual([false, false, false])
      expect([el.value, currentMessage() || '']).toEqual(['ab cd', ''])
    }
  )

  it('禁用的框什么都不说', () => {
    const el = mount(<textarea className="f" disabled defaultValue="ab" />)
    expect(ctrl(el, 'o')).toBe(false)
    expect(currentMessage() || '').toBe('')
  })
})

describe('方向键和 ⌫ ⌦', () => {
  const steps: string[] = []
  beforeEach(() => {
    steps.length = 0
    startCommandArgs()
    // jsdom 没有 Selection.modify,桩一个记账的。
    ;(window.getSelection() as unknown as { modify: unknown }).modify = (...a: string[]) => void steps.push(a.join(' '))
  })
  afterEach(() => void delete (window.getSelection() as unknown as { modify?: unknown }).modify)
  const box = <textarea className="f" defaultValue={'one two\nthree'} />

  it('平时归浏览器', () => {
    const el = mount(box, 3)
    for (const k of ['ArrowRight', 'ArrowDown', 'Backspace', 'Delete']) expect(press(el, k, k), k).toBe(false)
    expect(steps).toEqual([])
  })

  it('⌃U 3:走三下、删三个字(进剪贴环),下一记又归浏览器', () => {
    const el = mount(box, 3)
    const u3 = (): void => {
      ctrl(el, 'u')
      press(el, '3', 'Digit3')
    }
    u3()
    expect(press(el, 'ArrowDown', 'ArrowDown')).toBe(true)
    expect(steps).toEqual(Array(3).fill('move forward line'))
    expect(press(el, 'ArrowDown', 'ArrowDown')).toBe(false)
    u3()
    expect(press(el, 'Backspace', 'Backspace')).toBe(true)
    expect([el.value, ringSnapshot().entries[0]]).toEqual([' two\nthree', 'one'])
    u3()
    expect(press(el, 'Delete', 'Delete')).toBe(true)
    expect([el.value, ringSnapshot().entries[0]]).toEqual(['o\nthree', 'one tw']) // 连着剪的拼成一条
    ctrl(el, 'u')
    pushMinus()
    expect(press(el, 'ArrowRight', 'ArrowRight')).toBe(true)
    expect(steps.at(-1)).toBe('move backward character')
  })

  it('⌃⎵ 之后:方向键接着选;⌫ 照旧删掉选中的', () => {
    const el = mount(box, 0)
    press(el, ' ', 'Space', { ctrl: true })
    expect(press(el, 'ArrowRight', 'ArrowRight')).toBe(true)
    expect(steps).toEqual(['extend forward character'])
    expect(press(el, 'Backspace', 'Backspace')).toBe(false)
  })

  it('组字中的归输入法', () => {
    const el = mount(box, 0)
    press(el, ' ', 'Space', { ctrl: true })
    expect(press(el, 'ArrowRight', 'ArrowRight', { composing: true })).toBe(false)
    expect(steps).toEqual([])
  })
})

describe('单行框', () => {
  const box = <input className="f" defaultValue="hello world" />

  it('剪、按词删、大写都认', () => {
    const el = mount(box, 0)
    expect(alt(el, '∂', 'KeyD')).toBe(true)
    expect(el.value).toBe(' world')
    expect(ctrl(el, 'k')).toBe(true)
    expect(el.value).toBe('')
  })

  it('★ 上下行、换行、回车、⌃L ⌃G ⌃S ⌃R ⌥R 都留给外面那块', () => {
    const el = mount(box, 3)
    for (const k of ['n', 'p', 'j', 'l', 'g', 's', 'r']) expect(ctrl(el, k), `⌃${k}`).toBe(false)
    expect(press(el, 'Enter', 'Enter')).toBe(false)
    expect(press(el, 'ArrowDown', 'ArrowDown')).toBe(false)
    expect(el.value).toBe('hello world')
  })
})

describe('不归它管的', () => {
  it('密码、数字、邮箱、只读、禁用', () => {
    for (const node of [
      <input key="1" className="f" type="password" defaultValue="abc" />,
      <input key="2" className="f" type="number" defaultValue="12" />,
      <input key="3" className="f" type="email" defaultValue="a@b" />,
      <input key="4" className="f" readOnly defaultValue="abc" />,
      <textarea key="5" className="f" readOnly defaultValue="abc" />,
      <textarea key="6" className="f" disabled defaultValue="abc" />
    ]) {
      const el = mount(node)
      expect(ctrl(el, 'k'), el.outerHTML).toBe(false)
      expect(el.value).not.toBe('')
    }
  })

  it('终端和代码编辑器藏着接键盘的那个 textarea', () => {
    for (const cls of ['xterm', 'monaco-editor']) {
      const el = mount(
        <div className={cls} key={cls}>
          <textarea className="f" defaultValue="abc" />
        </div>
      )
      expect(ctrl(el, 'k'), cls).toBe(false)
      expect(el.value).toBe('abc')
    }
  })

  it('组字中', () => {
    const el = mount(<textarea className="f" defaultValue="abc" />)
    expect(ctrl(el, 'k', { composing: true })).toBe(false)
    expect(el.value).toBe('abc')
  })

  // isearch 落定时焦点已经还给原来的框,这一记却还挂在它那个看不见的 input 上。
  it('焦点已经不在这个框里', () => {
    const el = mount(<input className="f" defaultValue="abc" />)
    el.blur()
    expect(ctrl(el, 'k')).toBe(false)
    expect(el.value).toBe('abc')
  })

  it('外面已经接住的(列表选下一条那类)', () => {
    const el = mount(
      <div onKeyDown={(e) => e.key === 'k' && e.preventDefault()}>
        <input className="f" defaultValue="abc" />
      </div>
    )
    expect(ctrl(el, 'k')).toBe(true)
    expect(el.value).toBe('abc')
  })
})

/** 主输入框、草稿纸那种自己接了键的框。`ran` 数它真的跑成了几次。 */
function selfWired(ran: { n: number }, stop: boolean): (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void {
  return (e) => {
    if (stop) e.stopPropagation()
    const cmd = emacsCommandFor(e.nativeEvent, 'composer')
    if (cmd && runEmacsInField(cmd, e.currentTarget)) {
      ran.n++
      e.preventDefault()
    }
  }
}

describe('自己接了键的框不处理两遍', () => {
  for (const stop of [false, true])
    it(stop ? '还自己 stopPropagation' : '照常冒泡', () => {
      const ran = { n: 0 }
      const el = mount(<textarea className="f" defaultValue={'one two three'} onKeyDown={selfWired(ran, stop)} />, 0)
      expect(alt(el, '∂', 'KeyD')).toBe(true)
      expect(el.value).toBe(' two three')
      expect(ran.n).toBe(1)
      // 它说「不归我」的那几条(没放 mark 的 ⌃F 归浏览器),再问一遍还是同一个答案。
      expect(ctrl(el, 'f')).toBe(false)
      expect(el.value).toBe(' two three')
      expect(ran.n).toBe(1)
    })
})

// helm 的 ⌃W 是另一个意思(取光标处的词,还没做),它自己说了不接 —— 光说不接、不 preventDefault 的话,
// 这儿会替它把前一个词剪掉。
it('★ helm 里没选中的 ⌃W:词还在,环里也没多东西', async () => {
  Element.prototype.scrollIntoView = (): void => {}
  act(() => root.render(<Harness><Helm /></Harness>))
  await act(async () => {
    void openHelm({
      name: '试',
      initial: 'foo bar',
      sources: [{ id: 'one', title: '一', keyOf: (s: string) => s, candidates: () => ['x'], render: (s: string) => ({ main: s }), actions: [{ key: 'a', label: '就它', bulk: false, run: () => {} }] }]
    })
  })
  const el = document.querySelector<HTMLInputElement>('.helm input')!
  el.focus()
  el.setSelectionRange(7, 7)
  ctrl(el, 'w')
  expect(el.value).toBe('foo bar')
  expect(ringSnapshot().entries).toEqual([])
  expect(currentMessage()).toContain('没选中')
  act(() => resetHelm())
})

describe('半路 stopPropagation 的也接得到', () => {
  const stopper = (
    <textarea className="f" defaultValue="hello world" onKeyDown={(e) => e.stopPropagation()} />
  )

  it('长在 #root 里(md 改块)', () => {
    const el = mount(stopper)
    expect(ctrl(el, 'k')).toBe(true)
    expect(el.value).toBe('')
    expect(ctrl(el, 's')).toBe(true)
    act(() => resetIsearch())
  })

  it('portal 到 body、portal 到别的格子', () => {
    const slot = document.body.appendChild(document.createElement('div'))
    for (const to of [document.body, slot]) {
      const el = mount(createPortal(stopper, to, String(to === slot)))
      expect(ctrl(el, 'k')).toBe(true)
      expect(el.value).toBe('')
    }
  })

  it('⌃U 等着的时候,数字和要重复的字也算', () => {
    const el = mount(stopper)
    ctrl(el, 'u')
    expect(press(el, '3', 'Digit3')).toBe(true)
    press(el, 'x', 'KeyX')
    expect(el.value).toBe('xxxhello world')
  })

  it('先 stopPropagation 再 preventDefault 的,仍算它接住了', () => {
    const el = mount(
      <input
        className="f"
        defaultValue="abc"
        onKeyDown={(e) => {
          e.stopPropagation()
          e.preventDefault()
        }}
      />
    )
    ctrl(el, 'k')
    expect(el.value).toBe('abc')
  })

  // 停在半路的键到不了 window,吞字形那道关也得跟着过来。
  it('没人接的 ⌥ 键不往里落字形', () => {
    const el = mount(stopper)
    expect(alt(el, 'π', 'KeyP')).toBe(true)
    expect(alt(el, 'ø', 'KeyO')).toBe(false) // 没绑的照常能打
  })

  it('每一记只接一次', () => {
    const el = mount(stopper)
    alt(el, '∂', 'KeyD')
    expect(el.value).toBe(' world')
    alt(el, '∂', 'KeyD')
    expect(el.value).toBe('')
  })
})

it('★ 弹窗里的框:⌃G / Esc 先撤选中态,再按一次才关弹窗', () => {
  let closed = 0
  function Dialog(): JSX.Element {
    useCancelable(CANCEL_LEVEL.OVERLAY, () => ++closed > 0)
    return <textarea className="f" defaultValue="hello" />
  }
  const el = mount(<Dialog />)
  press(el, ' ', 'Space', { ctrl: true })
  press(el, 'Escape', 'Escape')
  expect([hasTextMark(el), closed]).toEqual([false, 0])
  press(el, 'Escape', 'Escape')
  expect(closed).toBe(1)
})

// 评论框自己登记的取消就是「丢掉草稿」,而且它总比兜底挂得晚 —— 同一档里后挂的先轮到。
it('★ 评论框:⌃⎵ 之后 Esc 只撤选中态,不丢草稿', () => {
  const onCancel = vi.fn()
  const nop = (): void => {}
  act(() => root.render(<Harness>{null}</Harness>))
  act(() =>
    root.render(
      <Harness>
        <CommentEditor value="写了一半" onChange={nop} onSave={nop} onCancel={onCancel} />
      </Harness>
    )
  )
  const el = document.querySelector<HTMLTextAreaElement>('.rvedit__input') as HTMLTextAreaElement
  expect(document.activeElement).toBe(el)
  expect(press(el, ' ', 'Space', { ctrl: true })).toBe(true)
  press(el, 'Escape', 'Escape')
  expect([hasTextMark(el), onCancel.mock.calls.length]).toEqual([false, 0])
  press(el, 'Escape', 'Escape')
  expect(onCancel).toHaveBeenCalledTimes(1)
})

// 跳转标签不拿焦点,盖在手上这个框的上面:先撤 mark 的话它还开着,会把接下来打的字全吃掉。
it('★ 放着 mark 开跳转标签(⌘J):一记 Esc 收的是它', () => {
  const onClose = vi.fn()
  const box = <textarea className="f" defaultValue="hello" />
  const el = mount(<>{box}{null}</>)
  press(el, ' ', 'Space', { ctrl: true })
  mount(<>{box}<AvyJump onClose={onClose} /></>)
  press(el, 'Escape', 'Escape')
  expect([onClose.mock.calls.length, hasTextMark(el)]).toEqual([1, true])
})

it('卸载之后不再接', () => {
  const el = document.body.appendChild(document.createElement('textarea'))
  act(() => root.render(<Harness />))
  el.value = 'abc'
  el.focus()
  el.setSelectionRange(0, 0)
  act(() => root.render(null))
  expect(ctrl(el, 'k')).toBe(false)
  expect(el.value).toBe('abc')
})
