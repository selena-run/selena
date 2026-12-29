// @vitest-environment jsdom
//
// 右侧面板 · 预览(P3-1 从 App() 拆出来的第 5 簇)。跟 useTabs.test.tsx 一个路子:真挂载
// createRoot + act(),用一个 Probe 组件把 hook 返回值捞进闭包变量,不引 testing-library。
// `patchTab` 在 Probe 里用一份本地 `useState<Tab[]>` 真实实现(不是空 mock),这样才能
// 断言"某个函数确实改了 rightTabs"而不是只断言它被调用。
//
// 钉的是状态机,不是画面:preview.onError 订阅→previewErrors/fixAttemptsRef 的记账、
// fixPreviewError 的问 AI 措辞、markLoaded/handleLoadLatest/handleLoadHtml/reloadActiveSite/
// openManualUrl 对"当前 site tab"的定位、openLink 的 local/remote 分支与 existing 复用、
// openRunUrl 按 termId 复用 + 切档判据、decidePlan 的批准/驳回分支、openPlanDoc 的
// doc 标签收编、selectRightTab/addSiteTab/closeRightTab/reorderRightTabs/openFileAsTab 这组
// 右侧标签管理。**重点覆盖 `activeSiteIdOf()` 的 `?? rightTabs[0]` 兜底**(`activeRightId`
// 指向一个已经不存在的标签时,应当退回第一个 rightTab,而不是当作"没有 site tab")——
// 这是 useRightPane.ts 编写过程中一度漏掉、自查发现并补上的分支,必须有回归测试钉住。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { PreviewError } from '../../shared/agent'
import type { RunUrlEvent } from '../../shared/api/run'
import type { RightTab, Tab } from './chat-types'
import type { PluginPanelView } from '../../shared/plugins'
import { pluginTabOf } from './plugin-tabs'
import { CODE_ID, normalizeRightSel, PIN_SEP } from './project-strip'

function fixtureTab(id: string, projectId: string, over: Partial<Tab> = {}): Tab {
  return {
    id,
    projectId,
    title: null,
    items: [],
    perms: [],
    asks: [],
    running: false,
    model: '',
    effort: 'high',
    mode: 'edit',
    usage: null,
    startedAt: null,
    rightTabs: [],
    activeRightId: '',
    plan: null,
    sessionId: null,
    todos: [],
    turnActivity: {},
    ...over
  } as Tab
}

let previewErrorCb: ((err: PreviewError) => void) | null = null
const onError = vi.fn((cb: (err: PreviewError) => void) => {
  previewErrorCb = cb
  return () => {
    previewErrorCb = null
  }
})
type PopupEv = { openerViewId: string; viewId: string; url: string; background: boolean }
let popupCb: ((e: PopupEv) => void) | null = null
const onPopupOpened = vi.fn((cb: (e: PopupEv) => void) => {
  popupCb = cb
  return () => {
    popupCb = null
  }
})
let goneCb: ((viewId: string) => void) | null = null
const onViewGone = vi.fn((cb: (viewId: string) => void) => {
  goneCb = cb
  return () => {
    goneCb = null
  }
})
const loadLatest = vi.fn()
const loadFile = vi.fn()
const reload = vi.fn()
const openUrl = vi.fn()
const close = vi.fn()
const respondPermission = vi.fn()
const openExternal = vi.fn()
const panelClose = vi.fn()
const setPanelClosed = vi.fn()

;(window as unknown as { api: unknown }).api = {
  preview: { onError, onPopupOpened, onViewGone, loadLatest, loadFile, reload, openUrl, close },
  agent: { respondPermission },
  browser: { openExternal },
  plugins: { panelClose }
}

const { useRightPane } = await import('./useRightPane')
type UseRightPaneResult = ReturnType<typeof useRightPane>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let latest: UseRightPaneResult | null = null
let currentTabs: Tab[] = []
let pidProp = 'p1'
let activeIdProp = 't1'
let initialTabs: Tab[] = []

/** `rightSel` 的唯一写口(App.tsx 的 `selectRightSurface`)。Probe 里包了一层真写 state 的
 *  实现,这个 spy 只为了断言「被谁用什么参数调过」。 */
const selectRightSurface = vi.fn()
const yieldRightPane = vi.fn(() => true)
const setPreviewOpen = vi.fn()
const pushNotice = vi.fn()
const sendTurn = vi.fn()
const toProjectRel = vi.fn((p: string) => p.replace(/^\//, ''))
/** 跳转栈的采集口。这一簇里只有 `openFileAsTab` 该调它 —— 见 UseRightPaneDeps.noteJump。 */
const noteJump = vi.fn()
/** 「最近打开」的采集口。同上,只有 `openFileAsTab` 该调 —— 见 UseRightPaneDeps.noteFileOpened。 */
const noteFileOpened = vi.fn()
let activeEngineRemoteProp = false
let initialPinnedTabs: Record<string, RightTab[]> = {}
/** 右面板选中态的**初值**——`CODE_ID`(或缺键,归一后同义)= 代码面板占着屏幕,
 *  某个常驻 tab 的 id = 在看常驻区那一枚,`null` = 在看会话区(交给 activeRightId)。 */
let initialRightSel: Record<string, string | null> = {}
let currentPinnedTabs: Record<string, RightTab[]> = {}
let currentRightSel: Record<string, string | null> = {}
/** 模拟"当前挂着的 FilePreviewPane"(2026-09-30,「预览页可编辑」阶段 3)—— 测试里直接摆一份
 *  `{ rid, trySwitchAway }` 就是"这一枚 rid 眼下挂载着一份可能脏的文件预览";不摆(`null`,
 *  默认值)就是"没有挂载的文件预览",行为和这次改动之前完全一样。App.tsx 里的本尊是
 *  `filePreviewGuardRef`/`filePreviewGuardRidRef` 那一对,这儿是它俩在测试里的替身。 */
let mountedFilePreviewGuard: { rid: string; trySwitchAway: () => Promise<boolean> } | null = null
const getFilePreviewGuard = (rid: string): { trySwitchAway: () => Promise<boolean> } | null =>
  mountedFilePreviewGuard && mountedFilePreviewGuard.rid === rid
    ? { trySwitchAway: mountedFilePreviewGuard.trySwitchAway }
    : null
const getMountedFilePreviewGuard = (): { trySwitchAway: () => Promise<boolean> } | null =>
  mountedFilePreviewGuard ? { trySwitchAway: mountedFilePreviewGuard.trySwitchAway } : null

function Probe({ initial }: { initial: Tab[] }): null {
  const [tabs, setTabs] = useState<Tab[]>(initial)
  currentTabs = tabs
  const patchTab = (id: string, fn: (t: Tab) => Tab): void =>
    setTabs((prev) => prev.map((t) => (t.id === id ? fn(t) : t)))
  // pinnedTabs/rightSel 的本尊(App.tsx)也是一份真实 useState + 一个写口——同 patchTab
  // 的道理:要能断言"确实改了状态",不是只断言"被调用过"。
  const [pinnedTabs, setPinnedTabsState] = useState<Record<string, RightTab[]>>(initialPinnedTabs)
  currentPinnedTabs = pinnedTabs
  const setPinnedTabs = (projectId: string, next: RightTab[]): void =>
    setPinnedTabsState((prev) => ({ ...prev, [projectId]: next }))
  const [rightSel, setRightSelState] = useState<Record<string, string | null>>(initialRightSel)
  currentRightSel = rightSel
  const selectRightSurfaceImpl = (projectId: string, sel: string | null): void => {
    selectRightSurface(projectId, sel)
    setRightSelState((prev) => ({ ...prev, [projectId]: sel }))
  }
  // 只做归一——和 App.tsx 的 `rightSelOf` 一模一样。
  const rightSelOf = (projectId: string): string | null => normalizeRightSel(rightSel[projectId])
  latest = useRightPane(pidProp, tabs, activeIdProp, patchTab, {
    rightSel,
    rightSelOf,
    selectRightSurface: selectRightSurfaceImpl,
    yieldRightPane,
    setPreviewOpen,
    pushNotice,
    sendTurn,
    toProjectRel,
    activeEngineRemote: activeEngineRemoteProp,
    noteJump,
    noteFileOpened,
    pinnedTabs,
    setPinnedTabs,
    setPanelClosed,
    getFilePreviewGuard,
    getMountedFilePreviewGuard
  })
  return null
}

// 每次 render() 都是**一次全新挂载**(`key` 递增,`useState` 的初值重新生效)——测试改
// `initialTabs`/`pidProp`/`activeIdProp` 之后必须调它才会生效,不是"复用同一份 state 重渲染"
// (跟 useTabs.test.tsx 的 render() 语义不同,那份是故意保留 state 只换 props)。
let mountKey = 0
function render(): void {
  mountKey += 1
  act(() => root.render(<Probe key={mountKey} initial={initialTabs} />))
}

beforeEach(() => {
  pidProp = 'p1'
  activeIdProp = 't1'
  initialTabs = [fixtureTab('t1', 'p1')]
  activeEngineRemoteProp = false
  initialPinnedTabs = {}
  initialRightSel = {}
  mountedFilePreviewGuard = null
  previewErrorCb = null
  onError.mockClear()
  loadLatest.mockReset()
  loadFile.mockReset()
  reload.mockReset()
  openUrl.mockReset()
  close.mockReset()
  respondPermission.mockReset()
  openExternal.mockReset()
  selectRightSurface.mockClear()
  yieldRightPane.mockClear()
  setPreviewOpen.mockClear()
  pushNotice.mockClear()
  sendTurn.mockClear()
  toProjectRel.mockClear()
  noteJump.mockClear()
  noteFileOpened.mockClear()
  panelClose.mockClear()
  setPanelClosed.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
  render()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useRightPane · 预览里开出来的标签(主进程收养,2026-12-16)', () => {
  const site = (id: string): RightTab => ({ id, kind: 'site', title: '预览', loadedName: null })

  it('★ 插在来源标签紧挨着的右边、切过去,而且**不调 openUrl**(页面已经在那块视图里加载了)', () => {
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1'), site('rt-2')], activeRightId: 'rt-1' })]
    render()
    act(() => popupCb?.({ openerViewId: 'rt-1', viewId: 'pop-1-x', url: 'http://localhost:5173/a', background: false }))
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.rightTabs.map((r) => r.id)).toEqual(['rt-1', 'pop-1-x', 'rt-2'])
    expect(t?.activeRightId).toBe('pop-1-x')
    const rt = t?.rightTabs[1]
    expect(rt?.kind === 'site' ? rt.loadedName : null).toBe('localhost:5173/a')
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('background(⌘点/中键)⇒ 插进去但不切过去', () => {
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1')], activeRightId: 'rt-1' })]
    render()
    act(() => popupCb?.({ openerViewId: 'rt-1', viewId: 'pop-2-x', url: 'http://localhost:1/b', background: true }))
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.rightTabs.map((r) => r.id)).toEqual(['rt-1', 'pop-2-x'])
    expect(t?.activeRightId).toBe('rt-1')
  })

  it('常驻区开的进常驻区,并把选中态指过去', () => {
    initialPinnedTabs = { p1: [site('rt-p')] }
    initialRightSel = { p1: 'rt-p' }
    render()
    act(() => popupCb?.({ openerViewId: 'rt-p', viewId: 'pop-3-x', url: 'http://localhost:1/c', background: false }))
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-p', 'pop-3-x'])
    expect(currentRightSel['p1']).toBe('pop-3-x')
  })

  it('★ 来源标签已经没了 ⇒ 关掉那块视图,不留孤儿', () => {
    render()
    act(() => popupCb?.({ openerViewId: 'rt-gone', viewId: 'pop-4-x', url: 'http://localhost:1/d', background: false }))
    expect(close).toHaveBeenCalledWith('pop-4-x')
  })

  it('页面自己 window.close() ⇒ 摘掉标签、选中态退到左边那个,不再 preview.close(主进程那块已经没了)', () => {
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1'), site('pop-5-x')], activeRightId: 'pop-5-x' })]
    render()
    act(() => goneCb?.('pop-5-x'))
    const t = currentTabs.find((x) => x.id === 't1')
    expect(t?.rightTabs.map((r) => r.id)).toEqual(['rt-1'])
    expect(t?.activeRightId).toBe('rt-1')
    expect(close).not.toHaveBeenCalled()
  })
})

describe('useRightPane · activeSiteIdOf 兜底(回归:漏掉过 ?? rightTabs[0]）', () => {
  it('activeRightId 指向一个已经不存在的标签时,退回第一个 rightTab(而不是 null)', async () => {
    const site: RightTab = { id: 'rt-stale-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: '不存在的-id' })]
    render()
    loadLatest.mockResolvedValue({ name: 'a/b.html' })
    await act(async () => {
      await latest?.handleLoadLatest()
    })
    // markLoaded 落进的是 rightTabs[0](rt-stale-1),不是"找不到就什么都不做"。
    const rt = currentTabs.find((t) => t.id === 't1')?.rightTabs[0]
    expect(rt?.kind === 'site' ? rt.loadedFull : null).toBe('a/b.html')
  })

  it('activeRightId 命中真实标签时正常按命中的那个走', async () => {
    const s1: RightTab = { id: 'rt-a', kind: 'site', title: '预览', loadedName: null }
    const s2: RightTab = { id: 'rt-b', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1, s2], activeRightId: 'rt-b' })]
    render()
    loadLatest.mockResolvedValue({ name: 'x.html' })
    await act(async () => {
      await latest?.handleLoadLatest()
    })
    const tabs = currentTabs.find((t) => t.id === 't1')?.rightTabs
    expect(tabs?.find((r) => r.id === 'rt-a' && r.kind === 'site' && r.loadedFull)).toBeUndefined()
    const hit = tabs?.find((r) => r.id === 'rt-b')
    expect(hit?.kind === 'site' ? hit.loadedFull : null).toBe('x.html')
  })

  it('一个 rightTab 都没有时(none 情形):handleLoadLatest 不发 IPC、markLoaded 系列直接跳过', async () => {
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [], activeRightId: '' })]
    render()
    await act(async () => {
      await latest?.handleLoadLatest()
    })
    expect(loadLatest).not.toHaveBeenCalled()
  })
})

describe('useRightPane · preview.onError 订阅与 fixAttemptsRef 记账', () => {
  it('挂载时只订阅一次', () => {
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('同一个 view 第一次报错才 pushNotice,第二次(同一 viewId)不再重复', () => {
    act(() => previewErrorCb?.({ viewId: 'rt-1', kind: 'load', message: 'boom' }))
    expect(pushNotice).toHaveBeenCalledTimes(1)
    expect(latest?.previewErrors['rt-1']?.message).toBe('boom')
    act(() => previewErrorCb?.({ viewId: 'rt-1', kind: 'load', message: 'boom again' }))
    expect(pushNotice).toHaveBeenCalledTimes(1)
    expect(latest?.previewErrors['rt-1']?.message).toBe('boom again')
  })

  it('fixPreviewError 把报错文本当数据递给 sendTurn,并清掉这条 previewError', () => {
    act(() => previewErrorCb?.({ viewId: 'rt-1', kind: 'console', message: '一个报错' }))
    act(() => latest?.fixPreviewError({ viewId: 'rt-1', kind: 'console', message: '一个报错' }))
    expect(sendTurn).toHaveBeenCalledTimes(1)
    expect(sendTurn.mock.calls[0][0]).toContain('一个报错')
    expect(latest?.previewErrors['rt-1']).toBeUndefined()
  })

  it('连续问同一个签名的报错,fixAttemptsRef 计数递增;签名变了就重置', () => {
    const err = { viewId: 'rt-1', kind: 'console', message: '同一个错' } as const
    act(() => latest?.fixPreviewError(err))
    expect(latest?.fixAttemptsRef.current['rt-1']).toEqual({ sig: 'console:同一个错', count: 1 })
    act(() => latest?.fixPreviewError(err))
    expect(latest?.fixAttemptsRef.current['rt-1']).toEqual({ sig: 'console:同一个错', count: 2 })
    act(() => previewErrorCb?.({ viewId: 'rt-1', kind: 'load', message: '换了个错' }))
    expect(latest?.fixAttemptsRef.current['rt-1']).toBeUndefined()
  })
})

describe('useRightPane · reloadActiveSite / openManualUrl', () => {
  it('reloadActiveSite 清掉旧报错再重载', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-1' })]
    render()
    act(() => previewErrorCb?.({ viewId: 'rt-1', kind: 'load', message: 'x' }))
    act(() => latest?.reloadActiveSite())
    expect(latest?.previewErrors['rt-1']).toBeUndefined()
    expect(reload).toHaveBeenCalledWith('rt-1')
  })

  it('openManualUrl 校验不通过时留一句提示,不发 IPC', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.setManualUrl('不是一个地址'))
    act(() => latest?.openManualUrl())
    expect(openUrl).not.toHaveBeenCalled()
    expect(latest?.previewNote).toContain('只能填本机地址')
  })

  it('openManualUrl 校验通过时装进当前 site 并清空输入框', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.setManualUrl('localhost:4173'))
    act(() => latest?.openManualUrl())
    expect(openUrl).toHaveBeenCalledWith('rt-1', 'http://localhost:4173/', 'p1', 3, true)
    expect(latest?.manualUrl).toBe('')
  })
})

describe('useRightPane · openLink', () => {
  it('远程项目:只翻出面板,不加载', () => {
    activeEngineRemoteProp = true
    render()
    act(() => latest?.openLink('http://localhost:3000'))
    expect(yieldRightPane).toHaveBeenCalled()
    expect(setPreviewOpen).toHaveBeenCalledWith(true)
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('本地项目·复用已有的 site 标签(activeRightId 命中)', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.openLink('http://localhost:5173/page'))
    expect(openUrl).toHaveBeenCalledWith('rt-1', 'http://localhost:5173/page')
    const rt = currentTabs.find((t) => t.id === 't1')?.rightTabs.find((r) => r.id === 'rt-1')
    expect(rt?.kind === 'site' ? rt.loadedName : null).toBe('localhost:5173/page')
  })

  it('本地项目·没有 site 标签时新开一个并置为 active', () => {
    render()
    act(() => latest?.openLink('http://localhost:5173/page'))
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.length).toBe(1)
    expect(tab?.activeRightId).toBe(tab?.rightTabs[0]?.id)
  })

  it('activeRightId 是陈旧 id 时仍能找到已有的 site 标签复用(经 activeSiteIdOf 兜底)', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: '陈旧id' })]
    render()
    act(() => latest?.openLink('http://localhost:5173/page'))
    expect(openUrl).toHaveBeenCalledWith('rt-1', 'http://localhost:5173/page')
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.length).toBe(1) // 没有另开一个
  })

  it('「代码」档占着右面板(rightSel 缺键 = 默认代码档)时,点链接切到会话区,新标签摆到眼前', () => {
    render()
    expect(currentRightSel.p1).toBeUndefined() // 前提:缺键,归一后就是 CODE_ID
    act(() => latest?.openLink('http://localhost:5173/page'))
    expect(selectRightSurface).toHaveBeenCalledWith('p1', null)
    expect(currentRightSel.p1).toBeNull()
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.activeRightId).toBe(tab?.rightTabs[0]?.id)
  })

  it('显式选着「代码」档时同样切走', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-1' })]
    initialRightSel = { p1: CODE_ID }
    render()
    act(() => latest?.openLink('http://localhost:5173/page'))
    expect(currentRightSel.p1).toBeNull()
    expect(openUrl).toHaveBeenCalledWith('rt-1', 'http://localhost:5173/page')
  })

  it('非 localhost 地址交给 openByPref(系统/自定义打开方式),不落进 rightTabs', () => {
    render()
    act(() => latest?.openLink('https://example.com'))
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.length).toBe(0)
    expect(openUrl).not.toHaveBeenCalled()
  })
})

describe('useRightPane · openRunUrl', () => {
  const evt: RunUrlEvent = {
    projectId: 'p1',
    commandId: 'dev',
    label: '调试',
    termId: 'run-p1-dev',
    url: 'http://localhost:3000'
  }

  it('新命令:开一个新 site 标签,项目从没选过档时切到 preview', () => {
    render()
    act(() => latest?.openRunUrl(evt))
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.length).toBe(1)
    expect(tab?.rightTabs[0]).toMatchObject({ kind: 'site', termId: 'run-p1-dev', title: '调试' })
    expect(selectRightSurface).toHaveBeenCalledWith('p1', null)
    expect(openUrl).toHaveBeenCalledWith(tab?.rightTabs[0].id, evt.url, 'p1', 10)
  })

  it('同一个 termId 再来一次:复用同一个标签,不新开', () => {
    render()
    act(() => latest?.openRunUrl(evt))
    const firstId = currentTabs.find((t) => t.id === 't1')?.rightTabs[0]?.id
    act(() => latest?.openRunUrl({ ...evt, label: '调试(重启)' }))
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.length).toBe(1)
    expect(tab?.rightTabs[0].id).toBe(firstId)
    expect(tab?.rightTabs[0]).toMatchObject({ title: '调试(重启)', stopped: false })
  })

  it('这个项目已经选过档(rightMode 有值)时不再抢着切档', () => {
    initialRightSel = { p1: CODE_ID }
    render()
    act(() => latest?.openRunUrl(evt))
    expect(selectRightSurface).not.toHaveBeenCalled()
  })

  it('项目在后台(不是当前 pid)时落到该项目自己的第一条标签', () => {
    initialTabs = [fixtureTab('t1', 'p1'), fixtureTab('t2', 'p2')]
    pidProp = 'p1'
    render()
    act(() => latest?.openRunUrl({ ...evt, projectId: 'p2' }))
    const t2 = currentTabs.find((t) => t.id === 't2')
    expect(t2?.rightTabs.length).toBe(1)
    const t1 = currentTabs.find((t) => t.id === 't1')
    expect(t1?.rightTabs.length).toBe(0)
  })
})

describe('useRightPane · autoPreviewHtml', () => {
  it('加载成功落进目标 tab 的标题;加载失败(null)什么都不做', async () => {
    loadFile.mockResolvedValueOnce({ name: 'a/b/index.html' })
    await act(async () => {
      latest?.autoPreviewHtml('t1', '/proj/a/b/index.html')
      await Promise.resolve()
      await Promise.resolve()
    })
    const rt = currentTabs.find((t) => t.id === 't1')?.rightTabs[0]
    expect(rt?.kind === 'site' ? rt.loadedFull : null).toBe('a/b/index.html')

    loadFile.mockResolvedValueOnce(null)
    const before = currentTabs.find((t) => t.id === 't1')?.rightTabs.length
    await act(async () => {
      latest?.autoPreviewHtml('t1', '/proj/gone.html')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.length).toBe(before)
  })
})

// 批量编辑盖着右侧、又让不开(改到一半的字只活在它里头):在它底下换标签,等它收起来才露出来,
// 看着像自己变的。
describe('useRightPane · 右侧让不开时', () => {
  beforeEach(() => yieldRightPane.mockReturnValue(false))
  afterEach(() => yieldRightPane.mockReturnValue(true))

  const quiet = (): void => {
    expect(yieldRightPane).toHaveBeenCalled()
    expect(setPreviewOpen).not.toHaveBeenCalled()
    expect(selectRightSurface).not.toHaveBeenCalled()
  }

  it('★ 新开预览、打开文件、点标签、看方案、点链接:什么都不动', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: '', plan: { requestId: 'r', decided: null } as never })]
    render()
    const before = currentTabs
    for (const go of [
      () => latest?.addSiteTab(),
      () => latest?.openFileAsTab('/proj/a.ts'),
      () => latest?.selectRightTab('rt-1'),
      () => latest?.selectPinnedRightTab('rt-1'),
      () => latest?.openPlanDoc(),
      () => latest?.openLink('http://localhost:5173')
    ]) {
      yieldRightPane.mockClear()
      act(go)
      quiet()
    }
    expect(currentTabs).toEqual(before)
    expect(openUrl).not.toHaveBeenCalled()
    expect(noteJump).not.toHaveBeenCalled()
  })

  it('★ 找回标签:还留在栈里,让开了再按就回来', () => {
    const file: RightTab = { id: 'rt-f', kind: 'file', title: 'a.ts', path: 'a.ts' }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [file], activeRightId: 'rt-f' })]
    render()
    act(() => latest?.closeRightTab('rt-f'))
    selectRightSurface.mockClear()
    act(() => latest?.reopenRightTab())
    quiet()
    expect(currentTabs[0].rightTabs).toHaveLength(0)
    yieldRightPane.mockReturnValue(true)
    act(() => latest?.reopenRightTab())
    expect(currentTabs[0].rightTabs.map((t) => t.id)).toEqual(['rt-f'])
  })
})

describe('useRightPane · openHtmlMention', () => {
  // ★ 这是它和 autoPreviewHtml 唯一的区别:那边"AI 刚写完,安静备好、不抢面板";这儿是人
  //   主动点的一次链接,不抢面板等于点了没反应。
  it('加载成功:新建 site tab、把它摆到眼前(yieldRightPane/setPreviewOpen/selectRightSurface 都要调),回 true', async () => {
    loadFile.mockResolvedValueOnce({ name: 'a/b/index.html' })
    let ok = false
    await act(async () => {
      ok = await (latest?.openHtmlMention('t1', '/proj/a/b/index.html') ?? Promise.resolve(false))
    })
    expect(ok).toBe(true)
    const tab = currentTabs.find((t) => t.id === 't1')
    const rt = tab?.rightTabs[0]
    expect(rt?.kind === 'site' ? rt.loadedFull : null).toBe('a/b/index.html')
    expect(tab?.activeRightId).toBe(rt?.id)
    expect(yieldRightPane).toHaveBeenCalled()
    expect(setPreviewOpen).toHaveBeenCalledWith(true)
    expect(selectRightSurface).toHaveBeenCalledWith('p1', null)
  })

  // 已经有一个 site tab 时复用它(不新开一个),同 autoPreviewHtml 的 existing 分支。
  it('已经有 site tab 就复用,不新建一个', async () => {
    const site: RightTab = { id: 'rt-old', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site], activeRightId: 'rt-old' })]
    render()
    loadFile.mockResolvedValueOnce({ name: 'x.html' })
    await act(async () => {
      await latest?.openHtmlMention('t1', '/proj/x.html')
    })
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs).toHaveLength(1)
    expect(tab?.rightTabs[0]?.id).toBe('rt-old')
    expect(tab?.activeRightId).toBe('rt-old')
  })

  // ★ 载入失败(最常见:远程项目,preview.loadFile 对它恒回 null)—— 回 false,不摸 rightTabs、
  //   也不抢面板。调用方(App.tsx 的 openFileMentionAt)拿这个 false 退回编辑器。
  it('载入失败(null):回 false,rightTabs 和面板状态都不动', async () => {
    loadFile.mockResolvedValueOnce(null)
    const before = currentTabs.find((t) => t.id === 't1')?.rightTabs.length
    let ok = true
    await act(async () => {
      ok = await (latest?.openHtmlMention('t1', '/proj/gone.html') ?? Promise.resolve(true))
    })
    expect(ok).toBe(false)
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.length).toBe(before)
    expect(yieldRightPane).not.toHaveBeenCalled()
    expect(setPreviewOpen).not.toHaveBeenCalled()
  })

  // runId 指的那条对话已经不在了(标签被关掉了)—— 回 false,不该抛也不该发 IPC。
  it('这条 runId 已经不在 tabs 里 ⇒ 回 false,不发 IPC', async () => {
    let ok = true
    await act(async () => {
      ok = await (latest?.openHtmlMention('已经关掉的', '/proj/a.html') ?? Promise.resolve(true))
    })
    expect(ok).toBe(false)
    expect(loadFile).not.toHaveBeenCalled()
  })
})

describe('useRightPane · decidePlan', () => {
  it('批准:respondPermission({behavior:allow}),mode 变 edit,跳到第一个 site 标签', () => {
    const site: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
    initialTabs = [
      fixtureTab('t1', 'p1', {
        mode: 'plan',
        rightTabs: [site],
        activeRightId: '',
        plan: { requestId: 'req-1', decided: null } as never
      })
    ]
    render()
    act(() => latest?.decidePlan('t1', 'allow'))
    expect(respondPermission).toHaveBeenCalledWith('req-1', { behavior: 'allow' })
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.mode).toBe('edit')
    expect(tab?.activeRightId).toBe('rt-1')
    expect((tab?.plan as { decided: string } | null)?.decided).toBe('allow')
  })

  it('驳回带话:message 原样递给 respondPermission,mode 不变', () => {
    initialTabs = [
      fixtureTab('t1', 'p1', { mode: 'plan', plan: { requestId: 'req-2', decided: null } as never })
    ]
    render()
    act(() => latest?.decidePlan('t1', 'deny', '  换个办法  '))
    expect(respondPermission).toHaveBeenCalledWith('req-2', { behavior: 'deny', message: '换个办法' })
    expect(currentTabs.find((t) => t.id === 't1')?.mode).toBe('plan')
  })

  it('已经决定过的 plan 不再重复响应', () => {
    initialTabs = [
      fixtureTab('t1', 'p1', { plan: { requestId: 'req-3', decided: 'allow' } as never })
    ]
    render()
    act(() => latest?.decidePlan('t1', 'deny'))
    expect(respondPermission).not.toHaveBeenCalled()
  })
})

describe('useRightPane · openPlanDoc', () => {
  it('没有 plan 时什么都不做', () => {
    render()
    act(() => latest?.openPlanDoc())
    expect(yieldRightPane).not.toHaveBeenCalled()
  })

  it('有 plan 时开(或复用)doc 标签,翻出面板并切到 preview', () => {
    initialTabs = [fixtureTab('t1', 'p1', { plan: { requestId: 'req-1', decided: null } as never })]
    render()
    act(() => latest?.openPlanDoc())
    expect(yieldRightPane).toHaveBeenCalled()
    expect(setPreviewOpen).toHaveBeenCalledWith(true)
    expect(selectRightSurface).toHaveBeenCalledWith('p1', null)
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs).toEqual([{ id: tab?.activeRightId, kind: 'doc', title: '方案' }])
  })

  it('doc 标签已经存在时复用,不再开第二个', () => {
    const doc: RightTab = { id: 'rt-doc', kind: 'doc', title: '方案' }
    initialTabs = [
      fixtureTab('t1', 'p1', { plan: { requestId: 'req-1', decided: null } as never, rightTabs: [doc] })
    ]
    render()
    act(() => latest?.openPlanDoc())
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.length).toBe(1)
    expect(tab?.activeRightId).toBe('rt-doc')
  })
})

describe('useRightPane · 右侧标签管理', () => {
  it('selectRightTab 收起秘书、切到 preview 档、置为 active', () => {
    render()
    act(() => latest?.selectRightTab('rt-x'))
    expect(yieldRightPane).toHaveBeenCalled()
    expect(selectRightSurface).toHaveBeenCalledWith('p1', null)
    expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-x')
  })

  it('addSiteTab 新开一个空 site 标签并置为 active', () => {
    render()
    act(() => latest?.addSiteTab())
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.length).toBe(1)
    expect(tab?.rightTabs[0]).toMatchObject({ kind: 'site', loadedName: null })
    expect(tab?.activeRightId).toBe(tab?.rightTabs[0].id)
  })

  it('closeRightTab 关掉一个 site 标签会调 preview.close,activeRightId 落到它前面那个', () => {
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    const s2: RightTab = { id: 'rt-2', kind: 'site', title: 'b', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1, s2], activeRightId: 'rt-2' })]
    render()
    act(() => latest?.closeRightTab('rt-2'))
    expect(close).toHaveBeenCalledWith('rt-2')
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs.map((r) => r.id)).toEqual(['rt-1'])
    expect(tab?.activeRightId).toBe('rt-1')
  })

  it('closeRightTab 关掉最后一个标签会把选中态切回「代码」', () => {
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.closeRightTab('rt-1'))
    expect(selectRightSurface).toHaveBeenCalledWith('p1', CODE_ID)
    const tab = currentTabs.find((t) => t.id === 't1')
    expect(tab?.rightTabs).toEqual([])
  })

  // trySwitchAway 闸(2026-09-30,「预览页可编辑」阶段 3)—— FilePreviewPane 的保存/冲突
  // 命中它才该拦下 closeRightTab/selectRightTab;不是它挂着的那一枚,得直接放行(没有缓冲区
  // 可丢)。见 App.tsx 的 filePreviewGuardRef/filePreviewGuardRidRef 与 useRightPane.ts 的
  // UseRightPaneDeps.getFilePreviewGuard/getMountedFilePreviewGuard 注释。
  describe('trySwitchAway 闸', () => {
    it('closeRightTab 关的正是挂着的那一枚、trySwitchAway 拒绝 ⇒ 标签留着,preview.close 不调', async () => {
      const f1: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.md' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [f1], activeRightId: 'rt-1' })]
      const trySwitchAway = vi.fn().mockResolvedValue(false)
      mountedFilePreviewGuard = { rid: 'rt-1', trySwitchAway }
      const onClosed = vi.fn()
      render()
      await act(async () => {
        latest?.closeRightTab('rt-1', onClosed)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(trySwitchAway).toHaveBeenCalled()
      const tab = currentTabs.find((t) => t.id === 't1')
      expect(tab?.rightTabs.map((r) => r.id)).toEqual(['rt-1']) // 还在
      expect(close).not.toHaveBeenCalled() // site 才会调 preview.close,这里是 file,但顺带确认没有任何收尾发生
      expect(onClosed, '没关掉就不能说「已关闭」').not.toHaveBeenCalled()
    })

    it('closeRightTab 关的正是挂着的那一枚、trySwitchAway 答应 ⇒ 照常关掉', async () => {
      const f1: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.md' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [f1], activeRightId: 'rt-1' })]
      const trySwitchAway = vi.fn().mockResolvedValue(true)
      mountedFilePreviewGuard = { rid: 'rt-1', trySwitchAway }
      const onClosed = vi.fn()
      render()
      await act(async () => {
        latest?.closeRightTab('rt-1', onClosed)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(trySwitchAway).toHaveBeenCalled()
      const tab = currentTabs.find((t) => t.id === 't1')
      expect(tab?.rightTabs).toEqual([])
      expect(onClosed).toHaveBeenCalledTimes(1)
    })

    it('closeRightTab 关的不是挂着的那一枚 ⇒ 不问 guard,直接关(没有缓冲区可丢)', async () => {
      const f1: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.md' }
      const f2: RightTab = { id: 'rt-2', kind: 'file', title: 'b', path: 'b.md' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [f1, f2], activeRightId: 'rt-2' })]
      const trySwitchAway = vi.fn().mockResolvedValue(false)
      mountedFilePreviewGuard = { rid: 'rt-2', trySwitchAway } // 挂着的是 rt-2,这次关的是 rt-1
      render()
      act(() => latest?.closeRightTab('rt-1'))
      expect(trySwitchAway).not.toHaveBeenCalled()
      const tab = currentTabs.find((t) => t.id === 't1')
      expect(tab?.rightTabs.map((r) => r.id)).toEqual(['rt-2'])
    })

    it('selectRightTab 换掉当前挂着的那一份、trySwitchAway 拒绝 ⇒ 不切', async () => {
      const f1: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.md' }
      const f2: RightTab = { id: 'rt-2', kind: 'file', title: 'b', path: 'b.md' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [f1, f2], activeRightId: 'rt-1' })]
      const trySwitchAway = vi.fn().mockResolvedValue(false)
      mountedFilePreviewGuard = { rid: 'rt-1', trySwitchAway }
      render()
      await act(async () => {
        latest?.selectRightTab('rt-2')
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(trySwitchAway).toHaveBeenCalled()
      expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-1') // 没切
    })

    it('selectRightTab、trySwitchAway 答应 ⇒ 照常切', async () => {
      const f1: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.md' }
      const f2: RightTab = { id: 'rt-2', kind: 'file', title: 'b', path: 'b.md' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [f1, f2], activeRightId: 'rt-1' })]
      const trySwitchAway = vi.fn().mockResolvedValue(true)
      mountedFilePreviewGuard = { rid: 'rt-1', trySwitchAway }
      render()
      await act(async () => {
        latest?.selectRightTab('rt-2')
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-2')
    })
  })

  // ⌃⇧T。这一组钉的是三件**写错了也不会报错**的事:插回原位(不是追加到末尾)、site 一定
  // 换新 rid 并重放载入、来源不在了要跳过继续往下弹。
  describe('reopenRightTab —— ⌃⇧T', () => {
    it('插回**原来那个下标**,不是追加到末尾', () => {
      const a: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.ts' }
      const b: RightTab = { id: 'rt-2', kind: 'file', title: 'b', path: 'b.ts' }
      const c: RightTab = { id: 'rt-3', kind: 'file', title: 'c', path: 'c.ts' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [a, b, c], activeRightId: 'rt-2' })]
      render()
      act(() => latest?.closeRightTab('rt-2'))
      expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.map((r) => r.id)).toEqual(['rt-1', 'rt-3'])
      act(() => latest?.reopenRightTab())
      const tab = currentTabs.find((t) => t.id === 't1')
      expect(tab?.rightTabs.map((r) => r.id)).toEqual(['rt-1', 'rt-2', 'rt-3'])
      expect(tab?.activeRightId).toBe('rt-2')
    })

    // 旧 id 那块原生 view 刚被 preview.close 销毁,复用它是在赌主进程那侧清理已经走完 ——
    // 赌输了的表现是一块永远白着的预览。
    it('site 标签换一个新 rid 回来,并照 loadedFull 重新载入那个文件', () => {
      const s: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: 'd/x.html', loadedFull: 'docs/x.html' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s], activeRightId: 'rt-1' })]
      render()
      act(() => latest?.closeRightTab('rt-1'))
      loadFile.mockResolvedValue({ name: 'docs/x.html' })
      act(() => latest?.reopenRightTab())
      const back = currentTabs.find((t) => t.id === 't1')?.rightTabs[0]
      expect(back?.kind).toBe('site')
      expect(back?.id, '复用了刚销毁的那个 viewId').not.toBe('rt-1')
      expect(loadFile).toHaveBeenCalledWith(back?.id, 'docs/x.html', 'p1')
    })

    // loadedName 是 `url.replace(/^https?:\/\//,'')` —— 协议没留下,补 http 是安全的,因为
    // preview.openUrl 本来就只收 localhost 的 http(s)。
    it('URL 来源的 site 标签走 openUrl,协议补回 http://', () => {
      const s: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: 'localhost:5173/a' }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s], activeRightId: 'rt-1' })]
      render()
      act(() => latest?.closeRightTab('rt-1'))
      act(() => latest?.reopenRightTab())
      const back = currentTabs.find((t) => t.id === 't1')?.rightTabs[0]
      expect(openUrl).toHaveBeenCalledWith(back?.id, 'http://localhost:5173/a', 'p1')
    })

    // 什么都没载入过的空预览:没东西可重放,但标签本身该回来(不能因为"没地址"就静默丢掉)。
    it('空预览标签照样回得来,而且一次载入都不发', () => {
      const s: RightTab = { id: 'rt-1', kind: 'site', title: '预览', loadedName: null }
      initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s], activeRightId: 'rt-1' })]
      render()
      act(() => latest?.closeRightTab('rt-1'))
      act(() => latest?.reopenRightTab())
      expect(currentTabs.find((t) => t.id === 't1')?.rightTabs).toHaveLength(1)
      expect(openUrl).not.toHaveBeenCalled()
      expect(loadFile).not.toHaveBeenCalled()
    })

    // 这条是会话标签那个撤销栈没有的问题:右侧标签挂在**某条对话**上,而那条对话后来可能
    // 自己也没了(被关掉 / 属于另一个项目)。栈顶那条没地方可去时要**跳过它继续往下弹**,
    // 不是就此收手 —— 下面几条多半还好好的。
    //
    // ⚠️ 这里用「属于另一个项目」来造那个坏条目,**不是**用 render() 重挂:撤销栈是这个
    //    hook 自己的 useRef,重挂一次它就空了,那样写出来的是一条永远绿、什么都没测的测试。
    //    判据两条(对话还在 && 属于当前项目)在实现里是同一个 find,证伪任一条都走那个 continue。
    //    换项目这条路还能在**同一次挂载**里做到,靠的是下面那记 setPreviewNote —— 它只动
    //    这个 hook 自己的 state,触发一次重渲染让 liveRef 读到新的 activeIdProp。
    it('栈顶那条的来源对话已经够不着了 —— 跳过它,弹下面那条', () => {
      const a: RightTab = { id: 'rt-1', kind: 'file', title: 'a', path: 'a.ts' }
      const b: RightTab = { id: 'rt-2', kind: 'file', title: 'b', path: 'b.ts' }
      initialTabs = [
        fixtureTab('t1', 'p2', { rightTabs: [a], activeRightId: 'rt-1' }),
        fixtureTab('t2', 'p1', { rightTabs: [b], activeRightId: 'rt-2' })
      ]
      pidProp = 'p1'
      activeIdProp = 't2'
      render()
      act(() => latest?.closeRightTab('rt-2')) // 栈:[t2/rt-2]
      activeIdProp = 't1'
      act(() => latest?.setPreviewNote('tick')) // 重渲染,让 liveRef.activeId 跟上
      act(() => latest?.closeRightTab('rt-1')) // 栈:[t2/rt-2, t1/rt-1],栈顶属于 p2
      act(() => latest?.reopenRightTab())
      // 栈顶那条(t1 在 p2 上)被跳过,回来的是 t2 的那一枚。
      expect(currentTabs.find((t) => t.id === 't2')?.rightTabs.map((r) => r.id)).toEqual(['rt-2'])
      expect(currentTabs.find((t) => t.id === 't1')?.rightTabs, '跨项目那条不该被恢复').toEqual([])
    })

    it('常驻区关掉的回到常驻区(不会跑去会话区)', () => {
      const p: RightTab = { id: 'rt-9', kind: 'file', title: 'p', path: 'p.ts' }
      initialPinnedTabs = { p1: [p] }
      initialRightSel = { p1: 'rt-9' }
      initialTabs = [fixtureTab('t1', 'p1')]
      render()
      act(() => latest?.closePinnedRightTab('rt-9'))
      expect(currentPinnedTabs.p1).toEqual([])
      act(() => latest?.reopenRightTab())
      expect(currentPinnedTabs.p1?.map((r) => r.id)).toEqual(['rt-9'])
      expect(currentTabs.find((t) => t.id === 't1')?.rightTabs).toEqual([])
      expect(selectRightSurface).toHaveBeenCalledWith('p1', 'rt-9')
    })

    it('栈是空的时候什么都不做', () => {
      initialTabs = [fixtureTab('t1', 'p1')]
      render()
      act(() => latest?.reopenRightTab())
      expect(currentTabs.find((t) => t.id === 't1')?.rightTabs).toEqual([])
      expect(setPreviewOpen).not.toHaveBeenCalled()
    })
  })

  it('reorderRightTabs 同区重排;可见 id 列表和真实标签对不上就整体放弃', () => {
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    const s2: RightTab = { id: 'rt-2', kind: 'site', title: 'b', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1, s2] })]
    render()
    act(() => latest?.reorderRightTabs([], ['rt-1', 'rt-2'], 'rt-1', 'rt-2', true))
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.map((r) => r.id)).toEqual(['rt-2', 'rt-1'])
    // 传进来的"可见会话区 id 列表"和真实的 rightTabs 对不上(带了个不存在的 id)——
    // 整体放弃,不能半改一半。
    act(() => latest?.reorderRightTabs([], ['rt-2', 'not-real'], 'rt-2', 'not-real', true))
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.map((r) => r.id)).toEqual(['rt-2', 'rt-1'])
  })

  it('reorderRightTabs 跨区落在分隔线上(对面那一区当前是空的)——设为常驻', () => {
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1], activeRightId: 'rt-1' })]
    // ⚠️ 选中态显式设成 `null`(= 在看会话区那一枚)。缺键会归一成「代码」,那时屏幕上
    //    显示的是代码面板、`rt-1` 根本不是"正在看的那个",下面那条断言就不成立了 —— 旧版
    //    这里靠 `pinnedFocus` 缺键读作 falsy 蒙混过去,而同一时刻 `rightMode` 那一格还说着
    //    "显示的是代码",两格自相矛盾。合并成一格之后这种 fixture 写不出来了。
    initialRightSel = { p1: null }
    render()
    // 常驻区当前是空的:targetId 传 PIN_SEP,和 App.tsx 分隔线元素的 dragHandlers(PIN_SEP) 一致。
    act(() => latest?.reorderRightTabs([], ['rt-1'], 'rt-1', PIN_SEP, false))
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-1'])
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs).toEqual([])
    // 被移动的正是移动前显示在屏幕上的那个——选中态应该跟过去。
    expect(currentRightSel['p1']).toBe('rt-1')
    expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-1') // 会话区自己的记忆不清空
  })

  it('reorderRightTabs 跨区落在一个具体的常驻标签旁边——取消常驻,focus 没跟着的那个不碰 focus', () => {
    const pinnedRt: RightTab = { id: 'rt-p', kind: 'site', title: 'p', loadedName: null }
    initialPinnedTabs = { p1: [pinnedRt] }
    initialRightSel = { p1: null } // 没在看常驻区——常驻区只是"挂着",屏幕上是会话区那一枚
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.reorderRightTabs(['rt-p'], ['rt-1'], 'rt-p', 'rt-1', false))
    expect(currentPinnedTabs['p1']).toEqual([])
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.map((r) => r.id)).toEqual(['rt-p', 'rt-1'])
    // rt-p 不是移动前"正显示在屏幕上"的那个(选中态是 null,显示的是会话区的 rt-1)——
    // 选中态和 activeRightId 都不该被碰。
    expect(currentRightSel['p1']).toBeNull()
    expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-1')
  })

  it('★ reorderRightTabs 落在「代码」之后——设为常驻、排常驻区第一(2026-09-29 那个"钉不住")', () => {
    // 用户报的那一下:常驻区当前是空的,把一枚会话标签拖到「代码」右边缘那道缝。
    // 旧版 `pinnedVisibleIds` 不含 `CODE_ID`,那道缝根本没有 id 可当落点(只好让「代码」
    // 的 DOM 去顶替分隔线的前侧占位区,再按它自己的中点判 before/after —— 拖到右半边
    // 判出来是"不常驻",月牙照亮却钉不住)。现在它就是常驻区的第 0 枚。
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1], activeRightId: 'rt-1' })]
    initialRightSel = { p1: null } // 在看会话区那一枚
    render()
    act(() => latest?.reorderRightTabs([CODE_ID], ['rt-1'], 'rt-1', CODE_ID, true))
    // `CODE_ID` 只是排序里的锚点,没有 RightTab 本体 —— 写回 pinnedTabs 时必须已经摘掉,
    // 否则 mergeZone 查不到它会 `return null`,整次拖放被放弃(=又一次"钉不住")。
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-1'])
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs).toEqual([])
    expect(currentRightSel['p1']).toBe('rt-1') // 拖的正是屏幕上那一枚,选中态跟过去
  })

  it('reorderRightTabs 拿「代码」当 movedId 是空操作——它永远排第一,自己不参与排序', () => {
    const pinnedRt: RightTab = { id: 'rt-p', kind: 'site', title: 'p', loadedName: null }
    initialPinnedTabs = { p1: [pinnedRt] }
    const s1: RightTab = { id: 'rt-1', kind: 'site', title: 'a', loadedName: null }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [s1], activeRightId: 'rt-1' })]
    render()
    act(() => latest?.reorderRightTabs([CODE_ID, 'rt-p'], ['rt-1'], CODE_ID, 'rt-1', true))
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-p'])
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.map((r) => r.id)).toEqual(['rt-1'])
  })

  it('selectPinnedRightTab 把选中态指到那一枚,不碰 activeRightId', () => {
    initialPinnedTabs = { p1: [{ id: 'rt-p', kind: 'site', title: 'p', loadedName: null }] }
    initialTabs = [fixtureTab('t1', 'p1', { activeRightId: 'rt-x' })]
    render()
    act(() => latest?.selectPinnedRightTab('rt-p'))
    expect(currentRightSel['p1']).toBe('rt-p')
    expect(currentTabs.find((t) => t.id === 't1')?.activeRightId).toBe('rt-x')
  })

  it('closePinnedRightTab 关掉 site 类型会调 preview.close,focus 落到左邻居', () => {
    const p1Tab: RightTab = { id: 'rt-p1', kind: 'site', title: 'a', loadedName: null }
    const p2Tab: RightTab = { id: 'rt-p2', kind: 'site', title: 'b', loadedName: null }
    initialPinnedTabs = { p1: [p1Tab, p2Tab] }
    initialRightSel = { p1: 'rt-p2' }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [{ id: 'rt-s', kind: 'site', title: 's', loadedName: null }] })]
    render()
    const onClosed = vi.fn()
    act(() => latest?.closePinnedRightTab('rt-p2', onClosed))
    expect(onClosed).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith('rt-p2')
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-p1'])
    expect(currentRightSel['p1']).toBe('rt-p1')
  })

  it('★ closePinnedRightTab 关掉常驻区第一枚——左邻居就是「代码」', () => {
    // 2026-09-29 起「代码」是常驻区的第 0 枚,"挑左邻居"这条规则因此在这儿不再有边界情况。
    // 旧版是 `next[Math.max(0, idx - 1)]`:关掉第一枚时只好倒回去抓**右**邻居(rt-p2)。
    const p1Tab: RightTab = { id: 'rt-p1', kind: 'site', title: 'a', loadedName: null }
    const p2Tab: RightTab = { id: 'rt-p2', kind: 'site', title: 'b', loadedName: null }
    initialPinnedTabs = { p1: [p1Tab, p2Tab] }
    initialRightSel = { p1: 'rt-p1' }
    render()
    act(() => latest?.closePinnedRightTab('rt-p1'))
    expect(currentPinnedTabs['p1']?.map((r) => r.id)).toEqual(['rt-p2'])
    expect(currentRightSel['p1']).toBe(CODE_ID)
  })

  it('closePinnedRightTab 关掉常驻区最后一个——只有会话区也空了才退回「代码」', () => {
    initialPinnedTabs = { p1: [{ id: 'rt-p', kind: 'site', title: 'a', loadedName: null }] }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [{ id: 'rt-s', kind: 'site', title: 's', loadedName: null }] })]
    render()
    act(() => latest?.closePinnedRightTab('rt-p'))
    expect(selectRightSurface, '会话区还有标签,不该被拽回代码').not.toHaveBeenCalledWith('p1', CODE_ID)
  })

  it('openFileAsTab 按项目相对路径开一个 file 标签,同一个文件不重复开', () => {
    toProjectRel.mockReturnValue('src/App.tsx')
    render()
    act(() => latest?.openFileAsTab('/proj/src/App.tsx'))
    const first = currentTabs.find((t) => t.id === 't1')
    expect(first?.rightTabs).toEqual([
      { id: first?.activeRightId, kind: 'file', title: 'App.tsx', path: 'src/App.tsx' }
    ])
    act(() => latest?.openFileAsTab('/proj/src/App.tsx'))
    expect(currentTabs.find((t) => t.id === 't1')?.rightTabs.length).toBe(1)
  })

  it('★ openFileAsTab 采集跳转栈,selectRightTab 不采集 —— 判据是"这一下可不可逆"', () => {
    // 摊开一份新文档之后,原来那个位置在界面上没有痕迹了(那才是跳转栈要救的);而切标签是
    // 显式且可逆的,给它也采集会让这种廉价动作把 16 格的栈填满。整段在 UseRightPaneDeps.noteJump。
    toProjectRel.mockReturnValue('docs/DESIGN.md')
    render()
    act(() => latest?.selectRightTab('rt-x'))
    expect(noteJump, '切标签不入栈').not.toHaveBeenCalled()
    act(() => latest?.openFileAsTab('/proj/docs/DESIGN.md'))
    expect(noteJump, '摊开一份文档 = 一次跳转,得能回得去').toHaveBeenCalledTimes(1)
  })

  it('★ openFileAsTab 记进「最近打开」——**相对路径**,而且切标签不记', () => {
    // 这一路不走编辑器的 doOpen,所以是「最近打开」的第二个埋点(⌥M p f 的第二档靠它)。
    // 断言路径是相对的:表里混进绝对路径不报错,只是那一档永远排不上号(renderer/frecency.ts 文件头)。
    toProjectRel.mockReturnValue('docs/DESIGN.md')
    render()
    act(() => latest?.selectRightTab('rt-x'))
    expect(noteFileOpened, '切标签不算"我要看这个文件"').not.toHaveBeenCalled()
    act(() => latest?.openFileAsTab('/proj/docs/DESIGN.md'))
    expect(noteFileOpened).toHaveBeenCalledWith('p1', 'docs/DESIGN.md')
  })
})

describe('useRightPane · 插件面板的标签', () => {
  const view = (panel = 'main'): PluginPanelView => ({ plugin: 'rel', panel, projectId: 'p1', title: '发布', glyph: '🚀', name: '发布', fit: 'yes', live: true })
  const ID = 'plugin:rel/main'
  const plug = (panel?: string): RightTab => pluginTabOf(view(panel), false)
  const site = (id: string): RightTab => ({ id, kind: 'site', title: '预览', loadedName: null })
  const sel = (): string | null => normalizeRightSel(currentRightSel.p1)

  it('★ 关掉最后一枚预览标签:旁边只有插件标签也要切回「代码」', () => {
    initialPinnedTabs = { p1: [plug()] }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1')], activeRightId: 'rt-1' })]
    initialRightSel = { p1: null }
    render()
    act(() => latest?.closeRightTab('rt-1'))
    expect(sel()).toBe(CODE_ID)
  })

  it('正看着插件面板时关掉旁边最后一枚预览(会话区 / 常驻区),不把人拽走', () => {
    initialPinnedTabs = { p1: [plug()] }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1')], activeRightId: 'rt-1' })]
    initialRightSel = { p1: ID }
    render()
    act(() => latest?.closeRightTab('rt-1'))
    expect(sel()).toBe(ID)

    initialPinnedTabs = { p1: [site('rt-p'), plug()] }
    initialTabs = [fixtureTab('t1', 'p1')]
    render()
    act(() => latest?.closePinnedRightTab('rt-p'))
    expect(sel()).toBe(ID)
  })

  it('★ 关掉常驻区最后一枚预览(屏幕上就是它,或屏幕上是空的会话区)→ 「代码」', () => {
    for (const start of ['rt-p', null]) {
      initialPinnedTabs = { p1: [plug(), site('rt-p')] }
      initialRightSel = { p1: start }
      render()
      act(() => latest?.closePinnedRightTab('rt-p'))
      expect(sel()).toBe(CODE_ID)
    }
  })

  it('关掉插件标签:记「关过的」,通知主进程', () => {
    initialPinnedTabs = { p1: [plug()] }
    initialRightSel = { p1: ID }
    render()
    act(() => latest?.closePinnedRightTab(ID))
    expect(currentPinnedTabs.p1).toEqual([])
    expect(sel()).toBe(CODE_ID)
    expect(setPanelClosed).toHaveBeenCalledWith('p1', ID, true)
    expect(panelClose).toHaveBeenCalledWith({ plugin: 'rel', panel: 'main', projectId: 'p1' })
  })

  it('关掉别的常驻标签不记', () => {
    initialPinnedTabs = { p1: [site('rt-p')] }
    render()
    act(() => latest?.closePinnedRightTab('rt-p'))
    expect(setPanelClosed).not.toHaveBeenCalled()
  })

  it('★ 关掉 → 从别处又打开 → ⌃⇧T:不多出一枚,选中它,清掉「关过的」', () => {
    initialPinnedTabs = { p1: [plug()] }
    render()
    act(() => latest?.closePinnedRightTab(ID))
    act(() => latest?.openPluginTab(view()))
    act(() => latest?.reopenRightTab())
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual([ID])
    expect(sel()).toBe(ID)
    expect(setPanelClosed).toHaveBeenLastCalledWith('p1', ID, false)
  })

  it('⌃⇧T 放回来的算手动打开', () => {
    initialPinnedTabs = { p1: [plug(), site('rt-p')] }
    render()
    act(() => latest?.closePinnedRightTab(ID))
    act(() => latest?.reopenRightTab())
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual([ID, 'rt-p'])
    expect(currentPinnedTabs.p1[0]).toMatchObject({ manual: true })
  })

  it('openPluginTab:加在末尾、选中、展开;已经在就地改成手动;右侧让不开就什么都不动', () => {
    initialPinnedTabs = { p1: [plug(), site('rt-p')] }
    render()
    const opened = vi.fn()
    yieldRightPane.mockReturnValueOnce(false)
    act(() => latest?.openPluginTab(view(), opened))
    expect(opened).not.toHaveBeenCalled()
    expect(currentPinnedTabs.p1[0]).not.toHaveProperty('manual')
    act(() => latest?.openPluginTab(view(), opened))
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual([ID, 'rt-p'])
    expect(currentPinnedTabs.p1[0]).toMatchObject({ manual: true })
    expect(sel()).toBe(ID)
    expect(setPreviewOpen).toHaveBeenCalledWith(true)
    expect(opened).toHaveBeenCalledTimes(1)
    act(() => latest?.openPluginTab(view('other')))
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual([ID, 'rt-p', 'plugin:rel/other'])
  })

  it('★ 拖过分隔线进会话区:整次放弃;常驻区内照常重排', () => {
    initialPinnedTabs = { p1: [plug(), site('rt-p')] }
    initialTabs = [fixtureTab('t1', 'p1', { rightTabs: [site('rt-1')], activeRightId: 'rt-1' })]
    render()
    const pins = [CODE_ID, ID, 'rt-p']
    act(() => latest?.reorderRightTabs(pins, ['rt-1'], ID, 'rt-1', true))
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual([ID, 'rt-p'])
    expect(currentTabs[0].rightTabs.map((r) => r.id)).toEqual(['rt-1'])
    act(() => latest?.reorderRightTabs(pins, ['rt-1'], ID, 'rt-p', true))
    expect(currentPinnedTabs.p1.map((r) => r.id)).toEqual(['rt-p', ID])
  })
})
