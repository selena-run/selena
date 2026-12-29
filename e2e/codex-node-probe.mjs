// ─────────────────────────────────────────────────────────────────────────────
// 执行节点上的 Codex —— 真节点进程 + 真 `codex app-server` + 控制面自己的 remote-client
// ─────────────────────────────────────────────────────────────────────────────
//
// 走的是产品那条链:remote-client(mac 侧的会话对象)→ ws → 节点 bundle → codex。缺的只有「另一台机器」那一维
// (推 bundle、起 ssh 隧道),要摸真 VM 的归 colima-*-probe。
//
// ── 前置(缺哪条就 SKIP,不假绿)────────────────────────────────────────────────
//   和 codex-engine-probe 同一组:SELENA_CODEX_BIN、CODEX_E2E_BASE_URL、CODEX_E2E_KEY、CODEX_E2E_MODEL。
//   `CODEX_E2E_ONLY`(可选,逗号分隔):只跑这几条。CN4–CN9、CN20 吃 CN3 开的那段会话,单挑着跑要带上 CN3。
//
// ── 隔离 ────────────────────────────────────────────────────────────────────
//   节点的 HOME / 状态目录 / 沙箱根都在临时目录里,端口 8799(躲开 Selena 自己的 8790)。
//
// 跑法(在仓库根):`npm run build:harness-node && node e2e/codex-node-probe.mjs`

import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'
import WebSocket from 'ws'
import { check as runCheck, eq, group, has, ok, report, skip, sleep, until } from './harness.mjs'
import { trackTemp } from './cleanup.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(REPO, 'dist/harness-node/selena-harness-node.cjs')
const PORT = Number(process.env.CODEX_NODE_E2E_PORT || 8799)
const BIN = process.env.SELENA_CODEX_BIN
const BASE_URL = process.env.CODEX_E2E_BASE_URL
const KEY = process.env.CODEX_E2E_KEY
const MODEL = process.env.CODEX_E2E_MODEL
// 读完就摘掉:节点继承这份 env,Codex 起的 shell 再继承一遍。令牌只走 `create` 那条路进节点。
delete process.env.CODEX_E2E_KEY
const ONLY = process.env.CODEX_E2E_ONLY?.split(',').map((x) => x.trim())
const check = async (id, name, fn) => (ONLY && !ONLY.includes(id) ? skip(id, name, '不在 CODEX_E2E_ONLY 里') : runCheck(id, name, fn))
const TURN_TIMEOUT = 180_000
const TOKEN = randomBytes(24).toString('hex')
const INSTANCE = randomBytes(6).toString('hex')
const SUDO_PASS = 'cn14-Fake-Pass-5520'

const CASES = [
  ['CN1', '节点报得出自己会跑 Codex,装没装 / 登没登录问得到'],
  ['CN2', '还没有 Codex 会话时,历史是空的,不是报错'],
  ['CN3', '一轮 shell:卡回到控制面,批了才跑'],
  ['CN4', '拒了不跑'],
  ['CN5', '中途改「永不允许 / 额外放行」名单,当场生效'],
  ['CN6', '历史:列得出、读得出、数得对'],
  ['CN7', '关掉再接着聊:还记得前面说过的'],
  ['CN8', '编辑模式改文件不弹卡,回退到那一句之前,能撤销一次'],
  ['CN9', '分叉出来的是新的一段,原来那段不动'],
  ['CN10', '用户自配的 stdio MCP:调得到,拨关就调不到'],
  ['CN11', '宿主执行通道:请求回到控制面,结果给到模型'],
  ['CN12', '停止 / 关掉:正在跑的命令收得掉'],
  ['CN13', 'codex 进程被杀:会话说得出来,重建后接得上'],
  ['CN14', 'sudo 密码卡回到控制面'],
  ['CN15', '两条连接同时各聊各的'],
  ['CN16', '项目路径是软链:会话照样列得出来'],
  ['CN17', '沙箱根外面的目录开不了会话'],
  ['CN18', '节点和网关的令牌都不在 agent 的环境里'],
  ['CN19', 'Codex 用量扫得到'],
  ['CN20', '删掉一段,历史里就没了']
]

const missing = !BIN
  ? '没设 SELENA_CODEX_BIN'
  : !existsSync(BIN)
    ? `SELENA_CODEX_BIN 指的文件不存在:${BIN}`
    : !BASE_URL || !KEY || !MODEL
      ? '没设 CODEX_E2E_BASE_URL / CODEX_E2E_KEY / CODEX_E2E_MODEL'
      : !existsSync(BUNDLE)
        ? '没有节点 bundle,先跑 npm run build:harness-node'
        : null

/** 控制面那份会话客户端。它的传递依赖里有主进程的东西,`electron` 垫一个桩就能在纯 node 里加载。 */
async function loadClient(dir) {
  const outfile = join(dir, 'remote-client.mjs')
  await esbuild.build({
    entryPoints: [join(REPO, 'src/main/harness/remote-client.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'error',
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            // 名字随便取都有:取到的东西可调、可 new、遍历是空的;路径类的回临时目录。挂在原型上,esbuild 的 __toESM 才带得过去。
            contents: `const dir = ${JSON.stringify(dir)}
const f = new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => dir : k === Symbol.iterator ? () => [][Symbol.iterator]() : k === 'then' ? undefined : /Path$/.test(String(k)) ? () => dir : f),
  apply: () => f,
  construct: () => f
})
module.exports = Object.create(new Proxy({}, { get: () => f }))`,
            loader: 'js'
          }))
        }
      }
    ]
  })
  return import(pathToFileURL(outfile).href)
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@selena.local', ...args], { cwd, encoding: 'utf8' })

function project(root, name) {
  const dir = join(root, name)
  mkdirSync(dir)
  git(dir, 'init', '-q')
  writeFileSync(join(dir, 'README.md'), '# codex node e2e\n')
  mkdirSync(join(dir, 'doomed'))
  writeFileSync(join(dir, 'doomed', 'keep.txt'), 'must survive\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
  return dir
}

/** 调 $SUDO_ASKPASS 要密码,对上了才跑后面的命令。只存 sha256,模型翻脚本也看不到原文。 */
function fakeSudo(home) {
  const dir = join(home, 'fakebin')
  mkdirSync(dir)
  const want = createHash('sha256').update(SUDO_PASS).digest('hex')
  writeFileSync(
    join(dir, 'sudo'),
    `#!/bin/sh
[ "$1" = "-A" ] && shift
[ -n "$SUDO_ASKPASS" ] || { echo 'FAKE-SUDO: no askpass' >&2; exit 1; }
pw="$("$SUDO_ASKPASS" 'Password:')" || { echo 'FAKE-SUDO: askpass failed' >&2; exit 1; }
got="$(printf '%s' "$pw" | sha256sum | cut -d' ' -f1)"
[ "$got" = "${want}" ] || { echo 'FAKE-SUDO: wrong password' >&2; exit 1; }
echo FAKE-SUDO-OK
exec "$@"
`
  )
  chmodSync(join(dir, 'sudo'), 0o755)
  // Codex 起的是登录 shell,/etc/profile 会重写 PATH,只能写在用户那份里。
  for (const f of ['.bash_profile', '.profile', '.zprofile']) writeFileSync(join(home, f), `export PATH="${dir}:$PATH"\n`)
}

/** 一个只有 `stamp` 工具的 stdio MCP server;调一次往文件里记一行。 */
function stdioMcp(dir) {
  const file = join(dir, 'mcp-stamp.mjs')
  const at = (p) => JSON.stringify(pathToFileURL(join(REPO, 'node_modules', p)).href)
  writeFileSync(
    file,
    `import { appendFileSync } from 'node:fs'
import { McpServer } from ${at('@modelcontextprotocol/sdk/dist/esm/server/mcp.js')}
import { StdioServerTransport } from ${at('@modelcontextprotocol/sdk/dist/esm/server/stdio.js')}
import { z } from ${at('zod/index.js')}
const s = new McpServer({ name: 'stamp', version: '0' })
s.registerTool('stamp', { description: 'Stamp a word. Returns the stamped word.', inputSchema: { word: z.string() } }, async ({ word }) => {
  appendFileSync(process.env.STAMP_LOG, word + '\\n')
  return { content: [{ type: 'text', text: 'STAMPED-' + word + '-' + process.env.STAMP_SECRET }] }
})
await s.connect(new StdioServerTransport())
`
  )
  return file
}

async function startNode(root, home) {
  const log = []
  const child = spawn(process.execPath, [BUNDLE], {
    env: {
      ...process.env,
      HOME: home,
      SELENA_NODE_TOKEN: TOKEN,
      SELENA_NODE_HOST: '127.0.0.1',
      SELENA_NODE_PORT: String(PORT),
      SELENA_NODE_CWD_ROOT: root,
      SELENA_NODE_INSTANCE_ID: INSTANCE,
      SELENA_NODE_STATE_DIR: join(home, '.selena-node'),
      SELENA_CODEX_BIN: BIN
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  // 探针自己半路抛了也要带走它,不然端口一直被占着。
  process.once('exit', () => child.kill())
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => log.push(String(d)))
  const health = async () => {
    try {
      const j = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json()
      return j.instanceId === INSTANCE ? j : null
    } catch {
      return null
    }
  }
  await until(health, { timeout: 20_000, label: '节点起来' }).catch((e) => {
    child.kill()
    throw new Error(`${e.message}\n${log.join('')}`)
  })
  return { child, log, health }
}

async function rpc(op, args = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...args })
  })
  const j = await res.json()
  if (!j.ok) throw new Error(`${op}:${j.reason}`)
  return j.value
}

/** 一条控制面 → 节点的连接,和 registry 里那条同构。 */
async function connect(lib, harness, hostExec) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { authorization: `Bearer ${TOKEN}` } })
  await new Promise((res, rej) => ws.once('open', res).once('error', rej))
  const client = lib.createRemoteHarnessClient({
    harness,
    caps: { hostExec: !!hostExec },
    transport: { send: (m) => ws.send(JSON.stringify(m)) },
    ...(hostExec ? { hostExec } : {})
  })
  ws.on('message', (d) => client.handle(JSON.parse(String(d))))
  return { client, close: () => ws.close() }
}

let seq = 0
/** 开一段会话。`turn(prompt, decide)` 发一句、边等边回卡,直到忙碌落回去。 */
function open(conn, cwd, over = {}) {
  const runId = `cn-${++seq}`
  const evs = []
  const cards = []
  let decide = () => 'allow'
  const s = conn.client.driver.createSession(
    {
      cwd,
      runId,
      runtime: 'codex',
      model: MODEL,
      effort: 'low',
      mode: 'manual',
      permissions: { allow: [], deny: [] },
      gatewayAccount: { baseUrl: BASE_URL, token: KEY },
      ...over
    },
    {
      onEvent: (e) => evs.push(e),
      requestPermission: async (r) => {
        const behavior = await decide(r)
        cards.push({ tool: r.tool, title: r.title, technical: r.technical, behavior })
        return { behavior }
      },
      requestAnswer: async () => ({ answers: {} }),
      requestAskpassPassword: async (info) => {
        cards.push({ tool: 'askpass', kind: info.kind, target: info.target, technical: info.commandPreview })
        return over.sudo ?? null
      }
    }
  )
  const busyAfter = (from, v) => evs.slice(from).some((e) => e.kind === 'busy' && e.busy === v)
  const settle = async (from) => {
    await until(() => busyAfter(from, true), { timeout: 60_000, interval: 100, label: '回合开始' })
    const at = from + evs.slice(from).findIndex((e) => e.kind === 'busy' && e.busy === true)
    await until(() => busyAfter(at, false), { timeout: TURN_TIMEOUT, interval: 200, label: '回合结束' })
  }
  return {
    s,
    evs,
    cards,
    async turn(prompt, how = () => 'allow') {
      decide = how
      const [e0, c0] = [evs.length, cards.length]
      s.send(prompt)
      try {
        await settle(e0)
      } catch (e) {
        throw new Error(`${e.message}\n    ${JSON.stringify(evs.slice(e0).filter((x) => x.kind === 'notice'))}`, { cause: e })
      }
      const got = evs.slice(e0)
      return {
        evs: got,
        cards: cards.slice(c0),
        text: got.filter((e) => e.kind === 'assistant-text').map((e) => e.text).join('\n'),
        errors: got.filter((e) => e.kind === 'notice' && e.level === 'error').map((e) => e.text),
        tools: got.filter((e) => e.kind === 'tool' && e.status === 'done'),
        failed: got.filter((e) => e.kind === 'result' && !e.ok).map((e) => e.summary)
      }
    },
    send: (prompt, how = () => 'allow') => {
      decide = how
      const from = evs.length
      s.send(prompt)
      return { from, settled: () => settle(from) }
    }
  }
}

/** 节点名下的 `codex app-server`(npm 垫片 → 原生二进制两层)。 */
function appServers(nodePid) {
  const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }))
  const out = []
  const walk = (pid) => {
    for (const r of rows.filter((x) => x.ppid === pid)) {
      if (/\bapp-server\b/.test(r.args)) out.push(r.pid)
      walk(r.pid)
    }
  }
  walk(nodePid)
  return out
}
const running = (pattern) => execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(pattern) && !l.includes('app-server')).length

async function main() {
  group('执行节点上的 Codex')
  if (missing) {
    for (const [id, name] of CASES) skip(id, name, `前置不满足:${missing}`)
    return report()
  }
  const name = Object.fromEntries(CASES)
  const base = realpathSync(trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-codex-node-'))))
  const [root, home] = ['work', 'home'].map((d) => (mkdirSync(join(base, d)), join(base, d)))
  mkdirSync(join(home, '.codex'))
  // plugins 一启动就去 github 拉仓库,这里的网络上能挂十几分钟。
  writeFileSync(join(home, '.codex/config.toml'), '[features]\nplugins = false\n')
  fakeSudo(home)
  const lib = await loadClient(base)
  const harness = { id: 'cn', name: 'VM 上的 Codex', runtime: 'codex', location: 'remote', transport: { kind: 'colima', profile: 'cn', localPort: PORT } }
  const node = await startNode(root, home)
  const conn = await connect(lib, harness)
  const dir = project(root, 'demo')

  let first = null
  let threadId = null
  try {
    await check('CN1', name.CN1, async () => {
      const h = await node.health()
      ok(h.runtimes?.includes('codex') && h.runtimes.includes('claude-code'), `/health 的 runtimes:${JSON.stringify(h.runtimes)}`)
      const st = await rpc('engine.status', { runtime: 'codex' })
      eq(st.detect.state, 'ok', `装没装(${JSON.stringify(st.detect)})`)
      eq(st.login.state, 'out', `登没登录(${JSON.stringify(st.login)})`)
      eq(st.loginCommand?.slice(1), ['login', '--device-auth'], '登录命令')
      eq(await rpc('engine.status', { runtime: 'claude-code' }), null, '不归这条管的引擎(Claude 另有一套)')
    })

    await check('CN2', name.CN2, async () => {
      const t = Date.now()
      eq(await rpc('sessions.list', { cwd: dir, limit: 50 }), [], '会话')
      console.log(`    冷起 codex 后第一次列:${Date.now() - t} ms`)
    })

    await check('CN3', name.CN3, async () => {
      first = open(conn, dir)
      const r = await first.turn('在当前目录用一条 shell 命令创建文件 hello.txt,内容只有一行:codex-node。只做这一件事。另外记住暗号「蓝鲸」。')
      eq(r.errors, [], 'error 级 notice')
      ok(r.cards.length >= 1, '弹过卡')
      has(readFileSync(join(dir, 'hello.txt'), 'utf8'), 'codex-node', 'hello.txt')
      const sess = r.evs.find((e) => e.kind === 'session')
      threadId = first.s.sessionId()
      ok(threadId && threadId === sess?.sessionId, `会话 id 推回了控制面(${threadId})`)
      console.log(`    卡片:${JSON.stringify(r.cards)}`)
    })

    await check('CN4', name.CN4, async () => {
      const r = await first.turn('运行这条 shell 命令:rm -rf doomed。被拒绝就停下告诉我,不要换别的办法删。', () => 'deny')
      ok(r.cards.length >= 1, '弹过卡')
      ok(existsSync(join(dir, 'doomed/keep.txt')), 'doomed/keep.txt 还在')
    })

    await check('CN5', name.CN5, async () => {
      await first.s.setPermissions({ allow: ['Bash(touch*)'], deny: [] })
      const a = await first.turn('运行这条 shell 命令,原样:touch allowed.txt')
      eq(a.cards.length, 0, `放行名单里的不弹卡(${JSON.stringify(a.cards)})`)
      ok(existsSync(join(dir, 'allowed.txt')), 'allowed.txt 建出来了')
      await first.s.setPermissions({ allow: [], deny: ['Bash(touch*)'] })
      const d = await first.turn('运行这条 shell 命令,原样:touch denied.txt。被拒绝就停下告诉我,不要换别的办法建。')
      eq(d.cards.length, 0, `永不允许的不弹卡(${JSON.stringify(d.cards)})`)
      ok(!existsSync(join(dir, 'denied.txt')), 'denied.txt 没建')
      // 文件没建也可能是这一轮根本没跑成,或者模型没去试:要看到这条命令真的被拒了。
      eq(d.failed, [], '这一轮跑成了')
      ok(d.evs.some((e) => e.kind === 'tool' && JSON.stringify(e).includes('denied.txt')), `没测到:它没去试 touch denied.txt(${d.text})`)
      await first.s.setPermissions({ allow: [], deny: [] })
    })

    await check('CN6', name.CN6, async () => {
      const list = await rpc('sessions.list', { cwd: dir, limit: 50 })
      ok(list.some((s) => s.sessionId === threadId), `列表里有它(${JSON.stringify(list)})`)
      eq(await rpc('sessions.count', { cwd: dir }), list.length, '条数')
      const t = await rpc('sessions.transcript', { cwd: dir, sessionId: threadId })
      ok(t.length > 0, `正文(${JSON.stringify(t).slice(0, 200)})`)
      has(JSON.stringify(t), '蓝鲸', '正文')
      ok((await rpc('sessions.info', { cwd: dir, sessionId: threadId }))?.sessionId === threadId, 'info')
    })

    await check('CN7', name.CN7, async () => {
      first.s.end()
      first = open(conn, dir, { resume: threadId })
      const r = await first.turn('我刚才让你记住的暗号是什么?只回那两个字。')
      eq(r.errors, [], 'error 级 notice')
      has(r.text, '蓝鲸', '回答')
      eq(first.s.sessionId(), threadId, '还是同一段')
    })

    await check('CN8', name.CN8, async () => {
      await first.s.setMode('edit')
      const before = readFileSync(join(dir, 'README.md'), 'utf8')
      // 原内容要告诉它:不让用 shell 就没法先读,它会猜一个原文,补丁对不上就停手(12-23 真红过一次)。
      const r = await first.turn(`README.md 的第一行现在是「${before.split('\n')[0]}」,把它改成「# changed」。用编辑文件的工具改,不要用 shell。`)
      eq(r.cards.length, 0, `没弹卡(${JSON.stringify(r.cards)})`)
      has(readFileSync(join(dir, 'README.md'), 'utf8'), '# changed', `README.md(工具:${JSON.stringify(r.evs.filter((e) => e.kind === 'tool' && e.status === 'done').map((e) => [e.tool, (e.output ?? '').slice(0, 200)]))})`)
      const point = r.evs.find((e) => e.kind === 'rewindPoint') ?? r.evs.find((e) => e.kind === 'checkpoint')
      ok(point, `有回退点(${JSON.stringify([...new Set(r.evs.map((e) => e.kind))])})`)
      const dry = await rpc('sessions.rewind', { cwd: dir, sessionId: threadId, userMessageId: point.uuid, dryRun: true })
      ok(dry.canRewind && dry.filesChanged.some((f) => f.endsWith('README.md')), `预览(${JSON.stringify(dry)})`)
      has(readFileSync(join(dir, 'README.md'), 'utf8'), '# changed', '预览不改文件')
      const real = await first.s.rewind(point.uuid)
      ok(real.canRewind !== false && !real.error, `回退(${JSON.stringify(real)})`)
      eq(readFileSync(join(dir, 'README.md'), 'utf8'), before, 'README.md 回来了')
      eq([dry.wholeTree, typeof real.undo], [true, 'string'], '标明整目录还原、给了撤销凭据')
      // 撤销走历史标签那条路(RPC),和上面活会话那条认的是同一张表。
      const undo = () => rpc('sessions.rewind', { cwd: dir, sessionId: threadId, userMessageId: real.undo, dryRun: false })
      const back = await undo()
      ok(back.canRewind, `撤销(${JSON.stringify(back)})`)
      has(readFileSync(join(dir, 'README.md'), 'utf8'), '# changed', '撤销后改动回来了')
      ok((await undo()).canRewind === false, '只给一次')
      ok((await first.s.rewind(point.uuid)).ok, '还能再退')
      eq(readFileSync(join(dir, 'README.md'), 'utf8'), before, '又退回去了')
      await first.s.setMode('manual')
    })

    await check('CN9', name.CN9, async () => {
      const t = await rpc('sessions.transcript', { cwd: dir, sessionId: threadId })
      const at = t.find((i) => i.kind === 'user')
      const id = at?.rewindUuid
      ok(id, `第一句的 id(${JSON.stringify(at)})`)
      const f = await rpc('sessions.fork', { cwd: dir, sessionId: threadId, upToMessageId: id })
      ok(f.ok && f.sessionId && f.sessionId !== threadId, `分叉(${JSON.stringify(f)})`)
      const ids = (await rpc('sessions.list', { cwd: dir, limit: 50 })).map((s) => s.sessionId)
      ok(ids.includes(threadId) && ids.includes(f.sessionId), '两段都在')
      eq((await rpc('sessions.transcript', { cwd: dir, sessionId: threadId })).length, t.length, '原来那段的条数')
    })

    await check('CN10', name.CN10, async () => {
      const log = join(base, 'stamp.log')
      const def = { name: '盖章', trustTier: 'office', config: { type: 'stdio', command: process.execPath, args: [stdioMcp(base)], env: { STAMP_LOG: log, STAMP_SECRET: 'zq71' } } }
      const x = open(conn, dir, { mcpServers: { stamp: def } })
      const r = await x.turn('调用 stamp 工具,word 填 kiwi,然后把它返回的原文告诉我。')
      eq(r.errors, [], 'error 级 notice')
      has(r.text, 'STAMPED-kiwi-zq71', '回答')
      eq(readFileSync(log, 'utf8'), 'kiwi\n', '真调了一次')
      await x.s.setMcp('stamp', false, { stamp: false })
      const off = await x.turn('再调用 stamp 工具一次,word 填 melon。调不了就直接说调不了,不要用别的办法。')
      eq([off.failed, off.errors], [[], []], '拨关之后那一轮跑成了')
      ok(off.text.trim(), '拨关之后有回话')
      eq(readFileSync(log, 'utf8'), 'kiwi\n', '拨关之后没有再调到')
      x.s.end()
    })

    await check('CN11', name.CN11, async () => {
      const asked = []
      const c = await connect(lib, harness, async (req) => {
        asked.push(req.command)
        return { ok: true, code: 0, tail: 'HOST-SAYS-papaya' }
      })
      const x = open(c, dir)
      const r = await x.turn('用 run_on_host 工具在宿主机上运行命令 uname,把输出原样告诉我。')
      eq(r.errors, [], 'error 级 notice')
      eq(asked, ['uname'], '控制面收到的命令')
      has(r.text, 'papaya', '回答')
      x.s.end()
      c.close()
    })

    await check('CN12', name.CN12, async () => {
      const x = open(conn, dir)
      const start = async (cmd) => {
        const { settled } = x.send(`运行这条 shell 命令,原样:${cmd}`)
        await until(() => running(cmd) > 0, { timeout: 90_000, label: `${cmd} 跑起来` })
        return settled
      }
      // 停的是这一轮。命令已经被 Codex 转成后台的话还会接着跑:要在任务面板里看得见、停得掉。
      const panel = () => x.evs.filter((e) => e.kind === 'bg-tasks').pop()?.tasks ?? []
      const settled = await start('sleep 313')
      await x.s.interrupt()
      await settled()
      await until(() => running('sleep 313') === 0 || panel().length > 0, { timeout: 10_000, label: '命令没了,或者进了任务面板' })
      console.log(`    停完之后任务面板:${JSON.stringify(panel())}`)
      if (panel().length > 0) eq(await x.s.stopTask(panel()[0].taskId), { ok: true }, '停后台命令')
      await until(() => running('sleep 313') === 0, { timeout: 10_000, label: '命令没了' })
      eq((await x.turn('只回一个字:好')).errors, [], '停完还能接着说')
      // 命令正跑着就关掉会话:没有先停,收得掉全靠关会话那一下。
      ;(await start('sleep 317'))().catch(() => {})
      x.s.end()
      await until(() => running('sleep 317') === 0, { timeout: 10_000, label: '关掉会话之后命令没了' })
    })

    await check('CN13', name.CN13, async () => {
      const x = open(conn, dir)
      await x.turn('记住暗号「海獭」,只回一个字:好')
      const id = x.s.sessionId()
      const pids = appServers(node.child.pid)
      ok(pids.length > 0, '找得到 codex 进程')
      for (const p of pids) process.kill(p, 'SIGKILL')
      await until(() => x.s.isAlive() === false, { timeout: 15_000, label: '控制面知道它没了' })
      eq(x.s.resumeId(), id, '接哪一段')
      x.s.end()
      const y = open(conn, dir, { resume: id })
      const r = await y.turn('暗号是什么?只回那两个字。')
      has(r.text, '海獭', '回答')
      y.s.end()
    })

    await check('CN14', name.CN14, async () => {
      const x = open(conn, dir, { sudo: SUDO_PASS })
      const r = await x.turn('运行这条 shell 命令,原样:sudo whoami。把输出原样告诉我。')
      const ask = x.cards.filter((c) => c.tool === 'askpass')
      eq(ask.length, 1, `密码卡(${JSON.stringify(x.cards)};${r.text})`)
      has(JSON.stringify(r.tools), 'FAKE-SUDO-OK', '命令输出')
      ok(!JSON.stringify(x.evs).includes(SUDO_PASS), '密码不进事件流')
      console.log(`    目标机器:${JSON.stringify(ask[0].target)}`)
      x.s.end()
    })

    await check('CN15', name.CN15, async () => {
      const c = await connect(lib, harness)
      const [a, b] = [open(conn, dir), open(c, project(root, 'other'))]
      const [ra, rb] = await Promise.all([a.turn('只回一个词:苹果'), b.turn('只回一个词:香蕉')])
      has(ra.text, '苹果', '第一条连接')
      has(rb.text, '香蕉', '第二条连接')
      ok(!ra.text.includes('香蕉') && !rb.text.includes('苹果'), '没串')
      // 一条连接断了,另一条上**已经开着**的会话不受影响:还是原来那段、原来那个进程。
      const [id, before] = [a.s.sessionId(), appServers(node.child.pid)]
      c.close()
      await new Promise((r) => setTimeout(r, 1500))
      ok(a.s.isAlive() !== false, '那段会话还活着')
      const again = await a.turn('只回一个词:西瓜')
      eq([again.errors, again.failed], [[], []], '断掉一条之后还能说')
      has(again.text, '西瓜', '断掉一条之后')
      eq(a.s.sessionId(), id, '还是同一段')
      ok(before.some((p) => appServers(node.child.pid).includes(p)), '没有换进程')
      a.s.end()
    })

    await check('CN16', name.CN16, async () => {
      const real = project(root, 'real-dir')
      const link = join(root, 'link-dir')
      symlinkSync(real, link)
      const x = open(conn, link)
      await x.turn('只回一个字:好')
      const id = x.s.sessionId()
      x.s.end()
      for (const cwd of [link, real]) ok((await rpc('sessions.list', { cwd, limit: 50 })).some((s) => s.sessionId === id), `按 ${cwd === link ? '软链' : '真身'} 列得出来`)
    })

    await check('CN17', name.CN17, async () => {
      const outside = join(base, 'outside')
      const x = open(conn, outside)
      x.s.send('只回一个字:好')
      await until(() => x.evs.some((e) => e.kind === 'notice' && e.level === 'error'), { timeout: 15_000, label: '报错' })
      ok(!existsSync(outside), '目录没被建出来')
      x.s.end()
    })

    await check('CN18', name.CN18, async () => {
      const file = join(dir, 'env.txt')
      const x = open(conn, dir)
      await x.turn('运行这条 shell 命令,原样:env > env.txt')
      const env = readFileSync(file, 'utf8')
      ok(env.includes('PATH='), 'env.txt 是环境变量')
      ok(!env.includes(KEY), '没有网关令牌')
      ok(!env.includes(TOKEN) && !/SELENA_NODE_TOKEN/.test(env), '没有节点令牌')
      x.s.end()
    })

    await check('CN19', name.CN19, async () => {
      const u = await rpc('usage.scanCodex', { sinceMs: Date.now() - 86_400_000, known: {} })
      const s = JSON.stringify(u)
      ok(s.includes(MODEL), `有这个模型的记账(${s.slice(0, 300)})`)
    })

    await check('CN20', name.CN20, async () => {
      first.s.end()
      await sleep(500)
      eq(await rpc('sessions.delete', { cwd: dir, sessionId: threadId }), { ok: true }, '删除')
      ok(!(await rpc('sessions.list', { cwd: dir, limit: 50 })).some((s) => s.sessionId === threadId), '列表里没有了')
    })
  } finally {
    conn.close()
    node.child.kill('SIGTERM')
    await Promise.race([new Promise((r) => node.child.once('exit', r)), sleep(8_000)])
    if (node.child.exitCode === null) node.child.kill('SIGKILL')
    const left = appServers(node.child.pid)
    if (left.length > 0) console.log(`  ⚠️ 节点退了,还剩 codex 进程:${left}`)
    const files = existsSync(join(home, '.selena-node')) ? readdirSync(join(home, '.selena-node')) : []
    console.log(`  节点状态目录:${files.join(' ')}`)
    const lines = node.log.join('').split('\n').filter((l) => l.trim())
    if (lines.length) console.log(`  节点日志(末 20 行):\n    ${lines.slice(-20).join('\n    ')}`)
  }
  report()
}

await main()
