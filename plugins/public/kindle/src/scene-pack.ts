// 离线包:锁屏页 / 离线页往后若干天、每 5 分钟一张,全在 Mac 上压好,设备自己按钟点拼出整张 PNG(scene.sh)。
//
// eips 只认整屏图,而每 5 分钟一张整图、存两周、两种页、三个方向,要几个 GB。这些图之间只有钟点在变,所以按设备上的行
// 切成段,每段单独压好,设备上把当下要的几段首尾接起来就是一张合规的 PNG,不用解码也不用压缩(K3 上只有 busybox):
//
//   head(签名 + IHDR + 一块只含 zlib 头的 IDAT)+ 各段(各是一块完整的 IDAT)+ 收尾(最后一块 IDAT + IEND)
//
// 能这么接,靠三件事:每段自己压、用 FULL_FLUSH 收尾(段与段之间不互相引用,接缝落在字节边界上);每行都不参照别的行
// (filter 0,量过,这些图用它压得也最小);整条流的校验和(adler32)可以由各段的校验和算出来 —— 288 个时刻的收尾块也在 Mac 上算好,设备上查表。
//
// 设备用 dd 取,所以每样东西都占整数个 32 字节的块。段里用「空的存储块」(5 字节,解出来什么都没有)凑齐。

import { createHash } from 'node:crypto'
import { constants, crc32, deflateRawSync } from 'node:zlib'
import { KINDLE_H, KINDLE_W, rotateToDevice, type Orientation } from './png'
import type { Raster } from './raster'
import type { PackFiles, PackInput } from './render-wire'
import type { SceneFont } from './hero'
import { addDays, CLOCK_L, CLOCK_P, landscapeBase, landscapeClock, portraitBase, portraitClock, sceneFont, type Scene } from './scene'
import type { Mood } from './scene-art'
import { LANDSCAPE_H, LANDSCAPE_W } from './layout'

export const BLOCK = 32
/** 几分钟换一张。 */
export const STEP_MIN = 5
const SLOTS = 1440 / STEP_MIN
const MINS = 60 / STEP_MIN
const ROW = KINDLE_W + 1
const pad = (n: number): string => String(n).padStart(2, '0')

export const ORIENT_CODE: Record<Orientation, 'p' | 'l' | 'r'> = { portrait: 'p', landscape_left: 'l', landscape_right: 'r' }
const MOODS: readonly Mood[] = ['sleep', 'away']

const MOD = 65521
interface Adler {
  a: number
  b: number
  len: number
}
function adler(raw: Uint8Array): Adler {
  let a = 1
  let b = 0
  for (let i = 0; i < raw.length; ) {
    // 5552 字节以内不会溢出到要提前取模
    const end = Math.min(i + 5552, raw.length)
    for (; i < end; i++) b += a += raw[i]
    a %= MOD
    b %= MOD
  }
  return { a, b, len: raw.length }
}
const join = (x: Adler, y: Adler): Adler => ({ a: (x.a + y.a + MOD - 1) % MOD, b: (x.b + y.b + ((y.len % MOD) * (x.a + MOD - 1)) % MOD) % MOD, len: x.len + y.len })

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function head(): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(KINDLE_W, 0)
  ihdr.writeUInt32BE(KINDLE_H, 4)
  ihdr[8] = 8
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([0x78, 0x01]))])
}

/** 收尾:两个空块 + 最后一个空块(都是定长 Huffman,一共正好 4 字节)+ adler32,加上 IEND 正好 32 字节。 */
function tail(x: Adler): Buffer {
  const d = Buffer.from([0x02, 0x08, 0x30, 0x00, 0, 0, 0, 0])
  d.writeUInt32BE(x.b * 65536 + x.a, 4)
  return Buffer.concat([chunk('IDAT', d), chunk('IEND', Buffer.alloc(0))])
}

interface Seg extends Adler {
  skip: number
  count: number
}

class Packer {
  readonly parts: Buffer[] = []
  readonly lines: string[] = []
  private at = 0
  private readonly seen = new Map<string, Seg>()

  put(b: Buffer): { skip: number; count: number } {
    if (b.length % BLOCK) throw new Error(`离线包里有一块 ${b.length} 字节,不是 ${BLOCK} 的倍数`)
    const r = { skip: this.at, count: b.length / BLOCK }
    this.parts.push(b)
    this.at += r.count
    return r
  }

  /** 几行灰度(宽 600)压成一段。一样的只存一份。 */
  rows(gray: Uint8Array): Seg {
    const n = gray.length / KINDLE_W
    const raw = Buffer.alloc(n * ROW)
    for (let y = 0; y < n; y++) raw.set(gray.subarray(y * KINDLE_W, (y + 1) * KINDLE_W), y * ROW + 1)
    const id = createHash('sha1').update(raw).digest('base64')
    const old = this.seen.get(id)
    if (old) return old
    const z = deflateRawSync(raw, { level: 6, finishFlush: constants.Z_FULL_FLUSH })
    let k = 0
    while ((12 + z.length + 5 * k) % BLOCK) k++
    const fill = Buffer.alloc(5 * k)
    for (let i = 0; i < k; i++) fill.writeUInt16BE(0xffff, i * 5 + 3)
    const s = { ...this.put(chunk('IDAT', Buffer.concat([z, fill]))), ...adler(raw) }
    this.seen.set(id, s)
    return s
  }

  line(key: string, tag: string, s: { skip: number; count: number }): void {
    this.lines.push(`${key} ${tag} ${s.skip} ${s.count}`)
  }

  /** 一张图的收尾块,288 个时刻排成一片;`count` 写的是这张图一共几段,设备拿它核对有没有少。 */
  tails(key: string, parts: number, at: (slot: number) => Seg[]): void {
    const all: Buffer[] = []
    for (let i = 0; i < SLOTS; i++) {
      const x = at(i).reduce<Adler>(join, { a: 1, b: 0, len: 0 })
      if (x.len !== ROW * KINDLE_H) throw new Error(`离线包 ${key} 第 ${i} 张只有 ${x.len} 字节`)
      all.push(tail(x))
    }
    this.line(key, 'end', { skip: this.put(Buffer.concat(all)).skip, count: parts })
  }
}

/** 横版灰度的 [u0, u1) 列 → 设备上(landscape_left)的那几行。 */
const cols = (g: Uint8Array, u0: number, u1: number): Uint8Array => rotateToDevice(g, LANDSCAPE_W, LANDSCAPE_H, 'landscape_left').slice(u0 * KINDLE_W, u1 * KINDLE_W)

const darker = (a: Uint8Array, b: Uint8Array): Uint8Array => a.map((v, i) => Math.min(v, b[i]))

/** 离线包里某一天某一种页要画的东西。`date` 给 null = 包里没有的那些天。 */
export function sceneOf(i: PackInput, date: string | null, mood: Mood): Scene {
  const days = date ? i.forecast.filter((d) => d.date >= date) : []
  const known = date !== null && days[0]?.date === date
  return { date, mood, days: known ? days : [], note: known ? i.fetched : i.expired }
}

export function buildPack(ra: Raster, i: PackInput): PackFiles {
  const p = new Packer()
  const { family, measure } = ra
  const slot = (n: number): [string, string] => [pad(Math.floor(n / MINS)), pad((n % MINS) * STEP_MIN)]

  // 竖版的钟:和当天画什么无关,一款字体一份
  const clocksP = {} as Record<SceneFont, Seg[]>
  const clocksL = {} as Record<SceneFont, { h: Uint8Array[]; m: Uint8Array[] }>
  for (const f of ['k', 'l'] as const) {
    clocksP[f] = Array.from({ length: SLOTS }, (_, n) => {
      const [h, m] = slot(n)
      const s = p.rows(ra.gray(portraitClock(f, `${h}:${m}`, family, measure), KINDLE_W, CLOCK_P.y1 - CLOCK_P.y0))
      p.line(`clock ${f}`, h + m, s)
      return s
    })
    const [h0, h1] = [CLOCK_L.x0, CLOCK_L.xm]
    const [m0, m1] = [CLOCK_L.xm, CLOCK_L.x1]
    const one = (part: 'h' | 'm', v: string): Uint8Array => cols(ra.gray(landscapeClock(f, part, v, family, measure), LANDSCAPE_W, LANDSCAPE_H), ...((part === 'h' ? [h0, h1] : [m0, m1]) as [number, number]))
    clocksL[f] = { h: Array.from({ length: 24 }, (_, n) => one('h', pad(n))), m: Array.from({ length: MINS }, (_, n) => one('m', pad(n * STEP_MIN))) }
  }

  const { x0, xm, x1 } = CLOCK_L
  for (const date of [...Array.from({ length: i.days }, (_, n) => addDays(i.start, n)), null]) {
    for (const mood of MOODS) {
      const s = sceneOf(i, date, mood)
      const f = sceneFont(s)
      const id = `${date ? date.replaceAll('-', '') : 'any'}${mood === 'sleep' ? 'l' : 'a'}`

      const pg = ra.gray(portraitBase(s, family, measure), KINDLE_W, KINDLE_H)
      const top = p.rows(pg.subarray(0, CLOCK_P.y0 * KINDLE_W))
      const rest = p.rows(pg.subarray(CLOCK_P.y1 * KINDLE_W))
      p.line(`${id} p`, '-', top)
      p.line(`${id} p`, `clock-${f}`, { skip: 0, count: 0 })
      p.line(`${id} p`, '-', rest)
      p.tails(`${id} p`, 3, (n) => [top, clocksP[f][n], rest])

      const lg = ra.gray(landscapeBase(s, family, measure), LANDSCAPE_W, LANDSCAPE_H)
      const l = cols(lg, 0, LANDSCAPE_W)
      const row = (u0: number, u1: number): Uint8Array => l.subarray(u0 * KINDLE_W, u1 * KINDLE_W)
      const bands = { left: row(0, x0), hs: clocksL[f].h.map((c) => darker(row(x0, xm), c)), ms: clocksL[f].m.map((c) => darker(row(xm, x1), c)), right: row(x1, LANDSCAPE_W) }
      for (const o of ['landscape_left', 'landscape_right'] as const) {
        const key = `${id} ${ORIENT_CODE[o]}`
        // 两个横向差 180°:整段倒过来就是另一个方向的那几行
        const put = (g: Uint8Array): Seg => p.rows(o === 'landscape_left' ? g : g.slice().reverse())
        const left = put(bands.left)
        const hs = bands.hs.map(put)
        const ms = bands.ms.map(put)
        const right = put(bands.right)
        const lines = [
          () => p.line(key, '-', left),
          () => hs.forEach((x, n) => p.line(key, `h${pad(n)}`, x)),
          () => ms.forEach((x, n) => p.line(key, `m${pad(n * STEP_MIN)}`, x)),
          () => p.line(key, '-', right)
        ]
        // 行号就是拼的顺序
        for (const l of o === 'landscape_left' ? lines : lines.reverse()) l()
        p.tails(key, 4, (n) => {
          const seq = [left, hs[Math.floor(n / MINS)], ms[n % MINS], right]
          return o === 'landscape_left' ? seq : seq.reverse()
        })
      }
    }
  }
  const bin = Buffer.concat(p.parts)
  const idx = Buffer.from(p.lines.join('\n') + '\n')
  const h = head()
  const md5 = (b: Buffer): string => createHash('md5').update(b).digest('hex')
  return { head: h, 'pack.bin': bin, 'pack.idx': idx, 'pack.md5': Buffer.from(`${md5(Buffer.concat([h, bin, idx]))}\n`) }
}

/** 照设备上 scene.sh 的规矩拼一张(测试拿它和直接画的比,也和脚本拼的比)。 */
export function composeScene(f: PackFiles, scene: string, o: Orientation, hh: string, mm: string): Buffer | null {
  const lines = f['pack.idx'].toString().trim().split('\n').map((l) => l.split(' '))
  const cut = (skip: number, count: number): Buffer => f['pack.bin'].subarray(skip * BLOCK, (skip + count) * BLOCK)
  const m5 = pad(Math.floor(Number(mm) / STEP_MIN) * STEP_MIN)
  const out: Buffer[] = [f.head]
  for (const [id, oc, tag, skip, count] of lines) {
    if (id !== scene || oc !== ORIENT_CODE[o]) continue
    if (tag === '-' || tag === `h${hh}` || tag === `m${m5}`) out.push(cut(Number(skip), Number(count)))
    else if (tag.startsWith('clock-')) {
      const c = lines.find((l) => l[0] === 'clock' && l[1] === tag.slice(6) && l[2] === hh + m5)
      if (!c) return null
      out.push(cut(Number(c[3]), Number(c[4])))
    } else if (tag === 'end') {
      if (out.length - 1 !== Number(count)) return null
      return Buffer.concat([...out, cut(Number(skip) + (Number(hh) * 60 + Number(m5)) / STEP_MIN, 1)])
    }
  }
  return null
}
