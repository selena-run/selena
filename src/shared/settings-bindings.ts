// ─────────────────────────────────────────────────────────────────────────────
// 四层解析链 —— 设计文档 §2.3 / §6.5.6。
// ─────────────────────────────────────────────────────────────────────────────
//
// 账号 / 压缩阈值 / 放行名单共用同一条链,但**三种合并语义不是一回事**(这份文档唯一真正要
// 想清楚的地方):
//   · accountId / compactWindow —— **替换**,最近的一层赢(一个会话只走一家服务、一个压缩窗口)。
//   · 放行名单 —— **⊕ 并集**:allow/deny 都并进上层的集合里,deny 压 allow。方向永远是"下层
//     只能更严",而 allow 也走并集是刻意的(见 shared/perm-rules.ts 的 unionPermRules)。
//
// MCP 开关(∩ 交集语义)不在这个文件里 —— 那需要"这台节点上有没有这个服务器"这份能力位
// (§6.5.3),是 P2.5/P4 的工作,加的时候另开一条链,不要硬塞进这里的替换/并集两选一。
//
// 两条链,**分开写、别合并**(§2.3):
//   主对话   = 项目.layer ?? 项目所在节点.layer ?? 全局默认
//   后台槽位 = 槽位.layer ?? 本机节点.layer ?? 全局默认   ← 恒在本机,与项目无关
//
// `main` 槽位刻意不进 `bySlot`(§6:两条链会打架,而且用户已经拍板 main 不允许单独钉账号,
// 只能通过项目/节点间接决定,见 设计文档 §10.5)。

import type { PermissionRules } from './perm-rules'
import { unionPermRules } from './perm-rules'
import type { ModelConfig } from './model-config'
// `LayerSettings` 就是 P1 已经建好的 `HarnessLayer`(accountId 替换 / compactWindow 替换 /
// permissions 并集)—— 项目层、槽位层复用同一个形状,不另造一个几乎一样的类型。
// MCP/opsMode(∩ 交集语义)不在这个形状里,见文件头那段。
import type { HarnessLayer } from './harness'
import { coerceHarnessLayer, mergeNodeLayer } from './harness'

export type LayerSettings = HarnessLayer
export { coerceHarnessLayer as coerceLayerSettings, mergeNodeLayer as mergeLayer }

/**
 * 替换语义的核心:**第一个有定义的值赢**。
 *
 * ⚠️ 不能写成 `a ?? b ?? c`:`compactWindow: 0`(显式关闭压缩)和 `''`(显式清空)都是合法的
 * "这一层设过"的值,`??` 会把它们当成"没设"直接穿透到下一层——那正是 `71b9d3f` commit message
 * 里记过的坑(`typeof === 'number'` 让 `NaN` 穿过了意图,是同一类问题的另一种写法)。
 */
export function firstDefined<T>(...vals: Array<T | undefined>): T | undefined {
  for (const v of vals) if (v !== undefined) return v
  return undefined
}

/** 某个槽位/主对话**实际生效**的三样东西。 */
export interface ResolvedLayer {
  accountId: string
  compactWindow: number
  /** 全局 ⊕ 链上每一层的并集(deny 压 allow 由调用方的匹配管线负责,这里只管"集合并起来")。 */
  perm: PermissionRules
}

/**
 * 把一条**近→远**排列的覆盖链(不含全局)合出最终生效值。`base` 就是全局层
 * (`ModelConfig`,SettingsBindings.global 的今天形态)。
 *
 * accountId / compactWindow 只认链上**第一个**给了值的层(替换);permissions 是链上
 * **每一层**都并进去(并集,和顺序无关)。这是这份链路唯一的合并算法,`resolveMain`/
 * `resolveSlot` 都只是喂给它不同的层。
 */
export function resolveChain(chain: Array<LayerSettings | undefined>, base: ModelConfig): ResolvedLayer {
  let accountId: string | undefined
  let compactWindow: number | undefined
  let perm = base.permissions
  for (const layer of chain) {
    if (accountId === undefined && layer?.accountId !== undefined) accountId = layer.accountId
    if (compactWindow === undefined && layer?.compactWindow !== undefined) compactWindow = layer.compactWindow
    if (layer?.permissions) perm = unionPermRules(perm, layer.permissions)
  }
  return {
    accountId: accountId ?? base.accountId,
    compactWindow: compactWindow ?? base.compactWindow,
    perm
  }
}

/**
 * 主对话链:**会话 → 项目 → 项目所在节点 → 全局**(§6.5.7)。`main` 槽位没有 `bySlot`
 * 那一层(§10.5)。
 *
 * `sessPerm` 是第四层 —— **只有放行名单**,类型上就限住了它不带 accountId/compactWindow/mcp
 * (真值挂在 `PersistedTab.layer?.perm` 上,见 shared/store.ts 那边的注释:账号/压缩阈值在开
 * 会话那一刻就随子进程定死,会话层给不出真的)。它不是一份 `LayerSettings`,所以不能直接扔进
 * `resolveChain` 的链数组里 —— 单独并进最终结果,和 `resolveChain` 对 `perm` 的算法（⊕ 并集）
 * 完全一致,只是省了为它凑一个假的 `LayerSettings` 外壳。
 */
export function resolveMain(
  base: ModelConfig,
  layers: { project?: LayerSettings; node?: LayerSettings },
  sessPerm?: PermissionRules
): ResolvedLayer {
  const r = resolveChain([layers.project, layers.node], base)
  return sessPerm ? { ...r, perm: unionPermRules(r.perm, sessPerm) } : r
}

/**
 * 后台槽位链:**槽位 → 本机节点 → 全局**。恒在本机、与当前项目无关(§2.3)——
 * 秘书/建议卡/分类…这 7 个槽位不属于任何项目,谈不上"在哪台引擎上"。
 */
export function resolveSlot(base: ModelConfig, layers: { slot?: LayerSettings; localNode?: LayerSettings }): ResolvedLayer {
  return resolveChain([layers.slot, layers.localNode], base)
}
