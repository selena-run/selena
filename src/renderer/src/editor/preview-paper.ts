// 预览 iframe 底下那张「纸」什么时候铺 —— `.editor__htmlview` 的 `is-paper` 那一位。
//
// ── 起因(用户 2026-09-03,像素 skin)────────────────────────────────────────────
// 「切换项目时,有短暂瞬间,右侧的预览变成了浅色。」
//
// 那块浅色是 `--preview-paper`(点阵档 #fff1e8)—— iframe **元素自己**的底色。它必须是浅色
// (styles.css `.editor__htmlview` 那段:文档没自己的 background 时 Chromium 按黑字渲染,
// 纸一暗就全黑吃黑),所以问题不在颜色,在**它什么时候露出来**:子文档还没画出第一帧的那
// 一段,看到的就是这张空白的纸。
//
// ★ 为什么"切项目"会有这么长的一段 —— 实测(e2e/preview-switch-flash-probe.mjs 的 PF8):
//   那一下是**一次完整的重新导航**(靶子页每次执行换一个随机数,切走再切回值变了 ⇒ 文档
//   真的重跑了)。于是「切项目」= 重新加载,那份稿子越重(用户那份是内联一大坨 SVG 的
//   architecture.html)空白越长。点阵档下实测 **~280ms**,亮度一路爬到 rgb(253,239,230)
//   = 那张纸本身。
//
//   ⓘ 2026-09-04 追查到了**那次重新导航自己的成因**并且已经修掉:常驻面板是按
//     `editorMountedIds` 的 **MRU 序**渲染的,切项目让数组重排 ⇒ React 移动 keyed DOM 节点
//     ⇒ iframe 被重新挂接 ⇒ 必然重新导航。修法在 `project-strip.ts` 的 `residentRenderOrder`
//     (渲染走稳定序,存储那份继续 MRU)。所以今天"切回项目"这条路上**已经不会重新加载了**,
//     滚动位置和页面里的 JS 状态都留着。
//     但这台状态机**不能**因此简化掉:①还有真会换 iframe 的路(冷挂载、手点刷新、磁盘变了
//     自动重载);②切回来那一下合成器仍要重新交一帧。
//
// ── 修法:纸等文档 ────────────────────────────────────────────────────────────
//   · 换一枚 iframe(token 变)⇒ 撤纸,等它的 `load`;
//   · 有了 `load` 之后**再等两帧**才铺(见 `arm`);
//   · 面板从藏到露(`active` false→true)也要重新等那两帧 —— 那一下合成器要把这块重新交出来,
//     纸抢在前面就是一帧浅色。**但不要求重新 load**:今天切回来根本不会重新加载,再等 load
//     就等于纸永远回不来(pdf 那枚不带 sandbox,没纸就是黑底黑字)。
//
// ⚠️ 残留的边界(刻意留着,不用定时器兜):`load` 是"连子资源都加载完",比第一帧晚。一份
//    **既没设背景、又挂着慢子资源**的文档,在这一段里是深底黑字 = 看不清。两个条件要同时
//    成立才碰得到,而它换来的是"每次切项目都闪一下浅色"这件每回都发生的事。补个定时器只会
//    把闪挪个时间点出现(重稿子必然超时),所以不补。
//
// ⚠️ 这份钩子有两个调用点(`editor/index.tsx` 的常驻代码面板、`editor/monaco-views.tsx` 的
//    只读文件标签),两处的 iframe 共用同一条 CSS 规则 —— 所以逻辑收在这里一份,别再抄第二份。

import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export interface PreviewPaper {
  /** 铺纸没有 —— 直接当 `.is-paper` 那一位用。 */
  paperOn: boolean
  /** 挂到 iframe 的 `onLoad` 上。 */
  onLoad: () => void
}

/**
 * @param token 这一枚 iframe 的身份(通常是 `${previewKey}:${previewSrc}`)。变了 = 换了一枚,
 *   纸从头等起。
 * @param active 这块面板此刻可见吗。`false` → 一定不铺;从 `false` 回到 `true` 会重新等两帧
 *   (但**不**重新等 `load`,见文件头)。不传 = 这个调用点是"不可见就卸载"的那种。
 */
export function usePreviewPaper(token: string, active = true): PreviewPaper {
  const [ready, setReady] = useState(false)
  /** 已经 `load` 过的那枚 iframe 的 token。存 token 而不是布尔:换了一枚之后它记的还是**上
   *  一枚**,于是"新这枚能不能借上一枚的 load 直接铺纸"这件事由一次比较回答,不用另加清理。
   *  **不是 state**:它不需要引发渲染,而且要在同一轮的 effect 里被读到。 */
  const loadedRef = useRef('')
  /** 排队中的那次"铺纸"归谁。换 iframe / 切走 / 再露面都 +1,让还没落地的那一次作废。 */
  const armRef = useRef(0)
  /** 两帧之后铺纸。`load` 说的是"文档连子资源都加载完了",不是"第一帧已经交上来了" ——
   *  实测这中间正好差一帧,于是"load 当帧就铺"会在空白上留下 **1 帧纯纸色**(探针量到过一帧
   *  rgb(255,241,232))。两次 rAF 之间浏览器保证画完一帧,和 `project-switch.ts` 等"目标项目
   *  真的画出来"用的是同一招,连那道 `gen` 闸都一样。 */
  const arm = useCallback(() => {
    const gen = ++armRef.current
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (armRef.current === gen) setReady(true)
      })
    )
  }, [])
  // 换 iframe(token 变)和 藏起来/再露面(active 变)走**同一条**:先撤纸,再看能不能马上
  // 重新排一次。露面时若这枚 iframe 早就 load 过(切项目那条路:文档一直活着,见文件头),
  // 就只等那两帧;而 token 刚变的那一下 `loadedRef` 里还记着**上一枚**,比不上 ⇒ 老老实实等
  // 新这枚的 `load`。
  //
  // ⚠️ 必须是 `useLayoutEffect`:普通 effect 在**浏览器画完这一帧之后**才跑,于是换 iframe /
  //    切回面板的那一帧会带着上一枚的"已就位"结论先画出去 —— 一帧的浅色,正是要修的东西。
  useLayoutEffect(() => {
    armRef.current++
    setReady(false)
    if (active && loadedRef.current === token) arm()
  }, [active, token, arm])
  return {
    paperOn: active && ready,
    onLoad: () => {
      loadedRef.current = token
      if (active) arm()
    }
  }
}
