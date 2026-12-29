// 「需要你关注」的**节拍**。判定在 attention-plan.test.ts(纯层),这里只钉两件事:
//
//   ① 重算每 30 秒一跳;
//   ② 启动后先有一次**更早的**静默补算,它排在第一跳之前。
//
// 为什么值得单独测:e2e 现在跑在加速档(SELENA_E2E_FAST_CLOCK,2s/500ms),于是"那个点是 30 秒
// 后"在 e2e 里已经没人守了 —— 把 TICK_MS 手滑改成 5 分钟,整套 e2e 照样全绿,而用户那边的会议
// 提醒会迟到好几分钟。这两条是那一半证据。
//
// ②的顺序也不是可有可无:先静默补算的意义就是"抽屉一打开就有内容、但不把开机那一刻的积压全
// 喊一遍"。两个数字要是缩放比例不一致(比如只缩 TICK_MS),fast 档下第一跳会跑到补算前面,
// e2e 测的就不是同一套时序了。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { DEFAULT_ATTENTION_OPTIONS, DEFAULT_ATTENTION_STATE } from '../shared/butler'

const CALENDAR_SOURCE_KIND = 'feishu-calendar'
const MEETING_MIRROR = { event: true, noun: '会议', ownerName: '飞书' }

/** 每次 recompute 都会走到的唯一出口 —— 拿它数跳数。 */
const emitted: Array<{ count: number; autoOpen: boolean }> = []
const announced: string[] = []
/** 落盘的注意力状态(稍后 / 知道了 都经它) —— 数 `then` 有没有真办。 */
const savedStates: Array<{ dismissed: Record<string, string> }> = []

vi.mock('electron', () => ({
  Notification: Object.assign(
    class {
      show(): void {}
    },
    { isSupported: () => false }
  ),
  app: { getPath: () => '/tmp/selena-test' }
}))
vi.mock('./butler', () => ({
  emitAttention: (items: unknown[], autoOpen: boolean) => emitted.push({ count: items.length, autoOpen }),
  emitNotice: (t: string) => announced.push(t),
  getAttentionOptions: () => DEFAULT_ATTENTION_OPTIONS,
  getAttentionState: () => DEFAULT_ATTENTION_STATE,
  getSnapshot: () => ({ profile: { name: '小助' } }),
  setAttentionState: (s: { dismissed: Record<string, string> }) => {
    savedStates.push(s)
  }
}))
/** 待办快照由用例现填 —— 空数组 = 没有可提醒的条目(节拍那几条只数跳数,不关心内容)。 */
let tasks: unknown[] = []
/** 挂在待办清单上的旁观者(真实链路是 tasks.ts 的 emitChange 逐个调它们)。 */
let taskListeners: Array<() => void> = []
vi.mock('./tasks', () => ({
  getSnapshot: () => ({ tasks, workflow: { active: ['TODO', 'NEXT'] } }),
  onTasksChanged: (fn: () => void) => {
    taskListeners.push(fn)
    return () => {
      taskListeners = taskListeners.filter((f) => f !== fn)
    }
  }
}))
/** 「清单变了」——模拟用户点了 ✓完成 / →明天,或者日历同步刚 importTasks 完。 */
const fireTasksChanged = (): void => {
  for (const fn of [...taskListeners]) fn()
}

/** 本地项目扫描:真货会 spawn 一堆 git,这里只记调用次数。 */
let localScans = 0
let localWorkListeners: Array<() => void> = []
vi.mock('./local-signals', () => ({
  scanLocalProjects: async () => {
    localScans += 1
    return []
  },
  onLocalWorkChanged: (fn: () => void) => {
    localWorkListeners.push(fn)
    return () => {
      localWorkListeners = localWorkListeners.filter((f) => f !== fn)
    }
  },
  noteLocalWorkChanged: () => {
    for (const fn of [...localWorkListeners]) fn()
  }
}))
/** 「git 面板刚提交/推送完」——真实链路是 git-ipc 的 afterWrite。 */
const fireGitWrite = (): void => {
  for (const fn of [...localWorkListeners]) fn()
}

/** 一场 8 分钟后开始的会 —— 落在默认提前量(10 分钟)里,所以必然产出一条 meeting 条目。 */
const meetingSoon = (): Record<string, unknown> => ({
  id: `imp:${CALENDAR_SOURCE_KIND}:e1`,
  title: '架构评审',
  state: 'TODO',
  tags: [],
  recurrence: null,
  createdAt: new Date().toISOString(),
  source: { kind: CALENDAR_SOURCE_KIND, externalId: 'e1' }, mirror: MEETING_MIRROR,
  scheduled: new Date(Date.now() + 8 * 60_000).toISOString(),
  scheduledEnd: new Date(Date.now() + 68 * 60_000).toISOString()
})

async function fresh(): Promise<{ start: () => void; stop: () => void; ready: () => void }> {
  vi.resetModules()
  const mod = await import('./butler-attention')
  return { start: mod.startAttentionWatch, stop: mod.stopAttentionWatch, ready: mod.noteRendererReady }
}

beforeEach(() => {
  emitted.length = 0
  announced.length = 0
  savedStates.length = 0
  tasks = []
  taskListeners = []
  localWorkListeners = []
  localScans = 0
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('注意力重算的节拍(默认档 = 用户装的那一版)', () => {
  it('启动后 5 秒静默补算一次 —— 4.9 秒时还没有', async () => {
    const { start, stop } = await fresh()
    start()
    await vi.advanceTimersByTimeAsync(4_900)
    expect(emitted).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200) // → 5.1s
    expect(emitted).toHaveLength(1)
    stop()
  })

  it('之后每 30 秒一跳 —— 29 秒时不多跳,30 秒后必有一跳', async () => {
    const { start, stop } = await fresh()
    start()
    await vi.advanceTimersByTimeAsync(5_100) // 静默补算那一次
    expect(emitted).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(24_000) // → 29.1s,第一个 interval 还没到
    expect(emitted).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(2_000) // → 31.1s
    expect(emitted).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(30_000) // → 61.1s
    expect(emitted).toHaveLength(3)
    stop()
  })

  it('**静默补算排在第一跳之前**(顺序反了就没意义了)', async () => {
    const { start, stop } = await fresh()
    start()
    await vi.advanceTimersByTimeAsync(29_000)
    // 这 29 秒里应当**恰好**发生了补算那一次,而 interval 一次都还没跳
    expect(emitted).toHaveLength(1)
    stop()
  })

  it('**首次补算等渲染层报到,不是等定时器**', async () => {
    // 这一组守的是 2026-08-02 修掉的那个 bug:首次广播原先挂在定时器上,若赶在渲染层挂上
    // 监听之前发出去就悄无声息地丢了 —— 而 prevIds 已被填满,此后 fresh 恒为空、autoOpen
    // 再也不会为真,**自动弹出永久失效**。没有任何报错,只有用户觉得"她怎么不弹了"。
    tasks = [meetingSoon()]
    const { start, stop, ready } = await fresh()
    start()

    await vi.advanceTimersByTimeAsync(3_000) // 报到之前:一条都不该广播出去
    expect(emitted, '没人听的时候不广播').toHaveLength(0)

    ready()
    expect(emitted).toHaveLength(1)
    expect(emitted[0].count, '那一场会').toBe(1)
    expect(emitted[0].autoOpen, '**这就是修好的那一下** —— 首播必须带得动自动弹出').toBe(true)
    stop()
  })

  it('报到过了,兜底那一跳就不再重复', async () => {
    tasks = [meetingSoon()]
    const { start, stop, ready } = await fresh()
    start()
    ready()
    expect(emitted).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(6_000) // 越过 5s 兜底点
    expect(emitted, '兜底不该在报到之后再补一次').toHaveLength(1)
    stop()
  })

  it('报到迟迟不来:兜底仍然补算(渲染层崩了也不能永远空着)', async () => {
    tasks = [meetingSoon()]
    const { start, stop } = await fresh()
    start()
    await vi.advanceTimersByTimeAsync(5_100)
    expect(emitted, '兜底那一跳').toHaveLength(1)
    stop()
  })

  it('重复报到是幂等的 —— 窗口重载不会把同一批条目再弹一遍', async () => {
    tasks = [meetingSoon()]
    const { start, stop, ready } = await fresh()
    start()
    ready()
    expect(emitted[0].autoOpen).toBe(true)
    ready() // 重载后又报到一次
    expect(emitted).toHaveLength(2)
    expect(emitted[1].autoOpen, '同一批条目不该再弹一次(fresh 为空)').toBe(false)
    stop()
  })

  it('stop 之后不再跳(重复 start 也不会跳两份)', async () => {
    const { start, stop } = await fresh()
    start()
    start() // 幂等:`if (timer) return`
    await vi.advanceTimersByTimeAsync(65_000)
    const n = emitted.length
    stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(emitted).toHaveLength(n)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 输入变了 → **当场**重算(而不是等下一跳)
// ─────────────────────────────────────────────────────────────────────────────
//
// 上面那组守的是「时间走过去」这条路(30s 一跳,会议要开始了);这一组守的是「输入被改了」——
// 你把待办推到明天、勾掉一件事、切了项目、在 git 面板提交完。这两件事的耐心完全不同:前者可以
// 等半分钟,后者等半分钟就是用户嘴里的**"点了没反应"**(2026-08-07 报的那条:点「明天」要
// 五六秒才消失 —— 那其实是 0~30 秒随机,他只是恰好点在离下一跳近的位置)。
//
// ⚠️ 这一组必须存在的理由和上面那组一样:e2e 跑在加速档,而这条路上根本没有"档" —— 它压根不
// 依赖 tick。真要是有人把订阅删掉,e2e 全绿、界面回到"点了没反应",没有任何报错。
describe('输入一变就当场重算', () => {
  // 手机端「标记完成」后立刻 `butler.attention` 拉一次:这条请求落在 tasks 变了、合并重算(150ms)
  // 还没跑的窗口里。到点条目只在 recompute 里清的话,这里会把已办完的那条原样吐出来。
  it('到点条目:待办办完后,不等重算 `listAttention()` 就已经没有它(手机端「标记完成」立刻拉列表)', async () => {
    vi.resetModules()
    const due = { ...meetingSoon(), id: 't-due', source: { kind: 'manual' }, scheduled: new Date(Date.now() - 1000).toISOString() }
    tasks = [due]
    const mod = await import('./butler-attention')
    mod.noteTaskDue(due as never, 'scheduled')
    expect(mod.listAttention().some((i) => i.taskId === 't-due' && i.id.includes('due')), '前提:到点条目在').toBe(true)

    tasks = [{ ...due, state: 'DONE' }] // 办完了;fireTasksChanged 还没来得及重算
    expect(mod.listAttention().some((i) => i.taskId === 't-due')).toBe(false)
  })

  // B4 ②:删除是软删除 —— 任务还在、state 还是 TODO,时间戳也没动。dueStillLive 原来只认
  // "找不到 = 删了",于是删进回收站的那条到点提醒要挂满 TTL 才走。
  it('到点条目:待办删进回收站后同样当场消失(state 仍是 TODO,只多了 deletedAt)', async () => {
    vi.resetModules()
    const due = { ...meetingSoon(), id: 't-due', source: { kind: 'manual' }, scheduled: new Date(Date.now() - 1000).toISOString() }
    tasks = [due]
    const mod = await import('./butler-attention')
    mod.noteTaskDue(due as never, 'scheduled')
    expect(mod.listAttention().some((i) => i.taskId === 't-due' && i.id.includes('due')), '前提:到点条目在').toBe(true)

    tasks = [{ ...due, deletedAt: new Date().toISOString() }] // 删进回收站;其余一个字段都没变
    expect(mod.listAttention().some((i) => i.taskId === 't-due')).toBe(false)
  })

  it('待办变了(→明天 / ✓完成):合并窗口内就广播,不用等 30 秒那一跳', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady() // 报到 = 第一次广播,把基线拉平
    expect(emitted).toHaveLength(1)

    fireTasksChanged()
    expect(emitted, '同步那一下不该立刻广播 —— 要先合并').toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(emitted, '合并窗口一过就该重算').toHaveLength(2)

    mod.stopAttentionWatch()
  })

  it('连着变好几次只重算一次 —— 一次日历同步会连发好几条 change', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady()
    emitted.length = 0

    fireTasksChanged()
    fireTasksChanged()
    fireTasksChanged()
    await vi.advanceTimersByTimeAsync(200)
    expect(emitted, '三次变更 → 一次广播').toHaveLength(1)

    mod.stopAttentionWatch()
  })

  it('stop 之后不再跟(否则单测/重启会跨生命周期叠加订阅)', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady()
    mod.stopAttentionWatch()
    emitted.length = 0

    fireTasksChanged()
    await vi.advanceTimersByTimeAsync(500)
    expect(emitted).toHaveLength(0)
  })

  it('切项目 / 改阈值:当场重算(「有活放着没管」排除当前项目、关掉某一类要立刻见效)', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady()
    emitted.length = 0

    mod.noteProjectSwitched()
    expect(emitted, '切项目 —— 同步重算,不经合并窗口').toHaveLength(1)
    mod.noteAttentionOptionsChanged()
    expect(emitted, '改阈值').toHaveLength(2)
    expect(
      emitted.every((e) => !e.autoOpen),
      '这两下都是用户自己按的,不该顺带把抽屉推开'
    ).toBe(true)

    mod.stopAttentionWatch()
  })

  it('git 面板写完 → 隔一小会儿重扫本地项目(而不是等半小时那条 job)', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady()
    expect(localScans, '起步时不该扫').toBe(0)

    fireGitWrite()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(localScans, '2 秒的合并窗口没到').toBe(0)
    await vi.advanceTimersByTimeAsync(1_000) // → 2.5s
    expect(localScans).toBe(1)

    mod.stopAttentionWatch()
  })

  it('提交→推送连着按:合并成一次扫描(每跳都 spawn 一堆 git 是这一层最贵的动作)', async () => {
    vi.resetModules()
    const mod = await import('./butler-attention')
    mod.startAttentionWatch()
    mod.noteRendererReady()

    fireGitWrite()
    fireGitWrite()
    fireGitWrite()
    await vi.advanceTimersByTimeAsync(2_500)
    expect(localScans).toBe(1)

    mod.stopAttentionWatch()
  })

})

// ── 条目上的按钮:`runAttentionAction` 是桌面抽屉(IPC)和手机(remote op)共用的那一个入口 ──
//
// 守的是三件事:参数只从**主进程当前那份**条目上取(调用方只递两个 id)、没人接 / 条目没了要
// 如实报错(按了没反应是最差的那种)、`then` 只在办成之后才顺手稍后 / 知道了。
describe('runAttentionAction —— 条目按钮的统一入口', () => {
  const at = () => new Date().toISOString()
  const item = (actions: unknown[]) => ({ id: 'x:1', kind: 'rule' as const, from: 'demo', title: '一件事', at: at(), chatId: 'oc_9', actions: actions as never })

  async function load() {
    vi.resetModules()
    return await import('./butler-attention')
  }

  it('run 交给登记的执行者,拿到的是主进程那份条目;then 在办成后生效', async () => {
    const mod = await load()
    const got: string[] = []
    mod.registerAttentionRunner('demo.go', (it) => {
      got.push(String(it.chatId))
      return { ok: true }
    })
    mod.noteIntegrationItems('demo', [item([{ id: 'go', label: '去', run: 'demo.go', then: 'dismiss' }])])
    expect(await mod.runAttentionAction('x:1', 'go')).toEqual({ ok: true })
    expect(got).toEqual(['oc_9'])
    expect(Object.keys(savedStates.at(-1)?.dismissed ?? {})).toEqual(['x:1'])
  })

  it('执行者说没办成 → 原样回报,且**不**顺手点掉(不然失败了条目还消失)', async () => {
    const mod = await load()
    mod.registerAttentionRunner('demo.go', () => ({ ok: false, error: '对方不在线' }))
    mod.noteIntegrationItems('demo', [item([{ id: 'go', label: '去', run: 'demo.go', then: 'dismiss' }])])
    expect(await mod.runAttentionAction('x:1', 'go')).toEqual({ ok: false, error: '对方不在线' })
    expect(savedStates).toHaveLength(0)
  })

  it('执行者抛异常 → 收成一句人话,不把栈甩给手机', async () => {
    const mod = await load()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mod.registerAttentionRunner('demo.go', () => {
      throw new Error('boom /Users/secret/path')
    })
    mod.noteIntegrationItems('demo', [item([{ id: 'go', label: '去', run: 'demo.go' }])])
    const r = await mod.runAttentionAction('x:1', 'go')
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain('secret')
  })

  it('没人接(提供它的功能关了 / 注销了)→ 如实报错', async () => {
    const mod = await load()
    const off = mod.registerAttentionRunner('demo.go', () => ({ ok: true }))
    off()
    mod.noteIntegrationItems('demo', [item([{ id: 'go', label: '去', run: 'demo.go', then: 'dismiss' }])])
    const r = await mod.runAttentionAction('x:1', 'go')
    expect(r).toMatchObject({ ok: false })
    expect(savedStates).toHaveLength(0)
  })

  it('条目没了 / 按钮不存在 / 按钮不合法 → 各自报错', async () => {
    const mod = await load()
    mod.noteIntegrationItems('demo', [item([{ id: 'bad', label: '两样都填', run: 'demo.go', open: 'https://x' }])])
    expect(await mod.runAttentionAction('nope', 'go')).toMatchObject({ ok: false })
    expect(await mod.runAttentionAction('x:1', 'nope')).toMatchObject({ ok: false })
    expect(await mod.runAttentionAction('x:1', 'bad')).toMatchObject({ ok: false })
  })

  it('open / ask 是按的那一端自己办的,来这儿只为 then', async () => {
    const mod = await load()
    mod.noteIntegrationItems('demo', [item([{ id: 'see', label: '去看', open: 'https://x', then: 'snooze' }])])
    expect(await mod.runAttentionAction('x:1', 'see')).toEqual({ ok: true })
    expect(Object.keys(savedStates.at(-1)?.dismissed ?? {})).toEqual(['x:1'])
  })
})
