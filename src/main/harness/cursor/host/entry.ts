// ─────────────────────────────────────────────────────────────────────────────
// Cursor 宿主进程的入口
// ─────────────────────────────────────────────────────────────────────────────
//
// 本机:electron-vite 打成 out/main/cursor-host.js,用 Electron 自带的 node 起(ELECTRON_RUN_AS_NODE=1)。
// 执行节点:就是节点那份程序,第一个参数是 `cursor-host`(node/main.ts)。
//
//   cursor-host serve  --sdk <安装目录>   stdio 上的 JSON-RPC(cursor-protocol.ts),stdin 关了就退
//   cursor-host login  --sdk <安装目录>   在终端里登录(打开浏览器,等授权);`--no-browser` = 只打印网址
//   cursor-host status --sdk <安装目录>   往 stdout 写一行 JSON:SDK 自己的登录状态
//   cursor-host check  --sdk <安装目录>   加载得了就写一行 `ok`(装完之后核一次)
//
// SDK 装在 `<安装目录>/node_modules/@cursor/sdk`,从那儿 require,不从 Selena 自己的依赖里找。
//
// R7:不许 import electron;只用 node 自带模块。

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { CURSOR_SDK_PACKAGE } from '../cursor-protocol'
import { missingAskGate, openAskGates } from './ask-gates'
import { createCursorHost, type CursorSdk } from './cursor-host'

/**
 * 会让 SDK 换一个账号计费的环境变量。用户的 shell 里可能正好有(给别的工具配的),照单全收的话,
 * 界面上选的是「Cursor 登录」、花的却是另一把 key。要用 key 就在 Selena 里建账号,从协议里传。
 */
const ACCOUNT_ENV = ['CURSOR_API_KEY', 'CURSOR_API_KEY_FILE', 'CURSOR_SERVICE_ACCOUNT_KEY', 'GROK_BUILD_API_KEY', 'CURSOR_BACKEND_URL', 'CURSOR_WEBSITE_URL']

/** SDK 起的 shell 会整份继承这个进程的环境,Selena 自己用的变量不能带过去。 */
function cleanEnv(): void {
  // 留着它,agent 在 shell 里跑的任何 Electron 程序都会变成 node。
  delete process.env['ELECTRON_RUN_AS_NODE']
  for (const k of ACCOUNT_ENV) delete process.env[k]
}

interface SdkAuth {
  login(o: Record<string, unknown>): Promise<{ email?: string }>
  status(): Promise<{ status: string; email?: string; apiKeyExpiresAtMs?: number }>
}

function loadSdk(root: string): CursorSdk & { Cursor: { auth: SdkAuth } } {
  const req = createRequire(join(root, 'package.json'))
  const mod = req(CURSOR_SDK_PACKAGE) as CursorSdk & { Cursor: { auth: SdkAuth } }
  let version: string | undefined
  try {
    // 包的 exports 里没有 package.json,按路径读。
    version = (req(join(root, 'node_modules', CURSOR_SDK_PACKAGE, 'package.json')) as { version?: string }).version
  } catch {
    // 版本只用来显示。
  }
  return { Agent: mod.Agent, Cursor: mod.Cursor, JsonlLocalAgentStore: mod.JsonlLocalAgentStore, ...(version ? { version } : {}) }
}

/** 要拿来跑对话的那份:先确认它该问的都会来问。 */
function loadSdkForRuns(root: string): CursorSdk {
  const why = missingAskGate(dirname(createRequire(join(root, 'package.json')).resolve(CURSOR_SDK_PACKAGE)))
  if (why) throw new Error(why)
  openAskGates()
  return loadSdk(root)
}

function serve(root: string): void {
  // stdout 是协议通道。SDK 或它的依赖随手 console.log 一句就会插进来,全部改道 stderr。
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write
  const log = (line: string): void => void process.stderr.write(`[cursor-host] ${line}\n`)
  const host = createCursorHost({
    loadSdk: () => loadSdkForRuns(root),
    send: (m) => void write(`${JSON.stringify(m)}\n`),
    log
  })
  // SDK 里没接住的错不该带走所有会话。真起不来的话,请求会各自超时 / 出错。
  process.on('uncaughtException', (e) => log(`未捕获的异常:${e instanceof Error ? (e.stack ?? e.message) : String(e)}`))
  process.on('unhandledRejection', (e) => log(`未处理的拒绝:${e instanceof Error ? (e.stack ?? e.message) : String(e)}`))
  // 主进程没了,写不出去了。
  process.stdout.on('error', () => process.exit(0))

  let leaving = false
  const leave = (): void => {
    if (leaving) return
    leaving = true
    // 后台命令会让进程一直不退,所以关完会话要自己退。
    void host.closeAll().finally(() => process.exit(0))
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    if (!line.trim()) return
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      log('收到一行认不出来的内容')
      return
    }
    if (msg && typeof msg === 'object') host.handle(msg as Record<string, unknown>)
  })
  rl.on('close', leave)
  process.on('SIGTERM', leave)
}

async function login(root: string, openBrowser: boolean): Promise<number> {
  const { Cursor } = loadSdk(root)
  try {
    const r = await Cursor.auth.login({
      openBrowser,
      onLoginUrl: (url: string) =>
        console.log(`${openBrowser ? '在浏览器里完成登录。没有自动打开的话,用这个地址' : '在浏览器里打开这个地址完成登录,这边会等着'}:\n\n  ${url}\n`),
      apiKeyName: 'Selena'
    })
    console.log(r.email ? `登录好了:${r.email}` : '登录好了。')
    return 0
  } catch (e) {
    console.error(`没登录上:${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}

/** 入口。节点的 bundle 也走这里(第一个参数是 `cursor-host` 时)。 */
export async function runCursorHost(argv: string[]): Promise<void> {
  cleanEnv()
  const cmd = argv[0]
  const at = argv.indexOf('--sdk')
  const root = at >= 0 ? argv[at + 1] : undefined
  if (!root) {
    console.error('缺 --sdk <安装目录>')
    process.exit(2)
  }
  switch (cmd) {
    case 'serve':
      return serve(root)
    case 'login':
      return process.exit(await login(root, !argv.includes('--no-browser')))
    case 'status':
      process.stdout.write(`${JSON.stringify(await loadSdk(root).Cursor.auth.status())}\n`, () => process.exit(0))
      return
    case 'check': {
      const s = loadSdkForRuns(root)
      process.stdout.write(typeof s.Agent?.create === 'function' ? 'ok\n' : 'bad\n', () => process.exit(0))
      return
    }
    default:
      console.error(`不认识的命令 ${cmd ?? ''}`)
      process.exit(2)
  }
}
