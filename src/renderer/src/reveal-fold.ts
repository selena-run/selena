// **命中落在"折叠起来的东西"里时,怎么办** —— ⌘F / isearch / swoop 共用的那半件事。
//
// ── 问题 ────────────────────────────────────────────────────────────────────
// 找的时候数的是 `el.textContent`(isearch.ts 的 flatten),那是 **DOM 里的字**;
// 而人看的是**画出来的字**。对话记录里这两者不是一回事,有三处:
//
//   ① 工具卡的 IN/OUT 与 diff —— `ClampBody` 裁到 214px(`.toolbody__clip` 的
//      `max-height` + `overflow:hidden`)。文本**全量在 DOM 里**,只画出来一截。
//   ② 长提问气泡 —— `.msg--user--clipped .msg__clip`,同一手法,裁到约三行。
//   ③ 思考块 —— `<details>` 收着的时候内容在 DOM 里,但**不参与布局**。
//
// 用户 2026-09-04 报的就是这个:「搜索命中折叠起来的内容,再选下一个时界面看起来完全没动,
// 似乎跳转下一个失效了」。两种失效长得不一样,成因也不同:
//
//   · ①② 裁切**不改变布局几何** —— 被裁掉那一截的 rect 照旧是有效的、常常正好落在滚动
//     容器的视口范围里 ⇒ `pointVisible` 判成"已经在眼前" ⇒ 一格都不滚。**看起来像坏了。**
//   · ③ 未展开的 `<details>` 里,Range 的 rect 是 **0×0** ⇒ `pointVisible` 判假 ⇒ 走居中,
//     而居中拿 `box.top = 0`(视口顶)去算 ⇒ **把人滚到一个和命中无关的地方**。比不动更糟。
//
// ── 分档,不硬统一 ──────────────────────────────────────────────────────────
// 三种形态"能不能就地展开"是真的不一样,一视同仁只会让某一档变差:
//
//   ③ `<details>` → **自动展开**。这就是浏览器 ⌘F 的现代行为(Chrome 对 details /
//      hidden=until-found 就是这么做的):幂等、可逆、没有模态,零风险。
//   ①② 裁切 → **不自动展开**。①的「展开全部」打开的是 Monaco 详情**弹窗**,而 ⌘F 的用法是
//      连按 ⏎ 一个个走命中 —— 中途弹一个模态窗口是不能接受的(用户 2026-09-04 拍板:
//      「跳到卡片、不弹窗」)。改成把落点退到**那张卡本身**,并把"它在折叠里"这件事说出来。
//
// ⚠️⚠️ **退到卡片之后常常还是不滚,那是对的,不是没修好。** 最常见的场景恰恰是"卡片整个
//   就在眼前、命中在它被裁掉的下半截" —— 那时没有任何地方可滚。所以这一档的反馈**只能**
//   来自别处:查找栏上那句「在折叠里」,以及给那张卡打的 `data-find-folded`。
//   删掉其中任何一个,这一档就退回"看起来完全没动"。
//
// ── 为什么单独成文件 ────────────────────────────────────────────────────────
// 今天只有 ⌘F 调它,但这是**三个查找入口共有的洞**:⌃S(isearch)跳进折叠内容、swoop 选中
// 一条工具输出,现在同样看不见。放在这儿是为了那两条接过来只要一行,而不是各抄一份判据 ——
// 「一个词的定义在渲染层只有一处」那条纪律(emacs/word.ts 的 wordEdge)同理。

/** 这个节点所在的元素(文本节点给它的父元素)。 */
function elementOf(node: Node | null): HTMLElement | null {
  if (!node) return null
  return (node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement)) ?? null
}

/**
 * 这个元素会把超出去的内容**裁掉**吗(而不是让它滚)。
 *
 * `hidden` 与 `clip` 都算;`auto` / `scroll` **不算** —— 那种是能滚过去的,滚过去就看得见,
 * 不属于"折叠"。`visible` 自然也不算。
 *
 * ⚠️ 两个轴都要看:`.toolbody__clip` 裁的是纵向,而代码块那类横向裁切以后也会有。
 */
function clipsOverflow(el: Element): boolean {
  const s = getComputedStyle(el)
  const hides = (v: string): boolean => v === 'hidden' || v === 'clip'
  return hides(s.overflowY) || hides(s.overflowX)
}

/**
 * 两个矩形有没有**真的**交叠。
 *
 * 四个都是严格不等号 ⇒ **只挨着边不算**:命中那一行的 bottom 正好等于裁切容器的 top 时,
 * 交出来是一条零高的线,一个像素都看不见 —— 那正是"刚好被裁掉的第一行",该判成折叠。
 */
function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.bottom > b.top && a.top < b.bottom && a.right > b.left && a.left < b.right
}

/**
 * 把落点从**收着的 `<details>`** 里翻出来。返回有没有真的动手。
 *
 * 从 `node` 一路往上找到 `scope`,沿途每一个没 open 的 `<details>` 都打开 —— 嵌套的思考块
 * 里再套一个折叠块时,只开最外面那个仍然看不见。
 *
 * ⚠️ **必须在量 rect 之前叫**:未展开的 `<details>` 里 Range 的 rect 是 0×0,拿它去判
 *    "在不在视野里"、去算居中,都会得到一个和命中无关的答案(见文件头)。
 *    `open = true` 之后下一次 `getBoundingClientRect()` 会强制同步布局,量到的就是新位置。
 */
export function openDetailsAt(node: Node | null, scope: Element): boolean {
  let opened = false
  for (let el = elementOf(node); el && el !== scope; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement && !el.open) {
      el.open = true
      opened = true
    }
  }
  return opened
}

/**
 * 这个位置被哪个祖先**裁掉了** —— 没有就 null(= 真看得见,照常滚过去)。
 *
 * 返回的是**最内层**那个真的挡住它的容器:那是离命中最近、也是人该被带到的那张卡
 * (`.toolbody__clip` 而不是整条时间线)。
 *
 * 判据是**矩形求交**,不是 `scrollHeight > clientHeight`:后者只回答"这个容器裁了东西",
 * 回答不了"裁掉的是不是**这一个命中**" —— 一张卡里前三行看得见、第四行被裁掉时,拿它判
 * 会把前三行的命中也当成折叠的,那是反过来的假话。
 *
 * @param box 命中那一段的矩形(视口坐标)。0×0 的传进来一律判成被裁 —— 那是"没参与布局"。
 */
export function clipperOf(node: Node | null, scope: Element, box: DOMRect): HTMLElement | null {
  const gone = box.width === 0 && box.height === 0
  for (let el = elementOf(node); el && el !== scope; el = el.parentElement) {
    if (!clipsOverflow(el)) continue
    if (gone || !overlaps(box, el.getBoundingClientRect())) return el
  }
  return null
}

/**
 * 从裁切容器退到**那张卡** —— 描边该框住的东西,以及该滚进视野的东西。
 *
 * 往上一层,就一层。这不是拍脑袋的:「展开全部」/「显示更多」那颗按钮**必然**是裁切容器的
 * **兄弟**而不是孩子 —— 放进去它自己就先被裁掉了。所以"裁切容器 + 那颗按钮"这张完整的卡,
 * 恰好就是裁切容器的父元素(实测:`.toolbody__clip` → `.toolbody.is-clipped`,
 * `.msg__clip` → `.msg.msg--user.chat__row.msg--user--clipped`,两处的孩子都正好是这两件)。
 *
 * ⚠️ 用户 2026-09-04 报的:「高亮框没有包含"展开更多"部分」。框在裁切容器上时,那圈边正好
 *    切在按钮上沿 —— 读起来像"这张卡画坏了",而不是"命中在这张卡里"。同一类账 2026-08-11
 *    记过一次(消息光标的一格取**最外层盒子**,挂在 `.msg` 上只框得住正文那一层)。
 *
 * 找不到可退的父元素(裁切容器直接挂在 scope 下)就退回它自己 —— 宁可框小一点,
 * 也不要把整块对话记录框起来。
 */
export function foldCardOf(clipper: HTMLElement, scope: Element): HTMLElement {
  const p = clipper.parentElement
  return p && p !== scope && scope.contains(p) ? p : clipper
}
