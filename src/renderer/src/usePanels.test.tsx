// @vitest-environment jsdom
//
// 面板开合(usePanels)× 铺满让位(useToolbarYieldsToMax)× 布局预设(apply)三者的交汇。
// 跟 useTabs.test.tsx 一个路子:真挂载 createRoot + act(),Probe 组件按 App.tsx 的接法把
// 两个 hook 接在一起(`maxActive = right && previewMax`),只桩掉 IPC 订阅那一层。
//
// 缺的那一格(设计文档 B8):右侧面板**铺满着**、而且
// 铺满前工具条是开着的,这时选「专注」—— 预设关掉右侧面板 ⇒ 铺满结束 ⇒ 让位那条按记账把
// 工具条放了回来,预设当场失效、按钮写「自定」。真 Electron 复现见
// .selena-out/opt1106/bugs/verify-bug-recent-feat/bg2-max-preset.mjs。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LAYOUTS, matchLayout, type LayoutAction } from '../../shared/layouts'
import type { PanelId } from '../../shared/panels'

let presetCb: ((action: LayoutAction) => void) | null = null
;(window as unknown as { api: unknown }).api = {
  shortcuts: {
    onTogglePanel: () => () => {},
    onLayoutPreset: (cb: (action: LayoutAction) => void) => {
      presetCb = cb
      return () => {
        presetCb = null
      }
    }
  }
}
// motion.ts 的 prefersStill 要它;给「少动效」,入场动画那条计时器整条不走。
;(window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: true })
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { usePanels, usePreviewMax, useToolbarYieldsToMax } = await import('./usePanels')
const { currentMessage, resetEcho } = await import('./echo')
type Panels = ReturnType<typeof usePanels>

function layout(id: string): (typeof LAYOUTS)[number] {
  const l = LAYOUTS.find((x) => x.id === id)
  if (!l) throw new Error(`没有 ${id} 这个预设`)
  return l
}
const FOCUS = layout('focus')
const DEV = layout('dev')

let host: HTMLDivElement
let root: Root
let latest: Panels | null = null
/** App 里的 `previewMax`(铺满偏好,和右侧面板开没开互不写对方)。 */
let previewMax = false

function Probe(): null {
  const p = usePanels({})
  // 同 App.tsx:`previewMaxActive = previewOpen && previewMax`。
  useToolbarYieldsToMax(p.open.right && previewMax, p.open.toolbar, p.set)
  latest = p
  return null
}
const render = (): void => act(() => root.render(<Probe />))
/** 点 `.tabbar__max`。 */
const setMax = (v: boolean): void => {
  previewMax = v
  render()
}
const cur = (): Panels => {
  if (!latest) throw new Error('Probe 还没挂上')
  return latest
}
const open = (): Record<PanelId, boolean> => cur().open
const label = (): string => matchLayout(open())?.label ?? '自定'

/** 起点:工具条开着、右侧面板开着、还没铺满(bg2-max-preset 里「先选开发」那一步)。 */
function mountDevLayout(): void {
  localStorage.clear()
  for (const [id, v] of Object.entries(DEV.open)) localStorage.setItem(`selena:panel:${id}`, v ? '1' : '0')
  previewMax = false
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
    root.render(<Probe />)
  })
}

beforeEach(mountDevLayout)
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('铺满让位 —— 对照组(这一格原本就对)', () => {
  it('铺满 ⇒ 工具条收起;再点一次还原 ⇒ 工具条回来', () => {
    expect(open().toolbar).toBe(true)
    setMax(true)
    expect(open().toolbar).toBe(false)
    setMax(false)
    expect(open().toolbar).toBe(true)
    expect(label()).toBe('开发')
  })
})

describe('★ 铺满时选布局预设:预设说了算(B8)', () => {
  it('★ 下拉选「专注」⇒ 四块全收,工具条不被放回来,按钮写「专注」', () => {
    setMax(true)
    expect(open().toolbar).toBe(false) // 前提:铺满真的替他收了工具条
    act(() => cur().apply(FOCUS.open))
    expect(open()).toEqual(FOCUS.open)
    expect(label()).toBe('专注')
  })

  it('★ ⌥M w f(键盘那条,走 onLayoutPreset)⇒ 同上', () => {
    setMax(true)
    expect(open().toolbar).toBe(false)
    const cb = presetCb
    if (!cb) throw new Error('usePanels 没订阅 onLayoutPreset')
    act(() => cb(FOCUS.action))
    expect(open()).toEqual(FOCUS.open)
    expect(label()).toBe('专注')
  })

  it('★ 选完「专注」之后再开右侧(仍是铺满偏好)、再还原 ⇒ 工具条仍是预设定下的「收」', () => {
    setMax(true)
    act(() => cur().apply(FOCUS.open))
    act(() => cur().set('right', true)) // 偏好还是铺满 ⇒ 直接铺满着出来
    expect(open().toolbar).toBe(false)
    setMax(false)
    expect(open().toolbar).toBe(false)
  })

  it('铺满时选「开发」⇒ 工具条照预设开着(铺满期间也开着),还原后仍开着', () => {
    // 这一条防的是另一种修法:选预设时把记账**删掉**。右侧仍开着 ⇒ 仍在铺满 ⇒ 让位那条见
    // 记账没了,会重新记一笔、当场把预设刚打开的工具条又收掉 —— 按钮写「自定」。
    setMax(true)
    act(() => cur().apply(DEV.open))
    expect(open()).toEqual(DEV.open)
    expect(label()).toBe('开发')
    setMax(false)
    expect(open()).toEqual(DEV.open)
  })
})

describe('⌃X 1:只留对话,再按一次照原样还回去', () => {
  const solo = (): void => act(() => cur().toggleSolo())

  it('四块全收;再来一次,开着的还是那几块', () => {
    act(() => cur().set('terminal', true))
    const was = open()
    solo()
    expect(open()).toEqual(FOCUS.open)
    expect(cur().canUnsolo).toBe(true)
    solo()
    expect(open()).toEqual(was)
    expect(cur().canUnsolo).toBe(false)
  })

  it('★ 收掉之后人自己开过一块:那份原样作废,再按是重新收一次', () => {
    solo()
    act(() => cur().set('history', true))
    expect(cur().canUnsolo).toBe(false)
    act(() => cur().set('history', false))
    expect(cur().canUnsolo).toBe(false)
  })
})

describe('右侧铺满 —— 没露着的时候不许翻', () => {
  const shown = { current: (): boolean => true }
  let max: ReturnType<typeof usePreviewMax>
  let box: Root
  function MaxProbe(): null {
    max = usePreviewMax(shown)
    return null
  }
  beforeEach(() => {
    resetEcho()
    box = createRoot(document.createElement('div'))
    act(() => box.render(<MaxProbe />))
  })
  afterEach(() => act(() => box.unmount()))

  it('露着:翻一下、存下来', () => {
    shown.current = () => true
    act(() => max[1]())
    expect([max[0], localStorage.getItem('selena:previewMax')]).toEqual([true, '1'])
    act(() => max[1]())
    expect([max[0], localStorage.getItem('selena:previewMax')]).toEqual([false, '0'])
  })

  it('★ 没露着:值不动、不落盘,底栏说一句', () => {
    shown.current = () => false
    act(() => max[1]())
    expect([max[0], localStorage.getItem('selena:previewMax')]).toEqual([false, null])
    expect(currentMessage()).toContain('右侧面板没露出来')
  })
})
