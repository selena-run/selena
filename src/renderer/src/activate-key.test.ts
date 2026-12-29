import { describe, expect, it } from 'vitest'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isActivateKey } from './activate-key'

const self = {}
const ev = (key: string, mods: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {}, target: unknown = self) =>
  ({ key, target, currentTarget: self, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods }) as unknown as ReactKeyboardEvent<HTMLElement>

describe('isActivateKey', () => {
  it('⏎ 和空格落在行自己身上 = 点一下', () => {
    expect(isActivateKey(ev('Enter'))).toBe(true)
    expect(isActivateKey(ev(' '))).toBe(true)
  })
  it('别的键不算', () => {
    expect(isActivateKey(ev('a'))).toBe(false)
    expect(isActivateKey(ev('ArrowDown'))).toBe(false)
  })
  it('从嵌在行里的真按钮冒上来的不算(否则按 × 会顺手打开这一行)', () => {
    expect(isActivateKey(ev('Enter', {}, {}))).toBe(false)
  })
  it('带修饰键的放行给别的主人', () => {
    expect(isActivateKey(ev('Enter', { metaKey: true }))).toBe(false)
    expect(isActivateKey(ev(' ', { ctrlKey: true }))).toBe(false)
    expect(isActivateKey(ev('Enter', { shiftKey: true }))).toBe(false)
    expect(isActivateKey(ev('Enter', { altKey: true }))).toBe(false)
  })
})
