// ─────────────────────────────────────────────────────────────────────────────
// 外部引擎的命令行在这台执行节点上:在哪、什么版本、登录没有、没装就装。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 一种引擎一格(ENGINES)。Claude Code 不在这儿:它跟着节点自己的依赖树装(sdk-install.ts)。
//
// 找的顺序:env 点名的(临时节点 / 单测)→ Selena 自己装的那份 → PATH。自己装的排在 PATH 前面:VM 的
// PATH 是非交互 ssh 给的,常常和他在终端里看到的不一样,而「点了安装」之后必须就用刚装的那份。
//
// 登录用的是**这台机器上**引擎自己的登录,和 mac 上那份是两份。不把 mac 的凭据文件搬过来:那里面的刷新令牌
// 两台机器各刷各的会互相作废。

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineDetect, EngineInstall, EngineLogin, NodeEngineStatus } from '../../../shared/engine-detect'
import type { HarnessRuntime } from '../../../shared/harness'
import { resolveTool } from '../../bin-path'
import { writeFileAtomic } from '../../store-file'
import { detectCodex, parseCodexLogin } from '../codex/codex-launch'
import { engineEnv } from './engine-env'
import { npmErrorTail, npmInstall } from './npm-install'
import { nodeCursorInstaller, nodeCursorStatus } from './node-cursor-sdk'
import { nodeStateDir } from './state-dir'

interface EngineCli {
  /** 可执行文件名,也是装进来的目录名。 */
  bin: string
  /** 点名用哪份的环境变量。 */
  pinEnv: string
  /** npm 包名。写死在节点这边,控制面报不了包名。 */
  pkg: string
  detect: (path: string | null, run: (path: string) => Promise<string>) => Promise<EngineDetect>
  loginStatus: { args: string[]; parse: (output: string) => EngineLogin }
  /** 登录命令。这台机器上没有浏览器,只能用设备码那种。 */
  loginArgs: string[]
}

const ENGINES: Partial<Record<HarnessRuntime, EngineCli>> = {
  codex: {
    bin: 'codex',
    pinEnv: 'SELENA_CODEX_BIN',
    pkg: '@openai/codex',
    detect: detectCodex,
    loginStatus: { args: ['login', 'status'], parse: parseCodexLogin },
    loginArgs: ['login', '--device-auth']
  }
}

/** 不是一个可执行文件的那种(Cursor 是一个 npm 库):装和查都由它自己那边做。 */
const OWN: Partial<Record<HarnessRuntime, { status: () => Promise<NodeEngineStatus>; install: () => EngineInstall }>> = {
  cursor: { status: nodeCursorStatus, install: () => nodeCursorInstaller().start() }
}
const ownOf = (runtime: string): (typeof OWN)[HarnessRuntime] => (Object.hasOwn(OWN, runtime) ? OWN[runtime as HarnessRuntime] : undefined)

/** `runtime` 是控制面报上来的,可能是任何字符串。 */
const cliOf = (runtime: string): EngineCli | undefined => (Object.hasOwn(ENGINES, runtime) ? ENGINES[runtime as HarnessRuntime] : undefined)

const installRoot = (cli: EngineCli): string => join(nodeStateDir(), 'engines', cli.bin)
const installedBin = (cli: EngineCli): string => join(installRoot(cli), 'node_modules', '.bin', cli.bin)

/** 这种引擎的二进制在哪;没装 → null。 */
export function engineBin(runtime: string): string | null {
  const cli = cliOf(runtime)
  if (!cli) return null
  const pinned = process.env[cli.pinEnv]
  if (pinned) return pinned
  const own = installedBin(cli)
  return existsSync(own) ? own : resolveTool(cli.bin)
}

function runCli(path: string, args: string[], timeout: number): Promise<{ err: Error | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(path, args, { timeout, env: engineEnv(), encoding: 'utf8' }, (err, stdout, stderr) => resolve({ err, stdout, stderr }))
  })
}

const missingHint = (cli: EngineCli): string => `这台 VM 上还没有装 ${cli.bin}。`

async function detect(cli: EngineCli, path: string | null): Promise<EngineDetect> {
  if (!path) return { state: 'missing', hint: missingHint(cli) }
  return cli.detect(path, async (p) => {
    const r = await runCli(p, ['--version'], 5000)
    if (r.err) throw r.err
    return r.stdout
  })
}

async function login(cli: EngineCli, path: string | null): Promise<EngineLogin> {
  if (!path) return { state: 'no-cli', hint: missingHint(cli) }
  const { err, stdout, stderr } = await runCli(path, cli.loginStatus.args, 8000)
  const r = cli.loginStatus.parse(`${stdout}\n${stderr}`)
  // 没登录时退出码就是 1:只有输出也认不出来时才拿 err 说话。
  return r.state === 'unknown' && err ? { state: 'unknown', error: err.message.trim().slice(0, 200) } : r
}

/** 控制面一次问全。不认识的引擎 → null。 */
export async function engineStatus(runtime: string): Promise<NodeEngineStatus | null> {
  const own = ownOf(runtime)
  if (own) return own.status()
  const cli = cliOf(runtime)
  if (!cli) return null
  const install = installs.get(runtime) ?? null
  const path = engineBin(runtime)
  const [d, l] = await Promise.all([detect(cli, path), login(cli, path)])
  return { detect: d, login: l, loginCommand: path ? [path, ...cli.loginArgs] : null, install }
}

/** 进行中 / 最近一次的安装。一种引擎同时只装一次:两个 npm 写同一棵树,产物会坏而退出码都是 0。 */
const installs = new Map<string, EngineInstall>()

/**
 * 装(或升到)最新版。立刻回当前状态,npm 在后台跑;完没完看 {@link engineStatus}。装完真去跑一遍 `--version`,
 * 不拿 npm 的退出码当准。
 *
 * 正在跑的引擎进程不受影响(它拿着旧文件),下次起进程才用新的。
 */
export function installEngine(runtime: string): EngineInstall | null {
  const own = ownOf(runtime)
  if (own) return own.install()
  const cli = cliOf(runtime)
  if (!cli) return null
  const now = installs.get(runtime)
  if (now?.phase === 'installing') return now
  const start: EngineInstall = { phase: 'installing' }
  installs.set(runtime, start)
  void runInstall(cli)
    .catch((e: unknown): EngineInstall => ({ phase: 'failed', error: `安装过程出错:${e instanceof Error ? e.message : String(e)}` }))
    .then((s) => installs.set(runtime, s))
  return start
}

async function runInstall(cli: EngineCli): Promise<EngineInstall> {
  const root = installRoot(cli)
  mkdirSync(root, { recursive: true })
  // 没有 package.json 的话 npm 会往上找,装进家目录那棵树里。
  const pkgJson = join(root, 'package.json')
  if (!existsSync(pkgJson) && !writeFileAtomic(pkgJson, '{"private":true}\n')) return { phase: 'failed', error: `写不了 ${pkgJson}` }
  const r = await npmInstall(root, `${cli.pkg}@latest`)
  if (r.code !== 0) return { phase: 'failed', error: npmErrorTail(r) }
  const d = await detect(cli, installedBin(cli))
  if (d.state === 'ok') return { phase: 'done', version: d.version }
  return { phase: 'failed', error: d.state === 'broken' ? `装完了,但跑不起来:${d.error}` : d.hint }
}

/** 只给测试用。 */
export function __resetEngineInstalls(): void {
  installs.clear()
}
