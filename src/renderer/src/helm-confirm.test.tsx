// @vitest-environment jsdom
//
// **helm 的那条 Promise 回来的是什么** —— 「他按了回车」和「他按了 esc」分不分得开。
//
// 这一条是 2026-10-22 从改名(⌥⇧R)那条路上查出来的静默 bug 留下的闸。原来的形态是
// 调用方在闭包里立个旗子、交给动作去翻:
//
//     let ok = false
//     return openHelm({ sources: [src({ apply: () => { ok = true } })] }).then(() => ok)
//
// 坏在**微任务的先后**上:`close(false)` 里的 `resolve()` 是同步调的 ⇒ 调用方早就挂上去的
// `.then()` 排成微任务 ①,动作排成微任务 ②,FIFO ⇒ 旗子永远先被读、后被翻。表现是改名预览
// 按回车什么都不发生:`confirm()` 恒 false ⇒ 一刀不下、一个字不写、**一句话也不报**。
// 两边都不报错,所以只有在这儿钉住顺序才拦得住它回来。
//
// 三条断言各管一件:
//   ① 回车 ⇒ true(这一条直接就是上面那个 bug);
//   ② esc ⇒ false,而且 onCancel 调了(别为了修 ① 把两种落地混成一种);
//   ③ 动作**跑在 resolve 之前**(①能绿而③红:resolve(true) 写死也能骗过①,
//      但调用方 await 回来的那一刻动作还没干活 —— 落盘那一支正是在这之后)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack, fireCancel } from './cancel-stack'
import { resetPushedLayers } from './layer-report'
import type { HelmSource } from './emacs/helm'

// window.api 要在 import 这条链**之前**装好:helm → alt-glyph-guard → ui-shared,
// 而 ui-shared 在模块顶层就 `defaultKeybindings(window.api.platform)`。所以这一支走动态 import。
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
// jsdom 没有 scrollIntoView(面板每次换高亮行都调)。它不是被测对象,给个空壳。
Element.prototype.scrollIntoView = (): void => {}
const { Helm, openHelm, resetHelm } = await import('./helm')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => root.render(<Helm />))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  resetHelm()
  resetCancelStack()
  resetPushedLayers()
})

/** 一个最小的源:一条候选、一条动作。`onRun` 就是那条动作本身。 */
function oneItemSource(onRun: () => void): HelmSource<string> {
  return {
    id: 'one',
    title: '只有一条',
    keyOf: (s) => s,
    candidates: () => ['只有这一条'],
    render: (s) => ({ main: s }),
    markable: false,
    actions: [{ key: 'a', label: '就它', bulk: false, run: onRun }]
  }
}

/** 往面板的输入框上发一记键。找不到输入框就当场炸 —— 面板没开着的话下面的断言全是假的。 */
function press(key: string): void {
  const input = host.querySelector('input')
  if (!input) throw new Error('helm 面板没开着(找不到输入框)—— 后面的读数都不作数')
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

/** 把在飞的微任务放干净(settle 把动作和 resolve 都排在微任务里)。 */
async function drain(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('openHelm 回来的那个布尔', () => {
  it('★ 回车跑了动作 ⇒ true(旧形态在这里恒 false:改名预览一刀不下还不报错)', async () => {
    const ran = vi.fn()
    let got: boolean | null = null
    void openHelm({ name: '确认', sources: [oneItemSource(ran)] }).then((r) => {
      got = r
    })
    await drain()
    press('Enter')
    await drain()
    expect(ran).toHaveBeenCalledTimes(1)
    expect(got).toBe(true)
  })

  it('esc ⇒ false,而且 onCancel 调了、动作没跑', async () => {
    const ran = vi.fn()
    const onCancel = vi.fn()
    let got: boolean | null = null
    void openHelm({ name: '确认', sources: [oneItemSource(ran)], onCancel }).then((r) => {
      got = r
    })
    await drain()
    act(() => {
      fireCancel()
    })
    await drain()
    expect(ran).not.toHaveBeenCalled()
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(got).toBe(false)
  })

  it('★ 动作跑在 resolve 之前 —— 调用方 await 回来时,动作已经干过活了', async () => {
    const order: string[] = []
    void openHelm({
      name: '确认',
      sources: [oneItemSource(() => order.push('动作'))]
    }).then(() => order.push('resolve'))
    await drain()
    press('Enter')
    await drain()
    expect(order).toEqual(['动作', 'resolve'])
  })

  it('已经开着一块时再开 ⇒ 当场 false(没人答应过任何事)', async () => {
    void openHelm({ name: '第一块', sources: [oneItemSource(() => {})] })
    await drain()
    await expect(openHelm({ name: '第二块', sources: [oneItemSource(() => {})] })).resolves.toBe(false)
  })
})
