// 冷底稿 + 热尾巴的**接缝**。
//
// 这是第 4 期最容易出静默错的一处:少接一段 = 界面看着完整、其实缺了一整轮;
// 多接一段 = 重复画(pushEvent 不幂等)。两种都不会报错,只会让人觉得"这软件有点不对劲"。

import { OP_FAILED, opErrorText } from './phone-op-error'
import { describe, it, expect, beforeEach, vi } from 'vitest'

const state = { tabs: [] as Array<Record<string, unknown>> }
vi.mock('./store', () => ({ loadState: () => state }))
// 夹具照旧把冷底稿写在 tab 的 `log` 上 —— 读的那一头(tab-cold.ts 的 coldLog)桩成"按 id 去夹具里
// 取",省得每条用例都去种文件。文件那一层(文件名、tabId 核对、坏文件)在 tab-cold.test.ts 里真读真写。
vi.mock('./tab-cold', () => ({
  coldLog: (id: string): unknown[] => {
    const log = state.tabs.find((t) => t['id'] === id)?.['log']
    return Array.isArray(log) ? log : []
  }
}))
let fresh: string | null = null
/** `fresh` 那条在 `recent` 里记着的 sessionId(phone-tabs 的 noteRemoteTabMeta 补上的)。 */
let freshSession: string | undefined
// 手机上"关掉一段"那条链路的三个把手。这份测试不验它们(它们自己在 phone-tabs.test.ts 里),
// 但 `listChats` 会调 —— 桩里少一个,整组列表用例都会以一句 "No export is defined" 挂掉。
const closed = new Set<string>()
/** 没窗口时 `tabs[]` 里已有的 tab 换上、还没认领的会话 id(phone-tabs 的 pendingTabMeta)。 */
const pendingSessions: Record<string, string> = {}
/** 同上,没窗口时生成的智能标题。 */
const pendingTitles: Record<string, string> = {}
/** 盘上还没认领的存根(重启之后、窗口开起来之前,只有它们)。 */
const diskStubs: Record<string, { projectId: string; projectName: string; sessionId?: string; title?: string; createdAt?: string; past?: { sessionId: string; items: number } }> = {}
/** 接着某段历史会话的 tab(phone-tabs 的 tabForSession 自己在那边测)。 */
const tabsBySession: Record<string, { id: string; projectId: string; projectName: string }> = {}
/** `createRemoteTab` 收到的。 */
const created: Array<{ want?: string; opts?: Record<string, unknown> }> = []
vi.mock('./phone-tabs', () => ({
  pendingTabMeta: (id: string) =>
    pendingSessions[id] || pendingTitles[id]
      ? { ...(pendingSessions[id] ? { sessionId: pendingSessions[id] } : {}), ...(pendingTitles[id] ? { title: pendingTitles[id] } : {}) }
      : undefined,
  recentRemoteTab: (id: string) =>
    id === fresh ? { projectId: 'p', projectName: '沙丘', ...(freshSession ? { sessionId: freshSession } : {}) } : (diskStubs[id] ?? null),
  unclaimedRemoteTabIds: () => Object.keys(diskStubs),
  isTabClosing: (id: string) => closed.has(id),
  pruneClosingTabs: () => {},
  closeRemoteTab: (id: string) => void closed.add(id),
  tabForSession: (sessionId: string) => tabsBySession[sessionId] ?? null,
  // 和真的一样:开出来的当场就认得出它接着哪段会话。
  createRemoteTab: (want?: string, opts?: { past?: { sessionId: string } }) => {
    created.push({ want, opts })
    const made = { id: `tab-r-${created.length}`, projectId: want ?? '', projectName: '沙丘' }
    if (opts?.past) tabsBySession[opts.past.sessionId] = made
    return made
  }
}))
/** 电脑标签条上开着哪几个(渲染层推给主进程的那份副本)。`null` = 还没被告知过。 */
let openIds: string[] | null = null
vi.mock('./projects', () => ({
  openProjectIds: () => openIds,
  listProjects: () => ({
    projects: [
      // ⚠️ 「沙丘」**刻意不带 harnessId** —— 老项目记录里根本没有这个字段,而
      //    `listProjectsForPhone` 要在这儿把它兜成 'local'(见那条 op 的用例)。
      { id: 'p', name: '沙丘', dir: '/w/dune' },
      { id: 'other', name: '别的项目', dir: '/w/other', harnessId: 'colima' }
    ]
  }),
  currentProjectId: () => 'p',
  // 本机项目。少了这一格,任何走到 git-run/terminal 的路径会在**全量跑**时抛
  // "No export is defined on the mock"(单跑不一定复现)。
  remoteHarnessForPath: () => null
}))

const ring = { entries: [] as Array<{ seq: number; channel: string; payload: unknown }>, gap: false, latest: 0 }
let watermark = 0
vi.mock('./fanout', () => ({
  backlogSince: (_after: number, channels?: ReadonlySet<string>) => ({
    entries: ring.entries.filter((e) => !channels || channels.has(e.channel)),
    latest: ring.latest,
    gap: ring.gap
  }),
  stateWatermark: () => watermark,
  stateSavedOnce: () => watermark > 0
}))

/**
 * 权威日志那条路的桩(设计文档 §6/§7)。
 * 真实的 `tab-log.ts` 不进这份测试(它自己的坑在 tab-log.test.ts 里钉),这儿只摆
 * "openChat/earlierChat 拿到这份数据之后该怎么反应"。
 */
const tabLogs: Record<string, { lines: Array<Record<string, unknown>>; seq: number; coldLen: number } | undefined> = {}
vi.mock('./tab-log', () => ({
  tabLog: (id: string) => tabLogs[id] ?? null,
  seedTabLog: (id: string, lines: Array<Record<string, unknown>>) => void (tabLogs[id] = { lines, seq: 0, coldLen: 0 })
}))
/** 本机给会话起过的标题(按 sessionId)。 */
const titles: Record<string, string> = {}
vi.mock('./session-titles', () => ({ sessionTitles: () => titles }))
/** 各项目的历史会话(按 dir);`Error` = 那台引擎连不上。 */
const sessions: Record<string, Array<{ id: string; title: string; mtime: number }> | Error> = {}
const historyCalls: Array<{ dir: string; opts?: unknown }> = []
vi.mock('./agent', () => ({
  listProjectSessions: (dir: string, limit: number, opts?: unknown) => {
    historyCalls.push({ dir, opts })
    const got = sessions[dir] ?? []
    return Promise.resolve(got instanceof Error ? { sessions: [], error: got.message } : { sessions: got.slice(0, limit) })
  }
}))

vi.mock('./agent-ipc', () => ({
  // ⚠️ 第 4 个参数(projectId)也要记下来:少了它,`agent-ipc` 那头定 cwd 就落到全局
  //    「当前项目」= 电脑此刻停在哪个项目,这段对话就跑到别人的目录里去了。
  sendToTab: (id: string, t: string, _images: unknown, projectId?: string, opts?: unknown, resumeIfGone?: string) => {
    sent.push({ id, t, projectId })
    sentOpts.push(opts)
    sentResumeIfGone.push(resumeIfGone)
  },
  interruptTab: async () => undefined,
  closeTabSession: (id: string) => ended.push(id),
  applyTabOptions: async (id: string, o: Record<string, unknown>) => applied.push({ id, ...o }),
  tabEngine: (id: string, hint: unknown) => {
    engineAsked.push([id, hint])
    return { runtime: engineOut, projectId: 'p' }
  },
  selectableModels: async (id: string, hint: unknown) => {
    engineAsked.push([id, hint])
    return [{ id: 'gpt-x', name: 'GPT', desc: '' }]
  }
}))
/** `tabEngine` 答什么(它自己的判断在 agent-ipc.test.ts 钉),以及 phone-chat 拿什么去问的。 */
let engineOut = 'claude-code'
const engineAsked: unknown[][] = []
/** `setChatOptions` 推给活会话的那一份(model/effort/mode)。 */
const applied: Array<Record<string, unknown>> = []
const sent: Array<{ id: string; t: string; projectId?: string }> = []
/** `sendToTab` 的第 5 个参数(这条 tab 的档位)—— 和 `sent` 一一对应。 */
const sentOpts: unknown[] = []
/** `sendToTab` 的第 6 个参数(会话不在时接哪一段 = tab.sessionId)—— 和 `sent` 一一对应。 */
const sentResumeIfGone: Array<string | undefined> = []
/** 没窗口时手机上改档位攒下的存根(phone-tab-options 的 sidecar)。按 tab id 索引。 */
const pendingOpts: Record<string, Record<string, unknown>> = {}
/** `setChatOptions` 写进落盘存根的 patch —— 全放行那一字段绝不能出现在这里(重启清零,D4)。 */
const notedOpts: Array<Record<string, unknown>> = []
vi.mock('./phone-tab-options', () => ({
  pendingTabOptionsFor: (id: string) => (pendingOpts[id] ? { id, ...pendingOpts[id] } : null),
  noteRemoteTabOptions: (p: Record<string, unknown>) => notedOpts.push(p)
}))
/** 全放行开关的状态模块:它自己的行为在 session-allow-all.test.ts 钉,这儿只看 phone-chat 怎么调它。 */
const allowOn = new Set<string>()
const allowCalls: Array<[string, boolean]> = []
vi.mock('./session-allow-all', () => ({
  isAllowAll: (id: string) => allowOn.has(id),
  setAllowAll: (id: string, on: boolean) => {
    allowCalls.push([id, on])
    if (on) allowOn.add(id)
    else allowOn.delete(id)
    return 0
  }
}))
/** `closeChat` 有没有去关那段 SDK 会话 —— 没窗口时没有别人会关它。 */
const ended: string[] = []
// ⚠️ run-busy **不 mock**:它就是"在不在跑"的真相,拿假的替掉等于这一条什么都没测。
//    喂它的方式和生产一样(broadcast 里那一行调的就是这个函数)。
const { noteBroadcastForBusy, __resetRunBusyForTest } = await import('./run-busy')
// 同理 run-context 也不 mock:「记忆」读数的真相就是它那张表,喂法同生产(broadcast 里那一行)。
const { noteBroadcastForContext, __resetRunContextForTest } = await import('./run-context')
/** CLI 那份 JSONL 记录(按 sessionId 索引)—— `resumeSession` 和还没认领的存根往前翻时吃它。 */
const transcripts: Record<string, unknown[] | null> = {}
/** 让读记录那一步停在半路(连点两下那条用)。 */
let transcriptHold: Promise<void> | null = null
const infos: Record<string, { summary?: string; firstPrompt?: string }> = {}
// 「会话记录」这一整面都归 `session-repo`(B4.5/§5.6:读哪台机器由项目引擎决定,这儿不碰
// 本机 `~/.claude`)。所以桩也全落在它身上。
//
// ⚠️ 这几个出口**一个都不能少**:remote-chat 全走动态 import,少一个,用到它的那一整组用例
//    都以 "No export is defined on the ... mock" 挂掉(mtimesAt 就先踩过一次)。
//    - countSessionsAt:项目下拉里那个「N 段」
//    - mtimesAt:`listChats` 给每段历史配时间(空 Map = 没有额外时间戳)
//    - projectDirForSession:手机只给 sessionId,得先问出它属于哪个项目 ⇒ 有记录就说在 /w/dune
//    - transcriptAt:真正那份正文;`null` = 这台机器上没这段(和"有记录但空"是两回事)
//    - sessionInfoAt:接回来时拿它起标题
/** 枚举类读取带下去的 opts —— 手机端这几条一律该是 `{ifLive:true}`(见文件末那一组)。 */
const repoOpts: Array<{ fn: string; opts?: unknown }> = []
class SessionsUnreachable extends Error {}
/** 「读记录」要抛的东西(节点连不上那条用)。 */
let transcriptFails: Error | null = null
vi.mock('./session-repo', () => ({
  SessionsUnreachable,
  countSessionsAt: (dir: string, opts?: unknown) => {
    repoOpts.push({ fn: 'countSessionsAt', opts })
    return Promise.resolve(dir === '/w/dune' ? 7 : 0)
  },
  mtimesAt: (_dir: string, _ids: string[], opts?: unknown) => {
    repoOpts.push({ fn: 'mtimesAt', opts })
    return Promise.resolve(new Map<string, number>())
  },
  projectDirForSession: (id: string) => Promise.resolve(id in transcripts ? '/w/dune' : null),
  transcriptAt: async (_dir: string, id: string) => {
    await transcriptHold
    if (transcriptFails) throw transcriptFails
    return transcripts[id] ?? null
  },
  sessionInfoAt: (_dir: string, id: string) => Promise.resolve(infos[id] ?? null)
}))

const {
  closeChat,
  earlierChat,
  listChats,
  listHistory,
  listProjectsForPhone,
  modelsForChat,
  openChat,
  openChatServed,
  projectIdForTab,
  resumeSession,
  sendToChat,
  setChatOptions
} = await import('./phone-chat')

const ev = (seq: number, payload: Record<string, unknown>): { seq: number; channel: string; payload: unknown } => ({
  seq,
  channel: 'agent:event',
  payload
})

beforeEach(() => {
  state.tabs = []
  notedOpts.length = 0
  applied.length = 0
  allowOn.clear()
  allowCalls.length = 0
  ring.entries = []
  ring.gap = false
  ring.latest = 0
  watermark = 10
  fresh = null
  freshSession = undefined
  for (const k of Object.keys(pendingSessions)) delete pendingSessions[k]
  for (const k of Object.keys(pendingTitles)) delete pendingTitles[k]
  for (const k of Object.keys(diskStubs)) delete diskStubs[k]
  closed.clear()
  for (const o of [transcripts, infos, titles, sessions, tabsBySession]) for (const k of Object.keys(o)) delete (o as Record<string, unknown>)[k]
  created.length = 0
  historyCalls.length = 0
  sent.length = 0
  sentOpts.length = 0
  sentResumeIfGone.length = 0
  for (const k of Object.keys(pendingOpts)) delete pendingOpts[k]
  ended.length = 0
  __resetRunBusyForTest()
  __resetRunContextForTest()
  repoOpts.length = 0
  for (const k of Object.keys(tabLogs)) delete tabLogs[k]
})

describe('列出有哪些对话', () => {
  it('标题还没生成时,拿第一句话顶上(而不是一个空条目)', async () => {
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log: [{ kind: 'user', text: '帮我做个落地页' }] }]
    expect((await listChats())[0]).toMatchObject({ id: 't1', title: '帮我做个落地页', count: 1 })
  })

  it('副标题是最后一句', async () => {
    state.tabs = [
      {
        id: 't1',
        title: '做落地页',
        projectId: 'p',
        log: [
          { kind: 'user', text: '再改改' },
          { kind: 'assistant', text: '改好了,你看看' }
        ]
      }
    ]
    expect((await listChats())[0]!.preview).toBe('改好了,你看看')
  })

  it('一条都没聊过的也列出来(count 0)', async () => {
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log: [] }]
    expect((await listChats())[0]).toMatchObject({ title: '新对话', count: 0 })
  })

  // ★ 刚建出来、会话文件还没落盘(mtimesAt 拿不到它的时间)时,`at` 不该落到 0 ——
  //   0 在手机端排序里是「不知道,排最后」,一条全新的对话反而会排到时间轴最底下,
  //   还得靠相邻冒泡 + 5 分钟迟滞慢慢爬回来(2026-10-18 用户实测:新建的会话没有排在最上面)。
  it('会话文件还没落盘时,拿建出来的时间顶上,而不是 0', async () => {
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log: [], createdAt: '2026-10-18T08:57:00.000Z' }]
    expect((await listChats())[0]!.at).toBe(Date.parse('2026-10-18T08:57:00.000Z'))
  })

  it('连建出来的时间都没有(老存档)才真的是 0', async () => {
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log: [] }]
    expect((await listChats())[0]!.at).toBe(0)
  })
})

describe('是哪个项目的 —— 必须说出来', () => {
  // ★ 电脑上的标签条只显示**当前项目**那几条,而手机这张是平列表。不标项目的话,
  //   你在手机上点开一段别的项目的对话聊完,回电脑上会发现"打不开"(用户实测报的就是这个)。
  it('当前项目排前面,别的带上项目名', async () => {
    state.tabs = [
      { id: 'a', title: '别处那段', projectId: 'other', log: [] },
      { id: 'b', title: '手边这段', projectId: 'p', log: [] }
    ]
    const list = await listChats()
    expect(list.map((c) => c.id)).toEqual(['b', 'a'])
    expect(list[0]).toMatchObject({ current: true, projectName: '沙丘' })
    expect(list[1]).toMatchObject({ current: false, projectName: '别的项目' })
  })

  it('项目已经不在注册表里了,退回显示 id(总比空着强)', async () => {
    state.tabs = [{ id: 'a', title: 'x', projectId: 'ghost', log: [] }]
    expect((await listChats())[0]!.projectName).toBe('ghost')
  })
})

// ── 项目单子:每个项目在哪台引擎上(H6)────────────────────────────────────────
//
// ★ **默认值只能有一份**,而且必须在这一侧。老项目记录里没有 `harnessId` 字段,
//   "没绑过 = 就地那台"这条规矩若让手机自己 `?? 'local'`,两处默认迟早分叉 ——
//   分叉的表现是"手机上说它在 colima,电脑上说在本机",而两边都不报错。
describe('项目单子带上引擎', () => {
  it('没绑过的兜成 local,绑过的原样带出去', async () => {
    const { projects, current } = await listProjectsForPhone()
    expect(projects).toEqual([
      { id: 'p', name: '沙丘', general: false, chats: 7, harnessId: 'local' },
      { id: 'other', name: '别的项目', general: false, chats: 0, harnessId: 'colima' }
    ])
    expect(current).toBe('p')
  })

  // 每一行都得有这个键 —— 少一个,手机那边读到 undefined 会把它当成"就地那台"(徽标不画),
  // 也就是把"跑在 VM 里"静默说成"跑在本机"。
  it('每一行都有 harnessId,一个都不许是 undefined', async () => {
    const { projects } = await listProjectsForPhone()
    for (const p of projects) expect(typeof p.harnessId, p.id).toBe('string')
  })
})

// ── 标签条上开着哪几个(手机新建菜单的第一层)──────────────────────────────────
//
// 2026-10-14 用户:「在手机端我不关心客户端当前项目是哪个(selena),我更关心当前已经打开了
// 哪几个项目(4个)……当前打开的这些项目是我当前正在并行进行中的项目」。
//
// ★ 这一组真正要钉的是 **`undefined` / `[]` 不许合并**。两者在手机上是两种处置
//   (不知道 ⇒ 退回全量平铺;明说没开 ⇒ 照显示),而把它们并成一个空数组在类型上、
//   在跑起来的时候都不会有任何动静 —— 只会表现成"手机上又冒出一堆早关掉的项目"。
describe('项目单子带上「电脑上开着哪几个」', () => {
  beforeEach(() => {
    openIds = null
  })

  it('渲染层还没说过 ⇒ 不给这个字段(**不是**空数组)', async () => {
    const reply = await listProjectsForPhone()
    expect(reply.open).toBeUndefined()
  })

  it('说了就原样带出去,顺序是电脑标签条的顺序', async () => {
    openIds = ['other', 'p']
    expect((await listProjectsForPhone()).open).toEqual(['other', 'p'])
  })

  it('明说"一个都没开" ⇒ 给空数组,不退化成 undefined', async () => {
    openIds = []
    expect((await listProjectsForPhone()).open).toEqual([])
  })

  // 渲染层那份 id 可能比注册表旧(项目刚被移出列表)。滤掉,但**不排序** ——
  // 重排就等于把用户眼里标签条的排布换成别的。
  it('注册表里已经没有的 id 滤掉,剩下的保持原序', async () => {
    openIds = ['ghost', 'other', 'p']
    expect((await listProjectsForPhone()).open).toEqual(['other', 'p'])
  })
})

describe('打开一段', () => {
  it('不存在就明说,不给一段空的', () => {
    expect(() => openChat('nope')).toThrow('不在了')
  })

  // ★ 接缝:盘上的那几条 + 水位线之后环里的那几条,顺序接得上、一条不重
  it('冷底稿接上热尾巴', () => {
    state.tabs = [{ id: 't1', title: '改首页', projectId: 'p', log: [{ kind: 'user', text: '改首页' }, { kind: 'assistant', text: '好' }] }]
    ring.entries = [ev(11, { kind: 'user', runId: 't1', text: '再改一版' }), ev(12, { kind: 'assistant-text', runId: 't1', text: '这版如何' })]
    expect(openChat('t1').lines).toEqual([
      { who: 'me', text: '改首页' },
      { who: 'her', text: '好' },
      { who: 'me', text: '再改一版' },
      { who: 'her', text: '这版如何' }
    ])
  })

  // ★ 环里跑着好几段对话的事件,只能接自己那一段的
  it('别的对话的事件不会串进来', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    ring.entries = [ev(11, { kind: 'user', runId: 't2', text: '别人那段' }), ev(12, { kind: 'user', runId: 't1', text: '我这段' })]
    expect(openChat('t1').lines).toEqual([{ who: 'me', text: '我这段' }])
  })

  // ★ 这条最值钱:断了就得说出来。"以为看到了全部"是这里最坏的失效。
  it('环够不到水位线 → gap 为真', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    ring.gap = true
    expect(openChat('t1').gap).toBe(true)
  })

  // ★ 打开只给最后一屏,而且要说得出"这一屏从第几条起" —— 那个数就是往前翻的游标。
  //   用户 2026-08-13 报的是"手机上翻不到出问题时的记录":那时只给最后 200 行,而且**没有**
  //   任何往前翻的路子(4300 条的对话只看得到 4.7%)。
  it('★ 长对话只给最后一屏,游标指着这一屏的起点', () => {
    const log = Array.from({ length: 900 }, (_, i) => ({ kind: 'user', text: `第 ${i} 句` }))
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log }]
    const got = openChat('t1')
    expect(got.lines).toHaveLength(800)
    expect(got.lines[0]!.text).toBe('第 100 句')
    expect(got.cursor).toBe(100)
  })

  it('短对话:全给,游标是 0(前面没有了)', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'user', text: '就一句' }] }]
    expect(openChat('t1').cursor).toBe(0)
  })

  // ★ 反过来也要对:刚启动时还没收到过 store:save,那不是"断了",别把冷启动报成故障
  it('还没有过水位线(刚启动)→ 不报 gap', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    watermark = 0
    ring.gap = true
    expect(openChat('t1').gap).toBe(false)
  })

  // ★ **在不在跑问的是电平**(run-busy 那个 Map),不是"从热尾巴里往回扫最后一条 busy"。
  //   原来是后者,而且这个文件的 fanout mock 恰好把那个洞盖住了 —— 它的 `backlogSince`
  //   忽略 `after`,把整个环都给回去;生产里那个窗口是「上一次 store:save 之后」,渲染层
  //   一落盘就把开跑那条唯一的 `busy:true` 甩出去了,于是点进一段正在跑的对话读到 false
  //   (2026-08-05 用户在手机上实测到:「正在办…」那行不出现、「停一下」也没有)。
  it('在不在跑 —— 热尾巴里一条 busy 都没有(被水位线甩掉了)也照样说得对', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    ring.entries = [ev(11, { kind: 'tool', runId: 't1', name: 'Bash' })]
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't1', busy: true })
    expect(openChat('t1').busy).toBe(true)
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't2', busy: false }) // 别人停了不算
    expect(openChat('t1').busy).toBe(true)
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't1', busy: false })
    expect(openChat('t1').busy).toBe(false)
  })

  it('盘上的 log 是坏的也不炸(UNTRUSTED)', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: 'not an array' }]
    expect(openChat('t1').lines).toEqual([])
  })

  // ★★ 2026-12-09 用户实测:标题还没生成时,列表退到第一句话、会话页退到「新对话」——
  //    同一段对话在列表里叫 A、点进去叫「新对话」。两条路(fallback / 权威日志)都要和列表一致。
  it('★★ 标题还没生成 ⇒ 会话页和列表一样拿第一句话顶上(两条路都是)', async () => {
    const log = [{ kind: 'user', text: '为什么会出现这种看不到上文的情况' }, { kind: 'assistant', text: '好' }]
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log }]
    const listed = (await listChats())[0]!.title
    expect(listed).toBe('为什么会出现这种看不到上文的情况')
    expect(openChat('t1').title).toBe(listed) // fallback 那条
    tabLogs['t1'] = { lines: [{ who: 'her', text: '日志里的' }], seq: 100, coldLen: 2 }
    expect(openChat('t1').title).toBe(listed) // 权威日志那条
  })

  // 会话页标题下那一行:项目名 + 「记忆 N%」。两样都是「认得出才给」。
  it('项目名:认得出的项目给名字,认不出的不拿 projectId 顶上', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [] },
      { id: 't2', title: 'b', projectId: 'gone', log: [] }
    ]
    expect((await openChatServed('t1')).projectName).toBe('沙丘')
    expect((await openChatServed('t2')).projectName).toBeUndefined()
    tabLogs['t1'] = { lines: [{ who: 'her', text: '日志里的' }], seq: 100, coldLen: 0 }
    expect((await openChatServed('t1')).projectName).toBe('沙丘') // 权威日志那条路也带
  })

  it('记忆读数:没读到过就不带这个键;读到了两条路都带', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    expect('context' in openChat('t1')).toBe(false)
    noteBroadcastForContext('agent:event', { kind: 'context-ceiling', runId: 't1', ceiling: 160000, autoCompact: true })
    noteBroadcastForContext('agent:event', { kind: 'usage', runId: 't1', contextTokens: 40000 })
    noteBroadcastForContext('agent:event', { kind: 'usage', runId: 't2', contextTokens: 99 }) // 别人的不算
    expect(openChat('t1').context).toEqual({ tokens: 40000, ceiling: 160000, autoCompact: true })
    tabLogs['t1'] = { lines: [{ who: 'her', text: '日志里的' }], seq: 100, coldLen: 0 }
    expect(openChat('t1').context).toEqual({ tokens: 40000, ceiling: 160000, autoCompact: true })
  })

  it('有标题就用标题;一句都没有才是「新对话」', () => {
    state.tabs = [
      { id: 't1', title: '上下文丢失问题原因', projectId: 'p', log: [{ kind: 'user', text: '为什么' }] },
      { id: 't2', title: '', projectId: 'p', log: [] }
    ]
    expect(openChat('t1').title).toBe('上下文丢失问题原因')
    expect(openChat('t2').title).toBe('新对话')
  })
})

// ── 权威日志那条路:gap 从结构上消失 ────────────────────────────────────────────
//
// 设计文档 §6。main 同时是广播和这份日志的
// 作者,接缝精确到序号,不再靠"冷底稿水位线 + 环的尾巴"去猜。真实的 `tab-log.ts` 有自己的
// 测试(tab-log.test.ts),这儿只摆 openChat 拿到它之后该怎么反应。
describe('★ 权威日志那条路(gap 结构性消失)', () => {
  it('日志有效 ⇒ gap 恒为 false,seq 给日志自己记的,不是环的 latest', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'user', text: '冷的' }] }]
    tabLogs['t1'] = { lines: [{ who: 'her', text: '日志里的' }], seq: 100, coldLen: 1 }
    ring.gap = true // 哪怕环报了 gap,走日志这条路也不受它影响
    ring.latest = 102 // 环里还有更新的、属于这一段的事件(101/102)
    const got = openChat('t1')
    expect(got.gap).toBe(false)
    expect(got.lines).toEqual([{ who: 'her', text: '日志里的' }])
    // ★ 这条钉的是方案 §6 那条"没实测,推出来的"判断:给 latest(102)会让手机按
    //   `seq > 回包的 seq` 筛重放时,把 101/102 这两条真实事件当"已经在历史里"吞掉 ——
    //   必须是日志自己记的接缝(100),foldSeam 才会把它们正确地折进去。
    expect(got.seq).toBe(100)
  })

  it('坑②:冷底稿比日志记的 coldLen 短(tabId 被重新发放过)⇒ 日志作废,走 fallback', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'user', text: '新对话刚开始' }] }]
    // 盘上冷底稿只有 1 条,但日志记的 coldLen 是 500 —— 这份日志明显是上一个用过这个 tabId
    // 的对话留下的尾巴,不能当成这条新对话的历史。
    tabLogs['t1'] = { lines: [{ who: 'her', text: '上一段对话的内容' }], seq: 999, coldLen: 500 }
    const got = openChat('t1')
    expect(got.lines).toEqual([{ who: 'me', text: '新对话刚开始' }])
    expect(got.seq).not.toBe(999)
  })

  it('首屏仍然只给最后 800 行(FIRST_PAGE 没有因为换了数据源就跟着涨),游标指着起点', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    const lines = Array.from({ length: 900 }, (_, i) => ({ who: 'her', text: `第 ${i} 句` }))
    tabLogs['t1'] = { lines, seq: 1, coldLen: 0 }
    const got = openChat('t1')
    expect(got.lines).toHaveLength(800)
    expect(got.lines[0]).toEqual({ who: 'her', text: '第 100 句' })
    expect(got.cursor).toBe(100)
  })

  it('busy 仍然问电平,不是看日志里有没有收尾标记', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    tabLogs['t1'] = { lines: [], seq: 1, coldLen: 0 }
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 't1', busy: true })
    expect(openChat('t1').busy).toBe(true)
  })

  it('不存在 / BUTLER 之类的拿不到日志(桩回 null)⇒ 原样走 fallback,和改之前一样', () => {
    state.tabs = [{ id: 't1', title: '改首页', projectId: 'p', log: [{ kind: 'user', text: '改首页' }] }]
    expect(openChat('t1').lines).toEqual([{ who: 'me', text: '改首页' }])
  })
})

// ── 接缝那一行:半截的**续上**,不是另起一张卡 ──────────────────────────────────
//
// 用户 2026-08-19 的截图:「思考了 4 秒」底下挂着两张卡,一张只有半个「趁」,一张是完整的
// 「趁 npm 装依赖,我先把前端源码写完。」—— 落盘那一刻这句才说了一半,而盘上那条**读不出**
// "它还在流":渲染层 `toPersistedTab → sealLog` 把每条流式中的 assistant/thinking 写死
// `streaming: false`(它那么做是对的)。所以接缝只能在这儿判,判据见 phone-chat.ts 的 `reopenTail`。
//
// ⚠️ 这一组的日志一律用**盘上真有的形状**(经过 sealLog:`streaming` 缺席或 false)。
//    2026-08-17 那版之所以"测绿了但没修好",就是因为它直接构造了 `streaming: true` ——
//    一个盘上不存在的形状(用户自己在 e2e 交接稿 §9 里点名的"最贵的是恒绿的断言")。
describe('★ 接缝那一行:半截的续上,不是另起一张卡', () => {
  /** 落盘那一刻停在半句上的样子 —— sealLog 出来就长这样。 */
  const halfSaid = (text: string): Array<Record<string, unknown>> => [
    { kind: 'user', text: '把前端写完' },
    { kind: 'thinking', seconds: 4, streaming: false },
    { kind: 'assistant', text, streaming: false }
  ]

  it('★ 半截 + 后面的 delta ⇒ 一条(而不是用户截图里那两张卡)', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: halfSaid('趁') }]
    ring.entries = [ev(11, { kind: 'assistant-delta', runId: 't1', text: ' npm 装依赖,' }), ev(12, { kind: 'assistant-delta', runId: 't1', text: '我先把前端源码写完。' })]
    expect(openChat('t1').lines).toEqual([
      { who: 'me', text: '把前端写完' },
      { who: 'think', text: '思考了 4 秒' },
      { who: 'her', text: '趁 npm 装依赖,我先把前端源码写完。', live: true }
    ])
  })

  // 收尾的 `assistant-text` 带的是**权威全文**,它整条替换掉流式那行 —— 所以正常收尾的一轮
  // 落到手机上就是干干净净一条,没有 live 残留。
  it('★ 半截 + 收尾的权威全文 ⇒ 还是一条,而且定了稿', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: halfSaid('趁') }]
    ring.entries = [ev(11, { kind: 'assistant-text', runId: 't1', text: '趁 npm 装依赖,我先把前端源码写完。' })]
    // ⚠️ 断言必须看**整份**:只看末条的话,不接缝时它同样是这句权威全文(半截那条还杵在
    //    前面一行)—— 那就正好是用户截图里的两张卡,而断言恒绿(变异验证时实测过)。
    expect(openChat('t1').lines).toEqual([
      { who: 'me', text: '把前端写完' },
      { who: 'think', text: '思考了 4 秒' },
      { who: 'her', text: '趁 npm 装依赖,我先把前端源码写完。' }
    ])
  })

  // ★ 反例一:中间隔着别的事件 ⇒ 尾部那行**不是**被切开的那一行,不许接。
  //   接了的话,她后来说的话会被拼到上一轮的尾巴上(比两张卡更难看出来)。
  it('★ 首条是工具事件 ⇒ 不误接,新说的那段另起一行', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: halfSaid('这一轮说完了') }]
    ring.entries = [
      ev(11, { kind: 'tool', runId: 't1', status: 'start', toolUseId: 'u1', tool: 'Bash', label: '装依赖' }),
      ev(12, { kind: 'assistant-delta', runId: 't1', text: '装好了' })
    ]
    const lines = openChat('t1').lines
    expect(lines.map((l) => l.who)).toEqual(['me', 'think', 'her', 'tool', 'her'])
    expect(lines[2]).toEqual({ who: 'her', text: '这一轮说完了' }) // 没被续写,也没被标 live
    expect(lines[4]).toEqual({ who: 'her', text: '装好了', live: true })
  })

  // ★ 反例二:尾部是思考节点、首条是 `thinking-start` ⇒ 那是**新一轮**在想,不能接。
  //   接了(把旧节点标成 live)的话,`pushEvent` 会把这条 start 当成"一轮里连着来两条"吞掉,
  //   于是新那一轮的思考节点整个消失 —— 界面上完全看不出少了东西。
  it('★ 尾部是思考、首条是 thinking-start ⇒ 是新一轮,两个节点都要在', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'thinking', seconds: 4, streaming: false }] }]
    ring.entries = [ev(11, { kind: 'thinking-start', runId: 't1' })]
    expect(openChat('t1').lines).toEqual([
      { who: 'think', text: '思考了 4 秒' },
      { who: 'think', text: '思考中…', live: true }
    ])
  })

  // 反过来,`thinking-stop` 说明"刚才那个点就是我",要接 —— 不接就多一个永远转着的思考点。
  it('尾部是思考、首条是 thinking-stop ⇒ 就是它,收在同一个节点上', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'thinking', seconds: 4, streaming: false }] }]
    ring.entries = [ev(11, { kind: 'thinking-stop', runId: 't1' })]
    expect(openChat('t1').lines).toEqual([{ who: 'think', text: '思考完了' }])
  })

  // 别人那一段的事件排在前面,不能因此就以为"我这段的首条是它"。
  it('判首条只看自己这一段的(别人的事件排在前面也不受影响)', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: halfSaid('趁') }]
    ring.entries = [ev(11, { kind: 'tool', runId: 't2', status: 'start', toolUseId: 'x', tool: 'Bash' }), ev(12, { kind: 'assistant-delta', runId: 't1', text: ' npm' })]
    expect(openChat('t1').lines.slice(-1)).toEqual([{ who: 'her', text: '趁 npm', live: true }])
  })

  it('热尾巴里没有属于这一段的事件 ⇒ 尾部原样(不凭空标 live)', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: halfSaid('说完了') }]
    ring.entries = [ev(11, { kind: 'assistant-delta', runId: 't2', text: '别人那段' })]
    expect(openChat('t1').lines).toEqual([
      { who: 'me', text: '把前端写完' },
      { who: 'think', text: '思考了 4 秒' },
      { who: 'her', text: '说完了' }
    ])
  })
})

// ── 补到哪儿了:回包必须带 `seq` ────────────────────────────────────────────────
//
// 用户 2026-08-19 的第二张截图:同一句提问渲染成两条一模一样的气泡。根因是**主对话这条路
// 压根没有去重坐标** —— `chat.open` 的回包和 WS 上的实时/补齐事件是两股各自到达的流,
// 没有共同坐标时同一条就会被 `pushEvent` 折两遍(它不幂等)。秘书屏 2026-08-04 栽的是
// 一模一样的症状,`butler.history` 早就带 seq 回来了,主对话这半边一直漏着。
describe('★ 回包带"已经补到哪个序号"', () => {
  // ⚠️ 是**环的最新序号**,不是 `mine` 末条的 —— 取后者的话,夹在中间的别人家的事件会把
  //    接缝留在过去,那之后手机收到的属于这一段的旧事件就又折一遍(症状原样复发)。
  it('★ 是环的最新序号,不是自己这段末条的', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    ring.entries = [ev(11, { kind: 'user', runId: 't1', text: '我这段' }), ev(12, { kind: 'user', runId: 't2', text: '别人那段' })]
    ring.latest = 12
    expect(openChat('t1').seq).toBe(12)
  })

  it('还没落盘的新对话(手机刚开出来的)也带', () => {
    fresh = 't9'
    ring.latest = 7
    expect(openChat('t9')).toMatchObject({ lines: [], seq: 7 })
  })
})

// ── 再往前翻 ────────────────────────────────────────────────────────────────
//
// 手机上只给最后一屏(见上一组),这一组是**接着往前**那条路。服务端不记任何状态:
// 手机把上一页的起点还回来,这儿取它前面那一段 —— 所以这几条钉的全是"边界给对了没有"。
describe('往前翻一页', () => {
  const longTab = (n = 900): void => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: Array.from({ length: n }, (_, i) => ({ kind: 'user', text: `第 ${i} 句` })) }
    ]
  }

  // ★ 接得上:翻回来那一页的**最后一条**,正好是屏幕上最早那条的前一条 —— 不重不漏。
  it('★ 接在第一屏前面,一条不重一条不漏', async () => {
    longTab()
    const first = openChat('t1')
    const got = await earlierChat('t1', first.cursor)
    expect(got.lines).toHaveLength(100)
    expect(got.lines[0]!.text).toBe('第 0 句')
    expect(got.lines.at(-1)!.text).toBe('第 99 句')
    // 第一屏的头一条是「第 100 句」——接缝处正好咬合
    expect(first.lines[0]!.text).toBe('第 100 句')
    expect(got.cursor).toBe(0)
  })

  it('一页最多 400 条,游标往前挪 400', async () => {
    longTab(2000)
    const got = await earlierChat('t1', 1200)
    expect(got.lines).toHaveLength(400)
    expect(got.lines[0]!.text).toBe('第 800 句')
    expect(got.cursor).toBe(800)
  })

  it('游标已经是 0(前面没有了)⇒ 空的,不报错', async () => {
    longTab()
    expect(await earlierChat('t1', 0)).toEqual({ lines: [], cursor: 0, isLogCursor: false })
  })

  // ⚠️ 手机手上那份可能比磁盘旧(这段对话在电脑上被整理过)。越界**夹回去**而不是抛 ——
  //    那只是没得翻,不是坏了;报错的话手机上会红一片,而人什么也没做错。
  it('⚠️ 游标越界:夹回日志范围内,不抛', async () => {
    longTab(50)
    const got = await earlierChat('t1', 9999)
    expect(got.lines).toHaveLength(50)
    expect(got.cursor).toBe(0)
  })

  it('这段对话已经不在了 ⇒ 空的(手机手上那份列表旧了,不是故障)', async () => {
    state.tabs = []
    expect(await earlierChat('没有这段', 100)).toEqual({ lines: [], cursor: 0, isLogCursor: false })
  })

  // ★★ 往前翻拿的是**冷底稿**,绝不能掺热尾巴 —— 环里那些是"最新的",而这条路要的恰恰是
  //     更早的。掺进去就是同一句话在屏幕上出现两遍(pushEvent 不幂等,openChat 已经接过它们)。
  it('★★ 不掺环里的实时事件', async () => {
    longTab(500)
    ring.entries = [ev(11, { kind: 'user', runId: 't1', text: '刚刚说的这句' })]
    const got = await earlierChat('t1', 100)
    expect(got.lines.some((l) => l.text === '刚刚说的这句')).toBe(false)
  })
})

// ── 再往前翻:日志有效时,口径是 Line[] 的下标(方案 §7)───────────────────────────
//
// 这一组全部显式传 `isLogCursor: true` —— 对应手机侧"上一次回包说这个 cursor 是日志空间的,
// 这次原样带回来"。服务端只认这个标记,不会自己重新判断日志此刻有效不有效(见 earlierChat
// 文件头那条 ⚠️,以及下面"不认标记就不耍小聪明"那一组)。
describe('往前翻一页(权威日志那条路)', () => {
  it('还在日志范围内 ⇒ 直接切 Line[],不碰冷底稿', async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => ({ who: 'her', text: `第 ${i} 行` }))
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [{ kind: 'user', text: '冷底稿只有一条,不该被翻到' }] }]
    tabLogs['t1'] = { lines, seq: 1, coldLen: 1 }
    const got = await earlierChat('t1', 600, true)
    expect(got.lines).toHaveLength(400) // MORE_PAGE
    expect(got.lines[0]).toEqual({ who: 'her', text: '第 200 行' })
    expect(got.lines.at(-1)).toEqual({ who: 'her', text: '第 599 行' })
    expect(got.cursor).toBe(200)
    expect(got.isLogCursor).toBe(true)
  })

  // ★ 日志翻到底(上一次已经把 Line[] 从头给到尾,游标落在 0)之后再翻一次,必须切回
  //   冷底稿 —— 接缝处用保守公式(coldLen - 日志已经给出的行数),宁可少给几行也不能让
  //   日志已经给过的内容在冷底稿里再出现一遍(`pushEvent` 不幂等,重了不会自愈)。
  it('日志翻到底 ⇒ 切回冷底稿,接缝取保守公式,回包的 isLogCursor 翻成 false', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => ({ who: 'her', text: `日志第 ${i} 行` }))
    const cold = Array.from({ length: 200 }, (_, i) => ({ kind: 'user', text: `冷底稿第 ${i} 句` }))
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: cold }]
    tabLogs['t1'] = { lines, seq: 1, coldLen: 200 }
    const got = await earlierChat('t1', 0, true)
    // 保守公式:coldLen(200) - 日志行数(50) = 150 ⇒ 冷底稿 [0, 150)
    expect(got.lines).toHaveLength(150)
    expect(got.lines.at(-1)!.text).toBe('冷底稿第 149 句')
    expect(got.cursor).toBe(0)
    expect(got.isLogCursor).toBe(false)
  })

  it('坑②:coldLen 核对不过(日志被判废)⇒ 回空的,不猜着切,也不报错', async () => {
    const cold = Array.from({ length: 10 }, (_, i) => ({ kind: 'user', text: `冷底稿第 ${i} 句` }))
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: cold }]
    tabLogs['t1'] = { lines: [{ who: 'her', text: '上一段对话留下的话' }], seq: 1, coldLen: 500 }
    const got = await earlierChat('t1', 10, true)
    expect(got.lines).toEqual([])
    expect(got.isLogCursor).toBe(false)
  })
})

// ── 坑③(本轮新发现):不认标记就不耍小聪明 ──────────────────────────────────────
//
// 第一版 earlierChat 是靠"日志此刻是不是有效"自己判断该切哪个数组,而不是认调用方回传的
// 标记。于是"日志翻到底切回冷底稿,拿到一个冷空间 cursor"之后,下一次翻页请求如果日志仍然
// 有效,就会把这个冷空间下标**当成日志 Line[] 下标**去切 —— 两个数组的下标大小没有任何
// 关系,冷空间的游标完全可能凑巧落在日志 Line[] 的范围内,切出来的内容和已经在屏幕上的
// 那一页重复(`pushEvent` 不幂等,重了不会自愈,这正是 §8"重复一行就是红"的那条红线)。
describe('坑③:isLogCursor 没说是日志空间 ⇒ 绝不碰日志,哪怕日志此刻有效', () => {
  it('冷空间游标凑巧落在日志 Line[] 范围内,也不会被当成日志下标切出重复内容', async () => {
    // 日志此刻完全有效(coldLen 核对过),且游标值(50)如果被误当日志下标,会切出
    // 日志里排在前面的那一截 —— 和第一屏(openChat 给的尾部 FIRST_PAGE 行)有重叠。
    const lines = Array.from({ length: 1000 }, (_, i) => ({ who: 'her', text: `日志第 ${i} 行` }))
    const cold = Array.from({ length: 300 }, (_, i) => ({ kind: 'user', text: `冷底稿第 ${i} 句` }))
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: cold }]
    tabLogs['t1'] = { lines, seq: 1, coldLen: 300 }
    // ⚠️ 不传 isLogCursor(= false)—— 调用方(手机)上一次拿到的是冷空间游标。
    const got = await earlierChat('t1', 50)
    // 必须走冷底稿那条路,不能把 50 当日志下标切出「日志第 0~50 行」。
    expect(got.lines.some((l) => l.text.startsWith('日志第'))).toBe(false)
    expect(got.lines.at(-1)!.text).toBe('冷底稿第 49 句')
    expect(got.isLogCursor).toBe(false)
  })
})


describe('从手机说一句', () => {
  // ★ 不拦的话,网络那头随便给个字符串就能让 main 起一段会话 —— 而它对应的 tab 在
  //   `tabs[]` 里根本不存在,于是那段对话在电脑上永远看不见、也关不掉,只有一个
  //   SDK 子进程在后台跑着。同 `dirForRequest` 立的「未知 id 失败即拒」。
  it('tab 不存在就拒,绝不凭空起一段会话', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    await expect(sendToChat('凭空捏造的-id', '喂')).rejects.toThrow('不在了')
    expect(sent).toEqual([])
  })

  it('存在的就照发,走的是桌面那条同一个函数', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    await sendToChat('t1', '接着改')
    expect(sent).toEqual([{ id: 't1', t: '接着改', projectId: 'p' }])
  })

  // ★★ 这条对话归哪个项目,只能问**这条 tab**,不能让下游去问全局「当前项目」——
  //    后者是电脑此刻停在哪个项目,和手机上这段对话归谁毫无关系。少了这个参数,
  //    「在 A 项目开的对话跑进了 B 项目的目录」就是那个 bug(设计文档)。
  //    这里刻意让 tab 的项目 ≠ currentProjectId()('p'),不带就抓不出来。
  it('带上这条 tab 自己的 projectId,而不是全局当前项目', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'other', log: [] }]
    await sendToChat('t1', '这句该跑在别的项目里')
    expect(sent[0]?.projectId).toBe('other')
  })

  // ★★ 会话不在(本机重启后 / 被 reapSessionsIfNobodyWatching 收掉 / CLI 死了由手机触发重建)时,
  //    makeSession 只认这一轮带下去的值。不带 = 默认模型 + high + edit + 没有会话层覆盖,而标签上
  //    显示的还是原来那一档。组法同桌面 sendTurn:effort 拆成两个字段(ultracode = xhigh + true)。
  //    接下去那一半(这几个值真的进了 makeSession)在 agent-ipc.test.ts「手机发的话带着标签的档位」。
  it('★ 带上这条 tab 的 model / effort / mode / layer(组法同桌面),不带 resume', async () => {
    const layer = { mcp: { pg: false }, perm: { allow: ['Bash(ls:*)'], deny: [] } }
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [], model: 'opus', effort: 'ultracode', mode: 'plan', fast: true, layer, sessionId: 's-tab' }
    ]
    await sendToChat('t1', '接着改')
    expect(sentOpts[0]).toEqual({ model: 'opus', effort: 'xhigh', ultracode: true, mode: 'plan', fast: true, layer })
    // 带 resume 会让手机这句满足改绑账号的条件④ —— 那是另一件待拍板的事。
    expect(sentOpts[0]).not.toHaveProperty('resume')
  })

  // ★★ 2026-12-09 用户实测:重启 / 回收之后从手机发的第一句起了一段空会话,模型回
  //    "this conversation has no earlier context"。tab.sessionId 要单独带下去(第 6 个参数),
  //    由 agent-ipc 只在新建会话时用 —— 那一半在 agent-ipc.test.ts「会话对象压根不在」。
  it('★★ tab 记着的 sessionId 单独带下去(不混进档位那个 opts)', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [], sessionId: 's-tab' }]
    await sendToChat('t1', '备份删除吧')
    expect(sentResumeIfGone).toEqual(['s-tab'])
    expect(sentOpts[0]).not.toHaveProperty('resume')
  })

  // ★★ 2026-12-10:桌面上建的空 tab,关了窗口从手机说第一句 —— 会话 id 只在 main 记的那份里,
  //    `tabs[]` 还是 null(或者是窗口关掉之前那段旧的)。它比 `tabs[]` 新,以它为准。
  it('★★ 没窗口时换上、还没认领的会话 id ⇒ 优先于 tabs[] 那条', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [], sessionId: null },
      { id: 't2', title: 'b', projectId: 'p', log: [], sessionId: 's-before-close' }
    ]
    pendingSessions['t1'] = 's-windowless-1'
    pendingSessions['t2'] = 's-windowless-2'
    await sendToChat('t1', '第一句')
    await sendToChat('t2', '喂')
    expect(sentResumeIfGone).toEqual(['s-windowless-1', 's-windowless-2'])
  })

  it('tab 还没有 sessionId(null / 空串 / 刚开的存根)⇒ 不带', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [], sessionId: null },
      { id: 't2', title: 'b', projectId: 'p', log: [], sessionId: '' }
    ]
    await sendToChat('t1', '喂')
    await sendToChat('t2', '喂')
    fresh = 'tab-r-new' // 手机刚开、还没落进 tabs[] 的那条
    await sendToChat('tab-r-new', '喂')
    expect(sentResumeIfGone).toEqual([undefined, undefined, undefined])
  })

  it('「默认」那一行(model 空串)不当显式模型;老存档缺字段 / 值认不出就缺着,不补默认', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [], model: '', effort: 'bogus' }]
    await sendToChat('t1', '喂')
    expect(sentOpts[0]).toEqual({})
  })

  // ★ 没窗口时手机上改的档位只在存根里,`tabs[]` 那条还是旧的。只读 `tabs[]` 的话:新会话按旧档位建,
  //   活会话上 applyLiveOptions 还会把 setChatOptions 刚切好的那一档切回去。
  it('没窗口时攒着的档位存根按字段盖在 tab 上', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [], model: 'sonnet', effort: 'low', mode: 'edit' }]
    pendingOpts['t1'] = { model: 'opus', effort: 'max' }
    await sendToChat('t1', '喂')
    expect(sentOpts[0]).toEqual({ model: 'opus', effort: 'max', ultracode: false, mode: 'edit' })
  })
})


describe('刚开出来还没落盘的那一段', () => {
  // ★ `tabs[]` 只有渲染层能写,而它是去抖落盘的 —— 手机点完「新对话」到那条 tab 出现在
  //   state 里中间有几百毫秒,没有窗口时更是**永远不会**出现。而手机点完就要立刻打开它。
  //   少了这条,那一下就是一句"这段对话已经不在了"(e2e 抓到的)。
  it('打得开,给一段空的', () => {
    fresh = 'tab-r-abc'
    expect(openChat('tab-r-abc')).toMatchObject({ id: 'tab-r-abc', lines: [], busy: false })
  })

  // ★ 「开一段并且立刻说第一句」是手机上最常见的用法,也正是最容易踩中 cwd 那个 bug 的
  //   路径 —— 这一下 `tabs[]` 里还没有它,projectId 只能从 `recentRemoteTab` 那张表里取。
  it('说得进话,而且带着它的 projectId(此刻 tabs[] 里还没有它)', async () => {
    fresh = 'tab-r-abc'
    await sendToChat('tab-r-abc', '第一句')
    expect(sent).toEqual([{ id: 'tab-r-abc', t: '第一句', projectId: 'p' }])
  })

  // ★★ 2026-12-10:没窗口时新开的这段跑过几句,会话被回收后手机上再说一句 —— `tabs[]` 里没有它,
  //    sessionId 只在 `recent` 里(main 收到 session 事件时记的)。不认它就是一段空会话。
  it('★★ 跑过之后会话不在了:接 recent 里记的那段', async () => {
    fresh = 'tab-r-abc'
    freshSession = 's-windowless'
    await sendToChat('tab-r-abc', '备份删除吧')
    expect(sentResumeIfGone).toEqual(['s-windowless'])
  })

  it('已经落进 tabs[] 了 ⇒ 以 tabs[] 那条为准(归渲染层管)', async () => {
    fresh = 'tab-r-abc'
    freshSession = 's-recent'
    state.tabs = [{ id: 'tab-r-abc', title: 'a', projectId: 'p', log: [], sessionId: 's-tabs' }]
    await sendToChat('tab-r-abc', '喂')
    expect(sentResumeIfGone).toEqual(['s-tabs'])
  })

  it('不是它就照旧拒(未知 id 失败即拒那条不变)', async () => {
    expect(() => openChat('别的')).toThrow('不在了')
    await expect(sendToChat('别的', 'x')).rejects.toThrow('不在了')
  })
})

// mention.resolve(phone-ops.ts)专用:一条 tab id → 它归哪个项目。取的是和
// sendToChat/setChatOptions 认 tab 存不存在同一对来源,理由和上面那组是同一件事。
describe('projectIdForTab —— mention.resolve 靠它认项目根', () => {
  it('已经落盘的 tab,直接从 tabs[] 里取', () => {
    state.tabs = [{ id: 'a', title: 'x', projectId: 'other', log: [] }]
    expect(projectIdForTab('a')).toBe('other')
  })

  it('刚开出来还没落盘的 tab,退回 recentRemoteTab 那张表', () => {
    fresh = 'tab-r-abc'
    expect(projectIdForTab('tab-r-abc')).toBe('p')
  })

  it('两边都认不出 ⇒ undefined(不是空字符串,也不是随便一个项目)', () => {
    state.tabs = []
    expect(projectIdForTab('ghost')).toBeUndefined()
  })
})


describe('列表只算尾巴', () => {
  // ★ 以前对每个 tab 都 `linesFromLog(整份日志)`,只为取一行摘要 —— 几十段对话
  //   × 每段几百条,白算一遍。用户实测「会话页等超时了」就是这一类。
  it('几百条的日志也只取最后几条来算摘要', async () => {
    const log = Array.from({ length: 500 }, (_, i) => ({ kind: 'user', text: `第${i}句` }))
    log.push({ kind: 'assistant', text: '最后她说的那句' } as never)
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log }]
    const [row] = await listChats()
    expect(row!.preview).toBe('最后她说的那句')
    // 标题仍取**第一句**(不是尾巴里的)—— 它是这段对话在说什么
    expect(row!.title).toBe('第0句')
    // count 是整份日志的条数,不是算出来的行数
    expect(row!.count).toBe(501)
  })
})

// 手机上那颗 ×(2026-08-09)。关一段对话是**两半**的事,这儿守的是"两半都动了"。
describe('关掉一段', () => {
  it('认识的就关:登记待关闭 + 把 SDK 会话也 end 掉', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    expect(await closeChat('t1')).toEqual({ ok: true })
    expect(closed.has('t1')).toBe(true)
    // ★ 少了这一句,窗口全关着时手机关掉的那一段会留下一个没人管的 SDK 子进程 ——
    //   界面上什么都看不出来,只有活儿在后台跑。
    expect(ended).toEqual(['t1'])
  })

  // ★ 刚从手机开出来、渲染层还没落盘的那一段也得关得掉(同 openChat / sendToChat 的判据)。
  it('刚开出来还没落盘的那一段也关得掉', async () => {
    fresh = 'tab-r-abc'
    await closeChat('tab-r-abc')
    expect(closed.has('tab-r-abc')).toBe(true)
    expect(ended).toEqual(['tab-r-abc'])
  })

  // ★ 未知 id **不报错也不做事**:手机手上那份列表比电脑旧几秒是常事,而"关一个已经不在的"
  //   和"关掉了"在人眼里是同一件事 —— 报错只会让人以为没关掉、再点一次。
  it('不认识的 id:静默当成功,一件事都不做', async () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [] }]
    expect(await closeChat('凭空捏造的-id')).toEqual({ ok: true })
    expect(closed.size).toBe(0)
    expect(ended).toEqual([])
  })

  // ★ 关掉之后列表里立刻没有它 —— 这条不变式由 `isTabClosing` 那道筛给,而不是靠渲染层
  //   什么时候落盘。没有它的话:手机上关掉一段,下拉刷新它原样回来,而人只会认为"关不掉"。
  it('关掉之后就不在列表里了(哪怕 tabs[] 还留着)', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [] },
      { id: 't2', title: 'b', projectId: 'p', log: [] }
    ]
    await closeChat('t1')
    expect((await listChats()).map((c) => c.id)).toEqual(['t2'])
  })
})

// ── 手机端的枚举一律 ifLive ────────────────────────────────────────────────────────
//
// 2026-08-26 用户实测:手机上的列表显示超时。真因不在手机那侧 ——
// `chat.list` 是**按项目扇出**的,而那天有台 colima 引擎离线:每个绑在它
// 上面的项目各触发一次 `ensureColimaNode`,ssh 立刻 255 退出、却还要白等 pollHealth 的
// ~12 秒。两个远程项目串起来 23 秒,而 `chat.list` 在手机端只有 10 秒预算 ⇒ 整份列表红掉。
//
// 修法两条,下面各钉一半:
//   · 枚举一律 `{ifLive:true}` —— 没有活连接就当即算读不到,不为了列个表把睡着的引擎叫起来。
//   · 逐项目**并发** —— 总耗时从"各项目之和"变成"最慢那一支"。
describe('★ 枚举不许把睡着的引擎叫起来(ifLive)', () => {
  it('项目下拉里那个「N 段」带 ifLive', async () => {
    await listProjectsForPhone()
    expect(repoOpts.filter((c) => c.fn === 'countSessionsAt').map((c) => c.opts)).toEqual([
      { ifLive: true },
      { ifLive: true }
    ])
  })

  it('对话列表配时间那一趟带 ifLive', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', sessionId: 's-1', log: [] },
      { id: 't2', title: 'b', projectId: 'other', sessionId: 's-2', log: [] }
    ]
    await listChats()
    expect(repoOpts.filter((c) => c.fn === 'mtimesAt').map((c) => c.opts)).toEqual([{ ifLive: true }, { ifLive: true }])
  })

  // 点定了某个项目 = 明确说"我要看这个",等得起;全部项目那一趟是扇出扫描,一台离线引擎就够拖垮整屏。
  it('★ 历史:全部项目 ⇒ ifLive;点定了某个项目 ⇒ 允许拉起', async () => {
    await listHistory(30)
    expect(historyCalls.map((c) => c.opts)).toEqual([{ ifLive: true }, { ifLive: true }])
    historyCalls.length = 0
    await listHistory(30, 'p')
    expect(historyCalls).toEqual([{ dir: '/w/dune', opts: { ifLive: false } }])
  })
})

describe('历史会话:列出来', () => {
  beforeEach(() => {
    sessions['/w/dune'] = [
      { id: 's-dune-1', title: '沙丘那段', mtime: 3000 },
      { id: 's-dune-2', title: '', mtime: 1000 }
    ]
    sessions['/w/other'] = [{ id: 's-other-1', title: '别的项目那段', mtime: 2000 }]
  })
  const ids = async (limit: number, projectId?: string): Promise<string[]> =>
    (await listHistory(limit, projectId)).sessions.map((h) => h.id)

  it('不给 projectId = 全部,按时间混排;没标题的有个说法', async () => {
    const got = await listHistory(30)
    expect(got.sessions.map((h) => h.id)).toEqual(['s-dune-1', 's-other-1', 's-dune-2'])
    expect(got.sessions[2]!.title).toBe('(没有标题)')
    expect(got).not.toHaveProperty('unreachable')
  })

  it('分页在那个项目里分,不是先取全部再筛', async () => {
    // 全局前 2 条是 [s-dune-1, s-other-1],先取再筛的话选中沙丘只剩 1 条。
    expect(await ids(2, 'p')).toEqual(['s-dune-1', 's-dune-2'])
  })

  it('认不出的 projectId 退回全部,不筛出一个空列表', async () => {
    expect(await ids(30, '不存在的项目')).toHaveLength(3)
  })

  it('★ more:正好够 limit 条时说没有了,多一条才说有', async () => {
    expect((await listHistory(3)).more).toBe(false)
    const got = await listHistory(2)
    expect(got.sessions).toHaveLength(2)
    expect(got.more).toBe(true)
  })

  it('★ 一台引擎连不上:别的照列,连不上的那个项目点名', async () => {
    sessions['/w/other'] = new Error('连不上')
    const got = await listHistory(30)
    expect(got.sessions.map((h) => h.id)).toEqual(['s-dune-1', 's-dune-2'])
    expect(got.unreachable).toEqual(['别的项目'])
  })
})

describe('历史会话:接回来接着聊', () => {
  const log = [{ kind: 'user', text: '上周那句' }, { kind: 'token-count', tokens: 3 }, { kind: 'assistant', text: '上周的回答' }]

  it('★★ 开一条标签页:归到那段会话的项目,带着会话 id 和记录条数;打开就看得见旧内容', async () => {
    transcripts['s1'] = log
    infos['s1'] = { firstPrompt: '上周那句' }
    const made = await resumeSession('s1')
    expect(created).toEqual([{ want: 'p', opts: { title: '上周那句', past: { sessionId: 's1', items: 3 } } }])
    // 存根那一头是桩,这里只接上"它现在认得出来"。
    diskStubs[made.id] = { projectId: 'p', projectName: '沙丘', sessionId: 's1', past: { sessionId: 's1', items: 3 } }
    expect(openChat(made.id).lines.map((l) => l.text)).toEqual(['上周那句', '上周的回答'])
    await sendToChat(made.id, '接着说')
    expect(sentResumeIfGone).toEqual(['s1'])
  })

  it('标题先用本机起过的那个;都没有就不带', async () => {
    transcripts['s1'] = transcripts['s2'] = log
    titles['s1'] = '起过的名字'
    infos['s1'] = { summary: '摘要' }
    await resumeSession('s1')
    await resumeSession('s2')
    expect(created[0]!.opts!['title']).toBe('起过的名字')
    expect(created[1]!.opts).not.toHaveProperty('title')
  })

  it('★ 已经有标签页接着它 ⇒ 回那一条,不另开', async () => {
    transcripts['s1'] = log
    tabsBySession['s1'] = { id: 'tab-7', projectId: 'p', projectName: '沙丘' }
    expect(await resumeSession('s1')).toEqual({ id: 'tab-7', projectId: 'p', projectName: '沙丘' })
    expect(created).toEqual([])
  })

  it('★★ 连点两下 ⇒ 只开一条', async () => {
    transcripts['s1'] = log
    let release = (): void => {}
    transcriptHold = new Promise((r) => (release = r))
    // 第二下落在第一下读记录的半路上:那会儿还没有标签页可回。
    const first = resumeSession('s1')
    await new Promise((r) => setTimeout(r, 5))
    const second = resumeSession('s1')
    await new Promise((r) => setTimeout(r, 5))
    expect(created).toEqual([])
    release()
    transcriptHold = null
    expect((await second).id).toBe((await first).id)
    expect(created).toHaveLength(1)
  })

  // 断言的是**手机上看到的那句**(过一遍 `opErrorText`):普通 `Error` 到不了手机,只剩一句兜底。
  it('★ 接不回来 ⇒ 手机上说得清为什么,不开空标签;不是我们写的话不过网', async () => {
    const shown = (id: string): Promise<string> => resumeSession(id).then(() => '接上了', opErrorText)
    expect(await shown('没有这段')).toContain('没找到')
    transcripts['s1'] = null
    expect(await shown('s1')).toContain('不在了')
    transcriptFails = new SessionsUnreachable('读不到节点「vm」上的会话记录')
    expect(await shown('s1')).toBe('读不到节点「vm」上的会话记录')
    transcriptFails = new Error("ENOENT: open '/Users/x'")
    expect(await shown('s1')).toBe(OP_FAILED)
    transcriptFails = null
    expect(created).toEqual([])
  })
})

// ── 整条往前翻的循环:照客户端那条路翻到停,到底拿到了什么 ────────────────────────
//
// 上面那几组都是**单独**调 `earlierChat` 验服务端的某一跳,而整条链真正的缺口恰恰在
// "手机会不会发出那个请求"上:`openChat` 给的 cursor 是**权威日志 `Line[]` 的下标**,
// 而日志只是整段对话的尾巴(环);日志翻到 0 之后**还得再发一次请求**,服务端才会切回
// 冷底稿把前面那一大段给出来(`earlierChat` 那个 `to > 0` 的 else 分支)。客户端要是把
// "cursor == 0" 读成"整段到头了",那一跳永远不会发生 —— 而屏幕上还写着
// 「这段对话从这里开始」(用户 2026-10-23 的截图)。
//
// ⚠️ 这一组**不是**在验某个函数的返回值,是在验那条循环的**终局**。分开验每一跳都是绿的,
//    正是这个缺口能活下来的原因。
describe('往前翻到底(照客户端那条循环跑)', () => {
  /**
   * 绕开 `linesFromLog` 自己那道 `MAX_LINES`(800)封顶,把整份冷底稿折完 ——
   * 分段折再拼,每段都够不着封顶。
   *
   * ⚠️ 这个 helper 的存在本身就说明一件事:`linesFromLog` 单次最多吐 800 行,
   *    所以 `tab-log.ts` 的 `reseed` 拿它现折出来的日志也最多 800 行,
   *    `LOG_MAX_LINES`(2000)在那条路上根本够不着。
   */
  async function foldAll(cold: unknown[]): Promise<Array<Record<string, unknown>>> {
    const { linesFromLog } = await import('../shared/chat-lines')
    const out: Array<Record<string, unknown>> = []
    for (let i = 0; i < cold.length; i += 200) {
      out.push(...(linesFromLog(cold.slice(i, i + 200)) as unknown as Array<Record<string, unknown>>))
    }
    return out
  }

  /**
   * 真实形状的冷底稿:**混着折不出行的条目**(token 计数、空的 assistant)。
   *
   * ⚠️ 这一点是承重的。`linesFromLog` 一条条目**最多**折一行,还会把空行筛掉 ⇒
   *    "日志里的 N 行"对应的冷底稿条数**多于** N 条。构造成条行 1:1 的话,接缝处那个
   *    拿行数当条数用的公式会正好蒙对,坑整个被盖住(而真实日志里从来不是 1:1)。
   */
  function buildCold(n: number): Array<Record<string, unknown>> {
    const cold: Array<Record<string, unknown>> = [{ kind: 'user', text: '会话的第一句提问' }]
    for (let i = 1; i < n; i++) {
      if (i % 5 === 0) cold.push({ kind: 'token-count', tokens: i })
      else if (i % 7 === 0) cold.push({ kind: 'assistant', text: '' })
      else cold.push({ kind: i % 2 ? 'user' : 'assistant', text: `第 ${i} 句` })
    }
    return cold
  }

  /** 照客户端那条循环翻到停。`more` 就是客户端的判据,返回屏幕上从上到下的全部行。 */
  async function drain(id: string, more: (cursor: number, isLog: boolean) => boolean) {
    const opened = openChat(id)
    let lines = [...(opened.lines as unknown as Array<Record<string, unknown>>)]
    let cursor = opened.cursor
    let isLog = opened.isLogCursor === true
    for (let i = 0; i < 50 && more(cursor, isLog); i++) {
      const got = await earlierChat(id, cursor, isLog)
      const page = got.lines as unknown as Array<Record<string, unknown>>
      // 翻不动了就停 —— 死循环比断言失败难查得多。
      if (!page.length && got.cursor === cursor && (got.isLogCursor === true) === isLog) break
      lines = [...page, ...lines]
      cursor = got.cursor
      isLog = got.isLogCursor === true
    }
    return lines
  }

  /** 日志是整段对话的尾巴(1500 行),前面那一大截只在冷底稿里。 */
  async function seed() {
    const cold = buildCold(2500)
    const all = await foldAll(cold)
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: cold }]
    tabLogs['t1'] = { lines: all.slice(-1500), seq: 1, coldLen: cold.length }
    return { cold, all }
  }

  const textsOf = (lines: Array<Record<string, unknown>>) =>
    lines.map((l) => l['text']).filter((t): t is string => typeof t === 'string' && !!t)

  it('旧判据(只看 cursor > 0)⇒ 日志翻完就停,冷底稿里的开头永远取不回来', async () => {
    await seed()
    const got = await drain('t1', (cursor) => cursor > 0)
    // 这就是用户截图里那一屏:翻到"头"了,而第一句提问根本不在里面。
    expect(textsOf(got)).not.toContain('会话的第一句提问')
  })

  it('判据带上空间标记 ⇒ 翻得到会话的第一句', async () => {
    await seed()
    const got = await drain('t1', (cursor, isLog) => cursor > 0 || isLog)
    expect(textsOf(got)).toContain('会话的第一句提问')
  })

  it('翻完全程一行都不重复 —— `pushEvent` 不幂等,重了不会自愈', async () => {
    await seed()
    const got = await drain('t1', (cursor, isLog) => cursor > 0 || isLog)
    const texts = textsOf(got)
    expect(texts.length - new Set(texts).size).toBe(0)
  })
})

// 会话级「全放行」走手机那条路(chat.set-options 的 allowAll)。它只进主进程内存:
// 绝不能跟着 patch 落进 remote-tab-options 存根(窗口关着时那份会在下次开窗被认领回来,
// 重启清零就破了),也不该推给活会话(那边不认这个字段)。
// 变异验证(已实跑核对):把 `const { allowAll, ...patch } = fullPatch` 改回整包透传 → 「只给 allowAll」
// 和「混着给」两条红;去掉 `Object.keys(patch).length === 0` 那一早退 → 「只给 allowAll」红;
// optionsOf 去掉 allowAll → 「openChat 带回」红。
describe('全放行:手机 set-options / openChat', () => {
  beforeEach(() => {
    state.tabs = [{ id: 't1', title: 'x', projectId: 'p', log: [] }]
  })

  it('只给 allowAll:拨开关,不写存根、不碰活会话', async () => {
    await expect(setChatOptions('t1', { allowAll: true })).resolves.toEqual({ ok: true })
    expect(allowCalls).toEqual([['t1', true]])
    expect(notedOpts).toEqual([])
    expect(applied).toEqual([])
  })

  it('混着给:allowAll 单独办,剩下的照旧进存根和活会话,里面没有 allowAll', async () => {
    await setChatOptions('t1', { allowAll: false, mode: 'plan' })
    expect(allowCalls).toEqual([['t1', false]])
    expect(notedOpts).toEqual([{ id: 't1', mode: 'plan' }])
    expect(applied).toEqual([{ id: 't1', mode: 'plan' }])
  })

  it('没给 allowAll:不碰开关', async () => {
    await setChatOptions('t1', { mode: 'plan' })
    expect(allowCalls).toEqual([])
  })

  it('listChats:开着的那一行带 allowAll:true,关着的那一行**缺席**(不是 false)', async () => {
    state.tabs = [
      { id: 't1', title: 'a', projectId: 'p', log: [] },
      { id: 't2', title: 'b', projectId: 'p', log: [] }
    ]
    allowOn.add('t2')
    const rows = await listChats()
    expect(rows.find((r) => r.id === 't2')!.allowAll).toBe(true)
    expect('allowAll' in rows.find((r) => r.id === 't1')!).toBe(false)
  })

  it('openChat 带回这段对话此刻开没开(手机靠它画开关和摩托)', () => {
    expect(openChat('t1').options?.allowAll).toBe(false)
    allowOn.add('t1')
    expect(openChat('t1').options?.allowAll).toBe(true)
  })
})


// ── 重启之后、窗口开起来之前 ─────────────────────────────────────────────────────
// 手机开过、还没被渲染层认领的那几段只存在于盘上的存根里(`tabs[]` 里没有)。2026-12-10 之前:
// 列表里看不见、点进去一片空白、标题是「新对话」—— 而日志、会话 id、标题其实都在 main 手上。
describe('还没认领的存根(重启后开窗前)', () => {
  it('★★ 列表里有它:标题 / 时间 / 摘要都来自存根和权威日志', async () => {
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘', title: '查日志', createdAt: '2026-12-10T01:00:00.000Z' }
    tabLogs['tab-r-1'] = { lines: [{ who: 'me', text: '帮我看下日志' }, { who: 'her', text: '看完了' }], seq: 0, coldLen: 0 }
    const got = (await listChats()).find((c) => c.id === 'tab-r-1')
    expect(got).toMatchObject({ title: '查日志', projectName: '沙丘', preview: '看完了', count: 2, at: Date.parse('2026-12-10T01:00:00.000Z') })
  })

  it('已经落进 tabs[] 了 ⇒ 不重复列', async () => {
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘' }
    state.tabs = [{ id: 'tab-r-1', title: 'a', projectId: 'p', log: [] }]
    expect((await listChats()).filter((c) => c.id === 'tab-r-1')).toHaveLength(1)
  })

  it('★★ 打开:给权威日志里的历史和存根上的标题,不是一段空的「新对话」', () => {
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘', title: '查日志' }
    tabLogs['tab-r-1'] = { lines: [{ who: 'me', text: '帮我看下日志' }], seq: 0, coldLen: 0 }
    expect(openChat('tab-r-1')).toMatchObject({ title: '查日志', lines: [{ who: 'me', text: '帮我看下日志' }], isLogCursor: true })
  })

  it('★ 一句都没跑过、环早转过一圈(没窗口时水位线停着)⇒ 空的,但不报"断了"', () => {
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘' }
    ring.gap = true
    expect(openChat('tab-r-1')).toMatchObject({ title: '新对话', lines: [], gap: false })
  })

  it('往前翻也认它(日志游标那条路)', async () => {
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘' }
    tabLogs['tab-r-1'] = { lines: Array.from({ length: 5 }, (_, i) => ({ who: 'me', text: `第 ${i} 句` })), seq: 0, coldLen: 0 }
    expect((await earlierChat('tab-r-1', 3, true)).lines.map((l) => l.text)).toEqual(['第 0 句', '第 1 句', '第 2 句'])
  })

  it('★★ 接回来的历史:日志里没垫下的更早那截,从会话记录里翻出来,不重不漏', async () => {
    transcripts['s-old'] = Array.from({ length: 1000 }, (_, i) => ({ kind: 'user', text: `第 ${i} 句` }))
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘', sessionId: 's-old', past: { sessionId: 's-old', items: 1000 } }
    tabLogs['tab-r-1'] = { lines: Array.from({ length: 800 }, (_, i) => ({ who: 'me', text: `第 ${i + 200} 句` })), seq: 0, coldLen: 0 }
    const got = await earlierChat('tab-r-1', 0, true)
    expect(got.lines).toHaveLength(200)
    expect(got.lines.at(-1)!.text).toBe('第 199 句')
    expect(got.isLogCursor).toBe(false)
    // 对照:不是接回来的那种存根没有会话记录可翻。
    diskStubs['tab-r-1'] = { projectId: 'p', projectName: '沙丘', sessionId: 's-old' }
    expect((await earlierChat('tab-r-1', 0, true)).lines).toEqual([])
  })

  it('★ 说话:接存根上记的会话,项目用存根的', async () => {
    diskStubs['tab-r-1'] = { projectId: 'other', projectName: '别的项目', sessionId: 's-stub' }
    await sendToChat('tab-r-1', '接着来')
    expect(sent).toEqual([{ id: 'tab-r-1', t: '接着来', projectId: 'other' }])
    expect(sentResumeIfGone).toEqual(['s-stub'])
  })
})

// 没窗口时 main 代收的东西,手机那几条路都要看得见 —— `tabs[]` 是关窗前落的盘。
describe('没窗口时代收的标题 / 档位', () => {
  it('★★ 标题:列表和会话页都用代收的那个', async () => {
    state.tabs = [{ id: 't1', title: null, projectId: 'p', log: [{ kind: 'user', text: '第一句话' }] }]
    pendingTitles['t1'] = '智能标题'
    expect((await listChats())[0]?.title).toBe('智能标题')
    expect(openChat('t1').title).toBe('智能标题')
  })

  it('★★ 档位:手机改过、还没认领 ⇒ 打开时胶囊显示改过的那档', () => {
    state.tabs = [{ id: 't1', title: 'a', projectId: 'p', log: [], model: 'sonnet', effort: 'low', mode: 'edit' }]
    pendingOpts['t1'] = { model: 'opus', effort: 'max' }
    expect(openChat('t1').options).toMatchObject({ model: 'opus', effort: 'max', mode: 'edit' })
  })
})

// 手机的档位面板按这段对话的引擎画(2026-12-24):Codex 没有「智能」,列出来选了也是按「放手做」跑。
describe('chat.open 带上引擎;chat.models 按对话问', () => {
  beforeEach(() => {
    engineAsked.length = 0
    engineOut = 'claude-code'
    state.tabs = [{ id: 't1', projectId: 'p', runtime: 'codex', mode: 'auto', log: [{ kind: 'user', text: '在吗' }] }]
  })

  it('★ Codex:只给它有的三档,标签上存着的「智能」显示成实际会跑的「放手做」', async () => {
    engineOut = 'codex'
    const got = await openChatServed('t1')
    expect(got.engine).toEqual({ runtime: 'codex', modes: ['manual', 'edit', 'plan'] })
    expect(got.options?.mode).toBe('edit')
    expect(engineAsked).toEqual([['t1', { projectId: 'p', runtime: 'codex' }]])
  })

  it('Claude:四档都在,「智能」原样', async () => {
    const got = await openChatServed('t1')
    expect([...(got.engine?.modes ?? [])].sort()).toEqual(['auto', 'edit', 'manual', 'plan'])
    expect(got.options?.mode).toBe('auto')
  })

  it('没窗口时改的档位(存根)也按引擎收窄', async () => {
    engineOut = 'codex'
    pendingOpts['t1'] = { mode: 'auto' }
    state.tabs[0]['mode'] = 'plan'
    const got = await openChatServed('t1')
    delete pendingOpts['t1']
    expect(got.options?.mode).toBe('edit')
  })

  it('★ 模型单子带着这条标签的项目和引擎去问;不认识的 id 拒掉', async () => {
    expect(await modelsForChat('t1')).toEqual([{ id: 'gpt-x', name: 'GPT', desc: '' }])
    expect(engineAsked).toEqual([['t1', { projectId: 'p', runtime: 'codex' }]])
    await expect(modelsForChat('nope')).rejects.toThrow('不在了')
    expect(engineAsked).toHaveLength(1)
  })
})
