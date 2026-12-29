// 秘书背后的 Claude Code 子进程死了之后(B1 的秘书那一半,2026-11-07)—— **真 SDK + 真 CLI +
// 真 butler-ipc**,不桩会话层。
//
// 和主对话同一个病(见 agent-dead-session.test.ts 文件头):
//   ① butler-session 的消费循环收场了,但 butler-ipc 的单例 `butlerSession` 还攥着它;
//   ② `theSession()` 只问"有没有",不问"活没活" ⇒ 下一句照样进死会话;
//   ③ 死会话的 send() 照发 busy:true —— 再也不会有 busy:false,秘书抽屉一直转圈。
// 第一次失败时那句「秘书这边出了点问题,稍后再试。」正好把人送进这个卡死态。另外 resume 不到时
// 机器串里的 session id 只要含 401/403,就被宽口径的 isAuthMessage 认成"登录过期":弹登录框、
// 还在全局记一格 noteAuthExpired(重新登录后会把主对话那边也拆一遍)。
//
// 走的是 `sendToButler` / `resumeLastButlerSession` / `interruptButler` —— 桌面 IPC 和手机远程 op
// 调的就是这几个函数(butler-ipc 文件头:只有一条会话路径)。桩掉的只有和本 bug 无关的外围:
// 广播出口(fanout)、系统提示的素材(人设/记忆/规矩/待办)、MCP/技能清单、飞书等 IPC 旁支。
//
// 夹具同 agent-dead-session:e2e/probe-sandbox.mjs 的一次性家目录 + cwd,网络指向关着的端口,
// 不带任何凭据,不碰 ~/.claude / 真实 userData,不发 LLM 请求。
//
// 场景:
//   A. 按了「继续」、那段会话记录却不在了(CLI 起来就 exit 1)—— 再说一句重建、仍接同一段、如实再说一遍
//   B. 子进程中途退出(空闲时被 SIGKILL)—— 措辞 + detail;下一句重建出新的 CLI
//   C. 死之前 CLI 报过 session id —— 重建时 --resume 的就是那一段(不带凭据的 CLI 会本地合成一条
//      「Not logged in」收掉那一轮,不联网)

import { describe, it, expect, afterAll, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentEvent } from '../shared/agent'

const S = vi.hoisted(() => ({ userData: '', appPath: '', home: '' }))
/** 一个 resume 不到的会话 id。⚠️ 刻意含 `401`(理由见 agent-dead-session.test.ts 的同名常量)。 */
const MISSING = vi.hoisted(() => '0b5e4012-4013-4401-8401-000000000401')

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
    ipcMain: { on: noop, handle: noop, removeHandler: noop },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})
/** 秘书抽屉(所有窗口 + 手机)收到的每一帧。 */
const sent: Array<{ channel: string; payload: Record<string, unknown> }> = []
vi.mock('./fanout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./fanout')>()),
  broadcast: (channel: string, payload: Record<string, unknown>) => sent.push({ channel, payload })
}))
// 系统提示的素材 —— 同 butler-session.test.ts(真实现会读写 userData 下的文件,和本 bug 无关)。
vi.mock('./butler', () => ({
  getPermissions: () => ({ level: 'full', allow: [], deny: [], redlines: true }),
  getSnapshot: () => ({}),
  listReplyDrafts: () => [],
  takeDraftEchoes: () => [],
  takeScanEcho: () => null
}))
vi.mock('./memory', () => ({ memoryBlockFor: () => '' }))
vi.mock('./rules-plan', () => ({ rulesBlock: () => '' }))
vi.mock('./tasks', () => ({ getSnapshot: () => ({ tasks: [], clocks: [] }) }))
// MCP / 技能:不挂进程内那颗 selena server(秘书工具全家),CLI 起得更快,也和本 bug 无关。
vi.mock('./mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mcp')>()),
  buildMcpServers: () => ({}),
  sessionPlugins: () => [],
  sessionSkills: () => []
}))
// 「继续」读的是日志里记的最近一段 —— 指向一段不存在的会话记录。
vi.mock('./butler-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./butler-log')>()),
  lastButlerSessionId: () => MISSING
}))
// butler-ipc 的后台任务/简报/提醒等旁支(同 butler-ipc.test.ts)。
vi.mock('./butler-jobs', () => ({ listJobViews: () => [] }))
vi.mock('./butler-briefing', () => ({ getBriefing: async () => ({}) }))
vi.mock('./butler-attention', () => ({}))
vi.mock('./open-with', () => ({ openExternalUrl: () => undefined }))

// ── 沙箱(⚠️ 必须在 import butler-ipc 之前就位:sdkEnvOptions 现读 process.env 拼子进程 env)────
const REPO = fileURLToPath(new URL('../..', import.meta.url))
const envBefore = { ...process.env }
const outerHome = mkdtempSync(join(tmpdir(), 'g-butlerdead-home-'))
process.env['HOME'] = outerHome
type Sandbox = { dir: string; home: string; cwd: string; env: Record<string, string | undefined> }
const sandboxUrl = new URL('../../e2e/probe-sandbox.mjs', import.meta.url).href
const { probeSandbox } = (await import(/* @vite-ignore */ sandboxUrl)) as {
  probeSandbox: (o: { linkClaude?: boolean; label?: string }) => Sandbox
}
const sbx = probeSandbox({ linkClaude: false, label: 'butlerdead' })
for (const k of Object.keys(process.env)) if (!(k in sbx.env) && !k.startsWith('VITEST') && k !== 'NODE_ENV') delete process.env[k]
Object.assign(process.env, sbx.env)
for (const k of Object.keys(process.env)) if (k.startsWith('ANTHROPIC_') || /^no_proxy$/i.test(k)) delete process.env[k]
Object.assign(process.env, {
  CLAUDE_CONFIG_DIR: join(sbx.home, '.claude'),
  HTTPS_PROXY: 'http://127.0.0.1:9',
  HTTP_PROXY: 'http://127.0.0.1:9',
  DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
})
S.userData = join(sbx.dir, 'userData')
S.home = sbx.home
S.appPath = REPO
mkdirSync(S.userData, { recursive: true })

const { sendToButler, interruptButler, resumeLastButlerSession, startNewButlerSession } = await import('./butler-ipc')
const { authExpired } = await import('./claude-auth')
const { BUTLER_RUN_ID } = await import('../shared/butler')
const { CH } = await import('../shared/api/channels')

afterAll(async () => {
  startNewButlerSession() // 拆掉最后那段(杀掉它的 CLI)
  // 等它真的退干净再删沙箱:CLI 收场时还会写一次 .claude.json,删早了它会把目录又建回来(实测留下过)。
  await waitFor(() => cliChildren().length === 0, 10_000)
  for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]
  Object.assign(process.env, envBefore)
  rmSync(sbx.dir, { recursive: true, force: true })
  rmSync(outerHome, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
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
 *    macOS 的 BSD ps 不认 ⇒ execFileSync 抛 ⇒ 这里回空数组 ⇒ 在 Mac 上跑单测时 B/C 两格"CLI 没起来"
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
const events = (): AgentEvent[] =>
  sent.filter((x) => x.channel === CH.agent.event && x.payload['runId'] === BUTLER_RUN_ID).map((x) => x.payload as unknown as AgentEvent)
const said = (evs: readonly AgentEvent[]): string[] =>
  evs.flatMap((e) => (e.kind === 'notice' ? [e.text] : e.kind === 'result' ? [e.summary] : []))
const busyFalseCount = (evs: readonly AgentEvent[]): number => evs.filter((e) => e.kind === 'busy' && !e.busy).length
const lastBusy = (evs: readonly AgentEvent[]): boolean | undefined =>
  evs.filter((e): e is Extract<AgentEvent, { kind: 'busy' }> => e.kind === 'busy').pop()?.busy

describe('秘书:Claude Code 子进程死了之后(真 SDK + 真 CLI + 真 butler-ipc)', () => {
  it('A. 「继续」那段记录不在 ⇒ 说清楚没接上、下一步点「新会话」;再说一句重建、仍接同一段、如实再说一遍,不卡转', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      expect(await resumeLastButlerSession()).toEqual({ ok: true })
      sendToButler('第一句')
      // CLI 起来就退出:一条 error result(busy:false),再迭代器抛(finally 又一条 busy:false)。
      await waitFor(() => busyFalseCount(events()) >= 2, 20_000)
      await sleep(200)

      const first = said(events()).join('\n')
      expect(first).toMatch(/没接上/)
      expect(first).toMatch(/「新会话」/) // 下一步:秘书这边是「新会话」那颗按钮
      expect(first, '「稍后再试」会把人直接送进卡死态').not.toMatch(/稍后再试|出了点问题|换个说法/)
      expect(events().some((e) => e.kind === 'auth-required'), 'session id 里的 401 不是认证失败').toBe(false)
      expect(authExpired(), '更不许在全局记一格"登录过期"').toBe(false)

      const mark = events().length
      sendToButler('第二句')
      // 修好之前:第二句进了死会话,只多一条 busy:true,之后什么都不会来。
      await waitFor(() => busyFalseCount(events().slice(mark)) >= 2, 20_000)
      await sleep(200)
      const after = events().slice(mark)
      const again = said(after).join('\n')
      expect(again, '重建出来的那段必须还在接原来那一段(不许悄悄换成新会话)').toMatch(/没接上/)
      expect(again).toContain(MISSING)
      expect(lastBusy(events()), '最后一条 busy 必须是 false —— 否则助理抽屉一直转圈').toBe(false)
      // 原样重建不画分隔线:「接着上面这段继续」紧跟着"没接上"是自相矛盾。
      expect(events().filter((e) => e.kind === 'boundary')).toHaveLength(1)

      await expect(interruptButler()).resolves.toBeUndefined()
      await sleep(50)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  }, 60_000)

  it('B. 子进程中途退出(SIGKILL)⇒ 说清楚进程退出了、下一步再说一句、原始报错放 detail;下一句重建出新的 CLI', async () => {
    startNewButlerSession()
    const before = new Set(cliChildren().map((c) => c.pid))
    const mark = events().length
    // 空的一句:`theSession()` 在空输入检查**之前**就把会话建起来了 —— 于是得到一个活着、空闲、
    // 一个字都没往模型那边发的 CLI(同 agent-dead-session 的 B:不带凭据也不会撞上"没登录")。
    sendToButler('')
    let first: { pid: number; args: string } | undefined
    await waitFor(() => (first = cliChildren().find((c) => !before.has(c.pid))) !== undefined, 15_000)
    expect(first, 'CLI 子进程没起来').toBeDefined()
    await sleep(500)
    process.kill((first as { pid: number }).pid, 'SIGKILL')
    await waitFor(() => busyFalseCount(events().slice(mark)) >= 1, 15_000)
    await sleep(200)

    const evs = events().slice(mark)
    const notice = evs.filter((e): e is Extract<AgentEvent, { kind: 'notice' }> => e.kind === 'notice' && e.level === 'error').pop()
    expect(notice?.text).toMatch(/Claude Code/)
    expect(notice?.text).toMatch(/退出/)
    expect(notice?.text).toMatch(/再说一句/)
    expect(notice?.text).not.toMatch(/稍后再试|出了点问题/)
    expect(notice?.detail ?? '', '技术细节不藏:原始报错放进 detail').toMatch(/SIGKILL/)
    expect(lastBusy(events())).toBe(false)

    const before2 = new Set(cliChildren().map((c) => c.pid))
    const mark2 = events().length
    sendToButler('还在吗')
    let second: { pid: number; args: string } | undefined
    await waitFor(() => (second = cliChildren().find((c) => !before2.has(c.pid))) !== undefined, 15_000)
    expect(second, '下一句必须重建出一个新的 CLI —— 修好之前它落进了死会话,什么都不会起').toBeDefined()
    // 这段一句都没跑到 init、建它时也没给 resume ⇒ 没有上下文可接,不带 --resume 是对的。
    expect(second?.args ?? '').not.toMatch(/--resume/)
    // 重建出来的那段真的接了这一句:没登录的 CLI 本地合成一条「Not logged in」收掉这一轮。
    // 等它收完再走,免得它迟到的事件串进下一格。
    await waitFor(() => busyFalseCount(events().slice(mark2)) >= 1, 15_000)
    expect(said(events().slice(mark2)).join('\n')).not.toMatch(/没有发出去/)
    expect(lastBusy(events())).toBe(false)
  }, 60_000)

  it('C. 死之前 CLI 报过 session id ⇒ 重建时 --resume 的就是那一段', async () => {
    startNewButlerSession()
    const before = new Set(cliChildren().map((c) => c.pid))
    const mark = events().length
    sendToButler('你好')
    let first: { pid: number; args: string } | undefined
    await waitFor(() => (first = cliChildren().find((c) => !before.has(c.pid))) !== undefined, 15_000)
    expect(first, 'CLI 子进程没起来').toBeDefined()
    // 取**最后**一条:上一格拆掉的那段可能还有一两条迟到的事件。
    const sidOf = (evs: readonly AgentEvent[]): string | undefined =>
      evs.filter((e): e is Extract<AgentEvent, { kind: 'session' }> => e.kind === 'session').pop()?.sessionId
    // 不带凭据:CLI 报完 init 就以「Not logged in」收掉这一轮(本地合成,不联网),进程留着、空闲。
    await waitFor(() => sidOf(events().slice(mark)) !== undefined && busyFalseCount(events().slice(mark)) >= 1, 15_000)
    const sid = sidOf(events().slice(mark))
    expect(sid, 'CLI 没报 session id(init)').toBeDefined()
    // ⚠️ 这一格**不验措辞**:上一轮是 error result 时,SDK 会把随后任何退出(包括 SIGKILL)的报错
    //    替换成那条 result 的原文(sdk.mjs:"Replacing exit error with result text"),这里就成了
    //    「Not logged in」—— 措辞由 B 那格(空闲时被杀)来验。
    const busyBefore = busyFalseCount(events().slice(mark))
    process.kill((first as { pid: number }).pid, 'SIGKILL')
    await waitFor(() => busyFalseCount(events().slice(mark)) > busyBefore, 15_000)
    await sleep(200)

    const before2 = new Set(cliChildren().map((c) => c.pid))
    sendToButler('接着说')
    let second: { pid: number; args: string } | undefined
    await waitFor(() => (second = cliChildren().find((c) => !before2.has(c.pid))) !== undefined, 15_000)
    expect(second, '下一句必须重建出一个新的 CLI').toBeDefined()
    // SDK 拼 argv 用的是 `--resume=<id>`(实测),两种写法都认。
    expect(second?.args ?? '', '重建要接着原来那段(--resume <它报过的 session id>),不许悄悄换成新会话').toMatch(
      new RegExp(`--resume[= ]${sid}`)
    )
  }, 60_000)
})
