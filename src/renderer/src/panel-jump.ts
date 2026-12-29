// 点了插件的通知,去它指名的那个面板(方案 plugin-panel-2026-12-26.md §3.3)。
//
// 不能一步到位:项目可能没打开,切过去要问一趟主进程;面板名单只含打开的项目,打开之后才有它;适不适用还要再问插件。
// 所以记住要去哪,每次有新情况就看一眼走到哪步了。打不开时落到插件详情页,写明原因。
import { useEffect, useRef, useState } from 'react'
import type { PluginInfo, PluginPanelAt, PluginPanelView } from '../../shared/plugins'
import { mineOf } from './plugin-list'

/** 等到这时候还不齐,就按手上有的定。插件进程重启、虚拟机上取 git remote 都要几秒。 */
export const PANEL_JUMP_MS = 10_000

export interface PanelGoal extends PluginPanelAt {
  id: number
  /** 已经叫它打开项目了。 */
  asked: boolean
  /** 已经站在那个项目里了。 */
  arrived: boolean
  late: boolean
  /** 插件没在跑、也不会自己回来:原因。 */
  off: string | null
}
export interface PanelJumpNow {
  /** 盘上的「关过的」读回来了。在那之前打开,会被读回来的盖掉。 */
  ready: boolean
  pid: string
  /** 注册表里的项目。空 = 还没读回来(「日常」总在)。 */
  projectIds: readonly string[]
  views: readonly PluginPanelView[]
  /** 这个面板的标签已经摆着(判为不适用、他自己打开的也算)。 */
  hasTab: (view: PluginPanelView) => boolean
}
export type PanelStep = { do: 'wait' | 'project' | 'drop' } | { do: 'open'; view: PluginPanelView } | { do: 'explain'; note: string }

/** 插件停了的话,为什么。正在起来的不算停。 */
export function whyOff(p: PluginInfo | undefined): string | null {
  if (!p) return '这个插件已经卸载了,打不开通知里说的面板。'
  if (p.state === 'disabled') return '这个插件停用着,打不开通知里说的面板。启用后点「在当前项目打开」。'
  if (p.state === 'failed') return '这个插件没起来,打不开通知里说的面板。'
  return null
}

export function panelStep(g: PanelGoal, now: PanelJumpNow): PanelStep {
  const wait = (note: string): PanelStep => (g.late ? { do: 'explain', note } : { do: 'wait' })
  if (!now.ready || !now.projectIds.length) return g.late ? { do: 'drop' } : { do: 'wait' }
  if (!now.projectIds.includes(g.projectId)) return { do: 'explain', note: '通知里说的那个项目已经不在项目列表里了。' }
  if (now.pid !== g.projectId) {
    // 到过又走了:他自己去别处了,别再把他拽回来。
    if (g.arrived) return { do: 'drop' }
    return g.asked ? wait('通知里说的那个项目没能打开。') : { do: 'project' }
  }
  if (g.off) return { do: 'explain', note: g.off }
  const view = now.views.find((v) => v.plugin === g.plugin && v.panel === g.panel && v.projectId === g.projectId)
  if (!view) return wait('这个插件现在没有通知里说的那个面板。')
  if (!view.live) return wait('这个插件现在没在运行,打不开通知里说的面板。')
  if (view.fit === 'no' && !now.hasTab(view)) {
    const why = view.reason ? `:${view.reason}` : ''
    return { do: 'explain', note: `「${view.title}」判断当前项目不适用${why}。仍要看的话,点「在当前项目打开」。` }
  }
  if (view.fit === 'checking' && !g.late) return { do: 'wait' }
  return { do: 'open', view }
}

export interface PanelJumpDeps extends PanelJumpNow {
  openProject: (id: string) => void
  open: (view: PluginPanelView) => void
  explain: (plugin: string, note: string) => void
}

export function usePanelJump(d: PanelJumpDeps): (at: PluginPanelAt) => void {
  const [goal, setGoal] = useState<PanelGoal | null>(null)
  const seq = useRef(0)
  const { ready, pid, projectIds, views } = d
  /** 只改这几格。整个换掉的话,同一拍里插件状态、到点那两次更新会被盖掉。 */
  const patch = (id: number, p: Partial<PanelGoal>): void => setGoal((g) => (g?.id === id ? { ...g, ...p } : g))

  useEffect(() => {
    if (!goal) return
    const step = panelStep(goal, { ready, pid, projectIds, views, hasTab: d.hasTab })
    if (step.do === 'project') {
      patch(goal.id, { asked: true })
      d.openProject(goal.projectId)
    } else if (step.do !== 'wait') {
      setGoal(null)
      if (step.do === 'open') d.open(step.view)
      else if (step.do === 'explain') d.explain(goal.plugin, step.note)
    } else if (!goal.arrived && pid === goal.projectId) patch(goal.id, { arrived: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 几个函数每次渲染都是新的,不该触发
  }, [goal, ready, pid, projectIds, views])

  return (at) => {
    const id = ++seq.current
    setGoal({ ...at, id, asked: false, arrived: false, late: false, off: null })
    window.api.plugins.list().then(
      (s) => patch(id, { off: whyOff(mineOf(s.plugins, at.plugin)) }),
      (e: unknown) => console.error('取插件状态失败', e)
    )
    setTimeout(() => patch(id, { late: true }), PANEL_JUMP_MS)
  }
}
