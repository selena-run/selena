// 分叉:盘上的样子照真 SDK 1.7.0 的 JsonlLocalAgentStore 写(12-24 用真的写出来核过)。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { planCursorFork } from './cursor-fork'
import { encodeCursorLogLine, parseCursorLog, type CursorLogLine } from './cursor-log'
import { createCursorStore, type CursorStore } from './cursor-store'

let root: string
beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'cursor-fork-'))))
afterEach(() => rmSync(root, { recursive: true, force: true }))

const SRC = 'agent-src'
const ref = (b: string) => ({ schemaVersion: 1, rootBlobId: b })
const user = (turn: string): CursorLogLine => ({ t: 'user', turn, at: 1, text: `问 ${turn}`, model: 'm' })
const run = (turn: string, r: string): CursorLogLine => ({ t: 'run', turn, at: 1, run: r })
const end = (turn: string, r?: string): CursorLogLine => ({ t: 'end', turn, at: 3, result: { status: 'finished', usage: { inputTokens: 5 } }, ...(r ? { run: r } : {}) })
const up = (turn: string, u: Record<string, unknown>): CursorLogLine => ({ t: 'up', turn, at: 2, u: u as never })
const call = { type: 'model-call-completed', usage: { inputTokens: 5 } }

/** 三轮:第二轮里插过话(两个 run),它后面整理过一次记忆(r3)。 */
const LINES: CursorLogLine[] = [
  user('t1'), run('t1', 'r1'), up('t1', { type: 'text-delta', text: '答一' }), up('t1', call), end('t1', 'r1'),
  user('t2'), run('t2', 'r2a'), up('t2', { type: 'tool-call-delta', taskUpdate: call }), end('t2', 'r2b'),
  { t: 'compact', at: 4, model: 'm', usage: { inputTokens: 9 } },
  user('t3'), run('t3', 'r4'), end('t3', 'r4')
]
const RUNS = [
  ['r1', 1, null, 'b1'],
  ['r2a', 2, 'b1', 'b2a'],
  ['r2b', 3, 'b2a', 'b2b'],
  ['r3', 4, 'b2b', 'b3'],
  ['r4', 5, 'b3', 'b4']
] as const

function seed(lines = LINES, over: { runs?: Array<Record<string, unknown>>; blobs?: string[] } = {}): CursorStore {
  const dir = join(root, SRC)
  mkdirSync(join(dir, 'sdk'), { recursive: true })
  const file = (name: string, rows: unknown[]): void => writeFileSync(join(dir, 'sdk', name), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  file('agents.ndjson', [{ agentId: SRC, cwd: '/p', status: 'running', activeRunId: 'r4', name: null, createdAt: 1, updatedAt: 9, latestCheckpoint: ref('b4'), sdkMetadata: { x: 1 } }])
  file('runs.ndjson', over.runs ?? RUNS.map(([runId, turnNumber, a, b]) => ({ runId, agentId: SRC, turnNumber, status: runId === 'r2a' ? 'running' : 'finished', startCheckpointRef: a && ref(a), latestCheckpointRef: ref(b) })))
  file('checkpoints.ndjson', (over.blobs ?? ['b1', 'b2a', 'b2b', 'b3', 'b4']).map((blobId) => ({ agentId: SRC, blobId, dataBase64: Buffer.from(blobId).toString('base64') })))
  writeFileSync(join(dir, 'log.ndjson'), lines.map(encodeCursorLogLine).join(''))
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ cwd: '/p', first: '问 t1', createdAt: 1, updatedAt: 9 }))
  return createCursorStore({ root, newId: () => 'new' })
}
const rows = (name: string): Array<Record<string, any>> => readFileSync(join(root, 'agent-new/sdk', name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

describe('分叉', () => {
  it('含那一轮:上下文指到那一轮最后一个 run 结束时,只留到那儿的记录,编号全换成新的', async () => {
    const s = seed()
    expect(await s.fork('/p', SRC, 't2', '另一条路')).toEqual({ ok: true, sessionId: 'agent-new' })
    expect(rows('agents.ndjson')).toEqual([expect.objectContaining({ agentId: 'agent-new', cwd: '/p', status: 'idle', activeRunId: null, latestCheckpoint: ref('b2b'), sdkMetadata: { x: 1 } })])
    expect(rows('runs.ndjson').map((r) => [r.runId, r.agentId, r.status])).toEqual([['r1', 'agent-new', 'finished'], ['r2a', 'agent-new', 'cancelled'], ['r2b', 'agent-new', 'finished']])
    expect(rows('checkpoints.ndjson').map((r) => r.agentId + r.blobId)).toContain('agent-newb2b')
    const items = await s.transcript('/p', 'agent-new', {})
    expect(items?.filter((i) => i.kind === 'user').map((i) => 'rewindUuid' in i && i.rewindUuid)).toEqual(['t1', 't2'])
    expect((await s.info('/p', 'agent-new'))?.summary).toBe('另一条路')
    // 重开之后也认得
    expect((await createCursorStore({ root }).info('/p', 'agent-new'))?.summary).toBe('另一条路')
  })

  it('✎ 切到那一轮之前:用它开始时的上下文(中间整理过记忆也算在里面)', async () => {
    const s = seed()
    expect(await s.fork('/p', SRC, 't3', undefined, true)).toMatchObject({ ok: true, sessionId: 'agent-new' })
    expect(rows('agents.ndjson')[0].latestCheckpoint).toEqual(ref('b3'))
    expect(rows('runs.ndjson').map((r) => r.runId)).toEqual(['r1', 'r2a', 'r2b', 'r3'])
    expect((await s.transcript('/p', 'agent-new', {}))?.filter((i) => i.kind === 'user')).toHaveLength(2)
  })

  it('✎ 第一轮:直接从空白开始', async () => {
    expect(await seed().fork('/p', SRC, 't1', undefined, true)).toEqual({ ok: true, fresh: true })
    expect(readdirSync(root)).toEqual([SRC])
  })

  it('★ 抄过来的那几轮不带用量,不然用量页会重复算钱', async () => {
    await seed().fork('/p', SRC, 't3')
    const body = readFileSync(join(root, 'agent-new/log.ndjson'), 'utf8')
    expect(body).not.toContain('usage')
    expect(body).not.toContain('model-call-completed')
    expect(parseCursorLog(body).filter((l) => l.t === 'end')).toHaveLength(3)
  })

  it('分叉出来的还能再分叉', async () => {
    await seed().fork('/p', SRC, 't2')
    const again = createCursorStore({ root, newId: () => 'third' })
    expect(await again.fork('/p', 'agent-new', 't1')).toEqual({ ok: true, sessionId: 'agent-third' })
    expect(JSON.parse(readFileSync(join(root, 'agent-third/sdk/agents.ndjson'), 'utf8')).latestCheckpoint).toEqual(ref('b1'))
  })

  it('原来那段一个字节都不动', async () => {
    const s = seed()
    const read = (): string[] => ['sdk/agents.ndjson', 'sdk/runs.ndjson', 'sdk/checkpoints.ndjson', 'log.ndjson', 'meta.json'].map((f) => readFileSync(join(root, SRC, f), 'utf8'))
    const was = read()
    await s.fork('/p', SRC, 't2')
    expect(read()).toEqual(was)
  })

  it.each([
    ['上下文那一块不在', { blobs: ['b1'] }, /找不到那一轮的上下文/],
    ['没有那个 run', { runs: [] }, /没有这一轮/],
    ['格式变了', { runs: [{ runId: 'r2b', agentId: SRC }] }, /不一样/]
  ])('★ %s:报错,不留半份', async (_n, over, re) => {
    const s = seed(LINES, over)
    const r = await s.fork('/p', SRC, 't2')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(re)
    expect(existsSync(join(root, 'agent-new'))).toBe(false)
    expect(s.count('/p')).toBe(1)
  })

  it('找不到那一轮、找不到那段会话:说清楚', async () => {
    const s = seed()
    expect(await s.fork('/p', SRC, 'nope')).toMatchObject({ ok: false, error: expect.stringContaining('没找到') })
    expect(await s.fork('/p', 'agent-x', 't1')).toMatchObject({ ok: false, error: expect.stringContaining('没有这段会话') })
  })
})

describe('切在哪', () => {
  const plan = (lines: CursorLogLine[], id: string, before = false, running = false) => {
    const p = planCursorFork(lines, id, before, running)
    return 'cut' in p ? p.cut : p
  }
  it('没跑起来的那一轮不在上下文里:往前找最近跑过的', () => {
    const l = [user('t1'), run('t1', 'r1'), end('t1', 'r1'), user('t2'), end('t2'), user('t3'), end('t3')]
    expect(plan(l, 't2')).toEqual({ run: 'r1', at: 'end' })
    expect(plan(l, 't3', true)).toEqual({ run: 'r1', at: 'end' })
    expect(plan([user('t1'), end('t1')], 't1')).toHaveProperty('error')
    expect(plan([user('t1'), end('t1'), user('t2')], 't2', true)).toEqual({ fresh: true })
  })
  it('半路崩了(没有收尾)也有切点', () => {
    expect(plan([user('t1'), run('t1', 'r1')], 't1')).toEqual({ run: 'r1', at: 'end' })
  })
  it('正在跑的那一轮不能含进去,切到它之前可以', () => {
    const l = [user('t1'), run('t1', 'r1'), end('t1', 'r1'), user('t2'), run('t2', 'r2')]
    expect(plan(l, 't2', false, true)).toEqual({ error: expect.stringContaining('还在跑') })
    expect(plan(l, 't2', true, true)).toEqual({ run: 'r2', at: 'start' })
    expect(plan(l, 't1', false, true)).toEqual({ run: 'r1', at: 'end' })
  })
})
