// 从手机新开一段对话。
//
// 难点不是"生成个 id",是**`tabs[]` 只有渲染层能写**(`store:save` 是整块覆写,main 往
// `selena-state.json` 里塞会被下一次覆写抹掉 —— `memory` 字段当年正是因此搬走的)。
// 所以 main 只记存根,两条互斥的路交给渲染层落地:有窗口走广播,没窗口攒着等认领。
//
// 两条路要是同时走,同一段对话会在渲染层出现**两条**;要是都不走,手机上点了没反应。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let windows: Array<{ isDestroyed: () => boolean }> = []
const sent: Array<{ channel: string; payload: unknown }> = []
/** `let`:重启那组每次换一个新目录,免得前面那份模块实例去抖写盘时把造好的文件覆盖掉。 */
let dir = mkdtempSync(`${tmpdir()}/selena-rt-`)

vi.mock('electron', () => ({
  app: { getPath: () => dir },
  BrowserWindow: { getAllWindows: () => windows }
}))
/** `tabs[]`(渲染层落的盘)。`noteRemoteTabMeta` 只给这里面确有其人的 tab 记会话 id / 标题。 */
let stateTabs: Array<{ id: string; projectId?: string; sessionId: string | null; title?: string | null }> = []
vi.mock('./store', () => ({ loadState: () => ({ tabs: stateTabs }) }))
vi.mock('./fanout', () => ({ broadcast: (channel: string, payload: unknown) => sent.push({ channel, payload }) }))
vi.mock('./projects', () => ({
  currentProjectId: () => 'p-1',
  listProjects: () => ({
    projects: [
      { id: 'p-1', name: '沙丘', kind: 'folder' },
      { id: 'general', name: '日常工作台', kind: 'general' }
    ]
  }),
  // 本机项目。少了这一格,任何走到 git-run/terminal 的路径会在**全量跑**时抛
  // "No export is defined on the mock"(单跑不一定复现)。
  remoteHarnessForPath: () => null
}))

const {
  closeRemoteTab,
  createRemoteTab,
  isTabClosing,
  noteRemoteTabMeta,
  noteTabsLanded,
  pendingTabMeta,
  pruneClosingTabs,
  recentRemoteTab,
  tabForSession,
  takeClosedTabs,
  takePendingTabMeta,
  takePendingTabs
} = await import('./phone-tabs')

beforeEach(() => {
  windows = []
  sent.length = 0
  takePendingTabs() // 清干净
  takePendingTabMeta()
  stateTabs = []
  takeClosedTabs()
  pruneClosingTabs(new Set()) // 上一条用例留下的"待关闭"也清掉
})

describe('新开一段', () => {
  // ★ 渲染层靠 `^tab-(\d+)$` 认序号来避免撞号 —— 这个前缀不匹配那条正则,所以两边
  //   各发各的号,永远撞不上。
  it('id 的形状和渲染层自己发的不同,不会撞号', () => {
    const a = createRemoteTab().id
    const b = createRemoteTab().id
    expect(a).toMatch(/^tab-r-[0-9a-f]{12}$/)
    expect(/^tab-(\d+)$/.test(a)).toBe(false)
    expect(a).not.toBe(b)
  })

  it('手机说哪个就是哪个,名字一并带回去(界面要讲出来)', () => {
    expect(createRemoteTab('p-1')).toMatchObject({ projectId: 'p-1', projectName: '沙丘' })
  })

  // ★ 手机停在「全部」时给不出具体项目 —— 落到日常工作台,它本来就是那个兜底的地方。
  it('没说是哪个 → 落到日常工作台', () => {
    expect(createRemoteTab()).toMatchObject({ projectId: 'general', projectName: '日常工作台' })
    expect(createRemoteTab('')).toMatchObject({ projectId: 'general' })
  })

  // ★ 同 `dirForRequest` 立的规矩:网络那头给的 id 不能凭空造出一个项目
  it('不认识的项目 id 不认,退回日常工作台', () => {
    expect(createRemoteTab('凭空捏造的').projectId).toBe('general')
  })

  it('有窗口开着 → 广播,不攒存根', () => {
    windows = [{ isDestroyed: () => false }]
    const { id } = createRemoteTab()
    expect(sent).toEqual([{ channel: 'agent:tab-created', payload: expect.objectContaining({ id }) }])
    // ★ 两条路必须互斥:也攒一份的话,下次启动会再认领一遍、同一段对话出现两条
    expect(takePendingTabs()).toEqual([])
  })

  it('没有窗口 → 攒着,不广播;认领一次就清掉', () => {
    const { id } = createRemoteTab()
    expect(sent).toEqual([])
    expect(takePendingTabs().map((s) => s.id)).toEqual([id])
    expect(takePendingTabs()).toEqual([])
  })

  it('全是已销毁的窗口也算没有窗口', () => {
    windows = [{ isDestroyed: () => true }]
    createRemoteTab()
    expect(sent).toEqual([])
    expect(takePendingTabs()).toHaveLength(1)
  })

  // ★ 手机上连点二十下不该让下次启动冒出二十个空 tab
  it('攒着的有上限,留最近的', () => {
    const ids = Array.from({ length: 25 }, () => createRemoteTab().id)
    const got = takePendingTabs().map((s) => s.id)
    expect(got).toHaveLength(10)
    expect(got.at(-1)).toBe(ids.at(-1))
  })

  // ★ 上限是挡"连点二十下"的空壳的;跑过的那段有真内容,被后来的空壳挤掉就是整段对话凭空消失。
  it('★ 超上限时先挤掉一句都没跑过的空壳,跑过的那段留着', () => {
    const talked = createRemoteTab().id
    noteRemoteTabMeta(talked, { sessionId: 's-talked' })
    for (let i = 0; i < 15; i++) createRemoteTab()
    const got = takePendingTabs()
    expect(got).toHaveLength(10)
    expect(got.map((s) => s.id)).toContain(talked)
  })
})

// ── 从历史里接回来的那种 ──────────────────────────────────────────────────────
describe('接回一段历史会话', () => {
  // 内存表跨用例留着,每条用自己的会话 id。
  let n = 0
  let past = { sessionId: '', items: 12 }
  beforeEach(() => void (past = { sessionId: `s-old-${++n}`, items: 12 }))

  it('★ 会话 id 当场就在:下一句话直接接着它;标题 / past 两条路都带上', () => {
    const { id } = createRemoteTab('p-1', { title: '上周那段', past })
    expect(recentRemoteTab(id)).toMatchObject({ sessionId: past.sessionId, title: '上周那段', past })
    expect(takePendingTabs()).toEqual([expect.objectContaining({ id, sessionId: past.sessionId, title: '上周那段', past })])
    // 有窗口:广播出去的那份也带,而且内存表照样答得出来(存根这时候没有)。
    windows = [{ isDestroyed: () => false }]
    const b = createRemoteTab('p-1', { title: '上周那段', past }).id
    expect(sent.at(-1)!.payload).toMatchObject({ id: b, sessionId: past.sessionId, past })
    expect(recentRemoteTab(b)).toMatchObject({ sessionId: past.sessionId, title: '上周那段', past })
  })

  it('★★ tabForSession:落了盘的、存根里的都找得到;关掉的不算', () => {
    expect(tabForSession(past.sessionId)).toBeNull()
    const { id } = createRemoteTab('p-1', { past })
    expect(tabForSession(past.sessionId)).toEqual({ id, projectId: 'p-1', projectName: '沙丘' })
    closeRemoteTab(id)
    expect(tabForSession(past.sessionId)).toBeNull()

    stateTabs = [{ id: 'tab-3', projectId: 'p-1', sessionId: past.sessionId }]
    expect(tabForSession(past.sessionId)).toEqual({ id: 'tab-3', projectId: 'p-1', projectName: '沙丘' })
    closeRemoteTab('tab-3')
    expect(tabForSession(past.sessionId)).toBeNull()
  })

  it('tabForSession:没窗口时那条 tab 换过会话 ⇒ 认新的那个,不认盘上旧的', () => {
    stateTabs = [{ id: 'tab-3', projectId: 'p-1', sessionId: past.sessionId }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-new' })
    expect(tabForSession(past.sessionId)).toBeNull()
    expect(tabForSession('s-new')?.id).toBe('tab-3')
  })

  it('★ 落进 tabs[] 就从内存表划掉:电脑上关掉之后,不许再接到这条已经没了的标签页', () => {
    windows = [{ isDestroyed: () => false }]
    const { id } = createRemoteTab('p-1', { past })
    expect(tabForSession(past.sessionId)?.id).toBe(id)
    noteTabsLanded([id])
    expect(recentRemoteTab(id)).toBeNull()
    expect(tabForSession(past.sessionId)).toBeNull()
  })

  it('★ 超上限:随手翻开的历史挤不掉手机上新聊的那段(历史还能再接一次)', () => {
    const talked = createRemoteTab().id
    noteRemoteTabMeta(talked, { sessionId: 's-talked' })
    for (let i = 0; i < 15; i++) createRemoteTab('p-1', { past: { sessionId: `s-${i}`, items: 1 } })
    const got = takePendingTabs().map((s) => s.id)
    expect(got).toHaveLength(10)
    expect(got).toContain(talked)
  })
})

// ── 重启之后、窗口开起来之前 ─────────────────────────────────────────────────────
// `recent` 只在内存里,重启就空了;存根还躺在 `remote-tabs.json` 里。只查内存的话,手机上开过
// 的那几段在开窗前一律"已经不在了"(2026-12-10)。
describe('重启后:盘上的存根顶上内存表', () => {
  async function restartWith(stubs: unknown[]): Promise<typeof import('./phone-tabs')> {
    dir = mkdtempSync(`${tmpdir()}/selena-rt-`)
    writeFileSync(join(dir, 'remote-tabs.json'), JSON.stringify(stubs))
    vi.resetModules()
    return await import('./phone-tabs')
  }

  it('★★ recentRemoteTab 认盘上的存根:项目名现查,sessionId / 标题 / 建出来的时间都带上', async () => {
    const m = await restartWith([{ id: 'tab-r-1', projectId: 'p-1', createdAt: '2026-12-10T01:00:00.000Z', sessionId: 's-1', title: '查日志' }])
    expect(m.recentRemoteTab('tab-r-1')).toEqual({
      projectId: 'p-1',
      projectName: '沙丘',
      sessionId: 's-1',
      createdAt: '2026-12-10T01:00:00.000Z',
      title: '查日志'
    })
    expect(m.recentRemoteTab('tab-r-x')).toBeNull()
    expect(m.unclaimedRemoteTabIds()).toEqual(['tab-r-1'])
  })

  it('★★ tab-log 的 GC 排除盘上的存根(不然开窗第一次落盘就把没认领那几段的日志删了)', async () => {
    const m = await restartWith([{ id: 'tab-r-1', projectId: 'p-1', createdAt: '' }])
    expect([...m.pendingTabIds()]).toEqual(['tab-r-1'])
  })

  it('★ 关掉一段还没认领的 ⇒ 存根一并划掉(不然开窗被认领回来,关掉的那段又出现)', async () => {
    const m = await restartWith([
      { id: 'tab-r-1', projectId: 'p-1', createdAt: '' },
      { id: 'tab-r-2', projectId: 'p-1', createdAt: '' }
    ])
    m.closeRemoteTab('tab-r-1')
    expect(m.recentRemoteTab('tab-r-1')).toBeNull()
    expect(m.takePendingTabs().map((s) => s.id)).toEqual(['tab-r-2'])
  })

  it('标题形状不对就丢这个字段,不丢整条', async () => {
    const m = await restartWith([{ id: 'tab-r-1', projectId: 'p-1', createdAt: '', title: 42, sessionId: '' }])
    expect(m.takePendingTabs()).toEqual([{ id: 'tab-r-1', projectId: 'p-1', createdAt: '' }])
  })

  it('past 同上:形状对就留,不对只丢这个字段', async () => {
    const base = { projectId: 'p-1', createdAt: '' }
    const m = await restartWith([
      { id: 'a', ...base, past: { sessionId: 's', items: 3 } },
      { id: 'b', ...base, past: { sessionId: 's', items: -1 } },
      { id: 'c', ...base, past: 's' }
    ])
    expect(m.takePendingTabs()).toEqual([{ id: 'a', ...base, past: { sessionId: 's', items: 3 } }, { id: 'b', ...base }, { id: 'c', ...base }])
  })
})

// ── 没人看着时跑过的那段:sessionId 记在哪 ─────────────────────────────────────────
// `tabs[]` 的 sessionId 只有渲染层收到 `session` 事件才写。没窗口时那一下没人接 —— 会话一被回收,
// 手机上再说一句、或者开窗认领后桌面上再说一句,起的都是空会话(2026-12-10)。
describe('新开的那段拿到会话 id', () => {
  it('★★ 没窗口:记进存根(开窗认领时带走)和 recent(这次进程里 sendToChat 用)', () => {
    const { id } = createRemoteTab()
    noteRemoteTabMeta(id, { sessionId: 's-1' })
    expect(recentRemoteTab(id)?.sessionId).toBe('s-1')
    expect(takePendingTabs()).toEqual([expect.objectContaining({ id, sessionId: 's-1' })])
  })

  it('换了一段(会话 id 变了)⇒ 跟着换', () => {
    const { id } = createRemoteTab()
    noteRemoteTabMeta(id, { sessionId: 's-1' })
    noteRemoteTabMeta(id, { sessionId: 's-2' })
    expect(recentRemoteTab(id)?.sessionId).toBe('s-2')
    expect(takePendingTabs().map((s) => s.sessionId)).toEqual(['s-2'])
  })

  it('同一个存根只改它自己,别的存根不动', () => {
    const a = createRemoteTab().id
    const b = createRemoteTab().id
    noteRemoteTabMeta(b, { sessionId: 's-b' })
    const got = takePendingTabs()
    expect(got.find((s) => s.id === a)).not.toHaveProperty('sessionId')
    expect(got.find((s) => s.id === b)?.sessionId).toBe('s-b')
  })

  it('有窗口:只记 recent,不凭空造存根(渲染层自己收 session 事件)', () => {
    windows = [{ isDestroyed: () => false }]
    const { id } = createRemoteTab()
    noteRemoteTabMeta(id, { sessionId: 's-1' })
    expect(recentRemoteTab(id)?.sessionId).toBe('s-1')
    expect(takePendingTabs()).toEqual([])
  })

  it('不是这里开出来的 tab(tabs[] 里本来就有)⇒ 什么都不碰;空 id 不记', () => {
    const { id } = createRemoteTab()
    noteRemoteTabMeta('tab-3', { sessionId: 's-x' })
    noteRemoteTabMeta(id, { sessionId: '' })
    expect(recentRemoteTab('tab-3')).toBeNull()
    expect(recentRemoteTab(id)).not.toHaveProperty('sessionId')
    expect(takePendingTabs()).toEqual([expect.not.objectContaining({ sessionId: expect.anything() })])
  })
})

// 桌面上建的空 tab,关了窗口从手机说第一句:它在 `tabs[]` 里(不是存根),sessionId 却只有
// 渲染层收到 `session` 事件才会写 —— 没窗口时没人接(2026-12-10)。
describe('tabs[] 里已有的那段在没窗口时拿到会话 id', () => {
  it('★★ 记下来:sendToChat 看得到(只看不取),开窗认领一次就清掉', () => {
    stateTabs = [{ id: 'tab-3', sessionId: null }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-3' })
    expect(pendingTabMeta('tab-3')?.sessionId).toBe('s-3')
    expect(pendingTabMeta('tab-3')?.sessionId).toBe('s-3')
    expect(takePendingTabMeta()).toEqual([{ id: 'tab-3', sessionId: 's-3' }])
    expect(takePendingTabMeta()).toEqual([])
    expect(pendingTabMeta('tab-3')?.sessionId).toBeUndefined()
  })

  it('一段对话只留一条,后来的盖掉前面的;回到 tabs[] 那个值 ⇒ 这条划掉', () => {
    stateTabs = [{ id: 'tab-3', sessionId: 's-old' }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-a' })
    noteRemoteTabMeta('tab-3', { sessionId: 's-b' })
    expect(pendingTabMeta('tab-3')?.sessionId).toBe('s-b')
    noteRemoteTabMeta('tab-3', { sessionId: 's-old' })
    expect(pendingTabMeta('tab-3')?.sessionId).toBeUndefined()
    expect(takePendingTabMeta()).toEqual([])
  })

  it('tabs[] 里已经是这个 id ⇒ 不记(没变就不占名额)', () => {
    stateTabs = [{ id: 'tab-3', sessionId: 's-3' }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-3' })
    expect(takePendingTabMeta()).toEqual([])
  })

  it('★ tabs[] 里没有的 runId(秘书 / 不认识的)⇒ 不记 —— 名额有上限,挤掉真的那段就又接不上了', () => {
    stateTabs = [{ id: 'tab-3', sessionId: null }]
    noteRemoteTabMeta('butler', { sessionId: 's-x' })
    expect(takePendingTabMeta()).toEqual([])
  })

  it('有窗口 ⇒ 不记(渲染层自己收 session 事件)', () => {
    windows = [{ isDestroyed: () => false }]
    stateTabs = [{ id: 'tab-3', sessionId: null }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-3' })
    expect(takePendingTabMeta()).toEqual([])
  })

  it('手机新开的存根走存根那条,不重复记到这里', () => {
    const { id } = createRemoteTab()
    stateTabs = [{ id, sessionId: null }] // 就算渲染层那边也有了同 id,存根还在就以存根为准
    noteRemoteTabMeta(id, { sessionId: 's-1' })
    expect(takePendingTabMeta()).toEqual([])
    expect(takePendingTabs()).toEqual([expect.objectContaining({ id, sessionId: 's-1' })])
  })
})

// ── 关掉一段 ─────────────────────────────────────────────────────────────────
// 骨架和"新开一段"是镜像的(广播 / 攒着),只多一件事:那条 tab 在 `tabs[]` 里还会**留一会儿**
// (渲染层去抖落盘,没窗口时更是要等到下次开机)—— 而手机的列表读的正是盘上那份。所以另有
// 一张内存表挡着,不然人在手机上关掉一段、下拉刷新它又回来了,而且"关不掉"这件事查不出原因。
// ── 智能标题 ─────────────────────────────────────────────────────────────────
// 标题轮询发的 `title` 事件没窗口时同样没人接:手机列表 / 开窗后的标签条永远停在第一句话上。
describe('没窗口时生成的标题', () => {
  it('★★ 手机新开的那段:记进存根,认领时一起带走;和 sessionId 互不覆盖', () => {
    const { id } = createRemoteTab()
    noteRemoteTabMeta(id, { sessionId: 's-1' })
    noteRemoteTabMeta(id, { title: '排查上下文丢失' })
    expect(recentRemoteTab(id)).toMatchObject({ sessionId: 's-1', title: '排查上下文丢失' })
    expect(takePendingTabs()).toEqual([expect.objectContaining({ id, sessionId: 's-1', title: '排查上下文丢失' })])
  })

  it('★★ tabs[] 里已有的那段:进 meta,和 sessionId 合成一条', () => {
    stateTabs = [{ id: 'tab-3', sessionId: null, title: null }]
    noteRemoteTabMeta('tab-3', { sessionId: 's-3' })
    noteRemoteTabMeta('tab-3', { title: '新标题' })
    expect(pendingTabMeta('tab-3')).toEqual({ sessionId: 's-3', title: '新标题' })
    expect(takePendingTabMeta()).toEqual([{ id: 'tab-3', sessionId: 's-3', title: '新标题' }])
  })

  it('标题和 tabs[] 里一样 ⇒ 不记;只剩一个字段回到原值 ⇒ 另一个字段还在', () => {
    stateTabs = [{ id: 'tab-3', sessionId: 's-old', title: '旧标题' }]
    noteRemoteTabMeta('tab-3', { title: '旧标题' })
    expect(pendingTabMeta('tab-3')).toBeUndefined()
    noteRemoteTabMeta('tab-3', { sessionId: 's-new', title: '新标题' })
    noteRemoteTabMeta('tab-3', { title: '旧标题' })
    expect(pendingTabMeta('tab-3')).toEqual({ sessionId: 's-new' })
  })

  it('有窗口 ⇒ 不记', () => {
    windows = [{ isDestroyed: () => false }]
    stateTabs = [{ id: 'tab-3', sessionId: null, title: null }]
    noteRemoteTabMeta('tab-3', { title: '新标题' })
    expect(takePendingTabMeta()).toEqual([])
  })
})

describe('关掉一段', () => {
  it('有窗口 → 广播,不攒;没窗口 → 攒着,认领一次就清掉', () => {
    windows = [{ isDestroyed: () => false }]
    closeRemoteTab('tab-7')
    expect(sent).toEqual([{ channel: 'agent:tab-closed', payload: { id: 'tab-7' } }])
    expect(takeClosedTabs()).toEqual([])

    windows = []
    closeRemoteTab('tab-8')
    expect(sent).toHaveLength(1) // 还是刚才那一条
    expect(takeClosedTabs()).toEqual(['tab-8'])
    expect(takeClosedTabs()).toEqual([])
  })

  // ★ 这条是那张内存表存在的全部理由。两条路都要挡:渲染层落盘是去抖的,没窗口时压根不落。
  it('关掉之后,列表那一层立刻当它不存在(两条路都是)', () => {
    windows = [{ isDestroyed: () => false }]
    closeRemoteTab('tab-7')
    windows = []
    closeRemoteTab('tab-8')
    expect(isTabClosing('tab-7')).toBe(true)
    expect(isTabClosing('tab-8')).toBe(true)
    expect(isTabClosing('tab-9')).toBe(false)
  })

  // ★ 那一半落实之后这张表必须自己让开 —— 否则一个**新开的、恰好同 id** 的 tab 会被永久
  //   挡住(id 撞不上,但这条不变式不该建立在"id 不会重用"上)。
  it('tabs[] 里已经没有它了 ⇒ 从表里划掉', () => {
    closeRemoteTab('tab-7')
    pruneClosingTabs(new Set(['tab-7'])) // 还在 —— 渲染层没落盘,继续挡
    expect(isTabClosing('tab-7')).toBe(true)
    pruneClosingTabs(new Set(['tab-9'])) // 没了 —— 让开
    expect(isTabClosing('tab-7')).toBe(false)
  })

  it('攒着的也有上限,留最近的', () => {
    for (let i = 0; i < 25; i++) closeRemoteTab(`tab-${i}`)
    const got = takeClosedTabs()
    expect(got).toHaveLength(10)
    expect(got.at(-1)).toBe('tab-24')
  })
})
