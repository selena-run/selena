// 秘书抽屉读待办快照的两处判据(butler-hub-tasks.ts)。butler-hub.tsx 本体 import 了
// marked/DOMPurify,vitest 进不去 —— 所以判据拆出来在这里钉,界面那一层由 e2e [37] 走真路径。
import { describe, it, expect } from 'vitest'
import type { OrgTask, TasksSnapshot } from '../../shared/tasks'
import { butlerTodayTasks, taskCardUndo } from './butler-hub-tasks'

const NOW = new Date(2026, 10, 7, 12, 0, 0).getTime()
const at = (d: number, h: number): string => new Date(2026, 10, d, h, 0, 0).toISOString()

const task = (over: Partial<OrgTask> & { id: string }): OrgTask => ({
  title: `任务 ${over.id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: at(1, 9),
  source: { kind: 'butler' },
  ...over
})
const snap = (tasks: OrgTask[]): TasksSnapshot => ({
  version: 1,
  tasks,
  clocks: [],
  workflow: { active: ['TODO'], done: ['DONE'] }
})
const NONE = new Set<string>()

describe('butlerTodayTasks —— 抽屉「今天」那一节', () => {
  it('逾期在前、今天在后;明天的、已完成的、已在「需要你关注」里的不列', () => {
    const s = snap([
      task({ id: 'today', scheduled: at(7, 15) }),
      task({ id: 'late', scheduled: at(6, 9) }),
      task({ id: 'tomorrow', scheduled: at(8, 9) }),
      task({ id: 'done', scheduled: at(7, 10), state: 'DONE' }),
      task({ id: 'alerted', scheduled: at(7, 11) })
    ])
    expect(butlerTodayTasks(s, new Set(['alerted']), NOW).map((t) => t.id)).toEqual(['late', 'today'])
  })

  // B4:删除是软删除,回收站里那条 state 还是 TODO。和对照同天同状态、只差 deletedAt。
  it('回收站里的不列 —— 今天的、逾期的都不列(对照:活的那两条在)', () => {
    const s = snap([
      task({ id: 'today', scheduled: at(7, 15) }),
      task({ id: 'today-gone', scheduled: at(7, 14), deletedAt: at(7, 11) }),
      task({ id: 'late', scheduled: at(6, 9) }),
      task({ id: 'late-gone', scheduled: at(6, 8), deletedAt: at(7, 11) })
    ])
    expect(butlerTodayTasks(s, NONE, NOW).map((t) => t.id)).toEqual(['late', 'today'])
  })

  it('还没拿到快照 → 空', () => {
    expect(butlerTodayTasks(null, NONE, NOW)).toEqual([])
  })
})

describe('taskCardUndo —— 待办领域卡的「已撤销」与 ↩撤销', () => {
  const live = task({ id: 'a' })
  const gone = task({ id: 'a', deletedAt: at(7, 11) })

  it('新建的那条还活着 → 给 ↩撤销(对照)', () => {
    expect(taskCardUndo('add', live, true, false)).toEqual({ undone: false, canUndo: true })
  })

  it('这张卡上刚点过撤销 → 已撤销、不再给按钮(原来的行为,靠组件里那格 state)', () => {
    expect(taskCardUndo('add', live, true, true)).toEqual({ undone: true, canUndo: false })
  })

  // B4 ④:「已撤销」原来只活在组件 state 里。卡片一重挂那格 state 就回到 false,卡上又是
  // 「已记下 ↩撤销」,再点一次就是把回收站里那条再删一次。改从数据读:新建的那条进了回收站 = 已撤销。
  it('★ 重挂之后(这张卡的 state 已经丢了):新建的那条在回收站 → 已撤销、不给按钮', () => {
    expect(taskCardUndo('add', gone, true, false)).toEqual({ undone: true, canUndo: false })
  })

  it('完成卡指着一条回收站里的待办 → 不给「退回未完成」(那是在回收站里改状态)', () => {
    expect(taskCardUndo('complete', live, true, false)).toEqual({ undone: false, canUndo: true })
    expect(taskCardUndo('complete', gone, true, false)).toEqual({ undone: false, canUndo: false })
  })

  // 集成复核(g-trash 复核者的 nit):撤销之后秘书又记一条同名的。卡片在工具开跑时就画出来
  // (DECISIONS #34),认领规则是「同名、秘书来源、最新那条」—— 新的那条还没进快照时认领落在
  // 旧的、已经在回收站里的那条上。不看 done 的话,这张正在跑的新卡会先闪一下「已撤销」。
  it('还在跑时认领落在回收站里的同名旧条 → 不算已撤销(仍显示「已记下」)', () => {
    expect(taskCardUndo('add', gone, false, false)).toEqual({ undone: false, canUndo: false })
  })

  it('还在跑 / 认不出是哪条 / 反向操作不明确的几种 → 不给按钮', () => {
    expect(taskCardUndo('add', live, false, false).canUndo).toBe(false)
    expect(taskCardUndo('add', undefined, true, false).canUndo).toBe(false)
    expect(taskCardUndo('reschedule', live, true, false).canUndo).toBe(false)
  })
})
