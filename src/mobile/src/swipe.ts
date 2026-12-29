// 右滑 = 返回(用户点名要的:「在会话中右滑与点击返回按钮效果等同」)。
//
// 装到主屏之后**没有浏览器的返回手势**,而 iOS 上"从左往右划一下回上一层"是肌肉记忆 ——
// 缺了它,进了一段会话就只能去顶栏点那颗小箭头。
//
// 三条不显然的:
//  ① **判定要等一等**。手指落下的头几像素方向是噪音;先看清是横还是竖(`AXIS_MIN`),
//     判成竖的就整段作废 —— 否则每次上下滚都会把内容拽歪一点。
//  ② **横向能滚的东西优先**。她回话里的 markdown 表格、工具卡里的长命令都是横向可滚的
//     (`overflow-x:auto`),在那上面右滑该滚它自己,不该返回。所以起手先往上找一层
//     "自己还能往左滚"的祖先,找到就整段不接。
//  ③ **过了阈值才算**,而且看速度:慢慢拖 80px 和快甩 40px 都是"我要回去"(iOS 的手感),
//     只看位移会让快甩失效、只看速度会让慢拖失效。

/** 方向判定的门槛(px):位移小于它的时候还看不出是横还是竖。 */
const AXIS_MIN = 10
/** 横向要比纵向明显这么多倍才算"横划"。 */
const AXIS_RATIO = 1.2
/** 慢慢拖:够这么远就算。 */
const DIST_MIN = 80
/** 快甩:够这么远 + 够这么快(px/ms)也算。 */
const FLICK_DIST = 40
const FLICK_SPEED = 0.35
/** 跟手时最多跟到这么远 —— 再多就该松手了,不是在拖一整块。 */
const MAX_FOLLOW = 120

export interface SwipeDecision {
  /** 松手时算不算"要返回"。 */
  back: boolean
}

/**
 * 松手时的判定 —— **纯函数,单测钉的就是它**。
 *
 * `dx` 向右为正,`dt` 毫秒。
 */
export function decideSwipe(dx: number, dt: number): SwipeDecision {
  if (dx <= 0 || dt <= 0) return { back: false }
  if (dx >= DIST_MIN) return { back: true }
  return { back: dx >= FLICK_DIST && dx / dt >= FLICK_SPEED }
}

/** 起手的位置在一个"自己还能往左滚"的东西里吗 —— 那种地方右滑该滚它,不该返回。 */
export function inHorizontalScroller(from: EventTarget | null, stop: Element): boolean {
  let el = from instanceof Element ? from : null
  while (el && el !== stop) {
    // `scrollLeft > 0` 才算"还能往左滚"。已经在最左边的表格上右滑没有别的含义,
    // 那时该让它当返回手势(不然一屏宽表格就等于禁掉了整块区域的手势)。
    if (el.scrollLeft > 0) return true
    el = el.parentElement
  }
  return false
}

/**
 * 把右滑接到"返回"上。
 *
 * @param host  监听挂在哪(整个壳)
 * @param slide 跟手时平移哪一块(视觉上就是这一层被推走)
 * @param canBack 现在有没有"上一层"可回 —— 直接问那颗返回键,于是**判据只有一处**
 * @param onBack 真正的返回动作(和点那颗键走同一条路)
 */
export function wireSwipeBack(
  host: HTMLElement,
  slide: () => HTMLElement | null,
  canBack: () => boolean,
  onBack: () => void
): () => void {
  let x0 = 0
  let y0 = 0
  let t0 = 0
  /** null = 还没判出方向;false = 判成竖的(整段作废);true = 横划,跟手中。 */
  let horiz: boolean | null = null
  let el: HTMLElement | null = null

  const put = (dx: number, anim: boolean): void => {
    if (!el) return
    el.style.transition = anim ? 'transform .18s ease-out' : 'none'
    el.style.transform = dx ? `translateX(${dx}px)` : ''
  }

  const clear = (): void => {
    if (el) {
      el.style.transition = ''
      el.style.transform = ''
    }
    el = null
    horiz = null
  }

  const onStart = (e: TouchEvent): void => {
    clear()
    if (e.touches.length !== 1 || !canBack()) return
    if (inHorizontalScroller(e.target, host)) return
    const t = e.touches[0]!
    x0 = t.clientX
    y0 = t.clientY
    t0 = e.timeStamp
    el = slide()
  }

  const onMove = (e: TouchEvent): void => {
    if (!el || e.touches.length !== 1) return
    const t = e.touches[0]!
    const dx = t.clientX - x0
    const dy = t.clientY - y0
    if (horiz === null) {
      if (Math.abs(dx) < AXIS_MIN && Math.abs(dy) < AXIS_MIN) return
      horiz = dx > 0 && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO
      if (!horiz) {
        // 判成竖的:**当场松手**,让浏览器接着滚(这一段里再也不看它)。
        el = null
        return
      }
    }
    // 跟手期间要拦住页面自己的滚动,否则会一边横移一边上下窜。
    if (e.cancelable) e.preventDefault()
    put(Math.min(Math.max(dx, 0), MAX_FOLLOW), false)
  }

  const onEnd = (e: TouchEvent): void => {
    if (!el || !horiz) return clear()
    const t = e.changedTouches[0]
    const dx = t ? t.clientX - x0 : 0
    const go = decideSwipe(dx, e.timeStamp - t0).back
    if (go) {
      // 先滑出去再返回 —— 立刻切内容会让人怀疑刚才那一下有没有生效。
      put(MAX_FOLLOW, true)
      const node = el
      host.ownerDocument.defaultView?.setTimeout(() => {
        if (node) {
          node.style.transition = ''
          node.style.transform = ''
        }
        onBack()
      }, 140)
      el = null
      horiz = null
      return
    }
    put(0, true)
    const node = el
    host.ownerDocument.defaultView?.setTimeout(() => {
      if (node) node.style.transition = ''
    }, 200)
    el = null
    horiz = null
  }

  host.addEventListener('touchstart', onStart, { passive: true })
  // ⚠️ `passive: false` 是必需的 —— 跟手时要 preventDefault 压住页面滚动,
  //    passive 的监听里那一句会被忽略(而且控制台会警告)。
  host.addEventListener('touchmove', onMove, { passive: false })
  host.addEventListener('touchend', onEnd, { passive: true })
  host.addEventListener('touchcancel', clear, { passive: true })

  return () => {
    host.removeEventListener('touchstart', onStart)
    host.removeEventListener('touchmove', onMove)
    host.removeEventListener('touchend', onEnd)
    host.removeEventListener('touchcancel', clear)
    clear()
  }
}
