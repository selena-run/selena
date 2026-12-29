// 把品牌磁贴的中心报给主进程,让红黄绿灯对着它摆 —— 渲染层这一侧。
//
// 为什么这件事非得由渲染层发起:灯是 AppKit 画在**窗口坐标**里的原生件,不参与 DOM 布局,
// 主进程那边拿不到"磁贴现在在哪儿"。而磁贴的位置是三个东西的函数 —— 皮(四套皮条高实测
// 47/48/47/40)、字体度量(倒影皮的 `.brand__lockup` 是 `height: auto`,行盒由字体撑)、
// 渲染层缩放。整段账在 shared/traffic-lights.ts 的文件头。
//
// ⚠️ 报的是 **CSS px**,不换算成 DIP —— 换算要 `getZoomFactor()`,那个值的权威在主进程。

import { useEffect } from 'react'

/**
 * 「灯该对着的东西换了,重量一次」。全屏阅读(editor/doc-fullscreen.tsx)进出时在 window 上派。
 *
 * 为什么要专门一条信号:进出全屏只是某个深处节点的 class 变了,顶栏的尺寸、视口、皮一个都没动
 * ⇒ 下面那几个源一个都不会响。
 */
export const TRAFFIC_LIGHT_REMEASURE_EVENT = 'selena:traffic-lights-remeasure'

/**
 * 全屏阅读铺满时,顶栏整个被 `.is-docfull`(z 高于标题栏)盖住,窗口顶上那一条是它的工具条
 * `.editor__bar` —— 灯得对着这条居中,不能还对着底下看不见的品牌磁贴(2026-12-01 用户报:
 * 灯心按磁贴落在 26,而工具条中心在 16 上下,灯明显偏下)。
 *
 * 只认 `.is-docfull` 的**直接子** `.editor__bar`,和 styles.css 里给灯让 84px 的那条选择器
 * 同一口径;铺满态里正文自己也可能有 `.editor__bar`(git 视图之类),不能被它们骗走。
 */
function findDocFullBar(): Element | null {
  for (const el of document.querySelectorAll('.is-docfull > .editor__bar')) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) return el
  }
  return null
}

/**
 * 四份 `.brand__mark` 里挑真正显出来的那一份的中心纵坐标(CSS px)。
 *
 * ⚠️ **必须扫全部候选**,不能 `querySelector` 取第一个:四套皮各有一颗 logo 同时挂在 DOM 里,
 *    靠 CSS 反选只显一颗,而第一份(`--selena`)在别的皮下是 `display: none` ⇒ 取到的是一个
 *    尺寸全 0 的盒。这个坑在 e2e 探针里已经踩过一次(等 `.brand__mark` 可见直接超时)。
 */
function measureBrandMarkCenterY(): number | null {
  for (const el of document.querySelectorAll('.brand__mark')) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) return r.top + r.height / 2
  }
  return null
}

/**
 * 一条边框实际占的 px。style 是 none/hidden 时按规范宽度算 0 —— 浏览器会这么报,但 jsdom
 * 不会(它对没设边框的元素报 `medium` = 16px),先看 style 两边都对。
 */
function borderPx(style: string, width: string): number {
  if (!style || style === 'none' || style === 'hidden') return 0
  return parseFloat(width) || 0
}

/**
 * 在 App 里调一次。非 macOS 空转。
 */
export function useTrafficLightSync(): void {
  useEffect(() => {
    // 别的平台没有红黄绿灯。`data-platform` 由 main.tsx 在挂 React **之前**同步盖上,
    // 所以这里读得到(不会有"首帧还没有"的时序)。
    if (document.documentElement.dataset.platform !== 'darwin') return
    const report = window.api?.titlebar?.reportBrandMark
    if (!report) return

    // rAF 合帧:窗口拖拽 resize 时下面那几个源会连着烧,一帧一次就够 —— 再密也没有意义,
    // 灯一帧只画一次。
    // ⚠️ 刻意**不做"值没变就不报"的去重**:改 zoom 时磁贴的 CSS-px 中心**恰恰是不变的**
    //    (变的是 CSS px 到点的换算比),去重会把 zoom 这一档整个吃掉 —— 而那正是用户
    //    2026-09-16 报的那个症状。主进程每次都重新读 `getZoomFactor()`,所以"报同一个值"
    //    不是空转。
    let frame = 0
    // 全屏阅读那一档要额外盯的两样:工具条本身的尺寸(ResizeObserver),以及铺满那层的直接
    // 子节点换人(monaco-views 从「载入中」切到正文时根节点复用、工具条是后长出来的)。
    // 进出全屏本身靠 TRAFFIC_LIGHT_REMEASURE_EVENT。
    let trackedBar: Element | null = null
    let trackedHost: Element | null = null
    const hostMo = new MutationObserver(() => schedule())
    const track = (host: Element | null, bar: Element | null): void => {
      if (bar !== trackedBar) {
        if (trackedBar) ro.unobserve(trackedBar)
        if (bar) ro.observe(bar)
        trackedBar = bar
      }
      if (host !== trackedHost) {
        hostMo.disconnect()
        if (host) hostMo.observe(host, { childList: true })
        trackedHost = host
      }
    }
    const schedule = (): void => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const bar = findDocFullBar()
        track(document.querySelector('.is-docfull'), bar)
        let centerY: number | null
        if (bar) {
          // 对着**边框以内**那块居中,不是整个 border-box:工具条底下有一道 1px 分隔线,按钮
          // 和文字是在线上面那块里居中的。按 border-box 算,锚点比按钮心低 0.5 —— 2026-12-03
          // 宿主实测灯心 16 / 按钮心 15.5,正好把主进程 floor「半像素往上偏」的意图抵成往下偏。
          const r = bar.getBoundingClientRect()
          const cs = getComputedStyle(bar)
          const bt = borderPx(cs.borderTopStyle, cs.borderTopWidth)
          const bb = borderPx(cs.borderBottomStyle, cs.borderBottomWidth)
          centerY = r.top + bt + (r.height - bt - bb) / 2
        } else {
          centerY = measureBrandMarkCenterY()
        }
        if (centerY !== null) report({ centerY })
      })
    }

    schedule()

    // ① 顶栏自己改尺寸 —— 换皮(条高 47↔40)、字体就位后行盒变高、右侧控件占位落地,
    //    全都落在这一条上。同时观察 `.brand`:条高没变但磁贴在条内挪了的情况(比如
    //    `.brand` 的 align-items 被皮改掉)只有它看得见。
    const ro = new ResizeObserver(schedule)
    const titlebar = document.querySelector('.titlebar')
    const brand = document.querySelector('.brand')
    if (titlebar) ro.observe(titlebar)
    if (brand) ro.observe(brand)

    // ② 视口尺寸变 —— 这条是**菜单里 ⌘+/⌘- 的唯一入口**。主进程那侧的 `zoom-changed`
    //    只在滚轮缩放时发(`role: 'zoomIn'` 走 setZoomLevel,一声不吭),而改 zoom 会让
    //    视口的 CSS px 尺寸跟着变 ⇒ 这里必然收到一次 resize。
    window.addEventListener('resize', schedule)

    // ③ 字体晚到。倒影皮的字体栈(`'Songti SC','STSong','Noto Serif SC', serif`)全是系统
    //    字体、一个内嵌的都没有,而它的 lockup 是 `height: auto` ⇒ 条高就是字体度量的函数。
    //    ResizeObserver 一般能接住,但 fonts.ready 是那件事本身的信号,留着更直白。
    void document.fonts?.ready.then(schedule)

    // ④ 换皮。①通常够(条高会变),但"两套皮条高恰好相同、磁贴却在条内挪了位"这一档只有
    //    盯属性才抓得到 —— 而换皮正是这套耦合最常被打破的那一下。
    const mo = new MutationObserver(schedule)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-skin'] })

    // ⑤ 进出全屏阅读 —— 灯的锚点在磁贴和全屏工具条之间换。
    window.addEventListener(TRAFFIC_LIGHT_REMEASURE_EVENT, schedule)

    return () => {
      if (frame) cancelAnimationFrame(frame)
      ro.disconnect()
      mo.disconnect()
      hostMo.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener(TRAFFIC_LIGHT_REMEASURE_EVENT, schedule)
    }
  }, [])
}
