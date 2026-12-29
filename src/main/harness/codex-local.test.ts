// codex-local 的会话记录登记(P1b-6a):有本机 codex 记录才登记 CodexStore,一条都没了就撤销。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Harness } from '../../shared/harness'
import type { ApprovalBroker } from '../approval-broker'
import type { SessionConfig } from './driver'

let records: Harness[] = []
const requests: string[] = []
/** 每个假引擎一个序号;dispose 过的序号记在这里。 */
let made = 0
const disposed: number[] = []

vi.mock('electron', () => ({ app: { getVersion: () => 't', isPackaged: true, getPath: () => '/nonexistent' } }))
vi.mock('../harness-store', () => ({ listHarnessRecords: () => records, harnessRecord: (id?: string) => records.find((h) => h.id === id) }))
// 不起真进程:每个请求都记下方法名后失败(warm 吞掉失败)。
vi.mock('./codex/codex-engine', () => ({
  createCodexEngine: () => {
    const n = ++made
    return {
      n,
      request: async (method: string) => {
        requests.push(method)
        throw new Error('no codex here')
      },
      dispose: async () => {
        disposed.push(n)
      }
    }
  }
}))
vi.mock('../account-store', () => ({
  accountRecord: (id?: string) =>
    id === 'key' ? { id: 'key', name: 'key', protocol: 'openai', kind: 'gateway', baseUrl: 'https://api.openai.com/v1' } : undefined,
  getAccountToken: (id: string) => (id === 'key' ? 'sk-x' : null),
  listAccounts: () => [{ id: 'key', name: 'key', protocol: 'openai', kind: 'gateway', baseUrl: 'https://api.openai.com/v1' }]
}))
// 系统提示的拼装读 mac 侧记忆存储;这里只验装配处把它接到 developerInstructions 上(0-1)。
vi.mock('../session-prompt', () => ({
  systemAppend: (general: boolean, projectId?: string, secrets?: boolean | string) => `SYS general=${general} project=${projectId ?? '-'} secrets=${secrets}`
}))

let policy: Record<string, unknown> = {}
let hooks: Array<{ event: string; command: string }> = []
vi.mock('../tool-policy', () => ({ toolPolicyForOptions: () => policy }))
vi.mock('../user-agents', () => ({ listUserAgents: () => [] }))
vi.mock('../user-commands', () => ({ listUserCommands: () => [{ slug: 'ship', description: '', body: '发版' }] }))
vi.mock('../user-hooks', () => ({ listUserHooks: () => hooks }))
vi.mock('../agent-shell', () => ({ resolvedAgentShell: () => '/bin/zsh' }))

const { syncCodexStore, disposeCodexEngine, codexEngineFor, buildCodexLocalDriver, recycleCodexOwnLogin } = await import('./codex-local')
const { extraStores, extraStoreOwning, __resetLocalSessionStoresForTest } = await import('../session-store')

const codex = (id: string, over: Partial<Harness> = {}): Harness => ({ id, name: id, runtime: 'codex', location: 'local', ...over }) as Harness
const claude = (id: string): Harness => ({ id, name: id, runtime: 'claude-code', location: 'local' }) as Harness

beforeEach(() => {
  process.env['SELENA_CODEX_BIN'] = '/fake/codex'
  requests.length = 0
  disposed.length = 0
})
afterEach(() => {
  records = []
  for (const id of ['c1', 'c2']) disposeCodexEngine(id) // 记录没了 ⇒ 杀掉缓存的假引擎,别串到下一条
  syncCodexStore() // 撤销模块级登记,别串到下一条
  __resetLocalSessionStoresForTest()
  delete process.env['SELENA_CODEX_BIN']
})

describe('codex-local:CodexStore 按记录登记', () => {
  it('没有 codex 记录:不登记、不起进程', async () => {
    records = [claude('local')]
    syncCodexStore()
    await Promise.resolve()
    expect(extraStores()).toEqual([])
    expect(requests).toEqual([])
  })

  it('远程的 codex 记录不算(远程只跑 Claude,本机也不该为它起进程)', () => {
    records = [claude('local'), codex('c-remote', { location: 'remote' })]
    syncCodexStore()
    expect(extraStores()).toEqual([])
  })

  it('有本机 codex 记录:登记一份 runtime=codex 的 store 并 warm(thread/list);重复 sync 不重复登记', async () => {
    records = [claude('local'), codex('c1')]
    syncCodexStore()
    syncCodexStore()
    expect(extraStores().map((s) => s.runtime)).toEqual(['codex'])
    await vi.waitFor(() => expect(requests).toContain('thread/list'))
    expect(requests.filter((m) => m === 'thread/list')).toHaveLength(1)
  })

  it('记录删光后 disposeCodexEngine(设置页删引擎走的路)撤销登记', () => {
    records = [codex('c1')]
    syncCodexStore()
    expect(extraStores()).toHaveLength(1)
    records = []
    disposeCodexEngine('c1')
    expect(extraStores()).toEqual([])
  })

  it('新建第一台 codex 记录后 disposeCodexEngine 也会补登记', () => {
    records = []
    syncCodexStore()
    expect(extraStores()).toEqual([])
    records = [codex('c1')]
    disposeCodexEngine('c1')
    expect(extraStores().map((s) => s.runtime)).toEqual(['codex'])
  })

  it('登记后 noteThread 过的 id 归 codex 认领', () => {
    records = [codex('c1')]
    syncCodexStore()
    const s = extraStores()[0] as unknown as { noteThread(id: string, cwd: string): void }
    s.noteThread('T9', '/w')
    expect(extraStoreOwning('/w', 'T9')?.runtime).toBe('codex')
    expect(extraStoreOwning('/w', 'other')).toBeUndefined()
  })
})

// 12-22 e2e CX12 撞出来的:设置页点「设为默认」也会走 forgetHarnessRuntime → disposeCodexEngine,
// 原来无条件杀进程 ⇒ 正在跑的回合被腰斩、辅助功能的一次性调用冷启动超预算。现在只有启动指纹变了才杀。
describe('codex-local:设置页改记录,启动指纹没变不杀进程', () => {
  const n = (e: unknown): number => (e as { n: number }).n

  it('改名 / 设默认(跟启动无关):同一个进程留着,下次取到的还是它', () => {
    records = [codex('c1')]
    const first = codexEngineFor(records[0])
    records = [codex('c1', { name: '改了名', isDefault: true })]
    disposeCodexEngine('c1')
    expect(disposed).toEqual([])
    expect(n(codexEngineFor(records[0]))).toBe(n(first))
  })

  it('钉的账号变了(启动指纹变):杀掉旧进程,下次换一个', () => {
    records = [codex('c1')]
    const first = codexEngineFor(records[0])
    records = [codex('c1', { layer: { accountId: 'gone' } })]
    disposeCodexEngine('c1')
    expect(disposed).toEqual([n(first)])
    expect(n(codexEngineFor(records[0]))).not.toBe(n(first))
  })

  it('记录删了 / 不再是本机 codex:杀掉', () => {
    records = [codex('c1')]
    const a = codexEngineFor(records[0])
    records = []
    disposeCodexEngine('c1')
    expect(disposed).toEqual([n(a)])

    records = [codex('c2')]
    const b = codexEngineFor(records[0])
    records = [{ ...codex('c2'), runtime: 'claude-code' } as Harness]
    disposeCodexEngine('c2')
    expect(disposed).toEqual([n(a), n(b)])
  })
})

describe('codex-local:Selena 的系统提示接到 developerInstructions(0-1)', () => {
  // 之前 CodexDriverDeps 有这根线、codex-session 也测了透传,只有装配处没传 —— Codex 会话里
  // 说话口径 / 画图规矩 / 记忆块全缺,界面上看不出来。这条钉的就是装配处。
  type Deps = {
    developerInstructions?: (c: SessionConfig, secrets: boolean) => string | undefined
    secrets?: (c: SessionConfig, h: unknown, promptId: unknown) => unknown
  }
  const deps = (): Deps => (buildCodexLocalDriver(codex('c1')) as unknown as { deps: Deps }).deps
  const instr = (config: Partial<SessionConfig>, secrets = false): string | undefined => deps().developerInstructions?.(config as SessionConfig, secrets)

  it('项目会话:带 projectId;接上了密钥通道才讲密钥规矩,讲的是 Codex 那一版(B7)', () => {
    expect(instr({ projectId: 'p1' })).toBe('SYS general=false project=p1 secrets=false')
    expect(instr({ projectId: 'p1' }, true)).toBe('SYS general=false project=p1 secrets=codex')
  })

  it('脚本写不进 userData:整条密钥通道不接(工具、说明都不给)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(deps().secrets?.({ runId: 'r' } as SessionConfig, { requestAskpassPassword: async () => null }, () => 'id')).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('日常工作区:generalMode 透传', () => {
    expect(instr({ generalMode: true })).toBe('SYS general=true project=- secrets=false')
  })
})

describe('codex-local:审批表的装配', () => {
  // 判定本身在 approval-broker / fs-core-edit-lands 里测。少接这根线,仓库自带一条 `g → .git` 就能不问改 git 配置。
  it('★ 编辑模式放行之前真的去盘上核:软链穿进 .git 的弹卡,普通文件不用', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'selena-codex-local-'))
    try {
      mkdirSync(join(cwd, '.git'))
      symlinkSync('.git', join(cwd, 'g'))
      const cards: string[] = []
      const handlers = {
        requestPermission: async (r: { tool: string }) => {
          cards.push(r.tool)
          return { behavior: 'deny' }
        }
      }
      type Broker = (c: SessionConfig, h: unknown, promptId: unknown) => ApprovalBroker
      const deps = (buildCodexLocalDriver(codex('c1')) as unknown as { deps: { brokerFor: Broker } }).deps
      const broker = deps.brokerFor({ cwd, runId: 'r' } as SessionConfig, handlers, () => 'id')
      const via = async (tool: string, input: Record<string, unknown>): Promise<string> =>
        (await broker.decide({ tool, input, mode: 'edit', signal: new AbortController().signal })).via
      expect(await via('Write', { file_path: join(cwd, 'a.ts'), content: 'x' })).toBe('mode-edit')
      expect(await via('Write', { file_path: join(cwd, 'g/config'), content: 'x' })).toBe('card')
      expect(await via('Bash', { command: 'touch g/config' })).toBe('card')
      expect(cards).toEqual(['Write', 'Bash'])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe('codex-local:设置里配的那些真的接到了 driver 上(12-23)', () => {
  type Deps = {
    userSetup?: (c: SessionConfig) => { config: Record<string, unknown>; instructions?: string }
    commands?: () => Array<{ slug: string }>
    userHooks?: () => unknown
    plans?: unknown
  }
  const deps = (): Deps => (buildCodexLocalDriver(codex('c1')) as unknown as { deps: Deps }).deps

  it('工具开关、整理窗口、shell、命令、待办留底', () => {
    policy = { disallowedTools: ['WebSearch'] }
    const s = deps().userSetup?.({ compactWindow: 150_000 } as SessionConfig)
    policy = {}
    expect(s?.config).toMatchObject({ web_search: 'disabled', model_auto_compact_token_limit: 117_000, tools: { update_plan: { enabled: true } } })
    expect(s?.instructions).toContain('/bin/zsh')
    expect(deps().commands?.().map((c) => c.slug)).toEqual(['ship'])
    expect(deps().plans).toBeDefined()
  })

  it('一条 hook 都没配:不接,也不为它起 host', () => {
    hooks = []
    expect(deps().userHooks?.()).toBeUndefined()
  })
})

describe('codex-local:刚登录上', () => {
  it('用 codex 自己登录的进程换掉,API key 账号的不动', () => {
    records = [codex('c1'), codex('c2', { layer: { accountId: 'key' } })]
    const own = codexEngineFor(records[0]) as unknown as { n: number }
    const key = codexEngineFor(records[1]) as unknown as { n: number }
    recycleCodexOwnLogin()
    expect(disposed).toEqual([own.n])
    expect((codexEngineFor(records[1]) as unknown as { n: number }).n).toBe(key.n)
  })
})
