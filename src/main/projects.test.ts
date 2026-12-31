/* eslint-disable max-lines -- 设计文档 目前没有把这个文件单独列入拆分计划,超标行数先如实记录,不假装排了期 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The registry lives in userData; point both userData and home at temp dirs so the real
// load/persist path (projects.json, the ~/Selena daily folder) is exercised for real.
let userData = ''
let home = ''
vi.mock('electron', () => ({
  app: { getPath: (n: string) => (n === 'home' ? home : userData) },
  dialog: { showOpenDialog: vi.fn() }
}))

// ⚠️ `homedir()` 也得指到这个临时 home:切引擎会走 transcript-migrate,而它算的是
// `~/.claude/projects/<slug(cwd)>` —— 不换的话这一组测试会在**真实**的 `~/.claude` 里翻找,
// 更糟的是带 confirmMigration 的用例会真的去搬人家的会话记录。
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>()
  return { ...real, homedir: () => home }
})

/** 一台**别的运行时**的引擎 —— 种子表里今天只有 claude-code(local/colima 都是),而「只支持同种
 *  引擎的迁移」这条界线正好只在跨运行时时才显形。所以给引擎表加一条假记录,只对这个 id 分叉。
 *
 *  ⚠️ B1 之后表在 `./harness-store`(userData/harnesses.json)而不是 `../shared/harness`,所以
 *     mock 的目标跟着换。真模块照旧被 importOriginal 拿到、照旧读写临时 userData —— 这一组测试
 *     顺带也在验「种子表能在一个空 userData 上长出来」。 */
const DS = 'ds-fake'
vi.mock('./harness-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('./harness-store')>()
  return {
    ...real,
    harnessRecord: (id?: string) =>
      id === DS ? { id: DS, name: 'DeepSeek 节点', runtime: 'deepseek', location: 'remote' } : real.harnessRecord(id),
    // isRemoteHarness 内部用的是**真的** harnessRecord(闭包),所以这里也要一起分叉,
    // 否则这条假引擎会被当成本机、连"搬 dir"那一支都进不去。
    isRemoteHarness: (id?: string) => id === DS || real.isRemoteHarness(id)
  }
})

/** Fresh temp profile + a fresh module instance (the registry is a module-global, so a
 *  reload is the only way to prove anything about persistence). */
async function loadModule(): Promise<typeof import('./projects')> {
  vi.resetModules()
  return import('./projects')
}

let base = ''
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'selena-proj-'))
  userData = join(base, 'userData')
  home = join(base, 'home')
  mkdirSync(userData, { recursive: true })
  mkdirSync(home, { recursive: true })
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

/** Register a real second project by writing the registry file the module will load. */
function seedRegistry(projects: unknown[], currentProjectId: string): void {
  writeFileSync(join(userData, 'projects.json'), JSON.stringify({ projects, currentProjectId }), 'utf8')
}

describe('first run', () => {
  it('seeds only the daily workspace and makes it current', async () => {
    const m = await loadModule()
    const list = m.listProjects()
    expect(list.projects).toHaveLength(1)
    expect(list.projects[0]).toMatchObject({ id: 'general', kind: 'general' })
    expect(list.currentProjectId).toBe('general')
    expect(existsSync(join(home, 'Selena'))).toBe(true)
  })

  it('首次启动(文件不在)不留 .corrupt', async () => {
    const m = await loadModule()
    m.listProjects()
    expect(existsSync(join(userData, 'projects.json.corrupt'))).toBe(false)
  })
})

// 坏了的注册表会被 load() 种子 + persist() 覆盖 —— 覆盖前必须把原文件留一份。
// 断言钉的是 .corrupt 里的**原字节**:只断言"文件存在"的话,种子写完再拷也能过。
describe('corrupt registry', () => {
  it('JSON 解析失败:原文件另存 .corrupt 后才种子', async () => {
    const bad = '{"projects":[{"id":"p1","dir":"/x"'
    writeFileSync(join(userData, 'projects.json'), bad, 'utf8')
    const m = await loadModule()
    expect(m.listProjects().projects.map((p) => p.id)).toEqual(['general'])
    expect(readFileSync(join(userData, 'projects.json.corrupt'), 'utf8')).toBe(bad)
  })

  it('合法 JSON 但没有一条可用登记:同样留痕(readJson 漏掉的那一支)', async () => {
    const bad = JSON.stringify({ projects: [{ id: '', dir: '' }], currentProjectId: 'x' })
    writeFileSync(join(userData, 'projects.json'), bad, 'utf8')
    const m = await loadModule()
    m.listProjects()
    expect(readFileSync(join(userData, 'projects.json.corrupt'), 'utf8')).toBe(bad)
  })

  it('好的注册表不留痕', async () => {
    seedRegistry([{ id: 'general', kind: 'general', dir: join(home, 'Selena') }], 'general')
    const m = await loadModule()
    m.listProjects()
    expect(existsSync(join(userData, 'projects.json.corrupt'))).toBe(false)
  })
})

describe('dirForRequest', () => {
  it('falls back to the CURRENT project when no id is given', async () => {
    const dirA = join(base, 'A')
    const dirB = join(base, 'B')
    mkdirSync(dirA)
    mkdirSync(dirB)
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: dirA },
        { id: 'pB', name: 'B', kind: 'opened', dir: dirB }
      ],
      'pA'
    )
    const m = await loadModule()
    expect(m.dirForRequest()).toBe(dirA)
    expect(m.dirForRequest('')).toBe(dirA)
    expect(m.dirForRequest(undefined)).toBe(dirA)
  })

  it('resolves the NAMED project regardless of what is current', async () => {
    const dirA = join(base, 'A')
    const dirB = join(base, 'B')
    mkdirSync(dirA)
    mkdirSync(dirB)
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: dirA },
        { id: 'pB', name: 'B', kind: 'opened', dir: dirB }
      ],
      'pA'
    )
    const m = await loadModule()
    expect(m.dirForRequest('pB')).toBe(dirB)
    expect(m.currentProjectDir()).toBe(dirA) // unchanged — resolving is not switching
  })

  it('FAILS CLOSED on an unknown id — never silently means "current"', async () => {
    const m = await loadModule()
    const cur = m.currentProjectDir()
    expect(m.dirForRequest('nope')).toBeNull()
    expect(m.dirForRequest('nope')).not.toBe(cur)
    // Non-string junk from a compromised renderer reads as "not named" → current.
    expect(m.dirForRequest(42)).toBe(cur)
    expect(m.dirForRequest(null)).toBe(cur)
  })

  // ── 2026-08-25 那次串台历史的钉子 ──────────────────────────────────────────────
  //
  // 变异验证:把 `currentProjectDir` 改回
  //   `dirForProject(cur) ?? dirForProject(reg.projects[0].id) ?? managedRoot()`
  // 这三条全红。它当年就是这么写的,而 `projects[0]` **恒是日常工作台** —— 于是"当前项目的
  // 目录不在了"被翻译成"日常工作台的目录",后果是历史侧栏列出别的项目的会话、`session-delete`
  // 删到别的项目的记录上、`runTurn` 拿 A 的引擎配 B 的路径开会话。
  it('当前项目的目录没了 ⇒ null,**绝不**落到 projects[0](日常工作台)', async () => {
    const gone = join(base, 'vanished')
    mkdirSync(gone)
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pV', name: 'vanished', kind: 'opened', dir: gone }
      ],
      'pV' // ← 当前项目就是那个会消失的
    )
    const m = await loadModule()
    expect(m.currentProjectDir()).toBe(gone)
    rmSync(gone, { recursive: true, force: true })
    expect(m.currentProjectDir()).toBeNull()
    // 关键的一半:**不是**日常工作台的目录(那个目录是存在的,所以"回 null"和"回它"都过得了
    // 一个只判 falsy 的断言 —— 必须点名)。
    expect(m.currentProjectDir()).not.toBe(join(home, 'Selena'))
    // 没给 id 的那条兜底路径跟着一起 fail closed(两层同口径)。
    expect(m.dirForRequest()).toBeNull()
    expect(m.dirForRequest(42)).toBeNull()
    // 当前项目**没**受影响的别的项目照旧解析得出来 —— 这一条是防"改过头改成恒 null"。
    expect(m.dirForRequest('general')).toBe(join(home, 'Selena'))
  })

  it('returns null for an opened folder that has since vanished', async () => {
    const gone = join(base, 'gone')
    mkdirSync(gone)
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pG', name: 'gone', kind: 'opened', dir: gone }
      ],
      'general'
    )
    const m = await loadModule()
    expect(m.dirForRequest('pG')).toBe(gone)
    rmSync(gone, { recursive: true, force: true })
    expect(m.dirForRequest('pG')).toBeNull()
  })
})

describe('idForRequest', () => {
  it('resolves to the current id when unnamed, so keys never split per-caller', async () => {
    const m = await loadModule()
    expect(m.idForRequest()).toBe('general')
    expect(m.idForRequest('general')).toBe('general')
  })
  it('is empty for an unknown project (no key → nothing gets registered)', async () => {
    const m = await loadModule()
    expect(m.idForRequest('nope')).toBe('')
  })
})

describe('removeProject', () => {
  async function withTwo(): Promise<{ m: typeof import('./projects'); dirA: string }> {
    const dirA = join(base, 'A')
    mkdirSync(dirA)
    writeFileSync(join(dirA, 'keep.txt'), 'user work', 'utf8')
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: dirA }
      ],
      'pA'
    )
    return { m: await loadModule(), dirA }
  }

  it('removes from the registry and NEVER touches the folder', async () => {
    const { m, dirA } = await withTwo()
    const list = m.removeProject('pA')
    expect(list?.projects.map((p) => p.id)).toEqual(['general'])
    expect(existsSync(join(dirA, 'keep.txt'))).toBe(true) // the whole promise of 移出列表
  })

  it('falls back to 日常 when the removed project was current', async () => {
    const { m } = await withTwo()
    expect(m.currentProjectId()).toBe('pA')
    m.removeProject('pA')
    expect(m.currentProjectId()).toBe('general')
  })

  it('refuses the daily workspace (it is the guaranteed landing place)', async () => {
    const { m } = await withTwo()
    expect(m.removeProject('general')).toBeNull()
    expect(m.listProjects().projects.map((p) => p.id)).toContain('general')
  })

  it('refuses an unknown id', async () => {
    const { m } = await withTwo()
    expect(m.removeProject('nope')).toBeNull()
  })

  it('persists — the removal survives a fresh module load', async () => {
    const { m } = await withTwo()
    m.removeProject('pA')
    expect(JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8')).projects).toHaveLength(1)
    const again = await loadModule()
    expect(again.listProjects().projects.map((p) => p.id)).toEqual(['general'])
    expect(again.currentProjectId()).toBe('general')
  })

  it('leaves a removed id unresolvable, so in-flight requests fail closed', async () => {
    const { m } = await withTwo()
    m.removeProject('pA')
    expect(m.dirForRequest('pA')).toBeNull()
    expect(m.idForRequest('pA')).toBe('')
  })
})

describe('reorderProjects', () => {
  const seedThree = (): void => {
    for (const d of ['A', 'B', 'C']) mkdirSync(join(base, d), { recursive: true })
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: join(base, 'A') },
        { id: 'pB', name: 'B', kind: 'opened', dir: join(base, 'B') },
        { id: 'pC', name: 'C', kind: 'opened', dir: join(base, 'C') }
      ],
      'pA'
    )
  }
  it('按给定顺序重排,并且写回磁盘(重启后顺序还在)', async () => {
    seedThree()
    const m = await loadModule()
    expect(m.reorderProjects(['general', 'pC', 'pA', 'pB']).projects.map((p) => p.id)).toEqual([
      'general',
      'pC',
      'pA',
      'pB'
    ])
    const onDisk = JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8'))
    expect(onDisk.projects.map((p: { id: string }) => p.id)).toEqual(['general', 'pC', 'pA', 'pB'])
    // 排序不碰当前项目 —— 拖一下标签不该把你带去别的项目。
    expect(onDisk.currentProjectId).toBe('pA')
  })
  it('没点到名的项目接在末尾,保持原相对顺序;未知 id / 重复 id 被忽略', async () => {
    seedThree()
    const m = await loadModule()
    const ids = m.reorderProjects(['pC', 'pC', 'ghost', 42, 'general']).projects.map((p) => p.id)
    expect(ids).toEqual(['pC', 'general', 'pA', 'pB'])
  })
  it('一个都对不上 ⇒ 原样不动(一次废调用不该把表洗成随机序)', async () => {
    seedThree()
    const m = await loadModule()
    expect(m.reorderProjects(['ghost']).projects.map((p) => p.id)).toEqual(['general', 'pA', 'pB', 'pC'])
  })
})

describe('harness binding (H3)', () => {
  /** 站位于「执行节点上」的沙箱根:刻意**不创建**它 —— 那个路径只在 VM 里存在。 */
  const VM_ROOT = '/vm-only/selena-node/work'

  /** 一个 managed 项目(Selena 在 userData 下建的目录)—— 切引擎时唯一**能搬**的那种。 */
  const seedManaged = (harnessId?: string, dir?: string): void => {
    const own = dir ?? join(userData, 'projects', 'pM')
    if (!dir) mkdirSync(own, { recursive: true }) // 只有本机路径才真建
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: own, ...(harnessId ? { harnessId } : {}) }
      ],
      'pM'
    )
  }

  const seedAB = (rows?: { a?: string; b?: string }): void => {
    const dirA = join(base, 'A')
    const dirB = join(base, 'B')
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: dirA, ...(rows?.a ? { harnessId: rows.a } : {}) },
        { id: 'pB', name: 'B', kind: 'opened', dir: dirB, ...(rows?.b ? { harnessId: rows.b } : {}) }
      ],
      'pA'
    )
  }

  it('缺省(老项目没有字段)解析为 local', async () => {
    seedAB()
    const m = await loadModule()
    expect(m.harnessForProject('pA')).toBe('local')
    expect(m.harnessForProject('general')).toBe('local')
  })

  it('unknown id → local(兜底:失效绑定绝不挡本机 Claude)', async () => {
    const m = await loadModule()
    expect(m.harnessForProject('nope')).toBe('local')
  })

  it('coerce 保留 harnessId,写回磁盘后仍在(不被逐字段重建洗掉)', async () => {
    seedAB({ a: 'colima' })
    const m = await loadModule()
    expect(m.harnessForProject('pA')).toBe('colima')
    m.reorderProjects(['general', 'pB', 'pA']) // 触发一次 persist
    const onDisk = JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8'))
    expect(onDisk.projects.find((p: { id: string }) => p.id === 'pA').harnessId).toBe('colima')
    const again = await loadModule() // 全新加载也还在
    expect(again.harnessForProject('pA')).toBe('colima')
  })

  it('setProjectHarness 绑定并持久化;跨重载仍在', async () => {
    seedManaged()
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.projects?.projects.find((p) => p.id === 'pM')?.harnessId).toBe('colima')
    const again = await loadModule()
    expect(again.harnessForProject('pM')).toBe('colima')
  })

  it("设回 'local' 删除字段(unset==local 是唯一真相,不在 json 里留默认值)", async () => {
    seedManaged('colima', join(VM_ROOT, 'pM'))
    const m = await loadModule()
    await m.setProjectHarness('pM', 'local')
    const rowM = JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8')).projects.find(
      (p: { id: string }) => p.id === 'pM'
    )
    expect('harnessId' in rowM).toBe(false)
    expect(m.harnessForProject('pM')).toBe('local')
  })

  it('setProjectHarness 未知 id → projects:null + 说得清的原因', async () => {
    seedAB()
    const m = await loadModule()
    const r = await m.setProjectHarness('nope', 'colima', VM_ROOT)
    expect(r.projects).toBeNull()
    expect(r.reason).toBeTruthy()
  })

  // ── 切引擎必须把 dir 一起搬(H4h 现场那个报错的根)──────────────────────────────
  //
  // 节点侧有硬闸(`harness/node/entry.ts` 的 sandboxDriver):会话 cwd 越出沙箱根一律抛。
  // 只改 harnessId 不动 dir,得到的就是「会话 cwd 越出沙箱根:/Users/…/projects/p-xxx ∉
  // /home/…/selena-node/work」—— 绑定看着成功了,可这个项目从此一句话都发不出去。
  // 下面这组把「搬 / 拒 / 幂等」三种结局各钉一条,判据是**那些文件在谁的机器上**。

  it('★★ managed 切到远程 → dir 搬进沙箱根,并把 movedTo 报出来(没给 deps ⇒ 文件不跟着搬)', async () => {
    seedManaged()
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.filesMoved).toBeUndefined() // movedTo 只说"登记项换了",搬没搬看 filesMoved
    expect(r.projects?.projects.find((p) => p.id === 'pM')).toMatchObject({
      harnessId: 'colima',
      dir: join(VM_ROOT, 'pM')
    })
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM'))
    // dirForProject 交给远端的就是这条路径:不 stat、不 mkdir(§8)
    expect(m.dirForProject('pM')).toBe(join(VM_ROOT, 'pM'))
  })

  it('★ 拿不到沙箱根 → 拒,且绑定一个字节都不改(fail closed)', async () => {
    seedManaged()
    const m = await loadModule()
    const before = m.dirForProject('pM')
    for (const root of [null, undefined, '', 'selena-node/work']) {
      const r = await m.setProjectHarness('pM', 'colima', root as string | null)
      expect(r.projects).toBeNull()
      expect(r.reason).toMatch(/工作根目录/)
    }
    expect(m.harnessForProject('pM')).toBe('local') // 没绑上
    expect(m.dirForProject('pM')).toBe(before) // 目录没动
  })

  // ★ B5 之后 opened 去远程**不再硬拒**(文件能真搬了)。但「只换绑定」这条路对它依然是坏的:
  //   切过去就指着 VM 上一个空目录。所以在搬不动的时候(这里:没给 deps ⇒ 没有搬运通道)必须拒,
  //   而且理由里要点出**那个空目录**是谁 —— 不是笼统一句"不支持"。
  it('★ opened 切到远程、而这次搬不了文件 → 拒,并点出会指着哪个空目录', async () => {
    seedAB()
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { confirmMigration: true })
    expect(r.projects).toBeNull()
    expect(r.reason).toContain(join(VM_ROOT, 'A')) // 落点用**它自己的目录名**,不是 p.id
    expect(r.reason).toMatch(/搬不了/) // 两句话都在:只换绑定会坏 + 这次也搬不了
    expect(m.harnessForProject('pA')).toBe('local') // 绑定一个字节都没动
  })

  it('★ 日常工作台切到远程 → 拒(它就是 mac 上的 ~/Selena,文件面板里的东西都在那儿)', async () => {
    seedAB()
    const m = await loadModule()
    const r = await m.setProjectHarness('general', 'colima', VM_ROOT)
    expect(r.projects).toBeNull()
    expect(r.reason).toContain('Selena')
    expect(m.dirForProject('general')).toBe(join(home, 'Selena'))
  })

  it('已经落在沙箱根里 → 幂等,dir 不动、不报 movedTo', async () => {
    const inside = join(VM_ROOT, 'pM')
    seedManaged(undefined, inside)
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.projects?.projects.find((p) => p.id === 'pM')?.dir).toBe(inside)
    expect(r.movedTo).toBeUndefined()
  })

  it('★ managed 从远程切回本机 → dir 回到 userData 下(否则本机拿到一条 VM 路径,每句话都被拒)', async () => {
    seedManaged('colima', join(VM_ROOT, 'pM'))
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'local')
    const back = join(userData, 'projects', 'pM')
    expect(r.projects?.projects.find((p) => p.id === 'pM')?.dir).toBe(back)
    expect(r.movedTo).toBe(back)
    expect(m.dirForProject('pM')).toBe(back) // 本机语义:这次真建出来了
    expect(existsSync(back)).toBe(true)
  })

  it('★ 远端登记的项目(opened + VM 路径)切回本机 → 拒,并要一个本机落点', async () => {
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pR', name: 'vm', kind: 'opened', dir: join(VM_ROOT, 'repo'), harnessId: 'colima' }
      ],
      'pR'
    )
    const m = await loadModule()
    const r = await m.setProjectHarness('pR', 'local')
    expect(r.projects).toBeNull()
    expect(r.reason).toContain(join(VM_ROOT, 'repo'))
    // ★ B5:不再是一句死路 —— UI 拿这个标志去弹选目录,而不是让人自己猜下一步
    expect(r.needsLocalDest).toBe(true)
    expect(m.harnessForProject('pR')).toBe('colima') // 绑定没动
  })

  it('★ 本机文件夹被误绑到远程 → 切回本机是**修复**,放行且不动 dir', async () => {
    // 用户环境里真有这条:opened + 真实 mac 路径 + harnessId:colima(旧版只改绑定不动 dir 留下的)
    seedAB({ a: 'colima' })
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'local')
    expect(r.projects?.projects.find((p) => p.id === 'pA')).toMatchObject({ dir: join(base, 'A') })
    expect(r.projects?.projects.find((p) => p.id === 'pA')?.harnessId).toBeUndefined()
    expect(m.dirForProject('pA')).toBe(join(base, 'A'))
  })

  it('withinRoot 的语义与节点侧那道闸对齐(同前缀的兄弟目录不算在根内)', async () => {
    // 节点侧 isWithinRoot 用 path.relative 判,躲开 startsWith 的前缀误判;控制面这边必须同语义,
    // 否则会把 /vm-only/selena-node/work-evil/pM 当成"已在根内"而幂等放过,再被远端拒。
    seedManaged(undefined, '/vm-only/selena-node/work-evil/pM')
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM')) // 判成"不在根内" ⇒ 搬
  })

  it('harnessForRequest 镜像 idForRequest:缺省→当前项目;unknown→local;非字符串→当前项目', async () => {
    seedAB({ a: 'colima' })
    const m = await loadModule()
    expect(m.harnessForRequest()).toBe('colima') // 当前是 pA
    expect(m.harnessForRequest('pB')).toBe('local') // pB 无绑定
    expect(m.harnessForRequest('nope')).toBe('local') // unknown → local
    expect(m.harnessForRequest(42)).toBe('colima') // 非字符串 → 当前项目
  })
})

// ── 切引擎时已有会话怎么办(H4j:两段式确认)────────────────────────────────────
//
// 目录一搬,CLI 的会话仓库(`~/.claude/projects/<slug(cwd)>`)就换了名字 —— 不跟着搬,这个项目
// 过去说的话全部落在一个没人指向的目录里。而搬这件事要**改写记录里的路径**、不可逆,所以:
// 有东西可搬时第一次调用**一个字节都不改**,只回一份账单;人点头(confirmMigration)才真的动。
//
// 这一组的判据全在「什么时候改、改了什么」上,不在计数上(计数由 transcript-migrate.test.ts 钉)。
//
// 变异验证(逐个改 projects.ts 一行 → 跑本文件 → 精确还原,四个都真的变红):
//   A 删掉 needsConfirm 那个早返回(直接往下改)     → 「先算后改」+「问过之后才动」红
//   B 把 needsConfirm 的门槛 `plan.files > 0` 改成 `true` → 「没历史的项目不问」红
//   C `willMoveSessions` 去掉 `&& !crossMachine`    → 「跨机器不搬会话」红
//   D `const plan = nextDir ? …` 改成恒 planSessionMigration(p.dir, p.dir) → 账单数字那条红
//   E `historyFixed` 那行去掉 `&& !crossMachine`(B5.1)→ 「命令历史一个字节没动」红
//
// ⚠️ 同一行里的 `&& sameRuntime`(运行时轴)今天**没有单测能钉住**:要让它成为决定因素,得有一台
//    `location:'local'` 且运行时不是 claude-code 的引擎 —— 三轴模型允许这种组合(就地 deepseek),
//    但在场的引擎表里还没有。所以那条规则现在只由账单字段 `sameRuntime:false` 钉住(见下面那条
//    「跨运行时」用例),而**真正拦住搬运的是 crossMachine**。改这行时看清是哪一轴。
describe('切引擎时的会话迁移(H4j)', () => {
  const VM_ROOT = '/vm-only/selena-node/work'
  const DS_ROOT = '/ds-only/work'

  /** 与 transcriptDirFor 同一条有损变换。 */
  const slug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const repo = (cwd: string): string => join(home, '.claude', 'projects', slug(cwd))

  const managedDir = (): string => join(userData, 'projects', 'pM')

  const seedManaged = (harnessId?: string, dir?: string): void => {
    const own = dir ?? managedDir()
    if (!dir) mkdirSync(own, { recursive: true })
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: own, ...(harnessId ? { harnessId } : {}) }
      ],
      'pM'
    )
  }

  /** 在某条 cwd 的会话仓库里摆 2 条会话 + 一份 memory(真实布局的最小样本)。 */
  const seedSessions = (cwd: string): string => {
    const dir = repo(cwd)
    mkdirSync(join(dir, 'memory'), { recursive: true })
    writeFileSync(join(dir, 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd })}\n`, 'utf8')
    writeFileSync(join(dir, 's2.jsonl'), `${JSON.stringify({ type: 'user', cwd })}\n`, 'utf8')
    writeFileSync(join(dir, 'memory', 'why.md'), `代码在 ${cwd} 下面。\n`, 'utf8')
    return dir
  }

  /** 磁盘上那条项目记录(而不是内存里的)—— 「一个字节都没改」只有从盘上读才算证明。 */
  const onDisk = (id: string): { dir?: string; harnessId?: string } =>
    JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8')).projects.find(
      (p: { id: string }) => p.id === id
    )

  it('★★ 有历史 → 第一次调用只回账单,绑定和会话都**一个字节没动**', async () => {
    seedManaged()
    const from = managedDir()
    seedSessions(from)
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)

    expect(r.projects).toBeNull() // 没成 —— 但也不是失败,是"等人点头"
    expect(r.needsConfirm).toMatchObject({
      from,
      to: join(VM_ROOT, 'pM'),
      sessions: 2,
      files: 3, // 两条 jsonl + memory/why.md
      hasMemory: true,
      fromEngine: '本机 Claude Code',
      toEngine: 'Colima 执行节点',
      sameRuntime: true,
      crossMachine: true // §5.5:换的是机器 ⇒ 历史留在本机,账单必须说出来
    })
    // 盘上那条记录仍是旧的(这条钉住 setProjectHarness「先算后改」:load() 交回的是进程内
    // 权威对象,在人点头之前改它,之后任何一次 persist 都会把没确认的改动写下去)
    expect(onDisk('pM')).toMatchObject({ dir: from })
    expect(onDisk('pM').harnessId).toBeUndefined()
    // 重载一次也还是旧的
    const again = await loadModule()
    expect(again.harnessForProject('pM')).toBe('local')
    expect(again.dirForProject('pM')).toBe(from)
    // 会话还躺在原来那个仓库目录里
    expect(existsSync(join(repo(from), 's1.jsonl'))).toBe(true)
    expect(existsSync(repo(join(VM_ROOT, 'pM')))).toBe(false)
  })

  // ★★ §5.5 拍板:**跨机器改引擎不搬会话**。B4.5 之后远程项目的历史是走 RPC 去那台机器读的,
  //    把宿主 `~/.claude/projects/<slug>` 搬到一个没人指向的新 slug 是纯粹的可见性损失 ——
  //    留在原引擎上,切回来还能看到。所以这里点了头之后:绑定改了、账单里的 migrated 一个都没有。
  it('★★ 带 confirmMigration 再调一次 → 绑定改了;但跨机器 ⇒ 历史原封不动留在本机', async () => {
    seedManaged()
    const from = managedDir()
    const to = join(VM_ROOT, 'pM')
    seedSessions(from)
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT, { confirmMigration: true })

    expect(r.projects).not.toBeNull()
    expect(r.needsConfirm).toBeUndefined()
    expect(r.movedTo).toBe(to)
    expect(r.migrated).toBeUndefined() // 没搬,也没假装搬了
    expect(onDisk('pM')).toMatchObject({ dir: to, harnessId: 'colima' })
    // 老仓库一个字节没动:切回本机时这些话还在(这正是"不搬"换来的东西)
    expect(readFileSync(join(repo(from), 's1.jsonl'), 'utf8')).toContain(`"cwd":"${from}"`)
    expect(readFileSync(join(repo(from), 'memory', 'why.md'), 'utf8')).toContain(from)
    expect(existsSync(repo(to))).toBe(false) // 也没在新 slug 下造出空壳
  })

  it('★ 没有历史的项目**不问**,一次调用就成(保住两段式之前的行为)', async () => {
    seedManaged() // 没 seedSessions:这个项目还没人在里面说过话
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.needsConfirm).toBeUndefined()
    expect(r.migrated).toBeUndefined()
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM'))
    expect(onDisk('pM')).toMatchObject({ harnessId: 'colima' })
  })

  it('★ 目录不动的切换(已在沙箱根内)也不问 —— 仓库目录没换名,没什么可搬', async () => {
    const inside = join(VM_ROOT, 'pM')
    seedManaged(undefined, inside)
    seedSessions(inside) // 有历史,但 dir 不变 ⇒ slug 不变
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT)
    expect(r.needsConfirm).toBeUndefined()
    expect(r.migrated).toBeUndefined()
    expect(existsSync(join(repo(inside), 's1.jsonl'))).toBe(true) // 原地不动
  })

  it('★★ 跨运行时:照样能切,但**不搬**,而且账单上必须说出来(sameRuntime:false)', async () => {
    seedManaged()
    const from = managedDir()
    seedSessions(from)
    const m = await loadModule()

    const ask = await m.setProjectHarness('pM', DS, DS_ROOT)
    expect(ask.needsConfirm).toMatchObject({
      sameRuntime: false, // 会话记录是引擎自己的格式,搬过去只是换个地方藏起来
      fromEngine: '本机 Claude Code',
      toEngine: 'DeepSeek 节点'
    })

    const done = await m.setProjectHarness('pM', DS, DS_ROOT, { confirmMigration: true })
    expect(done.projects).not.toBeNull() // 不阻止切换 —— 那是个合法操作
    expect(done.movedTo).toBe(join(DS_ROOT, 'pM'))
    expect(done.migrated).toBeUndefined() // 但一个文件都没搬
    expect(existsSync(join(repo(from), 's1.jsonl'))).toBe(true) // 历史留在原处
    expect(existsSync(repo(join(DS_ROOT, 'pM')))).toBe(false)
  })

  it('切回本机同样两段式(方向反过来,判据一样)', async () => {
    const remote = join(VM_ROOT, 'pM')
    seedManaged('colima', remote)
    seedSessions(remote)
    const back = join(userData, 'projects', 'pM')
    const m = await loadModule()

    const ask = await m.setProjectHarness('pM', 'local')
    expect(ask.needsConfirm).toMatchObject({ from: remote, to: back, sessions: 2, sameRuntime: true, crossMachine: true })
    expect(onDisk('pM')).toMatchObject({ dir: remote, harnessId: 'colima' })

    const done = await m.setProjectHarness('pM', 'local', null, { confirmMigration: true })
    expect(done.migrated).toBeUndefined() // 同样是跨机器 ⇒ 不搬
    expect(onDisk('pM').harnessId).toBeUndefined()
    expect(existsSync(join(repo(back), 's1.jsonl'))).toBe(false)
    expect(readFileSync(join(repo(remote), 's1.jsonl'), 'utf8')).toContain(`"cwd":"${remote}"`) // 留在原处
  })

  // ★★ B5.1 的**反面**:命令历史(`~/.claude/history.jsonl`)在跨机器切引擎时一个字节都不许动。
  //
  //    正面(真的改)在这个引擎表下**够不到** —— `nextDir` 只在进/出远程那两支里被赋值,那两支
  //    必然有一端不在本机 ⇒ `crossMachine` 恒 true。所以这里能钉的就是这条反面,而它恰好是那个
  //    真正会伤到人的方向:宿主的 history 记的是**在宿主上敲过的命令**,VM 里的 CLI 有它自己的
  //    一份;把宿主这份改成 VM 里的路径,等于把一段真实发生过的记录改成一句假话。
  //    正面由 `transcript-migrate.test.ts` 直接测 `fixHistoryProject`(11 例,真文件、零 mock)。
  it('★★ 跨机器切引擎:命令历史里那些指向旧目录的行**一个字节没动**', async () => {
    seedManaged()
    const from = managedDir()
    seedSessions(from)
    const histPath = join(home, '.claude', 'history.jsonl')
    const raw =
      `${JSON.stringify({ display: '你好', project: from, sessionId: 's-1' })}\n` +
      `${JSON.stringify({ display: '第二问', project: from, sessionId: 's-1' })}\n`
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(histPath, raw, 'utf8')

    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT, { confirmMigration: true })
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM')) // 绑定和目录真的换了
    expect(r.historyFixed).toBeUndefined() // 账单上也没假装改了
    expect(readFileSync(histPath, 'utf8')).toBe(raw) // ← 逐字节
  })

  // 必失败的操作不该先摆一张账单让人点头 —— 点完还是失败。B5 之后 opened 去远程不再必失败,
  // 所以这条改用**唯一双向都拒**的 general(日常工作台就是 mac 上的 ~/Selena)。
  it('被拒的绑定(日常工作台切远程)在问都不问的阶段就返回原因', async () => {
    const gen = join(home, 'Selena')
    mkdirSync(gen, { recursive: true })
    seedRegistry([{ id: 'general', name: '日常工作台', kind: 'general', dir: gen }], 'general')
    seedSessions(gen) // 有一堆历史 —— 照样不该问
    const m = await loadModule()
    const r = await m.setProjectHarness('general', 'colima', VM_ROOT)
    expect(r.needsConfirm).toBeUndefined()
    expect(r.reason).toContain('Selena')
  })
})

describe('远程 harness 的项目:dir 是执行节点上的路径(H4h)', () => {
  // 站位于 VM 内部的绝对路径:测试里刻意**不创建**它,来模拟「这条路径只在执行节点上存在」。
  // 放在 base 下(而不是写死 /home/vmuser)是为了不依赖宿主 FS 上碰巧有没有这个目录。
  let REMOTE = ''
  beforeEach(() => {
    REMOTE = join(base, 'only-inside-the-vm', 'selena-node', 'work')
  })

  it('★★ 绑在远程 harness 上 → dirForProject 原样返回,不因为 mac 上不存在而判 null', async () => {
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pR', name: 'vm', kind: 'opened', dir: REMOTE, harnessId: 'colima' }
      ],
      'pR'
    )
    const m = await loadModule()
    // 这一条就是「H4g 承载验通了、却从 app 里一句话都发不进 colima」的根因:
    // 老逻辑走 existsSync → null → runTurn 的 FAIL CLOSED 把每句话都拒掉。
    expect(existsSync(REMOTE)).toBe(false)
    expect(m.dirForProject('pR')).toBe(REMOTE)
    expect(m.currentProjectDir()).toBe(REMOTE)
  })

  it('★ 而且不在 mac 上凭空造出这个目录(造了 = 那份路径又落回宿主 FS)', async () => {
    seedRegistry(
      [{ id: 'pR', name: 'vm', kind: 'opened', dir: REMOTE, harnessId: 'colima' }],
      'pR'
    )
    const m = await loadModule()
    m.dirForProject('pR')
    expect(existsSync(REMOTE)).toBe(false)
  })

  it('同一个目录、绑的是 local(或没绑)→ 照旧走 existsSync 判 null', async () => {
    seedRegistry(
      [
        { id: 'pL', name: 'l', kind: 'opened', dir: REMOTE },
        { id: 'pX', name: 'x', kind: 'opened', dir: REMOTE, harnessId: 'local' }
      ],
      'pL'
    )
    const m = await loadModule()
    expect(m.dirForProject('pL')).toBeNull()
    expect(m.dirForProject('pX')).toBeNull()
  })

  it('未知 harnessId 按本机语义判(安全网:不把一个真本机路径当远端字符串放过去)', async () => {
    seedRegistry([{ id: 'pQ', name: 'q', kind: 'opened', dir: REMOTE, harnessId: 'no-such-harness' }], 'pQ')
    const m = await loadModule()
    expect(m.dirForProject('pQ')).toBeNull()
  })
})

describe('addRemoteProject(H4h)', () => {
  // 同上:VM 侧路径,测试里不创建。
  let repo = ''
  beforeEach(() => {
    repo = join(base, 'only-inside-the-vm', 'repo')
    seedRegistry([{ id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') }], 'general')
  })

  it('登记一个远端路径:不 realpath、不 mkdir、不切当前项目', async () => {
    const m = await loadModule()
    const p = m.addRemoteProject(repo, 'colima')
    expect(p).toMatchObject({ kind: 'opened', dir: repo, harnessId: 'colima', name: 'repo' })
    expect(existsSync(repo)).toBe(false) // 宿主上没造
    expect(m.listProjects().currentProjectId).toBe('general') // 没切过去
    const again = await loadModule() // 落盘了
    expect(again.harnessForProject(p!.id)).toBe('colima')
  })

  it('同一台 harness 上同一个路径复用,不重复建', async () => {
    const m = await loadModule()
    const a = m.addRemoteProject(repo, 'colima')
    const b = m.addRemoteProject(`  ${repo}  `, 'colima')
    expect(b!.id).toBe(a!.id)
    expect(m.listProjects().projects.length).toBe(2)
  })

  it('★ 拒:相对路径 / 空路径 / 非远程 harness', async () => {
    const m = await loadModule()
    expect(m.addRemoteProject('repo', 'colima')).toBeNull() // 执行节点上没有"相对谁"
    expect(m.addRemoteProject('   ', 'colima')).toBeNull()
    expect(m.addRemoteProject(repo, 'local')).toBeNull() // 本机走这条 = 坏数据
    expect(m.addRemoteProject(repo, 'no-such')).toBeNull()
    expect(m.listProjects().projects.length).toBe(1)
  })

  it('给了名字就用它(截到 40 字),没给用 basename', async () => {
    const m = await loadModule()
    expect(m.addRemoteProject(join(repo, 'a'), 'colima', '  VM 上的活  ')!.name).toBe('VM 上的活')
    expect(m.addRemoteProject(join(repo, 'b'), 'colima', 'x'.repeat(60))!.name.length).toBe(40)
    expect(m.addRemoteProject(join(repo, 'c'), 'colima', '   ')!.name).toBe('c')
  })
})

// ── 切引擎时**真搬项目文件**(B5a / 方案 §5.2)───────────────────────────────────────
//
// 会话记录那笔账在上面那组;这一组只管**项目文件**那笔:账单里的数字从哪来、什么时候拒、真搬时
// 递给搬运通道的参数对不对、搬完源目录留在哪。tar 本身不在这里验(那半在 tree-migrate.test.ts 和
// 真 VM 上),`deps` 是注入的两个 spy —— 这一层要证的是**编排**,不是传输。
//
// 四条界线:
//   1. **两笔账分开报**。项目文件搬不动 ≠ 会话搬不动,账单里 `tree` 和会话那几个字段互不冒充。
//   2. `moveFiles` 默认 false。人只点了「就这样切」的时候,一个文件都不许动 —— 这条纪律在
//      `wantMove` 那一行上,而它默认关。
//   3. **先落绑定、再搬文件**。搬失败时绑定必须已经改了(`movedTo` 有 + `filesMoved.ok` false),
//      否则东西落在一个没人指向的目录里,而且再切一次也搬不回来(旧路径已无从得知)。
//   4. 源目录**默认不删**,但要把它留在哪说出来(`sourceLeftAt`)—— 跨机器的 tar 是复制,
//      「搬完了」不等于「老地方空了」。
//
// 变异验证(逐个改 projects.ts 一行 → 跑本文件 → 精确还原,五个都真的变红):
//   E `const wantMove = opts?.moveFiles === true && …` 改成 `!== false` → 「默认不搬」红
//   F `if (tree?.bindOnlyBreaks && !wantMove)` 改成 `if (false)`        → 「搬不动就拒」红
//   G surveyTree 的 `else if (!dst.empty)` 改成 `else if (false)`       → 「目标非空不往里盖」红
//   H surveyTree 的 `else if (a.clash)` 改成 `else if (false)`          → 「位置被别的项目占着」红
//   I 搬完那段 `if (r.ok && (…))` 里的 `r.ok &&` 去掉                   → 「搬失败不留删除按钮」红
describe('切引擎时真搬项目文件(B5a)', () => {
  const VM_ROOT = '/vm-only/selena-node/work'

  /** 远端那台的假文件系统:路径 → 这棵树的账。没登记的路径 = 不存在的空目录。 */
  let remoteTrees: Record<string, Partial<import('./tree-migrate').TreeStat>> = {}
  /** 每次 statRemote / moveRemote 的实参(断言「递过去的参数对不对」)。 */
  let statCalls: Array<{ id: string; dir: string; exclude: readonly string[] }> = []
  let moveCalls: Array<{ id: string; o: Record<string, unknown> }> = []
  /** 下一次 moveRemote 的结果(默认成功搬了 7 个文件)。 */
  let moveResult: { ok: boolean; files: number; bytes: number; error?: string } = { ok: true, files: 7, bytes: 700 }
  /** statRemote 回 null = 「那台机器此刻问不出来」。 */
  let statBlind = false

  const st = (over: Partial<import('./tree-migrate').TreeStat>): import('./tree-migrate').TreeStat => ({
    exists: true,
    empty: false,
    files: 0,
    bytes: 0,
    exFiles: 0,
    exBytes: 0,
    exDirs: [],
    links: 0,
    truncated: false,
    ...over
  })

  const deps = (): import('./projects').TreeMoveDeps => ({
    statRemote: async (id, dir, exclude) => {
      statCalls.push({ id, dir, exclude })
      if (statBlind) return null
      const hit = remoteTrees[dir]
      return hit ? st(hit) : st({ exists: false, empty: true })
    },
    moveRemote: async (id, o) => {
      moveCalls.push({ id, o: { ...o } })
      return moveResult
    }
  })

  beforeEach(() => {
    remoteTrees = {}
    statCalls = []
    moveCalls = []
    moveResult = { ok: true, files: 7, bytes: 700 }
    statBlind = false
  })

  /** 盘上那条记录 —— 「绑定到底落了没」只有从 projects.json 读才算证明。 */
  const onDiskRow = (id: string): { dir?: string; harnessId?: string } =>
    JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8')).projects.find((p: { id: string }) => p.id === id)

  /** 一个本机 opened 项目,目录里真有文件(账单上那些数字得有来源)。 */
  const seedOpened = (files: Record<string, string> = { 'a.txt': 'aaa' }): string => {
    const dir = join(base, 'A')
    mkdirSync(dir, { recursive: true })
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true })
      writeFileSync(join(dir, rel), body, 'utf8')
    }
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir }
      ],
      'pA'
    )
    return dir
  }

  it('★★ 账单里的项目文件那笔:数字来自源那边,排除的分开算,方向是 in', async () => {
    seedOpened({ 'a.txt': 'aaa', 'src/b.ts': 'bb', 'node_modules/x.js': '0123456789' })
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { deps: deps() })

    expect(r.projects).toBeNull() // 第一次只回账单
    expect(r.needsConfirm?.tree).toMatchObject({
      direction: 'in',
      from: join(base, 'A'),
      to: join(VM_ROOT, 'A'),
      files: 2,
      bytes: 5,
      exFiles: 1,
      exBytes: 10,
      exDirs: ['node_modules']
    })
    expect(r.needsConfirm?.tree?.exclude).toContain('node_modules')
    expect(r.needsConfirm?.tree?.blocked).toBeUndefined()
    // 目标那边**不带排除规则**问(带了会把一个只剩 node_modules 的目录说成空的)
    expect(statCalls).toEqual([{ id: 'colima', dir: join(VM_ROOT, 'A'), exclude: [] }])
    expect(moveCalls).toEqual([]) // 一个字节都没动
  })

  // ★ 这条钉的是 `wantMove` 那一行的**默认值**,所以现场必须是「本来搬得动」:managed 项目 +
  //   目标空(既不 blocked、也不 bindOnlyBreaks)。拿一个 blocked 的现场来测这条是自欺 ——
  //   那时 wantMove 恒 false,默认值改成 true 也照样绿。
  it('★★ moveFiles 默认 false:搬得动也不搬 —— 点「就这样切」只换绑定', async () => {
    const own = join(userData, 'projects', 'pM')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'a.txt'), 'aaa', 'utf8')
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: own }
      ],
      'pM'
    )
    const m = await loadModule()
    const ask = await m.setProjectHarness('pM', 'colima', VM_ROOT, { deps: deps() })
    expect(ask.needsConfirm?.tree).toMatchObject({ direction: 'in', files: 1 })
    expect(ask.needsConfirm?.tree?.blocked).toBeUndefined() // 本来搬得动
    expect(ask.needsConfirm?.tree?.bindOnlyBreaks).toBeUndefined()

    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT, { confirmMigration: true, deps: deps() })
    expect(r.projects).not.toBeNull()
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM'))
    expect(r.filesMoved).toBeUndefined() // 没点「搬过去」⇒ 一个文件都没动
    expect(r.sourceLeftAt).toBeUndefined()
    expect(moveCalls).toEqual([])
    expect(existsSync(join(own, 'a.txt'))).toBe(true) // 源一个字节没动
  })

  it('★★ moveFiles:true → 真调搬运通道,方向/两端路径/排除规则都递对', async () => {
    seedOpened({ 'a.txt': 'aaa' })
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { confirmMigration: true, moveFiles: true, deps: deps() })

    expect(moveCalls).toHaveLength(1)
    expect(moveCalls[0].id).toBe('colima')
    expect(moveCalls[0].o).toMatchObject({
      direction: 'in',
      localPath: join(base, 'A'), // 本机那一端
      remotePath: join(VM_ROOT, 'A') // 那台机器上那一端
    })
    expect(moveCalls[0].o.exclude).toContain('node_modules')
    expect(r.filesMoved).toEqual({ ok: true, files: 7, bytes: 700 }) // 数字来自通道自己重新数的
    // 跨机器是**复制**:源一定还在,而且要说出来留在哪
    expect(r.sourceLeftAt).toBe(join(base, 'A'))
    expect(m.harnessForProject('pA')).toBe('colima')
  })

  it('★★ 搬失败 → 绑定**已经改了**(先落绑定的后果原样报出来),而且不留那颗删源按钮', async () => {
    seedOpened()
    moveResult = { ok: false, files: 0, bytes: 0, error: '远端磁盘满了' }
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { confirmMigration: true, moveFiles: true, deps: deps() })
    expect(r.projects).not.toBeNull()
    expect(r.movedTo).toBe(join(VM_ROOT, 'A')) // 绑定落了 —— 这是刻意的顺序
    expect(r.filesMoved).toMatchObject({ ok: false, error: '远端磁盘满了' })
    expect(r.sourceLeftAt).toBeUndefined() // 没搬成 ⇒ 「删掉源目录」这颗按钮绝不能出现
    expect(onDiskRow('pA').dir).toBe(join(VM_ROOT, 'A'))
  })

  it('★ 目标目录里已经有东西 → blocked(我不会往里面盖),而且那条路径写在话里', async () => {
    seedOpened()
    remoteTrees[join(VM_ROOT, 'A')] = { exists: true, empty: false, files: 12 }
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { deps: deps() })
    expect(r.needsConfirm?.tree?.blocked).toContain(join(VM_ROOT, 'A'))
    expect(r.needsConfirm?.tree?.blocked).toMatch(/已经有东西/)
  })

  it('★ 那个位置已经登记给别的项目 → blocked,并说出是哪个项目', async () => {
    const dir = seedOpened()
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir },
        { id: 'pOther', name: '占着的那个', kind: 'opened', dir: join(VM_ROOT, 'A'), harnessId: 'colima' }
      ],
      'pA'
    )
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { deps: deps() })
    expect(r.needsConfirm?.tree?.blocked).toContain('占着的那个')
  })

  it('★ 那台机器此刻问不出来 → blocked 说清是问不出来,而不是当成空目录就搬', async () => {
    seedOpened()
    statBlind = true
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { deps: deps() })
    expect(r.needsConfirm?.tree?.blocked).toMatch(/问不出/)
    expect(r.needsConfirm?.tree?.blocked).toContain(join(VM_ROOT, 'A'))
  })

  it('★ blocked 时即便点了「搬过去」也不搬,而且 opened 去远程一律拒(会指着空目录)', async () => {
    seedOpened()
    statBlind = true
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, {
      confirmMigration: true,
      moveFiles: true,
      deps: deps()
    })
    expect(r.projects).toBeNull()
    expect(r.reason).toMatch(/搬不了/)
    expect(moveCalls).toEqual([])
    expect(m.harnessForProject('pA')).toBe('local') // 绑定一个字节没动
  })

  // ── 2026-08-25 那句「只换了绑定,文件没动」没有下文的钉子 ─────────────────────
  //
  // 这两条钉的是同一件事:**换了目录却一个文件都没搬时,原因必须跟着结果回来**。原来原因只活
  // 在 `needsConfirm.tree.blocked` 里,而源目录空/不存在时账单压根不弹(`treeHasContent` 为假
  // ⇒ 一次调用直通到底)—— 于是界面上只剩那半句话,人无从判断下一步该干什么。
  //
  // 变异验证:删掉 `bindOnly` 那一段(或把它从返回值里摘掉)两条都红。
  it('★★ 源目录根本不存在:账单不弹、一次直通,但结果带 bindOnly 说明「没东西可搬」', async () => {
    const own = join(userData, 'projects', 'pM') // ← 刻意**不创建**
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: own }
      ],
      'pM'
    )
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT, { deps: deps() })

    // ① 没弹账单 —— 这正是那条原因当年到不了人眼前的机制,先把它钉死
    expect(r.needsConfirm).toBeUndefined()
    expect(r.projects).not.toBeNull()
    expect(r.movedTo).toBe(join(VM_ROOT, 'pM'))
    expect(r.filesMoved).toBeUndefined()
    // ② 原因跟着结果回来了,而且**点名那条不存在的路径**(人判断「对不对」的唯一依据)
    expect(r.bindOnly).toContain(own)
    expect(r.bindOnly).toMatch(/不存在/)
    expect(moveCalls).toEqual([])
  })

  it('★ 空目录和"不存在"分开说 —— 对人不是同一件事', async () => {
    const own = join(userData, 'projects', 'pM')
    mkdirSync(own, { recursive: true }) // 这次它**在**,只是空的
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: own }
      ],
      'pM'
    )
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'colima', VM_ROOT, { deps: deps() })
    expect(r.bindOnly).toMatch(/是空的/)
    expect(r.bindOnly).not.toMatch(/不存在/)
  })

  it('★ blocked 的原因现在也跟着结果回来(原来只活在账单里)', async () => {
    seedOpened({ 'a.txt': 'aaa' })
    remoteTrees[join(VM_ROOT, 'A')] = { exists: true, empty: false, files: 12 } // 目标非空 ⇒ blocked
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { confirmMigration: true, deps: deps() })
    expect(r.projects).not.toBeNull()
    expect(r.filesMoved).toBeUndefined()
    expect(r.bindOnly).toMatch(/已经有东西/)
    expect(r.bindOnly).toContain(join(VM_ROOT, 'A'))
  })

  it('★★ 从远端搬回本机(方向 out):账单来自远端,两端路径对调,搬完源在**那台机器上**', async () => {
    const vmDir = join(VM_ROOT, 'repo')
    remoteTrees[vmDir] = { files: 9, bytes: 900, exFiles: 2, exBytes: 20, exDirs: ['dist'] }
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pR', name: 'vm', kind: 'opened', dir: vmDir, harnessId: 'colima' }
      ],
      'pR'
    )
    const dest = join(base, 'landing')
    const m = await loadModule()

    const ask = await m.setProjectHarness('pR', 'local', null, { localDest: dest, deps: deps() })
    expect(ask.needsConfirm?.tree).toMatchObject({
      direction: 'out',
      from: vmDir,
      to: join(dest, 'repo'),
      files: 9,
      exDirs: ['dist']
    })

    const done = await m.setProjectHarness('pR', 'local', null, {
      localDest: dest,
      confirmMigration: true,
      moveFiles: true,
      deps: deps()
    })
    expect(moveCalls).toHaveLength(1)
    expect(moveCalls[0].o).toMatchObject({ direction: 'out', localPath: join(dest, 'repo'), remotePath: vmDir })
    expect(done.filesMoved?.ok).toBe(true)
    // 方向 out:源在**远端**,tar 是复制 ⇒ 一定还在,而且删它要走 ssh(路径是 VM 上那条)
    expect(done.sourceLeftAt).toBe(vmDir)
    expect(m.harnessForProject('pR')).toBe('local')
  })

  it('★ 同机换目录(managed 切回本机)→ direction 是 local,不碰远程通道', async () => {
    const vmDir = join(VM_ROOT, 'pM')
    remoteTrees[vmDir] = { files: 1, bytes: 1 }
    seedRegistry(
      [
        { id: 'general', name: '日常工作台', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pM', name: 'M', kind: 'managed', dir: vmDir, harnessId: 'colima' }
      ],
      'pM'
    )
    const m = await loadModule()
    const r = await m.setProjectHarness('pM', 'local', null, { deps: deps() })
    // 源在远端 ⇒ 方向仍是 out(managed 的落点是 userData 下面,不需要 localDest)
    expect(r.needsConfirm?.tree).toMatchObject({ direction: 'out', to: join(userData, 'projects', 'pM') })
  })

  it('没给 deps ⇒ 这次搬不了,账单里明说「只能换绑定」(不静默把它当成能搬)', async () => {
    seedOpened()
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, {})
    expect(r.needsConfirm?.tree?.blocked).toMatch(/搬运通道/)
    expect(r.needsConfirm?.tree?.files).toBe(1) // 源那边照样数得出来(本机不需要通道)
  })

  it('自定义 exclude 会被洗一遍:`.git` 剔掉、带斜杠的不认', async () => {
    seedOpened({ 'a.txt': 'a', '.git/HEAD': 'ref' })
    const m = await loadModule()
    const r = await m.setProjectHarness('pA', 'colima', VM_ROOT, { exclude: ['.git', 'src/**', 'dist'], deps: deps() })
    expect(r.needsConfirm?.tree?.exclude).toEqual(['dist'])
    expect(r.needsConfirm?.tree?.files).toBe(2) // .git/HEAD 照样在搬运清单里
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// B9:两台远程引擎上有**同名绝对路径**时,别把命令/文件派到错的机器
// ─────────────────────────────────────────────────────────────────────────────
//
// 由来(2026-08-29 真机):两台 colima VM 用同一套镜像、同一个用户名,
// `/home/x/selena-node/work/app` 在两台上都存在也都开成了项目。原来的实现按
// `p.dir.length > best.dir.length` 严格不等挑最长,长度相等时静默保留**先注册的那台** ——
// 于是 B 项目的 `run.start` 跑到了 A 那台 VM 上(⑥ 号探针撞 EADDRINUSE 才发现)。
//
// 这一组钉三件事:① 给了引擎提示就精确;② 没给且撞了就**不猜**;③ 单引擎时行为一字不变。
describe('B9:同名路径落在两台远程引擎上', () => {
  const SAME = '/home/dev/work/app'
  /** 两台**远程**引擎上各一个同名项目。`colima` 是种子表里的真远程,`ds-fake` 由顶上的 mock 造。 */
  const twoEngines = async (): Promise<typeof import('./projects')> => {
    seedRegistry(
      [
        { id: 'general', name: '日常', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: SAME, harnessId: 'colima' },
        { id: 'pB', name: 'B', kind: 'opened', dir: SAME, harnessId: DS }
      ],
      'general'
    )
    return loadModule()
  }

  it('★ 给了引擎提示 ⇒ 各回各的(这是 run-ipc 那条路的修法:手上有 projectId 就别猜)', async () => {
    const m = await twoEngines()
    expect(m.remoteHarnessForPath(SAME, 'colima')).toBe('colima')
    expect(m.remoteHarnessForPath(SAME, DS)).toBe(DS)
    expect(m.remoteTargetForPath(`${SAME}/src/a.ts`, DS)).toEqual({ harnessId: DS, root: SAME })
  })

  it('★ 没给提示 ⇒ 回 null(不猜)—— 猜错的代价是把文件写到另一台机器上', async () => {
    const m = await twoEngines()
    expect(m.remoteHarnessForPath(SAME)).toBeNull()
    expect(m.remoteTargetForPath(`${SAME}/src/a.ts`)).toBeNull()
  })

  it('★ 但**闸**不能因此放行:isRemoteProjectPath 照样 true', async () => {
    const m = await twoEngines()
    // terminal.ts 拿它判「这条远程路径不许在本机 pty 里跑」。分不清是哪台 ≠ 那就不是远程。
    expect(m.isRemoteProjectPath(SAME)).toBe(true)
    expect(m.isRemoteProjectPath(`${SAME}/src`)).toBe(true)
  })

  it('提示指向一台**没有**这个路径的引擎 ⇒ null,不回落到另一台', async () => {
    const m = await twoEngines()
    expect(m.remoteHarnessForPath(SAME, 'no-such-engine')).toBeNull()
  })

  it('回归:只有一台引擎时,不给提示照样认得出来(绝大多数人的现状)', async () => {
    seedRegistry(
      [
        { id: 'general', name: '日常', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: SAME, harnessId: 'colima' }
      ],
      'general'
    )
    const m = await loadModule()
    expect(m.remoteHarnessForPath(SAME)).toBe('colima')
    expect(m.remoteTargetForPath(`${SAME}/src/a.ts`)).toEqual({ harnessId: 'colima', root: SAME })
    expect(m.isRemoteProjectPath(SAME)).toBe(true)
  })

  it('回归:嵌套项目仍取**最长**那条 —— 同一台引擎上不算歧义', async () => {
    seedRegistry(
      [
        { id: 'general', name: '日常', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: SAME, harnessId: 'colima' },
        { id: 'pSub', name: 'sub', kind: 'opened', dir: `${SAME}/sub`, harnessId: 'colima' }
      ],
      'general'
    )
    const m = await loadModule()
    expect(m.remoteTargetForPath(`${SAME}/sub/x.ts`)).toEqual({ harnessId: 'colima', root: `${SAME}/sub` })
  })

  it('回归:本机项目的路径不该被当成远程(前缀相同也不算)', async () => {
    seedRegistry(
      [
        { id: 'general', name: '日常', kind: 'general', dir: join(home, 'Selena') },
        { id: 'pA', name: 'A', kind: 'opened', dir: SAME, harnessId: 'colima' }
      ],
      'general'
    )
    const m = await loadModule()
    // `/home/dev/work/app-old` 只是名字前缀相同,不是这个项目里的路径。
    expect(m.remoteHarnessForPath(`${SAME}-old/x`)).toBeNull()
    expect(m.isRemoteProjectPath(`${SAME}-old/x`)).toBe(false)
  })
})

// ── 同一台 VM 上的两条引擎记录:机器是一台,记录是两条 ─────────────────────────────

describe('同一台 VM 上换引擎 / 同机的两条记录', () => {
  const DIR = '/home/dev/work/app'
  const row = (id: string): { dir?: string; harnessId?: string; originDir?: string } =>
    JSON.parse(readFileSync(join(userData, 'projects.json'), 'utf8')).projects.find((p: { id: string }) => p.id === id)

  /** 种子表里的 `colima` 同机再登记一条 Codex(`cx-vm`),另有一台真不同的 VM(`vm-two`)。 */
  const boot = async (projects: unknown[]): Promise<typeof import('./projects')> => {
    seedRegistry([{ id: 'general', name: '日常', kind: 'general', dir: join(home, 'Selena') }, ...projects], 'general')
    const m = await loadModule()
    const hs = await import('./harness-store')
    const t = hs.harnessRecord('colima')!.transport!
    for (const h of [
      { id: 'cx-vm', name: 'VM 上的 Codex', runtime: 'codex', location: 'remote', transport: { ...t } },
      { id: 'vm-two', name: '另一台 VM', runtime: 'claude-code', location: 'remote', transport: { kind: 'colima', profile: 'two', localPort: 60124 } }
    ]) {
      if (hs.harnessRecord(h.id)) continue
      const r = hs.createHarness(h)
      if (!r.ok) throw new Error(r.error)
    }
    return m
  }
  const app = { id: 'pA', name: 'A', kind: 'opened', dir: DIR, harnessId: 'colima', originDir: '/mac/app' }

  it('★★ 换到同机的另一条:一次就成,不要沙箱根、没有账单,目录和本机原址都不动,落了盘', async () => {
    const m = await boot([app])
    const statRemote = vi.fn()
    const r = await m.setProjectHarness('pA', 'cx-vm', null, { deps: { statRemote, moveRemote: vi.fn() } })
    expect(r.projects).toBeTruthy()
    expect(r.needsConfirm).toBeUndefined()
    expect(r.movedTo).toBeUndefined()
    expect(statRemote).not.toHaveBeenCalled()
    expect(m.harnessForProject('pA')).toBe('cx-vm')
    expect(row('pA')).toMatchObject({ dir: DIR, originDir: '/mac/app', harnessId: 'cx-vm' })
    // 换回来也一样。
    expect((await m.setProjectHarness('pA', 'colima', null)).projects).toBeTruthy()
    expect(row('pA')).toMatchObject({ dir: DIR, originDir: '/mac/app', harnessId: 'colima' })
  })

  it('★ 真的是两台 VM:照旧拒,绑定不动', async () => {
    const m = await boot([app])
    const r = await m.setProjectHarness('pA', 'vm-two', '/home/dev/work', { confirmMigration: true })
    expect(r.projects).toBeNull()
    expect(r.reason).toBeTruthy()
    expect(m.harnessForProject('pA')).toBe('colima')
  })

  it('★ 用同机的另一条记录再添加同一个目录:复用那条,不新建、也不改它绑的引擎', async () => {
    const m = await boot([app])
    expect(m.addRemoteProject(DIR, 'cx-vm')?.id).toBe('pA')
    expect(m.harnessForProject('pA')).toBe('colima')
    // 另一台机器上的同名目录是另一棵树。
    expect(m.addRemoteProject(DIR, 'vm-two')?.id).not.toBe('pA')
  })

  it('★ 同机两条记录各有一个项目指着同一个目录:不给提示也反查得到;给了提示回的是提示的那条', async () => {
    const m = await boot([app, { id: 'pB', name: 'B', kind: 'opened', dir: DIR, harnessId: 'cx-vm' }])
    expect(m.remoteTargetForPath(`${DIR}/src/a.ts`)).toEqual({ harnessId: 'colima', root: DIR })
    expect(m.remoteTargetForPath(`${DIR}/src/a.ts`, 'cx-vm')).toEqual({ harnessId: 'cx-vm', root: DIR })
  })

  it('★ 目录登记在同机的另一条记录下,拿自己这条去问也认得出来', async () => {
    const m = await boot([app])
    expect(m.remoteTargetForPath(`${DIR}/a.ts`, 'cx-vm')).toEqual({ harnessId: 'cx-vm', root: DIR })
    expect(m.remoteTargetForPath(`${DIR}/a.ts`, 'vm-two')).toBeNull()
  })

  it('★ 两台真不同的 VM 上同名目录:不给提示照旧回 null', async () => {
    const m = await boot([app, { id: 'pB', name: 'B', kind: 'opened', dir: DIR, harnessId: 'cx-vm' }, { id: 'pC', name: 'C', kind: 'opened', dir: DIR, harnessId: 'vm-two' }])
    expect(m.remoteTargetForPath(`${DIR}/a.ts`)).toBeNull()
    expect(m.isRemoteProjectPath(`${DIR}/a.ts`)).toBe(true)
    expect(m.remoteTargetForPath(`${DIR}/a.ts`, 'vm-two')).toEqual({ harnessId: 'vm-two', root: DIR })
  })

  it('★ 本机项目搬去 VM,落点被同机另一条记录的项目占着 → 说出是谁占的', async () => {
    const dir = join(base, 'A')
    mkdirSync(dir)
    writeFileSync(join(dir, 'a.txt'), 'aaa')
    const m = await boot([
      { id: 'pL', name: '本机的', kind: 'opened', dir },
      { id: 'pB', name: '占着的那个', kind: 'opened', dir: '/vm/work/A', harnessId: 'cx-vm' }
    ])
    const stat = { exists: false, empty: true, files: 0, bytes: 0, exFiles: 0, exBytes: 0, exDirs: [], links: 0, truncated: false }
    const r = await m.setProjectHarness('pL', 'colima', '/vm/work', { deps: { statRemote: async () => stat, moveRemote: vi.fn() } })
    expect(r.needsConfirm?.tree?.blocked).toContain('占着的那个')
  })
})

// ── createProjectInFolder:本机新建项目卡「存放目录」分支 ─────────────────────────

describe('createProjectInFolder', () => {
  it('建在人挑的目录下面(kind: opened,dir = parent/name),并切成当前项目', async () => {
    const parent = join(base, 'code')
    mkdirSync(parent, { recursive: true })
    const m = await loadModule()
    const p = m.createProjectInFolder(parent, '我的项目')
    // `parent` 是 mkdtempSync 的原始路径;createProjectInFolder 内部对目录做了 realpath(见
    // projects.ts 文件头的「authorized dirs + realpath guard」),macOS 上 /var → /private/var
    // 是符号链接,这里也要 realpath 一下再比较,否则在真机上必挂。
    expect(p).toMatchObject({ kind: 'opened', name: '我的项目', dir: join(realpathSync(parent), '我的项目') })
    expect(existsSync(p.dir)).toBe(true)
    expect(m.listProjects().currentProjectId).toBe(p.id)
  })

  it('同一个目录再建一次 → 复用已登记的那条,不重复建、不重复切', async () => {
    const parent = join(base, 'code')
    mkdirSync(parent, { recursive: true })
    const m = await loadModule()
    const first = m.createProjectInFolder(parent, 'x')
    const second = m.createProjectInFolder(parent, 'x')
    expect(second.id).toBe(first.id)
    expect(m.listProjects().projects.filter((pr) => pr.dir === first.dir)).toHaveLength(1)
  })

  it('★ 名字不合法(空 / . / .. / 带 /)→ 抛,不建目录、不登记', async () => {
    const parent = join(base, 'code')
    mkdirSync(parent, { recursive: true })
    const m = await loadModule()
    for (const bad of ['', '   ', '.', '..', 'a/b']) {
      expect(() => m.createProjectInFolder(parent, bad)).toThrow()
    }
    expect(m.listProjects().projects.some((pr) => pr.dir.startsWith(parent) && pr.dir !== parent)).toBe(false)
  })

  it('父目录不存在(对话框关掉之后被人删了)→ 抛,不是静默造出一个', async () => {
    const m = await loadModule()
    expect(() => m.createProjectInFolder(join(base, 'gone'), 'x')).toThrow()
  })
})

// ── 0-10:新项目落默认引擎(12-22 拍板)────────────────────────────────────────────

describe('新项目绑哪台引擎(0-10)', () => {
  /**
   * 种一份引擎表:本机 Codex、本机 Cursor(未实现)、远程 Claude Code。`def` = 谁标了默认。
   *
   * ⚠️ 必须 async + 清缓存:文件顶上的 vi.mock 用 importOriginal 拿真模块,`vi.resetModules()` 换不掉
   *    那份真模块 —— 它的内存缓存会从前面的用例(空 userData 长出来的种子表,没有 cx)一路带过来,
   *    单跑这一条绿、整份跑红;更糟的是期望 undefined 的那几条会因为「表里根本没有」而假绿。
   */
  async function seedHarnesses(def?: 'cx' | 'cur' | 'local' | 'vm'): Promise<void> {
    const rows = [
      { id: 'local', name: '本机', runtime: 'claude-code', location: 'local', ...(def === 'local' ? { isDefault: true } : {}) },
      { id: 'cx', name: 'Codex', runtime: 'codex', location: 'local', ...(def === 'cx' ? { isDefault: true } : {}) },
      { id: 'cur', name: 'Grok Build', runtime: 'cursor', location: 'local', ...(def === 'cur' ? { isDefault: true } : {}) },
      // 远程的 Claude Code(已实现的 runtime)—— 光靠 mock 的 DS(deepseek 未实现)钉不住 location 那道闸。
      {
        id: 'vm',
        name: 'colima',
        runtime: 'claude-code',
        location: 'remote',
        transport: { kind: 'colima', profile: 'default', localPort: 8790 },
        ...(def === 'vm' ? { isDefault: true } : {})
      }
    ]
    writeFileSync(join(userData, 'harnesses.json'), JSON.stringify({ harnesses: rows }), 'utf8')
    ;(await import('./harness-store')).__resetHarnessStoreForTest()
  }

  it('默认是本机 Codex → 新建的(managed / 存放目录 / 克隆登记)都写上 cx', async () => {
    await seedHarnesses('cx')
    const m = await loadModule()
    const parent = join(base, 'code')
    mkdirSync(parent, { recursive: true })
    const clone = join(base, 'cloned')
    mkdirSync(clone, { recursive: true })
    expect(m.createManagedProject('a').harnessId).toBe('cx')
    expect(m.createProjectInFolder(parent, 'b').harnessId).toBe('cx')
    expect(m.addFolderProject(clone)?.harnessId).toBe('cx')
    // 落了盘、harnessForProject 认它(这才是会话真正读的那一处)。
    const p = m.createManagedProject('c')
    const again = await loadModule()
    expect(again.harnessForProject(p.id)).toBe('cx')
  })

  it('★ 卡上明确选了本机 Claude → 不被默认顶掉,盘上不写 harnessId', async () => {
    await seedHarnesses('cx')
    const m = await loadModule()
    const p = m.createManagedProject('a', 'local')
    expect(p.harnessId).toBeUndefined()
    expect(m.harnessForProject(p.id)).toBe('local')
  })

  it('卡上选的优先于默认', async () => {
    await seedHarnesses('local')
    const m = await loadModule()
    expect(m.createManagedProject('a', 'cx').harnessId).toBe('cx')
  })

  it('没标默认 / 默认是本机 → 和以前一样不写(本机 Claude)', async () => {
    await seedHarnesses()
    let m = await loadModule()
    expect(m.createManagedProject('a').harnessId).toBeUndefined()
    await seedHarnesses('local')
    m = await loadModule()
    expect(m.createManagedProject('b').harnessId).toBeUndefined()
  })

  it('★ 远程节点 / 未实现的引擎 / 不认得的 id 不落到本机目录项目上', async () => {
    await seedHarnesses('cur') // Cursor 标了默认但没实现
    const m = await loadModule()
    expect(m.createManagedProject('a').harnessId).toBeUndefined()
    expect(m.createManagedProject('b', 'cur').harnessId).toBeUndefined()
    expect(m.createManagedProject('c', DS).harnessId).toBeUndefined() // 远程(mock 的假节点)
    expect(m.createManagedProject('d', 'nope').harnessId).toBeUndefined()
    expect(m.createManagedProject('e', 'vm').harnessId).toBeUndefined() // 远程(真表里的,runtime 已实现)
    await seedHarnesses('vm')
    const m2 = await loadModule()
    expect(m2.createManagedProject('f').harnessId).toBeUndefined()
  })

  it('已登记的目录再打开 / 再建 → 复用原记录,引擎不动', async () => {
    await seedHarnesses()
    const parent = join(base, 'code')
    mkdirSync(parent, { recursive: true })
    let m = await loadModule()
    const first = m.createProjectInFolder(parent, 'x')
    expect(first.harnessId).toBeUndefined()
    await seedHarnesses('cx')
    m = await loadModule()
    const second = m.createProjectInFolder(parent, 'x', 'cx')
    expect(second.id).toBe(first.id)
    expect(second.harnessId).toBeUndefined()
  })
})

describe('onProjectTabs', () => {
  it('标签条报上来 = null,切到认识的项目 = 它的 id;不认识的不发', async () => {
    const m = await loadModule()
    const p = m.createManagedProject('x')
    const seen: Array<string | null> = []
    const off = m.onProjectTabs((id) => seen.push(id))
    m.setOpenProjectIds([p.id])
    m.setCurrentProject(p.id)
    m.setCurrentProject('没有')
    expect(seen).toEqual([null, p.id])
    off()
    m.setOpenProjectIds([])
    expect(seen).toHaveLength(2)
  })
})
