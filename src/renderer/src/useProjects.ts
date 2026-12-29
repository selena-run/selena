// 项目管理 —— 从 App() 拆出来的第二簇(P3-1,计划见
// 设计文档)。原来分散在 App() 里的 `projectList`/
// `openProjectIds`/`newProjectMode` 三块状态 + `switchProject`/`adoptNewProject`/
// `createProject`/`openProjectFolder`/`applyProjectOrder`/`openProject` 六个函数 +
// 「保持 openProjectIds 干净」的 effect + `openProjects` 的 useMemo + 项目切换器的信号订阅,
// 现在收在一个 hook 里。
//
// ⚠️ **这一簇没有整簇搬完** —— `closeProject`/`removeProjectFromStrip` 刻意留在 App() 里,
// 没有跟着搬:这两个函数要动 `tabs`/`editorMountedIds`/`rightMode`/`paneVitalsRef`/
// `editorCmdRefs`/`pendingEditorOpenRefs`/`termProjectIds` 这一整套"标签簇"的共享状态
// (还没拆出来的另一簇),把它们塞进这个 hook 意味着这个 hook 要么反过来接收标签簇的七八个
// 状态/ref 当参数(这个 hook 就不再是"项目管理"了,变成"项目管理 + 半个标签管理"),要么
// 标签簇也得在同一个 PR 里一起搬(违反"机会主义小步,一次一簇一 PR"的纪律)。两个函数仍然会
// 调用这个 hook 返回的 `switchProject`(landing/移出后落到另一个项目),这是唯一的耦合点。
//
// `harnesses` 是从外面传进来的(不是这一簇自己的状态):它是一块更大范围的状态(VM 登录对话框/
// 远程位置判断/NewProjectDialog 都要用到),只有 `multiHarness = harnesses.length > 1` 这一个
// 派生值是这一簇要的。

import { useEffect, useMemo, useState } from 'react'
import type { Harness } from '../../shared/api'
import type { Project, ProjectList } from '../../shared/project'
import { moveToEnd, OPEN_KEY, reconcileOpen, stripOrder } from './project-strip'
import { useProjectSwitchSignal } from './project-switch'
import type { NewProjectMode } from './new-project'

export interface UseProjectsResult {
  projectList: ProjectList
  setProjectList: React.Dispatch<React.SetStateAction<ProjectList>>
  /** Which registered projects are OPEN, i.e. have a tab on the strip(见 App() 原注释)。 */
  openProjectIds: string[]
  setOpenProjectIds: React.Dispatch<React.SetStateAction<string[]>>
  /** 「新建/打开项目该跑在哪台节点上」那张卡在做哪件事,null = 没开。 */
  newProjectMode: NewProjectMode | null
  setNewProjectMode: React.Dispatch<React.SetStateAction<NewProjectMode | null>>
  /** 除了本机之外还注册着别的节点(H4i:新建/打开项目要先问跑在哪台上)。 */
  multiHarness: boolean
  /** 标签条上按顺序排列的那些项目。 */
  openProjects: Project[]
  /** 切到某个已经在标签条上的项目(不改注册表顺序)。 */
  switchProject: (id: string) => void
  /** main 建/打开了一个新项目之后:接过它的列表 + 顺手标记为「已打开」。 */
  adoptNewProject: (list: ProjectList) => void
  /** ⌘N 一类的入口:多节点先弹卡问跑哪台,单节点走老路直接建。 */
  createProject: () => void
  /** 同 createProject,但是「打开一个已有目录」。 */
  openProjectFolder: () => void
  /** 把一份新的注册表顺序写回主进程(拖拽落位 / 打开置尾都走它)。 */
  applyProjectOrder: (ids: readonly string[], after?: () => void) => void
  /** 从项目列表里打开一个项目并切过去(重新打开的挪到注册表末尾,已开着的来回切不重排)。 */
  openProject: (id: string) => void
}

/**
 * 项目管理(⌘N/⌘O、标签条上的项目切换、⌘/ 项目切换器)。`harnesses` 只用来算
 * `multiHarness` —— 那块状态本身范围更大(VM 登录/远程位置判断也要用它),不属于这一簇。
 */
export function useProjects(harnesses: Harness[]): UseProjectsResult {
  const [projectList, setProjectList] = useState<ProjectList>({ projects: [], currentProjectId: '' })
  const [newProjectMode, setNewProjectMode] = useState<NewProjectMode | null>(null)
  // Renderer-only (main has no reader) + persisted, like the other strip prefs.
  const [openProjectIds, setOpenProjectIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(OPEN_KEY)
      const arr: unknown = raw ? JSON.parse(raw) : null
      return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  })

  const pid = projectList.currentProjectId

  function switchProject(id: string): void {
    if (id === projectList.currentProjectId) return
    void window.api.project.setCurrent(id).then(setProjectList).catch(() => {})
  }

  /** main makes the new project current; mark it open so it lands on the strip too
   *  (the reconcile effect would do it anyway — this just avoids a one-frame gap). */
  function adoptNewProject(list: ProjectList): void {
    setProjectList(list)
    setOpenProjectIds((prev) => {
      const next = reconcileOpen([...prev, list.currentProjectId], list.projects, list.currentProjectId)
      localStorage.setItem(OPEN_KEY, JSON.stringify(next))
      return next
    })
  }

  /**
   * 「有得选吗」—— 除了本机之外还注册着别的节点时,新建/打开项目必须**先问跑在哪台上**(H4i)。
   *
   * 为什么用这个判据而不是「只要有远程节点」:多一台**本机**节点(将来的 deepseek 就在这根轴上)
   * 同样要问 —— 项目绑哪台节点是它自己的属性,和那台节点在不在这台机器上是两件事。
   * 只有一台(= 今天)时那张卡不出现,两条老路逐字节保持现状。
   */
  const multiHarness = harnesses.length > 1
  function createProject(): void {
    if (multiHarness) {
      setNewProjectMode('create')
      return
    }
    void window.api.project.create().then(adoptNewProject).catch(() => {})
  }
  function openProjectFolder(): void {
    if (multiHarness) {
      setNewProjectMode('open')
      return
    }
    void window.api.project
      .openFolder()
      .then((r) => {
        if (r) adoptNewProject(r)
      })
      .catch(() => {})
  }

  // Keep the open set honest: 日常 and the current project are always open, and ids the
  // registry has forgotten are dropped. One place, so no caller has to remember either rule.
  useEffect(() => {
    if (projectList.projects.length === 0) return
    setOpenProjectIds((prev) => {
      const next = reconcileOpen(prev, projectList.projects, pid)
      if (next.length === prev.length && next.every((id, i) => id === prev[i])) return prev
      localStorage.setItem(OPEN_KEY, JSON.stringify(next))
      return next
    })
  }, [pid, projectList])

  /** The strip's tabs, in strip order. */
  const openProjects = useMemo(
    () => stripOrder(projectList.projects.filter((p) => openProjectIds.includes(p.id))),
    [projectList.projects, openProjectIds]
  )
  // 把标签条的内容抄一份给主进程。**渲染层仍然是唯一的权威**(见上面那块 localStorage) ——
  // 这只是让没有界面的消费者也问得到"现在开着哪几个"。今天的消费者只有手机:它的新建会话
  // 菜单默认列的就是这几个(2026-10-14 用户:「当前打开的这些项目是我当前正在并行进行中的
  // 项目」),全量列表收在展开里。
  //
  // ⚠️ 发的是 `openProjects`(过了注册表 + 排过序)而不是裸 `openProjectIds`:后者是一份
  //    可能还没对齐的原始偏好(刚从 localStorage 水合出来时里头可能有已经被移出列表的 id),
  //    照发过去手机上会冒出电脑标签条上根本没有的项目。
  useEffect(() => {
    if (projectList.projects.length === 0) return
    window.api.project.setOpen(openProjects.map((p) => p.id))
  }, [openProjects, projectList.projects.length])

  // ⌘/ ⌘⇧/ 项目切换器的预览态与提交 —— 每次渲染把最新的 { pid, openProjects, commit } 递进去
  // (它内部直接更新一个模块级 ref,不引起重渲染),真正的订阅只在挂载时接一次。
  useProjectSwitchSignal({ pid, openProjects, commit: switchProject })

  /**
   * 把一份新的注册表顺序写回主进程(拖拽落位 / 打开置尾都走它)。
   *
   * `after` 在写回**之后**跑,不是同时:两条 IPC 各走各的 handler,谁先答完不保证,而
   * `project:set-current` 的回包里带着 currentProjectId —— 让排序的回包压在它后面,界面上
   * 就会看见"切过去了又弹回来"。串起来就没有这个窗口。
   *
   * 桥缺这个方法(`npm run dev` 起着、preload 是改动前那版)时不能把整条路带死:退化成
   * "顺序这次不变,该切还是切"。
   */
  function applyProjectOrder(ids: readonly string[], after?: () => void): void {
    const done = (list: ProjectList): void => {
      setProjectList(list)
      after?.()
    }
    try {
      const p = window.api.project.reorder?.(ids)
      if (!p) {
        after?.()
        return
      }
      void p.then(done).catch(() => after?.())
    } catch {
      after?.() // 版本不齐 —— 顺序留到下次,别把"打开项目"这件事一起弄没
    }
  }

  /**
   * Open a project (from the project list) and switch to it.
   *
   * 「最后打开的排在最后」就落在这里:一个**关着的**项目被重新打开 = 一次新的打开,把它挪到
   * 注册表末尾。已经在标签条上的项目之间来回切**不重排** —— 那会让标签在鼠标底下跳位,而且
   * ⌘⌥N 的编号每切一次就换一次含义。
   */
  function openProject(id: string): void {
    const wasClosed = !openProjectIds.includes(id)
    setOpenProjectIds((prev) => {
      if (prev.includes(id)) return prev
      const next = reconcileOpen([...prev, id], projectList.projects, pid)
      localStorage.setItem(OPEN_KEY, JSON.stringify(next))
      return next
    })
    if (wasClosed) applyProjectOrder(moveToEnd(projectList.projects.map((p) => p.id), id), () => switchProject(id))
    else switchProject(id)
  }

  return {
    projectList,
    setProjectList,
    openProjectIds,
    setOpenProjectIds,
    newProjectMode,
    setNewProjectMode,
    multiHarness,
    openProjects,
    switchProject,
    adoptNewProject,
    createProject,
    openProjectFolder,
    applyProjectOrder,
    openProject
  }
}
