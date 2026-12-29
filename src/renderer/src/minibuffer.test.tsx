// @vitest-environment jsdom
//
// 底栏那一行的按键:翻历史、默认值、搜历史、⌃J 提交、候选的头尾。
// 环怎么长、候选怎么排在 emacs/minibuffer.test.ts;这里验的是键接对了、框里的字对。

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// ui-shared 在模块加载时就读 window.api.platform,所以桥先立、再动态 import。
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  shortcuts: { pushLayer: () => () => {}, reportLayers: () => {}, noteLocalCommand: () => {}, onRepeat: () => {}, onLeader: () => {} }
}
Element.prototype.scrollIntoView = () => {}

const { Minibuffer, completingRead, loadMinibufferHistory, readNumber, readString, resetMinibuffer } = await import('./minibuffer')
const { configureCancelRouting, resetCancelStack } = await import('./cancel-stack')
const { currentMessage, resetEcho } = await import('./echo')
const { eventSignature, kbRef } = await import('./ui-shared')
const { resetPrefixArg, startCommandArgs } = await import('./prefix-arg')

let host: HTMLDivElement
let root: Root

const box = (): HTMLInputElement | HTMLTextAreaElement => host.querySelector('.minibuf__input')!
const rows = (): string[] => [...host.querySelectorAll('.minibuf__cand')].map((r) => r.textContent!)
const lit = (): string => host.querySelector('.minibuf__row.is-active .minibuf__cand')?.textContent ?? ''

/** ⌃ ⌥ ⇧ ⌘ 前缀 + 键名。返回这一记有没有被接住。 */
function press(combo: string, init: KeyboardEventInit = {}): boolean {
  const [, mods, key] = /^([⌃⌥⇧⌘]*)(.+)$/u.exec(combo)!
  const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : ({ ',': 'Comma', '.': 'Period' }[key] ?? key)
  const e = new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: mods.includes('⌃'),
    altKey: mods.includes('⌥'),
    shiftKey: mods.includes('⇧'),
    metaKey: mods.includes('⌘'),
    bubbles: true,
    cancelable: true,
    ...init
  })
  act(() => void box().dispatchEvent(e))
  return e.defaultPrevented
}

function type(text: string): void {
  const el = box()
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** 打开一条提示,拿着它的答案。`done()` 之前是 undefined。 */
async function ask<T>(open: () => Promise<T>): Promise<() => Promise<T | undefined>> {
  let got: T | undefined
  await act(async () => {
    void open().then((v) => (got = v))
  })
  return async () => {
    await act(async () => {})
    return got
  }
}

beforeEach(async () => {
  startCommandArgs() // 同 main.tsx:「刚用掉的那个数」到下一记键就清
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<Minibuffer />))
  loadMinibufferHistory({ word: ['three', 'two', 'one'] })
  configureCancelRouting({
    signatureOf: () => kbRef.current.cancel,
    signatureFor: eventSignature,
    capturing: () => false
  })
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetMinibuffer()
  resetPrefixArg()
  resetCancelStack()
  resetEcho()
})

describe('没有候选的一行框:上下键就是翻历史', () => {
  for (const [up, down] of [['ArrowUp', 'ArrowDown'], ['⌃p', '⌃n'], ['⌥p', '⌥n']])
    it(`${up} / ${down}`, async () => {
      await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
      type('草稿')
      press(up)
      press(up)
      expect(box().value).toBe('two')
      press(down)
      press(down)
      expect(box().value).toBe('草稿')
      expect(press(down)).toBe(true)
      expect(currentMessage()).toBe('已经是最新的了')
    })

  it('这条提示不记历史:说一句,不是没反应', async () => {
    await ask(() => readString({ prompt: '名字' }))
    expect(press('ArrowUp')).toBe(true)
    expect(currentMessage()).toBe('这条提示不记历史')
  })

  it('带修饰的方向键归系统(⇧↑ 选字、⌘↑ 到头);组字中的归输入法', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
    expect(press('⇧ArrowUp')).toBe(false)
    expect(press('⌘ArrowUp')).toBe(false)
    expect(press('ArrowUp', { isComposing: true })).toBe(false)
    expect(press('⌥p', { isComposing: true })).toBe(false)
    expect(box().value).toBe('')
  })

  it('多行框里上下键还是挪行', async () => {
    await ask(() => readString({ prompt: '说明', historyKey: 'word', multiline: true }))
    expect(press('ArrowUp')).toBe(false)
    expect(box().value).toBe('')
    press('⌥p')
    expect(box().value).toBe('three')
  })
})

it('有候选时上下键还是选候选', async () => {
  const done = await ask(() => completingRead({ prompt: '挑', historyKey: 'word', candidates: ['a1', 'a2', 'a3'] }))
  press('ArrowDown')
  press('⌃n')
  expect(lit()).toBe('a3')
  expect(box().value).toBe('')
  press('Enter')
  expect(await done()).toBe('a3')
})

describe('★ ⌃5 / ⌃-:后面那一记重复几次', () => {
  const digit = (d: number, combo = `⌃${d}`): boolean => press(combo, { code: `Digit${d}` })
  const minus = (): boolean => press('⌃-', { code: 'Minus' })

  it('打字插 N 个;没攒着的时候裸数字就是字', async () => {
    const done = await ask(() => readString({ prompt: '名字' }))
    expect(digit(5, '5')).toBe(false)
    expect(digit(3)).toBe(true)
    expect(press('x')).toBe(true)
    expect(box().value).toBe('xxx')
    press('Enter')
    expect(await done()).toBe('xxx')
  })

  it('翻历史一次翻 N 条,⌃- 反着翻,⌃0 不动', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
    digit(3)
    press('⌥p')
    expect(box().value).toBe('one')
    minus()
    press('⌥p')
    expect(box().value).toBe('two')
    digit(0)
    press('ArrowUp')
    expect(box().value).toBe('two')
    digit(9)
    press('ArrowUp')
    expect(box().value).toBe('one')
    press('ArrowDown') // 参数用完就没了
    expect(box().value).toBe('two')
  })

  it('候选往下 N 条、往上 N 条', async () => {
    await ask(() => completingRead({ prompt: '挑', candidates: ['a1', 'a2', 'a3', 'a4', 'a5'] }))
    digit(3)
    press('⌃n')
    expect(lit()).toBe('a4')
    digit(2)
    press('ArrowUp')
    expect(lit()).toBe('a2')
    minus()
    press('⌃n')
    expect(lit()).toBe('a1')
    press('⌃n')
    expect(lit()).toBe('a2')
  })

  it('光标按 N 个字走', async () => {
    await ask(() => readString({ prompt: '名字', initial: 'ab cd ef gh' }))
    act(() => box().setSelectionRange(0, 0))
    digit(3)
    press('⌥f')
    expect(box().selectionStart).toBe(8)
  })
})

describe('⌃J', () => {
  it('一行的框 = 回车', async () => {
    const done = await ask(() => readString({ prompt: '名字' }))
    type('x1')
    expect(press('⌃j')).toBe(true)
    expect(await done()).toBe('x1')
  })
  it('多行的框还是换行', async () => {
    const done = await ask(() => readString({ prompt: '说明', multiline: true }))
    type('x1')
    press('⌃j')
    expect(await done()).toBeUndefined()
  })
})

describe('⌥N 越过最新一条 = 填默认值', () => {
  it('填进去,⌥P 回到自己打的那版', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'word', def: 'main' }))
    type('草稿')
    press('⌥n')
    expect(box().value).toBe('main')
    press('⌥n')
    expect(currentMessage()).toBe('已经是最新的了')
    press('⌥p')
    expect(box().value).toBe('草稿')
    press('⌥p')
    expect(box().value).toBe('three')
  })
  it('一条历史都没有也填得出来', async () => {
    await ask(() => readString({ prompt: '名字', def: 'main' }))
    press('ArrowDown')
    expect(box().value).toBe('main')
  })
})

describe('⌥R 搜历史', () => {
  it('拿框里的字筛,就地列出来;回车只填回框里,再按一次才提交', async () => {
    const done = await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
    type('t')
    expect(press('⌥r')).toBe(true)
    expect(rows()).toEqual(['three', 'two'])
    press('⌃n')
    press('Enter')
    expect(await done()).toBeUndefined()
    expect(rows()).toEqual([])
    expect(box().value).toBe('two')
    press('⌥p') // 接着从那一条往前翻
    expect(box().value).toBe('one')
    press('Enter')
    expect(await done()).toBe('one')
  })

  for (const key of ['Escape', '⌃g', '⌥r'])
    it(`${key} 只退出搜历史,打到一半的字还在`, async () => {
      const done = await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
      type('草稿')
      press('⌥r')
      type('o')
      expect(rows()).toEqual(['two', 'one'])
      press(key)
      expect(box().value).toBe('草稿')
      expect(rows()).toEqual([])
      expect(await done()).toBeUndefined()
    })

  it('翻着历史进去又退出来:翻到哪条、开头打的那版都还在', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
    type('草稿')
    press('⌥p')
    press('⌥r')
    type('o')
    press('Escape')
    expect(box().value).toBe('three')
    press('⌥p')
    expect(box().value).toBe('two')
    press('⌥n')
    press('⌥n')
    expect(box().value).toBe('草稿')
  })

  it('多行的框:搜着的时候点不出「好」,筛选词不会被当成说明交出去', async () => {
    const done = await ask(() => readString({ prompt: '说明', historyKey: 'word', multiline: true }))
    type('草稿')
    press('⌥r')
    type('o')
    act(() => host.querySelector<HTMLButtonElement>('.minibuf__ok')?.click())
    expect(await done()).toBeUndefined()
    press('Escape')
    act(() => host.querySelector<HTMLButtonElement>('.minibuf__ok')!.click())
    expect(await done()).toBe('草稿')
  })

  it('预填的那段不是他打的,不拿来筛', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'word', initial: 'feat-x' }))
    press('⌥r')
    expect(rows()).toEqual(['three', 'two', 'one'])
    press('⌥r')
    expect(box().value).toBe('feat-x')
  })

  it('筛光了按回车:说一句,不把筛选词当答案交出去', async () => {
    const done = await ask(() => readString({ prompt: '名字', historyKey: 'word' }))
    type('zzz')
    press('⌥r')
    press('Enter')
    expect(currentMessage()).toBe('没有匹配的')
    expect(await done()).toBeUndefined()
  })

  it('只收列表里的那种提示:搜历史时不说「要从列表里选一条」', async () => {
    await ask(() => completingRead({ prompt: '挑', historyKey: 'word', candidates: ['a1'], requireMatch: true }))
    type('t')
    expect(host.querySelector('.minibuf__bad')).not.toBeNull()
    press('⌥r')
    expect(host.querySelector('.minibuf__bad')).toBeNull()
    expect(rows()).toEqual(['three', 'two'])
  })

  it('没有历史:说一句,不进', async () => {
    await ask(() => readString({ prompt: '名字', historyKey: 'empty' }))
    press('⌥r')
    expect(currentMessage()).toBe('这条提示还没有历史')
    expect(host.querySelector('.minibuf__list')).toBeNull()
  })
})

it('⌥⇧, / ⌥⇧. 到第一条 / 最后一条候选,回车取的就是它', async () => {
  const done = await ask(() => completingRead({ prompt: '挑', candidates: ['a1', 'a2', 'a3'] }))
  expect(press('⌥⇧.')).toBe(true)
  expect(lit()).toBe('a3')
  press('⌥⇧,')
  expect(lit()).toBe('a1')
  press('⌥⇧.')
  press('Enter')
  expect(await done()).toBe('a3')
})

it('翻过历史之后回车交的是框里的字,不是之前挑的那条', async () => {
  loadMinibufferHistory({ word: ['a'] })
  const done = await ask(() => completingRead({ prompt: '挑', historyKey: 'word', candidates: ['b1', 'a1'] }))
  press('ArrowDown')
  press('⌥p')
  expect(box().value).toBe('a')
  press('Enter')
  expect(await done()).toBe('a')
})

it('问数字也记历史', async () => {
  const first = await ask(() => readNumber({ prompt: '几遍', min: 1, max: 99, historyKey: 'times' }))
  type('7')
  press('Enter')
  expect(await first()).toBe(7)
  await ask(() => readNumber({ prompt: '几遍', min: 1, max: 99, historyKey: 'times' }))
  press('ArrowUp')
  expect(box().value).toBe('7')
})
