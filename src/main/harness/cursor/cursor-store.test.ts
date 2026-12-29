import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCursorLog, LOG_STRING_CAP, parseCursorLog, type CursorLogLine } from './cursor-log'
import { createCursorStore, cursorTranscriptOf } from './cursor-store'

let root: string
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'cursor-store-'))))
afterEach(() => rmSync(root, { recursive: true, force: true }))

const up = (u: Record<string, unknown>, at = 2): CursorLogLine => ({ t: 'up', turn: 't', at, u: u as never })
const user = (text: string, turn = 't', at = 1): CursorLogLine => ({ t: 'user', turn, at, text })
const end = (status: 'finished' | 'cancelled' = 'finished', turn = 't'): CursorLogLine => ({ t: 'end', turn, at: 3, result: { status } })

describe('日志', () => {
  it('连着的正文合成一条;太长的截断;坏行跳过', async () => {
    const file = join(root, 'a/log.ndjson')
    const log = createCursorLog(file)
    log.add(user('嗨'))
    for (const t of ['一', '二', '三']) log.add(up({ type: 'text-delta', text: t }))
    log.add(up({ type: 'token-delta', n: 1 }))
    log.add(up({ type: 'x', text: 'y'.repeat(LOG_STRING_CAP + 5) }))
    await log.flush()
    appendFileSync(file, '{"t":"us')
    const lines = parseCursorLog(readFileSync(file, 'utf8'))
    expect(lines).toHaveLength(3)
    expect(lines[1]).toMatchObject({ u: { text: '一二三' } })
    expect((lines[2] as { u: { text: string } }).u.text.length).toBeLessThan(LOG_STRING_CAP + 60)
  })

  it('上次写到一半就没了:接着写另起一行,新的第一条不丢', async () => {
    const file = join(root, 'a/log.ndjson')
    const first = createCursorLog(file)
    first.add(user('一'))
    await first.flush()
    appendFileSync(file, '{"t":"us')
    const next = createCursorLog(file)
    next.add(user('二'))
    await next.flush()
    expect(parseCursorLog(readFileSync(file, 'utf8')).map((l) => ('text' in l ? l.text : ''))).toEqual(['一', '二'])
  })
})

describe('store', () => {
  it('重开之后还在;按目录分;删干净', async () => {
    let t = 100
    const a = createCursorStore({ root, now: () => ++t })
    const r1 = a.record('agent-1', '/p')
    r1.noteUser('第一句\n第二行')
    r1.log.add(user('第一句', 't', 200))
    r1.log.add({ ...end(), at: 201 } as CursorLogLine)
    await r1.log.flush()
    a.record('agent-2', '/q').noteUser('别的项目')
    const b = createCursorStore({ root })
    expect(b.owns('/p', 'agent-1')).toBe(true)
    expect((await b.list('/p', 10)).map((x) => [x.sessionId, x.summary])).toEqual([['agent-1', '第一句']])
    expect(b.count('/q')).toBe(1)
    expect(b.cwdOf?.('agent-2')).toBe('/q')
    expect(await b.remove?.('/p', 'agent-1')).toBe(true)
    expect(existsSync(join(root, 'agent-1'))).toBe(false)
    expect(await b.transcript('/p', 'agent-1', {})).toBeNull()
  })

  it('会话编号不能拼出别的目录', () => {
    const s = createCursorStore({ root })
    for (const id of ['../x', 'a/b', '.', '']) expect(() => s.record(id, '/p')).toThrow(/编号/)
  })

  it('还在跑的那轮:没做完的命令不画成失败;进程没了的才是', async () => {
    const s = createCursorStore({ root })
    const r = s.record('agent-1', '/p')
    r.noteUser('跑')
    r.log.add(user('跑'))
    r.log.add(up({ type: 'tool-call-started', callId: 'c', toolCall: { type: 'shell', args: { command: 'sleep 9' } } }))
    const tool = async (st: typeof s) => (await st.transcript('/p', 'agent-1', {}))?.find((i) => i.kind === 'tool')
    expect(await tool(s)).not.toHaveProperty('isError')
    expect(await tool(createCursorStore({ root }))).toMatchObject({ isError: true })
  })
})

describe('历史', () => {
  it('插话排在前面说过的话之后;清单一轮只留最后一版', () => {
    const todos = (id: string, content: string): CursorLogLine => up({ type: 'tool-call-completed', callId: id, toolCall: { type: 'updateTodos', args: { todos: [{ content }] }, result: { status: 'success', value: {} } } })
    const items = cursorTranscriptOf([user('一'), todos('1', '旧'), up({ type: 'text-delta', text: '先说' }), { t: 'steer', turn: 't', at: 2, text: '插' }, todos('2', '新'), up({ type: 'text-delta', text: '后说' }), end()])
    expect(items.map((i) => (i.kind === 'todos' ? i.todos[0].content : 'text' in i ? i.text : i.kind))).toEqual(['一', '先说', '插', '新', '后说'])
  })
})
