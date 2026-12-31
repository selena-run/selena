// 引擎实例表(userData/harnesses.json)—— 种子、降级、跨行不变式、四个 mutator。
//
// 为什么值得单独一组:这张表是**所有**引擎相关判断的地基(项目的 dir 是本机路径还是节点路径、
// 隧道往哪个端口打、机密从哪个桶取)。它坏一点,症状全都出现在离它很远的地方 ——
// 「文件树是空的」「连的是 B 干活的是 A」「令牌明明设过却读不到」。
//
// 变异验证(要真跑一遍确认变红):
//   ① 把 `load()` 里的 `existsSync` 分支删掉(永不种 colima)→「首次启动种两条」变红。
//      那一位就是 B1「行为零变化」的全部内容:重构前 KNOWN_HARNESSES 有两行。
//   ② 反过来,让坏文件也走种子分支 →「文件坏掉时不拿种子覆盖」变红。盘上已经有用户配置了,
//      拿种子盖它等于悄悄扔掉人家改过的东西。
//   ③ 把 coerceHarnessStore 里「本机那条的身份盖回标准值」去掉 →「手改坏 local 的 location
//      不生效」变红。那一位一旦失守,一堆本机绝对路径会被当成远端字符串放过去。
//   ④ 把 `isDefault` 至多一条那个循环删掉 →「两条 isDefault 只留第一条」变红。留两条时
//      「新项目建在哪」取决于遍历顺序。
//   ⑤ 把 createHarness/updateHarness 里的 portTakenBy 检查删掉 →「端口撞了要拒」变红。
//      这是 §3.5 那条:ExitOnForwardFailure 让第二条 ssh 立刻退,而 health 打 127.0.0.1:8790
//      走的是**第一台**的隧道并返回 200 —— 于是「连的是 B,活全在 A 上」。
//   ⑥ 把 rejectLocalPort 的两个调用点删掉 →「端口不许等于 8790」变红。它拦的是⑤那个症状的
//      **另一个来源**:占住宿主 8790 的不是第二台引擎,而是 lima 自己的自动端口转发。
//   ⑦ 把 DEFAULT_HARNESS_LOCAL_PORT 改回 8790 →「首次启动种两条」里那句 not.toBe 变红。
//   ⑧ portTakenBy 里去掉「同一台 VM 不算」→「同一台 VM 必须同端口」变红(第二条引擎怎么填都建不成)。
//   ⑨ setHarnessLocalPort 只改传进来的那条 →「两条一起变」变红。
//   ⑩ createHarness 去掉「同 VM 同引擎只许一条」→「同一台 VM 上同一个引擎只许一条」变红。
//   ⑪ coerceHarnessStore 去掉 alignVmRows →「读盘时对齐」变红。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_HARNESS_LOCAL_PORT, HARNESS_VM_PORT, vmKeyOf } from '../shared/harness'

let userData = ''
vi.mock('electron', () => ({ app: { getPath: () => userData } }))

/** 新的临时 userData + 新的模块实例(表是模块级缓存,重载是唯一能证明持久化的办法)。 */
async function loadModule(): Promise<typeof import('./harness-store')> {
  vi.resetModules()
  return import('./harness-store')
}

function file(): string {
  return join(userData, 'harnesses.json')
}
function onDisk(): { harnesses: Array<Record<string, unknown>> } {
  return JSON.parse(readFileSync(file(), 'utf8'))
}

let base = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'selena-harness-'))
  userData = join(base, 'userData')
  mkdirSync(userData, { recursive: true })
})
// ★ 每条用例结束前把去抖写**刷干净**,再删目录。不刷的下场很隐蔽:`createWriter` 的 `getPath`
// 是**写的那一刻**才求值的回调(store-file.ts 那段注释),而 `userData` 是这里的模块级变量、
// 每个 beforeEach 重新指向一个新临时目录 —— 于是上一条用例遗留的那次 250ms 去抖写会落进
// **下一条用例的目录**,把它刚手写进去的 harnesses.json 盖掉。症状是随机红:同一条用例
// 单跑必绿、和别的文件一起跑偶发「记录读出来是 undefined」。
// `await import` 拿到的是这条用例最后一次 `loadModule()` 那一代模块 —— 也正是持有待写定时器的那一代。
afterEach(async () => {
  try {
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
  } catch {
    /* 这条用例根本没加载过 store-file(比如只测了纯函数)—— 没什么要刷的 */
  }
  rmSync(base, { recursive: true, force: true })
})

const REMOTE = {
  id: 'vm-b',
  name: 'VM B',
  runtime: 'claude-code',
  location: 'remote',
  transport: { kind: 'colima', profile: 'selena-b', localPort: 8791 }
}

describe('种子与降级', () => {
  it('首次启动种两条:内建本机 + colima(= 重构前 KNOWN_HARNESSES 的那两行)', async () => {
    const m = await loadModule()
    const ids = m.listHarnessRecords().map((h) => h.id)
    expect(ids).toEqual(['local', 'colima'])
    // 本机那条恒在最前、恒 builtin;colima 带得上今天写死的 profile/端口。
    expect(m.listHarnessRecords()[0].builtin).toBe(true)
    expect(m.harnessRecord('colima')?.transport).toEqual({
      kind: 'colima',
      profile: 'default',
      localPort: DEFAULT_HARNESS_LOCAL_PORT
    })
    // ★ 种子端口**绝不能等于** VM 内那个口:lima 会把 VM 内监听的端口自动转发到宿主同名端口,
    //   于是种子引擎出厂就带着一个「配了就一定坏」的值(这正是它曾经犯过的错)。钉死这条不变式 ——
    //   上面那句用常量写,改常量时会一起跟着动,只有这一句拦得住「把常量改回 8790」。
    expect(DEFAULT_HARNESS_LOCAL_PORT).not.toBe(HARNESS_VM_PORT)
  })

  it('种子当场落盘 —— 下次启动读的是文件,不再走种子分支', async () => {
    const m = await loadModule()
    m.listHarnessRecords()
    // createWriter 是去抖的,测里用一次真写把它逼出来:删掉 colima 再重载,不该被种回来。
    expect(m.deleteHarness('colima')).toEqual({ ok: true })
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
    expect(onDisk().harnesses.map((h) => h.id)).toEqual(['local'])
    const m2 = await loadModule()
    expect(m2.listHarnessRecords().map((h) => h.id)).toEqual(['local'])
  })

  it('文件坏掉:降级到只剩内建本机,**不**拿种子覆盖(盘上已有用户配置)', async () => {
    writeFileSync(file(), '{ 这不是 JSON')
    const m = await loadModule()
    expect(m.listHarnessRecords().map((h) => h.id)).toEqual(['local'])
    // readJson 留了痕 —— 一次静默损坏必须有地方能捞。
    expect(existsSync(`${file()}.corrupt`)).toBe(true)
  })

  it('废记录逐条丢掉:远程却没连接方式、id 带冒号、没名字', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        harnesses: [
          { id: 'no-transport', name: '远程但连不上', runtime: 'claude-code', location: 'remote' },
          // 冒号是 secretKey 的分隔符,带它进来能读写隔壁引擎的令牌桶。
          { id: 'bad:id', name: '带冒号', runtime: 'claude-code', location: 'local' },
          { id: 'nameless', name: '   ', runtime: 'claude-code', location: 'local' },
          REMOTE
        ]
      })
    )
    const m = await loadModule()
    expect(m.listHarnessRecords().map((h) => h.id)).toEqual(['local', 'vm-b'])
  })
})

describe('跨行不变式', () => {
  it('本机那条:身份盖回标准值,名字听盘上的', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        harnesses: [{ id: 'local', name: '我改过的名字', runtime: 'deepseek', location: 'remote' }]
      })
    )
    const m = await loadModule()
    const local = m.harnessRecord('local')
    expect(local?.name).toBe('我改过的名字')
    expect(local?.runtime).toBe('claude-code')
    expect(local?.location).toBe('local') // ← 手改成 remote 不生效,否则本机路径会被当远端字符串
    expect(m.isRemoteHarness('local')).toBe(false)
  })

  it('本机那条缺席时补上,且恒排第一', async () => {
    writeFileSync(file(), JSON.stringify({ harnesses: [REMOTE] }))
    const m = await loadModule()
    expect(m.listHarnessRecords().map((h) => h.id)).toEqual(['local', 'vm-b'])
  })

  it('isDefault 至多一条(多了只留第一条)', async () => {
    writeFileSync(
      file(),
      JSON.stringify({ harnesses: [{ ...REMOTE, isDefault: true }, { ...REMOTE, id: 'vm-c', isDefault: true, transport: { kind: 'colima', profile: 'c', localPort: 8792 } }] })
    )
    const m = await loadModule()
    expect(m.listHarnessRecords().filter((h) => h.isDefault).map((h) => h.id)).toEqual(['vm-b'])
    expect(m.defaultHarnessId()).toBe('vm-b')
  })

  it('没有人标 isDefault 时回落本机 —— 但**不**给本机自动打上这一位', async () => {
    const m = await loadModule()
    expect(m.defaultHarnessId()).toBe('local')
    expect(m.harnessRecord('local')?.isDefault).toBeUndefined() // 「从没表态」≠「明确选了本机」
  })
})

describe('isRemoteHarness', () => {
  it('远程记录为真,本机/未知/缺席一律为假(fail-safe 按本机语义)', async () => {
    writeFileSync(file(), JSON.stringify({ harnesses: [REMOTE] }))
    const m = await loadModule()
    expect(m.isRemoteHarness('vm-b')).toBe(true)
    expect(m.isRemoteHarness('local')).toBe(false)
    expect(m.isRemoteHarness('never-heard-of-it')).toBe(false)
    expect(m.isRemoteHarness(undefined)).toBe(false)
  })
})

describe('mutator', () => {
  it('建一台远程引擎:入参过 coerce,回包给的是表里那条', async () => {
    const m = await loadModule()
    const r = m.createHarness({ ...REMOTE, builtin: true }) // builtin 无论传什么都被抹掉
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.harness.builtin).toBeUndefined()
    expect(m.harnessRecord('vm-b')?.name).toBe('VM B')
    expect(m.isRemoteHarness('vm-b')).toBe(true)
  })

  it('id 重复 / id 非法 / 远程没连接方式 —— 三条各给一句能直接显示的话', async () => {
    const m = await loadModule()
    expect(m.createHarness({ ...REMOTE, id: 'colima' })).toEqual({ ok: false, error: '已经有一台叫 colima 的节点了' })
    const bad = m.createHarness({ ...REMOTE, id: 'has:colon' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('id')
    const noT = m.createHarness({ id: 'x', name: 'X', runtime: 'claude-code', location: 'remote' })
    expect(noT.ok).toBe(false)
    if (!noT.ok) expect(noT.error).toContain('怎么连')
  })

  it('运行时两道闸:没接上的引擎不让建;远程只许描述表里 remote 的那几个(shared/engines.ts)', async () => {
    const m = await loadModule()
    const cursorLocal = m.createHarness({ id: 'cu', name: 'Grok Build', runtime: 'cursor', location: 'local' })
    expect(cursorLocal.ok).toBe(false)
    if (!cursorLocal.ok) expect(cursorLocal.error).toContain('还没接上')
    expect(m.harnessRecord('cu')).toBeUndefined()
    // 对照:接上了的 codex 就地和远程都能建,拒的是「未实现」不是「非 Claude」。
    expect(m.createHarness({ id: 'cx', name: 'Codex', runtime: 'codex', location: 'local' }).ok).toBe(true)
    expect(m.createHarness({ ...REMOTE, id: 'cx-vm', runtime: 'codex' }).ok).toBe(true)
    expect(m.isRemoteHarness('cx-vm')).toBe(true)
    expect(m.createHarness(REMOTE).ok).toBe(true)
  })

  it('就地能跑、还上不了节点的引擎:远程拒,就地放行 —— 假装 cursor 接上了才测得到这一道', async () => {
    const real = await vi.importActual<typeof import('../shared/engines')>('../shared/engines')
    vi.doMock('../shared/engines', () => ({
      ...real,
      ENGINES: { ...real.ENGINES, cursor: { ...real.ENGINES.cursor, implemented: true, remote: false } }
    }))
    try {
      const m = await loadModule()
      const r = m.createHarness({ ...REMOTE, id: 'cu-vm', runtime: 'cursor' })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toBe('Grok Build 还不能在远程执行节点上跑,只能就地跑')
      expect(m.harnessRecord('cu-vm')).toBeUndefined()
      // 对照:同一个 mock 下就地的能建 —— 拒的是「远程」不是「cursor」。
      expect(m.createHarness({ id: 'cu', name: 'Grok Build', runtime: 'cursor', location: 'local' }).ok).toBe(true)
    } finally {
      vi.doUnmock('../shared/engines')
    }
  })

  it('盘上已有的 codex 记录读回时不丢(coerceHarness 认新 runtime)', async () => {
    writeFileSync(file(), JSON.stringify({ harnesses: [{ id: 'cx', name: 'Codex 本机', runtime: 'codex', location: 'local' }] }))
    const m = await loadModule()
    expect(m.harnessRecord('cx')?.runtime).toBe('codex')
  })

  it('本地端口撞车必须拒 —— 建和改两条路都要拦', async () => {
    const m = await loadModule()
    // 种子里的 colima 占了 DEFAULT_HARNESS_LOCAL_PORT。
    // ⚠️ 这里**不能**拿 8790 当撞车用例:它现在会先被"保留端口"那道闸拒掉,于是这条测试会
    //    因为另一个理由变绿 —— 撞车逻辑整个删掉都测不出来。用种子的真实端口。
    const clash = m.createHarness({ ...REMOTE, transport: { kind: 'colima', profile: 'b', localPort: DEFAULT_HARNESS_LOCAL_PORT } })
    expect(clash.ok).toBe(false)
    if (!clash.ok) expect(clash.error).toContain('占了')
    expect(m.createHarness(REMOTE).ok).toBe(true)
    const up = m.updateHarness('vm-b', {
      transport: { kind: 'colima', profile: 'selena-b', localPort: DEFAULT_HARNESS_LOCAL_PORT }
    })
    expect(up.ok).toBe(false)
    // 改自己的端口到自己现在这个值不算撞车。
    expect(
      m.updateHarness('vm-b', { transport: { kind: 'colima', profile: 'selena-b', localPort: DEFAULT_HARNESS_LOCAL_PORT + 1 } })
        .ok
    ).toBe(true)
  })

  // ★ 「配了就一定坏」的那个值:lima 把 VM 内的 8790 自动转发到宿主同名口 ⇒ health 能应答、
  //   cwdRoot 一模一样、只有 instanceId 对不上。建和改两条路都得当场拒,别等到第一次派活。
  it('本地端口不许等于 VM 内那个口(8790)—— 建和改都拦,理由要说人话', async () => {
    const m = await loadModule()
    const made = m.createHarness({ ...REMOTE, transport: { kind: 'colima', profile: 'b', localPort: HARNESS_VM_PORT } })
    expect(made.ok).toBe(false)
    if (!made.ok) {
      expect(made.error).toContain(String(HARNESS_VM_PORT))
      expect(made.error).toContain('lima') // 光说「不行」等于让人换个数字重试
    }
    expect(m.createHarness(REMOTE).ok).toBe(true)
    const up = m.updateHarness('vm-b', { transport: { kind: 'colima', profile: 'selena-b', localPort: HARNESS_VM_PORT } })
    expect(up.ok).toBe(false)
    // 拒了就得**没改成** —— 只看回包不看表,漏掉「拒了但还是写进去了」这一类。
    expect(m.harnessRecord('vm-b')?.transport?.localPort).not.toBe(HARNESS_VM_PORT)
  })

  it('setHarnessLocalPort:回写实际端口,落盘且重载后还在;端口没变时不动', async () => {
    const m = await loadModule()
    const key = vmKeyOf(m.harnessRecord('colima'))!
    m.setHarnessLocalPort(key, 61234)
    expect(m.harnessRecord('colima')?.transport?.localPort).toBe(61234)
    // 幂等 + 不认的机器不该炸(自动避让那条路上,那台的记录可能刚被删光)
    m.setHarnessLocalPort(key, 61234)
    m.setHarnessLocalPort('colima:没这台', 61235)
    expect(m.harnessRecord('colima')?.transport?.localPort).toBe(61234)
    // 本机那条没有 transport —— 不能给它凭空造一个连接方式出来
    expect(m.harnessRecord('local')?.transport).toBeUndefined()
  })

  it('改名 / 设默认(设默认会把别人的那一位摘掉)', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    expect(m.updateHarness('vm-b', { name: '改过了', isDefault: true }).ok).toBe(true)
    expect(m.harnessRecord('vm-b')?.name).toBe('改过了')
    expect(m.defaultHarnessId()).toBe('vm-b')
    expect(m.updateHarness('local', { isDefault: true }).ok).toBe(true)
    expect(m.harnessRecord('vm-b')?.isDefault).toBeUndefined()
    expect(m.defaultHarnessId()).toBe('local')
  })

  it('本机引擎:名字和节点层覆盖能改,连接方式不能配,删不掉', async () => {
    const m = await loadModule()
    expect(m.updateHarness('local', { name: '我这台 mac' }).ok).toBe(true)
    expect(m.updateHarness('local', { layer: { accountId: 'gw-x' } }).ok).toBe(true)
    expect(m.harnessRecord('local')?.layer?.accountId).toBe('gw-x')
    const t = m.updateHarness('local', { transport: { kind: 'colima', profile: 'x', localPort: 8799 } })
    expect(t.ok).toBe(false)
    const d = m.deleteHarness('local')
    expect(d.ok).toBe(false)
    if (!d.ok) expect(d.error).toContain('删不掉')
  })

  it('layer 传 null = 清掉这一项(而不是「覆盖成空对象」)', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, layer: { compactWindow: 200_000 } })
    expect(m.harnessRecord('vm-b')?.layer?.compactWindow).toBe(200_000)
    expect(m.updateHarness('vm-b', { layer: null }).ok).toBe(true)
    expect(m.harnessRecord('vm-b')?.layer).toBeUndefined()
  })

  // 病:每次重开设置,向导第 ② 步的 CPU/内存/磁盘 都回到 4/8/60 —— 那三格原先是纯组件 state,
  // 记录里没有这一格。这几条钉的是「存得住 + 重载还在 + 越界被拒 + 本机没这一格」。
  it('vmSpec:存得住,而且重载模块(=重新读盘)之后还在', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    expect(m.harnessRecord('vm-b')?.vmSpec).toBeUndefined() // 缺席 = 用默认值,不往盘上写噪声
    expect(m.updateHarness('vm-b', { vmSpec: { cpu: 8, memory: 32, disk: 200 } }).ok).toBe(true)
    expect(m.harnessRecord('vm-b')?.vmSpec).toEqual({ cpu: 8, memory: 32, disk: 200 })
    const { flushAllStores } = await import('./store-file')
    flushAllStores()
    const m2 = await loadModule()
    expect(m2.harnessRecord('vm-b')?.vmSpec).toEqual({ cpu: 8, memory: 32, disk: 200 })
  })

  it('vmSpec:越界/非整数一律**拒**(不静默回落 —— 那会让人以为存上了)', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, vmSpec: { cpu: 8, memory: 32, disk: 200 } })
    const bads = [
      { cpu: 99, memory: 32, disk: 200 }, // CPU 越上界
      { cpu: 8, memory: 999, disk: 200 }, // 内存越上界
      { cpu: 8, memory: 32, disk: 5 }, // 磁盘低于下界(装完镜像就见底)
      { cpu: 2.5, memory: 32, disk: 200 } // 非整数
    ]
    for (const bad of bads) {
      const r = m.updateHarness('vm-b', { vmSpec: bad })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain('规格')
    }
    // 拒了之后盘上那份没被动过。
    expect(m.harnessRecord('vm-b')?.vmSpec).toEqual({ cpu: 8, memory: 32, disk: 200 })
  })

  it('vmSpec:null = 清掉(回落默认值);本机引擎根本没有 VM 可配', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, vmSpec: { cpu: 8, memory: 32, disk: 200 } })
    expect(m.updateHarness('vm-b', { vmSpec: null }).ok).toBe(true)
    expect(m.harnessRecord('vm-b')?.vmSpec).toBeUndefined()
    const local = m.updateHarness('local', { vmSpec: { cpu: 2, memory: 4, disk: 60 } })
    expect(local.ok).toBe(false)
    if (!local.ok) expect(local.error).toContain('本机')
    expect(m.harnessRecord('local')?.vmSpec).toBeUndefined()
  })

  it('vmSpec:盘上是半残的规格 → 丢掉这一格(而不是丢整条记录,也不是带着越界值去建 VM)', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        version: 1,
        harnesses: [
          { id: 'local', name: '本机', runtime: 'claude-code', location: 'local', builtin: true },
          { ...REMOTE, vmSpec: { cpu: 999, memory: 8, disk: 60 } },
          { ...REMOTE, id: 'vm-c', transport: { kind: 'colima', profile: 'c', localPort: 8792 }, vmSpec: '8C32G' }
        ]
      })
    )
    const m = await loadModule()
    expect(m.harnessRecord('vm-b')?.name).toBe('VM B') // 记录还在
    expect(m.harnessRecord('vm-b')?.vmSpec).toBeUndefined()
    expect(m.harnessRecord('vm-c')?.vmSpec).toBeUndefined()
  })

  it('删不存在的引擎给错,不静默成功', async () => {
    const m = await loadModule()
    expect(m.deleteHarness('never-existed')).toEqual({ ok: false, error: '没有这台节点' })
  })
})

// ── 一台 VM 上的几条引擎记录 ─────────────────────────────────────────────────────
//
// 一条记录 = 一个引擎 + 一个位置。同一台 VM 上的几条共用一条隧道、一个节点进程,所以连接方式 / git /
// VM 规格说的是**那台机器**:两条记录写着两个数时,实际用哪个取决于谁先被点开,而设置页上另一条
// 显示的就是假的。账号层 / 宿主执行 / 名字 / 默认说的是**这一条**,不许跟着走。
describe('同一台 VM 上的几条记录', () => {
  const CODEX = { ...REMOTE, id: 'vm-b-codex', name: 'VM B · Codex', runtime: 'codex' }
  const portOf = (m: Awaited<ReturnType<typeof loadModule>>, id: string): number | undefined =>
    m.harnessRecord(id)?.transport?.localPort

  it('★ 端口:同一台 VM 必须同端口,不同的 VM 不许同端口', async () => {
    const m = await loadModule()
    expect(m.createHarness(REMOTE).ok).toBe(true)
    // 同一台、同端口 → 放行(不算撞车)
    // 同一台、不同端口 → 拒,并说出该填几
    const off = m.createHarness({ ...CODEX, transport: { ...REMOTE.transport, localPort: 8795 } })
    expect(off.ok).toBe(false)
    if (!off.ok) {
      expect(off.error).toContain('「VM B」')
      expect(off.error).toContain('8791')
    }
    expect(m.createHarness(CODEX).ok).toBe(true)
    // 另一台、同端口 → 拒
    const other = m.createHarness({ ...REMOTE, id: 'vm-c', name: 'VM C', transport: { ...REMOTE.transport, profile: 'c' } })
    expect(other.ok).toBe(false)
    if (!other.ok) expect(other.error).toContain('占了')
    expect(m.listHarnessRecords().map((h) => h.id)).toEqual(['local', 'colima', 'vm-b', 'vm-b-codex'])
  })

  it('同一台 VM 上同一个引擎只许一条', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    const r = m.createHarness({ ...REMOTE, id: 'vm-b2', name: '又一条' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('「VM B」')
    expect(m.harnessRecord('vm-b2')).toBeUndefined()
  })

  it('新登记的那条照那台机器现有的 git / 规格来,不是照入参', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, git: { mode: 'agent' }, vmSpec: { cpu: 8, memory: 16, disk: 100 } })
    m.createHarness({ ...CODEX, git: { mode: 'none' } })
    expect(m.harnessRecord('vm-b-codex')).toMatchObject({ git: { mode: 'agent' }, vmSpec: { cpu: 8, memory: 16, disk: 100 } })
    expect(m.harnessRecord('vm-b')?.git).toEqual({ mode: 'agent' })
  })

  it('★ setHarnessLocalPort:同一台 VM 的两条一起变,别的机器不动', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    m.createHarness(CODEX)
    m.setHarnessLocalPort(vmKeyOf(m.harnessRecord('vm-b'))!, 61234)
    expect([portOf(m, 'vm-b'), portOf(m, 'vm-b-codex')]).toEqual([61234, 61234])
    expect(portOf(m, 'colima')).toBe(DEFAULT_HARNESS_LOCAL_PORT)
  })

  it('★ updateHarness:端口 / git / 规格(含清掉)改一条等于改那台机器;名字、账号层、宿主执行只改自己', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    m.createHarness(CODEX)
    const up = m.updateHarness('vm-b', {
      transport: { kind: 'colima', profile: 'selena-b', localPort: 61000 },
      git: { mode: 'agent' },
      vmSpec: { cpu: 8, memory: 16, disk: 100 },
      name: '改名',
      layer: { compactWindow: 200_000 },
      hostExec: true
    })
    expect(up.ok).toBe(true)
    const cx = m.harnessRecord('vm-b-codex')
    expect(cx?.transport?.localPort).toBe(61000)
    expect(cx?.git).toEqual({ mode: 'agent' })
    expect(cx?.vmSpec).toEqual({ cpu: 8, memory: 16, disk: 100 })
    expect(cx?.name).toBe('VM B · Codex')
    expect(cx?.layer).toBeUndefined()
    expect(cx?.hostExec).toBeUndefined()
    // 清掉也得一起清:只清一条的话,下次读盘又会从另一条补回来
    m.updateHarness('vm-b-codex', { git: null, vmSpec: null })
    expect(m.harnessRecord('vm-b')?.git).toBeUndefined()
    expect(m.harnessRecord('vm-b')?.vmSpec).toBeUndefined()
  })

  it('★ 换到另一台 VM:只挪这一条;那边有记录就照那边的端口 / git / 规格,那边已有同引擎的就拒', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, git: { mode: 'agent' } })
    m.createHarness(CODEX)
    m.updateHarness('colima', { vmSpec: { cpu: 6, memory: 12, disk: 90 } })
    // 默认那台上只有 Claude → Codex 挪得过去,填的端口不作数
    const r = m.updateHarness('vm-b-codex', { transport: { kind: 'colima', profile: 'default', localPort: 62000 } })
    expect(r.ok).toBe(true)
    expect(m.harnessRecord('vm-b-codex')).toMatchObject({
      transport: { profile: 'default', localPort: DEFAULT_HARNESS_LOCAL_PORT },
      vmSpec: { cpu: 6, memory: 12, disk: 90 }
    })
    expect(m.harnessRecord('vm-b-codex')?.git).toBeUndefined() // git 也照那边的(没配)
    expect(m.harnessRecord('vm-b')).toMatchObject({ transport: REMOTE.transport, git: { mode: 'agent' } }) // 原来的邻居不动
    // 那边已经有 Claude 了 → 拒,而且没改成
    const dup = m.updateHarness('vm-b', { transport: { kind: 'colima', profile: 'default', localPort: DEFAULT_HARNESS_LOCAL_PORT } })
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.error).toContain('「Colima 执行节点」')
    expect(m.harnessRecord('vm-b')?.transport).toEqual(REMOTE.transport)
  })

  it('★ 同一台 VM 上的两条,把一条挪到全新的 VM:端口自动换一个空的,不拿「和邻居撞了」拒掉;人自己填的撞车照拒', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    m.createHarness(CODEX)
    const r = m.updateHarness('vm-b-codex', { transport: { kind: 'colima', profile: 'brand-new', localPort: REMOTE.transport.localPort } })
    expect(r.ok).toBe(true)
    const port = portOf(m, 'vm-b-codex')!
    expect([REMOTE.transport.localPort, DEFAULT_HARNESS_LOCAL_PORT, 8790]).not.toContain(port)
    expect(m.harnessRecord('vm-b')?.transport).toEqual(REMOTE.transport)
    // 挪的同时自己填了一个、恰好是别人的:那是填错了,说出来
    const typed = m.updateHarness('vm-b-codex', { transport: { kind: 'colima', profile: 'newer', localPort: REMOTE.transport.localPort } })
    expect(typed.ok).toBe(false)
    expect(portOf(m, 'vm-b-codex')).toBe(port)
  })

  it('读盘时对齐:连接方式听先出现的那条,git / 规格听先出现、有值的那条', async () => {
    writeFileSync(
      file(),
      JSON.stringify({
        harnesses: [
          REMOTE,
          {
            ...CODEX,
            transport: { ...REMOTE.transport, localPort: 8799 },
            git: { mode: 'agent' },
            vmSpec: { cpu: 8, memory: 16, disk: 100 }
          },
          { ...REMOTE, id: 'vm-c', name: 'VM C', transport: { kind: 'colima', profile: 'c', localPort: 8792 } }
        ]
      })
    )
    const m = await loadModule()
    for (const id of ['vm-b', 'vm-b-codex']) {
      expect(m.harnessRecord(id)).toMatchObject({
        transport: { localPort: 8791 },
        git: { mode: 'agent' },
        vmSpec: { cpu: 8, memory: 16, disk: 100 }
      })
    }
    expect(m.harnessRecord('vm-c')?.git).toBeUndefined() // 别的机器不沾
  })

  it('harnessesOnVm:只回那台机器上的;没有就空数组', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    m.createHarness(CODEX)
    expect(m.harnessesOnVm('colima:selena-b').map((h) => h.id)).toEqual(['vm-b', 'vm-b-codex'])
    expect(m.harnessesOnVm('colima:default').map((h) => h.id)).toEqual(['colima'])
    expect(m.harnessesOnVm('colima:nope')).toEqual([])
  })
})

describe('ensureRemoteHarness(同一台 VM 上要另一个引擎的记录)', () => {
  it('★ 没有就登记一条,有就回那条(幂等)', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    const sib = m.harnessRecord('vm-b')!
    const a = m.ensureRemoteHarness('codex', sib)
    expect(a.ok).toBe(true)
    const count = m.listHarnessRecords().length
    const b = m.ensureRemoteHarness('codex', sib)
    // 反过来从新登记的那条要 Claude,拿到的是原来那条
    const back = a.ok ? m.ensureRemoteHarness('claude-code', a.harness) : a
    if (!a.ok || !b.ok || !back.ok) throw new Error('都该成')
    expect(b.harness.id).toBe(a.harness.id)
    expect(back.harness.id).toBe('vm-b')
    expect(m.listHarnessRecords()).toHaveLength(count)
  })

  it('★ 只拷说机器的那几格:宿主执行 / 账号层 / 默认是逐条的决定,一样都不带', async () => {
    const m = await loadModule()
    m.createHarness({ ...REMOTE, git: { mode: 'agent' }, vmSpec: { cpu: 8, memory: 16, disk: 100 } })
    m.updateHarness('vm-b', { hostExec: true, isDefault: true, layer: { compactWindow: 200_000 } })
    const r = m.ensureRemoteHarness('codex', m.harnessRecord('vm-b')!)
    if (!r.ok) throw new Error(r.error)
    expect(r.harness).toEqual({
      id: 'codex-selena-b',
      name: 'VM B · Codex',
      runtime: 'codex',
      location: 'remote',
      transport: REMOTE.transport,
      git: { mode: 'agent' },
      vmSpec: { cpu: 8, memory: 16, disk: 100 }
    })
    expect(m.defaultHarnessId()).toBe('vm-b')
  })

  it('端口听表里现在那条,不听调用方手里的旧记录(自动避让可能刚改过)', async () => {
    const m = await loadModule()
    m.createHarness(REMOTE)
    const stale = { ...m.harnessRecord('vm-b')! }
    m.setHarnessLocalPort(vmKeyOf(stale)!, 61234)
    const r = m.ensureRemoteHarness('codex', stale)
    if (!r.ok) throw new Error(r.error)
    expect(r.harness.transport?.localPort).toBe(61234)
  })

  it('名字去掉原来的引擎名再接新的;profile 里 id 不许有的字符换掉;id 撞了加序号', async () => {
    const m = await loadModule()
    m.createHarness({ id: 'codex-my-box', name: '占着这个 id', runtime: 'claude-code', location: 'local' })
    m.createHarness({
      ...REMOTE,
      id: 'mb',
      name: '办公 VM (Claude Code)',
      transport: { kind: 'colima', profile: 'my.box', localPort: 8792 }
    })
    const r = m.ensureRemoteHarness('codex', m.harnessRecord('mb')!)
    if (!r.ok) throw new Error(r.error)
    expect(r.harness.id).toBe('codex-my-box-2')
    expect(r.harness.name).toBe('办公 VM · Codex')
  })

  it('本机记录 / 上不了节点的引擎 → 拒,回一句能直接显示的话', async () => {
    const m = await loadModule()
    const local = m.ensureRemoteHarness('codex', m.harnessRecord('local')!)
    expect(local.ok).toBe(false)
    if (!local.ok) expect(local.error).toContain('不在远程机器上')
    const n = m.listHarnessRecords().length
    expect(m.ensureRemoteHarness('cursor', m.harnessRecord('colima')!).ok).toBe(false)
    expect(m.listHarnessRecords()).toHaveLength(n)
  })
})
