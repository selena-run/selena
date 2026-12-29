import { describe, expect, it } from 'vitest'
import { deliverOf } from './commands'
import { HELM_FILE_CHORDS, helmOwnsKey } from './helm-keys'
import { defaultKeybindings } from './keybind-defaults'
import { resolveKey, type LayerStack } from './keymap'

describe('helmOwnsKey —— 面板开着时哪几记归面板', () => {
  const inHelm: LayerStack = ['global', 'composer', 'helm']

  it('★ 面板没开时一记都不拦 —— ⌥⇧R 仍然是「改符号名」', () => {
    expect(helmOwnsKey('alt+shift+r', ['global', 'editor'])).toBe(false)
    expect(resolveKey('alt+shift+r', ['global', 'editor'], defaultKeybindings('darwin'))).toBe('rename-symbol')
  })

  it('★ 从输入框叫出来时 ⌃J 归面板 —— 不放行就被「插入换行」截走', () => {
    // 前置:这条冲突真的存在(哪天键位换了,这条测试该跟着换个例子)。
    const r = resolveKey('ctrl+j', inHelm, defaultKeybindings('darwin'))
    expect(r).toBe('insert-newline')
    expect(deliverOf(r!)).toBe('channel')
    expect(helmOwnsKey('ctrl+j', inHelm)).toBe(true)
  })

  it('文件动作那四记都归面板', () => {
    for (const k of Object.values(HELM_FILE_CHORDS)) expect(helmOwnsKey(k, inHelm), k).toBe(true)
  })

  it('不归面板的照旧落到外层(⌘ 那一族、前缀键)', () => {
    for (const k of ['meta+n', 'alt+m', 'ctrl+x', 'ctrl+g']) expect(helmOwnsKey(k, inHelm), k).toBe(false)
  })
})
