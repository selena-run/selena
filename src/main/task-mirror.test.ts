// 镜像待办的核心那一半,用真的 tasks 引擎跑(锁字段、自动删除拦备注/计时都在引擎里,桩出来就测不到)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => {
    throw new Error('ENOENT')
  }
}))
vi.mock('electron', () => ({ app: { getPath: () => '/tmp/selena-test' }, BrowserWindow: { getAllWindows: () => [] } }))
const notices: Array<{ key: string; title: string }> = []
vi.mock('./notify-event', () => ({ notifyEvent: (n: { key: string; title: string }) => notices.push(n) }))

import { addTask, clockIn, clockOut, completeTask, getSnapshot, importTasks, removeTask, removeTaskPermanently, setTaskState, updateTask } from './tasks'
import { mirrorTaskId, registerMirrorTagDeriver, setMirrorTags, syncMirror, type MirrorBatch, type MirrorDeriveInput } from './task-mirror'

const D = (day: number, h = 10): string => new Date(Date.UTC(2026, 11, day, h)).toISOString()
const WIN = { from: Date.parse(D(20, 0)), to: Date.parse(D(22, 23)) }
const batch = (items: MirrorBatch['items'], extra: Partial<MirrorBatch> = {}): MirrorBatch => ({
  kind: 'acme-cal',
  look: { label: 'Acme 日历', glyph: 'calendar', tone: 'info' },
  mirror: { event: true, noun: '会议', ownerName: 'Acme' },
  items,
  window: WIN,
  ...extra
})

beforeEach(() => {
  clockOut()
  for (const t of getSnapshot().tasks) {
    removeTask(t.id)
    removeTaskPermanently(t.id)
  }
  notices.length = 0
})

describe('syncMirror', () => {
  it('盖上来源和镜像标记;被镜像的字段本地改不动,外部改了下一次同步跟着变', () => {
    expect(syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), notes: '人写的' }]))).toEqual({ added: 1, updated: 0, removed: 0, kept: 0 })
    const id = mirrorTaskId('acme-cal', 'e1')
    const t = getSnapshot().tasks.find((x) => x.id === id)!
    expect(t.source).toMatchObject({ kind: 'acme-cal', externalId: 'e1', label: 'Acme 日历', glyph: 'calendar' })
    expect(t.mirror).toEqual({ event: true, noun: '会议', ownerName: 'Acme' })
    expect(updateTask(id, { title: '我改的' })).toBeNull()
    syncMirror(batch([{ externalId: 'e1', title: '周会(改期)', scheduled: D(22), notes: '第二次的备注不该覆盖' }]))
    const t2 = getSnapshot().tasks.find((x) => x.id === id)!
    expect([t2.title, t2.scheduled, t2.notes]).toEqual(['周会(改期)', D(22), '人写的'])
  })

  it('窗口里消失的:干净的删,有备注的留着标成已取消并说一次;窗口外、别的 kind 不碰;不给窗口不撤', () => {
    syncMirror(batch([
      { externalId: 'gone', title: '取消的会', scheduled: D(21) },
      { externalId: 'noted', title: '有备注', scheduled: D(21), notes: '我的笔记' },
      { externalId: 'later', title: '窗口外', scheduled: D(25) }
    ]))
    syncMirror(batch([{ externalId: 'x', title: '别家的', scheduled: D(21) }], { kind: 'other-cal' }))
    // 不给窗口:只增改,什么都不撤。
    expect(syncMirror(batch([], { window: undefined })).removed).toBe(0)
    expect(getSnapshot().tasks).toHaveLength(4)

    const r = syncMirror(batch([]))
    expect(r).toMatchObject({ removed: 1, kept: 1 })
    const ids = getSnapshot().tasks.map((t) => t.id)
    expect(ids).not.toContain(mirrorTaskId('acme-cal', 'gone'))
    expect(ids).toContain(mirrorTaskId('acme-cal', 'later'))
    expect(ids).toContain(mirrorTaskId('other-cal', 'x'))
    const kept = getSnapshot().tasks.find((t) => t.id === mirrorTaskId('acme-cal', 'noted'))!
    expect(getSnapshot().workflow.done).toContain(kept.state)
    expect(notices.map((n) => n.title)).toEqual(['会议没了,你写的备注我留着:「有备注」'])
    syncMirror(batch([]))
    expect(notices).toHaveLength(1)
  })

  it('正在计时的这一跳不动,收了钟才撤(计过时 ⇒ 留着)', () => {
    syncMirror(batch([{ externalId: 'live', title: '开着的会', scheduled: D(21) }]))
    const id = mirrorTaskId('acme-cal', 'live')
    clockIn(id)
    expect(syncMirror(batch([]))).toMatchObject({ removed: 0, kept: 0 })
    clockOut()
    expect(syncMirror(batch([]))).toMatchObject({ removed: 0, kept: 1 })
  })
  it('只碰 imp:<kind>: 这一片:同 kind 但不是同步建的待办(手动 / 别的路径落的)不撤', () => {
    const own = addTask({ title: '我自己建的', scheduled: D(21), source: { kind: 'acme-cal' } })
    expect(own.source.kind).toBe('acme-cal')
    expect(own.id.startsWith('imp:')).toBe(false)
    expect(syncMirror(batch([])).removed).toBe(0)
    expect(getSnapshot().tasks.map((t) => t.id)).toContain(own.id)
  })
})

// 现场(2026-12-24):21 号 10:00–10:30 的会开着时被改到 22 号,而同步半小时一次 —— 自动完成赶在同步前按旧时间
// 把它划掉,之后同步只换时间不动状态,于是改期后的那一场看板上没有、会前提醒也跳过。
describe('已完成的会改期', () => {
  const at = (iso: string): void => void vi.setSystemTime(new Date(iso))
  const half = (day: number, h = 10): string => new Date(Date.parse(D(day, h)) + 30 * 60_000).toISOString()
  const sync = (scheduled: string, scheduledEnd: string, extra: Partial<MirrorBatch> = {}): unknown =>
    syncMirror(batch([{ externalId: 'e1', title: '过方案', scheduled, scheduledEnd }], extra))
  const id = mirrorTaskId('acme-cal', 'e1')
  const get = () => getSnapshot().tasks.find((t) => t.id === id)!

  beforeEach(() => {
    // 只假 Date:引擎落盘用的定时器照常走。
    vi.useFakeTimers({ toFake: ['Date'] })
    at(D(21, 9))
    sync(D(21), half(21))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('★ 自动完成赶在同步前面:改到还没开的时间 ⇒ 重新打开,已经计的时留着', () => {
    at(D(21))
    clockIn(id, { origin: 'meeting' })
    at(half(21))
    completeTask(id)
    expect(get().state).toBe('DONE')
    sync(D(22), half(22))
    expect(get()).toMatchObject({ state: 'TODO', scheduled: D(22), scheduledEnd: half(22) })
    expect(get().closedAt).toBeUndefined()
    expect(getSnapshot().clocks.filter((c) => c.taskId === id)).toMatchObject([{ start: D(21), end: half(21) }])
  })

  it('时间没变(同一时刻换种写法也算没变)⇒ 提前勾掉的不会被下一次同步打开', () => {
    completeTask(id)
    const closedAt = get().closedAt
    sync(D(21), half(21))
    sync('2026-12-21T18:00:00+08:00', half(21))
    expect(get()).toMatchObject({ state: 'DONE', closedAt })
  })

  it('改到的时间也已经过去了 ⇒ 不打开', () => {
    at(D(21, 15))
    completeTask(id)
    sync(D(21, 12), half(21, 12))
    expect(get()).toMatchObject({ state: 'DONE', scheduled: D(21, 12) })
  })

  it('改到的那一场正在开 ⇒ 打开', () => {
    completeTask(id)
    at(new Date(Date.parse(D(21, 12)) + 5 * 60_000).toISOString())
    sync(D(21, 12), half(21, 12))
    expect(get().state).toBe('TODO')
  })

  it('标成已取消的不打开', () => {
    setTaskState(id, 'CANCELLED')
    sync(D(22), half(22))
    expect(get()).toMatchObject({ state: 'CANCELLED', scheduled: D(22) })
  })

  it('不是日程的镜像不打开(完没完成不由时间说了算)', () => {
    const mirror = { noun: '工单', ownerName: 'Acme' }
    sync(D(21), half(21), { mirror })
    completeTask(id)
    sync(D(22), half(22), { mirror })
    expect(get()).toMatchObject({ state: 'DONE', scheduled: D(22) })
  })

  it('回收站里的不碰', () => {
    completeTask(id)
    removeTask(id)
    sync(D(22), half(22))
    expect(get().state).toBe('DONE')
    expect(get().deletedAt).toBeTruthy()
  })
})

describe('旧数据补镜像标记', () => {
  it('★ 同步时把这个 kind 下不在这批里的旧条目补上 mirror / 外观;手动建的同 kind、别的 kind 不碰', () => {
    // 插件化 1b 之前落盘的形状:imp:<kind>: 的 id、没有 mirror、来源没有自描述。早就过去的会,这批里没有它。
    importTasks([{ source: { kind: 'acme-cal', externalId: 'old' }, title: '上个月的会', scheduled: D(1) }])
    importTasks([{ source: { kind: 'other-cal', externalId: 'o' }, title: '别家的' }])
    const hand = addTask({ title: '我自己建的', source: { kind: 'acme-cal' } })
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21) }]))
    const old = getSnapshot().tasks.find((t) => t.id === mirrorTaskId('acme-cal', 'old'))!
    expect(old.mirror).toEqual({ event: true, noun: '会议', ownerName: 'Acme' })
    expect(old.source).toMatchObject({ label: 'Acme 日历', glyph: 'calendar', tone: 'info' })
    expect(updateTask(old.id, { scheduled: D(2) })).toBeNull() // 补上之后时间就锁住了
    expect(getSnapshot().tasks.find((t) => t.id === hand.id)!.mirror).toBeUndefined()
    expect(getSnapshot().tasks.find((t) => t.id === mirrorTaskId('other-cal', 'o'))!.mirror).toBeUndefined()
  })
})

describe('镜像派生标签', () => {
  it('★ 落库前问派生器,标签并进条目自己的(去重);下一次不派生了就跟着掉', () => {
    let on = true
    const seen: MirrorDeriveInput[] = []
    const off = registerMirrorTagDeriver('t', (it) => {
      seen.push(it)
      return on && it.externalId === 'e1' ? ['已签到', '会议'] : []
    })
    try {
      syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), tags: ['会议'] }, { externalId: 'e2', title: '站会', scheduled: D(21) }]))
      const tagsOf = (ext: string) => getSnapshot().tasks.find((x) => x.id === mirrorTaskId('acme-cal', ext))!.tags
      expect(tagsOf('e1')).toEqual(['会议', '已签到'])
      expect(tagsOf('e2')).toEqual([])
      expect(seen[0]).toEqual({ kind: 'acme-cal', externalId: 'e1', mirror: { event: true, noun: '会议', ownerName: 'Acme' }, scheduled: D(21) })
      on = false
      syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), tags: ['会议'] }]))
      expect(tagsOf('e1')).toEqual(['会议'])
    } finally {
      off()
    }
  })

  it('派生器抛错 / 回非字符串:跳过,不挡同步;注销后不再问', () => {
    const offBad = registerMirrorTagDeriver('bad', () => {
      throw new Error('坏了')
    })
    const offOdd = registerMirrorTagDeriver('odd', () => [7, '', 'ok'] as unknown as string[])
    try {
      expect(syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21) }])).added).toBe(1)
      expect(getSnapshot().tasks.find((x) => x.id === mirrorTaskId('acme-cal', 'e1'))!.tags).toEqual(['ok'])
    } finally {
      offBad()
      offOdd()
    }
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21) }]))
    expect(getSnapshot().tasks.find((x) => x.id === mirrorTaskId('acme-cal', 'e1'))!.tags).toEqual([])
  })
})

describe('setMirrorTags(插件声明的派生标签)', () => {
  const tagsOf = (ext: string, kind = 'acme-cal') => getSnapshot().tasks.find((x) => x.id === mirrorTaskId(kind, ext))?.tags

  it('当场补到已落库的那一次;同步时也派生;只增不减;空表撤销后下一次同步消失', () => {
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), tags: ['会议'] }, { externalId: 'e2', title: '站会', scheduled: D(21) }]))
    // 时刻写法不同但是同一毫秒 —— 按毫秒比,不按字符串。
    const at = new Date(Date.parse(D(21))).toISOString().replace('.000Z', 'Z')
    expect(setMirrorTags('p', [{ kind: 'acme-cal', externalId: 'e1', scheduled: at, tag: '已签到' }])).toEqual({ applied: 1 })
    expect(tagsOf('e1')).toEqual(['会议', '已签到'])
    expect(tagsOf('e2')).toEqual([])
    // 再交一次同一份:已经有了,不重复、不算补
    expect(setMirrorTags('p', [{ kind: 'acme-cal', externalId: 'e1', scheduled: D(21), tag: '已签到' }])).toEqual({ applied: 0 })
    // 下一次同步整片覆写 tags,派生器照样给回来
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), tags: ['会议'] }, { externalId: 'e2', title: '站会', scheduled: D(21) }]))
    expect(tagsOf('e1')).toEqual(['会议', '已签到'])
    // 撤:当场不摘(只增不减),下一次同步不再派生
    expect(setMirrorTags('p', [])).toEqual({ applied: 0 })
    expect(tagsOf('e1')).toEqual(['会议', '已签到'])
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21), tags: ['会议'] }, { externalId: 'e2', title: '站会', scheduled: D(21) }]))
    expect(tagsOf('e1')).toEqual(['会议'])
  })

  it('改了时间就不继承;别的 kind、手建的、回收站里的、没有开始时刻却要求时刻的都不碰', () => {
    syncMirror(batch([{ externalId: 'moved', title: '改期的会', scheduled: D(22) }, { externalId: 'binned', title: '删了的', scheduled: D(21) }, { externalId: 'undated', title: '没时间' }]))
    syncMirror(batch([{ externalId: 'x', title: '别家的', scheduled: D(21) }], { kind: 'other-cal' }))
    const manual = addTask({ title: '手建的', scheduled: D(21) })
    // id 也是 imp:<kind>: 那一片,但不是镜像(直接走 importTasks、没有 mirror)—— 没有同步会重算它
    importTasks([{ source: { kind: 'acme-cal', externalId: 'raw' }, title: '直接导入的', scheduled: D(21) }])
    removeTask(mirrorTaskId('acme-cal', 'binned'))
    const r = setMirrorTags('p', [
      { kind: 'acme-cal', externalId: 'moved', scheduled: D(21), tag: '已签到' },
      { kind: 'acme-cal', externalId: 'binned', scheduled: D(21), tag: '已签到' },
      { kind: 'acme-cal', externalId: 'undated', scheduled: D(21), tag: '已签到' },
      { kind: 'acme-cal', externalId: 'x', scheduled: D(21), tag: '已签到' },
      { kind: 'manual', externalId: manual.id, scheduled: D(21), tag: '已签到' },
      { kind: 'acme-cal', externalId: 'raw', scheduled: D(21), tag: '已签到' }
    ])
    expect(r).toEqual({ applied: 0 })
    for (const t of getSnapshot().tasks) expect(t.tags).not.toContain('已签到')
    // 不带时刻的条目只认没有开始时刻的那条
    expect(setMirrorTags('p', [{ kind: 'acme-cal', externalId: 'undated', tag: '无时刻' }, { kind: 'acme-cal', externalId: 'moved', tag: '无时刻' }])).toEqual({ applied: 1 })
    expect(tagsOf('undated')).toEqual(['无时刻'])
    setMirrorTags('p', [])
  })

  it('两个插件各管各的:一方撤销不影响另一方的派生', () => {
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21) }]))
    setMirrorTags('a', [{ kind: 'acme-cal', externalId: 'e1', scheduled: D(21), tag: 'A' }])
    setMirrorTags('b', [{ kind: 'acme-cal', externalId: 'e1', scheduled: D(21), tag: 'B' }])
    setMirrorTags('a', [])
    syncMirror(batch([{ externalId: 'e1', title: '周会', scheduled: D(21) }]))
    expect(tagsOf('e1')).toEqual(['B'])
    setMirrorTags('b', [])
  })
})
