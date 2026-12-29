// Codex 会话里 12-23 新接的那些:档位查目录、覆盖留在线程上、/review、/goal、技能、后台命令。
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../../../shared/agent'
import { activate, cmdItem, note, rig, started, tick, until, type Responder } from './codex-session.testutil'

type Rig = ReturnType<typeof rig>

const busyEdges = (r: Rig): boolean[] => r.events.filter((e): e is Extract<AgentEvent, { kind: 'busy' }> => e.kind === 'busy').map((e) => e.busy)
const notices = (r: Rig): string[] => r.events.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice').map((e) => e.text)
const ticks = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i++) await tick()
}
const wait = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms))
const done = (id = 'U1', status = 'completed'): Record<string, unknown> => note('turn/completed', { turnId: id, turn: { id, status, error: null, items: [] } })
const finish = async (r: Rig, id = 'U1', status = 'completed'): Promise<void> => {
  r.c().send(done(id, status))
  await ticks()
}
const astra = { id: 'astra', model: 'astra', isDefault: true, hidden: false, description: '', supportedReasoningEfforts: ['low', 'xhigh', 'max', 'ultra'].map((reasoningEffort) => ({ reasoningEffort })) }
const luna = { ...astra, id: 'luna', model: 'luna', isDefault: false, supportedReasoningEfforts: ['low', 'xhigh', 'max'].map((reasoningEffort) => ({ reasoningEffort })) }
const catalog: Record<string, Responder> = { 'model/list': () => ({ data: [astra, luna] }) }

describe('审批去向 / 覆盖留在线程上', () => {
  it('resume 也显式要求审批发给 Selena(用户 config.toml 里可能写着交给自动审查)', async () => {
    const r = rig({ config: { resume: 'OLD' } })
    await started(r)
    expect(r.params('thread/resume')).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user' })
    expect(r.params('turn/start')).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user' })
  })

  it('计划模式开的对话,切出去再切回来:计划回合要重新带只读', async () => {
    const r = rig({ config: { mode: 'plan' } })
    await started(r)
    await finish(r)
    await r.session.setMode('edit')
    await started(r, 'b')
    await finish(r)
    await r.session.setMode('plan')
    await started(r, 'c')
    expect([0, 1, 2].map((i) => (r.params('turn/start', i)['sandboxPolicy'] as { type?: string } | undefined)?.type)).toEqual([undefined, 'workspaceWrite', 'readOnly'])
  })

  it('turn/start 被拒:线程没换成,下一轮还得带', async () => {
    let n = 0
    const r = rig({ config: { mode: 'plan' }, responders: { 'turn/start': () => (++n === 1 ? { __error: 'x' } : { turn: { id: 'U1' } }) } })
    await started(r)
    await r.session.setMode('edit')
    n = 0
    await started(r, 'b')
    await started(r, 'c')
    expect(r.params('turn/start', 2)['sandboxPolicy']).toMatchObject({ type: 'workspaceWrite' })
  })

  it('接上一条停在计划模式里的线程、这次不是计划模式:第一轮明着切回 default', async () => {
    const resume = (mode: string): Record<string, Responder> => ({ 'thread/resume': () => ({ thread: { id: 'OLD' }, model: 'gpt-x', collaborationMode: { mode, settings: {} } }) })
    const r = rig({ config: { resume: 'OLD' }, responders: resume('plan') })
    await started(r)
    expect(r.params('turn/start')['collaborationMode']).toMatchObject({ mode: 'default' })
    const r2 = rig({ config: { resume: 'OLD' }, responders: resume('default') })
    await started(r2)
    expect('collaborationMode' in r2.params('turn/start')).toBe(false)
  })

  it('选过模型再选回「默认」:明着换回默认那个(只换一次)', async () => {
    const r = rig()
    await started(r)
    await finish(r)
    await r.session.setModel('luna')
    await started(r, 'b')
    await finish(r)
    await r.session.setModel('')
    await started(r, 'c')
    await finish(r)
    await started(r, 'd')
    expect([0, 1, 2, 3].map((i) => r.params('turn/start', i)['model'])).toEqual([undefined, 'luna', 'gpt-x', undefined])
  })

  it('开线程时就指定了模型、后来选回默认:问目录;网关账号不问,不带', async () => {
    const r = rig({ config: { model: 'luna' }, responders: catalog })
    await started(r)
    await finish(r)
    await r.session.setModel('')
    await started(r, 'b')
    expect(r.params('turn/start', 1)['model']).toBe('astra')
    const gw = rig({ config: { model: 'luna' }, responders: catalog, models: () => [{ id: 'x', name: 'x', desc: '' }] })
    await started(gw)
    await finish(gw)
    await gw.session.setModel('')
    await started(gw, 'b')
    expect('model' in gw.params('turn/start', 1)).toBe(false)
    expect(gw.sent('model/list')).toHaveLength(0)
  })
})

describe('推理档查目录', () => {
  it('Ultracode → ultra;换到只到 max 的模型 → max;普通档不问目录', async () => {
    const r = rig({ config: { effort: 'low' }, responders: { ...catalog, 'thread/start': () => ({ thread: { id: 'T1' }, model: 'astra' }) } })
    await started(r)
    expect(r.sent('model/list')).toHaveLength(0)
    await finish(r)
    await r.session.setEffort('low', true)
    await started(r, 'b')
    await finish(r)
    await r.session.setModel('luna')
    await started(r, 'c')
    expect([0, 1, 2].map((i) => r.params('turn/start', i)['effort'])).toEqual(['low', 'ultra', 'max'])
    expect(r.sent('model/list')).toHaveLength(1)
  })

  it('网关账号:不问目录,最高档落到 xhigh', async () => {
    const r = rig({ config: { effort: 'max' }, responders: catalog, models: () => [{ id: 'x', name: 'x', desc: '' }] })
    await started(r)
    expect(r.params('turn/start')['effort']).toBe('xhigh')
    expect(r.sent('model/list')).toHaveLength(0)
  })
})

describe('/review', () => {
  const ok: Record<string, Responder> = { 'thread/settings/update': () => ({}), 'review/start': () => ({ turn: { id: 'R' }, reviewThreadId: 'T1' }) }

  it('先把线程切成只读再评审;停用 turn/started 报的 id;评完下一轮切回可写', async () => {
    const r = rig({ responders: ok })
    r.session.send('/review')
    await until(() => r.sent('review/start').length > 0)
    const order = r.c().lines.map((l) => l['method']).filter((m) => m === 'thread/settings/update' || m === 'review/start')
    expect(order).toEqual(['thread/settings/update', 'review/start'])
    expect(r.params('thread/settings/update')).toMatchObject({ threadId: 'T1', sandboxPolicy: { type: 'readOnly' }, approvalsReviewer: 'user' })
    expect(r.params('review/start')).toEqual({ threadId: 'T1', target: { type: 'uncommittedChanges' } })
    expect(r.sent('turn/start')).toHaveLength(0)
    await activate(r, 'REAL')
    await r.session.interrupt()
    expect(r.params('turn/interrupt')).toEqual({ threadId: 'T1', turnId: 'REAL' })
    await finish(r, 'R', 'interrupted')
    expect(busyEdges(r)).toEqual([true, false])
    await started(r, '改掉它')
    expect(r.params('turn/start')['sandboxPolicy']).toMatchObject({ type: 'workspaceWrite' })
  })

  it('切不成只读:不评审,报错收 busy', async () => {
    const r = rig({ responders: { ...ok, 'thread/settings/update': () => ({ __error: 'no' }) } })
    r.session.send('/review')
    await until(() => busyEdges(r).length === 2)
    expect(r.sent('review/start')).toHaveLength(0)
    expect(notices(r).join()).toContain('没能开始评审')
  })

  it('忙着时不收', async () => {
    const r = rig({ responders: ok })
    await started(r)
    r.session.send('/review 并发')
    await ticks()
    expect(notices(r)).toEqual(['这一轮还在跑,等它结束再评审。'])
    expect(r.sent('turn/steer')).toHaveLength(0)
  })
})

describe('/goal', () => {
  function goalRig(over: Parameters<typeof rig>[0] = {}) {
    let g: Record<string, unknown> | null = null
    const r = rig({
      goalGapMs: 30,
      ...over,
      responders: {
        'thread/settings/update': () => ({}),
        'thread/goal/get': () => ({ goal: g }),
        'thread/goal/set': (p) => {
          g = { threadId: 'T1', objective: '修好测试', tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1, createdAt: 1, updatedAt: 1, ...g, ...p }
          return { goal: g }
        },
        'thread/goal/clear': () => {
          g = null
          return { cleared: true }
        },
        ...over.responders
      }
    })
    const report = (status: string): void => {
      g = { ...g, status }
      r.c().send(note('thread/goal/updated', { goal: g }))
    }
    const begin = async (): Promise<void> => {
      r.session.send('/goal 修好测试')
      await until(() => r.sent('thread/goal/set').length > 0)
      await ticks()
      await activate(r, 'G1')
    }
    const sets = (): unknown[] => r.sent('thread/goal/set').map((x) => (x['params'] as { status?: unknown }).status)
    return { r, report, begin, sets }
  }

  it('Codex 自己一轮接一轮:中间不报空闲;做完说一句才收 busy', async () => {
    const { r, report, begin } = goalRig()
    await begin()
    expect(r.params('thread/goal/set')).toMatchObject({ threadId: 'T1', objective: '修好测试', status: 'active' })
    expect(r.sent('turn/start')).toHaveLength(0)
    await finish(r, 'G1')
    expect(busyEdges(r)).toEqual([true])
    await activate(r, 'G2')
    await wait(45) // 过了间隔:续上的那一轮已经把等待撤了
    expect(busyEdges(r)).toEqual([true])
    report('complete')
    await finish(r, 'G2')
    expect(busyEdges(r)).toEqual([true, false])
    expect(notices(r).join()).toContain('目标完成了')
  })

  it('进行中却一直没有下一轮:过了间隔收 busy', async () => {
    const { r, begin } = goalRig()
    await begin()
    await finish(r, 'G1')
    await wait(45)
    expect(busyEdges(r)).toEqual([true, false])
  })

  it('反复报 updated(只是 token 变了)不重复说话', async () => {
    const { r, report, begin } = goalRig()
    await begin()
    report('active')
    report('blocked')
    report('blocked')
    await ticks()
    expect(notices(r).filter((t) => t.includes('卡住了'))).toHaveLength(1)
  })

  it('停止:这一轮和目标一起停', async () => {
    const { r, begin, sets } = goalRig()
    await begin()
    await r.session.interrupt()
    expect(sets()).toEqual(['active', 'paused'])
    expect(r.params('turn/interrupt')).toMatchObject({ turnId: 'G1' })
    await finish(r, 'G1', 'interrupted')
    expect(busyEdges(r)).toEqual([true, false])
  })

  it('正好在两轮之间停:立刻收 busy;已经在路上的下一轮一来就停掉', async () => {
    const { r, begin } = goalRig()
    await begin()
    await finish(r, 'G1')
    await r.session.interrupt()
    expect(busyEdges(r)).toEqual([true, false])
    await activate(r, 'G2')
    expect(r.params('turn/interrupt')).toMatchObject({ turnId: 'G2' })
  })

  it('两轮之间他说了话:下一轮续上就插进去;没续上就自己开一轮带过去', async () => {
    const a = goalRig()
    await a.begin()
    await finish(a.r, 'G1')
    a.r.session.send('顺便改文档')
    await activate(a.r, 'G2')
    expect(a.r.params('turn/steer')).toMatchObject({ expectedTurnId: 'G2', input: [{ text: '顺便改文档' }] })
    const b = goalRig()
    await b.begin()
    await finish(b.r, 'G1')
    b.r.session.send('顺便改文档')
    await wait(45)
    await until(() => b.r.sent('turn/start').length > 0)
    expect(b.r.params('turn/start')).toMatchObject({ input: [{ text: '顺便改文档' }] })
    expect(busyEdges(b.r)).toEqual([true])
  })

  it('忙着时能暂停 / 看进度,不能定新的;计划模式下不定', async () => {
    const { r, begin, sets } = goalRig()
    await begin()
    r.session.send('/goal')
    await ticks()
    expect(notices(r).pop()).toContain('目标(进行中)')
    r.session.send('/goal 另一个')
    expect(notices(r).pop()).toContain('等它结束再定目标')
    r.session.send('/goal pause')
    await until(() => sets().length === 2)
    await ticks()
    expect(notices(r).pop()).toContain('目标已暂停')
    expect(r.sent('turn/interrupt')).toHaveLength(0)
    await finish(r, 'G1')
    expect(busyEdges(r)).toEqual([true, false])

    const p = goalRig({ config: { mode: 'plan' } })
    p.r.session.send('/goal 修好测试')
    await ticks()
    expect(notices(p.r)[0]).toContain('计划模式下只看不改')
    expect(busyEdges(p.r)).toEqual([])
  })

  it('没有目标时 resume:说一声、收 busy,不去 set', async () => {
    const { r, sets } = goalRig()
    r.session.send('/goal resume')
    await until(() => busyEdges(r).length === 2)
    expect(sets()).toEqual([])
    expect(notices(r)[0]).toContain('现在没有目标')
  })

  it('进行中改模式 / 模型:没有 turn/start 可带,直接推给线程;没有目标时不推', async () => {
    const { r, begin } = goalRig()
    await r.session.setModel('luna')
    expect(r.sent('thread/settings/update')).toHaveLength(0)
    await begin()
    await r.session.setMode('plan')
    expect(r.params('thread/settings/update', 1)).toMatchObject({ sandboxPolicy: { type: 'readOnly' }, collaborationMode: { mode: 'plan' } })
    // 计划模式下 Codex 不续:这一轮完了就收
    await finish(r, 'G1')
    expect(busyEdges(r)).toEqual([true, false])
  })

  it('目标的第一轮也有回退点', async () => {
    const noted: unknown[] = []
    const snap = { ok: true } as never
    const { r, begin } = goalRig({ checkpoints: { snap: async () => snap, note: (id: string) => noted.push(id) } as never })
    await begin()
    await finish(r, 'G1')
    await activate(r, 'G2')
    expect(noted).toEqual(['G1'])
    expect(r.events.filter((e) => e.kind === 'rewindPoint')).toEqual([{ kind: 'rewindPoint', runId: 'r', uuid: 'G1' }])
  })

  it('关会话:目标先暂停(不然 Codex 在后台一直做下去);两轮之间关的,迟到的那一轮也停掉', async () => {
    const { r, begin, sets } = goalRig()
    await begin()
    await finish(r, 'G1')
    r.session.end()
    await ticks()
    expect(sets()).toEqual(['active', 'paused'])
    r.c().send(note('turn/started', { turn: { id: 'G2' } }))
    await ticks()
    expect(r.params('turn/interrupt')).toMatchObject({ turnId: 'G2' })
  })
})

describe('`/` 菜单和技能', () => {
  const skills: Record<string, Responder> = { 'skills/list': () => ({ data: [{ cwd: '/w', errors: [], skills: [{ name: 'tidy', description: 'd', path: '/s/tidy', enabled: true }] }] }) }

  it('开线程后报一次命令单子;`/技能` 换成技能输入', async () => {
    const r = rig({ responders: skills })
    await started(r, '/tidy 一下')
    expect(r.params('skills/list')).toEqual({ cwds: ['/w'] })
    const cmds = r.events.find((e) => e.kind === 'commands') as { commands: Array<{ name: string }> }
    expect(cmds.commands.map((c) => c.name)).toEqual(['compact', 'review', 'goal', 'tidy'])
    expect(r.params('turn/start')['input']).toEqual([
      { type: 'skill', name: 'tidy', path: '/s/tidy' },
      { type: 'text', text: '$tidy 一下', text_elements: [] }
    ])
  })

  it('Codex 不认 skills/list:菜单只有内置那几条', async () => {
    const r = rig({ responders: { 'skills/list': () => ({ __error: 'unknown method' }) } })
    await started(r)
    await until(() => r.kinds().includes('commands'))
    expect((r.events.find((e) => e.kind === 'commands') as { commands: unknown[] }).commands).toHaveLength(3)
  })
})

describe('后台命令', () => {
  const term = { itemId: 'c1', processId: 'p1', command: 'npm run dev', osPid: 1 }
  const bg: Record<string, Responder> = { 'thread/backgroundTerminals/list': () => ({ data: [term] }), 'thread/backgroundTerminals/terminate': () => ({ terminated: true }), 'thread/backgroundTerminals/clean': () => ({}) }
  const levels = (r: Rig): string[][] => r.events.filter((e): e is Extract<AgentEvent, { kind: 'bg-tasks' }> => e.kind === 'bg-tasks').map((e) => e.tasks.map((t) => t.taskId))
  const subs = (r: Rig): Array<string | undefined> => r.events.filter((e): e is Extract<AgentEvent, { kind: 'subtask' }> => e.kind === 'subtask').map((e) => e.status)
  const exited = (exitCode: number, status = exitCode === 0 ? 'completed' : 'failed'): Record<string, unknown> => note('item/completed', { item: { ...cmdItem('c1', "/bin/bash -lc 'npm run dev'"), status, exitCode } })

  async function left(over: Record<string, Responder> = {}): Promise<Rig> {
    const r = rig({ responders: { ...bg, ...over } })
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: cmdItem('c1', "/bin/bash -lc 'npm run dev'") }))
    await finish(r)
    await ticks()
    return r
  }

  it('回合完了还在跑:登记成后台任务;停得掉;自己退出时按退出码收', async () => {
    const r = await left()
    expect(levels(r)).toEqual([['c1']])
    expect(r.events.find((e) => e.kind === 'subtask')).toMatchObject({ taskType: 'local_bash', description: 'npm run dev', isBackgrounded: true })
    expect(await r.session.stopTask?.('c1')).toEqual({ ok: true })
    expect(r.params('thread/backgroundTerminals/terminate')).toEqual({ threadId: 'T1', processId: 'p1' })
    r.c().send(exited(-1))
    await ticks()
    expect(subs(r)).toEqual(['running', 'stopped'])
    expect(levels(r)).toEqual([['c1'], []])

    const q = await left()
    q.c().send(exited(3))
    await ticks()
    expect(subs(q)).toEqual(['running', 'failed'])
  })

  it('命令在回合里就完了:不问;问的那一下里完了:不登记', async () => {
    const r = rig({ responders: bg })
    await started(r)
    await activate(r)
    r.c().send(note('item/started', { item: cmdItem('c1', 'ls') }))
    r.c().send(exited(0))
    await finish(r)
    expect(r.sent('thread/backgroundTerminals/list')).toHaveLength(0)
    const q = await left({ 'thread/backgroundTerminals/list': () => 'hold' })
    q.c().send(exited(0))
    await ticks()
    q.c().send({ id: q.sent('thread/backgroundTerminals/list')[0]?.['id'], result: { data: [term] } })
    await ticks()
    expect(levels(q)).toEqual([])
  })

  it('Codex 说没停掉:如实回,之后自己退出不标成「停止」', async () => {
    const r = await left({ 'thread/backgroundTerminals/terminate': () => ({ terminated: false }) })
    expect(await r.session.stopTask?.('c1')).toMatchObject({ ok: false })
    r.c().send(exited(0))
    await ticks()
    expect(subs(r)).toEqual(['running', 'completed'])
  })

  it('关会话:留在后台的一并清掉;没起过命令就不发', async () => {
    const r = await left()
    r.session.end()
    await ticks()
    expect(r.params('thread/backgroundTerminals/clean')).toEqual({ threadId: 'T1' })
    const q = rig({ responders: bg })
    await started(q)
    q.session.end()
    await ticks()
    expect(q.sent('thread/backgroundTerminals/clean')).toHaveLength(0)
  })

  it('进程没了:标失败、标记熄灭', async () => {
    const r = await left()
    r.c().exit(1, null)
    await until(() => levels(r).length === 2)
    expect(levels(r)[1]).toEqual([])
    expect(subs(r)).toEqual(['running', 'failed'])
  })
})

describe('换了 Codex 账号之后接老对话(线程的 provider 创建时就绑死)', () => {
  const thread = (provider: string): Responder => (p) => ({ thread: { id: p['threadId'], modelProvider: provider } })
  const config = (provider: string | null): Responder => () => ({ config: { model_provider: provider } })
  const fork: Responder = () => ({ thread: { id: 'T1', modelProvider: 'selena' }, model: 'gpt-x', modelProvider: 'selena' })

  it('对不上:分叉到现在的账号接着聊,换成新 id,说一声;不走 resume', async () => {
    const seen: string[] = []
    const r = rig({ config: { resume: 'OLD', model: 'm1' }, onThread: (id) => seen.push(id), responders: { 'thread/read': thread('openai'), 'config/read': config('selena'), 'thread/fork': fork } })
    await started(r)
    expect(r.sent('thread/resume')).toHaveLength(0)
    expect(r.params('config/read')).toEqual({ cwd: '/w' })
    expect(r.params('thread/fork')).toMatchObject({ threadId: 'OLD', modelProvider: 'selena', model: 'm1', cwd: '/w', approvalPolicy: 'untrusted', approvalsReviewer: 'user', excludeTurns: true })
    expect(r.params('turn/start')).toMatchObject({ threadId: 'T1' })
    expect(r.events.find((e) => e.kind === 'session')).toMatchObject({ sessionId: 'T1' })
    expect(seen).toEqual(['T1'])
    expect(notices(r)).toEqual([expect.stringContaining('另一个 Codex 账号')])
    // 分叉的回包不说原来停在什么模式:第一轮明着切回普通模式,之后不再带。
    expect(r.params('turn/start')['collaborationMode']).toMatchObject({ mode: 'default' })
  })

  it('反过来也一样:网关账号开的,现在用自己的登录(配置里没写 provider = openai)', async () => {
    const r = rig({ config: { resume: 'OLD' }, responders: { 'thread/read': thread('selena'), 'config/read': config(null), 'thread/fork': fork } })
    await started(r)
    expect(r.params('thread/fork')).toMatchObject({ modelProvider: 'openai' })
  })

  it('同一个账号、或者问不出来:照旧 resume,什么都不说', async () => {
    for (const responders of [
      { 'thread/read': thread('selena'), 'config/read': config('selena') },
      { 'thread/read': thread('openai'), 'config/read': (() => ({ __error: 'unknown method' })) as Responder },
      { 'thread/read': (() => ({ __error: 'thread not loaded' })) as Responder, 'config/read': config('selena') }
    ]) {
      const r = rig({ config: { resume: 'OLD' }, responders })
      await started(r)
      expect(r.params('thread/resume')).toMatchObject({ threadId: 'OLD' })
      expect(r.sent('thread/fork')).toHaveLength(0)
      expect(notices(r)).toEqual([])
    }
  })

  it('新对话不问', async () => {
    const r = rig()
    await started(r)
    expect(r.sent('thread/read')).toHaveLength(0)
  })
})

describe('Fast 档(service tier)', () => {
  const tier = { id: 'priority', name: 'Fast', description: '2x speed, increased usage' }
  const slow = { ...astra, id: 'slow', model: 'slow', isDefault: false }
  const models: Record<string, Responder> = { 'model/list': () => ({ data: [{ ...astra, displayName: 'Astra', serviceTiers: [tier] }, { ...slow, displayName: 'Slow', serviceTiers: [] }] }) }
  const opened = (serviceTier: string | null = null): Record<string, Responder> => ({
    ...models,
    'thread/start': () => ({ thread: { id: 'T1' }, model: 'astra', serviceTier }),
    'thread/resume': () => ({ thread: { id: 'OLD' }, model: 'astra', serviceTier })
  })
  const tiers = (r: Rig): unknown[] => r.sent('turn/start').map((_, i) => r.params('turn/start', i)['serviceTier'])
  const say = async (r: Rig, text: string): Promise<void> => {
    await started(r, text)
    await finish(r)
  }

  it('开:带一次就留在线程上,之后不重复带;关:明着发 default', async () => {
    const r = rig({ config: { fast: true }, responders: opened() })
    await say(r, 'a')
    await say(r, 'b')
    await r.session.setFast?.(false)
    await say(r, 'c')
    await say(r, 'd')
    expect(tiers(r)).toEqual(['priority', undefined, 'default', undefined])
  })

  it('turn/start 被拒:线程没换成,下一轮还得带', async () => {
    let bad = true
    const r = rig({ config: { fast: true }, responders: { ...opened(), 'turn/start': () => (bad ? { __error: 'x' } : { turn: { id: 'U1' } }) } })
    r.session.send('a')
    await until(() => busyEdges(r).length === 2)
    bad = false
    await say(r, 'b')
    expect(tiers(r)).toEqual(['priority', 'priority'])
  })

  it('接回来的线程还开着 Fast:界面上是关的就关掉;没表态(秘书 / 后台)不碰;别的 tier 不碰', async () => {
    const first = async (serviceTier: string, fast?: boolean): Promise<unknown> => {
      const r = rig({ config: { resume: 'OLD', ...(fast === undefined ? {} : { fast }) }, responders: opened(serviceTier) })
      await say(r, 'a')
      return tiers(r)[0]
    }
    expect(await first('priority', false)).toBe('default')
    expect(await first('priority', true)).toBeUndefined()
    expect(await first('priority')).toBeUndefined()
    expect(await first('flex', false)).toBeUndefined()
  })

  it('换到没有 Fast 的模型:收回 tier;换回来再带上', async () => {
    const r = rig({ config: { fast: true }, responders: opened() })
    await say(r, 'a')
    await r.session.setModel('slow')
    await say(r, 'b')
    await r.session.setModel('astra')
    await say(r, 'c')
    expect(tiers(r)).toEqual(['priority', 'default', 'priority'])
  })

  it('网关账号:不发 priority,也不问目录', async () => {
    const r = rig({ config: { fast: true }, responders: opened(), models: () => [{ id: 'x', name: 'x', desc: '' }] })
    await say(r, 'a')
    expect(tiers(r)).toEqual([undefined])
    expect(r.sent('model/list')).toHaveLength(0)
  })

  it('模型单子:有 Fast 的行带上 Codex 自己的说明,「默认」跟默认模型走', async () => {
    const r = rig({ responders: opened() })
    expect((await r.session.supportedModels())?.map((m) => [m.id, m.fast])).toEqual([
      ['', '2x speed, increased usage'],
      ['astra', '2x speed, increased usage'],
      ['slow', undefined]
    ])
  })
})
