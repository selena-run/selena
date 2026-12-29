// install.ts 的单测 —— LSP server 安装器,控制面和 VM 节点共用同一份(见该文件头注释
// 的三条纪律:隔离 / 装完复核 / 失败不留半成品)。
//
// 真实临时目录(`mkdtemp`),不 mock `node:fs`:这个文件的全部意义就是"真的建目录、
// 真的写 package.json、真的建软链、真的靠 resolveCommand 复核",mock 掉 fs 只会测到 mock。
//
// 唯一换掉的是 `runNpm`(deps.runNpm 这个替身入口本身就是为单测开的):真 npm 跑一遍
// 装 typescript-language-server 要 21 秒还要联网,这种用例进不了这个仓库。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  LspDownloadAsset,
  LspInstallProgress,
  LspRuntimeNeed,
  LspRuntimeTrouble,
  LspServerSpec,
  LspToolchain
} from '../../shared/lsp'
import { LSP_RUNTIMES, LSP_TOOLCHAINS } from '../../shared/lsp'
import {
  installDir,
  installInflight,
  installServer,
  isInstallable,
  needOf,
  probeRuntimes,
  probeToolchains,
  resolveRuntimeBin,
  runtimeSatisfied,
  versionAtLeast,
  __testing,
  type LspRuntimeProbe,
  type RunNpm,
  type RunTool
} from './install'

const dirsToClean: string[] = []
afterEach(async () => {
  await Promise.all(dirsToClean.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tmpDir(prefix: string): Promise<string> {
  // realpath:macOS 的 tmpdir 在 /var 下,/var → /private/var 是软链。install 给的 resolvedPath
  // 是 realpath 过的,用例拿软链路径去拼期望值就对不上(Mac 上 2 条红,Linux 上 tmpdir 不是软链所以绿)。
  const d = realpathSync(await mkdtemp(join(tmpdir(), prefix)))
  dirsToClean.push(d)
  return d
}

/** 默认命令名跟着 id 走(`<id>-bin`),免得不同用例的"包里有没有这个可执行文件"互相串。 */
function spec(partial: Partial<LspServerSpec> & Pick<LspServerSpec, 'id'>): LspServerSpec {
  return {
    name: partial.id,
    languages: ['x'],
    fileMatch: ['.x'],
    rootMarkers: [],
    command: { argv: [`${partial.id}-bin`] },
    ...partial,
  }
}

/** 哪条用例配了它,就是在断言"npm 压根没被跑起来" —— 真跑到这儿测试直接炸给你看,比事后数调用次数更直接。 */
const neverRunNpm: RunNpm = () => {
  throw new Error('这条用例不该跑到真的调用 npm 这一步')
}

/** npm "成功"但在 cwd/node_modules/.bin 下什么都不写 —— 复现"退出码 0,但包里没有这个可执行文件"。 */
const emptySuccessRunNpm: RunNpm = async () => ({ code: 0, tail: '' })

/** npm 真的把 `cmd` 写进 `<cwd>/node_modules/.bin/`,并记下每次调用收到的 args/cwd。 */
function writingRunNpm(cmd: string, calls: Array<{ args: string[]; cwd: string }>): RunNpm {
  return async (args, cwd) => {
    calls.push({ args, cwd })
    const binDir = join(cwd, 'node_modules', '.bin')
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, cmd), '#!/bin/sh\necho ok\n')
    return { code: 0, tail: '' }
  }
}

/** 同上,但真的让出一段事件循环再落盘 —— 用来让"并发第二次调用"落在第一次还没完工的窗口里。 */
function delayedWritingRunNpm(cmd: string, delayMs: number, calls: Array<{ args: string[]; cwd: string }>): RunNpm {
  return async (args, cwd) => {
    calls.push({ args, cwd })
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    const binDir = join(cwd, 'node_modules', '.bin')
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, cmd), '')
    return { code: 0, tail: '' }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ★★ 复核那一步(文件头纪律 ②)—— 不信 npm 的退出码
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— 复核那一步,不信退出码', () => {
  it('★★ npm 退出码 0 但没产生任何 bin ⇒ ok=false,error 说清"包里没有叫 X 的可执行文件"', async () => {
    const userDataDir = await tmpDir('lsp-install-verify-')
    const s = spec({
      id: 'ghost-server',
      command: { argv: ['ghost-bin'] },
      install: { kind: 'npm', pkg: 'ghost-pkg' },
    })

    const outcome = await installServer(s, { userDataDir, runNpm: emptySuccessRunNpm })

    expect(outcome.ok).toBe(false)
    // 分辨力:只信退出码的实现这里会是 ok:true —— npm "成功"了,但包里压根没有这个可执行
    // 文件,而这正是文件头 ⚠️ 注释点名的"typescript-language-server 单装主包"那类坏法的
    // 简化版(这里直接让 bin 完全缺席,效果等价:发现链接不上任何真东西)。
    expect(outcome.error).toContain('没有叫')
    expect(outcome.error).toContain('ghost-bin')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★★ 成功路径的完整形状
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— 成功路径的完整形状', () => {
  it('★★ ok、resolvedPath 是 managed 档(不是 node_modules 里那份)、软链真存在、phase 序列完整', async () => {
    const userDataDir = await tmpDir('lsp-install-ok-')
    const s = spec({
      id: 'ts-like',
      command: { argv: ['ts-like-bin', '--stdio'] },
      install: { kind: 'npm', pkg: 'ts-like-pkg' },
    })
    const calls: Array<{ args: string[]; cwd: string }> = []
    const runNpm = writingRunNpm('ts-like-bin', calls)
    const progress: Array<LspInstallProgress['phase']> = []

    const outcome = await installServer(s, {
      userDataDir,
      runNpm,
      onProgress: (p) => progress.push(p.phase),
    })

    expect(outcome.ok).toBe(true)
    const managedBin = join(userDataDir, 'lsp', 'ts-like', 'bin', 'ts-like-bin')
    const projectBin = join(userDataDir, 'lsp', 'ts-like', 'node_modules', '.bin', 'ts-like-bin')
    // ⚠️ 这条挡的是"安装器自作主张另选一条发现链" —— `resolvedPath` 必须是**从 managed 档
    //    走出来的那条**(即 `<dir>/bin/<cmd>` 解完软链之后的真身),而不是别的档碰巧找到的。
    //    注意它**不等于** `managedBin`:`resolveCommand` 会把 managed 档 realpath 一次,
    //    让 argv[0] 落进真实的包目录(见 catalog.ts `realBin` 的注释 —— 那是 mac 上
    //    lua-language-server 找不到 main.lua 那个 bug 的修复)。
    expect(outcome.resolvedPath).toBe(realpathSync(managedBin))
    expect(existsSync(managedBin)).toBe(true)
    expect(readlinkSync(managedBin)).toBe(projectBin)
    // preparing → installing → linking → done,一步都不能少、也不能乱序。
    expect(progress).toEqual(['preparing', 'installing', 'linking', 'done'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★★ 三种"装不了"各说各的话
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— 装不了的三种,各有各的话', () => {
  it('★★ 缺席 / system / 上游缺这台机器的构建 三条 error 互不相同,两条 hint 都原样带着,且全程没碰 npm', async () => {
    const userDataDir = await tmpDir('lsp-install-uninstallable-')
    const noInstall = spec({ id: 'no-install' })
    const systemOnly = spec({ id: 'system-only', install: { kind: 'system', hint: 'brew install fake-tool' } })
    // ⚠️ download 档的第三种"装不了"**不是"还没实现"**,是「上游不出这台机器的构建」——
    //    clangd 没有 linux-arm64、serve-d 两个 OS 都只有 x86_64,这是常态不是意外。
    //    这里给的产物只有 linux-x64,而机器报 darwin-arm64。
    const downloadElsewhere = spec({
      id: 'download-elsewhere',
      install: {
        kind: 'download',
        assets: {
          'linux-x64': { url: 'https://example.invalid/x.tar.gz', sha256: 'a'.repeat(64), unpack: 'tar.gz' }
        },
        hint: 'brew install fake-dl'
      }
    })

    const [rNone, rSystem, rDownload] = await Promise.all([
      installServer(noInstall, { userDataDir, runNpm: neverRunNpm }),
      installServer(systemOnly, { userDataDir, runNpm: neverRunNpm }),
      installServer(downloadElsewhere, {
        userDataDir,
        runNpm: neverRunNpm,
        platform: 'darwin-arm64',
        // 真去网上下就是测试的 bug,不是产品的 —— 这个 fetch 被调用一次就该红。
        fetchImpl: (() => {
          throw new Error('不该联网:这台机器根本没有产物')
        }) as unknown as typeof fetch
      })
    ])

    expect(rNone.ok).toBe(false)
    expect(rSystem.ok).toBe(false)
    expect(rDownload.ok).toBe(false)

    // 分辨力:合成一句"不支持安装"的实现,这三条 error 会长得一模一样。
    const errors = [rNone.error, rSystem.error, rDownload.error]
    expect(new Set(errors).size).toBe(3)

    // system 档最常见,hint 是用户唯一能照抄的东西 —— 不能被概括成一句笼统的拒绝。
    expect(rSystem.error).toContain('brew install fake-tool')

    // download 档缺产物时,这两样都得在:**哪台机器**缺(不然用户不知道换台机器就行)、
    // **还能怎么装**(hint 是他手上仅剩的那条路,吞掉它等于把人堵死)。
    expect(rDownload.error).toContain('darwin-arm64')
    expect(rDownload.error).toContain('brew install fake-dl')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 防重入
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— 防重入', () => {
  it('★★ 同一个 (userDataDir, serverId) 并发调两次:runNpm 只被调一次,两个 Promise 回同一个 outcome', async () => {
    const userDataDir = await tmpDir('lsp-install-inflight-')
    const s = spec({ id: 'dup-server', install: { kind: 'npm', pkg: 'dup-server-pkg' } })
    const calls: Array<{ args: string[]; cwd: string }> = []
    const runNpm = delayedWritingRunNpm('dup-server-bin', 15, calls)

    const p1 = installServer(s, { userDataDir, runNpm })
    const p2 = installServer(s, { userDataDir, runNpm })
    // dedupe 必须在"第二次调用发生的那一刻"就生效(两次调用都在 run() 第一次 await 之前
    // 的同步段里完成) —— 等两边都 settle 了再去问"只调了一次"没有意义,那时候已经太晚了。
    expect(installInflight(userDataDir, s.id)).toBe(true)

    const [o1, o2] = await Promise.all([p1, p2])

    // 分辨力:如果防重入被删掉(两次各自 run()),这里会是 2 —— 两个 `npm i --prefix`
    // 并发写同一个 node_modules,产物随机损坏,而且两边退出码都可能是 0。
    expect(calls).toHaveLength(1)
    // 同一个 outcome 对象,不是形状相同的两份拷贝:第二个调用方跟着第一次安装走,
    // 不是收到一句"正在装,稍后再试"。
    expect(o1).toBe(o2)
    expect(o1.ok).toBe(true)
    expect(installInflight(userDataDir, s.id)).toBe(false)
  })

  it('不同的 serverId 并发是允许的,互不相关,两次 runNpm 各跑各的', async () => {
    const userDataDir = await tmpDir('lsp-install-parallel-')
    const sa = spec({ id: 'server-a', install: { kind: 'npm', pkg: 'server-a-pkg' } })
    const sb = spec({ id: 'server-b', install: { kind: 'npm', pkg: 'server-b-pkg' } })
    const calls: Array<{ args: string[]; cwd: string }> = []
    const runA = writingRunNpm('server-a-bin', calls)
    const runB = writingRunNpm('server-b-bin', calls)

    const [oa, ob] = await Promise.all([
      installServer(sa, { userDataDir, runNpm: runA }),
      installServer(sb, { userDataDir, runNpm: runB }),
    ])

    expect(calls).toHaveLength(2)
    expect(oa.ok).toBe(true)
    expect(ob.ok).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★ extraPkgs 真的进了 npm 的参数
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— extraPkgs 真的进了 npm 的参数', () => {
  it('★ pkg@version 形式 + extraPkgs 原样出现在 args 里', async () => {
    const userDataDir = await tmpDir('lsp-install-extra-')
    const s = spec({
      id: 'ts-extra',
      install: { kind: 'npm', pkg: 'typescript-language-server', version: '4.0.0', extraPkgs: ['typescript', 'some-plugin'] },
    })
    const calls: Array<{ args: string[]; cwd: string }> = []
    // code:1 短路掉后面的软链/复核 —— 这条只关心"参数传对了没有",不关心装成不成。
    const runNpm: RunNpm = async (args, cwd) => {
      calls.push({ args, cwd })
      return { code: 1, tail: '' }
    }

    await installServer(s, { userDataDir, runNpm })

    expect(calls).toHaveLength(1)
    const args = calls[0]!.args
    // 分辨力:extraPkgs 被忽略的实现,这里就只有 typescript-language-server@4.0.0 一项——
    // server 照样起得来,回答却全是空的(见 shared/lsp.ts 对 extraPkgs 的注释)。
    expect(args).toContain('typescript-language-server@4.0.0')
    expect(args).toContain('typescript')
    expect(args).toContain('some-plugin')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★ npm 失败时不建软链
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— npm 失败时不建软链', () => {
  it('★ ok=false、error 里原样带着 npm 的 tail、bin 文件不存在(发现链落空 = 界面写"没装",那是真话)', async () => {
    const userDataDir = await tmpDir('lsp-install-fail-')
    const s = spec({ id: 'fail-server', install: { kind: 'npm', pkg: 'fail-server-pkg' } })
    const tailMsg = '某段 npm 错误:ENOTFOUND registry.npmjs.org'
    const runNpm: RunNpm = async () => ({ code: 1, tail: tailMsg })

    const outcome = await installServer(s, { userDataDir, runNpm })

    expect(outcome.ok).toBe(false)
    // 分辨力:概括成"安装失败"的实现这里不会包含原文,用户没法照着这句话去搜索引擎查。
    expect(outcome.error).toContain(tailMsg)
    expect(existsSync(join(installDir(userDataDir, s.id), 'bin', 'fail-server-bin'))).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★ 写了 package.json
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— 写了 package.json', () => {
  it('★ private:true、name 带 serverId —— 挡"npm --prefix 往上找到祖先 package.json"', async () => {
    const userDataDir = await tmpDir('lsp-install-pkgjson-')
    const s = spec({ id: 'pkgjson-server', install: { kind: 'npm', pkg: 'pkgjson-server-pkg' } })
    // npm 这一步成不成功不影响这条断言:package.json 在调用 npm 之前就已经写好了。
    const runNpm: RunNpm = async () => ({ code: 1, tail: '不关心' })

    await installServer(s, { userDataDir, runNpm })

    const pkgPath = join(installDir(userDataDir, s.id), 'package.json')
    expect(existsSync(pkgPath)).toBe(true)
    const pkg = JSON.parse(await readFile(pkgPath, 'utf-8'))
    expect(pkg.private).toBe(true)
    expect(pkg.name).toContain(s.id)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★ abort
// ─────────────────────────────────────────────────────────────────────────────

describe('installServer —— signal 提前 aborted', () => {
  it('调用前就 abort ⇒ 不该跑 npm,ok=false', async () => {
    const userDataDir = await tmpDir('lsp-install-abort-')
    // 必须真的配一个 install.kind:'npm',不然 run() 会在摸到 signal 之前就先因为
    // "这条条目没写怎么装"短路返回 —— 那样这条用例看起来绿了,其实压根没有测到 abort。
    const s = spec({ id: 'abort-server', install: { kind: 'npm', pkg: 'abort-server-pkg' } })
    const controller = new AbortController()
    controller.abort()

    const outcome = await installServer(s, { userDataDir, signal: controller.signal, runNpm: neverRunNpm })

    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('取消')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// download 档(§16)—— install.ts 这一层只管"挑产物 / 接发现链 / 不留半成品",
// 下载本身的细节(sha256 校验、五种 unpack、binPath 越界)已经在 download.test.ts 测过。
// 这里只验"装到这一层之后,结果长什么样"。
// ─────────────────────────────────────────────────────────────────────────────

/** 一份真实能通过 sha256 校验的 raw 产物 + 对应的 fetchImpl(真 Response,不联网)。 */
function rawAsset(content: Buffer, url = 'https://example.invalid/dl-bin'): {
  asset: LspDownloadAsset
  fetchImpl: typeof fetch
} {
  const sha256 = createHash('sha256').update(content).digest('hex')
  return {
    asset: { url, sha256, unpack: 'raw' },
    fetchImpl: (async () => new Response(content, { status: 200 })) as unknown as typeof fetch
  }
}

describe('installServer —— download 档:全程成功', () => {
  it('★★ bin 是软链(不是拷贝)、指向解包出来的真文件;resolvedPath 是 managed 档', async () => {
    const userDataDir = await tmpDir('lsp-install-dl-ok-')
    const content = Buffer.from('#!/bin/sh\necho download-ok\n')
    const { asset, fetchImpl } = rawAsset(content)
    const s = spec({
      id: 'dl-server',
      command: { argv: ['dl-server-bin'] },
      install: { kind: 'download', assets: { 'linux-x64': asset } }
    })

    const outcome = await installServer(s, { userDataDir, platform: 'linux-x64', fetchImpl })

    expect(outcome.ok).toBe(true)
    const managedBin = join(installDir(userDataDir, 'dl-server'), 'bin', 'dl-server-bin')
    // ★ mac 上那个 bug 的回归闸(2026-10-22):`resolvedPath` 必须是**解包目录里的真身**,
    //   不能停在 `<dir>/bin/` 里那条软链上。停在软链上的话,Linux 靠 `/proc/self/exe` 还能
    //   自愈,macOS 退回 argv[0] 就会去空的 `<dir>/bin/` 里找伴随文件,88ms 就死
    //   (lua-language-server: 「bin/main.lua: No such file or directory」)。
    //   见 catalog.ts 的 `realBin`。
    expect(outcome.resolvedPath).toBe(realpathSync(managedBin))
    expect(outcome.resolvedPath).not.toBe(managedBin) // 分辨力:realpath 真的发生了
    expect(outcome.resolvedPath?.startsWith(join(installDir(userDataDir, 'dl-server'), 'pkg-tmp'))).toBe(true)
    // 分辨力:`existsSync` 对软链和拷贝都是 true —— 真正挡"这是不是一份独立拷贝"的是
    // `lstatSync().isSymbolicLink()`。lua-language-server / clangd 那类要读同目录兄弟文件,
    // 拷一份孤零零的可执行文件出来会起得来、回答全是空的(见 install.ts 文件头 ⚠️ 注释)。
    expect(lstatSync(managedBin).isSymbolicLink()).toBe(true)
    // 软链指向的是解包产物本身(raw 档就是下载下来的那个文件),不是任意路径。
    expect(readlinkSync(managedBin).length).toBeGreaterThan(0)
  })
})

describe('installServer —— download 档:失败不留半成品', () => {
  it('★★ sha256 对不上 ⇒ `<userDataDir>/lsp/<id>/` 整个不留下,发现链找不到任何东西', async () => {
    const userDataDir = await tmpDir('lsp-install-dl-fail-')
    const content = Buffer.from('this will not match the pinned sha256')
    const { fetchImpl } = rawAsset(content)
    const asset: LspDownloadAsset = {
      url: 'https://example.invalid/dl-bin',
      sha256: 'f'.repeat(64), // 故意钉一个错的
      unpack: 'raw'
    }
    const s = spec({
      id: 'dl-fail-server',
      command: { argv: ['dl-fail-server-bin'] },
      install: { kind: 'download', assets: { 'linux-x64': asset } }
    })

    const outcome = await installServer(s, { userDataDir, platform: 'linux-x64', fetchImpl })

    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('校验和对不上')
    // 分辨力:挡的是"半成品目录里正好有个同名文件,下次发现链把它当成装好了"——
    // 整个 `<userDataDir>/lsp/<id>/` 都不该留下,不是只检查 bin 那一个文件缺不缺席。
    expect(existsSync(installDir(userDataDir, 'dl-fail-server'))).toBe(false)
  })
})

describe('isInstallable —— 三种 install 档 × 有/没有产物', () => {
  it('npm 档:不管传什么平台,都能装', () => {
    const s = spec({ id: 'x', install: { kind: 'npm', pkg: 'x-pkg' } })
    expect(isInstallable(s, 'linux-x64')).toBe(true)
    expect(isInstallable(s, null)).toBe(true)
  })

  it('system 档:永远装不了(只能照抄 hint 自己来)', () => {
    const s = spec({ id: 'x', install: { kind: 'system', hint: 'brew install x' } })
    expect(isInstallable(s, 'linux-x64')).toBe(false)
    expect(isInstallable(s, null)).toBe(false)
  })

  it('★ download 档:这台机器有产物才能装,没有就不能(哪怕认出了这台机器是什么平台)', () => {
    const s = spec({
      id: 'x',
      install: { kind: 'download', assets: { 'linux-x64': { url: 'https://e/x', sha256: 'a'.repeat(64), unpack: 'raw' } } }
    })
    expect(isInstallable(s, 'linux-x64')).toBe(true)
    // 分辨力:挡的是"只看 kind === 'download' 就画安装按钮"—— clangd 没有 linux-arm64,
    // 这里认出了平台(不是 null),但这条产物表里压根没有这一档,必须是 false。
    expect(isInstallable(s, 'darwin-arm64')).toBe(false)
    // 认不出这台机器是什么平台(null)—— 下载档只出四种,永远不可能有产物。
    expect(isInstallable(s, null)).toBe(false)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
// toolchain 档(§16.2 的 B 档,P5-c)
// ═════════════════════════════════════════════════════════════════════════════
//
// ⚠️ 这些用例**必须注入 `hasTool`**,不许读真机器。两头都会假绿:
//    · 这台沙箱和 CI 上 cargo / dotnet / gem 一个都没有 ⇒ 不注入的话,每条用例都停在
//      第一判「这台机器上没有 cargo」上,**全绿而且一行被测逻辑都没跑到**;
//    · 用户的 mac 上这四个可能都有 ⇒ 「没有工具链时该报什么」那条又永远测不到。
//    读真机器的断言跟着机器变,那不是测试。

/** 假工具链:列表里的算"有",别的算"没有"。 */
function hasOnly(...tools: LspToolchain[]): (t: LspToolchain) => boolean {
  return (t) => tools.includes(t)
}

/** 真的按计划往目录里落文件的假 runner —— 复现每个包管理器装完之后磁盘上的样子。 */
function toolWriter(calls: Array<{ bin: string; args: string[] }>, write: (a: string[]) => Promise<void> | void): RunTool {
  return async (bin, args) => {
    calls.push({ bin, args })
    await write(args)
    return { code: 0, tail: '' }
  }
}

/** 哪条用例配了它,就是在断言"一个包管理器都没被跑起来"。 */
const neverRunTool: RunTool = () => {
  throw new Error('这条用例不该跑到真的调用包管理器这一步')
}

describe('toolchain 档 —— 四个包管理器各自的落点', () => {
  it('★ cargo:`--root <dir>` 原地落在 bin/,不再建软链(建了就是自己指自己)', async () => {
    const userDataDir = await tmpDir('tc-cargo-')
    const dir = installDir(userDataDir, 'tc1')
    const calls: Array<{ bin: string; args: string[] }> = []
    const out = await installServer(
      spec({ id: 'tc1', install: { kind: 'toolchain', tool: 'cargo', pkg: 'some-crate' } }),
      {
        userDataDir,
        hasTool: hasOnly('cargo'),
        runTool: toolWriter(calls, async () => {
          await mkdir(join(dir, 'bin'), { recursive: true })
          await writeFile(join(dir, 'bin', 'tc1-bin'), '#!/bin/sh\n')
        })
      }
    )
    expect(out.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.bin).toBe('cargo')
    expect(calls[0]!.args).toEqual(['install', '--root', dir, 'some-crate'])
    // 原地 ⇒ **不是软链**。写成软链的话它会指向自己,`lstat` 看得出来。
    expect(lstatSync(join(dir, 'bin', 'tc1-bin')).isSymbolicLink()).toBe(false)
    expect(out.ok && out.resolvedPath).toBe(join(dir, 'bin', 'tc1-bin'))
  })

  it('★ dotnet:`--tool-path <dir>/bin`,同样原地', async () => {
    const userDataDir = await tmpDir('tc-dotnet-')
    const dir = installDir(userDataDir, 'tc2')
    const calls: Array<{ bin: string; args: string[] }> = []
    const out = await installServer(
      spec({ id: 'tc2', install: { kind: 'toolchain', tool: 'dotnet', pkg: 'csharp-ls' } }),
      {
        userDataDir,
        hasTool: hasOnly('dotnet'),
        runTool: toolWriter(calls, async () => {
          await mkdir(join(dir, 'bin'), { recursive: true })
          await writeFile(join(dir, 'bin', 'tc2-bin'), '#!/bin/sh\n')
        })
      }
    )
    expect(out.ok).toBe(true)
    expect(calls[0]!.args).toEqual(['tool', 'install', 'csharp-ls', '--tool-path', join(dir, 'bin')])
  })

  it('★ python3:两步(venv + venv 里那个 pip),产物在 venv/bin 要软链出来', async () => {
    const userDataDir = await tmpDir('tc-pip-')
    const dir = installDir(userDataDir, 'tc3')
    const calls: Array<{ bin: string; args: string[] }> = []
    const out = await installServer(
      spec({ id: 'tc3', install: { kind: 'toolchain', tool: 'python3', pkg: 'fortls' } }),
      {
        userDataDir,
        hasTool: hasOnly('python3'),
        runTool: toolWriter(calls, async (args) => {
          // 第二步(pip install)才落可执行文件 —— 第一步只建 venv 目录。
          if (args[0] !== 'install') return
          await mkdir(join(dir, 'venv', 'bin'), { recursive: true })
          await writeFile(join(dir, 'venv', 'bin', 'tc3-bin'), '#!/bin/sh\n')
        })
      }
    )
    expect(out.ok).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toEqual({ bin: 'python3', args: ['-m', 'venv', join(dir, 'venv')] })
    // ⚠️ 第二步跑的是 **venv 里那个 pip 的绝对路径**,不是 PATH 上的 `pip`。
    //    写成 `pip` 或 `python3 -m pip` 的话装进的是系统 site-packages —— 违反 §4 纪律 ①
    //    (不往用户的全局环境里写),而且安装会"成功",坏得完全看不出来。
    expect(calls[1]!.bin).toBe(join(dir, 'venv', 'bin', 'pip'))
    expect(calls[1]!.args).toEqual(['install', 'fortls'])
    // 这一档**必须**是软链:真身在 venv 里,发现链只认 `<dir>/bin/<cmd>`。
    const link = join(dir, 'bin', 'tc3-bin')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(realpathSync(link)).toBe(realpathSync(join(dir, 'venv', 'bin', 'tc3-bin')))
  })

  it('★ gem:装进 gems/,bin/ 下放的是一层会设 GEM_HOME 的外壳(不是软链)', async () => {
    const userDataDir = await tmpDir('tc-gem-')
    const dir = installDir(userDataDir, 'tc4')
    const calls: Array<{ bin: string; args: string[] }> = []
    const out = await installServer(
      spec({ id: 'tc4', install: { kind: 'toolchain', tool: 'gem', pkg: 'ruby-lsp' } }),
      {
        userDataDir,
        hasTool: hasOnly('gem'),
        runTool: toolWriter(calls, async () => {
          await mkdir(join(dir, 'gems', 'bin'), { recursive: true })
          await writeFile(join(dir, 'gems', 'bin', 'tc4-bin'), '#!/usr/bin/env ruby\n')
        })
      }
    )
    expect(out.ok).toBe(true)
    expect(calls[0]!.args).toEqual([
      'install', 'ruby-lsp',
      '--install-dir', join(dir, 'gems'),
      '--bindir', join(dir, 'gems', 'bin'),
      '--no-document'
    ])
    const shim = join(dir, 'bin', 'tc4-bin')
    // ⚠️ **不是软链**。软链过去的话 rubygems 的 binstub 第一句 `gem "ruby-lsp"` 会抛
    //    `Gem::MissingSpecError` —— 而安装那一步的退出码是 0,表现是"装好了,一按 ⌥. 就报错"。
    expect(lstatSync(shim).isSymbolicLink()).toBe(false)
    const body = await readFile(shim, 'utf8')
    expect(body).toContain(`GEM_HOME="${join(dir, 'gems')}"`)
    expect(body).toContain(`GEM_PATH="${join(dir, 'gems')}"`)
    expect(body).toContain(join(dir, 'gems', 'bin', 'tc4-bin'))
    // 没有执行位的话它根本跑不起来,而发现链照样认它"在"。
    expect(lstatSync(shim).mode & 0o111).toBeGreaterThan(0)
  })

  it('args 原样接在后面(taplo 那种 `--locked --features lsp`)', async () => {
    const userDataDir = await tmpDir('tc-args-')
    const dir = installDir(userDataDir, 'tc5')
    const calls: Array<{ bin: string; args: string[] }> = []
    await installServer(
      spec({ id: 'tc5', install: { kind: 'toolchain', tool: 'cargo', pkg: 'taplo-cli', args: ['--locked', '--features', 'lsp'] } }),
      {
        userDataDir,
        hasTool: hasOnly('cargo'),
        runTool: toolWriter(calls, async () => {
          await mkdir(join(dir, 'bin'), { recursive: true })
          await writeFile(join(dir, 'bin', 'tc5-bin'), '')
        })
      }
    )
    // 包名在**最后**:`cargo install [flags] <pkg>`,放中间 cargo 会把后面的 flag 当第二个包名。
    expect(calls[0]!.args).toEqual(['install', '--root', dir, '--locked', '--features', 'lsp', 'taplo-cli'])
  })
})

describe('toolchain 档 —— 装不了的时候说哪句话', () => {
  it('★ 机器上没有那个工具链:说「这台机器上没有 cargo」+ hint,而且一个进程都不起', async () => {
    const userDataDir = await tmpDir('tc-no-')
    const out = await installServer(
      spec({ id: 'tc6', name: 'Nix', install: { kind: 'toolchain', tool: 'cargo', pkg: 'x', hint: 'brew install rust' } }),
      { userDataDir, hasTool: hasOnly('dotnet'), runTool: neverRunTool }
    )
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toContain('这台机器上没有 cargo')
    // ⚠️ hint 必须在。只说"没有 cargo"的话用户没有下文 —— 而这一档缺工具链是**常态**
    //    (谁的机器上都不会四个全有),和 download 档"上游不出这个构建"是同一条理由。
    expect(out.ok === false && out.error).toContain('brew install rust')
    // 不能连目录都建出来:半个空目录留在那儿,下次重装的清空逻辑会多干一趟活,
    // 更要紧的是"什么都没发生"才和这句话对得上。
    expect(existsSync(installDir(userDataDir, 'tc6'))).toBe(false)
  })

  it('★ 某一步非 0:整个目录清掉,不留半成品接到发现链上', async () => {
    const userDataDir = await tmpDir('tc-fail-')
    const dir = installDir(userDataDir, 'tc7')
    const out = await installServer(
      spec({ id: 'tc7', install: { kind: 'toolchain', tool: 'python3', pkg: 'fortls' } }),
      {
        userDataDir,
        hasTool: hasOnly('python3'),
        runTool: async (_bin, args) => {
          // 第一步成功、第二步失败 —— 复现"venv 建好了,pip install 挂了"。
          if (args[0] === '-m') {
            await mkdir(join(dir, 'venv', 'bin'), { recursive: true })
            return { code: 0, tail: '' }
          }
          return { code: 1, tail: 'ERROR: No matching distribution found' }
        }
      }
    )
    expect(out.ok).toBe(false)
    expect(out.ok === false && out.error).toContain('No matching distribution')
    expect(existsSync(dir)).toBe(false)
  })

  it('★ 第一步就失败(本沙箱真实发生过:python3 缺 ensurepip):原话要带出来', async () => {
    const userDataDir = await tmpDir('tc-venv-')
    const real = 'The virtual environment was not created successfully because ensurepip is not available.  ' +
      'On Debian/Ubuntu systems, you need to install the python3-venv package using the following command.\n\n    apt install python3.12-venv'
    const calls: Array<{ bin: string; args: string[] }> = []
    const out = await installServer(
      spec({ id: 'tc8', install: { kind: 'toolchain', tool: 'python3', pkg: 'fortls' } }),
      {
        userDataDir,
        hasTool: hasOnly('python3'),
        runTool: async (bin, args) => {
          calls.push({ bin, args })
          return { code: 1, tail: real }
        }
      }
    )
    expect(out.ok).toBe(false)
    // ⚠️ 这一条测的是"**别把这句话换成我们自己编的**"。它连 python 版本号都带着
    //    (`python3.12-venv`),比我们能写的任何一句都准 —— 所以 runToolchain 第一判
    //    故意只看"程序在不在",不替这一步先拦一道。
    expect(out.ok === false && out.error).toContain('apt install python3.12-venv')
    // 第一步就挂 ⇒ 第二步(pip)不许跑。
    expect(calls).toHaveLength(1)
  })

  it('★ 装完了但包里没有那个名字的可执行文件:说清是 argv[0] 和包对不上', async () => {
    const userDataDir = await tmpDir('tc-noexe-')
    const out = await installServer(
      spec({ id: 'tc9', install: { kind: 'toolchain', tool: 'cargo', pkg: 'some-crate' } }),
      { userDataDir, hasTool: hasOnly('cargo'), runTool: async () => ({ code: 0, tail: '' }) }
    )
    expect(out.ok).toBe(false)
    // 不说清楚的话,表现是"装完了还是说没装",而 cargo 那边退出码 0、一切正常。
    expect(out.ok === false && out.error).toContain('tc9-bin')
    expect(out.ok === false && out.error).toContain('some-crate')
    expect(existsSync(installDir(userDataDir, 'tc9'))).toBe(false)
  })
})

describe('isInstallable —— toolchain 那一档', () => {
  const s = spec({ id: 'x', install: { kind: 'toolchain', tool: 'cargo', pkg: 'x' } })

  it('目标机器有 cargo ⇒ 画按钮', () => {
    expect(isInstallable(s, 'linux-x64', ['cargo', 'gem'])).toBe(true)
  })

  it('★ 探过了、没有 cargo ⇒ 不画', () => {
    expect(isInstallable(s, 'linux-x64', ['dotnet'])).toBe(false)
    expect(isInstallable(s, 'linux-x64', [])).toBe(false)
  })

  it('★ 没问出来(undefined)⇒ 也不画 —— 不许拿控制面这台顶', () => {
    // 分辨力:挡的是 `toolchains ?? probeToolchains()` 那种写法。我的 mac 上有 cargo,
    // 那台 VM 上没有 —— 顶的后果是按钮能点、装完跑不了。
    expect(isInstallable(s, 'linux-x64', undefined)).toBe(false)
    expect(isInstallable(s, 'linux-x64')).toBe(false)
  })

  it('平台那一格管不着这一档(工具链在不在和 CPU 架构无关)', () => {
    expect(isInstallable(s, null, ['cargo'])).toBe(true)
  })
})

describe('probeToolchains —— 读的是真机器,所以只断言性质', () => {
  it('回的只能是白名单里的值', async () => {
    const got = await probeToolchains()
    for (const t of got) expect(LSP_TOOLCHAINS).toContain(t)
  })

  it('★ python3 进了列表 ⇒ 这台机器真的 import 得到 venv 和 ensurepip', async () => {
    const got = await probeToolchains()
    // 2026-10-23 本沙箱实测:`python3` 在 PATH 里、`import venv` 通,但没有 `ensurepip`,
    // 于是 `python3 -m venv` 直接失败。只判"程序在不在"的话这里会回 ['python3'],
    // 设置页据此画出一个**点下去必然失败**的按钮 —— Debian/Ubuntu 的默认状态就这样。
    const deep = spawnSync('python3', ['-c', 'import venv, ensurepip'])
    expect(got.includes('python3')).toBe(deep.status === 0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★★ A′ 档的运行时前提(P5-d)—— 「装得了,但装完是个哑巴」
//
// 这一档和上面所有"装不了"的区别在于:**下载会成功**。文件落盘、解包成功、发现链
// 找得到那个启动脚本、设置页堂堂正正写着「Selena 装的 · <绝对路径>」,然后按 ⌥.
// 什么都不回来。所以闸必须在**画按钮之前**合上,而不是装完之后道歉。
// ─────────────────────────────────────────────────────────────────────────────

describe('versionAtLeast —— 版本比大小,不许按字符串比', () => {
  it('★★ 9 vs 11:字符串比会判反', () => {
    // 分辨力:这一条就是把 `have >= min` 这种实现钉死的。字典序下 '9' > '11',
    // 而那个错的表现是**装着 JDK 21 的机器**被判成版本不够(21 的首段是 '2')。
    expect(versionAtLeast('9', '11')).toBe(false)
    expect(versionAtLeast('11', '9')).toBe(true)
    expect(versionAtLeast('21', '9')).toBe(true)
    expect(versionAtLeast('21.0.5', '11')).toBe(true)
  })

  it('相等算够', () => {
    expect(versionAtLeast('11', '11')).toBe(true)
    expect(versionAtLeast('11.0.0', '11')).toBe(true)
    expect(versionAtLeast('11', '11.0.0')).toBe(true)
  })

  it('段数不一样时短的那边补 0,不是"段少就算小"', () => {
    expect(versionAtLeast('11', '11.0.1')).toBe(false)
    expect(versionAtLeast('11.0.1', '11')).toBe(true)
  })

  it('读不懂的东西一律 false —— 这个值是从节点过线来的,不许当成"够"', () => {
    expect(versionAtLeast('', '11')).toBe(false)
    expect(versionAtLeast('abc', '11')).toBe(false)
    expect(versionAtLeast('11-ea', '11')).toBe(false)
  })
})

describe('runtimeSatisfied —— 三种 false 都要是 false,一种 true 要是 true', () => {
  const dl = (needsRuntime?: { runtime: 'jvm'; min: string; hint: string }): LspServerSpec =>
    spec({
      id: 'k',
      install: {
        kind: 'download',
        assets: { 'linux-x64': { url: 'https://e/x.zip', sha256: 'a'.repeat(64), unpack: 'zip' } },
        ...(needsRuntime ? { needsRuntime } : {})
      }
    })
  const need = { runtime: 'jvm' as const, min: '11', hint: 'apt install default-jre' }

  it('没声明 needsRuntime ⇒ 一律 true(A 档那十条,下下来就能跑)', () => {
    expect(runtimeSatisfied(dl(), undefined)).toBe(true)
    expect(runtimeSatisfied(dl(), {})).toBe(true)
  })

  it('★ 没问出来(undefined)⇒ false —— 不许拿控制面这台顶', () => {
    // 分辨力:挡的是 `runtimes ?? await probeRuntimes()`。我这台 Linux 上可能有 java,
    // 那台 VM 上没有;顶的后果是按钮能点、87MB 装完起不来。
    expect(runtimeSatisfied(dl(need), undefined)).toBe(false)
  })

  it('★ 探过了、没有 jvm({})⇒ false', () => {
    expect(runtimeSatisfied(dl(need), {})).toBe(false)
  })

  it('★ 有 jvm 但版本低 ⇒ false', () => {
    expect(runtimeSatisfied(dl(need), { jvm: '8' })).toBe(false)
  })

  it('★ 有 jvm 且版本够 ⇒ true(上面三条都是 false,这条必须是 true)', () => {
    expect(runtimeSatisfied(dl(need), { jvm: '21.0.5' })).toBe(true)
    expect(runtimeSatisfied(dl(need), { jvm: '11' })).toBe(true)
  })

  it('npm / 没声明 needsRuntime 的 toolchain 档不受这一关管(声明了的见下面 toolchain 那一节)', () => {
    expect(runtimeSatisfied(spec({ id: 'n', install: { kind: 'npm', pkg: 'p' } }), undefined)).toBe(true)
    expect(
      runtimeSatisfied(spec({ id: 't', install: { kind: 'toolchain', tool: 'cargo', pkg: 'p' } }), undefined)
    ).toBe(true)
  })
})

describe('isInstallable —— A′ 那一档:平台有产物 **而且** 运行时够', () => {
  const s = spec({
    id: 'kotlin',
    install: {
      kind: 'download',
      assets: { 'linux-x64': { url: 'https://e/server.zip', sha256: 'b'.repeat(64), unpack: 'zip' } },
      needsRuntime: { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
    }
  })

  it('★★ 有产物但这台机器没有 java ⇒ 不画按钮', () => {
    // 这条是整个 P5-d 的那句话。少了它,表现是"下载进度条跑满、装好了、然后哑巴"。
    expect(isInstallable(s, 'linux-x64', undefined, {})).toBe(false)
  })

  it('★ 有产物、有 java 但版本低 ⇒ 不画', () => {
    expect(isInstallable(s, 'linux-x64', undefined, { jvm: '8' })).toBe(false)
  })

  it('★ 有产物、运行时没问出来 ⇒ 不画(缺省参数也一样)', () => {
    expect(isInstallable(s, 'linux-x64', undefined, undefined)).toBe(false)
    expect(isInstallable(s, 'linux-x64')).toBe(false)
  })

  it('★ 两件事都成立 ⇒ 画(上面三条都是 false,这条必须是 true)', () => {
    expect(isInstallable(s, 'linux-x64', undefined, { jvm: '21' })).toBe(true)
  })

  it('运行时够、但上游不出这个平台 ⇒ 还是不画(两关是 and,不是 or)', () => {
    expect(isInstallable(s, 'darwin-arm64', undefined, { jvm: '21' })).toBe(false)
    expect(isInstallable(s, null, undefined, { jvm: '21' })).toBe(false)
  })

  it('没有 needsRuntime 的 download 档不受影响 —— 这一关只是加给 A′ 的', () => {
    const plain = spec({
      id: 'p',
      install: {
        kind: 'download',
        assets: { 'linux-x64': { url: 'https://e/y.tar.gz', sha256: 'c'.repeat(64), unpack: 'tar.gz' } }
      }
    })
    expect(isInstallable(plain, 'linux-x64')).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ★★ 2026-10-24:运行时前提**不是 download 档专用的**(§16.11 ⑤)
//
// 那台 mac 上 `gem` 在、系统 ruby 是 2.6.10 ⇒ 按钮画出来 ⇒ 点下去 gem 把 ruby-lsp 的历史
// 版本从新到旧挨个试 ⇒ **470 秒之后**才失败。这一节钉三件事:
//   ① 判据按"有没有声明前提"走,不按档走(`runtimeSatisfied` / `needOf`);
//   ② 画不画按钮(`isInstallable`)两关是 and,而且两种 false 不是同一个原因;
//   ③ 真跑之前主进程自己再问一遍(`run()` 里那道闸)—— 画按钮只是界面,拦不住别的入口。
// ─────────────────────────────────────────────────────────────────────────────

const RUBY_NEED: LspRuntimeNeed = { runtime: 'ruby', min: '3.0', hint: 'brew install ruby' }

/** toolchain 档、gem、要 ruby 3.0+ —— 就是 known.ts 里 ruby 那条的形状。 */
// ⚠️ 「不声明」用 `null` 表达,不是 `undefined` —— 默认参数会把 `undefined` 吞成默认值。
function gemSpec(id: string, needsRuntime: LspRuntimeNeed | null = RUBY_NEED): LspServerSpec {
  return spec({
    id,
    name: `Ruby-${id}`,
    install: { kind: 'toolchain', tool: 'gem', pkg: 'ruby-lsp', ...(needsRuntime ? { needsRuntime } : {}) }
  })
}

describe('runtimeSatisfied / needOf —— toolchain 档声明 needsRuntime 时', () => {
  const tc = gemSpec('tc-need')

  it('★★ 四种输入各自的结论:够 ⇒ true;不够 ⇒ false;没有那门 ⇒ false;没问出来 ⇒ false', () => {
    expect(runtimeSatisfied(tc, { ruby: '3.3.0' })).toBe(true)
    expect(runtimeSatisfied(tc, { ruby: '3.0' })).toBe(true) // 边界:相等算够
    // 分辨力:2.6.10 是那台 mac 的真实读数;一律 true(没走版本比较)的实现会在这里翻车。
    expect(runtimeSatisfied(tc, { ruby: '2.6.10' })).toBe(false)
    expect(runtimeSatisfied(tc, { ruby: '2.10' })).toBe(false)
    expect(runtimeSatisfied(tc, {})).toBe(false)
    // jvm 够也不行 —— 要的是 ruby,别的运行时顶不了。
    expect(runtimeSatisfied(tc, { jvm: '21' })).toBe(false)
    // 没问出来:不许拿控制面这台顶。
    expect(runtimeSatisfied(tc, undefined)).toBe(false)
  })

  it('★★ 对照组:除了 install.kind 之外一模一样的两条,四种输入的结论逐一相同 —— 这不是 download 专用', () => {
    const dl = spec({
      id: 'dl-need',
      name: 'Ruby-tc-need', // 和 tc 的 name 一致,免得"除 kind 外都一样"这句话漏掉 name
      install: {
        kind: 'download',
        assets: { 'linux-x64': { url: 'https://e/r.zip', sha256: 'a'.repeat(64), unpack: 'zip' } },
        needsRuntime: RUBY_NEED
      }
    })
    const inputs: Array<Partial<Record<'ruby' | 'jvm', string>> | undefined> = [
      { ruby: '3.3.0' },
      { ruby: '2.6.10' },
      {},
      undefined
    ]
    const got = inputs.map((r) => [runtimeSatisfied(tc, r), runtimeSatisfied(dl, r)])
    for (const [a, b] of got) expect(a).toBe(b)
    // 且这四个结论本身不是全同一个值(否则"两条一样"可以是两条都恒 true/恒 false 的假一样)。
    expect(got.map(([a]) => a)).toEqual([true, false, false, false])
  })

  it('needOf:toolchain / download 档原样回声明的那一格;npm / system / 没写 / 没声明 ⇒ undefined', () => {
    expect(needOf(gemSpec('n1'))).toEqual(RUBY_NEED)
    expect(
      needOf(
        spec({
          id: 'n2',
          install: {
            kind: 'download',
            assets: { 'linux-x64': { url: 'https://e/x', sha256: 'a'.repeat(64), unpack: 'raw' } },
            needsRuntime: { runtime: 'jvm', min: '11', hint: 'h' }
          }
        })
      )
    ).toEqual({ runtime: 'jvm', min: '11', hint: 'h' })
    expect(needOf(gemSpec('n3', null))).toBeUndefined()
    expect(needOf(spec({ id: 'n4', install: { kind: 'npm', pkg: 'p' } }))).toBeUndefined()
    expect(needOf(spec({ id: 'n5', install: { kind: 'system', hint: 'h' } }))).toBeUndefined()
    expect(needOf(spec({ id: 'n6' }))).toBeUndefined()
  })
})

describe('isInstallable —— toolchain 档:工具链在 **而且** 运行时够', () => {
  const s = gemSpec('tc-btn')

  it('★★ gem 在、ruby 2.6.10 ⇒ false;同一条 spec 换成 ruby 3.3.0 ⇒ true', () => {
    // 这一对是整个缺口 ① 的那句话:没有这一关,那台 mac 上第一条就是 true。
    expect(isInstallable(s, 'linux-x64', ['gem'], { ruby: '2.6.10' })).toBe(false)
    expect(isInstallable(s, 'linux-x64', ['gem'], { ruby: '3.3.0' })).toBe(true)
  })

  it('★ 两种 false 不是同一个原因:运行时够但工具链不在 ⇒ false;工具链在但运行时不够 ⇒ false', () => {
    // 各自配一条"把那一关放开就 true"的对照,免得两条 false 都被同一道闸吃掉。
    expect(isInstallable(s, 'linux-x64', [], { ruby: '3.3.0' })).toBe(false) // 只有工具链这一关挡
    expect(isInstallable(s, 'linux-x64', ['gem'], { ruby: '3.3.0' })).toBe(true) //  放开 ⇒ true
    expect(isInstallable(s, 'linux-x64', ['gem'], { ruby: '2.6.10' })).toBe(false) // 只有运行时这一关挡
    expect(isInstallable(s, 'linux-x64', ['gem'], { ruby: '3.0' })).toBe(true) //    放开 ⇒ true
  })

  it('★ 没有 ruby({})/ 没问出来(undefined)⇒ false,不许拿控制面这台顶', () => {
    expect(isInstallable(s, 'linux-x64', ['gem'], {})).toBe(false)
    expect(isInstallable(s, 'linux-x64', ['gem'], undefined)).toBe(false)
    expect(isInstallable(s, 'linux-x64', ['gem'])).toBe(false)
  })

  it('回归:没声明 needsRuntime 的 toolchain 条目,runtimes 给什么都不影响', () => {
    const plain = gemSpec('tc-plain', null)
    expect(isInstallable(plain, 'linux-x64', ['gem'], undefined)).toBe(true)
    expect(isInstallable(plain, 'linux-x64', ['gem'], {})).toBe(true)
  })
})

describe('toolPlan —— extraPkgs 在四个包管理器上各自的形状', () => {
  const { toolPlan } = __testing
  const dir = '/d'

  it('★ cargo:同一条命令,额外包追加在主包**后面**', () => {
    const p = toolPlan('cargo', dir, 'main-crate', 'c', ['--locked'], ['extra-crate'])
    expect(p.steps).toEqual([
      { bin: 'cargo', args: ['install', '--root', dir, '--locked', 'main-crate', 'extra-crate'] }
    ])
  })

  it('★★ dotnet:一个额外包 = 多一个 step(`dotnet tool install` 一次只认一个包)', () => {
    const none = toolPlan('dotnet', dir, 'csharp-ls', 'c', [], [])
    const one = toolPlan('dotnet', dir, 'csharp-ls', 'c', [], ['extra-tool'])
    const two = toolPlan('dotnet', dir, 'csharp-ls', 'c', ['--version', '1'], ['e1', 'e2'])
    // 分辨力:四档里只有这一档 step 数跟着 extraPkgs 走。
    expect(none.steps).toHaveLength(1)
    expect(one.steps).toHaveLength(2)
    expect(two.steps).toHaveLength(3)
    expect(one.steps).toEqual([
      { bin: 'dotnet', args: ['tool', 'install', 'csharp-ls', '--tool-path', join(dir, 'bin')] },
      { bin: 'dotnet', args: ['tool', 'install', 'extra-tool', '--tool-path', join(dir, 'bin')] }
    ])
    // 每一步都是"一个包名",不是把两个包塞进同一条命令。
    for (const st of two.steps) expect(st.args.filter((a) => a === 'e1' || a === 'e2' || a === 'csharp-ls')).toHaveLength(1)
    // args 每步都带(不然第二步装的是另一个版本)。
    for (const st of two.steps) expect(st.args.slice(-2)).toEqual(['--version', '1'])
  })

  it('★★ python3:venv 一步不变,pip 那一步是 `install, ...args, ...extraPkgs, pkg`(约束在前、主包在最后)', () => {
    const p = toolPlan('python3', dir, 'cmake-language-server', 'c', ['--quiet'], ['pygls<2'])
    expect(p.steps).toHaveLength(2)
    expect(p.steps[0]).toEqual({ bin: 'python3', args: ['-m', 'venv', join(dir, 'venv')] })
    expect(p.steps[1]).toEqual({
      bin: join(dir, 'venv', 'bin', 'pip'),
      args: ['install', '--quiet', 'pygls<2', 'cmake-language-server']
    })
  })

  it('★ gem:额外包紧跟在主包后面、`--install-dir` 之前', () => {
    const p = toolPlan('gem', dir, 'ruby-lsp', 'c', ['--no-document'], ['extra-gem'])
    expect(p.steps).toHaveLength(1)
    const a = p.steps[0]!.args
    expect(a.slice(0, 3)).toEqual(['install', 'ruby-lsp', 'extra-gem'])
    expect(a[3]).toBe('--install-dir')
  })

  it('对照组:extraPkgs 缺省 / 空数组 ⇒ 和没这个参数之前一模一样(四档各一条)', () => {
    for (const tool of ['cargo', 'dotnet', 'python3', 'gem'] as const) {
      const withDefault = toolPlan(tool, dir, 'p', 'c', [])
      const withEmpty = toolPlan(tool, dir, 'p', 'c', [], [])
      expect(withEmpty).toEqual(withDefault)
      // 且 "p" 之外没有多出任何包名 —— 随便挑一个会被误当成额外包的位置:
      expect(JSON.stringify(withEmpty.steps)).not.toContain('undefined')
    }
    expect(toolPlan('dotnet', dir, 'p', 'c', []).steps).toHaveLength(1)
  })

  it('★★ runToolchain 真的把条目上的 extraPkgs 递给了 toolPlan(四档逐个走 installServer,抓实际 argv)', async () => {
    // toolPlan 单测形状对不等于产品里接上了线:这一条挡"toolPlan 加了参数,调用点忘了传"。
    // 假 runner 只记录、返回 0;装完复核会因为没落文件而 ok:false,这里不关心 —— 只看 argv。
    const cases: Array<{ tool: LspToolchain; extra: string[]; expectCalls: number; has: (a: string[][]) => boolean }> = [
      { tool: 'cargo', extra: ['xcrate'], expectCalls: 1, has: (c) => c[0]!.at(-1) === 'xcrate' },
      { tool: 'dotnet', extra: ['xtool'], expectCalls: 2, has: (c) => c[1]![2] === 'xtool' },
      { tool: 'python3', extra: ['pygls<2'], expectCalls: 2, has: (c) => c[1]!.includes('pygls<2') },
      { tool: 'gem', extra: ['xgem'], expectCalls: 1, has: (c) => c[0]![2] === 'xgem' }
    ]
    for (const c of cases) {
      const userDataDir = await tmpDir(`tc-extra-${c.tool}-`)
      const calls: Array<{ bin: string; args: string[] }> = []
      await installServer(
        spec({ id: `ex-${c.tool}`, install: { kind: 'toolchain', tool: c.tool, pkg: 'mainpkg', extraPkgs: c.extra } }),
        {
          userDataDir,
          hasTool: hasOnly(c.tool),
          runTool: async (bin, args) => {
            calls.push({ bin, args })
            return { code: 0, tail: '' }
          }
        }
      )
      expect(calls, c.tool).toHaveLength(c.expectCalls)
      expect(c.has(calls.map((x) => x.args)), `${c.tool}: ${JSON.stringify(calls)}`).toBe(true)
    }
  })
})

describe('installServer —— 真跑之前主进程自己再问一遍运行时(不信界面画没画按钮)', () => {
  /** 记着自己被调了几次的 probe 替身。 */
  function probeOf(
    versions: Partial<Record<'ruby' | 'jvm', string>>,
    problems: Partial<Record<'ruby' | 'jvm', LspRuntimeTrouble>> = {}
  ): {
    fn: () => Promise<LspRuntimeProbe>
    calls: () => number
  } {
    const rt: LspRuntimeProbe = { versions, problems }
    let n = 0
    return {
      fn: async () => {
        n++
        return rt
      },
      calls: () => n
    }
  }
  /** 记着自己被调了几次的 runTool 替身;`write` 决定装完磁盘上有什么。 */
  function toolOf(write?: () => Promise<void>): { fn: RunTool; calls: Array<{ bin: string; args: string[] }> } {
    const calls: Array<{ bin: string; args: string[] }> = []
    return {
      calls,
      fn: async (bin, args) => {
        calls.push({ bin, args })
        await write?.()
        return { code: 0, tail: '' }
      }
    }
  }

  it('★★★ ruby 2.6.10 < 3.0:ok=false、两个版本号都在错误里、runTool 一次都没被调(那 470 秒没了)', async () => {
    const userDataDir = await tmpDir('gate-old-')
    const probe = probeOf({ ruby: '2.6.10' })
    const tool = toolOf()
    const out = await installServer(gemSpec('gate-old'), {
      userDataDir,
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: probe.fn,
      runTool: tool.fn
    })
    expect(out.ok).toBe(false)
    const err = out.ok === false ? out.error : ''
    // (b) 两个版本号都摆出来 —— 少一个,用户没法判断我们是不是读错了那台机器。
    expect(err).toContain('2.6.10')
    expect(err).toContain('3.0')
    expect(err).toContain('Ruby')
    // hint 是他唯一能照抄的下一步。
    expect(err).toContain('brew install ruby')
    // toolchain 档的后果是"空转几分钟",不是"装完起不来"。
    expect(err).toContain('几分钟')
    expect(err).not.toContain('起不来')
    // (c) 最重要的一条:包管理器一次都没被起 —— 这才是"470 秒没了"的判据。
    expect(tool.calls).toHaveLength(0)
    expect(probe.calls()).toBe(1)
    // 也没建目录(闸在 `rm`/`mkdir` 之前,什么都没发生才和"没装"这句话对得上)。
    expect(existsSync(installDir(userDataDir, 'gate-old'))).toBe(false)
  })

  it('★★★ 对照组:同一条条目、同样的 hasTool,ruby 3.3.0 ⇒ runTool 被调用了、装成功', async () => {
    const userDataDir = await tmpDir('gate-new-')
    const dir = installDir(userDataDir, 'gate-new')
    const probe = probeOf({ ruby: '3.3.0' })
    const tool = toolOf(async () => {
      await mkdir(join(dir, 'gems', 'bin'), { recursive: true })
      await writeFile(join(dir, 'gems', 'bin', 'gate-new-bin'), '#!/usr/bin/env ruby\n')
    })
    const out = await installServer(gemSpec('gate-new'), {
      userDataDir,
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: probe.fn,
      runTool: tool.fn
    })
    // 分辨力:上一条的"runTool 没被调"只在这条"被调了"成立时才有意义 —— 否则可能是
    // 别的什么东西(比如 hasTool)先把路堵了。
    expect(tool.calls.length).toBeGreaterThan(0)
    expect(tool.calls[0]!.bin).toBe('gem')
    expect(out.ok).toBe(true)
  })

  it('★ 边界:恰好 3.0 ⇒ 放行(闸是 `<`,不是 `<=`)', async () => {
    const userDataDir = await tmpDir('gate-eq-')
    const tool = toolOf()
    await installServer(gemSpec('gate-eq'), {
      userDataDir,
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: async () => ({ versions: { ruby: '3.0' }, problems: {} }),
      runTool: tool.fn
    })
    expect(tool.calls.length).toBeGreaterThan(0)
  })

  it('★ 机器上没有 ruby({})⇒ ok=false、说"没有 Ruby"、不起包管理器;和"版本低"是两句不同的话', async () => {
    const tool = toolOf()
    const none = await installServer(gemSpec('gate-none'), {
      userDataDir: await tmpDir('gate-none-'),
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: async () => ({ versions: {}, problems: {} }),
      runTool: tool.fn
    })
    const old = await installServer(gemSpec('gate-none2'), {
      userDataDir: await tmpDir('gate-none2-'),
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: async () => ({ versions: { ruby: '2.6.10' }, problems: {} }),
      runTool: tool.fn
    })
    expect(none.ok).toBe(false)
    expect(none.ok === false && none.error).toContain('没有 Ruby')
    expect(none.ok === false && none.error).toContain('3.0')
    expect(tool.calls).toHaveLength(0)
    expect(none.ok === false && none.error).not.toBe(old.ok === false && old.error)
  })

  it('★ download 档同一道闸:jvm 8 < 11 ⇒ 不联网、说"起不来"而不是"几分钟"(两档两句话)', async () => {
    const userDataDir = await tmpDir('gate-dl-')
    const out = await installServer(
      spec({
        id: 'gate-dl',
        install: {
          kind: 'download',
          assets: { 'linux-x64': { url: 'https://example.invalid/k.zip', sha256: 'a'.repeat(64), unpack: 'zip' } },
          needsRuntime: { runtime: 'jvm', min: '11', hint: 'apt install default-jre' }
        }
      }),
      {
        userDataDir,
        platform: 'linux-x64',
        probeRuntimesImpl: async () => ({ versions: { jvm: '8' }, problems: {} }),
        fetchImpl: (() => {
          throw new Error('不该联网:运行时那道闸应当先拦下')
        }) as unknown as typeof fetch
      }
    )
    expect(out.ok).toBe(false)
    const err = out.ok === false ? out.error : ''
    expect(err).toContain('8')
    expect(err).toContain('11')
    expect(err).toContain('Java')
    expect(err).toContain('起不来')
    expect(err).not.toContain('几分钟')
  })

  it('★ 回归:没有 needsRuntime 的条目不受这道闸影响 —— probeRuntimesImpl 一次都不该被调(toolchain / npm 各一条)', async () => {
    const probe = probeOf({ ruby: '1.0' }) // 万一被调了,给个会让闸拒绝的值,红得更明显
    const tool = toolOf()
    await installServer(gemSpec('reg-tc', null), {
      userDataDir: await tmpDir('reg-tc-'),
      hasTool: hasOnly('gem'),
      probeRuntimesImpl: probe.fn,
      runTool: tool.fn
    })
    // gem 那一步真的跑了(不是被别的什么拦下后碰巧没调 probe)。
    expect(tool.calls.length).toBeGreaterThan(0)
    expect(probe.calls()).toBe(0)

    const calls: Array<{ args: string[]; cwd: string }> = []
    const npmOut = await installServer(spec({ id: 'reg-npm', install: { kind: 'npm', pkg: 'reg-npm-pkg' } }), {
      userDataDir: await tmpDir('reg-npm-'),
      runNpm: writingRunNpm('reg-npm-bin', calls),
      probeRuntimesImpl: probe.fn
    })
    expect(npmOut.ok).toBe(true)
    expect(probe.calls()).toBe(0)
  })

  // ── JAVA_HOME 坏了(§16.12 ④,2026-10-24)────────────────────────────────────
  //
  // 那台 mac:PATH 上的 java 是 25.0.3(真的能跑),`JAVA_HOME` 指着 jenv 的空壳
  // `versions/system`。我们旧的探测只看 PATH ⇒ 放行 ⇒ 下 83MB ⇒ 启动脚本照 JAVA_HOME
  // 去找 ⇒ 起不来。下面几条钉的是「主进程这道闸在 `probe.problems` 有值时,在联网之前拦下,
  // 而且说的是 JAVA_HOME 的话,不是『去装一个 Java』的话」。
  const BROKEN_HOME = '/Users/x/.jenv/versions/system'
  const KT_HINT = 'apt install default-jre'
  const ktSpec = (id: string): LspServerSpec =>
    spec({
      id,
      install: {
        kind: 'download',
        assets: { 'linux-x64': { url: 'https://example.invalid/k.zip', sha256: 'a'.repeat(64), unpack: 'zip' } },
        needsRuntime: { runtime: 'jvm', min: '11', hint: KT_HINT }
      }
    })
  /**
   * 数调用次数的 fetch 替身。`allow=false`(默认)联网即炸;`allow=true` 回一个立刻的 404
   * (对照组用:只要看它"被调了",不想真等下载那条路上的重试)。
   */
  function countingFetch(allow = false): { fn: typeof fetch; calls: () => number } {
    let n = 0
    return {
      fn: (async () => {
        n++
        if (!allow) throw new Error('不该联网:JAVA_HOME 坏了,运行时那道闸应当先拦下')
        return new Response('nope', { status: 404 })
      }) as unknown as typeof fetch,
      calls: () => n
    }
  }

  it('★★★ JAVA_HOME 坏了 ⇒ download 档 ok=false、一个字节都没下、装目录没有残留;话说的是 JAVA_HOME 不是「去装 Java」', async () => {
    const userDataDir = await tmpDir('gate-home-')
    const probe = probeOf({}, { jvm: { problem: 'home-invalid', detail: BROKEN_HOME } })
    const f = countingFetch()
    const out = await installServer(ktSpec('gate-home'), {
      userDataDir,
      platform: 'linux-x64',
      probeRuntimesImpl: probe.fn,
      fetchImpl: f.fn
    })
    expect(out.ok).toBe(false)
    const err = out.ok === false ? out.error : ''
    // 红的时候说明:这道闸对 `problems` 视而不见 —— 要么落回「没探到」那句(用户去装一个已有
    // 的 JDK),要么干脆放行(原样复现 2026-10-24:83MB 下完、起不来)。
    expect(err).toContain(BROKEN_HOME)
    // 「比 PATH 优先」是整句里唯一解释「我的 java -version 明明好好的」的那半句。
    expect(err).toContain('比 PATH 优先')
    expect(err).toContain('unset JAVA_HOME')
    // 他已经装了 Java。needsRuntime.hint 说的是「去装一个」—— 在这儿说它就是误导。
    expect(err).not.toContain(KT_HINT)
    expect(err).not.toContain('先自己装上')
    expect(err).not.toContain('这台机器上没有 Java')
    // 副作用:「不下载」是这道闸存在的全部意义,返回值对了不代表真没联网。
    expect(f.calls()).toBe(0)
    expect(probe.calls()).toBe(1)
    // 闸在 `rm`/`mkdir` 之前:什么都没发生,才和「没装」对得上。
    expect(existsSync(installDir(userDataDir, 'gate-home'))).toBe(false)
  })

  it('★★ 对照组:同一条条目、同样的 fetch 替身,jvm 21 且无 problems ⇒ 闸放行、fetch 被调了', async () => {
    // 分辨力:上一条的「fetch 0 次」只在这条「放行就会调」成立时才算数 —— 否则可能是平台、
    // asset 之类别的什么先把路堵了,而闸根本没起作用。
    const f = countingFetch(true)
    await installServer(ktSpec('gate-home-ok'), {
      userDataDir: await tmpDir('gate-home-ok-'),
      platform: 'linux-x64',
      probeRuntimesImpl: probeOf({ jvm: '21.0.5' }).fn,
      fetchImpl: f.fn
    })
    expect(f.calls()).toBeGreaterThan(0)
  })

  it('★★ broken 排在 missing 之前:versions 里没有 jvm + problems 里有 ⇒ 说 JAVA_HOME,不说「没有 Java」;没有 problems 才说后者', async () => {
    const broken = await installServer(ktSpec('gate-order-a'), {
      userDataDir: await tmpDir('gate-order-a-'),
      platform: 'linux-x64',
      probeRuntimesImpl: probeOf({}, { jvm: { problem: 'home-invalid', detail: BROKEN_HOME } }).fn,
      fetchImpl: countingFetch().fn
    })
    const missing = await installServer(ktSpec('gate-order-b'), {
      userDataDir: await tmpDir('gate-order-b-'),
      platform: 'linux-x64',
      probeRuntimesImpl: probeOf({}, {}).fn,
      fetchImpl: countingFetch().fn
    })
    const a = broken.ok === false ? broken.error : ''
    const b = missing.ok === false ? missing.error : ''
    // 红的时候说明:两支被调了个个儿 —— 坏掉的那台在 `versions` 里也是「没有那一格」,先判
    // `!have` 的话 JAVA_HOME 那句永远说不出口,用户被劝去装一个他已经装着的 JDK。
    expect(a).toContain('JAVA_HOME')
    expect(a).not.toContain('这台机器上没有 Java')
    // 对照组是量具:`problems` 为空时必须仍是老那句,否则上面两条断言可能是在量别的东西。
    expect(b).toContain('这台机器上没有 Java')
    expect(b).toContain(KT_HINT)
    expect(b).not.toContain('JAVA_HOME')
    expect(a).not.toBe(b)
  })

  it('★★ toolchain 档同一道闸:JAVA_HOME 坏了 ⇒ 包管理器一次都没起、说「装下去也跑不到它」(和 download 档的「起不来」不是同一句)', async () => {
    const userDataDir = await tmpDir('gate-home-tc-')
    const tool = toolOf()
    const out = await installServer(
      spec({
        id: 'gate-home-tc',
        install: {
          kind: 'toolchain',
          tool: 'gem',
          pkg: 'x',
          needsRuntime: { runtime: 'jvm', min: '11', hint: KT_HINT }
        }
      }),
      {
        userDataDir,
        hasTool: hasOnly('gem'),
        probeRuntimesImpl: probeOf({}, { jvm: { problem: 'home-invalid', detail: BROKEN_HOME } }).fn,
        runTool: tool.fn
      }
    )
    expect(out.ok).toBe(false)
    const err = out.ok === false ? out.error : ''
    expect(err).toContain(BROKEN_HOME)
    expect(err).toContain('unset JAVA_HOME')
    expect(err).not.toContain(KT_HINT)
    // 副作用:这一档的坏法是「包管理器空转几分钟」,所以判据是它根本没被起。
    expect(tool.calls).toHaveLength(0)
    expect(existsSync(installDir(userDataDir, 'gate-home-tc'))).toBe(false)
  })
})

describe('resolveRuntimeBin —— 按启动脚本的口径找 java:JAVA_HOME 优先,坏了不退回 PATH', () => {
  /** 记着自己被问过哪些路径的 exists 替身。 */
  function existsOf(present: string[]): { fn: (p: string) => boolean; asked: string[] } {
    const asked: string[] = []
    return {
      asked,
      fn: (p) => {
        asked.push(p)
        return present.includes(p)
      }
    }
  }

  it('★ 三态:没设 JAVA_HOME ⇒ 走 PATH;设了且 bin/java 在 ⇒ 那个绝对路径;设了但文件不在 ⇒ home-invalid + 那个目录', () => {
    const none = existsOf([])
    const viaPath = resolveRuntimeBin('jvm', {}, none.fn)
    // 红的时候说明:没设时也去查了某个文件,或把「没设」当成了坏掉。
    expect('problem' in viaPath).toBe(false)
    expect(none.asked).toEqual([])

    const home = '/opt/jdk-21'
    const good = existsOf([join(home, 'bin', 'java')])
    expect(resolveRuntimeBin('jvm', { JAVA_HOME: home }, good.fn)).toEqual({ bin: join(home, 'bin', 'java') })

    const bad = existsOf([])
    expect(resolveRuntimeBin('jvm', { JAVA_HOME: home }, bad.fn)).toEqual({ problem: 'home-invalid', detail: home })
  })

  it('★ 对照组:三态互不相同 —— 「没设」和「设了但坏」不是同一个结果', () => {
    const a = resolveRuntimeBin('jvm', {}, () => false)
    const b = resolveRuntimeBin('jvm', { JAVA_HOME: '/nope' }, () => false)
    expect('problem' in a).toBe(false)
    expect('problem' in b).toBe(true)
  })

  it('★★ 判据是文件不是目录:目录在、bin/java 不在(jenv 的 versions/system 空壳)⇒ 仍是 home-invalid', () => {
    const home = '/Users/x/.jenv/versions/system'
    // 目录和它的 bin/ 都"存在",只有 bin/java 缺席。
    const e = existsOf([home, join(home, 'bin')])
    const got = resolveRuntimeBin('jvm', { JAVA_HOME: home }, e.fn)
    // 红的时候说明:判据退化成了「JAVA_HOME 这个目录在不在」—— jenv/sdkman 换过 JDK 的人
    // 留下的空壳目录全被放过去了,而那正是 2026-10-24 那台 mac 的形状。
    expect(got).toEqual({ problem: 'home-invalid', detail: home })
    // 钉住它到底问了谁:问的必须是 bin/java 那个文件本身。
    expect(e.asked).toContain(join(home, 'bin', 'java'))
  })

  it('★★★ 坏掉时不回退 PATH:/usr/bin/java 在、$JAVA_HOME/bin/java 不在 ⇒ 必须是 home-invalid,不能是 {bin:"/usr/bin/java"}', () => {
    const home = '/Users/x/.jenv/versions/system'
    const e = existsOf(['/usr/bin/java']) // PATH 上有一个好好的 java
    const got = resolveRuntimeBin('jvm', { JAVA_HOME: home, PATH: '/usr/bin' }, e.fn)
    // 红的时候说明:这是整个修复的核心被拆了。退回 PATH 就是把探测口径改回「我们自己方便的
    // 那一套」:探到一个真能跑的 java ⇒ 画按钮 ⇒ 下 83MB ⇒ Gradle 启动脚本照坏掉的
    // JAVA_HOME 去找 ⇒ `JAVA_HOME is set to an invalid directory` —— 原样复现 2026-10-24。
    expect('problem' in got).toBe(true)
    expect(got).toEqual({ problem: 'home-invalid', detail: home })
    expect('bin' in got).toBe(false)
  })

  it('★ ruby 没有 HOME 变量:无论 env 里有什么,都走 PATH 那一支,永远不是 home-invalid,也不去查任何文件', () => {
    const e = existsOf([])
    const got = resolveRuntimeBin('ruby', { JAVA_HOME: '/nope', RUBY_HOME: '/nope2', GEM_HOME: '/nope3' }, e.fn)
    // 红的时候说明:有人给 ruby 编了一个不存在的机制(`RUBY_HOME` 不是 ruby 认的变量,
    // rbenv/rvm 改的是 PATH)—— 错判会以「这台机器上没有 Ruby」的形状出现。
    expect('problem' in got).toBe(false)
    expect(e.asked).toEqual([])
    if (!('problem' in got)) expect(got.bin ?? '').not.toContain('nope')
  })

  it('★ JAVA_HOME 是空串 / 纯空白 ⇒ 当没设(走 PATH),不是 home-invalid', () => {
    // 红的时候说明:`export JAVA_HOME=` 的人被当成「JAVA_HOME 指着一个不存在的目录」。
    // Gradle 脚本里 `-n "$JAVA_HOME"` 对空串是假,它自己也是退回 PATH 的。
    for (const v of ['', '   ']) {
      expect('problem' in resolveRuntimeBin('jvm', { JAVA_HOME: v }, () => false), JSON.stringify(v)).toBe(false)
    }
  })
})

describe('probeRuntimes —— 读的是真机器,所以只断言性质', () => {
  it('回的键只能是白名单里的,值只能是点分数字', async () => {
    const got = (await probeRuntimes({})).versions
    for (const [k, v] of Object.entries(got)) {
      expect(LSP_RUNTIMES).toContain(k)
      expect(v).toMatch(/^\d+(\.\d+){0,3}$/)
    }
  })

  it('★★ 和这台机器上 `java -version` 的真实结果一致', async () => {
    // 分辨力:这一条挡的是"只读 stdout"那种实现 —— `java -version` 打在 **stderr**,
    // 只读 stdout 的话**每一台机器**都探不到 java,而表现是"所有人的 kotlin 都装不了",
    // 没有任何报错指向这件事。所以这里不只断言"形状对",而是和真实的 java 对上。
    const real = spawnSync('java', ['-version'], { encoding: 'utf8' })
    const line = `${real.stdout ?? ''}${real.stderr ?? ''}`
    const m = /version "([^"]+)"/.exec(line)
    const got = (await probeRuntimes({})).versions
    if (real.error || !m) {
      // 这台机器上没有 java(本沙箱 2026-10-23 就是这样)—— 那 probeRuntimes 也必须说没有。
      expect(got.jvm).toBeUndefined()
      return
    }
    expect(got.jvm).toBeDefined()
    // `1.8.0_391` → `8.0`;`21.0.5` → `21.0.5`。两种写法都要落到同一套可比的数上。
    const cut = m[1].split(/[_+-]/)[0]
    const segs = cut.split('.')
    const want = segs[0] === '1' && segs.length > 1 ? segs.slice(1).join('.') : cut
    expect(got.jvm).toBe(want)
  })
})

describe('probeRuntimes(env) —— 同启动脚本口径:JAVA_HOME 坏了 ⇒ 没有版本 **且** 有 problem', () => {
  it('★★ JAVA_HOME 指向不存在的目录 ⇒ versions.jvm 缺席、problems.jvm 是 home-invalid 且带着那个目录', async () => {
    const root = await tmpDir('probe-badhome-')
    const home = join(root, 'versions', 'system') // 压根没建
    const got = await probeRuntimes({ JAVA_HOME: home })
    // 红的时候说明:探测又回到了只看 PATH —— 在装着 java 的机器上这里会是 versions.jvm 有值、
    // problems 为空,也就是 2026-10-24 那个 bug。(这台机器上有没有 java 不影响本条:坏了就不许退回。)
    expect(got.versions.jvm).toBeUndefined()
    expect(got.problems.jvm).toEqual({ problem: 'home-invalid', detail: home })
    // 两格是互斥的:同一门运行时不能既「能跑」又「坏了」。
    expect('jvm' in got.versions).toBe(false)
  })

  it('★★ 目录在、bin/java 不在(空壳)⇒ 同样是 home-invalid —— 真文件系统版的「判据是文件」', async () => {
    const home = await tmpDir('probe-shell-')
    await mkdir(join(home, 'bin'), { recursive: true }) // 有 bin/ 没有 java
    const got = await probeRuntimes({ JAVA_HOME: home })
    expect(got.versions.jvm).toBeUndefined()
    expect(got.problems.jvm?.problem).toBe('home-invalid')
  })

  it('★★ 对照组:JAVA_HOME 下有一个会打印 17.0.9 的假 java ⇒ 读到的是**它**的版本,problems 为空', async () => {
    const home = await tmpDir('probe-fakejava-')
    await mkdir(join(home, 'bin'), { recursive: true })
    // `java -version` 打在 stderr;版本号选一个不可能碰巧等于这台机器 PATH 上那个 java 的值。
    await writeFile(join(home, 'bin', 'java'), '#!/bin/sh\necho \'openjdk version "17.0.9" 2023-10-17\' >&2\n', {
      mode: 0o755
    })
    const got = await probeRuntimes({ JAVA_HOME: home })
    // 分辨力:证明「JAVA_HOME 下的 java 是真被执行的那个」。上面两条的「缺席」只有在这条
    // 「有就读得到」成立时才说明问题出在 JAVA_HOME,而不是探测整个挂了(比如 realTool 不可用)。
    expect(got.versions.jvm).toBe('17.0.9')
    expect(got.problems.jvm).toBeUndefined()
  })

  it('★ 键只会是白名单里的;ruby 不会出现在 problems 里(它没有 HOME 变量)', async () => {
    const got = await probeRuntimes({ JAVA_HOME: '/nonexistent-jdk', RUBY_HOME: '/nonexistent-ruby' })
    for (const k of Object.keys(got.problems)) expect(LSP_RUNTIMES).toContain(k)
    // 真跑 ruby 的那部分跟着环境走,不写死版本;但「RUBY_HOME 坏了」绝不能变成 problem。
    expect(got.problems.ruby).toBeUndefined()
  })
})
