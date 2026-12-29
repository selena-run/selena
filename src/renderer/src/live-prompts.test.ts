// 「等你」的卡落到 tabs 上(live-prompts.ts)—— 实时广播和新渲染层补拉共用的那一处。
//
// 钉的是 S3(2026-11-07 交叉复核):Dock 角标数着 pending 表里在等你的对话,可重开窗口 / 重载
// 之后新渲染层一张卡都拿不到。补法是 hydrate 完问一次主进程「还有哪些卡开着」—— 于是同一张卡
// 会从**两条路**各来一次(补拉回包 + 广播 / park 轮询补投),这里就是挡重复的那道闸。
//
// 每条「不许重复」的用例都让「这张卡该落下」的其余条件全部成立(对话在、requestId 一致、
// 种类一致),只差「已经落过一次」—— 否则它绿在「找不到对话」上,闸删了也照样绿。

import { describe, expect, it } from 'vitest'
import type { AgentQuestion, PermissionRequest } from '../../shared/agent'
import { emptyTab } from './chat-log'
import type { Tab } from './chat-types'
import { landAsk, landLivePrompts, landPerm, withAskCard, withPermCard, withRequest, withoutRequest } from './live-prompts'

const perm = (requestId: string, runId = 't1', extra: Partial<PermissionRequest> = {}): PermissionRequest => ({
  runId,
  requestId,
  tool: 'Bash',
  title: '删除文件夹',
  summary: 'AI 想在你的项目里运行一个命令',
  danger: 'irreversible',
  technical: 'rm -rf ./build',
  allowAlways: false,
  ...extra
})
const plan = (requestId: string, runId = 't1'): PermissionRequest =>
  perm(requestId, runId, { tool: 'ExitPlanMode', title: '方案', summary: '方案摘要', danger: 'normal', technical: '# 改登录页\n1. 先…' })
const ask = (requestId: string, runId = 't1'): AgentQuestion => ({
  runId,
  requestId,
  questions: [{ question: '删哪一层?', header: '范围', multiSelect: false, options: [{ label: '只删 build', description: '' }] }]
})
const tabs = (): Tab[] => [emptyTab('t1', 'pA'), emptyTab('t2', 'pA')]
/** 不许被调到的造 id 函数 —— 调到就说明「同一张卡再来一次」又去新建了右标签。 */
const noMint = (): string => {
  throw new Error('不该再铸一个方案标签 id')
}

describe('withPermCard / withAskCard —— 同一张卡(同 requestId)只落一次', () => {
  it('第一次落下;第二次原样返回同一个对象(不多一张,也不触发重渲染)', () => {
    const t0 = emptyTab('t1', 'pA')
    const t1 = withPermCard(t0, perm('r1'), noMint)
    expect(t1.perms.map((p) => p.requestId)).toEqual(['r1'])
    expect(withPermCard(t1, perm('r1'), noMint)).toBe(t1)
  })

  it('不同 requestId 照常追加(闸只挡重复,不挡第二张卡)', () => {
    const t = withPermCard(withPermCard(emptyTab('t1', 'pA'), perm('r1'), noMint), perm('r2'), noMint)
    expect(t.perms.map((p) => p.requestId)).toEqual(['r1', 'r2'])
  })

  it('澄清卡同理', () => {
    const t1 = withAskCard(emptyTab('t1', 'pA'), ask('q1'))
    expect(t1.asks.map((a) => a.requestId)).toEqual(['q1'])
    expect(withAskCard(t1, ask('q1'))).toBe(t1)
  })
})

describe('方案确认(ExitPlanMode)—— 同 requestId 再来一次不许重置', () => {
  it('第一次:正文挂到 tab.plan、建「方案」右标签并切过去', () => {
    const t = withPermCard(emptyTab('t1', 'pA'), plan('p1'), () => 'r-doc')
    expect(t.plan).toEqual({ requestId: 'p1', markdown: '# 改登录页\n1. 先…' })
    expect(t.rightTabs).toEqual([{ id: 'r-doc', kind: 'doc', title: '方案' }])
    expect(t.activeRightId).toBe('r-doc')
    expect(t.perms).toEqual([]) // 方案不进 perms(那是 PlanDoc 的事)
  })

  it('人已经切去别的右标签之后同一张再来 → 原样返回:不抢回右标签、不铸新 id、plan 还是那个对象', () => {
    const landed = withPermCard(emptyTab('t1', 'pA'), plan('p1'), () => 'r-doc')
    const moved: Tab = {
      ...landed,
      rightTabs: [...landed.rightTabs, { id: 'r-site', kind: 'site', title: 'localhost:5173', loadedName: 'localhost:5173' }],
      activeRightId: 'r-site'
    }
    const again = withPermCard(moved, plan('p1'), noMint)
    expect(again).toBe(moved)
    expect(again.activeRightId).toBe('r-site')
    expect(again.plan).toBe(moved.plan)
  })

  it('已经有「方案」右标签时一张**新**方案复用它,不再建第二个', () => {
    const first = withPermCard(emptyTab('t1', 'pA'), plan('p1'), () => 'r-doc')
    const decided: Tab = { ...first, plan: { requestId: 'p1', markdown: '旧方案', decided: 'deny' } }
    const second = withPermCard(decided, plan('p2'), noMint)
    expect(second.plan?.requestId).toBe('p2')
    expect(second.rightTabs.filter((rt) => rt.kind === 'doc')).toHaveLength(1)
    expect(second.activeRightId).toBe('r-doc')
  })
})

describe('landPerm / landAsk —— 整份 tabs 上落一张', () => {
  it('落到 runId 那一条上,别的标签不动(同一个对象)', () => {
    const prev = tabs()
    const next = landPerm(prev, perm('r1', 't2'), noMint)
    expect(next[1].perms.map((p) => p.requestId)).toEqual(['r1'])
    expect(next[0]).toBe(prev[0])
  })

  it('没有那条对话 / 已经落过 → 返回 prev 本身(setTabs 据此跳过重渲染)', () => {
    const prev = tabs()
    expect(landPerm(prev, perm('r1', 'gone'), noMint)).toBe(prev)
    expect(landAsk(prev, ask('q1', 'gone'))).toBe(prev)
    const once = landAsk(prev, ask('q1'))
    expect(landAsk(once, ask('q1'))).toBe(once)
  })
})

describe('landLivePrompts —— 补拉 + 广播,两路各来一次只出一张卡', () => {
  const live = { perms: [perm('r1'), plan('p1', 't2')], asks: [ask('q1', 't2')] }

  it('先广播后补拉:补拉那一趟什么都不加,也不报落不下', () => {
    let t = tabs()
    t = landPerm(t, perm('r1'), noMint)
    t = landPerm(t, plan('p1', 't2'), () => 'r-doc')
    t = landAsk(t, ask('q1', 't2'))
    const r = landLivePrompts(t, live, noMint)
    expect(r.tabs).toBe(t)
    expect(r.orphans).toEqual([])
  })

  it('先补拉后广播:广播那一趟什么都不加', () => {
    const r = landLivePrompts(tabs(), live, () => 'r-doc')
    expect(r.tabs[0].perms.map((p) => p.requestId)).toEqual(['r1'])
    expect(r.tabs[1].plan?.requestId).toBe('p1')
    expect(r.tabs[1].asks.map((a) => a.requestId)).toEqual(['q1'])
    let t = landPerm(r.tabs, perm('r1'), noMint)
    t = landPerm(t, plan('p1', 't2'), noMint)
    t = landAsk(t, ask('q1', 't2'))
    expect(t).toBe(r.tabs)
  })

  it('补拉两次(dev 双跑 / 重挂)也只有一张', () => {
    const once = landLivePrompts(tabs(), live, () => 'r-doc').tabs
    expect(landLivePrompts(once, live, noMint).tabs).toBe(once)
  })

  it('方案 id 按 requestId 去要 —— 两条对话各一份方案,各拿各的', () => {
    const asked: string[] = []
    const r = landLivePrompts(tabs(), { perms: [plan('p1', 't1'), plan('p2', 't2')], asks: [] }, (rid) => {
      asked.push(rid)
      return `doc-${rid}`
    })
    expect(asked).toEqual(['p1', 'p2'])
    expect(r.tabs.map((t) => t.activeRightId)).toEqual(['doc-p1', 'doc-p2'])
  })

  // 落不下的卡**要报出来**:Dock 还数着它,屏上却没有 —— 这正是 S3 那种「会被误读的计数」,
  // 渲染层至少得在控制台留一句话,不能像实时那条路一样静默 map 过去。
  it('没有那条对话的卡 → 原样不动,并列进 orphans', () => {
    const prev = tabs()
    const r = landLivePrompts(prev, { perms: [perm('r9', 'gone')], asks: [ask('q9', 'gone2')] }, noMint)
    expect(r.tabs).toBe(prev)
    expect(r.orphans).toEqual([
      { requestId: 'r9', runId: 'gone' },
      { requestId: 'q9', runId: 'gone2' }
    ])
  })
})

// 显示的恒是队首那张。人可能正在里面输密码:换掉它,后半截会连着回车发给另一台机器。
describe('sudo 密码卡排队', () => {
  const a = { requestId: 'a' }
  const b = { requestId: 'b' }

  it('★ 后到的不顶掉正在显示的那张;答完第一张才轮到它', () => {
    const q = withRequest(withRequest([], a), b)
    expect(q[0]).toBe(a)
    expect(withoutRequest(q, 'a')).toEqual([b])
  })

  it('没轮到的那条先作废了(那段对话被中断):只抽掉它,正在显示的不动', () => {
    expect(withoutRequest([a, b], 'b')).toEqual([a])
  })

  it('重复到达、撤一条不在队里的:原样返回同一个数组(不触发重渲)', () => {
    const q = [a, b]
    expect(withRequest(q, { requestId: 'a' })).toBe(q)
    expect(withoutRequest(q, 'zz')).toBe(q)
  })
})
