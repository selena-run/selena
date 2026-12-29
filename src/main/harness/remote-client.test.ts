/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'crypto'
import { createRemoteHarnessClient, type RemoteHarnessClient } from './remote-client'
import { serveHarnessNode } from './node/serve'
import { COLIMA_NODE_CAPS } from './node/headless-driver'
import { hostExecPermissionRequest, type HostExecContext } from './host-exec'
import type { ControlMsg, NodeMsg } from './transport'
import type { AgentSession, HarnessDriver, SessionConfig, SessionHandlers } from './driver'
import type { AgentAnswer, AgentEvent, PermissionDecision, PermissionRequest, RawLogEntry, SideAnswer, SudoAskpassRequest } from '../../shared/agent'
import type { Harness } from '../../shared/harness'
import type { HostExecRequest } from '../../shared/host-exec'
import { AUTH_EXPIRED_TEXT, LOGIN_GUIDANCE } from '../agent-helpers'

// 「档位在渲染层之外被改了」的广播通道。真身要 electron(BrowserWindow / app.getPath),
// 这一组只关心**什么时候该喊、喊的是什么**,所以整个桩掉。
const noteRemoteTabOptions = vi.fn()
vi.mock('../phone-tab-options', () => ({ noteRemoteTabOptions: (...a: unknown[]) => noteRemoteTabOptions(...a) }))
// 会话拆掉之后才到的"会话记录没存下来" —— 真身走 notify-event(electron Notification + 🔔),桩掉只看喊没喊。
const notifyWritesLostAfterEnd = vi.fn()
vi.mock('../writes-lost-notify', () => ({ notifyWritesLostAfterEnd: (...a: unknown[]) => notifyWritesLostAfterEnd(...a) }))

const HARNESS: Harness = { id: 'colima', name: 'colima', runtime: 'claude-code', location: 'remote' }
const RUN = 'tab-1'
const RUN2 = 'tab-2'

/** 造一个客户端 + 捕获它发出的 ControlMsg。 */
function makeClient() {
  const sent: ControlMsg[] = []
  const client = createRemoteHarnessClient({ harness: HARNESS, caps: COLIMA_NODE_CAPS, transport: { send: (m) => sent.push(m) } })
  const ofType = <T extends ControlMsg['t']>(t: T) => sent.filter((m) => m.t === t) as Array<Extract<ControlMsg, { t: T }>>
  const last = () => sent[sent.length - 1]
  return { client, sent, ofType, last }
}

/** 造一组可驱动的 handlers:记录事件、手动落定权限/提问、暴露最近一次的信号与请求。 */
function makeHandlers() {
  const events: AgentEvent[] = []
  let permResolve: ((d: PermissionDecision) => void) | null = null
  let permReject: ((e: unknown) => void) | null = null
  let answerResolve: ((a: AgentAnswer) => void) | null = null
  let askpassResolve: ((p: string | null) => void) | null = null
  let askpassReject: ((e: unknown) => void) | null = null
  let lastPermSignal: AbortSignal | null = null
  let lastPermReq: PermissionRequest | null = null
  const askpassInfos: SudoAskpassRequest[] = []
  const handlers: SessionHandlers = {
    onEvent: (e) => events.push(e),
    requestPermission: (req, signal) =>
      new Promise<PermissionDecision>((res, rej) => {
        permResolve = res
        permReject = rej
        lastPermSignal = signal
        lastPermReq = req
      }),
    requestAnswer: (_q, _signal) =>
      new Promise<AgentAnswer>((res) => {
        answerResolve = res
      }),
    requestAskpassPassword: (info, _signal) =>
      new Promise<string | null>((res, rej) => {
        askpassInfos.push(info)
        askpassResolve = res
        askpassReject = rej
      })
  }
  return {
    handlers,
    events,
    resolvePerm: (d: PermissionDecision) => permResolve?.(d),
    rejectPerm: (e: unknown) => permReject?.(e),
    resolveAnswer: (a: AgentAnswer) => answerResolve?.(a),
    resolveAskpass: (p: string | null) => askpassResolve?.(p),
    rejectAskpass: (e: unknown) => askpassReject?.(e),
    signal: () => lastPermSignal,
    permReq: () => lastPermReq,
    askpassInfos
  }
}

const permReqMsg = (runId: string, requestId: string): NodeMsg => ({
  t: 'permission-request',
  request: { runId, requestId, tool: 'Bash' } as unknown as PermissionRequest
})

// ─────────────────────────────────────────────────────────────────────────────
// 隔离单测:捕获 ControlMsg + 手工喂 NodeMsg。
// ─────────────────────────────────────────────────────────────────────────────

describe('RemoteHarnessClient · 会话与输入', () => {
  it('createSession → create ControlMsg(带 config);capabilities/harness 透传', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN, effort: 'high', ultracode: true }, h.handlers)
    const creates = ofType('create')
    expect(creates).toHaveLength(1)
    expect(creates[0].config.runId).toBe(RUN)
    expect(client.driver.harness).toBe(HARNESS)
    expect(client.driver.capabilities()).toBe(COLIMA_NODE_CAPS)
  })

  // 名单必须**过 wire**:VM 里读不到任何 mac 设置,不带就等于「这台引擎上没有 deny 名单」。
  it('createSession 把工具名单原样放进 create 的 config', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    const permissions = { allow: ['Bash(*)', 'Read(*)'], deny: ['WebFetch', 'mcp__gitlab__*'] }
    client.driver.createSession({ cwd: '/w', runId: RUN, permissions }, h.handlers)
    expect(ofType('create')[0].config.permissions).toEqual(permissions)
  })

  // ── 技能内容(A+B,2026-09-03)────────────────────────────────────────────────
  // 内容不再躺在 `create` 里,而是先走 `skills-blobs` 帧、按内容地址、按连接去重。
  describe('技能内容按 sha 分帧 + 连接级去重', () => {
    const SHA = (c: string) => c.repeat(64)
    const skillCfg = (blobs: Record<string, string>): Partial<SessionConfig> => ({
      skills: [{ name: 'selena-skills', files: { 'skills/d/SKILL.md': { sha: Object.keys(blobs)[0], size: 3 } } }],
      skillBlobs: blobs
    })

    it('★ blob 帧排在 create **之前** —— 节点按到达顺序处理,装配时缓存才是齐的', () => {
      const { client, sent } = makeClient()
      client.driver.createSession({ cwd: '/w', runId: RUN, ...skillCfg({ [SHA('a')]: 'aGk=' }) }, makeHandlers().handlers)
      expect(sent.map((m) => m.t)).toEqual(['skills-blobs', 'create'])
    })

    it('★ create 里**不再带** skillBlobs —— 内容只有一条路进 VM', () => {
      const { client, ofType } = makeClient()
      client.driver.createSession({ cwd: '/w', runId: RUN, ...skillCfg({ [SHA('a')]: 'aGk=' }) }, makeHandlers().handlers)
      const cfg = ofType('create')[0].config as unknown as Record<string, unknown>
      expect('skillBlobs' in cfg).toBe(false)
      // 清单还在:节点靠它知道"哪个文件是哪个 sha"。
      expect(ofType('create')[0].config.skills).toHaveLength(1)
    })

    it('★ 第二段会话同样的内容一块都不再发(B 的全部意义)', () => {
      const { client, ofType } = makeClient()
      const cfg = skillCfg({ [SHA('a')]: 'aGk=' })
      client.driver.createSession({ cwd: '/w', runId: RUN, ...cfg }, makeHandlers().handlers)
      client.driver.createSession({ cwd: '/w', runId: RUN2, ...cfg }, makeHandlers().handlers)
      expect(ofType('skills-blobs')).toHaveLength(1)
      expect(ofType('create')).toHaveLength(2)
    })

    it('★ 只补新增的那一块,已送过的不重发', () => {
      const { client, ofType } = makeClient()
      client.driver.createSession({ cwd: '/w', runId: RUN, ...skillCfg({ [SHA('a')]: 'aGk=' }) }, makeHandlers().handlers)
      client.driver.createSession(
        { cwd: '/w', runId: RUN2, ...skillCfg({ [SHA('a')]: 'aGk=', [SHA('b')]: 'eQ==' }) },
        makeHandlers().handlers
      )
      const frames = ofType('skills-blobs')
      expect(frames).toHaveLength(2)
      expect(frames[1].blobs.map((b) => b.sha)).toEqual([SHA('b')])
    })

    it('全部都送过了 → 一帧都不发(而不是发个空帧占一次往返)', () => {
      const { client, ofType } = makeClient()
      const cfg = skillCfg({ [SHA('a')]: 'aGk=' })
      client.driver.createSession({ cwd: '/w', runId: RUN, ...cfg }, makeHandlers().handlers)
      client.driver.createSession({ cwd: '/w', runId: RUN2, ...cfg }, makeHandlers().handlers)
      expect(ofType('skills-blobs')).toHaveLength(1)
    })

    it('★ 节点回 skills-missing → 那几块被划回"没送过",下一段会话自动补上', () => {
      const { client, ofType } = makeClient()
      const cfg = skillCfg({ [SHA('a')]: 'aGk=' })
      client.driver.createSession({ cwd: '/w', runId: RUN, ...cfg }, makeHandlers().handlers)
      client.handle({ t: 'skills-missing', shas: [SHA('a')] } satisfies NodeMsg)
      client.driver.createSession({ cwd: '/w', runId: RUN2, ...cfg }, makeHandlers().handlers)
      const frames = ofType('skills-blobs')
      expect(frames).toHaveLength(2)
      expect(frames[1].blobs.map((b) => b.sha)).toEqual([SHA('a')])
    })

    it('★ 按 base64 长度切帧 —— 一帧装不下就分多帧(ws 单帧有上限)', () => {
      const { client, ofType } = makeClient()
      // 每块 4 MiB base64,三块 = 12 MiB > 6 MiB 的每帧预算 → 至少三帧(先 flush 再放的规则下,
      // 第一块占一帧、第二块占一帧、第三块占一帧)。
      const big = 'a'.repeat(4 * 1024 * 1024)
      const blobs = { [SHA('a')]: big, [SHA('b')]: big, [SHA('c')]: big }
      client.driver.createSession({ cwd: '/w', runId: RUN, ...skillCfg(blobs) }, makeHandlers().handlers)
      const frames = ofType('skills-blobs')
      expect(frames.length).toBeGreaterThanOrEqual(3)
      for (const f of frames) expect(f.blobs.reduce((n, b) => n + b.b64.length, 0)).toBeLessThanOrEqual(6 * 1024 * 1024)
      // 一块都不能漏 —— 分帧是运输细节,不是取舍。
      expect(frames.flatMap((f) => f.blobs.map((b) => b.sha)).sort()).toEqual([SHA('a'), SHA('b'), SHA('c')].sort())
    })

    it('没有技能的会话:一帧都不发(本机 tab 远比远程 tab 常见,别为空转付代价)', () => {
      const { client, ofType, sent } = makeClient()
      client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
      expect(ofType('skills-blobs')).toHaveLength(0)
      expect(sent.map((m) => m.t)).toEqual(['create'])
    })
  })

  it('setPermissions → set-perms ControlMsg,由匹配 cid 的 result 落定', async () => {
    const { client, last } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const rules = { allow: [], deny: ['WebFetch'] }
    const p = s.setPermissions?.(rules)
    const msg = last() as Extract<ControlMsg, { t: 'set-perms' }>
    expect(msg.t).toBe('set-perms')
    expect(msg).toMatchObject({ runId: RUN, permissions: rules })
    client.handle({ t: 'result', cid: msg.cid, ok: true } satisfies NodeMsg)
    await expect(p).resolves.toBeUndefined()
  })

  it('setFast → set-fast ControlMsg(关也照发),由匹配 cid 的 result 落定', async () => {
    const { client, ofType } = makeClient()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    const on = s.setFast?.(true)
    const off = s.setFast?.(false)
    const msgs = ofType('set-fast')
    expect(msgs.map((m) => [m.runId, m.fast])).toEqual([
      [RUN, true],
      [RUN, false]
    ])
    client.handle({ t: 'result', cid: msgs[0].cid, ok: true } satisfies NodeMsg)
    client.handle({ t: 'result', cid: msgs[1].cid, ok: false, error: '切不过去' } satisfies NodeMsg)
    await expect(on).resolves.toBeUndefined()
    await expect(off).rejects.toThrow('切不过去')
  })

  // P4(§6.5.3/§6.5.5):本文件**保持纯净**——`wireServers` 由调用方(agent-ipc.ts)现算好传
  // 进来,这儿只管原样塞进 wire,不 import 任何 electron/mac 存储(同 setPermissions 那条纪律)。
  describe('setMcp → set-mcp ControlMsg', () => {
    it('关(enabled:false)不带 servers', async () => {
      const { client, last } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
      const p = s.setMcp?.('pg', false, {})
      const msg = last() as Extract<ControlMsg, { t: 'set-mcp' }>
      expect(msg).toMatchObject({ runId: RUN, id: 'pg', enabled: false })
      expect(msg.servers).toBeUndefined()
      client.handle({ t: 'result', cid: msg.cid, ok: true } satisfies NodeMsg)
      await expect(p).resolves.toBeUndefined()
    })

    it('开(enabled:true)原样带上调用方传的 wireServers', async () => {
      const { client, last } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
      const servers = { pg: { name: 'Postgres', trustTier: 'readonly' as const, config: { type: 'stdio' as const, command: 'true', args: [], env: {} } } }
      const p = s.setMcp?.('pg', true, {}, servers)
      const msg = last() as Extract<ControlMsg, { t: 'set-mcp' }>
      expect(msg).toMatchObject({ runId: RUN, id: 'pg', enabled: true, servers })
      client.handle({ t: 'result', cid: msg.cid, ok: true } satisfies NodeMsg)
      await expect(p).resolves.toBeUndefined()
    })
  })

  it('同步 getter 初值从 config 播种,随后被 state 推送刷新', () => {
    const { client } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN, effort: 'high', ultracode: true }, h.handlers)
    // 播种:sessionId 尚空,effort/ultra 来自 config
    expect(s.sessionId()).toBeNull()
    expect(s.currentEffort()).toBe('high')
    expect(s.currentUltra()).toBe(true)
    // 推送刷新(缺席字段不动缓存:这次不带 ultra,ultra 应保持 true)
    client.handle({ t: 'state', runId: RUN, sessionId: 'sess-9', effort: 'low' } satisfies NodeMsg)
    expect(s.sessionId()).toBe('sess-9')
    expect(s.currentEffort()).toBe('low')
    expect(s.currentUltra()).toBe(true)
    // sessionId 显式 null 可清回
    client.handle({ t: 'state', runId: RUN, sessionId: null } satisfies NodeMsg)
    expect(s.sessionId()).toBeNull()
  })

  // 远程会话里模型自己调 EnterPlanMode/ExitPlanMode 换了工作方式,界面要跟上 —— 这是那条链路
  // (节点 currentMode → pushState → state.mode)在控制面这一头的落点。
  describe('state.mode:模型自发换档要播到渲染层', () => {
    beforeEach(() => noteRemoteTabOptions.mockClear())

    it('mode 变了 → 刷新 currentMode() 并广播一次 tab-options', () => {
      const { client } = makeClient()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN, mode: 'edit' }, makeHandlers().handlers)
      expect(s.currentMode?.()).toBe('edit')

      client.handle({ t: 'state', runId: RUN, mode: 'plan' } satisfies NodeMsg)
      expect(s.currentMode?.()).toBe('plan')
      expect(noteRemoteTabOptions).toHaveBeenCalledTimes(1)
      expect(noteRemoteTabOptions).toHaveBeenCalledWith({ id: RUN, mode: 'plan' })
    })

    // 节点开会话时会把 mode 全量推一次。播过种就 diff 得掉 —— 否则每开一段远程会话都要白播
    // 一条 tab-options,没窗口时还会在盘上留一条毫无意义的存根。
    it('推回来的 mode 和 config 播的种一样 → 不广播', () => {
      const { client } = makeClient()
      client.driver.createSession({ cwd: '/w', runId: RUN, mode: 'plan' }, makeHandlers().handlers)
      client.handle({ t: 'state', runId: RUN, mode: 'plan' } satisfies NodeMsg)
      expect(noteRemoteTabOptions).not.toHaveBeenCalled()
    })

    it('这一条 state 没带 mode → 不动缓存、也不广播', () => {
      const { client } = makeClient()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN, mode: 'manual' }, makeHandlers().handlers)
      client.handle({ t: 'state', runId: RUN, sessionId: 'sess-1' } satisfies NodeMsg)
      expect(s.currentMode?.()).toBe('manual')
      expect(noteRemoteTabOptions).not.toHaveBeenCalled()
    })
  })

  it('send → send ControlMsg(带 images);rawLog 由 raw-log 推送', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    s.send('hi', [{ mediaType: 'image/png', dataBase64: 'AA', id: 'i' }])
    const sends = ofType('send')
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ runId: RUN, prompt: 'hi' })
    expect(sends[0].images).toHaveLength(1)

    expect(s.rawLog()).toEqual([])
    const entries: RawLogEntry[] = [{ ts: 1, json: '{}' }]
    client.handle({ t: 'raw-log', runId: RUN, entries } satisfies NodeMsg)
    expect(s.rawLog()).toEqual(entries)
  })
})

describe('RemoteHarnessClient · 异步方法 → 按 cid 配对', () => {
  it('interrupt 的 promise 由匹配 cid 的 result 落定', async () => {
    const { client, last } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const p = s.interrupt()
    const msg = last() as Extract<ControlMsg, { t: 'interrupt' }>
    expect(msg.t).toBe('interrupt')
    client.handle({ t: 'result', cid: msg.cid, ok: true } satisfies NodeMsg)
    await expect(p).resolves.toBeUndefined()
  })

  it('带值的方法(getUsage)透传 result.value', async () => {
    const { client, last } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const p = s.getUsage()
    const msg = last() as Extract<ControlMsg, { t: 'get-usage' }>
    const usage = { available: true, subscriptionType: 'team', windows: [] }
    client.handle({ t: 'result', cid: msg.cid, ok: true, value: usage } satisfies NodeMsg)
    await expect(p).resolves.toEqual(usage)
  })

  it('result ok:false → promise reject(带 error 文案)', async () => {
    const { client, last } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const p = s.fork('m1', 'T')
    const msg = last() as Extract<ControlMsg, { t: 'fork' }>
    expect(msg).toMatchObject({ upToMessageId: 'm1', title: 'T' })
    client.handle({ t: 'result', cid: msg.cid, ok: false, error: '分叉失败' } satisfies NodeMsg)
    await expect(p).rejects.toThrow('分叉失败')
  })

  it('并发两个调用拿到不同 cid,result 各回各的', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const pA = s.setModel('opus')
    const pB = s.setMode('plan')
    const [a, b] = ofType('set-model').concat(ofType('set-mode') as never)
    const cidA = (ofType('set-model')[0] as Extract<ControlMsg, { t: 'set-model' }>).cid
    const cidB = (ofType('set-mode')[0] as Extract<ControlMsg, { t: 'set-mode' }>).cid
    expect(cidA).not.toBe(cidB)
    void a
    void b
    // 乱序回:先回 B 再回 A
    client.handle({ t: 'result', cid: cidB, ok: true } satisfies NodeMsg)
    client.handle({ t: 'result', cid: cidA, ok: true } satisfies NodeMsg)
    await expect(Promise.all([pA, pB])).resolves.toEqual([undefined, undefined])
  })

  // ── 超时(2026-08-27,设计文档 §3.3 / P2 拍板项 3)──────────────────────────
  //
  // 这几条守的是 `call()` 从"一个计时器都没有"变成"按类型分档"那一改。没有计时器时,节点里那
  // 段活卡住 / ws 半死不活的表现是**那颗按钮一直转,而没有任何一条日志说出了什么事**。
  //
  // 变异验证(要真跑一遍确认变红):
  //   ① 把 CALL_TIMEOUT_MS 整个删掉、全用 DEFAULT_CALL_MS → 「回退给 90s」变红
  //   ② 把 rewind 那一档也定成 30s → 同上
  //   ③ 超时时不 `pending.delete(cid)` → **测不出来,实跑全绿**。老实记在这:那一行是黑盒
  //      等价的 —— promise 已经 reject 了,晚到的 result 再 resolve 一次是空操作,从外面
  //      看不出差别。它防的是 `pending` 表无界增长(每次超时漏一格),而那张表没往外露。
  //      下面那条「晚到的 result 不再落定」因此只钉住"不抛、不翻案",钉不住这一行。
  //   ④ resolve/reject 里不 clearTimeout → 「按时回来的…」变红(靠 `vi.getTimerCount()`;
  //      同样是黑盒等价的改动,只有数计时器才咬得住,理由写在那条测试里)
  it('★ 回退给 90s、其余给 30s —— 一个常数套住所有类型两头都错', async () => {
    vi.useFakeTimers()
    try {
      const { client, last } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)

      // 换模型:30s 那一档。29.9s 时还在等,30s 到点才拒。
      const model = s.setModel('opus')
      const modelSettled = vi.fn()
      void model.then(modelSettled, modelSettled)
      await vi.advanceTimersByTimeAsync(29_900)
      expect(modelSettled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      await expect(model).rejects.toThrow('colima')

      // 回退:60s 时**必须还在等** —— 节点侧自己那道 abort 就在 60s,比它早判死等于永远
      // 在控制面这侧先超时,而 VM 里那个 CLI 还在跑。
      const rewind = s.rewind('m-7')
      const rewindSettled = vi.fn()
      void rewind.then(rewindSettled, rewindSettled)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rewindSettled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(rewind).rejects.toThrow(/回退/)
      void last()
    } finally {
      vi.useRealTimers()
    }
  })

  it('★★ 超时那句话**不许说"回退失败了"** —— 我们并不知道 VM 上的文件改没改', async () => {
    vi.useFakeTimers()
    try {
      const { client } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)

      const real = s.rewind('m-7').catch((e: Error) => e.message)
      const preview = s.rewindPreview('m-7').catch((e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(90_001)
      const [realMsg, previewMsg] = await Promise.all([real, preview])

      // 真回退:说的是"没等到回话 + 文件可能已经改了 + 去刷文件树",不是"失败"。
      // 说成"失败"会让人再点一次 —— 在一份已经被还原过的工作区上再还原一次。
      expect(realMsg).toContain('没等到')
      expect(realMsg).toContain('可能已经改了')
      expect(realMsg).toContain('文件树')
      expect(realMsg).not.toContain('失败')
      // 预览是干跑,它**没写盘** —— 那一支别跟着吓人。
      expect(previewMsg).toContain('没改任何东西')
      expect(previewMsg).not.toContain('可能已经改了')
    } finally {
      vi.useRealTimers()
    }
  })

  it('★ 超时之后晚到的 result **不再落定**(那一趟已经作废了)', async () => {
    vi.useFakeTimers()
    try {
      const { client, last } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
      // ⚠️ 拒绝的处理器必须**在推进时钟之前**挂上:超时是在 advanceTimers 里发生的,
      //    那一刻还没人接的话,vitest 会把它记成一次 unhandled rejection(测试照样绿,
      //    但报告里多一条错——正是这份测试第一版踩到的)。
      const settled = s.rewind('m-7').catch((e: Error) => e.message)
      const msg = last() as Extract<ControlMsg, { t: 'rewind' }>
      await vi.advanceTimersByTimeAsync(90_001)
      expect(await settled).toContain('没等到')
      // 节点 100 秒后终于回话了 —— 不许抛、不许把已经拒掉的那个 promise 再动一次。
      expect(() =>
        client.handle({ t: 'result', cid: msg.cid, ok: true, value: { ok: true, filesChanged: 3 } } satisfies NodeMsg)
      ).not.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('★ 按时回来的那些**不会**被后到的计时器打扰(计时器要清干净)', async () => {
    vi.useFakeTimers()
    try {
      const { client, last } = makeClient()
      const h = makeHandlers()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
      const p = s.rewind('m-7')
      const msg = last() as Extract<ControlMsg, { t: 'rewind' }>
      expect(vi.getTimerCount()).toBe(1) // 在飞:一把 90s 的闸
      client.handle({ t: 'result', cid: msg.cid, ok: true, value: { ok: true, filesChanged: 3 } } satisfies NodeMsg)
      await expect(p).resolves.toEqual({ ok: true, filesChanged: 3 })

      // ⚠️ 这里断的是**计时器数**,不是 promise 的状态 —— 后者根本分辨不出来:promise 一旦落定,
      //    晚到的那把闸再 reject 它也是空操作。也就是说"忘记 clearTimeout"是一个黑盒等价的
      //    改动,只有从这个角度才咬得住。它真正的代价是**泄漏**:一个开着两小时的会话,每次
      //    调用都留一把活到 90s 的计时器 + 一个 unref 不掉的闭包(闭包里拴着 `pending`)。
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(120_000)
      await expect(p).resolves.toEqual({ ok: true, filesChanged: 3 })
    } finally {
      vi.useRealTimers()
    }
  })

  // ── 侧问的两段式超时 + 取消 ────────────────────────────────────────────────────
  // 变异验证(真跑过,各自变红):
  //   ① 去掉 `case 'ack'` 那一支 → 「ack 之后…」变红(60s 时已经被 30s 那把闸判死)
  //   ② CALL_ACK_EXTENDS_TO 删掉 side-question → 同上
  //   ③ onAbort 里不 send(cancel) → 「abort …」变红
  describe('侧问(side-question)', () => {
    it('★ 30s 内没有 ack → 说"节点没认这条"(老节点整条丢,不能让人干等 11 分钟)', async () => {
      vi.useFakeTimers()
      try {
        const { client } = makeClient()
        const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
        const p = s.askSide!('q', [])
        await vi.advanceTimersByTimeAsync(30_100)
        const r = await p
        expect(r.ok).toBe(false)
        expect(r.ok === false && r.error).toMatch(/没认这条侧问.*节点/)
        expect(r.ok === false && r.cancelled).toBeFalsy()
      } finally {
        vi.useRealTimers()
      }
    })

    it('★ ack 之后放到答题那一档:60s 时还在等,回包照常落定;690s 才放弃', async () => {
      vi.useFakeTimers()
      try {
        const { client, last } = makeClient()
        const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
        const p1 = s.askSide!('q1', [{ question: 'q0', response: 'a0' }])
        const m1 = last() as Extract<ControlMsg, { t: 'side-question' }>
        expect(m1).toMatchObject({ t: 'side-question', question: 'q1', history: [{ question: 'q0', response: 'a0' }] })
        client.handle({ t: 'ack', cid: m1.cid } satisfies NodeMsg)
        const settled = vi.fn()
        void p1.then(settled)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(settled).not.toHaveBeenCalled()
        const ans: SideAnswer = { ok: true, text: 'PLUM-7', synthetic: false }
        client.handle({ t: 'result', cid: m1.cid, ok: true, value: ans } satisfies NodeMsg)
        await expect(p1).resolves.toEqual(ans)
        expect(vi.getTimerCount()).toBe(0)

        const p2 = s.askSide!('q2', [])
        const m2 = last() as Extract<ControlMsg, { t: 'side-question' }>
        client.handle({ t: 'ack', cid: m2.cid } satisfies NodeMsg)
        await vi.advanceTimersByTimeAsync(690_100)
        const r2 = await p2
        expect(r2.ok === false && r2.error).toMatch(/没等到回答/)
      } finally {
        vi.useRealTimers()
      }
    })

    it('★ abort → 立即落成 cancelled,并按**同一个 cid** 发 side-cancel;晚到的 result 不翻案', async () => {
      const { client, last, ofType } = makeClient()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
      const ac = new AbortController()
      const p = s.askSide!('q', [], ac.signal)
      const m = last() as Extract<ControlMsg, { t: 'side-question' }>
      ac.abort()
      await expect(p).resolves.toEqual({ ok: false, error: '已取消。', cancelled: true })
      expect(ofType('side-cancel')).toEqual([{ t: 'side-cancel', runId: RUN, cid: m.cid }])
      expect(() => client.handle({ t: 'result', cid: m.cid, ok: true, value: { ok: true, text: 'late', synthetic: false } } satisfies NodeMsg)).not.toThrow()
    })

    it('已经 abort 的 signal → 不发 wire,直接 cancelled', async () => {
      const { client, sent } = makeClient()
      const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
      const before = sent.length
      const ac = new AbortController()
      ac.abort()
      await expect(s.askSide!('q', [], ac.signal)).resolves.toMatchObject({ ok: false, cancelled: true })
      expect(sent.length).toBe(before)
    })

    it('别的调用收到 ack 不改它的超时(ack 只认登记过要延长的类型)', async () => {
      vi.useFakeTimers()
      try {
        const { client, last } = makeClient()
        const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
        const p = s.setModel('opus').catch((e: Error) => e.message)
        const m = last() as Extract<ControlMsg, { t: 'set-model' }>
        client.handle({ t: 'ack', cid: m.cid } satisfies NodeMsg)
        await vi.advanceTimersByTimeAsync(30_100)
        expect(await p).toContain('没等到')
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('会话已结束后再调异步方法 → 立即 reject,不发 wire', async () => {
    const { client, sent } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    s.end()
    const before = sent.length
    await expect(s.interrupt()).rejects.toThrow('会话已结束')
    expect(sent.length).toBe(before) // 没有新 ControlMsg 发出
  })
})

describe('RemoteHarnessClient · 权限/提问转发(fail-closed)', () => {
  it('permission-request → 转给 handler;resolve → permission-reply(该 decision)', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(permReqMsg(RUN, 'r1'))
    expect(h.permReq()?.requestId).toBe('r1')
    h.resolvePerm({ behavior: 'allow' })
    await Promise.resolve()
    const replies = ofType('permission-reply')
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ runId: RUN, requestId: 'r1', decision: { behavior: 'allow' } })
  })

  it('handler reject → fail-closed 回 deny', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(permReqMsg(RUN, 'r1'))
    h.rejectPerm(new Error('boom'))
    await Promise.resolve()
    await Promise.resolve()
    expect(ofType('permission-reply')[0].decision).toEqual({ behavior: 'deny', message: '已停止。' })
  })

  it('permission-request 打到未知会话 → 立即 deny(别让节点挂着)', () => {
    const { client, ofType } = makeClient()
    client.handle(permReqMsg('nope', 'r1'))
    expect(ofType('permission-reply')[0]).toMatchObject({ runId: 'nope', requestId: 'r1', decision: { behavior: 'deny' } })
  })

  it('answer-request → resolve 回 answer-reply;未知会话 → cancel', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle({ t: 'answer-request', question: { runId: RUN, requestId: 'q1', questions: [] } as never } satisfies NodeMsg)
    h.resolveAnswer({ kind: 'answer', answers: { a: 'b' } })
    await Promise.resolve()
    expect(ofType('answer-reply')[0]).toMatchObject({ requestId: 'q1', answer: { kind: 'answer', answers: { a: 'b' } } })

    client.handle({ t: 'answer-request', question: { runId: 'nope', requestId: 'q2', questions: [] } as never } satisfies NodeMsg)
    expect(ofType('answer-reply').find((r) => r.requestId === 'q2')?.answer).toEqual({ kind: 'cancel' })
  })

  it('askpass-request → resolve 回 askpass-reply;未知会话 → password:null(fail-closed)', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const info = { runId: RUN, requestId: 'a1', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    client.handle({ t: 'askpass-request', info } as never satisfies NodeMsg)
    h.resolveAskpass('hunter2')
    await Promise.resolve()
    expect(ofType('askpass-reply')[0]).toMatchObject({ runId: RUN, requestId: 'a1', password: 'hunter2' })

    client.handle({ t: 'askpass-request', info: { ...info, runId: 'nope', requestId: 'a2' } } as never satisfies NodeMsg)
    expect(ofType('askpass-reply').find((r) => r.requestId === 'a2')?.password).toBeNull()
  })

  // 节点和 agent 是同一个用户在跑,这条消息的内容不可信。原样画出来的话,VM 里的东西能弹一张写着
  // 「发往 这台电脑」的卡,把 Mac 的管理员密码骗进 VM。
  it('★ askpass-request:目标机器由控制面自己填,节点说「这台电脑」也不算数', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const info = { runId: RUN, requestId: 'a1', commandPreview: 'sudo\u202E whoami\n--x', attempt: 1, maxAttempts: 3, kind: 'sudo', target: { scope: 'local', via: 'direct', host: 'My-MacBook', user: 'root' } }
    client.handle({ t: 'askpass-request', info } as never satisfies NodeMsg)
    expect(h.askpassInfos).toEqual([
      { runId: RUN, requestId: 'a1', commandPreview: 'sudo whoami\n--x', attempt: 1, maxAttempts: 3, kind: 'sudo', target: { scope: 'remote', via: 'node', host: 'colima', user: 'root' } }
    ])
    expect(ofType('askpass-reply')).toHaveLength(0)
  })

  it('★ askpass-request:不是要 sudo 密码的(比如要一把有名字的密钥)⇒ 不弹卡,直接当取消', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const info = { runId: RUN, requestId: 'a1', commandPreview: '部署要用', attempt: 1, maxAttempts: 1, kind: 'secret', secretName: 'OPENAI_API_KEY' }
    client.handle({ t: 'askpass-request', info } as never satisfies NodeMsg)
    expect(h.askpassInfos).toHaveLength(0)
    expect(ofType('askpass-reply')[0]).toMatchObject({ runId: RUN, requestId: 'a1', password: null })
  })

  it('askpass-request:没接这个 handler → 立即 password:null(fail-closed)', () => {
    const { client, ofType } = makeClient()
    const handlers: SessionHandlers = { onEvent: () => {}, requestPermission: () => new Promise(() => {}), requestAnswer: () => new Promise(() => {}) }
    client.driver.createSession({ cwd: '/w', runId: RUN }, handlers)
    const info = { runId: RUN, requestId: 'a1', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    client.handle({ t: 'askpass-request', info } as never satisfies NodeMsg)
    expect(ofType('askpass-reply')[0]).toMatchObject({ runId: RUN, requestId: 'a1', password: null })
  })

  it('askpass-request:handler reject → fail-closed 回 password:null', async () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const info = { runId: RUN, requestId: 'a1', commandPreview: 'sudo whoami', attempt: 1, maxAttempts: 3 }
    client.handle({ t: 'askpass-request', info } as never satisfies NodeMsg)
    h.rejectAskpass(new Error('boom'))
    await Promise.resolve()
    await Promise.resolve()
    expect(ofType('askpass-reply')[0]).toMatchObject({ runId: RUN, requestId: 'a1', password: null })
  })

  it('end() → 在飞的权限 handler 收到 abort 信号', () => {
    const { client } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(permReqMsg(RUN, 'r1'))
    const sig = h.signal()
    expect(sig?.aborted).toBe(false)
    s.end()
    expect(sig?.aborted).toBe(true)
  })
})

describe('RemoteHarnessClient · 生命周期与入站校验', () => {
  it('end() → end ControlMsg + 拒掉在飞异步调用', async () => {
    const { client, ofType, last } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const p = s.interrupt()
    void last()
    s.end()
    expect(ofType('end')).toHaveLength(1)
    await expect(p).rejects.toThrow('会话已结束')
  })

  it('create 撞同名 runId = 重启:先 end 旧的再 create 新的', () => {
    const { client, ofType } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    expect(ofType('end')).toHaveLength(1) // 旧的被拆
    expect(ofType('create')).toHaveLength(2)
  })

  it('会话拆了之后节点才报的「会话记录没存下来」→ 改发通知;别的迟到事件照旧丢', () => {
    notifyWritesLostAfterEnd.mockClear()
    const { client } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers).end()
    const lost = { kind: 'notice', runId: RUN, level: 'error', text: '磁盘满了', detail: 'session_writes_lost error_code=ENOSPC lost=transcript' }
    client.handle({ t: 'event', event: { kind: 'busy', runId: RUN, busy: false, turnEnd: true } } as NodeMsg)
    client.handle({ t: 'event', event: { kind: 'notice', runId: RUN, level: 'error', text: '别的事' } } as NodeMsg)
    client.handle({ t: 'event', event: lost } as NodeMsg)
    expect(notifyWritesLostAfterEnd).toHaveBeenCalledTimes(1)
    expect(notifyWritesLostAfterEnd).toHaveBeenCalledWith(lost)
    expect(h.events, '已经拆掉的会话不该再收到任何事件').toHaveLength(0)
  })

  it('会话还活着时同一条照常进对话,不发通知(那时对话里看得见)', () => {
    notifyWritesLostAfterEnd.mockClear()
    const { client } = makeClient()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle({ t: 'event', event: { kind: 'notice', runId: RUN, level: 'error', text: '磁盘满了', detail: 'session_writes_lost error_code=ENOSPC lost=transcript' } } as NodeMsg)
    expect(notifyWritesLostAfterEnd).not.toHaveBeenCalled()
    expect(h.events.some((e) => e.kind === 'notice')).toBe(true)
  })

  it('fatal → notice(error) + busy:false,并摘除会话', () => {
    const { client } = makeClient()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle({ t: 'fatal', runId: RUN, error: 'Request timed out' } satisfies NodeMsg)
    // ★ 节点回来的是**机器串**(多半是英文)。它归 `detail`(界面上折叠成「详情」),`text` 必须是
    //   人话 —— 原样当正文发出去就是用户 2026-08-29 撞到的那种「对话里躺着一句 Request timed out」。
    const notice = h.events.find((e) => e.kind === 'notice')
    expect(notice).toMatchObject({ level: 'error', detail: 'Request timed out' })
    const text = notice && 'text' in notice ? notice.text : ''
    expect(text).not.toContain('Request timed out')
    expect(text).toContain('执行节点')
    // turnEnd:会话都断了,渲染层得清掉"她还在产出"那枚时刻,不然关标签会被报成「正在跑」
    expect(h.events.find((e) => e.kind === 'busy')).toMatchObject({ busy: false, turnEnd: true })
    // 摘除后同步 getter 仍可读(闭包持有 s),但会话已不在多路复用表里:再来 state 不生效
    client.handle({ t: 'state', runId: RUN, sessionId: 'late' } satisfies NodeMsg)
    expect(s.sessionId()).toBeNull()
  })

  // agent-ipc 拿 isAlive 决定下一句是续发还是重建,拿 resumeId 决定重建时接哪一段。
  describe('会话死活(state.alive)', () => {
    const open = (client: RemoteHarnessClient, resume?: string): AgentSession =>
      client.driver.createSession({ cwd: '/w', runId: RUN, ...(resume ? { resume } : {}) }, makeHandlers().handlers)

    it('★ 节点说那头的进程没了 ⇒ 不活着;只死这一段,不连累同一条连接上的别的标签', () => {
      const { client } = makeClient()
      const s = open(client)
      const other = client.driver.createSession({ cwd: '/w', runId: RUN2 }, makeHandlers().handlers)
      expect(s.isAlive?.()).toBe(true)
      client.handle({ t: 'state', runId: RUN, sessionId: 'sess-1', alive: false } satisfies NodeMsg)
      expect(s.isAlive?.()).toBe(false)
      expect(other.isAlive?.()).toBe(true)
      // 死了也得答得出「该接哪一段」。
      expect(s.resumeId?.()).toBe('sess-1')
    })

    // 老节点不会说这件事:没带 = 不知道,照旧当活着。当成死了的话,每一句都会白白重建一次会话。
    it('★ 老节点的 state 不带 alive ⇒ 一直算活着,直到断线 / fatal / 自己 end', () => {
      const { client } = makeClient()
      const s = open(client)
      client.handle({ t: 'state', runId: RUN, sessionId: 'sess-1', ultra: false } satisfies NodeMsg)
      client.handle({ t: 'event', event: { kind: 'busy', runId: RUN, busy: false, turnEnd: true } } satisfies NodeMsg)
      expect(s.isAlive?.()).toBe(true)
      client.handle({ t: 'fatal', runId: RUN, error: 'x' } satisfies NodeMsg)
      expect(s.isAlive?.()).toBe(false)
      const again = open(client)
      expect(again.isAlive?.()).toBe(true)
      client.dispose()
      expect(again.isAlive?.()).toBe(false)
    })

    it('死过一次就一直算死:后面来的 state 没带 alive,不等于又活了', () => {
      const { client } = makeClient()
      const s = open(client)
      client.handle({ t: 'state', runId: RUN, alive: false } satisfies NodeMsg)
      client.handle({ t: 'state', runId: RUN, sessionId: 'sess-2' } satisfies NodeMsg)
      expect(s.isAlive?.()).toBe(false)
    })

    it('★ 同名重建之后,新的那份是活的,旧对象不能因为表里有同名的就跟着活过来', () => {
      const { client } = makeClient()
      const old = open(client)
      client.handle({ t: 'state', runId: RUN, sessionId: 'sess-1', alive: false } satisfies NodeMsg)
      const fresh = open(client, old.resumeId?.())
      expect(fresh.isAlive?.()).toBe(true)
      expect(old.isAlive?.()).toBe(false)

      // 没死、是被人拆掉换新的(换账号)那种也一样。
      fresh.end()
      const third = open(client, 'sess-1')
      expect(third.isAlive?.()).toBe(true)
      expect(fresh.isAlive?.()).toBe(false)
    })

    it('节点还没报过 sessionId 就死了 ⇒ resumeId 退回开会话时要接的那一段', () => {
      const { client } = makeClient()
      const s = open(client, 'sess-0')
      client.handle({ t: 'state', runId: RUN, sessionId: null, alive: false } satisfies NodeMsg)
      expect(s.resumeId?.()).toBe('sess-0')
    })
  })

  it('state / raw-log 打到未知会话 → 忽略', () => {
    const { client } = makeClient()
    expect(() => client.handle({ t: 'state', runId: 'nope', sessionId: 'x' } satisfies NodeMsg)).not.toThrow()
    expect(() => client.handle({ t: 'raw-log', runId: 'nope', entries: [] } satisfies NodeMsg)).not.toThrow()
  })

  it('coerce 不过的入站整条丢弃,不抛', () => {
    const { client, sent } = makeClient()
    for (const junk of [null, 'x', 42, {}, { t: 'nope' }]) {
      expect(() => client.handle(junk)).not.toThrow()
    }
    expect(sent).toHaveLength(0)
  })

  it('dispose → 每段会话报 notice+busy 并拒掉在飞调用', async () => {
    const { client } = makeClient()
    const h1 = makeHandlers()
    const h2 = makeHandlers()
    const s1 = client.driver.createSession({ cwd: '/w', runId: RUN }, h1.handlers)
    client.driver.createSession({ cwd: '/w', runId: RUN2 }, h2.handlers)
    const p = s1.interrupt()
    client.dispose()
    expect(h1.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error' })
    expect(h2.events.find((e) => e.kind === 'notice')).toMatchObject({ level: 'error' })
    await expect(p).rejects.toThrow('会话已结束')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 内存回环:remote-client ⇄ serve.ts,两条 transport 直接对接。
// 证明控制面半边和节点半边严格对称 —— 一整轮(建会话/事件/权限/异步返回/同步状态)跑通。
// ─────────────────────────────────────────────────────────────────────────────

/** 节点侧的假 driver/session,由测试驱动 onEvent / 触发 requestPermission。 */
function makeNodeDriver() {
  let handlers: SessionHandlers | null = null
  const state = { sessionId: null as string | null }
  const calls: string[] = []
  const side: { signal: AbortSignal | null; resolve: ((a: SideAnswer) => void) | null } = { signal: null, resolve: null }
  const session: AgentSession = {
    send: (prompt) => {
      calls.push(`send:${prompt}`)
    },
    askSide: (question, history, signal) => {
      calls.push(`side:${question}:${history.length}`)
      side.signal = signal ?? null
      return new Promise<SideAnswer>((res) => {
        side.resolve = res
        signal?.addEventListener('abort', () => res({ ok: false, error: '已取消。', cancelled: true }), { once: true })
      })
    },
    interrupt: async () => {
      calls.push('interrupt')
    },
    setModel: async () => {},
    setEffort: async () => {},
    setMode: async () => {},
    sessionId: () => state.sessionId,
    currentEffort: () => undefined,
    currentUltra: () => false,
    getUsage: async () => ({ available: true, subscriptionType: 'team', windows: [] }) as never,
    supportedModels: async () => null,
    rawLog: () => [],
    rewind: async () => ({}) as never,
    rewindPreview: async () => ({}) as never,
    fork: async () => ({}) as never,
    end: () => {
      calls.push('end')
    }
  }
  const driver: HarnessDriver = {
    harness: HARNESS,
    capabilities: () => COLIMA_NODE_CAPS,
    createSession: (_config: SessionConfig, h: SessionHandlers) => {
      handlers = h
      return session
    }
  }
  return {
    driver,
    calls,
    setSessionId: (id: string) => (state.sessionId = id),
    emit: (e: AgentEvent) => handlers?.onEvent(e),
    askPermission: (signal: AbortSignal) => {
      if (!handlers) throw new Error('节点侧尚未建会话')
      return handlers.requestPermission({ runId: RUN, requestId: 'rp', tool: 'Bash' } as never, signal)
    },
    /** 模拟节点装配技能时发现缺块(B 的自愈闸)。 */
    reportSkillsMissing: (shas: string[]) => handlers?.onSkillsMissing?.(shas),
    side
  }
}

describe('内存回环 · remote-client ⇄ serve.ts', () => {
  /** 把两半用直连 transport 接起来。 */
  function wire() {
    const nodeDriver = makeNodeDriver()
    // 互相引用:client 的 transport 闭包引 node,node 的引 client。闭包都延迟到发消息时才跑,
    // 所以 `node` 用 const 前向引用即可(声明在 client 之后,首次 send 时早已赋值,不触 TDZ)。
    const client: RemoteHarnessClient = createRemoteHarnessClient({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS,
      transport: { send: (m) => node.handle(m) }
    })
    const node = serveHarnessNode(nodeDriver.driver, { send: (m) => client.handle(m) })
    return { client, node, nodeDriver }
  }

  it('createSession → 节点建会话 + 首个 state 回灌;事件改 sessionId 后同步 getter 读得到', () => {
    const { client, nodeDriver } = wire()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    // 节点首推 state(sessionId:null)已回灌
    expect(s.sessionId()).toBeNull()
    // 节点报出 sessionId,再来个事件触发 pushState
    nodeDriver.setSessionId('sess-live')
    nodeDriver.emit({ kind: 'assistant-text', runId: RUN, text: 'hi' })
    expect(h.events.some((e) => e.kind === 'assistant-text')).toBe(true)
    expect(s.sessionId()).toBe('sess-live')
  })

  it('send 一路透传到节点会话', () => {
    const { client, nodeDriver } = wire()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    s.send('你好')
    expect(nodeDriver.calls).toContain('send:你好')
  })

  it('interrupt / getUsage 的返回值跨回环回到控制面', async () => {
    const { client, nodeDriver } = wire()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    await expect(s.interrupt()).resolves.toBeUndefined()
    expect(nodeDriver.calls).toContain('interrupt')
    await expect(s.getUsage()).resolves.toMatchObject({ available: true })
  })

  // 跨两个文件的证明:ack/取消/回包三条消息任何一条在 serve.ts 里没路由,隔离单测都看不出来。
  it('侧问回环:问句+history 到节点、答案回控制面;关掉窗口 → 节点那侧的 signal 被掐', async () => {
    const { client, nodeDriver } = wire()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    const p = s.askSide!('谁在调它?', [{ question: 'q0', response: 'a0' }])
    expect(nodeDriver.calls).toContain('side:谁在调它?:1')
    nodeDriver.side.resolve?.({ ok: true, text: 'a.ts', synthetic: false })
    await expect(p).resolves.toEqual({ ok: true, text: 'a.ts', synthetic: false })

    const ac = new AbortController()
    const p2 = s.askSide!('再问一句', [], ac.signal)
    const nodeSignal = nodeDriver.side.signal
    expect(nodeSignal?.aborted).toBe(false)
    ac.abort()
    await expect(p2).resolves.toMatchObject({ ok: false, cancelled: true })
    expect(nodeSignal?.aborted).toBe(true)
  })

  it('侧问回环:节点侧会话拆掉 → 在飞的侧问一并被掐', () => {
    const { client, nodeDriver } = wire()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    void s.askSide!('q', [])
    const nodeSignal = nodeDriver.side.signal
    s.end()
    expect(nodeSignal?.aborted).toBe(true)
  })

  it('权限回环:节点问 → 控制面 handler 答 allow → 节点拿到 allow', async () => {
    const { client, nodeDriver } = wire()
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const ac = new AbortController()
    const decisionP = nodeDriver.askPermission(ac.signal) // 节点侧发起权限请求 → 回环到控制面
    expect(h.permReq()?.requestId).toBe('rp') // 控制面 handler 收到了
    h.resolvePerm({ behavior: 'allow' }) // 人点了「允许」
    await expect(decisionP).resolves.toEqual({ behavior: 'allow' }) // 节点侧拿到 allow
  })

  it('权限回环 fail-closed:控制面会话 end → 节点侧那张卡落定为 deny', async () => {
    const { client, nodeDriver } = wire()
    const h = makeHandlers()
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const ac = new AbortController()
    const decisionP = nodeDriver.askPermission(ac.signal)
    expect(h.permReq()?.requestId).toBe('rp')
    s.end() // 控制面拆会话 → handler 收到 abort → 回 deny
    await expect(decisionP).resolves.toMatchObject({ behavior: 'deny' })
  })

  // ── 技能内容整条链路(A+B)────────────────────────────────────────────────────
  // 这两条是**跨两个文件的**证明:发送侧的分帧/去重 + 节点侧的收下/缓存 + 反向的自愈,任何一
  // 半单独测都盖不住"两边对不上"这种失效(比如帧发出去了但 serve.ts 忘了路由它)。
  describe('技能内容跨回环', () => {
    const SHA = (c: string) => c.repeat(64)
    const skillCfg = (blobs: Record<string, string>): Partial<SessionConfig> => ({
      skills: [{ name: 'selena-skills', files: { 'skills/d/SKILL.md': { sha: Object.keys(blobs)[0], size: 2 } } }],
      skillBlobs: blobs
    })

    it('★ blob 真的进了节点的缓存,而且 create 到达时它已经在那儿了', async () => {
      const { clearSkillBlobCache, hasSkillBlob } = await import('./node/skill-blob-cache')
      clearSkillBlobCache()
      try {
        const { client } = wire()
        const data = Buffer.from('技能正文', 'utf8')
        const sha = createHash('sha256').update(data).digest('hex')
        client.driver.createSession(
          { cwd: '/w', runId: RUN, ...skillCfg({ [sha]: data.toString('base64') }) },
          makeHandlers().handlers
        )
        expect(hasSkillBlob(sha)).toBe(true)
      } finally {
        clearSkillBlobCache()
      }
    })

    it('★ 节点报缺块 → 一路回到控制面 → 下一段会话真的把那一块补发了', () => {
      // 回环那条 transport 直接喂给 node.handle,数不到帧 —— 这里自己搭一条**带记录**的回环。
      const nodeDriver = makeNodeDriver()
      const seen: ControlMsg[] = []
      const client: RemoteHarnessClient = createRemoteHarnessClient({
        harness: HARNESS,
        caps: COLIMA_NODE_CAPS,
        transport: {
          send: (m) => {
            seen.push(m)
            node.handle(m)
          }
        }
      })
      const node = serveHarnessNode(nodeDriver.driver, { send: (m) => client.handle(m) })
      const blobFrames = (): Array<Extract<ControlMsg, { t: 'skills-blobs' }>> =>
        seen.filter((m) => m.t === 'skills-blobs') as Array<Extract<ControlMsg, { t: 'skills-blobs' }>>

      const cfg = skillCfg({ [SHA('a')]: 'aGk=' })
      client.driver.createSession({ cwd: '/w', runId: RUN, ...cfg }, makeHandlers().handlers)
      expect(blobFrames()).toHaveLength(1)

      // 没报缺块时:第二段一块都不再发(B 的正常路径)。
      client.driver.createSession({ cwd: '/w', runId: RUN2, ...cfg }, makeHandlers().handlers)
      expect(blobFrames()).toHaveLength(1)

      // 节点装配时发现缺块 → serve.ts 打成 skills-missing → 控制面划掉记账。
      nodeDriver.reportSkillsMissing([SHA('a')])
      client.driver.createSession({ cwd: '/w', runId: 'tab-3', ...cfg }, makeHandlers().handlers)
      const frames = blobFrames()
      expect(frames).toHaveLength(2)
      expect(frames[1].blobs.map((b) => b.sha)).toEqual([SHA('a')])
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 宿主执行通道:唯一一条**反方向**的消息(执行面请控制面动手)。
// ─────────────────────────────────────────────────────────────────────────────

describe('RemoteHarnessClient · host-exec', () => {
  const hxReq = (runId: string, requestId = 'hx-1'): NodeMsg => ({
    t: 'host-exec-request',
    runId,
    requestId,
    command: 'npm run e2e',
    why: '本地跑不了'
  })
  const replies = (sent: ControlMsg[]) => sent.filter((m) => m.t === 'host-exec-reply') as Array<Extract<ControlMsg, { t: 'host-exec-reply' }>>

  it('create config 里的 hostExec:caps 开 + runner 在 → true', () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async () => ({ ok: true, code: 0, tail: '' })
    })
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    const create = sent.find((m) => m.t === 'create') as Extract<ControlMsg, { t: 'create' }>
    expect(create.config.hostExec).toBe(true)
  })

  it('caps 开但**没有 runner** → false(节点侧连工具都不该注册出来)', () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) }
    })
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    const create = sent.find((m) => m.t === 'create') as Extract<ControlMsg, { t: 'create' }>
    expect(create.config.hostExec).toBe(false)
  })

  it('有 runner 但 caps 关着 → false', () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: COLIMA_NODE_CAPS, // hostExec 默认 false
      transport: { send: (m) => sent.push(m) },
      hostExec: async () => ({ ok: true, code: 0, tail: '' })
    })
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    const create = sent.find((m) => m.t === 'create') as Extract<ControlMsg, { t: 'create' }>
    expect(create.config.hostExec).toBe(false)
  })

  // ── sync 透传(2026-09-09)──────────────────────────────────────────────────
  //
  // ★ 这一段是变异测试**逼出来**的:把 remote-client 里那行 `...(msg.sync !== undefined …)`
  //   整行删掉,当时全仓 8564 条测试**一条都没红** —— 而症状是 agent 明确要了 `reuse`、
  //   wire 上也带到了,runner 却收不到,于是照旧全量 rsync(她那趟产出的结果文件跟着被
  //   `--delete` 清掉)。这条链上的每一段都得自己有人看着,两端有测试不算。
  describe('sync 透传给 runner', () => {
    async function runnerSawFor(msg: NodeMsg): Promise<HostExecRequest | undefined> {
      const sent: ControlMsg[] = []
      const seen: HostExecRequest[] = []
      const client = createRemoteHarnessClient({
        harness: HARNESS,
        caps: { ...COLIMA_NODE_CAPS, hostExec: true },
        transport: { send: (m) => sent.push(m) },
        hostExec: async (req) => {
          seen.push(req)
          return { ok: true, code: 0, tail: '' }
        }
      })
      client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
      client.handle(msg)
      await Promise.resolve()
      await Promise.resolve()
      return seen[0]
    }

    // `hxReq` 的返回类型是整个 NodeMsg 联合,spread 之后再加字段会被 TS 按"每一支都得认这个
    // 字段"来查(TS2345)。先收窄到 host-exec-request 这一支再加。
    type HxMsg = Extract<NodeMsg, { t: 'host-exec-request' }>
    const withSync = (sync: 'refresh' | 'reuse'): HxMsg => ({ ...(hxReq(RUN) as HxMsg), sync })

    it('★ sync=reuse 一路带到 runner 手里', async () => {
      expect((await runnerSawFor(withSync('reuse')))?.sync).toBe('reuse')
    })

    it('sync=refresh 也照样带过去(显式的那一档不该被吞掉)', async () => {
      expect((await runnerSawFor(withSync('refresh')))?.sync).toBe('refresh')
    })

    // 缺席就该**连字段都不出现**,而不是补一个 'refresh' 上去 —— 两者语义相同,但补上去
    // 就等于在这一层替 agent 做了个她没做的决定,以后默认档一改这里就悄悄拧了。
    it('不给 sync → runner 收到的 request 里没有这个字段', async () => {
      const req = await runnerSawFor(hxReq(RUN))
      expect(req).toBeDefined()
      expect('sync' in (req ?? {})).toBe(false)
    })
  })

  // ── artifacts 透传(2026-10-10)──────────────────────────────────────────────
  //
  // ★ 同一类失效,这次是 `artifacts`:字段在这一层(以及 serve.ts 发帧 / transport.ts 的信封
  //   类型)都被漏转过,症状是 agent 点名要带回的截图/报告从没到过 `collectArtifacts`,
  //   最终响应里连「命中 0 个」的 note 都看不到 —— 她会以为产出物没生成,其实是请求没传到。
  describe('artifacts 透传给 runner', () => {
    async function runnerSawFor(msg: NodeMsg): Promise<HostExecRequest | undefined> {
      const sent: ControlMsg[] = []
      const seen: HostExecRequest[] = []
      const client = createRemoteHarnessClient({
        harness: HARNESS,
        caps: { ...COLIMA_NODE_CAPS, hostExec: true },
        transport: { send: (m) => sent.push(m) },
        hostExec: async (req) => {
          seen.push(req)
          return { ok: true, code: 0, tail: '' }
        }
      })
      client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
      client.handle(msg)
      await Promise.resolve()
      await Promise.resolve()
      return seen[0]
    }

    type HxMsg = Extract<NodeMsg, { t: 'host-exec-request' }>
    const withArtifacts = (artifacts: string[]): HxMsg => ({ ...(hxReq(RUN) as HxMsg), artifacts })

    it('★ artifacts 一路带到 runner 手里', async () => {
      expect((await runnerSawFor(withArtifacts(['e2e/shots/*.png'])))?.artifacts).toEqual(['e2e/shots/*.png'])
    })

    it('不给 artifacts → runner 收到的 request 里没有这个字段', async () => {
      const req = await runnerSawFor(hxReq(RUN))
      expect(req).toBeDefined()
      expect('artifacts' in (req ?? {})).toBe(false)
    })
  })

  it('会话不存在 → 立刻回一条 reply,不能不回(节点那边在 await)', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async () => ({ ok: true, code: 0, tail: '不该跑到这里' })
    })
    client.handle(hxReq('tab-不存在'))
    await Promise.resolve()
    expect(replies(sent)).toHaveLength(1)
    expect(replies(sent)[0].result).toMatchObject({ ok: false, error: 'spawn-failed' })
  })

  it('控制面没配 runner 却收到请求 → caps-off,同样必须回', async () => {
    const { client, sent } = makeClient()
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    client.handle(hxReq(RUN))
    await Promise.resolve()
    expect(replies(sent)[0].result).toMatchObject({ ok: false, error: 'caps-off' })
  })

  it('nodeDir 用的是**控制面自己记的 cwd**,不是消息里节点自报的字段(§6.6)', async () => {
    const sent: ControlMsg[] = []
    let sawNodeDir = ''
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => {
        sawNodeDir = ctx.nodeDir
        return { ok: true, code: 0, tail: 'done' }
      }
    })
    client.driver.createSession({ cwd: '/home/dev/work/selena', runId: RUN }, makeHandlers().handlers)
    // 消息里塞一个伪造的 cwd:类型上根本没有这个字段,塞了也必须被忽略。
    client.handle({ ...hxReq(RUN), cwd: '/etc' } as unknown as NodeMsg)
    await new Promise((r) => setTimeout(r, 0))
    expect(sawNodeDir).toBe('/home/dev/work/selena')
    expect(replies(sent)[0].result).toMatchObject({ ok: true, tail: 'done' })
  })

  it('★ 名单用的是这段会话此刻那份:请求来了之后(sudo 卡还挂着)再改的也算;两段会话各是各的', async () => {
    const asked: HostExecContext[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: () => undefined },
      hostExec: async (_req, ctx) => {
        asked.push(ctx)
        return { ok: true, code: 0, tail: '' }
      }
    })
    const deny = (...d: string[]): { allow: string[]; deny: string[] } => ({ allow: [], deny: d })
    const s = client.driver.createSession({ cwd: '/w', runId: RUN, permissions: deny('P1') }, makeHandlers().handlers)
    client.driver.createSession({ cwd: '/w', runId: 'other', permissions: deny('P2') }, makeHandlers().handlers)
    client.handle(hxReq(RUN))
    client.handle(hxReq('other'))
    await new Promise((r) => setTimeout(r, 0))
    const now = (): unknown[] => asked.map((c) => c.perms())
    expect(now()).toEqual([deny('P1'), deny('P2')])
    void s.setPermissions?.(deny('P1', 'run_on_host'))?.catch(() => undefined)
    expect(now()).toEqual([deny('P1', 'run_on_host'), deny('P2')])
  })

  it('runner 抛异常 → 兜成 spawn-failed 回去,而不是让节点永远挂着', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: () => Promise.reject(new Error('runner 自己炸了'))
    })
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    expect(replies(sent)[0].result).toMatchObject({ ok: false, error: 'spawn-failed' })
    expect(replies(sent)[0].result.tail).toContain('runner 自己炸了')
  })

  it('reply 的 runId/requestId 与请求一一对应(节点靠这两个字段配对)', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async () => ({ ok: true, code: 0, tail: '' })
    })
    client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    client.handle(hxReq(RUN, 'hx-7'))
    await new Promise((r) => setTimeout(r, 0))
    expect(replies(sent)[0]).toMatchObject({ runId: RUN, requestId: 'hx-7' })
  })

  it('runner 请求权限时走的是**这个会话自己的** handler', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => {
        const d = await ctx.ask(
          hostExecPermissionRequest({ runId: ctx.runId, requestId: ctx.requestId, command: 'npm run e2e', cwd: '/w-verify' })
        )
        return { ok: d.behavior === 'allow', code: 0, tail: d.behavior }
      }
    })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    expect(h.permReq()?.tool).toBe('run_on_host')
    h.resolvePerm({ behavior: 'allow' })
    await new Promise((r) => setTimeout(r, 0))
    expect(replies(sent)[0].result).toMatchObject({ ok: true, tail: 'allow' })
  })

  it('★ 界面按「停止」(→ interrupt)必须掐到**这台 mac 上**那个进程 —— 只停 VM 里的回合等于没停', async () => {
    const sent: ControlMsg[] = []
    let sig: AbortSignal | null = null
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: (_req, ctx) =>
        new Promise((resolve) => {
          sig = ctx.signal
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, code: null, error: 'timeout', tail: '被停了' }))
        })
    })
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    expect(sig).not.toBeNull()
    expect(sig!.aborted).toBe(false)
    void s.interrupt()
    expect(sig!.aborted).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(replies(sent)[0].result).toMatchObject({ error: 'timeout', tail: '被停了' })
  })

  it('会话 end 同样掐掉在飞的宿主执行(不然关了标签页,风扇还在转)', async () => {
    const sent: ControlMsg[] = []
    let sig: AbortSignal | null = null
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: (_req, ctx) =>
        new Promise((resolve) => {
          sig = ctx.signal
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, code: null, error: 'timeout', tail: '' }))
        })
    })
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    s.end()
    expect(sig!.aborted).toBe(true)
  })

  it('会话在请求到达**之前**就已经 end:那把闸一开始就是 abort 的,不会漏成一条跑起来的命令', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => ({ ok: false, code: null, error: 'timeout', tail: String(ctx.signal.aborted) })
    })
    const s = client.driver.createSession({ cwd: '/w', runId: RUN }, makeHandlers().handlers)
    s.end()
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    // 会话已从表里摘掉 ⇒ 走"会话不存在"那条 fail-closed 路径,连 runner 都不该被叫起来。
    expect(replies(sent)[0].result).toMatchObject({ error: 'spawn-failed' })
  })

  it('audit 走 notice 事件 —— 不能写 rawLog(那是节点推来的快照,下一条 raw-log 就会抹掉)', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => {
        ctx.audit?.('[host-exec] 开始')
        return { ok: true, code: 0, tail: '' }
      }
    })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    expect(h.events.some((e) => e.kind === 'notice' && e.text.includes('[host-exec]'))).toBe(true)
  })

  // ★ 2026-09-17:audit 的第二个参数。没有它,「她在你机器上跑了一条没弹卡的命令」在时间线上
  //   和「正在载入历史…」是同一档灰字 —— 那正是用户指着截图问的那件事。
  it('★ audit 带了 guard ⇒ notice 变成 guard 那一档(人话进 text、字段进 meta、level 跟着走)', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => {
        ctx.audit?.('[host-exec] 同步失败(1.2s):/Users/me/workspace/selena-verify', {
          what: '同步代码失败 · 没有执行',
          meta: [{ k: '镜像', v: '/Users/me/workspace/selena-verify' }],
          level: 'error'
        })
        return { ok: false, code: null, error: 'sync-failed', tail: '' }
      }
    })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    const note = h.events.find((e) => e.kind === 'notice')
    expect(note).toMatchObject({
      noticeKind: 'guard',
      level: 'error',
      text: '同步代码失败 · 没有执行',
      meta: [{ k: '镜像', v: '/Users/me/workspace/selena-verify' }]
    })
    // 给人看的那句里**没有**机器串:`line` 是写日志的,两者分工不能糊。
    expect(note && 'text' in note && note.text).not.toContain('[host-exec]')
  })

  // ★ 对照组:不给 guard 的老调用方照旧是一行纯文本 info,**且不带那两个键** ——
  //   带上 `noticeKind: undefined` 会让落盘/快照比较凭空多一格。
  it('★ audit 不带 guard ⇒ 退回纯文本 info,不长出 noticeKind/meta', async () => {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({
      harness: HARNESS,
      caps: { ...COLIMA_NODE_CAPS, hostExec: true },
      transport: { send: (m) => sent.push(m) },
      hostExec: async (_req, ctx) => {
        ctx.audit?.('[host-exec] 老调用方')
        return { ok: true, code: 0, tail: '' }
      }
    })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    client.handle(hxReq(RUN))
    await new Promise((r) => setTimeout(r, 0))
    const note = h.events.find((e) => e.kind === 'notice')
    expect(note).toEqual({ kind: 'notice', runId: RUN, level: 'info', text: '[host-exec] 老调用方' })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「哪台机器的登录挂了」—— 节点答不出,控制面在事件入口补(2026-09-03 那件事的后半)
// ─────────────────────────────────────────────────────────────────────────────
//
// 节点里跑的是同一份 agent-translate,它按**本机口径**发 `auth-required` 和那句「我把登录窗口
// 打开了」。照原样往上送 = 渲染层弹这台 mac 的登录框,而挂掉的是 VM 里那份凭据 —— 人登完
// 毛病一模一样。
//
// 变异验证(都能过 typecheck):
//   ① stampEngine 里去掉 auth-required 那一支 → 1 红(★ 盖章那条)
//   ② 换正文那两支去掉 → 各 1 红
//   ③ 判据从 `=== AUTH_EXPIRED_TEXT` 改成 `.includes('登录')` → 1 红(不许碰模型说的话那条)
describe('RemoteHarnessClient · 认证事件盖上引擎的章', () => {
  const NAMED: Harness = { id: 'vm-b', name: '办公 VM', runtime: 'claude-code', location: 'remote' }

  function namedClient() {
    const sent: ControlMsg[] = []
    const client = createRemoteHarnessClient({ harness: NAMED, caps: COLIMA_NODE_CAPS, transport: { send: (m) => sent.push(m) } })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    return { client, h }
  }

  it('★ auth-required 带上 harnessId —— 渲染层据此不弹这台 mac 的登录框', () => {
    const { client, h } = namedClient()
    client.handle({ t: 'event', event: { kind: 'auth-required', runId: RUN } } satisfies NodeMsg)
    expect(h.events.find((e) => e.kind === 'auth-required')).toEqual({ kind: 'auth-required', runId: RUN, harnessId: 'vm-b' })
  })

  it('★ 那句「我把登录窗口打开了」换成点名到台的说法(mac 那个框救不了 VM)', () => {
    const { client, h } = namedClient()
    client.handle({ t: 'event', event: { kind: 'assistant-text', runId: RUN, text: AUTH_EXPIRED_TEXT } } satisfies NodeMsg)
    const ev = h.events.find((e) => e.kind === 'assistant-text') as { text: string }
    expect(ev.text).toContain('办公 VM')
    expect(ev.text).toContain('VM 里登录 Claude')
    expect(ev.text).not.toBe(AUTH_EXPIRED_TEXT)
  })

  // 改名不断连接,建连接时拿到的那份记录还是旧名 —— 照它报,人在设置页里找不到这一台。
  it('★ 连着的时候改了名 ⇒ 报现在的名字;记录没了才退回建连接时那个', () => {
    let current: string | undefined = '办公 VM'
    const client = createRemoteHarnessClient({ harness: NAMED, caps: COLIMA_NODE_CAPS, transport: { send: () => {} }, harnessName: () => current })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN }, h.handlers)
    const say = (): string => {
      h.events.length = 0
      client.handle({ t: 'event', event: { kind: 'assistant-text', runId: RUN, text: AUTH_EXPIRED_TEXT } } satisfies NodeMsg)
      return (h.events[0] as { text: string }).text
    }
    expect(say()).toContain('「办公 VM」')
    current = '开发机'
    expect(say()).toContain('「开发机」')
    expect(say()).not.toContain('办公 VM')
    current = undefined
    expect(say()).toContain('「办公 VM」')
  })

  it('另一种形态走 result.summary(错误进了 result.errors),同样要换', () => {
    const { client, h } = namedClient()
    client.handle({ t: 'event', event: { kind: 'result', runId: RUN, ok: false, summary: LOGIN_GUIDANCE } } satisfies NodeMsg)
    const ev = h.events.find((e) => e.kind === 'result') as { summary: string }
    expect(ev.summary).toContain('办公 VM')
    expect(ev.summary).not.toContain('你电脑上的')
  })

  // ★ 判据是**和常量逐字相等**。放宽成关键词的下场是把模型自己写的话改掉 —— 她讲一段认证
  //   流程、贴一段带「登录」的日志是家常便饭(同 isAuthExpiredText 上那段 ⚠️)。
  it('★ 模型自己说的话一个字都不改', () => {
    const { client, h } = namedClient()
    const said = '你的 Claude 登录过期了吗?我看这段日志里有 oauth 字样,要不要我加一段重登逻辑?'
    client.handle({ t: 'event', event: { kind: 'assistant-text', runId: RUN, text: said } } satisfies NodeMsg)
    expect((h.events.find((e) => e.kind === 'assistant-text') as { text: string }).text).toBe(said)
  })

  // 网关账号被拒的是它自己的密钥:在 VM 里登录 Claude 也救不了。老节点照旧发 Claude 那套,由这里改口。
  it('★ 会话用网关账号时:正文改指密钥,auth-required 不往上送', () => {
    const client = createRemoteHarnessClient({ harness: NAMED, caps: COLIMA_NODE_CAPS, transport: { send: () => {} } })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN, gatewayAccount: { baseUrl: 'https://gw.example/v1', token: 'k' } }, h.handlers)
    client.handle({ t: 'event', event: { kind: 'auth-required', runId: RUN } } satisfies NodeMsg)
    client.handle({ t: 'event', event: { kind: 'assistant-text', runId: RUN, text: AUTH_EXPIRED_TEXT } } satisfies NodeMsg)
    client.handle({ t: 'event', event: { kind: 'result', runId: RUN, ok: false, summary: LOGIN_GUIDANCE } } satisfies NodeMsg)
    expect(h.events.map((e) => e.kind)).toEqual(['assistant-text', 'result'])
    for (const e of h.events) {
      const said = e.kind === 'assistant-text' ? e.text : e.kind === 'result' ? e.summary : ''
      expect(said).toContain('https://gw.example/v1')
      expect(said).not.toContain('Claude')
    }
  })

  it('★ 对照:Codex 用着 key 账号时照样送上来、带 harnessId —— 横幅要靠它才知道是哪台', () => {
    const client = createRemoteHarnessClient({ harness: { ...NAMED, runtime: 'codex' }, caps: COLIMA_NODE_CAPS, transport: { send: () => {} } })
    const h = makeHandlers()
    client.driver.createSession({ cwd: '/w', runId: RUN, gatewayAccount: { baseUrl: 'https://gw.example/v1', token: 'k' } }, h.handlers)
    client.handle({ t: 'event', event: { kind: 'auth-required', runId: RUN, runtime: 'codex' } } satisfies NodeMsg)
    expect(h.events).toEqual([{ kind: 'auth-required', runId: RUN, runtime: 'codex', harnessId: 'vm-b' }])
  })

  it('别的事件原样透传(这一层只管认证那三条)', () => {
    const { client, h } = namedClient()
    client.handle({ t: 'event', event: { kind: 'busy', runId: RUN, busy: true } } satisfies NodeMsg)
    expect(h.events.find((e) => e.kind === 'busy')).toEqual({ kind: 'busy', runId: RUN, busy: true })
  })
})
