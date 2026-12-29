// ─────────────────────────────────────────────────────────────────────────────
// 控制面侧:问一台执行节点的版本,出第一格的结论。  (版本检测 P2)
// ─────────────────────────────────────────────────────────────────────────────
//
// 第一格 =「这台节点和控制面对得上吗」。判据本身是纯函数(`shared/harness-version.ts`),
// 这个文件只负责**把三份读数凑齐**:节点那两个数走 RPC 拿,控制面自己那个数本地读。
// 整体设计见 设计文档 §2。
//
// ── 为什么四种失败要说成四句话 ───────────────────────────────────────────────
// `remoteFsTry` 已经把失败分成四种(`RemoteFsFailure`),这里**一种都不许合并** ——
// 它们的下一步彼此毫不相干:
//
//   · `unreachable` → 去开 VM / 看隧道;
//   · `stale-node`  → 节点程序比控制面旧,断开重连推一份新 bundle(**跟 SDK 版本无关**);
//   · `refused`     → 节点认这条 op 但执行时抛了,看它的原话;
//   · `malformed`   → 回包形状不对,多半是两边协议版本错位。
//
// 合成一句「读不到版本」的话,这一格就退化成一个"有时候是灰的"的摆设 —— 而这个功能
// 存在的全部理由,就是 2026-10-22 那次**所有读数都正常、唯独没人把两棵树对上**的事故。
//
// ⚠️ `stale-node` 这一种特别容易被想成 `behind`:它确实也是"节点旧了"的证据。但它旧的是
//    **节点程序(bundle)**,不是 SDK —— 这时我们恰恰**不知道**它的 SDK 版本,报 `behind`
//    就是在编一个没读到的数。所以它走 `unknown`,由 `why` 把真正的下一步说出来。

import { LOCAL_CLAUDE_HARNESS_ID } from '../../shared/harness'
import {
  binSourceWarning,
  isExactVersion,
  nodeSyncVerdict,
  upstreamVerdict,
  type NodeVersionReport,
  type SdkInstallAnswer,
  type UpstreamReport
} from '../../shared/harness-version'
// 这三份报告的形状住在 shared(渲染层要画),这里原样转发给既有的 main 侧引用。
export type { NodeVersionReport, SdkInstallAnswer, UpstreamReport } from '../../shared/harness-version'
import { sdkPackageVersion } from '../claude-auth'
import type { RemoteFsFailure, RemoteRpcOpts } from '../harness-fs'

import { remoteFsTry } from './remote-fs'

/**
 * 把一种失败翻成一句**带下一步**的人话。见文件头:四种一种都不许合并。
 *
 * `what` 是这一趟在干什么(「查版本」/「升级」)。要它是因为这四句话被三条路共用,
 * 而「拒绝了查版本」和「拒绝了升级」在排查时完全不是一回事 —— 后者意味着那台机器上
 * **已经可能动过** node_modules。写死一个词就等于把这个区别抹掉。
 */
export function whyFailed(harnessId: string, f: RemoteFsFailure, what = '查版本'): string {
  switch (f.kind) {
    case 'unreachable':
      return `连不上节点「${harnessId}」—— 它没开机,或者隧道断了`
    case 'stale-node':
      return `节点「${harnessId}」上的程序比控制面旧,还不会${what} —— 断开重连一次会推一份新的上去`
    case 'refused':
      return f.reason
        ? `节点「${harnessId}」拒绝了${what}:${f.reason}`
        : `节点「${harnessId}」拒绝了${what},没给理由`
    case 'malformed':
      return `节点「${harnessId}」${what}的回包形状不对 —— 两边的协议版本可能错位了`
  }
}

/** 问不出节点读数时的报告 —— `node` 必须是 `null`,**不许造一份空壳塞进去**。 */
function unknownReport(harnessId: string, control: string | null, why: string): NodeVersionReport {
  return { harnessId, verdict: { kind: 'unknown', why }, node: null, control, binWarning: null }
}

/**
 * 问一台执行节点的版本,出第一格的结论。
 *
 * ⚠️ 本机节点(`'local'`)直接回 `unknown` 并说明原因,**不发 RPC**:它压根没有独立的
 *    依赖树,跑的就是 Selena 自己这份。把它和远程节点摆在同一格里比较,比的是
 *    同一个数和它自己 —— 永远"一致",而那句"一致"什么也没保证。
 */
export async function checkNodeVersion(
  harnessId: string,
  opts: RemoteRpcOpts = {}
): Promise<NodeVersionReport> {
  const control = sdkPackageVersion()

  if (!harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID) {
    return unknownReport(
      harnessId || LOCAL_CLAUDE_HARNESS_ID,
      control,
      '本机节点没有独立的依赖树 —— 它用的就是 Selena 自己这份'
    )
  }

  const res = await remoteFsTry(harnessId, { op: 'node.versions' }, opts)
  if (!res.ok) return unknownReport(harnessId, control, whyFailed(harnessId, res.failure))
  // `node.versions` 不在 NULLABLE 里,所以 `null` 已经被 remoteFsTry 当成 malformed 截掉了。
  // 这一句是类型上的兜底 —— 真走到这儿说明那道闸被人改松了,宁可报读不到也不往下猜。
  if (!res.value) return unknownReport(harnessId, control, `节点「${harnessId}」没回版本数据`)

  const node = res.value
  return {
    harnessId,
    verdict: nodeSyncVerdict({ sdkOnDisk: node.sdkOnDisk, sdkAtBoot: node.sdkAtBoot, control }),
    node,
    control,
    binWarning: binSourceWarning(node.binSource)
  }
}

/**
 * 问一台执行节点「你的 registry 上最新是多少」,出第二格的结论。
 *
 * ⚠️ 要传 `nodeSdk`(节点磁盘上那份,从 {@link checkNodeVersion} 的 `node.sdkOnDisk` 来)——
 *    这一格比的是**节点装的** vs **节点的 registry**,控制面装了什么跟它无关。
 *
 * ⚠️ 这一趟**要出网**(实测 1.1~1.9s,网差时更久),别和第一格串起来等:第一格是读本地文件,
 *    毫秒级。调用方应当两条并发发,让第一格先画出来。
 */
export async function checkUpstream(
  harnessId: string,
  nodeSdk: string | null,
  opts: RemoteRpcOpts = {}
): Promise<UpstreamReport> {
  const unknown = (why: string): UpstreamReport => ({
    harnessId: harnessId || LOCAL_CLAUDE_HARNESS_ID,
    verdict: { kind: 'unknown', why },
    upstream: null
  })

  if (!harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID) {
    return unknown('本机节点没有独立的依赖树 —— 它用的就是 Selena 自己这份')
  }

  const res = await remoteFsTry(harnessId, { op: 'node.sdkLatest' }, opts)
  if (!res.ok) return unknown(whyFailed(harnessId, res.failure))
  if (!res.value) return unknown(`节点「${harnessId}」没回 registry 数据`)

  const upstream = res.value
  return {
    harnessId,
    verdict: upstreamVerdict({ node: nodeSdk, latest: upstream.latest, error: upstream.error }),
    upstream
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 一键升级 —— 起 + 轮询
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 让一台节点把自己的 SDK 装到 `version`。**立刻回**,真正的 npm 在节点后台跑,
 * 进度用 {@link pollSdkInstall} 轮。
 *
 * ⚠️ 这里也拦一道 `isExactVersion`,和节点侧那道**重复** —— 是故意的:
 *    节点那道是真正的信任边界(线上来的输入),这一道挡的是渲染层传下来的。
 *    少了它,一个写错的 IPC 调用要跨过隧道才被发现,而且发现时节点已经收到了那个串。
 *
 * ⚠️ `version` 应当来自 verdict 里的那两个数(`behind.control` / `upgradable.latest`),
 *    **不是**用户输入的文本框。这个函数不负责替调用方做这个决定,但闸在这儿兜底。
 */
export async function startSdkInstall(
  harnessId: string,
  version: string,
  opts: RemoteRpcOpts = {}
): Promise<SdkInstallAnswer> {
  if (!harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID) {
    return { ok: false, why: '本机节点的依赖跟着 Selena 自己走 —— 升它要重新打包,不是在这儿点一下' }
  }
  if (!isExactVersion(version)) {
    return { ok: false, why: `版本号格式不对:${JSON.stringify(version)} 不是 1.2.3 这种三段数字` }
  }
  const res = await remoteFsTry(harnessId, { op: 'node.sdkInstall', version }, opts)
  if (!res.ok) return { ok: false, why: whyFailed(harnessId, res.failure, '升级') }
  if (!res.value) return { ok: false, why: `节点「${harnessId}」没回安装状态` }
  return { ok: true, state: res.value }
}

/**
 * 轮一次升级进度。
 *
 * ⚠️ `state: null` 是**合法答案**(节点重启过,进程内那张表跟着没了),和"装失败了"是
 *    两句话 —— 前者该说"再点一次",后者该把 npm 的错给人看。调用方必须分开处理。
 */
export async function pollSdkInstall(
  harnessId: string,
  opts: RemoteRpcOpts = {}
): Promise<SdkInstallAnswer> {
  if (!harnessId || harnessId === LOCAL_CLAUDE_HARNESS_ID) {
    return { ok: false, why: '本机节点没有独立的依赖树' }
  }
  const res = await remoteFsTry(harnessId, { op: 'node.sdkInstallStatus' }, opts)
  if (!res.ok) return { ok: false, why: whyFailed(harnessId, res.failure, '查升级进度') }
  return { ok: true, state: res.value }
}
