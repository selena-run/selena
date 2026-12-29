// 本机 agent.ts 的 canUseTool 绑定(P1a-2,2026-12-22)。
//
// 判定顺序本身由 approval-broker.test.ts 逐步钉死;这份只测 **agent.ts 自己那几根线**接得对不对 ——
// 配置(request_secret 快放、集成只读开)、注入(审计带 runId、名单现读、始终允许表按引擎分格、
// 永久允许写设置、AskUserQuestion 走 requestAnswer)、以及留在 driver 里的两件事
// (ExitPlanMode 跟档位、裸 sudo 挂 askpass)**只在人点了 `allow` 时做** —— 节点那份四种 allow 都做,
// 这是两边原有的漂移,迁移时刻意保留。
//
// SDK 的 query() 被桩掉:createSession 一调它就把 options 抓下来,迭代器永远不出消息。不起 CLI、不联网。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PermissionDecision, PermissionRequest } from '../shared/agent'
import type { SessionHandlers } from './harness/driver'

const S = vi.hoisted(() => ({
  userData: '',
  options: null as null | { canUseTool: (tool: string, input: Record<string, unknown>, o: { signal: AbortSignal }) => Promise<unknown> },
  perms: { allow: [] as string[], deny: [] as string[] },
  audits: [] as Array<Record<string, unknown>>,
  persisted: [] as string[][],
  tabOptions: [] as Array<Record<string, unknown>>
}))

vi.mock('electron', () => {
  const noop = (): void => undefined
  return {
    app: {
      getPath: () => S.userData,
      getAppPath: () => S.userData,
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
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: (args: { options: typeof S.options }) => {
    S.options = args.options
    const never = new Promise<IteratorResult<never>>(() => undefined)
    return {
      [Symbol.asyncIterator]: () => ({ next: () => never, return: async () => ({ done: true, value: undefined }) }),
      next: () => never,
      return: async () => ({ done: true, value: undefined }),
      interrupt: async () => undefined,
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
      close: () => undefined
    }
  }
}))
vi.mock('./model-config', async (orig) => ({
  ...(await orig<typeof import('./model-config')>()),
  getAgentPermissions: () => S.perms,
  addAgentAllowRules: (rules: string[]) => {
    S.persisted.push([...rules])
    return S.perms
  }
}))
vi.mock('./audit', async (orig) => ({
  ...(await orig<typeof import('./audit')>()),
  appendAudit: (e: Record<string, unknown>) => void S.audits.push(e)
}))
vi.mock('./phone-tab-options', async (orig) => ({
  ...(await orig<typeof import('./phone-tab-options')>()),
  noteRemoteTabOptions: (p: Record<string, unknown>) => void S.tabOptions.push(p)
}))

S.userData = mkdtempSync(join(tmpdir(), 'g-cut-'))
const { createSession } = await import('./agent')
const { __resetAlwaysAllowedForTest } = await import('./always-allowed')

const CWD = '/proj'
type Card = PermissionRequest

function open(opts: { harnessId?: string; answers?: PermissionDecision[]; mode?: 'edit' | 'plan'; askpass?: boolean } = {}) {
  const cards: Card[] = []
  const answers = [...(opts.answers ?? [])]
  const asked: unknown[] = []
  const handlers: SessionHandlers = {
    onEvent: () => undefined,
    requestPermission: async (req) => {
      cards.push(req)
      return answers.shift() ?? { behavior: 'allow' }
    },
    requestAnswer: async (q) => {
      asked.push(q)
      return { kind: 'answer', answers: { 选哪个: 'A' } }
    },
    ...(opts.askpass ? { requestAskpassPassword: async () => null } : {})
  }
  S.options = null
  const session = createSession({ cwd: CWD, runId: 'run-1', mode: opts.mode ?? 'edit', projectId: 'p1' } as never, handlers, opts.harnessId ?? 'local')
  const canUseTool = S.options!.canUseTool
  const run = (tool: string, input: Record<string, unknown>) =>
    canUseTool(tool, input, { signal: new AbortController().signal }) as Promise<{ behavior: string; message?: string; updatedInput?: Record<string, unknown> }>
  return { session, run, cards, asked }
}

const write = { file_path: '/proj/a.ts', content: 'x' }

beforeEach(() => {
  S.perms = { allow: [], deny: [] }
  S.audits = []
  S.persisted = []
  S.tabOptions = []
  __resetAlwaysAllowedForTest()
})
afterEach(() => undefined)

describe('本机 canUseTool 绑定到 ApprovalBroker', () => {
  it('永不允许:拒、不弹卡、审计带 runId', async () => {
    S.perms = { allow: [], deny: ['Write'] }
    const t = open()
    expect(await t.run('Write', write)).toMatchObject({ behavior: 'deny' })
    expect(t.cards).toHaveLength(0)
    expect(S.audits).toEqual([expect.objectContaining({ runId: 'run-1', tool: 'Write', decision: 'deny-list' })])
    t.session.end()
  })

  it('request_secret 是本机的额外快放', async () => {
    const t = open()
    expect(await t.run('mcp__selena__request_secret', {})).toMatchObject({ behavior: 'allow' })
    expect(t.cards).toHaveLength(0)
    t.session.end()
  })

  it('AskUserQuestion 走 requestAnswer,答案塞回 updatedInput', async () => {
    const t = open()
    const r = await t.run('AskUserQuestion', { questions: [{ question: '选哪个', header: 'h', options: [{ label: 'A' }, { label: 'B' }] }] })
    expect(r).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 选哪个: 'A' } } })
    expect(t.asked).toHaveLength(1)
    expect(t.cards).toHaveLength(0)
    t.session.end()
  })

  it('卡片带 runId 和 perm 型 requestId,不带 allowKey(本机不需要控制面替它记)', async () => {
    const t = open({ answers: [{ behavior: 'deny' }] })
    await t.run('Write', write)
    expect(t.cards[0]).toMatchObject({ runId: 'run-1', tool: 'Write', allowAlways: true })
    expect(t.cards[0].requestId).toMatch(/^run-1:perm:1:/)
    expect('allowKey' in t.cards[0]).toBe(false)
    t.session.end()
  })

  it('本次运行始终允许:同一引擎跨会话生效,换个引擎照样问', async () => {
    const a = open({ answers: [{ behavior: 'allow-always' }] })
    await a.run('Write', write)
    const b = open()
    await b.run('Write', write)
    expect(b.cards).toHaveLength(0)
    const c = open({ harnessId: 'local-deepseek', answers: [{ behavior: 'deny' }] })
    await c.run('Write', write)
    expect(c.cards).toHaveLength(1)
    for (const t of [a, b, c]) t.session.end()
  })

  it('永久允许写进设置', async () => {
    const t = open({ answers: [{ behavior: 'allow-persist' }] })
    await t.run('WebSearch', { query: 'x' })
    expect(S.persisted).toEqual([['WebSearch']])
    t.session.end()
  })

  it('ExitPlanMode:点「允许」才跟档位;点「允许所有」不跟(本机原有口径)', async () => {
    const a = open({ mode: 'plan', answers: [{ behavior: 'allow' }] })
    await a.run('ExitPlanMode', { plan: 'p' })
    expect(S.tabOptions).toEqual([{ id: 'run-1', mode: 'edit' }])
    S.tabOptions = []
    const b = open({ mode: 'plan', answers: [{ behavior: 'allow-all' }] })
    await b.run('ExitPlanMode', { plan: 'p' })
    expect(S.tabOptions).toEqual([])
    a.session.end()
    b.session.end()
  })

  it('裸 sudo:点「允许」挂 askpass(命令被改写),点「允许所有」原样放(本机原有口径)', async () => {
    const a = open({ askpass: true, answers: [{ behavior: 'allow' }] })
    const ra = await a.run('Bash', { command: 'sudo ls' })
    expect(ra.behavior).toBe('allow')
    expect(ra.updatedInput?.['command']).not.toBe('sudo ls')
    const b = open({ askpass: true, answers: [{ behavior: 'allow-all' }] })
    const rb = await b.run('Bash', { command: 'sudo ls' })
    expect(rb).toMatchObject({ behavior: 'allow', updatedInput: { command: 'sudo ls' } })
    a.session.end()
    b.session.end()
  })
})

process.on('exit', () => rmSync(S.userData, { recursive: true, force: true }))
