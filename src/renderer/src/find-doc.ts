// **⌘F 在「右面板那份文档」这一侧的接线** —— md 文件预览 / 方案(doc)/ html 预览。
//
// ── 为什么只是接线,而不是第三份查找实现 ────────────────────────────────────────
// `find-chat.ts` 的 `runChatFind(scope, query, index)` 名字里带 chat,**实现却是容器无关的**:
// 它只吃一个 DOM 元素,里面的找/数/画高亮/滚动全都走 `flatten` + `point.ts`,没有一处认
// `.chat__row` 这类对话专有的东西。三个折叠助手(`openDetailsAt` / `clipperOf` / `foldCardOf`)
// 的循环也都以 `scope` 为界,在一份 markdown 里没有折叠卡就一路返回 null —— 安全降级,不是
// 碰巧没炸。所以这个文件**一行查找逻辑都没有**,只补上那唯一缺的一块拼图:`data-row`。
//
// ── 缺的那块拼图:`flatten` 只认 `[data-row]` ──────────────────────────────────
// `isearch.ts` 的 `flatten` 是 `scope.querySelectorAll('[data-row]')` —— 对话时间线的每一行
// 都由 React 打着这个属性(chat-views.tsx),而 `MarkdownView` 是 `dangerouslySetInnerHTML`
// 直出的一大块 HTML,**一个 `data-row` 都没有**。不补的话 `flatten` 返回空串,表现是
// "查找栏开出来了,搜什么都是 0/0"。
//
// ⚠️ **打标是在查找时惰性做的,不是在渲染时的 effect 里做的。** 这是踩过的坑:mermaid 与
//    svgbob 的后处理(ui-shared.tsx 那两个 effect)是 `import().then()` **异步**把顶层的
//    `<pre>` 整个换成 SVG 的 —— 在 effect 里打的属性会跟着被换掉的节点一起消失,而症状是
//    "这篇文档里有图的时候,搜索只能搜到图之前的内容",隐蔽得要命。查找时现打则天然免疫:
//    每一记按键都重新扫一遍当前真实的 DOM(和 `runChatFind` 每次都从头重算是同一条纪律,
//    理由见它那儿——她流式输出时 DOM 一直在换)。
//
// ⚠️ 打在**直接子元素**上,一块顶层 block(段落 / 标题 / 列表 / 代码块 / 表格)算一行。
//    粒度必须和对话那边一致:`point.ts` 的地址是 `(row, offset)` 二元组,行太大(整篇一行)
//    会让 `addrAt` 的偏移量变成几万、`findRow` 之后还要在超长文本里二分;行太小(每个
//    `<span>` 都算)则会把一句话切碎,跨行的命中就拼不出 Range 了。
//
// 幂等:已经有 `data-row` 的不动它。两处都要这样 —— 同一篇文档连按 ⏎ 走命中时,
// 上一记按键打的标要原样留着,否则 `addrAt` 算出来的地址在下一记按键里就指不回同一个节点。

import { runChatFind, type FindTally } from './find-chat'

/**
 * 「这是一份可以 ⌘F 的文档」的契约属性。
 *
 * 属性而不是类名:同 `data-find-input` / `data-find-item` / `data-focus-region` 那一套 ——
 * 类名会因为改样式而改,而"这块是不是一份可搜的文档"是**行为**。挂在 `MarkdownView` 的
 * **正文那一层**(ui-shared.tsx,两个分支都挂),以及 html 预览那一层。
 */
export const DOC_ATTR = 'data-find-doc'

/** 打给顶层块的行号前缀。`d` = doc,和对话那边 React 给的 item id 不会撞。 */
const ROW_PREFIX = 'd'

/**
 * 在 `container` 里找出那份可搜的文档根 —— 没有就 null(调用方据此退回"这一路没得搜")。
 *
 * 取**第一个**:右面板同一时刻只渲染一份文档(md / 方案 / html 是那个槽的互斥分支,
 * 见 App.tsx 那条分支链),所以"第一个"和"唯一一个"在这里是同一件事。
 */
export function docRootIn(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>(`[${DOC_ATTR}]`) ?? null
}

/**
 * 给 `root` 的直接子元素补上 `data-row`(已经有的不动)。**幂等**。
 *
 * 单独导出是为了能单测:这是整条路上唯一容易写错的一步(打漏了 = 搜不到,打成同一个 id =
 * `findRow` 永远返回第一个,两种都不报错)。
 */
export function stampDocRows(root: HTMLElement): void {
  let i = 0
  for (const el of root.children) {
    if (!(el instanceof HTMLElement)) continue
    // 评论卡不是文档:搜到的该是正文。也不占号 —— 加减一张卡不该让后面各块的号错位。
    if (el.classList.contains('rvchat-slot')) continue
    if (!el.hasAttribute('data-row')) el.setAttribute('data-row', `${ROW_PREFIX}${i}`)
    i++
  }
}

/**
 * 在一份文档里找 `query`,停在第 `index` 个命中上。语义和 `runChatFind` 逐字相同
 * (0 起、越界环形取模),因为它**就是** `runChatFind` —— 这里只多做了打标那一步。
 */
export function runDocFind(root: HTMLElement, query: string, index: number): FindTally {
  stampDocRows(root)
  return runChatFind(root, query, index)
}
