// 插件面板的名单:从主进程取,并让每个打开的项目的常驻标签跟上它(对账规则在 plugin-tabs.ts)。
import { useEffect, useLayoutEffect, useState } from 'react'
import type { PluginPanelView } from '../../shared/plugins'
import type { RightTab } from './chat-types'
import { reconcilePluginTabs, type ClosedPanels } from './plugin-tabs'
import { CODE_ID } from './project-strip'
import { disposeRightTab } from './right-tabs'

export interface UsePluginPanelsDeps {
  /** 盘上的「关过的」读回来了。在那之前对账,会把他关过的又摆出来。 */
  ready: boolean
  openProjectIds: readonly string[]
  pinnedTabs: Record<string, RightTab[]>
  setPinnedTabs: (projectId: string, next: RightTab[]) => void
  closed: ClosedPanels
  rightSelOf: (projectId: string) => string | null
  selectRightSurface: (projectId: string, sel: string | null) => void
}

export function usePluginPanels(d: UsePluginPanelsDeps): PluginPanelView[] {
  const [views, setViews] = useState<PluginPanelView[]>([])
  useEffect(() => {
    let seq = 0
    let gone = false
    const load = (): void => {
      const n = ++seq
      window.api.plugins.panels().then(
        (v) => {
          if (!gone && n === seq) setViews(v)
        },
        (e: unknown) => console.error('取插件面板名单失败', e)
      )
    }
    const off = window.api.plugins.onPanelsChanged(load)
    load()
    return () => {
      gone = true
      off()
    }
  }, [])

  // ⚠️ 用 layout effect:普通 effect 会晚一拍,中间他点了关闭的话,拿旧的「关过的」一对账又把标签加回来了。
  const { ready, openProjectIds, pinnedTabs, closed } = d
  useLayoutEffect(() => {
    if (!ready) return
    for (const pid of openProjectIds) {
      const cur = pinnedTabs[pid] ?? []
      const { list, dropped } = reconcilePluginTabs(cur, views.filter((v) => v.projectId === pid), closed[pid] ?? [])
      if (list === cur) continue
      // 是程序撤的,不是他关的:不记「关过的」,也不进 ⌃⇧T 的栈。
      for (const rt of dropped) {
        disposeRightTab(rt)
        if (d.rightSelOf(pid) === rt.id) d.selectRightSurface(pid, CODE_ID)
      }
      d.setPinnedTabs(pid, list)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rightSelOf / 两个写口每次渲染都是新的,不该触发对账
  }, [ready, openProjectIds, pinnedTabs, closed, views])

  return views
}
