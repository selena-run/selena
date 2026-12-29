import { mkdirSync, mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 项目浮层选「引擎 + 账号」→ 这个项目真的由它跑,走真 store(只桩 electron、引擎进程和问目录那一下)。

let userData = ''
let home = ''
vi.mock('electron', () => ({
  app: { getPath: (k: string) => (k === 'home' ? home : userData), getAppPath: () => process.cwd() },
  dialog: {},
  ipcMain: { handle: () => {} },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s), decryptString: (b: Buffer) => b.toString() }
}))
/** 问过哪几条记录「这台机器上这个引擎能不能用」,以及怎么答(null = 能用)。 */
const checked: string[] = []
let check: (id: string) => Promise<string | null> = async () => null
vi.mock('./harness/registry', () => ({
  forgetHarnessRuntime: () => {},
  remoteRuntimeProblem: (id: string) => {
    checked.push(id)
    return check(id)
  }
}))
const asked: Array<{ id: string; accountId: string | undefined }> = []
let answer: () => Promise<unknown> = async () => [{ id: '', name: '默认', desc: '' }]
vi.mock('./harness/background-engines', () => ({
  BACKGROUND_ENGINES: {
    'claude-code': null,
    codex: {
      models: (h: { id: string; layer?: { accountId?: string } }) => {
        asked.push({ id: h.id, accountId: h.layer?.accountId })
        return answer()
      }
    }
  }
}))

/** 问节点要模型的那些:哪条记录、哪个账号。 */
const askedNode: Array<{ id: string; accountId: string }> = []
let nodeAnswer: () => Promise<unknown> = async () => []
vi.mock('./harness/remote-engine', () => ({
  remoteEngineModels: (h: { id: string }, accountId: string) => {
    askedNode.push({ id: h.id, accountId })
    return nodeAnswer()
  },
  remoteEngineGap: async (id: string, accountId: string) => {
    gapAsked.push({ id, accountId, boundTo: m.pj.harnessForProject(pid) })
    return gap
  }
}))
/** 问「那台机器上还差哪一步」的那些,连同那一刻项目绑在哪条记录上。 */
const gapAsked: Array<{ id: string; accountId: string; boundTo: string }> = []
let gap: string | null = null

type Mods = {
  pe: typeof import('./project-engine')
  em: typeof import('./engine-models')
  pj: typeof import('./projects')
  mc: typeof import('./model-config')
  hs: typeof import('./harness-store')
  as: typeof import('./account-store')
}
let m: Mods
let pid = ''

async function load(): Promise<void> {
  vi.resetModules()
  m = {
    pe: await import('./project-engine'),
    em: await import('./engine-models'),
    pj: await import('./projects'),
    mc: await import('./model-config'),
    hs: await import('./harness-store'),
    as: await import('./account-store')
  }
}
/** 落盘是去抖的;真退出前主进程会统一 flush,这里照做。 */
async function restart(): Promise<void> {
  ;(await import('./store-file')).flushAllStores()
  await load()
}
const runs = (): { runtime: string | undefined; accountId: string } => {
  const harnessId = m.pj.harnessForProject(pid)
  return { runtime: m.hs.harnessRecord(harnessId)?.runtime, accountId: m.mc.resolvedFor({ projectId: pid, harnessId }).accountId }
}

beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'selena-project-engine-'))
  home = join(userData, 'home')
  mkdirSync(home)
  asked.length = 0
  askedNode.length = 0
  checked.length = 0
  gapAsked.length = 0
  gap = null
  check = async () => null
  answer = async () => [{ id: '', name: '默认', desc: '' }]
  await load()
  expect(m.as.createAccount({ id: 'cx', name: 'Codex 订阅', protocol: 'openai', kind: 'subscription' }).ok).toBe(true)
  expect(m.as.createAccount({ id: 'cx-key', name: 'OpenAI key', protocol: 'openai', kind: 'gateway' }).ok).toBe(true)
  pid = m.pj.createManagedProject('p').id
})

describe('setProjectEngine', () => {
  it('选 Codex 的账号:登记本机节点、项目换过去、目录和别的项目级设置不动,重启还在', async () => {
    m.pj.setProjectLayer(pid, { mcp: { feishu: false } })
    const dir = m.pj.dirForProject(pid)
    const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect(r.error).toBeUndefined()
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx' })
    expect(r.projects.projects.find((p) => p.id === pid)?.layer).toEqual({ mcp: { feishu: false }, accountId: 'cx' })
    expect(m.pj.dirForProject(pid)).toBe(dir)
    // 只换这个项目:新项目的默认落点不动。
    expect(m.hs.defaultHarnessId()).toBe('local')
    await restart()
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx' })
  })

  it('换回 Claude 再换过去:不重复建节点', async () => {
    await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect((await m.pe.setProjectEngine(pid, { runtime: 'claude-code', accountId: 'gateway' })).error).toBeUndefined()
    expect(runs()).toEqual({ runtime: 'claude-code', accountId: 'gateway' })
    await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx-key' })
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx-key' })
    expect(m.hs.listHarnessRecords().filter((h) => h.runtime === 'codex')).toHaveLength(1)
  })

  it('选「自己的登录」:这个引擎的默认是另一个账号时也不落到那个上面,重启还在', async () => {
    m.as.deleteAccount('cx')
    m.mc.setModelConfig({ engineAccounts: { codex: 'cx-key' } })
    await m.pe.setProjectEngine(pid, { runtime: 'codex' })
    expect(runs()).toEqual({ runtime: 'codex', accountId: '' })
    await restart()
    expect(runs()).toEqual({ runtime: 'codex', accountId: '' })
  })

  it('日常也能换', async () => {
    pid = 'general'
    expect((await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })).error).toBeUndefined()
    expect(runs().runtime).toBe('codex')
  })

  it('选不了的说清楚,什么都不改', async () => {
    for (const bad of [null, { runtime: 'cursor' }, { runtime: 'claude-code' }, { runtime: 'codex', accountId: 'gone' }, { runtime: 'codex', accountId: 'gateway' }]) {
      expect((await m.pe.setProjectEngine(pid, bad)).error).toBeTruthy()
    }
    expect((await m.pe.setProjectEngine('nope', { runtime: 'codex', accountId: 'cx' })).error).toBeTruthy()
    expect(m.pj.projectLayer(pid)).toBeUndefined()
    expect(m.hs.listHarnessRecords().every((h) => h.runtime === 'claude-code')).toBe(true)
  })
})

describe('setProjectEngine:项目在 VM 上', () => {
  const VM_DIR = '/home/x/work/app'
  const T = { kind: 'colima', profile: 'default', localPort: 60123 }
  const codexOnVm = (): string[] => m.hs.listHarnessRecords().filter((h) => h.runtime === 'codex' && h.location === 'remote').map((h) => h.id)

  beforeEach(() => {
    // 种子表里自带一条 colima;换成端口自己定的这条,免得断言依赖种子的数字。
    m.hs.deleteHarness('colima')
    const vm = m.hs.createHarness({ id: 'vm', name: 'VM', runtime: 'claude-code', location: 'remote', transport: T })
    if (!vm.ok) throw new Error(vm.error)
    pid = m.pj.addRemoteProject(VM_DIR, 'vm')!.id
  })

  it('★★ 第一次换:登记一条同一台机器的 Codex,项目绑过去、目录不动、账号钉上,重启还在', async () => {
    const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect(r.error).toBeUndefined()
    expect(codexOnVm()).toHaveLength(1)
    const node = m.hs.harnessRecord(m.pj.harnessForProject(pid))!
    expect(node).toMatchObject({ runtime: 'codex', location: 'remote', transport: T })
    expect(checked).toEqual([node.id])
    expect(m.pj.dirForProject(pid)).toBe(VM_DIR)
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx' })
    await restart()
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx' })
    expect(m.pj.dirForProject(pid)).toBe(VM_DIR)
  })

  it('★★ 那台机器上还没装 / 没登录:照样换过去,把差的那一步带回来;按换过去的那条记录、这次选的账号问', async () => {
    gap = '那台 VM 上还没有装 Codex'
    const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: '' })
    const [codex] = codexOnVm()
    expect(r).toMatchObject({ gap: '那台 VM 上还没有装 Codex' })
    expect(r.error).toBeUndefined()
    expect(m.pj.harnessForProject(pid)).toBe(codex)
    expect(gapAsked).toEqual([{ id: codex, accountId: '', boundTo: codex }])
    // 引擎没变、只换账号也要问:换成「自己的登录」时那台机器上可能没登过。
    await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect(gapAsked[1]).toMatchObject({ id: codex, accountId: 'cx' })
  })

  it('没换成的不问差哪一步;本机的项目也不问', async () => {
    check = async () => '连不上'
    expect((await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })).error).toBe('连不上')
    pid = m.pj.createManagedProject('q').id
    expect(await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })).not.toHaveProperty('gap')
    expect(gapAsked).toEqual([])
  })

  it('★ 换回去再换过来:认出已有的那条,不再登记第二条;换回去也用原来那条 Claude 的', async () => {
    await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect((await m.pe.setProjectEngine(pid, { runtime: 'claude-code', accountId: 'gateway' })).error).toBeUndefined()
    expect(m.pj.harnessForProject(pid)).toBe('vm')
    expect((await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx-key' })).error).toBeUndefined()
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx-key' })
    expect(codexOnVm()).toHaveLength(1)
  })

  it('★★ 那台机器上用不了:原话报出来,项目一样都不改;登记的那条留着,下次不再登记', async () => {
    m.pj.setProjectLayer(pid, { mcp: { feishu: false } })
    check = async () => '「VM · Codex」上的执行节点是旧的,重启一下它再试'
    const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect(r.error).toBe('「VM · Codex」上的执行节点是旧的,重启一下它再试')
    expect(m.pj.harnessForProject(pid)).toBe('vm')
    expect(m.pj.dirForProject(pid)).toBe(VM_DIR)
    expect(m.pj.projectLayer(pid)).toEqual({ mcp: { feishu: false } })
    expect(codexOnVm()).toHaveLength(1)
    check = async () => null
    expect((await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })).error).toBeUndefined()
    expect(codexOnVm()).toHaveLength(1)
  })

  it('★ 核对的那几秒里项目被搬回了本机:不按旧位置改,说清让他再选一次', async () => {
    pid = m.pj.createManagedProject('q').id
    expect((await m.pj.setProjectHarness(pid, 'vm', '/home/x/work', { confirmMigration: true })).projects).toBeTruthy()
    check = async () => {
      expect((await m.pj.setProjectHarness(pid, 'local', undefined, { confirmMigration: true })).projects).toBeTruthy()
      return null
    }
    const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    expect(r.error).toContain('再选一次')
    expect(m.pj.harnessForProject(pid)).toBe('local')
    expect(m.pj.projectLayer(pid)).toBeUndefined()
  })

  it('★ 核对的那几秒里那条 Codex 记录被删了 / 挪到别的机器上了:不换,项目原样', async () => {
    for (const vanish of [
      (id: string) => m.hs.deleteHarness(id),
      (id: string) => m.hs.updateHarness(id, { transport: { ...T, kind: 'colima', profile: 'elsewhere' } })
    ]) {
      check = async () => {
        expect(vanish(codexOnVm()[0]!).ok).toBe(true)
        return null
      }
      const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
      expect(r.error).toContain('再选一次')
      expect(m.pj.harnessForProject(pid)).toBe('vm')
      expect(m.pj.dirForProject(pid)).toBe(VM_DIR)
      expect(runs().runtime).toBe('claude-code')
    }
  })

  // 上面那道闸之后还有一层:哪条路拿着一个已经不在的 id 来,都不许当成「搬回本机」。
  it('★ 绑到一条不存在的记录:拒掉,绑定和目录都不动(VM 上的、本机的项目都一样)', async () => {
    for (const id of [pid, m.pj.createManagedProject('q').id]) {
      const was = [m.pj.harnessForProject(id), m.pj.dirForProject(id)]
      const r = await m.pj.setProjectHarness(id, 'gone', undefined, { confirmMigration: true })
      expect(r).toMatchObject({ projects: null, reason: expect.stringContaining('没有这台节点') })
      expect([m.pj.harnessForProject(id), m.pj.dirForProject(id)]).toEqual(was)
    }
  })

  it('★ 核对的那几秒里又选了别的:后选的那次说了算,先选的回来不许盖掉它', async () => {
    let release = (): void => undefined
    check = () => new Promise((ok) => (release = () => ok(null)))
    const slow = m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
    // 后一次只是换账号、引擎没变(不用核对),所以先办完
    expect((await m.pe.setProjectEngine(pid, { runtime: 'claude-code', accountId: 'gateway' })).error).toBeUndefined()
    release()
    expect((await slow).error).toContain('后选的')
    expect(m.pj.harnessForProject(pid)).toBe('vm')
    expect(runs()).toEqual({ runtime: 'claude-code', accountId: 'gateway' })
    // 被顶掉的那次不该留下影响:再选一次照样换得过去
    check = async () => null
    expect((await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })).error).toBeUndefined()
    expect(runs()).toEqual({ runtime: 'codex', accountId: 'cx' })
  })

  it('还不能跑在远程节点上的引擎:说清先搬回本机,不登记、不核对、不改绑', async () => {
    const { ENGINES } = await import('../shared/engines')
    const real = ENGINES.codex.remote
    ;(ENGINES.codex as { remote: boolean }).remote = false
    try {
      const r = await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx' })
      expect(r.error).toContain('搬回本机')
      expect(r.error).toContain('「VM」')
      expect(r.error).not.toContain('Claude')
    } finally {
      ;(ENGINES.codex as { remote: boolean }).remote = real
    }
    expect(checked).toEqual([])
    expect(codexOnVm()).toEqual([])
    expect(m.pj.harnessForProject(pid)).toBe('vm')
    expect(m.pj.projectLayer(pid)).toBeUndefined()
  })

  it('同引擎换账号:不核对、不登记,只改账号', async () => {
    expect((await m.pe.setProjectEngine(pid, { runtime: 'claude-code', accountId: 'gateway' })).error).toBeUndefined()
    expect(runs()).toEqual({ runtime: 'claude-code', accountId: 'gateway' })
    expect(m.pj.harnessForProject(pid)).toBe('vm')
    expect(checked).toEqual([])
  })
})

describe('engineModels', () => {
  it('本机还没有节点也能问,而且不登记;带的是选的那个账号', async () => {
    expect(await m.em.engineModels({ runtime: 'codex', accountId: 'cx-key' })).toEqual({ models: [{ id: '', name: '默认', desc: '' }] })
    expect(asked[0]?.accountId).toBe('cx-key')
    expect(m.hs.listHarnessRecords().some((h) => h.runtime === 'codex')).toBe(false)
  })

  it('问的那台和项目真跑时用的是同一台(进程不多起一个)', async () => {
    await m.pe.setProjectEngine(pid, { runtime: 'codex', accountId: 'cx-key' })
    await m.em.engineModels({ runtime: 'codex', accountId: 'cx-key' })
    const node = m.hs.harnessRecord(m.pj.harnessForProject(pid))!
    expect(asked[0]?.id).toBe(m.mc.nodeForProject(node, pid).id)
  })

  it('问不到给原因;Claude 没有这种问法 → null;账号对不上 → error', async () => {
    answer = async () => {
      throw new Error('没在 PATH 上找到 codex')
    }
    expect(await m.em.engineModels({ runtime: 'codex', accountId: 'cx' })).toEqual({ error: '没在 PATH 上找到 codex' })
    expect(await m.em.engineModels({ runtime: 'claude-code', accountId: 'gateway' })).toBeNull()
    expect(await m.em.engineModels({ runtime: 'codex', accountId: 'gateway' })).toHaveProperty('error')
  })

  describe('项目在 VM 上', () => {
    const VM_ROWS = [{ id: 'vm-model', name: 'VM', desc: '' }]
    const HERE_ROWS = [{ id: '', name: '默认', desc: '' }]
    let claudePid = ''

    beforeEach(() => {
      m.hs.deleteHarness('colima')
      const transport = { kind: 'colima', profile: 'default', localPort: 60123 }
      for (const [id, runtime] of [['vm', 'claude-code'], ['vm-cx', 'codex']]) {
        const r = m.hs.createHarness({ id, name: id, runtime, location: 'remote', transport })
        if (!r.ok) throw new Error(r.error)
      }
      pid = m.pj.addRemoteProject('/home/x/work/app', 'vm-cx')!.id
      claudePid = m.pj.addRemoteProject('/home/x/work/other', 'vm')!.id
      nodeAnswer = async () => VM_ROWS
    })

    it('★★ 问的就是它在跑的那个引擎 ⇒ 问那台机器,带上选的账号;本机的 codex 不碰', async () => {
      expect(await m.em.engineModels({ runtime: 'codex', accountId: 'cx-key' }, pid)).toEqual({ models: VM_ROWS })
      expect(askedNode).toEqual([{ id: 'vm-cx', accountId: 'cx-key' }])
      expect(asked).toEqual([])
    })

    it('★ 问的是另一个引擎 / 没说哪个项目 / 项目没了 ⇒ 问本机', async () => {
      for (const id of [claudePid, undefined, 'gone']) {
        expect(await m.em.engineModels({ runtime: 'codex', accountId: 'cx' }, id)).toEqual({ models: HERE_ROWS })
      }
      expect(asked).toHaveLength(3)
      expect(askedNode).toEqual([])
    })

    it('★ 那台问不到:把原因带回来,不拿本机的单子顶上', async () => {
      nodeAnswer = () => Promise.reject(new Error('连不上节点「vm-cx」'))
      expect(await m.em.engineModels({ runtime: 'codex', accountId: 'cx' }, pid)).toEqual({ error: '连不上节点「vm-cx」' })
      expect(asked).toEqual([])
    })
  })
})
