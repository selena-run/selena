import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { beforeAll, describe, expect, it } from 'vitest'
import { LANDSCAPE_H, LANDSCAPE_W } from './layout'
import { checkKindlePng, KINDLE_H, KINDLE_W, ORIENTATIONS, rotateToDevice, type Orientation } from './png'
import type { Raster } from './raster'
import { heroOf, skyOf } from './hero'
import { addDays, CLOCK_L, CLOCK_P, landscapeBase, landscapeClock, portraitBase, portraitClock, sceneFont, spareLandscape, sparePortrait, type Scene } from './scene'
import type { PackFiles } from './render-wire'
import { BLOCK, buildPack, composeScene, sceneOf } from './scene-pack'
import { SAMPLE_PACK, sceneRaster } from './scene-samples'
import { BUDDY, DATE_CHARS, HERO_ORDER, NO_DATE, SAY, SPARE } from './scene-text'

let ra: Raster
let pack: PackFiles
beforeAll(async () => {
  ra = await sceneRaster()
  pack = buildPack(ra, SAMPLE_PACK)
}, 60_000)

/** ttf 的 cmap(format 4 / 12)里有没有这个字。 */
function covers(font: Buffer): (cp: number) => boolean {
  const n = font.readUInt16BE(4)
  let cmap = -1
  for (let i = 0; i < n; i++) if (font.toString('latin1', 12 + i * 16, 16 + i * 16) === 'cmap') cmap = font.readUInt32BE(12 + i * 16 + 8)
  const have = new Set<number>()
  for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
    const t = cmap + font.readUInt32BE(cmap + 4 + i * 8 + 4)
    if (font.readUInt16BE(t) !== 4) continue
    const segs = font.readUInt16BE(t + 6) / 2
    for (let s = 0; s < segs; s++) {
      const end = font.readUInt16BE(t + 14 + s * 2)
      const start = font.readUInt16BE(t + 16 + segs * 2 + s * 2)
      for (let c = start; c <= end && c !== 0xffff; c++) have.add(c)
    }
  }
  return (cp) => have.has(cp)
}

/** 直接整张画出来的像素(设备方向),拿来和拼出来的比。 */
function direct(s: Scene, o: Orientation, hh: string, mm: string): Uint8Array {
  const f = sceneFont(s)
  const min = (a: Uint8Array, ...bs: Uint8Array[]): Uint8Array => a.map((v, i) => Math.min(v, ...bs.map((b) => b[i])))
  if (o === 'portrait') {
    const g = ra.gray(portraitBase(s, ra.family, ra.measure), KINDLE_W, KINDLE_H)
    g.set(ra.gray(portraitClock(f, `${hh}:${mm}`, ra.family, ra.measure), KINDLE_W, CLOCK_P.y1 - CLOCK_P.y0), CLOCK_P.y0 * KINDLE_W)
    return g
  }
  const part = (p: 'h' | 'm', v: string): Uint8Array => ra.gray(landscapeClock(f, p, v, ra.family, ra.measure), LANDSCAPE_W, LANDSCAPE_H)
  return rotateToDevice(min(ra.gray(landscapeBase(s, ra.family, ra.measure), LANDSCAPE_W, LANDSCAPE_H), part('h', hh), part('m', mm)), LANDSCAPE_W, LANDSCAPE_H, o)
}

describe('离线包', () => {
  it.each([
    ['2026-12-26', 'sleep', '20261226l'],
    ['2026-12-27', 'away', '20261227a'],
    [null, 'away', 'anya']
  ] as const)('%s %s:三个方向拼出来的图,和直接整张画的逐像素一样', (date, mood, id) => {
    for (const o of ['portrait', 'landscape_left', 'landscape_right'] as const) {
      for (const [hh, mm] of [['00', '00'], ['08', '05'], ['20', '45'], ['23', '55']]) {
        const png = composeScene(pack, id, o, hh, mm)
        expect(png && checkKindlePng(png)).toBeNull()
        // pngjs 会核每一块的 crc 和整条流
        const d = PNG.sync.read(png as Buffer)
        const want = direct(sceneOf(SAMPLE_PACK, date, mood), o, hh, mm)
        for (let i = 0; i < want.length; i++) if (d.data[i * 4] !== want[i]) throw new Error(`${id} ${o} ${hh}:${mm} 像素 ${i % KINDLE_W},${Math.floor(i / KINDLE_W)}:${d.data[i * 4]} ≠ ${want[i]}`)
      }
    }
  })

  it('每样东西都是整块,索引没指到外面;pack.md5 对得上;同样的输入出同样的包', () => {
    expect(pack['pack.bin'].length % BLOCK).toBe(0)
    const total = pack['pack.bin'].length / BLOCK
    for (const l of pack['pack.idx'].toString().trim().split('\n')) {
      const m = /^(?:clock [kl] \d{4}|(?:\d{8}|any)[la] [plr] (-|[hm]\d\d|clock-[kl]|end)) (\d+) (\d+)$/.exec(l)
      if (!m) throw new Error(`索引里有一行不对:${l}`)
      expect(Number(m[2]) + (m[1] === 'end' ? 288 : Number(m[3]))).toBeLessThanOrEqual(total)
    }
    expect(createHash('md5').update(Buffer.concat([pack.head, pack['pack.bin'], pack['pack.idx']])).digest('hex')).toBe(pack['pack.md5'].toString().trim())
    expect(buildPack(ra, SAMPLE_PACK)['pack.md5']).toEqual(pack['pack.md5'])
  }, 30_000)
})

describe('版面守着的几条', () => {
  const dates = Array.from({ length: 4 }, (_, i) => addDays('2026-12-26', i))
  const conds = [undefined, '晴', '多云', '小雨', '小雪']
  const all = [null, ...dates].flatMap((date) =>
    (['sleep', 'away'] as const).flatMap((mood) =>
      conds.map((condition): Scene => ({ date, mood, note: 'x', days: date && condition ? Array.from({ length: 7 }, (_, i) => ({ date: addDays(date, i), condition, high: -12, low: -20 })) : [] }))
    )
  )

  it('竖版的钟那几行,底图一笔都不画;横版的钟落在自己那几列里,底图在那块地方留白', () => {
    const [h, w] = [KINDLE_W, LANDSCAPE_W]
    for (const s of all) {
      const p = ra.gray(portraitBase(s, ra.family, ra.measure), KINDLE_W, KINDLE_H)
      expect(p.subarray(CLOCK_P.y0 * KINDLE_W, CLOCK_P.y1 * KINDLE_W).every((v) => v === 255)).toBe(true)
      // 设备底下那条字留给 msg.sh
      expect(p.subarray(780 * KINDLE_W).every((v) => v === 255)).toBe(true)
    }
    for (const f of ['k', 'l'] as const) {
      const used = new Uint8Array(h * w)
      for (const [part, vs, x0, x1] of [['h', Array.from({ length: 24 }, (_, i) => i), CLOCK_L.x0, CLOCK_L.xm], ['m', Array.from({ length: 12 }, (_, i) => i * 5), CLOCK_L.xm, CLOCK_L.x1]] as const) {
        for (const v of vs) {
          const g = ra.gray(landscapeClock(f, part, String(v).padStart(2, '0'), ra.family, ra.measure), LANDSCAPE_W, LANDSCAPE_H)
          for (let i = 0; i < g.length; i++) {
            if (g[i] === 255) continue
            const x = i % w
            if (x < x0 || x >= x1) throw new Error(`${f} ${part}${v} 画到了 x=${x},该在 [${x0}, ${x1})`)
            used[i] = 1
          }
        }
      }
      for (const s of all.filter((x) => sceneFont(x) === f)) {
        const b = ra.gray(landscapeBase(s, ra.family, ra.measure), LANDSCAPE_W, LANDSCAPE_H)
        for (let i = 0; i < b.length; i++) if (used[i] && b[i] !== 255) throw new Error(`${s.date} ${s.mood} ${s.days[0]?.condition}:底图 (${i % w}, ${Math.floor(i / w)}) 和钟叠了`)
      }
    }
  }, 60_000)

  it('竖版的钟每个时刻都完整落在自己那几行里', () => {
    for (const f of ['k', 'l'] as const) {
      for (let n = 0; n < 288; n++) {
        const t = `${String(Math.floor(n / 12)).padStart(2, '0')}:${String((n % 12) * 5).padStart(2, '0')}`
        const hh = CLOCK_P.y1 - CLOCK_P.y0
        const g = ra.gray(portraitClock(f, t, ra.family, ra.measure), KINDLE_W, hh)
        const edge = [...g.subarray(0, KINDLE_W), ...g.subarray((hh - 1) * KINDLE_W)]
        expect(edge.every((v) => v === 255)).toBe(true)
      }
    }
  }, 30_000)

  it('可爱字用到的每个字,内嵌的两款字体里都有(改了文案要重跑 tools/subset-fonts.py)', () => {
    const says = HERO_ORDER.flatMap((h) => (['sleep', 'away'] as const).flatMap((m) => Object.values(SAY[h][m]) as string[]))
    says.push(...HERO_ORDER.flatMap((h) => Object.values(BUDDY[h]).flatMap((v) => (typeof v === 'string' ? [v] : (Object.values(v) as string[])))))
    const chars = new Set([...says, NO_DATE, SPARE, DATE_CHARS].join('').replace(/\s/g, ''))
    for (const f of ['ZCOOLKuaiLe-subset.ttf', 'LXGWMarkerGothic-subset.ttf']) {
      const has = covers(readFileSync(join(__dirname, 'fonts', f)))
      expect([...chars].filter((c) => !has(c.codePointAt(0) as number))).toEqual([])
    }
  })
})

describe('死图(离线包拼不出来时用)', () => {
  it('不写时间、日期、天气:不知道会挂多久', () => {
    for (const svg of [sparePortrait('X', ra.measure), spareLandscape('X', ra.measure)]) {
      const words = [...svg.matchAll(/<text[^>]*>([^<]*)</g)].map((m) => m[1]).join('')
      expect(words).toContain(SPARE)
      expect(words).not.toMatch(/\d|星期|今天|°/)
    }
  })

  it('跟脚本一起部署的三张图都在,设备认(600×800 灰度)', () => {
    for (const o of ORIENTATIONS) expect(checkKindlePng(readFileSync(join(__dirname, '..', 'device', 'dash', 'away', `${o}.png`))), o).toBeNull()
  })
})

describe('哪天是谁、什么天气', () => {
  it('四个角色按天轮,连着四天不重样,跨年也接得上', () => {
    const got = Array.from({ length: 9 }, (_, i) => heroOf(addDays('2026-12-27', i)))
    expect(new Set(got.slice(0, 4))).toEqual(new Set(HERO_ORDER))
    expect(got.slice(4, 8)).toEqual(got.slice(0, 4))
    expect(got[8]).toBe(got[0])
  })

  it.each([
    ['晴', 'sunny'],
    ['多云', 'cloudy'],
    ['阴', 'cloudy'],
    ['雷阵雨', 'rain'],
    ['雨夹雪', 'rain'],
    ['大雪', 'snow'],
    [undefined, 'plain']
  ])('%s → %s', (c, want) => expect(skyOf(c)).toBe(want))

  it('那天没有预报:不画天气,写「用完了」那句', () => {
    expect(sceneOf(SAMPLE_PACK, '2026-12-29', 'away')).toMatchObject({ days: [], note: SAMPLE_PACK.expired })
    expect(sceneOf(SAMPLE_PACK, '2026-12-27', 'away')).toMatchObject({ note: SAMPLE_PACK.fetched })
    expect(sceneOf(SAMPLE_PACK, '2026-12-27', 'away').days.map((d) => d.date)).toEqual(['2026-12-27', '2026-12-28'])
  })
})
