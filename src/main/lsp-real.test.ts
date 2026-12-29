// ─────────────────────────────────────────────────────────────────────────────
// 宿主机上的真·跳转 —— 起一个**真的子进程**,说真的 LSP 协议,走完整条链。
// ─────────────────────────────────────────────────────────────────────────────
//
// 和隔壁 `lsp-ipc.test.ts` 的分工:那份把 `./lsp/pool` 整个 mock 掉,测的是聚合/去重/
// 开关三态这些**分支逻辑**;这一份**什么都不 mock 掉**(除了 electron 和 projects 这两个
// 没法在单测里真跑的环境面),于是覆盖的是那份永远覆盖不到的一段:
//
//   IPC handler → catalog(真读 .selena/lsp.json) → 四档发现链(真 existsSync)
//   → LspPool(真起进程) → LspClient(真握手) → protocol.ts(真 Content-Length 分帧)
//   → spawn 一个真的 node 进程 → 它回真的 LocationLink → 路径折算 → LspDefinitionResult
//
// ## 为什么不直接拿 typescript-language-server 来测
//
// ① 它不在依赖里,装它等于给这个仓库加一个只有测试用得上的几十 MB 依赖;
// ② 更要命的是**它会让断言失去分辨力** —— tsserver 自己有缓存、有 project 加载时序,
//    一条测试红了分不清是我们的链路坏了还是它今天心情不好。
//
// 下面这个 `wave-lsp` 是一个**几十行的真 LSP server**:真读 stdin 的 Content-Length 帧、
// 真回 JSON-RPC、真按同步过来的 buffer 内容算答案。它对协议的实现是真的,只是"怎么找定义"
// 这一步被换成了一条确定的规则。于是断言红了只可能是我们的锅。
//
// ## 这份测试真正在守的三件事
//
// ① **跨文件跳转落在项目相对路径上。** `toLocation` 那一段(realpath + within + relative)
//    是整条链上最容易静默错的一处 —— 错了的表现是"跳不过去"或者"跳到项目外",都不报错。
// ② **送的是 buffer 不是磁盘上那份(§6)。** 用例 ③ 改了 buffer 的行号再问一次,
//    `didChange` 要是没发出去,server 手里还是旧文本,答案会落在旧行号上 —— **静默跳错行**。
// ③ **没表态的 server 不许起进程(§9)。** 这条用"有没有 pid"来验,不是看回了什么话。

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CH } from '../shared/api/channels'
import type { LspDefinitionResult, LspStatus } from '../shared/lsp'
import type { ProjectLspSettings } from '../shared/project'

// ── 环境面:electron / projects / harness-store ───────────────────────────────────
const handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
const USER_DATA = mkdtempSync(join(tmpdir(), 'lsp-real-userdata-'))
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, ...args: unknown[]) => unknown) => handlers.set(ch, fn) },
  app: { getPath: () => USER_DATA }
}))

const PROJECT_ID = 'proj-real'
let projectDir = ''
const projectSettings = new Map<string, ProjectLspSettings>()
vi.mock('./projects', () => ({
  dirForRequest: () => projectDir,
  harnessForRequest: () => (remoteProject ? 'vm-ubuntu' : 'local'),
  idForRequest: () => PROJECT_ID,
  listProjects: () => ({ projects: [{ id: PROJECT_ID, name: '真跳转' }], currentId: PROJECT_ID }),
  projectLsp: (id: string) => projectSettings.get(id),
  setProjectLsp: (id: string, serverId: string | undefined, on: boolean | null) => {
    const cur = projectSettings.get(id) ?? {}
    if (serverId === undefined) projectSettings.set(id, { ...cur, enabled: on ?? undefined })
    else projectSettings.set(id, { ...cur, servers: { ...cur.servers, [serverId]: on as boolean } })
    return null
  }
}))

// 这个项目跑在远程节点上吗。可变 —— 「虚拟机里的项目」那一组用例要把它拨成 true。
let remoteProject = false
vi.mock('./harness-store', () => {
  // §16.4 的目标机器单子。这份文件不测选择器,给一条本机 + 一条引擎就够 `status()` 跑通。
  const list = [
    { id: 'local', name: '本机', location: 'local' },
    { id: 'vm', name: 'vm', location: 'remote' }
  ]
  return {
    isRemoteHarness: () => remoteProject,
    listHarnessRecords: () => list,
    harnessRecord: (id: string) => list.find((h) => h.id === id)
  }
})

// 远程那一趟(§12)。**这是这份文件里唯一一处假的东西**,而且非假不可:真 `remoteFsTry`
// 要一个活着的执行节点(HTTP + Bearer + 真 VM)。它自己的面(coerce 表、`UNKNOWN_OP_PREFIX`
// → `stale-node` 的翻译)在 `harness/remote-fs.test.ts` 里钉过。
//
// ⚠️ 这里**没有**第二个真 server —— 「节点那边真的能起 server」是另一档验证(P3⑤:
//    本地起一个真节点进程跑完整条链)。这一组守的是控制面这一侧:**一个真进程都不起**,
//    整条原样交出去,交不出去的时候说得出是为什么。
type FakeRemoteReply = { ok: true; value: unknown } | { ok: false; failure: { kind: string; op?: string; reason?: string } }
const remoteCalls: Array<{ harnessId: string; req: Record<string, unknown> }> = []
let remoteReply: FakeRemoteReply = { ok: true, value: null }
vi.mock('./harness/remote-fs', () => ({
  remoteFsTry: async (harnessId: string, r: Record<string, unknown>) => {
    remoteCalls.push({ harnessId, req: r })
    return remoteReply
  }
}))

// 全局总开关的落盘面:单测里不碰真 userData 的 json,直接给一个内存值。
let globalOn = true
// ⚠️ 这是**整份替身**(factory 里有什么就只有什么),所以 `lsp/settings` 每加一个导出,
//    这儿漏一个就是运行时炸,而且**单跑这个文件之外的任何文件都发现不了**。
//    `downloadConsent` 这两个在这份测试里**故意恒为 null** —— 这里要验的是真起进程那条路,
//    §4 的下载许可不该把它们拦在门外(这些 spec 本来也都不是 download 档)。
vi.mock('./lsp/settings', () => ({
  lspGloballyEnabled: () => globalOn,
  setLspGloballyEnabled: (v: boolean) => (globalOn = v),
  lspDownloadConsent: () => null,
  setLspDownloadConsent: () => null
}))

// ─────────────────────────────────────────────────────────────────────────────
// 那个真 server。**这是整份测试的核心夹具**,它必须真的会说 LSP。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它干的事:
//   · 真按 `Content-Length: N\r\n\r\n` 分帧读 stdin(半包、粘包都要能扛 —— 我们的
//     protocol.ts 写出去的帧本来就可能被管道切开)
//   · `initialize` 回 `definitionProvider: true`
//   · `didOpen` / `didChange` 把文本存下来(**答案只从这份文本算**,一个字节都不读磁盘
//     上的那份 —— 这样 §6 那条"送 buffer"是真的被验到了)
//   · `textDocument/definition`:取光标底下那个标识符,在 root 下的 .wave 文件里找
//     `def <标识符>` 那一行,回一个 **LocationLink**(带 targetSelectionRange —— 我们
//     握手时开了 linkSupport,真 server 会回这个形状,normalizeDefinition 必须认)
//   · 标识符是 `outsideThing` 时回一个指向**项目外**的 uri —— 验 `outside: true`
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
  let s = character
  let e = character
  const ok = (c) => /[A-Za-z0-9_]/.test(c)
  while (s > 0 && ok(l[s - 1])) s--
  while (e < l.length && ok(l[e])) e++
  return l.slice(s, e)
}

/** 在 root 下所有 .wave 文件里找 "def <word>" 那一行。回 [绝对路径, 行(0based), 列(0based)]。 */
function findDef(word) {
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.selena') stack.push(p); continue }
      if (!p.endsWith('.wave')) continue
      const lines = fs.readFileSync(p, 'utf8').split('\\n')
      for (let i = 0; i < lines.length; i++) {
        const col = lines[i].indexOf('def ' + word)
        if (col >= 0) return [p, i, col + 4]
      }
    }
  }
  return null
}

function onMessage(msg) {
  if (msg.method === 'initialize') {
    if (msg.params && msg.params.rootPath) root = msg.params.rootPath
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true } } })
    return
  }
  if (msg.method === 'textDocument/didOpen') {
    docs.set(msg.params.textDocument.uri, msg.params.textDocument.text)
    return
  }
  if (msg.method === 'textDocument/didChange') {
    docs.set(msg.params.textDocument.uri, msg.params.contentChanges[0].text)
    return
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri
    const text = docs.get(uri)
    // 没 didOpen 过就说不知道 —— 这正是"buffer 没送到"时该看到的读数。
    if (text === undefined) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    const word = wordAt(text, msg.params.position.line, msg.params.position.character)
    // 光标落在空白/不存在的行上 ⇒ 说不知道。真 server 也是这样 ——
    // 而且不这么写的话,下面 findDef('') 会拿 'def ' 去匹配,**随便撞上一个定义**,
    // 于是"文本根本没同步过来"这种坏情况反而能跳转成功,断言全失去分辨力。
    if (!word) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    if (word === 'outsideThing') {
      send({ jsonrpc: '2.0', id: msg.id, result: {
        uri: url.pathToFileURL(path.join(path.dirname(root), 'outside-lib', 'lib.wave')).toString(),
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } }
      } })
      return
    }
    const hit = findDef(word)
    if (!hit) { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
    // LocationLink 形状(linkSupport: true 时真 server 回的就是这个)。
    send({ jsonrpc: '2.0', id: msg.id, result: [{
      targetUri: url.pathToFileURL(hit[0]).toString(),
      targetRange: { start: { line: hit[1], character: 0 }, end: { line: hit[1], character: 99 } },
      targetSelectionRange: { start: { line: hit[1], character: hit[2] }, end: { line: hit[1], character: hit[2] + word.length } }
    }] })
    return
  }
  if (msg.method === 'shutdown') { send({ jsonrpc: '2.0', id: msg.id, result: null }); return }
  if (msg.method === 'exit') { process.exit(0) }
  // 其余请求照回一个 null —— 不回的话对面可能一直等(client.ts 里 onRequest 那段同理)。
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

// ── 夹具目录 ────────────────────────────────────────────────────────────────────
//
// PROJECT/
//   wave.root                 ← rootMarker,findRoot 第一步就命中
//   .selena/lsp.json          ← 条目:认 .wave,命令是 node_modules/.bin/wave-lsp
//   node_modules/.bin/wave-lsp ← 上面那个真 server(有执行位,走「project」那一档)
//   src/main.wave             ← 调用方
//   src/lib.wave              ← 定义在这儿(跨文件跳转的落点)
// ../outside-lib/lib.wave     ← 项目外(验 outside: true)
let SANDBOX = ''
let PROJECT = ''

let definition: (req: unknown) => Promise<LspDefinitionResult>
let status: () => Promise<LspStatus>
let killLspServers: () => void

beforeAll(async () => {
  SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), 'lsp-real-')))
  PROJECT = join(SANDBOX, 'proj')
  mkdirSync(join(PROJECT, 'src'), { recursive: true })
  mkdirSync(join(PROJECT, '.selena'), { recursive: true })
  mkdirSync(join(PROJECT, 'node_modules', '.bin'), { recursive: true })
  mkdirSync(join(SANDBOX, 'outside-lib'), { recursive: true })

  writeFileSync(join(PROJECT, 'wave.root'), '')
  const bin = join(PROJECT, 'node_modules', '.bin', 'wave-lsp')
  writeFileSync(bin, FAKE_SERVER)
  chmodSync(bin, 0o755)

  writeFileSync(
    join(PROJECT, '.selena', 'lsp.json'),
    JSON.stringify({
      servers: [
        {
          id: 'wave',
          name: 'Wave',
          languages: ['wave'],
          fileMatch: ['.wave'],
          rootMarkers: ['wave.root'],
          command: { argv: ['wave-lsp'] }
        }
      ]
    })
  )

  // lib.wave:第 3 行有 `def addTwo`,第 6 行有 `def subOne`。
  // 两个定义在**不同行**是故意的 —— §6 那条用例要靠"落在哪一行"把
  // 「用了新 buffer」和「还在用旧文本」分开,只有一个定义的话两种情况读数一样。
  writeFileSync(
    join(PROJECT, 'src', 'lib.wave'),
    ['// lib', '', 'def addTwo(a, b)', '  a + b', '', 'def subOne(a)', '  a - 1', ''].join('\n')
  )
  writeFileSync(join(PROJECT, 'src', 'main.wave'), ['addTwo(1, 2)', ''].join('\n'))
  writeFileSync(join(SANDBOX, 'outside-lib', 'lib.wave'), ['', '', 'def outsideThing()', ''].join('\n'))

  projectDir = PROJECT

  const mod = await import('./lsp-ipc')
  mod.registerLspIpc()
  killLspServers = mod.killLspServers
  const defHandler = handlers.get(CH.lsp.definition)!
  const statusHandler = handlers.get(CH.lsp.status)!
  definition = (req) => defHandler(null, req) as Promise<LspDefinitionResult>
  status = () => statusHandler(null, undefined) as Promise<LspStatus>
})

afterAll(() => {
  // 不收的话测试跑完会留下真的孤儿进程 —— 正是 `kill()` 那段注释讲的那个失效,
  // 只不过这次受害者是跑测试的人。
  killLspServers?.()
})

/** 这个项目上把 wave 这个 server 打开(= 用户在 ⌥. 的提示上按了第二下)。 */
const optIn = (): void => {
  projectSettings.set(PROJECT_ID, { servers: { wave: true } })
}

describe('真起一个 server:宿主机上的跳转', () => {
  it('没表过态时:回 needs-opt-in,而且**一个进程都没起**', async () => {
    projectSettings.clear()
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 1,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    expect(res.problems).toEqual([{ kind: 'needs-opt-in', serverId: 'wave', serverName: 'Wave' }])
    expect(res.asked).toEqual([])
    // ⚠️ 判据用「有没有活着的实例」,不是「回了哪句话」—— §9 要的是"不偷偷起进程",
    //    而"回了 needs-opt-in"和"起没起进程"是两件可以各自为真的事。
    const st = await status()
    expect(st.servers.find((s) => s.spec.id === 'wave')?.running).toEqual([])
  })

  it('跨文件跳转:落在项目相对路径上,行列是 1-based', async () => {
    optIn()
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3, // 光标在 addTwo 里面
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    expect(res.problems).toEqual([])
    expect(res.asked).toEqual(['wave'])
    expect(res.locations).toEqual([
      {
        // 相对路径,不是绝对路径 —— 下游 openInEditor 吃的就是这个
        path: join('src', 'lib.wave'),
        // lib.wave 里 `def addTwo` 在第 3 行(server 回的是 0-based 的 2)
        line: 3,
        // `def ` 四个字符之后,0-based 4 → 1-based 5
        column: 5,
        serverId: 'wave'
      }
    ])
  })

  it('真起了进程:status 里看得到 pid、握手耗时和 RSS', async () => {
    optIn()
    await definition({ path: 'src/main.wave', line: 1, column: 3, text: 'addTwo(1, 2)\n', projectId: PROJECT_ID })
    const st = await status()
    const wave = st.servers.find((s) => s.spec.id === 'wave')!
    expect(wave.resolvedFrom).toBe('project')
    expect(wave.running).toHaveLength(1)
    expect(wave.running[0]!.pid).toBeGreaterThan(0)
    expect(wave.running[0]!.root).toBe(PROJECT)
    expect(wave.running[0]!.ready).toBe(true)
    // 握手真的发生过(不是 0 = 没量到)
    expect(wave.running[0]!.startupMs).toBeGreaterThan(0)
  })

  it('送的是编辑器里那份 buffer,不是磁盘上那份(§6)', async () => {
    optIn()
    // 先问一次,让 server 手里存着 `addTwo(1, 2)` 这份文本。
    const first = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    expect(first.locations[0]!.line).toBe(3) // addTwo 的定义在第 3 行

    // 现在编辑器里的内容变了:前面插了两行,而且调用换成了 **subOne**。
    const dirty = ['// 刚加的一行', '// 又一行', 'subOne(1)', ''].join('\n')
    const res = await definition({
      path: 'src/main.wave',
      line: 3,
      column: 3,
      text: dirty,
      projectId: PROJECT_ID
    })
    // ⚠️ 这条的分辨力(2026-10-21 实测过:把 `didChange` 那行短路掉,这条确实变红):
    //    · buffer 同步到了 ⇒ 光标底下是 `subOne` ⇒ 落在第 **6** 行
    //    · didChange 丢了  ⇒ server 手里还是 `addTwo(1, 2)\n`,它的第 3 行不存在,
    //                        取词取到空串 ⇒ 回 null ⇒ locations 为空
    //    两种读数完全不同。**最早那一版这条用例是废的** —— 当时 lib.wave 里只有一个定义,
    //    而 fake server 对空串会拿 'def ' 去匹配,于是"没同步"反而也能跳成功。
    expect(res.locations).toHaveLength(1)
    expect(res.locations[0]!.path).toBe(join('src', 'lib.wave'))
    expect(res.locations[0]!.line).toBe(6)
  })

  it('目标在项目外:带绝对路径 + outside,不是丢掉', async () => {
    optIn()
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'outsideThing()\n',
      projectId: PROJECT_ID
    })
    expect(res.locations).toHaveLength(1)
    expect(res.locations[0]!.outside).toBe(true)
    expect(res.locations[0]!.path).toBe(join(SANDBOX, 'outside-lib', 'lib.wave'))
  })

  it('server 说这儿没有定义:空结果 + 没有 problem(这不是失败)', async () => {
    optIn()
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 1,
      text: 'nothingHere\n',
      projectId: PROJECT_ID
    })
    expect(res.locations).toEqual([])
    expect(res.problems).toEqual([])
    // 「问过了它说没有」和「压根没问」在屏幕上是两句话 —— 靠这个字段分辨。
    expect(res.asked).toEqual(['wave'])
  })

  it('同一个 (serverId, root) 连问三次只起一个进程', async () => {
    optIn()
    await Promise.all(
      [1, 2, 3].map(() =>
        definition({ path: 'src/main.wave', line: 1, column: 3, text: 'addTwo(1, 2)\n', projectId: PROJECT_ID })
      )
    )
    const st = await status()
    expect(st.servers.find((s) => s.spec.id === 'wave')!.running).toHaveLength(1)
  })

  it('关掉这个 server:进程立刻收掉,不是等下次请求', async () => {
    optIn()
    await definition({ path: 'src/main.wave', line: 1, column: 3, text: 'addTwo(1, 2)\n', projectId: PROJECT_ID })
    expect((await status()).servers.find((s) => s.spec.id === 'wave')!.running).toHaveLength(1)

    const off = handlers.get(CH.lsp.setServerEnabled)!
    await off(null, 'wave', false, PROJECT_ID)

    expect((await status()).servers.find((s) => s.spec.id === 'wave')!.running).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 虚拟机里的项目(§12.4)
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 2026-10-21 之前这一组测的是「远程项目一律拒绝 + 说第一期不支持」。那一期的限制
//    **已经没有了**(§12):server 现在跑在执行节点里,VM 项目和本机项目走同一条路。
//
// 这一组现在守的是控制面这一侧的三件事 —— 它们恰恰是这份"真 server"文件才测得出来的:
//   ① **一个真进程都不起。** 用例 ② 用的是真 pool —— 远程那一支要是判晚了,`wave-lsp`
//      会在这台机器上真的被 spawn 起来(它在本机确实装得好、gate 也开着),`running`
//      那一列就会多出一个 pid。
//   ② **整条原样交出去。** root/path/gates 都要对,gates 是控制面的真相。
//   ③ **交不出去的时候说得出是为什么。** 静默回空的话,用户在 VM 项目里按 ⌥. 什么都
//      不发生,他会以为"这个符号没有定义",而真相可能只是 VM 没开机。
describe('虚拟机里的项目:走节点,控制面一个真进程都不起', () => {
  it('整条转成 lsp.definition,带着 root/path 和这个项目的 gates', async () => {
    remoteProject = true
    optIn()
    remoteReply = {
      ok: true,
      value: { locations: [{ path: 'src/lib.wave', line: 3, column: 5, serverId: 'wave' }], asked: ['wave'], problems: [] }
    }
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    expect(remoteCalls.at(-1)!.harnessId).toBe('vm-ubuntu')
    expect(remoteCalls.at(-1)!.req).toMatchObject({
      op: 'lsp.definition',
      root: projectDir,
      path: 'src/main.wave',
      gates: { wave: 'on' }
    })
    // 节点的答案原样放行 —— 这边不再加工,否则就有了第二份后处理。
    expect(res.locations).toEqual([{ path: 'src/lib.wave', line: 3, column: 5, serverId: 'wave' }])
    remoteProject = false
  })

  it('⭐ 一个真进程都不起 —— 代码不在这台机器上,起了也没东西可读', async () => {
    remoteProject = true
    optIn() // ⚠️ 开关开着、server 在本机也真装得好 —— 判晚了它**真的会被 spawn**
    remoteReply = { ok: true, value: { locations: [], asked: [], problems: [] } }
    await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    remoteProject = false
    // 拨回本机再问这张表 —— 远程那张是节点的,看不出本机起没起进程。
    const st = await status()
    expect(st.servers.find((s) => s.spec.id === 'wave')!.running).toEqual([])
  })

  it('⭐ 没说成话要说出来,而且说得出是哪一种', async () => {
    remoteProject = true
    optIn()
    remoteReply = { ok: false, failure: { kind: 'stale-node', op: 'lsp.definition' } }
    const res = await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    // 空 locations 必须**伴随**一条 problem。两个都空的话渲染层会说「这里没有定义」
    // —— 那是一句错话。而 `stale-node` 的修法(断开重连一次)和别的三种毫无关系。
    expect(res.locations).toEqual([])
    expect(res.problems).toEqual([
      { kind: 'remote-failed', harnessId: 'vm-ubuntu', why: 'stale-node', detail: 'lsp.definition' }
    ])
    remoteProject = false
  })

  it('没表过态的 server 不进 gates —— 那一档的"问不问"由节点按 unset 判,和本机同一条路', async () => {
    remoteProject = true
    projectSettings.clear() // 没表过态 ⇒ 本机的话会是 needs-opt-in
    remoteReply = { ok: true, value: { locations: [], asked: [], problems: [] } }
    await definition({
      path: 'src/main.wave',
      line: 1,
      column: 3,
      text: 'addTwo(1, 2)\n',
      projectId: PROJECT_ID
    })
    // 分辨力:给没表过态的补一个 'on' 的实现在这里会读到 `{ wave: 'on' }` —— 那意味着
    // 用户还没答应,VM 里就已经起了一个 server。
    expect(remoteCalls.at(-1)!.req.gates).toEqual({})
    remoteProject = false
  })
}, 30_000)
