// 「会话历史在哪台机器上读」的分流闸。(§5.6 / B4.5)
//
// 这一份不测「列得对不对」—— 两侧跑的是同一份 SDK。它只钉两件事,而这两件被破掉时
// **屏幕上不会有任何异常**:
//
//   1. **分流**:绑在远程引擎上的项目走 RPC,本机项目走 SDK。搞反了的表现是
//      「侧栏空的 / 下拉写 0 段 / 标题永不更新」—— 三处全都长得像"这个项目没聊过"。
//   2. **读不到必须抛**(`SessionsUnreachable`),不许静默变成 `[]` / `0`。这是 §5.6 唯一的
//      硬约束:一个安静的空列表就是**替那台引擎说了一句没人验证过的话**。
//
// 例外只有一条:`sessionInfoAt` 刻意不抛(标题轮询本来就重试,"读不到"和"还没落盘"
// 对它是同一种反应)。那一条也在下面钉着 —— 免得哪天有人"顺手统一一下"。

import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { NodeRpcRequest } from './harness-fs'
import type { RemoteFsFailure } from './harness/remote-fs'

/** 这个 cwd 归哪台引擎(null = 本机)。生产里是 `projects.ts` 的路径前缀匹配。 */
let owner: string | null = null
/** 项目册子(`projectDirForSession` 要逐个项目问一遍)。 */
let projectDirs: string[] = ['/w/dune', '/vm/dune']
vi.mock('./projects', () => ({
  remoteHarnessForPath: (p: string) => (owner && p.startsWith('/vm/') ? owner : null),
  // B9:挑"哪些是远程"改用只回是非的那一位(歧义时仍算远程)。
  isRemoteProjectPath: (p: string) => !!owner && p.startsWith('/vm/'),
  listProjects: () => ({ projects: projectDirs.map((dir, i) => ({ id: `p${i}`, dir })) })
}))

/** 发出去的每一条 RPC。 */
const sent: NodeRpcRequest[] = []
/** 下一次 RPC 回什么(`rpcFailure === null` 那一支)。`null` = 回包被判废。 */
let rpcReply: unknown = null
/** 非 null 时:这条 RPC 没成,缘由就是它。 */
let rpcFailure: RemoteFsFailure | null = null
/** 每条 RPC 带下去的 opts(`ifLive` 那一位靠它钉)。和 `sent` 同序。 */
const sentOpts: unknown[] = []
/**
 * 远程那支慢多久才回(毫秒)。给「跨项目扇出是并行的」那一条用:串行版本的总耗时是**各项目
 * 之和**,并行版本是**最慢那一支** —— 这是唯一能把两者分开的观察量。
 */
let rpcDelayMs = 0
vi.mock('./harness/remote-fs', () => ({
  remoteFs: async (_id: string, req: NodeRpcRequest, opts?: unknown) => {
    sent.push(req)
    sentOpts.push(opts)
    if (rpcDelayMs > 0) await new Promise((r) => setTimeout(r, rpcDelayMs))
    return rpcFailure ? null : rpcReply
  },
  remoteFsTry: async (_id: string, req: NodeRpcRequest, opts?: unknown) => {
    sent.push(req)
    sentOpts.push(opts)
    if (rpcDelayMs > 0) await new Promise((r) => setTimeout(r, rpcDelayMs))
    return rpcFailure ? { ok: false, failure: rpcFailure } : { ok: true, value: rpcReply }
  }
}))

/** 本机那支走 SDK。参数记下来 —— 验的是"确实用 cwd 去问的",不是它读到了什么。 */
const sdkCalls: Array<{ fn: string; args: unknown[] }> = []
let sdkList: unknown = [{ sessionId: 'local-1', lastModified: 9 }]
let sdkInfo: unknown = { sessionId: 'local-1', lastModified: 9 }
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  listSessions: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'listSessions', args })
    return Promise.resolve(sdkList)
  },
  getSessionInfo: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'getSessionInfo', args })
    return Promise.resolve(sdkInfo)
  }
}))

/** 本机那支的 count 走 readdir(不是 SDK)—— 桩掉,免得摸这台机器真实的 `~/.claude`。 */
let localCount = 231
/** 本机那侧「这个项目下有没有这段记录」的答案(按 `dir|id` 索引)。 */
const localHas = new Set<string>()
vi.mock('./transcript-dir', () => ({
  countProjectSessions: (dir: string) => {
    sdkCalls.push({ fn: 'countProjectSessions', args: [dir] })
    return localCount
  },
  sessionFileExists: (dir: string, id: string) => {
    sdkCalls.push({ fn: 'sessionFileExists', args: [dir, id] })
    return localHas.has(`${dir}|${id}`)
  }
}))

/**
 * 本机那侧的 jsonl 读写。生产里 `./transcript` 一路 import 到 Electron,所以 session-repo 是
 * **惰性** import 它的 —— 桩在这儿正好把那条链整个换掉。
 *
 * `localPath` 单独一个变量:三态的判据是**那份文件在不在**,不是 `readSessionTranscript`
 * 回的数组长不长(见 session-repo.ts:157 那段注释),所以两者要能分别摆弄。
 */
let localPath: string | null = '/home/me/.claude/projects/-w-dune/s-1.jsonl'
let localItems: unknown = [{ kind: 'user', text: '本机那段' }]
let localDeleted = true
let localMtimes = new Map<string, number>([['s-1', 5]])
/** 全树扫(`listRecentTranscripts`)—— `recentSessionsEverywhere` 的本机那一半。 */
let localRecentAll: Array<{ sessionId: string; mtimeMs: number }> = []
/** 单项目扫(`recentSessionsIn`)—— `recentSessionsAt` 的本机那一支。 */
let localRecentIn: Array<{ sessionId: string; mtimeMs: number }> = []
vi.mock('./transcript', () => ({
  findTranscriptPath: (id: string) => {
    sdkCalls.push({ fn: 'findTranscriptPath', args: [id] })
    return localPath
  },
  readSessionTranscript: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'readSessionTranscript', args })
    return localItems
  },
  deleteSessionFile: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'deleteSessionFile', args })
    return localDeleted
  },
  sessionMtimes: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'sessionMtimes', args })
    return localMtimes
  },
  listRecentTranscripts: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'listRecentTranscripts', args })
    return localRecentAll
  },
  recentSessionsIn: (...args: unknown[]) => {
    sdkCalls.push({ fn: 'recentSessionsIn', args })
    return localRecentIn
  }
}))

const {
  countSessionsAt,
  deleteSessionAt,
  mtimesAt,
  projectDirForSession,
  recentSessionsAt,
  recentSessionsEverywhere,
  SessionsUnreachable,
  sessionInfoAt,
  sessionsAt,
  transcriptAt
} = await import('./session-repo')

beforeEach(() => {
  owner = 'colima'
  sent.length = 0
  sentOpts.length = 0
  rpcDelayMs = 0
  sdkCalls.length = 0
  rpcReply = null
  rpcFailure = null
  sdkList = [{ sessionId: 'local-1', lastModified: 9 }]
  sdkInfo = { sessionId: 'local-1', lastModified: 9 }
  localCount = 231
  localHas.clear()
  projectDirs = ['/w/dune', '/vm/dune']
  localPath = '/home/me/.claude/projects/-w-dune/s-1.jsonl'
  localItems = [{ kind: 'user', text: '本机那段' }]
  localDeleted = true
  localMtimes = new Map<string, number>([['s-1', 5]])
  localRecentAll = []
  localRecentIn = []
})

describe('本机项目 —— 一行 RPC 都不发', () => {
  it('sessionsAt 走 SDK,dir/limit 原样递下去', async () => {
    expect(await sessionsAt('/w/dune', 30)).toEqual([{ sessionId: 'local-1', lastModified: 9 }])
    expect(sdkCalls).toEqual([{ fn: 'listSessions', args: [{ dir: '/w/dune', limit: 30 }] }])
    expect(sent).toEqual([])
  })

  it('sessionInfoAt 走 SDK;SDK 回 undefined ⇒ 归一成 null(上层只认 null)', async () => {
    sdkInfo = undefined
    expect(await sessionInfoAt('/w/dune', 's-1')).toBeNull()
    expect(sdkCalls).toEqual([{ fn: 'getSessionInfo', args: ['s-1', { dir: '/w/dune' }] }])
  })

  it('countSessionsAt 走 readdir(不是 `listSessions().length`)', async () => {
    // 做成 list().length 的那天,每次刷手机项目下拉都要 parse 231 段 jsonl。
    expect(await countSessionsAt('/w/dune')).toBe(231)
    expect(sdkCalls).toEqual([{ fn: 'countProjectSessions', args: ['/w/dune'] }])
    expect(sent).toEqual([])
  })

  it('本机项目**不抛** —— 目录不存在时 SDK/readdir 自己已经回空了', async () => {
    sdkList = []
    localCount = 0
    expect(await sessionsAt('/w/新项目', 30)).toEqual([])
    expect(await countSessionsAt('/w/新项目')).toBe(0)
  })
})

describe('远程项目 —— 三条都走 RPC,一行 SDK 都不碰', () => {
  it('sessionsAt 发 sessions.list', async () => {
    rpcReply = [{ sessionId: 'r-1', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色' }]
    expect(await sessionsAt('/vm/dune', 5)).toEqual([
      { sessionId: 'r-1', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色' }
    ])
    expect(sent).toEqual([{ op: 'sessions.list', cwd: '/vm/dune', limit: 5 }])
    // ★ 这一句是关键:碰了 SDK 就说明它在**这台 mac** 上找那份 jsonl —— 那是原来的 bug。
    expect(sdkCalls).toEqual([])
  })

  it('sessionInfoAt 发 sessions.info', async () => {
    rpcReply = { sessionId: 'r-1', lastModified: 3 }
    expect(await sessionInfoAt('/vm/dune', 'r-1')).toEqual({ sessionId: 'r-1', lastModified: 3 })
    expect(sent).toEqual([{ op: 'sessions.info', cwd: '/vm/dune', sessionId: 'r-1' }])
    expect(sdkCalls).toEqual([])
  })

  it('countSessionsAt 发 sessions.count', async () => {
    rpcReply = 7
    expect(await countSessionsAt('/vm/dune')).toBe(7)
    expect(sent).toEqual([{ op: 'sessions.count', cwd: '/vm/dune' }])
    expect(sdkCalls).toEqual([])
  })

  it('远程回 0 段是合法的(那个项目在 VM 上真没聊过)—— 不抛', async () => {
    rpcReply = []
    expect(await sessionsAt('/vm/新项目', 30)).toEqual([])
    rpcReply = 0
    expect(await countSessionsAt('/vm/新项目')).toBe(0)
  })
})

describe('★ 读不到 ≠ 没聊过', () => {
  it('sessions.list 读不到 ⇒ 抛 SessionsUnreachable,**不是**空数组', async () => {
    rpcReply = null
    await expect(sessionsAt('/vm/dune', 30)).rejects.toThrow(SessionsUnreachable)
  })

  it('sessions.count 读不到 ⇒ 抛,**不是** 0', async () => {
    // 静默的 0 会在手机项目下拉里写「0 段」—— 和"真没聊过"一模一样。
    rpcReply = null
    await expect(countSessionsAt('/vm/dune')).rejects.toThrow(SessionsUnreachable)
  })

  it('抛出来那句话里有引擎名和 op —— 它会原样进界面,得能看出是哪台机器够不着', async () => {
    rpcReply = null
    owner = '办公台式机'
    const err = await sessionsAt('/vm/dune', 30).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SessionsUnreachable)
    // 动态 import 拿到的是**值**绑定,所以这里要 InstanceType 而不是直接当类型名用。
    expect((err as InstanceType<typeof SessionsUnreachable>).harnessId).toBe('办公台式机')
    expect((err as Error).message).toContain('办公台式机')
    expect((err as Error).message).toContain('sessions.list')
  })

  it('★ sessionInfoAt 刻意**不抛** —— 标题轮询本来就重试,读不到和还没落盘对它是同一件事', async () => {
    // 统一成"也抛"的那天,每一档探针都得包一个 try/catch,而漏掉一个就是一次崩。
    rpcReply = null
    expect(await sessionInfoAt('/vm/dune', 'r-1')).toBeNull()
  })
})

// 真事:B4.5 的 `sessions.*` 源码改完了,但 `npm run dev` 不跑 build:harness-node ⇒ 宿主那份
// bundle 停在改动之前 ⇒ ensureDeployed 的 sha 比对"正确地"认为不用推 ⇒ VM 里的节点回
// `{ok:false,reason:"不认识的 op:sessions.list"}`。当时屏幕上只有一句「读不到节点「colima」上的
// 会话记录」,和"隧道断了"长得一模一样,定位花了半小时。这一组钉的就是"别再让它长得一样"。
// 2026-08-27 又收窄了一次:原来钉的是字面「重连」,而设置里**根本没有**断开/重连这颗按钮
// (`harness:*` 那 23 条 IPC 里没有 stop/reconnect)—— 用户照着那句话找了一圈没找到。
// 现在钉的是「指到一颗真存在的按钮上」:向导第 ⑤ 步「装执行节点」(settings.tsx:4270)。
describe('★ 节点比控制面旧 —— 要指出一个真做得到的动作,不能只说「读不到」', () => {
  it('sessions.list 撞上 stale-node ⇒ 那句话里有「装执行节点」和 op 名,且不含"读不到"那种笼统说法', async () => {
    rpcFailure = { kind: 'stale-node', op: 'sessions.list' }
    const err = await sessionsAt('/vm/dune', 30).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SessionsUnreachable)
    const msg = (err as Error).message
    expect(msg).toContain('比 Selena 旧')
    expect(msg).toContain('装执行节点')
    // ⚠️ 别再回到「断开重连」——那个动作界面上不存在。
    expect(msg).not.toContain('断开重连')
    expect(msg).toContain('sessions.list')
    expect(msg).toContain('colima')
    // ★ 关键:它**不能**再是那句和"隧道断了"共用的话 —— 两者的修法毫无关系。
    expect(msg).not.toContain('读不到')
  })

  it('sessions.count 同理', async () => {
    rpcFailure = { kind: 'stale-node', op: 'sessions.count' }
    const err = await countSessionsAt('/vm/dune').catch((e: unknown) => e)
    expect((err as Error).message).toContain('装执行节点')
    expect((err as Error).message).toContain('sessions.count')
  })

  it('其余三种失败(送不到 / 被拒 / 形状不对)仍是原来那句 —— 不许反过来乱劝人去重推节点', async () => {
    for (const failure of [
      { kind: 'unreachable' } as const,
      { kind: 'refused', reason: '路径越界或形状不对' } as const,
      { kind: 'malformed' } as const
    ]) {
      rpcFailure = failure
      const err = await sessionsAt('/vm/dune', 30).catch((e: unknown) => e)
      expect((err as Error).message).toContain('读不到节点「colima」')
      expect((err as Error).message).not.toContain('装执行节点')
    }
  })

  // 2026-12-17:控制面的形状校验漏了一种 kind,整段历史被判废,屏幕上却是那句和"隧道断了"
  // 共用的话。三种失败的修法互不相干,所以每种都要说出自己的原因,而且互相不串。
  it('其余三种失败各自说出原因,互不串', async () => {
    const said = async (failure: typeof rpcFailure): Promise<string> => {
      rpcFailure = failure
      return ((await sessionsAt('/vm/dune', 30).catch((e: unknown) => e)) as Error).message
    }
    const unreachable = await said({ kind: 'unreachable' })
    const refused = await said({ kind: 'refused', reason: '路径越界或形状不对' })
    const malformed = await said({ kind: 'malformed' })

    expect(unreachable).toContain('没连上节点')
    expect(refused).toContain('节点拒绝了这次请求:路径越界或形状不对')
    expect(malformed).toContain('回包的形状 Selena 不认识')
    expect(malformed).toContain('不是网络问题')

    expect(unreachable).not.toMatch(/拒绝|形状/)
    expect(refused).not.toMatch(/没连上|不是网络问题/)
    expect(malformed).not.toMatch(/没连上|拒绝/)

    expect(await said({ kind: 'refused', reason: '' })).toContain('它没说原因')
  })

  it('failure 挂在错误对象上 —— 上层要能不靠字符串匹配就分开这几种', async () => {
    rpcFailure = { kind: 'stale-node', op: 'sessions.list' }
    const err = (await sessionsAt('/vm/dune', 30).catch((e: unknown) => e)) as InstanceType<
      typeof SessionsUnreachable
    >
    expect(err.failure).toEqual({ kind: 'stale-node', op: 'sessions.list' })
  })
})

// ── 正文 ────────────────────────────────────────────────────────────────────
//
// 这一组钉的是**三态**:有内容 / `null`(这台机器上没这个 id)/ 抛(读不到那台引擎)。
// 界面上要说三句不同的话,而把 null 和 `[]` 混成一件事的表现是:一段刚开出来、只有 meta
// 行的会话被说成"记录已经不在了"。
describe('transcriptAt —— 正文读哪台机器', () => {
  it('本机项目走 ./transcript,withImages 原样递下去(边车图库在这台 mac 上)', async () => {
    expect(await transcriptAt('/w/dune', 's-1', { withImages: true })).toEqual([
      { kind: 'user', text: '本机那段' }
    ])
    expect(sdkCalls).toEqual([
      { fn: 'findTranscriptPath', args: ['s-1'] },
      { fn: 'readSessionTranscript', args: ['s-1', { withImages: true }] }
    ])
    expect(sent).toEqual([])
  })

  it('★ 本机:文件不在 ⇒ null(而不是空数组)—— 这两句话在界面上不一样', async () => {
    localPath = null
    expect(await transcriptAt('/w/dune', 's-1')).toBeNull()
    // 文件都没找到就不该再去读它
    expect(sdkCalls).toEqual([{ fn: 'findTranscriptPath', args: ['s-1'] }])
  })

  it('★ 本机:文件在、正文空 ⇒ `[]` 而不是 null(刚建的会话只有 meta 行)', async () => {
    localItems = []
    expect(await transcriptAt('/w/dune', 's-1')).toEqual([])
  })

  it('远程项目发 sessions.transcript,一行 ./transcript 都不碰', async () => {
    rpcReply = [{ kind: 'user', text: 'VM 里那段' }]
    expect(await transcriptAt('/vm/dune', 'r-1', { withImages: true })).toEqual([
      { kind: 'user', text: 'VM 里那段' }
    ])
    expect(sent).toEqual([{ op: 'sessions.transcript', cwd: '/vm/dune', sessionId: 'r-1' }])
    // ★ 碰了本机那侧就说明它在这台 mac 上找那份 jsonl —— 那正是"点开一片空白"的病灶。
    expect(sdkCalls).toEqual([])
  })

  it('远程回 null 是合法答案(VM 上确实没这个 id)—— 不抛', async () => {
    rpcReply = null
    rpcFailure = null
    expect(await transcriptAt('/vm/dune', 'r-1')).toBeNull()
  })

  it('★ 读不到那台引擎 ⇒ 抛,**不是** null —— 否则会说成"记录已经不在了"', async () => {
    rpcFailure = { kind: 'unreachable' }
    await expect(transcriptAt('/vm/dune', 'r-1')).rejects.toThrow(SessionsUnreachable)
  })
})

// ── 删除 ────────────────────────────────────────────────────────────────────
describe('deleteSessionAt —— 删的是跑它那台机器上的文件', () => {
  it('本机项目走 unlink', async () => {
    expect(await deleteSessionAt('/w/dune', 's-1')).toBe(true)
    expect(sdkCalls).toEqual([{ fn: 'deleteSessionFile', args: ['s-1'] }])
    expect(sent).toEqual([])
  })

  it('远程项目发 sessions.delete', async () => {
    rpcReply = { ok: true }
    expect(await deleteSessionAt('/vm/dune', 'r-1')).toBe(true)
    expect(sent).toEqual([{ op: 'sessions.delete', cwd: '/vm/dune', sessionId: 'r-1' }])
    expect(sdkCalls).toEqual([])
  })

  it('那台机器上没这个文件 ⇒ false(不是错误)', async () => {
    rpcReply = { ok: false }
    expect(await deleteSessionAt('/vm/dune', 'r-1')).toBe(false)
  })

  it('★ 读不到那台引擎 ⇒ 抛,**不是** false —— 一个静默的 false 就是在说"删过了"', async () => {
    // 侧栏是乐观删除:静默 false 会让那条消失、下次刷新又回来,而人以为自己删掉了。
    rpcFailure = { kind: 'unreachable' }
    await expect(deleteSessionAt('/vm/dune', 'r-1')).rejects.toThrow(SessionsUnreachable)
  })
})

// ── 时间 ────────────────────────────────────────────────────────────────────
describe('mtimesAt —— 手机列表那一行时间', () => {
  it('本机项目走 statSync 那一份', async () => {
    expect(await mtimesAt('/w/dune', ['s-1'])).toEqual(new Map([['s-1', 5]]))
    expect(sdkCalls).toEqual([{ fn: 'sessionMtimes', args: ['/w/dune', ['s-1']] }])
  })

  it('远程项目发 sessions.mtimes;回包那个对象翻成 Map', async () => {
    rpcReply = { 'r-1': 11, 'r-2': 12 }
    expect(await mtimesAt('/vm/dune', ['r-1', 'r-2'])).toEqual(
      new Map([
        ['r-1', 11],
        ['r-2', 12]
      ])
    )
    expect(sent).toEqual([{ op: 'sessions.mtimes', cwd: '/vm/dune', ids: ['r-1', 'r-2'] }])
    expect(sdkCalls).toEqual([])
  })

  it('读不到 ⇒ 抛(整批都没时间 ≠ 整批都还没落盘)', async () => {
    rpcFailure = { kind: 'unreachable' }
    await expect(mtimesAt('/vm/dune', ['r-1'])).rejects.toThrow(SessionsUnreachable)
  })
})

// ── 归属 ────────────────────────────────────────────────────────────────────
//
// 手机端的 `chat.resume-session` 手上只有一个 sessionId,所以得逐个项目问一遍。这一组钉的是
// **顺序**:先扫完所有本机项目(一次 existsSync,几乎免费),再问远程的(一次 RPC)。
describe('projectDirForSession —— 只有 sessionId 时找归属', () => {
  it('本机项目命中 ⇒ 一行 RPC 都不发', async () => {
    localHas.add('/w/dune|s-1')
    expect(await projectDirForSession('s-1')).toBe('/w/dune')
    expect(sent).toEqual([])
  })

  it('★ 本机全没有才去问远程 —— 顺序反了的话每次开历史都要多一趟隧道往返', async () => {
    rpcReply = { sessionId: 'r-1', lastModified: 3 }
    expect(await projectDirForSession('r-1')).toBe('/vm/dune')
    expect(sdkCalls).toEqual([{ fn: 'sessionFileExists', args: ['/w/dune', 'r-1'] }])
    expect(sent).toEqual([{ op: 'sessions.info', cwd: '/vm/dune', sessionId: 'r-1' }])
  })

  it('哪儿都没有 ⇒ null(手机手上那份列表旧了,不是故障)', async () => {
    rpcReply = null
    expect(await projectDirForSession('没有这段')).toBeNull()
  })

  it('远程引擎够不着时跳过它 —— 这一步只是在找归属,真正读的时候才该报错', async () => {
    // 这里抛出来的话,一台离线的引擎会让**所有**项目的历史都打不开。
    rpcFailure = { kind: 'unreachable' }
    localHas.add('/w/dune|s-1')
    expect(await projectDirForSession('s-1')).toBe('/w/dune')
    rpcFailure = { kind: 'unreachable' }
    expect(await projectDirForSession('r-1')).toBeNull()
  })
})

describe('recentSessionsAt —— 一个项目最近动过哪些', () => {
  it('本机项目走单项目扫,一行 RPC 都不发', async () => {
    localRecentIn = [{ sessionId: 'l-1', mtimeMs: 9 }]
    expect(await recentSessionsAt('/w/dune', 100)).toEqual([{ sessionId: 'l-1', mtimeMs: 9 }])
    expect(sdkCalls).toEqual([{ fn: 'recentSessionsIn', args: ['/w/dune', 100] }])
    expect(sent).toEqual([])
  })

  it('远程项目走 sessions.recent,cwd/sinceMs 原样递下去', async () => {
    rpcReply = [{ sessionId: 'r-1', mtimeMs: 7 }]
    expect(await recentSessionsAt('/vm/dune', 100)).toEqual([{ sessionId: 'r-1', mtimeMs: 7 }])
    expect(sent).toEqual([{ op: 'sessions.recent', cwd: '/vm/dune', sinceMs: 100 }])
    expect(sdkCalls).toEqual([])
  })

  // ★ 这一条是整个 #13 的要害:静默的 `[]` 会让那些会话在**以后每一轮**都不是候选
  //   (水位按 session_id 记,漏了就是永久漏),表现是永远查不到、而且自己不会好。
  it('★ 引擎够不着 ⇒ 抛,不许静默回空', async () => {
    rpcFailure = { kind: 'unreachable' }
    await expect(recentSessionsAt('/vm/dune', 100)).rejects.toThrow(SessionsUnreachable)
  })

  it('回包判废也算读不到(空数组是"这段时间没动过",两回事)', async () => {
    rpcReply = null
    await expect(recentSessionsAt('/vm/dune', 100)).rejects.toThrow(SessionsUnreachable)
    rpcReply = []
    expect(await recentSessionsAt('/vm/dune', 100)).toEqual([])
  })

  it('节点比控制面旧 ⇒ 那句话要能指到「装执行节点」那一步', async () => {
    rpcFailure = { kind: 'stale-node', op: 'sessions.recent' }
    await expect(recentSessionsAt('/vm/dune', 100)).rejects.toThrow(/装执行节点/)
  })
})

describe('recentSessionsEverywhere —— 所有引擎上最近动过的', () => {
  it('本机那半仍然扫**整棵树**(那些不是 Selena 项目的目录不能丢覆盖)', async () => {
    localRecentAll = [{ sessionId: 'anywhere', mtimeMs: 9 }]
    rpcReply = []
    const r = await recentSessionsEverywhere(100)
    expect(r.items).toEqual([{ sessionId: 'anywhere', mtimeMs: 9, cwd: '' }])
    // 全树扫一次;本机项目 `/w/dune` **不**再单独扫一遍(那就重复了)
    expect(sdkCalls).toEqual([{ fn: 'listRecentTranscripts', args: [100] }])
    expect(sent).toEqual([{ op: 'sessions.recent', cwd: '/vm/dune', sinceMs: 100 }])
  })

  it('远程那批带上自己的 cwd(读正文时要靠它路由)', async () => {
    rpcReply = [{ sessionId: 'r-1', mtimeMs: 7 }]
    const r = await recentSessionsEverywhere(100)
    expect(r.items).toEqual([{ sessionId: 'r-1', mtimeMs: 7, cwd: '/vm/dune' }])
    expect(r.unreachable).toEqual([])
  })

  it('两边合起来按 mtime 排序,新的在前', async () => {
    localRecentAll = [{ sessionId: 'l-old', mtimeMs: 1 }, { sessionId: 'l-new', mtimeMs: 30 }]
    rpcReply = [{ sessionId: 'r-mid', mtimeMs: 20 }]
    const r = await recentSessionsEverywhere(0)
    expect(r.items.map((x) => x.sessionId)).toEqual(['l-new', 'r-mid', 'l-old'])
  })

  // B5a 把项目搬进 VM 之后,同一个 slug 在 mac 上还留着一份老的 jsonl。
  it('同一个 sessionId 两边都有 ⇒ 留新的那份,而且它带的是远程的 cwd', async () => {
    localRecentAll = [{ sessionId: 'moved', mtimeMs: 1 }]
    rpcReply = [{ sessionId: 'moved', mtimeMs: 99 }]
    const r = await recentSessionsEverywhere(0)
    expect(r.items).toEqual([{ sessionId: 'moved', mtimeMs: 99, cwd: '/vm/dune' }])
  })

  // ★ 这里**不抛**(别的引擎的结果是有用的),但那句话必须带出来给调用方转述。
  it('★ 一台引擎读不到 ⇒ 其余照给,缘由进 unreachable', async () => {
    localRecentAll = [{ sessionId: 'l-1', mtimeMs: 9 }]
    rpcFailure = { kind: 'unreachable' }
    const r = await recentSessionsEverywhere(100)
    expect(r.items.map((x) => x.sessionId)).toEqual(['l-1'])
    expect(r.unreachable).toHaveLength(1)
    expect(r.unreachable[0]).toContain('colima')
  })

  it('本机项目不产生 RPC —— 只有绑在远程引擎上的那些才问', async () => {
    projectDirs = ['/w/a', '/w/b', '/w/c']
    await recentSessionsEverywhere(100)
    expect(sent).toEqual([])
  })
})

// ── ifLive 透传 + 跨项目扇出是并行的 ─────────────────────────────────────────────
//
// 两条都是 2026-08-26 那个 bug(「手机上看不到历史会话,显示超时」)的修法:
//   · ifLive:枚举类读取不许把睡着的引擎叫起来(那趟 ssh + pollHealth 是 ~12 秒)。
//   · 并行:同一趟里 N 个远程项目的代价从"之和"变成"最慢那一支"。
// 两条漏掉都不会有任何功能症状,只会在引擎离线时把手机端的 10 秒预算撞穿 —— 所以要钉。
describe('ifLive 一路带到 remote-fs', () => {
  it('★ 五个入口都把 opts 原样递下去', async () => {
    rpcReply = []
    await sessionsAt('/vm/dune', 5, { ifLive: true })
    rpcReply = { sessionId: 's', lastModified: 1 }
    await sessionInfoAt('/vm/dune', 's', { ifLive: true })
    rpcReply = 7
    await countSessionsAt('/vm/dune', { ifLive: true })
    rpcReply = [['s', 3]]
    await mtimesAt('/vm/dune', ['s'], { ifLive: true })
    rpcReply = []
    await recentSessionsAt('/vm/dune', 0, { ifLive: true })
    expect(sentOpts).toEqual(Array(5).fill({ ifLive: true }))
  })

  it('不传就是不传 —— 桌面那条路照旧可以把引擎拉起来', async () => {
    rpcReply = []
    await sessionsAt('/vm/dune', 5)
    expect(sentOpts).toEqual([{}])
  })

  it('recentSessionsEverywhere 把 opts 带给每一台引擎', async () => {
    projectDirs = ['/vm/a', '/vm/b']
    rpcReply = []
    await recentSessionsEverywhere(0, { ifLive: true })
    expect(sentOpts).toEqual([{ ifLive: true }, { ifLive: true }])
  })
})

describe('recentSessionsEverywhere 的远程扇出是并行的', () => {
  // ★ 串行的代价不是"慢一点":每台够不着的引擎要付一次 pollHealth 的 12 秒,而这一趟的
  //   调用方(手机端列表、episodic 一跳)是有预算的。三个项目 × 60ms,串行 ≥180ms、
  //   并行 ≈60ms —— 阈值取 150ms,离两边都够远,不会因为机器忙而抖成假红。
  it('★ 三个远程项目各慢 60ms ⇒ 总耗时接近一个 60ms,不是三个之和', async () => {
    projectDirs = ['/vm/a', '/vm/b', '/vm/c']
    rpcReply = []
    rpcDelayMs = 60
    const t0 = Date.now()
    const r = await recentSessionsEverywhere(0)
    const spent = Date.now() - t0
    expect(sent).toHaveLength(3)
    expect(r.unreachable).toEqual([])
    expect(spent).toBeLessThan(150)
  })

  it('并行之后每一台的失败仍然各自记账(不是一台拖垮全部)', async () => {
    projectDirs = ['/vm/a', '/vm/b']
    rpcFailure = { kind: 'unreachable' }
    const r = await recentSessionsEverywhere(0)
    expect(r.items).toEqual([])
    expect(r.unreachable).toHaveLength(2)
  })
})

// ── 本机那一支按**引擎**再分一次(session-store.ts;多引擎 P0-C)──────────────────
// 设计文档 §3.2 C:同一个项目目录下可以同时有几种引擎的
// 会话。别家 store 认领了的 id 必须去别家读;没人认领的照旧是 Claude 的。这里用一个假 store 代替
// 将来的 Codex(runtime 借 'deepseek' 这个已在类型里的值,只是占位)。
//
// 变异验证(已实跑核对):storeFor 恒回 CLAUDE_STORE → 「认领了的」「fork/rewind」「transcriptPathAt」红;
// sessionsAt 只问 Claude → 「合并」红;mtimesAt 不分批 → 「mtimes」红;recentSessionsEverywhere 只扫 Claude
// → 「全集」红;projectDirForSession 不问别家 → 「找归属」红。
const { registerLocalSessionStore, __resetLocalSessionStoresForTest } = await import('./session-store')
const { forkSessionAt, rewindSessionAt, skippedText, transcriptPathAt } = await import('./session-repo')
type Store = import('./session-store').LocalSessionStore
describe('本机多引擎:谁认领归谁,没人认领归 Claude', () => {
  /** 假 store 被调到的每一次。 */
  const extraCalls: Array<{ fn: string; args: unknown[] }> = []
  /** 假 store 认领哪些 `cwd|id`。 */
  const owned = new Set<string>()
  const rec =
    <T>(fn: string, out: T) =>
    (...args: unknown[]): T => {
      extraCalls.push({ fn, args })
      return out
    }
  const fake: Store = {
    runtime: 'deepseek',
    owns: (cwd, id) => owned.has(`${cwd}|${id}`),
    pathOf: rec('pathOf', '/codex/rollout-x.jsonl'),
    list: rec('list', Promise.resolve([{ sessionId: 'x-new', lastModified: 20 }, { sessionId: 'x-old', lastModified: 1 }])),
    info: rec('info', Promise.resolve({ sessionId: 'x-1', lastModified: 7, summary: '那边的标题' })),
    count: rec('count', 4),
    transcript: rec('transcript', Promise.resolve([{ kind: 'user', text: '那边的正文' }] as never)),
    remove: rec('remove', true),
    mtimes: rec('mtimes', new Map([['x-1', 77]])),
    recentIn: rec('recentIn', [{ sessionId: 'x-r', mtimeMs: 50 }]),
    recentEverywhere: rec('recentEverywhere', [{ sessionId: 'x-e', mtimeMs: 60, cwd: '/w/dune' }]),
    fork: rec('fork', Promise.resolve({ ok: false, error: '这个引擎不支持分叉' })),
    rewind: rec('rewind', Promise.resolve({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0 }))
  }
  beforeEach(() => {
    __resetLocalSessionStoresForTest()
    extraCalls.length = 0
    owned.clear()
    owner = null // 全是本机项目
    registerLocalSessionStore(fake)
  })

  it('认领了的 id:info / transcript / delete 去别家读,一行 SDK / ./transcript 都不碰', async () => {
    owned.add('/w/dune|x-1')
    expect(await sessionInfoAt('/w/dune', 'x-1')).toEqual({ sessionId: 'x-1', lastModified: 7, summary: '那边的标题' })
    expect(await transcriptAt('/w/dune', 'x-1', { withImages: true })).toEqual([{ kind: 'user', text: '那边的正文' }])
    expect(await deleteSessionAt('/w/dune', 'x-1')).toBe(true)
    expect(extraCalls.map((c) => c.fn)).toEqual(['info', 'transcript', 'remove'])
    expect(extraCalls[1]?.args).toEqual(['/w/dune', 'x-1', { withImages: true }])
    expect(sdkCalls).toEqual([])
    expect(sent).toEqual([])
  })

  it('没人认领的 id:照旧是 Claude 的(别家一次都不被调)', async () => {
    expect(await sessionInfoAt('/w/dune', 'local-1')).toEqual({ sessionId: 'local-1', lastModified: 9 })
    expect(await transcriptAt('/w/dune', 's-1')).toEqual([{ kind: 'user', text: '本机那段' }])
    expect(extraCalls).toEqual([])
    expect(sdkCalls.map((c) => c.fn)).toEqual(['getSessionInfo', 'findTranscriptPath', 'readSessionTranscript'])
  })

  it('fork / rewind 认领了的去别家;别家说做不到就原样回(不抛、不退回 Claude)', async () => {
    owned.add('/w/dune|x-1')
    expect(await forkSessionAt('/w/dune', 'x-1', 'u-1', '标题', true)).toEqual({ ok: false, error: '这个引擎不支持分叉' })
    expect((await rewindSessionAt('/w/dune', 'x-1', 'u-1', true)).canRewind).toBe(false)
    expect(extraCalls.map((c) => [c.fn, ...c.args])).toEqual([
      ['fork', '/w/dune', 'x-1', 'u-1', '标题', true],
      ['rewind', '/w/dune', 'x-1', 'u-1', true]
    ])
  })

  describe('撤销凭据:逐家问,不看会话归谁', () => {
    const preview = (over: object) => ({ canRewind: false, filesChanged: [], insertions: 0, deletions: 0, ...over })
    const GONE = preview({ error: '用过了', undoGone: true })
    /** 一家只会答这一句的;`asked` 记它被问了什么。 */
    const store = (runtime: Store['runtime'], out: object, asked: unknown[][]): Store => ({ ...fake, runtime, rewind: async (...a) => (asked.push(a), out as never) })

    it('★ 会话早换成 Claude 的了(别家没认领):照样由发凭据的那家撤', async () => {
      const a: unknown[][] = []
      const b: unknown[][] = []
      __resetLocalSessionStoresForTest()
      registerLocalSessionStore(store('codex', GONE, a))
      registerLocalSessionStore(store('cursor', preview({ canRewind: true, filesChanged: ['a.ts'] }), b))
      expect(await rewindSessionAt('/w/dune', 's-claude', 'undo:abc', false)).toMatchObject({ canRewind: true, filesChanged: ['a.ts'] })
      expect([a, b]).toEqual([[['/w/dune', 's-claude', 'undo:abc', false]], [['/w/dune', 's-claude', 'undo:abc', false]]])
      expect(sdkCalls).toEqual([])
    })

    it('认得、但这次撤不了的:就是它的话,不再问下一家', async () => {
      const b: unknown[][] = []
      __resetLocalSessionStoresForTest()
      registerLocalSessionStore(store('codex', preview({ error: '回退之后又改过' }), []))
      registerLocalSessionStore(store('cursor', GONE, b))
      expect(await rewindSessionAt('/w/dune', 's-claude', 'undo:abc', false)).toEqual(preview({ error: '回退之后又改过' }))
      expect(b).toEqual([])
    })

    it('没有一家认得:说作废了,不落到 Claude 那边(它会说「没有进度点」)', async () => {
      __resetLocalSessionStoresForTest()
      registerLocalSessionStore(store('codex', GONE, []))
      expect(await rewindSessionAt('/w/dune', 's-claude', 'undo:abc', false)).toEqual(GONE)
    })

    it('★ 一家都没登记(刚启动、引擎删了):直说,不算作废,也不拿它去起 Claude', async () => {
      __resetLocalSessionStoresForTest()
      const r = await rewindSessionAt('/w/dune', 's-claude', 'undo:abc', false)
      expect(r).toMatchObject({ canRewind: false, error: expect.stringContaining('现在没在用') })
      expect(r).not.toHaveProperty('undoGone')
      expect(sdkCalls).toEqual([])
    })
  })

  it('transcriptPathAt:认领了的给别家的路径(不能拼一条 ~/.claude 下不存在的)', () => {
    owned.add('/w/dune|x-1')
    expect(transcriptPathAt('/w/dune', 'x-1')).toBe('/codex/rollout-x.jsonl')
  })

  it('sessionsAt 合并两家:按时间重排、截到 limit', async () => {
    sdkList = [{ sessionId: 'c-mid', lastModified: 9 }]
    const rows = await sessionsAt('/w/dune', 2)
    expect(rows.map((r) => r.sessionId)).toEqual(['x-new', 'c-mid'])
    expect(extraCalls).toEqual([{ fn: 'list', args: ['/w/dune', 2] }])
  })

  it('countSessionsAt 两家相加', async () => {
    localCount = 10
    expect(await countSessionsAt('/w/dune')).toBe(14)
  })

  it('mtimesAt 按归属分批:每家只被问到自己的 id', async () => {
    owned.add('/w/dune|x-1')
    const m = await mtimesAt('/w/dune', ['s-1', 'x-1'])
    expect([...m.entries()].sort()).toEqual([
      ['s-1', 5],
      ['x-1', 77]
    ])
    expect(extraCalls).toEqual([{ fn: 'mtimes', args: ['/w/dune', ['x-1']] }])
    expect(sdkCalls).toEqual([{ fn: 'sessionMtimes', args: ['/w/dune', ['s-1']] }])
  })

  it('recentSessionsAt / recentSessionsEverywhere 把别家那份并进来', async () => {
    localRecentIn = [{ sessionId: 'c-r', mtimeMs: 40 }]
    expect((await recentSessionsAt('/w/dune', 0)).map((r) => r.sessionId)).toEqual(['x-r', 'c-r'])
    localRecentAll = [{ sessionId: 'c-e', mtimeMs: 70 }]
    const { items } = await recentSessionsEverywhere(0)
    expect(items).toEqual([
      { sessionId: 'c-e', mtimeMs: 70, cwd: '' },
      { sessionId: 'x-e', mtimeMs: 60, cwd: '/w/dune' }
    ])
  })

  it('projectDirForSession:别家认领的也算找到了', async () => {
    owned.add('/w/dune|x-1')
    expect(await projectDirForSession('x-1')).toBe('/w/dune')
  })

  it('★ projectDirForSession:别家按 id 认领、不看目录时,按那段会话自己的目录找,不是排第一的项目', async () => {
    // Codex 就是这样:会话全在 ~/.codex 一处,拿哪个项目去问它都认。
    projectDirs = ['/w/first', '/w/second']
    registerLocalSessionStore({ ...fake, owns: () => true, cwdOf: () => '/w/second' })
    expect(await projectDirForSession('x-1')).toBe('/w/second')
  })

  it('★ 那段会话开在一个没登记的目录里 ⇒ null,不挂到别的项目名下', async () => {
    projectDirs = ['/w/first', '/w/second']
    registerLocalSessionStore({ ...fake, owns: () => true, cwdOf: () => '/w/elsewhere' })
    expect(await projectDirForSession('x-1')).toBeNull()
  })

  it('那家说不出目录(null)⇒ 只能按认领算', async () => {
    registerLocalSessionStore({ ...fake, owns: () => true, cwdOf: () => null })
    expect(await projectDirForSession('x-1')).toBe('/w/dune')
  })

  it('★ projectDirForSession:项目登记的是软链、会话记的是真实路径(或反过来)⇒ 认得是同一个目录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'selena-session-repo-'))
    try {
      const real = join(root, 'real')
      const link = join(root, 'link')
      mkdirSync(real)
      symlinkSync(real, link)
      projectDirs = ['/w/first', link]
      registerLocalSessionStore({ ...fake, owns: () => true, cwdOf: () => real })
      expect(await projectDirForSession('x-1')).toBe(link)

      projectDirs = ['/w/first', real]
      registerLocalSessionStore({ ...fake, owns: () => true, cwdOf: () => link })
      expect(await projectDirForSession('x-1')).toBe(real)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  describe('别家读不到(codex 没装好、版本太旧)', () => {
    const boom = (): never => {
      throw new Error('codex 起不来')
    }
    /** 每条读法都失败的那一家;`async` 和同步抛各来一半 —— 契约两种都许。 */
    const broken: Store = {
      ...fake,
      runtime: 'codex',
      list: () => Promise.reject(new Error('codex 起不来')),
      count: () => Promise.reject(new Error('codex 起不来')),
      mtimes: boom,
      recentIn: boom,
      recentEverywhere: () => Promise.reject(new Error('codex 起不来'))
    }
    beforeEach(() => {
      __resetLocalSessionStoresForTest()
      registerLocalSessionStore(broken)
    })

    it('★ sessionsAt:照给 Claude 的,并说清漏的是哪一家、为什么', async () => {
      const skipped: string[] = []
      const rows = await sessionsAt('/w/dune', 30, {}, (runtime, err) => skipped.push(skippedText(runtime, err)))
      expect(rows.map((r) => r.sessionId)).toEqual(['local-1'])
      expect(skipped).toEqual(['Codex 的对话没读到:codex 起不来'])
    })

    it('★ 坏了一家,别的家照给', async () => {
      registerLocalSessionStore(fake)
      const rows = await sessionsAt('/w/dune', 30, {}, () => undefined)
      expect(rows.map((r) => r.sessionId)).toEqual(['x-new', 'local-1', 'x-old'])
    })

    it('没人接这句话时进日志,不抛', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        expect((await sessionsAt('/w/dune', 30)).map((r) => r.sessionId)).toEqual(['local-1'])
        localRecentIn = [{ sessionId: 'c-r', mtimeMs: 40 }]
        expect((await recentSessionsAt('/w/dune', 0)).map((r) => r.sessionId)).toEqual(['c-r'])
        registerLocalSessionStore({ ...broken, owns: (_cwd, id) => id === 'x-1' })
        expect([...(await mtimesAt('/w/dune', ['s-1', 'x-1']))]).toEqual([['s-1', 5]])
        expect(warn).toHaveBeenCalledTimes(3)
        expect(warn.mock.calls[0]?.[0]).toContain('codex 的会话记录没读到:codex 起不来')
      } finally {
        warn.mockRestore()
      }
    })

    it('★ recentSessionsEverywhere:Claude 的照给,漏的那家进 unreachable(调用方要转述)', async () => {
      localRecentAll = [{ sessionId: 'c-e', mtimeMs: 70 }]
      expect(await recentSessionsEverywhere(0)).toEqual({
        items: [{ sessionId: 'c-e', mtimeMs: 70, cwd: '' }],
        unreachable: ['Codex 的对话没读到:codex 起不来']
      })
    })

    it('★ countSessionsAt 除外:宁可不给,少一截的数看着和真的一样', async () => {
      await expect(countSessionsAt('/w/dune')).rejects.toThrow('codex 起不来')
    })
  })

  it('★ Claude 自己读不到 ⇒ 照抛,不许拿别家的冒充一份完整的列表', async () => {
    sdkList = Promise.reject(new Error('Claude 的目录读不了'))
    await expect(sessionsAt('/w/dune', 30, {}, () => undefined)).rejects.toThrow('Claude 的目录读不了')
  })

  it('远程项目不问本机的任何一家(那是「哪台机器」那一刀,先于「哪个引擎」)', async () => {
    owner = 'colima'
    owned.add('/vm/dune|x-1')
    rpcReply = { sessionId: 'x-1', lastModified: 3 }
    await sessionInfoAt('/vm/dune', 'x-1')
    expect(extraCalls).toEqual([])
    expect(sent).toEqual([{ op: 'sessions.info', cwd: '/vm/dune', sessionId: 'x-1' }])
  })

  it('Claude 不能被登记(它是兜底,登记进去会让「没人认领」的那一支永远走不到)', () => {
    expect(() => registerLocalSessionStore({ ...fake, runtime: 'claude-code' })).toThrow()
  })
})
