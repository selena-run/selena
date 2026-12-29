// ─────────────────────────────────────────────────────────────────────────────
// colima-autostart —— VM 没在跑时,自动 `colima start` 一次再重连。MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 2026-09-14 用户实测:VM 停着时对话里弹出那句「先把它启动:… 或者在这台 mac 上跑
// `colima start -p stable`…… 起来之后把刚才那句再发一次」——一句写得很清楚的人话,
// 但下一步整个是**手工**的:切到设置页 / 开终端敲命令,再回来把刚才那句话重发一遍。
// 这个文件把这几步接管过来:自动跑那条 `colima start`、起来了就直接重连,让「发消息」
// 这一个动作能穿过「VM 没醒」这一层,而不是把人支出去再支回来。
//
// ── 为什么是装饰器,不是改 colima-node.ts 本身 ──────────────────────────────────
// 「真去执行 colima start」的函数(`startVm`)住在 colima-provision.ts,而那个文件本身
// **反过来** import colima-node.ts 的 `ensureColimaNode`/`resolveColimaTarget` 等
// (向导第⑤步直接复用 ensureColimaNode,理由见那个文件的文件头)。colima-node.ts 要是也
// import colima-provision.ts,两个文件就成环。装饰器包在 `RemoteBackend` 外面这一层
// (registry.ts 的上游)两边各 import 一次、方向不冲突,不成环。
//
// ── 只认 'vm-stopped' 这一种 ─────────────────────────────────────────────────────
// `classifySshFailure` 分出的四种里,只有这一种「自动 colima start」是对症的:
//  · `no-vm`    —— 这个 profile 压根没建过,`colima start` 建不出 selena-node 目录/node/
//                  Claude 凭据那一整套,得走向导(见 colima-provision.ts 的五步)。
//  · `no-route` —— 网络层面到不了那台机器,不是「VM 没开」这件事,起 VM 治不了。
//  · `half-dead`—— 握手半路断,多半是正在开机/刚被停(colima start 打上去反而可能撞上
//                  它自己的状态机),让原有的重试节奏去处理更稳。
// 判据本身沿用 `classifySshFailure`「宁严勿宽」的口径(见 colima-node.ts 那段注释)——
// 认错一次的代价是自动跑了一遍空转的 `colima start`(它自己幂等、no-op 也不到 1 秒),
// 漏认一次只是回到今天「手工启动」的行为,两头都不严重,不需要再单独收紧。
//
// ── 只重试一次 ───────────────────────────────────────────────────────────────────
// `colima start` 起来后重连若仍失败(凭据没配、部署失败……),那是另一件事,原样把
// **那一次**的错误抛出去 —— 不再判它是不是 'vm-stopped'、不再第二次 colima start。
// 无限重试只会在一台真起不来的 VM 上原地打转,把新错误焐得更看不清。
//
// ── 同一台 VM 同时只开一次机 ─────────────────────────────────────────────────────
// 一台 VM 上可以有几条引擎记录(Claude 一条、Codex 一条),各自的对话会同时撞上「VM 没醒」。
// 两条 `colima start` 打在同一个 profile 上会互相撞(lima 自己有锁,后来的那条报错退出),
// 所以按 profile 合并:后来的等前面那次的结果,然后各自重连。

import { classifySshFailure, clearNodeCooldown } from './colima-node'
import { startVm } from './colima-provision'
import { DEFAULT_PROVISION_VM, vmKeyOf, type Harness } from '../../shared/harness'
import type { ProvisionResult, ProvisionVmSpec } from '../../shared/api/harness'
import { EngineRefusedError, type RemoteBackend, type RemoteConnectOpts, type RemoteNodeHandle } from './remote-backend'

/** 可注入的两个动作,单测用(平时缺省 = 真的去起 VM / 真的清冷却)。 */
export interface ColimaAutoStartDeps {
  startVm?: (profile: string, spec: ProvisionVmSpec) => Promise<ProvisionResult>
  clearCooldown?: (vmKey: string) => void
  /** 每一步的进展往 console 之外再送一份(目前只有单测用它断言时序;平时缺省 = 只 console.warn)。 */
  log?: (line: string) => void
}

/**
 * 给一个 `RemoteBackend` 的 `connect` 包一层「VM 没在跑就自动 colima start 再重连」。
 * 其余方法(`rpc`/`listDir`/`fileFetch`/…)原样透传 —— 它们各自内部另外调
 * `ensureColimaNode`,不经过这个包装(那几条路目前不在这次要修的场景里,见下面 ⚠️)。
 *
 * ⚠️ **已知范围**:只包了 `connect()`,也就是`buildRemoteDriver`拨 ws / `remoteCwdRoot` / `remoteRuntimeProblem`
 * 这几条路——恰好是「发一句话」会走的那条(截图里的场景)。列目录、host-exec RPC、文件预览
 * 这几条各自在 colima-node.ts 内部直接调 `ensureColimaNode`,今天不会触发自动启动;
 * VM 停着时它们仍然是老样子——问不出来 / 拒绝,不会额外去起一台 VM。这是有意的窄范围,
 * 不是漏做:静默地为了"翻个目录"就在后台拉起一台 VM,不是这几条只读路径该有的副作用。
 */
export function withColimaAutoStart(backend: RemoteBackend, deps: ColimaAutoStartDeps = {}): RemoteBackend {
  const doStartVm = deps.startVm ?? startVm
  const doClearCooldown = deps.clearCooldown ?? clearNodeCooldown
  const log = deps.log ?? ((line: string) => console.warn(line))
  /** profile → 正在跑的那次开机。 */
  const booting = new Map<string, Promise<ProvisionResult>>()

  /** 开这台 VM;同一个 profile 已经在开了就等那一次,不再起一条。 */
  const boot = (harness: Harness, profile: string): Promise<ProvisionResult> => {
    const running = booting.get(profile)
    if (running) return running
    log(`[colima-autostart] 节点「${harness.name}」的 VM 没在跑,自动执行 colima start -p ${profile} …`)
    const p = Promise.resolve()
      .then(() => doStartVm(profile, harness.vmSpec ?? DEFAULT_PROVISION_VM))
      .finally(() => booting.delete(profile))
    booting.set(profile, p)
    return p
  }

  const connect = async (harness: Harness, opts?: RemoteConnectOpts): Promise<RemoteNodeHandle> => {
    try {
      return await backend.connect(harness, opts)
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      if (err instanceof EngineRefusedError) throw err // 机器好着呢,只是这条引擎记录用不了,开机治不了它
      const transport = harness.transport
      if (!transport || transport.kind !== 'colima') throw err // 不是 colima 承载,这层没什么可做的
      if (classifySshFailure(err.message) !== 'vm-stopped') throw err // 不是"VM 没在跑"这一类,原样抛

      let started: ProvisionResult
      try {
        started = await boot(harness, transport.profile)
      } catch (e2) {
        // startVm 本身按契约不抛(内部 spawn 失败也回 {ok:false}),这里兜底纯粹是防御性的 ——
        // 真出现意外异常,原样把最初那句「先把它启动」的人话交出去,而不是把这条陌生异常糊上去。
        log(`[colima-autostart] colima start 意外抛出:${e2 instanceof Error ? e2.message : String(e2)}`)
        throw err
      }
      if (!started.ok) {
        log(`[colima-autostart] colima start 没成功:${started.reason ?? '(无附加原因)'}`)
        throw err // 起不来:把 ensureColimaNode 那句「先把它启动 …」原样抛出去,别拿更技术的错盖过它
      }

      log(`[colima-autostart] VM 起来了 —— 重新连接执行节点 …`)
      // 撤掉刚才那次失败在 colima-node.ts 里记下的 30 秒冷却 —— 不撤的话这次重试会被当场拒掉
      // (原话照旧,只是省了 pollHealth 的 12 秒),而这里明明已经确认 VM 醒了,不该再等那 30 秒。
      doClearCooldown(vmKeyOf(harness)!)
      return await backend.connect(harness, opts) // 只重试这一次;这次若仍失败,原样抛给上层
    }
  }

  return { ...backend, connect }
}
