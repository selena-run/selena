// 草稿纸占多大:铺满,还是只占左 / 右半边。
//
// 放在组件外头有两个理由:收起再打开要还是离开时那个大小(组件一收就卸掉了);⌃X 1 / ⌥M w m 那条
// 「占满 / 还原」由 App 动手,它得问得到、也改得动。

import { useSyncExternalStore } from 'react'

export type ScratchLayout = 'full' | 'left' | 'right'

/** ⌘⇧F 与抬头那颗按钮的循环次序。 */
export const NEXT_LAYOUT: Readonly<Record<ScratchLayout, ScratchLayout>> = { full: 'left', left: 'right', right: 'full' }

let layout: ScratchLayout = 'full'
/** 「占满」之前它在哪半边。`null` = 这会儿的铺满不是那么来的,没有哪儿可还原。 */
let back: 'left' | 'right' | null = null
const subs = new Set<() => void>()

function put(next: ScratchLayout, from: typeof back = null): void {
  layout = next
  back = from
  for (const f of subs) f()
}

export const scratchLayout = (): ScratchLayout => layout
export const cycleScratchLayout = (): void => put(NEXT_LAYOUT[layout])

/** 铺满着,而且还得回去。 */
export const scratchGoesBack = (): boolean => layout === 'full' && back !== null

/** 占满 / 还原。铺满着又没有来处就什么都不做,那句话由 pane-cycle.ts 说。 */
export function toggleScratchMax(): void {
  if (layout !== 'full') put('full', layout)
  else if (back) put(back)
}

export const useScratchLayout = (): ScratchLayout =>
  useSyncExternalStore((f) => {
    subs.add(f)
    return () => subs.delete(f)
  }, scratchLayout)

/** 测试用。 */
export const resetScratchLayout = (): void => put('full')
