// @vitest-environment jsdom
//
// 输入框里的 mark:什么时候失活、位置怎么跟着字走、历史怎么记、怎么跳回去。
// 环怎么转在 emacs/mark-ring.test.ts;「放了 mark 之后 ⌃F 拉得出选区」在 point.test.ts。

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') }
  }
})
// jsdom 不排版:每行 20 高,量出来的就是「第几行 × 20 − 滚了多少」。
vi.mock('./caret-rect', () => ({
  caretClientRect: (el: HTMLTextAreaElement, at: number) => ({
    x: 0,
    y: (el.value.slice(0, at).split('\n').length - 1) * 20 - el.scrollTop,
    lineHeight: 20
  })
}))

import { currentMessage, resetEcho } from './echo'
import { runEmacsInField, type EmacsAction } from './emacs-keys'
import { NOT_SCROLLED } from './emacs/text-lines'
import { resetKillRing } from './kill-ring'
import { hasTextMark, landField } from './point'
import { pushDigit, pushMinus, pushUniversal, resetPrefixArg } from './prefix-arg'
import { fieldMarks, setFieldMarks } from './text-mark'

let box: HTMLTextAreaElement

/** 按一记绑着 `cmd` 的键;`u` = 前面按的 ⌃U 和数字(`'u'`、`'u-2'`)。 */
async function run(cmd: EmacsAction, u = ''): Promise<void> {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', ctrlKey: true }))
  if (u) pushUniversal()
  for (const c of u.slice(1)) (c === '-' ? pushMinus : pushDigit)(Number(c))
  runEmacsInField(cmd, box)
  await new Promise((r) => setTimeout(r, 0))
}

/** 人打字 / 删字:浏览器先发 beforeinput,改完再发 input。 */
function edit(from: number, to: number, text: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: text || 'Backspace' }))
  box.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true }))
  box.setRangeText(text, from, to, 'end')
  box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: text ? 'insertText' : 'deleteContentBackward' }))
}

const sel = (): [number, number] => [box.selectionStart, box.selectionEnd]
const caret = (at: number): void => box.setSelectionRange(at, at)

beforeEach(() => {
  document.body.innerHTML = ''
  resetPrefixArg()
  resetEcho()
  resetKillRing()
  box = document.body.appendChild(document.createElement('textarea'))
  box.value = 'one two three four'
  box.focus()
  caret(0)
})

describe('什么时候失活(位置都还记着)', () => {
  it.each<[string, () => void | Promise<void>]>([
    ['打字', () => edit(5, 5, 'x')],
    ['删字', () => edit(4, 5, '')],
    ['改字的命令(⌥U)', () => run('upcase-word')],
    ['剪(⌃K)', () => run('kill-line')],
    ['⌥W', () => run('kill-ring-save')],
    ['⌘C', () => void box.dispatchEvent(new Event('copy', { bubbles: true }))],
    ['点鼠标', () => void box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))]
  ])('%s', async (_, act) => {
    await run('set-mark')
    await run('forward-word')
    expect(hasTextMark(box)).toBe(true)
    await act()
    expect(hasTextMark(box)).toBe(false)
    expect(fieldMarks(box).mark).toBe(0)
    // 再移动,不从旧处拉出选区
    caret(4)
    await run('forward-word')
    expect(box.selectionStart).toBe(box.selectionEnd)
  })

  // 选中之后直接打字,字盖掉选区 —— 光标没动过,也得失活。
  it.each<[EmacsAction, number]>([
    ['mark-whole-buffer', 5],
    ['mark-paragraph', 5],
    ['set-mark', 4]
  ])('%s 之后直接打字盖掉:⌥B ⌥F 不从旧处拉', async (cmd, at) => {
    caret(at)
    await run(cmd)
    if (cmd === 'set-mark') await run('forward-word')
    edit(...sel(), 'x y z')
    expect(hasTextMark(box)).toBe(false)
    for (const c of ['backward-word', 'backward-word', 'forward-word'] as const) {
      await run(c)
      expect(box.selectionStart).toBe(box.selectionEnd)
    }
  })

  it('只移动不算', async () => {
    await run('set-mark')
    for (const c of ['forward-word', 'forward-word', 'backward-word'] as const) await run(c)
    expect(hasTextMark(box)).toBe(true)
    expect(sel()).toEqual([0, 4])
  })

  it('别的框里打字不碰这个框', async () => {
    await run('set-mark')
    const other = document.body.appendChild(document.createElement('textarea'))
    other.dispatchEvent(new InputEvent('input', { bubbles: true }))
    other.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(hasTextMark(box)).toBe(true)
  })
})

describe('⌃⎵', () => {
  it('走开过再按 = 在新位置重设;原地连按 = 标记留着、不选了', async () => {
    await run('set-mark')
    await run('forward-word')
    await run('set-mark')
    expect(fieldMarks(box)).toEqual({ mark: 3, active: true, ring: [0] })
    expect(sel()).toEqual([3, 3])
    await run('set-mark')
    expect(fieldMarks(box)).toEqual({ mark: 3, active: false, ring: [0] })
    expect(currentMessage()).not.toBe('')
  })

  // 走开又走回来,光标在同一处 —— 但已经不是「连按」了。真 Emacs:⌃⎵ ⌃F ⌃B ⌃⎵ 是重设。
  it('走开又回到原处再按:是重设,不是撤掉', async () => {
    await run('set-mark')
    await run('end-of-line', 'u1')
    await run('beginning-of-line', 'u1')
    await run('set-mark')
    expect(hasTextMark(box)).toBe(true)
  })

  it('⌃⎵、浏览器自己走的 ⌃F、⌃⎵:也是重设', async () => {
    await run('set-mark')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })) // 没人接,浏览器动的光标
    await run('set-mark')
    expect(hasTextMark(box)).toBe(true)
  })

  it('选着的时候重设:原来那段高亮收掉', async () => {
    caret(4)
    await run('set-mark')
    await run('backward-word')
    await run('set-mark')
    expect(sel()).toEqual([0, 0])
    await run('forward-word')
    expect(sel()).toEqual([0, 3])
  })
})

describe('历史:⌃U ⌃⎵ 依次跳回', () => {
  it('设过的、⌥< ⌥> 和 ⌃Y 之前的位置都在里面', async () => {
    caret(4)
    await run('end-of-buffer') // 记 4
    await run('beginning-of-buffer') // 记 18
    expect(fieldMarks(box)).toEqual({ mark: 18, active: false, ring: [4] })
    await run('set-mark', 'u') // 跳 18
    expect(sel()).toEqual([18, 18])
    await run('set-mark', 'u') // 跳 4
    expect(sel()).toEqual([4, 4])
    await run('set-mark', 'u') // 转回来
    expect(sel()).toEqual([18, 18])
  })

  // 真 Emacs:C-u C-SPC 算另一条命令,紧跟着的 C-SPC 是在落脚处重设,不是「又按了一次」。
  it('跳回去之后马上按 ⌃⎵:在那儿重设', async () => {
    caret(4)
    await run('end-of-buffer')
    await run('beginning-of-buffer')
    await run('set-mark', 'u') // 跳 18
    await run('set-mark')
    expect(fieldMarks(box)).toEqual({ mark: 18, active: true, ring: [4, 18] })
    expect(sel()).toEqual([18, 18])
  })

  it('没设过:光标不动,说一声', async () => {
    caret(4)
    await run('set-mark', 'u')
    expect(sel()).toEqual([4, 4])
    expect(currentMessage()).not.toBe('')
  })

  it('正选着的时候 ⌥> 不另记,选区一直拉到头', async () => {
    caret(4)
    await run('set-mark')
    await run('end-of-buffer')
    expect(fieldMarks(box)).toEqual({ mark: 4, active: true, ring: [] })
    expect(sel()).toEqual([4, 18])
  })

  it('搜索落定:挪了才记;正选着就接着选', async () => {
    landField(box, 8, 2)
    expect(fieldMarks(box)).toEqual({ mark: 2, active: false, ring: [] })
    landField(box, 8, 8)
    expect(fieldMarks(box).ring).toEqual([])
    await run('set-mark')
    landField(box, 13, 8)
    expect(sel()).toEqual([8, 13])
    expect(fieldMarks(box).mark).toBe(8)
  })

  it('打字之后位置跟着平移', async () => {
    caret(8)
    await run('set-mark') // three 的前面
    edit(0, 0, 'zero ')
    await run('set-mark', 'u')
    expect(box.value.slice(box.selectionStart)).toBe('three four')
    edit(0, 9, '')
    caret(0)
    await run('set-mark', 'u')
    expect(box.value.slice(box.selectionStart)).toBe('three four')
  })

  // 发送后清空、换草稿是 React 直接换掉 value,没有事件。上一份里的位置在这一份里什么都不是。
  it('有人从外面换掉了整份字:全部作废', async () => {
    caret(8)
    await run('set-mark')
    box.value = '另一份草稿'
    expect(hasTextMark(box)).toBe(false)
    expect(fieldMarks(box).mark).toBeNull()
  })

  it('换掉之后又打字:一样作废,不会拿旧位置去平移', () => {
    setFieldMarks(box, { mark: 8, active: true, ring: [3] })
    box.value = 'abc'
    edit(3, 3, 'd')
    expect(fieldMarks(box)).toEqual({ mark: null, active: false, ring: [] })
  })
})

describe('⌃X ⌃X', () => {
  it('失活了也换,换完重新选上', async () => {
    caret(4)
    await run('set-mark')
    await run('forward-word')
    edit(7, 7, '!')
    expect(hasTextMark(box)).toBe(false)
    await run('exchange-point-and-mark')
    expect(box.value.slice(...sel())).toBe('two!')
    expect(box.selectionDirection).toBe('backward')
    expect(hasTextMark(box)).toBe(true)
  })

  it('没设过:说一声', async () => {
    await run('exchange-point-and-mark')
    expect(currentMessage()).not.toBe('')
  })
})

// 期望值都是真 Emacs 29.3 跑出来的(同样几条在 scripts/emacs-oracle/cases.mjs 的 un-mark-*)。
describe('剪掉一段再撤销:标记回到剪之前的地方', () => {
  /** 光标从 `at` 起依次跑;`x` = 打一个字。返回撤完的字和标记。 */
  async function after(at: number, steps: string): Promise<[string, number | null]> {
    caret(at)
    for (const s of steps.split(' ')) {
      if (s === 'x') edit(box.selectionStart, box.selectionEnd, 'x')
      else await run(s as EmacsAction)
    }
    return [box.value, fieldMarks(box).mark]
  }
  const CUT = 'set-mark backward-word backward-word kill-region'
  const TEXT = 'one two three four'

  it.each<[string, string]>([
    ['紧接着撤', 'undo'],
    ['重做了再撤', 'undo redo undo'],
    ['剪完打过字', 'x undo undo'],
    ['剪完在原地粘回来过', 'yank undo undo']
  ])('倒着选的,%s:⌃X ⌃X 又选得上那一段', async (_, then) => {
    vi.mocked(window.api.clipboard.readText).mockResolvedValue('two three')
    expect(await after(13, `${CUT} ${then}`)).toEqual([TEXT, 13])
    await run('exchange-point-and-mark')
    expect(box.value.slice(...sel())).toBe('two three')
  })

  it('剪掉的那段把标记和历史一起包在里头:各回各的', async () => {
    caret(4)
    await run('set-mark')
    await run('forward-word')
    await run('set-mark')
    expect(await after(3, 'kill-line')).toEqual(['one', 3])
    await run('undo')
    expect(fieldMarks(box)).toEqual({ mark: 7, active: false, ring: [4] })
  })

  it('剪完标记又设到了别处:撤的时候照常跟着字挪', async () => {
    vi.mocked(window.api.clipboard.readText).mockResolvedValue('two three')
    expect(await after(13, `${CUT} end-of-buffer yank undo undo`)).toEqual([TEXT, 18])
  })

  it('连着退掉的几个字是一步撤:标记回到第一记之前的地方,重做了再撤也一样', async () => {
    caret(13)
    await run('set-mark')
    for (const at of [13, 12, 11]) edit(at - 1, at, '')
    expect([box.value, fieldMarks(box).mark]).toEqual(['one two th four', 10])
    await run('undo')
    expect([box.value, fieldMarks(box).mark]).toEqual([TEXT, 13])
    await run('redo')
    await run('undo')
    expect([box.value, fieldMarks(box).mark]).toEqual([TEXT, 13])
  })

  it('剪完打一个字又退掉,再一路撤回去:还认得出剪的那一刀', async () => {
    expect(await after(13, `${CUT} x`)).toEqual(['one x four', 4])
    edit(4, 5, '')
    for (let i = 0; i < 3; i++) await run('undo')
    expect([box.value, fieldMarks(box).mark]).toEqual([TEXT, 13])
  })

  it('剪完又退掉二十个字,撤两步:剪的那一刀还记着', async () => {
    box.value = 'x'.repeat(20) + TEXT
    expect(await after(33, CUT)).toEqual(['x'.repeat(20) + 'one  four', 24])
    for (let at = 24; at > 4; at--) edit(at - 1, at, '')
    await run('undo')
    expect(await after(24, 'undo')).toEqual(['x'.repeat(20) + TEXT, 33])
  })

  it('剪完又设了一个新标记:历史里被挤到一起的那几个照样各回各的', async () => {
    expect(await after(7, `set-mark forward-word ${CUT} beginning-of-buffer undo`)).toEqual([TEXT, 13])
    expect(fieldMarks(box).ring).toEqual([4, 7])
  })

  it('没撤,只是把一样的字粘了回来:标记留在粘的那段前面', async () => {
    vi.mocked(window.api.clipboard.readText).mockResolvedValue('two three')
    expect(await after(13, `${CUT} yank`)).toEqual([TEXT, 4])
  })
})

describe('⌃Y 和 mark', () => {
  beforeEach(() => vi.mocked(window.api.clipboard.readText).mockResolvedValue('NEW '))

  it('粘完 ⌃X ⌃X 就选中刚粘的那段', async () => {
    caret(4)
    await run('yank')
    expect(sel()).toEqual([8, 8])
    expect(hasTextMark(box)).toBe(false)
    await run('exchange-point-and-mark')
    expect(box.value.slice(...sel())).toBe('NEW ')
  })

  it('裸 ⌃U ⌃Y:光标留在前面,mark 在后面', async () => {
    caret(4)
    await run('yank', 'u')
    expect(box.value).toBe('one NEW two three four')
    expect(sel()).toEqual([4, 4])
    expect(fieldMarks(box).mark).toBe(8)
  })
})

describe('⌃L', () => {
  beforeEach(() => {
    box.value = Array.from({ length: 50 }, (_, i) => `${i}`).join('\n')
    Object.defineProperty(box, 'clientHeight', { value: 100 })
    Object.defineProperty(box, 'scrollHeight', { value: 1000 })
    caret(box.value.indexOf('\n20\n') + 1) // 第 20 行,离开头 400
  })

  it('连按:居中 → 顶 → 底 → 居中', async () => {
    const tops: number[] = []
    for (let i = 0; i < 4; i++) {
      await run('recenter')
      tops.push(box.scrollTop)
    }
    expect(tops).toEqual([360, 400, 320, 360])
  })

  it('中间隔着别的键:从居中重新开始', async () => {
    await run('recenter')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await run('recenter')
    expect(box.scrollTop).toBe(360)
  })

  it('本来就在正中:说一声没滚', async () => {
    box.scrollTop = 360
    await run('recenter')
    expect([box.scrollTop, currentMessage()]).toEqual([360, NOT_SCROLLED])
  })

  it('⌃U n ⌃L:放到第 n 行', async () => {
    await run('recenter', 'u0')
    expect(box.scrollTop).toBe(400)
    await run('recenter', 'u2')
    expect(box.scrollTop).toBe(360)
    await run('recenter', 'u-1')
    expect(box.scrollTop).toBe(320)
  })

  it('跳回标记时把它带进眼前', async () => {
    await run('set-mark')
    await run('beginning-of-buffer', 'u') // 裸 ⌃U:只去开头,不记
    expect(box.scrollTop, 'jsdom 不把它夹在 0 以上').toBeLessThanOrEqual(0)
    await run('set-mark', 'u')
    expect(box.scrollTop).toBeGreaterThan(300)
  })
})
