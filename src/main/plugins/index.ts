// 插件系统的 electron 接线:路径、存盘、密钥、对话框、IPC、广播、开发目录监听。
// 状态机本身在 manager.ts(不碰 electron,单测覆盖);这里只是把真东西塞进它的 deps。
//
// 落盘位置(都在 userData 下):
//   plugins/<id>/            已安装的插件(plugins/.staging、plugins/.trash 是装到一半的临时目录)
//   plugins.json             开关 + 本地目录列表
//   plugin-data/<id>/        插件自己的数据(ctx.storagePath)—— 卸载**不删**
//   plugin-secrets.json      ctx.secrets,secret-box 加密,按插件 id 分桶 —— 卸载**不删**
//   plugin-market.json       插件源列表 + 每个插件从哪个源装的(market.ts);下下来的包临时放 plugins/.staging/market-*.tgz
// 自带插件:打包后是 process.resourcesPath/plugins/(scripts/package.sh 按发行配置 --profile 里列的插件
//   收好,electron-builder.yml 的 extraResources 拷进去;不给 --profile 就一个都不带,见 distribution.ts);
//   dev 是仓库根 plugins/ 下你自己建的那几组,加 plugins/public 里的外观(见 scan.ts 的 devBuiltinDirs / devBuiltinSkins)。产物要先 build-plugins
//   (npm run dev 和 e2e/build-if-stale 会跑);没打过的那个在设置页显示「入口文件不存在」,不加载。
//   dev 下给了发行配置(SELENA_DISTRIBUTION)就只认它 plugins 里列的。
// 默认插件源:同一份发行配置的 marketSources(distribution.ts);dev 不给配置就没有。
//
// 安全模式:环境变量 SELENA_NO_PLUGINS=1 —— 整个插件系统不起宿主,设置页照样能看、能关、能卸。

import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { cpSync, existsSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { CH } from '../../shared/api/channels'
import type { PluginOpResult } from '../../shared/api/plugins'
import { MANIFEST_FILE, PLUGIN_API_VERSION, type PluginChipRun, type PluginPickResult, type PluginsSnapshot } from '../../shared/plugins'
import { manifestMismatch } from '../../shared/plugin-market'
import { broadcast } from '../fanout'
import { secretBox } from '../secret-box'
import { createSecretStore } from '../secret-store'
import { writeFileAtomic, writeJsonAtomic } from '../store-file'
import { noteIntegrationItems, registerAttentionRunner } from '../butler-attention'
import { changedSoon } from '../integrations'
import { getIntegration, registerIntegration, unregisterIntegration } from '../integrations/registry'
import { addTask, getSnapshot, onTasksChanged, updateTask } from '../tasks'
import { askOnce } from '../ask-once'
import { promptWithImages } from '../model-image'
import { prepareImage } from '../model-image-native'
import { modelUnconfiguredWarning } from '../model-config'
import { notifyEvent } from '../notify-event'
import { addProposals, addReplyDraft, getSnapshot as getButlerSnapshot, listReplyDrafts, markDraftsAnswered } from '../butler'
import { draftsVisibleTo, registerDraftSender } from '../reply-draft-senders'
import { registerEvidenceProvider, setEvidence, setMeetingState } from '../evidence-sources'
import { registerForegroundProvider, setImApps } from '../foreground-sources'
import { registerPromptFragment } from '../butler-prompt-fragments'
import { feedbackHintsFor } from '../memory'
import { setSupersededServers } from '../mcp-supersede'
import { decideButlerTool } from '../butler-permissions'
import { sendToButler } from '../butler-ipc'
import { getProfile } from '../profile'
import { roleClause } from '../../shared/profile'
import type { ButlerSnapshot } from '../../shared/butler'
import { setMirrorTags, syncMirror } from '../task-mirror'
import { tickMeetingClock } from '../meeting-clock'
import { setBashPolicy, setAskpassSteps, clearPolicy, policyOf } from '../bash-policy'
import { setExternalJobs } from '../butler-jobs'
import { tickSoon } from '../butler-scheduler'
import { startTerm, stopTerm } from '../terminal'
import { setCoreTerminalOpener } from '../core-terminal'
import { claudeBinPath } from '../claude-auth'
import { shQuote } from '../tree-migrate'
import { panelHost, wirePanels } from './panel-ipc'
import { createPluginTerminals } from './terminal'
import { clearAccountProviders, setAccountProviders } from '../account-providers'
import { latestUsageNoted } from '../usage-latest'
import { getSchedPrefs } from '../task-sched-prefs'
import { todayWeather } from '../suggestions-context'
import { dayInfo } from '../../shared/workcal'
import { DEFAULT_WORK_SPANS, type WorkSpan } from '../../shared/task-capacity'
import { agentRead } from './agent-read'
import { pluginSessions } from './agent-session'
import { webLogin } from './web-login'
import { createPluginBridge, type PluginBridge } from './bridge'
import { spawnPluginHost } from './host-process'
import * as install from './install'
import { createMarket, type Market } from './market'
import { devBuiltinIds, distributionFile, loadDistribution } from './distribution'
import { CRASH_WINDOW_MS, createPluginManager, type PluginManager, type PluginSettings } from './manager'
import { secretsApi } from './plugin-secrets'
import { devBuiltinDirs, devBuiltinSkins, scanPlugins } from './scan'

let manager: PluginManager | null = null
/** 插件快照变了就叫一声(皮肤目录 main/skins 靠它重算、广播)。 */
const snapshotListeners = new Set<() => void>()
export function onPluginsSnapshot(fn: () => void): () => void {
  snapshotListeners.add(fn)
  return () => snapshotListeners.delete(fn)
}
let bridge: PluginBridge | null = null
const staged = new Map<string, install.Staged>()
/** 从市场下的暂存包 → 它来自哪个源(commit 时记进 plugin-market.json 的 origin)。 */
const marketOrigin = new Map<string, string>()
let market: Market | null = null
const devWatchers = new Map<string, FSWatcher>()

function ud(...p: string[]): string {
  return join(app.getPath('userData'), ...p)
}

const installedDir = (): string => ud('plugins')

/**
 * 插件的落盘目录。第一次建的时候,如果它以前是 Selena 的**内置集成**(数据在 `userData/integrations/<id>/`),
 * 整个目录拷过来 —— 装成插件后关联表、设置接着用。原目录留着不删(回退到旧版本还能读);
 * 里面的密文(secret-box 加密)插件解不开,由 `ctx.secrets.legacy(name)` 在主进程这边解。
 */
function storagePathOf(id: string): string {
  const dest = ud('plugin-data', id)
  const fresh = !existsSync(dest)
  const legacy = ud('integrations', id)
  if (fresh && existsSync(legacy)) {
    try {
      cpSync(legacy, dest, { recursive: true, errorOnExist: false })
      logLine(id, 'info', `从旧的内置集成目录迁过来了:${legacy} → ${dest}`)
    } catch (e) {
      logLine(id, 'warn', `迁移旧数据失败:${(e as Error).message}`)
    }
  }
  if (fresh) seedLegacySnapshot(id, dest)
  return dest
}

/**
 * 设置以前存在秘书快照里的那几个(插件 id → 快照里的字段)。第一次建 `storagePath` 时把那一段原样写成
 * `legacy-snapshot.json`,插件自己决定怎么读;快照里那一段不动(旧版手机端还要解码它)。
 * 一个字段 = 文件里就是那一段的值;几个字段 = 文件里是 `{ 字段: 值 }`。
 */
const LEGACY_SNAPSHOT_KEYS: Record<string, keyof ButlerSnapshot | Array<keyof ButlerSnapshot>> = {
  gitlab: 'gitlab',
  obs: ['observability', 'alarmCauses'],
  // `attention` 里插件只读 larkStaleMin 那一格;整段给它,省得核心这边认识那个字段名。
  lark: ['scanHour', 'scanMin', 'digestSources', 'lastScan', 'attention']
}

/** 插件提议 / 裁决记在哪个来源名下(`inbox.propose` 落库和 `memory.feedback` 过滤共用,两边必须一致)。 */
const pluginOrigin = (id: string): string => `plugin:${id}`

/**
 * 迁成插件之前,这条产线的裁决记在核心的哪些来源名下(插件 id → 来源)。`memory.feedback` 除了插件自己的
 * `plugin:<id>`,还给它这几个 —— 不然迁移那天之前攒下的采纳率就清零了。
 */
const LEGACY_FEEDBACK_ORIGINS: Record<string, readonly string[]> = {
  // 每日扫描提的候选被收下/驳回记在 'butler-scan';她建的待办被做完/改期记在 'butler'(tasks.ts 的 HER_TASK_SOURCES)。
  lark: ['butler-scan', 'butler']
}

function seedLegacySnapshot(id: string, dest: string): void {
  const key = LEGACY_SNAPSHOT_KEYS[id]
  if (!key) return
  try {
    const snap = getButlerSnapshot()
    const value = Array.isArray(key) ? Object.fromEntries(key.map((k) => [k, snap[k]])) : snap[key]
    writeJsonAtomic(join(dest, 'legacy-snapshot.json'), value)
    logLine(id, 'info', `助理快照里的 ${String(key)} 设置抄了一份给插件`)
  } catch (e) {
    logLine(id, 'warn', `抄助理快照里的 ${String(key)} 设置失败:${(e as Error).message}`)
  }
}

function legacyEnc(id: string, name: string): string | undefined {
  try {
    const o = JSON.parse(readFileSync(ud('integrations', id, name), 'utf8')) as { enc?: unknown }
    return typeof o?.enc === 'string' && o.enc ? o.enc : undefined
  } catch {
    return undefined
  }
}

function builtinDirs(): string[] {
  if (app.isPackaged) {
    const packed = join(process.resourcesPath ?? '', 'plugins')
    return existsSync(packed) ? [packed] : []
  }
  return devBuiltinDirs(app.getAppPath())
}

function loadSettings(): PluginSettings {
  try {
    const o = JSON.parse(readFileSync(ud('plugins.json'), 'utf8')) as Partial<PluginSettings>
    const enabled: Record<string, boolean> = {}
    if (o.enabled && typeof o.enabled === 'object') {
      for (const [k, v] of Object.entries(o.enabled)) if (typeof v === 'boolean') enabled[k] = v
    }
    const devPaths = Array.isArray(o.devPaths) ? o.devPaths.filter((p): p is string => typeof p === 'string') : []
    return { enabled, devPaths }
  } catch {
    return { enabled: {}, devPaths: [] }
  }
}

function logLine(plugin: string | null, level: 'info' | 'warn' | 'error', text: string): void {
  const line = `[plugin${plugin ? ':' + plugin : 's'}] ${text}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

/** 本地目录(开发中)改了就重载。去抖 400ms:编辑器保存常是「写临时文件 + rename」好几下。 */
/** 这个目录里的清单是不是外观插件(没写 main)。读不出来按「有代码」算 —— 宁可多重启一次。 */
function isCodelessDir(dir: string): boolean {
  try {
    const o = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) as Record<string, unknown>
    return o.main === undefined
  } catch {
    return false
  }
}

function syncDevWatchers(paths: string[]): void {
  for (const [p, w] of devWatchers) {
    if (!paths.includes(p)) {
      w.close()
      devWatchers.delete(p)
    }
  }
  for (const p of paths) {
    if (devWatchers.has(p) || !existsSync(p)) continue
    let t: ReturnType<typeof setTimeout> | null = null
    try {
      const w = watch(p, { recursive: true }, (_ev, name) => {
        if (name && /(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(String(name))) return
        if (t) clearTimeout(t)
        t = setTimeout(() => {
          // 外观插件(清单里没有 main)不进宿主:只重扫、重发快照,皮肤目录按 CSS 的 rev 重新注入。
          // 强制重启宿主会把别的带代码插件一起拉下来再起,改一行 CSS 不该付这个代价(皮肤方案 §7)。
          const codeless = isCodelessDir(p)
          logLine(null, 'info', codeless ? `本地外观插件目录有改动,重新加载皮:${p}` : `本地插件目录有改动,重启插件宿主:${p}`)
          void manager?.refresh({ force: !codeless })
        }, 400)
      })
      w.on('error', () => {
        w.close()
        devWatchers.delete(p)
      })
      devWatchers.set(p, w)
    } catch (e) {
      logLine(null, 'warn', `监听不了本地插件目录 ${p}:${(e as Error).message}`)
    }
  }
}

/** 快照上补「它此刻贡献了什么」(详情页公示提示原文和工具,§4.10)。manager 不知道桥,在这里拼。 */
function decorate(s: PluginsSnapshot): PluginsSnapshot {
  if (!bridge) return s
  const b = bridge
  return {
    ...s,
    plugins: s.plugins.map((p) => {
      const c = p.state === 'active' ? b.contributionsOf(p.id) : undefined
      return c && (c.prompt.length || c.tools.length || c.policy) ? { ...p, contributions: c } : p
    })
  }
}

/**
 * 插件终端(plugins/terminal.ts)。浮层只在窗口里画得出来 —— 手机那侧收到这条也画不了,所以直接发给窗口,
 * 不走 fanout。
 */
const sendToWindows = (channel: string, payload: unknown): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, payload)
}
const terminals = createPluginTerminals({
  hasWindow: () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed()),
  announce: (v) => sendToWindows(CH.plugins.terminalOpen, v),
  dismissed: (termId) => sendToWindows(CH.plugins.terminalDismissed, termId)
})
// 核心自己的登录终端走同一条通道。插件 id 不可能是空串,不会和谁撞。
setCoreTerminalOpener((req) => terminals.open({ plugin: '', owner: 'Selena', env: {}, ...req }))

function fail(e: unknown): PluginOpResult {
  return { ok: false, message: e instanceof Error ? e.message : String(e) }
}

function mk(): Market {
  if (!market) throw new Error('插件系统还没起来')
  return market
}

/** 暂存好的包 → 同意卡要的东西。 */
function previewStaged(m: PluginManager, s: install.Staged): PluginPickResult {
  staged.set(s.token, s)
  return { kind: 'preview', preview: install.previewOf(s, m.discovered(), PLUGIN_API_VERSION, process.platform) }
}

function registerIpc(m: PluginManager): void {
  ipcMain.handle(CH.plugins.list, () => decorate(m.snapshot()))
  ipcMain.handle(CH.plugins.setEnabled, async (_e, id: unknown, on: unknown): Promise<PluginOpResult> => {
    if (typeof id !== 'string' || typeof on !== 'boolean') return { ok: false, message: '参数不对' }
    if (!m.discovered().some((d) => d.id === id)) return { ok: false, message: `没有插件 ${id}` }
    try {
      await m.setEnabled(id, on)
      return { ok: true }
    } catch (e) {
      return fail(e)
    }
  })
  ipcMain.handle(CH.plugins.pick, async (e, kind: unknown): Promise<PluginPickResult> => {
    if (kind !== 'dir' && kind !== 'archive' && kind !== 'dev') return { kind: 'error', message: '参数不对' }
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined
    const opts: Electron.OpenDialogOptions =
      kind === 'archive'
        ? { title: '选择插件包', properties: ['openFile'], filters: [{ name: '插件包', extensions: ['tgz', 'gz'] }] }
        : { title: kind === 'dev' ? '选择开发中的插件目录' : '选择插件目录', properties: ['openDirectory'] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || !r.filePaths[0]) return { kind: 'canceled' }
    const from = r.filePaths[0]
    const st = await install.stage(from, kind === 'dev' ? 'dev' : 'copy', installedDir())
    if (!st.ok) return { kind: 'error', message: st.message, ...(st.detail ? { detail: st.detail } : {}) }
    if (kind === 'dev' && m.settings().devPaths.includes(resolve(from))) {
      return { kind: 'error', message: '这个目录已经加过了' }
    }
    return previewStaged(m, st.staged)
  })
  // 插件市场(market.ts):渲染层只送 id,下哪个地址由主进程按缓存的索引定。下好的包走上面同一条
  // stage → 同意卡 → commit,commit / discard 两个通道共用。
  ipcMain.handle(CH.plugins.marketView, (_e, refresh: unknown) => mk().view(refresh === true))
  ipcMain.handle(CH.plugins.marketSetSources, (_e, list: unknown): PluginOpResult => mk().setSources(list))
  ipcMain.handle(CH.plugins.marketInstall, async (_e, id: unknown): Promise<PluginPickResult> => {
    if (typeof id !== 'string') return { kind: 'error', message: '参数不对' }
    const d = await mk().download(id)
    if (!d.ok) return { kind: 'error', message: d.message, ...(d.detail ? { detail: d.detail } : {}) }
    let st: install.StageResult
    try {
      st = await install.stage(d.file, 'copy', installedDir())
    } finally {
      rmSync(d.file, { force: true })
    }
    if (!st.ok) return { kind: 'error', message: st.message, ...(st.detail ? { detail: st.detail } : {}) }
    const mm = manifestMismatch(st.staged.manifest, d.plugin.id, d.version)
    if (mm) {
      install.discard(st.staged, installedDir())
      return { kind: 'error', message: `没装:${mm}`, detail: `地址:${d.version.url}\n源:${d.source}` }
    }
    marketOrigin.set(st.staged.token, d.source)
    // 同意卡「来源」那一行给人看下载地址,不是暂存区里那个随机文件名。
    const r = previewStaged(m, { ...st.staged, from: d.version.url })
    if (r.kind === 'preview' && d.movedFrom)
      r.preview.warnings.unshift(`当初是从 ${d.movedFrom} 装的,那个源现在用不了(停用了 / 删了 / 这次没取到);这次的包来自 ${d.source}`)
    return r
  })
  ipcMain.handle(CH.plugins.commit, async (_e, token: unknown): Promise<PluginOpResult> => {
    const s = typeof token === 'string' ? staged.get(token) : undefined
    if (!s) return { ok: false, message: '这次安装已经过期了,重新选一次' }
    staged.delete(s.token)
    const fromSource = marketOrigin.get(s.token) ?? null
    marketOrigin.delete(s.token)
    try {
      if (s.kind === 'dev') {
        await m.addDevPath(s.dir)
      } else {
        install.commit(s, installedDir(), m.discovered())
        // 记住装它的源,以后只从那里升级;换成了别处来的包(.tgz / 目录)就忘掉。
        market?.noteOrigin(s.manifest.id, fromSource)
      }
      // 装上 = 想用:默认启用(重装 / 升级保持原来的开关)。setEnabled 里会 refresh。
      const was = m.settings().enabled[s.manifest.id]
      await m.setEnabled(s.manifest.id, was ?? true)
      syncDevWatchers(m.settings().devPaths)
      return { ok: true }
    } catch (e) {
      install.discard(s, installedDir())
      return fail(e)
    }
  })
  ipcMain.handle(CH.plugins.discard, (_e, token: unknown) => {
    const s = typeof token === 'string' ? staged.get(token) : undefined
    if (!s) return
    staged.delete(s.token)
    marketOrigin.delete(s.token)
    install.discard(s, installedDir())
  })
  ipcMain.handle(CH.plugins.uninstall, async (_e, dir: unknown): Promise<PluginOpResult> => {
    if (typeof dir !== 'string') return { ok: false, message: '参数不对' }
    try {
      const { id, installedLeft } = await m.uninstall(dir, (d) => install.uninstall(d, installedDir()))
      if (!installedLeft) market?.noteOrigin(id, null)
      return { ok: true }
    } catch (e) {
      return fail(e)
    }
  })
  ipcMain.handle(CH.plugins.removeDev, async (_e, dir: unknown): Promise<PluginOpResult> => {
    if (typeof dir !== 'string') return { ok: false, message: '参数不对' }
    try {
      await m.removeDevPath(dir)
      syncDevWatchers(m.settings().devPaths)
      return { ok: true }
    } catch (e) {
      return fail(e)
    }
  })
  ipcMain.handle(CH.plugins.chips, () => bridge?.chips() ?? [])
  ipcMain.handle(CH.plugins.stamps, () => bridge?.stamps() ?? [])
  ipcMain.handle(CH.plugins.chipRun, async (_e, key: unknown): Promise<PluginChipRun> => {
    if (typeof key !== 'string' || !bridge) return { message: '参数不对' }
    return bridge.runChip(key)
  })
  ipcMain.handle(CH.plugins.terminalStart, (e, termId: unknown, cols: unknown, rows: unknown): boolean => {
    if (typeof termId !== 'string') return false
    const sender = e.sender
    return terminals.attach(termId, ({ command, env, onExit }) => {
      // hostCwd = 家目录:插件终端不属于任何项目,cwd 不该跟着「当前项目」跑(当前项目可能在 VM 上,
      // 那条路径在这台机器上不存在 —— 登录终端踩过的同一个坑,见 terminal.ts startTerm)。
      const ok = startTerm(sender, { termId, cols: Number(cols) || 80, rows: Number(rows) || 24, command, env, hostCwd: homedir(), onExit })
      return ok ? () => stopTerm(sender, termId) : null
    })
  })
  ipcMain.on(CH.plugins.terminalClose, (_e, termId: unknown) => {
    if (typeof termId === 'string') terminals.close(termId)
  })
  ipcMain.handle(CH.plugins.terminalPending, () => terminals.pending())
  ipcMain.handle(CH.plugins.restartHost, async (): Promise<PluginOpResult> => {
    try {
      await m.restartHost()
      return { ok: true }
    } catch (e) {
      return fail(e)
    }
  })
}

/** 启动插件系统。不挡启动:宿主异步起,起不来也只体现在设置页。 */
export function startPlugins(): void {
  if (manager) return
  const safeMode = process.env.SELENA_NO_PLUGINS === '1'
  const store = createSecretStore<Record<string, Record<string, string>>>('plugin-secrets.json')
  install.sweepLeftovers(installedDir())
  const dist = loadDistribution(distributionFile({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, env: process.env }))
  for (const p of dist.problems) logLine(null, 'warn', `发行配置:${p}`)
  if (dist.dist.name) logLine(null, 'info', `发行配置「${dist.dist.name}」:自带 ${dist.dist.plugins.length} 个插件,默认源 ${dist.dist.marketSources.length} 个`)
  const builtinIds = devBuiltinIds({ isPackaged: app.isPackaged, found: dist.found, dist: dist.dist })
  if (builtinIds) logLine(null, 'info', `dev 按发行配置只带自带插件:${builtinIds.length ? builtinIds.join('、') : '(一个都不带)'}`)
  market = createMarket({
    apiVersion: PLUGIN_API_VERSION,
    defaultUrls: dist.dist.marketSources,
    platform: process.platform,
    load: () => {
      try {
        return JSON.parse(readFileSync(ud('plugin-market.json'), 'utf8')) as unknown
      } catch {
        return null
      }
    },
    save: (v) => writeJsonAtomic(ud('plugin-market.json'), v),
    downloadDir: () => install.stagingRoot(installedDir()),
    writeFile: (path, data) => {
      if (!writeFileAtomic(path, data)) throw new Error(`写不进 ${path}`)
    }
  })
  // 桥要调 manager,manager 的 api 表又来自桥 —— 用闭包延后取。
  const m = (): PluginManager => {
    if (!manager) throw new Error('插件系统还没起来')
    return manager
  }
  bridge = createPluginBridge({
    call: (plugin, method, params, opts) => m().call(plugin, method, params, opts),
    notify: (plugin, name, payload) => manager?.notify(plugin, name, payload),
    capsOf: (id) => manager?.capsOf(id) ?? null,
    running: () => manager?.running() ?? [],
    manifestOf: (id) => {
      // 同 id 可能有几份,认在用的那份。
      const man = manager?.plan().plugins.find((p) => p.d.id === id && !p.shadowed)?.d.manifest
      if (!man) return null
      const { name, mcpKey, agentModel, webLogin, externalSchemes } = man
      return { name, ...(mcpKey ? { mcpKey } : {}), ...(agentModel ? { agentModel } : {}), ...(webLogin ? { webLogin } : {}), ...(externalSchemes ? { externalSchemes: externalSchemes.map((s) => s.scheme) } : {}) }
    },
    registry: { register: registerIntegration, unregister: unregisterIntegration, byId: getIntegration },
    changed: changedSoon,
    chipsChanged: () => broadcast(CH.plugins.chipsChanged, null),
    stampsChanged: () => broadcast(CH.plugins.stampsChanged, null),
    prompt: (p) => broadcast(CH.integrations.prompt, p),
    panels: panelHost,
    attention: noteIntegrationItems,
    registerAttentionRunner,
    tasks: { snapshot: getSnapshot, update: updateTask, add: addTask },
    openExternal: (url) => shell.openExternal(url),
    log: logLine,
    ask: async (slot, prompt, timeoutMs, images) => {
      // 和 classify.ts 同一套:网关账号这一格没配模型 ⇒ 说清楚,别让网关的 400 变成一句看不懂的错。
      const warn = modelUnconfiguredWarning(slot, { slot })
      if (warn) throw new Error(warn)
      return askOnce(slot, promptWithImages(prompt, images), { timeoutMs, maxTurns: 1, allowedTools: [] })
    },
    agentRead,
    sessions: pluginSessions,
    webLogin,
    prepareImage,
    butlerCan: (tool) => decideButlerTool(tool, undefined, getButlerSnapshot().permissions).allow,
    askButler: (text) => sendToButler(text, []),
    userClause: () => {
      const role = getProfile().role
      // 中西文之间留空格:「帮一位 SRE 过滤」「帮一位后端工程师过滤」。
      return roleClause(role) + (/[A-Za-z0-9]$/.test(role) ? ' ' : '')
    },
    notice: ({ panel, ...n }) => notifyEvent({ ...n, target: panel ? { kind: 'plugin-panel', ...panel } : { kind: 'butler' } }),
    propose: (drafts, source) => addProposals(drafts, pluginOrigin(source)).map((p) => ({ id: p.id, title: p.title })),
    drafts: {
      add: (owner, input) => addReplyDraft(input, owner),
      list: (owner) => draftsVisibleTo(owner, listReplyDrafts()),
      markAnswered: (owner, ids) => {
        const mine = new Set(draftsVisibleTo(owner, listReplyDrafts()).map((d) => d.id))
        return markDraftsAnswered(ids.filter((id) => mine.has(id)))
      },
      registerSender: registerDraftSender
    },
    evidence: setEvidence,
    registerEvidenceProvider,
    meeting: (owner, state) => setMeetingState(owner, state),
    imApps: setImApps,
    registerForegroundProvider,
    supersede: (owner, by, names, reason) => setSupersededServers(owner, by, names, reason),
    feedbackHints: (owner) => feedbackHintsFor([pluginOrigin(owner), ...(LEGACY_FEEDBACK_ORIGINS[owner] ?? [])]),
    registerPrompt: registerPromptFragment,
    jobs: (owner, specs) => {
      setExternalJobs(owner, specs)
      if (specs.length) tickSoon()
    },
    mirror: (batch) => {
      const r = syncMirror(batch)
      // 刚同步进来的会可能已经在开(比如刚开机)⇒ 当场判一跳自动计时,不等 20s 那一跳。
      if (batch.mirror.event) tickMeetingClock()
      return r
    },
    mirrorTags: setMirrorTags,
    accounts: { set: setAccountProviders, clear: clearAccountProviders },
    terminal: {
      open: ({ claudeArgs, command, ...rest }) =>
        terminals.open({ ...rest, command: claudeArgs ? [claudeBinPath(), ...claudeArgs].map(shQuote).join(' ') : (command ?? '') }),
      closeAllOf: (plugin) => terminals.closeAllOf(plugin)
    },
    policy: { setBash: setBashPolicy, setAskpass: setAskpassSteps, clear: clearPolicy, of: policyOf },
    usage: latestUsageNoted,
    workday: (ms) => {
      let spans: readonly WorkSpan[]
      try {
        spans = getSchedPrefs().workSpans
      } catch {
        spans = DEFAULT_WORK_SPANS
      }
      return { info: dayInfo(ms), spans }
    },
    weather: todayWeather,
    contributionsChanged: () => {
      if (manager) broadcast(CH.plugins.changed, decorate(manager.snapshot()))
    }
  })
  const b = bridge
  onTasksChanged(() => b.tasksChanged())
  wirePanels(b.panels)
  // 窗口焦点:在 Selena 的几个窗口之间切也会 blur 一下再 focus —— 合并 300ms,只在真变了时发。
  let focused: boolean | null = null
  let focusTimer: ReturnType<typeof setTimeout> | null = null
  const onFocus = (): void => {
    if (focusTimer) clearTimeout(focusTimer)
    focusTimer = setTimeout(() => {
      const now = BrowserWindow.getFocusedWindow() !== null
      if (now === focused) return
      focused = now
      b.focusChanged(now)
    }, 300)
  }
  app.on('browser-window-focus', onFocus)
  app.on('browser-window-blur', onFocus)
  // 锁屏 / 解锁只有 macOS 和 Windows 有事件。Selena 自己起来时屏可能已经锁着(开机自启、锁着时被重启),先读一次。
  if (process.platform === 'darwin' || process.platform === 'win32') {
    powerMonitor.on('lock-screen', () => b.screenLockChanged(true))
    powerMonitor.on('unlock-screen', () => b.screenLockChanged(false))
    b.screenLockChanged(powerMonitor.getSystemIdleState(300) === 'locked')
  }
  manager = createPluginManager({
    apiVersion: PLUGIN_API_VERSION,
    platform: process.platform,
    safeMode,
    roots: (s) => ({ builtinDirs: builtinDirs(), builtinPlugins: app.isPackaged ? [] : devBuiltinSkins(app.getAppPath()), builtinIds, installedDir: installedDir(), devPaths: s.devPaths }),
    scan: scanPlugins,
    loadSettings,
    saveSettings: (s) => {
      writeJsonAtomic(ud('plugins.json'), s)
    },
    storagePathOf,
    spawn: spawnPluginHost,
    api: {
      ...secretsApi({
        available: store.available,
        read: store.read,
        write: store.write,
        decrypt: store.decrypt,
        encrypt: (plain) => secretBox.encryptString(plain).toString('base64'),
        legacyEnc
      }),
      ...b.api
    },
    onSnapshot: (s) => {
      broadcast(CH.plugins.changed, decorate(s))
      for (const fn of snapshotListeners) fn()
    },
    onPluginDown: (id) => b.down(id),
    onPluginUp: (id) => b.activated(id),
    log: logLine,
    // 0-11:连崩停掉 = 它挂的设置页 / 集成 / chip 全没了,值得打断一次(横幅);点开落在主窗口,
    // 设置左栏里那几页留着占位,写着去哪儿重启。
    onHostStopped: ({ crashes, code }) =>
      notifyEvent({
        key: 'plugins:host-stopped',
        title: '插件进程停了',
        body: `${CRASH_WINDOW_MS / 1000} 秒内连续崩溃 ${crashes} 次(最后一次退出码 ${code ?? '无'}),已停止自动重启,插件提供的集成和设置页暂时不可用。到 设置 → 插件管理 看原因,点「重启插件进程」恢复。`,
        level: 'warn',
        target: { kind: 'app' }
      })
  })
  registerIpc(manager)
  if (safeMode) logLine(null, 'warn', 'SELENA_NO_PLUGINS=1:安全模式,不加载任何插件')
  void manager.refresh().then(() => syncDevWatchers(manager?.settings().devPaths ?? []))
}

let quitHooksDone = false

/**
 * 退出前还有没有插件的退出回调(`ctx.onQuit`)要等。true 的时候 before-quit 要先拦下退出、跑完
 * {@link runPluginQuitHooks} 再放行,而且**这之前不能 {@link stopPlugins}**(宿主一收 shutdown 就跑 deactivate
 * 然后退出,退出回调就没人接了)。跑过一次就一直是 false —— 跑完后 app.quit() 会让 before-quit 再来一遍。
 */
export function pluginQuitHooksPending(): boolean {
  return !quitHooksDone && !!bridge?.hasQuitHooks()
}

/** 跑插件的退出回调。永不抛;合计最多 `budgetMs`。 */
export async function runPluginQuitHooks(budgetMs: number): Promise<void> {
  try {
    await bridge?.runQuitHooks(budgetMs)
  } finally {
    quitHooksDone = true
  }
}

/** 退出时:让宿主跑 deactivate。退出不等它(Electron 退出时会连带结束 utilityProcess)。 */
export function stopPlugins(): void {
  for (const w of devWatchers.values()) w.close()
  devWatchers.clear()
  void manager?.shutdown()
}

/** 诊断 / 探针用:主进程调插件(1a 只有 ping)。 */
export function pluginManager(): PluginManager | null {
  return manager
}
