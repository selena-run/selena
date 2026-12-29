import { describe, expect, it } from 'vitest'
import { applyLogDelta, LogBatch, LogBuffer, type LogLine, type LogView } from './log-lines'

const E = '\x1b'
const texts = (ls: readonly LogLine[]): string[] => ls.map((l) => l.text)
const feed = (text: string, limits?: { lines: number; chars: number; lineChars: number }): LogBuffer => {
  const b = new LogBuffer(limits)
  b.append(text)
  return b
}
/** 去掉代号和次数,只比内容。 */
const content = (v: LogView): Omit<LogView, 'gen' | 'rev'> => ({ dropped: v.dropped, lines: v.lines, tail: v.tail })

describe('LogBuffer 拼行', () => {
  it('半行单独放在 tail,换行后才进 lines;空行也留', () => {
    const b = feed('a\n\nb')
    expect(content(b.snapshot())).toEqual({ dropped: 0, lines: [{ text: 'a' }, { text: '' }], tail: { text: 'b' } })
    b.append('c\n')
    expect(content(b.snapshot())).toEqual({ dropped: 0, lines: [{ text: 'a' }, { text: '' }, { text: 'bc' }], tail: null })
  })

  it('一个字一个字地喂和一次喂完,结果相同', () => {
    const src =
      `普通${E}[31m红\n还是红${E}[0m\r\n10%\r20%\r${E}[32m100%${E}[K\n` +
      `${E}]8;;https://a.b\x07链接${E}]8;;${E}\\后\n${E}(B${E}[m正文 [30m] \\e[31m\n` +
      `${E}[38;2;1;2;3m真彩${E}[>4;2m😀${E}[48:5:200m底\n半截${E}[3\n${E}中文\t尾\x07巴${E}[1;`
    const small = { lines: 100, chars: 10_000, lineChars: 6 }
    for (const limits of [undefined, small]) {
      const once = feed(src, limits)
      const each = new LogBuffer(limits)
      for (const ch of src.split('')) each.append(ch)
      expect(content(each.snapshot())).toEqual(content(once.snapshot()))
    }
  })

  it('\\r 回到行首重写;\\r\\n 是普通换行,拆在两批里也是', () => {
    expect(texts(feed('10%\r20%\r100%\n').snapshot().lines)).toEqual(['100%'])
    const b = feed('保留\r')
    expect(b.snapshot().tail).toEqual({ text: '保留' })
    b.append('\n')
    expect(texts(b.snapshot().lines)).toEqual(['保留'])
  })

  it('\\r 之前设的颜色延续到重写之后', () => {
    expect(texts(feed(`${E}[32m50%\r60%\n`).snapshot().lines)).toEqual([`${E}[0;38;5;2m60%`])
  })

  it('颜色跨行:每一行自带完整颜色,复位后不再带', () => {
    expect(texts(feed(`${E}[1;31ma\nb${E}[0mc\nd\n`).snapshot().lines)).toEqual([
      `${E}[0;1;38;5;1ma`,
      `${E}[0;1;38;5;1mb${E}[0mc`,
      'd'
    ])
  })

  it('非颜色的控制序列丢掉;写成文字的转义原样留着', () => {
    expect(texts(feed(`${E}[2K${E}[10;5H${E}]0;标题\x07x${E}(By${E}=z\n[30m] \\e[31m\n`).snapshot().lines)).toEqual(['xyz', '[30m] \\e[31m'])
  })

  it('没收尾的 OSC 不会吞掉后面的行', () => {
    expect(texts(feed(`a${E}]8;;http://x\nb\n`).snapshot().lines)).toEqual(['a', 'b'])
  })

  it('超长行:留前 N 个字符,记下截掉几个;截掉的部分里换了颜色,下一行照新颜色', () => {
    const v = feed(`abcdef${E}[31mgh\nij\n`, { lines: 10, chars: 1000, lineChars: 4 }).snapshot()
    expect(v.lines).toEqual([{ text: 'abcd', cut: 4 }, { text: `${E}[0;38;5;1mij` }])
  })

  it('不留半个 emoji', () => {
    expect(feed('abc😀\n', { lines: 10, chars: 1000, lineChars: 4 }).snapshot().lines).toEqual([{ text: 'abc', cut: 1 }])
  })
})

describe('LogBuffer 封顶和缺口', () => {
  it('超过行数丢最早的并计数;前面丢了,后面的颜色不变', () => {
    const v = feed(`${E}[31m1\n2\n3\n4\n`, { lines: 2, chars: 1000, lineChars: 100 }).snapshot()
    expect(v.dropped).toBe(2)
    expect(texts(v.lines)).toEqual([`${E}[0;38;5;1m3`, `${E}[0;38;5;1m4`])
  })

  it('超过总字符数也丢最早的', () => {
    const v = feed('aaaa\nbbbb\ncccc\n', { lines: 100, chars: 9, lineChars: 100 }).snapshot()
    expect(v.dropped).toBe(1)
    expect(texts(v.lines)).toEqual(['bbbb', 'cccc'])
  })

  it('缺口:半行收口、放标记、颜色复位', () => {
    const b = feed(`${E}[31m半行`)
    b.push({ lost: 7, text: '新的\n' })
    expect(b.snapshot().lines).toEqual([{ text: `${E}[0;38;5;1m半行` }, { text: '', lost: 7 }, { text: '新的' }])
  })
})

describe('快照 + 增量', () => {
  const small = { lines: 5, chars: 1000, lineChars: 100 }

  it('随便什么节奏取增量,合出来都和快照一样', () => {
    const b = new LogBuffer(small)
    let v: LogView | null = b.snapshot()
    const steps = ['a\nb', 'c\n', '', '1\n2\n3\n4\n5\n6\n7\n8\n9\n', 'x', 'y\rz', '\n\n']
    for (const s of steps) {
      b.append(s)
      const d = b.takeDelta()
      if (d) v = applyLogDelta(v, d)
      expect(v).toEqual(b.snapshot())
    }
    expect(b.takeDelta()).toBeNull()
  })

  it('快照里已经有的行,随后的增量又带来一遍:不重复', () => {
    const b = feed('a\nb\n')
    b.takeDelta()
    b.append('c\n')
    const snap = b.snapshot()
    b.append('d\n')
    const v = applyLogDelta(snap, b.takeDelta()!)
    expect(texts(v!.lines)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('过时的增量不把手上的倒回去', () => {
    const b = feed('a\n半')
    const old = b.takeDelta()!
    b.append('行')
    const snap = b.snapshot()
    expect(applyLogDelta(snap, old)).toBe(snap)
  })

  it('中间漏了一条:返回 null,要重新取快照', () => {
    const b = feed('a\n')
    const v = applyLogDelta(null, b.takeDelta()!)
    b.append('b\n')
    b.takeDelta()
    b.append('c\n')
    expect(applyLogDelta(v, b.takeDelta()!)).toBeNull()
  })

  it('清空:换代,增量直接接上;旧一代的增量不认', () => {
    const b = feed('a\n')
    const old = b.takeDelta()!
    b.push({ clear: true, text: '新\n' })
    const v = applyLogDelta(applyLogDelta(null, old), b.takeDelta()!)
    expect(v).toEqual(b.snapshot())
    expect(texts(v!.lines)).toEqual(['新'])
    expect(applyLogDelta(v, old)).toBe(v)
  })
})

describe('LogBatch 合批限速', () => {
  it('合成一批;没东西就是 null', () => {
    const q = new LogBatch(0)
    expect(q.take(0)).toBeNull()
    q.append('a')
    q.append('b\n')
    expect(q.take(100)).toEqual({ text: 'ab\n' })
    expect(q.idle).toBe(true)
  })

  it('太快:只在换行处丢最早的,带上丢了几行', () => {
    const q = new LogBatch(0, 10)
    q.append('1111\n2222\n3333\n4444\n')
    expect(q.take(0)).toEqual({ lost: 2, text: '3333\n4444\n' })
  })

  it('额度用完的留到下次,一个字不丢', () => {
    const q = new LogBatch(0, 10)
    q.append('12345678\n')
    expect(q.take(0)).toEqual({ text: '12345678\n' })
    q.append('abcdefgh\n')
    expect(q.take(100)).toEqual({ text: 'ab' })
    expect(q.idle).toBe(false)
    expect(q.take(1100)).toEqual({ text: 'cdefgh\n' })
  })

  it('一直没有换行的长行:丢到下一个换行为止', () => {
    const q = new LogBatch(0, 10)
    q.append('x'.repeat(30))
    q.append('yyy')
    q.append('zz\n好\n')
    expect(q.take(0)).toEqual({ lost: 1, text: '好\n' })
  })

  it('clear 作废还没发的,并让对面先清空', () => {
    const q = new LogBatch(0)
    q.append('旧\n')
    q.clear()
    expect(q.idle).toBe(false)
    q.append('新\n')
    expect(q.take(0)).toEqual({ clear: true, text: '新\n' })
  })

  it('灌得很碎很快也不会越攒越多', () => {
    const q = new LogBatch(0, 1000)
    for (let i = 0; i < 20_000; i++) q.append(`${i}\n`)
    const c = q.take(0)!
    expect(c.text.length).toBeLessThanOrEqual(1000)
    expect(c.text.endsWith('19999\n')).toBe(true)
    expect(c.lost! + c.text.split('\n').length - 1).toBe(20_000)
  })
})
