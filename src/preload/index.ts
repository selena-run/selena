// Preload — the ONLY channel between the sandboxed renderer and the main process.
//
// Runs with sandbox:true, so it may use only electron's renderer-safe modules
// (contextBridge, ipcRenderer, ...). It exposes a NARROW, hand-written API — one
// method per IPC message — and NEVER hands the raw ipcRenderer to the page.
// The matching type surface lives in ./index.d.ts.
//
// Each namespace is built by a per-domain factory under ./api/, composed here under a
// single `satisfies SelenaApi`. Adding a method edits ONE factory file, so parallel work
// on different namespaces never collides in this composition.

import { contextBridge, ipcRenderer } from 'electron'
import type { SelenaApi } from '../shared/api'
import { SKIN_BOOT_ARG, type SkinBoot } from '../shared/skin-boot'
import { createAgentApi } from './api/agent'
import { createGestureApi } from './api/gesture'
import { createPreviewApi } from './api/preview'
import { createButlerViewApi } from './api/butler-view'
import { createThemeApi } from './api/theme'
import { createShortcutsApi } from './api/shortcuts'
import { createGitApi } from './api/git'
import { createFsApi } from './api/fs'
import { createVerifyApi } from './api/verify'
import { createNotesApi } from './api/notes'
import { createFilesApi } from './api/files'
import { createMcpApi } from './api/mcp'
import { createTasksApi } from './api/tasks'
import { createActivityApi } from './api/activity'
import { createButlerApi } from './api/butler'
import { createMemoryApi } from './api/memory'
import { createProjectApi } from './api/project'
import { createHarnessApi } from './api/harness'
import { createAccountApi } from './api/account'
import { createSlotBindingsApi } from './api/slot-bindings'
import { createRunApi } from './api/run'
import { createTerminalApi } from './api/terminal'
import { createSttApi } from './api/stt'
import { createModelApi } from './api/model'
import { createRemoteApi } from './api/remote'
import { createScratchApi } from './api/scratch'
import { createIpLookupApi } from './api/ip-lookup'
import { createSystemApis } from './api/system'
import { createLogsApi } from './api/logs'
import { createLspApi } from './api/lsp'
import { createStallApi } from './api/stall'
import { createIntegrationsApi } from './api/integrations'
import { createPluginsApi } from './api/plugins'
import { createSkinsApi } from './api/skins'
import { createProfileApi } from './api/profile'
import { createDiagramApi } from './api/diagram'
import { createRecommendationsApi } from './api/recommendations'
import { createTitlebarApi } from './api/titlebar'
import { CH } from '../shared/api/channels'

/**
 * 开机配色快照 —— 主进程经 `additionalArguments` 塞进 argv 的那一条(shared/skin-boot.ts)。
 *
 * ⚠️ 和 `platform` 一样是**静态值**,不是 IPC:它必须在渲染层画第一帧之前就能同步读到,
 *    走 invoke 的话渲染层会先按默认皮画一帧 —— 那正是「启动闪一段浅色」的成因 ③。
 * ⚠️ 解析失败**不抛**:preload 抛异常等于整座桥立不起来(`window.api` 是 undefined,
 *    main.tsx 会去渲"没有桥"那张告示)。为一个开机色值把应用弄没,是把小问题换成大问题。
 *    返回 null,渲染层退回 DEFAULT_SKIN_ID —— 也就是退回这次修复之前的行为。
 */
function readBoot(): SkinBoot | null {
  try {
    const hit = process.argv.find((a) => a.startsWith(SKIN_BOOT_ARG))
    if (!hit) return null
    const o = JSON.parse(hit.slice(SKIN_BOOT_ARG.length)) as SkinBoot
    return o && typeof o.skinId === 'string' && typeof o.theme === 'string' ? o : null
  } catch {
    return null
  }
}

const api = {
  /** Host OS — read once from the sandboxed preload's `process` (static value). */
  platform: process.platform as string,

  /** 系统版本号,静态值。取不到回 ''(preload 抛异常整座桥就立不起来,见 readBoot 的注释)。 */
  osVersion: ((): string => {
    try {
      return process.getSystemVersion()
    } catch {
      return ''
    }
  })(),

  /** 开机配色快照(见 readBoot)。取不到 = 老的启动路径,渲染层用默认皮。 */
  boot: readBoot(),

  /** Round-trip health check that proves the bridge: resolves to 'pong'. */
  ping: (): Promise<string> => ipcRenderer.invoke(CH.ping),

  ...createSystemApis(),
  preview: createPreviewApi(),
  butlerView: createButlerViewApi(),
  theme: createThemeApi(),
  shortcuts: createShortcutsApi(),
  gesture: createGestureApi(),
  agent: createAgentApi(),
  project: createProjectApi(),
  harness: createHarnessApi(),
  account: createAccountApi(),
  slotBindings: createSlotBindingsApi(),
  fs: createFsApi(),
  verify: createVerifyApi(),
  notes: createNotesApi(),
  files: createFilesApi(),
  git: createGitApi(),
  run: createRunApi(),
  terminal: createTerminalApi(),
  mcp: createMcpApi(),
  tasks: createTasksApi(),
  activity: createActivityApi(),
  butler: createButlerApi(),
  memory: createMemoryApi(),
  stt: createSttApi(),
  model: createModelApi(),
  remote: createRemoteApi(),
  scratch: createScratchApi(),
  ipLookup: createIpLookupApi(),
  logs: createLogsApi(),
  lsp: createLspApi(),
  stall: createStallApi(),
  integrations: createIntegrationsApi(),
  plugins: createPluginsApi(),
  skins: createSkinsApi(),
  profile: createProfileApi(),
  diagram: createDiagramApi(),
  recommendations: createRecommendationsApi(),
  titlebar: createTitlebarApi()
} satisfies SelenaApi

// contextIsolation is on, so the page cannot see this object except through the
// bridge. Exposed as `window.api`.
contextBridge.exposeInMainWorld('api', api)
