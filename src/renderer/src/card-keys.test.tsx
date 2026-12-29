// @vitest-environment jsdom
//
// 时间线上两张要人回答的卡(提问卡、权限卡)的键盘:什么时候自己拿焦点、拿到之后每一记是什么。
// 前半是全场最要紧的一条 —— 拿早了,人正在敲的下一个字母就成了一次回答。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AgentQuestion, PermissionRequest } from '../../shared/agent'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView = function () {}
const { QuestionCard, PermissionCard, focusCard } = await import('./overlays')
const { currentMessage } = await import('./echo')
const { fireCancel } = await import('./cancel-stack')
const { noteKeystroke, TYPING_PAUSE_MS } = await import('./typing-heartbeat')

let host: HTMLDivElement
let root: Root
let seq = 0
const onAnswer = vi.fn()
const onSkip = vi.fn()

const opts = (...labels: string[]): { label: string; description: string }[] => labels.map((label) => ({ label, description: '' }))
const SINGLE = { question: '基于哪个分支?', header: '分支', multiSelect: false, options: opts('master', '当前分支', '新开一个') }
const MULTI = { question: '顺手做哪些?', header: '附带', multiSelect: true, options: opts('补测试', '改文档') }

function ask(...questions: AgentQuestion['questions']): void {
  const a = { runId: 't', requestId: `ask-${++seq}`, questions } as AgentQuestion
  act(() => root.render(<QuestionCard key={a.requestId} ask={a} onAnswer={onAnswer} onSkip={onSkip} />))
}
function perm(): void {
  const r = {
    runId: 't', requestId: `perm-${++seq}`, tool: 'Bash', title: '运行命令', summary: '跑一条命令', danger: 'normal', technical: 'ls', allowAlways: true
  } as PermissionRequest
  act(() => root.render(<PermissionCard key={r.requestId} req={r} onAnswer={onAnswer} />))
}
/** 按键落在真正有焦点的那个元素上。返回有没有被接住。 */
function press(key: string, init: KeyboardEventInit = {}): boolean {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => void document.activeElement!.dispatchEvent(e))
  return e.defaultPrevented
}
const card = (): HTMLElement => host.querySelector('.perm-card')!
const other = (): HTMLInputElement => host.querySelector('.q-option__input')!
const step = (): string => host.querySelector('.qwiz__step')!.textContent!
/** 焦点落在哪个选项上。 */
const cursor = (): string | null => document.activeElement?.closest('.q-option')?.querySelector('.q-option__label')?.textContent ?? null
const checked = (): string[] => [...host.querySelectorAll('.q-option.is-selected .q-option__label')].map((e) => e.textContent!)

function put(html: string): HTMLElement {
  const box = document.createElement('div')
  box.innerHTML = html
  document.body.append(box)
  const el = box.querySelector<HTMLElement>('[data-at]') ?? (box.firstElementChild as HTMLElement)
  el.focus()
  expect(document.activeElement, '夹具自己没拿到焦点').toBe(el)
  return el
}

beforeEach(() => {
  vi.useFakeTimers()
  noteKeystroke(-Infinity)
  document.body.replaceChildren()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  onAnswer.mockClear()
  onSkip.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('卡到了,什么时候拿焦点', () => {
  it('没在打字就拿:提问卡落在第一个选项上,权限卡落在「允许」上', () => {
    put('<textarea></textarea>') // 空的输入框:焦点停在那儿是常态,不算在打字
    ask(SINGLE)
    expect(cursor()).toBe('master')
    perm()
    expect(document.activeElement?.textContent).toBe('允许')
  })

  it('★ 刚按过键就等着,停手之后才拿;等的时候又按了就接着等', () => {
    const box = put('<textarea></textarea>')
    noteKeystroke()
    ask(SINGLE)
    expect(document.activeElement).toBe(box)
    vi.advanceTimersByTime(TYPING_PAUSE_MS - 1)
    noteKeystroke()
    vi.advanceTimersByTime(TYPING_PAUSE_MS - 1)
    expect(document.activeElement, '手还没停就拿走了').toBe(box)
    vi.advanceTimersByTime(1)
    expect(cursor()).toBe('master')
  })

  it('★ 等的这会儿框里写进了字,就不拿了', () => {
    const box = put('<textarea></textarea>') as HTMLTextAreaElement
    noteKeystroke()
    perm()
    box.value = '再帮我看看'
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(document.activeElement).toBe(box)
  })

  // 这些地方的单键各有各的意思(空格翻屏、n 下一条),接过去就成了「允许」「拒绝」。
  it.each(['chat', 'doc', 'history', 'git', 'filetree', 'notif'])('★ 人在 %s 里:停手多久都不拿', (region) => {
    const at = put(`<div data-focus-region="${region}" tabindex="-1"></div>`)
    perm()
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(document.activeElement).toBe(at)
  })

  it('人在聊天记录里自己去答了一张,紧跟着的下一张照样接过去', () => {
    put('<div data-focus-region="chat" tabindex="-1"></div>')
    perm()
    focusCard(host.querySelector<HTMLElement>('.perm-inline')!)
    press('y')
    perm()
    expect(document.activeElement?.textContent).toBe('允许')
  })

  it('卡答掉了,等着的那一下跟着作废', () => {
    const box = put('<textarea></textarea>')
    noteKeystroke()
    ask(SINGLE)
    act(() => root.render(null))
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(focus, '卡没了还在往它身上送焦点').not.toHaveBeenCalled()
    focus.mockRestore()
    expect(document.activeElement).toBe(box)
  })

  it('★ 在卡上按 y 答掉一张,下一张紧跟着就到:马上接过焦点,不等那一秒 —— 连着批的下一记 y 不能打进输入框', () => {
    const box = put('<textarea></textarea>')
    perm()
    press('y')
    noteKeystroke() // 按键是那个全局监听记的
    perm()
    expect(document.activeElement?.textContent).toBe('允许')
    press('y')
    expect(onAnswer).toHaveBeenCalledTimes(2)
    act(() => root.render(null))
    expect(document.activeElement, '全答完了,焦点回到最初那个地方').toBe(box)
  })

  it('★ 正在上一张卡的框里写字,那张卡在手机上被答掉了:下一张照样等手停,不接着拿', () => {
    const box = put('<textarea></textarea>')
    perm()
    press('e')
    noteKeystroke()
    perm()
    expect(document.activeElement, '下一个字母就成了对这张卡的回答').toBe(box)
    vi.advanceTimersByTime(TYPING_PAUSE_MS)
    expect(document.activeElement?.textContent).toBe('允许')
  })

  it.each([
    ['框里有字', '<textarea>写到一半</textarea>'],
    ['终端', '<div class="xterm"><textarea></textarea></div>'],
    ['代码编辑器', '<div class="monaco-editor"><textarea></textarea></div>'],
    ['设置那族模态', '<div aria-modal="true"><button>x</button></div>'],
    ['M-x', '<div data-layer-transparent=""><input></div>'],
    ['盖在对话上的待办', '<div data-focus-region="tasks"><button>x</button></div>']
  ])('★ 焦点在%s里,两张卡都不拿', (_what, html) => {
    const at = put(html.replace(/<(textarea|button|input)/, '<$1 data-at'))
    ask(SINGLE)
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(document.activeElement).toBe(at)
    perm()
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(document.activeElement).toBe(at)
  })

  it.each([
    ['右侧面板铺满了主区', 'pane--preview is-max'],
    ['文档在全屏看', 'is-docfull']
  ])('★ %s,对话被整个盖住:焦点在哪儿都不拿 —— 不然下一记空格就是一次看不见的「允许」', (_what, cls) => {
    const box = put(`<div><textarea data-at></textarea><section class="${cls}"></section></div>`)
    perm()
    vi.advanceTimersByTime(TYPING_PAUSE_MS * 3)
    expect(document.activeElement).toBe(box)
  })
})

describe('提问卡的单键', () => {
  it('★ n / p / ↓ / ↑ / ⌃N / ⌃P 只挪光标,不等于选了它;到头停住', () => {
    ask(SINGLE)
    for (const [key, to, init] of [
      ['n', '当前分支', {}], ['ArrowDown', '新开一个', {}], ['n', '新开一个', {}],
      ['p', '当前分支', {}], ['ArrowUp', 'master', {}], ['p', 'master', {}],
      ['n', '当前分支', { ctrlKey: true }], ['p', 'master', { ctrlKey: true }]
    ] as const) {
      expect(press(key, init), key).toBe(true)
      expect(cursor(), key).toBe(to)
    }
    expect(checked()).toEqual([])
  })

  it('★ 单选框自带的 ← → 会换一个并选中,这里只当成走一格', () => {
    ask(SINGLE)
    expect(press('ArrowRight')).toBe(true)
    expect([cursor(), checked()]).toEqual(['当前分支', []])
    expect(press('ArrowLeft')).toBe(true)
    expect([cursor(), checked()]).toEqual(['master', []])
  })

  it('★ 数字 = 点那一项:单选接着到下一题,焦点跟过去;最后一题只勾上,⏎ 才交', () => {
    ask(SINGLE, { ...SINGLE, question: '叫什么名字?', options: opts('甲', '乙') })
    press('2')
    expect(step()).toContain('第 2 / 2')
    expect(cursor()).toBe('甲')
    press('2')
    expect(checked()).toEqual(['乙'])
    expect(onAnswer).not.toHaveBeenCalled()
    press('Enter')
    expect(onAnswer).toHaveBeenCalledWith({ '基于哪个分支?': '当前分支', '叫什么名字?': '乙' })
  })

  it('没有那么多选项就说一声', () => {
    ask(SINGLE)
    press('7')
    expect(checked()).toEqual([])
    expect(currentMessage()).toContain('3 个选项')
  })

  it('多选:数字和空格都是勾上 / 取消,留在这一题', () => {
    ask(MULTI, SINGLE)
    press('1')
    press('2')
    expect(checked()).toEqual(['补测试', '改文档'])
    expect(press(' ')).toBe(true)
    expect(checked()).toEqual(['补测试'])
    expect(step()).toContain('第 1 / 2')
  })

  it('空格在单选上只勾不翻;⌫ 回上一题,落回勾过的那一项', () => {
    ask(SINGLE, MULTI)
    press('n')
    press(' ')
    expect([checked(), step()]).toEqual([['当前分支'], expect.stringContaining('第 1 / 2')])
    press('Enter')
    expect(step()).toContain('第 2 / 2')
    press('Backspace')
    expect(step()).toContain('第 1 / 2')
    expect(cursor()).toBe('当前分支')
    press('Backspace')
    expect(currentMessage()).toContain('第一题')
  })

  it('★ 没答就按 ⏎:停在原地说一句,不交空答案', () => {
    ask(SINGLE)
    press('Enter')
    expect(onAnswer).not.toHaveBeenCalled()
    expect(currentMessage()).toContain('还没答')
  })

  it('焦点在按钮上时 ⏎ 和空格是在按它,不当成「下一题」/「勾选」', () => {
    ask(MULTI, SINGLE)
    press('1')
    ;[...host.querySelectorAll('button')].find((b) => b.textContent === '跳过')!.focus()
    expect(press('Enter')).toBe(false)
    expect(press(' ')).toBe(false)
    expect(step()).toContain('第 1 / 2')
  })

  it('★ o 进「其他」;框里字母和数字都是字;Esc 回到选项上,写的字还在', () => {
    ask(SINGLE)
    press('n')
    expect(press('o')).toBe(true)
    expect(document.activeElement).toBe(other())
    for (const k of ['n', '1', ' ', 'Backspace', 'o']) expect(press(k), k).toBe(false)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(other(), '先问一下')
      other().dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => void fireCancel())
    expect(cursor()).toBe('master')
    expect(other().value).toBe('先问一下')
    press('Enter')
    expect(onAnswer).toHaveBeenCalledWith({ '基于哪个分支?': '先问一下' })
  })

  it('没在「其他」里时,Esc 不归这张卡(答不答不能被一记取消定了)', () => {
    ask(SINGLE)
    expect(fireCancel()).toBe(false)
  })

  it('组字中的键不接;接住的键不再往外冒(外面的对话也有 n 和 o)', () => {
    ask(SINGLE)
    expect(press('n', { isComposing: true })).toBe(false)
    const seen = vi.fn()
    host.addEventListener('keydown', seen)
    const outer = vi.fn()
    document.body.addEventListener('keydown', outer)
    press('n')
    document.body.removeEventListener('keydown', outer)
    expect(cursor()).toBe('当前分支')
    expect(outer).not.toHaveBeenCalled()
  })

  it('有数字标着、写着能按什么;「跳过」没有键', () => {
    ask(SINGLE)
    expect([...host.querySelectorAll('.q-option__num')].map((e) => e.textContent)).toEqual(['1', '2', '3'])
    expect(host.querySelector('.perm-card__keys')?.textContent).toContain('1–3')
    for (const k of ['s', 'q', 'x', 'Escape', 'Delete']) press(k)
    expect(onSkip).not.toHaveBeenCalled()
  })
})

describe('权限卡的 e', () => {
  it('★ e 进「告诉 AI 该怎么做」;写完 ⏎ 是带着这句话拒绝;框里 y / n / e 都是字', () => {
    perm()
    expect(press('e')).toBe(true)
    const box = host.querySelector<HTMLInputElement>('.perm-card__custom-input')!
    expect(document.activeElement).toBe(box)
    for (const k of ['y', 'n', 'e']) expect(press(k), k).toBe(false)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, '先备份')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    press('Enter')
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith('deny', '先备份')
  })

  it('★ 框里 Esc 只是退回「允许」上,不算答;卡上别处的 Esc 仍然不归它', () => {
    perm()
    press('e')
    act(() => void fireCancel())
    expect(document.activeElement?.textContent).toBe('允许')
    expect(fireCancel()).toBe(false)
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it('底下写着 e;「免问」那几档没有单键', () => {
    perm()
    expect(card().querySelector('.perm-card__keys')?.textContent).toContain('e 告诉它该怎么做')
    for (const k of ['a', 'A', 'd', 's', '!', 'f', 't']) press(k)
    expect(onAnswer).not.toHaveBeenCalled()
  })
})
