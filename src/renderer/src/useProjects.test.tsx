// @vitest-environment jsdom
//
// 项目管理(P3-1 从 App() 拆出来的第 3 簇)。跟 useMacros.test.tsx 一个路子:真挂载
// createRoot + act(),用一个 Probe 组件把 hook 返回值捞进闭包变量,不引 testing-library。
//
// 这份钉的是状态机,不是画面:switchProject 的空转判据、adoptNewProject/openProject 对
// openProjectIds 的收编规则、createProject/openProjectFolder 的 multiHarness 分支、
// applyProjectOrder 的乐观更新 + after 时序、openProjects 的过滤/排序。closeProject /
// removeProjectFromStrip 留在 App.tsx,不在这份的范围内(见 useProjects.ts 头注释)。
//
// ⚠️ "keep openProjectIds honest" 那条 effect(deps: [pid, projectList])会在每次
// setProjectList/adoptNewProject 之后自己再顺一遍 openProjectIds —— 需要一份**不受它管**的
// openProjectIds 快照时,用 setOpenProjectIds 直接摆(它不会再触发那条 effect,只要 pid /
// projectList 没跟着变)。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Harness } from '../../shared/api'
import type { ProjectList } from '../../shared/project'

const P1 = { id: 'p1', name: 'P1', kind: 'managed' as const, dir: '/p1' }
const P2 = { id: 'p2', name: 'P2', kind: 'managed' as const, dir: '/p2' }
const P3 = { id: 'p3', name: 'P3', kind: 'managed' as const, dir: '/p3' }
const listOf = (...projects: ProjectList['projects']): ProjectList => ({
  projects,
  currentProjectId: projects[0]?.id ?? ''
})
const REMOTE: Harness[] = [
  { id: 'local', name: '本机', runtime: 'claude-code', location: 'local' },
  { id: 'vm', name: '远程', runtime: 'claude-code', location: 'remote' }
]

const setCurrent = vi.fn()
const create = vi.fn()
const openFolder = vi.fn()
const reorder = vi.fn()
/** 标签条内容抄给主进程的那条通知(手机的新建菜单吃它)。 */
const setOpen = vi.fn()
const onProjectSwitch = vi.fn(() => vi.fn())

;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  shortcuts: { onProjectSwitch },
  project: { setCurrent, create, openFolder, reorder, setOpen }
}

const { useProjects } = await import('./useProjects')
type UseProjectsResult = ReturnType<typeof useProjects>

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
let latest: UseProjectsResult | null = null
let harnessesProp: Harness[] = []

function Probe(): null {
  latest = useProjects(harnessesProp)
  return null
}

beforeEach(() => {
  localStorage.clear()
  harnessesProp = []
  setCurrent.mockReset()
  setCurrent.mockImplementation(async (id: string) => ({ projects: [P1, P2, P3], currentProjectId: id }))
  create.mockReset()
  create.mockResolvedValue({ projects: [P1, P2, P3], currentProjectId: 'p1' })
  openFolder.mockReset()
  openFolder.mockResolvedValue({ projects: [P1, P2, P3], currentProjectId: 'p1' })
  setOpen.mockReset()
  reorder.mockReset()
  reorder.mockImplementation(async (ids: readonly string[]) => ({
    projects: ids.map((id) => [P1, P2, P3].find((p) => p.id === id)).filter(Boolean),
    currentProjectId: 'p1'
  }))
  onProjectSwitch.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
    root.render(<Probe />)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useProjects · switchProject', () => {
  it('已经是当前项目时不发 IPC', () => {
    act(() => latest?.setProjectList(listOf(P1, P2)))
    act(() => latest?.switchProject('p1'))
    expect(setCurrent).not.toHaveBeenCalled()
  })

  it('切到别的项目会调 project.setCurrent 并回填 projectList', async () => {
    act(() => latest?.setProjectList(listOf(P1, P2)))
    act(() => latest?.switchProject('p2'))
    await vi.waitFor(() => expect(latest?.projectList.currentProjectId).toBe('p2'))
  })
})

describe('useProjects · adoptNewProject / openProject 对 openProjectIds 的收编', () => {
  it('adoptNewProject 把新项目标记为已打开', () => {
    act(() => latest?.adoptNewProject(listOf(P1, P2)))
    expect(latest?.openProjectIds).toContain('p1')
    expect(latest?.projectList.currentProjectId).toBe('p1')
  })

  it('openProject 对已经打开的项目只切换,不改注册表顺序(不调 reorder)', () => {
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    act(() => latest?.setOpenProjectIds(['p1', 'p2', 'p3']))
    reorder.mockClear()
    act(() => latest?.openProject('p2'))
    expect(reorder).not.toHaveBeenCalled()
    expect(setCurrent).toHaveBeenCalledWith('p2')
  })

  it('openProject 对关着的项目:先收进 openProjectIds,再 reorder 置尾,reorder 落地后才 switchProject', async () => {
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    act(() => latest?.openProject('p3'))
    expect(latest?.openProjectIds).toContain('p3')
    await vi.waitFor(() => expect(reorder).toHaveBeenCalledWith(['p1', 'p2', 'p3']))
    await vi.waitFor(() => expect(setCurrent).toHaveBeenCalledWith('p3'))
  })
})

describe('useProjects · createProject / openProjectFolder 的 multiHarness 分支', () => {
  it('单节点(默认)时 createProject 直接调 project.create,不开新建卡', () => {
    act(() => latest?.createProject())
    expect(create).toHaveBeenCalled()
    expect(latest?.newProjectMode).toBeNull()
  })

  it('多节点时 createProject 只开新建卡,不调 project.create', () => {
    harnessesProp = REMOTE
    act(() => root.render(<Probe />))
    act(() => latest?.createProject())
    expect(create).not.toHaveBeenCalled()
    expect(latest?.newProjectMode).toBe('create')
  })

  it('多节点时 openProjectFolder 只开打开卡,不调 project.openFolder', () => {
    harnessesProp = REMOTE
    act(() => root.render(<Probe />))
    act(() => latest?.openProjectFolder())
    expect(openFolder).not.toHaveBeenCalled()
    expect(latest?.newProjectMode).toBe('open')
  })
})

describe('useProjects · applyProjectOrder', () => {
  it('reorder 落地后才调 after(),不是同时', async () => {
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    const order: string[] = []
    act(() => latest?.applyProjectOrder(['p3', 'p1', 'p2'], () => order.push('after')))
    order.push('called-applyProjectOrder-返回')
    await vi.waitFor(() => expect(reorder).toHaveBeenCalledWith(['p3', 'p1', 'p2']))
    await vi.waitFor(() => expect(order).toEqual(['called-applyProjectOrder-返回', 'after']))
  })

  it('桥缺 reorder 方法时退化成"顺序不变,还是调 after"', () => {
    const projectApi = (window as unknown as { api: { project: Record<string, unknown> } }).api.project
    projectApi.reorder = undefined
    const after = vi.fn()
    act(() => latest?.applyProjectOrder(['p1', 'p2'], after))
    expect(after).toHaveBeenCalled()
    projectApi.reorder = reorder
  })
})

describe('useProjects · openProjects 的过滤/排序', () => {
  it('只保留 openProjectIds 里的项目,按注册表(strip)序,不是 openProjectIds 数组本身的顺序', () => {
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    act(() => latest?.setOpenProjectIds(['p3', 'p1']))
    expect(latest?.openProjects.map((p) => p.id)).toEqual(['p1', 'p3'])
  })
})

// ── 标签条内容抄给主进程 ──────────────────────────────────────────────────────
//
// 这块状态是**渲染层独有**的(localStorage),可手机也要问"电脑上现在开着哪几个"
// (2026-10-14 用户:「当前打开的这些项目是我当前正在并行进行中的项目」)。主进程那边
// 存的是副本,所以这条通知**每次变都得发到** —— 漏发不报错,只表现成手机菜单停在旧内容上。
describe('useProjects · 把标签条抄给主进程', () => {
  it('发的是过滤+排序之后的 openProjects,不是裸的 openProjectIds', () => {
    // 裸 id 数组里混着一个注册表已经忘掉的 ghost,顺序也和 strip 序相反。
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    act(() => latest?.setOpenProjectIds(['p3', 'ghost', 'p1']))
    expect(setOpen).toHaveBeenLastCalledWith(['p1', 'p3'])
  })

  it('标签条一变就再发一次', () => {
    act(() => latest?.setProjectList(listOf(P1, P2, P3)))
    act(() => latest?.setOpenProjectIds(['p1']))
    setOpen.mockClear()
    act(() => latest?.setOpenProjectIds(['p1', 'p2']))
    expect(setOpen).toHaveBeenLastCalledWith(['p1', 'p2'])
  })
})

describe('useProjects · 项目切换器订阅', () => {
  it('挂载时订阅一次 onProjectSwitch', () => {
    expect(onProjectSwitch).toHaveBeenCalledTimes(1)
  })
})
