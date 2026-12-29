// MCP 注册表 + 密文 + 「一个会话该注入哪些 server」。**这块之前 0 单测**(覆盖分析 §9.6 第 3 条)。
//
// 三处值得钉住的东西,每一处都是安全面而不是功能面:
//  ① `coerceSpec` 是**磁盘那份 JSON 的唯一入口**。它坏掉的后果不是"少一个 server",
//     而是一条形状不对的记录被原样喂给 SDK。所以这里连"trustTier 写了个没见过的值"
//     都要验:必须落到最严的一档,不能因为不认识就放行。
//  ② 密文只走密钥盒(secret-box),而且**只在主进程解密** —— `listServers()` 给渲染层的视图里
//     只该有"哪些名字设过",一个值都不能有。
//  ③ `buildMcpServers` 的三条合流(自己的 + 继承 CC 的 + 进程内的 selena)有明确优先级,
//     还有一条"插件用 tools.supersede 认领了的别继承"的过滤(核心自己不按名字认谁)。
//
// 加密后端在 vitest 里整块桩掉:加密= 加前缀,解密= 去前缀。
// 于是"到底有没有走加密"变成可断言的事实(磁盘上那串必须不是明文)。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'

let userData = ''
let fakeHome = ''
let encAvailable = true
let encThrows = false

vi.mock('electron', () => ({ app: { getPath: () => userData } }))

// ⚠️ 2026-09-04:加密后端从 `safeStorage` 换成了 `secret-box`(理由见那个文件的头注),桩跟着搬 ——
//    这里 mock 的**不再是 electron**。要验的事情一个字没变:密文必须真的是密文、不可用时
//    fail-closed 不落明文。真实的加解密由 secret-box.test.ts 覆盖。
vi.mock('./secret-box', () => ({
  secretBox: {
    isEncryptionAvailable: () => encAvailable,
    encryptString: (s: string) => {
      if (encThrows || !encAvailable) throw new Error('密钥盒拒绝了')
      return Buffer.from(`enc:${s}`)
    },
    decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, '')
  }
}))

vi.mock('os', async (orig) => ({
  ...(await orig<typeof import('os')>()),
  homedir: () => fakeHome
}))

vi.mock('./butler-tools', () => ({
  createButlerToolsServer: (ctx: { projectId?: string }) => ({ type: 'sdk', name: 'selena', __ctx: ctx })
}))

let learned: unknown = null
// 只桩 `learnedSkillsPlugin`(测试要控制"沉淀技能这个 plugin 在不在场"这一件事)——
// `listLearnedSkills` 走 importActual 保真实现,因为 P0.5(会话内技能白名单)的用例要靠它
// 真的从磁盘读回 `{slug, description, status}`,和 `listUserSkills` 一样不额外桩。
vi.mock('./learned-skills', async (orig) => ({
  ...(await orig<typeof import('./learned-skills')>()),
  learnedSkillsPlugin: () => learned
}))

/** 桩掉项目层覆盖表 —— 只有 ctx.projectId 命中 'p1' 时才有值。`mcp`/`skills` 两个覆盖表独立开关。 */
let projLayerMcp: Record<string, boolean> | undefined = undefined
let projLayerSkills: Record<string, boolean> | undefined = undefined
vi.mock('./projects', () => ({
  projectLayer: (id: string) =>
    id === 'p1' && (projLayerMcp || projLayerSkills) ? { mcp: projLayerMcp, skills: projLayerSkills } : undefined
}))

type Mcp = typeof import('./mcp')
async function fresh(): Promise<Mcp> {
  vi.resetModules()
  return await import('./mcp')
}

/** 一条最小可用的 stdio spec(coerceSpec 认得的形状)。 */
const stdioInput = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Trilium',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'trilium-mcp'],
  enabled: true,
  ...over
})

function writeCcConfig(servers: Record<string, unknown>): void {
  writeFileSync(join(fakeHome, '.claude.json'), JSON.stringify({ mcpServers: servers }))
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-mcp-'))
  fakeHome = mkdtempSync(join(tmpdir(), 'selena-home-'))
  encAvailable = true
  encThrows = false
  learned = null
  projLayerMcp = undefined
  projLayerSkills = undefined
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
})

describe('spec 的落盘与读回(coerceSpec 是唯一入口)', () => {
  it('加一条 stdio server,读回来形状完整', async () => {
    const M = await fresh()
    const list = M.addServer(stdioInput())
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({
      name: 'Trilium',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'trilium-mcp'],
      enabled: true,
      secretsSet: []
    })
    expect(list[0].id).toMatch(/^mcp-\d+-[0-9a-f]{8}$/)
    expect(M.listServers()).toEqual(list)
  })

  it('stdio 没有 command、或 sse 没有 url,整条丢掉(不是"存下来再说")', async () => {
    const M = await fresh()
    expect(M.addServer(stdioInput({ command: '' }))).toHaveLength(0)
    expect(M.addServer({ name: 'X', transport: 'sse' })).toHaveLength(0)
    expect(M.addServer({ transport: 'stdio', command: 'x' })).toHaveLength(0) // 没名字
    expect(M.addServer('不是对象')).toHaveLength(0)
    expect(M.listServers()).toHaveLength(0)
  })

  it('transport 写了个没见过的值 → 回退 stdio;trustTier 同理回退到最严的 ops', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ transport: 'carrier-pigeon', trustTier: 'godmode' }))
    expect(s.transport).toBe('stdio')
    expect(s.trustTier).toBe('ops')
  })

  it('enabled 只认严格的 true —— "true"/1 都是关着的', async () => {
    const M = await fresh()
    expect(M.addServer(stdioInput({ enabled: 'true' }))[0].enabled).toBe(false)
    expect(M.addServer(stdioInput({ enabled: 1 }))[1].enabled).toBe(false)
  })

  it('args / env / headers 里的非字符串被剔掉,不整条拒', async () => {
    const M = await fresh()
    const [s] = M.addServer(
      stdioInput({ args: ['a', 3, null, 'b'], env: { OK: 'v', BAD: 7 }, headers: { H: 'h', N: {} } })
    )
    expect(s.args).toEqual(['a', 'b'])
    expect(s.env).toEqual({ OK: 'v' })
    expect(s.headers).toEqual({ H: 'h' })
  })

  it('磁盘上是坏 JSON / 不是数组 → 当成空表,不抛', async () => {
    const M = await fresh()
    writeFileSync(join(userData, 'mcp.json'), '{ 这不是 json')
    expect(M.listServers()).toEqual([])
    writeFileSync(join(userData, 'mcp.json'), '{"a":1}')
    expect(M.listServers()).toEqual([])
  })

  it('数组里混进坏条目时只丢那一条,其余照读', async () => {
    const M = await fresh()
    writeFileSync(
      join(userData, 'mcp.json'),
      JSON.stringify([{ id: 'good', name: 'G', transport: 'stdio', command: 'x' }, { id: 'bad' }, 42])
    )
    expect(M.listServers().map((s) => s.id)).toEqual(['good'])
  })

  it('update 保住原来的 id;改一个不存在的 id 什么都不动', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput())
    const after = M.updateServer(s.id, stdioInput({ name: '改了名' }))
    expect(after[0].id).toBe(s.id)
    expect(after[0].name).toBe('改了名')
    expect(M.updateServer('不存在', stdioInput({ name: 'X' }))[0].name).toBe('改了名')
  })

  it('update 收到坏输入时不动原记录(而不是把它清空)', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput())
    expect(M.updateServer(s.id, { name: '', command: '' })[0].name).toBe('Trilium')
  })

  it('toggle 只翻 enabled,别的字段原样', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ enabled: false }))
    expect(M.toggleServer(s.id, true)[0].enabled).toBe(true)
    expect(M.toggleServer(s.id, 'yes')[0].enabled).toBe(false) // 非严格 true → 关
    expect(M.listServers()[0].command).toBe('npx')
  })
})

describe('密文', () => {
  it('存进去的是密文,不是明文;视图里只报"哪些名字设过"', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN', 'OTHER'] }))
    expect(M.setSecret(s.id, 'TOKEN', 'super-secret')).toBe(true)
    const raw = readFileSync(join(userData, 'mcp-secrets.json'), 'utf8')
    expect(raw).not.toContain('super-secret')
    const view = M.listServers()[0]
    expect(view.secretsSet).toEqual(['TOKEN'])
    expect(JSON.stringify(view)).not.toContain('super-secret')
  })

  it('设成空串 = 清掉,而且**不需要**安全存储可用(不然设不上也删不掉)', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN'] }))
    M.setSecret(s.id, 'TOKEN', 'v')
    encAvailable = false
    expect(M.setSecret(s.id, 'TOKEN', '')).toBe(true)
    expect(M.listServers()[0].secretsSet).toEqual([])
  })

  it('安全存储不可用 / 加密抛错 → 返回 false,不落一个明文', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN'] }))
    encAvailable = false
    expect(M.setSecret(s.id, 'TOKEN', 'v')).toBe(false)
    encAvailable = true
    encThrows = true
    expect(M.setSecret(s.id, 'TOKEN', 'v')).toBe(false)
    expect(M.listServers()[0].secretsSet).toEqual([])
  })

  it('密钥文件在却读不出来(secret-store 拒写)→ setSecret 回 false,不再谎报存上了(0-4 尾巴)', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN'] }))
    // 用目录占住文件名:readFileSync 抛 EISDIR(不是 ENOENT)= 读不出来,store 拒写
    mkdirSync(join(userData, 'mcp-secrets.json'))
    expect(M.setSecret(s.id, 'TOKEN', 'v')).toBe(false)
    expect(M.setSecret(s.id, 'TOKEN', '')).toBe(false)
    rmSync(join(userData, 'mcp-secrets.json'), { recursive: true })
    expect(M.setSecret(s.id, 'TOKEN', 'v')).toBe(true)
  })

  it('非字符串参数直接拒', async () => {
    const M = await fresh()
    expect(M.setSecret(1, 'T', 'v')).toBe(false)
    expect(M.setSecret('id', null, 'v')).toBe(false)
    expect(M.setSecret('id', 'T', 42)).toBe(false)
  })

  it('删 server 时连它的密文一起删,别的 server 的不动', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'A', secretEnvNames: ['T'] }))
    const list = M.addServer(stdioInput({ name: 'B', secretEnvNames: ['T'] }))
    const b = list[list.length - 1] // addServer 追加在末尾
    M.setSecret(a.id, 'T', 'va')
    M.setSecret(b.id, 'T', 'vb')
    M.removeServer(a.id)
    const left = M.listServers()
    expect(left.map((x) => x.name)).toEqual(['B'])
    expect(left[0].secretsSet).toEqual(['T'])
    expect(readFileSync(join(userData, 'mcp-secrets.json'), 'utf8')).not.toContain(`${a.id}::`)
  })

  it('secretsAvailable 把密钥盒抛的错兜住', async () => {
    const M = await fresh()
    expect(M.secretsAvailable()).toBe(true)
    encAvailable = false
    expect(M.secretsAvailable()).toBe(false)
  })
})

describe('buildMcpServers', () => {
  it('只注入开着的;selena 永远在场', async () => {
    const M = await fresh()
    M.addServer(stdioInput({ name: 'On', enabled: true }))
    M.addServer(stdioInput({ name: 'Off', enabled: false }))
    const out = M.buildMcpServers()
    expect(Object.keys(out)).toContain('selena')
    const ids = M.listServers().filter((s) => s.enabled).map((s) => s.id)
    expect(ids.every((id) => id in out)).toBe(true)
    const offIds = M.listServers().filter((s) => !s.enabled).map((s) => s.id)
    expect(offIds.some((id) => id in out)).toBe(false)
  })

  it('stdio 的密文注进 env;sse/http 的注进 headers', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN'], env: { PLAIN: 'p' } }))
    M.setSecret(a.id, 'TOKEN', 'tok')
    const list = M.addServer({ name: 'Remote', transport: 'http', url: 'https://x/mcp', enabled: true, secretEnvNames: ['Authorization'] })
    const b = list[list.length - 1]
    M.setSecret(b.id, 'Authorization', 'Bearer 1')
    const out = M.buildMcpServers()
    expect(out[a.id]).toEqual({ type: 'stdio', command: 'npx', args: ['-y', 'trilium-mcp'], env: { PLAIN: 'p', TOKEN: 'tok' } })
    expect(out[b.id]).toEqual({ type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer 1' } })
  })

  it('登记了名字但没设值时不塞一个空字符串进去', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ secretEnvNames: ['TOKEN'] }))
    expect((M.buildMcpServers()[a.id] as { env: Record<string, string> }).env).toEqual({})
  })

  it('projectId 原样交给进程内的 selena server —— 它是请求参数,不是"屏幕上那个项目"', async () => {
    const M = await fresh()
    expect((M.buildMcpServers({ projectId: 'p9' }).selena as unknown as { __ctx: unknown }).__ctx).toEqual({ projectId: 'p9' })
    expect((M.buildMcpServers().selena as unknown as { __ctx: unknown }).__ctx).toEqual({})
  })

  it('不点「从 Claude Code 同步」的话,~/.claude.json 里的东西一条都不会自动冒出来', async () => {
    const M = await fresh()
    writeCcConfig({ foo: { command: 'foo-mcp', args: [] } })
    expect(Object.keys(M.buildMcpServers())).toEqual(['selena'])
  })

  // 「继承 Claude Code 的 MCP」那条自动路已经砍了(§10 第 4 条,拍板 (a))——buildMcpServers
  // 从今天起不会自己读 ~/.claude.json;想同步进来得靠用户在设置页手动点,见下面
  // `syncClaudeCodeServers` 那个 describe(§10 第 11 条)。
})

describe('syncClaudeCodeServers(§10 第 11 条——常态的「从 Claude Code 同步」按钮,不是升级时的一次性迁移)', () => {
  it('★ 把当下 ~/.claude.json 里的服务器同步进 mcp.json,默认 enabled,返回值报了新加了哪些', async () => {
    const M = await fresh()
    writeCcConfig({
      foo: { command: 'foo-mcp', args: ['-x'] }, // CC 的 stdio 常常不写 type
      bar: { url: 'https://bar/sse', type: 'sse' },
      junk: { note: '既没有 url 也没有 command' }
    })
    const r = M.syncClaudeCodeServers()

    expect(r.added.sort()).toEqual(['bar', 'foo'])
    expect(r.alreadyPresent).toEqual([])
    expect(r.skipped).toEqual([])
    const list = M.listServers()
    expect(list.map((s) => s.id).sort()).toEqual(['cc:bar', 'cc:foo'])
    expect(list.find((s) => s.id === 'cc:foo')).toMatchObject({ transport: 'stdio', command: 'foo-mcp', args: ['-x'], enabled: true, trustTier: 'office' })
    expect(list.find((s) => s.id === 'cc:bar')).toMatchObject({ transport: 'sse', url: 'https://bar/sse', enabled: true, trustTier: 'office' })
    expect(r.servers.map((s) => s.id).sort()).toEqual(['cc:bar', 'cc:foo'])
    // 同步完这些服务器就该走 buildMcpServers 那条正常的、按 enabled 走的路了。
    expect(Object.keys(M.buildMcpServers()).sort()).toEqual(['cc:bar', 'cc:foo', 'selena'])
  })

  it('★ 插件用 tools.supersede 认领的跳过,结果里写明被谁取代;撤掉后又能同步', async () => {
    const M = await fresh()
    const S = await import('./mcp-supersede')
    S.resetSupersedeForTest()
    writeCcConfig({ 'wiki-mcp': { command: 'w' }, other: { command: 'o' } })
    S.setSupersededServers('wiki', '知识库', ['wiki'], '插件自带知识库工具')
    const r = M.syncClaudeCodeServers()
    expect(r.added).toEqual(['other'])
    expect(r.skipped).toEqual([{ name: 'wiki-mcp', by: '知识库', reason: '插件自带知识库工具' }])
    S.setSupersededServers('wiki', '知识库', [], '')
    expect(M.syncClaudeCodeServers().added).toEqual(['wiki-mcp'])
  })

  // 跳不跳过只看有没有插件用 tools.supersede 认领,核心自己不按名字认谁。
  it('没有插件认领时不按名字过滤', async () => {
    const M = await fresh()
    writeCcConfig({ 'lark-mcp': { command: 'lark' } })
    const r = M.syncClaudeCodeServers()
    expect(r.added).toEqual(['lark-mcp'])
    expect(M.listServers().map((s) => s.id)).toEqual(['cc:lark-mcp'])
  })

  it('~/.claude.json 不存在 / 坏掉时当没有可同步的,不抛', async () => {
    const M = await fresh()
    const r = M.syncClaudeCodeServers()
    expect(r).toEqual({ added: [], alreadyPresent: [], skipped: [], servers: [] })
  })

  it('★ 幂等:点第二次不会把同一批服务器再加一遍,报"已经同步过,跳过"', async () => {
    const M = await fresh()
    writeCcConfig({ foo: { command: 'foo-mcp' } })
    M.syncClaudeCodeServers()
    const r2 = M.syncClaudeCodeServers()
    expect(r2.added).toEqual([])
    expect(r2.alreadyPresent).toEqual(['foo'])
    expect(M.listServers().map((s) => s.id)).toEqual(['cc:foo'])
  })

  it('不覆盖用户后续的编辑:同步过的服务器改了名字/关掉之后再点一次同步,不会被冲回去', async () => {
    const M = await fresh()
    writeCcConfig({ foo: { command: 'foo-mcp' } })
    const [synced] = M.syncClaudeCodeServers().servers
    const [toggled] = M.toggleServer(synced.id, false)
    M.updateServer(toggled.id, { ...toggled, name: '我改过的名字' })
    const r2 = M.syncClaudeCodeServers()
    expect(r2.alreadyPresent).toEqual(['foo'])
    const after = M.listServers()[0]
    expect(after.name).toBe('我改过的名字')
    expect(after.enabled).toBe(false)
  })

  it('★ 真的落进了 mcp.json,不是运行时现读 ~/.claude.json 拼出来的 —— 删/改系统那份配置不影响已同步的记录', async () => {
    const M = await fresh()
    writeCcConfig({ foo: { command: 'foo-mcp', args: ['-x'] } })
    M.syncClaudeCodeServers()

    // 同步完直接从磁盘上的 mcp.json 里读,不经过 M 的任何缓存 —— 证明写盘的是这张表,不是内存。
    expect(JSON.parse(readFileSync(join(userData, 'mcp.json'), 'utf8'))).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'cc:foo', command: 'foo-mcp' })])
    )

    // 系统那份 ~/.claude.json 整个删掉(相当于卸载了 Claude Code / 清空了它的配置)。
    rmSync(join(fakeHome, '.claude.json'))
    const M2 = await fresh() // 模拟重开一次 app —— 全新读一遍磁盘上的状态,不带任何内存里的旧值
    expect(M2.listServers().map((s) => s.id)).toEqual(['cc:foo'])
    expect(Object.keys(M2.buildMcpServers())).toEqual(['cc:foo', 'selena'])
  })
})

describe('buildMcpServersForWire(P4,§6.5.3/§8——buildMcpServers 用户定义那部分的过 wire 形状)', () => {
  it('带 name/trustTier,config 和 buildMcpServers 里同一条记录逐字段相同', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'Trilium', trustTier: 'office', secretEnvNames: ['TOKEN'] }))
    M.setSecret(a.id, 'TOKEN', 'tok')
    const wire = M.buildMcpServersForWire()
    expect(wire[a.id]).toEqual({
      name: 'Trilium',
      trustTier: 'office',
      config: { type: 'stdio', command: 'npx', args: ['-y', 'trilium-mcp'], env: { TOKEN: 'tok' } }
    })
    expect(wire[a.id].config).toEqual(M.buildMcpServers()[a.id])
  })

  it('★ 不带 selena / 没同步过的 cc: 那些 —— 只有用户自己在 mcp.json 里配的那几个', async () => {
    const M = await fresh()
    writeCcConfig({ foo: { command: 'foo-mcp' } })
    M.addServer(stdioInput({ name: 'On', enabled: true }))
    const wire = M.buildMcpServersForWire()
    expect(Object.keys(wire)).not.toContain('selena')
    expect(Object.keys(wire)).not.toContain('cc:foo')
    expect(Object.keys(wire).length).toBe(1)
  })

  it('overrides 覆盖全局 enabled(和 buildMcpServers 完全同一份判据 —— 会话层覆盖表)', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'Off', enabled: false }))
    expect(Object.keys(M.buildMcpServersForWire())).toEqual([])
    expect(Object.keys(M.buildMcpServersForWire({}, { [a.id]: true }))).toEqual([a.id])
  })

  it('禁用状态下密文不解密(和 buildMcpServers 同一条既有行为)', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'Off', enabled: false, secretEnvNames: ['TOKEN'] }))
    M.setSecret(a.id, 'TOKEN', 'tok')
    expect(M.buildMcpServersForWire()).toEqual({})
  })

  // 2026-09-01 真 bug 的回归:项目层关掉某个 MCP 后,`ctx.projectId` 之前被 `void` 掉,
  // 新会话建出来的 wire 列表里这个服务器又跟着全局的「开」跑回来了。
  it('★ 项目层关掉,会话层没写覆盖 → 必须跟着项目层关掉,不能又跳回全局的开', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'On', enabled: true }))
    projLayerMcp = { [a.id]: false }
    expect(Object.keys(M.buildMcpServersForWire({ projectId: 'p1' }))).toEqual([])
    // 不传 projectId(比如秘书那种不挂项目的会话)—— 没有项目层可查,原样跟随全局。
    expect(Object.keys(M.buildMcpServersForWire())).toEqual([a.id])
  })

  it('会话层覆盖压项目层(优先级:会话 > 项目 > 全局)', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'On', enabled: true }))
    projLayerMcp = { [a.id]: false }
    expect(Object.keys(M.buildMcpServersForWire({ projectId: 'p1' }, { [a.id]: true }))).toEqual([a.id])
  })

  it('项目层没写这个 id → 跟随全局(不受同一项目里其它服务器的项目层设置影响)', async () => {
    const M = await fresh()
    const [a] = M.addServer(stdioInput({ name: 'On', enabled: true }))
    projLayerMcp = { 'some-other-server': false }
    expect(Object.keys(M.buildMcpServersForWire({ projectId: 'p1' }))).toEqual([a.id])
  })
})

describe('flags', () => {
  it('默认两项全关;文件坏了也回默认', async () => {
    const M = await fresh()
    expect(M.getFlags()).toEqual({ opsMode: false, skillsEnabled: false })
    writeFileSync(join(userData, 'mcp-flags.json'), '坏的')
    expect(M.getFlags()).toEqual({ opsMode: false, skillsEnabled: false })
  })

  it('setFlags 是部分更新:没提到的那项保持原样', async () => {
    const M = await fresh()
    M.setFlags({ opsMode: true })
    expect(M.setFlags({ skillsEnabled: true })).toEqual({ opsMode: true, skillsEnabled: true })
    expect(M.opsModeEnabled()).toBe(true)
  })

  // inheritCc 已经砍了(§10 第 4 条,拍板 (a))——旧渲染层/旧存档文件里可能还带着这个键,
  // 新类型不认识它就该被悄悄忽略,不能让它复活。
  it('设了这个键也不认——不是"忽略未知字段"的偶然结果,是这个字段真的没了', async () => {
    const M = await fresh()
    expect(M.setFlags({ inheritCc: true } as never)).toEqual({ opsMode: false, skillsEnabled: false })
  })

  it('非布尔值不算数(不是"真值即开")', async () => {
    const M = await fresh()
    M.setFlags({ opsMode: true })
    expect(M.setFlags({ opsMode: 'false' }).opsMode).toBe(true)
    expect(M.setFlags('不是对象').opsMode).toBe(true)
  })
})

describe('技能插件', () => {
  it('skillsEnabled 关着时用户那个插件是 null', async () => {
    const M = await fresh()
    expect(M.skillsPluginConfig()).toBeNull()
  })

  it('开着时按需建目录 + 最小 manifest,并带 skipMcpDiscovery(插件永远不能偷带 server)', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    const cfg = M.skillsPluginConfig()
    expect(cfg).toEqual({ type: 'local', path: join(userData, 'skills-plugin'), skipMcpDiscovery: true })
    const manifest = JSON.parse(readFileSync(join(userData, 'skills-plugin', '.claude-plugin', 'plugin.json'), 'utf8'))
    expect(manifest.name).toBe('selena-skills')
  })

  it('已有 manifest 不被覆盖', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    mkdirSync(join(userData, 'skills-plugin', '.claude-plugin'), { recursive: true })
    writeFileSync(join(userData, 'skills-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: '我自己写的' }))
    M.skillsPluginConfig()
    expect(
      JSON.parse(readFileSync(join(userData, 'skills-plugin', '.claude-plugin', 'plugin.json'), 'utf8')).name
    ).toBe('我自己写的')
  })

  it('沉淀下来的技能**无条件**在场 —— 它是产品功能,不该藏在一个默认关的开关后面', async () => {
    const M = await fresh()
    learned = { type: 'local', path: '/learned', skipMcpDiscovery: true }
    expect(M.sessionPlugins()).toEqual([{ type: 'local', path: '/learned', skipMcpDiscovery: true }])
  })

  it('两个来源都没有时给 undefined(和 SDK"没传这个字段"一致),不是空数组', async () => {
    const M = await fresh()
    expect(M.sessionPlugins()).toBeUndefined()
  })

  it('两个都在时按 用户的 → 沉淀的 排', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    learned = { type: 'local', path: '/learned', skipMcpDiscovery: true }
    expect(M.sessionPlugins()?.map((p) => p.path)).toEqual([join(userData, 'skills-plugin'), '/learned'])
  })

  // listSkills() 已经在 P1(a) 升级成结构化的 listUserSkills()(见 user-skills.ts /
  // user-skills.test.ts),这个 describe 块只留 sessionPlugins/sessionSkills 自己的用例。

  // 设计文档 §3.P0 / §7 验收:主对话、秘书、能力探测三处的 `skills` 取值
  // 必须来自同一个函数,分叉了就会静默漂开(2026-08 核出主对话没传、秘书/探测传了 'all')。
  it('sessionSkills 没有 projectId 时恒 "all"(秘书/能力探测没有项目概念,行为不变)', async () => {
    const M = await fresh()
    expect(M.sessionSkills()).toBe('all')
  })

  it('有 projectId,但项目层没关任何技能 → 仍是 "all"', async () => {
    const M = await fresh()
    expect(M.sessionSkills({ projectId: 'p1' })).toBe('all')
  })
})

describe('listAllSkillNames(会话内技能白名单——项目工具条那颗药丸的数据源)', () => {
  it('skillsEnabled 关着时用户的技能不列入,沉淀技能不受这个开关影响', async () => {
    const M = await fresh()
    mkdirSync(join(userData, 'skills-plugin', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(userData, 'skills-plugin', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: "用户的"\n---\n\n正文')
    const learnedDir = join(userData, 'learned-skills')
    mkdirSync(join(learnedDir, 'skills', 'foo'), { recursive: true })
    writeFileSync(join(learnedDir, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: "沉淀的"\n---\n\n正文')
    expect(M.listAllSkillNames()).toEqual([{ name: 'foo', description: '沉淀的' }])
  })

  it('开着时两批都列,草稿(pending/)不列', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    mkdirSync(join(userData, 'skills-plugin', 'skills', 'demo'), { recursive: true })
    writeFileSync(join(userData, 'skills-plugin', 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: "用户的"\n---\n\n正文')
    const learnedDir = join(userData, 'learned-skills')
    mkdirSync(join(learnedDir, 'skills', 'foo'), { recursive: true })
    writeFileSync(join(learnedDir, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: "沉淀的"\n---\n\n正文')
    mkdirSync(join(learnedDir, 'pending'), { recursive: true })
    writeFileSync(join(learnedDir, 'pending', 'draft.md'), '---\nname: draft\ndescription: "草稿"\n---\n\n正文')
    expect(M.listAllSkillNames().map((s) => s.name).sort()).toEqual(['demo', 'foo'])
  })
})

describe('sessionSkills 项目层白名单(P0.5——工具条项目药丸勾掉某个技能,省这份技能的 frontmatter token)', () => {
  const writeLearnedSkill = (slug: string): void => {
    const dir = join(userData, 'learned-skills', 'skills', slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: "d"\n---\n\n正文`)
  }

  it('项目层关掉一个 → 返回排除它之后的显式列表', async () => {
    const M = await fresh()
    writeLearnedSkill('foo')
    writeLearnedSkill('bar')
    projLayerSkills = { foo: false }
    expect(M.sessionSkills({ projectId: 'p1' })).toEqual(['bar'])
  })

  it('项目层写了 skills 但一个都没关(全 true)→ 折叠回 "all"', async () => {
    const M = await fresh()
    writeLearnedSkill('foo')
    projLayerSkills = { foo: true }
    expect(M.sessionSkills({ projectId: 'p1' })).toBe('all')
  })

  it('别的项目 id 不命中 p1 的覆盖表 → 不受影响,仍是 "all"', async () => {
    const M = await fresh()
    writeLearnedSkill('foo')
    projLayerSkills = { foo: false }
    expect(M.sessionSkills({ projectId: 'p2' })).toBe('all')
  })
})

describe('buildSkillsForWire(P0′,设计文档 §3.P0′——技能内容过 wire 给 VM)', () => {
  // A+B(2026-09-03)之后 `files` 里躺的是 `{sha,size,exec}` 而不是字符串,内容在同一个返回值的
  // `blobs`(sha→base64)里。这两个小工具把"取一个文件的正文"还原成一句话,免得每条断言都写解码。
  type Wire = ReturnType<typeof import('./mcp').buildSkillsForWire>
  const textOf = (wire: Wire, i: number, rel: string): string => {
    const f = wire.plugins[i].files[rel]
    if (!f) throw new Error(`wire 里没有 ${rel}`)
    const b64 = wire.blobs[f.sha]
    if (b64 === undefined) throw new Error(`清单里有 ${rel} 但 blobs 里没有它的内容 —— 这正是不该发生的那种残缺`)
    return Buffer.from(b64, 'base64').toString('utf8')
  }
  const bytesOf = (wire: Wire, i: number, rel: string): Buffer =>
    Buffer.from(wire.blobs[wire.plugins[i].files[rel].sha], 'base64')

  it('两个来源都没有可过 wire 的内容 → 清单和内容都空', async () => {
    const M = await fresh()
    expect(M.buildSkillsForWire()).toEqual({ plugins: [], blobs: {}, skipped: [] })
  })

  it('用户插件开着、但只有 manifest 没有任何技能 → 不纳入(不为空 plugin 建一次 wire 往返)', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    M.skillsPluginConfig() // 建目录 + manifest,但 skills/ 下没有文件
    expect(M.buildSkillsForWire().plugins).toEqual([])
  })

  it('用户插件里有一份技能 → selena-skills 携带 .claude-plugin 清单 + skills/** 全部文件', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    const dir = join(userData, 'skills-plugin', 'skills', 'demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: "测试"\n---\n\n正文')
    const wire = M.buildSkillsForWire()
    expect(wire.plugins).toHaveLength(1)
    expect(wire.plugins[0].name).toBe('selena-skills')
    expect(textOf(wire, 0, 'skills/demo/SKILL.md')).toContain('正文')
    expect(textOf(wire, 0, '.claude-plugin/plugin.json')).toContain('selena-skills')
  })

  it('★ 清单里每个 sha 在 blobs 里都有内容 —— 「有清单没内容」是节点侧唯一会整份不挂的原因', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    const dir = join(userData, 'skills-plugin', 'skills', 'demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: "测试"\n---\n\n正文')
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho hi\n')
    const wire = M.buildSkillsForWire()
    for (const p of wire.plugins) for (const f of Object.values(p.files)) expect(wire.blobs[f.sha]).toBeTypeOf('string')
  })

  it('★ sha 真的是内容的 sha256,size 是原始字节数(不是 base64 长度)', async () => {
    const M = await fresh()
    M.setFlags({ skillsEnabled: true })
    const dir = join(userData, 'skills-plugin', 'skills', 'demo')
    mkdirSync(dir, { recursive: true })
    const body = '---\nname: demo\ndescription: "d"\n---\n\n正文有中文,字节数不等于字符数'
    writeFileSync(join(dir, 'SKILL.md'), body)
    const wire = M.buildSkillsForWire()
    const f = wire.plugins[0].files['skills/demo/SKILL.md']
    const raw = Buffer.from(body, 'utf8')
    expect(f.sha).toBe(createHash('sha256').update(raw).digest('hex'))
    expect(f.size).toBe(raw.length)
    expect(f.size).toBeLessThan(wire.blobs[f.sha].length) // base64 恒比原始长
  })

  it('skillsEnabled 关着 → 用户插件那份不出现,即便磁盘上已经有技能文件', async () => {
    const M = await fresh()
    const dir = join(userData, 'skills-plugin', 'skills', 'demo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: demo\ndescription: "x"\n---\n\n正文')
    expect(M.buildSkillsForWire().plugins).toEqual([])
  })

  it('沉淀技能无条件在场,即使用户插件关着', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    mkdirSync(join(learnedDir, 'skills', 'foo'), { recursive: true })
    writeFileSync(join(learnedDir, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n身体')
    const wire = M.buildSkillsForWire()
    expect(wire.plugins.map((p) => p.name)).toEqual(['selena-learned'])
    expect(textOf(wire, 0, 'skills/foo/SKILL.md')).toContain('身体')
  })

  it('★ pending/ 下的草稿不会被读进 wire —— 那是没过审的文本,SDK 本来就发现不了', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    mkdirSync(join(learnedDir, 'skills', 'foo'), { recursive: true })
    writeFileSync(join(learnedDir, 'skills', 'foo', 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n已批准')
    mkdirSync(join(learnedDir, 'pending'), { recursive: true })
    writeFileSync(join(learnedDir, 'pending', 'draft.md'), '还没过目的草稿')
    const wire = M.buildSkillsForWire()
    expect(Object.keys(wire.plugins[0].files).some((p) => p.startsWith('pending/'))).toBe(false)
  })

  // ⚠️ 这一条 2026-09-03 **反过来了**。原来的断言是「二进制被跳过」——那正是 archify 装到 VM 里
  //    只剩一半的那个病:`bin/` 里的东西被 looksBinary 一刀切掉,而 SKILL.md 里还写着让模型去跑它。
  //    现在内容按 sha 走 base64,二进制和文本没有区别,那道闸整个拆了。
  it('★ 二进制文件照样过 wire,字节逐字不变(原来那道 looksBinary 闸已拆)', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    const bin = Buffer.from([0, 1, 2, 3, 0, 5, 0xff, 0xfe])
    writeFileSync(join(dir, 'icon.bin'), bin)
    const wire = M.buildSkillsForWire()
    expect(Object.keys(wire.plugins[0].files)).toContain('skills/foo/icon.bin')
    expect(bytesOf(wire, 0, 'skills/foo/icon.bin').equals(bin)).toBe(true)
  })

  it('★ 可执行位跟着过 wire —— archify 的 bin/*.mjs 丢了这一位等于没装', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    writeFileSync(join(dir, 'bin', 'run.mjs'), 'console.log(1)\n')
    chmodSync(join(dir, 'bin', 'run.mjs'), 0o755)
    const wire = M.buildSkillsForWire()
    expect(wire.plugins[0].files['skills/foo/bin/run.mjs'].exec).toBe(true)
    // 不带执行位的一律**不写 exec 字段**(缺席 = 否),省 wire 也省歧义。
    expect(wire.plugins[0].files['skills/foo/SKILL.md'].exec).toBeUndefined()
  })

  it('★ 内容相同的两个文件只上一次 blob —— 预算也只扣一次', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    writeFileSync(join(dir, 'a.txt'), '一模一样的内容')
    writeFileSync(join(dir, 'b.txt'), '一模一样的内容')
    const wire = M.buildSkillsForWire()
    const a = wire.plugins[0].files['skills/foo/a.txt']
    const b = wire.plugins[0].files['skills/foo/b.txt']
    expect(a.sha).toBe(b.sha)
    // 清单里两条、内容里一份:SKILL.md + 那一份共用内容 + plugin.json(如果有)。
    expect(Object.keys(wire.blobs).length).toBeLessThan(Object.keys(wire.plugins[0].files).length)
  })

  it('★ 单个文件超过 8 MiB → 跳过它,并且**记进 skipped 让人看得见**(不静默)', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    writeFileSync(join(dir, 'huge.bin'), Buffer.alloc(9 * 1024 * 1024, 7))
    const wire = M.buildSkillsForWire()
    expect(Object.keys(wire.plugins[0].files)).not.toContain('skills/foo/huge.bin')
    expect(wire.skipped.some((p) => p.includes('huge.bin'))).toBe(true)
  })

  // 远程会话没有 `Options.skills` 那种建会话之后还能改的热过滤(headless-query-driver.ts 恒
  // 传 'all')——项目层关掉的技能只能靠"整个目录都不读、不上 wire"来省 token/字节,见
  // buildSkillsForWire 自己的文档。
  it('★ 项目层关掉的技能——整个目录都不读,连清单里都不出现', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    for (const slug of ['foo', 'bar']) {
      const dir = join(learnedDir, 'skills', slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: "d"\n---\n\n正文`)
    }
    projLayerSkills = { foo: false }
    const wire = M.buildSkillsForWire({ projectId: 'p1' })
    const paths = Object.keys(wire.plugins[0].files)
    expect(paths).toContain('skills/bar/SKILL.md')
    expect(paths).not.toContain('skills/foo/SKILL.md')
  })

  it('项目层关掉的技能名不影响 commands/ ——那个过滤只管技能,不管自定义命令', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    projLayerSkills = { foo: false }
    // commandsPluginConfig() 没被桩(真实模块),空目录时该函数本来就回 null —— 这里只确认
    // 没关的技能来源(commands)不受牵连,不因为传了 skills 过滤就整体出问题。
    expect(() => M.buildSkillsForWire({ projectId: 'p1' })).not.toThrow()
  })

  it('全都关光时 selena-learned 整个不纳入(同"没有任何内容文件"的既有语义)', async () => {
    const M = await fresh()
    const learnedDir = join(userData, 'learned-skills')
    learned = { type: 'local', path: learnedDir, skipMcpDiscovery: true }
    const dir = join(learnedDir, 'skills', 'foo')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: foo\ndescription: "d"\n---\n\n正文')
    projLayerSkills = { foo: false }
    expect(M.buildSkillsForWire({ projectId: 'p1' }).plugins).toEqual([])
  })
})

describe('getMcpServerMeta(权限管线按它分档)', () => {
  it('selena 自己的工具层是 builtin', async () => {
    const M = await fresh()
    expect(M.getMcpServerMeta('selena')).toEqual({ name: '助理', trustTier: 'builtin' })
  })

  it('自己登记的按它自己的档', async () => {
    const M = await fresh()
    const [s] = M.addServer(stdioInput({ trustTier: 'readonly' }))
    expect(M.getMcpServerMeta(s.id)).toEqual({ name: 'Trilium', trustTier: 'readonly' })
  })

  it('继承 CC 的一律 office(每次都要确认)', async () => {
    const M = await fresh()
    expect(M.getMcpServerMeta('cc:gitlab')).toEqual({ name: 'gitlab(本机 CC)', trustTier: 'office' })
  })

  it('★ 同步来的 `cc:` 那几台,按 Claude Code 报来的写法(`cc_gitlab`)也查得到,档位照它自己的', async () => {
    const M = await fresh()
    writeCcConfig({ gitlab: { command: 'x' } })
    M.syncClaudeCodeServers()
    expect(M.getMcpServerMeta('cc_gitlab')).toEqual({ name: 'gitlab', trustTier: 'office' })
    expect(M.getMcpServerMeta('cc:gitlab')).toEqual({ name: 'gitlab', trustTier: 'office' })
    expect(M.getMcpServerMeta('cc_别的')).toBeNull()
    expect(M.getMcpServerMeta('cc_other')).toBeNull()
  })

  it('★ 名字带 `__` 的那台登记过:照它自己的档,不落到「没登记的 `cc:` 一律 office」那句兜底', async () => {
    const M = await fresh()
    writeCcConfig({ db__prod: { command: 'x' } })
    M.syncClaudeCodeServers()
    M.updateServer('cc:db__prod', { ...M.listServers()[0], trustTier: 'ops' })
    for (const server of ['cc:db', 'cc_db']) expect(M.getMcpServerMeta(server, 'prod__drop'), server).toEqual({ name: 'db__prod', trustTier: 'ops' })
  })

  it('没见过的 key → null,交给上层走最严的一档', async () => {
    const M = await fresh()
    expect(M.getMcpServerMeta('凭空冒出来的')).toBeNull()
  })
})
