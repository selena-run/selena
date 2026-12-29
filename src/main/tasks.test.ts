import { describe, it, expect, vi } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 待办引擎:飞书会议是**镜像**,被镜像的字段改不动。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么这道闸值得单测:日历同步每 30 分钟跑一次,`importTasks` 会无条件覆写
// title/tags/scheduled/scheduledEnd/deadline —— 所以对会议改这些字段是"按了像成功了、半小时后
// 自己变回去",而这正是本仓最忌的那类失效(静默假成功)。护栏刻意放在引擎里而不是各个入口:
// 今后新加的调用点自动被覆盖,不靠"记得检查"这种纪律。
//
// 同时钉住**反向**的两件事,不然这道闸会悄悄变成"会议整条锁死":
//   ① 同步自己走 importTasks,不经过 updateTask → 一定还能改得动(否则日程改了时间就同步不上);
//   ② 状态/完成/备注仍然可写 —— 同步不碰 `state`,也**一个字都不碰 `notes`**(会议带来的地点/
//      链接/说明走 `sourceInfo`)。备注是人的地盘,这是下面「notes 的归属」那一组的全部内容。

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

import { clockOrigin, taskTags, type ClockEntry } from '../shared/tasks'
import {
  MAX_BACKDATE_MINUTES,
  MIRRORED_FIELDS,
  addTask,
  addTimeEntry,
  backfillMirror,
  clockIn,
  clockOut,
  completeTask,
  emptyTrash,
  getSnapshot,
  importTasks,
  migrateLegacyGtd,
  mirroredPatchFields,
  onTasksChanged,
  reassignClockEntries,
  removeTask,
  removeTimeEntries,
  removeTaskPermanently,
  repairClocks,
  restoreTask,
  setTaskState,
  threeWayById,
  updateTask
} from './tasks'
import { DEFAULT_WORKFLOW, LEGACY_GTD_WORKFLOW, type OrgTask, type TasksSnapshot } from '../shared/tasks'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

const MEETING_EVENT = 'ev-1'
const MEETING_ID = `imp:${CALENDAR_SOURCE_KIND}:${MEETING_EVENT}`
const T0 = '2026-07-30T10:00:00+08:00'
const T1 = '2026-07-31T10:00:00+08:00'

/**
 * 灌一条会议(= 跑一次同步)。⚠️ 引擎的快照是**模块级**的,同一个文件里的用例共用它 —— 所以
 * 凡是要断言"某字段是空的"的用例都得用**自己的** event id(第一版就是被前面一条设过 notes 的
 * 用例撞出假失败的)。
 */
function seedMeeting(over: Record<string, unknown> = {}, event = MEETING_EVENT): string {
  importTasks([
    {
      source: { kind: CALENDAR_SOURCE_KIND, externalId: event }, mirror: MEETING_MIRROR,
      title: '架构评审',
      tags: ['会议'],
      scheduled: T0,
      scheduledEnd: '2026-07-30T11:00:00+08:00',
      ...over
    }
  ])
  return `imp:${CALENDAR_SOURCE_KIND}:${event}`
}

const find = (id: string) => getSnapshot().tasks.find((t) => t.id === id)

describe('mirroredPatchFields', () => {
  const meeting = { id: MEETING_ID, source: { kind: CALENDAR_SOURCE_KIND }, mirror: MEETING_MIRROR }
  const manual = { id: 't-1', source: { kind: 'manual' } }

  it('会议:被镜像的字段一个个都认出来', () => {
    for (const f of MIRRORED_FIELDS) {
      expect(mirroredPatchFields(meeting as never, { [f]: 'x' })).toEqual([f])
    }
  })

  it('会议:notes / state / recurrence 不算(它们不会被同步覆写)', () => {
    expect(mirroredPatchFields(meeting as never, { notes: 'x', state: 'DONE', recurrence: null })).toEqual([])
  })

  it('普通待办:什么都能改', () => {
    expect(mirroredPatchFields(manual as never, { title: 'x', scheduled: T1 })).toEqual([])
  })
})

// 插件化 1b:锁 / 会议语义只认 `task.mirror`,不认 source.kind。旧数据没有 mirror,靠
// backfillMirror 按 kind 补(task-mirror 的 syncMirror 每次同步先调一遍);同步本身每次都带上。
describe('task.mirror(镜像契约)', () => {
  it('导入带 mirror → 落上;同一条再导入不带 → 摘掉(生产方说了算,不粘住)', () => {
    importTasks([{ source: { kind: 'x-mir', externalId: 'm1' }, mirror: { event: true, noun: '会议', ownerName: '某处' }, title: '甲' }])
    expect(find('imp:x-mir:m1')?.mirror).toEqual({ event: true, noun: '会议', ownerName: '某处' })
    importTasks([{ source: { kind: 'x-mir', externalId: 'm1' }, title: '甲' }])
    expect(find('imp:x-mir:m1')?.mirror).toBeUndefined()
  })

  it('mirror 里的垃圾值被白名单滤掉,event 只认真布尔', () => {
    importTasks([{ source: { kind: 'x-mir', externalId: 'm2' }, mirror: { event: 'yes', noun: 42, ownerName: '  某处  ', evil: 1 }, title: '乙' } as never])
    expect(find('imp:x-mir:m2')?.mirror).toEqual({ ownerName: '某处' })
  })

  it('有 mirror(哪怕没有 event)就锁镜像字段;没有就不锁', () => {
    const locked = { id: 'a', source: { kind: 'anything' }, mirror: {} }
    expect(mirroredPatchFields(locked as never, { title: 'x' })).toEqual(['title'])
    const free = { id: 'b', source: { kind: CALENDAR_SOURCE_KIND } }
    expect(mirroredPatchFields(free as never, { title: 'x' })).toEqual([])
  })

  it('backfillMirror:只补指定 kind 的旧数据,补过不再动,已有的外观不覆盖', () => {
    importTasks([
      { source: { kind: 'x-old', externalId: 'o1' }, title: '旧一' },
      { source: { kind: 'x-old', externalId: 'o2', label: '自己的名字' }, title: '旧二' },
      { source: { kind: 'x-other', externalId: 'o3' }, title: '别家的' }
    ])
    const hand = addTask({ title: '手动建的同 kind', source: { kind: 'x-old' } })
    const seen: number[] = []
    const off = onTasksChanged(() => seen.push(1))
    const look = { label: '旧会议', glyph: 'calendar', tone: 'info' }
    expect(backfillMirror('x-old', { event: true, noun: '会议' }, look)).toBe(2)
    expect(seen.length).toBe(1) // 补了就得广播,否则开着的窗口看不到锁
    expect(find('imp:x-old:o1')?.mirror).toEqual({ event: true, noun: '会议' })
    expect(find('imp:x-old:o1')?.source).toMatchObject(look)
    expect(find('imp:x-old:o2')?.source.label).toBe('自己的名字')
    expect(find('imp:x-other:o3')?.mirror).toBeUndefined()
    expect(find(hand.id)?.mirror).toBeUndefined() // 不是 imp:<kind>: 那一片 ⇒ 不是镜像,不补
    expect(backfillMirror('x-old', { event: true, noun: '会议' }, look)).toBe(0)
    expect(seen.length).toBe(1) // 第二遍什么也没动,不该再广播
    off()
  })
})

describe('updateTask 对飞书会议的护栏', () => {
  it('改会议时间被整条拒掉,时间一个字节都没动', () => {
    seedMeeting()
    expect(updateTask(MEETING_ID, { scheduled: T1 })).toBeNull()
    expect(find(MEETING_ID)?.scheduled).toBe(T0)
  })

  it('拒的是**整个 patch**,不是"跳过那几个字段" —— 静默丢掉一半改动更难解释', () => {
    seedMeeting()
    expect(updateTask(MEETING_ID, { scheduled: T1, notes: '我加的备注' })).toBeNull()
    expect(find(MEETING_ID)?.notes).toBeUndefined()
  })

  it('只改备注是可以的(那块正文编辑器要能用)', () => {
    seedMeeting()
    expect(updateTask(MEETING_ID, { notes: '会前要看的材料' })?.notes).toBe('会前要看的材料')
  })

  it('状态照旧能改 —— 同步不碰 state,勾掉就是勾掉了', () => {
    seedMeeting()
    expect(setTaskState(MEETING_ID, 'DONE')?.state).toBe('DONE')
  })

  it('projectId(项目绑定)会议上也能写,空串 = 解绑', () => {
    seedMeeting()
    expect(updateTask(MEETING_ID, { projectId: 'p-lsp' })?.projectId).toBe('p-lsp')
    expect(find(MEETING_ID)?.projectId).toBe('p-lsp')
    expect(updateTask(MEETING_ID, { projectId: '' })?.projectId).toBeUndefined()
  })

  it('普通待办完全不受影响(顺延照旧)', () => {
    const t = addTask({ title: '交周报', scheduled: T0 })
    expect(updateTask(t.id, { scheduled: T1 })?.scheduled).toBe(T1)
  })

  it('同步自己(importTasks)照旧改得动 —— 否则日程改了时间就再也同步不上', () => {
    seedMeeting()
    seedMeeting({ title: '架构评审(改期)', scheduled: T1 })
    expect(find(MEETING_ID)?.scheduled).toBe(T1)
    expect(find(MEETING_ID)?.title).toBe('架构评审(改期)')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// `userTags`:人自己打的标签,同步一个字都不碰。
// ─────────────────────────────────────────────────────────────────────────────
//
// 上面那两组钉的是"镜像字段改不动"。这一组钉的是它的另一半:**改不动的那道闸不该把人锁在外面**。
// 2026-09-18 之前给一场同步来的会打标签这件事根本做不到 —— 详情面板那个输入框走的是
// `patch({ tags })`,被闸整条拒掉,而界面上没有任何反馈(输入框收下了,刷新一下就没了)。
describe('userTags（会议也打得上自己的标签）', () => {
  it('会议:userTags 写得进去 —— 它不在 MIRRORED_FIELDS 名单里', () => {
    const id = seedMeeting({}, 'ev-ut1')
    expect(updateTask(id, { userTags: ['容量规划'] })?.userTags).toEqual(['容量规划'])
    // 镜像那一份一个字没动。
    expect(find(id)?.tags).toEqual(['会议'])
  })

  it('下一次同步整片覆写 tags,但 userTags 活下来 —— 这正是它存在的理由', () => {
    const id = seedMeeting({}, 'ev-ut2')
    updateTask(id, { userTags: ['容量规划'] })
    seedMeeting({ tags: ['会议'] }, 'ev-ut2')
    expect(find(id)?.tags).toEqual(['会议'])
    expect(find(id)?.userTags).toEqual(['容量规划'])
  })

  it('并集才是「这条待办的标签」', () => {
    const id = seedMeeting({}, 'ev-ut3')
    updateTask(id, { userTags: ['容量规划'] })
    expect(taskTags(find(id)!)).toEqual(['会议', '容量规划'])
  })

  it('清空 = 抹掉字段,不在盘上留一个 `[]`', () => {
    const id = seedMeeting({}, 'ev-ut4')
    updateTask(id, { userTags: ['容量规划'] })
    expect(updateTask(id, { userTags: [] })?.userTags).toBeUndefined()
  })

  it('autoTags / autoTagsRejected 同样放行(秘书要往会议上写)', () => {
    const id = seedMeeting({}, 'ev-ut5')
    const t = updateTask(id, { autoTags: ['多云架构'], autoTagsRejected: ['会议安排'] })
    expect(t?.autoTags).toEqual(['多云架构'])
    expect(t?.autoTagsRejected).toEqual(['会议安排'])
    // autoTags 刻意**不**并进 taskTags:还没被人认领,并进来就是机器替人做了决定。
    expect(taskTags(t!)).toEqual(['会议'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 优先级(org 的 `[#A]` cookie)—— 人的判断,同步不碰。
// ─────────────────────────────────────────────────────────────────────────────
//
// 语义那一摊(没标 ≡ B、+/- 环绕)钉在 shared/tasks.test.ts;这儿只钉**主进程这一侧的三件事**:
// 写得进去、越界值不落盘、以及那条最容易漏的 —— `coerceTask` 是白名单,漏加就是
// "标了、重启之后没了"(`room` 当年正是这么栽的,见那行注释)。
describe('priority(优先级)', () => {
  it('会议也标得上 —— 飞书没有这个概念,它不该进 MIRRORED_FIELDS', () => {
    expect(MIRRORED_FIELDS).not.toContain('priority')
    const id = seedMeeting({}, 'ev-prio1')
    expect(updateTask(id, { priority: 'A' })?.priority).toBe('A')
    // 下一跳同步整片覆写镜像字段,优先级活下来。
    seedMeeting({}, 'ev-prio1')
    expect(find(id)?.priority).toBe('A')
  })

  it('小写照收,越界值当「清除」—— 不抛、也不把 `D` 原样存进去', () => {
    const t = addTask({ title: 'x', priority: 'c' })
    expect(t.priority).toBe('C')
    expect(updateTask(t.id, { priority: 'D' })?.priority).toBeUndefined()
    expect(updateTask(t.id, { priority: 'a' })?.priority).toBe('A')
    expect(updateTask(t.id, { priority: '' })?.priority).toBeUndefined()
  })

  it('新建时**不**填默认档 —— 缺省的语义就是 B,存一个 `B` 只是白占字节', () => {
    expect(addTask({ title: '没标的' }).priority).toBeUndefined()
  })

  // ⚠️ 「重启之后还在」**测不到这儿** —— 这个文件把 readFileSync 桩成 ENOENT(空 profile
  //    起步),读盘那条路压根不跑。守 `coerceTask` 白名单的那一条在 tasks-persist.test.ts,
  //    那个文件的开头就解释了为什么它得自成一份(我在这儿写过一条"重启后还在",把修复
  //    回退掉它照样绿)。
})

// ─────────────────────────────────────────────────────────────────────────────
// 钉住(设计文档 §7.1 第 4/5 条)—— 人的判断,同步不碰。
// ─────────────────────────────────────────────────────────────────────────────
//
// 只钉主进程这一侧:只认真布尔 true、null/false 抹掉字段、日历同步冲不掉它。
// 「重启之后还在」同上那条说明,守在 tasks-persist.test.ts。
describe('pinned(钉住)', () => {
  it('新建时 pinned:true 落得进去;缺省就是没有这个字段', () => {
    expect(addTask({ title: '钉住的', scheduled: T0, pinned: true }).pinned).toBe(true)
    expect('pinned' in addTask({ title: '没钉的', scheduled: T0 })).toBe(false)
  })

  it('patch {pinned:true} 钉上,{pinned:null} 清掉 —— 抹的是字段,不留 `pinned:false`', () => {
    const t = addTask({ title: '交周报', scheduled: T0 })
    expect(updateTask(t.id, { pinned: true })?.pinned).toBe(true)
    expect(find(t.id)?.pinned).toBe(true)
    const cleared = updateTask(t.id, { pinned: null })
    expect(cleared).not.toBeNull()
    expect('pinned' in cleared!).toBe(false)
    expect('pinned' in find(t.id)!).toBe(false)
  })

  it('false / 非布尔一律当「取消钉住」,不把怪值原样存进去', () => {
    const t = addTask({ title: 'x', pinned: true })
    expect('pinned' in updateTask(t.id, { pinned: false })!).toBe(false)
    updateTask(t.id, { pinned: true })
    expect('pinned' in updateTask(t.id, { pinned: 'yes' })!).toBe(false)
  })

  it('patch 里不带 pinned 就不动它(改别的字段不会顺手把钉住冲掉)', () => {
    const t = addTask({ title: 'x', pinned: true })
    expect(updateTask(t.id, { title: 'y', scheduled: T1 })?.pinned).toBe(true)
  })

  it('不在 MIRRORED_FIELDS 里:会议上写得进,下一跳同步冲不掉', () => {
    expect(MIRRORED_FIELDS).not.toContain('pinned')
    const id = seedMeeting({}, 'ev-pin1')
    expect(updateTask(id, { pinned: true })?.pinned).toBe(true)
    seedMeeting({ title: '架构评审(改期)', scheduled: T1 }, 'ev-pin1')
    expect(find(id)?.pinned).toBe(true)
  })
})

// 会议室名:源头说了算的镜像字段(和 sourceInfo 同一档),存**完整**名。
describe('room(会议室)', () => {
  it('落得进去,重跑覆写 —— 换了房就跟着换', () => {
    const id = seedMeeting({ room: '3层-NO.305 红枫厅(6) Acme-A座' }, 'ev-room')
    expect(find(id)?.room).toBe('3层-NO.305 红枫厅(6) Acme-A座')
    seedMeeting({ room: '3层-NO.307 青松厅(6) Acme-A座' }, 'ev-room')
    expect(find(id)?.room).toBe('3层-NO.307 青松厅(6) Acme-A座')
  })

  it('房被撤了(这次没给) → 清掉,不是留着上次那间', () => {
    const id = seedMeeting({ room: '3层-NO.307 青松厅(6) Acme-A座' }, 'ev-room2')
    seedMeeting({}, 'ev-room2')
    expect(find(id)?.room).toBeUndefined()
  })

  it('空串当没有(别让一行空白顶着位置)', () => {
    const id = seedMeeting({ room: '   ' }, 'ev-room3')
    expect(find(id)?.room).toBeUndefined()
  })

  // ⚠️ "重启后还在"这条**在这个文件里测不出来**:fs 被桩成 ENOENT(空 profile 起步),所以
  // 读盘那条路(coerceTask 的白名单)压根没跑 —— 我先写了一条,把修复回退掉它照样通过。
  // 真正守它的是 tasks-persist.test.ts(读一份落盘 blob)与 e2e 的 CAL6(种子里的 tasks.json
  // 由真应用读进来),两处都做过变异验证。

  it('手改会议室被整条拒掉 —— 它归飞书管(mirroredPatchFields 已含 room)', () => {
    const id = seedMeeting({ room: '3层-NO.307 青松厅(6) Acme-A座' }, 'ev-room4')
    expect(updateTask(id, { room: '我说的那间' })).toBeNull()
    expect(find(id)?.room).toBe('3层-NO.307 青松厅(6) Acme-A座')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 备注是人的地盘:同步不碰它,自动删除也不许连它一起删。
// ─────────────────────────────────────────────────────────────────────────────
describe('notes 的归属', () => {
  it('会议的地点/链接落 sourceInfo,notes 一个字都不写', () => {
    const id = seedMeeting({ sourceInfo: '会议室 A · https://vc.feishu.cn/j/abc' }, 'ev-info')
    expect(find(id)?.sourceInfo).toBe('会议室 A · https://vc.feishu.cn/j/abc')
    expect(find(id)?.notes).toBeUndefined()
  })

  it('重跑同步不覆盖人写的备注(这是分出 sourceInfo 的全部理由)', () => {
    const id = seedMeeting({ sourceInfo: '会议室 A' }, 'ev-keep')
    updateTask(id, { notes: '会前要问的三个问题' })
    seedMeeting({ sourceInfo: '会议室 B(改到了别处)' }, 'ev-keep')
    expect(find(id)?.notes).toBe('会前要问的三个问题')
    expect(find(id)?.sourceInfo).toBe('会议室 B(改到了别处)')
  })

  it('导入方仍可在**创建那一次**给个初始备注(接受候选待办就是这么来的)', () => {
    importTasks([{ source: { kind: 'butler', externalId: 'p-1' }, title: '回赵磊', notes: '他在群里问了两次' }])
    expect(find('imp:butler:p-1')?.notes).toBe('他在群里问了两次')
    // 但重跑不再覆写 —— 用户此后改成什么就是什么
    updateTask('imp:butler:p-1', { notes: '我的版本' })
    importTasks([{ source: { kind: 'butler', externalId: 'p-1' }, title: '回赵磊', notes: '他在群里问了两次' }])
    expect(find('imp:butler:p-1')?.notes).toBe('我的版本')
  })

  // 自愈迁移:sourceInfo 之前不存在,这段文字就写在 notes 里。逐字相同 ⇒ 必然是旧字段的残留。
  it('旧数据:notes 与本次算出的 sourceInfo 逐字相同 → 认作残留,清掉', () => {
    const id = seedMeeting({}, 'ev-legacy')
    updateTask(id, { notes: '会议室 A · https://vc.feishu.cn/j/abc' })
    seedMeeting({ sourceInfo: '会议室 A · https://vc.feishu.cn/j/abc' }, 'ev-legacy')
    expect(find(id)?.notes).toBeUndefined()
    expect(find(id)?.sourceInfo).toBe('会议室 A · https://vc.feishu.cn/j/abc')
  })

  it('旧数据:用户在后面接着写过 → 一个字都不动(拿不准就绝不删)', () => {
    const id = seedMeeting({}, 'ev-legacy2')
    updateTask(id, { notes: '会议室 A · https://vc.feishu.cn/j/abc\n\n我的笔记' })
    seedMeeting({ sourceInfo: '会议室 A · https://vc.feishu.cn/j/abc' }, 'ev-legacy2')
    expect(find(id)?.notes).toContain('我的笔记')
  })
})

describe('removeTask:自动删除永远不碰人写的备注', () => {
  it('auto + 有备注 → 拒掉,任务还在', () => {
    const t = addTask({ title: '取消了的会', notes: '会前要问的问题' })
    expect(removeTask(t.id, { auto: true })).toEqual({ ok: false, reason: 'has-notes' })
    expect(find(t.id)).toBeDefined()
  })

  it('auto + 没备注 → 照常删(自动清理不能因此整体失效)', () => {
    const t = addTask({ title: '取消了的会' })
    expect(removeTask(t.id, { auto: true }).ok).toBe(true)
    expect(find(t.id)).toBeUndefined()
  })

  it('auto + 空白备注 → 照常删(编辑器留下的空行不是内容)', () => {
    const t = addTask({ title: '取消了的会', notes: '   \n\n ' })
    expect(removeTask(t.id, { auto: true }).ok).toBe(true)
  })

  // 计时记录同样不可再生(删任务会连它的 clock 行一起删)。回归:自动计时默认开着,会议一开始
  // 就被贴一条 clock —— 原先 pruneVanished 拿"有 clock"当跳过条件,于是开始过的会议永远清不掉;
  // 现在护栏在引擎里,调用方拿到 has-clock 后自己决定怎么办(留着 + 标已取消)。
  it('auto + 有计时记录 → 拒掉(工时不能被自动清理顺手删了)', () => {
    const t = addTask({ title: '开过的会' })
    clockIn(t.id)
    clockOut(t.id)
    expect(removeTask(t.id, { auto: true })).toEqual({ ok: false, reason: 'has-clock' })
    expect(find(t.id)).toBeDefined()
  })

  it('导入方物化出来的 clock 不算用户数据(重跑就能重建)', () => {
    const id = seedMeeting({ clockIntervals: [{ start: T0, end: '2026-07-30T11:00:00+08:00' }] }, 'ev-matclock')
    expect(getSnapshot().clocks.some((c) => c.taskId === id)).toBe(true)
    expect(removeTask(id, { auto: true }).ok).toBe(true)
  })

  it('找不到那条时给得出 not-found(与"不许删"分得开)', () => {
    expect(removeTask('t-nope', { auto: true })).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('removeTask(手动):软删除,进回收站', () => {
  it('手动删除只打 deletedAt,任务还在快照里(2026-09-29 起不再一删到底)', () => {
    const t = addTask({ title: '我要删的事', notes: '写过的东西' })
    expect(removeTask(t.id).ok).toBe(true)
    expect(find(t.id)?.deletedAt).toBeDefined()
    expect(find(t.id)?.notes).toBe('写过的东西')
    // 快照是模块级的(见下面 clockIn 那组的注释),软删除不像原来的硬删除会自己清场 ——
    // 留着这条会把后面 emptyTrash 的计数抬高一条,所以这里自己收尾。
    emptyTrash()
  })

  it('restoreTask:清掉 deletedAt,回到正常待办', () => {
    const t = addTask({ title: '删错了' })
    removeTask(t.id)
    expect(find(t.id)?.deletedAt).toBeDefined()
    expect(restoreTask(t.id)?.deletedAt).toBeUndefined()
    expect(find(t.id)?.deletedAt).toBeUndefined()
  })

  it('restoreTask 对没在回收站里的待办给 null(不是"删了又不承认")', () => {
    const t = addTask({ title: '好好的' })
    expect(restoreTask(t.id)).toBeNull()
    expect(find(t.id)).toBeDefined()
  })

  it('removeTaskPermanently 拒绝对还没软删的待办生效(得先进回收站)', () => {
    const t = addTask({ title: '还没删呢' })
    expect(removeTaskPermanently(t.id)).toEqual({ ok: false })
    expect(find(t.id)).toBeDefined()
  })

  it('removeTaskPermanently:回收站里的那条才真的一删到底,连 clock 一起', () => {
    const t = addTask({ title: '彻底删掉' })
    clockIn(t.id)
    clockOut(t.id)
    removeTask(t.id)
    expect(removeTaskPermanently(t.id)).toEqual({ ok: true })
    expect(find(t.id)).toBeUndefined()
    expect(getSnapshot().clocks.some((c) => c.taskId === t.id)).toBe(false)
  })

  it('emptyTrash:一次性清掉所有软删除的待办,没被删的不受影响', () => {
    const a = addTask({ title: 'A:要清掉' })
    const b = addTask({ title: 'B:要清掉' })
    const c = addTask({ title: 'C:留着' })
    removeTask(a.id)
    removeTask(b.id)
    expect(emptyTrash()).toEqual({ removed: 2 })
    expect(find(a.id)).toBeUndefined()
    expect(find(b.id)).toBeUndefined()
    expect(find(c.id)).toBeDefined()
  })

  it('emptyTrash:回收站是空的时候是个空操作', () => {
    expect(emptyTrash()).toEqual({ removed: 0 })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// clockIn 的回填:"秘书提醒了我才发现这事已经干了 20 分钟"。
// ─────────────────────────────────────────────────────────────────────────────
//
// 唯一的硬不变式是**区间不许交叠** —— clocktable 那句 "Honest total"(shared/tasks.ts)
// 建立在此:两段交叠,同一段真实时间就被算两次,而报表上看不出来。所以下面每条都在盯边界,
// 而不只是"start 有没有往前挪"。
describe('clockIn:回填开始时间', () => {
  // ⚠️ 快照是模块级的,前面的用例留下的 clock 行会抬高"下界" —— 不清干净,这一组全被夹到 now。
  //    手动 removeTask 会连它的 clock 行一起删(见上面那组)。
  function wipeClocks(): void {
    // 手动 removeTask 现在是软删除(见上面那组用例),clock 行要靠 emptyTrash 才真的摘掉 ——
    // 不然这组测试之间的隔离就破了(上一条用例的 clock 还在,把这组的"下界"抬高)。
    for (const id of new Set(getSnapshot().clocks.map((c) => c.taskId))) removeTask(id)
    emptyTrash()
    expect(getSnapshot().clocks).toHaveLength(0)
  }
  const clockOf = (id: string) => getSnapshot().clocks.find((c) => c.taskId === id)
  /** start 距今多少分钟(四舍五入)。 */
  const backMin = (iso: string) => Math.round((Date.now() - Date.parse(iso)) / 60_000)

  it('干净起步时,20 分钟就是 20 分钟,而且这段还开着', () => {
    wipeClocks()
    const t = addTask({ title: '写方案' })
    const e = clockIn(t.id, { minutesAgo: 20 })
    expect(backMin(e!.start)).toBe(20)
    expect(e!.end).toBeNull()
  })

  it('不带参数 → 从现在起(老调用方一个字都不用改)', () => {
    wipeClocks()
    const t = addTask({ title: '写方案' })
    expect(backMin(clockIn(t.id)!.start)).toBe(0)
  })

  it('不会盖进上一段已结束的计时里(夹到它的 end)', () => {
    wipeClocks()
    const prev = addTask({ title: '上一件事' })
    clockIn(prev.id)
    clockOut(prev.id) // 这一刻就是下界
    const t = addTask({ title: '写方案' })
    expect(backMin(clockIn(t.id, { minutesAgo: 30 })!.start)).toBe(0)
  })

  it('切任务:上一件在**回填的那一刻**结掉,不是现在', () => {
    wipeClocks()
    const prev = addTask({ title: '上一件事' })
    // 先让它跑起来,再把它的 start 推到 60 分钟前(伪造"已经跑了一小时"),这样回填 20 分钟
    // 落在它的区间内、不会被下界夹住。
    clockIn(prev.id)
    clockOf(prev.id)!.start = new Date(Date.now() - 60 * 60_000).toISOString()
    const t = addTask({ title: '写方案' })
    const e = clockIn(t.id, { minutesAgo: 20 })
    expect(backMin(e!.start)).toBe(20)
    expect(clockOf(prev.id)!.end).toBe(e!.start) // 交接在同一时刻,不重不漏
  })

  it('回填得比上一段的 start 还早 → 夹到它的 start,而不是造出一段负时长', () => {
    wipeClocks()
    const prev = addTask({ title: '上一件事' })
    clockIn(prev.id) // 刚开始跑
    const t = addTask({ title: '写方案' })
    const e = clockIn(t.id, { minutesAgo: 30 })
    expect(backMin(e!.start)).toBe(0)
    // 零时长的那段是垃圾行,直接不留(它没记录任何工时)。
    expect(clockOf(prev.id)).toBeUndefined()
  })

  it('已经在给这件事计时 → 把 start 往前挪,而不是新开一段', () => {
    wipeClocks()
    const t = addTask({ title: '写方案' })
    const first = clockIn(t.id)
    const again = clockIn(t.id, { minutesAgo: 20 })
    expect(again!.id).toBe(first!.id)
    expect(getSnapshot().clocks.filter((c) => c.taskId === t.id)).toHaveLength(1)
    expect(backMin(again!.start)).toBe(20)
  })

  it('同一件事上回填得比现有 start 晚 → 不动(后退会吞掉已经计到的时间)', () => {
    wipeClocks()
    const t = addTask({ title: '写方案' })
    clockIn(t.id, { minutesAgo: 30 })
    const again = clockIn(t.id, { minutesAgo: 5 })
    expect(backMin(again!.start)).toBe(30)
  })

  it('超过 12 小时的一律夹到 12 小时(手滑一次能凭空造出半天工时)', () => {
    wipeClocks()
    const t = addTask({ title: '写方案' })
    expect(backMin(clockIn(t.id, { minutesAgo: 5000 })!.start)).toBe(MAX_BACKDATE_MINUTES)
  })

  it('负数 / 0 / NaN 当没填(从现在起),不是往未来算', () => {
    for (const bad of [-20, 0, NaN, Infinity]) {
      wipeClocks()
      const t = addTask({ title: `写方案 ${bad}` })
      expect(backMin(clockIn(t.id, { minutesAgo: bad })!.start), String(bad)).toBe(0)
    }
  })

  // 会议是提前同步进来的,`clockIntervals` 里可以有整段在未来的区间。它和"刚过去这 20 分钟"
  // 压根不相交 —— 若拿它当下界,一条下午的会议就能让上午的回填全部失效(静默失效)。
  it('整段在未来的区间不挡回填(它与刚过去这 20 分钟不相交)', () => {
    wipeClocks()
    const future = new Date(Date.now() + 60 * 60_000).toISOString()
    seedMeeting({ clockIntervals: [{ start: future, end: new Date(Date.now() + 90 * 60_000).toISOString() }] }, 'ev-futureclock')
    const t = addTask({ title: '写方案' })
    expect(backMin(clockIn(t.id, { minutesAgo: 20 })!.start)).toBe(20)
  })
})

// 钟是谁开的(D6,设计文档 §3.0):采样器据此决定钟在走时
// 要不要做外部探测。字段丢了不报错,只是"推断开的钟重启后变成人开的"、从此不再被纠正 —— 所以
// 往返落盘那条要钉在白名单(repairClocks)上。读盘这条路在本文件被桩成 ENOENT,直接测它。
describe('ClockEntry.origin', () => {
  it('合法值往返落盘活下来;manual 不落字段(和老数据同形)', () => {
    const t = addTask({ title: '推断的' })
    const e = clockIn(t.id, { origin: 'inferred' })!
    expect(e.origin).toBe('inferred')
    const onDisk = JSON.parse(JSON.stringify(getSnapshot().clocks)) as ClockEntry[]
    const back = repairClocks(onDisk, new Set(getSnapshot().tasks.map((x) => x.id)))
    expect(back.find((c) => c.id === e.id)?.origin).toBe('inferred')

    const ids = new Set(['a'])
    const row = (id: string, origin?: unknown) =>
      ({ id, taskId: 'a', start: '2026-10-27T01:00:00.000Z', end: '2026-10-27T02:00:00.000Z', origin }) as unknown as ClockEntry
    const out = repairClocks([row('m', 'meeting'), row('h', 'manual'), row('old')], ids)
    expect(out[0].origin).toBe('meeting')
    expect(out[1]).not.toHaveProperty('origin')
    expect(out[2]).not.toHaveProperty('origin')
  })

  it('非法值归一成缺省(= manual):读盘不收、clockIn 也不写', () => {
    const ids = new Set(['a'])
    const bad = ['robot', 1, null, 'MEETING', {}]
    const rows = bad.map(
      (origin, i) => ({ id: `b${i}`, taskId: 'a', start: '2026-10-27T01:00:00.000Z', end: '2026-10-27T02:00:00.000Z', origin }) as unknown as ClockEntry
    )
    for (const c of repairClocks(rows, ids)) expect(c).not.toHaveProperty('origin')
    for (const o of bad) expect(clockOrigin({ origin: o } as never), String(o)).toBe('manual')
    expect(clockOrigin({})).toBe('manual')

    const t = addTask({ title: '乱传的' })
    expect(clockIn(t.id, { origin: 'robot' as never })).not.toHaveProperty('origin')
  })

  it('已经在给这件计时(幂等分支)→ 不改 origin,带回填也不改', () => {
    const t = addTask({ title: '他自己开的' })
    const first = clockIn(t.id)!
    const again = clockIn(t.id, { origin: 'inferred' })!
    expect(again.id).toBe(first.id)
    expect(again).not.toHaveProperty('origin')
    const backdated = clockIn(t.id, { origin: 'meeting', minutesAgo: 10 })!
    expect(backdated.id).toBe(first.id)
    expect(backdated).not.toHaveProperty('origin')

    const u = addTask({ title: '推断开的' })
    clockIn(u.id, { origin: 'inferred' })
    expect(clockIn(u.id)?.origin).toBe('inferred') // 人再点一次"开始"也不把它改成 manual
  })
})

// 回填**结束**时间(2026-08-24)。用户原话:「当前进行中的事项我晚上 8 就结束了,你结束下吧」
// —— 那次工具只能"现在停",于是 18:19–23:04 记成了 285 分钟,实际 101 分钟,而那条时长记录
// 事后改不回来。它和 clockIn 的回填是同一件事的另一头,约束简单得多:开着的那段一定是最后
// 一段(单开钟不变式),后面没有别的记录可撞,只需夹在 [start, now]。
describe('clockOut:回填结束时间', () => {
  function wipeClocks(): void {
    // 手动 removeTask 现在是软删除(见上面那组用例),clock 行要靠 emptyTrash 才真的摘掉 ——
    // 不然这组测试之间的隔离就破了(上一条用例的 clock 还在,把这组的"下界"抬高)。
    for (const id of new Set(getSnapshot().clocks.map((c) => c.taskId))) removeTask(id)
    emptyTrash()
    expect(getSnapshot().clocks).toHaveLength(0)
  }
  const clockOf = (id: string) => getSnapshot().clocks.find((c) => c.taskId === id)
  const backMin = (iso: string) => Math.round((Date.now() - Date.parse(iso)) / 60_000)

  it('180 分钟前就停了 → end 记在 180 分钟前,这段只算它该算的那截', () => {
    wipeClocks()
    const t = addTask({ title: '监控大盘' })
    clockIn(t.id, { minutesAgo: 300 })
    const e = clockOut(t.id, { minutesAgo: 180 })
    expect(backMin(e!.end!)).toBe(180)
    expect(Math.round((Date.parse(e!.end!) - Date.parse(e!.start)) / 60_000)).toBe(120)
  })

  it('不带参数 → 停在现在(老调用方一个字都不用改)', () => {
    wipeClocks()
    const t = addTask({ title: '监控大盘' })
    clockIn(t.id, { minutesAgo: 60 })
    expect(backMin(clockOut(t.id)!.end!)).toBe(0)
  })

  it('回填得比这段的 start 还早 → 夹到 start,而不是造出一段负时长', () => {
    wipeClocks()
    const t = addTask({ title: '监控大盘' })
    const started = clockIn(t.id, { minutesAgo: 10 })
    const e = clockOut(t.id, { minutesAgo: 300 })
    expect(e!.end).toBe(started!.start)
  })

  it('超过 12 小时的一律夹到 12 小时', () => {
    wipeClocks()
    const t = addTask({ title: '监控大盘' })
    clockIn(t.id)
    // start 推到两天前,好让 12 小时那道闸(而不是 start 那道)成为唯一起作用的下界。
    clockOf(t.id)!.start = new Date(Date.now() - 48 * 60 * 60_000).toISOString()
    expect(backMin(clockOut(t.id, { minutesAgo: 5000 })!.end!)).toBe(MAX_BACKDATE_MINUTES)
  })

  it('负数 / 0 / NaN 当没填(停在现在),不是往未来记', () => {
    for (const bad of [-20, 0, NaN, Infinity]) {
      wipeClocks()
      const t = addTask({ title: `监控大盘 ${bad}` })
      clockIn(t.id, { minutesAgo: 60 })
      expect(backMin(clockOut(t.id, { minutesAgo: bad })!.end!), String(bad)).toBe(0)
    }
  })

  it('没有在跑的计时 → null(回填参数不该让它凭空造一段出来)', () => {
    wipeClocks()
    expect(clockOut(undefined, { minutesAgo: 180 })).toBeNull()
    expect(getSnapshot().clocks).toHaveLength(0)
  })
})

// docs/task-mcp-tools-proposal.md 的验收场景 1(合并重复待办):新建了一条重复待办、上面已经
// 计了 47 分钟 → 先把工时挪到原始待办,再把重复待办删掉(现在的删除是软删除,见上面那组)。
describe('reassignClockEntries:把历史工时挪到另一条待办', () => {
  function wipeClocks(): void {
    for (const id of new Set(getSnapshot().clocks.map((c) => c.taskId))) removeTask(id)
    emptyTrash()
    expect(getSnapshot().clocks).toHaveLength(0)
  }

  it('不传 clock_ids → 挪 from 名下的全部历史工时(验收场景 1:47 分钟原样带过去)', () => {
    wipeClocks()
    const dup = addTask({ title: '重复待办' })
    const original = addTask({ title: '原始待办' })
    clockIn(dup.id, { minutesAgo: 60 })
    clockOut(dup.id, { minutesAgo: 13 }) // 60 - 13 = 47 分钟
    const r = reassignClockEntries(dup.id, original.id)
    expect(r.ok).toBe(true)
    expect(r.moved).toHaveLength(1)
    expect(r.totalMinutes).toBe(47)
    expect(getSnapshot().clocks.filter((c) => c.taskId === dup.id)).toHaveLength(0)
    expect(getSnapshot().clocks.filter((c) => c.taskId === original.id)).toHaveLength(1)
  })

  it('传了 clock_ids → 只挪点名的那几条,其余留在原地', () => {
    wipeClocks()
    const a = addTask({ title: 'A' })
    const b = addTask({ title: 'B' })
    clockIn(a.id, { minutesAgo: 40 })
    const kept = clockOut(a.id, { minutesAgo: 20 })!
    clockIn(a.id, { minutesAgo: 15 })
    const moved = clockOut(a.id, { minutesAgo: 5 })!
    const r = reassignClockEntries(a.id, b.id, [moved.id])
    expect(r.ok).toBe(true)
    expect(r.moved?.map((c) => c.id)).toEqual([moved.id])
    expect(getSnapshot().clocks.find((c) => c.id === moved.id)?.taskId).toBe(b.id)
    expect(getSnapshot().clocks.find((c) => c.id === kept.id)?.taskId).toBe(a.id)
  })

  it('正在跑的那段被显式点名 → 拒绝,不是悄悄跳过', () => {
    wipeClocks()
    const a = addTask({ title: 'A' })
    const b = addTask({ title: 'B' })
    const open = clockIn(a.id)!
    const r = reassignClockEntries(a.id, b.id, [open.id])
    expect(r).toEqual({ ok: false, reason: 'active-clock', activeClockIds: [open.id] })
    expect(getSnapshot().clocks.find((c) => c.id === open.id)?.taskId).toBe(a.id)
  })

  it('批量模式(不传 clock_ids)静默跳过正在跑的那段,只挪已结束的', () => {
    wipeClocks()
    const a = addTask({ title: 'A' })
    const b = addTask({ title: 'B' })
    clockIn(a.id, { minutesAgo: 30 })
    clockOut(a.id, { minutesAgo: 10 })
    clockIn(a.id)
    const r = reassignClockEntries(a.id, b.id)
    expect(r.ok).toBe(true)
    expect(r.moved).toHaveLength(1)
    expect(getSnapshot().clocks.find((c) => c.taskId === a.id && c.end === null)).toBeDefined()
  })

  it('from/to 找不到待办,或两者相同 → 拒绝', () => {
    wipeClocks()
    const a = addTask({ title: 'A' })
    expect(reassignClockEntries('no-such', a.id)).toEqual({ ok: false, reason: 'from-not-found' })
    expect(reassignClockEntries(a.id, 'no-such')).toEqual({ ok: false, reason: 'to-not-found' })
    expect(reassignClockEntries(a.id, a.id)).toEqual({ ok: false, reason: 'same-task' })
  })

  it('from 名下没有匹配的历史工时 → no-match', () => {
    wipeClocks()
    const a = addTask({ title: 'A' })
    const b = addTask({ title: 'B' })
    expect(reassignClockEntries(a.id, b.id)).toEqual({ ok: false, reason: 'no-match' })
  })
})

// docs/task-mcp-tools-proposal.md 的验收场景 2(补记历史工时):用户说"昨天下午 2 点到 3 点半
// 一直在做 X",且此刻没有任何计时在进行 → 直接补一段闭区间,不用先 clockIn 再回填凑近似值。
describe('addTimeEntry:补记一段已结束的历史工时', () => {
  function wipeClocks(): void {
    for (const id of new Set(getSnapshot().clocks.map((c) => c.taskId))) removeTask(id)
    emptyTrash()
    expect(getSnapshot().clocks).toHaveLength(0)
  }
  const H = (mins: number): string => new Date(Date.now() - mins * 60_000).toISOString()

  it('补记一段闭区间(验收场景 2)', () => {
    wipeClocks()
    const t = addTask({ title: '昨天做的事' })
    const r = addTimeEntry(t.id, H(180), H(90))
    expect(r.ok).toBe(true)
    expect(r.entry?.end).not.toBeNull()
    expect(Math.round((Date.parse(r.entry!.end!) - Date.parse(r.entry!.start)) / 60_000)).toBe(90)
  })

  it('end 不晚于 start → 拒绝', () => {
    wipeClocks()
    const t = addTask({ title: 'X' })
    expect(addTimeEntry(t.id, H(60), H(90))).toEqual({ ok: false, reason: 'invalid-range' })
    expect(addTimeEntry(t.id, H(60), H(60))).toEqual({ ok: false, reason: 'invalid-range' })
  })

  it('不是合法 ISO 时间 → 拒绝', () => {
    wipeClocks()
    const t = addTask({ title: 'X' })
    expect(addTimeEntry(t.id, 'not-a-date', H(0))).toEqual({ ok: false, reason: 'invalid-range' })
  })

  it('单次时长超过 12 小时上限 → 拒绝(防手滑传错时间戳)', () => {
    wipeClocks()
    const t = addTask({ title: 'X' })
    expect(addTimeEntry(t.id, H(800), H(0))).toEqual({ ok: false, reason: 'too-long' })
  })

  it('待办不存在 → not-found', () => {
    expect(addTimeEntry('no-such', H(60), H(0))).toEqual({ ok: false, reason: 'not-found' })
  })

  it('和这条待办自己已有的历史工时重叠 → 拒绝', () => {
    wipeClocks()
    const t = addTask({ title: 'X' })
    addTimeEntry(t.id, H(120), H(60))
    const r = addTimeEntry(t.id, H(90), H(30))
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('overlap')
  })

  it('和全局当前活跃计时重叠(不管挂在哪条待办上)→ 拒绝', () => {
    wipeClocks()
    const running = addTask({ title: '正在做的事' })
    clockIn(running.id, { minutesAgo: 30 })
    const t = addTask({ title: '另一件事' })
    const r = addTimeEntry(t.id, H(60), H(10))
    expect(r.ok).toBe(false)
    expect(r.reason).toBe('overlap')
  })

  it('不检查跟别的待办已收掉的历史工时是否重叠(只看同一待办 + 全局活跃计时)', () => {
    wipeClocks()
    const other = addTask({ title: '别的待办' })
    addTimeEntry(other.id, H(120), H(60))
    const t = addTask({ title: '这条待办' })
    const r = addTimeEntry(t.id, H(90), H(30))
    expect(r.ok).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// v1 → v2 迁移:GTD 六档 → 两档 + 「等别人」旗标。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么值得单测:它跑在**用户已有的数据**上,只有一次机会。错一步的后果分两种,都不可逆:
//   ① 该迁的没迁 → 清单里留下一枚永远点不掉的陌生徽章(NEXT/SOMEDAY 已不在工作流里);
//   ② 迁多了 → 自己在设置里配过状态的人,一次升级把配置抹掉。
// 外加一条会**静默丢信息**的:WAITING 那些待办若直接改成 TODO 而不点旗标,"我在等谁回话"
// 就凭空消失了 —— 界面上看不出来,用户也无从知道为什么。

function snap(over: Partial<TasksSnapshot> = {}): TasksSnapshot {
  return {
    version: 2,
    tasks: [],
    clocks: [],
    workflow: { active: [...LEGACY_GTD_WORKFLOW.active], done: [...LEGACY_GTD_WORKFLOW.done] },
    ...over
  }
}
function t(id: string, state: string, over: Partial<OrgTask> = {}): OrgTask {
  return { id, title: id, state, tags: [], recurrence: null, createdAt: T0, source: { kind: 'manual' }, ...over }
}

describe('migrateLegacyGtd', () => {
  it('v2 及以后不再动手 —— 迁移只跑一次', () => {
    const s = snap({ tasks: [t('a', 'NEXT')] })
    expect(migrateLegacyGtd(s, 2)).toBe(false)
    expect(s.workflow.active).toEqual(LEGACY_GTD_WORKFLOW.active)
    expect(s.tasks[0]!.state).toBe('NEXT')
  })

  it('旧默认工作流 → 新默认(两档)', () => {
    const s = snap()
    expect(migrateLegacyGtd(s, 1)).toBe(true)
    expect(s.workflow).toEqual({ active: [...DEFAULT_WORKFLOW.active], done: [...DEFAULT_WORKFLOW.done] })
  })

  it('NEXT / SOMEDAY 回到 TODO(它们说的是日期,不是状态)', () => {
    const s = snap({ tasks: [t('a', 'NEXT'), t('b', 'SOMEDAY'), t('c', 'TODO')] })
    migrateLegacyGtd(s, 1)
    expect(s.tasks.map((x) => x.state)).toEqual(['TODO', 'TODO', 'TODO'])
    expect(s.tasks.every((x) => x.waiting !== true)).toBe(true)
  })

  // ⚠️ 这条是"别把信息弄丢"的闸:只改状态、不点旗标的话,这一条就红。
  it('WAITING 先点上「等别人」旗标,再改状态 —— 不能只改状态', () => {
    const s = snap({ tasks: [t('a', 'WAITING')] })
    migrateLegacyGtd(s, 1)
    expect(s.tasks[0]!.state).toBe('TODO')
    expect(s.tasks[0]!.waiting).toBe(true)
  })

  it('自定义的近义词也认(「等对方回话」「等外部」这类自己加的状态)', () => {
    const s = snap({ workflow: { active: ['TODO', 'NEXT', 'WAITING', 'SOMEDAY'], done: ['DONE', 'CANCELLED'] }, tasks: [t('a', '等对方回话')] })
    migrateLegacyGtd(s, 1)
    expect(s.tasks[0]!.waiting).toBe(true)
  })

  // ⚠️ 反向的闸:自己配过工作流的人,升级一个字都不许动。
  it('工作流被改过 → 一个字不动,任务也不动', () => {
    const s = snap({
      workflow: { active: ['TODO', 'DOING', 'WAITING'], done: ['DONE'] },
      tasks: [t('a', 'DOING'), t('b', 'WAITING')]
    })
    expect(migrateLegacyGtd(s, 1)).toBe(false)
    expect(s.workflow.active).toEqual(['TODO', 'DOING', 'WAITING'])
    expect(s.tasks.map((x) => x.state)).toEqual(['DOING', 'WAITING'])
    expect(s.tasks[1]!.waiting).toBeUndefined()
  })

  it('已完成态一个都不碰 —— 历史就是历史', () => {
    const s = snap({ tasks: [t('a', 'DONE', { closedAt: T0 }), t('b', 'CANCELLED')] })
    migrateLegacyGtd(s, 1)
    expect(s.tasks.map((x) => x.state)).toEqual(['DONE', 'CANCELLED'])
  })

  it('手改过 tasks.json 留下的孤儿状态也回到 active[0]', () => {
    const s = snap({ workflow: { active: ['TODO'], done: ['DONE'] }, tasks: [t('a', 'ZZZ')] })
    expect(migrateLegacyGtd(s, 1)).toBe(true)
    expect(s.tasks[0]!.state).toBe('TODO')
  })
})

describe('撤销要送回完成时刻', () => {
  it('update 收 closedAt:重开一条做完的再撤回去,完成时刻还是原来那一刻;给 null 就抹掉', () => {
    const task = addTask({ title: '上周做完的' })
    updateTask(task.id, { state: 'DONE', closedAt: T0 })
    expect(setTaskState(task.id, 'TODO')?.closedAt).toBeUndefined()
    expect(updateTask(task.id, { state: 'DONE', closedAt: T0 })).toMatchObject({ state: 'DONE', closedAt: T0 })
    const cleared = updateTask(task.id, { state: 'TODO', closedAt: null } as unknown as Partial<OrgTask>)
    expect(cleared?.closedAt).toBeUndefined()
  })
})

describe('「等别人」旗标存得住', () => {
  it('update 写得进、读得出,取消时字段清掉(不留 false)', () => {
    const task = addTask({ title: '等安全组回执' })
    updateTask(task.id, { waiting: true })
    expect(find(task.id)!.waiting).toBe(true)
    updateTask(task.id, { waiting: false })
    expect(find(task.id)!.waiting).toBeUndefined()
  })

  // ⚠️ 「落盘后重启还在不在」**不在这儿测** —— 这个文件把 fs 桩成了空 profile,coerceTask
  // 那条白名单根本没跑到(拿掉它这一组照样全绿,已做变异验证)。那道闸在离线 e2e 的 TF5:
  // 真写一份带 waiting 的 tasks.json、真重启、再断言它还在。
  it('会议也能标 —— 它是人标的旗子,同步不碰它', () => {
    const id = seedMeeting({}, 'ev-waiting')
    expect(updateTask(id, { waiting: true })).not.toBeNull()
    expect(find(id)!.waiting).toBe(true)
    // 再跑一次同步(= importTasks 重跑)不该把它抹掉
    seedMeeting({}, 'ev-waiting')
    expect(find(id)!.waiting).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 清单一变,旁观者当场收到(「需要你关注」靠它才不用等 30 秒那一跳)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这条订阅是修 2026-08-07 那个症状的:点「→明天」「✓完成」之后,抽屉里那条提醒要等注意力那
// 30 秒的 tick 才消失,用户看到的就是"点了没反应"。断掉它不会有任何报错 —— 只会静悄悄地回到
// 那个症状,所以值一条单测。
describe('清单变更的订阅', () => {
  it('增/改/完成/删 都通知,退订之后不再通知', () => {
    const seen: string[] = []
    const off = onTasksChanged(() => seen.push('!'))

    const t = addTask({ title: '写周报' })
    expect(seen, 'addTask').toHaveLength(1)

    updateTask(t.id, { scheduled: '2026-08-08T10:30:00+08:00' }) // ← 就是「→明天」那一下
    expect(seen, 'updateTask').toHaveLength(2)

    completeTask(t.id)
    expect(seen, 'completeTask').toHaveLength(3)

    off()
    addTask({ title: '退订之后' })
    expect(seen, '退订了就不该再收到').toHaveLength(3)
  })

  it('旁观者抛异常不影响写操作本身(勾掉一件事不该因为别人坏了而失败)', () => {
    const off = onTasksChanged(() => {
      throw new Error('旁观者炸了')
    })
    const t = addTask({ title: '照样加得进去' })
    expect(getSnapshot().tasks.some((x) => x.id === t.id)).toBe(true)
    off()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 跨实例的三方合并 —— 调试版和打包版共用同一份 tasks.json
// ─────────────────────────────────────────────────────────────────────────────
//
// 病根(2026-08-17 报的):`electron-vite dev` 和 `Selena.app` 的 `app.getName()` 都是
// package.json 里的 "selena",userData 因此是同一个目录。而 store 是"启动读一次进内存、之后
// 只改内存、落盘整份覆写" —— 于是调试版新建的待办在正式版里看不见,更糟的是正式版下一次写盘
// 会拿它启动时的旧快照把那条**整份盖掉**,无声无息。
//
// 合并的共同祖先(base)是"上一次与盘一致时的那份"。下面每条都是一种真会发生的交叉情形。
describe('threeWayById — 谁也盖不掉谁', () => {
  type Row = { id: string; v: number }
  const r = (id: string, v = 0): Row => ({ id, v })
  const ids = (rows: Row[]): string[] => rows.map((x) => x.id)

  it('**病根那条**:对方新增的待办,我写盘时不会把它盖掉', () => {
    const base = [r('a')]
    const mine = [r('a')] // 我启动时的世界,还没有 b
    const theirs = [r('a'), r('b')] // 另一个实例刚建的 b
    expect(ids(threeWayById(base, mine, theirs))).toEqual(['a', 'b'])
  })

  it('我新增的也留得住(合并不是"以盘为准"的重读)', () => {
    expect(ids(threeWayById([r('a')], [r('a'), r('mine')], [r('a')]))).toEqual(['a', 'mine'])
  })

  it('两边各加各的 → 都在,盘上的在前、我的追加在后', () => {
    expect(ids(threeWayById([r('a')], [r('a'), r('m')], [r('a'), r('t')]))).toEqual(['a', 't', 'm'])
  })

  it('我改过的留我的;我没碰过的留盘上的', () => {
    const base = [r('a', 0), r('b', 0)]
    const mine = [r('a', 9), r('b', 0)] // 我只改了 a
    const theirs = [r('a', 0), r('b', 7)] // 对方只改了 b
    expect(threeWayById(base, mine, theirs)).toEqual([r('a', 9), r('b', 7)])
  })

  it('同一条两边都改 → 取本进程的(正在发生的那次写优先)', () => {
    expect(threeWayById([r('a', 0)], [r('a', 1)], [r('a', 2)])).toEqual([r('a', 1)])
  })

  it('我删掉的不会被对方"复活"', () => {
    expect(ids(threeWayById([r('a'), r('b')], [r('a')], [r('a'), r('b')]))).toEqual(['a'])
  })

  it('对方删掉的也删 —— 哪怕我刚改过它(删除优先,否则删不掉的那条会反复复活)', () => {
    expect(ids(threeWayById([r('a'), r('b', 0)], [r('a'), r('b', 9)], [r('a')]))).toEqual(['a'])
  })

  it('base 为空(首次合并)时不会把任何一边判成"删除"', () => {
    expect(ids(threeWayById([], [r('m')], [r('t')]))).toEqual(['t', 'm'])
  })
})

describe('removeTimeEntries:删掉已结束的工时(时间栏「退回待对账」/ 撤回对账)', () => {
  it('删已结束的;在走的、会议同步物化的、不存在的进 refused,其余照删;重复 id 只算一次', () => {
    const a = addTask({ title: '删钟 A' })
    clockIn(a.id, { minutesAgo: 40 })
    const done = clockOut(a.id, { minutesAgo: 20 })!
    const running = clockIn(a.id)!
    importTasks([{ source: { kind: 'butler', externalId: 'rm-1' }, title: '同步来的', clockIntervals: [{ start: T0, end: '2026-07-30T10:30:00+08:00' }] }])
    const synced = getSnapshot().clocks.find((c) => c.id === 'imp:butler:rm-1#0')!
    expect(synced).toBeDefined()
    const r = removeTimeEntries([done.id, running.id, synced.id, 'nope', done.id, 42])
    expect(r.removed.map((c) => c.id)).toEqual([done.id])
    expect(r.refused).toEqual([
      { id: running.id, reason: 'active' },
      { id: synced.id, reason: 'synced' },
      { id: 'nope', reason: 'not-found' }
    ])
    const ids = getSnapshot().clocks.map((c) => c.id)
    expect(ids).not.toContain(done.id)
    expect(ids).toContain(running.id)
    expect(ids).toContain(synced.id)
    clockOut(a.id)
  })

  it('垃圾入参 ⇒ 什么都不删', () => {
    const before = getSnapshot().clocks.length
    expect(removeTimeEntries('x')).toEqual({ removed: [], refused: [] })
    expect(removeTimeEntries(null)).toEqual({ removed: [], refused: [] })
    expect(getSnapshot().clocks.length).toBe(before)
  })
})
