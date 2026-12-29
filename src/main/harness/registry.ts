// ─────────────────────────────────────────────────────────────────────────────
// HarnessRegistry —— 数据驱动的 harness 清单 + 运行时轴分发。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// §5.1 #6:**一台 harness = 一条数据记录**。加一台 harness = 往 `userData/harnesses.json` 里加一行
// (设置页干这事,见 harness-store.ts),而不是在代码里再写一个 `if (harnessId === 'xxx')`。
// 项目绑定、手机目标选择都 key 在这些记录上。
//
// §5.1 #1:运行时轴写进了类型(HarnessRuntime),本机按 `./engines.ts` 的 `ENGINE_MAIN` 表分发
// (R4,设计文档 §4.1);还没接上的引擎在那张表里显式抛
// 「还没接上」。将来照这条缝补 driver,不用回头改 agent.ts。

import { ENGINE_MAIN } from './engines'
import { disposeCodexEngine } from './codex-local'
import { disposeCursorEngine } from './cursor-local'
import type { HarnessDriver } from './driver'
import { connectRemoteHarness, type RemoteConnection } from './remote-connection'
import { EngineRefusedError, type RemoteBackend } from './remote-backend'
import { clearNodeCooldown, colimaBackend, resolveColimaTarget, stopAllColimaNodes } from './colima-node'
import { withColimaAutoStart } from './colima-autostart'
import { needsClaudeLogin } from './colima-provision'
import { nodeCaps } from './node/colima-manifest'
import { createHostExecRunner, createHostRunController, hostExecVerdict } from './host-exec'
import { listServers } from '../mcp'
import { announceHostSync, announceHostTerm, hostTermIo } from './host-term'
import { broadcast } from '../fanout'
// projects.ts 不 import 本文件(它只依赖 harness-store,理由见本文件下面那段注释),所以这条不成环。
import { listProjects } from '../projects'
import type { TreeMoveReport, TreeStat } from '../tree-migrate'
import { FILE_ROUTE_MARK } from '../harness-fs'
import type { NodeRpcRequest, NodeRpcResponse, RemoteRpcOpts } from '../harness-fs'
import { BUILTIN_LOCAL_HARNESS, harnessRecord, listHarnessRecords } from '../harness-store'
import { getAgentShell } from '../agent-shell'
import { ENGINES, engineLabel } from '../../shared/engines'
import {
  LOCAL_CLAUDE_HARNESS_ID,
  vmKeyOf,
  type Harness,
  type HarnessCaps,
  type HarnessDirListing,
  type HarnessRuntime
} from '../../shared/harness'
import type { Account } from '../../shared/account'
import type { ModelChoice } from '../../shared/agent'

// 引擎记录那张表**不在这个文件里** —— 它住在 `main/harness-store.ts`(`userData/harnesses.json`),
// 由设置页增删。本文件只做「一条记录 → 一个 driver」的分发,以及远程承载的生命周期。
//
// 分两个模块的理由和原来「表放 shared」是同一条:`projects.ts` 也要按 `location` 判「dir 是本机
// 路径还是执行节点上的路径」,它不该为此 import 本文件(会把 driver + SDK 链拉进模块图)。
// 而 harness-store 只依赖 `electron.app` + `store-file`,谁都能安全引。

/** 一种 harness 缓存一个 driver 实例(driver 无状态,会话状态在 AgentSession 里)。 */
const driverCache = new Map<string, HarnessDriver>()

/**
 * 活着的远程连接(harness id → 承载)。远程 driver 背后是一条真 ws + SSH 隧道 + VM 内节点,
 * 必须能在 app 退出 / 连接死亡时**主动拆除**;本地 driver 无此需求,故只有远程记这里。
 *
 * ws 是**每条引擎记录一条**,隧道和节点进程是**每台机器一份**(colima-node 按 vmKey 分桶)。所以
 * 这里顺手记下这条 ws 挂在哪台机器上:要不要停隧道,看的是那台机器上还有没有别的 ws。
 * 记建连接那一刻的,不临时去查记录 —— 收尾时记录可能已经被删掉,或者刚改到另一台机器上。
 */
const remoteConnections = new Map<string, { conn: RemoteConnection; vmKey: string | null }>()

/** 这台机器上一条 ws 都不剩了才停隧道。停了它,那台机器上**所有**引擎的会话都会断。 */
function stopTunnelIfIdle(vmKey: string | null): void {
  if (!vmKey) return
  for (const c of remoteConnections.values()) if (c.vmKey === vmKey) return
  // 今天只有 colima 一种后端,直接停它的隧道没有歧义;接第二种承载时,vmKey 的前缀就说得出该停哪种。
  colimaBackend.stop(vmKey)
}

/** 关掉这条记录自己的 ws(如果有)。 */
function closeConnection(id: string): void {
  const entry = remoteConnections.get(id)
  if (!entry) return
  remoteConnections.delete(id)
  try {
    entry.conn.close()
  } catch {
    // 尽力关
  }
}

/**
 * 列出所有 harness 记录(给 UI / 项目绑定用)。
 *
 * 返回**拷贝**:这些记录要过 IPC 到 renderer,而 store 里那批是它的内部对象。
 */
export function listHarnesses(): Harness[] {
  return listHarnessRecords().map((h) => ({ ...h }))
}

/** 按 id 取 harness 记录;没有就 undefined。 */
export function getHarness(id: string): Harness | undefined {
  return harnessRecord(id)
}

// colima 那台「连不上」里最常见的一档(VM 没在跑)不该只回一句「先手工启动它」——
// 见 colima-autostart.ts 文件头:包一层 connect(),自动 `colima start` 再重连一次。
// 包在这儿(而不是 colima-node.ts 内部)是为了不让 colima-node.ts ⇄ colima-provision.ts
// 成环,理由写在 colima-autostart.ts。
const colimaBackendWithAutoStart = withColimaAutoStart(colimaBackend)

/**
 * P3-5(见 设计文档):位置轴分发**选后端**的唯一口子——
 * 远程承载今天只有 colima 一种(`resolveColimaTarget` 对 `HarnessTransport` 的 `'ssh'` 分支
 * 显式拒着,理由写在那儿),所以这里恒返回包了自动启动的 `colimaBackend`;将来接第二种承载,
 * 改的只是这一个函数体(按 `harness.transport?.kind` 查一张 `kind → RemoteBackend` 的表),
 * 下面 8 处调用点一行都不用碰。
 */
function backendFor(_harness: Harness): RemoteBackend {
  return colimaBackendWithAutoStart
}

/**
 * 位置轴分发:远程 harness → 一条 ws 承载(RemoteHarnessClient),对调用方等价于本地 driver。
 *
 * buildDriver 必须**同步**返回 driver(driverForHarness 立刻缓存、调用方背靠背发 create/send),
 * 而起隧道/等 health 是**异步**的 —— 靠 connectRemoteHarness 的缓冲式 transport 化解:driver 同步拿,
 * `connect`(= ensureColimaNode:起 SSH 子进程 + 等节点 health)在后台落定后才真拨 ws,期间出站帧先攒着。
 *
 * onDead:连接彻底断(连不上 / ws error / 远端节点死)时驱逐**自己**的缓存 —— 下次派活
 * 走 driverForHarness 缓存未命中 → 重新 buildRemoteDriver → 重新 ensureColimaNode(惰性重连/重起隧道)。
 * 隧道只在这台机器上没有别的 ws 时才停:这条断了不代表同一台 VM 上另一个引擎的会话也断了。
 */
function buildRemoteDriver(harness: Harness): HarnessDriver {
  // 承载按 `harness.transport` 分:今天只有 colima 一种 kind(ssh kind 在 resolveColimaTarget
  // 里显式拒,理由写在那儿)。
  const vmKey = vmKeyOf(harness)
  /** 机器是好的,只是这条记录用不了(没登录 / 节点不会跑这个引擎)—— 收尾时不许动那条隧道。 */
  let refused = false
  const conn = connectRemoteHarness({
    harness,
    caps: remoteCaps(harness),
    harnessName: () => getHarness(harness.id)?.name,
    // runner 无条件建、开关由 caps 那一位现读(闸 ①):用户在设置里关掉时,**已经开着的会话
    // 必须立刻失效** —— 按开关决定"建不建 runner"的话,那次关闭要等重开会话才生效。
    hostExec: createHostExecRunner({
      target: () => resolveColimaTarget(harness),
      // 现读 store,不读上面那份 `caps` 快照 —— 同上。
      hostExecEnabled: () => getHarness(harness.id)?.hostExec === true,
      // **所有**项目的 dir 都进自检面,不筛"只要本机的":远程项目的 dir 是节点上的 POSIX 路径,
      // 理论上不会撞上 `~/workspace/*-verify`,但万一撞上,误报的代价是一次带清楚说明的拒绝,
      // 漏报的代价是 `rsync --delete` 清空一个真工作区。这个不对称决定了这里不筛。
      knownProjectDirs: () => listProjects().projects.map((p) => p.dir).filter((d): d is string => !!d),
      // 「本次运行始终允许」记在这个键上 —— 一台引擎一份(见 host-exec 的 `alwaysAllowed`)。
      harnessId: harness.id,
      // 名单裁决。判的是那段会话合好的名单(remote-client 随每次名单推送更新),所以人在设置里
      // 加/删那一条之后,下一次调用立刻改判,不用重开会话。命令全文也传进去,参数限定规则
      // (`run_on_host(npm run e2e*)`)才生效 —— 那比一条光秃秃的 `run_on_host` 窄得多。
      askPolicy: hostExecVerdict,
      // 设置→扩展「agent 命令用的 shell」。现读,同上:改了设置下一趟就生效。
      agentShell: () => getAgentShell()
    }),
    // 查/停后台那一路。同一个能力位现读 —— 关掉通道之后连"看一眼"都不该还通着。
    hostRunCtl: createHostRunController({ hostExecEnabled: () => getHarness(harness.id)?.hostExec === true }),
    // 输出落到**底部终端面板**,和本地项目跑命令是同一套东西(同一个 pty 表、同一个停止按钮、
    // 同一份退出后仍留着的输出)。没有窗口时 hostTermIo.start 回 false,runner 自己降级。
    hostTerm: hostTermIo,
    announceHostTab: announceHostTerm,
    // 同步那一步(pty 起来之前那段没有任何输出的黑洞)。和上面那条同一个 fanout。
    announceHostSync: announceHostSync,
    // 降级路径(没有窗口,人在手机上)的流式输出。走 fanout,手机那侧也收得到 —— 它和窗口
    // 在这条链上是平权的 peer。走 pty 时**不会**触发这条(输出已经在面板里了)。
    onHostExecOutput: (info) => broadcast('host-exec:output', info),
    connect: async () => {
      try {
        return await backendFor(harness).connect(harness, { claudeLogin: needsClaudeLogin(harness) })
      } catch (e) {
        refused = e instanceof EngineRefusedError
        throw e
      }
    },
    onDead: () => {
      remoteConnections.delete(harness.id)
      driverCache.delete(harness.id)
      // 死因可能不是子进程本身(如 ws error):没有别人在用就主动杀掉,保证下次干净重起。
      if (!refused) stopTunnelIfIdle(vmKey)
    }
  })
  remoteConnections.set(harness.id, { conn, vmKey })
  return conn.driver
}

/**
 * 一条远程记录的能力矩阵:**这个引擎**在节点上能干什么(静态表)+ 只有 mac 这边答得出的两格。
 *
 *  · 宿主执行开关:"我信不信任这一台到愿意让它往我桌面上打命令"是逐条的决定,不是这种节点的
 *    属性(见 `Harness.hostExec`)。
 *  · 能用几个 MCP:定义在 mac 的 `mcp.json` 里,开会话时整份过 wire,配了几个就挂得上几个。「运维」
 *    档的不算:节点上它的每次调用都直接拒(node-broker.ts 的 `nodeMcpGate`)。
 */
function remoteCaps(harness: Harness): HarnessCaps {
  return {
    ...nodeCaps(harness.runtime),
    hostExec: harness.hostExec === true,
    mcpUsable: listServers().filter((s) => s.trustTier !== 'ops').length
  }
}

/**
 * 运行时轴 + 位置轴分发:一条 harness 记录 → 一个 driver 实现。
 *
 * 这里是「哪些引擎/位置真的接上了」的**唯一真相**:
 *  · location:'remote'  —— 走 buildRemoteDriver(ws 承载 + SSH 隧道 + VM 内节点)。哪些引擎能上节点
 *    看描述表的 `ENGINES[r].remote`;配成远程的别的引擎是一条废记录(harness-store.createHarness
 *    已经拒,这里是盘上手改过的兜底),显式抛,不能当 Claude 跑。
 *  · 本机 —— 查 `ENGINE_MAIN[runtime]`。那是 `Record<HarnessRuntime, …>`,漏登记编译期就报错。
 */
function buildDriver(harness: Harness): HarnessDriver {
  if (harness.location === 'remote') {
    if (!ENGINES[harness.runtime].remote) throw new Error(remoteUnsupported(harness))
    return buildRemoteDriver(harness)
  }
  return ENGINE_MAIN[harness.runtime].buildLocal(harness)
}

/** 这个引擎还上不了执行节点时跟人说的那句。 */
function remoteUnsupported(harness: Harness): string {
  return `${engineLabel(harness.runtime)} 还不能在远程执行节点上跑,节点「${harness.name}」这条记录用不了。`
}

/**
 * 非 Claude 引擎:这一轮没点模型时用哪个(引擎描述表的 `defaultModel`)。远程也走这条 —— 它只读
 * 账号上配的模型,不碰本机的引擎进程,而账号是跟着会话配置过到那台机器上去的。
 * Claude 回 undefined:它有自己的回退(ipc-context 的 resolveModel、agent.ts 的 modelFor)。
 */
export function engineDefaultModel(harness: Harness): string | undefined {
  if (harness.runtime === 'claude-code') return undefined
  return ENGINE_MAIN[harness.runtime].defaultModel?.(harness)
}

/** 远程开会话前核一遍要送过去的账号;能用 → null(引擎描述表的 `accountProblem`,理由见那里)。 */
export function engineAccountProblem(runtime: HarnessRuntime, accountId: string): string | null {
  return ENGINE_MAIN[runtime].accountProblem?.(accountId) ?? null
}

/** 账号自己的模型目录(引擎描述表的 `accountModels`)。null = 没有,问引擎。 */
export function engineAccountModels(runtime: HarnessRuntime, account: Account): ModelChoice[] | null {
  return ENGINE_MAIN[runtime].accountModels?.(account) ?? null
}

/**
 * 取(或建并缓存)某个 harness 的 driver。控制面(ipc-context.makeSession)只走这一个口子拿 driver ——
 * 从此 runTurn 一路只认 `HarnessDriver`,再不直接 `createSession`(§5.1 #2)。
 *
 * 找不到记录时,`'local'` 特判回落到内建的默认记录(安全网:哪怕持久化里啥都没有,本机 Claude
 * 也永远能用);其它未知 id 才真的抛。
 */
export function driverForHarness(id: string): HarnessDriver {
  const cached = driverCache.get(id)
  if (cached) return cached
  const harness = getHarness(id) ?? (id === LOCAL_CLAUDE_HARNESS_ID ? BUILTIN_LOCAL_HARNESS : undefined)
  if (!harness) throw new Error(`没有这个 harness:${id}`)
  const driver = buildDriver(harness)
  driverCache.set(id, driver)
  return driver
}

/**
 * 释放**这一条**引擎记录的运行时状态:驱逐 driver 缓存 + 关掉它自己的 ws + 收掉它的本机引擎进程。
 *
 * 设置页改完 / 删掉一条记录要调它:driver 实例握的是旧 `Harness` 对象(账号层、宿主执行开关都在上面),
 * 不驱逐的话新开的会话还按旧的来,而这**不会报错**。
 *
 * ★ 同一台 VM 上**别的引擎不受影响**:那条隧道和节点进程是大家共用的,只有那台机器上一条记录都不剩了才停。
 *   「一条 ws 都没有了」不算没人用:隧道上可能正跑着不走 ws 的活(推代码、装语言服务、装引擎),停掉就断了。
 *   要让整台机器重来(改了端口 / git,或者人点了「重启节点」)走 {@link restartVm}。
 *
 * 下一次 `driverForHarness(id)` 缓存未命中 → 按新记录重建(惰性重连,不在这里抢着起隧道:
 * 用户改配置的那一刻未必想立刻连一次 VM)。
 *
 * `was` = 改之前(或删之前)的那条记录:它换到了别的机器上、或者表里已经没有它时,得靠这份才知道
 * 原来那条隧道是哪台的。
 */
export function forgetHarnessRuntime(id: string, was?: Harness): void {
  driverCache.delete(id)
  const now = getHarness(id)
  const record = was ?? now
  const recordVm = record ? vmKeyOf(record) : null
  const orphaned = recordVm && !listHarnessRecords().some((h) => vmKeyOf(h) === recordVm)
  closeConnection(id)
  if (orphaned) stopTunnelIfIdle(recordVm)
  // 本机常驻引擎进程(Codex app-server)钉着旧记录的账号 / 环境,一起收掉。
  disposeCodexEngine(id)
  disposeCursorEngine()
  // 人刚动过这条记录,「上次为什么起不来」不该再挡它的下一次尝试 —— 换了机器的话,两台都清。
  for (const h of [was, now]) {
    const vmKey = h && vmKeyOf(h)
    if (vmKey) clearNodeCooldown(vmKey)
  }
}

/**
 * 让这条记录所在的**整台机器**重来:那台机器上所有引擎的 ws 和 driver 都关掉,隧道停掉,冷却清掉。
 *
 * 用在隧道本身过期的时候:改了本地端口 / git 转发(ssh 子进程的参数和 VM 里的 ssh 配置都是起的那一刻
 * 定的)、VM 刚开机、节点要重装。不重来的话界面显示 8791、活在 8790 上跑,而这**不会报错**。
 *
 * ⚠️ 那台机器上每个引擎正在跑的会话都会断。只动了某一条记录的事别走这里,用 {@link forgetHarnessRuntime}。
 */
export function restartVm(id: string): void {
  const harness = getHarness(id)
  const vmKey = harness ? vmKeyOf(harness) : null
  if (!vmKey) return forgetHarnessRuntime(id) // 本机记录没有「整台机器」可言
  for (const h of listHarnessRecords()) if (vmKeyOf(h) === vmKey) driverCache.delete(h.id)
  for (const [connId, c] of [...remoteConnections]) {
    if (c.vmKey !== vmKey) continue
    driverCache.delete(connId)
    closeConnection(connId)
  }
  colimaBackend.stop(vmKey)
  clearNodeCooldown(vmKey)
}

/**
 * 忘掉「这台机器起不来」那条冷却(见 colima-node 的 `downUntil`)。
 *
 * 这一层只是把它转出去,好让 `harness-ipc` 不必直接 import colima-node(位置轴的细节留在
 * registry 里,那是这个文件的分工)。**每一条由人按下的连接动作都要先调它。**
 */
export function clearRemoteDownCooldown(id: string): void {
  const harness = getHarness(id)
  const vmKey = harness && vmKeyOf(harness)
  if (vmKey) clearNodeCooldown(vmKey)
}

/**
 * 某台 harness 的能力矩阵(= 它 driver 声明的),给 UI 降级用(§5.1 #3)。
 *
 * 远程那份是静态表,直接算:建一个远程 driver 会当场去拨 ws(没开机的话还会把 VM 开起来),
 * 而设置页和标题栏问一句「这台能干什么」不该有这种副作用。
 */
export function capsForHarness(id: string): HarnessCaps {
  const harness = getHarness(id)
  if (harness?.location === 'remote') return remoteCaps(harness)
  return driverForHarness(id).capabilities()
}

/**
 * 这台机器现在能不能跑**这条记录的引擎**:能回 null,不能回一句给人看的原因。会把节点叫起来。
 *
 * 给「远程项目换引擎」用:换之前先问清楚,别让人换完、发了第一句话才发现那边跑不了。
 * 不查登没登录 —— 登录可以换完再补,而且各引擎的登录入口不一样。
 *
 * 只在人按下某个动作时调(先清冷却,理由同 {@link clearRemoteDownCooldown}),别放进轮询。
 */
export async function remoteRuntimeProblem(id: string): Promise<string | null> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return '没有这台远程节点(可能刚被删掉)。'
  if (!ENGINES[harness.runtime].remote) return remoteUnsupported(harness)
  clearRemoteDownCooldown(id)
  try {
    await backendFor(harness).connect(harness)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

/**
 * 某台**远程** harness 的沙箱根(绝对路径,节点自己在 `/health` 里报的)—— 会话 cwd 必须落其内。
 *
 * 为什么要在这里开一个口子:把项目绑到远程引擎时,控制面得把它的 `dir` 搬进这个根
 * (见 `projects.ts:setProjectHarness`),而那个路径**只有节点知道**(启动命令里是
 * `"$HOME"/selena-node/work`,由远端 shell 展开)。所以这条必须**先把节点叫起来**再问 ——
 * 位置轴的这些细节留在 registry 里,`harness-ipc` 不该直接 import colima-node。
 *
 * 返回 null = 「此刻问不出来」(不是远程 harness / 隧道起不来 / 节点没报根)。调用方对 null
 * 的正确反应是**拒绝改绑定**,而不是猜一个根 —— 猜错的代价是一条看着成功、实则每句话都被拒的绑定。
 */
export async function remoteCwdRoot(id: string): Promise<string | null> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return null
  const backend = backendFor(harness)
  try {
    await backend.connect(harness) // 起隧道 + 等 health —— 根就是在那次 health 里读到的
  } catch (e) {
    // 起不来:说不出根,让调用方 fail closed。「节点不会跑这个引擎」不算起不来 —— 机器在,根照样问得到。
    if (!(e instanceof EngineRefusedError)) return null
  }
  return liveRemoteCwdRoot(id)
}

/**
 * 这一刻控制面手里有没有一条**活着的**连接(隧道建着、节点报过 health)—— **不去把它叫起来**。
 *
 * 和 `remoteCwdRoot()` 的区别就是这一句:那条会 `ensureColimaNode()`(推 bundle、起 ssh、等
 * health,首次十几秒),这条只读缓存。工具条上那颗连接灯必须走这条 —— 一颗"看一眼状态"的灯
 * 顺手把一台 VM 叫起来,是最坏的那种副作用:人只是把浮层点开了。
 *
 * 返回值同 `remoteCwdRoot`:非 null = 活着(值就是它报的沙箱根),null = 「现在没连着」,
 * **不是**「连不上」——真要知道连不连得上只有试一次,那是显式按钮的事。
 */
export function liveRemoteCwdRoot(id: string): string | null {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return null
  // 按**机器**问:两台 VM 的根字符串长得一模一样(都是 /home/<user>/selena-node/work),拿错一台的根
  // 去校验另一台的项目路径,校验会通过而活派到别处。同一台上的几条引擎记录则共用一个根。
  const vmKey = vmKeyOf(harness)
  return vmKey ? backendFor(harness).cwdRoot(vmKey) : null
}

/**
 * 列**某台远程 harness 上**的目录(H4i:新建/打开一个跑在那台引擎上的项目时要挑的目录在它那儿)。
 *
 * 位置轴分发和 `remoteCwdRoot` 完全同款(目前唯一的远程 harness 是 colima;多远程时按 id 分发)。
 * `dir` 省略 = 从沙箱根那一页开始 —— 根之外浏览不了,那是节点侧的硬闸,不是这里的策略。
 *
 * 返回 null 的意思一律是「此刻问不出来」(不是远程 harness / 隧道起不来 / 越界 / 目录不在)。
 * 调用方该做的是把它当**读不到**报给人(fail-visible),不是画一棵空目录树。
 */
export async function listRemoteDir(id: string, dir?: string): Promise<HarnessDirListing | null> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return null
  try {
    return await backendFor(harness).listDir(harness, dir)
  } catch {
    return null
  }
}

/**
 * 往**某台远程 harness** 发一条节点级 RPC(H7:远程项目的文件 / Git)。
 *
 * 位置轴分发和 `remoteCwdRoot` / `listRemoteDir` 完全同款 —— 目前唯一的远程 harness 是 colima,
 * 多远程时按 `harness.id` 分发(§5.1 #6 那条接缝)。这里**只管把这条送到哪台机器**;送什么、
 * 回来的东西长不长得对,是 `remote-fs.ts` 的活。
 *
 * 返回 null = 「这条没送到/没回来」(不是远程 harness、隧道起不来、超时)。
 *
 * `ifLive` = **只在已经连着的时候问**(默认 false = 够不着就把它叫起来)。见 `RemoteRpcOpts`。
 */
export async function remoteRpc(
  id: string,
  req: NodeRpcRequest,
  timeoutMs: number,
  opts: RemoteRpcOpts = {}
): Promise<NodeRpcResponse | null> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return null
  // `ifLive` 的短路判断现在收在后端自己的 rpc() 里(见 colima-node.ts 的 colimaBackend) ——
  // 那本来就是"要不要连节点都不连就答"的调用时机判断,后端自己的活,不该 registry 替它做一遍。
  try {
    return await backendFor(harness).rpc(harness, req, timeoutMs, opts)
  } catch {
    return null
  }
}

/**
 * 一次远程取字节没成的缘由。分开的唯一理由和 `RemoteFsFailure` 一样:**跟人说的话不一样**。
 *
 * ⚠️ 这三句会**直接显示在预览面板里**(html-preview.ts 把它们写进响应体,Chromium 会把
 *    错误状态码的 body 渲染在 frame 里)。所以它们是给人看的话,不是日志。
 */
export type RemoteFileFailure =
  /** 隧道不通:节点没起来、ssh 断了、超时。 */
  | 'unreachable'
  /** 那台机器上的节点程序比控制面旧 —— 它压根不认识 `/file`。见下面对标记头的说明。 */
  | 'stale-node'
  /** 节点认得这条路,并明确说这个文件不在(或越界)。 */
  | 'missing'

/** {@link remoteFileFetch} 的结果:成了就把没读过的流原样交出去。 */
export type RemoteFileResult = { ok: true; res: Response } | { ok: false; kind: RemoteFileFailure }

/**
 * 从**某台远程 harness** 取一个文件的字节(§3.5(B):远程项目的预览)。
 *
 * 位置轴分发同 `remoteRpc`。这里比那条多做的**唯一**一件事,是把 404 劈成两半:
 *
 *   404 **带** `x-selena-file` → 新节点,文件真的不在(或越界)→ `missing`
 *   404 **不带**              → 老节点,它落到了 entry.ts 末尾那个兜底 404 → `stale-node`
 *
 * ★ 为什么非分不可:这两种在 wire 上一模一样,而合并之后用户看到的是「文件不存在」——
 *   一句把人引向"我是不是删错文件了"的提示,而真相是"去 harness 面板重启一下引擎"。
 *   一个指错方向的提示比没有提示更贵。标记头的完整理由在 node/file-route.ts 顶注。
 *
 * 401/405/5xx 归到 `unreachable`:那头有东西在应答但不是我们认识的节点(令牌不对、被别的
 * 进程占了端口),对用户而言和隧道断了是同一件事 —— 都得去看引擎。
 */
export async function remoteFileFetch(
  id: string,
  root: string,
  rel: string,
  range?: string
): Promise<RemoteFileResult> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return { ok: false, kind: 'unreachable' }
  let res: Response | null
  try {
    res = await backendFor(harness).fileFetch(harness, root, rel, range)
  } catch {
    return { ok: false, kind: 'unreachable' }
  }
  if (!res) return { ok: false, kind: 'unreachable' }
  if (res.status === 404) {
    return { ok: false, kind: res.headers.get(FILE_ROUTE_MARK) ? 'missing' : 'stale-node' }
  }
  // 416 也算成:那是对一个越界 Range 的**正确**回答,原样透传给 <video> 才对。
  if (res.status !== 200 && res.status !== 206 && res.status !== 416) {
    return { ok: false, kind: 'unreachable' }
  }
  return { ok: true, res }
}

/**
 * 数一数**某台远程 harness** 上某个目录里有什么(B5:换引擎前那张账单里「要搬多少文件」)。
 *
 * 位置轴分发和上面那三条完全同款。返回 null = 「此刻问不出来」—— 调用方该做的是把这次换绑定
 * 降级成「只换登记项、不动文件」并**明说原因**,不是拿一个 0 去画「没有文件要搬」。
 */
export async function remoteTreeStat(id: string, dir: string, exclude: readonly string[]): Promise<TreeStat | null> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return null
  return await backendFor(harness).statTree(harness, dir, exclude)
}

/**
 * 把一棵目录树搬进 / 搬出**某台远程 harness**(B5 / §5.2)。
 *
 * ★ 为什么这条不是 `driver.moveTree?`(方案 §5.2 的草案写的是那个,这里推翻了)——
 * 三条理由,和 §5.6/B4.5 那次翻案同一条线:
 *  ① `driver.ts` 的两个接口是**会话契约**(文件头明写「一个 SDK 类型都不许漏」)。文件面、Git 面、
 *     目录面今天全部走 registry 这几个口子,**没有一条经过 driver** —— `moveTree?` 会是 driver 上
 *     第一个和会话无关的方法,而它一旦开了口,下一个"顺手也放进去"的就没有边界了。
 *  ② `driverForHarness()` 对远程引擎会**立刻拨一条 ws**(`connectRemoteHarness` 的 `connect` 是
 *     立即调用的)。搬文件只需要一条 ssh:为它起一个 VM 内 node 进程 + 一条 WebSocket 是纯浪费,
 *     还会把「VM 在跑但节点起不来」错误地变成「搬不了文件」。
 *  ③ 「这台引擎不支持搬」要说给人听。`driver.moveTree === undefined` 在调用点只是个 undefined,
 *     拒绝理由得让调用方自己编;在这儿能直接回一句人话(下面那两句 return)。
 *
 * `ok: false` 一律带 `error`(人话,直接进界面)。**从不抛** —— 这条跑在「人按了搬」之后,
 * 一个未捕获的异常会变成一次静默失败:绑定已经改了、文件却还在原处。
 */
export async function moveRemoteTree(
  id: string,
  opts: { direction: 'in' | 'out'; localPath: string; remotePath: string; exclude: readonly string[] }
): Promise<TreeMoveReport> {
  const harness = getHarness(id)
  if (!harness) return { ok: false, files: 0, bytes: 0, error: `没有这台节点(${id})。` }
  if (harness.location !== 'remote') {
    return { ok: false, files: 0, bytes: 0, error: `节点「${harness.name}」就在本机,用不上远程搬运。` }
  }
  if (harness.transport?.kind !== 'colima') {
    return {
      ok: false,
      files: 0,
      bytes: 0,
      error: `节点「${harness.name}」用的是 ${harness.transport?.kind ?? '未配置的'}承载,现在只有 colima 那种能搬文件 —— 绑定可以换,文件得你自己弄过去。`
    }
  }
  return await backendFor(harness).moveTree(harness, opts)
}

/** 删掉**某台远程 harness** 上的一个目录(搬完之后那颗独立的「删掉源目录」按钮)。 */
export async function removeRemoteTree(id: string, dir: string): Promise<{ ok: boolean; error?: string }> {
  const harness = getHarness(id)
  if (!harness || harness.location !== 'remote') return { ok: false, error: `没有这台远程节点(${id})。` }
  if (harness.transport?.kind !== 'colima') return { ok: false, error: `节点「${harness.name}」的承载方式不支持远程删目录。` }
  return await backendFor(harness).removeTree(harness, dir)
}

/**
 * app 退出时拆掉所有远程承载:关每条 ws + 每段会话 fail-closed(RemoteConnection.close),
 * 再兜底杀掉**每一台** colima 的 SSH 子进程(隧道拆除 + VM 内 node 收 SIGHUP 退出,不留孤儿)。
 * 幂等 —— before-quit 可能触发多次。本地 driver 无需拆除,不在此列。
 *
 * 兜底那一步走 `stopAllColimaNodes()` 而不是遍历 `remoteConnections`:这张表只记**拨过 ws 的**,
 * 一台刚起完隧道还没拨 ws 的不在其中 —— 漏掉它就是一条留在系统里的 ssh 加一个 VM 里的孤儿 node。
 */
export function shutdownRemoteHarnesses(): void {
  for (const id of [...remoteConnections.keys()]) closeConnection(id)
  stopAllColimaNodes()
}
