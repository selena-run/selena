// `lsp` namespace factory for window.api. Returns SelenaApi['lsp'].

import { ipcRenderer, type IpcRendererEvent } from 'electron'
import type { SelenaApi } from '../../shared/api'
import type {
  LspDiagnostic,
  LspDiagnosticsPush,
  LspDocState,
  LspDocStatePush,
  LspInstallPhase,
  LspInstallProgress,
  LspSeverity
} from '../../shared/lsp'
import { CH } from '../../shared/api/channels'

const PHASES: readonly LspInstallPhase[] = ['preparing', 'installing', 'linking', 'done', 'failed']

/**
 * 安装进度一律当 `unknown` 验(类型标注哄的是 tsc,IPC 那头真给的是 unknown)。
 *
 * ⚠️ `phase` 认**白名单**。放一个认不出的值过去,下面那层的转圈/按钮状态会停在一个它
 *    处理不了的字符串上 —— 表现是按钮永远灰着,而且没有任何一句话说为什么。
 */
export function coerceInstallProgress(value: unknown): LspInstallProgress | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['serverId'] !== 'string') return null
  const phase = PHASES.find((p) => p === o['phase'])
  if (!phase) return null
  return {
    serverId: o['serverId'],
    phase,
    ...(typeof o['note'] === 'string' ? { note: o['note'] } : {})
  }
}

const SEVERITIES: readonly LspSeverity[] = ['error', 'warning', 'info', 'hint']

/** 一条诊断。坏掉的字段一律让整条作废(回 null),由上面那层决定怎么办。 */
function coerceDiagnostic(value: unknown): LspDiagnostic | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  const severity = SEVERITIES.find((s) => s === o['severity'])
  // ⚠️ `severity` 认白名单。放一个认不出的值过去,渲染层那张 Monaco 映射表会落在
  //    `undefined` 上 —— 表现是这条波浪线**根本画不出来**,而且一句话都不报。
  if (!severity) return null
  if (typeof o['message'] !== 'string') return null
  const nums = ['line', 'column', 'endLine', 'endColumn'] as const
  const pos: Record<string, number> = {}
  for (const k of nums) {
    const v = o[k]
    // 1-based,所以 0 和负数都是坏的。Monaco 收到 0 行不会报错,它会自己夹到 1 ——
    // 于是一条本该在第 40 行的错误**静悄悄画到了第 1 行**。
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) return null
    pos[k] = v
  }
  return {
    line: pos['line'] as number,
    column: pos['column'] as number,
    endLine: pos['endLine'] as number,
    endColumn: pos['endColumn'] as number,
    severity,
    message: o['message'],
    code: typeof o['code'] === 'string' ? o['code'] : null,
    source: typeof o['source'] === 'string' ? o['source'] : null
  }
}

/**
 * 一次诊断推送,一律当 `unknown` 验(同 {@link coerceInstallProgress})。
 *
 * ⚠️ **单条坏掉只丢那一条,不丢整包。** 一次推送是某个文件的**全量快照**,整包丢掉
 *    (回 null)在下游等价于"这个 server 认为这个文件干净了" —— 屏幕上已有的红线会被
 *    清空。少画一条远比"把一屏错误抹掉"轻。所以只有**外层形状**坏了才回 null。
 */
export function coerceDiagnosticsPush(value: unknown): LspDiagnosticsPush | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['projectId'] !== 'string') return null
  if (typeof o['path'] !== 'string') return null
  if (typeof o['serverId'] !== 'string') return null
  if (!Array.isArray(o['items'])) return null
  const items: LspDiagnostic[] = []
  for (const raw of o['items']) {
    const d = coerceDiagnostic(raw)
    if (d) items.push(d)
  }
  return { projectId: o['projectId'], path: o['path'], serverId: o['serverId'], items }
}

/** 一串 id。不是字符串的那个就地丢掉 —— 它只用来数数和显示,留个坏值没有任何好处。 */
function idList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

const REMOTE_DOC_STATUS = ['pending', 'ok', 'unreachable'] as const

/**
 * 这份文件此刻有没有人在替它看病(§17.7)。
 *
 * ⚠️ **认不出就整条回 null**(= 这一拍什么都不说),绝不逐格兜默认值。这条通道的全部
 *    意义是把「代码没问题」和「根本没人在看」分开,而兜出来的那份状态一定长得像前者 ——
 *    那正是它要消灭的那句假话。少说一拍是无害的:下一次 `didOpen` 会再推一遍。
 *
 * ⚠️ `remote.status` 认白名单。认不出来**整条 remote 作废**(退回 `null` = 本机档的样子)
 *    而不是兜 `'ok'`:兜 `'ok'` 的意思是"那台机器收下了",屏幕上会安安静静地撒谎。
 */
export function coerceDocStatePush(value: unknown): LspDocStatePush | null {
  if (!value || typeof value !== 'object') return null
  const o = value as Record<string, unknown>
  if (typeof o['projectId'] !== 'string' || typeof o['path'] !== 'string') return null
  const s = o['state']
  if (!s || typeof s !== 'object') return null
  const st = s as Record<string, unknown>
  const disabled = st['disabled'] === 'global' || st['disabled'] === 'project' ? st['disabled'] : null
  const noSpec = typeof st['noSpec'] === 'string' ? st['noSpec'] : null
  let remote: LspDocState['remote'] = null
  const r = st['remote']
  if (r && typeof r === 'object') {
    const ro = r as Record<string, unknown>
    const status = REMOTE_DOC_STATUS.find((x) => x === ro['status'])
    if (status && typeof ro['harnessId'] === 'string') remote = { harnessId: ro['harnessId'], status }
  }
  return {
    projectId: o['projectId'],
    path: o['path'],
    state: { disabled, noSpec, ready: idList(st['ready']), needsOptIn: idList(st['needsOptIn']), remote }
  }
}

export function createLspApi(): SelenaApi['lsp'] {
  return {
    definition: (req) => ipcRenderer.invoke(CH.lsp.definition, req),
    references: (req) => ipcRenderer.invoke(CH.lsp.references, req),
    symbols: (req) => ipcRenderer.invoke(CH.lsp.symbols, req),
    hover: (req) => ipcRenderer.invoke(CH.lsp.hover, req),
    prepareRename: (req) => ipcRenderer.invoke(CH.lsp.prepareRename, req),
    rename: (req) => ipcRenderer.invoke(CH.lsp.rename, req),
    applyRename: (req) => ipcRenderer.invoke(CH.lsp.applyRename, req),

    // 诊断(P3-c2)。三条只发不收 + 一条收事件。
    didOpen: (req) => ipcRenderer.invoke(CH.lsp.didOpen, req),
    didChange: (req) => ipcRenderer.invoke(CH.lsp.didChange, req),
    didClose: (req) => ipcRenderer.invoke(CH.lsp.didClose, req),
    onDiagnostics: (cb: (p: LspDiagnosticsPush) => void) => {
      const listener = (_e: IpcRendererEvent, value: unknown): void => {
        const p = coerceDiagnosticsPush(value)
        if (p) cb(p)
      }
      ipcRenderer.on(CH.lsp.diagnostics, listener)
      return () => {
        ipcRenderer.removeListener(CH.lsp.diagnostics, listener)
      }
    },
    onDocState: (cb: (p: LspDocStatePush) => void) => {
      const listener = (_e: IpcRendererEvent, value: unknown): void => {
        const p = coerceDocStatePush(value)
        if (p) cb(p)
      }
      ipcRenderer.on(CH.lsp.docState, listener)
      return () => {
        ipcRenderer.removeListener(CH.lsp.docState, listener)
      }
    },
    // ⚠️ 每一条回 `LspStatus` 的都要把 `target` 原样带过去。漏一条,用户在「装到 VM」
    //    这个视角下点那个按钮,回来的是**本机**那张表 —— 而屏幕上只表现为"那一行自己变了"。
    status: (projectId, target) => ipcRenderer.invoke(CH.lsp.status, projectId, target),
    setGlobalEnabled: (on, target) => ipcRenderer.invoke(CH.lsp.setGlobalEnabled, on, target),
    setEnabled: (on, projectId, target) => ipcRenderer.invoke(CH.lsp.setEnabled, on, projectId, target),
    setServerEnabled: (serverId, on, projectId, target) =>
      ipcRenderer.invoke(CH.lsp.setServerEnabled, serverId, on, projectId, target),
    restart: (projectId, target) => ipcRenderer.invoke(CH.lsp.restart, projectId, target),

    known: () => ipcRenderer.invoke(CH.lsp.known),
    addServer: (id, target) => ipcRenderer.invoke(CH.lsp.addServer, id, target),
    removeServer: (id, target) => ipcRenderer.invoke(CH.lsp.removeServer, id, target),

    install: (serverId, projectId, target) => ipcRenderer.invoke(CH.lsp.install, serverId, projectId, target),
    cancelInstall: () => ipcRenderer.invoke(CH.lsp.cancelInstall),
    allowDownloads: (grant) => ipcRenderer.invoke(CH.lsp.allowDownloads, grant),
    onInstallProgress: (cb: (p: LspInstallProgress) => void) => {
      const listener = (_e: IpcRendererEvent, value: unknown): void => {
        const p = coerceInstallProgress(value)
        if (p) cb(p)
      }
      ipcRenderer.on(CH.lsp.installProgress, listener)
      return () => {
        ipcRenderer.removeListener(CH.lsp.installProgress, listener)
      }
    }
  }
}
