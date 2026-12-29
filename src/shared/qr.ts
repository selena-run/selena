// 二维码编码器 —— 只够用,不通用。
//
// 为什么手写而不是加个依赖:①本仓已经有 `jsqr`(解码器),所以这段代码能被一个**独立实现**
// 反解验证,200 个随机载荷往返一遍 —— 这比引一个没人审过的包更可信;②渲染层每加一个依赖都
// 要在 electron-builder.yml 的排除名单里补一行,那张手维护的名单正是会烂掉的东西。
//
// 刻意收窄到够用为止,少一半代码就少一半出错面:
//   · **byte 模式**(我们的载荷是 ASCII URL)
//   · **ECC 档 M**(~15% 冗余,扫电脑屏幕绰绰有余)
//   · **版本 1-6**。配对地址是 `https://<主机>:<端口>/#p=<20>&f=<16>`:纯 IPv4 的最坏情况
//     (`255.255.255.255:65535`)是 72 字符,落在 v5;v6 能到 106 字符。
//     余量用主机名长度来算:`8 + 主机 + 1 + 端口(≤5) + 4 + 20 + 3 + 16 ≤ 106` ⇒ **主机名 ≤ 45 字符**。
//     ⚠️ 那 `&f=` 的 16 个字符是 CA 指纹(`src/main/phone-auth.ts` 的 `pairingUrl`),
//        2026-10-10 加的,它把这条余量从 64 砍到了 45。真要再加字段,先算这道题。
//     **超了就抛**,不截断 —— 截断出来的二维码能扫,但扫出来是个错地址,那比扫不出来糟得多。
//   · v7+ 才需要的「版本信息块」因此整个不用实现。

/** 每个版本的数据码字数(ECC=M)。 */
const DATA_CW: Record<number, number> = { 1: 16, 2: 28, 3: 44, 4: 64, 5: 86, 6: 108 }
/** 每块的纠错码字数(ECC=M)。 */
const EC_PER_BLOCK: Record<number, number> = { 1: 10, 2: 16, 3: 26, 4: 18, 5: 24, 6: 16 }
/** 分块:[组1块数, 组1每块数据码字, 组2块数, 组2每块数据码字]。 */
const BLOCKS: Record<number, [number, number, number, number]> = {
  1: [1, 16, 0, 0],
  2: [1, 28, 0, 0],
  3: [1, 44, 0, 0],
  4: [2, 32, 0, 0],
  5: [2, 43, 0, 0],
  6: [4, 27, 0, 0]
}
/** 对齐图形中心坐标。v1 没有。 */
const ALIGN: Record<number, number[]> = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] }

const MAX_VERSION = 6

// ── GF(256) ───────────────────────────────────────────────────────────────────
// 本原多项式 0x11D,QR 规范指定。

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!
}

/** 生成多项式 x^n 的系数。 */
function generator(n: number): number[] {
  let poly = [1]
  for (let i = 0; i < n; i++) {
    const next = new Array<number>(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ gfMul(poly[j]!, EXP[i]!)
      next[j + 1] = (next[j + 1] ?? 0) ^ poly[j]!
    }
    poly = next
  }
  return poly
}

/**
 * 对一块数据算纠错码字(LFSR 长除法)。
 *
 * ⚠️ `generator()` 按**升幂**存(`poly[k]` 是 x^k 的系数),而这里的除法要的是**降幂**
 * (`gen[0]` = 最高次项)。少这一个 reverse,算出来的纠错码字全错 —— 而症状是"二维码画得
 * 出来、结构完全正常、任何解码器都读不出内容",人眼绝对审不出来。
 * (定位办法记一笔:拿一个可信实现生成同串矩阵,把「每个数据格的取值向量」和「每个码字位的
 * 取值向量」跨 24 个样本做匹配 —— 匹配不上的比例一高,就说明错在数据/RS 而不是排布。)
 */
function rsEncode(data: number[], ecLen: number): number[] {
  const gen = generator(ecLen).reverse()
  const res = new Array<number>(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ res[0]!
    res.shift()
    res.push(0)
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) res[i] = res[i]! ^ gfMul(gen[i + 1]!, factor)
    }
  }
  return res
}

// ── 数据编码 ──────────────────────────────────────────────────────────────────

/** 装得下这段字节的最小版本。装不下就抛。 */
function pickVersion(byteLen: number): number {
  for (let v = 1; v <= MAX_VERSION; v++) {
    // 头部 = 4 位模式 + 8 位长度 = 12 位;终止符至少 0 位。向上取整到码字。
    if (byteLen + 2 <= DATA_CW[v]!) return v
  }
  throw new Error(`二维码载荷太长了(${byteLen} 字节),这个编码器只做到版本 ${MAX_VERSION}`)
}

function encodeData(bytes: number[], version: number): number[] {
  const cap = DATA_CW[version]!
  const bits: number[] = []
  const push = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  push(0b0100, 4) // byte 模式
  push(bytes.length, 8) // v1-9 的 byte 模式长度字段是 8 位
  for (const b of bytes) push(b, 8)

  // 终止符最多 4 位
  for (let i = 0; i < 4 && bits.length < cap * 8; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const cw: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!
    cw.push(b)
  }
  // 填充码字,规范指定的两个值交替
  const PAD = [0xec, 0x11]
  while (cw.length < cap) cw.push(PAD[(cw.length - Math.ceil(bits.length / 8)) % 2]!)
  return cw
}

/** 分块 → 各自算纠错 → 交织。 */
function interleave(data: number[], version: number): number[] {
  const [n1, len1, n2, len2] = BLOCKS[version]!
  const ecLen = EC_PER_BLOCK[version]!
  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let off = 0
  for (let i = 0; i < n1; i++) {
    const b = data.slice(off, off + len1)
    off += len1
    dataBlocks.push(b)
    ecBlocks.push(rsEncode(b, ecLen))
  }
  for (let i = 0; i < n2; i++) {
    const b = data.slice(off, off + len2)
    off += len2
    dataBlocks.push(b)
    ecBlocks.push(rsEncode(b, ecLen))
  }
  const out: number[] = []
  const maxData = Math.max(len1, len2)
  for (let i = 0; i < maxData; i++) {
    for (const b of dataBlocks) if (i < b.length) out.push(b[i]!)
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of ecBlocks) out.push(b[i]!)
  }
  return out
}

// ── 矩阵 ──────────────────────────────────────────────────────────────────────

type Grid = Array<Array<0 | 1 | null>>

function blank(size: number): Grid {
  return Array.from({ length: size }, () => new Array<0 | 1 | null>(size).fill(null))
}

function placeFinder(g: Grid, row: number, col: number): void {
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r
      const cc = col + c
      if (rr < 0 || cc < 0 || rr >= g.length || cc >= g.length) continue
      const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6))
      const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4
      g[rr]![cc] = inRing || inCore ? 1 : 0
    }
  }
}

function placeFunction(g: Grid, version: number): void {
  const size = g.length
  placeFinder(g, 0, 0)
  placeFinder(g, 0, size - 7)
  placeFinder(g, size - 7, 0)

  // 定位线
  for (let i = 8; i < size - 8; i++) {
    const v: 0 | 1 = i % 2 === 0 ? 1 : 0
    g[6]![i] = v
    g[i]![6] = v
  }

  // 对齐图形(与定位图形重叠的跳过)
  const centers = ALIGN[version]!
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          g[r + dr]![c + dc] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0
        }
      }
    }
  }

  // 固定的黑模块
  g[size - 8]![8] = 1

  // 格式信息区先占位(值稍后写),否则数据会被放进去
  for (let i = 0; i < 9; i++) {
    if (g[8]![i] === null) g[8]![i] = 0
    if (g[i]![8] === null) g[i]![8] = 0
  }
  for (let i = 0; i < 8; i++) {
    if (g[8]![size - 1 - i] === null) g[8]![size - 1 - i] = 0
    if (g[size - 1 - i]![8] === null) g[size - 1 - i]![8] = 0
  }
}

/** 哪些格子是功能图形(不放数据、也不参与掩码)。 */
function functionMask(version: number): boolean[][] {
  const size = 17 + 4 * version
  const g = blank(size)
  placeFunction(g, version)
  return g.map((row) => row.map((c) => c !== null))
}

function placeData(g: Grid, reserved: boolean[][], cw: number[]): void {
  const size = g.length
  const bits: number[] = []
  for (const b of cw) for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1)

  let idx = 0
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    // 第 6 列是垂直定位线,整列跳过。⚠️ 必须改**循环变量本身** —— 用一个临时变量代替它的话,
    // 下一轮 `right -= 2` 仍从 6 起算,会把第 4 列走两遍(第一版就是这么错的,全版本都解不出来)。
    if (right === 6) right = 5
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i
      for (const col of [right, right - 1]) {
        if (reserved[row]![col]) continue
        g[row]![col] = ((bits[idx] ?? 0) as 0 | 1)
        idx++
      }
    }
    upward = !upward
  }
}

const MASKS: Array<(r: number, c: number) => boolean> = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
]

/** BCH(15,5) 格式信息。ECC=M 是 0b00。 */
function formatBits(mask: number): number[] {
  const data = (0b00 << 3) | mask
  let v = data << 10
  for (let i = 4; i >= 0; i--) if (v & (1 << (i + 10))) v ^= 0b10100110111 << i
  const out = ((data << 10) | v) ^ 0b101010000010010
  // ⚠️ **LSB 优先**:下面的放置表是按"第 i 位"索引的(bits[0] = 最低位)。
  // 按 MSB 先填就是整串倒过来 —— 症状是解码器连掩码都定不出来,任何内容都读不回来,
  // 而矩阵看上去完全正常(第一版就是这么错的,靠和 segno 逐格 diff 才定位到)。
  const bits: number[] = []
  for (let i = 0; i < 15; i++) bits.push((out >> i) & 1)
  return bits
}

/**
 * 写格式信息(两份,冗余)。
 *
 * ⚠️ **坐标容易搞反**:通行实现(nayuki 等)的 `setFunctionModule(x, y)` 是 **(列, 行)**,
 * 照抄成 `g[行][列]` 就会整个转置 —— 症状是任何解码器都读不出来,而矩阵看着完全正常。
 * 下面一律按 `g[行][列]` 写清楚。
 */
function placeFormat(g: Grid, mask: number): void {
  const size = g.length
  const b = formatBits(mask)
  // 第一份:绕左上角定位图形
  for (let i = 0; i <= 5; i++) g[i]![8] = b[i] as 0 | 1 // 第 8 列,行 0-5
  g[7]![8] = b[6] as 0 | 1
  g[8]![8] = b[7] as 0 | 1
  g[8]![7] = b[8] as 0 | 1
  for (let i = 9; i < 15; i++) g[8]![14 - i] = b[i] as 0 | 1 // 第 8 行,列 5-0
  // 第二份:右上一横 + 左下一竖
  for (let i = 0; i < 8; i++) g[8]![size - 1 - i] = b[i] as 0 | 1
  for (let i = 8; i < 15; i++) g[size - 15 + i]![8] = b[i] as 0 | 1
}

/** 规范的四条罚分规则 —— 掩码选得对,扫起来才稳。 */
function penalty(g: Grid): number {
  const size = g.length
  const at = (r: number, c: number): number => (g[r]![c] === 1 ? 1 : 0)
  let score = 0

  // 规则 1:同色连续 ≥5
  for (let i = 0; i < size; i++) {
    for (const line of [
      (j: number): number => at(i, j),
      (j: number): number => at(j, i)
    ]) {
      let run = 1
      for (let j = 1; j < size; j++) {
        if (line(j) === line(j - 1)) run++
        else {
          if (run >= 5) score += run - 2
          run = 1
        }
      }
      if (run >= 5) score += run - 2
    }
  }

  // 规则 2:2×2 同色
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3
    }
  }

  // 规则 3:1:1:3:1:1 图样(会和定位图形混淆)
  const PAT = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
  const PAT2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
  for (let i = 0; i < size; i++) {
    for (let j = 0; j + 11 <= size; j++) {
      let rowMatch = true
      let colMatch = true
      let rowMatch2 = true
      let colMatch2 = true
      for (let k = 0; k < 11; k++) {
        if (at(i, j + k) !== PAT[k]) rowMatch = false
        if (at(j + k, i) !== PAT[k]) colMatch = false
        if (at(i, j + k) !== PAT2[k]) rowMatch2 = false
        if (at(j + k, i) !== PAT2[k]) colMatch2 = false
      }
      if (rowMatch) score += 40
      if (colMatch) score += 40
      if (rowMatch2) score += 40
      if (colMatch2) score += 40
    }
  }

  // 规则 4:黑白比例偏离 50%
  let dark = 0
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += at(r, c)
  const pct = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(pct - 50) / 5) * 10
  return score
}

/**
 * 把一段文本编成二维码矩阵(true = 深色)。
 * 只支持 Latin-1 可表示的字符 —— 我们的载荷是 ASCII URL,超出就抛,不悄悄编错。
 */
export function encodeQr(text: string): boolean[][] {
  const bytes: number[] = []
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code > 0xff) throw new Error('二维码只支持 Latin-1 字符')
    bytes.push(code)
  }
  const version = pickVersion(bytes.length)
  const cw = interleave(encodeData(bytes, version), version)
  const reserved = functionMask(version)

  let best: Grid | null = null
  let bestScore = Infinity
  for (let m = 0; m < 8; m++) {
    const g = blank(17 + 4 * version)
    placeFunction(g, version)
    placeData(g, reserved, cw)
    for (let r = 0; r < g.length; r++) {
      for (let c = 0; c < g.length; c++) {
        if (!reserved[r]![c] && MASKS[m]!(r, c)) g[r]![c] = (g[r]![c] === 1 ? 0 : 1) as 0 | 1
      }
    }
    placeFormat(g, m)
    const s = penalty(g)
    if (s < bestScore) {
      bestScore = s
      best = g
    }
  }
  return best!.map((row) => row.map((c) => c === 1))
}

/**
 * 渲染成内联 SVG 字符串。
 *
 * 用 SVG 不用 canvas:可缩放、能打印、不用管 ref 和 DPR,而且内联 SVG 元素不受 `img-src`
 * 约束(canvas 转 dataURL 就要了)。
 */
export function qrSvg(text: string, opts: { size?: number; quiet?: number } = {}): string {
  const m = encodeQr(text)
  const quiet = opts.quiet ?? 4 // 规范要求 4 个模块的静区,少了扫不出来
  const n = m.length + quiet * 2
  const px = opts.size ?? 220
  const rects: string[] = []
  for (let r = 0; r < m.length; r++) {
    // 同一行连续的深色合成一个 rect —— 少几百个节点。
    let c = 0
    while (c < m.length) {
      if (!m[r]![c]) {
        c++
        continue
      }
      let w = 1
      while (c + w < m.length && m[r]![c + w]) w++
      rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="${w}" height="1"/>`)
      c += w
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${n} ${n}" ` +
    `shape-rendering="crispEdges" role="img" aria-hidden="true">` +
    `<rect width="${n}" height="${n}" fill="#fff"/><g fill="#000">${rects.join('')}</g></svg>`
  )
}
