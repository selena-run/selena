// 「记忆」那一档的只读通道 —— 控制面这一侧。(2026-10-13)
//
// 这一档要同时伺候两台机器:远程项目的记忆在 VM 的 `~/.claude` 下(沙箱根之外),本机项目
// 的在这台 mac 的 `userData/claude-home` 下。所以用例分两组,每组都同时断言「该走的那个口
// 走了」和「另一个口一次都没被碰」—— 走错机器的表现是**一张空清单**,和「她还没记过」
// 长得一模一样,界面上看不出来。
//
// 另外钉死三件结构性的事:
//   ① `read` 的名字闸在**最前面**:不合规的名字一条 RPC 都不该发出去;
//   ② `!exists` 时 `list` 不去列目录 —— 面板那一档画的是「还没写过」那句话,不是空树;
//   ③ 远端的「目录在哪」只能问节点(`notes.dir`),控制面不自己算 VM 的 home。
//
// 刻意用**真的 notes-ipc + 真的 fs-core**(只桩 projects / harness-store / remote-fs /
// transcript-dir / electron):闸住在被测模块里,桩掉它就是把核心判断换成测试自己写的一份。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

/** VM 里那个项目的根 —— **这台机器上不存在**,远程项目 `dir` 的本来面目。 */
const VM_ROOT = '/home/vmuser/selena-node/work/dune'
/** 节点算出来的那条记忆目录(控制面只会原样用,不自己拼)。 */
const VM_MEM = '/home/vmuser/.claude/projects/-home-vmuser-selena-node-work-dune/memory'

/** 本机项目的记忆目录 —— 每轮现造一个真目录,下面那支真读它。 */
let LOCAL_MEM = ''
const LOCAL_ROOT = '/tmp/selena-notes-local-proj'

const PROJECTS: Record<string, string> = { pVM: VM_ROOT, pLocal: LOCAL_ROOT }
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
  remoteTargetForPath: () => null
}))

vi.mock('./harness-store', () => ({
  isRemoteHarness: (id?: string) => id === 'colima',
  harnessRecord: (id?: string) => (id === 'colima' ? { id, name: 'Colima 执行节点', location: 'remote' } : undefined)
}))

// ⚠️ `notesDirFor` 得桩:真身算的是**跑测试这台机器**的 `~/.claude`,那条路径里没有我们的靶子。
//    桩成「本机项目 → 这一轮的临时目录」,远程那支压根不经过它(路径由节点给)。
vi.mock('./transcript-dir', async (orig) => ({
  ...(await orig<typeof import('./transcript-dir')>()),
  notesDirFor: () => LOCAL_MEM
}))

/** 发出去的每一条 RPC。断言的主角。 */
const sent: Array<{ harnessId: string; req: Record<string, unknown> }> = []
/** 按 op 排的回答 —— 一次 `list` 要连着答两条(notes.dir 然后 ext.list)。 */
let answers: Record<string, unknown> = {}

vi.mock('./harness/remote-fs', () => ({
  remoteFs: async (harnessId: string, req: Record<string, unknown>) => {
    sent.push({ harnessId, req })
    return answers[req.op as string] ?? null
  },
  remoteFsWatch: async () => ({ fs: 0, git: 0, watching: false }),
  remoteFsPoll: async () => null,
  remoteFsUnwatch: () => undefined
}))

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

const { registerNotesIpc } = await import('./notes-ipc')
const { CH } = await import('../shared/api/channels')
registerNotesIpc()

const call = (ch: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(handlers.get(ch)?.({}, ...args))

let base = ''
beforeEach(() => {
  sent.length = 0
  // realpath 一下:macOS 上 tmpdir() 落在 /var/folders/...,而 /var 是指向 /private/var 的
  // 符号链接。生产那支 `stateFor` 在 exists 时会 realpath 再回传(见 notes-ipc.ts),这里不解析
  // 的话"写过"那条用例在真机上会拿到 /private/... 去对 /var/... 的期望值,白白红一次。
  base = realpathSync(mkdtempSync(join(tmpdir(), 'selena-notes-')))
  LOCAL_MEM = join(base, 'claude-home', 'projects', '-tmp-proj', 'memory')
  answers = {
    'notes.dir': { dir: VM_MEM, exists: true },
    'ext.list': [{ name: 'MEMORY.md', type: 'file', size: 12 }],
    'ext.read': { content: '那条记忆', truncated: false, binary: false, bytes: 12, mtime: 5 }
  }
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('远程项目 —— 目录问节点,内容走只读的 ext.*', () => {
  it('★ state 原样用节点的答案,自己不拼 VM 的 home', async () => {
    const st = await call(CH.notes.state, 'pVM')
    expect(sent).toEqual([{ harnessId: 'colima', req: { op: 'notes.dir', cwd: VM_ROOT } }])
    expect(st).toEqual({ dir: VM_MEM, exists: true })
  })

  it('节点答不上来(旧节点 / 隧道断了)⇒「没有这回事」,不是一个半截的 state', async () => {
    answers['notes.dir'] = null
    expect(await call(CH.notes.state, 'pVM')).toEqual({ dir: null, exists: false })
  })

  it('list = 先问目录再列它,**两趟**,路径是节点给的那条', async () => {
    const rows = await call(CH.notes.list, 'pVM')
    expect(sent.map((s) => s.req)).toEqual([
      { op: 'notes.dir', cwd: VM_ROOT },
      { op: 'ext.list', path: VM_MEM }
    ])
    expect(rows).toEqual([{ name: 'MEMORY.md', type: 'file', size: 12 }])
  })

  it('★ 目录还不存在 ⇒ 不去列它。空清单和「还没写过」是两句话,后者由面板自己说', async () => {
    answers['notes.dir'] = { dir: VM_MEM, exists: false }
    expect(await call(CH.notes.list, 'pVM')).toEqual([])
    expect(sent.map((s) => s.req.op)).toEqual(['notes.dir'])
  })

  it('read 走 ext.read,路径 = 目录 + `/` + 文件名(分隔符写死,那台是 Linux)', async () => {
    const r = await call(CH.notes.read, 'MEMORY.md', 'pVM')
    expect(sent.map((s) => s.req)).toEqual([
      { op: 'notes.dir', cwd: VM_ROOT },
      { op: 'ext.read', path: `${VM_MEM}/MEMORY.md` }
    ])
    expect((r as { content: string }).content).toBe('那条记忆')
  })

  it('★ 名字闸在最前面:不合规的一条 RPC 都不发出去', async () => {
    for (const bad of ['/etc/passwd', '../../x.md', 'sub/dir.md', 'a\\b.md', '..', '.', '', 42, null]) {
      sent.length = 0
      expect(await call(CH.notes.read, bad, 'pVM')).toBeNull()
      // 这一格是关键:闸排在 `stateFor` **之后**的话,一条 `/etc/passwd` 也会先发一趟
      // notes.dir —— 而那意味着闸能不能挡住全看后面那一句记不记得判。
      expect(sent).toEqual([])
    }
  })
})

describe('本机项目 —— 一条 RPC 都不发,真读这台机器的盘', () => {
  it('没写过 ⇒ dir 照给、exists false、list 空', async () => {
    expect(await call(CH.notes.state, 'pLocal')).toEqual({ dir: LOCAL_MEM, exists: false })
    expect(await call(CH.notes.list, 'pLocal')).toEqual([])
    expect(sent).toEqual([])
  })

  it('写过 ⇒ 列得出来也读得出来', async () => {
    mkdirSync(LOCAL_MEM, { recursive: true })
    writeFileSync(join(LOCAL_MEM, 'MEMORY.md'), '- [一条](a.md)', 'utf8')
    expect(await call(CH.notes.state, 'pLocal')).toEqual({ dir: LOCAL_MEM, exists: true })
    expect(await call(CH.notes.list, 'pLocal')).toEqual([{ name: 'MEMORY.md', type: 'file', size: 16 }])
    const r = (await call(CH.notes.read, 'MEMORY.md', 'pLocal')) as { content: string }
    expect(r.content).toBe('- [一条](a.md)')
    expect(sent).toEqual([])
  })

  it('★ 绝对路径读不出这台机器上的别的文件 —— 闸在 plainName,不是指望 fs-core', async () => {
    mkdirSync(LOCAL_MEM, { recursive: true })
    const outside = join(base, 'secret.txt')
    writeFileSync(outside, '不该被读到', 'utf8')
    expect(await call(CH.notes.read, outside, 'pLocal')).toBeNull()
    // ⚠️ 这条路径是**真实存在**的 —— 所以用例红起来的时候,红的是"真读到了",不是"文件不在"。
    expect(await call(CH.notes.read, '../secret.txt', 'pLocal')).toBeNull()
  })
})

describe('认不出的项目', () => {
  it('没有 dir ⇒ 没有这回事,而且不发 RPC', async () => {
    expect(await call(CH.notes.state, '不存在的项目')).toEqual({ dir: null, exists: false })
    expect(await call(CH.notes.list, '不存在的项目')).toEqual([])
    expect(await call(CH.notes.read, 'MEMORY.md', '不存在的项目')).toBeNull()
    expect(sent).toEqual([])
  })
})
