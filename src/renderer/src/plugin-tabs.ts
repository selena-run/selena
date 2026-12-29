// 插件面板的标签:哪些该在、哪些该撤,以及「在这个项目上关过」的记忆(方案
// 设计文档 §3.2)。纯函数,不碰 React 也不碰主进程。
import type { PluginPanelRef, PluginPanelView } from '../../shared/plugins'
import type { RightTab } from './chat-types'

export type PluginTab = Extract<RightTab, { kind: 'plugin' }>

/** 项目 id → 他亲手关掉过的面板标签 id。这些不再自动出现,从「打开插件面板」打开就取消。 */
export type ClosedPanels = Record<string, string[]>

/** 一个项目里一个面板只有这一个 id,所以开不出两份。 */
export const pluginTabId = (p: PluginPanelRef): string => `plugin:${p.plugin}/${p.panel}`

export function pluginTabOf(v: PluginPanelView, manual: boolean): PluginTab {
  return {
    id: pluginTabId(v),
    kind: 'plugin',
    title: v.title,
    glyph: v.glyph,
    at: { plugin: v.plugin, panel: v.panel, projectId: v.projectId },
    ...(manual ? { manual: true } : {})
  }
}

/** 不算插件标签还剩几枚。插件标签是自己冒出来的,「右侧还有没有他打开的东西」不能把它算进去。 */
export const ownTabs = (list: readonly RightTab[]): RightTab[] => list.filter((rt) => rt.kind !== 'plugin')

/**
 * 一个项目的常驻标签和插件报来的名单对一遍账。
 *
 * 「还不知道」和「正在判断」都保持原样:一次取清单失败不该让标签消失。手动打开的也不撤 ——
 * 面板认不出这个项目、要他手工指定的场合全靠它。什么都没变时原样返回 `list`。
 */
export function reconcilePluginTabs(
  list: RightTab[],
  views: readonly PluginPanelView[],
  closed: readonly string[]
): { list: RightTab[]; dropped: PluginTab[] } {
  const byId = new Map(views.map((v) => [pluginTabId(v), v]))
  const dropped: PluginTab[] = []
  let same = true
  const next: RightTab[] = []
  for (const rt of list) {
    if (rt.kind !== 'plugin') {
      next.push(rt)
      continue
    }
    const v = byId.get(rt.id)
    byId.delete(rt.id)
    if (!v || (v.fit === 'no' && !rt.manual)) {
      dropped.push(rt)
      same = false
      continue
    }
    // 判为适用了,就不再是「手动打开的」:以后不适用时该撤。
    const manual = !!rt.manual && v.fit !== 'yes'
    if (rt.title === v.title && rt.glyph === v.glyph && !!rt.manual === manual) next.push(rt)
    else {
      next.push(pluginTabOf(v, manual))
      same = false
    }
  }
  for (const [id, v] of byId) {
    if (v.fit !== 'yes' || closed.includes(id)) continue
    next.push(pluginTabOf(v, false))
    same = false
  }
  return same ? { list, dropped } : { list: next, dropped }
}

/** 记下 / 取消「在这个项目上关过」。没变就原样返回。 */
export function markPanelClosed(all: ClosedPanels, projectId: string, tabId: string, closed: boolean): ClosedPanels {
  const had = all[projectId] ?? []
  if (had.includes(tabId) === closed) return all
  const ids = closed ? [...had, tabId] : had.filter((x) => x !== tabId)
  const { [projectId]: _, ...rest } = all
  return ids.length ? { ...rest, [projectId]: ids } : rest
}

/** 从盘上读回来的,形状不对的丢掉。 */
export function coerceClosedPanels(raw: unknown): ClosedPanels {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ClosedPanels = {}
  for (const [pid, ids] of Object.entries(raw)) {
    if (!Array.isArray(ids)) continue
    const ok = ids.filter((x): x is string => typeof x === 'string' && x.startsWith('plugin:'))
    if (ok.length) out[pid] = [...new Set(ok)]
  }
  return out
}
