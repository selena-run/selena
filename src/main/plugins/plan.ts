// 纯函数:扫到的插件 + 启用状态 → 每个插件该不该跑、为什么不跑、按什么顺序跑。
//
// 不碰文件系统、不碰进程。manager.ts 每次扫描 / 开关 / 安装后都重算一遍,和上一次的 runList 比,
// 不一样才重启宿主。

import { compareVersions, engineProblem, type PluginManifest, type PluginProblem, type PluginSource } from '../../shared/plugins'

export interface Discovered {
  /** 清单有效时 = manifest.id;无效时 = 目录名(设置页总得有个东西叫它)。 */
  id: string
  dir: string
  source: PluginSource
  manifest?: PluginManifest
  manifestErrors?: string[]
  /** 清单要的插件 API 比这个 Selena 新(ManifestCheck.needsUpdate):先说这句,`manifestErrors` 当原文。 */
  needsUpdate?: string
}

export interface PlanInput {
  discovered: Discovered[]
  /** 用户的开关。没有记录的:内置默认开,其余默认关(手动丢进目录的不自动跑)。 */
  enabled: Record<string, boolean>
  platform: string
  apiVersion: string
  /**
   * 宿主在加载它时崩过,这一段里不再自动加载(手动重启宿主 / 开关一下清掉)。键是插件 id;`dir` = 崩的是哪一份,
   * 同 id 换成另一份在用时不算它的账。
   */
  quarantine: ReadonlyMap<string, { dir: string; problem: PluginProblem }>
}

export interface PlannedPlugin {
  d: Discovered
  enabled: boolean
  /** 有值 = 不跑。 */
  problem?: PluginProblem
  /** 同一个 id 有另一份在用,这一份不加载。`next` = 在用的那份拿掉之后换成它。 */
  shadowed?: { next: boolean }
}

export interface Plan {
  plugins: PlannedPlugin[]
  /** 要交给宿主的,依赖在前。 */
  runOrder: Discovered[]
}

/** 列出来的顺序(也是没有依赖关系时的加载顺序)。用哪一份不看它,看 {@link byPreference}。 */
const SOURCE_RANK: Record<PluginSource, number> = { dev: 0, installed: 1, builtin: 2 }

/** 这台机器跑不了它的原因(只看插件 API 版本和平台)。 */
export function hostProblem(m: PluginManifest, apiVersion: string, platform: string): PluginProblem | null {
  const e = engineProblem(m.engines.selena, apiVersion)
  if (e) return { kind: 'engine', message: e }
  if (m.platforms && !m.platforms.includes(platform as never)) return { kind: 'platform', message: `只支持 ${m.platforms.join(' / ')},这台是 ${platform}` }
  return null
}

/** 这一份自己跑不了的原因:清单读不出来,或者这台机器不行。 */
function ownProblem(d: Discovered, apiVersion: string, platform: string): PluginProblem | null {
  if (d.manifest) return hostProblem(d.manifest, apiVersion, platform)
  const detail = (d.manifestErrors ?? []).join('\n')
  return d.needsUpdate ? { kind: 'engine', message: d.needsUpdate, detail } : { kind: 'manifest', message: '清单无效,没法加载', detail }
}

/**
 * 同一个 id 的几份里用哪份,排第一的就是:本地目录(正在开发的那份)→ 这台能跑的 → 版本高的 → 已安装的。
 *
 * 自带的也参加比:更新 Selena 带来了更新的自带版本时,以前装过的旧版不该一直压着它。
 */
export function byPreference(copies: readonly Discovered[], apiVersion: string, platform: string): Discovered[] {
  const runs = (d: Discovered): number => (ownProblem(d, apiVersion, platform) ? 0 : 1)
  const from = (d: Discovered, s: PluginSource): number => (d.source === s ? 1 : 0)
  return [...copies].sort(
    (a, b) =>
      from(b, 'dev') - from(a, 'dev') ||
      runs(b) - runs(a) ||
      compareVersions(b.manifest?.version ?? '', a.manifest?.version ?? '') ||
      from(b, 'installed') - from(a, 'installed') ||
      a.dir.localeCompare(b.dir)
  )
}

export function isEnabled(d: Discovered, enabled: Record<string, boolean>): boolean {
  const v = enabled[d.id]
  return typeof v === 'boolean' ? v : d.source === 'builtin'
}

export function planPlugins(input: PlanInput): Plan {
  // ① 同一个 id 只留一份,其余列出来但标成没在用。
  const ranked = new Map<string, Discovered[]>()
  for (const d of byPreference(input.discovered, input.apiVersion, input.platform)) ranked.set(d.id, [...(ranked.get(d.id) ?? []), d])
  const sorted = [...input.discovered].sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source] || a.dir.localeCompare(b.dir))
  const planned: PlannedPlugin[] = []
  for (const d of sorted) {
    const rank = ranked.get(d.id)!.indexOf(d)
    if (rank === 0) {
      planned.push({ d, enabled: isEnabled(d, input.enabled) })
      continue
    }
    const why = ownProblem(d, input.apiVersion, input.platform)
    planned.push({ d, enabled: false, shadowed: { next: rank === 1 }, ...(why ? { problem: why } : {}) })
  }

  const live = planned.filter((p) => !p.shadowed)

  // ② 自身条件:清单 / 开关 / 版本 / 平台 / 隔离。
  for (const p of live) {
    // 清单读不出来的关着也要说;读得出来的,开着才说。
    if (!p.enabled && p.d.manifest) continue
    const crashed = input.quarantine.get(p.d.id)
    const why = ownProblem(p.d, input.apiVersion, input.platform) ?? (crashed?.dir === p.d.dir ? crashed.problem : null)
    if (why) p.problem = why
  }

  // ③ 依赖:必须存在、启用、自己没问题。反复收敛到不动点(A 依赖 B 依赖 C,C 坏了两层都要倒)。
  const byLiveId = new Map(live.map((p) => [p.d.id, p]))
  let changed = true
  while (changed) {
    changed = false
    for (const p of live) {
      if (!p.enabled || p.problem || !p.d.manifest) continue
      for (const r of p.d.manifest.requires ?? []) {
        const dep = byLiveId.get(r)
        let why: string | null = null
        if (!dep) why = `依赖的插件 ${r} 没装`
        else if (!dep.enabled) why = `依赖的插件 ${r} 没启用`
        else if (dep.problem) why = `依赖的插件 ${r} 起不来(${dep.problem.message})`
        if (why) {
          p.problem = { kind: 'requires', message: why }
          changed = true
          break
        }
      }
    }
  }

  // ④ 拓扑排序。剩下排不进去的就是成环。
  const runnable = live.filter((p) => p.enabled && !p.problem && p.d.manifest)
  const runOrder: Discovered[] = []
  const done = new Set<string>()
  let progress = true
  while (progress) {
    progress = false
    for (const p of runnable) {
      if (done.has(p.d.id)) continue
      if ((p.d.manifest!.requires ?? []).every((r) => done.has(r))) {
        done.add(p.d.id)
        runOrder.push(p.d)
        progress = true
      }
    }
  }
  for (const p of runnable) {
    if (!done.has(p.d.id)) p.problem = { kind: 'requires', message: `依赖成环:${(p.d.manifest!.requires ?? []).filter((r) => !done.has(r)).join(', ')}` }
  }

  return { plugins: planned, runOrder }
}

/** 谁 requires 了 id(只数在用的那几份,清单要读得出来)。 */
export function dependentsOf(id: string, plugins: readonly PlannedPlugin[]): string[] {
  return plugins.filter((p) => !p.shadowed && p.d.manifest?.requires?.includes(id)).map((p) => p.d.id)
}
