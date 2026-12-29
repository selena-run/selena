// 图片预览视图状态的纯函数。DOM 那半(浮条的显隐、ResizeObserver 跟随)见
// image-view.test.tsx,这里只钉数。
import { describe, expect, it } from 'vitest'
import {
  canZoom,
  clampZ,
  displaySize,
  fitScale,
  fmtNatural,
  fmtPercent,
  initialMode,
  nextBg,
  isFit,
  nextFit,
  Z_MAX,
  Z_MIN,
  zoomStep
} from './image-fit'

const view = { w: 800, h: 600 }

describe('fitScale', () => {
  it('完整显示取宽高两条里更紧的那条', () => {
    // 宽 1600 要缩到 0.5,高 1800 要缩到 0.333 ⇒ 整张放得下只能按高那条
    expect(fitScale('whole', { w: 1600, h: 1800 }, view)).toBeCloseTo(600 / 1800)
  })

  it('宽度占满只看宽,高度占满只看高', () => {
    expect(fitScale('width', { w: 1600, h: 1800 }, view)).toBeCloseTo(0.5)
    expect(fitScale('height', { w: 1600, h: 1800 }, view)).toBeCloseTo(600 / 1800)
  })

  it('三档都允许把小图放大 —— 主动点了「完整显示」,一枚 16×16 的图标就该撑满', () => {
    expect(fitScale('whole', { w: 16, h: 16 }, view)).toBeGreaterThan(1)
    expect(fitScale('whole', { w: 200, h: 200 }, view)).toBeCloseTo(3)
  })

  it('比例照样吃上下限的钳位(16×16 撑满 800 宽 = 50 倍,按回 Z_MAX)', () => {
    expect(fitScale('width', { w: 16, h: 16 }, view)).toBe(Z_MAX)
  })

  it('尺寸还没量到时回 1,不回 0 —— 0 会把图画成 0px 宽,和「图裂了」分不开', () => {
    expect(fitScale('whole', { w: 0, h: 0 }, view)).toBe(1)
    expect(fitScale('whole', { w: 100, h: 100 }, { w: 0, h: 0 })).toBe(1)
  })

  it('actual 恒等于 1', () => {
    expect(fitScale('actual', { w: 4000, h: 3000 }, view)).toBe(1)
  })
})

describe('initialMode', () => {
  it('整张按原图像素放得下 ⇒ 1:1(用户拍的板:图标别被自动撑满)', () => {
    expect(initialMode({ w: 16, h: 16 }, view)).toBe('actual')
    expect(initialMode({ w: 800, h: 600 }, view)).toBe('actual')
  })

  it('放不下 ⇒ 完整显示,否则第一眼只有左上角一块', () => {
    expect(initialMode({ w: 801, h: 600 }, view)).toBe('whole')
    expect(initialMode({ w: 4000, h: 3000 }, view)).toBe('whole')
  })

  it('还没量到尺寸时先当大图处理(量到之后组件会再判一次)', () => {
    expect(initialMode({ w: 0, h: 0 }, view)).toBe('whole')
  })
})

describe('nextFit / nextBg 的循环序', () => {
  it('适配档三态循环', () => {
    expect(nextFit('whole')).toBe('width')
    expect(nextFit('width')).toBe('height')
    expect(nextFit('height')).toBe('whole')
  })

  it('自由缩放 / 1:1 进来都从「完整显示」重新起', () => {
    expect(nextFit('free')).toBe('whole')
    expect(nextFit('actual')).toBe('whole')
  })

  // isFit 决定适配那颗按钮画哪枚图标、亮不亮。`free`/`actual` 要是漏进 true,按钮就会在
  // 用户手动放大之后继续高亮,那一位也就不再有意义了。
  it('isFit 只认三个适配档', () => {
    expect(isFit('whole')).toBe(true)
    expect(isFit('width')).toBe(true)
    expect(isFit('height')).toBe(true)
    expect(isFit('actual')).toBe(false)
    expect(isFit('free')).toBe(false)
  })

  it('底色三态循环', () => {
    expect(nextBg('checker')).toBe('light')
    expect(nextBg('light')).toBe('dark')
    expect(nextBg('dark')).toBe('checker')
  })
})

describe('zoomStep', () => {
  it('从档位上出发跳到相邻一档', () => {
    expect(zoomStep(1, 1)).toBe(1.5)
    expect(zoomStep(1, -1)).toBe(0.67)
  })

  it('从档位之间的任意实数出发也一定跳得动 —— 适配档算出来的就是这种数', () => {
    // 0.3333… 落在 0.33 和 0.5 之间,且**紧挨着** 0.33:用"最近的一档"会原地打转,点了没反应
    expect(zoomStep(1 / 3, 1)).toBe(0.5)
    expect(zoomStep(1 / 3, -1)).toBe(0.33)
  })

  it('恰好落在档位上时不会被自己卡住(严格大于 / 严格小于)', () => {
    expect(zoomStep(0.33, 1)).toBe(0.5)
    expect(zoomStep(0.33, -1)).toBe(0.25)
  })

  it('到顶到底就停在边界', () => {
    expect(zoomStep(Z_MAX, 1)).toBe(Z_MAX)
    expect(zoomStep(Z_MIN, -1)).toBe(Z_MIN)
  })
})

describe('canZoom', () => {
  it('到顶到底要说不能 —— 按钮据此置灰', () => {
    expect(canZoom(Z_MAX, 1)).toBe(false)
    expect(canZoom(Z_MAX, -1)).toBe(true)
    expect(canZoom(Z_MIN, -1)).toBe(false)
    expect(canZoom(Z_MIN, 1)).toBe(true)
  })
})

describe('clampZ', () => {
  it('NaN / 0 / 负数都回 1,不让坏数流进布局尺寸', () => {
    expect(clampZ(Number.NaN)).toBe(1)
    expect(clampZ(0)).toBe(1)
    expect(clampZ(-2)).toBe(1)
  })
})

describe('读数与尺寸', () => {
  it('10% 以上取整', () => {
    expect(fmtPercent(1)).toBe('100%')
    expect(fmtPercent(1 / 3)).toBe('33%')
  })

  it('10% 以下给一位小数 —— 整数会把低段好几档压成同一个数,读数跳不动', () => {
    expect(fmtPercent(0.05)).toBe('5%')
    expect(fmtPercent(0.077)).toBe('7.7%')
  })

  it('布局尺寸取整且至少 1px', () => {
    expect(displaySize({ w: 100, h: 50 }, 0.333)).toEqual({ w: 33, h: 17 })
    expect(displaySize({ w: 10, h: 10 }, 0.05)).toEqual({ w: 1, h: 1 })
  })

  it('量不到原图尺寸(无固有尺寸的 SVG)时不编一个数出来', () => {
    expect(fmtNatural({ w: 0, h: 0 })).toBe('')
    expect(fmtNatural({ w: 320, h: 240 })).toBe('320×240')
  })
})
