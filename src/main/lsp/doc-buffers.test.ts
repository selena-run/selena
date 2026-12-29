// DocBuffers —— 「屏幕上此刻开着哪些 buffer」+ 它们各自的诊断(方案 §17.3 / 决策 ㉓)。
//
// 这一层是纯逻辑:不需要真 server。pool 只给 `liveInstances()`(外加一个**一碰就记账**的
// `acquire`),client 只给 `openDoc` / `changeDoc` / `closeDoc` 三个 vi.fn。真进程那一侧
// (线上号怎么编、owner 闸)由 `client-doc-sync.test.ts` 端到端钉住。
//
// 本文件每条断言的注释写的是「它的分辨力在哪、实现怎么写错会让它红」。

import { describe, it, expect, vi } from 'vitest'
import { DocBuffers } from './doc-buffers'
import type { LspClient } from './client'
import type { LspPool } from './pool'
import type { LspDiagnostic, LspDiagnosticsPush, LspServerSpec } from '../../shared/lsp'

const spec = (id: string): LspServerSpec => ({
  id,
  name: id,
  languages: ['typescript'],
  fileMatch: ['.ts'],
  rootMarkers: ['tsconfig.json'],
  command: { argv: [id] }
})

const diag = (message: string, line = 3): LspDiagnostic => ({
  line,
  column: 2,
  endLine: line,
  endColumn: 5,
  severity: 'error',
  message,
  code: null,
  source: null
})

interface FakeClient {
  openDoc: ReturnType<typeof vi.fn>
  changeDoc: ReturnType<typeof vi.fn>
  closeDoc: ReturnType<typeof vi.fn>
}
const fakeClient = (): FakeClient & LspClient =>
  ({ openDoc: vi.fn(), changeDoc: vi.fn(), closeDoc: vi.fn() }) as unknown as FakeClient & LspClient

interface Inst {
  serverId: string
  root: string
  client: LspClient
}

function rig(
  opts: {
    instances?: Inst[]
    limit?: number
    gate?: (p: string, s: string) => 'on' | 'off' | 'unset'
    /**
     * `acquire` 默认是会让用例**抛红**的雷。但抛红的用例红在异常上,不是红在断言上 ——
     * B1 那条 `not.toHaveBeenCalled()` 的分辨力因此没被验到。置 true 换成一个**安安静静
     * 成功**的 acquire:实现里真写了 `pool.acquire` 的话整条路会若无其事地跑完,唯一
     * 能把它抓住的就只剩那条断言本身。
     */
    quietAcquire?: boolean
  } = {}
) {
  let instances = opts.instances ?? []
  // ⚠️ `acquire` 是会让用例失败的雷:DocBuffers 从头到尾没有任何路径该碰它(决策 ㉓)。
  const acquire = opts.quietAcquire
    ? vi.fn(async () => ({ client: fakeClient(), root: '/r' }) as unknown as never)
    : vi.fn(() => {
        throw new Error('DocBuffers 不许调 pool.acquire —— 为诊断起新进程违反决策 ㉓')
      })
  const pool = { liveInstances: vi.fn(() => instances), acquire } as unknown as LspPool
  const pushes: LspDiagnosticsPush[] = []
  const bufs = new DocBuffers({
    pool,
    gateOf: opts.gate ?? (() => 'on'),
    push: (p) => pushes.push(p),
    limit: opts.limit
  })
  return {
    bufs,
    acquire,
    pushes,
    setInstances: (i: Inst[]) => {
      instances = i
    }
  }
}

const open = (
  b: DocBuffers,
  o: { projectId?: string; path?: string; absPath?: string; specs?: LspServerSpec[]; text?: string; version?: number } = {}
): void =>
  b.open({
    projectId: o.projectId ?? 'p1',
    path: o.path ?? 'src/a.ts',
    absPath: o.absPath ?? '/r/src/a.ts',
    specs: o.specs ?? [spec('ts')],
    text: o.text ?? 'T0',
    version: o.version ?? 1
  })

describe('B1 搭便车:任何路径都不许调 pool.acquire(决策 ㉓)', () => {
  it('有活实例、没有活实例、open/change/publish/close/clear/淘汰 全走一遍,acquire 一次都没被碰', () => {
    const c = fakeClient()
    const withLive = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }], limit: 1 })
    open(withLive.bufs, { path: 'a.ts', absPath: '/r/a.ts' })
    withLive.bufs.change({ projectId: 'p1', path: 'a.ts', text: 'T1', version: 2 })
    withLive.bufs.publish({ serverId: 'ts', absPath: '/r/a.ts', items: [diag('x')] })
    open(withLive.bufs, { path: 'b.ts', absPath: '/r/b.ts' }) // limit=1 ⇒ 淘汰 a
    withLive.bufs.clear({ serverId: 'ts' })
    withLive.bufs.close({ projectId: 'p1', path: 'b.ts' })

    // 没有任何活实例 —— 这是"从没按过 ⌥./hover"的常态,最容易诱惑实现"那就起一个"。
    const none = rig({ instances: [] })
    open(none.bufs)
    none.bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })

    // 分辨力:任何一处(syncToLive 找不到实例时"补一个"、淘汰/关闭时"确保它活着")写进
    // 一次 `pool.acquire` 调用,这里 toHaveBeenCalled 为真;fake 的 acquire 同步抛错,
    // 调用点没包 try/catch 时用例连带抛红。
    expect(withLive.acquire).not.toHaveBeenCalled()
    expect(none.acquire).not.toHaveBeenCalled()
    // 对照:没有活实例时什么都没发生(没有"起一个再发"),不是因为 open 压根没跑。
    expect(none.bufs.size).toBe(1)
    // 对照:有活实例的那一侧确实发生了同步(a、b 两份各 openDoc 一次),证明上面的
    // not-called 不是因为整条路没走。
    expect(c.openDoc).toHaveBeenCalledTimes(2)
  })

  it('acquire 换成"调了也不出声"的版本,断言本身仍然抓得住(分辨力)', () => {
    // 上一条用的 acquire 一调就抛,红在异常上 —— 那条 not.toHaveBeenCalled() 到底有没有
    // 分辨力并没有被证明。这条把雷拆了:实现里偷偷 `void pool.acquire(...)` 的话,整条
    // 路会一声不响地跑完,只有下面两行能把它抓住。
    const quiet = rig({ instances: [], quietAcquire: true })
    open(quiet.bufs)
    quiet.bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })
    quiet.bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('x')] })
    quiet.bufs.close({ projectId: 'p1', path: 'src/a.ts' })
    expect(quiet.acquire).not.toHaveBeenCalled()
    expect(quiet.bufs.size).toBe(0) // 对照:路真的走完了(open 过、close 掉了)
  })
})

describe('B2 第一次见某个 client 走 openDoc,之后才走 changeDoc;重起后的新 client 重新 openDoc', () => {
  it('openDoc 一次 → changeDoc;languageId 取 server 认领的那个', () => {
    const c = fakeClient()
    const { bufs } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }] })
    open(bufs, { text: 'T0', version: 1 })
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T2', version: 3 })

    // 分辨力:把 openDoc 写成每次都发 ⇒ openDoc 调 3 次;把"第一次"写成 changeDoc ⇒ 第一条
    // 就是 changeDoc,而按需路刚 open 过的文档只会从旧快照往后接,中间的改动漏了。
    expect(c.openDoc).toHaveBeenCalledTimes(1)
    expect(c.openDoc).toHaveBeenCalledWith({
      absPath: '/r/src/a.ts',
      text: 'T0',
      languageId: 'typescript',
      version: 1
    })
    expect(c.changeDoc.mock.calls.map((x) => x[0])).toEqual([
      { absPath: '/r/src/a.ts', text: 'T1', version: 2 },
      { absPath: '/r/src/a.ts', text: 'T2', version: 3 }
    ])
  })

  it('server 崩了重起:liveInstances 回一个新对象(同 serverId、同 root)⇒ 新的重新 openDoc,不是 changeDoc', () => {
    const old = fakeClient()
    const { bufs, setInstances } = rig({ instances: [{ serverId: 'ts', root: '/r', client: old }] })
    open(bufs)
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })

    const fresh = fakeClient()
    setInstances([{ serverId: 'ts', root: '/r', client: fresh }])
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T2', version: 3 })

    // 分辨力:`handed` 记成 serverId(而不是 client 对象)的实现,会认为"ts 已经交接过了",
    // 对新 client 走 changeDoc —— 而新 client 不认识这份文档,client 那头是**静默丢弃**,
    // 这个文件从此再没有诊断、没有任何一句话说为什么。
    expect(fresh.openDoc).toHaveBeenCalledTimes(1)
    expect(fresh.openDoc).toHaveBeenCalledWith(expect.objectContaining({ text: 'T2', version: 3 }))
    expect(fresh.changeDoc).not.toHaveBeenCalled()
    // 老的那个没再被打扰(它已经不在 liveInstances 里了)。
    expect(old.openDoc).toHaveBeenCalledTimes(1)
    expect(old.changeDoc).toHaveBeenCalledTimes(1)
  })

  it('两个 server 各自一个 client:各自独立交接(一个 openDoc 过了,另一个后来才起的仍然是 openDoc)', () => {
    const a = fakeClient()
    const { bufs, setInstances } = rig({ instances: [{ serverId: 'ts', root: '/r', client: a }] })
    open(bufs, { specs: [spec('ts'), spec('eslint')] })
    const b = fakeClient()
    setInstances([
      { serverId: 'ts', root: '/r', client: a },
      { serverId: 'eslint', root: '/r', client: b }
    ])
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })
    // 分辨力:`handed` 做成 buffer 级的单个布尔("这份文件交接过了")⇒ b 会收到 changeDoc。
    expect(a.changeDoc).toHaveBeenCalledTimes(1)
    expect(b.openDoc).toHaveBeenCalledTimes(1)
    expect(b.changeDoc).not.toHaveBeenCalled()
  })
})

describe('B3 liveFor 的三道过滤各有分辨力', () => {
  // 每条用例都放一个"合格"的实例当对照:它必须收到同步,不合格的那个不能收到。
  // 只断言"不合格的没收到"会让整条路坏掉的实现也过。

  it('serverId 不在这份文件的 specs 里 ⇒ 不发', () => {
    const ok = fakeClient()
    const other = fakeClient()
    const { bufs } = rig({
      instances: [
        { serverId: 'ts', root: '/r', client: ok },
        { serverId: 'python', root: '/r', client: other }
      ]
    })
    open(bufs, { specs: [spec('ts')] })
    // 分辨力:删掉 `if (!spec) continue`(或把 find 写成"有任何 spec 就算")⇒ python 的
    // 实例也会收到一个 .ts 文件的 didOpen,而且 spec 为 undefined 会在取 languages 时炸。
    expect(ok.openDoc).toHaveBeenCalledTimes(1)
    expect(other.openDoc).not.toHaveBeenCalled()
  })

  it('root 罩不住这个文件 ⇒ 不发(含「同前缀的兄弟目录」:/r/a 不罩 /r/ab/x.ts)', () => {
    const ok = fakeClient()
    const elsewhere = fakeClient()
    const sibling = fakeClient()
    const { bufs } = rig({
      instances: [
        { serverId: 'ts', root: '/r', client: ok },
        { serverId: 'ts', root: '/elsewhere', client: elsewhere },
        { serverId: 'ts', root: '/r/s', client: sibling }
      ]
    })
    open(bufs, { absPath: '/r/sb/x.ts', path: 'sb/x.ts' })
    // 分辨力:删掉 `within` 那一行 ⇒ monorepo 里另一个子包的实例也会收到这份文件;
    // 把 within 换成裸 startsWith(root) ⇒ `/r/s` 会误罩 `/r/sb/x.ts`。
    expect(ok.openDoc).toHaveBeenCalledTimes(1)
    expect(elsewhere.openDoc).not.toHaveBeenCalled()
    expect(sibling.openDoc).not.toHaveBeenCalled()
  })

  it("gateOf 回 'off' ⇒ 不发;'unset' 照发(没表态 ≠ 关掉)", () => {
    const on = fakeClient()
    const off = fakeClient()
    const unset = fakeClient()
    const { bufs } = rig({
      instances: [
        { serverId: 'ts', root: '/r', client: on },
        { serverId: 'eslint', root: '/r', client: off },
        { serverId: 'prettier', root: '/r', client: unset }
      ],
      gate: (_p, s) => (s === 'eslint' ? 'off' : s === 'prettier' ? 'unset' : 'on')
    })
    open(bufs, { specs: [spec('ts'), spec('eslint'), spec('prettier')] })
    // 分辨力:删掉 gate 那一行 ⇒ 用户明明关掉了的 server 还在收同步(杀进程是异步的,
    // 这一道就是为那个时间窗留的);把判据写成 `!== 'on'` ⇒ 'unset' 的那个也被挡掉,
    // 默认状态下一个 server 都不工作。
    expect(on.openDoc).toHaveBeenCalledTimes(1)
    expect(off.openDoc).not.toHaveBeenCalled()
    expect(unset.openDoc).toHaveBeenCalledTimes(1)
  })

  it('gateOf 收到的是这份 buffer 的 projectId 与 server id(按项目分开表态)', () => {
    const c = fakeClient()
    const gate = vi.fn((_p: string, _s: string) => 'on' as const)
    const { bufs } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }], gate })
    open(bufs, { projectId: 'projX' })
    // 分辨力:传错参数(比如把 path 当 projectId)⇒ 一个项目关掉的 server 会连带别的项目一起关。
    expect(gate).toHaveBeenCalledWith('projX', 'ts')
  })
})

describe('B4/B5 publish 的路由', () => {
  it('B4 同一个 absPath 被两个 projectId 开着 ⇒ 两边都收到(path 各用各的)', () => {
    const { bufs, pushes } = rig()
    open(bufs, { projectId: 'p1', path: 'src/a.ts', absPath: '/r/src/a.ts' })
    open(bufs, { projectId: 'p2', path: 'a.ts', absPath: '/r/src/a.ts' }) // 嵌套项目:同一个文件不同相对路径
    bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('boom')] })
    // 分辨力:写成查表(`Map<absPath, buf>`)或找到第一个就 return ⇒ 只剩一条,另一个项目
    // 那半屏红线永远不出现。path 必须是各 buffer **自己**的那个,逐字一致才认得。
    expect(pushes).toEqual([
      { projectId: 'p1', path: 'src/a.ts', serverId: 'ts', items: [diag('boom')] },
      { projectId: 'p2', path: 'a.ts', serverId: 'ts', items: [diag('boom')] }
    ])
  })

  it('B5 没开着的 absPath ⇒ 一条都不推(包括 close 之后)', () => {
    const { bufs, pushes } = rig()
    open(bufs, { absPath: '/r/src/a.ts' })
    bufs.publish({ serverId: 'ts', absPath: '/r/node_modules/dep/x.ts', items: [diag('dep')] })
    expect(pushes).toEqual([])

    bufs.close({ projectId: 'p1', path: 'src/a.ts' })
    bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('late')] })
    // 分辨力:把落点判据写成"同目录/同 root 就推"或"推给最近开着的那个" ⇒ 第一段会推出一条;
    // close 没把条目删掉 ⇒ 第二段会推出一条。依赖/标准库的诊断是 server 的日常,
    // 推过去下游找不到 model 会报错。
    expect(pushes).toEqual([])
  })

  it('publish 按 serverId 分组缓存,不合并(同一位置两个 server 各报一条,各推各的)', () => {
    const { bufs, pushes } = rig()
    open(bufs)
    bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('unused')] })
    bufs.publish({ serverId: 'eslint', absPath: '/r/src/a.ts', items: [diag('unused')] })
    // 分辨力(§17.3 不去重):按位置+文案去重、或者两组共用一个缓存 key ⇒ 第二条被吞/覆盖。
    expect(pushes.map((p) => p.serverId)).toEqual(['ts', 'eslint'])
  })
})

describe('B6 open 的回放', () => {
  it('publish 过之后再 open 同一份:push 把缓存那几组原样重推一遍', () => {
    const { bufs, pushes } = rig()
    open(bufs)
    bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('t1'), diag('t2', 7)] })
    bufs.publish({ serverId: 'eslint', absPath: '/r/src/a.ts', items: [diag('e1')] })
    pushes.length = 0

    open(bufs, { text: 'T1', version: 2 }) // 同一份重新 open(比如切 tab 回来)
    // 分辨力:`open` 每次都 new 一个 OpenBuffer(不复用旧的)⇒ byServer 是空的,这里一条都没有
    // —— 屏幕上到 server 下一次推送之前一条红线都没有;只回放最后一组 ⇒ 少一条;
    // 回放时把 items 浅拷贝丢字段 ⇒ toEqual 抓到。
    expect(pushes).toEqual([
      { projectId: 'p1', path: 'src/a.ts', serverId: 'ts', items: [diag('t1'), diag('t2', 7)] },
      { projectId: 'p1', path: 'src/a.ts', serverId: 'eslint', items: [diag('e1')] }
    ])
  })

  it('从没 publish 过的 buffer,open 不推任何东西(对照:回放不是无条件推空包)', () => {
    const { bufs, pushes } = rig()
    open(bufs)
    open(bufs)
    expect(pushes).toEqual([])
  })

  it('回放的是 open 的那一份,不串到别的 buffer', () => {
    const { bufs, pushes } = rig()
    open(bufs, { path: 'a.ts', absPath: '/r/a.ts' })
    open(bufs, { path: 'b.ts', absPath: '/r/b.ts' })
    bufs.publish({ serverId: 'ts', absPath: '/r/a.ts', items: [diag('only-a')] })
    pushes.length = 0
    open(bufs, { path: 'b.ts', absPath: '/r/b.ts' })
    // 分辨力:缓存做成全局(不按 buffer 分)⇒ b 的 open 会把 a 的诊断推到 b 头上。
    expect(pushes).toEqual([])
  })
})

describe('B7 LRU + 上限', () => {
  const openN = (b: DocBuffers, n: string): void => open(b, { path: `${n}.ts`, absPath: `/r/${n}.ts` })

  it('超了 limit 淘汰最旧的(不是最新的),而且对它叫 closeDoc', () => {
    const c = fakeClient()
    const { bufs, pushes } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }], limit: 2 })
    openN(bufs, 'a')
    openN(bufs, 'b')
    expect(c.closeDoc).not.toHaveBeenCalled()
    openN(bufs, 'c')

    expect(bufs.size).toBe(2)
    // 分辨力:淘汰写成 `keys().next()` 之外的取法(比如取最后一个)⇒ closeDoc 的是 c 而不是 a;
    // 淘汰了不通知 client ⇒ 这里 closeDoc 没被叫,server 手上永远留着一份没人要的文档。
    expect(c.closeDoc.mock.calls).toEqual([['/r/a.ts']])

    // 被淘汰的那份不再有落点;留下的 b、c 照常推。
    bufs.publish({ serverId: 'ts', absPath: '/r/a.ts', items: [diag('a')] })
    expect(pushes).toEqual([])
    bufs.publish({ serverId: 'ts', absPath: '/r/b.ts', items: [diag('b')] })
    bufs.publish({ serverId: 'ts', absPath: '/r/c.ts', items: [diag('c')] })
    expect(pushes.map((p) => p.path)).toEqual(['b.ts', 'c.ts'])
  })

  it('change 会把一条 touch 到最新:a 被碰过之后,淘汰的是 b', () => {
    const c = fakeClient()
    const { bufs } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }], limit: 2 })
    openN(bufs, 'a')
    openN(bufs, 'b')
    bufs.change({ projectId: 'p1', path: 'a.ts', text: 'T1', version: 2 })
    openN(bufs, 'c')
    // 分辨力:change 里不重新 `set`(只读不 touch)⇒ 依旧是纯插入序,淘汰的是 a —— 用户正在
    // 敲的那个文件被收走,而一个早就没碰的 b 还留着。
    expect(c.closeDoc.mock.calls).toEqual([['/r/b.ts']])
  })

  it('重新 open 同一份也是 touch:a 重开之后,淘汰的是 b', () => {
    const c = fakeClient()
    const { bufs } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }], limit: 2 })
    openN(bufs, 'a')
    openN(bufs, 'b')
    openN(bufs, 'a')
    openN(bufs, 'c')
    // 分辨力:open 里取到已有条目后不先 delete 再 set(Map 的 set 对已有 key 不挪位置)⇒
    // 淘汰的还是 a。
    expect(bufs.size).toBe(2)
    expect(c.closeDoc.mock.calls).toEqual([['/r/b.ts']])
  })

  it('同一份重开不重复占名额(key 是 projectId+path,不是每次 open 一个新条目)', () => {
    const { bufs } = rig({ limit: 2 })
    for (let i = 0; i < 5; i++) openN(bufs, 'a')
    expect(bufs.size).toBe(1)
  })
})

describe('B8 clear:推的是空包,不是什么都不做', () => {
  function seeded() {
    const r = rig()
    open(r.bufs, { path: 'a.ts', absPath: '/r1/a.ts' })
    open(r.bufs, { path: 'b.ts', absPath: '/r2/b.ts' })
    r.bufs.publish({ serverId: 'ts', absPath: '/r1/a.ts', items: [diag('a-ts')] })
    r.bufs.publish({ serverId: 'eslint', absPath: '/r1/a.ts', items: [diag('a-es')] })
    r.bufs.publish({ serverId: 'ts', absPath: '/r2/b.ts', items: [diag('b-ts')] })
    r.pushes.length = 0
    return r
  }

  it('clear({serverId}):每个开着、有这一组的 buffer 都收到一包 items:[];别的 server 的那组不动', () => {
    const { bufs, pushes } = seeded()
    bufs.clear({ serverId: 'ts' })
    // 分辨力:"什么都不做"的实现 ⇒ pushes 为空,server 都没了它的红线还留在屏幕上、永远不更新;
    // 写成 `items: undefined`/省略 ⇒ toEqual 抓到;serverId 过滤失效 ⇒ eslint 那组也被清。
    //
    // ⚠️ `cleared: true` 是 toEqual 的一部分,漏了就红。这一包和「server 说这份文件干净」
    //    在线上逐字节一样,区别只有这个字段;混掉的表现是关掉开关的那一秒底部写着
    //    「没有问题」(绿的)—— E0,2026-10-23 真 Electron 探针逮到的。
    expect(pushes).toEqual([
      { projectId: 'p1', path: 'a.ts', serverId: 'ts', items: [], cleared: true },
      { projectId: 'p1', path: 'b.ts', serverId: 'ts', items: [], cleared: true }
    ])
    // 清掉之后缓存里也没了:重开 a 只回放还活着的 eslint 那组。
    pushes.length = 0
    open(bufs, { path: 'a.ts', absPath: '/r1/a.ts' })
    expect(pushes.map((p) => [p.serverId, p.items.length])).toEqual([['eslint', 1]])
  })

  it('clear({serverId, root}):只清 root 罩得住的那些 buffer', () => {
    const { bufs, pushes } = seeded()
    bufs.clear({ serverId: 'ts', root: '/r1' })
    // 分辨力:忽略 root(只看 serverId)⇒ /r2/b.ts 也被清 —— 同一个 server 在另一个 monorepo
    // 子包里的实例明明还活着,它的红线被无辜清掉。
    expect(pushes).toEqual([{ projectId: 'p1', path: 'a.ts', serverId: 'ts', items: [], cleared: true }])
  })

  it('对照组:`publish` 推的空包**不许**带 cleared —— 那是「它看过了,干净」', () => {
    const { bufs, pushes } = seeded()
    bufs.publish({ serverId: 'ts', absPath: '/r1/a.ts', items: [] })
    // 分辨力:上面几条单独看,"所有空包都盖个 cleared"也是绿的 —— 那会让「没有问题」
    // 这档从此再也出不来(渲染层把每一包干净都当成收摊删掉)。两边一起才钉死语义。
    expect(pushes).toEqual([{ projectId: 'p1', path: 'a.ts', serverId: 'ts', items: [] }])
    expect(pushes[0]).not.toHaveProperty('cleared')
  })

  it('clear() 不带过滤:所有 buffer 的所有组都清;之后再 clear 是空操作(没有可清的了)', () => {
    const { bufs, pushes } = seeded()
    bufs.clear()
    expect(pushes.map((p) => [p.path, p.serverId, p.items.length]).sort()).toEqual([
      ['a.ts', 'eslint', 0],
      ['a.ts', 'ts', 0],
      ['b.ts', 'ts', 0]
    ])
    pushes.length = 0
    bufs.clear()
    // 分辨力:清的时候没把组从 byServer 里删掉 ⇒ 第二次还会再推一遍空包,而且之后 open 的回放
    // 会把"已经清掉"的组又以空包的形式放一遍。
    expect(pushes).toEqual([])
  })

  it('root 罩得住但 serverId 没发过诊断 ⇒ 不推(没有的组不凭空造空包)', () => {
    const { bufs, pushes } = seeded()
    bufs.clear({ serverId: 'python', root: '/r1' })
    expect(pushes).toEqual([])
  })
})

describe('B9 openDocs:开关拨了之后要重说处境,靠它点名', () => {
  it('报的是此刻开着的每一份,带各自认领它的 server id', () => {
    const r = rig()
    open(r.bufs, { path: 'a.ts', absPath: '/r1/a.ts', specs: [spec('ts'), spec('eslint')] })
    open(r.bufs, { path: 'b.ts', absPath: '/r2/b.ts' })
    expect(r.bufs.openDocs()).toEqual([
      { projectId: 'p1', path: 'a.ts', specIds: ['ts', 'eslint'] },
      { projectId: 'p1', path: 'b.ts', specIds: ['ts'] }
    ])
  })

  it('close 之后就不在名单里了(重说处境时不许对着一份关掉的文件说话)', () => {
    const r = rig()
    open(r.bufs, { path: 'a.ts', absPath: '/r1/a.ts' })
    open(r.bufs, { path: 'b.ts', absPath: '/r2/b.ts' })
    r.bufs.close({ projectId: 'p1', path: 'a.ts' })
    expect(r.bufs.openDocs().map((d) => d.path)).toEqual(['b.ts'])
  })

  it('报的 specIds 是**拷贝**:调用方改它不许动到 buffer 里那份', () => {
    const r = rig()
    open(r.bufs, { path: 'a.ts', absPath: '/r1/a.ts', specs: [spec('ts'), spec('eslint')] })
    r.bufs.openDocs()[0].specIds.push('injected')
    // 分辨力:直接回 `b.specs.map(...)` 以外的写法(比如把 specs 数组本身露出去)在这里
    // 会把一个不存在的 server 永久种进 buffer —— 之后每一次重说处境都多报一个。
    expect(r.bufs.openDocs()[0].specIds).toEqual(['ts', 'eslint'])
  })
})

describe('其它:change 丢弃与 close', () => {
  it('change 对没 open 过的 buffer:丢掉,不顺手 open(否则"调用方漏发 open"这个真 bug 永远看不见)', () => {
    const c = fakeClient()
    const { bufs } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }] })
    bufs.change({ projectId: 'p1', path: 'src/a.ts', text: 'T1', version: 2 })
    expect(bufs.size).toBe(0)
    expect(c.openDoc).not.toHaveBeenCalled()
    expect(c.changeDoc).not.toHaveBeenCalled()
  })

  it('close:对活实例叫 closeDoc;不推空包(下游自己关的,model 已经没了)', () => {
    const c = fakeClient()
    const { bufs, pushes } = rig({ instances: [{ serverId: 'ts', root: '/r', client: c }] })
    open(bufs)
    bufs.publish({ serverId: 'ts', absPath: '/r/src/a.ts', items: [diag('x')] })
    pushes.length = 0
    bufs.close({ projectId: 'p1', path: 'src/a.ts' })
    // 分辨力:close 里照 clear 的写法推空包 ⇒ pushes 非空,下游要去找一个已经不存在的 model。
    expect(pushes).toEqual([])
    expect(c.closeDoc.mock.calls).toEqual([['/r/src/a.ts']])
    expect(bufs.size).toBe(0)
  })
})
