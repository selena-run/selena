// @vitest-environment jsdom
//
// 浮层开着时的 ⌃5 / ⌃-:后面那一记重复几次。⌃U 在这儿不接(它是 helm 的「翻一屏」),平时的裸数字
// 也还是查询里的字,所以这两条是这里唯一能带参数的办法。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HelmSource } from './emacs/helm'

// ui-shared 在模块加载时就读 window.api.platform,所以桥先立、再动态 import。
;(window as unknown as { api: unknown }).api = { platform: 'darwin', shortcuts: { onRepeat: () => {}, onLeader: () => {} } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView = () => {}

const { Helm, openHelm, resetHelm } = await import('./helm')
const { resetCancelStack } = await import('./cancel-stack')
const { resetPushedLayers } = await import('./layer-report')
const { argPending, resetPrefixArg, startCommandArgs, usedArg } = await import('./prefix-arg')

let host: HTMLDivElement
let root: Root
const ran = vi.fn()

const box = (): HTMLInputElement => host.querySelector('.helm__input')!
const lit = (): string => host.querySelector('.helm__row.is-active .helm__main')?.textContent ?? ''
const marked = (): string[] => [...host.querySelectorAll('.helm__row.is-marked .helm__main')].map((r) => r.textContent!)

function press(key: string, code: string, mods: KeyboardEventInit = {}): boolean {
  const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true, ...mods })
  act(() => void box().dispatchEvent(e))
  return e.defaultPrevented
}
const ctrl = (key: string, code: string): boolean => press(key, code, { ctrlKey: true })
const digit = (d: number): boolean => ctrl(String(d), `Digit${d}`)

const words: HelmSource<string> = {
  id: 'w',
  title: '词',
  keyOf: (s) => s,
  candidates: () => ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
  render: (s) => ({ main: s }),
  actions: [{ key: 'a', label: '就它', bulk: true, run: (xs) => void ran(xs, usedArg()?.n ?? null) }]
}

beforeEach(async () => {
  startCommandArgs() // 同 main.tsx:「刚用掉的那个数」到下一记键就清
  ran.mockClear()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => root.render(<Helm />))
  await act(async () => void openHelm({ name: '挑', sources: [words] }))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetHelm()
  resetCancelStack()
  resetPushedLayers()
  resetPrefixArg()
})

describe('★ helm 里的 ⌃5 / ⌃-', () => {
  it('往下 N 条、往上 N 条;⌃- 反过来;用完就没了', () => {
    expect(lit()).toBe('a1')
    expect(digit(3)).toBe(true)
    ctrl('n', 'KeyN')
    expect(lit()).toBe('a4')
    ctrl('-', 'Minus')
    ctrl('n', 'KeyN')
    expect(lit()).toBe('a3')
    ctrl('n', 'KeyN')
    expect(lit()).toBe('a4')
    digit(2)
    ctrl('p', 'KeyP')
    expect(lit()).toBe('a2')
  })

  it('⌃3 ⌃⎵ 连着标三条', () => {
    digit(3)
    ctrl(' ', 'Space')
    expect(marked()).toEqual(['a1', 'a2', 'a3'])
    expect(lit()).toBe('a4')
  })

  it('打字插 N 个;没攒着的时候裸数字是查询里的字,不归参数', () => {
    expect(press('5', 'Digit5')).toBe(false)
    digit(3)
    expect(press('a', 'KeyA')).toBe(true)
    expect(box().value).toBe('aaa')
    expect(argPending()).toBe(false)
  })

  it('⌃5 回车:动作拿得到这个 5', async () => {
    digit(5)
    press('Enter', 'Enter')
    await act(async () => {})
    expect(ran).toHaveBeenCalledWith(['a1'], 5)
  })
})
