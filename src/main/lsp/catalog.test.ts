// catalog.ts 的单测。用 `node:os.tmpdir()` 造真目录/真文件,不 mock fs ——
// findRoot / resolveCommand 的全部意义都在"真的查文件系统",mock 掉就是在测 mock。

import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LspServerSpec } from '../../shared/lsp'
import { builtinSpecs, findRoot, languageIdFor, loadSpecFile, mergeSpecs, resolveCommand, specsForFile } from './catalog'
import { knownServers } from './known'

const REAL_PATH = process.env['PATH']
const dirsToClean: string[] = []

afterEach(async () => {
  process.env['PATH'] = REAL_PATH
  await Promise.all(dirsToClean.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tmpDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  dirsToClean.push(d)
  return d
}

function spec(partial: Partial<LspServerSpec> & Pick<LspServerSpec, 'id'>): LspServerSpec {
  return {
    name: partial.id,
    languages: ['x'],
    fileMatch: ['.x'],
    rootMarkers: [],
    command: { argv: ['x-lsp'] },
    ...partial,
  }
}

describe('builtinSpecs —— 内置条目', () => {
  it('纯数据,不读盘:连续两次调用形状一致但不是同一个引用', () => {
    const a = builtinSpecs()
    const b = builtinSpecs()
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
  })

  it('至少有 typescript / sourcekit / gopls 三个,形状对得上方案 §3.3', () => {
    const specs = builtinSpecs()
    const ts = specs.find((s) => s.id === 'typescript')
    expect(ts?.fileMatch).toEqual(expect.arrayContaining(['.ts', '.tsx', '.js', '.jsx']))
    expect(ts?.command.argv).toEqual(['typescript-language-server', '--stdio'])
    // ⚠️ `extraPkgs` 不是可省略的细节,见 shared/lsp.ts 对它的注释:单装主包的话
    // server 起得来、回答全是空的。这条断言钉的就是"别手滑把它删了"。
    // ⚠️ 那个 `@5` 同样是断言的一部分:不限版本的话 npm 会装 TypeScript 7(没有
    //    `lib/tsserver.js`),server 起来就死。理由写在 catalog.ts 那条条目的注释里。
    expect(ts?.install).toEqual({
      kind: 'npm',
      pkg: 'typescript-language-server',
      extraPkgs: ['typescript@5']
    })

    const sk = specs.find((s) => s.id === 'sourcekit')
    expect(sk?.fileMatch).toEqual(['.swift'])
    expect(sk?.rootMarkers).toEqual(expect.arrayContaining(['Package.swift', 'compile_commands.json', 'buildServer.json']))
    expect(sk?.command.argv).toEqual(['sourcekit-lsp'])
    expect(sk?.install?.kind).toBe('system')

    const gopls = specs.find((s) => s.id === 'gopls')
    expect(gopls?.fileMatch).toEqual(['.go'])
    expect(gopls?.rootMarkers).toEqual(['go.mod'])
  })
})

describe('specsForFile —— 多个 server 认领同一个文件(§3.4)', () => {
  it('两个 spec 都收 .ts 后缀 → 都要回来,不是只回第一个', () => {
    const tsLike = spec({ id: 'typescript', fileMatch: ['.ts', '.tsx'] })
    const linter = spec({ id: 'eslint', fileMatch: ['.ts', '.tsx', '.js'] })
    const other = spec({ id: 'gopls', fileMatch: ['.go'] })
    const got = specsForFile([tsLike, linter, other], '/proj/src/App.ts')
    expect(got.map((s) => s.id).sort()).toEqual(['eslint', 'typescript'])
  })

  it('glob 条目(含 *)也要认', () => {
    const jest = spec({ id: 'jest-only', fileMatch: ['*.test.ts'] })
    expect(specsForFile([jest], '/proj/src/App.test.ts')).toHaveLength(1)
    expect(specsForFile([jest], '/proj/src/App.ts')).toHaveLength(0)
  })

  it('没人认领 → 空数组,不是 null/undefined', () => {
    const only = spec({ id: 'gopls', fileMatch: ['.go'] })
    expect(specsForFile([only], '/proj/src/main.rs')).toEqual([])
  })
})

describe('mergeSpecs —— 三层覆盖语义(§3.2)', () => {
  it('同 id 后面盖前面(整条替换)', () => {
    const builtin = [spec({ id: 'typescript', command: { argv: ['typescript-language-server', '--stdio'] } })]
    const user = [spec({ id: 'typescript', command: { argv: ['my-custom-ts-lsp'] } })]
    const merged = mergeSpecs([builtin, user])
    expect(merged).toHaveLength(1)
    expect(merged[0]?.command.argv).toEqual(['my-custom-ts-lsp'])
  })

  it('不同 id 并存', () => {
    const builtin = [spec({ id: 'typescript' }), spec({ id: 'gopls' })]
    const project = [spec({ id: 'rust-analyzer' })]
    const merged = mergeSpecs([builtin, project])
    expect(merged.map((s) => s.id).sort()).toEqual(['gopls', 'rust-analyzer', 'typescript'])
  })

  it('顺序稳定:同 id 被覆盖时不挪位置,只换内容', () => {
    const builtin = [spec({ id: 'a' }), spec({ id: 'b' }), spec({ id: 'c' })]
    const user = [spec({ id: 'b', name: 'B-用户版' })]
    const merged = mergeSpecs([builtin, user])
    expect(merged.map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(merged[1]?.name).toBe('B-用户版')
  })
})

describe('loadSpecFile —— 读用户/项目层配置', () => {
  it('文件不存在 → specs 空、added 也空、errors 也空(这是最常见的正常状态,不是错误)', async () => {
    const dir = await tmpDir('lsp-catalog-')
    const result = await loadSpecFile(join(dir, 'does-not-exist.json'))
    // ⚠️ `added` 是后补的字段(§3.2 扩容):这条原来只断言 { specs, errors },
    // loadSpecFile 多返回一个字段之后在这里变红 —— 不是行为坏了,是断言没跟上形状。
    expect(result).toEqual({ specs: [], added: [], errors: [] })
  })

  it('JSON 语法错 → errors 非空,**不抛**', async () => {
    const dir = await tmpDir('lsp-catalog-')
    const file = join(dir, 'bad.json')
    await writeFile(file, '{ not valid json ,,, ')
    const result = await loadSpecFile(file)
    expect(result.specs).toEqual([])
    expect(result.errors.length).toBeGreaterThan(0)
  })

  it('JSON 合法但字段缺了 → errors 说清是哪一条(带 index 和/或 id)', async () => {
    const dir = await tmpDir('lsp-catalog-')
    const file = join(dir, 'missing-field.json')
    await writeFile(
      file,
      JSON.stringify([
        { id: 'ok', name: 'OK', languages: ['x'], fileMatch: ['.x'], rootMarkers: [], command: { argv: ['x'] } },
        { id: 'broken', name: 'Broken' /* 缺 languages/fileMatch/rootMarkers/command */ },
      ])
    )
    const result = await loadSpecFile(file)
    expect(result.specs).toHaveLength(1)
    expect(result.specs[0]?.id).toBe('ok')
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('broken')
  })

  it('支持 { servers: [...] } 包装形状', async () => {
    const dir = await tmpDir('lsp-catalog-')
    const file = join(dir, 'wrapped.json')
    await writeFile(
      file,
      JSON.stringify({
        servers: [{ id: 'ok', name: 'OK', languages: ['x'], fileMatch: ['.x'], rootMarkers: [], command: { argv: ['x'] } }],
      })
    )
    const result = await loadSpecFile(file)
    expect(result.specs).toHaveLength(1)
    expect(result.errors).toEqual([])
  })
})

describe('findRoot —— §5 root 判定', () => {
  it('命中最近的那个(嵌套 tsconfig 要能分辨)', async () => {
    const projectRoot = await tmpDir('lsp-root-')
    await writeFile(join(projectRoot, 'tsconfig.json'), '{}')
    const nested = join(projectRoot, 'packages', 'app')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'tsconfig.json'), '{}')
    const file = join(nested, 'src', 'index.ts')
    await mkdir(join(nested, 'src'), { recursive: true })
    await writeFile(file, '')

    const ts = spec({ id: 'typescript', rootMarkers: ['tsconfig.json'] })
    const root = await findRoot(ts, file, projectRoot)
    expect(root).toBe(nested) // 近的那个赢,不是仓库根那个
  })

  it('一个都没命中 → null(生成式项目的常态,不是异常)', async () => {
    const projectRoot = await tmpDir('lsp-root-')
    const dir = join(projectRoot, 'macos', 'SelenaWidget')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'Widget.swift')
    await writeFile(file, '')

    const sk = spec({ id: 'sourcekit', rootMarkers: ['Package.swift', 'compile_commands.json'] })
    const root = await findRoot(sk, file, projectRoot)
    expect(root).toBeNull()
  })

  it('不许越过 projectRoot:marker 放在 projectRoot 的上级,不能被选中', async () => {
    const outer = await tmpDir('lsp-root-outer-')
    const projectRoot = join(outer, 'project')
    await mkdir(projectRoot, { recursive: true })
    // 故意在 projectRoot 的上一级造一个假 marker —— 如果实现越界上爬,这个会被误选
    await writeFile(join(outer, 'tsconfig.json'), '{ "fake": "should not be picked" }')
    const nested = join(projectRoot, 'src')
    await mkdir(nested, { recursive: true })
    const file = join(nested, 'index.ts')
    await writeFile(file, '')

    const ts = spec({ id: 'typescript', rootMarkers: ['tsconfig.json'] })
    const root = await findRoot(ts, file, projectRoot)
    expect(root).toBeNull() // projectRoot 本身和它内部都没有 tsconfig.json,外面那个不算
  })

  it('projectRoot 本身就是命中点时也要认(边界含在内)', async () => {
    const projectRoot = await tmpDir('lsp-root-')
    await writeFile(join(projectRoot, 'go.mod'), 'module x\n')
    const nested = join(projectRoot, 'cmd', 'server')
    await mkdir(nested, { recursive: true })
    const file = join(nested, 'main.go')
    await writeFile(file, '')

    const gopls = spec({ id: 'gopls', rootMarkers: ['go.mod'] })
    const root = await findRoot(gopls, file, projectRoot)
    expect(root).toBe(projectRoot)
  })

  it('rootMarkers 为空数组 → 直接 null,不查文件系统', async () => {
    const projectRoot = await tmpDir('lsp-root-')
    const file = join(projectRoot, 'a.json')
    await writeFile(file, '{}')
    const noRoot = spec({ id: 'json', rootMarkers: [] })
    expect(await findRoot(noRoot, file, projectRoot)).toBeNull()
  })

  it('glob rootMarkers(带 * 的,比如 *.csproj)真的靠 readdir 匹配,不是 existsSync 字面量', async () => {
    // 这是这一轮自己抓出来的 bug:hasMarker 原来写的是
    // `existsSync(join(dir, '*.csproj'))`,这句话在任何文件系统上都恒为 false
    // (没有哪个文件字面量叫 '*.csproj'),而且不报错 —— 只是悄悄把 C# / Haskell /
    // OCaml 这类"文件名不固定、只能用 glob 认领"的语言全部退到 `.git` 那一档。
    //
    // 分辨力:把 catalog.ts 的 hasMarker 改回"只走 existsSync 字面量"(去掉 glob
    // 分支)手动跑过一次 —— 这条确实会变红(Foo.csproj 找不到,root 退到 null,
    // 因为这条 rootMarkers 里压根没放 '.git' 兜底)。改回来之后手动验证过是绿的。
    const projectRoot = await tmpDir('lsp-root-glob-')
    await writeFile(join(projectRoot, 'Foo.csproj'), '<Project />')
    const nested = join(projectRoot, 'src')
    await mkdir(nested, { recursive: true })
    const file = join(nested, 'Program.cs')
    await writeFile(file, '')

    const csharp = spec({ id: 'csharp', rootMarkers: ['*.sln', '*.csproj'] })
    const root = await findRoot(csharp, file, projectRoot)
    expect(root).toBe(projectRoot)
  })
})

// ── P1-b:生成式 Swift 工程的 root(§5.1)──────────────────────────────────────
//
// 用的是**真的内置 sourcekit 条目**,不是手搭的 spec —— 这一组钉的就是"那四个名字真的
// 写进条目里了",手搭 rootMarkers 的用例换一个数据就测不到了。
describe('findRoot —— sourcekit 在生成式 Xcode 工程上', () => {
  const sourcekit = (): LspServerSpec => builtinSpecs().find((s) => s.id === 'sourcekit')!

  async function tree(files: string[]): Promise<{ projectRoot: string; file: string }> {
    const projectRoot = await tmpDir('lsp-root-swift-')
    const dir = join(projectRoot, 'ios', 'Selena', 'Model')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'ChatLines.swift')
    await writeFile(file, '')
    for (const f of files) {
      const abs = join(projectRoot, f)
      await mkdir(dirname(abs), { recursive: true })
      // `.xcodeproj` / `.xcworkspace` 真身是**目录**不是文件;用 mkdir 造才和真实工程
      // 一样 —— 造成文件的话 `existsSync` 照样 true,那就等于没测到形状。
      if (abs.endsWith('.xcodeproj') || abs.endsWith('.xcworkspace')) await mkdir(abs, { recursive: true })
      else await writeFile(abs, '')
    }
    return { projectRoot, file }
  }

  it('★ 只有 xcodegen 的 project.yml(本仓 ios/ 就是这样)→ 判得出 root', async () => {
    // 分辨力:P1-b 之前这条是**红**的 —— 条目里只有 Package.swift / compile_commands.json
    // / buildServer.json 三条,本仓一个都不命中,root 回 null,整条 Swift 跳转不可用。
    // 当时的结论是"只能让项目层自己指定 root",那是把通用缺口写成了本项目的配置负担。
    const { projectRoot, file } = await tree(['ios/project.yml'])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBe(join(projectRoot, 'ios'))
  })

  it('.xcodeproj(目录)也算 —— 而且命中的是最近的那一层', async () => {
    const { projectRoot, file } = await tree(['ios/Selena.xcodeproj'])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBe(join(projectRoot, 'ios'))
  })

  it('.xcworkspace 也算', async () => {
    const { projectRoot, file } = await tree(['ios/Selena.xcworkspace'])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBe(join(projectRoot, 'ios'))
  })

  it('Tuist 的 Project.swift 也算', async () => {
    const { projectRoot, file } = await tree(['ios/Project.swift'])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBe(join(projectRoot, 'ios'))
  })

  it('SwiftPM 的 Package.swift 仍然算(P1-b 不许把原来三条弄丢)', async () => {
    const { projectRoot, file } = await tree(['ios/Package.swift'])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBe(join(projectRoot, 'ios'))
  })

  it('★ 对照组:一个标记都不放 → 仍然 null(证明上面几条是标记的功劳,不是无条件命中)', async () => {
    const { projectRoot, file } = await tree([])
    expect(await findRoot(sourcekit(), file, projectRoot)).toBeNull()
  })

  it('★ root 判出来了 ≠ 跳得动:这一层**不**替编译数据库表态', async () => {
    // 两道闸是独立的。xcodegen 工程判出 root 之后 sourcekit-lsp 照样起得来、握得上手,
    // 但没有 BSP 就拿不到编译参数,跨文件跳转静默空手而归 —— 那件事归 `missingCompileDb`
    // (ask.test.ts 那一组)。这条钉的是"别把两件事合成一件":条目里 compileDb 的
    // markers 不在 rootMarkers 里,所以有 project.yml 没 buildServer.json 时,
    // root 是有的、compileDb 是缺的。
    const { projectRoot, file } = await tree(['ios/project.yml'])
    const sk = sourcekit()
    expect(await findRoot(sk, file, projectRoot)).toBe(join(projectRoot, 'ios'))
    expect(sk.compileDb?.markers).toEqual(['compile_commands.json', 'buildServer.json'])
    // ⚠️ 两张表**有交集**(`buildServer.json` 既标工程根又供编译参数),但不是同一张:
    //    生成器的声明文件只标根,一个编译参数都不提供。`compileDb.markers` 要是被写成
    //    `rootMarkers` 的别名,xcodegen 工程就会被判成"有编译数据库",而那正是它没有的
    //    东西 —— 于是跨文件跳不动,却一句解释都没有。
    for (const m of ['project.yml', 'Project.swift', '*.xcodeproj', '*.xcworkspace']) {
      expect(sk.rootMarkers).toContain(m)
      expect(sk.compileDb?.markers).not.toContain(m)
    }
  })
})

describe('resolveCommand —— §3.3 四档发现链', () => {
  it('managed 和 project 同时存在 → 必须选 managed(优先级最高)', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')

    const managedBin = join(userDataDir, 'lsp', 'typescript', 'bin')
    await mkdir(managedBin, { recursive: true })
    const managedExe = join(managedBin, 'typescript-language-server')
    await writeFile(managedExe, '#!/bin/sh\necho managed\n', { mode: 0o755 })

    const projectBin = join(root, 'node_modules', '.bin')
    await mkdir(projectBin, { recursive: true })
    await writeFile(join(projectBin, 'typescript-language-server'), '#!/bin/sh\necho project\n', { mode: 0o755 })

    const ts = spec({ id: 'typescript', command: { argv: ['typescript-language-server', '--stdio'] } })
    const result = await resolveCommand(ts, { userDataDir, root })
    expect(result?.from).toBe('managed')
    // ⚠️ 要 realpath 一下再比:managed 档出来的 argv[0] 是解过软链的(见 catalog.ts `realBin`),
    //    而 macOS 上 `os.tmpdir()` 回的 `/var/folders/…` 里,`/var` 本身就是指向
    //    `/private/var` 的软链 —— 直接拿 `managedExe` 比,这条在 Linux 上绿、在那台 mac 上红。
    expect(result?.argv).toEqual([realpathSync(managedExe), '--stdio'])
  })

  it('★ managed 是指向解包目录的软链 → argv[0] 必须是解过链的真身(mac 上伴随文件才找得到)', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')

    // 照着 download 档装完的样子摆:真身和它的伴随文件在 pkg-tmp 里,bin/ 里只有一条软链。
    const payload = join(userDataDir, 'lsp', 'lua-like', 'pkg-tmp', 'pkg', 'bin')
    await mkdir(payload, { recursive: true })
    const realExe = join(payload, 'lua-like-bin')
    await writeFile(realExe, '#!/bin/sh\necho real\n', { mode: 0o755 })
    await writeFile(join(payload, 'main.lua'), '-- 伴随文件\n')

    const managedBin = join(userDataDir, 'lsp', 'lua-like', 'bin')
    await mkdir(managedBin, { recursive: true })
    await symlink(realExe, join(managedBin, 'lua-like-bin'))

    const s = spec({ id: 'lua-like', command: { argv: ['lua-like-bin'] } })
    const result = await resolveCommand(s, { userDataDir, root })
    expect(result?.from).toBe('managed')
    expect(result?.argv[0]).toBe(realpathSync(realExe))
    // 这才是这条用例真正守的东西:argv[0] 的同级目录里**有**那个伴随文件。
    // 停在 `<dir>/bin/` 那条链上的话这里是空的 —— 正是 mac 上 88ms 就死的那个现场。
    expect(existsSync(join(dirname(result?.argv[0] as string), 'main.lua'))).toBe(true)
  })

  // 这条钉的是一个**已知且刻意留着的取舍**,不是期望行为的宣言:
  // `existsSync` 跟着软链走,断链回 false ⇒ 整条 managed 档落空、静默改用下一档。
  // 用户装的那份坏掉之后会神不知鬼不觉地跑全局那个。要改得动上面那道闸,是另一个决定。
  // 钉在这里是为了:哪天有人改了闸,这条会红,逼他看见自己改的是这个语义。
  it('★ managed 是条断链(指向的东西被删了)→ 当前行为:落空、掉到 project 档', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')

    const managedBin = join(userDataDir, 'lsp', 'broken', 'bin')
    await mkdir(managedBin, { recursive: true })
    const link = join(managedBin, 'broken-bin')
    await symlink(join(userDataDir, 'lsp', 'broken', 'pkg-tmp', '没了'), link)

    // 下一档(project)备着一个能用的 —— 就是它会被静默选中。
    const projectBin = join(root, 'node_modules', '.bin')
    await mkdir(projectBin, { recursive: true })
    const projectExe = join(projectBin, 'broken-bin')
    await writeFile(projectExe, '#!/bin/sh\necho project\n', { mode: 0o755 })

    const s = spec({ id: 'broken', command: { argv: ['broken-bin'] } })
    const result = await resolveCommand(s, { userDataDir, root })
    expect(result?.from).toBe('project')
    expect(result?.argv[0]).toBe(projectExe)
    // 分辨力:链确实是建出来了的(lstat 看得见),只是目标没了 —— 挡的是"用例其实没造出断链"。
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(existsSync(link)).toBe(false)
  })

  it('没有 managed,只有 project → 选 project', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')
    const projectBin = join(root, 'node_modules', '.bin')
    await mkdir(projectBin, { recursive: true })
    const projectExe = join(projectBin, 'typescript-language-server')
    await writeFile(projectExe, '#!/bin/sh\necho project\n', { mode: 0o755 })

    const ts = spec({ id: 'typescript', command: { argv: ['typescript-language-server', '--stdio'] } })
    const result = await resolveCommand(ts, { userDataDir, root })
    expect(result?.from).toBe('project')
    expect(result?.argv).toEqual([projectExe, '--stdio'])
  })

  it('managed/project 都没有,PATH 里有 → 选 global', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')
    const pathDir = await tmpDir('lsp-path-')
    const globalExe = join(pathDir, 'typescript-language-server')
    await writeFile(globalExe, '#!/bin/sh\necho global\n', { mode: 0o755 })
    process.env['PATH'] = pathDir

    const ts = spec({ id: 'typescript', command: { argv: ['typescript-language-server', '--stdio'] } })
    const result = await resolveCommand(ts, { userDataDir, root })
    expect(result?.from).toBe('global')
    expect(result?.argv).toEqual([globalExe, '--stdio'])
  })

  it('四档全都没命中 → null(= 没装,不是报错)', async () => {
    const userDataDir = await tmpDir('lsp-ud-')
    const root = await tmpDir('lsp-root-')
    process.env['PATH'] = await tmpDir('lsp-path-empty-') // 一个空目录,保证 PATH 上也找不到

    const ghost = spec({ id: 'no-such-server-anywhere', command: { argv: ['definitely-not-a-real-binary-xyz'] } })
    const result = await resolveCommand(ghost, { userDataDir, root })
    expect(result).toBeNull()
  })
})

describe('languageIdFor —— §3.5 独立于 Monaco 的 languageId 映射', () => {
  it('.tsx → typescriptreact(不是 Monaco 那套,也不是直接等于 .ts 的 typescript)', () => {
    const ts = builtinSpecs().find((s) => s.id === 'typescript')!
    expect(languageIdFor(ts, '/proj/src/App.tsx')).toBe('typescriptreact')
    expect(languageIdFor(ts, '/proj/src/index.ts')).toBe('typescript')
    expect(languageIdFor(ts, '/proj/src/index.js')).toBe('javascript')
  })

  it('.swift → swift', () => {
    const sk = builtinSpecs().find((s) => s.id === 'sourcekit')!
    expect(languageIdFor(sk, '/proj/ios/App.swift')).toBe('swift')
  })

  it('认不出的后缀,或这个 spec 根本不认领这个 languageId → null', () => {
    const ts = builtinSpecs().find((s) => s.id === 'typescript')!
    expect(languageIdFor(ts, '/proj/ios/App.swift')).toBeNull() // 后缀对应 swift,ts 不认
    expect(languageIdFor(ts, '/proj/README.md')).toBeNull() // 表里压根没有 .md
  })

  it('EXT_LANGUAGE_ID 扩充 —— clangd 一条认四种:.c/.cpp/.m/.mm 各自映射对,不是全退成 c', () => {
    const clangd = knownServers().find((k) => k.spec.id === 'clangd')!.spec
    expect(languageIdFor(clangd, '/proj/a.c')).toBe('c')
    expect(languageIdFor(clangd, '/proj/a.cpp')).toBe('cpp')
    expect(languageIdFor(clangd, '/proj/a.m')).toBe('objective-c')
    expect(languageIdFor(clangd, '/proj/a.mm')).toBe('objective-cpp')
  })

  it('EXT_LANGUAGE_ID 扩充 —— css 一条认三种:.scss/.less 不退成 css(满屏假语法错误)', () => {
    const css = knownServers().find((k) => k.spec.id === 'css')!.spec
    expect(languageIdFor(css, '/proj/a.scss')).toBe('scss')
    expect(languageIdFor(css, '/proj/a.less')).toBe('less')
  })

  it('EXT_LANGUAGE_ID 扩充 —— texlab 一条认三种:.tex→latex,.bib→bibtex(两套完全不同的语法)', () => {
    const texlab = knownServers().find((k) => k.spec.id === 'texlab')!.spec
    expect(languageIdFor(texlab, '/proj/a.tex')).toBe('latex')
    expect(languageIdFor(texlab, '/proj/a.bib')).toBe('bibtex')
  })
})
