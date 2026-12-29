import { describe, expect, it } from 'vitest'
import {
  answer,
  answerOf,
  applyEdits,
  doneCount,
  editsBetween,
  matcher,
  spotNow,
  startRound,
  textNow,
  type Answer,
  type Ask,
  type Round
} from './query-replace'

const re = (from: string, to: string): Ask => ({ from, to, regexp: true })
const plain = (from: string, to: string): Ask => ({ from, to, regexp: false })
const open = (text: string, ask: Ask, from = 0, to = text.length): Round => startRound(text, ask, from, to)
const all = (text: string, ask: Ask): string => textNow(answer(open(text, ask), 'all') as Round)

/** 一串按键走到底。每一步都拿「要改的那几段」改一份正文,和 textNow 对上才算数。 */
function play(text: string, ask: Ask, keys: string): { r: Round; text: string } {
  let r = open(text, ask)
  let now = text
  for (const k of keys) {
    const next = answer(r, answerOf(k) as Exclude<Answer, 'help'>)
    if (typeof next === 'string') continue
    now = applyEdits(now, editsBetween(r, next))
    r = next
    expect(now).toBe(textNow(r))
  }
  return { r, text: now }
}

describe('找出每一处', () => {
  it('照原样找:正则里的特殊字符就是它自己', () => {
    expect(all('a.b axb a.b', plain('a.b', '$1'))).toBe('$1 axb $1')
  })

  it('按正则找,\\1 和 $1 都是第一个括号', () => {
    expect(all('foo(1) foo(2)', re('foo\\((\\d)\\)', 'bar[\\1]'))).toBe('bar[1] bar[2]')
    expect(all('ab cd', re('(\\w)(\\w)', '$2$1'))).toBe('ba dc')
  })

  it('\\& 是整段,\\n 是换行,$$ 是一个美元号;没有那一组的原样留着', () => {
    expect(all('x', re('x', '<\\&>$$\\n\\2'))).toBe('<x>$\n\\2')
  })

  it('换进去的字不会又被当成要找的', () => {
    expect(all('a a', plain('a', 'aa'))).toBe('aa aa')
  })

  it('全小写不分大小写,有大写就分;\\S 不算大写', () => {
    expect(open('foo Foo FOO', plain('foo', 'x')).hits).toHaveLength(3)
    expect(open('foo Foo FOO', plain('Foo', 'x')).hits).toHaveLength(1)
    expect(open('A a', re('\\S', 'x')).hits).toHaveLength(2)
    expect(matcher(re('\\Sa', '')).ignoreCase).toBe(true)
  })

  it('不分大小写时,换上去的跟着原来的大小写走', () => {
    expect(all('foo Foo FOO', plain('foo', 'bar'))).toBe('bar Bar BAR')
    expect(all('foo Foo', plain('Foo', 'bar'))).toBe('foo bar')
  })

  it('^ 和 $ 逐行算,零宽的一处也只算一次', () => {
    expect(all('a\nb', re('^', '- '))).toBe('- a\n- b')
    expect(all('axxb', re('x*', '-'))).toBe('-a-b-')
  })

  it('只在给的那一段里找;段首不冒充行首', () => {
    const r = open('aa aa aa', re('a+', 'b'), 3, 5)
    expect(textNow(answer(r, 'all') as Round)).toBe('aa b aa')
    expect(open('xa', re('^a', 'b'), 1).over).toBe(true)
  })

  it('段尾停在一行中间:不冒充行尾、词尾,也不越过去', () => {
    const inPart = (from: string, put = ';'): string => textNow(answer(startRound('ab ;cdef\ng', re(from, put), 0, 6), 'all') as Round)
    for (const from of ['$', ';.*$', 'cd\\b', 'cd(?!e)']) expect(startRound('ab ;cdef\ng', re(from, ''), 0, 6).hits).toEqual([])
    expect(inPart(';.*', '')).toBe('ab ef\ng')
    // 段尾本来就是行尾、全文末尾的,照常算
    expect(startRound('ab\ncd', re('$', ';'), 0, 2).hits).toHaveLength(1)
    expect(startRound('ab\ncd', re('$', ';'), 0, 5).hits).toHaveLength(2)
    // 整行整行选的,段尾是下一行的行首:那一行的行尾不在选区里
    expect(startRound('ab\ncd', re('$', ';'), 0, 3).hits.map((h) => h.from)).toEqual([2])
  })

  it('写坏的正则抛出来;多余的反斜杠照样认', () => {
    expect(() => matcher(re('(', ''))).toThrow()
    expect(all('a-b', re('\\-', '_'))).toBe('a_b')
  })

  it('一个表情算一个字,不会只吃掉半个', () => {
    expect(all('a😀b', re('.', 'x'))).toBe('xxx')
  })
})

describe('一处一处走', () => {
  it('y 换,n / 退格跳过;空格两样都不是', () => {
    expect(play('a a a a', plain('a', 'bb'), 'ynyn').text).toBe('bb a bb a')
    expect(answerOf('Backspace')).toBe('no')
    expect(answerOf('x')).toBeNull()
    expect(answerOf(' ')).toBeNull()
  })

  it('! 把后面的全换掉,前面跳过的不动', () => {
    const { r, text } = play('a a a', plain('a', 'b'), 'n!')
    expect(text).toBe('a b b')
    expect(r.over).toBe(true)
    expect(doneCount(r)).toBe(2)
  })

  it('. 换完这处就停,q 不换就停', () => {
    expect(play('a a a', plain('a', 'b'), 'y.')).toMatchObject({ text: 'b b a', r: { over: true } })
    expect(play('a a a', plain('a', 'b'), 'yq')).toMatchObject({ text: 'b a a', r: { over: true } })
  })

  it('^ 回上一处,位置算上已经换长换短的', () => {
    const { r } = play('a a a', plain('a', 'long'), 'yy^')
    expect(r.at).toBe(1)
    expect(spotNow(r)).toEqual({ from: 5, to: 9 })
    expect(answer(open('a', plain('a', 'b')), 'back')).toMatch('第一处')
  })

  it('u 撤掉最近换过的那一处,停回那儿', () => {
    const { r, text } = play('a a a', plain('a', 'long'), 'ynu')
    expect(text).toBe('a a a')
    expect(r.at).toBe(0)
    expect(answer(r, 'undo')).toMatch('还没有换过')
  })

  it(', 换上但先停在这儿', () => {
    const { r, text } = play('a a', plain('a', 'b'), ',')
    expect(text).toBe('b a')
    expect(r.at).toBe(0)
    expect(play('a a', plain('a', 'b'), ',yn').text).toBe('b a')
  })

  it('最后一处答完就结束', () => {
    expect(play('a', plain('a', ''), 'y')).toMatchObject({ text: '', r: { over: true } })
  })
})
