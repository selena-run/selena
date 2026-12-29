// 只钉 `nextZoomScale` 这个纯函数 —— DOM 那半(回调 ref 接 wheel 监听器)见 preview-zoom.tsx
// 文件头注释,靠 file-preview-pane.test.tsx 里跑起来的组件间接盖到,这里不重复搭 jsdom。
import { describe, expect, it } from 'vitest'
import { nextZoomScale, ZOOM_MAX, ZOOM_MIN } from './preview-zoom'

describe('nextZoomScale', () => {
  it('deltaY 为 0 时倍率不变', () => {
    expect(nextZoomScale(1, 0)).toBe(1)
    expect(nextZoomScale(2.5, 0)).toBe(2.5)
  })

  it('deltaY 为负(触控板张开 / Ctrl+向上滚)= 放大', () => {
    expect(nextZoomScale(1, -50)).toBeGreaterThan(1)
  })

  it('deltaY 为正(触控板捏合 / Ctrl+向下滚)= 缩小', () => {
    expect(nextZoomScale(1, 50)).toBeLessThan(1)
  })

  it('捏合幅度越大,倍率变化越多(单调,和触控板的量纲无关,只看比例)', () => {
    const smaller = nextZoomScale(1, -20)
    const bigger = nextZoomScale(1, -80)
    expect(bigger).toBeGreaterThan(smaller)
  })

  it('放大再怎么捏也不会冲过 ZOOM_MAX', () => {
    expect(nextZoomScale(ZOOM_MAX, -10000)).toBe(ZOOM_MAX)
  })

  it('缩小再怎么捏也不会低于 ZOOM_MIN', () => {
    expect(nextZoomScale(ZOOM_MIN, 10000)).toBe(ZOOM_MIN)
  })

  it('单次小幅度捏合不会一步跳到边界(指数映射,不是钳位到极值的线性跳变)', () => {
    const s = nextZoomScale(1, -50)
    expect(s).toBeGreaterThan(1)
    expect(s).toBeLessThan(ZOOM_MAX)
  })
})
