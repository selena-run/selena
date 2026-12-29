// ─────────────────────────────────────────────────────────────────────────────
// 对话气泡区的双指轻点放大(2026-09-09;同日第二版,推翻了第一版的 CSS `zoom`)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户的原话:先是「会话也希望引入 double tap 放大的功能,看细节更方便」,看过第一版之后
// 补的是「会话的放大效果我希望与预览一致,放大后可以左右滑动看放大出可视区的部分」。
//
// ── 第一版为什么不算数(歧路,原样留着 —— 别再走一遍)────────────────────────────
// 第一版把 CSS `zoom` 套在 `.chat__body`(滚动容器自己)上。那条路的**唯一**好处是虚拟化
// 一行都不用改(实测:`scrollTop`/`clientHeight`/`scrollHeight` 连同 RO 行高、内联 spacer
// 全在同一个本地空间,数据在 render-zoom.ts 文件头)。但它错在**语义**:
//   · `zoom` 会**重排** —— 正文按变窄的本地宽度重新折行,`.md-mermaid svg{max-width:100%}`
//     和 `img{max-width:100%}` 把图**重新压回去** ⇒ 文字变大、图基本没变大;
//   · 因此永远不会有横向溢出,"放大后左右滑动看溢出的部分"这件事在那条路上压根不存在。
// 而预览那半边(editor/preview-zoom.tsx)从来是 `transform: scale`(等比、不重排、溢出靠
// 滚动看)—— 用户要的"和预览一致"指的就是这个。
//
// ── 这一版:视觉缩放(transform)+ 横向平移 ────────────────────────────────────────
//   `.chat__bodywrap`(不滚动的壳,`overflow: clip` 只在放大态开)
//      └ `.chat__body`  `transform: translateX(pan) scale(k)` / origin `0 0`
//
//   · **等比、不重排**:布局宽度一点没变,scale 之后渲染宽度是 W*k ⇒ 右侧溢出被壳裁掉,
//     靠 `pan`(两指左右滑动)看过去。图片/mermaid/代码块跟着一起变大 —— 就是预览的手感。
//   · **纵向仍旧是滚动**(`.chat__body` 的 `scrollTop`,语义一点没动)⇒ **虚拟化零改动**:
//     `use-measured-heights` 的行高、`chat-rows` 的前缀和/spacer、贴底、位置记忆全不受影响。
//     这是选"缩放容器自己"而不是"缩放内层 + 撑一个 sizer"的全部理由:后者会把 scrollTop
//     顶进渲染空间,`sectionAtOffset`/`chatWindow`/`chatScrollToIndex` 三处换算连着一串
//     调用点都要跟着改,而那些代码的失效方式是"滚到的位置差一点",最难发现。
//   · `overflow: **clip**` 而不是 `hidden`:hidden 仍然是个可编程滚动的容器,浏览器会为了
//     让获得焦点的元素可见而**悄悄滚它**(放大态下被裁掉的那一侧一定有元素能拿到焦点)——
//     那一下会把整层挪走,而我们这边一无所知。clip 压根不生成滚动容器。
//
// ⚠️ **`position: fixed` 的子孙会被 transform 改锚**:transform 非 none 的元素是后代 fixed
//    定位的 containing block。对话子树里唯一那么干的是点光标(point-caret.tsx 的
//    `.pointcaret`,视口坐标 + fixed),这一版把它改成 portal 到 `document.body` —— 那也正是
//    它自己文件头一直写着的意图。以后往对话里加 fixed 浮层时记住这条。
//
// ⚠️ 动画期间会**写 `scrollTop`**(纵向不动点靠它),于是 App 的 `onLogScroll` 会跟着响 ——
//    「跟随最新」因此可能在放大时被解除。这是刻意不特殊处理的:放大就是为了盯住眼前这一处,
//    这时还把人往底部拽才是错的。

import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { nextTapZoom, registerTapZoom } from './gesture-zoom'
import { ZOOM_ANIM_MS, animateProgress, clamp, focalPanOfSelf, focalScrollOfSelf, lerp } from './zoom-focal'

export interface ChatZoom {
  /**
   * 挂到 `.chat__bodywrap` 上的回调 ref —— 那层不滚动的壳同时是三样东西的落点:
   * 裁剪层(放大态 `overflow: clip`)、横向平移的 wheel 监听、以及命中判定的矩形
   * (**不能**用 `.chat__body` 自己:放大之后它的 rect 比可视区大,指针在旁边的编辑器上
   * 也会算成命中对话)。
   */
  wrapRef: (el: HTMLElement | null) => void
}

/** 放大 k 倍时,横向平移的下界(负数;0 是右边界)。 */
function panFloor(k: number, viewW: number): number {
  return -Math.max(0, (k - 1) * viewW)
}

/**
 * 给对话气泡区接上双指轻点缩放(等比 + 以光标为不动点 + 220ms 补间)与横向平移。
 *
 * @param bodyRef `.chat__body` 那个滚动容器(App 里的 `scrollRef`)。
 *
 * ⓘ 手势本身从主进程来(它没有 DOM 事件),落在哪块面板上由 gesture-zoom.ts 按**指针位置**
 *   判 —— 这个 hook 只负责把壳登记进去 + 真正去缩放。倍率常量、动画曲线、不动点算术都和
 *   预览那半边(editor/preview-zoom.tsx)共用(shared/gestures.ts + zoom-focal.ts):
 *   两块面板的手感必须是同一个,分两份写迟早分叉。
 *
 * ⚠️ 缩放**全程不进 React state** —— 一格 state 都不留。对话在流式输出时每秒重渲染几十次,
 *    而 transform 一旦交给 React 的 `style`,那些重渲染会在动画中途把它打回 state 里的旧值
 *    (肉眼看到的是一下抖动)。这里改成命令式写 DOM:React 压根不知道有这个属性,也就不会
 *    去动它(React 只 diff 它自己上一次设过的键)。
 */
export function useChatZoom(bodyRef: RefObject<HTMLElement | null>): ChatZoom {
  /** 一格可变状态:目标倍率 / 屏幕上此刻的倍率 / 横向平移 / 壳 / 在跑的动画 / 放大前的原高。 */
  const z = useRef({
    target: 1,
    live: 1,
    pan: 0,
    wrap: null as HTMLElement | null,
    cancel: null as (() => void) | null,
    /** 见 paint() 里的用法 —— 原大时 `.chat__body` 自己的 clientHeight,只在开始放大那一刻量。 */
    naturalH: 0
  })

  /** 把 `live`/`pan` 写进 DOM。原大且没平移时把内联 transform 抹掉(不留恒等 transform:
   *  它会白造一个层叠上下文 + 合成层,而且会一直当着后代 fixed 的 containing block)。
   *
   * ⚠️ **纵向裁剪**(2026-09-15 用户实测:放大后最后一条消息的底部看不全,滚不到)——
   *    `scale` 只放大画面,不会连带把 `.chat__bodywrap` 的物理高度一起放大:渲染出来的框
   *    比壳高 `live` 倍,多出来的那一截被壳的 `overflow: clip` 吃掉,而且这时
   *    `body.scrollTop` 早就顶到了(未放大时算出的)上界,没有余量可滚,永久看不见。
   *    横向那半边没有这个病,是因为它本来就设计成"溢出 + 靠 pan 找补"(见文件头);纵向
   *    从没打算溢出,只是"缩放容器自己"这个选择的副作用。
   *    解法是反过来把 `.chat__body` 自己的可视窗口(它自己的 `clientHeight`,虚拟化拿这个
   *    数判断"在视口内"的行)压缩到 `naturalH / live`,缩放回去后刚好填满壳,不多不少
   *    ——`flex: 1 1 auto` 平时会把这个高度长回 100%,所以放大时得连着 `flex: none` 一起按住。 */
  const paint = useCallback(() => {
    const body = bodyRef.current
    const wrap = z.current.wrap
    if (!body) return
    const { live, pan } = z.current
    if (Math.abs(live - 1) < 0.001 && Math.abs(pan) < 0.5) {
      body.style.removeProperty('transform')
      body.style.removeProperty('transform-origin')
      body.style.removeProperty('height')
      body.style.removeProperty('flex')
      wrap?.removeAttribute('data-zoom')
      return
    }
    body.style.transformOrigin = '0 0'
    body.style.transform = `translateX(${pan}px) scale(${live})`
    body.style.height = `${z.current.naturalH / live}px`
    body.style.flex = 'none'
    wrap?.setAttribute('data-zoom', 'on')
  }, [bodyRef])

  /** 缩到 `to`,让 `pt` 底下那个内容点留在原地。`pt` 缺席时用可视区中心。 */
  const zoomTo = useCallback(
    (to: number, pt: { x: number; y: number } | null) => {
      const body = bodyRef.current
      const wrap = z.current.wrap
      z.current.cancel?.()
      z.current.cancel = null
      z.current.target = to
      if (!body || !wrap) {
        z.current.live = to
        z.current.pan = 0
        paint()
        return
      }
      const from = z.current.live
      // 只在「从原大起步」这一刻量:此时 `.chat__body` 还没被上一轮的 `paint()` 压过高度,
      // `clientHeight` 才是真的自然值。已经缩着的时候再点(比如平移途中又切了一档),
      // 这个高度不能重新量 —— 那时 `clientHeight` 已经是压缩后的数,量出来会越缩越小。
      if (from <= 1.001) z.current.naturalH = body.clientHeight
      const view = wrap.getBoundingClientRect()
      const cx = (pt ? pt.x : view.left + view.width / 2) - view.left
      const cy = (pt ? pt.y : view.top + view.height / 2) - view.top
      const pan0 = z.current.pan
      const top0 = body.scrollTop
      const panTo = clamp(focalPanOfSelf(from, to, pan0, cx), panFloor(to, view.width), 0)
      const topTo = focalScrollOfSelf(from, to, top0, cy)
      z.current.cancel = animateProgress((p) => {
        const k = lerp(from, to, p)
        z.current.live = k
        // 每帧现算上下界:平移的余量随倍率一起长,拿终值的界去夹会在放大途中把视野卡住;
        // 纵向的上界更是每帧都在变(虚拟化会随滚动改 scrollHeight)。
        z.current.pan = clamp(lerp(pan0, panTo, p), panFloor(k, view.width), 0)
        body.scrollTop = clamp(lerp(top0, topTo, p), 0, body.scrollHeight - body.clientHeight)
        paint()
        if (p >= 1) z.current.cancel = null
      }, ZOOM_ANIM_MS)
    },
    [bodyRef, paint]
  )

  const wrapRef = useCallback(
    (el: HTMLElement | null) => {
      z.current.wrap = el
      if (!el) return
      // 两指左右滑动 = 横向平移。**只在放大态拦**:平时对话没有横向滚动这回事
      //(`.chat__body` 是 `overflow-x: hidden`,那条是刻意的,见 styles.css),拦了等于
      // 把一个平时无害的事件变成一次 preventDefault。
      const onWheel = (e: WheelEvent) => {
        if (e.ctrlKey) return // 捏合不归对话(它只有轻点这一档),穿透给别人
        if (z.current.live <= 1.001) return
        // 纵向为主的那些一律放过 —— 惯性滚动里 deltaX 常有一点点残值,拦了会把纵向滚动
        // 卡成一顿一顿的。
        if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return
        e.preventDefault()
        const view = el.getBoundingClientRect()
        z.current.pan = clamp(z.current.pan - e.deltaX, panFloor(z.current.live, view.width), 0)
        paint()
      }
      el.addEventListener('wheel', onWheel, { passive: false })
      // 登记的是**壳**,不是滚动容器 —— 理由在 wrapRef 的文档注释里。
      const offTap = registerTapZoom({
        el,
        label: '对话',
        kind: 'chat',
        toggle: (pt) => {
          // 该切到哪一档按**目标**倍率算,不按动画中途那个值(1.28 那种中间值会被
          // nextTapZoom 判成"缩过了 ⇒ 还原",连点两下就反向了)。
          const next = nextTapZoom(z.current.target)
          zoomTo(next, pt)
          return next
        }
      })
      return () => {
        el.removeEventListener('wheel', onWheel)
        offTap()
        z.current.cancel?.()
        z.current.cancel = null
        if (z.current.wrap === el) z.current.wrap = null
      }
    },
    [paint, zoomTo]
  )

  // 卸载时掐掉在跑的动画(它每帧都在写那两个节点)。
  useEffect(() => () => z.current.cancel?.(), [])

  return { wrapRef }
}
