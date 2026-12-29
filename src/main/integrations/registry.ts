// 外部集成的注册表 —— mcp.ts、权限、关注抽屉、IPC 只认这里的接口,不认具体哪一家。
// (外部集成插槽的设计,§8.3)
//
// 一家集成 = 一个插件,plugins/bridge.ts 替它造一个 Integration 代理登记进来。插件停了 = 摘掉
// 那一个代理:会话里的工具、权限分类、待办上的角标和那一节、设置页、图层、提醒全部跟着消失,
// 待办本身一个字段都不受影响(关联表在插件自己的数据目录里)。

import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import type {
  IntegActionRequest,
  IntegActionResult,
  IntegBadge,
  IntegBulkAction,
  IntegDialog,
  IntegLayer,
  IntegPrompt,
  IntegSection,
  IntegSettingsPage,
  IntegrationInfo
} from '../../shared/integrations'
import type { AttentionItem } from '../../shared/butler'

export interface IntegrationCtx {
  /** 秘书会话(没有确认界面):写工具只挂作者点名给她的(butlerWrite),其余只能起草。 */
  butler?: boolean
  /** 哪段对话(标签 id)和它的项目。秘书和能力探测没有。 */
  session?: string
  projectId?: string
}

export interface Integration {
  id: string
  name: string
  glyph: string
  alias?: string
  /** 设置页落点(自己占一页 / 搜索条目)。见 shared/integrations.ts 的 IntegSettingsPage。 */
  page?: IntegSettingsPage
  /** 连上了没有(没连上时会话里不挂工具,待办上不显示)。 */
  connected(): boolean
  layerOn(): boolean
  /** 进程内 MCP server。key = mcpKey,工具名 `mcp__<mcpKey>__<tool>`。 */
  mcpKey: string
  mcpServer(ctx: IntegrationCtx): McpSdkServerConfigWithInstance
  /** 按工具判读写。null = 不认识(按写处理)。 */
  toolClass(tool: string): 'read' | 'write' | 'local' | null
  /**
   * 这个**写**工具作者有没有点名开放给秘书(插件工具的 `butler: true`)。没实现 / false = 写工具秘书在任何档都拒。
   * 点了名的也只在「全权」「只用自己的工具」两档放行(butler-permissions)。
   */
  butlerWrite?(tool: string): boolean
  /** 写工具的权限卡上写什么人话。拿不准就 null(卡上退回原始参数)。 */
  describeTool(tool: string, input: Record<string, unknown>): { title: string; summary: string } | null
  /**
   * 弹权限卡之前先调一次(可选)。插件跑在另一个进程里,`describeTool` 又是同步的 ——
   * 插件形态的集成在这里异步问一次插件,把结果缓存起来,随后的 `describeTool` 同步读缓存。
   */
  prepareDescribe?(tool: string, input: Record<string, unknown>): Promise<void>
  /** 不进设置左栏、也不进搜索(只有工具、没有界面的插件)。 */
  hidden?: boolean
  /** 有没有设置卡。有 = 设置左栏「插件」组里自己一页;没有 = 不占页(搜名字落到「插件管理」)。缺省按有。 */
  hasSettings?: boolean
  badges(): Record<string, IntegBadge[]>
  section(taskId: string): Promise<IntegSection | null>
  settings(): Promise<IntegDialog>
  layer(start: string, end: string): Promise<IntegLayer>
  bulkActions(): IntegBulkAction[]
  runAction(req: IntegActionRequest): Promise<IntegActionResult>
  /** 主进程启动后调一次(挂待办旁观者、起回读定时器)。host = 它往外说话的三条路。 */
  start(host: IntegrationHost): void
}

/** 集成往外说话只走这三条:提示条、「要重拉」、关注条目(整份替换)。由 integrations/index.ts 接到 IPC / 关注抽屉。 */
export interface IntegrationHost {
  prompt(p: IntegPrompt): void
  /** 自己这一家要重拉(角标 / 那一节 / 图层 / 设置卡)。 */
  changed(): void
  attention(items: AttentionItem[]): void
}

const ALL: Integration[] = []

/** 由 plugins/bridge.ts 在插件登记集成时调(这里不 import 它,免得成环)。 */
export function registerIntegration(i: Integration): void {
  if (!ALL.some((x) => x.id === i.id)) ALL.push(i)
}

/** 插件停了 / 宿主换代时摘掉。 */
export function unregisterIntegration(id: string): void {
  const k = ALL.findIndex((x) => x.id === id)
  if (k >= 0) ALL.splice(k, 1)
}

export function integrations(): readonly Integration[] {
  return ALL
}

export function getIntegration(id: string): Integration | undefined {
  return ALL.find((i) => i.id === id)
}

export function integrationByMcpKey(key: string): Integration | undefined {
  return ALL.find((i) => i.mcpKey === key)
}

export function integrationInfos(): IntegrationInfo[] {
  return ALL.filter((i) => !i.hidden).map((i) => ({
    id: i.id,
    name: i.name,
    glyph: i.glyph,
    ...(i.alias ? { alias: i.alias } : {}),
    ...(i.page ? { page: i.page } : {}),
    settings: i.hasSettings !== false,
    connected: i.connected(),
    layer: i.layerOn()
  }))
}

/** 给 buildMcpServers:每个已连接的集成一台进程内 server。 */
export function integrationMcpServers(ctx: IntegrationCtx): Record<string, McpSdkServerConfigWithInstance> {
  const out: Record<string, McpSdkServerConfigWithInstance> = {}
  for (const i of ALL) {
    if (!i.connected()) continue
    try {
      out[i.mcpKey] = i.mcpServer(ctx)
    } catch {
      /* 一家坏了不连累会话起不来 */
    }
  }
  return out
}

/** 权限层用:这个 server 是不是集成,是的话这个工具是读还是写。不是集成 → undefined。 */
export function integrationToolClass(serverKey: string, tool: string): 'read' | 'write' | 'local' | undefined {
  const i = integrationByMcpKey(serverKey)
  if (!i) return undefined
  return i.toolClass(tool) ?? 'write'
}

/** 权限层用:这个集成写工具是不是作者点名开放给秘书的。不是集成 / 没点名 → false。 */
export function integrationButlerWrite(serverKey: string, tool: string): boolean {
  return integrationByMcpKey(serverKey)?.butlerWrite?.(tool) === true
}

/**
 * 完整工具名(`mcp__<key>__<tool>`)是不是某家集成的写工具。给只拿得到工具名的放行点用
 * (狂飙模式那两处)。不认识的集成工具按写算 —— 和 integrationToolClass 同一个失败方向。
 */
export function isIntegrationWriteTool(fullName: string): boolean {
  if (!fullName.startsWith('mcp__')) return false
  for (const i of ALL) {
    const prefix = `mcp__${i.mcpKey}__`
    if (fullName.startsWith(prefix)) return (i.toolClass(fullName.slice(prefix.length)) ?? 'write') === 'write'
  }
  return false
}

/** 权限卡之前调:完整工具名是某家集成的,就让它先把文案备好(插件形态要走一趟 RPC)。不抛。 */
export async function prepareIntegrationDescribe(fullName: string, input: Record<string, unknown>): Promise<void> {
  if (!fullName.startsWith('mcp__')) return
  for (const i of ALL) {
    const prefix = `mcp__${i.mcpKey}__`
    if (!fullName.startsWith(prefix)) continue
    try {
      await i.prepareDescribe?.(fullName.slice(prefix.length), input)
    } catch {
      /* 备不好就退回原始参数 */
    }
    return
  }
}

export function integrationDescribeTool(serverKey: string, tool: string, input: Record<string, unknown>): { title: string; summary: string } | null {
  const i = integrationByMcpKey(serverKey)
  if (!i) return null
  try {
    return i.describeTool(tool, input)
  } catch {
    return null
  }
}

export function allBadges(): Record<string, IntegBadge[]> {
  const out: Record<string, IntegBadge[]> = {}
  for (const i of ALL) {
    if (!i.connected()) continue
    for (const [taskId, bs] of Object.entries(i.badges())) (out[taskId] ??= []).push(...bs)
  }
  return out
}

export async function sectionsFor(taskId: string): Promise<IntegSection[]> {
  const out: IntegSection[] = []
  for (const i of ALL) {
    if (!i.connected()) continue
    try {
      const s = await i.section(taskId)
      if (s) out.push(s)
    } catch {
      /* 读失败的那家由它自己在 section 里报;抛出来的就跳过 */
    }
  }
  return out
}

export async function runIntegrationAction(req: IntegActionRequest): Promise<IntegActionResult> {
  const i = getIntegration(req.integrationId)
  if (!i) return { kind: 'error', message: '这个集成已经不在了' }
  try {
    return await i.runAction(req)
  } catch (e) {
    return { kind: 'error', message: (e as Error).message || String(e) }
  }
}
