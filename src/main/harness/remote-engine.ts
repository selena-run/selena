// ─────────────────────────────────────────────────────────────────────────────
// 外部引擎(Codex)**在执行节点上**的那些事,控制面这一头 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 装没装、登没登录、额度、能选的模型都问那台机器,走节点 RPC 的 `engine.*`。
// 那台机器上引擎自己的登录和这台 mac 上的是两份,额度也是两份 ⇒ 问不到就说不知道,绝不拿本机的顶上。
//
// 「只看一眼」的几条(额度、模型、设置页展开时)都带 `ifLive`:节点没连着就不问,不为它开一台 VM。

import type { EngineUsageDay, EngineUsageReading, ModelChoice } from '../../shared/agent'
import type { EngineLogin, EngineLoginRun, NodeEngineAnswer } from '../../shared/engine-detect'
import { engineLabel } from '../../shared/engines'
import type { Harness, HarnessRuntime } from '../../shared/harness'
import { accountRecord } from '../account-store'
import type { CoreTerminalRequest } from '../core-terminal'
import { runEngineLogin } from '../engine-login'
import type { RemoteRpcOpts } from '../harness-fs'
import { machineKeyOf } from '../machine-key'
import type { PluginTerminalResult } from '../plugins/terminal'
import { shQuote } from '../tree-migrate'
import { claudeLoginProblem, resolveColimaTarget } from './colima-node'
import { needsClaudeLogin } from './colima-provision'
import { buildNodeRunCommand, nodeRunTargetFor } from './node-run'
import { engineAccountModels, getHarness } from './registry'
import { remoteFs, remoteFsTry } from './remote-fs'
import { whyFailed } from './version-check'

const LIVE_ONLY: RemoteRpcOpts = { ifLive: true }

/** 远程记录上跑的外部引擎;本机记录、Claude Code(登录和额度走它自己那套)→ null。 */
function remoteEngineOf(harnessId: string): { harness: Harness; runtime: HarnessRuntime } | null {
  const harness = getHarness(harnessId)
  if (!harness || harness.location !== 'remote' || harness.runtime === 'claude-code') return null
  return { harness, runtime: harness.runtime }
}

const NOT_REMOTE: NodeEngineAnswer = { ok: false, why: '这条记录不是执行节点上的外部引擎(可能刚被删掉)。' }

/** 那台机器上这个引擎装没装、登没登录、装到哪一步了。`ifLive` = 节点没连着就不去叫它。 */
export async function remoteEngineStatus(harnessId: string, ifLive = false): Promise<NodeEngineAnswer> {
  const e = remoteEngineOf(harnessId)
  if (!e) return NOT_REMOTE
  const r = await remoteFsTry(harnessId, { op: 'engine.status', runtime: e.runtime }, ifLive ? LIVE_ONLY : {})
  if (!r.ok) {
    const offline = r.failure.kind === 'unreachable'
    // 没去连过的不能说「连不上」:只看一眼的那一趟根本没试。
    const why =
      ifLive && offline
        ? `还没连上「${e.harness.name}」,不知道那边装没装 ${engineLabel(e.runtime)}。点「连上并检测」去连它,VM 没开的话会先开机。`
        : whyFailed(e.harness.name, r.failure, `查 ${engineLabel(e.runtime)}`)
    return { ok: false, why, ...(offline ? { offline: true as const } : {}) }
  }
  return r.value ? { ok: true, status: r.value } : { ok: false, why: `「${e.harness.name}」上的节点程序还不认识 ${engineLabel(e.runtime)},断开重连一次会推一份新的上去。` }
}

/** 让那台机器装(或升到)最新版。立刻回起步后的状态,进度再问 {@link remoteEngineStatus}。 */
export async function remoteEngineInstall(harnessId: string): Promise<NodeEngineAnswer> {
  const e = remoteEngineOf(harnessId)
  if (!e) return NOT_REMOTE
  const r = await remoteFsTry(harnessId, { op: 'engine.install', runtime: e.runtime })
  if (!r.ok) return { ok: false, why: whyFailed(e.harness.name, r.failure, `安装 ${engineLabel(e.runtime)}`) }
  return remoteEngineStatus(harnessId)
}

/** 在那台机器的终端里跑这个引擎的登录命令(命令由节点给)。 */
export async function remoteEngineLogin(harnessId: string, open: (req: CoreTerminalRequest) => Promise<PluginTerminalResult>): Promise<EngineLoginRun | null> {
  const e = remoteEngineOf(harnessId)
  if (!e) return null
  let argv: string[] | null = null
  const status = async (): Promise<EngineLogin> => {
    const a = await remoteEngineStatus(harnessId)
    argv = a.ok ? a.status.loginCommand : null
    return a.ok ? a.status.login : { state: 'unknown', error: a.why }
  }
  const target = nodeRunTargetFor(harnessId)
  return runEngineLogin(
    // 刚登上时要换掉的那个旧进程在节点上,节点自己换(每次问状态时它看得见)。
    { status, command: () => argv, onLoggedIn: () => undefined },
    `${engineLabel(e.runtime)}(${e.harness.name})`,
    open,
    (args) => buildNodeRunCommand({ target, dir: '/', exec: args.map(shQuote).join(' ') })
  )
}

/**
 * 项目刚换到这条记录上:那台机器上这个引擎离能用还差哪一步(没装 / 太旧 / 跑不起来 / 没登录),一句给人看的话。
 * 不差、或者问不到 → null:问不到不等于没装,真有问题发第一句话时会说。
 */
export async function remoteEngineGap(harnessId: string, accountId: string): Promise<string | null> {
  const h = getHarness(harnessId)
  if (h?.location !== 'remote') return null
  if (h.runtime === 'claude-code') {
    // 登录按**记录**判(连接是整条记录共用的),记录自己走网关时,项目单独钉回订阅也一样要登录。
    return needsClaudeLogin(h) || !usesKey(accountId) ? claudeLoginProblem(resolveColimaTarget(h)) : null
  }
  const a = await remoteEngineStatus(harnessId, true)
  if (!a.ok) return null
  const label = engineLabel(h.runtime)
  const where = `去「设置 → 连接 → 节点」点开「${h.name}」`
  const { detect, login } = a.status
  if (detect.state === 'missing') return `那台 VM 上还没有装 ${label},发话之前先装上:${where},点「在那台机器上安装」。`
  if (detect.state === 'old') return `那台 VM 上的 ${label} 是 ${detect.version},太旧了(至少要 ${detect.min}):${where},点「升级」。`
  if (detect.state === 'broken') return `那台 VM 上的 ${label} 跑不起来(${detect.error}):${where},重装一次。`
  if (login.state === 'out' && !usesKey(accountId)) return `那台 VM 上的 ${label} 还没有登录(这台 Mac 上登录过不算):${where},点「登录」。`
  return null
}

/** 选定的账号是不是一份 key / 网关(不是那台机器上引擎自己的登录)。账号没了也算:那不是「自己的登录」。 */
const usesKey = (accountId: string): boolean => accountId !== '' && accountRecord(accountId)?.kind !== 'subscription'

/**
 * 这台远程引擎的账号额度。`accountId` = 这个项目在它上面用的账号(`''` = 引擎自己的登录)。
 * 自己登录的那份,账号键带上机器:和这台 mac 上的是两份额度,存混了会互相盖。
 * key / 网关账号没有套餐额度,这一头就答得出来,不用问节点。
 */
export async function remoteEngineUsage(h: Harness, accountId: string): Promise<EngineUsageReading> {
  if (usesKey(accountId)) return { account: `${h.runtime}:${accountId}`, usage: { available: false, subscriptionType: null, windows: [] }, at: Date.now(), vouchers: null }
  const account = `${h.runtime}:own@${machineKeyOf(h.id) ?? h.id}`
  const r = await remoteFs(h.id, { op: 'engine.usage', runtime: h.runtime }, LIVE_ONLY)
  return { account, ...(r ?? { usage: null, at: 0, vouchers: null }) }
}

export async function remoteEngineDailyUsage(h: Harness, accountId: string): Promise<EngineUsageDay[] | null> {
  return usesKey(accountId) ? null : remoteFs(h.id, { op: 'engine.usageDays', runtime: h.runtime }, LIVE_ONLY)
}

/** 这台远程引擎能选的模型。网关账号的目录在这台 mac 上;节点没连着 / 问不到 → 抛,原因给人看。 */
export async function remoteEngineModels(h: Harness, accountId: string): Promise<ModelChoice[]> {
  const account = accountId ? accountRecord(accountId) : undefined
  const own = account ? engineAccountModels(h.runtime, account) : null
  if (own) return own
  const r = await remoteFsTry(h.id, { op: 'engine.models', runtime: h.runtime }, LIVE_ONLY)
  if (!r.ok) throw new Error(whyFailed(h.name, r.failure, `查 ${engineLabel(h.runtime)} 的模型`))
  return r.value ?? []
}
