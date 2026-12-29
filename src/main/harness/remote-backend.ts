// ─────────────────────────────────────────────────────────────────────────────
// RemoteBackend —— registry 对每种远程承载方式**只认的那一个接口**。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// P3-5(见 设计文档,2026-09-06):registry.ts 原来把
// `location==='remote'` 的位置轴分发全硬编码成"调 colima-node.ts 的某个函数"—— 8 处分发
// (buildRemoteDriver 的 connect/stop、remoteCwdRoot、listRemoteDir、remoteRpc、remoteFileFetch、
// remoteTreeStat、moveRemoteTree/removeRemoteTree、forgetHarnessRuntime 的 stop)里,5 处留了
// "多远程时再改"的注释——和 driver.ts 的"接新引擎只写一个 driver"承诺矛盾。
//
// 这个接口是仿 driver.ts 补上的那道缝:加第二种承载(`HarnessTransport` 的 `'ssh'` 分支,
// 目前 `resolveColimaTarget` 显式拒着,理由写在那儿)只用在 colima-node.ts 边上再写一个
// 实现、在 registry.ts 的 `backendFor()` 里挂上,这 8 处分发一行都不用改。
//
// 和 driver.ts 同一条纪律:这是纯契约文件,不 import 任何具体后端的内部状态;依赖方向是
// colima-node.ts → 依赖这个文件(实现依赖契约),不是反过来。

import { HarnessConnectError } from './driver'
import type { Harness, HarnessDirListing } from '../../shared/harness'
import type { NodeRpcRequest, NodeRpcResponse, RemoteRpcOpts } from '../harness-fs'
import type { TreeMoveReport, TreeStat } from '../tree-migrate'

/** {@link RemoteBackend.connect} 的产物:够 `connectRemoteHarness` 拨 ws 用的那几样。 */
export type RemoteNodeHandle = { url: string; token: string; localPort: number }

/** {@link RemoteBackend.connect} 的附加要求。 */
export interface RemoteConnectOpts {
  /**
   * 这条记录要不要先确认机器上登着 Claude。只有「claude-code 引擎、而且不走网关账号」的记录才需要
   * (判断在 colima-provision 的 `needsClaudeLogin`)。缺席 = 不查。
   */
  claudeLogin?: boolean
}

/**
 * 机器和隧道都是好的,**只是这一条引擎记录用不了**(节点程序不会跑它 / 它要的登录不在那台机器上)。
 *
 * 和普通的 `HarnessConnectError` 分开,是因为同一台 VM 上别的引擎正用着同一条隧道:收到这种错的人
 * 只能断自己,不许停隧道、不许把这台机器记成「起不来」,也不许去自动开 VM。
 */
export class EngineRefusedError extends HarnessConnectError {
  constructor(message: string) {
    super(message)
    this.name = 'EngineRefusedError'
  }
}

/**
 * registry 对每种**远程承载方式**认的唯一接口:一个 `HarnessTransport.kind` → 一个后端。
 *
 * 干活的方法都收**完整记录**,不背着 registry 自己查表;`cwdRoot` / `stop` 说的是**一台机器**,收 `vmKeyOf(harness)`——
 * 同一台机器上的几条引擎记录共用一条隧道、一个节点进程。后端本身应该是无状态的纯分发层,真正的状态(隧道句柄、cooldown、活着的节点表)留在各自
 * 实现内部(colima 那份仍然是 colima-node.ts 里那几张模块级 Map,搬家的只是"registry 怎么
 * 找到它",不是状态本身该住在哪儿)。
 *
 * ⚠️ 每个方法的完整行为契约(错误分类、"问不出来"vs"拒了"的区分、超时语义……)仍然写在
 * colima-node.ts 对应函数自己的 JSDoc 上,这里不重复——这个接口只钉方法的**形状**。
 */
export interface RemoteBackend {
  /** 起隧道(若还没起)+ 等节点 health,回连 ws 要用的 `{url, token, localPort}`。
   *  **可能抛**(`HarnessConnectError`)——调用方(`buildRemoteDriver`)按这个类型处理;
   *  抛的是 {@link EngineRefusedError} 时,机器本身没毛病,只是这条记录用不了。 */
  connect(harness: Harness, opts?: RemoteConnectOpts): Promise<RemoteNodeHandle>
  /** 这台机器上节点的沙箱根,只读缓存、**不**触发 connect。查不到 = null。 */
  cwdRoot(vmKey: string): string | null
  /** 往这台引擎发一条节点级 RPC。`opts.ifLive` = 不许为了这一条把节点叫起来。 */
  rpc(harness: Harness, req: NodeRpcRequest, timeoutMs: number, opts?: RemoteRpcOpts): Promise<NodeRpcResponse | null>
  /** 列这台引擎上的一个目录。`dir` 省略 = 从沙箱根那一页开始。 */
  listDir(harness: Harness, dir?: string): Promise<HarnessDirListing | null>
  /** 取这台引擎上一个文件的字节(预览用)。回的是没被读过的 `Response`,body 仍是一条流。 */
  fileFetch(harness: Harness, root: string, rel: string, range?: string): Promise<Response | null>
  /** 把一棵目录树搬进(`'in'`)/ 搬出(`'out'`)这台引擎。 */
  moveTree(harness: Harness, opts: { direction: 'in' | 'out'; localPath: string; remotePath: string; exclude: readonly string[] }): Promise<TreeMoveReport>
  /** 删掉这台引擎上的一个目录。 */
  removeTree(harness: Harness, dir: string): Promise<{ ok: boolean; error?: string }>
  /** 数一数这台引擎上某个目录里有什么(换绑定前的账单)。 */
  statTree(harness: Harness, dir: string, exclude: readonly string[]): Promise<TreeStat | null>
  /** 关掉这台机器的隧道 / 节点进程(在途的启动一起作废)。幂等。⚠️ 那台机器上**所有**引擎的会话都会断。 */
  stop(vmKey: string): void
}
