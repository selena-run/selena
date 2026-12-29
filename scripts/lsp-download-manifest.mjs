// ─────────────────────────────────────────────────────────────────────────────
// 生成 `src/main/lsp/download-assets.ts` —— A 档那十条的下载地址 + sha256 + 包内路径。
// ─────────────────────────────────────────────────────────────────────────────
//
// 方案 设计文档 §16.3。
//
// ## 为什么要有这个脚本,而不是手抄一份表
//
//  ① **sha256 必须是机器算出来的。** 手抄的校验和只能证明"我抄对了 README 上那串",
//     而 README 上那串是谁写的、对应哪个产物,没人核过。这里是**把包真拖下来自己算**。
//  ② **包内可执行文件的路径必须是量出来的。** `clangd_23.1.0/bin/clangd` 这种带版本号的
//     前缀照着猜必错一次;而猜错的表现是「装完了,发现链还是找不到它」—— 要查半天才
//     发现是 binPath 里少了个版本号。这里是**解开包看目录**。
//  ③ **升级版本 = 改一行再跑一次**,不是去二十个地方改 URL。
//
// ## 钉死版本,不用 `latest`
//
// 用 `latest` 的话 sha256 这件事根本不成立:上游一发新版,校验和立刻全错,而用户看到的是
// 「校验和对不上 —— 下来的东西可能被人动过」。那是一句**在说假话**的警告。
//
// 升级流程:改下面 `PINNED` 里的 tag → `node scripts/lsp-download-manifest.mjs` → 看 diff。
//
// ## 用法
//
//   node --experimental-strip-types scripts/lsp-download-manifest.mjs              # 全跑(约 420MB,带缓存)
//   node --experimental-strip-types scripts/lsp-download-manifest.mjs clangd       # 只跑某几条,打到 stdout 不落盘
//   node --experimental-strip-types scripts/lsp-download-manifest.mjs --merge kotlin # 只跑某几条,**并进**现有的表再落盘
//
// ⚠️ `--merge` 是**加一条新语言**时用的,不是日常用的。它把没跑的那些条目**原样从旧文件里
//    抄回来** —— 那些 sha256 是上一次真下真算出来的,这一次没有重新核过。所以:
//    · 加一条新的 → `--merge <新 id>`(省掉另外 400MB 的重下,这台机器下载约 2MB/min,
//      全跑一趟要三个多小时)
//    · 升级某条已有的版本 → **全跑**。因为那时候要确认的恰恰是"旧的那串校验和变了"。
//
// ⚠️ `--experimental-strip-types` 不能省:本脚本直接 import 产品代码里的 `unzip.ts`。
//    那是**有意的** —— 解包器和生成器必须是同一份,不然"生成时量出来的 binPath"和
//    "安装时解出来的路径"可以不一样,而那种不一样只会在真装的时候才暴露。
//
// 下载缓存在 `$TMPDIR/selena-lsp-manifest/`,重跑不重下。

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { listZip, unzipTo } from '../src/main/lsp/unzip.ts'

// ── 钉死的版本与产物名 ────────────────────────────────────────────────────────
//
// `exe` 是 `known.ts` 里那条条目的 `command.argv[0]` —— 下面靠它在解开的包里认哪个是
// 要接出来的文件。两处对不上就等于装完了接不上,所以这个值不许和 known.ts 分叉。
//
// 平台键四档:darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64。
// **缺哪一档就是真的没有**(上游不出那个构建),别拿别的架构顶 —— 顶上去的结果是
// 装得好好的,一跑 `Exec format error`。

const GH = (repo, tag, file) => `https://github.com/${repo}/releases/download/${tag}/${file}`

const PINNED = [
  {
    id: 'clangd',
    exe: 'clangd',
    tag: '23.1.0',
    // ⚠️ clangd 官方**不出 arm64 Linux 构建**(2026-10-22 核过 release 资产清单:
    //    只有 clangd-linux = x86_64、clangd-mac = universal、clangd-windows)。
    //    所以 mac 上跑的 colima(linux-arm64)装不了它 —— 这件事要在界面上说出口。
    assets: {
      'darwin-arm64': { url: GH('clangd/clangd', '23.1.0', 'clangd-mac-23.1.0.zip'), unpack: 'zip' },
      'darwin-x64': { url: GH('clangd/clangd', '23.1.0', 'clangd-mac-23.1.0.zip'), unpack: 'zip' },
      'linux-x64': { url: GH('clangd/clangd', '23.1.0', 'clangd-linux-23.1.0.zip'), unpack: 'zip' }
    }
  },
  {
    id: 'lua',
    exe: 'lua-language-server',
    tag: '3.19.2',
    assets: {
      'darwin-arm64': { url: GH('LuaLS/lua-language-server', '3.19.2', 'lua-language-server-3.19.2-darwin-arm64.tar.gz'), unpack: 'tar.gz' },
      'darwin-x64': { url: GH('LuaLS/lua-language-server', '3.19.2', 'lua-language-server-3.19.2-darwin-x64.tar.gz'), unpack: 'tar.gz' },
      'linux-x64': { url: GH('LuaLS/lua-language-server', '3.19.2', 'lua-language-server-3.19.2-linux-x64.tar.gz'), unpack: 'tar.gz' },
      'linux-arm64': { url: GH('LuaLS/lua-language-server', '3.19.2', 'lua-language-server-3.19.2-linux-arm64.tar.gz'), unpack: 'tar.gz' }
    }
  },
  {
    id: 'zig',
    exe: 'zls',
    tag: '0.17.0',
    assets: {
      'darwin-arm64': { url: GH('zigtools/zls', '0.17.0', 'zls-aarch64-macos.tar.xz'), unpack: 'tar.xz' },
      'darwin-x64': { url: GH('zigtools/zls', '0.17.0', 'zls-x86_64-macos.tar.xz'), unpack: 'tar.xz' },
      'linux-x64': { url: GH('zigtools/zls', '0.17.0', 'zls-x86_64-linux.tar.xz'), unpack: 'tar.xz' },
      'linux-arm64': { url: GH('zigtools/zls', '0.17.0', 'zls-aarch64-linux.tar.xz'), unpack: 'tar.xz' }
    }
  },
  {
    id: 'clojure',
    exe: 'clojure-lsp',
    tag: '2026.10.15-11.42.38',
    assets: {
      'darwin-arm64': { url: GH('clojure-lsp/clojure-lsp', '2026.10.15-11.42.38', 'clojure-lsp-native-macos-aarch64.zip'), unpack: 'zip' },
      'darwin-x64': { url: GH('clojure-lsp/clojure-lsp', '2026.10.15-11.42.38', 'clojure-lsp-native-macos-amd64.zip'), unpack: 'zip' },
      'linux-x64': { url: GH('clojure-lsp/clojure-lsp', '2026.10.15-11.42.38', 'clojure-lsp-native-linux-amd64.zip'), unpack: 'zip' },
      'linux-arm64': { url: GH('clojure-lsp/clojure-lsp', '2026.10.15-11.42.38', 'clojure-lsp-native-linux-aarch64.zip'), unpack: 'zip' }
    }
  },
  {
    id: 'texlab',
    exe: 'texlab',
    tag: 'v5.26.0',
    assets: {
      'darwin-arm64': { url: GH('latex-lsp/texlab', 'v5.26.0', 'texlab-aarch64-macos.tar.gz'), unpack: 'tar.gz' },
      'darwin-x64': { url: GH('latex-lsp/texlab', 'v5.26.0', 'texlab-x86_64-macos.tar.gz'), unpack: 'tar.gz' },
      'linux-x64': { url: GH('latex-lsp/texlab', 'v5.26.0', 'texlab-x86_64-linux.tar.gz'), unpack: 'tar.gz' },
      'linux-arm64': { url: GH('latex-lsp/texlab', 'v5.26.0', 'texlab-aarch64-linux.tar.gz'), unpack: 'tar.gz' }
    }
  },
  {
    id: 'toml',
    exe: 'taplo',
    tag: '0.10.0',
    // ⚠️ `.gz` 是**单个文件**直接 gzip,不是 tar.gz。解开就是那个可执行文件,没有包内路径。
    assets: {
      'darwin-arm64': { url: GH('tamasfe/taplo', '0.10.0', 'taplo-darwin-aarch64.gz'), unpack: 'gz' },
      'darwin-x64': { url: GH('tamasfe/taplo', '0.10.0', 'taplo-darwin-x86_64.gz'), unpack: 'gz' },
      'linux-x64': { url: GH('tamasfe/taplo', '0.10.0', 'taplo-linux-x86_64.gz'), unpack: 'gz' },
      'linux-arm64': { url: GH('tamasfe/taplo', '0.10.0', 'taplo-linux-aarch64.gz'), unpack: 'gz' }
    }
  },
  {
    id: 'gleam',
    exe: 'gleam',
    tag: 'v1.19.2',
    assets: {
      'darwin-arm64': { url: GH('gleam-lang/gleam', 'v1.19.2', 'gleam-v1.19.2-aarch64-apple-darwin.tar.gz'), unpack: 'tar.gz' },
      'darwin-x64': { url: GH('gleam-lang/gleam', 'v1.19.2', 'gleam-v1.19.2-x86_64-apple-darwin.tar.gz'), unpack: 'tar.gz' },
      'linux-x64': { url: GH('gleam-lang/gleam', 'v1.19.2', 'gleam-v1.19.2-x86_64-unknown-linux-musl.tar.gz'), unpack: 'tar.gz' },
      'linux-arm64': { url: GH('gleam-lang/gleam', 'v1.19.2', 'gleam-v1.19.2-aarch64-unknown-linux-musl.tar.gz'), unpack: 'tar.gz' }
    }
  },
  {
    id: 'nim',
    exe: 'nimlangserver',
    tag: 'v1.16.0',
    assets: {
      'darwin-arm64': { url: GH('nim-lang/langserver', 'v1.16.0', 'nimlangserver-macos-arm64.zip'), unpack: 'zip' },
      'darwin-x64': { url: GH('nim-lang/langserver', 'v1.16.0', 'nimlangserver-macos-amd64.zip'), unpack: 'zip' },
      'linux-x64': { url: GH('nim-lang/langserver', 'v1.16.0', 'nimlangserver-linux-amd64.tar.gz'), unpack: 'tar.gz' },
      'linux-arm64': { url: GH('nim-lang/langserver', 'v1.16.0', 'nimlangserver-linux-arm64.tar.gz'), unpack: 'tar.gz' }
    }
  },
  {
    id: 'terraform',
    exe: 'terraform-ls',
    tag: '0.39.0',
    // 不走 GitHub release:HashiCorp 自己的分发站(§16.6 出口 ⑩)。
    assets: {
      'darwin-arm64': { url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_darwin_arm64.zip', unpack: 'zip' },
      'darwin-x64': { url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_darwin_amd64.zip', unpack: 'zip' },
      'linux-x64': { url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_linux_amd64.zip', unpack: 'zip' },
      'linux-arm64': { url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_linux_arm64.zip', unpack: 'zip' }
    }
  },
  {
    id: 'd',
    exe: 'serve-d',
    tag: 'v0.7.6',
    // ⚠️ serve-d **只出 x86_64**(mac 和 Linux 都没有 arm64 构建,2026-10-22 核过)。
    //    所以 Apple Silicon 的 mac 上这一条是空的 —— 下面那两档不是漏填。
    assets: {
      'darwin-x64': { url: GH('Pure-D/serve-d', 'v0.7.6', 'serve-d_0.7.6-osx-x86_64.tar.gz'), unpack: 'tar.gz' },
      'linux-x64': { url: GH('Pure-D/serve-d', 'v0.7.6', 'serve-d_0.7.6-linux-x86_64.tar.gz'), unpack: 'tar.gz' }
    }
  },
  {
    id: 'kotlin',
    exe: 'kotlin-language-server',
    tag: '1.3.13',
    // ⚠️⚠️ **这一条四个平台是同一个包,这不是复制粘贴错了。** kotlin-language-server
    //    是纯 JVM 的,上游只出一个平台无关的 `server.zip`(里面是 jar + 一个 sh 启动
    //    脚本)。上面的去重会认出同一个 URL,只下一次、只算一次 sha256。
    //
    //    **代价是它换到了另一个前提上**:包里没有 JVM,要跑起来得用户机器上有
    //    `java`(11+)。这就是 §16.2 的「A′ 档」—— 下载这一步和 A 档一模一样,
    //    但下完不一定能跑。那个前提靠 `needsRuntime` 在 known.ts 那条里声明,
    //    由 `probeRuntimes()` 在**目标机器上**量,见 §16.10。
    //
    // ⚠️ 上游 README 第一行自称 deprecated(指向 JetBrains 官方 kotlin-lsp)。
    //    2026-10-23 明确选了它而不是官方那个,理由在 §16.10 的决策表里 ——
    //    一句话:官方那个每平台 360MB、不在 GitHub、自称 Alpha、而且诊断是
    //    pull-based,和我们刚做完的 P3-c2 推送模型对不上。
    assets: {
      'darwin-arm64': { url: GH('fwcd/kotlin-language-server', '1.3.13', 'server.zip'), unpack: 'zip' },
      'darwin-x64': { url: GH('fwcd/kotlin-language-server', '1.3.13', 'server.zip'), unpack: 'zip' },
      'linux-x64': { url: GH('fwcd/kotlin-language-server', '1.3.13', 'server.zip'), unpack: 'zip' },
      'linux-arm64': { url: GH('fwcd/kotlin-language-server', '1.3.13', 'server.zip'), unpack: 'zip' }
    }
  }
]

// ── 干活 ─────────────────────────────────────────────────────────────────────

const CACHE = join(tmpdir(), 'selena-lsp-manifest')
const args = process.argv.slice(2)
const merge = args.includes('--merge')
const only = args.filter((a) => a !== '--merge')
if (merge && !only.length) {
  process.stderr.write('--merge 要跟至少一个 id(不跟就是全跑,那时候 merge 没有意义)。\n')
  process.exit(2)
}

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    c.stderr.on('data', (b) => (err += b))
    c.on('error', reject)
    c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} 退出码 ${code}:${err.slice(-400)}`))))
  })
}

async function download(url, dest) {
  if (existsSync(dest) && statSync(dest).size > 0) return 'cached'
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} ← ${url}`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
  return 'downloaded'
}

function sha256(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
  })
}

/** 解开包,回「可执行文件在包里的相对路径」。`gz` 那档没有包内路径,回 null。 */
async function findBinPath(file, unpack, exe) {
  if (unpack === 'gz') {
    // 单文件 gzip:解一下只为了证明它真能解开(以及确认不是个 tar.gz 被写错了 kind)。
    const out = join(CACHE, 'scratch.bin')
    await pipeline(createReadStream(file), createGunzip(), createWriteStream(out))
    const { size } = await stat(out)
    if (size < 1024) throw new Error(`${file} 解出来只有 ${size} 字节 —— 不像个可执行文件`)
    await rm(out, { force: true })
    return null
  }

  const scratch = join(CACHE, 'scratch')
  await rm(scratch, { recursive: true, force: true })
  await mkdir(scratch, { recursive: true })

  let names
  if (unpack === 'zip') {
    await unzipTo(file, scratch)
    names = (await listZip(file)).filter((e) => !e.isDir).map((e) => e.name)
  } else {
    await run('tar', ['-xf', file, '-C', scratch], undefined)
    names = []
    const walk = async (dir) => {
      for (const d of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, d.name)
        if (d.isDirectory()) await walk(p)
        else names.push(relative(scratch, p).split(sep).join('/'))
      }
    }
    await walk(scratch)
  }

  const hit = names.filter((n) => n === exe || n.endsWith(`/${exe}`))
  if (hit.length !== 1) {
    throw new Error(
      `在 ${file} 里找「${exe}」命中 ${hit.length} 条(${hit.join(', ') || '无'})。包里有:${names.slice(0, 25).join(', ')}`
    )
  }
  await rm(scratch, { recursive: true, force: true })
  return hit[0]
}

const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
const dest = join(import.meta.dirname, '..', 'src', 'main', 'lsp', 'download-assets.ts')

await mkdir(CACHE, { recursive: true })

const result = {}
const notes = []

for (const entry of PINNED) {
  if (only.length && !only.includes(entry.id)) continue
  result[entry.id] = { tag: entry.tag, assets: {} }
  // 同一个 URL 在多个平台上复用(clangd 的 mac universal)—— 只算一次。
  const seen = new Map()
  for (const [plat, a] of Object.entries(entry.assets)) {
    const cached = seen.get(a.url)
    if (cached) {
      result[entry.id].assets[plat] = { ...cached }
      process.stderr.write(`  ${entry.id}/${plat}  ← 同一个包\n`)
      continue
    }
    const file = join(CACHE, a.url.split('/').pop())
    const how = await download(a.url, file)
    const hash = await sha256(file)
    const binPath = await findBinPath(file, a.unpack, entry.exe)
    const rec = { url: a.url, sha256: hash, unpack: a.unpack, ...(binPath ? { binPath } : {}) }
    seen.set(a.url, rec)
    result[entry.id].assets[plat] = rec
    const mb = ((await stat(file)).size / 1048576).toFixed(1)
    process.stderr.write(`  ${entry.id}/${plat}  ${mb}MB ${how}  ${hash.slice(0, 12)}…  ${binPath ?? '(就是它本身)'}\n`)
  }
  const missing = PLATFORMS.filter((p) => !result[entry.id].assets[p])
  if (missing.length) notes.push(`${entry.id}: 上游不出 ${missing.join(' / ')} 的构建`)
}

// ── --merge:把这一趟没跑的那些条目从旧文件里原样接回来 ──────────────────────
//
// ⚠️ 读的是**生成出来的那个模块本身**,不是正则扒文本。正则扒的话,哪天 body 的排版一变
//    就会静默少接几条 —— 而少接的表现是「那条语言突然说上游不出这台机器的构建」,
//    一句假话,还查不到是这里出的。
if (merge) {
  const old = (await import(pathToFileURL(dest).href)).DOWNLOAD_ASSETS
  let kept = 0
  for (const [id, assets] of Object.entries(old)) {
    if (result[id]) continue
    // tag 旧文件里没存成数据(只在注释里)—— 从 PINNED 拿,那是同一个事实的源头。
    const pin = PINNED.find((e) => e.id === id)
    result[id] = { tag: pin ? pin.tag : '?', assets }
    kept++
  }
  process.stderr.write(`  --merge:原样接回 ${kept} 条(这一趟没有重新核它们的 sha256)\n`)
  // 接回来的那些也要重新算一遍"缺哪些平台",否则注释里只会剩这一趟跑的那条。
  for (const [id, v] of Object.entries(result)) {
    if (only.includes(id)) continue
    const miss = PLATFORMS.filter((pl) => !v.assets[pl])
    if (miss.length) notes.push(`${id}: 上游不出 ${miss.join(' / ')} 的构建`)
  }
  // 出表的顺序跟着 PINNED,不跟着 merge 进来的先后 —— 否则每次 --merge 都能把整张表的
  // 行序洗一遍,diff 里看不出到底改了什么。
  const ordered = {}
  for (const e of PINNED) if (result[e.id]) ordered[e.id] = result[e.id]
  for (const [id, v] of Object.entries(result)) if (!ordered[id]) ordered[id] = v
  for (const k of Object.keys(result)) delete result[k]
  Object.assign(result, ordered)
}

// ── 出 TS ────────────────────────────────────────────────────────────────────

const body = Object.entries(result)
  .map(([id, v]) => {
    const rows = Object.entries(v.assets)
      .map(
        ([plat, a]) =>
          `    '${plat}': {\n` +
          `      url: '${a.url}',\n` +
          `      sha256: '${a.sha256}',\n` +
          `      unpack: '${a.unpack}'${a.binPath ? `,\n      binPath: '${a.binPath}'` : ''}\n` +
          `    }`
      )
      .join(',\n')
    return `  // ${id} ${v.tag}\n  '${id}': {\n${rows}\n  }`
  })
  .join(',\n')

const out = `// ⚠️⚠️ **这个文件是生成的,别手改。** 改 \`scripts/lsp-download-manifest.mjs\` 里的
// \`PINNED\` 然后重跑:\`node scripts/lsp-download-manifest.mjs\`。
//
// 每一条的 sha256 都是**把那个包真拖下来自己算的**,binPath 是**解开包看出来的** ——
// 不是照着上游 README 抄的。理由见那个脚本的文件头。
//
// 平台键缺席 = **上游真的不出那个构建**,不是漏填:
${notes.map((n) => `//   · ${n}`).join('\n')}

import type { LspDownloadAsset, LspPlatform } from '../../shared/lsp'

/**
 * ⚠️ 用 \`satisfies\` 而不是写成 \`Record<string, …>\`:后者会让 \`DOWNLOAD_ASSETS['clangdd']\`
 *    这种拼错**编译期一声不吭**,运行期拿到 undefined,表现是那条语言在每台机器上都说
 *    「上游不出这台机器的构建」—— 一句彻头彻尾的假话。写成 satisfies 之后,拼错是红的。
 */
const ASSETS = {
${body}
} satisfies Record<string, Partial<Record<LspPlatform, LspDownloadAsset>>>

export const DOWNLOAD_ASSETS = ASSETS

/** 有产物的那些 id。known.ts 引用时拼错会被这个类型挡住。 */
export type DownloadAssetId = keyof typeof ASSETS
`

if (only.length && !merge) {
  process.stderr.write(`\n只跑了 ${only.join(',')},**不覆盖** download-assets.ts(会把没跑的那些抹掉)。\n`)
  process.stdout.write(out)
} else {
  await writeFile(dest, out)
  process.stderr.write(`\n写好了 ${dest}\n${notes.map((n) => `  · ${n}`).join('\n')}\n`)
}
