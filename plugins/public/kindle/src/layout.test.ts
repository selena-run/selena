import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { findCjkFonts } from './fonts'
import { dashSvg, dashSvgLandscape, EDGE_STRIP_H, LANDSCAPE_H, LANDSCAPE_W, MSG_STRIP, type Measure } from './layout'
import type { DashModel, DashTodo } from './model'
import { checkKindlePng, KINDLE_H, KINDLE_W, rotateToDevice } from './png'
import { createRaster } from './raster'
import { renderSet } from './render-set'
import { SAMPLE_EMPTY, SAMPLE_FULL } from './samples'

/** 假量具:汉字 1 个字号宽,其余半个。 */
const fakeMeasure: Measure = (s, size) => Array.from(s).reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? size : size / 2), 0)

/** SVG 里每段 <text> 的 (y, 字号, 字)。 */
function texts(svg: string): { y: number; size: number; text: string }[] {
  return [...svg.matchAll(/<text [^>]*?y="([\d.]+)"[^>]*?font-size="(\d+)"[^>]*>([^<]*)<\/text>/g)].map((m) => ({ y: Number(m[1]), size: Number(m[2]), text: m[3] }))
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('没找到')
  return v
}

const todos = (n: number, done = 0): DashTodo[] => Array.from({ length: n }, (_, i) => ({ text: `待办${i}`, done: i >= n - done || undefined }))

/** 每段 <text> 横向占的 [左, 右](按 text-anchor 和假量具算)。 */
function textSpans(svg: string, measure: Measure): { x0: number; x1: number; text: string }[] {
  return [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map((m) => {
    const a = m[1]
    const x = Number(must(/ ?x="([\d.-]+)"/.exec(a))[1])
    const size = Number(must(/font-size="(\d+)"/.exec(a))[1])
    const w = measure(m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), size, 400)
    const anchor = /text-anchor="(\w+)"/.exec(a)?.[1] ?? 'start'
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x
    return { x0, x1: x0 + w, text: m[2] }
  })
}

/** 把 `<g transform="translate(x y)">…</g>`(按标签配平,里面可以再嵌 <g>)整段摘掉,回剩下的和各组的 x。 */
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

describe('dashSvg(假量具)', () => {
  it('整张 600×800,所有文字都在最底 20px 之上(那一行归 msg.sh)', () => {
    for (const m of [SAMPLE_FULL, SAMPLE_EMPTY, { ...SAMPLE_FULL, note: undefined, quotas: [] }]) {
      const svg = dashSvg(m, 'X', fakeMeasure)
      expect(svg).toContain(`viewBox="0 0 ${KINDLE_W} ${KINDLE_H}"`)
      for (const t of texts(svg)) expect(t.y + t.size / 2, t.text).toBeLessThanOrEqual(KINDLE_H - 20)
    }
  })

  it('待办放不下:最后一行换成「+N 项」,并说清藏起来的里头有几项做完了', () => {
    const m: DashModel = { ...SAMPLE_FULL, todos: todos(12, 3) }
    const t = texts(dashSvg(m, 'X', fakeMeasure)).map((x) => x.text)
    const more = t.find((s) => s.startsWith('+'))
    expect(more).toMatch(/^\+\d+ 项\(3 项已完成\)$/)
    const n = Number(must(/^\+(\d+)/.exec(must(more)))[1])
    expect(t.filter((s) => /^待办\d+$/.test(s)).length + n).toBe(12)
  })

  it('待办刚好放得下就不出「+N 项」', () => {
    const t = texts(dashSvg({ ...SAMPLE_FULL, todos: todos(3) }, 'X', fakeMeasure)).map((x) => x.text)
    expect(t.some((s) => s.startsWith('+'))).toBe(false)
    expect(t.filter((s) => /^待办\d+$/.test(s))).toHaveLength(3)
  })

  it('日程超过 5 项:先丢已结束的,末行「另 N 项」', () => {
    const t = texts(dashSvg(SAMPLE_FULL, 'X', fakeMeasure)).map((x) => x.text)
    expect(t).not.toContain('团队站会')
    expect(t).toContain('产品周会')
    expect(t).toContain('另 2 项(1 项已结束)')
  })

  it('超宽的标题截断加「…」,且截完不超出可用宽度', () => {
    const long = '很长'.repeat(40)
    const svg = dashSvg({ ...SAMPLE_EMPTY, todos: [{ text: long }] }, 'X', fakeMeasure)
    const t = must(texts(svg).find((x) => x.text.startsWith('很长')))
    expect(t.text.endsWith('…')).toBe(true)
    expect(fakeMeasure(t.text, 22)).toBeLessThanOrEqual(KINDLE_W - 40 - 34)
  })

  it('天气细节放不下的整项不要,不截半个词', () => {
    const m: DashModel = { ...SAMPLE_FULL, weather: { ...must(SAMPLE_FULL.weather), details: ['湿度 28%', '空气 良', '西北风 很长很长很长很长的风'] } }
    const line = must(texts(dashSvg(m, 'X', fakeMeasure)).find((x) => x.text.includes('湿度'))).text
    expect(line).not.toContain('…')
    expect(line).not.toContain('西北风')
  })

  it('文字里的 < & 被转义,SVG 不坏', () => {
    const svg = dashSvg({ ...SAMPLE_EMPTY, todos: [{ text: 'a<b & c' }] }, 'X', fakeMeasure)
    expect(svg).toContain('a&lt;b &amp; c')
  })
})

describe('dashSvgLandscape(假量具)', () => {
  // 转到设备上,msg.sh 那 20px 落在横版的最左或最右;字和框离它至少 4px(图标、描边的抗锯齿不碰上)
  const SAFE = MSG_STRIP + 4
  it('800×600;所有字和框离左右两边至少 24px(msg.sh 那 20px + 4px 余量)', () => {
    for (const m of [SAMPLE_FULL, SAMPLE_EMPTY, { ...SAMPLE_FULL, todos: todos(30, 4), note: '很长'.repeat(60) }]) {
      const svg = dashSvgLandscape(m, 'X', fakeMeasure)
      expect(svg).toContain(`viewBox="0 0 ${LANDSCAPE_W} ${LANDSCAPE_H}"`)
      for (const t of textSpans(svg, fakeMeasure)) {
        expect(t.x0, t.text).toBeGreaterThanOrEqual(SAFE)
        expect(t.x1, t.text).toBeLessThanOrEqual(LANDSCAPE_W - SAFE)
      }
      // 天气图标是一组平移过去的图形(组里还嵌着 <g>,坐标是图标自己的):整组摘出来,只核它的落点
      const { rest, icons } = cutIcons(svg)
      for (const x of icons) expect(x, '天气图标').toBeGreaterThanOrEqual(SAFE)
      const rects = [...rest.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g)].map((r) => [Number(r[1]), Number(r[2])])
      expect(rects.length).toBeGreaterThan(0)
      for (const [x, w] of rects) {
        expect(x).toBeGreaterThanOrEqual(SAFE)
        expect(x + w).toBeLessThanOrEqual(LANDSCAPE_W - SAFE)
      }
      for (const t of texts(svg)) expect(t.y + t.size / 2, t.text).toBeLessThanOrEqual(LANDSCAPE_H)
    }
  })

  it('待办在左栏、日程在右栏;待办放不下照样「+N 项」,显示的 + 藏的 = 总数', () => {
    const m: DashModel = { ...SAMPLE_FULL, todos: todos(30, 4) }
    const svg = dashSvgLandscape(m, 'X', fakeMeasure)
    const spans = textSpans(svg, fakeMeasure)
    const mid = LANDSCAPE_W / 2
    const todoSpans = spans.filter((t) => /^待办\d+$/.test(t.text))
    expect(todoSpans.length).toBeGreaterThan(3)
    for (const t of todoSpans) expect(t.x1).toBeLessThanOrEqual(mid)
    const ev = must(spans.find((t) => t.text === '产品周会'))
    expect(ev.x0).toBeGreaterThanOrEqual(mid)
    const more = must(spans.find((t) => t.text.startsWith('+')))
    expect(more.text).toMatch(/^\+\d+ 项\(\d 项已完成\)$/)
    expect(todoSpans.length + Number(must(/^\+(\d+)/.exec(more.text))[1])).toBe(30)
  })
})

describe('横版日程只写开始时刻', () => {
  it('横版:时间列是「09:00」不是「09:00–10:30」,标题比竖版留得多;竖版照旧写起止', () => {
    const land = textSpans(dashSvgLandscape(SAMPLE_FULL, 'X', fakeMeasure), fakeMeasure).map((t) => t.text)
    expect(land).toContain('09:00')
    expect(land.some((t) => /^\d\d:\d\d–\d\d:\d\d$/.test(t))).toBe(false)
    const portrait = texts(dashSvg(SAMPLE_FULL, 'X', fakeMeasure)).map((t) => t.text)
    expect(portrait).toContain('09:00–10:30')
    // 时间列窄了,标题起点往左挪:同一条日程的标题在横版里离时间更近
    const spans = textSpans(dashSvgLandscape(SAMPLE_FULL, 'X', fakeMeasure), fakeMeasure)
    const time = must(spans.find((t) => t.text === '09:00'))
    const title = must(spans.find((t) => t.text.startsWith('产品周会')))
    expect(title.x0 - time.x0).toBeLessThan(fakeMeasure('00:00–00:00', 20, 500))
  })
})

describe('rotateToDevice', () => {
  // 4×3 的横版,每格一个不同的值;转出来是 3 宽 × 4 高
  const w = 4
  const h = 3
  const land = Uint8Array.from({ length: w * h }, (_, i) => i + 1)
  const at = (img: Uint8Array, x: number, y: number): number => img[y * h + x]

  it('landscape_left(逆时针转、键盘在右):横版左上角落在帧缓冲右上角,横版右下角落在左下角', () => {
    const out = rotateToDevice(land, w, h, 'landscape_left')
    expect(at(out, h - 1, 0)).toBe(land[0])
    expect(at(out, 0, w - 1)).toBe(land[w * h - 1])
    // 横版第一行(v=0)沿帧缓冲最右一列从上往下
    expect([0, 1, 2, 3].map((y) => at(out, h - 1, y))).toEqual([1, 2, 3, 4])
  })

  it('landscape_right(顺时针转、键盘在左):横版左上角落在帧缓冲左下角;两个方向互为 180°', () => {
    const l = rotateToDevice(land, w, h, 'landscape_left')
    const r = rotateToDevice(land, w, h, 'landscape_right')
    expect(at(r, 0, w - 1)).toBe(land[0])
    expect(Array.from(r)).toEqual(Array.from(l).reverse())
  })

  it('长度对不上就抛', () => {
    expect(() => rotateToDevice(new Uint8Array(5), w, h, 'landscape_left')).toThrow('对不上')
  })
})

const pick = findCjkFonts()

describe.skipIf(!pick)('dashSvg → resvg(真字体)', () => {
  it('满屏样例:合规 PNG,最底 20 行全白,上面确实有字', async () => {
    const font = must(pick) // 只能在 it 里取:skipIf 跳过时 describe 的函数体照样执行
    const wasm = readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'))
    const raster = await createRaster(
      wasm,
      font.files.map((f) => readFileSync(f)),
      font.family
    )
    for (const m of [SAMPLE_FULL, SAMPLE_EMPTY]) {
      const png = raster.png(dashSvg(m, raster.family, raster.measure))
      expect(checkKindlePng(png)).toBeNull()
      const d = PNG.sync.read(png)
      let bottomInk = 0
      let ink = 0
      for (let y = 0; y < KINDLE_H; y++) {
        for (let x = 0; x < KINDLE_W; x++) {
          if (d.data[(y * KINDLE_W + x) * 4] < 255) {
            if (y >= KINDLE_H - 20) bottomInk++
            else ink++
          }
        }
      }
      expect(bottomInk).toBe(0)
      expect(ink).toBeGreaterThan(3000)
    }
  }, 30_000)

  it('renderSet:竖版和单画的一样;两张横的合规、各自 msg.sh 那一条(最底 20 行)全白,且就是横版转过去的', async () => {
    const font = must(pick)
    const wasm = readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'))
    const raster = await createRaster(
      wasm,
      font.files.map((f) => readFileSync(f)),
      font.family
    )
    const set = renderSet(raster, SAMPLE_FULL)
    expect(set.device.portrait).toEqual(raster.png(dashSvg(SAMPLE_FULL, raster.family, raster.measure)))
    expect(checkKindlePng(set.landscape, KINDLE_H, KINDLE_W)).toBeNull()
    const land = PNG.sync.read(set.landscape)
    const landGray = Uint8Array.from({ length: LANDSCAPE_W * LANDSCAPE_H }, (_, i) => land.data[i * 4])
    let landInk = 0
    for (const v of landGray) if (v < 255) landInk++
    expect(landInk).toBeGreaterThan(3000)
    for (const o of ['landscape_left', 'landscape_right'] as const) {
      expect(checkKindlePng(set.device[o])).toBeNull()
      const d = PNG.sync.read(set.device[o])
      const gray = Uint8Array.from({ length: KINDLE_W * KINDLE_H }, (_, i) => d.data[i * 4])
      expect(Array.from(gray)).toEqual(Array.from(rotateToDevice(landGray, LANDSCAPE_W, LANDSCAPE_H, o)))
      let bottomInk = 0
      for (let i = (KINDLE_H - 20) * KINDLE_W; i < gray.length; i++) if (gray[i] < 255) bottomInk++
      expect(bottomInk, o).toBe(0)
    }
    // 转到头的提示图:合规;msg.sh 那条照样全白;和横版只差在最底下 EDGE_STRIP_H 行,而那一条里确实画了东西
    const cut = (LANDSCAPE_H - EDGE_STRIP_H) * LANDSCAPE_W
    for (const o of ['landscape_left', 'landscape_right'] as const) {
      const e = set.device[`${o}_edge`]
      expect(checkKindlePng(e), o).toBeNull()
      const d = PNG.sync.read(e)
      const gray = Uint8Array.from({ length: KINDLE_W * KINDLE_H }, (_, i) => d.data[i * 4])
      let bottomInk = 0
      for (let i = (KINDLE_H - MSG_STRIP) * KINDLE_W; i < gray.length; i++) if (gray[i] < 255) bottomInk++
      expect(bottomInk, o).toBe(0)
      // 转回横版坐标再比
      const back = new Uint8Array(LANDSCAPE_W * LANDSCAPE_H)
      for (let v = 0; v < LANDSCAPE_H; v++) {
        for (let u = 0; u < LANDSCAPE_W; u++) {
          // landscape_left:u = y,v = h−1−x;landscape_right:u = w−1−y,v = x(见 png.ts)
          const [x, y] = o === 'landscape_left' ? [LANDSCAPE_H - 1 - v, u] : [v, LANDSCAPE_W - 1 - u]
          back[v * LANDSCAPE_W + u] = gray[y * KINDLE_W + x]
        }
      }
      expect(Array.from(back.subarray(0, cut)), o).toEqual(Array.from(landGray.subarray(0, cut)))
      let barInk = 0
      for (let i = cut; i < back.length; i++) if (back[i] < 128) barInk++
      expect(barInk, o).toBeGreaterThan(20000)
    }
  }, 30_000)
})
