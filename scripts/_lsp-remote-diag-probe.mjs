#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// 【一次性探针】P3-c2-2 远程档诊断 —— 对着**真节点进程**走完整个循环(方案 §17.4)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这支补的是单测永远碰不到的那一段。两侧的单测各自都绿,而这条链有**六个接缝**,
// 每一个坏掉的表现都是"屏幕上没有红线",一句话都不会说:
//
//   RemoteDiagnostics(真类,src/main/lsp/remote-diagnostics.ts)
//     → remoteFsTry(真 coerce,src/main/harness/remote-fs.ts)
//       → 真 HTTP POST /rpc + Bearer
//         → 真 bundle(dist/harness-node/selena-harness-node.cjs,零 electron)
//           → 真 rpc.ts 的闸(rootWithin / relInRoot)
//             → 真 harness/node/lsp.ts 的 diagRoots / rev / 租约
//               → 真 DocBuffers → 真 LspPool → **真的 language server 子进程**
//                 → 它真的吐 textDocument/publishDiagnostics
//                   → 快照跨 HTTP 回来 → applySnapshot → push 到渲染层
//
// ⚠️ 为什么不写成 vitest:`remote-fs.ts` 的 `./registry` 挂着一整条 electron 依赖链,
//    而**换掉它就等于不再验那条链**。这里用 `scripts/_lsp-download-rpc-loader.mjs`
//    (P5-b 那支探针留下的)只把 `./registry` 这一个 specifier 顶成"转发 HTTP /rpc"
//    的夹具 —— `remoteFsTry` 往下的 coerce 一行没动。
//
// ## 跑法(仓库根)
//
//   node --import ./scripts/_lsp-download-rpc-hook.mjs scripts/_lsp-remote-diag-probe.mjs
//
// 端口 **8799**:8790 是他真在跑的那个执行节点(重启会断掉他所有会话),8811 是 h7,
// 8893 / 8894 是另外两支 LSP 探针。
//
// ## 跑多久
//
// 约 **70s**,大头是 D6 那条租约 —— 租约 30s、扫描每 10s,最坏 40s 才回收。那条等得值:
// 它是整个资源回收设计**唯一**的量具,而它失效的表现是"VM 里多出一个永远不退的
// language server",没有任何人会报这个 bug。
//
// ⚠️ 自证身份:下面的 STAMP + 几份源码 sha256 打在最前面(同
//    纪律:别信"看起来对",要能指着读数说
//    这一趟跑的是哪一版)。

import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(REPO, 'dist', 'harness-node', 'selena-harness-node.cjs')
const PORT = 8799
const TOKEN = 'selena-lsp-remote-diag-probe-secret-0123456789ab' // 一次性测试密钥(≥32),非真实凭证
const HARNESS = 'probe-node' // 夹具 registry 不看这个 id,但它要原样穿过 RemoteDiagnostics

// 夹具 registry(scripts/_lsp-download-rpc-fixture-registry.mjs)从 env 读端口/令牌。
process.env.SELENA_LSP_PROBE_PORT = String(PORT)
process.env.SELENA_LSP_PROBE_TOKEN = TOKEN

const { RemoteDiagnostics } = await import('../src/main/lsp/remote-diagnostics.ts')
const { remoteFsTry } = await import('../src/main/harness/remote-fs.ts')
const { isInstallable } = await import('../src/main/lsp/install.ts')
const { knownServers } = await import('../src/main/lsp/known.ts')

// ── 判定 ────────────────────────────────────────────────────────────────────
let failed = 0
function check(id, what, pass, got) {
  if (!pass) failed++
  console.log(
    `${pass ? '  ✅' : '  ❌'} ${id} ${what}` +
      (pass ? '' : `\n       实际读数: ${String(JSON.stringify(got ?? null, null, 2)).slice(0, 1800)}`)
  )
}

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16)

console.log('STAMP   lsp-remote-diag-probe/2026-10-24/a')
console.log(`node    ${process.version}  ${process.platform}-${process.arch}`)
for (const f of [
  'src/main/lsp/remote-diagnostics.ts',
  'src/main/lsp/doc-buffers.ts',
  'src/main/harness/node/lsp.ts',
  'src/main/harness/node/rpc.ts',
  'src/main/harness/remote-fs.ts'
]) {
  console.log(`src     ${f}  sha256:${sha(join(REPO, f))}`)
}

// ── 那个会吐诊断的 server ────────────────────────────────────────────────────
//
// 和 `e2e/lsp-node-probe.mjs` 的 wave-lsp 同源,但**只实现诊断这一路** —— 这支探针不碰
// definition/references/rename,多实现的那几条只会让"到底是哪一步坏了"更难读。
//
// 规则是确定的:文本里每一行含 `ERR` ⇒ 一条 error 诊断,`WARN` ⇒ 一条 warning。
// 全量推(LSP 的 publishDiagnostics 本来就是全量),所以"改好了"天然表现为一包空数组。
//
// ⚠️ **异步吐**(setTimeout 20ms):真 server 没有一个是在 didChange 的同一个 tick 里
//    回诊断的,而同步吐会把"控制面必须靠轮询才看得见"这件事盖掉 —— 节点那边 `rev++`
//    发生在 docSync 这条 RPC 还没回的时候,于是**下一拍轮询的 since 恰好撞对**,
//    整条 rev 比较形同虚设,探针会在一个产品里不存在的时序上全绿。
const FAKE_SERVER = `#!/usr/bin/env node
'use strict'
const url = require('url')
let buf = Buffer.alloc(0)

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n')
  process.stdout.write(body)
}

function publish(uri, text, version) {
  const items = []
  text.split('\\n').forEach((l, i) => {
    const at = l.indexOf('ERR')
    if (at >= 0) items.push({
      range: { start: { line: i, character: at }, end: { line: i, character: at + 3 } },
      severity: 1, code: 'W001', source: 'wave', message: 'wave: 这一行有错'
    })
    const w = l.indexOf('WARN')
    if (w >= 0) items.push({
      range: { start: { line: i, character: w }, end: { line: i, character: w + 4 } },
      severity: 2, code: 'W002', source: 'wave', message: 'wave: 这一行可疑'
    })
  })
  setTimeout(() => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: items } }), 20)
}

function onMessage(msg) {
  if (msg.method === 'initialize') {
    // ⚠️ definitionProvider 要声明。这个 server 一条定义也查不出来(下面 fall-through
    //    回 null),但**不声明的话 ask.ts 在同步文档之前就判出"不支持"**,server 起是起来了、
    //    didOpen 却没发出去 —— 搭便车那一脚踩空,而读数长得像"诊断功能坏了"。
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true } } })
    return
  }
  if (msg.method === 'textDocument/didOpen') {
    const d = msg.params.textDocument
    publish(d.uri, d.text, d.version)
    return
  }
  if (msg.method === 'textDocument/didChange') {
    publish(msg.params.textDocument.uri, msg.params.contentChanges[0].text, msg.params.textDocument.version)
    return
  }
  if (msg.method === 'shutdown') { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
  if (msg.method === 'exit') { process.exit(0) }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null })
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf('\\r\\n\\r\\n')
    if (sep < 0) return
    const header = buf.slice(0, sep).toString('utf8')
    const m = /Content-Length:\\s*(\\d+)/i.exec(header)
    if (!m) { buf = buf.slice(sep + 4); continue }
    const len = Number(m[1])
    if (buf.length < sep + 4 + len) return
    const body = buf.slice(sep + 4, sep + 4 + len).toString('utf8')
    buf = buf.slice(sep + 4 + len)
    try { onMessage(JSON.parse(body)) } catch { /* 坏帧忽略 */ }
  }
})
`

// ── 夹具 ────────────────────────────────────────────────────────────────────
//
// CWD_ROOT/                 ← 节点的沙箱根(rootWithin 的上界)
//   proj/                   ← 主戏:D1~D5 + D7 都在这棵树上
//     wave.root / .selena/lsp.json / node_modules/.bin/wave-lsp / src/main.wave
//   lonely/                 ← **D6 专用的第二棵树**,理由见 D6
//     同上一套
const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-remote-diag-')))
const CWD_ROOT = join(SANDBOX, 'cwdroot')
const PROJECT = join(CWD_ROOT, 'proj')
const LONELY = join(CWD_ROOT, 'lonely')
const FAKE_HOME = join(SANDBOX, 'home')
mkdirSync(FAKE_HOME, { recursive: true })

// ── R 那一族要用的假 JDK ─────────────────────────────────────────────────────
//
// 这台 Linux 沙箱**既没有 java 也没有 ruby**(实测 2026-10-24)。不种一个的话,
// 「runtimes 过线让按钮出现」这条在这台机器上**没有任何分辨力**:`runtimes` 恒为 `{}`,
// 把整格丢掉和如实回一个空对象,`isInstallable` 的读数一模一样,闸删了照样绿
// (拒绝类断言要让别的条件全成立)。
//
// 种的是**探测口径里的那条路**:`$JAVA_HOME/bin/java`。这不是在伪造"java 能跑",
// 是在给这条线路一个确定的输入 —— 被测对象是 rev/coerce/按钮判据这条链,不是 JDK。
//
// ⚠️ 版本行要打到 **stderr**。`java -version` 的输出在 stderr 不在 stdout(JDK 的老
//    毛病,install.ts 的 RUNTIME_PROBES 顶注写着)—— 打到 stdout 的话这个假 JDK 比真
//    JDK 还好探,而那正好会把那条注释保护的东西绕过去。
const FAKE_JDK = join(SANDBOX, 'jdk')
mkdirSync(join(FAKE_JDK, 'bin'), { recursive: true })
writeFileSync(join(FAKE_JDK, 'bin', 'java'), '#!/bin/sh\necho \'openjdk version "21.0.5" 2024-10-15 LTS\' >&2\n')
chmodSync(join(FAKE_JDK, 'bin', 'java'), 0o755)
/** 指着一个**不存在**的目录 —— R5 用它验「有 Java 但启动脚本够不到」那一态过线。 */
const GONE_JDK = join(SANDBOX, 'jdk-gone')

const SPEC = {
  id: 'wave',
  name: 'Wave',
  languages: ['wave'],
  fileMatch: ['.wave'],
  rootMarkers: ['wave.root'],
  command: { argv: ['wave-lsp'] }
}

function makeTree(dir, fileText) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, '.selena'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true })
  const bin = join(dir, 'node_modules', '.bin', 'wave-lsp')
  writeFileSync(bin, FAKE_SERVER)
  chmodSync(bin, 0o755)
  writeFileSync(join(dir, 'wave.root'), '')
  writeFileSync(join(dir, '.selena', 'lsp.json'), JSON.stringify({ servers: [SPEC] }))
  writeFileSync(join(dir, 'src', 'main.wave'), fileText)
}

// 第 2 行有错(0-based line 1)。磁盘上这一份**和后面推过去的内容不一样** —— 见 D1 的 ⚠️。
const DISK_TEXT = ['def hello()', '  ok', ''].join('\n')
const V1 = ['def hello()', '  ERR here', ''].join('\n')
const V2 = ['def hello()', '  ERR here', '  WARN there', ''].join('\n')
const V3 = ['def hello()', '  ok', '  ok', ''].join('\n')

makeTree(PROJECT, DISK_TEXT)
makeTree(LONELY, DISK_TEXT)

// ── 先把 bundle 出一遍 ──────────────────────────────────────────────────────
// 理由同 e2e/lsp-node-probe.mjs:`build-if-stale` 看的是 out/ 的 stamp,`dist/harness-node/`
// 不在它的判据里 —— "源码改了、bundle 是上周的"完全不会报错,只会让这一趟拿旧 bundle 跑一片绿。
const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-harness-node.mjs')], {
  cwd: REPO,
  encoding: 'utf8'
})
if (built.status !== 0) {
  console.error(`节点 bundle 没出来(退出码 ${built.status}):\n${built.stdout ?? ''}\n${built.stderr ?? ''}`)
  process.exit(2)
}
console.log(`bundle  ${BUNDLE}  sha256:${sha(BUNDLE)}`)
console.log('')

// ── 起节点 ──────────────────────────────────────────────────────────────────
let node = null
const nodeLog = []

function startNode(extraEnv = {}) {
  node = spawn(process.execPath, [BUNDLE], {
    env: {
      ...process.env,
      SELENA_NODE_TOKEN: TOKEN,
      SELENA_NODE_HOST: '127.0.0.1',
      SELENA_NODE_PORT: String(PORT),
      SELENA_NODE_CWD_ROOT: CWD_ROOT,
      HOME: FAKE_HOME,
      JAVA_HOME: FAKE_JDK,
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  node.stdout.on('data', (d) => nodeLog.push(String(d)))
  node.stderr.on('data', (d) => nodeLog.push(String(d)))
}

async function stopNode() {
  if (!node) return
  const dead = new Promise((r) => node.once('exit', r))
  try {
    node.kill('SIGTERM')
  } catch {
    /* 已经死了 */
  }
  await Promise.race([dead, sleep(3000)])
  node = null
}

function cleanup() {
  try {
    node?.kill('SIGKILL')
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function rpc(req, timeoutMs = 20_000) {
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
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) return true
    } catch {
      /* 还没起来 */
    }
    await sleep(100)
  }
  return false
}

// ── 控制面:和 lsp-ipc.ts:1092 **同一套接线** ────────────────────────────────
//
// 三条 op 怎么发、gates 从哪儿取、推到哪条管子 —— 逐字照搬产品里那段,只把 `fanout` 换成
// 一个收集器,`gatesFor` 换成一张固定表。换掉的两样都不在被测范围里。
const pushes = []
const statuses = []
const syncCalls = []
/** 每一拍轮询**真带回了快照**的那几次(长度 = 那一包里有几条)。见 `poll` 里的 ⚠️。 */
const pollWithItems = []

// 节流和轮询都**调快**:产品里是 800 / 1200ms,这里 120 / 200ms。
// ⚠️ 调的是**节拍,不是语义** —— `RemoteDiagnostics` 的 syncMs/pollMs 本来就是依赖注入的
//    口子(deps.syncMs/pollMs)。rev 比较、哨兵、倒退重推这些判据一个字都没动。
//    不调的话这支探针要跑 4 分钟,而多出来的 3 分钟全是在等两个 setTimeout。
const SYNC_MS = 120
const POLL_MS = 200

const diag = new RemoteDiagnostics({
  sync: async (a) => {
    syncCalls.push({ path: a.path, version: a.version })
    const r = await remoteFsTry(a.harnessId, {
      op: 'lsp.docSync',
      root: a.root,
      path: a.path,
      text: a.text,
      version: a.version,
      gates: { wave: 'on' },
      extraIds: []
    })
    return r.ok ? r.value : null
  },
  close: (a) => remoteFsTry(a.harnessId, { op: 'lsp.docClose', root: a.root, path: a.path }),
  poll: async (a) => {
    const r = await remoteFsTry(a.harnessId, { op: 'lsp.diagnostics', root: a.root, since: a.since })
    // ⚠️ 单独记"这一拍回了多少条诊断"。`pushes` 看不见这件事:全量快照每拍都回来的话,
    //    `applySnapshot` 的 `seen` 比对会把它整个吃掉,屏幕上一个字都不变 —— 删掉节点
    //    那条 `since === rev` 早退,`pushes` 的读数一模一样(2026-10-24 变异实测)。
    //    代价全在隧道上,所以量具也得在隧道上。
    if (r.ok && Array.isArray(r.value?.items)) pollWithItems.push(r.value.items.length)
    return r.ok ? r.value : null
  },
  onRemoteStatus: (s) => statuses.push(s),
  push: (p) => pushes.push(p),
  syncMs: SYNC_MS,
  pollMs: POLL_MS
})

/**
 * 等到 `pushes` 里出现满足条件的一包,或者超时。
 *
 * ⚠️ 回的是**那一包**,不是 true/false:断言要能指着实际读数说话。超时回 null。
 */
async function waitPush(pred, ms = 8000) {
  const until = Date.now() + ms
  for (;;) {
    for (let i = pushes.length - 1; i >= 0; i--) if (pred(pushes[i])) return pushes[i]
    if (Date.now() > until) return null
    await sleep(50)
  }
}

const REL = 'src/main.wave'
const errAt2 = (p) => p.items.length === 1 && p.items[0].line === 2 && p.items[0].severity === 'error'

async function main() {
  startNode()
  if (!(await waitHealthy())) {
    console.error('节点没起来:\n' + nodeLog.join(''))
    process.exit(2)
  }

  // ── D6 的时钟从这儿开始走 ────────────────────────────────────────────────
  //
  // ⚠️ 这棵树**只 docSync 一次,之后再也不碰**。租约只被 `lsp.diagnostics` 续
  //    (node/lsp.ts 的 `e.askedAt = Date.now()`),所以让 `RemoteDiagnostics` 管它的话
  //    那个 200ms 的轮询会把租约一直续下去,D6 永远等不到到期 —— 必须用一棵**没人轮询**
  //    的树。放在最前面是为了让它的 30s 和主戏并行烧掉,不额外占时间。
  const lonelySync = await rpc({
    op: 'lsp.docSync',
    root: LONELY,
    path: REL,
    text: V1,
    version: 1,
    gates: { wave: 'on' }
  })
  const leaseClockStart = Date.now()
  check('D0', 'D6 的第二棵树同步上了(它是后面租约那条的前提)', lonelySync?.ok === true && lonelySync.value?.synced === true, lonelySync)

  // ── D1:打开一份远程 buffer,红线真的跨隧道回来了 ──────────────────────────
  //
  // ⚠️ 推过去的 V1 **和磁盘上那份不一样**(磁盘是 DISK_TEXT,没有 ERR)。这是刻意的 ——
  //    整条 docSync 存在的唯一理由就是"server 要看编辑器里那份没保存的内容"。两份写成
  //    一样的话,`lsp.docSync` 整条路删掉这支探针照样全绿:server 直接读磁盘也能报出
  //    同一条红线(文件头那段 ⚠️ 说的就是这个失效)。
  diag.open({ projectId: 'p1', harnessId: HARNESS, root: PROJECT, path: REL, text: V1, version: 1 })

  // ── D0b:**搭便车**(决策 ㉓)—— 没用过一次语言服务,就该一条红线都没有 ─────
  //
  // `DocBuffers.syncToLive` 只对**已经活着**的实例说话,`lsp.docSync` 不会为诊断新起
  // 一个 server。所以这一刻的正确读数是"同步成功 + 快照是空的",而不是红线。
  //
  // ⚠️ 这条不是在记录一个缺陷,是在**钉住那个决定**。没有它的话,哪天有人顺手让
  //    docSync 去 `acquire` 一个实例,代价(每打开一个文件就多一个常驻 server 进程、
  //    决策 ⑥ 那个空着的内存阈值)会在没人注意的情况下被付掉。§17.7 那张表里它对应的
  //    那一行写的是「还没连上语言服务」—— 一句说得出口的话,不是沉默。
  await sleep(600)
  const hitch = await rpc({ op: 'lsp.diagnostics', root: PROJECT, since: 0 })
  check(
    'D0b',
    '搭便车:docSync 成功但没起 server ⇒ 快照是空的、rev 还在 1(决策 ㉓)',
    hitch?.ok === true && hitch.value?.rev === 1 && Array.isArray(hitch.value?.items) && hitch.value.items.length === 0,
    hitch
  )

  // 按一次 ⌥.(真发一条 `lsp.definition`)—— 产品里红线就是从这一脚开始有的。
  const kick = await rpc({
    op: 'lsp.definition',
    root: PROJECT,
    path: REL,
    line: 1,
    column: 1,
    text: V1,
    gates: { wave: 'on' }
  })
  check('D0c', '那一脚 ⌥. 真把 server 起起来了(回包成形,不是 null)', kick?.ok === true, kick)

  const d1 = await waitPush((p) => p.projectId === 'p1' && p.path === REL && errAt2(p))
  // D1 红的时候,「是哪一跳断的」才是要的信息:控制面发出去了没(syncCalls)、节点手上
  // 到底有没有(直接 rpc 问一次)。只打 `pushes: []` 的话,六个接缝一个都排除不掉。
  const d1raw = d1 === null ? await rpc({ op: 'lsp.diagnostics', root: PROJECT, since: 0 }) : null
  check('D1', '远程 buffer 的诊断跨隧道回来了,位置/等级/来源都对得上', d1 !== null, {
    d1,
    pushes,
    syncCalls,
    statuses,
    '节点手上的快照': d1raw
  })
  check(
    'D1b',
    '诊断内容逐字对得上(message/code/source/列号)',
    d1?.items?.[0]?.message === 'wave: 这一行有错' &&
      d1?.items?.[0]?.code === 'W001' &&
      d1?.items?.[0]?.source === 'wave' &&
      d1?.items?.[0]?.column === 3,
    d1?.items?.[0]
  )
  check('D1c', 'serverId 是 wave(Monaco 的 owner 要靠它分组)', d1?.serverId === 'wave', d1)
  check(
    'D1d',
    '「够得到那台机器」报了一次 ok(§17.7 的常驻指示)',
    statuses.some((s) => s.projectId === 'p1' && s.path === REL && s.status === 'ok'),
    statuses
  )

  // ── D2:稳态空转 —— 一拍一拍地问,但一个字都不再推 ──────────────────────
  //
  // 这条钉的是 `since === rev ⇒ items: null` 那条早退。坏掉的表现**不是报错**,是全屏
  // 红线每 200ms 被清掉再画回来(闪),以及隧道上每拍一份全量快照。
  const beforeIdle = pushes.length
  const pollsBefore = pollWithItems.length
  await sleep(POLL_MS * 8)
  check('D2', `稳态空转 8 拍,一包都没多推(${beforeIdle} → ${pushes.length})`, pushes.length === beforeIdle, {
    beforeIdle,
    now: pushes.length,
    tail: pushes.slice(beforeIdle)
  })

  // D2b:**隧道上也要安静**。上面那条量的是"屏幕变没变",这条量的是"线上走没走东西" ——
  // 两者可以背离:全量快照每拍都回来,`applySnapshot` 的 `seen` 比对照样把它吃掉,
  // 屏幕一个字不变。节点那条 `since === rev` 早退的全部价值就在这条上。
  check(
    'D2b',
    `稳态空转 8 拍,回包一次快照都不该带(实际带了 ${pollWithItems.length - pollsBefore} 次)`,
    pollWithItems.length === pollsBefore,
    { pollsBefore, now: pollWithItems.length, sizes: pollWithItems.slice(pollsBefore) }
  )

  // ── D3:改一次内容,rev 递增,新那条红线自己回来 ─────────────────────────
  diag.change({ projectId: 'p1', path: REL, text: V2, version: 2 })
  const d3 = await waitPush((p) => p.projectId === 'p1' && p.items.length === 2)
  check(
    'D3',
    '改完之后两条诊断都回来了(error 第 2 行 + warning 第 3 行)',
    d3 !== null &&
      d3.items[0].severity === 'error' &&
      d3.items[0].line === 2 &&
      d3.items[1].severity === 'warning' &&
      d3.items[1].line === 3,
    d3
  )

  // ── D4:改好了 —— 空数组必须真的推出去,而且**不带 cleared** ────────────
  //
  // ⚠️ 这两件事是一条断言里的两半,不能只验前半。`items: []` 身上压着两句相反的话
  //    (「看过了,干净」vs「没人看了,收摊」),混掉的后果是底部那行字在 server 被收掉时
  //    写「没有问题」—— 一句假话,长得和好消息一模一样(shared/lsp.ts 的 `cleared` 顶注)。
  diag.change({ projectId: 'p1', path: REL, text: V3, version: 3 })
  const d4 = await waitPush((p) => p.projectId === 'p1' && p.items.length === 0)
  check('D4', '改好之后推了一包空的(红线要真的清掉)', d4 !== null, { d4, tail: pushes.slice(-3) })
  check('D4b', '这包空的**不带 cleared** —— 它是结论,不是收摊', d4 !== null && d4.cleared === undefined, d4)

  // ── D5:闸 —— 越界的 root 不许问到任何东西 ───────────────────────────────
  //
  // ⚠️ 要让"别的条件全成立",否则绿在别的原因上:
  //    `${CWD_ROOT}/../lonely-outside` 这条路指向沙箱根**外面**,但沙箱根外面本来就没有
  //    这棵树 —— 那样它会绿在"没有这个目录",闸删掉照样绿。所以指的是 SANDBOX 下真实
  //    存在的 `home`:它存在、可读、在沙箱根之外,唯一拦住它的只有 `rootWithin`。
  const outside = await rpc({ op: 'lsp.diagnostics', root: FAKE_HOME, since: 0 })
  check('D5', 'lsp.diagnostics 对沙箱根外的 root 被拒(第一道闸)', outside?.ok === false, outside)
  const outsidePath = await rpc({
    op: 'lsp.docSync',
    root: PROJECT,
    path: '../../home/x.wave',
    text: V1,
    version: 1,
    gates: { wave: 'on' }
  })
  check('D5b', 'lsp.docSync 的 path 逃逸被拒(第二道闸)', outsidePath?.ok === false, outsidePath)

  // ── D5c:只读的轮询**不许**把 root 种进表里 ──────────────────────────────
  //
  // 钉的是 node/rpc.ts 那条 ⚠️:一条只读的轮询凭什么建条目?建了就是种一个空租约,
  // 而那张表的全部意义是"有人正在看这些文件"。坏掉的表现:第二次问回的是 rev 1
  // (条目被第一次问建出来了),于是控制面再也收不到"该重推"的哨兵。
  const NEVER = join(CWD_ROOT, 'proj') // 真 root,但下面用一个**没同步过任何 buffer** 的子树
  const untouched = join(NEVER, 'src') // 不是 root marker 所在处 ⇒ diagRoots 里没有这个键
  const q1 = await rpc({ op: 'lsp.diagnostics', root: untouched, since: 0 })
  const q2 = await rpc({ op: 'lsp.diagnostics', root: untouched, since: 0 })
  check(
    'D5c',
    '连问两次没同步过的 root,两次都是哨兵 rev:0(轮询不种条目)',
    q1?.ok === true && q1.value?.rev === 0 && q2?.ok === true && q2.value?.rev === 0,
    { q1, q2 }
  )

  // ── D6:租约 —— 没人问的那一组,节点自己收掉 ─────────────────────────────
  //
  // 租约 30s、扫描每 10s ⇒ 最坏 40s。上面那棵 `lonely` 的时钟从 `leaseClockStart` 起走,
  // 主戏已经烧掉一部分,这儿补齐剩下的。
  //
  // ⚠️ `proj` 这一边必须**同时还活着**。少了这半边,"扫描把所有东西都删了"和"扫描按租约
  //    删对了"读数一模一样 —— 这是对照组,不是凑数的。
  const waited = Date.now() - leaseClockStart
  const need = 44_000 - waited
  if (need > 0) {
    console.log(`\n  … D6 等租约到期,还要 ${Math.ceil(need / 1000)}s(租约 30s + 扫描 10s 的最坏情形)`)
    await sleep(need)
  }
  const lonelyAfter = await rpc({ op: 'lsp.diagnostics', root: LONELY, since: 1 })
  check(
    'D6',
    '没人问的那棵树,租约到期后回哨兵 rev:0(那组 buffer 被收掉了)',
    lonelyAfter?.ok === true && lonelyAfter.value?.rev === 0,
    lonelyAfter
  )
  check(
    'D6b',
    '节点日志里说出口了(关掉几份 buffer)',
    /诊断租约到期/.test(nodeLog.join('')),
    nodeLog.join('').slice(-1200)
  )
  const projAfter = await rpc({ op: 'lsp.diagnostics', root: PROJECT, since: 0 })
  check(
    'D6c',
    '【对照组】一直被轮询着的那棵树**没**被扫掉(rev ≥ 1)',
    projAfter?.ok === true && (projAfter.value?.rev ?? 0) >= 1,
    projAfter
  )

  // ── D7:节点重启 —— `rev: 0` 哨兵必须把整组 buffer 重推上去 ────────────────
  //
  // 这是那个哨兵存在的全部理由。节点重启之后它手上**没有我们的 buffer 了**,而用户此刻
  // 多半没在打字 —— 不主动重推的话,这个文件从此再也不会有红线,一句话都不会说。
  //
  // 先把内容改回"有错"的那一版并等它落位,这样后面每一步都有一个可观测的基线。
  diag.change({ projectId: 'p1', path: REL, text: V1, version: 4 })
  const before7 = await waitPush((p) => p.projectId === 'p1' && errAt2(p))
  check('D7a', '重启前先把红线种回去(D7 的对照基线)', before7 !== null, before7)

  await stopNode()
  const syncsBefore = syncCalls.length
  const pushesBefore = pushes.length
  startNode()
  if (!(await waitHealthy())) {
    console.error('节点重启后没起来:\n' + nodeLog.join(''))
    process.exit(2)
  }
  // 重推是**控制面主动**发起的:没有任何用户编辑,`lsp.docSync` 却又发出去了。
  const until7 = Date.now() + 10_000
  while (syncCalls.length === syncsBefore && Date.now() < until7) await sleep(50)
  check('D7', '节点重启 ⇒ 哨兵 rev:0 ⇒ 控制面自己把 buffer 重推上去(用户一个键都没按)', syncCalls.length > syncsBefore, {
    syncsBefore,
    now: syncCalls.length,
    tail: syncCalls.slice(syncsBefore)
  })
  // ⚠️ 要**等那一趟 docSync 落地**,不能读完 syncCalls 就立刻问节点:`syncCalls.push` 在
  //    `deps.sync` 的第一行,那时候 HTTP 还没发出去。少了这个等,读到的是哨兵 0,而真相
  //    是"早了 20ms"—— 一条会偶发红、且红得像产品 bug 的断言。
  let back = null
  for (const until = Date.now() + 8000; Date.now() < until; ) {
    back = await rpc({ op: 'lsp.diagnostics', root: PROJECT, since: 0 })
    if (back?.ok === true && (back.value?.rev ?? 0) >= 1) break
    await sleep(100)
  }
  check(
    'D7b',
    '重推之后节点手上又有这个 root 了(不再是哨兵 0)',
    back?.ok === true && (back.value?.rev ?? 0) >= 1,
    back
  )

  // ── D7c:**搭便车的代价,要量出来** ──────────────────────────────────────
  //
  // 节点重启 = 池子也空了。buffer 重推回去了,但没有任何 server 在跑 ⇒ **红线不会自己
  // 回来**,要再用一次语言服务。这是决策 ㉓ 的直接后果,不是缺陷 —— 但它必须有量具:
  // 写文档时"重启后自愈"这句话只对了一半,而差的那一半正好是用户看得见的那一半。
  await sleep(POLL_MS * 6)
  const quiet = pushes.slice(pushesBefore).filter((p) => p.items.length > 0)
  check('D7c', '【搭便车的代价】重启后红线**不会**自己回来(池子也空了,要再按一次 ⌥.)', quiet.length === 0, quiet)

  const kick2 = await rpc({
    op: 'lsp.definition',
    root: PROJECT,
    path: REL,
    line: 1,
    column: 1,
    text: V1,
    gates: { wave: 'on' }
  })
  check('D7d', '再按一次 ⌥. 之后 server 回来了', kick2?.ok === true, kick2)
  const d7e = await waitPush((p) => p.projectId === 'p1' && errAt2(p) && pushes.indexOf(p) >= pushesBefore, 10_000)
  check('D7e', '红线跟着回来了(整条链在重启之后完好)', d7e !== null, {
    d7e,
    tail: pushes.slice(pushesBefore)
  })

  // ── D8:关掉 buffer —— 不推空包,但节点那份要真的关 ──────────────────────
  const pushesBeforeClose = pushes.length
  diag.close({ projectId: 'p1', path: REL })
  await sleep(POLL_MS * 4)
  check(
    'D8',
    '关 buffer **不**推空包(下游 model 跟着一起没了)',
    pushes.length === pushesBeforeClose,
    pushes.slice(pushesBeforeClose)
  )
  check('D8b', '站点也收干净了(没人看的项目不该继续问)', diag.siteCount === 0 && diag.openCount === 0, {
    siteCount: diag.siteCount,
    openCount: diag.openCount
  })

  // ── D9:打开一个**没有语言服务**的后缀 —— 隧道上该安静下来 ────────────────
  //
  // 这一条是 2026-10-24 做变异验分辨力时顺出来的。`lsp.docSync` 碰上"这个后缀这台机器上
  // 没有条目"回的是 `{synced:false, noSpec}`,而节点**刻意不建 diagRoot**(建了就是种一个
  // 空租约)。于是这个站点的每一拍轮询都拿到哨兵 `rev:0`,控制面把它当成"节点那边重来过
  // 了"、整组标回 pending、再推一次全文 —— 下一拍又是 0。**一个永不收敛的循环**,
  // 稳态下每个轮询周期一份全文过隧道,而这个文件根本不会有任何红线。
  //
  // 量的是 `syncCalls` 的增量。**恰好 2 次**,两次都是该发生的:
  //   ① `diag.open` → `flushOne` 把这份 buffer 推过去(节点回 noSpec,不建 diagRoot);
  //   ② 第一拍轮询读到哨兵 `rev:0`,`site.rev` 从 `-1` 跨到 `0` —— 哨兵的**边沿**,重推一次。
  // 之后 `site.rev` 已经是 0,边沿不再成立,隧道安静。跟着拍数线性涨就是上面那个循环。
  //
  // ⚠️ 写成 `=== 2` 而不是 `<= 2`,是为了让它**两头**都有分辨力:
  //    上界抓"哨兵当电平"(回归成每拍重推);下界抓"哨兵支被整个删掉"——
  //    那样 `site.rev` 停在 `-1`、`0 < -1` 不成立,② 不会发生,读数掉到 1。
  //    后者就是 2026-10-24 那次 M1 变异,当时本探针对它零分辨力。
  //
  // ⚠️ 必须用 **LONELY** 这棵树,不能用 `PROJECT`。`PROJECT` 的 diagRoot 早就被那份
  //    `.wave` buffer 建出来了(rev ≥ 1),轮询拿到的根本不是哨兵 —— 放在那棵树上这条
  //    会绿在"根本没走到那条分支"上,一个字都没测到(第一版就是这么写的,读数 1 次)。
  //    LONELY 在 D6 租约到期时被节点忘干净了,正好是"控制面有 buffer、节点不认识这个 root"。
  writeFileSync(join(LONELY, 'src', 'notes.xyz'), '随便写点什么\n')
  const syncsBefore9 = syncCalls.length
  diag.open({ projectId: 'p2', harnessId: HARNESS, root: LONELY, path: 'src/notes.xyz', text: '随便写点什么\n', version: 1 })
  const TICKS = 10
  await sleep(POLL_MS * TICKS + 300)
  const grew = syncCalls.length - syncsBefore9
  check(
    'D9',
    `没有条目的后缀 + 节点不认识这个 root:${TICKS} 拍里该同步 2 次(开 + 哨兵边沿),实际 ${grew} 次`,
    grew === 2,
    { grew, ticks: TICKS, tail: syncCalls.slice(syncsBefore9).slice(0, 6) }
  )
  diag.close({ projectId: 'p2', path: 'src/notes.xyz' })

  // ── R:顺带验远程档的 runtimes(§16.10 末那条「仍欠」)────────────────────
  //
  // 问的不是"节点能不能探到 java",而是:**节点探到的那两格,经过 remote-fs 的 coerce
  // 之后,还够不够让设置页决定画不画那颗按钮**。这条链上任何一处把 `runtimes` 丢掉,
  // 远程档的按钮就永远不出现 —— 而设置页只会安静地少一颗按钮,不报任何错。
  const st = await remoteFsTry(HARNESS, { op: 'lsp.status', root: PROJECT, extraIds: [] })
  check('R1', 'lsp.status 过得了 remote-fs 的 coerce', st.ok === true, st)
  const runtimes = st.ok ? (st.value?.runtimes ?? {}) : {}
  const problems = st.ok ? (st.value?.runtimeProblems ?? {}) : {}
  check(
    'R2',
    'runtimes 这一格真的过线了(不是 undefined,也不是被 coerce 吞成空)',
    st.ok === true && st.value?.runtimes !== undefined,
    { runtimes, problems }
  )
  check(
    'R2b',
    'runtimeProblems 这一格也过线了(2026-10-24 新加的那格)',
    st.ok === true && st.value?.runtimeProblems !== undefined,
    { runtimes, problems }
  )
  // ⚠️ 「detail 不许过线」那条**不在这儿验**:这一趟 JAVA_HOME 是好的,`problems` 是空对象,
  //    写在这儿的断言恒真、闸删了照样绿。它在下面 R5b,那儿才真有一条 problem 可看。
  check(
    'R2d',
    '节点真把它那台的 jvm 探出来了(21.0.5,来自种进去的 JAVA_HOME)',
    runtimes.jvm === '21.0.5',
    { runtimes, problems }
  )

  // 拿过线的这两格,真跑一次画不画按钮的判据。
  const toolchains = st.ok ? (st.value?.toolchains ?? undefined) : undefined
  const plat = st.ok ? st.value?.platform : undefined
  const specOf = (id) => knownServers().find((x) => x.spec.id === id)?.spec
  // ⚠️ npm 档的样本从 **known.ts** 里挑,不是 catalog.ts 里那七条内置的。`specOf` 查的是
  //    `knownServers()` —— pyright 住在 `catalog.ts`,在这儿查是 `undefined`,那条断言会
  //    红在"查不到",读起来却像"npm 档不可装"。
  const bash = specOf('bash')
  const kotlin = specOf('kotlin')
  check('R3', '节点报了它自己的 platform(按钮判据要用)', typeof plat === 'string' && plat.length > 0, st.ok ? st.value : st)
  check(
    'R3b',
    'npm 档(bash-language-server)在远程这台上可装 —— 这颗按钮该画',
    bash !== undefined && isInstallable(bash, plat, toolchains, runtimes) === true,
    { plat, runtimes, toolchains, bash: bash?.install }
  )
  // ── R4:这才是 §16.10 末那条「仍欠」要的那一条 ───────────────────────────
  //
  // kotlin 是 A′ 档(download + needsRuntime jvm ≥ 11)。**同一个 spec、同一个 platform,
  // 只换 runtimes 这一格**,按钮从不画变成画 —— 链上任何一处把 runtimes 丢了,远程档的
  // kotlin 按钮就永远不出现,而设置页只会安静地少一颗按钮,不报任何错。
  const canKotlin = kotlin !== undefined && isInstallable(kotlin, plat, toolchains, runtimes)
  check('R4', 'kotlin 的按钮画出来了 —— 靠的是远程那台报过来的 jvm', canKotlin === true, {
    canKotlin,
    jvm: runtimes.jvm,
    plat
  })
  check(
    'R4b',
    '【对照组】同一个 spec,runtimes 换成 {} ⇒ 不画(翻转确实来自这一格)',
    kotlin !== undefined && isInstallable(kotlin, plat, toolchains, {}) === false,
    { plat, toolchains }
  )
  check(
    'R4c',
    '【对照组】runtimes 没问出来(undefined)⇒ 不画(保守侧)',
    kotlin !== undefined && isInstallable(kotlin, plat, toolchains, undefined) === false,
    { plat, toolchains }
  )

  // ── R5:第三态也要过线 —— 「有 Java,但启动脚本够不到它」 ────────────────
  //
  // 换一个指着不存在目录的 JAVA_HOME 重启节点。`versions` 这一格和"没装 Java"长得
  // 一模一样,两者的建议却是相反的(一个去装、一个去改 JAVA_HOME)—— 分开它们的全部
  // 信息就在 `runtimeProblems` 里,这条验的是那一格真的跨得过隧道。
  await stopNode()
  startNode({ JAVA_HOME: GONE_JDK })
  if (!(await waitHealthy())) {
    console.error('节点第三次没起来:\n' + nodeLog.join(''))
    process.exit(2)
  }
  const st2 = await remoteFsTry(HARNESS, { op: 'lsp.status', root: PROJECT, extraIds: [] })
  const rt2 = st2.ok ? (st2.value?.runtimes ?? {}) : {}
  const pb2 = st2.ok ? (st2.value?.runtimeProblems ?? {}) : {}
  check(
    'R5',
    'JAVA_HOME 指错 ⇒ versions 里没有 jvm,但 problems 里有 home-invalid',
    rt2.jvm === undefined && pb2.jvm?.problem === 'home-invalid',
    { rt2, pb2 }
  )
  check(
    'R5b',
    'detail(那个路径)**没有**跟着过线 —— 自由串不从对面收',
    pb2.jvm !== undefined && !('detail' in pb2.jvm),
    pb2.jvm
  )
  check(
    'R5c',
    '这一态下 kotlin 的按钮不画(和「没有 Java」同样不画,但话不一样)',
    kotlin !== undefined && isInstallable(kotlin, plat, toolchains, rt2) === false,
    { rt2 }
  )

  diag.stopAll()
  await stopNode()

  console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 条没过`}`)
  if (failed > 0) {
    console.log('\n── 节点日志尾部 ──\n' + nodeLog.join('').slice(-4000))
  }
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  console.error('\n── 节点日志尾部 ──\n' + nodeLog.join('').slice(-4000))
  process.exit(2)
})
