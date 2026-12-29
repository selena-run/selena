#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// 【一次性探针】download 档 LSP 条目,走**节点 harness 的 RPC** 这条路,真联网真装。
// ─────────────────────────────────────────────────────────────────────────────
//
// 回答三件事(找我干这活的人原话):
//
//  ① 打包有没有把 download-assets.ts 带进去 —— 跑一次 scripts/build-harness-node.mjs,
//     在产物 .cjs 里直接 grep url/sha256。
//  ② `lsp.install` 用一条 download 档的 id(toml)调下去,真的能装上握手吗 —— 真起一个
//     节点进程(和 e2e/lsp-node-probe.mjs 同一套起法:真 bundle + 真 HTTP /rpc + Bearer),
//     真联网下载 taplo 的 release,poll 到 done,再拿装出来的那份真发一次 lsp.definition
//     (证明"握手成功",不只是"文件落盘了")。
//  ③ 上游不出本机产物的那一支(clangd,没有 linux-arm64)—— 期望干净失败,错误带上
//     "上游不出 linux-arm64 的构建" + hint("brew install llvm..."),而且这条错误要
//     **完整穿过控制面那侧 remote-fs.ts 的校验**,不能被吞成 null / 泛泛的"失败了"。
//
// ③ 的验证方式:不经过真实 registry/colima(那条依赖整条 electron 链,裸 node 起不来),
// 而是用 scripts/_lsp-download-rpc-loader.mjs 把 `remote-fs.ts` 的 `./registry` 依赖
// 顶替成一个只做"转发 HTTP /rpc"的夹具(scripts/_lsp-download-rpc-fixture-registry.mjs)。
// `remote-fs.ts` 自己的 coerce 逻辑(lspInstallState 那一套)一行没动 —— 换的只是网络层,
// 不是我们正在验的那层。
//
// ⚠️ 这个脚本**真的联网下载**(taplo release,~4.6MB)。clangd 那一支因为上游没有
//    linux-arm64 产物,不会真的发任何下载请求。
//
// ⚠️ 自证身份:下面的 STAMP + 几份源码的 sha256 打在最前面(产物是不是这次改动之后现 build 的),别信"看起来对"。
//
// 跑法(仓库根):
//   node --import ./scripts/_lsp-download-rpc-hook.mjs scripts/_lsp-download-rpc-probe.mjs

import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(REPO, 'dist', 'harness-node', 'selena-harness-node.cjs')
const PORT = 8894 // 避开 8790(真 colima 节点)、8811(h7 探针)、8893(lsp-node-probe)
const TOKEN = 'selena-lsp-download-rpc-probe-secret-0123456789ab' // 一次性测试密钥(≥32),非真实凭证

let failed = 0
const results = []
function check(id, what, pass, got) {
  results.push({ id, what, pass, got })
  if (!pass) failed++
  console.log(`${pass ? '  ✅' : '  ❌'} ${id} ${what}${pass ? '' : `\n       实际读数: ${JSON.stringify(got, null, 2).slice(0, 2000)}`}`)
}

function sha(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)
}

console.log(`STAMP   lsp-download-rpc-probe/2026-10-22/a`)
console.log(`node    ${process.version}  ${process.platform}-${process.arch}`)
for (const f of [
  'src/main/lsp/download-assets.ts',
  'src/main/lsp/install.ts',
  'src/main/lsp/known.ts',
  'src/main/harness/remote-fs.ts',
  'src/main/harness/node/rpc.ts',
  'src/main/harness/node/lsp.ts'
]) {
  console.log(`src     ${f}  sha256:${sha(join(REPO, f))}`)
}

// ── ① 打包有没有带上 download-assets.ts ──────────────────────────────────────
console.log('\n── ① build-harness-node 的产物里,DOWNLOAD_ASSETS 的数据在不在 ──')
const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-harness-node.mjs')], {
  cwd: REPO,
  encoding: 'utf8'
})
if (built.status !== 0) {
  console.error(`节点 bundle 没出来(退出码 ${built.status}):\n${built.stdout ?? ''}\n${built.stderr ?? ''}`)
  process.exit(2)
}
const bundleSrc = readFileSync(BUNDLE, 'utf8')
check(
  'B1',
  'bundle 里有 taplo(toml)linux-arm64 的真实下载 url',
  bundleSrc.includes('https://github.com/tamasfe/taplo/releases/download/0.10.0/taplo-linux-aarch64.gz'),
  bundleSrc.includes('taplo-linux-aarch64')
)
check(
  'B2',
  'bundle 里有那个 url 对应的 sha256(不是只带了 url、漏了校验和)',
  bundleSrc.includes('033681d01eec8376c3fd38fa3703c79316f5e14bb013d859943b60a07bccdcc3'),
  null
)
// esbuild 默认 charset 是 ascii:非 ASCII 字符在产物里会被转成 `\uXXXX` 转义(运行期求值
// 完全等价,只是源码字节看着不一样)。所以这里按 ASCII 前缀 + 转义形式的「系」分别判,
// 别被这个编码细节拖着把一条真的"没被摇树摇掉"的证据判成假。
check(
  'B3',
  'bundle 里 clangd 的 hint 原文还在(验证整条 LspInstallSpec 过了 esbuild 没被摇掉;' +
    '"系"字在产物里是 \\u7CFB 转义,属 esbuild 默认 charset 的编码细节,不是内容丢失)',
  bundleSrc.includes('brew install llvm(mac)/ apt install clangd(Debian ') &&
    (bundleSrc.includes('系') || bundleSrc.includes('\\u7cfb') || bundleSrc.includes('\\u7CFB')),
  null
)
// 粗量一下有多少条 github releases 下载 url 过了 bundle —— 10 条 download 档每条至少 1 个
// 平台(toml/texlab/clojure/zig/gleam/nim/terraform/lua 有 4 档,clangd 3 档,d 2 档),
// 下限按最保守的估计写(每条至少 2 个 url)。
const urlCount = (bundleSrc.match(/releases\/download\//g) ?? []).length
check('B4', `bundle 里 releases/download/ 出现次数 ≥ 20(实际 ${urlCount},说明不是只带了一两条就被摇树摇掉了别的)`, urlCount >= 20, urlCount)

// ── 夹具:沙箱根 + 一个带 .git 的项目 + 假 home ──────────────────────────────
const SANDBOX = mkdtempSync(join(tmpdir(), 'lsp-download-rpc-probe-'))
const CWD_ROOT = join(SANDBOX, 'cwdroot')
const PROJECT = join(CWD_ROOT, 'proj')
const FAKE_HOME = join(SANDBOX, 'home')
mkdirSync(join(PROJECT, '.git'), { recursive: true }) // toml/clangd 的 rootMarkers 兜底全是 ['.git']
mkdirSync(FAKE_HOME, { recursive: true })
const TOML_TEXT = 'name = "probe"\nversion = "0.0.1"\n'
writeFileSync(join(PROJECT, 'a.toml'), TOML_TEXT)

const MANAGED_TOML_BIN = join(FAKE_HOME, '.selena-lsp', 'lsp', 'toml', 'bin', 'taplo')

// ── 起真节点(和 e2e/lsp-node-probe.mjs 同一套起法)────────────────────────────
const node = spawn(process.execPath, [BUNDLE], {
  env: {
    ...process.env,
    SELENA_NODE_TOKEN: TOKEN,
    SELENA_NODE_HOST: '127.0.0.1',
    SELENA_NODE_PORT: String(PORT),
    SELENA_NODE_CWD_ROOT: CWD_ROOT,
    HOME: FAKE_HOME // nodeLspDir() = join(homedir(), '.selena-lsp'),装出来的东西随夹具一起删
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
const nodeLog = []
node.stdout.on('data', (d) => nodeLog.push(String(d)))
node.stderr.on('data', (d) => nodeLog.push(String(d)))

function cleanup() {
  try {
    node.kill('SIGTERM')
  } catch {
    /* 已经死了 */
  }
  try {
    rmSync(SANDBOX, { recursive: true, force: true })
  } catch {
    /* 下次开机会清 */
  }
}
process.on('exit', cleanup)

async function rawRpc(req, timeoutMs = 20_000) {
  const res = await fetch(`http://127.0.0.1:${PORT}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(req),
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (res.status !== 200) return { httpStatus: res.status }
  return res.json()
}

async function waitHealthy() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) return true
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

/** 控制面那侧真实用的 remoteFsTry —— 走 _lsp-download-rpc-loader.mjs 顶替过的 './registry'。 */
async function loadRemoteFs() {
  const mod = await import(new URL('../src/main/harness/remote-fs.ts', import.meta.url))
  return mod
}

async function pollInstall(remoteFsTry, serverId, { viaRemoteFs = true } = {}) {
  const begun = Date.now()
  let last
  const seen = new Set()
  for (;;) {
    const r = viaRemoteFs
      ? await remoteFsTry('probe-harness', { op: 'lsp.installStatus', serverId })
      : { ok: true, value: (await rawRpc({ op: 'lsp.installStatus', serverId })).value }
    last = r?.ok ? r.value : null
    if (last?.phase) seen.add(last.phase)
    if (last?.phase === 'done' || last?.phase === 'failed') break
    // ⚠️ 这个上限是按**网速**定的,不是按"装一个包该多久"。2026-10-22 这台沙箱到
    //    github release 只有 **14 KB/s**(curl 实测),2 分钟连 taplo 都下不完 ——
    //    于是三条断言全红,红的全是网络,产品一行问题都没有。给够 10 分钟。
    if (Date.now() - begun > 10 * 60_000) break
    await new Promise((s) => setTimeout(s, 300))
  }
  return { last, seen, tookMs: Date.now() - begun }
}

async function main() {
  console.log(`\n节点 bundle: ${BUNDLE}\n沙箱根: ${CWD_ROOT}\n假 HOME: ${FAKE_HOME}\n`)
  if (!(await waitHealthy())) {
    console.error('节点没起来。它的输出:\n' + nodeLog.join(''))
    process.exit(2)
  }

  // ── ② 真实平台 ────────────────────────────────────────────────────────────
  console.log('\n── ② lsp.status 的 platform 字段(控制面只传 serverId,argv/平台节点自己判)──')
  const statusRaw = await rawRpc({ op: 'lsp.status', root: PROJECT, extraIds: ['toml', 'clangd'] })
  check(
    'P1',
    `lsp.status 回包里 platform === 'linux-arm64'(这台机器的真实平台)`,
    statusRaw?.ok === true && statusRaw.value?.platform === 'linux-arm64',
    statusRaw?.value?.platform
  )
  const tomlRowBefore = (statusRaw?.value?.servers ?? []).find((s) => s?.spec?.id === 'toml')
  check(
    'P2',
    'toml 这一行此刻还没装(resolvedPath: null)—— 给 L3 的"装完变了"一个基线',
    tomlRowBefore?.resolvedPath === null,
    tomlRowBefore
  )

  // ── 装 toml:经由真实 remote-fs.ts(网络层换成夹具,校验逻辑是真的)────────────
  const { remoteFsTry } = await loadRemoteFs()
  process.env.SELENA_LSP_PROBE_PORT = String(PORT)
  process.env.SELENA_LSP_PROBE_TOKEN = TOKEN

  console.log('\n── ③ lsp.install(toml)—— 真联网下载 taplo,走 remote-fs.ts 的 remoteFsTry ──')
  const t0 = Date.now()
  const installStart = await remoteFsTry('probe-harness', {
    op: 'lsp.install',
    root: PROJECT,
    serverId: 'toml',
    extraIds: ['toml']
  })
  check(
    'L1',
    'lsp.install 立刻回一个「在装」的状态(不阻塞到装完,/rpc 没有推送通道)',
    installStart.ok === true && ['preparing', 'installing', 'linking'].includes(installStart.value?.phase),
    installStart
  )

  const { last: tomlDone, seen, tookMs } = await pollInstall(remoteFsTry, 'toml')
  console.log(`   poll ${Math.round(tookMs / 1000)}s,见过的阶段: ${[...seen].join(',')}`)
  check(
    'L2',
    `toml 装完:phase === 'done',「<dir>/bin/taplo」是条软链,而 resolvedPath 是**解过链的真身**(mac 上伴随文件靠这个才找得到,见 catalog.ts 的 realBin)(${Math.round((Date.now() - t0) / 1000)}s)`,
    tomlDone?.phase === 'done' &&
      existsSync(MANAGED_TOML_BIN) &&
      lstatSync(MANAGED_TOML_BIN).isSymbolicLink() &&
      tomlDone.resolvedPath === realpathSync(MANAGED_TOML_BIN),
    {
      状态: tomlDone,
      入口软链: MANAGED_TOML_BIN,
      入口在不在: existsSync(MANAGED_TOML_BIN),
      解过链的真身: existsSync(MANAGED_TOML_BIN) ? realpathSync(MANAGED_TOML_BIN) : null
    }
  )

  console.log('\n── ③b lsp.status 复核:装完之后这一行真的变了 ──')
  const statusAfter = await remoteFsTry('probe-harness', { op: 'lsp.status', root: PROJECT, extraIds: ['toml'] })
  const tomlRowAfter = (statusAfter.ok ? (statusAfter.value?.servers ?? []) : []).find((s) => s?.spec?.id === 'toml')
  check(
    'L3',
    'status 里 toml 那一行:resolvedFrom === managed,resolvedPath 和装的时候回的一致(都是解过链的真身)',
    statusAfter.ok === true &&
      tomlRowAfter?.resolvedFrom === 'managed' &&
      existsSync(MANAGED_TOML_BIN) &&
      tomlRowAfter?.resolvedPath === realpathSync(MANAGED_TOML_BIN),
    tomlRowAfter
  )

  console.log('\n── ③c 真握手:拿刚装的那一份发一次 lsp.definition ──')
  const defResult = await remoteFsTry('probe-harness', {
    op: 'lsp.definition',
    root: PROJECT,
    path: 'a.toml',
    line: 0,
    column: 0,
    text: TOML_TEXT,
    gates: { toml: 'on' },
    extraIds: ['toml']
  })
  const badProblems = (defResult.ok ? defResult.value?.problems : []) ?? []
  const brokenKinds = new Set(['spawn-failed', 'crashed', 'handshake-timeout', 'request-timeout', 'not-installed'])
  check(
    'L4',
    'lsp.definition 对刚装的 taplo 发出去:asked 里有 toml,且没有 spawn-failed/crashed/handshake-timeout 这类握手失败的 problem' +
      '(taplo 对这个位置没有"定义"很正常,回 locations:[] 不算失败 —— 真正的分辨力在 problems 里有没有握手类错误)',
    defResult.ok === true &&
      defResult.value?.asked?.includes('toml') &&
      !badProblems.some((p) => brokenKinds.has(p?.kind)),
    { asked: defResult.value?.asked, problems: defResult.value?.problems }
  )

  // ── ④ clangd:上游不出 linux-arm64,期望干净失败且错误穿过 remote-fs.ts ──────
  console.log('\n── ④ lsp.install(clangd)—— 上游不出这台机器的构建,期望干净失败 ──')
  const clangdStart = await remoteFsTry('probe-harness', {
    op: 'lsp.install',
    root: PROJECT,
    serverId: 'clangd',
    extraIds: ['clangd']
  })
  const { last: clangdDone } = await pollInstall(remoteFsTry, 'clangd')
  // 同一个任务,直接问节点本体要**没经过** remote-fs.ts coerce 的原始 JSON,用来和上面
  // coerce 之后的结果逐字比对 —— 这才是在验证"没有被吞/被改写",不是空口说没有。
  const rawClangd = await rawRpc({ op: 'lsp.installStatus', serverId: 'clangd' })

  check(
    'L5',
    "clangd 装不上,但不是崩 / 不是空结果:phase === 'failed' 且带着一条说得出口的 error",
    clangdDone?.phase === 'failed' && typeof clangdDone?.error === 'string' && clangdDone.error.length > 0,
    clangdDone
  )
  check(
    'L6',
    "错误信息说的是「上游不出 linux-arm64 的构建」,不是「装失败了」这种含糊话(两者对用户是完全不同的下一步)",
    typeof clangdDone?.error === 'string' && clangdDone.error.includes('上游不出') && clangdDone.error.includes('linux-arm64'),
    clangdDone?.error
  )
  check(
    'L7',
    '错误信息里带着那句 hint(brew install llvm / apt install clangd)',
    typeof clangdDone?.error === 'string' &&
      clangdDone.error.includes('brew install llvm') &&
      clangdDone.error.includes('apt install clangd'),
    clangdDone?.error
  )
  check(
    'L8',
    '⚠️ 分辨力最关键的一条 —— remote-fs.ts coerce 之后的 error 和节点原始回包的 error **逐字相同**' +
      '(证明 remoteFsTry 没有在校验里把它吞成 null 或改写成别的话)',
    typeof clangdDone?.error === 'string' &&
      typeof rawClangd?.value?.error === 'string' &&
      clangdDone.error === rawClangd.value.error,
    { coerce后: clangdDone?.error, 节点原始: rawClangd?.value?.error }
  )

  console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 条没过`} —— 共 ${results.length} 条`)
  if (failed > 0) console.log('\n节点自己的输出:\n' + nodeLog.join(''))
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('探针自己炸了:', err)
  console.error('节点输出:\n' + nodeLog.join(''))
  process.exit(3)
})
