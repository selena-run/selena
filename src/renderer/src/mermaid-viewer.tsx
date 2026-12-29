// ─────────────────────────────────────────────────────────────────────────────
// mermaid 图的「看大图」(2026-10-27)—— 悬停按钮 + 全屏查看层。
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户原话:「对于电脑端的 mermaid 图片,我希望可以有个点击看大图的浮动按钮,光标放上去再
// 显示,可以放在左上角,点击后展示图片,可以放大缩小,左右拖动,类似 iOS 端效果。方便查看
// 信息比较密集的图。」iOS 那半边是 ios/Selena/UI/Chat/WideContentDetail.swift。
//
// ── 按钮为什么是**委托式**的一颗,而不是每张图里塞一颗 ──────────────────────────
// 电脑端有两条画图的路(md 预览走 mermaid-blocks.ts 的 DOM 后处理,聊天走 ui-shared.tsx 的
// MermaidFigure),产物都是 `div.md-mermaid`。往两条路里各塞一颗按钮的代价:
//   · `.md-mermaid` 自己是 `overflow-x: auto` 的滚动容器,`position: absolute` 的子节点会
//     跟着图一起横向滚走(和 editor/image-view.tsx 文件头「工具条为什么在滚动容器外面」同一笔账);
//   · md 预览那条路一重写 innerHTML(换主题 / 改文件)就会把按钮一起抹掉,得再补一遍;
//   · md-blocks.ts / find-doc / jump-sites 这些按 DOM 读正文的都得学会跳过它。
// 所以这里是**全窗口一颗**:document 上听 pointerover,指针落进哪张 `.md-mermaid` 就把按钮
// `position: fixed` 摆到那张图**此刻可见部分**的左上角。以后第三条画图的路只要产物还叫
// `.md-mermaid`,零改动就有按钮。
// ```plotly 的快照(`.md-plotly`,2026-12-17 P1)也走这颗按钮,点开是 plotly-viewer.tsx 的活图。
//
// ── 查看层为什么是**内联 SVG** 而不是 `<img src=data:svg>` ────────────────────────
// 后者能直接复用 editor/image-view.tsx 那整套,但 mermaid 吐的 SVG 不是自包含的:
//   · 字体写的是 `var(--font-ui, system-ui)`(shared/mermaid.ts),图片上下文里变量全失效;
//   · 节点标签是 foreignObject 里的 HTML,量宽度时用的是**本文档**的样式。
// 换一个渲染上下文,字宽一变标签就探出框外(那一族坑见 shared/mermaid.ts 的 wrappingWidth
// 那段)。内联克隆在同一个文档里画,和气泡里那张逐像素同源。适配/档位的算术照样复用
// editor/image-fit.ts,工具条复用 `.imgtools` 那套外观。
//
// ── 缩放走**布局尺寸**,平移走 transform ──────────────────────────────────────────
// 放大写的是外层 div 的 width/height(SVG 跟着 100% 撑开),不是 `scale()`:Chromium 对
// transform 缩放的矢量层可能按旧倍率栅格化再拉伸,密图放大后正是要看清的那些小字会糊。
// 平移只是 translate,不重排。

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canZoom,
  clampZ,
  fitScale,
  fmtPercent,
  initialMode,
  isFit,
  nextFit,
  zoomStep,
  type FitMode,
  type Size
} from './editor/image-fit'
import { useFocusReturn } from './focus-return'
import type { PlotlyTheme } from './plotly-spec'
import { PlotlyViewer } from './plotly-viewer'
import {
  IconFitHeightGlyph,
  IconFitWholeGlyph,
  IconFitWidthGlyph,
  IconZoomInGlyph,
  IconMinus,
  IconPlus,
  IconXGlyph
} from './glyphs'

/** 一张要放大看的图:克隆好、id 改过名的 SVG 标记 + 它的自然尺寸(CSS px)。 */
export interface DiagramView {
  html: string
  w: number
  h: number
  /** 原图坐在哪张「纸」上(md 预览配色钉成浅色纸面 / 深色时的 `data-md-theme`,editor/preview-theme.tsx)。
   *  图的配色是按那张纸烤的,查看层得铺同一张纸 —— 不然一张浅色纸上的图会被摆到深色皮的底上看。
   *  没有(跟皮肤 / 聊天里的图)= 查看层照旧跟皮。 */
  paper?: string
  /** ```plotly 图(2026-12-17 P1):有这个就不看 html / w / h,整块交给 plotly-viewer.tsx 画活图。
   *  `theme` 是打开那一刻在原图容器里读的配色(同快照,钉了纸面的 md 预览里是纸面的颜色)。 */
  plotly?: {
    /** 交给 Plotly 的源码:带 `src` 的是读完文件展开过的那份(diagram-blocks 的 resolvePlotlySrc)。 */
    src: string
    theme: PlotlyTheme
    /** 视角按哪段源码记(作者写的那段,plotly-camera.ts);和 `src` 一样时可不给。 */
    camKey?: string
    /** 展开过文件的不按手写源码的长度封顶(见 preparePlotly 的 maxSrc)。 */
    expanded?: boolean
  }
}

/** `.md-plotly` 的占位(`is-pending`,快照还没出来)不算 —— 那时候点开看到的和页面上的对不上。 */
const FIG_SELECTOR = '.md-mermaid, .md-plotly:not(.is-pending)'
/** 按钮离可见区左上角的内缩。 */
const INSET = 8
/** 可见部分矮于 / 窄于这个数就不出按钮 —— 只露一条边的图,按钮会压在别的内容上。 */
const MIN_VISIBLE = 40
/** 放大后允许拖出边界的余量 —— 0 的话贴边那一下手感是"撞墙",留一点能看出已经到头了。 */
const PAN_SLACK = 48
/** 指针移动超过这个距离才算"拖",否则算一次点击(双击判定也靠它不被拖动吞掉)。 */
const DRAG_THRESHOLD = 4

const FIT_LABEL: Record<FitMode, string> = {
  whole: '完整显示',
  width: '宽度占满',
  height: '高度占满',
  actual: '原始大小',
  free: '自由缩放'
}

const FIT_ICON: Record<'whole' | 'width' | 'height', typeof IconFitWholeGlyph> = {
  whole: IconFitWholeGlyph,
  width: IconFitWidthGlyph,
  height: IconFitHeightGlyph
}

// ── 纯函数(单测钉住)─────────────────────────────────────────────────────────────

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * `el` 此刻**真正看得见**的那一块(视口坐标)—— 自己的 rect 依次和每个会裁剪的祖先求交,
 * 最后再和视口求交。
 *
 * 为什么不直接用图自己的 rect:一张高图滚了一半上去,它的左上角在滚动容器上沿外面,按钮
 * 摆在那儿就是被裁掉、看不见、点不到。要的是"可见部分的左上角"。
 *
 * **fixed 会跳出祖先的裁剪**:只有包含块链上的 overflow 才裁得到它。全屏阅读(`.is-docfull`,
 * doc-fullscreen.tsx)就是原地 `position: fixed; inset: 0`,DOM 不动 —— 祖先里还留着右侧面板
 * 那几层 `overflow: hidden`,rect 还在窗口右半边。不跳过的话,图的左缘会被夹到面板原来的左缘,
 * 按钮落在图中间(2026-12-11 用户报的)。所以过了一个 fixed 元素之后,往上只认能接住 fixed
 * 的那种祖先(`holdsFixed`)。
 */
export function visibleBox(el: Element, viewW: number, viewH: number): Box | null {
  const r = el.getBoundingClientRect()
  let box: Box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
  let escaped = getComputedStyle(el).position === 'fixed'
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p)
    if (escaped) {
      if (!holdsFixed(cs)) continue
      escaped = false
    }
    if (cs.position === 'fixed') escaped = true
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue
    const pr = p.getBoundingClientRect()
    box = {
      left: Math.max(box.left, pr.left),
      top: Math.max(box.top, pr.top),
      right: Math.min(box.right, pr.right),
      bottom: Math.min(box.bottom, pr.bottom)
    }
  }
  // escaped 一直到 body 都没被接住 = 包含块就是视口,下面和视口求交那一步就是它。
  box = {
    left: Math.max(box.left, 0),
    top: Math.max(box.top, 0),
    right: Math.min(box.right, viewW),
    bottom: Math.min(box.bottom, viewH)
  }
  return box.right - box.left >= MIN_VISIBLE && box.bottom - box.top >= MIN_VISIBLE ? box : null
}

/** 这个祖先会不会成为 fixed 后代的包含块(CSS Transforms / Filter / Containment 规定的那几种)。
 *  jsdom 的计算样式里这些多半是空串,按"没有"算。 */
function holdsFixed(cs: CSSStyleDeclaration): boolean {
  const set = (v: string | undefined): boolean => !!v && v !== 'none'
  return (
    set(cs.transform) ||
    set(cs.perspective) ||
    set(cs.filter) ||
    set(cs.backdropFilter) ||
    /\b(layout|paint|strict|content)\b/.test(cs.contain || '') ||
    /\b(transform|perspective|filter)\b/.test(cs.willChange || '') ||
    (!!cs.containerType && cs.containerType !== 'normal')
  )
}

/**
 * 一个轴上的平移夹取。`pos` 是内容左(上)边在画布里的位置,`size` 是内容**缩放后**的尺寸。
 *
 *   · 内容比画布小 ⇒ 钉在正中(桌面上没有刘海要躲,iOS 那边"始终可拖"的理由在这儿不成立,
 *     反而会让人拖丢了找不回来);
 *   · 内容比画布大 ⇒ 两边各最多拖出 `PAN_SLACK`,不会把图整个甩出画面。
 */
export function clampAxis(pos: number, size: number, view: number): number {
  if (size <= view) return (view - size) / 2
  return Math.min(PAN_SLACK, Math.max(view - size - PAN_SLACK, pos))
}

/**
 * 以 `cursor`(画布坐标)为不动点把倍率从 `k` 换成 `kNext`,回新的 `pos`。
 * 推导:光标压着的内容点 `p = (cursor − pos)/k`,换倍率之后要求 `pos' + p·kNext === cursor`。
 * (和 zoom-focal.ts 是同一道算术,那边是滚动量,这边是平移量。)
 */
export function focalPos(pos: number, k: number, kNext: number, cursor: number): number {
  return cursor - ((cursor - pos) / k) * kNext
}

/**
 * 某一档适配之后的起始位置:放得下就居中,放不下就**从头开始**(左 / 上边贴着画布)。
 * 图是从左上开始读的(TD / LR 都是),居中摆一张放不下的图,第一眼看到的是中间一截。
 */
export function startPos(size: number, view: number): number {
  return size <= view ? (view - size) / 2 : 0
}

/** 从 mermaid 的 `<svg>` 上取自然尺寸:viewBox 优先(mermaid 恒给),退回渲染尺寸。 */
export function naturalSizeOf(svg: SVGSVGElement): Size {
  const vb = svg.viewBox?.baseVal
  if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height }
  const r = svg.getBoundingClientRect()
  return { w: Math.max(1, r.width), h: Math.max(1, r.height) }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 克隆一张图给查看层用,**所有 id 改名**。
 *
 * 为什么非改不可:克隆出来的 SVG 和原图同时在文档里,箭头是 `marker-end="url(#…)"` 引用的 ——
 * 同名 id 时浏览器解析到**文档里第一个**,也就是气泡里那张原图里的 marker。平时看着没事;
 * 但原图一旦被卸载(虚拟化滚走、md 预览重写 innerHTML)或落进 display:none 的子树,查看层里
 * 的箭头就整批消失,不报错。改名之后两张图彻底各管各的。
 *
 * 改三处:元素自己的 id、属性里的 `url(#id)` / `#id`(href 那族)、`<style>` 文本里的 `#id`
 * (mermaid 的样式表整份挂在 `#<图 id>` 底下)。
 */
export function cloneForViewer(svg: SVGSVGElement, suffix = '-zv'): DiagramView {
  const nat = naturalSizeOf(svg)
  const c = svg.cloneNode(true) as SVGSVGElement
  // mermaid 写在 svg 上的 `style="max-width: …px"` 和 width="100%" —— 查看层自己管尺寸。
  c.removeAttribute('style')
  c.removeAttribute('width')
  c.removeAttribute('height')
  const ids = new Set<string>()
  for (const el of [c, ...Array.from(c.querySelectorAll('[id]'))]) {
    const id = el.getAttribute('id')
    if (!id) continue
    ids.add(id)
    el.setAttribute('id', id + suffix)
  }
  if (ids.size) {
    // 尾部的 lookahead 是关键:`#a-0` 后面还跟着 `_marker` / `-x` 就不算命中,正则会回溯去试
    // 更长的那个 id(`#a-0_marker`),不存在就原样留着。
    const alt = [...ids].map(escapeRe).join('|')
    const re = new RegExp(`#(${alt})(?![\\w-])`, 'g')
    const fix = (s: string): string => s.replace(re, (_m, id: string) => `#${id}${suffix}`)
    for (const el of [c, ...Array.from(c.querySelectorAll('*'))]) {
      if (el.tagName.toLowerCase() === 'style') {
        el.textContent = fix(el.textContent ?? '')
        continue
      }
      for (const a of Array.from(el.attributes)) {
        if (a.name === 'id' || !a.value.includes('#')) continue
        el.setAttribute(a.name, fix(a.value))
      }
    }
  }
  return { html: c.outerHTML, w: nat.w, h: nat.h }
}

// ── 悬停按钮 ─────────────────────────────────────────────────────────────────────

/**
 * 全窗口一颗的「看大图」按钮。挂一次就行(App 根),`disabled` 期间(有模态盖着时)不出现。
 */
export function MermaidHoverButton({
  disabled,
  onOpen
}: {
  disabled?: boolean
  onOpen: (view: DiagramView) => void
}): React.JSX.Element | null {
  const [fig, setFig] = useState<HTMLElement | null>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const figRef = useRef<HTMLElement | null>(null)
  figRef.current = fig

  useEffect(() => {
    if (disabled) {
      setFig(null)
      return
    }
    const onOver = (e: PointerEvent): void => {
      const t = e.target as Element | null
      if (!t || typeof t.closest !== 'function') return
      // 指针从图上挪到按钮上:按钮不在图的子树里,这一下不能当成"离开了图"。
      if (btnRef.current?.contains(t)) return
      const f = t.closest<HTMLElement>(FIG_SELECTOR)
      // 画不出来的那种(退回代码块 + 红字)根本没有 `.md-mermaid`;这里再挡一道"还没塞进图"。
      setFig(f && f.querySelector(f.classList.contains('md-plotly') ? 'img' : 'svg') ? f : null)
    }
    // 指针离开窗口:`relatedTarget` 为 null。不清的话按钮会一直挂在最后那张图上。
    const onOut = (e: PointerEvent): void => {
      if (!e.relatedTarget) setFig(null)
    }
    document.addEventListener('pointerover', onOver, true)
    document.addEventListener('pointerout', onOut, true)
    return () => {
      document.removeEventListener('pointerover', onOver, true)
      document.removeEventListener('pointerout', onOut, true)
    }
  }, [disabled])

  // 跟位置:挂上那一刻量一次,之后任何滚动(捕获阶段 —— 滚的是哪个容器都收得到)/ 窗口缩放
  // 再量。图被卸载了(虚拟化滚走 / 正文重写)就收起。
  useLayoutEffect(() => {
    if (!fig) {
      setPos(null)
      return
    }
    let raf = 0
    const measure = (): void => {
      raf = 0
      const f = figRef.current
      if (!f || !f.isConnected) {
        setFig(null)
        return
      }
      const b = visibleBox(f, window.innerWidth, window.innerHeight)
      setPos(b ? { x: b.left + INSET, y: b.top + INSET } : null)
    }
    const schedule = (): void => {
      if (!raf) raf = requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
    }
  }, [fig])

  if (!fig || !pos) return null
  const open = (): void => {
    const paper = fig.closest<HTMLElement>('[data-md-theme]')?.dataset.mdTheme
    const onPaper = paper && paper !== 'skin' ? { paper } : {}
    if (fig.classList.contains('md-plotly')) {
      const src = fig.dataset.diagramSrc
      if (!src) return
      setFig(null)
      // diagram-blocks 不在这里静态引:它带着 DOMPurify 那一串,看 mermaid 图用不着
      const scope = fig.parentElement ?? undefined
      // 带 `src`(csv / json)的要按页面上那张同样的读法展开一遍(同一个 host 的文件已读过,走缓存);
      // 展开出错就照原样交过去,查看层会把 preparePlotly 的报错显示出来
      void import('./diagram-blocks').then(async ({ currentVegaTheme, resolvePlotlySrc }) => {
        const r = await resolvePlotlySrc(src, scope)
        const plotly = 'err' in r || !r.expanded ? { src, theme: currentVegaTheme(scope) } : { src: r.src, theme: currentVegaTheme(scope), camKey: src, expanded: true }
        onOpen({ html: '', w: 0, h: 0, plotly, ...onPaper })
      })
      return
    }
    const svg = fig.querySelector('svg')
    if (!svg) return
    setFig(null)
    onOpen({ ...cloneForViewer(svg), ...onPaper })
  }
  const label = fig.classList.contains('md-plotly') ? '全屏转动查看' : '看大图'
  return createPortal(
    <button
      ref={btnRef}
      className="mzv-hover"
      type="button"
      title={label}
      aria-label={label}
      style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
      // 按下去不抢焦点:点完之后焦点该由查看层接走,收起时还给原来那处(输入框 / 正文)。
      onPointerDown={(e) => e.preventDefault()}
      onClick={open}
    >
      <IconZoomInGlyph size={14} />
    </button>,
    document.body
  )
}

// ── 查看层 ───────────────────────────────────────────────────────────────────────

interface Pose {
  mode: FitMode
  k: number
  x: number
  y: number
}

function poseFor(mode: FitMode, nat: Size, view: Size): Pose {
  const k = mode === 'actual' ? 1 : fitScale(mode, nat, view)
  return { mode, k, x: startPos(nat.w * k, view.w), y: startPos(nat.h * k, view.h) }
}

function clampPose(p: Pose, nat: Size, view: Size): Pose {
  return { ...p, x: clampAxis(p.x, nat.w * p.k, view.w), y: clampAxis(p.y, nat.h * p.k, view.h) }
}

/** 全屏看一张图:```plotly 的交给活图查看层,其余(mermaid)是下面的 SVG 查看层。 */
export function MermaidViewer(props: { view: DiagramView; leaving?: boolean; onClose: () => void }): React.JSX.Element {
  const p = props.view.plotly
  if (p)
    return (
      <PlotlyViewer
        src={p.src}
        camKey={p.camKey}
        expanded={p.expanded}
        theme={p.theme}
        paper={props.view.paper}
        leaving={props.leaving}
        onClose={props.onClose}
      />
    )
  return <SvgViewer {...props} />
}

/**
 * 全屏看一张图。关闭由调用方的取消链(Esc / ⌃G)和右上角 ✕ 负责 —— **点背景不关**:
 * 看密图就是一直在拖,"按下没挪够阈值"在这儿是常态,把它当成"点背景关掉"会频繁误关。
 */
function SvgViewer({
  view: diagram,
  leaving,
  onClose
}: {
  view: DiagramView
  leaving?: boolean
  onClose: () => void
}): React.JSX.Element {
  const nat: Size = { w: diagram.w, h: diagram.h }
  const rootRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState<Size>({ w: 0, h: 0 })
  const [pose, setPose] = useState<Pose | null>(null)
  const poseRef = useRef<Pose | null>(null)
  poseRef.current = pose
  const boxRef = useRef(box)
  boxRef.current = box

  // 量画布。⚠️ jsdom 没有 ResizeObserver,同 image-view.tsx。
  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const read = (): void => setBox({ w: el.clientWidth, h: el.clientHeight })
    read()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 定初始档 + 画布尺寸变了之后跟着重算(适配档重新适配,自由档只重新夹一次边界)。
  useLayoutEffect(() => {
    if (box.w <= 0 || box.h <= 0) return
    setPose((p) => {
      if (!p) return poseFor(initialMode(nat, box), nat, box)
      if (isFit(p.mode)) return poseFor(p.mode, nat, box)
      return clampPose(p, nat, box)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [box.w, box.h, diagram.w, diagram.h])

  // 进来就把焦点接住 —— 键盘的 +/-/0 要有人听。收起时还回来处(输入框 / 正文);
  // `open` 传 `!leaving`:退场那 0.18s 一开始就还,不然那段时间里焦点悬在一块正在消失的层上。
  useFocusReturn(rootRef, !leaving)
  useEffect(() => {
    rootRef.current?.focus()
  }, [])

  /** 以画布坐标 (cx, cy) 为不动点换倍率。不传就以画布中心。 */
  const zoomTo = useCallback(
    (kRaw: number, mode: FitMode = 'free', cx?: number, cy?: number) => {
      const p = poseRef.current
      const v = boxRef.current
      if (!p || v.w <= 0) return
      const k = clampZ(kRaw)
      const fx = cx ?? v.w / 2
      const fy = cy ?? v.h / 2
      setPose(
        clampPose({ mode, k, x: focalPos(p.x, p.k, k, fx), y: focalPos(p.y, p.k, k, fy) }, nat, v)
      )
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [diagram.w, diagram.h]
  )

  const fitTo = useCallback(
    (mode: FitMode) => {
      if (boxRef.current.w > 0) setPose(poseFor(mode, nat, boxRef.current))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [diagram.w, diagram.h]
  )

  const panBy = useCallback(
    (dx: number, dy: number) => {
      const p = poseRef.current
      if (!p) return
      setPose(clampPose({ ...p, x: p.x + dx, y: p.y + dy }, nat, boxRef.current))
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [diagram.w, diagram.h]
  )

  // 滚轮:捏合(Chromium 报成 ctrlKey 的 wheel)/ ⌘ / ⌃ + 滚轮 = 以光标为中心缩放;
  // 其余 = 平移(触控板两指滑动就是这一支)。⚠️ 必须是非 passive 的原生监听 —— React 的
  // onWheel 是 passive 的,preventDefault 无效,捏合会顺手把整个窗口的页面缩放也触发了。
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? boxRef.current.h : 1
      const dx = e.deltaX * unit
      const dy = e.deltaY * unit
      if (e.ctrlKey || e.metaKey) {
        const p = poseRef.current
        if (!p) return
        const r = el.getBoundingClientRect()
        zoomTo(p.k * Math.exp(-dy * 0.01), 'free', e.clientX - r.left, e.clientY - r.top)
        return
      }
      // 鼠标滚轮按住 ⇧ = 横向(macOS 系统层已经换成 deltaX 了,别的平台没有)。
      if (e.shiftKey && dx === 0) panBy(-dy, 0)
      else panBy(-dx, -dy)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomTo, panBy])

  // 拖动平移。指针捕获 —— 拖出窗口边缘也不断。
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
    e.currentTarget.setPointerCapture?.(e.pointerId)
    // 按下就是握紧的手(`.is-dragging`),不等挪过阈值 —— 阈值只管"算不算拖"(防双击被抖动吃掉),
    // 光标反馈要的是"我抓住它了"。
    // ⚠️ 直接改 classList,**不走 state**:按下那一拍触发 React 重渲会让 Chromium 丢掉随后的
    //    click / dblclick(实测:探针里双击回完整显示整个失效,事件序列里一个 click 都没有)。
    //    className 在 JSX 里是常量,React 不会回头覆盖这个类。
    e.currentTarget.classList.add('is-dragging')
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    d.moved = true
    d.x = e.clientX
    d.y = e.clientY
    panBy(dx, dy)
  }
  const endDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = null
    e.currentTarget.classList.remove('is-dragging')
  }

  /** 双击:还没到 1:1 就以光标为中心放到 1:1(密图的字在这一档正好读得清),已经 ≥1:1 就回完整显示。 */
  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const p = poseRef.current
    if (!p) return
    if (p.k < 1 - 0.005) {
      const r = e.currentTarget.getBoundingClientRect()
      zoomTo(1, 'actual', e.clientX - r.left, e.clientY - r.top)
    } else fitTo('whole')
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const p = poseRef.current
    if (!p) return
    const step = 80
    const keys: Record<string, () => void> = {
      '+': () => zoomTo(zoomStep(p.k, 1)),
      '=': () => zoomTo(zoomStep(p.k, 1)),
      '-': () => zoomTo(zoomStep(p.k, -1)),
      '0': () => fitTo('whole'),
      '1': () => zoomTo(1, 'actual'),
      ArrowLeft: () => panBy(step, 0),
      ArrowRight: () => panBy(-step, 0),
      ArrowUp: () => panBy(0, step),
      ArrowDown: () => panBy(0, -step)
    }
    const run = keys[e.key]
    if (!run) return
    e.preventDefault()
    e.stopPropagation()
    run()
  }

  const k = pose?.k ?? 1
  const mode = pose?.mode ?? 'whole'
  const onFit = isFit(mode)
  const nextFitMode = nextFit(mode)
  const FitIcon = FIT_ICON[onFit ? mode : 'whole']
  const atActual = Math.abs(k - 1) < 0.005

  return createPortal(
    <div
      ref={rootRef}
      className={`mzv${leaving ? ' is-leaving' : ''}`}
      data-md-theme={diagram.paper}
      role="dialog"
      aria-modal="true"
      aria-label="查看图"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div
        ref={stageRef}
        className="mzv__stage"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onDoubleClick={onDoubleClick}
      >
        {pose && (
          <div
            className="mzv__layer"
            style={{
              width: `${diagram.w * pose.k}px`,
              height: `${diagram.h * pose.k}px`,
              transform: `translate(${pose.x}px, ${pose.y}px)`
            }}
            // 克隆自本应用 mermaid 管线已经画好的那张(securityLevel 过滤过),不是外部输入。
            dangerouslySetInnerHTML={{ __html: diagram.html }}
          />
        )}
      </div>
      <button className="mzv__close" type="button" title="关闭(Esc)" aria-label="关闭" onClick={onClose}>
        <IconXGlyph size={16} />
      </button>
      <div className="imgtools mzv__tools" role="toolbar" aria-label="图的视图">
        <button
          className={`imgtools__btn${onFit ? ' is-active' : ''}`}
          type="button"
          title={`适配:现在是「${FIT_LABEL[mode]}」,点一下切到「${FIT_LABEL[nextFitMode]}」`}
          aria-label={`适配,现在是${FIT_LABEL[mode]},点一下切到${FIT_LABEL[nextFitMode]}`}
          aria-pressed={onFit}
          onClick={() => fitTo(nextFitMode)}
        >
          <FitIcon size={16} />
        </button>
        <span className="imgtools__sep" aria-hidden="true" />
        <button
          className="imgtools__btn"
          type="button"
          title="缩小一档(-)"
          aria-label="缩小"
          disabled={!canZoom(k, -1)}
          onClick={() => zoomTo(zoomStep(k, -1))}
        >
          <IconMinus />
        </button>
        <button
          className="imgtools__pct"
          type="button"
          title={atActual ? '回到「完整显示」(0)' : '原始大小 1:1(1)'}
          aria-label={atActual ? '回到完整显示' : '原始大小'}
          onClick={() => (atActual ? fitTo('whole') : zoomTo(1, 'actual'))}
        >
          {fmtPercent(k)}
        </button>
        <button
          className="imgtools__btn"
          type="button"
          title="放大一档(+)"
          aria-label="放大"
          disabled={!canZoom(k, 1)}
          onClick={() => zoomTo(zoomStep(k, 1))}
        >
          <IconPlus />
        </button>
      </div>
    </div>,
    document.body
  )
}
