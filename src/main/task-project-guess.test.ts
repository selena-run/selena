import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClockEntry, OrgTask } from '../shared/tasks'
import type { TaskProject } from '../shared/task-sched'

// 主进程那一层:一趟判下来存什么、问不问模型、问失败怎么办;他点「是 / 不是」之后写了什么。
// 落盘走真的临时目录;待办库 / 排期偏好用内存桩(它们有自己的测试)。

const h = vi.hoisted(() => ({
  userData: '',
  tasks: [] as OrgTask[],
  clocks: [] as ClockEntry[],
  projects: [] as { tag: string; color: string }[],
  byTitle: {} as Record<string, string>,
  updates: [] as { id: string; patch: Record<string, unknown> }[],
  noted: [] as string[],
  pushed: [] as unknown[]
}))
vi.mock('electron', () => ({ app: { getPath: () => h.userData } }))
vi.mock('./tasks', () => ({
  getSnapshot: () => ({ tasks: h.tasks, clocks: h.clocks, workflow: { active: ['TODO'], done: ['DONE'] } }),
  onTasksChanged: () => () => undefined,
  updateTask: (id: string, patch: Record<string, unknown>) => {
    const t = h.tasks.find((x) => x.id === id)
    if (!t) return null
    h.updates.push({ id, patch })
    Object.assign(t, patch)
    return t
  }
}))
vi.mock('./task-sched-prefs', () => ({
  getSchedPrefs: () => ({ projects: h.projects, byTitle: h.byTitle, workSpans: [], pcolEm: 8 }),
  noteProjectForTitle: (t: OrgTask) => h.noted.push(t.title)
}))
vi.mock('./fanout', () => ({ broadcast: (_ch: string, payload: unknown) => h.pushed.push(payload) }))
vi.mock('./store', () => ({ taskAutoTagEnabled: () => true }))
vi.mock('./projects', () => ({ listProjects: () => ({ projects: [] }) }))
vi.mock('./harness-store', () => ({ isRemoteHarness: () => false }))
vi.mock('./activity-timeline', () => ({ readDay: () => [] }))
vi.mock('./activity-sampler', () => ({ KEEP_DAYS: 30, minuteKey: (ms: number) => new Date(ms).toISOString().slice(0, 16) }))
vi.mock('./ask-once', () => ({ askOnce: async () => '{}' }))
vi.mock('./model-config', () => ({ modelUnconfiguredWarning: () => null }))

import { _resetProjectGuessForTest, decideProjectGuesses, projectGuesses, sweepProjectGuesses } from './task-project-guess'

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const P = (tag: string): TaskProject => ({ tag, color: '#888' })
const task = (over: Partial<OrgTask> & { id: string; title: string }): OrgTask => ({
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  source: { kind: 'manual' },
  ...over
})
const cal = (over: Partial<OrgTask> & { id: string; title: string }): OrgTask => task({ source: { kind: 'feishu-calendar' }, mirror: MEETING_MIRROR, ...over } as OrgTask)

const NOW = Date.parse('2026-11-18T08:00:00.000Z')
const deps = (ask: (p: string) => Promise<string | null>, now = NOW) => ({
  repos: () => [],
  overlap: () => new Map(),
  ask,
  now: () => now
})
const stored = (): Record<string, { guess?: { tag: string; maybe?: true }; rejected?: string[] }> =>
  JSON.parse(readFileSync(join(h.userData, 'task-project-guess.json'), 'utf8'))

beforeEach(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'selena-pguess-'))
  h.tasks = []
  h.clocks = []
  h.projects = [P('多云'), P('故障定位')]
  h.byTitle = {}
  h.updates = []
  h.noted = []
  h.pushed = []
  _resetProjectGuessForTest()
})
afterEach(() => {
  rmSync(h.userData, { recursive: true, force: true })
})

describe('sweepProjectGuesses', () => {
  it('名字能定的本地定,不问模型;剩下的一次问完,按别名回填', async () => {
    h.tasks = [cal({ id: 'a', title: '多云站会' }), task({ id: 'b', title: '多活评审' }), task({ id: 'c', title: '填写周报' })]
    const asked: string[] = []
    const r = await sweepProjectGuesses(
      deps(async (p) => {
        asked.push(p)
        return '{"T1":{"p":"P1","c":"低","why":"多活属多云"},"T2":null}'
      })
    )
    expect(r).toEqual({ guessed: 2, more: false })
    expect(asked).toHaveLength(1)
    expect(asked[0]).not.toContain('多云站会') // 本地定了的不进 prompt
    expect(projectGuesses()).toEqual({
      a: { tag: '多云', by: 'name', why: '写着「多云」' },
      b: { tag: '多云', by: 'model', why: '多活属多云', maybe: true }
    })
    // 判过没猜出来的也落一条(不然每改一次待办都要再问一遍)
    expect(Object.keys(stored())).toHaveLength(3)
    // 第二趟:全判过了,不问
    const again = vi.fn(async () => '{}')
    await sweepProjectGuesses(deps(again))
    expect(again).not.toHaveBeenCalled()
  })

  it('模型没问成 ⇒ 不记「判过」,十分钟内不再问,过了再问', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    const fail = vi.fn(async () => null)
    await sweepProjectGuesses(deps(fail))
    expect(fail).toHaveBeenCalledTimes(1)
    expect(stored()).toEqual({})
    await sweepProjectGuesses(deps(fail, NOW + 5 * 60_000))
    expect(fail).toHaveBeenCalledTimes(1)
    const ok = vi.fn(async () => '{"T1":{"p":"P1","c":"高"}}')
    await sweepProjectGuesses(deps(ok, NOW + 11 * 60_000))
    expect(ok).toHaveBeenCalledTimes(1)
    expect(projectGuesses().b?.tag).toBe('多云')
  })

  it('没有项目标签 ⇒ 什么都不做', async () => {
    h.projects = []
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    const ask = vi.fn(async () => '{}')
    expect(await sweepProjectGuesses(deps(ask))).toEqual({ guessed: 0, more: false })
    expect(ask).not.toHaveBeenCalled()
  })

  it('一次只问 15 组,多的标 more(触发器据此接着判)', async () => {
    h.tasks = Array.from({ length: 17 }, (_, i) => task({ id: `t${i}`, title: `杂事 ${i}` }))
    const ask = vi.fn(async () => '{}')
    expect((await sweepProjectGuesses(deps(ask))).more).toBe(true)
    expect((await sweepProjectGuesses(deps(ask))).more).toBe(false)
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('待办删光了的组键不留在文件里', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P1"}}'))
    h.tasks = [task({ id: 'c', title: '另一件' })]
    await sweepProjectGuesses(deps(async () => '{}'))
    expect(Object.keys(stored())).toEqual(['t:另一件'])
  })
})

describe('decideProjectGuesses', () => {
  it('「是」⇒ 同名会议整组写上项目标签,并记同名继承;猜测清掉', async () => {
    h.tasks = [cal({ id: 'a', title: 'Q4 攻坚' }), cal({ id: 'b', title: 'Q4 攻坚' }), task({ id: 'x', title: '别的' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P2","c":"高"},"T2":null}'))
    expect(Object.keys(projectGuesses()).sort()).toEqual(['a', 'b'])
    const r = decideProjectGuesses([{ taskId: 'a', accept: true }])
    expect(r).toEqual({ applied: 1, failed: [] })
    expect(h.updates.map((u) => [u.id, u.patch['userTags']])).toEqual([
      ['a', ['故障定位']],
      ['b', ['故障定位']]
    ])
    expect(h.noted).toEqual(['Q4 攻坚'])
    expect(projectGuesses()).toEqual({})
  })

  it('「不是」⇒ 记进这组的 rejected,不写待办;项目表变了重判也不再给这个', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P1"}}'))
    decideProjectGuesses([{ taskId: 'b', accept: false }])
    expect(h.updates).toEqual([])
    expect(stored()['t:多活评审']).toMatchObject({ rejected: ['多云'] })
    expect(projectGuesses()).toEqual({})
    // 加一个项目 ⇒ 签名变了 ⇒ 重判;模型还是回「多云」⇒ 丢掉;prompt 里告诉了模型
    h.projects = [...h.projects, P('基础运维')]
    let prompt = ''
    await sweepProjectGuesses(
      deps(async (p) => {
        prompt = p
        return '{"T1":{"p":"P1","c":"高"}}'
      })
    )
    expect(prompt).toContain('他说过不属于:「多云」')
    expect(projectGuesses()).toEqual({})
  })

  it('「是」但改成了别的项目 ⇒ 写他选的,猜的那个记进 rejected;同名继承照记', async () => {
    h.tasks = [cal({ id: 'a', title: 'Q4 攻坚' }), cal({ id: 'b', title: 'Q4 攻坚' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P2","c":"低"}}'))
    expect(projectGuesses().a?.tag).toBe('故障定位')
    const r = decideProjectGuesses([{ taskId: 'a', accept: true, tag: '多云' }])
    expect(r).toEqual({ applied: 1, failed: [] })
    expect(h.updates.map((u) => [u.id, u.patch['userTags']])).toEqual([
      ['a', ['多云']],
      ['b', ['多云']]
    ])
    expect(h.noted).toEqual(['Q4 攻坚'])
    expect(stored()['cal:Q4 攻坚']).toMatchObject({ rejected: ['故障定位'] })
    expect(stored()['cal:Q4 攻坚']).not.toHaveProperty('guess')
  })

  it('改成的项目不在项目表里 ⇒ 报失败,什么都不写,猜测还在', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P1"}}'))
    const r = decideProjectGuesses([{ taskId: 'b', accept: true, tag: '没这个' }])
    expect(r.applied).toBe(0)
    expect(r.failed).toEqual([{ taskId: 'b', reason: '项目「没这个」不在了' }])
    expect(h.updates).toEqual([])
    expect(projectGuesses().b?.tag).toBe('多云')
  })

  it('改的和猜的一样 ⇒ 等同直接「是」,不记 rejected', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P1"}}'))
    decideProjectGuesses([{ taskId: 'b', accept: true, tag: '多云' }])
    expect(h.updates.map((u) => u.patch['userTags'])).toEqual([['多云']])
    expect(stored()['t:多活评审']).not.toHaveProperty('rejected')
  })

  it('不认识的 id / 没有猜测的 ⇒ 逐条报失败,别的照做', async () => {
    h.tasks = [task({ id: 'b', title: '多活评审' }), task({ id: 'c', title: '填写周报' })]
    await sweepProjectGuesses(deps(async () => '{"T1":{"p":"P1"},"T2":null}'))
    const r = decideProjectGuesses([
      { taskId: 'nope', accept: true },
      { taskId: 'c', accept: true },
      { taskId: 'b', accept: true },
      'junk'
    ])
    expect(r.applied).toBe(1)
    expect(r.failed.map((f) => f.taskId)).toEqual(['nope', 'c', ''])
    expect(h.updates.map((u) => u.id)).toEqual(['b'])
  })

  it('入参不是数组 ⇒ 什么都不做,不抛', () => {
    expect(decideProjectGuesses({ taskId: 'a' })).toEqual({ applied: 0, failed: [] })
  })
})
