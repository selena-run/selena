// ─────────────────────────────────────────────────────────────────────────────
// 「这件事由哪个引擎、烧哪个账号来跑」—— 纯函数,主进程和设置页共用同一份。
// ─────────────────────────────────────────────────────────────────────────────
//
// 12-23 用户定的:**所有引擎同等地位,以后再加的也一样**。落到这里是三条:
//   · 能选什么由引擎描述表(shared/engines.ts)推出来,这个文件里没有按引擎名写的选项分支 ——
//     新引擎在表里填好 `accountProtocols` / `ownLogin` / `loginService`、翻 `implemented`,就自动出现在
//     设置页「引擎和账号」和每个后台槽位的下拉里。
//   · 一次选择 = 引擎 + 账号({@link EnginePick}),两样一起存。只存账号不够:以后两个引擎可能吃同一种
//     协议的账号,也有引擎根本不用账号记录(只有它自己 CLI 的登录)。
//   · 每个引擎各有一个全局默认账号。Claude 的那个是 `ModelConfig.accountId`(老字段,盘上早就有),
//     其余在 `ModelConfig.engineAccounts`。读取只走 {@link engineAccountId},别直接摸那两个字段。
//
// 账号 id 的两个特殊值:`undefined` = 这一层没表态(往下一层找);`''` = 明确用引擎自己的登录、不用任何
// 账号记录(引擎没有自己的登录时当没表态)。盘上只有项目那一层会存 `''`(projects.ts);节点和槽位的层读回来时会洗掉。

import { needsBaseUrl, type Account } from './account'
import type { HarnessRuntime } from './engine-types'
import { ENGINES, creatableRuntimes, isHarnessRuntime, ownLoginName } from './engines'
import { LOCAL_CLAUDE_HARNESS_ID, type Harness, type HarnessLayer } from './harness'
import type { ModelConfig } from './model-config'

/** 选定的「引擎 + 账号」。`accountId` 缺席 = 用这个引擎自己的登录。 */
export interface EnginePick {
  runtime: HarnessRuntime
  accountId?: string
}

/** 后台槽位那一层:比节点层多一格引擎。老存档只有 `accountId`,引擎按账号协议推(见 {@link slotPick})。 */
export interface SlotLayer extends HarnessLayer {
  runtime?: HarnessRuntime
}

export function pickKey(p: EnginePick): string {
  return `${p.runtime}|${p.accountId ?? ''}`
}

export function parsePickKey(key: string): EnginePick | null {
  const i = key.indexOf('|')
  const runtime = key.slice(0, i)
  if (i < 0 || !isHarnessRuntime(runtime)) return null
  const accountId = key.slice(i + 1)
  return { runtime, ...(accountId ? { accountId } : {}) }
}

/** IPC / 磁盘来的一次选择。认不出引擎 → null。 */
export function coerceEnginePick(raw: unknown): EnginePick | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  if (!isHarnessRuntime(o['runtime'])) return null
  const accountId = typeof o['accountId'] === 'string' ? o['accountId'].trim().slice(0, 64) : ''
  return { runtime: o['runtime'], ...(accountId ? { accountId } : {}) }
}

const usable = (runtime: HarnessRuntime, a: Pick<Account, 'protocol'>): boolean => ENGINES[runtime].accountProtocols.includes(a.protocol)

/** 吃这种协议的那个已接通引擎(多个就取第一个)。只有账号、没说引擎时用。 */
export function runtimeOfAccount(a: Pick<Account, 'protocol'>): HarnessRuntime | undefined {
  return creatableRuntimes().find((r) => usable(r, a))
}

/** 引擎自己的登录对应的那条账号记录(订阅档;有的话模型名可以记在它身上)。没有 → undefined。 */
function ownLoginAccount(runtime: HarnessRuntime, accounts: readonly Account[]): Account | undefined {
  return ENGINES[runtime].ownLogin ? accounts.find((a) => a.kind === 'subscription' && usable(runtime, a)) : undefined
}

/** 用的是引擎自己的官方登录:没有账号记录,或那条记录就是代表官方登录的订阅档。节点在 VM 上时它在 VM 里,和这台 Mac 上的是两份。 */
export function isOwnLogin(accountId: string | undefined, accounts: readonly Account[]): boolean {
  return !accountId || accounts.find((a) => a.id === accountId)?.kind === 'subscription'
}

export interface EngineChoice extends EnginePick {
  key: string
  name: string
  short: string
  /** 引擎显示名,给下拉分组用。 */
  engine: string
  desc: string
}

/** 「<哪家> 订阅」这一项:引擎自己的官方登录,不需要账号记录就能跑。 */
function ownLoginChoice(runtime: HarnessRuntime): EngineChoice {
  const engine = ENGINES[runtime].label
  return { runtime, key: pickKey({ runtime }), name: ownLoginName(runtime), short: engine, engine, desc: `${engine} · 官方登录` }
}

/**
 * 下拉里能选的全部「引擎 + 账号」,按引擎分组排。
 *
 * 只列已接通的引擎(选了跑不起来的选项比没有更糟)。`current` 是现在生效的那个:哪怕它已经不合规矩
 * (账号被删、协议对不上)也补一条,不然下拉会默默显示成第一项。
 */
export function engineChoices(accounts: readonly Account[], current?: EnginePick): EngineChoice[] {
  const out: EngineChoice[] = []
  for (const runtime of creatableRuntimes()) {
    const engine = ENGINES[runtime].label
    for (const a of accounts) {
      if (!usable(runtime, a)) continue
      out.push({
        runtime,
        accountId: a.id,
        key: pickKey({ runtime, accountId: a.id }),
        name: a.name,
        short: a.short,
        engine,
        desc: `${engine} · ${a.kind !== 'gateway' ? '官方登录' : needsBaseUrl(a.protocol) ? '按量付费的网关 / API key' : 'API key'}`
      })
    }
    // 有对应的账号记录时不再单列一条:两条是同一份登录、同一份额度。
    if (ENGINES[runtime].ownLogin && !ownLoginAccount(runtime, accounts)) out.push(ownLoginChoice(runtime))
  }
  if (current && !out.some((c) => c.key === pickKey(current))) {
    const a = accounts.find((x) => x.id === current.accountId)
    const engine = ENGINES[current.runtime].label
    out.push(
      current.accountId
        ? { ...current, key: pickKey(current), name: a?.name ?? `${current.accountId}(已不存在)`, short: a?.short ?? '?', engine, desc: `${engine} · 这个账号它用不了` }
        : ownLoginChoice(current.runtime)
    )
  }
  return out
}

/**
 * 这个引擎此刻用哪个账号:链上第一个**它用得了**的(下层在前),都没有就用这个引擎的全局默认,
 * 再没有就是它自己的登录(`''`,有对应账号记录时回那条记录的 id)。
 *
 * 协议对不上的跳过而不是硬用:项目先钉了 Claude 账号、后来改绑到 Codex 节点时,那条钉子还在盘上。
 * 找不到的 id **不**跳过 —— 账号被删了就该报「账号不存在」,悄悄换成另一份额度更糟。
 */
export function engineAccountId(
  runtime: HarnessRuntime,
  chain: ReadonlyArray<string | undefined>,
  cfg: Pick<ModelConfig, 'accountId' | 'engineAccounts'>,
  accounts: readonly Account[]
): string {
  const fits = (id: string): boolean => {
    const a = accounts.find((x) => x.id === id)
    return !a || usable(runtime, a)
  }
  const pinned = chain.find((id) => id !== undefined && (id === '' ? ENGINES[runtime].ownLogin : fits(id)))
  if (pinned !== undefined) return pinned
  const preset = runtime === 'claude-code' ? cfg.accountId : cfg.engineAccounts?.[runtime]
  if (preset && fits(preset)) return preset
  return ownLoginAccount(runtime, accounts)?.id ?? accounts.find((a) => !ENGINES[runtime].ownLogin && usable(runtime, a))?.id ?? (runtime === 'claude-code' ? cfg.accountId : '')
}

/** 本机上跑这个引擎的那台节点:默认那台对得上就用它,否则第一台。 */
export function localNodeOf(runtime: HarnessRuntime, harnesses: readonly Harness[]): Harness | undefined {
  const local = harnesses.filter((h) => h.runtime === runtime && h.location !== 'remote')
  // Claude 的后台小会话恒走内建那台(它的层就是「本机节点」那一层),不跟着别的本机 Claude 节点跑。
  if (runtime === 'claude-code') return local.find((h) => h.id === LOCAL_CLAUDE_HARNESS_ID)
  return local.find((h) => h.isDefault) ?? local[0]
}

/**
 * 默认引擎 = 默认节点的引擎。后台小会话恒在本机,所以默认节点在 VM 上时,本机也有这个引擎的节点
 * 才算数;本机没有它、或者压根没标默认 → Claude Code。
 */
export function defaultEngine(harnesses: readonly Harness[]): HarnessRuntime {
  const d = harnesses.find((h) => h.isDefault)
  return d && ENGINES[d.runtime].implemented && localNodeOf(d.runtime, harnesses) ? d.runtime : 'claude-code'
}

/** 槽位上钉的是什么。没钉 / 钉的引擎这台机器上没有节点 → undefined(跟随默认)。 */
export function slotPick(slot: SlotLayer | undefined, harnesses: readonly Harness[], accounts: readonly Account[]): EnginePick | undefined {
  if (!slot) return undefined
  const { accountId } = slot
  const account = accounts.find((a) => a.id === accountId)
  // 老存档只有账号:引擎取第一个吃这种协议的(原来只可能是 Claude)。
  const runtime = slot.runtime ?? (accountId === undefined ? undefined : account ? runtimeOfAccount(account) : 'claude-code')
  if (!runtime || !ENGINES[runtime].implemented) return undefined
  if (runtime !== 'claude-code' && !localNodeOf(runtime, harnesses)) return undefined
  return { runtime, ...(accountId ? { accountId } : {}) }
}

export interface BackgroundTarget {
  runtime: HarnessRuntime
  /** `''` = 引擎自己的登录。 */
  accountId: string
  /** 这一格自己钉的(false = 跟随默认)。 */
  pinned: boolean
  /**
   * 拿去起引擎的那条节点记录。账号和节点自己的一样时就是节点本身;不一样时是派生的一条
   * (id 带 `~账号`,不落盘)—— 引擎进程按 id 缓存,换账号不会顶掉节点上正在跑的对话。
   */
  harness?: Harness
}

/** 一个后台槽位实际由谁跑:槽位钉的 → 默认引擎。设置页显示的和主进程执行的都是这一个答案。 */
export function backgroundTarget(input: {
  slot: SlotLayer | undefined
  cfg: Pick<ModelConfig, 'accountId' | 'engineAccounts'>
  harnesses: readonly Harness[]
  accounts: readonly Account[]
}): BackgroundTarget {
  const { slot, cfg, harnesses, accounts } = input
  const pick = slotPick(slot, harnesses, accounts)
  const runtime = pick?.runtime ?? defaultEngine(harnesses)
  const node = localNodeOf(runtime, harnesses)
  // 明确选了「自己的登录」(钉了引擎、没带账号)就不再往节点 / 全局找,只认它自己那份。
  const own = pick && !pick.accountId ? (ownLoginAccount(runtime, accounts)?.id ?? (ENGINES[runtime].ownLogin ? '' : undefined)) : undefined
  const accountId = engineAccountId(runtime, [pick?.accountId ?? own, node?.layer?.accountId], cfg, accounts)
  return {
    runtime,
    accountId,
    pinned: pick !== undefined,
    ...(node ? { harness: nodeWithAccount(node, accountId, cfg, accounts) } : {})
  }
}

/** 同一台节点换个账号跑(见 {@link BackgroundTarget.harness})。账号没变就原样返回。 */
export function nodeWithAccount(node: Harness, accountId: string, cfg: Pick<ModelConfig, 'accountId' | 'engineAccounts'>, accounts: readonly Account[]): Harness {
  if (engineAccountId(node.runtime, [node.layer?.accountId], cfg, accounts) === accountId) return node
  return { ...node, id: `${node.id}~${accountId || 'own'}`, layer: { ...node.layer, accountId } }
}
