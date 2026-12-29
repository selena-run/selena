// ask.ts 的单测 —— 这里只测 `specsFor`,四层合并(builtin → knownById(added) →
// user → project)那一段。`askServers` 本身要起一整套 LspPool/LspClient,
// 那一层的行为已经由 pool.test.ts / client.test.ts 覆盖,这里不重复。
//
// 用真实临时目录(`mkdtemp`),不 mock `node:fs/promises`:specsFor 的全部意义就是
// "真的读两个 json、真的按 id 合并",mock 掉就是在测 mock(照抄 catalog.test.ts 的做法)。
//
// ── 下半份文件(firstOnly / unsupported / askRename 的 outside 过滤)──────────────
//
// 这几件事是 `askServers`/`askRename` **自己**的逻辑(不是 specsFor 那种纯数据合并),
// 之前确实没有被任何测试覆盖过 —— `lsp-ipc.test.ts` 只经由 definition/references/
// symbols/hover 四条路间接跑过 askServers 的并发分支,从没走过 `firstOnly`/`unsupported`
// 这两个只有改名用的分支。这里直接调 `askServers`/`askPrepareRename`/`askRename`,
// 不走真进程 —— `./catalog` 的 `findRoot`/`resolveCommand` 换成假的(两者和"问谁"这件事
// 本身无关,catalog.test.ts 已经测过),`specs`/`client` 全是手搭的假对象。
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LspServerSpec } from '../../shared/lsp'
import type { LspClient } from './client'
import type { LspPool } from './pool'

// `findRoot` 的返回值要能被单条用例改掉(P1-b 那组要让它指向一个**真的**临时目录,
// 才测得出"root 这一层有没有 compile_commands.json")。`vi.mock` 的工厂是被提升到文件
// 顶部执行的,直接闭包一个普通 `let` 会读到 TDZ —— 所以走 `vi.hoisted`。
const h = vi.hoisted(() => ({ root: '/fake-root' }))

vi.mock('./catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./catalog')>()
  return {
    ...actual,
    findRoot: async () => h.root,
    resolveCommand: async () => ({ argv: ['fake-bin'], from: 'project' as const })
  }
})

const { askServers, askPrepareRename, askRename, specsFor, missingCompileDb } = await import('./ask')

const dirsToClean: string[] = []
afterEach(async () => {
  h.root = '/fake-root'
  await Promise.all(dirsToClean.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tmpDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  dirsToClean.push(d)
  return d
}

async function writeUserFile(userDataDir: string, content: unknown): Promise<void> {
  const dir = join(userDataDir, 'lsp')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'servers.json'), JSON.stringify(content, null, 2) + '\n', 'utf-8')
}

async function writeProjectFile(projectDir: string, content: unknown): Promise<void> {
  const dir = join(projectDir, '.selena')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'lsp.json'), JSON.stringify(content, null, 2) + '\n', 'utf-8')
}

describe('specsFor —— 四层合并顺序:builtin → knownById(added) → user → project', () => {
  it('⭐ 用户在 servers 里手写一条和挑出来的同 id 的条目,手写的那条必须赢', async () => {
    // 这是对着 §3.2 那条取舍写的断言:"挑出来的"排在用户层**前面**,是为了让用户
    // 手写同 id 的条目时能赢 —— 反过来排的话,用户改完发现没生效,界面上一个字
    // 都不会解释为什么。
    const userDataDir = await tmpDir('lsp-ask-override-user-')
    const projectDir = await tmpDir('lsp-ask-override-proj-')
    await writeUserFile(userDataDir, {
      added: ['kotlin'],
      servers: [
        {
          id: 'kotlin',
          name: '我自己的 kotlin 配置',
          languages: ['kotlin'],
          fileMatch: ['.kt', '.kts'],
          rootMarkers: ['.git'],
          command: { argv: ['my-own-kotlin-ls'] }
        }
      ]
    })

    const { specs } = await specsFor(projectDir, userDataDir)
    const kotlin = specs.find((s) => s.id === 'kotlin')
    expect(kotlin).toBeTruthy()
    // 分辨力:如果合并顺序写反了(added 排在 user 后面),这里会是 known.ts 里
    // kotlin 条目自带的 `kotlin-language-server`,而不是用户手写的这一条。
    expect(kotlin?.command.argv).toEqual(['my-own-kotlin-ls'])
    expect(kotlin?.name).toBe('我自己的 kotlin 配置')
  })

  it('builtin 层始终在:没有任何用户/项目配置时,typescript 这种内置条目照常在', async () => {
    const userDataDir = await tmpDir('lsp-ask-builtin-')
    const projectDir = await tmpDir('lsp-ask-builtin-proj-')
    const { specs, errors } = await specsFor(projectDir, userDataDir)
    expect(specs.find((s) => s.id === 'typescript')).toBeTruthy()
    expect(errors).toEqual([])
  })

  it('项目层盖用户层:同一个 id,项目层的 command 赢', async () => {
    const userDataDir = await tmpDir('lsp-ask-proj-wins-user-')
    const projectDir = await tmpDir('lsp-ask-proj-wins-proj-')
    await writeUserFile(userDataDir, {
      servers: [
        {
          id: 'gopls',
          name: 'user gopls',
          languages: ['go'],
          fileMatch: ['.go'],
          rootMarkers: ['go.mod'],
          command: { argv: ['user-gopls'] }
        }
      ]
    })
    await writeProjectFile(projectDir, {
      servers: [
        {
          id: 'gopls',
          name: 'project gopls',
          languages: ['go'],
          fileMatch: ['.go'],
          rootMarkers: ['go.mod'],
          command: { argv: ['project-gopls'] }
        }
      ]
    })

    const { specs } = await specsFor(projectDir, userDataDir)
    expect(specs.find((s) => s.id === 'gopls')?.command.argv).toEqual(['project-gopls'])
  })
})

describe('specsFor —— extraIds 第三个参数真的参与合并', () => {
  it('extraIds 里的 id 即使不在 user.added / project.added 里,也会被并进来', async () => {
    const userDataDir = await tmpDir('lsp-ask-extraids-user-')
    const projectDir = await tmpDir('lsp-ask-extraids-proj-')
    // 用户/项目层都没有提 lua
    const before = await specsFor(projectDir, userDataDir)
    expect(before.specs.find((s) => s.id === 'lua')).toBeUndefined()

    const after = await specsFor(projectDir, userDataDir, ['lua'])
    const lua = after.specs.find((s) => s.id === 'lua')
    expect(lua).toBeTruthy()
    expect(lua?.command.argv[0]).toBe('lua-language-server')
  })

  it('extraIds 里认不出的 id 静默跳过,不报错、不进 errors', async () => {
    const userDataDir = await tmpDir('lsp-ask-extraids-ghost-user-')
    const projectDir = await tmpDir('lsp-ask-extraids-ghost-proj-')
    const { specs, errors } = await specsFor(projectDir, userDataDir, ['not-a-real-id-anywhere'])
    expect(specs.find((s) => s.id === 'not-a-real-id-anywhere')).toBeUndefined()
    expect(errors).toEqual([])
  })
})

describe('specsFor —— user.added 和 project.added 都生效', () => {
  it('用户层挑了 kotlin,项目层挑了 lua,两条都要出现在合并结果里', async () => {
    const userDataDir = await tmpDir('lsp-ask-added-user-')
    const projectDir = await tmpDir('lsp-ask-added-proj-')
    await writeUserFile(userDataDir, { added: ['kotlin'] })
    await writeProjectFile(projectDir, { added: ['lua'] })

    const { specs } = await specsFor(projectDir, userDataDir)
    expect(specs.find((s) => s.id === 'kotlin')).toBeTruthy()
    expect(specs.find((s) => s.id === 'lua')).toBeTruthy()
  })
})

// ── askServers —— firstOnly / unsupported 两个只有改名用的分支 ──────────────────────

function testSpec(id: string): LspServerSpec {
  return { id, name: id, languages: ['x'], fileMatch: ['.x'], rootMarkers: [], command: { argv: ['bin'] } }
}

/** 一个"够用"的 AskSite:gate 恒 on,acquire 按 spec.id 查表。 */
function siteWith(
  specs: LspServerSpec[],
  clients: Record<string, unknown>,
  root = '/project',
  absPath = '/project/src/a.ts'
) {
  return {
    root,
    absPath,
    specs,
    userDataDir: '/fake-userdata',
    pool: {
      acquire: async (spec: LspServerSpec) => clients[spec.id]
    } as unknown as LspPool,
    gateOf: () => 'on' as const
  }
}

describe('askServers —— firstOnly 判的是 answered,不是 items.length>0', () => {
  it('★ 第一个 server 明确答了"这儿没有"(items 空)也要停,不接着问第二个', async () => {
    const specA = testSpec('a')
    const specB = testSpec('b')
    const clientA = {} as unknown as LspClient
    const clientB = {} as unknown as LspClient
    const site = siteWith([specA, specB], { a: clientA, b: clientB })
    const bRunCalls: string[] = []

    const out = await askServers<string>(site, {
      supports: () => true,
      run: async (c) => {
        if (c === clientA) return [] // A 答上来了,只是答案是"这儿没有可改的"——不是没问到
        bRunCalls.push('b')
        return ['b-result']
      },
      firstOnly: true
    })

    expect(out.answered).toEqual(['a'])
    expect(out.items).toEqual([])
    // 分辨力:判据如果写成 `items.length > 0` 才算"答上来了",上面 A 的空结果会被当成
    // "没问到",于是继续问 B —— 这一句就会变成 ['b'],测试失败。
    expect(bRunCalls).toEqual([])
  })

  it('对照组:同样两个 server,不开 firstOnly 时两个都会被问(证明上一条真的是 firstOnly 的效果)', async () => {
    const specA = testSpec('a')
    const specB = testSpec('b')
    const clientA = {} as unknown as LspClient
    const clientB = {} as unknown as LspClient
    const site = siteWith([specA, specB], { a: clientA, b: clientB })
    const calls: string[] = []

    const out = await askServers<string>(site, {
      supports: () => true,
      run: async (c, ctx) => {
        calls.push(ctx.spec.id)
        return c === clientA ? [] : ['b-result']
      }
    })

    expect(calls.sort()).toEqual(['a', 'b'])
    expect(out.answered.sort()).toEqual(['a', 'b'])
    expect(out.items).toEqual(['b-result'])
  })

  it('崩溃的 server 要继续往下问(抛出来不等于答上了,firstOnly 不能卡死在它身上)', async () => {
    const specA = testSpec('a')
    const specB = testSpec('b')
    const clientA = {} as unknown as LspClient
    const clientB = {} as unknown as LspClient
    const site = siteWith([specA, specB], { a: clientA, b: clientB })

    const out = await askServers<string>(site, {
      supports: () => true,
      run: async (c) => {
        if (c === clientA) throw new Error('a 崩了')
        return ['b-result']
      },
      firstOnly: true
    })

    expect(out.answered).toEqual(['b'])
    expect(out.items).toEqual(['b-result'])
    expect(out.problems).toHaveLength(1) // a 崩溃那条 problem 照样带出去(§11)
  })
})

describe('askServers —— unsupported 只在一个 server 都没答上来时才带出去', () => {
  it('★ A 不支持(报 unsupported)、B 支持且答上来 —— problems 里不该有 A 的 unsupported', async () => {
    const specA = testSpec('a')
    const specB = testSpec('b')
    const clientA = {} as unknown as LspClient
    const clientB = {} as unknown as LspClient
    const site = siteWith([specA, specB], { a: clientA, b: clientB })

    const out = await askServers<string>(site, {
      supports: (c) => c !== clientA, // A 没有这个能力位,B 有
      run: async () => ['ok'],
      unsupported: (spec) => ({ kind: 'rename-unsupported', serverId: spec.id, serverName: spec.name }),
      firstOnly: true
    })

    expect(out.answered).toEqual(['b'])
    // 分辨力:去掉"只在没人答上来时才带出去"这条闸,这里会多一条 a 的 rename-unsupported ——
    // 一次成功的改名后面跟着一句"eslint 不提供改名",正是 ask.ts 顶注里要避免的那种噪声。
    expect(out.problems).toEqual([])
  })

  it('只有一个 server、它不支持 —— 这时候 unsupported 必须带出去(不是"从不带")', async () => {
    const specA = testSpec('a')
    const clientA = {} as unknown as LspClient
    const site = siteWith([specA], { a: clientA })
    const ranCalls: string[] = []

    const out = await askServers<string>(site, {
      supports: () => false,
      run: async () => {
        ranCalls.push('a')
        return ['should-not-be-called']
      },
      unsupported: (spec) => ({ kind: 'rename-unsupported', serverId: spec.id, serverName: spec.name }),
      firstOnly: true
    })

    expect(out.answered).toEqual([])
    expect(ranCalls).toEqual([]) // supports:false ⇒ run 根本不该被调用
    expect(out.problems).toEqual([{ kind: 'rename-unsupported', serverId: 'a', serverName: 'a' }])
  })
})

// ── askRename —— 项目外的编辑在这一层被拒,而且要数(§601 的 ③)───────────────────────

function renameClient(we: { edits: Array<Record<string, unknown>>; fileOps: number }) {
  return {
    hasRenameProvider: true,
    rename: async () => we
  } as unknown as LspClient
}

describe('askRename —— 项目外的编辑被拒,refusedOutside 真的数了几处', () => {
  it('★ 两处改动,一处在项目内一处在外面 —— 外面那处被过滤掉且 refusedOutside: 1', async () => {
    const spec = testSpec('solo')
    const client = renameClient({
      edits: [
        { absPath: '/project/src/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' },
        { absPath: '/etc/outside/dep.ts', startLine: 2, startColumn: 1, endLine: 2, endColumn: 4, newText: 'bar' }
      ],
      fileOps: 0
    })
    const site = siteWith([spec], { solo: client }, '/project', '/project/src/a.ts')

    const out = await askRename(site, { path: 'src/a.ts', line: 1, column: 1, text: '', newName: 'bar' })

    expect(out.refusedOutside).toBe(1)
    expect(out.edits).toEqual([
      { path: 'src/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' }
    ])
    expect(out.by).toBe('solo')
  })

  it('对照组:两处都在项目内 —— refusedOutside: 0,两处都留着(证明上一条真的是"过滤"而不是"总丢一处")', async () => {
    const spec = testSpec('solo')
    const client = renameClient({
      edits: [
        { absPath: '/project/src/a.ts', startLine: 1, startColumn: 1, endLine: 1, endColumn: 4, newText: 'bar' },
        { absPath: '/project/src/b.ts', startLine: 2, startColumn: 1, endLine: 2, endColumn: 4, newText: 'bar' }
      ],
      fileOps: 0
    })
    const site = siteWith([spec], { solo: client }, '/project', '/project/src/a.ts')

    const out = await askRename(site, { path: 'src/a.ts', line: 1, column: 1, text: '', newName: 'bar' })

    expect(out.refusedOutside).toBe(0)
    expect(out.edits).toHaveLength(2)
  })

  it('refusedFileOps 原样透出 client 报的 fileOps 数目', async () => {
    const spec = testSpec('solo')
    const client = renameClient({ edits: [], fileOps: 2 })
    const site = siteWith([spec], { solo: client }, '/project', '/project/src/a.ts')

    const out = await askRename(site, { path: 'src/a.ts', line: 1, column: 1, text: '', newName: 'bar' })

    expect(out.refusedFileOps).toBe(2)
  })
})

describe('askPrepareRename —— 没问到任何 server 时 canRename 是 true,不是 false', () => {
  it('没有任何 server 认领这个后缀(specs 为空)——canRename: true,by: null', async () => {
    const site = siteWith([], {})
    const out = await askPrepareRename(site, { path: 'a.ts', line: 1, column: 1, text: '' })
    expect(out.canRename).toBe(true)
    expect(out.by).toBeNull()
    expect(out.asked).toEqual([])
  })

  it('server 明确说 canRename: false —— 原样透出,不被"没问到当 true"那条默认值盖掉', async () => {
    const spec = testSpec('solo')
    const client = {
      hasPrepareRenameProvider: true,
      prepareRename: async () => ({ range: null, placeholder: null, canRename: false })
    } as unknown as LspClient
    const site = siteWith([spec], { solo: client })
    const out = await askPrepareRename(site, { path: 'a.ts', line: 1, column: 1, text: '' })
    expect(out.canRename).toBe(false)
    expect(out.by).toBe('solo')
  })
})

// ── P1-b:编译数据库这道**独立的**闸(§5.1)───────────────────────────────────────
//
// 一个 server 有两道互相独立的闸:
//   ① **拿不拿得到它**(装了没有)—— 没装就是 `not-installed`,界面上有话说。
//   ② **它认不认得出这个工程**(root 下有没有编译数据库)—— sourcekit-lsp / clangd
//      在**没有**编译数据库时照样启动、照样握手成功、照样回 `[]`,只是退化成单文件
//      模式:跨文件跳转一条都跳不出来。
//
// ② 的表现和"这儿真的没有定义"**逐字节一样**,这正是这一档要救的病。下面每条用例的
// 注释写它的分辨力。
describe('missingCompileDb —— 判据本身', () => {
  it('spec 没有 compileDb 字段 → null(对照组:不是每个 server 都该被问这句)', async () => {
    const dir = await tmpDir('lsp-cdb-none-')
    expect(missingCompileDb(testSpec('ts'), dir)).toBeNull()
  })

  it('root 下有其中一个 marker → null', async () => {
    const dir = await tmpDir('lsp-cdb-hit-')
    await writeFile(join(dir, 'compile_commands.json'), '[]', 'utf-8')
    const spec = { ...testSpec('clangd'), compileDb: { markers: ['compile_commands.json', 'compile_flags.txt'], hint: 'bear -- make' } }
    expect(missingCompileDb(spec, dir)).toBeNull()
  })

  it('命中的是**第二个** marker 也算(不是只看第一个)', async () => {
    const dir = await tmpDir('lsp-cdb-second-')
    await writeFile(join(dir, 'compile_flags.txt'), '-I.', 'utf-8')
    const spec = { ...testSpec('clangd'), compileDb: { markers: ['compile_commands.json', 'compile_flags.txt'], hint: 'bear -- make' } }
    expect(missingCompileDb(spec, dir)).toBeNull()
  })

  it('★ 一个都没有 → 那条 problem,wanted / hint 原样带出去', async () => {
    const dir = await tmpDir('lsp-cdb-miss-')
    const spec = {
      ...testSpec('sourcekit'),
      name: 'sourcekit-lsp',
      compileDb: { markers: ['compile_commands.json', 'buildServer.json'], hint: 'xcode-build-server config …' }
    }
    const p = missingCompileDb(spec, dir)
    expect(p).toEqual({
      kind: 'no-compile-db',
      serverId: 'sourcekit',
      serverName: 'sourcekit-lsp',
      // `wanted` 必须是**这条 spec 自己的** marker 列表,不是一张写死的表 —— 界面上要
      // 告诉用户"放哪个文件进来",每个 server 认的名字不一样。
      wanted: ['compile_commands.json', 'buildServer.json'],
      hint: 'xcode-build-server config …'
    })
  })

  it('★ 只看 root 这一层:marker 在**子目录**里仍然算缺', async () => {
    // 分辨力:递归往下找的实现在这里会回 null。而 server 自己也只认 root 那一层 ——
    // 往下找的话我们说"有",server 说"没有",屏幕上还是一条都跳不出来。
    const dir = await tmpDir('lsp-cdb-deep-')
    await mkdir(join(dir, 'build'), { recursive: true })
    await writeFile(join(dir, 'build', 'compile_commands.json'), '[]', 'utf-8')
    const spec = { ...testSpec('clangd'), compileDb: { markers: ['compile_commands.json'], hint: 'h' } }
    expect(missingCompileDb(spec, dir)?.kind).toBe('no-compile-db')
  })

  it('★ 只看 root 这一层:marker 在**上级目录**里也仍然算缺', async () => {
    // 分辨力:往上找的实现会把一个无关上级目录里的 compile_commands.json 当成这个
    // 工程的,然后这句该说的话就不说了。
    const dir = await tmpDir('lsp-cdb-up-')
    await mkdir(join(dir, 'sub'), { recursive: true })
    await writeFile(join(dir, 'compile_commands.json'), '[]', 'utf-8')
    const spec = { ...testSpec('clangd'), compileDb: { markers: ['compile_commands.json'], hint: 'h' } }
    expect(missingCompileDb(spec, join(dir, 'sub'))?.kind).toBe('no-compile-db')
  })

  it('★ 带 `*` 的 marker 走 readdir,不是裸 existsSync', async () => {
    // 分辨力:裸 `existsSync(join(root, '*.json'))` **永远是 false**(2026-10-21 在
    // rootMarkers 上踩过同一个坑)。表现不是报错,是这句话无条件说出口 —— 明明有
    // 编译数据库,却天天提示他没有。
    const dir = await tmpDir('lsp-cdb-glob-')
    await writeFile(join(dir, 'foo.compdb.json'), '[]', 'utf-8')
    const spec = { ...testSpec('x'), compileDb: { markers: ['*.compdb.json'], hint: 'h' } }
    expect(missingCompileDb(spec, dir)).toBeNull()
    // 对照组:同一条 glob,目录里没有匹配的文件时照样算缺(证明上一句不是无条件 null)。
    const empty = await tmpDir('lsp-cdb-glob-empty-')
    expect(missingCompileDb(spec, empty)?.kind).toBe('no-compile-db')
  })
})

describe('askServers —— degraded 只在一条结果都没有时才说', () => {
  const cdbSpec = (id: string): LspServerSpec => ({
    ...testSpec(id),
    compileDb: { markers: ['compile_commands.json'], hint: '跑一次 bear -- make' }
  })

  it('★ 跳出结果了 → problems 里没有 no-compile-db(正确但没用的噪音,每次跳转都来一遍)', async () => {
    h.root = await tmpDir('lsp-degraded-found-') // 真目录,里面**没有** compile_commands.json
    const site = siteWith([cdbSpec('clangd')], { clangd: {} as unknown as LspClient })
    const out = await askServers<string>(site, { supports: () => true, run: async () => ['一处定义'] })
    expect(out.items).toEqual(['一处定义'])
    expect(out.problems).toEqual([])
  })

  it('★ 一条都没跳出来 + root 下没有编译数据库 → 把那条说出口', async () => {
    h.root = await tmpDir('lsp-degraded-empty-')
    const site = siteWith([cdbSpec('clangd')], { clangd: {} as unknown as LspClient })
    const out = await askServers<string>(site, { supports: () => true, run: async () => [] })
    // 分辨力:这正是"退化成单文件模式"的样子 —— server 答了,答案是空的,`answered`
    // 里有它。判据写成 `answered.length === 0` 的实现在这里**永远不说话**。
    expect(out.answered).toEqual(['clangd'])
    expect(out.items).toEqual([])
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0]).toMatchObject({ kind: 'no-compile-db', serverId: 'clangd', hint: '跑一次 bear -- make' })
  })

  it('一条都没跳出来、但 root 下**有**编译数据库 → 不说(对照组)', async () => {
    h.root = await tmpDir('lsp-degraded-has-')
    await writeFile(join(h.root, 'compile_commands.json'), '[]', 'utf-8')
    const site = siteWith([cdbSpec('clangd')], { clangd: {} as unknown as LspClient })
    const out = await askServers<string>(site, { supports: () => true, run: async () => [] })
    expect(out.problems).toEqual([])
  })

  it('server 抛出来的那一档不带 degraded —— 已经有确切原因了,再追一句是把人往错方向指', async () => {
    h.root = await tmpDir('lsp-degraded-throw-')
    const site = siteWith([cdbSpec('clangd')], { clangd: {} as unknown as LspClient })
    const out = await askServers<string>(site, {
      supports: () => true,
      run: async () => {
        throw new Error('clangd 崩了')
      }
    })
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0].kind).not.toBe('no-compile-db')
  })

  it('两个 server、只有一个带 compileDb → 只报那一个的(另一个没这个概念)', async () => {
    h.root = await tmpDir('lsp-degraded-mixed-')
    const site = siteWith([cdbSpec('clangd'), testSpec('plain')], {
      clangd: {} as unknown as LspClient,
      plain: {} as unknown as LspClient
    })
    const out = await askServers<string>(site, { supports: () => true, run: async () => [] })
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0]).toMatchObject({ kind: 'no-compile-db', serverId: 'clangd' })
  })
})
