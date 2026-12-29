// @vitest-environment jsdom
//
// 替人往草稿里写字的几处(⌥P / ⌥N 翻旧话、选候选、语音落字、草稿纸工具):⌃/ 撤得回来,
// 之前打的字也还接着撤得到。换掉整份草稿(发送、切对话、进出改写)不在此列。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createRef, useRef, useState, type ComponentProps } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ChatItem, Tab } from './chat-types'

/** 桥:订阅类回一个退订函数,其余一律挂着不回。 */
const bridge = (own: Record<string, unknown> = {}): unknown =>
  new Proxy(own, { get: (t, k) => t[String(k)] ?? (String(k).startsWith('on') ? () => () => {} : () => new Promise(() => {})) })
const saved: string[] = []
const butlerSend = vi.fn()
const butlerInterrupt = vi.fn()
/** 主进程说给助理那一页听的话(⌃C ⌃C、⌃C ⌃K 走到这儿)。 */
let tell: (id: string) => void = () => {}
let agentSays: (ev: unknown, seq: number) => void = () => {}
/** 助理起草好、等人点「发送」的回复。 */
let replyDrafts: unknown[] = []
const tables: Record<string, unknown> = {
  platform: 'darwin',
  fs: bridge({ findFiles: async () => ['src/foo.ts'], findDirs: async () => [] }),
  scratch: bridge({ get: async () => ({ text: 'abc', recovered: false }), set: (t: string) => saved.push(t) }),
  butler: bridge({
    history: async () => ({ seq: 0, lines: [] }),
    get: async () => ({ proposals: [], replyDrafts }),
    send: butlerSend,
    interrupt: butlerInterrupt
  }),
  agent: bridge({ onEvent: (cb: typeof agentSays) => ((agentSays = cb), () => {}) }),
  shortcuts: bridge({ onLocalCommand: (cb: typeof tell) => ((tell = cb), () => void (tell = () => {})) })
}
const group = bridge()
;(window as unknown as { api: unknown }).api = new Proxy({}, { get: (_t, k) => tables[String(k)] ?? group })
Element.prototype.scrollIntoView = () => {}
Element.prototype.animate = (() => ({ cancel() {}, currentTime: 0 })) as never
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as never

/** 麦克风 jsdom 里没有:拿住「识别完了」那个回调,替它说话。 */
let speak: (text: string) => void = () => {}
vi.mock('./useVoiceInput', () => ({
  WARN_AFTER_SEC: 50,
  useVoiceInput: (onText: (t: string) => void) => {
    speak = onText
    return { phase: 'idle', error: null, supported: true, level: 0, seconds: 0, canRetry: false, start() {}, stop() {}, cancel() {}, retry() {}, clearError() {} }
  }
}))

/** 秘书看板上那排快捷按钮是抽签露面的:只留「先开个头、等你补」的那种。 */
vi.mock('./butler-chips', async (load) => {
  const real = await load<typeof import('./butler-chips')>()
  return { ...real, pickChips: (pool: import('./butler-chips').ChipDef[]) => pool.filter((c) => c.kind === 'fill') }
})

const { Composer } = await import('./chat-views')
const { DEFAULT_HARNESS_CAPS } = await import('./harness-caps')
const { defaultKeybindings } = await import('../../shared/keybind-defaults')
const { currentMessage, resetEcho } = await import('./echo')
const { useVoiceControl } = await import('./voice-control')
const { ScratchPad } = await import('./scratch')
const { ButlerHub } = await import('./butler-hub')
const { runEmacsInField } = await import('./emacs-keys')
const { argPending, resetPrefixArg } = await import('./prefix-arg')
const { Minibuffer, readString } = await import('./minibuffer')
const { fireCancel } = await import('./cancel-stack')

let host: HTMLDivElement
let root: Root
const send = vi.fn()

beforeEach(() => {
  resetEcho()
  resetPrefixArg()
  send.mockClear()
  butlerSend.mockClear()
  butlerInterrupt.mockClear()
  replyDrafts = []
  saved.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const settle = (ms = 0): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, ms))))
/** 照浏览器的样子把一段字打进光标处(派的 input 带 inputType,撤销环才认得是人打的)。 */
function type(ta: HTMLTextAreaElement, text: string): void {
  act(() => {
    const at = ta.selectionStart
    ta.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, inputType: 'insertText', data: text }))
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, ta.value.slice(0, at) + text + ta.value.slice(ta.selectionEnd))
    ta.setSelectionRange(at + text.length, at + text.length)
    ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
  })
}
/** 按一记键;回来的是「有人接住了吗」。 */
function press(ta: HTMLTextAreaElement, code: string, init: KeyboardEventInit = {}): boolean {
  let went = true
  act(() => {
    went = ta.dispatchEvent(new KeyboardEvent('keydown', { code, key: code.replace('Key', '').toLowerCase(), bubbles: true, cancelable: true, ...init }))
  })
  return !went
}
const older = (ta: HTMLTextAreaElement, init: KeyboardEventInit = {}): boolean => press(ta, 'KeyP', { key: 'π', altKey: true, ...init })
/** mac 上 ⌥N 是死键。 */
const newer = (ta: HTMLTextAreaElement): boolean => press(ta, 'KeyN', { key: 'Dead', altKey: true, keyCode: 229 })
const undo = (ta: HTMLTextAreaElement): boolean => press(ta, 'Slash', { key: '/', ctrlKey: true })

const me = (text: string, i: number): ChatItem => ({ id: i, kind: 'user', text })
const tab = (id: string, ...said: string[]): Tab =>
  ({ id, projectId: 'p', title: null, items: said.map(me), perms: [], asks: [], running: false, model: '', effort: 'high', mode: 'edit', usage: null, startedAt: null, commands: [{ name: 'compact', description: 'x', argumentHint: '' }] }) as unknown as Tab

function composer(over: Partial<ComponentProps<typeof Composer>> = {}): void {
  const props: ComponentProps<typeof Composer> = {
    tab: tab('t1', '一', '二', '三'),
    projectId: 'p',
    active: true,
    models: [{ id: '', name: 'Default', desc: '' }],
    kbNow: defaultKeybindings('darwin'),
    isMac: true,
    planWaiting: false,
    permWaiting: false,
    askWaiting: false,
    pendingKey: '',
    editingUuid: null,
    voiceButton: null,
    voiceBanner: null,
    api: new Proxy({} as ComponentProps<typeof Composer>['api'], { get: (_t, k) => (k === 'send' ? send : () => {}) }),
    inputRef: createRef(),
    setValueSink: { current: () => {} },
    attachSink: { current: () => {} },
    swoopSink: { current: () => {} },
    mentionOpenRef: { current: false },
    carryFocusRef: { current: false },
    draftsRef: { current: new Map() } as never,
    engineCaps: DEFAULT_HARNESS_CAPS,
    ...over
  }
  act(() => root.render(<Composer key="c" {...props} />))
}
const box = (): HTMLTextAreaElement => host.querySelector('textarea.chat__input')!
const menu = (): string => [...host.querySelectorAll('.mention__menu')].map((e) => e.textContent).join()

describe('输入框:翻发过的话', () => {
  it('★ ⌥P 往上、⌥N 往下,最底下是没发出去的草稿;⌃/ 一步一步撤回来,连草稿那几个字也撤得到', () => {
    composer()
    type(box(), '写了一半')
    expect(older(box())).toBe(true)
    expect(box().value).toBe('三')
    older(box())
    expect([box().value, box().selectionStart]).toEqual(['二', 1])
    expect(newer(box())).toBe(true)
    newer(box())
    expect(box().value).toBe('写了一半')
    newer(box())
    expect([box().value, currentMessage()]).toEqual(['写了一半', '已经是草稿了'])
    for (const want of ['三', '二', '三', '写了一半', '']) {
      undo(box())
      expect(box().value).toBe(want)
    }
  })

  it('★ 发出去就从头翻起,上一轮改过的格子不留', () => {
    composer()
    type(box(), '草稿')
    older(box())
    older(box())
    type(box(), '改')
    expect(box().value).toBe('二改')
    press(box(), 'Enter', { key: 'Enter' })
    expect(send).toHaveBeenCalledWith('二改', [], [])
    expect(box().value).toBe('')
    composer({ tab: tab('t1', '一', '二', '三', '二改') })
    older(box())
    expect(box().value).toBe('二改')
    older(box())
    older(box())
    expect(box().value).toBe('二')
  })

  it('★ 翻的途中对话变长:「下一条」不错位;切走再回来从头翻', () => {
    composer()
    older(box())
    composer({ tab: tab('t1', '一', '二', '三', '四', '五') })
    older(box())
    expect(box().value).toBe('二')
    composer({ active: false })
    composer({ tab: tab('t1', '一', '二', '三', '四', '五') })
    older(box())
    expect(box().value).toBe('五')
  })

  it('★ 正在改写一条旧消息:不翻,说一句', () => {
    composer({ editingUuid: 'u1' })
    type(box(), '原文')
    expect(older(box())).toBe(true)
    expect([box().value, currentMessage()]).toEqual(['原文', '正在改写这条旧消息,翻不了发过的话'])
  })

  it('★ 改写旧消息时 ⌃U ⌥P:数字参数一起收掉,接着打的数字不会被吃', () => {
    composer({ editingUuid: 'u1' })
    press(box(), 'KeyU', { key: 'u', ctrlKey: true })
    expect(argPending()).toBe(true)
    older(box())
    expect(argPending()).toBe(false)
  })

  it('⌃U 2 ⌥P:一次翻两格', () => {
    composer()
    press(box(), 'KeyU', { key: 'u', ctrlKey: true })
    press(box(), 'Digit2', { key: '2' })
    older(box())
    expect([box().value, argPending()]).toEqual(['二', false])
  })

  // echo.ts 的「下一记命令擦掉」不认死键(它也算单按修饰键),⌥N 得自己擦。
  it('★ 顶上说完「没有更早的了」,⌥N 一挪走那句就收掉', async () => {
    composer()
    for (let i = 0; i < 4; i++) older(box())
    expect([box().value, currentMessage()]).toEqual(['一', '没有更早的了'])
    await settle(5)
    newer(box())
    expect([box().value, currentMessage()]).toEqual(['二', ''])
  })

  it('组字中的 ⌥P 归输入法', () => {
    composer()
    older(box(), { isComposing: true })
    expect([box().value, currentMessage()]).toEqual(['', ''])
  })

  it('★ 候选菜单开着时不接', async () => {
    composer()
    type(box(), '/comp')
    await settle()
    expect(menu()).toContain('compact')
    older(box())
    expect(box().value).toBe('/comp')
  })

  it('★ 翻出来的旧话正好是 `/compact`:不弹菜单,下一记照样翻', async () => {
    composer({ tab: tab('t1', '一', '/compact') })
    act(() => box().focus())
    older(box())
    // 松手那一下 React 会补一记 onSelect(选区变了),菜单又会被问一次。
    act(() => void box().dispatchEvent(new KeyboardEvent('keyup', { key: 'π', code: 'KeyP', altKey: true, bubbles: true })))
    await settle()
    expect([box().value, menu()]).toEqual(['/compact', ''])
    older(box())
    expect(box().value).toBe('一')
  })
})

describe('输入框:选候选', () => {
  it('★ ⌃G 和 Esc 一样把列表收掉,字留着;列表没开时不管它', () => {
    composer()
    const abort = (ta: HTMLTextAreaElement): boolean => press(ta, 'KeyG', { key: 'g', ctrlKey: true })
    box().focus()
    type(box(), '/com')
    expect(menu()).toContain('compact')
    expect(abort(box())).toBe(true)
    expect([box().value, menu(), document.activeElement === box()]).toEqual(['/com', '', true])
    expect(abort(box())).toBe(false)
  })

  it('★ `/` 候选:光标在命令后面、菜单不重开;⌃/ 撤回打的那半截,再撤到更早', async () => {
    composer()
    type(box(), '/comp')
    await settle()
    press(box(), 'Enter', { key: 'Enter' })
    await settle(20)
    expect([box().value, box().selectionStart, menu()]).toEqual(['/compact ', 9, ''])
    undo(box())
    expect(box().value).toBe('/comp')
    undo(box())
    expect(box().value).toBe('')
  })

  it('★ `@` 候选(文件变附件):只抹掉 `@foo`,光标留在原处;⌃/ 撤得回来', async () => {
    composer()
    type(box(), '看  再说')
    box().setSelectionRange(2, 2)
    type(box(), '@foo')
    await settle(200) // findFiles 有防抖
    expect(menu()).toContain('foo.ts')
    press(box(), 'Enter', { key: 'Enter' })
    await settle(20)
    expect([box().value, box().selectionStart, menu()]).toEqual(['看  再说', 2, ''])
    expect(host.textContent).toContain('foo.ts')
    undo(box())
    expect(box().value).toBe('看 @foo 再说')
    undo(box())
    expect(box().value).toBe('看  再说')
  })
})

describe('输入框:存成密钥', () => {
  const TOKEN = `ghp_${'A1b2'.repeat(9)}`
  function paste(ta: HTMLTextAreaElement): void {
    const e = new Event('paste', { bubbles: true, cancelable: true })
    Object.assign(e, { clipboardData: { files: [], getData: () => TOKEN } })
    act(() => void ta.dispatchEvent(e))
  }
  const card = (): HTMLElement | null => document.querySelector('.secret-card')
  const button = (label: string): HTMLButtonElement => [...card()!.querySelectorAll('button')].find((b) => b.textContent?.includes(label))!

  it('★ 按原文粘贴:卡片收掉、焦点和光标回到框里那段后面;⌃/ 撤得回来', async () => {
    composer()
    act(() => box().focus())
    type(box(), '用 来登录')
    box().setSelectionRange(2, 2)
    paste(box())
    expect(card()).toBeTruthy()
    act(() => button('按原文粘贴').click())
    await settle(30)
    expect(card()).toBeNull()
    expect([box().value, box().selectionStart, document.activeElement === box()]).toEqual([`用 ${TOKEN}来登录`, 2 + TOKEN.length, true])
    undo(box())
    expect(box().value).toBe('用 来登录')
    undo(box())
    expect(box().value).toBe('')
  })
})

describe('语音落字', () => {
  it('★ 接在光标处、光标跟到它后面;⌃/ 撤掉这一段,之前打的字还撤得到', () => {
    function Field(): React.JSX.Element {
      const ref = useRef<HTMLTextAreaElement>(null)
      const [v, setV] = useState('')
      useVoiceControl({ variant: 'mic', setValue: setV, inputRef: ref, onNeedSetup: () => {} })
      return <textarea ref={ref} value={v} onChange={(e) => setV(e.target.value)} />
    }
    act(() => root.render(<Field />))
    const ta = host.querySelector('textarea')!
    ta.focus()
    type(ta, '前后')
    ta.setSelectionRange(1, 1)
    act(() => speak('中间'))
    expect(ta.value.replace(/\s/g, '')).toBe('前中间后')
    expect(ta.value.slice(0, ta.selectionStart).trimEnd()).toMatch(/中间$/)
    act(() => void runEmacsInField('undo', ta))
    expect(ta.value).toBe('前后')
    act(() => void runEmacsInField('undo', ta))
    expect(ta.value).toBe('')
  })
})

describe('草稿纸的工具', () => {
  it('★ 换掉选中那段、存进去、留着选中;⌃/ 撤得回原文,再撤到更早', async () => {
    act(() => root.render(<ScratchPad bindings={defaultKeybindings('darwin')} mac onClose={() => {}} />))
    await settle(30)
    const ta = host.querySelector<HTMLTextAreaElement>('.scratch__ta')!
    expect(ta.value).toBe('abc')
    type(ta, ' xyz')
    ta.setSelectionRange(4, 7)
    press(ta, 'KeyK', { key: 'k', metaKey: true })
    const upper = [...document.querySelectorAll<HTMLElement>('.scratch__toolsmenu [data-tool-idx]')].find((b) => b.textContent?.includes('转大写'))!
    act(() => {
      upper.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      upper.click()
    })
    await settle(30)
    expect([ta.value, ta.selectionStart, ta.selectionEnd, saved.at(-1)]).toEqual(['abc XYZ', 4, 7, 'abc XYZ'])
    act(() => void runEmacsInField('undo', ta))
    expect([ta.value, saved.at(-1)]).toEqual(['abc xyz', 'abc xyz'])
    act(() => void runEmacsInField('undo', ta))
    expect(ta.value).toBe('abc')
  })
})

describe('秘书的输入框', () => {
  it('★ ⌥P / ⌥N 翻的是跟秘书说过的话,没得翻时在她自己这块面板里说一句;发出去从头翻起', async () => {
    act(() => root.render(<ButlerHub open leaving={false} selfOpened={false} skinId="selena" hanger={{ style: 'none', anim: 'none' } as never} onClose={() => {}} onOpenSettings={() => {}} />))
    await settle()
    const input = (): HTMLTextAreaElement => host.querySelector<HTMLTextAreaElement>('.butler-drawer__barinput') ?? host.querySelector<HTMLTextAreaElement>('.butler__input')!
    const said = (): string => host.querySelector('.butler-drawer .echobar')?.textContent ?? ''
    older(input())
    expect(said()).toBe('这段对话里还没发过话')
    for (const s of ['早上好', '排一下今天']) {
      type(input(), s)
      press(input(), 'Enter', { key: 'Enter' })
      await settle()
    }
    expect(butlerSend).toHaveBeenCalledTimes(2)
    type(input(), '草稿')
    expect(older(input())).toBe(true)
    expect(input().value).toBe('排一下今天')
    older(input())
    expect(input().value).toBe('早上好')
    newer(input())
    newer(input())
    expect(input().value).toBe('草稿')
    undo(input())
    expect(input().value).toBe('排一下今天')
    older(input(), { isComposing: true })
    expect(input().value).toBe('排一下今天')
    older(input())
    newer(input())
    press(input(), 'Enter', { key: 'Enter' })
    await settle()
    expect(input().value).toBe('')
    older(input())
    expect(input().value).toBe('排一下今天')
  })

  it('★ 点「帮我约个会」顶掉打了一半的话:光标在看得见的那个框里接着补,⌃/ 撤得回来', async () => {
    act(() => root.render(<ButlerHub open leaving={false} selfOpened={false} skinId="selena" hanger={{ style: 'none', anim: 'none' } as never} onClose={() => {}} onOpenSettings={() => {}} />))
    await settle(50) // 打开时补的那次聚焦过去了再点
    const bar = host.querySelector<HTMLTextAreaElement>('.butler-drawer__barinput')!
    type(bar, '写了一半')
    const chip = [...host.querySelectorAll<HTMLElement>('.butler-chip')].find((b) => b.textContent === '帮我约个会')!
    act(() => chip.click())
    await settle()
    expect([bar.value, document.activeElement === bar, bar.selectionStart]).toEqual(['帮我约个会:', true, 6])
    undo(bar)
    expect(bar.value).toBe('写了一半')
    undo(bar)
    expect(bar.value).toBe('')
  })
})

describe('★ 助理这一页接「发送」和「停下回答」(⌃C ⌃C / ⌃C ⌃K)', () => {
  const input = (): HTMLTextAreaElement => host.querySelector<HTMLTextAreaElement>('.butler-drawer__barinput') ?? host.querySelector<HTMLTextAreaElement>('.butler__input')!
  const said = (): string => host.querySelector('.butler-drawer .echobar')?.textContent ?? ''
  const opened = (): boolean => host.querySelector('.butler-drawer')!.classList.contains('is-chat')
  const say = (id: string): Promise<void> => act(async () => tell(id))
  /** 助理在写 / 写完了。 */
  const writes = (running: boolean): Promise<void> =>
    act(async () => agentSays({ kind: 'busy', runId: '__butler__', busy: running }, 1))
  beforeEach(async () => {
    replyDrafts = [{ id: 'd1', chatId: 'c', messageId: 'm', chatName: '小王', quote: '几点', text: '三点', createdAt: '' }]
    act(() => root.render(<><ButlerHub open leaving={false} selfOpened={false} skinId="selena" hanger={{ style: 'none', anim: 'none' } as never} onClose={() => {}} onOpenSettings={() => {}} /><Minibuffer /></>))
    await settle(50) // 打开时补的那次聚焦、读历史都过去了再动手
  })

  it('有字就发出去、清空、摊开对话;和回车是同一回事', async () => {
    type(input(), '早上好')
    await say('send')
    await settle()
    expect(butlerSend.mock.calls.map((c) => c[0])).toEqual(['早上好'])
    expect([input().value, opened()]).toEqual(['', true])
    // 摊开以后换了一个框,照样认得此刻这份草稿。
    type(input(), '再问一句')
    await say('send')
    await settle()
    expect(butlerSend.mock.calls.map((c) => c[0])).toEqual(['早上好', '再问一句'])
    expect(opened(), '有话要发的时候不收起来').toBe(true)
  })

  it('空着就只开合对话,和空着按回车一样;一句空话都不发', async () => {
    await say('send')
    expect(opened()).toBe(true)
    await say('send')
    expect(opened()).toBe(false)
    press(input(), 'Enter', { key: 'Enter' })
    expect(opened()).toBe(true)
    expect(butlerSend).not.toHaveBeenCalled()
  })

  it('助理正在写的时候照样发得出去(排队接着说),不会顺手把它停掉', async () => {
    await writes(true)
    type(input(), '补充一点')
    await say('send')
    expect(butlerSend).toHaveBeenCalledTimes(1)
    expect(butlerInterrupt).not.toHaveBeenCalled()
  })

  it('停下回答:在写就停、说一声;没在写只说一句,什么都不停', async () => {
    await say('stop-answer')
    expect(butlerInterrupt).not.toHaveBeenCalled()
    expect(said()).toBe('助理没有在写的回答')
    await writes(true)
    await say('stop-answer')
    expect(butlerInterrupt).toHaveBeenCalledTimes(1)
    expect(said()).toBe('让助理停下了')
  })

  it('光标在「等你发的回复」那个框里:哪边都不发,说清楚', async () => {
    type(input(), '写了一半')
    const reply = host.querySelector<HTMLTextAreaElement>('[aria-label="回复正文"]')!
    reply.focus()
    await say('send')
    expect(butlerSend).not.toHaveBeenCalled()
    expect([input().value, opened()]).toEqual(['写了一半', false])
    expect(said()).toBe('这条回复要点它旁边的「发送」才发出去')
  })

  it('底栏正问着话:先不发,那句话说在底栏自己那一行;答完再按就发得出去', async () => {
    type(input(), '写了一半')
    let answer: Promise<string | null> = Promise.resolve('')
    await act(async () => void (answer = readString({ prompt: '到哪一行' })))
    await say('send')
    expect(butlerSend).not.toHaveBeenCalled()
    expect([input().value, opened()]).toEqual(['写了一半', false])
    expect(host.querySelector('.minibuf__echo')?.textContent).toBe('[先答完底下这一问,再发送]')
    await act(async () => void fireCancel())
    expect(await answer).toBeNull()
    await say('send')
    expect(butlerSend.mock.calls.map((c) => c[0])).toEqual(['写了一半'])
  })

  it('别的话不归这一页管', async () => {
    type(input(), '写了一半')
    await say('!send')
    await say('kill-line')
    expect([butlerSend.mock.calls.length, input().value, said()]).toEqual([0, '写了一半', ''])
  })
})
