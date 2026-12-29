// 来源登记表 + 那五枚图标的几何。这份表是**两端共用**的(电脑端 React、手机端拼字符串),
// 所以这里守的是"两边都能照着画出来"这件事,而不是某一端的 DOM。

import { describe, expect, it } from 'vitest'
import { GLYPH_SHAPES, SOURCE_GLYPHS, SOURCE_KINDS, SOURCE_TONES, glyphMarkup, sourceInfo, type GlyphName } from './task-sources'

const TONES = ['info', 'brand-gold', 'muted']

describe('来源登记表', () => {
  it('每个来源都有名字、色档、和一枚**登记过的**图标', () => {
    for (const [kind, s] of Object.entries(SOURCE_KINDS)) {
      expect(s.label, kind).toBeTruthy()
      expect(TONES, kind).toContain(s.tone)
      // 指向一枚不存在的 glyph = 手机端画出个空盒子、电脑端 undefined 组件当场崩
      expect(Object.keys(GLYPH_SHAPES), kind).toContain(s.glyph)
    }
  })

  // ★ `repeat` 和来源图标画在同一行、住在同一张表里,但它讲的是另一件事(这条会重复)。
  //   哪天有人图省事把它填进登记表,屏幕上就会出现一个"来源:重复"。类型已经挡了一道
  //   (`SourceGlyphName`),这条守的是**运行时**的那份数据。
  it('没有哪个来源指向 ↻ —— 它不是出处', () => {
    for (const [kind, s] of Object.entries(SOURCE_KINDS)) {
      expect(s.glyph, kind).not.toBe('repeat')
    }
  })

  // 插件化 1b:核心登记表只留核心自己产的三种;外部来源在 TaskSource 上自报 label/glyph/tone,
  // glyph/tone 只能从固定表里挑 —— 插件给不出核心画不了的东西。
  it('核心登记表只有核心来源,不认识任何厂商', () => {
    expect(Object.keys(SOURCE_KINDS).sort()).toEqual(['ai-daily', 'butler', 'manual'])
  })

  it('外部来源自报名字/图标/色档,照用', () => {
    expect(sourceInfo({ kind: 'x-cal', label: '某某会议', glyph: 'calendar', tone: 'info' })).toEqual({
      label: '某某会议',
      glyph: 'calendar',
      tone: 'info'
    })
  })

  it('自报的 glyph/tone 不在固定表里 → 各自退回兜底,名字照用', () => {
    expect(sourceInfo({ kind: 'x', label: '外头', glyph: 'repeat', tone: 'red' })).toEqual({ label: '外头', glyph: 'dot', tone: 'muted' })
    expect(sourceInfo({ kind: 'x', label: '外头', glyph: '<svg>', tone: 'info' })).toEqual({ label: '外头', glyph: 'dot', tone: 'info' })
  })

  it('核心来源不让外部自报覆盖(防冒充「秘书」换图标)', () => {
    expect(sourceInfo({ kind: 'butler', label: '假的', glyph: 'calendar', tone: 'info' })).toEqual(SOURCE_KINDS.butler)
  })

  it('固定字形表本身:都画得出来,没有 ↻', () => {
    for (const g of SOURCE_GLYPHS) expect(Object.keys(GLYPH_SHAPES)).toContain(g)
    expect(SOURCE_GLYPHS).not.toContain('repeat')
    expect([...SOURCE_TONES].sort()).toEqual([...TONES].sort())
  })

  it('没登记的 kind 有兜底,空 kind 当「手工」', () => {
    expect(sourceInfo('something-new')).toEqual({ label: 'something-new', tone: 'muted', glyph: 'dot' })
    expect(sourceInfo('').label).toBe('手工')
    // 旧数据里有没有 source 字段的 —— 手机端直接把 `t.source?.kind` 递进来
    expect(sourceInfo(undefined).label).toBe('手工')
  })
})

describe('图标几何', () => {
  it('每枚都有形状(空数组 = 一个看不见的图标,行首会空一格)', () => {
    for (const [name, shapes] of Object.entries(GLYPH_SHAPES)) {
      expect(shapes.length, name).toBeGreaterThan(0)
    }
  })

  it('拼出来的 svg 是闭合的、挂了 currentColor、尺寸和 viewBox 对得上', () => {
    // ★ viewBox 必须等于渲染尺寸,否则 1px 的描边落不到像素上(见 ui-shared 的 `Svg` 注释)。
    const svg = glyphMarkup('calendar', 16)
    expect(svg.startsWith('<svg ')).toBe(true)
    expect(svg.endsWith('</svg>')).toBe(true)
    expect(svg).toContain('viewBox="0 0 16 16"')
    expect(svg).toContain('width="16"')
    expect(svg).toContain('stroke="currentColor"')
    // 月历 = 一个圆角框 + 一条横线 + 两根钉
    expect(svg).toContain('<rect x="1.5"')
    expect((svg.match(/<path /g) ?? []).length).toBe(2)
  })

  // 电脑端 2026-08-07 之前自己在 task-row.tsx 里画了一份 ↻。搬过来之后,那边引的必须是这一份
  // —— 这条钉的是"几何还在、形状没被改小",漂移了两块屏就不是同一枚图标了。
  it('↻ 是两截箭头的方环(四条 path,不是一个整圈)', () => {
    const svg = glyphMarkup('repeat')
    expect((svg.match(/<path /g) ?? []).length).toBe(4)
    // 箭头尖那两笔 —— 少了就成了一个没有方向的方框
    expect(svg).toContain('M11 1.5 13.5 4 11 6.5')
    expect(svg).toContain('M5 14.5 2.5 12 5 9.5')
  })

  it('填充的那种(双星)不描边 —— 描边版在 16px 上会糊成一个点', () => {
    const svg = glyphMarkup('sparkles')
    expect((svg.match(/fill="currentColor" stroke="none"/g) ?? []).length).toBe(2)
  })

  it('每枚都拼得出来,而且没有裸的 undefined(属性名写错时最典型的样子)', () => {
    for (const name of Object.keys(GLYPH_SHAPES) as GlyphName[]) {
      const svg = glyphMarkup(name)
      expect(svg, name).not.toContain('undefined')
      expect(svg, name).not.toContain('NaN')
    }
  })
})
