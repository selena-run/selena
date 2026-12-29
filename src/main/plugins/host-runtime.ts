// 插件宿主进程里的那一半:收 init、逐个 require + activate、给每个插件拼它的 ctx、把 ctx 上的调用
// 转成 `req` 发给主进程。
//
// ⚠️ 这个文件**跑在 utilityProcess 里**,不是主进程:不许 import electron 的主进程模块
//    (app / ipcMain / BrowserWindow …),也不许 import 任何会顺带拉进它们的主进程模块。
//    能 import 的只有 node 内置、./protocol、shared/*、plugin-api。plugins-boundary.test.ts 钉着。
//
// 和 host-entry.ts 分开,是为了单测能在裸 node 里直接驱动它(传一个假的 send / require)。

import { mkdirSync } from 'node:fs'
import { format } from 'node:util'
import type {
  PluginAccountProvider,
  PluginAttentionRun,
  PluginChip,
  PluginChipResult,
  PluginContext,
  PluginDraft,
  PluginDraftSender,
  PluginEvidenceProvider,
  PluginForegroundProvider,
  PluginGatewayAccount,
  PluginIntegrationDef,
  PluginJob,
  PluginModule,
  PluginSessions,
  PluginTasksView,
  PluginTool,
  PluginToolResult,
  PluginUsage,
  PluginWeatherApi,
  PluginWorkDay
} from '../../plugin-api'
import { createHostPanels, type HostPanels } from './host-panels'
import type { HostPluginSpec, HostToMain, LinePort, MainToHost, MainToPlugin, PluginToMain } from './protocol'
import {
  ACTIVATE_TIMEOUT_MS,
  CALL_ACCOUNT,
  CALL_ATTENTION_RUN,
  CALL_ACTION,
  CALL_CHIP,
  CALL_DRAFT_SEND,
  CALL_EVIDENCE_PROVIDE,
  CALL_FOREGROUND,
  CALL_JOB,
  CALL_LAYER,
  CALL_PANEL_ACTION,
  CALL_PANEL_APPLIES,
  CALL_PANEL_CLOSE,
  CALL_PANEL_HIDE,
  CALL_PANEL_RENDER,
  CALL_PANEL_SHOW,
  CALL_QUIT,
  CALL_SECTION,
  CALL_SETTINGS,
  CALL_TOOL,
  CALL_TOOL_DESCRIBE,
  DEACTIVATE_TIMEOUT_MS,
  EVENT_AGENT_PROGRESS,
  EVENT_TASKS_CHANGED,
  HOST_PING,
  PANEL_CLOSE_TIMEOUT_MS,
  PLUGIN_EVENTS
} from './protocol'

export interface HostRuntimeDeps {
  send: (msg: HostToMain) => void
  /** 默认是 node 的 require。测试换成假的。 */
  load?: (absPath: string) => unknown
  /** 退出进程。测试换成记一笔。 */
  exit?: (code: number) => void
  activateTimeoutMs?: number
}

interface Loaded {
  spec: HostPluginSpec
  mod: PluginModule
  disposers: Array<() => void | Promise<void>>
}

/** 一个插件在宿主里登记的东西:主进程的 `call` 按方法名找到这里。 */
interface Registered {
  tools: Map<string, PluginTool>
  describe?: (tool: string, input: Record<string, unknown>) => unknown
  integ?: PluginIntegrationDef
  tasks?: PluginTasksView
  taskSubs: Set<() => void>
  chips: Map<string, PluginChip>
  /** `ctx.events.on` 的订阅:事件名 → 回调。 */
  eventSubs: Map<string, Set<(payload: unknown) => void>>
  /** `ctx.jobs.register` 登记的后台任务:id → 任务。 */
  jobs: Map<string, PluginJob>
  /** `ctx.accounts.register` 登记的接入方式:id → 定义(函数留在宿主)。 */
  accounts: Map<string, PluginAccountProvider>
  /** `ctx.onQuit` 登记的回调,按登记顺序。 */
  quitFns: Array<() => void | Promise<void>>
  /** `ctx.attention.onRun` 登记的按钮处理:run 名字 → 处理函数。 */
  attnRuns: Map<string, PluginAttentionRun>
  /** `ctx.drafts.onSend` 登记的发送处理。 */
  draftSend?: PluginDraftSender
  /** `ctx.evidence.provide` 登记的现拉处理。 */
  evidenceProvide?: PluginEvidenceProvider
  /** `ctx.foreground.provide` 登记的「前台是谁」。 */
  foregroundProvide?: PluginForegroundProvider
  /** `ctx.agent.read` 正在跑的那几段:号 → 报进度的回调。 */
  agentRuns: Map<string, (text: string) => void>
  /** `ctx.panels`:面板的定义和实例(host-panels.ts)。 */
  panels?: HostPanels
}

type DescribeResult = { title: string; summary: string } | null

/** 插件给的图片字节 → base64(跨进程只传字符串:各家 Buffer 子类过结构化克隆的样子不一样)。 */
function imageData(d: unknown): string {
  if (typeof d === 'string') return d
  if (d instanceof Uint8Array) return Buffer.from(d.buffer, d.byteOffset, d.byteLength).toString('base64')
  return ''
}

/** 工具结果里的图片块统一成 base64 字符串;别的块原样(核心那边再挑)。 */
function toolResultOut(r: PluginToolResult): PluginToolResult {
  if (!Array.isArray(r?.content) || !r.content.some((b) => b?.type === 'image')) return r
  return { ...r, content: r.content.map((b) => (b?.type === 'image' ? { ...b, data: imageData(b.data) } : b)) }
}

function toolMeta(t: PluginTool): Record<string, unknown> {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.class ? { class: t.class } : {}),
    ...(t.butler ? { butler: true } : {})
  }
}

/** 宿主这一端的插件专线。 */
export type HostLine = LinePort<MainToPlugin, PluginToMain>

export interface HostRuntime {
  /** `lines` 只有 `init` 带:每个插件一条专线,顺序和 `msg.plugins` 一一对应。 */
  onMessage(msg: MainToHost, lines?: readonly HostLine[]): void
  /** 给 uncaughtException 归因:堆栈里出现了哪个插件的目录。 */
  attribute(stack: string | undefined): string | null
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} ${Math.round(ms / 1000)} 秒没返回`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      }
    )
  })
}

function errText(e: unknown): { error: string; detail?: string } {
  if (e instanceof Error) return { error: e.message || e.name, ...(e.stack ? { detail: e.stack } : {}) }
  return { error: String(e) }
}

export function createHostRuntime(deps: HostRuntimeDeps): HostRuntime {
  const send = deps.send
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = deps.load ?? ((p: string) => require(p))
  const exit = deps.exit ?? ((code: number) => process.exit(code))
  const activateTimeout = deps.activateTimeoutMs ?? ACTIVATE_TIMEOUT_MS

  const loaded: Loaded[] = []
  let specs: HostPluginSpec[] = []
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let shuttingDown = false
  const goWaiters = new Map<string, () => void>()
  const reg = new Map<string, Registered>()
  /** 还没回的 tool.call:主进程发 cancel 时打掉。 */
  const inflight = new Map<number, AbortController>()
  /** 插件 id → 它的专线。只在这个闭包里,插件代码拿不到(protocol.ts 文件头的「身份」)。 */
  const lines = new Map<string, HostLine>()

  function regOf(id: string): Registered {
    let r = reg.get(id)
    if (!r) {
      r = { tools: new Map(), taskSubs: new Set(), chips: new Map(), eventSubs: new Map(), jobs: new Map(), accounts: new Map(), quitFns: [], attnRuns: new Map(), agentRuns: new Map() }
      reg.set(id, r)
    }
    return r
  }

  function request(plugin: string, method: string, params: unknown): Promise<unknown> {
    const line = lines.get(plugin)
    if (!line) return Promise.reject(new Error(`插件 ${plugin} 没有专线`))
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      line.post({ t: 'req', id, method, params })
    })
  }

  function onLineMessage(msg: MainToPlugin): void {
    if (msg?.t !== 'res') return
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.ok) p.resolve(msg.value)
    else p.reject(new Error(msg.error))
  }

  function makeContext(spec: HostPluginSpec, disposers: Loaded['disposers']): PluginContext {
    const log =
      (level: 'info' | 'warn' | 'error') =>
      (...args: unknown[]): void =>
        send({ t: 'log', plugin: spec.id, level, text: format(...args) })
    const has = (c: string): boolean => (spec.capabilities as readonly string[]).includes(c)
    /** 单向的(推快照、发提示):不等结果,被拒了记进日志 —— 不然写插件的人永远不知道为什么没生效。 */
    const fire = (method: string, params: unknown): void => {
      request(spec.id, method, params).catch((e: Error) => log('warn')(`${method}: ${e.message}`))
    }
    const r = regOf(spec.id)
    const ctx: PluginContext = {
      plugin: { id: spec.id, version: spec.version, dir: spec.dir, capabilities: Object.freeze([...spec.capabilities]) },
      storagePath: spec.storagePath,
      log: { info: log('info'), warn: log('warn'), error: log('error') },
      onDispose: (fn) => {
        if (typeof fn === 'function') disposers.push(fn)
      },
      openExternal: async (url) => {
        await request(spec.id, 'shell.openExternal', { url })
      }
    }
    if (has('tasks.read')) {
      ctx.tasks = {
        snapshot: () => r.tasks ?? { tasks: [], workflow: { active: [], done: [] } },
        onChanged: (fn) => {
          if (!has('events')) throw new Error('tasks.onChanged 要在清单里声明能力 "events"')
          r.taskSubs.add(fn)
          return () => {
            r.taskSubs.delete(fn)
          }
        },
        update: async (id, patch) => (await request(spec.id, 'tasks.update', { id, patch })) as Awaited<ReturnType<NonNullable<PluginContext['tasks']>['update']>>,
        add: async (input) => (await request(spec.id, 'tasks.add', { input })) as Awaited<ReturnType<NonNullable<PluginContext['tasks']>['add']>>,
        mirrorTags: {
          set: async (entries) => {
            const raw = await request(spec.id, 'tasks.mirrorTags.set', { entries })
            const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
            return { applied: typeof v.applied === 'number' ? v.applied : 0 }
          },
          stamps: async (list) => {
            await request(spec.id, 'tasks.mirrorTags.stamps', {
              stamps: (Array.isArray(list) ? list : []).map((s) => ({ tag: s?.tag, label: s?.label, hint: s?.hint }))
            })
          }
        }
      }
    }
    if (has('tools')) {
      ctx.tools = {
        register: (tools) => {
          r.tools = new Map()
          for (const t of Array.isArray(tools) ? tools : []) if (t && typeof t.name === 'string' && typeof t.run === 'function') r.tools.set(t.name, t)
          fire('tools.register', { tools: [...r.tools.values()].map(toolMeta) })
        },
        describe: (fn) => {
          r.describe = typeof fn === 'function' ? fn : undefined
        },
        supersede: (names, reason) => fire('tools.supersede', { names, reason })
      }
    }
    if (has('ui.cards')) {
      ctx.integration = {
        register: (def) => {
          r.integ = def
          fire('integration.register', {
            name: def.name,
            glyph: def.glyph,
            ...(def.alias ? { alias: def.alias } : {}),
            ...(def.settingsPage ? { settingsPage: def.settingsPage } : {}),
            has: { section: !!def.section, settings: !!def.settings, layer: !!def.layer, runAction: !!def.runAction }
          })
        },
        setState: (patch) => fire('integration.state', patch),
        prompt: (p) => fire('integration.prompt', p),
        changed: () => fire('integration.changed', null)
      }
    }
    if (has('ui.panel')) {
      r.panels = createHostPanels({ fire, warn: (text) => log('warn')(text) })
      ctx.panels = r.panels.api
    }
    if (has('attention')) {
      ctx.attention = {
        set: (items) => fire('attention.set', { items }),
        onRun: (run, fn) => {
          r.attnRuns.set(run, fn)
          return () => {
            if (r.attnRuns.get(run) === fn) r.attnRuns.delete(run)
          }
        }
      }
    }
    if (has('ui.actions')) {
      ctx.actions = {
        chips: (list) => {
          r.chips = new Map()
          for (const c of Array.isArray(list) ? list : []) {
            if (c && typeof c.id === 'string' && typeof c.label === 'string' && typeof c.run === 'function') r.chips.set(c.id, c)
          }
          fire('actions.chips', {
            chips: [...r.chips.values()].map((c) => ({
              id: c.id,
              label: c.label,
              ...(typeof c.busyLabel === 'string' ? { busyLabel: c.busyLabel } : {}),
              ...(typeof c.suggestSlot === 'number' ? { suggestSlot: c.suggestSlot } : {})
            }))
          })
        }
      }
    }
    if (has('llm.ask')) {
      ctx.llm = {
        ask: async (prompt, opts) => {
          const v = await request(spec.id, 'llm.ask', {
            prompt,
            ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts?.slot ? { slot: opts.slot } : {}),
            ...(opts?.images?.length ? { images: opts.images.map((im) => ({ data: imageData(im.data) })) } : {})
          })
          return typeof v === 'string' ? v : ''
        }
      }
    }
    if (has('agent.read')) {
      ctx.agent = {
        read: async (req) => {
          const { signal, onProgress, ...rest } = req
          if (signal?.aborted) throw new Error('取消了')
          // 号由这边起:主进程还没回就要能取消、能认出进度是谁的。
          const run = String(nextId++)
          if (typeof onProgress === 'function') r.agentRuns.set(run, onProgress)
          const stop = (): void => fire('agent.cancel', { run })
          signal?.addEventListener('abort', stop, { once: true })
          try {
            return String(await request(spec.id, 'agent.read', { run, projectId: rest.projectId, prompt: rest.prompt, revs: rest.revs, timeoutMs: rest.timeoutMs }))
          } finally {
            signal?.removeEventListener('abort', stop)
            r.agentRuns.delete(run)
          }
        }
      }
    }
    if (has('agent.session')) {
      ctx.sessions = {
        open: async (q) => (await request(spec.id, 'agent.session.open', { projectId: q.projectId, title: q.title, text: q.text, shown: q.shown })) as { session: string },
        send: async (session, q) => (await request(spec.id, 'agent.session.send', { session, text: q.text, shown: q.shown })) === true,
        info: async (session) => (await request(spec.id, 'agent.session.info', { session })) as Awaited<ReturnType<PluginSessions['info']>>
      }
    }
    if (has('web.login')) {
      ctx.webLogin = {
        open: async () => {
          const v = await request(spec.id, 'web.login', null)
          return typeof v === 'string' ? v : null
        }
      }
    }
    if (has('notify')) {
      ctx.notify = (n) => fire('notify', n)
    }
    if (has('usage.read')) {
      ctx.usage = {
        get: async () => (await request(spec.id, 'usage.get', null)) as Awaited<ReturnType<PluginUsage['get']>>
      }
    }
    if (has('workcal.read')) {
      ctx.workcal = {
        day: async (date) => (await request(spec.id, 'workcal.day', date === undefined ? {} : { date })) as PluginWorkDay
      }
    }
    if (has('weather.read')) {
      ctx.weather = {
        today: async () => (await request(spec.id, 'weather.today', null)) as Awaited<ReturnType<PluginWeatherApi['today']>>
      }
    }
    if (has('inbox.propose')) {
      ctx.inbox = {
        propose: async (drafts) => {
          const v = (await request(spec.id, 'inbox.propose', { drafts })) as { added?: unknown; proposals?: unknown } | null
          const proposals = Array.isArray(v?.proposals)
            ? (v.proposals as Array<{ id?: unknown; title?: unknown }>).filter((p) => typeof p?.id === 'string' && typeof p?.title === 'string').map((p) => ({ id: p.id as string, title: p.title as string }))
            : []
          return { added: typeof v?.added === 'number' ? v.added : 0, proposals }
        }
      }
    }
    if (has('drafts')) {
      ctx.drafts = {
        add: async (d) => {
          const v = (await request(spec.id, 'drafts.add', d)) as { ok?: unknown; id?: unknown; error?: unknown } | null
          return v?.ok === true && typeof v.id === 'string' ? { ok: true, id: v.id } : { ok: false, error: typeof v?.error === 'string' ? v.error : '草稿没存下。' }
        },
        list: async () => {
          const v = await request(spec.id, 'drafts.list', {})
          return Array.isArray(v) ? (v as PluginDraft[]) : []
        },
        markAnswered: async (ids) => {
          const v = await request(spec.id, 'drafts.markAnswered', { ids })
          return typeof v === 'number' ? v : 0
        },
        onSend: (fn) => {
          r.draftSend = fn
          fire('drafts.onSend', { on: true })
          return () => {
            if (r.draftSend !== fn) return
            r.draftSend = undefined
            fire('drafts.onSend', { on: false })
          }
        }
      }
    }
    if (has('memory.feedback')) {
      ctx.memory = {
        feedbackHints: async () => {
          const v = (await request(spec.id, 'memory.feedbackHints', {})) as { text?: unknown } | null
          return typeof v?.text === 'string' ? v.text : ''
        }
      }
    }
    if (has('evidence')) {
      ctx.evidence = {
        set: (items) => fire('evidence.set', { items }),
        provide: (fn) => {
          r.evidenceProvide = fn
          fire('evidence.provide', { on: true })
          return () => {
            if (r.evidenceProvide !== fn) return
            r.evidenceProvide = undefined
            fire('evidence.provide', { on: false })
          }
        },
        meeting: (state) => fire('evidence.meeting', { state }),
        imApps: (rules) => fire('evidence.imApps', { rules })
      }
    }
    if (has('foreground')) {
      ctx.foreground = {
        provide: (fn) => {
          r.foregroundProvide = fn
          fire('foreground.provide', { on: true })
          return () => {
            if (r.foregroundProvide !== fn) return
            r.foregroundProvide = undefined
            fire('foreground.provide', { on: false })
          }
        }
      }
    }
    if (has('prompt')) {
      ctx.prompt = { set: (fragments) => fire('prompt.set', { fragments }) }
    }
    if (has('tasks.mirror')) {
      ctx.mirror = {
        sync: async (batch) => {
          const raw = await request(spec.id, 'tasks.mirror.sync', batch)
          const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
          const n = (k: string): number => (typeof v[k] === 'number' ? (v[k] as number) : 0)
          return { added: n('added'), updated: n('updated'), removed: n('removed'), kept: n('kept') }
        }
      }
    }
    if (has('terminal.open')) {
      ctx.terminal = {
        open: async (opts) => {
          const raw = await request(spec.id, 'terminal.open', opts)
          const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
          const reasons = ['exit', 'signal', 'closed', 'failed'] as const
          const reason = reasons.find((x) => x === v['reason']) ?? 'failed'
          return { code: typeof v['code'] === 'number' ? v['code'] : -1, reason }
        }
      }
    }
    if (has('account.provider')) {
      ctx.accounts = {
        register: (list) => {
          r.accounts = new Map()
          for (const p of Array.isArray(list) ? list : []) if (p && typeof p.id === 'string') r.accounts.set(p.id, p)
          fire('account.providers.set', {
            providers: [...r.accounts.values()].map((p) => ({
              id: p.id,
              label: p.label,
              kind: p.kind,
              catalog: typeof p.fetchCatalog === 'function',
              usage: typeof p.fetchUsage === 'function',
              ...(p.login && typeof p.login.run === 'function' ? { login: { label: p.login.label } } : {})
            }))
          })
        }
      }
    }
    if (has('bash.policy')) {
      ctx.bashPolicy = { set: (policy) => fire('bash.policy.set', policy ?? {}) }
    }
    if (has('askpass.provider')) {
      ctx.askpass = { set: (steps) => fire('askpass.set', { steps }) }
    }
    if (has('events')) {
      ctx.events = {
        on: (name, fn) => {
          if (!(PLUGIN_EVENTS as readonly string[]).includes(name)) throw new Error(`没有这个事件:${String(name)}(认的有 ${PLUGIN_EVENTS.join('、')})`)
          if (name === EVENT_TASKS_CHANGED && !has('tasks.read')) throw new Error('订阅 tasks.changed 要在清单里声明能力 "tasks.read"')
          let set = r.eventSubs.get(name)
          if (!set) r.eventSubs.set(name, (set = new Set()))
          const f = fn as (payload: unknown) => void
          set.add(f)
          return () => {
            set.delete(f)
          }
        }
      }
    }
    if (has('jobs')) {
      ctx.jobs = {
        register: (list) => {
          r.jobs = new Map()
          for (const j of Array.isArray(list) ? list : []) if (j && typeof j.id === 'string' && typeof j.run === 'function') r.jobs.set(j.id, j)
          fire('jobs.register', {
            jobs: [...r.jobs.values()].map((j) => ({
              id: j.id,
              name: j.name,
              description: j.description,
              ...(j.everyMin !== undefined ? { everyMin: j.everyMin } : {}),
              ...(j.dailyAt !== undefined ? { dailyAt: j.dailyAt } : {}),
              ...(j.retryMin !== undefined ? { retryMin: j.retryMin } : {})
            }))
          })
        }
      }
    }
    if (has('quitHook')) {
      ctx.onQuit = (fn) => {
        if (typeof fn !== 'function') return
        r.quitFns.push(fn)
        // 只在第一条时告诉主进程「退出时要等我」;之后再登记的跟着一起跑。
        if (r.quitFns.length === 1) fire('quit.register', null)
      }
    }
    // 只挂声明过的能力。主进程那边还会按插件 id 再判一次(capabilities.ts)—— 这里不挂是给写插件
    // 的人一个当场就看得见的错(`ctx.secrets` 是 undefined),而不是等 RPC 回来才被拒。
    if (spec.capabilities.includes('secrets')) {
      ctx.secrets = {
        get: async (key) => (await request(spec.id, 'secrets.get', { key })) as string | null,
        legacy: async (name) => (await request(spec.id, 'secrets.legacy', { name })) as string | null,
        set: async (key, value) => {
          await request(spec.id, 'secrets.set', { key, value })
        },
        delete: async (key) => {
          await request(spec.id, 'secrets.delete', { key })
        }
      }
    }
    return ctx
  }

  async function init(list: HostPluginSpec[], given: readonly HostLine[]): Promise<void> {
    specs = list
    // 先把每条线收进闭包、挂好监听,再 require 任何插件。
    list.forEach((spec, i) => {
      const line = given[i]
      if (!line) return
      lines.set(spec.id, line)
      line.onMessage(onLineMessage)
    })
    const failed = new Set<string>()
    for (const spec of list) {
      if (!lines.has(spec.id)) {
        failed.add(spec.id)
        send({ t: 'activated', plugin: spec.id, ok: false, error: '主进程没给这个插件专线,不加载' })
        continue
      }
      const brokenDep = spec.requires.find((r) => failed.has(r))
      if (brokenDep) {
        failed.add(spec.id)
        send({ t: 'activated', plugin: spec.id, ok: false, error: `依赖的插件 ${brokenDep} 没起来,跳过` })
        continue
      }
      // 等主进程确认记下了「正在加载谁」再 require(见 protocol.ts 的 activating)。
      await new Promise<void>((resolve) => {
        goWaiters.set(spec.id, resolve)
        send({ t: 'activating', plugin: spec.id })
      })
      const disposers: Loaded['disposers'] = []
      try {
        try {
          mkdirSync(spec.storagePath, { recursive: true })
        } catch {
          // 建不了目录不挡激活 —— 插件真去写的时候会拿到具体的错。
        }
        const raw = load(spec.main) as Partial<PluginModule> & { default?: Partial<PluginModule> }
        // esbuild / tsc 打出来的 CJS 常把导出挂在 default 上。
        const mod = (typeof raw?.activate === 'function' ? raw : raw?.default) as Partial<PluginModule> | undefined
        if (!mod || typeof mod.activate !== 'function') throw new Error(`入口没有导出 activate 函数:${spec.main}`)
        const ctx = makeContext(spec, disposers)
        if (spec.capabilities.includes('tasks.read')) regOf(spec.id).tasks = (await request(spec.id, 'tasks.snapshot', null)) as PluginTasksView
        await withTimeout(Promise.resolve().then(() => mod.activate!(ctx)), activateTimeout, 'activate()')
        loaded.push({ spec, mod: mod as PluginModule, disposers })
        send({ t: 'activated', plugin: spec.id, ok: true })
      } catch (e) {
        // 已经注册的 disposer 照样跑一遍:activate 半路抛了,它开的定时器不能留着。
        await runDisposers(disposers)
        await reg.get(spec.id)?.panels?.close(PANEL_CLOSE_TIMEOUT_MS)
        reg.delete(spec.id)
        failed.add(spec.id)
        send({ t: 'activated', plugin: spec.id, ok: false, ...errText(e) })
      }
    }
    send({ t: 'settled' })
  }

  async function runDisposers(disposers: Loaded['disposers']): Promise<void> {
    for (const fn of [...disposers].reverse()) {
      try {
        await withTimeout(Promise.resolve().then(fn), DEACTIVATE_TIMEOUT_MS, 'dispose')
      } catch {
        // 退出路径上不报错 —— 一个插件收不了尾不能拖住别人。
      }
    }
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    // 依赖在前激活,所以逆序停。
    for (const l of [...loaded].reverse()) {
      // 面板先收:onHide / onClose 里要用的东西,可能正是 disposer 要关掉的。主进程调不进来 ——
      // 它停宿主时先清掉了会话,再等进程自己退。
      await reg.get(l.spec.id)?.panels?.close(PANEL_CLOSE_TIMEOUT_MS)
      await runDisposers(l.disposers)
      if (typeof l.mod.deactivate === 'function') {
        try {
          await withTimeout(Promise.resolve().then(() => l.mod.deactivate!()), DEACTIVATE_TIMEOUT_MS, 'deactivate()')
        } catch (e) {
          send({ t: 'log', plugin: l.spec.id, level: 'warn', text: `deactivate: ${errText(e).error}` })
        }
      }
    }
    for (const p of pending.values()) p.reject(new Error('插件宿主正在退出'))
    pending.clear()
    for (const line of lines.values()) line.close()
    lines.clear()
    send({ t: 'bye' })
    exit(0)
  }

  async function call(id: number, plugin: string, method: string, params: unknown): Promise<void> {
    if (method === HOST_PING) {
      send({ t: 'res', id, ok: true, value: { pong: true, plugins: loaded.map((l) => l.spec.id) } })
      return
    }
    try {
      const value = await dispatch(id, plugin, method, (params ?? {}) as Record<string, unknown>)
      send({ t: 'res', id, ok: true, value: value ?? null })
    } catch (e) {
      send({ t: 'res', id, ok: false, error: errText(e).error })
    } finally {
      inflight.delete(id)
    }
  }

  async function dispatch(id: number, plugin: string, method: string, p: Record<string, unknown>): Promise<unknown> {
    const r = reg.get(plugin)
    if (!r || !loaded.some((l) => l.spec.id === plugin)) throw new Error(`插件 ${plugin} 没在运行`)
    switch (method) {
      case CALL_TOOL: {
        const t = r.tools.get(String(p.name))
        if (!t) return { content: [{ type: 'text', text: `插件 ${plugin} 没有工具 ${String(p.name)}` }], isError: true } satisfies PluginToolResult
        const ac = new AbortController()
        inflight.set(id, ac)
        const input = p.input && typeof p.input === 'object' ? (p.input as Record<string, unknown>) : {}
        try {
          return toolResultOut(
            await t.run(input, {
              butler: p.butler === true,
              signal: ac.signal,
              ...(typeof p.session === 'string' ? { session: p.session } : {}),
              ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {})
            })
          )
        } catch (e) {
          return { content: [{ type: 'text', text: errText(e).error }], isError: true } satisfies PluginToolResult
        }
      }
      case CALL_TOOL_DESCRIBE: {
        if (!r.describe) return null
        const v = (await r.describe(String(p.tool), (p.input ?? {}) as Record<string, unknown>)) as DescribeResult
        return v && typeof v.title === 'string' && typeof v.summary === 'string' ? { title: v.title, summary: v.summary } : null
      }
      case CALL_SECTION:
        return r.integ?.section ? await r.integ.section(String(p.taskId)) : null
      case CALL_SETTINGS:
        if (!r.integ?.settings) throw new Error('这个插件没有设置卡')
        return await r.integ.settings()
      case CALL_LAYER:
        if (!r.integ?.layer) throw new Error('这个插件没有图层')
        return await r.integ.layer(String(p.start), String(p.end))
      case CALL_ACTION:
        if (!r.integ?.runAction) throw new Error('这个插件不接受动作')
        return await r.integ.runAction(p.req as Parameters<NonNullable<PluginIntegrationDef['runAction']>>[0])
      case CALL_PANEL_APPLIES:
      case CALL_PANEL_SHOW:
      case CALL_PANEL_HIDE:
      case CALL_PANEL_CLOSE:
      case CALL_PANEL_RENDER:
      case CALL_PANEL_ACTION:
        if (!r.panels) throw new Error(`插件 ${plugin} 没有面板`)
        return await r.panels.call(method, p)
      case CALL_CHIP: {
        const c = r.chips.get(String(p.id))
        if (!c) throw new Error(`插件 ${plugin} 现在没有这颗按钮:${String(p.id)}`)
        const v = (await c.run()) as PluginChipResult | null | undefined
        return {
          ...(typeof v?.message === 'string' ? { message: v.message } : {}),
          ...(typeof v?.ask === 'string' ? { ask: v.ask } : {})
        }
      }
      case CALL_JOB: {
        const j = r.jobs.get(String(p.id))
        if (!j) throw new Error(`插件 ${plugin} 现在没有这条后台任务:${String(p.id)}`)
        await j.run()
        return null
      }
      case CALL_ACCOUNT: {
        const a = r.accounts.get(String(p.id))
        if (!a) throw new Error(`插件 ${plugin} 现在没有这种接入方式:${String(p.id)}`)
        const acct = (p.account ?? {}) as PluginGatewayAccount
        if (p.op === 'catalog' && a.fetchCatalog) return await a.fetchCatalog({ baseUrl: String(acct.baseUrl), token: String(acct.token) })
        if (p.op === 'usage' && a.fetchUsage) return await a.fetchUsage({ baseUrl: String(acct.baseUrl), token: String(acct.token) })
        if (p.op === 'login' && a.login) {
          const v = await a.login.run()
          return v && typeof v.message === 'string' ? { message: v.message } : {}
        }
        throw new Error(`接入方式 ${String(p.id)} 不支持 ${String(p.op)}`)
      }
      case CALL_ATTENTION_RUN: {
        const fn = r.attnRuns.get(String(p.run))
        if (!fn) return { ok: false, error: `这个按钮(${String(p.run)})插件没接 —— 用 ctx.attention.onRun 登记` }
        const can = (p.can && typeof p.can === 'object' ? p.can : {}) as Record<string, unknown>
        const v = await fn(String(p.item), { butlerCan: (tool) => can[tool] === true })
        if (v && v.ok === false) return { ok: false, error: typeof v.error === 'string' ? v.error : '没办成' }
        return v && typeof v.ask === 'string' && v.ask.trim() ? { ok: true, ask: v.ask } : { ok: true }
      }
      case CALL_EVIDENCE_PROVIDE: {
        const fn = r.evidenceProvide
        if (!fn) return { items: [], notes: [] }
        const v = await fn(String(p.from), String(p.to))
        return { items: Array.isArray(v?.items) ? v.items : [], notes: Array.isArray(v?.notes) ? v.notes : [] }
      }
      case CALL_FOREGROUND: {
        // 原样交回去,消毒在主进程那头(bridge 的 sanitizeForeground):宿主里的东西一律不可信。
        const fn = r.foregroundProvide
        if (!fn) return null
        return (await fn()) ?? null
      }
      case CALL_DRAFT_SEND: {
        const fn = r.draftSend
        if (!fn) return { ok: false, error: '插件没接发送(ctx.drafts.onSend)' }
        const v = await fn(p.draft as PluginDraft, String(p.text ?? ''))
        if (!v || v.ok !== true) return { ok: false, error: v && typeof v.error === 'string' ? v.error : '没发成' }
        return { ok: true, ...(typeof v.where === 'string' ? { where: v.where } : {}), ...(typeof v.hint === 'string' ? { hint: v.hint } : {}) }
      }
      case CALL_QUIT: {
        // 一条抛了不挡后面的:退出路上每个收尾都要有机会跑。逆序 —— 后登记的先收(同 onDispose)。
        const errs: string[] = []
        for (const fn of [...r.quitFns].reverse()) {
          try {
            await fn()
          } catch (e) {
            errs.push(errText(e).error)
          }
        }
        if (errs.length) throw new Error(errs.join(';'))
        return null
      }
    }
    throw new Error(`宿主不认识的调用:${plugin}/${method}`)
  }

  function onEvent(plugin: string, name: string, payload: unknown): void {
    const r = reg.get(plugin)
    if (!r) return
    if (name === EVENT_AGENT_PROGRESS) {
      const p = (payload ?? {}) as { run?: unknown; text?: unknown }
      try {
        if (typeof p.text === 'string') r.agentRuns.get(String(p.run))?.(p.text)
      } catch (e) {
        send({ t: 'log', plugin, level: 'warn', text: `agent.read 的 onProgress: ${errText(e).error}` })
      }
      return
    }
    if (name === EVENT_TASKS_CHANGED) {
      r.tasks = payload as PluginTasksView
      for (const fn of [...r.taskSubs]) {
        try {
          fn()
        } catch (e) {
          send({ t: 'log', plugin, level: 'warn', text: `tasks.onChanged: ${errText(e).error}` })
        }
      }
    }
    // tasks.changed 在 events.on 里不带载荷(新快照已经进了 snapshot())。
    const arg = name === EVENT_TASKS_CHANGED ? undefined : payload
    for (const fn of [...(r.eventSubs.get(name) ?? [])]) {
      try {
        fn(arg)
      } catch (e) {
        send({ t: 'log', plugin, level: 'warn', text: `events.on(${name}): ${errText(e).error}` })
      }
    }
  }

  return {
    onMessage(msg, given) {
      switch (msg.t) {
        case 'init':
          void init(msg.plugins, given ?? [])
          return
        case 'go': {
          const w = goWaiters.get(msg.plugin)
          goWaiters.delete(msg.plugin)
          w?.()
          return
        }
        case 'call':
          void call(msg.id, msg.plugin, msg.method, msg.params)
          return
        case 'event':
          onEvent(msg.plugin, msg.name, msg.payload)
          return
        case 'cancel':
          inflight.get(msg.id)?.abort()
          return
        case 'shutdown':
          void shutdown()
          return
      }
    },
    attribute(stack) {
      if (!stack) return null
      // 最长前缀优先:一个插件目录可能是另一个的前缀(foo 和 foo-bar)。
      const hit = [...specs].sort((a, b) => b.dir.length - a.dir.length).find((s) => stack.includes(s.dir + '/') || stack.includes(s.dir + '\\'))
      return hit ? hit.id : null
    }
  }
}
