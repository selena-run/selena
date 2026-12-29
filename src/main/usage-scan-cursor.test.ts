// Selena 记的 Cursor 会话记录 → 用量摘要。行的形状见 harness/cursor/cursor-log.ts。
import { describe, expect, it } from 'vitest'
import { scanCursorLog } from './usage-scan'

const AT = new Date(2026, 11, 24, 12).getTime()
const L = (o: object): string => JSON.stringify(o)
const user = (model?: string): string => L({ t: 'user', turn: 't', at: AT, text: '"model-call-completed" 只是正文', ...(model ? { model } : {}) })
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite })
const call = (u: object, at = AT): string => L({ t: 'up', turn: 't', at, u: { type: 'model-call-completed', usage: u } })
const sub = (u: object): string => L({ t: 'up', turn: 't', at: AT, u: { type: 'tool-call-delta', callId: 'k', taskUpdate: { type: 'model-call-completed', usage: u } } })
const end = (u?: object): string => L({ t: 'end', turn: 't', at: AT, result: { status: 'finished', ...(u ? { usage: u } : {}) } })
const scan = (...lines: string[]) => scanCursorLog(lines.join('\n'))

describe('scanCursorLog', () => {
  it('★ 按每次调用记:输入里减掉缓存;合计对得上就不再加', () => {
    const d = scan(user('m'), call(usage(1000, 50, 700, 200)), call(usage(10, 1)), end(usage(1010, 51, 700, 200)))
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0]).toMatchObject({ day: '2026-12-24', model: 'm', input: 110, cacheRead: 700, cacheWrite5m: 200, cacheWrite1h: 0, output: 51, requests: 2 })
  })

  it('★ 子代理的调用也算', () => {
    expect(scan(user('m'), call(usage(10, 1)), sub(usage(20, 2)), end()).rows[0]).toMatchObject({ input: 30, output: 3, requests: 2 })
  })

  it('合计比逐次的多:差的那部分补上,不多算次数', () => {
    expect(scan(user('m'), call(usage(10, 1)), end(usage(100, 5))).rows[0]).toMatchObject({ input: 100, output: 5, requests: 1 })
  })

  it('没有逐次的(老记录):用合计,算一次;半路崩了没有合计的,已经报过的照算', () => {
    expect(scan(user('m'), end(usage(100, 5))).rows[0]).toMatchObject({ input: 100, output: 5, requests: 1 })
    expect(scan(user('m'), call(usage(10, 1)), user('m'), call(usage(5, 1)), end(usage(5, 1))).rows[0]).toMatchObject({ input: 15, output: 2, requests: 2 })
  })

  it('一轮一个模型;没记模型的单独一行,不顺着上一句的猜', () => {
    const d = scan(user('a'), call(usage(1, 1)), end(), user('b'), call(usage(2, 1)), end(), user(), call(usage(3, 1)), end())
    expect(d.rows.map((r) => [r.model, r.input])).toEqual([['a', 1], ['b', 2], ['未记录模型', 3]])
  })

  it('整理记忆花的也算,记在它自己的模型上', () => {
    const d = scan(user('a'), call(usage(1, 1)), end(usage(1, 1)), L({ t: 'compact', at: AT, model: 'c', usage: usage(40, 2) }))
    expect(d.rows.map((r) => [r.model, r.input, r.requests])).toEqual([['a', 1, 1], ['c', 40, 1]])
  })

  it('跨天的分开;坏行、没有时间的、正文里提到那个词的都不影响', () => {
    const next = AT + 86_400_000
    const d = scan(user('m'), call(usage(1, 0)), '{"t":"up","u":{"type":"model-call-completed"', L({ t: 'up', u: { type: 'model-call-completed', usage: usage(9, 9) } }), call(usage(2, 0), next))
    expect(d.rows.map((r) => [r.day, r.input])).toEqual([['2026-12-24', 1], ['2026-12-25', 2]])
    expect(scan(L({ t: 'up', turn: 't', at: AT, u: { type: 'text-delta', text: 'x "model-call-completed" y', usage: usage(9, 9) } })).rows).toEqual([])
  })
})
