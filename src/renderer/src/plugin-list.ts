// 插件管理列表怎么排:同 id 去重、哪几个没起来排最前、有没有更新、已安装的按用途分组。
// 纯函数,不碰 React —— 页面在 plugins-settings.tsx。

import type { MarketEntryView } from '../../shared/plugin-market'
import { compareVersions, PLUGIN_CATEGORIES, type PluginAbout, type PluginInfo } from '../../shared/plugins'

/** 市场条目和本机那份比。`act` = 按钮上的字;`note` = 详情页「版本」后面那句。 */
export function marketStatus(e: MarketEntryView, mine: PluginInfo | undefined): { act?: string; update: boolean; note?: string } {
  if (!e.pick) return { update: false }
  if (!mine) return { act: '安装', update: false }
  const c = compareVersions(e.pick.version, mine.version)
  // 本地开发目录压过已安装的那份(main/plugins/plan.ts):升级装下来也不生效,所以不提。
  if (c > 0)
    return mine.source === 'dev'
      ? { update: false, note: `市场上有 ${e.pick.version};本地目录这份优先,装了也用不上` }
      : { act: `升级到 ${e.pick.version}`, update: true }
  if (c === 0) return { update: false, note: e.latestProblem ? '已是这台能用的最新版' : '已是最新' }
  return { update: false, note: `比市场上的 ${e.pick.version} 新` }
}

/** 市场上有比本机更新的一版,但这台用不了:为什么。没有这回事就是 undefined。 */
export function newerProblem(e: MarketEntryView, mine: PluginInfo | undefined): string | undefined {
  const why = mine ? (e.incompatible ?? e.latestProblem) : e.latestProblem
  return why && compareVersions(e.latest.version, mine?.version ?? '') > 0 ? why : undefined
}

/** 没在用的那一份为什么没用上、怎么换回它。`mine` = 在用的那份,`all` 里要有同 id 的其余几份。 */
export function shadowedNote(p: PluginInfo, mine: PluginInfo, all: readonly PluginInfo[]): string {
  if (p.problem) return `${p.problem.message}。`
  if (mine.source === 'builtin') return '自带的这份版本更高。'
  const out = mine.source === 'dev' ? '移除本地目录后' : '卸载在用的这份后'
  if (p.shadowed?.next) return `${out}会换回它。`
  const next = all.find((x) => x.id === p.id && x.shadowed?.next)
  return next ? `${out}换成的是${next.source === 'builtin' ? '自带' : next.source === 'installed' ? '已安装' : '本地目录'}的 ${next.version}。` : ''
}

/** 同 id 几份里在用的那份;另外几份(带 `shadowed`)不单独占行,写进详情。 */
export function mineOf(plugins: readonly PluginInfo[], id: string): PluginInfo | undefined {
  const all = plugins.filter((p) => p.id === id)
  return all.find((p) => !p.shadowed) ?? all[0]
}

export function dedupe(plugins: readonly PluginInfo[]): PluginInfo[] {
  return plugins.filter((p) => mineOf(plugins, p.id) === p)
}

/**
 * 哪些算「没起来」。开关任何一个插件都会重启整个插件进程,没起来的那几个会先变「启动中」再变回来 ——
 * 这段时间留在原地,不然行会从最上面跳到下面的分组、几百毫秒后又跳回来。
 */
export function failedIds(prev: ReadonlySet<string>, plugins: readonly PluginInfo[]): Set<string> {
  return new Set(plugins.filter((p) => p.state === 'failed' || (p.state === 'starting' && prev.has(p.id))).map((p) => p.id))
}

type Kind = PluginAbout & { capabilities?: readonly string[] }
const OTHER = '其他'

/** 用途分组名。清单没写用途的老插件:带皮肤的归「外观」,别的归「其他」;表外的用途也归「其他」。 */
export function categoryName(m: Kind | undefined): string {
  const id = m?.category ?? (m?.capabilities?.includes('ui.skin') ? 'skin' : undefined)
  return PLUGIN_CATEGORIES.find((c) => c.id === id)?.name ?? OTHER
}

/** 按用途分组,组的顺序照 PLUGIN_CATEGORIES,「其他」在最后;组内按名字排。 */
export function groupByCategory(plugins: readonly PluginInfo[]): { name: string; list: PluginInfo[] }[] {
  return [...PLUGIN_CATEGORIES.map((c) => c.name as string), OTHER]
    .map((name) => ({
      name,
      list: plugins.filter((p) => categoryName(p.manifest) === name).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    }))
    .filter((g) => g.list.length > 0)
}
