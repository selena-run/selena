// 节点侧诊断三条 op(`nodeLspDocSync` / `nodeLspDocClose` / `nodeLspDiagnostics`)。
//
// 和 lsp.test.ts 同一套搭法,但**单开一份**:那份的假池子没有 `liveInstances()` / 不记
// 构造参数,而这里要的恰恰是这两样 —— 「buffer 有没有真送到 server 手上」靠假 client 的
// `openDoc/changeDoc/closeDoc` 调用记录看,「server 吐了一包诊断」靠构造时那个
// `onDiagnostics` 回调手动喂。
//
// 闸(`rootWithin`/`relInRoot`)用真的(同 lsp.test.ts 的理由)。`DocBuffers` 也用真的 ——
// 它和 lsp.ts 的接缝(`push → rev++`、`projectId` 装 realpath 过的 root)正是这里要验的。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LspDiagnostic } from '../../../shared/lsp'

const HOME_DIR = mkdtempSync(join(tmpdir(), 'node-lsp-diag-home-'))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => HOME_DIR }
})

// ── 假 client:只记 openDoc/changeDoc/closeDoc ──────────────────────────────────────
interface FakeClient {
  alive: boolean
  openDoc: ReturnType<typeof vi.fn>
  changeDoc: ReturnType<typeof vi.fn>
  closeDoc: ReturnType<typeof vi.fn>
}
const makeClient = (): FakeClient => ({ alive: true, openDoc: vi.fn(), changeDoc: vi.fn(), closeDoc: vi.fn() })

// ── 假池子:记构造参数、liveInstances 由用例指定 ──────────────────────────────────────
type PoolOpts = {
  onCrash?: (i: { serverId: string; root: string; code: number | null }) => void
  onDiagnostics?: (i: { serverId: string; absPath: string; items: LspDiagnostic[] }) => void
}
let poolOpts: PoolOpts = {}
let live: Array<{ serverId: string; root: string; client: FakeClient }> = []

vi.mock('../../lsp/pool', () => {
  class FakeLspPool {
    constructor(o: PoolOpts) {
      poolOpts = o
    }
    liveInstances() {
      return live
    }
    snapshot(): unknown[] {
      return []
    }
    async sample(): Promise<void> {}
    totalRss(): number {
      return 0
    }
    killAll(): void {}
    async disposeAll(): Promise<void> {}
    async dispose(): Promise<void> {}
  }
  return { LspPool: FakeLspPool }
})

const { rootWithin, relInRoot } = await import('./root-guard')
const { nodeLspDocSync, nodeLspDocClose, nodeLspDiagnostics, nodeLspDispose, killNodeLspServers } = await import('./lsp')
const deps = { rootWithin, relInRoot }

const ROOT_MARKER = 'ROOT_MARKER'
let base = ''
let SANDBOX = ''
let PROJ = ''
let OUTSIDE = ''
let client: FakeClient

const syncReq = (over: { path?: string; root?: string; text?: string; version?: number; gates?: Record<string, 'on' | 'off'> } = {}) => ({
  root: over.root ?? PROJ,
  path: over.path ?? 'x.wave',
  text: over.text ?? 'v1',
  version: over.version ?? 1,
  gates: over.gates ?? { wv: 'on' as const }
})

const bad = (message: string, line = 1): LspDiagnostic => ({
  line,
  column: 1,
  endLine: line,
  endColumn: 3,
  severity: 'error',
  message,
  code: null,
  source: null
})

beforeEach(() => {
  killNodeLspServers() // 清掉上一条用例留下的租约扫描定时器
  base = realpathSync(mkdtempSync(join(tmpdir(), 'node-lsp-diag-')))
  SANDBOX = join(base, 'sandbox')
  PROJ = join(SANDBOX, 'proj')
  OUTSIDE = join(base, 'outside')
  mkdirSync(PROJ, { recursive: true })
  mkdirSync(OUTSIDE, { recursive: true })
  writeFileSync(join(PROJ, ROOT_MARKER), '')
  mkdirSync(join(PROJ, '.selena'), { recursive: true })
  writeFileSync(
    join(PROJ, '.selena', 'lsp.json'),
    JSON.stringify({
      servers: [
        {
          id: 'wv',
          name: 'wv 测试服务',
          languages: ['wave'],
          fileMatch: ['.wave'],
          rootMarkers: [ROOT_MARKER],
          command: { argv: ['wv-bin'] }
        }
      ]
    })
  )
  client = makeClient()
  live = [{ serverId: 'wv', root: PROJ, client }]
})

afterEach(() => {
  killNodeLspServers()
  vi.useRealTimers()
  if (base) rmSync(base, { recursive: true, force: true })
})

/** 第一次 docSync 才会把单例 pool 建出来(`onDiagnostics` 才有值)。 */
const publish = (relPath: string, serverId: string, items: LspDiagnostic[], root = PROJ): void => {
  poolOpts.onDiagnostics!({ serverId, absPath: join(root, relPath), items })
}

// ─────────────────────────────────────────────────────────────────────────────
describe('nodeLspDocSync —— 三道闸', () => {
  it('★ root 不在 cwdRoot 之内 ⇒ null,没碰过任何 client', async () => {
    const res = await nodeLspDocSync(SANDBOX, syncReq({ root: OUTSIDE }), deps)
    expect(res).toBeNull()
    expect(client.openDoc).not.toHaveBeenCalled()
    expect(client.changeDoc).not.toHaveBeenCalled()
  })

  it('★ relInRoot 没过(绝对路径)⇒ null', async () => {
    const res = await nodeLspDocSync(SANDBOX, syncReq({ path: '/etc/passwd' }), deps)
    expect(res).toBeNull()
    expect(client.openDoc).not.toHaveBeenCalled()
  })

  // ⚠️ 同 lsp.test.ts 里那条 2026-10-21 的真逃逸:`relInRoot` 只挡绝对路径不挡 `..`,
  //    第三道 `safeResolve` 才挡。`docSync` 是新来的入口,必须同样挡得住。
  //
  // 装置让「漏了第三道」时的后果**看得见**:OUTSIDE 里放一个活着的实例(root=OUTSIDE),
  // 没有第三道的话 absPath 解到 OUTSIDE/evil.wave,`within(OUTSIDE, abs)` 成立,`openDoc` 真被调。
  it('★★ path 带 .. 逃逸 ⇒ null,而且沙箱外那个活实例手上没收到这份文档', async () => {
    writeFileSync(join(OUTSIDE, 'evil.wave'), '')
    const outsideClient = makeClient()
    live = [{ serverId: 'wv', root: OUTSIDE, client: outsideClient }]

    const res = await nodeLspDocSync(SANDBOX, syncReq({ path: '../outside/evil.wave' }), deps)
    expect(res).toBeNull()
    // 分辨力:`toBeNull` 挡"回了个空结果",这两条挡的是"先送进去、再发现不对"。
    expect(outsideClient.openDoc).not.toHaveBeenCalled()
    expect(outsideClient.changeDoc).not.toHaveBeenCalled()
  })

  it('这个后缀在这台机器上没有条目(闸过了)⇒ { synced:false, noSpec } 而不是 null;不碰 client', async () => {
    const res = await nodeLspDocSync(SANDBOX, syncReq({ path: 'ghost.zzz' }), deps)
    expect(res).toEqual({ synced: false, noSpec: '.zzz' })
    expect(client.openDoc).not.toHaveBeenCalled()
  })

  it('没过闸/没条目的请求不留下任何痕迹:轮询仍是「从没同步过」', async () => {
    await nodeLspDocSync(SANDBOX, syncReq({ root: OUTSIDE }), deps)
    await nodeLspDocSync(SANDBOX, syncReq({ path: '../outside/x.wave' }), deps)
    await nodeLspDocSync(SANDBOX, syncReq({ path: 'ghost.zzz' }), deps)
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)).toEqual({ rev: 0, items: null })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('nodeLspDocSync —— 一条 op 顶 didOpen + didChange', () => {
  it('第一次 ⇒ openDoc(整份内容、渲染层的 version);同一份第二次 ⇒ changeDoc,不再 open', async () => {
    expect(await nodeLspDocSync(SANDBOX, syncReq({ text: 'v1', version: 1 }), deps)).toEqual({ synced: true })
    expect(client.openDoc).toHaveBeenCalledTimes(1)
    expect(client.openDoc.mock.calls[0]![0]).toMatchObject({ absPath: join(PROJ, 'x.wave'), text: 'v1', version: 1 })
    expect(client.changeDoc).not.toHaveBeenCalled()

    await nodeLspDocSync(SANDBOX, syncReq({ text: 'v2', version: 2 }), deps)
    expect(client.openDoc).toHaveBeenCalledTimes(1)
    expect(client.changeDoc).toHaveBeenCalledTimes(1)
    expect(client.changeDoc.mock.calls[0]![0]).toMatchObject({ text: 'v2', version: 2 })
  })

  it('docClose 之后再 docSync ⇒ 重新 open(buffer 已经没了)', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    await nodeLspDocClose(SANDBOX, { root: PROJ, path: 'x.wave' }, deps)
    await nodeLspDocSync(SANDBOX, syncReq({ text: 'again', version: 2 }), deps)
    expect(client.openDoc).toHaveBeenCalledTimes(2)
    expect(client.changeDoc).not.toHaveBeenCalled()
  })

  it('gates 取最近一条请求原话:这次说 off ⇒ 不再往这个 server 发', async () => {
    await nodeLspDocSync(SANDBOX, syncReq({ gates: { wv: 'on' } }), deps)
    await nodeLspDocSync(SANDBOX, syncReq({ text: 'v2', version: 2, gates: { wv: 'off' } }), deps)
    expect(client.changeDoc).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('nodeLspDocClose —— 只走前两道闸(有意的)', () => {
  it('★ root 越界 ⇒ null', async () => {
    expect(await nodeLspDocClose(SANDBOX, { root: OUTSIDE, path: 'x.wave' }, deps)).toBeNull()
  })

  it('★ 绝对路径 ⇒ null', async () => {
    expect(await nodeLspDocClose(SANDBOX, { root: PROJ, path: '/etc/passwd' }, deps)).toBeNull()
  })

  it('★ `..` 路径**不**被第三道挡 ⇒ { closed: true }(它不碰文件系统,只是表的键;而且文件可能早被删了)', async () => {
    // 分辨力:有人"顺手"给 docClose 也加上 safeResolve 的话,这里会变成 null,
    // 而一份文件被删掉之后的 close 就永远关不掉了。
    expect(await nodeLspDocClose(SANDBOX, { root: PROJ, path: '../outside/x.wave' }, deps)).toEqual({ closed: true })
  })

  it('关一份没开过的 ⇒ 也是 { closed: true },不报错', async () => {
    expect(await nodeLspDocClose(SANDBOX, { root: PROJ, path: 'never.wave' }, deps)).toEqual({ closed: true })
  })

  it('关掉之后:client 收到 closeDoc,这份 buffer 不再出现在快照里', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E')])
    expect((await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin))!.items).toHaveLength(1)

    await nodeLspDocClose(SANDBOX, { root: PROJ, path: 'x.wave' }, deps)
    expect(client.closeDoc).toHaveBeenCalledWith(join(PROJ, 'x.wave'))
    expect((await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin))!.items).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('nodeLspDiagnostics', () => {
  it('root 越界 ⇒ null', async () => {
    expect(await nodeLspDiagnostics(SANDBOX, { root: OUTSIDE, since: 0 }, rootWithin)).toBeNull()
  })

  it('★ 从没同步过的 root ⇒ { rev: 0, items: null },不管 since 是什么', async () => {
    // since 取 -1(控制面的首问)是最容易写错的一格:建条目的实现会在这儿回 items: []。
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)).toEqual({ rev: 0, items: null })
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ }, rootWithin)).toEqual({ rev: 0, items: null })
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 0 }, rootWithin)).toEqual({ rev: 0, items: null })
  })

  it('★ rev: 0 是哨兵 —— 认识的 root 的 rev 永远 ≥ 1', async () => {
    // 分辨力:真实 rev 从 0 起的实现在这儿一样绿不了。这个哨兵值是控制面认出
    // 「节点重启 / 租约到期、我的 buffer 全没了」的**唯一**依据 —— 没有它,
    // 「这个站点一条诊断都没收到过」和「节点把这组全丢了」在线上长得一模一样。
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    expect((await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin))!.rev).toBeGreaterThanOrEqual(1)
  })

  it('同步过之后:首问(since=-1)拿到全量快照(哪怕是空数组),不是 null', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    // 分辨力:`items: []` 和 `items: null` 是两句话 —— 这里必须是前者,控制面据此知道"我手上没有任何东西"。
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)).toEqual({ rev: 1, items: [] })
  })

  it('★ since === rev ⇒ items: null;server 吐了东西 rev 才前进、才回快照', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    const r0 = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 1 }, rootWithin)
    expect(r0).toEqual({ rev: 1, items: null })

    publish('x.wave', 'wv', [bad('E1')])
    const r1 = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 1 }, rootWithin)
    expect(r1!.rev).toBe(2)
    expect(r1!.items).toEqual([{ path: 'x.wave', serverId: 'wv', items: [bad('E1')] }])

    // 和你手上的一样 ⇒ 一个诊断都不传
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 2 }, rootWithin)).toEqual({ rev: 2, items: null })
  })

  it('since 比 rev 大(控制面手上的数比节点新)⇒ 照样回全量 + 自己的 rev(倒退由控制面认)', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E1')])
    const r = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 99 }, rootWithin)
    expect(r!.rev).toBe(2)
    expect(r!.items).toHaveLength(1)
  })

  it('不在屏幕上开着的文件的诊断就地丢掉:rev 不动', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('node_modules/dep.wave', 'wv', [bad('E')])
    // since 取同步后的那个 rev:它要是动过了,这里回的就是快照而不是 null。
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 1 }, rootWithin)).toEqual({ rev: 1, items: null })
  })

  it('空的那一组要留在快照里(「这个 server 认为这个文件干净了」的唯一说法)', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E')])
    publish('x.wave', 'wv', [])
    const r = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)
    expect(r!.items).toEqual([{ path: 'x.wave', serverId: 'wv', items: [] }])
  })

  it('★ server 崩了(onCrash)⇒ 它画的那组被收走:rev 前进、快照里是空的一组', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E')])
    const before = (await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin))!.rev
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    poolOpts.onCrash!({ serverId: 'wv', root: PROJ, code: 1 })
    const after = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: before }, rootWithin)
    // 分辨力:没接 clear 的实现,这里 items 是 null(rev 没动)—— 红线永远留在屏幕上。
    expect(after!.rev).toBeGreaterThan(before)
    expect(after!.items).toEqual([])
  })

  it('★ 设置页关掉某个 server(nodeLspDispose(serverId))⇒ 同样把它那组收走', async () => {
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E')])
    const before = (await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin))!.rev
    await nodeLspDispose('wv')
    const after = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: before }, rootWithin)
    expect(after!.rev).toBeGreaterThan(before)
    expect(after!.items).toEqual([])
  })

  it('两个 root 各一本账:一个 root 的 rev 前进不影响另一个', async () => {
    const PROJ2 = join(SANDBOX, 'proj2')
    mkdirSync(join(PROJ2, '.selena'), { recursive: true })
    writeFileSync(join(PROJ2, ROOT_MARKER), '')
    writeFileSync(
      join(PROJ2, '.selena', 'lsp.json'),
      JSON.stringify({
        servers: [
          { id: 'wv', name: 'wv', languages: ['wave'], fileMatch: ['.wave'], rootMarkers: [ROOT_MARKER], command: { argv: ['wv-bin'] } }
        ]
      })
    )
    live = [
      { serverId: 'wv', root: PROJ, client },
      { serverId: 'wv', root: PROJ2, client: makeClient() }
    ]
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    await nodeLspDocSync(SANDBOX, syncReq({ root: PROJ2 }), deps)
    publish('x.wave', 'wv', [bad('E')], PROJ)
    expect((await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: 1 }, rootWithin))!.rev).toBe(2)
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ2, since: 1 }, rootWithin)).toEqual({ rev: 1, items: null })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
describe('租约 —— 30s 没人问就把这一组 buffer 关掉;轮询本身就是续期', () => {
  it('★ 一直有人问 ⇒ 不过期;停止询问 30s+ ⇒ 条目被删、buffer 被关', async () => {
    killNodeLspServers() // 确保扫描定时器在假时钟之后才建
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await nodeLspDocSync(SANDBOX, syncReq(), deps)
    publish('x.wave', 'wv', [bad('E')])

    // 每 20s 问一次,共 100s:租约一直被续,不该过期
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(20_000)
      const r = await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)
      // 分辨力:轮询不续租约的实现在第 2 轮(40s)就会被扫掉 —— 这里变成 items: null
      expect(r!.items).toHaveLength(1)
    }
    expect(client.closeDoc).not.toHaveBeenCalled()

    // 不再有人问
    await vi.advanceTimersByTimeAsync(45_000)
    expect(client.closeDoc).toHaveBeenCalledWith(join(PROJ, 'x.wave'))
    expect(await nodeLspDiagnostics(SANDBOX, { root: PROJ, since: -1 }, rootWithin)).toEqual({ rev: 0, items: null })
  })
})
