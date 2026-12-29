// 节点给「不是自己人」的进程用的环境:外部引擎(和它起的 shell、MCP 上游)、npm 和它跑的安装脚本。NODE ONLY。

/** 节点进程自己的凭据,那些进程看不得。 */
const PRIVATE_ENV = /^(ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|SELENA_NODE_)/

export function engineEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !PRIVATE_ENV.test(k)))
}
