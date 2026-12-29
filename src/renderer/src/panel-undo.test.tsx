// @vitest-environment jsdom
//
// ⌥M w u:撤回上一次面板变动。Probe 按 App.tsx 的接法把四个 hook 接在一起 —— 要验的正是它们
// 互相改对方的那几处(铺满收工具条、布局预设改记账)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LAYOUTS } from '../../shared/layouts'
import { PANEL_IDS } from '../../shared/panels'

;(window as unknown as { api: unknown }).api = {
  shortcuts: { onTogglePanel: () => () => {}, onLayoutPreset: () => () => {} }
}
;(window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: true })
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { usePanels, usePanelUndo, usePreviewMax, useToolbarYieldsToMax } = await import('./usePanels')

const shown = { current: (): boolean => false }
let panels: ReturnType<typeof usePanels>
let toggleMax: () => void
let undoNow: () => boolean
let max = false
let root: Root

function Probe(): null {
  panels = usePanels({})
  ;[max, toggleMax] = usePreviewMax(shown)
  shown.current = () => panels.open.right
  useToolbarYieldsToMax(panels.open.right && max, panels.open.toolbar, panels.set)
  undoNow = usePanelUndo(panels, max, toggleMax)
  return null
}

/** 开着的那几块,铺满时带上 `max`。 */
const look = (): string => [...PANEL_IDS.filter((id) => panels.open[id]), ...(panels.open.right && max ? ['max'] : [])].join(' ')
/** 人做一下,然后歇一口气。 */
const act1 = (f: () => void): void => {
  act(f)
  act(() => void vi.advanceTimersByTime(5))
}
const undo = (): boolean => {
  let did = false
  act1(() => {
    did = undoNow()
  })
  return did
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  for (const id of PANEL_IDS) localStorage.setItem(`selena:panel:${id}`, id === 'toolbar' || id === 'right' ? '1' : '0')
  root = createRoot(document.createElement('div'))
  act1(() => root.render(<Probe />))
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('撤回上一次面板变动', () => {
  it('刚打开,没有可以撤的', () => {
    const was = look()
    expect(undo()).toBe(false)
    expect(look()).toBe(was)
  })

  it('连着撤:一路往回走,不会在两个样子之间来回', () => {
    const seen = [look()]
    act1(() => panels.toggle('terminal'))
    seen.push(look())
    act1(() => panels.set('right', false))
    seen.push(look())
    act1(() => panels.toggle('history'))
    for (const want of seen.reverse()) {
      expect(undo()).toBe(true)
      expect(look()).toBe(want)
    }
    expect(undo()).toBe(false)
  })

  it('布局预设和「只留对话」一下动好几块,撤也是一下', () => {
    const was = look()
    act1(() => panels.apply(LAYOUTS[2].open))
    act1(() => panels.toggleSolo())
    expect(look()).toBe('')
    undo()
    expect(look()).not.toBe('')
    undo()
    expect(look()).toBe(was)
  })

  it('★ 铺满(连带收了工具条)是一步;撤完工具条也回来', () => {
    const was = look()
    act1(() => toggleMax())
    expect(look()).toBe('right max')
    undo()
    expect(look()).toBe(was)
    expect(undo()).toBe(false)
  })

  it('★ 撤回「还原」:又铺满着,工具条收着;之后再还原,工具条照样回来', () => {
    const was = look()
    act1(() => toggleMax())
    act1(() => toggleMax())
    expect(look()).toBe(was)
    undo()
    expect(look()).toBe('right max')
    act1(() => toggleMax())
    expect(look()).toBe(was)
  })

  it('铺满着收起右侧再撤:回到铺满', () => {
    act1(() => toggleMax())
    act1(() => panels.set('right', false))
    undo()
    expect(look()).toBe('right max')
  })

  it('撤完又动了一下:那一下照样撤得掉', () => {
    act1(() => panels.toggle('terminal'))
    undo()
    const was = look()
    act1(() => panels.toggle('history'))
    undo()
    expect(look()).toBe(was)
  })

  it('最多记 20 步', () => {
    for (let i = 0; i < 30; i++) act1(() => panels.toggle('terminal'))
    let n = 0
    while (n < 99 && undo()) n++
    expect(n).toBe(20)
  })
})
