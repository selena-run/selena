// VM 里 Claude 的登录变了之后,让**下一段**会话就用上新的 —— 不用重启节点。NODE ONLY(零 electron)。
//
// 起节点的那条命令(colima-ssh.ts 的 buildRemoteNodeCommand)按当时盘上有什么决定带不带
// `CLAUDE_CODE_OAUTH_TOKEN`,而节点进程要活很久:人后来在那台机器上登录了,进程环境里还是旧的那把。
// 重启节点能解决,代价是那台机器上别的引擎(Codex)正在跑的会话全断。所以开会话前按同一条规则重看一眼盘。
//
// 规则和那条命令必须一致:`.credentials.json` 有内容就不带令牌(CLI 自己读文件,还会自动续期),
// 只有它不在、而 `setup-token` 留下的 `.oauth-token` 在时才带。两样都没有就不动进程环境。

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const KEY = 'CLAUDE_CODE_OAUTH_TOKEN'

const hasContent = (file: string): boolean => {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}

/** 按盘上现在的登录改 `env`(默认就是节点进程自己的)。已经开着的会话不受影响 —— 它们的环境在起的那一刻就定了。 */
export function refreshClaudeLoginEnv(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): void {
  if (hasContent(join(home, '.claude', '.credentials.json'))) {
    delete env[KEY]
    return
  }
  let token = ''
  try {
    token = readFileSync(join(home, '.claude', '.oauth-token'), 'utf8').trim()
  } catch {
    // 没有这份文件:保持原样
  }
  if (token) env[KEY] = token
}
