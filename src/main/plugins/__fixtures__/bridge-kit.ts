// bridge 测试共用的假 deps(bridge.test.ts / bridge-images.test.ts)。不是测试文件,vitest 不会单独跑它。
import { expect, vi, type Mock } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Integration } from '../../integrations/registry'
import type { PluginCapability } from '../../../shared/plugins'
import type { TasksSnapshot } from '../../../shared/tasks'
import type { PromptFragment, PromptSlot } from '../../butler-prompt-fragments'
import { createPluginBridge, type BridgeDeps, type ToolMeta } from '../bridge'
import type { PeriodicJobSpec } from '../../butler-jobs'
import type { AttentionActionResult, AttentionItem, ReplyDraft } from '../../../shared/butler'
import type { DraftSender } from '../../reply-draft-senders'
import type { EvidenceProvider } from '../../evidence-sources'
import type { ForegroundProvider } from '../../foreground-sources'
import type { AccountProviderEntry } from '../../account-providers'
import { setBashPolicy, setAskpassSteps, clearPolicy, policyOf } from '../../bash-policy'
import type { AgentReadRequest } from '../agent-read'
import type { SessionInfo, SessionOpenRequest } from '../agent-session'
import type { WebLoginRequest } from '../web-login'
import type { ModelImage } from '../../model-image'
import type { AccountUsage } from '../../../shared/agent'
import type { DayInfo } from '../../../shared/workcal'
import type { ProjectRemotes } from '../../git-ipc/project-remotes'
import type { WeatherTodayResult } from '../../weather-today'

/** 让声明文件能点名 vitest 的 Mock(composite 工程要给导出的 setup 生成 .d.ts)。 */
export type KitMock = Mock
type AnyFn = (...args: any[]) => any // eslint-disable-line @typescript-eslint/no-explicit-any

export const ALL_CAPS: PluginCapability[] = ['tools', 'tasks.read', 'tasks.write', 'events', 'attention', 'ui.cards', 'ui.decorations', 'ui.actions']

export function setup(caps: Record<string, PluginCapability[]> = { p: ALL_CAPS }) {
  const reg = new Map<string, Integration>()
  const prompts = new Map<string, { slot: PromptSlot; fn: PromptFragment }>()
  const clock = { t: Date.parse('2026-12-20T10:00:00Z') }
  const runners = new Map<string, AttentionRunnerFn>()
  // 假草稿表 / 发送者表:按 owner 过滤,不做「旧草稿归谁」那套(那在 reply-draft-senders 里单测)。
  const draftStore: ReplyDraft[] = []
  const draftSenders = new Map<string, DraftSender>()
  const providers = new Map<string, EvidenceProvider>()
  const fgProviders = new Map<string, ForegroundProvider>()
  const snapshot: TasksSnapshot = { version: 1, tasks: [], clocks: [{ taskId: 'x', start: 'secret' } as never], workflow: { active: ['TODO'], done: ['DONE'] } }
  const deps = {
    call: vi.fn(async (_p: string, _m: string, _params: unknown, _o?: unknown): Promise<unknown> => null),
    notify: vi.fn<AnyFn>(),
    capsOf: (id: string) => caps[id] ?? null,
    running: () => Object.keys(caps),
    manifestOf: (id: string) => (caps[id] ? { name: `清单名-${id}` } : null),
    registry: { register: (i: Integration) => reg.set(i.id, i), unregister: (id: string) => reg.delete(id), byId: (id: string) => reg.get(id) },
    changed: vi.fn<AnyFn>(),
    chipsChanged: vi.fn<AnyFn>(),
    stampsChanged: vi.fn<AnyFn>(),
    prompt: vi.fn<AnyFn>(),
    attention: vi.fn<AnyFn>(),
    registerAttentionRunner: vi.fn((id: string, fn: AttentionRunnerFn) => {
      runners.set(id, fn)
      return () => {
        if (runners.get(id) === fn) runners.delete(id)
      }
    }),
    tasks: { snapshot: () => snapshot, update: vi.fn(() => null), add: vi.fn(() => ({ id: 'n' }) as never) },
    panels: {
      project: (id: string) => ({ id, name: `项目 ${id}`, remote: false }),
      remotes: vi.fn(async (_id: string): Promise<ProjectRemotes> => ({ ok: true, remotes: [], subdir: '' })),
      openProjects: () => ['a'],
      changed: vi.fn<AnyFn>(),
      dirty: vi.fn<AnyFn>(),
      log: vi.fn<AnyFn>()
    },
    openExternal: vi.fn(async () => {}),
    log: vi.fn<AnyFn>(),
    butlerCan: vi.fn((tool: string) => tool !== 'Bash'),
    askButler: vi.fn((_text: string) => {}),
    userClause: () => '一位 SRE ',
    ask: vi.fn(async (_slot: string, _prompt: string, _t: number, _images: ModelImage[]) => '模型的回答'),
    agentRead: vi.fn(async (_req: AgentReadRequest) => '看完了'),
    sessions: {
      open: vi.fn(async (_req: SessionOpenRequest) => ({ session: 's-new' })),
      send: vi.fn(async (_session: string, _text: string, _shown: string) => true),
      info: vi.fn((_session: string): SessionInfo | null => ({ projectId: 'a', model: 'claude-opus-5-6', busy: false }))
    },
    webLogin: vi.fn(async (_req: WebLoginRequest): Promise<string | null> => 'cookie'),
    // 假的规范化:以 'BAD' 开头的字节当坏图,其余原样当 png。
    prepareImage: vi.fn((raw: Buffer): ModelImage | { error: string } =>
      raw.toString('latin1').startsWith('BAD') ? { error: '解不开' } : { mediaType: 'image/png', base64: raw.toString('base64'), bytes: raw.length }
    ),
    notice: vi.fn<AnyFn>(),
    propose: vi.fn((d: Array<{ title: string }>, _s: string) => d.map((x, i) => ({ id: `p${i}`, title: x.title }))),
    evidence: vi.fn<AnyFn>(),
    registerEvidenceProvider: vi.fn((owner: string, fn: EvidenceProvider) => {
      providers.set(owner, fn)
      return () => {
        if (providers.get(owner) === fn) providers.delete(owner)
      }
    }),
    meeting: vi.fn<AnyFn>(),
    imApps: vi.fn<AnyFn>(),
    registerForegroundProvider: vi.fn((owner: string, fn: ForegroundProvider) => {
      fgProviders.set(owner, fn)
      return () => {
        if (fgProviders.get(owner) === fn) fgProviders.delete(owner)
      }
    }),
    supersede: vi.fn<AnyFn>(),
    feedbackHints: vi.fn((owner: string) => `示范给 ${owner}`),
    drafts: {
      add: vi.fn((owner: string, input: { messageId: string; text: string; chatId?: string; chatName?: string; quote?: string }) => {
        if (!input.messageId || !input.text.trim()) return { ok: false, reason: '目标或正文是空的' }
        const draft: ReplyDraft = {
          id: `r${draftStore.length + 1}`,
          chatId: input.chatId ?? '',
          messageId: input.messageId,
          chatName: input.chatName ?? '',
          quote: input.quote ?? '',
          text: input.text,
          createdAt: '2026-12-20T10:00:00.000Z',
          owner
        }
        draftStore.push(draft)
        return { ok: true, draft }
      }),
      list: vi.fn((owner: string) => draftStore.filter((d) => d.owner === owner)),
      markAnswered: vi.fn((_owner: string, ids: string[]) => ids.length),
      registerSender: vi.fn((owner: string, _name: string, fn: DraftSender) => {
        draftSenders.set(owner, fn)
        return () => {
          if (draftSenders.get(owner) === fn) draftSenders.delete(owner)
        }
      })
    },
    registerPrompt: vi.fn((id: string, slot: PromptSlot, fn: PromptFragment) => {
      prompts.set(id, { slot, fn })
      return () => prompts.delete(id)
    }),
    jobs: vi.fn((_owner: string, _list: PeriodicJobSpec[]) => {}),
    mirror: vi.fn((b: { items: unknown[] }) => ({ added: b.items.length, updated: 0, removed: 0, kept: 0 })),
    mirrorTags: vi.fn((_owner: string, entries: unknown[]) => ({ applied: entries.length })),
    accounts: { set: vi.fn((_owner: string, _list: AccountProviderEntry[]) => {}), clear: vi.fn<AnyFn>() },
    terminal: { open: vi.fn(async (_req: unknown) => ({ code: 0, reason: 'exit' as const })), closeAllOf: vi.fn<AnyFn>() },
    policy: { setBash: vi.fn(setBashPolicy), setAskpass: vi.fn(setAskpassSteps), clear: vi.fn(clearPolicy), of: policyOf },
    usage: vi.fn((): { usage: AccountUsage; at: number } | null => null),
    workday: vi.fn((_ms: number): { info: DayInfo; spans: Array<{ start: number; end: number }> } => ({
      info: { kind: 'work', source: 'official' },
      spans: [
        { start: 600, end: 750 },
        { start: 840, end: 1140 }
      ]
    })),
    weather: vi.fn(async (): Promise<WeatherTodayResult> => ({ ok: false, reason: 'off' })),
    now: () => clock.t,
    contributionsChanged: vi.fn<AnyFn>()
  } satisfies BridgeDeps
  const b = createPluginBridge(deps)
  const run = (plugin: string, method: string, params: unknown): Promise<unknown> => b.api[method]!.run(plugin, params)
  return { b, deps, reg, run, prompts, clock, runners, draftStore, draftSenders, providers, fgProviders }
}

export type AttentionRunnerFn = (item: AttentionItem) => Promise<AttentionActionResult>

export const T = (name: string, extra: Partial<ToolMeta> = {}): ToolMeta => ({ name, description: `${name} 的说明`, inputSchema: { type: 'object', properties: { a: { type: 'string' } } }, ...extra })

/** 真 Client 走 InMemoryTransport 连上插件的代理 MCP server。 */
export async function connect(i: Integration, butler: boolean, from: { session?: string; projectId?: string } = {}): Promise<Client> {
  const cfg = i.mcpServer({ butler, ...from } as never) as { type: string; name: string; instance: McpServer }
  expect(cfg.type).toBe('sdk')
  const [a, z] = InMemoryTransport.createLinkedPair()
  await cfg.instance.connect(a)
  const c = new Client({ name: 't', version: '0' })
  await c.connect(z)
  return c
}
