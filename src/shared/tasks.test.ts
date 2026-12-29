import { describe, expect, it } from 'vitest'
import {
  acceptAutoTag,
  applyTaskEvent,
  coercePlanNote,
  coercePriority,
  cyclePriority,
  DEFAULT_WORKFLOW,
  PRIORITIES,
  priorityRank,
  rejectAutoTag,
  searchTags,
  taskTags,
  unrejectAutoTag
} from './tasks'
import type { ClockEntry, OrgTask, TasksSnapshot } from './tasks'

function task(id: string, patch: Partial<OrgTask> = {}): OrgTask {
  return {
    id,
    title: id,
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    source: { kind: 'manual' },
    ...patch
  }
}

function clock(id: string, taskId: string, end: string | null = null): ClockEntry {
  return { id, taskId, start: '2026-09-01T00:00:00.000Z', end }
}

function snap(patch: Partial<TasksSnapshot> = {}): TasksSnapshot {
  return {
    version: 2,
    tasks: [],
    clocks: [],
    workflow: { active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] },
    ...patch
  }
}

describe('applyTaskEvent', () => {
  it('change replaces the whole snapshot', () => {
    const s = snap({ tasks: [task('a')] })
    const next = snap({ tasks: [task('b')] })
    expect(applyTaskEvent(s, { kind: 'change', snapshot: next })).toBe(next)
  })

  it('task-changed inserts a new task', () => {
    const s = snap({ tasks: [task('a')] })
    const b = task('b')
    const next = applyTaskEvent(s, { kind: 'task-changed', task: b })
    expect(next.tasks.map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('task-changed upserts an existing task in place', () => {
    const s = snap({ tasks: [task('a'), task('b')] })
    const updated = task('b', { title: 'renamed' })
    const next = applyTaskEvent(s, { kind: 'task-changed', task: updated })
    expect(next.tasks).toHaveLength(2)
    expect(next.tasks[1]).toEqual(updated)
    expect(next.tasks[0]).toBe(s.tasks[0]) // untouched entries keep referential identity
  })

  it('task-removed drops the task and, if given, its clock entries', () => {
    const s = snap({
      tasks: [task('a'), task('b')],
      clocks: [clock('c1', 'b'), clock('c2', 'b'), clock('c3', 'a')]
    })
    const next = applyTaskEvent(s, { kind: 'task-removed', taskId: 'b', removedClockIds: ['c1', 'c2'] })
    expect(next.tasks.map((t) => t.id)).toEqual(['a'])
    expect(next.clocks.map((c) => c.id)).toEqual(['c3'])
  })

  it('task-removed without removedClockIds leaves clocks untouched', () => {
    const s = snap({ tasks: [task('a')], clocks: [clock('c1', 'a')] })
    const next = applyTaskEvent(s, { kind: 'task-removed', taskId: 'a' })
    expect(next.clocks).toBe(s.clocks)
  })

  it('clocks-changed upserts by id', () => {
    const s = snap({ clocks: [clock('c1', 'a')] })
    const updated = clock('c1', 'a', '2026-09-01T01:00:00.000Z')
    const next = applyTaskEvent(s, { kind: 'clocks-changed', upserts: [updated] })
    expect(next.clocks).toEqual([updated])
  })

  it('clocks-changed applies upserts before removals — a same-batch close-then-drop nets to gone', () => {
    // clockIn 切任务时的零时长场景:上一条先被 upsert(补上 end),再整条被摘掉。
    const s = snap({ clocks: [clock('c1', 'a')] })
    const closed = clock('c1', 'a', '2026-09-01T00:00:00.000Z')
    const next = applyTaskEvent(s, { kind: 'clocks-changed', upserts: [closed], removed: ['c1'] })
    expect(next.clocks).toEqual([])
  })

  it('workflow-changed replaces the workflow', () => {
    const s = snap()
    const wf = { active: ['TODO', 'DOING'], done: ['DONE'] }
    expect(applyTaskEvent(s, { kind: 'workflow-changed', workflow: wf }).workflow).toEqual(wf)
  })

  it('dangling-clock and due are pure signals — snapshot passes through unchanged by reference', () => {
    const s = snap({ tasks: [task('a')] })
    expect(applyTaskEvent(s, { kind: 'dangling-clock', entry: clock('c1', 'a') })).toBe(s)
    expect(applyTaskEvent(s, { kind: 'due', taskId: 'a', which: 'deadline' })).toBe(s)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 自动标签的两个状态转移。用户 2026-09-18 挑的 I2 档:点词本体 = 收下,点 × = 否掉。
// 这两个函数返回的是**补丁** —— 三个字段都不在 `MIRRORED_FIELDS` 名单里,所以它对日历同步
// 来的会议同样落得下去(整条链路的前提)。
// ─────────────────────────────────────────────────────────────────────────────
describe('acceptAutoTag / rejectAutoTag', () => {
  it('收下 = 从 autoTags 搬进 userTags,一次原子搬运', () => {
    const t = task('a', { autoTags: ['多活架构', '方案评审'], userTags: ['容量规划'] })
    expect(acceptAutoTag(t, '多活架构')).toEqual({
      autoTags: ['方案评审'],
      userTags: ['容量规划', '多活架构']
    })
  })

  // ★★ 存两份的话,"删掉人打的那枚"会变成删不干净 —— `taskTags()` 去重只是把问题藏起来。
  it('这个词已经在镜像 tags 里了就只出 autoTags,不往 userTags 塞第二份', () => {
    const t = task('a', { tags: ['网关'], autoTags: ['网关'] })
    expect(acceptAutoTag(t, '网关')).toEqual({ autoTags: [], userTags: [] })
  })

  it('否掉 = 出 autoTags、进 autoTagsRejected', () => {
    const t = task('a', { autoTags: ['多活架构', '方案评审'] })
    expect(rejectAutoTag(t, '多活架构')).toEqual({
      autoTags: ['方案评审'],
      autoTagsRejected: ['多活架构']
    })
  })

  // ★★ 不能直接丢掉:`pendingGroups`(main/task-autotag.ts)拿 `autoTagsRejected` 区分
  //    "人否掉了全部建议"和"从没判过" —— 丢掉的话这两者在数据上一模一样,下一趟又贴回来。
  it('全否掉之后 autoTagsRejected 非空 —— 那条指纹才算"判过了"', () => {
    let t = task('a', { autoTags: ['甲', '乙'] })
    t = { ...t, ...rejectAutoTag(t, '甲') }
    t = { ...t, ...rejectAutoTag(t, '乙') }
    expect(t.autoTags).toEqual([])
    expect(t.autoTagsRejected).toEqual(['甲', '乙'])
  })

  it('同一个词否两次不会在 autoTagsRejected 里存两份', () => {
    const t = task('a', { autoTags: ['甲'], autoTagsRejected: ['甲'] })
    expect(rejectAutoTag(t, '甲').autoTagsRejected).toEqual(['甲'])
  })

  // ── 撤销(2026-09-19)。`×` 就贴在"点一下 = 收下"的那个词旁边,点错了当场看不出来。 ──
  it('撤销 = 回到按 × 之前那一刻:词回 autoTags,不是直接塞进 userTags', () => {
    const t = task('a', { autoTags: ['乙'], autoTagsRejected: ['甲'] })
    expect(unrejectAutoTag(t, '甲')).toEqual({ autoTags: ['乙', '甲'], autoTagsRejected: [] })
  })

  // ★★ 替他猜"你其实是想收下吧"就是把一个没人点过头的词写进他自己的标签里 —— 收下多点一下就是了。
  it('撤销不碰 userTags', () => {
    const t = task('a', { userTags: ['容量规划'], autoTagsRejected: ['甲'] })
    expect(unrejectAutoTag(t, '甲')).not.toHaveProperty('userTags')
  })

  it('否掉 → 撤销 → 回到原样', () => {
    const t0 = task('a', { autoTags: ['甲', '乙'] })
    const t1 = { ...t0, ...rejectAutoTag(t0, '甲') }
    const t2 = { ...t1, ...unrejectAutoTag(t1, '甲') }
    expect(t2.autoTags!.slice().sort()).toEqual(['乙', '甲'])
    expect(t2.autoTagsRejected).toEqual([])
  })

  it('撤销一个压根没被否过的词是空操作,不会凭空多一枚', () => {
    const t = task('a', { autoTags: ['甲'], autoTagsRejected: ['乙'] })
    expect(unrejectAutoTag(t, '甲')).toEqual({ autoTags: ['甲'], autoTagsRejected: ['乙'] })
  })
})

describe('taskTags / searchTags 两个口径', () => {
  const t = task('a', { tags: ['会议'], userTags: ['容量规划'], autoTags: ['多活架构'] })

  // 吃了的话,几十个还没人点过头的词会把筛选面板那张 facet 表挤爆。
  it('taskTags 不吃 autoTags —— 没被认领的猜测不算"这条的标签"', () => {
    expect(taskTags(t)).toEqual(['会议', '容量规划'])
  })

  // ★★ 自动标签在清单行里是**看得见**的(L1 档),"看见 #多活架构 却搜不出来"说不通。
  it('searchTags 吃 —— 搜索口径必须跟显示走', () => {
    expect(searchTags(t)).toEqual(['会议', '容量规划', '多活架构'])
  })

  it('自动标签和已有标签撞上时不出现两次', () => {
    expect(searchTags(task('a', { tags: ['网关'], autoTags: ['网关'] }))).toEqual(['网关'])
  })
})

// ── 优先级(org priority)─────────────────────────────────────────────────────
//
// 这一组钉的全是 **org 里反直觉、而按直觉写必错** 的那几条。三个函数本身只有几行,
// 值钱的是这些行为约定 —— 哪天有人"顺手修一下"把没标的排到末尾,这儿会当场红。
describe('优先级 · priorityRank', () => {
  // ★★ 全套里最容易做错的一条。按直觉把没标的排到最后的话,后果是"你每标一条 A,
  //    就等于把其余全部降了一级" —— 一标就把清单翻个个儿。
  it('★ 没标 ≡ 默认档 B,不是"最低"', () => {
    expect(priorityRank(task('a'))).toBe(priorityRank(task('b', { priority: 'B' })))
    expect(priorityRank(task('a'))).toBeLessThan(priorityRank(task('c', { priority: 'C' })))
  })

  it('A < B < C(数字越小越靠前,同 org 的字符码序)', () => {
    const rank = (p: string): number => priorityRank(task('x', { priority: p }))
    expect(rank('A')).toBe(0)
    expect(rank('B')).toBe(1)
    expect(rank('C')).toBe(2)
  })
})

describe('优先级 · coercePriority', () => {
  it('小写照收 —— 她的工具/IPC 补丁那边手写小写是很自然的事', () => {
    expect(coercePriority('a')).toBe('A')
  })
  it('越界 / 不是字符串 / 空 → undefined(= 没标),不抛', () => {
    for (const bad of ['D', 'AA', '', 1, null, undefined, {}]) {
      expect(coercePriority(bad), String(bad)).toBeUndefined()
    }
  })
})

describe('优先级 · cyclePriority(org 的 + / -)', () => {
  // ★ org 那段注释的原话:「normal cycling: `new' is beyond highest/lowest priority
  //   and is wrapped around」。三档的轮盘,一记键走遍。
  it('★ 环绕:A 再升回到 C,C 再降回到 A', () => {
    expect(cyclePriority('A', 'up')).toBe('C')
    expect(cyclePriority('C', 'down')).toBe('A')
  })

  // ★ 起手不是默认档而是 default ∓ 1 —— 理由同 priorityRank:没标在排序上已经就是 B,
  //   让 + 先给一个 B 等于按了一记没有任何效果的键。
  it('★ 没标时:+ 直接给 A、- 直接给 C', () => {
    expect(cyclePriority(undefined, 'up')).toBe('A')
    expect(cyclePriority(undefined, 'down')).toBe('C')
  })

  it('中间那档照常走', () => {
    expect(cyclePriority('B', 'up')).toBe('A')
    expect(cyclePriority('B', 'down')).toBe('C')
    expect(cyclePriority('A', 'down')).toBe('B')
    expect(cyclePriority('C', 'up')).toBe('B')
  })

  // 循环里塞个"空档"的话,连按三下 + 会在某一下静静把你刚标的 A 抹掉。清除只走 `,` + 空格。
  it('这条路回不到「没标」—— 任何输入都吐出一个合法字母', () => {
    let p: string | undefined = undefined
    for (let i = 0; i < 8; i += 1) {
      p = cyclePriority(p, 'up')
      expect(PRIORITIES).toContain(p)
    }
  })
})

describe('coercePlanNote(AI 排期理由的读盘 / 补丁收口)', () => {
  it('三件套齐、形状对才要;why 去空白并封顶', () => {
    expect(coercePlanNote({ why: ' 演练前定稿 ', at: '2026-11-09T08:00:00.000Z', day: '2026-11-10' })).toEqual({
      why: '演练前定稿',
      at: '2026-11-09T08:00:00.000Z',
      day: '2026-11-10'
    })
    expect(coercePlanNote({ why: 'x'.repeat(500), at: '2026-11-09T08:00:00.000Z', day: '2026-11-10' })?.why).toHaveLength(200)
  })
  it('缺一样 / 日期不是 YYYY-MM-DD / at 解析不了 / null → undefined(null 就是补丁里的「清掉」)', () => {
    expect(coercePlanNote(null)).toBeUndefined()
    expect(coercePlanNote({ why: '', at: '2026-11-09T08:00:00.000Z', day: '2026-11-10' })).toBeUndefined()
    expect(coercePlanNote({ why: 'a', at: 'nope', day: '2026-11-10' })).toBeUndefined()
    expect(coercePlanNote({ why: 'a', at: '2026-11-09T08:00:00.000Z', day: '11-10' })).toBeUndefined()
    expect(coercePlanNote('a')).toBeUndefined()
  })
})
