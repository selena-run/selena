// ─────────────────────────────────────────────────────────────────────────────
// 全局层的配置存储 + SDK options 组装 —— MAIN PROCESS ONLY.
// ─────────────────────────────────────────────────────────────────────────────
//
// 设计文档 之后,「用哪个服务 / 令牌 / 各槽位模型名」搬去了
// `main/account-store.ts`(账号是被引用的独立实体)。这个文件只剩**全局层**三样
// (`accountId`/`permissions`/`compactWindow`,住 `userData/model-config.json`,明文)+
// 把「全局层 ← 某台引擎的节点层」合出**实际生效配置**、再组装成 SDK 的 `Options` 这段逻辑。
//
// 磁盘与 IPC 两条入口都过 `coerceModelConfig()`:来的一切都是 UNTRUSTED,坏数据降级到默认、
// **绝不抛**(口径同 store.ts)。
//
// ⚠️ **`settingSources` 恒 `[]`**(§2.2 砍掉了「跟随系统 ~/.claude/settings.json」那一档)。
//    这个文件不再导出组装它的函数 —— 唯一两个调用点(主对话 `createSession` / 能力探测
//    `probeCapabilities`)直接在 `agent.ts` 里写死 `settingSources: []`,不必再跨模块问一次
//    "这台引擎的配置来源是不是 system"(那个问题从此没有意义)。

import { readFileSync } from 'fs'
import { createWriter, quarantineCorrupt } from './store-file'
import { claudeCodeExecutable } from './sdk-binary'
import { resolvedAgentShell } from './agent-shell'
import { cachedShellEnv } from './shell-env'
import { app } from 'electron'
import { join } from 'path'
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionRules } from '../shared/perm-rules'
import type { GatePerms } from './permission-core'
import { coercePermRules, MAX_PERM_RULES } from '../shared/perm-rules'
import type { ModelConfig, ModelSlot, ModelStatus } from '../shared/model-config'
import type { Account } from '../shared/account'
import { backgroundTarget, engineAccountId, localNodeOf, nodeWithAccount, type BackgroundTarget } from '../shared/engine-binding'
import { isHarnessRuntime } from '../shared/engines'
import { describeGatewayError } from '../shared/gateway-http'
import { needsBaseUrl, slotDefaultModel } from '../shared/account'
import { LOCAL_CLAUDE_HARNESS_ID, type Harness, type HarnessRuntime } from '../shared/harness'
import type { ResolvedLayer } from '../shared/settings-bindings'
import { resolveMain, resolveSlot } from '../shared/settings-bindings'
import { notifyIfPermsChanged, notifyPermsChanged } from './agent-perm-events'
import { harnessRecord, listHarnessRecords } from './harness-store'
import { projectLayer } from './projects'
import { type BackgroundSlot, slotLayer } from './slot-bindings'
import { accountRecord, accountTokenStatus, getAccountToken, listAccounts, setAccountToken } from './account-store'
import {
  DEFAULT_MODEL_CONFIG,
  MODEL_SLOT_META,
  coerceCompactWindow,
  defaultModelConfig
} from '../shared/model-config'
import { coerceSuggestPauseAt } from '../shared/prompt-suggest-gate'

/**
 * 搬去了 `shared/model-config.ts`(每台引擎的节点层覆盖也要夹一次,不能只有 main 有)。
 * 这里 re-export 是为了让既有调用点(含 `model-config.test.ts`)的 import 路径不动 ——
 * 它本来就是这个模块对外的一部分。
 */
export { coerceCompactWindow }

/** 我们注入给子进程的标识(所有调用点统一,便于服务端识别来源)。 */
const CLIENT_APP = 'Selena/0.0.0'

function configPath(): string {
  return join(app.getPath('userData'), 'model-config.json')
}

// ── coerce(纯函数,可单测)────────────────────────────────────────────────────

/** 磁盘/IPC 来的全局层兜底。缺账号 id → 默认订阅账号;名单走共享 coerce。 */
export function coerceModelConfig(raw: unknown): ModelConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const cfg = defaultModelConfig()
  if (typeof o['accountId'] === 'string' && o['accountId'].trim()) cfg.accountId = o['accountId'].trim().slice(0, 64)
  cfg.permissions = coercePermRules(o['permissions'])
  cfg.compactWindow = coerceCompactWindow(o['compactWindow'])
  cfg.suggestPauseAt = coerceSuggestPauseAt(o['suggestPauseAt'])
  // 只认布尔 true:这是一道放行开关,坏值一律当关。
  cfg.crossAccountResume = o['crossAccountResume'] === true
  const engineAccounts = coerceEngineAccounts(o['engineAccounts'])
  if (engineAccounts) cfg.engineAccounts = engineAccounts
  return cfg
}

/** 各引擎的全局默认账号。Claude 的不在这儿(它是 `accountId`);一条都没有 → undefined,盘上不留空对象。 */
function coerceEngineAccounts(raw: unknown): ModelConfig['engineAccounts'] {
  const out: NonNullable<ModelConfig['engineAccounts']> = {}
  for (const [runtime, id] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (!isHarnessRuntime(runtime) || runtime === 'claude-code') continue
    if (typeof id === 'string' && id.trim()) out[runtime] = id.trim().slice(0, 64)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 槽位 → 模型 id;空 = 不传 `Options.model`。
 *
 * ⚠️ 这不是"跟随某个默认",是**把决定权交给 Claude Code 自己**——SDK 类型注释原话
 * "Defaults to the CLI default model"。这条路对 `kind:'subscription'` 恰好安全(CLI 内置
 * 兜底解析出来就是官方 Opus,官方地址认得);对 `kind:'gateway'` 是**实测会炸的**:真凭据
 * 打过一次 LLM 网关,`model:"claude-opus-5"` → `400 Invalid model name`(§3.2b:网关命名
 * 空间里压根没有官方名)。往后接别的 harness(非 Anthropic CLI 的那种)大概率也没有
 * "内置默认"这回事,同一类问题还会再犯。
 *
 * ⇒ 调用方(`modelFor`)在 `kind:'gateway'` 且这里返回 `undefined` 时,该先问一句
 * {@link modelUnconfiguredWarning},别让这条 `undefined` 直接淌到 SDK 那层变成一次 400。
 */
export function resolveModel(account: Account, slot: ModelSlot): string | undefined {
  const m = account.models[slot]?.trim()
  if (m) return m
  // 「待办排期」不配 = 跟「秘书」(见 MODEL_SLOT_META 那一格的注释)。
  if (slot === 'schedule') {
    const b = account.models.butler?.trim()
    if (b) return b
  }
  // 几个小槽位兜一个便宜默认 —— 见 `DEFAULT_SMALL_MODEL` 的头注(2026-09-18 修的静默回归:
  // 那个常量在账号重构之后变成了死代码,四个槽位不配就落到 CLI 默认的 Opus,7 倍成本)。
  // 判定本身在 shared(`slotDefaultModel`),设置页那一格要按同一份口径显示,别在这儿抄一遍。
  return slotDefaultModel(account.kind, slot)
}

/**
 * 这个账号+槽位组合发出去会不会大概率 400——**只对 `kind:'gateway'` 判定**,订阅账号"不配"
 * 是安全的(见 {@link resolveModel} 的注释,CLI 内置兜底能用)。查的是**这一格实际会用的引擎和账号**
 * (后台槽位可能钉在别的引擎上)。返回 `null` = 没事,
 * 返回一句人话 = 调用方该在这句话真正发出去之前拦下来,而不是让网关的 400 被静默吞掉。
 *
 * ⚠️ **这个函数只判断"要不要拦",不负责怎么拦**——主对话(`agent-ipc.ts` 的 `runTurn`)会话
 * 还没建就直接 `broadcast` 一条 notice、不建会话;后台调用方(classify/
 * run-naming/butler-session/suggestions/butler-briefing)各自
 * "从不抛,失败退化成空结果"的既有契约不能破,只在自己的日志里留一句可查的话。
 */
export function modelUnconfiguredWarning(slot: ModelSlot, opts: ResolveOpts & { runtime?: HarnessRuntime } = {}): string | null {
  const account = opts.slot ? slotAccount(opts.slot, opts.runtime) : effectiveAccount(opts)
  if (!account || account.kind !== 'gateway' || acceptsNoModel(account)) return null
  if (resolveModel(account, slot)) return null
  const label = MODEL_SLOT_META.find((s) => s.id === slot)?.name ?? slot
  return `账号「${account.name}」的「${label}」还没配置模型——网关不认"不指定"这个默认值,大概率会报错。去设置页 → 模型 → 「各处用哪个模型」选一个。`
}

/** 连的是官方服务(OpenAI 官方 API、只收官方 key 的 Cursor):引擎自己的默认模型名在那儿就是真名,不指定没问题。别的网关各有各的命名空间。 */
function acceptsNoModel(account: Account): boolean {
  return !needsBaseUrl(account.protocol) || /^https:\/\/api\.openai\.com(\/|$)/i.test(account.baseUrl ?? '')
}

/**
 * 后台槽位的账号。`runtime` = 实际要落到的引擎和槽位选的不是同一个时传(秘书「继续」一段在另一个引擎上
 * 说的旧对话),那时按那个引擎自己的默认账号算。
 */
function slotAccount(slot: BackgroundSlot, runtime?: HarnessRuntime): Account | undefined {
  const t = backgroundTargetFor(slot)
  if (!runtime || runtime === t.runtime) return accountRecord(t.accountId)
  if (runtime === 'claude-code') return effectiveAccount({ slot })
  const node = localNodeOf(runtime, listHarnessRecords())
  return node ? accountRecord(nodeAccountId(node)) : undefined
}

// ── env 组装(纯函数,可单测)──────────────────────────────────────────────────

/**
 * 组装子进程 env。填了服务地址(网关账号)→ 注入 `ANTHROPIC_BASE_URL` + 令牌;订阅账号(没有
 * 服务地址)→ **显式删掉**那三个键(§9.2 的真 bug:曾经只写不删,shell 里 export 过的话切回订阅
 * 会静默继续走那个网关,界面上没有任何提示)。
 *
 * ⚠️ **注入 AUTH_TOKEN 时必须摘掉 `ANTHROPIC_API_KEY`**:CLI 的优先级是 API_KEY > AUTH_TOKEN,
 * 环境里若有旧 key(用户 shell 里 export 过),不摘掉它会**悄悄压过**用户在 Selena 里配的令牌 ——
 * 表现为"我明明配了网关却还在走官方账号",极难自查。这行别删。
 */
export function buildSdkEnv(
  account: Account | undefined,
  token: string | null,
  baseEnv: NodeJS.ProcessEnv,
  compactWindow: number,
  opts: { agentShell?: string | null; crossAccountResume?: boolean } = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP }
  // 设置→模型「换账号后接着聊」,默认关(为什么要有它、哪些情况会被拦见 ModelConfig.crossAccountResume)。
  // 关 = 不表态:不注入,也不删继承来的同名变量(同下面 agentShell / compactWindow)。
  if (opts.crossAccountResume) env['CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'] = '1'
  // 设置→扩展「agent 命令用的 shell」(shared/agent-shell.ts)。CLI 的 Bash 工具按
  // `CLAUDE_CODE_SHELL` > `$SHELL` > 自动检测 选 shell。只给**已解析、可执行**的绝对路径:
  // 配错的值交给 CLI 也只会被它退回自动检测,警告进的是 stderr,人看不到 —— 不如不给,
  // 设置页上那行 `problem` 才是人看得到的地方。
  // 没配 = 不表态:不注入,也**不删**继承来的同名变量(同 compactWindow 的 0)。
  if (opts.agentShell) env['CLAUDE_CODE_SHELL'] = opts.agentShell
  // auto-compact 窗口。这个 env 在 CLI 里**优先级最高**(env > settings > 实验 > 模型默认 > auto),
  // 所以它不受 `settingSources: []` 影响 —— env 和 settingSources 是 SDK Options 的两个独立字段。
  //
  // ⚠️ 只能写**纯整数**。CLI 的解析是 `UNe()` → `parseInt`,写 '150k' 会变成 150,再被
  // `Math.max(100000, …)` 静默抬成 100K —— 表现为「我明明设了 150K 却在 67K 就压」,极难自查。
  //
  // 0 = 不表态:不注入,也**不删**继承自 shell 的同名变量(这个键从来没有"删"的语义)。
  if (compactWindow > 0) env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = String(compactWindow)
  const baseUrl = account?.baseUrl?.trim()
  if (baseUrl) {
    env['ANTHROPIC_BASE_URL'] = baseUrl
    if (token) {
      env['ANTHROPIC_AUTH_TOKEN'] = token
      delete env['ANTHROPIC_API_KEY']
    }
  } else {
    // 订阅账号(或网关账号但没填地址):三个键**都要删**,不能只删 API_KEY —— 见文件头 §9.2。
    delete env['ANTHROPIC_BASE_URL']
    delete env['ANTHROPIC_AUTH_TOKEN']
    delete env['ANTHROPIC_API_KEY']
  }
  return env
}

// ── 存储(全局层)──────────────────────────────────────────────────────────────

let cache: ModelConfig | null = null

/**
 * 单实例、整份覆写(不需要 `rebase`)——`setModelConfig` 落盘前必先 `getModelConfig()` 把
 * `cache` 填成非 null,`schedule()` 真正触发时 `cache` 恒非 null,`?? defaultModelConfig()`
 * 只是给类型兜底,不是真会走到的分支。
 */
const writer = createWriter(configPath, () => cache ?? defaultModelConfig())

/**
 * model-config.json **存在但读不出来**时给人看的说明(null = 正常,含"文件不存在")。
 *
 * 以前三种读失败一律 `catch → defaultModelConfig()` 并缓存:坏 JSON / 没权限时「永不允许」名单
 * 静默清空(fail-open),下一次随便改个设置(或权限卡上点「永久允许」)就用默认值把原文件整份
 * 覆写掉,连 `.corrupt` 都不留(optimization-review-2026-12-22 0-5)。现在:
 *   * 不存在 → 默认值,照常缓存、照常写;
 *   * 读不出来 / 坏内容 → 默认值但**不缓存**(每次现读,人修好或删掉文件立即恢复,不用重启)、
 *     **不许写回**(setModelConfig 拒写),坏内容先原样留一份 `.corrupt`;
 *     `getAgentPermissions` 把这句说明挂到名单上,权限闸据此把本来放行的调用改成要确认。
 */
let unreadable: string | null = null
/** 已留过 `.corrupt` 的那份坏内容(每次现读,同一份只留一次,免得每次工具调用都拷一遍)。 */
let quarantined: string | null = null

/** 当前全局层配置(内存缓存 —— `getAgentPermissions()` 每次工具调用都会问一次)。 */
export function getModelConfig(): ModelConfig {
  if (cache) return cache
  const path = configPath()
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return settle(defaultModelConfig())
    if (!unreadable) console.error(`[model-config] ${path} 读不出来,先按默认值跑、不写回:`, err)
    unreadable = `设置文件 ${path} 读不出来(${code ?? String(err)}),「永不允许」名单暂时不知道是什么,所以每次操作都先问你。修好这个文件的权限后立即恢复。`
    return defaultModelConfig()
  }
  let raw: unknown
  let bad: unknown = null
  try {
    raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad = new Error('内容不是 JSON 对象')
  } catch (err) {
    bad = err
  }
  if (bad) {
    if (quarantined !== text) {
      quarantined = text
      quarantineCorrupt(path, bad)
    }
    unreadable = `设置文件 ${path} 内容坏了(原样备份在同目录的 .corrupt),「永不允许」名单暂时不知道是什么,所以每次操作都先问你。修好或删掉这个文件后立即恢复(删掉 = 回到默认设置)。`
    return defaultModelConfig()
  }
  return settle(coerceModelConfig(raw))
}

/**
 * 读出来了,进缓存。之前读不出来的话通知一声:VM 上正在跑的会话手里还是「每次都问」的那一份,而
 * `unreadable` 那句答应的是「修好后立即恢复」。放到微任务里发 —— 此刻正在别人的一次读取当中。
 */
function settle(config: ModelConfig): ModelConfig {
  cache = config
  if (unreadable) queueMicrotask(notifyPermsChanged)
  unreadable = null
  return config
}

/** 合并写入(渲染层给的是 partial)。返回落盘后的完整配置。 */
export function setModelConfig(patch: unknown): ModelConfig {
  const cur = getModelConfig()
  // 文件在但读不出来:拿默认值合并后写回 = 把人原来的配置(含「永不允许」)整份抹掉。拒写,
  // 原样返回(设置页会弹回旧值);恢复办法在 `unreadable` 那句里。
  if (unreadable) {
    console.error('[model-config] 设置文件读不出来,拒绝覆写:', unreadable)
    return cur
  }
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  const merged = coerceModelConfig({
    accountId: 'accountId' in p ? p['accountId'] : cur.accountId,
    permissions: 'permissions' in p ? p['permissions'] : cur.permissions,
    // 这不是 `{...cur, ...p}` —— 加字段必须在这里也加一行,否则 patch 里带了新字段会被安静丢掉。
    compactWindow: 'compactWindow' in p ? p['compactWindow'] : cur.compactWindow,
    suggestPauseAt: 'suggestPauseAt' in p ? p['suggestPauseAt'] : cur.suggestPauseAt,
    crossAccountResume: 'crossAccountResume' in p ? p['crossAccountResume'] : cur.crossAccountResume,
    engineAccounts: 'engineAccounts' in p ? p['engineAccounts'] : cur.engineAccounts
  })
  cache = merged
  // 写盘失败也保留内存态(createWriter 内部的 writeJsonAtomic 自己吞异常,会自动重试几次),
  // 下次改动或退出前的 flushAllStores() 再补。
  writer.schedule()
  notifyIfPermsChanged(cur.permissions, merged.permissions) // cache 已经是新值了
  return merged
}

// ── 给调用点用的出口 ────────────────────────────────────────────────────────────

/** 渲染层能看到的状态(**不含令牌值**)。 */
export function modelStatus(): ModelStatus {
  const config = getModelConfig()
  const tok = accountTokenStatus(config.accountId)
  return { config, hasToken: tok.hasToken, secureStorage: tok.secureStorage }
}

/** 存全局默认账号的令牌。设置页那条 IPC 走这里。 */
export function setGatewayToken(token: unknown): boolean {
  return setAccountToken(getModelConfig().accountId, token)
}

/**
 * 解析链的入口(§2.3,两条链**分开写、别合并**):
 *  · 主对话 = `projectId` → `harnessId`(项目所在节点)→ 全局。
 *  · 后台槽位 = `slot` → 本机节点(`builtin local` 的 `layer`)→ 全局。
 * 传 `slot` 就是后台槽位那条链(`main` 不进 `bySlot`,§10.5),这时 `projectId`/`harnessId`
 * 会被忽略 —— 两条链不相干,同时传两个是调用方的 bug,不是"更精确地指定"。
 */
export interface ResolveOpts {
  /** 主对话:这段会话属于哪个项目(取项目层覆盖)。 */
  projectId?: string
  /** 主对话:这段会话跑在哪台引擎上(取"项目所在节点"的节点层覆盖)。 */
  harnessId?: string
  /** 后台槽位:哪一个槽位(取槽位层覆盖 + 本机节点覆盖)。传了这个就是后台槽位那条链。 */
  slot?: BackgroundSlot
  /**
   * 主对话的**会话层**放行名单(§6.5.7)——`PersistedTab.layer?.perm`,只对这一段对话
   * 生效。没有槽位那条链(后台小会话不属于任何 tab)。只并进 `perm`,不影响 accountId/
   * compactWindow(它们在开会话那一刻就定死,会话层给不出真的)。
   */
  sessPerm?: PermissionRules
}

/**
 * 两条链共用的合并结果:账号(替换)+ 压缩窗口(替换)+ 工具名单(⊕ 并集)。导出给
 * `ipc-context.ts` 用 —— 远程会话的 `SessionConfig.compactWindow`/`.permissions` 要同一次算出,
 * 不能各自调一遍(那样两者可能落到不同的层)。
 */
export function resolvedFor(opts: ResolveOpts): ResolvedLayer {
  const global = getModelConfig()
  if (opts.slot) {
    // 这条链答的恒是「**Claude** 来跑这一格时用什么」(sdkEnvOptions / modelFor):槽位钉在别的引擎上、
    // 这一次却退回 Claude 时,那边的账号不许流进 Claude SDK。这一格实际由谁跑问 backgroundTargetFor。
    const slot = slotLayer(opts.slot)
    const localNode = harnessRecord(LOCAL_CLAUDE_HARNESS_ID)?.layer
    const pinned = !slot?.runtime || slot.runtime === 'claude-code' ? slot?.accountId : undefined
    return { ...resolveSlot(global, { slot, localNode }), accountId: engineAccountId('claude-code', [pinned, localNode?.accountId], global, listAccounts()) }
  }
  const harness = harnessRecord(opts.harnessId)
  const project = opts.projectId ? projectLayer(opts.projectId) : undefined
  return {
    ...resolveMain(global, { project, node: harness?.layer }, opts.sessPerm),
    // 账号按项目所在节点的**引擎**挑:全局默认每个引擎一份,协议对不上的钉子跳过。`''` = 引擎自己的登录。
    accountId: engineAccountId(harness?.runtime ?? 'claude-code', [project?.accountId, harness?.layer?.accountId], global, listAccounts())
  }
}

/** 这个后台槽位实际由哪个引擎、哪台节点、哪个账号跑(槽位钉的 → 默认引擎)。 */
export function backgroundTargetFor(slot: BackgroundSlot): BackgroundTarget {
  return backgroundTarget({ slot: slotLayer(slot), cfg: getModelConfig(), harnesses: listHarnessRecords(), accounts: listAccounts() })
}

/** 这台节点自己(不看项目)用哪个账号。`''` = 引擎自己的登录。 */
export function nodeAccountId(harness: Harness): string {
  return engineAccountId(harness.runtime, [harness.layer?.accountId], getModelConfig(), listAccounts())
}

/** 这个项目在这台节点上用的那条引擎记录:项目层另钉了账号就是派生的一条(见 {@link nodeWithAccount})。 */
export function nodeForProject(harness: Harness, projectId: string | undefined): Harness {
  const { accountId } = resolvedFor({ harnessId: harness.id, ...(projectId ? { projectId } : {}) })
  return nodeWithAccount(harness, accountId, getModelConfig(), listAccounts())
}

/**
 * **实际生效的账号记录**(§1.1④ 拆掉 `builtin local` 三重身份之后,这是"全局默认令牌宿主"
 * 那重身份的替身)。找不到(账号被删了/账号表读盘失败)→ `undefined`,调用方按"没配好服务"处理
 * (等价于订阅档官方地址,`buildSdkEnv` 对 `undefined` 账号的行为和"没有 baseUrl"一致)。
 */
export function effectiveAccount(opts: ResolveOpts = {}): Account | undefined {
  return accountRecord(resolvedFor(opts).accountId)
}

/**
 * 所有 `query()` 都用它:服务地址 / 令牌 / 模型兜底 + 客户端标识。
 *
 * ⚠️ **这条 env 只作用于本机起的子进程。** 远程引擎的执行节点在 VM 里跑,用的是**它自己进程的
 *    env**(`harness/node/headless-query-driver.ts` 靠 `CLAUDE_CODE_OAUTH_TOKEN`)—— mac 这边组
 *    的 env 到不了那边。所以远程引擎上的节点层覆盖今天**不生效**,设置页对远程引擎只给一行
 *    说明、不给编辑器(存了没人读比不给更糟)。
 *
 * ⚠️ 顺带把 `pathToClaudeCodeExecutable` 也带上了 —— 名字上它不属于 "env",放这儿纯粹是因为
 *    这是唯一一个**所有 `query()` 都会经过**的地方。不带的话 SDK 会自己找那个二进制,而它
 *    在 Linux 上分辨 glibc/musl 用的是 `process.report.getReport()`:Electron 主进程里实测
 *    每次 1.7~3.6 秒的**同步**阻塞,而且每次 `query()` 都重来一遍。全文在 sdk-binary.ts 文件头。
 *
 * ⚠️ `mcpServersDelivery: 'initialize'` 也是同一个理由放这儿。默认的 `'argv'` 把 stdio/SSE/HTTP
 *    server 整份塞进一个 `--mcp-config` 参数,`buildMcpServers` 解出来的密钥(`env`/`headers`)
 *    就躺在子进程命令行上 —— 别的用户 `ps`/`/proc/<pid>/cmdline` 读得到,采集命令行的安全代理也会
 *    带走。`'initialize'` 改走 stdin 上的 initialize 请求。前提是 CLI 不低于 SDK 自带的那份,
 *    上面那个二进制路径恰好就是自带的。实测(0.3.332):argv 模式下 token 出现在 claude 进程
 *    argv 里、initialize 下不出现;坏配置(命令不存在 / URL 非法 / type 非法)两种模式都只是那一个
 *    server failed,会话照常。进程内 server(`createSdkMcpServer`)不受这个选项影响。
 *    节点侧(headless-query-driver.ts)不经这里,在那边各写一份;sdk-binary.test.ts 的扫源码闸
 *    两边都钉着。
 *
 * ⚠️ `settingsDelivery: 'initialize'` 同一类:内联 `settings`(agent.ts 的 `flagSettings()`)默认
 *    走 `--settings` 上命令行。今天那份里没有密钥(只有 ultracode/enableWorkflows),
 *    所以这条不是补漏洞,是 0.3.345 起"不设置"被标成 deprecated、下一步默认就改成 initialize ——
 *    显式写上,省得哪天 SDK 换默认值时行为悄悄变。同样要求 CLI ≥ 2.1.327(自带那份满足,旧 CLI
 *    会在启动时报 unknown option 退出);和 `extraArgs` 里自己塞 `--settings`、`--bg`、`--sdk-url`
 *    不兼容 —— 今天的 extraArgs 只有 `replay-user-messages`。initialize 下第一句 prompt 和
 *    `applyFlagSettings()` 等控制请求都会等 CLI 确认收到 settings 才发。
 */
export function sdkEnvOptions(
  opts: ResolveOpts = {}
): Pick<Options, 'env' | 'pathToClaudeCodeExecutable' | 'mcpServersDelivery' | 'settingsDelivery'> {
  const r = resolvedFor(opts)
  const account = accountRecord(r.accountId)
  const token = account ? getAccountToken(account.id) : null
  const { base, agentShell } = agentShellEnvBase(resolvedAgentShell(), cachedShellEnv(), process.env)
  return {
    env: buildSdkEnv(account, token, base, r.compactWindow, { ...opts, agentShell, crossAccountResume: getModelConfig().crossAccountResume }),
    pathToClaudeCodeExecutable: claudeCodeExecutable(),
    mcpServersDelivery: 'initialize',
    settingsDelivery: 'initialize'
  }
}

/**
 * 换了 agent shell 时子进程该拿的那份 base env。**纯函数**,单测打这儿。
 *
 * CLI 的 Bash 工具每条命令都会先套一层它从 **所选 shell 的 rc** 拍下的快照:zsh 读 `~/.zshrc`、
 * bash 读 `~/.bashrc`。这台 mac 上 PATH 的大头在 `.zshrc` 里(`/usr/local/bin` 前置、conda、
 * jenv、perl5),而 `~/.bashrc` 不存在。2026-12-17 在他 mac 上模拟 CLI 的两种取法:
 *
 * | Bash 工具用的 shell | node                         | python3                       |
 * | ------------------- | ---------------------------- | ----------------------------- |
 * | zsh(今天)          | /usr/local/bin/node v26.15.0 | /opt/miniconda3/bin/python3   |
 * | bash,只给 CLAUDE_CODE_SHELL | /opt/homebrew/bin/node v25.2.1 | /usr/bin/python3 |
 *
 * 也就是说光换 shell 不是"语法换了",是**换了一个 node / python**。所以和 run_on_host 那一路
 * 同一个分工(shell-env.ts 的 `overrideArgv`):**环境取自人的登录 shell**(`$SHELL -i -l` 那份
 * 缓存,含 `.zshrc`),bash 只负责执行。带不过来的只有 shell 函数和 alias(`conda activate`
 * 这类),变量全在。
 *
 * 缓存没热(启动后头一秒内建的会话)就**不换**:bash + 一份没有 `.zshrc` 的 PATH 比留在 zsh
 * 更坏 —— 前者是悄悄换了二进制,后者至少是今天的行为。会话活多久就保持多久,下一个新会话自然换上。
 * 没配 agent shell 时什么都不动(不并登录环境),逐字节等同以前。
 */
export function agentShellEnvBase(
  shell: string | null,
  loginEnv: Record<string, string> | null,
  processEnv: NodeJS.ProcessEnv
): { base: NodeJS.ProcessEnv; agentShell: string | null } {
  if (!shell || !loginEnv) return { base: processEnv, agentShell: null }
  return { base: { ...processEnv, ...loginEnv }, agentShell: shell }
}

/** 槽位对应的模型(空 = 不传,跟随默认)。账号解析同 {@link sdkEnvOptions}。 */
export function modelFor(slot: ModelSlot, opts: ResolveOpts = {}): string | undefined {
  const account = effectiveAccount(opts)
  return account ? resolveModel(account, slot) : undefined
}

/**
 * 主对话的工具名单(permission.ts 的 getter —— 每次工具调用现读,改完立即生效)。
 *
 * `opts` 同 {@link ResolveOpts}:传了 `projectId`/`harnessId` 就把项目层/节点层的名单也
 * ⊕ 并集进来(§6.5.2)。不传 = 纯全局(秘书/后台槽位 —— 它们各自的名单走
 * `main/butler.ts`/`main/slot-bindings.ts`,不经这条口子)。
 */
export function getAgentPermissions(opts: ResolveOpts = {}): GatePerms {
  const perm = !opts.projectId && !opts.harnessId && !opts.slot && !opts.sessPerm ? getModelConfig().permissions : resolvedFor(opts).perm
  // 两条支路都先读过全局层(resolvedFor 里第一句就是 getModelConfig),`unreadable` 此刻是新的。
  // 各层名单是并集,全局那副不知道 = 合并结果的 deny 也不全,所以带不带项目层都要挂。
  return unreadable ? { ...perm, unreadable } : perm
}

/**
 * 权限卡上「永久允许」按下时,把那一条规则追加进「额外放行」并落盘 —— 之后所有会话
 * (含重启后)都不再为它弹窗。返回落盘后的名单。
 *
 * 走 `setModelConfig` 而不是直接改缓存,所以 `coercePermRules` 的清洗与上限照常生效;
 * 已存在(去重后同一条)时是空操作。规则字符串由 main 侧的 `describeToolCall` 算出,
 * 渲染层给不出 —— 见 agent.ts 的 `allow-persist` 分支。
 */
export function addAgentAllowRule(rule: string): PermissionRules {
  return addAgentAllowRules([rule])
}

/**
 * 一次追加多条(多段 Bash 命令的「永久允许」每段一条,见 permission-core 的 `bashPersistRules`)。
 * 只写一次盘、只发一次名单变更通知(→ 只推一次 set-perms),不是逐条调上面那个。
 */
export function addAgentAllowRules(rules: readonly string[]): PermissionRules {
  const cur = getModelConfig().permissions
  const fresh = freshAllowRules(cur.allow, rules)
  if (fresh.length === 0) return cur
  // **全有或全无**。名单满了还照写的话,`coercePermRules` 会按条数上限把**末尾**(= 刚加的这几条)
  // 静默截掉 —— 2026-12-18 实测:名单停在 40 条,之后每一次「永久允许」都是白点,卡片照样放行
  // 这一次,下一次照样弹,哪儿都看不出来。写一半更糟(多段 Bash 只记住前几段,下次还是要问)。
  // 弹卡之前 ipc-context 已经用 agentAllowOverflow 把按钮收掉了;走到这儿还放不下,只剩
  // "卡挂着的时候名单被别处写满了"这一种,由调用方告诉人没记上。
  if (cur.allow.length + fresh.length > MAX_PERM_RULES) return cur
  return setModelConfig({ permissions: { allow: [...cur.allow, ...fresh], deny: cur.deny } }).permissions
}

/** 这批规则里名单上还没有的那几条(去重,保持顺序)。 */
function freshAllowRules(cur: readonly string[], rules: readonly string[]): string[] {
  return rules.filter((r, i) => typeof r === 'string' && r !== '' && !cur.includes(r) && rules.indexOf(r) === i)
}

/**
 * 把这批规则写进全局「额外放行」会超出上限几条(0 = 放得下,包括"本来就都在名单上")。
 * 权限卡弹出之前用它决定给不给「永久允许」那颗按钮 —— 放不下的按钮点了等于没点。
 */
export function agentAllowOverflow(rules: readonly string[]): number {
  const cur = getModelConfig().permissions.allow
  return Math.max(0, cur.length + freshAllowRules(cur, rules).length - MAX_PERM_RULES)
}

/**
 * 用户是否把 Selena 指向了自建服务(有服务地址)。
 *
 * 给 `auth:precheck` 用:那个启发式原本只看 `~/.claude.json` 的 oauthAccount 和 env 里的
 * key/token —— 而"只用自建网关、压根没登录过 Claude Code"的用户现在是合法场景,不排除掉
 * 就会被误判成未登录、白弹一次登录引导。真实认证仍由第一次 query 证明(预检从不拦人)。
 */
export function gatewayConfigured(): boolean {
  return Boolean(effectiveBaseUrl())
}

/**
 * 当前真正生效的服务地址('' = 官方 / 已登录的 Claude Code)。给出错提示用。
 * `opts` 同 {@link sdkEnvOptions} —— 卡住时那句提示要报**这段会话真在用**的那个地址,
 * 报全局那个会把人指去改一格不相干的设置。
 */
export function effectiveBaseUrl(opts: ResolveOpts = {}): string {
  return effectiveAccount(opts)?.baseUrl ?? ''
}

/**
 * 探一下这个服务地址通不通(设置页「测试连接」)。
 *
 * 为什么必须有这个:地址填错时 CLI 子进程会**活着静默重试** —— 不报错、不退出、stderr 全空
 * (已实测),对话界面只会「思考中…」无限转。会话里有看门狗兜底(agent.ts),但**最好的时机是
 * 保存地址的那一刻**就告诉用户连不上。
 *
 * 判定口径:**任何 HTTP 响应都算通**(401/403/404 都说明地址是活的、只是鉴权或路径不同);
 * 只有 DNS/连接/超时/证书这类传输层失败才算不通。不带令牌请求 —— 探活不需要,也就没有泄露面。
 *
 * 打的是服务地址本身(不带令牌)。不打 `v1/models`:那条要鉴权,不带令牌时的 401 会把"地址通"和
 * "令牌不对"混成一件事;令牌对不对是另一次探测的事(账号卡「刷新模型目录」那个按钮,401 会在那边
 * 单独报出来)。也不打哪一家网关自己的探活端点 —— 核心只认 Anthropic 兼容这一层。
 */
export async function testGateway(rawUrl: unknown): Promise<{ ok: boolean; message: string }> {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!url) return { ok: false, message: '还没有填服务地址。' }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, message: '这不是一个合法的网址,要以 http:// 或 https:// 开头。' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: '只支持 http:// 或 https:// 的地址。' }
  }
  try {
    const res = await fetch(parsed, { method: 'GET', signal: AbortSignal.timeout(5_000), redirect: 'manual' })
    return res.ok
      ? { ok: true, message: '连上了 —— 这个地址活着。' }
      : { ok: true, message: `连上了(HTTP ${res.status})—— 地址是活的。令牌对不对,点「刷新模型目录」才知道。` }
  } catch (err) {
    return { ok: false, message: describeGatewayError(err) }
  }
}

/** 默认配置(设置页「恢复默认」用)。 */
export { DEFAULT_MODEL_CONFIG }
