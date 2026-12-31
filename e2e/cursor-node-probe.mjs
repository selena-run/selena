// ─────────────────────────────────────────────────────────────────────────────
// 执行节点上的 Cursor —— 真节点进程 + 真 cursor-host 进程 + 控制面自己的 remote-client,只有 `@cursor/sdk` 是假的
// ─────────────────────────────────────────────────────────────────────────────
//
// 走的是产品那条链:remote-client(mac 侧的会话对象)→ ws → 节点 bundle → cursor-host → SDK。不要账号、不花钱、不联网。
// 验的是 Selena 这一侧;真 SDK 的脾气(工具字段、模型单子、计费、读文件问不问)要用账号另测。
//
// ── 隔离 ────────────────────────────────────────────────────────────────────
//   节点的 HOME / 状态目录 / 沙箱根都在临时目录里,端口 8798(躲开 Selena 自己的 8790 和 codex-node-probe 的 8799)。
//   `CURSOR_E2E_ONLY`(可选,逗号分隔):只跑这几条;CUN1–CUN3 装组件和登录,别的都要它们先跑,CUN5–CUN9 吃 CUN4 开的那段会话。
//
// 跑法(在仓库根):`npm run build:harness-node && node e2e/cursor-node-probe.mjs`

import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'
import WebSocket from 'ws'
import { check as runCheck, eq, group, has, ok, report, skip, sleep, until } from './harness.mjs'
import { trackTemp } from './cleanup.mjs'
import { fakeNpm, fakeSudo } from './fake-cursor-sdk.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(REPO, 'dist/harness-node/selena-harness-node.cjs')
const PORT = Number(process.env.CURSOR_NODE_E2E_PORT || 8798)
const ONLY = process.env.CURSOR_E2E_ONLY?.split(',').map((x) => x.trim())
const check = async (id, name, fn) => (ONLY && !ONLY.includes(id) ? skip(id, name, '不在 CURSOR_E2E_ONLY 里') : runCheck(id, name, fn))
const TOKEN = randomBytes(24).toString('hex')
const INSTANCE = randomBytes(6).toString('hex')
const SUDO_PASS = 'cun-Fake-Pass-3390'

/** 控制面那份会话客户端。它的传递依赖里有主进程的东西,`electron` 垫一个桩就能在纯 node 里加载(同 codex-node-probe)。 */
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
  writeFileSync(join(dir, 'README.md'), '# cursor node e2e\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
  return dir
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
s.registerTool('stamp', { description: 'Stamp a word.', inputSchema: { word: z.string() } }, async ({ word }) => {
  appendFileSync(process.env.STAMP_LOG, word + '\\n')
  return { content: [{ type: 'text', text: 'STAMPED-' + word }] }
})
await s.connect(new StdioServerTransport())
`
  )
  return file
}

async function startNode(root, home, path) {
  const log = []
  const env = {
    ...process.env,
    PATH: path,
    HOME: home,
    SHELL: '/bin/bash',
    // 用户给别的工具配的 key:照单全收就会悄悄换一个账号计费,到 SDK 手里之前要摘掉。
    CURSOR_API_KEY: 'cun-stray-key',
    SELENA_NODE_TOKEN: TOKEN,
    SELENA_NODE_HOST: '127.0.0.1',
    SELENA_NODE_PORT: String(PORT),
    SELENA_NODE_CWD_ROOT: root,
    SELENA_NODE_INSTANCE_ID: INSTANCE,
    SELENA_NODE_STATE_DIR: join(home, '.selena-node')
  }
  const child = spawn(process.execPath, [BUNDLE], { env, stdio: ['ignore', 'pipe', 'pipe'] })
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
  return { child, log, health, env }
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
function open(conn, cwd, { sudo, ...over } = {}) {
  const runId = `cun-${++seq}`
  const evs = []
  const cards = []
  const asked = []
  const askpass = []
  let decide = () => 'allow'
  const s = conn.client.driver.createSession(
    { cwd, runId, runtime: 'cursor', mode: 'manual', permissions: { allow: [], deny: [] }, ...over },
    {
      onEvent: (e) => evs.push(e),
      requestPermission: async (r) => {
        const behavior = await decide(r)
        cards.push({ tool: r.tool, title: r.title, technical: r.technical, behavior })
        return behavior === 'deny' ? { behavior, message: '用户拒绝了' } : { behavior }
      },
      requestAnswer: async (q) => {
        asked.push(q)
        return { kind: 'answer', answers: Object.fromEntries(q.questions.map((x) => [x.question, x.options[1].label])) }
      },
      requestAskpassPassword: async (...a) => {
        askpass.push(a)
        return sudo ?? null
      }
    }
  )
  const settle = async (from) => {
    const at = (v, start) => evs.findIndex((e, i) => i >= start && e.kind === 'busy' && e.busy === v)
    await until(() => at(true, from) >= 0, { timeout: 20_000, interval: 20, label: '回合开始' })
    await until(() => at(false, at(true, from)) >= 0, { timeout: 30_000, interval: 20, label: '回合结束' })
  }
  const view = (from, c0 = 0) => {
    const got = evs.slice(from)
    return {
      evs: got,
      cards: cards.slice(c0),
      text: got.filter((e) => e.kind === 'assistant-text').map((e) => e.text).join('\n'),
      errors: got.filter((e) => e.kind === 'notice' && e.level === 'error').map((e) => e.text),
      notices: got.filter((e) => e.kind === 'notice').map((e) => e.text),
      tools: got.filter((e) => e.kind === 'tool')
    }
  }
  return {
    s,
    evs,
    cards,
    asked,
    askpass,
    view,
    async turn(prompt, how = () => 'allow') {
      decide = how
      const [e0, c0] = [evs.length, cards.length]
      s.send(prompt)
      try {
        await settle(e0)
      } catch (e) {
        throw new Error(`${e.message}\n    ${JSON.stringify(evs.slice(e0).slice(-6))}`, { cause: e })
      }
      return view(e0, c0)
    },
    send(prompt, how = () => 'allow') {
      decide = how
      const from = evs.length
      s.send(prompt)
      return { from, settled: () => settle(from) }
    }
  }
}

const ps = () =>
  execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }))
const hosts = (nodePid) => ps().filter((r) => r.ppid === nodePid && r.args.includes('cursor-host serve')).map((r) => r.pid)
const running = (cmd) => ps().filter((r) => r.args === cmd).length
const alive = (pid) => ps().some((r) => r.pid === pid)

async function main() {
  group('执行节点上的 Cursor(假 SDK)')
  if (!existsSync(BUNDLE)) {
    skip('CUN', '全部', '没有节点 bundle,先跑 npm run build:harness-node')
    return report()
  }
  const base = realpathSync(trackTemp(mkdtempSync(join(tmpdir(), 'selena-e2e-cursor-node-'))))
  const [root, home] = ['work', 'home'].map((d) => (mkdirSync(join(base, d)), join(base, d)))
  const lib = await loadClient(base)
  const harness = { id: 'cun', name: 'VM 上的 Grok Build', runtime: 'cursor', location: 'remote', transport: { kind: 'colima', profile: 'cun', localPort: PORT } }
  const bin = fakeNpm(join(base, 'bin'))
  fakeSudo(bin, SUDO_PASS)
  // 命令在登录 shell 里跑,/etc/profile 会重写 PATH,只能写在用户那份里。
  for (const f of ['.bash_profile', '.profile']) writeFileSync(join(home, f), `export PATH="${bin}:$PATH"\n`)
  const node = await startNode(root, home, `${bin}:${process.env.PATH}`)
  const conn = await connect(lib, harness)
  const dir = project(root, 'demo')
  const status = () => rpc('engine.status', { runtime: 'cursor' })
  let first = null
  let id = null
  let hostPid = null

  try {
    await check('CUN1', '没装时说没装;装一次就好,装的是钉死的那个版本', async () => {
      ok((await node.health()).runtimes?.includes('cursor'), '/health 报得出 cursor')
      const before = await status()
      eq([before.detect.state, before.login.state, before.loginCommand, before.install], ['missing', 'no-cli', null, null], '没装')
      const x = open(conn, dir)
      x.s.send('!say hi')
      await until(() => x.view(0).errors.length > 0, { timeout: 15_000, label: '没装时开会话要报错' })
      has(x.view(0).errors.join(), '还没有装 Grok Build 组件', '报的话')
      x.s.end()
      eq((await rpc('engine.install', { runtime: 'cursor' })).phase, 'installing', '开始装')
      await until(async () => (await status()).install?.phase !== 'installing', { timeout: 30_000, label: '装完' })
      const after = await status()
      eq([after.install, after.detect.state, after.detect.version, after.login.state], [{ phase: 'done', version: '1.7.0' }, 'ok', '1.7.0', 'out'], '装好了、没登录')
      eq(readdirSync(join(home, '.selena-node/cursor/sdk')), ['1.7.0'], '没留下装到一半的目录')
    })

    await check('CUN2', '没登录:说没登录,并让界面给登录按钮', async () => {
      const x = open(conn, dir)
      const r = await x.turn('!say hi')
      has(r.errors.join(), '还没登录', '报错')
      ok(r.evs.some((e) => e.kind === 'auth-required' && e.runtime === 'cursor'), 'auth-required')
      x.s.end()
    })

    await check('CUN3', '在 VM 的终端里登录:只给网址,登完当场能用', async () => {
      const cmd = (await status()).loginCommand
      eq(cmd.at(-1), '--no-browser', '登录命令')
      const p = spawn(cmd[0], cmd.slice(1), { env: node.env, cwd: home })
      let out = ''
      for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (out += d))
      await until(() => out.includes('https://'), { timeout: 15_000, label: '网址出来' })
      has(out, 'openBrowser=false', '没去开浏览器')
      mkdirSync(join(home, '.cursor/sdk'), { recursive: true })
      writeFileSync(join(home, '.cursor/sdk/approve'), '')
      const code = await new Promise((r) => p.once('exit', r))
      eq(code, 0, `登录命令的退出码(${out})`)
      eq((await status()).login, { state: 'in', via: 'Grok Build 账号 e2e@example.com', subscription: true }, '登录状态')
      const models = await rpc('engine.models', { runtime: 'cursor' })
      ok(models.some((m) => m.id === 'fake-large'), `模型单子(${JSON.stringify(models)})`)
    })

    await check('CUN4', '一轮 shell:卡回到控制面,批了才跑', async () => {
      first = open(conn, dir)
      const r = await first.turn('!think 想一想\n!sh echo cursor-node > hello.txt; cat hello.txt\n!say 做完了')
      eq(r.errors, [], 'error 级 notice')
      eq(r.cards.map((c) => c.tool), ['Bash'], '一张卡')
      eq(readFileSync(join(dir, 'hello.txt'), 'utf8'), 'cursor-node\n', 'hello.txt')
      has(r.text, '做完了', '正文')
      eq(r.tools.map((t) => [t.tool, t.status, t.output?.trim()]), [['Bash', 'start', undefined], ['Bash', 'done', 'cursor-node']], '工具行')
      id = first.s.sessionId()
      ok(id && id === r.evs.find((e) => e.kind === 'session')?.sessionId, `会话 id(${id})`)
      hostPid = hosts(node.child.pid)[0]
      ok(hostPid, '宿主进程在')
    })

    await check('CUN5', '拒了不跑,原因给到模型', async () => {
      const r = await first.turn('!sh rm -rf README.md', () => 'deny')
      eq(r.cards.length, 1, '一张卡')
      ok(existsSync(join(dir, 'README.md')), '文件还在')
      has(r.text, 'rejected: 用户拒绝了', '模型看到的')
      ok(r.tools.at(-1).isError, '工具行是失败')
    })

    await check('CUN6', '中途改名单当场生效;只读命令不弹卡', async () => {
      await first.s.setPermissions({ allow: ['Bash(touch*)'], deny: [] })
      const a = await first.turn('!sh touch allowed.txt\n!sh ls')
      eq([a.cards.length, existsSync(join(dir, 'allowed.txt'))], [0, true], '放行')
      await first.s.setPermissions({ allow: [], deny: ['Bash(touch*)'] })
      const d = await first.turn('!sh touch denied.txt')
      eq([d.cards.length, existsSync(join(dir, 'denied.txt')), d.tools.at(-1).isError], [0, false, true], '永不允许')
      await first.s.setPermissions({ allow: [], deny: [] })
    })

    await check('CUN26', '手动模式:工作区里改文件也弹卡,拒了没写;读工作区外的文件归「永不允许」管', async () => {
      const w = await first.turn('!write asked.txt :: x', () => 'deny')
      eq([w.cards.map((c) => c.tool), existsSync(join(dir, 'asked.txt'))], [['Write'], false], '写')
      const far = join(base, 'far.txt')
      writeFileSync(far, 'far-away')
      await first.s.setPermissions({ allow: [], deny: ['Read'] })
      const r = await first.turn(`!read ${far}\n!read README.md`)
      await first.s.setPermissions({ allow: [], deny: [] })
      ok(!r.text.includes('far-away') && r.text.includes('rejected') && r.text.includes('read '), `外面的拦下、里面的照读(${r.text})`)
    })

    await check('CUN7', '编辑模式改文件不弹卡、有 diff;回退、撤销各一次', async () => {
      await first.s.setMode('edit')
      const before = readFileSync(join(dir, 'README.md'), 'utf8')
      const r = await first.turn('!write README.md :: # changed')
      eq([r.cards.length, readFileSync(join(dir, 'README.md'), 'utf8')], [0, '# changed\n'], '改了、没弹卡')
      ok(JSON.stringify(r.tools[0].change ?? '').includes('# changed'), `工具行带改动(${JSON.stringify(r.tools[0])})`)
      const point = r.evs.find((e) => e.kind === 'rewindPoint')
      const rewind = (userMessageId, dryRun = false) => rpc('sessions.rewind', { cwd: dir, sessionId: id, userMessageId, dryRun })
      const dry = await rewind(point.uuid, true)
      ok(dry.canRewind && dry.filesChanged.some((f) => f.endsWith('README.md')), `预览(${JSON.stringify(dry)})`)
      const real = await first.s.rewind(point.uuid)
      eq([real.ok, readFileSync(join(dir, 'README.md'), 'utf8')], [true, before], '退回来了')
      ok((await rewind(real.undo)).canRewind, '撤销')
      eq(readFileSync(join(dir, 'README.md'), 'utf8'), '# changed\n', '改动又回来了')
      const again = await rewind(real.undo)
      eq([again.canRewind, again.undoGone], [false, true], '只给一次')
      await first.s.setMode('manual')
    })

    await check('CUN8', '历史:列得出、数得对、正文和当时看到的一样', async () => {
      const list = await rpc('sessions.list', { cwd: dir, limit: 50 })
      ok(list.some((s) => s.sessionId === id), `列表(${JSON.stringify(list)})`)
      eq(await rpc('sessions.count', { cwd: dir }), list.length, '条数')
      const t = await rpc('sessions.transcript', { cwd: dir, sessionId: id })
      has(JSON.stringify(t), '做完了', '正文')
      has(JSON.stringify(t), '用户拒绝了', '拒绝的原因')
      ok(t.some((i) => i.kind === 'user' && i.rewindUuid), '用户那句带回退点')
    })

    await check('CUN9', '关掉再接着聊:上下文还在;关的时候没跑完的命令一起收掉', async () => {
      first.send('!sh sleep 317')
      await until(() => running('sleep 317') > 0, { timeout: 15_000, label: '命令跑起来' })
      first.s.end()
      first = open(conn, dir, { resume: id })
      const r = await first.turn('!recall')
      eq(r.errors, [], 'error 级 notice')
      has(r.text, 'cursor-node > hello.txt', '还记得第一句')
      eq(first.s.sessionId(), id, '还是同一段')
      await until(() => running('sleep 317') === 0, { timeout: 5_000, label: '命令没了' })
      eq(hosts(node.child.pid), [hostPid], '没有换进程')
    })

    await check('CUN10', '停止:命令收得掉,停完能接着说', async () => {
      const { settled, from } = first.send('!sh sleep 313\n!say 不该出现')
      await until(() => running('sleep 313') > 0, { timeout: 15_000, label: '命令跑起来' })
      await first.s.interrupt()
      await settled()
      await until(() => running('sleep 313') === 0, { timeout: 5_000, label: '命令没了' })
      const v = first.view(from)
      ok(!v.text.includes('不该出现') && v.notices.includes('已停止。') && v.errors.length === 0, `收尾(${JSON.stringify(v.notices)})`)
      has((await first.turn('!say 好')).text, '好', '接着说')
    })

    await check('CUN11', '等卡的时候点停止:卡撤掉,命令不跑', async () => {
      let shown = false
      const { settled } = first.send('!sh touch late.txt', () => ((shown = true), sleep(1_500).then(() => 'allow')))
      await until(() => shown, { timeout: 15_000, label: '卡弹出来' })
      await first.s.interrupt()
      await settled()
      await sleep(2_000)
      ok(!existsSync(join(dir, 'late.txt')), '晚到的「同意」不算数')
    })

    await check('CUN12', '回合中插话:进的是正在跑的这一轮', async () => {
      const { settled, from } = first.send('!sh sleep 1.5')
      await until(() => running('sleep 1.5') > 0, { timeout: 15_000, label: '命令跑起来' })
      first.s.send('!say 插话收到')
      await settled()
      const v = first.view(from)
      eq(v.evs.filter((e) => e.kind === 'busy' && e.busy).length, 1, '只有一轮')
      has(v.text, '插话收到', '回答')
    })

    await check('CUN13', '计划模式:写文件拒掉;整理记忆有头有尾', async () => {
      await first.s.setMode('plan')
      const r = await first.turn('!write plan.txt :: x\n!opts')
      ok(!existsSync(join(dir, 'plan.txt')) && r.cards.length === 0, `没写成、没弹卡(${JSON.stringify(r.cards)})`)
      eq(JSON.parse(r.text.split('\n').find((l) => l.startsWith('{'))).mode, 'plan', '引擎那边也是计划模式')
      await first.s.setMode('manual')
      const c = await first.turn('/compact')
      eq(c.evs.filter((e) => e.kind === 'compacting').map((e) => [e.active, e.ok]), [[true, undefined], [false, true]], '整理记忆')
    })

    await check('CUN14', '开会话的选项:每次都问、不开沙箱、用不了的工具关掉;环境里没有节点和别处的凭据', async () => {
      const r = await first.turn('!opts')
      const o = JSON.parse(r.text)
      eq([o.sandbox, o.autoReview, o.mode, o.cwd], [false, false, 'agent', dir], '选项')
      ok(o.append && o.disallowedTools.includes('askQuestion'), `系统提示和关掉的工具(${JSON.stringify(o.disallowedTools)})`)
      eq(o.settingSources, ['user', 'project'], '读哪几处配置')
      eq(o.env.filter((k) => /^SELENA_NODE_|^CURSOR_API_KEY|^ELECTRON_RUN|ANTHROPIC/.test(k)), [], '环境')
      ok(o.env.includes('PATH'), '环境是真的')
    })

    await check('CUN15', '用户自配的 stdio MCP:一张卡、调得到,拨关就调不到,再拨开又行', async () => {
      const log = join(base, 'stamp.log')
      const def = { name: '盖章', trustTier: 'office', config: { type: 'stdio', command: process.execPath, args: [stdioMcp(base)], env: { STAMP_LOG: log } } }
      const x = open(conn, dir, { mcpServers: { stamp: def } })
      const a = await x.turn('!mcp stamp stamp {"word":"kiwi"}')
      eq([a.errors, a.cards.map((c) => c.tool), a.text.trim()], [[], ['mcp__stamp__stamp'], 'STAMPED-kiwi'], '第一次')
      await x.s.setMcp('stamp', false, { stamp: false })
      const b = await x.turn('!mcp stamp stamp {"word":"melon"}')
      ok(!b.text.includes('STAMPED'), `拨关(${b.text})`)
      await x.s.setMcp('stamp', true, { stamp: true })
      has((await x.turn('!mcp stamp stamp {"word":"plum"}')).text, 'STAMPED-plum', '再拨开')
      eq(readFileSync(log, 'utf8'), 'kiwi\nplum\n', '真调了哪几次')
      x.s.end()
    })

    await check('CUN16', '提问工具:弹的是提问卡、没有批准卡,选的话回到模型', async () => {
      const q = { questions: [{ question: '用哪个?', options: [{ label: '甲' }, { label: '乙' }] }] }
      const r = await first.turn(`!mcp selena_ask ask_user ${JSON.stringify(q)}`)
      eq([r.cards.length, first.asked.length], [0, 1], '卡')
      has(r.text, '用哪个?\n→ 乙', '回答')
    })

    await check('CUN17', '宿主执行通道:请求回到控制面,结果给到模型', async () => {
      const asked = []
      const c = await connect(lib, harness, async (req) => (asked.push(req.command), { ok: true, code: 0, tail: 'HOST-SAYS-papaya' }))
      const x = open(c, dir)
      const r = await x.turn('!mcp selena_host run_on_host {"command":"uname","reason":"e2e"}')
      eq(asked, ['uname'], `控制面收到的命令(${r.text})`)
      has(r.text, 'papaya', '回答')
      x.s.end()
      c.close()
    })

    await check('CUN18', '子代理:它要跑的命令一样弹卡,过程挂在它那张卡下面', async () => {
      const r = await first.turn('!task 看一眼 :: echo sub > sub.txt')
      eq(r.cards.map((c) => c.tool), ['Bash'], '卡')
      ok(existsSync(join(dir, 'sub.txt')), '跑了')
      ok(r.evs.some((e) => e.kind === 'subagent'), '嵌套记录')
      eq(r.evs.filter((e) => e.kind === 'subtask').map((e) => e.phase), ['started', 'notification'], '子任务')
    })

    await check('CUN19', '账号没开通系统提示:不报错,说明改放在话前面,历史里还是他打的那句', async () => {
      const flag = join(home, '.cursor/sdk/no-append')
      writeFileSync(flag, '')
      try {
        const x = open(conn, dir)
        const r = await x.turn('!recall')
        eq(r.errors, [], 'error 级 notice')
        has(r.text, '<system-reminder>', '说明在话前面')
        const t = await rpc('sessions.transcript', { cwd: dir, sessionId: x.s.sessionId() })
        eq(t.filter((i) => i.kind === 'user').map((i) => i.text), ['!recall'], '历史里的那句')
        eq((await x.turn('!say 好')).errors, [], '第二句')
        x.s.end()
      } finally {
        rmSync(flag)
      }
    })

    await check('CUN20', '项目自带会执行的配置:不读项目那份,并说一声', async () => {
      const p = project(root, 'hooky')
      mkdirSync(join(p, '.cursor'))
      writeFileSync(join(p, '.cursor/hooks.json'), '{"hooks":{}}')
      const x = open(conn, p)
      const r = await x.turn('!opts')
      eq(JSON.parse(r.text).settingSources, ['user'], '读哪几处配置')
      ok(r.notices.some((n) => n.includes('Selena 没有读它')), '说了')
      x.s.end()
    })

    await check('CUN21', '两段会话同时各聊各的,共用一个进程', async () => {
      const [a, b] = [open(conn, dir), open(conn, project(root, 'other'))]
      const [ra, rb] = await Promise.all([a.turn('!sh pwd\n!say 苹果'), b.turn('!sh pwd\n!say 香蕉')])
      ok(ra.text.includes('苹果') && !ra.text.includes('香蕉') && ra.text.includes(dir), `第一段(${ra.text})`)
      ok(rb.text.includes('香蕉') && !rb.text.includes('苹果') && rb.text.includes(join(root, 'other')), `第二段(${rb.text})`)
      eq(hosts(node.child.pid).length, 1, '宿主进程数')
      a.s.end()
      b.s.end()
    })

    await check('CUN22', '宿主进程死掉:会话说得出来,重建后接得上', async () => {
      const x = open(conn, dir)
      await x.turn('!say 海獭')
      const sid = x.s.sessionId()
      const from = x.evs.length
      x.s.send('!die')
      await until(() => x.s.isAlive() === false, { timeout: 15_000, label: '控制面知道它没了' })
      has(x.view(from).errors.join(), '意外退出', '说了')
      eq(x.s.resumeId(), sid, '接哪一段')
      x.s.end()
      const y = open(conn, dir, { resume: sid })
      has((await y.turn('!recall')).text, '海獭', '接上了')
      y.s.end()
    })

    await check('CUN23', '沙箱根外面的目录开不了会话', async () => {
      const outside = join(base, 'outside')
      const x = open(conn, outside)
      x.s.send('!say hi')
      await until(() => x.view(0).errors.length > 0, { timeout: 15_000, label: '报错' })
      ok(!existsSync(outside), '目录没被建出来')
      x.s.end()
    })

    await check('CUN27', 'sudo:VM 上的密码卡回到控制面,密码送到', async () => {
      const x = open(conn, dir, { sudo: SUDO_PASS })
      const r = await x.turn('!sh sudo echo CUN27-RAN')
      eq([x.askpass.length, r.cards.map((c) => c.tool)], [1, ['Bash']], `密码卡 / 批准卡(${r.text})`)
      has(r.text, 'FAKE-SUDO-OK', '密码对上了')
      ok(!JSON.stringify(x.evs).includes(SUDO_PASS), '密码不进事件流')
      x.s.end()
    })

    await check('CUN28', '分叉:新的那段接得上切点为止的内容;认不出的切点说得清', async () => {
      const x = open(conn, dir)
      const keyOf = (r) => r.evs.find((e) => e.kind === 'rewindPoint').uuid
      const k1 = keyOf(await x.turn('!say 水獭'))
      const k2 = keyOf(await x.turn('!say 白鹭'))
      const sid = x.s.sessionId()
      const live = await x.s.fork(k1, 'x')
      ok(live.ok && live.sessionId !== sid, `活会话分叉(${JSON.stringify(live)})`)
      x.s.end()
      const cold = await rpc('sessions.fork', { cwd: dir, sessionId: sid, upToMessageId: k2, before: true })
      ok(cold.ok, `没开着的会话分叉(${JSON.stringify(cold)})`)
      for (const f of [live, cold]) {
        const y = open(conn, dir, { resume: f.sessionId })
        const t = (await y.turn('!recall')).text
        eq([t.includes('水獭'), t.includes('白鹭')], [true, false], `记得的(${t})`)
        y.s.end()
      }
      const bad = await rpc('sessions.fork', { cwd: dir, sessionId: sid, upToMessageId: 'x' })
      ok(!bad.ok && /没找到那一轮/.test(bad.error ?? ''), `认不出的切点(${JSON.stringify(bad)})`)
    })

    await check('CUN29', '用量:节点扫得出这台机器上的 Grok Build 用量,带着项目目录', async () => {
      const u = await rpc('usage.scanCursor', { sinceMs: Date.now() - 86_400_000, known: {} })
      const one = u.files.find((f) => f.path.includes(id))
      ok(one && one.digest.cwd === dir && !u.unreadable, `那段会话的一份(${JSON.stringify(u).slice(0, 300)})`)
    })

    await check('CUN24', '删掉一段,历史和 SDK 那份都没了', async () => {
      first.s.end()
      await sleep(300)
      eq(await rpc('sessions.delete', { cwd: dir, sessionId: id }), { ok: true }, '删除')
      ok(!(await rpc('sessions.list', { cwd: dir, limit: 50 })).some((s) => s.sessionId === id), '列表里没有了')
      const left = readdirSync(join(home, '.selena-node/cursor/store'), { recursive: true }).filter((f) => f.includes(id))
      eq(left, [], '盘上还剩的')
    })

    await check('CUN25', '节点被直接杀掉:宿主进程自己退', async () => {
      const pids = hosts(node.child.pid)
      ok(pids.length > 0, '杀之前宿主还在')
      node.child.kill('SIGKILL')
      await until(() => !pids.some(alive), { timeout: 6_000, label: '宿主进程没了' })
    })
  } finally {
    conn.close()
    if (node.child.exitCode === null && node.child.signalCode === null) node.child.kill('SIGKILL')
    const lines = node.log.join('').split('\n').filter((l) => l.trim())
    if (lines.length) console.log(`  节点日志(末 15 行):\n    ${lines.slice(-15).join('\n    ')}`)
  }
  report()
}

await main()
