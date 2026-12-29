// SGR(终端颜色 / 粗细)的状态机。纯函数,两处共用:
//  · src/renderer/src/ansi.ts —— ```ansi 代码块、面板日志的一行 → HTML;
//  · src/shared/log-lines.ts —— 日志流里把颜色折进每一行。
// 放 shared/ 是因为插件宿主只许引 shared/。

export type SgrColor = { idx: number } | { rgb: string } | null
export type SgrStyle = {
  bold: boolean
  dim: boolean
  italic: boolean
  underline: boolean
  inverse: boolean
  strike: boolean
  fg: SgrColor
  bg: SgrColor
}

export const plainStyle = (): SgrStyle => ({
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
  strike: false,
  fg: null,
  bg: null
})

/** xterm 256 色表里 16 以上的那部分(6×6×6 色立方 + 24 级灰)。 */
function xterm256(n: number): string {
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `rgb(${v}, ${v}, ${v})`
  }
  const i = n - 16
  const lv = (k: number): number => (k === 0 ? 0 : 55 + k * 40)
  return `rgb(${lv(Math.floor(i / 36))}, ${lv(Math.floor(i / 6) % 6)}, ${lv(i % 6)})`
}

/** 38 / 48 之后的扩展色,返回 [颜色, 吃掉了几个参数]。 */
function extColor(ps: number[], at: number): [SgrColor, number] {
  if (ps[at] === 5 && ps.length > at + 1) {
    const n = ps[at + 1]
    if (n >= 0 && n <= 255) return [n < 16 ? { idx: n } : { rgb: xterm256(n) }, 2]
    return [null, 2]
  }
  if (ps[at] === 2 && ps.length > at + 3) {
    const [r, g, b] = ps.slice(at + 1, at + 4).map((v) => Math.min(255, Math.max(0, v)))
    return [{ rgb: `rgb(${r}, ${g}, ${b})` }, 4]
  }
  return [null, ps.length - at]
}

/**
 * 冒号写法(ITU T.416):一组就是一个完整的扩展色,`38:5:n` / `38:2:r:g:b` / `38:2:色彩空间:r:g:b`
 * (色彩空间位常常是空的:`38:2::255:0:0`)。规整成分号写法的那几个数。
 */
function colonGroup(g: string): number[] {
  const v = g.split(':').map((x) => (x === '' ? 0 : parseInt(x, 10)))
  if ((v[0] === 38 || v[0] === 48) && v[1] === 2 && v.length >= 6) return [v[0], 2, ...v.slice(v.length - 3)]
  return v
}

/** 在 `st` 上应用一条 SGR 的参数(`ESC[` 和 `m` 之间那段),返回新的样式。 */
export function applySgr(st: SgrStyle, raw: string): SgrStyle {
  const ps =
    raw === ''
      ? [0]
      : raw.split(';').flatMap((g) => (g.includes(':') ? colonGroup(g) : [g === '' ? 0 : parseInt(g, 10)]))
  const s = { ...st }
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]
    if (p === 0) Object.assign(s, plainStyle())
    else if (p === 1) s.bold = true
    else if (p === 2) s.dim = true
    else if (p === 3) s.italic = true
    else if (p === 4) s.underline = true
    else if (p === 7) s.inverse = true
    else if (p === 9) s.strike = true
    else if (p === 22) s.bold = s.dim = false
    else if (p === 23) s.italic = false
    else if (p === 24) s.underline = false
    else if (p === 27) s.inverse = false
    else if (p === 29) s.strike = false
    else if (p >= 30 && p <= 37) s.fg = { idx: p - 30 }
    else if (p >= 90 && p <= 97) s.fg = { idx: p - 90 + 8 }
    else if (p === 39) s.fg = null
    else if (p >= 40 && p <= 47) s.bg = { idx: p - 40 }
    else if (p >= 100 && p <= 107) s.bg = { idx: p - 100 + 8 }
    else if (p === 49) s.bg = null
    else if (p === 38 || p === 48) {
      const [c, used] = extColor(ps, i + 1)
      if (p === 38) s.fg = c
      else s.bg = c
      i += used
    }
  }
  return s
}

/** 样式 → 从零开始的一条完整 SGR(带 `0`,所以不依赖前面是什么颜色)。默认样式就是一条复位。 */
export function sgrOf(s: SgrStyle): string {
  const p = ['0']
  if (s.bold) p.push('1')
  if (s.dim) p.push('2')
  if (s.italic) p.push('3')
  if (s.underline) p.push('4')
  if (s.inverse) p.push('7')
  if (s.strike) p.push('9')
  const color = (c: SgrColor, base: 38 | 48): void => {
    if (!c) return
    if ('idx' in c) p.push(`${base};5;${c.idx}`)
    else p.push(`${base};2;${(c.rgb.match(/\d+/g) ?? []).join(';')}`)
  }
  color(s.fg, 38)
  color(s.bg, 48)
  return `\x1b[${p.join(';')}m`
}
