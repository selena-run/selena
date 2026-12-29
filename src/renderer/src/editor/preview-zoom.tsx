// ─────────────────────────────────────────────────────────────────────────────
// 图片 / html 预览的缩放 —— macOS 触控板双指捏合。
// ─────────────────────────────────────────────────────────────────────────────
//
// Chromium 把触控板的双指捏合手势翻译成 `wheel` 事件、`ctrlKey: true`、`deltaY` 是捏合量
// (不是真的按着 Ctrl 键滚轮)—— 这是浏览器自己的既定行为,Electron 原样继承,不是我们接了什么
// 手势库。判据直接用 `ctrlKey`,不去猜"这是不是触控板":显式按住 Ctrl 滚轮的人也该有同样的
// 效果,两者在事件层面本就分不开,没必要强行分开对待。
//
// ⚠️ 不用 JSX 的 `onWheel`:React 在根节点上把合成 `wheel` 监听器注册成 **passive**(为了
// 滚动性能,React 17 起就这样),passive 监听器里调 `preventDefault()` 会被浏览器悄悄吞掉——
// 画面上什么也不会发生,控制台印一句警告。所以这里手动 `addEventListener('wheel', fn,
// { passive:false })`,和别的要拦 wheel 的库(react-flow 那一类)一个做法。
//
// ⚠️ `containerRef` 是**回调 ref**,不是 `useRef()` 那种对象 ref:这个 hook 挂的 DOM 节点
// 是随分支条件换的(比如 FilePreviewPane 里"图片视图"和"源码视图"是互斥分支,同一处 JSX
// 位置在两种状态间来回换挂载的元素)。对象 ref + `useEffect(fn, [])` 只在组件**整个**挂载时
// 跑一次——那一刻多半还在 `loading`,容器压根没画出来,`.current` 是 null,监听器永远接不上。
// 回调 ref 每次它绑定的宿主节点换了(挂载 / 卸载 / 换成分支另一棵子树)都会重新调用,天然对齐
// "这块容器什么时候真的存在"这件事。
//
// 缩放范围 25%–800%:下限低于这个图就看不出形状了,上限 800% 够看清一张截图的像素级细节,
// 又不至于一次捏合冲出天际。deltaY → 缩放倍率用**指数映射**,不是线性加减 —— 触控板 deltaY
// 的量纲因系统/设备而异,线性映射在有的机器上捏一下就冲到顶;指数映射让"捏多快、缩多快"这件
// 事只看比例、和量纲无关。

// ── 双指轻点(macOS smart zoom)—— 2026-09-09 ────────────────────────────────────
// 捏合是**连续**的(捏多少缩多少),而"想看清一处细节"要的是**一步到位**:轻点一下放大
// 一档、再轻点还原。两个手势因此共用同一个 `scale`,只是入口不同 —— 共用一格状态是刻意的:
// 分成两格的话"捏合捏到 2.3 倍之后轻点一下"会跳回某个和眼前无关的数。
// 手势从主进程来(它没有 DOM 事件,整段在 main/gestures.ts 文件头),落在哪块面板上由
// renderer/gesture-zoom.ts 按指针位置判 —— 这个 hook 只负责**把自己那块容器登记进去**。
// 于是「点文件打开的编辑器预览」和「拖到 tab 上的查看面板」两条路一次都覆盖了:两边都是
// 这一个 hook(editor/index.tsx 与 editor/monaco-views.tsx 各三处挂点)。
//
// ── 以光标为不动点 + 一段动画(2026-09-09 第二轮)────────────────────────────────
// 用户的原话:「预览的放大要像 safari 那样有放大动画,放大的中心是光标处」。两件事:
//   ① **不动点**:origin 仍然钉在 `0 0`(挪 origin 会把光标左上方的内容永久裁掉 —— 整段
//      推导在 zoom-focal.ts 文件头),改由**滚动量**去补,让光标底下那个内容点缩放前后
//      停在原地。捏合那条也一起接上了:连续缩放不跟着光标走,手感上是"内容从左上角膨出来"。
//   ② **动画**:220ms ease-out 的 rAF 补间。倍率和滚动量必须在同一帧、同一条曲线上走
//      (CSS transition 管不了 `scrollTop`,详见 zoom-focal.ts 的 animateProgress)。
//
// ⚠️ transform 与滚动量在动画期间是**命令式**写进 DOM 的,一帧 setState 都不做:每帧 setState
//    会把整棵预览子树重渲染 60 次(md 预览是 dangerouslySetInnerHTML 的大块 DOM),那是实打
//    实的掉帧。
//
// ⚠️ **状态是单向的:ref 是真相,`scale` state 只是给角标看的镜子。** 别再加一行"每次渲染把
//    state 同步回 ref" —— 理由在 `targetRef` 的注释里(那是**预防性**的:两份真相 + 渲染期
//    写回,只要 setState 被丢或滞后 ref 就会被拨回旧档)。
//    ⓘ 顺带纠一处曾经写错的归因:2026-09-09 真机上「第三下轻点开始就不动了」**不是**它造成
//      的,根因是轻点手势的**伴生 wheel**(`deltaY: 0` + ctrlKey)把动画顶掉 —— 整段在
//      `containerRef` 里 `onWheel` 那道 `deltaY === 0` 闸门上。
import { useCallback, useEffect, useRef, useState } from 'react'
import { elDesc, fireSwipeNav, glog, gtrace, nextTapZoom, registerTapZoom, topAt } from '../gesture-zoom'
import { fitsAfterZoom, pickZoomBlock, smartZoomScale } from '../smart-zoom'
import { SWIPE_AXIS_RATIO, SWIPE_PX, feedSwipeWheel, newSwipeWheelState } from '../swipe-wheel'
import {
  ZOOM_ANIM_MS,
  animateProgress,
  centerScrollOfLayer,
  clamp,
  focalScrollOfLayer,
  lerp
} from '../zoom-focal'

export const ZOOM_MIN = 0.25
export const ZOOM_MAX = 8
const SENSITIVITY = 0.01

/** 纯函数,单测钉住:边界钳位 + 指数映射的方向(deltaY 为负 = 放大,同浏览器 Ctrl+滚轮/
 *  触控板张开缩放的既有约定一致)。 */
export function nextZoomScale(current: number, deltaY: number): number {
  const scaled = current * Math.exp(-deltaY * SENSITIVITY)
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scaled))
}

/**
 * 承 transform 的那一层由调用点用这个属性标出来。
 *
 * 为什么要一个属性、而不是"容器的第一个孩子":三块面板的层级不一样 —— 图片/iframe 那两条
 * 里缩放层就是容器的孩子,而 markdown 那条的容器(`.editor__mdzoom`)下面还隔着
 * `.mdview-wrap` / `.editor__mdview`(真正滚动的是后者),缩放层 `.mdview-zoom` 在更里面。
 * 拿属性去问一次比在这儿写三种层级的猜法可靠。
 */
export const ZOOM_LAYER_ATTR = 'data-zoom-layer'

function layerOf(host: HTMLElement): HTMLElement | null {
  return host.hasAttribute(ZOOM_LAYER_ATTR) ? host : host.querySelector<HTMLElement>(`[${ZOOM_LAYER_ATTR}]`)
}

/**
 * 从缩放层往上找**真正滚动**的那一层(到 `host` 为止,含 host)。
 *
 * 判据用 computed 的 `overflow-y`,不是"scrollHeight > clientHeight":后者在内容还没排完
 * (图片没加载、md 还没 mermaid 后处理)时是 false,那一刻缩放就会去改一个不滚动的元素的
 * scrollTop —— 写进去无声无息地丢掉,表现是"放大了但视野没跟着光标"。
 */
export function scrollerOf(layer: HTMLElement, host: HTMLElement): HTMLElement {
  for (let el = layer.parentElement; el; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY
    if (oy === 'auto' || oy === 'scroll') return el
    if (el === host) break
  }
  return host
}

/**
 * 指针底下那一串祖先里(从 `target` 往上、到 `host` 为止,**不含** host —— host 那一层由
 * scrollerOf 管)还能横向滚的余量:左边还有没有、右边还有没有。
 *
 * ⚠️ 2026-12-09 真机复现:md 里一段 600 字宽的代码块,在它上面横着滚(本意是看代码右半截)
 *    直接触发了「前进」—— 边界闸原先只问**外层**那个滚动容器(它宽度刚好,横向一格都滚不动),
 *    而真正在横滚的是里面那个 `<pre>`。浏览器的口径是"指针底下谁还滚得动就先滚谁",这里照办。
 *
 * 判据要 overflow-x 是 auto/scroll **而且**真溢出:只看溢出会把 `overflow:hidden` 的裁切框
 * (滚不动)当成能滚,只看 overflow 会把没溢出的代码块当成能滚 —— 两种都会让横扫无故失灵。
 */
export function innerXRoom(target: EventTarget | null, host: HTMLElement): { left: boolean; right: boolean } {
  let left = false
  let right = false
  for (let el = target instanceof Element ? target : null; el && el !== host; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth + 1) continue
    const ox = getComputedStyle(el).overflowX
    if (ox !== 'auto' && ox !== 'scroll') continue
    if (el.scrollLeft > 1) left = true
    if (el.scrollLeft < el.scrollWidth - el.clientWidth - 1) right = true
  }
  return { left, right }
}

/**
 * 把一块面板从 `from` 缩到 `to`,让 `pt`(光标)底下那个内容点留在原地。
 *
 * @param ms 0 = 一帧到位(捏合那条:手势本身就是连续的,再叠一段补间只会拖尾)。
 * @param pt null = 没有光标可依(键盘/角标点的「回到 100%」)⇒ 拿可视区中心当不动点。
 * @returns 取消这段动画的函数。
 */
function runZoom(
  host: HTMLElement,
  from: number,
  to: number,
  pt: { x: number; y: number } | null,
  ms: number,
  o: {
    onFrame: (k: number) => void
    onDone: () => void
    /**
     * 横轴改成"把这一块居中",而不是"以光标为不动点"(渲染坐标,量的那一刻的 rect)。
     *
     * 按需缩放撑满的是光标底下那一块(smart-zoom.ts),而撑满只有配上居中才成立 —— 整段
     * 推导在 zoom-focal.ts 的 `centerScrollOfLayer`。null = 横轴也跟光标(捏合、以及量不到
     * 那一块时)。
     */
    centerX?: { left: number; width: number } | null
    /** 发起这段动画的 hook 实例编号 —— **只为诊断**:7 个挂点共用一个 label,`runZoom done`
     *  那行不带编号的话分不清它是不是刚才轻点的那一块(见 useWheelZoom 的 idRef)。 */
    tag?: string
  }
): () => void {
  const { onFrame, onDone, centerX = null, tag = '?' } = o
  const layer = layerOf(host)
  if (!layer) {
    // 找不到缩放层 = 这次缩放**一个字都没写进 DOM**,而 toggle 的返回值照样是新档(于是回显
    // 说"放大到 150%"、画面纹丝不动)。这两种病必须分开。
    //
    // ⚠️ 这一条走**常开**的 glog,不是默认关的 gtrace:它不是"看看内部状态",是缺陷信号 ——
    //    某块面板少标 `data-zoom-layer` 的话它在那块上**每次**都成立(要么一直有、要么一直
    //    没有),而撞见"回显说放大了、画面不动"的人正是最该不用先开开关就看见它的人。
    //    代价认了:在这种已经坏掉的面板上捏合会一帧一条 —— 那时候要紧的是"为什么不动",
    //    不是日志干净。
    glog(`runZoom#${tag} 没找到缩放层 host=${host.tagName.toLowerCase()}.${host.className}`)
    onDone()
    return () => {}
  }
  const sc = scrollerOf(layer, host)
  // ⚠️ 两个 rect 必须在**这一刻**一起读齐(动画一开始 DOM 就在变),而且都是渲染空间。
  const box = layer.getBoundingClientRect()
  const view = sc.getBoundingClientRect()
  const cx = pt ? pt.x : view.left + view.width / 2
  const cy = pt ? pt.y : view.top + view.height / 2
  const sl0 = sc.scrollLeft
  const st0 = sc.scrollTop
  const slTo = centerX
    ? centerScrollOfLayer(from, to, sl0, box.left, centerX.left, centerX.width, view.left, view.width)
    : focalScrollOfLayer(from, to, sl0, box.left, cx)
  const stTo = focalScrollOfLayer(from, to, st0, box.top, cy)
  return animateProgress((p) => {
    const k = lerp(from, to, p)
    if (p >= 1 && Math.abs(to - 1) < 0.001) {
      // 收尾在原大:把内联 transform 抹掉,别留一个恒等 transform —— 那会白造一个层叠
      // 上下文 + 合成层(同下面 style 那处"scale 为 1 时不写"的理由)。
      layer.style.removeProperty('transform')
      layer.style.removeProperty('transform-origin')
    } else {
      layer.style.transformOrigin = '0 0'
      layer.style.transform = `scale(${k})`
    }
    // 每帧现算上界:可滚区随倍率一起长,拿动画开始时的上界去夹会在放大途中把视野卡住。
    sc.scrollLeft = clamp(lerp(sl0, slTo, p), 0, sc.scrollWidth - sc.clientWidth)
    sc.scrollTop = clamp(lerp(st0, stTo, p), 0, sc.scrollHeight - sc.clientHeight)
    onFrame(k)
    if (p >= 1) {
      // 真机诊断:一段动画收尾时**屏幕上到底成了什么样**。`from === to` 的恒等动画在这里
      // 一眼看得出来(transform 没变),而那正是"返回值对、画面不动"的样子。
      gtrace(
        () =>
          `runZoom#${tag} done ${from}→${to} transform=${layer.style.transform || '(none)'} scroll=${Math.round(sc.scrollLeft)},${Math.round(sc.scrollTop)}`
      )
      onDone()
    }
  }, ms)
}

export interface WheelZoom {
  /** 当前缩放倍率,1 = 原大。 */
  scale: number
  /** 挂到容器 DOM 节点上的回调 ref —— wheel 监听器只在这块区域内拦截,不影响页面其它地方
   *  的滚动(普通两指滚动不带 ctrlKey,穿透给容器自己的 `overflow:auto` 去平移);
   *  同时把这块容器登记成「双指轻点能缩放」的一块(见文件头那段)。 */
  /** ⚠️ 返回值不是 `void`:React 19 的回调 ref 可以回一个清理函数,而这个 hook **真的**用了
   *  它(摘 wheel 监听、注销轻点登记、掐掉在跑的动画)。所以谁要把自己的 ref 和它合起来挂在
   *  同一个节点上(image-view.tsx 的 `setHost`),**必须把这个返回值转发出去** —— 吞掉它等于
   *  那块容器换掉之后监听器还留在一个已经不在屏幕上的节点上。 */
  containerRef: (el: HTMLDivElement | null) => (() => void) | void
  /** 回到 100%。 */
  reset: () => void
  /**
   * **把捏合叠的这一层当场收掉**(无补间),并回报它刚才是几倍。
   *
   * 给图片预览那条工具栏用(image-view.tsx):那边的比例是**相对原图**的真实倍率、由
   * `<img>` 的 width/height 承载,而这个 hook 这一层是叠在它上面的临时倍率。用户一点工具栏
   * (适配 / ± / 1:1),两层必须先并成一层 —— 否则「点了 100%」之后屏幕上是 100% × 捏合那层,
   * 读数和眼睛对不上。
   *
   * ⚠️ 回报的是 `targetRef`(终值)而不是 `scale` state:动画途中那两个数不一样,而调用方
   *    要把它乘进自己的基准比例里,乘中间帧会把画面按到一个谁也没要过的倍率上。
   */
  settle: () => number
}

/**
 * 只吃 `ctrlKey` 的 wheel —— 见文件头。给一块预览容器接上触控板捏合缩放 + 双指轻点。
 *
 * @param label 回显里怎么称呼这块容器(「预览」)。轻点生效了要说一句 —— 见
 *   gesture-zoom.ts 的 `tapZoomWord`。
 */
/**
 * hook 实例的编号 —— **只为诊断**。7 个挂点共用一个 `label`,而"第三下不动了"这类病必须
 * 先分清「同一个实例的 ref 被冲了」和「每次命中的是不同实例」。⚠️ 不能写成
 * `useRef(++SEQ)`:`useRef(init)` 的 init 每次渲染都会求值(只是不采用),那样编号会一直涨。
 */
let ZOOM_SEQ = 0

export function useWheelZoom(label = '预览'): WheelZoom {
  const idRef = useRef<number | null>(null)
  if (idRef.current === null) idRef.current = ++ZOOM_SEQ
  const [scale, setScale] = useState(1)
  /**
   * **目标倍率的唯一真相**。双指轻点那条路要的是"当前该切到几倍",而它的调用点在一个只建
   * 一次的闭包里(回调 ref / 登记表),读不到最新的 `scale` state —— 所以状态得放在 ref 上。
   *
   * ⚠️ 这里**刻意不做**"每次渲染 `targetRef.current = scale` 同步一次"(2026-09-09 拆掉的
   *    第一版就是那么写的)。那一版有两份真相:轻点先把 ref 拨到新档、再 `setScale` 排一次
   *    渲染;而只要那次渲染带来的 `scale` **不是**新值 —— 组件已卸载(setState 被 React
   *    丢掉)、并发渲染插队、父级用旧 props 重渲染 —— 那行同步就把 ref **拨回旧档**,于是
   *    下一下轻点算出的还是同一档,画面纹丝不动(`runZoom(from === to)` 是个恒等动画,连
   *    报错都没有)。现在的方向是单向的:ref 是真相,`scale` state 只是**给角标看的镜子**,
   *    只由 `zoomTo` 写。
   *
   *    ⓘ 但**别把它当成**那次真机 bug 的修复:我一度在这儿写"这就是第三下不动了的根因",
   *      那是**归因错了**。真根因是伴生 wheel(见 `onWheel` 那道 `deltaY === 0` 闸门),
   *      日志里由调用栈直接指认。这一段是没有真机证据支持的**预防性**改动 —— 上面那三条
   *      路径在 `act()` 的宿主里造不出来(试过,见 preview-zoom-state.test.tsx 文件头)。
   */
  const targetRef = useRef(1)
  /**
   * 此刻**屏幕上真的**是几倍 —— 动画途中它和 `targetRef`(那是终值)不是一个数。
   *
   * 为什么两格都要:连着轻点两下时,第二下该从"眼前这一帧的倍率"出发(不然会从终值瞬跳
   * 回来再往下走,看起来是抖了一下),而"该切到哪一档"仍然要按**终值**(`targetRef`)算
   * (否则动画途中 1.28 那种中间值会被 `nextTapZoom` 判成"缩过了 ⇒ 还原",一下就反向了)。
   */
  const liveRef = useRef(1)
  /** 正在跑的那段动画的取消钩子。 */
  const animRef = useRef<(() => void) | null>(null)
  /** 这块容器的 DOM(动画要直接写它里面的缩放层与滚动量)。 */
  const hostRef = useRef<HTMLElement | null>(null)

  /** 起一段缩放。`ms=0` 是"一帧到位"那一档(捏合)。`centerX` 见 runZoom 那个字段。 */
  const zoomTo = useCallback(
    (
      to: number,
      pt: { x: number; y: number } | null,
      ms: number,
      centerX: { left: number; width: number } | null = null
    ) => {
      const host = hostRef.current
      // 深度诊断(默认关,见 gesture-zoom.ts 的 gtrace):日志里「toggle → 1.5」后面那条莫名的
      // `1→1` 只可能来自另一次 `zoomTo(1)` —— 只有它写 targetRef。`to`/`ms` 两个字段就够把
      // 发起方分开了:轻点是 `ms=220`,捏合与伴生 wheel 是 `ms=0`。
      gtrace(
        () =>
          `zoomTo#${idRef.current} to=${to} ms=${ms} pt=${pt ? 'yes' : 'null'} centerX=${centerX ? `${Math.round(centerX.left)}+${Math.round(centerX.width)}` : 'null'} host=${host ? elDesc(host) : 'null'}`
      )
      animRef.current?.()
      animRef.current = null
      targetRef.current = to
      setScale(to)
      if (!host) {
        liveRef.current = to
        return
      }
      animRef.current = runZoom(host, liveRef.current, to, pt, ms, {
        onFrame: (k) => {
          liveRef.current = k
        },
        onDone: () => {
          animRef.current = null
        },
        centerX,
        tag: String(idRef.current)
      })
    },
    []
  )

  /**
   * 轻点一下。返回切完的倍率给回显用。
   *
   * ── 倍率不再是定死的 1.5(2026-09-10)────────────────────────────────────────
   * 用户的原话:「double tap 放大比例是固定的 150%,我希望做成像浏览器那种按需缩放(光标在
   * 不同组件,比例不一样)」。于是分两条:
   *   · **缩放态 → 一律还原到 1**(`nextTapZoom` 那条约定不变:"再轻点一下还原"是这个手势
   *     最要紧的一半,不能因为按需算出别的数就变成"越点越大")。
   *   · **原大 → 撑满光标底下那一块**:倍率照那一块的宽度算(smart-zoom.ts),同时把它
   *     横向居中(zoom-focal.ts 的 centerScrollOfLayer)。
   *
   * ⚠️ 量宽度要的是**滚动容器**的宽,不是 host 的宽:md 那条里 host(`.editor__mdzoom`)
   *    外面还套着别的,真正决定"可视区多宽"的是 `scrollerOf` 找出来的那一层。
   * ⚠️ 三个 rect(层 / 可视区 / 那一块)必须在**同一帧**读齐 —— 和 runZoom 里那句一个理由。
   */
  const toggle = useCallback(
    (pt: { x: number; y: number } | null) => {
      const host = hostRef.current
      const layer = host ? layerOf(host) : null
      const back = Math.abs(targetRef.current - 1) >= 0.01
      let next = nextTapZoom(targetRef.current)
      let centerX: { left: number; width: number } | null = null
      let blockDesc = 'n/a'
      if (!back && host && layer && pt) {
        const view = scrollerOf(layer, host).getBoundingClientRect()
        const block = pickZoomBlock(topAt(pt), layer, view.width)
        const r = block?.getBoundingClientRect()
        next = smartZoomScale(r?.width ?? 0, view.width)
        // 装不进可视区就别居中,横轴退回以光标为不动点 —— 整段理由在 fitsAfterZoom。
        if (r && fitsAfterZoom(r.width, view.width, next)) centerX = { left: r.left, width: r.width }
        blockDesc = block
          ? `${elDesc(block as HTMLElement)}@${Math.round(r?.width ?? 0)}px/${Math.round(view.width)}px ${centerX ? '居中' : '跟光标'}`
          : '没量到(退回定档)'
      }
      // 真机诊断:三格状态 + 实例编号 + host 认不认得 + **这一下是照哪块元素算的**。
      // 那最后一项是"按需缩放"唯一说得清的判据:倍率是 2.7 还是 1.5,只有它能解释。
      gtrace(
        () =>
          `toggle#${idRef.current} target=${targetRef.current} live=${liveRef.current} host=${host ? elDesc(host) : 'null'} block=${blockDesc} → ${next}`
      )
      zoomTo(next, pt, ZOOM_ANIM_MS, centerX)
      return next
    },
    [zoomTo]
  )

  const containerRef = useCallback(
    (el: HTMLDivElement | null) => {
      const swipe = newSwipeWheelState()
      const onWheel = (e: WheelEvent) => {
        if (!e.ctrlKey) {
          // ── 横扫(2026-09-10)────────────────────────────────────────────────
          // 不带 ctrlKey 的 wheel 里可能藏着一次**横扫** —— Magic Mouse 单指 / 触控板双指
          // 左右扫走的就是这条路(NSEventTypeSwipe 只在系统设置是"三指"时才来,整段账在
          // swipe-wheel.ts 文件头)。识别器自己会挡掉纵向滚动和"还能横向滚"的情形,所以这里
          // 无条件喂它;不够格就 return,普通滚动照旧穿透给容器自己的 overflow。
          const sc = el ? scrollerOf(layerOf(el) ?? el, el) : null
          // 外层那个滚动容器 + 指针底下里层还能横滚的(宽代码块 / 宽表格,见 innerXRoom)。
          // 只在有横向分量时才往上爬一遍 —— 纯纵向滚动是绝大多数 wheel,不该为它多算。
          const inner = el && Math.abs(e.deltaX) > 0.5 ? innerXRoom(e.target, el) : { left: false, right: false }
          const canScrollLeft = (!!sc && sc.scrollLeft > 1) || inner.left
          const canScrollRight = (!!sc && sc.scrollLeft < sc.scrollWidth - sc.clientWidth - 1) || inner.right
          const nav = feedSwipeWheel(swipe, {
            deltaX: e.deltaX,
            deltaY: e.deltaY,
            now: e.timeStamp,
            canScrollLeft,
            canScrollRight
          })
          // 真机诊断(trace 档,只在有横向分量时打):"扫了没反应"有四种死法,而它们从外面
          // 长得一模一样 —— 没攒够 / 纵向占优 / 被边界闸挡掉 / 还没重新上膛。识别器的状态是
          // 私有的,这一行是唯一能把它们分开的东西。⚠️ 别升成 glog:横扫一下是几十条 wheel。
          if (Math.abs(e.deltaX) > 0.5) {
            gtrace(
              () =>
                `swipe#${idRef.current} dx=${e.deltaX.toFixed(1)}→∑${swipe.dx.toFixed(0)}/${SWIPE_PX} dy=∑${swipe.dy.toFixed(0)}(横须≥纵×${SWIPE_AXIS_RATIO}) 上膛=${swipe.fired ? '否' : '是'} 还能横滚=${canScrollLeft ? '左' : ''}${canScrollRight ? '右' : ''}${!canScrollLeft && !canScrollRight ? '无' : ''} → ${nav ?? '—'}`
            )
          }
          if (!nav) return
          // 认定是横扫了才拦:拦早了会把正常的横向滚动一起吃掉。
          e.preventDefault()
          // `from` = 这块预览(跳转环按它取当前位置,不按键盘焦点 —— 见 gesture-zoom.ts 的 SwipeNavSink)。
          fireSwipeNav(nav, e.timeStamp, el)
          return
        }
        e.preventDefault()
        /**
         * ⚠️ **`deltaY === 0` 必须在这儿原地退回。** 这不是"省一次计算":
         * `nextZoomScale(live, 0) === live` —— 那是一次**什么都不改**的缩放,可 `zoomTo` 开头
         * 就 `animRef.current?.()`,于是它把**正在跑的那段动画掐掉**、再把 `targetRef` 按回
         * 当前这一档。
         *
         * 2026-09-09 真机上「轻点了、缩放角标闪一下、画面纹丝不动、第三下起方向再也不换」
         * 四个症状就是这么来的:macOS 的 smart magnify(Magic Mouse 单指双击 / 触控板双指
         * 双击)除了 `gestureDoubleTap`,Chromium **还会补发一条 `ctrlKey: true`、
         * `deltaY: 0` 的 wheel**。轻点起的那段 1 → 1.5 在几十毫秒内就被它顶掉了：
         *
         *     +4993895ms zoomTo#3 to=1.5 ms=220 by=Object.toggle
         *     +4993929ms zoomTo#3 to=1   ms=0   by=HTMLDivElement.onWheel   ← 这一下
         *     +4993930ms runZoom#3 done 1→1 transform=(none)
         *
         * **已验证**(SELENA_GESTURE_DEBUG=1 的真机日志):那条伴生 wheel 确实存在、确实带
         * ctrlKey、每次轻点**只有一条**(不是一串捏合流)。**反推**(不是直接打点读到的):它的
         * `deltaY` 是 0 —— 判据是打点里 `to` 精确等于 `1`,而
         * `live * Math.exp(-deltaY / 100)` 要精确落在 1 只能是 `live === 1 && deltaY === 0`
         * (`Math.exp(0)` 精确回 1);非 0 的 deltaY 会印出 `to=1.0999999999999999` 那种数。
         *
         * 对真捏合无副作用:一串捏合的头一条(phase begin)delta 本来就是 0,忽略它等于没忽略。
         */
        if (e.deltaY === 0) {
          gtrace(() => `wheel#${idRef.current} 忽略 deltaY=0 的 ctrl+wheel(轻点手势的伴生事件)`)
          return
        }
        // 捏合也跟着光标走(2026-09-09):不跟的话内容是"从左上角膨出来",而人捏的是眼前
        // 那一处。⓵ 不加补间(ms=0)—— 手势本身已经是连续的。
        zoomTo(nextZoomScale(liveRef.current, e.deltaY), { x: e.clientX, y: e.clientY }, 0)
      }
      // React 19 的回调 ref 支持返回一个清理函数,在节点卸载 / 换成另一棵子树时自动调用 ——
      // 不用自己另开一个 ref 存"上一次挂的是谁"。
      if (!el) return
      hostRef.current = el
      el.addEventListener('wheel', onWheel, { passive: false })
      // 登记/注销和 wheel 监听严格同生命周期:这块容器不在屏幕上了,它就不该再接手势
      //(否则命中判定会撞上一个 rect 全是 0 的幽灵容器)。
      const offTap = registerTapZoom({ el, label, kind: 'preview', toggle })
      return () => {
        el.removeEventListener('wheel', onWheel)
        offTap()
        animRef.current?.()
        animRef.current = null
        if (hostRef.current === el) hostRef.current = null
      }
    },
    [label, toggle, zoomTo]
  )

  /** 角标点一下「回到 100%」—— 也走同一段动画,不动点取可视区中心(那时没有光标位置)。 */
  const reset = useCallback(() => zoomTo(1, null, ZOOM_ANIM_MS), [zoomTo])

  /** 见 `WheelZoom.settle`。`ms=0` 而不是 ZOOM_ANIM_MS:调用方紧接着就会把新的布局尺寸写
   *  下去,两件事分两段动画走只会互相追尾 —— 那边看到的是一次跳变,这边还在补间。 */
  const settle = useCallback(() => {
    const was = targetRef.current
    if (Math.abs(was - 1) >= 0.001) zoomTo(1, null, 0)
    return was
  }, [zoomTo])

  // 组件卸载时掐掉在跑的动画:它每帧都在写 DOM,而那个节点马上就要没了。
  useEffect(() => () => animRef.current?.(), [])

  return { scale, containerRef, reset, settle }
}

/**
 * 缩放倍率角标,兼当"回到 100%"按钮 —— 只在真的缩过之后才画出来(同这个文件其它按钮的
 * 纪律:没有可切的东西就不留一颗按钮,见 monaco-views.tsx 的 `hasBothViews` 那段)。
 * 手势本身不需要教:双指捏合是触控板用户的肌肉记忆,不用额外一颗按钮去广播"这里能缩放"。
 */
export function ZoomBadge({ scale, reset }: { scale: number; reset: () => void }) {
  if (Math.abs(scale - 1) < 0.01) return null
  return (
    <button
      className="pane__header-btn"
      type="button"
      title="双指轻点放大一档 / 还原;双指捏合(或按住 Ctrl 滚轮)可以继续缩放;点这里回到 100%"
      onClick={reset}
    >
      {Math.round(scale * 100)}%
    </button>
  )
}
