// ─────────────────────────────────────────────────────────────────────────────
// remote-fs × 真节点 —— 唯一一处让**控制面的解析代码**和**真实回包**握手的测试。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么单独一份:`remote-fs.test.ts` 里节点的回包是**手写的假数据**。那份测试证明的是
// 「COERCE 表能认出我以为节点会回的形状」—— 而真正要紧的是「COERCE 表能认出节点**实际**
// 回的形状」。这两句话之间差着一整类 bug:节点少回一个字段、多包一层、数字变成字符串,
// 假数据那份照样全绿,真机上却是每一条都走进「回包形状不对,当作读不到」⇒ 界面一片空白。
//
// ⚠️ 默认 **skip**:没有 `H7_LIVE_RPC_URL` 就整段跳过,所以 `npm test` 不需要一台 VM。
//    要跑它得先有一个活着的节点 —— 由 `e2e/colima/h7-probe.sh` 起好隧道后带 env 调起。
//
// env:H7_LIVE_RPC_URL(如 http://127.0.0.1:8811/rpc)/ H7_LIVE_TOKEN / H7_LIVE_ROOT(沙箱根)

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { NodeRpcRequest, NodeRpcResponse } from '../harness-fs'

// ⚠️ vi.mock 的工厂比文件函数体**先**跑,直接引用模块级 const 会撞 TDZ。走 vi.hoisted。
const live = vi.hoisted(() => ({
  url: process.env['H7_LIVE_RPC_URL'] ?? '',
  token: process.env['H7_LIVE_TOKEN'] ?? ''
}))

// 把 registry 那一层换掉:不走 harness 注册表 / ssh 子进程,直接打隧道口。被测的是
// remote-fs 自己(coerce + 三态 + 日志),它上面那层握手已经由 h7-rpc-probe.mjs 验过。
vi.mock('./registry', () => ({
  remoteRpc: async (_id: string, req: NodeRpcRequest, timeoutMs: number): Promise<NodeRpcResponse | null> => {
    try {
      const res = await fetch(live.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${live.token}` },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(Math.min(timeoutMs, 60_000))
      })
      return res.status === 200 ? ((await res.json()) as NodeRpcResponse) : null
    } catch {
      return null
    }
  }
}))

const { remoteFs } = await import('./remote-fs')

const ROOT = process.env['H7_LIVE_ROOT'] ?? ''
const PROJ = `${ROOT}/proj`
const RUN = Boolean(live.url && live.token && ROOT)

/**
 * 这一层"不认"的唯一出口就是 `console.error` + 回 null。所以每条都盯着它:
 * **没打这句**才算 COERCE 真的认出了节点回的东西。只断言"返回不是 null"是不够的 ——
 * NULLABLE 那几条的 null 是合法值,光看返回值分不出"文件不存在"和"回包坏了"。
 */
let errs: string[] = []
beforeEach(() => {
  errs = []
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errs.push(a.join(' ')))
})
afterEach(() => {
  vi.restoreAllMocks()
})

const noShapeComplaint = (): void => {
  expect(errs.filter((e) => e.includes('回包形状不对'))).toEqual([])
}

describe.skipIf(!RUN)('remote-fs × 真节点:COERCE 认得出真实回包', () => {
  it('fs.list', async () => {
    const v = await remoteFs('live', { op: 'fs.list', root: PROJ, path: '' })
    noShapeComplaint()
    expect(v?.map((e) => e.name)).toContain('a.txt')
    // 形状里的每一格都要真的在:少一格 name/type 就说明两边的 DirEntry 对不上了。
    expect(v?.every((e) => typeof e.name === 'string' && (e.type === 'file' || e.type === 'dir'))).toBe(true)
  })

  it('fs.read —— 读得到的时候', async () => {
    const v = await remoteFs('live', { op: 'fs.read', root: PROJ, path: 'a.txt' })
    noShapeComplaint()
    expect(v?.content).toBe('hello from vm\n')
    expect(v?.binary).toBe(false)
    expect(typeof v?.mtime).toBe('number')
  })

  it('★ fs.read —— 文件不存在:回 null 但**不许**喊"形状不对"(它是 NULLABLE)', async () => {
    const v = await remoteFs('live', { op: 'fs.read', root: PROJ, path: 'no-such-file.txt' })
    expect(v).toBeNull()
    // 这条是 NULLABLE 与"不认"两类分开的**唯一**判据。混掉的后果:要么日志全不打,
    // 要么每打开一个不存在的文件就在日志里喊一次"回包坏了"。
    noShapeComplaint()
  })

  it('★ 节点明确拒绝(越界)⇒ null + 打的是"被节点拒绝",不是"形状不对"', async () => {
    const v = await remoteFs('live', { op: 'fs.read', root: PROJ, path: '/etc/passwd' })
    expect(v).toBeNull()
    noShapeComplaint()
    expect(errs.some((e) => e.includes('被节点拒绝'))).toBe(true)
  })

  it('fs.search', async () => {
    const v = await remoteFs('live', {
      op: 'fs.search',
      root: PROJ,
      query: 'hello',
      flags: { caseSensitive: false, wholeWord: false, regex: false }
    })
    noShapeComplaint()
    expect(v?.hits?.length).toBeGreaterThan(0)
    expect(typeof v?.truncated).toBe('boolean')
    expect(v?.hits.every((h) => typeof h.path === 'string' && typeof h.line === 'number')).toBe(true)
  })

  it('fs.findFiles / fs.listAll', async () => {
    const found = await remoteFs('live', { op: 'fs.findFiles', root: PROJ, query: 'txt', limit: 50 })
    const all = await remoteFs('live', { op: 'fs.listAll', root: PROJ })
    noShapeComplaint()
    expect(found?.length).toBeGreaterThan(0)
    expect(all?.length).toBeGreaterThan(0)
  })

  it('fs.image 对非图片 ⇒ null(合法值,不是形状不对)', async () => {
    const v = await remoteFs('live', { op: 'fs.image', root: PROJ, path: 'a.txt' })
    expect(v).toBeNull()
    noShapeComplaint()
  })

  it('★ fs.watch / fs.poll —— 三格计数器,watching 是布尔', async () => {
    const w = await remoteFs('live', { op: 'fs.watch', root: PROJ })
    const p = await remoteFs('live', { op: 'fs.poll', root: PROJ })
    noShapeComplaint()
    // watching 必须是**真布尔**:控制面靠它决定"停掉轮询并把话说出口",
    // 被 coerce 成 undefined 的话那句话永远不会说,界面上就是一棵永不更新的树。
    expect(typeof w?.watching).toBe('boolean')
    expect(typeof w?.fs).toBe('number')
    expect(typeof w?.git).toBe('number')
    expect(typeof p?.watching).toBe('boolean')
    await remoteFs('live', { op: 'fs.unwatch', root: PROJ })
  })

  it('★ git.run —— 六个字段一格不少地穿过 coerce', async () => {
    const v = await remoteFs('live', {
      op: 'git.run',
      cwd: PROJ,
      argv: ['--version'],
      timeoutMs: 30_000,
      maxBuffer: 1 << 20
    })
    noShapeComplaint()
    expect(v?.stdout).toContain('git version')
    expect(v?.code).toBe(0)
    expect(v?.signal).toBeNull()
    // 这两个布尔是控制面区分"命令失败"/"超时"/"输出太多"的全部依据,少一格就退化成一种失败。
    expect(v?.timedOut).toBe(false)
    expect(v?.bufferOverflow).toBe(false)
  })

  it('★ git.run —— 命令自己失败时仍是一个完整回包(不是 null)', async () => {
    const v = await remoteFs('live', {
      op: 'git.run',
      cwd: PROJ,
      argv: ['rev-parse', '--verify', 'refs/heads/no-such-branch'],
      timeoutMs: 30_000,
      maxBuffer: 1 << 20
    })
    noShapeComplaint()
    expect(v).not.toBeNull()
    expect(v?.code).not.toBe(0)
  })

  it('git.sequencer —— 干净仓库是 none', async () => {
    const v = await remoteFs('live', { op: 'git.sequencer', gitDir: `${PROJ}/.git` })
    noShapeComplaint()
    expect(v?.kind).toBe('none')
  })

  it('★ raw.stat —— executable 位穿过 coerce 还是布尔(hasHook 靠它)', async () => {
    const exec = await remoteFs('live', { op: 'raw.stat', path: `${PROJ}/run.sh` })
    const plain = await remoteFs('live', { op: 'raw.stat', path: `${PROJ}/plain.txt` })
    const missing = await remoteFs('live', { op: 'raw.stat', path: `${PROJ}/nope` })
    noShapeComplaint()
    expect(exec?.executable).toBe(true)
    expect(plain?.executable).toBe(false)
    // 不存在也是一个**完整回包**(exists:false),不是 null —— "读不到"和"没有"分开。
    expect(missing?.exists).toBe(false)
  })

  it('raw.read / raw.readdir / raw.mkdtemp', async () => {
    const r = await remoteFs('live', { op: 'raw.read', path: `${PROJ}/a.txt` })
    const d = await remoteFs('live', { op: 'raw.readdir', path: PROJ })
    const t = await remoteFs('live', { op: 'raw.mkdtemp', prefix: `${PROJ}/.git/live-` })
    noShapeComplaint()
    expect(r).toBe('hello from vm\n')
    expect(d).toContain('a.txt')
    expect(t).toContain('/.git/live-')
    if (t) await remoteFs('live', { op: 'raw.unlink', path: t })
  })

  it('★ 写一条再读回来 —— 整条读写链(编辑器保存走的就是它)', async () => {
    const stamp = `live-${process.pid}.txt`
    const w = await remoteFs('live', {
      op: 'fs.write',
      root: PROJ,
      path: stamp,
      content: 'from live test\n',
      expectMtime: 0
    })
    noShapeComplaint()
    expect(w?.ok).toBe(true)
    expect(w?.conflict).toBe(false)
    const back = await remoteFs('live', { op: 'fs.read', root: PROJ, path: stamp })
    expect(back?.content).toBe('from live test\n')
    // ★ mtime 冲突检测:拿一个远古 mtime 覆盖必须被拦下(不然两处同时改会静默丢一半)。
    const stale = await remoteFs('live', {
      op: 'fs.write',
      root: PROJ,
      path: stamp,
      content: 'should not land\n',
      expectMtime: 1
    })
    expect(stale?.ok).toBe(false)
    expect(stale?.conflict).toBe(true)
    const still = await remoteFs('live', { op: 'fs.read', root: PROJ, path: stamp })
    expect(still?.content).toBe('from live test\n')
    await remoteFs('live', { op: 'fs.trash', root: PROJ, path: stamp })
  })
})
