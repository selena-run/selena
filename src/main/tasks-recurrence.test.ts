// ─────────────────────────────────────────────────────────────────────────────
// 重复待办的锚定日 —— 走**真盘**的往返(B5 / B12 的落盘那一半,2026-11-07)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 引擎那一半(连走多步、三条用户路径)在 src/shared/recurrence.test.ts。这里只管一件事:
// 「每月 31 号」这个原始的日子**活不活得过落盘**。它不在 scheduled 里(2/28 那一次之后
// scheduled 上已经没有 31 了),只能靠规则上的 `anchorDay`;而 `coerceRecurrence` 是白名单,
// 漏登记的话写盘那一刻一切正常、重启读回来就没了 —— B17(`createdAt` 漏进 tab 白名单)是同一个洞。
//
// 所以这里**不 mock fs、不 mock tasks**:临时 userData 上真写 tasks.json,「重启」= 刷盘 +
// 扔掉整份模块状态 + 从盘上重读。手机那两条 op 也走真的 `runRemoteOp`,因为手机发来的重复
// 规则是**拍平**的(`TasksSetRecurrenceArg` 里没有锚点),整条替换时最容易把锚点冲掉。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { OrgTask } from '../shared/tasks'

const ud = vi.hoisted(() => ({ dir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => ud.dir },
  BrowserWindow: { getAllWindows: () => [] } // 没有窗口 → 广播是空操作
}))

type TasksMod = typeof import('./tasks')
type StoreMod = typeof import('./store-file')
type OpsMod = typeof import('./phone-ops')
let tasks: TasksMod
let store: StoreMod
let ops: OpsMod

/** 起一份全新的模块状态(同一次 resetModules 里取,phone-ops 动态 import 到的就是这份 tasks)。 */
async function boot(): Promise<void> {
  vi.resetModules()
  tasks = await import('./tasks')
  store = await import('./store-file')
  ops = await import('./phone-ops')
}
/** 「重启」:去抖中的写刷下去 → 扔掉内存快照 → 从盘上重读。 */
async function restart(): Promise<void> {
  store.flushAllStores()
  tasks.stopWatchingTasksFile()
  await boot()
}
const onDisk = (): OrgTask[] => (JSON.parse(readFileSync(join(ud.dir, 'tasks.json'), 'utf8')) as { tasks: OrgTask[] }).tasks
const local = (y: number, mo: number, d: number, h = 9, mi = 0): string => new Date(y, mo - 1, d, h, mi).toISOString()
const ymd = (iso: string | undefined): string => {
  const d = new Date(iso ?? NaN)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
/** 在 `at` 那一刻点「完成」。 */
const completeAt = (id: string, at: string): OrgTask => {
  vi.setSystemTime(new Date(at))
  const t = tasks.completeTask(id)
  if (!t) throw new Error(`completeTask(${id}) 回了 null`)
  return t
}
const now = (at: string): void => {
  vi.setSystemTime(new Date(at))
}

beforeEach(async () => {
  ud.dir = mkdtempSync(join(realpathSync(tmpdir()), 'selena-recur-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  await boot()
})
afterEach(() => {
  tasks.stopWatchingTasksFile()
  vi.useRealTimers()
  rmSync(ud.dir, { recursive: true, force: true })
})

describe('重复待办的锚定日:落盘往返', () => {
  it('每月 31 号:完成 → 重启 → 完成 → 重启 → 完成,回得到 31 号(锚点活过 coerce 白名单)', async () => {
    now(local(2026, 1, 20, 8))
    const { id } = tasks.addTask({ title: '交房租', scheduled: local(2026, 1, 31), recurrence: { every: 1, unit: 'month', from: 'scheduled' } })
    expect(ymd(completeAt(id, local(2026, 1, 31, 10)).scheduled)).toBe('2026-02-28 09:00')
    await restart()
    // 盘上那份就是证据:scheduled 已经是 28 了,「31」只剩规则上这一处。
    expect(onDisk()[0]?.recurrence?.anchorDay).toBe(31)
    expect(tasks.getSnapshot().tasks[0]?.recurrence?.anchorDay).toBe(31)
    expect(ymd(completeAt(id, local(2026, 2, 28, 10)).scheduled)).toBe('2026-03-31 09:00')
    await restart()
    expect(ymd(completeAt(id, local(2026, 3, 31, 10)).scheduled)).toBe('2026-04-30 09:00')
  })

  it('老版本落盘的(规则上没有锚点):第一次推进时从当前 scheduled 补上,重启后照样回到 31 号', async () => {
    store.flushAllStores()
    tasks.stopWatchingTasksFile()
    writeFileSync(
      join(ud.dir, 'tasks.json'),
      JSON.stringify({
        version: 2,
        workflow: { active: ['TODO'], done: ['DONE', 'CANCELLED'] },
        tasks: [
          {
            id: 't-old',
            title: '交房租',
            state: 'TODO',
            tags: [],
            recurrence: { every: 1, unit: 'month', from: 'scheduled' },
            createdAt: local(2025, 12, 1),
            source: { kind: 'manual' },
            scheduled: local(2026, 1, 31),
            deadline: local(2026, 1, 31, 18)
          }
        ],
        clocks: []
      })
    )
    await boot()
    const first = completeAt('t-old', local(2026, 1, 31, 10))
    expect(ymd(first.scheduled)).toBe('2026-02-28 09:00')
    expect(ymd(first.deadline)).toBe('2026-02-28 18:00')
    await restart()
    expect(onDisk()[0]?.recurrence).toEqual({ every: 1, unit: 'month', from: 'scheduled', anchorDay: 31 })
    const second = completeAt('t-old', local(2026, 2, 28, 10))
    expect(ymd(second.scheduled)).toBe('2026-03-31 09:00')
    expect(ymd(second.deadline)).toBe('2026-03-31 18:00')
  })

  it('按年 2/29:每完成一次都重启一次,平年 2/28、2032 回到 2/29', async () => {
    now(local(2028, 2, 1))
    const { id } = tasks.addTask({ title: '续费', scheduled: local(2028, 2, 29), recurrence: { every: 1, unit: 'year', from: 'scheduled' } })
    const seen: string[] = []
    for (const at of [local(2028, 2, 29, 10), local(2029, 2, 28, 10), local(2030, 2, 28, 10), local(2031, 2, 28, 10)]) {
      seen.push(ymd(completeAt(id, at).scheduled))
      await restart()
    }
    expect(seen).toEqual(['2029-02-28 09:00', '2030-02-28 09:00', '2031-02-28 09:00', '2032-02-29 09:00'])
  })

  it('手机改重复(拍平的入参、不带锚点):整条替换不会把锚点冲掉', async () => {
    now(local(2026, 1, 20, 8))
    const { id } = tasks.addTask({ title: '交房租', scheduled: local(2026, 1, 31), recurrence: { every: 1, unit: 'month', from: 'scheduled' } })
    completeAt(id, local(2026, 1, 31, 10)) // → 2/28,锚点 31
    // 这正是 iOS `TasksModel.setRecurrence` 发来的形状:只有 every/unit/from(/catchUp/weekdays)。
    const t = (await ops.runRemoteOp('tasks.set-recurrence', { id, every: 2, unit: 'month', from: 'scheduled' })) as OrgTask
    expect(t.recurrence).toEqual({ every: 2, unit: 'month', from: 'scheduled', anchorDay: 31 })
    await restart()
    expect(ymd(completeAt(id, local(2026, 2, 28, 10)).scheduled)).toBe('2026-04-30 09:00')
  })

  it('只改时刻(还在钳过的 2/28 上)锚点照旧;改到别的日子,锚点跟着改', async () => {
    now(local(2026, 1, 20, 8))
    const { id } = tasks.addTask({ title: '交房租', scheduled: local(2026, 1, 31), recurrence: { every: 1, unit: 'month', from: 'scheduled' } })
    completeAt(id, local(2026, 1, 31, 10)) // → 2/28 09:00
    // 手机「改时间」:同一天挪到 14:00 —— 2/28 仍是「31 号钳到月末」解释得通的那天。
    await ops.runRemoteOp('tasks.reschedule', { id, scheduled: local(2026, 2, 28, 14) })
    expect(tasks.getSnapshot().tasks[0]?.recurrence?.anchorDay).toBe(31)
    await restart()
    expect(ymd(completeAt(id, local(2026, 2, 28, 15)).scheduled)).toBe('2026-03-31 14:00')
    // 人把它挪到 4/15:以后就是每月 15 号。
    tasks.updateTask(id, { scheduled: local(2026, 4, 15, 14) })
    expect(tasks.getSnapshot().tasks[0]?.recurrence?.anchorDay).toBe(15)
    await restart()
    expect(ymd(completeAt(id, local(2026, 4, 15, 15)).scheduled)).toBe('2026-05-15 14:00')
  })

  it('天 / 周 / 从完成日算的规则:落盘里不出现锚点', async () => {
    now(local(2026, 1, 20, 8))
    const rules = [
      { every: 2, unit: 'day', from: 'scheduled' },
      { every: 1, unit: 'week', from: 'scheduled', weekdays: [1, 3] },
      { every: 1, unit: 'month', from: 'completion' }
    ]
    const ids = rules.map((recurrence, i) => tasks.addTask({ title: `r${i}`, scheduled: local(2026, 1, 31), recurrence }).id)
    for (const id of ids) completeAt(id, local(2026, 1, 31, 10))
    await restart()
    expect(onDisk().map((t) => t.recurrence)).toEqual(rules)
  })
})
