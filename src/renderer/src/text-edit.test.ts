// @vitest-environment jsdom
//
// 改字那一族(⌃D / ⌃T ⌥T / ⌥U ⌥L ⌥C,还有并行、并空白、对调两行、并段)的闸。
//
// 这个文件量的是**变换本身**,而它值得单独有一份闸,理由是这一族的坏法全都"看起来像对的":
// 对调两个词只要边界差一个空格,结果仍然是一句读得通的话;大小写只要少跳一格前导空白,
// 改出来的东西也仍然是个词。这类错误不会抛异常、不会在别处露头,只能逐条按出来。
//
// 三条 ★ 各自守一个具体的坏结果:
//   ① `teh` 打完光标在行尾 —— ⌃T 在这一档要对调**前面两个**字。只做"两侧对调"的话,
//      ⌃T 存在的头号理由当场失效,而它不会有任何报错。
//   ② 光标停在词中间按 ⌥U 只改**到词尾**那一截(驼峰里改后半个词全靠这一条)。
//   ③ 没写 caret 的落点是 `from + insert.length` —— 输入框和 Monaco 两侧共用这一条规则,
//      走散的表现是"同一记键在编辑器里按完光标在别处"。

import { beforeEach, describe, expect, it } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import { hasTextMark, runTextPointCommand } from './point'
import { editPatch, isEditCommand, newlineIndent, replaceIn, runEditCommand, runLineCommand, type FieldEdit } from './text-edit'
import { computeUndo } from './undo-ring'

beforeEach(() => {
  document.body.innerHTML = ''
  resetEcho()
})

function ta(value: string, from: number, to = from): HTMLTextAreaElement {
  const el = document.createElement('textarea')
  el.value = value
  document.body.appendChild(el)
  el.setSelectionRange(from, to)
  return el
}

describe('⌃D 删掉后面一个字', () => {
  it('没选中:删光标后面那个', () => {
    const el = ta('abc', 1)
    expect(runEditCommand('delete-char', el)).toBe(true)
    expect(el.value).toBe('ac')
    expect(el.selectionStart).toBe(1)
  })

  // emacs 的 delete-char 在 region 活着时删的正是那一片 —— 而人此刻眼睛里看到的就是高亮。
  it('有选中:删的是选中那段', () => {
    const el = ta('abcdef', 1, 4)
    runEditCommand('delete-char', el)
    expect(el.value).toBe('aef')
    expect(el.selectionStart).toBe(1)
  })

  // 「没什么可做」和「不归我管」是两件事:到了文末仍然**返回 true**,放行的话这一记会
  // 落回浏览器再删一次(macOS 的文本框自带 ⌃D)。
  it('到了文末:什么都不改,但仍然算处理了', () => {
    const el = ta('abc', 3)
    expect(runEditCommand('delete-char', el)).toBe(true)
    expect(el.value).toBe('abc')
  })
})

describe('⌃T 对调两个字', () => {
  it('★ 行尾/文末:对调**前面两个**(`teh` 打完就是这一档)', () => {
    const el = ta('teh', 3)
    runEditCommand('transpose-chars', el)
    expect(el.value).toBe('the')
    expect(el.selectionStart).toBe(3)
  })

  it('中间:对调前后各一个,光标往后挪一格(连按会把一个字一路往后拖)', () => {
    const el = ta('abcd', 1)
    runEditCommand('transpose-chars', el)
    expect(el.value).toBe('bacd')
    expect(el.selectionStart).toBe(2)
    runEditCommand('transpose-chars', el)
    expect(el.value).toBe('bcad')
    expect(el.selectionStart).toBe(3)
  })

  it('行首:没得对调,什么都不改', () => {
    const el = ta('abc', 0)
    expect(runEditCommand('transpose-chars', el)).toBe(true)
    expect(el.value).toBe('abc')
  })

  // 换行也算一个字,和 Emacs、代码编辑器一样:行首按一下是把这行头一个字送到上一行去。
  it('行首、单字行、空行:连换行一起对调', () => {
    expect(run('ab\n|cd', 'transpose-chars')).toBe('abc\n|d')
    expect(run('x\na|\nb', 'transpose-chars')).toBe('xa\n|\nb')
    expect(run('ab\n|\ncd', 'transpose-chars')).toBe('a\nb|\ncd')
    // 行尾对调的是这一行自己的最后两个字,不碰后面的换行。
    expect(run('ab|\ncd', 'transpose-chars')).toBe('ba|\ncd')
    // 前面只有一个字,没有两个可对调。
    expect(run('a|\ncd', 'transpose-chars')).toBe('a|\ncd')
  })
})

describe('⌥T 对调两个词', () => {
  it('光标在两词之间:对调它们,停在后一半的末尾', () => {
    const el = ta('alpha beta', 5)
    runEditCommand('transpose-words', el)
    expect(el.value).toBe('beta alpha')
    expect(el.selectionStart).toBe(10)
  })

  // 前面没有词时改成「把接下来那两个词对调」—— emacs 也是这个行为。不写这一支的话,
  // 人在一行开头按 ⌥T 什么都不会发生,而他看得见的正是"这行开头两个词写反了"。
  it('光标在行首:改成对调接下来那两个', () => {
    const el = ta('alpha beta gamma', 0)
    runEditCommand('transpose-words', el)
    expect(el.value).toBe('beta alpha gamma')
  })

  it('一共只有一个词:什么都不改,但仍然算处理了', () => {
    const el = ta('alpha', 5)
    expect(runEditCommand('transpose-words', el)).toBe(true)
    expect(el.value).toBe('alpha')
  })

  it('中间的分隔原样留着(不是拿一个空格重拼出来的)', () => {
    expect(editPatch('alpha   beta', 5, 5, 'transpose-words')?.insert).toBe('beta   alpha')
  })
})

describe('⌥U / ⌥L / ⌥C 大小写', () => {
  it('从光标到词尾变大写', () => {
    const el = ta('hello world', 0)
    runEditCommand('upcase-word', el)
    expect(el.value).toBe('HELLO world')
    expect(el.selectionStart).toBe(5)
  })

  // ★ emacs 的语义是「**从 point 到词尾**」,不是「整个词」。改成"整个词"的话,
  //   在一串驼峰里根本没法只改后半截 —— 而那正是这几个键最常见的用法。
  it('★ 光标在词中间:只改到词尾那一截', () => {
    const el = ta('fooBar', 3)
    runEditCommand('upcase-word', el)
    expect(el.value).toBe('fooBAR')
  })

  it('变小写', () => {
    const el = ta('HELLO world', 0)
    runEditCommand('downcase-word', el)
    expect(el.value).toBe('hello world')
  })

  it('首字母大写、其余小写', () => {
    const el = ta('hELLO world', 0)
    runEditCommand('capitalize-word', el)
    expect(el.value).toBe('Hello world')
  })

  // 光标在词**前面**时,首字母是那个词的首字母,不是空格 —— 少跳这一格的表现是
  // 「⌥C 按下去什么都没变」(把一个空格"大写"了)。
  it('光标在前导空白上:跳过空白再大写首字母,空白原样留着', () => {
    const el = ta('  hello', 0)
    runEditCommand('capitalize-word', el)
    expect(el.value).toBe('  Hello')
    expect(el.selectionStart).toBe(7)
  })

  it('后面没有词了:什么都不改,但仍然算处理了', () => {
    const el = ta('hello  ', 7)
    expect(runEditCommand('upcase-word', el)).toBe(true)
    expect(el.value).toBe('hello  ')
  })
})

/** 在 `before`(`|` 是光标)上跑一条,给改完的样子。 */
function run(before: string, cmd: FieldEdit): string {
  const at = before.indexOf('|')
  const el = ta(before.slice(0, at) + before.slice(at + 1), at)
  runEditCommand(cmd, el)
  return `${el.value.slice(0, el.selectionStart)}|${el.value.slice(el.selectionStart)}`
}

// 每一行的结果都是在真 Emacs 29.3 里跑出来的。
describe('和真 Emacs 一字不差', () => {
  it.each<[FieldEdit, string, string]>([
    ['transpose-words', 'foo,| bar.', 'bar, foo|.'],
    ['transpose-words', 'foo b|ar baz', 'foo baz bar|'],
    ['transpose-words', 'f|oo bar', 'bar foo|'],
    ['transpose-words', 'foo |bar', 'bar foo|'],
    ['transpose-words', 'foo|\nbar', 'bar\nfoo|'],
    ['transpose-words', 'aaa bbb\n|ccc ddd', 'aaa ccc\nbbb| ddd'],
    ['transpose-words', 'foo_bar| baz', 'foo_baz bar|'],
    ['transpose-words', '苹果，|香蕉。', '香蕉，苹果|。'],
    ['transpose-words', '看git|状态', '看状态git|'],
    ['transpose-words', 'f(a,| b)', 'f(b, a|)'],
    ['transpose-chars', 'a😀|b', 'ab😀|'],
    ['transpose-chars', 'a|😀b', '😀a|b'],
    ['transpose-chars', 'a😀|', '😀a|'],
    ['delete-char', 'a|😀b', 'a|b'],
    ['capitalize-word', '|(foo bar)', '(Foo| bar)'],
    ['capitalize-word', '|foo-bar', 'Foo|-bar'],
    ['capitalize-word', 'fo|oBAR', 'foObar|'],
    ['capitalize-word', "|don't", "Don't|"],
    ['capitalize-word', '|élan x', 'Élan| x'],
    ['capitalize-word', '|3foo', '3foo|'],
    ['capitalize-word', '|中ABC', '中|ABC'],
    ['upcase-word', 'foo|\nbar', 'foo\nBAR|'],
    ['upcase-word', '|straße', 'STRASSE|'],
    ['upcase-word', '|看git状态', '看|git状态']
  ])('%s:%j → %j', (cmd, before, after) => expect(run(before, cmd)).toBe(after))
})

// 更全的在 emacs/edit-ops.test.ts,这儿看的是接进输入框之后:光标停哪儿、⌃U、撤销、选择状态。
describe('并行、并空白、对调两行、并段', () => {
  const press = (el: HTMLTextAreaElement, cmd: FieldEdit, n: number | null = null): string => {
    runEditCommand(cmd, el, n)
    return `${el.value.slice(0, el.selectionStart)}|${el.value.slice(el.selectionStart)}`
  }

  it.each<[FieldEdit, string, string]>([
    ['delete-indentation', 'foo  \n   b|ar', 'foo| bar'],
    ['delete-indentation', '你好\n  世|界', '你好|世界'],
    ['delete-horizontal-space', 'a  | b', 'a|b'],
    ['just-one-space', 'a  | b', 'a |b'],
    ['just-one-space', 'a| b', 'a |b'],
    ['delete-blank-lines', 'a\n\n|\n\nb', 'a\n|\nb'],
    ['transpose-lines', 'a\nb|b\nc', 'bb\na\n|c'],
    ['unfill-paragraph', 'aa\nb|b\n\ncc', 'aa b|b\n\ncc'],
    ['goto-match-paren', '|(a)', '(a|)'],
    ['goto-match-paren', 'a|b', 'a%|b']
  ])('%s:%j → %j', (cmd, before, after) => expect(run(before, cmd)).toBe(after))

  it('⌃U:留 3 个空格、打 3 个 %、把下一行并上来', () => {
    expect(press(ta('a b', 1), 'just-one-space', 3)).toBe('a   |b')
    expect(press(ta('ab', 1), 'goto-match-paren', 3)).toBe('a%%%|b')
    expect(press(ta('a\nb\nc', 0), 'delete-indentation', 4)).toBe('a| b\nc')
  })

  it('⌃X ⌃U:选中的变大写,改完不再是选中;没选中、没有小写字母各说各的', () => {
    const el = ta('foo bar', 0, 3)
    expect(press(el, 'upcase-region')).toBe('FOO| bar')
    expect([el.selectionEnd, currentMessage()]).toEqual([3, ''])
    press(el, 'upcase-region')
    expect(currentMessage()).toBe('没有选中文字')
    el.setSelectionRange(0, 3)
    press(el, 'upcase-region')
    expect([el.value, currentMessage()]).toEqual(['FOO bar', '选中的文字里没有小写字母'])
  })

  it('⌥⇧5 放了 mark:选到另一半括号;只有一半说一声', () => {
    const el = ta('(ab) c', 0)
    runTextPointCommand('set-mark', el)
    press(el, 'goto-match-paren')
    expect([el.selectionStart, el.selectionEnd, hasTextMark(el)]).toEqual([0, 3, true])
    expect(press(ta('(ab', 0), 'goto-match-paren')).toBe('|(ab')
    expect(currentMessage()).toBe('这个括号没有配对的另一半')
  })

  it('改了字,选择状态就到此为止:接着移动不会从旧 mark 拉出选区', () => {
    const el = ta('aa bb\ncc dd', 0)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('forward-word', el)
    press(el, 'transpose-lines')
    expect(hasTextMark(el)).toBe(false)
  })

  it('一条命令一步撤销;只挪了光标的不占一步', () => {
    const el = ta('a b', 1)
    press(el, 'just-one-space') // 只有一个空格:光标挪过去,字没变
    expect(computeUndo(el)).toBeNull()
    press(el, 'delete-horizontal-space')
    press(el, 'goto-match-paren')
    expect(el.value).toBe('a%b')
    expect(computeUndo(el)?.value).toBe('ab')
  })
})

describe('按行整理(只在 M-x 里)', () => {
  it('没选中管整份,说清改了几行;一步撤销回来', () => {
    const el = ta('b\na\nb', 0)
    runLineCommand('sort-lines', el, 1)
    expect([el.value, currentMessage()]).toEqual(['a\nb\nb', '3 行排好了'])
    runLineCommand('delete-duplicate-lines', el, 1)
    expect([el.value, currentMessage()]).toEqual(['a\nb', '去掉了 1 行重复的'])
    expect(computeUndo(el)?.value).toBe('a\nb\nb')
  })

  it('选中了只管那几行,改完不再是选中', () => {
    const el = ta('z\nb\na\ny', 2)
    runTextPointCommand('set-mark', el)
    runTextPointCommand('end-of-buffer', el)
    el.setSelectionRange(2, 5)
    runLineCommand('sort-lines', el, 1)
    expect([el.value, el.selectionStart === el.selectionEnd, hasTextMark(el)]).toEqual(['z\na\nb\ny', true, false])
  })

  it('字数统计不动字、不动选区,也不占一步撤销', () => {
    const el = ta('一二 three', 0, 2)
    runLineCommand('count-words', el, 1)
    expect([el.value, el.selectionEnd, computeUndo(el)]).toEqual(['一二 three', 2, null])
    expect(currentMessage()).toBe('选中了 1 行 1 词 2 字(字数不算空白)')
  })

  it('⌃U 3 复制三份', () => {
    const el = ta('a\nb', 0)
    runLineCommand('duplicate-line', el, 3)
    expect(el.value).toBe('a\na\na\na\nb')
    runLineCommand('duplicate-line', el, -2)
    expect([el.value, currentMessage()]).toEqual(['a\na\na\na\nb', '复制不出 -2 份,什么都没动'])
  })

  it('改不了的框、放不下换行的框:一个字不动,说清为什么', () => {
    const locked = ta('b\na', 0)
    locked.readOnly = true
    runLineCommand('sort-lines', locked, 1)
    expect([locked.value, currentMessage()]).toEqual(['b\na', '这份内容是只读的,改不了'])
    const one = document.createElement('input')
    one.value = '[1,2]'
    document.body.appendChild(one)
    runLineCommand('json-pretty-print', one, 1)
    expect([one.value, currentMessage()]).toEqual(['[1,2]', '这个框只有一行,放不下'])
    one.value = 'a  '
    runLineCommand('delete-trailing-whitespace', one, 1)
    expect(one.value, '不带换行的照改').toBe('a')
  })
})

describe('⌃J 换行并缩进', () => {
  it.each<[string, number, string]>([
    ['  foo bar', 5, '\n  '],
    ['a\n\t b', 4, '\n\t '],
    ['  foo', 1, '\n '], // 光标就在缩进里:后面那一半还在原处
    ['foo\n', 4, '\n'],
    ['\nfoo', 0, '\n'],
    ['', 0, '\n']
  ])('%j 的第 %i 格', (v, at, want) => expect(newlineIndent(v, at)).toBe(want))
})

describe('没东西可改时说一声', () => {
  it.each<[FieldEdit, string]>([
    ['delete-char', 'foo|'],
    ['transpose-chars', '|foo'],
    ['transpose-words', 'foo|'],
    ['upcase-word', 'foo|'],
    ['transpose-lines', 'fo|o'],
    ['delete-horizontal-space', 'a|b'],
    ['just-one-space', 'a |b'],
    ['delete-indentation', 'fo|o'],
    ['delete-blank-lines', 'a|a\nb'],
    ['unfill-paragraph', 'a|a\n\nb'],
    ['upcase-region', 'fo|o']
  ])('%s:%j', (cmd, before) => {
    expect(run(before, cmd)).toBe(before)
    expect(currentMessage()).not.toBe('')
  })

  it('有东西可改就不说话', () => {
    run('|foo', 'upcase-word')
    expect(currentMessage()).toBe('')
  })
})

// Emacs 在这一档报错(没有两样东西可对调);我们对调前面那两个,理由在 transposeWords 头上。
it('⌥T 在末尾:对调前面那两个词', () => {
  expect(run('foo bar|', 'transpose-words')).toBe('bar foo|')
  expect(run('foo bar |', 'transpose-words')).toBe('bar foo| ')
})

it('⌃D / ⌃T 把拼出来的表情、组合音标当一个字', () => {
  expect(run('a|👨‍👩‍👧b', 'delete-char')).toBe('a|b')
  expect(run('|e\u0301x', 'delete-char')).toBe('|x')
  expect(run('a👨‍👩‍👧|b', 'transpose-chars')).toBe('ab👨‍👩‍👧|')
})

describe('★ 没写 caret 的,落点就是 from + insert.length', () => {
  // 落点不在替换那段末尾的命令要自己带上 `EditPatch.caret`;这六条都没带。
  it('六条命令逐条对得上', () => {
    const cases = [
      { v: 'abc', at: 1, cmd: 'delete-char' as const },
      { v: 'abcd', at: 1, cmd: 'transpose-chars' as const },
      { v: 'alpha beta', at: 5, cmd: 'transpose-words' as const },
      { v: 'hello world', at: 0, cmd: 'upcase-word' as const },
      { v: 'HELLO world', at: 0, cmd: 'downcase-word' as const },
      { v: '  hello', at: 0, cmd: 'capitalize-word' as const }
    ]
    for (const c of cases) {
      const el = ta(c.v, c.at)
      const patch = editPatch(c.v, c.at, c.at, c.cmd)
      expect(patch, `${c.cmd} 这一档本该有东西可改`).not.toBeNull()
      runEditCommand(c.cmd, el)
      expect(el.selectionStart, `${c.cmd} 的落点`).toBe(patch!.from + patch!.insert.length)
    }
  })
})

describe('replaceIn —— React 受控输入框那一半', () => {
  // ★ 直接 `el.value = …` 会被 React 的 value tracker 判成"没变化",input 事件整个丢掉,
  //   表现是改完的字**一闪就没**。这里量的是"事件真的派发了" —— 那是受控组件唯一的入口。
  it('★ 派发 input 事件,而且冒泡', () => {
    const el = ta('abc', 1)
    let got = 0
    let bubbled = false
    document.body.addEventListener('input', () => {
      bubbled = true
    })
    el.addEventListener('input', () => {
      got++
    })
    replaceIn(el, 1, 2, 'XY')
    expect(el.value).toBe('aXYc')
    expect(got).toBe(1)
    expect(bubbled).toBe(true)
    expect(el.selectionStart).toBe(3)
  })

  it('每条命令都走它 —— 跑一条就该有一次 input', () => {
    const el = ta('teh', 3)
    let got = 0
    el.addEventListener('input', () => {
      got++
    })
    runEditCommand('transpose-chars', el)
    expect(got).toBe(1)
  })

  it('没什么可做的时候一条事件都不发(否则空按一记也会把光标状态搅一遍)', () => {
    const el = ta('abc', 3)
    let got = 0
    el.addEventListener('input', () => {
      got++
    })
    runEditCommand('delete-char', el)
    expect(got).toBe(0)
  })
})

describe('isEditCommand', () => {
  it('认得这一族的六条', () => {
    for (const id of [
      'delete-char',
      'transpose-chars',
      'transpose-words',
      'upcase-word',
      'downcase-word',
      'capitalize-word'
    ]) {
      expect(isEditCommand(id), id).toBe(true)
    }
  })

  it('别族的一条都不认(它是给按键分发收窄类型用的)', () => {
    for (const id of ['kill-line', 'forward-char', 'yank', '', 'delete-charx']) {
      expect(isEditCommand(id), id).toBe(false)
    }
  })
})
