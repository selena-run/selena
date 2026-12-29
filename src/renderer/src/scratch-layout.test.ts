import { beforeEach, describe, expect, it } from 'vitest'
import { cycleScratchLayout, resetScratchLayout, scratchGoesBack, scratchLayout, toggleScratchMax } from './scratch-layout'

beforeEach(resetScratchLayout)

describe('草稿纸占多大', () => {
  it('⌘⇧F:铺满 → 左半屏 → 右半屏 → 铺满', () => {
    const seen = [1, 2, 3].map(() => {
      cycleScratchLayout()
      return scratchLayout()
    })
    expect(seen).toEqual(['left', 'right', 'full'])
    expect(scratchGoesBack(), '自己转回铺满的,没有哪儿可还原').toBe(false)
  })

  it.each([1, 2])('★ 占满再还原,回到原来那半边(转了 %i 格)', (n) => {
    for (let i = 0; i < n; i++) cycleScratchLayout()
    const half = scratchLayout()
    toggleScratchMax()
    expect([scratchLayout(), scratchGoesBack()]).toEqual(['full', true])
    toggleScratchMax()
    expect([scratchLayout(), scratchGoesBack()]).toEqual([half, false])
  })

  it('★ 占满之后又自己换过大小,旧的来处就不算数了', () => {
    cycleScratchLayout()
    toggleScratchMax()
    cycleScratchLayout() // → 左半屏
    cycleScratchLayout() // → 右半屏
    cycleScratchLayout() // → 铺满
    expect(scratchGoesBack()).toBe(false)
    toggleScratchMax()
    expect(scratchLayout(), '没有来处就不动').toBe('full')
  })
})
