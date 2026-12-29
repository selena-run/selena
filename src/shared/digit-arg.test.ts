import { describe, expect, it } from 'vitest'
import { digitArgOf } from './digit-arg'
import { defaultKeybindings, type KeybindAction } from './store'

const mac = (more: Partial<Record<KeybindAction, string>> = {}): Record<KeybindAction, string> => ({
  ...defaultKeybindings('darwin'),
  ...more
})

describe('★ 这一记是数字参数的哪一位', () => {
  it('mac 上 ⌃0–⌃9 都是', () => {
    for (let d = 0; d <= 9; d++) expect(digitArgOf(`ctrl+${d}`, `Digit${d}`, mac()), `⌃${d}`).toBe(d)
  })

  it('裸数字、别的修饰键、小键盘都不是', () => {
    expect(digitArgOf('5', 'Digit5', mac())).toBeNull()
    for (const m of ['meta', 'alt', 'shift', 'ctrl+shift', 'ctrl+alt']) expect(digitArgOf(`${m}+5`, 'Digit5', mac()), m).toBeNull()
    // 同一个签名,只有键位不一样。
    expect(digitArgOf('ctrl+5', 'Numpad5', mac())).toBeNull()
    expect(digitArgOf('ctrl+n', 'KeyN', mac())).toBeNull()
  })

  it('自己绑过的优先:整族给了标签就整族让,单独一记只让那一记', () => {
    const tabs = mac({ 'select-right-tab': 'ctrl+num' })
    for (const d of [0, 5]) expect(digitArgOf(`ctrl+${d}`, `Digit${d}`, tabs)).toBeNull()
    const one = mac({ 'new-tab': 'ctrl+3' })
    expect(digitArgOf('ctrl+3', 'Digit3', one)).toBeNull()
    expect(digitArgOf('ctrl+4', 'Digit4', one)).toBe(4)
  })

  it('改到别的修饰键上就跟着走;解绑就没有了', () => {
    const alt = mac({ 'digit-argument': 'alt+num' })
    expect(digitArgOf('alt+5', 'Digit5', alt)).toBe(5)
    expect(digitArgOf('ctrl+5', 'Digit5', alt)).toBeNull()
    expect(digitArgOf('ctrl+5', 'Digit5', mac({ 'digit-argument': '' }))).toBeNull()
  })

  it('★ 不是 mac 的话一记都不占:那边 Ctrl+数字 是切对话', () => {
    for (const p of ['win32', 'linux']) {
      const kb = defaultKeybindings(p)
      expect([kb['digit-argument'], kb['negative-argument']]).toEqual(['', ''])
      for (let d = 0; d <= 9; d++) expect(digitArgOf(`ctrl+${d}`, `Digit${d}`, kb), `${p} ⌃${d}`).toBeNull()
    }
  })
})
