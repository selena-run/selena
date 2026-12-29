import { describe, it, expect } from 'vitest'
import type { AttentionItem, AttentionOptions, AttentionState } from '../shared/butler'
import { activeAttentionCount, DEFAULT_ATTENTION_OPTIONS } from '../shared/butler'
import type { OrgTask } from '../shared/tasks'

import {
  ackUntil,
  applySuppression,
  autoOpens,
  dismissUntil,
  isAcked,
  dueAlert,
  freshIds,
  isMuted,
  meetingAlertId,
  meetingUrlOf,
  planMeetingAlerts,
  planLocalAlerts,
  planTaskLeadAlerts,
  pruneDismissed,
  snoozeUntil,
  sortAttention,
  shouldAutoOpen,
  quietItem
} from './attention-plan'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const ACTIVE = ['TODO', 'NEXT']
const NOW = Date.parse('2026-07-29T10:00:00+08:00')
const MIN = 60_000

function task(over: Partial<OrgTask> = {}): OrgTask {
  return {
    id: 't-1',
    title: '事情',
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: new Date(NOW).toISOString(),
    source: { kind: 'manual' },
    ...over
  }
}

function meeting(minutesFromNow: number, over: Partial<OrgTask> = {}): OrgTask {
  return task({
    id: `imp:${CALENDAR_SOURCE_KIND}:e1`,
    title: '架构评审',
    source: { kind: CALENDAR_SOURCE_KIND, externalId: 'e1' }, mirror: MEETING_MIRROR,
    scheduled: new Date(NOW + minutesFromNow * MIN).toISOString(),
    scheduledEnd: new Date(NOW + (minutesFromNow + 60) * MIN).toISOString(),
    ...over
  })
}

const opts = (over: Partial<AttentionOptions> = {}): AttentionOptions => ({ ...DEFAULT_ATTENTION_OPTIONS, ...over })

// ── ① 会议 ───────────────────────────────────────────────────────────────────

describe('planMeetingAlerts', () => {
  it('会议在提前窗口内 → 报一条,带 taskId 与"N 分钟后开始"', () => {
    const items = planMeetingAlerts([meeting(8)], ACTIVE, NOW, opts())
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('meeting')
    expect(items[0].taskId).toBe(`imp:${CALENDAR_SOURCE_KIND}:e1`)
    expect(items[0].meta).toBe('8 分钟后开始')
  })

  it('窗口边界:正好 10 分钟算,10 分 1 秒不算', () => {
    expect(planMeetingAlerts([meeting(10)], ACTIVE, NOW, opts())).toHaveLength(1)
    const late = meeting(0, { scheduled: new Date(NOW + 10 * MIN + 1000).toISOString() })
    expect(planMeetingAlerts([late], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('已经开始的会议不报(那一刻自动计时已接管,再弹是在你进会议室之后打扰)', () => {
    expect(planMeetingAlerts([meeting(-1)], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('已完成/非活跃状态的会议不报', () => {
    expect(planMeetingAlerts([meeting(5, { state: 'DONE' })], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  // B4:软删除后 state 还是 TODO。对照组是同一场会、只差 deletedAt —— 它必须报,
  // 证明窗口/来源/状态这些别的条件都成立,"不报"只可能是回收站造成的。
  it('回收站里的会议不报(对照:同一场会不在回收站就报)', () => {
    expect(planMeetingAlerts([meeting(5)], ACTIVE, NOW, opts())).toHaveLength(1)
    const trashed = meeting(5, { deletedAt: new Date(NOW - MIN).toISOString() })
    expect(planMeetingAlerts([trashed], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('没有 scheduled(全天日程)不报', () => {
    const allDay = meeting(5)
    delete allDay.scheduled
    expect(planMeetingAlerts([allDay], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('meetingLeadMin = 0 整段关闭', () => {
    expect(planMeetingAlerts([meeting(5)], ACTIVE, NOW, opts({ meetingLeadMin: 0 }))).toHaveLength(0)
  })

  it('非日历来源的任务不进会议这一类', () => {
    const t = task({ scheduled: new Date(NOW + 5 * MIN).toISOString() })
    expect(planMeetingAlerts([t], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('id 跨两跳稳定(否则每 30 秒当成新条目弹一次)', () => {
    const m = meeting(9)
    const a = planMeetingAlerts([m], ACTIVE, NOW, opts())[0]
    const b = planMeetingAlerts([m], ACTIVE, NOW + 30_000, opts())[0]
    expect(a.id).toBe(b.id)
  })

  it('从会议信息里抓会议链接;没有链接时 url 缺省', () => {
    const withUrl = meeting(5, { sourceInfo: '会议室 A · https://vc.feishu.cn/j/123456 · 请提前看文档' })
    expect(planMeetingAlerts([withUrl], ACTIVE, NOW, opts())[0].url).toBe('https://vc.feishu.cn/j/123456')
    expect(meetingUrlOf(meeting(5, { sourceInfo: '只有地点' }))).toBeUndefined()
    expect(meetingUrlOf(meeting(5))).toBeUndefined()
  })

  // 升级路径:`sourceInfo` 之前不存在,这段文字是写在 `notes` 里的。少了这条回落,升级后到下一次
  // 同步之前,「加入会议」按钮会凭空消失。
  it('旧数据回落:链接还在 notes 里时照样抓得到', () => {
    expect(meetingUrlOf(meeting(5, { notes: '会议室 A · https://vc.feishu.cn/j/legacy' }))).toBe('https://vc.feishu.cn/j/legacy')
  })

  it('有 sourceInfo 时以它为准(人写的备注里贴过别的链接也不会被当成会议链接)', () => {
    const m = meeting(5, { sourceInfo: '会议室 A · https://vc.feishu.cn/j/real', notes: '参考 https://example.com/doc' })
    expect(meetingUrlOf(m)).toBe('https://vc.feishu.cn/j/real')
  })
})

// ── ② 待办 ───────────────────────────────────────────────────────────────────

describe('planTaskLeadAlerts', () => {
  it('默认 taskLeadMin = 0 → 整段关闭(到期那一刻 tasks-scheduler 已经在提醒)', () => {
    const t = task({ deadline: new Date(NOW + 5 * MIN).toISOString() })
    expect(planTaskLeadAlerts([t], ACTIVE, NOW, opts())).toHaveLength(0)
  })

  it('开了提前量:窗口内的 scheduled / deadline 各报一条', () => {
    const t = task({
      scheduled: new Date(NOW + 10 * MIN).toISOString(),
      deadline: new Date(NOW + 20 * MIN).toISOString()
    })
    const items = planTaskLeadAlerts([t], ACTIVE, NOW, opts({ taskLeadMin: 30 }))
    expect(items).toHaveLength(2)
    expect(items.every((i) => i.kind === 'task')).toBe(true)
    expect(new Set(items.map((i) => i.id)).size).toBe(2)
  })

  it('回收站里的待办不报"快到了"(对照:同一条不在回收站就报)', () => {
    const over = { scheduled: new Date(NOW + 10 * MIN).toISOString() }
    expect(planTaskLeadAlerts([task(over)], ACTIVE, NOW, opts({ taskLeadMin: 30 }))).toHaveLength(1)
    const trashed = task({ ...over, deletedAt: new Date(NOW - MIN).toISOString() })
    expect(planTaskLeadAlerts([trashed], ACTIVE, NOW, opts({ taskLeadMin: 30 }))).toHaveLength(0)
  })

  it('日历来源的会议不在这里重复计入(会议归 planMeetingAlerts)', () => {
    expect(planTaskLeadAlerts([meeting(5)], ACTIVE, NOW, opts({ taskLeadMin: 30 }))).toHaveLength(0)
  })

  it('已过点的不报(那是逾期,不是"快到了")', () => {
    const t = task({ deadline: new Date(NOW - MIN).toISOString() })
    expect(planTaskLeadAlerts([t], ACTIVE, NOW, opts({ taskLeadMin: 30 }))).toHaveLength(0)
  })

  it('dueAlert 的 id 带时间戳 —— 推到明天后是新的一条,不被昨天的「知道了」连坐', () => {
    const t = task({ deadline: new Date(NOW).toISOString() })
    const a = dueAlert(t, 'deadline', NOW, NOW)
    const b = dueAlert({ ...t, deadline: new Date(NOW + 86_400_000).toISOString() }, 'deadline', NOW + 86_400_000, NOW)
    expect(a.id).not.toBe(b.id)
    expect(a.taskId).toBe('t-1')
  })

  // 会议开始那一分钟,tasks-scheduler(遍历全部待办、不看来源)也会反向登记一条到点提醒。
  // 它要是挂成 kind:'task',界面就会给出「→明天」——而会议的时间归飞书管,顺延会被下一次同步
  // 覆盖回去。这是本条修复的核心不变式。
  it('日历来源的到点提醒挂成 kind:meeting —— 界面才不会给出改不动的「→明天」', () => {
    const m = meeting(0)
    const a = dueAlert(m, 'scheduled', NOW, NOW)
    expect(a.kind).toBe('meeting')
    expect(a.taskId).toBe(`imp:${CALENDAR_SOURCE_KIND}:e1`)
    expect(a.meta).toContain('开始了')
  })

  it('日历来源的到点提醒带上会议链接(和会前那条一样能「加入会议」)', () => {
    const m = meeting(0, { notes: '会议室 A · https://vc.feishu.cn/j/abc' })
    expect(dueAlert(m, 'scheduled', NOW, NOW).url).toBe('https://vc.feishu.cn/j/abc')
  })

  it('会前那条与到点那条是同一个 id —— 会前点过「知道了」,到点不会被同一场会再弹一次', () => {
    const m = meeting(6)
    const before = planMeetingAlerts([m], ACTIVE, NOW, opts())[0]
    const atStart = dueAlert(m, 'scheduled', Date.parse(m.scheduled as string), NOW)
    expect(atStart.id).toBe(before.id)
    expect(before.id).toBe(meetingAlertId(m.id))
  })

  it('普通待办不受影响:仍是 kind:task,id 仍带时间戳', () => {
    const a = dueAlert(task({ scheduled: new Date(NOW).toISOString() }), 'scheduled', NOW, NOW)
    expect(a.kind).toBe('task')
    expect(a.id).toContain(String(NOW))
  })
})

// ── 抑制与排序 ───────────────────────────────────────────────────────────────

const state = (over: Partial<AttentionState> = {}): AttentionState => ({ dismissed: {}, ...over })

describe('applySuppression', () => {
  const items = [
    { id: 'a', kind: 'meeting' as const, title: '会', at: new Date(NOW + 5 * MIN).toISOString() },
    { id: 'b', kind: 'lark' as const, title: '消息', at: new Date(NOW - MIN).toISOString() }
  ]

  it('按 id 去重', () => {
    expect(applySuppression([items[0], { ...items[0] }], state(), NOW).visible).toHaveLength(1)
  })

  it('时间升序(早的在前)', () => {
    expect(applySuppression(items, state(), NOW).visible.map((i) => i.id)).toEqual(['b', 'a'])
  })

  it('同刻时 会议 > 待办 > 飞书', () => {
    const same = new Date(NOW).toISOString()
    const sorted = sortAttention([
      { id: 'l', kind: 'lark', title: 'l', at: same },
      { id: 'm', kind: 'meeting', title: 'm', at: same },
      { id: 't', kind: 'task', title: 't', at: same }
    ])
    expect(sorted.map((i) => i.id)).toEqual(['m', 't', 'l'])
  })

  it('「知道了」的条目不再出现;记忆过期后回来', () => {
    const dismissed = state({ dismissed: { a: dismissUntil(NOW) } })
    expect(applySuppression(items, dismissed, NOW).visible.map((i) => i.id)).toEqual(['b'])
    // 一天后那条记忆过期
    expect(applySuppression(items, dismissed, NOW + 86_400_001).visible.map((i) => i.id)).toEqual(['b', 'a'])
  })

  it('「稍后提醒」10 分钟后回来', () => {
    const snoozed = state({ dismissed: { a: snoozeUntil(NOW) } })
    expect(applySuppression(items, snoozed, NOW + 5 * MIN).visible.map((i) => i.id)).toEqual(['b'])
    expect(applySuppression(items, snoozed, NOW + 11 * MIN).visible.map((i) => i.id)).toEqual(['b', 'a'])
  })

  it('静音**只**压 autoOpen,列表照旧(静音是"别弹",不是"别记")', () => {
    const muted = state({ mutedUntil: new Date(NOW + 30 * MIN).toISOString() })
    const r = applySuppression(items, muted, NOW)
    expect(r.muted).toBe(true)
    expect(r.visible).toHaveLength(2)
    expect(isMuted(muted, NOW + 31 * MIN)).toBe(false)
  })

  it('非法/缺省的 mutedUntil 不算静音', () => {
    expect(isMuted(state(), NOW)).toBe(false)
    expect(isMuted(state({ mutedUntil: '不是时间' }), NOW)).toBe(false)
  })
})

describe('freshIds', () => {
  it('只含上一轮没有的 id —— 这就是"只弹一次"的全部机制', () => {
    const list = [
      { id: 'a', kind: 'meeting' as const, title: 'a', at: new Date(NOW).toISOString() },
      { id: 'b', kind: 'lark' as const, title: 'b', at: new Date(NOW).toISOString() }
    ]
    expect(freshIds(list, new Set()).map((i) => i.id)).toEqual(['a', 'b'])
    expect(freshIds(list, new Set(['a'])).map((i) => i.id)).toEqual(['b'])
    expect(freshIds(list, new Set(['a', 'b']))).toHaveLength(0)
  })
})

describe('pruneDismissed', () => {
  it('丢掉过期项、保留未过期项与仍在生效的静音(不改入参)', () => {
    const s = state({
      dismissed: { old: new Date(NOW - MIN).toISOString(), live: new Date(NOW + MIN).toISOString() },
      mutedUntil: new Date(NOW + 5 * MIN).toISOString()
    })
    const next = pruneDismissed(s, NOW)
    expect(Object.keys(next.dismissed)).toEqual(['live'])
    expect(next.mutedUntil).toBe(s.mutedUntil)
    expect(Object.keys(s.dismissed)).toHaveLength(2)
  })

  it('过期的静音不带过去', () => {
    const s = state({ mutedUntil: new Date(NOW - MIN).toISOString() })
    expect(pruneDismissed(s, NOW).mutedUntil).toBeUndefined()
  })

  it('acked 表和 dismissed 一样会被剪,空了就整个字段不留(别往盘上写空对象)', () => {
    const s = state({
      dismissed: {},
      acked: { old: new Date(NOW - MIN).toISOString(), live: new Date(NOW + MIN).toISOString() }
    })
    expect(Object.keys(pruneDismissed(s, NOW).acked ?? {})).toEqual(['live'])
    expect(pruneDismissed(state({ acked: { old: new Date(NOW - MIN).toISOString() } }), NOW).acked).toBeUndefined()
  })
})

// ── acked:「这件事我回应了」(§2.2 的中间态)──────────────────────────────────
//
// ★ 和 dismissed 的分工是这一整个项目的地基,写错了整条关联链都跟着错:
//   · dismissed(「知道了」)—— 条目**整条消失**。你主动说"别再提"。
//   · acked  (回应过了)  —— 条目**还在**,只是沉底、变灰、不再点亮 ✦ 角标、不抢屏。
//     因为「你看过了」并不等于「这件事办完了」:会议照开,ops-mcp 照样连不上。
// 事实上办完了那一档叫 resolved,它由事实驱动(条目自己从 plan 里消失),不在这儿。

describe('isAcked / ackUntil', () => {
  it('ack 的记忆和 dismissed 同一条 TTL —— 一天后这件事重新亮起来是对的', () => {
    const s = state({ acked: { a: ackUntil(NOW) } })
    expect(isAcked(s, 'a', NOW)).toBe(true)
    expect(isAcked(s, 'a', NOW + 86_400_001)).toBe(false)
  })

  it('没记过 / 表整个不存在 / 时间串是坏的 —— 一律当没 ack 过(宁可多亮一次)', () => {
    expect(isAcked(state(), 'a', NOW)).toBe(false)
    expect(isAcked(state({ acked: {} }), 'a', NOW)).toBe(false)
    expect(isAcked(state({ acked: { a: '不是时间' } }), 'a', NOW)).toBe(false)
  })
})

describe('acked 条目:还在列表里,但沉底、变灰、不抢屏', () => {
  const at = new Date(NOW).toISOString()
  const items = [
    { id: 'a', kind: 'meeting' as const, title: '会', at: new Date(NOW + 5 * MIN).toISOString() },
    { id: 'b', kind: 'lark' as const, title: '消息', at: new Date(NOW - MIN).toISOString() }
  ]

  it('★ acked 的条目**不消失**,只是被打上 acked 标记 —— 和 dismissed 的根本区别', () => {
    const r = applySuppression(items, state({ acked: { a: ackUntil(NOW) } }), NOW)
    expect(r.visible.map((i) => i.id).sort()).toEqual(['a', 'b'])
    expect(r.visible.find((i) => i.id === 'a')?.acked).toBe(true)
    expect(r.visible.find((i) => i.id === 'b')?.acked).toBeUndefined()
  })

  it('排序:acked 的一律沉到底,压过时间和 kind 两档', () => {
    // b 本来在 a 前面(早一分钟),b 被 ack 之后要沉下去。
    const r = applySuppression(items, state({ acked: { b: ackUntil(NOW) } }), NOW)
    expect(r.visible.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('acked 之间仍按原来那套排(沉底不等于乱序)', () => {
    const sorted = sortAttention([
      { id: 'l', kind: 'lark', title: 'l', at, acked: true },
      { id: 'm', kind: 'meeting', title: 'm', at, acked: true }
    ])
    expect(sorted.map((i) => i.id)).toEqual(['m', 'l'])
  })

  it('★ acked 的条目不再把抽屉推开 —— 「我回应过了」之后还抢屏是最伤的一种打扰', () => {
    const meeting = { id: 'a', kind: 'meeting' as const, title: '会', at }
    expect(shouldAutoOpen([meeting])).toBe(true)
    expect(shouldAutoOpen([{ ...meeting, acked: true }])).toBe(false)
    // 混着一条没 ack 的照样弹(判据是"有没有值得的")
    expect(shouldAutoOpen([{ ...meeting, acked: true }, { id: 'c', kind: 'task', title: 'x', at }])).toBe(true)
  })

  it('★ ✦ 角标只数没 ack 的 —— 缺了这一步,点掉之后红点还亮着,正是要治的那个病', () => {
    expect(activeAttentionCount([])).toBe(0)
    expect(activeAttentionCount(items)).toBe(2)
    expect(activeAttentionCount([{ ...items[0], acked: true }, items[1]])).toBe(1)
    expect(activeAttentionCount(items.map((i) => ({ ...i, acked: true })))).toBe(0)
  })
})

// ── 「你好像已经自己在飞书里回过了」 ──────────────────────────────────────────
//
// 草稿只在你点「发送」或「不发了」时离开面板,而你完全可以直接在飞书里回掉 —— 之后那条草稿会
// 永久挂着,面板上看起来你还欠人家一条回复(秘书也会照着说)。判据**刻意复用**未回那一条
// ("我在那条之后在这个会话里说过话"),所以这里守的是两头:该命中的命中,**判不了的一律不标**。

describe('sortAttention —— 同一时刻谁排前面', () => {
  it('urgent 的 rule 排在会议前面 —— 会议是"到点了",urgent 是插件自报的"已经在造成损失"', () => {
    const at = '2026-08-05T01:00:00.000Z'
    const meeting: AttentionItem = { id: 'm', kind: 'meeting', title: '会', at }
    const urgent: AttentionItem = { id: 'plugin:x:a', kind: 'rule', title: '烧着', at, urgency: 'urgent' }
    const plain: AttentionItem = { id: 'plugin:x:b', kind: 'rule', title: '顺手', at }
    expect(sortAttention([plain, meeting, urgent]).map((x) => x.id)).toEqual(['plugin:x:a', 'm', 'plugin:x:b'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 本地放着没管的活。
//
// 这一类的性质和上面几类**相反**:它不是"错过有代价",是"顺手提一句"。所以断言的重点是
// **它有多安静** —— 不抢屏、不提你正在看的那个项目、门槛之内一个字不说。一条会为"你昨天
// 有几处没提交"抢屏的提醒,只会让人把自动弹出整个关掉,连真会议真告警一起失去。
// ─────────────────────────────────────────────────────────────────────────────
describe('planLocalAlerts —— 有活放着没管', () => {
  const H = 3_600_000
  const IDLE = { idleHours: 24 }
  const proj = (over: Partial<Parameters<typeof planLocalAlerts>[0][number]> = {}) => ({
    projectId: 'p1',
    name: 'selena',
    dirty: 0,
    unpushed: 0,
    ...over
  })

  it('未提交的改动放过了门槛 → 报一条,并说清最早那处多久没动过', () => {
    const out = planLocalAlerts([proj({ dirty: 3, oldestDirtyAt: NOW - 50 * H })], 'other', NOW, IDLE)
    expect(out).toHaveLength(1)
    expect(out[0].kind).toBe('local')
    expect(out[0].title).toContain('selena')
    expect(out[0].title).toContain('3')
    expect(out[0].meta).toMatch(/2 天|48 小时|天前/)
    expect(out[0].projectId).toBe('p1')
  })

  it('★ 你正在看的那个项目一个字不说 —— 它就在你眼前,提醒它是纯噪音', () => {
    const p = [proj({ dirty: 3, oldestDirtyAt: NOW - 50 * H, unpushed: 2, oldestUnpushedAt: NOW - 50 * H })]
    expect(planLocalAlerts(p, 'p1', NOW, IDLE)).toEqual([])
    expect(planLocalAlerts(p, 'other', NOW, IDLE)).toHaveLength(2)
  })

  it('★ 门槛之内不说 —— "还在改的东西"不叫放着没管(这正是拿 mtime 当判据的理由)', () => {
    const p = [proj({ dirty: 3, oldestDirtyAt: NOW - 2 * H })]
    expect(planLocalAlerts(p, 'other', NOW, IDLE)).toEqual([])
  })

  it('★ 门槛设成 0 = 关掉这一类(0 是合法值,不是"没配过")', () => {
    const p = [proj({ dirty: 9, oldestDirtyAt: NOW - 500 * H, unpushed: 9, oldestUnpushedAt: NOW - 500 * H })]
    expect(planLocalAlerts(p, 'other', NOW, { idleHours: 0 })).toEqual([])
  })

  it('未推的提交是单独一条,而且 meta 里要说出后果(别人看不到 / 没有第二份)', () => {
    const out = planLocalAlerts([proj({ unpushed: 2, oldestUnpushedAt: NOW - 30 * H })], 'other', NOW, IDLE)
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('local:p1:unpushed')
    expect(out[0].meta).toMatch(/别人看不到|没有第二份/)
  })

  it('两样都有 → 两条,id 分得开(合成一条就没法分别「知道了」)', () => {
    const out = planLocalAlerts(
      [proj({ dirty: 1, oldestDirtyAt: NOW - 30 * H, unpushed: 1, oldestUnpushedAt: NOW - 30 * H })],
      'other',
      NOW,
      IDLE
    )
    expect(out.map((x) => x.id)).toEqual(['local:p1:dirty', 'local:p1:unpushed'])
  })

  it('★ id 跨跳稳定 —— 时间在走,但 id 不能跟着变(否则每半小时都算"新出现的一条")', () => {
    const p = [proj({ dirty: 1, oldestDirtyAt: NOW - 30 * H })]
    const a = planLocalAlerts(p, 'other', NOW, IDLE)
    const b = planLocalAlerts(p, 'other', NOW + 6 * H, IDLE)
    expect(a[0].id).toBe(b[0].id)
    expect(freshIds(b, new Set([a[0].id]))).toEqual([]) // ← 第二跳不再算"新的"
  })

  it('计数 > 0 但时间戳读不到 → 不说(宁可漏一句,也不要报一个算不出"多久"的提醒)', () => {
    expect(planLocalAlerts([proj({ dirty: 3 })], 'other', NOW, IDLE)).toEqual([])
    expect(planLocalAlerts([proj({ unpushed: 3 })], 'other', NOW, IDLE)).toEqual([])
  })
})

describe('shouldAutoOpen —— 谁可以把抽屉推开', () => {
  const item = (kind: AttentionItem['kind'], urgency?: 'urgent' | 'quiet') => ({
    id: `x:${kind}`,
    kind,
    title: 't',
    at: new Date(NOW).toISOString(),
    ...(urgency ? { urgency } : {})
  })

  it('★ local 不抢屏', () => {
    expect(shouldAutoOpen([item('local')])).toBe(false)
  })

  // 用户自己立的常驻规矩:判据照样是"错过它有代价吗"。「你 5 分钟没在计时」过了这一分钟再说
  // 完全等价 —— 而一条会为它把面板推到眼前的提醒,会在他正想事情时打断他。规矩本来就是为了
  // 轻推,推成打断就适得其反了。**注意这不影响通知**:announce() 照样发 🔔 + 系统横幅。
  it('★ rule(用户立的规矩)不抢屏', () => {
    expect(shouldAutoOpen([item('rule')])).toBe(false)
    expect(shouldAutoOpen([item('rule', 'quiet')])).toBe(false)
  })

  // 插件(以及 1b 里拆出去的告警/消息/评审)走 rule 载体,抢不抢屏由它自报的 urgency 决定 ——
  // 核心不认识厂商,只认"急不急"。
  it('rule 自报 urgent 才抢屏', () => {
    expect(shouldAutoOpen([item('rule', 'urgent')])).toBe(true)
  })

  it('核心两类都抢屏(会议/待办)', () => {
    for (const k of ['meeting', 'task'] as const) {
      expect(shouldAutoOpen([item(k)])).toBe(true)
    }
  })

  // 旧枚举值只为老客户端保留,新桌面端不再产出;万一出现(比如别处还没迁完)宁可不抢屏,
  // 也别让一个没自报 urgency 的东西把面板推出来。
  it('旧枚举值(alarm/lark/review/mr/checkin)不抢屏', () => {
    for (const k of ['alarm', 'lark', 'review', 'mr', 'checkin'] as const) {
      expect(autoOpens(item(k))).toBe(false)
    }
  })

  it('★ 一堆 local 里混进一条会议 → 照样弹(判据是"有没有值得的",不是"全都值得")', () => {
    expect(shouldAutoOpen([item('local'), item('local'), item('meeting')])).toBe(true)
  })

  it('空批次不弹', () => {
    expect(shouldAutoOpen([])).toBe(false)
  })
})

describe('quietItem —— 只安静地列着,连报都不报', () => {
  const rule = (urgency?: string): AttentionItem => ({ id: 'r', kind: 'rule', title: 't', at: new Date(NOW).toISOString(), ...(urgency ? { urgency } : {}) })
  it('★ 只有 rule + urgency:quiet 算;缺省档照旧会报', () => {
    expect(quietItem(rule('quiet'))).toBe(true)
    expect(quietItem(rule())).toBe(false)
    expect(quietItem(rule('urgent'))).toBe(false)
    expect(quietItem(rule('whatever'))).toBe(false)
  })
  it('★ 旧 kind 带了 quiet 也不算(那几类的报不报由核心自己定)', () => {
    expect(quietItem({ ...rule('quiet'), kind: 'meeting' })).toBe(false)
  })
})
