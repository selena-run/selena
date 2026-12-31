// ─────────────────────────────────────────────────────────────────────────────
// 起 cursor-host 之前要定的事:SDK 装在哪、装好没有、登录没有、项目自带的配置读不读
// ─────────────────────────────────────────────────────────────────────────────
//
// SDK 不随包,也不找用户自己装的:用户在设置里点一下,把钉死的那个版本装进 Selena 自己的目录(本机 userData、
// 节点是它的状态目录)。目录名带版本号,升版本就是换一个目录,正在跑的宿主不受影响。
//
// ── 项目自带的配置 ───────────────────────────────────────────────────────────
// SDK 读 `.cursor/` 下的规则、hook、MCP。规则只是文字,hook 和 MCP 是**命令**:打开一个陌生仓库说一句话就会跑起来。
// Cursor 自己的命令行会先问「信不信任这个目录」,SDK 不问。所以项目里带了能执行东西的配置时,项目那一份整个不读
// (SDK 没有「只读规则」的开关),并告诉用户没生效。
//
// R7:不许 import electron。

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { EngineDetect, EngineLogin } from '../../../shared/engine-detect'
import { CURSOR_SDK_PACKAGE, CURSOR_SDK_VERSION, type CursorSettingSource } from './cursor-protocol'

/** 安装目录(= 宿主的 `--sdk`)。`base` 必须是绝对路径:SDK 里有几处按 cwd 解析。 */
export function cursorSdkRoot(base: string): string {
  if (!isAbsolute(base)) throw new Error(`SDK 目录要给绝对路径:${base}`)
  return join(base, 'sdk', CURSOR_SDK_VERSION)
}

export const CURSOR_INSTALL_SPEC = `${CURSOR_SDK_PACKAGE}@${CURSOR_SDK_VERSION}`

/** 平台包:漏装了(npm 关掉了可选依赖)SDK 能加载、一开会话才报错。 */
export const cursorPlatformPackage = (platform: string = process.platform, arch: string = process.arch): string => `${CURSOR_SDK_PACKAGE}-${platform}-${arch}`

const versionOf = (root: string, pkg: string): string | null => {
  try {
    const v = (JSON.parse(readFileSync(join(root, 'node_modules', pkg, 'package.json'), 'utf8')) as { version?: unknown }).version
    return typeof v === 'string' ? v : null
  } catch {
    return null
  }
}

/** 只看盘,不起进程。加载不加载得了由装完那次 `check` 说了算。 */
export function detectCursorSdk(root: string, hint: string): EngineDetect {
  const path = join(root, 'node_modules', CURSOR_SDK_PACKAGE)
  const version = versionOf(root, CURSOR_SDK_PACKAGE)
  if (!version) return { state: 'missing', hint }
  const platform = cursorPlatformPackage()
  if (!versionOf(root, platform)) return { state: 'broken', path, error: `缺这台机器用的那一半(${platform}),重新安装一次。` }
  return { state: 'ok', path, version }
}

export const cursorSdkReady = (root: string): boolean => detectCursorSdk(root, '').state === 'ok'

export type CursorHostCommand = 'serve' | 'login' | 'status' | 'check'

/** 宿主的 argv 尾巴(前面由调用方接上 node 和脚本路径)。 */
export const cursorHostArgs = (cmd: CursorHostCommand, root: string): string[] => [cmd, '--sdk', root]

/** `cursor-host status` 的输出 → 登录状态。前面可能混进别的行,取最后一行 JSON。 */
export function parseCursorLogin(stdout: string): EngineLogin {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .at(-1)
  let v: { status?: unknown; email?: unknown } | null
  try {
    v = line ? (JSON.parse(line) as { status?: unknown; email?: unknown }) : null
  } catch {
    v = null
  }
  if (v?.status === 'logged-out') return { state: 'out' }
  if (v?.status === 'logged-in') return { state: 'in', via: typeof v.email === 'string' && v.email ? `Grok Build 账号 ${v.email}` : 'Grok Build 账号', subscription: true }
  const seen = stdout.trim()
  return { state: 'unknown', error: seen ? `认不出登录状态:${seen.slice(0, 200)}` : '没有问到登录状态' }
}

export const CURSOR_PROJECT_CONFIG_NOTICE =
  '这个项目自带 Grok Build 配置(里面有会自动执行的 hook 或 MCP),Selena 没有读它,免得打开一个仓库就跑起里面的命令。项目规则(.cursor/rules)也因此一起没带上;AGENTS.md 里要紧的话可以直接在对话里说。'

/** 这个目录的 Cursor 配置读哪几处。 */
export function cursorSettings(cwd: string, home?: string): { sources: CursorSettingSource[]; notice?: string } {
  return hasRunnableConfig(cwd, home) ? { sources: ['user'], notice: CURSOR_PROJECT_CONFIG_NOTICE } : { sources: ['user', 'project'] }
}

/** cwd 往上到 git 根(没有就到文件系统根),有没有会执行命令的配置。家目录那份是用户自己的,不算。 */
function hasRunnableConfig(cwd: string, home: string | undefined): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir !== home) {
      if (['hooks.json', 'mcp.json'].some((f) => existsSync(join(dir, '.cursor', f)))) return true
      if (['settings.json', 'settings.local.json'].some((f) => claudeHooksIn(join(dir, '.claude', f)))) return true
    }
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return false
  }
}

/** SDK 也认 Claude Code 的 hook。读不懂的当成有。 */
function claudeHooksIn(file: string): boolean {
  if (!existsSync(file)) return false
  try {
    const h = (JSON.parse(readFileSync(file, 'utf8')) as { hooks?: unknown } | null)?.hooks
    return !!h && typeof h === 'object' && Object.keys(h).length > 0
  } catch {
    return true
  }
}
