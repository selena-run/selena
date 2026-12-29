// Selena 自有工具的元数据:按域各自一个文件,这里只把各域拼起来。
//
// **新增工具 = 在它那个域的 meta 文件里登记一行**(class / label / effect)。butler-tools/index.test.ts
// 两头核:注册了却没登记的、登记了却没注册的,都点名报出来。
// 漏登记不会错放:秘书侧按写处理(「只看不动」档拒),权限卡标题退化成英文工具名、说明改成
// "还没写说明,看技术细节" —— 不会替它编一句。
// 权限卡的 allowKey / persistRule 用的是工具名本身,改 label / effect 不会让用户「始终允许」过的条目失效;
// 改 class 会(秘书侧的放行范围跟着变)—— 改之前看一眼 butler-permissions.test.ts。
//
// ⚠️ 叶子模块(同 ./types)。

import { INBOX_TOOL_META } from './inbox'
import { MEMORY_TOOL_META } from './memory'
import { MISC_TOOL_META, SECRET_TOOL_META } from './misc'
import { RULES_TOOL_META } from './rules'
import { TASKS_TOOL_META } from './tasks'
import type { SelenaToolMeta, SelenaToolMetaTable } from './types'

export type { SelenaToolMeta } from './types'

const ALL: SelenaToolMetaTable = {
  ...INBOX_TOOL_META,
  ...TASKS_TOOL_META,
  ...MEMORY_TOOL_META,
  ...RULES_TOOL_META,
  ...MISC_TOOL_META,
  ...SECRET_TOOL_META
}

/** `mcp__selena__<tool>` 的 `<tool>` → 它的元数据;没登记 = undefined。 */
export function selenaToolMeta(tool: string): SelenaToolMeta | undefined {
  return Object.prototype.hasOwnProperty.call(ALL, tool) ? ALL[tool] : undefined
}

/** 测试用:登记了的全部工具名。 */
export function selenaToolNames(): string[] {
  return Object.keys(ALL)
}
