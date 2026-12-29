// 远程项目诊断的控制面一半(`remote-diagnostics.ts`):节流推 buffer + 照节拍轮询。
//
// 这一层**全是时序**,所以整份用假定时器:`vi.useFakeTimers()` + `advanceTimersByTimeAsync`
// (要异步版的 —— `flushOne`/`tick` 里有 `await deps.sync/poll`,同步版推不动那串 promise)。
// 四个 dep 全是 `vi.fn`,没有任何真隧道、真节点。
//
// 这份文件里每一条断言钉的都是「写错了不报错」的那种行为:少推一包、多推一包、`rev` 被一次
// 没问到悄悄改写 —— 表现都只是屏幕上的红线不对,而没有任何一句话说为什么。每条用例的注释
// 写明了它拿来分辨的是哪一种错误实现。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LspDiagnostic, LspDiagnosticsPush } from '../../shared/lsp'
import { REMOTE_DIAG_POLL_MS, REMOTE_DOC_SYNC_MS, RemoteDiagnostics } from './remote-diagnostics'
import type { RemoteDiagnosticsDeps } from './remote-diagnostics'

const SYNC_MS = 100
const POLL_MS = 1000

type PollReply = Awaited<ReturnType<RemoteDiagnosticsDeps['poll']>>
type SyncReply = Awaited<ReturnType<RemoteDiagnosticsDeps['sync']>>

const diag = (message: string, line = 1): LspDiagnostic => ({
  line,
  column: 1,
  endLine: line,
  endColumn: 5,
  severity: 'error',
  message,
  code: null,
  source: null
})

const row = (path: string, serverId: string, items: LspDiagnostic[]) => ({ path, serverId, items })

let syncReplies: SyncReply[] = []
let pollReplies: PollReply[] = []
let pushes: LspDiagnosticsPush[] = []
let sync: ReturnType<typeof vi.fn>
let close: ReturnType<typeof vi.fn>
let poll: ReturnType<typeof vi.fn>
let rd: RemoteDiagnostics

/** 没排队的回包 = 「这一趟没问到」(null),和真隧道抖一下的表现一致。 */
beforeEach(() => {
  vi.useFakeTimers()
  syncReplies = []
  pollReplies = []
  pushes = []
  sync = vi.fn(async () => (syncReplies.length ? syncReplies.shift()! : { synced: true }))
  close = vi.fn(async () => ({ closed: true }))
  poll = vi.fn(async () => (pollReplies.length ? pollReplies.shift()! : null))
  rd = new RemoteDiagnostics({
    sync: sync as unknown as RemoteDiagnosticsDeps['sync'],
    close: close as unknown as RemoteDiagnosticsDeps['close'],
    poll: poll as unknown as RemoteDiagnosticsDeps['poll'],
    push: (p) => pushes.push(p),
    syncMs: SYNC_MS,
    pollMs: POLL_MS
  })
})

afterEach(() => {
  rd.stopAll()
  vi.useRealTimers()
})

const H = 'colima'
const ROOT = '/work/p'
const open = (over: Partial<Parameters<RemoteDiagnostics['open']>[0]> = {}) =>
  rd.open({ projectId: 'pA', harnessId: H, root: ROOT, path: 'a.ts', text: 'v1', version: 1, ...over })
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe('常量 —— 两个没量过/刻意同频的数', () => {
  it('节流 800ms、轮询 1200ms(轮询那个和 fs.poll 同频是刻意的,改它要连 fs-ipc 一起看)', () => {
    expect(REMOTE_DOC_SYNC_MS).toBe(800)
    expect(REMOTE_DIAG_POLL_MS).toBe(1200)
  })
})

describe('推 buffer —— open 立刻推,change 走节流', () => {
  it('open 立刻推一次,不等节流窗口;带齐 projectId/harnessId/root/path/text/version', async () => {
    open()
    // 分辨力:写成"open 也走 arm()"的实现,这里 sync 还没被调(定时器没走)。
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledWith({
      harnessId: H,
      root: ROOT,
      path: 'a.ts',
      text: 'v1',
      version: 1,
      projectId: 'pA'
    })
    // 没有 change ⇒ 窗口到点也不会再推(pending 已经被 open 那一趟消费掉)
    await tick(SYNC_MS * 5)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('change 走节流:窗口内的多次 change 合并成一次,推的是最新那一版', async () => {
    open()
    sync.mockClear()
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v2', version: 2 })
    await tick(SYNC_MS / 4)
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v3', version: 3 })
    await tick(SYNC_MS / 4)
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v4', version: 4 })
    // 窗口没到:一次都不该推(写成"每次 change 立刻推"的实现这里已经是 3 次了)
    expect(sync).not.toHaveBeenCalled()
    await tick(SYNC_MS)
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync.mock.calls[0]![0]).toMatchObject({ text: 'v4', version: 4 })
  })

  it('没 open 过的 change 被丢掉 —— 既不推、也不在背后把它开起来', async () => {
    rd.change({ projectId: 'pA', path: 'ghost.ts', text: 'x', version: 1 })
    await tick(SYNC_MS * 3)
    expect(sync).not.toHaveBeenCalled()
    expect(rd.openCount).toBe(0)
    expect(rd.siteCount).toBe(0)
  })

  it('同一个 path 在两个 projectId 下是两份独立 buffer(key 含 projectId)', async () => {
    open({ projectId: 'pA' })
    open({ projectId: 'pB' })
    expect(rd.openCount).toBe(2)
    sync.mockClear()
    rd.change({ projectId: 'pB', path: 'a.ts', text: 'only-B', version: 2 })
    await tick(SYNC_MS)
    // 只有 pB 那份被标成待推;pA 没动,不该被连带重推
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync.mock.calls[0]![0]).toMatchObject({ projectId: 'pB', text: 'only-B' })
  })
})

describe('sync 回 null(这一趟没说成话)⇒ 重新挂起,下个窗口重试', () => {
  it('★ change 那一趟回 null:停手不打字,下一个窗口也会把同一版再送一遍,送成了就不再送', async () => {
    open()
    sync.mockClear()
    syncReplies = [null, { synced: true }]
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v2', version: 2 })
    await tick(SYNC_MS) // 第一次推 → null
    expect(sync).toHaveBeenCalledTimes(1)
    // 分辨力:不重挂的实现在这儿永远停在 1 —— 用户不再按键就没有下一条 change 来救它。
    await tick(SYNC_MS)
    expect(sync).toHaveBeenCalledTimes(2)
    expect(sync.mock.calls[1]![0]).toMatchObject({ text: 'v2', version: 2 })
    // 第二次成了 ⇒ 到此为止,不是"每个窗口都重推"
    await tick(SYNC_MS * 5)
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('★ open 那一趟(立刻推)回 null 同样会重试 —— 打开文件时隧道抖一下不能让它永远没有红线', async () => {
    syncReplies = [null, { synced: true }]
    open()
    expect(sync).toHaveBeenCalledTimes(1)
    await tick(SYNC_MS)
    expect(sync).toHaveBeenCalledTimes(2)
    expect(sync.mock.calls[1]![0]).toMatchObject({ text: 'v1', version: 1 })
    await tick(SYNC_MS * 5)
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('回 null 期间又来了更新的 change:重试的是新版本,旧版本不再被挂起', async () => {
    open()
    sync.mockClear()
    // 第一趟(v2)故意挂住,等我们手动放行成 null
    let release!: (v: SyncReply) => void
    sync.mockImplementationOnce(() => new Promise<SyncReply>((r) => (release = r)))
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v2', version: 2 })
    await tick(SYNC_MS)
    expect(sync).toHaveBeenCalledTimes(1)
    // 飞行中又来了 v3
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v3', version: 3 })
    release(null)
    await tick(SYNC_MS * 3)
    // 旧版本(v2)的 null 不许把"待推"改回 v2 —— 之后推出去的只能是 v3
    const versions = sync.mock.calls.map((c) => (c[0] as { version: number }).version)
    expect(versions).toEqual([2, 3])
  })
})

describe('轮询', () => {
  it('open 之后按 pollMs 一拍一拍地问;首问 since=-1(不是 0 —— 0 是节点的合法读数)', async () => {
    open()
    expect(poll).not.toHaveBeenCalled()
    await tick(POLL_MS)
    expect(poll).toHaveBeenCalledTimes(1)
    expect(poll).toHaveBeenLastCalledWith({ harnessId: H, root: ROOT, since: -1 })
    // 第一问回的是 null(没排队)⇒ 第二问仍是 -1;问到了 rev=0 ⇒ 第三问带 0
    pollReplies = [{ rev: 0, items: null }]
    await tick(POLL_MS)
    expect(poll).toHaveBeenLastCalledWith({ harnessId: H, root: ROOT, since: -1 })
    await tick(POLL_MS)
    expect(poll).toHaveBeenLastCalledWith({ harnessId: H, root: ROOT, since: 0 })
  })

  it('★ poll 回 null ⇒ rev 和已推状态一个字节都不动', async () => {
    open()
    pollReplies = [{ rev: 7, items: [row('a.ts', 'ts', [diag('E1')])] }, null, { rev: 7, items: [row('a.ts', 'ts', [diag('E1')])] }]
    await tick(POLL_MS) // 问到 rev=7,推 E1
    expect(pushes).toHaveLength(1)
    await tick(POLL_MS) // 没问到
    // 分辨力①:把 null 当成"变了"(rev 被改成 -1/0)的实现,下一问的 since 就不是 7
    // 分辨力②:把 null 当成"没变"但清掉 seen 的实现,下面第三问会把 E1 再推一遍
    await tick(POLL_MS) // 又问到,同样的 rev、同样的内容
    expect(poll.mock.calls.map((c) => (c[0] as { since: number }).since)).toEqual([-1, 7, 7])
    expect(pushes).toHaveLength(1)
  })

  it('★ items: null(和你手上 rev 一样)什么都不推 —— 哪怕上一轮推过东西', async () => {
    open()
    pollReplies = [{ rev: 1, items: [row('a.ts', 'ts', [diag('E1')])] }, { rev: 1, items: null }, { rev: 1, items: null }]
    await tick(POLL_MS * 3)
    // 分辨力:把 null 兜成 [] 的实现会在第二、三问各补一包空的(全屏红线每 1.2s 清一次)
    expect(pushes).toEqual([{ projectId: 'pA', path: 'a.ts', serverId: 'ts', items: [diag('E1')] }])
  })

  it('★ items: [](一条诊断都没有)≠ null:要给上一轮推过的每个 (path, serverId) 补一包空的', async () => {
    open()
    pollReplies = [{ rev: 1, items: [row('a.ts', 'ts', [diag('E1')])] }, { rev: 2, items: [] }]
    await tick(POLL_MS * 2)
    // 分辨力:把 [] 当成"没变化"(和 null 一样处理)的实现,这里只会有第一包 —— 修好的错误永远留在屏幕上。
    expect(pushes).toEqual([
      { projectId: 'pA', path: 'a.ts', serverId: 'ts', items: [diag('E1')] },
      // ⚠️ `cleared: true` 是 toEqual 的一部分。这一包说的是「这个 server 不再对这个文件
      //    有意见了」(多半是它被关掉/崩了),**不是**「它看过了,干净」—— 两句话在线上
      //    逐字节一样,混掉的表现见 `LspDiagnosticsPush.cleared`(E0)。
      { projectId: 'pA', path: 'a.ts', serverId: 'ts', items: [], cleared: true }
    ])
  })

  it('items: [] 但上一轮本来就什么都没有 ⇒ 不推(没有"消失的东西")', async () => {
    open()
    pollReplies = [{ rev: 1, items: [] }]
    await tick(POLL_MS)
    expect(pushes).toEqual([])
  })

  it('上一趟还没回来就不叠下一趟(防乱序的旧 rev 后到覆盖新的)', async () => {
    open()
    let release!: (v: PollReply) => void
    poll.mockImplementationOnce(() => new Promise<PollReply>((r) => (release = r)))
    await tick(POLL_MS * 4) // 4 拍过去,第一趟还没回来
    expect(poll).toHaveBeenCalledTimes(1)
    release({ rev: 3, items: null })
    await tick(POLL_MS)
    expect(poll).toHaveBeenCalledTimes(2)
    expect(poll.mock.calls[1]![0]).toMatchObject({ since: 3 })
  })

  it('同一个 (harnessId, root) 只有一个轮询站点;不同 root 各一个', async () => {
    open({ path: 'a.ts' })
    open({ path: 'b.ts' })
    expect(rd.siteCount).toBe(1)
    open({ projectId: 'pC', root: '/work/other', path: 'c.ts' })
    expect(rd.siteCount).toBe(2)
    await tick(POLL_MS)
    expect(poll).toHaveBeenCalledTimes(2)
  })
})

describe('全量快照 → 推送的翻译', () => {
  it('只推变了的 (path, serverId);没变的不重推', async () => {
    open({ path: 'a.ts' })
    open({ path: 'b.ts' })
    pollReplies = [
      { rev: 1, items: [row('a.ts', 'ts', [diag('A1')]), row('b.ts', 'ts', [diag('B1')])] },
      // a.ts 不变,b.ts 变了
      { rev: 2, items: [row('a.ts', 'ts', [diag('A1')]), row('b.ts', 'ts', [diag('B2')])] }
    ]
    await tick(POLL_MS)
    expect(pushes.map((p) => `${p.path}:${p.items[0]!.message}`).sort()).toEqual(['a.ts:A1', 'b.ts:B1'])
    pushes.length = 0
    await tick(POLL_MS)
    // 分辨力:每次 rev 变都全量重推的实现会把 a.ts:A1 带上
    expect(pushes.map((p) => `${p.path}:${p.items[0]!.message}`)).toEqual(['b.ts:B2'])
  })

  it('★ 上一轮有、这一轮没有的 ⇒ 补一包空的;其余照常', async () => {
    open({ path: 'a.ts' })
    pollReplies = [
      { rev: 1, items: [row('a.ts', 'ts', [diag('T1')]), row('a.ts', 'eslint', [diag('L1')])] },
      // eslint 那一组整个没了(被关了 / 崩了)
      { rev: 2, items: [row('a.ts', 'ts', [diag('T1')])] }
    ]
    await tick(POLL_MS * 2)
    expect(pushes.slice(2)).toEqual([
      { projectId: 'pA', path: 'a.ts', serverId: 'eslint', items: [], cleared: true }
    ])
    // 对照组:**同一趟**里照常推的那两包不许带 cleared —— 带了的话「没有问题」这一档
    // 在远程项目上从此再也出不来(渲染层会把每一包干净都当成收摊删掉)。
    expect(pushes.slice(0, 2).every((p) => !('cleared' in p))).toBe(true)
  })

  it('★ 同一个 path 被两个 projectId 开着 ⇒ 两个都收到(循环不是查表)', async () => {
    open({ projectId: 'pA' })
    open({ projectId: 'pB' })
    pollReplies = [{ rev: 1, items: [row('a.ts', 'ts', [diag('E')])] }]
    await tick(POLL_MS)
    expect(pushes.map((p) => p.projectId).sort()).toEqual(['pA', 'pB'])
    expect(pushes.every((p) => p.path === 'a.ts' && p.serverId === 'ts')).toBe(true)
  })

  it('没有 buffer 开着的 path(节点报了依赖里的文件)⇒ 没有落点,不推', async () => {
    open({ path: 'a.ts' })
    pollReplies = [{ rev: 1, items: [row('node_modules/x.ts', 'ts', [diag('E')])] }]
    await tick(POLL_MS)
    expect(pushes).toEqual([])
  })

  it('不同 root 的站点互不串:另一个 root 的快照不会推给这个 root 的 buffer', async () => {
    open({ projectId: 'pA', root: ROOT, path: 'a.ts' })
    open({ projectId: 'pB', root: '/work/other', path: 'a.ts' })
    poll.mockImplementation(async (a: { root: string }) =>
      a.root === ROOT ? { rev: 1, items: [row('a.ts', 'ts', [diag('E')])] } : { rev: 1, items: null }
    )
    await tick(POLL_MS)
    expect(pushes.map((p) => p.projectId)).toEqual(['pA'])
  })
})

describe('★ rev 倒退(节点重启 / 租约到期)⇒ 清已推状态 + 把所有 buffer 重新挂起重推', () => {
  it('倒退那一拍:下个窗口把这个站点的每份 buffer 重推一遍;已推状态清掉,同样的内容会被再推', async () => {
    open({ path: 'a.ts' })
    open({ path: 'b.ts' })
    // 另一个站点上的 buffer —— 不该被牵连
    open({ projectId: 'pC', root: '/work/other', path: 'c.ts' })
    poll.mockImplementation(async (a: { root: string; since: number }) => {
      if (a.root !== ROOT) return { rev: 1, items: null }
      return pollReplies.length ? pollReplies.shift()! : null
    })
    pollReplies = [
      { rev: 5, items: [row('a.ts', 'ts', [diag('A1')])] },
      { rev: 1, items: null } // 节点重启了,计数器从头来
    ]
    await tick(POLL_MS)
    expect(pushes).toHaveLength(1)
    sync.mockClear()
    await tick(POLL_MS) // 收到倒退
    await tick(SYNC_MS) // 下一个节流窗口
    // 分辨力:没有倒退那一支的实现,这里 sync 一次都不会有(用户停手不打字就永远送不到)
    const synced = sync.mock.calls.map((c) => (c[0] as { path: string }).path).sort()
    expect(synced).toEqual(['a.ts', 'b.ts'])
    // rev 被改写成倒退后的新读数
    pollReplies = [{ rev: 2, items: [row('a.ts', 'ts', [diag('A1')])] }]
    await tick(POLL_MS)
    expect(poll.mock.calls.filter((c) => (c[0] as { root: string }).root === ROOT).at(-1)![0]).toMatchObject({ since: 1 })
    // seen 被清了 ⇒ 同样的 A1 再推一次(不清的话被"和上次一样"吃掉)
    expect(pushes.filter((p) => p.path === 'a.ts')).toHaveLength(2)
  })

  it('★ rev: 0 是「这个 root 我不认识」的哨兵 —— 站点还没问到过任何一次时也要重推', async () => {
    // 这是倒退判据光写 `<` 时漏掉的那一格,而且是丢得最干净的一格:
    // 这个站点还没问到过任何一次(site.rev 还是 `-1`)时节点重启,`0 < -1` 不成立。
    // 真实表现是"远程项目里的红线从打开起就一条都没有过",没有任何一句话说为什么。
    open({ path: 'a.ts' })
    await tick(SYNC_MS) // 首次 sync 送出去
    sync.mockClear()
    pollReplies = [{ rev: 0, items: null }] // 节点:我不认识这个 root
    await tick(POLL_MS)
    await tick(SYNC_MS)
    expect(sync.mock.calls.map((c) => (c[0] as { path: string }).path)).toEqual(['a.ts'])
  })

  it('★ 哨兵是边沿不是电平:连着回 rev: 0 只重推第一次', async () => {
    // 上一条只 tick 了一拍,电平和边沿两种写法在那一拍上读数一样 —— 分不出来。
    // 这一条就是用来分的。有一类 root 节点**永远**回 0:后缀在那台机器上没有条目时
    // `lsp.docSync` 回 noSpec,节点刻意不建 DiagRoot(建了就是种一个空租约)。
    // 当电平处理的话每一拍都重推一遍**全文**,稳态下 1.2s 一份过隧道,而这个文件
    // 永远不会有红线 —— 不报错、屏幕也没动静。2026-10-24 探针 D9 实测 10 拍 11 次。
    open({ path: 'a.ts' })
    await tick(SYNC_MS)
    sync.mockClear()
    pollReplies = Array.from({ length: 6 }, () => ({ rev: 0, items: null }))
    for (let i = 0; i < 6; i++) await tick(POLL_MS)
    await tick(SYNC_MS)
    // 恰好 1 次:`site.rev` 从 `-1` 跨到 `0` 那一下。之后边沿不再成立。
    expect(sync.mock.calls.map((c) => (c[0] as { path: string }).path)).toEqual(['a.ts'])
  })

  it('rev 相等或前进不算倒退:不会触发重推', async () => {
    open()
    pollReplies = [{ rev: 5, items: null }, { rev: 5, items: null }, { rev: 6, items: null }]
    await tick(POLL_MS)
    sync.mockClear()
    await tick(POLL_MS * 2 + SYNC_MS * 3)
    expect(sync).not.toHaveBeenCalled()
  })
})

describe('close', () => {
  it('★ 发 lsp.docClose;不推空包;没有 buffer 的站点不再轮询(siteCount 回 0)', async () => {
    open()
    expect(rd.siteCount).toBe(1)
    rd.close({ projectId: 'pA', path: 'a.ts' })
    expect(close).toHaveBeenCalledWith({ harnessId: H, root: ROOT, path: 'a.ts' })
    expect(pushes).toEqual([]) // 不推空包:关的就是下游自己
    expect(rd.openCount).toBe(0)
    expect(rd.siteCount).toBe(0)
    poll.mockClear()
    await tick(POLL_MS * 5)
    expect(poll).not.toHaveBeenCalled()
  })

  it('还有别的 buffer 在用同一个站点 ⇒ 站点留着、继续轮询', async () => {
    open({ path: 'a.ts' })
    open({ path: 'b.ts' })
    rd.close({ projectId: 'pA', path: 'a.ts' })
    expect(rd.siteCount).toBe(1)
    await tick(POLL_MS)
    expect(poll).toHaveBeenCalledTimes(1)
  })

  it('★ seen 里那条被删掉:同一个文件再打开时,同样内容的红线要重新推一遍', async () => {
    open({ path: 'a.ts' })
    open({ path: 'b.ts' }) // 让站点(和它的 seen)在 close 之后还活着
    const snap = (rev: number) => ({
      rev,
      items: [row('a.ts', 'ts', [diag('A1')]), row('b.ts', 'ts', [diag('B1')])]
    })
    pollReplies = [snap(1)]
    await tick(POLL_MS)
    expect(pushes).toHaveLength(2)
    pushes.length = 0

    rd.close({ projectId: 'pA', path: 'a.ts' })
    open({ path: 'a.ts' }) // 渲染层那个 model 是全新的,干干净净
    pollReplies = [snap(2)]
    await tick(POLL_MS)
    // 分辨力:close 不删 seen 的实现,这里 a.ts 会被"和上次一样"吃掉 —— 一条红线都不推。
    // b.ts 没动过,不该重推。
    expect(pushes).toEqual([{ projectId: 'pA', path: 'a.ts', serverId: 'ts', items: [diag('A1')] }])
  })

  it('close 一份没开过的 ⇒ 什么都不发', () => {
    rd.close({ projectId: 'pA', path: 'never.ts' })
    expect(close).not.toHaveBeenCalled()
  })

  it('close 之后再有 change 到来(竞态)⇒ 被丢,不会把它悄悄开回来', async () => {
    open()
    rd.close({ projectId: 'pA', path: 'a.ts' })
    sync.mockClear()
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'late', version: 9 })
    await tick(SYNC_MS * 3)
    expect(sync).not.toHaveBeenCalled()
    expect(rd.openCount).toBe(0)
  })
})

describe('stopAll', () => {
  it('★ 之后定时器不再响:轮询、节流窗口都停', async () => {
    open()
    rd.change({ projectId: 'pA', path: 'a.ts', text: 'v2', version: 2 }) // 挂着一个没到点的节流窗口
    sync.mockClear()
    rd.stopAll()
    expect(rd.siteCount).toBe(0)
    expect(rd.openCount).toBe(0)
    await tick(POLL_MS * 10)
    expect(poll).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
  })

  it('stopAll 之后还能重新 open(窗口重开)', async () => {
    open()
    rd.stopAll()
    open()
    await tick(POLL_MS)
    expect(poll).toHaveBeenCalledTimes(1)
  })
})
