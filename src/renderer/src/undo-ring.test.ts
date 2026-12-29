// @vitest-environment jsdom
//
// 撤销环在渲染层这一半的闸:改字命令和打字进的是不是同一条环、哪些字合成一步、
// 外部写值之后会不会撤回到别人的草稿上。
//
// ⚠️ 改字命令一律从 `replaceIn` / `runEmacsInField` 进,不直接调 `checkpointBeforeEdit`:
// 真正的调用方都是那么碰到这个环的,绕过去就测不出"钩子有没有接上"。
//
// ⚠️ jsdom 不会自己派 beforeinput,也不会因为按键改值。下面 `edit` / `compose` 那几个
// 助手造的事件次序是在真 Electron(44.12.2)里录下来的,别按印象改:
//   · 打一个字   keydown → beforeinput → (值变了) → input
//   · execCommand  keydown → input,**没有 beforeinput**(⌃J、Tab 采用灰字走的是这条)
//   · 组字       compositionstart(值还没变)→ beforeinput/input 若干,isComposing=true
//                → compositionend(值已经是最终的,后面不再补 input)
//   · 组字中途代码写值:组字无声收场,**不派 compositionend**
//   · 框里拖着文字挪位置  deleteByDrag 一对 → insertFromDrop 一对,中间没有别的事件

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computeRedo, computeUndo } from './undo-ring'
import { replaceIn, writeValue } from './text-edit'

// emacs-keys 那条 import 链在模块加载时就读 window.api(同 emacs-keys.test.ts)。
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') }
}
const { emacsCommandFor, runEmacsInField } = await import('./emacs-keys')
const { parkDeadKeyComposition } = await import('./alt-glyph-guard')

type Field = HTMLTextAreaElement | HTMLInputElement

beforeEach(() => {
  document.body.innerHTML = ''
})

function ta(value = '', from = value.length, to = from): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.value = value
  document.body.appendChild(el)
  el.setSelectionRange(from, to)
  return el
}

const press = (el: Field, key: string): void => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

/** 浏览器自己改的一次:把 [from, to) 换成 text。 */
function edit(el: Field, inputType: string, from: number, to: number, text: string, isComposing = false): void {
  const init = { inputType, data: text, isComposing, bubbles: true }
  if (inputType !== 'execCommand') el.dispatchEvent(new InputEvent('beforeinput', init))
  el.value = el.value.slice(0, from) + text + el.value.slice(to)
  el.setSelectionRange(from + text.length, from + text.length)
  el.dispatchEvent(new InputEvent('input', { ...init, inputType: inputType === 'execCommand' ? 'insertText' : inputType }))
}

function type(el: Field, text: string): void {
  for (const ch of text) {
    press(el, ch)
    edit(el, ch === '\n' ? 'insertLineBreak' : 'insertText', el.selectionStart!, el.selectionEnd!, ch)
  }
}

function backspace(el: Field, times = 1): void {
  for (let i = 0; i < times; i++) {
    press(el, 'Backspace')
    edit(el, 'deleteContentBackward', el.selectionStart! - 1, el.selectionStart!, '')
  }
}

/** 组一次字:`steps` 是候选一路变过来的样子,最后一个就是上屏的(空串 = 取消)。 */
function compose(el: Field, steps: string[], end = true): void {
  const from = el.selectionStart!
  let to = el.selectionEnd!
  el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  for (const s of steps) {
    edit(el, 'insertCompositionText', from, to, s, true)
    to = from + s.length
  }
  if (end) el.dispatchEvent(new CompositionEvent('compositionend', { data: steps[steps.length - 1], bubbles: true }))
}

/** ⌃/ 和 ⌃⇧/ 的真身:走 emacs-keys,值真的写回框里。返回写回之后的值。 */
const undo = (el: Field): string => (runEmacsInField('undo', el), el.value)
const redo = (el: Field): string => (runEmacsInField('redo', el), el.value)

describe('replaceIn 之后 computeUndo 能恢复原状', () => {
  it('★ 什么都没改过的字段:没有环,computeUndo 给 null', () => {
    const el = ta('abc', 1)
    expect(computeUndo(el)).toBeNull()
  })

  it('调过一次 replaceIn:computeUndo 恢复成改之前的值 + 光标', () => {
    const el = ta('abc', 1)
    replaceIn(el, 1, 2, 'XY') // 'aXYc',光标停在 3(from + insert.length)
    expect(el.value).toBe('aXYc')
    const snap = computeUndo(el)
    expect(snap).not.toBeNull()
    expect(snap!.value).toBe('abc')
    expect(snap!.selectionStart).toBe(1) // 改之前光标在 1,不是 replaceIn 落点那个 3
    expect(snap!.selectionEnd).toBe(1)
  })

  it('连着调三次 replaceIn:能一步步撤回三次改动之前的样子,一次只记一步', () => {
    const el = ta('abc', 0)
    replaceIn(el, 0, 0, 'X') // 'Xabc'
    replaceIn(el, 1, 1, 'Y') // 'XYabc'
    replaceIn(el, 2, 2, 'Z') // 'XYZabc'
    expect(el.value).toBe('XYZabc')
    expect(undo(el)).toBe('XYabc')
    expect(undo(el)).toBe('Xabc')
    expect(undo(el)).toBe('abc')
    // ★ 走到这儿就是头了:replaceIn / 撤销自己派的那记 input 没有被当成打字又记一遍。
    expect(computeUndo(el)).toBeNull()
  })

  it('undo 之后 redo 能走回撤销之前那个状态', () => {
    const el = ta('abc', 1)
    replaceIn(el, 1, 2, 'XY')
    const undone = computeUndo(el)!
    writeValue(el, undone.value, undone.selectionStart, undone.selectionEnd)
    const redone = computeRedo(el)
    expect(redone).not.toBeNull()
    expect(redone!.value).toBe('aXYc')
  })

  it('两个字段各有各的环', () => {
    const a = ta('AAA', 0)
    const b = ta('BBB', 0)
    replaceIn(a, 0, 1, 'X')
    expect(computeUndo(b)).toBeNull() // b 没被 replaceIn 过
    expect(computeUndo(a)).not.toBeNull()
  })
})

describe('打字和改字命令是同一条历史', () => {
  it('★ ⌃K → 打字 → ⌃/ 只撤打的字,再一记才撤 ⌃K', async () => {
    const el = ta('one two', 0)
    runEmacsInField('kill-line', el)
    await Promise.resolve()
    expect(el.value).toBe('')
    type(el, '后面写的')
    expect(undo(el)).toBe('')
    expect(undo(el)).toBe('one two')
    expect(el.selectionStart).toBe(0)
    expect(computeUndo(el)).toBeNull()
  })

  it('只打过字也撤得回来', () => {
    const el = ta()
    type(el, 'abc')
    expect(undo(el)).toBe('')
  })

  it('撤销 → 重做 → 原样,光标也一样', () => {
    const el = ta('头', 1)
    type(el, 'abc')
    replaceIn(el, 0, 1, '')
    type(el, 'XY')
    const end = { value: el.value, at: el.selectionStart }
    undo(el)
    undo(el)
    expect(undo(el)).toBe('头')
    expect(el.selectionStart).toBe(1)
    redo(el)
    redo(el)
    expect(redo(el)).toBe(end.value)
    expect(el.selectionStart).toBe(end.at)
    expect(computeRedo(el)).toBeNull()
  })

  it('撤销之后接着打字:重做链作废', () => {
    const el = ta()
    type(el, 'abc')
    undo(el)
    type(el, 'z')
    expect(redo(el)).toBe('z')
    expect(undo(el)).toBe('')
  })
})

describe('连打合成一步 —— 照 Emacs 的 20 个字一步', () => {
  it('★ 打 25 个字是两步', () => {
    const el = ta()
    type(el, 'abcdefghijklmnopqrstuvwxy')
    expect(undo(el)).toBe('abcdefghijklmnopqrst')
    expect(undo(el)).toBe('')
    expect(computeUndo(el)).toBeNull()
  })

  it('连删也合,20 个一步;打和删之间断开', () => {
    const el = ta('0123456789012345678901234') // 25 个
    backspace(el, 22)
    type(el, 'ab')
    expect(undo(el)).toBe('012')
    expect(undo(el)).toBe('01234')
    expect(undo(el)).toBe('0123456789012345678901234')
  })

  it('往后删(Delete)同样合,但不和 ⌫ 合', () => {
    const el = ta('abcdef', 3)
    backspace(el, 2) // 'adef'
    for (let i = 0; i < 2; i++) {
      press(el, 'Delete')
      el.setSelectionRange(1, 1)
      edit(el, 'deleteContentForward', 1, 2, '')
    }
    expect(el.value).toBe('af')
    expect(undo(el)).toBe('adef')
    expect(undo(el)).toBe('abcdef')
    expect(el.selectionStart).toBe(3)
  })

  it('换行自己一步', () => {
    const el = ta()
    type(el, 'ab\ncd')
    expect(undo(el)).toBe('ab\n')
    expect(undo(el)).toBe('ab')
    expect(undo(el)).toBe('')
  })

  it('粘贴自己一步,前后的字不和它合', () => {
    const el = ta()
    type(el, 'ab')
    edit(el, 'insertFromPaste', 2, 2, 'P')
    type(el, 'cd')
    expect(undo(el)).toBe('abP')
    expect(undo(el)).toBe('ab')
    expect(undo(el)).toBe('')
  })

  it('在框里拖着一段文字挪位置(一删一插两记 input)是一步,前后的字不和它合', () => {
    const el = ta()
    type(el, 'ab cd')
    edit(el, 'deleteByDrag', 0, 3, '') // 'cd'
    edit(el, 'insertFromDrop', 2, 2, 'ab ')
    type(el, '!')
    expect(el.value).toBe('cdab !')
    expect(undo(el)).toBe('cdab ')
    expect(undo(el)).toBe('ab cd')
    expect(undo(el)).toBe('')
  })

  it('一次进来好几个字(不经组字的输入法、文本替换)自己一步', () => {
    const el = ta()
    type(el, 'a')
    edit(el, 'insertText', 1, 1, '你好')
    type(el, 'b')
    expect(undo(el)).toBe('a你好')
    expect(undo(el)).toBe('a')
  })

  it('光标跳走再打是新的一步;光标回到各步动手之前的地方', () => {
    const el = ta()
    type(el, 'abc')
    el.setSelectionRange(0, 0)
    type(el, 'X')
    expect(undo(el)).toBe('abc')
    expect(el.selectionStart).toBe(0)
    expect(undo(el)).toBe('')
  })

  it('选中一段直接打:换掉它的那个字和后面接着打的算一步', () => {
    const el = ta('old text', 0, 3)
    type(el, 'new')
    expect(undo(el)).toBe('old text')
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 3])
  })

  it('中间跑过一条 emacs 命令就断开,哪怕光标没动', () => {
    const el = ta()
    type(el, 'ab')
    runEmacsInField('set-mark', el)
    runEmacsInField('set-mark', el)
    type(el, 'cd')
    expect(undo(el)).toBe('ab')
  })

  it('失焦断开', () => {
    const el = ta()
    type(el, 'ab')
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    type(el, 'cd')
    expect(undo(el)).toBe('ab')
  })
})

describe('中文组字', () => {
  it('★ 一次组字一步,撤完不留拼音;连着几次各自一步,也不和前后的单字合', () => {
    const el = ta()
    type(el, 'a')
    compose(el, ['n', 'ni', 'ni h', '你好'])
    compose(el, ['s', '世界'])
    type(el, 'b')
    expect(undo(el)).toBe('a你好世界')
    expect(undo(el)).toBe('a你好')
    expect(undo(el)).toBe('a')
    expect(undo(el)).toBe('')
  })

  it('取消掉的组字不留下一步空撤销', () => {
    const el = ta()
    type(el, 'a')
    compose(el, ['ni', ''])
    expect(undo(el)).toBe('')
  })

  it('组字中途按了 emacs 键(在候选里走一步的 ⌃N):归输入法,这次组字仍是一步', () => {
    const el = ta()
    type(el, 'a')
    compose(el, ['n', 'ni'], false)
    const e = new KeyboardEvent('keydown', { key: 'n', code: 'KeyN', ctrlKey: true, isComposing: true, bubbles: true })
    el.dispatchEvent(e)
    // 和各个输入框的 onKeyDown 同一句:认出来才跑。
    const cmd = emacsCommandFor(e, 'composer')
    if (cmd) runEmacsInField(cmd, el)
    edit(el, 'insertCompositionText', 1, 3, 'ni h', true)
    edit(el, 'insertCompositionText', 1, 5, '你好', true)
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '你好', bubbles: true }))
    expect(undo(el)).toBe('a')
    expect(undo(el)).toBe('')
  })

  it('组字中途被代码改了值(没有 compositionend):按外部写值算,不把旧草稿带回来', () => {
    const el = ta()
    type(el, '旧草稿')
    compose(el, ['ni'], false)
    el.value = '新草稿'
    type(el, 'x')
    expect(undo(el)).toBe('新草稿')
    expect(computeUndo(el)).toBeNull()
  })
})

describe('外部写值(发送清空、换草稿)', () => {
  it('★ 换了一份草稿之后 ⌃/ 不带回旧的', () => {
    const el = ta()
    type(el, '上一段对话的草稿')
    replaceIn(el, 0, 1, '')
    el.value = '这一段对话的草稿'
    expect(undo(el)).toBe('这一段对话的草稿')
    type(el, '!')
    expect(undo(el)).toBe('这一段对话的草稿')
    expect(computeUndo(el)).toBeNull()
  })

  it('发送清空之后也一样,重做同理', () => {
    const el = ta()
    type(el, 'abc')
    undo(el)
    type(el, '发出去的话')
    press(el, 'Enter')
    el.value = ''
    expect(undo(el)).toBe('')
    expect(redo(el)).toBe('')
  })

  it('换了草稿之后用鼠标粘贴(一记键都没按过):一样不带回旧的', () => {
    const el = ta()
    type(el, '旧草稿')
    el.value = '新草稿'
    edit(el, 'insertFromPaste', 3, 3, '粘进来的')
    expect(undo(el)).toBe('新草稿')
    expect(computeUndo(el)).toBeNull()
  })

  it('清空之后直接 ⌃Y:只撤得回清空后的样子', () => {
    const el = ta()
    type(el, '发出去的话')
    el.value = ''
    replaceIn(el, 0, 0, '粘进来的')
    expect(undo(el)).toBe('')
    expect(computeUndo(el)).toBeNull()
  })
})

describe('浏览器自己改的别的几样', () => {
  it('★ execCommand 插的字没有 beforeinput,一样撤得回来', () => {
    const el = ta()
    type(el, 'ab')
    press(el, 'j')
    edit(el, 'execCommand', 2, 2, '\n')
    type(el, 'c')
    expect(undo(el)).toBe('ab\n')
    expect(undo(el)).toBe('ab')
    expect(undo(el)).toBe('')
  })

  it('进框之后第一记就是 execCommand(恢复回来的草稿上按 ⌃J):撤得回那份草稿', () => {
    const el = ta('草稿')
    press(el, 'j')
    edit(el, 'execCommand', 2, 2, '\n')
    expect(undo(el)).toBe('草稿')
  })

  it('★ 撤、重做都停在改动那儿,不停在按之前光标待的地方', () => {
    const el = ta()
    type(el, 'one two')
    el.setSelectionRange(3, 3)
    type(el, '!')
    el.setSelectionRange(0, 0)
    expect([undo(el), el.selectionStart]).toEqual(['one two', 3])
    el.setSelectionRange(0, 0)
    expect([redo(el), el.selectionStart]).toEqual(['one! two', 4])
    replaceIn(el, 5, 8, 'TWO')
    el.setSelectionRange(0, 0)
    expect([undo(el), el.selectionStart]).toEqual(['one! two', 4])
    expect([redo(el), el.selectionStart]).toEqual(['one! TWO', 8])
  })

  it('beforeinput 被人拦下(值没变):不留一步空撤销', () => {
    const el = ta()
    type(el, 'a')
    el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertFromPaste', bubbles: true, cancelable: true }))
    expect(undo(el)).toBe('')
    expect(computeUndo(el)).toBeNull()
  })
})

describe('mac 的 ⌥U 是死键:命令跑的那一下框正临时只读着(alt-glyph-guard)', () => {
  it('★ 照样记一步,之前的历史也还在', () => {
    vi.useFakeTimers()
    try {
      const el = ta()
      type(el, 'one two')
      el.setSelectionRange(0, 0)
      el.focus()
      expect(parkDeadKeyComposition()).toBe(true)
      expect(el.readOnly).toBe(true)
      runEmacsInField('upcase-word', el)
      expect(el.value).toBe('ONE two')
      vi.runAllTimers()
      expect(el.readOnly).toBe(false)
      expect(undo(el)).toBe('one two')
      expect(undo(el)).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('不记的框', () => {
  it('★ 密码框:打字不记,改字命令也不记', () => {
    const el = document.createElement('input')
    el.type = 'password'
    document.body.appendChild(el)
    type(el, 'secret')
    replaceIn(el, 0, 6, '')
    expect(computeUndo(el)).toBeNull()
  })

  it('单行文本框照记', () => {
    const el = document.createElement('input')
    document.body.appendChild(el)
    type(el, 'abc')
    expect(undo(el)).toBe('')
  })

  it('变成只读之后撤不动它', () => {
    const el = ta()
    type(el, 'abc')
    el.readOnly = true
    expect(undo(el)).toBe('abc')
  })

  it('代码编辑器藏着的那个 textarea 不归这条环', () => {
    const box = document.createElement('div')
    box.className = 'monaco-editor'
    document.body.appendChild(box)
    const el = ta()
    box.appendChild(el)
    type(el, 'abc')
    expect(computeUndo(el)).toBeNull()
  })
})
