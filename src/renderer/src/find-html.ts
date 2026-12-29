// **⌘F 在「html 预览」这一侧的接线** —— 父窗口这一头,一共就是发两句话、收一句话。
//
// ── 为什么这条和 md 那条(find-doc.ts)长得完全不一样 ────────────────────────
// md 预览是渲染层自己画出来的 DOM,所以那边能直接 `runChatFind` 就地找。html 预览是一枚
// `sandbox="allow-scripts"` 的 `<iframe>` —— **不透明源**,父窗口读不到它的 contentDocument,
// 一个文本节点都拿不到。于是"找"这件事只能在墙那边做:实现在 `PREVIEW_BRIDGE_SCRIPT` 里
// (shared/preview-bridge.ts,那是主进程按字节注进 html 响应里的一段脚本),这个文件只负责
// 把 `(query, index)` 递过去、再把它报回来的两个整数接住。
//
// ── 为什么不并进 `useHtmlDocBridge` ────────────────────────────────────────────
// 那个 hook 管的是「我此刻在哪一节」和「点了另一份文件」两件事,它的状态机(landRef 那格
// 落点、`[frame, src]` 那条 effect)是踩着"iframe 会重挂"这件事一格一格调出来的。查找是
// **完全无状态**的另一件事(每记按键都带着完整的 `(q,i)` 重来一次,见 FindDriver 的 ⚠️),
// 并进去只会让那个状态机多两条与它无关的分支。所以这里和它一样从外面认那枚 iframe,
// 互不相识 —— 两条路同时挂在同一个 `window` 上的 message 监听器,各认各的 `t`。
//
// ⚠️ **校验的是 `event.source`,不是 `event.origin`。** 不透明源的 origin 是字符串 `"null"`,
//    而那个字符串**谁都能是**(页面里任何一个 sandbox iframe 报上来都长这样)。整段在
//    shared/preview-bridge.ts 的文件头。

import {
  PREVIEW_BRIDGE_KEY,
  type BridgeFind,
  type BridgeFindStop,
  type BridgeFound
} from '../../shared/preview-bridge'
import type { FindTally } from './find-chat'

/**
 * html 预览那枚 iframe 的选择器。
 *
 * ⚠️ `.editor__htmlview` 这个类名 **pdf 那一枝也在用**(共用同一张"纸"的样式),所以它单独
 *    不足以认出"可以搜的那一份"。真正的判据是**调用方传进来的容器** —— 只有 html 那一枝
 *    外面才套着 `data-focus-region="doc"` 的外壳(editor/index.tsx 与 monaco-views.tsx),
 *    pdf / 音视频那几枝压根没有那层壳,于是这里天然选不中它们。
 */
const FRAME_SEL = 'iframe.editor__htmlview'

/**
 * 在 `container`(那块 doc 区域)里找出 html 预览那枚 iframe —— 没有就 null。
 *
 * 和 `docRootIn` 是一对:调用方先问 md(`docRootIn`),没有再问这一条。两者不会同时有,
 * 右面板那个槽里 md / html 是互斥分支。
 */
export function htmlFrameIn(container: HTMLElement | null): HTMLIFrameElement | null {
  return container?.querySelector<HTMLIFrameElement>(FRAME_SEL) ?? null
}

/**
 * 请墙那边找一次。**没有返回值** —— 战果异步从 {@link onHtmlFound} 回来
 * (同预览容器那条路:`FindDriver.run` 返回 `null` = "看 tally")。
 *
 * `index` 允许越界,环形取模在 iframe 那侧做(同 `runChatFind`)。
 */
export function runHtmlFind(frame: HTMLIFrameElement, query: string, index: number): void {
  // `'*'` 是不透明源上**唯一**能用的 targetOrigin(它的 origin 是 "null",指名道姓指不了它)。
  // 安全上可接受的理由和 goto 那条一样:载荷里没有任何秘密 —— 这里就是用户自己刚敲的那个词。
  const msg: BridgeFind = { k: PREVIEW_BRIDGE_KEY, t: 'find', q: query, i: index }
  frame.contentWindow?.postMessage(msg, '*')
}

/** 收工:让墙那边把两层高亮摘掉。幂等 —— iframe 还没加载好时这一句静默落空,而那时也没画过。 */
export function clearHtmlFind(frame: HTMLIFrameElement): void {
  const msg: BridgeFindStop = { k: PREVIEW_BRIDGE_KEY, t: 'findstop' }
  frame.contentWindow?.postMessage(msg, '*')
}

/**
 * 订阅战果。`frameOf` 是**每次都重新问一遍**那枚 iframe 的函数,不是一个定住的元素 ——
 * iframe 带着 `key={previewKey}`,切源码 / 刷新 / 换文件都会换掉一枚新的,定住就等于
 * 「刷新一次之后查找栏上的数字再也不动了」。
 *
 * 返回退订。
 */
export function onHtmlFound(
  frameOf: () => HTMLIFrameElement | null,
  onTally: (tally: FindTally) => void
): () => void {
  const onMessage = (e: MessageEvent): void => {
    const frame = frameOf()
    if (!frame || e.source !== frame.contentWindow) return
    // ⚠️ `Partial<>` + 逐格判类型,不是 `as BridgeFound` 一把梭:这条消息来自**墙那边**,
    //    形状是别人说了算的(预览页面自己也在往父窗口 postMessage)。断言成那个类型只是
    //    骗过编译器,而 `total` 真是个字符串时,查找栏上会出现一个 `3/undefined`。
    const m = e.data as Partial<BridgeFound> | null
    if (!m || m.k !== PREVIEW_BRIDGE_KEY || m.t !== 'found') return
    if (typeof m.total !== 'number' || typeof m.at !== 'number') return
    onTally({ total: m.total, at: m.at })
  }
  window.addEventListener('message', onMessage)
  return () => window.removeEventListener('message', onMessage)
}
