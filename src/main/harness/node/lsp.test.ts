// 节点侧语言服务(`harness/node/lsp.ts`)的口子:两道闸、`coerceGates`、`unset` 语义、
// 设置页那张表只回「这台机器上的事实」、收进程的 serverId 作用域。
//
// 这一层**不起任何真 language server**:`../../lsp/pool` 整个 mock 掉(和 lsp-ipc.test.ts
// 同一个理由 —— 并发去重/驱逐/预算求和已经在 pool.test.ts 钉过,这里只关心 lsp.ts 怎么用
// acquire()/sample()/snapshot()/dispose() 的返回值,以及——更要紧的——**调没调**)。
// `../../lsp/catalog` **不 mock**:纯数据 + 文件系统读,真实跑一遍成本很低,而且这正是
// lsp.ts 和 catalog.ts 的接缝,mock 掉接缝就只测了自己写的桩(同 lsp-ipc.test.ts 的取舍)。
//
// 闸(`rootWithin`/`relInRoot`)**用真的**,从 `./root-guard` 直接导入 —— 不桩成固定返回值。
// 理由:`NodeLspDeps` 存在的意义就是「和 fs.* 用同一对闸」,桩掉闸只能验证"siteFor 调用了
// 这两个参数",验不出"传的到底是不是闸该挡的那种输入"。真闸的分辨力更高,代价是每个用例
// 要真造一棵目录树 —— 已经在用的临时目录够便宜。
//
// `nodeLspDir()` 用的是 `homedir()`:mock `node:os` 的 `homedir`,其余(尤其 `tmpdir`,
// 本文件自己也要用)原样转发,别碰这台机器真实的 home。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  LspInstallOutcome,
  LspInstallProgress,
  LspInstanceStatus,
  LspRuntime,
  LspRuntimeTrouble,
  LspServerSpec,
  LspToolchain
} from '../../../shared/lsp'
import { DOWNLOAD_PLATFORMS } from '../../../shared/lsp'
import { thisPlatform } from '../../lsp/download'

// ── node:os:只换 homedir,其余(含 tmpdir)原样转发 ───────────────────────────────
const HOME_DIR = mkdtempSync(join(tmpdir(), 'node-lsp-home-'))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => HOME_DIR }
})

// ── ../../lsp/pool:整个换成假池子 ─────────────────────────────────────────────────
//
// 每个方法都记一笔「谁、传了什么」,好几条判据(尤其 ⭐ unset 和 dispose 的作用域)
// 靠的就是「调没调、调了几次」,不是返回值本身。
type FakeLoc = { absPath: string; line: number; column: number }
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
  documentSymbol: (args: unknown) => Promise<unknown[]>
  hover: (args: unknown) => Promise<string | null>
  prepareRename: (args: unknown) => Promise<FakePrepareRename>
  rename: (args: unknown) => Promise<FakeWorkspaceEdit>
}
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

const acquireCalls: Array<{ serverId: string; root: string; argv: string[] }> = []
const acquireImpl = new Map<string, () => Promise<FakeClient>>()
const disposeCalls: Array<{ serverId: string; root: string }> = []
let disposeAllCalls = 0
let killAllCalls = 0
let sampleCalls = 0
const snapshotCalls: string[] = []
const snapshotImpl = new Map<string, LspInstanceStatus[]>()
let totalRssReturn = 0

vi.mock('../../lsp/pool', () => {
  class FakeLspPool {
    async acquire(spec: { id: string }, root: string, argv: string[]): Promise<FakeClient> {
      acquireCalls.push({ serverId: spec.id, root, argv })
      const impl = acquireImpl.get(spec.id)
      if (!impl) throw new Error(`test 没给 ${spec.id} 配 acquire 行为`)
      return impl()
    }
    async sample(): Promise<void> {
      sampleCalls++
    }
    snapshot(serverId: string): LspInstanceStatus[] {
      snapshotCalls.push(serverId)
      return snapshotImpl.get(serverId) ?? []
    }
    totalRss(): number {
      return totalRssReturn
    }
    killAll(): void {
      killAllCalls++
    }
    async disposeAll(): Promise<void> {
      disposeAllCalls++
    }
    async dispose(serverId: string, root: string): Promise<void> {
      disposeCalls.push({ serverId, root })
    }
  }
  return { LspPool: FakeLspPool }
})

// ── ../../lsp/install:只换 installServer ─────────────────────────────────────────
//
// 和上面 `../../lsp/pool` 同一个理由:这份测试只关心 `nodeLspInstall` /
// `nodeLspInstallStatus` 怎么用 `installServer` 的返回值和 `onProgress` 回调 ——
// npm 真的怎么跑、`verify()` 怎么复核发现链,是 `install.ts` 自己的测试(另一个人写,
// 这份不碰)该钉的事。
type InstallArgs = { userDataDir: string; onProgress?: (p: LspInstallProgress) => void }
const installCalls: Array<{ spec: LspServerSpec; args: InstallArgs }> = []
let installImpl: ((spec: LspServerSpec, args: InstallArgs) => Promise<LspInstallOutcome>) | null = null

vi.mock('../../lsp/install', () => ({
  installServer: (spec: LspServerSpec, args: InstallArgs) => {
    installCalls.push({ spec, args })
    if (!installImpl) throw new Error('这条用例没配置 installServer 该怎么答,不该问到它')
    return installImpl(spec, args)
  },
  // ⚠️ 真的那个要去**这台机器**上找 cargo/dotnet/gem/python3(还要真跑一次
  //    `python3 -c 'import venv, ensurepip'`)。答案取决于谁的机器:沙箱上是 `[]`、
  //    开发机上可能是四个全有 —— 两边都会让"探到了什么"这件事不可断言。
  //    钉成一个**固定的、非空的**值,下面那条才敢验「节点探出来的东西逐字过线」。
  probeToolchains: (): Promise<LspToolchain[]> => Promise.resolve(probeImpl),
  // 同理:真的那个要去这台机器上找 java/ruby。沙箱上没有 java,开发机上有 —— 钉死。
  probeRuntimes: (): Promise<{
    versions: Partial<Record<LspRuntime, string>>
    problems: Partial<Record<LspRuntime, LspRuntimeTrouble>>
  }> => Promise.resolve(runtimeImpl)
}))

/** 这台"节点"假装探到的工具链。非空、而且不是全集 —— 全集的话"原样透传"和"写死"分不开。 */
const PROBED: LspToolchain[] = ['cargo', 'python3']
let probeImpl: LspToolchain[] = PROBED

/** 同上,运行时那一份。带一个**具体版本号**,不然"原样透传"和"随便造一个"分不开。 */
const PROBED_RUNTIMES: Partial<Record<LspRuntime, string>> = { ruby: '3.3.0' }
/**
 * 2026-10-24:`probeRuntimes` 回的是**互补的两格**,这里两格都钉上。
 *
 * ⚠️ 这个组合是**真实可能的一态**,不是为了凑数:ruby 从 PATH 上探到了,而 `JAVA_HOME`
 *    指着一个不在了的目录 ⇒ jvm 这一格探不到、但知道为什么。写成「jvm 既有版本号又有
 *    problem」会省事,但那是个产品里造不出来的状态,拿它当靶子就只是在测我自己编的形状。
 */
const PROBED_PROBLEMS: Partial<Record<LspRuntime, LspRuntimeTrouble>> = {
  jvm: { problem: 'home-invalid', detail: '/opt/gone/jdk' }
}
type RuntimeProbeShape = {
  versions: Partial<Record<LspRuntime, string>>
  problems: Partial<Record<LspRuntime, LspRuntimeTrouble>>
}
let runtimeImpl: RuntimeProbeShape = { versions: PROBED_RUNTIMES, problems: PROBED_PROBLEMS }

const { rootWithin, relInRoot } = await import('./root-guard')
const {
  coerceGates,
  coerceExtraIds,
  nodeDefinition,
  nodeReferences,
  nodeSymbols,
  nodeHover,
  nodePrepareRename,
  nodeRename,
  nodeLspStatus,
  nodeLspDispose,
  nodeLspInstall,
  nodeLspInstallStatus,
  killNodeLspServers
} = await import('./lsp')

const deps = { rootWithin, relInRoot }

// ── 固定装置:每个用例自己的沙箱根 + 一个项目 + 项目外的一棵树 ───────────────────────
//
// 不用 lsp-ipc.test.ts 那种"全文件共享一份冻结 fixture"的写法:这里好几条判据
// (配置错误、path 逃逸、项目内有没有可执行文件)需要各自定制 `.selena/lsp.json` /
// node_modules/.bin,每个用例一棵新目录树更干净,代价(几次 mkdtemp)可以忽略。
const ROOT_MARKER = 'ROOT_MARKER'
let base = ''
let SANDBOX = ''
let PROJ = ''
/** 沙箱根**之外**的一棵树,带着自己的 root marker + 可执行文件 —— 专门喂给"逃逸"用例。 */
let OUTSIDE = ''

const specEntry = (id: string, ext: string, bin: string) => ({
  id,
  name: `${id} 测试服务`,
  languages: ['x'],
  fileMatch: [ext],
  rootMarkers: [ROOT_MARKER],
  command: { argv: [bin] }
})

const writeSpecs = (dir: string, servers: unknown[]): void => {
  mkdirSync(join(dir, '.selena'), { recursive: true })
  writeFileSync(join(dir, '.selena', 'lsp.json'), JSON.stringify({ servers }))
}

const makeBin = (dir: string, bin: string): void => {
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', '.bin', bin), '')
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'node-lsp-')))
  SANDBOX = join(base, 'sandbox')
  PROJ = join(SANDBOX, 'proj')
  OUTSIDE = join(base, 'outside')
  mkdirSync(PROJ, { recursive: true })
  mkdirSync(OUTSIDE, { recursive: true })
  writeFileSync(join(PROJ, ROOT_MARKER), '')
  // 默认装一个认 .wave 的条目,`node_modules/.bin` 里真有这个可执行文件 ——
  // 大多数用例要的是"闸/开关挡没挡住",而不是"这个项目装没装 server",
  // 所以默认让 resolveCommand 必然命中。
  writeSpecs(PROJ, [specEntry('wv', '.wave', 'wv-bin')])
  makeBin(PROJ, 'wv-bin')

  probeImpl = PROBED
  runtimeImpl = { versions: PROBED_RUNTIMES, problems: PROBED_PROBLEMS }
  acquireCalls.length = 0
  acquireImpl.clear()
  acquireImpl.set('wv', () => Promise.reject(new Error('这条用例没配置 wv 该怎么答,不该问到它')))
  disposeCalls.length = 0
  disposeAllCalls = 0
  killAllCalls = 0
  sampleCalls = 0
  snapshotCalls.length = 0
  snapshotImpl.clear()
  totalRssReturn = 0
  installCalls.length = 0
  installImpl = null
})

afterEach(() => {
  if (base) rmSync(base, { recursive: true, force: true })
})

const posReq = (overrides: { path: string; gates?: Record<string, string>; root?: string }) => ({
  root: overrides.root ?? PROJ,
  path: overrides.path,
  line: 1,
  column: 1,
  text: '// FakeClient 不读这段内容\n',
  gates: (overrides.gates ?? {}) as ReturnType<typeof coerceGates>
})

// ─────────────────────────────────────────────────────────────────────────────
// 1. coerceGates —— 入站 UNTRUSTED
// ─────────────────────────────────────────────────────────────────────────────

describe('coerceGates —— 入站 UNTRUSTED,形状不对就 {}', () => {
  it.each([undefined, null, 'on', 42, true, []])('非对象/数组/null(%j)⇒ {}', (v) => {
    expect(coerceGates(v)).toEqual({})
  })

  it('值不是 on/off 的键整条丢掉 —— 不保留、不转布尔', () => {
    // 分辨力:写成"保留原值"或者"真值转 on / 假值转 off"的实现,这里都会把 `a`/`b`/`c`
    // 留在结果里;正确实现里它们必须整条消失,只剩 `d`。
    const out = coerceGates({ a: true, b: 42, c: 'maybe', d: 'on', e: 'off', f: null, g: undefined })
    expect(out).toEqual({ d: 'on', e: 'off' })
  })

  it('空对象 ⇒ 空对象(不是"没提到就当 off")', () => {
    expect(coerceGates({})).toEqual({})
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 1b. coerceExtraIds —— 同样入站 UNTRUSTED(§3.2 扩容新增)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这串东西**不是命令,也不会变成命令**(见 lsp.ts 文件头 `coerceExtraIds` 自己的注释):
// 它只是 `known.ts` 那张编译进节点程序的表的键,`specsFor` 拿它去 `knownById()` 查,
// 查不到就安静跳过。所以这里只要确认"是一串字符串",不用像 `coerceGates` 那样
// 还要认值域(没有 on/off 这种东西)。
describe('coerceExtraIds —— 入站 UNTRUSTED,形状不对就 []', () => {
  it.each([undefined, null, 'kotlin', 42, true, {}])('非数组(%j)⇒ []', (v) => {
    expect(coerceExtraIds(v)).toEqual([])
  })

  it('数组里的非字符串项被丢掉,字符串项保留原序', () => {
    // 分辨力:写成"整条数组判废"的实现这里会回 []而不是 ['kotlin','lua'];
    // 写成"非字符串转字符串保留"的实现(比如 String(42) → '42')这里会多出不该有的项。
    expect(coerceExtraIds(['kotlin', 42, null, undefined, {}, [], 'lua'])).toEqual(['kotlin', 'lua'])
  })

  it('空字符串被丢掉(和非字符串项一样,不是"保留但等于没给")', () => {
    expect(coerceExtraIds(['kotlin', '', 'lua'])).toEqual(['kotlin', 'lua'])
  })

  it('空数组 ⇒ 空数组', () => {
    expect(coerceExtraIds([])).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. 闸 —— root 越出 cwdRoot / path 带 .. 逃逸,两者都不该是"查无此符号"的空结果
// ─────────────────────────────────────────────────────────────────────────────

describe('闸 —— 越界必须是拒绝(null,调用方据此 bad(...)),不是空结果', () => {
  it('★ root 不在 cwdRoot 之内 ⇒ null,而且一次 acquire 都没有', async () => {
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'x.wave', root: OUTSIDE }), deps)
    // 分辨力:空结果 `{ locations: [], asked: [], problems: [] }` 在界面上和"真没有定义"
    // 长得一模一样;只有 null 才会被 rpc.ts 翻成 bad(...),用户才看得出"这条问都没问出去"。
    expect(res).toBeNull()
    expect(acquireCalls).toHaveLength(0)
  })

  // 2026-10-22 改:这一种不再并进上面那条"越界/形状不对 ⇒ null"。闸其实过了,
  // 只是这台机器上 `.zzz` 没人认领 —— 这是一次正常回包,带一条 `no-spec` problem,
  // 不是请求被拒。见 lsp.ts `SiteResult` 类型上的注释:三件事折成一句 bad(...) 的代价是
  // VM 项目打开 `.f90` 会被说成"引擎拒绝了这趟请求",而不是"这台机器没配这个语言"。
  it('这个后缀在这台机器上没有任何条目(闸过了,但没人认领)⇒ 正常回包 + no-spec problem,不是 null', async () => {
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'ghost.zzz' }), deps)
    expect(res).toEqual({ locations: [], asked: [], problems: [{ kind: 'no-spec', ext: '.zzz' }] })
    expect(acquireCalls).toHaveLength(0)
  })

  // ⚠️⚠️ ──────────────────────────────────────────────────────────────────────
  // 这条钉的是 2026-10-21 修掉的一个真 bug,**别降级成"路径不对回 null"的普通用例**。
  //
  // 原状:`relInRoot` 只挡绝对路径,不挡 `..`;`siteFor` 把 `absFor(root, rel)` 算出来的
  // 绝对路径直接拿去 `specsForFile` 匹配、`findRoot` 找 root、`resolveCommand` 解可执行
  // 文件、`pool.acquire` 起进程 —— 全程没有再核一次"这个绝对路径还在不在 root 里面"。
  // 这个装置(`OUTSIDE` 带着自己的 ROOT_MARKER + node_modules/.bin/wv-bin)实测过:
  // `findRoot` 落在 `OUTSIDE`、`resolveCommand` 在 `OUTSIDE/node_modules/.bin` 命中,
  // 然后**真的调用了 `pool.acquire('wv', OUTSIDE, …)`** —— 一个用 `..` 拼出来的相对路径
  // 能让节点在沙箱根**之外**起一个语言服务器进程,绕过 `entry.ts` 顶注第 3 条那个
  // "唯一硬不变式"。修法是补上 `fs-core.safeResolve` 这第三道闸(fs.* 一直有,LSP 漏了)。
  //
  // ★ 所以下面两条断言是**两件事**:`toBeNull()` 挡的是"回了个空结果",
  //   `acquireCalls` 为空挡的才是"进程根本没起"。只留前一条的话,一个"先 spawn 再
  //   发现不对、回 null"的实现会照样绿 —— 而进程已经在沙箱外跑起来了。
  it('★ path 带 .. 逃逸:当场拒绝(null),而且沙箱外一个进程都没起', async () => {
    writeFileSync(join(OUTSIDE, ROOT_MARKER), '')
    makeBin(OUTSIDE, 'wv-bin')
    writeFileSync(join(OUTSIDE, 'evil.wave'), '')
    acquireImpl.set('wv', () => Promise.reject(new Error('不该问到这儿 —— 这是沙箱根之外的实例')))

    const res = await nodeDefinition(
      SANDBOX,
      posReq({ path: '../outside/evil.wave', gates: { wv: 'on' } }),
      deps
    )
    expect(res).toBeNull()
    expect(acquireCalls).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. ⭐ 缺席按 'unset' 办,不按 'on' —— 整个 P3 opt-in 语义的支点
// ─────────────────────────────────────────────────────────────────────────────

describe('⭐ gates 里没提到的 server ⇒ unset(needs-opt-in),一次进程都不起', () => {
  it('gates 为空对象:needs-opt-in,problems 里点名 serverId,asked 为空,零次 acquire', async () => {
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'x.wave', gates: {} }), deps)
    expect(res).toEqual({
      locations: [],
      asked: [],
      problems: [{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }]
    })
    // ★ 分辨力的核心:数的是 acquire 调用次数,不是只看 problems 的 kind。
    // 写成 `gates[serverId] ?? 'on'` 的实现,problems 会是空数组(因为 'on' 会往下走,
    // 走到 definition 真的返回点东西或者报别的 problem),但真正暴露问题的是
    // "用户还没点头,VM 里已经起了一个进程"——这件事只有数 acquire 才看得见。
    expect(acquireCalls).toHaveLength(0)
  })

  it('gates 提到了别的 server,但没提到这个 ⇒ 同样 unset', async () => {
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'x.wave', gates: { somethingElse: 'on' } }), deps)
    expect(res?.problems).toEqual([{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('gates 显式给 off ⇒ disabled,同样零次 acquire(和 unset 分开钉,两条 problem kind 不该混)', async () => {
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'x.wave', gates: { wv: 'off' } }), deps)
    expect(res?.problems).toEqual([{ kind: 'disabled', serverId: 'wv' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('gates 显式给 on ⇒ 真的走到 acquire(证明上面几条"零次"不是因为别的原因挡住了)', async () => {
    acquireImpl.set('wv', async () => ({
      ...baseCaps,
      ...baseMethods,
      hasDefinitionProvider: true,
      definition: async () => [{ absPath: join(PROJ, 'target.wave'), line: 3, column: 1 }]
    }))
    const res = await nodeDefinition(SANDBOX, posReq({ path: 'x.wave', gates: { wv: 'on' } }), deps)
    expect(acquireCalls).toHaveLength(1)
    expect(acquireCalls[0]).toMatchObject({ serverId: 'wv' })
    expect(res).toEqual({
      locations: [{ path: 'target.wave', line: 3, column: 1, serverId: 'wv' }],
      asked: ['wv'],
      problems: []
    })
  })

  // ── 量分辨力:把 `?? 'unset'` 改成 `?? 'on'`,看"零次 acquire"这条断言会不会变红 ──
  //
  // 协议:cp 原文件 → sed 改一行 → 跑这一份测试文件 → 不管结果如何,立刻 cp 回去 → diff
  // 确认完全还原。全部在同一次 Bash 调用里做完。
  it('【分辨力自测,非产品回归】记录一下:上面"零次 acquire"那条断言在 mutant(缺席当 on)下会翻红', () => {
    // 这条本身不跑 mutation(会在外部用一次性 Bash 调用验证,见最终报告);这里只是
    // 把"为什么要数 acquire 而不是只看 problems"的理由钉进注释里,防止以后有人
    // 把断言精简掉。
    expect(true).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. 四个请求的 dispatch —— 都走同一个 siteFor,四选一只是 run() 不同
// ─────────────────────────────────────────────────────────────────────────────

describe('nodeReferences / nodeSymbols / nodeHover —— 和 nodeDefinition 共用 siteFor', () => {
  it('nodeReferences:闸和 unset 语义和 definition 一样,走到 acquire 时返回 .references', async () => {
    acquireImpl.set('wv', async () => ({
      ...baseCaps,
      ...baseMethods,
      hasReferencesProvider: true,
      references: async () => [{ absPath: join(PROJ, 'r.wave'), line: 1, column: 1 }]
    }))
    const res = await nodeReferences(
      SANDBOX,
      { ...posReq({ path: 'x.wave', gates: { wv: 'on' } }), includeDeclaration: true },
      deps
    )
    expect(res?.references).toEqual([{ path: 'r.wave', line: 1, column: 1, serverId: 'wv' }])
  })

  it('nodeSymbols:text 走到 .symbols,gates 里没提到 ⇒ 同样 needs-opt-in、零次 acquire', async () => {
    const res = await nodeSymbols(SANDBOX, { root: PROJ, path: 'x.wave', text: 't', gates: {} }, deps)
    expect(res?.problems).toEqual([{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('nodeHover:gates 没提到 ⇒ 空结果但**不是** needs-opt-in(silentOptIn,鼠标划过不许弹卡)', async () => {
    // 这条区分度在 ask.ts 里(askHover 的 silentOptIn),不是 lsp.ts 自己的逻辑;放在这儿
    // 是为了确认 siteFor 传给 askHover 的 gateOf 确实是"真 unset"而不是提前拦成了别的分支。
    const res = await nodeHover(SANDBOX, posReq({ path: 'x.wave', gates: {} }), deps)
    expect(res).toEqual({ hovers: [], asked: [], problems: [] })
    expect(acquireCalls).toHaveLength(0)
  })

  it('root 越界对四条请求一视同仁(不是 definition 单独有闸)', async () => {
    expect(await nodeReferences(SANDBOX, { ...posReq({ path: 'x.wave', root: OUTSIDE }), includeDeclaration: true }, deps)).toBeNull()
    expect(await nodeSymbols(SANDBOX, { root: OUTSIDE, path: 'x.wave', text: 't', gates: {} }, deps)).toBeNull()
    expect(await nodeHover(SANDBOX, posReq({ path: 'x.wave', root: OUTSIDE }), deps)).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4b. nodePrepareRename / nodeRename —— 同样共用 siteFor,no-spec 的回包形状各不相同
// ─────────────────────────────────────────────────────────────────────────────
//
// 和 nodeReferences/nodeSymbols/nodeHover 同一套闸(rootWithin/relInRoot/safeResolve),
// 这里只钉"走到 acquire 时真的转发到 askPrepareRename/askRename"和"gates 没提到 ⇒
// needs-opt-in、零次 acquire"这两件事(闸本身的穷尽测试已经在 2. 节钉过,不在这儿重复)。
// no-spec 分支的两个回包形状不一样(`nodePrepareRename` 带 `canRename: true`,
// `nodeRename` 带 `refusedFileOps/refusedOutside: 0`)——各自独立钉一条。

describe('nodePrepareRename / nodeRename —— 和 nodeDefinition 共用 siteFor', () => {
  it('nodePrepareRename:gates 显式给 on → 走到 acquire,转发到 .prepareRename 的结果', async () => {
    acquireImpl.set('wv', async () => ({
      ...baseCaps,
      ...baseMethods,
      hasPrepareRenameProvider: true,
      prepareRename: async () => ({
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 },
        placeholder: 'foo',
        canRename: true
      })
    }))
    const res = await nodePrepareRename(SANDBOX, posReq({ path: 'x.wave', gates: { wv: 'on' } }), deps)
    expect(acquireCalls).toHaveLength(1)
    expect(res).toEqual({
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 },
      placeholder: 'foo',
      canRename: true,
      by: 'wv',
      asked: ['wv'],
      problems: []
    })
  })

  it('nodePrepareRename:gates 里没提到这个 server ⇒ needs-opt-in,零次 acquire(和 definition 同一套 unset 语义)', async () => {
    const res = await nodePrepareRename(SANDBOX, posReq({ path: 'x.wave', gates: {} }), deps)
    expect(res?.problems).toEqual([{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }])
    // 分辨力同 3 节那条核心断言:只看 problems 抓不到"进程已经起了",必须数 acquire。
    expect(acquireCalls).toHaveLength(0)
  })

  it('nodePrepareRename:这个后缀没人认领(no-spec)→ canRename:true,不是 false("能不能改"这一问压根没问出去")', async () => {
    const res = await nodePrepareRename(SANDBOX, posReq({ path: 'ghost.zzz' }), deps)
    // 分辨力:no-spec 分支如果写成"默认 canRename:false"(照搬"闸拦住了就是不能改"的直觉),
    // 真实后果是用户在一个没配 lsp.json 条目的文件上按 ⌥⇧R,会被告知"这儿改不了名字"——
    // 而真相是这台机器压根没人答得上来,不是 server 说了"不行"。
    expect(res).toEqual({
      range: null,
      placeholder: null,
      canRename: true,
      by: null,
      asked: [],
      problems: [{ kind: 'no-spec', ext: '.zzz' }]
    })
    expect(acquireCalls).toHaveLength(0)
  })

  it('nodeRename:gates 显式给 on → 走到 acquire,转发到 .rename 的结果(edits 的 absPath 被换成 path)', async () => {
    acquireImpl.set('wv', async () => ({
      ...baseCaps,
      ...baseMethods,
      hasRenameProvider: true,
      rename: async () => ({
        edits: [
          {
            absPath: join(PROJ, 'target.wave'),
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 4,
            newText: 'bar'
          }
        ],
        fileOps: 0
      })
    }))
    const res = await nodeRename(
      SANDBOX,
      { ...posReq({ path: 'x.wave', gates: { wv: 'on' } }), newName: 'bar' },
      deps
    )
    expect(acquireCalls).toHaveLength(1)
    expect(res).toEqual({
      edits: [{ path: 'target.wave', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }],
      by: 'wv',
      refusedFileOps: 0,
      refusedOutside: 0,
      asked: ['wv'],
      problems: []
    })
  })

  it('nodeRename:gates 里没提到这个 server ⇒ needs-opt-in,零次 acquire', async () => {
    const res = await nodeRename(SANDBOX, { ...posReq({ path: 'x.wave', gates: {} }), newName: 'bar' }, deps)
    expect(res?.problems).toEqual([{ kind: 'needs-opt-in', serverId: 'wv', serverName: 'wv 测试服务' }])
    expect(acquireCalls).toHaveLength(0)
  })

  it('nodeRename:这个后缀没人认领(no-spec)→ edits:[]、refusedFileOps/refusedOutside 都是 0,不是 null', async () => {
    const res = await nodeRename(SANDBOX, { ...posReq({ path: 'ghost.zzz' }), newName: 'bar' }, deps)
    expect(res).toEqual({
      edits: [],
      by: null,
      refusedFileOps: 0,
      refusedOutside: 0,
      asked: [],
      problems: [{ kind: 'no-spec', ext: '.zzz' }]
    })
    expect(acquireCalls).toHaveLength(0)
  })

  it('root 越界对 prepareRename/rename 同样一视同仁(闸不是只认前四条请求)', async () => {
    expect(await nodePrepareRename(SANDBOX, posReq({ path: 'x.wave', root: OUTSIDE }), deps)).toBeNull()
    expect(
      await nodeRename(SANDBOX, { ...posReq({ path: 'x.wave', root: OUTSIDE }), newName: 'bar' }, deps)
    ).toBeNull()
    expect(acquireCalls).toHaveLength(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. nodeLspStatus —— 只回「这台机器上的事实」
// ─────────────────────────────────────────────────────────────────────────────

describe('nodeLspStatus', () => {
  it('root 越界 ⇒ null', async () => {
    expect(await nodeLspStatus(SANDBOX, OUTSIDE, rootWithin)).toBeNull()
  })

  it('★ 顶层字段是一个封闭集合 —— 没有 globalEnabled / projectEnabled,那是控制面的真相', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(res).not.toBeNull()
    // 分辨力:写成"顺手把 gates 原样透出去"或者"加一个 enabled 汇总"的实现,这里的
    // key 集合会多出东西,`toEqual` 式的穷举让任何新增字段都必须被看见、被决定要不要。
    expect(Object.keys(res!).sort()).toEqual([
      'configErrors',
      'lspDir',
      'platform',
      'runtimeProblems',
      'runtimes',
      'servers',
      'toolchains',
      'totalRss'
    ])
  })

  it('★ platform 是**节点自己**算的,不是控制面那台 —— 它决定下载档有没有产物', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // 分辨力:这一条钉的不是"等于某个值"(那要么写死这台沙箱、要么和实现同一个表达式),
    // 而是**它确实是按这台机器算出来的那一档**:四个枚举之一,或者 null(不支持的机器)。
    // 漏报成 undefined 的实现会在这儿红 —— 而 undefined 在控制面是「没问出来」,
    // 一个完全不同的意思。
    expect(res!.platform === null || DOWNLOAD_PLATFORMS.includes(res!.platform!)).toBe(true)
    expect(res!.platform).toBe(thisPlatform())
  })

  it('★ toolchains 同理:节点**自己探**出来的那份逐字过线,控制面不许拿自己这台顶', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // 分辨力:① 不报这个字段 ⇒ undefined,而 undefined 在控制面是「没问出来」(节点太旧),
    //        界面会说"还没问出有没有 cargo",而其实问出来了;
    //        ② 在这儿自己再算一遍(而不是用探测的结果)⇒ 这台沙箱上是 `[]`,拿不到 PROBED。
    //        两种坏法的表现都是「装」那个按钮画错 —— 点下去必然失败,或者该画的没画。
    expect(res!.toolchains).toEqual(PROBED)
  })

  it('★ runtimes 同理,而且它比 toolchains 更要紧:缺它的后果是**装完了才发现是哑巴**', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // 分辨力:值里带着具体版本号 `3.3.0`。只验"有这个字段"或者"是个对象"的话,
    // 一个回 `{}` 的实现照样过 —— 而 `{}` 在控制面的意思是「这台机器上没有 Ruby」,
    // ruby 那一行的按钮就永远画不出来。
    expect(res!.runtimes).toEqual(PROBED_RUNTIMES)
  })

  it('★ runtimeProblems 也要原样过线 —— 少了它,「JAVA_HOME 指错了」只能说成「没有 Java」', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // 分辨力:① 整个字段不报 ⇒ 控制面只剩 `runtimes` 一格,而坏 JAVA_HOME 在那一格里
    //        和"真没装 java"长得一模一样 —— 一个装着 JDK 25 的人会被劝去再装一个 JDK;
    //        ② 只报 `problem` 不报 `detail` ⇒ 那句话里没有他能改的那个路径。
    //        （远程档**故意**在 coerce 那儿把 detail 丢掉,那是红线;但节点自己这一跳
    //          要原样给出去,丢不丢是接收端的决定。)
    expect(res!.runtimeProblems).toEqual(PROBED_PROBLEMS)
    expect(res!.runtimeProblems?.jvm?.detail).toBe('/opt/gone/jdk')
  })

  it('对照组:runtimes / runtimeProblems 的空对象也要原样报 —— `{}` 是「探过了,没有」,`undefined` 是「没探」', async () => {
    runtimeImpl = { versions: {}, problems: {} }
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(res!.runtimes).toEqual({})
    expect(res!.runtimes).not.toBeUndefined()
    expect(res!.runtimeProblems).toEqual({})
    expect(res!.runtimeProblems).not.toBeUndefined()
  })

  it('对照组:空数组也要原样报出去 —— `[]` 是「探过了,一个都没有」,不是「没探」', async () => {
    probeImpl = []
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // 分辨力:`toolchains: probed.length ? probed : undefined` 这种"顺手省掉空值"的写法
    // 在这里把一个**确切答案**降级成「没问出来」,界面上那句话整个变了。
    expect(res!.toolchains).toEqual([])
    expect(res!.toolchains).not.toBeUndefined()
  })

  it('servers 里每一条也没有 enabled —— 那是三档开关(§9)里的一档,节点自己不存', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    const wv = res!.servers.find((s) => (s.spec as { id: string }).id === 'wv')
    expect(wv).toBeDefined()
    expect(wv).not.toHaveProperty('enabled')
    // project 层的可执行文件真的在 node_modules/.bin 里 —— resolveCommand 走「project」档。
    expect(wv!.resolvedPath).toBe(join(PROJ, 'node_modules', '.bin', 'wv-bin'))
    expect(wv!.resolvedFrom).toBe('project')
  })

  it('lspDir 是 homedir()/.selena-lsp —— 不是控制面的 userData', async () => {
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(res!.lspDir).toBe(join(HOME_DIR, '.selena-lsp'))
  })

  it('每次 status 都强制 sample 一遍(不是用上一次的陈旧 RSS)', async () => {
    await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(sampleCalls).toBe(1)
    await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(sampleCalls).toBe(2)
  })

  it('项目层 json 写错了 ⇒ 错误进 configErrors,不抛、不吞', async () => {
    writeFileSync(join(PROJ, '.selena', 'lsp.json'), '不是合法 JSON{{{')
    const res = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(res!.configErrors.length).toBeGreaterThan(0)
    expect(res!.configErrors[0]).toContain('lsp.json')
  })

  // ⚠️ `extraIds` 这条线(§3.2 扩容新增):不给就是空数组(向后兼容老调用方),
  //    给了就得**真的**走到 `specsFor` 的第三个参数,而不是被 `siteFor`/`nodeLspStatus`
  //    半路接住却没往下传。`kotlin` 不在 PROJ 的 `.selena/lsp.json` 里、也不是内置条目,
  //    所以它在条目表里出现当且仅当 `extraIds` 真的被 `knownById()` 查过。
  it('⭐ extraIds 真的递进了 specsFor 的第三个参数:不给看不到,给了才看得到', async () => {
    const without = await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    expect(without!.servers.some((s) => (s.spec as { id: string }).id === 'kotlin')).toBe(false)

    const withExtra = await nodeLspStatus(SANDBOX, PROJ, rootWithin, ['kotlin'])
    // 分辨力:只把 extraIds 存起来但没传给 specsFor 的实现,这里 kotlin 仍然不在表里;
    // 原样接住 rawRoot/rootWithin 却把第四个参数漏传,这里同样读不到。
    expect(withExtra!.servers.some((s) => (s.spec as { id: string }).id === 'kotlin')).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. nodeLspDispose —— 给了 serverId 只收那一个,没给全收
// ─────────────────────────────────────────────────────────────────────────────

describe('nodeLspDispose', () => {
  // 两条用例都显式先摸一下 nodeLspStatus(强制实例化那个进程级单例 pool),不依赖
  // "前面哪条用例顺手起过 pool"这种跨用例的隐式顺序 —— 单测该多防一层就防一层。
  beforeEach(async () => {
    await nodeLspStatus(SANDBOX, PROJ, rootWithin)
    // nodeLspStatus 自己会为每个条目调一次 snapshot(spec.id)(设置页那张表要用)——
    // 那是探测调用,不是这里要验的 dispose 调用,得先把它冲掉。
    snapshotCalls.length = 0
  })

  it('给了 serverId ⇒ 只收这一个 server 的所有实例,不碰 disposeAll', async () => {
    snapshotImpl.set('wv', [
      { root: '/r1', pid: 1, ready: true, rss: 0, peakRss: 0, startupMs: 0, lastUsedAt: 0 },
      { root: '/r2', pid: 2, ready: true, rss: 0, peakRss: 0, startupMs: 0, lastUsedAt: 0 }
    ])
    await nodeLspDispose('wv')
    expect(disposeCalls).toEqual([
      { serverId: 'wv', root: '/r1' },
      { serverId: 'wv', root: '/r2' }
    ])
    expect(disposeAllCalls).toBe(0)
  })

  it('没给 serverId ⇒ disposeAll,不逐个 snapshot/dispose', async () => {
    await nodeLspDispose()
    expect(disposeAllCalls).toBe(1)
    expect(disposeCalls).toEqual([])
    expect(snapshotCalls).toEqual([])
  })

  it('给了 serverId 但这个 server 此刻没有任何实例 ⇒ 什么都不做(不是报错)', async () => {
    await nodeLspDispose('没人起过的-id')
    expect(disposeCalls).toEqual([])
    expect(disposeAllCalls).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 7. killNodeLspServers —— 进程退出时的同步收尾
// ─────────────────────────────────────────────────────────────────────────────

describe('killNodeLspServers', () => {
  it('pool 已经起来过 ⇒ 转调 pool.killAll()', async () => {
    await nodeLspStatus(SANDBOX, PROJ, rootWithin) // 确保单例已实例化
    killNodeLspServers()
    expect(killAllCalls).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 8. nodeLspInstall / nodeLspInstallStatus —— 安装(§4 + §12.3 ①)
// ─────────────────────────────────────────────────────────────────────────────
//
// `installServer` 整个换成桩(见上面 `../../lsp/install` 的 mock)。这组用例不关心 npm
// 真的怎么跑,只钉三件事:控制面能不能用 serverId 之外的东西撑开一条装任意包的路、
// 闸(`rootWithin`)挡没挡住、并发会不会撞车、终态读的是不是 outcome 而不是半截的
// onProgress。'typescript' 是 `catalog.ts` 里真实存在的内置条目(`specsFor` 永远把
// builtinSpecs() 并进来),用它而不是随手编的 id,是为了让闸类用例不会绿在
// "没这条目"上。

describe('nodeLspInstall / nodeLspInstallStatus', () => {
  it('★★ 控制面只能报 serverId —— catalog 里没有的 id 直接判废,installServer 一次都不调', async () => {
    const res = await nodeLspInstall(SANDBOX, PROJ, 'ghost-server-id', rootWithin)
    // 分辨力:不能只看"回了句失败话",还要看 installServer 调没调 —— 一个"查不到条目
    // 也顺手拿 rawServerId 当包名去 spawn 一次"的实现,在只看第一句的断言下照样能过。
    expect(res).toEqual({
      serverId: 'ghost-server-id',
      phase: 'failed',
      error: expect.stringContaining('ghost-server-id')
    })
    expect(installCalls).toHaveLength(0)
  })

  it('★★ root 闸:rootWithin 回 null ⇒ null,installServer 没被调(serverId 用的是 catalog 里真实存在的 typescript,不是靠"没这条目"蒙混过关)', async () => {
    const res = await nodeLspInstall(SANDBOX, OUTSIDE, 'typescript', rootWithin)
    expect(res).toBeNull()
    expect(installCalls).toHaveLength(0)
  })

  it('★★ 终态只认 outcome,不认 onProgress 里的 done —— 轮询不会读到"done 但没有 resolvedPath"', async () => {
    let progress: ((p: LspInstallProgress) => void) | undefined
    let settle!: (out: LspInstallOutcome) => void
    installImpl = (_spec, args) => {
      progress = args.onProgress
      return new Promise((resolve) => {
        settle = resolve
      })
    }

    const start = await nodeLspInstall(SANDBOX, PROJ, 'typescript', rootWithin)
    expect(start?.phase).toBe('preparing')

    // installServer 自己先发一拍 done —— 这一拍**不带** resolvedPath(见 lsp.ts 文件头
    // 那段 ⚠️ 的原话:"onProgress 也会发 done/failed,但那一拍还没带上 resolvedPath")。
    progress?.({ serverId: 'typescript', phase: 'done' })
    // 分辨力的核心:如果这一拍被当成终态落了表,这里就会读到 phase:'done' 但没有
    // resolvedPath —— 正是"控制面报装好了,界面还写着没装"那个 bug。
    expect(nodeLspInstallStatus('typescript')?.phase).not.toBe('done')

    settle({ serverId: 'typescript', ok: true, resolvedPath: '/managed/bin/tsserver' })
    await new Promise((r) => setImmediate(r))

    expect(nodeLspInstallStatus('typescript')).toEqual({
      serverId: 'typescript',
      phase: 'done',
      resolvedPath: '/managed/bin/tsserver'
    })
  })

  // ⚠️ 下面两条各挑一个**不同于上面那条**的内置 id('gopls' / 'pyright')—— `installs`
  //    是 `lsp.ts` 模块级的单例表,整个测试文件共用一份,**不会**在 `beforeEach` 里被清空
  //    (没有导出的 reset 钩子)。用同一个 id 会让"终态"那条留下的状态(或者这条自己挂起的
  //    'preparing')串到下一条用例里,表现是"installServer 该调的那次没调,读到的是上一条
  //    用例的陈年状态" —— 这个坑已经现场踩过一次,所以每条用例各占一个 id。

  it('★ 已经在装就跟着同一次:installServer 只被调一次,第二次回当前的 running 状态', async () => {
    installImpl = () => new Promise(() => {}) // 永远不 settle —— 模拟"还在装"
    const first = await nodeLspInstall(SANDBOX, PROJ, 'gopls', rootWithin)
    const second = await nodeLspInstall(SANDBOX, PROJ, 'gopls', rootWithin)
    expect(installCalls).toHaveLength(1)
    expect(second).toEqual(first)
  })

  it('★ 轮询查不到:从没装过的 id 回 null(= 节点重启过,不是失败)', () => {
    expect(nodeLspInstallStatus('从没装过的-id')).toBeNull()
  })

  it('★ installServer 抛异常(没走 outcome 那条路)⇒ 状态落到 failed,不是永远停在 installing', async () => {
    // 吞掉它会让状态永远停在 installing,轮询转圈转到天荒地老 —— 见 lsp.ts 里那句注释。
    installImpl = () => Promise.reject(new Error('npm 子进程被信号打死,没走到 outcome'))
    await nodeLspInstall(SANDBOX, PROJ, 'pyright', rootWithin)
    await new Promise((r) => setImmediate(r))
    const st = nodeLspInstallStatus('pyright')
    expect(st?.phase).toBe('failed')
    expect(st?.error).toContain('异常')
  })

  // ⚠️ `extraIds`(§3.2 扩容新增)同 nodeLspStatus 那条:'kotlin' 不在 PROJ 的
  //    `.selena/lsp.json` 里、也不是内置条目,specsFor 查得到它当且仅当 extraIds
  //    真的被当成第三个参数递了进去(不是被 nodeLspInstall 接住却没往下传)。
  it('⭐ extraIds 真的递进了 specsFor 的第三个参数:不给查不到、也不转调;给了才查得到、才转调', async () => {
    const without = await nodeLspInstall(SANDBOX, PROJ, 'kotlin', rootWithin)
    expect(without).toEqual({ serverId: 'kotlin', phase: 'failed', error: expect.stringContaining('kotlin') })
    expect(installCalls).toHaveLength(0)

    installImpl = () => new Promise(() => {}) // 挂起即可,这条只关心"调没调",不关心终态
    const withExtra = await nodeLspInstall(SANDBOX, PROJ, 'kotlin', rootWithin, ['kotlin'])
    expect(withExtra?.phase).toBe('preparing')
    expect(installCalls).toHaveLength(1)
    expect(installCalls[0]?.spec.id).toBe('kotlin')
  })
})
