import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ─────────────────────────────────────────────────────────────────────────────
// 日结对账卡:出卡 / 建议 / 落账 / ignored 存储 / 出卡时机。
// ─────────────────────────────────────────────────────────────────────────────
//
// 时间线、绑定两层一律 mock 成**我们自己造的**返回值;外来证据走真的 evidence-sources(推 + 拉)。
// 待办引擎也 mock 成内存版:要钉的是"对账卡怎么调它、怎么翻译它的 reason",不是它自己的重叠规则
// (那个有 tasks 自己的测试)。ignored 存储走**真的**磁盘(临时目录),坏文件容忍要真读才算数。
//
// 最值得钉的几条:
//  * pendingDays 不调模型、不拉证据 —— 渲染层把它当随手调的接口;
//  * 模型给的东西 fail-closed:不在候选里 / 抛错 ⇒ null,卡照出;
//  * 消息正文只进 prompt,不进卡;
//  * 同一段不重复问模型,段变长了才重问。

const h = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  powerMonitor: { getSystemIdleTime: () => 0, getSystemIdleState: () => 'active' }
}))

// ── 时间线(桩)──────────────────────────────────────────────────────────────
// readDay 回一行"这是哪天"的记号;segmentDay 按记号从 `segsByDay` 取段,再去掉被 ignored / 钟
// 盖住的 —— 和真实现的语义对齐到"丢过 / 记过的段不再出现"这一层,够钉落账之后的行为了。
type Seg = {
  id: string
  start: string
  end: string
  minutes: number
  context: import('../shared/activity').ActivityContext
  titles: string[]
}
const segsByDay: Record<string, Seg[]> = {}
const timeline = vi.hoisted(() => ({
  readDay: vi.fn(),
  segmentDay: vi.fn()
}))
vi.mock('./activity-timeline', () => ({
  readDay: timeline.readDay,
  // timelineForDay 会走到 activity-view 的 buildTimelineView,它只要这一个;桩行 `YYYY-MM-DDT00:00` 能解。
  minuteMs: (m: string) => {
    const r = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)$/.exec(m)
    return r ? new Date(+r[1], +r[2] - 1, +r[3], +r[4], +r[5]).getTime() : null
  },
  segmentDay: timeline.segmentDay,
  contextOf: () => null,
  contextKey: (c: { kind: string }) => c.kind
}))

const bindings = vi.hoisted(() => ({ boundTaskFor: vi.fn(), bindProject: vi.fn() }))
vi.mock('./activity-bindings', () => bindings)

const model = vi.hoisted(() => ({ askOnce: vi.fn(), modelUnconfiguredWarning: vi.fn() }))
vi.mock('./ask-once', () => ({ askOnce: model.askOnce }))
vi.mock('./model-config', () => ({ modelUnconfiguredWarning: model.modelUnconfiguredWarning }))

const proj = vi.hoisted(() => ({
  base: [{ id: 'p1', name: 'Selena 主仓', kind: 'local', dir: '/home/me/selena-node' }] as Array<{ id: string; name: string; kind: string; dir: string }>,
  list: [] as Array<{ id: string; name: string; kind: string; dir: string }>
}))
vi.mock('./projects', () => ({
  listProjects: () => ({ projects: proj.list, currentProjectId: 'p1' })
}))

// 工作时间段:默认两段 10:00–12:30、14:00–19:00(午饭空当 12:30–14:00)。
const sched = vi.hoisted(() => ({ workSpans: [{ start: 600, end: 750 }, { start: 840, end: 1140 }] }))
vi.mock('./task-sched-prefs', () => ({ getSchedPrefs: () => ({ workSpans: sched.workSpans }) }))

const out = vi.hoisted(() => ({ notifyEvent: vi.fn(), broadcast: vi.fn() }))
vi.mock('./notify-event', () => ({ notifyEvent: out.notifyEvent }))
vi.mock('./fanout', () => ({ broadcast: out.broadcast }))

// ── 待办引擎(内存版)────────────────────────────────────────────────────────
import type { ClockEntry, OrgTask, TasksSnapshot } from '../shared/tasks'
const eng = vi.hoisted(() => ({
  snap: null as unknown as TasksSnapshot,
  addTask: vi.fn(),
  addTimeEntry: vi.fn(),
  removeTask: vi.fn(),
  removeTimeEntries: vi.fn(),
  reassignClockEntries: vi.fn()
}))
vi.mock('./tasks', () => ({
  getSnapshot: () => eng.snap,
  addTask: eng.addTask,
  addTimeEntry: eng.addTimeEntry,
  removeTask: eng.removeTask,
  removeTimeEntries: eng.removeTimeEntries,
  reassignClockEntries: eng.reassignClockEntries,
  // task-autotag 顶层会引到这几个,给个空壳。
  onTasksChanged: () => () => undefined,
  updateTask: () => null,
  clockIn: () => null,
  clockOut: () => null
}))

import {
  CARD_MAX_AGE_DAYS,
  EVIDENCE_PROVIDE_TIMEOUT_MS,
  LONG_AWAY_MS,
  MAX_CANDIDATES,
  MAX_NEW_TITLE,
  DROP_GUESS,
  _resetReconcileForTest,
  applyDecisions,
  buildCard,
  editClock,
  undoLedger,
  buildSuggestPrompt,
  candidateTasks,
  coerceIgnored,
  ignoredFor,
  isCardDay,
  noticeText,
  parseSuggestions,
  pendingDays,
  planNotice,
  pruneIgnored,
  tickReconcileTrigger,
  timelineForDay,
  neighborsOf,
  mentions,
  projectMentions,
  legacyLarkEvidence,
  localGuess
} from './activity-reconcile'
import { CH } from '../shared/api/channels'
import { registerEvidenceProvider, resetEvidenceForTest, setEvidence, type EvidenceProvider } from './evidence-sources'

/** 常驻的一个拉取提供者:默认什么都不给,用来断言「这条路径拉没拉证据」。 */
const pull = vi.fn<EvidenceProvider>()

const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

// ── 夹具 ────────────────────────────────────────────────────────────────────

const NOW = new Date(2026, 9, 27, 18, 0, 0).getTime()
const DAY = '2026-10-27'
const iso = (hh: number, mm: number, d = 27): string => new Date(2026, 9, d, hh, mm).toISOString()

const task = (id: string, extra: Partial<OrgTask> = {}): OrgTask =>
  ({ id, title: id, state: 'TODO', tags: [], recurrence: null, createdAt: iso(8, 0, 1), source: { kind: 'manual' }, ...extra }) as OrgTask

const SEG_SELENA: Seg = {
  id: '2026-10-27T09:00',
  start: iso(9, 0),
  end: iso(9, 40),
  minutes: 40,
  context: { kind: 'selena', projectId: 'p1' },
  titles: []
}
const SEG_BROWSER: Seg = {
  id: '2026-10-27T10:00',
  start: iso(10, 0),
  end: iso(10, 30),
  minutes: 30,
  context: { kind: 'browser', app: 'Chrome', host: 'github.com' },
  titles: ['Fix LSP diag · PR #12']
}
const SEG_LARK: Seg = {
  id: '2026-10-27T11:00',
  start: iso(11, 0),
  end: iso(11, 20),
  minutes: 20,
  context: { kind: 'im' },
  titles: []
}

const SECRET_MSG = '这是一条只该进 prompt 的消息正文-XYZZY'
const TOKEN_NOTE = '会议链接 https://vc.feishu.cn/j/123?disposable_login_token=SEKRIT_TOKEN 记得带电脑'

function freshSnap(): TasksSnapshot {
  return {
    version: 2,
    workflow: { active: ['TODO'], done: ['DONE', 'CANCELLED'] },
    tasks: [
      task('t-lsp', { title: '修 LSP 诊断' }),
      task('t-week', { title: '写周报', notes: TOKEN_NOTE }),
      task('t-done', { title: '已经办完的', state: 'DONE' }),
      task('t-trash', { title: '回收站里的', deletedAt: iso(8, 0) })
    ],
    clocks: [{ id: 'c0', taskId: 't-lsp', start: iso(8, 0, 26), end: iso(9, 0, 26) }]
  }
}

/** 模型回包:按 prompt 里的段别名找对应段,回 `pick(段原 id)` 给的别名。 */
function answerBy(pick: (segId: string) => string | null) {
  return async (_slot: string, prompt: string): Promise<string> => {
    const obj: Record<string, string | null> = {}
    for (const m of prompt.matchAll(/^\[(S\d+)\] (\d\d:\d\d)/gm)) {
      const seg = [SEG_SELENA, SEG_BROWSER, SEG_LARK, ...(segsByDay[DAY] ?? [])].find((s) => {
        const d = new Date(s.start)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` === m[2]
      })
      obj[m[1]] = seg ? pick(seg.id) : null
    }
    return '好的:\n' + JSON.stringify(obj)
  }
}

beforeEach(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'selena-reconcile-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  _resetReconcileForTest()
  for (const k of Object.keys(segsByDay)) delete segsByDay[k]
  segsByDay[DAY] = [SEG_SELENA, SEG_BROWSER, SEG_LARK]
  eng.snap = freshSnap()
  proj.list = [...proj.base]

  timeline.readDay.mockReset().mockImplementation((day: string) => [{ k: 'away', m: `${day}T00:00` }])
  timeline.segmentDay
    .mockReset()
    .mockImplementation((lines: Array<{ m: string }>, clocks: ClockEntry[], ignored: Array<{ start: string; end: string }>) => {
      const day = lines[0]?.m.slice(0, 10) ?? ''
      return (segsByDay[day] ?? []).filter(
        (s) => !ignored.some((r) => r.start === s.start && r.end === s.end) && !clocks.some((c) => c.start === s.start && c.end === s.end)
      )
    })
  bindings.boundTaskFor.mockReset().mockReturnValue(null)
  bindings.bindProject.mockReset().mockReturnValue(true)
  resetEvidenceForTest()
  pull.mockReset().mockResolvedValue({ items: [], notes: [] })
  registerEvidenceProvider('px', pull)
  model.askOnce.mockReset().mockResolvedValue('{}')
  model.modelUnconfiguredWarning.mockReset().mockReturnValue(null)
  out.notifyEvent.mockReset()
  out.broadcast.mockReset()
  eng.addTask.mockReset().mockImplementation((input: { title: string; projectId?: string }) => {
    const t = task(`t-new-${eng.snap.tasks.length}`, { title: input.title, ...(input.projectId ? { projectId: input.projectId } : {}) })
    eng.snap.tasks.push(t)
    return t
  })
  eng.removeTask.mockReset().mockReturnValue({ ok: true })
  eng.removeTimeEntries.mockReset().mockImplementation((ids: string[]) => {
    const removed = eng.snap.clocks.filter((c) => ids.includes(c.id))
    eng.snap.clocks = eng.snap.clocks.filter((c) => !ids.includes(c.id))
    return { removed, refused: ids.filter((id) => !removed.some((c) => c.id === id)).map((id) => ({ id, reason: 'not-found' })) }
  })
  eng.reassignClockEntries.mockReset().mockImplementation((_from: string, to: string, ids: string[]) => {
    for (const c of eng.snap.clocks) if (ids.includes(c.id)) c.taskId = to
    return { ok: true }
  })
  eng.addTimeEntry.mockReset().mockImplementation((taskId: string, start: string, end: string) => {
    const entry = { id: `c-${eng.snap.clocks.length}`, taskId, start, end }
    eng.snap.clocks.push(entry)
    return { ok: true, entry }
  })
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(h.userData, { recursive: true, force: true })
})

// ── pendingDays ─────────────────────────────────────────────────────────────

describe('pendingDays:横幅用,便宜', () => {
  it('今天 + 往前 2 天,有段的天才回;更早的不看', async () => {
    segsByDay['2026-10-25'] = [{ ...SEG_LARK, id: '2026-10-25T11:00', start: iso(11, 0, 25), end: iso(11, 20, 25) }]
    segsByDay['2026-10-24'] = [{ ...SEG_LARK, id: '2026-10-24T11:00', start: iso(11, 0, 24), end: iso(11, 20, 24) }]
    expect(await pendingDays()).toEqual([
      { day: '2026-10-25', segments: 1, minutes: 20 },
      { day: DAY, segments: 3, minutes: 90 }
    ])
  })

  it('不调模型、不拉证据、不问绑定', async () => {
    await pendingDays()
    expect(model.askOnce).not.toHaveBeenCalled()
    expect(model.modelUnconfiguredWarning).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
    expect(bindings.boundTaskFor).not.toHaveBeenCalled()
  })

  it('segmentDay 拿到的是当天的 clocks + ignored + now', async () => {
    await pendingDays()
    const call = timeline.segmentDay.mock.calls.find((c) => (c[0] as Array<{ m: string }>)[0]?.m.startsWith(DAY))
    expect(call?.[1]).toBe(eng.snap.clocks)
    expect(call?.[2]).toEqual([])
    expect(call?.[3]).toBe(NOW)
  })
})

describe('timelineForDay:时间栏画待对账块用', () => {
  it('slots = 卡上那几段的位置,selena 段带项目名;不调模型 / 不拉证据 / 不问绑定', () => {
    const v = timelineForDay(DAY)
    expect(v.slots).toEqual([
      { ...SEG_SELENA, context: { kind: 'selena', projectId: 'p1', projectName: 'Selena 主仓' } },
      SEG_BROWSER,
      SEG_LARK
    ])
    expect(v.pending).toEqual({ segments: 3, minutes: 90 })
    expect(model.askOnce).not.toHaveBeenCalled()
    expect(pull).not.toHaveBeenCalled()
    expect(bindings.boundTaskFor).not.toHaveBeenCalled()
  })

  it('丢过 / 记过的段不在 slots 里', async () => {
    await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'drop' }])
    expect(timelineForDay(DAY).slots?.map((s) => s.id)).toEqual([SEG_SELENA.id, SEG_LARK.id])
  })

  it('超出对账窗口的日子不带 slots', () => {
    expect(timelineForDay('2026-09-01').slots).toBeUndefined()
  })
})

// ── 出卡 ────────────────────────────────────────────────────────────────────

describe('buildCard:日期闸', () => {
  it.each(['', '2026-10-28', '2026-9-27', '2026-02-30', '../../etc', `2026-09-${String(27 - 1).padStart(2, '0')}`])('%s ⇒ 空卡,什么都不调', async (day) => {
    const card = await buildCard(day)
    expect(card.segments).toEqual([])
    expect(pull).not.toHaveBeenCalled()
    expect(model.askOnce).not.toHaveBeenCalled()
  })

  it(`边界:${CARD_MAX_AGE_DAYS} 天前那天还能开,再早一天不行`, () => {
    expect(isCardDay('2026-09-27', NOW)).toBe(true)
    expect(isCardDay('2026-09-26', NOW)).toBe(false)
    expect(isCardDay(DAY, NOW)).toBe(true)
  })
})

describe('buildCard:证据与建议', () => {
  it('selena 段补上项目名;推来的证据按段 ±5 分钟取,最多 8 条', async () => {
    setEvidence('im', [
      // 10:54 在浏览器段(+5 到 10:35)和这段(-5 从 10:55)的窗口之间,哪段都不该有;10:56 落进这段。
      { at: iso(10, 54), source: '某 IM', kind: 'msg', label: '边外' },
      { at: iso(10, 56), source: '某 IM', kind: 'msg', label: '边内' },
      ...Array.from({ length: 12 }, (_, i) => ({ at: iso(11, i), source: '某 IM', kind: 'msg' as const, label: `张三${i}` }))
    ])
    const card = await buildCard(DAY)
    expect(card.segments[0].context).toEqual({ kind: 'selena', projectId: 'p1', projectName: 'Selena 主仓' })
    expect(card.segments[2].evidence).toHaveLength(8)
    expect(card.segments[2].evidence?.[0]?.label).toBe('边内')
    expect(JSON.stringify(card)).not.toContain('边外')
    // 旧字段照填(旧 iOS 包把它当非可选数组解),且不带它不认的 source
    expect(card.segments[2].lark).toHaveLength(8)
    expect(card.segments[2].lark[0]).toEqual({ at: iso(10, 56), kind: 'msg', label: '边内' })
    expect(pull).toHaveBeenCalledTimes(1)
  })

  it('有绑定 ⇒ by:binding,而且这一段不进 prompt', async () => {
    bindings.boundTaskFor.mockImplementation((ctx: { kind: string }) => (ctx.kind === 'selena' ? 't-lsp' : null))
    const card = await buildCard(DAY)
    expect(card.segments[0].suggestion).toEqual({ taskId: 't-lsp', by: 'binding' })
    const prompt = String(model.askOnce.mock.calls[0][1])
    expect(prompt).not.toContain('09:00–09:40')
    expect(prompt).toContain('10:00–10:30')
  })

  it('一张卡只调一次模型,slot 是 tasktag;候选内的别名 ⇒ by:model', async () => {
    model.askOnce.mockImplementation(answerBy((id) => (id === SEG_BROWSER.id ? 'T1' : null)))
    const card = await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(1)
    expect(model.askOnce.mock.calls[0][0]).toBe('tasktag')
    expect(model.modelUnconfiguredWarning).toHaveBeenCalledWith('tasktag', { slot: 'tasktag' })
    // 候选按最近计时排,t-lsp 昨天计过 ⇒ T1。
    expect(card.segments[1].suggestion).toEqual({ taskId: 't-lsp', by: 'model' })
    expect(card.segments[0].suggestion).toBeNull()
  })

  it('模型给出候选外的东西(T99 / 真 id / 已完成的那件)⇒ null', async () => {
    model.askOnce.mockResolvedValue('{"S1":"T99","S2":"t-lsp","S3":"t-done"}')
    const card = await buildCard(DAY)
    expect(card.segments.map((s) => s.suggestion)).toEqual([null, null, null])
  })

  it('模型抛错 ⇒ 建议全 null,卡照出;而且不缓存(下次再问)', async () => {
    model.askOnce.mockRejectedValue(new Error('timeout'))
    const card = await buildCard(DAY)
    expect(card.segments).toHaveLength(3)
    expect(card.segments.every((s) => s.suggestion === null)).toBe(true)
    await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(2)
  })

  it('网关这一格没配模型 ⇒ 不调 askOnce,卡照出', async () => {
    model.modelUnconfiguredWarning.mockReturnValue('没配')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const card = await buildCard(DAY)
    warn.mockRestore()
    expect(model.askOnce).not.toHaveBeenCalled()
    expect(card.segments).toHaveLength(3)
  })

  it('建议缓存:第二次打开不调模型;段变长(end 变了)才只为那一段重问', async () => {
    model.askOnce.mockImplementation(answerBy((id) => (id === SEG_BROWSER.id ? 'T1' : null)))
    await buildCard(DAY)
    const again = await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(1)
    expect(again.segments[1].suggestion).toEqual({ taskId: 't-lsp', by: 'model' })

    segsByDay[DAY] = [SEG_SELENA, SEG_BROWSER, { ...SEG_LARK, end: iso(11, 45), minutes: 45 }]
    await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(2)
    const prompt = String(model.askOnce.mock.calls[1][1])
    expect(prompt).toContain('11:00–11:45')
    expect(prompt).not.toContain('10:00–10:30')
  })

  it('缓存里猜的那件后来办完了 ⇒ 不再推荐', async () => {
    model.askOnce.mockImplementation(answerBy((id) => (id === SEG_BROWSER.id ? 'T1' : null)))
    await buildCard(DAY)
    eng.snap.tasks[0].state = 'DONE'
    const again = await buildCard(DAY)
    expect(again.segments[1].suggestion).toBeNull()
  })

  it('同一天连开两次(第一次还没出完)⇒ 只调一次模型', async () => {
    model.askOnce.mockImplementation(answerBy(() => null))
    const [a, b] = await Promise.all([buildCard(DAY), buildCard(DAY)])
    expect(a.segments).toHaveLength(3)
    expect(b.segments).toHaveLength(3)
    expect(model.askOnce).toHaveBeenCalledTimes(1)
  })

  it('消息正文进 prompt,但不出现在返回的卡里;登录票据不进 prompt', async () => {
    pull.mockResolvedValue({ items: [], notes: [{ at: iso(11, 5), where: '张三', text: SECRET_MSG }] })
    setEvidence('im', [{ at: iso(11, 5), source: '某 IM', kind: 'msg', label: '张三' }])
    const card = await buildCard(DAY)
    const prompt = String(model.askOnce.mock.calls[0][1])
    expect(prompt).toContain(SECRET_MSG)
    expect(JSON.stringify(card)).not.toContain('XYZZY')
    expect(prompt).not.toContain('SEKRIT_TOKEN')
    expect(prompt).toContain('记得带电脑')
    // 只落在它所在的那一段(11:05 在 IM 段里,不在 09:00 那段)。
    const selenaBlock = prompt.split('[S2]')[0]
    expect(selenaBlock).not.toContain('XYZZY')
  })

  it('★ 插件现拉的证据:按整天窗口问一次;items 按段落进卡(带来源名),notes 只进 prompt', async () => {
    const asked: Array<[number, number]> = []
    registerEvidenceProvider('pa', async (from, to) => {
      asked.push([from, to])
      return {
        items: [{ at: iso(11, 3), kind: 'msg', label: '王五', source: '某 IM' }],
        notes: [{ at: iso(11, 4), where: '项目群', text: '插件给的正文-PLUGHH' }]
      }
    })
    model.askOnce.mockResolvedValue('{}')
    const card = await buildCard(DAY)
    const t0 = new Date(2026, 9, 27).getTime()
    expect(asked).toEqual([[t0 - 5 * 60_000, t0 + 24 * 3600_000 + 5 * 60_000]])
    expect(card.segments[2].evidence).toEqual([{ at: iso(11, 3), kind: 'msg', label: '王五', source: '某 IM' }])
    expect(card.segments[1].evidence).toEqual([])
    const prompt = String(model.askOnce.mock.calls[0][1])
    expect(prompt).toContain('11:04 发给「项目群」:插件给的正文-PLUGHH')
    expect(prompt.split('[S2]')[0]).not.toContain('PLUGHH')
    expect(JSON.stringify(card)).not.toContain('PLUGHH')
  })

  it('★ 插件提供者挂住了 ⇒ 最多等 8 秒,卡照出', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(NOW)
    registerEvidenceProvider('pa', () => new Promise(() => undefined))
    let done = false
    const p = buildCard(DAY).then((c) => {
      done = true
      return c
    })
    await vi.advanceTimersByTimeAsync(EVIDENCE_PROVIDE_TIMEOUT_MS - 100)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    expect((await p).segments).toHaveLength(3)
  })

  it('没有候选待办 ⇒ 不问模型', async () => {
    eng.snap.tasks = []
    await buildCard(DAY)
    expect(model.askOnce).not.toHaveBeenCalled()
  })
})

describe('候选待办与 prompt', () => {
  it('去掉已完成 / 回收站;最近计过时的排前;最多 40 条', () => {
    const snap = freshSnap()
    for (let i = 0; i < 50; i++) snap.tasks.push(task(`t-x${i}`, { createdAt: iso(8, 0, 2) }))
    const c = candidateTasks(snap)
    expect(c).toHaveLength(MAX_CANDIDATES)
    expect(c[0].id).toBe('t-lsp')
    expect(c.map((t) => t.id)).not.toContain('t-done')
    expect(c.map((t) => t.id)).not.toContain('t-trash')
  })

  it('日历会议排在非会议后面,而且只留当天的', () => {
    const snap = freshSnap()
    const cal = { kind: 'feishu-calendar', externalId: 'e' }
    snap.tasks.push(
      task('t-meet-today', { title: '今天的会', source: cal, mirror: MEETING_MIRROR, scheduled: iso(14, 0), createdAt: iso(23, 0, 1) }),
      task('t-meet-old', { title: '上周的会', source: cal, mirror: MEETING_MIRROR, scheduled: iso(14, 0, 7) })
    )
    snap.clocks.push({ id: 'c-m', taskId: 't-meet-today', start: iso(14, 0), end: iso(15, 0) })
    const ids = candidateTasks(snap, MAX_CANDIDATES, DAY).map((t) => t.id)
    expect(ids).not.toContain('t-meet-old')
    expect(ids[ids.length - 1]).toBe('t-meet-today') // 计过时、新建得晚,也排在非会议后面
    expect(ids.slice(0, 2)).toEqual(['t-lsp', 't-week'])
  })

  it('prompt 模板:规则 + 候选别名 + 段证据', () => {
    const { prompt, segAlias, taskAlias } = buildSuggestPrompt(
      [
        {
          seg: SEG_BROWSER,
          context: SEG_BROWSER.context,
          evidence: [{ at: iso(10, 5), source: '飞书', kind: 'doc', label: 'Q4 规划' }],
          messages: [{ at: iso(10, 6), chat: '李四', text: '看下 https://x.com/a?token=1 这个' }]
        }
      ],
      [task('t-a', { title: '修 LSP 诊断' })]
    )
    expect(segAlias.get('S1')).toBe(SEG_BROWSER.id)
    expect(taskAlias.get('T1')).toBe('t-a')
    expect(prompt).toContain('- T1:修 LSP 诊断')
    expect(prompt).toContain('[S1] 10:00–10:30,30 分钟')
    expect(prompt).toContain('浏览器 Chrome,网站 github.com')
    // 标题也过 stripUrls(没标题的页面,浏览器拿 URL 当标题 —— 可能带票据),副作用是 `·` 变空格。
    expect(prompt).toContain('窗口标题:Fix LSP diag PR #12')
    expect(prompt).toContain('  飞书:10:05 打开文档「Q4 规划」')
    expect(prompt).toContain('10:06 发给「李四」:看下 这个')
    expect(prompt).not.toContain('token=1')
  })

  it('parseSuggestions:垃圾回包 ⇒ 全 null', () => {
    const seg = new Map([['S1', 'seg-1']])
    const tk = new Map([['T1', 't-1']])
    expect(parseSuggestions('我觉得是 T1', seg, tk).get('seg-1')).toBeNull()
    expect(parseSuggestions('{"S1": 1}', seg, tk).get('seg-1')).toBeNull()
    expect(parseSuggestions('{"S1": "T1"', seg, tk).get('seg-1')).toBeNull()
    expect(parseSuggestions('```json\n{"S1": "T1"}\n```', seg, tk).get('seg-1')).toBe('t-1')
  })
})

// ── 落账 ────────────────────────────────────────────────────────────────────

describe('applyDecisions', () => {
  it('assign:按现算的段起止记;做完发 pendingChanged', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-lsp' }])
    expect(r).toEqual({ applied: 1, failed: [], undo: { removeClocks: ['c-1'], unignore: [], trashTasks: [] } })
    expect(eng.addTimeEntry).toHaveBeenCalledWith('t-lsp', SEG_BROWSER.start, SEG_BROWSER.end)
    expect(out.broadcast).toHaveBeenCalledWith(CH.activity.pendingChanged, null)
    expect(bindings.bindProject).not.toHaveBeenCalled()
  })

  it('bind 只对 selena 段生效', async () => {
    await applyDecisions(DAY, [
      { segmentId: SEG_SELENA.id, action: 'assign', taskId: 't-lsp', bind: true },
      { segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-week', bind: true }
    ])
    expect(bindings.bindProject).toHaveBeenCalledTimes(1)
    expect(bindings.bindProject).toHaveBeenCalledWith('p1', 't-lsp')
  })

  it('bind 没勾 ⇒ 不绑', async () => {
    await applyDecisions(DAY, [{ segmentId: SEG_SELENA.id, action: 'assign', taskId: 't-lsp', bind: 'yes' }])
    expect(bindings.bindProject).not.toHaveBeenCalled()
  })

  it('new:去空白、截 200 字;selena 段带 projectId,别的不带', async () => {
    const long = '  ' + '长'.repeat(300) + '  '
    const r = await applyDecisions(DAY, [
      { segmentId: SEG_SELENA.id, action: 'new', title: long },
      { segmentId: SEG_BROWSER.id, action: 'new', title: ' 看 PR ' }
    ])
    expect(r.applied).toBe(2)
    expect(eng.addTask.mock.calls[0][0]).toEqual({ title: '长'.repeat(MAX_NEW_TITLE), projectId: 'p1' })
    expect(eng.addTask.mock.calls[1][0]).toEqual({ title: '看 PR' })
    expect(eng.addTimeEntry.mock.calls[1]).toEqual([eng.snap.tasks[eng.snap.tasks.length - 1].id, SEG_BROWSER.start, SEG_BROWSER.end])
  })

  it('new 的标题全是空白 ⇒ 失败,不建待办', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_SELENA.id, action: 'new', title: '   ' }])
    expect(r.applied).toBe(0)
    expect(r.failed).toHaveLength(1)
    expect(eng.addTask).not.toHaveBeenCalled()
  })

  it('drop:记进 ignored,之后这段不再出现', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'drop' }])
    expect(r.applied).toBe(1)
    expect(ignoredFor(DAY)).toEqual([{ start: SEG_LARK.start, end: SEG_LARK.end }])
    expect((await pendingDays()).find((p) => p.day === DAY)?.segments).toBe(2)
    expect(eng.addTimeEntry).not.toHaveBeenCalled()
  })

  it('段已经不在了 ⇒ failed + 中文原因', async () => {
    await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-lsp' }])
    const r = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-week' }])
    expect(r.applied).toBe(0)
    expect(r.failed[0].reason).toContain('这段已经不在了(可能已经被记过)')
  })

  it('overlap ⇒ 说清和哪件、哪段撞了', async () => {
    eng.addTimeEntry.mockReturnValueOnce({
      ok: false,
      reason: 'overlap',
      overlapWith: { taskId: 't-week', start: iso(10, 10), end: iso(10, 20) }
    })
    const r = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-week' }])
    expect(r.failed[0].reason).toContain('这件待办自己')
    expect(r.failed[0].reason).toContain('10:10–10:20')

    eng.addTimeEntry.mockReturnValueOnce({ ok: false, reason: 'overlap', overlapWith: { taskId: 't-lsp', start: iso(10, 25), end: null } })
    const r2 = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-week' }])
    expect(r2.failed[0].reason).toContain('「修 LSP 诊断」从 10:25 起正在计时')
    expect(r2.failed[0].reason).toContain('先停掉那个钟')
  })

  it('每条独立成败;形状不对的单独失败', async () => {
    eng.addTimeEntry.mockReturnValueOnce({ ok: false, reason: 'not-found' })
    const r = await applyDecisions(DAY, [
      { segmentId: SEG_SELENA.id, action: 'assign', taskId: 't-gone' },
      { segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-lsp' },
      { segmentId: SEG_LARK.id, action: 'explode' },
      'junk',
      null,
      { segmentId: 42, action: 'drop' }
    ])
    expect(r.applied).toBe(1)
    expect(r.failed).toHaveLength(5)
    expect(r.failed[0]).toEqual({ segmentId: SEG_SELENA.id, reason: expect.stringContaining('找不到') })
  })

  it('同一段一次提交里出现两次 ⇒ 只认第一次', async () => {
    const r = await applyDecisions(DAY, [
      { segmentId: SEG_LARK.id, action: 'drop' },
      { segmentId: SEG_LARK.id, action: 'assign', taskId: 't-lsp' }
    ])
    expect(r.applied).toBe(1)
    expect(r.failed[0].reason).toContain('两次')
    expect(eng.addTimeEntry).not.toHaveBeenCalled()
  })

  it('回收站里的待办 ⇒ 不记', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'assign', taskId: 't-trash' }])
    expect(r.failed[0].reason).toContain('回收站')
    expect(eng.addTimeEntry).not.toHaveBeenCalled()
  })

  it('decisions 不是数组 / 日期不对', async () => {
    expect(await applyDecisions(DAY, 'nope')).toEqual({ applied: 0, failed: [] })
    const r = await applyDecisions('2026-10-28', [{ segmentId: SEG_LARK.id, action: 'drop' }])
    expect(r.applied).toBe(0)
    expect(r.failed[0].segmentId).toBe(SEG_LARK.id)
  })
})

// ── ignored 存储 ────────────────────────────────────────────────────────────

describe('ignored 存储', () => {
  const file = (): string => join(h.userData, 'activity', 'ignored.json')

  it('坏文件 ⇒ 当空,不抛;下一次写照常', async () => {
    mkdirSync(join(h.userData, 'activity'), { recursive: true })
    writeFileSync(file(), '{not json')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(ignoredFor(DAY)).toEqual([])
    const r = await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'drop' }])
    err.mockRestore()
    expect(r.applied).toBe(1)
    expect(ignoredFor(DAY)).toHaveLength(1)
  })

  it('坏条目逐条扔掉,不连坐', () => {
    const raw = {
      [DAY]: [{ start: iso(9, 0), end: iso(9, 30) }, { start: 'x', end: iso(9, 0) }, { start: iso(9, 30), end: iso(9, 0) }, 7, null],
      '2026-13-01': [{ start: iso(9, 0), end: iso(9, 30) }],
      '2026-10-26': 'nope'
    }
    expect(coerceIgnored(raw)).toEqual({ [DAY]: [{ start: iso(9, 0), end: iso(9, 30) }] })
    expect(coerceIgnored([1, 2])).toEqual({})
    expect(coerceIgnored(null)).toEqual({})
  })

  it('写的时候删掉 30 天前的日期', async () => {
    mkdirSync(join(h.userData, 'activity'), { recursive: true })
    const old = { start: iso(9, 0, 1), end: iso(9, 30, 1) }
    writeFileSync(
      file(),
      JSON.stringify({ '2026-09-01': [old], '2026-09-26': [old], '2026-09-27': [old], '2026-10-26': [old] })
    )
    await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'drop' }])
    const saved = JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
    expect(Object.keys(saved).sort()).toEqual(['2026-09-27', '2026-10-26', DAY])
    expect(pruneIgnored({ '2026-09-26': [old] }, NOW)).toEqual({})
  })

  it('文件不在 ⇒ []', () => {
    expect(existsSync(file())).toBe(false)
    expect(ignoredFor(DAY)).toEqual([])
  })
})

// ── 触发器 ───────────────────────────────────────────────────────────────────

describe('出卡时机', () => {
  const T0 = NOW - 3 * 3600_000

  async function awayThenBack(awayMs: number): Promise<void> {
    vi.setSystemTime(T0)
    await tickReconcileTrigger(T0, 'here')
    vi.setSystemTime(T0 + awayMs / 2)
    await tickReconcileTrigger(T0 + awayMs / 2, 'away')
    vi.setSystemTime(T0 + awayMs)
    await tickReconcileTrigger(T0 + awayMs, 'here')
  }

  it('离开 59 分钟回来 ⇒ 不通知', async () => {
    await awayThenBack(59 * 60_000)
    expect(out.notifyEvent).not.toHaveBeenCalled()
  })

  it('离开 60 分钟回来 ⇒ 通知一次,并发 pendingChanged;不填 attentionItem', async () => {
    await awayThenBack(LONG_AWAY_MS)
    expect(out.notifyEvent).toHaveBeenCalledTimes(1)
    const ev = out.notifyEvent.mock.calls[0][0] as Record<string, unknown>
    expect(ev['key']).toBe(`reconcile:${DAY}`)
    expect(ev['level']).toBe('warn')
    expect(ev['target']).toEqual({ kind: 'tasks' })
    expect('attentionItem' in ev).toBe(false)
    expect(String(ev['body'])).toContain('3 段')
    expect(String(ev['body'])).toContain('对账卡')
    expect(out.broadcast).toHaveBeenCalledWith(CH.activity.pendingChanged, null)
  })

  it('过夜(中间一跳都没有)也算', async () => {
    vi.setSystemTime(T0)
    await tickReconcileTrigger(T0, 'here')
    vi.setSystemTime(T0 + 10 * 3600_000)
    await tickReconcileTrigger(T0 + 10 * 3600_000, 'here')
    expect(out.notifyEvent).toHaveBeenCalledTimes(1)
  })

  it('同一份 pending 不重复通知;变了才再说', async () => {
    await awayThenBack(LONG_AWAY_MS)
    const t1 = T0 + 3 * LONG_AWAY_MS
    vi.setSystemTime(t1)
    await tickReconcileTrigger(t1, 'here')
    expect(out.notifyEvent).toHaveBeenCalledTimes(1)
    segsByDay[DAY] = [SEG_SELENA, SEG_BROWSER]
    const t2 = t1 + LONG_AWAY_MS
    vi.setSystemTime(t2)
    await tickReconcileTrigger(t2, 'here')
    expect(out.notifyEvent).toHaveBeenCalledTimes(2)
  })

  it('总共不到 15 分钟 ⇒ 不通知', async () => {
    segsByDay[DAY] = [{ ...SEG_LARK, minutes: 14 }]
    await awayThenBack(2 * LONG_AWAY_MS)
    expect(out.notifyEvent).not.toHaveBeenCalled()
  })

  it('没见过他(启动后第一跳)不算回来', async () => {
    await tickReconcileTrigger(NOW, 'here')
    expect(out.notifyEvent).not.toHaveBeenCalled()
  })

  it('planNotice / noticeText 纯函数', () => {
    const p = [
      { day: '2026-10-26', segments: 2, minutes: 70 },
      { day: DAY, segments: 1, minutes: 20 }
    ]
    expect(planNotice(p, null).notify).toBe(true)
    expect(planNotice(p, planNotice(p, null).sig).notify).toBe(false)
    expect(planNotice([{ day: DAY, segments: 1, minutes: 14 }], null).notify).toBe(false)
    expect(planNotice([{ day: DAY, segments: 1, minutes: 15 }], null).notify).toBe(true)
    const t = noticeText([...p].reverse(), NOW)
    expect(t.key).toBe('reconcile:2026-10-26')
    expect(t.title).toBe('有 1 小时 30 分钟还没记到待办上')
    expect(t.body).toContain('昨天、今天共 3 段')
  })
})

// ── 休息时间 / 丢弃建议 / 撤回 / 改钟(2026-11-18)────────────────────────────────

const awaySeg = (hh: number, mm: number, minutes: number): Seg => ({
  id: `2026-10-27T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  start: iso(hh, mm),
  end: new Date(new Date(2026, 9, 27, hh, mm).getTime() + minutes * 60_000).toISOString(),
  minutes,
  context: { kind: 'away' },
  titles: []
})

describe('休息时间里的离开段:规则直接建议丢掉,不送模型', () => {
  it('午饭(12:40–13:40)、下班后(19:30–20:30)⇒ drop by rule;工作时间里的离开照旧问模型', async () => {
    const lunch = awaySeg(12, 40, 60)
    const evening = awaySeg(19, 30, 60)
    const work = awaySeg(15, 0, 30)
    segsByDay[DAY] = [SEG_BROWSER, lunch, work, evening]
    vi.setSystemTime(new Date(2026, 9, 27, 22, 0).getTime())
    model.askOnce.mockImplementation(answerBy(() => null))
    const card = await buildCard(DAY)
    const by = new Map(card.segments.map((s) => [s.id, s]))
    expect(by.get(lunch.id)?.drop).toEqual({ by: 'rule', why: '午饭时间离开电脑' })
    expect(by.get(evening.id)?.drop).toEqual({ by: 'rule', why: '下班后离开电脑' })
    expect(by.get(work.id)?.drop).toBeUndefined()
    expect(by.get(SEG_BROWSER.id)?.drop).toBeUndefined()
    // 规则判了的段不进 prompt(省 token,也免得模型对着没证据的段乱指);工作时间那段进。
    const prompt = model.askOnce.mock.calls[0][1] as string
    expect(prompt).not.toMatch(/12:40–13:40/)
    expect(prompt).not.toMatch(/19:30–20:30/)
    expect(prompt).toMatch(/15:00–15:30/)
    expect(prompt).toMatch(/工作时间是 10:00–12:30、14:00–19:00/)
  })

  it('时间线 slots 上就带着规则那条(时间栏不调模型也能显示)', () => {
    segsByDay[DAY] = [SEG_BROWSER, awaySeg(12, 40, 60)]
    const v = timelineForDay(DAY)
    expect(v.slots?.map((s) => s.drop)).toEqual([undefined, { by: 'rule', why: '午饭时间离开电脑' }])
  })

  it('工作时间段改了,规则跟着走:午饭空当挪到 12:00–13:00', () => {
    sched.workSpans = [{ start: 540, end: 720 }, { start: 780, end: 1080 }]
    try {
      segsByDay[DAY] = [awaySeg(14, 0, 60)]
      expect(timelineForDay(DAY).slots?.[0].drop).toBeUndefined() // 14:00 在新口径下已经是下午上班
      segsByDay[DAY] = [awaySeg(18, 30, 60)]
      expect(timelineForDay(DAY).slots?.[0].drop).toEqual({ by: 'rule', why: '下班后离开电脑' })
    } finally {
      sched.workSpans = [{ start: 600, end: 750 }, { start: 840, end: 1140 }]
    }
  })
})

describe('手机段(锁着电脑、手机 app 在前台,2026-11-22)', () => {
  const phoneSeg = (hh: number, mm: number, minutes: number, projectId?: string): Seg => ({
    ...awaySeg(hh, mm, minutes),
    context: projectId ? { kind: 'phone', projectId } : { kind: 'phone' }
  })

  // ★ 主线:夜里在手机上推项目的那段,不被规则丢掉;项目有绑定就按绑定建议,和桌面 selena 段同一个判法。
  it('夜里的手机段:不走规则丢掉;项目有绑定 ⇒ by:binding,补上项目名', async () => {
    bindings.boundTaskFor.mockImplementation((ctx: { kind: string; projectId?: string }) => (ctx.kind === 'selena' && ctx.projectId === 'p1' ? 't-lsp' : null))
    const night = phoneSeg(22, 30, 40, 'p1')
    segsByDay[DAY] = [SEG_BROWSER, night]
    vi.setSystemTime(new Date(2026, 9, 27, 23, 30).getTime())
    const card = await buildCard(DAY)
    const got = card.segments.find((x) => x.id === night.id)
    expect(got?.drop).toBeUndefined()
    expect(got?.suggestion).toEqual({ taskId: 't-lsp', by: 'binding' })
    expect(got?.context).toEqual({ kind: 'phone', projectId: 'p1', projectName: 'Selena 主仓' })
    expect(timelineForDay(DAY).slots?.find((x) => x.id === night.id)?.drop).toBeUndefined()
  })

  it('没绑定 / 没项目的手机段送模型;prompt 里说清楚是手机上用 Selena,而且不许 DROP', async () => {
    const a = phoneSeg(21, 0, 30, 'p1')
    const b = phoneSeg(22, 0, 20)
    segsByDay[DAY] = [a, b]
    vi.setSystemTime(new Date(2026, 9, 27, 23, 30).getTime())
    model.askOnce.mockImplementation(answerBy(() => null))
    await buildCard(DAY)
    const prompt = String(model.askOnce.mock.calls[0][1])
    expect(prompt).toContain('在手机上用 Selena 做项目「Selena 主仓」')
    expect(prompt).toContain('在手机上用 Selena(没打开具体对话)')
    expect(prompt).toMatch(/在手机上用 Selena」的段.*不要\*\*写 DROP/)
  })

  it('模型不照办、对手机段回了 DROP ⇒ 不挂丢弃建议(首次和走缓存都一样);同一卡里别的段照旧听', async () => {
    const ph = phoneSeg(22, 0, 20)
    segsByDay[DAY] = [SEG_LARK, ph]
    vi.setSystemTime(new Date(2026, 9, 27, 23, 30).getTime())
    model.askOnce.mockImplementation(answerBy(() => 'DROP'))
    const card = await buildCard(DAY)
    expect(card.segments.find((x) => x.id === ph.id)?.drop).toBeUndefined()
    expect(card.segments.find((x) => x.id === SEG_LARK.id)?.drop).toEqual({ by: 'model', why: '助理看着不像工作' })
    const again = await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(1)
    expect(again.segments.find((x) => x.id === ph.id)?.drop).toBeUndefined()
  })
})

describe('模型可以回 DROP', () => {
  it('parseSuggestions:"DROP"(大小写/空白不敏感)⇒ DROP_GUESS;别的不在别名表里的照旧 null', () => {
    const seg = new Map([['S1', 'a'], ['S2', 'b'], ['S3', 'c']])
    const tk = new Map([['T1', 't-1']])
    const m = parseSuggestions('{"S1": " drop ", "S2": "T1", "S3": "DISCARD"}', seg, tk)
    expect(m.get('a')).toBe(DROP_GUESS)
    expect(m.get('b')).toBe('t-1')
    expect(m.get('c')).toBeNull()
  })

  it('出卡:模型说 DROP ⇒ drop by model,suggestion 为 null;再开一次走缓存不重问', async () => {
    model.askOnce.mockImplementation(answerBy((id) => (id === SEG_LARK.id ? 'DROP' : null)))
    const card = await buildCard(DAY)
    const lk = card.segments.find((s) => s.id === SEG_LARK.id)
    expect(lk?.drop).toEqual({ by: 'model', why: '助理看着不像工作' })
    expect(lk?.suggestion).toBeNull()
    const again = await buildCard(DAY)
    expect(model.askOnce).toHaveBeenCalledTimes(1)
    expect(again.segments.find((s) => s.id === SEG_LARK.id)?.drop).toEqual({ by: 'model', why: '助理看着不像工作' })
  })

  it('prompt 里说清楚 DROP 怎么用', async () => {
    await buildCard(DAY)
    const prompt = model.askOnce.mock.calls[0][1] as string
    expect(prompt).toMatch(/"DROP"/)
    expect(prompt).toMatch(/下班后、夜里、午饭/)
  })
})

describe('撤回:applyDecisions 回 undo,undoLedger 照单执行', () => {
  it('drop 的 undo 把 ignored 拿回来,那段重新上卡', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'drop' }])
    expect(r.undo?.unignore).toEqual([{ day: DAY, start: SEG_LARK.start, end: SEG_LARK.end }])
    expect((await pendingDays()).find((p) => p.day === DAY)?.segments).toBe(2)
    expect(undoLedger(r.undo)).toEqual({ ok: true, failed: [] })
    expect(ignoredFor(DAY)).toEqual([])
    expect((await pendingDays()).find((p) => p.day === DAY)?.segments).toBe(3)
  })

  it('new 的 undo:先删钟,再把新建的那条挪进回收站', async () => {
    const r = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'new', title: '看 PR' }])
    const created = eng.snap.tasks[eng.snap.tasks.length - 1].id
    expect(r.undo).toEqual({ removeClocks: ['c-1'], unignore: [], trashTasks: [created] })
    undoLedger(r.undo)
    expect(eng.removeTimeEntries).toHaveBeenCalledWith(['c-1'])
    expect(eng.removeTask).toHaveBeenCalledWith(created)
    expect(eng.removeTimeEntries.mock.invocationCallOrder[0]).toBeLessThan(eng.removeTask.mock.invocationCallOrder[0])
  })

  it('一条都没落上 ⇒ 不带 undo;UNTRUSTED 入参(垃圾 / 越界日期)不抛、什么都不做', async () => {
    eng.addTimeEntry.mockReturnValueOnce({ ok: false, reason: 'not-found' })
    const r = await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'assign', taskId: 't-lsp' }])
    expect(r.undo).toBeUndefined()
    expect(undoLedger(null)).toEqual({ ok: true, failed: [] })
    expect(undoLedger({ unignore: [{ day: '../../etc', start: 'x', end: 'y' }], removeClocks: [42] })).toEqual({ ok: true, failed: [] })
    expect(eng.removeTimeEntries).not.toHaveBeenCalled()
  })

  it('删不掉的钟报一句人话', () => {
    eng.removeTimeEntries.mockReturnValueOnce({ removed: [], refused: [{ id: 'cx', reason: 'active' }] })
    expect(undoLedger({ removeClocks: ['cx'] })).toEqual({ ok: false, failed: ['有一段钟还在走,先停掉再撤。'] })
  })
})

describe('editClock:时间栏上改一块已记的钟', () => {
  beforeEach(() => {
    eng.snap.clocks.push(
      { id: 'c-done', taskId: 't-lsp', start: iso(15, 0), end: iso(15, 40) },
      { id: 'c-run', taskId: 't-lsp', start: iso(17, 0), end: null },
      { id: 't-week#e1', taskId: 't-week', start: iso(16, 0), end: iso(16, 30) }
    )
  })

  it('reassign ⇒ 改挂,undo 是挪回原来那件', () => {
    const r = editClock({ clockId: 'c-done', op: 'reassign', taskId: 't-week' })
    expect(r).toEqual({ ok: true, undo: { reassign: [{ clockId: 'c-done', taskId: 't-lsp' }] } })
    expect(eng.reassignClockEntries).toHaveBeenCalledWith('t-lsp', 't-week', ['c-done'])
    expect(out.broadcast).toHaveBeenCalledWith(CH.activity.pendingChanged, null)
    undoLedger(r.undo)
    expect(eng.snap.clocks.find((c) => c.id === 'c-done')?.taskId).toBe('t-lsp')
  })

  it('unclock ⇒ 删掉,undo 是按原起止补回', () => {
    // 采样器那 40 分钟都记到了:退回后整段重新出现,不带 returned
    segsByDay[DAY] = [...segsByDay[DAY], { id: `${DAY}T15:00`, start: iso(15, 0), end: iso(15, 40), minutes: 40, context: { kind: 'im' }, titles: [] }]
    const r = editClock({ clockId: 'c-done', op: 'unclock' })
    expect(r).toEqual({ ok: true, undo: { addClocks: [{ taskId: 't-lsp', start: iso(15, 0), end: iso(15, 40) }] } })
    expect(eng.snap.clocks.some((c) => c.id === 'c-done')).toBe(false)
    undoLedger(r.undo)
    expect(eng.addTimeEntry).toHaveBeenCalledWith('t-lsp', iso(15, 0), iso(15, 40))
  })

  it('在走的钟 / 会议同步物化的 / 不存在的 / 垃圾入参 ⇒ 拒,不碰引擎', () => {
    expect(editClock({ clockId: 'c-run', op: 'unclock' }).reason).toMatch(/还在走/)
    expect(editClock({ clockId: 't-week#e1', op: 'reassign', taskId: 't-lsp' }).reason).toMatch(/会议同步/)
    expect(editClock({ clockId: 'nope', op: 'unclock' }).reason).toMatch(/不在了/)
    expect(editClock({ clockId: 'c-done', op: 'reassign' }).reason).toMatch(/没选/)
    expect(editClock({ clockId: 'c-done', op: 'explode' }).reason).toMatch(/不认识/)
    expect(editClock('x').ok).toBe(false)
    expect(eng.reassignClockEntries).not.toHaveBeenCalled()
    expect(eng.removeTimeEntries).not.toHaveBeenCalled()
  })
})

// ── 2026-11-18 第二轮:提醒扣掉建议丢掉 / 已丢掉 / 习惯 / 退回模拟 / 启发式 ──────────────────

describe('建议丢掉的那部分不算进提醒', () => {
  it('pendingDays 带 suggestDrop;planNotice / noticeText 只按剩下的说话', async () => {
    vi.setSystemTime(new Date(2026, 9, 27, 23, 0).getTime())
    segsByDay[DAY] = [{ ...SEG_LARK }, awaySeg(19, 30, 180)]
    const p = (await pendingDays()).find((x) => x.day === DAY)
    expect(p).toEqual({ day: DAY, segments: 2, minutes: 200, suggestDrop: { segments: 1, minutes: 180 } })
    const n = noticeText([p!], Date.now())
    expect(n.title).toBe('有 20 分钟还没记到待办上')
    expect(n.body).toMatch(/共 1 段/)
    expect(planNotice([p!], null).notify).toBe(true)
  })

  it('只剩建议丢掉的 ⇒ 不通知;签名不受建议丢掉的分钟变化影响', () => {
    const onlyRest = [{ day: DAY, segments: 1, minutes: 480, suggestDrop: { segments: 1, minutes: 480 } }]
    expect(planNotice(onlyRest, null).notify).toBe(false)
    const a = planNotice([{ day: DAY, segments: 2, minutes: 520, suggestDrop: { segments: 1, minutes: 480 } }], null).sig
    const b = planNotice([{ day: DAY, segments: 2, minutes: 530, suggestDrop: { segments: 1, minutes: 490 } }], null).sig
    expect(a).toBe(b)
  })
})

describe('timelineForDay:已丢掉的区间', () => {
  it('按开始时间排好带出来;找回之后就没了', async () => {
    await applyDecisions(DAY, [{ segmentId: SEG_LARK.id, action: 'drop' }])
    await applyDecisions(DAY, [{ segmentId: SEG_BROWSER.id, action: 'drop' }])
    expect(timelineForDay(DAY).ignored).toEqual([
      { start: SEG_BROWSER.start, end: SEG_BROWSER.end },
      { start: SEG_LARK.start, end: SEG_LARK.end }
    ])
    undoLedger({ unignore: [{ day: DAY, start: SEG_LARK.start, end: SEG_LARK.end }] })
    expect(timelineForDay(DAY).ignored).toEqual([{ start: SEG_BROWSER.start, end: SEG_BROWSER.end }])
  })
})

describe('按习惯建议丢掉:落账记连击,之后不再问模型', () => {
  const bili = (hh: number, d = 27): Seg => ({
    id: `2026-10-${d}T${hh}:00`,
    start: iso(hh, 0, d),
    end: iso(hh, 30, d),
    minutes: 30,
    context: { kind: 'browser', app: 'Chrome', host: 'bilibili.com' },
    titles: ['某个视频']
  })

  it('同一网站下班后连丢 3 次 ⇒ 第 4 次出现时 slots / 卡上都带 habit,不进 prompt', async () => {
    vi.setSystemTime(new Date(2026, 9, 27, 23, 30).getTime())
    for (const d of [25, 26, 27]) {
      segsByDay[`2026-10-${d}`] = [bili(20, d)]
      const r = await applyDecisions(`2026-10-${d}`, [{ segmentId: bili(20, d).id, action: 'drop' }])
      expect(r.applied).toBe(1)
    }
    segsByDay[DAY] = [SEG_BROWSER, bili(21)]
    const slot = timelineForDay(DAY).slots?.find((s) => s.id === bili(21).id)
    expect(slot?.drop).toEqual({ by: 'habit', why: '工作时间以外的 bilibili.com 你最近连续丢了 3 次' })
    model.askOnce.mockImplementation(answerBy(() => null))
    const card = await buildCard(DAY)
    expect(card.segments.find((s) => s.id === bili(21).id)?.drop?.by).toBe('habit')
    expect(model.askOnce.mock.calls[0][1]).not.toMatch(/21:00–21:30/)
    expect((await pendingDays()).find((p) => p.day === DAY)?.suggestDrop).toEqual({ segments: 1, minutes: 30 })
  })

  it('算给过一次就清零', async () => {
    vi.setSystemTime(new Date(2026, 9, 27, 23, 30).getTime())
    for (const d of [24, 25, 26]) {
      segsByDay[`2026-10-${d}`] = [bili(20, d)]
      await applyDecisions(`2026-10-${d}`, [{ segmentId: bili(20, d).id, action: 'drop' }])
    }
    segsByDay[DAY] = [bili(20)]
    await applyDecisions(DAY, [{ segmentId: bili(20).id, action: 'assign', taskId: 't-lsp' }])
    segsByDay[DAY] = [bili(21)]
    expect(timelineForDay(DAY).slots?.[0].drop).toBeUndefined()
  })
})

describe('editClock unclock:先模拟退回后会不会重新出现', () => {
  beforeEach(() => {
    eng.snap.clocks.push({ id: 'c-x', taskId: 't-lsp', start: iso(10, 0), end: iso(10, 40) })
  })

  it('采样器一分钟都没记到 ⇒ 拒,不删', () => {
    segsByDay[DAY] = [SEG_LARK]
    const r = editClock({ clockId: 'c-x', op: 'unclock' })
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/采样器没记到/)
    expect(eng.removeTimeEntries).not.toHaveBeenCalled()
  })

  it('只记到一部分(40 分钟里回来 30)⇒ 删,带 returned', () => {
    segsByDay[DAY] = [SEG_BROWSER] // 10:00–10:30
    const r = editClock({ clockId: 'c-x', op: 'unclock' })
    expect(r).toMatchObject({ ok: true, returned: 30 })
    expect(eng.snap.clocks.some((c) => c.id === 'c-x')).toBe(false)
  })

  it('模拟时去掉的是这一条钟,别的钟照旧盖着', () => {
    segsByDay[DAY] = [{ ...SEG_BROWSER, start: iso(10, 0), end: iso(10, 40), minutes: 40 }]
    // 另一条一模一样起止的钟还在 ⇒ 这段退回后仍被盖住 ⇒ 0 分钟
    eng.snap.clocks.push({ id: 'c-y', taskId: 't-week', start: iso(10, 0), end: iso(10, 40) })
    expect(editClock({ clockId: 'c-x', op: 'unclock' }).ok).toBe(false)
  })
})

// ── 启发式 ──

const short = (hh: number, mm: number, minutes: number, context: Seg['context'] = { kind: 'im' }, titles: string[] = []): Seg => ({
  id: `${DAY}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  start: iso(hh, mm),
  end: new Date(new Date(2026, 9, 27, hh, mm).getTime() + minutes * 60_000).toISOString(),
  minutes,
  context,
  titles
})

describe('neighborsOf', () => {
  const tasks = [task('a'), task('b'), task('meet', { source: { kind: 'feishu-calendar' } as OrgTask['source'], mirror: MEETING_MIRROR }), task('gone', { deletedAt: iso(8, 0) })]
  const seg = { start: iso(14, 0), end: iso(14, 8) }
  it('前一段在 2 分钟内停、后一段在 2 分钟内开 ⇒ 都认;隔远了不认', () => {
    const clocks: ClockEntry[] = [
      { id: '1', taskId: 'a', start: iso(13, 0), end: iso(13, 59) },
      { id: '2', taskId: 'b', start: iso(14, 9), end: iso(15, 0) }
    ]
    expect(neighborsOf(seg, clocks, tasks)).toEqual({ prev: { taskId: 'a', end: iso(13, 59) }, next: { taskId: 'b', start: iso(14, 9) } })
    expect(neighborsOf({ start: iso(14, 5), end: iso(14, 6) }, clocks, tasks)).toEqual({})
  })
  it('后面那段钟还在走也算;日历会议 / 回收站里的不算', () => {
    expect(neighborsOf(seg, [{ id: '1', taskId: 'a', start: iso(14, 8), end: null }], tasks).next?.taskId).toBe('a')
    expect(neighborsOf(seg, [{ id: '1', taskId: 'meet', start: iso(14, 8), end: iso(15, 0) }], tasks)).toEqual({})
    expect(neighborsOf(seg, [{ id: '1', taskId: 'gone', start: iso(14, 8), end: iso(15, 0) }], tasks)).toEqual({})
  })
})

describe('mentions / projectMentions', () => {
  it('英文按词边界,中文直接包含', () => {
    expect(mentions('selena-node · pull request', 'selena')).toBe(true)
    expect(mentions('fix selena: lsp', 'selena')).toBe(true)
    expect(mentions('selenaria', 'selena')).toBe(false)
    expect(mentions('aselena', 'selena')).toBe(false)
    expect(mentions('【运营平台】周会纪要', '运营平台')).toBe(true)
  })

  it('窗口标题 / 网站 / 飞书会话 / 他发消息的会话名都能提到;名下没在办的不算', () => {
    const refs = [
      { id: 'p1', name: 'Selena', terms: ['selena'] },
      { id: 'p2', name: '运营平台', terms: ['运营平台'] },
      { id: 'p3', name: 'Orphan', terms: ['orphan'] }
    ]
    const taskOf = (id: string): string | null => ({ p1: 't-lsp', p2: 't-week' })[id] ?? null
    const seg = short(15, 0, 8, { kind: 'browser', app: 'Chrome', host: 'github.com' }, ['Selena · PR #12 · orphan'])
    const hits = projectMentions({ seg, context: seg.context, evidence: [], messages: [] }, refs, taskOf)
    expect(hits.map((x) => [x.projectId, x.taskId])).toEqual([['p1', 't-lsp']])
    expect(hits[0].where).toMatch(/^窗口标题「/)
    const lk = short(15, 0, 8)
    const viaLark = projectMentions({ seg: lk, context: lk.context, evidence: [{ at: iso(15, 1), source: '飞书', kind: 'msg', label: '运营平台开发群' }], messages: [] }, refs, taskOf)
    expect(viaLark).toEqual([{ projectId: 'p2', name: '运营平台', where: '飞书会话「运营平台开发群」', taskId: 't-week' }])
    const viaMsg = projectMentions({ seg: lk, context: lk.context, evidence: [], messages: [{ at: iso(15, 1), chat: 'selena 吐槽群', text: 'x' }] }, refs, taskOf)
    expect(viaMsg[0]?.projectId).toBe('p1')
  })

  it('证据的出处说法来自生产方的 source;不认识的 kind 只说名字', () => {
    const lk = short(15, 0, 8)
    const refs2 = [{ id: 'p2', name: '运营平台', terms: ['运营平台'] }] as never
    const taskOf = (): string => 't-week'
    const hit = projectMentions({ seg: lk, context: lk.context, evidence: [{ at: iso(15, 1), source: '某 IM', kind: 'msg', label: '运营平台群' }], messages: [] }, refs2, taskOf)
    expect(hit[0]?.where).toBe('某 IM会话「运营平台群」')
    const odd = projectMentions({ seg: lk, context: lk.context, evidence: [{ at: iso(15, 1), kind: 'ticket', label: '运营平台-123' }], messages: [] }, refs2, taskOf)
    expect(odd[0]?.where).toBe('「运营平台-123」')
  })

  it('legacyLarkEvidence:只留 msg / doc,去掉 source', () => {
    expect(
      legacyLarkEvidence([
        { at: 'a', source: 'X', kind: 'msg', label: '1' },
        { at: 'b', kind: 'ticket', label: '2' },
        { at: 'c', kind: 'doc', label: '3' }
      ])
    ).toEqual([
      { at: 'a', kind: 'msg', label: '1' },
      { at: 'c', kind: 'doc', label: '3' }
    ])
  })
})

describe('localGuess', () => {
  const active = new Set(['a', 'b'])
  const titleOf = (id: string): string => ({ a: '甲', b: '乙' })[id] ?? '?'
  const seg = short(14, 0, 8)
  it('项目线索唯一 ⇒ via project;指向两件不同的 ⇒ 不选,退回去看前后', () => {
    const p = { projectId: 'p1', name: 'Selena', where: '网站 github.com', taskId: 'a' }
    expect(localGuess({ seg, context: seg.context, projects: [p] }, active, titleOf)).toEqual({ taskId: 'a', by: 'model', via: 'project', why: '网站 github.com提到了项目「Selena」' })
    const two = [p, { ...p, projectId: 'p2', taskId: 'b' }]
    expect(localGuess({ seg, context: seg.context, projects: two, neighbors: { next: { taskId: 'b', start: iso(14, 8) } } }, active, titleOf)?.via).toBe('neighbor')
  })
  it(`短段(≤ 10 分钟):前后同一件 ⇒ 它;否则后面那件;长段 / 离开段 / 后面那件已办完 ⇒ null`, () => {
    const both = { prev: { taskId: 'a', end: iso(14, 0) }, next: { taskId: 'a', start: iso(14, 8) } }
    expect(localGuess({ seg, context: seg.context, neighbors: both }, active, titleOf)?.why).toMatch(/夹在「甲」的两段钟中间/)
    const nextOnly = { prev: { taskId: 'a', end: iso(14, 0) }, next: { taskId: 'b', start: iso(14, 8) } }
    expect(localGuess({ seg, context: seg.context, neighbors: nextOnly }, active, titleOf)).toMatchObject({ taskId: 'b', via: 'neighbor' })
    expect(localGuess({ seg, context: seg.context, neighbors: { prev: both.prev } }, active, titleOf)).toBeNull()
    const long = short(14, 0, 11)
    expect(localGuess({ seg: long, context: long.context, neighbors: nextOnly }, active, titleOf)).toBeNull()
    const away = short(14, 0, 8, { kind: 'away' })
    expect(localGuess({ seg: away, context: away.context, neighbors: nextOnly }, active, titleOf)).toBeNull()
    expect(localGuess({ seg, context: seg.context, neighbors: nextOnly }, new Set(['a']), titleOf)).toBeNull()
  })
})

describe('出卡:启发式先喂模型,模型没给结果再本地兜底', () => {
  it('短段紧挨着后面的钟:prompt 带「前后」;模型回 null ⇒ via neighbor;那件不在最近 40 条里也补进候选', async () => {
    eng.snap.tasks.push(task('t-old', { title: '很久没计时的那件', createdAt: iso(8, 0, 1) }))
    // 塞满 40 条计时更近的候选,把 t-old 挤出最近 40 条
    for (let i = 0; i < MAX_CANDIDATES; i++) {
      eng.snap.tasks.push(task(`t-f${i}`, { createdAt: iso(9, i, 26) }))
      eng.snap.clocks.push({ id: `c-f${i}`, taskId: `t-f${i}`, start: iso(17, i % 60), end: iso(17, (i % 60) + 1) })
    }
    expect(candidateTasks(eng.snap, MAX_CANDIDATES, DAY).some((t) => t.id === 't-old')).toBe(false)
    eng.snap.clocks.push({ id: 'c-next', taskId: 't-old', start: iso(15, 8), end: iso(16, 0) })
    const gap = short(15, 0, 8)
    segsByDay[DAY] = [gap]
    model.askOnce.mockImplementation(answerBy(() => null))
    const card = await buildCard(DAY)
    const prompt = model.askOnce.mock.calls[0][1] as string
    expect(prompt).toMatch(/前后:后面紧跟 T\d+「很久没计时的那件」的钟\(15:08 开\)/)
    expect(card.segments[0].suggestion).toEqual({ taskId: 't-old', by: 'model', via: 'neighbor', why: '只有 8 分钟,紧挨着后面的「很久没计时的那件」—— 多半是忘了开钟' })
  })

  it('模型给了别的 ⇒ 听模型的(不覆盖)', async () => {
    eng.snap.clocks.push({ id: 'c-next', taskId: 't-week', start: iso(15, 8), end: iso(16, 0) })
    const gap = short(15, 0, 8)
    segsByDay[DAY] = [gap]
    model.askOnce.mockImplementation(answerBy(() => null))
    model.askOnce.mockImplementation(async (_s: string, prompt: string) => {
      const m = /- (T\d+):修 LSP 诊断/.exec(prompt)
      return JSON.stringify({ S1: m?.[1] ?? null })
    })
    const card = await buildCard(DAY)
    expect(card.segments[0].suggestion).toEqual({ taskId: 't-lsp', by: 'model' })
  })

  it('窗口标题提到项目(目录名 selena-node)⇒ prompt 带「线索」;模型没问成也按项目兜底', async () => {
    bindings.boundTaskFor.mockImplementation((ctx: { kind: string; projectId?: string }) => (ctx.kind === 'selena' && ctx.projectId === 'p1' ? 't-lsp' : null))
    const seg = short(15, 0, 40, { kind: 'browser', app: 'Chrome', host: 'github.com' }, ['me/selena-node Pull Request #88'])
    segsByDay[DAY] = [seg]
    model.askOnce.mockImplementation(answerBy(() => null))
    await buildCard(DAY)
    expect(model.askOnce.mock.calls[0][1]).toMatch(/线索:窗口标题「me\/selena-node Pull Request #88」提到了项目「Selena 主仓」,它名下在办的是 T\d+「修 LSP 诊断」/)
    _resetReconcileForTest()
    model.askOnce.mockRejectedValue(new Error('boom'))
    const card = await buildCard(DAY)
    expect(card.segments[0].suggestion).toMatchObject({ taskId: 't-lsp', by: 'model', via: 'project' })
    expect(card.segments[0].suggestion?.why).toMatch(/提到了项目「Selena 主仓」/)
  })

  it('飞书群名提到项目也算;默认名「项目 3」/ 托管项目的目录名不当线索', async () => {
    proj.list = [
      { id: 'p2', name: '运营平台', kind: 'local', dir: '/x/ops' },
      { id: 'p3', name: '项目 3', kind: 'managed', dir: '/data/managed/abc123def' }
    ]
    bindings.boundTaskFor.mockImplementation((ctx: { kind: string; projectId?: string }) => (ctx.kind === 'selena' ? 't-week' : null))
    setEvidence('im', [{ at: iso(11, 5), source: '飞书', kind: 'msg', label: '运营平台需求群' }])
    model.askOnce.mockImplementation(answerBy(() => null))
    const card = await buildCard(DAY)
    const lk = card.segments.find((s) => s.id === SEG_LARK.id)
    expect(lk?.suggestion).toMatchObject({ taskId: 't-week', via: 'project', why: '飞书会话「运营平台需求群」提到了项目「运营平台」' })
    expect(model.askOnce.mock.calls[0][1]).not.toMatch(/项目 3/)
  })
})
