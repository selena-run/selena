import { describe, it, expect, vi } from 'vitest'
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'
import type { CodexSessionDeps } from './harness/codex/codex-session'
import type { Harness } from '../shared/harness'

// 秘书的 Codex 会话装配(butler-codex.ts):每句盖前缀、判定走 decideButlerTool(现读权限)、
// 系统提示 / 工具 / 模型槽位 / 线程登记都接上。会话本体桩掉,只看装配。

vi.mock('electron', () => ({ app: { getPath: (n: string) => (n === 'home' ? '/home/u' : '/ud') } }))
let perms = { level: 'full' }
vi.mock('./butler', () => ({ getPermissions: () => perms }))
const decided: Array<[string, unknown, unknown]> = []
vi.mock('./butler-permissions', () => ({
  decideButlerTool: (tool: string, input: unknown, p: unknown) => {
    decided.push([tool, input, p])
    return { allow: false, message: `拒 ${tool}` }
  }
}))
vi.mock('./butler-session', () => ({
  buildButlerSystemAppend: (dirs: { work: string; home: string }) => `PROMPT work=${dirs.work} home=${dirs.home}`,
  butlerTurnText: (t: string) => (t ? `[此刻]\n${t}` : '[此刻]')
}))
vi.mock('./model-config', () => ({ backgroundTargetFor: () => ({ runtime: 'claude-code', accountId: '', pinned: false }) }))
const { noteCodexThread, butlerMcp } = vi.hoisted(() => ({ noteCodexThread: (): void => undefined, butlerMcp: { opener: 'butler' } }))
vi.mock('./harness/codex-local', () => ({
  codexEngineModels: async () => [],
  codexEngineFor: (h: Harness) => ({ engineOf: h.id }),
  codexOneShotModel: (_h: Harness, slot: string) => (slot === 'butler' ? 'm-butler' : undefined),
  codexOwnsThread: () => false,
  codexHarnessForThreads: () => undefined,
  noteCodexThread
}))
const mcpCwds: unknown[] = []
let wantedUser: string[] = []
vi.mock('./harness/local-session-mcp', () => ({
  butlerSessionMcp: (cwd?: string) => {
    mcpCwds.push(cwd)
    return butlerMcp
  },
  butlerWantedUserMcp: () => wantedUser
}))
/** 会话桩的 MCP 控制:状态表由用例改,reload 记下来。 */
let liveList: Array<{ key: string; label: string; status: string; error: string | null; user: boolean }> = []
const reloads: string[][] = []
const ended: string[] = []
const made: Array<{ config: SessionConfig; deps: CodexSessionDeps; sent: Array<[string, unknown]> }> = []
vi.mock('./harness/codex/codex-session', () => ({
  createCodexSession: (config: SessionConfig, _h: SessionHandlers, deps: CodexSessionDeps): Partial<AgentSession> => {
    const rec = { config, deps, sent: [] as Array<[string, unknown]> }
    made.push(rec)
    return {
      send: (p: string, imgs?: unknown) => void rec.sent.push([p, imgs]),
      sessionId: () => 'T1',
      isAlive: () => true,
      end: () => void ended.push(config.runId),
      mcpControl: { status: () => liveList, reload: async (keys: string[]) => void reloads.push(keys) }
    } as Partial<AgentSession>
  }
}))

import { butlerSessionBuilder, codexButlerMcpControl } from './butler-codex'
import { butlerMcpControl, registerButlerMcpControl } from './butler-live'

const harness = { id: 'cx', name: 'cx', runtime: 'codex', location: 'local' } as Harness
const handlers = {} as SessionHandlers

describe('butler-codex 装配', () => {
  it('Claude ⇒ 不给 build(createButlerSession 用它自己的默认)', () => {
    expect(butlerSessionBuilder({ runtime: 'claude-code', key: 'claude' })).toBeUndefined()
  })

  const build = butlerSessionBuilder({ runtime: 'codex', key: 'codex:cx', harness })!
  const s = build({ cwd: '/ud', runId: 'butler', resume: 'T0' }, handlers)
  const rec = made[0]!

  it('会话配置:cwd / resume 原样,模型取账号的「秘书」槽位', () => {
    expect(rec.config).toEqual({ cwd: '/ud', runId: 'butler', resume: 'T0', model: 'm-butler' })
  })

  it('系统提示 = 秘书那份(工作目录 = 会话 cwd,家目录现取);工具 = 秘书那份 bridge;线程登记进会话记录', () => {
    expect(rec.deps.developerInstructions).toBe('PROMPT work=/ud home=/home/u')
    expect(rec.deps.mcp).toBe(butlerMcp)
    // 用户自配的 stdio server 在秘书的工作目录里起(同 Claude 那条)。
    expect(mcpCwds).toEqual(['/ud'])
    expect(rec.deps.onThread).toBe(noteCodexThread)
    expect(rec.deps.engine).toEqual({ engineOf: 'cx' })
    expect(rec.deps.checkpoints).toBeUndefined()
  })

  it('判定走 decideButlerTool,权限每次现读(改档位对开着的会话立即生效)', async () => {
    const sig = new AbortController().signal
    const r1 = await rec.deps.broker.decide({ tool: 'Bash', input: { command: 'ls' }, mode: 'edit', signal: sig })
    perms = { level: 'readonly' }
    await rec.deps.broker.decide({ tool: 'Write', input: {}, mode: 'edit', signal: sig })
    expect(r1).toMatchObject({ behavior: 'deny', message: '拒 Bash' })
    expect(decided).toEqual([
      ['Bash', { command: 'ls' }, { level: 'full' }],
      ['Write', {}, { level: 'readonly' }]
    ])
  })

  it('每句前面盖前缀;只有图时只有前缀;其余方法原样透传', () => {
    const img = [{ mediaType: 'image/png', dataBase64: 'AA' }]
    s.send('  你好 ', undefined)
    s.send('', img)
    expect(rec.sent).toEqual([
      ['[此刻]\n你好', undefined],
      ['[此刻]', img]
    ])
    expect(s.sessionId()).toBe('T1')
  })
})

describe('秘书 Codex 会话的 reconnect_tools 把手(B10)', () => {
  it('建会话就登记;end() 注销自己那份,旧会话晚到的 end() 不清新会话的把手', () => {
    const build = butlerSessionBuilder({ runtime: 'codex', key: 'codex:cx', harness })!
    const a = build({ cwd: '/ud', runId: 'A' }, handlers)
    const ctlA = butlerMcpControl()
    expect(ctlA).not.toBeNull()
    const b = build({ cwd: '/ud', runId: 'B' }, handlers)
    const ctlB = butlerMcpControl()
    expect(ctlB).not.toBe(ctlA)
    a.end()
    expect(butlerMcpControl()).toBe(ctlB)
    b.end()
    expect(butlerMcpControl()).toBeNull()
    expect(ended).toEqual(['A', 'B'])
    registerButlerMcpControl(null)
  })

  it('状态:ready → connected(reconnect_tools 只认这个),starting / 还没报 → pending,failed 带原因;不报工具数', async () => {
    liveList = [
      { key: 'selena', label: '助理', status: 'ready', error: null, user: false },
      { key: 'cc:echo', label: 'echo(本机 CC)', status: 'failed', error: 'boom', user: true },
      { key: 'mcp-1', label: 'pg', status: 'starting', error: null, user: true },
      { key: 'mcp-2', label: 'mcp-2', status: 'unknown', error: null, user: true }
    ]
    const ctl = codexButlerMcpControl({ status: () => liveList, reload: async (k) => void reloads.push(k) }, () => [])
    expect(await ctl.status()).toEqual([
      { id: 'selena', label: '助理', status: 'connected' },
      { id: 'cc:echo', label: 'echo(本机 CC)', status: 'failed', error: 'boom' },
      { id: 'mcp-1', label: 'pg', status: 'pending' },
      { id: 'mcp-2', label: 'mcp-2', status: 'pending' }
    ])
    reloads.length = 0
    await ctl.reconnect('cc:echo')
    expect(reloads).toEqual([['cc:echo']])
  })

  it('addMissing:开对话时没挂上的那几台如实报「要新开一段」,一台都不假装补进来', async () => {
    liveList = [{ key: 'cc:echo', label: 'echo', status: 'ready', error: null, user: true }]
    wantedUser = ['cc:echo', 'mcp-new']
    const ctl = codexButlerMcpControl({ status: () => liveList, reload: async () => undefined }, () => wantedUser)
    const r = await ctl.addMissing()
    expect(r.added).toEqual([])
    expect(Object.keys(r.errors)).toEqual(['mcp-new'])
    expect(r.errors['mcp-new']).toContain('新开一段助理对话')
  })
})
