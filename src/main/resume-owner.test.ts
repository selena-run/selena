// 要续接的对话是哪个引擎写的:认得出别家的 ⇒ 开新会话并说明;认不出 ⇒ 照样去续。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../shared/agent'
import type { HarnessRuntime } from '../shared/harness'
import { settleResume, startedByOtherLogin } from './resume-owner'
import { __resetLocalSessionStoresForTest, registerLocalSessionStore, type LocalSessionStore } from './session-store'
import { transcriptDirFor } from './transcript-dir'

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111'
const CODEX_ID = '22222222-2222-7222-8222-222222222222'

let root: string
let cwd: string
let env: NodeJS.ProcessEnv
let said: AgentEvent[]

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'resume-owner-')))
  cwd = join(root, 'work')
  mkdirSync(cwd)
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'))
  env = { CODEX_HOME: join(root, 'codex') }
  said = []
})
afterEach(() => {
  __resetLocalSessionStoresForTest()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function claudeSession(dir: string): void {
  const d = transcriptDirFor(dir)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${CLAUDE_ID}.jsonl`), '')
}
function codexSession(top = 'sessions/2026/12/23'): void {
  const d = join(root, 'codex', top)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `rollout-2026-12-23T10-00-00-${CODEX_ID}.jsonl`), '')
}
const settle = (resume: string | undefined, runtime: HarnessRuntime, dir = cwd): string | undefined =>
  settleResume({ cwd: dir, runId: 't', resume }, runtime, env, (e) => said.push(e))

describe('settleResume', () => {
  it('同一个引擎写的:原样去续,不多话', () => {
    claudeSession(cwd)
    codexSession()
    expect(settle(CLAUDE_ID, 'claude-code')).toBe(CLAUDE_ID)
    expect(settle(CODEX_ID, 'codex')).toBe(CODEX_ID)
    expect(said).toEqual([])
  })

  it('别的引擎写的:不带 resume,并说一句从哪个引擎换到哪个', () => {
    claudeSession(cwd)
    codexSession()
    expect(settle(CLAUDE_ID, 'codex')).toBeUndefined()
    expect(settle(CODEX_ID, 'claude-code')).toBeUndefined()
    expect(said).toEqual([
      { kind: 'notice', runId: 't', level: 'info', text: expect.stringContaining('用 Claude Code 聊的,Codex 读不到') },
      { kind: 'notice', runId: 't', level: 'info', text: expect.stringContaining('用 Codex 聊的,Claude Code 读不到') }
    ])
  })

  it('归档过的 Codex 对话也认得', () => {
    codexSession('archived_sessions')
    expect(settle(CODEX_ID, 'claude-code')).toBeUndefined()
  })

  it('谁都认不出:照样去续,由引擎报接不上', () => {
    expect(settle(CLAUDE_ID, 'codex')).toBe(CLAUDE_ID)
    expect(settle('../../etc/passwd', 'codex')).toBe('../../etc/passwd')
    expect(said).toEqual([])
  })

  it('目录是软链:按真实路径也找得到', () => {
    claudeSession(cwd)
    const link = join(root, 'link')
    symlinkSync(cwd, link)
    expect(settle(CLAUDE_ID, 'codex', link)).toBeUndefined()
  })

  it('登记过的引擎存储认领的优先(日志还没落盘的新对话只有它知道)', () => {
    registerLocalSessionStore({ runtime: 'codex', owns: (_c: string, id: string) => id === 'fresh' } as unknown as LocalSessionStore)
    expect(settle('fresh', 'codex')).toBe('fresh')
    expect(settle('fresh', 'claude-code')).toBeUndefined()
  })

  it('没有要续的:不查也不说', () => {
    expect(settle(undefined, 'codex')).toBeUndefined()
    expect(said).toEqual([])
  })
})

describe('startedByOtherLogin', () => {
  const ME = { accountUuid: 'acc-me', organizationUuid: 'org-1' }
  const owner = (o: Record<string, string>): string => JSON.stringify({ type: 'session-owner', ...o, sessionId: CLAUDE_ID })
  const SAID = JSON.stringify({ type: 'user', message: { content: '聊天' } })
  function login(o: Record<string, string> | null): void {
    mkdirSync(join(root, 'claude'), { recursive: true })
    writeFileSync(join(root, 'claude', '.claude.json'), JSON.stringify(o ? { oauthAccount: o } : {}))
  }
  function log(...lines: string[]): void {
    const d = transcriptDirFor(cwd)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `${CLAUDE_ID}.jsonl`), lines.map((l) => l + '\n').join(''))
  }
  beforeEach(() => vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', undefined))

  it('同一个账号:不拦;换了账号、换了组织、原来走网关:拦', () => {
    login(ME)
    const other = (o: Record<string, string>): boolean => (log(owner(o), SAID), startedByOtherLogin(cwd, CLAUDE_ID))
    expect(other({ ...ME, via: 'login' })).toBe(false)
    expect(other({ accountUuid: 'acc-old', organizationUuid: 'org-1' })).toBe(true)
    expect(other({ accountUuid: 'acc-me', organizationUuid: 'org-2' })).toBe(true)
    expect(other({ accountUuid: 'ANTHROPIC_AUTH_TOKEN' })).toBe(true)
  })

  it('认最后一条:放行过、后来归了现在这个账号的,不再拦', () => {
    login(ME)
    log(owner({ accountUuid: 'acc-old', organizationUuid: 'org-1' }), SAID, owner(ME), SAID)
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(false)
    log(owner(ME), SAID, owner({ accountUuid: 'acc-old', organizationUuid: 'org-1' }), SAID)
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(true)
  })

  it('经软链接打开的项目,找的是真实目录下那份日志', () => {
    login(ME)
    log(owner({ accountUuid: 'acc-old' }))
    symlinkSync(cwd, join(root, 'link'))
    expect(startedByOtherLogin(join(root, 'link'), CLAUDE_ID)).toBe(true)
  })

  it('看不出来的不拦:没有日志、日志里没记、没登录、用环境变量里的令牌', () => {
    login(ME)
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(false)
    log(SAID)
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(false)
    log(owner({ accountUuid: 'acc-old' }))
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(true) // 对照:下面两条只改登录这一头
    login(null)
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(false)
    login(ME)
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'tok')
    expect(startedByOtherLogin(cwd, CLAUDE_ID)).toBe(false)
  })
})
