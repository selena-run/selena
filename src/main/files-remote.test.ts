// 拖进输入框的那批文件,在**远程项目**上归谁读。(设计文档 §3.6 / P0′)
//
// 修的病:`files-ipc` 是主进程里最后一处还假设"路径 = 本机路径"的读取入口。远程项目里从文件树
// 拖一行进输入框,`statSync` 在 mac 上抛 ENOENT → catch → 一句「无法读取这个文件」,而文件好端端
// 躺在 VM 里。那句话会把人支去找一个没丢的文件。
//
// 立论前提(用户 2026-08-26 拍定):**文件在 VM、会话也在 VM,给她一句路径就够,不必把字节搬到
// 这台 mac 上**。所以远程那一支的正确形状是"零 RPC、零字节、零 fs 调用" —— 这也是本文件里最值钱
// 的那几条断言:光看回包 `kind` 对不对不够,**得证明它没去读盘**(读了就说明有人又把远程路径
// 当本机路径 stat 了一次,而 catch 会把这件事吞掉)。
//
// 刻意用**真的 fs-ipc**(只桩 projects / harness-store / electron,和 fs-ipc.test.ts 同一套):
// 判据(`remoteProjectTarget` / `relForRemote`)住在那边,桩掉它就等于把这一格的核心判断
// 换成测试自己写的一份 —— 那样两边漂了也照样绿。
//
// 变异验证(逐个改 files-ipc.ts 一行 → 跑本文件 → 精确还原):
//   M1 `remotePicked(...) ?? readPicked(...)` 改回只有 readPicked   → 5 红(T1/T2/T3/T5 + 混批)
//   M2 `mine` 那支里 `relForRemote` 的结果不用、直接挂绝对路径        → T1 红
//   M3 `existsLocally` 那句删掉(项目根外一律当 VM 路径)             → 2 红(T4 + 混批)
//   M4 秘书那支改成回 null(落到 readPicked)                         → T5 红
//   M5 把远程判据塞进 `readPicked` 里面(于是污染了 files:pick)      → T7 红
// M1 / M3 已实跑核对过(2026-08-26),红的条数和上面写的一致。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/** VM 里那个项目的根 —— **这台机器上不存在**,这正是远程项目 `dir` 的本来面目。 */
const VM_ROOT = '/home/vmuser/work/dune'
/** 本机项目的根,每条用例换一个真临时目录(本机那一支要真读盘)。 */
let localRoot = ''

const PROJECTS: Record<string, () => string> = {
  pVM: () => VM_ROOT,
  pLocal: () => localRoot
}
const HARNESS: Record<string, string> = { pVM: 'colima', pLocal: 'local' }
/**
 * 电脑此刻停在哪个项目上。**没指名 projectId 的调用会落到它身上**(真 `projects.ts` 的
 * `dirForRequest` / `harnessForRequest` 就是这么兜底的)—— 原来这里写死成本机项目,于是
 * 「秘书 + 当前项目是远程」这个真实现场在测试里根本构造不出来(2.5 那个 bug 从这道缝里漏过去)。
 */
let currentId = 'pLocal'

vi.mock('./projects', () => ({
  currentProjectDir: () => PROJECTS[currentId]?.() ?? null,
  currentProjectId: () => currentId,
  dirForProject: (id: string) => PROJECTS[id]?.() ?? null,
  dirForRequest: (id?: unknown) =>
    typeof id === 'string' && id ? (PROJECTS[id]?.() || null) : (PROJECTS[currentId]?.() ?? null),
  idForRequest: (id?: unknown) => (typeof id === 'string' && id ? (PROJECTS[id] ? id : '') : currentId),
  harnessForRequest: (id?: unknown) =>
    typeof id === 'string' && id ? (HARNESS[id] ?? 'local') : (HARNESS[currentId] ?? 'local'),
  // 「这条路径归哪台远程引擎」—— 秘书那一支(手上没有 projectId)唯一的判据。
  remoteHarnessForPath: (p: string) => (p === VM_ROOT || p.startsWith(VM_ROOT + '/') ? 'colima' : null),
  remoteTargetForPath: (p: string) =>
    p === VM_ROOT || p.startsWith(VM_ROOT + '/') ? { harnessId: 'colima', root: VM_ROOT } : null
}))

// 引擎表:`colima` 是远程,而且**有个显示名** —— 秘书那句拒绝里要出现它(给人一个能对照
// 设置页的名字,而不是一个内部 id)。
vi.mock('./harness-store', () => ({
  isRemoteHarness: (id?: string) => id === 'colima',
  harnessRecord: (id?: string) => (id === 'colima' ? { id, name: 'Colima 执行节点', location: 'remote' } : undefined)
}))

/**
 * 只包 `statSync` / `readFileSync` 两个(其余 fs 导出保持真的 —— fs-core 那一串全靠它们)。
 * 这两个就是"有没有去读盘"的秤:远程那一支一次都不许调到。
 */
const fsSpies = vi.hoisted(() => ({ stat: vi.fn(), read: vi.fn() }))
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  fsSpies.stat.mockImplementation(real.statSync)
  fsSpies.read.mockImplementation(real.readFileSync)
  return { ...real, statSync: fsSpies.stat, readFileSync: fsSpies.read }
})

/**
 * 隧道那一侧整块桩掉。**不是为了绕开什么**:这个文件里远程那一支的正确形状就是"一次 RPC 都不发",
 * 所以这四个替身有一个被调到就是这一格错了(而下面的用例连断言都不用写 —— 它们会抛)。
 *
 * ⓘ 顺带解决一个环境问题:真模块顺着 `harness/registry` → driver → `node-pty` 走下去,而
 *   `node-pty` 是原生模块(这个开发容器里没有 linux-arm64 的预编译)。`fs-ipc.test.ts` 就是因此
 *   在容器里跑不起来、只能上 mac 跑的 —— 这条桩让本文件两处都能跑。
 */
vi.mock('./harness/remote-fs', () => {
  const nope = (op: string) => () => {
    throw new Error(`远程那一支不该发 RPC,却调到了 ${op}`)
  }
  return {
    remoteFs: nope('remoteFs'),
    remoteFsPoll: nope('remoteFsPoll'),
    remoteFsWatch: nope('remoteFsWatch'),
    remoteFsUnwatch: nope('remoteFsUnwatch')
  }
})

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
/** 系统对话框这一轮回什么 —— `files:pick` 那条用它。 */
let dialogPaths: string[] = []
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, cb: Handler) => handlers.set(ch, cb),
    on: (ch: string, cb: Handler) => handlers.set(ch, cb)
  },
  BrowserWindow: { fromWebContents: () => ({ id: 1 }), getAllWindows: () => [] },
  dialog: { showOpenDialog: async () => ({ canceled: dialogPaths.length === 0, filePaths: dialogPaths }) },
  shell: { trashItem: vi.fn(async () => undefined), showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  type: {}
}))

const { registerFilesHandlers } = await import('./files-ipc')
registerFilesHandlers()

type Picked =
  | { kind: 'image'; name: string; mediaType: string; dataBase64: string }
  | { kind: 'text'; name: string; content: string; truncated: boolean }
  | { kind: 'project-file'; name: string; path: string }
  | { kind: 'unsupported'; name: string; reason: string }

const read = async (paths: string[], projectId?: unknown): Promise<Picked[]> =>
  (await handlers.get('files:read')!(null, paths, projectId)) as Picked[]

let base = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'selena-files-remote-'))
  localRoot = join(base, 'local-proj')
  mkdirSync(localRoot, { recursive: true })
  writeFileSync(join(localRoot, 'a.txt'), 'LOCAL-CONTENT', 'utf8')
  writeFileSync(join(base, 'desktop-log.txt'), 'FROM-FINDER', 'utf8')
  dialogPaths = []
  currentId = 'pLocal'
  fsSpies.stat.mockClear()
  fsSpies.read.mockClear()
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('远程项目:拖进输入框的文件挂路径,不搬字节', () => {
  it('★ T1 项目内的源码 ⇒ project-file + 相对路径,而且**一次盘都没读**', async () => {
    const got = await read([`${VM_ROOT}/src/main/agent.ts`], 'pVM')
    expect(got).toEqual([{ kind: 'project-file', name: 'agent.ts', path: 'src/main/agent.ts' }])
    // ★ 这两条比上面那条值钱:回包对了但偷偷 stat 过一次,说明判据只在文案上生效。
    expect(fsSpies.stat).not.toHaveBeenCalled()
    expect(fsSpies.read).not.toHaveBeenCalled()
  })

  it('★ T2 项目内的 png 也走 project-file(**不是** image)—— 她在 VM 里 Read 那张原图', async () => {
    const got = await read([`${VM_ROOT}/docs/shot.png`], 'pVM')
    expect(got[0]).toEqual({ kind: 'project-file', name: 'shot.png', path: 'docs/shot.png' })
    // 走到 image 那一档就意味着有人试着 base64 一张 VM 里的图 —— 那是一次注定失败的读盘。
    expect(fsSpies.read).not.toHaveBeenCalled()
  })

  it('★ T3 项目根之外、本机也没有的路径 ⇒ project-file + **绝对路径**(VM 坐标系里有效)', async () => {
    const got = await read(['/home/vmuser/scratch/notes.md'], 'pVM')
    expect(got).toEqual([{ kind: 'project-file', name: 'notes.md', path: '/home/vmuser/scratch/notes.md' }])
  })

  it('★ T4 远程项目里从访达拖一份**本机**文件 ⇒ 还是老路(内联字节),不许挂路径', async () => {
    // 这一条不在原方案里,是施工时补的:`files:read` 上两种拖法汇在一起(应用内文件树给 VM
    // 路径,访达给 mac 路径)。把 mac 路径挂给 VM 里的她 = 她读不到,而且没人看得出为什么。
    const got = await read([join(base, 'desktop-log.txt')], 'pVM')
    expect(got[0]).toMatchObject({ kind: 'text', name: 'desktop-log.txt', content: 'FROM-FINDER' })
  })

  it('★ T5 秘书(projectId 恒 undefined)拖一个 VM 里的文件 ⇒ 说清它在哪台引擎上', async () => {
    const got = await read([`${VM_ROOT}/src/main/agent.ts`], undefined)
    expect(got[0].kind).toBe('unsupported')
    const reason = (got[0] as { reason: string }).reason
    // 引擎的**显示名**,不是内部 id —— 人要能把它对上设置页里那张卡。
    expect(reason).toContain('Colima 执行节点')
    // ★ 反面:这句**不许**是那句「无法读取这个文件」—— 文件没丢,它在 VM 里。
    expect(reason).not.toContain('无法读取')
    expect(fsSpies.read).not.toHaveBeenCalled()
  })

  // ★★ T5b —— 用户 2026-08-27 报的那一条(手测 2.5):「可以拖动过去,llm 找不到」。
  //
  // T5 少了一格才让它漏过去:那条用例里"当前项目"是本机的,于是 `remoteProjectTarget(undefined)`
  // 回 null,自然走到了下面那句人话。而真实现场是**电脑正停在那个远程项目上**打开秘书 ——
  // `dirForRequest(undefined)` 兜底到当前项目,于是秘书那一拖走进了 `mine` 那一支,拿到一句
  // 项目相对路径。她的会话在这台 mac 上,没有那个落点:附件挂得好好的,她说找不到文件。
  //
  // 变异验证:把 `remotePicked` 第一行的 `typeof projectId === 'string' && projectId ?` 去掉
  // (退回 2026-08-26 的写法)→ 这条红,而其余 8 条全绿。
  it('★★ T5b 秘书拖 VM 文件、而电脑正停在那个远程项目上 ⇒ 仍然是那句人话,不是相对路径', async () => {
    currentId = 'pVM' // 电脑停在 colima_proj 上,然后打开秘书
    const got = await read([`${VM_ROOT}/src/main/agent.ts`], undefined)
    expect(got[0].kind).not.toBe('project-file') // ← 这就是那个 bug 的形状
    expect(got[0].kind).toBe('unsupported')
    expect((got[0] as { reason: string }).reason).toContain('Colima 执行节点')
    expect(fsSpies.read).not.toHaveBeenCalled()
  })

  // 对照组:**指名**了远程项目的调用(输入框那条路)行为一点都不能变 —— 上面那道闸拦的是
  // "没指名",不是"远程"。
  it('指名了远程项目照旧挂相对路径(当前项目是谁都不影响)', async () => {
    currentId = 'pLocal'
    const got = await read([`${VM_ROOT}/src/main/agent.ts`], 'pVM')
    expect(got[0]).toEqual({ kind: 'project-file', name: 'agent.ts', path: 'src/main/agent.ts' })
  })

  it('本机项目一字不变:项目内 ⇒ 相对路径,项目外 ⇒ 内联字节', async () => {
    const inside = await read([join(localRoot, 'a.txt')], 'pLocal')
    expect(inside[0]).toEqual({ kind: 'project-file', name: 'a.txt', path: 'a.txt' })
    const outside = await read([join(base, 'desktop-log.txt')], 'pLocal')
    expect(outside[0]).toMatchObject({ kind: 'text', content: 'FROM-FINDER' })
  })

  it('★ T7 `files:pick`(系统对话框)不受影响 —— 它选的永远是这台 mac 上的文件', async () => {
    // 远程判据只加在 `files:read` 那一层。塞进 `readPicked` 里去就会把这条一起污染:
    // 当前项目是远程的时候,对话框选中的本机文件会被挂成一条 VM 读不到的路径。
    dialogPaths = [join(base, 'desktop-log.txt')]
    const got = (await handlers.get('files:pick')!({ sender: {} }, 'pVM')) as Picked[]
    expect(got[0]).toMatchObject({ kind: 'text', content: 'FROM-FINDER' })
  })

  it('一批里混着两台机器的路径:各按各的归类,互不影响', async () => {
    const got = await read([`${VM_ROOT}/src/a.ts`, join(base, 'desktop-log.txt')], 'pVM')
    expect(got[0]).toEqual({ kind: 'project-file', name: 'a.ts', path: 'src/a.ts' })
    expect(got[1]).toMatchObject({ kind: 'text', content: 'FROM-FINDER' })
  })
})
