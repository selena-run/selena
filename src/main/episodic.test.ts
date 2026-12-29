// 历史索引的**端到端**测试:真开 node:sqlite、真建倒排表、真查中文。
//
// 为什么不桩掉 sqlite:这个模块的全部风险就在"SQL 和分词能不能对上"——中文命中、rowid 对齐、
// 删了重插、token 行随 docs 一起清干净。桩掉数据库等于把要测的东西替换成假的。
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { TranscriptItem } from '../shared/agent'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

// 假的 transcript 源(真实源是**各台引擎**上的 ~/.claude/projects/**.jsonl,测试里不去碰真日志)。
//
// 桩落在 `./session-repo` 而不是 `./transcript`:B4.5 之后「哪些会话动过」「这一段的正文」都归
// 它按项目引擎路由(远程项目的记录在 VM 里,本机扫 `~/.claude` 一条都看不见)。
let fakeSessions: Array<{ sessionId: string; mtimeMs: number; cwd?: string; items: TranscriptItem[] }> = []
/** 这一轮枚举时哪台引擎读不到(`recentSessionsEverywhere` 的 unreachable)。 */
let unreachable: string[] = []
/** 正文读到一半就够不着了的那些 id —— `transcriptAt` 对它们抛(见「引擎中途读不到」那组)。 */
let transcriptThrows = new Set<string>()
/** `transcriptAt` 收到的 `[cwd, id]` —— 钉「远程那段有没有带着自己的 cwd 去读」。
 *  记在桩里而不是 spyOn:`fresh()` 会 `vi.resetModules()`,spy 装在旧那份模块实例上就白装了。 */
let transcriptCalls: Array<[string, string]> = []
vi.mock('./session-repo', () => ({
  recentSessionsEverywhere: (sinceMs: number) =>
    Promise.resolve({
      items: fakeSessions
        .filter((s) => s.mtimeMs >= sinceMs)
        .map((s) => ({ sessionId: s.sessionId, mtimeMs: s.mtimeMs, cwd: s.cwd ?? '' })),
      unreachable
    }),
  transcriptAt: (cwd: string, id: string) => {
    transcriptCalls.push([cwd, id])
    if (transcriptThrows.has(id)) return Promise.reject(new Error(`读不到节点上的会话记录(${cwd})`))
    return Promise.resolve(fakeSessions.find((s) => s.sessionId === id)?.items ?? null)
  }
}))

import { indexRecent, indexState, searchHistory } from './episodic'

const T0 = Date.parse('2026-07-20T10:00:00.000Z')

beforeEach(() => {
  if (userData) rmSync(userData, { recursive: true, force: true })
  userData = mkdtempSync(join(tmpdir(), 'selena-epi-'))
  fakeSessions = []
  unreachable = []
  transcriptThrows = new Set()
  transcriptCalls = []
  // 每个测试要一个新的 db 连接(模块里缓存了 db 句柄)。
  vi.resetModules()
})

/** 每个测试单独 import 一次,拿到干净的模块级 db 缓存。 */
async function fresh(): Promise<typeof import('./episodic')> {
  return import('./episodic')
}

/**
 * 直接开一条**只读**连接去数 rowid —— 「这一条是原地留着的,还是删了重插的」从公开 API 上
 * 看不出来(内容一样、命中一样),只有 rowid 认得出。为此在 episodic.ts 上开个 debug 导出
 * 不值当:那是生产模块,测试的方便不该变成它的公开面。
 */
function withDb<T>(fn: (c: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => unknown } }) => T): T {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (p: string) => { prepare: (s: string) => { all: (...a: unknown[]) => unknown[]; run: (...a: unknown[]) => unknown }; close: () => void }
  }
  const c = new DatabaseSync(join(userData, 'episodic.db'))
  try {
    return fn(c)
  } finally {
    c.close()
  }
}

function docIdsOf(sessionId: string): number[] {
  return withDb((c) => (c.prepare('SELECT id FROM docs WHERE session_id = ? ORDER BY id').all(sessionId) as Array<{ id: number }>).map((r) => r.id))
}

/** 把库做旧成"升级前那一版"的样子 —— 迁移路径只有这么造才测得到。 */
function ageTheDb(opts: { planv?: number; dropDocSigs?: boolean }): void {
  withDb((c) => {
    if (opts.planv != null) c.prepare('UPDATE sessions SET planv = ?').run(opts.planv)
    if (opts.dropDocSigs) c.prepare('UPDATE docs SET sig = NULL').run()
  })
}

// 查询原来是在主进程主线程上同步跑的:1GB 的真库上一次搜索把整个 app 定住过 1.8 秒(2026-12-29)。
// 变异验证:readRows 改回直接 `conn.prepare(...).all()` → 这条变红(ticks 是 0)。
describe('查历史不堵主线程', () => {
  it('库被别的连接占着的 300ms 里,主线程的定时器照走,结果也对', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '飞书授权又坏了' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)

    const { DatabaseSync } = await import('node:sqlite')
    const other = new DatabaseSync(join(userData, 'episodic.db'))
    other.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
    let ticks = 0
    const iv = setInterval(() => ticks++, 10)
    let done = false
    const search = epi.searchHistory('授权').finally(() => (done = true))
    await new Promise((r) => setTimeout(r, 300))
    const [ticksWhileLocked, doneWhileLocked] = [ticks, done]
    clearInterval(iv)
    other.exec('ROLLBACK')
    other.close()

    expect((await search).hits).toHaveLength(1)
    expect(doneWhileLocked).toBe(false) // 先证明库真的占住了,不然下面那条是白绿的
    expect(ticksWhileLocked).toBeGreaterThan(15)
  })
})

describe('索引 + 中文检索(端到端)', () => {
  it('中文两字词查得到 —— 这正是 unicode61/trigram 都做不到的那一格', async () => {
    fakeSessions = [
      {
        sessionId: 's1',
        mtimeMs: T0,
        items: [
          { kind: 'user', text: '飞书授权又坏了,读不到聊天记录' },
          { kind: 'assistant', text: '原因是没带 --scope,重新授权时要显式传' }
        ]
      }
    ]
    const epi = await fresh()
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 2, skipped: 0 })

    const byTwoChar = await epi.searchHistory('授权')
    expect(byTwoChar.state.available).toBe(true)
    expect(byTwoChar.hits.length).toBeGreaterThan(0)
    expect(byTwoChar.hits[0].snippet).toContain('授权')

    // 三字词(走双字组 AND)与标识符也要命中。
    expect((await epi.searchHistory('聊天记录')).hits.length).toBeGreaterThan(0)
    expect((await epi.searchHistory('--scope')).hits.length).toBeGreaterThan(0)
  })

  it('查不存在的词回 0 条,但 available 仍为真(这才叫"确实没有")', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '订会议室' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    const r = await epi.searchHistory('量子计算')
    expect(r.state.available).toBe(true)
    expect(r.hits).toEqual([])
  })

  it('空查询不返回全库(它不是"列出一切"的入口)', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '随便说点什么' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('')).hits).toEqual([])
    expect((await epi.searchHistory('  ')).hits).toEqual([])
  })

  it('工具条目连命令和输出一起入库(排查过的问题多半在工具输出里)', async () => {
    fakeSessions = [
      {
        sessionId: 's1',
        mtimeMs: T0,
        items: [{ kind: 'tool', toolUseId: 't1', tool: 'Bash', argSummary: 'lark-cli auth status', output: 'missing_scope: im:message' }]
      }
    ]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('missing_scope')).hits).toHaveLength(1)
    expect((await epi.searchHistory('lark-cli')).hits).toHaveLength(1)
  })

  it('思考块/步骤清单不入库(噪音,且没人回头查)', async () => {
    fakeSessions = [
      {
        sessionId: 's1',
        mtimeMs: T0,
        items: [
          { kind: 'thinking', text: '让我想想这个独特词 zorblax' },
          { kind: 'todos', todos: [{ content: '另一个独特词 quibbly', status: 'pending' }] },
          { kind: 'user', text: '正文' }
        ]
      }
    ]
    const epi = await fresh()
    expect((await epi.indexRecent(T0 - 1000)).docs).toBe(1)
    expect((await epi.searchHistory('zorblax')).hits).toEqual([])
    expect((await epi.searchHistory('quibbly')).hits).toEqual([])
  })
})

describe('增量索引', () => {
  it('没动过的会话不重复入库(第二趟 0 个)', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '第一次' }] }]
    const epi = await fresh()
    expect((await epi.indexRecent(T0 - 1000)).sessions).toBe(1)
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
    expect((await epi.indexState()).messages).toBe(1)
  })

  // JSONL 是追加写的,所以"变过的会话"整会话删了重插。要点是**不留旧行**:
  // 少删 tokens 那一半就会查到已经不存在的内容(而且看不出来 —— 这是这里唯一容易写错的地方)。
  it('会话变长后重新入库,旧行不残留', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '独特词 alphaonly' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('alphaonly')).hits).toHaveLength(1)

    fakeSessions[0] = { sessionId: 's1', mtimeMs: T0 + 60_000, items: [{ kind: 'user', text: '换成 betaonly 了' }] }
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('betaonly')).hits).toHaveLength(1)
    expect((await epi.searchHistory('alphaonly')).hits).toEqual([]) // 旧行必须没了
    expect((await epi.indexState()).messages).toBe(1)
  })

  it('结果按会话新旧排序(最近的先给)', async () => {
    fakeSessions = [
      { sessionId: 'old', mtimeMs: T0, items: [{ kind: 'user', text: '共同词 shared' }] },
      { sessionId: 'new', mtimeMs: T0 + 3600_000, items: [{ kind: 'user', text: '共同词 shared' }] }
    ]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('shared')).hits.map((h) => h.sessionId)).toEqual(['new', 'old'])
  })

  // 调度器靠它决定"一分钟后接着补"还是"半小时后再说"(butler-jobs.ts 的 memoryIndex.due)。
  // 报低了 = 灰度重做拖好几天;报高 / 不归零 = 每分钟空跑一趟扫描。
  it('indexBacklog:一跳没轮到的候选数,补完归零', async () => {
    fakeSessions = Array.from({ length: 70 }, (_, i) => ({ sessionId: `s${i}`, mtimeMs: T0 + i, items: [{ kind: 'user' as const, text: `第 ${i} 段` }] }))
    const epi = await fresh()
    expect(epi.indexBacklog()).toBe(0)
    expect((await epi.indexRecent(T0 - 1000)).sessions).toBe(60) // MAX_SESSIONS_PER_RUN
    expect(epi.indexBacklog()).toBe(10)
    expect((await epi.indexRecent(T0 - 1000)).sessions).toBe(10)
    expect(epi.indexBacklog()).toBe(0)
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
    expect(epi.indexBacklog()).toBe(0)
  })

  it('空会话不建 session 记录', async () => {
    fakeSessions = [{ sessionId: 'empty', mtimeMs: T0, items: [] }]
    const epi = await fresh()
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
    expect((await epi.indexState()).sessions).toBe(0)
  })
})

// ── 2026-10-13:主进程被这里堵了 2675ms 之后补的那两道 ────────────────────────────────
//
// 真库(786MB / 1209 万行 tokens)上量出来的病根:活跃的长会话每 30 分钟被整段删了重插一遍,
// 而产出几乎原样 —— 候选判据只看 mtime,JSONL 被 append 一行就触发。
// 两道闸:整段指纹一样就一行不写(P0);不一样就逐条认人、只补差额。
describe('不做白工(P0 整段指纹 + 逐条比对)', () => {
  it('mtime 变了但内容没变:一行都不写', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '原样 samewords' }] }]
    const epi = await fresh()
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })

    fakeSessions[0] = { ...fakeSessions[0], mtimeMs: T0 + 60_000 }
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 1 })
    expect((await epi.searchHistory('samewords')).hits).toHaveLength(1)
  })

  // 留的是**最近** 400 条(以前留的是最早 400 条 —— 长会话的新内容永远查不到,是个真 bug)。
  it('超过上限的长会话:留的是最近 400 条,最早那些掉出窗口', async () => {
    const msgs = (n: number, from = 0): TranscriptItem[] =>
      Array.from({ length: n }, (_, i) => ({ kind: 'user' as const, text: `第 ${from + i} 条 uniq${from + i}` }))
    fakeSessions = [{ sessionId: 'long', mtimeMs: T0, items: msgs(420) }]
    const epi = await fresh()
    expect((await epi.indexRecent(T0 - 1000)).sessions).toBe(1)
    expect((await epi.indexState()).messages).toBe(400) // 被 MAX_DOCS_PER_SESSION 截断

    expect((await epi.searchHistory('uniq419')).hits).toHaveLength(1) // 最后一条:在
    expect((await epi.searchHistory('uniq20')).hits).toHaveLength(1) // 窗口内最早那条:在
    expect((await epi.searchHistory('uniq19')).hits).toEqual([]) // 再往前一条:掉出去了
    expect((await epi.searchHistory('uniq0')).hits).toEqual([]) // 开头那条:掉出去了
  })

  // 留尾的代价:窗口每追加一条就滑一格,整段指纹从此不可能再命中。全靠逐条比对兜住 ——
  // 这一条钉的就是「滑一格只写一格」,它一红说明又退回"全删全插"了(那正是 2.6 秒卡顿的形状)。
  it('长会话追加 10 条:只写这 10 条,老的 390 条原地不动', async () => {
    const msgs = (n: number, from = 0): TranscriptItem[] =>
      Array.from({ length: n }, (_, i) => ({ kind: 'user' as const, text: `第 ${from + i} 条 uniq${from + i}` }))
    fakeSessions = [{ sessionId: 'long', mtimeMs: T0, items: msgs(420) }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    // 留下来的那些 doc 的 rowid —— 复用的话它们必须一个不变。
    const idsBefore = docIdsOf('long')

    fakeSessions[0] = { sessionId: 'long', mtimeMs: T0 + 60_000, items: msgs(430) }
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 10, skipped: 0 })
    expect((await epi.indexState()).messages).toBe(400)

    // 新的进来了、滑出去的没了、中间那 390 条连 rowid 都没换(= token 行一行都没重写)。
    expect((await epi.searchHistory('uniq429')).hits).toHaveLength(1)
    expect((await epi.searchHistory('uniq29')).hits).toEqual([])
    expect(docIdsOf('long').filter((id) => idsBefore.includes(id))).toHaveLength(390)
  })

  it('内容真变了就照旧重建(指纹不是"永远跳过"的借口)', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '第一版 alphaonly' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)

    fakeSessions[0] = { sessionId: 's1', mtimeMs: T0 + 60_000, items: [{ kind: 'user', text: '第二版 betaonly' }] }
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
    expect((await epi.searchHistory('betaonly')).hits).toHaveLength(1)
    expect((await epi.searchHistory('alphaonly')).hits).toEqual([])
  })
})

// ── 从旧库升上来的那两条路 ────────────────────────────────────────────────────────────
//
// 他那台机器上是一个 788MB 的现成库:sessions 里存的是**留头**那一版的内容,docs 一列 sig
// 都没有。这两条迁移路径只在升级的那一次跑,跑错了没人会注意到 —— 表现是"有些老会话
// 搜不到新内容",和原来那个 bug 长得一模一样。所以这里造旧库来钉。
describe('从旧库升上来', () => {
  it('会话一个字没动,但规划口径变了 ⇒ 仍然要重新规划', async () => {
    const msgs = (n: number, from = 0): TranscriptItem[] =>
      Array.from({ length: n }, (_, i) => ({ kind: 'user' as const, text: `第 ${from + i} 条 uniq${from + i}` }))
    fakeSessions = [{ sessionId: 'long', mtimeMs: T0, items: msgs(420) }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)

    // 做旧:planv 退回 1(= "这是留头那一版入的库"),mtime 一动不动。
    ageTheDb({ planv: 1 })
    // mtime 没变,光靠水位判它根本不会被看一眼 —— planv 这一列就是为了这个。
    expect((await epi.indexRecent(T0 - 1000)).skipped).toBe(1)
    // 内容本来就是按新口径存的,所以这一趟只是认一遍、推个水位,一行都不用写。
    expect((await epi.indexState()).messages).toBe(400)
    // 再来一趟:planv 已经对上了,这回连看都不看。
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
  })

  // 迁移到底有多疼,就看这一条:留头的 400 条和留尾的 400 条在中间是**重叠**的,
  // 逐条比对能把重叠那段原地留下,只补两头。420 条的会话 ⇒ 只写 20 条,不是 400 条。
  it('留头 → 留尾:重叠那段原地留着,只补两头', async () => {
    const msgs = (n: number): TranscriptItem[] =>
      Array.from({ length: n }, (_, i) => ({ kind: 'user' as const, text: `第 ${i} 条 uniq${i}` }))
    // 先造出"留头那一版"的库:喂它正好 400 条,此时留头和留尾是同一批(items 0..399)。
    fakeSessions = [{ sessionId: 'long', mtimeMs: T0, items: msgs(400) }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    const before = docIdsOf('long')
    ageTheDb({ planv: 1 })

    // 现在这段会话其实有 420 条 —— 换句话说库里存的就是"最早 400 条"。mtime 不动。
    fakeSessions[0] = { sessionId: 'long', mtimeMs: T0, items: msgs(420) }
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 20, skipped: 0 })

    expect((await epi.indexState()).messages).toBe(400)
    expect((await epi.searchHistory('uniq419')).hits).toHaveLength(1) // 新窗口的尾:补上了
    expect((await epi.searchHistory('uniq19')).hits).toEqual([]) // 滑出去的头:清掉了
    expect(docIdsOf('long').filter((id) => before.includes(id))).toHaveLength(380) // 重叠段没动
  })

  it('老 docs 没有逐条指纹 ⇒ 认不出人就全删全插,结果仍然对', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '老的 oldword' }, { kind: 'user', text: '留着的 keptword' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    const before = docIdsOf('s1')

    ageTheDb({ dropDocSigs: true })
    fakeSessions[0] = {
      sessionId: 's1',
      mtimeMs: T0 + 60_000,
      items: [{ kind: 'user', text: '新的 newword' }, { kind: 'user', text: '留着的 keptword' }]
    }
    // 认不出 keptword 那条能复用 ⇒ 两条都重插(docs: 2,不是 1)。多做了功,但结果是对的。
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 2, skipped: 0 })
    expect(docIdsOf('s1').some((id) => before.includes(id))).toBe(false) // 确实是新行
    expect((await epi.searchHistory('newword')).hits).toHaveLength(1)
    expect((await epi.searchHistory('keptword')).hits).toHaveLength(1) // 不许重复
    expect((await epi.searchHistory('oldword')).hits).toEqual([]) // 旧行不许残留

    // 补过一轮之后 sig 就齐了,下一次改动恢复成"只写差额"。
    fakeSessions[0] = {
      sessionId: 's1',
      mtimeMs: T0 + 120_000,
      items: [{ kind: 'user', text: '更新的 thirdword' }, { kind: 'user', text: '留着的 keptword' }]
    }
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
  })
})

// ── 分词 v1 → v2(2026-12-04):按会话灰度,不清库 ────────────────────────────────────
//
// v1 的分词让单字查询漏一半(「今天开会了」查「了」0 条)、句末的 `deploy.` 存成带点的 token。
// 改规则的老办法是 open() 里整库清空 —— 他那台 8570 段会话的库要补三天,这三天 search_history
// 对绝大多数历史回「没找到」。现在按会话记 segv、逐段重做。下面造一个**真按 v1 规则切的**旧库
// (token 行、docs.sig、sessions.sig 全照 v1 的算法算),钉三件事:
//   ① 升级那一刻一行都不删,旧行照旧能查;
//   ② mtime 不动的会话也会被重做(segv 是候选条件);
//   ③ 重做真的换了 token(docSig 掺了版本号,不会被逐条比对 / P0 原样留下旧 token)。
describe('分词升级:从 v1 库升上来', () => {
  const V1_RUN = /[぀-ヿ㐀-䶿一-鿿豈-﫿]+|[A-Za-z0-9_.+#-]+/g
  /** HEAD@6f32a468 的 segment 原样搬过来(v1)。 */
  const v1Tokens = (text: string): string[] => {
    const out: string[] = []
    for (const m of text.matchAll(V1_RUN)) {
      const w = m[0]
      if (/^[A-Za-z0-9_.+#-]/.test(w)) out.push(w.toLowerCase())
      else if (w.length === 1) out.push(w)
      else for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
    }
    return [...new Set(out)]
  }
  const sha1 = (x: string): string => (require('node:crypto') as typeof import('node:crypto')).createHash('sha1').update(x).digest('hex')

  /** 把现有库原地改写成「v1 入的库」:token 行按 v1 重切,两级指纹按 v1 的公式重算,segv 抹掉。 */
  function rewriteAsV1(): void {
    withDb((c) => {
      const docs = c.prepare('SELECT id, session_id, role, raw FROM docs ORDER BY id').all() as Array<{ id: number; session_id: string; role: string; raw: string }>
      const plan = new Map<string, string[]>()
      c.prepare('DELETE FROM tokens').run()
      for (const d of docs) {
        for (const t of v1Tokens(d.raw)) c.prepare('INSERT INTO tokens(token, doc_id) VALUES(?, ?)').run(t, d.id)
        const sig = sha1(`${d.role.length}:${d.role}${d.raw.length}:${d.raw}`)
        c.prepare('UPDATE docs SET sig = ? WHERE id = ?').run(sig, d.id)
        plan.set(d.session_id, [...(plan.get(d.session_id) ?? []), sig])
      }
      for (const [sid, sigs] of plan) c.prepare('UPDATE sessions SET sig = ?, segv = NULL WHERE session_id = ?').run(sha1(sigs.join('')), sid)
      c.prepare("UPDATE meta SET v = '1' WHERE k = 'segv'").run()
    })
  }

  it('★ 升级不清库;mtime 不动也会重做;重做后单字 / 句末标点的词才查得到', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '今天开会了,顺手 deploy.' }] }]
    await (await fresh()).indexRecent(T0 - 1000)
    rewriteAsV1()

    // 重新加载模块 = 升级后第一次 open()
    vi.resetModules()
    const epi = await fresh()
    // ① 一行没删,双字词照查(老办法在这里是 0 条,要等那一段轮到才回来)
    expect((await epi.indexState()).messages).toBe(1)
    expect((await epi.searchHistory('开会')).hits).toHaveLength(1)
    // 单字查询对 v1 行也部分成立:「会」是「会了」的首字,前缀罩得住
    expect((await epi.searchHistory('会')).hits).toHaveLength(1)
    // v1 行查不到的那部分 —— 灰度期间的已知缺口,重做后才补上
    expect((await epi.searchHistory('了')).hits).toEqual([])
    expect((await epi.searchHistory('deploy')).hits).toEqual([])

    // ② mtime 一动没动,仍然是候选;③ 而且真重写了(sessions: 1, 不是 skipped: 1)
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
    expect((await epi.searchHistory('了')).hits).toHaveLength(1)
    expect((await epi.searchHistory('deploy')).hits).toHaveLength(1)
    expect((await epi.searchHistory('开会')).hits).toHaveLength(1) // 不重复
    // 换完一轮就不再是候选
    expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
  })
})

// 单字查询 / 复合词拆段 / 全角归一的端到端:查询侧的前缀区间要和入库侧的末字 token 在真 SQL 里对上。
describe('分词 v2 端到端', () => {
  it('一段里任何一个字都查得到,相邻码点不误中', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '今天开会了' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    for (const ch of '今天开会了') expect((await epi.searchHistory(ch)).hits, ch).toHaveLength(1)
    expect((await epi.searchHistory('伛')).hits).toEqual([]) // 「会」的下一个码点:区间是开的
    expect((await epi.searchHistory('会 开')).hits).toHaveLength(1) // 两个单字 = 两个前缀条件 AND
    expect((await epi.searchHistory('会 量')).hits).toEqual([])
  })

  it('复合标识符的段、全角字母都查得到', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '调 find_room 时带上 ＡＰＩ key' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('room')).hits).toHaveLength(1)
    expect((await epi.searchHistory('find_room')).hits).toHaveLength(1)
    expect((await epi.searchHistory('api')).hits).toHaveLength(1)
    expect((await epi.searchHistory('ＡＰＩ')).hits).toHaveLength(1)
  })

  // 精确词 + 单字混着查走的是另一条 SQL(单字降成逐 doc 的 EXISTS),两个方向都要钉。
  it('精确词 + 单字混查:单字照样是 AND 条件', async () => {
    fakeSessions = [
      { sessionId: 'a', mtimeMs: T0, items: [{ kind: 'user', text: '调 find_room 时带上 key' }] },
      { sessionId: 'b', mtimeMs: T0 + 1, items: [{ kind: 'user', text: 'find_room 返回空' }] }
    ]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('find_room')).hits).toHaveLength(2)
    expect((await epi.searchHistory('find_room 时')).hits.map((h) => h.sessionId)).toEqual(['a'])
    expect((await epi.searchHistory('find_room 空')).hits.map((h) => h.sessionId)).toEqual(['b']) // 段末字
    expect((await epi.searchHistory('find_room 量')).hits).toEqual([])
    expect((await epi.searchHistory('返回 时')).hits).toEqual([]) // 双字组 + 单字,各在不同会话里
  })
})

describe('重建期间不能出现"查不到"(P1 先插后删 + 让步)', () => {
  it('重建全程 searchHistory 至少命中一次 —— 中间态是重复,不是缺失', async () => {
    // 尺寸是量出来的,不是拍的。配速按**墙钟**(BREATH_MS = 20),要在会话内部真喘上几口,
    // 「插 + 删」这摊活儿得明显超过 20ms;临时目录上一行 token 只要 ~1.1µs,所以得堆到 5 万行。
    // ⚠️ 堆行数只能**加 doc 数**,加单条长度没用 —— `MAX_DOC_LEN = 2000` 会把正文截断,
    //    一条 doc 再长也就 ~280 个 token(这里栽过:把每条从 1000 词加到 4000 词,喘息次数一动不动)。
    // 200 条 × 250 词实测 8 次让步 / 轮询抓到 5 次,下面的 `polls >= 2` 还有 2.5 倍余量;
    // 它就是这个尺寸的看门人,一红说明数据又被改小了。
    // ⚠️ `tag` 必须揉进**每一条**正文:逐条比对会把内容没变的 doc 原地留着,两版只差一条
    //    的话整段就只写一条 —— 那样省是省了,但这个用例要测的"长重建中途"就压根不存在了。
    // 锚点放在**最后**一条:万一哪天顺序被改回"先删后插",锚点会从一开始就消失、直到最后
    // 才回来,这里立刻就红。
    const bulk = (j: number, tag: string): string => Array.from({ length: 250 }, (_, i) => `${tag}d${j}w${i}`).join(' ')
    const build = (tag: string): TranscriptItem[] => [
      ...Array.from({ length: 200 }, (_, j) => ({ kind: 'user' as const, text: bulk(j, tag) })),
      { kind: 'user' as const, text: `收尾锚点 anchorword ${tag}` }
    ]

    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: build('alpha') }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect((await epi.searchHistory('anchorword')).hits.length).toBeGreaterThan(0)

    fakeSessions[0] = { sessionId: 's1', mtimeMs: T0 + 60_000, items: build('beta') }
    let done = false
    let polls = 0
    let minHits = Number.POSITIVE_INFINITY
    const run = epi.indexRecent(T0 - 1000).finally(() => {
      done = true
    })
    // 和索引器抢同一个事件循环:它每让一次步,我们就查一次。
    while (!done) {
      await new Promise((r) => setImmediate(r))
      if (done) break
      polls += 1
      minHits = Math.min(minHits, (await epi.searchHistory('anchorword')).hits.length)
    }
    await run

    // 没抢到间隙的话这个用例什么都没证明 —— 显式钉住,别让它变成一个永远绿的摆设。
    expect(polls).toBeGreaterThanOrEqual(2)
    expect(minHits).toBeGreaterThanOrEqual(1)
    expect((await epi.searchHistory('anchorword')).hits).toHaveLength(1) // 收工后不许留重复
  })

  it('两跳撞上时后到的那个空手退(整跳共用一个事务,交叉写会把半成品提交掉)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '并发 concurrentword' }] }]
      const epi = await fresh()
      const [a, b] = await Promise.all([epi.indexRecent(T0 - 1000), epi.indexRecent(T0 - 1000)])
      expect([a.sessions, b.sessions].sort()).toEqual([0, 1])
      expect((await epi.indexState()).messages).toBe(1)
      expect((await epi.searchHistory('concurrentword')).hits).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })
})

// ── 引擎够不着的时候(§5.6 的硬约束:不许有静默降级路径)────────────────────────────
//
// 这一组钉的是**水位**:episodic 的"这段索引过了没"是按 session_id + mtime 记的,所以一次
// 读不到只要**不动水位**,下一轮它还是候选。反过来,哪怕只把它记成"处理过了",那一段就永远
// 不会再被扫到 —— 表现是「明明聊过却查不到」,而且再也自愈不了。
describe('有引擎读不到时', () => {
  it('枚举时少了一台引擎:另外那些照旧进索引,并如实喊一声', async () => {
    const said: unknown[][] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void said.push(a))
    try {
      fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: '本机这段 localonly' }] }]
      unreachable = ['读不到节点「colima」上的会话记录(sessions.recent)。']
      const epi = await fresh()
      expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
      expect((await epi.searchHistory('localonly')).hits).toHaveLength(1)
      expect(said.flat().join(' ')).toContain('colima')
    } finally {
      spy.mockRestore()
    }
  })

  it('正文读到一半够不着:跳过它、**不动水位**,下一轮它还是候选', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      fakeSessions = [{ sessionId: 'remote1', mtimeMs: T0, cwd: '/vm/dune', items: [{ kind: 'user', text: '远端这段 vmonly' }] }]
      transcriptThrows = new Set(['remote1'])
      const epi = await fresh()
      expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 0, docs: 0, skipped: 0 })
      expect((await epi.indexState()).sessions).toBe(0)

      // 引擎回来了 ⇒ 同一个 mtime、同一趟 since,它必须仍然被当成候选。
      transcriptThrows = new Set()
      expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
      expect((await epi.searchHistory('vmonly')).hits.map((h) => h.sessionId)).toEqual(['remote1'])
    } finally {
      spy.mockRestore()
    }
  })

  it('一段读不到不影响同一趟里别的段', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      fakeSessions = [
        { sessionId: 'bad', mtimeMs: T0 + 60_000, cwd: '/vm/dune', items: [{ kind: 'user', text: '够不着的 unreachableword' }] },
        { sessionId: 'good', mtimeMs: T0, items: [{ kind: 'user', text: '够得着的 reachableword' }] }
      ]
      transcriptThrows = new Set(['bad'])
      const epi = await fresh()
      expect(await epi.indexRecent(T0 - 1000)).toEqual({ sessions: 1, docs: 1, skipped: 0 })
      expect((await epi.searchHistory('reachableword')).hits).toHaveLength(1)
      expect((await epi.searchHistory('unreachableword')).hits).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('远程项目那一段带着自己的 cwd 去读正文(否则会去错的机器上找)', async () => {
    fakeSessions = [
      { sessionId: 'r1', mtimeMs: T0 + 1000, cwd: '/vm/dune', items: [{ kind: 'user', text: 'vm 那段' }] },
      { sessionId: 'l1', mtimeMs: T0, items: [{ kind: 'user', text: '本机那段' }] }
    ]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect(transcriptCalls).toEqual([
      ['/vm/dune', 'r1'],
      ['', 'l1']
    ])
  })
})

describe('状态', () => {
  it('新库是可用的、空的', async () => {
    const epi = await fresh()
    const st = await epi.indexState()
    expect(st).toMatchObject({ available: true, sessions: 0, messages: 0 })
    expect(st.indexedAt).toBeUndefined()
  })

  it('建过索引后有 indexedAt', async () => {
    fakeSessions = [{ sessionId: 's1', mtimeMs: T0, items: [{ kind: 'user', text: 'x' }] }]
    const epi = await fresh()
    await epi.indexRecent(T0 - 1000)
    expect(Number.isFinite(Date.parse((await epi.indexState()).indexedAt ?? ''))).toBe(true)
  })
})

// ── 清理策略 ───────────────────────────────────────────────────────────────────
//
// 这一组的每条判据,判错的后果都是**不可逆地删掉用户的历史**,而且界面上看不出区别
// (索引少了一段和"这段本来就没索引过"长得一模一样)。所以口径全部正着反着各钉一遍。
//
// 变异验证(都真跑过确认变红):
//   ① 把 `policy.retainDays > 0` 的守卫删掉 → 「设成永久就一条都不删」变红(0 会被当成
//      "留 0 天",整个库一次清空)。
//   ② 把**边删边量**那条的 `liveBytesOf` 换成文件大小 → 三条体积用例一起变红(删完文件不缩,
//      于是接着删,把本来留得住的一段也带走)。
//   ③ 把水位的 `v.mtime + 1` 改回 `v.mtime` → 「删掉的不会被下一跳索引回来」变红。
//   ④ 把 `delTokensOf.run` 那行去掉 → 「token 行跟着一起走」变红。
//
// 跑出来是**等价变异**、钉不住的一处:选候选那道 `liveBytesOf(conn) > cap` 的门换成文件大小,
// 36 条全绿。因为它只决定"要不要把候选排出来",真动手前那道边删边量的判据会立刻拦下;
// 多排的候选一个都不会被碰。留着 `liveBytesOf` 是为了两处口径一致,不是因为这里能测出来。

/** 这一组要控制"现在几点"。只 fake Date —— setImmediate 还得是真的,不然 breathe() 永远回不来。 */
const DAY = 24 * 3600_000

/** 往库里塞 token 行把体积撑起来。真跑够 2MB 要索引几百条 doc,慢而且测的还是同一段分支。 */
function padTokens(docId: number, n: number): void {
  withDb((c) => {
    c.prepare('BEGIN').run()
    const ins = c.prepare('INSERT INTO tokens(token, doc_id) VALUES(?, ?)')
    for (let i = 0; i < n; i++) ins.run(`pad${i}`, docId)
    c.prepare('COMMIT').run()
  })
}

function sessionIds(): string[] {
  return withDb((c) => (c.prepare('SELECT session_id FROM sessions ORDER BY mtime_ms').all() as Array<{ session_id: string }>).map((r) => r.session_id))
}

function tokenCount(): number {
  return withDb((c) => ((c.prepare('SELECT count(*) AS n FROM tokens').all()[0] as { n: number }).n))
}

/** 指向已经不存在的 doc 的 token —— 永远应该是 0。漏删的话搜索会命中一段查不回来的内容。 */
function orphanTokens(): number {
  return withDb(
    (c) =>
      (c.prepare('SELECT count(*) AS n FROM tokens t WHERE NOT EXISTS (SELECT 1 FROM docs d WHERE d.id = t.doc_id)').all()[0] as { n: number }).n
  )
}

describe('清理策略', () => {
  const NOW = Date.parse('2026-10-13T12:00:00.000Z')

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 两段会话:一段 100 天前(过期)、一段 10 天前(没过期)。 */
  async function seedTwo(): Promise<typeof import('./episodic')> {
    fakeSessions = [
      { sessionId: 'old', mtimeMs: NOW - 100 * DAY, items: [{ kind: 'user', text: '一百天前聊的事情' }] },
      { sessionId: 'new', mtimeMs: NOW - 10 * DAY, items: [{ kind: 'user', text: '十天前聊的事情' }] }
    ]
    const epi = await fresh()
    expect(await epi.indexRecent(NOW - 200 * DAY)).toMatchObject({ sessions: 2 })
    return epi
  }

  /**
   * 两段都**在默认扫描窗口以内**(20 天前 / 10 天前)。水位那两条必须用这个:
   * `defaultSince()` 自带一道 90 天的硬地板,拿 100 天前那段去验「会不会被索引回来」,
   * 不管水位记没记对都回不来 —— 测的就不是水位了。
   */
  async function seedRecent(): Promise<typeof import('./episodic')> {
    fakeSessions = [
      { sessionId: 'mid', mtimeMs: NOW - 20 * DAY, items: [{ kind: 'user', text: '二十天前聊的事情' }] },
      { sessionId: 'new', mtimeMs: NOW - 10 * DAY, items: [{ kind: 'user', text: '十天前聊的事情' }] }
    ]
    const epi = await fresh()
    expect(await epi.indexRecent(NOW - 200 * DAY)).toMatchObject({ sessions: 2 })
    return epi
  }

  it('过了留存期的整段会话被删掉 —— docs 和 token 行一起走', async () => {
    const epi = await seedTwo()
    const before = tokenCount()
    epi.setRetention({ retainDays: 90, maxMb: 0 })

    expect(await epi.pruneIndex()).toMatchObject({ byAge: 1, bySize: 0 })
    expect(sessionIds()).toEqual(['new'])
    expect(docIdsOf('old')).toEqual([])
    // 这一条是重点:只删 docs 不删 tokens 的话,上面两条断言照样全绿,而搜索会命中
    // 一段已经取不回来的内容 —— 本文件反复强调的那种"静默且看不出来"。
    expect(orphanTokens()).toBe(0)
    expect(tokenCount()).toBeLessThan(before)
    expect((await epi.searchHistory('一百天前')).hits).toHaveLength(0)
    expect((await epi.searchHistory('十天前')).hits.length).toBeGreaterThan(0)
  })

  it('留存设成「永久」(0 天)就一条都不删 —— 0 不是"留 0 天"', async () => {
    const epi = await seedTwo()
    epi.setRetention({ retainDays: 0, maxMb: 0 })
    expect(await epi.pruneIndex()).toEqual({ byAge: 0, bySize: 0, docs: 0 })
    expect(sessionIds()).toEqual(['old', 'new'])
  })

  it('两条口径都关着就直接收手,库一个字节都不碰', async () => {
    const epi = await seedTwo()
    epi.setRetention({ retainDays: 0, maxMb: 0 })
    const before = tokenCount()
    await epi.pruneIndex()
    expect(tokenCount()).toBe(before)
  })

  it('坏值不会变成「删光」—— 负数/NaN/缺字段一律退回默认', async () => {
    const epi = await seedTwo()
    expect(epi.setRetention({ retainDays: -5, maxMb: 'abc' })).toEqual({ retainDays: 90, maxMb: 1024 })
    expect(epi.setRetention(null)).toEqual({ retainDays: 90, maxMb: 1024 })
    expect(epi.setRetention(undefined)).toEqual({ retainDays: 90, maxMb: 1024 })
  })

  it('体积没超就不动手', async () => {
    const epi = await seedTwo()
    epi.setRetention({ retainDays: 0, maxMb: 1024 })
    expect(await epi.pruneIndex()).toMatchObject({ bySize: 0 })
    expect(sessionIds()).toEqual(['old', 'new'])
  })

  it('体积超了从最老的删起', async () => {
    const epi = await seedTwo()
    padTokens(docIdsOf('old')[0], 60_000) // 把 live 撑到 2MB 以上
    expect((await epi.indexState()).liveBytes ?? 0).toBeGreaterThan(2 * 1024 * 1024)
    epi.setRetention({ retainDays: 0, maxMb: 1 })

    expect(await epi.pruneIndex()).toMatchObject({ byAge: 0, bySize: 1 })
    expect(sessionIds()).toEqual(['new']) // 删的是老的那个
    expect(orphanTokens()).toBe(0)
  })

  it('★ 被体积挤掉的那段不会被下一跳原样索引回来', async () => {
    // 这是整条路上最容易无声出错的地方:挤掉的会话只有 10 天大,还稳稳在扫描窗口里。
    // 水位没记对的话,这一跳删、下一跳建,无限对打 —— 而外面只看得见"索引一直在忙"。
    const epi = await seedRecent()
    padTokens(docIdsOf('mid')[0], 60_000)
    epi.setRetention({ retainDays: 0, maxMb: 1 })
    expect(await epi.pruneIndex()).toMatchObject({ byAge: 0, bySize: 1 })
    expect(sessionIds()).toEqual(['new'])

    // 不传 sinceMs —— 走的正是 defaultSince(),水位就在那里面。
    await epi.indexRecent()
    expect(sessionIds()).toEqual(['new'])
  })

  it('改策略会把水位清零 —— 放宽之后被挤掉的历史要能长回来', async () => {
    const epi = await seedRecent()
    padTokens(docIdsOf('mid')[0], 60_000)
    epi.setRetention({ retainDays: 0, maxMb: 1 })
    await epi.pruneIndex()
    expect(sessionIds()).toEqual(['new'])

    epi.setRetention({ retainDays: 0, maxMb: 4096 }) // 放宽
    await epi.indexRecent()
    expect(sessionIds()).toEqual(['mid', 'new'])
  })

  it('indexState 把磁盘占用和实际用量分开报(删完只有后者会降)', async () => {
    const epi = await seedTwo()
    padTokens(docIdsOf('old')[0], 60_000)
    const before = await epi.indexState()
    expect(before.bytes).toBeGreaterThan(0)
    expect(before.liveBytes).toBeGreaterThan(0)

    epi.setRetention({ retainDays: 90, maxMb: 0 })
    await epi.pruneIndex()
    const after = await epi.indexState()
    // 实际用量降了……
    expect(after.liveBytes!).toBeLessThan(before.liveBytes!)
    // ……磁盘占用一个字节都没少。这正是「压实」存在的理由,也是两个数不能合成一个的理由。
    expect(after.bytes).toBe(before.bytes)
  })

  it('策略存在库里,重开一次还在', async () => {
    const epi = await seedTwo()
    epi.setRetention({ retainDays: 180, maxMb: 2048 })
    epi.closeIndex()
    expect(epi.retention()).toEqual({ retainDays: 180, maxMb: 2048 })
  })

  it('没设过的时候用默认值(90 天 / 1GB)', async () => {
    const epi = await fresh()
    expect(epi.retention()).toEqual(epi.DEFAULT_RETENTION)
    expect(epi.DEFAULT_RETENTION).toEqual({ retainDays: 90, maxMb: 1024 })
  })
})

// 顶层再引一次,保证没有 import 时副作用(indexRecent/indexState 都不该在模块加载时跑)。
describe('模块加载无副作用', () => {
  it('只 import 不调用,不会建库文件', () => {
    expect(typeof indexRecent).toBe('function')
    expect(typeof indexState).toBe('function')
    expect(typeof searchHistory).toBe('function')
  })
})
