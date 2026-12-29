// 手写编码器 × 独立解码器(jsqr,本仓已有)往返验证。
//
// 这是这个文件存在的全部理由:一个能被**别人的实现**读回来的编码器,比一个"看起来对"的
// 编码器可信得多。Reed-Solomon、掩码选择、BCH 格式信息这几段人眼审不出对错。

import { describe, it, expect } from 'vitest'
import jsQR from 'jsqr'
import { encodeQr, qrSvg } from './qr'

/** 矩阵 → jsQR 要的 RGBA 位图(带静区,放大 3 倍模拟真实扫描)。 */
function bitmap(m: boolean[][], scale = 3, quiet = 4): { data: Uint8ClampedArray; w: number; h: number } {
  const n = (m.length + quiet * 2) * scale
  const data = new Uint8ClampedArray(n * n * 4).fill(255)
  for (let r = 0; r < m.length; r++) {
    for (let c = 0; c < m.length; c++) {
      if (!m[r]![c]) continue
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const y = (r + quiet) * scale + dy
          const x = (c + quiet) * scale + dx
          const i = (y * n + x) * 4
          data[i] = data[i + 1] = data[i + 2] = 0
        }
      }
    }
  }
  return { data, w: n, h: n }
}

function roundTrip(text: string): string | null {
  const { data, w, h } = bitmap(encodeQr(text))
  return jsQR(data, w, h)?.data ?? null
}

/** 确定性伪随机,免得测试每次跑的是不同用例。 */
function rng(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    return s / 0x7fffffff
  }
}

describe('往返', () => {
  it('真实的配对地址扫得回来', () => {
    const url = 'https://10.144.8.222:7317/#p=ABCDEFGHJKMNPQRSTVWX'
    expect(roundTrip(url)).toBe(url)
  })

  // ⚠️ 带上 `&f=<16>` —— 那是 2026-10-10 加的 CA 指纹(`src/main/phone-auth.ts` 的
  //    `pairingUrl`),真码里一定有。不带着测的话这条"最长载荷"量的是一个比真实情况
  //    短 19 字节的串,等于把版本余量这件事测空了。
  it('最长的可能载荷也扫得回来(最大 IPv4 + 最大端口 + 指纹)', () => {
    const url = `https://255.255.255.255:65535/#p=ABCDEFGHJKMNPQRSTVWX&f=${'a1b2c3d4'.repeat(2)}`
    expect(url.length).toBe(72)
    expect(roundTrip(url)).toBe(url)
  })

  it('200 个随机载荷,一个不漏', () => {
    const rand = rng(20260802)
    const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    const bad: string[] = []
    for (let i = 0; i < 200; i++) {
      const a = `${1 + Math.floor(rand() * 254)}.${Math.floor(rand() * 256)}.${Math.floor(rand() * 256)}.${Math.floor(rand() * 256)}`
      const port = 1024 + Math.floor(rand() * 64000)
      let code = ''
      for (let j = 0; j < 20; j++) code += ALPHABET[Math.floor(rand() * 32)]
      let fp = ''
      for (let j = 0; j < 16; j++) fp += '0123456789abcdef'[Math.floor(rand() * 16)]
      const url = `https://${a}:${port}/#p=${code}&f=${fp}`
      if (roundTrip(url) !== url) bad.push(url)
    }
    expect(bad).toEqual([])
  })

  it('各个版本边界都扫得回来(长度 1 → 106)', () => {
    for (const len of [1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106]) {
      const s = 'A'.repeat(len)
      expect(roundTrip(s), `长度 ${len}`).toBe(s)
    }
  })
})

describe('边界', () => {
  // ★ 截断出来的二维码能扫,但扫出来是个错地址 —— 那比扫不出来糟得多。
  it('超出容量要抛,绝不截断', () => {
    expect(() => encodeQr('A'.repeat(107))).toThrow(/太长/)
  })

  it('非 Latin-1 要抛,不悄悄编错', () => {
    expect(() => encodeQr('配对')).toThrow(/Latin-1/)
  })

  it('矩阵是正方形,尺寸符合 17+4v', () => {
    const m = encodeQr('https://10.144.8.222:7317/#p=ABCDEFGHJKMNPQRSTVWX')
    expect(m.length).toBe(m[0]!.length)
    expect((m.length - 17) % 4).toBe(0)
  })

  it('三个角上有定位图形', () => {
    const m = encodeQr('hello')
    const n = m.length
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
      expect(m[r0]![c0]).toBe(true)
      expect(m[r0 + 1]![c0 + 1]).toBe(false)
      expect(m[r0 + 3]![c0 + 3]).toBe(true)
    }
  })
})

// ── 这一组才是敏感判据 ──────────────────────────────────────────────────────────
// ⚠️ **往返测试不足以证明编码正确**:ECC 能纠掉少量错误,所以一个"开局就吃掉纠错余量"的
// 二维码照样能被 jsQR 读出来 —— 而它在真机上加一点相机噪声就会扫不出来。实测过:把数据
// 排布故意弄坏(整列漏掉 + 另一列写两遍),10 条往返测试**全绿**。
//
// 真正的判据是 **RS 校验子全为零** = 这个码一个错误都没有,纠错能力原封不动留给现场噪声。
// 下面用一份**独立实现**的 GF(256) 和独立推导的保留区来验,不复用被测模块的任何内部函数。
describe('纠错余量没被占用(RS 校验子)', () => {
  const E = new Uint8Array(512)
  const L = new Uint8Array(256)
  {
    let x = 1
    for (let i = 0; i < 255; i++) {
      E[i] = x
      L[x] = i
      x <<= 1
      if (x & 0x100) x ^= 0x11d
    }
    for (let i = 255; i < 512; i++) E[i] = E[i - 255]!
  }
  const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : E[L[a]! + L[b]!]!)

  const BLK: Record<number, [number, number]> = { 1: [1, 16], 2: [1, 28], 3: [1, 44], 4: [2, 32], 5: [2, 43], 6: [4, 27] }
  const ECN: Record<number, number> = { 1: 10, 2: 16, 3: 26, 4: 18, 5: 24, 6: 16 }
  const ALIGNC: Record<number, number> = { 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 }
  const MASKS = [
    (r: number, c: number) => (r + c) % 2 === 0,
    (r: number) => r % 2 === 0,
    (_r: number, c: number) => c % 3 === 0,
    (r: number, c: number) => (r + c) % 3 === 0,
    (r: number, c: number) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r: number, c: number) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r: number, c: number) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r: number, c: number) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ]

  /** 保留区(功能图形),按规范几何独立推导 —— 不问被测模块。 */
  function reservedMap(n: number, version: number): boolean[][] {
    const g = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
    const mark = (r: number, c: number): void => {
      if (r >= 0 && c >= 0 && r < n && c < n) g[r]![c] = true
    }
    for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) mark(r, c)
    for (let r = 0; r < 9; r++) for (let c = n - 8; c < n; c++) mark(r, c)
    for (let r = n - 8; r < n; r++) for (let c = 0; c < 9; c++) mark(r, c)
    for (let i = 0; i < n; i++) {
      mark(6, i)
      mark(i, 6)
    }
    const a = ALIGNC[version]
    if (a !== undefined) for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(a + dr, a + dc)
    return g
  }

  function syndromesNonZero(text: string): { nonZero: number; total: number; version: number } {
    const m = encodeQr(text)
    const n = m.length
    const version = (n - 17) / 4
    const reserved = reservedMap(n, version)

    // 掩码号从格式位反解
    const fb = [m[0]![8], m[1]![8], m[2]![8], m[3]![8], m[4]![8], m[5]![8], m[7]![8], m[8]![8], m[8]![7],
                m[8]![5], m[8]![4], m[8]![3], m[8]![2], m[8]![1], m[8]![0]]
    let fv = 0
    fb.forEach((bit, i) => { if (bit) fv |= 1 << i })
    const mask = ((fv ^ 0b101010000010010) >> 10) & 7

    const bits: number[] = []
    let up = true
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let i = 0; i < n; i++) {
        const row = up ? n - 1 - i : i
        for (const col of [right, right - 1]) {
          if (reserved[row]![col]) continue
          const v = m[row]![col] ? 1 : 0
          bits.push(MASKS[mask]!(row, col) ? v ^ 1 : v)
        }
      }
      up = !up
    }
    const cw: number[] = []
    for (let i = 0; i + 8 <= bits.length; i += 8) {
      let b = 0
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!
      cw.push(b)
    }

    const [nb, dlen] = BLK[version]!
    const ecLen = ECN[version]!
    const dataBlocks: number[][] = Array.from({ length: nb }, () => [])
    const ecBlocks: number[][] = Array.from({ length: nb }, () => [])
    let k = 0
    for (let i = 0; i < dlen; i++) for (let b = 0; b < nb; b++) dataBlocks[b]!.push(cw[k++]!)
    for (let i = 0; i < ecLen; i++) for (let b = 0; b < nb; b++) ecBlocks[b]!.push(cw[k++]!)

    let nonZero = 0
    for (let b = 0; b < nb; b++) {
      const full = [...dataBlocks[b]!, ...ecBlocks[b]!]
      for (let sy = 0; sy < ecLen; sy++) {
        let acc = 0
        for (const byte of full) acc = mul(acc, E[sy]!) ^ byte
        if (acc !== 0) nonZero++
      }
    }
    return { nonZero, total: ecLen * nb, version }
  }

  it.each([
    ['x'],
    ['HELLO'],
    ['https://10.144.8.222:7317/#p=ABCDEFGHJKMNPQRSTVWX'],
    ['A'.repeat(62)],
    ['A'.repeat(106)],
    ['zz9!@#$%^&*()']
  ])('%s 的校验子全为零', (text) => {
    const { nonZero, total } = syndromesNonZero(text)
    expect({ nonZero, total: total > 0 }).toEqual({ nonZero: 0, total: true })
  })
})

describe('SVG 渲染', () => {
  it('是自洽的 SVG,带静区,没有外链', () => {
    const svg = qrSvg('https://10.144.8.222:7317/#p=ABCDEFGHJKMNPQRSTVWX')
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg).toContain('viewBox="0 0 ')
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/) // 除了 xmlns 不许有外链
    // 静区:viewBox 比矩阵大 8(两边各 4)
    const m = encodeQr('https://10.144.8.222:7317/#p=ABCDEFGHJKMNPQRSTVWX')
    expect(svg).toContain(`viewBox="0 0 ${m.length + 8} ${m.length + 8}"`)
  })

  it('渲染出来的 SVG 里模块数和矩阵对得上', () => {
    const m = encodeQr('hello')
    const svg = qrSvg('hello')
    const total = [...svg.matchAll(/width="(\d+)" height="1"/g)].reduce((a, x) => a + Number(x[1]), 0)
    const dark = m.flat().filter(Boolean).length
    expect(total).toBe(dark)
  })
})
