// ─────────────────────────────────────────────────────────────────────────────
// 「以光标为不动点、带一段动画」的缩放内核(2026-09-09)。预览和对话两侧共用。
// ─────────────────────────────────────────────────────────────────────────────
//
// 用户的原话:「预览的放大要像 safari 那样有放大动画,放大的中心是光标处,显得更平滑一些」。
//
// ── 为什么"以光标为中心"不能靠 `transform-origin` ────────────────────────────────
// 直觉做法是把 origin 挪到光标那一点(`transform-origin: 40% 30%`),缩放确实就以那儿为
// 不动点了 —— 但**放大出去的部分会往左上溢出,而左上的溢出是滚不到的**:滚动容器的可滚区
// 只往右下长(CSS 的 scrollable overflow region 不含左/上溢出,这也是
// editor/preview-zoom.tsx 里 origin 一直钉在 `0 0` 的原因)。于是"以光标为中心"就等于
// **把光标左上方的内容永久裁掉**。
//
// 所以 origin 一律留在 `0 0`(放大只往右下长,什么都不丢),"不动点"由**滚动量/平移量**去
// 补:算出缩放后让同一个内容点仍落在光标下所需要的 scrollLeft/scrollTop(或 panX)。
// 下面三个函数就是那道算术,各自一行 —— 它们是这套手感唯一容易写错的地方(错了的表现是
// "放大之后视野莫名跳到别处",而不是报错),所以拆成纯函数、单测钉住。
//
// ── 两种挂法,两套公式(别混)───────────────────────────────────────────────────
//   ① **缩放层在滚动容器里面**(预览:`.editor__imgview > img`、`.editor__htmlzoom >
//      iframe`、`.editor__mdzoom` 里的 `.mdview-zoom`)。滚动容器不缩放,可滚区跟着
//      transform 后的尺寸长 ⇒ 用 `focalScrollOfLayer` 修 scrollLeft/scrollTop。
//   ② **缩放层就是滚动容器自己**(对话:`.chat__body` 整块被 scale)。这时容器的
//      `scrollTop` 是**本地空间**的量(transform 不改布局),而横向压根没有滚动条
//      (`.chat__body` 是 `overflow-x: hidden`,那条是刻意的,见 styles.css)⇒ 横向用
//      `focalPanOfSelf` 出 translateX、纵向用 `focalScrollOfSelf` 修 scrollTop。
//
// 坐标约定:`cursor` 一律是**光标相对滚动容器可视区左上角**的偏移(px,渲染空间)。

/** 一次轻点缩放的动画时长。Safari 的 smart zoom 目测 200–300ms,220 在这中间。 */
export const ZOOM_ANIM_MS = 220

/** 夹在区间里。上界小于下界时(内容比可视区还小)取下界 —— 那时压根没有可滚的余量。 */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(Math.max(lo, hi), v))
}

/**
 * 挂法①:缩放层在滚动容器**里面**,origin `0 0`。
 *
 * 推导(一个轴,全在**屏幕坐标**里算):origin 在 `0 0` ⇒ 层的左上角钉在它的布局位置上,
 * 此刻它在屏幕上是 `layerStart`(= `getBoundingClientRect()` 的 left/top)。层里的本地坐标
 * `p` 因此渲染在 `layerStart + p*k`。光标压着的那个 `p` 由此反解;滚动量增加 Δ 会把整层
 * 往回挪 Δ,于是要求 `(layerStart - Δ) + p*kNext === cursor`。
 *
 * ⚠️ 刻意**不用** `offsetLeft/offsetTop`:那个值是相对 `offsetParent` 的,而这三块面板的
 *    定位祖先各不相同(md 那条的 `.mdview-wrap` 是 `position: relative`,而滚动容器是它的
 *    子节点 `.editor__mdview`)—— 一混就是"放大后视野跳到别处"。rect 没有这个坑,代价是
 *    调用方要在**同一帧**把两个 rect 读齐(见 preview-zoom.tsx 的 toggle)。
 *
 * @param layerStart 缩放层此刻在屏幕上的起始边(rect 的 left / top,渲染空间)。
 * @param cursor 光标的 `clientX` / `clientY`(同一个屏幕坐标系)。
 */
export function focalScrollOfLayer(
  k: number,
  kNext: number,
  scroll: number,
  layerStart: number,
  cursor: number
): number {
  const p = (cursor - layerStart) / k
  return scroll + layerStart + p * kNext - cursor
}

/**
 * 挂法①的横轴,**换一个目标**:不再让光标当不动点,而是把某一块内容**横向居中**。
 *
 * 为什么横轴要特殊对待(2026-09-10):按需缩放撑满的是光标底下**那一块**(见
 * smart-zoom.ts),而"撑满"这件事只有配上居中才成立 —— 只让光标不动的话,那一块会一半在
 * 屏幕外(光标很少正好落在它的水平中心)。Safari / Chrome 的 smart zoom 也是这么两步:
 * 定倍率 + 横向居中。纵轴仍旧以光标为不动点(那是"我在看这一行"的信息,不该被丢掉)。
 *
 * 推导 —— **和 `focalScrollOfLayer` 是同一道算术**,只是"要求落在哪儿"换了个数:那一条要
 * 求光标底下的内容点落回 `cursor`,这一条要求那一块的**左边**落在"居中时它该在的位置"
 * (`viewStart + (可视区宽 − 缩放后块宽)/2`)。于是同一个式子:
 *
 *     p = (blockStart − layerStart)/k                 那一块的左边在层内的本地坐标
 *     要求 layerStart − Δ + p*kNext === want          (Δ = 滚动量的增量)
 *     ⇒ scrollNext = scroll + layerStart + p*kNext − want
 *
 * ⚠️ **`scroll` 和 `viewStart` 这两个参数少一个就错,而且错得很隐蔽。** 第一版就漏了它们
 *    (以为 scrollLeft 直接等于"那一块的渲染左边减去该留的空白"),在单测里一直是绿的 ——
 *    因为那份脚手架是照同一个错误假设搭的(`layerStart=0` 恰好配上 `scroll=0`、可视区左边
 *    也是 0)。真机上 `.editor__mdview` 到 `.mdview-zoom` 之间有 **28px 的 padding**,那
 *    28px 就原样变成了屏幕上的偏移(e2e 探针 T10 量到的:左余白 147px / 右余白 91px)。
 *    教训写在这儿:这一族函数的单测坐标系不能从函数自己的假设里推出来。
 *
 * @param scroll 此刻的 scrollLeft。
 * @param layerStart 缩放层此刻的 rect.left(渲染空间)。
 * @param blockStart 那一块此刻的 rect.left(同坐标系)。
 * @param blockW 那一块此刻的 rect.width。
 * @param viewStart 可视区此刻的 rect.left(同坐标系)—— 它和 `layerStart` 的差里含着 padding。
 * @param viewW 可视区宽度。
 */
export function centerScrollOfLayer(
  k: number,
  kNext: number,
  scroll: number,
  layerStart: number,
  blockStart: number,
  blockW: number,
  viewStart: number,
  viewW: number
): number {
  const p = (blockStart - layerStart) / k
  const wNext = (blockW / k) * kNext
  const want = viewStart + (viewW - wNext) / 2
  return scroll + layerStart + p * kNext - want
}

/**
 * 挂法②的横轴:缩放层就是滚动容器自己,平移由 `translateX` 承担。
 *
 * 推导:`cursor = p*k + pan` ⇒ `p = (cursor - pan)/k`;要求 `p*kNext + panNext = cursor`。
 * ⓘ 返回值没有夹区间 —— 上界要用容器宽度算,交给调用方(见 chat-zoom.ts 的 `panRange`)。
 */
export function focalPanOfSelf(k: number, kNext: number, pan: number, cursor: number): number {
  return cursor - ((cursor - pan) / k) * kNext
}

/**
 * 挂法②的纵轴:平移由容器自己的 `scrollTop` 承担。
 *
 * 推导:可视区坐标 `cursor` 对应的**本地**纵坐标是 `cursor/k`,它所指的内容位置是
 * `scroll + cursor/k`(scrollTop 在本地空间);要求缩放后仍指同一处 ⇒
 * `scrollNext + cursor/kNext = scroll + cursor/k`。
 */
export function focalScrollOfSelf(k: number, kNext: number, scroll: number, cursor: number): number {
  return scroll + cursor * (1 / k - 1 / kNext)
}

/** ease-out cubic —— 起手快、收尾稳,和 macOS 上"一下推到位"的手感一致。 */
export function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1)
  return 1 - (1 - c) ** 3
}

/** 用户在系统里关了动效吗(macOS「减少动态效果」)。取不到就当没关。 */
export function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * 一段 rAF 补间。每帧回一个 **eased 进度 p(0→1)**,倍率和滚动量都由调用方拿 p 去插值 ——
 * 这是刻意的:两者必须**同一帧、同一条曲线**,否则放大和平移各走各的,看起来就是抖。
 *
 * ⚠️ 不用 CSS `transition`:transform 能 transition,`scrollTop` 不能(它不是 CSS 属性)。
 *    两边一个走合成器、一个走 JS,时长再写成一样也对不上帧 —— 那种不同步在放大时表现为
 *    "内容先歪出去再拉回来"。所以两者一起在 rAF 里手写插值。
 *
 * @param onFrame 每帧调一次,最后一帧**保证** p === 1(动画被打断时不保证 —— 见返回值)。
 * @returns 取消函数。⚠️ 取消**不会**回滚已经走过的帧:调用方要么接着起一段新动画
 *   (从当前值出发,同 useWheelZoom 里连点两下的情形),要么自己摆到终值。
 */
export function animateProgress(onFrame: (p: number) => void, ms = ZOOM_ANIM_MS): () => void {
  // 关了动效 / 没有 rAF(jsdom、极端节能态):一帧到位。**不是**降级到"没动画就不缩放"——
  // 缩放本身是功能,动画只是修饰。
  if (ms <= 0 || reducedMotion() || typeof requestAnimationFrame !== 'function') {
    onFrame(1)
    return () => {}
  }
  // ⚠️ 起点取**第一帧自己的时间戳**,不取 `performance.now()`。两个理由:
  //   ① 时基不保证同源。rAF 的时间戳在浏览器/Electron 里确实和 `performance.now()` 同基
  //      (都相对 timeOrigin),但 jsdom 里不是 —— 实测(2026-09-09,vitest 5 + jsdom)
  //      `performance.now()` 已经 307ms 时,rAF 头一帧给的是 48.9ms。用 now-t0 算就永远是
  //      负数 ⇒ `p` 恒为 0 ⇒ `p < 1` 一直成立 ⇒ **动画永不收尾**。生产环境碰不到,但这种
  //      "只在某个宿主里死循环"的写法不值得留着。
  //   ② 就算同基也该这么写:从排帧到第一帧回调有 0–16ms 的空档,把它算进已用时长等于白扣
  //      一截动画,表现是起手那一下微微跳。
  let t0 = 0
  let raf = 0
  let live = true
  const step = (now: number): void => {
    if (!live) return
    if (!t0) t0 = now
    const p = clamp((now - t0) / ms, 0, 1)
    onFrame(easeOutCubic(p))
    if (p < 1) raf = requestAnimationFrame(step)
  }
  raf = requestAnimationFrame(step)
  return () => {
    live = false
    if (raf) cancelAnimationFrame(raf)
  }
}

/** 两个数之间按进度插值。 */
export function lerp(from: number, to: number, p: number): number {
  return from + (to - from) * p
}
