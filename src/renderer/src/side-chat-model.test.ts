import { describe, expect, it } from 'vitest'
import { coerceSideHistory, SIDE_HISTORY_MAX, SIDE_RESPONSE_MAX } from '../../shared/agent'
import { isCorrelationId } from '../../shared/remote'
import { newSideReqId, parseBtw, settleSideTurn, sideHistoryOf, type SideTurn } from './side-chat-model'

const done = (q: string, text: string, synthetic = false): SideTurn => ({ id: `i${q}`, question: q, state: 'done', text, synthetic })

describe('sideHistoryOf —— 续问带过去的历史', () => {
  it('只收模型真答上来的轮次:synthetic / 空 / 失败 / 取消 / 还在路上的一概不带', () => {
    const turns: SideTurn[] = [
      done('a', 'A'),
      done('b', '垫的', true),
      { id: 'c', question: 'c', state: 'empty' },
      { id: 'd', question: 'd', state: 'error', error: 'x' },
      { id: 'e', question: 'e', state: 'cancelled' },
      { id: 'f', question: 'f', state: 'pending' },
      done('g', 'G')
    ]
    expect(sideHistoryOf(turns)).toEqual([
      { question: 'a', response: 'A' },
      { question: 'g', response: 'G' }
    ])
  })

  it('超长回答截到上限 —— 否则主进程整条拒,之后每一次续问都失败', () => {
    const long = 'x'.repeat(SIDE_RESPONSE_MAX + 50)
    const h = sideHistoryOf([done('a', long)])
    expect(h[0].response.length).toBe(SIDE_RESPONSE_MAX)
    // 和主进程那道闸对上:截完的东西必须过得去(而没截的过不去 —— 这条断言有分辨力)。
    expect(coerceSideHistory(h)).not.toBeNull()
    expect(coerceSideHistory([{ question: 'a', response: long }])).toBeNull()
  })

  it('只留最近 SIDE_HISTORY_MAX 轮,并且过得了主进程的闸', () => {
    const turns = Array.from({ length: SIDE_HISTORY_MAX + 3 }, (_, i) => done(`q${i}`, `r${i}`))
    const h = sideHistoryOf(turns)
    expect(h).toHaveLength(SIDE_HISTORY_MAX)
    expect(h[0].question).toBe('q3')
    expect(h.at(-1)?.question).toBe(`q${SIDE_HISTORY_MAX + 2}`)
    expect(coerceSideHistory(h)).not.toBeNull()
  })
})

describe('settleSideTurn —— 回话落进那一轮', () => {
  const p: SideTurn = { id: 'x', question: 'q', state: 'pending' }
  it('答上来了', () => {
    expect(settleSideTurn(p, { ok: true, text: 'A', synthetic: false })).toMatchObject({ state: 'done', text: 'A', synthetic: false })
  })
  it('null 和空白都是「没答」,不画成错误也不假装答了', () => {
    expect(settleSideTurn(p, { ok: true, text: null, synthetic: false }).state).toBe('empty')
    expect(settleSideTurn(p, { ok: true, text: '  \n', synthetic: false }).state).toBe('empty')
  })
  it('取消和失败分开:取消不是红的', () => {
    expect(settleSideTurn(p, { ok: false, error: '已取消。', cancelled: true }).state).toBe('cancelled')
    expect(settleSideTurn(p, { ok: false, error: '断了' })).toMatchObject({ state: 'error', error: '断了' })
  })
  it('已经落定的轮次不被迟到的回话覆盖', () => {
    const c: SideTurn = { ...p, state: 'cancelled' }
    expect(settleSideTurn(c, { ok: true, text: 'A', synthetic: false })).toBe(c)
  })
})

describe('parseBtw —— 主输入框里的 /btw', () => {
  it.each([
    ['/btw 这个函数干嘛的', '这个函数干嘛的'],
    ['  /btw   多行\n第二行  ', '多行\n第二行'],
    ['/btw', ''],
    ['/btw   ', '']
  ])('%j → %j', (input, want) => {
    expect(parseBtw(input)).toBe(want)
  })
  it.each(['/btwx 问', 'btw 问', '问 /btw 什么', '/BTW 问', '/compact'])('%j 不是它', (input) => {
    expect(parseBtw(input)).toBeNull()
  })
})

describe('newSideReqId', () => {
  it('过得了主进程的 isCorrelationId,且连发不重', () => {
    const a = newSideReqId()
    const b = newSideReqId()
    expect(isCorrelationId(a)).toBe(true)
    expect(isCorrelationId(b)).toBe(true)
    expect(a).not.toBe(b)
  })
})
