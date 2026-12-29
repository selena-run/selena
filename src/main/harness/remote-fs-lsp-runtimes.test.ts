// `lsp.status` 回包里 `toolchains` / `runtimes` 两格的 coerce。
//
// 这两格是**那台机器上的事实**,从一条只有 Bearer 令牌把门的 `/rpc` 上过来。前者是一串
// 枚举,后者是 P5-d 新加的 —— 它是第一个**自由形状的字符串**跨这条线(版本号)。
//
// ## 为什么版本号那一格要单独钉
//
// 它现在只被拿去和 `min` 比大小,所以"值是什么"看起来无所谓。但它离"被拼进一个路径"
// 或者"被拿去索引一张表"只有一行代码的距离,而那行代码写的时候没人会回头看这里收没收
// 紧。所以闸在**入口**:白名单的键 + `/^\d+(\.\d+){0,3}$/` 的形状 + ≤24 字符,
// 任何一条不满足就整条回包作废(不是"丢掉这一格继续")。
//
// ## 两态纪律
//
// 对象 = 探过了(`{}` = 探过了,一个都没有);`undefined` = 没问出来(节点太旧 / 连不上)。
// 合并这两态的后果在界面上是:一台**连不上的** VM 被说成「这台机器上没有 Java」。
//
// 这几个函数没导出,和 remote-fs-lsp-diagnostics.test.ts 同一条路进:mock 掉 `./registry`
// 的 `remoteRpc`,走 `remoteFs` 看出口。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeRpcRequest, NodeRpcResponse } from '../harness-fs'

let reply: NodeRpcResponse | null = null
vi.mock('./registry', () => ({
  remoteRpc: async () => reply
}))

const { remoteFs } = await import('./remote-fs')

const ok = (value: unknown): void => {
  reply = { ok: true, value } as NodeRpcResponse
}

beforeEach(() => {
  reply = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** 一份形状完全正确的 `lsp.status` 回包。每条用例只动它的一格。 */
const base = {
  servers: [],
  configErrors: [],
  totalRss: 0,
  lspDir: '/home/x/.selena/lsp'
}

type StatusOut = {
  toolchains?: unknown
  runtimes?: unknown
  runtimeProblems?: unknown
} | null

const statusWith = async (extra: Record<string, unknown>): Promise<StatusOut> => {
  ok({ ...base, ...extra })
  return (await remoteFs(
    'h',
    { op: 'lsp.status', root: '/w' } as Extract<NodeRpcRequest, { op: 'lsp.status' }>
  )) as StatusOut
}

describe('lsp.status 的 runtimes —— 两态,不许合并', () => {
  it('★ 字段缺席 ⇒ 出口也缺席(`undefined` = 没问出来,那是老节点)', async () => {
    const got = await statusWith({})
    expect(got).not.toBeNull()
    // 分辨力:`runtimes: coerce(o.runtimes) ?? {}` 这种"兜个空对象"的写法在这儿红。
    // 那种写法把「这台节点太旧,没法回答」说成「这台机器上没有 Java」—— 后者会让
    // 设置页理直气壮地藏掉 kotlin 的安装按钮,而真正该修的是那台节点。
    expect('runtimes' in (got as object)).toBe(false)
  })

  it('★ 空对象 ⇒ 空对象(`{}` = 探过了,一个都没有)', async () => {
    const got = await statusWith({ runtimes: {} })
    expect(got!.runtimes).toEqual({})
    // 严格:在,而且是 `{}`,不是被顺手省成 undefined。
    expect(got!.runtimes).not.toBeUndefined()
  })

  it('形状对就逐字原样过', async () => {
    const got = await statusWith({ runtimes: { jvm: '21.0.5' } })
    expect(got!.runtimes).toEqual({ jvm: '21.0.5' })
  })

  it('一段、两段、四段的版本号都收', async () => {
    for (const v of ['8', '11.0', '1.2.3', '21.0.5.1']) {
      const got = await statusWith({ runtimes: { jvm: v } })
      expect(got!.runtimes).toEqual({ jvm: v })
    }
  })
})

describe('lsp.status 的 runtimes —— 形状不对就整条作废', () => {
  // ⚠️ 判据是**整条回包变 null**,不是"那一格被丢掉"。丢掉那一格的话,一个想塞东西
  //    进来的节点只要故意塞坏,就能让控制面退回「没问出来」那一态 —— 那是它自己选的
  //    一个更宽松的状态,而我们一个字都不会说。
  const bad = [
    ['不是对象:数组', []],
    ['不是对象:字符串', 'jvm=21'],
    ['不是对象:null', null],
    ['键不在白名单里', { jvm: '21', dotnet: '8' }],
    ['键完全不认识', { nodejs: '22' }],
    ['值不是字符串', { jvm: 21 }],
    ['值里有字母', { jvm: '21-ea' }],
    ['值里有路径分隔符', { jvm: '../../etc' }],
    ['值是空串', { jvm: '' }],
    ['段数超过四段', { jvm: '1.2.3.4.5' }],
    ['太长(>24 字符)', { jvm: '1'.repeat(25) }]
  ] as const

  for (const [why, v] of bad) {
    it(`★ ${why} ⇒ 整条回包作废(null)`, async () => {
      expect(await statusWith({ runtimes: v })).toBeNull()
    })
  }

  it('对照组:同一份回包把 runtimes 换成合法值就过 —— 上面那些红的是 runtimes,不是别的', async () => {
    // ⚠️ 这一条是上面那串用例的量具。没有它的话,`base` 里哪怕有个别的毛病让每一条都
    //    回 null,上面整个 describe 也会全绿,而且绿得理直气壮。
    expect(await statusWith({ runtimes: { jvm: '21.0.5' } })).not.toBeNull()
  })
})

describe('lsp.status 的 toolchains —— 同一条纪律(P5-c,这里一起守着)', () => {
  it('缺席 ⇒ 缺席', async () => {
    const got = await statusWith({})
    expect('toolchains' in (got as object)).toBe(false)
  })

  it('`[]` ⇒ `[]`,不是 undefined', async () => {
    const got = await statusWith({ toolchains: [] })
    expect(got!.toolchains).toEqual([])
    expect(got!.toolchains).not.toBeUndefined()
  })

  it('★ 白名单外的值 ⇒ 整条作废', async () => {
    expect(await statusWith({ toolchains: ['cargo', 'rm -rf /'] })).toBeNull()
  })

  it('对照组:全是白名单里的值就过', async () => {
    const got = await statusWith({ toolchains: ['cargo', 'python3'] })
    expect(got!.toolchains).toEqual(['cargo', 'python3'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// `runtimeProblems`(§16.12 ④):「JAVA_HOME 坏了」这条确切的坏消息跨隧道回来。
//
// 它和 `runtimes` 是同一条线上的邻居,但**多一个自由字符串**:`detail`(坏掉的那个目录路径)。
// 版本号尚且要卡死形状,路径没有形状可卡 ⇒ 干脆**一律不收**。远程档的提示因此少一句路径,
// 但仍然说得出「那台机器上的 JAVA_HOME 坏了」,和「没装 Java」分得开 —— 可行动性降一档,红线不动。
// ─────────────────────────────────────────────────────────────────────────────

describe('lsp.status 的 runtimeProblems —— 白名单键 + 枚举值,detail 一律丢', () => {
  it('★ 形状对 ⇒ 过线,拿得到', async () => {
    const got = await statusWith({ runtimeProblems: { jvm: { problem: 'home-invalid' } } })
    // 红的时候说明:整条被判废了(→ null),或者这一格被丢了。后者在界面上的表现是:远程机器的
    // JAVA_HOME 坏了,设置页却说「这台机器上没有 Java」。
    expect(got).not.toBeNull()
    expect(got!.runtimeProblems).toEqual({ jvm: { problem: 'home-invalid' } })
  })

  it('★★★ detail 被丢掉:节点报 detail:"/etc/passwd" ⇒ 过线之后那一格里没有 detail(红线:自由串不从对面收)', async () => {
    const got = await statusWith({
      runtimeProblems: { jvm: { problem: 'home-invalid', detail: '/etc/passwd' } }
    })
    expect(got).not.toBeNull() // 整条没被判废,只是 detail 被剥了(不是"带 detail 就作废")
    const cell = (got!.runtimeProblems as Record<string, Record<string, unknown>>).jvm
    // 红的时候说明:这道闸开了个口子 —— 对面想写什么就写什么,而且会原样显示给用户(设置页
    // 里「你的 JAVA_HOME 指着 <这里>」)。一台被攻破的节点能借这句话摆出任意文字/链接。
    expect('detail' in cell).toBe(false)
    expect(cell).toEqual({ problem: 'home-invalid' })
    // 整个出口里也找不到那串字 —— 防的是"换个键名偷偷带过去"。
    expect(JSON.stringify(got)).not.toContain('/etc/passwd')
  })

  it('★ 对面多塞的任何别的字段也一起被剥(不止 detail 这一个名字)', async () => {
    const got = await statusWith({
      runtimeProblems: { jvm: { problem: 'home-invalid', detail: 'x', message: '<b>hi</b>', extra: 1 } }
    })
    expect(got!.runtimeProblems).toEqual({ jvm: { problem: 'home-invalid' } })
  })

  const bad = [
    ['键不在白名单里(python)', { python: { problem: 'home-invalid' } }],
    ['白名单键 + 不认的键并存(整条废,不是只丢那一格)', { jvm: { problem: 'home-invalid' }, python: { problem: 'home-invalid' } }],
    ['problem 值不在枚举里', { jvm: { problem: 'whatever' } }],
    ['problem 缺席', { jvm: {} }],
    ['格子是字符串', { jvm: 'home-invalid' }],
    ['格子是 null', { jvm: null }],
    ['不是对象:数组', []],
    ['不是对象:字符串', 'jvm'],
    ['不是对象:null', null]
  ] as const

  for (const [why, v] of bad) {
    it(`★ ${why} ⇒ 整条回包作废(null)`, async () => {
      // 判据是**整条回包变 null**,不是"那一格被丢掉"(同 runtimes 那组):丢一格的话,
      // 对面想让控制面退回「没问出来」那一态,只要故意塞坏就行。
      expect(await statusWith({ runtimeProblems: v })).toBeNull()
    })
  }

  it('对照组:同一份回包换成合法值就过 —— 上面那些红的是 runtimeProblems,不是 base', async () => {
    expect(await statusWith({ runtimeProblems: { jvm: { problem: 'home-invalid' } } })).not.toBeNull()
  })

  it('★ 两态:字段缺席 ⇒ 出口这一格是 undefined,不是 {}(undefined = 没问出来,老节点)', async () => {
    const got = await statusWith({})
    expect(got).not.toBeNull()
    // 分辨力:`coerce(o.runtimeProblems) ?? {}` 这种兜底会在这儿红 —— 它把「老节点没法回答」
    // 说成「探过了,什么问题都没有」,而后者会让设置页放心地画出安装按钮。
    expect(got!.runtimeProblems).toBeUndefined()
    expect('runtimeProblems' in (got as object)).toBe(false)
  })

  it('★ 空对象 ⇒ 空对象(`{}` = 探过了,一个问题都没有),不被省成 undefined', async () => {
    const got = await statusWith({ runtimeProblems: {} })
    expect(got!.runtimeProblems).toEqual({})
    expect(got!.runtimeProblems).not.toBeUndefined()
  })

  it('runtimeProblems 和 runtimes 各管各的:一个形状坏了不被另一个的合法值救回来', async () => {
    expect(await statusWith({ runtimes: { jvm: '21' }, runtimeProblems: { jvm: { problem: 'nope' } } })).toBeNull()
    expect(await statusWith({ runtimes: { jvm: '21x' }, runtimeProblems: { jvm: { problem: 'home-invalid' } } })).toBeNull()
  })
})
