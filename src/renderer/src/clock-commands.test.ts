// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { currentMessage, resetEcho } from './echo'
import type { HelmSession } from './helm'
import type { ClockEntry, OrgTask, TasksSnapshot } from '../../shared/tasks'

const clockIn = vi.fn<(id: string) => Promise<unknown>>()
const clockOut = vi.fn<(id: string) => Promise<unknown>>()
const undo = vi.fn<(u: unknown) => Promise<{ ok: boolean; failed: string[] }>>()
Object.assign(window, { api: { platform: 'darwin', tasks: { clockIn, clockOut }, activity: { undo } } })
const openHelm = vi.fn<(o: HelmSession) => Promise<boolean>>(async () => true)
/** 待办里光标说的是哪一条(真的那份怎么认,在 task-commands.test.tsx)。 */
let atHand: string | undefined
vi.mock('./task-commands', async (orig) => ({ ...(await orig<object>()), taskAtHand: () => atHand }))
vi.mock('./helm', async (orig) => ({ ...(await orig<object>()), openHelm }))
const { clockCancelCommand, clockInCommand, clockTargets } = await import('./clock-commands')

const task = (id: string, over: Partial<OrgTask> = {}): OrgTask => ({ id, title: `事 ${id}`, state: 'TODO', tags: [], createdAt: '', updatedAt: '', ...over }) as OrgTask
const clock = (id: string, taskId: string, start: string, end: string | null = start): ClockEntry => ({ id, taskId, start, end })
const NOW = Date.parse('2026-12-26T10:00:00Z')
const snap = (tasks: OrgTask[], clocks: ClockEntry[] = []): TasksSnapshot =>
  ({ version: 1, tasks, clocks, workflow: { active: ['TODO', 'DOING'], done: ['DONE'] } }) as TasksSnapshot
const said = (): string => currentMessage()

beforeEach(() => {
  resetEcho()
  vi.clearAllMocks()
  atHand = undefined
})

describe('列哪几条', () => {
  it('★ 做完的、在回收站里的不列;最近计过时的在最前,其余按离现在多近', () => {
    const s = snap(
      [
        task('远', { scheduled: '2027-01-20T10:00:00Z' }),
        task('没排'),
        task('近', { scheduled: '2026-12-26T09:00:00Z' }),
        task('昨天计过'),
        task('刚计过'),
        task('做完', { state: 'DONE' }),
        task('扔了', { deletedAt: '2026-12-01T00:00:00Z' })
      ],
      [clock('1', '昨天计过', '2026-12-25T08:00:00Z'), clock('2', '刚计过', '2026-12-26T08:00:00Z'), clock('3', '做完', '2026-12-26T09:00:00Z')]
    )
    expect(clockTargets(s, NOW).map((t) => t.id)).toEqual(['刚计过', '昨天计过', '近', '远', '没排'])
  })
})

describe('开始计时', () => {
  const pick = (id: string): void => {
    const src = openHelm.mock.lastCall![0].sources[0]
    const row = (src.candidates('') as { items?: OrgTask[] } | OrgTask[])
    const rows = Array.isArray(row) ? row : (row.items ?? [])
    src.actions[0].run([rows.find((r) => (r as OrgTask).id === id)!] as never)
  }

  it('光标说的是一条待办:就是它,不问;会停掉上一条的话说清楚', async () => {
    atHand = 'b'
    clockIn.mockResolvedValue(clock('c', 'b', '2026-12-26T10:00:00Z', null))
    clockInCommand(() => snap([task('a'), task('b')], [clock('c0', 'a', '2026-12-26T09:00:00Z', null)]))
    await vi.waitFor(() => expect(said()).toBe('停了「事 a」,开始给「事 b」计时'))
    expect(clockIn).toHaveBeenCalledWith('b')
    expect(openHelm).not.toHaveBeenCalled()
  })

  it('光标不在待办上:列出来挑一条', async () => {
    clockIn.mockResolvedValue(clock('c', 'a', '2026-12-26T10:00:00Z', null))
    clockInCommand(() => snap([task('a'), task('b')]))
    expect(clockIn).not.toHaveBeenCalled()
    pick('a')
    await vi.waitFor(() => expect(said()).toBe('开始给「事 a」计时'))
  })

  it('★ 已经在给它计时、开不成、一条能挑的都没有:都说一句', async () => {
    atHand = 'b'
    clockInCommand(() => snap([task('b')], [clock('c0', 'b', '2026-12-26T09:00:00Z', null)]))
    expect(said()).toBe('「事 b」已经在计时了')
    expect(clockIn).not.toHaveBeenCalled()
    clockIn.mockResolvedValue(null)
    clockInCommand(() => snap([task('b')]))
    await vi.waitFor(() => expect(said()).toContain('没开成'))
    clockIn.mockRejectedValue(new Error('x'))
    resetEcho()
    clockInCommand(() => snap([task('b')]))
    await vi.waitFor(() => expect(said()).toContain('没开成'))
    atHand = undefined
    clockInCommand(() => snap([task('b', { state: 'DONE' })]))
    expect(said()).toContain('没有还开着的待办')
  })
})

describe('取消这次计时', () => {
  const running = snap([task('a')], [clock('c9', 'a', '2026-12-26T09:00:00Z', null)])

  it('没在计时:说一句,不问', async () => {
    const ask = vi.fn(async () => true)
    await clockCancelCommand(snap([task('a')]), ask)
    expect(said()).toBe('现在没有在计时')
    expect(ask).not.toHaveBeenCalled()
  })

  it('★ 先问;说不就接着计', async () => {
    await clockCancelCommand(running, async () => false)
    expect(clockOut).not.toHaveBeenCalled()
  })

  it('★ 停表再删掉这一段;没删成说清表已经停了', async () => {
    clockOut.mockResolvedValue(clock('c9', 'a', '2026-12-26T10:00:00Z'))
    undo.mockResolvedValue({ ok: true, failed: [] })
    await clockCancelCommand(running, async () => true)
    expect(undo).toHaveBeenCalledWith({ removeClocks: ['c9'] })
    expect(said()).toBe('取消了「事 a」这段计时,没留记录')
    undo.mockRejectedValue(new Error('写不进去'))
    await clockCancelCommand(running, async () => true)
    expect(said()).toContain('没取消成')
    expect(said()).toContain('计时已经停了')
    clockOut.mockRejectedValue(new Error('x'))
    await clockCancelCommand(running, async () => true)
    expect(said()).toContain('没停下来')
  })
})
