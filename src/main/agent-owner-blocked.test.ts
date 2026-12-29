// 会话归属的账号对不上、CLI 不发请求之后(背景见 shared/model-config 的 crossAccountResume)。
//
// 守的是「打开开关、再发一句就生效」:CLI 拦下之后**自己不退出**,而放行变量是建进程那一刻进 env 的。
// 会话不作废的话,第二句还是进那个老进程、照样被拦,用户看到的就是"开关没用"。
//
// SDK 的 `query` 是桩:这道检查要联网的真登录才触发(编的令牌 + 断网时 CLI 不拦,2026-12-23 实测),单测里
// 造不出来。桩吐的三条消息(init / 占位 assistant / result)和"吐完不收场"照抄同日 SDK 0.3.356 的实测。
// 其余全走真的:createSession、agent-ipc 的 runTurn、model-config 落盘、sdkEnvOptions。

import { afterAll, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../shared/agent'
import type { AgentSession } from './harness/driver'
import type { IpcContext } from './ipc-context'

const S = vi.hoisted(() => ({ dir: '' }))
S.dir = mkdtempSync(join(tmpdir(), 'g-owner-'))
const ipcOn = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => {
  const noop = (): void => undefined
  return {
    app: { getPath: () => S.dir, getAppPath: () => S.dir, getVersion: () => '0', getName: () => 'selena', isPackaged: false, isReady: () => true, on: noop, once: noop },
    ipcMain: { on: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => ipcOn.set(ch, fn), handle: noop, removeHandler: noop },
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    webContents: { getAllWebContents: () => [], fromId: () => null },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})
const events: AgentEvent[] = []
vi.mock('./fanout', () => ({ broadcast: () => undefined, catchUpFor: () => [], peerCount: () => 0 }))
vi.mock('./projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./projects')>()),
  currentProjectDir: () => S.dir,
  currentProjectId: () => 'p1',
  dirForProject: () => S.dir,
  isGeneralProject: () => false,
  harnessForProject: () => 'local',
  remoteHarnessForPath: () => null
}))

const SID = '7d1c3c1e-0000-4000-8000-00000000abcd'
const KEY = 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'
const RAW = "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it belongs to."
/** 每起一个"CLI 进程"记一笔:带没带放行变量、接的哪段、流有没有被关掉。 */
const procs: Array<{ flag: string | undefined; resume: string | undefined; closed: boolean }> = []
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { env?: NodeJS.ProcessEnv; resume?: string } }) => {
    const proc = { flag: options.env?.[KEY], resume: options.resume, closed: false }
    procs.push(proc)
    async function* run(): AsyncGenerator<unknown> {
      try {
        for await (const _ of prompt) {
          yield { type: 'system', subtype: 'init', session_id: SID, slash_commands: [], tools: [], mcp_servers: [], apiKeySource: 'none' }
          yield proc.flag === '1'
            ? { type: 'assistant', uuid: 'u1', session_id: SID, message: { model: 'claude-opus-5-6', content: [{ type: 'text', text: '接上了' }] } }
            : { type: 'assistant', uuid: 'u1', session_id: SID, error: 'invalid_request', message: { model: '<synthetic>', content: [{ type: 'text', text: RAW }] } }
          yield { type: 'result', subtype: 'success', is_error: proc.flag !== '1', session_id: SID, usage: {}, total_cost_usd: 0 }
        }
      } finally {
        proc.closed = true
      }
    }
    // Query 上其余的控制方法(supportedModels / reinitialize …)这里都用不上,一律给空回答。
    return new Proxy(run(), { get: (t, k) => (k in t ? (Reflect.get(t, k) as () => unknown).bind?.(t) ?? Reflect.get(t, k) : async () => undefined) })
  }
}))

const { createSession } = await import('./agent')
const { registerAgentHandlers } = await import('./agent-ipc')
const { setModelConfig } = await import('./model-config')
const { CH } = await import('../shared/api/channels')

const sessions = new Map<string, AgentSession>()
registerAgentHandlers({
  sessions,
  sessionProjects: new Map(),
  sessionAccounts: new Map(),
  previews: new Map(),
  butlerViews: new Map(),
  sessionKey: (tab: string) => tab,
  makeSession: (tabId: string, cwd: string, model: string | undefined, effort: string, ultracode: boolean, mode: unknown, resume: string | undefined, generalMode: boolean, projectId: string) =>
    createSession(
      { cwd, runId: tabId, model, effort, ultracode, mode, resume, generalMode, projectId } as Parameters<typeof createSession>[0],
      { onEvent: (e) => events.push(e), requestPermission: async () => ({ behavior: 'deny', message: 'test' }), requestAnswer: async () => ({ kind: 'cancel' }) },
      'local'
    ),
  ensureTeardown: () => undefined
} as unknown as IpcContext)

const inherited = process.env[KEY]
delete process.env[KEY]
afterAll(() => {
  for (const s of sessions.values()) s.end()
  if (inherited !== undefined) process.env[KEY] = inherited
  rmSync(S.dir, { recursive: true, force: true })
})

/** 发一句,等这一轮收场,返回这一轮的事件。 */
async function turn(prompt: string): Promise<AgentEvent[]> {
  const mark = events.length
  ipcOn.get(CH.agent.send)?.({ sender: { id: 1, once: () => undefined, on: () => undefined } }, 't1', prompt, { projectId: 'p1', resume: SID })
  await vi.waitFor(() => expect(events.slice(mark).some((e) => e.kind === 'busy' && !e.busy)).toBe(true), 5_000)
  await new Promise((r) => setTimeout(r, 100)) // 等收场之后还会不会再冒出别的话
  return events.slice(mark)
}
const notices = (evs: readonly AgentEvent[]): string[] => evs.flatMap((e) => (e.kind === 'notice' ? [e.text] : []))

it('拦下 ⇒ 说清楚、会话作废;打开开关再发一句 ⇒ 新进程带着放行变量接同一段', async () => {
  const blocked = await turn('换了账号')
  expect(notices(blocked)).toHaveLength(1) // 只有那一句,不再补「Claude Code 进程退出了」
  expect(notices(blocked)[0]).toMatch(/没有发出去[\s\S]*换账号后接着聊/)
  expect(blocked.filter((e) => e.kind === 'busy' && !e.busy)).toHaveLength(1)
  expect(sessions.get('t1')?.isAlive?.()).toBe(false)
  expect(procs).toEqual([{ flag: undefined, resume: SID, closed: true }]) // 老进程关掉了,不留孤儿

  setModelConfig({ crossAccountResume: true })
  const passed = await turn('再发一句')
  expect(procs).toHaveLength(2)
  expect(procs[1]).toEqual({ flag: '1', resume: SID, closed: false })
  expect(passed.some((e) => e.kind === 'assistant-text' && e.text === '接上了')).toBe(true)
  expect(notices(passed)).toEqual([])

  // 对照:没被拦的一轮收场后会话还活着,下一句进同一个进程 —— 作废只针对被拦那一种。
  await turn('第三句')
  expect(procs).toHaveLength(2)
})
