import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// 这个文件测的是**跨根**那件事:验证镜像的根和项目根是两个不同的坐标系,而镜像里的相对路径
// 和项目里的长得一模一样。所以用例全部围绕"有没有读到另一个根上去"。

/** 节点上的项目路径(mac 上不存在,也不该存在 —— 远程项目的 dir 本来就是 VM 的坐标系)。 */
const NODE_DIR = '/home/u/work/demo'
/** `verifyDirFor` 会从 NODE_DIR 派生出 `<workspace>/demo-verify`。测试里换成临时目录。 */
let mirrorDir = ''
/** 一个**项目根**的临时目录,用来验证"验证通道绝不读到它" —— 它里头放同名文件。 */
let projectDir = ''

vi.mock('./projects', () => ({
  dirForRequest: (id?: unknown) => (id === 'pRemote' || id === 'pLocal' ? NODE_DIR : null),
  harnessForRequest: (id?: unknown) => (id === 'pRemote' ? 'colima' : 'local')
}))

let hostExecOn = true
vi.mock('./harness-store', () => ({
  isRemoteHarness: (id?: unknown) => id === 'colima',
  harnessRecord: (id?: unknown) => (id === 'colima' ? { id, hostExec: hostExecOn } : undefined)
}))

// `verifyDirFor` 的真身在 host-exec.ts,它会把路径钉到 `~/workspace` 下 —— 测试里不能真往那儿
// 写。桩成"派生到临时目录",**派生规则本身(basename + -verify)由 host-exec 自己的测试覆盖**,
// 这里只关心"拿到一个根之后怎么用"。
vi.mock('./harness/host-exec', () => ({
  verifyDirFor: (nodeDir: string) => {
    const base = nodeDir.split('/').filter(Boolean).pop() ?? ''
    if (!base) throw new Error('no basename')
    return mirrorDir
  }
}))

vi.mock('./html-preview', () => ({
  allowRootForPreview: vi.fn(),
  previewUrlFor: (abs: string) => `selena-preview://${abs}`
}))

type Handler = (event: unknown, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: Handler) => {
      handlers.set(ch, fn)
    }
  }
}))

const { _internals } = await import('./verify-ipc')

beforeEach(() => {
  hostExecOn = true
  // realpath 一下:macOS 上 tmpdir() 落在 /var/folders/...,而 /var 是指向 /private/var 的
  // 符号链接。safeResolve 内部用 realpathSync 比对 root,传未解析的路径在真机上会被当成越界。
  mirrorDir = realpathSync(mkdtempSync(join(tmpdir(), 'selena-mirror-')))
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'selena-proj-')))
  mkdirSync(join(mirrorDir, 'e2e', 'shots'), { recursive: true })
  writeFileSync(join(mirrorDir, 'e2e', 'shots', 'a.txt'), '镜像里的那一份')
  writeFileSync(join(mirrorDir, 'README.md'), 'mirror readme')
})
afterEach(() => {
  rmSync(mirrorDir, { recursive: true, force: true })
  rmSync(projectDir, { recursive: true, force: true })
})

describe('镜像在不在', () => {
  it('远程 + hostExec 开着 ⇒ 有镜像,且 exists 为真', () => {
    expect(_internals.stateFor('pRemote')).toEqual({ dir: mirrorDir, exists: true })
  })
  it('本机项目没有镜像这回事 —— dir 为 null,那一档整个不画', () => {
    expect(_internals.stateFor('pLocal')).toEqual({ dir: null, exists: false })
  })
  it('宿主执行通道关着 ⇒ 同样没有镜像(判据必须和 registry 的 hostExecEnabled 一致)', () => {
    hostExecOn = false
    expect(_internals.stateFor('pRemote').dir).toBeNull()
  })
  it('未知项目 id fail-closed', () => {
    expect(_internals.stateFor('nope').dir).toBeNull()
  })
  it('★ 目录还没建起来 ⇒ dir 有值但 exists 为假 —— 这两句话不能合并成"列出来是空的"', () => {
    rmSync(mirrorDir, { recursive: true, force: true })
    expect(_internals.stateFor('pRemote')).toEqual({ dir: mirrorDir, exists: false })
  })
})

describe('只读访问关在镜像里', () => {
  it('列得到镜像里的目录', () => {
    expect(_internals.list('.', 'pRemote').map((e) => e.name)).toEqual(['e2e', 'README.md'])
  })
  it('读得到镜像里的文件', () => {
    expect(_internals.read('e2e/shots/a.txt', 'pRemote')?.content).toBe('镜像里的那一份')
  })
  it('★ 绝对路径一律拒 —— 否则这个面板是整台机器的读取器', () => {
    const secret = join(projectDir, 'secret.txt')
    writeFileSync(secret, '不该被读到')
    expect(_internals.read(secret, 'pRemote')).toBeNull()
    expect(_internals.readImage(secret, 'pRemote')).toBeNull()
    expect(_internals.list(projectDir, 'pRemote')).toEqual([])
    expect(_internals.relInMirror('/etc/hosts')).toBeNull()
  })
  it('★ `..` 逃不出镜像根', () => {
    expect(_internals.read('../../../etc/hosts', 'pRemote')).toBeNull()
    expect(_internals.list('..', 'pRemote')).toEqual([])
  })
  it('本机项目上这条通道整个是死的(不是"空目录",是根本没有根)', () => {
    expect(_internals.list('.', 'pLocal')).toEqual([])
    expect(_internals.read('README.md', 'pLocal')).toBeNull()
  })
  it('预览票只给**镜像里**的文件,且只给需要票的后缀', () => {
    writeFileSync(join(mirrorDir, 'report.html'), '<p>hi</p>')
    expect(_internals.previewUrl('report.html', 'pRemote')).toContain('selena-preview://')
    // .txt 不需要票 —— 它走正文,不走 iframe。
    expect(_internals.previewUrl('e2e/shots/a.txt', 'pRemote')).toBeNull()
    expect(_internals.previewUrl('/etc/passwd', 'pRemote')).toBeNull()
  })
})

describe('在镜像里模糊搜文件名(findFiles)', () => {
  it('搜得到镜像里的文件——裸名就行,同 fs.findFiles 的模糊子串规则', () => {
    expect(_internals.findFiles('a.txt', 'pRemote')).toEqual(['e2e/shots/a.txt'])
  })
  it('本机项目没有镜像这回事 ⇒ 空数组,不是错误', () => {
    expect(_internals.findFiles('a.txt', 'pLocal')).toEqual([])
  })
  it('宿主执行通道关着 ⇒ 同样空数组', () => {
    hostExecOn = false
    expect(_internals.findFiles('a.txt', 'pRemote')).toEqual([])
  })
  it('镜像目录还没建起来 ⇒ 空数组(和 list 对空镜像的处理一致)', () => {
    rmSync(mirrorDir, { recursive: true, force: true })
    expect(_internals.findFiles('a.txt', 'pRemote')).toEqual([])
  })
})

describe('注册的 channel', () => {
  it('六条只读 channel 全注册,且**一条写方法都没有**', async () => {
    const { registerVerifyIpc } = await import('./verify-ipc')
    registerVerifyIpc()
    expect([...handlers.keys()].sort()).toEqual(
      [
        'verify:find-files',
        'verify:list',
        'verify:preview-url',
        'verify:read',
        'verify:read-image',
        'verify:state',
      ].sort()
    )
    // 这一条是**纪律的机器判据**:谁要是哪天顺手加了 verify:write,这里会红。
    expect([...handlers.keys()].some((c) => /write|create|rename|copy|trash|delete/.test(c))).toBe(false)
  })
})
