// ─────────────────────────────────────────────────────────────────────────────
// 「这块容器里的一个 px,在屏幕上是几个 px」—— 缩放态的换算闸(2026-09-09)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 起因:对话气泡区的双指轻点放大(chat-zoom.ts)把 `.chat__body` 整块 `scale` 了。缩放会把
// **两个坐标系**劈开,而这个仓里有几处代码把两边的数混着用:
//
//   本地空间(缩放之内):`scrollTop` / `clientHeight` / `scrollHeight`、
//                        `ResizeObserver.borderBoxSize`、`offsetHeight`、内联 `height:Npx`
//   渲染空间(屏幕上):  `getBoundingClientRect()`
//
// 混着用的地方就要除/乘这一个倍率,典型形状是 `sc.scrollTop += box.top - view.top`
// (rect 之差是渲染空间,scrollTop 是本地空间 —— 不换算的话放大态下一次滚动会多滚 50%)。
// 现存的三处:point.ts 的 `scrollByRendered`、App.tsx 的 `applyChatAnchor`、
// chat-views.tsx 里 TurnHud 的 `watchPark`。
//
// ── 为什么反推,而不是问"谁在缩放" ────────────────────────────────────────────────
// `rect.width / offsetWidth` 是**累计**倍率:offsetWidth 是本地空间的布局宽度(transform 和
// CSS zoom 都不改它),rect 是屏幕上的宽度。这个判据同时对 `transform: scale`、CSS `zoom`、
// 以及祖先上的任何一层缩放成立,而调用方一个字都不用知道缩放是谁加的、加在哪一层。
//
// ⚠️ 第一版这里读的是 `el.currentCSSZoom`(Chrome 128+)。那条**对 transform 不成立** ——
//    transform 不是 zoom,`currentCSSZoom` 在 transform 下恒为 1,于是三处换算会静静地全部
//    退化成恒等式(表现:放大态下滚动跳过头,而不是报错)。对话那半边从 CSS `zoom` 换成
//    `transform` 的整段理由在 chat-zoom.ts 文件头。
//    ⓘ 顺带一提,CSS `zoom` 的坐标系是实测过的(2026-09-09,Chromium 151,
//      `e2e/labs/_css-zoom-coords-probe.mjs`):zoom 声明在滚动容器自己身上时
//      `clientHeight`/`scrollHeight`/`scrollTop`、RO 行高、`offsetHeight` 全在本地空间,
//      只有 rect 在渲染空间。那支探针留着 —— 换 Chromium 大版本后这两个空间怎么分,只有
//      跑一遍才知道,规范里没有一句话能拿来当结论。
//
// ⚠️ 精度:`offsetWidth` 是**四舍五入到整数**的。W=800、k=1.5 时正好;一般情形下误差在
//    1/offsetWidth 量级(容器几百 px 宽 ⇒ <0.3%),对"滚动量"这个用途完全够。要更准就得
//    解析 computed transform 的矩阵、再沿祖先链乘一遍 —— 那份复杂度换不回可感知的差别。

/** `el` 里的内容被缩放了几倍(1 = 没缩放)。量不出来 / 异常值都退回 1。 */
export function renderZoomOf(el: Element | null | undefined): number {
  if (!el) return 1
  // offsetWidth 只在 HTMLElement 上有(SVG 元素没有)—— 拿不到就当没缩放。
  const w = (el as HTMLElement).offsetWidth
  if (!w || !Number.isFinite(w)) return 1
  const rect = el.getBoundingClientRect().width
  const k = rect / w
  // 有限、正、不为 0 才用:0 会把调用方的除法炸成 Infinity,而那会让滚动跳到天边。
  // 藏起来的容器(display:none)rect 和 offsetWidth 都是 0,走的正是这条兜底。
  return Number.isFinite(k) && k > 0 ? k : 1
}
