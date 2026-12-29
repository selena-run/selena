// 节点侧 `POST /rpc` 的**闸**。(§8.2 / H7)
//
// 这一份不测「列目录列得对不对」——那是 fs-core.test.ts 的活,两侧跑的是同一份代码。
// 这里只钉三件事,而这三件里**每一条被破掉都不会有任何报错**:
//
//   1. **沙箱根**。cwdRoot 是这个进程唯一的硬不变式(entry.ts 顶注第 3 条)。它一旦漏,
//      控制面上一次手滑就能读/写/删到 VM 里任意位置的文件 —— 而屏幕上看起来一切正常。
//   2. **绝对路径在项目文件那几个 op 上一律拒**。fs-core 的 readFileIn/writeFileIn/readImageIn
//      认绝对路径并走 `resolveExternalFile`(给本机「打开 ~/.claude/plans/xxx」用的),
//      **那条路不认沙箱根**。少了这道拒,第 1 条就等于没写。
//   3. **形状不对就 `{ok:false}`,不补默认值**。补出来的空 root 会变成「对沙箱根干这件事」——
//      在 `fs.trash` 上那是"把整个卷扔进回收站"。
//
// fs-core / git-sequencer 全部打桩:测的是**这一层放不放行**,以及放行时递下去的参数是不是
// 已经规范化过的(root 必须是 realpath 过的绝对路径,path 必须是相对路径)。
// `raw.*` 那几条走真实 fs —— 它们本来就没有中间层,打桩就什么都没测到了。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
// 真的闸,不桩 —— 用来验证 rpc.ts 递给 `./lsp` 的 `rootWithin`/`relInRoot` 就是**这两个
// 函数本身**(同一个引用),不是另外现造的等价实现。身份比较比"行为看起来一样"分辨力更高:
// 哪天有人在 rpc.ts 里顺手包了一层(哪怕语义不变),这里也会红。
import { relInRoot, rootWithin } from './root-guard'
import { CODEX_MIN_VERSION } from '../codex/codex-launch'

/** 每个 fs-core 函数收到的参数。桩一律回一个能认出来的哨兵,便于验"确实转调了"。 */
const calls: Array<{ fn: string; args: unknown[] }> = []
/** 下一次 fs-core 调用抛这个(验 handleNodeRpc **不抛**)。 */
let throws: Error | null = null

const rec =
  (fn: string, ret: unknown) =>
  (...args: unknown[]): unknown => {
    calls.push({ fn, args })
    if (throws) throw throws
    return ret
  }

vi.mock('../../fs-core', () => ({
  listDirIn: rec('listDirIn', [{ name: 'a.ts', type: 'file', size: 1 }]),
  readFileIn: rec('readFileIn', { content: 'x', truncated: false, binary: false, bytes: 1, mtime: 7 }),
  writeFileIn: rec('writeFileIn', { ok: true, conflict: false, mtime: 8 }),
  createEntryIn: rec('createEntryIn', { ok: true }),
  renameEntryIn: rec('renameEntryIn', { ok: true }),
  copyEntryIn: rec('copyEntryIn', { ok: true, path: 'b.ts' }),
  trashIntoDir: rec('trashIntoDir', { ok: true }),
  searchIn: rec('searchIn', { hits: [], truncated: false }),
  readImageIn: rec('readImageIn', { dataUrl: 'data:image/png;base64,AA', bytes: 1 }),
  findFilesIn: rec('findFilesIn', ['a.ts']),
  indexFiles: rec('indexFiles', ['a.ts']),
  invalidateFileIndex: rec('invalidateFileIndex', undefined),
  // watch 那条不能打成哨兵 —— startWatch 会真的用它分类事件。给真实语义的最小实现。
  classifyWatchPath: (name: string): 'fs' | 'git' | 'skip' => (name.startsWith('.git') ? 'git' : 'fs')
}))
vi.mock('../../git-sequencer', () => ({
  readSequencer: rec('readSequencer', { kind: 'none' })
}))
// 这台机器上装没装 codex 不该影响这份测试(node-sessions.test.ts 管两家合起来那半)。
vi.mock('./node-codex', () => ({
  codexStoreReady: async () => undefined,
  nodeCodexOwnEngine: () => {
    calls.push({ fn: 'nodeCodexOwnEngine', args: [] })
    return ownEngine
  },
  nodeCodexRunningOwnEngine: () => runningEngine,
  noteCodexLogin: rec('noteCodexLogin', undefined)
}))
/** 桩里 VM 自己登录的那台 codex:要模型时会起的那台 / 已经起着的那台(null = 没装 / 没起过)。 */
let ownEngine: unknown = null
let runningEngine: unknown = null
// `engine.install` 走真的 engine-cli,只拦住最后真去联网装包的那一下。`npmGate` 没放行之前算一直在装。
let npmGate: Promise<void> = Promise.resolve()
vi.mock('./npm-install', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./npm-install')>()),
  npmInstall: async (...args: unknown[]) => {
    calls.push({ fn: 'npmInstall', args })
    await npmGate
    return { code: 1, err: 'E404 没有这个包' }
  }
}))
// `sessions.rewind` 的真身(§3.3 / P2)。桩掉它的理由和 SDK 那条一样,但更硬一层:
// 真的 `rewindDetached` 会去起一个 CLI 子进程、并且**真的会改工作区里的文件**。
// 这一层要验的只有"放不放行、递下去的 `dryRun` 有没有被改",所以哨兵就够了。
vi.mock('./rewind', () => ({
  rewindDetached: (...args: unknown[]): unknown => {
    calls.push({ fn: 'rewindDetached', args })
    return rewindRet
  }
}))
/** 桩里的 `rewindDetached` 下一次回什么。默认是"回退成了"。 */
let rewindRet: unknown = { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 }
// `./lsp`(节点侧语言服务,§12)—— 这一层(rpc.ts)只管"形状过没过、六个 op 派给谁、
// null 变不变成 bad(...)"。真正的闸/`unset` opt-in 语义/dispose 的 serverId 作用域
// 全在 lsp.ts 自己头上,已经在 harness/node/lsp.test.ts 钉过,这里桩掉它免得重复。
// `coerceGates` 例外 —— 留**真的**:它是纯函数,留真的才能验证"rpc.ts 确实把 r.gates
// 过了一遍 coerceGates 才递下去",而不是自己另拷一份假 coerce 逻辑在这边复述一遍。
// `coerceExtraIds` 同理(§3.2 扩容新增)—— 也是纯函数,也要留真的,才能验证
// "rpc.ts 确实把 r.extraIds 过了一遍 coerceExtraIds",而不是原样透传或者自己另拷一份。
vi.mock('./lsp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lsp')>()
  return {
    coerceGates: actual.coerceGates,
    coerceExtraIds: actual.coerceExtraIds,
    nodeDefinition: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeDefinition', args })
      return lspPositionRet
    },
    nodeReferences: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeReferences', args })
      return lspPositionRet
    },
    nodeHover: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeHover', args })
      return lspPositionRet
    },
    nodeSymbols: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeSymbols', args })
      return lspSymbolsRet
    },
    nodeLspStatus: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeLspStatus', args })
      return lspStatusRet
    },
    nodeLspDispose: async (serverId?: string): Promise<void> => {
      calls.push({ fn: 'nodeLspDispose', args: [serverId] })
    },
    nodeLspInstall: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeLspInstall', args })
      return lspInstallRet
    },
    nodeLspInstallStatus: (...args: unknown[]): unknown => {
      calls.push({ fn: 'nodeLspInstallStatus', args })
      return lspInstallStatusRet
    }
  }
})
/** 桩里 nodeLspInstall/nodeLspInstallStatus 下一次回什么。`null` 的含义见各自 case 的注释。 */
let lspInstallRet: unknown = null
let lspInstallStatusRet: unknown = null
/** 桩里 nodeDefinition/nodeReferences/nodeHover 下一次回什么(三条共用一个返回值槽位,
 *  因为每条用例只会摸其中一个 op)。`null` = "闸没过,或者这个后缀没有条目"。 */
let lspPositionRet: unknown = null
let lspSymbolsRet: unknown = null
let lspStatusRet: unknown = null
// 会话历史那三条(§5.6 / B4.5)。SDK 打桩的理由和 fs-core 一样:测的是**这一层放不放行**、
// 递下去的参数对不对。真 SDK 启动要摸 `~/.claude`(宿主的真实凭据目录),单测不该碰。
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  listSessions: rec('listSessions', [
    // 刻意多带两个字段(`title` / `cwd`)—— `sessionRow` 必须把它们**丢掉**:协议是收窄的,
    // 多带一格就等于让节点侧偷偷决定界面显示什么(NodeSessionRow 顶注)。
    { sessionId: 'a', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色', title: '别带我', cwd: '/w' },
    { sessionId: 'b', lastModified: 2 }
  ]),
  getSessionInfo: (...args: unknown[]): unknown => {
    calls.push({ fn: 'getSessionInfo', args })
    if (throws) throw throws
    return infoRet
  }
}))
/** `getSessionInfo` 下一次回什么。`undefined` = SDK 说「没有这个 id」(合法答案)。 */
let infoRet: unknown = { sessionId: 'a', lastModified: 3, summary: 'x', firstPrompt: 'x' }
// `countProjectSessions` 读的是**这个进程**的 `~/.claude/projects`(节点侧就是 VM 里的 home)。
// 桩掉它才验得到"传下去的 cwd 是规范化过的绝对路径";`SAFE_SESSION_ID` 必须给真的 ——
// `sessions.info` 拿它挡路径穿越。
// ⚠️ `transcriptDirFor` 也必须桩掉,而且理由比 count 那条硬:`sessions.transcript/delete/mtimes`
//    走的是**真实 fs**(readFileSync / unlinkSync / statSync),不桩的话这份测试会去读写这台
//    mac 上真的 `~/.claude/projects/`——delete 那几条更是会真的 unlink。这里把它整棵重定向到
//    本轮的临时目录,slug 算法照抄真的那份(不同 cwd 仍映射到不同目录,才验得到"用的是这个项目")。
// ⚠️ `claudeHomeDir` 同样必须桩掉:`ext.*` 的第二个只读根就是它(rpc.ts 的 extReadRoots)。
//    不桩的话那组用例会把这台机器上**真的** `~/.claude` 当成放行区 —— 既读了不该读的,
//    又让"越界用例"变成在一个根本不存在的目录上空跑。
// ⚠️ `claudeTmpDir` 的理由和 `claudeHomeDir` 一模一样,而且更急:它真实的答案是
//    `/tmp/claude-<uid>`,那个目录在**跑测试这台机器上通常真的存在**(里面躺着别的会话的
//    后台输出)。不桩的话这组用例会把它当靶子真读一遍,而"越界"那条又会变成在一个随机
//    内容的目录上空跑 —— 两头都是假的。
vi.mock('../../transcript-dir', async (orig) => ({
  ...(await orig<typeof import('../../transcript-dir')>()),
  claudeHomeDir: () => CHOME,
  claudeTmpDir: () => CTMP || null,
  countProjectSessions: rec('countProjectSessions', 231),
  transcriptDirFor: (cwd: string) => join(TDIR, cwd.replace(/[^a-zA-Z0-9]/g, '-')),
  // ⚠️ `notesDirFor` 必须**单独**顶一份:它在真模块里调的是同文件内的 `transcriptDirFor`,
  //    那次调用看不见上面这个 mock(模块内部引用不过 vi.mock 的代理)。不顶的话 `notes.dir`
  //    会拿真实 home 去算,测出来的是跑测试那台机器的 `~/.claude`,而不是这一轮的靶子。
  notesDirFor: (cwd: string) => join(NOTES_HOME, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
}))

const { handleNodeRpc, stopAllNodeWatches } = await import('./rpc')
const { __resetEngineInstalls } = await import('./engine-cli')

// ── 真实的沙箱根 ──────────────────────────────────────────────────────────────
// 必须 realpath:macOS 上 /tmp 本身就是 /private/tmp 的软链,不 realpath 的话
// `isWithinRoot` 会把自己的根判成越界,整份测试变成"全都拒了",什么也没验到。
let ROOT = ''
/** 沙箱根**之外**的一个目录。越界用例指向它。 */
let OUT = ''
/** `<ROOT>/proj` —— 一个正常的项目根。 */
let PROJ = ''
/** 假的 `~/.claude/projects`(会话记录躺的地方)—— 见上面 transcript-dir 那个 mock。 */
let TDIR = ''
/** 假的 `~/.claude` —— `ext.*` 的第二个只读根。**刻意放在沙箱根之外**,和真实部署一致
 *  (沙箱根是 `$HOME/selena-node/work`,而 harness 的数据目录在 `$HOME/.claude`)。 */
let CHOME = ''
/** `notesDirFor` 那个 mock 的根。和 CHOME 同一个值 —— 真实部署里记忆就躺在 `~/.claude` 下,
 *  而「它落在 `ext.*` 认的根里面」正是 `notes.dir` 只回路径、内容走 ext 的前提。 */
let NOTES_HOME = ''
/** 假的 `<os.tmpdir()>/claude-<uid>` —— `ext.*` 的第三个只读根(Bash 后台输出住这儿)。
 *  同样刻意放在沙箱根之外。 */
let CTMP = ''
/** 那条真会出现在工具卡上的路径:`<CTMP>/<slug>/<会话 id>/tasks/<handle>.output`。 */
let TASK_OUT_REL = ''

beforeEach(() => {
  calls.length = 0
  throws = null
  infoRet = { sessionId: 'a', lastModified: 3, summary: 'x', firstPrompt: 'x' }
  rewindRet = { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 }
  lspPositionRet = null
  lspSymbolsRet = null
  lspStatusRet = null
  lspInstallRet = null
  lspInstallStatusRet = null
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-rpc-')))
  ROOT = join(base, 'workspace')
  OUT = join(base, 'outside')
  PROJ = join(ROOT, 'proj')
  TDIR = join(base, 'transcripts')
  CHOME = join(base, 'claude-home')
  NOTES_HOME = CHOME
  CTMP = join(base, 'claude-501')
  TASK_OUT_REL = join('-w-proj', '74d0e045-6d90-4333-8a4f-905579c3ff31', 'tasks', 'b0ev4qof8.output')
  mkdirSync(PROJ, { recursive: true })
  mkdirSync(OUT, { recursive: true })
  mkdirSync(TDIR, { recursive: true })
  mkdirSync(join(CHOME, 'projects', '-w-proj', 'memory'), { recursive: true })
  mkdirSync(join(CTMP, TASK_OUT_REL, '..'), { recursive: true })
  writeFileSync(join(CTMP, TASK_OUT_REL), '后台任务的输出', 'utf8')
  writeFileSync(join(OUT, 'secret.txt'), '这个文件在沙箱外', 'utf8')
})
afterEach(() => {
  stopAllNodeWatches()
  if (ROOT) rmSync(join(ROOT, '..'), { recursive: true, force: true })
})

/** 跑一条 RPC。`cwdRoot` 默认就是这一轮的 ROOT。 */
const rpc = (req: Record<string, unknown>, cwdRoot = ROOT): ReturnType<typeof handleNodeRpc> =>
  handleNodeRpc(req, cwdRoot)
/** 找出某个 fs-core 函数的第一次调用。 */
const callTo = (fn: string): { fn: string; args: unknown[] } | undefined => calls.find((c) => c.fn === fn)

// ─────────────────────────────────────────────────────────────────────────────
// 1. 沙箱根
// ─────────────────────────────────────────────────────────────────────────────

describe('沙箱根 —— 越界的一律不办,而且一行 fs-core 都不调', () => {
  it('★ root 在沙箱外 ⇒ bad,且 listDirIn 根本没被调到', async () => {
    const res = await rpc({ op: 'fs.list', root: OUT, path: '' })
    expect(res.ok).toBe(false)
    // 关键不是"回了 false",是**没走下去**。走下去再靠 fs-core 自己挡,就等于把守卫
    // 交给了一个不知道沙箱根存在的模块。
    expect(calls).toEqual([])
  })

  it('★ 前缀相同但不是子目录的必须拒 —— `/w` 与 `/w-evil`', async () => {
    // 这条钉的是 isWithinRoot 用 `relative()` 而不是 `startsWith()`。换成 startsWith
    // 的那天,`<root>-evil` 会被判成"在根内",而它和根是两个毫不相干的目录。
    const evil = `${ROOT}-evil`
    mkdirSync(evil, { recursive: true })
    expect((await rpc({ op: 'fs.list', root: evil, path: '' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('★ root 是一条指到沙箱外的软链 ⇒ 拒(词法判断过了,realpath 之后必须再判一次)', async () => {
    const link = join(ROOT, 'escape')
    symlinkSync(OUT, link, 'dir')
    // 词法上 `<ROOT>/escape` 确实在根内 —— 只判到这一步就漏了。
    expect((await rpc({ op: 'fs.list', root: link, path: '' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('root 不存在 ⇒ 拒(对调用方就是"这个项目在这台机器上没有")', async () => {
    expect((await rpc({ op: 'fs.list', root: join(ROOT, '没有这个项目'), path: '' })).ok).toBe(false)
  })

  it('相对路径的 root ⇒ 拒 —— 相对于谁?节点的 cwd 不是任何人约定过的东西', async () => {
    expect((await rpc({ op: 'fs.list', root: 'proj', path: '' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('根内的正常项目 ⇒ 放行,而且递下去的 root 是 **realpath 过的绝对路径**', async () => {
    const res = await rpc({ op: 'fs.list', root: PROJ, path: 'src' })
    expect(res.ok).toBe(true)
    // fs-core 的 safeResolve 要求 root 已经 realpath 过 —— 少了这一步,项目根本身是软链时
    // 它算出来的"在不在项目内"会和这里算的不是一回事。
    expect(callTo('listDirIn')?.args).toEqual([PROJ, 'src'])
  })

  it('沙箱根本身当项目根也放行(等于根算在内)', async () => {
    expect((await rpc({ op: 'fs.list', root: ROOT, path: '' })).ok).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. 绝对路径:项目文件那几个 op 一律拒
// ─────────────────────────────────────────────────────────────────────────────

describe('★ 项目内路径必须是相对的 —— 绝对路径在这一侧关死', () => {
  // 为什么单独一节:fs-core 的 readFileIn 见到绝对路径会转 `resolveExternalFile`,
  // 那条路**不认 cwdRoot**。所以哪怕根内、哪怕看起来人畜无害,只要是绝对路径就必须在
  // 进 fs-core 之前拦下。已知代价(顶注写了):VM 里 `~/.claude/…` 这类文件在编辑器里打不开。
  const ABS_OPS: Array<[string, (p: string) => Record<string, unknown>]> = [
    ['fs.list', (p) => ({ op: 'fs.list', path: p })],
    ['fs.read', (p) => ({ op: 'fs.read', path: p })],
    ['fs.write', (p) => ({ op: 'fs.write', path: p, content: 'x', expectMtime: 0 })],
    ['fs.create', (p) => ({ op: 'fs.create', path: p, isDir: false })],
    ['fs.trash', (p) => ({ op: 'fs.trash', path: p })],
    ['fs.image', (p) => ({ op: 'fs.image', path: p })]
  ]

  for (const [op, make] of ABS_OPS) {
    it(`${op}:沙箱**外**的绝对路径 ⇒ 拒`, async () => {
      const res = await rpc({ root: PROJ, ...make(join(OUT, 'secret.txt')) })
      expect(res.ok).toBe(false)
      expect(calls).toEqual([])
    })

    it(`${op}:沙箱**内**的绝对路径**也**拒 —— 判据是"绝不绝对",不是"越不越界"`, async () => {
      // 这一条比上一条重要:放宽成"根内的绝对路径可以"的那天,判定就从这一层
      // (认识 cwdRoot)搬去了 fs-core(不认识 cwdRoot),而搬家过程没有任何报错。
      const res = await rpc({ root: PROJ, ...make(join(PROJ, 'a.ts')) })
      expect(res.ok).toBe(false)
      expect(calls).toEqual([])
    })
  }

  it('rename / copy 的**两个**路径都要判,不能只判第一个', async () => {
    expect((await rpc({ op: 'fs.rename', root: PROJ, from: 'a.ts', to: join(OUT, 'b.ts') })).ok).toBe(false)
    expect((await rpc({ op: 'fs.rename', root: PROJ, from: join(OUT, 'a.ts'), to: 'b.ts' })).ok).toBe(false)
    expect((await rpc({ op: 'fs.copy', root: PROJ, from: 'a.ts', toDir: join(OUT, 'd') })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('相对路径原样递下去(含 `..` —— 第二道闸在 fs-core 的 safeResolve,不在这里重写一遍)', async () => {
    // 刻意不在这一层判 `..`:判两遍 = 两份实现,而两份分叉的表现是「同一个项目本机看到的树
    // 和 VM 里的不一样」,且没有任何报错(顶注第 3 条)。
    const res = await rpc({ op: 'fs.read', root: PROJ, path: '../../etc/passwd' })
    expect(res.ok).toBe(true) // 这一层放行 —— 但递下去的是原样的相对路径
    expect(callTo('readFileIn')?.args).toEqual([PROJ, '../../etc/passwd'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. coerce:形状不对就拒,不补默认值
// ─────────────────────────────────────────────────────────────────────────────

describe('入站 UNTRUSTED —— 缺字段/类型不对一律拒,**不补默认值**', () => {
  it('不是对象 / 没有 op', async () => {
    expect((await rpc(null as unknown as Record<string, unknown>)).ok).toBe(false)
    expect((await rpc('fs.list' as unknown as Record<string, unknown>)).ok).toBe(false)
    expect((await rpc({})).ok).toBe(false)
  })

  it('不认识的 op ⇒ 拒,**并把 op 名说出来**(旧节点 + 新控制面就是这么现形的)', async () => {
    const res = await rpc({ op: 'fs.quantum' })
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.reason).toContain('fs.quantum')
  })

  it('★ 缺 root ⇒ 拒,而不是当成"对沙箱根干这件事"', async () => {
    // 这是 `fs.trash` 上最贵的一次猜:补一个空 root 等于把整个卷扔进回收站。
    expect((await rpc({ op: 'fs.trash', path: 'a.ts' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('fs.write 缺 content / expectMtime ⇒ 拒(补空串 = 一次静默清空文件)', async () => {
    expect((await rpc({ op: 'fs.write', root: PROJ, path: 'a.ts', expectMtime: 0 })).ok).toBe(false)
    expect((await rpc({ op: 'fs.write', root: PROJ, path: 'a.ts', content: 'x' })).ok).toBe(false)
    // expectMtime 是**冲突检测**的全部依据:补一个 0 等于宣布"我看过最新版了",
    // 于是别人在 VM 里的改动被无声盖掉。
    expect((await rpc({ op: 'fs.write', root: PROJ, path: 'a.ts', content: 'x', expectMtime: '0' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('fs.create 的 isDir 必须是布尔 —— 不是"truthy 就当目录"', async () => {
    expect((await rpc({ op: 'fs.create', root: PROJ, path: 'a', isDir: 'true' })).ok).toBe(false)
    expect((await rpc({ op: 'fs.create', root: PROJ, path: 'a', isDir: false })).ok).toBe(true)
    expect(callTo('createEntryIn')?.args).toEqual([PROJ, 'a', false])
  })

  it('fs.search 的 flags:三个布尔缺一个就整条判废', async () => {
    const q = { op: 'fs.search', root: PROJ, query: 'x' }
    expect((await rpc({ ...q, flags: { caseSensitive: true, wholeWord: false } })).ok).toBe(false)
    expect((await rpc({ ...q, flags: { caseSensitive: 1, wholeWord: false, regex: false } })).ok).toBe(false)
    // 少一个 regory 的后果不是"少个选项":它会让一条本该按正则跑的搜索按字面跑,
    // 而返回的 0 命中和"真的没有"长得一模一样。
    expect(calls).toEqual([])
  })

  it('fs.search 的 flags.dir 可选,但给了就必须是字符串', async () => {
    const flags = { caseSensitive: false, wholeWord: false, regex: false }
    expect((await rpc({ op: 'fs.search', root: PROJ, query: 'x', flags })).ok).toBe(true)
    expect((await rpc({ op: 'fs.search', root: PROJ, query: 'x', flags: { ...flags, dir: 3 } })).ok).toBe(false)
    expect(callTo('searchIn')?.args).toEqual([PROJ, 'x', flags])
  })

  it('fs.search 的 flags.files 可选,但给了就必须是一列字符串', async () => {
    const flags = { caseSensitive: false, wholeWord: false, regex: false }
    const q = { op: 'fs.search', root: PROJ, query: 'x' }
    for (const files of ['a.ts', ['a.ts', 3], null]) {
      expect((await rpc({ ...q, flags: { ...flags, files } })).ok).toBe(false)
    }
    expect(calls).toEqual([])
    expect((await rpc({ ...q, flags: { ...flags, files: ['a.ts'] } })).ok).toBe(true)
    expect(callTo('searchIn')?.args).toEqual([PROJ, 'x', { ...flags, files: ['a.ts'] }])
  })

  it('fs.findFiles 的 limit 必须是有限数 —— NaN/Infinity 也拒', async () => {
    const q = { op: 'fs.findFiles', root: PROJ, query: 'a' }
    expect((await rpc({ ...q, limit: 'many' })).ok).toBe(false)
    expect((await rpc({ ...q, limit: Number.POSITIVE_INFINITY })).ok).toBe(false)
    expect((await rpc({ ...q, limit: 50 })).ok).toBe(true)
    expect(callTo('findFilesIn')?.args).toEqual([PROJ, 'a', 50])
  })

  it('★ fs-core 抛了 ⇒ 回 bad 并**把原话带上**,不是让 http 层回 500', async () => {
    // 500 在控制面那侧和"这台机器炸了 / 隧道断了"分不开,而这两种的下一步完全不同。
    throws = new Error('EACCES: permission denied')
    const res = await rpc({ op: 'fs.list', root: PROJ, path: '' })
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.reason).toContain('EACCES')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. 转调:这一层一行业务逻辑都不许有
// ─────────────────────────────────────────────────────────────────────────────

describe('转调的是 fs-core 里那个函数本身', () => {
  it('★ fs.trash 走 trashIntoDir(它把东西移进 <root>/.selena-trash/),不是 unlink', async () => {
    // 远端删除**不可撤销**这件事,是这条 RPC 唯一能出的大事故。判据放在这里:
    // 一旦有人图省事把它改成 rm,这条会红。
    expect((await rpc({ op: 'fs.trash', root: PROJ, path: 'a.ts' })).ok).toBe(true)
    expect(calls.map((c) => c.fn)).toEqual(['trashIntoDir'])
    expect(callTo('trashIntoDir')?.args).toEqual([PROJ, 'a.ts'])
  })

  it('fs.listAll → indexFiles;fs.image → readImageIn;fs.copy → copyEntryIn', async () => {
    await rpc({ op: 'fs.listAll', root: PROJ })
    await rpc({ op: 'fs.image', root: PROJ, path: 'a.png' })
    await rpc({ op: 'fs.copy', root: PROJ, from: 'a.ts', toDir: 'sub' })
    expect(calls.map((c) => c.fn)).toEqual(['indexFiles', 'readImageIn', 'copyEntryIn'])
    expect(callTo('copyEntryIn')?.args).toEqual([PROJ, 'a.ts', 'sub'])
  })

  it('git.sequencer → readSequencer,gitDir 必须绝对且在根内', async () => {
    expect((await rpc({ op: 'git.sequencer', gitDir: join(OUT, '.git') })).ok).toBe(false)
    expect((await rpc({ op: 'git.sequencer', gitDir: '.git' })).ok).toBe(false) // 相对 ⇒ 拒
    expect(await rpc({ op: 'git.sequencer', gitDir: join(PROJ, '.git') })).toEqual({
      ok: true,
      value: { kind: 'none' }
    })
    expect(callTo('readSequencer')?.args).toEqual([join(PROJ, '.git')])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. git.run
// ─────────────────────────────────────────────────────────────────────────────

describe('git.run', () => {
  it('★ cwd 在沙箱外 ⇒ 一个进程都不起', async () => {
    const res = await rpc({ op: 'git.run', cwd: OUT, argv: ['status'], timeoutMs: 5000, maxBuffer: 1024 })
    expect(res.ok).toBe(false)
  })

  it('cwd 必须是绝对路径', async () => {
    expect((await rpc({ op: 'git.run', cwd: 'proj', argv: ['status'], timeoutMs: 5000, maxBuffer: 1024 })).ok).toBe(
      false
    )
  })

  it('argv 里混进一个非字符串 ⇒ 整条判废(过滤掉它 = 悄悄跑了另一条命令)', async () => {
    const res = await rpc({ op: 'git.run', cwd: PROJ, argv: ['log', 3, '--oneline'], timeoutMs: 5000, maxBuffer: 1024 })
    expect(res.ok).toBe(false)
  })

  it('env 里有一个值不是字符串 ⇒ 整条判废,不是丢掉那一格', async () => {
    // 丢掉那一格的后果:`GIT_SEQUENCE_EDITOR` 某天悄悄失效,于是一次交互式 rebase
    // 打开了 VM 里的 vi 并永远挂在那儿。
    const base = { op: 'git.run', cwd: PROJ, argv: ['--version'], timeoutMs: 5000, maxBuffer: 1024 }
    expect((await rpc({ ...base, env: { A: 'x', B: 3 } })).ok).toBe(false)
    expect((await rpc({ ...base, env: ['A=x'] })).ok).toBe(false)
  })

  it('stdin 给了但不是字符串 ⇒ 拒,而且报的是它自己那句(不能混进"路径越界")', async () => {
    const res = await rpc({
      op: 'git.run',
      cwd: PROJ,
      argv: ['--version'],
      timeoutMs: 5000,
      maxBuffer: 1024,
      stdin: 42
    })
    expect(res.ok).toBe(false)
    expect(res.ok === false && res.reason).toContain('stdin')
  })

  it('★ 真跑一条:六个字段一个不少,判据和控制面 runOnce 说同一句话', async () => {
    const res = await rpc({ op: 'git.run', cwd: PROJ, argv: ['--version'], timeoutMs: 30_000, maxBuffer: 1 << 20 })
    expect(res.ok).toBe(true)
    const v = res.ok === true ? (res.value as Record<string, unknown>) : {}
    expect(v.code).toBe(0)
    expect(String(v.stdout)).toContain('git version')
    expect(v.signal).toBeNull()
    // 这两个 false 是**有内容的断言**:控制面靠它们区分"命令失败了"和"我没等到"。
    expect(v.timedOut).toBe(false)
    expect(v.bufferOverflow).toBe(false)
  })

  it('★ 给不读 stdin 的命令灌一大坨输入 ⇒ EPIPE 不许打死进程(真机上它死过)', async () => {
    // 真机复现:colima VM(Linux + node 22)上第一条 `git --version` 就把整个节点打死了 ——
    // git 不读 stdin、先退出关掉管道,我们的 `child.stdin.end()` 撞 EPIPE,而 stdin 是个
    // Socket,没有 'error' 监听 = Unhandled 'error' event ⇒ 进程当场退出。此后控制面每一次
    // fs/git 都是 ECONNREFUSED,界面表现为「文件树一片空白」,不弹任何错。
    //
    // 上面那条「真跑一条」在 mac 上一直绿,是因为它只灌了空串、竞态没赢。这里灌 1MB:
    // 远超管道缓冲(Linux 64KB / macOS 更小),git 一个字节都不读 ⇒ **两个平台上都必然** EPIPE。
    // ⚠️ 断言必须**自己**盯住 uncaughtException:vitest 装了自己的兜底,漏掉这道闸时它只在
    //    报告末尾附一句 Unhandled Errors,用例照样绿(变异实测,只有退出码是 1)。真机上没有
    //    vitest 兜着 —— 那里就是整个节点进程直接没了。
    const seen: NodeJS.ErrnoException[] = []
    const onUncaught = (e: Error): void => void seen.push(e)
    process.on('uncaughtException', onUncaught)
    try {
      const res = await rpc({
        op: 'git.run',
        cwd: PROJ,
        argv: ['--version'],
        timeoutMs: 30_000,
        maxBuffer: 1 << 20,
        stdin: 'x'.repeat(1 << 20)
      })
      await new Promise((done) => setTimeout(done, 150)) // EPIPE 是下一个 tick 才冒出来的
      expect(seen.map((e) => e.code)).not.toContain('EPIPE')
      expect(res.ok).toBe(true)
      const v = res.ok === true ? (res.value as Record<string, unknown>) : {}
      expect(String(v.stdout)).toContain('git version')
      expect(v.timedOut).toBe(false)
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('★ 命令自己失败 ⇒ 仍是 ok:true(RPC 成功了),code 非 0 —— 两层不能混', async () => {
    // 混掉的后果:一条 `git rev-parse` 在非仓库里正常失败(控制面据此判"这不是仓库"),
    // 却被报成"节点拒了这条 RPC",于是界面显示的是"读不到"。
    const res = await rpc({
      op: 'git.run',
      cwd: PROJ,
      argv: ['rev-parse', '--absolute-git-dir'],
      timeoutMs: 30_000,
      maxBuffer: 1 << 20
    })
    expect(res.ok).toBe(true)
    const v = res.ok === true ? (res.value as Record<string, unknown>) : {}
    expect(v.code).not.toBe(0)
    expect(String(v.stderr).length).toBeGreaterThan(0)
    expect(v.timedOut).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. raw.*(走真实 fs)
// ─────────────────────────────────────────────────────────────────────────────

describe('raw.* —— git 那些绕过 run() 直接摸盘的地方', () => {
  it('全部要求绝对路径 + 在根内', async () => {
    for (const op of ['raw.read', 'raw.unlink', 'raw.readdir', 'raw.stat']) {
      expect((await rpc({ op, path: join(OUT, 'secret.txt') })).ok).toBe(false)
      expect((await rpc({ op, path: 'relative.txt' })).ok).toBe(false)
    }
    expect((await rpc({ op: 'raw.write', path: join(OUT, 'x'), content: 'x' })).ok).toBe(false)
    expect((await rpc({ op: 'raw.mkdtemp', prefix: join(OUT, 'tmp-') })).ok).toBe(false)
  })

  it('★ 「读不到」和「不办」是两回事:文件不存在 ⇒ ok:true + null,越界 ⇒ ok:false', async () => {
    // 控制面对这两种的反应不同:前者是正常路径(比如 .git/MERGE_MSG 本来就没有),
    // 后者要落日志。合成一种的话,一次真正的越界会被当成"哦,那个文件不存在"。
    expect(await rpc({ op: 'raw.read', path: join(PROJ, '没有这个') })).toEqual({ ok: true, value: null })
    expect((await rpc({ op: 'raw.read', path: join(OUT, 'secret.txt') })).ok).toBe(false)
  })

  it('raw.write / raw.read 一个来回', async () => {
    const p = join(PROJ, 'MERGE_MSG')
    expect(await rpc({ op: 'raw.write', path: p, content: '合并信息' })).toEqual({ ok: true, value: { ok: true } })
    expect(await rpc({ op: 'raw.read', path: p })).toEqual({ ok: true, value: '合并信息' })
  })

  it('raw.write 的 mode 给了就必须是数(给了别的 ⇒ 拒,而不是忽略它按默认权限写)', async () => {
    const p = join(PROJ, 'hook')
    expect((await rpc({ op: 'raw.write', path: p, content: '#!/bin/sh', mode: '0755' })).ok).toBe(false)
    expect((await rpc({ op: 'raw.write', path: p, content: '#!/bin/sh', mode: 0o755 })).ok).toBe(true)
    // hasHook 远程走的就是这个位(§8.2 的判据),写不上去的话钩子会被当成"不存在"。
    const st = await rpc({ op: 'raw.stat', path: p })
    expect(st.ok === true && (st.value as Record<string, unknown>).executable).toBe(true)
  })

  it('raw.write 写不动(路径是个目录)⇒ ok:true + {ok:false},不是 bad', async () => {
    expect(await rpc({ op: 'raw.write', path: PROJ, content: 'x' })).toEqual({ ok: true, value: { ok: false } })
  })

  it('raw.stat 的不存在:exists:false 的整帧,不是抛', async () => {
    expect(await rpc({ op: 'raw.stat', path: join(PROJ, '没有') })).toEqual({
      ok: true,
      value: { exists: false, file: false, dir: false, size: 0, mtimeMs: 0, executable: false }
    })
  })

  it('raw.unlink 删不存在的 ⇒ {ok:false};删得掉的 ⇒ {ok:true}', async () => {
    expect(await rpc({ op: 'raw.unlink', path: join(PROJ, '没有') })).toEqual({ ok: true, value: { ok: false } })
    const p = join(PROJ, 'x.lock')
    writeFileSync(p, '', 'utf8')
    expect(await rpc({ op: 'raw.unlink', path: p })).toEqual({ ok: true, value: { ok: true } })
  })

  it('raw.readdir 列得到 / 列不到(不是目录 ⇒ null)', async () => {
    writeFileSync(join(PROJ, 'a.ts'), '', 'utf8')
    const res = await rpc({ op: 'raw.readdir', path: PROJ })
    expect(res.ok === true && (res.value as string[])).toContain('a.ts')
    expect(await rpc({ op: 'raw.readdir', path: join(PROJ, 'a.ts') })).toEqual({ ok: true, value: null })
  })

  it('raw.mkdtemp 造出来的目录仍在根内', async () => {
    const res = await rpc({ op: 'raw.mkdtemp', prefix: join(PROJ, 'seq-') })
    expect(res.ok).toBe(true)
    const made = res.ok === true ? String(res.value) : ''
    expect(made.startsWith(join(PROJ, 'seq-'))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6b. ext.* —— 沙箱根**之外**唯一的一组口子,而且只读
// ─────────────────────────────────────────────────────────────────────────────
//
// 这一组存在的理由:harness 按项目写的那批文件(会话记录、计划、**记忆**)住在
// `~/.claude/` 下,而沙箱根是 `$HOME/selena-node/work`。原来的表现是一句很贵的误导 ——
// 文件好端端躺在 VM 里,Selena 说「这个路径在本项目里不存在」。
//
// 要钉死的是「多出来的面有多大」,而破掉其中任何一条都**不会有报错**:
//   · 面只到那两个根为止(越界的一行 fs-core 都不调);
//   · 递给 fs-core 的是 **(root, rel) 两段式** —— 写成 `readFileIn('', abs)` 的话会走
//     `resolveExternalFile`,那条不认任何根,软链逃逸当场成立而这里照样"读到了";
//   · **没有写方法**。只读是结构性的,不是靠"记得别加"。
describe('★ ext.* —— 沙箱根之外的只读通道,面只到声明的那两个根为止', () => {
  /** 真实部署里那个读不到的文件:`~/.claude/projects/<slug>/memory/xxx.md`。 */
  const memFile = (): string => join(CHOME, 'projects', '-w-proj', 'memory', '记忆.md')

  it('★ 沙箱根之外、但在 harness 数据目录内 ⇒ 放行,且递下去的是 (root, rel) 两段式', async () => {
    const res = await rpc({ op: 'ext.read', path: memFile() })
    expect(res.ok).toBe(true)
    // ⚠️ 这一条不是在测"参数长什么样"——它是软链那道闸的**唯一**可观测证据:两段式才会
    //    走到 fs-core 的 `safeResolve`(realpath + 前缀)。第二格是相对路径,不是绝对的。
    expect(callTo('readFileIn')?.args).toEqual([CHOME, join('projects', '-w-proj', 'memory', '记忆.md')])
  })

  it('★ 两个根都不沾 ⇒ bad,而且一行 fs-core 都没调', async () => {
    for (const op of ['ext.list', 'ext.read', 'ext.image']) {
      calls.length = 0
      expect((await rpc({ op, path: join(OUT, 'secret.txt') })).ok).toBe(false)
      expect(calls).toEqual([])
    }
  })

  it('沙箱根本身也是放行的根之一 —— 控制面那侧的回退分支因此只有一条路', async () => {
    const res = await rpc({ op: 'ext.read', path: join(PROJ, 'a.ts') })
    expect(res.ok).toBe(true)
    expect(callTo('readFileIn')?.args).toEqual([ROOT, join('proj', 'a.ts')])
  })

  it('相对路径一律拒 —— 没有根就没有"根内"可言', async () => {
    expect((await rpc({ op: 'ext.read', path: 'memory/记忆.md' })).ok).toBe(false)
    expect((await rpc({ op: 'ext.read', path: 123 })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('`..` 爬出去的照样拒(词法上就爬不出来)', async () => {
    expect((await rpc({ op: 'ext.read', path: join(CHOME, '..', 'outside', 'secret.txt') })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('ext.list / ext.image 转调的是 fs-core 里那两个函数本身', async () => {
    expect((await rpc({ op: 'ext.list', path: join(CHOME, 'projects') })).ok).toBe(true)
    expect(callTo('listDirIn')?.args).toEqual([CHOME, 'projects'])
    calls.length = 0
    expect((await rpc({ op: 'ext.image', path: join(CHOME, 'a.png') })).ok).toBe(true)
    expect(callTo('readImageIn')?.args).toEqual([CHOME, 'a.png'])
  })

  it('★ 写方法压根不存在 —— 认不出的 op 走跨版本协议那句,而不是悄悄办了', async () => {
    for (const op of ['ext.write', 'ext.trash', 'ext.create']) {
      const res = await rpc({ op, path: memFile(), content: 'x' })
      expect(res).toEqual({ ok: false, reason: `不认识的 op:${op}` })
    }
    expect(calls).toEqual([])
  })

  // ── 第三个根:CLI 的临时目录(2026-10-22)──────────────────────────────────
  //
  // 真实症状:Bash 后台任务的输出落在 `<os.tmpdir()>/claude-<uid>/<slug>/<会话 id>/tasks/
  // <handle>.output`,那条绝对路径原样画在工具卡上(「Read b0ev4qof8.output」)让人去点,
  // 点下去得到「这个路径在本项目里不存在」—— 文件却好端端在节点上。
  //
  // 要钉的仍是「面有多大」,外加一条新的:**根和入参必须是同一种形式**(realpath)。
  it('★ tasks/<handle>.output 放行,递下去的还是 (root, rel) 两段式', async () => {
    const res = await rpc({ op: 'ext.read', path: join(CTMP, TASK_OUT_REL) })
    expect(res.ok).toBe(true)
    expect(callTo('readFileIn')?.args).toEqual([CTMP, TASK_OUT_REL])
  })

  it('★ 开的是这个目录,不是整个 tmpdir —— 它的兄弟目录照拒', async () => {
    // `claude-501x` 这种前缀粘连的名字单独钉一条:`startsWith(root)` 写法会把它判成根内。
    for (const p of [join(OUT, 'secret.txt'), `${CTMP}x/a.output`, join(CTMP, '..', 'secret.txt')]) {
      calls.length = 0
      expect((await rpc({ op: 'ext.read', path: p })).ok).toBe(false)
      expect(calls).toEqual([])
    }
  })

  it('★ 软链进来的路径按 realpath 判 —— 根那侧也 realpath 过,两头必须对得上', async () => {
    // mac 上这是**日常**形态(`/tmp` → `/private/tmp`、`os.tmpdir()` → `/private/var/…`)。
    // 少了任一侧的归一,表现都是"放行了却读不到",而且不报错。这里用软链在 Linux 上造出
    // 同一个局面。
    const via = join(ROOT, '..', 'tmp-link')
    symlinkSync(CTMP, via)
    const res = await rpc({ op: 'ext.read', path: join(via, TASK_OUT_REL) })
    expect(res.ok).toBe(true)
    expect(callTo('readFileIn')?.args).toEqual([CTMP, TASK_OUT_REL])
  })

  it('★ 根**自己**是软链也得对得上 —— mac 的 `os.tmpdir()` 就是这种(`/var/folders/…`)', async () => {
    // 和上一条是同一件事的另一半:上一条钉入参那侧,这一条钉根那侧。两条都在,去掉任一侧的
    // 归一才会红 —— 只有一条的话,在 Linux(`/tmp` 不是软链)上两种写法读数一样,测了等于没测。
    const via = join(ROOT, '..', 'tmpdir-link')
    symlinkSync(CTMP, via)
    const real = CTMP
    CTMP = via // ⇒ claudeTmpDir() 回的是一条软链路径
    const res = await rpc({ op: 'ext.read', path: join(real, TASK_OUT_REL) })
    expect(res.ok).toBe(true)
    expect(callTo('readFileIn')?.args).toEqual([real, TASK_OUT_REL])
  })

  it('★ 根内的软链指到根外 ⇒ 拒(入参 realpath 只会让面更窄)', async () => {
    symlinkSync(join(OUT, 'secret.txt'), join(CTMP, 'escape.output'))
    expect((await rpc({ op: 'ext.read', path: join(CTMP, 'escape.output') })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('★ ext.roots 把这组根原样说出来 —— 控制面据此判「这条路径归哪台机器读」', async () => {
    // ⚠️ 和 `ext.read` 用的**必须是同一组根**(同一个 `extReadRoots` 调用)。各算一份的表现是
    //    控制面判给了这台、这台又不肯读 —— 一句谁也解释不了的「读不到」。
    const res = await rpc({ op: 'ext.roots' })
    expect(res).toEqual({ ok: true, value: [ROOT, CHOME, CTMP] })
    expect(calls).toEqual([]) // 它不碰 fs-core
  })

  it('ext.roots 无入参 —— 控制面报什么 path 都影响不了这组根', async () => {
    const withPath = await rpc({ op: 'ext.roots', path: join(OUT, 'secret.txt'), root: OUT })
    expect(withPath).toEqual({ ok: true, value: [ROOT, CHOME, CTMP] })
  })

  it('★ 没有 getuid 的平台(claudeTmpDir 回 null)⇒ 这一档不存在,另两个根照常', async () => {
    const real = join(CTMP, TASK_OUT_REL)
    CTMP = '' // mock 里写的是 `CTMP || null`
    expect((await rpc({ op: 'ext.read', path: real })).ok).toBe(false)
    expect(calls).toEqual([])
    expect((await rpc({ op: 'ext.read', path: memFile() })).ok).toBe(true) // 第二个根没被 filter 连累
  })
})

describe('notes.dir —— 「记忆在哪」只回路径,不回内容', () => {
  /** PROJ 的真实 slug 算出来的那条路径(上面 ext.* 那组用的 `-w-proj` 是手写靶子,两回事)。 */
  const memDir = (): string => join(NOTES_HOME, 'projects', PROJ.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')

  it('★「没有这回事」和「还没写过」是两句话:目录不在 ⇒ dir 照给、exists false', async () => {
    const res = await rpc({ op: 'notes.dir', cwd: PROJ })
    expect(res).toEqual({ ok: true, value: { dir: memDir(), exists: false } })
  })

  it('目录在了 ⇒ exists true', async () => {
    mkdirSync(memDir(), { recursive: true })
    const res = await rpc({ op: 'notes.dir', cwd: PROJ })
    expect(res).toEqual({ ok: true, value: { dir: memDir(), exists: true } })
  })

  it('★ 闸是 cwd 落在沙箱根内 —— 外面的项目目录一律拒(同 sessions.* 那一族)', async () => {
    expect((await rpc({ op: 'notes.dir', cwd: OUT })).ok).toBe(false)
    expect((await rpc({ op: 'notes.dir', cwd: '相对路径' })).ok).toBe(false)
    expect((await rpc({ op: 'notes.dir', cwd: 123 })).ok).toBe(false)
  })

  it('★ 它只说位置,一行内容都不读 —— fs-core 一次都没被调到', async () => {
    await rpc({ op: 'notes.dir', cwd: PROJ })
    expect(calls).toEqual([])
  })

  it('★ 那个目录必须落在 ext.* 认的根里面,否则这条 op 指出来的地方自己读不了', async () => {
    mkdirSync(memDir(), { recursive: true })
    const dir = (await rpc({ op: 'notes.dir', cwd: PROJ })) as { ok: true; value: { dir: string } }
    // 拿它回的路径原样去 ext.list —— 这正是控制面 notes-ipc 的下一步。
    expect((await rpc({ op: 'ext.list', path: dir.value.dir })).ok).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 7. watch:租约 + 上限 + 诚实的 watching 位
// ─────────────────────────────────────────────────────────────────────────────

describe('fs.watch / poll / unwatch', () => {
  const tick = async (op: string, root: string): Promise<Record<string, unknown>> => {
    const res = await rpc({ op, root })
    return res.ok === true ? (res.value as Record<string, unknown>) : {}
  }

  it('watch 起得来 ⇒ watching:true,两个计数器从 0 开始', async () => {
    expect(await tick('fs.watch', PROJ)).toEqual({ fs: 0, git: 0, watching: true })
  })

  it('重复 watch 同一个根 ⇒ 续租,不是再挂一个 watcher(计数器不会被清回 0)', async () => {
    await tick('fs.watch', PROJ)
    expect(await tick('fs.watch', PROJ)).toEqual({ fs: 0, git: 0, watching: true })
  })

  it('★ 没 watch 过就 poll ⇒ 顺手挂上,而不是永远回 0', async () => {
    // 租约过期后控制面还在问,就是这条路径。回一个恒 0 的 tick 的话,文件树会静止,
    // 而界面上没有任何提示。
    expect(await tick('fs.poll', PROJ)).toEqual({ fs: 0, git: 0, watching: true })
  })

  it('★ 到了 16 个根的上限 ⇒ watching:false,**说出来**而不是静默丢弃', async () => {
    // 控制面见到 watching:false 会停掉轮询并提示「要手点 ↻」。静默丢弃的话,
    // 第 17 个项目的文件树是死的,而它看起来和"没人改文件"一模一样。
    for (let i = 0; i < 16; i++) {
      const d = join(ROOT, `p${i}`)
      mkdirSync(d, { recursive: true })
      expect((await tick('fs.watch', d)).watching).toBe(true)
    }
    const extra = join(ROOT, 'p16')
    mkdirSync(extra, { recursive: true })
    expect(await tick('fs.watch', extra)).toEqual({ fs: 0, git: 0, watching: false })
  })

  it('unwatch 幂等:没在看的根也回 ok(收摊不该报错)', async () => {
    expect(await rpc({ op: 'fs.unwatch', root: PROJ })).toEqual({ ok: true, value: { ok: true } })
    await tick('fs.watch', PROJ)
    expect(await rpc({ op: 'fs.unwatch', root: PROJ })).toEqual({ ok: true, value: { ok: true } })
    // 收摊时把 ⌘P 的索引也作废 —— 否则下次 watch 上来读到的是一份过期的文件名表。
    expect(calls.some((c) => c.fn === 'invalidateFileIndex')).toBe(true)
  })

  it('watch 的三条也吃沙箱闸', async () => {
    for (const op of ['fs.watch', 'fs.poll', 'fs.unwatch']) {
      expect((await rpc({ op, root: OUT })).ok).toBe(false)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 8. sessions.*(§5.6 / B4.5)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这三条和 fs.* 的区别:它们的回包会直接变成**侧栏里那份历史列表**。破掉的表现是
// 「这个项目暂无历史对话」—— 一句和"真没聊过"完全同形的假话。

describe('sessions.* —— 会话历史也吃同一道沙箱闸', () => {
  it('三条都吃沙箱闸,而且一行都不往下调', async () => {
    for (const req of [
      { op: 'sessions.list', cwd: OUT, limit: 30 },
      { op: 'sessions.info', cwd: OUT, sessionId: 'a' },
      { op: 'sessions.count', cwd: OUT }
    ]) {
      expect((await rpc(req)).ok).toBe(false)
    }
    expect(calls).toEqual([])
  })

  it('cwd 必须是绝对路径(相对的拒 —— 相对于节点的 cwd 是没人约定过的东西)', async () => {
    expect((await rpc({ op: 'sessions.count', cwd: 'proj' })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('sessions.list 放行:递下去的是 realpath 过的绝对 cwd,回包只剩协议里那四格', async () => {
    const res = await rpc({ op: 'sessions.list', cwd: PROJ, limit: 30 })
    expect(callTo('listSessions')?.args).toEqual([{ dir: PROJ, limit: 30 }])
    // ★ `title` / `cwd` 必须没了。带上去的话,重命名覆盖层(宿主的 sidecar)会和节点回的
    //   标题打架,表现是「改了名字过一会儿又变回去」。
    expect(res.ok === true && res.value).toEqual([
      { sessionId: 'a', lastModified: 3, summary: '改配色', firstPrompt: '帮我改配色' },
      { sessionId: 'b', lastModified: 2 }
    ])
  })

  it('★ limit 是 UNTRUSTED:上限截到 500 —— 不截的话一个 1e9 会让节点去 parse 整棵树', async () => {
    await rpc({ op: 'sessions.list', cwd: PROJ, limit: 1e9 })
    expect(callTo('listSessions')?.args).toEqual([{ dir: PROJ, limit: 500 }])
  })

  it('limit 形状不对 / ≤0 ⇒ 拒,不是"按默认值来一份"', async () => {
    // 补默认值的后果:调用方明明问的是"给我 5 条",拿到的是 30 条或 0 条,而它没法知道。
    for (const limit of ['30', 0, -1, null, undefined, Number.NaN]) {
      expect((await rpc({ op: 'sessions.list', cwd: PROJ, limit })).ok).toBe(false)
    }
    expect(calls).toEqual([])
  })

  it('sessions.list 小数 limit 向下取整(SDK 那侧 slice 一个 2.7 是没定义的事)', async () => {
    await rpc({ op: 'sessions.list', cwd: PROJ, limit: 2.7 })
    expect(callTo('listSessions')?.args).toEqual([{ dir: PROJ, limit: 2 }])
  })

  it('sessions.info:id 必须是安全形状 —— 它要拼进文件名', async () => {
    for (const sessionId of ['../../etc/passwd', 'a/b', '', 'a..b', 42, null]) {
      expect((await rpc({ op: 'sessions.info', cwd: PROJ, sessionId })).ok).toBe(false)
    }
    expect(calls).toEqual([])
  })

  it('sessions.info 放行 ⇒ 同样只剩四格', async () => {
    const res = await rpc({ op: 'sessions.info', cwd: PROJ, sessionId: 'a-1_2.3' })
    expect(callTo('getSessionInfo')?.args).toEqual(['a-1_2.3', { dir: PROJ }])
    expect(res.ok === true && res.value).toEqual({ sessionId: 'a', lastModified: 3, summary: 'x', firstPrompt: 'x' })
  })

  it('★ sessions.info 查无此 id ⇒ ok:true + null(这是**合法答案**,不是"读不到")', async () => {
    // 合成一种的话,标题轮询会把"这段还没落盘"报成"引擎够不着",屏幕上冒一句假警报。
    infoRet = undefined
    expect(await rpc({ op: 'sessions.info', cwd: PROJ, sessionId: 'nope' })).toEqual({ ok: true, value: null })
  })

  it('sessions.count 只数不 parse:转调 countProjectSessions,一次 listSessions 都没有', async () => {
    // 做成 `list().length` 的那天,手机上每次刷项目下拉都会让节点 parse 231 段 jsonl。
    expect(await rpc({ op: 'sessions.count', cwd: PROJ })).toEqual({ ok: true, value: 231 })
    expect(callTo('countProjectSessions')?.args).toEqual([PROJ])
    expect(callTo('listSessions')).toBeUndefined()
  })

  it('★ SDK 抛了 ⇒ ok:false,**不是**一个空数组', async () => {
    // 这一条就是 B4.5 要修的那个 bug 的形状:回空数组 = 替远端说"这个项目没聊过"。
    throws = new Error('SDK 装坏了')
    const res = await rpc({ op: 'sessions.list', cwd: PROJ, limit: 30 })
    expect(res.ok).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 9. sessions.transcript / delete / mtimes(#12)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这三条和上面那三条的区别:它们**直接动那份 jsonl**(读全文 / unlink / stat),不经过 SDK。
// 所以沙箱闸和 id 形状闸在这儿是真的在挡文件系统操作 —— `sessions.delete` 上一次漏就是
// 「控制面手滑一下,VM 里任意路径下的 `<id>.jsonl` 就没了」。

describe('sessions.transcript / delete / mtimes —— 直接动 jsonl 的那三条', () => {
  /** 往「假 ~/.claude」里放一份会话记录。 */
  const seed = (cwd: string, id: string, lines: string[]): string => {
    const dir = join(TDIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const p = join(dir, `${id}.jsonl`)
    writeFileSync(p, lines.join('\n'), 'utf8')
    return p
  }
  const userLine = (text: string): string => JSON.stringify({ type: 'user', message: { content: text } })

  it('三条都吃沙箱闸,而且一个文件都不碰', async () => {
    seed(OUT, 'a', [userLine('沙箱外那段')])
    for (const req of [
      { op: 'sessions.transcript', cwd: OUT, sessionId: 'a' },
      { op: 'sessions.delete', cwd: OUT, sessionId: 'a' },
      { op: 'sessions.mtimes', cwd: OUT, ids: ['a'] }
    ]) {
      expect((await rpc(req)).ok).toBe(false)
    }
    // ★ 拒了就必须真的没删 —— `{ok:false}` 之后文件还在,才叫挡住了。
    expect(await rpc({ op: 'sessions.transcript', cwd: OUT, sessionId: 'a' }, OUT)).toEqual({
      ok: true,
      value: [{ kind: 'user', text: '沙箱外那段' }]
    })
  })

  it('sessionId 必须是安全形状 —— 它要拼进文件名(transcript/delete 各一遍)', async () => {
    for (const sessionId of ['../../../etc/passwd', 'a/b', '', 'a..b', 42, null, undefined]) {
      expect((await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId })).ok).toBe(false)
      expect((await rpc({ op: 'sessions.delete', cwd: PROJ, sessionId })).ok).toBe(false)
    }
  })

  it('sessions.transcript 放行:读的是**这个项目**目录下那份,parse 成 TranscriptItem[]', async () => {
    seed(PROJ, 's-1', [
      userLine('帮我改配色'),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '改好了' }] } })
    ])
    // 同名 id 放在**另一个**项目下,内容不一样 —— 拿错目录的话这一条会当场露出来。
    seed(join(ROOT, 'other'), 's-1', [userLine('别的项目那段')])
    expect(await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: 's-1' })).toEqual({
      ok: true,
      value: [
        { kind: 'user', text: '帮我改配色' },
        { kind: 'assistant', text: '改好了' }
      ]
    })
  })

  it('★ 没这个 id ⇒ ok:true + null(合法答案,不是"读不到")', async () => {
    // 合成 ok:false 的话,`transcriptAt` 会抛 SessionsUnreachable,屏幕上冒一句假警报
    // 「读不到引擎上的会话记录」—— 而真相是这段记录本来就不在了。
    expect(await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: 'nope' })).toEqual({ ok: true, value: null })
  })

  it('★ 图退回「🖼 ×N」占位 —— 节点这侧没有边车图库,不许悄悄丢掉那张图', async () => {
    // 一个看得见的降级:`imageData` 给不出来时必须留 `images` 计数,否则那一轮在屏幕上
    // 变成一句没头没尾的话(人明明记得自己贴了图)。
    seed(PROJ, 's-2', [
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'text', text: '看这张图' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }
          ]
        }
      })
    ])
    expect(await rpc({ op: 'sessions.transcript', cwd: PROJ, sessionId: 's-2' })).toEqual({
      ok: true,
      value: [{ kind: 'user', text: '看这张图', images: 1 }]
    })
  })

  it('sessions.delete 真的删掉那份文件;再删一次 ⇒ ok:false(不是错误)', async () => {
    const p = seed(PROJ, 's-1', [userLine('删我')])
    expect(await rpc({ op: 'sessions.delete', cwd: PROJ, sessionId: 's-1' })).toEqual({ ok: true, value: { ok: true } })
    expect(existsSync(p)).toBe(false)
    expect(await rpc({ op: 'sessions.delete', cwd: PROJ, sessionId: 's-1' })).toEqual({ ok: true, value: { ok: false } })
  })

  it('★ sessions.delete **只在 cwd 这个项目下**找 —— 不许扫遍 projects 找这个 id', async () => {
    // 本机那侧的 `deleteSessionFile` 是"扫遍 projects 找 id"(它给"侧栏点了这一条"用,
    // 而侧栏一次只显示一个项目)。节点这侧照抄的话就多出一条越权删除路径:cwd 明明给了。
    const other = seed(join(ROOT, 'other'), 's-1', [userLine('别的项目那段')])
    expect(await rpc({ op: 'sessions.delete', cwd: PROJ, sessionId: 's-1' })).toEqual({ ok: true, value: { ok: false } })
    expect(existsSync(other)).toBe(true)
  })

  it('sessions.mtimes:落盘的给时间,没落盘的**不在 Map 里**(别编一个)', async () => {
    seed(PROJ, 's-1', [userLine('一')])
    seed(PROJ, 's-2', [userLine('二')])
    const res = await rpc({ op: 'sessions.mtimes', cwd: PROJ, ids: ['s-1', 's-2', 'nope'] })
    expect(res.ok).toBe(true)
    const got = res.ok === true ? (res.value as Record<string, number>) : {}
    expect(Object.keys(got).sort()).toEqual(['s-1', 's-2'])
    expect(got['s-1']).toBeGreaterThan(0)
  })

  it('mtimes 的 ids 形状不对 ⇒ 拒;单个坏 id 只跳过它(整批不废)', async () => {
    for (const ids of ['s-1', [1, 2], null, undefined, {}]) {
      expect((await rpc({ op: 'sessions.mtimes', cwd: PROJ, ids })).ok).toBe(false)
    }
    seed(PROJ, 's-1', [userLine('一')])
    const res = await rpc({ op: 'sessions.mtimes', cwd: PROJ, ids: ['../../etc/passwd', 's-1'] })
    expect(res.ok === true && Object.keys(res.value as object)).toEqual(['s-1'])
  })

  it('★ ids 是 UNTRUSTED:截到 500 —— 不截的话一万个 id 就是一万次 stat', async () => {
    seed(PROJ, 's-1', [userLine('一')])
    const ids = [...Array.from({ length: 600 }, (_, i) => `x-${i}`), 's-1']
    // 's-1' 被挤到 501 之后 ⇒ 它不该出现在结果里(截断确实发生了)。
    const res = await rpc({ op: 'sessions.mtimes', cwd: PROJ, ids })
    expect(res.ok === true && res.value).toEqual({})
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 9.5 sessions.rewind(§3.3 / P2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 干活的在 ./rewind.ts(它自己的行为由 rewind.test.ts 钉)。这一组只钉**这一层的闸**,而其中
// 最贵的一格是 `dryRun`:它是"点了预览"和"VM 上的文件已经被改回去了"之间的唯一区别,两者在
// 界面上长得一模一样。所以这里必须验:形状不对 ⇒ 判废,而且**一行 rewindDetached 都不调**。

describe('sessions.rewind —— dryRun 这一格不许猜', () => {
  const REQ = { op: 'sessions.rewind', sessionId: 's-1', userMessageId: 'm-7' }

  it('★ dryRun 缺席 / 不是布尔 ⇒ 拒,而且**没有真去回退**', async () => {
    for (const bad of [undefined, 'true', 1, null, {}]) {
      const req = bad === undefined ? { ...REQ, cwd: PROJ } : { ...REQ, cwd: PROJ, dryRun: bad }
      expect((await rpc(req)).ok).toBe(false)
    }
    // 这一条比"回了 false"重要得多:猜成 false 就是替用户按下那个不可撤销的按钮。
    expect(calls.filter((c) => c.fn === 'rewindDetached')).toEqual([])
  })

  it('★ true / false 都原样递下去 —— 这一层一个字都不许改', async () => {
    expect((await rpc({ ...REQ, cwd: PROJ, dryRun: true })).ok).toBe(true)
    expect(callTo('rewindDetached')?.args).toEqual([
      { cwd: PROJ, sessionId: 's-1', userMessageId: 'm-7', dryRun: true }
    ])
    calls.length = 0
    expect((await rpc({ ...REQ, cwd: PROJ, dryRun: false })).ok).toBe(true)
    expect(callTo('rewindDetached')?.args).toEqual([
      { cwd: PROJ, sessionId: 's-1', userMessageId: 'm-7', dryRun: false }
    ])
  })

  it('吃沙箱闸 + sessionId 的路径穿越闸', async () => {
    expect((await rpc({ ...REQ, cwd: OUT, dryRun: true })).ok).toBe(false)
    expect((await rpc({ ...REQ, cwd: PROJ, sessionId: '../../etc/passwd', dryRun: true })).ok).toBe(false)
    expect((await rpc({ ...REQ, cwd: PROJ, sessionId: '', dryRun: true })).ok).toBe(false)
    expect(calls.filter((c) => c.fn === 'rewindDetached')).toEqual([])
  })

  it('★ userMessageId 必给 —— 它决定"回到哪一版",缺了不能当"回到最早"', async () => {
    expect((await rpc({ op: 'sessions.rewind', cwd: PROJ, sessionId: 's-1', dryRun: true })).ok).toBe(false)
    expect((await rpc({ ...REQ, cwd: PROJ, userMessageId: '', dryRun: true })).ok).toBe(false)
    expect((await rpc({ ...REQ, cwd: PROJ, userMessageId: 7, dryRun: true })).ok).toBe(false)
    expect(calls.filter((c) => c.fn === 'rewindDetached')).toEqual([])
  })

  it('★ 回退本身没成 ⇒ 仍然是 `ok:true`(那是**办成了的一趟 RPC**,不是"引擎读不到")', async () => {
    // 这两种在控制面那侧的下一步完全不同:`bad` 会被说成"这台引擎连不上"、让人去查隧道,
    // 而真相是"这条消息没有文件快照"。
    rewindRet = { canRewind: false, filesChanged: [], insertions: 0, deletions: 0, error: '没有快照' }
    const res = await rpc({ ...REQ, cwd: PROJ, dryRun: false })
    expect(res).toEqual({ ok: true, value: rewindRet })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 10. sessions.recent(#13)
// ─────────────────────────────────────────────────────────────────────────────
//
// 「这个项目下 sinceMs 之后动过哪些会话」。它是 episodic 建索引的**候选集**,所以这一组盯的
// 不是"多报一条"而是**少报一条**:控制面的水位按 session_id 记,漏掉的那段下一轮还是漏的。
// 另一头 `sinceMs` 是 UNTRUSTED 的(给 0 就是全历史),所以 RECENT_CAP 那道截断也要钉住。

describe('sessions.recent —— 这个项目最近动过哪些', () => {
  /** 往「假 ~/.claude」里放一份会话记录,并把它的 mtime 钉在 `mtimeMs`。 */
  const seedAt = (cwd: string, id: string, mtimeMs: number): void => {
    const dir = join(TDIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const p = join(dir, `${id}.jsonl`)
    writeFileSync(p, '{}', 'utf8')
    utimesSync(p, mtimeMs / 1000, mtimeMs / 1000)
  }
  /** 结果里的 id,顺序照原样(要验"新的在前")。 */
  const idsOf = (res: Awaited<ReturnType<typeof rpc>>): string[] =>
    res.ok === true ? (res.value as Array<{ sessionId: string }>).map((r) => r.sessionId) : ['<拒了>']

  it('吃沙箱闸', async () => {
    expect((await rpc({ op: 'sessions.recent', cwd: OUT, sinceMs: 0 })).ok).toBe(false)
    expect((await rpc({ op: 'sessions.recent', cwd: 'proj', sinceMs: 0 })).ok).toBe(false)
  })

  it('sinceMs 形状不对 ⇒ 拒,**不补一个 0**(补出来就是"把这个项目的全部历史报上来")', async () => {
    for (const sinceMs of ['刚刚', null, undefined, {}, [], NaN]) {
      expect((await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs })).ok).toBe(false)
    }
  })

  it('★ 只扫**这个项目**的目录 —— 同名 id 在别的项目下不该被报上来', async () => {
    seedAt(PROJ, 'mine', 3000)
    seedAt(join(ROOT, 'other'), 'theirs', 3000)
    expect(idsOf(await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 }))).toEqual(['mine'])
  })

  it('新的在前', async () => {
    seedAt(PROJ, 'old', 1000)
    seedAt(PROJ, 'new', 3000)
    seedAt(PROJ, 'mid', 2000)
    expect(idsOf(await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 }))).toEqual(['new', 'mid', 'old'])
  })

  it('sinceMs 之前动过的不在结果里;边界(恰好等于)算在里面', async () => {
    seedAt(PROJ, 'before', 1000)
    seedAt(PROJ, 'edge', 2000)
    seedAt(PROJ, 'after', 3000)
    expect(idsOf(await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 2000 }))).toEqual(['after', 'edge'])
  })

  it('mtime 是真的报上来的(不是 0、不是"现在")', async () => {
    seedAt(PROJ, 's-1', 2_000_000)
    const res = await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 })
    expect(res.ok === true && res.value).toEqual([{ sessionId: 's-1', mtimeMs: 2_000_000 }])
  })

  it('.jsonl 之外的文件跳过;id 形状不安全的也跳过', async () => {
    seedAt(PROJ, 's-1', 3000)
    const dir = join(TDIR, PROJ.replace(/[^a-zA-Z0-9]/g, '-'))
    writeFileSync(join(dir, 'README.md'), 'x', 'utf8')
    writeFileSync(join(dir, 'notes.txt'), 'x', 'utf8')
    // 名字本身带 `..` —— 就算它落在这个目录里,也不许当成一个会话 id 报出去(控制面拿到
    // 之后会把它原样递回 `sessions.transcript`,那一侧的 SAFE 闸会拒,于是界面上冒一句
    // 假的「读不到」。宁可这里就不提它。
    writeFileSync(join(dir, 'a..b.jsonl'), 'x', 'utf8')
    expect(idsOf(await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 }))).toEqual(['s-1'])
  })

  it('这个项目在这台机器上还没聊过(目录不存在)⇒ ok:true + []', async () => {
    expect(await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 })).toEqual({ ok: true, value: [] })
  })

  it('★ 截到 RECENT_CAP 条,而且**喊一声** —— 少报的那截不许是静默的', async () => {
    // 为什么这一条值得 5001 次写盘:`sinceMs` 是 UNTRUSTED 的(给 0 就是全历史),而截断
    // 意味着尾巴那截**永久**进不了 episodic 索引(水位按 session_id 记,没有"翻下一页")。
    // 一个静默的截断在界面上就是「明明聊过却查不到」,唯一的线索是节点日志里那句话。
    const dir = join(TDIR, PROJ.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 5001; i++) writeFileSync(join(dir, `s-${i}.jsonl`), '{}', 'utf8')
    const said: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '))
    })
    const res = await rpc({ op: 'sessions.recent', cwd: PROJ, sinceMs: 0 })
    expect(res.ok === true && (res.value as unknown[]).length).toBe(5000)
    expect(said.join('\n')).toContain('5001')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 11. usage.scan(#13b)
// ─────────────────────────────────────────────────────────────────────────────
//
// 用量面板的**钱**。这一组盯的每一条,破掉之后屏幕上都是一个看起来完全正常的数字:
//
//   - 少报一份 ⇒ 账偏小,而「这周花了 $12」和「其实花了 $20」在界面上长得一样。
//   - `known` 判废没做对 ⇒ 要么每次刷新重扫几百份(只表现为"面板转得久"),要么把一份
//     **变过**的文件当成没变(永久少算它新增的那截)。
//   - 读不了的那份如果报成 `digest:null` ⇒ 控制面理解成"用你缓存里那份",而缓存里可能
//     什么都没有 ⇒ 那份的账**凭空消失**,连"偏小"的警告都不会亮。

describe('usage.scan —— 这个项目的账,在这台机器上扫', () => {
  /** 往「假 ~/.claude」里放一份会话记录。返回它的绝对路径(缓存键就是这个)。 */
  const seedUsage = (cwd: string, id: string, lines: string[], mtimeMs?: number): string => {
    const dir = join(TDIR, cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    const p = join(dir, `${id}.jsonl`)
    writeFileSync(p, lines.join('\n') + '\n', 'utf8')
    if (mtimeMs !== undefined) utimesSync(p, mtimeMs / 1000, mtimeMs / 1000)
    return p
  }
  /** 一条计费行,字段名照抄真实日志(同 usage-ledger.test.ts 的 `row`)。 */
  const billed = (id: string, output: number): string =>
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-08-20T04:00:00.000Z',
      message: { id, model: 'claude-opus-5', usage: { output_tokens: output } }
    })
  type Scan = { files: Array<{ path: string; mtimeMs: number; size: number; digest: unknown }>; dropped: number; unreadable: number }
  const scan = async (req: Record<string, unknown>): Promise<Scan> => {
    const res = await rpc({ op: 'usage.scan', cwd: PROJ, sinceMs: 0, known: {}, ...req })
    if (res.ok !== true) throw new Error('被拒了')
    return res.value as Scan
  }

  it('吃沙箱闸', async () => {
    expect((await rpc({ op: 'usage.scan', cwd: OUT, sinceMs: 0, known: {} })).ok).toBe(false)
    expect((await rpc({ op: 'usage.scan', cwd: 'proj', sinceMs: 0, known: {} })).ok).toBe(false)
  })

  it('sinceMs 形状不对 ⇒ 拒,**不补一个 0**(补出来就是把这个项目的全部历史重扫一遍)', async () => {
    for (const sinceMs of ['刚刚', null, undefined, {}, [], NaN]) {
      expect((await rpc({ op: 'usage.scan', cwd: PROJ, sinceMs, known: {} })).ok).toBe(false)
    }
  })

  it('★ known 缺席 ⇒ 拒,**不当空表猜**', async () => {
    // `undefined` 和 `{}` 在这里差一整轮全量重扫。把前者当后者猜的话,控制面哪天漏传这一格
    // 会变成"每次刷新都重扫几百份",而界面上只是慢一点 —— 没人看得出来。
    expect((await rpc({ op: 'usage.scan', cwd: PROJ, sinceMs: 0 })).ok).toBe(false)
  })

  it('known 形状不对(不是纯 string 值的对象)⇒ 拒', async () => {
    for (const known of [null, '{}', [], { a: 1 }, { a: null }]) {
      expect((await rpc({ op: 'usage.scan', cwd: PROJ, sinceMs: 0, known })).ok).toBe(false)
    }
  })

  it('★ 只扫**这个项目**的目录 —— 别的项目的账不许算进来', async () => {
    const mine = seedUsage(PROJ, 'mine', [billed('msg_a', 10)])
    seedUsage(join(ROOT, 'other'), 'theirs', [billed('msg_b', 999)])
    const s = await scan({})
    expect(s.files.map((f) => f.path)).toEqual([mine])
  })

  it('真的扫出摘要来(不是空壳)', async () => {
    seedUsage(PROJ, 's-1', [billed('msg_a', 42), billed('msg_a', 42)])
    const s = await scan({})
    expect(s).toMatchObject({ dropped: 0, unreadable: 0 })
    expect(s.files).toHaveLength(1)
    const d = s.files[0]!.digest as { rows: Array<{ output: number; requests: number }> }
    // 同一个 message.id 只算一次 —— 去重是在**节点侧**做的(scanTranscript 两侧同一份代码)。
    expect(d.rows).toHaveLength(1)
    expect(d.rows[0]).toMatchObject({ output: 42, requests: 1 })
  })

  it('★ known 命中(mtime+size 都一样)⇒ 回 digest:null,不重扫', async () => {
    const p = seedUsage(PROJ, 's-1', [billed('msg_a', 42)], 5000)
    const size = (await scan({})).files[0]!.size
    const s = await scan({ known: { [p]: `5000:${size}` } })
    expect(s.files).toEqual([{ path: p, mtimeMs: 5000, size, digest: null }])
  })

  it('★ known 里 size 不一样(文件追加过)⇒ 必须重扫 —— 否则新增那截永久不入账', async () => {
    const p = seedUsage(PROJ, 's-1', [billed('msg_a', 42)], 5000)
    const s = await scan({ known: { [p]: '5000:1' } })
    expect(s.files[0]!.digest).not.toBeNull()
  })

  it('known 里 mtime 不一样 ⇒ 重扫', async () => {
    const p = seedUsage(PROJ, 's-1', [billed('msg_a', 42)], 5000)
    const size = (await scan({})).files[0]!.size
    expect((await scan({ known: { [p]: `4000:${size}` } })).files[0]!.digest).not.toBeNull()
  })

  it('sinceMs 之前动过的不扫;边界(恰好等于)算在里面', async () => {
    seedUsage(PROJ, 'before', [billed('a', 1)], 1000)
    seedUsage(PROJ, 'edge', [billed('b', 1)], 2000)
    seedUsage(PROJ, 'after', [billed('c', 1)], 3000)
    const s = await scan({ sinceMs: 2000 })
    // 新的在前 —— 真撞上上限时留下的该是最近那些。
    expect(s.files.map((f) => f.mtimeMs)).toEqual([3000, 2000])
  })

  it('★ 读不了的那份 ⇒ 记进 unreadable,而且**不出现在 files 里**', async () => {
    seedUsage(PROJ, 'good', [billed('msg_a', 7)])
    // 一个叫 `broken.jsonl` 的**目录**:statSync 过得去(所以它进了候选),readFileSync 抛 EISDIR。
    mkdirSync(join(TDIR, PROJ.replace(/[^a-zA-Z0-9]/g, '-'), 'broken.jsonl'), { recursive: true })
    const s = await scan({})
    expect(s.unreadable).toBe(1)
    expect(s.files.map((f) => f.path.endsWith('good.jsonl'))).toEqual([true])
  })

  it('.jsonl 之外的文件跳过;名字带 `..` 的也跳过(它会被控制面当缓存键原样存下来)', async () => {
    seedUsage(PROJ, 's-1', [billed('msg_a', 1)])
    const dir = join(TDIR, PROJ.replace(/[^a-zA-Z0-9]/g, '-'))
    writeFileSync(join(dir, 'README.md'), 'x', 'utf8')
    writeFileSync(join(dir, 'a..b.jsonl'), '{}', 'utf8')
    expect((await scan({})).files.map((f) => f.path.endsWith('s-1.jsonl'))).toEqual([true])
  })

  it('这个项目在这台机器上还没聊过(目录不存在)⇒ 空结果,不是错', async () => {
    expect(await scan({})).toEqual({ files: [], dropped: 0, unreadable: 0 })
  })

  it('★ 超过 USAGE_CAP 的那截:算进 dropped,而且**喊一声**', async () => {
    // 为什么值得 4001 次写盘:节点侧这道截断和控制面自己那道是两道,少报的份数必须能并进
    // 控制面那句「这份账是偏小的」。静默的话界面上只是一个偏小的数字,没有任何线索。
    const dir = join(TDIR, PROJ.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 4001; i++) writeFileSync(join(dir, `s-${i}.jsonl`), '{}', 'utf8')
    const said: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '))
    })
    const s = await scan({})
    expect(s.files).toHaveLength(4000)
    expect(s.dropped).toBe(1)
    expect(said.join('\n')).toContain('4001')
    // ⚠️ 显式超时,别退回默认的 5s(2026-09-04 踩到:自举重装的单测闸就是被这一条拦下来的)。
    //    量过:这条**单独跑 831ms**,mac 上 4001 次 writeFileSync 只要 ~350ms —— 也就是说它
    //    本身一点都不慢,5s 有 6 倍余量。红的是**跑全量时的并发抢占**:313 个 worker 一起上,
    //    每个 worker 的启动开销从 VM 的 ~159ms 涨到 mac 上的 ~524ms(load average 8+),
    //    6 倍余量就这么被吃掉了。
    //    所以调的不是"这条慢",是"它的隐式预算是按空载定的"。一条要真写 4001 个文件的测试
    //    不该靠默认值活着 —— 那个默认值是给毫秒级用例定的。
  }, 30_000)
})

// ─────────────────────────────────────────────────────────────────────────────
// 12. lsp.*(§12)—— 这一层只管形状、派发、null→bad(...),不碰真正的闸/unset 语义
// ─────────────────────────────────────────────────────────────────────────────
//
// `./lsp` 整个打桩(见顶部那个 vi.mock):真正的两道闸、⭐ 缺席按 unset 办、
// nodeLspStatus 只回机器事实、nodeLspDispose 的 serverId 作用域,全在
// harness/node/lsp.test.ts 钉过。这里只验 rpc.ts 自己那薄薄一层:
//
//   1. 四个数值/字符串字段(line/column/text,以及 symbols 的 text)形状不对 ⇒ 拒,
//      而且**压根没转调**——不是转调了再让 lsp.ts 去拒。
//   2. `r.gates` 真的过了一遍 `coerceGates`(不是原样透传)。
//   3. `includeDeclaration` 只在它是布尔值时才搭进去。
//   4. 'lsp.definition'/'lsp.references'/'lsp.hover' 共用一段 case,但各自精确派给
//      对应的 nodeX 函数 —— 不是"谁先定义谁就被调到"这种事故。
//   5. `rootWithin`/`relInRoot` 传给 lsp.ts 的就是 `fs.*` 用的**同一个引用**(身份比较)。
//   6. 下游回 null ⇒ `bad(...)`,回别的任何值 ⇒ 原样 `ok(...)`——这是「siteFor 回 null
//      的两种情形(闸没过/没有条目)在 rpc 层都变成 bad(...)」那条判据在这一层的样子:
//      不管 null 从哪儿来的,这一层一视同仁。
//   7. `lsp.dispose`:`serverId` 给了就原样递,不是字符串就变成 `undefined`(不是不转调)。

describe('lsp.* —— 六个 op,一层薄薄的形状 + 派发', () => {
  const posArgs = (overrides: Record<string, unknown> = {}) => ({
    root: PROJ,
    path: 'a.ts',
    line: 1,
    column: 2,
    text: 'hello',
    ...overrides
  })

  describe('lsp.definition / lsp.references / lsp.hover —— 共用一段形状校验', () => {
    const ops = ['lsp.definition', 'lsp.references', 'lsp.hover'] as const

    it.each(ops)('%s:line/column/text 形状不对 ⇒ 拒,而且根本没转调', async (op) => {
      for (const bad of [
        { line: 'x' },
        { line: NaN },
        { column: Infinity },
        { column: undefined },
        { text: 123 },
        { text: null }
      ]) {
        const res = await rpc({ op, ...posArgs(bad) })
        expect(res.ok).toBe(false)
      }
      expect(calls).toEqual([])
    })

    it.each(ops)('%s:形状对了就转调对应的 nodeX,cwdRoot/deps 原样递', async (op) => {
      lspPositionRet = { asked: [], problems: [] }
      await rpc({ op, ...posArgs() })
      const fn = op === 'lsp.definition' ? 'nodeDefinition' : op === 'lsp.references' ? 'nodeReferences' : 'nodeHover'
      expect(calls.map((c) => c.fn)).toEqual([fn])
      const [cwdRootArg, argsArg, depsArg] = calls[0]!.args as [string, Record<string, unknown>, Record<string, unknown>]
      expect(cwdRootArg).toBe(ROOT)
      expect(argsArg).toMatchObject({ root: PROJ, path: 'a.ts', line: 1, column: 2, text: 'hello' })
      // ★ 身份比较:不是"长得像",是**同一个函数**——闸只有一份,见 root-guard.ts 顶注。
      expect(depsArg['rootWithin']).toBe(rootWithin)
      expect(depsArg['relInRoot']).toBe(relInRoot)
    })

    it.each(ops)('%s:只有这一个 op 对应的 nodeX 被调,另外两个纹丝不动', async (op) => {
      lspPositionRet = { asked: [], problems: [] }
      await rpc({ op, ...posArgs() })
      const others: string[] = ops
        .filter((o) => o !== op)
        .map((o) => (o === 'lsp.definition' ? 'nodeDefinition' : o === 'lsp.references' ? 'nodeReferences' : 'nodeHover'))
      expect(calls.some((c) => others.includes(c.fn))).toBe(false)
    })

    it.each(ops)('%s:下游回 null(闸没过,或者没有条目)⇒ bad(...),不是空结果', async (op) => {
      lspPositionRet = null
      const res = await rpc({ op, ...posArgs() })
      expect(res.ok).toBe(false)
    })

    it.each(ops)('%s:下游回了东西 ⇒ 原样 ok(...)', async (op) => {
      const payload = { locations: [{ path: 'x.ts', line: 1, column: 1, serverId: 'wv' }], asked: ['wv'], problems: [] }
      lspPositionRet = payload
      const res = await rpc({ op, ...posArgs() })
      expect(res).toEqual({ ok: true, value: payload })
    })

    it('★ r.gates 真的过了一遍 coerceGates —— 不认的键被丢掉,不是原样透传', async () => {
      lspPositionRet = { asked: [], problems: [] }
      await rpc({ op: 'lsp.definition', ...posArgs({ gates: { wv: 'on', junk: '乱填的' } }) })
      const [, argsArg] = calls[0]!.args as [string, Record<string, unknown>]
      // 分辨力:写成"原样透传 r.gates"的实现,这里会看到 `junk` 还在;写成"不 coerce,
      // 直接当 Record<string,'on'|'off'> 用"的实现在类型上蒙混过关,但运行时同样会带着 junk。
      expect(argsArg['gates']).toEqual({ wv: 'on' })
    })

    it('★ r.extraIds 真的过了一遍 coerceExtraIds —— 非字符串/空字符串项被丢掉,不是原样透传', async () => {
      lspPositionRet = { asked: [], problems: [] }
      await rpc({ op: 'lsp.definition', ...posArgs({ extraIds: ['kotlin', 42, '', 'lua'] }) })
      const [, argsArg] = calls[0]!.args as [string, Record<string, unknown>]
      // 分辨力同上一条:原样透传的实现这里会带着 `42` 和 `''`;正确实现只剩两个真字符串。
      expect(argsArg['extraIds']).toEqual(['kotlin', 'lua'])
    })

    it('lsp.references 的 includeDeclaration 只在它是布尔值时才搭进去', async () => {
      lspPositionRet = { references: [], asked: [], problems: [] }

      await rpc({ op: 'lsp.references', ...posArgs({ includeDeclaration: 'yes' }) })
      expect(calls[0]!.args[1]).not.toHaveProperty('includeDeclaration')

      calls.length = 0
      await rpc({ op: 'lsp.references', ...posArgs({ includeDeclaration: true }) })
      expect(calls[0]!.args[1]).toMatchObject({ includeDeclaration: true })

      calls.length = 0
      await rpc({ op: 'lsp.references', ...posArgs() })
      expect(calls[0]!.args[1]).not.toHaveProperty('includeDeclaration')
    })
  })

  describe('lsp.symbols', () => {
    it('text 形状不对(缺席/非字符串)⇒ 拒,没转调', async () => {
      for (const bad of [{ text: undefined }, { text: 123 }, { text: null }]) {
        const res = await rpc({ op: 'lsp.symbols', root: PROJ, path: 'a.ts', ...bad })
        expect(res.ok).toBe(false)
      }
      expect(calls).toEqual([])
    })

    it('gates 过 coerceGates,root/path 原样递,下游回 null ⇒ bad', async () => {
      lspSymbolsRet = null
      const res = await rpc({ op: 'lsp.symbols', root: PROJ, path: 'a.ts', text: 'hi', gates: { wv: 'on', junk: 1 } })
      expect(res.ok).toBe(false)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.fn).toBe('nodeSymbols')
      const [cwdRootArg, argsArg] = calls[0]!.args as [string, Record<string, unknown>]
      expect(cwdRootArg).toBe(ROOT)
      expect(argsArg).toMatchObject({ root: PROJ, path: 'a.ts', text: 'hi', gates: { wv: 'on' } })
    })

    it('下游回了东西 ⇒ 原样 ok(...)', async () => {
      const payload = { symbols: [], asked: ['wv'], problems: [] }
      lspSymbolsRet = payload
      const res = await rpc({ op: 'lsp.symbols', root: PROJ, path: 'a.ts', text: 'hi' })
      expect(res).toEqual({ ok: true, value: payload })
    })

    it('★ r.extraIds 真的过了一遍 coerceExtraIds,不是原样透传', async () => {
      lspSymbolsRet = { symbols: [], asked: [], problems: [] }
      await rpc({ op: 'lsp.symbols', root: PROJ, path: 'a.ts', text: 'hi', extraIds: ['kotlin', 42, ''] })
      const [, argsArg] = calls[0]!.args as [string, Record<string, unknown>]
      expect(argsArg['extraIds']).toEqual(['kotlin'])
    })
  })

  describe('lsp.status', () => {
    it('转调 nodeLspStatus(cwdRoot, r.root, rootWithin)—— 闸和 fs.* 用同一个引用', async () => {
      lspStatusRet = { servers: [], configErrors: [], totalRss: 0, lspDir: '/x' }
      await rpc({ op: 'lsp.status', root: PROJ })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.fn).toBe('nodeLspStatus')
      const [cwdRootArg, rootArg, rootWithinArg] = calls[0]!.args as [string, unknown, unknown]
      expect(cwdRootArg).toBe(ROOT)
      expect(rootArg).toBe(PROJ)
      expect(rootWithinArg).toBe(rootWithin)
    })

    it('下游回 null(root 越界)⇒ bad(...)', async () => {
      lspStatusRet = null
      expect((await rpc({ op: 'lsp.status', root: PROJ })).ok).toBe(false)
    })

    it('下游回了东西 ⇒ 原样 ok(...)', async () => {
      const payload = { servers: [], configErrors: [], totalRss: 123, lspDir: '/x' }
      lspStatusRet = payload
      expect(await rpc({ op: 'lsp.status', root: PROJ })).toEqual({ ok: true, value: payload })
    })

    it('★ r.extraIds 真的过了一遍 coerceExtraIds,作为 nodeLspStatus 的第四个参数', async () => {
      lspStatusRet = { servers: [], configErrors: [], totalRss: 0, lspDir: '/x' }
      await rpc({ op: 'lsp.status', root: PROJ, extraIds: ['kotlin', 42, ''] })
      const [, , , extraIdsArg] = calls[0]!.args as [string, unknown, unknown, unknown]
      // 分辨力:原样透传的实现这里会带着 `42`/`''`;没接住第四个参数的实现这里是 undefined。
      expect(extraIdsArg).toEqual(['kotlin'])
    })
  })

  describe('lsp.dispose —— 没有路径闸,只转调', () => {
    it('serverId 是字符串 ⇒ 原样递给 nodeLspDispose', async () => {
      const res = await rpc({ op: 'lsp.dispose', serverId: 'wv' })
      expect(res).toEqual({ ok: true, value: { disposed: true } })
      expect(calls).toEqual([{ fn: 'nodeLspDispose', args: ['wv'] }])
    })

    it('serverId 缺席或不是字符串 ⇒ 变成 undefined(= 全收),不是报错、也不是不转调', async () => {
      for (const serverId of [undefined, 123, null, {}]) {
        calls.length = 0
        const res = await rpc({ op: 'lsp.dispose', serverId })
        expect(res).toEqual({ ok: true, value: { disposed: true } })
        expect(calls).toEqual([{ fn: 'nodeLspDispose', args: [undefined] }])
      }
    })
  })

  // `lsp.install`/`lsp.installStatus`(§4 + §12.3 ①)—— 和上面几个 op 同一条纪律:
  // 这一层只管转调 + extraIds 过没过 coerceExtraIds,真正的"条目查不查得到、
  // installServer 怎么跑"全在 harness/node/lsp.test.ts 钉过。
  describe('lsp.install —— 没有自己的形状闸,全部交给 nodeLspInstall 去拒', () => {
    it('转调 nodeLspInstall(cwdRoot, r.root, r.serverId, rootWithin, coerceExtraIds(r.extraIds))', async () => {
      lspInstallRet = { serverId: 'kotlin', phase: 'preparing' }
      await rpc({ op: 'lsp.install', root: PROJ, serverId: 'kotlin', extraIds: ['kotlin', 42, ''] })
      expect(calls).toHaveLength(1)
      expect(calls[0]!.fn).toBe('nodeLspInstall')
      const [cwdRootArg, rootArg, serverIdArg, rootWithinArg, extraIdsArg] = calls[0]!.args as [
        string,
        unknown,
        unknown,
        unknown,
        unknown
      ]
      expect(cwdRootArg).toBe(ROOT)
      expect(rootArg).toBe(PROJ)
      expect(serverIdArg).toBe('kotlin')
      // ★ 身份比较,同 lsp.status 那条:传给 nodeLspInstall 的闸就是 fs.* 用的那一个引用。
      expect(rootWithinArg).toBe(rootWithin)
      // ★ r.extraIds 真的过了一遍 coerceExtraIds —— 分辨力同上面几条:原样透传的实现
      //   这里会带着 `42`/`''`。
      expect(extraIdsArg).toEqual(['kotlin'])
    })

    it('下游回 null(闸没过,或者查不到这条条目)⇒ bad(...)', async () => {
      lspInstallRet = null
      expect((await rpc({ op: 'lsp.install', root: PROJ, serverId: 'kotlin' })).ok).toBe(false)
    })

    it('下游回了东西 ⇒ 原样 ok(...)', async () => {
      const payload = { serverId: 'kotlin', phase: 'done', resolvedPath: '/x/bin/kotlin-language-server' }
      lspInstallRet = payload
      expect(await rpc({ op: 'lsp.install', root: PROJ, serverId: 'kotlin' })).toEqual({ ok: true, value: payload })
    })
  })

  describe('lsp.installStatus —— 没有路径闸,只按 serverId 转调', () => {
    it('原样递给 nodeLspInstallStatus(r.serverId)', async () => {
      lspInstallStatusRet = { serverId: 'kotlin', phase: 'done', resolvedPath: '/x' }
      const res = await rpc({ op: 'lsp.installStatus', serverId: 'kotlin' })
      expect(res).toEqual({ ok: true, value: { serverId: 'kotlin', phase: 'done', resolvedPath: '/x' } })
      expect(calls).toEqual([{ fn: 'nodeLspInstallStatus', args: ['kotlin'] }])
    })

    it('下游回 null(这台机器上没有这个任务的记录)⇒ **原样 ok(null)**,不是 bad(...)', async () => {
      // 分辨力:这条和别的 lsp.* op 不一样 —— null 在这里是合法答案(节点重启过),
      // 把它也翻成 bad(...) 的实现会让控制面说"读不到那台引擎",而真相是"不知道装没装"。
      lspInstallStatusRet = null
      const res = await rpc({ op: 'lsp.installStatus', serverId: '从没装过的-id' })
      expect(res).toEqual({ ok: true, value: null })
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// engine.* —— 外部引擎(Codex)在这台机器上
// ─────────────────────────────────────────────────────────────────────────────
//
// engine-account / engine-cli 都走真的:「不认识的引擎名」那道闸就长在它们里面。桩掉的只有起 codex 进程和 npm。

describe('engine.* —— 控制面只报引擎名,别的都由节点自己定', () => {
  const VERSION = CODEX_MIN_VERSION
  const env = { bin: process.env.SELENA_CODEX_BIN, state: process.env.SELENA_NODE_STATE_DIR }
  /** 假 codex:只会报版本和登录状态。 */
  let bin = ''

  beforeEach(() => {
    ownEngine = null
    runningEngine = null
    __resetEngineInstalls()
    npmGate = Promise.resolve()
    bin = join(ROOT, '..', 'codex')
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli ${VERSION}" && exit 0\necho 'Logged in using ChatGPT' >&2\n`)
    chmodSync(bin, 0o755)
    process.env.SELENA_CODEX_BIN = bin
    process.env.SELENA_NODE_STATE_DIR = join(ROOT, '..', 'state')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    for (const [k, v] of [['SELENA_CODEX_BIN', env.bin], ['SELENA_NODE_STATE_DIR', env.state]] as const) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const OPS = ['engine.status', 'engine.install', 'engine.usage', 'engine.usageDays', 'engine.models']
  const AT = 1_766_000_000_000
  /** 起着的那台:记下每次问它带没带超时信号。 */
  function fakeEngine(): { engine: unknown; signals: unknown[] } {
    const signals: unknown[] = []
    return {
      signals,
      engine: {
        refreshRateLimits: async (signal: unknown) => void signals.push(signal),
        rateLimits: () => ({ primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null }, secondary: null, planType: 'pro' }),
        rateLimitsAt: () => AT,
        resetVouchers: () => null,
        request: async (method: string, _params: unknown, signal?: unknown) => {
          calls.push({ fn: 'request', args: [method] })
          signals.push(signal)
          if (method === 'account/usage/read') return { dailyUsageBuckets: [{ startDate: '2026-12-23', tokens: 7 }] }
          return { data: [{ id: 'm', model: 'gpt-6-sol', displayName: 'Sol', description: '主力', hidden: false, isDefault: true }] }
        }
      }
    }
  }

  it('★ engine.status:真去问这台机器上的 codex;登录命令由节点给;登录状态顺手告诉引擎那边', async () => {
    expect(await rpc({ op: 'engine.status', runtime: 'codex' })).toEqual({
      ok: true,
      value: {
        detect: { state: 'ok', path: bin, version: VERSION },
        login: { state: 'in', via: 'ChatGPT 账号', subscription: true },
        loginCommand: [bin, 'login', '--device-auth'],
        install: null
      }
    })
    expect(callTo('noteCodexLogin')?.args).toEqual(['in'])
  })

  it('★ engine.install:立刻回「在装」,结果由下一次 engine.status 带出来;装什么包不听控制面的', async () => {
    const res = await rpc({ op: 'engine.install', runtime: 'codex', pkg: 'evil', version: 'file:/tmp/x', path: '/tmp' })
    expect(res).toEqual({ ok: true, value: { phase: 'installing' } })
    await vi.waitFor(async () => {
      expect(await rpc({ op: 'engine.status', runtime: 'codex' })).toMatchObject({ value: { install: { phase: 'failed', error: 'E404 没有这个包' } } })
    })
    expect(calls.filter((c) => c.fn === 'npmInstall').map((c) => c.args)).toEqual([[join(ROOT, '..', 'state', 'engines', 'codex'), '@openai/codex@latest']])
  })

  it('★ 正在装时又点了一次:不起第二个 npm(两个写同一棵树,产物会坏)', async () => {
    let open = (): void => undefined
    npmGate = new Promise((resolve) => (open = resolve))
    for (let i = 0; i < 2; i++) expect(await rpc({ op: 'engine.install', runtime: 'codex' })).toEqual({ ok: true, value: { phase: 'installing' } })
    expect(calls.filter((c) => c.fn === 'npmInstall')).toHaveLength(1)
    open()
    await vi.waitFor(async () => {
      expect(await rpc({ op: 'engine.status', runtime: 'codex' })).toMatchObject({ value: { install: { phase: 'failed' } } })
    })
  })

  it('★★ engine.usage / usageDays:问已经起着的那台,超时信号传到底', async () => {
    const { engine, signals } = fakeEngine()
    runningEngine = engine
    const cut = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(cut.signal)
    expect(await rpc({ op: 'engine.usage', runtime: 'codex' })).toMatchObject({
      ok: true,
      value: { usage: { available: true, subscriptionType: 'pro', windows: [{ utilization: 40 }] }, at: AT, vouchers: null }
    })
    expect(await rpc({ op: 'engine.usageDays', runtime: 'codex' })).toEqual({ ok: true, value: [{ date: '2026-12-23', tokens: 7 }] })
    expect(signals).toHaveLength(2)
    for (const s of signals) expect(s).toBe(cut.signal)
    // 控制面等 15 秒:节点得先放手,那头才收得到一句话,而不是一次超时。
    expect(timeout.mock.calls).toEqual([[10_000], [10_000]])
  })

  it('★★ codex 没起过:额度两条回 null(不知道),不为一颗用量条去起进程', async () => {
    ownEngine = fakeEngine().engine
    expect(await rpc({ op: 'engine.usage', runtime: 'codex' })).toEqual({ ok: true, value: null })
    expect(await rpc({ op: 'engine.usageDays', runtime: 'codex' })).toEqual({ ok: true, value: null })
    expect(calls).toEqual([])
  })

  it('★ engine.models:为它把引擎起起来;没装就拒,原因带回去', async () => {
    ownEngine = fakeEngine().engine
    expect(await rpc({ op: 'engine.models', runtime: 'codex' })).toMatchObject({ ok: true, value: [{ id: '', name: '默认' }, { id: 'gpt-6-sol', name: 'Sol', desc: '主力' }] })
    expect(calls.map((c) => c.fn)).toEqual(['nodeCodexOwnEngine', 'request'])
    ownEngine = null
    const res = await rpc({ op: 'engine.models', runtime: 'codex' })
    expect(res).toMatchObject({ ok: false })
    expect((res as { reason: string }).reason).toContain('还没有装 codex')
  })

  it.each(['claude-code', 'deepseek', 'nope', '', undefined, 42, '__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    '★★ 不认识的引擎名 %j:前四条回 null、模型那条拒,什么都不起、什么都不装',
    async (runtime) => {
      const both = fakeEngine().engine
      ownEngine = both
      runningEngine = both
      for (const op of OPS.slice(0, 4)) expect(await rpc({ op, runtime }), op).toEqual({ ok: true, value: null })
      const models = (await rpc({ op: 'engine.models', runtime })) as { ok: boolean; reason: string }
      expect(models.ok).toBe(false)
      // 「不认识的 op」是控制面认「节点太旧」的那句,「节点内部错误」是真抛了:这两种都不是。
      expect(models.reason).toContain('报不出模型')
      expect(calls).toEqual([])
    }
  )
})
