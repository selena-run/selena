// ⌘/ ⌘⇧/ 项目切换器 —— 仿 macOS Cmd+Tab:按住 ⌘ 连敲 `/`(或 ⇧`/`)在顶部项目条上方
// 预览下一个/上一个项目,只有**松开 ⌘** 那一刻才真正切换。
//
// 以前是按一下就切(`App.tsx` 收到裸信号立刻调 `switchProject`):连按 N 次就是 N 次
// `project:set-current` 往返 + N 次 `visibleTabs` 整批卸载/重挂(`project-strip.ts` 头注释
// 点过名的那份渲染开销)。这里把"连按 N 次"折成"只在松手那一刻提交 1 次"。
//
// 状态机的另一半住在主进程(`main/project-switch.ts`):它不 preventDefault、不知道项目是
// 什么,只管「按了几次、方向是什么、⌘ 什么时候松开」,通过 `shortcut:project-switch` 把
// `step`/`commit`/`cancel` 三种信号推过来。真正的"下一个是谁"和"提交"留在这边 ——
// 项目顺序(`openProjects`,localStorage 状态)从来只活在渲染层,主进程压根不掌握。
//
// ── 这一格状态**故意不放进 React state** ─────────────────────────────────────
// 理由和 tab-numbers.tsx 的 useHotNumberFamily / which-key.tsx 的 shown 一模一样:连按 `/`
// 是这个功能存在的**唯一理由**恰恰是高频按键,放进 App 的 useState 就是"每敲一下全树重渲染
// 一次"——比改造前的"切一次项目重渲染一次"还糟。所以是模块级的一格值 + 订阅,只有
// <ProjectSwitchHUD/> 自己订阅它。

import { useEffect, useSyncExternalStore } from 'react'
import type { ProjectSwitchSignal } from '../../shared/keybinds'
import type { Project } from '../../shared/project'
import { message } from './echo'
import { cycleProject, stripOrder } from './project-strip'
import { getHotFam, subscribeHotFam } from './tab-numbers'
import { eventSignature, kbRef, shortcutCaptureRef } from './ui-shared'

/** `previewing`:手指还按着,框跟手挪,`pid` 没变。`fading`:已经松手提交,`pid` 也已经
 *  是 `selectedId` 了,框停在原地等**目标项目真的渲染出来**之后再淡出——不是松手那一刻就
 *  瞬间消失(用户反馈过这个瞬间消失不够顺,想要"确认切过去了"这一下回馈)。 */
export type ProjectSwitchPhase = 'previewing' | 'fading'

export interface ProjectSwitchView {
  /** 进入预览态那一刻的标签条快照(strip 顺序)。手指按着的这几百毫秒里项目列表几乎不可能
   *  变,不必每敲一下 `/` 都重新算一遍 `openProjects` —— HUD 照着这份快照画,列表本身不跳动。 */
  order: readonly Project[]
  /** 此刻预览选中的项目 id —— 还没提交,`pid` 原地不动。`fading` 阶段它就是已经生效的 `pid`。 */
  selectedId: string
  phase: ProjectSwitchPhase
}

export interface ProjectSwitchContext {
  /** 当前真正生效的项目(还没提交时,预览态之外的一切读的都是它)。 */
  pid: string
  /** 标签条上打开着的项目,注册序(未排过 strip 序;`cycleProject`/`stripOrder` 自己排)。 */
  openProjects: readonly Project[]
  /** 提交:即 `switchProject`。整个手势(按住 ⌘ 连按几下 `/`)只在松手那一刻调它一次。 */
  commit: (id: string) => void
}

/** 淡出动画本身的时长——和 `styles.css` 里 `.projswitch` 的 `opacity` transition 时长要
 *  对得上,这里单独存一份常量是因为 `commit()` 得知道"多久之后才可以真的清空 `shown`",
 *  不能只靠 CSS 自己跑完(不然中途再来一轮新手势,旧的 setTimeout 触发会把新状态清掉——
 *  见下面 `fadeGen` 那道闸)。 */
const FADE_MS = 220

let shown: ProjectSwitchView | null = null
const shownSubs = new Set<() => void>()
const getShown = (): ProjectSwitchView | null => shown
const subscribeShown = (cb: () => void): (() => void) => {
  shownSubs.add(cb)
  return () => {
    shownSubs.delete(cb)
  }
}
function setShown(next: ProjectSwitchView | null): void {
  if (shown === next) return
  shown = next
  for (const cb of shownSubs) cb()
}

/** HUD 此刻该画什么。`null` = 不画。只有 `<ProjectSwitchHUD/>` 自己订阅它。 */
export function useProjectSwitchView(): ProjectSwitchView | null {
  return useSyncExternalStore(subscribeShown, getShown, getShown)
}

/**
 * 最新的 `{ pid, openProjects, commit }`。**在渲染函数体里直接赋值**(不进 effect),和
 * `ui-shared.tsx` 的 `kbRef.current = kbNow` 同一个写法:下面 `useProjectSwitchSignal` 的
 * mount-once 订阅靠它读到当前帧的值。
 */
const ctxRef: { current: ProjectSwitchContext } = {
  current: { pid: '', openProjects: [], commit: () => {} }
}

// 每提交一次(不论是「连按⌘/松手」还是下面 `jumpAndFlash` 的「按一下就该切」)+1;过期的
// 淡出计时器靠比这个数来判断"我还作数吗"。两条路径共用同一个计数器,免得各自起一份、
// 中途撞在一起时旧的那份计时器把新状态清掉。
let fadeGen = 0

/**
 * 提交之后"等目标项目真渲染完再淡出"那一段轮询——`commit()`(⌘/ 松手)和 `jumpAndFlash()`
 * (⌘⌥数字直接跳)提交的时机不同,但提交*之后*要做的事完全一样,所以拆出来共用。
 *
 * "渲染完毕"没有现成的 hook,只能近似:轮询 `ctxRef.current.pid`(每次 App 渲染都会更新,
 * `switchProject` 走完 IPC 往返、`setProjectList` 落地那一帧就会等于目标 id)直到它真的
 * 变成目标项目,再等两帧 rAF(经验做法:两次 rAF 之间浏览器保证至少画完一帧)让那一次
 * 重渲染真正画出来,**这才**把 `phase` 推进到 fading 触发 opacity 淡出;`gen` 没变才动手,
 * 免得中途又开始了新一轮手势/新一次跳转时被这个过期的计时器打断。保底 1.5s 超时——IPC
 * 卡住也不能让框永远挂着不淡出。
 */
function fadeAfterCommit(view: ProjectSwitchView, gen: number): void {
  const deadline = Date.now() + 1500
  const waitForPidThenFade = (): void => {
    if (gen !== fadeGen) return
    if (ctxRef.current.pid !== view.selectedId && Date.now() < deadline) {
      requestAnimationFrame(waitForPidThenFade)
      return
    }
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (gen !== fadeGen) return
        setShown({ ...view, phase: 'fading' }) // 这一刻才真的开始淡出
        window.setTimeout(() => {
          if (gen === fadeGen) setShown(null)
        }, FADE_MS)
      })
    )
  }
  requestAnimationFrame(waitForPidThenFade)
}

/**
 * 框还留在原地等的是「⌘⌥这两个修饰键松开了没」——`getHotFam()==='project'` 就是"select-project"
 * 这一族的修饰键此刻还按着(`tab-numbers.tsx` 那份"此刻按住的是哪一族"状态,数字角标点不
 * 点亮用的也是它)。还按着就订阅它的下一次变化再复查一遍(可能变化的不是它,比如中途按了
 * 别的修饰键又松开),真的变成别的族了才交给 `fadeAfterCommit` 走"等渲染完→两帧 rAF→淡出"
 * 那一套。`gen` 没变才动手——期间又按了一次数字(还按着 ⌘⌥连着跳下一个),新的 `jumpAndFlash`
 * 早把 `fadeGen` 往前挪了一格,这个订阅回调发现自己过期就地放弃,不会跟新的框打架。
 */
function waitForModsRelease(view: ProjectSwitchView, gen: number): void {
  if (gen !== fadeGen) return
  if (getHotFam() !== 'project') {
    fadeAfterCommit(view, gen)
    return
  }
  const off = subscribeHotFam(() => {
    off()
    waitForModsRelease(view, gen)
  })
}

/**
 * Cmd+Option+数字直接跳到第 N 个项目——不是「连按⌘/预览+松手提交」的手势,是「按一下就该
 * 切」,但同样想要 HUD 那条"框滑过去"的反馈,而不是瞬间跳变。复用同一套状态机:框直接摆到
 * 目标(HUD 自己会做"从当前 is-active 滑过去"那一步,见 project-switch-hud.tsx 的
 * `useTabAnchorRect`),立刻提交——**但框不会立刻开始淡出**:用户反馈过"按下数字就切走了,
 * 框却已经开始消失",他想要的是"⌘⌥这两个修饰键还按着,框就一直留着"(仿 macOS Cmd+Tab:
 * 手指不抬,选择框不收起),连按第二个数字就直接从当前框位置再滑到下一个目标。真正开始淡出
 * 要等 `waitForModsRelease` 确认修饰键已经松开。
 */
export function jumpAndFlash(id: string): void {
  const { pid, openProjects, commit } = ctxRef.current
  if (id === pid) return // 已经在这个项目上,没什么可切、也没什么框好滑
  const gen = ++fadeGen
  const view: ProjectSwitchView = { order: stripOrder(openProjects), selectedId: id, phase: 'previewing' }
  setShown(view)
  commit(id)
  waitForModsRelease(view, gen)
}

/**
 * 盯住主进程推来的 `step`/`commit`/`cancel` 信号。**在 App 里调用一次**(每次渲染传最新的
 * `ctx` 进来,函数体里直接更新 `ctxRef`),它自己不返回值、不持有会触发重渲染的 state。
 */
export function useProjectSwitchSignal(ctx: ProjectSwitchContext): void {
  ctxRef.current = ctx

  useEffect(() => {
    const step = (delta: 1 | -1): void => {
      fadeGen++ // 上一轮的淡出计时器(如果还没跑完)从这一刻起作废——这轮是新的预览态
      const { pid, openProjects } = ctxRef.current
      const from = shown ? shown.selectedId : pid
      const next = cycleProject(openProjects, from, delta)
      if (!next) return message('没有别的项目开着,切不过去') // 不说的话像是这个键坏了
      setShown({ order: shown ? shown.order : stripOrder(openProjects), selectedId: next, phase: 'previewing' })
    }
    const commit = (): void => {
      const view = shown
      if (!view) return
      const gen = ++fadeGen
      // 框先原地留着(选中的就是它)、`phase` 先不动——**这里不能提前切成 fading**:HUD
      // 组件直接照 `phase === 'fading'` 决定 opacity(`project-switch-hud.tsx`),提前切了
      // CSS transition 立刻就跑,视觉上等于松手瞬间就开始淡出,跟"目标项目真的渲染完毕"
      // 完全没关系(踩过这个坑:手测截图量到松手 30ms 后 opacity 已经掉到 0.45,说明淡出在
      // commit() 这一行就起跑了,而不是等下面轮询确认之后)。真正的 fading 要等下面确认。
      ctxRef.current.commit(view.selectedId)
      fadeAfterCommit(view, gen)
    }
    const cancel = (): void => {
      setShown(null) // 不调 commit —— pid 全程没动过,没有"渲染完毕"这一说,直接消失
    }
    const off = window.api.shortcuts.onProjectSwitch((signal: ProjectSwitchSignal) => {
      if (signal.kind === 'step') step(signal.delta)
      else if (signal.kind === 'commit') commit()
      else cancel()
    })
    return () => {
      off()
      setShown(null) // 卸载(理论上不会发生,App 是根组件)时别留着一个提交不了的悬空预览态
    }
  }, [])
}

/**
 * 吞掉 `⌘/`、`⌘⇧/` 的 keydown,别让它们漏进 Monaco(`⌘/` 是编辑器"切换注释"的快捷键)或
 * 输入框。仿 `tab-numbers.tsx` 的 `swallow()`:`window` 捕获阶段拦,**只拦 keydown,
 * 不拦 keyup** —— keyUp 必须原样传到 `before-input-event`,那是主进程判断"⌘ 松开 = 提交"
 * 的唯一信号(坑①:一旦这条也被 preventDefault,同一次按压期间独立释放的 ⌘ 的 keyUp
 * 两侧都会彻底收不到,见 `e2e/shortcut-mods-probe.mjs` S6/S7)。
 *
 * 在 App 里调用一次,不产生任何 state、不引起重渲染。
 */
export function useProjectSwitchKeys(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (shortcutCaptureRef.current) return // 设置里正在录这两条的键位,原样交给录制器
      const sig = eventSignature(e)
      if (!sig) return
      if (sig !== kbRef.current['toggle-workspace'] && sig !== kbRef.current['cycle-project-back']) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}
