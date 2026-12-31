// 秘书的 Cursor 会话装配:每句盖前缀、权限现读、不来问的工具开会话时就拿走。会话本体桩掉。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Harness } from '../shared/harness'
import type { AgentSession, SessionConfig, SessionHandlers } from './harness/driver'
import type { CursorSessionDeps } from './harness/cursor/cursor-session'

vi.mock('electron', () => ({ app: { getPath: (n: string) => (n === 'home' ? '/home/u' : '/ud') } }))
let denied: string[] = []
vi.mock('./butler', () => ({ getPermissions: () => denied }))
vi.mock('./butler-permissions', () => ({
  decideButlerTool: (tool: string, _i: unknown, p: string[]) => (p.includes(tool) ? { allow: false, message: `拒 ${tool}` } : { allow: true })
}))
vi.mock('./butler-session', () => ({
  buildButlerSystemAppend: (d: { work: string; home: string }) => `PROMPT ${d.work} ${d.home}`,
  butlerTurnText: (t: string) => (t ? `[此刻]\n${t}` : '[此刻]')
}))
let slot: string | undefined
let key: string | undefined
vi.mock('./harness/cursor-local', () => ({ cursorEngine: () => 'ENGINE', cursorRecord: () => 'REC', cursorSlotModel: () => slot, cursorKeyOf: () => key }))
vi.mock('./harness/local-session-mcp', () => ({ butlerSessionMcp: (cwd: string) => ({ cwd }) }))
const made: Array<{ config: SessionConfig; deps: CursorSessionDeps; sent: unknown[][] }> = []
vi.mock('./harness/cursor/cursor-session', () => ({
  createCursorSession: (config: SessionConfig, _h: SessionHandlers, deps: CursorSessionDeps): Partial<AgentSession> => {
    const rec = { config, deps, sent: [] as unknown[][] }
    made.push(rec)
    return { send: (...a: unknown[]) => void rec.sent.push(a), sessionId: () => 'A1' }
  }
}))

import { createButlerCursorSession } from './butler-cursor'
import { butlerMcpControl, registerButlerMcpControl } from './butler-live'

const config: SessionConfig = { cwd: '/ud', runId: 'butler', resume: 'A0' }
const open = () => createButlerCursorSession({ id: 'cu' } as Harness, config, {} as SessionHandlers)

beforeEach(() => {
  made.length = 0
  denied = []
  slot = undefined
  key = undefined
})

describe('秘书的 Grok Build 会话', () => {
  it('系统提示、MCP、会话配置接上;不读用户 / 项目的 Grok Build 配置', () => {
    open()
    expect(made[0].config).toEqual(config)
    expect(made[0].deps).toMatchObject({ engine: 'ENGINE', systemAppend: 'PROMPT /ud /home/u', mcp: { cwd: '/ud' }, settings: { sources: [] } })
  })

  it('API key 账号:key 和「秘书」那格写的模型都带上;官方登录两样都没有', () => {
    open()
    expect('apiKey' in made[0].deps).toBe(false)
    slot = 'composer-9'
    key = 'k1'
    open()
    expect(made[1].deps.apiKey).toBe('k1')
    expect(made[1].config.model).toBe('composer-9')
  })

  it('每句盖前缀,图片跟着走,其余方法透传', () => {
    const s = open()
    const img = [{ mediaType: 'image/png', dataBase64: 'AA' }]
    s.send(' 你好 ', undefined)
    s.send('', img)
    expect(made[0].sent).toEqual([
      ['[此刻]\n你好', undefined],
      ['[此刻]', img]
    ])
    expect(s.sessionId()).toBe('A1')
  })

  it('来问的工具每次现读权限', async () => {
    open()
    const ask = () => made[0].deps.broker.decide({ tool: 'Bash', input: { command: 'ls' }, mode: 'edit', signal: new AbortController().signal })
    expect(await ask()).toMatchObject({ behavior: 'allow' })
    denied = ['Bash']
    expect(await ask()).toMatchObject({ behavior: 'deny', message: '拒 Bash' })
  })

  it('不来问的工具:开会话时不准的就拿走', () => {
    denied = ['WebSearch', 'WebFetch']
    open()
    expect(made[0].deps.disallowedTools).toEqual(expect.arrayContaining(['askQuestion', 'webSearch', 'webFetch', 'task']))
    expect(made[0].deps.disallowedTools).not.toContain('read')
  })

  it('上一段会话留下的 reconnect_tools 把手清掉', () => {
    registerButlerMcpControl({} as Parameters<typeof registerButlerMcpControl>[0])
    open()
    expect(butlerMcpControl()).toBeNull()
  })
})
