import { describe, it, expect, beforeEach, vi } from 'vitest'

import type { NodeSdkInstall, NodeSdkLatest, NodeVersions, RemoteFsFailure } from '../harness-fs'

/** 2026-10-22 的真实那一对:节点 0.3.245、控制面 0.3.308。 */
const NODE_REAL = '0.3.245'
const CONTROL_REAL = '0.3.308'
const ENGINE = 'colima-vm'

type Reply =
  | { ok: true; value: NodeVersions | NodeSdkLatest | NodeSdkInstall | null }
  | { ok: false; failure: RemoteFsFailure }

let remoteCalls: Array<{ harnessId: string; req: Record<string, unknown> }> = []
let remoteReply: Reply = { ok: false, failure: { kind: 'unreachable' } }
let controlVersion: string | null = CONTROL_REAL

vi.mock('./remote-fs', () => ({
  remoteFsTry: async (harnessId: string, req: Record<string, unknown>) => {
    remoteCalls.push({ harnessId, req })
    return remoteReply
  }
}))

// `claude-auth` 真身要拉 electron + keytar 一整串;这一层只关心它回的那个版本号是什么。
vi.mock('../claude-auth', () => ({ sdkPackageVersion: () => controlVersion }))

const { checkNodeVersion, checkUpstream, startSdkInstall, pollSdkInstall } =
  await import('./version-check')

/** 节点的一份正常读数,从它出发只改一格。 */
function nodeSays(over: Partial<NodeVersions> = {}): NodeVersions {
  return {
    sdkOnDisk: NODE_REAL,
    sdkAtBoot: NODE_REAL,
    claudeBin: '/home/u/selena-node/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
    claudeVersion: '2.1.245',
    binSource: 'bundled',
    ...over
  }
}

beforeEach(() => {
  remoteCalls = []
  controlVersion = CONTROL_REAL
  remoteReply = { ok: true, value: nodeSays() }
})

describe('checkNodeVersion —— 正常路径', () => {
  it('节点落后 → behind,而且把原始读数一起带回来', async () => {
    const r = await checkNodeVersion(ENGINE)
    expect(remoteCalls).toEqual([{ harnessId: ENGINE, req: { op: 'node.versions' } }])
    expect(r.verdict.kind).toBe('behind')
    expect(r.control).toBe(CONTROL_REAL)
    // 判据只给结论,排查要看的是数本身 —— 尤其 `claudeBin`,判据根本不看它。
    expect(r.node?.claudeBin).toContain('claude-agent-sdk-linux-x64')
    expect(r.node?.claudeVersion).toBe('2.1.245')
  })

  it('版本全对得上也可能有 binWarning —— 这两件事互不相干', async () => {
    // 2026-10-22 那次的形状:三个版本号全对,平台包却是 UNMET、回落到了 PATH。
    // 只看 verdict 的话这一格是绿的,而那台机器上跑的根本不是我们装的那份 claude。
    controlVersion = NODE_REAL
    remoteReply = { ok: true, value: nodeSays({ binSource: 'path', claudeBin: 'claude' }) }
    const r = await checkNodeVersion(ENGINE)
    expect(r.verdict.kind).toBe('match')
    expect(r.binWarning).not.toBeNull()
  })

  it("binSource 正常时不吭声('fallback' 也不算事故)", async () => {
    remoteReply = { ok: true, value: nodeSays({ binSource: 'fallback' }) }
    expect((await checkNodeVersion(ENGINE)).binWarning).toBeNull()
  })
})

describe('checkNodeVersion —— 四种失败不许合并', () => {
  const failures: RemoteFsFailure[] = [
    { kind: 'unreachable' },
    { kind: 'stale-node', op: 'node.versions' },
    { kind: 'refused', reason: 'EACCES: 读不了 node_modules' },
    { kind: 'malformed' }
  ]

  it('每一种都是 unknown,且四句话两两不同', async () => {
    const whys: string[] = []
    for (const failure of failures) {
      remoteReply = { ok: false, failure }
      const r = await checkNodeVersion(ENGINE)
      expect(r.verdict.kind, failure.kind).toBe('unknown')
      // 问不出来的时候 `node` 必须是 null,不许造一份空壳 —— 空壳会让界面把
      // 「没问到」画成「问到了,全是空的」。
      expect(r.node, failure.kind).toBeNull()
      if (r.verdict.kind === 'unknown') whys.push(r.verdict.why)
    }
    // ★ 这条就是文件头那句"一种都不许合并"的断言。合并任意两种 ⇒ set 变小 ⇒ 红。
    expect(new Set(whys).size).toBe(4)
    // 四句都得说出是哪台 —— 多台节点的时候这一格会同时出现好几个。
    for (const why of whys) expect(why).toContain(ENGINE)
  })

  it('refused 要把节点的原话带出来,不能只说"失败了"', async () => {
    remoteReply = { ok: false, failure: { kind: 'refused', reason: 'EACCES: 读不了 node_modules' } }
    const r = await checkNodeVersion(ENGINE)
    expect(r.verdict.kind === 'unknown' && r.verdict.why).toContain('EACCES')
  })

  it('★ stale-node 不许退成 behind —— 旧的是节点程序,SDK 版本这时压根没读到', async () => {
    // 它确实也是"节点旧了"的证据,所以特别容易被想成 behind。但报 behind 就得填两个版本号,
    // 而这一趟一个数都没拿到 —— 那两个数只能是编的。
    remoteReply = { ok: false, failure: { kind: 'stale-node', op: 'node.versions' } }
    const r = await checkNodeVersion(ENGINE)
    expect(r.verdict.kind).toBe('unknown')
    // 下一步是推一份新 bundle(断开重连),不是去升 SDK。钉语义不钉文案。
    expect(r.verdict.kind === 'unknown' && r.verdict.why).toContain('重连')
  })

  it('回包是 null 也当读不到,不往下猜', async () => {
    remoteReply = { ok: true, value: null }
    const r = await checkNodeVersion(ENGINE)
    expect(r.verdict.kind).toBe('unknown')
    expect(r.node).toBeNull()
  })

  it('控制面自己读不出版本时,结论也是 unknown', async () => {
    controlVersion = null
    const r = await checkNodeVersion(ENGINE)
    expect(r.verdict.kind).toBe('unknown')
    // 但节点那趟是问到了的 —— 读数要留着,它是排查"到底哪边读不出"的唯一材料。
    expect(r.node?.sdkOnDisk).toBe(NODE_REAL)
  })
})

describe('checkUpstream —— 第二格', () => {
  const REG = 'https://registry.npmmirror.com'

  it('registry 更新 → upgradable,并且把 registry 一起带回来', async () => {
    remoteReply = { ok: true, value: { latest: CONTROL_REAL, registry: REG, error: null } }
    const r = await checkUpstream(ENGINE, NODE_REAL)
    expect(remoteCalls).toEqual([{ harnessId: ENGINE, req: { op: 'node.sdkLatest' } }])
    expect(r.verdict.kind).toBe('upgradable')
    // registry 必须留着:`ahead` 那一支全靠它才解释得通,而界面是一套的。
    expect(r.upstream?.registry).toBe(REG)
  })

  it('★ 比的是传进来的 nodeSdk,不是自己再去问一遍', async () => {
    // 同一份回包,只换 nodeSdk,结论必须跟着翻 —— 这条钉住"第二格的左边是节点磁盘上那份"。
    remoteReply = { ok: true, value: { latest: NODE_REAL, registry: REG, error: null } }
    expect((await checkUpstream(ENGINE, NODE_REAL)).verdict.kind).toBe('current')
    expect((await checkUpstream(ENGINE, CONTROL_REAL)).verdict.kind).toBe('ahead')
  })

  it('节点报了 error → unknown,用它的原话', async () => {
    remoteReply = {
      ok: true,
      value: { latest: null, registry: REG, error: 'ENOTFOUND registry.npmmirror.com' }
    }
    const r = await checkUpstream(ENGINE, NODE_REAL)
    expect(r.verdict.kind === 'unknown' && r.verdict.why).toContain('ENOTFOUND')
  })

  it('RPC 四种失败同样说成四句话', async () => {
    const whys: string[] = []
    for (const failure of [
      { kind: 'unreachable' } as const,
      { kind: 'stale-node', op: 'node.sdkLatest' } as const,
      { kind: 'refused', reason: 'npm 没装' } as const,
      { kind: 'malformed' } as const
    ]) {
      remoteReply = { ok: false, failure }
      const r = await checkUpstream(ENGINE, NODE_REAL)
      expect(r.verdict.kind, failure.kind).toBe('unknown')
      expect(r.upstream, failure.kind).toBeNull()
      if (r.verdict.kind === 'unknown') whys.push(r.verdict.why)
    }
    expect(new Set(whys).size).toBe(4)
  })

  it('本机节点不发 RPC', async () => {
    const r = await checkUpstream('local', NODE_REAL)
    expect(r.verdict.kind).toBe('unknown')
    expect(remoteCalls).toEqual([])
  })
})

describe('startSdkInstall / pollSdkInstall —— 一键升级', () => {
  it('★ 版本号不合法时**一个 RPC 都不发**', async () => {
    // 控制面这道闸和节点那道是重复的,但它挡的是渲染层 —— 少了它,一个写错的调用要
    // 跨过隧道才被发现,而且那时节点已经收到了那个串。
    for (const evil of ['latest', '^0.3.308', 'https://evil.example/x.tgz', '0.3.308 && rm -rf /', '']) {
      const r = await startSdkInstall(ENGINE, evil)
      expect(r.ok, evil).toBe(false)
    }
    expect(remoteCalls).toEqual([])
  })

  it('正常起:请求里只有版本号,没有包名也没有 argv', async () => {
    remoteReply = { ok: true, value: { phase: 'installing', version: CONTROL_REAL } }
    const r = await startSdkInstall(ENGINE, CONTROL_REAL)
    expect(r.ok).toBe(true)
    // ★ 包名不过线 —— 同 lsp.install 只收 serverId。开了包名这个口,一条 RPC 就能让
    //   节点去 registry 上装任意东西。
    expect(remoteCalls).toEqual([
      { harnessId: ENGINE, req: { op: 'node.sdkInstall', version: CONTROL_REAL } }
    ])
  })

  it('本机节点不发 RPC,而且说得出为什么', async () => {
    const r = await startSdkInstall('local', CONTROL_REAL)
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.why).toContain('打包')
    expect(remoteCalls).toEqual([])
  })

  it('★ 轮询回 null 是「没有记录」,不是失败', async () => {
    // 节点重启过,进程内那张表跟着没了。读成失败的话,界面会说"升级失败了",
    // 而真相是"不知道装没装" —— 用户的下一步(再点一次 vs 去看 npm 的错)完全不同。
    remoteReply = { ok: true, value: null }
    const r = await pollSdkInstall(ENGINE)
    expect(r).toEqual({ ok: true, state: null })
  })

  it('轮到终局状态就原样带上来', async () => {
    remoteReply = {
      ok: true,
      value: { phase: 'done', version: CONTROL_REAL, installed: CONTROL_REAL, needsRestart: true }
    }
    const r = await pollSdkInstall(ENGINE)
    expect(r.ok && r.state?.needsRestart).toBe(true)
  })

  it('★ 失败文案要说出是哪一趟 —— 「拒绝了升级」和「拒绝了查版本」不是一回事', async () => {
    // 后者只是没读到数,前者意味着那台机器上**已经可能动过** node_modules。
    remoteReply = { ok: false, failure: { kind: 'refused', reason: 'EACCES' } }
    const install = await startSdkInstall(ENGINE, CONTROL_REAL)
    const check = await checkNodeVersion(ENGINE)
    expect(install.ok === false && install.why).toContain('升级')
    expect(check.verdict.kind === 'unknown' && check.verdict.why).not.toContain('升级')
  })
})

describe('checkNodeVersion —— 本机节点', () => {
  it('不发 RPC,并且说清楚为什么这一格对它没意义', async () => {
    for (const id of ['local', '']) {
      const r = await checkNodeVersion(id)
      expect(r.verdict.kind).toBe('unknown')
      // ★ 这句才是这条用例的分辨力:短路一旦没了,就会去给一台不存在的节点发 RPC。
      expect(remoteCalls, id).toEqual([])
      expect(r.harnessId).toBe('local')
    }
  })
})
