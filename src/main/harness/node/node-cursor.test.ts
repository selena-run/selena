// Cursor 在执行节点上的装配。真进程 + 真打包的那一趟在 e2e/cursor-node-probe.mjs。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CursorSessionDeps } from '../cursor/cursor-session'
import type { AgentSession, SessionConfig, SessionHandlers } from '../driver'

const state = mkdtempSync(join(tmpdir(), 'node-cursor-'))
process.env['SELENA_NODE_STATE_DIR'] = state
const spawned: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = []
const engines: Array<{ spawn: () => unknown; disposed: boolean }> = []
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  spawn: (cmd: string, args: string[], o: { env: NodeJS.ProcessEnv }) => (spawned.push({ cmd, args, env: o.env }), {})
}))
vi.mock('../cursor/cursor-engine', async (orig) => ({
  ...(await orig<typeof import('../cursor/cursor-engine')>()),
  createCursorEngine: (o: { spawn: () => unknown }) => {
    const e = { spawn: o.spawn, disposed: false, dispose: async () => void (e.disposed = true) }
    engines.push(e)
    return e
  }
}))
const made: Array<{ config: SessionConfig; deps: CursorSessionDeps }> = []
vi.mock('../cursor/cursor-session', async (orig) => ({
  ...(await orig<typeof import('../cursor/cursor-session')>()),
  createCursorSession: (config: SessionConfig, _h: SessionHandlers, deps: CursorSessionDeps) => (made.push({ config, deps }), { end: () => undefined } as unknown as AgentSession)
}))
// 历史那条路会顺带问 codex:这台机器上可能真装着,别起它。
vi.mock('./node-codex', () => ({ codexStoreReady: async () => undefined }))

const { createNodeCursorSession, disposeNodeCursor, nodeCursorStore, noteCursorLogin } = await import('./node-cursor')
const { nodeTooOld, nodeCursorSdkRoot } = await import('./node-cursor-sdk')
const { engineStatus } = await import('./engine-cli')
const { CURSOR_SDK_PACKAGE } = await import('../cursor/cursor-protocol')
const { cursorPlatformPackage } = await import('../cursor/cursor-launch')
const { CURSOR_ASK_TOOL } = await import('../cursor/cursor-ask-tool')
const { nodeCredentialTarget } = await import('../../sudo-askpass')
const { CURSOR_SUDO_GUIDE } = await import('../../agent-system-prompt')
const { nodeSessionList, nodeStoreFor, nodeUndoRewind } = await import('./node-sessions')

let cwd = ''
const cards: string[] = []
const handlers = {
  onEvent: () => undefined,
  requestPermission: async (r: { tool: string }) => (cards.push(r.tool), { behavior: 'deny' })
} as unknown as SessionHandlers
const open = (over: Partial<SessionConfig> = {}): AgentSession => createNodeCursorSession({ runId: 'r', cwd, ...over } as SessionConfig, handlers)

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'node-cursor-ws-')))
  cards.length = 0
  made.length = 0
  engines.length = 0
  spawned.length = 0
})
afterEach(async () => {
  await disposeNodeCursor()
  rmSync(cwd, { recursive: true, force: true })
})
afterAll(() => rmSync(state, { recursive: true, force: true }))

describe('装没装、登没登录', () => {
  it('没装:missing + no-cli,没有登录命令;起进程时说去哪儿装', async () => {
    expect(await engineStatus('cursor')).toMatchObject({ detect: { state: 'missing' }, login: { state: 'no-cli' }, loginCommand: null, install: null })
    open()
    expect(() => engines[0].spawn()).toThrow(/在那台机器上安装/)
    expect(spawned).toEqual([])
  })

  it('装了:宿主就是节点自己这份程序,节点的令牌不给它', () => {
    const root = nodeCursorSdkRoot()
    for (const p of [CURSOR_SDK_PACKAGE, cursorPlatformPackage()]) {
      mkdirSync(join(root, 'node_modules', p), { recursive: true })
      writeFileSync(join(root, 'node_modules', p, 'package.json'), '{"version":"1"}')
    }
    vi.stubEnv('SELENA_NODE_TOKEN', 'secret')
    open()
    engines[0].spawn()
    expect(spawned[0].cmd).toBe(process.execPath)
    expect(spawned[0].args.slice(1)).toEqual(['cursor-host', 'serve', '--sdk', root])
    expect(spawned[0].env['SELENA_NODE_TOKEN']).toBeUndefined()
    vi.unstubAllEnvs()
    rmSync(join(state, 'cursor', 'sdk'), { recursive: true, force: true })
  })

  it.each([
    ['20.19.0', true],
    ['22.12.9', true],
    ['22.13.0', false],
    ['24.0.0', false]
  ])('node %s 太旧 = %s', (v, old) => {
    expect(nodeTooOld(v) !== null).toBe(old)
  })

  it('刚登上才换进程;没问出来的不算', () => {
    noteCursorLogin('in')
    open()
    noteCursorLogin('unknown')
    noteCursorLogin('in')
    expect(engines[0].disposed).toBe(false)
    noteCursorLogin('out')
    noteCursorLogin('in')
    expect(engines[0].disposed).toBe(true)
  })
})

describe('一段会话', () => {
  it('提问工具不弹批准卡,别的照常走审批', async () => {
    open()
    const decide = (tool: string, input: Record<string, unknown> = {}) =>
      made[0].deps.broker.decide({ tool, input, mode: 'manual', signal: new AbortController().signal })
    expect(await decide(CURSOR_ASK_TOOL)).toMatchObject({ behavior: 'allow' })
    expect(cards).toEqual([])
    expect(await decide('Bash', { command: 'make' })).toMatchObject({ behavior: 'deny' })
    expect(cards).toEqual(['Bash'])
  })

  it('工具开关、子代理、命令按 create 送来的那份', () => {
    open({
      toolPolicy: { disallowedTools: ['WebSearch'] },
      commands: [{ slug: 'ship', body: '发版' }],
      agents: { rev: { description: '评审', prompt: '看' } }
    } as unknown as Partial<SessionConfig>)
    expect(made[0].deps.disallowedTools).toEqual(expect.arrayContaining(['webSearch', 'task', 'askQuestion']))
    expect(made[0].deps.commands).toEqual([{ slug: 'ship', body: '发版' }])
    open({ agents: { rev: { description: '评审', prompt: '看' } } } as unknown as Partial<SessionConfig>)
    expect(made[1].deps.agents).toHaveProperty('rev')
  })
})

describe('API key 账号和 sudo', () => {
  it('★ 带了 key 账号就用那份 key;缺 key 报错,不悄悄换成 VM 自己的登录;没带账号用 VM 的登录', () => {
    open({ gatewayAccount: { token: 'key-1' } } as unknown as Partial<SessionConfig>)
    expect(made[0].deps.apiKey).toBe('key-1')
    expect(() => open({ gatewayAccount: {} } as unknown as Partial<SessionConfig>)).toThrow(/还没填 API key/)
    open()
    expect(made.at(-1)!.deps.apiKey).toBeUndefined()
  })

  it('★ sudo:问的是这台机器的密码;值都在 mac 上,这里没有密钥可给', async () => {
    const asked: Array<Record<string, unknown>> = []
    const h = { ...handlers, requestAskpassPassword: async (r: Record<string, unknown>) => (asked.push(r), 'pw') } as unknown as SessionHandlers
    createNodeCursorSession({ runId: 'r', cwd } as SessionConfig, h)
    const { secrets, systemAppend } = made[0].deps
    expect(await secrets!.sudoPassword!('sudo ls', 1, 3, new AbortController().signal)).toBe('pw')
    expect(asked[0]).toMatchObject({ runId: 'r', kind: 'sudo', commandPreview: 'sudo ls', target: nodeCredentialTarget() })
    expect(secrets!.vault.get('r', 'TOK')).toBeUndefined()
    expect(systemAppend).toContain(CURSOR_SUDO_GUIDE)
    expect(systemAppend).not.toContain('request_secret')
  })

  it('控制面接不了密码卡:不接 sudo,也不提', () => {
    open()
    expect(made[0].deps.secrets).toBeUndefined()
    expect(made[0].deps.systemAppend).not.toContain(CURSOR_SUDO_GUIDE)
  })
})

describe('会话记录', () => {
  const id = 'agent-0123456789abcdef'

  it('★ 没起过进程也查得到历史;别的项目问不到这一段', async () => {
    nodeCursorStore().record(id, cwd).noteUser('你好')
    expect((await nodeSessionList(cwd, 10)).map((s) => s.sessionId)).toContain(id)
    expect((await nodeStoreFor(cwd, id))?.runtime).toBe('cursor')
    expect(await nodeStoreFor('/elsewhere', id)).toBeNull()
    expect(existsSync(join(state, 'cursor', 'store', id))).toBe(true)
    expect(engines).toEqual([])
  })

  it('★ 不认得的撤销凭据回 undoGone,不把别家的截住', async () => {
    expect(await nodeUndoRewind(cwd, id, 'undo:0000000', true)).toMatchObject({ canRewind: false, undoGone: true })
  })
})
