// @vitest-environment jsdom
//
// **待办的撤销栈(⌃/)**(2026-12-25)。
//
// 钉四件事:① 只还原自己动过的那几个字段,别的字段后来被谁改了都不碰;② 那个字段后来又被改过 ⇒
// 说一句、不硬盖;③ 提示条和 ⌃/ 是同一步的两个入口,撤过的不会再撤一次;④ 最多 20 步,清空就真空。
//
// 主进程用一份假的 `store`:`update` 按 `patchOne` 的口径写(null = 抹掉)。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'

const said: string[] = []
vi.mock('./echo', () => ({ message: (t: string) => said.push(t) }))

let store: OrgTask[] = []
const patch = (id: string, p: Record<string, unknown>): OrgTask | null => {
  const at = store.findIndex((t) => t.id === id && !t.deletedAt)
  if (at < 0) return null
  const next = { ...store[at], ...p } as unknown as Record<string, unknown>
  for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k]
  store = store.with(at, next as unknown as OrgTask)
  return store[at]
}
const api = {
  list: vi.fn(async () => ({ tasks: store })),
  update: vi.fn(async (id: string, p: Record<string, unknown>) => patch(id, p)),
  updateMany: vi.fn(async (ps: { id: string; patch: Record<string, unknown> }[]) => ({
    refused: ps.filter((x) => !patch(x.id, x.patch)).map((x) => x.id)
  })),
  setState: vi.fn(async (id: string, state: string) => patch(id, { state, closedAt: null })),
  complete: vi.fn(async (id: string) => patch(id, { state: 'DONE', closedAt: '2026-01-15T04:00:00.000Z' })),
  remove: vi.fn(async (id: string) => ({ ok: !!patch(id, { deletedAt: 'x' }) })),
  restore: vi.fn(async (id: string) => {
    const t = store.find((x) => x.id === id && x.deletedAt)
    if (t) store = store.map((x) => (x === t ? { ...x, deletedAt: undefined } : x))
    return t ?? null
  })
}
;(window as unknown as { api: unknown }).api = { tasks: api }

const U = await import('./task-undo')

const WF: TaskWorkflow = { active: ['TODO', 'DOING'], done: ['DONE'] }
const task = (id: string, over: Partial<OrgTask> = {}): OrgTask => ({
  id,
  title: `事 ${id}`,
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-01-10T00:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const get = (id: string): OrgTask => store.find((t) => t.id === id)!
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}
const undo = async (): Promise<string | undefined> => {
  const id = U.undoLastTask()
  await settle()
  return id
}

beforeEach(() => {
  U.clearTaskUndo()
  said.length = 0
  store = [task('a', { priority: 'B' }), task('b')]
  vi.clearAllMocks()
})

describe('⌃/ 撤最近一次待办改动', () => {
  it('撤优先级:还原成原来的值,回显撤了什么,交出是哪一条', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    expect(get('a').priority).toBe('A')
    expect(await undo()).toBe('a')
    expect(get('a').priority).toBe('B')
    expect(said).toEqual(['撤销了:「事 a」的优先级'])
  })

  it('原来没填的,撤回去还是没填(送的是 null,不是 undefined)', async () => {
    U.editTask(get('b'), { effortMin: 60 })
    await settle()
    await undo()
    expect(api.update).toHaveBeenLastCalledWith('b', { effortMin: null })
    expect('effortMin' in get('b')).toBe(false)
  })

  it('★ 只还原自己那一个字段:期间别处改的标题留着', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    patch('a', { title: '手机上改的名字' })
    await undo()
    expect(get('a')).toMatchObject({ priority: 'B', title: '手机上改的名字' })
  })

  it('★ 那个字段后来又被改过:不硬盖,说一句', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    patch('a', { priority: 'C' })
    api.update.mockClear()
    await undo()
    expect(api.update).not.toHaveBeenCalled()
    expect(get('a').priority).toBe('C')
    expect(said.at(-1)).toBe('没撤:「事 a」的优先级后来又改过,没动')
  })

  it('一步一步往回退,退完了说一句', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    U.editTask(get('b'), { priority: 'C' })
    await settle()
    expect(await undo()).toBe('b')
    expect(await undo()).toBe('a')
    expect(await undo()).toBeUndefined()
    expect(said.at(-1)).toBe('没有可以撤销的待办改动')
  })

  it('写盘还没回来就按 ⌃/:撤的是这一步,不是再往前那一步', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    api.update.mockImplementationOnce(async (id, p) => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
      return patch(id, p)
    })
    U.editTask(get('b'), { priority: 'C' })
    expect(get('b').priority).toBeUndefined()
    await undo()
    await settle()
    expect(said.at(-1)).toBe('撤销了:「事 b」的优先级')
    expect(get('b').priority).toBeUndefined()
    expect(get('a').priority).toBe('A')
  })

  it('★ 连按两下 ⌃/:后一步等前一步写完再比,不会把它当成「后来又改过」', async () => {
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    U.editTask(get('a'), { priority: 'C' })
    await settle()
    U.undoLastTask()
    U.undoLastTask()
    await settle()
    await settle()
    expect(get('a').priority).toBe('B')
    expect(said).toEqual(['撤销了:「事 a」的优先级', '撤销了:「事 a」的优先级'])
  })

  it('主进程没收(归日历管):这一步不留在栈里,说一声没改成', async () => {
    api.update.mockResolvedValueOnce(null)
    U.editTask(get('a'), { priority: 'A' })
    await settle()
    expect(said.at(-1)).toContain('没改成')
    await undo()
    expect(said.at(-1)).toBe('没有可以撤销的待办改动')
  })

  it('勾掉走 complete;撤回去状态和完成时刻一起还原', async () => {
    U.changeState(get('a'), 'DONE', WF)
    await settle()
    expect(api.complete).toHaveBeenCalledWith('a')
    expect(get('a').closedAt).toBeTruthy()
    await undo()
    expect(get('a').state).toBe('TODO')
    expect(get('a').closedAt).toBeUndefined()
    expect(said.at(-1)).toBe('撤销了:把「事 a」标成完成')
  })

  it('重复待办改日期:主进程顺手重算的规则一起还回去,没动的不送', async () => {
    const rule = { freq: 'monthly', interval: 1, dayOfMonth: 31 } as unknown as OrgTask['recurrence']
    store = [task('r', { recurrence: rule, scheduled: '2026-01-31T01:00:00.000Z' })]
    api.update.mockImplementationOnce(async (id, p) => patch(id, { ...p, recurrence: { ...rule, dayOfMonth: 30 } }))
    U.editTask(get('r'), { scheduled: '2026-01-30T01:00:00.000Z' })
    await settle()
    await undo()
    expect(get('r')).toMatchObject({ scheduled: '2026-01-31T01:00:00.000Z', recurrence: rule })
  })

  it('删除 ⇒ 撤 = 从回收站恢复;恢复 ⇒ 撤 = 放回去', async () => {
    U.trashTask(get('a'))
    await settle()
    expect(get('a').deletedAt).toBeTruthy()
    await undo()
    expect(get('a').deletedAt).toBeUndefined()
    U.trashTask(get('b'))
    await settle()
    U.restoreTask(get('b'))
    await settle()
    expect(get('b').deletedAt).toBeUndefined()
    await undo()
    expect(get('b').deletedAt).toBeTruthy()
  })

  it('一批一起改的:整批一步;其中一条后来动过就只留下那一条,说清楚', async () => {
    const before = [
      { id: 'a', patch: { rank: null } },
      { id: 'b', patch: { rank: null } }
    ]
    patch('a', { rank: 1 })
    patch('b', { rank: 2 })
    U.pushTaskUndo('挪了 2 条', U.undoOfMany({ tasks: store, undo: before } as never))
    patch('b', { rank: 9 })
    await undo()
    expect(get('a').rank).toBeUndefined()
    expect(get('b').rank).toBe(9)
    expect(said.at(-1)).toBe('撤销了 1 条;「事 b」的先后后来又改过,没动')
  })

  it('★ 提示条上撤过的,⌃/ 不再撤一次;反过来提示条也说一句', async () => {
    const run = vi.fn()
    const first = U.pushTaskUndo('归了项目', run)
    first()
    await settle()
    expect(await undo()).toBeUndefined()
    const second = U.pushTaskUndo('挪了一天', run)
    await undo()
    second()
    await settle()
    expect(run).toHaveBeenCalledTimes(2)
    expect(said.at(-1)).toBe('这一步已经撤过了')
  })

  it('撤的时候抛了:说出来', async () => {
    U.pushTaskUndo('挪了一天', () => Promise.reject(new Error('主进程没响应')))
    await undo()
    expect(said.at(-1)).toBe('没撤成:主进程没响应')
  })

  it('最多留 20 步;清空之后一步都没有', async () => {
    const ran: number[] = []
    for (let i = 0; i < 25; i++) U.pushTaskUndo(`第 ${i} 步`, () => void ran.push(i))
    for (let i = 0; i < 25; i++) await undo()
    expect(ran).toEqual(Array.from({ length: 20 }, (_, i) => 24 - i))
    U.pushTaskUndo('x', () => void ran.push(-1))
    U.clearTaskUndo()
    await undo()
    expect(ran).not.toContain(-1)
  })
})
