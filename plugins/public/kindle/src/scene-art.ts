// 锁屏页 / 离线页上的四个角色:企鹅、猫、天气团子、柴犬。每张都画在 480×320 的框里,地面 y=292,黑线白底,
// 灰只用来点缀(墨水屏大片灰有残影)。线宽 5 是缩到横版 0.79 倍后还有 4px 的数。
//
// 锁屏页和离线页上每个角色两种样子(sleep = 电脑锁着,away = 线断了),每种又按当天天气带道具:晴 = 太阳、墨镜,阴 = 云,
// 雨 = 伞和雨滴,雪 = 围巾、雪花、头顶积雪。plain = 不知道天气,只画角色。
// 看板上用的是 buddySit / buddyPeek(最底下):醒着,不拿插头,背景里的太阳、雨滴、雪花也不画。

export type Mood = 'sleep' | 'away'
export type Sky = 'sunny' | 'cloudy' | 'rain' | 'snow' | 'plain'
export type Hero = 'peng' | 'cat' | 'blob' | 'shiba'

export const ART_W = 480
export const ART_H = 320

const S = 'stroke="#000" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"'
const s = (w: number, c = '#000', fill = 'none'): string => `fill="${fill}" stroke="${c}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round"`
const at = (x: number, y: number, body: string, rot = 0, k = 1): string => `<g transform="translate(${x} ${y}) rotate(${rot}) scale(${k})">${body}</g>`
/** 以地面上的 (x, 292) 为定点缩放:给头顶的伞腾地方。 */
const shrink = (x: number, k: number, body: string): string => at(x * (1 - k), 292 * (1 - k), body, 0, k)
const el = (x: number, y: number, rx: number, ry: number, fill = '#fff', extra = S): string => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}" ${extra}/>`
const flat = (x: number, y: number, rx: number, ry: number, fill: string): string => el(x, y, rx, ry, fill, '')
const ground = `<path d="M34 292h412" ${s(5)}/>`

// ── 五官、小物件 ────────────────────────────────────────────────────────────

const cheek = (x: number, y: number, rx = 13, ry = 8): string => flat(x, y, rx, ry, '#bbb')
const shut = (x: number, y: number, w = 13): string => `<path d="M${x - w} ${y}q${w} ${w * 0.95} ${w * 2} 0" ${s(5)}/>`
const eye = (x: number, y: number, r = 9): string => `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r * 1.2}" fill="#000"/><circle cx="${x + r * 0.35}" cy="${y - r * 0.45}" r="${r * 0.36}" fill="#fff"/>`
/** 墨镜:中心 (x, y),两片镜片相距 2d。 */
const shades = (x: number, y: number, d: number, w = 20): string =>
  `<path d="M${x - d - w - 8} ${y - 8}H${x + d + w + 8}" ${s(6)}/>` +
  [x - d, x + d].map((c) => `<path d="M${c - w} ${y - 9}h${2 * w}v7q0 17 ${-w} 17q${-w} 0 ${-w} -17Z" ${s(5, '#000', '#000')}/><path d="M${c - w + 8} ${y - 3}l7 8" ${s(4, '#fff')}/>`).join('')
const eyes = (m: Mood, sky: Sky, d: number, y: number, r = 9, w = 20): string => (m === 'sleep' ? shut(-d, y, 13) + shut(d, y, 13) : sky === 'sunny' ? shades(0, y, d, w) : eye(-d, y, r) + eye(d, y, r))
const omega = (x: number, y: number, w = 9): string => `<path d="M${x - 2 * w} ${y}q${w} ${w * 1.3} ${2 * w} 0q${w} ${w * 1.3} ${2 * w} 0" ${s(4)}/>`

const star = (x: number, y: number, r: number, fill = '#000'): string => {
  const p: string[] = []
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5
    const q = i % 2 ? r * 0.48 : r
    p.push(`${(x + q * Math.cos(a)).toFixed(1)},${(y + q * Math.sin(a)).toFixed(1)}`)
  }
  return `<polygon points="${p.join(' ')}" fill="${fill}" stroke="${fill}" stroke-width="${r * 0.35}" stroke-linejoin="round"/>`
}
const spark = (x: number, y: number, r: number): string => `<path d="M${x} ${y - r}Q${x} ${y} ${x + r} ${y}Q${x} ${y} ${x} ${y + r}Q${x} ${y} ${x - r} ${y}Q${x} ${y} ${x} ${y - r}Z" fill="#000"/>`
const zzz = (x: number, y: number, k = 1): string =>
  [[0, 0, 26], [26, -28, 36], [62, -64, 48]]
    .map(([a, b, z]) => {
      const q = z * k * 0.62
      return `<path d="M${x + a * k} ${y + b * k - q}h${q}l${-q} ${q}h${q}" ${s(5)}/>`
    })
    .join('')
const moon = (x: number, y: number, r: number): string => `<path d="M${x + r * 0.35} ${y - r}A${r} ${r} 0 1 0 ${x + r} ${y + r * 0.35}A${r * 0.85} ${r * 0.85} 0 0 1 ${x + r * 0.35} ${y - r}Z" fill="#fff" ${S}/>`
/** 拔下来的插头,插脚朝上;(x, y) 是插头底部中点。 */
const plug = (x: number, y: number, k = 1): string => at(x, y, `<path d="M-10 -40v-18M10 -40v-18" ${s(7)}/><path d="M-20 -40h40v16a20 20 0 0 1 -40 0Z" fill="#fff" ${S}/><rect x="-6" y="-6" width="12" height="10" rx="3" fill="#000"/>`, 0, k)
const cable = (d: string): string => `<path d="${d}" ${s(6)}/>`
/** 睡帽:贴在头顶 (x, y),宽 w,帽尖往右垂。 */
const nightcap = (x: number, y: number, w: number): string => {
  const h = w / 2
  return (
    `<path d="M${x - h} ${y}C${x - h * 0.8} ${y - h * 1.5} ${x + h * 0.5} ${y - h * 1.7} ${x + h * 1.45} ${y - h * 0.35}C${x + h} ${y - h * 0.75} ${x + h * 0.95} ${y - h * 0.4} ${x + h} ${y}Z" fill="#ddd" ${S}/>` +
    `<circle cx="${x + h * 1.5}" cy="${y - h * 0.2}" r="${w * 0.1}" fill="#fff" ${S}/><rect x="${x - h * 1.12}" y="${y - w * 0.09}" width="${w * 1.12}" height="${w * 0.18}" rx="${w * 0.09}" fill="#fff" ${S}/>`
  )
}
const question = (x: number, y: number): string => `<path d="M${x} ${y}c0 -30 42 -28 40 -2c-1 17 -20 16 -20 36" ${s(8)}/><circle cx="${x + 20}" cy="${y + 54}" r="5.5"/>`

// ── 天气道具 ────────────────────────────────────────────────────────────────

const drop = (x: number, y: number): string => `<path d="M${x} ${y}c-14 20 -10 30 0 30s14 -10 0 -30Z" ${s(4, '#000', '#fff')}/>`
const drops = (p: Array<[number, number]>): string => p.map(([x, y]) => drop(x, y)).join('')
const flake = (x: number, y: number): string => `<path d="M${x - 11} ${y}h22M${x - 6} ${y - 10}l12 20M${x + 6} ${y - 10}l-12 20" ${s(4)}/>`
const flakes = (p: Array<[number, number]>): string => p.map(([x, y], i) => flake(x, y) + (i % 2 ? `<circle cx="${x + 30}" cy="${y + 24}" r="5" fill="#777"/>` : '')).join('')
/** 天上的小太阳(角落里那个,不是团子)。 */
const littleSun = (x: number, y: number, m: Mood): string =>
  Array.from({ length: 10 }, (_, i) => {
    const a = (i * Math.PI) / 5
    return `<path d="M${(x + 37 * Math.cos(a)).toFixed(1)} ${(y + 37 * Math.sin(a)).toFixed(1)}L${(x + 47 * Math.cos(a)).toFixed(1)} ${(y + 47 * Math.sin(a)).toFixed(1)}" ${s(6, i % 2 ? '#777' : '#000')}/>`
  }).join('') +
  `<circle cx="${x}" cy="${y}" r="27" fill="#fff" ${S}/>` +
  (m === 'sleep' ? `<path d="M${x - 15} ${y - 1}q5 5 10 0M${x + 5} ${y - 1}q5 5 10 0" ${s(4)}/>` : `<circle cx="${x - 9}" cy="${y - 2}" r="3.6"/><circle cx="${x + 9}" cy="${y - 2}" r="3.6"/>`) +
  `<path d="M${x - 5} ${y + 8}q5 5 10 0" ${s(4)}/>`
const cloudBody = (cx: number, cy: number, k: number, lw = 10): string => {
  const c = [[-78, 22, 50], [-34, -30, 62], [40, -22, 56], [84, 24, 46]].map(([x, y, r]) => `<circle cx="${cx + x * k}" cy="${cy + y * k}" r="${r * k}"/>`).join('') + `<rect x="${cx - 124 * k}" y="${cy + 4 * k}" width="${250 * k}" height="${68 * k}" rx="${34 * k}"/>`
  return `<g fill="#000" stroke="#000" stroke-width="${lw}">${c}</g><g fill="#fff">${c}</g>`
}
const littleCloud = (x: number, y: number, k = 0.36): string => cloudBody(x, y, k)
/** 伞面:中心 (0,0) 在伞沿正中,宽 w;柄另画。 */
const canopy = (x: number, y: number, w: number, rot = 0): string =>
  at(x, y, `<path d="M0 -62v-12" ${s(6)}/><path d="M-110 0C-100 -84 100 -84 110 0q-18 -18 -36 0q-19 -18 -37 0q-18 -18 -37 0q-18 -18 -37 0q-18 -18 -37 0q-18 -18 -36 0Z" fill="#ddd" ${S}/><path d="M-37 0Q-34 -40 0 -62Q34 -40 37 0" ${s(4)}/>`, rot, w / 220)
/** 围巾:脖子那一圈(中心 (x, y),半宽 h),尾巴从右边垂下来。 */
const scarf = (x: number, y: number, h: number): string =>
  `<path d="M${x + h * 0.42} ${y + 14}l6 46h24l-6 -52Z" fill="#fff" ${S}/><path d="M${x + h * 0.42 + 8} ${y + 44}h22" ${s(4, '#777')}/>` +
  `<path d="M${x - h} ${y - 8}q${h} 26 ${2 * h} 0l3 22q${-h - 3} 28 ${-2 * h - 6} 0Z" fill="#fff" ${S}/>` +
  [-0.6, -0.2, 0.2, 0.6].map((f) => `<path d="M${x + f * h} ${y + 7 - Math.abs(f) * 7}v16" ${s(6, '#777')}/>`).join('')
/** 头顶那一小堆雪。 */
const snowcap = (x: number, y: number, w: number): string => at(x, y, `<path d="M-50 8C-58 -6 -40 -16 -28 -14C-20 -30 14 -32 24 -18C40 -22 58 -8 50 8Q38 18 26 8Q12 20 -2 9Q-16 20 -28 8Q-40 17 -50 8Z" fill="#fff" ${S}/>`, 0, w / 100)

// ── 猫 ──────────────────────────────────────────────────────────────────────

const catHead = (m: Mood, sky: Sky): string =>
  `<path d="M-84 6C-90 -30 -86 -70 -78 -92Q-73 -102 -64 -94L-34 -66Q0 -76 34 -66L64 -94Q73 -102 78 -92C86 -70 90 -30 84 6C80 48 44 66 0 66C-44 66 -80 48 -84 6Z" fill="#fff" ${S}/>` +
  `<path d="M-68 -74L-66 -48L-48 -60Z M68 -74L66 -48L48 -60Z" fill="#bbb" stroke="#bbb" stroke-width="5" stroke-linejoin="round"/>` +
  `<path d="M0 -70v24M-19 -67l3 18M19 -67l-3 18" ${s(7, '#777')}/>` +
  eyes(m, sky, 38, m === 'away' && sky === 'sunny' ? 2 : 8, 10, 24) +
  cheek(-58, 30) + cheek(58, 30) + `<path d="M-5 20h10l-5 6Z" fill="#000" stroke="#000" stroke-width="3" stroke-linejoin="round"/>` + omega(0, 28, 7) +
  `<path d="M-100 12l-22 -5M-100 26l-22 4M100 12l22 -5M100 26l22 4" ${s(4)}/>`

const catSleep = (sky: Sky): string =>
  (sky === 'plain' ? moon(66, 62, 28) + star(116, 40, 7) + star(34, 120, 5) + star(140, 84, 4)
  : sky === 'sunny' ? littleSun(68, 66, 'sleep') + spark(134, 44, 8) + spark(32, 136, 7)
  : sky === 'cloudy' ? moon(96, 44, 24) + littleCloud(70, 76, 0.4) + star(146, 40, 5)
  : sky === 'rain' ? drops([[38, 128], [400, 40], [440, 100], [372, 96]]) + `<path d="M164 70V250" ${s(7)}/>` + canopy(164, 88, 232, -4)
  : flakes([[56, 54], [92, 92], [196, 60], [36, 146], [434, 62], [420, 140]])) +
  // 合上的笔记本
  ground + `<path d="M70 268h344q10 0 10 10q0 14 -14 14h-336q-14 0 -14 -14q0 -10 10 -10Z" fill="#ddd" ${S}/>` +
  `<path d="M150 268C128 168 218 128 292 138C372 150 398 214 386 268Z" fill="#fff" ${S}/>` +
  `<path d="M292 140l-4 28M322 148l-8 27M350 164l-14 24" ${s(8, '#777')}/>` +
  (sky === 'snow' ? snowcap(318, 140, 92) : '') +
  `<path d="M384 250C440 244 446 190 416 186" ${s(30)}/><path d="M380 251C440 244 446 190 416 186" ${s(20, '#fff')}/>` +
  `<path d="M426 216l12 5M423 197l-2 -9" ${s(6, '#777')}/>` +
  at(168, 210, catHead('sleep', sky), 0, 0.86) +
  (sky === 'snow' ? snowcap(168, 148, 62) : '') +
  el(136, 264, 21, 12) + el(204, 264, 21, 12) +
  (sky === 'rain' ? zzz(296, 124, 0.72) : zzz(276, 104, 0.9))

/** `hold` = 抱着拔下来的插头。 */
const catSit = (sky: Sky, hold = true): string =>
  `<path d="M306 270C372 280 392 226 362 202" ${s(30)}/><path d="M300 269C372 280 392 226 362 202" ${s(20, '#fff')}/><path d="M362 235l16 3M371 214l-10 -8" ${s(6, '#777')}/>` +
  `<path d="M168 290C150 216 184 168 240 168C296 168 330 216 312 290Z" fill="#fff" ${S}/>` +
  `<path d="M308 232l-20 3M311 252l-18 1M172 232l20 3M169 252l18 1" ${s(6, '#777')}/>` +
  (sky === 'snow' ? scarf(240, 184, 66) : '') +
  at(240, 116, catHead('away', sky)) +
  // 线从插头底下绕出去,到地上打个圈,断头在左边
  (hold ? cable('M240 262C240 300 150 262 118 276C78 292 62 244 96 238C128 234 124 284 82 284C58 284 44 280 24 270') + plug(240, 258, 1.05) : '') +
  el(212, 236, 18, 14) + el(268, 236, 18, 14) + el(200, 286, 28, 13) + el(280, 286, 28, 13)

const catAway = (sky: Sky): string => {
  if (sky === 'rain') return ground + drops([[56, 60], [90, 140], [44, 196], [398, 66], [436, 140], [408, 214]]) + `<path d="M318 80V244q0 14 14 12" ${s(6)}/>` + shrink(240, 0.75, catSit(sky)) + canopy(240, 88, 244)
  const sit = ground + catSit(sky)
  if (sky === 'snow') return flakes([[62, 60], [78, 126], [50, 190], [392, 48], [430, 116], [414, 186]]) + sit
  return (
    (sky === 'sunny' ? littleSun(74, 70, 'away') + spark(36, 150, 8)
    : sky === 'cloudy' ? littleCloud(74, 76, 0.42) + littleCloud(424, 176, 0.24)
    : spark(92, 74, 14) + spark(122, 112, 8)) + sit + question(364, 62)
  )
}

// ── 天气团子:它自己就是当天的天气 ──────────────────────────────────────────

const blobFace = (x: number, y: number, m: Mood, d = 34): string =>
  (m === 'sleep' ? shut(x - d, y, 12) + shut(x + d, y, 12) : eye(x - d, y, 9) + eye(x + d, y, 9)) +
  cheek(x - d - 20, y + 20) + cheek(x + d + 20, y + 20) +
  (m === 'sleep' ? `<ellipse cx="${x}" cy="${y + 20}" rx="6" ry="7" fill="#000"/>` : `<path d="M${x - 11} ${y + 14}q11 15 22 0Z" fill="#000" stroke="#000" stroke-width="4" stroke-linejoin="round"/>`)

/** 举着掉下来的插头:插头在 (x, 212),手和线都跟着它。 */
const held = (x: number, stick = false): string => cable(`M${x} 214c0 48 36 22 48 48c12 28 42 22 58 8`) + (stick ? '' : `<path d="M${x - 40} 218l30 -18" ${s(8)}/>`) + plug(x, 212) + el(x - 14, 196, 15, 13)

const BLOB_X = 230

/** 团子自己:晴 = 太阳,雪 = 雪人,其余 = 云。`clear` = 旁边没举插头,那一道光芒也画上。 */
function blobBody(m: Mood, sky: Sky, clear = false): string {
  const X = BLOB_X
  const feet = (d: number): string => el(X - d, 282, 17, 10) + el(X + d, 282, 17, 10)
  let out = ''
  if (sky === 'sunny') {
    const Y = 170
    for (let i = 0; i < 12; i++) {
      // 扎进地面的、和睡帽 / 插头撞上的光芒不画
      if ((i >= 2 && i <= 4) || (m === 'away' && i === 1 && !clear) || (m === 'sleep' && i >= 8)) continue
      const a = (i * Math.PI) / 6
      out += `<path d="M${X + 108 * Math.cos(a)} ${Y + 108 * Math.sin(a)}L${X + 126 * Math.cos(a)} ${Y + 126 * Math.sin(a)}" ${s(11, i % 2 ? '#777' : '#000')}/>`
    }
    out += feet(32) + `<path d="M${X - 32} 255v20M${X + 32} 255v20" ${s(8)}/><circle cx="${X}" cy="${Y}" r="90" fill="#fff" ${S}/>` + blobFace(X, Y + 6, m)
    return out + (m === 'sleep' ? nightcap(X, Y - 62, 118) : '')
  }
  if (sky === 'snow') {
    out += `<circle cx="${X}" cy="226" r="70" fill="#fff" ${S}/><circle cx="${X}" cy="246" r="6"/><circle cx="${X}" cy="270" r="6"/><circle cx="${X}" cy="120" r="74" fill="#fff" ${S}/>` + blobFace(X, 118, m, 30)
    out += `<path d="M${X - 58} 176q58 28 116 0l5 20q-62 30 -126 0Z" fill="#777" ${S}/><path d="M${X + 34} 200l8 46h24l-8 -52Z" fill="#777" ${S}/>`
    return out + (m === 'sleep' ? nightcap(X, 70, 100) : '')
  }
  const Y = 176
  out = feet(34) + `<path d="M${X - 34} 250v24M${X + 34} 250v24" ${s(8)}/>` + cloudBody(X, Y, 0.98) + blobFace(X, Y + 18, m)
  // 下雨天头上是伞,戴不下睡帽
  return out + (m === 'sleep' && sky !== 'rain' ? nightcap(X - 22, Y - 76, 100) : '')
}
const blobUmbrella = (body: string): string => `<path d="M${BLOB_X + 62} 90V270" ${s(7)}/>` + shrink(BLOB_X, 0.8, body) + canopy(BLOB_X, 110, 300)

function blob(m: Mood, sky: Sky): string {
  const X = BLOB_X
  if (sky === 'rain') {
    const fall = drops(m === 'sleep' ? [[40, 90], [76, 170], [36, 230], [436, 190], [400, 230]] : [[40, 90], [76, 170], [36, 220], [400, 70], [440, 140], [402, 176]])
    return ground + fall + blobUmbrella(blobBody(m, sky) + (m === 'sleep' ? '' : held(X + 126))) + (m === 'sleep' ? zzz(396, 130, 0.72) : '')
  }
  const snow = sky === 'snow'
  const out = ground + (snow ? flakes(m === 'sleep' ? [[60, 170], [118, 120], [440, 160], [50, 240], [420, 220]] : [[60, 60], [110, 130], [380, 50], [420, 130], [50, 200], [440, 210]]) : '') + blobBody(m, sky)
  if (m === 'sleep') return out + zzz(366, 116, 0.85) + star(74, 70, 7) + star(110, 36, 5) + star(50, 130, 4)
  return out + (snow ? `<path d="M299 222L346 200" ${s(8)}/>` : '') + held(X + 126, snow) + (snow ? '' : spark(396, 108, 12) + spark(420, 142, 7))
}

// ── 企鹅 ────────────────────────────────────────────────────────────────────

const pengBody = (m: Mood, sky: Sky): string =>
  `<path d="M-74 -10C-104 10 -108 44 -96 60C-84 58 -74 42 -70 30ZM74 -10C104 10 108 44 96 60C84 58 74 42 70 30Z" fill="#777" ${S}/>` +
  `<path d="M0 -112C54 -112 76 -70 78 -18C82 50 66 98 0 98C-66 98 -82 50 -78 -18C-76 -70 -54 -112 0 -112Z" fill="#777" ${S}/>` +
  `<path d="M0 -66C16 -90 60 -78 58 -40C57 -20 50 -14 50 0C66 50 46 90 0 90C-46 90 -66 50 -50 0C-50 -14 -57 -20 -58 -40C-60 -78 -16 -90 0 -66Z" fill="#fff"/>` +
  (sky === 'snow' ? scarf(0, 4, 76) : '') +
  eyes(m, sky, 27, m === 'away' && sky === 'sunny' ? -46 : -42, 9, 19) + cheek(-40, -22, 11, 7) + cheek(40, -22, 11, 7) + `<path d="M-13 -29Q0 -39 13 -29Q0 -11 -13 -29Z" ${s(4, '#000', '#ddd')}/>`
const pengFeet = el(-32, 96, 23, 10, '#ddd') + el(32, 96, 23, 10, '#ddd')
const chick = (sky: Sky): string =>
  `<path d="M0 -50C32 -50 44 -20 42 6C40 32 24 40 0 40C-24 40 -40 32 -42 6C-44 -20 -32 -50 0 -50Z" fill="#ddd" ${S}/>` + flat(-14, -16, 17, 18, '#fff') + flat(14, -16, 17, 18, '#fff') +
  shut(-15, -16, 8) + shut(15, -16, 8) + `<path d="M-6 -6h12l-6 8Z" fill="#000" stroke="#000" stroke-width="3" stroke-linejoin="round"/>` + el(-14, 40, 11, 6) + el(14, 40, 11, 6) + (sky === 'snow' ? snowcap(0, -50, 52) : '')
const floe = (x0: number, x1: number): string => `<path d="M${x0} 272L${x0 + 26} 258H${x1 - 20}L${x1} 274L${x1 - 24} 296H${x0 + 34}Z" fill="#fff" ${S}/>`
const wave = (x: number, y: number, n: number): string => `<path d="M${x} ${y}${'q9 -9 18 0t18 0'.repeat(n)}" ${s(5, '#777')}/>`

const pengSleep = (sky: Sky): string => {
  const bubble = el(230, 154, 17, 17) + `<path d="M222 146q4 -5 9 -5" ${s(3, '#777')}/>`
  const family = at(206, 168, pengFeet + pengBody('sleep', sky)) + (sky === 'rain' ? '' : sky === 'snow' ? snowcap(206, 60, 84) : nightcap(204, 84, 96)) + bubble + at(334, 226, chick(sky))
  const sea = wave(14, 294, 1) + wave(424, 294, 1) + floe(56, 418)
  if (sky === 'rain') return drops([[42, 90], [66, 180], [30, 220], [424, 84], [446, 180], [398, 150]]) + sea + `<path d="M276 90V262" ${s(7)}/>` + shrink(220, 0.78, family) + canopy(240, 102, 290)
  return (
    (sky === 'sunny' ? littleSun(66, 70, 'sleep') + spark(36, 150, 8) + spark(400, 150, 7)
    : sky === 'cloudy' ? moon(92, 48, 24) + littleCloud(66, 82, 0.4) + star(40, 150, 5)
    : sky === 'snow' ? flakes([[60, 56], [100, 116], [40, 176], [428, 116], [300, 40], [428, 196]])
    : moon(60, 66, 26) + star(110, 44, 6) + star(36, 140, 5) + star(398, 150, 5)) + sea + family + (sky === 'snow' ? zzz(330, 128, 0.7) : zzz(316, 104, 0.85))
  )
}

const pengAway = (sky: Sky): string => {
  const rod = `<path d="M222 208L372 66" ${s(8)}/><path d="M372 66Q388 90 386 146" ${s(3)}/>` + el(236, 196, 21, 14, '#777')
  const catchOf = plug(386, 206) + cable('M386 206C386 236 420 226 416 258C414 270 420 276 424 282')
  const sea = wave(8, 298, 1) + wave(300, 286, 4) + wave(330, 304, 3) + floe(36, 288)
  const me = at(156, 168, pengFeet + pengBody('away', sky))
  if (sky === 'rain') return drops([[30, 110], [300, 60], [430, 60], [330, 200], [446, 150]]) + sea + `<path d="M72 84V252" ${s(7)}/>` + shrink(156, 0.79, me) + at(0, 10, rod) + catchOf + canopy(142, 92, 256) + el(74, 214, 15, 13, '#777')
  return (
    (sky === 'sunny' ? littleSun(431, 52, 'away')
    : sky === 'cloudy' ? littleCloud(434, 56, 0.3) + littleCloud(44, 66, 0.24)
    : sky === 'snow' ? flakes([[40, 60], [44, 150], [268, 46], [320, 60], [436, 56], [300, 200]])
    : spark(426, 150, 11)) +
    sea + me + (sky === 'snow' ? snowcap(156, 60, 84) : '') + rod + catchOf + spark(346, 184, 8)
  )
}

// ── 柴犬 ────────────────────────────────────────────────────────────────────

const shibaHead = (m: Mood, sky: Sky): string =>
  `<path d="M-72 -26L-70 -84Q-66 -94 -56 -86L-22 -58ZM72 -26L70 -84Q66 -94 56 -86L22 -58Z" fill="#bbb" ${S}/><path d="M-60 -48L-59 -70L-42 -56ZM60 -48L59 -70L42 -56Z" fill="#fff"/>` +
  `<path d="M0 -64C48 -64 76 -40 80 0C84 44 46 62 0 62C-46 62 -84 44 -80 0C-76 -40 -48 -64 0 -64Z" fill="#bbb" ${S}/>` +
  `<path d="M0 -6C14 -22 46 -10 76 8C78 42 44 59 0 59C-44 59 -78 42 -76 8C-46 -10 -14 -22 0 -6Z" fill="#fff"/>` + flat(-28, -34, 9, 6, '#fff') + flat(28, -34, 9, 6, '#fff') +
  (m === 'sleep' ? shut(-36, -8, 13) + shut(36, -8, 13)
  : sky === 'sunny' ? shades(0, -10, 34, 22)
  : [-34, 34].map((x) => `<circle cx="${x}" cy="-8" r="13" ${s(4, '#000', '#fff')}/><circle cx="${x - 6}" cy="-10" r="6"/>`).join('')) +
  flat(0, 10, 11, 8, '#000') + `<path d="M0 16v8" ${s(4)}/>` + omega(0, 24, 9) + cheek(-56, 22, 11, 7) + cheek(56, 22, 11, 7)

const shibaSleep = (sky: Sky): string =>
  (sky === 'plain' ? moon(400, 58, 26) + star(352, 40, 6) + star(446, 118, 5)
  : sky === 'sunny' ? littleSun(400, 66, 'sleep') + spark(334, 50, 8) + spark(446, 146, 7)
  : sky === 'cloudy' ? moon(424, 44, 24) + littleCloud(394, 80, 0.4) + star(330, 50, 5)
  : sky === 'rain' ? drops([[36, 96], [334, 84], [372, 56], [420, 40], [446, 124]]) + `<path d="M186 70V240" ${s(7)}/>` + canopy(186, 88, 236, 4)
  : flakes([[44, 40], [196, 50], [270, 84], [356, 46], [432, 70], [444, 160]])) +
  `<path d="M150 260C140 170 220 132 292 140C368 150 400 206 384 262Z" fill="#bbb" ${S}/>` +
  // 卷尾巴
  `<path d="M334 176C326 134 376 116 394 146C408 172 380 194 364 178" ${s(32)}/><path d="M334 176C326 134 376 116 394 146C408 172 380 194 364 178" ${s(22, '#fff')}/>` +
  (sky === 'snow' ? snowcap(272, 141, 70) : '') +
  at(172, 196, shibaHead('sleep', sky), -4, 0.94) + (sky === 'snow' ? snowcap(168, 138, 70) : '') +
  `<path d="M64 244Q50 244 54 260L62 280Q66 292 80 292H400Q414 292 418 280L426 260Q430 244 416 244Q396 244 390 254H90Q84 244 64 244Z" fill="#fff" ${S}/>` +
  at(300, 274, `<path d="M-20 0h40" ${s(12, '#777')}/>` + [[-22, -6], [-22, 6], [22, -6], [22, 6]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="8" fill="#777"/>`).join('')) +
  el(136, 252, 22, 12) + el(210, 252, 22, 12) + (sky === 'rain' ? zzz(26, 190, 0.6) : zzz(46, 114, 0.8))

const shibaSit = (sky: Sky): string =>
  `<path d="M286 236C340 236 352 184 318 180C292 180 294 210 314 208" ${s(30)}/><path d="M280 236C340 236 352 184 318 180C292 180 294 210 314 208" ${s(20, '#bbb')}/>` +
  `<path d="M134 290C118 218 150 170 206 170C262 170 294 218 278 290Z" fill="#bbb" ${S}/><path d="M168 290C156 230 170 184 206 184C242 184 256 230 244 290Z" fill="#fff"/><path d="M190 288v-40M222 288v-40" ${s(5)}/>` +
  (sky === 'snow' ? scarf(206, 186, 64) : '') +
  at(206, 122, shibaHead('away', sky)) + el(176, 286, 26, 12) + el(236, 286, 26, 12)

const shibaAway = (sky: Sky): string => {
  // 咬断的线:断口朝着对方,露铜丝
  const bitten =
    cable('M22 274C40 246 62 292 92 270') + `<path d="M92 270l14 -10M93 271l17 0M92 272l12 9" ${s(3)}/>` +
    at(420, 250, plug(0, 0), 20) + cable('M420 250C414 282 392 284 372 274') + `<path d="M372 274l-15 -9M371 275l-17 1M372 276l-11 10" ${s(3)}/>` + `<path d="M352 246l-7 -11M366 240v-13M338 258l-11 -6" ${s(4, '#777')}/>`
  if (sky === 'rain') return ground + drops([[44, 80], [70, 170], [30, 210], [390, 60], [432, 120], [388, 156]]) + `<path d="M284 80V244q0 14 14 12" ${s(6)}/>` + shrink(206, 0.77, shibaSit(sky)) + canopy(206, 90, 248) + bitten
  const sweat = `<path d="M302 70q-15 23 0 29q15 -6 0 -29Z" ${s(4, '#000', '#fff')}/>`
  return (
    (sky === 'sunny' ? littleSun(412, 76, 'away') + spark(66, 90, 10)
    : sky === 'cloudy' ? littleCloud(410, 80, 0.42) + littleCloud(58, 90, 0.26)
    : sky === 'snow' ? flakes([[50, 60], [66, 130], [44, 196], [350, 56], [420, 60], [404, 146]])
    : '') + ground + shibaSit(sky) + (sky === 'snow' ? '' : sweat) + bitten
  )
}

const HEROES: Record<Hero, (m: Mood, sky: Sky) => string> = {
  peng: (m, sky) => (m === 'sleep' ? pengSleep(sky) : pengAway(sky)),
  cat: (m, sky) => (m === 'sleep' ? catSleep(sky) : catAway(sky)),
  blob,
  shiba: (m, sky) => (m === 'sleep' ? shibaSleep(sky) : shibaAway(sky))
}

/** 一张插画(480×320 坐标里的 SVG 片段)。 */
export const sceneArt = (hero: Hero, mood: Mood, sky: Sky): string => HEROES[hero](mood, sky)

// ── 看板上的两种:坐着的全身像、趴在横线上露头 ─────────────────────────────────

/** 全身像的框:左右对称于 x=240,头顶不高过 y=0,脚底在 y=SIT_FOOT;伞和尾巴最远伸到 240±SIT_HALF。 */
export const SIT_FOOT = 296
export const SIT_HALF = 162
const pole = (x: number, y0: number, y1: number): string => `<path d="M${x} ${y0}V${y1}" ${s(6)}/>`

const SIT: Record<Hero, (sky: Sky) => string> = {
  cat: (sky) => (sky === 'rain' ? pole(318, 80, 250) + shrink(240, 0.75, catSit(sky, false)) + canopy(240, 88, 244) : catSit(sky, false)),
  peng: (sky) => {
    const me = at(240, 194, pengFeet + pengBody('away', sky))
    if (sky === 'rain') return pole(326, 90, 284) + shrink(240, 0.8, me) + el(322, 226, 15, 13, '#777') + canopy(240, 104, 250)
    return me + (sky === 'snow' ? snowcap(240, 86, 84) : '')
  },
  shiba: (sky) => at(34, 0, sky === 'rain' ? pole(284, 80, 256) + shrink(206, 0.77, shibaSit(sky)) + canopy(206, 90, 248) : shibaSit(sky)),
  blob: (sky) => at(240 - BLOB_X, 0, sky === 'rain' ? blobUmbrella(blobBody('away', sky)) : blobBody('away', sky, true))
}
export const buddySit = (hero: Hero, sky: Sky): string => SIT[hero](sky)

/** 露头的框:(0, 0) 在横线上,头往上最高 PEEK_TOP,左右各 PEEK_HALF(猫的胡子最宽)。 */
export const PEEK_TOP = 150
export const PEEK_HALF = 125
/** `body` 要在 y=0 处裁掉下半截;`paws` 搭在线上,不裁。 */
export function buddyPeek(hero: Hero, sky: Sky): { body: string; paws: string } {
  const paws = (fill: string, d = 46, rx = 19): string => el(-d, 0, rx, 11, fill) + el(d, 0, rx, 11, fill)
  switch (hero) {
    case 'cat':
      return { body: at(0, -44, catHead('away', sky)), paws: paws('#fff') }
    case 'shiba':
      return { body: at(0, -48, shibaHead('away', sky)), paws: paws('#bbb') }
    case 'peng':
      // 围巾在横线以下,只会露出半条边
      return { body: at(0, -6, pengBody('away', sky === 'snow' ? 'plain' : sky)), paws: paws('#777', 66, 21) }
    case 'blob':
      return { body: at(0, -44, cloudBody(0, 0, 0.84) + blobFace(0, 8, 'away', 32)), paws: paws('#fff') }
  }
}
