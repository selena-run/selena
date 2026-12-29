import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWakeWatcher, trailingWakeNotes } from './bg-note-live'

// 行形状照抄 2026-12-10 真 SDK 探针写下的 jsonl(.selena-out/tn/sdkprobe3.mjs)。
const xml = (id: string): string =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>Background command "job ${id}" completed (exit code 0)</summary>\n</task-notification>`
const L = (o: unknown): string => JSON.stringify(o)
const prompt = (t: string): string => L({ type: 'user', uuid: `p-${t}`, message: { role: 'user', content: t } })
const said = (t: string): string => L({ type: 'assistant', uuid: `a-${t}`, message: { content: [{ type: 'text', text: t }] } })
const toolResult = L({ type: 'user', uuid: 'tr', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } })
const wake = (id: string, uuid = `w-${id}`): string =>
  L({ type: 'user', uuid, timestamp: '2026-12-10T01:00:00.000Z', origin: { kind: 'task-notification' }, promptSource: 'system', message: { role: 'user', content: xml(id) } })
const noise = [L({ type: 'queue-operation', operation: 'enqueue' }), L({ type: 'attachment', attachment: { type: 'environment' } }), L({ type: 'system', subtype: 'x' })]

describe('trailingWakeNotes', () => {
  it('末尾那一串唤醒行(夹着杂行)⇒ 按先后给出;往回碰到她说的话就停', () => {
    const tail = [prompt('跑一下'), wake('old'), said('收到'), noise[0], wake('a'), noise[1], wake('b'), noise[2], ''].join('\n')
    expect(trailingWakeNotes(tail, new Set()).map((n) => n.taskId)).toEqual(['a', 'b'])
  })

  it('末尾不是唤醒行(真提问 / 工具结果收尾)⇒ 空', () => {
    expect(trailingWakeNotes([wake('a'), said('x'), prompt('hi')].join('\n'), new Set())).toEqual([])
    expect(trailingWakeNotes([wake('a'), toolResult].join('\n'), new Set())).toEqual([])
  })

  it('同一行不发两次:上一轮 API 报错一个 assistant 都没写,下一次往回走会再路过它', () => {
    const seen = new Set<string>()
    const tail1 = [said('x'), wake('a')].join('\n')
    expect(trailingWakeNotes(tail1, seen).map((n) => n.taskId)).toEqual(['a'])
    expect(trailingWakeNotes([tail1, wake('b')].join('\n'), seen).map((n) => n.taskId)).toEqual(['b'])
  })

  it('半截的首行 / 还没写完的末行都不炸', () => {
    const tail = ['{"type":"user","uuid":"cut', said('x'), wake('a'), '{"type":"assistant","mess'].join('\n')
    expect(trailingWakeNotes(tail, new Set(), true).map((n) => n.taskId)).toEqual(['a'])
  })

  it('sidechain 的跳过(子代理的话不是她这一轮的边)', () => {
    const side = L({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'sub' }] } })
    expect(trailingWakeNotes([said('x'), wake('a'), side, wake('b')].join('\n'), new Set()).map((n) => n.taskId)).toEqual(['a', 'b'])
  })
})

describe('createWakeWatcher(真文件)', () => {
  let dir = ''
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))

  // 照探针量到的真实顺序喂:我们发话 → … → result → (唤醒行落盘)→ init → status → message_start → …
  it('只在「我们没发话、上一轮已收」时的第一条正文类消息上回报;init/status/任务杂讯不触发', () => {
    dir = mkdtempSync(join(tmpdir(), 'bgnote-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(f, [prompt('跑'), said('started'), ''].join('\n'))
    const w = createWakeWatcher(() => f)
    w.noteSent()
    expect(w.before({ type: 'stream_event' }).notes).toEqual([]) // 我们起的这一轮
    w.after({ type: 'result' })

    appendFileSync(f, wake('a') + '\n')
    for (const m of [{ type: 'system', subtype: 'task_updated' }, { type: 'system', subtype: 'task_notification' }, { type: 'rate_limit_event' }, { type: 'system', subtype: 'init' }, { type: 'system', subtype: 'status' }]) {
      expect(w.before(m).notes).toEqual([])
    }
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
    expect(w.before({ type: 'assistant' }).notes).toEqual([]) // 同一轮只报一次
    w.after({ type: 'result' })

    // 用户自己发话起的下一轮:哪怕文件尾巴上(理论上)还有唤醒行,也不报
    appendFileSync(f, [said('ok'), wake('b'), ''].join('\n'))
    w.noteSent()
    expect(w.before({ type: 'stream_event' }).notes).toEqual([])
  })

  it('thinking_tokens 先到也算开轮;文件不存在 / 没路径 ⇒ 安静地什么都不报', () => {
    dir = mkdtempSync(join(tmpdir(), 'bgnote-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(f, [said('x'), wake('a'), ''].join('\n'))
    const w = createWakeWatcher(() => f)
    w.after({ type: 'result' })
    expect(w.before({ type: 'system', subtype: 'thinking_tokens' }).notes.map((n) => n.taskId)).toEqual(['a'])

    const none = createWakeWatcher(() => join(dir, 'nope.jsonl'))
    none.after({ type: 'result' })
    expect(none.before({ type: 'stream_event' }).notes).toEqual([])
    const nul = createWakeWatcher(() => null)
    nul.after({ type: 'result' })
    expect(nul.before({ type: 'stream_event' }).notes).toEqual([])
  })
})

// 2026-12-10 截图:Orbit 那一轮,CLI 把叫醒它的那段回报**也**当 user replay 送了回来 ——
// 翻译层发一枚 mid、这边读 jsonl 又发一枚 wake,同一条「后台命令完成」两枚铃铛。
describe('createWakeWatcher × 回报的 user replay', () => {
  let dir = ''
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))
  const replay = (id: string, uuid = `w-${id}`): Record<string, unknown> => ({
    type: 'user',
    isReplay: true,
    uuid,
    timestamp: '2026-12-10T01:00:00.000Z',
    origin: { kind: 'task-notification' },
    message: { role: 'user', content: xml(id) }
  })
  const setup = (): { f: string; w: ReturnType<typeof createWakeWatcher> } => {
    dir = mkdtempSync(join(tmpdir(), 'bgnote-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(f, [prompt('跑'), said('started'), ''].join('\n'))
    const w = createWakeWatcher(() => f)
    w.noteSent()
    w.after({ type: 'result' })
    return { f, w }
  }

  it('闲着时 replay 先到、message_start 后到(截图那个顺序)⇒ replay 吞掉,只出一枚 wake', () => {
    const { f, w } = setup()
    appendFileSync(f, wake('a') + '\n')
    expect(w.before(replay('a'))).toEqual({ notes: [], swallow: true })
    expect(w.before({ type: 'system', subtype: 'init' })).toEqual({ notes: [], swallow: false })
    const first = w.before({ type: 'stream_event' })
    expect(first.notes.map((n) => n.taskId)).toEqual(['a'])
    expect(first.swallow).toBe(false)
    expect(w.before({ type: 'assistant' }).notes).toEqual([])
  })

  it('replay 的 uuid 和 jsonl 那行对不上 ⇒ 按内容认出是同一条,仍只一枚', () => {
    const { f, w } = setup()
    appendFileSync(f, wake('a') + '\n')
    expect(w.before(replay('a', 'other-uuid')).swallow).toBe(true)
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
  })

  it('replay 在 message_start 之后才到 ⇒ wake 已经画过,吞掉', () => {
    const { f, w } = setup()
    appendFileSync(f, wake('a') + '\n')
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
    expect(w.before(replay('a'))).toEqual({ notes: [], swallow: true })
    expect(w.before(replay('a', 'other-uuid'))).toEqual({ notes: [], swallow: true })
  })

  it('jsonl 读不到时,闲着时收下的 replay 兜底成 wake', () => {
    const { w } = setup()
    rmSync(dir, { recursive: true, force: true })
    expect(w.before(replay('a')).swallow).toBe(true)
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
  })

  it('jsonl 和 replay 各有一条不同的 ⇒ 两条都在,盘上的在前', () => {
    const { f, w } = setup()
    appendFileSync(f, wake('a') + '\n')
    w.before(replay('b'))
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a', 'b'])
  })

  it('我们起的轮里第一次见的 replay 是插队型 ⇒ 放给翻译层(mid);同一条再来一遍才吞', () => {
    const { w } = setup()
    w.noteSent()
    expect(w.before({ type: 'stream_event' }).notes).toEqual([])
    expect(w.before(replay('m', 'q1'))).toEqual({ notes: [], swallow: false })
    expect(w.before(replay('m', 'q1'))).toEqual({ notes: [], swallow: true })
    expect(w.before(replay('m', 'q2'))).toEqual({ notes: [], swallow: true })
  })

  it('内容指纹只管本轮:下一轮同样内容(Monitor 常见)照常报', () => {
    const { f, w } = setup()
    appendFileSync(f, wake('a', 'w1') + '\n')
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
    w.after({ type: 'result' })
    appendFileSync(f, [said('ok'), wake('a', 'w2'), ''].join('\n'))
    expect(w.before({ type: 'stream_event' }).notes.map((n) => n.taskId)).toEqual(['a'])
  })

  it('不是回报的 replay(用户真提问)⇒ 不管,也不开轮', () => {
    const { w } = setup()
    w.noteSent()
    expect(w.before({ type: 'user', isReplay: true, uuid: 'p', message: { role: 'user', content: '你好' } } as never)).toEqual({ notes: [], swallow: false })
  })
})
