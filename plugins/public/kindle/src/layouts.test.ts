import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { findCjkFonts } from './fonts'
import { dashSvg, dashSvgLandscape, LANDSCAPE_H, LANDSCAPE_W, MSG_STRIP, staleFirst, type Measure } from './layout'
import { LAYOUT_IDS } from './layout-ids'
import { focusEvent, LAYOUTS, LOCK_HINT, LOCK_PAGE, LOCK_TITLE, placeBlocks, quotaRest, type Block } from './layouts'
import type { DashEvent, DashModel, DashTodo } from './model'
import { checkKindlePng, KINDLE_H, KINDLE_W } from './png'
import { createRaster } from './raster'
import { renderSet } from './render-set'
import { SAMPLE_BUSY, SAMPLE_EMPTY, SAMPLE_FULL, SAMPLE_LOCK } from './samples'

/** 假量具:汉字 1 个字号宽,其余半个(和 layout.test.ts 同一把)。 */
const fakeMeasure: Measure = (s, size) => Array.from(s).reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? size : size / 2), 0)

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('没找到')
  return v
}

const unescape = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** 每段 <text> 的 (y, 字号, 字, 左右)。 */
function spans(svg: string): { y: number; size: number; text: string; x0: number; x1: number }[] {
  return [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map((m) => {
    const a = m[1]
    const x = Number(must(/ ?x="([\d.-]+)"/.exec(a))[1])
    const y = Number(must(/ y="([\d.-]+)"/.exec(a))[1])
    const size = Number(must(/font-size="(\d+)"/.exec(a))[1])
    const text = unescape(m[2])
    const w = fakeMeasure(text, size, 400)
    const anchor = /text-anchor="(\w+)"/.exec(a)?.[1] ?? 'start'
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x
    return { y, size, text, x0, x1: x0 + w }
  })
}

/** 摘掉天气图标那组 <g transform>(里面是图标自己的坐标),回剩下的和各组的 x。 */
function cutIcons(svg: string): { rest: string; icons: number[] } {
  const icons: number[] = []
  let rest = svg
  for (;;) {
    const m = /<g transform="translate\(([\d.-]+) [^)]*\)">/.exec(rest)
    if (!m) return { rest, icons }
    icons.push(Number(m[1]))
    let depth = 0
    const tag = /<g[\s>]|<\/g>/g
    tag.lastIndex = m.index
    let end = rest.length
    for (let t = tag.exec(rest); t; t = tag.exec(rest)) {
      depth += t[0] === '</g>' ? -1 : 1
      if (depth === 0) {
        end = t.index + 4
        break
      }
    }
    rest = rest.slice(0, m.index) + rest.slice(end)
  }
}

const todos = (n: number, done = 0): DashTodo[] => Array.from({ length: n }, (_, i) => ({ text: `待办${i}`, done: i >= n - done || undefined }))

const MODELS: [string, DashModel][] = [
  ['满屏', SAMPLE_FULL],
  ['排满', SAMPLE_BUSY],
  ['空', SAMPLE_EMPTY],
  ['待办 30 项 + 长备注', { ...SAMPLE_FULL, todos: todos(30, 4), note: '很长'.repeat(60) }],
  ['没天气没额度', { ...SAMPLE_BUSY, weather: null, quotas: [] }],
  ['日程都结束了', { ...SAMPLE_FULL, events: SAMPLE_FULL.events.map((e) => ({ ...e, phase: 'ended' as const })) }]
]

const SAFE = MSG_STRIP + 4

describe.each(LAYOUT_IDS.map((id) => [id]))('版式 %s(假量具)', (id) => {
  const L = LAYOUTS[id]

  it.each(MODELS)('竖版 · %s:600×800,字都在最底 20px(msg.sh)之上、左右不出屏', (_n, m) => {
    const svg = L.portrait(m, 'X', fakeMeasure)
    expect(svg).toContain(`viewBox="0 0 ${KINDLE_W} ${KINDLE_H}"`)
    for (const t of spans(svg)) {
      expect(t.y + t.size / 2, t.text).toBeLessThanOrEqual(KINDLE_H - MSG_STRIP)
      expect(t.x0, t.text).toBeGreaterThanOrEqual(14)
      expect(t.x1, t.text).toBeLessThanOrEqual(KINDLE_W - 14)
    }
  })

  it.each(MODELS)('横版 · %s:800×600,字、框、图标离左右两边至少 24px,不出下沿', (_n, m) => {
    const svg = L.landscape(m, 'X', fakeMeasure)
    expect(svg).toContain(`viewBox="0 0 ${LANDSCAPE_W} ${LANDSCAPE_H}"`)
    for (const t of spans(svg)) {
      expect(t.x0, t.text).toBeGreaterThanOrEqual(SAFE)
      expect(t.x1, t.text).toBeLessThanOrEqual(LANDSCAPE_W - SAFE)
      expect(t.y + t.size / 2, t.text).toBeLessThanOrEqual(LANDSCAPE_H)
    }
    const { rest, icons } = cutIcons(svg)
    for (const x of icons) expect(x, '天气图标').toBeGreaterThanOrEqual(SAFE)
    for (const r of rest.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)) {
      const [x, y, w, h] = [r[1], r[2], r[3], r[4]].map(Number)
      expect(x).toBeGreaterThanOrEqual(SAFE)
      expect(x + w).toBeLessThanOrEqual(LANDSCAPE_W - SAFE)
      expect(y + h).toBeLessThanOrEqual(LANDSCAPE_H)
    }
  })

  it.each(MODELS)('两个方向 · %s:没有大块黑底(README §3.3,墨水屏会留残影)', (_n, m) => {
    for (const svg of [L.portrait(m, 'X', fakeMeasure), L.landscape(m, 'X', fakeMeasure)]) {
      for (const r of svg.matchAll(/<rect [^>]*width="([\d.]+)" height="([\d.]+)"[^>]*fill="#000"/g)) {
        expect(Number(r[1]) * Number(r[2])).toBeLessThan(4000)
      }
    }
  })

  it('待办放不下:显示的 + 「+N 项」= 总数,两个方向都是', () => {
    const m: DashModel = { ...SAMPLE_FULL, todos: todos(30, 4) }
    for (const svg of [L.portrait(m, 'X', fakeMeasure), L.landscape(m, 'X', fakeMeasure)]) {
      const t = spans(svg).map((s) => s.text)
      const shown = t.filter((s) => /^待办\d+$/.test(s)).length
      const more = must(t.find((s) => /^\+\d+ 项/.test(s)))
      expect(more).toMatch(/^\+\d+ 项\(\d 项已完成\)$/)
      expect(shown).toBeGreaterThan(2)
      expect(shown + Number(must(/^\+(\d+)/.exec(more))[1])).toBe(30)
    }
  })

  it('额度数据旧了:「数据旧了」两条都写得出来(放不下也先丢别的)', () => {
    for (const svg of [L.portrait(SAMPLE_BUSY, 'X', fakeMeasure), L.landscape(SAMPLE_BUSY, 'X', fakeMeasure)]) {
      const n = spans(svg).filter((s) => s.text.includes('数据旧了')).length
      expect(n).toBe(2)
    }
  })

  it('文字里的 < & 被转义,SVG 不坏', () => {
    const m: DashModel = { ...SAMPLE_BUSY, todos: [{ text: 'a<b & c' }], events: [{ start: '15:00', end: '16:00', title: 'x<y&z', phase: 'upcoming' }] }
    for (const svg of [L.portrait(m, 'X', fakeMeasure), L.landscape(m, 'X', fakeMeasure)]) {
      expect(svg).toContain('a&lt;b &amp; c')
      expect(svg).not.toMatch(/<b |x<y/)
    }
  })
})

describe('锁屏页(假量具)', () => {
  const long = { ...must(SAMPLE_LOCK.weather), city: '呼伦贝尔', condition: '雷阵雨伴有冰雹', temp: -28, high: -21, low: -35 }
  it.each<[string, DashModel]>([
    ['有天气', SAMPLE_LOCK],
    ['没天气', { ...SAMPLE_LOCK, weather: null }],
    ['天气很长、两位数日期', { ...SAMPLE_LOCK, date: '2026-12-28', weather: long }]
  ])('%s:两个方向都在安全区里,写明是锁屏页', (_n, m) => {
    const cases: [string, number, number, number, number][] = [
      [LOCK_PAGE.portrait(m, 'X', fakeMeasure), KINDLE_W, KINDLE_H - MSG_STRIP, 14, KINDLE_H],
      [LOCK_PAGE.landscape(m, 'X', fakeMeasure), LANDSCAPE_W, LANDSCAPE_H, SAFE, LANDSCAPE_H]
    ]
    for (const [svg, w, bottom, side, h] of cases) {
      expect(svg).toContain(`viewBox="0 0 ${w} ${h}"`)
      const s = spans(svg)
      for (const t of s) {
        expect(t.x0, t.text).toBeGreaterThanOrEqual(side)
        expect(t.x1, t.text).toBeLessThanOrEqual(w - side)
        expect(t.y + t.size / 2, t.text).toBeLessThanOrEqual(bottom)
      }
      for (const x of cutIcons(svg).icons) expect(x).toBeGreaterThanOrEqual(side)
      const texts = s.map((t) => t.text)
      expect(texts).toEqual(expect.arrayContaining([LOCK_TITLE, LOCK_HINT, String(Number(m.date.slice(8)))]))
    }
  })
})

describe('经典版式就是原来那两个函数(登记表没换掉它)', () => {
  it('同一个模型画出来逐字节一样', () => {
    expect(LAYOUTS.classic.portrait(SAMPLE_BUSY, 'X', fakeMeasure)).toBe(dashSvg(SAMPLE_BUSY, 'X', fakeMeasure))
    expect(LAYOUTS.classic.landscape(SAMPLE_BUSY, 'X', fakeMeasure)).toBe(dashSvgLandscape(SAMPLE_BUSY, 'X', fakeMeasure))
  })
})

describe('额度说明', () => {
  it('staleFirst:「数据旧了」挪到最前;没有就原样', () => {
    expect(staleFirst('已用 88% · 重置 15:40 · 数据旧了')).toBe('数据旧了 · 已用 88% · 重置 15:40')
    expect(staleFirst('已用 37% · 重置 12:40')).toBe('已用 37% · 重置 12:40')
  })
  it('quotaRest:旧了的在前,「已用 N%」去掉(旁边已有百分比)', () => {
    expect(quotaRest({ name: 'x', pct: 88, detail: '已用 88% · 重置 15:40 · 数据旧了' })).toBe('数据旧了 · 重置 15:40')
    expect(quotaRest({ name: 'x', pct: 37, detail: '已用 37% · 重置 12:40' })).toBe('重置 12:40')
  })
})

describe('时间轴 placeBlocks', () => {
  const ev = (start: string, end: string | undefined, title = start): DashEvent => ({ start, end, title, phase: 'upcoming' })
  const overlap = (a: Block, b: Block): boolean => a.y0 < b.y1 && b.y0 < a.y1

  it('前后脚接上的(10:00 结束、10:00 开始)不算冲突,各占整宽;块再矮也撑到一行字,但不压下一场', () => {
    // ppm 0.5:30 分钟才 15px,比最矮高度矮
    const b = placeBlocks([ev('10:00', '10:30'), ev('10:30', '11:00'), ev('11:00', '11:30')], 9 * 60, 0.5, 100, 500)
    expect(b.map((x) => x.lanes)).toEqual([1, 1, 1])
    for (let i = 1; i < b.length; i++) expect(overlap(b[i - 1], b[i])).toBe(false)
  })

  it('真重叠的分两列;簇外的不受连累', () => {
    const b = placeBlocks([ev('10:00', '11:30', 'A'), ev('11:00', '11:30', 'B'), ev('14:00', '15:00', 'C')], 9 * 60, 1, 100, 700)
    const by = (t: string): Block => must(b.find((x) => x.e.title === t))
    expect([by('A').lanes, by('B').lanes]).toEqual([2, 2])
    expect(by('A').lane).not.toBe(by('B').lane)
    expect(by('C').lanes).toBe(1)
  })

  it('长会里套两场前后脚的短会:短会共用一列,整簇两列不是三列', () => {
    const b = placeBlocks([ev('10:00', '12:00', 'A'), ev('10:00', '10:30', 'B'), ev('10:30', '11:00', 'C')], 9 * 60, 1, 100, 700)
    const by = (t: string): Block => must(b.find((x) => x.e.title === t))
    expect(b.map((x) => x.lanes)).toEqual([2, 2, 2])
    expect(by('B').lane).toBe(by('C').lane)
    expect(by('A').lane).not.toBe(by('B').lane)
  })

  it('排满的样例:竖向叠着的块必定在同一簇的不同列(画出来不重叠);没写结束的按 30 分钟画', () => {
    const b = placeBlocks(SAMPLE_BUSY.events, 9 * 60, 0.9, 120, 760)
    expect(b.some((x) => x.e.allDay)).toBe(false)
    for (let i = 0; i < b.length; i++) {
      for (let j = i + 1; j < b.length; j++) {
        if (!overlap(b[i], b[j])) continue
        expect(b[i].lanes, `${b[i].e.title} / ${b[j].e.title}`).toBe(b[j].lanes)
        expect(b[i].lane).not.toBe(b[j].lane)
      }
    }
    const rel = must(b.find((x) => x.e.title === '发版窗口'))
    expect(rel.y1 - rel.y0).toBeCloseTo(30 * 0.9, 5)
  })
})

describe('专注版式挑哪一场', () => {
  const e = (start: string, phase: DashEvent['phase'], allDay?: boolean): DashEvent => ({ start, end: undefined, title: start || '全天', phase, allDay })

  it('有钟点的进行中 > 有钟点的下一场 > 没结束的全天;全都结束了就没有', () => {
    expect(focusEvent([e('', 'current', true), e('09:00', 'ended'), e('10:00', 'current')])?.start).toBe('10:00')
    expect(focusEvent([e('', 'current', true), e('09:00', 'ended'), e('16:00', 'upcoming')])?.start).toBe('16:00')
    expect(focusEvent([e('', 'current', true), e('09:00', 'ended')])?.allDay).toBe(true)
    expect(focusEvent([e('09:00', 'ended')])).toBeUndefined()
  })

  it('排满的样例:卡片写 1:1,点名同时进行的那场;全天的进「之后」,结束的不出现', () => {
    for (const svg of [LAYOUTS.focus.portrait(SAMPLE_BUSY, 'X', fakeMeasure), LAYOUTS.focus.landscape(SAMPLE_BUSY, 'X', fakeMeasure)]) {
      const t = spans(svg).map((s) => s.text)
      expect(t).toContain('进行中')
      expect(t.some((s) => s.includes('1:1 与 Leader'))).toBe(true)
      expect(t.some((s) => s.startsWith('同时 14:30'))).toBe(true)
      expect(t.some((s) => s.includes('年终述职周'))).toBe(true)
      expect(t.some((s) => s.includes('团队站会'))).toBe(false)
    }
  })

  it('日程都结束了 / 没有日程:卡片说清楚是哪一种', () => {
    const ended = { ...SAMPLE_FULL, events: SAMPLE_FULL.events.map((x) => ({ ...x, phase: 'ended' as const })) }
    expect(spans(LAYOUTS.focus.portrait(ended, 'X', fakeMeasure)).map((s) => s.text)).toContain('今天的日程都结束了')
    expect(spans(LAYOUTS.focus.portrait(SAMPLE_EMPTY, 'X', fakeMeasure)).map((s) => s.text)).toContain('今天没有日程')
  })
})

const pick = findCjkFonts()

describe.skipIf(!pick)('各版式 → resvg(真字体)', () => {
  it('renderSet 每个版式:三张都是合规 PNG,设备那三张最底 20 行全白,且版式之间画出来确实不同', async () => {
    const font = must(pick) // 只能在 it 里取:skipIf 跳过时 describe 的函数体照样执行
    const wasm = readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'))
    const raster = await createRaster(
      wasm,
      font.files.map((f) => readFileSync(f)),
      font.family
    )
    const seen = new Set<string>()
    for (const id of LAYOUT_IDS) {
      const set = renderSet(raster, SAMPLE_BUSY, id)
      expect(checkKindlePng(set.landscape, KINDLE_H, KINDLE_W), id).toBeNull()
      for (const o of ['portrait', 'landscape_left', 'landscape_right'] as const) {
        expect(checkKindlePng(set.device[o]), `${id} ${o}`).toBeNull()
        const d = PNG.sync.read(set.device[o])
        let bottomInk = 0
        for (let i = (KINDLE_H - MSG_STRIP) * KINDLE_W; i < KINDLE_W * KINDLE_H; i++) if (d.data[i * 4] < 255) bottomInk++
        expect(bottomInk, `${id} ${o}`).toBe(0)
      }
      seen.add(set.device.portrait.toString('base64'))
    }
    // 锁屏页不分版式:选了哪个都是同一张
    const locks = LAYOUT_IDS.map((id) => renderSet(raster, SAMPLE_LOCK, id))
    for (const o of ['portrait', 'landscape_left', 'landscape_right'] as const) expect(checkKindlePng(locks[0].device[o]), `锁屏页 ${o}`).toBeNull()
    expect(new Set(locks.map((s) => s.device.portrait.toString('base64'))).size).toBe(1)
    seen.add(locks[0].device.portrait.toString('base64'))
    expect(seen.size).toBe(LAYOUT_IDS.length + 1)
  }, 60_000)
})
