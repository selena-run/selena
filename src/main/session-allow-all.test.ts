// 会话级「全放行」的状态模块(session-allow-all.ts)+ 它在 pending 表上结卡的那一下。
// 放行点本身(ipc-context 的 requestPermission)在 ipc-context.test.ts 的「全放行」那组;
// 手机 set-options 摘字段在 phone-chat.test.ts;真 CLI 一整圈在 e2e/session-allow-all-probe.mjs。
//
// ⚠️ pending **不 mock**:结卡判据看的是 pending 表里真登记的 kind + 投递体,拿假的替掉等于
//    这一组什么都没测。只 mock fanout(它会把 electron 拉进来),顺手把广播记下来断言。
//
// 变异验证(已实跑核对,每条都看着变红再改回):
//   ① 结卡谓词去掉 `p.tool !== 'ExitPlanMode'` → SA3「审方案那张不结」红
//   ② 去掉 `p.runId === tabId` → SA3「别的标签的卡不结」红
//   ③ 去掉 `kind !== 'perm'` 那一判 → SA3「提问卡 / 密码卡不结」红
//   ④ 去掉开头的 `on.has(tabId) === next` 短路 → SA2 红
//   ⑤ clampRemoteDecision 去掉摘 via 那一行 → SA6 红

import { beforeEach, describe, expect, it, vi } from 'vitest'

const broadcasts: Array<{ channel: string; payload: Record<string, unknown> }> = []
vi.mock('./fanout', () => ({
  broadcast: (channel: string, payload: Record<string, unknown>) => broadcasts.push({ channel, payload })
}))

const { allowAllTabs, allowViaSwitch, clearAllowAll, isAllowAll, setAllowAll, __resetAllowAllForTest } = await import('./session-allow-all')
const { __resetPendingForTest, clampRemoteDecision, livePromptIds, registerPending } = await import('./pending')
const { CH } = await import('../shared/api/channels')

/** 按 park() 的样子登记一张卡(投递体里带 runId/tool),返回"它被结成了什么"。 */
function park(requestId: string, kind: 'perm' | 'ask' | 'askpass', payload: Record<string, unknown>): () => unknown {
  let got: unknown = 'still-parked'
  registerPending(requestId, kind, 'local-or-remote' as never, (v) => (got = v), { channel: 'x', payload: { requestId, ...payload } })
  return () => got
}
const eventsFor = (tabId: string) => broadcasts.filter((b) => b.channel === CH.agent.event && b.payload.runId === tabId).map((b) => b.payload)

beforeEach(() => {
  __resetAllowAllForTest()
  __resetPendingForTest()
  broadcasts.length = 0
})

describe('SA1 拨开 / 拨关:状态 + 两条广播', () => {
  it('打开:先广播状态事件,再广播一条 guard 档的 notice', () => {
    setAllowAll('t1', true)
    expect(isAllowAll('t1')).toBe(true)
    expect(allowAllTabs()).toEqual(['t1'])
    const evs = eventsFor('t1')
    expect(evs).toHaveLength(2)
    expect(evs[0]).toEqual({ kind: 'session-allow-all', runId: 't1', on: true })
    expect(evs[1]).toMatchObject({ kind: 'notice', noticeKind: 'guard' })
    expect(String(evs[1].text)).toContain('已开启狂飙模式')
  })

  it('关掉:状态回 false,notice 换成「已关闭」且不是 guard 档', () => {
    setAllowAll('t1', true)
    broadcasts.length = 0
    setAllowAll('t1', false)
    expect(isAllowAll('t1')).toBe(false)
    const evs = eventsFor('t1')
    expect(evs[0]).toEqual({ kind: 'session-allow-all', runId: 't1', on: false })
    expect(evs[1]).toMatchObject({ kind: 'notice', text: '已关闭狂飙模式' })
    expect(evs[1].noticeKind).toBeUndefined()
  })

  it('按标签分开:t1 开着不影响 t2', () => {
    setAllowAll('t1', true)
    expect(isAllowAll('t2')).toBe(false)
  })
})

describe('SA2 状态没变就什么都不做', () => {
  it('重复打开 / 关着再关:不广播、不重复插 notice', () => {
    setAllowAll('t1', false)
    expect(broadcasts).toHaveLength(0)
    setAllowAll('t1', true)
    broadcasts.length = 0
    expect(setAllowAll('t1', true)).toBe(0)
    expect(broadcasts).toHaveLength(0)
  })

  it('空 tabId 直接忽略', () => {
    setAllowAll('', true)
    expect(allowAllTabs()).toEqual([])
    expect(broadcasts).toHaveLength(0)
  })
})

describe('SA3 打开那一刻结掉这段对话上已经停着的权限卡', () => {
  it('只结 t1 的普通权限卡;审方案、别的标签、提问卡、密码卡都不动', () => {
    const bash = park('p1', 'perm', { runId: 't1', tool: 'Bash' })
    const plan = park('p2', 'perm', { runId: 't1', tool: 'ExitPlanMode' })
    const other = park('p3', 'perm', { runId: 't2', tool: 'Bash' })
    const ask = park('q1', 'ask', { runId: 't1', tool: 'AskUserQuestion' })
    const pw = park('k1', 'askpass', { runId: 't1' })

    expect(setAllowAll('t1', true)).toBe(1)
    expect(bash()).toEqual({ behavior: 'allow', via: 'session-allow-all' })
    expect(plan(), '审方案那张不结(D2)').toBe('still-parked')
    expect(other(), '别的标签的卡不结').toBe('still-parked')
    expect(ask(), '提问卡不结').toBe('still-parked')
    expect(pw(), '密码卡不结').toBe('still-parked')
    // 结掉的那张从 pending 表里出去了(Dock / 横幅 / 手机队列都靠这张表),其余还在
    expect(livePromptIds().sort()).toEqual(['k1', 'p2', 'p3', 'q1'])
  })

  it('关掉不结任何卡', () => {
    setAllowAll('t1', true)
    const bash = park('p1', 'perm', { runId: 't1', tool: 'Bash' })
    expect(setAllowAll('t1', false)).toBe(0)
    expect(bash()).toBe('still-parked')
  })

  it('先广播状态、再结卡:结卡时状态事件已经发出去了', () => {
    let seenBeforeSettle = -1
    registerPending('p1', 'perm', 'x' as never, () => (seenBeforeSettle = eventsFor('t1').length), {
      channel: 'x',
      payload: { requestId: 'p1', runId: 't1', tool: 'Bash' }
    })
    setAllowAll('t1', true)
    expect(seenBeforeSettle).toBe(2)
  })
})

describe('SA4 关标签时清', () => {
  it('clearAllowAll 清掉状态,不广播(标签都没了)', () => {
    setAllowAll('t1', true)
    broadcasts.length = 0
    clearAllowAll('t1')
    expect(isAllowAll('t1')).toBe(false)
    expect(broadcasts).toHaveLength(0)
  })
})

describe('SA5 allowViaSwitch 每次给新对象', () => {
  it('调用方改了拿到的那份,下一次不受影响', () => {
    const a = allowViaSwitch() as { behavior: string; via?: string }
    a.via = undefined
    expect(allowViaSwitch()).toEqual({ behavior: 'allow', via: 'session-allow-all' })
  })
})

describe('SA6 远端回来的 allow 不能自称是开关批的', () => {
  it('clampRemoteDecision 摘掉 via:审计那一档只能由控制面自己的放行点产生', () => {
    expect(clampRemoteDecision({ behavior: 'allow', via: 'session-allow-all' } as never)).toEqual({ behavior: 'allow' })
  })
})
