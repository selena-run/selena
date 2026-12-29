// ─────────────────────────────────────────────────────────────────────────────
// host-exec-tool —— 执行节点里的**第一个** in-process MCP server:`run_on_host`。
// 只跑在 VM 里(会被打进 `dist/harness-node/selena-harness-node.cjs`),不进 electron 主进程。
// ─────────────────────────────────────────────────────────────────────────────
//
// 在这之前,这个节点**一个 MCP server 都没挂**(permission-core 的 STRICT_GATE 那段注释就是这么
// 写的:"the colima VM node, which has no MCP tools at all")。这是第一个,所以下面两处配套不能漏:
//
//  1. **信任档**:tier-3 的 PreToolUse hook 对 `mcp__*` 一律按 gate 判档,而 STRICT_GATE 把**所有**
//     server 判成 `ops` ⇒ 没开运维模式就直接 deny。也就是说不给这个 server 一个档位,它连
//     canUseTool 都到不了 —— 症状是她调一次、拿到一句"运维类操作默认关闭",然后完全摸不着头脑。
//     见本文件 `HOST_EXEC_GATE`。
//  2. **canUseTool 快放**:真正的权限卡在**控制面**弹(那儿才知道验证镜像的全路径,而 §6.3 要求
//     卡上必须有 cwd)。节点这侧再弹一次 = 同一件事问两遍,第二遍还说不清在哪跑。
//
// ⚠️ 这个工具**只在 `handlers.requestHostExec` 存在时注册**(= 控制面在 create 时说这段会话开了
//    通道)。关着时她**根本看不到这个工具**,也就不会一直试、一直失败(方案 §5.1)。

import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import {
  coerceHostExecResult,
  hostExecBlocks,
  HOST_ARTIFACT_MAX_GLOBS,
  HOST_EXEC_MCP_SERVER,
  HOST_EXEC_MCP_TOOL,
  MAX_HOST_EXEC_COMMAND_LEN,
  type HostExecRequest,
  type HostExecResult
} from '../../../shared/host-exec'
import {
  HOST_ARTIFACT_GLOB_MAX_LEN,
  HOST_CHECK_TOOL_DESC,
  HOST_EXEC_HANDLE_MAX,
  HOST_EXEC_PARAM_DESC,
  HOST_EXEC_TOOL_DESC,
  HOST_EXEC_WHY_MAX,
  HOST_STOP_TOOL_DESC
} from '../../../shared/host-exec-contract'
import type { McpGate } from '../../permission-core'
import type { SessionHandlers } from '../driver'

/** MCP server 名。工具全名 = `mcp__selena_host__run_on_host`(`parseMcpToolName` 按 `__` 切)。
 *  真相在 `shared/host-exec.ts` —— 渲染层也要这两个字符串(拿它认时间线上那张卡),而这个
 *  文件 import 了 SDK + zod,前端引不进来。 */
export const HOST_EXEC_SERVER = HOST_EXEC_MCP_SERVER

/** 工具全名。canUseTool 的快放判据、以及探针里断言用的就是这一个字符串。 */
export const HOST_EXEC_TOOL = HOST_EXEC_MCP_TOOL

/** 查后台那一路。和上面同一个 server ⇒ 同一档信任、同样在 canUseTool 快放。 */
export const HOST_CHECK_TOOL = `mcp__${HOST_EXEC_SERVER}__check_host_run`
/** 掐掉后台那一路。 */
export const HOST_STOP_TOOL = `mcp__${HOST_EXEC_SERVER}__stop_host_run`

/**
 * 节点侧的 MCP 信任门。**只认我们自己这一个 server,其余一律回 null**(= 落回 STRICT_GATE 的
 * fail-closed 语义:未知 server → 最严的 ops 档 → 没开运维模式就 deny)。
 *
 * 档位给 `'office'` 而不是 `'readonly'`:`readonly` 的含义是"这一档可以静默放过",而这个工具
 * 显然不是只读的 —— 用它会让一句"其实要确认"的策略在代码里读起来像"不用确认"。`'office'` 的
 * 语义正好是"要人确认、且这条确认在 auto/bypass 模式下也不能被跳过",那正是我们要的。
 *
 * 它在 hook 里变成一次 `ask` ⇒ SDK 转 canUseTool ⇒ 我们在那儿**快放** ⇒ 真正的卡在控制面弹。
 * 也就是说这一档不是第二道人工闸,而是「别在这一层就把它 deny 掉、把决定权交回去」。
 *
 * `opsModeEnabled` 恒 false:VM 读不到 mac 上的运维模式设置,而这个 gate 只服务上面那一个 server,
 * 它不需要运维档。
 */
export const HOST_EXEC_GATE: McpGate = {
  serverMeta: (server) => (server === HOST_EXEC_SERVER ? { name: '宿主执行通道', trustTier: 'office' } : null),
  opsModeEnabled: () => false
}


/**
 * 结果 → MCP 的 content 数组。**这个文件里关于"怎么给模型看"的全部内容就是下面这个 map**。
 *
 * 真正的构块在 `shared/host-exec.ts` 的 {@link hostExecBlocks}(引擎无关)。这里只做一件事:
 * 把中立的 `kind` 翻成 MCP 的 `type`。第二个引擎接进来时,它写的也是这么一段 map ——
 * 采集、协议、措辞一个都不用重写。理由见那边的节头注。
 *
 * `images: true`(默认):Claude Code 这条路吃内联图。查 SDK 类型的结论是**只有 `text` 和
 * `image` 两种块**真的进得了模型眼睛(`SDKMcpResourceLink` 存在,但 CLI 把它 render 成给宿主
 * 看的文本),正好和 `HostExecBlock` 的两档一一对上,所以这个 map 是全射的。
 *
 * ★ 导出**只为了能被测**(同 `hostExecRequestFromArgs` 那条):它被 tool handler 调用,而
 *   handler 藏在 `createSdkMcpServer` 的结构里,要碰它就得起一趟 MCP 协议往返。
 */
export function resultContent(r: HostExecResult): ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] {
  return hostExecBlocks(r).map((b) =>
    b.kind === 'text' ? { type: 'text' as const, text: b.text } : { type: 'image' as const, data: b.data, mimeType: b.mimeType }
  )
}

/**
 * zod 校验完的工具参数 → 一条 `HostExecRequest`。
 *
 * ★ 抽成导出的纯函数**只为了能被测**:这一层原来是 tool handler 里的一个内联对象字面量,
 *   而 tool handler 藏在 `createSdkMcpServer` 的结构里,单测拿不到它(要拿就得起一个 MCP
 *   协议的往返)。变异测试把这个盲区钉出来了 —— 把 `sync` 那行删掉,全仓测试一条都不红,
 *   而症状是 agent 填了参数等于没填:她以为跳过了同步,实际照旧全量 rsync + `--delete`,
 *   上一趟的结果文件被清掉。`background` 那行同理,一起钉在这儿。
 *   (同一个手法上一轮已经用过一次:`scriptShellArgs` / `procSpawnOptions`。)
 *
 * 只带**明确要了的**字段:`refresh` 是缺席的含义,把它显式塞进 wire 只是多一个字段、
 * 多一处可以漂的地方。控制面那边照样会 coerce 一次。
 */
export function hostExecRequestFromArgs(args: {
  command: string
  why?: string | undefined
  background?: boolean | undefined
  sync?: 'refresh' | 'reuse' | undefined
  artifacts?: string[] | undefined
}): HostExecRequest {
  return {
    command: args.command,
    ...(args.why ? { why: args.why } : {}),
    ...(args.background === true ? { background: true } : {}),
    ...(args.sync === 'reuse' ? { sync: 'reuse' as const } : {}),
    ...(args.artifacts?.length ? { artifacts: args.artifacts } : {})
  }
}

/**
 * 建这个 server。**调用方负责判断该不该建** —— 只在 `handlers.requestHostExec` 存在时调。
 *
 * @param requestHostExec 非空的那个 handler(serve.ts 在 `config.hostExec === true` 时才挂上)。
 */
export function createHostExecMcpServer(
  requestHostExec: NonNullable<SessionHandlers['requestHostExec']>,
  signal: AbortSignal,
  /**
   * 查/停后台那一路。**可选**:老控制面(还没有这条能力)连过来时它是缺席的,那时这两个
   * 工具干脆不注册 —— 注册一个"调了必报错"的工具比没有更糟,她会一直试。
   */
  requestHostRunCtl?: SessionHandlers['requestHostRunCtl']
): McpSdkServerConfigWithInstance {
  const ctlTools = requestHostRunCtl
    ? [
        tool(
          'check_host_run',
HOST_CHECK_TOOL_DESC,
          { handle: z.string().min(1).max(HOST_EXEC_HANDLE_MAX).describe(HOST_EXEC_PARAM_DESC.handle) },
          async (args) => {
            const r = coerceHostExecResult(await requestHostRunCtl('check', args.handle, signal))
            return { content: resultContent(r), ...(r.ok ? {} : { isError: true }) }
          }
        ),
        tool(
          'stop_host_run',
HOST_STOP_TOOL_DESC,
          { handle: z.string().min(1).max(HOST_EXEC_HANDLE_MAX).describe(HOST_EXEC_PARAM_DESC.handle) },
          async (args) => {
            const r = coerceHostExecResult(await requestHostRunCtl('stop', args.handle, signal))
            return { content: resultContent(r), ...(r.ok ? {} : { isError: true }) }
          }
        )
      ]
    : []
  return createSdkMcpServer({
    name: HOST_EXEC_SERVER,
    version: '1.0.0',
    tools: [
      tool(
        'run_on_host',
        HOST_EXEC_TOOL_DESC,
        {
          command: z.string().min(1).max(MAX_HOST_EXEC_COMMAND_LEN).describe(HOST_EXEC_PARAM_DESC.command),
          why: z.string().max(HOST_EXEC_WHY_MAX).optional().describe(HOST_EXEC_PARAM_DESC.why),
          background: z.boolean().optional().describe(HOST_EXEC_PARAM_DESC.background),
          sync: z.enum(['refresh', 'reuse']).optional().describe(HOST_EXEC_PARAM_DESC.sync),
          artifacts: z
            .array(z.string().min(1).max(HOST_ARTIFACT_GLOB_MAX_LEN))
            .max(HOST_ARTIFACT_MAX_GLOBS)
            .optional()
            .describe(HOST_EXEC_PARAM_DESC.artifacts)
        },
        async (args) => {
          // 这里**不做任何判断**:所有的闸(能力位 / 红线 / 镜像路径 / 权限卡)都在控制面。
          // 节点是被 agent 直接驱动的一侧,它判什么都不算数 —— 在这儿加一道只会给人"已经拦过了"
          // 的错觉,而真正能被绕开的恰恰是这一道。
          const raw = await requestHostExec(hostExecRequestFromArgs(args), signal)
          // coerce 一遍:这条结果是**从控制面经 wire 回来的**,和其它入站消息同等对待
          // (fail-closed 到 spawn-failed,绝不编出 ok:true)。
          const r = coerceHostExecResult(raw)
          return {
            content: resultContent(r),
            // 失败时标 isError,让她知道这一步没过 —— 而不是从一段文字里去猜。
            ...(r.ok ? {} : { isError: true })
          }
        }
      ),
      ...ctlTools
    ]
  })
}
