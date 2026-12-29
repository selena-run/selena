// lsp-ipc 的口子:多 server 聚合/去重/错误隔离/三态开关/远程短路/入参形状。
// 方案 设计文档 §3.4 / §9 / §11 / §12.4。
//
// 这一层**不起任何真 language server**:`./lsp/pool` 整个 mock 掉,`acquire()` 回的是
// 测试自己拼的假 client(定义行为靠 `okClient`/`throwingClient`)。`./lsp/catalog` **不 mock**——
// 它是纯数据 + 文件系统读(§3 的三层合并、root 判定、四档发现链),真实跑一遍成本很低
// (读几个小 json、`existsSync` 几次),而且这正是 lsp-ipc.ts 和 catalog.ts 的接缝,
// mock 掉接缝就等于只测了自己写的桩。
//
// 固定装置(一次性建在临时目录里,整份测试共用):
//   PROJECT_ROOT/.selena/lsp.json   四个自造条目 wv / alpha / beta / solo,分别认领
//                                    .wave / .foo(两个都认)/ .solo —— 都是真实世界不存在
//                                    的后缀,不会撞上 builtinSpecs() 那七个内置条目。
//   PROJECT_ROOT/ROOT_MARKER         四个条目共用的 root 标记,放在 PROJECT_ROOT 自己,
//                                    于是 findRoot 第一步就命中,不用造多级目录。
//   PROJECT_ROOT/node_modules/.bin/* 四个条目的命令,resolveCommand 走「project」那一档,
//                                    不碰真 PATH(省得在不同机器上 flaky)。
// 请求里的 `path`/`text` 全是字符串,不对应真实存在的文件 —— definition() 全程不读盘里的
// 文件内容(text 由渲染层随请求带来),所以没必要真造那些文件。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CH } from '../shared/api/channels'
import type {
  LspApplyRenameRequest,
  LspApplyRenameResult,
  LspDefinitionResult,
  LspDocState,
  LspHoverResult,
  LspKnownEntry,
  LspPositionRequest,
  LspPrepareRenameResult,
  LspProblem,
  LspReferencesResult,
  LspRenameRequest,
  LspRenameResult,
  LspServerSpec,
  LspStatus,
  LspSymbolsResult
} from '../shared/lsp'
import type { ProjectLspSettings } from '../shared/project'
import type { RemoteFsFailure } from './harness-fs'
import { LspStartError, LspDeadError } from './lsp/client'
import { LspTimeoutError } from './lsp/protocol'
// 全局开关(§9 第一档)刻意**不 mock**:它自己的落盘面已经在 settings.test.ts 钉过,这里
// 只是借用真实实现在这个假的 USER_DATA 目录里开/关一下,测 definition() 认不认它。
import { setLspDownloadConsent, setLspGloballyEnabled } from './lsp/settings'

// ── electron:ipcMain.handle 捕获 + app.getPath 给临时目录 ───────────────────────────
const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
const USER_DATA = mkdtempSync(join(tmpdir(), 'lsp-ipc-userdata-'))
const HOME = mkdtempSync(join(tmpdir(), 'lsp-ipc-home-'))
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { getPath: (name: string) => (name === 'userData' ? USER_DATA : HOME) }
}))

// ── fs:只包一层 readFileSync,用来数「同一份文件被读了几次」 ───────────────────────────
//
// `fillPreviews` 读的是**真磁盘**(见它自己的注释),E 组要验证的「按文件分组、一个文件
// 只读一次」脱离真文件系统测不出来 —— 所以这里不是整体 mock 掉 `fs`,而是用 `importOriginal`
// 把真实实现原样转发,只在 `readFileSync` 外面套一层能数调用次数的壳。
// ⚠️ `vi.mock('fs', …)` 在这个 Node 版本上会**连带**影响本文件顶部 `from 'node:fs'` 的
//    那几个导入(两种写法指向同一个底层模块),所以下面必须 `mockImplementation(actual.readFileSync)`
//    而不是简单地 `vi.fn()` 占位 —— 否则本文件自己读 `.selena/lsp.json` 原文那几行也会跟着失真。
const { readFileSyncSpy } = vi.hoisted(() => ({ readFileSyncSpy: vi.fn() }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  readFileSyncSpy.mockImplementation(actual.readFileSync)
  return { ...actual, readFileSync: readFileSyncSpy }
})

// ── ./projects:dir/harness/id 解析 + 项目的 lsp 开关表 ─────────────────────────────
const DEFAULT_PROJECT_ID = 'proj1'
/** E0 那组用的空处境底板,和 `lsp-ipc.ts` 里的 `EMPTY_DOC_STATE` 同一份形状。 */
const EMPTY_STATE: LspDocState = { disabled: null, noSpec: null, ready: [], needsOptIn: [], remote: null }
let projectDir: string | null = null
let projectHarnessId = 'local'
const projectSettings = new Map<string, ProjectLspSettings>()
const dirForRequestCalls: unknown[] = []
vi.mock('./projects', () => ({
  dirForRequest: (projectId?: unknown) => {
    dirForRequestCalls.push(projectId)
    return projectDir
  },
  harnessForRequest: (_projectId?: unknown) => projectHarnessId,
  idForRequest: (projectId?: unknown) => (typeof projectId === 'string' && projectId ? projectId : DEFAULT_PROJECT_ID),
  projectLsp: (id: string) => projectSettings.get(id),
  setProjectLsp: vi.fn(),
  // status() 靠它把 projectId 翻成人话里的项目名(设置页"在「XXX」里启用"那句话)。
  listProjects: () => ({
    projects: [{ id: DEFAULT_PROJECT_ID, name: '测试项目', kind: 'opened', dir: PROJECT_ROOT }],
    currentProjectId: DEFAULT_PROJECT_ID
  })
}))

// ── ./harness-store:「这台 harness 是不是远程」+ 目标机器选择器那张单子 ─────────────
const remoteHarnessIds = new Set<string>()
/** 远程节点在哪台 VM 上(colima profile)。没写的用自己的 id 当 profile = 各是各的机器。 */
const profiles = new Map<string, string>()
/** 本机除了内建那条之外的引擎记录。 */
const localExtra: string[] = []
vi.mock('./harness-store', () => {
  // §16.4 的目标机器单子。本机那条永远在,远程的照 `remoteHarnessIds` 现编。
  const list = (): Array<{ id: string; name: string; location: string; transport?: unknown }> => [
    { id: 'local', name: '本机', location: 'local' },
    ...localExtra.map((id) => ({ id, name: id, location: 'local' })),
    ...[...remoteHarnessIds].map((id) => ({
      id,
      name: id,
      location: 'remote',
      transport: { kind: 'colima', profile: profiles.get(id) ?? id, localPort: 60790 }
    }))
  ]
  return {
    isRemoteHarness: (id?: string) => !!id && remoteHarnessIds.has(id),
    listHarnessRecords: list,
    harnessRecord: (id: string) => list().find((h) => h.id === id)
  }
})

// ── ./harness/remote-fs:远程那一趟换成假的 ────────────────────────────────────────
//
// 真 `remoteFsTry` 要一个活着的执行节点(HTTP + Bearer),这一层测不了也不该测 ——
// 它自己的面(coerce 表、`UNKNOWN_OP_PREFIX` → `stale-node` 的翻译)在 remote-fs 的
// 测试里钉过。这里只关心 lsp-ipc.ts 的两件事:**送过去的是什么**(root/path/gates/op)、
// **回来的怎么用**(成功原样放行、失败翻成哪一种 `remote-failed`)。
type FakeRemoteReply = { ok: true; value: unknown } | { ok: false; failure: RemoteFsFailure }
const remoteCalls: Array<{ harnessId: string; req: Record<string, unknown> }> = []
// 给函数形式是因为一次用户操作会打**两趟**不同的 op(关掉开关 = `lsp.dispose` + 接着
// 一趟 `lsp.status`),固定回一个值的话这两趟会互相顶掉。
let remoteReply: FakeRemoteReply | ((req: Record<string, unknown>) => FakeRemoteReply) = { ok: true, value: null }
vi.mock('./harness/remote-fs', () => ({
  remoteFsTry: async (harnessId: string, r: Record<string, unknown>) => {
    remoteCalls.push({ harnessId, req: r })
    return typeof remoteReply === 'function' ? remoteReply(r) : remoteReply
  }
}))

// ── ./fs-ipc:applyRename 落盘走的那唯一入口,换成假的 ───────────────────────────────
//
// 真 `rewriteIoFor` 要拉 electron/projects/git-state 一整串重依赖(见它自己文件头的
// 注释),这一层只关心 `applyRename()` 怎么用它回的 `{read, write}`:两段式(先全读完
// 再全写)、mtime 冲突怎么分流。`io.read`/`io.write` 本身的真实现(本机 fs / 远程 RPC)
// 不是这份测试的范围。
type FakeReadResult = { content: string; truncated: boolean; binary: boolean; bytes: number; mtime: number }
type FakeWriteResult = { ok: boolean; conflict: boolean; mtime: number }
const fakeRead = (content: string, mtime = 1) =>
  ({ content, truncated: false, binary: false, bytes: content.length, mtime }) satisfies FakeReadResult
let fakeIo: { read: (rel: string) => Promise<FakeReadResult | null>; write: (rel: string, content: string, expectMtime: number) => Promise<FakeWriteResult> } | null = null
const rewriteIoForCalls: unknown[] = []
const readCalls: string[] = []
const writeCalls: Array<{ rel: string; content: string; expectMtime: number }> = []
vi.mock('./fs-ipc', () => ({
  rewriteIoFor: (pid: unknown) => {
    rewriteIoForCalls.push(pid)
    if (!fakeIo) return null
    const io = fakeIo
    return {
      read: async (rel: string) => {
        readCalls.push(rel)
        return io.read(rel)
      },
      write: async (rel: string, content: string, expectMtime: number) => {
        writeCalls.push({ rel, content, expectMtime })
        return io.write(rel, content, expectMtime)
      }
    }
  }
}))

// ── ./lsp/pool:整个换成假池子,acquire() 按 serverId 查表 ───────────────────────────
//
// 真 LspPool 的并发去重/驱逐/预算求和已经在 pool.test.ts 钉过,这里不重复验证那些——
// 这一层只关心「lsp-ipc.ts 怎么用 acquire() 的返回值和异常」。
type FakeLoc = { absPath: string; line: number; column: number }
type FakeSymbol = { name: string; kind: number; container?: string; line: number; column: number; depth: number }
type FakePrepareRename = {
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
  placeholder: string | null
  canRename: boolean
}
type FakeWorkspaceEdit = {
  edits: Array<{ absPath: string; startLine: number; startColumn: number; endLine: number; endColumn: number; newText: string }>
  fileOps: number
}
type FakeClient = {
  hasDefinitionProvider: boolean
  hasReferencesProvider: boolean
  hasDocumentSymbolProvider: boolean
  hasHoverProvider: boolean
  hasRenameProvider: boolean
  hasPrepareRenameProvider: boolean
  definition: (args: unknown) => Promise<FakeLoc[]>
  references: (args: unknown) => Promise<FakeLoc[]>
  documentSymbol: (args: unknown) => Promise<FakeSymbol[]>
  hover: (args: unknown) => Promise<string | null>
  prepareRename: (args: unknown) => Promise<FakePrepareRename>
  rename: (args: unknown) => Promise<FakeWorkspaceEdit>
}
const acquireImpl = new Map<string, () => Promise<FakeClient>>()
const acquireCalls: Array<{ serverId: string; root: string }> = []
// ── snapshot/dispose:默认空,removeServer/关开关那组测试按需往 snapshotImpl 里塞实例 ──
//
// 之前这儿 `snapshot()` 恒回 `[]`、`dispose()` 不记录任何东西 —— 够验证"关开关会不会
// 往远程发 lsp.dispose"(那组用例走的是 remote 分支),但验不出**本机**这一档
// `disposeBoth` 真的调用了 `pool.dispose()`。`removeServer` 成功后那句 "立刻收掉它的
// 进程" 就靠这两本账:`snapshotImpl` 配好「这个 serverId 此刻有实例在跑」,
// `disposeCalls` 记住 `pool.dispose()` 真的被点名调用过。
const snapshotImpl = new Map<string, Array<{ root: string }>>()
const snapshotCalls: string[] = []
const disposeCalls: Array<{ serverId: string; root: string }> = []
let disposeAllCalls = 0
vi.mock('./lsp/pool', () => {
  class FakeLspPool {
    budgetBytes: number | null = null
    async acquire(spec: { id: string }, root: string): Promise<FakeClient> {
      acquireCalls.push({ serverId: spec.id, root })
      const impl = acquireImpl.get(spec.id)
      if (!impl) throw new Error(`test 没给 ${spec.id} 配 acquire 行为`)
      return impl()
    }
    async sample(): Promise<void> {}
    // ⚠️ `DocBuffers` 靠它找"此刻活着的 client"去 didOpen/didChange。这份测试里一个真 client
    //    都没有 —— **空数组是正确答案**,不是占位:E0 那组要看的是「处境那句话」,而诊断
    //    推送本身由 `lsp/doc-buffers.test.ts` 自己的 rig 测。少了这个方法整条 didOpen 会抛,
    //    而报错指着 doc-buffers,和 lsp-ipc 没关系。
    liveInstances(): Array<{ serverId: string; root: string; client: unknown }> {
      return []
    }
    snapshot(serverId: string): Array<{ root: string }> {
      snapshotCalls.push(serverId)
      return snapshotImpl.get(serverId) ?? []
    }
    totalRss(): number {
      return 0
    }
    killAll(): void {}
    async disposeAll(): Promise<void> {
      disposeAllCalls++
    }
    async dispose(serverId: string, root: string): Promise<void> {
      disposeCalls.push({ serverId, root })
    }
  }
  return { LspPool: FakeLspPool }
})

// ── ./lsp/install:换掉真 npm ────────────────────────────────────────────────────
//
// 这一层要测的是**控制面怎么调度安装**(哪一档、几把闸、谁掐得掉谁),不是 npm。
// 装包本身在 `lsp/install.test.ts` 里测。这里的替身**永不 resolve** —— 因为要看的
// 恰恰是"还在装的时候"那一刻的状态。
// ⚠️ `fanout` 也得换掉:真 `broadcast` 要 `BrowserWindow.getAllWindows()` + `ButlerViewManager`,
//    而这份测试的 electron 替身只有 `ipcMain`/`app`。不换的话,**第一条进度广播就抛**,
//    表现是 install() 整个 reject,而报错里写的是 "No BrowserWindow export" —— 和安装毫无关系。
const broadcasts: Array<{ channel: string; payload: unknown }> = []
vi.mock('./fanout', () => ({
  broadcast: (channel: string, payload: unknown) => {
    broadcasts.push({ channel, payload })
  }
}))

const installCalls: Array<{ serverId: string; userDataDir: string; signal?: AbortSignal }> = []
vi.mock('./lsp/install', () => ({
  installServer: (
    spec: { id: string },
    deps: { userDataDir: string; signal?: AbortSignal }
  ): Promise<never> => {
    installCalls.push({ serverId: spec.id, userDataDir: deps.userDataDir, signal: deps.signal })
    return new Promise<never>(() => {})
  },
  // ⚠️ 真的那个会去**这台机器**上找 cargo/dotnet/gem/python3(还要真跑一次 python3 -c
  //    看 venv 在不在)。这份测试跑在沙箱里,答案取决于谁的机器 —— 钉成 `[]`,
  //    「工具链这件事」本身由 `lsp/install.test.ts` 的 probeToolchains 那组测。
  probeToolchains: (): Promise<string[]> => Promise.resolve([]),
  // 同理:真的那个要在这台机器上跑 `java -version`。钉成 `{}`(探过了,没有)——
  // 「运行时这件事」本身由 `lsp/install.test.ts` 的 probeRuntimes 那组测。
  probeRuntimes: (): Promise<Record<string, string>> => Promise.resolve({})
}))

// ── 固定装置:临时项目目录 + 四个自造 server 条目 ───────────────────────────────────
const PROJECT_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-ipc-project-')))
const OUTSIDE_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-ipc-outside-')))
mkdirSync(join(PROJECT_ROOT, '.selena'), { recursive: true })
mkdirSync(join(PROJECT_ROOT, 'node_modules', '.bin'), { recursive: true })
writeFileSync(join(PROJECT_ROOT, 'ROOT_MARKER'), '')
for (const bin of ['wv-bin', 'alpha-bin', 'beta-bin', 'solo-bin']) {
  writeFileSync(join(PROJECT_ROOT, 'node_modules', '.bin', bin), '')
}
const specEntry = (id: string, ext: string, bin: string) => ({
  id,
  name: `${id} 测试服务`,
  languages: ['x'],
  fileMatch: [ext],
  rootMarkers: ['ROOT_MARKER'],
  command: { argv: [bin] }
})
writeFileSync(
  join(PROJECT_ROOT, '.selena', 'lsp.json'),
  JSON.stringify({
    servers: [
      specEntry('wv', '.wave', 'wv-bin'),
      specEntry('alpha', '.foo', 'alpha-bin'),
      specEntry('beta', '.foo', 'beta-bin'),
      specEntry('solo', '.solo', 'solo-bin')
    ]
  })
)

const { registerLspIpc, __testing } = await import('./lsp-ipc')
registerLspIpc()

// ── 测试用小工具 ────────────────────────────────────────────────────────────────
const callDefinition = (r: unknown): Promise<LspDefinitionResult> =>
  Promise.resolve(handlers.get(CH.lsp.definition)?.({}, r)) as Promise<LspDefinitionResult>

const callStatus = (projectId?: string): Promise<LspStatus> =>
  Promise.resolve(handlers.get(CH.lsp.status)?.({}, projectId)) as Promise<LspStatus>

const callReferences = (r: unknown): Promise<LspReferencesResult> =>
  Promise.resolve(handlers.get(CH.lsp.references)?.({}, r)) as Promise<LspReferencesResult>

const callSymbols = (r: unknown): Promise<LspSymbolsResult> =>
  Promise.resolve(handlers.get(CH.lsp.symbols)?.({}, r)) as Promise<LspSymbolsResult>

const callHover = (r: unknown): Promise<LspHoverResult> =>
  Promise.resolve(handlers.get(CH.lsp.hover)?.({}, r)) as Promise<LspHoverResult>

const callPrepareRename = (r: unknown): Promise<LspPrepareRenameResult> =>
  Promise.resolve(handlers.get(CH.lsp.prepareRename)?.({}, r)) as Promise<LspPrepareRenameResult>

const callRename = (r: unknown): Promise<LspRenameResult> =>
  Promise.resolve(handlers.get(CH.lsp.rename)?.({}, r)) as Promise<LspRenameResult>

const callApplyRename = (r: unknown): Promise<LspApplyRenameResult> =>
  Promise.resolve(handlers.get(CH.lsp.applyRename)?.({}, r)) as Promise<LspApplyRenameResult>

const req = (overrides: { path: string; projectId?: string; line?: number; column?: number; text?: string }) => ({
  line: 1,
  column: 1,
  text: '// FakeClient 不读这段内容\n',
  projectId: DEFAULT_PROJECT_ID,
  ...overrides
})

// rename 请求比 req() 多一个 newName,单独给一个 builder。
const reqRename = (overrides: {
  path: string
  newName: string
  projectId?: string
  line?: number
  column?: number
  text?: string
}): LspRenameRequest => ({
  line: 1,
  column: 1,
  text: '// FakeClient 不读这段内容\n',
  projectId: DEFAULT_PROJECT_ID,
  ...overrides
})

// symbols 请求没有 line/column(问的是整份文件),单独给一个 builder,免得和上面那个的
// 可选字段混在一起看不出区别。
const reqSymbols = (overrides: { path: string; projectId?: string; text?: string }) => ({
  text: '// FakeClient 不读这段内容\n',
  projectId: DEFAULT_PROJECT_ID,
  ...overrides
})

// 四个能力位缺省全 false、四个方法缺省全给"没有"——每个 ok/throwing builder 只覆盖自己
// 关心的那一个能力位 + 方法,免得 definition 专用的 builder 也要操心 hover 该回什么。
const baseCaps = {
  hasDefinitionProvider: false,
  hasReferencesProvider: false,
  hasDocumentSymbolProvider: false,
  hasHoverProvider: false,
  hasRenameProvider: false,
  hasPrepareRenameProvider: false
}
const baseMethods = {
  definition: async () => [],
  references: async () => [],
  documentSymbol: async () => [],
  hover: async () => null,
  prepareRename: async () => ({ range: null, placeholder: null, canRename: true }),
  rename: async () => ({ edits: [], fileOps: 0 })
}

const okClient = (locs: FakeLoc[]) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasDefinitionProvider: true,
  definition: async () => locs
})
const throwingClient = (err: unknown) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasDefinitionProvider: true,
  definition: async () => {
    throw err
  }
})

const okReferencesClient = (locs: FakeLoc[]) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasReferencesProvider: true,
  references: async () => locs
})

const okSymbolsClient = (items: FakeSymbol[]) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasDocumentSymbolProvider: true,
  documentSymbol: async () => items
})

const okHoverClient = (md: string | null) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasHoverProvider: true,
  hover: async () => md
})

const okPrepareRenameClient = (p: FakePrepareRename) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasPrepareRenameProvider: true,
  prepareRename: async () => p
})

const okRenameClient = (we: FakeWorkspaceEdit) => async (): Promise<FakeClient> => ({
  ...baseCaps,
  ...baseMethods,
  hasRenameProvider: true,
  rename: async () => we
})

const specFixture = (id: string): LspServerSpec => ({
  id,
  name: id,
  languages: ['x'],
  fileMatch: ['.x'],
  rootMarkers: [],
  command: { argv: [id] }
})

beforeEach(() => {
  projectDir = PROJECT_ROOT
  projectHarnessId = 'local'
  projectSettings.clear()
  remoteHarnessIds.clear()
  profiles.clear()
  localExtra.length = 0
  remoteCalls.length = 0
  remoteReply = { ok: true, value: null }
  acquireImpl.clear()
  acquireCalls.length = 0
  snapshotImpl.clear()
  snapshotCalls.length = 0
  disposeCalls.length = 0
  disposeAllCalls = 0
  dirForRequestCalls.length = 0
  readFileSyncSpy.mockClear()
  fakeIo = null
  rewriteIoForCalls.length = 0
  readCalls.length = 0
  writeCalls.length = 0
  // './lsp/settings' 没被 mock(它是真实的 sidecar,见那条 import 上面的注释),它的内存缓存
  // 跨用例持续存在 —— 不在这儿摁回"开",前一条用例关了全局开关会把后面所有用例一起拖下水。
  setLspGloballyEnabled(true)
  // 同上,`downloadConsent` 也是真落盘的、跨用例活着的。K 组给过同意之后不摁回来的话,
  // 后面每一条用例都活在"已经同意过"的世界里 —— 而那正是 K 组要分辨的两半之一。
  setLspDownloadConsent(null)
})

// ── #3 后缀没有任何条目 ───────────────────────────────────────────────────────────
describe('no-spec:后缀没有任何 server 条目', () => {
  it('四个自造条目 + 七个内置条目都不认 .xyz → no-spec,带着点的 ext', async () => {
    const r = await callDefinition(req({ path: 'ghost.xyz' }))
    expect(r).toEqual({ locations: [], asked: [], problems: [{ kind: 'no-spec', ext: '.xyz' }] })
    // 分辨力:写错了「取 ext 不带点」或者「落到别的 problem kind」这里都会红。
    expect(acquireCalls).toHaveLength(0)
  })
})

// ── #2 远程项目整条转给节点,而且这一叉发生在碰本机文件系统之前(§12) ────────────────
//
// ⚠️ 2026-10-21 之前这一组测的是「远程项目一律回 remote-unsupported」。那一期的限制
//    已经没有了 —— server 现在跑在节点里,远程项目和本机项目走**同一条路**。
//    保留下来的那半条断言是 `acquireCalls` 为 0:控制面这台机器上**绝不能**起 server,
//    因为源码在 VM 里,在 mac 上起一个 server 去服务 VM 的项目不是慢,是看不见文件。
describe('远程项目(§12):整条转给节点,控制面不起 server', () => {
  it('远程 harness + 装好且开着的 server → 一次本机 acquire 都不打,原样转成 lsp.definition', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    // ★ 关键装置:'wv' 不是"没装"或"没开"——它 gate 是 on、root/command 在**控制面这台
    //   机器上**也能解出来、acquireImpl 也配好了会成功。远程这一叉如果判晚了,这条请求
    //   会一路跑到 acquire,下面第一条断言就会抓到。
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    acquireImpl.set('wv', okClient([{ absPath: join(PROJECT_ROOT, 'x.wave'), line: 1, column: 1 }]))
    remoteReply = {
      ok: true,
      value: {
        locations: [{ path: 'lib/x.wave', line: 7, column: 3, serverId: 'wv' }],
        asked: ['wv'],
        problems: []
      }
    }

    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(acquireCalls).toHaveLength(0) // ← 控制面没起任何 server
    expect(remoteCalls).toHaveLength(1)
    expect(remoteCalls[0]!.harnessId).toBe('vm-node')
    expect(remoteCalls[0]!.req).toMatchObject({
      op: 'lsp.definition',
      root: PROJECT_ROOT,
      path: 'main.wave',
      line: 1,
      column: 1,
      // 开关是控制面的真相,每趟都带过去(节点不记忆、不补默认值)
      gates: { wv: 'on' }
    })
    // 节点的回包**原样**放行 —— 控制面这边不再加工,不然就有了第二份后处理。
    expect(r).toEqual({
      locations: [{ path: 'lib/x.wave', line: 7, column: 3, serverId: 'wv' }],
      asked: ['wv'],
      problems: []
    })
  })

  it('这一叉赶在 realpath/条目表之前:项目目录在控制面上根本不存在也照样问得出去', async () => {
    // VM 里的路径在 mac 上多半不存在。判晚了的话 `specsFor` 会读一个不存在的
    // `.selena/lsp.json`,拿空条目表一匹配就回 `no-spec`——一句彻底的假话。
    projectDir = join(OUTSIDE_ROOT, '不存在的-vm-项目')
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    remoteReply = { ok: true, value: { locations: [], asked: ['wv'], problems: [] } }

    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(r.problems).toEqual([]) // ← 判晚了这里会是 [{ kind: 'no-spec', ext: '.wave' }]
    expect(remoteCalls).toHaveLength(1)
  })

  it('没表过态的 server 不进 gates(节点那边缺席按 unset 办,于是回 needs-opt-in)', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    // alpha 开着、beta 显式关着、solo 压根没表过态
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: false } })
    remoteReply = { ok: true, value: { locations: [], asked: [], problems: [] } }

    await callDefinition(req({ path: 'main.foo' }))
    // 分辨力:给没表过态的补一个 'on' 的实现在这里会多出一个键 —— 而那意味着用户还没
    // 答应,VM 里就已经起了一个 server。
    expect(remoteCalls[0]!.req.gates).toEqual({ alpha: 'on', beta: 'off' })
  })

  it('一趟没说成话 → 四种 why 分开报,不是一句"远程跳转失败"', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })

    const cases: Array<[RemoteFsFailure, LspProblem]> = [
      [{ kind: 'unreachable' }, { kind: 'remote-failed', harnessId: 'vm-node', why: 'unreachable' }],
      [
        { kind: 'stale-node', op: 'lsp.definition' },
        { kind: 'remote-failed', harnessId: 'vm-node', why: 'stale-node', detail: 'lsp.definition' }
      ],
      [
        { kind: 'refused', reason: '越界' },
        { kind: 'remote-failed', harnessId: 'vm-node', why: 'refused', detail: '越界' }
      ],
      [{ kind: 'malformed' }, { kind: 'remote-failed', harnessId: 'vm-node', why: 'malformed' }]
    ]
    for (const [failure, problem] of cases) {
      remoteReply = { ok: false, failure }
      const r = await callDefinition(req({ path: 'main.wave' }))
      // 分辨力:合成一句的实现在这里四趟读数会一模一样。四种的修法毫无关系 ——
      // stale-node 只要断开重连,而合并后的文案会让人去重启整个 VM。
      expect(r).toEqual({ locations: [], asked: [], problems: [problem] })
    }
  })

  it('回包是 null(节点认这个 op 但没活干)→ 空结果,不是报错', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: true, value: null }
    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(r).toEqual({ locations: [], asked: [], problems: [] })
  })
})

// ── #4 三态开关:needs-opt-in / disabled / on 是三句不同的话 ─────────────────────────
describe('三态开关(§9):needs-opt-in / disabled / on 三条互不可替代', () => {
  it("没表过态(servers 里没有这个键)→ needs-opt-in,带 serverId 和 serverName,且不算'问过'", async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, {})
    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(r).toEqual({
      locations: [],
      asked: [], // ← 没问过,不是问了没结果。和下面 disabled/on 两条的 asked 对照着看。
      problems: [{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }]
    })
    expect(acquireCalls).toHaveLength(0)
  })

  it('显式表态 false → disabled,同样不算问过', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: false } })
    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(r).toEqual({ locations: [], asked: [], problems: [{ kind: 'disabled', serverId: 'wv' }] })
    expect(acquireCalls).toHaveLength(0)
  })

  it('显式表态 true → 真的去 acquire,拿到结果', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    acquireImpl.set('wv', okClient([{ absPath: join(PROJECT_ROOT, 'target.wave'), line: 9, column: 2 }]))
    const r = await callDefinition(req({ path: 'main.wave' }))
    expect(r).toEqual({
      locations: [{ path: 'target.wave', line: 9, column: 2, serverId: 'wv' }],
      asked: ['wv'],
      problems: []
    })
    expect(acquireCalls).toEqual([{ serverId: 'wv', root: PROJECT_ROOT }])
  })
})

// ── #5 多 server 聚合 + #10(part)跨项目边界的路径形状 ──────────────────────────────
describe('多 server 聚合(§3.4):一个文件被两个 server 认领是常态', () => {
  it('alpha/beta 各回一条不同的 location → 两条都在,asked 两个 id 都在;顺带验证项目内/外两种路径形状', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    acquireImpl.set('alpha', okClient([{ absPath: join(PROJECT_ROOT, 'a-target.foo'), line: 1, column: 1 }]))
    // beta 回的是项目外的一条 —— 跳进 node_modules / SDK 头文件的典型场景(§11),
    // 不该被丢掉,要带 outside:true + 绝对路径。
    acquireImpl.set('beta', okClient([{ absPath: join(OUTSIDE_ROOT, 'dep.foo'), line: 2, column: 2 }]))

    const r = await callDefinition(req({ path: 'main.foo' }))
    expect(r.asked).toEqual(['alpha', 'beta'])
    expect(r.problems).toEqual([])
    expect(r.locations).toHaveLength(2)
    expect(r.locations).toContainEqual({ path: 'a-target.foo', line: 1, column: 1, serverId: 'alpha' })
    expect(r.locations).toContainEqual({
      path: join(OUTSIDE_ROOT, 'dep.foo'),
      line: 2,
      column: 2,
      serverId: 'beta',
      outside: true
    })
  })
})

// ── #6 错误隔离:一个崩了不许拖累另一个,且两者可以同时非空(真值表第二行) ───────────────
describe('错误隔离(§3.4 核心):locations 非空和 problems 非空可以同时成立', () => {
  it('alpha 正常回一条,beta 抛异常 → locations 和 problems 同时非空', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    acquireImpl.set('alpha', okClient([{ absPath: join(PROJECT_ROOT, 'ok.foo'), line: 3, column: 1 }]))
    acquireImpl.set('beta', throwingClient(new LspTimeoutError('textDocument/definition', 5_000)))

    const r = await callDefinition(req({ path: 'main.foo' }))
    // 分辨力:用一个大 try 包住整个 Promise.all 的实现,会让 beta 的异常直接
    // reject 掉整条 definition() 调用(或者把 alpha 的结果一起吞掉)—— 这两条
    // 断言任何一条单独成立都抓不住那种写法,必须**同时**成立。
    expect(r.locations).not.toHaveLength(0)
    expect(r.problems).not.toHaveLength(0)
    expect(r.locations).toEqual([{ path: 'ok.foo', line: 3, column: 1, serverId: 'alpha' }])
    expect(r.problems).toEqual([{ kind: 'request-timeout', serverId: 'beta', ms: 5_000 }])
    expect(r.asked).toEqual(['alpha', 'beta']) // beta 问过了,只是答错了
  })
})

// ── #7 去重:按 (path,line,column),不带 serverId ────────────────────────────────────
describe('去重(§3.4 ③ 刻意偏离 VSCode):键里不带 serverId', () => {
  it('alpha/beta 回同一个 (path,line,column) → 只剩一条,保留先出现的(alpha)', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    const sameSpot = { absPath: join(PROJECT_ROOT, 'dup.foo'), line: 5, column: 10 }
    acquireImpl.set('alpha', okClient([sameSpot]))
    acquireImpl.set('beta', okClient([sameSpot]))

    const r = await callDefinition(req({ path: 'main.foo' }))
    // 分辨力:去重键里误带 serverId 的实现,这里会留下两条(alpha 和 beta 的 serverId 不同,
    // "键"就不会撞)。只有不带 serverId 才会把它们判成同一条。
    expect(r.locations).toEqual([{ path: 'dup.foo', line: 5, column: 10, serverId: 'alpha' }])
    expect(r.asked).toEqual(['alpha', 'beta']) // 去重只影响 locations,不影响 asked
  })
})

// ── #8 问过了但没结果 ≠ 没问(真值表第三行) ───────────────────────────────────────
describe('"这里没有定义" 不是错误(§11)', () => {
  it('solo 回空数组 → locations/problems 都空,但 asked 里有它', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okClient([]))
    const r = await callDefinition(req({ path: 'main.solo' }))
    expect(r).toEqual({ locations: [], asked: ['solo'], problems: [] })
  })
})

// ── #9 错误映射:全部靠 instanceof,不许靠字符串匹配 ─────────────────────────────────
describe('problemFor:§11 那张表,全部按类型判别', () => {
  it('LspStartError(spawn-failed) → spawn-failed,带 exitCode/stderr', () => {
    const p = __testing.problemFor(specFixture('s'), new LspStartError('spawn-failed', 127, 'command not found', 42))
    expect(p).toEqual({ kind: 'spawn-failed', serverId: 's', exitCode: 127, stderr: 'command not found' })
  })

  it('LspStartError(handshake-timeout) → handshake-timeout,带 ms', () => {
    const p = __testing.problemFor(specFixture('s'), new LspStartError('handshake-timeout', null, '', 20_000))
    expect(p).toEqual({ kind: 'handshake-timeout', serverId: 's', ms: 20_000 })
  })

  it('LspStartError(handshake-rejected) → handshake-rejected,带 server 自己说的那句话', () => {
    const p = __testing.problemFor(
      specFixture('s'),
      new LspStartError('handshake-rejected', null, '', 62, { code: -32603, message: 'isNeovim' })
    )
    // 分辨力:映成 spawn-failed(旧的那条兜底)的话 kind 和字段全不一样;而丢掉 `rejected`
    // 的实现会在这里缺 message —— 那正是整条链上唯一知道真原因的东西。
    expect(p).toEqual({ kind: 'handshake-rejected', serverId: 's', code: -32603, message: 'isNeovim' })
  })

  it('LspStartError(handshake-rejected) 但没带 rejected ⇒ 退回 spawn-failed,而不是造一条缺字段的 problem', () => {
    const p = __testing.problemFor(specFixture('s'), new LspStartError('handshake-rejected', 1, 'boom', 62))
    expect(p).toEqual({ kind: 'spawn-failed', serverId: 's', exitCode: 1, stderr: 'boom' })
  })

  it('LspDeadError → crashed,带 exitCode/stderr(stderrTail 进 stderr 字段)', () => {
    const p = __testing.problemFor(specFixture('s'), new LspDeadError('tail of stderr', 9))
    expect(p).toEqual({ kind: 'crashed', serverId: 's', exitCode: 9, stderr: 'tail of stderr' })
  })

  it('LspTimeoutError → request-timeout,带 ms', () => {
    const p = __testing.problemFor(specFixture('s'), new LspTimeoutError('textDocument/definition', 8_000))
    expect(p).toEqual({ kind: 'request-timeout', serverId: 's', ms: 8_000 })
  })

  it('★ 不是靠字符串匹配:文案撞上了"请求超时"但不是 LspTimeoutError 实例 → 落回兜底的 spawn-failed', () => {
    // 这条消息是刻意抄的 LspTimeoutError 的 message 文案。如果 problemFor 是靠
    // `err.message.includes('超时')` 之类的字符串判别,这里会被误判成 request-timeout。
    const lookalike = new Error('LSP 请求超时:textDocument/definition 在 8000ms 内没有收到响应')
    const p: LspProblem = __testing.problemFor(specFixture('s'), lookalike)
    expect(p.kind).toBe('spawn-failed')
    expect(p).toEqual({ kind: 'spawn-failed', serverId: 's', exitCode: null, stderr: lookalike.message })
  })
})

// ── #10 路径:toLocation 的项目内/外形状 + within 的前缀匹配边界 ───────────────────────
describe('toLocation / within(纯函数)', () => {
  it('项目内 → 项目相对路径,没有 outside 字段', () => {
    const loc = __testing.toLocation(join(PROJECT_ROOT, 'src', 'a.ts'), PROJECT_ROOT, 3, 4, 'sid')
    expect(loc).toEqual({ path: join('src', 'a.ts'), line: 3, column: 4, serverId: 'sid' })
    expect(loc).not.toHaveProperty('outside')
  })

  it('项目外 → 绝对路径 + outside:true', () => {
    const outsideFile = join(OUTSIDE_ROOT, 'dep.ts')
    const loc = __testing.toLocation(outsideFile, PROJECT_ROOT, 3, 4, 'sid')
    expect(loc).toEqual({ path: outsideFile, line: 3, column: 4, serverId: 'sid', outside: true })
  })

  it("within('/a/b','/a/bc') 必须是 false —— 前缀匹配不拼分隔符的实现会把它判成 true", () => {
    expect(__testing.within('/a/b', '/a/bc')).toBe(false)
    expect(__testing.within('/a/b', '/a/b')).toBe(true) // 等于自己算"在里面"
    expect(__testing.within('/a/b', '/a/b/c')).toBe(true)
  })
})

// ── #11 入参形状:text 不是字符串时绝不往下走 ─────────────────────────────────────
describe('入参形状校验:渲染层送坏形状,一步都不往下走', () => {
  it('text 缺席(undefined)→ 直接回空结果,不碰 dirForRequest(更不会碰 acquire)', async () => {
    const r = await callDefinition({ path: 'main.wave', line: 1, column: 1 })
    expect(r).toEqual({ locations: [], asked: [], problems: [] })
    expect(dirForRequestCalls).toHaveLength(0)
    expect(acquireCalls).toHaveLength(0)
  })

  it('path 不是字符串 / req 本身是 null → 同样短路', async () => {
    for (const bad of [{ path: 42, line: 1, column: 1, text: 'x' }, null, undefined]) {
      const r = await callDefinition(bad)
      expect(r).toEqual({ locations: [], asked: [], problems: [] })
    }
    expect(dirForRequestCalls).toHaveLength(0)
  })
})

// ── #7 serverGate:三态,不是布尔(§9 第三档) ────────────────────────────────────────
describe('serverGate(纯函数):三态互不可替代', () => {
  it("servers['ts'] === true → 'on'", () => {
    projectSettings.set('p1', { servers: { ts: true } })
    expect(__testing.serverGate('p1', 'ts')).toBe('on')
  })

  it("servers['ts'] === false → 'off'", () => {
    projectSettings.set('p1', { servers: { ts: false } })
    expect(__testing.serverGate('p1', 'ts')).toBe('off')
  })

  it("键不在表里(包括 servers 表整个缺席)→ 'unset'", () => {
    projectSettings.set('p1', { servers: { other: true } })
    expect(__testing.serverGate('p1', 'ts')).toBe('unset')
    projectSettings.set('p2', {})
    expect(__testing.serverGate('p2', 'ts')).toBe('unset')
  })

  // ── #8 ⭐ serverGate 不理会项目总开关 ─────────────────────────────────────────────
  it('⭐ 项目整个关着(enabled:false)时,serverGate 只看 servers 表,照样读出 on', () => {
    // 理由在 projectEnabled 的注释里:项目关着要报 project-disabled,伪装成 disabled
    // (「ts 在这个项目上关着」)会把用户支到一个根本没关的开关上去。serverGate 必须对
    // `enabled` 这个字段视而不见 —— 真正的"项目关着"由 definition() 里另一道早退(#10)负责。
    projectSettings.set('p1', { enabled: false, servers: { ts: true } })
    expect(__testing.serverGate('p1', 'ts')).toBe('on')
  })
})

// ── #9 projectEnabled:缺席跟随全局(=开) ───────────────────────────────────────────
describe('projectEnabled(纯函数,§9 第二档)', () => {
  it('缺席(servers 表存在但没有 enabled 字段,或整个 lsp 配置缺席)→ true', () => {
    projectSettings.set('p1', {})
    expect(__testing.projectEnabled('p1')).toBe(true)
    expect(__testing.projectEnabled('no-such-project')).toBe(true)
  })

  it('enabled: false → false', () => {
    projectSettings.set('p1', { enabled: false })
    expect(__testing.projectEnabled('p1')).toBe(false)
  })

  it('enabled: true → true', () => {
    projectSettings.set('p1', { enabled: true })
    expect(__testing.projectEnabled('p1')).toBe(true)
  })
})

// ── #10 ⭐ definition() 的早退顺序:每一档只产生一条 problem ─────────────────────────
describe('⭐ 早退顺序(§9 三档交叉):每条早退只报一条 problem,不是逐 server 各报一条', () => {
  it('全局关 → 只有 globally-disabled,不往下走(不碰 dirForRequest/acquire)', async () => {
    setLspGloballyEnabled(false)
    // path 特意选 .foo —— 会同时匹配 alpha/beta 两个条目。如果全局关这一档没有在
    // 「决定问谁」之前短路,下面就会看到 alpha/beta 各自的 problem,而不是这一条。
    const r = await callDefinition(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'globally-disabled' }])
    expect(acquireCalls).toHaveLength(0)
    expect(dirForRequestCalls).toHaveLength(0) // 全局这一档比"找项目目录"还靠前
  })

  it('全局开、项目关 → 只有 project-disabled 这一条,不是 alpha/beta 各报一条 disabled', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false, servers: { alpha: true, beta: true } })
    const r = await callDefinition(req({ path: 'main.foo' }))
    // 分辨力:旧行为是逐个 server 各报一条 `disabled`——那样这里会是两条,同一件事被说两遍。
    expect(r.problems).toEqual([{ kind: 'project-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('两档都开、远程项目 → 转给节点,控制面一次 acquire 都不打', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    const r = await callDefinition(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([])
    expect(acquireCalls).toHaveLength(0)
    expect(remoteCalls.map((c) => c.req.op)).toEqual(['lsp.definition'])
  })
})

// ── #11 status():globalEnabled / projectEnabled 是两个独立字段 ──────────────────────
describe('status():globalEnabled / projectEnabled 不许合并成一个 enabled', () => {
  it('全局开、项目关 → globalEnabled===true 且 projectEnabled===false', async () => {
    setLspGloballyEnabled(true)
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false })
    const r = await callStatus(DEFAULT_PROJECT_ID)
    // 分辨力:合并成 `enabled: 全局 && 项目` 的实现在这里会把两个字段都读成 false——
    // 界面上会说"全局也关着",而用户去设置页一看,全局那个开关明明是开的。
    expect(r.globalEnabled).toBe(true)
    expect(r.projectEnabled).toBe(false)
  })

  it('projectName 来自 listProjects() 的项目名,不是 id;remote 跟着 harness 走', async () => {
    const r1 = await callStatus(DEFAULT_PROJECT_ID)
    expect(r1.projectName).toBe('测试项目')
    expect(r1.remote).toBe(false)

    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    const r2 = await callStatus(DEFAULT_PROJECT_ID)
    expect(r2.remote).toBe(true)
  })
})

// ── #11b status()/开关 在远程项目上要问节点,不能拿本机那张表顶替 ──────────────────────
describe('status() 在远程项目上说的是**那台机器**的事(§12)', () => {
  const NODE_TABLE = {
    servers: [
      {
        spec: specFixture('wv'),
        resolvedPath: '/home/u/.selena-lsp/wv/bin/wv-bin',
        resolvedFrom: 'managed',
        running: [{ pid: 4242, root: '/home/u/proj', ready: true, rss: 123, peakRss: 456, startupMs: 10, lastUsedAt: 1 }]
      }
    ],
    configErrors: ['VM 上的 lsp.json 第 3 行少个逗号'],
    totalRss: 123,
    lspDir: '/home/u/.selena-lsp'
  }

  it('⭐ 条目表/装没装/跑着几个/RSS 全部来自节点,不是本机的', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: true, value: NODE_TABLE }

    const st = await callStatus(DEFAULT_PROJECT_ID)
    // `extraIds` 是「设置页加过哪些语言」那串 id(见 lsp-ipc.ts `remoteAsk`/`status` 的注释)。
    // 这条用例没调过 addServer,USER_DATA 目录里没有 added 文件,readAdded 回空数组 ——
    // 但这个键**必须出现**:漏了它,远程项目设置页上就看不到用户在本机加过的语言。
    expect(remoteCalls[0]!.req).toEqual({ op: 'lsp.status', root: PROJECT_ROOT, extraIds: [] })
    // 分辨力:拿本机那张表顶替的实现在这里会读到四个自造条目(wv/alpha/beta/solo),
    // 而且 resolvedPath 指向 PROJECT_ROOT/node_modules/.bin —— 一张说的是另一台机器的表,
    // 界面上没有任何地方能看出来。
    expect(st.servers.map((s) => s.spec.id)).toEqual(['wv'])
    expect(st.servers[0]!.resolvedPath).toBe('/home/u/.selena-lsp/wv/bin/wv-bin')
    expect(st.servers[0]!.running[0]!.pid).toBe(4242)
    expect(st.totalRss).toBe(123)
    expect(st.configErrors).toEqual(['VM 上的 lsp.json 第 3 行少个逗号'])
    expect(st.harnessId).toBe('vm-node')
  })

  it('开关那几档仍然是**控制面**的真相 —— 节点不回,这边填', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: true, servers: { wv: true } })
    remoteReply = { ok: true, value: NODE_TABLE }

    const st = await callStatus(DEFAULT_PROJECT_ID)
    expect(st.globalEnabled).toBe(true)
    expect(st.projectEnabled).toBe(true)
    expect(st.servers[0]!.enabled).toBe(true) // ← 节点回包里压根没有这一位
  })

  it('⭐ 那一趟没说成话 → 空表 + 一条说得出缘由的 problem(不是"那边什么都没有")', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: false, failure: { kind: 'unreachable' } }

    const st = await callStatus(DEFAULT_PROJECT_ID)
    expect(st.servers).toEqual([])
    expect(st.remoteProblem).toEqual({ kind: 'remote-failed', harnessId: 'vm-node', why: 'unreachable' })
    // 本机 pool 的预算不能拿来顶 —— 那会把本机的封顶数画在 VM 的用量旁边。
    expect(st.budgetBytes).toBeNull()
    expect(st.totalRss).toBe(0)
  })

  it('本机项目一个远程请求都不打', async () => {
    await callStatus(DEFAULT_PROJECT_ID)
    expect(remoteCalls).toHaveLength(0)
    expect(await callStatus(DEFAULT_PROJECT_ID).then((s) => s.remoteProblem)).toBeUndefined()
  })
})

describe('目标机器按机器列,不按引擎记录列(同一台 VM 上 Claude Code 和 Codex 各一条)', () => {
  const at = (target?: string): Promise<LspStatus> =>
    Promise.resolve(handlers.get(CH.lsp.status)?.({}, DEFAULT_PROJECT_ID, target)) as Promise<LspStatus>
  beforeEach(() => {
    for (const id of ['vm', 'vm-codex', 'other']) remoteHarnessIds.add(id)
    profiles.set('vm', 'default')
    profiles.set('vm-codex', 'default')
  })

  it('⭐ 同一台 VM 只出一条,而且是项目自己绑的那条', async () => {
    projectHarnessId = 'vm-codex'
    expect((await at()).targets.map((t) => t.id)).toEqual(['local', 'vm-codex', 'other'])
    projectHarnessId = 'vm'
    expect((await at()).targets.map((t) => t.id)).toEqual(['local', 'vm', 'other'])
  })

  it('⭐ 本机有几个引擎也只有一条,项目绑在本机 Codex 上时就是它', async () => {
    localExtra.push('codex-local')
    projectHarnessId = 'codex-local'
    const st = await at()
    expect(st.targets.map((t) => t.id)).toEqual(['codex-local', 'vm', 'other'])
    expect(st.target).toBe('codex-local')
  })

  it('⭐ 挑的是同一台 VM 的另一条记录 ⇒ 还是项目自己那台:用项目目录问,不当成别的机器', async () => {
    projectHarnessId = 'vm-codex'
    const st = await at('vm')
    expect(st.target).toBe('vm-codex')
    expect(remoteCalls[0]).toMatchObject({ harnessId: 'vm-codex', req: { op: 'lsp.status', root: PROJECT_ROOT } })
  })

  it('真不是同一台的机器照样挑得到', async () => {
    projectHarnessId = 'vm-codex'
    expect((await at('local')).target).toBe('local')
  })
})

describe('关掉开关要把**两边**的进程都收掉(§12)', () => {
  const callSetServerEnabled = (serverId: string, on: boolean): Promise<LspStatus> =>
    Promise.resolve(handlers.get(CH.lsp.setServerEnabled)?.({}, serverId, on, DEFAULT_PROJECT_ID)) as Promise<LspStatus>
  const callRestart = (): Promise<LspStatus> =>
    Promise.resolve(handlers.get(CH.lsp.restart)?.({}, DEFAULT_PROJECT_ID)) as Promise<LspStatus>

  const nodeOk = (r: Record<string, unknown>): FakeRemoteReply =>
    r.op === 'lsp.status'
      ? { ok: true, value: { servers: [], configErrors: [], totalRss: 0, lspDir: '/x' } }
      : { ok: true, value: { disposed: true } }

  it('关掉一个 server → 节点那边也收,而且只收那一个', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = nodeOk

    await callSetServerEnabled('wv', false)
    // 分辨力:只收本机的实现在这里一条 dispose 都不会发 —— 表现是用户拨了开关、
    // VM 里那个 server 还在吃内存,他会合理地认为开关坏了。
    expect(remoteCalls.filter((c) => c.req.op === 'lsp.dispose').map((c) => c.req)).toEqual([
      { op: 'lsp.dispose', serverId: 'wv' }
    ])
  })

  it('打开一个 server → 不发 dispose(开着的东西没有要收的)', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = nodeOk
    await callSetServerEnabled('wv', true)
    expect(remoteCalls.some((c) => c.req.op === 'lsp.dispose')).toBe(false)
  })

  it('「全部重启」→ 不带 serverId 的全收', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = nodeOk
    await callRestart()
    expect(remoteCalls.filter((c) => c.req.op === 'lsp.dispose').map((c) => c.req)).toEqual([{ op: 'lsp.dispose' }])
  })

  it('节点收不掉也不让这一下失败 —— 开关的真相已经落在控制面了', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = (r) =>
      r.op === 'lsp.dispose'
        ? { ok: false, failure: { kind: 'unreachable' } }
        : { ok: true, value: { servers: [], configErrors: [], totalRss: 0, lspDir: '/x' } }
    // VM 没开机的话本来也没有进程在跑。这一趟抛出去的话,用户按一下开关会看到一个报错,
    // 而他要的那件事(下次别跑这个 server)其实已经办成了。
    await expect(callSetServerEnabled('wv', false)).resolves.toBeTruthy()
  })

  it('本机项目不发任何远程 dispose', async () => {
    await callSetServerEnabled('wv', false)
    await callRestart()
    expect(remoteCalls).toHaveLength(0)
  })
})

// ── E0:开关拨了之后,开着的文件要**重说一遍处境** ────────────────────────────────
//
// 2026-10-23 真 Electron 探针逮到的那一条:关掉总开关之后,底部那行字还写着「没有问题」,
// tone 是绿的 —— 而真相是一个人都没在看。那行字只在 `didOpen` 那一刻说过一次,而开关是
// **之后**才拨的,于是它永远停在拨开关之前那个结论上。
//
// ⚠️ 这一半只管「处境」。另一半(计数不许停在旧数上)在 `DocBuffers.clear` 推的
//    `cleared: true` 上,由 doc-buffers / diag-status 两份测试各自钉。缺任何一半,
//    屏幕上都还是那句绿的假话。
describe('⭐ E0 开关拨了,开着的文件要重说一遍处境', () => {
  const FOO = 'x.foo'
  // ⚠️ `docBuffers` 是模块级单例,`broadcasts` 也不在全局 beforeEach 的清单里 ——
  //    两样都得自己收干净,否则「一份都没开着」那条会读到上一条用例留下的 buffer。
  beforeEach(() => {
    __testing.docBuffers.closeGroup(DEFAULT_PROJECT_ID)
    broadcasts.length = 0
  })

  const docStates = (): Array<{ projectId: string; path: string; state: LspDocState }> =>
    broadcasts
      .filter((b) => b.channel === CH.lsp.docState)
      .map((b) => b.payload as { projectId: string; path: string; state: LspDocState })

  const openFoo = async (): Promise<void> => {
    writeFileSync(join(PROJECT_ROOT, FOO), 'hello')
    projectDir = PROJECT_ROOT
    // alpha 开着、beta 还没表态 —— 两档都在,重说的那句话里两档都得对。
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true } })
    await Promise.resolve(
      handlers.get(CH.lsp.didOpen)?.({}, { projectId: DEFAULT_PROJECT_ID, path: FOO, text: 'hello', version: 1 })
    )
    expect(docStates().at(-1)?.state).toMatchObject({ ready: ['alpha'], needsOptIn: ['beta'] })
    broadcasts.length = 0
  }

  const callSetGlobal = (on: boolean): Promise<LspStatus> =>
    Promise.resolve(handlers.get(CH.lsp.setGlobalEnabled)?.({}, on)) as Promise<LspStatus>
  const callSetEnabled = (on: boolean): Promise<LspStatus> =>
    Promise.resolve(handlers.get(CH.lsp.setEnabled)?.({}, on, DEFAULT_PROJECT_ID)) as Promise<LspStatus>

  it('关总开关 → 对这份开着的文件重说一句 disabled:global', async () => {
    await openFoo()
    await callSetGlobal(false)
    // 分辨力:不重说的实现在这里一条 docState 都不发 —— 那行字停在 `ready:['alpha']` 上,
    // 加上 `clear()` 推来的零计数,屏幕上就是「没有问题」(绿的)。
    expect(docStates()).toEqual([
      { projectId: DEFAULT_PROJECT_ID, path: FOO, state: { ...EMPTY_STATE, disabled: 'global' } }
    ])
  })

  it('关项目开关 → 说的是 disabled:project,不是 global(两句话用户要分得开)', async () => {
    await openFoo()
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false, servers: { alpha: true } })
    await callSetEnabled(false)
    expect(docStates()).toEqual([
      { projectId: DEFAULT_PROJECT_ID, path: FOO, state: { ...EMPTY_STATE, disabled: 'project' } }
    ])
  })

  it('⭐ 把总开关**重新打开** → 也要重说,而且说回 ready/needsOptIn', async () => {
    await openFoo()
    await callSetGlobal(false)
    broadcasts.length = 0
    await callSetGlobal(true)
    // 分辨力:只在 `!on` 那一支重说的实现,这里一条都不发 —— 那行字永远停在「诊断已关」上,
    // 用户会以为开关没生效。和 E0 是同一个病,方向反过来。
    expect(docStates()).toEqual([
      {
        projectId: DEFAULT_PROJECT_ID,
        path: FOO,
        state: { ...EMPTY_STATE, ready: ['alpha'], needsOptIn: ['beta'] }
      }
    ])
  })

  it('关掉单个 server → 那一档从 ready 里掉出去,而且不说成 disabled', async () => {
    await openFoo()
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: false } })
    await Promise.resolve(handlers.get(CH.lsp.setServerEnabled)?.({}, 'alpha', false, DEFAULT_PROJECT_ID))
    // 分辨力:`'off'` 的那档**一个字都不报**(用户自己关的,再提一遍是唠叨);
    // 把它塞进 needsOptIn 的实现会让用户去点一个他刚刚亲手关掉的开关。
    expect(docStates()).toEqual([
      { projectId: DEFAULT_PROJECT_ID, path: FOO, state: { ...EMPTY_STATE, ready: [], needsOptIn: ['beta'] } }
    ])
  })

  it('一份都没开着的时候:一条都不说(不对着空气说话)', async () => {
    projectDir = PROJECT_ROOT
    await callSetGlobal(false)
    expect(docStates()).toEqual([])
  })
})

// ── #12 configErrors:用户手写的条目文件写坏了必须说出来 ─────────────────────────────
describe('status().configErrors:项目的 .selena/lsp.json 写坏了要报出来', () => {
  it('写成坏 json → configErrors 非空(不是静默吞掉,让新加的 server 悄悄不生效)', async () => {
    const lspJsonPath = join(PROJECT_ROOT, '.selena', 'lsp.json')
    const original = readFileSync(lspJsonPath, 'utf8')
    writeFileSync(lspJsonPath, '{ 这不是合法 json')
    try {
      const r = await callStatus(DEFAULT_PROJECT_ID)
      expect(r.configErrors.length).toBeGreaterThan(0)
    } finally {
      // 固定装置是整份测试共用的(见文件头),写坏之后必须复原,否则后面任何用到
      // alpha/beta/wv/solo 四个自造条目的用例都会在这条测试之后集体失真。
      writeFileSync(lspJsonPath, original)
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// P1:references / symbols / hover —— askServers 真共用、hover 的语义分叉、
//    symbols 不去重、truncated、fillPreviews、排序、wellFormed 更严的形状校验。
// ═══════════════════════════════════════════════════════════════════════════════

// ── A:askServers 是真共用的,不是抄了四遍 —— references/symbols/hover 各补一轮早退顺序 ──
describe('⭐ references 共用 askServers 的早退顺序(§9 三档交叉,对照 definition 那一轮)', () => {
  it('全局关 → 只有 globally-disabled,一次 acquire 都不打', async () => {
    setLspGloballyEnabled(false)
    const r = await callReferences(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'globally-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('远程项目 → 转成 lsp.references 送给节点,本机不起 server', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    acquireImpl.set('wv', okReferencesClient([{ absPath: join(PROJECT_ROOT, 'x.wave'), line: 1, column: 1 }]))
    remoteReply = {
      ok: true,
      value: { references: [{ path: 'a.wave', line: 2, column: 4, serverId: 'wv' }], asked: ['wv'], problems: [] }
    }
    const r = await callReferences(req({ path: 'main.wave' }))
    expect(acquireCalls).toHaveLength(0)
    expect(remoteCalls[0]!.req.op).toBe('lsp.references')
    expect(r.references).toEqual([{ path: 'a.wave', line: 2, column: 4, serverId: 'wv' }])
  })

  it('includeDeclaration 给了才带过去,不给就**不出现**这个键', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: true, value: { references: [], asked: [], problems: [] } }

    await callReferences(req({ path: 'main.wave' }))
    // 分辨力:补一个默认值的实现在这里会多出 `includeDeclaration: true/false`——
    // 而「不给」在 LSP 里是让 server 自己定,和显式给 false 不是一回事。
    expect('includeDeclaration' in remoteCalls[0]!.req).toBe(false)

    await callReferences({ ...req({ path: 'main.wave' }), includeDeclaration: false })
    expect(remoteCalls[1]!.req.includeDeclaration).toBe(false)
  })

  it('项目关 → 只有 project-disabled 一条,不是每个 server 各一条', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false, servers: { alpha: true, beta: true } })
    const r = await callReferences(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'project-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })
})

describe('⭐ symbols 共用 askServers 的早退顺序(§9 三档交叉,对照 definition 那一轮)', () => {
  it('全局关 → 只有 globally-disabled,一次 acquire 都不打', async () => {
    setLspGloballyEnabled(false)
    const r = await callSymbols(reqSymbols({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'globally-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('远程项目 → 转成 lsp.symbols 送给节点,本机不起 server', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    acquireImpl.set('wv', okSymbolsClient([{ name: 'Foo', kind: 12, line: 1, column: 1, depth: 0 }]))
    remoteReply = {
      ok: true,
      value: {
        symbols: [{ name: 'Bar', kind: 12, line: 9, column: 1, depth: 0, serverId: 'wv', range: { startLine: 9, startColumn: 1, endLine: 12, endColumn: 2 } }],
        asked: ['wv'],
        problems: []
      }
    }
    const r = await callSymbols(reqSymbols({ path: 'main.wave' }))
    expect(acquireCalls).toHaveLength(0)
    // symbols 问的是整份文件,没有 line/column —— 带过去了就是另一个 op 的形状
    expect(remoteCalls[0]!.req).toMatchObject({ op: 'lsp.symbols', path: 'main.wave' })
    expect('line' in remoteCalls[0]!.req).toBe(false)
    expect(r.symbols.map((s) => s.name)).toEqual(['Bar'])
  })

  it('项目关 → 只有 project-disabled 一条,不是每个 server 各一条', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false, servers: { alpha: true, beta: true } })
    const r = await callSymbols(reqSymbols({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'project-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })
})

describe('⭐ hover 共用 askServers 的早退顺序(§9 三档交叉,对照 definition 那一轮)', () => {
  it('全局关 → 只有 globally-disabled,一次 acquire 都不打', async () => {
    setLspGloballyEnabled(false)
    const r = await callHover(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'globally-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('远程项目 → 转成 lsp.hover 送给节点,本机不起 server', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { wv: true } })
    acquireImpl.set('wv', okHoverClient('# 悬停说明'))
    remoteReply = { ok: true, value: { hovers: [{ markdown: '# 来自节点', serverId: 'wv' }], asked: ['wv'], problems: [] } }
    const r = await callHover(req({ path: 'main.wave' }))
    expect(acquireCalls).toHaveLength(0)
    expect(remoteCalls[0]!.req.op).toBe('lsp.hover')
    expect(r.hovers).toEqual([{ markdown: '# 来自节点', serverId: 'wv' }])
  })

  it('⭐ 远程失败在 hover 这条路上**被吞掉**,但 ⌥. 那条照常说出来', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: false, failure: { kind: 'unreachable' } }

    // 鼠标划过就触发。VM 睡着时在代码上扫一眼弹十几张「引擎连不上」,那不是提示是骚扰。
    const h = await callHover(req({ path: 'main.wave' }))
    expect(h).toEqual({ hovers: [], asked: [], problems: [] })

    // 对照组:同一个失败,definition 必须说出来 —— 否则用户按 ⌥. 什么都没发生,
    // 他会以为"这个符号没有定义",而真相是 VM 没开机。
    const d = await callDefinition(req({ path: 'main.wave' }))
    expect(d.problems).toEqual([{ kind: 'remote-failed', harnessId: 'vm-node', why: 'unreachable' }])
  })

  it('远程**成功**回来的 problems 不吞 —— 吞掉的只有"没说成话"那一类', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = {
      ok: true,
      value: { hovers: [], asked: [], problems: [{ kind: 'crashed', serverId: 'wv', serverName: 'wv' }] }
    }
    const r = await callHover(req({ path: 'main.wave' }))
    // 分辨力:把 hover 的远程分支写成"一律清空 problems"的实现在这里会读到 []。
    expect(r.problems).toEqual([{ kind: 'crashed', serverId: 'wv', serverName: 'wv' }])
  })

  it('项目关 → 只有 project-disabled 一条,不是每个 server 各一条', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { enabled: false, servers: { alpha: true, beta: true } })
    const r = await callHover(req({ path: 'main.foo' }))
    expect(r.problems).toEqual([{ kind: 'project-disabled' }])
    expect(acquireCalls).toHaveLength(0)
  })
})

// ── B:hover 的 silentOptIn —— 四条路里唯一的语义分叉 ─────────────────────────────────
describe('B. hover 的 silentOptIn:gate 为 unset 时,hover 和另外三条路说的不是同一句话', () => {
  it("'wv' 没表过态(unset)→ definition/references/symbols 都回 needs-opt-in,hover 一条 problem 都不回", async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, {})
    const needsOptIn: LspProblem = { kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }

    const def = await callDefinition(req({ path: 'main.wave' }))
    expect(def.problems).toEqual([needsOptIn])

    const refs = await callReferences(req({ path: 'main.wave' }))
    expect(refs.problems).toEqual([needsOptIn])

    const syms = await callSymbols(reqSymbols({ path: 'main.wave' }))
    expect(syms.problems).toEqual([needsOptIn])

    // ★ 分辨力:删掉 hover() 里的 `silentOptIn: true` 之后,这里会变成和上面三条一样的
    //   needs-opt-in —— 鼠标随便划过一段 .wave 代码就会弹一张「要不要开 wv」。
    const hov = await callHover(req({ path: 'main.wave' }))
    expect(hov.problems).toEqual([])
    expect(hov.hovers).toEqual([])
    expect(hov.asked).toEqual([]) // 没问,不是问了没结果
    expect(acquireCalls).toHaveLength(0) // 没开就不该起进程,hover 也不例外
  })
})

// ── C:symbols 不跨 server 去重 ────────────────────────────────────────────────────
describe('C. symbols 不跨 server 去重(两套不同粒度的大纲都要留着)', () => {
  it('alpha/beta 对同一处位置各给一条同名符号 → 两条都保留,靠 serverId 区分', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    const sym = (): { name: string; kind: number; line: number; column: number; depth: number } => ({
      name: 'Foo',
      kind: 12,
      line: 5,
      column: 1,
      depth: 0
    })
    acquireImpl.set('alpha', okSymbolsClient([sym()]))
    acquireImpl.set('beta', okSymbolsClient([sym()]))

    const r = await callSymbols(reqSymbols({ path: 'main.foo' }))
    // ★ 分辨力:按 (path,line,column) 去重的实现(definition/references 那一套)这里
    //   会只剩一条 —— 两套大纲被拼成了谁的都不是的半张表。
    expect(r.symbols).toHaveLength(2)
    expect(r.symbols).toContainEqual({ name: 'Foo', kind: 12, line: 5, column: 1, depth: 0, serverId: 'alpha' })
    expect(r.symbols).toContainEqual({ name: 'Foo', kind: 12, line: 5, column: 1, depth: 0, serverId: 'beta' })
  })
})

// ── D:truncated 只在真截断时才有值 ─────────────────────────────────────────────────
describe('D. references 的 truncated:只在真截断时才有值', () => {
  const LIMIT = __testing.REFERENCE_LIMIT

  it(`恰好 ${LIMIT} 条(没超)→ truncated 必须是 undefined(不是 0、不是条数)`, async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    const locs = Array.from({ length: LIMIT }, (_, i) => ({
      absPath: join(PROJECT_ROOT, 'r.solo'),
      line: i + 1,
      column: 1
    }))
    acquireImpl.set('solo', okReferencesClient(locs))

    const r = await callReferences(req({ path: 'main.solo' }))
    expect(r.references).toHaveLength(LIMIT)
    expect(r.truncated).toBeUndefined()
    // 分辨力更强的版本:恒给 truncated 的实现(mutation #3)这里会给出 `truncated: LIMIT`,
    // `toBeUndefined()` 已经抓得住,但再加一条 `not.toHaveProperty` 防止有人在没截断时
    // 写出 `truncated: undefined`(字面量,属性仍然存在)蒙混过关。
    expect(r).not.toHaveProperty('truncated')
  })

  it(`${LIMIT + 1} 条(超了)→ truncated 是截断前的总数,references.length 是 LIMIT`, async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    const locs = Array.from({ length: LIMIT + 1 }, (_, i) => ({
      absPath: join(PROJECT_ROOT, 'r.solo'),
      line: i + 1,
      column: 1
    }))
    acquireImpl.set('solo', okReferencesClient(locs))

    const r = await callReferences(req({ path: 'main.solo' }))
    expect(r.references).toHaveLength(LIMIT)
    expect(r.truncated).toBe(LIMIT + 1)
  })
})

// ── E:fillPreviews ────────────────────────────────────────────────────────────────
describe('E. fillPreviews:按文件分组读一次、项目外不读、读不到不是 problem、超长截断、两头 trim', () => {
  it('同一份文件里 3 处引用 → 只 readFileSync 一次(按文件分组,不是逐条读)', async () => {
    const previewFile = join(PROJECT_ROOT, 'preview-shared.txt')
    writeFileSync(previewFile, 'line one\nline two\nline three\n')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set(
      'solo',
      okReferencesClient([
        { absPath: previewFile, line: 1, column: 1 },
        { absPath: previewFile, line: 2, column: 1 },
        { absPath: previewFile, line: 3, column: 1 }
      ])
    )

    const r = await callReferences(req({ path: 'main.solo' }))
    expect(r.references).toHaveLength(3)
    expect(r.references.map((x) => x.preview)).toEqual(['line one', 'line two', 'line three'])
    // ★ 分辨力:逐条读的实现这里会是 3 次调用,不是 1 次。
    const callsForThisFile = readFileSyncSpy.mock.calls.filter((c) => c[0] === previewFile)
    expect(callsForThisFile).toHaveLength(1)
  })

  it('outside:true 的引用不读磁盘 —— 即便那份文件真实存在且可读', async () => {
    const outsideFile = join(OUTSIDE_ROOT, 'preview-outside.txt')
    writeFileSync(outsideFile, '真实存在、可读,但不该被读\n')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okReferencesClient([{ absPath: outsideFile, line: 1, column: 1 }]))

    const r = await callReferences(req({ path: 'main.solo' }))
    expect(r.references).toHaveLength(1)
    expect(r.references[0].outside).toBe(true)
    // ★ 分辨力:删掉 `if (r.outside) continue` 之后(mutation #4),这份真实存在的文件
    //   会被读出来,preview 就不再是 undefined —— 这是绕过 fs 沙箱的后果。
    expect(r.references[0].preview).toBeUndefined()
    expect(readFileSyncSpy.mock.calls.some((c) => c[0] === outsideFile)).toBe(false)
  })

  it('目标文件读不到(压根不存在)→ 那一条没有 preview,但不产生 problem', async () => {
    const ghost = join(PROJECT_ROOT, 'does-not-exist.txt')
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okReferencesClient([{ absPath: ghost, line: 1, column: 1 }]))

    const r = await callReferences(req({ path: 'main.solo' }))
    expect(r.references).toHaveLength(1)
    expect(r.references[0].preview).toBeUndefined()
    expect(r.problems).toEqual([]) // "那一行读不到"跟语言服务无关,不许混进 §11 那张表
  })

  it('超长行截断到 PREVIEW_MAX_CHARS 并带省略号,且两头 trim', async () => {
    const MAX = __testing.PREVIEW_MAX_CHARS
    const longFile = join(PROJECT_ROOT, 'preview-long.txt')
    const longLine = 'x'.repeat(MAX + 50)
    const paddedLine = `   ${'y'.repeat(10)}   ` // 两头有空白,trim 之后应该只剩 10 个 y
    writeFileSync(longFile, `${longLine}\n${paddedLine}\n`)
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set(
      'solo',
      okReferencesClient([
        { absPath: longFile, line: 1, column: 1 },
        { absPath: longFile, line: 2, column: 1 }
      ])
    )

    const r = await callReferences(req({ path: 'main.solo' }))
    const first = r.references.find((x) => x.line === 1)
    const second = r.references.find((x) => x.line === 2)
    expect(first?.preview).toBe('x'.repeat(MAX) + '…')
    expect(first?.preview).toHaveLength(MAX + 1)
    expect(second?.preview).toBe('y'.repeat(10))
  })
})

// ── F:references 的排序 ────────────────────────────────────────────────────────────
describe('F. references 排序:同一个文件的引用必须挨在一起', () => {
  it('alpha/beta 交错结果(各带两个不同文件)经排序后按 (path, line, column) 归拢', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { alpha: true, beta: true } })
    const aFoo = join(PROJECT_ROOT, 'a.foo')
    const bFoo = join(PROJECT_ROOT, 'b.foo')
    // 刻意交错:alpha 先给 b.foo 后给 a.foo,beta 先给 a.foo 后给 b.foo —— 合并后(未排序时)
    // 两份文件的引用是散开的两段,不是挨在一起的。
    acquireImpl.set(
      'alpha',
      okReferencesClient([
        { absPath: bFoo, line: 10, column: 1 },
        { absPath: aFoo, line: 1, column: 1 }
      ])
    )
    acquireImpl.set(
      'beta',
      okReferencesClient([
        { absPath: aFoo, line: 5, column: 1 },
        { absPath: bFoo, line: 2, column: 1 }
      ])
    )

    const r = await callReferences(req({ path: 'main.foo' }))
    // ★ 分辨力:删掉 `all.sort(...)` 之后(mutation #5),顺序会是 Promise.all 的结果顺序
    //   [b.foo:10, a.foo:1, a.foo:5, b.foo:2] —— 同一个文件的两条引用散在两段里。
    expect(r.references.map((x) => `${x.path}:${x.line}`)).toEqual(['a.foo:1', 'a.foo:5', 'b.foo:2', 'b.foo:10'])
  })
})

// ── G:wellFormed —— 2026-10-21 新加的 line/column 有限数检查 ───────────────────────
describe('G. wellFormed:line/column 不是有限数时必须 false', () => {
  const good = (): LspPositionRequest => ({ path: 'a.ts', text: 'x', line: 1, column: 1 })

  it('path/text 是字符串,line/column 都是有限数 → true', () => {
    expect(__testing.wellFormed(good())).toBe(true)
  })

  it('line 是 undefined → false', () => {
    const bad = { ...good(), line: undefined } as unknown as LspPositionRequest
    expect(__testing.wellFormed(bad)).toBe(false)
  })

  it('line 是 NaN → false', () => {
    expect(__testing.wellFormed({ ...good(), line: NaN })).toBe(false)
  })

  it('column 是字符串 "1"(不是数字)→ false', () => {
    const bad = { ...good(), column: '1' } as unknown as LspPositionRequest
    expect(__testing.wellFormed(bad)).toBe(false)
  })

  it('column 是 Infinity → false(Number.isFinite(Infinity) 是 false)', () => {
    expect(__testing.wellFormed({ ...good(), column: Infinity })).toBe(false)
  })
})

// ── H:安装的调度 —— 几把闸,谁掐得掉谁 ─────────────────────────────────────────────
//
// 真 npm 在 `lsp/install.test.ts` 里测,这儿只看控制面的调度。替身永不 resolve,
// 所以每条用例结束时那两次"安装"都还挂着 —— 这正是要观察的那一刻。
describe('H. install:本机那一档的并发与取消', () => {
  const callInstall = (serverId: string): Promise<unknown> =>
    Promise.resolve(handlers.get(CH.lsp.install)?.({}, serverId, DEFAULT_PROJECT_ID))
  const callCancel = (): Promise<unknown> =>
    Promise.resolve(handlers.get(CH.lsp.cancelInstall)?.({}))

  // ⚠️ 一个微任务不够:install() 里有 `await specsFor(...)`,那是真的读盘(三层合并)。
  //    `await Promise.resolve()` 只推进一拍,读盘还没回来,`installCalls` 永远是空的 ——
  //    那种红看着像"压根没调",其实只是观察得太早。
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
  }

  beforeEach(() => {
    installCalls.length = 0
    broadcasts.length = 0
  })

  it('没有这条条目 → 回一句说得出口的话,而且**一次都没去装**', async () => {
    const out = (await callInstall('没这个 id')) as { ok: boolean; error?: string }
    expect(out.ok).toBe(false)
    expect(out.error).toContain('没这个 id')
    expect(installCalls).toHaveLength(0)
  })

  it('装到的是 userData,不是项目目录', async () => {
    void callInstall('wv')
    await settle()
    expect(installCalls.map((c) => c.serverId)).toEqual(['wv'])
    expect(installCalls[0]?.userDataDir).toBe(USER_DATA)
  })

  it('⚠️ 点完 wv 再点 alpha,**wv 那次不许被掐掉**', async () => {
    void callInstall('wv')
    await settle()
    void callInstall('alpha')
    await settle()

    // 分辨力:共用一个全局 AbortController 的实现,这里第一把就是 aborted:true,
    // 而屏幕上 wv 那一行会写「没装上:取消了」—— 用户从没按过取消。
    expect(installCalls.map((c) => c.serverId)).toEqual(['wv', 'alpha'])
    expect(installCalls[0]?.signal?.aborted).toBe(false)
    expect(installCalls[1]?.signal?.aborted).toBe(false)
  })

  it('cancelInstall → 在装的**全部**掐掉(语义是"都别装了",没有"取消哪一个")', async () => {
    void callInstall('wv')
    await settle()
    void callInstall('alpha')
    await settle()
    await callCancel()

    expect(installCalls.map((c) => c.signal?.aborted)).toEqual([true, true])
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// I/J:known() / addServer() / removeServer() —— 设置页「添加语言」那张挑拣单子(§3.2)
// ═══════════════════════════════════════════════════════════════════════════════
//
// `known()`/`addServer`/`removeServer` 背后的 `builtinSpecs()`/`builtinKeywords()`/
// `knownServers()`/`readAdded()`/`addServer()`/`removeServer()` 全部真实跑一遍,一个字
// 没 mock(和本文件别处同一个取舍:纯数据 + 小文件读,mock 掉就只测了自己写的桩)。
// `addServer`/`removeServer` 真的落盘到 `USER_DATA/lsp/servers.json`,每条用例用完
// 自己把它清空 —— 不清理的话"加过 kotlin"这件事会在用例之间持续存在,下一条测试
// 读到的 known()/status() 就不是它自己造出来的那个状态。
const resetAdded = (): void => {
  mkdirSync(join(USER_DATA, 'lsp'), { recursive: true })
  writeFileSync(join(USER_DATA, 'lsp', 'servers.json'), JSON.stringify({ added: [] }, null, 2) + '\n')
}

const callKnown = (): Promise<LspKnownEntry[]> =>
  Promise.resolve(handlers.get(CH.lsp.known)?.({})) as Promise<LspKnownEntry[]>
const callAddServer = (id: unknown): Promise<{ ok: boolean; error?: string; status: LspStatus }> =>
  Promise.resolve(handlers.get(CH.lsp.addServer)?.({}, id)) as Promise<{ ok: boolean; error?: string; status: LspStatus }>
const callRemoveServer = (id: unknown): Promise<{ ok: boolean; error?: string; status: LspStatus }> =>
  Promise.resolve(
    handlers.get(CH.lsp.removeServer)?.({}, id)
  ) as Promise<{ ok: boolean; error?: string; status: LspStatus }>

describe('I. known():挑拣单子的全部内容(内置 7 条 + 可挑的那几十条)', () => {
  afterEach(resetAdded)

  it('内置那 7 条都在单子里,state 是 builtin —— 不列的话搜 typescript 会是空结果', async () => {
    const list = await callKnown()
    // 这 7 个 id 抄自 `known.ts` 的 `builtinKeywords()`(= `builtinSpecs()` 的 id 集合,
    // 两者必须一一对应,见那个函数自己的注释)。
    const builtinIds = ['typescript', 'sourcekit', 'gopls', 'rust-analyzer', 'pyright', 'json', 'yaml']
    for (const id of builtinIds) {
      const entry = list.find((e) => e.id === id)
      expect(entry).toBeDefined()
      expect(entry!.state).toBe('builtin')
    }
  })

  it('没加过的可挑条目 → available;addServer 之后同一条 → added', async () => {
    const before = await callKnown()
    const kotlinBefore = before.find((e) => e.id === 'kotlin')
    expect(kotlinBefore).toBeDefined()
    expect(kotlinBefore!.state).toBe('available')

    const r = await callAddServer('kotlin')
    expect(r.ok).toBe(true)

    const after = await callKnown()
    expect(after.find((e) => e.id === 'kotlin')!.state).toBe('added')
    // 分辨力:挑一个没被动过的 id 对照着看 —— 证明上面那次翻转只影响了 kotlin 自己,
    // 不是"随便哪条都会变成 added"这种写坏的闸。
    expect(after.find((e) => e.id === 'lua')!.state).toBe('available')
  })

  it('★ 边界:条目里不含 argv / rootMarkers —— LspKnownEntry 故意不是 LspServerSpec', async () => {
    const list = await callKnown()
    expect(list.length).toBeGreaterThan(0)
    // 分辨力:known() 要是手滑把整条 spec 转发出去(而不是挑出 id/name/fileMatch/
    // keywords/install/state 这几样),这里会多出 `command`(装着 argv)和
    // `rootMarkers` 这两个键 —— 那正是 §12.5 那条红线要挡的事:argv 一旦落进
    // 渲染层,"渲染层能不能指定装什么"就又成了一个要回答的问题。
    for (const entry of list) {
      expect(entry).not.toHaveProperty('command')
      expect(entry).not.toHaveProperty('rootMarkers')
      expect(entry).not.toHaveProperty('languages')
      // 穷举键集合,比逐个 not.toHaveProperty 分辨力更高:任何新增字段都必须被看见、
      // 被决定要不要放进这张"只服务于挑拣单子"的窄表里。
      for (const key of Object.keys(entry)) {
        expect(['id', 'name', 'fileMatch', 'keywords', 'install', 'state']).toContain(key)
      }
    }
  })
})

describe('J. addServer / removeServer:落盘 + 立即重算 status(§3.2 扩容)', () => {
  afterEach(resetAdded)

  const readAddedIds = (): string[] => {
    try {
      const raw = readFileSync(join(USER_DATA, 'lsp', 'servers.json'), 'utf8')
      const json = JSON.parse(raw) as { added?: unknown }
      return Array.isArray(json.added) ? (json.added as string[]) : []
    } catch {
      return []
    }
  }

  it('addServer:空 id / 非字符串 → {ok:false},而且没有真的写盘', async () => {
    for (const bad of ['', 42, null, undefined, {}]) {
      const r = await callAddServer(bad)
      expect(r.ok).toBe(false)
      // 分辨力:写盘了但回了 ok:false 的实现(或者反过来)都会在这条上露馅 ——
      // 用户在设置页什么都没点明白,表里却悄悄多了一条,或者点"加"却什么都没发生
      // 还说成功了。
      expect(readAddedIds()).toEqual([])
    }
  })

  it('removeServer:空 id / 非字符串 → 同样 {ok:false},不转调 removeServer 的落盘逻辑', async () => {
    await callAddServer('kotlin') // 先造一条真实存在的,证明下面的拒绝不是"反正表是空的"
    for (const bad of ['', 42, null, undefined, {}]) {
      const r = await callRemoveServer(bad)
      expect(r.ok).toBe(false)
    }
    // 分辨力:形状校验形同虚设的实现会把这些坏输入强转成字符串接着往下走,kotlin
    // 那条会被误删 —— 这里钉住它必须还在。
    expect(readAddedIds()).toEqual(['kotlin'])
  })

  it('正常 id → ok,且回包里的 status 是重新算过的(含刚加的那条,不是加之前的旧快照)', async () => {
    const r = await callAddServer('kotlin')
    expect(r.ok).toBe(true)
    expect(readAddedIds()).toEqual(['kotlin'])
    // 分辨力:回一份"调用 addServer 之前就算好"的 status(没有重新 specsFor 一遍)的
    // 实现,这里读不到 kotlin —— 用户点完"加",设置页「语言服务器」那一节不会立刻
    // 多出这一行,得等下一次别的操作触发 status() 才会出现。
    expect(r.status.servers.some((s) => s.spec.id === 'kotlin')).toBe(true)
  })

  it('removeServer 成功 → status 里那一条立刻消失,而且**立刻收掉它的进程**', async () => {
    await callAddServer('kotlin')
    // 配好"kotlin 此刻在 PROJECT_ROOT 这个 root 上有一个实例正跑着"—— 下面要验证
    // `disposeBoth` 真的点名调用了 `pool.dispose()`,不是只看 `ok:true` 就信了。
    snapshotImpl.set('kotlin', [{ root: PROJECT_ROOT }])

    const r = await callRemoveServer('kotlin')
    expect(r.ok).toBe(true)
    expect(readAddedIds()).toEqual([])
    expect(r.status.servers.some((s) => s.spec.id === 'kotlin')).toBe(false)
    // ⚠️ 这条才是这组测试真正要钉的事:移除要**立刻收掉它的进程**,和关开关同一个
    // 理由(见 lsp-ipc.ts `removeServer` handler 自己的注释)。只验"返回值里那一条
    // 不见了"看不出这件事发生没发生 —— 用户点"移除"图的就是立刻拿回那几百 MB。
    expect(disposeCalls).toContainEqual({ serverId: 'kotlin', root: PROJECT_ROOT })
    expect(disposeAllCalls).toBe(0) // 只收这一个 server,不是全收
  })

  it('removeServer 对一个没加过的 id 仍然 ok(幂等),但没有实例可收,dispose 不触发', async () => {
    const r = await callRemoveServer('从没加过的-id')
    expect(r.ok).toBe(true)
    expect(disposeCalls).toEqual([])
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// K. 下载许可(§4,方案 B):没同意过之前,**一个字节都不许下**
// ═══════════════════════════════════════════════════════════════════════════════
//
// 2026-10-22 用户在三个方案里选了 B:只问第一次,之后记住。这组钉的是那个闸本身 ——
// 它在 `install()` 里、在**分发之前**,所以本机和 VM 两条路都过得去。
//
// ⚠️ 这组的两条 download/npm 条目写在**用户层**(`USER_DATA/lsp/servers.json` 的
//    `servers`),不是项目层。项目层那份 `.selena/lsp.json` 是整份测试共用的固定装置
//    (wv/alpha/beta/solo),往里塞东西会让别的 describe 的条目数凭空变化。
//
// 变异验证(2026-10-22 真跑过三遍,下面是实际读数,不是推的):
//   ① 把 `install()` 开头那整块闸删掉 → K1 K3 K4 K5 K6 五条红(真去装了)。
//   ② 把那块闸**原样**挪进 `if (t.remote)` 里(于是只守 VM 那一档)→ K1 K3 K4 K6 红,
//      而 K5 照样绿。
//   ③ 把它挪到 remote 分支**之后**(于是只守本机那一档)→ 只有 K5 红,其余全绿。
//
// ②和③是互补的一对,这才是"闸必须在**分发之前**"那句话的分辨力:闸放进任何一条分支,
// 都正好漏掉另一条,而测试会精确地指出漏的是哪一条。
//
// ⚠️ 做②③时别顺手把 `error` 的文案也改短 —— K1 断言 `error` 里要含 url,文案一短它就
//    红,而那条红是量具自己造的,读着却像"闸失效了"。第一次跑③就栽在这上面。
describe('K. 下载许可:没同意过之前,一个字节都不许下(§4,方案 B)', () => {
  const ASSETS = {
    'darwin-arm64': { url: 'https://example.invalid/dlz-0.9.1-darwin-aarch64.gz', sha256: 'a'.repeat(64), unpack: 'gz' },
    'darwin-x64': { url: 'https://example.invalid/dlz-0.9.1-darwin-x86_64.gz', sha256: 'b'.repeat(64), unpack: 'gz' },
    'linux-x64': { url: 'https://example.invalid/dlz-0.9.1-linux-x86_64.gz', sha256: 'c'.repeat(64), unpack: 'gz' },
    'linux-arm64': { url: 'https://example.invalid/dlz-0.9.1-linux-aarch64.gz', sha256: 'd'.repeat(64), unpack: 'gz' }
  } as const

  /** download 档的那条。四个平台的 url **各不相同** —— 挑错产物在这儿要能看出来。 */
  const DL_SPEC = {
    id: 'dlz',
    name: 'DLZ 下载档测试服务',
    languages: ['x'],
    fileMatch: ['.dlz'],
    rootMarkers: ['ROOT_MARKER'],
    command: { argv: ['dlz-bin'] },
    install: { kind: 'download', assets: ASSETS, hint: '自己装:brew install dlz' }
  }
  /** 对照组:npm 档。这个闸**只拦下载**,拦到 npm 头上就是在为一件没发生的事要签字。 */
  const NPM_SPEC = {
    id: 'npz',
    name: 'NPZ npm 档测试服务',
    languages: ['x'],
    fileMatch: ['.npz'],
    rootMarkers: ['ROOT_MARKER'],
    command: { argv: ['npz-bin'] },
    install: { kind: 'npm', pkg: 'npz-language-server' }
  }

  type Outcome = { serverId: string; ok: boolean; error?: string; needsConsent?: Record<string, unknown> }
  const callInstall = (serverId: string, target?: string): Promise<Outcome> =>
    Promise.resolve(handlers.get(CH.lsp.install)?.({}, serverId, DEFAULT_PROJECT_ID, target)) as Promise<Outcome>
  const callAllow = (grant: unknown): Promise<unknown> =>
    Promise.resolve(handlers.get(CH.lsp.allowDownloads)?.({}, grant))

  // install() 里有真读盘(三层合并),一个微任务不够 —— 同 H 组那段注释。
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
  }

  beforeEach(() => {
    installCalls.length = 0
    broadcasts.length = 0
    mkdirSync(join(USER_DATA, 'lsp'), { recursive: true })
    writeFileSync(
      join(USER_DATA, 'lsp', 'servers.json'),
      JSON.stringify({ added: [], servers: [DL_SPEC, NPM_SPEC] }, null, 2) + '\n'
    )
  })
  afterEach(resetAdded)

  it('K1 ⭐ download 档 + 没同意过 ⇒ 回一张要签字的卡,而且**一次都没去装**', async () => {
    const st = await callStatus(DEFAULT_PROJECT_ID)
    const want = ASSETS[st.targetPlatform as keyof typeof ASSETS]
    expect(want).toBeTruthy() // 这台机器得在四档里,否则下面在验一个空值

    const out = await callInstall('dlz')
    await settle()

    // ① 什么都没装。这是这条用例的**全部意义** —— 没有它,下面那张卡只是个好看的提示框。
    expect(installCalls).toHaveLength(0)
    // ② 卡上的东西**逐字**对得上要下的那个产物。url 拼错 / 挑错平台 / 丢了 sha256,
    //    用户核对的那几眼就全白费了,而界面上看不出任何异常。
    expect(out.needsConsent).toEqual({
      serverId: 'dlz',
      serverName: 'DLZ 下载档测试服务',
      url: want.url,
      sha256: want.sha256,
      targetName: '本机'
    })
    // ③ `ok` 是 false,但 `error` 里要有话 —— 给不认识 `needsConsent` 的调用方留的退路。
    expect(out.ok).toBe(false)
    expect(out.error).toContain(want.url)
    // ④ 不许广播 `failed`:什么都还没开始,广播出去设置页那一行会写「没装上」。
    expect(broadcasts.filter((b) => (b.payload as { phase?: string })?.phase === 'failed')).toHaveLength(0)
  })

  // ⚠️ 真的装起来的那几条**不许 await**:`installServer` 的替身永不 resolve(H 组就是
  //    靠这个观察"正在装"那一刻),await 下去是 5 秒超时,而那种红读着像"闸把 npm 也拦了"。
  //    被拦住的那几条反过来可以 await —— 闸是同步回的,根本走不到替身那儿。

  it('K2 ⭐ 对照组:同一时刻的 npm 档**不问**,直接装 —— 这个闸只拦下载', async () => {
    void callInstall('npz')
    await settle()

    // 分辨力:闸写成"没同意过就一律拦"的话,这里 installCalls 会是空的,而用户会被一张
    // 写着"要下载 undefined"的卡拦住 —— 一次为没发生的事签的字。
    expect(installCalls.map((c) => c.serverId)).toEqual(['npz'])
  })

  it('K3 ⭐ 同意之后再点,就真的装了(卡不会第二次出现)', async () => {
    const first = await callInstall('dlz')
    expect(first.needsConsent).toBeTruthy()
    expect(installCalls).toHaveLength(0)

    const c = (await callAllow({ serverId: 'dlz', url: 'https://example.invalid/dlz-0.9.1-linux-aarch64.gz' })) as {
      at: number
      serverId: string
    }
    expect(c.serverId).toBe('dlz')
    expect(Number.isFinite(c.at)).toBe(true) // `at` 是主进程盖的章,不是渲染层传的

    void callInstall('dlz')
    await settle()
    expect(installCalls.map((x) => x.serverId)).toEqual(['dlz'])
  })

  it('K4 ⭐ 撤销之后再点,又被拦回来 —— 一次管到底的同意必须真的能收回去', async () => {
    await callAllow({ serverId: 'dlz', url: 'https://example.invalid/x.gz' })
    void callInstall('dlz')
    await settle()
    expect(installCalls.map((x) => x.serverId)).toEqual(['dlz']) // 同意着的时候确实放行
    installCalls.length = 0

    expect(await callAllow(null)).toBeNull()
    const out = await callInstall('dlz')
    await settle()
    expect(out.needsConsent).toBeTruthy()
    // 分辨力:撤销只改了界面上那行字、没真落盘的话,这里会读到又装了一次。
    expect(installCalls).toHaveLength(0)
  })

  it('K5 ⭐⭐ 装进 VM 的那一次同样被拦,而且**一条 lsp.install 都没发给节点**', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    // 节点回它自己的条目表(含那条 download 档)+ 它自己的平台。远程这一档的 spec
    // 只有节点知道,控制面正是靠这一趟拿到的。
    remoteReply = (req) =>
      req['op'] === 'lsp.status'
        ? {
            ok: true,
            value: {
              servers: [{ spec: DL_SPEC, resolvedPath: null, running: [] }],
              configErrors: [],
              totalRss: 0,
              platform: 'linux-x64'
            }
          }
        : { ok: true, value: null }

    const out = await callInstall('dlz')
    await settle()

    expect(out.needsConsent).toMatchObject({
      serverId: 'dlz',
      url: ASSETS['linux-x64'].url, // ← 挑的是**节点那台**的平台,不是控制面这台
      targetName: 'vm-node'
    })
    // 这条是整组里分辨力最关键的一句:闸要是写在 `if (t.remote)` 里面(只守本机),
    // K1 照样绿,而这里会看到一条 `lsp.install` 已经发出去了 —— VM 里的 npm/curl
    // 已经在跑,控制面这边还以为自己拦住了。
    expect(remoteCalls.filter((c) => c.req['op'] === 'lsp.install')).toHaveLength(0)
    expect(installCalls).toHaveLength(0)
  })

  it('K6 allowDownloads 的形状不对 ⇒ 什么都不做,尤其不许退化成"同意了"', async () => {
    for (const bad of [{}, { serverId: 'dlz' }, { url: 'u' }, { serverId: '', url: 'u' }, { serverId: 'd', url: '' }, 42, 'yes']) {
      expect(await callAllow(bad)).toBeNull()
    }
    // 真相复核:走一趟 install,确认它确实还被拦着(上面那串 null 可能只是回包是 null)。
    expect((await callInstall('dlz')).needsConsent).toBeTruthy()
  })

  it('K7 查不到的 id ⇒ 不弹卡,照旧回那句「没有叫 xx 的条目」', async () => {
    const out = await callInstall('从来没有过的-id')
    await settle()
    // 一张问「要不要下载 undefined」的卡,比一句"没有这条条目"坏得多。
    expect(out.needsConsent).toBeUndefined()
    expect(out.error).toContain('从来没有过的-id')
    expect(installCalls).toHaveLength(0)
  })

  it('K8 status() 把同意状态带给设置页(没同意是 null,同意过带着凭据)', async () => {
    expect((await callStatus(DEFAULT_PROJECT_ID)).downloadConsent).toBeNull()
    await callAllow({ serverId: 'dlz', url: 'https://example.invalid/x.gz' })
    expect((await callStatus(DEFAULT_PROJECT_ID)).downloadConsent).toMatchObject({
      serverId: 'dlz',
      url: 'https://example.invalid/x.gz'
    })
  })

  it('K9 ⚠️ 远程项目连不上节点时,「已允许」那一位仍然带得出来', async () => {
    projectHarnessId = 'vm-node'
    remoteHarnessIds.add('vm-node')
    remoteReply = { ok: false, failure: { kind: 'unreachable' } }
    await callAllow({ serverId: 'dlz', url: 'https://example.invalid/x.gz' })

    const st = await callStatus(DEFAULT_PROJECT_ID)
    // 分辨力:这一位要是只填在"问到了节点"那条 return 上,VM 没开机时设置页上
    // 「已允许」那行会凭空消失 —— 看起来像被谁撤销了。
    expect(st.remoteProblem).toBeTruthy()
    expect(st.downloadConsent).toMatchObject({ serverId: 'dlz' })
  })
})

// ── L:改名(⌥⇧R)三条通道 ──────────────────────────────────────────────────────────
//
// L1-L2:prepareRename/rename 的入参形状闸(空 newName 直接拒,不许走到 askRename)。
// L3-L5:applyRename 的两段式(先全读全改、一份读不到就整件事不做)+ mtime 冲突分流
//        到 conflicts 而不是 failed。applyEdits 本身的切位逻辑(真实实现,没 mock)
//        顺带被这几条用例覆盖:CRLF 行尾字符保留、同一文件内多处从后往前应用、
//        行列号越界 ⇒ null ⇒ 整份文件判 failed。

describe('L0. CH.lsp.prepareRename:形状不对那一格回的是 canRename:true,不是 false', () => {
  it('★ 形状不对(path 缺席)⇒ 空结果,而 canRename 是 **true**;precheck 一步都没跑', async () => {
    // ⚠️ 这一条断的是那个 `true`,不是"回了个空结果"。回 false 的实现在这儿也不会抛错,
    //    但它会让所有**只有 renameProvider、没有 prepareProvider** 的 server 整条改名
    //    路被这一问堵死 —— 而屏幕上那句话还是「这儿改不了名字」,一句谎话。
    const bad = { line: 1, column: 1, text: 'x\n', projectId: DEFAULT_PROJECT_ID } as unknown as LspPositionRequest
    const r = await callPrepareRename(bad)
    expect(r).toEqual({ range: null, placeholder: null, canRename: true, by: null, asked: [], problems: [] })
    expect(acquireCalls).toHaveLength(0)
    expect(dirForRequestCalls).toHaveLength(0)
  })

  it('对照组:形状对了 ⇒ 真的问到 server,range/placeholder/by 原样带回来', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set(
      'solo',
      okPrepareRenameClient({
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 7 },
        placeholder: 'addTwo',
        canRename: true
      })
    )

    const r = await callPrepareRename(req({ path: 'a.solo' }))
    expect(acquireCalls.length).toBeGreaterThan(0)
    expect(r.placeholder).toBe('addTwo')
    expect(r.range).toEqual({ startLine: 1, startColumn: 1, endLine: 1, endColumn: 7 })
    expect(r.by).toBe('solo')
    expect(r.asked).toEqual(['solo'])
  })

  it('server 明说 canRename:false ⇒ 原样带回 false(这一格不许被上面那条"拿不到就当 true"顶掉)', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okPrepareRenameClient({ range: null, placeholder: null, canRename: false }))

    const r = await callPrepareRename(req({ path: 'a.solo' }))
    expect(r.canRename).toBe(false)
    expect(r.by).toBe('solo')
  })

  it('★ server 只有 renameProvider、没有 prepareProvider ⇒ problems 空、canRename 仍是 true,而且不报 rename-unsupported', async () => {
    // 这是渲染层那条"往下走"的判据的来源(见 code-nav.ts renameSymbol 那两道**分开**
    // 的闸):`problems` 空 = 没问出来,**不是**"不能改"。合成一条的实现会在这一步
    // 把改名整个掐死,而"只有 renameProvider"恰恰是最常见的一类 server。
    //
    // ⚠️ 同时钉死 `asked` 里**有** solo:`asked` 的语义是"问到了这个 server",
    //    **包含** supports 为 false 的那种(ask.ts:206 的顶注)。所以渲染层不能拿
    //    `asked` 空不空当"有没有人能回答"的判据 —— 它判的是 `problems`。
    //    这条断言存在的理由就是把这个区别钉在测试里,免得哪天有人"顺手修正"成 answered。
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okRenameClient({ edits: [], fileOps: 0 })) // 只有 rename,没有 prepare

    const r = await callPrepareRename(req({ path: 'a.solo' }))
    expect(r.asked).toEqual(['solo'])
    expect(r.problems).toEqual([])
    expect(r.canRename).toBe(true)
    expect(r.by).toBeNull()
  })
})

describe('L1. CH.lsp.rename:空 newName 在 IPC 这一层直接拒,不许走到 askRename', () => {
  it('★ newName 是空串 ⇒ 回默认空结果,且 precheck/acquire 整条链路都没跑', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okRenameClient({ edits: [{ absPath: join(PROJECT_ROOT, 'a.solo'), startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }], fileOps: 0 }))

    const r = await callRename(reqRename({ path: 'a.solo', newName: '' }))
    expect(r).toEqual({ edits: [], by: null, refusedFileOps: 0, refusedOutside: 0, asked: [], problems: [] })
    // 分辨力:闸如果漏了,这里会看到一次真的 acquire/dirForRequest —— 证明请求已经
    // 跑到了 askRename 那一层,只是凑巧也没找到东西,而不是被挡在门口。
    expect(acquireCalls).toHaveLength(0)
    expect(dirForRequestCalls).toHaveLength(0)
  })

  it('对照组:同样的请求,newName 给一个非空字符串 ⇒ 正常跑到 acquire', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    acquireImpl.set('solo', okRenameClient({ edits: [{ absPath: join(PROJECT_ROOT, 'a.solo'), startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }], fileOps: 0 }))

    const r = await callRename(reqRename({ path: 'a.solo', newName: 'bar' }))
    expect(acquireCalls.length).toBeGreaterThan(0)
    expect(r.edits).toEqual([{ path: 'a.solo', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }])
  })

  it('newName 不是字符串(比如 null)⇒ 同样被拒', async () => {
    projectSettings.set(DEFAULT_PROJECT_ID, { servers: { solo: true } })
    const bad = { ...reqRename({ path: 'a.solo', newName: 'x' }), newName: null } as unknown as LspRenameRequest
    const r = await callRename(bad)
    expect(r).toEqual({ edits: [], by: null, refusedFileOps: 0, refusedOutside: 0, asked: [], problems: [] })
    expect(acquireCalls).toHaveLength(0)
  })
})

describe('L2. CH.lsp.applyRename:形状不对的 edit ⇒ 整件事不做,一次 rewriteIoFor 都不打', () => {
  it('★ edits 不是数组 ⇒ 直接回失败,不碰 fs-ipc', async () => {
    const bad = { projectId: DEFAULT_PROJECT_ID, edits: 'not-an-array' } as unknown as LspApplyRenameRequest
    const r = await callApplyRename(bad)
    expect(r).toEqual({ ok: false, written: [], conflicts: [], failed: [] })
    expect(rewriteIoForCalls).toHaveLength(0)
  })

  it('某一条 edit 缺 newText ⇒ 整批全部作废(不是"跳过这一条,改剩下的")', async () => {
    fakeIo = {
      read: async () => fakeRead('hello\n'),
      write: async () => ({ ok: true, conflict: false, mtime: 2 })
    }
    const bad = {
      projectId: DEFAULT_PROJECT_ID,
      edits: [
        { path: 'good.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'x' },
        { path: 'bad.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 }
      ]
    } as unknown as LspApplyRenameRequest
    const r = await callApplyRename(bad)
    expect(r).toEqual({ ok: false, written: [], conflicts: [], failed: [] })
    // 分辨力:闸如果只验"第一条"或者"数组非空"就放行,这里会看到 rewriteIoFor 被真的调用了。
    expect(rewriteIoForCalls).toHaveLength(0)
  })

  it('startLine 是 NaN ⇒ 同样被拒', async () => {
    fakeIo = { read: async () => fakeRead('hello\n'), write: async () => ({ ok: true, conflict: false, mtime: 2 }) }
    const bad = {
      projectId: DEFAULT_PROJECT_ID,
      edits: [{ path: 'a.ts', startLine: NaN, startColumn: 1, endLine: 1, endColumn: 1, newText: 'x' }]
    } as unknown as LspApplyRenameRequest
    expect(await callApplyRename(bad)).toEqual({ ok: false, written: [], conflicts: [], failed: [] })
    expect(rewriteIoForCalls).toHaveLength(0)
  })
})

describe('L3. applyRename 两段式:一份读不到 ⇒ 整件事一个字节都不写', () => {
  it('★ 两个文件,一个读得到一个读不到(null)⇒ 读得到那份也不写,write 一次都没调', async () => {
    fakeIo = {
      read: async (rel) => (rel === 'ok.ts' ? fakeRead('hello world\n') : null),
      write: async () => ({ ok: true, conflict: false, mtime: 2 })
    }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [
        { path: 'ok.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' },
        { path: 'ghost.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' }
      ]
    })
    expect(r.ok).toBe(false)
    expect(r.failed).toEqual(['ghost.ts'])
    expect(r.written).toEqual([])
    // 分辨力:如果两段式写反了(先写后读,或者逐份独立判断),这里 ok.ts 会出现在
    // written 里 —— "改了一半"正是这一步最怕的下场。
    expect(writeCalls).toHaveLength(0)
  })

  it('truncated 的读结果一样当读不到处理(照它写回去等于把文件后半截删了)', async () => {
    fakeIo = {
      read: async () => ({ content: '(截断的内容)', truncated: true, binary: false, bytes: 999, mtime: 1 }),
      write: async () => ({ ok: true, conflict: false, mtime: 2 })
    }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [{ path: 'huge.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' }]
    })
    expect(r.failed).toEqual(['huge.ts'])
    expect(writeCalls).toHaveLength(0)
  })

  it('对照组:两个文件都读得到 ⇒ 两份都写,ok: true', async () => {
    fakeIo = {
      read: async () => fakeRead('hello world\n'),
      write: async () => ({ ok: true, conflict: false, mtime: 2 })
    }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [
        { path: 'a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' },
        { path: 'b.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' }
      ]
    })
    expect(r.ok).toBe(true)
    expect(r.written.sort()).toEqual(['a.ts', 'b.ts'])
    expect(writeCalls).toHaveLength(2)
  })
})

describe('L4. applyRename 写盘:mtime 冲突 ⇒ conflicts,不是 failed', () => {
  it('★ A 写成功、B 遇到 mtime 冲突 ⇒ A 进 written,B 进 conflicts(不是 failed)', async () => {
    fakeIo = {
      read: async () => fakeRead('hello world\n'),
      write: async (rel) => (rel === 'a.ts' ? { ok: true, conflict: false, mtime: 2 } : { ok: false, conflict: true, mtime: 1 })
    }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [
        { path: 'a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' },
        { path: 'b.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' }
      ]
    })
    expect(r.written).toEqual(['a.ts'])
    expect(r.conflicts).toEqual(['b.ts'])
    expect(r.failed).toEqual([])
    expect(r.ok).toBe(false)
  })

  it('对照组:写失败但不是 mtime 冲突(ok:false, conflict:false)⇒ 进 failed,不是 conflicts', async () => {
    fakeIo = {
      read: async () => fakeRead('hello world\n'),
      write: async () => ({ ok: false, conflict: false, mtime: 1 })
    }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [{ path: 'a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, newText: 'X' }]
    })
    expect(r.failed).toEqual(['a.ts'])
    expect(r.conflicts).toEqual([])
  })

  it('空 edits 数组 ⇒ ok: true,不碰 fs 一次', async () => {
    fakeIo = {
      read: async () => fakeRead('不该被读到'),
      write: async () => ({ ok: true, conflict: false, mtime: 2 })
    }
    const r = await callApplyRename({ projectId: DEFAULT_PROJECT_ID, edits: [] })
    expect(r).toEqual({ ok: true, written: [], conflicts: [], failed: [] })
    expect(readCalls).toHaveLength(0)
  })
})

describe('L5. applyEdits 真实切位逻辑(未 mock)—— CRLF / 多处从后往前 / 越界', () => {
  it('★ CRLF 文件:行尾的 \\r 不被当成普通字符吃掉(server 数的 character 也是带 \\r 那份)', async () => {
    fakeIo = { read: async () => fakeRead('foo\r\nbar\r\n'), write: async () => ({ ok: true, conflict: false, mtime: 2 }) }
    await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      // 替换第一行的 "foo"(1-based 闭开:列 1~4)
      edits: [{ path: 'crlf.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'FOO' }]
    })
    expect(writeCalls).toHaveLength(1)
    // 分辨力:如果实现先把 \r\n 规整成 \n 再切、或者切完又加了一个 \r,这里就不会是
    // 恰好这个字符串 —— 尤其是 "bar" 那一行必须保持原样(\r 没被挪位)。
    expect(writeCalls[0]!.content).toBe('FOO\r\nbar\r\n')
  })

  it('同一文件两处改动,按"从后往前"的顺序给 ⇒ 前面那处的行号不会被后面的改动挪过', async () => {
    fakeIo = { read: async () => fakeRead('aaa\nbbb\nccc\n'), write: async () => ({ ok: true, conflict: false, mtime: 2 }) }
    await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [
        // 清单本身已经是"从后往前"排好的(askRename 的职责),这儿只验证 applyEdits
        // 照这个顺序应用时两处都落在对的位置上。
        { path: 'multi.ts', startLine: 3, startColumn: 1, endLine: 3, endColumn: 4, newText: 'CCC' },
        { path: 'multi.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'AAA' }
      ]
    })
    expect(writeCalls[0]!.content).toBe('AAA\nbbb\nCCC\n')
  })

  it('行号越界(超过文件行数)⇒ null ⇒ 这份文件判 failed,不是半改', async () => {
    fakeIo = { read: async () => fakeRead('only one line\n'), write: async () => ({ ok: true, conflict: false, mtime: 2 }) }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      edits: [{ path: 'short.ts', startLine: 100, startColumn: 1, endLine: 100, endColumn: 2, newText: 'X' }]
    })
    expect(r.failed).toEqual(['short.ts'])
    expect(writeCalls).toHaveLength(0)
  })

  it('列号越界(超过那一行的长度)⇒ 同样 null ⇒ failed', async () => {
    fakeIo = { read: async () => fakeRead('short\n'), write: async () => ({ ok: true, conflict: false, mtime: 2 }) }
    const r = await callApplyRename({
      projectId: DEFAULT_PROJECT_ID,
      // "short" 只有 5 个字符,endColumn 10 远超行长
      edits: [{ path: 'short.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 10, newText: 'X' }]
    })
    expect(r.failed).toEqual(['short.ts'])
    expect(writeCalls).toHaveLength(0)
  })
})
