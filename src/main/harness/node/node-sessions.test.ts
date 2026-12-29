// 节点上 Claude 和 Codex 两家的会话记录合在一起:列表、段数、归谁管、改动落到哪家。
//
// Claude 那半是真的(临时的配置目录 + 真 jsonl + 真 SDK),Codex 那半是登记进 session-store 的假存储 ——
// 它自己怎么读由 codex-store.test.ts 管。跨进程那一层走真的 `handleNodeRpc`:「没有这段」在每条 op 上
// 变成什么话,是在那边决定的。

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeRecentSession, NodeRpcRequest, NodeSessionRow } from '../../harness-fs'
import type { LocalSessionStore } from '../../session-store'

const box = vi.hoisted(() => ({
  /** 第一次有人问到 Codex 时才登记 —— 和真的那份一样。`null` = 这台没装 codex。 */
  register: null as (() => void) | null,
  /** 为历史把 codex 叫起来了几次。 */
  readied: 0,
  /** 回退那条路上的先后:`refresh` / `rewind`。 */
  claude: [] as unknown[]
}))

vi.mock('./node-codex', () => ({
  codexStoreReady: async () => {
    box.readied += 1
    box.register?.()
  },
  // rpc.ts 一路带进来的另外几条,这里用不到。
  noteCodexLogin: () => undefined,
  nodeCodexOwnEngine: () => null,
  nodeCodexRunningOwnEngine: () => null
}))
vi.mock('./claude-login-env', () => ({ refreshClaudeLoginEnv: () => void box.claude.push('refresh') }))
// 真的会起一个 CLI 去改工作区里的文件。
vi.mock('./rewind', () => ({
  rewindDetached: async (a: unknown) => {
    box.claude.push(a)
    return { canRewind: true, filesChanged: ['claude.ts'], insertions: 1, deletions: 0 }
  }
}))

const { nodeSessionCount, nodeSessionList, nodeSessionMtimes, nodeSessionRecent, nodeStoreFor } = await import('./node-sessions')
const { handleNodeRpc } = await import('./rpc')
const { __resetLocalSessionStoresForTest, registerLocalSessionStore } = await import('../../session-store')
const { transcriptDirFor } = await import('../../transcript-dir')

let root = ''
let proj = ''
let other = ''
let warn: ReturnType<typeof vi.spyOn>

/** 一台机器上的 Codex 会话记录:线程按 id 就读得到,各自记着开在哪个目录。 */
interface Thread extends NodeSessionRow {
  cwd: string
  /** 索引里有没有它。没有 ⇒ 要 `info` 问过一次才认得。 */
  indexed: boolean
}
let threads: Thread[] = []
/** 递到 Codex 那家的改动:`[op, …实参]`。 */
let touched: unknown[][] = []
/** codex 起不来。 */
let down = false
/** codex 起来了但一直不回话。 */
let mute = false

const codex: LocalSessionStore = {
  runtime: 'codex',
  owns: (_cwd, id) => threads.some((t) => t.indexed && t.sessionId === id),
  pathOf: () => null,
  cwdOf: (id) => threads.find((t) => t.indexed && t.sessionId === id)?.cwd ?? null,
  list: async (cwd, limit) => {
    if (down) throw new Error('codex 起不来')
    if (mute) return new Promise<never>(() => undefined)
    return threads.filter((t) => t.cwd === cwd).slice(0, limit)
  },
  info: async (_cwd, id) => {
    if (down) throw new Error('codex 起不来')
    const t = threads.find((x) => x.sessionId === id)
    if (t) t.indexed = true
    return t ?? null
  },
  count: async (cwd) => {
    if (down) throw new Error('codex 起不来')
    return threads.filter((t) => t.cwd === cwd).length
  },
  transcript: async (_cwd, id) => [{ kind: 'user', id, text: 'codex 的正文' }] as never,
  remove: async (cwd, id) => {
    touched.push(['remove', cwd, id])
    return true
  },
  mtimes: (_cwd, ids) => {
    if (down) throw new Error('codex 起不来')
    return new Map(ids.map((id) => [id, threads.find((t) => t.sessionId === id)?.lastModified ?? 0]))
  },
  recentIn: async (cwd, sinceMs): Promise<NodeRecentSession[]> => {
    if (down) throw new Error('codex 起不来')
    return threads.filter((t) => t.cwd === cwd && t.lastModified >= sinceMs).map((t) => ({ sessionId: t.sessionId, mtimeMs: t.lastModified }))
  },
  recentEverywhere: () => [],
  fork: async (...args) => {
    touched.push(['fork', ...args])
    return { ok: true, sessionId: 'codex-forked' }
  },
  rewind: async (...args) => {
    touched.push(['rewind', ...args])
    return { canRewind: true, filesChanged: ['codex.ts'], insertions: 1, deletions: 0 }
  }
}

const T0 = Date.UTC(2026, 11, 23, 10)
/** 第 n 分钟。 */
const at = (n: number): number => T0 + n * 60_000

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const C1 = uuid(1)
const C2 = uuid(2)
const X1 = uuid(101)
const X2 = uuid(102)
const ASK = uuid(900)

/** 在 `cwd` 下放一段真的 Claude 会话(一问一答)。 */
function seedClaude(id: string, minute: number, cwd = proj): string {
  const dir = transcriptDirFor(cwd)
  mkdirSync(dir, { recursive: true })
  const base = { isSidechain: false, userType: 'external', cwd, sessionId: id, version: '2.1.0', gitBranch: 'main', timestamp: new Date(at(minute)).toISOString() }
  const lines = [
    { ...base, type: 'user', uuid: ASK, parentUuid: null, message: { role: 'user', content: `问 ${id}` } },
    { ...base, type: 'assistant', uuid: uuid(901), parentUuid: ASK, message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude', content: [{ type: 'text', text: '答' }] } }
  ]
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  utimesSync(file, at(minute) / 1000, at(minute) / 1000)
  return file
}
function seedCodex(id: string, minute: number, over: Partial<Thread> = {}): void {
  threads.push({ sessionId: id, lastModified: at(minute), summary: `线程 ${id}`, cwd: proj, indexed: true, ...over })
}

const rpc = (req: Record<string, unknown>): Promise<unknown> => handleNodeRpc(req as unknown as NodeRpcRequest, root)
const ids = (rows: readonly { sessionId: string }[]): string[] => rows.map((r) => r.sessionId)

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-node-sessions-')))
  proj = join(root, 'proj')
  other = join(root, 'other')
  mkdirSync(proj)
  mkdirSync(other)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude-home'))
  box.register = () => void registerLocalSessionStore(codex)
  box.readied = 0
  box.claude = []
  threads = []
  touched = []
  down = false
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  __resetLocalSessionStoresForTest()
  warn.mockRestore()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('两家合在一起', () => {
  it('★ 列表按时间穿插,不是一家排完再排一家', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2)
    seedClaude(C2, 3)
    seedCodex(X2, 4)
    expect(ids(await nodeSessionList(proj, 30))).toEqual([X2, C2, X1, C1])
  })

  it('★ 条数上限管的是合起来的那一份,留的是最新的', async () => {
    seedCodex(X1, 1)
    seedClaude(C1, 2)
    seedClaude(C2, 3)
    expect(ids(await nodeSessionList(proj, 2))).toEqual([C2, C1])
  })

  it('别的目录里的会话不混进来', async () => {
    seedClaude(C1, 1, other)
    seedCodex(X1, 2, { cwd: other })
    seedCodex(X2, 3)
    expect(ids(await nodeSessionList(proj, 30))).toEqual([X2])
  })

  it('这台没装 codex ⇒ 就是 Claude 的那几段', async () => {
    box.register = null
    seedClaude(C1, 1)
    seedClaude(C2, 2)
    expect(ids(await nodeSessionList(proj, 30))).toEqual([C2, C1])
    expect(await nodeSessionCount(proj)).toBe(2)
  })

  it('最近动过的(搜历史用):两家都有,新的在前,窗口外的不报', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 5)
    seedClaude(C2, 6)
    seedCodex(X2, 7)
    expect(await nodeSessionRecent(proj, at(5))).toEqual([
      { sessionId: X2, mtimeMs: at(7) },
      { sessionId: C2, mtimeMs: at(6) },
      { sessionId: X1, mtimeMs: at(5) }
    ])
  })

  it('时间戳按归属各问各的,没有记录的 id 不编一个时间', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2)
    expect(await nodeSessionMtimes(proj, [C1, X1, C2])).toEqual({ [C1]: at(1), [X1]: at(2) })
  })

  it('要的全是 Claude 的 ⇒ 不为时间戳把 codex 叫起来', async () => {
    seedClaude(C1, 1)
    await nodeSessionMtimes(proj, [C1])
    expect(box.readied).toBe(0)
  })
})

describe('Codex 那边读不到', () => {
  beforeEach(() => {
    seedClaude(C1, 1)
    seedClaude(C2, 2)
    seedCodex(X1, 3)
    down = true
  })

  it('★ 列表照样给 Claude 的,并在节点日志里说清漏了哪一家、为什么', async () => {
    expect(ids(await nodeSessionList(proj, 30))).toEqual([C2, C1])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('codex 的会话记录没读到:codex 起不来')
  })

  it('★ 它一声不吭:等 8 秒就不等了,Claude 的照出,日志里说清', async () => {
    down = false
    mute = true
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let got: string[] | undefined
      void nodeSessionList(proj, 30).then((rows) => (got = ids(rows)))
      // 真读盘的那几步不归假时钟管:等到那只 8 秒的表真的上了弦,再把它拨过去。
      const until = async (done: () => boolean): Promise<void> => {
        for (const t0 = performance.now(); !done() && performance.now() - t0 < 5_000; ) await new Promise((r) => setImmediate(r))
      }
      await until(() => vi.getTimerCount() > 0)
      await vi.advanceTimersByTimeAsync(7_900)
      expect(got).toBeUndefined()
      await vi.advanceTimersByTimeAsync(200)
      await until(() => got !== undefined)
      expect(got).toEqual([C2, C1])
      expect(warn.mock.calls[0]?.[0]).toContain('还没有回应')
    } finally {
      mute = false
      vi.useRealTimers()
    }
  })

  it('最近动过的、时间戳同样只少 Codex 那几条', async () => {
    expect(ids(await nodeSessionRecent(proj, 0))).toEqual([C2, C1])
    expect(await nodeSessionMtimes(proj, [C1, X1])).toEqual({ [C1]: at(1) })
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('★ 段数宁可不给:少一截的数看着和真的一样', async () => {
    await expect(nodeSessionCount(proj)).rejects.toThrow('codex 起不来')
    expect(await rpc({ op: 'sessions.count', cwd: proj })).toMatchObject({ ok: false })
  })
})

it('段数 = 两家相加;一段都没聊过是 0,不是读不到', async () => {
  expect(await rpc({ op: 'sessions.count', cwd: proj })).toEqual({ ok: true, value: 0 })
  seedClaude(C1, 1)
  seedCodex(X1, 2)
  seedCodex(X2, 3)
  seedCodex(uuid(103), 4, { cwd: other })
  expect(await rpc({ op: 'sessions.count', cwd: proj })).toEqual({ ok: true, value: 3 })
})

describe('这段会话归哪家', () => {
  it('★ 盘上有 jsonl ⇒ Claude 的,而且不把 codex 叫起来(标题轮询天天问)', async () => {
    seedClaude(C1, 1)
    expect((await nodeStoreFor(proj, C1))?.runtime).toBe('claude-code')
    expect(box.readied).toBe(0)
  })

  it('索引里有 ⇒ Codex 的', async () => {
    seedCodex(X1, 1)
    expect((await nodeStoreFor(proj, X1))?.runtime).toBe('codex')
  })

  it('★ 索引里没有的老线程:问一次就认得,不当成 Claude 的', async () => {
    seedCodex(X1, 1, { indexed: false })
    expect((await nodeStoreFor(proj, X1))?.runtime).toBe('codex')
  })

  it('谁都不认 ⇒ 落到 Claude(由它回「没有这段」)', async () => {
    expect((await nodeStoreFor(proj, uuid(777)))?.runtime).toBe('claude-code')
    expect(await rpc({ op: 'sessions.info', cwd: proj, sessionId: uuid(777) })).toEqual({ ok: true, value: null })
    expect(await rpc({ op: 'sessions.transcript', cwd: proj, sessionId: uuid(777) })).toEqual({ ok: true, value: null })
  })

  it('codex 起不来时问一个不认得的 id:不抛,当没有这段', async () => {
    down = true
    expect((await nodeStoreFor(proj, uuid(777)))?.runtime).toBe('claude-code')
  })

  it('★ 别的目录开的 Codex 线程 ⇒ null(索引里有没有都一样)', async () => {
    seedCodex(X1, 1, { cwd: other })
    seedCodex(X2, 1, { cwd: other, indexed: false })
    expect(await nodeStoreFor(proj, X1)).toBeNull()
    expect(await nodeStoreFor(proj, X2)).toBeNull()
  })

  it('★ 线程记的是软链路径 ⇒ 还是这个项目的', async () => {
    const link = join(root, 'link')
    symlinkSync(proj, link)
    seedCodex(X1, 1, { cwd: link })
    expect((await nodeStoreFor(proj, X1))?.runtime).toBe('codex')
  })

  it('线程的目录已经删了 ⇒ 按记的路径比,不抛', async () => {
    seedCodex(X1, 1, { cwd: join(root, 'gone') })
    expect(await nodeStoreFor(proj, X1)).toBeNull()
  })
})

describe('读和改都落到写它的那家', () => {
  it('★ 删:Claude 的删 jsonl,Codex 的走它自己的删,互不碰对方', async () => {
    const file = seedClaude(C1, 1)
    seedCodex(X1, 2)
    expect(await rpc({ op: 'sessions.delete', cwd: proj, sessionId: X1 })).toEqual({ ok: true, value: { ok: true } })
    expect(touched).toEqual([['remove', proj, X1]])
    expect(existsSync(file)).toBe(true)

    expect(await rpc({ op: 'sessions.delete', cwd: proj, sessionId: C1 })).toEqual({ ok: true, value: { ok: true } })
    expect(existsSync(file)).toBe(false)
    expect(touched).toHaveLength(1)
  })

  it('★ 回退:Codex 的不起 Claude;Claude 的先重看登录再起', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2)
    expect(await rpc({ op: 'sessions.rewind', cwd: proj, sessionId: X1, userMessageId: 'u1', dryRun: true })).toMatchObject({ value: { filesChanged: ['codex.ts'] } })
    expect(touched).toEqual([['rewind', proj, X1, 'u1', true]])
    expect(box.claude).toEqual([])

    expect(await rpc({ op: 'sessions.rewind', cwd: proj, sessionId: C1, userMessageId: ASK, dryRun: false })).toMatchObject({ value: { filesChanged: ['claude.ts'] } })
    expect(box.claude).toEqual(['refresh', { cwd: proj, sessionId: C1, userMessageId: ASK, dryRun: false }])
    expect(touched).toHaveLength(1)
  })

  it('★ 撤销凭据:会话是 Claude 的、别的项目的、查无此人的,都交给发凭据的 Codex', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2, { cwd: other })
    for (const id of [C1, X1, X2]) {
      expect(await rpc({ op: 'sessions.rewind', cwd: proj, sessionId: id, userMessageId: 'undo:abc', dryRun: false })).toMatchObject({ value: { filesChanged: ['codex.ts'] } })
    }
    expect(touched).toEqual([C1, X1, X2].map((id) => ['rewind', proj, id, 'undo:abc', false]))
    expect(box.claude).toEqual([])
  })

  it('★ 分叉:Codex 的交给它;Claude 的在盘上多出一份', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2)
    expect(await rpc({ op: 'sessions.fork', cwd: proj, sessionId: X1, upToMessageId: 'u1', title: '新的', before: true })).toEqual({
      ok: true,
      value: { ok: true, sessionId: 'codex-forked' }
    })
    expect(touched).toEqual([['fork', proj, X1, 'u1', '新的', true]])
    expect(readdirSync(transcriptDirFor(proj))).toEqual([`${C1}.jsonl`])

    const forked = (await rpc({ op: 'sessions.fork', cwd: proj, sessionId: C1, upToMessageId: ASK })) as { value: { ok: boolean; sessionId?: string } }
    expect(forked.value.ok).toBe(true)
    expect(readdirSync(transcriptDirFor(proj)).sort()).toEqual([`${C1}.jsonl`, `${forked.value.sessionId}.jsonl`].sort())
    expect(touched).toHaveLength(1)
  })

  it('正文也各读各的', async () => {
    seedClaude(C1, 1)
    seedCodex(X1, 2)
    expect(await rpc({ op: 'sessions.transcript', cwd: proj, sessionId: X1 })).toMatchObject({ value: [{ text: 'codex 的正文' }] })
    expect(JSON.stringify(await rpc({ op: 'sessions.transcript', cwd: proj, sessionId: C1 }))).toContain(`问 ${C1}`)
  })

  it('★ 别的项目的 Codex 线程:每条都当「没有这段」,一次改动也不递过去', async () => {
    seedCodex(X1, 1, { cwd: other })
    const q = { cwd: proj, sessionId: X1 }
    expect(await rpc({ op: 'sessions.info', ...q })).toEqual({ ok: true, value: null })
    expect(await rpc({ op: 'sessions.transcript', ...q })).toEqual({ ok: true, value: null })
    expect(await rpc({ op: 'sessions.delete', ...q })).toEqual({ ok: true, value: { ok: false } })
    expect(await rpc({ op: 'sessions.fork', ...q, upToMessageId: 'u1' })).toEqual({ ok: true, value: { ok: false, error: '这个项目里没有这段对话。' } })
    expect(await rpc({ op: 'sessions.rewind', ...q, userMessageId: 'u1', dryRun: false })).toMatchObject({
      ok: true,
      value: { canRewind: false, error: '这个项目里没有这段对话。' }
    })
    expect(touched).toEqual([])
    expect(box.claude).toEqual([])
  })
})
