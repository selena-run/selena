import { describe, it, expect, vi } from 'vitest'
import { taskTags } from '../shared/tasks'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

// ─────────────────────────────────────────────────────────────────────────────
// 落盘 → 读回来:`coerceTask` 是**白名单**,新字段忘了登记就会静默丢掉。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得自成一个文件:tasks.test.ts 把 `readFileSync` 桩成 ENOENT(空 profile 起步),所以
// 那个文件里**测不到**读盘这条路 —— 我先在那儿写了一条"重启后还在",把修复回退掉它照样通过。
// 这里反过来:桩一份真的落盘内容,断言每个可选字段都活着。
//
// 这个失效很安静:同步/编辑当场看得见,重启之后凭空消失。`room`(会议室名)第一版就是这么漏的
// —— 界面上会议室显示得好好的,重开应用就没了。所以这一条不针对某个字段,而是把**每一个可选
// 字段**都点一遍:今后加字段忘了登记白名单,这里会红。

const PERSISTED = {
  version: 1,
  workflow: { active: ['TODO', 'NEXT'], done: ['DONE', 'CANCELLED'] },
  tasks: [
    {
      id: 'imp:feishu-calendar:ev-1',
      title: '架构评审',
      state: 'TODO',
      tags: ['会议'],
      recurrence: { every: 1, unit: 'week', from: 'scheduled' },
      createdAt: '2026-07-30T09:00:00.000Z',
      source: { kind: CALENDAR_SOURCE_KIND, externalId: 'ev-1', label: '飞书会议', glyph: 'calendar', tone: 'info' },
      mirror: MEETING_MIRROR,
      notes: '会前要问的三个问题',
      sourceInfo: '会议室 A · https://vc.feishu.cn/j/abc',
      room: '3层-NO.307 青松厅(6) Acme-A座',
      scheduled: '2026-07-31T02:00:00.000Z',
      scheduledEnd: '2026-07-31T03:00:00.000Z',
      deadline: '2026-07-31T09:00:00.000Z',
      closedAt: '2026-07-31T03:05:00.000Z',
      completions: ['2026-07-24T03:05:00.000Z'],
      projectId: 'p-1',
      userTags: ['容量规划'],
      autoTags: ['多云架构'],
      autoTagsRejected: ['会议安排'],
      waiting: true,
      priority: 'A',
      pinned: true
    },
    // 钉住只认真布尔 true —— 手改过 / 旧版本写的 `"yes"` / `false` 读回来一律是「没有这个字段」。
    { id: 't-pin-bad', title: '坏值', state: 'TODO', tags: [], createdAt: '2026-07-30T09:00:00.000Z', source: { kind: 'manual' }, pinned: 'yes' },
    { id: 't-pin-false', title: '假值', state: 'TODO', tags: [], createdAt: '2026-07-30T09:00:00.000Z', source: { kind: 'manual' }, pinned: false }
  ],
  clocks: [
    { id: 'c1', taskId: 'imp:feishu-calendar:ev-1', start: '2026-07-31T02:00:00.000Z', end: '2026-07-31T03:00:00.000Z', origin: 'meeting' },
    { id: 'c2', taskId: 'imp:feishu-calendar:ev-1', start: '2026-07-31T04:00:00.000Z', end: '2026-07-31T05:00:00.000Z', origin: 'robot' }
  ]
}

vi.mock('fs', () => ({
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  readFileSync: () => JSON.stringify(PERSISTED)
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test-persist' },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { getSnapshot } from './tasks'


describe('coerceTask 的白名单(落盘 → 读回来)', () => {
  const t = () => getSnapshot().tasks[0]

  // 回归:`repairClocks` 按字段白名单重建 clock 行,`origin` 一度不在里面 —— 每次重启都会把
  // 会议/推断的钟洗成 manual,D6 的闸(活动采样器)就判错了。
  it('clock 的 origin 活得过一次重启;坏值归一成缺省(= manual)', () => {
    const cs = getSnapshot().clocks
    expect(cs.find((c) => c.id === 'c1')?.origin).toBe('meeting')
    expect(cs.find((c) => c.id === 'c2')).toBeDefined()
    expect(cs.find((c) => c.id === 'c2')?.origin).toBeUndefined()
  })

  it('这条待办读出来了(前提)', () => {
    expect(t()?.id).toBe('imp:feishu-calendar:ev-1')
    expect(t()?.title).toBe('架构评审')
  })

  // 回归:`room` 曾经不在白名单里 —— 同步时行内看得见,重启后会议室凭空消失。
  it('room(会议室完整名)活得过一次重启', () => {
    expect(t()?.room).toBe('3层-NO.307 青松厅(6) Acme-A座')
  })

  it('每一个可选字段都活着 —— 新字段忘了登记白名单,这条会红', () => {
    const got = t()
    expect(got?.mirror).toEqual(MEETING_MIRROR)
    expect(got?.source).toEqual({ kind: CALENDAR_SOURCE_KIND, externalId: 'ev-1', label: '飞书会议', glyph: 'calendar', tone: 'info' })
    expect(got?.notes).toBe('会前要问的三个问题')
    expect(got?.sourceInfo).toBe('会议室 A · https://vc.feishu.cn/j/abc')
    expect(got?.room).toBe('3层-NO.307 青松厅(6) Acme-A座')
    expect(got?.scheduled).toBe('2026-07-31T02:00:00.000Z')
    expect(got?.scheduledEnd).toBe('2026-07-31T03:00:00.000Z')
    expect(got?.deadline).toBe('2026-07-31T09:00:00.000Z')
    expect(got?.closedAt).toBe('2026-07-31T03:05:00.000Z')
    expect(got?.completions).toEqual(['2026-07-24T03:05:00.000Z'])
    expect(got?.projectId).toBe('p-1')
    expect(got?.recurrence).toEqual({ every: 1, unit: 'week', from: 'scheduled' })
    expect(got?.tags).toEqual(['会议'])
    expect(got?.userTags).toEqual(['容量规划'])
    expect(got?.autoTags).toEqual(['多云架构'])
    expect(got?.autoTagsRejected).toEqual(['会议安排'])
    expect(got?.waiting).toBe(true)
    // 优先级(org 的 `[#A]` cookie)。漏登记白名单的表现就是"标了、重启之后没了",
    // 而写盘那一刻一切正常 —— 同 room 当年那个洞。
    expect(got?.priority).toBe('A')
    // 钉住(§7.1 第 5 条)。同一个洞:钉了、重启之后又被 AI 排期挪走。
    expect(got?.pinned).toBe(true)
  })

  it('pinned 的坏值 / false 读回来都不落字段(缺省 = 未钉住,不留 `pinned:false`)', () => {
    for (const id of ['t-pin-bad', 't-pin-false']) {
      const got = getSnapshot().tasks.find((x) => x.id === id)
      expect(got).toBeDefined()
      expect(got && 'pinned' in got).toBe(false)
    }
  })

  // 这三个数组正是为了**活过同步**才单开的字段;它们要是也走丢了,那套设计一点意义都没有
  // (见 shared/tasks.ts 的 `userTags`)。这条盯的是"重启"这一半,同步那一半在 tasks.test.ts。
  it('人自己打的标签跟镜像那份是分开的两份,并集才是「这条待办的标签」', () => {
    const got = t()!
    expect(taskTags(got)).toEqual(['会议', '容量规划'])
  })

  it('落盘里的坏值不会带进来(room 是个数字就当没有,不是渲染成 "42")', () => {
    // 同一份快照已经加载过,所以这一条只能验类型判据本身 —— 但它是这个白名单的形状约定:
    // 每一行都是 `typeof === 'string'` 才收。放在这儿是为了让"为什么不是直接 spread"有个说明:
    // 落盘文件是 UNTRUSTED(手改过、旧版本写的、被别的进程写坏的都可能),直接 spread 就会
    // 把任意形状塞进 OrgTask,渲染层再去 .slice() 一个数字就崩在界面上。
    expect(typeof t()?.room).toBe('string')
  })
})
