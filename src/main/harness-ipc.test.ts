// harness-ipc 的口子:list / caps(带安全兜底)/ set-for-project(带 harnessId 校验)/ list-dir,
// 以及 create / update / delete(§3 的增删改)。令牌相关的口子搬去了 account-ipc.ts(§1.1④)。
//
// 为什么单独测:handler 里那几行**校验和兜底**才是它的全部价值 —— registry/projects/harness-store
// 各有自己的测试,但「未知 harness 被拒、坏 harness 的 caps 不抛给页面、非字符串入参不落库、
// 三道删除闸、写完必须驱逐运行时缓存」这几条只在这层。
//
// 变异验证(要真跑一遍确认变红):
//   ① 删掉 set-for-project 里的 `known` 校验 → 「未知 harness 被拒」变红。
//   ② 把 safeCaps 的 try/catch 去掉 → 「坏 harness 回落本机」变红(会抛)。
//   ③ 把 set-for-project 里的沙箱根这一步去掉(不问 remoteCwdRoot、不往下传)→ 「切到远程要先问出
//      沙箱根」变红。那正是 H4h 现场那个「会话 cwd 越出沙箱根」的成因:绑定改了、目录没跟着搬。
//   ④ 把 `confirmMigration === true` 改成 `!!confirmMigration` → 「传别的形状一律 false」变红。
//      那一位决定要不要真去改写一堆会话记录,判据松一格 = 一次误传就把历史搬了。
//   ⑤ 把 delete 里 `projectsOn` 那道闸去掉 → 「还有项目绑着 → 拒并回 blockedBy」变红。
//   ⑥ 把 delete 里两道闸的**顺序**换过来 → 「先报重的那件」变红(人会先去改默认引擎、
//      回来才发现真障碍是那几个项目)。
//   ⑦ 把 create/delete 的 `forgetHarnessRuntime(...)` 或 update 的 `releaseAfterUpdate(...)` 删掉 →
//      「驱逐运行时缓存」「按改了什么分档」变红。那是「界面显示 8791、活在 8790 上跑」的唯一解药,而且它不报错。
//   ⑦b `releaseAfterUpdate` 改回「一律 forget」→「改端口 → 整台重来」「改名不断任何东西」变红。
//   ⑧ 把 pickPatch 的 `typeof o['isDefault'] === 'boolean'` 换成真值判断 → 「'false' 摘不进 patch」
//      变红:字符串 'false' 是真值,于是「取消默认」变成「设为默认」。
//   ⑨ scan-path-refs 里「没搬过 → null」改成回一个空 files 的结果 → 「没搬过 → null」变红。
//      那两句话不一样:空 files 是"扫过了,干净的",null 是"没有可扫的事"。
//   ⑩ rewrite-path-refs 的 `files.filter(...)` 换成「有一项不是字符串就整条回 []」→
//      「逐项挑」变红:勾了 8 个文件,因为清单里混进一个空串就一个都没改,而且没有任何一句话说为什么。

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { vmKeyOf, type Harness, type HarnessCaps, type HarnessPatch } from '../shared/harness'
import type { ProvisionResult } from '../shared/api/harness'

/** ipcMain.handle 注册的 handler,按通道名索引。 */
const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn)
  }
}))

// `/` 菜单的冷启动缓存(commands-cache.ts)。它自己要 electron 的 `app.getPath` —— 这里
// 只关心"删引擎时有没有叫它",不关心它怎么落盘(那一头在 commands-cache.test.ts 里量)。
const commandsForgotten: string[] = []
vi.mock('./commands-cache', () => ({
  forgetEngineCommands: (id: string) => commandsForgotten.push(id)
}))

const ALL_GREEN: HarnessCaps = {
  resume: true,
  fork: true,
  rewind: true,
  setModel: true,
  setEffort: true,
  setMode: true,
  thinking: true,
  perToolApproval: true,
  images: true,
  usage: true,
  supportedModels: true,
  sideQuestion: true,
  stopTask: true,
  fileRead: true,
  fileWrite: true,
  vcs: true,
  terminal: true,
  run: true,
  preview: true,
  hostExec: true,
  mcpUsable: 4,
  skills: true
}

// 引擎表:这一层不验持久化(harness-store.test.ts 管那个),只需要「哪个 id 是远程」这一位,
// 以及一张能被增删改动到的假表 —— 三道删除闸判的是**记录内容**(builtin / isDefault / 有没有
// 项目绑着),假表得能摆出这三种形状。B1 之前它来自 `shared/harness` 里的常量表,不用 mock;
// 现在表在 store 里、要 `app.getPath` —— 这一层 mock 掉更忠实:handler 的价值是校验和兜底,不是读盘。
//
//  · local  = 内建(第一道闸)
//  · colima = 远程,且下面 `listProjects` 里那个项目绑在它上面(第二道闸)
//  · spare  = 远程,默认引擎,没项目绑着(第三道闸)
//  · extra  = 远程,三道闸都不挡 → 真能删
type Rec = Partial<Harness> & { id: string; name: string }
let table: Rec[] = []
const resetTable = (): void => {
  table = [
    { id: 'local', name: '本机 Claude Code', runtime: 'claude-code', location: 'local', builtin: true },
    { id: 'colima', name: 'Colima 执行节点', runtime: 'claude-code', location: 'remote' },
    { id: 'spare', name: '备用节点', runtime: 'claude-code', location: 'remote', isDefault: true },
    { id: 'extra', name: '临时节点', runtime: 'claude-code', location: 'remote' }
  ]
}
/** 摘干净之后真的进 store 的 patch —— `pickPatch` 的全部产出。 */
const patchCalls: Array<{ id: string; patch: HarnessPatch }> = []
/** 缓存驱逐的调用记录(不驱逐 = 「界面显示新端口、活在旧隧道上跑」,而且不报错)。 */
const forgotten: string[] = []
/** 同上,连第二个参数(改之前那条记录)一起记。 */
const forgottenWas: Array<{ id: string; was?: Rec }> = []
/** 整台机器重来的调用记录 —— 那会断掉同一台 VM 上**所有**引擎的会话。 */
const restarted: string[] = []

/** 后台槽位单独选的引擎。 */
let slotLayers: Record<string, { runtime?: string; accountId?: string }> = {}
vi.mock('./slot-bindings', () => ({ listSlotBindings: () => slotLayers }))
vi.mock('./account-store', () => ({ listAccounts: () => [] }))

vi.mock('./harness-store', () => ({
  isRemoteHarness: (id?: string) => id === 'colima' || id === 'silent',
  harnessRecord: (id: string) => table.find((h) => h.id === id),
  harnessesOnVm: (key: string) => table.filter((h) => vmKeyOf(h) === key),
  listHarnessRecords: () => table.map((h) => ({ ...h })),
  createHarness: (input: unknown) => {
    const o = (input ?? {}) as Rec
    if (table.some((h) => h.id === o.id)) return { ok: false, error: `已经有一台叫 ${o.id} 的节点了。` }
    table.push(o)
    return { ok: true, harness: o }
  },
  updateHarness: (id: string, patch: HarnessPatch) => {
    patchCalls.push({ id, patch })
    const i = table.findIndex((h) => h.id === id)
    if (i < 0) return { ok: false, error: '没有这台节点。' }
    // 换一个新对象进表(真的 store 就是这样):原地改的话,「改之前」那份会跟着变。
    const next: Record<string, unknown> = { ...table[i], ...patch }
    for (const k of Object.keys(next)) if (next[k] === null) delete next[k]
    table[i] = next as Rec
    return { ok: true, harness: table[i] }
  },
  deleteHarness: (id: string) => {
    const i = table.findIndex((h) => h.id === id)
    if (i < 0) return { ok: false, error: '没有这台节点。' }
    table.splice(i, 1)
    return { ok: true }
  }
}))

// 令牌不再按引擎分桶(设计文档 §1.1④)—— harness-ipc.ts 不再 import
// model-config.ts,这里也就不用再桩它了。按账号的令牌见 account-ipc.test.ts。

// 远程 harness 的沙箱根(节点在 /health 里报的)。'colima' 报得出;'silent' 装作节点起不来/不报根。
const VM_ROOT = '/home/vmuser/selena-node/work'
const rootCalls: string[] = []
/** 「那台机器跑不跑得了这条记录的引擎」问过哪几条 + 它答什么(null = 跑得了)。 */
const problemCalls: string[] = []
let runtimeProblem: string | null = null
const lsCalls: Array<{ id: string; dir?: string }> = []
/** `liveRemoteCwdRoot`(只读缓存那条)的调用记录 + 它此刻答什么。 */
const liveCalls: string[] = []
let liveRoot: string | null = null
/** 被清过失败冷却的引擎 id —— 人按「连一下」时必须清,否则这次点击秒回上次的错,读作「点了没反应」。 */
const cooldownCleared: string[] = []
// B5a 的三个搬树口子被调用的入参(这一层只负责**把它们接上**,搬没搬得动是 projects.ts/registry 的事)。
const treeStatCalls: Array<{ id: string; dir: string }> = []
const treeMoveCalls: Array<{ id: string; o: unknown }> = []
const treeRmCalls: Array<{ id: string; dir: string }> = []

// registry:'local' 与 'colima' 是已知记录,'broken' 是记录在但 driver 一取就抛(远程未实现那种)。
vi.mock('./harness/registry', () => ({
  // 从假表读 —— 回包里那份 `harnesses` 必须是**这一刻**的表(成功=写完之后,失败=没动的现状),
  // 读一份写死的常量就永远看不出「删失败却把那条从列表里划掉」这类错。
  listHarnesses: () => table.map((h) => ({ ...h })),
  forgetHarnessRuntime: (id: string, was?: Rec) => {
    forgotten.push(id)
    forgottenWas.push({ id, ...(was ? { was } : {}) })
  },
  restartVm: (id: string) => restarted.push(id),
  // 带上 location/name:`harness:probe` 要靠 location 分本机/远程,失败那句要报名字。
  getHarness: (id: string) =>
    id === 'colima' || id === 'broken'
      ? { id, name: id === 'colima' ? 'Colima 执行节点' : '坏节点', location: 'remote' }
      : id === 'local'
        ? { id, name: '本机 Claude Code', location: 'local' }
        : table.find((h) => h.id === id && h.transport),
  capsForHarness: (id: string) => {
    if (id === 'broken' || id === 'colima') throw new Error('driver 未实现(H4)')
    return ALL_GREEN
  },
  remoteRuntimeProblem: async (id: string) => {
    problemCalls.push(id)
    return runtimeProblem
  },
  remoteCwdRoot: async (id: string) => {
    rootCalls.push(id)
    return id === 'colima' ? VM_ROOT : null
  },
  // ⚠️ 少了这一条,同款报错是 "No export is defined on the mock" —— 而且**全量跑才炸、
  //    单跑不复现**(模块图的加载顺序不同)。
  liveRemoteCwdRoot: (id: string) => {
    liveCalls.push(id)
    return liveRoot
  },
  // 人按「连一下」之前要先清失败冷却(见 harness-ipc.ts 的 `harness:probe`)。这里只要存在即可 ——
  // 「清了没」由 colima-node / registry 那两组盯,这一组盯的是分发。
  clearRemoteDownCooldown: (id: string) => cooldownCleared.push(id),
  // listRemoteDir:记录入参。dir 以 '/out' 开头 = 装作那头拒答(越界/不存在),回 null。
  listRemoteDir: async (id: string, dir?: string) => {
    lsCalls.push({ id, dir })
    if (dir?.startsWith('/out')) return null
    const at = dir ?? VM_ROOT
    return { root: VM_ROOT, dir: at, parent: at === VM_ROOT ? null : VM_ROOT, dirs: ['proj'], truncated: false }
  },
  // ⚠️ B5a 的三个搬树口子:`harness:set-for-project` 会把前两个**当函数值**装进
  //    `deps` 递给存储层,所以少一条就是 "No export is defined on the mock",而且是在
  //    set-for-project 那一整组上炸(和 liveRemoteCwdRoot 当初那次同款)。
  remoteTreeStat: async (id: string, dir: string) => {
    treeStatCalls.push({ id, dir })
    return null
  },
  moveRemoteTree: async (id: string, o: unknown) => {
    treeMoveCalls.push({ id, o })
    return { ok: true, files: 0, bytes: 0 }
  },
  removeRemoteTree: async (id: string, dir: string) => {
    treeRmCalls.push({ id, dir })
    return { ok: true }
  }
}))

// projects:setProjectHarness 已知项目回一份假列表,未知项目回 projects:null。记录被调用的入参
// (含**第三个** —— 沙箱根:它传没传下去就是这层的全部价值)。
const setCalls: Array<{ id: string; harnessId: string; root?: string | null }> = []
// addRemoteProject:记录入参;dir 以 '/bad' 开头时装作存储层拒了(回 null)。
const addCalls: Array<{ dir: string; harnessId: string; name?: string }> = []
// 第四参(会话迁移的确认位)单独记一条 —— 混进 setCalls 会把上面那些 toEqual 全弄乱。
const optCalls: Array<unknown> = []
vi.mock('./projects', () => ({
  setProjectHarness: (id: string, harnessId: string, root?: string | null, opts?: unknown) => {
    setCalls.push({ id, harnessId, root })
    optCalls.push(opts)
    if (id !== 'pA' && id !== 'pAsk') return { projects: null, reason: '找不到这个项目' }
    // 'pAsk' 装作「有历史可搬」:没带确认位就只回账单,一个字节都不改(两段式的第一段)。
    if (id === 'pAsk' && !(opts as { confirmMigration?: boolean } | undefined)?.confirmMigration) {
      return {
        projects: null,
        needsConfirm: {
          from: '/old',
          to: '/new',
          sessions: 2,
          files: 3,
          hasMemory: true,
          fromEngine: '本机 Claude Code',
          toEngine: 'colima',
          sameRuntime: true
        }
      }
    }
    return {
      projects: {
        projects: [{ id: 'pA', name: 'A', kind: 'opened', dir: '/tmp/A', harnessId }],
        currentProjectId: 'pA'
      }
    }
  },
  addRemoteProject: (dir: string, harnessId: string, name?: string) => {
    addCalls.push({ dir, harnessId, name })
    return dir.startsWith('/bad') ? null : { id: 'rZ', name: name ?? 'work', kind: 'opened', dir, harnessId }
  },
  listProjects: () => ({ projects: [{ id: 'rZ', name: 'work', kind: 'opened', dir: '/w', harnessId: 'colima' }], currentProjectId: 'general' }),
  // 这一份不验 fs/git 分流,恒 null 即忠实。⚠️ 但**必须有这一格**:任何走到 git-run 的
  // `runOnce` / terminal 的 `startTerm` 的路径都会问它一句,少了就抛
  // "No export is defined on the mock" ——**全量跑才炸,单跑不一定复现**。
  remoteHarnessForPath: () => null
}))

// ── B5b:路径改写两条 IPC 的两个接缝 ──────────────────────────────────────────────────
// `./fs-ipc` 整个 mock 掉:那边的 `rewriteIoFor` 是「本机还是远端」的唯一判断点,拉真的进来就得
// 连 realpathSync / watch / dialog 一起拉。这一层只关心两件事 —— io **拿不到**的时候会怎么样、
// 以及它被问的是不是那个 projectId。
//
// ⚠️ 但 `./tree-migrate` **刻意不 mock**:那份 `movedPaths` 记忆正是这两条 IPC 的 from/to 来源,
//    桩掉它就等于把「from/to 不来自渲染层」这条唯一要钉的东西一起桩掉了。`./path-rewrite` 同理
//    不 mock —— 走真代码,内存 io 给它真文件,于是"改了没"看得见。
const OLD = '/Users/me/code/proj'
const NEW = '/home/vmuser/selena-node/work/proj'
/** `rewriteIoFor` 被问到过的 projectId。 */
const ioAsked: string[] = []
/** 内存里的"项目文件":相对路径 → 内容。改写会真写进来。 */
const disk = new Map<string, string>()
/** true = 装作这个项目认不出来(fs-ipc 那头 `targetFor` 回 null:目录没了 / 引擎不在)。 */
let ioMissing = false
vi.mock('./fs-ipc', () => ({
  rewriteIoFor: (pid: unknown) => {
    ioAsked.push(String(pid))
    if (ioMissing) return null
    return {
      // 裸子串匹配、没有边界判断 —— 真的 `searchIn` 就是这样。边界那一刀在 path-rewrite 里,
      // 这里做成宽的才能让「搜索多给的候选被真读那一步剔掉」这条在这层也成立。
      search: async (q: string) => ({
        hits: [...disk].filter(([, c]) => c.includes(q)).map(([path]) => ({ path, line: 1, preview: '' })),
        truncated: false
      }),
      read: async (rel: string) => {
        const content = disk.get(rel)
        return content === undefined
          ? null
          : { content, truncated: false, binary: false, bytes: content.length, mtime: 7 }
      },
      write: async (rel: string, content: string) => {
        disk.set(rel, content)
        return { ok: true, conflict: false, mtime: 8 }
      }
    }
  }
}))

// 向导那几步真去做事的函数(起 VM / 推 bundle / 登录)。这一层只管**做完之后断谁**,所以只替掉动手的
// 那几个;「VM 本来就在跑」的判据和规格校验用真的。
const vmResult = vi.fn(async (): Promise<ProvisionResult> => ({ ok: true, command: 'colima start', output: 'done' }))
/** 部署那一刻,整台机器停过几次 —— 先停再装,顺序反了等于没重装。 */
const deployed: Array<{ id: string; restartedBefore: number }> = []
const authCalls: unknown[][] = []
let authStatusOk = true
/** 装节点之前那一问的回话(没登 Claude → 一份失败回包;null = 可以装)。 */
let deployBlock: ProvisionResult | null = null
vi.mock('./harness/colima-provision', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./harness/colima-provision')>()),
  startVm: () => vmResult(),
  deployBlocked: async () => deployBlock,
  deployNode: async (h: Harness) => {
    deployed.push({ id: h.id, restartedBefore: restarted.length })
    return { ok: true, command: '', output: '' }
  },
  checkAuthStatus: async () => ({ ok: authStatusOk, command: '', output: '' }),
  submitAuthCode: async (...a: unknown[]) => {
    authCalls.push(['submit', ...a])
    return { ok: true, command: '', output: '' }
  },
  cancelAuth: (...a: unknown[]) => authCalls.push(['cancel', ...a])
}))

/** 问节点上的引擎那三件事:调了哪个、带了什么。真怎么问在 remote-engine.test.ts。 */
const nodeEngineCalls: Array<{ fn: string; args: unknown[] }> = []
vi.mock('./harness/remote-engine', () => {
  const spy = (fn: string) => async (...args: unknown[]) => {
    nodeEngineCalls.push({ fn, args })
    return { 回自: fn }
  }
  return { remoteEngineStatus: spy('status'), remoteEngineInstall: spy('install'), remoteEngineLogin: spy('login') }
})

/** 真的那份会去跑 npm,一定要桩掉。 */
const cursorInstalls: string[] = []
vi.mock('./harness/cursor-local', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./harness/cursor-local')>()),
  installCursorLocal: () => (cursorInstalls.push('start'), { phase: 'installing' }),
  cursorInstallState: () => (cursorInstalls.push('state'), null)
}))

const { rememberMovedPaths, resetMovedPaths } = await import('./tree-migrate')
const { registerHarnessHandlers } = await import('./harness-ipc')
const { openCoreTerminal } = await import('./core-terminal')
registerHarnessHandlers()

const call = (ch: string, ...args: unknown[]): unknown => handlers.get(ch)?.({}, ...args)

beforeEach(() => {
  setCalls.length = 0
  optCalls.length = 0
  addCalls.length = 0
  rootCalls.length = 0
  problemCalls.length = 0
  runtimeProblem = null
  nodeEngineCalls.length = 0
  lsCalls.length = 0
  liveCalls.length = 0
  liveRoot = null
  cooldownCleared.length = 0
  patchCalls.length = 0
  forgotten.length = 0
  forgottenWas.length = 0
  restarted.length = 0
  deployed.length = 0
  authCalls.length = 0
  authStatusOk = true
  deployBlock = null
  resetTable()
  ioAsked.length = 0
  disk.clear()
  ioMissing = false
  resetMovedPaths()
})

describe('harness:list', () => {
  it('列出注册表里的记录', () => {
    expect((call('harness:list') as Array<{ id: string }>).map((h) => h.id)).toEqual([
      'local',
      'colima',
      'spare',
      'extra'
    ])
  })
})

describe('harness:caps', () => {
  it('缺省(不传 id)= 本机全绿', () => {
    expect(call('harness:caps', undefined)).toEqual(ALL_GREEN)
  })
  it('空串也当本机', () => {
    expect(call('harness:caps', '')).toEqual(ALL_GREEN)
  })
  it('坏/未实现的 harness 不抛给页面,安全回落到本机能力', () => {
    expect(() => call('harness:caps', 'broken')).not.toThrow()
    expect(call('harness:caps', 'broken')).toEqual(ALL_GREEN)
  })
})

describe('harness:set-for-project', () => {
  /** handler 现在是 async(切到远程要先把节点叫起来问沙箱根),统一 await。 */
  const set = (
    projectId: unknown,
    harnessId: unknown,
    confirmMigration?: unknown,
    /** B5a 的第五参(moveFiles / exclude / localDest)。**必须真的转发** —— 少接这一位的话
     *  下面那几条"只认 true / 不合形状整条不出现"全都在测同一个 undefined,恒绿。 */
    opts?: unknown
  ): Promise<{ projects: unknown; reason?: string; needsConfirm?: { files: number } }> =>
    Promise.resolve(call('harness:set-for-project', projectId, harnessId, confirmMigration, opts)) as Promise<{
      projects: unknown
      reason?: string
      needsConfirm?: { files: number }
    }>

  it('非字符串入参一律拒,且不落库', async () => {
    for (const args of [[42, 'local'], ['pA', 42], ['', 'local'], ['pA', '']] as const) {
      const r = await set(args[0], args[1])
      expect(r.projects).toBeNull()
      expect(r.reason).toBeTruthy() // 裸 null 的时代页面只能瞎猜一句,现在必须说得出话
    }
    expect(setCalls).toHaveLength(0)
  })
  it('未知 harnessId 直接拒(绝不把项目绑到不存在的执行面),不落库', async () => {
    const r = await set('pA', 'ghost')
    expect(r.projects).toBeNull()
    expect(r.reason).toContain('ghost')
    expect(setCalls).toHaveLength(0)
  })
  it("'local' 恒合法(它是安全网),会落库", async () => {
    await set('pA', 'local')
    expect(setCalls).toEqual([{ id: 'pA', harnessId: 'local', root: null }])
  })
  it('已知非本机 harness 会落库', async () => {
    const r = (await set('pA', 'colima')) as { projects: { currentProjectId: string } | null }
    expect(setCalls).toEqual([{ id: 'pA', harnessId: 'colima', root: VM_ROOT }])
    expect(r.projects?.currentProjectId).toBe('pA')
  })
  it('未知 projectId 由 setProjectHarness 判 → projects:null', async () => {
    const r = await set('nope', 'colima')
    expect(r.projects).toBeNull()
    expect(setCalls).toEqual([{ id: 'nope', harnessId: 'colima', root: VM_ROOT }]) // 校验通过了,是存储层拒的
  })

  // ── 沙箱根这一步(H4h 那个报错的修法所在)────────────────────────────────────────
  it('★★ 切到远程 → 先问出那台引擎的沙箱根,再把它传给存储层', async () => {
    await set('pA', 'colima')
    expect(rootCalls).toEqual(['colima'])
    expect(setCalls[0].root).toBe(VM_ROOT) // 不传下去,dir 就搬不了 ⇒ 远端一定拒
  })

  it('★ 那台机器跑不了这条记录的引擎 → 原话报出来,什么都不改', async () => {
    runtimeProblem = '这台机器上的节点程序还不会跑 Codex'
    const r = await set('pA', 'colima')
    expect(r).toEqual({ projects: null, reason: '这台机器上的节点程序还不会跑 Codex' })
    expect(problemCalls).toEqual(['colima'])
    expect(setCalls).toHaveLength(0)
  })

  it('★ 切回本机 → **不去**起隧道问根(切回来不该顺手拉一条 SSH)', async () => {
    await set('pA', 'local')
    expect(rootCalls).toHaveLength(0)
    expect(problemCalls).toHaveLength(0)
    expect(setCalls[0].root).toBeNull()
  })

  it('★ 问不出根(节点起不来)→ 照样只走存储层那一处 fail-closed,root 传 null', async () => {
    // 'broken' 是已知记录(getHarness 认)但不是**远程**记录 ⇒ isRemoteHarnessId 为假,不问根。
    // 真正「远程但问不出根」的拒绝逻辑在 setProjectHarness 里,由 projects.test.ts 钉住 ——
    // 这层只保证:拿到什么就原样往下传,绝不自己编一个根。
    await set('pA', 'broken')
    expect(rootCalls).toHaveLength(0)
    expect(setCalls).toEqual([{ id: 'pA', harnessId: 'broken', root: null }])
  })

  // ── 会话迁移的确认位(H4j)──────────────────────────────────────────────────────
  //
  // 这一位决定「要不要真的去改写一堆会话记录」。判据是 `=== true`,而不是真值:忘了传 /
  // 传了别的形状,后果必须是**多问一次**,而不是悄悄把历史搬了(两种失败模式里选看得见的那个)。
  it('★★ 第四参 true → 往下传 confirmMigration: true', async () => {
    await set('pA', 'colima', true)
    expect(optCalls[0]).toMatchObject({ confirmMigration: true, moveFiles: false })
  })

  it('★★ 不传 / 传别的形状 → 一律 false(fail safe:宁可多问一次)', async () => {
    for (const bad of [undefined, null, 'yes', 'true', 1, {}, ['true']]) {
      optCalls.length = 0
      await set('pA', 'colima', bad)
      expect(optCalls[0]).toMatchObject({ confirmMigration: false, moveFiles: false })
    }
  })

  // ── B5a 的第五参:搬文件那几位 ─────────────────────────────────────────────────
  //
  // `moveFiles` 和确认位是**两件事**:点头只是"允许动",搬文件是"真的动"。这层的判据同样是
  // `=== true` —— 忘了传 / 传别的形状,后果必须是「只换绑定」(看得见、能补救),而不是悄悄
  // 把一棵几万文件的树搬走。
  it('★★ moveFiles 只认真正的 true;别的形状一律当没说', async () => {
    for (const [given, want] of [
      [{ moveFiles: true }, true],
      [{ moveFiles: 'true' }, false],
      [{ moveFiles: 1 }, false],
      [{}, false],
      [undefined, false]
    ] as Array<[unknown, boolean]>) {
      optCalls.length = 0
      await set('pA', 'colima', true, given)
      expect((optCalls[0] as { moveFiles: boolean }).moveFiles).toBe(want)
    }
  })

  it('exclude 只认数组、localDest 只认非空字符串;不合形状的**整条不出现**(而不是塞个空值)', async () => {
    optCalls.length = 0
    await set('pA', 'colima', true, { exclude: ['dist'], localDest: '/Users/x/code' })
    expect(optCalls[0]).toMatchObject({ exclude: ['dist'], localDest: '/Users/x/code' })

    optCalls.length = 0
    await set('pA', 'colima', true, { exclude: 'dist', localDest: '   ' })
    expect(optCalls[0]).not.toHaveProperty('exclude')
    expect(optCalls[0]).not.toHaveProperty('localDest')
  })

  it('★★ 搬运通道被接上了(deps 的两个口子是函数)—— 缺了它,存储层只会说「这次搬不了」', async () => {
    optCalls.length = 0
    await set('pA', 'colima', true, { moveFiles: true })
    const deps = (optCalls[0] as { deps?: { statRemote?: unknown; moveRemote?: unknown } }).deps
    expect(typeof deps?.statRemote).toBe('function')
    expect(typeof deps?.moveRemote).toBe('function')
  })

  it('★ 账单(needsConfirm)原样透传回页面 —— 这层不许把它抹平成一句失败', async () => {
    const ask = await set('pAsk', 'colima')
    expect(ask.projects).toBeNull()
    expect(ask.needsConfirm).toMatchObject({ files: 3, sessions: 2, hasMemory: true, sameRuntime: true })
    expect(ask.reason).toBeUndefined() // 它不是错误,页面得能分清"等你点头"和"这事办不成"

    const done = await set('pAsk', 'colima', true)
    expect(done.projects).not.toBeNull()
    expect(done.needsConfirm).toBeUndefined()
  })
})

describe('harness:add-remote-project', () => {
  it('已知远程 harness + 绝对路径 → 落库,回一份新的项目列表', () => {
    const r = call('harness:add-remote-project', '/home/vmuser/work', 'colima', '活') as {
      currentProjectId: string
    } | null
    expect(addCalls).toEqual([{ dir: '/home/vmuser/work', harnessId: 'colima', name: '活' }])
    expect(r?.currentProjectId).toBe('general') // 登记不切当前项目
  })

  it('名字非字符串就当没给(交给存储层用 basename),不因此整条拒掉', () => {
    expect(call('harness:add-remote-project', '/home/vmuser/work', 'colima', 42)).not.toBeNull()
    expect(addCalls).toEqual([{ dir: '/home/vmuser/work', harnessId: 'colima', name: undefined }])
  })

  it('★ 本机 harness 走这条一律拒(那会登记一个宿主上不存在的本机项目),不落库', () => {
    expect(call('harness:add-remote-project', '/home/vmuser/work', 'local')).toBeNull()
    expect(addCalls).toHaveLength(0)
  })

  it('★ 未知 harnessId、非字符串入参一律拒,不落库', () => {
    expect(call('harness:add-remote-project', '/home/vmuser/work', 'ghost')).toBeNull()
    expect(call('harness:add-remote-project', 42, 'colima')).toBeNull()
    expect(call('harness:add-remote-project', '/home/vmuser/work', 42)).toBeNull()
    expect(addCalls).toHaveLength(0)
  })

  it('存储层拒了(路径不合法)→ null,不回一份列表让页面以为成了', () => {
    expect(call('harness:add-remote-project', '/bad', 'colima')).toBeNull()
    expect(addCalls).toHaveLength(1) // 校验通过了,是存储层拒的
  })
})

// ── harness:list-dir(H4i:挑一个在那台引擎上的目录)────────────────────────────
//
// 这层的全部价值是两件事:① 该拒的当场拒掉、**一次也不去打扰那台引擎**;② 失败一律带**人话
// 原因** —— 空目录树和「问不出来」在屏幕上长得一样,而误读的代价是人手输一个路径去撞沙箱闸。
//
// 变异验证(要真跑一遍确认变红):
//   ④ 把 `!isRemoteHarnessId(harnessId)` 那条去掉 → 「本机引擎走这条直接拒」变红(会打扰引擎)。
//   ⑤ 把 dir 的绝对路径校验去掉 → 「相对路径当场拒」变红。
//   ⑥ 把失败分支的 reason 去掉(只回 {listing:null})→ 三条 reason 断言全红。
describe('harness:list-dir', () => {
  const ls = (harnessId: unknown, dir?: unknown): Promise<{ listing: unknown; reason?: string }> =>
    Promise.resolve(call('harness:list-dir', harnessId, dir)) as Promise<{ listing: unknown; reason?: string }>

  it('已知远程引擎 + 不带 dir → 回沙箱根那一页', async () => {
    const r = await ls('colima')
    expect(r.listing).toMatchObject({ root: VM_ROOT, dir: VM_ROOT, parent: null })
    expect(r.reason).toBeUndefined()
    expect(lsCalls).toEqual([{ id: 'colima', dir: undefined }])
  })

  it('带一个绝对路径 → 原样传下去(是否越界由**节点**判,这层不抄那份规矩)', async () => {
    await ls('colima', `${VM_ROOT}/proj`)
    expect(lsCalls).toEqual([{ id: 'colima', dir: `${VM_ROOT}/proj` }])
  })

  it('★ 本机引擎走这条一律拒,且一次也不打扰引擎', async () => {
    const r = await ls('local')
    expect(r.listing).toBeNull()
    expect(r.reason).toContain('打开文件夹') // 得告诉人本机该走哪条路
    expect(lsCalls).toHaveLength(0)
  })

  it('★ 未知引擎 / 非字符串 / 空串 → 拒,不打扰引擎', async () => {
    for (const id of ['ghost', 42, '', undefined]) {
      const r = await ls(id)
      expect(r.listing).toBeNull()
      expect(r.reason).toBeTruthy()
    }
    expect(lsCalls).toHaveLength(0)
  })

  it('★ dir 不是绝对路径(相对路径/非字符串)→ 当场拒,不打扰引擎', async () => {
    for (const dir of ['proj', '../etc', 42]) {
      const r = await ls('colima', dir)
      expect(r.listing).toBeNull()
      expect(r.reason).toContain('绝对路径')
    }
    expect(lsCalls).toHaveLength(0)
  })

  it('★ 那头拒答 → listing:null,而且原因里带上是**哪个**目录(人才知道该退回哪儿)', async () => {
    const r = await ls('colima', '/out/side')
    expect(r.listing).toBeNull()
    expect(r.reason).toContain('/out/side')
    expect(lsCalls).toHaveLength(1) // 校验过了,是那头拒的
  })
})

// ── harness:probe(§6 工具条那颗连接灯)──────────────────────────────────────────
//
// 这一条的全部价值是**默认零副作用**:不带 `connect` 时只读缓存,不去把执行节点叫起来
// (推 bundle、起 ssh、等 health,首次十几秒)。一颗"看一眼状态"的灯顺手把一台 VM 叫起来,
// 是最坏的那种副作用 —— 人只是把浮层点开了。
//
// 变异验证(要真跑一遍确认变红):
//   ⑨ 把 `connect !== true` 那个分支删掉、恒走 `remoteCwdRoot` → 「默认只读缓存」变红
//      (rootCalls 里会出现一条,那就是被叫起来的那台 VM)。
//   ⑩ 把未知 id 的兜底从「按本机报」改成 `live: false` → 「未知 id 按本机报」变红:
//      本机永远是活的,而未知 id 一律回落本机(和 safeCaps / 项目绑定同一条口径)。
describe('harness:probe', () => {
  type Probe = { local: boolean; live: boolean; cwdRoot: string | null; reason?: string }
  const probe = (id?: unknown, connect?: unknown): Promise<Probe> =>
    call('harness:probe', id, connect) as Promise<Probe>

  it('★ 默认只读缓存 —— 一个字节的连接动作都不做', async () => {
    liveRoot = VM_ROOT
    const r = await probe('colima')
    expect(r).toEqual({ local: false, live: true, cwdRoot: VM_ROOT })
    expect(liveCalls).toEqual(['colima'])
    expect(rootCalls).toHaveLength(0) // ← 没有把那台 VM 叫起来
  })

  it('缓存里没有 → live:false,但**不带 reason**(「还没连上」不是「连不上」)', async () => {
    const r = await probe('colima')
    expect(r).toEqual({ local: false, live: false, cwdRoot: null })
    expect(r.reason).toBeUndefined()
    expect(rootCalls).toHaveLength(0)
  })

  it('本机引擎:恒活,而且连缓存都不问 —— 它就是这个进程', async () => {
    const r = await probe('local')
    expect(r).toEqual({ local: true, live: true, cwdRoot: null })
    expect(liveCalls).toHaveLength(0)
    expect(rootCalls).toHaveLength(0)
  })

  it('未知 id 也按本机报(未知一律回落本机,和 safeCaps 同一条口径)', async () => {
    const r = await probe('nope')
    expect(r).toEqual({ local: true, live: true, cwdRoot: null })
  })

  it('id 不是字符串 / 空:拒,并说人话', async () => {
    for (const bad of [undefined, '', 42, {}]) {
      const r = await probe(bad)
      expect(r.live).toBe(false)
      expect(r.reason).toBeTruthy()
    }
    expect(liveCalls).toHaveLength(0)
    expect(rootCalls).toHaveLength(0)
  })

  it('connect: true 才真去连,连上了报它的沙箱根', async () => {
    const r = await probe('colima', true)
    expect(r).toEqual({ local: false, live: true, cwdRoot: VM_ROOT })
    expect(rootCalls).toEqual(['colima'])
  })

  // 人按下「连一下」= 明确要求重试,所以先把 30 秒失败冷却清掉再连。不清的话冷却窗口内这次点击
  // 会秒回上一次的错误 —— 界面上读作「点了没反应」。而**只读缓存那几条一次都不该清**(冷却正是
  // 给背景路径省那 12 秒的)。
  it('★ connect: true 之前先清失败冷却;只读缓存那条一次都不清', async () => {
    await probe('colima', true)
    expect(cooldownCleared).toEqual(['colima'])
    cooldownCleared.length = 0
    liveRoot = VM_ROOT
    await probe('colima')
    expect(cooldownCleared).toHaveLength(0)
  })

  it('connect: true 连不上 → 原因里带引擎名 + 两条真能走的检查路(VM 在不在跑、端口撞没撞)', async () => {
    const r = await probe('broken', true)
    expect(r.live).toBe(false)
    expect(r.reason).toContain('坏节点')
    expect(r.reason).toContain('colima list')
    expect(r.reason).toContain('端口')
  })

  it('connect 传别的形状一律按「只读」办 —— 判据松一格就等于默认会叫 VM 起来', async () => {
    await probe('colima', 'true')
    await probe('colima', 1)
    expect(rootCalls).toHaveLength(0)
  })
})

describe('harness:engine-install*(由 Selena 装的引擎)', () => {
  it('Cursor:开始装 / 问进度各走各的', async () => {
    expect(await call('harness:engine-install', 'cursor')).toEqual({ phase: 'installing' })
    expect(await call('harness:engine-install-state', 'cursor')).toBeNull()
    expect(cursorInstalls).toEqual(['start', 'state'])
  })

  it('不归 Selena 装的引擎、认不出的名字:回 null,什么都不跑', async () => {
    cursorInstalls.length = 0
    for (const bad of ['codex', 'claude-code', 'nope', '__proto__', undefined, 1]) expect(await call('harness:engine-install', bad)).toBeNull()
    expect(cursorInstalls).toEqual([])
  })
})

describe('harness:node-engine*(引擎在执行节点上:状态 / 安装 / 登录)', () => {
  it('★ 三条各走各的,回答原样带回;登录用的是应用内那块终端', async () => {
    expect(await call('harness:node-engine', 'vm', true)).toEqual({ 回自: 'status' })
    expect(await call('harness:node-engine-install', 'vm')).toEqual({ 回自: 'install' })
    expect(await call('harness:node-engine-login', 'vm')).toEqual({ 回自: 'login' })
    expect(nodeEngineCalls).toEqual([
      { fn: 'status', args: ['vm', true] },
      { fn: 'install', args: ['vm'] },
      { fn: 'login', args: ['vm', openCoreTerminal] }
    ])
  })

  it('★ 「只看一眼」(不叫醒节点)那一位只认真正的 true,别的形状当没传', async () => {
    for (const bad of [undefined, false, 'true', 1, {}]) await call('harness:node-engine', 'vm', bad)
    expect(nodeEngineCalls.map((c) => c.args[1])).toEqual([false, false, false, false, false])
  })

  it('id 不是字符串 ⇒ 当空串递下去(那头认不出这条记录,回一句话),不把对象 / 数字往下传', async () => {
    for (const ch of ['harness:node-engine', 'harness:node-engine-install', 'harness:node-engine-login']) {
      for (const bad of [undefined, null, 42, { id: 'vm' }]) await call(ch, bad)
    }
    expect(nodeEngineCalls).toHaveLength(12)
    expect(nodeEngineCalls.every((c) => c.args[0] === '')).toBe(true)
  })
})

// ── 增 / 改 / 删一台引擎(§3)───────────────────────────────────────────────────────
//
// 回包的形状本身是不变式(`HarnessMutateOutcome`):`harnesses` **成功失败都带**当下真实的表。
// 「删失败却把那条从列表里划掉」是比不报错更糟的一种错 —— 人会以为删掉了,下次打开又看见它。
type Mut = { ok: boolean; error?: string; harnesses: Array<{ id: string }>; blockedBy?: Array<{ name: string }> }
const ids = (r: Mut): string[] => r.harnesses.map((h) => h.id)

describe('harness:create', () => {
  it('登记一条新记录,并驱逐同 id 的旧运行时缓存', () => {
    const r = call('harness:create', { id: 'nb', name: '新的', runtime: 'claude-code', location: 'local' }) as Mut
    expect(r.ok).toBe(true)
    expect(ids(r)).toContain('nb')
    // ★ 同一个 id 删了又建(改端口最省的路子就是删了重建)时,缓存里那条旧 driver / 隧道还在,
    //   新记录一句话都发不出去 —— 而且不报错。
    expect(forgotten).toEqual(['nb'])
  })

  it('★ store 拒了(撞 id)→ ok:false + 人话原因,且不驱逐缓存(那会白拆一条好隧道)', () => {
    const r = call('harness:create', { id: 'colima', name: '重名' }) as Mut
    expect(r.ok).toBe(false)
    expect(r.error).toContain('colima')
    expect(forgotten).toHaveLength(0)
    expect(ids(r)).toEqual(['local', 'colima', 'spare', 'extra']) // 失败 → 回真实现状
  })
})

describe('harness:update', () => {
  // ── 按**真正变了什么**决定断多大范围 ──
  // 一台 VM 上几条引擎记录共用一条隧道:停隧道 = 那台机器上每个引擎正在跑的会话都断。
  // 所以改个名字不许断任何东西,改端口必须整台重来,只属于这一条的(账号层、宿主执行)只断自己。
  const T = { kind: 'colima', profile: 'box', localPort: 60790 } as const
  const onBox = (over: Partial<Harness> = {}): void => {
    table = table.map((h) => (h.id === 'extra' ? { ...h, transport: T, ...over } : h))
  }

  it('★ 改名 / 设默认 / VM 规格 → 落库,一条连接都不断', () => {
    onBox()
    const r = call('harness:update', 'extra', { name: '改过的名字' }) as Mut
    expect(r.ok).toBe(true)
    expect(patchCalls).toEqual([{ id: 'extra', patch: { name: '改过的名字' } }])
    call('harness:update', 'extra', { isDefault: true })
    call('harness:update', 'extra', { vmSpec: { cpu: 8, memory: 16, disk: 100 } })
    // 编辑表单每次整份交上来:端口没动也带着 transport,那不算改了连接
    call('harness:update', 'extra', { name: '再改', transport: { ...T } })
    expect(patchCalls).toHaveLength(4)
    expect(forgotten).toEqual([])
    expect(restarted).toEqual([])
  })

  it('★ 改端口 / git → 整台机器重来(隧道的参数是起的那一刻定的)', () => {
    onBox()
    call('harness:update', 'extra', { transport: { ...T, localPort: 60791 } })
    expect(restarted).toEqual(['extra'])
    call('harness:update', 'extra', { git: { mode: 'agent' } })
    expect(restarted).toEqual(['extra', 'extra'])
    expect(forgotten).toEqual([])
  })

  it('★ 账号层 / 宿主执行 → 只断自己那条', () => {
    onBox()
    call('harness:update', 'extra', { layer: { accountId: 'acc' } })
    call('harness:update', 'extra', { hostExec: true })
    expect(forgotten).toEqual(['extra', 'extra'])
    expect(restarted).toEqual([])
  })

  it('★ 换到另一台机器 → 只挪走自己,并把改之前那条递下去(靠它才知道原来是哪台)', () => {
    onBox()
    call('harness:update', 'extra', { transport: { kind: 'colima', profile: 'other', localPort: 60795 } })
    expect(restarted).toEqual([])
    expect(forgottenWas).toEqual([{ id: 'extra', was: expect.objectContaining({ transport: T }) }])
  })

  it('没说改哪台(非字符串/空串)→ 拒,一个字节都不写', () => {
    for (const bad of [undefined, null, 42, '']) {
      const r = call('harness:update', bad, { name: 'x' }) as Mut
      expect(r.ok).toBe(false)
      expect(r.error).toBeTruthy()
    }
    expect(patchCalls).toHaveLength(0)
    expect(forgotten).toHaveLength(0)
  })

  it('★★ pickPatch:`isDefault` 只认真正的布尔 —— 字符串 \'false\' 摘不进 patch', () => {
    // 不摘的后果不是"多写一个字段",而是**语义反了**:'false' 是真值,store 那边
    // `if (patch.isDefault)` 会把「取消默认」执行成「设为默认」。
    call('harness:update', 'extra', { isDefault: 'false' })
    expect(patchCalls[0].patch).toEqual({})
    patchCalls.length = 0
    call('harness:update', 'extra', { isDefault: false })
    expect(patchCalls[0].patch).toEqual({ isDefault: false })
  })

  it('★ pickPatch:名字必须是字符串;`null` 与缺席的区别原样保留(缺席=不动,null=清掉)', () => {
    call('harness:update', 'extra', { name: 42, layer: null })
    expect(patchCalls[0].patch).toEqual({ layer: null }) // name 被丢掉,layer 的 null 留着
    patchCalls.length = 0
    call('harness:update', 'extra', {})
    expect(patchCalls[0].patch).toEqual({}) // 什么都没说 = 什么都不动
  })

  it('patch 不是对象(字符串/数字/null)也不炸,摘成空 patch', () => {
    for (const raw of ['x', 42, null, undefined]) {
      patchCalls.length = 0
      expect(() => call('harness:update', 'extra', raw)).not.toThrow()
      expect(patchCalls[0].patch).toEqual({})
    }
  })

  it('★ pickPatch:`vmSpec` 照 transport 的规矩摘 —— 缺席=不动、null=清掉、内容交给 store 校验', () => {
    call('harness:update', 'extra', { vmSpec: { cpu: 8, memory: 32, disk: 200 } })
    expect(patchCalls[0].patch).toEqual({ vmSpec: { cpu: 8, memory: 32, disk: 200 } })
    patchCalls.length = 0
    call('harness:update', 'extra', { vmSpec: null })
    expect(patchCalls[0].patch).toEqual({ vmSpec: null })
  })

  it('★ store 拒了 → 不驱逐缓存', () => {
    const r = call('harness:update', 'ghost', { name: 'x' }) as Mut
    expect(r.ok).toBe(false)
    expect(forgotten).toHaveLength(0)
    expect(restarted).toHaveLength(0)
  })
})

// 三道闸(§3.1)。它们是这一层**唯一**拦得住的地方:store 要查「有没有项目绑着」就得 import
// projects.ts,而 projects.ts 已经 import store —— 成环。
describe('harness:delete 的三道闸', () => {
  it('★ 第一道:内建引擎删不掉(它是所有兜底路径的落点)', () => {
    const r = call('harness:delete', 'local') as Mut
    expect(r.ok).toBe(false)
    expect(r.error).toContain('本机节点')
    expect(ids(r)).toContain('local')
    expect(forgotten).toHaveLength(0)
  })

  it('★★ 第二道:还有项目绑在它上面 → 拒,并把是**哪几个**项目回出来', () => {
    const r = call('harness:delete', 'colima') as Mut
    expect(r.ok).toBe(false)
    // 只说一句「还有项目绑着」等于让人一个个项目去翻。
    expect(r.blockedBy).toEqual([{ id: 'rZ', name: 'work' }])
    expect(r.error).toContain('Colima 执行节点')
    expect(ids(r)).toContain('colima') // 拒了就得还在表里
  })

  it('★ 第三道:它是默认引擎 → 先指定另一台', () => {
    const r = call('harness:delete', 'spare') as Mut
    expect(r.ok).toBe(false)
    expect(r.error).toContain('默认')
    expect(r.blockedBy).toBeUndefined() // 这条不是"被项目挡住",别给人一份空名单
  })

  it('★ 顺序:项目那道闸要在默认那道**之前**报', () => {
    // 一台既是默认、又有项目绑着的引擎,先报哪一条?报重的那件(搬项目)。
    // 反过来的话:人先去改默认引擎,回来才发现真正的障碍是那几个项目 —— 白跑一趟。
    const colima = table.find((h) => h.id === 'colima')
    expect(colima).toBeDefined()
    if (colima) colima.isDefault = true
    const r = call('harness:delete', 'colima') as Mut
    expect(r.blockedBy).toHaveLength(1)
    expect(r.error).toContain('项目')
  })

  it('三道闸都不挡 → 真删掉,并驱逐它的运行时缓存', () => {
    const r = call('harness:delete', 'extra') as Mut
    expect(r.ok).toBe(true)
    expect(ids(r)).toEqual(['local', 'colima', 'spare'])
    // 表里没有它了,它的连接/driver 也不该留着(握的是一条已经不存在的记录)。删之前那条要一起递下去:
    // 这时表里已经查不到它挂在哪台机器上。同一台机器上别的引擎不动。
    expect(forgottenWas).toEqual([{ id: 'extra', was: expect.objectContaining({ id: 'extra', name: '临时节点' }) }])
    expect(restarted).toEqual([])
    // `/` 菜单那份冷启动缓存也按 id 存。不删的后果不是多占几 KB:**harness id 会被复用**,
    // 新引擎的菜单会先列出旧引擎的命令,而那些命令在新机器上可能根本不存在。
    expect(commandsForgotten).toEqual(['extra'])
  })

  it('★ 有后台槽位单独选了这个引擎、而这是本机最后一台 → 拒,点名哪一格;还有第二台就放行', () => {
    slotLayers = { butler: { runtime: 'codex' } }
    try {
      table.push({ id: 'cx1', name: 'Codex 一', runtime: 'codex', location: 'local' } as Rec, { id: 'cx2', name: 'Codex 二', runtime: 'codex', location: 'local' } as Rec)
      expect((call('harness:delete', 'cx1') as Mut).ok).toBe(true)
      const r = call('harness:delete', 'cx2') as Mut
      expect(r.ok).toBe(false)
      expect(r.error).toContain('助理')
      expect(r.error).toContain('Codex')
    } finally {
      slotLayers = {}
    }
  })

  it('没说删哪台 / 表里没有这台 → 拒,不驱逐缓存', () => {
    for (const bad of [undefined, 42, '', 'ghost']) {
      const r = call('harness:delete', bad) as Mut
      expect(r.ok).toBe(false)
      expect(r.error).toBeTruthy()
    }
    expect(forgotten).toHaveLength(0)
    expect(table).toHaveLength(4)
  })
})

// 令牌不再按引擎分桶(设计文档 §1.1④):harness:token-status / harness:set-token
// 这两条 IPC 已经删掉,换成了 account:token-status / account:set-token(见 account-ipc.test.ts)。

// ── 向导(每一步做完之后断谁)────────────────────────────────────────────────────
//
// 向导是从**某一条**引擎记录打开的,但它动的多半是那台机器:重装节点、开机影响那台 VM 上所有引擎;
// 登录 Claude 只影响用 Claude 登录的那条。断多了会掐掉别的引擎正在跑的会话,断少了就还走着旧节点。
describe('harness:provision-*', () => {
  const T = { kind: 'colima', profile: 'box', localPort: 60790 } as const
  beforeEach(() => {
    vmResult.mockReset()
    table.push(
      { id: 'vm-c', name: 'VM', runtime: 'claude-code', location: 'remote', transport: T },
      { id: 'vm-x', name: 'VM · Codex', runtime: 'codex', location: 'remote', transport: T }
    )
  })

  it('★ 重装节点:先让整台机器停下,再装(活着的节点不会重推)', async () => {
    const r = (await call('harness:provision-node', 'vm-x')) as ProvisionResult
    expect(r.ok).toBe(true)
    expect(restarted).toEqual(['vm-x'])
    expect(deployed).toEqual([{ id: 'vm-x', restartedBefore: 1 }])
  })

  // 停机器在前、查登录在后的话,结果是同一句「去登录」,但那台机器上 Codex 正在跑的会话已经断了。
  it('★ 重装节点但没登 Claude:原样回那句话,机器不停、也不去装', async () => {
    deployBlock = { ok: false, command: 'ssh …', output: '', reason: '这台执行节点上没有 Claude 凭据。' }
    expect(await call('harness:provision-node', 'vm-c')).toEqual(deployBlock)
    expect(restarted).toEqual([])
    expect(forgotten).toEqual([])
    expect(deployed).toEqual([])
  })

  it('★ 开 VM:真开了机才整台重来;本来就在跑 / 没开成 → 不断别人正在跑的会话', async () => {
    vmResult.mockResolvedValue({ ok: true, command: 'colima start -p box', output: 'time="…" level=info msg="starting colima [profile=box]"\ndone' })
    await call('harness:provision-vm', 'vm-c', {})
    expect(restarted).toEqual(['vm-c'])
    vmResult.mockResolvedValue({ ok: true, command: 'colima start -p box', output: 'time="…" level=warning msg="already running, ignoring"' })
    await call('harness:provision-vm', 'vm-c', {})
    vmResult.mockResolvedValue({ ok: false, command: 'colima start -p box', output: '', reason: '磁盘不够' })
    await call('harness:provision-vm', 'vm-c', {})
    expect(restarted).toEqual(['vm-c'])
    expect(forgotten).toEqual([])
  })

  it('★ 登录 Claude 成功:只重连这台机器上的 Claude 记录,从哪条打开的向导都一样;没登上谁都不动', async () => {
    authStatusOk = false
    await call('harness:provision-auth-status', 'vm-x')
    expect(forgotten).toEqual([])
    authStatusOk = true
    await call('harness:provision-auth-status', 'vm-x')
    expect(forgotten).toEqual(['vm-c'])
    expect(restarted).toEqual([])
  })

  it('在途的授权按机器认:粘 code / 取消递的是机器键,不是记录 id', async () => {
    await call('harness:provision-auth-code', 'vm-x', 'abc')
    await call('harness:provision-auth-cancel', 'vm-c')
    expect(authCalls).toEqual([
      ['submit', 'colima:box', 'abc'],
      ['cancel', 'colima:box']
    ])
    // 不是 colima 节点 → 说清楚,一步都不走
    const r = (await call('harness:provision-auth-code', 'local', 'abc')) as ProvisionResult
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('不是一台 colima 节点')
    expect(authCalls).toHaveLength(2)
  })
})

// B5b:搬完之后「项目自己文件里写死的旧绝对路径」的扫描与改写。扫描/改写/分类三件事各自有
// path-rewrite.test.ts 钉着,这一层只有四条它独有的东西:
//   ① from/to **来自主进程自己的记忆**(渲染层递不进来);
//   ② 「没搬过」和「扫了一遍是干净的」必须长得不一样(前者 null,后者空 files);
//   ③ 文件清单**逐项挑**,不是有一个坏的就整条判废;
//   ④ io 够不着的时候不能静默回空 —— 那会被读成"扫过了,没问题"。
describe('harness:scan-path-refs / rewrite-path-refs', () => {
  it('★ 没搬过这个项目 → scan 回 null(不是空结果),而且根本不去碰它的文件', async () => {
    // 空 files 的意思是"扫了一遍,干净的";null 的意思是"没有可扫的事"。这两句话不能混。
    expect(await call('harness:scan-path-refs', 'pA')).toBeNull()
    expect(ioAsked).toEqual([])
  })

  it('projectId 摘不干净 → null,一步都不往下走', async () => {
    for (const bad of [undefined, '', 42, null, {}]) {
      expect(await call('harness:scan-path-refs', bad)).toBeNull()
    }
    expect(ioAsked).toEqual([])
  })

  it('★ from/to 是主进程记着的那一对 —— 渲染层只递了一个 projectId', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    disk.set('README.md', `跑起来:cd ${OLD} && npm run dev\n`)
    // 第二、三个参数是"渲染层想指定 from/to"的样子 —— handler 只认第一个,多的一律进不来。
    const scan = (await call('harness:scan-path-refs', 'pA', '/evil/from', '/evil/to')) as {
      from: string
      to: string
      files: Array<{ path: string; cls: string; hits: number }>
    }
    expect(scan.from).toBe(OLD)
    expect(scan.to).toBe(NEW)
    expect(ioAsked).toEqual(['pA'])
    expect(scan.files).toEqual([{ path: 'README.md', cls: 'auto', hits: 1, lines: [{ line: 1, text: `跑起来:cd ${OLD} && npm run dev` }] }])
  })

  it('★ peek 不是 take:扫完还能再扫、还能接着改(那颗按钮不是一次性的)', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    disk.set('README.md', `${OLD}/src\n`)
    expect((await call('harness:scan-path-refs', 'pA')) as { files: unknown[] }).toMatchObject({ files: [{ path: 'README.md' }] })
    expect((await call('harness:scan-path-refs', 'pA')) as { files: unknown[] }).toMatchObject({ files: [{ path: 'README.md' }] })
  })

  it('别的项目问不到(记忆是按 projectId 的)', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    expect(await call('harness:scan-path-refs', 'pOther')).toBeNull()
    expect(ioAsked).toEqual([])
  })

  it('★ 项目的文件够不着 → scan 也回 null,不回一个 0 命中的空结果', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    ioMissing = true
    expect(await call('harness:scan-path-refs', 'pA')).toBeNull()
    expect(ioAsked).toEqual(['pA'])
  })

  it('★ 文件清单逐项挑,不是有一个坏的就整条判废', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    disk.set('README.md', `见 ${OLD}/doc\n`)
    const done = (await call('harness:rewrite-path-refs', 'pA', [
      'README.md',
      42,
      '',
      null,
      { path: 'x' }
    ])) as Array<{ path: string; ok: boolean; replaced: number }>
    expect(done).toEqual([{ path: 'README.md', ok: true, replaced: 1 }])
    // 真的改进去了(替换发生在主进程,不是界面上画个勾)
    expect(disk.get('README.md')).toBe(`见 ${NEW}/doc\n`)
  })

  it('清单里一个字符串都没有 → 空数组,连记忆都不用问', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    for (const bad of [undefined, [], 'README.md', [42, ''], {}]) {
      expect(await call('harness:rewrite-path-refs', 'pA', bad)).toEqual([])
    }
    expect(ioAsked).toEqual([])
  })

  it('★ 没搬过 / 文件够不着 → 逐文件给出不 ok 的理由,不是静默的空数组', async () => {
    // 空数组会被界面读成"都处理完了"。这两种情形都得说出口。
    const noMem = (await call('harness:rewrite-path-refs', 'pA', ['README.md'])) as Array<{
      ok: boolean
      reason?: string
    }>
    expect(noMem).toHaveLength(1)
    expect(noMem[0]).toMatchObject({ ok: false, replaced: 0 })
    expect(noMem[0].reason).toBeTruthy()

    rememberMovedPaths('pA', { from: OLD, to: NEW })
    ioMissing = true
    const noIo = (await call('harness:rewrite-path-refs', 'pA', ['README.md'])) as Array<{
      ok: boolean
      reason?: string
    }>
    expect(noIo).toHaveLength(1)
    expect(noIo[0]).toMatchObject({ ok: false, replaced: 0 })
    expect(noIo[0].reason).toBeTruthy()
  })

  it('★ 界面上不可勾的那类(源码)从 IPC 递进来也照样拦 —— 只长在界面上的闸不算闸', async () => {
    rememberMovedPaths('pA', { from: OLD, to: NEW })
    const src = `const root = '${OLD}'\n`
    disk.set('src/a.ts', src)
    const done = (await call('harness:rewrite-path-refs', 'pA', ['src/a.ts'])) as Array<{ ok: boolean }>
    expect(done[0].ok).toBe(false)
    expect(disk.get('src/a.ts')).toBe(src) // 一个字节都没动
  })

  it('projectId 摘不干净 → 空数组(此时连"哪些文件"都没有意义)', async () => {
    for (const bad of [undefined, '', 42, null]) {
      expect(await call('harness:rewrite-path-refs', bad, ['README.md'])).toEqual([])
    }
    expect(ioAsked).toEqual([])
  })
})
