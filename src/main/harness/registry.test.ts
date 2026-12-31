// registry 的两块:**搬文件那三个口子**(B5a / 方案 §5.2:`remoteTreeStat` / `moveRemoteTree` /
// `removeRemoteTree`),和**同一台 VM 上几条引擎记录的生命周期**(文件末尾那组)。
//
// 搬文件这一组只盯分发与拒绝,不碰真 ssh(那半在真 VM 上手动实证过,见方案 §9.3)。两条界线:
//   1. **从不抛**。这三条跑在「人已经按了搬」之后 —— 一个未捕获异常会变成静默失败:绑定已经
//      改了、文件却还在原处,而界面上什么都没说。所以拒绝一律是 `ok:false + error`(人话)。
//   2. 拒绝理由要**说清是哪一台、为什么**。`driver.moveTree === undefined` 那种草案写法在调用点
//      只是个 undefined,理由得让调用方自己编 —— 这也正是「不进 driver」的第三条理由(见
//      registry.ts 上 `moveRemoteTree` 的注释)。
//
// mock 的边界:harness 记录表(store)+ colima 实现层。registry 本身在 import 期会拉
// ClaudeCodeDriver(它背后是 SDK)和 remote-connection(真 ws),都桩掉;`node/colima-manifest`
// 是零依赖纯数据,用真的。
//
// 变异验证(改 registry.ts 一行 → 跑本文件 → 精确还原,三个都真的变红):
//   A `moveRemoteTree` 去掉 `harness.location !== 'remote'` 那道闸 → 「本机节点用不上远程搬运」红
//   B `moveRemoteTree` 去掉 `transport?.kind !== 'colima'` 那道闸 → 「别的承载回一句人话」红
//   C `remoteTreeStat` 的 `location !== 'remote'` 改成恒 false     → 「本机节点回 null」红
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { FILE_ROUTE_MARK } from '../harness-fs'
import { gateToolCall } from '../permission-core'
import { nodeCaps } from './node/colima-manifest'
import { nodeMcpGate } from './node/node-broker'
import type { HostExecRunner } from './host-exec'
import type { Harness, HarnessCaps, HarnessRuntime } from '../../shared/harness'

const statColimaTree = vi.fn()
const moveColimaTree = vi.fn()
const removeColimaTree = vi.fn()
const colimaRpc = vi.fn()
const colimaFileFetch = vi.fn()
/** 这台引擎此刻有没有活连接 —— `ifLive` 那条短路读的就是它。 */
const hasLiveColimaNode = vi.fn((_harnessId: string) => true)
const colimaConnect = vi.fn()
const colimaCwdRoot = vi.fn((_vmKey: string): string | null => null)
const colimaStop = vi.fn()
const clearCooldown = vi.fn()

/** 一条假 ws:记下 registry 递给它的东西(`connect` / `onDead` 由用例自己触发)和关没关过。 */
interface FakeWs {
  opts: {
    harness: Harness
    caps: HarnessCaps
    connect: () => Promise<unknown>
    onDead: () => void
    harnessName: () => string | undefined
    hostExec: HostExecRunner
  }
  closed: boolean
}
const sockets: FakeWs[] = []

// registry → host-term → terminal → node-pty:一条 import 期的原生模块依赖,本文件一个字节都
// 用不上它。桩掉它的实际收益是**这个文件在非 mac 的开发机上能跑** —— 否则整份 suite 在
// 加载期就炸(`Cannot find module './prebuilds/linux-arm64//pty.node'`),里面每一条断言都是死的。
vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('./claude-code-driver', () => ({ ClaudeCodeDriver: class {} }))
vi.mock('./remote-connection', () => ({
  connectRemoteHarness: vi.fn((opts: FakeWs['opts']) => {
    const ws: FakeWs = { opts, closed: false }
    sockets.push(ws)
    return {
      driver: { harnessId: opts.harness.id, capabilities: () => opts.caps },
      close: () => {
        ws.closed = true
      }
    }
  })
}))
// 登录那一问读账号表(electron 的 userData),和本文件要钉的无关:只留「Claude 记录才要问」这一半。
vi.mock('./colima-provision', () => ({
  startVm: vi.fn(),
  needsClaudeLogin: (h: Harness) => h.runtime === 'claude-code'
}))
// P3-5(见 设计文档,2026-09-06)之后,registry.ts 不再直接
// import 下面这几个裸函数——它只认 `colimaBackend`(一个 RemoteBackend)。这里手搭一个,直接
// 转发到同样这几个 vi.fn(),这样上面那些 `expect(statColimaTree).toHaveBeenCalledWith(...)`
// 断言一个字都不用改;`rpc` 那条额外复刻一遍 colima-node.ts 里 colimaBackend.rpc 的 ifLive
// 短路逻辑(那段判断真实实现里也在这儿,不在 registry.ts 里了)。
vi.mock('./colima-node', async () => ({
  // 「VM 停了才去自动开机」的判据用真的:它是零依赖的纯函数,而自动开机那一层是真的在跑。
  classifySshFailure: (await import('./colima-diagnose')).classifySshFailure,
  clearNodeCooldown: clearCooldown,
  colimaBackend: {
    connect: colimaConnect,
    cwdRoot: colimaCwdRoot,
    rpc: (harness: Harness, req: unknown, timeoutMs: number, opts: { ifLive?: boolean } = {}) => {
      if (opts.ifLive && !hasLiveColimaNode(harness.id)) return Promise.resolve(null)
      return colimaRpc(harness, req, timeoutMs)
    },
    listDir: vi.fn(),
    fileFetch: (harness: Harness, root: string, rel: string, range?: string) => colimaFileFetch(harness, root, rel, range),
    moveTree: (harness: Harness, opts: unknown) => moveColimaTree(harness, opts),
    removeTree: (harness: Harness, dir: string) => removeColimaTree(harness, dir),
    statTree: (harness: Harness, dir: string, exclude: readonly string[]) => statColimaTree(harness, dir, exclude),
    stop: colimaStop
  },
  resolveColimaTarget: vi.fn(),
  stopAllColimaNodes: vi.fn()
}))

/** mac 的 mcp.json 里配了哪几台(只有档位和开关影响这里)。 */
let mcpServers: Array<{ id: string; trustTier: string; enabled: boolean }> = []
vi.mock('../mcp', async (orig) => ({ ...(await orig<typeof import('../mcp')>()), listServers: () => mcpServers }))

// 宿主执行跑之前要核「镜像目录是不是哪个项目」:项目表在 electron 的 userData 里,这里当它是空的。
vi.mock('../projects', async (orig) => ({ ...(await orig<typeof import('../projects')>()), listProjects: () => ({ projects: [] }) }))

let table: Harness[] = []
vi.mock('../harness-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('../harness-store')>()
  return {
    ...real,
    listHarnessRecords: (): Harness[] => table,
    harnessRecord: (id: string): Harness | undefined => table.find((h) => h.id === id)
  }
})

const {
  capsForHarness,
  driverForHarness,
  engineDefaultModel,
  forgetHarnessRuntime,
  liveRemoteCwdRoot,
  moveRemoteTree,
  remoteCwdRoot,
  remoteFileFetch,
  remoteRpc,
  remoteRuntimeProblem,
  remoteTreeStat,
  removeRemoteTree,
  restartVm
} = await import('./registry')
const { EngineRefusedError } = await import('./remote-backend')
const { startVm } = await import('./colima-provision')
const { ENGINE_MAIN } = await import('./engines')

const base: Harness = {
  id: 'x',
  name: '节点 X',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'default' }
} as Harness

const MOVE = { direction: 'in' as const, localPath: '/w/p', remotePath: '/home/u/p', exclude: ['node_modules'] }

beforeEach(() => {
  vi.clearAllMocks()
  table = [
    { ...base, id: 'colima', name: 'colima 节点' },
    { ...base, id: 'local', name: '这台 Mac', location: 'local', transport: undefined } as Harness,
    { ...base, id: 'ws-box', name: '远端工作站', transport: { kind: 'ssh' } as never }
  ]
})

describe('remoteTreeStat', () => {
  it('remote + colima → 交给 colima 实现,原样回它的账', async () => {
    const st = { exists: true, empty: false, files: 3, bytes: 9, exFiles: 0, exBytes: 0, exDirs: [], links: 0, truncated: false }
    statColimaTree.mockResolvedValue(st)
    await expect(remoteTreeStat('colima', '/home/u/p', ['dist'])).resolves.toEqual(st)
    expect(statColimaTree).toHaveBeenCalledWith(expect.objectContaining({ id: 'colima' }), '/home/u/p', ['dist'])
  })

  it('★ 本机节点 / 没这台节点 → null(不去问 colima)', async () => {
    await expect(remoteTreeStat('local', '/w/p', [])).resolves.toBeNull()
    await expect(remoteTreeStat('nope', '/w/p', [])).resolves.toBeNull()
    expect(statColimaTree).not.toHaveBeenCalled()
  })
})

describe('moveRemoteTree', () => {
  it('remote + colima → 交给 colima 实现,参数原样透传', async () => {
    moveColimaTree.mockResolvedValue({ ok: true, files: 12, bytes: 345 })
    await expect(moveRemoteTree('colima', MOVE)).resolves.toEqual({ ok: true, files: 12, bytes: 345 })
    expect(moveColimaTree).toHaveBeenCalledWith(expect.objectContaining({ id: 'colima' }), MOVE)
  })

  it('★ 没这台节点 → ok:false,人话里带 id,而不是抛', async () => {
    const r = await moveRemoteTree('nope', MOVE)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('nope')
    expect([r.files, r.bytes]).toEqual([0, 0])
    expect(moveColimaTree).not.toHaveBeenCalled()
  })

  it('★ 节点就在本机 → 说清「用不上远程搬运」并带节点名', async () => {
    const r = await moveRemoteTree('local', MOVE)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('这台 Mac')
    expect(r.error).toContain('本机')
    expect(moveColimaTree).not.toHaveBeenCalled()
  })

  it('★ 远程但承载不是 colima → 一句人话:绑定可以换,文件得自己弄', async () => {
    const r = await moveRemoteTree('ws-box', MOVE)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('远端工作站')
    expect(r.error).toContain('ssh')
    expect(r.error).toContain('绑定可以换')
    expect(moveColimaTree).not.toHaveBeenCalled()
  })

  it('远程但压根没配承载 → 也是人话(不是 undefined 拼进句子)', async () => {
    table.push({ ...base, id: 'bare', name: '没配承载的', transport: undefined } as Harness)
    const r = await moveRemoteTree('bare', MOVE)
    expect(r.ok).toBe(false)
    expect(r.error).not.toContain('undefined')
    expect(moveColimaTree).not.toHaveBeenCalled()
  })
})

describe('removeRemoteTree', () => {
  it('remote + colima → 交给 colima 实现', async () => {
    removeColimaTree.mockResolvedValue({ ok: true })
    await expect(removeRemoteTree('colima', '/home/u/p')).resolves.toEqual({ ok: true })
    expect(removeColimaTree).toHaveBeenCalledWith(expect.objectContaining({ id: 'colima' }), '/home/u/p')
  })

  it('★ 本机 / 不存在 / 非 colima 承载 → ok:false + 人话,一次都不碰 colima', async () => {
    for (const id of ['local', 'nope', 'ws-box']) {
      const r = await removeRemoteTree(id, '/home/u/p')
      expect(r.ok).toBe(false)
      expect(r.error && r.error.length > 0).toBe(true)
    }
    expect(removeColimaTree).not.toHaveBeenCalled()
  })
})

// ── remoteRpc 的 ifLive ────────────────────────────────────────────────────────────
//
// 背景(2026-08-26 用户实测「手机上看不到历史会话,显示超时」):没有 ifLive 时,任何一次
// **枚举**(手机列对话、episodic 后台扫)都会隔着 `ensureColimaNode` 去把睡着的引擎叫起来,
// 而那趟 ssh + pollHealth 是 ~12 秒 × 每个远程项目。ifLive 的意思是「没有活连接就当即算读不到」。
describe('remoteRpc · ifLive', () => {
  const REQ = { op: 'sessions.list', cwd: '/home/u/p', limit: 5 } as never

  it('默认(不传 ifLive)照旧去问 —— 该拉起就拉起', async () => {
    hasLiveColimaNode.mockReturnValue(false)
    colimaRpc.mockResolvedValue({ ok: true, value: [] })
    await expect(remoteRpc('colima', REQ, 1000)).resolves.toEqual({ ok: true, value: [] })
    expect(colimaRpc).toHaveBeenCalled()
  })

  it('★ ifLive + 没有活连接 → 立刻 null,一次 RPC 都不发(那趟才是 12 秒的来源)', async () => {
    hasLiveColimaNode.mockReturnValue(false)
    await expect(remoteRpc('colima', REQ, 1000, { ifLive: true })).resolves.toBeNull()
    expect(colimaRpc).not.toHaveBeenCalled()
  })

  it('ifLive + 连接活着 → 照常问(它不是"远程一律不读"的开关)', async () => {
    hasLiveColimaNode.mockReturnValue(true)
    colimaRpc.mockResolvedValue({ ok: true, value: [{ id: 's-1' }] })
    await expect(remoteRpc('colima', REQ, 1000, { ifLive: true })).resolves.toEqual({ ok: true, value: [{ id: 's-1' }] })
    expect(colimaRpc).toHaveBeenCalledTimes(1)
  })
})

// ── remoteFileFetch:预览字节那一跳(§3.5(B))──────────────────────────────────
//
// 这一组只盯**404 劈两半**。它是整条链上唯一一处「同一个状态码要说两句不同的话」的地方:
//   带 x-selena-file → 新节点说的「这个文件不在」;
//   不带            → 老节点根本没有 /file,落到 entry.ts 末尾那个兜底 404。
// 合并的后果是把人引去找一个并不存在的删文件事故,而真相是该重启引擎。
//
// 变异验证(改 registry.ts 一行 → 跑本文件 → 精确还原):
//   D `res.headers.get(FILE_ROUTE_MARK)` 改成恒 true  → 「老节点」那条红
//   E 416 从放行名单里去掉                            → 「416 原样透传」红
describe('remoteFileFetch', () => {
  const res = (status: number, headers: Record<string, string> = {}): Response =>
    ({ status, headers: new Headers(headers) }) as Response
  const MARKED = { [FILE_ROUTE_MARK]: '1' }

  it('200 → ok,并把没读过的 Response 原样交出去(不在 mac 上落成 Buffer)', async () => {
    const r200 = res(200, MARKED)
    colimaFileFetch.mockResolvedValue(r200)
    await expect(remoteFileFetch('colima', '/home/u/p', 'index.html')).resolves.toEqual({ ok: true, res: r200 })
    expect(colimaFileFetch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'colima' }),
      '/home/u/p',
      'index.html',
      undefined
    )
  })

  it('Range 原样透传给那一跳(<video> 的拖动全靠它)', async () => {
    colimaFileFetch.mockResolvedValue(res(206, MARKED))
    await expect(remoteFileFetch('colima', '/home/u/p', 'a.mp4', 'bytes=100-')).resolves.toMatchObject({ ok: true })
    expect(colimaFileFetch).toHaveBeenCalledWith(expect.anything(), '/home/u/p', 'a.mp4', 'bytes=100-')
  })

  it('416 也算成 —— 那是对越界 Range 的正确回答,该原样透传', async () => {
    colimaFileFetch.mockResolvedValue(res(416, MARKED))
    await expect(remoteFileFetch('colima', '/home/u/p', 'a.mp4', 'bytes=999-')).resolves.toMatchObject({ ok: true })
  })

  it('★ 404 带标记 → missing(文件真没了)', async () => {
    colimaFileFetch.mockResolvedValue(res(404, MARKED))
    await expect(remoteFileFetch('colima', '/home/u/p', 'ghost.html')).resolves.toEqual({
      ok: false,
      kind: 'missing'
    })
  })

  it('★ 404 不带标记 → stale-node(那台机器上的节点比控制面旧)', async () => {
    colimaFileFetch.mockResolvedValue(res(404))
    await expect(remoteFileFetch('colima', '/home/u/p', 'index.html')).resolves.toEqual({
      ok: false,
      kind: 'stale-node'
    })
  })

  it('null / 抛 / 401 / 5xx → unreachable(那头有东西在应答但不是我们的节点,也得去看引擎)', async () => {
    colimaFileFetch.mockResolvedValue(null)
    await expect(remoteFileFetch('colima', '/home/u/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
    colimaFileFetch.mockRejectedValue(new Error('boom'))
    await expect(remoteFileFetch('colima', '/home/u/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
    colimaFileFetch.mockResolvedValue(res(401))
    await expect(remoteFileFetch('colima', '/home/u/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
    colimaFileFetch.mockResolvedValue(res(500, MARKED))
    await expect(remoteFileFetch('colima', '/home/u/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
  })

  it('★ 本机节点 / 没这台节点 → unreachable,且一次都不去问 colima', async () => {
    await expect(remoteFileFetch('local', '/w/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
    await expect(remoteFileFetch('nope', '/w/p', 'a')).resolves.toEqual({ ok: false, kind: 'unreachable' })
    expect(colimaFileFetch).not.toHaveBeenCalled()
  })
})

// ── 一台 VM 上几条引擎记录:各自一条 ws,共用一条隧道 ─────────────────────────────
//
// 规则只有两句,两句都写错过才会长出事故:
//   · 一条记录的事(它断了 / 改了 / 删了)只动它自己;那台机器上一条 ws 都不剩了才停隧道。
//   · 机器的事(改端口、重装节点)走 restartVm,同一台上的全断。
// 停隧道 = 杀掉 VM 里那个节点进程,那台机器上**所有**引擎正在跑的会话都会断。
//
// 变异验证(做过):
//   F `stopTunnelIfIdle` 里去掉「还有别的 ws 就不停」那一行 → 「A 断了」「forget A」红
//   G `restartVm` 只关自己那条                              → 「整台重来」红
//   H onDead 里去掉 `if (!refused)`                          → 「被拒的那条」红
//   I `capsForHarness` 去掉远程那一支                        → 「不建连接」红
describe('同一台 VM 上的几条引擎记录', () => {
  const row = (id: string, runtime: HarnessRuntime, profile: string): Harness => ({
    id,
    name: `节点 ${id}`,
    runtime,
    location: 'remote',
    transport: { kind: 'colima', profile, localPort: 60790 }
  })
  const VM = 'colima:box'
  const wsOf = (id: string): FakeWs => sockets.filter((s) => s.opts.harness.id === id).at(-1)!

  beforeEach(() => {
    for (const id of ['a', 'b', 'other']) forgetHarnessRuntime(id)
    table = [row('a', 'claude-code', 'box'), row('b', 'codex', 'box'), row('other', 'claude-code', 'elsewhere')]
    sockets.length = 0
    vi.clearAllMocks()
    colimaConnect.mockResolvedValue({ url: 'ws://x', token: 't', localPort: 60790 })
  })

  it('每条记录一条 ws;同一条再来取,拿的是缓存', () => {
    const a = driverForHarness('a')
    expect(driverForHarness('a')).toBe(a)
    expect(driverForHarness('b')).not.toBe(a)
    expect(sockets.map((s) => s.opts.harness.id)).toEqual(['a', 'b'])
  })

  // 改名什么都不断(harness-ipc 的 releaseAfterUpdate),所以递给连接的得是现读,不是这一刻的名字。
  it('★ 递给连接的名字是现读的:连着时改名,各条报各条自己的新名', () => {
    driverForHarness('a')
    driverForHarness('b')
    table = table.map((h) => (h.id === 'a' ? { ...h, name: '开发机' } : h))
    expect([wsOf('a').opts.harnessName(), wsOf('b').opts.harnessName()]).toEqual(['开发机', '节点 b'])
  })

  it('★ A 的 ws 断了、B 还连着 → 隧道不停;B 也断了才停', () => {
    driverForHarness('a')
    const b = driverForHarness('b')
    driverForHarness('other') // 别的机器上的 ws 不算「还有人在用」
    wsOf('a').opts.onDead()
    expect(colimaStop).not.toHaveBeenCalled()
    expect(driverForHarness('b')).toBe(b) // B 那条没被驱逐
    expect(wsOf('b').closed).toBe(false)
    wsOf('b').opts.onDead()
    expect(colimaStop.mock.calls).toEqual([[VM]])
    // 断了的那条下次再来是一条新 ws
    driverForHarness('a')
    expect(sockets.filter((s) => s.opts.harness.id === 'a')).toHaveLength(2)
  })

  // 换账号、开关宿主执行都会走这里。隧道是整台机器共用的:另一条记录正推着代码、装着引擎(都走 HTTP,
  // 没有 ws,这里看不见),不能因为「没有别的 ws」就停。
  it('★ forget 只断自己的 ws、清这台机器的冷却;记录还在就不停隧道', () => {
    driverForHarness('a')
    const b = driverForHarness('b')
    const wa = wsOf('a')
    forgetHarnessRuntime('a')
    expect(wa.closed).toBe(true)
    expect(wsOf('b').closed).toBe(false)
    expect(driverForHarness('b')).toBe(b)
    expect(colimaStop).not.toHaveBeenCalled()
    expect(clearCooldown).toHaveBeenCalledWith(VM)
    forgetHarnessRuntime('b')
    expect(wsOf('b').closed).toBe(true)
    expect(colimaStop).not.toHaveBeenCalled()
  })

  it('★ 记录删掉 / 挪到另一台了:那台上还有别的记录就不停隧道,一条都不剩才停', () => {
    driverForHarness('a')
    const was = table[0]
    table = table.filter((h) => h.id !== 'a')
    forgetHarnessRuntime('a', was)
    expect(wsOf('a').closed).toBe(true)
    expect(colimaStop).not.toHaveBeenCalled()
    // 没连过 ws、但隧道可能起着(列目录起的):那台机器上最后一条记录也没了就停,靠 was 才知道是哪台
    table = table.filter((h) => h.id !== 'b')
    forgetHarnessRuntime('a', was)
    expect(colimaStop.mock.calls).toEqual([[VM]])
  })

  it('★ 没连着的那条动一下(改名、重新登录、同机新登记一条)不停隧道 —— 推代码、装引擎正走着它', () => {
    forgetHarnessRuntime('a')
    forgetHarnessRuntime('b')
    expect(colimaStop).not.toHaveBeenCalled()
    expect(clearCooldown).toHaveBeenCalledWith(VM)
  })

  it('★ restartVm:同一台上的 ws 和 driver 全关、隧道停一次、冷却清掉;别的机器不动', () => {
    const a = driverForHarness('a')
    const b = driverForHarness('b')
    const other = driverForHarness('other')
    const [wa, wb, wo] = [wsOf('a'), wsOf('b'), wsOf('other')]
    restartVm('b')
    expect([wa.closed, wb.closed, wo.closed]).toEqual([true, true, false])
    expect(colimaStop.mock.calls).toEqual([[VM]])
    expect(clearCooldown.mock.calls).toEqual([[VM]])
    expect(driverForHarness('a')).not.toBe(a)
    expect(driverForHarness('b')).not.toBe(b)
    expect(driverForHarness('other')).toBe(other)
  })

  it('★ 被拒的那条(没登录 / 节点不会跑)断了不停隧道 —— 文件树和 Git 还在用它', async () => {
    driverForHarness('b')
    colimaConnect.mockRejectedValue(new EngineRefusedError('还不会跑 Codex'))
    await expect(wsOf('b').opts.connect()).rejects.toThrow('还不会跑 Codex')
    wsOf('b').opts.onDead()
    expect(colimaStop).not.toHaveBeenCalled()
    expect(startVm).not.toHaveBeenCalled()
    // 对照:普通的连不上,而且没有别人在用 → 停,保证下次干净重起
    driverForHarness('a')
    colimaConnect.mockRejectedValue(new Error('health 未就绪'))
    await expect(wsOf('a').opts.connect()).rejects.toThrow('health 未就绪')
    wsOf('a').opts.onDead()
    expect(colimaStop.mock.calls).toEqual([[VM]])
  })

  it('★ 只有 Claude 那条连之前要问登录', async () => {
    driverForHarness('a')
    driverForHarness('b')
    await wsOf('a').opts.connect()
    await wsOf('b').opts.connect()
    expect(colimaConnect.mock.calls.map(([h, o]) => [h.id, o])).toEqual([
      ['a', { claudeLogin: true }],
      ['b', { claudeLogin: false }]
    ])
  })

  it('★ 问能力矩阵不建连接;各引擎各一份,宿主执行开关跟着自己那条记录走', () => {
    table[1] = { ...table[1], hostExec: true }
    const a = capsForHarness('a')
    const b = capsForHarness('b')
    expect(sockets).toHaveLength(0)
    expect(colimaConnect).not.toHaveBeenCalled()
    expect([a.hostExec, b.hostExec]).toEqual([false, true])
    expect({ ...a, hostExec: false }).toEqual({ ...nodeCaps('claude-code'), hostExec: false })
    expect({ ...b, hostExec: false }).toEqual({ ...nodeCaps('codex'), hostExec: false })
    expect({ ...a, hostExec: false }).not.toEqual({ ...b, hostExec: false })
  })

  it('★ 宿主执行按那段会话合好的名单判:项目层写了「永不允许」就不跑,也不弹卡', async () => {
    table[0] = { ...table[0], hostExec: true }
    driverForHarness('a')
    const ask = vi.fn(async () => ({ behavior: 'deny' as const, message: '人说不' }))
    const run = (deny: string[]): ReturnType<HostExecRunner> =>
      wsOf('a').opts.hostExec(
        { command: 'npm run e2e' },
        { runId: 't', requestId: 'r', ask, signal: new AbortController().signal, nodeDir: '/home/dev/work/x', perms: () => ({ allow: [], deny }) }
      )
    expect(await run(['run_on_host'])).toMatchObject({ ok: false, error: 'denied', tail: expect.stringContaining('永不允许') })
    expect(ask).not.toHaveBeenCalled()
    expect(await run([])).toMatchObject({ ok: false, error: 'denied', tail: expect.stringContaining('人说不') })
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('★ 能用几个 MCP 按 mcp.json 现数:关着的也算,「运维」档不算(VM 上它的调用一律被拒)', () => {
    expect(capsForHarness('a').mcpUsable).toBe(0)
    mcpServers = [
      { id: 'r', trustTier: 'readonly', enabled: true },
      { id: 'o', trustTier: 'office', enabled: false },
      { id: 'k', trustTier: 'ops', enabled: true }
    ]
    try {
      expect(capsForHarness('a').mcpUsable).toBe(2)
      expect(capsForHarness('b').mcpUsable).toBe(2)
    } finally {
      mcpServers = []
    }
  })

  it('★ 数进去的,节点那头真的不拒:从 Claude Code 同步来的(`cc:` 开头),按 CLI 报来的名字也认得出', () => {
    mcpServers = [
      { id: 'cc:gitlab', trustTier: 'office', enabled: true },
      { id: 'cc:look up', trustTier: 'readonly', enabled: true },
      { id: 'mcp-1-ab', trustTier: 'office', enabled: true },
      { id: 'cc:prod', trustTier: 'ops', enabled: true }
    ]
    try {
      const defs = Object.fromEntries(mcpServers.map((s) => [s.id, { name: s.id, trustTier: s.trustTier, config: { type: 'http' as const, url: 'http://x' } }]))
      const gate = nodeMcpGate(false, () => defs as never)
      const denied = (seg: string): boolean =>
        gateToolCall({ tool: `mcp__${seg}__t`, input: {} }, '/p', { allow: [], deny: [] }, gate).kind === 'deny'
      const claude = ['cc_gitlab', 'cc_look_up', 'mcp-1-ab', 'cc_prod'].filter((s) => !denied(s))
      const codex = mcpServers.filter((s) => !denied(s.id))
      expect(claude).toEqual(['cc_gitlab', 'cc_look_up', 'mcp-1-ab'])
      expect(codex).toHaveLength(claude.length)
      expect(capsForHarness('a').mcpUsable).toBe(claude.length)
    } finally {
      mcpServers = []
    }
  })

  it('还上不了执行节点的引擎配成了远程(盘上手改过)→ 抛人话,不拿 Claude 顶上', () => {
    table.push(row('odd', 'cursor', 'box'))
    expect(() => driverForHarness('odd')).toThrow(/Grok Build 还不能在远程执行节点上跑.*节点 odd/)
    expect(sockets).toHaveLength(0)
  })

  it('沙箱根按机器问;「节点不会跑这个引擎」不妨碍问到根', async () => {
    colimaCwdRoot.mockImplementation((k) => (k === VM ? '/home/u/selena-node/work' : null))
    expect(liveRemoteCwdRoot('a')).toBe('/home/u/selena-node/work')
    expect(liveRemoteCwdRoot('b')).toBe('/home/u/selena-node/work')
    expect(liveRemoteCwdRoot('other')).toBeNull()
    colimaConnect.mockRejectedValue(new EngineRefusedError('还不会跑 Codex'))
    await expect(remoteCwdRoot('b')).resolves.toBe('/home/u/selena-node/work')
    colimaConnect.mockRejectedValue(new Error('隧道起不来'))
    await expect(remoteCwdRoot('b')).resolves.toBeNull()
  })

  it('★ remoteRuntimeProblem:会跑回 null;不会跑 / 起不来回那句原因;问之前先清冷却', async () => {
    await expect(remoteRuntimeProblem('b')).resolves.toBeNull()
    expect(clearCooldown).toHaveBeenCalledWith(VM)
    // 不查登没登录 —— 登录可以换完引擎再补
    expect(colimaConnect.mock.calls[0][1]?.claudeLogin).toBeFalsy()
    expect(sockets).toHaveLength(0) // 只问一句,不拨 ws
    colimaConnect.mockRejectedValue(new EngineRefusedError('这台机器上的节点程序还不会跑 Codex'))
    await expect(remoteRuntimeProblem('b')).resolves.toBe('这台机器上的节点程序还不会跑 Codex')
    colimaConnect.mockRejectedValue(new Error('health 未就绪'))
    await expect(remoteRuntimeProblem('b')).resolves.toBe('health 未就绪')
    await expect(remoteRuntimeProblem('nope')).resolves.toMatch(/没有这台远程节点/)
    table.push(row('odd', 'cursor', 'box'))
    await expect(remoteRuntimeProblem('odd')).resolves.toMatch(/Grok Build 还不能在远程执行节点上跑/)
  })

  it('没点模型时用哪个:远程的非 Claude 引擎也回账号上配的;Claude 一律 undefined(它有自己的回退)', () => {
    const spy = vi.spyOn(ENGINE_MAIN.codex, 'defaultModel').mockReturnValue('gpt-x')
    try {
      expect(engineDefaultModel(table[1])).toBe('gpt-x')
      expect(engineDefaultModel(table[0])).toBeUndefined()
      expect(engineDefaultModel({ ...table[0], location: 'local', transport: undefined })).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})
