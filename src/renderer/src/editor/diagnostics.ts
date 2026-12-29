// ─────────────────────────────────────────────────────────────────────────────
// 诊断(那条红波浪线)的渲染层这一半 —— 往下推 buffer,往上收 marker。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §17。
//
// 和七条读请求**反过来**:没有「他按一下」那个时刻。这边的职责因此是两件对称的事:
//   ① **推 buffer 下去**:server 只在它手上那份文档变了的时候才会重新分析。推慢了红线
//      滞后,推狠了每次击键都让 server 全量重分析 —— 决策 ㉔ 定在 **300ms 节流**。
//   ② **收 marker 上来**:按 `serverId` 整组覆盖地画到对应的 model 上。
//
// ⚠️ **这个文件不 import monaco。** 不是为了解耦好看,是为了那张 severity 映射表能被
//    一条**不 mock** 的断言验到(`diagnostics-severity.test.ts` 直接 import 真的
//    monaco-editor 核对四个数)。import 进来的话单测必然要 mock 它,而 mock 掉的映射表
//    永远是对的 —— 这个仓库为"被 mock 的那层骗了全绿"付过代价。

import type { LspDiagnostic, LspDiagnosticsPush, LspDocStatePush, LspSeverity } from '../../../shared/lsp'
import { sitesForDoc } from './code-nav'
import { noteDocClose, noteDocOpen, recordDiagnostics, setDocState } from './diag-status'

/**
 * LSP 的四档 → Monaco 的 `MarkerSeverity`。
 *
 * ⚠️ **两套都是小整数,而且方向相反**(LSP:1=Error…4=Hint;Monaco:8=Error…1=Hint)。
 *    搞混不会报任何错 —— 表现是满屏错误全变成提示色,或者反过来。所以线上传的是
 *    **字符串**,两边各自映射、各自能被单独验到。
 *
 * 这四个数**必须**和 `monaco.MarkerSeverity` 逐个对上,闸是 `diagnostics-severity.test.ts`
 * (它 import 的是真的 monaco,不是替身)。
 */
export const MARKER_SEVERITY: Readonly<Record<LspSeverity, number>> = {
  error: 8,
  warning: 4,
  info: 2,
  hint: 1
}

/** Monaco 的 `IMarkerData` 里我们填的那几格。刻意不 import 它的类型(见文件头)。 */
export interface MarkerLike {
  severity: number
  message: string
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  code?: string
  source?: string
}

/**
 * 一组诊断 → 一组 marker。
 *
 * ⚠️ 行列号**原样搬,不 ±1**:`LspDiagnostic` 和 Monaco 的 `IMarkerData` 都是 1-based
 *    (LSP 协议本身是 0-based,那一次转换在主进程 `lsp/client.ts` 里做完了,全仓库只在
 *    那一个地方做)。在这儿再转一次的表现是每条红线都画在隔壁行上。
 *
 * ⚠️ `source` 填 server 自报的那个(`eslint` / `ts`),**不是** `serverId`。serverId 已经
 *    是 marker 的 `owner` 了,在气泡里再重复一遍只是噪声;而 server 自报的那个常常更细
 *    (同一个 server 可以同时报 `ts` 和 `eslint`)。
 */
export function toMarkers(items: readonly LspDiagnostic[]): MarkerLike[] {
  return items.map((d) => ({
    severity: MARKER_SEVERITY[d.severity],
    message: d.message,
    startLineNumber: d.line,
    startColumn: d.column,
    endLineNumber: d.endLine,
    endColumn: d.endColumn,
    ...(d.code ? { code: d.code } : {}),
    ...(d.source ? { source: d.source } : {})
  }))
}

/**
 * 一包推送 → 画到所有正在编辑这份文件的编辑器上。
 *
 * 一个 site 都没有(文件已经关掉了,推送在路上)就什么都不做 —— 那不是失败。
 */
export function applyDiagnostics(p: LspDiagnosticsPush): void {
  for (const site of sitesForDoc(p.projectId, p.path)) site.setMarkers?.(p.serverId, p.items)
  // ⚠️ **在 site 循环之外、而且不看它有没有命中。** 那行状态字记的是「这个 server 说话了」,
  //    这件事和"此刻有没有编辑器开着"无关(预览面板里的同一份文件也算)。挪进循环里的
  //    表现是:开着两块编辑器时同一包被记两遍,开着零块时一笔都不记。
  recordDiagnostics(p)
}

/** 主进程推来的「这份文件此刻什么处境」(§17.7)。只往状态表里记,不碰 Monaco。 */
export function applyDocState(p: LspDocStatePush): void {
  setDocState(p.projectId, p.path, p.state)
}

let installed: (() => void) | null = null
let docStateSub: (() => void) | null = null

/**
 * 订阅主进程的诊断推送。全局一次,**不是**每块编辑器一次。
 *
 * ⚠️ 每块编辑器各订阅一次的话,开三个标签就会把同一包推送画三遍 —— 画三遍本身无害
 *    (整组覆盖是幂等的),但注销时少注销一个就是一条永远收不走的红线。
 */
export function installDiagnosticsOnce(api: {
  onDiagnostics: (cb: (p: LspDiagnosticsPush) => void) => () => void
  onDocState?: (cb: (p: LspDocStatePush) => void) => () => void
}): void {
  if (installed) return
  installed = api.onDiagnostics(applyDiagnostics)
  // `onDocState` 是可选的:单测里那些只关心红线的替身 api 没有它,而少了它只是那行
  // 状态字不出现 —— 红线照画。
  docStateSub = api.onDocState?.(applyDocState) ?? null
}

/** 单测用。产品代码别叫 —— 卸载订阅等于从此不再有红线。 */
export function __uninstallDiagnostics(): void {
  installed?.()
  installed = null
  docStateSub?.()
  docStateSub = null
}

// ── 往下推 buffer ──────────────────────────────────────────────────────────────

/** 决策 ㉔。本机这一档。远程那一档是轮询,见 P3-c2-2。 */
export const DID_CHANGE_THROTTLE_MS = 300

export interface DocSyncApi {
  didOpen(req: { path: string; text: string; version: number; projectId?: string }): Promise<void>
  didChange(req: { path: string; text: string; version: number; projectId?: string }): Promise<void>
  didClose(req: { path: string; projectId?: string }): Promise<void>
}

export interface DocSyncDoc {
  projectId: string
  path: string
  /** **调用时**现取,不是发生变化那一刻的快照 —— 见 `changed` 的 ⚠️。 */
  text: () => string
  /** Monaco 的 `model.getVersionId()`。同样现取。 */
  version: () => number
}

export interface DocSync {
  /** 打开(或换到另一份)。立即发,不节流 —— 这是用户刚点开的文件,他在等红线。 */
  open(doc: DocSyncDoc): void
  /** 内容变了。节流 {@link DID_CHANGE_THROTTLE_MS}。 */
  changed(): void
  /** 关掉。待发的那一条就地丢掉(文件都关了,发过去只是让 server 白分析一遍)。 */
  close(): void
}

/**
 * 一块编辑器的文档同步。
 *
 * ⚠️ **节流,不是去抖**:节流是「这 300ms 里最多发一次,发的是**最新**那份」,连续打字
 *    时每 300ms 都有一次;去抖是「停手 300ms 才发」—— 一直打字就一直不发,红线要等他
 *    停下来才出现。决策 ㉔ 要的是前者。
 *
 * ⚠️ 发的时候才去取 `text()`/`version()`,不是在 `changed()` 里取。差别在连打的那 300ms:
 *    取快照的话发出去的是**这一串的第一下**,而 server 收到的版本号是最新那个 —— 于是
 *    内容和号对不上,下一轮"内容没变就不发"会据着一份错的记录做判断(主进程
 *    `lsp/client.ts` 的 `docs` 字段注释写了这条链)。
 */
export function createDocSync(getApi: () => DocSyncApi | null, delayMs = DID_CHANGE_THROTTLE_MS): DocSync {
  let doc: DocSyncDoc | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const cancel = (): void => {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }

  const fire = (): void => {
    timer = null
    const d = doc
    const api = getApi()
    if (!d || !api) return
    void api.didChange({ projectId: d.projectId, path: d.path, text: d.text(), version: d.version() })
  }

  const closeCurrent = (): void => {
    cancel()
    const d = doc
    doc = null
    if (d) noteDocClose(d.projectId, d.path)
    const api = getApi()
    if (d && api) void api.didClose({ projectId: d.projectId, path: d.path })
  }

  return {
    open(next) {
      // 换文件先关旧的。不关的话主进程那张表会一直留着它(上限是 48,到顶才淘汰),
      // 而 server 手上也一直开着一份没人看的文档。
      if (doc && (doc.path !== next.path || doc.projectId !== next.projectId)) closeCurrent()
      cancel()
      doc = next
      // ⚠️ 在 `getApi()` 那句**之前**。api 还没好(window.api 没注入 / 预览面板那条路)
      //    的时候提前 return 的话,状态表里永远没有这份文件的条目 —— 那行字从此不画,
      //    而不画和"一切正常"在屏幕上是同一件事。建条目这件事不该依赖 api 在不在。
      noteDocOpen(next.projectId, next.path)
      const api = getApi()
      if (!api) return
      void api.didOpen({ projectId: next.projectId, path: next.path, text: next.text(), version: next.version() })
    },
    changed() {
      if (!doc || timer !== null) return
      timer = setTimeout(fire, delayMs)
    },
    close: closeCurrent
  }
}
