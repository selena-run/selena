// @vitest-environment jsdom
//
// ⌥M x 那一组在输入框里:写进去、撤销算几步、「接着按」怎么开头怎么收场、做不了时说什么。
// 改成什么样在 emacs/text-ops.test.ts,和真 Emacs 的对照在 e2e/emacs-oracle-probe.mjs。

import { beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => {
  const bridge = { left: 0, leader: [] as ((s: unknown) => void)[] }
  ;(globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') },
    shortcuts: {
      cancelLeader: () => void bridge.left++,
      onLeader: (f: (s: unknown) => void) => (bridge.leader.push(f), () => {})
    }
  }
  return bridge
})

import { currentMessage, resetEcho } from './echo'
import { runLocalCommandAtFocus } from './emacs-keys'
import type { Given } from './emacs/prefix-arg'
import { resetKillRing, ringSnapshot } from './kill-ring'
import { resetPrefixArg } from './prefix-arg'
import { fieldMarks, setFieldMarks } from './text-mark'

let box: HTMLTextAreaElement | HTMLInputElement

/** `|` 光标,`[` 选区的另一头(像 ⌃⎵ 拉出来的那样,标记激活着)。 */
function put(marked: string, tag: 'textarea' | 'input' = 'textarea'): void {
  document.body.innerHTML = ''
  box = document.body.appendChild(document.createElement(tag))
  const mark = marked.indexOf('[')
  const text = marked.replace('[', '')
  const at = text.indexOf('|')
  box.value = text.replace('|', '')
  box.focus()
  box.setSelectionRange(mark < 0 ? at : Math.min(mark, at), Math.max(mark, at), mark > at ? 'backward' : 'forward')
  if (mark >= 0) setFieldMarks(box, { ...fieldMarks(box), mark, active: true })
}
const shown = (): string => {
  const [a, b] = [box.selectionStart!, box.selectionEnd!]
  const at = box.selectionDirection === 'backward' ? a : b
  const mark = at === a ? b : a
  const marks = [[at, '|'] as const, ...(a === b ? [] : [[mark, '['] as const])].sort((x, y) => y[0] - x[0])
  return marks.reduce((s, [i, ch]) => s.slice(0, i) + ch + s.slice(i), box.value)
}
/** 主进程那条路来的(前缀键、M-x),没有那一记按键。 */
const send = (id: string, given: Given = null): string => runLocalCommandAtFocus(id, given)
/** 页面上按了别的键。 */
const press = (key: string): boolean => box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
/** 主进程说「接着按」收场了。 */
const ended = (): void => bridge.leader.forEach((f) => f(null))
const undo = (): string => send('undo')

beforeEach(() => {
  ended()
  resetPrefixArg()
  resetEcho()
  resetKillRing()
  bridge.left = 0
})

describe('整块挪缩进:连着挪', () => {
  it('⌥M x ⇥ 本身不动字,挪的时候选区一直亮着,从头到尾一步撤销', () => {
    put('[aa\nbb|')
    send('indent-rigidly')
    expect(shown()).toBe('[aa\nbb|')
    send('indent-rigidly-right')
    send('indent-rigidly-right')
    send('indent-rigidly-right-to-tab-stop')
    expect(shown()).toBe('[    aa\n    bb|')
    undo()
    expect(box.value).toBe('aa\nbb')
  })

  it('按了别的键,高亮收起来,那个键照常打进去,不会把选中的盖掉', () => {
    put('[aa\nbb|')
    send('indent-rigidly')
    send('indent-rigidly-right')
    press('x')
    expect(shown()).toBe(' aa\n bb|')
    expect(fieldMarks(box).active).toBe(false)
  })

  it('主进程那边收场了(⌃G、点了别处)也收起来', () => {
    put('[aa\nbb|')
    send('indent-rigidly')
    ended()
    expect(shown()).toBe('aa\nbb|')
  })

  it('收了场之后又挪,是新的一步', () => {
    put('[aa\nbb|')
    send('indent-rigidly')
    send('indent-rigidly-right')
    press('Escape')
    send('indent-rigidly')
    send('indent-rigidly-right')
    undo()
    expect(box.value).toBe(' aa\n bb')
  })

  it('⌃X z 再来一下:高亮虽然收了,挪的还是那一块', () => {
    put('[aa\nbb\ncc|')
    send('indent-rigidly', 2)
    expect(shown()).toBe('  aa\n  bb\n  cc|')
    send('indent-rigidly', 2)
    expect(box.value).toBe('    aa\n    bb\n    cc')
  })

  it('⌃U n 直接挪完,不留在「接着按」里;没得挪的也退出来', () => {
    put('[aa\nbb|')
    send('indent-rigidly', 4)
    expect(box.value).toBe('    aa\n    bb')
    expect(bridge.left).toBe(1)
    put('a|a')
    send('indent-rigidly')
    expect(currentMessage()).toBe('没有选中文字')
    expect(bridge.left).toBe(2)
  })
})

describe('写进去、撤回来', () => {
  it('每一条都是一步撤销', () => {
    for (const [id, text] of [
      ['align', '[a = 1\nlonger = 2|'],
      ['sort-lines-reverse', 'a|\nb\nc'],
      ['string-inflection-camelcase', 'foo_b|ar'],
      ['drag-stuff-down', 'a|a\nbb'],
      ['multi-line', 'f(a, |b)'],
      ['randomize-lines', 'a|\nb\nc']
    ]) {
      put(text)
      const was = box.value
      send(id)
      expect(box.value, id).not.toBe(was)
      undo()
      expect(box.value, id).toBe(was)
    }
  })

  it('挪行、换写法一下一步:撤一次只退一下', () => {
    put('a|a\nbb\ncc')
    send('drag-stuff-down')
    send('drag-stuff-down')
    undo()
    expect(shown()).toBe('bb\na|a\ncc')
  })

  it('旁边是一模一样的行:光标照样走过去,接着按就挪得过去,撤销里不多出一步', () => {
    put('}|\n}\nx')
    send('drag-stuff-down')
    expect(shown()).toBe('}\n}|\nx')
    expect(fieldMarks(box).active).toBe(false)
    send('drag-stuff-down')
    expect(shown()).toBe('}\nx\n}|')
    undo()
    expect(shown()).toBe('}\n}|\nx')
  })

  it('没选中的命令改完不留选区', () => {
    put('[a = 1\nlonger = 2|')
    send('align')
    expect(shown()).toBe('a      = 1\nlonger = 2|')
    expect(fieldMarks(box).active).toBe(false)
  })

  it('选中了挪行,选区跟着,接得着再挪', () => {
    put('[aa|\nbb\ncc')
    send('drag-stuff-down')
    send('drag-stuff-down')
    expect(shown()).toBe('bb\ncc\n[aa|')
  })

  it('换出来的减号是我们写的:接着换还是一整个名字', () => {
    put('foo|Bar')
    send('string-inflection-kebab-case')
    expect(shown()).toBe('foo|-bar')
    send('string-inflection-upcase')
    expect(shown()).toBe('FOO|_BAR')
  })

  it('⌥M x l k 剪到行首缩进后面,进剪切环;接着 ⌥D 的拼在后面(同 Emacs)', () => {
    put('  foo| bar')
    send('kill-word')
    send('kill-back-to-indentation')
    expect(shown()).toBe('  |')
    expect(ringSnapshot().entries).toEqual([' barfoo'])
  })

  it('⌃U ⌥M x l s 是反着排', () => {
    put('a|\nb\nc')
    send('sort-lines', 4)
    expect(box.value).toBe('c\nb\na')
  })
})

describe('做不了就说', () => {
  it('只读的框:一个字不动,说一句,提示面板跟着收', () => {
    put('foo_b|ar')
    box.readOnly = true
    send('string-inflection-camelcase')
    expect(box.value).toBe('foo_bar')
    expect(currentMessage()).toBe('这份内容是只读的,改不了')
    expect(bridge.left).toBe(1)
  })

  it('单行框里放不进换行', () => {
    put('f(a, |b)', 'input')
    send('multi-line')
    expect(box.value).toBe('f(a, b)')
    expect(currentMessage()).toBe('这个框只有一行,放不下')
  })
})
