// 引擎 CLI 自己的登录(多引擎方案 §4.7):问状态、在应用内终端里跑登录命令。零 electron,终端由调用方给。
// 凭据归 CLI 自己管:Selena 不读、不写它的登录文件。
import { shQuote } from './tree-migrate'
import type { CoreTerminalRequest } from './core-terminal'
import type { PluginTerminalResult } from './plugins/terminal'
import type { EngineLogin, EngineLoginRun } from '../shared/engine-detect'

export interface EngineLoginSource {
  status: () => Promise<EngineLogin>
  command: () => string[] | null
  onLoggedIn: () => void
}

/** 跑完之后给人看的一句。成没成只看重新问到的状态:人可能在浏览器里授权完就把终端关了。 */
export function describeEngineLogin(after: EngineLogin, term: PluginTerminalResult): string {
  if (after.state === 'in') return after.subscription ? '登录好了。' : `现在登着的是 ${after.via},不是订阅。`
  if (after.state === 'no-cli') return after.hint
  if (after.state === 'unknown') return `登录终端结束了,但没问出登录状态:${after.error}`
  if (term.reason === 'closed') return '终端关掉了,还没登录上。'
  if (term.reason === 'failed') return '登录终端没能起来。'
  return `还没登录上(命令退出码 ${term.code}),可以再试一次。`
}

/** argv 拼成本机 shell 的一行。 */
const localLine = (argv: string[]): string => argv.map(shQuote).join(' ')

/** `line` 把 argv 变成终端里跑的那一行;登录在别的机器上时由调用方包成 ssh(harness/remote-engine.ts)。 */
export async function runEngineLogin(
  src: EngineLoginSource,
  label: string,
  open: (req: CoreTerminalRequest) => Promise<PluginTerminalResult>,
  line: (argv: string[]) => string = localLine
): Promise<EngineLoginRun> {
  const before = await src.status()
  const argv = src.command()
  if (!argv) {
    // 状态没问出来(节点没连着之类)时也拿不到命令,这时说「没找到」是错的。
    const why = before.state === 'no-cli' ? before.hint : before.state === 'unknown' ? before.error : `没找到 ${label} 命令行。`
    return { message: why, login: before }
  }
  let term: PluginTerminalResult
  try {
    term = await open({ title: `登录 ${label}`, command: line(argv) })
  } catch (e) {
    return { message: `登录终端没打开:${(e instanceof Error ? e.message : String(e)).replace(/^terminal\.open:/, '')}`, login: before }
  }
  const login = await src.status()
  if (before.state !== 'in' && login.state === 'in') src.onLoggedIn()
  return { message: describeEngineLogin(login, term), login }
}
