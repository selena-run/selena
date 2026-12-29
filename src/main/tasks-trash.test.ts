import { describe, it, expect, vi, beforeEach } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 回收站 = 不存在(2026-11-07 用户拍板)。真路径:引擎是真的(只桩掉 fs/electron),秘书工具和手机
// 远程 op 也是真模块直接落到这份引擎上 —— 不桩 `./tasks`。
//
// 三件事:
//   ① 改动类操作拒绝回收站里的 id(完成/改时间/改状态/计时/补记工时/改挂工时/再删一次),
//      而且拒的那句话要说"在回收站里",不是"找不到";「恢复」照常能用;
//   ② 软删除停掉正在走的钟,走的是正常 clockOut 那条路(工时留着、end 落在删除那一刻);
//      恢复不自动重开;小组件和手机清单此后都看不到一只挂在回收站待办上的运行中的钟;
//   ③(会议自动收尾归同步日历的插件自己测。)
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error('ENOENT') // 空 profile 起步
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getAllWindows: () => [] } // 没有窗口 → 广播是空操作
}))

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, ToolHandler>() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  tool: (name: string, _desc: string, _schema: unknown, handler: ToolHandler) => {
    handlers.set(name, handler)
    return { name }
  }
}))
// 秘书工具模块顶层引的 butler.ts 拖着一大串(飞书/模型/通知)—— 这组用例用不到它那几个函数。
vi.mock('./butler', () => ({
  addButlerTask: () => ({ ok: false }),
  oddTimeNote: () => null,
  getLastScan: () => undefined
}))

import {
  addTask,
  addTimeEntry,
  clockIn,
  clockOut,
  completeTask,
  emptyTrash,
  getSnapshot,
  reassignClockEntries,
  removeTask,
  restoreTask,
  setTaskState,
  updateTask
} from './tasks'
import { tasksTools } from './butler-tools/tasks'
import { runRemoteOp } from './phone-ops'
import { buildWidgetPayload } from './widget-view'
import type { TasksSnapshot } from '../shared/tasks'

tasksTools() // 把 handler 登记进 handlers

const find = (id: string) => getSnapshot().tasks.find((t) => t.id === id)
const openClock = () => getSnapshot().clocks.find((c) => c.end === null)
async function say(name: string, args: Record<string, unknown>): Promise<string> {
  const h = handlers.get(name)
  if (!h) throw new Error(`no tool ${name}`)
  return (await h(args)).content.map((c) => c.text).join('\n')
}

/** 一条进了回收站的待办(带计划时间,好看"改时间"有没有改动)。 */
function trashed(title = '删掉的事'): string {
  const t = addTask({ title, scheduled: '2026-11-07T10:00:00+08:00' })
  expect(removeTask(t.id).ok).toBe(true)
  return t.id
}

beforeEach(() => {
  clockOut() // 引擎快照是模块级的:上一条用例留下的钟别串进来
  emptyTrash()
})

describe('引擎:回收站里的 id 一律拒改', () => {
  it('完成 / 改状态 / 改时间 / 计时 都回 null,数据一个字没动(对照:同形的活待办都改得动)', () => {
    const id = trashed()
    const before = JSON.stringify(find(id))
    expect(completeTask(id)).toBeNull()
    expect(setTaskState(id, 'DONE')).toBeNull()
    expect(updateTask(id, { scheduled: '2026-11-09T10:00:00+08:00' })).toBeNull()
    expect(updateTask(id, { title: '改个名' })).toBeNull()
    expect(clockIn(id)).toBeNull()
    expect(JSON.stringify(find(id))).toBe(before)
    expect(openClock()).toBeUndefined()

    const live = addTask({ title: '活的', scheduled: '2026-11-07T10:00:00+08:00' })
    expect(updateTask(live.id, { scheduled: '2026-11-09T10:00:00+08:00' })?.scheduled).toBe('2026-11-09T10:00:00+08:00')
    expect(clockIn(live.id)).not.toBeNull()
    expect(setTaskState(live.id, 'DONE')?.state).toBe('DONE')
  })

  it('补记工时 / 改挂工时 也不往回收站里那条上挂', () => {
    const id = trashed()
    const live = addTask({ title: '活的' })
    expect(addTimeEntry(id, '2026-11-06T10:00:00+08:00', '2026-11-06T11:00:00+08:00')).toEqual({ ok: false, reason: 'trashed' })
    expect(addTimeEntry(live.id, '2026-11-06T10:00:00+08:00', '2026-11-06T11:00:00+08:00').ok).toBe(true)
    expect(reassignClockEntries(live.id, id)).toEqual({ ok: false, reason: 'to-trashed' })
    expect(reassignClockEntries(id, live.id)).toEqual({ ok: false, reason: 'from-trashed' })
    expect(getSnapshot().clocks.some((c) => c.taskId === id)).toBe(false)
  })

  it('再删一次不重盖 deletedAt(回收站里的排序不跟着变),回 reason:trashed', () => {
    const id = trashed()
    const at = find(id)?.deletedAt
    expect(removeTask(id)).toEqual({ ok: false, reason: 'trashed' })
    expect(find(id)?.deletedAt).toBe(at)
  })

  it('备注照样写得进去 —— 详情面板删完才冲刷的那一笔不能丢(恢复回来要在)', () => {
    const id = trashed()
    expect(updateTask(id, { notes: '删之前刚敲的字' })?.notes).toBe('删之前刚敲的字')
    // 但只要夹了别的字段,整个 patch 照拒(不是"跳过那几个字段")
    expect(updateTask(id, { notes: 'x', title: 'y' })).toBeNull()
    expect(find(id)?.notes).toBe('删之前刚敲的字')
  })

  it('从回收站恢复照常能用;恢复之后又改得动了', () => {
    const id = trashed()
    expect(restoreTask(id)?.deletedAt).toBeUndefined()
    expect(completeTask(id)?.state).toBe('DONE')
  })
})

describe('软删除停掉正在走的钟', () => {
  it('删的那一刻按 clockOut 收钟:end 落在删除时刻,工时行留着;恢复不自动重开', () => {
    const t = addTask({ title: '正在做的事' })
    const entry = clockIn(t.id)
    expect(entry?.end).toBeNull()
    const t0 = Date.now()
    removeTask(t.id)
    const closed = getSnapshot().clocks.find((c) => c.id === entry?.id)
    const endMs = Date.parse(closed?.end ?? '')
    expect(endMs).toBeGreaterThanOrEqual(t0 - 5)
    expect(endMs).toBeLessThanOrEqual(Date.now())
    expect(endMs).toBeGreaterThanOrEqual(Date.parse(closed?.start ?? ''))
    expect(openClock()).toBeUndefined()

    restoreTask(t.id)
    expect(openClock()).toBeUndefined()
  })

  it('删的不是在跑的那件 → 别人的钟不动', () => {
    const running = addTask({ title: '在跑' })
    const other = addTask({ title: '要删的' })
    clockIn(running.id)
    removeTask(other.id)
    expect(openClock()?.taskId).toBe(running.id)
  })

  it('小组件:删掉在跑的那件之后,running 为空、也不再把它排在第一行', () => {
    const t = addTask({ title: '小组件上的那件' })
    clockIn(t.id)
    expect(buildWidgetPayload(getSnapshot(), new Date()).running?.taskId).toBe(t.id)
    removeTask(t.id)
    const p = buildWidgetPayload(getSnapshot(), new Date())
    expect(p.running).toBeNull()
    expect(p.items.some((i) => i.id === t.id)).toBe(false)
  })

  it('手机清单:删掉在跑的那件之后,发过去的钟里没有开着的', async () => {
    const t = addTask({ title: '手机上的那件' })
    clockIn(t.id)
    removeTask(t.id)
    const s = (await runRemoteOp('tasks.list', {})) as TasksSnapshot
    expect(s.tasks.some((x) => x.id === t.id)).toBe(false)
    expect(s.clocks.some((c) => c.end === null)).toBe(false)
  })
})

describe('秘书工具:回收站里的 id 拒掉,而且说的是"在回收站里"', () => {
  it.each([
    ['complete_task', (id: string) => ({ id })],
    ['reschedule_task', (id: string) => ({ id, scheduled: '2026-11-09T10:00:00+08:00' })],
    ['set_task_state', (id: string) => ({ id, state: 'DONE' })],
    ['clock_in', (id: string) => ({ id })],
    ['add_time_entry', (id: string) => ({ task_id: id, start: '2026-11-06T10:00:00+08:00', end: '2026-11-06T11:00:00+08:00' })]
  ])('%s', async (name, args) => {
    const id = trashed('周报草稿')
    const before = JSON.stringify(find(id))
    const out = await say(name, args(id))
    expect(out).toContain('回收站')
    expect(out).toContain('周报草稿')
    expect(out).not.toContain('找不到')
    expect(out).not.toMatch(/^已/)
    expect(JSON.stringify(find(id))).toBe(before)
    expect(openClock()).toBeUndefined()
  })

  it('delete_task 对回收站里的那条不再删一次', async () => {
    const id = trashed('周报草稿')
    const at = find(id)?.deletedAt
    const out = await say('delete_task', { task_id: id })
    expect(out).toContain('已经在回收站')
    expect(out).not.toContain('已把')
    expect(find(id)?.deletedAt).toBe(at)
  })

  it('delete_task 删在跑的那件:如实说钟停了,工时还在', async () => {
    const t = addTask({ title: '正在写的稿子' })
    clockIn(t.id)
    const out = await say('delete_task', { task_id: t.id })
    expect(out).toContain('移进回收站')
    expect(out).toContain('停')
    expect(openClock()).toBeUndefined()
  })
})

describe('手机:回收站里的 id 拒掉,而且说的是"在回收站里"', () => {
  it.each([
    ['tasks.complete', (id: string) => ({ id })],
    ['tasks.set-state', (id: string) => ({ id, state: 'DONE' })],
    ['tasks.reschedule', (id: string) => ({ id, scheduled: '2026-11-09T10:00:00+08:00' })],
    ['tasks.set-title', (id: string) => ({ id, title: '改个名' })],
    ['tasks.clock-in', (id: string) => ({ id })]
  ] as const)('%s', async (op, args) => {
    const id = trashed()
    const before = JSON.stringify(find(id))
    await expect(runRemoteOp(op, args(id))).rejects.toThrow(/回收站/)
    expect(JSON.stringify(find(id))).toBe(before)
    expect(openClock()).toBeUndefined()
  })
})
