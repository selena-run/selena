// ─────────────────────────────────────────────────────────────────────────────
// 从**水平 wheel** 里认出「横扫」(2026-09-10)
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户 2026-09-10 报的:「在预览中左右扫并没有触发前进、后退」。
//
// ── 为什么原来那条不响 ────────────────────────────────────────────────────────
// 原来接的是 Electron 的 `BrowserWindow` `swipe` 事件 = macOS 的 **`NSEventTypeSwipe`**。
// 这个 NSEvent 只在系统设置里「在页面间轻扫」被设成**三指**时才会产生 —— Electron 自己的
// 文档就写着这一条(“in order for it to emit properly the 'Swipe between pages' preference
// … must be set to 'Swipe with two or three fingers'”)。而:
//   · **Magic Mouse** 那一档叫「用一个手指左右轻扫」,默认就是它 ⇒ 压根不发 NSEventTypeSwipe;
//   · 触控板默认「用两个手指左右轻扫」,同样不发。
// 这两种情形下 macOS 把手势交给应用的方式是**水平滚动事件流**(Chromium 那边就是一串
// `wheel`,`deltaX` 非零),浏览器自己是靠 AppKit 的 `trackSwipeEventWithOptions:` /
// `wantsScrollEventsForSwipeTracking` 去接的 —— 那条 Electron 没有开口。
//
// 所以判据换成 wheel 自己。好处不只是"能响了":这条路对**触控板双指横扫**同样有效,而
// NSEventTypeSwipe 那条要求人去改系统设置。NSEvent 那条**保留**(设了三指的人照样能用),
// 两条汇到同一个出口、共用一道去重闸(gesture-zoom.ts 的 `fireSwipeNav`)。
//
// ── 一串滚动事件里怎么认出"一次横扫" ──────────────────────────────────────────
// 三道闸,少一道都会误判:
//   ① **横向为主**:`|dx| < 2|dy|` 一律不算 —— 斜着滚一下不该跳页(倍数见 `SWIPE_AXIS_RATIO`)。
//   ② **累积过阈**:单条 wheel 的 delta 只有几个像素,得攒。`SWIPE_PX`(240px)是"人有意识地
//      划一下"和"手指擦过去"的分界(12-09 从 90 提上来,理由在常量上)。
//   ③ **横向已经滚到边**:预览里的内容放大之后是真的能横向滚的,那时横扫要的是**滚动**。
//      浏览器也是这个规矩(滚到边缘再往外拽才翻页)。⚠️ 边界不满足时**把这次手势整个作废**
//      (`fired = true`)而不是继续等 —— 不然"一路横滚到最右端"会在到边的那一刻突然跳页。
//
// 一次物理横扫只许出**一个** nav:`fired` 标记撑到这一划"松劲"为止。
//
// ── 「只能触发一次」是怎么来的(2026-09-10 第二轮)────────────────────────────────
// 用户:「目前左右扫只能触发一次,我希望的是左扫等价于前进按钮,右扫等价于后退按钮」——
// 也就是**一扫一步、能连着扫**。原来那版把 `fired` 撑到"相邻两条 wheel 间隔超过
// `SWIPE_IDLE_MS`(180ms)"才松,而 macOS 的**惯性滚动**在手指抬起之后还会继续发 1 秒多的
// wheel,相邻间隔只有十几毫秒 —— 远够不到 180ms。于是他连着扫的第二下、第三下全落在上一
// 划的惯性尾巴里,被 `fired` 静静吞掉。
//
// 浏览器不吃这个亏是因为 AppKit 的 `trackSwipeEventWithOptions:` 直接给了**相位**
// (began/changed/ended,惯性那段压根不在里面)。DOM 的 `WheelEvent` 没有相位这个信息
// (Chromium 内部的 `momentum_phase` 没有开到 JS),所以只能从**增量的形状**上认:
//
//   惯性尾巴是**单调衰减**的,而人重新推一把一定是**重新起来**。
//
// 于是 `fired` 之后三条里满足任意一条就**重新上膛**(见 `rearmed`):
//   ⓐ 单条横向增量掉到 `SWIPE_QUIET_PX` 以下 —— 尾巴耗完了(真的在划的时候一条就有十几 px);
//   ⓑ 方向反过来了 —— 惯性绝不会反向,那必然是他往回扫(后退完想前进);
//   ⓒ 增量比上一条**翻了一倍**且绝对值过 `SWIPE_RISE_PX` —— 衰减的尾巴上这个比值永远 ≤1,
//      所以这是"他又推了一把"的确证。
// 再配一条:上膛之后**安静事件不计入横向累计**(尾巴还能再耗掉几十像素,全算进去的话第二步
// 会自己冒出来)。
//
// ⓐ 有一个已知的误伤:一划中间手指顿了一下(某一条增量接近 0),会当成尾巴耗完而提前上膛,
// 于是**同一次物理横扫**攒够两次 ⇒ 两步。挡这个的是 `gesture-zoom.ts` 里那道
// `SWIPE_DEDUP_MS` 去重闸(250ms)—— 一划里的两次触发必然挨得极近,而人连着扫两下不会快
// 到 250ms 以内。两处是**一对**,改一个要想另一个。
//
// 纯函数 + 一格可变状态,时间与边界条件全从参数进来 —— 上面那些阈值只有单测能钉住(真机上
// 一次横扫是几十条事件,肉眼没法验"到底攒了多少")。

import type { SwipeNav } from '../../shared/gestures'

/**
 * 攒到多少像素算"有意识地划了一下"。
 *
 * 2026-12-09 从 90 提到 240,用户原话:「鼠标左右滑动非常容易触发向前和向后,我希望不要那么敏」。
 * 90px 在 Magic Mouse 上是随手一抹再加一小段惯性就够的量 —— 一划的惯性尾巴在 `fired` 之前是
 * **全额计入**的(识别器分不出手指还在不在上面,见文件头"相位"那段),所以轻轻一带也能攒过。
 * 240 是拍的(约 2.7 倍),**没有真机采样撑着** —— 当时手里没有 trace 数据。
 * ⓘ 还嫌敏/嫌钝就再调这一个数:`localStorage.setItem('selena.gestureTrace','1')` 刷新后,
 *   preview-zoom.tsx 那行 `swipe#… →∑x/240` 会逐条印出一划实际攒到多少。
 */
export const SWIPE_PX = 240

/**
 * 横向占优要占到多少倍才算横扫:`|∑dx| ≥ SWIPE_AXIS_RATIO × |∑dy|`。
 *
 * 2026-12-09 从 1(`|dy| > |dx|` 才挡)收到 2 ≈ 偏离水平 27° 以内。Magic Mouse 单指往下滚时手指
 * 天然是一道弧线,横向分量能有纵向的一半以上 —— 1 倍的闸挡不住这种"斜着滚",于是看文档时
 * 冷不丁翻一页。和上面的 `SWIPE_PX` 同一次调整、同一个诉求。
 */
export const SWIPE_AXIS_RATIO = 2

/**
 * 相邻两条 wheel 间隔超过这个数就算**上一串结束了**(整个状态清零)。
 *
 * 60Hz 的滚动流里相邻事件相差 ~16ms,惯性收尾时会拉到 ~30ms。180ms 比这些都宽得多。
 * ⚠️ 它**不再**是"能不能扫第二下"的闸(那是上面 ⓐⓑⓒ 三条):惯性尾巴能连着发 1 秒多,靠这
 *    个数去等于让人扫一下等一秒。它现在只管"这一串彻底停了,状态别留脏"。
 */
export const SWIPE_IDLE_MS = 180

/**
 * 单条 wheel 的横向增量小到这个数(px)以内就算**安静** —— 惯性尾巴的末段。
 *
 * 4px 的依据:真的在划的时候一条 wheel 有十几到几十 px(hasPreciseScrollingDeltas 的流),
 * 而尾巴末段是 0.x 级别。取太大 ⇒ 一划中途被误判成"耗完了"(靠去重闸兜,但会多一次抖);
 * 取太小(比如 0.5)⇒ 尾巴要拖很久才上膛,连扫第二下又被吞。
 */
export const SWIPE_QUIET_PX = 4

/** ⓒ 那条"又推了一把"的两个条件:增量绝对值过这个数,**且**比上一条翻了 `SWIPE_RISE_X` 倍。 */
export const SWIPE_RISE_PX = 12
export const SWIPE_RISE_X = 2

export interface SwipeWheelState {
  dx: number
  dy: number
  /** 上一条 wheel 的时刻。`-Infinity` = 还没开始。 */
  last: number
  /** 上一条 wheel 的 `|deltaX|`(喂 ⓒ 那条"翻倍"判据)。 */
  prev: number
  /** 这一串已经出过 nav(或已判定作废)—— 到重新上膛前不再看。 */
  fired: boolean
  /** 上一步出的方向(`Math.sign(dx)`;0 = 还没出过)。喂 ⓑ 那条"反向"判据。 */
  dir: number
}

export function newSwipeWheelState(): SwipeWheelState {
  return { dx: 0, dy: 0, last: -Infinity, prev: 0, fired: false, dir: 0 }
}

/** 重新上膛:横纵累计清零、`fired` 落下。⚠️ `dir`/`prev` 不清 —— 它们是**跨划**的判据。 */
function rearm(s: SwipeWheelState): void {
  s.dx = 0
  s.dy = 0
  s.fired = false
}

/**
 * `fired` 之后,这一条 wheel 够不够格重新上膛(文件头 ⓐⓑⓒ)。
 *
 * ⚠️ `prev`(上一条的 `|deltaX|`)**从参数进来**,不读 `s.prev`:调用方在这之前就已经把
 *    `s.prev` 更新成这一条了(那一笔要无条件做,否则被 return 掉的分支会留着旧值)。
 *    读 `s.prev` 的版本里 ⓒ 恒等于 `ax >= ax*2` ⇒ 永远不成立 —— 单测当场逮住的就是这个。
 */
function rearmed(s: SwipeWheelState, ax: number, prev: number, dir: number): boolean {
  if (ax <= SWIPE_QUIET_PX) return true // ⓐ 尾巴耗完了
  if (dir !== 0 && s.dir !== 0 && dir !== s.dir) return true // ⓑ 往回扫
  return ax >= SWIPE_RISE_PX && ax >= prev * SWIPE_RISE_X // ⓒ 又推了一把
}

export interface SwipeWheelInput {
  deltaX: number
  deltaY: number
  now: number
  /** 横向还能往左滚吗(`scrollLeft > 0`)。 */
  canScrollLeft: boolean
  /** 横向还能往右滚吗(`scrollLeft < scrollWidth - clientWidth`)。 */
  canScrollRight: boolean
}

/**
 * 喂一条 wheel 进去,够格就返回该走哪个方向,否则 null。**会改 `s`**。
 *
 * 方向约定(macOS「自然」滚动方向下):手指往**右**划 ⇒ 内容跟着往右走 ⇒ 视口相对内容往左挪
 * ⇒ `scrollLeft` 要减小 ⇒ `deltaX` 为**负**。而手指往右划 = 后退(Safari / Chrome / Finder
 * 一致)。所以 `deltaX < 0 → 'back'` —— 和 `navOfSwipe('right') === 'back'` 对得上。
 *
 * ⚠️ 这个符号是整段里**最容易反**的一处,而反了的表现是"前进后退颠倒",不报错。真机上验它
 *    只需一下:在预览里往右划,看回显说的是"更早"还是"更新"。
 */
export function feedSwipeWheel(s: SwipeWheelState, e: SwipeWheelInput): SwipeNav | null {
  const ax = Math.abs(e.deltaX)
  const dir = Math.sign(e.deltaX)
  const idle = e.now - s.last > SWIPE_IDLE_MS
  const prev = s.prev
  s.last = e.now
  s.prev = ax
  if (idle) {
    rearm(s)
    s.dir = 0
  } else if (s.fired && rearmed(s, ax, prev, dir)) {
    rearm(s)
  }
  // 纵向照样累计(它喂的是下面"横向为主"那道闸,竖滚穿透靠它)。
  s.dy += e.deltaY
  // 横向:**上膛后的安静事件不计入** —— 那是上一划的惯性尾巴在耗,不是新的一划。
  // `s.dx !== 0` = 这一划已经在攒了,那就连小增量一起算(一划收尾时的几像素是它自己的)。
  if (!s.fired && (ax > SWIPE_QUIET_PX || s.dx !== 0)) s.dx += e.deltaX
  if (s.fired) return null
  // ① 横向为主(占到 SWIPE_AXIS_RATIO 倍)。**不作废**这一串:纵向滚动本来就该穿透,而人可能
  //    先竖滚再横扫。
  if (Math.abs(s.dx) < SWIPE_AXIS_RATIO * Math.abs(s.dy)) return null
  // ② 攒够
  if (Math.abs(s.dx) < SWIPE_PX) return null
  const nav: SwipeNav = s.dx < 0 ? 'back' : 'forward'
  s.fired = true
  s.dir = Math.sign(s.dx)
  // ③ 到边了才算横扫。没到边 ⇒ 这一划作废(`fired` 已经立起来了,见文件头③)。
  if (nav === 'back' ? e.canScrollLeft : e.canScrollRight) return null
  return nav
}
