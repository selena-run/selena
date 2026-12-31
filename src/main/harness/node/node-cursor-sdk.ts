// ─────────────────────────────────────────────────────────────────────────────
// Cursor 的 SDK 在这台执行节点上:装在哪、装没装、登录没有。NODE ONLY(零 electron)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 它不是一个命令行,所以不走 engine-cli.ts 那张「可执行文件」的表。宿主进程的代码就在节点自己这份程序里:
// `node <节点程序> cursor-host …`(main.ts 按第一个参数分派)。
//
// 登录是这台 VM 上的一份,和 mac 上那份各是各的(理由见 engine-cli.ts 文件头)。

import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import type { EngineLogin, NodeEngineStatus } from '../../../shared/engine-detect'
import { createCursorInstaller, type CursorInstaller } from '../cursor/cursor-install'
import { cursorHostArgs, cursorSdkReady, cursorSdkRoot, detectCursorSdk, parseCursorLogin, type CursorHostCommand } from '../cursor/cursor-launch'
import { engineEnv } from './engine-env'
import { npmInstall } from './npm-install'
import { nodeStateDir } from './state-dir'

/** main.ts 认这个词。 */
export const CURSOR_HOST_ARG = 'cursor-host'

/** 节点是用相对路径起的(`node selena-harness-node.cjs`):趁工作目录还没变先解成绝对的。 */
const PROGRAM = resolve(process.argv[1] ?? '')

export const nodeCursorDir = (): string => join(nodeStateDir(), 'cursor')
export const nodeCursorSdkRoot = (): string => cursorSdkRoot(nodeCursorDir())
export const nodeCursorReady = (): boolean => cursorSdkReady(nodeCursorSdkRoot())

/** `node` 后面跟的参数。 */
export const nodeCursorHostArgv = (cmd: CursorHostCommand, root: string): string[] => [PROGRAM, CURSOR_HOST_ARG, ...cursorHostArgs(cmd, root)]

const MISSING = '这台 VM 上还没有装 Grok Build 组件。'
export const NODE_CURSOR_MISSING = `${MISSING}去「设置 → 连接 → 节点」点开这台节点,点「在那台机器上安装」。`

function runHost(cmd: CursorHostCommand, root: string, timeout: number): Promise<{ err: Error | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, nodeCursorHostArgv(cmd, root), { timeout, env: engineEnv(), encoding: 'utf8' }, (err, stdout, stderr) => done({ err, stdout, stderr }))
  })
}

const MIN_NODE = [22, 13] as const
/** SDK 要的 node 比节点程序自己要的高一点。npm 只警告、照样装,真跑起来才炸。 */
export function nodeTooOld(version: string): string | null {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  if (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])) return null
  return `Grok Build 要 Node.js ${MIN_NODE.join('.')} 以上,这台 VM 上是 ${version}。先在 VM 里升级 Node.js,再装一次。`
}

let installer: CursorInstaller | null = null
export function nodeCursorInstaller(): CursorInstaller {
  installer ??= createCursorInstaller({
    root: nodeCursorSdkRoot,
    npm: async (dir, spec) => {
      const old = nodeTooOld(process.versions.node)
      return old ? { code: 1, err: old } : npmInstall(dir, spec)
    },
    check: async (dir) => {
      const { err, stdout, stderr } = await runHost('check', dir, 60_000)
      if (stdout.trim().endsWith('ok')) return null
      return (stderr.trim() || stdout.trim() || err?.message || '没有输出').slice(-400)
    }
  })
  return installer
}

async function login(root: string): Promise<EngineLogin> {
  const { err, stdout, stderr } = await runHost('status', root, 20_000)
  const r = parseCursorLogin(stdout)
  return r.state === 'unknown' && err ? { state: 'unknown', error: (stderr.trim() || err.message).slice(-200) } : r
}

export async function nodeCursorStatus(): Promise<NodeEngineStatus> {
  const root = nodeCursorSdkRoot()
  const detect = detectCursorSdk(root, MISSING)
  const ready = detect.state === 'ok'
  return {
    detect,
    login: ready ? await login(root) : { state: 'no-cli', hint: MISSING },
    // VM 上没有浏览器:只打印网址。
    loginCommand: ready ? [process.execPath, ...nodeCursorHostArgv('login', root), '--no-browser'] : null,
    install: nodeCursorInstaller().state()
  }
}
