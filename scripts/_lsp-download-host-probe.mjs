// ─────────────────────────────────────────────────────────────────────────────
// 【一次性探针】在**那台 mac 上**把 `download` 档真跑一遍。方案 §16.3 ③。
// ─────────────────────────────────────────────────────────────────────────────
//
// 这台 Linux 沙箱回答不了的三个问题,全在这儿量:
//
//  ① 我们用 `fetch` 自己写出来的文件,**到底有没有** `com.apple.quarantine`?
//     机制上说没有(那是下载方经 LaunchServices 打的),但"按机制推理"≠"量过"。
//  ② Apple Silicon 上这些二进制**签没签名**?arm64 没签名是 SIGKILL,
//     而报错和"文件损坏"长得一模一样。
//  ③ 走完整条产品路径(installServer → resolveCommand → LspClient.start)之后,
//     它**真的能握手**吗?P4 已经用这条抓出三个"argv 全对但跑不起来"的条目。
//
// ⚠️ 这个脚本**真的联网下载**(语言服务器下载用的那三个域名),总量约 150MB。
//    它是验收用的,不是开发循环里跑的东西。
//
// ⚠️ 自证身份:下面那个 STAMP 和三份源码的 sha256 会打在最前面。
//    宿主执行的 `sync: reuse` 会喂旧代码而输出里看不出来,
//    对不上就说明这趟跑的不是你以为的那份。
//
// 跑法(在镜像根):
//   node --import ./scripts/_ts-resolve-hook.mjs scripts/_lsp-download-host-probe.mjs
//
// (那个 hook 用仓库里的 esbuild 转译产品 TS;**别加** --experimental-strip-types,
//  它顶不住无后缀 import 和 TS 参数属性 —— 见 _ts-loader-hooks.mjs 的文件头)

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STAMP = 'lsp-download-host-probe/2026-10-22/a'

/** 要真跑的那几条。挑的理由各不相同,别随手删。 */
const IDS = [
  // 单文件 gz —— 最简单的一支,先证明主干是通的
  'toml',
  // raw(下下来就是可执行文件本身),不经任何解包器
  'nim',
  // tar.gz —— 走系统 tar
  'texlab',
  // tar.gz,而且**必须和同目录的 main.lua 在一起**:它是"软链不是拷贝"那条纪律的靶子
  'lua',
  // zip —— 走我们自带的 unzip.ts(mac 上有 `unzip` 命令,但产品代码**不用**它)
  'clojure',
  // 也是 zip,而且在包里的路径带版本号(clangd_23.1.0/bin/clangd),是手抄 binPath 必错的那条。
  // ⚠️ 它**没有 linux-arm64 产物** —— 在 arm64 的 Linux 上跑这个探针,这一条应该稳定地
  //    报「上游不出 linux-arm64 的构建」并带上那句 hint。那不是失败,是**要验的那一支**。
  'clangd',
  // tar.xz —— **系统 tar 的另一个分支**。前面那几条一个都没走到它:
  // 漏掉它的话"tar 会自己认压缩法、不用写 z/J"这条论断在 .xz 上是没验过的。
  'zig',
  // 唯一一条不在 github 上的(releases.hashicorp.com)—— 验的是第三个域名
  // 真的通,而且它也是 zip。
  'terraform'
]

// 只跑其中几条:`node ... _lsp-download-host-probe.mjs zig terraform`
// (全量 ~200MB,改一行代码之后不该每次重下一遍)
// 显式点名的 id **不限于** IDS —— 传 npm 档的 id(typescript / json / …)也跑得通,
// `installServer` / `resolveCommand` 对两档是同一条路。改 catalog 的 managed 解析之后
// 要回归 npm 那一档,用的就是这个口子。
const ONLY = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const PICK = ONLY.length ? ONLY : IDS

function sha(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)
}

const out = []
const say = (s) => {
  out.push(s)
  process.stdout.write(s + '\n')
}

say(`STAMP   ${STAMP}`)
say(`node    ${process.version}  ${process.platform}-${process.arch}`)
for (const f of ['src/main/lsp/download.ts', 'src/main/lsp/unzip.ts', 'src/main/lsp/download-assets.ts']) {
  say(`src     ${f}  sha256:${sha(f)}`)
}

const { thisPlatform } = await import('../src/main/lsp/download.ts')
const { installServer } = await import('../src/main/lsp/install.ts')
const { knownById } = await import('../src/main/lsp/known.ts')
const { resolveCommand } = await import('../src/main/lsp/catalog.ts')
const { LspClient } = await import('../src/main/lsp/client.ts')

const platform = thisPlatform()
say(`platform ${platform}`)
if (!platform) {
  say('这台机器不在支持的四档里 —— 后面全部跳过')
  process.exit(1)
}

/** 跑一条命令,把 stdout+stderr 原样回来;失败不抛。 */
function cmd(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    const o = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
    return `(退出码 ${e.status ?? '?'}) ${o}`
  }
}

const userDataDir = mkdtempSync(join(tmpdir(), 'lsp-host-probe-'))
const root = join(userDataDir, 'proj')
mkdirSync(root, { recursive: true })
// 给每个语言放一个最小的文件,免得 server 在一个空目录上起来之后行为古怪。
writeFileSync(join(root, 'a.toml'), 'x = 1\n')
writeFileSync(join(root, 'a.nim'), 'echo 1\n')
writeFileSync(join(root, 'a.tex'), '\\documentclass{article}\\begin{document}x\\end{document}\n')
writeFileSync(join(root, 'a.lua'), 'local x = 1\n')
writeFileSync(join(root, 'a.c'), 'int main(void){return 0;}\n')
writeFileSync(join(root, 'a.clj'), '(ns a)\n')
writeFileSync(join(root, 'a.zig'), 'const x = 1;\n')
writeFileSync(join(root, 'a.tf'), 'variable "x" {}\n')

const results = []

for (const id of PICK) {
  const [spec] = knownById([id])
  if (!spec) {
    results.push({ id, step: 'spec', ok: false, why: 'known.ts 里没有这个 id' })
    continue
  }
  say(`\n──────── ${id}(${spec.name})────────`)
  const t0 = Date.now()
  const outcome = await installServer(spec, {
    userDataDir,
    onProgress: (p) => say(`  [${p.phase}] ${p.note ?? ''}`)
  })
  const installMs = Date.now() - t0
  if (!outcome.ok) {
    say(`  ✗ 装不上:${outcome.error}`)
    results.push({ id, step: 'install', ok: false, why: outcome.error, installMs })
    continue
  }
  const target = outcome.resolvedPath
  say(`  ✓ 装好了(${(installMs / 1000).toFixed(1)}s):${target}`)

  // ── 接出来的是不是"稳定入口 → 真身"那套 ─────────────────────────────────
  // ⚠️ 别对 `resolvedPath` 做 lstat 问"是不是软链" —— 2026-10-22 修完 mac 那个 bug
  //    之后它**本来就该是真身**(catalog.ts `realBin` 解过链了),那么问必然回"不是软链",
  //    读起来像是退回拷贝了,其实是量具问错了对象。
  //    要问的是两件事:① `<dir>/bin/<cmd>` 那个稳定入口还在不在、是不是链;
  //    ② 真身有没有落进安装目录里(而不是撞到系统里别的同名程序)。
  const entry = join(userDataDir, 'lsp', id, 'bin', spec.command.argv[0])
  let isLink = false
  try {
    isLink = lstatSync(entry).isSymbolicLink()
  } catch {
    /* npm 档有时直接就是文件,不是链 */
  }
  // ⚠️ 比的两头必须**都解过链**。2026-10-22 这里报过一次假警:mac 的 `os.tmpdir()` 是
  //    `/var/folders/…`,而 `/var` 本身是指向 `/private/var` 的软链,于是 `target`
  //    (真身,解过链)以 `/private/var/…` 开头、`userDataDir` 以 `/var/…` 开头,
  //    前缀匹配必然不成立 —— 屏幕上印出「⚠️ 不在安装目录里!」,读着像产品把程序装到
  //    别处去了,其实是量具拿两套坐标系在比。Linux 上没有这层软链,所以只在 mac 上红。
  const dirReal = (() => {
    try {
      return realpathSync(join(userDataDir, 'lsp', id))
    } catch {
      return join(userDataDir, 'lsp', id)
    }
  })()
  const inDir = target.startsWith(dirReal)
  say(`  bin:    入口 ${entry}${isLink ? `(软链 → ${readlinkSync(entry)})` : '(不是软链)'}`)
  say(`  真身:  ${target}${inDir ? '' : ' ⚠️ 不在安装目录里!'}`)

  // ── ① quarantine ──────────────────────────────────────────────────────
  // 量的是**真正那个可执行文件**,不是入口那条链 —— xattr 跟着 inode 走。
  const xattrAll = cmd('xattr', ['-l', target])
  const hasQuarantine = xattrAll.includes('com.apple.quarantine')
  say(`  xattr:  ${xattrAll === '' ? '(一个扩展属性都没有)' : xattrAll}`)
  say(`  检疫:  ${hasQuarantine ? '⚠️ 有 com.apple.quarantine' : '没有'}`)

  // ── ② 代码签名 ────────────────────────────────────────────────────────
  const cs = cmd('codesign', ['-dv', '--verbose=4', target])
  const csLine = cs.split('\n').filter((l) => /Signature|Authority|TeamIdentifier|flags|not signed/i.test(l))
  say(`  签名:  ${csLine.join(' | ') || cs.slice(0, 200)}`)
  const adhoc = /adhoc/i.test(cs)
  const unsigned = /not signed/i.test(cs)

  // ── ③ 真握手 ──────────────────────────────────────────────────────────
  const resolved = await resolveCommand(spec, { userDataDir, root })
  if (!resolved) {
    say('  ✗ 发现链没认出来 —— 装完了但 resolveCommand 回 null')
    results.push({ id, step: 'resolve', ok: false, installMs, isLink, hasQuarantine, cs })
    continue
  }
  say(`  argv:   ${resolved.argv.join(' ')}(from=${resolved.from})`)
  const t1 = Date.now()
  try {
    const client = await LspClient.start({ spec, argv: resolved.argv, root, handshakeTimeoutMs: 60_000 })
    const ms = Date.now() - t1
    const caps = Object.keys(client.capabilities).slice(0, 8).join(',')
    say(`  ✓ 握手成功(${ms}ms)capabilities: ${caps}`)
    await client.dispose?.()
    results.push({ id, ok: true, installMs, handshakeMs: ms, isLink, inDir, hasQuarantine, adhoc, unsigned, caps })
  } catch (e) {
    say(`  ✗ 握手失败:${e?.name ?? ''} ${e?.message ?? e}`)
    say(`     stderr: ${(e?.stderr ?? '').slice(0, 600)}`)
    results.push({
      id,
      step: 'handshake',
      ok: false,
      why: `${e?.name ?? ''} ${e?.message ?? e}`,
      stderr: (e?.stderr ?? '').slice(0, 1000),
      installMs,
      isLink,
      hasQuarantine,
      adhoc,
      unsigned
    })
  }
}

say('\n════════ 汇总 ════════')
for (const r of results) {
  say(
    `${r.ok ? '✓' : '✗'} ${r.id.padEnd(10)} ${r.ok ? `装${(r.installMs / 1000).toFixed(1)}s 握手${r.handshakeMs}ms` : `卡在 ${r.step}:${String(r.why).slice(0, 120)}`}` +
      `${r.hasQuarantine === undefined ? '' : ` | 检疫=${r.hasQuarantine ? '有' : '无'}`}` +
      `${r.isLink === undefined ? '' : ` | 入口软链=${r.isLink ? '是' : '否'}`}`
      + `${r.inDir === undefined ? '' : ` | 真身在安装目录=${r.inDir ? '是' : '⚠️否'}`}`
  )
}

mkdirSync('.selena-out', { recursive: true })
writeFileSync(
  '.selena-out/lsp-download-host-probe.json',
  JSON.stringify({ stamp: STAMP, platform, node: process.version, results }, null, 2)
)
writeFileSync('.selena-out/lsp-download-host-probe.log', out.join('\n'))
say('\n写好了 .selena-out/lsp-download-host-probe.{json,log}')

rmSync(userDataDir, { recursive: true, force: true })
process.exit(results.every((r) => r.ok) ? 0 : 1)
