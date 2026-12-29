import { describe, expect, it } from 'vitest'
import { LAYOUTS } from '../../shared/layouts'
import { layoutLinesVector } from './layout-glyph'

// 改之前 ui-shared.tsx 里写死的三张预设图(LAYOUT_LINE_V + LAYOUT_PRESET_LINES),
// 原样抄在这儿当基准。推广成"按开合现算"之后,三条预设必须逐字画回这三张 —— 它们是逐像素调过的。
const OLD_V = {
  focus: [],
  dev: ['M1.5 5.5H14.5', 'M8 5.5V14.5'],
  full: ['M1.5 4.5H14.5', 'M5.5 4.5V11.5', 'M10.5 4.5V11.5', 'M1.5 11.5H14.5']
}
const sorted = <T,>(xs: T[]): string[] => xs.map((x) => JSON.stringify(x)).sort()

describe('布局图标:三条预设逐字还原改之前那三张图', () => {
  for (const l of LAYOUTS) {
    it(`${l.label}(${l.id})`, () => {
      expect(sorted(layoutLinesVector(l.open))).toEqual(sorted(OLD_V[l.id]))
    })
  }
})

describe('布局图标:自定状态也画得准', () => {
  const none = { toolbar: false, terminal: false, history: false, right: false }

  it('十六种开合两两不同(否则按钮会把两种布局画成同一张图)', () => {
    const seen = new Set<string>()
    for (let m = 0; m < 16; m++) {
      const o = { toolbar: !!(m & 1), terminal: !!(m & 2), history: !!(m & 4), right: !!(m & 8) }
      seen.add(JSON.stringify(sorted(layoutLinesVector(o))))
    }
    expect(seen.size).toBe(16)
  })

  it('只开终端:一根底线,没有竖线', () => {
    expect(layoutLinesVector({ ...none, terminal: true })).toEqual(['M1.5 11.5H14.5'])
  })

  it('只开历史栏:左边一根通到底的竖线', () => {
    expect(layoutLinesVector({ ...none, history: true })).toEqual(['M5.5 1.5V14.5'])
  })

  it('竖线不穿过顶线 / 底线(上下两块是通宽的)', () => {
    const o = { toolbar: true, terminal: true, history: true, right: false }
    expect(layoutLinesVector(o).filter((d) => d.includes('V'))).toEqual(['M5.5 4.5V11.5'])
  })
})
