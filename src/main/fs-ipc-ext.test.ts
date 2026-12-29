// 远程项目里,**项目根之外**的那条绝对路径归谁读。(2026-10-13)
//
// 修的病,一字不改地抄现场:另一个会话在 VM 里写了
// `~/.claude/projects/<slug>/memory/xxx.md`,人在文件面板里点它,得到一句
// 「打不开…这个路径在本项目里不存在」—— 而文件好端端躺在那儿。
//
// 根因是两道闸接在一起正好留出一个洞:
//   · 控制面 `relForRemote` 把项目根**之外**的绝对路径减成 null(它只认项目内的);
//   · 节点侧 `relInRoot` 对绝对路径一律拒,沙箱根又只到 `$HOME/selena-node/work`。
// 于是这类路径两头都不接,整条路断在 `readFile` 里一句 `return null`。
//
// 修法是节点侧新开一组**只读** op(`ext.*`,见 harness/node/rpc.ts 顶注),控制面在
// `relForRemote` 回 null 时改走它。这个文件钉的就是**控制面这一侧的分流**:
//
//   ① 项目**内**的绝对路径仍然走 `fs.read`(减成相对路径)—— 没被这次改动带歪;
//   ② 项目**外**的绝对路径走 `ext.read`,而且**原样递绝对路径**(节点自己判根);
//   ③ 本机项目一个 RPC 都不发(那边本来就有 `resolveExternalFile` 这个口子);
//   ④ 手机那条(`readAbsoluteFileAnywhere`)**2026-10-22 补上了** —— 它手上没有 projectId,
//      分流靠前缀判据,而 `~/.claude/…` 不是任何项目根的前缀。补法是问节点 `ext.roots`
//      (它自己声明的那组根),判据因此仍然不是控制面猜的。见文件末尾那一组。
//
// 刻意用**真的 fs-ipc**(只桩 projects / harness-store / remote-fs / electron,同
// files-remote.test.ts 那一套):判据 `relForRemote` 住在那边,桩掉它等于把这一格的核心
// 判断换成测试自己写的一份,两边漂了也照样绿。

import { fileURLToPath } from 'node:url'
import { describe, it, expect, beforeEach, vi } from 'vitest'

/** VM 里那个项目的根 —— **这台机器上不存在**,这正是远程项目 `dir` 的本来面目。 */
const VM_ROOT = '/home/vmuser/selena-node/work/dune'
/** 真实现场那条打不开的路径:harness 的数据目录在沙箱根**之外**。 */
const VM_MEMO = '/home/vmuser/.claude/projects/-home-vmuser-selena-node-work-dune/memory/记忆.md'
/** 第二条真实现场(2026-10-22):Bash 后台任务的输出,落在 CLI 的临时目录里。
 *  ⚠️ slug 用 `vmuser`,**不能**用跑测试这台机器自己的 —— `/tmp/claude-<uid>` 在这儿是真实
 *  存在的目录,撞上了本机那一支会先读到,整组用例就测不到远程这条路。 */
const VM_TASK_OUT = '/tmp/claude-501/-home-vmuser-selena-node-work-dune/7c4f/tasks/b0ev4qof8.output'
/** 每台远程引擎**自己声明**的那组只读根(`ext.roots` 的回包)。`null` = 这台不认这条 op
 *  (老节点)。默认只有 colima 一台,两台那条歧义用例自己往里加。 */
let ROOTS_BY: Record<string, string[] | null> = {}
/** 哪条记录在哪台机器上(没写 = 自己单独一台)。同一台 VM 上可以有几条引擎记录。 */
let PROFILE_OF: Record<string, string> = {}

const PROJECTS: Record<string, string> = { pVM: VM_ROOT, pLocal: '/tmp/selena-no-such-local' }
const HARNESS: Record<string, string> = { pVM: 'colima', pLocal: 'local' }

vi.mock('./projects', () => ({
  currentProjectDir: () => PROJECTS.pVM,
  currentProjectId: () => 'pVM',
  dirForProject: (id: string) => PROJECTS[id] ?? null,
  dirForRequest: (id?: unknown) => (typeof id === 'string' && id ? (PROJECTS[id] ?? null) : PROJECTS.pVM),
  idForRequest: (id?: unknown) => (typeof id === 'string' && id ? (PROJECTS[id] ? id : '') : 'pVM'),
  harnessForRequest: (id?: unknown) =>
    typeof id === 'string' && id ? (HARNESS[id] ?? 'local') : (HARNESS.pVM ?? 'local'),
  remoteHarnessForPath: () => null,
  // `readAbsoluteFileAnywhere` 唯一的判据(它手上没有 projectId)。按前缀答 —— 和真身
  // `projects.ts:remoteHarnessForPath` 同一条判据。
  // ⚠️ 项目根之外的 `~/.claude/…` 在这儿判成 null —— 这正是真身的行为,也正是第 ④ 组
  //    那条已知缺口的根因。别"顺手修一下"让它答得更聪明,那会把缺口藏掉。
  remoteTargetForPath: (p: string) =>
    p === VM_ROOT || p.startsWith(VM_ROOT + '/') ? { harnessId: 'colima', root: VM_ROOT } : null
}))

vi.mock('./harness-store', () => ({
  isRemoteHarness: (id?: string) => id !== undefined && id in ROOTS_BY,
  harnessRecord: (id?: string) =>
    id !== undefined && id in ROOTS_BY
      ? { id, name: 'Colima 执行节点', location: 'remote', transport: { kind: 'colima', profile: PROFILE_OF[id] ?? id, localPort: 60790 } }
      : undefined,
  // `readAbsoluteFileAnywhere` 要逐台问「这条路径在不在你声明的只读根里」,所以它要的是
  // **引擎清单**,不再只是"这一台是不是远程"。`local` 也列进来:它必须被 `isRemoteHarness`
  // 滤掉,滤漏了的表现是给本机引擎发 RPC。
  listHarnessRecords: () => [
    { id: 'local', name: '这台 mac', location: 'local' },
    ...Object.keys(ROOTS_BY).map((id) => ({ id, name: id, location: 'remote' }))
  ]
}))

/** 发出去的每一条 RPC。断言的主角 —— op 名和 path 两格就是这次改动的全部可观测面。 */
const sent: Array<{ harnessId: string; req: Record<string, unknown> }> = []
/** 下一次 `remoteFs` 的回答。 */
let answer: unknown = { content: '记忆正文', truncated: false, binary: false, bytes: 9, mtime: 5 }

vi.mock('./harness/remote-fs', () => ({
  remoteFs: async (harnessId: string, req: Record<string, unknown>) => {
    sent.push({ harnessId, req })
    // ⚠️ `ext.roots` 要按**哪台引擎**答,不能跟着 `answer` 走:这一组用例的全部分辨力就在
    //    「两台引擎答得不一样」上(一台认、一台不认 / 两台都认 = 歧义)。
    if (req.op === 'ext.roots') return ROOTS_BY[harnessId] ?? null
    return answer
  },
  remoteFsWatch: async () => ({ fs: 0, git: 0, watching: false }),
  remoteFsPoll: async () => null,
  remoteFsUnwatch: () => undefined
}))

// node-pty:`fs-ipc` → `harness/remote-fs` 那条链上的原生模块(这里 remote-fs 已经桩掉,
// 但 `html-preview` 那条仍会拉到 registry)。一条用例都不碰终端。
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, cb: Handler) => handlers.set(ch, cb),
    on: (ch: string, cb: Handler) => handlers.set(ch, cb)
  },
  shell: { trashItem: vi.fn(), showItemInFolder: vi.fn(), openPath: vi.fn() },
  app: { getPath: () => '/tmp/selena-userdata' },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  net: { fetch: vi.fn() },
  type: {}
}))

const { registerFsHandlers, readAbsoluteFileAnywhere } = await import('./fs-ipc')
const { CH } = await import('../shared/api/channels')
registerFsHandlers()

const call = (ch: string, ...args: unknown[]): Promise<unknown> =>
  Promise.resolve(handlers.get(ch)?.({}, ...args))

beforeEach(() => {
  sent.length = 0
  answer = { content: '记忆正文', truncated: false, binary: false, bytes: 9, mtime: 5 }
  // 一台远程引擎,根照抄真实部署:沙箱根 + `~/.claude` + CLI 的临时目录(node/rpc.ts 的
  // `extReadRoots` 就是这三个)。
  PROFILE_OF = {}
  ROOTS_BY = { colima: ['/home/vmuser/selena-node/work', '/home/vmuser/.claude', '/tmp/claude-501'] }
})

describe('① 项目内的绝对路径没被带歪 —— 照旧 fs.read + 相对路径', () => {
  it('减成相对路径,root 是项目根', async () => {
    await call(CH.fs.read, `${VM_ROOT}/src/a.ts`, 'pVM')
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'fs.read', root: VM_ROOT, path: 'src/a.ts' } }])
  })
})

describe('★ ② 项目外的绝对路径 —— 走 ext.read,原样递绝对路径', () => {
  it('★ 真实现场那条 memory/*.md:发得出去,而且拿得回正文', async () => {
    const got = await call(CH.fs.read, VM_MEMO, 'pVM')
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'ext.read', path: VM_MEMO } }])
    // 这一格是"病好了"的那半:原来这里是 `null`,界面据此说「这个路径在本项目里不存在」。
    expect(got).toEqual({ content: '记忆正文', truncated: false, binary: false, bytes: 9, mtime: 5 })
  })

  it('★ 递下去的是**绝对**路径 —— 根由节点自己判,控制面不抄一份规矩', async () => {
    await call(CH.fs.read, VM_MEMO, 'pVM')
    const path = String(sent[0]?.req.path)
    // 减一次的话节点那侧的 `withinAnyRoot` 当场判废(它只收绝对路径),表现是一句静默的空枪。
    expect(path.startsWith('/')).toBe(true)
    expect(path).toBe(VM_MEMO)
  })

  it('图片同一条路 —— 躺在 ~/.claude 下的截图没道理和 md 待遇不同', async () => {
    answer = { dataBase64: 'AA', mime: 'image/png', size: 2 }
    const got = await call(CH.fs.readImage, '/home/vmuser/.claude/shot.png', 'pVM')
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'ext.image', path: '/home/vmuser/.claude/shot.png' } }])
    expect(got).toEqual({ dataBase64: 'AA', mime: 'image/png', size: 2 })
  })

  it('项目**内**的图片仍走 fs.image(别把上一条写成"所有图片都 ext")', async () => {
    answer = { dataBase64: 'AA', mime: 'image/png', size: 2 }
    await call(CH.fs.readImage, `${VM_ROOT}/e2e/shots/a.png`, 'pVM')
    expect(sent[0]?.req).toEqual({ op: 'fs.image', root: VM_ROOT, path: 'e2e/shots/a.png' })
  })
})

describe('③ 本机项目一个 RPC 都不发', () => {
  it('本机那条路上绝对路径本来就有 resolveExternalFile 这个口子', async () => {
    await call(CH.fs.read, '/etc/hostname', 'pLocal')
    expect(sent).toEqual([])
  })
})

// ── ④ 手机那条(`readAbsoluteFileAnywhere`)—— 2026-10-22 补上 ──────────────────
//
// 这一组原来钉的是**缺口**:它手上只有一条路径、没有 projectId,分流靠 `remoteTargetForPath`
// (前缀判据),而 `~/.claude/…` 不是任何项目根的前缀 ⇒ 判不出归属 ⇒ 当本机读 ⇒ 在 mac 上
// 找不到 ⇒ 手机上一句「多半是刚才被删掉或改名了」,而文件好端端在节点上。
//
// 补法是**问节点自己**:`ext.roots` 报的就是 `ext.read` 当场在用的那组根。所以这一组现在钉
// 的是「判给哪台」这件事的四个面,而每一面破掉都不会有报错:
//   · 判得出来 ⇒ 真走 ext.read(不是又退回本机);
//   · 本机读得到的 ⇒ **一台都不问**(否则每打开一个本地文件都要敲一遍隧道);
//   · 两台都认 ⇒ 不猜(猜错 = 手机上打开的是另一台机器上的同名文件,内容像模像样);
//   · 老节点不认这条 op ⇒ 安静退回原行为,不报新错。
describe('★ ④ 手机那条:项目根之外的路径按节点声明的根判归属', () => {
  it('★ 真实现场一:另一个会话写的 memory/*.md —— 先问根,再 ext.read,engine 说得出是哪台', async () => {
    const got = await readAbsoluteFileAnywhere(VM_MEMO)
    expect(sent).toEqual([
      { harnessId: 'colima', req: { op: 'ext.roots' } },
      { harnessId: 'colima', req: { op: 'ext.read', path: VM_MEMO } }
    ])
    expect(got).toEqual({
      file: { content: '记忆正文', truncated: false, binary: false, bytes: 9, mtime: 5 },
      engine: 'colima',
      outside: false
    })
  })

  it('★ 真实现场二:Bash 后台任务的 tasks/*.output(CLI 的临时目录那个根)', async () => {
    const got = await readAbsoluteFileAnywhere(VM_TASK_OUT)
    expect(sent.at(-1)).toEqual({ harnessId: 'colima', req: { op: 'ext.read', path: VM_TASK_OUT } })
    expect(got.engine).toBe('colima')
    expect(got.file?.content).toBe('记忆正文') // 桩的回包,内容本身无意义
  })

  it('★ 本机读得到的路径:一条 RPC 都不发', async () => {
    // 读这个测试文件自己:它在跑测试的机器上一定存在,走的是 fs-core 的 `readAbsoluteFile` 真身。
    // ⚠️ 原来用 `/etc/hostname` —— macOS 没有这个文件,"本机读得到"这个前提在 Mac 上不成立,
    //    于是照规矩去问了 colima 的根,这条在 Mac 上恒红(Linux 上绿)。
    const got = await readAbsoluteFileAnywhere(fileURLToPath(import.meta.url))
    expect(sent).toEqual([])
    expect(got.engine).toBeNull()
    expect(typeof got.file?.content).toBe('string')
  })

  it('★ 两台引擎都认这条路径 ⇒ 不猜:engine 为空,ext.read 一条都不发', async () => {
    // VM 的 home 路径天生长得一样,这不是理论风险(同 projects.ts 的 B9 纪律)。
    ROOTS_BY = { colima: ['/home/vmuser/.claude'], podman: ['/home/vmuser/.claude'] }
    const got = await readAbsoluteFileAnywhere(VM_MEMO)
    expect(sent.map((s) => s.req.op)).toEqual(['ext.roots', 'ext.roots'])
    expect(got).toEqual({ file: null, engine: null, outside: false })
  })

  it('★ 同一台 VM 上的两条引擎记录算一台:只问一次,照样读得到', async () => {
    ROOTS_BY = { colima: ['/home/vmuser/.claude'], 'colima-codex': ['/home/vmuser/.claude'] }
    PROFILE_OF = { colima: 'default', 'colima-codex': 'default' }
    const got = await readAbsoluteFileAnywhere(VM_MEMO)
    expect(sent.map((s) => [s.harnessId, s.req.op])).toEqual([
      ['colima', 'ext.roots'],
      ['colima', 'ext.read']
    ])
    expect(got.file?.content).toBe('记忆正文')
    // 对照:同样两条、但在两台机器上,还是不猜
    PROFILE_OF = {}
    sent.length = 0
    expect((await readAbsoluteFileAnywhere(VM_MEMO)).file).toBeNull()
  })

  it('★ 老节点不认 ext.roots(回 null)⇒ 退回原行为,不发 ext.read 也不报新错', async () => {
    ROOTS_BY = { colima: null }
    const got = await readAbsoluteFileAnywhere(VM_MEMO)
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'ext.roots' } }])
    expect(got).toEqual({ file: null, engine: null, outside: false })
  })

  it('节点声明的根**之外** ⇒ 不归它(前缀粘连的那种名字也不许命中)', async () => {
    for (const p of ['/home/vmuser/nowhere/x.md', '/home/vmuser/.claude-evil/x.md']) {
      sent.length = 0
      const got = await readAbsoluteFileAnywhere(p)
      expect(sent.map((s) => s.req.op)).toEqual(['ext.roots'])
      expect(got.engine).toBeNull()
    }
  })

  it('项目**内**的绝对路径没被这条新路带歪 —— 照旧 fs.read,而且不问根', async () => {
    const got = await readAbsoluteFileAnywhere(`${VM_ROOT}/src/a.ts`)
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'fs.read', root: VM_ROOT, path: 'src/a.ts' } }])
    expect(got.engine).toBe('colima')
  })
})
