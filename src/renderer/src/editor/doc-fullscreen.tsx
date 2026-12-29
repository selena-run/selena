// ─────────────────────────────────────────────────────────────────────────────
// 文档「全屏阅读」(2026-11-20)—— 右侧 md / html / pdf / svg / csv 预览铺满整个窗口。
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户原话:「右侧对于 html、md 等的渲染可以有一个类似于 mermaid 左上放大镜点击后的全屏效果,
// 这样就整个全部屏幕空间给这个文档」。范围:md / html / pdf / svg / csv 五种。
//
// ── 为什么是**原地铺满**,不是 mermaid 那种 portal 克隆 ───────────────────────────
// mermaid 查看层(mermaid-viewer.tsx)克隆一份 SVG 进 body,对静态图没代价。搬到文档上:
//   · html / pdf 是 iframe —— 挪一下 DOM 就**整页重载**,页面脚本状态、滚动位置全丢;
//   · md 的选区、编辑模式、⌘F 查找栏、跳转栈认的 `data-doc-path` / docRef 都挂在原处。
// 所以 DOM 一个节点都不动,只给面板正文那层加 `.is-docfull`:`position: fixed; inset: 0`。
//
// ── 为什么**不用** Popover API / top layer ───────────────────────────────────────
// top layer 能一步跳出所有祖先的包含块和层叠上下文,看起来最省事;代价是**任何 portal 到
// body 的浮层都被压在它底下**:mermaid 的放大镜按钮(`.mzv-hover`)、查看层、图片灯箱、右键
// 菜单、配色下拉 —— 全屏里看 md 正好最需要的那几样全部点不到。
// 于是走普通的 fixed + z-index(`--z-docfull`,夹在标题栏和 `--z-anchored` 之间),祖先上
// 那些会困住 fixed 的属性(壁纸模式的 `backdrop-filter`、右侧铺满的 `z-index: 100`、入场
// 淡入的 opacity……)只在全屏期间由 styles.css 的 `.app :has(.is-docfull)` 那条中和掉。
//
// ── 退出 ─────────────────────────────────────────────────────────────────────
//   · 工具条上同一颗按钮(铺满后工具条跟着上来,按钮还在原位);
//   · Esc —— 走取消链 MODE 档:查找栏(PANEL)、浮层、就地编辑都比它内,先撤那些;比
//     RUNNING 外,所以全屏时按 Esc 不会把正在跑的那一轮掐掉。
//   · 焦点在 html 那枚 iframe 里时 Esc 到不了父文档(不透明源,跨文档不冒泡)—— 预览桥
//     把它转成一条 `esc` 消息,父侧在外壳上派 `DOC_ESC_EVENT`(html-doc-bridge.ts),冒泡到
//     这一层。pdf 是 PDFium 扩展页,没有桥,只能点按钮。
//   · ⌘⇧F(`doc-fullscreen`,global,同一记进出)—— 见下面「快捷键落到哪一份」。
//
// ── 快捷键落到哪一份 ─────────────────────────────────────────────────────────
// 主进程只发一个空信号,它不知道右侧此刻摆的是什么。每个 useDocFullscreen 实例登记成一个
// 「目标」,信号来了由 toggleDocFullscreenByKey 挑:
//   ① 有任何一份正铺着 → 全部退出(只会有一份;"看不见却还铺着"的那种也一起收掉);
//   ② 否则在**看得见、此刻能铺满**的那些里挑:焦点在谁里面挑谁,都不沾就挑最后登记的;
//   ③ 一份都没有 → 什么都不做(这一记已经被主进程吃掉了,没有别的含义可以退回去)。
// "看得见"认 checkVisibility —— 其他项目的编辑器、没激活的右侧标签都是 display:none
// 藏着的,它们的 allowed / canEnter 可能为真。

import { useCallback, useEffect, useRef, useState } from 'react'
import { CANCEL_LEVEL, useCancelable } from '../cancel-stack'
import { IconShrink, IconZoomInGlyph } from '../glyphs'
import { usePreviewPopoverWhile } from '../preview-popover'
import { TRAFFIC_LIGHT_REMEASURE_EVENT } from '../useTrafficLightSync'
import { DOC_ESC_EVENT } from './html-doc-bridge'

/** 铺满时挂在面板正文那层上的类。styles.css 同名规则 + 祖先中和规则都认它。 */
export const DOC_FULL_CLASS = 'is-docfull'

export interface DocFullscreen {
  full: boolean
  toggle: () => void
  exit: () => void
  /** 挂到铺满的那层上 —— 用来接 iframe 里转出来的 Esc。 */
  ref: (el: HTMLElement | null) => void
}

// ── 快捷键的目标登记表 ──────────────────────────────────────────────────────
interface Target {
  el: () => HTMLElement | null
  canEnter: () => boolean
  isFull: () => boolean
  set: (v: boolean) => void
}
// 数组而不是 Set:② 里"都不沾就挑最后登记的"要靠插入顺序(同 use-keymap.ts 的注册栈)。
const targets: Target[] = []

function visible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false
  const cv = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility
  return cv ? cv.call(el) : el.getClientRects().length > 0
}

/** 屏幕上此刻有没有哪一份正铺着。藏在别的项目里还铺着的不算。 */
export const docIsFull = (): boolean => targets.some((t) => t.isFull() && visible(t.el()))

/**
 * ⌘⇧F 落地。返回这一记有没有接住(没接住 = 右侧没有能铺满的文档)。
 * 规则见文件头「快捷键落到哪一份」。
 */
export function toggleDocFullscreenByKey(): boolean {
  const on = targets.filter((t) => t.isFull())
  if (on.length) {
    for (const t of on) t.set(false)
    return true
  }
  const cands = targets.filter((t) => t.canEnter() && visible(t.el()))
  if (!cands.length) return false
  const focused = document.activeElement
  const pick = cands.find((t) => focused && t.el()?.contains(focused)) ?? cands[cands.length - 1]
  pick.set(true)
  return true
}

/**
 * @param allowed 此刻还允许待在全屏里吗。变成 false(面板被切走 / 换到 git 视图 / 没有文件了)
 *   就自动退出 —— 否则下次回来时一块"看不见的全屏"会盖在别的东西上。
 * @param canEnter 此刻能**进**全屏吗(就是按钮露不露出来的那个判据)。只给快捷键用:
 *   按钮那边调用处自己判,这里拿它决定 ⌘⇧F 落不落到这一份。
 */
export function useDocFullscreen(allowed: boolean, canEnter = true): DocFullscreen {
  const [full, setFull] = useState(false)
  const exit = useCallback(() => setFull(false), [])
  const toggle = useCallback(() => setFull((v) => !v), [])

  useEffect(() => {
    if (!allowed) setFull(false)
  }, [allowed])

  useCancelable(
    CANCEL_LEVEL.MODE,
    () => {
      if (!full) return false
      setFull(false)
      return true
    },
    full
  )

  // 右侧可能有原生 WebContentsView(网站标签),它永远画在 HTML 之上 —— 全屏期间让它让位。
  usePreviewPopoverWhile(full)

  // 红黄绿灯的锚点跟着换:铺满时对着本层工具条居中,退出时回到品牌磁贴(useTrafficLightSync.ts)。
  // 首次挂载那一下(full=false)也会派一次 —— 无害,那边 rAF 合帧,多量一次而已。
  useEffect(() => {
    window.dispatchEvent(new Event(TRAFFIC_LIGHT_REMEASURE_EVENT))
  }, [full])

  // state 而不是 ref:FilePreviewPane 每一档的根节点是同一个 div(React 复用),但 EditorPane
  // 换 git 视图之类会让节点换人,监听器得跟着挂到新那个上。
  const [el, setEl] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (!el || !full) return
    const onEsc = (): void => setFull(false)
    el.addEventListener(DOC_ESC_EVENT, onEsc)
    return () => el.removeEventListener(DOC_ESC_EVENT, onEsc)
  }, [el, full])

  // 毛玻璃顶条(`[data-doc-glass]`,styles.css 同名段)要知道工具条有多高:正文的上内边距、
  // 查找栏 / 悬浮目录的让位都按它算。量的是本层直属那条 `.editor__bar` —— 换档(预览 / 源码)
  // 时 React 可能换掉那个节点,所以直属子节点一变就重新挂。不全屏时不量也不留变量。
  useEffect(() => {
    if (!el || !full) return
    let bar: HTMLElement | null = null
    const write = (): void => {
      if (bar) el.style.setProperty('--docbar-h', `${bar.offsetHeight}px`)
    }
    // jsdom 没有 ResizeObserver(单测里挂着这个 hook)—— 没有就只在挂上 / 换节点时量一次。
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(write)
    const attach = (): void => {
      const next = el.querySelector<HTMLElement>(':scope > .editor__bar')
      if (next === bar) return
      if (bar) ro?.unobserve(bar)
      bar = next
      if (bar) {
        ro?.observe(bar)
        write()
      }
    }
    attach()
    const mo = new MutationObserver(attach)
    mo.observe(el, { childList: true })
    return () => {
      mo.disconnect()
      ro?.disconnect()
      el.style.removeProperty('--docbar-h')
    }
  }, [el, full])

  // 登记成 ⌘⇧F 的目标。读数走 ref,登记项本身只在挂载 / 卸载时进出(同 use-keymap.ts 的路数)。
  const live = useRef({ el, full, can: allowed && canEnter })
  live.current = { el, full, can: allowed && canEnter }
  useEffect(() => {
    const t: Target = {
      el: () => live.current.el,
      canEnter: () => live.current.can,
      isFull: () => live.current.full,
      set: setFull
    }
    targets.push(t)
    return () => {
      const i = targets.indexOf(t)
      if (i >= 0) targets.splice(i, 1)
    }
  }, [])

  return { full, toggle, exit, ref: setEl }
}

/** 工具条上那颗。图标:进 = 放大镜(同 mermaid「看大图」那颗,用户点名要的就是那个效果);
 *  出 = 两角朝内(macOS 退出全屏那一族)。不用 IconGrow 进:那枚已经是右侧标签条上「铺满面板」
 *  的图标,两颗同图标、语义不同,会被当成同一个按钮。 */
export function DocFullscreenButton({
  full,
  onToggle,
  keyHint
}: {
  full: boolean
  onToggle: () => void
  /** 已格式化好的快捷键(如 `⌘⇧F`);没传或解绑了就不写。 */
  keyHint?: string
}) {
  const label = full
    ? `退出全屏阅读(Esc${keyHint ? ` / ${keyHint}` : ''})`
    : `全屏阅读:这份文档铺满整个窗口${keyHint ? `(${keyHint})` : ''}`
  return (
    <button
      className={`pane__header-btn${full ? ' is-active' : ''}`}
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={full}
      data-doc-fullscreen=""
      onClick={onToggle}
    >
      {full ? <IconShrink size={13} /> : <IconZoomInGlyph size={13} />}
    </button>
  )
}
