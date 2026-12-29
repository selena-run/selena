#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// P3⑤ —— 把语言服务放到**真的执行节点进程**里跑一遍(§12)
// ─────────────────────────────────────────────────────────────────────────────
//
// 这支探针补的是单测永远碰不到的那一段:
//
//   真 bundle(dist/harness-node/selena-harness-node.cjs,零 electron)
//     → 真 HTTP `POST /rpc` + Bearer 鉴权
//       → 真 rpc.ts 的闸(rootWithin / relInRoot)
//         → 真 harness/node/lsp.ts → 真 lsp/ask.ts → 真 LspPool
//           → **真的 language server 子进程**(下面那个会说 LSP 的 wave-lsp)
//             → 回包跨 HTTP 回来,路径**已经是项目相对的**
//
// ⚠️ 这里**没有 VM**。缺的那一维是"另一台机器",不是"另一个进程" —— 节点是真的另起
//    一个进程、说真的 HTTP、过真的闸。要补上最后那一维得 `run_on_host` 去摸 colima,
//    那是另一档(e2e/colima/h7-probe.sh 的路子)。这支探针在**任何机器上**都能跑完,
//    `npm test` 不需要一台 VM。
//
// 跑法:`npm run e2e:lspnode`(= `node e2e/lsp-node-probe.mjs`)。
// bundle 由探针**自己** build,不用调用方记得 —— 理由见下面「先把 bundle 出一遍」那段。
//
// 判定项 L1~L9 / R1~R6 / E1~E6 见下面每个 step 的标题。任意一条不过 → 非 0 退出 + 打出实际读数。
//
// R 那一族(改名,P3-c1 / 2026-10-22)和别的不是一个性质:它是整条链上**唯一一个会改
// 文件**的动作。所以除了"答案对不对",还单钉了一条 R5b —— **节点一个字节都没写**。
// 那条看着像废断言,其实是 `nodeRename` 顶注 ①② 的唯一量具:节点顺手把磁盘写了的话,
// 渲染层那边开着的脏 buffer 就被覆盖了,**而那件事全程没有任何报错**。
//
// ## ⚠️ L10~L12 要**真联网装包**,默认不跑
//
// `SELENA_LSP_PROBE_INSTALL=1 node e2e/lsp-node-probe.mjs` 才会跑那三条。它们会真的
// `npm install typescript-language-server typescript`(实测 ~21s / 32MB),所以:
//
//  · 默认关掉不是因为它不重要,而是因为**一支默认跑的探针不该要网**。run-all 里一条
//    需要 registry 可达的用例,断网那天红的是它,而红的原因和被测代码毫无关系。
//  · 关掉的时候会**打一行说清楚少测了什么**(见 `main()` 末尾)。沉默地跳过 = 让
//    「全部通过」这四个字去覆盖一片没测的面。
//
// 装到哪:节点进程的 `HOME` 被**钉到夹具里的一个假 home**,于是 `nodeLspDir()` 解出
// `<沙箱>/home/.selena-lsp`,跑完随夹具一起删 —— 探针不往跑它的人的真 home 里写东西。
// 但 npm 的 **cache 和 .npmrc 仍然指向真 home**(`npm_config_cache` / `npm_config_userconfig`):
// 那两样是机器级配置,不是被测对象。不接过来的话,这条用例在一台配了私有源的机器上
// 会去连公网 registry,然后红在"网不通"上。

import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  realpathSync,
  rmSync,
  existsSync,
  readFileSync
} from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(REPO, 'dist', 'harness-node', 'selena-harness-node.cjs')
const PORT = 8893 // 刻意避开 8790(Selena 自己拉起的节点)和 8811(h7 探针)
const TOKEN = 'selena-lsp-node-probe-secret-0123456789abcdef' // 一次性测试密钥(≥32),非真实凭证

// ── 那个会说 LSP 的 server ────────────────────────────────────────────────────
//
// 和 `src/main/lsp-real.test.ts` 里那个同源,但**四个请求都实现了**(P1 之后节点要转
// 四条路,只实现 definition 的话另外三条读数没有分辨力 —— 回空和"没接通"长得一模一样)。
//
// 它对协议的实现是真的(真分帧、真 JSON-RPC、答案只从 didOpen/didChange 的文本算),
// 只是"怎么找定义"换成了一条确定的规则:在 root 下的 .wave 文件里找 `def <词>`。
const FAKE_SERVER = `#!/usr/bin/env node
'use strict'
const fs = require('fs')
const path = require('path')
const url = require('url')

let root = process.cwd()
const docs = new Map()
let buf = Buffer.alloc(0)

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n')
  process.stdout.write(body)
}

function wordAt(text, line, character) {
  const l = (text.split('\\n')[line] ?? '')
  let s = character, e = character
  const ok = (c) => /[A-Za-z0-9_]/.test(c)
  while (s > 0 && ok(l[s - 1])) s--
  while (e < l.length && ok(l[e])) e++
  return l.slice(s, e)
}

/** 同上,但回的是 [行, 起列, 止列];光标不在词上回 null。 */
function wordRangeAt(text, line, character) {
  const l = (text.split('\\n')[line] ?? '')
  let s = character, e = character
  const ok = (c) => /[A-Za-z0-9_]/.test(c)
  while (s > 0 && ok(l[s - 1])) s--
  while (e < l.length && ok(l[e])) e++
  return e > s ? [line, s, e] : null
}

/** root 下所有 .wave 文件。 */
function waveFiles() {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.selena') stack.push(p); continue }
      if (p.endsWith('.wave')) out.push(p)
    }
  }
  return out.sort()
}

/** 找 "def <word>" 那一行。回 [绝对路径, 行(0based), 列(0based)]。 */
function findDef(word) {
  for (const p of waveFiles()) {
    const lines = fs.readFileSync(p, 'utf8').split('\\n')
    for (let i = 0; i < lines.length; i++) {
      const col = lines[i].indexOf('def ' + word)
      if (col >= 0) return [p, i, col + 4]
    }
  }
  return null
}

/** 所有提到 word 的地方(含定义)。回 [[路径, 行, 列], …]。 */
function findRefs(word) {
  const out = []
  for (const p of waveFiles()) {
    const lines = fs.readFileSync(p, 'utf8').split('\\n')
    for (let i = 0; i < lines.length; i++) {
      let from = 0
      for (;;) {
        const col = lines[i].indexOf(word, from)
        if (col < 0) break
        out.push([p, i, col])
        from = col + word.length
      }
    }
  }
  return out
}

function loc(p, line, col, len) {
  return {
    uri: url.pathToFileURL(p).toString(),
    range: { start: { line, character: col }, end: { line, character: col + len } }
  }
}

function onMessage(msg) {
  if (msg.method === 'initialize') {
    if (msg.params && msg.params.rootPath) root = msg.params.rootPath
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {
      textDocumentSync: 1,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      hoverProvider: true,
      // ⚠️ **对象形,不是 true**。只有这一形才带得出 prepareProvider —— 回 true 的话
      //    \`hasPrepareRenameProvider\` 是 false,R1 那条就成了"没人回答"的假绿。
      renameProvider: { prepareProvider: true }
    } } })
    return
  }
  if (msg.method === 'textDocument/didOpen') { docs.set(msg.params.textDocument.uri, msg.params.textDocument.text); return }
  if (msg.method === 'textDocument/didChange') { docs.set(msg.params.textDocument.uri, msg.params.contentChanges[0].text); return }

  if (msg.method === 'textDocument/definition') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const hit = findDef(word)
    if (!hit) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    // LocationLink 形状(linkSupport: true 时真 server 回的就是这个)
    send({ jsonrpc: '2.0', id: msg.id, result: [{
      targetUri: url.pathToFileURL(hit[0]).toString(),
      targetRange: { start: { line: hit[1], character: 0 }, end: { line: hit[1], character: 99 } },
      targetSelectionRange: { start: { line: hit[1], character: hit[2] }, end: { line: hit[1], character: hit[2] + word.length } }
    }] })
    return
  }

  if (msg.method === 'textDocument/references') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: [] }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: [] }); return }
    send({ jsonrpc: '2.0', id: msg.id, result: findRefs(word).map((r) => loc(r[0], r[1], r[2], word.length)) })
    return
  }

  if (msg.method === 'textDocument/documentSymbol') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: [] }); return }
    const out = []
    text.split('\\n').forEach((l, i) => {
      const m = /^def\\s+([A-Za-z0-9_]+)/.exec(l)
      if (!m) return
      // DocumentSymbol 形状(带 children 的那一种)
      out.push({
        name: m[1],
        kind: 12, // Function
        range: { start: { line: i, character: 0 }, end: { line: i, character: l.length } },
        selectionRange: { start: { line: i, character: 4 }, end: { line: i, character: 4 + m[1].length } }
      })
    })
    send({ jsonrpc: '2.0', id: msg.id, result: out })
    return
  }

  if (msg.method === 'textDocument/hover') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: '**' + word + '** —— wave 函数' } } })
    return
  }

  // ── 改名那两条 ──────────────────────────────────────────────────────────────
  if (msg.method === 'textDocument/prepareRename') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const r = wordRangeAt(text, msg.params.position.line, msg.params.position.character)
    if (!r) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    send({ jsonrpc: '2.0', id: msg.id, result: {
      range: { start: { line: r[0], character: r[1] }, end: { line: r[0], character: r[2] } },
      placeholder: text.split('\\n')[r[0]].slice(r[1], r[2])
    } })
    return
  }

  // 这个回包是**故意脏的**:除了该改的那几处,还夹了一处项目外的编辑和一个文件级操作。
  // 真 server 也会这么干(改类名顺手改文件名),而控制面必须两样都拒掉**并且报数**。
  if (msg.method === 'textDocument/rename') {
    const text = docs.get(msg.params.textDocument.uri)
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const name = msg.params.newName
    const byFile = new Map()
    // findRefs 是**从上往下**给的 —— 刻意不在这儿排序,好让 normalizeWorkspaceEdit
    // 的"同一文件内从后往前"排得出来(R4 量的就是它)。
    for (const ref of findRefs(word)) {
      const uri = url.pathToFileURL(ref[0]).toString()
      if (!byFile.has(uri)) byFile.set(uri, [])
      byFile.get(uri).push({
        range: { start: { line: ref[1], character: ref[2] }, end: { line: ref[1], character: ref[2] + word.length } },
        newText: name
      })
    }
    const changes = []
    for (const [uri, edits] of byFile) changes.push({ textDocument: { uri, version: null }, edits })
    const outside = path.join(root, '..', '..', 'outside', 'evil.wave')
    changes.push({
      textDocument: { uri: url.pathToFileURL(outside).toString(), version: null },
      edits: [{ range: { start: { line: 0, character: 4 }, end: { line: 0, character: 10 } }, newText: name }]
    })
    changes.push({
      kind: 'rename',
      oldUri: url.pathToFileURL(path.join(root, 'src', 'main.wave')).toString(),
      newUri: url.pathToFileURL(path.join(root, 'src', name + '.wave')).toString()
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { documentChanges: changes } })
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

// ── 判定 ────────────────────────────────────────────────────────────────────
let failed = 0
const results = []
function check(id, what, pass, got) {
  results.push({ id, what, pass, got })
  if (!pass) failed++
  console.log(`${pass ? '  ✅' : '  ❌'} ${id} ${what}${pass ? '' : `\n       实际读数: ${JSON.stringify(got)}`}`)
}

// ── 夹具 ────────────────────────────────────────────────────────────────────
//
// CWD_ROOT/                     ← 节点的沙箱根(rootWithin 的上界)
//   proj/
//     wave.root                 ← rootMarker
//     .selena/lsp.json          ← 条目:认 .wave,命令 node_modules/.bin/wave-lsp
//     node_modules/.bin/wave-lsp
//     src/main.wave             ← 调用方(第 1 行 addTwo(1, 2))
//     src/lib.wave              ← 定义在第 3 行
// OUTSIDE/                      ← 沙箱根**之外**,L8 拿它验闸
//   wave.root                   ← ⚠️ 它也是一个"像模像样的项目":有 rootMarker、
//   node_modules/.bin/wave-lsp     有可执行文件、有一个 .wave 文件。见 L8b 的 ⚠️ ——
//   evil.wave                      少了这三样,L8b 会因为**另一个**原因绿(假绿)。
const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-node-probe-')))
const CWD_ROOT = join(SANDBOX, 'cwdroot')
const PROJECT = join(CWD_ROOT, 'proj')
const OUTSIDE = join(SANDBOX, 'outside')

mkdirSync(join(PROJECT, 'src'), { recursive: true })
mkdirSync(join(PROJECT, '.selena'), { recursive: true })
mkdirSync(join(PROJECT, 'node_modules', '.bin'), { recursive: true })
mkdirSync(OUTSIDE, { recursive: true })

const BIN = join(PROJECT, 'node_modules', '.bin', 'wave-lsp')
writeFileSync(BIN, FAKE_SERVER)
chmodSync(BIN, 0o755)
writeFileSync(join(PROJECT, 'wave.root'), '')
writeFileSync(
  join(PROJECT, '.selena', 'lsp.json'),
  JSON.stringify({
    servers: [
      { id: 'wave', name: 'Wave', languages: ['wave'], fileMatch: ['.wave'], rootMarkers: ['wave.root'], command: { argv: ['wave-lsp'] } }
    ]
  })
)
writeFileSync(
  join(PROJECT, 'src', 'lib.wave'),
  ['// lib', '', 'def addTwo(a, b)', '  a + b', '', 'def subOne(a)', '  a - 1', ''].join('\n')
)
writeFileSync(join(PROJECT, 'src', 'main.wave'), ['addTwo(1, 2)', ''].join('\n'))
// ⚠️ 这个文件是 **R4 专用**:同一个文件里**两处**要改的地方,而且在不同的行。
//    只有一处的话,"同一文件内从后往前排"这条根本量不出来 —— 一条 edit 怎么排都一样,
//    把 `normalizeWorkspaceEdit` 里的排序整个删掉,R4 照样绿。
//    里面故意没有 `def `,免得把 L3 的 definition(只该命中 lib.wave)带偏。
writeFileSync(join(PROJECT, 'src', 'extra.wave'), ['addTwo(5, 6)', 'addTwo(7, 8)', ''].join('\n'))

// ── L10~L12 的夹具:一个**真 TypeScript 项目** + 一个假 home ────────────────────
//
// 和上面那棵 .wave 树是两个项目(都在沙箱根里)。必须是真 TS:L12 要证的正是
// "刚装进去的那个 typescript-language-server 真的在回答问题",拿自造的 wave 做不到 ——
// 它用的是夹具里的那个假 server,和装没装毫无关系。
const TSPROJ = join(CWD_ROOT, 'tsproj')
mkdirSync(join(TSPROJ, 'src'), { recursive: true })
writeFileSync(join(TSPROJ, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
const TS_LIB = ['export function addTwo(a: number, b: number): number {', '  return a + b', '}', ''].join('\n')
const TS_MAIN = ["import { addTwo } from './lib'", '', 'addTwo(1, 2)', ''].join('\n')
writeFileSync(join(TSPROJ, 'src', 'lib.ts'), TS_LIB)
writeFileSync(join(TSPROJ, 'src', 'main.ts'), TS_MAIN)

// 假 home:`nodeLspDir()` 是 `join(homedir(), '.selena-lsp')`,而 node 的 `os.homedir()`
// 在 POSIX 上优先认 `$HOME`。钉住它 = 装出来的 32MB 跟着夹具一起删。
const FAKE_HOME = join(SANDBOX, 'home')
mkdirSync(FAKE_HOME, { recursive: true })
const MANAGED_DIR = join(FAKE_HOME, '.selena-lsp', 'lsp', 'typescript')
const MANAGED_BIN = join(MANAGED_DIR, 'bin', 'typescript-language-server')

// 沙箱外那棵树:让它**具备被真的服务起来的全部条件**,这样 L8b 红的时候红的一定是闸。
mkdirSync(join(OUTSIDE, 'node_modules', '.bin'), { recursive: true })
const OUTSIDE_BIN = join(OUTSIDE, 'node_modules', '.bin', 'wave-lsp')
writeFileSync(OUTSIDE_BIN, FAKE_SERVER)
chmodSync(OUTSIDE_BIN, 0o755)
writeFileSync(join(OUTSIDE, 'wave.root'), '')
writeFileSync(join(OUTSIDE, 'evil.wave'), ['def secret(a)', '  a', ''].join('\n'))

// ── E1~E6 的夹具:`known.ts` 那 41 条里挑一条,验 `extraIds`(P4 §3.2 扩容)────────
//
// 挑的是 `lua`:不在内置 7 条(typescript/sourcekit/gopls/rust-analyzer/pyright/json/
// yaml)之列,`fileMatch: ['.lua']` 也不和任何一条内置的撞 —— 不带 extraIds 时 PROJECT
// 这棵树里的 `.lua` 文件应该**没有任何条目认领**(matched.length === 0),这是后面
// "有没有条目" 和 "装没装" 两件事能分得开的前提。
//
// `lua` 的 `rootMarkers` 是 `['.luarc.json', 'stylua.toml', '.git']`,PROJECT 原来
// 一个都没有(`wave.root` 只是 wave 自己的标记,帮不了 lua)。这里专门补一个
// `.luarc.json` —— 没有它 `findRoot` 会先回 `no-root`,"认出条目,往下卡在没装"这条
// 分支根本走不到,E2 就成了废断言。
writeFileSync(join(PROJECT, '.luarc.json'), '{}')
const LUA_TEXT = 'local function addTwo(a, b)\n  return a + b\nend\n'
writeFileSync(join(PROJECT, 'src', 'main.lua'), LUA_TEXT)
const LUA_REQ = { root: PROJECT, path: 'src/main.lua', line: 1, column: 1, text: LUA_TEXT, gates: { lua: 'on' } }

// ── 先把 bundle 出一遍 ──────────────────────────────────────────────────────
//
// ⚠️ **自己 build,不靠调用方记得**。run-all 开头只跑 `e2e/build-if-stale.mjs`,它看的是
//    `out/` 的 stamp —— `dist/harness-node/` 不在它的判据里。于是"源码改了、stamp 新的、
//    bundle 是上周的"这件事完全不会报错,只会让这支探针拿旧 bundle 跑一片绿(本仓库
//    build-if-stale 顶注记的正是这一类栽过两次的坑)。esbuild 单文件实测 0.2s,不值得
//    为它做任何增量判据。
const built = spawnSync(process.execPath, [join(REPO, 'scripts', 'build-harness-node.mjs')], {
  cwd: REPO,
  encoding: 'utf8'
})
if (built.status !== 0) {
  console.error(`节点 bundle 没出来(scripts/build-harness-node.mjs 退出码 ${built.status}):`)
  console.error(built.stdout ?? '')
  console.error(built.stderr ?? '')
  process.exit(2)
}

// ── 起节点 ──────────────────────────────────────────────────────────────────
const node = spawn(process.execPath, [BUNDLE], {
  env: {
    ...process.env,
    SELENA_NODE_TOKEN: TOKEN,
    SELENA_NODE_HOST: '127.0.0.1',
    SELENA_NODE_PORT: String(PORT),
    SELENA_NODE_CWD_ROOT: CWD_ROOT,
    // 见文件头「装到哪」那段:home 换成夹具里的,cache/.npmrc 留在真 home。
    HOME: FAKE_HOME,
    npm_config_cache: join(homedir(), '.npm'),
    ...(existsSync(join(homedir(), '.npmrc'))
      ? { npm_config_userconfig: join(homedir(), '.npmrc') }
      : {})
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
const nodeLog = []
node.stdout.on('data', (d) => nodeLog.push(String(d)))
node.stderr.on('data', (d) => nodeLog.push(String(d)))

function cleanup() {
  try { node.kill('SIGTERM') } catch { /* 已经死了 */ }
  try { rmSync(SANDBOX, { recursive: true, force: true }) } catch { /* 下次开机会清 */ }
}
process.on('exit', cleanup)

// ⚠️ 默认 20s 对假 server 绰绰有余,但**真 tsserver 的第一条请求**要算上握手(上限 20s)
//    + 建项目,20s 会在探针这边先断,读起来像"节点没回",其实是探针自己不等了。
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
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

/**
 * status 那张表里 wave 那一行。
 *
 * ⚠️ **不能写 `servers[0]`**:这张表是「catalog 里的全部条目,装没装都在」—— 七个内置条目
 *    (typescript/sourcekit/gopls/…)排在前面,自造的 wave 在最后。写下标的话读的是
 *    typescript 那一行,`running` 永远是空的,L2/L9 两条会**永远绿**。
 */
const waveRow = (r) => (r?.value?.servers ?? []).find((s) => s?.spec?.id === 'wave')

const POS = { root: PROJECT, path: 'src/main.wave', line: 1, column: 1, text: 'addTwo(1, 2)\n' }

/** tsproj 那张表里 typescript 那一行。不能写下标,理由同 {@link waveRow}。 */
const tsRow = (r) => (r?.value?.servers ?? []).find((s) => s?.spec?.id === 'typescript')

const RUNNING_PHASES = ['preparing', 'installing', 'linking']

/**
 * L10~L12 —— 真装一次,然后拿装出来的那一份真跳一次。
 *
 * 默认不跑(要网,~21s)。见文件头那段 ⚠️。
 */
async function installSteps() {
  if (process.env.SELENA_LSP_PROBE_INSTALL !== '1') {
    // ⚠️ 跳过要**说出来**,而且要说清少测了哪一面。沉默地跳过,上面那句「全部通过」
    //    就替一片根本没跑的用例背了书。
    console.log(
      '\n── L10~L12 安装 —— ⏭️ 跳过(要联网真装包)──\n' +
        '   没测到的面:lsp.install / lsp.installStatus 两个 op、真 npm、managed 档接到发现链上。\n' +
        '   要跑:SELENA_LSP_PROBE_INSTALL=1 node e2e/lsp-node-probe.mjs'
    )
    return
  }

  console.log('\n── L10 起一次安装:控制面只报 serverId,闸和四条请求同一套 ──')
  // 基线。⚠️ 这条**不是摆设**:这台机器上很可能已经全局装过
  // `typescript-language-server`(发现链第三档),那样 L12b 的 `managed` 断言如果写错成
  // "能找到就行",装不装都会绿。先把"现在不是 managed"钉下来,after 那条才有分辨力。
  const base = await rpc({ op: 'lsp.status', root: TSPROJ })
  const baseFrom = tsRow(base)?.resolvedFrom ?? null
  check(
    'L10a',
    `装之前 typescript **不在 managed 档**(实际在:${baseFrom ?? '哪儿都没有'})`,
    base?.ok === true && baseFrom !== 'managed',
    tsRow(base)
  )

  const l10b = await rpc({ op: 'lsp.install', root: TSPROJ, serverId: 'no-such-server-9x' })
  check(
    'L10b',
    '没有的 serverId → failed + 说得出口的话(**不是**崩、也不是默默不装)',
    l10b?.ok === true &&
      l10b.value?.phase === 'failed' &&
      typeof l10b.value.error === 'string' &&
      l10b.value.error.includes('no-such-server-9x'),
    l10b
  )

  const l10c = await rpc({ op: 'lsp.install', root: OUTSIDE, serverId: 'typescript' })
  check(
    'L10c',
    'root 在沙箱根之外 → ok:false(安装和四条请求过的是同一道 rootWithin)',
    l10c?.ok === false,
    l10c
  )

  // 两条一起发 = 用户在设置页把「安装」连点了两下。防重入闸坏掉的话,两个
  // `npm i --prefix` 会并发写同一个 node_modules,产物随机损坏**而且两边都 exit 0**。
  const t0 = Date.now()
  const [l10d, l10e] = await Promise.all([
    rpc({ op: 'lsp.install', root: TSPROJ, serverId: 'typescript' }),
    rpc({ op: 'lsp.install', root: TSPROJ, serverId: 'typescript' })
  ])
  const startMs = Date.now() - t0
  check(
    'L10d',
    `连点两下 → 两条都立刻回了一个"在装"的状态,用时 ${startMs}ms(**不是**阻塞到装完:/rpc 没有推送通道)`,
    l10d?.ok === true &&
      RUNNING_PHASES.includes(l10d.value?.phase) &&
      l10e?.ok === true &&
      RUNNING_PHASES.includes(l10e.value?.phase) &&
      startMs < 5_000,
    { 第一下: l10d?.value, 第二下: l10e?.value, 用时: startMs }
  )

  console.log('\n── L11 轮询到落定:装完要**复核**发现链,不信 npm 的退出码 ──')
  const begun = Date.now()
  let last
  const seen = new Set()
  for (;;) {
    const r = await rpc({ op: 'lsp.installStatus', serverId: 'typescript' })
    last = r?.value ?? null
    if (last?.phase) seen.add(last.phase)
    if (last?.phase === 'done' || last?.phase === 'failed') break
    if (Date.now() - begun > 11 * 60_000) break
    await new Promise((s) => setTimeout(s, 500))
  }
  const took = Math.round((Date.now() - begun) / 1000)
  check(
    'L11',
    `轮询 ${took}s 后落定:done + resolvedPath 指向 managed 档,而且那个文件真在磁盘上`,
    last?.phase === 'done' && last.resolvedPath === MANAGED_BIN && existsSync(MANAGED_BIN),
    { 状态: last, 期望路径: MANAGED_BIN, 文件在不在: existsSync(MANAGED_BIN), 见过的阶段: [...seen] }
  )
  check(
    'L11b',
    'typescript 那个包也装进去了(条目的 extraPkgs —— 少了它 server 起得来、答案全是空的)',
    existsSync(join(MANAGED_DIR, 'node_modules', 'typescript', 'lib', 'tsserver.js')),
    join(MANAGED_DIR, 'node_modules', 'typescript', 'lib', 'tsserver.js')
  )

  console.log('\n── L12 拿刚装的那一份真跳一次(这才是安装器的验收口径)──')
  const ask12 = () =>
    rpc(
      {
        op: 'lsp.definition',
        root: TSPROJ,
        path: 'src/main.ts',
        line: 3,
        column: 1,
        text: TS_MAIN,
        gates: { typescript: 'on' }
      },
      60_000
    )
  // ⚠️ **刚装完就问,第一条答案是错的 —— 这是 tsserver 的真实行为,不是我们的 bug。**
  //    2026-10-21 实测:装完立刻问 `addTwo(1, 2)` 的定义,回的是 `src/main.ts:1:10`
  //    (import 那一行的那个名字)—— 它还没把 `./lib` 解析出来,于是退回本地的 import
  //    绑定。**不报错、不空、看着像个正经答案**,过 ~3s 再问就变成 `src/lib.ts:1:17`。
  //    这里不 `sleep` 一个拍脑袋的数,而是**轮询到稳定并把用时打出来** —— 那个秒数本身
  //    就是这条已知毛刺的量,写死一个 sleep 等于把它藏起来。
  const warm0 = Date.now()
  const first = await ask12()
  let l12 = first
  for (;;) {
    const p = l12?.value?.locations?.[0]?.path
    if (p === 'src/lib.ts' || Date.now() - warm0 > 20_000) break
    await new Promise((s) => setTimeout(s, 500))
    l12 = await ask12()
  }
  console.log(
    `   [已知毛刺] 第一条答案:${JSON.stringify(first?.value?.locations?.[0] ?? null)}` +
      ` —— 稳定用时 ${Math.round((Date.now() - warm0) / 1000)}s`
  )
  check(
    'L12',
    'definition(真 tsserver)→ src/lib.ts 第 1 行',
    l12?.ok === true &&
      l12.value?.locations?.length >= 1 &&
      l12.value.locations[0].path === 'src/lib.ts' &&
      l12.value.locations[0].line === 1,
    l12?.value
  )
  const after = await rpc({ op: 'lsp.status', root: TSPROJ })
  const row = tsRow(after)
  check(
    'L12b',
    '…而且用的是**刚装的那一份**(resolvedFrom: managed),不是这台机器上原来就有的全局那份',
    after?.ok === true &&
      row?.resolvedFrom === 'managed' &&
      row.resolvedPath === MANAGED_BIN &&
      row.running?.length === 1,
    row
  )
}

async function main() {
  console.log(`\n节点 bundle: ${BUNDLE}\n沙箱根: ${CWD_ROOT}\n`)
  if (!(await waitHealthy())) {
    console.error('节点没起来。它的输出:\n' + nodeLog.join(''))
    process.exit(2)
  }

  console.log('── L1~L2 opt-in:没表过态的 server 不许在 VM 里起进程 ──')
  const l1 = await rpc({ op: 'lsp.definition', ...POS, gates: {} })
  check(
    'L1',
    'gates 里没提到 wave → needs-opt-in,asked 为空',
    l1?.ok === true &&
      l1.value?.problems?.length === 1 &&
      l1.value.problems[0].kind === 'needs-opt-in' &&
      l1.value.problems[0].serverId === 'wave' &&
      l1.value.asked?.length === 0,
    l1
  )
  const l2 = await rpc({ op: 'lsp.status', root: PROJECT })
  check(
    'L2',
    '…而且**一个进程都没起**(分辨力:缺席按 on 办的实现这里会有 1 个)',
    l2?.ok === true && waveRow(l2)?.running?.length === 0,
    waveRow(l2)?.running
  )

  console.log('\n── L3~L6 四条请求:真 server 子进程在节点里回的真答案 ──')
  const l3 = await rpc({ op: 'lsp.definition', ...POS, gates: { wave: 'on' } })
  check(
    'L3',
    'definition → src/lib.wave 第 3 行(路径**已经是项目相对的**,不是节点上的绝对路径)',
    l3?.ok === true &&
      l3.value?.locations?.length === 1 &&
      l3.value.locations[0].path === 'src/lib.wave' &&
      l3.value.locations[0].line === 3 &&
      l3.value.locations[0].serverId === 'wave' &&
      l3.value.asked?.[0] === 'wave',
    l3?.value
  )

  const l4 = await rpc({ op: 'lsp.references', ...POS, gates: { wave: 'on' } })
  const refPaths = (l4?.value?.references ?? []).map((r) => `${r.path}:${r.line}`)
  check(
    'L4',
    'references → 两处(main.wave 的调用 + lib.wave 的定义),带 preview',
    l4?.ok === true &&
      refPaths.includes('src/main.wave:1') &&
      refPaths.includes('src/lib.wave:3') &&
      typeof l4.value.references[0].preview === 'string' &&
      l4.value.references[0].preview.length > 0,
    l4?.value?.references
  )

  const l5 = await rpc({ op: 'lsp.symbols', root: PROJECT, path: 'src/lib.wave', text: ['// lib', '', 'def addTwo(a, b)', '  a + b', '', 'def subOne(a)', '  a - 1', ''].join('\n'), gates: { wave: 'on' } })
  check(
    'L5',
    'symbols → addTwo/subOne 两个,行号 3 和 6',
    l5?.ok === true &&
      (l5.value?.symbols ?? []).map((s) => `${s.name}:${s.line}`).join(',') === 'addTwo:3,subOne:6',
    l5?.value?.symbols
  )

  const l6 = await rpc({ op: 'lsp.hover', ...POS, gates: { wave: 'on' } })
  check(
    'L6',
    'hover → markdown 里有那个词',
    l6?.ok === true && l6.value?.hovers?.[0]?.markdown?.includes('addTwo'),
    l6?.value?.hovers
  )

  console.log('\n── L7 设置页那张表:说的是**节点这台机器**的事 ──')
  const l7 = await rpc({ op: 'lsp.status', root: PROJECT })
  const row = waveRow(l7)
  check(
    'L7',
    'status → wave 这一行:在「project」那一档找到、跑着 1 个、RSS > 0、不含任何开关位',
    l7?.ok === true &&
      row?.spec?.id === 'wave' &&
      row.resolvedFrom === 'project' &&
      row.resolvedPath === BIN &&
      row.running?.length === 1 &&
      row.running[0].pid > 0 &&
      l7.value.totalRss > 0 &&
      row.enabled === undefined, // ← 开关是控制面的真相,节点回传一份就有了两个出处
    l7?.value
  )

  console.log('\n── L8 闸:和 fs.* 用的是同一对,LSP 没有自己的后门 ──')
  const l8a = await rpc({ op: 'lsp.definition', ...POS, root: OUTSIDE, gates: { wave: 'on' } })
  check(
    'L8a',
    'root 在沙箱根之外 → ok:false(**不是**空结果:空结果会被读成「这个符号没有定义」)',
    l8a?.ok === false && typeof l8a.reason === 'string',
    l8a
  )
  // ⚠️⚠️ 这一条原来写的是 `path: '../../etc/passwd'`,**绿得毫无意义**:`.passwd` 不是
  //     `.wave`,`specsForFile` 一个条目都匹配不上,于是 siteFor 因为"这个后缀没人认领"
  //     回 null —— 闸压根没参与,把闸整个删掉它照样绿。2026-10-21 换成逃到 OUTSIDE 那棵
  //     **什么都齐备**的树(自己的 rootMarker + 自己的 wave-lsp + 一个 .wave 文件):
  //     没有第三道闸的实现会在那儿 findRoot 成功、resolveCommand 命中,**真的起一个
  //     沙箱外的 server 进程**。所以第二条断言问的不是回包,是"外面有没有多出一个进程"。
  const l8b = await rpc({ op: 'lsp.definition', ...POS, path: '../../outside/evil.wave', gates: { wave: 'on' } })
  const l8bStatus = await rpc({ op: 'lsp.status', root: PROJECT })
  const rootsAfter = (waveRow(l8bStatus)?.running ?? []).map((i) => i.root)
  check(
    'L8b',
    'path 带 .. 逃到沙箱外的另一棵项目树 → ok:false,而且外面一个进程都没多出来',
    l8b?.ok === false && rootsAfter.every((r) => r === PROJECT),
    { reply: l8b, 跑着的实例根: rootsAfter, 本该只有: PROJECT }
  )
  const l8c = await fetch(`http://127.0.0.1:${PORT}/rpc`, {
    method: 'POST',
    // ⚠️ 这里必须是 ASCII:fetch 的 header 是 ByteString,塞中文会在**探针自己**这边
    //    抛 TypeError —— 看起来像节点炸了,其实一个字节都没发出去。
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token-0123456789abcdefgh' },
    body: JSON.stringify({ op: 'lsp.definition', ...POS, gates: { wave: 'on' } })
  })
  check('L8c', '令牌不对 → 不是 200', l8c.status !== 200, l8c.status)

  console.log('\n── R1~R6 改名:整条链上唯一一个**会改文件**的动作 ──')
  const r1 = await rpc({ op: 'lsp.prepareRename', ...POS, gates: { wave: 'on' } })
  check(
    'R1',
    'prepareRename → canRename + placeholder 是光标底下那个词 + range 框住它',
    r1?.ok === true &&
      r1.value?.canRename === true &&
      r1.value.placeholder === 'addTwo' &&
      r1.value.by === 'wave' &&
      r1.value.range?.startLine === 1 &&
      r1.value.range.startColumn === 1 &&
      r1.value.range.endColumn === 7 &&
      r1.value.asked?.[0] === 'wave',
    r1?.value
  )

  const r2 = await rpc({ op: 'lsp.rename', ...POS, newName: 'plusTwo', gates: { wave: 'on' } })
  const r2Edits = (r2?.value?.edits ?? []).map((e) => `${e.path}:${e.startLine}:${e.startColumn}`)
  check(
    'R2',
    'rename → 项目内那 4 处全在,每一处的新文本都是新名字',
    r2?.ok === true &&
      r2.value.by === 'wave' &&
      r2.value.edits.length === 4 &&
      r2.value.edits.every((e) => e.newText === 'plusTwo') &&
      r2Edits.includes('src/lib.wave:3:5') &&
      r2Edits.includes('src/main.wave:1:1'),
    r2?.value?.edits
  )
  // ⚠️ 这两条**不是**「拒掉就行」。拒掉不报数的话,一次只改了一半的改名在屏幕上
  //    和一次干净的改名长得一模一样 —— 而那正是改名最怕的下场(§11 ③④)。
  check(
    'R3',
    '夹带的那一处**项目外**编辑:不在清单里,而且 refusedOutside 数出来了 = 1',
    r2?.value?.refusedOutside === 1 && r2.value.edits.every((e) => !e.path.includes('evil')),
    { refusedOutside: r2?.value?.refusedOutside, paths: r2Edits }
  )
  check(
    'R4',
    '夹带的那个**文件级操作**(改文件名):refusedFileOps = 1 —— server 不认我们声明的 ' +
      "resourceOperations: []  ,照发不误,所以收到了还要再数一遍",
    r2?.value?.refusedFileOps === 1,
    r2?.value?.refusedFileOps
  )
  check(
    'R5',
    '清单顺序:文件按路径升序、**同一文件内从后往前**(两条落盘路都原样按序应用,' +
      '从前往后的话第二处的行列是改之前算的)',
    r2Edits.join(',') === 'src/extra.wave:2:1,src/extra.wave:1:1,src/lib.wave:3:5,src/main.wave:1:1',
    r2Edits
  )
  // 这一条钉的是「节点永远不写」(nodeRename 的顶注 ①②)。回包再正确,只要它顺手
  // 把磁盘写了,开着的脏 buffer 就被覆盖了 —— 而那件事没有任何报错。
  const mainStill = readFileSync(join(PROJECT, 'src', 'main.wave'), 'utf8')
  check(
    'R5b',
    '…而且节点**一个字节都没写**:main.wave 原样,server 要求的那个新文件名不存在',
    mainStill === 'addTwo(1, 2)\n' && !existsSync(join(PROJECT, 'src', 'plusTwo.wave')),
    { 'main.wave': mainStill, 'plusTwo.wave 在不在': existsSync(join(PROJECT, 'src', 'plusTwo.wave')) }
  )

  const r6a = await rpc({ op: 'lsp.rename', ...POS, newName: '', gates: { wave: 'on' } })
  check(
    'R6a',
    '新名字是空串 → ok:false(空串的 WorkspaceEdit 是一份"把每一处都删掉"的清单,不是改名)',
    r6a?.ok === false,
    r6a
  )
  const r6b = await rpc({
    op: 'lsp.rename',
    ...POS,
    path: '../../outside/evil.wave',
    newName: 'plusTwo',
    gates: { wave: 'on' }
  })
  check(
    'R6b',
    '改名走的是和四条读请求**同一道闸**:path 带 .. 逃到沙箱外 → ok:false',
    r6b?.ok === false,
    r6b
  )

  console.log('\n── L9 收进程:关掉开关要**立刻**收,不是等下一次请求 ──')
  const l9a = await rpc({ op: 'lsp.dispose', serverId: 'wave' })
  const l9b = await rpc({ op: 'lsp.status', root: PROJECT })
  check(
    'L9',
    'dispose → 那个真进程没了(VM 的内存比 mac 更紧,§12.3 ③)',
    l9a?.ok === true && l9a.value?.disposed === true && waveRow(l9b)?.running?.length === 0,
    { dispose: l9a, after: waveRow(l9b)?.running }
  )

  console.log('\n── E1~E3 extraIds:控制面只报 id,节点查自己编译进去的 known.ts,不是 argv/包名/URL ──')
  const l_e1 = await rpc({ op: 'lsp.definition', ...LUA_REQ })
  const e1Problem = (l_e1?.value?.problems ?? []).find((p) => p.kind === 'no-spec')
  check(
    'E1',
    '没有 extraIds → .lua 在这台机器的条目表里压根不存在,回的是一条 no-spec(「.lua 还没有配语言服务」),' +
      '不是空结果(会被读成"这里没有定义")、也不是 ok:false(会被读成"引擎拒绝了这趟请求")',
    l_e1?.ok === true && l_e1.value?.locations?.length === 0 && e1Problem?.ext === '.lua',
    l_e1
  )

  const l_e2 = await rpc({ op: 'lsp.definition', ...LUA_REQ, extraIds: ['lua'] })
  const e2Problem = (l_e2?.value?.problems ?? []).find((p) => p.serverId === 'lua')
  check(
    'E2',
    '⚠️ 分辨力最关键的一条 —— extraIds:[\'lua\'] → 节点认出 .lua 有条目了,往下卡在"没装"' +
      '(problems 里是 not-installed,不是 E1 那种 no-spec;E1/E2 除了 extraIds 完全同形,' +
      '读数不一样才说明 extraIds 真的生效了,下面会把这处接线临时拔掉验一遍)',
    l_e2?.ok === true && l_e2.value?.locations?.length === 0 && e2Problem?.kind === 'not-installed',
    { E1: l_e1, E2: l_e2?.value }
  )

  const l_e3 = await rpc({ op: 'lsp.definition', ...LUA_REQ, extraIds: ['这个id不存在-zzz', 'lua'] })
  const e3Problem = (l_e3?.value?.problems ?? []).find((p) => p.serverId === 'lua')
  check(
    'E3',
    'extraIds 混进一个这台节点不认识的 id(版本错位:节点是旧版,控制面是新版)→ 安静跳过,' +
      '真 id(lua)那条照常生效 —— 整趟请求仍然成功,不因为一个陌生 id 就报错',
    l_e3?.ok === true && e3Problem?.kind === 'not-installed',
    l_e3?.value
  )

  console.log('\n── E4 extraIds 形状不对不会把节点搞炸(字符串/对象/垃圾数组,一律退化成没有 extraIds)──')
  const shapes = [
    ['字符串', 'lua'],
    ['对象', { lua: true }],
    ['数组套非字符串', [123, null]]
  ]
  for (const [label, value] of shapes) {
    let r
    try {
      r = await rpc({ op: 'lsp.definition', ...POS, gates: { wave: 'on' }, extraIds: value })
    } catch (err) {
      r = { threw: String(err) }
    }
    check(
      `E4-${label}`,
      `extraIds 传${label} → 节点正常回应、退化成没有 extraIds(wave 的 definition 照常命中,**不是** 500/进程死)`,
      r?.ok === true && r.value?.locations?.length === 1 && r.value.locations[0].path === 'src/lib.wave',
      r
    )
  }
  const stillHealthy = await waitHealthy()
  check('E4-health', '上面三次形状不对的请求发完之后,节点进程还活着(/health 仍然 200,不是"报了 500 但其实已经死了")', stillHealthy === true, stillHealthy)

  console.log('\n── E5 设置页那张表(lsp.status)也认 extraIds ──')
  const l_e5a = await rpc({ op: 'lsp.status', root: PROJECT })
  const l_e5b = await rpc({ op: 'lsp.status', root: PROJECT, extraIds: ['lua'] })
  const luaStatusRow = (r) => (r?.value?.servers ?? []).find((s) => s?.spec?.id === 'lua')
  check('E5a', '不带 extraIds → status 表里没有 lua 这一行', l_e5a?.ok === true && luaStatusRow(l_e5a) === undefined, luaStatusRow(l_e5a))
  check(
    'E5b',
    "带 extraIds:['lua'] → status 表里多出 lua 这一行,状态是「没装」(resolvedPath:null,resolvedFrom 缺席)",
    l_e5b?.ok === true &&
      luaStatusRow(l_e5b)?.spec?.id === 'lua' &&
      luaStatusRow(l_e5b)?.resolvedPath === null &&
      luaStatusRow(l_e5b)?.resolvedFrom === undefined,
    luaStatusRow(l_e5b)
  )

  console.log(
    '\n── E6 lsp.install 也认 extraIds(不真装:ruby 是 kind:"system",install.ts 的 run() 对它说的' +
      '第一句话就是拒绝 —— 排在任何 mkdir/npm/下载之前,这条路径上全程不碰网络、不往磁盘写东西)──'
  )
  // ⚠️⚠️ **这两条原来用的是 `lua`,2026-10-22 换成 `ruby`。** 换的不是口味:P5-b 把 lua
  //     从 `system` 档挪进了 `download` 档,于是 E6b 跑起来真的开始下
  //     `lua-language-server-…tar.gz` —— 一支**默认跑**的探针开始联网,正是本文件顶注
  //     「默认跑的探针不该要网」明令禁止的那件事,而它是以"一条断言红了"的面目出现的。
  //     E1~E5 继续用 lua(它们要的只是"这台机器上没装",和档位无关)。
  //     挑 ruby 的判据只有一条:`known.ts` 里它仍然是 `install.kind === 'system'`。
  //     哪天 ruby 也进了 download 档,这两条会以同样的方式红 —— 那时照样换一个,别放过。
  const l_e6a = await rpc({ op: 'lsp.install', root: PROJECT, serverId: 'ruby' })
  check(
    'E6a',
    '不带 extraIds → install 不认识「ruby」这个 serverId(这条分支是同步的,立刻就是终态,不用轮询)',
    l_e6a?.ok === true &&
      l_e6a.value?.phase === 'failed' &&
      typeof l_e6a.value.error === 'string' &&
      l_e6a.value.error.includes('没有叫「ruby」的条目'),
    l_e6a
  )

  const l_e6bStart = await rpc({ op: 'lsp.install', root: PROJECT, serverId: 'ruby', extraIds: ['ruby'] })
  // 认出条目之后这条路径是**异步**的(`nodeLspInstall` 立刻回 `preparing`,终态走
  // `lsp.installStatus` 轮询,见 L10d 的 ⚠️)—— 和上面 E6a 那条同步分支不一样,得等一拍。
  // ruby 是 system 档,`run()` 在任何 I/O 之前就 `bad()` 了,实测这一拍是毫秒级的。
  let l_e6b = null
  for (let i = 0; i < 100; i++) {
    const r = await rpc({ op: 'lsp.installStatus', serverId: 'ruby' })
    l_e6b = r?.value ?? null
    if (l_e6b?.phase === 'failed' || l_e6b?.phase === 'done') break
    await new Promise((s) => setTimeout(s, 50))
  }
  check(
    'E6b',
    "带 extraIds:['ruby'] → install 认出这个 serverId 了:不再是「没有叫…的条目」," +
      '换成了 system 档那句「Selena 装不了」——这才是"认识但装不了"该有的样子',
    l_e6bStart?.ok === true &&
      l_e6b?.phase === 'failed' &&
      typeof l_e6b.error === 'string' &&
      !l_e6b.error.includes('没有叫') &&
      l_e6b.error.includes('ruby-lsp'),
    { 起手: l_e6bStart, 落定: l_e6b }
  )

  await installSteps()

  console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 条没过`} —— 共 ${results.length} 条`)
  if (failed > 0) console.log('\n节点自己的输出:\n' + nodeLog.join(''))
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('探针自己炸了:', err)
  console.error('节点输出:\n' + nodeLog.join(''))
  process.exit(3)
})
