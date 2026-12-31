// 装好的安装包能不能用:起一遍,确认界面画出来、官方插件源列得出插件,再试自带的 claude 和终端。
//
//   node scripts/smoke-installer.mjs <Selena 可执行文件> [--shot <png>] [-- 传给 Selena 的额外参数]
//
// 用临时家目录和临时数据目录,不碰本机已有的 Selena。Linux 没有桌面时外面套 xvfb-run -a。
// 发版流程(.github/workflows/release.yml)每个平台打完包都跑它;需要 Node 22(自带 WebSocket)。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const cut = argv.indexOf('--')
const extra = cut < 0 ? [] : argv.splice(cut).slice(1)
const shotAt = argv.indexOf('--shot')
const shot = shotAt < 0 ? '' : resolve(argv.splice(shotAt, 2)[1])
const exe = resolve(argv[0] ?? '')
if (!argv[0] || !existsSync(exe)) {
  console.error('用法:node scripts/smoke-installer.mjs <Selena 可执行文件> [--shot <png>] [-- 额外参数]')
  process.exit(2)
}

const mac = process.platform === 'darwin'
const modules = join(dirname(exe), mac ? '../Resources' : 'resources', 'app/node_modules')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ok = (what) => console.log(`✓ ${what}`)

const tmp = mkdtempSync(join(tmpdir(), 'selena-smoke-'))
const home = join(tmp, 'home')
const profile = join(tmp, 'profile')
mkdirSync(home)
const env = { ...process.env, HOME: home, SELENA_HOME: home, SELENA_BACKGROUND: '1', LANG: process.env.LANG || 'en_US.UTF-8' }

/** 原生部件:架构、自带的 claude、终端用的 node-pty。 */
function checkNative() {
  const asNode = (code) =>
    execFileSync(exe, ['-e', code], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 20_000 }).trim()
  const arch = asNode('console.log(process.arch)')
  if (arch !== process.arch) throw new Error(`包是 ${arch},这台机器是 ${process.arch}`)
  ok(`架构 ${arch}`)
  const claude = join(modules, `@anthropic-ai/claude-agent-sdk-${process.platform}-${arch}/claude`)
  ok(`claude ${execFileSync(claude, ['--version'], { env, encoding: 'utf8', timeout: 20_000 }).trim()}`)
  const pty = asNode(
    `const p=require(${JSON.stringify(join(modules, 'node-pty'))}).spawn('/bin/sh',['-c','echo pty-$((40+2))'],{});` +
      `let s='';p.onData(d=>s+=d);p.onExit(()=>setTimeout(()=>{console.log(s.trim());process.exit(0)},100))`,
  )
  if (!pty.includes('pty-42')) throw new Error(`终端没有输出:${pty}`)
  ok('终端')
}

/** 等 fn 给出真值;超时报 what。 */
async function until(what, fn, ms) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`${ms / 1000} 秒内没等到:${what}`)
    await sleep(250)
  }
}

async function connect() {
  // 端口给 0,由 Chromium 自己挑,挑中的写在数据目录里。
  const portFile = join(profile, 'DevToolsActivePort')
  const port = await until('调试端口', () => existsSync(portFile) && readFileSync(portFile, 'utf8').split('\n')[0], 45_000)
  const page = await until(
    '主窗口',
    async () => {
      const all = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).catch(() => [])
      return all.find((t) => t.type === 'page' && /renderer\/index\.html/.test(t.url))
    },
    45_000,
  )
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = () => j(new Error('连不上调试端口')))))
  let id = 0
  const waiting = new Map()
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    waiting.get(d.id)?.(d)
    waiting.delete(d.id)
  }
  const send = (method, params = {}) =>
    new Promise((r) => {
      waiting.set(++id, r)
      ws.send(JSON.stringify({ id, method, params }))
    })
  const js = async (expression) =>
    (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value
  return { send, js, close: () => ws.close() }
}

async function checkApp() {
  const t0 = Date.now()
  const { send, js, close } = await connect()
  await until('界面(设置按钮)', () => js(`!!document.querySelector('[aria-label="设置"]')`), 30_000)
  ok(`界面 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`)
  await js(`document.querySelector('[aria-label="设置"]').click()`)
  await until('设置页', () => js(`!!document.querySelector('.settings__navitem')`), 15_000)
  await js(`[...document.querySelectorAll('.settings__navitem')].find(e => e.textContent.trim() === '插件管理').click()`)
  const ids = await until(
    '官方插件源的列表',
    () => js(`[...document.querySelectorAll('[data-market-id]')].map(e => e.dataset.marketId).join('、')`),
    30_000,
  )
  ok(`官方插件源:${ids}`)
  if (shot) writeFileSync(shot, Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64'))
  close()
}

let log = ''
let child
let failed = false
const watchdog = setTimeout(() => {
  console.error('✗ 90 秒还没跑完')
  stop()
  process.exit(1)
}, 90_000)

function stop() {
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // 没起来,或已经退了
  }
}

try {
  checkNative()
  child = spawn(exe, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', ...(mac ? ['--use-mock-keychain'] : []), ...extra], {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (log = (log + d).slice(-8000)))
  const died = new Promise((_, j) => {
    child.on('error', j)
    child.on('exit', (code, sig) => j(new Error(`Selena 自己退出了(${code ?? sig})`)))
  })
  await Promise.race([checkApp(), died])
  died.catch(() => {})
} catch (e) {
  failed = true
  console.error(`✗ ${e.message}`)
  if (log) console.error(`── Selena 的输出 ──\n${log}`)
}
clearTimeout(watchdog)
if (child?.pid) stop()
await sleep(500)
rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
process.exit(failed ? 1 : 0)
