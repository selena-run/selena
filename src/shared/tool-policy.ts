// 工具集白名单 —— 设计文档 §3.P3(第 8 项)。
//
// 对应 SDK `Options` 的三个独立字段(sdk.d.ts:1367 起):`tools`/`disallowedTools`/
// `toolAliases`。三者语义互不依赖,分别见各字段的注释。这份类型是"驱动边界干净"的那一层
// (main/harness/driver.ts 头部的纪律)——不是 SDK 形状(只有 string[] / Record<string,string>),
// 主机/远程两条 driver 和渲染层三处共用同一份 coerce,读盘/过 wire 都用它兜底。

export interface ToolPolicy {
  /** 缺席 = 用 SDK 默认(claude_code 预设);非空 = 只有这些工具进模型上下文。 */
  tools?: string[]
  /** 缺席/空 = 不额外拉黑;非空 = 这些工具整个从模型上下文移除。 */
  disallowedTools?: string[]
  /** 缺席/空 = 不重定向;非空 = 模型喊某个内建工具名时按这张表改路由。 */
  toolAliases?: Record<string, string>
}

function strList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  const list = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim())
  return list.length > 0 ? list : undefined
}

function strMap(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' && k.trim() && val.trim()) out[k.trim()] = val.trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** wire/磁盘都可能是坏形状(旧版本/手改文件)——一律 coerce,坏值降级为「不设置」,绝不抛。 */
export function coerceToolPolicy(raw: unknown): ToolPolicy {
  if (!raw || typeof raw !== 'object') return {}
  const o = raw as Record<string, unknown>
  return { tools: strList(o['tools']), disallowedTools: strList(o['disallowedTools']), toolAliases: strMap(o['toolAliases']) }
}
