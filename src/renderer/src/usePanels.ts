// 窗口面板的显隐 —— 历史栏 / 右侧面板 / 底部终端共用的一份状态。
//
// 三块面板此前各自为政:historyOpen 住在 useHistory、previewOpen 住在 App、showTerm 住在
// EditorPane 里(于是收起右侧面板会连 pty 一起杀掉)。这个 hook 把它们收成一张
// Record<PanelId, boolean>,并统一做三件事:localStorage 持久化、订阅主进程那条
// `shortcut:toggle-panel`、在展开时跑各自的副作用。
//
// 面板的清单在 shared/panels.ts —— 加一块面板不用改这个文件。

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { layoutForAction, LAYOUTS } from '../../shared/layouts'
import { PANELS, PANEL_IDS, isPanelId, type PanelId } from '../../shared/panels'
import { message } from './echo'
import { cssMs, prefersStill } from './motion'

const storeKey = (id: PanelId): string => `selena:panel:${id}`

/**
 * 还原铺满时工具条该回到什么样 —— 「我替你收起来了」那段的记账。键在 ⇔ 正处在那段里。
 * 主人是文件末尾的 `useToolbarYieldsToMax`;`apply`(布局预设)会改写它。
 */
const TOOLBAR_BEFORE_MAX = 'selena:toolbarBeforeMax'

/**
 * 展开 / 收起某块面板时顺带要做的事(例如展开右侧面板要先收起秘书 —— 她挡着它)。
 *
 * App 每次渲染都传一个新对象进来,hook 存进 ref 后再调用,所以回调里读到的永远是最新的
 * App 闭包,不会因为 hook 只订阅一次 IPC 而看到开会时那一帧的旧状态。
 */
export type PanelEffects = Partial<Record<PanelId, (open: boolean) => void>>

export interface PanelsState {
  open: Record<PanelId, boolean>
  /** 翻转一块面板(标题栏按钮和快捷键共用这一条)。 */
  toggle: (id: PanelId) => void
  /** 显式设成某个状态(「打开代码 tab」这类要求面板必须是开着的场合)。 */
  set: (id: PanelId, next: boolean) => void
  /**
   * **一次把四块全设好** —— 布局预设(shared/layouts.ts)专用。
   *
   * ⚠️ 为什么不让调用方循环调 `set`:那是四次 `setOpen`,而下面那个 layout effect 是按
   * **一次 `open` 变化**跑一轮的。四次更新即便被 React 批到一帧里,`prevRef` 也只比一次 ——
   * 结论一样;真正的差别在**可读性与意图**:预设是一个原子动作("摆成开发"),写成四次
   * 翻转的话,以后谁想在中间插一句判断都会把它拆散。这里就一句,拆不了。
   */
  apply: (next: Record<PanelId, boolean>) => void
  /**
   * 只留对话这一块(⌃X 1);再来一次把收掉的几块照原样还回去。
   *
   * 收掉之后人自己又动过面板,那份「原样」就作废 —— 还回去会把他后来的摆法冲掉。
   */
  toggleSolo: () => void
  /** 这会儿再来一次 `toggleSolo` 是不是「还回去」。 */
  canUnsolo: boolean
  /**
   * 这一块**刚刚**从收起变成展开 —— 调用方据此挂一个 `is-entering` 类,CSS 那边给它一段入场。
   *
   * ⚠️⚠️ **它存在的全部意义是那条首帧判断**(见下面 `prevRef` 那段)。少了它、改成"节点一
   *    出现就演"的纯 CSS 写法,**每次启动四块面板会各演一遍** —— 而那不是用户此刻的动作,
   *    是在恢复上次的布局。启动时演一遍开合,读起来像"这个 app 每次都要重新搭一次台"。
   *
   * ⚠️ 少动效档下**恒为空**(不是"进了但时长 0"):那一档 `--dur-*` 是 0ms,真进了就是多一次
   *    无谓的重渲染。这条和 `motion.ts` 的 `useLeave` 是同一个取舍,理由也写在那儿。
   */
  entering: Partial<Record<PanelId, boolean>>
}

/** 四块全收 —— 和「专注」预设同一个样子,所以布局按钮上写的也是「专注」。 */
const SOLO: Record<PanelId, boolean> = LAYOUTS[0].open

/** 开合的初值:读 localStorage,没有就用表里的 defaultOpen。 */
function initialOpen(): Record<PanelId, boolean> {
  const out = {} as Record<PanelId, boolean>
  for (const p of PANELS) {
    const v = localStorage.getItem(storeKey(p.id))
    out[p.id] = v === null ? p.defaultOpen : v === '1'
  }
  return out
}

export function usePanels(effects: PanelEffects): PanelsState {
  const [open, setOpen] = useState<Record<PanelId, boolean>>(initialOpen)
  const effectsRef = useRef(effects)
  effectsRef.current = effects

  const set = useCallback((id: PanelId, next: boolean): void => {
    setOpen((prev) => {
      if (prev[id] === next) return prev
      // 副作用在**状态更新函数里**跑会在 StrictMode 下被调用两次,所以只在这儿决定新状态,
      // 真正的副作用交给下面那个 effect 按变化去做。
      return { ...prev, [id]: next }
    })
  }, [])

  const toggle = useCallback((id: PanelId): void => {
    setOpen((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])

  const apply = useCallback((next: Record<PanelId, boolean>): void => {
    // 正铺满着(记账在)⇒ 把「还原时工具条该是什么样」改成预设的值:预设是一句显式的
    // 「工具条要这样」,还原那一下不该再拿铺满**之前**的旧值把它翻回去。
    // 不改的后果(B8,2026-11-06 真 Electron 复现):铺满时选「专注」,右侧一收铺满就结束,
    // 让位那条读到记账 '1' 当场把工具条放回来 —— 预设失效、按钮写「自定」。
    // ⚠️ 是**改写**不是删掉:选「开发 / 全开」时右侧仍开着、仍在铺满,记账一删,让位那条会
    //    重新记一笔、把预设刚打开的工具条又收掉(usePanels.test 钉着这一格)。
    if (localStorage.getItem(TOOLBAR_BEFORE_MAX) !== null) {
      localStorage.setItem(TOOLBAR_BEFORE_MAX, next.toolbar ? '1' : '0')
    }
    // 已经就是这套 ⇒ 返回原对象,不制造一次空的重渲染(同 `set` 那条短路)。
    setOpen((prev) => (PANEL_IDS.every((id) => prev[id] === next[id]) ? prev : { ...next }))
  }, [])

  const beforeSolo = useRef<Record<PanelId, boolean> | null>(null)
  const isSolo = PANEL_IDS.every((id) => open[id] === SOLO[id])
  const canUnsolo = isSolo && beforeSolo.current !== null
  useLayoutEffect(() => {
    if (!isSolo) beforeSolo.current = null
  }, [open, isSolo])
  const toggleSolo = (): void => {
    const back = canUnsolo ? beforeSolo.current : null
    beforeSolo.current = back ? null : open
    apply(back ?? SOLO)
  }

  const [entering, setEntering] = useState<Partial<Record<PanelId, boolean>>>({})

  // 持久化 + 副作用。用一份「上一次的值」自己比对,而不是给每块面板写一个 useEffect ——
  // 面板数量是会变的,循环才不用回来加代码。
  //
  // ⚠️⚠️ **必须是 `useLayoutEffect`,不能是 `useEffect`** —— 逐帧探针当场抓到的(判据是
  //    `MJ`,单帧最大跳幅):历史栏和工具条是**条件渲染**的,`open` 翻成 true 的那一次
  //    渲染里节点已经挂上去了,而 `entering` 要等 effect 之后才有。用普通 effect 的话浏览器
  //    会先按"完全不透明"**画出一帧**,下一帧才跳回 0 开始淡入 —— 探针读到 MJ=1.0,肉眼是
  //    "闪一下再淡进来",比没有动画更糟。layout effect 在绘制**之前**跑完,节点从第一帧起
  //    就带着 `data-entering`。
  //    (`motion.ts` 的 `useLeave` 因为完全相同的理由用 layout effect,那儿记着原始出处。)
  const prevRef = useRef<Record<PanelId, boolean> | null>(null)
  useLayoutEffect(() => {
    const prev = prevRef.current
    prevRef.current = open
    const timers: number[] = []
    // 入场动画的时长只有 CSS 一口时钟(styles.css 的 `--dur-3`)—— 这里读回去,不另写一份。
    const ms = prefersStill() ? 0 : cssMs('--dur-3')
    for (const p of PANELS) {
      const now = open[p.id]
      if (prev && prev[p.id] === now) continue
      localStorage.setItem(storeKey(p.id), now ? '1' : '0')
      // 首帧(prev === null)不跑副作用:那是「恢复上次的布局」,不是用户此刻的动作 ——
      // 在这儿跑会让每次启动都无缘无故把秘书收掉。
      if (!prev) continue
      effectsRef.current[p.id]?.(now)
      // **同一条首帧判断**顺带管住入场动画:启动时恢复出来的那几块不演。见 `entering` 的注释。
      if (!now || !ms) continue
      setEntering((e) => ({ ...e, [p.id]: true }))
      timers.push(window.setTimeout(() => setEntering((e) => ({ ...e, [p.id]: false })), ms))
    }
    // 演到一半又被关掉 / 又开一次 ⇒ 这一轮的钟作废,由新的那一轮重新计时。
    return () => {
      for (const t of timers) window.clearTimeout(t)
    }
  }, [open])

  // 主进程那条单通道(⌘⌥L / ⌘⌥R / ⌘⌥B 都走它,靠 panelId 区分)。只订阅一次 —— toggle 是
  // 稳定引用,状态用函数式更新读,所以不需要把 open 挂进依赖。
  useEffect(() => {
    return window.api.shortcuts.onTogglePanel((id) => {
      // 载荷跨进程来 —— 主进程发的是表里的 id,但别把这当成不用验的理由。
      if (isPanelId(id)) toggle(id)
    })
  }, [toggle])

  // 布局预设(⌥M w f / w d / w a)。**订在这儿而不是 App 里** —— 它要做的事就是往这份状态
  // 里写四个值,而这份状态的主人是这个 hook。放 App 里等于让 App 代持一个只属于面板的动作。
  //
  // 载荷是 action id;查不到那一条就整条丢掉(桥那层已经验过一次白名单,这是第二道 ——
  // 表改过名字而某个进程还没重启时,静默不动比按一个不存在的布局强)。
  useEffect(() => {
    return window.api.shortcuts.onLayoutPreset((action) => {
      const def = layoutForAction(action)
      if (def) apply(def.open)
    })
  }, [apply])

  return { open, toggle, set, apply, toggleSolo, canUnsolo, entering }
}

/**
 * 右侧面板**铺满整块主区**(2026-09-04)。用来占满屏幕读文档 —— 密集的架构图
 * (mermaid、archify 出的 html)在半屏宽的面板里是被压小的,而不是"放不下"。
 *
 * ⚠️ **是布局偏好,不是会话状态**。存 localStorage,和 `chatFrac` 同一档;刻意不进
 *    `Tab.rightTabs` 那套 per-conversation 的东西 —— 长在那儿的话换条对话就缩回去了。
 *
 * ⚠️ 收起右侧面板不清这一位,于是「收起 → 再展开」仍然是铺满的;渲染判据一律写成
 *    `previewOpen && previewMax`。反过来,**面板没露着的时候不许翻它**:屏幕上什么都不变,
 *    要等下次打开面板才突然铺满,那时没人记得自己按过。`shownRef` = 它这会儿真在屏幕上。
 *
 * ⚠️ **不做成一块新面板**(不进 shared/panels.ts):那张表一条要派生出六样东西,而
 *    这不是"多一块界面",是同一块面板的另一档几何。
 */
export function usePreviewMax(shownRef: { readonly current: () => boolean }): [max: boolean, toggle: () => void] {
  const [max, setMax] = useState<boolean>(() => localStorage.getItem('selena:previewMax') === '1')
  const toggle = useCallback(() => {
    if (!shownRef.current()) {
      message('右侧面板没露出来,没有可以铺满的')
      return
    }
    setMax((v) => {
      localStorage.setItem('selena:previewMax', v ? '0' : '1')
      return !v
    })
  }, [shownRef])
  return [max, toggle]
}

/**
 * 右侧面板铺满时收起项目工具条,还原时放回去(2026-10-29)。`maxActive` = App 里的
 * `previewOpen && previewMax`。
 *
 * 之前的做法是铺满时把右侧面板自己的**标签条**收起来、鼠标碰顶边才浮出 —— 省出来的那一排
 * 高度是对的,但切标签 / 双击还原都得先去顶上摸一下,用户反馈"非常不方便"。现在反过来:
 * 标签条常驻,让出高度的是上面那条项目工具条(铺满是在读右边的东西,工具条上的仓库状态 /
 * 跑命令这一刻用不上)。
 *
 * ⚠️ **写真状态,不是渲染时派生。** 派生(`toolbarOpen && !maxActive`)看着更干净,但
 *    工具条显隐还连着别的东西(`dataset.toolbar` 给秘书算悬挂位、`toolbarNote` 收起时退回
 *    toast),派生值得一处处喂过去;而且铺满时点标题栏那颗工具条按钮会"按了没反应"。
 *    写真状态的话,铺满期间用户硬要把工具条叫出来也照常能叫。
 *
 * ⚠️ 进铺满前的状态记在 localStorage 而不是 ref:铺着关掉 app、下次启动还是铺着的,
 *    ref 一丢就再也不知道还原时该不该把工具条放回来。
 *    还原时**只往回开、不往回关**:进铺满前本就收着的,还原后仍然收着;铺满期间用户自己
 *    叫出来的,还原时也不替他收掉。
 *
 * ⚠️ `useLayoutEffect` 不是 `useEffect`:普通 effect 在绘制之后才跑,会先画出一帧"面板
 *    已经铺满 / 已经还原,工具条还没跟上",下一帧主区再被推一排 —— 肉眼是跳一下。e2e
 *    `preview-maximize-probe` 的 PM5 就是在这一帧上抓到工具条还不在的。
 *
 * (2026-11-07 从 App.tsx 原样挪过来:它和上面的 `apply` 共用这份记账,分住两个文件时
 *  谁也看不见谁,见 `apply` 上的 B8。)
 */
export function useToolbarYieldsToMax(maxActive: boolean, toolbarOpen: boolean, set: PanelsState['set']): void {
  useLayoutEffect(() => {
    const saved = localStorage.getItem(TOOLBAR_BEFORE_MAX)
    if (maxActive) {
      if (saved !== null) return
      localStorage.setItem(TOOLBAR_BEFORE_MAX, toolbarOpen ? '1' : '0')
      if (toolbarOpen) set('toolbar', false)
    } else {
      if (saved === null) return
      localStorage.removeItem(TOOLBAR_BEFORE_MAX)
      if (saved === '1') set('toolbar', true)
    }
  }, [maxActive, toolbarOpen, set])
}

interface PanelShape {
  open: Record<PanelId, boolean>
  /** 右侧露着、而且铺满着。收着的时候铺不铺满看不出来,一律算没有。 */
  max: boolean
}
const sameShape = (a: PanelShape, b: PanelShape): boolean => a.max === b.max && PANEL_IDS.every((id) => a.open[id] === b.open[id])

/** 撤回最多往回走几步。 */
const SHAPES_KEPT = 20

/**
 * **撤回上一次面板变动**(⌥M w u;Emacs 的 winner-undo)。返回的函数答「撤了没有」。
 *
 * 记的是样子不是动作,所以谁改的都算:标题栏按钮、布局预设、⌃X 0 / 1、点开文件时顺带弹出来的。
 * 连着按就一路往回;撤到的那个样子不再记成一步,不然第二下又把第一下撤掉了。
 */
export function usePanelUndo(panels: Pick<PanelsState, 'open' | 'apply'>, previewMax: boolean, toggleMax: () => void): () => boolean {
  const { open, apply } = panels
  const now: PanelShape = { open, max: open.right && previewMax }
  const nowRef = useRef(now)
  nowRef.current = now
  const settled = useRef(now)
  const past = useRef<PanelShape[]>([])

  const settle = (): void => {
    if (sameShape(settled.current, nowRef.current)) return
    past.current = [...past.current, settled.current].slice(-SHAPES_KEPT)
    settled.current = nowRef.current
  }
  // 一下动作常常分几拍落定(铺满之后工具条才跟着收):歇下来再记,别让人为一下按两次撤回。
  useEffect(() => {
    const t = setTimeout(settle)
    return () => clearTimeout(t)
  }, [open, previewMax])

  return () => {
    settle()
    const back = past.current.pop()
    if (!back) return false
    settled.current = back
    apply(back.open)
    // 收着的时候铺满那一位没人动得了,所以两边不一样只会是右侧正露着。
    if (back.open.right && back.max !== previewMax) {
      // 要铺回去:工具条「还原时该是什么样」按眼前的记,不然让位那条会拿撤回之后的样子记。
      if (back.max) localStorage.setItem(TOOLBAR_BEFORE_MAX, open.toolbar ? '1' : '0')
      toggleMax()
    }
    return true
  }
}
