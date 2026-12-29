// 手机能调的那些操作。测的是**入参把关**和**落到哪个函数上** —— 这两处出错都不会报警:
// 前者让网络那头能塞进本不该塞的东西,后者让"在手机上点"和"在电脑上点"结果不一样。

import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runRemoteOp } from './phone-ops'
import {
  MAX_TASK_NOTES,
  MAX_TASK_TAG_LEN,
  REMOTE_OPS,
  type ButlerHistoryReply,
  type RunsBusyReply
} from '../shared/remote'
// 真模块,刻意不 mock —— 理由见文件末尾「runs.busy 的回包」。
import { noteBroadcastForBusy, __resetRunBusyForTest } from './run-busy'

// `harness.list` 那一组刻意用**真的** registry(纪律②),而 registry → host-term → terminal →
// **node-pty**,后者要加载对应平台的原生 .node。桩掉它纯粹是为了让这几条在非 mac 的开发机上
// 也跑得起来(否则那个 describe 整组报 `Cannot find module './prebuilds/linux-arm64//pty.node'`)。
// 这里没有任何一条用例碰终端。
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const tasks = {
  // ⚠️ 这份快照**不只喂 `tasks.list`** —— `refusal()` 拿它分辨"这条不在了"和"这条是会议镜像"
  //    (updateTask 回 null 的两种意思)。所以 `meeting` 必须在里面:不在的话那句解释会说成
  //    "已经不在了",而真实原因是"去源头改"。`mirror-anon` 是没报来源名的镜像。
  getSnapshot: vi.fn(() => ({
    tasks: [
      { id: 't-1' },
      { id: 'meeting', source: { kind: 'acme-calendar' }, mirror: { event: true, noun: '会议', ownerName: 'Acme 日历' } },
      { id: 'mirror-anon', source: { kind: 'acme-todo' }, mirror: {} }
    ]
  })),
  addTask: vi.fn((x: unknown) => ({ id: 't-1', ...(x as object) })),
  completeTask: vi.fn((id: string) => (id === 'gone' ? null : { id, state: 'DONE' })),
  setTaskState: vi.fn((id: string, s: string) => (s === 'NOPE' ? null : { id, state: s })),
  updateTask: vi.fn((id: string, patch: unknown) => (id === 'meeting' || id === 'mirror-anon' ? null : { id, ...(patch as object) })),
  clockIn: vi.fn((id: string) => ({ id, clock: 'in' })),
  clockOut: vi.fn((id: string) => ({ id, clock: 'out' })),
  // 引擎拒了之后 `gone()`/`refusal()` 拿它分辨"在回收站里"。这份桩里没有回收站 —— 真引擎上的
  // 回收站那条路在 tasks-trash.test.ts(不桩 ./tasks)。
  trashedTask: vi.fn((_id: string): unknown => undefined)
}
const butler = {
  getSnapshot: vi.fn(() => ({ inbox: [] })),
  acceptProposal: vi.fn((id: string) => ({ accepted: id })),
  dismissProposal: vi.fn((id: string) => ({ dismissed: id })),
  removeReplyDraft: vi.fn((id: string) => ({ removed: id }))
}
const attention = {
  listAttention: vi.fn(() => ({ items: [] })),
  dismissAttention: vi.fn((id: string) => ({ dismissed: id })),
  dismissAllAttention: vi.fn(() => ({ all: true }))
}
const briefing = { getBriefing: vi.fn(() => ({ greeting: '早' })) }
/**
 * 「这件事我回应了」的集散点。真模块经 butler-attention 绕回 electron,而且它的四件事
 * (撤横幅 / 止节流 / attention 降级 / 回写渲染层)各自有自己的测,这儿只看**有没有调到它**。
 */
const notifyAck = { ackEvent: vi.fn((_key: string, _opts?: { echoToRenderer?: boolean }) => {}) }
/** 秘书对话的权威日志。真模块 import 了 electron 的 app(取 userData 路径),node 环境进不来。 */
const butlerLog = { butlerHistory: vi.fn(() => ({ lines: [{ who: 'her', text: '今天有三件事' }], seq: 42 })) }
const butlerIpc = { sendReplyDraft: vi.fn(async (id: unknown, text: unknown) => ({ ok: true, message: `${String(id)}/${String(text)}` })) }
/** 账号用量 / 模型单子。真模块 import 了 electron 的 ipcMain,node 环境进不来。 */
const agentIpc = {
  accountUsage: vi.fn(async () => ({ available: true, subscriptionType: 'max', windows: [] })),
  selectableModels: vi.fn(async () => [{ id: 'claude-opus-5', name: 'Opus', desc: '' }]),
  configuredDefaultModel: vi.fn(() => 'claude-sonnet-5')
}

/** 主对话。真模块要读 `selena-state.json`(electron 的 app.getPath),node 环境进不来。 */
const remoteChat = {
  setChatOptions: vi.fn(async () => ({ ok: true as const })),
  modelsForChat: vi.fn(async (_id: string) => [{ id: 'gpt-x', name: 'GPT', desc: '' }]),
  earlierChat: vi.fn(async () => ({ lines: [], cursor: 0 })),
  // 一条 tab id → 项目 id。**mention.resolve 专用** —— 缺省 undefined,「这段对话已经不在了」
  // 那条错才有得测。
  projectIdForTab: vi.fn((): string | undefined => undefined)
}

/** 远程引擎上读一个文件(node RPC)。**mention.resolve 远程那一支专用**,别的 op 不碰它。 */
const remoteFs = { remoteFs: vi.fn(async (): Promise<unknown> => null) }

/** 语音凭据:真模块 import 了 electron 的 safeStorage,node 环境进不来。 */
const sttSecrets = {
  getSttConfig: vi.fn(() => ({ resourceId: 'volc.seedasr.auc', hotwords: ['中继'], mobileDirect: true })),
  getSttCredentials: vi.fn((): { appId: string; accessToken: string } | null => ({ appId: 'APPID', accessToken: 'SECRET' }))
}

/** 会话里碰过的文件(打开/预览的唯一授权依据)。这一组测的是**格式闸门**,不是它,所以一律放行。 */
const sessionFiles = { isSessionFile: vi.fn(() => true), noteSessionFile: vi.fn() }
/**
 * 发票。测的是**用什么参数发**的 —— 第一个参数就是这张票能读到的全部范围。
 *
 * ⚠️ 替身的形参必须和真实签名一样长(五个),哪怕后三个一个都不用:vitest 的 `mock.calls`
 *    的元素类型就是这里的形参元组,少写一个,`call[4]`(远程那组断言引擎 id 用的)在
 *    `tsc` 下就是 TS2493「长度 2 的元组没有下标 4」,而 vitest 本身照样跑绿。
 */
const previewTickets = {
  grantPreviewTicket: vi.fn(
    (_root: string, rel: string, _deviceId?: string, _now?: number, _engine?: string | null) => ({
      url: `preview/p-1/${rel}`,
      expiresAt: 0,
      id: 'p-1'
    })
  )
}
const projectList = { projects: [] as Array<{ dir: string }> }
/**
 * 「这条路径归哪台远程引擎」。**缺省全 null = 这些 fixture 都是本机项目**;要测远程那一支的
 * 用例往这张表里塞一条(键是项目根)。
 *
 * ⚠️ 少了这两格里的任何一格,任何走到 git-run/terminal 的路径会在**全量跑**时抛
 *    "No export is defined on the mock"(单跑不一定复现)。
 */
const remoteRoots = new Map<string, string>()
const remoteTargetFor = (abs: string): { harnessId: string; root: string } | null => {
  for (const [root, harnessId] of remoteRoots) {
    if (abs === root || abs.startsWith(root + '/')) return { harnessId, root }
  }
  return null
}
const projects = {
  listProjects: vi.fn(() => projectList),
  remoteHarnessForPath: vi.fn((abs: string) => remoteTargetFor(abs)?.harnessId ?? null),
  remoteTargetForPath: vi.fn(remoteTargetFor),
  // 项目 id → 目录 / 引擎 id。**mention.resolve 专用**(`files.open`/`preview.grant` 认的是
  // 绝对路径本身,不经过这两个)。
  dirForRequest: vi.fn((): string | null => null),
  harnessForRequest: vi.fn((): string => 'local')
}
/**
 * 读一个绝对路径。真模块 import 了 electron 的 ipcMain / protocol,node 环境进不来。
 *
 * ★ 替身只回**三元组**(内容 / 归哪台引擎 / 在不在项目根内)—— 这条 op 的全部价值就是把这
 *   三种情形说成三句不同的话(见 `fs-ipc.readAbsoluteFileAnywhere` 的注释),所以测的就是它。
 */
const fsIpc = {
  readAbsoluteFileAnywhere: vi.fn(async (_abs: string) => ({
    file: { content: 'hi', truncated: false, binary: false, bytes: 2, mtime: 0 } as {
      content: string
      truncated: boolean
      binary: boolean
      bytes: number
      mtime: number
    } | null,
    engine: null as string | null,
    outside: false
  })),
  // 相对路径 → 项目根内的真实绝对路径,不存在/越界一律 null。**mention.resolve 本机那支专用**。
  safeResolve: vi.fn((_rel: string, _mustExist: boolean, _root: string): string | null => null)
}

/** 对账卡那三个函数。真模块读时间线文件、问模型 —— 它们自己的行为在 activity-reconcile.test.ts 里钉着,这里只看"手机那条路落到了它们身上、入参怎么取"。 */
const reconcile = {
  pendingDays: vi.fn(async () => [{ day: '2026-10-31', segments: 2, minutes: 40 }]),
  buildCard: vi.fn(async (day: string) => ({ day, segments: [] })),
  applyDecisions: vi.fn(async (_day: string, _d: unknown) => ({ applied: 1, failed: [] }))
}
vi.mock('./activity-reconcile', () => reconcile)
vi.mock('./tasks', () => tasks)
vi.mock('./session-files', () => sessionFiles)
vi.mock('./preview-tickets', () => previewTickets)
vi.mock('./projects', () => projects)
vi.mock('./fs-ipc', () => fsIpc)
vi.mock('./stt-secrets', () => sttSecrets)
vi.mock('./butler', () => butler)
vi.mock('./butler-attention', () => attention)
vi.mock('./butler-briefing', () => briefing)
vi.mock('./notify-ack', () => notifyAck)
vi.mock('./butler-log', () => butlerLog)
vi.mock('./butler-ipc', () => butlerIpc)
vi.mock('./agent-ipc', () => agentIpc)
vi.mock('./phone-chat', () => remoteChat)
vi.mock('./harness/remote-fs', () => remoteFs)
/** 审计:只看"记了哪几条 / 有没有把正文写进去"。 */
const audits: Array<Record<string, unknown>> = []
vi.mock('./audit', () => ({ appendAudit: (e: Record<string, unknown>) => audits.push(e) }))

// `harness.list` 刻意不 mock registry(见下面那组的 ⚠️),而 B1 起 registry 的表在
// `harness-store` → 要 `app.getPath('userData')`。给一个临时目录就行:那台内建的本机引擎是
// **种子**,空目录上也长得出来,所以「手机看到的清单 = 电脑上那份」这条纪律照旧验得到。
const opsUserData = mkdtempSync(join(realpathSync(tmpdir()), 'selena-ops-ud-'))
vi.mock('electron', () => ({ app: { getPath: () => opsUserData } }))

beforeEach(() => {
  vi.clearAllMocks()
  audits.length = 0
})

describe('远程 op:入参把关', () => {
  it('拿不出 id 的一律不办(而不是拿空串去调)', async () => {
    for (const [op, bad] of [
      ['tasks.complete', undefined],
      ['tasks.complete', {}],
      ['tasks.complete', { id: 42 }],
      ['tasks.complete', { id: '' }],
      ['butler.accept-proposal', null],
      ['butler.send-reply', { text: '只有正文' }]
    ] as const) {
      await expect(runRemoteOp(op, bad)).rejects.toThrow()
    }
    expect(tasks.completeTask).not.toHaveBeenCalled()
    expect(butlerIpc.sendReplyDraft).not.toHaveBeenCalled()
  })

  it('新建只收标题,空标题拒掉', async () => {
    await expect(runRemoteOp('tasks.add', { title: '   ' })).rejects.toThrow()
    await runRemoteOp('tasks.add', { title: '路上想起的一件事', state: 'DONE', source: { kind: 'acme-calendar' } })
    // ★ 只把标题带过去 —— 多收一个字段就等于把待办引擎的字段面开给网络
    expect(tasks.addTask).toHaveBeenCalledWith({ title: '路上想起的一件事' })
  })

  it('超长标题截断,不是整条丢掉', async () => {
    await runRemoteOp('tasks.add', { title: 'x'.repeat(9999) })
    expect((tasks.addTask.mock.calls[0]![0] as { title: string }).title).toHaveLength(500)
  })
})

describe('远程 op:落到哪个函数上', () => {
  // ★ 这条是这份文件里最值钱的一条。tasks.ts 注释写明:**重复待办只由 completeTask 推进**。
  //   走 setState(DONE) 的话那条循环从此断掉(不再生成下一次),而界面上一点异常都看不出来 ——
  //   桌面端的待办详情就踩过这个洞。
  it('完成走 completeTask,绝不是 setState(DONE)', async () => {
    await runRemoteOp('tasks.complete', { id: 't-9' })
    expect(tasks.completeTask).toHaveBeenCalledWith('t-9')
    expect(tasks.setTaskState).not.toHaveBeenCalled()
  })

  // 往前翻的游标是网络那头给的 —— 一律当成脏数据夹一遍。夹不住的后果不是报错,
  // 是拿一个负数 / 小数去 slice,翻出一段位置对不上的记录来(而屏幕上看不出来)。
  it('往前翻:游标夹成非负整数,认不出的当 0(= 前面没有了)', async () => {
    for (const [given, want] of [
      [700, 700],
      [-5, 0],
      [12.7, 12],
      ['很多', 0],
      [undefined, 0]
    ] as const) {
      remoteChat.earlierChat.mockClear()
      await runRemoteOp('chat.earlier', { id: 't-1', cursor: given })
      expect(remoteChat.earlierChat).toHaveBeenCalledWith('t-1', want, false, false)
    }
  })

  it('往前翻:没给 id 就拒(不去猜是哪一段)', async () => {
    await expect(runRemoteOp('chat.earlier', { cursor: 10 })).rejects.toThrow('哪一段')
    expect(remoteChat.earlierChat).not.toHaveBeenCalled()
  })

  // 历史会话那条路的 id 是 sessionId、日志在 CLI 的 JSONL 里 —— 只有**明确**说了才走那边。
  it('往前翻:history 只认真正的 true', async () => {
    await runRemoteOp('chat.earlier', { id: 's-1', cursor: 10, history: true })
    expect(remoteChat.earlierChat).toHaveBeenCalledWith('s-1', 10, true, false)
    await runRemoteOp('chat.earlier', { id: 's-1', cursor: 10, history: 'yes' })
    expect(remoteChat.earlierChat).toHaveBeenLastCalledWith('s-1', 10, false, false)
  })

  // `isLogCursor` 决定 earlierChat 拿这个游标去切哪个数组 —— 只认**真正的** `true`,
  // 别的都当"冷底稿那个空间"(老行为的默认值),见 phone-chat.ts 的 earlierChat 文件头。
  it('往前翻:isLogCursor 只认真正的 true,原样透传', async () => {
    await runRemoteOp('chat.earlier', { id: 't-1', cursor: 10, isLogCursor: true })
    expect(remoteChat.earlierChat).toHaveBeenCalledWith('t-1', 10, false, true)
    await runRemoteOp('chat.earlier', { id: 't-1', cursor: 10, isLogCursor: 'yes' })
    expect(remoteChat.earlierChat).toHaveBeenLastCalledWith('t-1', 10, false, false)
  })

  it('改时间只碰 scheduled 一个字段', async () => {
    await runRemoteOp('tasks.reschedule', { id: 't-1', scheduled: '2026-08-04T10:30:00.000Z', title: '偷偷改标题' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { scheduled: '2026-08-04T10:30:00.000Z' })
  })

  // ★ null 必须原样传下去:主进程用 `'scheduled' in patch` 判断要不要动这个字段,
  //   而 undefined 在跨进程序列化里未必留得住 —— 真丢了就是"清除计划时间"静默失效。
  it('清除计划时间传的是 null,不是 undefined', async () => {
    await runRemoteOp('tasks.reschedule', { id: 't-1', scheduled: null })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { scheduled: null })
    expect('scheduled' in (tasks.updateTask.mock.calls[0]![1] as object)).toBe(true)
  })

  it('时间格式不对就拒,不去猜', async () => {
    for (const bad of ['明天下午', '', 123, undefined]) {
      await expect(runRemoteOp('tasks.reschedule', { id: 't-1', scheduled: bad })).rejects.toThrow('格式')
    }
    expect(tasks.updateTask).not.toHaveBeenCalled()
  })

  // ★ 截止和计划是详情那一屏并排的两行(2026-08-08 手机端加的)。**给哪个只动哪个** ——
  //   顺手把没提的那个一起写进 patch,就等于"改截止时间顺便清掉了计划时间",而界面上看不出来。
  it('改截止只动 deadline,没提的 scheduled 一个字不碰', async () => {
    await runRemoteOp('tasks.reschedule', { id: 't-1', deadline: '2026-08-09T02:00:00.000Z' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { deadline: '2026-08-09T02:00:00.000Z' })
    expect('scheduled' in (tasks.updateTask.mock.calls[0]![1] as object)).toBe(false)
  })

  it('两个一起给也行(各自清除也算)', async () => {
    await runRemoteOp('tasks.reschedule', { id: 't-1', scheduled: '2026-08-09T02:00:00.000Z', deadline: null })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { scheduled: '2026-08-09T02:00:00.000Z', deadline: null })
  })

  // ★ 一个时间字段都没给 = 拒。**不能当成"两个都清空"** —— 那是拿一次协议事故去删数据。
  it('哪个时间都没给就拒,不当成清空', async () => {
    await expect(runRemoteOp('tasks.reschedule', { id: 't-1' })).rejects.toThrow('格式')
    expect(tasks.updateTask).not.toHaveBeenCalled()
  })

  // ★ 发回复必须调**桌面那颗按钮调的同一个函数**。在这儿另写一份 = 两条路会分叉,
  //   而这一条分叉的后果是"发出去的消息不一样"。
  it('发回复走 butler-ipc 的 sendReplyDraft,不是另写一份', async () => {
    const r = await runRemoteOp('butler.send-reply', { id: 'd-1', text: '好的,我看下' })
    expect(butlerIpc.sendReplyDraft).toHaveBeenCalledWith('d-1', '好的,我看下')
    expect(r).toEqual({ ok: true, message: 'd-1/好的,我看下' })
  })

  // ★ 同上一条的理由,只是这次分叉的后果是"两块屏显示的余量不一样"。`accountUsage` 转身
  //   就是桌面 `agent:usage` 的 handler(agent-ipc 里的 readUsage,经 remoteBridge)——
  //   在这儿另写一份"遍历会话再兜底探测"就会有两套节流、两套退化路径。
  it('用量走 agent-ipc 的 accountUsage,和桌面那颗 pill 同一个函数体', async () => {
    const r = await runRemoteOp('account.usage', null)
    expect(agentIpc.accountUsage).toHaveBeenCalled()
    expect(r).toMatchObject({ available: true })
  })
})

// 待办详情那一屏(2026-08-08)要写的四个字段。**一个字段一条 op**(门槛③),所以这里逐条钉的是
// "入参认不出来时会不会静默毁数据" —— 这四条里 set-notes 是唯一能毁掉不可再生数据的那一条。
// B4:手机那一屏没有回收站页,`sections()`/搜索也不认 deletedAt —— 回收站里的待办 state
// 还是 TODO,原样发过去就挂在手机的「今天」里。在源头筛:其余字段(钟、工作流)原样透传。
describe('tasks.list:回收站里的不发给手机', () => {
  it('只筛掉 deletedAt 有值的那条;同形的活待办、钟、工作流原样', async () => {
    const snap = {
      version: 1,
      tasks: [
        { id: 't-live', title: '交周报', state: 'TODO', scheduled: '2026-11-07T10:00:00.000Z' },
        { id: 't-gone', title: '交周报', state: 'TODO', scheduled: '2026-11-07T10:00:00.000Z', deletedAt: '2026-11-07T09:00:00.000Z' }
      ],
      clocks: [{ id: 'c1', taskId: 't-gone', start: '2026-11-07T08:00:00.000Z', end: '2026-11-07T08:30:00.000Z' }],
      workflow: { active: ['TODO'], done: ['DONE'] }
    }
    tasks.getSnapshot.mockReturnValueOnce(snap as never)
    const r = (await runRemoteOp('tasks.list', {})) as typeof snap
    expect(r.tasks.map((t) => t.id)).toEqual(['t-live'])
    expect(r.clocks).toEqual(snap.clocks)
    expect(r.workflow).toEqual(snap.workflow)
    expect(r.version).toBe(1)
  })
})

describe('远程 op:详情那几个字段', () => {
  it('标题:改的是 title,空的拒掉(别让"删干净"看起来生效了)', async () => {
    await runRemoteOp('tasks.set-title', { id: 't-1', title: '  改个名字  ' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { title: '改个名字' })
    await expect(runRemoteOp('tasks.set-title', { id: 't-1', title: '   ' })).rejects.toThrow('空')
    await expect(runRemoteOp('tasks.set-title', { id: 't-1' })).rejects.toThrow('空')
  })

  // ★★ 这份数据里唯一不可再生的东西。字段丢了(序列化、手机端 bug、协议改名)**必须报错**,
  //    因为 argText 那条路会回空串,而空串在引擎里就是"把备注清掉"。
  it('备注:非字符串一律拒,绝不当成清空', async () => {
    for (const bad of [undefined, null, 42, { md: 'x' }, ['x']]) {
      await expect(runRemoteOp('tasks.set-notes', { id: 't-1', notes: bad })).rejects.toThrow('文本')
    }
    expect(tasks.updateTask).not.toHaveBeenCalled()
  })

  it('备注:空串是合法的(人真的删空了),照写', async () => {
    await runRemoteOp('tasks.set-notes', { id: 't-1', notes: '' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { notes: '' })
  })

  it('备注:超长截断到上限,不是整条丢掉', async () => {
    await runRemoteOp('tasks.set-notes', { id: 't-1', notes: 'x'.repeat(MAX_TASK_NOTES + 500) })
    expect((tasks.updateTask.mock.calls[0]![1] as { notes: string }).notes).toHaveLength(MAX_TASK_NOTES)
  })

  it('标签:数组才认,`#` 剥掉、空的丢掉、条数夹住', async () => {
    await runRemoteOp('tasks.set-tags', { id: 't-1', tags: ['#周报', ' 家里 ', '', 7, 'x'.repeat(99)] })
    const got = (tasks.updateTask.mock.calls[0]![1] as { userTags: string[] }).userTags
    expect(got).toEqual(['周报', '家里', 'x'.repeat(MAX_TASK_TAG_LEN)])
    await expect(runRemoteOp('tasks.set-tags', { id: 't-1', tags: '周报' })).rejects.toThrow('一串词')
  })

  // 默认落 `userTags`(`tags` 是源头镜像,对会议写进去会被 MIRRORED_FIELDS 闸拒掉)。
  // `field:'tags'` 是删手动待办上那枚已有标签的唯一出口 —— 少了它,手机上点 ✕ 会把
  // userTags 整片覆写成"剩下的 tags",那枚没删掉、人自己的标签反而没了。
  it('标签:默认写 userTags,只有显式 field:tags 才动镜像那一份', async () => {
    await runRemoteOp('tasks.set-tags', { id: 't-1', tags: ['周报'] })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { userTags: ['周报'] })
    tasks.updateTask.mockClear()
    await runRemoteOp('tasks.set-tags', { id: 't-1', tags: ['周报'], field: 'tags' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { tags: ['周报'] })
    tasks.updateTask.mockClear()
    // 认不出的 field 一律当默认档,别悄悄写到镜像上去。
    await runRemoteOp('tasks.set-tags', { id: 't-1', tags: ['周报'], field: 'autoTags' })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { userTags: ['周报'] })
  })

  it('等别人:只认真布尔(缺省/字符串都拒,别把"没给"当成撤掉旗子)', async () => {
    await runRemoteOp('tasks.set-waiting', { id: 't-1', waiting: true })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { waiting: true })
    await runRemoteOp('tasks.set-waiting', { id: 't-1', waiting: false })
    expect(tasks.updateTask).toHaveBeenCalledWith('t-1', { waiting: false })
    for (const bad of [undefined, 'true', 1, null]) {
      await expect(runRemoteOp('tasks.set-waiting', { id: 't-1', waiting: bad })).rejects.toThrow('旗子')
    }
  })

  // ★ `updateTask` 回 null 有两种意思,两句话让人做的事完全不同(刷新 vs 去源头改)。
  //   原来一律说"这是同步来的会议" —— 别的设备刚把那条删掉时,那句解释和事实无关。
  it('改不动时:是镜像就说去源头改,已经没了就说没了', async () => {
    await expect(runRemoteOp('tasks.set-title', { id: 'meeting', title: '偷偷改' })).rejects.toThrow(
      '这是会议,标题要改得去Acme 日历改。'
    )
    await expect(runRemoteOp('tasks.set-tags', { id: 'meeting', tags: ['x'] })).rejects.toThrow('去Acme 日历改')
    // 来源名是插件报的 —— 没报就不点名,也不替它编一个
    await expect(runRemoteOp('tasks.set-title', { id: 'mirror-anon', title: 'x' })).rejects.toThrow(
      '这是同步来的待办,标题要改得去源头改。'
    )
    // 引擎回 null 但这条压根不在快照里 ⇒ 说的是"不在了",不是"去源头改"
    tasks.updateTask.mockReturnValueOnce(null)
    await expect(runRemoteOp('tasks.set-title', { id: 'vanished', title: 'x' })).rejects.toThrow('不在了')
  })
})

// 改一段对话的档位(模型 / 用心程度 / 编辑模式)。这条 op 明着破了门槛②(见 shared/remote.ts
// 那条注释),所以它的入参把关比别的更值得钉:这里每一种坏法都是**沉默**的 ——
// 认不出的枚举被补成默认值 = 你以为调到了「极致」,其实回了「仔细」,而屏幕上什么都不显示。
describe('远程 op:改档位', () => {
  it('三样各自单发,给了哪样就只传哪样', async () => {
    await runRemoteOp('chat.set-options', { id: 'tab-1', effort: 'ultracode' })
    expect(remoteChat.setChatOptions).toHaveBeenCalledWith('tab-1', { effort: 'ultracode' })
    await runRemoteOp('chat.set-options', { id: 'tab-1', mode: 'auto' })
    expect(remoteChat.setChatOptions).toHaveBeenLastCalledWith('tab-1', { mode: 'auto' })
  })

  // ★ 「不指定模型」那一行的 id 是**空串**,它是合法输入 —— 按真值判会让"切回默认模型"
  //   这一下永远不生效(而且是静默的)。
  it('空串是合法的模型 id(那是「不指定模型」那一行)', async () => {
    await runRemoteOp('chat.set-options', { id: 'tab-1', model: '' })
    expect(remoteChat.setChatOptions).toHaveBeenCalledWith('tab-1', { model: '' })
  })

  it('认不出的档位丢掉那个字段,不补默认值', async () => {
    await runRemoteOp('chat.set-options', { id: 'tab-1', effort: '飞快', mode: 'plan' })
    expect(remoteChat.setChatOptions).toHaveBeenCalledWith('tab-1', { mode: 'plan' })
  })

  it('一样都没给 / 没说是哪段 → 拒,而不是静默办成"什么都没改"', async () => {
    await expect(runRemoteOp('chat.set-options', { id: 'tab-1' })).rejects.toThrow('改成什么')
    await expect(runRemoteOp('chat.set-options', { id: 'tab-1', effort: 'turbo', mode: 'yolo' })).rejects.toThrow('改成什么')
    await expect(runRemoteOp('chat.set-options', { effort: 'max' })).rejects.toThrow('哪一段')
    expect(remoteChat.setChatOptions).not.toHaveBeenCalled()
  })

  // ★ 别顺手往里塞第四样东西:这条 op 的名字说的就是那三个字段(门槛③)。
  it('别的字段一个都不带过去', async () => {
    await runRemoteOp('chat.set-options', { id: 'tab-1', effort: 'low', projectId: 'p-9', resume: 's-1' })
    expect(remoteChat.setChatOptions).toHaveBeenCalledWith('tab-1', { effort: 'low' })
  })

  // ★ 模型单子和桌面那颗下拉读的是同一个函数体(纪律②)—— 另写一份就会出现
  //   "手机上能选的模型和电脑上不一样"。
  it('模型单子:没带 id(老手机包)走 agent-ipc 那一个函数', async () => {
    await runRemoteOp('chat.models', null)
    expect(agentIpc.selectableModels).toHaveBeenCalledWith()
    expect(remoteChat.modelsForChat).not.toHaveBeenCalled()
  })

  it('★ 模型单子:带了 id 就问那一段对话,不是随便挑一个活会话', async () => {
    agentIpc.selectableModels.mockClear()
    expect(await runRemoteOp('chat.models', { id: 'tab-1' })).toEqual([{ id: 'gpt-x', name: 'GPT', desc: '' }])
    expect(remoteChat.modelsForChat).toHaveBeenCalledWith('tab-1')
    expect(agentIpc.selectableModels).not.toHaveBeenCalled()
  })

  // ★ 「对话」槽位实际配的模型 id ——和上面那条答的不是同一个问题(见 shared/remote.ts
  //   那条 op 的头注),回包形状是 `{ id }`,不是裸字符串。
  it('账号配置的默认模型走 agent-ipc 那一个函数,回包裹成 { id }', async () => {
    const reply = await runRemoteOp('chat.default-model', {})
    expect(agentIpc.configuredDefaultModel).toHaveBeenCalled()
    expect(reply).toEqual({ id: 'claude-sonnet-5' })
  })
})

describe('远程 op:失败要说出来', () => {
  it('待办已经不在了 → 报错,不是静默成功', async () => {
    await expect(runRemoteOp('tasks.complete', { id: 'gone' })).rejects.toThrow('不在了')
  })

  it('同步来的会议改不动时,把原因说清楚', async () => {
    await expect(runRemoteOp('tasks.reschedule', { id: 'meeting', scheduled: new Date().toISOString() })).rejects.toThrow('去Acme 日历改')
  })

  it('工作流里没有这个状态 → 报错', async () => {
    await expect(runRemoteOp('tasks.set-state', { id: 't-1', state: 'NOPE' })).rejects.toThrow()
  })
})

// ── files.open ─────────────────────────────────────────────────────────────
// 这条 op 只有一件事值得钉:**读不到的时候说的是哪句话**。
//
// 由来(2026-08-25):它原来直调 `readAbsoluteFile` 读这台 mac 的盘,而远程项目的文件在 VM 里
// ⇒ realpath 一抛,手机上每个文件行都变成"多半是刚才被删掉或改名了" —— 而文件好端端躺在 VM
// 里。§8.2 记的就是这种失效:**误导比缺功能贵得多**(人会被支去 VM 里 `ls` 确认自己没疯)。
describe('files.open:三种读不到,三句不同的话', () => {
  const remoteFile = '/home/dev/proj/src/a.ts'

  it('正常读到就把正文和 kind 一起回去', async () => {
    const got = (await runRemoteOp('files.open', { path: '/w/a.ts' }, 'dev-1')) as Record<string, unknown>
    expect(fsIpc.readAbsoluteFileAnywhere).toHaveBeenCalledWith('/w/a.ts')
    expect(got).toMatchObject({ path: '/w/a.ts', content: 'hi', bytes: 2, kind: 'text' })
    // `mtime` 是编辑器保存那条路要的,手机只读 ⇒ **不该出门**(出门就是给网络那头多一个字段)。
    expect(got['mtime']).toBeUndefined()
  })

  it('本机读不到 = 文件多半没了', async () => {
    fsIpc.readAbsoluteFileAnywhere.mockResolvedValueOnce({ file: null, engine: null, outside: false })
    await expect(runRemoteOp('files.open', { path: '/w/gone.ts' }, 'dev-1')).rejects.toThrow('删掉或改名')
  })

  // ★ 这条是这一组最值钱的:**不能说成"被删掉了"**。远端读不到几乎总是"引擎够不着",
  //   而那两句指向的下一步动作完全相反(一个去找文件,一个去看隧道)。
  it('远端读不到 = 那台引擎够不着,而不是文件没了', async () => {
    fsIpc.readAbsoluteFileAnywhere.mockResolvedValueOnce({ file: null, engine: 'colima', outside: false })
    const p = runRemoteOp('files.open', { path: remoteFile }, 'dev-1')
    await expect(p).rejects.toThrow('colima')
    await expect(p).rejects.not.toThrow('删掉或改名')
  })

  it('远端但在项目根之外 = 节点不会读它(不是坏了)', async () => {
    fsIpc.readAbsoluteFileAnywhere.mockResolvedValueOnce({ file: null, engine: 'colima', outside: true })
    await expect(runRemoteOp('files.open', { path: '/home/dev/.claude/plans/x.md' }, 'dev-1')).rejects.toThrow('之外')
  })
})

// ── preview.grant ──────────────────────────────────────────────────────────
// 这条 op 发的是一张**能力 URL**:核销时没有令牌、没有身份可验(iframe 和它的子资源都设不了
// 请求头),凭据就是 URL 本身。所以这儿只有两个数值得钉:**哪些格式发**,以及**发出去的那张
// 票能读到多大范围**。两条错了都不会报错 —— 前者是"手机上点开一片空白",后者是悄悄把一整个
// 仓库的读权限挂到了一个五分钟的 URL 上。
describe('preview.grant:发哪些格式、票能读到多大范围', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-pv-')))
  mkdirSync(join(root, 'sub'))
  for (const f of ['i.html', 'notes.md', 'a.ts', 'logo.svg', 'sub/shot.png', 'sub/spec.pdf']) {
    writeFileSync(join(root, f), 'x')
  }
  projectList.projects = [{ dir: root }]
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const grantFor = async (rel: string): Promise<[string, string]> => {
    await runRemoteOp('preview.grant', { path: join(root, rel) }, 'dev-1')
    const call = previewTickets.grantPreviewTicket.mock.calls.at(-1)!
    return [call[0], call[1]]
  }

  // ★ 只有 html 需要读**兄弟资源**(`<link href="./a.css">` 是浏览器自己顺着 pathname 发出来的
  //   下一个请求)。所以只有它拿得到项目根。
  it('html 的票覆盖整个项目根', async () => {
    expect(await grantFor('i.html')).toEqual([root, 'i.html'])
  })

  // ★★ 图片 / svg / pdf **一个兄弟资源都不读** —— 给项目根是白送出去的读权限。
  //    这条挂了不会有任何症状,直到有人拿到一张票去翻别的文件。
  it('图片 / svg / pdf 的票只覆盖它自己那一层目录', async () => {
    expect(await grantFor('sub/shot.png')).toEqual([join(root, 'sub'), 'shot.png'])
    expect(await grantFor('sub/spec.pdf')).toEqual([join(root, 'sub'), 'spec.pdf'])
    expect(await grantFor('logo.svg')).toEqual([root, 'logo.svg'])
  })

  // 文本和 markdown 走 `files.open` 就够 —— 给它们发票等于白开一条没有身份可验的路。
  it('文本和 markdown 不发票', async () => {
    for (const rel of ['notes.md', 'a.ts']) {
      await expect(runRemoteOp('preview.grant', { path: join(root, rel) }, 'dev-1')).rejects.toThrow('不用预览')
    }
    expect(previewTickets.grantPreviewTicket).not.toHaveBeenCalled()
  })

  // 授权集合那道闸在格式之前:不在集合里的路径,连"这个后缀行不行"都不该回答
  // (答了就等于让网络那头拿这条 op 探测本机有什么文件)。
  it('不在会话文件集合里的一律先拒', async () => {
    sessionFiles.isSessionFile.mockReturnValueOnce(false)
    await expect(runRemoteOp('preview.grant', { path: join(root, 'i.html') }, 'dev-1')).rejects.toThrow()
    expect(previewTickets.grantPreviewTicket).not.toHaveBeenCalled()
  })

  // ── 远程引擎上的文件(§8.2 / H7)──────────────────────────────────────────────
  // 这一支的关键是**在 realpath 之前就分开**:VM 里的路径在这台 mac 上不存在,realpath 一抛
  // 就变成上面那句"被删掉或改名了" —— 于是远程项目里每一张图都是一句假话。
  describe('远程引擎上的文件', () => {
    const vm = '/home/dev/proj'
    beforeEach(() => remoteRoots.set(vm, 'colima'))
    afterEach(() => remoteRoots.clear())

    it('图片 / svg / pdf 的票带上引擎 id,而且根**没有** realpath 过', async () => {
      await runRemoteOp('preview.grant', { path: `${vm}/sub/shot.png` }, 'dev-1')
      const call = previewTickets.grantPreviewTicket.mock.calls.at(-1)!
      // 根仍然只给它自己那一层目录(同本机那条尺度);第 5 个参数是引擎 —— 核销那一侧全靠它
      // 决定"去哪台机器上取字节"。
      expect([call[0], call[1], call[4]]).toEqual([`${vm}/sub`, 'shot.png', 'colima'])
      await runRemoteOp('preview.grant', { path: `${vm}/sub/spec.pdf` }, 'dev-1')
      const pdf = previewTickets.grantPreviewTicket.mock.calls.at(-1)!
      expect([pdf[0], pdf[1], pdf[4]]).toEqual([`${vm}/sub`, 'spec.pdf', 'colima'])
    })

    // ★ 2026-08-27(§3.5(B))之前这条测的是反面:html / pdf 抛「远程引擎上还看不了」,因为
    //   核销走的是 `fs.image`(白名单只有 9 种图片后缀)。核销换成节点的 `GET /file` 之后,
    //   放行名单和本机同一张了 —— 这条于是翻成正面:**html 在远程也要拿到整个项目根**,
    //   否则它那些 `<link href="/assets/x.css">` 会一条一条 404(表现:样式全没了)。
    it('★ html 的票覆盖整个项目根(远程也一样)', async () => {
      await runRemoteOp('preview.grant', { path: `${vm}/sub/i.html` }, 'dev-1')
      const call = previewTickets.grantPreviewTicket.mock.calls.at(-1)!
      expect([call[0], call[1], call[4]]).toEqual([vm, 'sub/i.html', 'colima'])
    })

    // 格式闸门在引擎闸门之前:文本仍然走 files.open,别因为它在远端就换一句话。
    it('文本照旧是"不用预览"', async () => {
      await expect(runRemoteOp('preview.grant', { path: `${vm}/a.ts` }, 'dev-1')).rejects.toThrow('不用预览')
    })
  })
})

// ── mention.resolve ────────────────────────────────────────────────────────
// 正文里一个**这段会话没碰过**的文件名 → 按它所在对话的项目根现查一次,查到就补登记进
// session-files。这一组钉的是三件事:入参把关、「认不出项目就拒、不悄悄落到当前项目」、
// 本机/远程两条各查对了地方、查到之后真的补了登记。
describe('mention.resolve:现查 + 补登记', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'selena-mention-')))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  beforeEach(() => {
    remoteChat.projectIdForTab.mockReturnValue('proj-1')
    projects.dirForRequest.mockReturnValue(root)
    projects.harnessForRequest.mockReturnValue('local')
  })

  it('拿不出 id / mention 都不办', async () => {
    await expect(runRemoteOp('mention.resolve', { mention: 'a.ts' }, 'dev-1')).rejects.toThrow('已经不在了')
    await expect(runRemoteOp('mention.resolve', { id: 'chat-1' }, 'dev-1')).rejects.toThrow('没说要找哪个文件')
  })

  // 格式闸门在查项目之前 —— 网络那头传一句不像路径的东西,不该往下问 dirForRequest。
  it('不像文件路径直接拒,不查项目', async () => {
    await expect(runRemoteOp('mention.resolve', { id: 'chat-1', mention: '../etc/passwd' }, 'dev-1')).rejects.toThrow('不像一个文件路径')
    expect(projects.dirForRequest).not.toHaveBeenCalled()
  })

  // ★ 这条是整件事的边界。认不出 id 归哪个项目时**不能**落到 dirForRequest 的「没给 id 用当前
  //   项目」那条后备路 —— 那样一条查不出项目的 chatId 就会悄悄查到不相干的另一个项目头上去。
  it('★ 认不出这段对话归哪个项目 ⇒ 拒,不落到当前项目上', async () => {
    remoteChat.projectIdForTab.mockReturnValueOnce(undefined)
    await expect(runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'a.ts' }, 'dev-1')).rejects.toThrow('这段对话已经不在了')
    expect(projects.dirForRequest).not.toHaveBeenCalled()
  })

  it('项目现在打不开就拒', async () => {
    projects.dirForRequest.mockReturnValueOnce(null)
    await expect(runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'a.ts' }, 'dev-1')).rejects.toThrow('这个项目现在打不开')
  })

  describe('本机项目', () => {
    it('查到就回真实路径,并补登记进 session-files', async () => {
      const abs = join(root, 'a.ts')
      fsIpc.safeResolve.mockReturnValueOnce(abs)
      const got = await runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'a.ts:12' }, 'dev-1')
      // 行号是 parseFileMention 自己的活,mention.resolve 不该把它掺进查找参数里。
      expect(fsIpc.safeResolve).toHaveBeenCalledWith('a.ts', true, root)
      expect(got).toEqual({ path: abs })
      expect(sessionFiles.noteSessionFile).toHaveBeenCalledWith(abs)
    })

    it('这个项目根里真没有 ⇒ 说找不到,不补登记', async () => {
      fsIpc.safeResolve.mockReturnValueOnce(null)
      await expect(runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'nope.ts' }, 'dev-1')).rejects.toThrow('这个项目里找不到这个文件')
      expect(sessionFiles.noteSessionFile).not.toHaveBeenCalled()
    })
  })

  // `colima` 是 harness-store 首次启动就种下的那条远程记录(见 harness-store.ts 的
  // COLIMA_SEED)—— 这里借用它,不用另外造一台假的远程引擎。
  describe('远程项目', () => {
    beforeEach(() => projects.harnessForRequest.mockReturnValue('colima'))

    it('查到就按 VM 侧路径拼出绝对路径,并补登记', async () => {
      remoteFs.remoteFs.mockResolvedValueOnce({ content: 'x', truncated: false, binary: false, bytes: 1, mtime: 0 })
      const got = await runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'src/a.ts' }, 'dev-1')
      expect(remoteFs.remoteFs).toHaveBeenCalledWith('colima', { op: 'fs.read', root, path: 'src/a.ts' })
      const abs = `${root}/src/a.ts`
      expect(got).toEqual({ path: abs })
      expect(sessionFiles.noteSessionFile).toHaveBeenCalledWith(abs)
    })

    it('那台引擎读不到 ⇒ 说找不到(不区分「没有」和「引擎连不上」—— 这条 op 没有 files.open 那三句话的成本)', async () => {
      remoteFs.remoteFs.mockResolvedValueOnce(null)
      await expect(runRemoteOp('mention.resolve', { id: 'chat-1', mention: 'a.ts' }, 'dev-1')).rejects.toThrow('这个项目里找不到这个文件')
    })
  })
})

// ── `harness.list`:这台电脑上有哪些执行引擎(H6)────────────────────────────────
//
// ⚠️ `./harness/registry` **刻意不 mock** —— 这条 op 的全部价值就是"手机看到的引擎清单
//    和电脑上那份是同一份"(纪律②)。拿假的替掉,这一组就什么都没测。
describe('harness.list', () => {
  it('回的是收窄过的记录:**不带 endpoint / backend**', async () => {
    const rows = (await runRemoteOp('harness.list', {})) as Array<Record<string, unknown>>
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      // ★ 出门的键**逐个点名**,不是"没有 endpoint 就行":将来往 Harness 上加字段
      //   (凭证路径、SSH 用户名…)时,这条会在这儿绊倒 —— 那正是它该发生的地方。
      expect(Object.keys(r).sort(), String(r['id'])).toEqual(['id', 'location', 'name', 'runtime'])
      expect(r).not.toHaveProperty('endpoint')
      expect(r).not.toHaveProperty('backend')
    }
  })

  // 就地那台永远在(它 = 今天的隐式行为),而手机端拿 id 去查名字,查不到就画 id 本身。
  it('清单里有就地那台,而且和 registry 是同一份', async () => {
    const rows = (await runRemoteOp('harness.list', {})) as Array<{ id: string; name: string }>
    const { listHarnesses } = await import('./harness/registry')
    expect(rows.map((r) => r.id)).toEqual(listHarnesses().map((h) => h.id))
    expect(rows.some((r) => r.id === 'local')).toBe(true)
  })

  // 纯读 —— 它一条审计都不该留(同 tasks.list:看一眼不是"在外面留下了什么")。
  it('不进审计', async () => {
    await runRemoteOp('harness.list', {}, 'dev-1')
    expect(audits).toEqual([])
  })
})

describe('白名单本身', () => {
  // ★ 加了 op 却忘了实现 = 手机上点了没反应。这条把"表"和"实现"钉在一起。
  it('白名单里每一条都真能跑到实现(不落到 default)', async () => {
    for (const op of REMOTE_OPS) {
      // 给一份"什么都对"的入参,只看它会不会撞上「还没接上」
      const arg = { id: 'x', text: 't', title: 't', state: 'TODO', scheduled: null }
      const err = await runRemoteOp(op, arg).then(() => '', (e: Error) => e.message)
      expect(err, op).not.toContain('还没接上')
    }
  })

  // ★ 通用写接口一条都不许在表里 —— 它等于把整个引擎的字段面开给网络。
  //   删除也刻意不给(远程的正常路径全都可逆)。
  //
  // ⚠️ `chat.set-options` 是这条规矩上**唯一的、写明了的例外**(2026-08-09 用户要的:手机上
  //    要能改模型/用心程度/编辑模式)。它为什么可以破例、被什么夹着,写在 shared/remote.ts
  //    那条 op 上;这里只钉住"例外**只有这一条**" —— 下一个想叫 `xxx.set-options` 的 op
  //    会在这儿绊倒,那正是它该发生的地方。
  it('表里没有通用 update,也没有删除', () => {
    expect(REMOTE_OPS).not.toContain('tasks.update')
    expect(REMOTE_OPS).not.toContain('tasks.remove')
    const generic = REMOTE_OPS.filter(
      (o) => /remove|delete|set-permissions|set-.*option/.test(o) && !o.includes('reply')
    )
    expect(generic).toEqual(['chat.set-options'])
  })

  // ★ 破例只到"这一段对话的三个档位"为止。**全局设置、权限规则、秘书那段的档位一条都没有** ——
  //   那些不属于"这一段对话",而且改了会对以后每一轮、每一次启动生效。
  it('没有全局设置 / 权限规则 / 秘书档位那类 op', () => {
    for (const o of REMOTE_OPS) {
      expect(o.startsWith('settings.'), o).toBe(false)
      expect(/permission|butler\.set-/.test(o), o).toBe(false)
    }
  })
})


// ── `runs.busy` 的回包 ─────────────────────────────────────────────────────────
//
// 这一条喂的是手机的**中途入场**:busy 是边沿事件,手机每次锁屏回来都得先问一句"现在谁在跑"。
//
// **键名那一半不用测** —— 由 shared 的 `RunsBusyReply` 管着,两边引同一个类型,改了当场编不过。
// 这儿钉的是类型**够不到**的那一半:dispatch 到底有没有去问 run-busy 的电平。
// 回一个写死的 `{ runs: [] }` 类型照样过;`busyRunIds()` 把已经停掉的也一起吐出来,类型也照样过。
// 而这两种坏法长的是同一个样子,正是 432c628 那个洞的原样:一段跑了五分钟的对话,手机连上去
// 读到"闲着",品牌发丝不流 —— 界面不报错、不塌,只是**在说假话**。
//
// ⚠️ **到边界为止,刻意不 import `src/mobile`。** 两棵树各有自己的 tsconfig(main 没有
//    `@shared` 别名、mobile 没有 node types),跨过去 import 会把对面整棵树拖进本侧的 program:
//    下一个人往 busy.ts 里加一句 DOM,`typecheck:node` 就会红在一个跟他毫无关系的地方。
//    手机那半边(`seed()` 是整份替换、条带那条 class)由 src/mobile/src/busy.test.ts 自己钉。
describe('runs.busy:回包真的是此刻的电平', () => {
  beforeEach(() => __resetRunBusyForTest())

  /** 回包原样问一次。类型注解在这儿就是那道编译期闸门 —— 键名改了这一行先编不过。 */
  const ask = async (): Promise<RunsBusyReply> => (await runRemoteOp('runs.busy', null)) as RunsBusyReply

  it('★ 几段在跑 ⇒ 回包里就是那几段(不是写死的空数组)', async () => {
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'r-1', busy: true })
    // 秘书后台巡视也算在干活 —— 条带是全局的一条
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'butler', busy: true })
    expect([...(await ask()).runs].sort()).toEqual(['butler', 'r-1'])
  })

  // ★ 这条是 432c628 的正题:停掉的那段必须从回包里消失。要是把电平里 false 的那些也一起
  //   吐出来,手机一重连就会灌到一份"永远有人在跑"的清单 —— 发丝从此一直流。
  it('★ 停掉的那段不在回包里了', async () => {
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'r-1', busy: true })
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'r-2', busy: true })
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'r-1', busy: false })
    expect((await ask()).runs).toEqual(['r-2'])
  })

  // ★ 空的时候必须是**真空数组**,不是缺字段。手机那头读不到键就当"没人在跑" —— 于是
  //   "回包坏了"和"她真闲着"长得一模一样,坏了也没人知道。
  it('没人在跑 ⇒ 空数组,而不是缺字段', async () => {
    const reply = await ask()
    expect(Array.isArray(reply.runs)).toBe(true)
    expect(reply.runs).toEqual([])
  })
})


// ── `butler.history` 的回包 ────────────────────────────────────────────────────
//
// 这一条喂的是**手机上看不看得见秘书历史**(2026-08-06 用户实测:"PWA 模式下秘书历史消息
// 看不到")。秘书那一屏此前只靠广播往里加行,PWA 每次从主屏图标启动都是一片空白。
//
// 键名那一半由 `ButlerHistoryReply` 管着(两边引同一个类型)。这儿钉的是类型**够不到**的
// 那三件事,而它们坏起来长得都不像坏:
//  · 没去问日志 → 回一个写死的 `{lines: [], seq: 0}` 类型照样过,界面上就是"她还没说过话";
//  · `seq` 没原样带上 → 手机的接缝对不上,历史和实时重叠的那几条被折两遍(同一句话两遍);
//  · `busy` 没问电平 → 一段正在跑的对话在手机上显示成闲着(和 `runs.busy` 那条同一个洞)。
describe('butler.history:回包是真的历史 + 真的接缝 + 真的电平', () => {
  beforeEach(() => __resetRunBusyForTest())

  const ask = async (): Promise<ButlerHistoryReply> => (await runRemoteOp('butler.history', null)) as ButlerHistoryReply

  it('★ 行和接缝序号都来自权威日志,不是写死的空壳', async () => {
    const reply = await ask()
    expect(butlerLog.butlerHistory).toHaveBeenCalled()
    expect(reply.lines).toEqual([{ who: 'her', text: '今天有三件事' }])
    // ★ 序号必须**原样**带上。改成 0 / 改成行数,类型都照样过,而手机的接缝会当场失效。
    expect(reply.seq).toBe(42)
  })

  it('★ busy 问的是秘书那一段的电平(不是写死的 false)', async () => {
    expect((await ask()).busy).toBe(false)
    // 秘书那段的 runId 是固定的 `__butler__`(BUTLER_RUN_ID)。
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: '__butler__', busy: true })
    expect((await ask()).busy).toBe(true)
    // ★ 别的对话在跑**不算**她在忙 —— 拿 `busyRunIds().length > 0` 之类去糊会在这条上翻车。
    __resetRunBusyForTest()
    noteBroadcastForBusy('agent:event', { kind: 'busy', runId: 'tab-7', busy: true })
    expect((await ask()).busy).toBe(false)
  })
})

describe('远程动作的留痕', () => {
  // ★ 判据是「这一下在外面留下了什么」:让 agent 干活 / 答了卡 / 以你的名义发了消息。
  //   看一眼待办、翻一下简报不记 —— 那是噪音,而且每几秒就来一次。
  it('会留痕的那几条记了,看一眼的那些不记', async () => {
    await runRemoteOp('tasks.list', {})
    await runRemoteOp('butler.snapshot', {})
    expect(audits).toEqual([])

    await runRemoteOp('chat.send', { id: 't1', text: '去改一下' }, 'd-abc').catch(() => undefined)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ decision: 'remote-action', tool: 'chat.send' })
    expect(String(audits[0]!['title'])).toContain('d-abc')
  })

  // ★ 留痕是为了回答"有没有别人动过",不是留一份你说过什么的副本。
  it('绝不把正文写进审计', async () => {
    await runRemoteOp('chat.send', { id: 't1', text: '这句话不能出现在审计里' }, 'd-1').catch(() => undefined)
    await runRemoteOp('butler.send', { text: '这句也是' }, 'd-1').catch(() => undefined)
    expect(JSON.stringify(audits)).not.toContain('不能出现')
    expect(JSON.stringify(audits)).not.toContain('这句也是')
  })

  it('真发回复那条标成不可撤销', async () => {
    await runRemoteOp('butler.send-reply', { id: 'd-1', text: 'x' }, 'd-1')
    expect(audits.at(-1)).toMatchObject({ danger: 'irreversible' })
  })
})

// ── `notify.ack`:在手机上点开那条推送 = 电脑上四个出口一起暗 ────────────────────
//
// 这是「一个事件多个出口」的第三条入口路(另两条:桌面横幅点击、🔔 里点那一行)。三条路
// 必须落到**同一个** `ackEvent` 上 —— 各抄一遍那四件事的话,漏掉任何一件都是静默的,
// 而且只有其中一条路坏,更难发现(见 notify-ack.ts 文件头)。

describe('notify.ack:手机上点开推送,电脑上跟着暗', () => {
  beforeEach(() => notifyAck.ackEvent.mockClear())

  it('★ 落到唯一那个集散点上,而且要求回写渲染层', async () => {
    await expect(runRemoteOp('notify.ack', { id: 'alarm:cpu-high' })).resolves.toEqual({ ok: true })
    expect(notifyAck.ackEvent).toHaveBeenCalledWith('alarm:cpu-high', { echoToRenderer: true })
  })

  // ⚠️ `echoToRenderer` 漏掉不会报错、这条 op 照样回 ok —— 表现只是"我在手机上点了,
  //    回到电脑前红点还亮着",也就是这整个项目要治的那个病本身。所以单独钉一下。
  it('echoToRenderer 必须是 true —— 渲染层压根不知道手机上发生过这件事', async () => {
    await runRemoteOp('notify.ack', { id: 'notice:7' })
    expect(notifyAck.ackEvent.mock.calls[0]![1]?.echoToRenderer).toBe(true)
  })

  it('没给 id ⇒ 拒,不空转 ack 一件没有名字的事', async () => {
    await expect(runRemoteOp('notify.ack', {})).rejects.toThrow()
    await expect(runRemoteOp('notify.ack', { id: '' })).rejects.toThrow()
    expect(notifyAck.ackEvent).not.toHaveBeenCalled()
  })

  // ★ 标已读不改变外面世界的任何东西,而且手机每收一条推送就可能来一次 —— 记进审计是噪音。
  //   对照上面那组:留痕的判据是"这一下在外面留下了什么"。
  it('不进审计', async () => {
    audits.length = 0
    await runRemoteOp('notify.ack', { id: 'notice:7' }, 'd-1')
    expect(audits).toEqual([])
  })
})

// 全表唯一一条把机密读出去的 op —— 破例的理由和护栏写在 shared/remote.ts 那条注释上。
// 这里钉的就是那几条护栏,因为它们坏掉的样子都是**沉默**的:开关失效没人看得见,
// 而"手机上语音突然不能用了"和"密钥被多发了一份"长得完全不一样。
describe('stt.creds:把语音凭据交给手机', () => {
  it('开着的时候给凭据,而且热词/resourceId 一起给(否则手机识别出来的和电脑不一样)', async () => {
    expect(await runRemoteOp('stt.creds', {}, 'd-phone')).toEqual({
      appId: 'APPID',
      accessToken: 'SECRET',
      resourceId: 'volc.seedasr.auc',
      hotwords: ['中继']
    })
  })

  it('设置里关掉直连 ⇒ 回 null,而且**根本不去解密** —— 关了就不该碰 Keychain', async () => {
    sttSecrets.getSttConfig.mockReturnValueOnce({ resourceId: 'volc.seedasr.auc', hotwords: [], mobileDirect: false })
    expect(await runRemoteOp('stt.creds', {})).toBeNull()
    expect(sttSecrets.getSttCredentials).not.toHaveBeenCalled()
  })

  it('还没配密钥 ⇒ 回 null(手机端会安静退回「传回电脑识别」,不是报错)', async () => {
    sttSecrets.getSttCredentials.mockReturnValueOnce(null)
    expect(await runRemoteOp('stt.creds', {})).toBeNull()
  })

  it('留痕记了一笔,但审计里**没有密钥本身**', async () => {
    await runRemoteOp('stt.creds', {}, 'd-phone')
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ tool: 'stt.creds', decision: 'remote-action' })
    expect(String(audits[0]!['title'])).toContain('d-phone')
    expect(JSON.stringify(audits)).not.toContain('SECRET')
    expect(JSON.stringify(audits)).not.toContain('APPID')
  })
})

describe('activity.*:手机上的对账卡', () => {
  it('三条落到桌面 IPC 那同三个函数上;day 从对象里取', async () => {
    expect(await runRemoteOp('activity.pending', null)).toEqual([{ day: '2026-10-31', segments: 2, minutes: 40 }])
    await runRemoteOp('activity.reconcile', { day: '2026-10-30' })
    expect(reconcile.buildCard).toHaveBeenCalledWith('2026-10-30')
    await runRemoteOp('activity.apply', { day: '2026-10-30', decisions: [{ segmentId: 's1', action: 'drop' }] })
    expect(reconcile.applyDecisions).toHaveBeenCalledWith('2026-10-30', [{ segmentId: 's1', action: 'drop' }])
  })

  it('day 不是字符串 ⇒ 交下去的是空串(由 buildCard / applyDecisions 判成"日期不对"),不是 undefined', async () => {
    await runRemoteOp('activity.reconcile', { day: 20261030 })
    expect(reconcile.buildCard).toHaveBeenCalledWith('')
  })

  // ★ 绑定决定以后每一天的自动开钟,只在电脑上做。手机传了 bind:true 也到不了 applyDecisions。
  it('apply:bind 一律剥掉,其余字段原样;认不出的元素原样交下去由 coerceDecision 判失败', async () => {
    const assign = { segmentId: 's1', action: 'assign', taskId: 't1', bind: true }
    await runRemoteOp('activity.apply', { day: '2026-10-30', decisions: [assign, 'garbage', null] })
    expect(reconcile.applyDecisions).toHaveBeenCalledWith('2026-10-30', [{ segmentId: 's1', action: 'assign', taskId: 't1' }, 'garbage', null])
  })

  it('apply:decisions 不是数组 ⇒ 拒,不去落账', async () => {
    await expect(runRemoteOp('activity.apply', { day: '2026-10-30' })).rejects.toThrow('没有要提交的选择')
    expect(reconcile.applyDecisions).not.toHaveBeenCalled()
  })
})

describe('presence.report:手机在不在前台', () => {
  // 真模块(纯内存、无 import 副作用),刻意不 mock:要钉的是"报上来的东西最后被采样器读成什么"。
  beforeEach(async () => (await import('./phone-presence'))._resetPhonePresenceForTest())

  it('前台 + 打开着一段对话 ⇒ 记成在前台,项目按那段对话查;挂在令牌认出的设备上', async () => {
    remoteChat.projectIdForTab.mockReturnValueOnce('pA')
    expect(await runRemoteOp('presence.report', { fg: true, chatId: 'tab-1' }, 'dev-1')).toEqual({ ok: true })
    expect(remoteChat.projectIdForTab).toHaveBeenCalledWith('tab-1')
    expect((await import('./phone-presence')).phoneForeground()).toEqual({ projectId: 'pA' })
  })

  it('没开对话(chatId 空串)⇒ 在前台但没有项目,也不去查', async () => {
    await runRemoteOp('presence.report', { fg: true, chatId: '' }, 'dev-1')
    expect(remoteChat.projectIdForTab).not.toHaveBeenCalled()
    expect((await import('./phone-presence')).phoneForeground()).toEqual({})
  })

  // ★ 把坏掉的上报办成"在前台"会凭空多出工时;反方向最多少记一分钟。
  it('fg 不是真布尔(字符串 "true" / 1 / 缺)⇒ 一律当不在前台', async () => {
    const { phoneForeground } = await import('./phone-presence')
    for (const fg of ['true', 1, undefined]) {
      await runRemoteOp('presence.report', { fg, chatId: 'tab-1' }, 'dev-1')
      expect(phoneForeground(), String(fg)).toBeNull()
    }
  })

  it('切后台那一下会把同一台设备的前台撤掉', async () => {
    const { phoneForeground } = await import('./phone-presence')
    await runRemoteOp('presence.report', { fg: true, chatId: '' }, 'dev-1')
    expect(phoneForeground()).not.toBeNull()
    await runRemoteOp('presence.report', { fg: false, chatId: '' }, 'dev-1')
    expect(phoneForeground()).toBeNull()
  })

  it('不进审计(一分钟一次的心跳,不在外面留下任何东西)', async () => {
    await runRemoteOp('presence.report', { fg: true, chatId: '' }, 'dev-1')
    expect(audits).toEqual([])
  })
})
