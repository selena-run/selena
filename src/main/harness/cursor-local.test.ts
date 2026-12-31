// 本机 Cursor 的装配:共用一个进程、按 shell 换新、会话记录登记、没装时的说法。不起真进程。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Harness } from '../../shared/harness'
import type { CursorSessionSecrets } from './cursor/cursor-secrets'
import type { ApprovalBroker } from '../approval-broker'
import type { SessionConfig, SessionHandlers } from './driver'

let records: Harness[] = []
let shell: string | null = '/bin/zsh'
let userData = ''
const made: Array<{ n: number; opts: { spawn: () => unknown }; disposed: boolean }> = []
const spawned: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = []
let hostOut = ''

vi.mock('electron', () => ({ app: { getVersion: () => 't', isPackaged: true, getAppPath: () => '/app', getPath: () => userData } }))
vi.mock('../harness-store', () => ({ listHarnessRecords: () => records, harnessRecord: (id?: string) => records.find((h) => h.id === id) }))
const audits: Array<Record<string, unknown>> = []
vi.mock('../audit', async (orig) => ({ ...(await orig<typeof import('../audit')>()), appendAudit: (e: Record<string, unknown>) => void audits.push(e) }))
vi.mock('../agent-shell', () => ({ resolvedAgentShell: () => shell }))
vi.mock('../shell-env', () => ({ cachedShellEnv: () => ({ PATH: '/brew/bin', SHELL: '/bin/fish' }) }))
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  spawn: (cmd: string, args: string[], o: { env: NodeJS.ProcessEnv }) => (spawned.push({ cmd, args, env: o.env }), {}),
  execFile: (cmd: string, args: string[], o: { env: NodeJS.ProcessEnv }, cb: (e: Error | null, out: string, err: string) => void) => {
    spawned.push({ cmd, args, env: o.env })
    cb(null, hostOut, '')
  }
}))
vi.mock('./cursor/cursor-engine', async (orig) => ({
  ...(await orig<typeof import('./cursor/cursor-engine')>()),
  createCursorEngine: (opts: { spawn: () => unknown }) => {
    const e = { n: made.length + 1, opts, disposed: false, dispose: async () => void (e.disposed = true) }
    made.push(e)
    return e
  }
}))
const opened: Array<{ broker: ApprovalBroker }> = []
vi.mock('./cursor/cursor-session', async (orig) => ({
  ...(await orig<typeof import('./cursor/cursor-session')>()),
  createCursorSession: (_c: unknown, _h: unknown, deps: { broker: ApprovalBroker }) => (opened.push(deps), {})
}))

const m = await import('./cursor-local')
const { CURSOR_SDK_PACKAGE, CURSOR_SDK_VERSION } = await import('./cursor/cursor-protocol')
const { cursorPlatformPackage } = await import('./cursor/cursor-launch')
const { localCredentialTarget } = await import('../sudo-askpass')
const { extraStores, extraStoreOwning, __resetLocalSessionStoresForTest } = await import('../session-store')

const cursor = (id: string, over: Partial<Harness> = {}): Harness => ({ id, name: id, runtime: 'cursor', location: 'local', ...over }) as Harness
const sdk = (): string => join(userData, 'cursor', 'sdk', CURSOR_SDK_VERSION)
function installSdk(): void {
  for (const p of [CURSOR_SDK_PACKAGE, cursorPlatformPackage()]) {
    mkdirSync(join(sdk(), 'node_modules', p), { recursive: true })
    writeFileSync(join(sdk(), 'node_modules', p, 'package.json'), JSON.stringify({ version: CURSOR_SDK_VERSION }))
  }
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'cursor-local-'))
  shell = '/bin/zsh'
  made.length = 0
  audits.length = 0
  spawned.length = 0
  hostOut = ''
})
afterEach(() => {
  records = []
  m.disposeCursorEngine()
  __resetLocalSessionStoresForTest()
  rmSync(userData, { recursive: true, force: true })
})

describe('进程', () => {
  it('所有节点共用一个;换了 agent shell 才给之后的会话另起,旧的留给老会话', () => {
    const a = m.cursorEngine()
    expect(m.cursorEngine()).toBe(a)
    shell = '/bin/bash'
    expect(m.cursorEngine()).not.toBe(a)
    expect(made.map((e) => e.disposed)).toEqual([false, false])
  })

  it('没装 SDK:起进程时说去哪儿装;装了:用 Electron 自带的 node 跑宿主,SHELL 是设置里那个', () => {
    m.cursorEngine()
    expect(() => made[0].opts.spawn()).toThrow(/安装/)
    expect(spawned).toEqual([])
    installSdk()
    made[0].opts.spawn()
    expect(spawned[0]).toMatchObject({ cmd: process.execPath, args: ['/app/out/main/cursor-host.js', 'serve', '--sdk', sdk()] })
    expect(spawned[0].env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1', SHELL: '/bin/zsh', PATH: '/brew/bin' })
  })

  it('改节点记录不杀进程;最后一条本机记录没了,新旧进程都收', () => {
    records = [cursor('a'), cursor('b')]
    m.cursorEngine()
    shell = '/bin/bash'
    m.cursorEngine()
    records = [cursor('b')]
    m.disposeCursorEngine()
    expect(made.some((e) => e.disposed)).toBe(false)
    records = [cursor('r', { location: 'remote' })]
    m.disposeCursorEngine()
    expect(made.every((e) => e.disposed)).toBe(true)
  })

  it('刚登上:换掉没登录时起的进程', () => {
    const a = m.cursorEngine()
    m.recycleCursorLogin()
    expect(made[0].disposed).toBe(true)
    expect(m.cursorEngine()).not.toBe(a)
  })
})

describe('检测和登录', () => {
  it('没装:检测是 missing,登录是 no-cli,没有登录命令,一个进程都不起', async () => {
    expect((await m.detectCursorLocal()).state).toBe('missing')
    expect((await m.cursorLoginLocal()).state).toBe('no-cli')
    expect(m.cursorLoginCommand()).toBeNull()
    expect(spawned).toEqual([])
  })

  it('装了:登录状态问宿主,登录命令在终端里能直接跑', async () => {
    installSdk()
    hostOut = '{"status":"logged-out"}\n'
    expect(await m.cursorLoginLocal()).toEqual({ state: 'out' })
    expect(spawned[0].args.slice(1)).toEqual(['status', '--sdk', sdk()])
    expect(m.cursorLoginCommand()).toEqual(['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', process.execPath, '/app/out/main/cursor-host.js', 'login', '--sdk', sdk()])
  })
})

describe('会话记录', () => {
  it('有本机记录才登记,重复同步不重复登记,删光了撤掉', () => {
    m.syncCursorStore()
    expect(extraStores()).toEqual([])
    records = [cursor('a')]
    m.syncCursorStore()
    m.syncCursorStore()
    expect(extraStores().map((s) => s.runtime)).toEqual(['cursor'])
    records = []
    m.disposeCursorEngine()
    expect(extraStores()).toEqual([])
  })

  it('只有执行节点上的 Grok Build:本机不登记', () => {
    records = [cursor('r', { location: 'remote' })]
    m.syncCursorStore()
    expect(extraStores()).toEqual([])
    expect(m.cursorHarnessForThreads()).toBeUndefined()
  })

  it('不认识的会话不认领;老对话优先用默认的那台', () => {
    records = [cursor('a'), cursor('b', { isDefault: true })]
    m.syncCursorStore()
    expect(m.cursorOwnsThread('nope')).toBe(false)
    expect(extraStoreOwning('/w', 'nope')).toBeUndefined()
    expect(m.cursorHarnessForThreads()?.id).toBe('b')
  })
})

describe('审批', () => {
  it('提问工具直接放行(运维闸不认识那台 server,会拒),别的照常走卡片', async () => {
    records = [cursor('a')]
    const cards: string[] = []
    const handlers = { requestPermission: async (r: { tool: string }) => (cards.push(r.tool), { behavior: 'deny' }) } as unknown as SessionHandlers
    m.buildCursorLocalDriver(records[0]).createSession({ runId: 'r', cwd: userData } as SessionConfig, handlers)
    const { broker } = opened.at(-1) as { broker: ApprovalBroker }
    const decide = (tool: string) => broker.decide({ tool, input: { command: 'make' }, mode: 'manual', signal: new AbortController().signal })
    expect(await decide('mcp__selena_ask__ask_user')).toMatchObject({ behavior: 'allow' })
    expect(cards).toEqual([])
    expect(await decide('Bash')).toMatchObject({ behavior: 'deny' })
    expect(cards).toEqual(['Bash'])
  })
})

describe('密钥和 sudo', () => {
  type Deps = { secrets?: CursorSessionSecrets; systemAppend?: string; broker: ApprovalBroker }
  const openWith = (over: Record<string, unknown>): Deps => {
    records = [cursor('a')]
    m.buildCursorLocalDriver(records[0]).createSession({ runId: 'r', cwd: userData } as SessionConfig, { requestPermission: async () => ({ behavior: 'deny' }), ...over } as unknown as SessionHandlers)
    return opened.at(-1) as Deps
  }

  it('★ 密码卡问的是这台 mac;审计只记给没给,不记密码', async () => {
    const asked: Array<Record<string, unknown>> = []
    let answer: string | null = 'hunter2'
    const d = openWith({ requestAskpassPassword: async (r: Record<string, unknown>) => (asked.push(r), answer) })
    const signal = new AbortController().signal
    expect(await d.secrets!.sudoPassword!('sudo ls', 1, 3, signal)).toBe('hunter2')
    answer = null
    expect(await d.secrets!.sudoPassword!('sudo ls', 2, 3, signal)).toBeNull()
    expect(asked[0]).toMatchObject({ runId: 'r', kind: 'sudo', commandPreview: 'sudo ls', attempt: 1, target: localCredentialTarget() })
    expect(audits.map((a) => a['decision'])).toEqual(['askpass-success', 'askpass-cancelled'])
    expect(JSON.stringify(audits)).not.toContain('hunter2')
  })

  it('提示词讲的是 Grok Build 那一版;要密钥的工具自己会弹卡,不再过一张批准卡', async () => {
    const d = openWith({ requestAskpassPassword: async () => null })
    expect(d.systemAppend).toContain('request_secret')
    expect(d.systemAppend).toContain('不要**用读文件、搜索工具去看')
    expect(d.systemAppend).not.toContain('apply_patch')
    const ask = { tool: 'mcp__selena__request_secret', input: {}, mode: 'manual', signal: new AbortController().signal } as const
    expect(await d.broker.decide(ask)).toMatchObject({ behavior: 'allow' })
  })

  it('没有密码卡可弹:不接,也不提', () => {
    const d = openWith({})
    expect(d.secrets).toBeUndefined()
    expect(d.systemAppend).not.toContain('request_secret')
  })
})
