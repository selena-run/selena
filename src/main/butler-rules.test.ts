// 常驻规则的**驱动** —— 取数的成本纪律、动作派发、条目的挂与撤。
//
// 判定不在这儿测(那是 rules-plan.test.ts,用假时钟喂 tick 序列)。这份守的是几条只有接上真
// store 才看得见的性质:
//   ① **零规矩时一次快照都不读** —— 这条 job 每分钟都跑,而绝大多数用户在绝大多数时间里就是
//      零规矩状态。断言的形状是"getTasks 没被调用过"。
//   ② 只有真有规矩引用 `attention` 时才调 listAttention()(六个信号里唯一有重算成本的那个)。
//   ③ notify 档**不传 src**(传了会被 renderer/notices.ts 的 resolveHandled 当场标成已读)。
//   ④ attention 档的条目:冷却期间留住、条件一断就撤,而且 **id 跨跳稳定**。
//   ⑤ 一条规矩抛异常不影响后面的规矩。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { AttentionItem } from '../shared/butler'
import type { RuleState, ScheduleRule } from '../shared/rules'
import { coerceRule } from '../shared/rules'

const MIN = 60_000
/** 2026-08-06 周四 11:00 本地时 —— 工作时间内。 */
const T0 = new Date(2026, 7, 6, 11, 0, 0, 0).getTime()

// ── 可摆布的世界 ─────────────────────────────────────────────────────────────

let rules: ScheduleRule[] = []
let ruleStates: Record<string, RuleState> = {}
let clocks: Array<{ id: string; taskId: string; start: string; end: string | null }> = []
let proposals: unknown[] = []
let replyDrafts: unknown[] = []
let muted = false
let attentionCount = 0

/** 谁被调过 —— 成本纪律那两条靠它。 */
const calls = { getTasks: 0, listAttention: 0 }
const notices: Array<{ title: string; body: string; src?: string }> = []
const systemNotices: string[] = []
const asked: string[] = []
/** noteRuleItems 每次收到的那批(整份替换)。 */
const pushedItems: AttentionItem[][] = []

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/selena-test' },
  Notification: Object.assign(
    class {
      show(): void {}
    },
    { isSupported: () => false }
  )
}))

/** 用来模拟"一条规矩在求值中途出错"的哨兵 id —— 见「隔离与容错」那一组。 */
const THROWING_ID = 'rl-throws'

vi.mock('./butler', () => ({
  getRules: () => rules,
  getRuleState: (id: string) => {
    if (id === 'rl-throws') throw new Error('这条的记账读不出来')
    return ruleStates[id] ?? {}
  },
  markRuleFired: (id: string, fireKey?: string) => {
    const prev = ruleStates[id] ?? {}
    ruleStates[id] = {
      ...prev,
      ...(fireKey ? { lastFireKey: fireKey } : {}),
      lastFiredAt: new Date().toISOString(),
      fires: (prev.fires ?? 0) + 1
    }
  },
  noteRuleFireKey: (id: string, fireKey: string) => {
    ruleStates[id] = { ...(ruleStates[id] ?? {}), lastFireKey: fireKey }
  },
  getSnapshot: () => ({ proposals, replyDrafts }),
  getPermissions: () => ({ tier: 'full', allow: [], deny: [], redlines: true }),
  getAttentionState: () => ({ dismissed: {}, ...(muted ? { mutedUntil: new Date(T0 + 30 * MIN).toISOString() } : {}) }),
  emitNotice: (title: string, body: string, opts: { src?: string } = {}) => notices.push({ title, body, src: opts.src })
}))

vi.mock('./butler-attention', () => ({
  listAttention: () => {
    calls.listAttention += 1
    return Array.from({ length: attentionCount }, (_, i) => ({ id: `x-${i}` }))
  },
  noteRuleItems: (items: AttentionItem[]) => pushedItems.push(items)
}))

vi.mock('./tasks', () => ({
  getSnapshot: () => {
    calls.getTasks += 1
    return { tasks: [], clocks, workflow: { active: ['TODO'] } }
  }
}))

vi.mock('./notify', () => ({ systemNotify: (n: { title: string }) => systemNotices.push(n.title) }))
vi.mock('./butler-permissions', () => ({ decideButlerTool: () => ({ allow: true }) }))

type Mod = typeof import('./butler-rules')

async function fresh(): Promise<Mod> {
  vi.resetModules()
  const mod = await import('./butler-rules')
  mod.setRuleAsker((p) => asked.push(p))
  return mod
}

/** 用户那条真实规矩。 */
const theRule = (over: Record<string, unknown> = {}): ScheduleRule =>
  coerceRule({
    id: 'rl-1',
    text: '工作时间里连续 5 分钟没有在计时的活,提醒我一声',
    trigger: { kind: 'when', signal: 'task_running', test: { op: 'off' }, forMin: 5 },
    window: { workHours: true },
    action: { kind: 'attention', title: '现在没有在做的事' },
    cooldownMin: 60,
    createdAt: '2026-08-06T03:00:00.000Z',
    ...over
  }) as ScheduleRule

/** 每分钟一跳跑 n 跳。 */
function minutes(run: (now: Date) => unknown, n: number): void {
  for (let i = 0; i < n; i += 1) run(new Date(T0 + i * MIN))
}

beforeEach(() => {
  rules = []
  ruleStates = {}
  clocks = []
  proposals = []
  replyDrafts = []
  muted = false
  attentionCount = 0
  calls.getTasks = 0
  calls.listAttention = 0
  notices.length = 0
  systemNotices.length = 0
  asked.length = 0
  pushedItems.length = 0
})

// ⚠️ 这一组是这份文件存在的头号理由。这条 job 的 `due` 恒真、每分钟一跳,所以"没有规矩时到底
//    做了多少事"直接决定它能不能默认开着。对着 reply-judge.ts 的成本纪律①(只在真有候选时才调)。
describe('成本纪律 — 零规矩零开销', () => {
  it('没有规矩时一次快照都不读', async () => {
    const { runRules } = await fresh()
    expect(runRules(new Date(T0))).toEqual({ checked: 0, fired: 0, skipped: 0 })
    expect(calls.getTasks).toBe(0)
    expect(calls.listAttention).toBe(0)
  })

  it('规矩全关着时也一样', async () => {
    rules = [theRule({ enabled: false })]
    const { runRules } = await fresh()
    expect(runRules(new Date(T0)).checked).toBe(0)
    expect(calls.getTasks).toBe(0)
  })

  it('零规矩时也要把条目清空(否则上一轮挂的会永远留着)', async () => {
    const { runRules } = await fresh()
    runRules(new Date(T0))
    expect(pushedItems.at(-1)).toEqual([])
  })

  // listAttention() 是六个信号里唯一有重算成本的一个。
  it('没人引用 attention 信号就绝不调 listAttention', async () => {
    rules = [theRule()] // 引用的是 task_running
    const { runRules } = await fresh()
    runRules(new Date(T0))
    expect(calls.getTasks).toBe(1)
    expect(calls.listAttention).toBe(0)
  })

  it('有人引用了才调', async () => {
    rules = [theRule({ trigger: { kind: 'when', signal: 'attention', test: { op: 'atLeast', n: 3 }, forMin: 5 } })]
    const { runRules } = await fresh()
    runRules(new Date(T0))
    expect(calls.listAttention).toBe(1)
    expect(calls.getTasks).toBe(0) // 待办那三个信号没人引用
  })

  it('多条规矩共用一次待办快照读', async () => {
    rules = [
      theRule({ id: 'a' }),
      theRule({ id: 'b', trigger: { kind: 'when', signal: 'overdue', test: { op: 'atLeast', n: 1 }, forMin: 5 } })
    ]
    const { runRules } = await fresh()
    runRules(new Date(T0))
    expect(calls.getTasks).toBe(1)
  })
})

describe('attention 档', () => {
  it('攒满 5 分钟后挂出一条,通知交给 butler-attention 的 announce 去发', async () => {
    rules = [theRule()]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    const last = pushedItems.at(-1) ?? []
    expect(last).toHaveLength(1)
    expect(last[0].kind).toBe('rule')
    expect(last[0].title).toBe('现在没有在做的事')
    // 这一档刻意不自己发通知(否则会和 announce 各发一条,而 announce 那条的 src 才是对的)。
    expect(notices).toHaveLength(0)
    expect(systemNotices).toHaveLength(0)
  })

  // ⚠️ 这条守的是那个"每 30 秒弹一次"的坑:早一版从 lastFiredAt 反推 id,而那个时刻是
  //    markRuleFired 自己的 Date.now(),和 facts.now 差几毫秒 → id 每跳都变 → butler-attention
  //    那套"按 id 求差认新条目"会判它每次都是新的。
  it('冷却期间条目留着,而且 id 逐跳不变', async () => {
    rules = [theRule({ cooldownMin: 60 })]
    const { runRules } = await fresh()
    minutes(runRules, 12) // 第 5 跳挂上,第 6..11 跳被冷却挡住
    const ids = pushedItems.slice(5).map((batch) => batch[0]?.id)
    expect(ids.filter(Boolean)).toHaveLength(7)
    expect(new Set(ids)).toHaveLength(1) // ← 全程同一个 id
  })

  // 「办完了还催我」是最快让人把提醒功能整个关掉的体验(同 butler-attention 的 dueStillLive)。
  it('他一开始计时,那条就自己撤掉(不用点「知道了」)', async () => {
    rules = [theRule()]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(pushedItems.at(-1)).toHaveLength(1)
    clocks = [{ id: 'c1', taskId: 't1', start: new Date(T0).toISOString(), end: null }] // 开始计时
    runRules(new Date(T0 + 6 * MIN))
    expect(pushedItems.at(-1)).toEqual([])
  })

  it('下班(窗口关了)也撤', async () => {
    rules = [theRule()]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    runRules(new Date(2026, 7, 6, 12, 30, 0, 0)) // 午休
    expect(pushedItems.at(-1)).toEqual([])
  })

  // 静音是"别弹"不是"别记":条目照样挂(announce 那边自己会因为 muted 不响)。
  it('静音期间照样挂条目', async () => {
    rules = [theRule()]
    muted = true
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(pushedItems.at(-1)).toHaveLength(1)
  })
})

describe('notify 档', () => {
  it('两条出口各发一次', async () => {
    rules = [theRule({ action: { kind: 'notify', title: '该下班了', body: '19:00 了' } })]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(notices).toHaveLength(1)
    expect(notices[0].title).toBe('该下班了')
    expect(systemNotices).toEqual(['该下班了'])
    expect(pushedItems.at(-1)).toEqual([]) // 不挂 attention 条目
  })

  // ⚠️ renderer/notices.ts 的 resolveHandled 会把"带 src 但不在 attention 列表里"的通知**当场
  //    标成已读** —— 这一档没有对应条目,传了 src 就等于角标永不亮、通知悄悄变灰。
  //    这是个只看主进程代码完全看不出来的陷阱,所以必须有一条断言钉住。
  it('绝不传 src', async () => {
    rules = [theRule({ action: { kind: 'notify', title: '该下班了' } })]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(notices[0].src).toBeUndefined()
  })

  it('静音期间不响、也不消耗冷却', async () => {
    rules = [theRule({ action: { kind: 'notify', title: '该下班了' } })]
    muted = true
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(notices).toHaveLength(0)
    expect(ruleStates['rl-1']?.lastFiredAt).toBeUndefined()
  })
})

describe('ask_butler 档', () => {
  const asking = (): ScheduleRule =>
    theRule({ action: { kind: 'ask_butler', ask: '挑一件最该做的' }, cooldownMin: 30 })

  it('把提示词交给秘书主会话', async () => {
    rules = [asking()]
    const { runRules } = await fresh()
    minutes(runRules, 6)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain('挑一件最该做的')
    expect(asked[0]).toContain('没有任何待办在计时') // 事实摊进去了
  })

  // 没接上注入点时如实跳过而不是静默什么都不做(见 butler-rules.ts 那段模块环的注释)。
  it('没接 asker 时跳过,不炸', async () => {
    rules = [asking()]
    vi.resetModules()
    const { runRules } = await import('./butler-rules')
    expect(() => minutes(runRules, 6)).not.toThrow()
    expect(asked).toHaveLength(0)
  })
})

describe("'at' 档", () => {
  const daily = (over: Record<string, unknown> = {}): ScheduleRule =>
    theRule({
      trigger: { kind: 'at', at: '11:00' },
      action: { kind: 'notify', title: '写日报' },
      window: undefined,
      ...over
    })

  it('到点响一次,当天不再响', async () => {
    rules = [daily()]
    const { runRules } = await fresh()
    minutes(runRules, 5)
    expect(notices).toHaveLength(1)
    expect(ruleStates['rl-1']?.fires).toBe(1)
  })

  // 「错过太久今天作罢」那条路:只写键、不算触发 —— 否则设置页那行唯一的可见证据(触发次数)
  // 会被谎报。
  it('错过太久:不响,只写去重键', async () => {
    rules = [daily({ trigger: { kind: 'at', at: '08:00' } })]
    const { runRules } = await fresh()
    runRules(new Date(T0)) // 11:00 才打开,错过了 3 小时(> 2 小时补跑窗口)
    expect(notices).toHaveLength(0)
    expect(ruleStates['rl-1']?.lastFireKey).toBe('2026-08-06')
    expect(ruleStates['rl-1']?.fires).toBeUndefined()
  })
})

// 定时器回调里抛异常 = app.exit(1)(见 tasks-scheduler.ts),所以两层 try:外层保住 app,
// 内层**逐条隔离** —— 一条坏规矩不该让后面所有规矩都不响。
describe('隔离与容错', () => {
  // ⚠️ 坏的那条排在**前面**是刻意的:这条断言要证明的正是"前面炸了后面照样跑"。
  //    早一版用「action 缺 title」当坏数据 —— 那压根不会抛(只是产出一条没标题的条目),
  //    于是断言照样绿,但隔离一行都没测到。所以改成让求值真的抛(哨兵 id → getRuleState 抛)。
  it('一条规矩抛异常时,后面的照样跑', async () => {
    rules = [
      theRule({ id: THROWING_ID }),
      theRule({ id: 'good', action: { kind: 'notify', title: '好的那条' } })
    ]
    const { runRules } = await fresh()
    let out = { checked: 0, fired: 0, skipped: 0 }
    for (let i = 0; i < 6; i += 1) out = runRules(new Date(T0 + i * MIN))
    expect(out.checked).toBe(2)
    expect(out.skipped).toBe(1) // 炸掉的那条算 skip
    expect(notices.map((n) => n.title)).toEqual(['好的那条'])
  })

  it('整跳永不抛 —— 定时器回调里抛异常 = app.exit(1)', async () => {
    rules = [theRule({ id: THROWING_ID })]
    const { runRules } = await fresh()
    expect(() => runRules(new Date(T0))).not.toThrow()
  })

  it('取数抛异常时按 fail-closed 走:不判、不响', async () => {
    rules = [theRule()]
    const { runRules } = await fresh()
    const boom = vi.spyOn(await import('./tasks'), 'getSnapshot').mockImplementation(() => {
      throw new Error('盘坏了')
    })
    minutes(runRules, 10)
    expect(pushedItems.at(-1)).toEqual([])
    expect(notices).toHaveLength(0)
    boom.mockRestore()
  })
})

describe('listRuleEvals — 「现在为什么没响」', () => {
  it('每条规矩都有一句代码生成的解释', async () => {
    rules = [theRule()]
    const { runRules, listRuleEvals } = await fresh()
    runRules(new Date(T0))
    expect(listRuleEvals()['rl-1'].why).toContain('已 0 分钟')
    expect(listRuleEvals()['rl-1'].fired).toBe(false)
  })

  it('响了那一跳标出来', async () => {
    rules = [theRule()]
    const { runRules, listRuleEvals } = await fresh()
    minutes(runRules, 6)
    expect(listRuleEvals()['rl-1'].fired).toBe(true)
  })

  it('周末那一跳报的是窗口原因,不是条件原因', async () => {
    rules = [theRule()]
    const { runRules, listRuleEvals } = await fresh()
    runRules(new Date(2026, 7, 8, 11, 0, 0, 0)) // 周六
    expect(listRuleEvals()['rl-1'].why).toBe('现在不在工作时间')
  })
})
