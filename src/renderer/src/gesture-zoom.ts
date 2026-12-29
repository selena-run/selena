// ─────────────────────────────────────────────────────────────────────────────
// 双指轻点(macOS smart zoom)落在哪块面板上 —— 渲染层这一侧的分派(2026-09-09)。
// ─────────────────────────────────────────────────────────────────────────────
//
// 手势本身是主进程收的(`gesture:double-tap`,整段理由在 main/gestures.ts 文件头:这个
// 手势**没有对应的 DOM 事件**,页面侧一个监听器都挂不上)。而那条 IPC 的载荷是**空的** ——
// Electron 只把 `type`/`modifiers` 转成 JS,几何量只在鼠标类事件上有。于是"点在哪儿"这件
// 事只能由这一侧回答:自己记着最后一次指针位置,手势来了拿它去撞一遍登记过的容器。
//
// 为什么是「登记 + 命中最深的那个」而不是"给当前焦点那块面板":
//   · 手势跟的是**指针**,不是焦点。Safari 里双指轻点从不要求你先点一下那块区域,而
//     "先点一下"恰好会改变对话里的消息光标位置 —— 那是有副作用的。
//   · 面板会套面板(md 预览里还嵌着图片预览),命中最深的那个才符合"我在缩放眼前这块"。
//
// ⓘ **横扫**(前进/后退)也走这张登记表 —— 同一个"指针压着谁"的问题,只是答案不同:
//   命中的那块是 `kind: 'preview'` 才前进后退(`swipeHitsPreview`),对话上横扫一律不动。
//   横扫的载荷里同样只有方向、没有坐标(main/gestures.ts 的 attachSwipe)。
//
// ⚠️ **原生预览视图(右侧 site 面板那块 WebContentsView)不走这条路。** 它是画在 DOM
//    之上的原生视图,鼠标事件压根不进渲染进程 —— 那块的双指轻点接在它自己的
//    webContents 上(main/preview.ts 的 attachDoubleTap → setZoomFactor)。这也意味着
//    指针停在那块视图上时,这一侧记的位置是**进去之前**那个陈旧值;不要紧:那种情况下
//    `gesture:double-tap` 压根不会发到渲染层(事件到的是另一块 webContents)。

import { TAP_ZOOM, nextTapZoom, type SwipeNav } from '../../shared/gestures'

export { TAP_ZOOM, nextTapZoom }

/** 一块「双指轻点能缩放」的容器。 */
export interface TapZoomEntry {
  el: HTMLElement
  /** 回显里怎么称呼它(「对话」/「预览」)—— 缩放生效了得说一声,见 App 的落点。 */
  label: string
  /**
   * 这是哪一类面板 —— **横扫**(前进/后退)只在 `'preview'` 上生效。
   *
   * 用户的原话:「左右扫前进后退我希望是在预览中」。第一版把"没命中原生 site 预览"的横扫
   * 一律退回全局跳转环(⌥, / ⌥. 那条),于是在对话上横扫也会跳 —— 那是**分派选错了**,
   * 不是他要的语义。判据放在登记表里而不是"问一遍 DOM 的 className":登记表本来就是
   * "这块面板是谁"的唯一账本,再多一份判据必然分叉。
   */
  kind: 'preview' | 'chat'
  /**
   * 切换这块的缩放,返回**切完之后**的倍率(1 = 原大)。
   *
   * @param pt 光标位置(`clientX`/`clientY`)。缩放要以它为不动点 —— 见 zoom-focal.ts。
   *   null = 这一次运行里指针还没动过(极少见),由实现方自己挑一个不动点。
   */
  toggle: (pt: { x: number; y: number } | null) => number
}

const targets = new Set<TapZoomEntry>()

/** 登记一块容器;返回注销函数(组件卸载 / 换挂到另一棵子树时调)。 */
export function registerTapZoom(entry: TapZoomEntry): () => void {
  targets.add(entry)
  return () => {
    targets.delete(entry)
  }
}

/** 一组命中项里"最里面"那个 = 不包含任何其它命中项的那个。 */
function innermost(hit: TapZoomEntry[]): TapZoomEntry {
  return hit.find((a) => !hit.some((b) => b !== a && a.el.contains(b.el))) ?? hit[0]
}

/**
 * 候选里挑一块。纯函数(rect / contains 都从 el 上读,jsdom 里可 stub)。
 *
 * 两道判据,顺序不能反:
 *
 *   ① **绘制顺序**(`top` = `document.elementFromPoint` 那一点上最上面的元素)。谁盖着谁
 *      只有浏览器知道 —— z-index、absolute、`pointer-events`、层叠上下文,没有一样能从
 *      矩形上读出来。选"包含 top 的那块"等于选"人眼睛看着的那块"。
 *   ② 退回**矩形命中**(`top` 是 null:jsdom 里没有 elementFromPoint;或者那一点上最上面的
 *      元素不属于任何登记过的容器 —— 浮层、tooltip)。
 *
 * ── ① 为什么非要有(2026-09-10 真机 bug)────────────────────────────────────────
 * 用户的原话:「预览最大化后(会话隐藏),double tap 有时生效有时不生效」。铺满是
 * `.pane--preview.is-max { position:absolute; inset:0; z-index:100 }` —— **DOM 一个节点都
 * 没搬,下面那块对话面板照样占着满尺寸的矩形**(它不是 display:none)。于是预览容器和对话
 * 容器**同时**命中,而两者是**兄弟**、谁都不 contains 谁 ⇒ 只剩 `innermost` 那句里的
 * `?? hit[0]` 兜底,也就是退化成"取 `Set` 里排在前面的那个" = **登记顺序**。登记顺序随着
 * 面板重挂(切标签、换文件、切项目)变,所以时灵时不灵;不灵那一次缩放的是**被盖住的对话**,
 * 屏幕上什么都不动 —— 和"手势没来"长得一模一样。
 *
 * 深度判据用 `contains` 而不是面积:面积只是深度的代理,一块又宽又矮的容器套着一块又高
 * 又窄的容器时会判反。
 *
 * @param top 那一点上最上面的元素。调用方注入(见 `topAt`)—— 这个函数因此仍然是纯的。
 */
export function pickTapZoom(
  entries: Iterable<TapZoomEntry>,
  pt: { x: number; y: number },
  top?: Element | null
): TapZoomEntry | null {
  const hit: TapZoomEntry[] = []
  for (const e of entries) {
    const r = e.el.getBoundingClientRect()
    // 宽高为 0 的一律不算:藏起来的那些面板(display:none / 还没画出来)rect 全是 0,
    // 而 0 宽的矩形在边界上会把 x=0,y=0 那个点算成命中。
    if (r.width <= 0 || r.height <= 0) continue
    if (pt.x >= r.left && pt.x < r.right && pt.y >= r.top && pt.y < r.bottom) hit.push(e)
  }
  if (!hit.length) return null
  if (top) {
    const painted = hit.filter((e) => e.el === top || e.el.contains(top))
    if (painted.length) return innermost(painted)
  }
  return innermost(hit)
}

/**
 * 那一点上最上面的元素。**这是唯一一处不纯的地方**,所以单独一个函数、由调用方注入给
 * `pickTapZoom`。
 *
 * ⚠️ jsdom 没有实现 `elementFromPoint`(有的版本抛 "not implemented",有的返回 null),
 *    所以整段包在 try 里 —— 拿不到就退回矩形判定,单测不必为此桩一套布局。
 */
export function topAt(pt: { x: number; y: number }): Element | null {
  try {
    return document.elementFromPoint(pt.x, pt.y)
  } catch {
    return null
  }
}

/**
 * 手势诊断的**唯一出口** —— 带相对时间戳,**常开**。
 *
 * 为什么要时间戳:2026-09-09 真机日志里「toggle → 1.5」后面紧跟一条「runZoom done 1→1」,
 * 而"这条 1→1 是紧接着(⇒ 有人把这次缩放顶掉了)还是 220ms 之后(⇒ 它是另一段动画的收尾)"
 * 光看行序分不出来 —— 行序只说明先后,不说明间隔。
 *
 * 前缀保持 `[gesture]`:主进程调试档靠它把渲染层的行转到 stderr(main/index.ts 的
 * console-message 钩子)。
 *
 * ⓘ 常开的只有**一次手势一条**的那几行(`pick` / `tap`)。手势那条路上有三种长得一模一样的
 *   失效 —— 系统压根没发事件、事件到了但没命中哪块面板、命中了但缩放画错 —— 而这一行是
 *   唯一能把它们分开的东西,真机上再遇到"点了没反应"时不该还要先去开个开关重来一遍。
 */
export function glog(msg: string): void {
  console.debug(`[gesture] +${Math.round(performance.now())}ms ${msg}`)
}

/**
 * 深度诊断打点 —— **默认关**,`localStorage.setItem('selena.gestureTrace', '1')` 后刷新才开。
 *
 * 为什么不能和 `glog` 一样常开:这一档打的是**缩放内核**里的行(`zoomTo` / `runZoom done` /
 * 被闸门挡掉的 wheel),而捏合手势是**连续**的 —— 一次捏合走几十次 `zoomTo(ms=0)`,每一帧
 * 一行。而这些行正好压在"每帧都在写 DOM"的那条路上。
 *
 * ⚠️ 参数收 **thunk**(`() => string`)而不是 string,这一条不是洁癖:`runZoom done` 那行要
 *    印 `sc.scrollLeft` —— 那是**刚刚写进去**的那个值,读回来会逼一次同步 reflow。收 string
 *    的话这次 reflow 在"开关关着"的时候照样发生(实参先求值,才轮到函数体里那个 return),
 *    等于关了个空档。收 thunk 是唯一能让关闭态真的零成本的形状。
 *
 * ⓘ 开关放 localStorage 而不是跟着 `SELENA_GESTURE_DEBUG`:渲染层读不到主进程的 env(要读得
 *   另铺一条 preload 通道),而这一档的用法本来就是"在 devtools 里现开现看",localStorage 一
 *   句话就够。两个开关是**正交**的:这一个决定渲染层**印不印**,`SELENA_GESTURE_DEBUG=1`
 *   决定主进程把印出来的行**转不转**到 stderr。
 */
export function gtrace(msg: () => string): void {
  if (!traceOn()) return
  glog(msg())
}

/** 只问一次 localStorage(它是同步 IO,别放在每帧的路上);改了要刷新页面才生效。 */
let traceFlag: boolean | null = null
function traceOn(): boolean {
  if (traceFlag === null) {
    try {
      traceFlag = localStorage.getItem('selena.gestureTrace') === '1'
    } catch {
      // 无痕窗口 / 没有 storage 权限时 localStorage 会抛,诊断开关不值得为此崩一次。
      traceFlag = false
    }
  }
  return traceFlag
}

/** 给单测用:直接摆开关(不碰 localStorage)。 */
export function __setGestureTraceForTest(on: boolean | null): void {
  traceFlag = on
}

// ⓘ 这儿曾经有个 `gcaller(skip, take)`:抓 `new Error().stack`,把「谁调的 zoomTo」印进
//   `by=…` 字段。2026-09-09 定根因时它是决定性的一手 —— 日志里那条莫名的 `to=1 ms=0` 直接
//   报出 `by=HTMLDivElement.onWheel`,伴生 wheel 当场落网(那两行原样抄在 preview-zoom.tsx
//   的闸门注释里)。**但它已经删了**,理由是它靠 `skip` 数帧:一旦调用点从
//   `gtrace(str)` 变成 `gtrace(() => str)`(见上面那条 thunk),中间就多了 arrow + gtrace
//   两帧,`skip=1` 静悄悄地开始指错人 —— 一个会撒谎的诊断比没有诊断更坏。
//   要是哪天又需要"谁调的",直接在那一行写 `new Error().stack` 更诚实。

/**
 * 一块容器在日志里怎么认 —— 诊断用。`tagName.class#id`,截短。
 *
 * 为什么要它:7 个挂点用的是**同一个** `label`(「预览」),而"每次命中的到底是不是同一块"
 * 恰恰是 2026-09-09 那个"第三下就不动了"必须先分开的两种可能之一(另一种是 hook 里的
 * 倍率 ref 被重渲染冲回旧值)。只印 label 分不出来。
 */
export function elDesc(el: HTMLElement): string {
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
  return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${el.id ? `#${el.id}` : ''}`.slice(0, 60)
}

/** 手势来了。命中就切换并回报「哪块 / 切到几倍」,没命中给 null(调用方据此决定说不说话)。 */
export function tapZoomAt(pt: { x: number; y: number } | null): { label: string; scale: number } | null {
  if (!pt) return null
  const target = pickTapZoom(targets, pt, topAt(pt))
  // 真机诊断:候选总数 + 命中的是**哪一块**。见 elDesc 上面那段。
  glog(
    `pick pt=${Math.round(pt.x)},${Math.round(pt.y)} n=${targets.size} hit=${target ? elDesc(target.el) : 'none'}`
  )
  if (!target) return null
  return { label: target.label, scale: target.toggle(pt) }
}

/**
 * 指针此刻压着的是一块**预览**面板吗 —— 横扫(前进/后退)的闸。
 *
 * 命中对话时刻意返回 false(而不是"退回全局跳转环"):在对话上横扫时人的眼睛在对话上,
 * 悄悄把他跳到别处比一记哑火更糟。整段理由在 TapZoomEntry.kind。
 */
export function swipeHitsPreview(pt: { x: number; y: number } | null): boolean {
  if (!pt) return false
  return pickTapZoom(targets, pt, topAt(pt))?.kind === 'preview'
}

/** 最后一次指针位置。null = 这一次运行里指针还没动过(刚开窗、纯键盘操作)。 */
let lastPointer: { x: number; y: number } | null = null

/** 给单测用:直接摆一个指针位置。 */
export function __setPointerForTest(pt: { x: number; y: number } | null): void {
  lastPointer = pt
}

export function pointerNow(): { x: number; y: number } | null {
  return lastPointer
}

/**
 * 装上:记指针位置 + 订阅那条 IPC。App 里调一次(返回的函数在卸载时调)。
 *
 * `subscribe` 由调用方注入(`window.api.gesture.onDoubleTap`)—— 这个模块因此不 import
 * 桥,单测能直接驱动它。
 *
 * ⚠️ 监听 `pointermove` 用 **capture + passive**:passive 是因为这里一个字都不 preventDefault
 *    (拦了就等于把整个应用的滚动性能押在这条监听上);capture 是因为有些面板会在冒泡阶段
 *    `stopPropagation`(拖拽那几处),捕获阶段谁都拦不掉。
 */
export function installTapZoom(
  subscribe: (cb: () => void) => () => void,
  onZoom?: (r: { label: string; scale: number } | null) => void
): () => void {
  const onMove = (e: PointerEvent): void => {
    lastPointer = { x: e.clientX, y: e.clientY }
  }
  window.addEventListener('pointermove', onMove, { capture: true, passive: true })
  const off = subscribe(() => {
    const pt = lastPointer
    const r = tapZoomAt(pt)
    // 真机上**这一段**的唯一判据。手势那条路有三种长得一样的失效:系统没发事件、事件到了
    // 但这儿没命中(指针位置陈旧 / 登记表空)、命中了但缩放画错。前两种只能靠打点分开 ——
    // 主进程调试档会把 `[gesture]` 前缀的行转到 stderr(index.ts 的 console-message 钩子),
    // 不开调试档时它照样进日志面板。频率是"人手轻点一次一条",不是噪音。
    glog(
      `tap pt=${pt ? `${Math.round(pt.x)},${Math.round(pt.y)}` : 'null'} hit=${r ? `${r.label}@${r.scale}` : 'none'}`
    )
    onZoom?.(r)
  })
  return () => {
    window.removeEventListener('pointermove', onMove, { capture: true })
    off()
  }
}

// ── 横扫的落点 ────────────────────────────────────────────────────────────────
//
// **两条路汇到这一个出口**:
//   · IPC(`gesture:swipe`)—— macOS 的 NSEventTypeSwipe,只在系统设置是"三指"时才来;
//   · wheel(swipe-wheel.ts)—— Magic Mouse 单指 / 触控板双指横扫真正走的那条。
// 汇到一处的理由是**去重**:万一某台机器上两条都来(设置改过、或者以后 Electron 补了口),
// 一次横扫会翻两页 —— 那种 bug 在真机上只会表现成"跳得太远了",极难往回追。

/**
 * 两条路共用的去重窗口(ms)。
 *
 * 它挡两件事,而两件事对这个数的要求是相反的:
 *   · IPC 和 wheel 同时来 —— 那两条几乎同一毫秒,多小都够;
 *   · **一次物理横扫在 swipe-wheel.ts 里提前重新上膛**,于是同一划出两步(那条误伤写在
 *     swipe-wheel.ts 的头注 ⓐ)。一划里的两次触发间隔是几十毫秒。
 * 上界是"人连着扫两下的间隔" —— 用户要的就是那个连着扫(⌥, 连点也没有这道闸)。250ms:
 * 挡得住一划里的重复,又不至于把第二下真横扫吞掉。**原来是 400ms,那个数会吞掉快速连扫。**
 */
export const SWIPE_DEDUP_MS = 250

/**
 * 横扫落地时交给 App 的回调。`from` = **这一划是在哪块面板上扫的**(那块预览的某个元素)。
 *
 * ⚠️ `from` 不是可有可无的装饰(2026-12-09,用户报「前进后退有时莫名不生效」的根因之一):
 *    跳转环算"我此刻在哪儿"原本只看**键盘焦点**(jump-sites.ts 的 currentSite),而鼠标横扫
 *    不挪焦点。焦点留在输入框里时,后退那一步把「输入框」当成当前位置压进 forward,于是下一下
 *    前进落到「输入框」上 —— 预览一动不动,刚才那份文档从环里丢了。拿着 `from` 就能按**扫的
 *    那块预览**取当前位置(currentSiteAt)。
 */
export type SwipeNavSink = (nav: SwipeNav, from: Element | null) => void

let navSink: SwipeNavSink | null = null
let lastNavAt = -Infinity

/** App 装一次。返回卸载函数。 */
export function installSwipeNav(onNav: SwipeNavSink): () => void {
  navSink = onNav
  return () => {
    if (navSink === onNav) navSink = null
  }
}

/**
 * 一次横扫落地。返回"真的动了吗"(被去重闸挡掉 / 没人接 ⇒ false)。
 *
 * @param now 可注入 —— 去重那条边界只有单测钉得住。
 * @param from 这一划落在哪块面板上(见 {@link SwipeNavSink})。wheel 那几条路传监听挂着的那个
 *   元素;IPC 那条没有坐标,由调用方按指针位置 `elementFromPoint` 出来。
 */
export function fireSwipeNav(nav: SwipeNav, now = performance.now(), from: Element | null = null): boolean {
  if (now - lastNavAt < SWIPE_DEDUP_MS) {
    glog(`swipe ${nav} 被去重闸挡掉(${Math.round(now - lastNavAt)}ms < ${SWIPE_DEDUP_MS}ms)`)
    return false
  }
  if (!navSink) {
    glog(`swipe ${nav} 没人接(App 还没装 installSwipeNav?)`)
    return false
  }
  lastNavAt = now
  glog(`swipe ${nav} → 跳转环`)
  navSink(nav, from)
  return true
}

/** 给单测用:把去重闸拨回初始态。 */
export function __resetSwipeGateForTest(): void {
  lastNavAt = -Infinity
}

/** 回显那一句。缩放生效了必须说一声 —— 不然"点了一下,某块内容忽然变大了"读起来像画错了。 */
export function tapZoomWord(label: string, scale: number): string {
  return Math.abs(scale - 1) < 0.01
    ? `${label}回到原大`
    : `${label}放大到 ${Math.round(scale * 100)}% —— 再轻点一下还原`
}
