// ─────────────────────────────────────────────────────────────────────────────
// 秘书的「进程内 MCP 工具层」—— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 用 SDK 的 createSdkMcpServer/tool 把 Selena 的一小撮基础能力薄薄包一层,交给 agent 调用。
// 关键:这是「进程内」server(type:'sdk',带实例),跑在主进程里 —— 没有独立进程、没有
// stdio/http 传输、不写 ~/.claude.json、密钥不出主进程。工具体内直接调用 Selena 的原生函数
// (butler.ts / transcript.ts),所以"UI 走 IPC、agent 走 MCP 工具"共享同一个事实源。
//
// 服务器 key 固定为 `selena`,于是工具名是 `mcp__selena__<tool>`;权限管线里 getMcpServerMeta
// ('selena') 把它标成 'builtin' 档 —— 都是对 Selena 自己数据的、可逆的本地操作:normal 危险
// 度 + 带 allowKey(可"始终允许"),写操作仍会过一次 canUseTool 确认(见 permission.ts)。
//
// ⚠️ **新增工具后必须在 meta/<域>.ts 登记一行**:`class`(read / write)、权限卡上的 `label` 和 `effect`。
// 秘书的「只看不动」档按工具粒度判定(BUTLER-BACKLOG G0),漏登记的按写算 —— 读工具会在那档下变成
// 一张红色失败卡。哪些归读、为什么(`reconnect_tools` 改了工具表却归读…)
// 写在各自那一行上。
//
// 刻意**没有** clear_tasks / dismiss_inbox_item:秘书这条路上的每个动作都要可逆(打勾能改回、
// 时间能再改),而"忽略一条候选"会连同 30 天去重记忆一起把它抹掉、没有反向操作,所以裁掉留给
// 用户在抽屉里点。这是语义边界不是安全边界——全权档下她本来就能用 Bash/Write 动 sidecar
// (BUTLER-BACKLOG G1)。同理 `forget` 只**归档**记忆而不删除,`save_skill` 只写**草稿**等用户
// 点头 —— 都是同一条纪律。
//
// `delete_task`(2026-09-29 补)看着像破了这条纪律,其实没有:待办的手动删除本身已经从硬删除
// 改成了软删除(见 main/tasks.ts 的 `removeTask` 注释),删的这一下只是打个 `deletedAt` 进
// 回收站,可以恢复、工时原样留着——和"打勾能改回"是同一种可逆。真正不可逆的"彻底删除/清空
// 回收站"没有配 MCP 工具,只留在界面上让用户自己点。
//
// ── P2-1(2026-09-05):按域拆文件 ──────────────────────────────────────
//
// 原来 1823 行单文件、单函数(createButlerToolsServer)1292 行装 40 个工具,而且这个文件反向
// import 了集成模块 / episodic.ts 这几个业务模块 —— 这几个模块本身又要用
// mcp.ts/agent.ts/harness/* 里的基础设施符号,拼出一条 10 个文件的循环依赖(见
// main/import-cycles.test.ts 里已删掉的那条 ALLOWED_CYCLES 记录)。
//
// ⚠️ 拆文件本身**没有**打破那条环 —— 真正的两处修法是:
//   ① 集成模块反向 import mcp.ts 只为了 `ccServerEnv` 一个函数,已挪进零依赖的叶子模块;
//   ② session-repo.ts 反向 import harness/remote-fs.ts 只为了 `RemoteFsFailure` 一个类型,
//      已挪进 `main/harness-fs.ts`。
//   这两处不涉及 butler-tools 的任何一行,单独就能让环消失(已用 import-cycles.test.ts 验证过:
//   只做这两处,整条 10 文件的环就从"有"变"没有")。按域拆这个文件是**另一件事** ——
//   1823 行单文件、40 个工具挤在一个函数里,单纯是可维护性问题,拆完之后各域文件只 import
//   自己领域的模块,不再反向搭上 episodic,是件好事,但不是环消失的原因。
//
// 域文件划分:
//   inbox.ts    propose_to_inbox / list_inbox / accept_inbox_item
//   tasks.ts    add_task / list_tasks / current_task / complete_task / reschedule_task /
//               set_task_state / clock_in / clock_out
//   memory.ts   remember / recall / forget / search_history(唯一用到 ctx.projectId 的域)
//   rules.ts    watch_for / list_watches / stop_watch
//   misc.ts     push_notice / list_recent_sessions / save_skill / reconnect_tools
//   shared.ts   真正跨域共用的两样:text()、lastScanLine()
// 8 个域文件 + shared.ts + 这个 index.ts = 10 个文件,拆分那一刻 40 个工具总数不变
// (此后 misc.ts 加过 reconnect_tools,tasks.ts 加过 delete_task / reassign_clock_entries /
//  add_time_entry,见各自上面那段注释)。
//
// ⚠️ 8 个域文件清一色导出**工厂函数**(`xTools()`),不是静态数组 —— 一开始只有 memory.ts
// 因为要闭包 `ctx.projectId` 才写成工厂函数,其余 7 个最初写的是 `export const xTools = [...]`。
// 这条路走不通:数组字面量在**模块顶层**求值,意味着 `tool(...)` 在 import 这个文件的那一刻就
// 全部真的调用了一遍(哪怕只是`import type`之外的任何一次 import,例如别的单测经 mcp.ts 间接
// 拉到这条链路)—— tasks.ts 的工具说明里有一处模板串引用了 `../tasks` 的 `MAX_BACKDATE_MINUTES`,
// 于是任何一个**没在自己的 vi.mock('./tasks', …) 里把这个常量也桩出来**的测试文件,只要它的
// 依赖图会碰到 butler-tools/index.ts,就会在 import 阶段崩掉(实测炸穿了 `phone-ops.test.ts` ——
// 一个跟秘书工具毫不相干的文件)。原来的单文件设计里,全部 40 个 `tool()` 调用都在
// `createButlerToolsServer()` 函数体内,只有真正调用这个函数(每个会话建立时)才会执行 ——
// 现在把它们包一层 `xTools()` 工厂函数,就是把这份"只在真正需要时才求值"的语义原样保留下来。



import { createSdkMcpServer, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { inboxTools } from './inbox'
import { tasksTools } from './tasks'
import { memoryTools } from './memory'
import { rulesTools } from './rules'
import { miscTools } from './misc'
import { secretTools, type SecretToolsCtx } from './secrets'

/**
 * Build the in-process `selena` MCP server. Called **per session** from buildMcpServers().
 *
 * `ctx.projectId` 是**这个会话自己的**项目(主对话传,秘书不传)。`remember(scope:'project')`
 * 靠它决定记到哪个项目下 —— 刻意不在工具体里读 `currentProjectId()`:那是"屏幕上那个项目",
 * 后台项目的会话照样能调工具,记忆就会落错(多项目那轮立的规矩:项目是请求参数)。
 *
 * `ctx.secrets` 是这个会话的密钥保险箱入口(secrets.ts),同理是请求参数而不是全局。
 */
export interface ButlerToolsCtx {
  projectId?: string
  /** 哪段对话(标签 id)。插件的工具要知道是谁在调它。 */
  session?: string
  secrets?: SecretToolsCtx
  /**
   * 外部集成(integrations/)的写工具挂不挂。**只有主对话传 true**:主对话有权限卡,写工具每次
   * 弹卡;秘书和能力面板那几处不传 —— 只挂作者标了 butler 的(调用时还要过她的档位),漏传的代价是
   * 少几个工具,不是多一条不问人的写路。
   */
  integrationWrites?: boolean
}

export function createButlerToolsServer(ctx: ButlerToolsCtx = {}): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({
    name: 'selena',
    version: '0.0.1',
    tools: [
      ...inboxTools(),
      ...tasksTools(),
      ...memoryTools(ctx),
      ...rulesTools(),
      ...miscTools(),
      // request_secret 只给带了 `secrets` 的会话(主对话);秘书不传,就没有这个工具。
      ...(ctx.secrets ? secretTools(ctx.secrets) : [])
    ]
  })
}
