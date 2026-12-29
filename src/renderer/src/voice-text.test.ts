import { describe, expect, it } from 'vitest'
import { spliceVoiceText } from './voice-text'

/** 改造前两个入口各写了一遍的那行落字逻辑 —— 拿来做等价性对照。 */
function legacyAppend(prev: string, text: string): string {
  return prev.trim() ? prev.replace(/\s+$/, '') + ' ' + text : text
}

describe('spliceVoiceText', () => {
  // 这条是整个改造的安全网:pos=null 走的必须是**一字不差**的老行为。抽共享层那一步
  // 只搬家不改行为,靠的就是它。
  it('pos=null 与改造前的"追加到末尾"字节级等价', () => {
    const cases = ['', '   ', '你好', '你好 ', '你好\n', '帮我看下 这个', 'a']
    for (const prev of cases) {
      expect(spliceVoiceText(prev, null, '明天开会').value, `prev=${JSON.stringify(prev)}`).toBe(legacyAppend(prev, '明天开会'))
    }
  })

  it('插到中间时两侧各补一个空格,且不动用户自己敲的空白', () => {
    const r = spliceVoiceText('帮我看下', 2, '明天')
    expect(r.value).toBe('帮我 明天 看下')
    expect(r.caret).toBe('帮我 明天'.length)
  })

  it('插入点两侧已有空格时不再重复补', () => {
    expect(spliceVoiceText('帮我 看下', 3, '明天').value).toBe('帮我 明天 看下')
  })

  it('插到开头:前面不补空格,后面补', () => {
    const r = spliceVoiceText('看下', 0, '明天')
    expect(r.value).toBe('明天 看下')
    expect(r.caret).toBe('明天'.length)
  })

  it('越界的 pos 退回追加到末尾', () => {
    for (const pos of [-1, 999]) {
      expect(spliceVoiceText('你好', pos, '在吗').value).toBe('你好 在吗')
    }
  })

  it('空输入框:不留前导空格', () => {
    const r = spliceVoiceText('', 0, '明天开会')
    expect(r.value).toBe('明天开会')
    expect(r.caret).toBe('明天开会'.length)
  })

  it('caret 永远停在插入文本的末尾', () => {
    const r = spliceVoiceText('abcdef', 3, 'XY')
    expect(r.value).toBe('abc XY def')
    expect(r.value.slice(0, r.caret)).toBe('abc XY')
  })
})
