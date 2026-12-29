import { describe, it, expect } from 'vitest'
import type { OrgTask } from '../shared/tasks'
import {
  DEFAULT_TASK_LIMIT,
  MAX_TASK_LIMIT,
  buildBriefItems,
  clockLine,
  formatTaskLine,
  formatTaskTime,
  lastFinishedClock,
  runningClock,
  runningTaskId,
  selectButlerTasks,
  taskTime
} from './butler-task-view'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

// 固定"现在" = 2026-07-28(周二) 12:00 本地时间。本地时区无关:所有期望值都用本地构造。
const NOW = new Date(2026, 6, 28, 12, 0, 0)
const at = (d: number, h: number, m = 0): string => new Date(2026, 6, d, h, m, 0).toISOString()

const ACTIVE = ['TODO', 'DOING']

const task = (over: Partial<OrgTask> & { id: string }): OrgTask => ({
  title: `任务 ${over.id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(1, 9),
  source: { kind: 'manual' },
  ...over
})

const sel = (tasks: OrgTask[], over: Partial<Parameters<typeof selectButlerTasks>[1]> = {}) =>
  selectButlerTasks(tasks, { scope: 'today', activeStates: ACTIVE, now: NOW, ...over })

describe('taskTime', () => {
  it('prefers scheduled, falls back to deadline', () => {
    expect(taskTime(task({ id: 'a', scheduled: at(28, 9), deadline: at(29, 9) }))).toBe(new Date(2026, 6, 28, 9).getTime())
    expect(taskTime(task({ id: 'b', deadline: at(29, 9) }))).toBe(new Date(2026, 6, 29, 9).getTime())
  })
  it('ignores an unparseable stamp', () => {
    expect(taskTime(task({ id: 'c', scheduled: '明天上午' }))).toBeUndefined()
    // 坏 scheduled 不该吃掉好 deadline
    expect(taskTime(task({ id: 'd', scheduled: 'nope', deadline: at(29, 9) }))).toBe(new Date(2026, 6, 29, 9).getTime())
  })
})

describe('scope', () => {
  const tasks = [
    task({ id: 'overdue', scheduled: at(27, 9) }),
    task({ id: 'earlier-today', scheduled: at(28, 9) }),
    task({ id: 'later-today', scheduled: at(28, 18) }),
    task({ id: 'thursday', scheduled: at(30, 9) }),
    task({ id: 'next-month', scheduled: at(28 + 20, 9) }),
    task({ id: 'undated' })
  ]

  it("'today' = only what lands inside today (overdue is reported separately)", () => {
    const r = sel(tasks)
    expect(r.items.map((t) => t.id)).toEqual(['earlier-today', 'later-today'])
    expect(r.overdue).toBe(1)
  })
  it("'overdue' = only stale from previous days (mirrors the panel's agenda buckets)", () => {
    // 今天 09:00 那条虽已过点,仍属"今天"而非"逾期"——与待办面板 bucketOf 同口径,
    // 也保证 today / overdue 两组互斥(footer 不重复计数)。
    expect(sel(tasks, { scope: 'overdue' }).items.map((t) => t.id)).toEqual(['overdue'])
  })
  it("'week' = today through +7d, dated only", () => {
    expect(sel(tasks, { scope: 'week' }).items.map((t) => t.id)).toEqual(['earlier-today', 'later-today', 'thursday'])
  })
  it("'all' = every open task, undated sinking to the end", () => {
    expect(sel(tasks, { scope: 'all' }).items.map((t) => t.id)).toEqual([
      'overdue',
      'earlier-today',
      'later-today',
      'thursday',
      'next-month',
      'undated'
    ])
  })
})

describe('filters', () => {
  const tasks = [
    task({ id: 'open', scheduled: at(28, 9) }),
    task({ id: 'done', scheduled: at(28, 10), state: 'DONE' }),
    task({ id: 'tagged', scheduled: at(28, 11), tags: ['工作'] })
  ]

  it('hides closed tasks unless a state is named', () => {
    expect(sel(tasks).items.map((t) => t.id)).toEqual(['open', 'tagged'])
    expect(sel(tasks, { state: 'DONE' }).items.map((t) => t.id)).toEqual(['done'])
  })
  it('matches a tag case-insensitively', () => {
    expect(sel(tasks, { tag: '工作' }).items.map((t) => t.id)).toEqual(['tagged'])
    expect(sel(tasks, { tag: 'nope' }).items).toEqual([])
  })
  it('counts overdue among closed-excluded tasks only', () => {
    // 已完成的旧任务不该被算成逾期(否则简报天天报一堆假逾期)。
    expect(sel([task({ id: 'x', state: 'DONE', scheduled: at(1, 9) })]).overdue).toBe(0)
  })
})

// B4(2026-11-07):删除改成软删除后,回收站里的待办 state 还是 TODO、仍在快照里。
// 每条用例里那条 trashed 除了 deletedAt 之外**和活的那条完全同形**(同状态/同天/同标签/同标题词),
// 这样红/绿只可能是 deletedAt 这一个变量造成的。
describe('回收站里的待办不算(B4)', () => {
  const DEL = at(28, 11)
  const live = task({ id: 'live', title: '写完周报', scheduled: at(28, 15), tags: ['工作'] })
  const trashed = task({ id: 'trashed', title: '写完周报草稿', scheduled: at(28, 14), tags: ['工作'], deletedAt: DEL })

  it('today / all / week 都不列它', () => {
    for (const scope of ['today', 'week', 'all'] as const) {
      const r = sel([live, trashed], { scope })
      expect(r.items.map((t) => t.id)).toEqual(['live'])
      expect(r.total).toBe(1)
    }
  })
  it('逾期计数不算它(否则简报天天报一件已经删掉的逾期)', () => {
    const old = task({ id: 'old', scheduled: at(26, 9) })
    const oldTrashed = task({ id: 'old-trashed', scheduled: at(26, 9), deletedAt: DEL })
    expect(sel([old, oldTrashed]).overdue).toBe(1)
    expect(sel([old, oldTrashed], { scope: 'overdue' }).items.map((t) => t.id)).toEqual(['old'])
  })
  it('按标题/标签/显式 state 找也找不到它 —— 回收站只有他本人能捞回来', () => {
    expect(sel([live, trashed], { scope: 'all', title: '写完周报' }).items.map((t) => t.id)).toEqual(['live'])
    expect(sel([live, trashed], { scope: 'all', tag: '工作' }).items.map((t) => t.id)).toEqual(['live'])
    expect(sel([live, trashed], { scope: 'all', state: 'TODO' }).items.map((t) => t.id)).toEqual(['live'])
  })
  it('简报:件数不算它,meta 也不会露出它的标题', () => {
    const r = buildBriefItems({ tasks: [live, trashed], clocks: [], activeStates: ACTIVE, proposals: 0, now: NOW })
    expect(r.items.map((i) => i.text)).toEqual(['今天有 1 件事'])
    expect(r.items[0].meta).toBe('今天 15:00 · 写完周报')
    expect(JSON.stringify(r)).not.toContain('草稿')
  })
  it('只剩回收站里的 → 简报什么都不说', () => {
    const r = buildBriefItems({ tasks: [trashed], clocks: [], activeStates: ACTIVE, proposals: 0, now: NOW })
    expect(r.items).toEqual([])
  })
})

// 输入框 `@` 选一条待办,正文里只剩标题那一个词 —— 她得能拿着那个词回查(2026-09-18)。
describe('title —— 按标题找那一条', () => {
  const tasks = [
    task({ id: 'p2', title: '写完 P2 文档', scheduled: at(30, 9) }),
    task({ id: 'p3', title: '写完 P3 文档', scheduled: at(29, 9) }),
    task({ id: 'far', title: 'P2 比稿页的文档', scheduled: at(28, 9) }),
    task({ id: 'other', title: '约牙医', scheduled: at(28, 10) })
  ]

  it('★ 整段包含的排在"逐字顺序出现"的前面 —— 她手上是一个词,要的是那一条,不是一份日程', () => {
    // 「P2 文档」在 p2 里是整段(档 0);在 far 里只是散着的子序列(档 1)。
    // far 的时间更近(28 日 vs 30 日),但仍得沉到下面去。
    const r = sel(tasks, { scope: 'all', title: 'P2 文档' })
    expect(r.items.map((t) => t.id)).toEqual(['p2', 'far'])
  })
  it('同档之内仍按原来的时间序(近的在前)', () => {
    expect(sel(tasks, { scope: 'all', title: '写完' }).items.map((t) => t.id)).toEqual(['p3', 'p2'])
  })
  it('大小写不敏感,前后空格不算', () => {
    expect(sel(tasks, { scope: 'all', title: '  p2 文档 ' }).items.map((t) => t.id)).toEqual(['p2', 'far'])
  })
  it('★ 跟别的筛子是 AND,不是"给了 title 就无视其它"', () => {
    expect(sel(tasks, { scope: 'all', title: '写完', tag: 'nope' }).items).toEqual([])
    // 状态照旧:不给 state 就只看未完成
    const closed = [...tasks, task({ id: 'gone', title: '写完 P1 文档', state: 'DONE' })]
    expect(sel(closed, { scope: 'all', title: '写完 P1' }).items).toEqual([])
    expect(sel(closed, { scope: 'all', title: '写完 P1', state: 'DONE' }).items.map((t) => t.id)).toEqual(['gone'])
  })
  it('搜不到就是空 —— 不退回"整份清单"(那会让她以为随便哪条都是你说的那条)', () => {
    expect(sel(tasks, { scope: 'all', title: '根本没有这件事' }).items).toEqual([])
  })
  it('空字符串/全空格当没给', () => {
    expect(sel(tasks, { scope: 'all', title: '   ' }).items).toHaveLength(4)
  })
  it('scope 仍然管事(工具层会在没给 scope 时替她改成 all,见 butler-tools/tasks.ts)', () => {
    // 'today' + 一条排在周四的待办 = 搜不到。这正是工具层必须改默认 scope 的理由。
    expect(sel(tasks, { title: '写完 P2 文档' }).items).toEqual([])
  })
})

describe('limit', () => {
  const many = Array.from({ length: 80 }, (_, i) => task({ id: `t${i}`, scheduled: at(28, 0, i) }))
  it('defaults to DEFAULT_TASK_LIMIT and reports the true total', () => {
    const r = sel(many)
    expect(r.items).toHaveLength(DEFAULT_TASK_LIMIT)
    expect(r.total).toBe(80)
  })
  it('caps at MAX_TASK_LIMIT and floors at 1', () => {
    expect(sel(many, { limit: 999 }).items).toHaveLength(MAX_TASK_LIMIT)
    expect(sel(many, { limit: 0 }).items).toHaveLength(1)
    expect(sel(many, { limit: 3.7 }).items).toHaveLength(3)
  })
})

describe('formatting', () => {
  it('carries the id first — she must改 by real id, never by memory', () => {
    const line = formatTaskLine(task({ id: 't-42', title: '写周报', scheduled: at(28, 15) }), NOW)
    expect(line.startsWith('- t-42 · TODO · 写周报')).toBe(true)
    expect(line).toContain('计划 今天 15:00')
  })
  it('marks a past time and a repeater and the running clock', () => {
    const t = task({ id: 't-1', scheduled: at(27, 9), recurrence: { every: 1, unit: 'week', from: 'scheduled' } })
    const line = formatTaskLine(t, NOW, 't-1')
    expect(line).toContain('(已过)')
    expect(line).toContain('每周')
    expect(line).toContain('正在计时')
  })
  it('spells out every>1 repeaters', () => {
    const t = task({ id: 't-2', recurrence: { every: 2, unit: 'day', from: 'completion' } })
    expect(formatTaskLine(t, NOW)).toContain('每2天')
  })
  it('没有计划就不写计划,截止永远占一格 —— 没设要明说', () => {
    expect(formatTaskLine(task({ id: 't-3' }), NOW)).toBe('- t-3 · TODO · 任务 t-3 · 截止 未设置')
    expect(formatTaskLine(task({ id: 't-4', deadline: '' }), NOW)).toContain('截止 未设置')
  })
  // 原来只给 scheduled ?? deadline 一个不带标签的时间:两个都有时截止被吞,只有截止时被读成"开始时间"。
  it('计划和截止分开写、各带标签,两个都有时截止不丢', () => {
    const both = formatTaskLine(task({ id: 't-5', scheduled: at(27, 9), deadline: at(30, 18) }), NOW)
    expect(both).toBe('- t-5 · TODO · 任务 t-5 · 计划 7/27 09:00(已过) · 截止 7/30 18:00')
    const onlyDl = formatTaskLine(task({ id: 't-6', deadline: at(28, 18) }), NOW)
    expect(onlyDl).toBe('- t-6 · TODO · 任务 t-6 · 截止 今天 18:00')
    expect(onlyDl).not.toContain('计划')
  })
  it('截止有值但解析不了 —— 照实说,不混成"未设置"', () => {
    const line = formatTaskLine(task({ id: 't-7', deadline: 'garbage' }), NOW)
    expect(line).toContain('截止 无法解析(garbage)')
    expect(line).not.toContain('未设置')
  })
  it('uses M/D for other days, HH:mm for today', () => {
    expect(formatTaskTime(new Date(2026, 6, 30, 8, 5).getTime(), NOW)).toBe('7/30 08:05')
    expect(formatTaskTime(new Date(2026, 6, 28, 8, 5).getTime(), NOW)).toBe('今天 08:05')
  })
  // 她**事前**就得知道哪条改不了时间,否则唯一的线索只有 id 前缀(没人告诉过她那是什么意思),
  // 她会先去试一次必被拒的 reschedule_task:白烧一个回合 + 一张红色失败卡。
  it('飞书会议打标记 —— 时间改不了这件事要写在行上', () => {
    const m = task({
      id: `imp:${CALENDAR_SOURCE_KIND}:e1`,
      title: '架构评审',
      scheduled: at(28, 15),
      source: { kind: CALENDAR_SOURCE_KIND, externalId: 'e1' }, mirror: MEETING_MIRROR
    })
    expect(formatTaskLine(m, NOW)).toContain('飞书会议(时间改不了)')
  })
  it('普通待办不带那个标记(每条都写等于没写)', () => {
    expect(formatTaskLine(task({ id: 't-9', scheduled: at(28, 15) }), NOW)).not.toContain('飞书会议')
  })
})

describe('buildBriefItems — 简报的本地条目(G2)', () => {
  const brief = (over: Partial<Parameters<typeof buildBriefItems>[0]> = {}) =>
    buildBriefItems({ tasks: [], clocks: [], activeStates: ACTIVE, proposals: 0, now: NOW, ...over })

  it('says nothing but the fallback summary when the day is empty', () => {
    const r = brief()
    expect(r.items).toEqual([])
    expect(r.summary).toContain('没有待跟进')
  })
  it('reports overdue first, then today with the earliest item as meta', () => {
    const r = brief({
      tasks: [
        task({ id: 'a', scheduled: at(26, 9), title: '交周报' }),
        task({ id: 'b', scheduled: at(28, 15), title: '和设计组对一版' }),
        task({ id: 'c', scheduled: at(28, 18) })
      ]
    })
    expect(r.items.map((i) => i.text)).toEqual(['有 1 件事逾期了', '今天有 2 件事'])
    expect(r.items.every((i) => i.action === 'tasks')).toBe(true)
    expect(r.items[1].meta).toBe('今天 15:00 · 和设计组对一版')
  })
  it('keeps the inbox item last (待裁决 ≠ 待办)', () => {
    const r = brief({ tasks: [task({ id: 'a', scheduled: at(28, 9) })], proposals: 3 })
    expect(r.items.map((i) => i.icon)).toEqual(['task', 'inbox'])
    expect(r.items[1].action).toBe('inbox')
  })
  it('mentions a running clock in the items but NOT in the greeting summary', () => {
    // summary 参与问候的记忆化 key:clock in/out 频繁翻转,进 summary 就等于每次都重调 haiku。
    const r = brief({
      tasks: [task({ id: 'a', title: '写方案' })],
      clocks: [{ id: 'c1', taskId: 'a', start: at(28, 11), end: null }]
    })
    expect(r.items.map((i) => i.text)).toEqual(['「写方案」还在计时'])
    expect(r.summary).toContain('没有待跟进')
  })
  it('ignores closed tasks entirely', () => {
    expect(brief({ tasks: [task({ id: 'a', state: 'DONE', scheduled: at(28, 9) })] }).items).toEqual([])
  })

  // ── 条目的身份 = 它说的那个「事实」──────────────────────────────────────────
  // 界面拿 id 当"这条我看过了"的键(点「去看看」就收起)。所以判据只有一条:**事实变了,
  // id 就得变**(否则一次「看过了」会把后来那件新事也一起吞掉);事实没变就得稳(否则收起
  // 一眨眼又冒回来)。
  it('同一份事实算两次,id 一模一样(不然收起了又会自己冒回来)', () => {
    const tasks = [task({ id: 'a', scheduled: at(26, 9) }), task({ id: 'b', scheduled: at(28, 15) })]
    expect(brief({ tasks }).items.map((i) => i.id)).toEqual(brief({ tasks }).items.map((i) => i.id))
  })
  it('逾期件数一变就是新的一条', () => {
    const one = brief({ tasks: [task({ id: 'a', scheduled: at(26, 9) })] }).items[0].id
    const two = brief({ tasks: [task({ id: 'a', scheduled: at(26, 9) }), task({ id: 'b', scheduled: at(27, 9) })] }).items[0].id
    expect(one).not.toBe(two)
  })
  it('件数没变但"最早那件"换了人 → 也是新的一条', () => {
    const before = brief({ tasks: [task({ id: 'a', scheduled: at(28, 15) })] }).items[0].id
    const after = brief({ tasks: [task({ id: 'b', scheduled: at(28, 15) })] }).items[0].id
    expect(before).not.toBe(after)
  })
  it('第二天重新提一次(数字没变也算新事实)', () => {
    const tasks = [task({ id: 'a', scheduled: at(26, 9) })]
    const today = brief({ tasks }).items[0].id
    const tomorrow = brief({ tasks, now: new Date(2026, 6, 29, 12, 0, 0) }).items[0].id
    expect(today).not.toBe(tomorrow)
  })
  it('计时那条不带日期:一段计时跨过午夜还是同一段', () => {
    const args = { tasks: [task({ id: 'a', title: '写方案' })], clocks: [{ id: 'c1', taskId: 'a', start: at(28, 23), end: null }] }
    const before = brief(args).items[0].id
    const after = brief({ ...args, now: new Date(2026, 6, 29, 0, 30, 0) }).items[0].id
    expect(before).toBe(after)
    expect(before).toBe('clock:a')
  })
  it('换成给另一件事计时 → 新的一条', () => {
    const one = brief({ tasks: [task({ id: 'a' })], clocks: [{ id: 'c1', taskId: 'a', start: at(28, 11), end: null }] }).items[0].id
    const two = brief({ tasks: [task({ id: 'b' })], clocks: [{ id: 'c2', taskId: 'b', start: at(28, 11), end: null }] }).items[0].id
    expect(one).not.toBe(two)
  })
  it('每条都有 id(渲染层没 id 就退化成点了不收起)', () => {
    const r = brief({ tasks: [task({ id: 'a', scheduled: at(26, 9) }), task({ id: 'b', scheduled: at(28, 15) })], proposals: 2 })
    expect(r.items.every((i) => typeof i.id === 'string' && i.id.length > 0)).toBe(true)
    expect(new Set(r.items.map((i) => i.id)).size).toBe(r.items.length) // 互不相同
  })
})

describe('runningTaskId', () => {
  it('finds the single open clock', () => {
    expect(
      runningTaskId([
        { id: 'c1', taskId: 'a', start: at(28, 9), end: at(28, 10) },
        { id: 'c2', taskId: 'b', start: at(28, 11), end: null }
      ])
    ).toBe('b')
  })
  it('is undefined when nothing runs', () => {
    expect(runningTaskId([])).toBeUndefined()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「他此刻在做什么」—— 修 2026-08-17 那次凭记忆撒谎(见 butler-task-view.ts 那段注释)。
// ─────────────────────────────────────────────────────────────────────────────
describe('runningClock / lastFinishedClock', () => {
  const A = task({ id: 'a', title: 'ops-mcp 接入 pagerbell' })
  const B = task({ id: 'b', title: '巡检(晚)' })

  it('给出正在跑的那件事和已经计了多少分钟', () => {
    const r = runningClock([A, B], [{ id: 'c1', taskId: 'a', start: at(28, 11, 18), end: null }], NOW)
    expect(r?.task.id).toBe('a')
    expect(r?.minutes).toBe(42)
  })
  it('钟收了就是没有在跑 —— 这正是她那次说错的状态', () => {
    expect(
      runningClock([A], [{ id: 'c1', taskId: 'a', start: at(28, 11), end: at(28, 11, 30) }], NOW)
    ).toBeUndefined()
  })
  it('钟指向一条已经不存在的待办 → 当没有(叫不出名字的"正在做"没有意义)', () => {
    expect(runningClock([B], [{ id: 'c1', taskId: 'a', start: at(28, 11), end: null }], NOW)).toBeUndefined()
  })
  it('start 坏了仍然说"在跑" —— 少报时长比谎报"没在计时"轻得多', () => {
    const r = runningClock([A], [{ id: 'c1', taskId: 'a', start: '刚才', end: null }], NOW)
    expect(r?.task.id).toBe('a')
    expect(r?.minutes).toBe(1)
  })
  it('不足一分钟算 1 分钟(「0 分钟」读起来像没在跑)', () => {
    expect(runningClock([A], [{ id: 'c1', taskId: 'a', start: at(28, 11, 59), end: null }], NOW)?.minutes).toBe(1)
  })
  it('最近收掉的一段按结束时刻取最晚的,不是数组顺序', () => {
    const last = lastFinishedClock(
      [A, B],
      [
        { id: 'c2', taskId: 'b', start: at(28, 10, 48), end: at(28, 11, 7) },
        { id: 'c1', taskId: 'a', start: at(28, 10, 27), end: at(28, 10, 48) }
      ]
    )
    expect(last?.task.id).toBe('b')
    expect(last?.minutes).toBe(19)
  })
  it('只有开着的钟时没有"最近一段"', () => {
    expect(lastFinishedClock([A], [{ id: 'c1', taskId: 'a', start: at(28, 11), end: null }])).toBeUndefined()
  })
})

describe('clockLine — 每回合前缀里那行计时事实', () => {
  const A = task({ id: 't-msx3ale0-4', title: 'ops-mcp 接入 pagerbell' })
  const B = task({ id: 'b', title: '巡检(晚)' })
  const MEETING = task({
    id: `imp:${CALENDAR_SOURCE_KIND}:e1`,
    title: '关键项目对齐会',
    source: { kind: CALENDAR_SOURCE_KIND, externalId: 'e1' }, mirror: MEETING_MIRROR
  })

  it('正在计时:带标题、起算时刻、已用分钟和真实 id', () => {
    const line = clockLine([A], [{ id: 'c1', taskId: A.id, start: at(28, 11, 18), end: null }], NOW)
    expect(line).toContain('[计时:')
    expect(line).toContain('ops-mcp 接入 pagerbell')
    expect(line).toContain('11:18')
    expect(line).toContain('42 分钟')
    expect(line).toContain(A.id)
  })
  // ★ 就是这一行修的那个 bug:钟被切走又收掉之后,前缀必须**明说**空状态 ——
  //   "没有这行"救不了她,她只会照自己上文说过的话复述。
  it('钟收了 → 明说没有任何待办在计时,并点出刚收掉的是哪一段', () => {
    const line = clockLine(
      [A, B],
      [
        { id: 'c1', taskId: A.id, start: at(28, 10, 27), end: at(28, 10, 48) },
        { id: 'c2', taskId: 'b', start: at(28, 10, 48), end: at(28, 11, 7) }
      ],
      NOW
    )
    expect(line).toContain('没有任何待办在计时')
    expect(line).toContain('巡检(晚)')
    expect(line).toContain('19 分钟')
    expect(line).not.toContain('ops-mcp') // 上一段的上一段不提 —— 那正是她记混的那条
  })
  it('一条计时记录都没有时也照样出一行(空状态必须说出口)', () => {
    expect(clockLine([A], [], NOW)).toBe('[计时:此刻**没有任何待办在计时**(⏱ 是空的)]')
  })
  it('在开会 → 点明是自动计时的会议(他人在会里,多半没空回你)', () => {
    const line = clockLine([MEETING], [{ id: 'c1', taskId: MEETING.id, start: at(28, 11, 30), end: null }], NOW)
    expect(line).toContain('飞书会议')
    expect(line).toContain('自动计时')
  })
})
