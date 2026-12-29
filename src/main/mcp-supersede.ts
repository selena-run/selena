// 「这几台 Claude Code 的 MCP 服务器被我的工具取代了」—— 插件的 `tools.supersede` 登记在这里,
// 「从 Claude Code 同步」按钮(mcp.ts 的 syncClaudeCodeServers)导入时按它跳过。
//
// 只管**导入**:已经在 mcp.json 里的不动(那是用户自己留下 / 开着的,替他关掉就是越权)。
// 匹配按服务器名的**子串、不分大小写**,不收正则 —— 名字是用户随手起的(`im-mcp` / `chat`),
// 写成子串够用,也没有插件塞一条灾难性回溯正则进主进程的口子。

/** 一个插件最多登记几条名字、每条多长。 */
export const SUPERSEDE_NAMES_MAX = 20
export const SUPERSEDE_NAME_MIN = 3
export const SUPERSEDE_NAME_MAX = 40
export const SUPERSEDE_REASON_MAX = 120

interface Entry {
  /** 给用户看的取代方(插件清单里的名字)。 */
  by: string
  /** 小写子串。 */
  names: string[]
  /** 为什么跳过(给用户看的一句话)。 */
  reason: string
}

const table = new Map<string, Entry>()

/** 整份替换这个 owner 登记的名字;`names` 空 = 撤掉。 */
export function setSupersededServers(owner: string, by: string, names: readonly string[], reason: string): void {
  const clean = [...new Set(names.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= SUPERSEDE_NAME_MIN && n.length <= SUPERSEDE_NAME_MAX))].slice(
    0,
    SUPERSEDE_NAMES_MAX
  )
  if (!clean.length) {
    table.delete(owner)
    return
  }
  table.set(owner, { by, names: clean, reason: reason.trim().slice(0, SUPERSEDE_REASON_MAX) })
}

/** 这台服务器(Claude Code 里的名字)被谁取代了;没人认领回 null。多个插件都认领时取先登记的。 */
export function supersederOf(serverName: string): { by: string; reason: string } | null {
  const key = serverName.toLowerCase()
  for (const e of table.values()) if (e.names.some((n) => key.includes(n))) return { by: e.by, reason: e.reason }
  return null
}

export function resetSupersedeForTest(): void {
  table.clear()
}
