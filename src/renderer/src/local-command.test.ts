// @vitest-environment jsdom
//
// 就地执行的命令归谁(./local-command.ts)。这儿只管「找谁」;找到之后真的在代码编辑器里
// 跑起来,在 editor/emacs-keys.test.ts。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { commandFocus, currentPlace, localRunnerAt, registerLocalRunner, type LocalPlace } from './local-command'

beforeEach(() => {
  document.body.innerHTML = `
    <div id="outer"><textarea id="a"></textarea><div id="inner"><textarea id="b"></textarea></div></div>
    <textarea id="elsewhere"></textarea>
    <div data-layer-transparent><input id="mx" /><input id="mx2" /><button id="mxbtn"></button></div>`
})

const $ = (id: string): HTMLElement => document.getElementById(id)!
const runner = (): { run: () => 'done' } => ({ run: () => 'done' })
/** 焦点掉到空白处之后,那句「忘掉」排在微任务里。 */
const settle = (): Promise<void> => Promise.resolve()

describe('谁认领谁执行', () => {
  it('嵌着的取最近的;没人认领给 null', () => {
    const [outer, inner] = [runner(), runner()]
    const off = [registerLocalRunner($('outer'), outer), registerLocalRunner($('inner'), inner)]
    expect(localRunnerAt($('b'))).toBe(inner)
    expect(localRunnerAt($('a'))).toBe(outer)
    expect(localRunnerAt($('elsewhere'))).toBeNull()
    expect(localRunnerAt(null)).toBeNull()
    off[1]()
    expect(localRunnerAt($('b'))).toBe(outer)
    off[0]()
    expect(localRunnerAt($('b'))).toBeNull()
  })

  it('同一块换了人,旧的那句注销不把新的带走', () => {
    const fresh = runner()
    const offOld = registerLocalRunner($('outer'), runner())
    const offNew = registerLocalRunner($('outer'), fresh)
    offOld()
    expect(localRunnerAt($('a'))).toBe(fresh)
    offNew()
  })
})

describe('命令该落在哪儿', () => {
  it('平时就是焦点', () => {
    $('a').focus()
    expect(commandFocus()).toBe($('a'))
  })

  it('★ 底栏还开着、光标在它的输入框里:就是那个输入框,不去动背后的', () => {
    $('a').focus()
    $('mx').focus()
    expect(commandFocus()).toBe($('mx'))
  })

  it('叠上来的那块里没有能打字的地方:按它打开之前待着的地方算', () => {
    $('a').focus()
    $('mx').focus()
    $('mxbtn').focus()
    expect(commandFocus()).toBe($('a'))
  })

  it('★ 叠上来的已经收了、焦点还没还回去:还是那儿', async () => {
    $('a').focus()
    $('mx').focus()
    $('mx2').focus()
    $('mx2').blur()
    await settle()
    expect(document.activeElement).toBe(document.body)
    expect(commandFocus()).toBe($('a'))
  })

  it('人自己走开的不算:焦点掉到空白处,那儿就不再是落点', async () => {
    $('a').focus()
    $('a').blur()
    await settle()
    expect(commandFocus()).toBeNull()
  })

  it('那块面板已经关了,不往没了的地方送', () => {
    $('a').focus()
    $('mx').focus()
    $('outer').remove()
    $('mx').blur()
    expect(commandFocus()).toBeNull()
  })
})

describe('光标此刻在哪份文件的哪儿', () => {
  const place: LocalPlace = { path: 'src/a.ts', line: 3, column: 5, selection: { from: 3, to: 7 }, text: 'x' }

  it('问管着焦点的那个;从 M-x 里问也是它', () => {
    const off = registerLocalRunner($('outer'), { ...runner(), where: () => place })
    $('b').focus()
    expect(currentPlace()).toEqual(place)
    $('mx').focus()
    expect(currentPlace()).toEqual(place)
    off()
  })

  it('没有光标行列可言的地方给 null', () => {
    const where = vi.fn(() => place)
    const off = [registerLocalRunner($('inner'), { ...runner(), where }), registerLocalRunner($('outer'), runner())]
    $('elsewhere').focus()
    expect(currentPlace()).toBeNull()
    $('a').focus()
    expect(currentPlace()).toBeNull()
    expect(where).not.toHaveBeenCalled()
    for (const f of off) f()
  })
})
