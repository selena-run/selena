// 插件系统的总调度:扫描 → 算计划 → 起 / 换 / 停宿主进程 → 汇总成给设置页的快照。
//
// 所有外部依赖(路径、进程、存盘、计时器)都从 deps 进来,所以单测能在裸 node 里跑完整个状态机,
// 包括「宿主崩了」「连续崩三次停自动重启」。electron 那一层的接线在 index.ts。
//
// ── 几条行为约定(设置页的文案依赖它们)─────────────────────────────────────────────
// · 启用的插件集合一变就**整个重启宿主**,不做单个插件热卸载。理由:Node 里 require 过的模块
//   卸不干净(定时器、子进程、全局监听都可能留着),「关掉了但其实还在跑」比「其他插件跟着重启
//   一下」坏得多。代价:开关一个插件,别的插件的 activate 会再跑一遍。
// · 宿主自己崩了:正在 activate 的那个插件被隔离(这一段里不再自动加载),其余的按 1s/2s/4s
//   退避重启;60 秒内崩满 3 次就停下来等人点「重启插件宿主」。隔离和计数在手动重启 / 开关那个
//   插件时清掉。
// · 不让插件默默消失:任何一个起不来的插件,快照里都带 problem(原因 + 原文)。

import type {
  PluginCapability,
  PluginHostInfo,
  PluginInfo,
  PluginProblem,
  PluginsSnapshot
} from '../../shared/plugins'
import { makeGate, type ApiTable } from './capabilities'
import type { HostExitInfo, HostProc, HostSession } from './host-session'
import { startHostSession } from './host-session'
import { dependentsOf, planPlugins, type Discovered, type Plan } from './plan'
import type { HostPluginSpec } from './protocol'
import type { ScanRoots } from './scan'
import { resolve } from 'node:path'

export interface PluginSettings {
  /** 用户的开关。没有记录的按 plan.ts 的默认值。 */
  enabled: Record<string, boolean>
  /** 「本地目录」来源:开发中的插件,不拷贝,直接从这里加载并监听改动。 */
  devPaths: string[]
}

export interface ManagerDeps {
  apiVersion: string
  platform: string
  /** SELENA_NO_PLUGINS=1:整个插件系统不加载(插件把东西弄坏了时的退路)。 */
  safeMode: boolean
  roots: (settings: PluginSettings) => ScanRoots
  scan: (roots: ScanRoots) => Discovered[]
  loadSettings: () => PluginSettings
  saveSettings: (s: PluginSettings) => void
  storagePathOf: (id: string) => string
  spawn: () => HostProc
  api: ApiTable
  onSnapshot: (s: PluginsSnapshot) => void
  /** 一个插件不再运行了(激活失败 / 宿主换代 / 宿主崩了 / 关掉)。桥在这里摘它挂在核心上的东西。 */
  onPluginDown?: (id: string) => void
  /** 一个插件激活成功(每一代宿主都会再来一次)。 */
  onPluginUp?: (id: string) => void
  log: (plugin: string | null, level: 'info' | 'warn' | 'error', text: string) => void
  /**
   * 宿主连崩停掉了(不再自动重启,等人点「重启插件进程」)。以前只写一行日志,它挂的设置页、集成、
   * chip 一声不响全没了(0-11)。index.ts 在这里发通知。
   */
  onHostStopped?: (info: { crashes: number; code: number | null; stderrTail?: string }) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

type RunState = { state: 'starting' | 'active' } | { state: 'failed'; problem: PluginProblem }

export const CRASH_WINDOW_MS = 60_000
export const CRASH_LIMIT = 3

export interface PluginManager {
  /** 重新扫描并按需重启宿主。`force` = 不管名单变没变都重启(开发目录改了、手动重启)。 */
  refresh(opts?: { force?: boolean }): Promise<void>
  snapshot(): PluginsSnapshot
  setEnabled(id: string, on: boolean): Promise<void>
  /** 手动重启:清掉隔离和崩溃计数。 */
  restartHost(): Promise<void>
  addDevPath(dir: string): Promise<void>
  removeDevPath(dir: string): Promise<void>
  /**
   * 卸掉 `dir` 这一份已安装的。`rm` 负责删目录;删不掉就抛,开关恢复原样。
   * 返回它的 id,和同一个 id 还有没有别的已安装目录。
   */
  uninstall(dir: string, rm: (d: Discovered) => void): Promise<{ id: string; installedLeft: boolean }>
  /** 主进程调插件(ping,以及第 2 期起插件注册的 handler)。 */
  call(plugin: string, method: string, params?: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
  /** 推一条事件给宿主里的插件(没宿主就丢)。 */
  notify(plugin: string, name: string, payload: unknown): void
  /** 当前这一代宿主里这个插件的能力;不在加载名单里(或激活失败)= null。 */
  capsOf(id: string): readonly PluginCapability[] | null
  /** 当前这一代宿主的加载名单(激活失败的已剔除)。 */
  running(): string[]
  /** 当前这一代宿主把名单全部处理完(或没有宿主)时 resolve。 */
  whenSettled(): Promise<void>
  discovered(): Discovered[]
  /**
   * 当前的计划(谁启用了、谁有问题)。**同步**:还没扫过盘就当场扫一次 —— 开机建窗口时要按它
   * 决定首帧底色(插件皮的 `bootBg`),那时第一次 refresh 还排在微任务里没跑。
   */
  plan(): Plan
  settings(): PluginSettings
  /** 退出 app 时调。之后不再自动重启。 */
  shutdown(): Promise<void>
}

export function createPluginManager(deps: ManagerDeps): PluginManager {
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))

  let settings = deps.loadSettings()
  let discovered: Discovered[] = []
  let plan: Plan = { plugins: [], runOrder: [] }
  const quarantine = new Map<string, { dir: string; problem: PluginProblem }>()
  let session: HostSession | null = null
  let sessionSig = ''
  /** 当前这一代宿主的加载名单:id → 能力。能力闸只认这张表。 */
  let sessionCaps = new Map<string, readonly PluginCapability[]>()
  const runState = new Map<string, RunState>()
  let host: PluginHostInfo = { state: deps.safeMode ? 'safe-mode' : 'idle', crashes: 0 }
  let crashTimes: number[] = []
  let restartTimer: unknown = null
  let settled = true
  const settleWaiters: Array<() => void> = []
  let closing = false
  /** refresh 串行化:开关连点两下不能起两个宿主。 */
  let chain: Promise<void> = Promise.resolve()

  const gate = makeGate(deps.api, (id) => sessionCaps.get(id) ?? null)

  function markSettled(): void {
    settled = true
    for (const w of settleWaiters.splice(0)) w()
  }

  let emitQueued = false
  function emit(): void {
    if (emitQueued) return
    emitQueued = true
    queueMicrotask(() => {
      emitQueued = false
      deps.onSnapshot(snapshot())
    })
  }

  /** 外观插件(没有 `main`)不进宿主:没有代码可跑。它们「启用且没问题」就算在用(见 infoOf)。 */
  const hasCode = (d: Discovered): boolean => d.manifest?.main !== undefined

  function specOf(d: Discovered): HostPluginSpec {
    const m = d.manifest!
    return {
      id: m.id,
      version: m.version,
      dir: d.dir,
      main: resolve(d.dir, m.main!),
      storagePath: deps.storagePathOf(m.id),
      capabilities: m.capabilities,
      // 依赖外观插件的那一条不交给宿主:它不在宿主的加载名单里,宿主会把它当「依赖没起来」。
      // 它启用、没问题这件事 plan.ts 已经核过了。
      requires: (m.requires ?? []).filter((r) => discovered.some((x) => x.id === r && hasCode(x)))
    }
  }

  function sigOf(specs: HostPluginSpec[]): string {
    return JSON.stringify(specs.map((s) => [s.id, s.version, s.main, s.capabilities, s.requires]))
  }

  function recompute(): void {
    plan = planPlugins({ discovered, enabled: settings.enabled, platform: deps.platform, apiVersion: deps.apiVersion, quarantine })
  }

  let scanned = false
  function replan(): void {
    scanned = true
    discovered = deps.scan(deps.roots(settings))
    recompute()
  }

  function dropAll(): void {
    const ids = [...sessionCaps.keys()]
    sessionCaps = new Map()
    for (const id of ids) {
      try {
        deps.onPluginDown?.(id)
      } catch (e) {
        deps.log(id, 'warn', `摘除失败:${(e as Error).message}`)
      }
    }
  }

  async function stopSession(): Promise<void> {
    const s = session
    session = null
    sessionSig = ''
    dropAll()
    runState.clear()
    if (s) await s.stop()
  }

  function onExit(gen: HostSession, info: HostExitInfo): void {
    if (info.expected || gen !== session) return
    // 自己死的。
    session = null
    sessionSig = ''
    dropAll()
    host = { ...host, lastExit: { code: info.code, at: now(), stderrTail: info.stderrTail } }
    if (info.activating) {
      quarantine.set(info.activating, {
        dir: plan.runOrder.find((d) => d.id === info.activating)?.dir ?? '',
        problem: {
          kind: 'host',
          message: `加载它的时候插件进程退出了(退出码 ${info.code ?? '无'}),这一段里不再自动加载;点「重启插件进程」或把它关了再开会重试`,
          ...(info.stderrTail ? { detail: info.stderrTail } : {})
        }
      })
      // 不重扫盘,只让快照立刻带上隔离原因(否则退避期间它一直显示「启动中」)。
      recompute()
    }
    deps.log(info.activating, 'error', `插件宿主进程意外退出(退出码 ${info.code ?? '无'})${info.activating ? `,当时正在加载 ${info.activating}` : ''}`)
    runState.clear()
    const t = now()
    crashTimes = [...crashTimes.filter((x) => t - x < CRASH_WINDOW_MS), t]
    host = { ...host, crashes: host.crashes + 1 }
    markSettled()
    if (closing) return
    if (crashTimes.length >= CRASH_LIMIT) {
      host = { ...host, state: 'stopped' }
      deps.log(null, 'error', `插件宿主 ${CRASH_WINDOW_MS / 1000} 秒内崩了 ${crashTimes.length} 次,停止自动重启`)
      try {
        deps.onHostStopped?.({ crashes: crashTimes.length, code: info.code, ...(info.stderrTail ? { stderrTail: info.stderrTail } : {}) })
      } catch (e) {
        deps.log(null, 'warn', `宿主停掉的通知没发出去:${(e as Error).message}`)
      }
      emit()
      return
    }
    host = { ...host, state: 'restarting' }
    const delay = 1000 * 2 ** (crashTimes.length - 1)
    restartTimer = setTimer(() => {
      restartTimer = null
      void refresh({ force: true })
    }, delay)
    emit()
  }

  function startSession(specs: HostPluginSpec[]): void {
    settled = false
    sessionSig = sigOf(specs)
    sessionCaps = new Map(specs.map((s) => [s.id, s.capabilities]))
    runState.clear()
    for (const s of specs) runState.set(s.id, { state: 'starting' })
    let gen: HostSession | null = null
    gen = startHostSession({
      spawn: deps.spawn,
      apiVersion: deps.apiVersion,
      specs,
      handleRequest: gate,
      events: {
        onActivating: () => {},
        onActivated: (id, ok, error, detail) => {
          if (gen !== session) return
          if (ok) {
            runState.set(id, { state: 'active' })
            deps.onPluginUp?.(id)
          } else {
            runState.set(id, { state: 'failed', problem: { kind: 'activate', message: error ?? 'activate 失败', ...(detail ? { detail } : {}) } })
            // 起不来的插件不该还能调 API;activate 半路登记过的东西也要摘掉。
            sessionCaps.delete(id)
            deps.onPluginDown?.(id)
          }
          emit()
        },
        onSettled: () => {
          if (gen !== session) return
          markSettled()
          emit()
        },
        onLog: (plugin, level, text) => deps.log(plugin, level, text),
        onExit: (info) => gen && onExit(gen, info)
      }
    })
    session = gen
    host = { ...host, state: 'running' }
  }

  async function doRefresh(force: boolean): Promise<void> {
    if (closing) return
    if (restartTimer) {
      clearTimer(restartTimer)
      restartTimer = null
    }
    replan()
    if (deps.safeMode) {
      emit()
      return
    }
    if (host.state === 'stopped' && !force) {
      emit()
      return
    }
    const specs = plan.runOrder.filter(hasCode).map(specOf)
    const sig = sigOf(specs)
    if (!force && session && session.alive() && sig === sessionSig) {
      emit()
      return
    }
    await stopSession()
    if (specs.length === 0) {
      host = { ...host, state: 'idle' }
      markSettled()
      emit()
      return
    }
    startSession(specs)
    emit()
  }

  function refresh(opts?: { force?: boolean }): Promise<void> {
    chain = chain.then(() => doRefresh(!!opts?.force)).catch((e) => deps.log(null, 'error', `插件刷新失败:${(e as Error).message}`))
    return chain
  }

  function infoOf(p: Plan['plugins'][number]): PluginInfo {
    const d = p.d
    const m = d.manifest
    const base = {
      id: d.id,
      name: m?.name ?? d.id,
      version: m?.version ?? '?',
      ...(m?.description ? { description: m.description } : {}),
      source: d.source,
      dir: d.dir,
      enabled: p.enabled,
      ...(m ? { manifest: m } : {}),
      dependents: dependentsOf(d.id, plan.plugins),
      removable: d.source !== 'builtin'
    }
    // 排在安全模式前面:那时设置页也要认得出哪份在用。
    if (p.shadowed) return { ...base, state: 'disabled', shadowed: p.shadowed, ...(p.problem ? { problem: p.problem } : {}) }
    if (deps.safeMode) return { ...base, state: 'disabled' }
    // 清单读不出来的关着也要说:没有名字和说明,不写原因就只剩一个 id。
    if (p.problem && !m) return { ...base, state: p.enabled ? 'failed' : 'disabled', problem: p.problem }
    if (!p.enabled) return { ...base, state: 'disabled' }
    if (p.problem) return { ...base, state: 'failed', problem: p.problem }
    // 外观插件不进宿主,宿主崩了 / 停了跟它无关。
    if (!hasCode(d)) return { ...base, state: 'active' }
    if (host.state === 'stopped') {
      return { ...base, state: 'failed', problem: { kind: 'host', message: '插件进程连续崩溃,已停止自动重启;点下面的「重启插件进程」', ...(host.lastExit?.stderrTail ? { detail: host.lastExit.stderrTail } : {}) } }
    }
    const r = runState.get(d.id)
    if (!r) return { ...base, state: 'starting' }
    if (r.state === 'failed') return { ...base, state: 'failed', problem: r.problem }
    return { ...base, state: r.state }
  }

  function snapshot(): PluginsSnapshot {
    // pid 现取:utilityProcess 要等 'spawn' 事件之后才有 pid,fork 当下记下来的是 undefined。
    const pid = session?.alive() ? session.pid : undefined
    return { apiVersion: deps.apiVersion, plugins: plan.plugins.map(infoOf), host: { ...host, ...(pid ? { pid } : {}) } }
  }

  /** 用户亲手开关 / 卸载 = 想让它重试;连崩停掉的宿主也一并重启。 */
  function unstop(): void {
    if (host.state !== 'stopped') return
    crashTimes = []
    host = { ...host, state: 'idle', crashes: 0 }
  }

  function save(next: PluginSettings): void {
    settings = next
    deps.saveSettings(next)
  }

  return {
    refresh,
    snapshot,
    async setEnabled(id, on) {
      save({ ...settings, enabled: { ...settings.enabled, [id]: on } })
      quarantine.delete(id)
      unstop()
      await refresh()
    },
    async restartHost() {
      quarantine.clear()
      crashTimes = []
      host = { ...host, crashes: 0, state: host.state === 'safe-mode' ? 'safe-mode' : 'idle' }
      await refresh({ force: true })
    },
    async addDevPath(dir) {
      const abs = resolve(dir)
      if (!settings.devPaths.includes(abs)) save({ ...settings, devPaths: [...settings.devPaths, abs] })
      await refresh()
    },
    async removeDevPath(dir) {
      const abs = resolve(dir)
      save({ ...settings, devPaths: settings.devPaths.filter((p) => p !== abs) })
      await refresh()
    },
    async uninstall(dir, rm) {
      if (!scanned) replan()
      const p = plan.plugins.find((x) => x.d.source === 'installed' && x.d.dir === resolve(dir))
      if (!p) throw new Error('只能卸载「已安装」来源的插件')
      const { id } = p.d
      const others = plan.plugins.filter((x) => x.d.id === id && x !== p)
      const done = { id, installedLeft: others.some((x) => x.d.source === 'installed') }
      // 没在用的那份:只删文件。开关是同 id 共用的,动它会把在用的那份关掉。
      if (p.shadowed) {
        try {
          rm(p.d)
        } finally {
          await refresh()
        }
        return done
      }
      const setSwitch = (on: boolean | undefined): void => {
        const enabled = { ...settings.enabled }
        if (on === undefined) delete enabled[id]
        else enabled[id] = on
        save({ ...settings, enabled })
      }
      let after: boolean | undefined = settings.enabled[id]
      // 先把它从名单里拿掉、停宿主,再删文件:宿主里 require 着它的时候删目录,Windows 上删不掉。
      setSwitch(false)
      unstop()
      await refresh()
      try {
        rm(p.d)
        // 还有别的份会接上:开关照他看到的样子留给它(自带的没有记录 = 开,清掉记录等于替他打开)。
        // 一份都不剩才清,重装回来按「新装」处理。
        after = others.length ? p.enabled : undefined
        quarantine.delete(id)
      } finally {
        setSwitch(after)
        await refresh()
      }
      return done
    },
    call(plugin, method, params, opts) {
      if (!session) return Promise.reject(new Error('插件宿主没在跑'))
      if (!sessionCaps.has(plugin)) return Promise.reject(new Error(`插件 ${plugin} 没在运行`))
      return session.call(plugin, method, params ?? null, opts?.timeoutMs, opts?.signal)
    },
    notify(plugin, name, payload) {
      if (session && sessionCaps.has(plugin)) session.notify(plugin, name, payload)
    },
    capsOf: (id) => sessionCaps.get(id) ?? null,
    running: () => [...sessionCaps.keys()],
    whenSettled() {
      if (settled) return Promise.resolve()
      return new Promise((r) => settleWaiters.push(r))
    },
    discovered: () => discovered,
    plan() {
      if (!scanned) replan()
      return plan
    },
    settings: () => settings,
    async shutdown() {
      closing = true
      if (restartTimer) clearTimer(restartTimer)
      await chain
      await stopSession()
    }
  }
}
