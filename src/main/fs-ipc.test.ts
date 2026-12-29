import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'child_process'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  rmSync,
  utimesSync,
  lstatSync,
  statSync,
  symlinkSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The project dirs the fs handlers confine to — swapped per test to fresh temp dirs.
// `projectDir` is the CURRENT project; `otherDir` is a second registered project, which
// is what the cross-project tests need: the whole point of threading a projectId is that
// a request naming project B must not be resolved against whatever is current.
let projectDir = ''
let otherDir = ''
/** 单条用例临时注册的项目(monorepo 子目录、worktree 之类)。用完必须 delete。 */
const EXTRA: Record<string, string> = {}
/** 绑在远程引擎上的那个项目的根 —— **这台机器上不存在**,而且必须不存在:远程那一支
 *  不许 realpath/stat,用一条真实存在的路径去测等于把这条纪律测没了。 */
const VM_ROOT = '/home/u/vmproj'
/** 同上,但**根目录自己的名字带个可预览的后缀**。见「根本身不给票」那条。 */
const VM_ROOT_H = '/home/u/site.html'
const PROJECTS: Record<string, () => string> = {
  pA: () => projectDir,
  pB: () => otherDir,
  pVM: () => VM_ROOT,
  pVMH: () => VM_ROOT_H,
  ...Object.fromEntries(['pSub'].map((k) => [k, () => EXTRA[k] ?? '']))
}
vi.mock('./projects', () => ({
  currentProjectDir: () => projectDir,
  currentProjectId: () => 'pA',
  dirForProject: (id: string) => PROJECTS[id]?.() ?? null,
  dirForRequest: (id?: unknown) =>
    typeof id === 'string' && id ? (PROJECTS[id]?.() || null) : projectDir,
  idForRequest: (id?: unknown) => (typeof id === 'string' && id ? (PROJECTS[id]?.() ? id : '') : 'pA'),
  // 这个文件测的**几乎**全是本机那条路(真的建临时目录、真的读写盘),远程那支由
  // harness/remote-fs 那侧自己覆盖 —— 唯一的例外是 `fs:preview-url`(§3.5(B)):它的远程分支
  // 整个住在这个文件里(不过 remote-fs),所以这里留一个绑在远程引擎上的项目 `pVM`。
  harnessForRequest: (id?: unknown) => (typeof id === 'string' && id.startsWith('pVM') ? 'colima' : 'local'),
  // ⚠️ 也必须桩掉:`startGitDirWatch` 会顺着 `git-state.repoLayout` → `git-run.runOnce`
  //    走下去,而 `runOnce` 每条命令都要问一句「这个 cwd 属于哪个远程 harness」。少了它,
  //    vitest 抛的是 "No export is defined on the mock" —— **单跑这个文件不一定复现**
  //    (那条 watch 是异步起的),全量跑才炸。
  remoteHarnessForPath: () => null,
  // 同上,`readAbsoluteFileAnywhere` 用它分流。这个文件里恒 null = 一律本机,和上面那条一致。
  remoteTargetForPath: () => null
}))

// 引擎表(B1 起在 `harness-store`,要 `app.getPath('userData')`)。它对这个文件的唯一作用就是
// 「这个 harnessId 是不是远程」—— 直接按名字答即忠实,不必真去读盘。少这一格的表现是 electron
// mock 里没有 `app`:`No "app" export is defined on the "electron" mock`。
vi.mock('./harness-store', () => ({ isRemoteHarness: (id?: unknown) => id === 'colima' }))

// `fs-ipc` → `harness/remote-fs` → registry → host-term → terminal → **node-pty**,而 node-pty 要
// 加载对应平台的原生 .node。桩掉它纯粹是为了让这个文件在非 mac 的开发机上也跑得起来(否则整个
// 文件在加载期就炸:`Cannot find module './prebuilds/linux-arm64//pty.node'`,一条用例都不执行)。
// 这里没有任何一条用例碰终端。
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

// Capture the handler callbacks registered on ipcMain so we can invoke the REAL fs logic.
type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, cb: Handler) => handlers.set(ch, cb),
    on: (ch: string, cb: Handler) => handlers.set(ch, cb)
  },
  shell: { trashItem: vi.fn(async () => undefined), showItemInFolder: vi.fn(), openPath: vi.fn(async () => '') },
  type: {}
}))

import { shell } from 'electron'
import { classifyGitDirPath, classifyWatchPath, readAbsoluteFileAnywhere, registerFsHandlers } from './fs-ipc'
// 预览票那一组要**从协议那头**验一遍:发出去的 URL 解析回来是不是同一台机器上的同一个文件。
// (这个模块只在 registerHtmlPreviewProtocol 里碰 electron.protocol,不调就不需要桩。)
import { clearPreviewRoots, previewUrlFor, resolvePreviewTarget } from './html-preview'
// B5b 的扫描**直接调 searchIn**(不经 fs:search 那条 IPC),所以 flags.hidden 要在这一层钉。
import { searchIn } from './fs-core'

registerFsHandlers()
// fs 的 handler 现在统一是 async —— 远程项目那支要过一趟 SSH 隧道(§8.2 / H7)。本机这条其实
// 同步就答完了,但**类型上不留同步的口子**:`T | Promise<T>` 那种联合只会让每个调用方自己猜。
// `fs:preview-url` / `fs:reveal` / `fs:open-in-app` 仍是同步的(它们对远程项目根本不适用),
// 而 await 一个非 Promise 是 no-op,所以这个助手一把梭。
const call = async <T>(ch: string, ...args: unknown[]): Promise<T> =>
  (await handlers.get(ch)!(null, ...args)) as T

let outsideDir = ''
beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'selena-fs-'))
  projectDir = join(base, 'project')
  otherDir = join(base, 'other')
  outsideDir = join(base, 'outside')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  // Same RELATIVE path in both projects — the shape that made a stale write dangerous.
  writeFileSync(join(otherDir, 'a.txt'), 'OTHER-PROJECT', 'utf8')
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(join(projectDir, 'sub'), { recursive: true })
  writeFileSync(join(projectDir, 'a.txt'), 'hello', 'utf8')
  writeFileSync(join(projectDir, 'sub', 'b.txt'), 'nested', 'utf8')
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOPSECRET', 'utf8')
  mkdirSync(join(projectDir, 'node_modules'), { recursive: true })
  mkdirSync(join(projectDir, '.git'), { recursive: true })
})
afterEach(() => {
  rmSync(join(projectDir, '..'), { recursive: true, force: true })
})

type ReadResult = { content: string; truncated: boolean; mtime: number } | null
type WriteResult = { ok: boolean; conflict: boolean; mtime: number }

describe('fs read/write inside the project', () => {
  it('reads a file within the project', async () => {
    expect(await call<ReadResult>('fs:read', 'a.txt')).toMatchObject({ content: 'hello', truncated: false })
    expect((await call<ReadResult>('fs:read', 'a.txt'))?.mtime).toBeGreaterThan(0)
    expect((await call<ReadResult>('fs:read', 'sub/b.txt'))?.content).toBe('nested')
  })

  it('writes within the project (creating parent dirs)', async () => {
    expect((await call<WriteResult>('fs:write', 'sub/deep/c.txt', 'made')).ok).toBe(true)
    expect(readFileSync(join(projectDir, 'sub/deep/c.txt'), 'utf8')).toBe('made')
  })

  it('lists a dir, hiding node_modules / .git but showing dotfiles', async () => {
    writeFileSync(join(projectDir, '.env'), 'SECRET=1', 'utf8')
    const entries = await call<Array<{ name: string; type: string }>>('fs:list', '.')
    const names = entries.map((e) => e.name)
    expect(names).toContain('a.txt')
    expect(names).toContain('sub')
    expect(names).toContain('.env')
    expect(names).not.toContain('node_modules')
    expect(names).not.toContain('.git')
  })
})

describe('fs:reveal —— 在访达里显示', () => {
  it('★ 答得出显示成了没有:不在盘上的、越界的、别的机器上的都是 false,一次都不去碰访达', async () => {
    vi.mocked(shell.showItemInFolder).mockClear()
    for (const [path, pid] of [
      ['gone.txt', 'pA'],
      ['../outside/secret.txt', 'pA'],
      ['a.txt', 'pVM'],
      [42, 'pA']
    ])
      expect(await call('fs:reveal', path, pid), String(path)).toBe(false)
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
    expect(await call('fs:reveal', 'a.txt', 'pA')).toBe(true)
    expect(vi.mocked(shell.showItemInFolder).mock.lastCall?.[0]).toMatch(/project\/a\.txt$/)
  })
})

// 手机端 `files.open` 走的就是这一个出口(phone-ops.ts)。远程那一支在 phone-ops.test.ts 里
// 覆盖(那边桩了 `remoteTargetForPath`);这里钉的是本机那一支 —— 尤其是 `mtime: 0`,
// 手机端没有冲突检查、这个 0 是"别拿它比"的既定语义,写成真 mtime 会让人以为能比。
describe('readAbsoluteFileAnywhere(本机那一支)', () => {
  it('读项目内的绝对路径,engine 为 null,mtime 恒 0', async () => {
    const got = await readAbsoluteFileAnywhere(join(projectDir, 'a.txt'))
    expect(got).toMatchObject({ engine: null, outside: false })
    expect(got.file).toMatchObject({ content: 'hello', mtime: 0 })
  })

  it('读项目之外的绝对路径也给 —— 那是 `~/.claude/plans/xxx` 刻意留的口子', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'selena-anywhere-'))
    writeFileSync(join(outer, 'plan.md'), 'outside')
    try {
      expect((await readAbsoluteFileAnywhere(join(outer, 'plan.md'))).file?.content).toBe('outside')
    } finally {
      rmSync(outer, { recursive: true, force: true })
    }
  })

  it('相对路径一律不受理(入参形状钉死在绝对路径上)', async () => {
    expect(await readAbsoluteFileAnywhere('a.txt')).toEqual({ file: null, engine: null, outside: false })
  })
})

describe('fs path fencing (security boundary)', () => {
  it('refuses to READ via ../ traversal even though the target exists', async () => {
    // Relative paths stay fenced to the project — the tree/editor sandbox is unchanged.
    expect(await call('fs:read', '../outside/secret.txt')).toBeNull()
    expect(await call('fs:read', '../../../../etc/hosts')).toBeNull()
  })

  it('allows an ABSOLUTE path as a deliberate, user-authorized escape (reads external files)', async () => {
    // A file the agent surfaced in the conversation may live OUTSIDE the project (e.g. a
    // plan under ~/.claude). An absolute path opens it directly — but only a real, existing
    // FILE (a directory or missing path yields null).
    const secret = join(outsideDir, 'secret.txt')
    expect((await call<{ content: string } | null>('fs:read', secret))?.content).toBe('TOPSECRET')
    expect(await call('fs:read', join(outsideDir, 'nope.txt'))).toBeNull()
    expect(await call('fs:read', outsideDir)).toBeNull() // a dir, not a file
  })

  it('WRITEs an existing external file in place, but never CREATES one outside the project', async () => {
    const secret = join(outsideDir, 'secret.txt')
    // Editing an already-open external file saves through.
    expect((await call<WriteResult>('fs:write', secret, 'edited')).ok).toBe(true)
    expect(readFileSync(secret, 'utf8')).toBe('edited')
    // But an absolute write can't spawn a NEW file tree outside the project.
    expect((await call<WriteResult>('fs:write', join(outsideDir, 'evil.txt'), 'pwned')).ok).toBe(false)
    expect(existsSync(join(outsideDir, 'evil.txt'))).toBe(false)
    // And relative ../ traversal writes remain fenced.
    expect((await call<WriteResult>('fs:write', '../outside/evil2.txt', 'pwned')).ok).toBe(false)
    expect(existsSync(join(outsideDir, 'evil2.txt'))).toBe(false)
  })

  it('refuses create / rename / trash that escape the project', async () => {
    const create = await call<{ ok: boolean }>('fs:create', '../outside/new.txt', false)
    expect(create.ok).toBe(false)
    expect(existsSync(join(outsideDir, 'new.txt'))).toBe(false)

    const rename = await call<{ ok: boolean }>('fs:rename', 'a.txt', '../outside/moved.txt')
    expect(rename.ok).toBe(false)
    expect(existsSync(join(projectDir, 'a.txt'))).toBe(true) // source untouched
  })

  it('create refuses to overwrite an existing entry', async () => {
    const r = await call<{ ok: boolean; error?: string }>('fs:create', 'a.txt', false)
    expect(r.ok).toBe(false)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello')
  })
})

// B3(2026-11-07):写分支原先只 realpath **父目录**,最后一段是软链时 writeFileSync 顺着它写到
// 链接指的地方 —— 同一个文件,读(realpath 整条)拒、写放行;悬空链接更是会在项目外**新建**
// 文件。上面那组越界用例全是 `../` 和普通文件,缺的正是「最后一段是链接」这一格。
//
// 拒绝的几格让别的条件全成立:相对路径合法、父目录就在项目里、expectMtime 就是目标此刻的
// mtime(冲突闸放行)—— 只差「链接最终指到项目外」这一个。对照组形状一模一样,只把链接目标
// 换到项目内:它们必须照常写,否则「一律不跟链接」这种过头的修法也能把拒绝那几格测绿。
describe('fs:write —— 最后一段是软链(B3)', () => {
  const mtime = (p: string): number => statSync(p).mtimeMs
  const save = (rel: string, text: string, expectMtime: number): Promise<WriteResult> =>
    call<WriteResult>('fs:write', rel, text, expectMtime)

  it('指到项目外的已有文件 ⇒ 拒,和读那条同一个结论;外面那份一个字节不动', async () => {
    const target = join(outsideDir, 'secret.txt')
    symlinkSync(target, join(projectDir, 'link.txt'))
    expect(await call('fs:read', 'link.txt')).toBeNull() // 读那条本来就拒
    expect(await save('link.txt', 'LEAKED', mtime(target))).toEqual({ ok: false, conflict: false, mtime: 0 })
    expect(readFileSync(target, 'utf8')).toBe('TOPSECRET')
  })

  it('悬空链接指到项目外不存在的路径 ⇒ 拒,外面不会多出一个文件', async () => {
    const target = join(outsideDir, 'fresh.txt')
    symlinkSync(target, join(projectDir, 'fresh.txt'))
    // expectMtime 取"刚才读到的"那种正数:自动保存撞上一个刚被换成链接的文件,就是这个形状。
    expect((await save('fresh.txt', 'NEW', Date.now())).ok).toBe(false)
    expect(existsSync(target)).toBe(false)
  })

  it('相对写法的悬空链接指到项目外 ⇒ 一样拒', async () => {
    symlinkSync('../outside/rel.txt', join(projectDir, 'rel.txt'))
    expect((await save('rel.txt', 'NEW', Date.now())).ok).toBe(false)
    expect(existsSync(join(outsideDir, 'rel.txt'))).toBe(false)
  })

  it('先跳到项目内另一条悬空链接、再出去的链 ⇒ 一样拒', async () => {
    // hop.txt → sub/mid.txt(项目内、悬空)→ 项目外:只跟一跳的话会在 mid 那儿判成"在项目内"。
    symlinkSync(join(outsideDir, 'chained.txt'), join(projectDir, 'sub', 'mid.txt'))
    symlinkSync('sub/mid.txt', join(projectDir, 'hop.txt'))
    expect((await save('hop.txt', 'NEW', Date.now())).ok).toBe(false)
    expect(existsSync(join(outsideDir, 'chained.txt'))).toBe(false)
  })

  // 链接文本里带 `..`、而 `..` 前面那一段本身是指到项目外的目录链接:内核先跟链接再退一级,落在
  // 项目外;JS 版 realpathSync 却把 `..` 按字面消掉,算成项目内的同名文件。项目里刻意放一份同名
  // 的诱饵 —— 按字面算的那一种修法会被它骗过去。
  describe('链接文本里的 `..` 按内核的走法算,不按字面', () => {
    beforeEach(() => {
      mkdirSync(join(outsideDir, 'deep'))
      symlinkSync(join(outsideDir, 'deep'), join(projectDir, 'sublink'))
      writeFileSync(join(projectDir, 'secret.txt'), 'DECOY', 'utf8')
    })

    it('`link.txt → sublink/../secret.txt`(落在项目外的已有文件)⇒ 拒,两份都不动', async () => {
      const target = join(outsideDir, 'secret.txt')
      symlinkSync('sublink/../secret.txt', join(projectDir, 'link.txt'))
      expect(await save('link.txt', 'LEAKED', mtime(target))).toEqual({ ok: false, conflict: false, mtime: 0 })
      expect(readFileSync(target, 'utf8')).toBe('TOPSECRET')
      expect(readFileSync(join(projectDir, 'secret.txt'), 'utf8')).toBe('DECOY')
    })

    it('悬空的 `fresh.txt → sublink/../made.txt` ⇒ 拒,项目外不会新建', async () => {
      symlinkSync('sublink/../made.txt', join(projectDir, 'fresh.txt'))
      expect((await save('fresh.txt', 'NEW', Date.now())).ok).toBe(false)
      expect(existsSync(join(outsideDir, 'made.txt'))).toBe(false)
    })

    // 这一格不是叶子,是中间那段目录链接 —— 原来那道 ① 用 JS 版 realpath,同一个根因。
    it('目录链接 `d → sublink/../deep2` 下面写新文件 ⇒ 拒,项目外不会新建', async () => {
      mkdirSync(join(outsideDir, 'deep2'))
      mkdirSync(join(projectDir, 'deep2'))
      symlinkSync('sublink/../deep2', join(projectDir, 'd'))
      expect((await save('d/x.txt', 'NEW', Date.now())).ok).toBe(false)
      expect(existsSync(join(outsideDir, 'deep2', 'x.txt'))).toBe(false)
    })

    it('对照:`..` 前面那段是项目内的目录链接、最终落在项目内 ⇒ 照常写(已有 / 悬空)', async () => {
      symlinkSync(join(projectDir, 'sub'), join(projectDir, 'insub'))
      symlinkSync('insub/../a.txt', join(projectDir, 'via.txt'))
      symlinkSync('insub/../later.txt', join(projectDir, 'via2.txt'))
      expect(await save('via.txt', 'VIA-DOTDOT', mtime(join(projectDir, 'a.txt')))).toMatchObject({ ok: true })
      expect((await save('via2.txt', 'LATER', Date.now())).ok).toBe(true)
      expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('VIA-DOTDOT')
      expect(readFileSync(join(projectDir, 'later.txt'), 'utf8')).toBe('LATER')
    })
  })

  it('对照:指到项目内的已有文件 ⇒ 照常写进它指的那份,链接还是链接', async () => {
    const target = join(projectDir, 'sub', 'b.txt')
    symlinkSync(target, join(projectDir, 'link.txt'))
    expect(await save('link.txt', 'VIA-LINK', mtime(target))).toMatchObject({ ok: true, conflict: false })
    expect(readFileSync(target, 'utf8')).toBe('VIA-LINK')
    expect(lstatSync(join(projectDir, 'link.txt')).isSymbolicLink()).toBe(true)
  })

  it('对照:悬空链接指到项目内还不存在的路径(绝对 / 相对 / 两跳)⇒ 照常写,建出来的是它指的那份', async () => {
    symlinkSync(join(projectDir, 'sub', 'abs-later.txt'), join(projectDir, 'fresh.txt'))
    symlinkSync('sub/rel-later.txt', join(projectDir, 'rel.txt'))
    symlinkSync(join(projectDir, 'sub', 'end.txt'), join(projectDir, 'sub', 'mid.txt'))
    symlinkSync('sub/mid.txt', join(projectDir, 'hop.txt'))
    expect((await save('fresh.txt', 'A', Date.now())).ok).toBe(true)
    expect((await save('rel.txt', 'R', Date.now())).ok).toBe(true)
    expect((await save('hop.txt', 'H', Date.now())).ok).toBe(true)
    expect(readFileSync(join(projectDir, 'sub', 'abs-later.txt'), 'utf8')).toBe('A')
    expect(readFileSync(join(projectDir, 'sub', 'rel-later.txt'), 'utf8')).toBe('R')
    expect(readFileSync(join(projectDir, 'sub', 'end.txt'), 'utf8')).toBe('H')
  })

  it('对照:普通文件照常写', async () => {
    const target = join(projectDir, 'a.txt')
    expect(await save('a.txt', 'PLAIN', mtime(target))).toMatchObject({ ok: true, conflict: false })
    expect(readFileSync(target, 'utf8')).toBe('PLAIN')
  })

  // 同一个写分支(safeResolve 的 mustExist=false)还有新建 / 改名两个调用方。它们本来就写不出去
  // —— 新建用 `wx`,O_EXCL 碰到任何链接(悬空的也算)都 EEXIST;建目录的 mkdir 不跟悬空链接;
  // rename 换掉的是链接这个目录项本身,不跟它走 —— 钉一句「外面不会多出东西」,不钉放不放行。
  it('同一写分支的新建 / 改名撞上出界悬空链接,外面也不会多出东西', async () => {
    const target = join(outsideDir, 'c2.txt')
    symlinkSync(target, join(projectDir, 'c2.txt'))
    expect((await call<{ ok: boolean }>('fs:create', 'c2.txt', false)).ok).toBe(false)
    expect((await call<{ ok: boolean }>('fs:create', 'c2.txt', true)).ok).toBe(false)
    await call('fs:rename', 'a.txt', 'c2.txt')
    expect(existsSync(target)).toBe(false)
  })
})

// 预览票(`selena-preview://` 的 URL)。这条闸门有两段,坏掉的表现完全不同:
//  · **放行名单**是 shared/file-kind 的 needsPreviewTicket。松了不会报错,只是多一条
//    「凭 URL 就能读」的口子 —— 所以这里逐个后缀钉住,别写成"不是文本就给";
//  · **路径闸门**沿用 rootFor / safeResolve。2026-08-19 把名单从"只有 html"放宽到
//    html/svg/image/pdf/音视频时,风险正是那段判断被顺手一起放宽 —— 这组用例专门盯它。
describe('fs:preview-url (预览票的闸门)', () => {
  // 这条通道本身是同步的(它对远程项目根本不适用,见 fs-ipc 的 previewUrl 顶注),但 `call`
  // 统一成了 async —— 所以助手也 async,await 一个非 Promise 是 no-op。
  const url = (p: string, pid?: string): Promise<string | null> => call<string | null>('fs:preview-url', p, pid)

  it('放行名单:能渲染的给票,纯文本不给', async () => {
    for (const name of ['page.html', 'logo.svg', 'shot.png', 'spec.pdf', 'clip.mp4', 'talk.m4a']) {
      writeFileSync(join(projectDir, name), 'x', 'utf8')
      expect(await url(name), name).toMatch(/^selena-preview:\/\/f\//)
    }
    // .md 的正文走 fs:read 就够了,不必多开一条没有身份可验的路。
    for (const name of ['a.txt', 'README.md', 'notes.mov', 'x.zip']) {
      writeFileSync(join(projectDir, name), 'x', 'utf8')
      expect(await url(name), name).toBeNull()
    }
  })

  it('路径闸门:后缀对了也爬不出项目', async () => {
    writeFileSync(join(outsideDir, 'evil.html'), '<b>x</b>', 'utf8')
    writeFileSync(join(outsideDir, 'evil.pdf'), '%PDF-1.4', 'utf8')
    expect(await url('../outside/evil.html')).toBeNull()
    expect(await url('../outside/evil.pdf')).toBeNull()
    expect(await url('missing.pdf')).toBeNull() // 不存在的不给票
    expect(await url(42 as unknown as string)).toBeNull()
    expect(await url('a.html', 'nope')).toBeNull() // 认不出的 projectId
  })

  it('绝对路径是那道刻意的授权逃逸(和 fs:read 同一条规矩)', async () => {
    const ext = join(outsideDir, 'plan.pdf')
    writeFileSync(ext, '%PDF-1.4', 'utf8')
    expect(await url(ext)).toMatch(/^selena-preview:\/\/f\//)
    expect(await url(join(outsideDir, 'ghost.pdf'))).toBeNull()
  })

  it('相对路径按 NAMED 项目解析,不是按当前项目', async () => {
    writeFileSync(join(otherDir, 'only-there.pdf'), '%PDF-1.4', 'utf8')
    expect(await url('only-there.pdf', 'pB')).toMatch(/^selena-preview:\/\/f\//)
    expect(await url('only-there.pdf', 'pA')).toBeNull()
  })

  // ── 远程项目(§3.5(B))──────────────────────────────────────────────────────
  //
  // 这里原来一律 null。翻过来之后,这一支和本机那支唯一的共同点是**放行名单**;路径闸门
  // 是另一套,盯三件事:
  //   ① 不 realpath、不 stat —— `pVM` 的根在这台机器上根本不存在(VM_ROOT),它照样发得出票;
  //   ② 登记进 allowedRoots 的必须是 (项目根, 引擎),否则子资源 `./a.css` 那一跳会掉回本机分支,
  //      去读**这台 mac 的盘** —— 那正是整条链路的前提所禁止的;
  //   ③ 远端**没有**「项目外的绝对路径」这个口子(本机那支有)。
  //
  // 变异验证(改 fs-ipc.ts 一行 → 跑本文件 → 精确还原):
  //   F 整个 remote 分支去掉(回到 rootFor 那条)          → 「远程项目也发票」红
  //   G `allowPreviewRoot` 的 engine 传 null 而不是 id     → 「子资源解析回同一台机器」红
  //   H `inner === null` 的判断去掉                        → 「项目外的绝对路径不认」红
  //   I `inner === '.'` 的判断去掉                         → 「根本身不给票」红(只有 pVMH 那半会红)
  describe('远程项目', () => {
    beforeEach(() => clearPreviewRoots())
    afterEach(() => clearPreviewRoots())

    it('★ 远程项目也发票 —— 相对路径拼回 VM 里的绝对路径(mac 上没有这条路径,不 stat)', async () => {
      const u = await url('docs/index.html', 'pVM')
      expect(u).toBe(previewUrlFor(`${VM_ROOT}/docs/index.html`))
      expect(resolvePreviewTarget(u!)).toEqual({
        remote: true,
        engine: 'colima',
        root: VM_ROOT,
        rel: 'docs/index.html'
      })
    })

    it('★ 子资源解析回同一台机器(登记的是项目根 + 引擎)', async () => {
      await url('docs/index.html', 'pVM')
      // 这一跳不经过 fs-ipc:iframe 里 `<link href="./a.css">` 直接变成下一个协议请求。
      expect(resolvePreviewTarget(previewUrlFor(`${VM_ROOT}/docs/a.css`))).toMatchObject({
        remote: true,
        engine: 'colima',
        rel: 'docs/a.css'
      })
    })

    it('项目内的绝对路径认 —— agent 在 VM 里报的路径全是绝对的', async () => {
      expect(await url(`${VM_ROOT}/spec.pdf`, 'pVM')).toBe(previewUrlFor(`${VM_ROOT}/spec.pdf`))
    })

    it('★ 项目外的绝对路径不认(远端没有那道刻意的逃逸口)', async () => {
      expect(await url('/etc/whatever.pdf', 'pVM')).toBeNull()
      expect(await url(`${VM_ROOT}-evil/x.pdf`, 'pVM')).toBeNull()
    })

    // 「根本身」有两道答它:后缀名单先挡掉绝大多数(项目根一般没后缀),但根**自己**叫
    // `site.html` 时就漏过那道了 —— 这才是 `inner === '.'` 唯一够得着的输入。少了它,
    // fs-ipc 会发一条 `…/site.html/.` 的票,协议那头再 403:编辑器于是画一个报错的 iframe,
    // 而不是退回文本视图。**发一张打不开的票比不发票更糟**。
    it('★ 根本身不给票 —— 包括根目录自己就叫 site.html 的情况', async () => {
      expect(await url(VM_ROOT, 'pVM')).toBeNull() // 无后缀:名单那道就拦了
      expect(await url(VM_ROOT_H, 'pVMH')).toBeNull() // 有后缀:靠 inner === '.'
      expect(await url('.', 'pVMH')).toBeNull()
      expect(await url(`${VM_ROOT_H}/a.pdf`, 'pVMH')).toMatch(/^selena-preview:\/\/f\//) // 里面的文件照发
    })

    it('放行名单是同一张:.md/.txt 在远程也不发票', async () => {
      expect(await url('README.md', 'pVM')).toBeNull()
      expect(await url('a.txt', 'pVM')).toBeNull()
      expect(await url('page.html', 'pVM')).toMatch(/^selena-preview:\/\/f\//)
    })
  })
})

// 「用系统默认应用打开」把路径递给操作系统去执行,所以它那道闸门和读文件那道一样紧 ——
// 而这条一旦松了是**静默**的:菜单照常点得动,只是打开了项目外的东西。
describe('fs:open-in-app (树右键 用系统默认应用打开)', () => {
  const openPath = shell.openPath as unknown as ReturnType<typeof vi.fn>
  beforeEach(() => openPath.mockClear())

  it('opens a file inside the project, by its REAL path', async () => {
    call('fs:open-in-app', 'sub/b.txt')
    expect(openPath).toHaveBeenCalledTimes(1)
    expect(existsSync(openPath.mock.calls[0][0] as string)).toBe(true)
    expect(readFileSync(openPath.mock.calls[0][0] as string, 'utf8')).toBe('nested')
  })

  it("opens the project folder itself for '.'", () => {
    call('fs:open-in-app', '.')
    expect(openPath).toHaveBeenCalledTimes(1)
  })

  it('refuses ../ traversal and a non-string path', async () => {
    call('fs:open-in-app', '../outside/secret.txt')
    call('fs:open-in-app', 'nope/missing.txt')
    call('fs:open-in-app', 42)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('resolves relative paths against the NAMED project, not the current one', async () => {
    call('fs:open-in-app', 'a.txt', 'pB')
    expect(readFileSync(openPath.mock.calls[0][0] as string, 'utf8')).toBe('OTHER-PROJECT')
  })
})

// P0-2: the editor hands back the mtime it last read so a save can't silently clobber
// an edit the agent made in between. mtimes are compared exactly — APFS moves them by
// as little as 0.1 ms per rewrite, so any tolerance would swallow real conflicts.
describe('fs:write mtime conflict guard', () => {
  const bump = (rel: string, text: string): void => {
    const p = join(projectDir, rel)
    writeFileSync(p, text, 'utf8')
    // Push mtime unambiguously past the baseline (a same-instant rewrite is a TOCTOU
    // window no mtime scheme can close; this test is about the detection, not that race).
    const t = new Date(Date.now() + 5000)
    utimesSync(p, t, t)
  }

  it('writes through when the file is untouched since the read', async () => {
    const read = (await call<ReadResult>('fs:read', 'a.txt'))!
    const w = await call<WriteResult>('fs:write', 'a.txt', 'mine', read.mtime)
    expect(w).toMatchObject({ ok: true, conflict: false })
    expect(w.mtime).toBeGreaterThanOrEqual(read.mtime)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('mine')
  })

  it('refuses (conflict) when someone else wrote the file after the read', async () => {
    const read = (await call<ReadResult>('fs:read', 'a.txt'))!
    bump('a.txt', 'the agent was here')
    const w = await call<WriteResult>('fs:write', 'a.txt', 'mine', read.mtime)
    expect(w).toMatchObject({ ok: false, conflict: true })
    // The other side's content survives — that's the whole point.
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('the agent was here')
  })

  it('expectMtime 0 / omitted forces the overwrite (「用我的覆盖」)', async () => {
    const read = (await call<ReadResult>('fs:read', 'a.txt'))!
    bump('a.txt', 'the agent was here')
    expect((await call<WriteResult>('fs:write', 'a.txt', 'mine', 0)).ok).toBe(true)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('mine')
    bump('a.txt', 'again')
    expect((await call<WriteResult>('fs:write', 'a.txt', 'mine2')).ok).toBe(true)
    expect(read.mtime).toBeGreaterThan(0)
  })

  it('the returned mtime is a usable baseline for the NEXT save', async () => {
    const read = (await call<ReadResult>('fs:read', 'a.txt'))!
    const first = await call<WriteResult>('fs:write', 'a.txt', 'one', read.mtime)
    // Re-using the stale read mtime would now conflict; the write's mtime must not.
    expect((await call<WriteResult>('fs:write', 'a.txt', 'two', first.mtime)).ok).toBe(true)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('two')
  })

  it('lets a write through when the target does not exist yet (nothing to clobber)', async () => {
    const w = await call<WriteResult>('fs:write', 'sub/fresh.txt', 'new', 1)
    expect(w).toMatchObject({ ok: true, conflict: false })
  })
})

describe('fs:find-files (composer 附件 / @ 引用)', () => {
  it('returns project-relative file paths, recursing subdirs', async () => {
    const all = await call<string[]>('fs:find-files', '')
    expect(all).toContain('a.txt')
    expect(all).toContain('sub/b.txt')
  })

  it('skips ignored / hidden dirs (node_modules, .git)', async () => {
    const all = await call<string[]>('fs:find-files', '')
    expect(all.every((p) => !p.startsWith('node_modules') && !p.startsWith('.git'))).toBe(true)
  })

  it('matches on the PATH (filename), not file content', async () => {
    // "hello" is the CONTENT of a.txt but not in any path → no match; the filename does.
    expect(await call<string[]>('fs:find-files', 'hello')).toEqual([])
    expect(await call<string[]>('fs:find-files', 'a.txt')).toContain('a.txt')
    expect(await call<string[]>('fs:find-files', 'b')).toContain('sub/b.txt')
  })

  // The cap is per-caller now: the「+」popover wants a short list, the 文件树过滤框 / ⌘P want
  // as many as they can show. Both the default and the raise must stay bounded — this walks
  // the whole project, so "no limit" is not on the menu.
  it('caps results at 50 by default and honours a raised limit up to 500', async () => {
    for (let i = 0; i < 60; i++) writeFileSync(join(projectDir, `many-${i}.txt`), 'x', 'utf8')
    expect((await call<string[]>('fs:find-files', 'many-')).length).toBe(50)
    expect((await call<string[]>('fs:find-files', 'many-', undefined, 60)).length).toBe(60)
    // Above the hard ceiling the ceiling wins (60 files exist, so this proves the clamp
    // didn't reject the call — asking for 9999 still walks and returns what's there).
    expect((await call<string[]>('fs:find-files', 'many-', undefined, 9999)).length).toBe(60)
    // Junk / non-positive limits fall back to the default rather than returning nothing.
    expect((await call<string[]>('fs:find-files', 'many-', undefined, 0)).length).toBe(50)
    expect((await call<string[]>('fs:find-files', 'many-', undefined, 'lots')).length).toBe(50)
  })

  it('ranks a basename hit above a path-only hit', async () => {
    // Query "sub" matches the DIR segment of sub/b.txt (path) but is the basename of nothing
    // here; add a file literally named to prove basename-first ordering.
    writeFileSync(join(projectDir, 'sub', 'a.txt'), 'x', 'utf8')
    const r = await call<string[]>('fs:find-files', 'a.txt')
    // both a.txt and sub/a.txt match on basename; the shorter path sorts first
    expect(r.indexOf('a.txt')).toBeLessThan(r.indexOf('sub/a.txt'))
  })
})

// 树右键的 剪切/复制/粘贴 与 复制副本 都落在这两个操作上。核心不对称:COPY 撞名字要自动
// 改名(粘回原处就是"做个副本",不能死路),MOVE 撞名字必须响亮地失败(悄悄改名会让人以为
// 移动成功了,却拿到一个改了名的文件)。
describe('fs:copy (粘贴 / 复制副本)', () => {
  type Copy = { ok: boolean; error: string; path: string }

  it('copies a file into another folder, keeping its name', async () => {
    const r = await call<Copy>('fs:copy', 'a.txt', 'sub')
    expect(r).toMatchObject({ ok: true, path: 'sub/a.txt' })
    expect(readFileSync(join(projectDir, 'sub/a.txt'), 'utf8')).toBe('hello')
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello') // 原件还在
  })

  it('auto-uniquifies in the SAME folder — 复制→粘贴 原地 = 做个副本', async () => {
    expect((await call<Copy>('fs:copy', 'a.txt', '.')).path).toBe('a 副本.txt')
    expect((await call<Copy>('fs:copy', 'a.txt', '.')).path).toBe('a 副本 2.txt')
    expect(readFileSync(join(projectDir, 'a 副本.txt'), 'utf8')).toBe('hello')
  })

  it('copies a folder recursively', async () => {
    mkdirSync(join(projectDir, 'sub/deep'), { recursive: true })
    writeFileSync(join(projectDir, 'sub/deep/c.txt'), 'deep', 'utf8')
    const r = await call<Copy>('fs:copy', 'sub', '.')
    expect(r).toMatchObject({ ok: true, path: 'sub 副本' })
    expect(readFileSync(join(projectDir, 'sub 副本/deep/c.txt'), 'utf8')).toBe('deep')
  })

  it('refuses a folder into itself / its own descendant (would recurse forever)', async () => {
    expect((await call<Copy>('fs:copy', 'sub', 'sub')).ok).toBe(false)
    mkdirSync(join(projectDir, 'sub/deep'), { recursive: true })
    const r = await call<Copy>('fs:copy', 'sub', 'sub/deep')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('自己里面')
    expect(existsSync(join(projectDir, 'sub/deep/sub'))).toBe(false)
  })

  it('stays inside the project (both ends fenced)', async () => {
    expect((await call<Copy>('fs:copy', '../outside/secret.txt', '.')).ok).toBe(false)
    expect(existsSync(join(projectDir, 'secret.txt'))).toBe(false)
    expect((await call<Copy>('fs:copy', 'a.txt', '../outside')).ok).toBe(false)
    expect(existsSync(join(outsideDir, 'a.txt'))).toBe(false)
  })

  it('refuses a destination that is a FILE, not a folder', async () => {
    expect((await call<Copy>('fs:copy', 'sub/b.txt', 'a.txt')).ok).toBe(false)
  })

  it('copies inside the NAMED project, never the current one', async () => {
    // current is pA; this copy belongs to pB — pA must not gain a file.
    expect((await call<Copy>('fs:copy', 'a.txt', '.', 'pB')).path).toBe('a 副本.txt')
    expect(existsSync(join(otherDir, 'a 副本.txt'))).toBe(true)
    expect(existsSync(join(projectDir, 'a 副本.txt'))).toBe(false)
    expect((await call<Copy>('fs:copy', 'a.txt', '.', 'bogus')).ok).toBe(false) // 未知 id 失败即拒
  })
})

// 剪切→粘贴 走的是 rename。撞名字的失败已有覆盖(见上面的 create/rename),这里守的是
// "把文件夹移进它自己里面":renameSync 只会抛 EINVAL,报出来是那句没头没脑的通用失败。
describe('fs:rename — 文件夹不能移进自己里面', () => {
  it('reports it in 大白话 instead of the generic failure', async () => {
    const r = await call<{ ok: boolean; error: string }>('fs:rename', 'sub', 'sub/inner')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('自己里面')
    expect(existsSync(join(projectDir, 'sub/b.txt'))).toBe(true) // 原样不动
  })
})

// 「在此文件夹中搜索」。两条要点:命中路径仍是**项目相对**的(渲染层只认这个,否则点一下
// 打不开文件),以及范围本身不成立时要报错 —— "搜不了"和"搜遍了没有"绝不能长得一样。
describe('fs:search 文件夹范围', () => {
  type Search = { hits: { path: string }[]; truncated: boolean; error?: string }
  const paths = (r: Search): string[] => r.hits.map((h) => h.path)

  it('limits the walk to the folder but keeps project-relative hit paths', async () => {
    writeFileSync(join(projectDir, 'sub', 'c.txt'), 'needle here', 'utf8')
    writeFileSync(join(projectDir, 'top.txt'), 'needle here', 'utf8')
    expect(paths(await call<Search>('fs:search', 'needle', {}))).toEqual(
      expect.arrayContaining(['top.txt', 'sub/c.txt'])
    )
    const scoped = await call<Search>('fs:search', 'needle', { dir: 'sub' })
    expect(paths(scoped)).toEqual(['sub/c.txt']) // 项目相对,不是 'c.txt'
  })

  it("treats '.' / omitted as the whole project", async () => {
    writeFileSync(join(projectDir, 'top.txt'), 'needle', 'utf8')
    expect(paths(await call<Search>('fs:search', 'needle', { dir: '.' }))).toContain('top.txt')
  })

  it('reports an unusable scope instead of returning 0 hits', async () => {
    expect((await call<Search>('fs:search', 'needle', { dir: 'nope' })).error).toBeTruthy()
    expect((await call<Search>('fs:search', 'needle', { dir: 'a.txt' })).error).toBeTruthy() // 是文件不是文件夹
    expect((await call<Search>('fs:search', 'needle', { dir: '../outside' })).error).toBeTruthy() // 越界
  })

  it('files 转发到底:只搜点名的那几个;形状不对的整条不搜,不能悄悄变成搜整个项目', async () => {
    writeFileSync(join(projectDir, 'a.txt'), 'needle', 'utf8')
    writeFileSync(join(projectDir, 'b.txt'), 'needle', 'utf8')
    expect(paths(await call<Search>('fs:search', 'needle', { files: ['b.txt'] }))).toEqual(['b.txt'])
    expect(paths(await call<Search>('fs:search', 'needle', { files: [] }))).toEqual([])
    for (const files of ['b.txt', ['b.txt', 3], null]) {
      const r = await call<Search>('fs:search', 'needle', { files })
      expect(r.hits).toEqual([])
      expect(r.error).toBeTruthy()
    }
  })

  // ── flags.hidden(B5b 加的那一位)──────────────────────────────────────────────
  //
  // 它是**给程序化扫描用的**,界面上的搜索框不该有这个开关(没人想在 `.venv` 里翻)。所以
  // `fs:search` 这条 IPC 刻意**不转发**它 —— 下面这条钉的就是"渲染层打不开它"。
  it('★★ fs:search 不转发 hidden —— 渲染层打不开这一位', async () => {
    mkdirSync(join(projectDir, '.claude'), { recursive: true })
    writeFileSync(join(projectDir, '.claude', 'settings.local.json'), '{"allow":["Read(needle/**)"]}', 'utf8')
    writeFileSync(join(projectDir, 'top.txt'), 'needle', 'utf8')
    expect(paths(await call<Search>('fs:search', 'needle', {}))).toEqual(['top.txt'])
    expect(paths(await call<Search>('fs:search', 'needle', { hidden: true }))).toEqual(['top.txt'])
  })
})

// ── 本机搜索 / 文件索引不一口气占住主进程(P9b,2026-10-30)──────────────────────
//
// fs-core 那头钉了"异步版途中会让出";这里钉的是**接线**:界面那几条 IPC 走的确实是异步版。
// 判据同 fs-core-search.test.ts:请求发出后排的 setImmediate 要先于它完成。
describe('fs:search / fs:find-files 途中让出事件循环', () => {
  // 夹具要够大到让出**至少两次**:第一次让出排在用例的 setImmediate 之前,轮不到它;
  // 第二次才排在它之后。150 个目录 ≈ 150 步,远超 fs-core 的 YIELD_EVERY(32)× 2。
  beforeEach(() => {
    for (let d = 0; d < 150; d++) {
      mkdirSync(join(projectDir, `d${d}`), { recursive: true })
      writeFileSync(join(projectDir, `d${d}`, 'f.txt'), 'needle', 'utf8')
    }
  })

  for (const [ch, args] of [
    ['fs:search', ['needle', {}]],
    ['fs:find-files', ['f.txt']],
    ['fs:find-dirs', ['d1']],
    ['fs:list-all-files', []]
  ] as const) {
    it(`${ch}`, async () => {
      if (!handlers.has(ch)) throw new Error(`没有 ${ch} 这条 handler —— 通道名改了?`)
      const order: string[] = []
      const p = call(ch, ...args).then(() => order.push('done'))
      setImmediate(() => order.push('tick'))
      await p
      expect(order).toEqual(['tick', 'done'])
    })
  }
})

// ── searchIn(flags.hidden)—— B5b 的扫描直接调它,不经 fs:search ─────────────────
//
// 默认跳过一切 `.` 开头的是界面该有的行为;但 B5b 要扫的「换了目录就该跟着改」的引用,价值最高
// 的三类恰好全在点目录里(`.claude/settings.local.json`、`.vscode/*.json`、`.idea/*`)——
// 不放行的话,「扫过一遍没找到」和「根本没去看」长得一模一样。
describe('searchIn 的 flags.hidden', () => {
  const F = { caseSensitive: false, wholeWord: false, regex: false }
  const paths = (r: { hits: { path: string }[] }): string[] => r.hits.map((h) => h.path).sort()

  beforeEach(() => {
    mkdirSync(join(projectDir, '.claude'), { recursive: true })
    writeFileSync(join(projectDir, '.claude', 'settings.local.json'), '{"allow":["Read(needle/**)"]}', 'utf8')
    writeFileSync(join(projectDir, '.dotfile'), 'needle', 'utf8')
    writeFileSync(join(projectDir, 'top.txt'), 'needle', 'utf8')
  })

  it('★★ 不给 / 给 false → 老行为(点开头的整片跳过)', () => {
    expect(paths(searchIn(projectDir, 'needle', F))).toEqual(['top.txt'])
    expect(paths(searchIn(projectDir, 'needle', { ...F, hidden: false }))).toEqual(['top.txt'])
  })

  it('★★ 给 true → 点目录和点文件都看得见', () => {
    expect(paths(searchIn(projectDir, 'needle', { ...F, hidden: true }))).toEqual([
      '.claude/settings.local.json',
      '.dotfile',
      'top.txt'
    ])
  })

  it('★★ hidden 放行的只是「点开头」这一条 —— IGNORED(含 .git)照旧整片跳过', () => {
    // 这条是硬不变式:B5b 会拿命中行去做**文本替换**,改到 `.git` 里的路径就是毁仓库。
    // 而 `.git` 恰好也是点开头的,所以"放行点开头"这个改动天然有把它一起放进来的风险。
    for (const d of ['.git', 'node_modules', 'dist', '.cache']) {
      mkdirSync(join(projectDir, d), { recursive: true })
      writeFileSync(join(projectDir, d, 'x.txt'), 'needle', 'utf8')
    }
    expect(paths(searchIn(projectDir, 'needle', { ...F, hidden: true }))).toEqual([
      '.claude/settings.local.json',
      '.dotfile',
      'top.txt'
    ])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The project is a REQUEST PARAMETER (multi-project tabs).
// ─────────────────────────────────────────────────────────────────────────────
//
// This is the regression these tests exist for: editor panes are resident per project,
// so a background pane's auto-save can land AFTER the user switched projects. Resolving
// its relative path against "current" would overwrite a same-named file in the wrong
// tree. Every case below is checked by reading BOTH temp dirs from the test process.
describe('project scoping', () => {
  it('writes into the NAMED project even when another one is current', async () => {
    // current is pA; the flush belongs to pB.
    const w = await call<WriteResult>('fs:write', 'a.txt', 'EDITED-IN-B', 0, 'pB')
    expect(w.ok).toBe(true)
    expect(readFileSync(join(otherDir, 'a.txt'), 'utf8')).toBe('EDITED-IN-B')
    // ...and pA (the current project) is untouched.
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello')
  })

  it('FAILS CLOSED on an unknown project id instead of falling back to current', async () => {
    const w = await call<WriteResult>('fs:write', 'a.txt', 'SHOULD-NOT-LAND', 0, 'removed-project')
    expect(w.ok).toBe(false)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello')
    expect(readFileSync(join(otherDir, 'a.txt'), 'utf8')).toBe('OTHER-PROJECT')
    expect(existsSync(join(projectDir, 'a.txt.tmp'))).toBe(false)
  })

  it('reads the NAMED project — a stale read would re-baseline the buffer + mtime', async () => {
    expect((await call<ReadResult>('fs:read', 'a.txt', 'pB'))?.content).toBe('OTHER-PROJECT')
    expect((await call<ReadResult>('fs:read', 'a.txt', 'pA'))?.content).toBe('hello')
    expect(await call<ReadResult>('fs:read', 'a.txt', 'nope')).toBeNull()
  })

  it('scopes list / search / find-files to the named project', async () => {
    writeFileSync(join(otherDir, 'only-in-b.txt'), 'needle', 'utf8')
    expect((await call<{ name: string }[]>('fs:list', '.', 'pB')).map((e) => e.name)).toContain('only-in-b.txt')
    expect((await call<{ name: string }[]>('fs:list', '.', 'pA')).map((e) => e.name)).not.toContain('only-in-b.txt')
    expect(await call<string[]>('fs:find-files', 'only-in-b', 'pB')).toContain('only-in-b.txt')
    expect(await call<string[]>('fs:find-files', 'only-in-b', 'pA')).toEqual([])
    const hits = (await call<{ hits: { path: string }[] }>('fs:search', 'needle', {}, 'pB')).hits
    expect(hits.map((h) => h.path)).toContain('only-in-b.txt')
    expect((await call<{ hits: unknown[] }>('fs:search', 'needle', {}, 'pA')).hits).toEqual([])
  })

  it('scopes create / rename / trash to the named project', async () => {
    expect((await call<{ ok: boolean }>('fs:create', 'made.txt', false, 'pB')).ok).toBe(true)
    expect(existsSync(join(otherDir, 'made.txt'))).toBe(true)
    expect(existsSync(join(projectDir, 'made.txt'))).toBe(false)
    expect((await call<{ ok: boolean }>('fs:create', 'nope.txt', false, 'bogus')).ok).toBe(false)
    expect((await call<{ ok: boolean }>('fs:rename', 'made.txt', 'moved.txt', 'pB')).ok).toBe(true)
    expect(existsSync(join(otherDir, 'moved.txt'))).toBe(true)
  })

  it('still confines to the project it was told — no escaping via the id', async () => {
    expect(await call<ReadResult>('fs:read', '../project/a.txt', 'pB')).toBeNull()
    expect((await call<WriteResult>('fs:write', '../project/a.txt', 'X', 0, 'pB')).ok).toBe(false)
    expect(readFileSync(join(projectDir, 'a.txt'), 'utf8')).toBe('hello')
  })
})

describe('fs:watch keying (one watcher per window × project)', () => {
  // Keying watchers by sender alone meant a second resident pane's watch() silently
  // closed its sibling's. Both must stay live, and each tick must name its own project.
  function fakeSender(): { id: number; isDestroyed: () => boolean; once: () => void; send: ReturnType<typeof vi.fn> } {
    return { id: 7, isDestroyed: () => false, once: () => {}, send: vi.fn() }
  }

  it('keeps BOTH projects watched and tags each change with its project', async () => {
    const sender = fakeSender()
    handlers.get('fs:watch')!({ sender }, 'pA')
    handlers.get('fs:watch')!({ sender }, 'pB')
    const seen = (): unknown[] => sender.send.mock.calls.filter((c) => c[0] === 'fs:changed').map((c) => c[1])
    // Poll rather than sleep-once: a recursive watcher takes an unspecified moment to arm
    // (FSEvents on macOS), so a single write + fixed wait passes alone and drops events
    // under load. Keep touching both projects until both have reported.
    for (let i = 0; i < 25 && !(seen().includes('pA') && seen().includes('pB')); i++) {
      writeFileSync(join(projectDir, `tick-a-${i}.txt`), '1', 'utf8')
      writeFileSync(join(otherDir, `tick-b-${i}.txt`), '1', 'utf8')
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(seen()).toContain('pA')
    expect(seen()).toContain('pB')
    handlers.get('fs:unwatch')!({ sender }, 'pA')
    handlers.get('fs:unwatch')!({ sender }, 'pB')
  })

  it('ignores a watch for an unknown project (no id → no key → nothing to leak)', async () => {
    const sender = fakeSender()
    expect(() => handlers.get('fs:watch')!({ sender }, 'bogus')).not.toThrow()
    writeFileSync(join(projectDir, 'tick-c.txt'), '1', 'utf8')
    expect(sender.send).not.toHaveBeenCalled()
  })

  // 提交**只动 `.git`**,工作区一个字节都不变 —— `.git` 整条被 IGNORED 丢掉的那阵子,提交完
  // Git 面板就还挂着刚提交掉的改动,只能手点 ↻(这条用例就是钉这个)。
  it('.git 里的写 → git:changed', async () => {
    const sender = fakeSender()
    handlers.get('fs:watch')!({ sender }, 'pA')
    const sent = (ch: string): unknown[] => sender.send.mock.calls.filter((c) => c[0] === ch).map((c) => c[1])
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true })
    // 同上:轮询到 watcher 真的武装好为止(FSEvents 的 arm 时机没有承诺)。
    // ⚠️ 每轮必须**等够 GIT_DEBOUNCE_MS(300ms)**:防抖是"最后一次事件之后再数",写得比它还
    // 密的话计时器一直被推后,这条永远等不到(第一版按 200ms 轮询就是这么挂的)。
    for (let i = 0; i < 12 && !sent('git:changed').includes('pA'); i++) {
      writeFileSync(join(projectDir, '.git', 'refs', 'heads', 'main'), `sha-${i}\n`, 'utf8')
      await new Promise((r) => setTimeout(r, 500))
    }
    expect(sent('git:changed')).toContain('pA')
    // ⚠️ 这里**不**断言「没有 fs:changed」。FSEvents 除了那些 `.git/...`,还会顺手报一条
    // **watcher 根目录自己**的名字(实测:`change "wp-3tBTKJ"`),那条按相对路径算不在 `.git`
    // 里,自然走 fs —— 和分流对不对无关,断言它只会换来一条看天吃饭的用例。
    // 「`.git` 的动静不冒充 fs」由下面 classifyWatchPath 那组纯函数用例钉死。
    handlers.get('fs:unwatch')!({ sender }, 'pA')
  }, 15_000)

  // ★★ 项目目录是仓库的**子目录**(monorepo 里开 `packages/app`)—— `.git` 完全在被监视的
  // 树之外,于是 `git:changed` 一次都收不到:提交完面板纹丝不动,而 magit 的"你正停在一次
  // rebase 中间"更是完全活在 gitdir 里。
  //
  // 这一种是四个盲区里**最常见**的,而旧注释里根本没提(它只列了 worktree / submodule /
  // --separate-git-dir 三种)。修法是第二个 watcher,见 fs-ipc 的 startGitDirWatch。
  it('★★ 项目是仓库子目录时,仓库根 .git 的写照样能叫醒面板', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'selena-mono-'))
    const sub = join(repoRoot, 'packages', 'app')
    try {
      execFileSync('git', ['init', '-q'], { cwd: repoRoot, stdio: 'pipe' })
      mkdirSync(sub, { recursive: true })
      EXTRA['pSub'] = sub

      const sender = fakeSender()
      handlers.get('fs:watch')!({ sender }, 'pSub')
      const sent = (): unknown[] => sender.send.mock.calls.filter((c) => c[0] === 'git:changed').map((c) => c[1])
      // 第二个 watcher 是**异步**装上的(要先 rev-parse 解析 gitdir),所以前几轮可能还没武装好。
      // 同上:每轮等够 GIT_DEBOUNCE_MS,写得比防抖还密的话计时器会一直被推后。
      for (let i = 0; i < 14 && !sent().includes('pSub'); i++) {
        writeFileSync(join(repoRoot, '.git', 'SELENA_PROBE'), `tick-${i}\n`, 'utf8')
        await new Promise((r) => setTimeout(r, 500))
      }
      expect(sent()).toContain('pSub')
      handlers.get('fs:unwatch')!({ sender }, 'pSub')
    } finally {
      delete EXTRA['pSub']
      rmSync(repoRoot, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('classifyWatchPath — 谁该被叫醒', () => {
  it('工作区的文件走 fs', async () => {
    expect(classifyWatchPath('src/main.ts')).toBe('fs')
    expect(classifyWatchPath('README.md')).toBe('fs')
    // 文件名拿不到时宁可多刷一次树,也别把改动漏掉。
    expect(classifyWatchPath('')).toBe('fs')
  })
  it('.git 里改仓库状态的那些走 git', async () => {
    expect(classifyWatchPath('.git/index')).toBe('git')
    expect(classifyWatchPath('.git/HEAD')).toBe('git')
    expect(classifyWatchPath('.git/refs/heads/main')).toBe('git')
    expect(classifyWatchPath('.git/logs/HEAD')).toBe('git')
  })
  it('对象库和锁文件是纯噪声', async () => {
    // 一次 fetch/gc 成百上千个,面板上没有一个字和它们有关。
    expect(classifyWatchPath('.git/objects/c7/552b78efd1724036bb8e0c95773d05c0bee70c')).toBe('skip')
    // 锁是"操作刚开始",真正的写紧跟其后;此刻去读还会读到一个做了一半的仓库。
    expect(classifyWatchPath('.git/index.lock')).toBe('skip')
    expect(classifyWatchPath('.git/refs/heads/main.lock')).toBe('skip')
    // ★ 和 classifyGitDirPath 那条成对:index.<后缀> 是中间态 index,index 本身不是。
    expect(classifyWatchPath('.git/index.stash.2035780')).toBe('skip')
    expect(classifyWatchPath('.git/index')).toBe('git')
  })
  it('其余 IGNORED 目录照旧整条丢掉', async () => {
    expect(classifyWatchPath('node_modules/react/index.js')).toBe('skip')
    expect(classifyWatchPath('src/x/node_modules/a.js')).toBe('skip')
    expect(classifyWatchPath('out/main/index.js')).toBe('skip')
    // 名字**以** .git 开头但不是 .git/ 的目录不能被误伤(.gitignore 改了树该刷新)。
    expect(classifyWatchPath('.gitignore')).toBe('fs')
  })
})

// 第二个 watcher 用的判据。路径是**相对 gitdir** 的,所以没有 `.git/` 前缀 —— 这一点本身
// 就是最容易写错的地方(照抄 classifyWatchPath 会因为少了那层前缀而全部误判)。
describe('classifyGitDirPath — gitdir 里谁该被叫醒', () => {
  it('改仓库状态的那些走 git(注意:没有 .git/ 前缀)', async () => {
    expect(classifyGitDirPath('index')).toBe('git')
    expect(classifyGitDirPath('HEAD')).toBe('git')
    expect(classifyGitDirPath('refs/heads/main')).toBe('git')
    // magit 的中间态全在这几个上 —— 收不到就等于「你正停在一次 rebase 中间」这块功能不存在
    expect(classifyGitDirPath('MERGE_HEAD')).toBe('git')
    expect(classifyGitDirPath('rebase-merge/done')).toBe('git')
    expect(classifyGitDirPath('CHERRY_PICK_HEAD')).toBe('git')
    expect(classifyGitDirPath('')).toBe('git') // 拿不到文件名时宁可多刷一次
  })
  it('对象库和锁文件照旧是噪声', async () => {
    expect(classifyGitDirPath('objects/c7/552b78efd1724036bb8e0c95773d05c0bee70c')).toBe('skip')
    expect(classifyGitDirPath('index.lock')).toBe('skip')
  })
  // ★ git 自己的**中间态 index**:和 .lock 同一种东西(操作做到一半),只是不叫 .lock。
  //   2026-09-21 顶层 watcher 落地后,一次 magit 全量探针里单是 index.stash.* 就多刷了 27 次
  //   ——每一次都让面板整个重建,表现是行被 detach、点不中。
  it('★ index.<后缀> 是中间态,但 index 本身正是要盯的那一个', async () => {
    expect(classifyGitDirPath('index.stash.2035780')).toBe('skip')
    expect(classifyGitDirPath('index.tmp-42')).toBe('skip')
    // ⚠️ 别把这条写成 startsWith('index') —— 那会把下面这个一起挡掉,而它是缺口本身。
    expect(classifyGitDirPath('index')).toBe('git')
  })
  // ★ 这两类是**别人的**动静,由别人自己那个 watcher 管。不挡的话,超级仓的面板会被每个
  // 子模块的每一次提交叫醒 —— 而它自己的状态一个字都没变。
  it('★ 子模块与其它 worktree 的私有状态归它们自己', async () => {
    expect(classifyGitDirPath('modules/vendor/lib/index')).toBe('skip')
    expect(classifyGitDirPath('worktrees/feature-x/HEAD')).toBe('skip')
  })
})
