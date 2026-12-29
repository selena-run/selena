// 一次性探针(下划线前缀 = 用完即弃):在**那台 mac** 上实测 §16.3 ③ 的两件事
//   ① 我们自己 fetch 写下来的文件会不会被打上 com.apple.quarantine
//   ② Apple Silicon 上,上游 release 的二进制带没带签名;不带会是什么表现
//
// 关键:**不转述产品做法,直接调产品代码** —— fetchAndUnpack / makeExecutable 都是从
// src/main/lsp/download.ts 真身导入的(靠下面那个 resolve 钩子把 `./unzip` 补成 `.ts`)。
//
// 用法:node --experimental-strip-types scripts/_lsp-quarantine-probe.mjs [--self-test] [--only=a,b]
//
// 不写任何永久位置:自己 mkdtemp,跑完 rm -rf。

import { register } from 'node:module'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const STAMP = process.env.PROBE_STAMP ?? 'no-stamp'
// 同一台机器上要跑两遍(终端 node 一遍、Electron 应用二进制一遍),日志文件名得分得开。
const TAG = process.env.PROBE_TAG ?? 'node'

// ── 让 `import './unzip'` 这种无扩展名的相对 specifier 解析到 .ts ────────────────
const hook = `
export async function resolve(spec, ctx, next) {
  if (spec.startsWith('./') || spec.startsWith('../')) {
    try { return await next(spec, ctx) } catch { return next(spec + '.ts', ctx) }
  }
  return next(spec, ctx)
}`
register('data:text/javascript,' + encodeURIComponent(hook))

const here = fileURLToPath(new URL('.', import.meta.url))
const { fetchAndUnpack, makeExecutable, sha256File } = await import(join(here, '../src/main/lsp/download.ts'))
const assetsMod = await import(join(here, '../src/main/lsp/download-assets.ts'))
const ASSETS = assetsMod.DOWNLOAD_ASSETS ?? assetsMod.default

// 跑哪几条。挑的是 darwin-arm64 里四种 unpack 方式各一条(gz / tar.xz / tar.gz / zip),
// 外加一条 native-image zip。clangd(95MB)故意不要,太大。
const PICK = [
  ['toml', '--version'],      // taplo-darwin-aarch64.gz      —— 单文件 gzip,解开就是可执行文件
  ['zig', 'version'],         // zls-aarch64-macos.tar.xz     —— 外部 tar
  ['texlab', '--version'],    // texlab-aarch64-macos.tar.gz  —— 外部 tar
  ['terraform', '--version'], // terraform-ls_…_darwin_arm64.zip —— 自带 unzip.ts
  ['nim', '--version']        // nimlangserver-macos-arm64.zip   —— 自带 unzip.ts
]

// 排练用:在这台 Linux 上拿 linux-x64 跑一遍把脚本的 bug 抖出来,免得去宿主上才发现。
const PLAT = process.env.PROBE_PLAT ?? 'darwin-arm64'

const only = (process.argv.find((a) => a.startsWith('--only=')) ?? '').slice(7)
const picks = only ? PICK.filter(([k]) => only.split(',').includes(k)) : PICK

function sh(cmd, args, opts = {}) {
  return new Promise((res) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    let out = '', err = ''
    let timedOut = false
    c.on('error', (e) => { err += `spawn error: ${e.message}` })
    c.stdout.on('data', (b) => (out += b))
    c.stderr.on('data', (b) => (err += b))
    // ⚠️ 我们自己掐的那一刀要和「系统把它 SIGKILL 了」区分开 —— timedOut 就是干这个的,
    //    不标的话 Gatekeeper 杀和超时杀在输出里长得一模一样。
    const killer = setTimeout(() => { timedOut = true; c.kill('SIGKILL') }, opts.timeoutMs ?? 15000)
    killer.unref?.()
    c.on('close', (code, signal) => {
      clearTimeout(killer)
      res({ code, signal, out: out.slice(0, 4000), err: err.slice(0, 4000), timedOut })
    })
  })
}

// ⚠️ run_on_host 回给我的是**尾部**约 200 行,中间会被悄悄吃掉。所以每一条产物单独写一个
//    小日志文件,用 artifacts 取回来 —— 一条一个文件,谁也不会被截。
let buf = []
function log(s = '') { buf.push(String(s)); console.log(s) }
async function flush(name) {
  await mkdir('.selena-out', { recursive: true })
  await writeFile(`.selena-out/quar-${TAG}-${name}.log`, buf.join('\n') + '\n')
  buf = []
}

function show(label, r) {
  log(`\n$ ${label}`)
  log(`  exit=${r.code} signal=${r.signal}${r.timedOut ? ' (TIMED OUT, 是我们自己掐的,不是系统杀的)' : ''}`)
  if (r.out.trim()) log('  --- stdout ---\n' + r.out.trimEnd().split('\n').map((l) => '  ' + l).join('\n'))
  if (r.err.trim()) log('  --- stderr ---\n' + r.err.trimEnd().split('\n').map((l) => '  ' + l).join('\n'))
  if (!r.out.trim() && !r.err.trim()) log('  (no output)')
}

if (process.argv.includes('--self-test')) {
  console.log(`[${STAMP}] self-test: 产品代码导入成功`)
  console.log('  fetchAndUnpack =', typeof fetchAndUnpack, ' makeExecutable =', typeof makeExecutable, ' sha256File =', typeof sha256File)
  for (const [k] of PICK) console.log(`  ${k}/${PLAT} =`, JSON.stringify(ASSETS[k]?.[PLAT]))
  process.exit(0)
}

const root = await mkdtemp(join(tmpdir(), 'lsp-quar-'))
console.log(`[${STAMP}] 临时根目录 ${root}`)
console.log(`[${STAMP}] uname -m = ${(await sh('uname', ['-m'])).out.trim()}`)

try {
  // ── 测量工具的分辨力(阳性对照)──────────────────────────────────────────────
  // 「xattr -l 什么都没打印」既可能是真没有,也可能是这个量具根本看不见它。先证明它看得见。
  log(`[${STAMP}] 探针版本戳 / node ${process.version} / cwd ${process.cwd()}`)
  log('\n════════ 对照组 0:xattr -l 能不能看见 quarantine ════════')
  const ctl = join(root, 'control.txt')
  await writeFile(ctl, 'hello\n')
  show(`xattr -l ${ctl}   (刚用 node writeFile 写的,没动过)`, await sh('xattr', ['-l', ctl]))
  show(`xattr -p com.apple.quarantine ${ctl}   (同上,字面读那一个属性)`, await sh('xattr', ['-p', 'com.apple.quarantine', ctl]))
  await sh('xattr', ['-w', 'com.apple.quarantine', '0081;00000000;ProbeFake;', ctl])
  show(`xattr -l ${ctl}   (手工 xattr -w 种了一个之后)`, await sh('xattr', ['-l', ctl]))
  show(`xattr -p com.apple.quarantine ${ctl}   (种了之后 —— 这条证明量具有分辨力)`, await sh('xattr', ['-p', 'com.apple.quarantine', ctl]))
  await flush('00-control')

  for (const [key, verArg] of picks) {
    const asset = ASSETS[key]?.[PLAT]
    if (!asset) { log(`\n!! ${key} 没有 ${PLAT} 条目,跳过`); continue }
    log(`\n\n════════════════ ${key} (unpack=${asset.unpack})  [${STAMP}] ════════════════`)
    log(`url    ${asset.url}`)
    log(`sha256 ${asset.sha256}`)
    const scratch = join(root, key)

    // ── 这一步就是产品代码本身 ───────────────────────────────────────────────
    const t0 = Date.now()
    const r = await fetchAndUnpack(asset, { scratchDir: scratch, onNote: (n) => log(`  [note] ${n}`) })
    log(`  fetchAndUnpack -> ${JSON.stringify(r)}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`)
    if (!r.ok) { await flush(key); continue }
    const bin = r.binAbs

    // 下完/解完**立刻**看,chmod 之前
    const archName = (await readdir(scratch)).filter((f) => f !== 'pkg')
    for (const a of archName) {
      show(`xattr -l ${join(scratch, a)}      ← fetch 直接写下来的归档,解包前`, await sh('xattr', ['-l', join(scratch, a)]))
      show(`xattr -p com.apple.quarantine ${join(scratch, a)}`, await sh('xattr', ['-p', 'com.apple.quarantine', join(scratch, a)]))
    }
    show(`xattr -l ${bin}      ← 解出来的可执行文件(chmod 之前)`, await sh('xattr', ['-l', bin]))
    show(`ls -l@O ${bin}`, await sh('ls', ['-l@O', bin]))

    await makeExecutable(bin)
    show(`xattr -l ${bin}      ← makeExecutable(chmod 0755)之后`, await sh('xattr', ['-l', bin]))
    show(`xattr -p com.apple.quarantine ${bin}   ← 装完那一刻的可执行文件`, await sh('xattr', ['-p', 'com.apple.quarantine', bin]))

    show(`file ${bin}`, await sh('file', [bin]))
    show(`lipo -info ${bin}`, await sh('lipo', ['-info', bin]))
    show(`codesign -dv --verbose=4 ${bin}`, await sh('codesign', ['-dv', '--verbose=4', bin]))
    show(`codesign -v --verbose=4 ${bin}   (验签)`, await sh('codesign', ['-v', '--verbose=4', bin]))
    show(`spctl -a -vv ${bin}`, await sh('spctl', ['-a', '-vv', bin]))
    show(`spctl -a -t open --context context:primary-signature -vv ${bin}`, await sh('spctl', ['-a', '-t', 'open', '--context', 'context:primary-signature', '-vv', bin]))

    // ── 真的跑一次 ───────────────────────────────────────────────────────────
    show(`${bin} ${verArg}   ← 真执行`, await sh(bin, [verArg], { timeoutMs: 20000 }))

    // ── 对照组:curl 下同一个 URL,看 curl 打不打 quarantine ──────────────────
    //    只对第一条做 —— 问题是「curl 和 fetch 一不一样」,一条就够,多下 25MB 没有新信息。
    if (key === picks[0][0]) {
      const curlOut = join(scratch, 'via-curl.bin')
      const cr = await sh('curl', ['-sSL', '-o', curlOut, asset.url], { timeoutMs: 900000 })
      log(`\n$ curl -sSL -o ${curlOut} <同一个 url>  exit=${cr.code}`)
      show(`xattr -l ${curlOut}   ← curl 写的同一个包`, await sh('xattr', ['-l', curlOut]))
      show(`xattr -p com.apple.quarantine ${curlOut}   ← curl 那份`, await sh('xattr', ['-p', 'com.apple.quarantine', curlOut]))
    }
    await flush(key)
  }

  // ── 对照组 2:把签名摘掉再跑,看 arm64 没签名到底什么表现 ────────────────────
  const first = picks[0]?.[0]
  const firstAsset = first ? ASSETS[first]?.[PLAT] : null
  if (firstAsset) {
    log(`\n\n════════ 对照组 2:${first} 摘掉签名之后再执行  [${STAMP}] ════════`)
    const src = join(root, first)
    const found = await sh('sh', ['-c', `find ${src}/pkg ${src} -maxdepth 3 -type f -perm -111 2>/dev/null | head -1`])
    const binCopySrc = found.out.trim()
    if (binCopySrc) {
      const copy = join(root, 'unsigned-copy')
      await sh('cp', [binCopySrc, copy])
      show(`codesign --remove-signature ${copy}`, await sh('codesign', ['--remove-signature', copy]))
      show(`codesign -dv --verbose=4 ${copy}`, await sh('codesign', ['-dv', '--verbose=4', copy]))
      show(`${copy} ${picks[0][1]}   ← 没签名的 arm64 可执行文件,真执行`, await sh(copy, [picks[0][1]], { timeoutMs: 20000 }))
      show(`xattr -l ${copy}`, await sh('xattr', ['-l', copy]))
    } else {
      log('  (没找到可执行文件,跳过)')
    }
    await flush('99-unsigned-control')
  }
} finally {
  await rm(root, { recursive: true, force: true })
  console.log(`\n[${STAMP}] 已删除 ${root}`)
  console.log(`[${STAMP}] 残留检查:`, (await sh('sh', ['-c', `ls -d ${root} 2>&1`])).out.trim() || (await sh('sh', ['-c', `ls -d ${root} 2>&1`])).err.trim())
}
