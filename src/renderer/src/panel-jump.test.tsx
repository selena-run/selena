// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginInfo, PluginPanelAt, PluginPanelView } from '../../shared/plugins'
import { PANEL_JUMP_MS, panelStep, usePanelJump, whyOff, type PanelGoal, type PanelJumpNow } from './panel-jump'

const AT: PluginPanelAt = { plugin: 'rel', panel: 'main', projectId: 'p2' }
const view = (o: Partial<PluginPanelView> = {}): PluginPanelView => ({ ...AT, title: '发布', glyph: '🚀', name: '发布', fit: 'yes', live: true, ...o })
const goal = (o: Partial<PanelGoal> = {}): PanelGoal => ({ ...AT, id: 1, asked: true, arrived: true, late: false, off: null, ...o })
const now = (o: Partial<PanelJumpNow> = {}): PanelJumpNow => ({ ready: true, pid: 'p2', projectIds: ['p1', 'p2'], views: [view()], hasTab: () => false, ...o })
const noteOf = (g: PanelGoal, n: PanelJumpNow): string => {
  const s = panelStep(g, n)
  return s.do === 'explain' ? s.note : `(${s.do})`
}

describe('panelStep', () => {
  it('★ 已经在那个项目里:适用、手动、说不准的都直接打开', () => {
    for (const fit of ['yes', 'manual', 'unknown'] as const) {
      const v = view({ fit })
      expect(panelStep(goal(), now({ views: [v] }))).toEqual({ do: 'open', view: v })
    }
  })

  it('★ 不在那个项目:先打开它,叫过一次就等;到过又走了就作罢', () => {
    const away = now({ pid: 'p1' })
    expect(panelStep(goal({ asked: false, arrived: false }), away).do).toBe('project')
    expect(panelStep(goal({ arrived: false }), away).do).toBe('wait')
    expect(panelStep(goal(), away).do).toBe('drop')
    expect(noteOf(goal({ arrived: false, late: true }), away)).toContain('没能打开')
  })

  it('认的是那个插件、那个面板、那个项目', () => {
    for (const o of [{ plugin: 'x' }, { panel: 'x' }, { projectId: 'p1' }]) expect(panelStep(goal(), now({ views: [view(o)] })).do).toBe('wait')
  })

  it('★ 判为不适用:说原因;他自己开着这个标签就照样打开', () => {
    const v = view({ fit: 'no', reason: '没有 git remote' })
    expect(noteOf(goal(), now({ views: [v] }))).toContain('「发布」判断当前项目不适用:没有 git remote。')
    expect(panelStep(goal(), now({ views: [v], hasTab: () => true })).do).toBe('open')
  })

  it('还没齐的先等,到点了再定:还在判的打开,没跑的、没有的说原因', () => {
    const checking = now({ views: [view({ fit: 'checking' })] })
    const down = now({ views: [view({ live: false })] })
    const none = now({ views: [] })
    for (const n of [checking, down, none, now({ ready: false }), now({ projectIds: [] })]) expect(panelStep(goal(), n).do).toBe('wait')
    const late = goal({ late: true })
    expect(panelStep(late, checking).do).toBe('open')
    expect(noteOf(late, down)).toContain('没在运行')
    expect(noteOf(late, none)).toContain('没有通知里说的那个面板')
    expect(panelStep(late, now({ ready: false })).do).toBe('drop')
  })

  it('项目没了、插件停了:不等,当场说', () => {
    expect(noteOf(goal(), now({ projectIds: ['p1'] }))).toContain('不在项目列表里')
    expect(noteOf(goal({ off: '停用着' }), now({ views: [view({ live: false })] }))).toBe('停用着')
  })

  it('whyOff:正在起来的不算停', () => {
    const p = (state: PluginInfo['state']): PluginInfo => ({ state }) as PluginInfo
    expect(whyOff(undefined)).toContain('卸载')
    expect(whyOff(p('disabled'))).toContain('停用')
    expect(whyOff(p('failed'))).toContain('没起来')
    expect(whyOff(p('starting'))).toBeNull()
    expect(whyOff(p('active'))).toBeNull()
  })
})

describe('usePanelJump', () => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  let root: Root
  let jump: (at: PluginPanelAt) => void
  let state: PluginInfo['state']
  const openProject = vi.fn()
  const open = vi.fn()
  const explain = vi.fn()
  const IDS = ['p1', 'p2', 'p3']
  const NONE: PluginPanelView[] = []
  function Probe({ pid, views }: { pid: string; views: readonly PluginPanelView[] }): null {
    jump = usePanelJump({ ready: true, pid, projectIds: IDS, views, hasTab: () => false, openProject, open, explain })
    return null
  }
  const render = (pid: string, views: readonly PluginPanelView[] = NONE): void => act(() => root.render(<Probe pid={pid} views={views} />))
  const go = (at = AT): Promise<void> => act(async () => jump(at))

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    state = 'active'
    ;(window as unknown as { api: unknown }).api = { plugins: { list: async () => ({ plugins: [{ id: 'rel', state }] }) } }
    root = createRoot(document.createElement('div'))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
  })

  it('★ 项目没开:打开一次、切过去、名单到了才打开面板,之后不再动', async () => {
    render('p1')
    await go()
    expect(openProject.mock.calls).toEqual([['p2']])
    render('p2')
    expect(open).not.toHaveBeenCalled()
    const v = view()
    render('p2', [v])
    expect(open.mock.calls).toEqual([[v]])
    render('p1', [view()])
    render('p2', [view()])
    act(() => void vi.advanceTimersByTime(PANEL_JUMP_MS))
    expect(open).toHaveBeenCalledTimes(1)
    expect(openProject).toHaveBeenCalledTimes(1)
    expect(explain).not.toHaveBeenCalled()
  })

  it('★ 切到了又自己走开:名单后到也不拽回来', async () => {
    render('p1')
    await go()
    render('p2')
    render('p3')
    render('p2', [view()])
    act(() => void vi.advanceTimersByTime(PANEL_JUMP_MS))
    expect(open).not.toHaveBeenCalled()
    expect(explain).not.toHaveBeenCalled()
  })

  it('插件停用着:不用等到点,切过去就说原因', async () => {
    state = 'disabled'
    render('p2', [view({ live: false })])
    await go()
    expect(explain.mock.calls).toEqual([['rel', expect.stringContaining('停用')]])
  })

  it('等的时候又点了一条:去后点的;前一条的到点不算在它头上', async () => {
    render('p2')
    await go()
    act(() => void vi.advanceTimersByTime(PANEL_JUMP_MS - 1000))
    await go({ ...AT, panel: 'log' })
    act(() => void vi.advanceTimersByTime(2000))
    expect(explain).not.toHaveBeenCalled()
    const v = view({ panel: 'log' })
    render('p2', [view(), v])
    expect(open.mock.calls).toEqual([[v]])
  })
})
