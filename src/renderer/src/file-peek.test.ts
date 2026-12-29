import { describe, expect, it } from 'vitest'
import { peekFromRead, placePeek, type Rect } from './file-peek-model'

const read = (content: string, extra: Partial<{ truncated: boolean; binary: boolean; bytes: number }> = {}) => ({
  content,
  truncated: false,
  binary: false,
  bytes: content.length,
  mtime: 1,
  ...extra
})

describe('peekFromRead —— fs.read 的结果 → 卡里画什么', () => {
  it('读不到 ⇒ missing', () => {
    expect(peekFromRead(null)).toEqual({ kind: 'missing' })
  })

  it('二进制和太大分开报(合成一句的话一半时候是假话)', () => {
    expect(peekFromRead(read('', { truncated: true, binary: true, bytes: 900 }))).toEqual({ kind: 'binary', bytes: 900 })
    expect(peekFromRead(read('', { truncated: true, binary: false, bytes: 2e7 }))).toEqual({ kind: 'big', bytes: 2e7 })
  })

  it('只给开头 N 行,但 total 照实报全文行数', () => {
    const body = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const d = peekFromRead(read(body), 36)
    expect(d.kind).toBe('text')
    if (d.kind !== 'text') return
    expect(d.lines).toHaveLength(36)
    expect(d.lines[0]).toBe('line 1')
    expect(d.lines[35]).toBe('line 36')
    // 末尾换行不算一行:50 行就是 50,不是 51。
    expect(d.total).toBe(50)
  })

  it('不足 N 行的全给;CRLF 不在行尾留 \\r', () => {
    const d = peekFromRead(read('a\r\nb\r\nc'), 36)
    expect(d).toMatchObject({ kind: 'text', lines: ['a', 'b', 'c'], total: 3 })
  })

  it('空文件是 0 行,不是一行空串', () => {
    expect(peekFromRead(read(''))).toMatchObject({ kind: 'text', lines: [], total: 0 })
    expect(peekFromRead(read('\n'))).toMatchObject({ kind: 'text', lines: [], total: 0 })
  })
})

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom })

describe('placePeek —— 按浮层四周实际剩多少地方挑位置', () => {
  const view = { w: 1400, h: 900 }
  const card = { w: 460, h: 300 }

  it('会话区占满窗口(浮层贴右下):左边大 ⇒ 左侧,右缘离浮层左缘留 gap,卡头和那一行齐平', () => {
    const p = placePeek(rect(906, 500, 1374, 524), rect(900, 300, 1380, 800), card, view)
    expect(p.side).toBe('left')
    expect(p.left + p.w).toBe(900 - 8)
    expect(p.w).toBe(460)
    expect(p.top).toBe(492)
  })

  it('会话区在左半屏(浮层在屏幕中间):右边那整块更大 ⇒ 右侧,哪怕左边也勉强放得下', () => {
    // 浮层 400~880:左边剩 400-8-6 = 386,右边剩 1400-6-888 = 506 —— 两边都放得下 460,挑大的。
    const p = placePeek(rect(406, 500, 874, 524), rect(400, 300, 880, 800), card, view)
    expect(p.side).toBe('right')
    expect(p.left).toBe(880 + 8)
    expect(p.w).toBe(460)
  })

  it('大的那侧不够自然宽度 ⇒ 缩到那么宽,而不是越界或换到上面', () => {
    // 窗口 900 宽,浮层 360~880:左边剩 346(≥ 320 但 < 460),右边剩 6 ⇒ 左侧,缩到 346。
    const p = placePeek(rect(366, 500, 874, 524), rect(360, 300, 880, 800), card, { w: 900, h: 900 })
    expect(p.side).toBe('left')
    expect(p.w).toBe(346)
    expect(p.left).toBe(6)
  })

  it('两侧都不到 320(窗口很窄)⇒ 放浮层上方(浮层贴底,上方高),右缘对齐浮层右缘', () => {
    const narrow = { w: 700, h: 900 }
    const p = placePeek(rect(206, 600, 674, 624), rect(200, 500, 690, 880), card, narrow)
    expect(p.side).toBe('above')
    expect(p.top + 300).toBe(500 - 8)
    expect(p.left + p.w).toBe(690)
    expect(p.maxH).toBe(500 - 8 - 6)
  })

  it('上方很矮、下方高 ⇒ 下方', () => {
    const p = placePeek(rect(206, 120, 674, 144), rect(200, 100, 690, 400), card, { w: 700, h: 900 })
    expect(p.side).toBe('below')
    expect(p.top).toBe(400 + 8)
  })

  it('四边都不够 ⇒ 压在浮层上,整张留在窗口里', () => {
    const tiny = { w: 700, h: 400 }
    const p = placePeek(rect(206, 200, 674, 224), rect(200, 60, 690, 340), card, tiny)
    expect(p.side).toBe('over')
    expect(p.left).toBeGreaterThanOrEqual(6)
    expect(p.left + p.w).toBeLessThanOrEqual(700 - 6)
    expect(p.top + Math.min(300, p.maxH)).toBeLessThanOrEqual(400 - 6)
  })

  it('靠近窗口底边的行:卡往上顶,底边不出窗口', () => {
    const p = placePeek(rect(906, 860, 1374, 884), rect(900, 300, 1380, 890), { w: 460, h: 400 }, view)
    expect(p.top + 400).toBe(900 - 6)
  })

  it('卡比窗口还高:maxH 收到窗口高、顶边钉在 margin —— 卡底不能出窗口', () => {
    const p = placePeek(rect(906, 500, 1374, 524), rect(900, 300, 1380, 800), { w: 460, h: 2000 }, view)
    expect(p.top).toBe(6)
    expect(p.maxH).toBe(900 - 12)
  })

  it('两侧一样大取左', () => {
    const p = placePeek(rect(476, 500, 924, 524), rect(470, 300, 930, 800), card, view)
    expect(p.side).toBe('left')
  })
})
