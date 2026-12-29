import { describe, expect, it } from 'vitest'
import { charOfKey, charOfOctal, isHiddenControl, nameOfChar, octalDigit, visibleChar, type QuotedKey } from './quoted-char'

/** `C-` `M-` `S-` 前缀 + 键位。`key` 照 mac 实际报的写。 */
function k(mods: string, key: string, code: string): QuotedKey {
  const has = (m: string): boolean => mods.includes(m)
  return { key, code, ctrlKey: has('C'), altKey: has('M'), shiftKey: has('S'), metaKey: has('s') }
}

// 期望值取自真 Emacs 29.3 的 read-quoted-char(scripts/emacs-oracle 的 qi*),⏎ ⌃M 那一条除外。
describe('这一记是哪个字符', () => {
  it.each<[string, QuotedKey, string]>([
    ['x', k('', 'x', 'KeyX'), 'x'],
    ['⇧X', k('S', 'X', 'KeyX'), 'X'],
    ['8 不是八进制的一位,就是 8', k('', '8', 'Digit8'), '8'],
    ['TAB', k('', 'Tab', 'Tab'), '\t'],
    ['Esc', k('', 'Escape', 'Escape'), '\x1b'],
    ['⌫', k('', 'Backspace', 'Backspace'), '\x7f'],
    ['⌃A', k('C', 'a', 'KeyA'), '\x01'],
    ['⌃G', k('C', 'g', 'KeyG'), '\x07'],
    ['⌃I 就是 TAB', k('C', 'i', 'KeyI'), '\t'],
    ['⌃J 是换行', k('C', 'j', 'KeyJ'), '\n'],
    ['⌃[ 是 Esc', k('C', '[', 'BracketLeft'), '\x1b'],
    ['⌃⎵ 是 NUL', k('C', ' ', 'Space'), '\0'],
    ['⌃⇧2(⌃@)报的可能是没上档的 2', k('CS', '2', 'Digit2'), '\0'],
    ['⌃⇧/(⌃?)', k('CS', '/', 'Slash'), '\x7f'],
    ['⌥X:认键位,不认合成出来的 ≈', k('M', '≈', 'KeyX'), 'ø'],
    ['⌥⎵ 是不断开的空格', k('M', '\xa0', 'Space'), '\xa0'],
    ['⌃⌥A', k('CM', 'å', 'KeyA'), '\x81'],
    ['é 这类布局自己给的', k('', 'é', 'Digit2'), 'é']
  ])('%s', (_name, key, ch) => expect(charOfKey(key)).toBe(ch))

  // Emacs 给的是单独一个 CR;输入框和代码编辑器都存不住它。
  it('⏎ 和 ⌃M 给换行', () => {
    expect(charOfKey(k('', 'Enter', 'Enter'))).toBe('\n')
    expect(charOfKey(k('C', 'm', 'KeyM'))).toBe('\n')
  })

  it('没有字符的键', () => {
    for (const key of [
      k('', 'ArrowLeft', 'ArrowLeft'),
      k('', 'F1', 'F1'),
      k('C', '1', 'Digit1'),
      k('C', 'Enter', 'Enter'),
      k('s', 'c', 'KeyC'),
      k('', 'Dead', 'KeyE')
    ])
      expect(charOfKey(key), key.key).toBeNull()
  })
})

describe('八进制', () => {
  it('0–7 才算一位,带修饰键的不算', () => {
    expect(octalDigit(k('', '7', 'Digit7'))).toBe('7')
    for (const key of [k('', '8', 'Digit8'), k('C', '1', 'Digit1'), k('M', '¡', 'Digit1'), k('', 'a', 'KeyA')]) expect(octalDigit(key)).toBeNull()
  })

  it('101 = A,240 = 不断开的空格,30000 = 全角空格,373000 = 表情', () => {
    expect(charOfOctal('101')).toBe('A')
    expect(charOfOctal('240')).toBe('\xa0')
    expect(charOfOctal('30000')).toBe('\u3000')
    expect(charOfOctal('373000')).toBe('\u{1F600}')
  })

  it('15 也是 CR,换成换行;半个代理对、超出 Unicode 的不是字符', () => {
    expect(charOfOctal('15')).toBe('\n')
    expect(charOfOctal('154000')).toBeNull()
    expect(charOfOctal('4200000')).toBeNull()
    expect(charOfOctal('77777777777777777777777')).toBeNull()
  })
})

describe('说给人听', () => {
  it('看不见的给名字和编码', () => {
    expect(['A', '\t', '\n', '\x01', '\xa0', '\x81', '\u200b'].map(nameOfChar)).toEqual([
      '「A」',
      'TAB',
      '换行',
      '⌃A',
      '不断开的空格(U+00A0)',
      'U+0081',
      '零宽空格(U+200B)'
    ])
  })

  it('空格算看得见,不断开的空格不算', () => {
    expect(['x', ' ', '中', '😀'].every(visibleChar)).toBe(true)
    expect(['\xa0', '\t', '\n', '\x01', '\u200b'].some(visibleChar)).toBe(false)
  })

  it('输入框里画不出样子的控制字符:TAB 和换行除外', () => {
    expect(['\x01', '\x1b', '\x7f', '\x81'].every(isHiddenControl)).toBe(true)
    expect(['\t', '\n', '\xa0', 'x'].some(isHiddenControl)).toBe(false)
  })
})
