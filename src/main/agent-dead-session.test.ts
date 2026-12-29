// 本机对话背后的 Claude Code 子进程死了之后(B1,2026-11-07)—— **真 SDK + 真 CLI**,不桩。
//
// 现场:CLI 子进程中途退出(崩溃 / OOM / 被杀 / resume 的会话记录不在)之后,这个标签页
// 从此一直转圈。三件事凑在一起:
//   ① agent.ts 的消费循环收场了(for-await 抛出或走完),但会话对象还被 agent-ipc 攥着;
//   ② 本机会话不实现 `isAlive` ⇒ agent-ipc 的"对面死了就重建"那一支永远不走;
//   ③ 下一句 `send()` 照发 busy:true、照上看门狗的弦、照往一个没人读的队列里推 ——
//      再也不会有 busy:false 来收场,40 秒后看门狗还会说一句「多半是上下文比较大、在排队」。
// 第一次失败时那句「请稍后再试一次」正好把人送进这个卡死态。
//
// 为什么非得真跑:bug 就长在「SDK 的 Query 迭代器在子进程死后怎么收场」和「我们的消费循环
// 怎么接」这两层之间。桩掉 SDK 等于由我来替它决定"死了以后迭代器抛什么、abortController
// 会不会被它自己 abort"—— 而后者恰好是实测才知道的(子进程死后再写一次,SDK 会**自己**
// abort 我们传进去的那个 controller,`signal.aborted` 从此不再意味着"是我们拆的")。
//
// 夹具:真 CLI 跑在 e2e/probe-sandbox.mjs 给的一次性家目录 + 一次性 cwd 里;网络全指向一个
// 关着的端口,不带任何凭据 —— 两个场景都在任何网络请求之前就收场(resume 失败是 CLI 起来
// 就退出;SIGKILL 那格不发一句话)。不碰 ~/.claude、不碰真实 userData、不发 LLM 请求。
//
// 场景(缺了哪一格都会漏):
//   A. resume 的会话记录不在(CLI 起来就 exit 1)
//   B. 子进程中途退出(空闲时被 SIGKILL —— OOM killer / 手动 kill 的形态)
//   C. 经 agent-ipc 的真 runTurn:死了之后下一句**重建**、仍带原来的 resume(不许悄悄换成新会话)
//   D. 同 C,但下一句是**从手机发的**(phone-chat → sendToTab → remoteBridge.send → runTurn)——
//      那条路从来不带 resume。复核实测:重建时 resume=undefined,新 CLI 不带 --resume,上下文全丢,
//      渲染层随后还拿新 id 盖掉 tab.sessionId;屏幕上只有一句"再发一句会接着上下文继续"。
//      C 那格桌面每轮都传 resume,恰好把这一格遮住了。
//   E. 消费循环收场的另一种来源:循环体里**我们自己的代码**抛了(CLI 还活着)—— 同样报死、同样
//      说出来(detail 带原话),而且那个 CLI 不许留成孤儿。

import { describe, it, expect, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentEvent } from '../shared/agent'
import type { AgentSession, SessionHandlers } from './harness/driver'
import type { IpcContext } from './ipc-context'

const S = vi.hoisted(() => ({ userData: '', appPath: '', home: '', cwd: '' }))
const ipcOn = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => {
  const noop = (): void => undefined
  return {
    app: {
      getPath: (name: string) => (name === 'home' ? S.home : S.userData),
      getAppPath: () => S.appPath,
      getVersion: () => '0.0.0-test',
      getName: () => 'selena',
      isPackaged: false,
      isReady: () => true,
      on: noop,
      once: noop
    },
    ipcMain: {
      on: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => ipcOn.set(ch, fn),
      handle: noop,
      removeHandler: noop
    },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})
/** agent-ipc 扇出出去的每一帧(桌面 + 手机看到的就是这些)。 */
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
vi.mock('./fanout', () => ({
  broadcast: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload }),
  catchUpFor: () => [],
  peerCount: () => 0
}))
/** 项目 → 目录:只有一个,指进沙箱的一次性 cwd。其余(项目层配置等)走真模块。 */
vi.mock('./projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./projects')>()),
  currentProjectDir: () => S.cwd,
  currentProjectId: () => 'p-dead',
  dirForProject: (id: string) => (id === 'p-dead' ? S.cwd : null),
  isGeneralProject: () => false,
  harnessForProject: () => 'local',
  remoteHarnessForPath: () => null
}))

// ── 沙箱(⚠️ 必须在 import agent.ts 之前就位:sdkEnvOptions 现读 process.env 拼子进程 env)──────
const REPO = fileURLToPath(new URL('../..', import.meta.url))
const envBefore = { ...process.env }
// e2e/cleanup.mjs 在 **import 时**按 homedir() 算它要扫/要清的目录 —— 先把 HOME 指进一个临时
// 家,它那几道扫除就全落在临时目录里,一个字节都碰不到真实的 ~/.claude 和 ~/Selena。
const outerHome = mkdtempSync(join(tmpdir(), 'g-deadsess-home-'))
process.env['HOME'] = outerHome
type Sandbox = { dir: string; home: string; cwd: string; env: Record<string, string | undefined> }
const sandboxUrl = new URL('../../e2e/probe-sandbox.mjs', import.meta.url).href
const { probeSandbox } = (await import(/* @vite-ignore */ sandboxUrl)) as {
  probeSandbox: (o: { linkClaude?: boolean; label?: string }) => Sandbox
}
const sbx = probeSandbox({ linkClaude: false, label: 'deadsess' })
// env 取沙箱那份(摘干净的继承变量 + HOME/SELENA_HOME 指进沙箱);vitest 自己那几格留着。
for (const k of Object.keys(process.env)) if (!(k in sbx.env) && !k.startsWith('VITEST') && k !== 'NODE_ENV') delete process.env[k]
Object.assign(process.env, sbx.env)
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_') || /^no_proxy$/i.test(k)) delete process.env[k]
Object.assign(process.env, {
  // 会话记录 / 凭据都落进沙箱(不设的话 CLI 读的是 HOME/.claude —— 也在沙箱里,这里写明白)。
  CLAUDE_CONFIG_DIR: join(sbx.home, '.claude'),
  // 万一哪条路想联网:代理指向一个关着的端口,出不去。
  HTTPS_PROXY: 'http://127.0.0.1:9',
  HTTP_PROXY: 'http://127.0.0.1:9',
  DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  // 首响应看门狗 40s → 3s(agent-stall.ts 的 stallMs),"死会话上不许响"才验得动。
  SELENA_E2E_FAST_CLOCK: '1'
})
S.userData = join(sbx.dir, 'userData')
S.home = sbx.home
S.appPath = REPO
S.cwd = sbx.cwd
mkdirSync(S.userData, { recursive: true })

const { createSession } = await import('./agent')
const { registerAgentHandlers, sendToTab } = await import('./agent-ipc')
const { CH } = await import('../shared/api/channels')
const { noteBroadcastForBusy, isRunBusy } = await import('./run-busy')

afterAll(async () => {
  // 哪一格断言先红了就走不到它自己末尾那句 end() —— 这里统一拆一遍(end() 幂等),不然下面那步
  // 要干等一个空闲 CLI 退出,等到钩子超时。
  for (const s of sessions.values()) s.end()
  // 等 CLI 子进程退干净再删沙箱:它收场时还会写一次 .claude.json,删早了会把目录又建回来。
  await waitFor(() => cliChildren().length === 0, 10_000)
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]
  Object.assign(process.env, envBefore)
  // 沙箱自己登记了退出清理,但 vitest 的 worker 收场时那个 'exit' 钩子不一定跑得到(实测留下过
  // 目录)—— 自己收。会话记录落在 sbx.dir/.claude 里(CLAUDE_CONFIG_DIR),一起走。
  rmSync(sbx.dir, { recursive: true, force: true })
  rmSync(outerHome, { recursive: true, force: true })
})

/**
 * 一个 resume 不到的会话 id。⚠️ 刻意含 `401`:`isAuthMessage` 是宽口径正则,机器串
 * 「No conversation found with session ID: …401…」会被它认成"认证挂了" —— 随机 uuid 撞上它的
 * 概率约 1.5%,撞上就是一次莫名其妙的登录框。写死成会撞的那种,这条路每次都被验到。
 */
const MISSING = '0b5e4012-4013-4401-8401-000000000401'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** 轮询到条件成立或超时;**不抛** —— 超时就交给后面的断言说清楚哪一格不对。 */
async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return true
    await sleep(50)
  }
  return pred()
}
/**
 * 本进程的直接子进程里,哪些是 Claude Code 的 CLI(pid + 完整 argv)。
 *
 * ⚠️ 用 `ps -A -o pid=,ppid=,args=` 再自己按 ppid 筛,**不用 `--ppid`**:那是 GNU procps 独有的,
 *    macOS 的 BSD ps 不认 ⇒ execFileSync 抛 ⇒ 这里回空数组 ⇒ 在 Mac 上跑单测时 B/D 两格"CLI 没起来"
 *    假红(vitest.setup.ts 记着单测确实会在 Mac 上跑)。两边 ps 不接终端时都不截断 args。
 */
function cliChildren(): Array<{ pid: number; args: string }> {
  let out: string
  try {
    out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
  } catch {
    return []
  }
  return out
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((cols) => Number(cols[1]) === process.pid)
    .map((cols) => ({ pid: Number(cols[0]), args: cols.slice(2).join(' ') }))
    .filter((c) => /claude-agent-sdk/.test(c.args) && /--output-format/.test(c.args))
}
const STALL_WINDOW_MS = 3_000 + 800 // fast 档的看门狗节拍 + 余量

function collector(): SessionHandlers & { events: AgentEvent[] } {
  const events: AgentEvent[] = []
  return {
    events,
    onEvent: (e) => events.push(e),
    requestPermission: async () => ({ behavior: 'deny', message: 'test' }),
    requestAnswer: async () => ({ kind: 'cancel' })
  }
}
const said = (events: readonly AgentEvent[]): string[] =>
  events.flatMap((e) => (e.kind === 'notice' ? [e.text] : e.kind === 'result' ? [e.summary] : []))
const busyFalseCount = (events: readonly AgentEvent[]): number =>
  events.filter((e) => e.kind === 'busy' && !e.busy).length
const lastBusy = (events: readonly AgentEvent[]): boolean | undefined => {
  const b = events.filter((e): e is Extract<AgentEvent, { kind: 'busy' }> => e.kind === 'busy').pop()
  return b?.busy
}

describe('本机对话:Claude Code 子进程死了之后(真 SDK + 真 CLI)', () => {
  it('A. resume 的会话记录不在 ⇒ 说清楚"上下文没接上"和下一步,会话报死,再发一句不卡转', async () => {
    const h = collector()
    const s: AgentSession = createSession({ cwd: sbx.cwd, runId: 't-resume', effort: 'medium', resume: MISSING }, h, 'local')
    s.send('第一句', [])
    // CLI 起来就退出:先一条 error result(收场时一条 busy:false),再迭代器抛(finally 又一条)。
    await waitFor(() => busyFalseCount(h.events) >= 2, 20_000)
    await sleep(200)

    expect(s.isAlive?.(), '消费循环已经收场,会话必须报死 —— 不然 agent-ipc 永远复用它').toBe(false)
    const first = said(h.events).join('\n')
    expect(first).toMatch(/上下文没接上/)
    expect(first).toMatch(/新对话/) // 下一步:开一个新对话
    expect(first, '「再试一次」会把人直接送进卡死态').not.toMatch(/稍后再试|换个说法/)
    expect(h.events.some((e) => e.kind === 'auth-required'), 'session id 里的 401 不是认证失败').toBe(false)

    // 同一个(已死的)会话对象上再发一句:不许再亮转圈、不许让看门狗说"在排队"。
    const mark = h.events.length
    s.send('第二句', [])
    await sleep(STALL_WINDOW_MS)
    const after = h.events.slice(mark)
    expect(lastBusy(h.events), '最后一条 busy 必须是 false —— 否则这个标签页一直转圈').toBe(false)
    expect(said(after).join('\n')).not.toMatch(/还没开始回/)
    // 停止键:死会话上点停止,不许抛。
    await expect(s.interrupt()).resolves.toBeUndefined()
    s.end()
  }, 40_000)

  it('B. 子进程中途退出(SIGKILL)⇒ 说清楚进程退出了、再发一句会接上,原始报错放 detail,会话报死', async () => {
    const before = new Set(cliChildren().map((c) => c.pid))
    const h = collector()
    const s: AgentSession = createSession({ cwd: sbx.cwd, runId: 't-kill', effort: 'medium' }, h, 'local')
    let pid: number | undefined
    await waitFor(() => (pid = cliChildren().find((c) => !before.has(c.pid))?.pid) !== undefined, 15_000)
    expect(pid, 'CLI 子进程没起来').toBeDefined()
    await sleep(500)
    process.kill(pid as number, 'SIGKILL')
    await waitFor(() => busyFalseCount(h.events) >= 1, 15_000)
    await sleep(200)

    expect(s.isAlive?.()).toBe(false)
    const notice = h.events.find((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice' && e.level === 'error')
    expect(notice?.text).toMatch(/Claude Code/)
    expect(notice?.text).toMatch(/退出/)
    expect(notice?.text).toMatch(/再发/)
    expect(notice?.text).not.toMatch(/稍后再试/)
    expect(notice?.detail ?? '', '技术细节不藏:原始报错放进 detail').toMatch(/SIGKILL/)

    const mark = h.events.length
    s.send('还在吗', [])
    await sleep(STALL_WINDOW_MS)
    expect(lastBusy(h.events)).toBe(false)
    expect(said(h.events.slice(mark)).join('\n')).not.toMatch(/还没开始回/)
    await expect(s.interrupt()).resolves.toBeUndefined()
    s.end()
  }, 40_000)

  it('E. 循环体里**我们自己的代码**抛了(CLI 还活着)⇒ 会话报死、说出来,那个 CLI 不许留成孤儿', async () => {
    const before = new Set(cliChildren().map((c) => c.pid))
    const h = collector()
    let thrown = false
    // 注入点:出站事件的接收方(ipc-context 的广播)第一次收到 `session` 时抛 —— 代表"emit / 翻译
    // 这一侧有个 bug"。只抛一次:catch 里那条 notice 也走同一个出口。
    const onEvent = (e: AgentEvent): void => {
      h.events.push(e)
      if (e.kind === 'session' && !thrown) {
        thrown = true
        throw new Error('boom(测试注入:出站事件的接收方抛了)')
      }
    }
    const s: AgentSession = createSession({ cwd: sbx.cwd, runId: 't-own', effort: 'medium' }, { ...h, onEvent }, 'local')
    s.send('你好', [])
    let pid: number | undefined
    await waitFor(() => (pid = cliChildren().find((c) => !before.has(c.pid))?.pid) !== undefined, 15_000)
    expect(pid, 'CLI 子进程没起来').toBeDefined()
    await waitFor(() => thrown && busyFalseCount(h.events) >= 1, 15_000)
    expect(thrown, '没走到注入点(CLI 没报 init?)').toBe(true)
    expect(s.isAlive?.(), '消费循环已经收场 —— 不报死的话 agent-ipc 会一直复用一个没人读的 Query').toBe(false)
    const notice = h.events.find((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice' && e.level === 'error')
    expect(notice?.text).toMatch(/再发/)
    expect(notice?.detail ?? '', 'detail 里是原话 —— 分得出是谁抛的').toMatch(/boom/)
    // 消费循环没了 = 没人再读这个 CLI 的输出;它要是还活着,就是一个一直攥着内存的孤儿(agent-ipc
    // 丢弃死会话时不调 end())。实测它会自己走:finally 关掉输入流 → 这一轮收完(这里是本地合成的
    // 「Not logged in」)→ SDK 关 stdin → CLI 退出。所以 agent.ts 没在 finally 里再补一下 abort;
    // 这条断言守的就是"不需要补"这个前提。
    await waitFor(() => !cliChildren().some((c) => c.pid === pid), 8_000)
    expect(cliChildren().some((c) => c.pid === pid), '消费循环收场后 CLI 子进程还活着(孤儿)').toBe(false)
    s.end()
  }, 40_000)
})

// ── C. 经 agent-ipc 的真 runTurn ─────────────────────────────────────────────────
// 一个够用的 ctx:makeSession 调**真的** createSession,onEvent 照 ipc-context 那样广播(真 broadcast 会顺手喂 run-busy)。
const made: Array<{ tabId: string; resume: string | undefined }> = []
const sessions = new Map<string, AgentSession>()
const ctx = {
  sessions,
  sessionProjects: new Map(),
  sessionAccounts: new Map(),
  previews: new Map(),
  butlerViews: new Map(),
  sessionKey: (tab: string) => `local:${tab}`,
  makeSession: (tabId: string, cwd: string, model: string | undefined, effort: string, ultracode: boolean, mode: unknown, resume: string | undefined, generalMode: boolean, projectId: string) => {
    made.push({ tabId, resume })
    return createSession(
      { cwd, runId: tabId, model, effort, ultracode, mode, resume, generalMode, projectId } as Parameters<typeof createSession>[0],
      {
        onEvent: (event) => {
          sent.push({ channel: CH.agent.event, payload: event as unknown as Record<string, unknown> })
          noteBroadcastForBusy(CH.agent.event, event)
        },
        requestPermission: async () => ({ behavior: 'deny', message: 'test' }),
        requestAnswer: async () => ({ kind: 'cancel' })
      },
      'local'
    )
  },
  ensureTeardown: () => undefined
} as unknown as IpcContext
registerAgentHandlers(ctx)

describe('agent-ipc 续轮:本机会话死了 ⇒ 重建,带着原来的 resume(真 runTurn + 真 createSession)', () => {
  const tabEvents = (tab: string): AgentEvent[] =>
    sent.filter((x) => x.channel === CH.agent.event && x.payload['runId'] === tab).map((x) => x.payload as unknown as AgentEvent)
  const send = (tab: string, prompt: string): void => {
    ipcOn.get(CH.agent.send)?.({ sender: { id: 1, once: () => undefined, on: () => undefined } }, tab, prompt, { projectId: 'p-dead', resume: MISSING })
  }

  it('C. 第二句不再落进死会话:重建一段、仍 resume 同一个 id、照样把"没接上"说清楚、最后不转圈', async () => {
    const tab = 't-ipc'
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      send(tab, '第一句')
      await waitFor(() => busyFalseCount(tabEvents(tab)) >= 2, 20_000)
      await sleep(200)
      send(tab, '第二句')
      // 修好之前:第二句进了死会话,只多一条 busy:true,之后什么都不会来。
      await waitFor(() => made.length >= 2 && busyFalseCount(tabEvents(tab)) >= 4, 20_000)
      await sleep(STALL_WINDOW_MS)
      // 停止键:不许抛出没人接的 rejection。
      ipcOn.get(CH.agent.interrupt)?.({}, tab)
      await sleep(50)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    const evs = tabEvents(tab)
    expect(made.map((m) => m.tabId)).toEqual([tab, tab])
    // 不许悄悄换成一段新会话:每一次重建都还在接原来那段。
    expect(made.every((m) => m.resume === MISSING)).toBe(true)
    expect(said(evs).filter((t) => /上下文没接上/.test(t)).length).toBeGreaterThanOrEqual(2)
    expect(said(evs).join('\n')).not.toMatch(/稍后再试|换个说法|还没开始回/)
    expect(lastBusy(evs)).toBe(false)
    expect(isRunBusy(tab)).toBe(false)
    expect(unhandled).toEqual([])
    sessions.get(`local:${tab}`)?.end()
  }, 60_000)

  it('D. 死了之后下一句从手机发(不带 resume)⇒ 重建仍接着死掉的那一段,不悄悄起新会话', async () => {
    const tab = 't-phone'
    const sidOf = (evs: readonly AgentEvent[]): string | undefined =>
      evs.filter((e): e is Extract<AgentEvent, { kind: 'session' }> => e.kind === 'session').pop()?.sessionId
    const before = new Set(cliChildren().map((c) => c.pid))
    // 桌面在一个新标签上说第一句(新标签还没有 sessionId ⇒ 不带 resume)。不带凭据:CLI 报完 init
    // 就以「Not logged in」本地收掉这一轮,进程留着、空闲 —— 不联网。
    ipcOn.get(CH.agent.send)?.({ sender: { id: 1, once: () => undefined, on: () => undefined } }, tab, '你好', { projectId: 'p-dead' })
    let first: { pid: number; args: string } | undefined
    await waitFor(() => (first = cliChildren().find((c) => !before.has(c.pid))) !== undefined, 15_000)
    expect(first, 'CLI 子进程没起来').toBeDefined()
    await waitFor(() => sidOf(tabEvents(tab)) !== undefined && busyFalseCount(tabEvents(tab)) >= 1, 15_000)
    const sid = sidOf(tabEvents(tab))
    expect(sid, 'CLI 没报 session id(init)').toBeDefined()

    const n = busyFalseCount(tabEvents(tab))
    process.kill((first as { pid: number }).pid, 'SIGKILL')
    await waitFor(() => busyFalseCount(tabEvents(tab)) > n, 15_000)
    await sleep(200)
    expect(sessions.get(`local:${tab}`)?.isAlive?.()).toBe(false)

    // 手机那条路:sendToTab(tabId, text, images, projectId) —— 没有 resume 这个参数。
    const before2 = new Set(cliChildren().map((c) => c.pid))
    const mark = tabEvents(tab).length
    sendToTab(tab, '接着说', [], 'p-dead')
    let second: { pid: number; args: string } | undefined
    await waitFor(() => (second = cliChildren().find((c) => !before2.has(c.pid))) !== undefined, 15_000)
    expect(second, '下一句必须重建出一个新的 CLI').toBeDefined()
    // 等重建出来的那段把这一句收掉(接上了:「Not logged in」;没接上:「没接上」+ 退出),免得迟到的
    // 事件串进别的格。
    await waitFor(() => busyFalseCount(tabEvents(tab).slice(mark)) >= 1, 15_000)
    const evs = tabEvents(tab).slice(mark)

    const rebuilt = made.filter((m) => m.tabId === tab)
    expect(rebuilt).toHaveLength(2)
    expect(rebuilt[1]?.resume, '手机发的下一句:重建要接着死掉的那一段,不许悄悄换成新会话').toBe(sid)
    // SDK 拼 argv 用的是 `--resume=<id>`(实测),两种写法都认。
    expect(second?.args ?? '').toMatch(new RegExp(`--resume[= ]${sid}`))
    // 用户看得见的那一半:渲染层收到的 session id 还是原来那个(它会拿这个盖 tab.sessionId,之后
    // 桌面每轮 resume 的就是它)。修好之前这里是一个全新的 id —— 上下文悄悄换掉了,而屏幕上那句
    // 还在说"接着上下文继续"。
    // 实测(SDK 0.3.308 + 自带 CLI):没登录时 CLI 也会把第一句写进会话记录,所以这里 resume
    // **接得上**、init 报回同一个 id,也就没有「没接上」。哪天 CLI 不再写这份记录,这一格会变成
    // 「没接上」那条路(仍然不许是一个新 id)—— 到时候改这两条断言,别放宽成"随便哪个 id"。
    const idsAfter = evs.filter((e): e is Extract<AgentEvent, { kind: 'session' }> => e.kind === 'session').map((e) => e.sessionId)
    expect(idsAfter.length, '重建出来的那段没报 init').toBeGreaterThanOrEqual(1)
    expect(idsAfter.every((id) => id === sid), `渲染层收到了别的 session id:${JSON.stringify(idsAfter)}`).toBe(true)
    expect(said(evs).join('\n')).not.toMatch(/没接上/)
    sessions.get(`local:${tab}`)?.end()
  }, 60_000)
})
