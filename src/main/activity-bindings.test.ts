import { describe, it, expect, vi } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 上下文 → 待办的绑定。
// ─────────────────────────────────────────────────────────────────────────────
//
// `boundTaskFor` 是纯函数,对着构造的快照测;`bindProject` 接**真的** tasks 引擎(只 mock 磁盘):
// 它的"成功"必须是"真写进去了",mock 掉 updateTask 的话这条恰恰测不到。

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error('ENOENT')
  }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { bindProject, boundTaskFor } from './activity-bindings'
import { addTask, getSnapshot } from './tasks'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'

const task = (id: string, extra: Partial<OrgTask> = {}): OrgTask =>
  ({ id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: '', source: { kind: 'manual' }, ...extra }) as OrgTask
const clk = (taskId: string, start: string, end: string | null): ClockEntry => ({ id: `c-${taskId}-${start}`, taskId, start, end })
const snap = (tasks: OrgTask[], clocks: ClockEntry[] = []): TasksSnapshot => ({
  version: 2,
  tasks,
  clocks,
  workflow: { active: ['TODO', 'DOING'], done: ['DONE', 'CANCELLED'] }
})
const sel = (projectId: string) => ({ kind: 'selena' as const, projectId })

describe('boundTaskFor', () => {
  it('只认 selena 项目;浏览器 / IM / App 一律 null(域名对应几十件事,不绑)', () => {
    const s = snap([task('a', { projectId: 'p1' })])
    expect(boundTaskFor(sel('p1'), s)).toBe('a')
    expect(boundTaskFor({ kind: 'browser', app: 'Chrome', host: 'p1' }, s)).toBeNull()
    expect(boundTaskFor({ kind: 'im', label: '某某 IM' }, s)).toBeNull()
    expect(boundTaskFor({ kind: 'vc' }, s)).toBeNull()
    expect(boundTaskFor({ kind: 'app', app: 'p1' }, s)).toBeNull()
  })
  it('没有绑定这个项目的 ⇒ null', () => {
    expect(boundTaskFor(sel('p2'), snap([task('a', { projectId: 'p1' }), task('b')]))).toBeNull()
  })
  it('回收站里的、已完成的不算;任何一个未完成状态都算', () => {
    const s = snap([
      task('del', { projectId: 'p1', deletedAt: '2026-10-27T00:00:00Z' }),
      task('done', { projectId: 'p1', state: 'DONE' }),
      task('cancel', { projectId: 'p1', state: 'CANCELLED' })
    ])
    expect(boundTaskFor(sel('p1'), s)).toBeNull()
    expect(boundTaskFor(sel('p1'), snap([...s.tasks, task('doing', { projectId: 'p1', state: 'DOING' })]))).toBe('doing')
  })
  it('多条时取最近计过时的那条(看 end/start 的最大值)', () => {
    const tasks = [task('a', { projectId: 'p1' }), task('b', { projectId: 'p1' }), task('c', { projectId: 'p1' })]
    const clocks = [
      clk('a', '2026-10-27T01:00:00Z', '2026-10-27T05:00:00Z'),
      clk('b', '2026-10-27T03:00:00Z', '2026-10-27T04:00:00Z'),
      clk('b', '2026-10-27T02:00:00Z', '2026-10-27T03:00:00Z'),
      clk('other', '2026-10-27T09:00:00Z', '2026-10-27T10:00:00Z')
    ]
    expect(boundTaskFor(sel('p1'), snap(tasks, clocks))).toBe('a')
  })
  it('正在走的钟算最近 —— 不然 inferred 钟挂着时这里会改口,实时开钟在同一个项目里来回切', () => {
    const tasks = [task('a', { projectId: 'p1' }), task('b', { projectId: 'p1' })]
    const clocks = [clk('a', '2026-10-27T01:00:00Z', null), clk('b', '2026-10-27T02:00:00Z', '2026-10-27T03:00:00Z')]
    expect(boundTaskFor(sel('p1'), snap(tasks, clocks))).toBe('a')
  })
  it('都没计过时 ⇒ 第一条', () => {
    expect(boundTaskFor(sel('p1'), snap([task('x'), task('a', { projectId: 'p1' }), task('b', { projectId: 'p1' })]))).toBe('a')
  })
})

describe('bindProject(接真引擎)', () => {
  it('空串 / 找不到的待办 ⇒ false', () => {
    const t = addTask({ title: '绑定靶子' })
    expect(bindProject('', t.id)).toBe(false)
    expect(bindProject('p1', '')).toBe(false)
    expect(bindProject('p1', 'no-such-task')).toBe(false)
  })
  it('回 true 当且仅当 projectId 真的落进了引擎', () => {
    const already = addTask({ title: '早就绑着', projectId: 'p-keep' })
    expect(bindProject('p-keep', already.id)).toBe(true)

    const t = addTask({ title: '新绑' })
    expect(bindProject('p-new', t.id)).toBe(true)
    expect(getSnapshot().tasks.find((x) => x.id === t.id)?.projectId).toBe('p-new')
  })
})
