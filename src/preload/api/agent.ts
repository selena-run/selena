// `agent` namespace factory for window.api. Returns the object bound to SelenaApi['agent'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { AgentEvent, AgentQuestion, PermissionRequest, SessionListing, SudoAskpassRequest, TranscriptLoad } from '../../shared/agent'
import type { HostExecTabInfo, HostSyncInfo, LiveLevels, LiveSession, NewTabStub, TabPast } from '../../shared/api/agent'
import type { SelenaApi } from '../../shared/api'
import type { TabOptionsPatch } from '../../shared/remote'
import { coerceTabOptionsPatch } from '../../shared/remote'
import { isHarnessRuntime } from '../../shared/engines'
import { isAgentEvent, isAgentQuestion, isPermissionRequest, isSudoAskpassRequest } from '../guards'
import { CH } from '../../shared/api/channels'

/** P4-7(2026-09-06):`agent:prompt-resolved` 以前是 `(_e, info) => fn(info)` —— `info` 的类型
 *  标注哄的是 tsc,IPC 那头真给的是 `unknown`。导出成独立函数是为了能不 mock `electron` 直接测。
 *  `behavior`(2026-10-15 补,可选):只有 kind==='perm' 的答案才带,方案确认(`tab.plan`)靠它
 *  分清「批准」和「要求调整」,别的卡(`t.perms`/`t.asks`)不看这个字段,缺席不影响它们摘卡。 */
export function coercePromptResolved(value: unknown): { requestId: string; by: string; behavior?: string } | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['requestId'] !== 'string' || typeof o['by'] !== 'string') return null
  return { requestId: o['requestId'], by: o['by'], ...(typeof o['behavior'] === 'string' ? { behavior: o['behavior'] } : {}) }
}

function coerceTabPast(value: unknown): TabPast | null {
  const o = (value ?? {}) as Record<string, unknown>
  return typeof o['sessionId'] === 'string' && o['sessionId'] && Number.isInteger(o['items'])
    ? { sessionId: o['sessionId'], items: o['items'] as number }
    : null
}

/** 同上,手机新开的对话存根(`agent:tab-created` 广播 + `adoptTabs` 认领两条路同一份)。
 *  `createdAt` 缺席(老版本主进程)时不补——让渲染层自己的 `emptyTab` 默认值兜底。
 *  `sessionId` / `title`:没窗口时跑过的那段、从历史里接回来的那段会带,空串当没有。 */
export function coerceTabCreatedStub(
  value: unknown
): NewTabStub | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['id'] !== 'string' || typeof o['projectId'] !== 'string') return null
  const past = coerceTabPast(o['past'])
  return {
    id: o['id'],
    projectId: o['projectId'],
    ...(typeof o['createdAt'] === 'string' ? { createdAt: o['createdAt'] } : {}),
    ...(typeof o['sessionId'] === 'string' && o['sessionId'] ? { sessionId: o['sessionId'] } : {}),
    ...(typeof o['title'] === 'string' && o['title'] ? { title: o['title'] } : {}),
    ...(typeof o['model'] === 'string' && o['model'] ? { model: o['model'] } : {}),
    ...(past ? { past } : {}),
    ...(o['activate'] === true ? { activate: true as const } : {})
  }
}

/**
 * `adoptTabMeta` 的单条:id 得是非空字符串;sessionId / title 形状不对就丢那个字段(sessionId 会
 * 原样变成下一轮的 resume),两个都没了就整条丢掉。
 */
export function coerceTabMetaNote(value: unknown): { id: string; sessionId?: string; title?: string } | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['id'] !== 'string' || !o['id']) return null
  const sessionId = typeof o['sessionId'] === 'string' && o['sessionId'] ? o['sessionId'] : undefined
  const title = typeof o['title'] === 'string' && o['title'] ? o['title'] : undefined
  if (!sessionId && !title) return null
  return { id: o['id'], ...(sessionId ? { sessionId } : {}), ...(title ? { title } : {}) }
}

/**
 * 宿主执行那条「多起了一路」的广播。载荷来自主进程自己的 broadcast,但仍然逐字段校形状:
 * 这条 IPC 的另一头会变成一个 `<TerminalPanel termId=…>`,形状漂了就是一个挂在空 id 上的
 * 空面板。
 *
 * ⚠️ `runId`/`command` **缺席就退回空串,不整条丢掉**。它俩只影响"这一路能不能认到那张
 *    工具卡"(认不到就退回底部面板那条老路);而 `termId` 缺了才是真的画不出东西。老节点/
 *    老版本 main 少给这两个字段时,宁可少一个联动,也不该让那一路 pty 在界面上整个消失。
 */
export function coerceHostExecTab(value: unknown): HostExecTabInfo | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['termId'] !== 'string' || !o['termId']) return null
  if (typeof o['projectId'] !== 'string' || typeof o['label'] !== 'string' || typeof o['kind'] !== 'string') return null
  return {
    termId: o['termId'],
    projectId: o['projectId'],
    runId: typeof o['runId'] === 'string' ? o['runId'] : '',
    command: typeof o['command'] === 'string' ? o['command'] : '',
    label: o['label'],
    kind: o['kind'],
    longRunning: o['longRunning'] === true
  }
}

/**
 * 同步那一步的进展。这条的用途只有一行字(「同步中…」/「已同步 · 1.2s」),所以校验只卡住
 * **会画出假话**的那部分:`phase` 必须是三个字面量之一(漂了就整条丢掉,宁可不画),`ms`
 * 必须是有限的非负数(`NaN`/`Infinity` 进了 `toFixed` 就是 "NaN秒")。
 *
 * `runId`/`command` 和 tab 那条同一套口径:缺席退空串,不整条丢 —— 顶多认不到卡。
 */
export function coerceHostSync(value: unknown): HostSyncInfo | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  const phase = o['phase']
  if (phase !== 'syncing' && phase !== 'synced' && phase !== 'reused') return null
  const ms = o['ms']
  return {
    phase,
    ...(typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? { ms } : {}),
    ...(o['first'] === true ? { first: true } : {}),
    runId: typeof o['runId'] === 'string' ? o['runId'] : '',
    command: typeof o['command'] === 'string' ? o['command'] : ''
  }
}

/**
 * `agent:live-prompts` 的回包(S3,2026-11-07):主进程给的是 pending 表里那几份
 * `{ channel, payload }` 原样,这里按通道分拣,逐张过和 onPermissionRequest / onQuestion
 * **同一套** guard —— 补拉这条路不能比实时那条宽。
 *
 * 多卡一道 `runId` 是字符串:guard 不查它(实时那条路靠 `t.id === req.runId` 自然落空),而补拉
 * 那条要把落不下的卡报出来,一个非字符串的 runId 只会被报成一句看不懂的 "undefined"。
 * 别的通道(sudo 密码卡等)一律不收,即使主进程那头哪天放进来了:它们有自己的 UI,混进 perms
 * 就是一张形状对不上的卡。单张坏了只丢那一张,不连累同一批里好的。
 */
export function coerceLivePrompts(value: unknown): { perms: PermissionRequest[]; asks: AgentQuestion[] } {
  const perms: PermissionRequest[] = []
  const asks: AgentQuestion[] = []
  if (!Array.isArray(value)) return { perms, asks }
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const { channel, payload } = entry as { channel?: unknown; payload?: unknown }
    if (!payload || typeof (payload as { runId?: unknown }).runId !== 'string') continue
    if (channel === CH.agent.permissionRequest && isPermissionRequest(payload)) perms.push(payload)
    else if (channel === CH.agent.question && isAgentQuestion(payload)) asks.push(payload)
  }
  return { perms, asks }
}

/** `agent:live-sessions` 的回包。逐条过,坏一条只丢那一条:丢掉的那段按项目绑的引擎判,和没有活会话一样。 */
export function coerceLiveSessions(value: unknown): LiveSession[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((e: unknown) => {
    const { runId, runtime } = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
    return typeof runId === 'string' && runId && isHarnessRuntime(runtime) ? [{ runId, runtime }] : []
  })
}

/**
 * `agent:live-levels` 的回包(见 shared/api 的 LiveLevels)。逐条过,坏一条只丢那一条:
 *  · `runId` 必须是非空字符串 —— 落不到任何标签上的条目没有意义;
 *  · `since` 必须是有限正数,否则那条 busy 整条不要(渲染层拿它当计时起点,`NaN` 进去就是
 *    「NaN 分钟」);
 *  · 后台清单里 `taskId` 不是字符串的那件丢掉;另两个字段缺了退空串(只影响悬停提示的措辞,
 *    不影响"有几件"这个判据)。丢完变空的那段对话整条不要 —— 空清单在渲染层的意思是"没活",
 *    那是 `bg-tasks` 电平自己才有资格说的话。
 */
export function coerceLiveLevels(value: unknown): LiveLevels {
  const out: LiveLevels = { busy: [], bg: [] }
  if (!value || typeof value !== 'object') return out
  const o = value as Record<string, unknown>
  if (Array.isArray(o['busy'])) {
    for (const e of o['busy'] as unknown[]) {
      if (!e || typeof e !== 'object') continue
      const { runId, since } = e as Record<string, unknown>
      if (typeof runId !== 'string' || !runId) continue
      if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) continue
      out.busy.push({ runId, since })
    }
  }
  if (Array.isArray(o['bg'])) {
    for (const e of o['bg'] as unknown[]) {
      if (!e || typeof e !== 'object') continue
      const { runId, tasks } = e as Record<string, unknown>
      if (typeof runId !== 'string' || !runId || !Array.isArray(tasks)) continue
      const list: LiveLevels['bg'][number]['tasks'] = []
      for (const t of tasks as unknown[]) {
        if (!t || typeof t !== 'object') continue
        const r = t as Record<string, unknown>
        if (typeof r['taskId'] !== 'string') continue
        list.push({
          taskId: r['taskId'],
          taskType: typeof r['taskType'] === 'string' ? r['taskType'] : '',
          description: typeof r['description'] === 'string' ? r['description'] : ''
        })
      }
      if (list.length) out.bg.push({ runId, tasks: list })
    }
  }
  return out
}

export function createAgentApi(): SelenaApi['agent'] {
  return {
    /** Send one user turn into the tab's live streaming session. Fire-and-forget. */
    send: (tabId, prompt, options): void => {
      ipcRenderer.send(CH.agent.send, tabId, prompt, options)
    },

    /** composer 那颗 MCP chip 拨一下(§6.5.7 的会话层,热切换)。 */
    setMcp: (tabId, serverId, enabled, allOverrides) =>
      ipcRenderer.invoke(CH.agent.setMcp, tabId, serverId, enabled, allOverrides),

    /** 会话级「全放行」开关。状态变化经 onEvent 的 `session-allow-all` 回来。 */
    setAllowAll: (tabId, on) => ipcRenderer.invoke(CH.agent.setAllowAll, tabId, on),
    allowAllList: async () => {
      const ids: unknown = await ipcRenderer.invoke(CH.agent.allowAllList)
      return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
    },

    /** 撞限后的到点续跑。状态变化经 onEvent 的 `auto-resume` 回来。 */
    autoResumeList: async () => {
      const raw: unknown = await ipcRenderer.invoke(CH.agent.autoResumeList)
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (x): x is { tabId: string; at: number } =>
          !!x && typeof x === 'object' && typeof (x as { tabId?: unknown }).tabId === 'string' && typeof (x as { at?: unknown }).at === 'number'
      )
    },
    autoResumeCancel: async (tabId) => {
      await ipcRenderer.invoke(CH.agent.autoResumeCancel, tabId)
    },
    autoResumeNow: async (tabId) => {
      await ipcRenderer.invoke(CH.agent.autoResumeNow, tabId)
    },

    /** Gracefully interrupt the tab's current turn. Fire-and-forget. */
    interrupt: (tabId): void => {
      ipcRenderer.send(CH.agent.interrupt, tabId)
    },

    /** Discard the tab's session. Fire-and-forget. */
    closeSession: (tabId): void => {
      ipcRenderer.send(CH.agent.closeSession, tabId)
    },

    /**
     * Subscribe to the structured agent event stream. Returns an unsubscribe fn.
     * The listener is wrapped so the raw Electron event object (incl. event.sender)
     * is stripped before the page callback ever sees it, and malformed payloads
     * are dropped.
     */
    onEvent: (callback: (event: AgentEvent, seq: number) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown, seq: unknown): void => {
        if (isAgentEvent(value)) callback(value, typeof seq === 'number' ? seq : 0)
      }
      ipcRenderer.on(CH.agent.event, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.event, listener)
      }
    },

    /** Subscribe to permission prompts for dangerous tool calls. Returns an unsubscribe fn. */
    onPermissionRequest: (callback: (request: PermissionRequest) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (isPermissionRequest(value)) callback(value)
      }
      ipcRenderer.on(CH.agent.permissionRequest, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.permissionRequest, listener)
      }
    },

    /** 某张卡已经被答掉了(可能是别的屏幕,也可能是这一轮被中断)—— 把它撤掉。 */
    onPromptResolved: (fn: (info: { requestId: string; by: string; behavior?: string }) => void) => {
      const listener = (_e: unknown, value: unknown): void => {
        const info = coercePromptResolved(value)
        if (info) fn(info)
      }
      ipcRenderer.on(CH.agent.promptResolved, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.promptResolved, listener)
      }
    },
    /**
     * 宿主执行多起了一路 pty。**不是输出流** —— 输出走的是终端那条道(main 的 pty 直接写给
     * 那个 termId),这里只报"多了一路,你去挂上它"。渲染层按 `longRunning` 分流:长跑的进
     * 底部面板,短命令挂进时间线上那张工具卡。形状校验见 {@link coerceHostExecTab}。
     */
    onHostExecTab: (fn: (tab: HostExecTabInfo) => void) => {
      const listener = (_e: unknown, value: unknown): void => {
        const tab = coerceHostExecTab(value)
        if (tab) fn(tab)
      }
      ipcRenderer.on(CH.hostExec.tab, listener)
      return () => {
        ipcRenderer.removeListener(CH.hostExec.tab, listener)
      }
    },
    /**
     * 同步那一步的进展。**在 pty 之前**就会来(那段时间界面上一个字都没有,大仓库上它是
     * 秒级的),所以它和上面那条是两条通道、不能合并。形状校验见 {@link coerceHostSync}。
     */
    onHostExecSync: (fn: (info: HostSyncInfo) => void) => {
      const listener = (_e: unknown, value: unknown): void => {
        const info = coerceHostSync(value)
        if (info) fn(info)
      }
      ipcRenderer.on(CH.hostExec.sync, listener)
      return () => {
        ipcRenderer.removeListener(CH.hostExec.sync, listener)
      }
    },
    /** 这个窗口关着的时候发生的事(手机在用)。挂载时问一次。 */
    catchUp: () => ipcRenderer.invoke(CH.agent.catchUp),
    /** 此刻还开着的权限卡 / 澄清卡 —— 新渲染层 hydrate 完问一次。形状校验见 {@link coerceLivePrompts}。 */
    livePrompts: async () => coerceLivePrompts(await ipcRenderer.invoke(CH.agent.livePrompts)),
    /** 「在跑」+「后台还有活」两条电平的现值 —— 新渲染层 hydrate 完问一次。见 {@link coerceLiveLevels}。 */
    liveLevels: async () => coerceLiveLevels(await ipcRenderer.invoke(CH.agent.liveLevels)),
    /** 此刻活着的会话各跑在哪个引擎上。见 {@link coerceLiveSessions}。 */
    liveSessions: async () => coerceLiveSessions(await ipcRenderer.invoke(CH.agent.liveSessions)),
    /** 手机在没有窗口时新开的对话 —— 认领一次(取走即清)。 */
    adoptTabs: async () => {
      const raw: unknown = await ipcRenderer.invoke(CH.agent.adoptTabs)
      return Array.isArray(raw) ? raw.map(coerceTabCreatedStub).filter((s) => s !== null) : []
    },
    /** 手机新开了一段对话(这个窗口开着的时候)。 */
    onTabCreated: (fn: (stub: NewTabStub) => void) => {
      const listener = (_e: unknown, value: unknown): void => {
        const stub = coerceTabCreatedStub(value)
        if (stub) fn(stub)
      }
      ipcRenderer.on(CH.agent.tabCreated, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.tabCreated, listener)
      }
    },
    /** 手机在没有窗口时关掉的那些对话 —— 认领一次(取走即清)。 */
    adoptClosedTabs: () => ipcRenderer.invoke(CH.agent.adoptClosedTabs),
    /** 手机关掉了一段对话(这个窗口开着的时候)。 */
    onTabClosed: (fn: (id: string) => void) => {
      const listener = (_e: unknown, payload: { id?: unknown }): void => {
        if (typeof payload?.id === 'string') fn(payload.id)
      }
      ipcRenderer.on(CH.agent.tabClosed, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.tabClosed, listener)
      }
    },
    /** 手机在没有窗口时改的那些档位 —— 认领一次(取走即清)。 */
    adoptTabOptions: () => ipcRenderer.invoke(CH.agent.adoptTabOptions),
    /** `tabs[]` 里已有的对话在没有窗口时换上的会话 id / 标题 —— 认领一次(取走即清)。 */
    adoptTabMeta: async () => {
      const raw: unknown = await ipcRenderer.invoke(CH.agent.adoptTabMeta)
      return Array.isArray(raw) ? raw.map(coerceTabMetaNote).filter((s) => s !== null) : []
    },
    /**
     * 手机改了某段对话的档位(这个窗口开着的时候)。**只收给了的那几个字段**(缺席 = 别动它,
     * 同 TabOptionsPatch 的规矩)—— 逐字段 coerce,不是 `patch as TabOptionsPatch` 整坨硬转,
     * 认不出的枚举一律丢那个字段而不是塞默认值。`coerceTabOptionsPatch` 是这份规矩唯一的真相,
     * `phone-tab-options.ts` 攒盘上存根时也是它(P4-7,2026-09-06 之前两处各抄一遍)。
     */
    onTabOptions: (fn: (patch: TabOptionsPatch) => void) => {
      const listener = (_e: unknown, value: unknown): void => {
        const patch = coerceTabOptionsPatch(value)
        if (patch) fn(patch)
      }
      ipcRenderer.on(CH.agent.tabOptions, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.tabOptions, listener)
      }
    },
    /** Answer a permission prompt. Fire-and-forget; the main process is waiting. */
    respondPermission: (requestId, decision): void => {
      ipcRenderer.send(CH.agent.permissionResponse, requestId, decision)
    },

    /** Subscribe to Claude's multiple-choice clarifications. Returns an unsubscribe fn. */
    onQuestion: (callback: (question: AgentQuestion) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (isAgentQuestion(value)) callback(value)
      }
      ipcRenderer.on(CH.agent.question, listener)
      return () => {
        ipcRenderer.removeListener(CH.agent.question, listener)
      }
    },

    /** Answer a clarification. Fire-and-forget; the main process is waiting. */
    respondQuestion: (requestId, answer): void => {
      ipcRenderer.send(CH.agent.questionResponse, requestId, answer)
    },

    /** Subscribe to sudo-password prompts. Independent of onPermissionRequest — see contract doc. */
    onSudoAskpassRequest: (callback: (request: SudoAskpassRequest) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, value: unknown): void => {
        if (isSudoAskpassRequest(value)) callback(value)
      }
      ipcRenderer.on(CH.sudoAskpass.request, listener)
      return () => {
        ipcRenderer.removeListener(CH.sudoAskpass.request, listener)
      }
    },

    /** Answer a sudo-password prompt. Fire-and-forget; the main process is waiting. */
    respondSudoAskpass: (requestId, password, remember): void => {
      ipcRenderer.send(CH.sudoAskpass.response, requestId, password, remember === true)
    },
    provideSecret: (tabId, name, value, remember) => ipcRenderer.invoke(CH.secrets.provide, tabId, name, value, remember === true),
    listRememberedSecrets: () => ipcRenderer.invoke(CH.secrets.listRemembered),
    forgetRememberedSecret: (name) => ipcRenderer.invoke(CH.secrets.forgetRemembered, name),

    /** Fetch claude.ai plan usage (rate-limit windows) for the usage bar. */
    getUsage: () => ipcRenderer.invoke(CH.agent.usage),
    getEngineUsage: (projectId: string) => ipcRenderer.invoke(CH.agent.engineUsage, projectId),
    getEngineDailyUsage: (projectId: string) => ipcRenderer.invoke(CH.agent.engineDailyUsage, projectId),

    /** 近 7 天 token 明细(详情面板 / 设置页用量分区)。数据源和 getUsage 不同,见契约里的说明。 */
    usageDetail: (source) => ipcRenderer.invoke(CH.agent.usageDetail, source),

    /** 重置券(礼盒)。不走会话,见契约里的说明。 */
    resetVouchers: () => ipcRenderer.invoke(CH.agent.resetVouchers),

    /** Roll the tab's project files back to a checkpoint (S6). `ctx` 只在这个标签还没有
     *  活会话时用得上(历史标签)—— 见契约里 RewindContext 的说明。 */
    rewind: (tabId, userMessageId, ctx) => ipcRenderer.invoke(CH.agent.rewind, tabId, userMessageId, ctx),
    rewindPreview: (tabId, userMessageId, ctx) =>
      ipcRenderer.invoke(CH.agent.rewindPreview, tabId, userMessageId, ctx),
    fork: (tabId, userMessageId, title, ctx, opts) => ipcRenderer.invoke(CH.agent.fork, tabId, userMessageId, title, ctx, opts),

    /** Past sessions of the current project (for the history browser). `limit` 不给就是主进程的默认 30。 */
    sessions: (limit): Promise<SessionListing> => ipcRenderer.invoke(CH.agent.sessions, limit),
    /** 三态:有正文 / 那台机器上没这段记录(items:null)/ 读不到那台引擎(error)。 */
    sessionTranscript: (sessionId, projectId): Promise<TranscriptLoad> =>
      ipcRenderer.invoke(CH.agent.sessionTranscript, sessionId, projectId),

    /** Rename a past session (custom title; '' clears the override). */
    renameSession: (sessionId, title): Promise<{ ok: boolean; title: string | null }> =>
      ipcRenderer.invoke(CH.agent.sessionRename, sessionId, title),
    /** Replace a past session's tags (user override in the history sidebar). */
    retagSession: (sessionId, tags): Promise<string[]> =>
      ipcRenderer.invoke(CH.agent.sessionRetag, sessionId, tags),
    /** Permanently delete a past session's transcript log. `error` = 那台引擎够不着(没删掉)。 */
    deleteSession: (sessionId): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(CH.agent.sessionDelete, sessionId),

    /** Selectable models from the live session (E14), else this account's cached list;
     *  null → nothing was ever asked for this account, keep the static fallback. */
    models: (tabId, accountId, runtime, projectId) => ipcRenderer.invoke(CH.agent.models, tabId, accountId, runtime, projectId),

    /** Recent raw SDK messages of the tab's session (「技术信息」面板, E17). */
    rawLog: (tabId) => ipcRenderer.invoke(CH.agent.rawLog, tabId),
    contextUsage: (tabId) => ipcRenderer.invoke(CH.agent.contextUsage, tabId),
    stopTask: (tabId, taskId) => ipcRenderer.invoke(CH.agent.stopTask, tabId, taskId),
    sideQuestion: (tabId, reqId, question, history) => ipcRenderer.invoke(CH.agent.sideQuestion, tabId, reqId, question, history),
    sideCancel: (tabId, reqId) => ipcRenderer.invoke(CH.agent.sideCancel, tabId, reqId),

    /** 这条引擎上次报的斜杠命令(`/` 菜单的冷启动兜底);省略 harnessId = 本机。 */
    commandsCache: (harnessId) => ipcRenderer.invoke(CH.agent.commandsCache, harnessId)
  }
}
