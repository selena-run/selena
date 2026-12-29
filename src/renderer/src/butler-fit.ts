/**
 * 秘书抽屉「今天」节的**行数按剩余空间定**(2026-08-14 用户看图提的:面板才长到 60%,
 * 下面一大片空着,「今天」却硬裁在 5 行说「还有 8 件」)。
 *
 * 判据是**整卡**的账,不是这一节自己的账:面板高度 = 内容自然高、封顶 `--butler-h`
 * (见 styles.css `.butler-drawer`)。所以"还能不能再多显示一行"这件事,取决于**别的节**
 * (需要你关注 / 待裁决 / 等你发的回复 / 她想记住的)加上对话抽屉一共吃掉了多少 ——
 * 待裁决多了,今天就该自动收回去。这正是用户要的「各部分是否折叠,根据面板整体内容而定」。
 *
 * ## 为什么是一条**自洽方程**而不是"试着加一行看看溢没溢出"
 *
 * 后者会**振荡**:加一行 → 溢出 → 减一行 → 不溢出 → 再加…… 每一帧都在翻。
 * 这里避开的办法是把量分成两半:
 *
 *     natural(n) = other + n × rowH        // other 与 n 无关
 *
 * `other` = 面板里**除了这些行以外**的一切(卡头、徽章行、其余各节、对话 bar、各种 padding
 * 与 gap)。它由"当前这一帧量到的自然高度"倒推出来:`other = natural - shown × rowH`。
 * 于是解只有一个:`n* = floor((avail - other) / rowH)`,而且**代回去仍然成立** ——
 * 下一帧按 n* 渲染,量到的 natural 变了,倒推出来的 other 却一模一样,算出的还是 n*。
 * 不动 ⇒ 不 setState ⇒ 循环自己停住。
 *
 * ⚠️ 这条自洽性有个前提:**「还有 N 件」那句提示不能计入 `other` 又随 n 显隐** ——
 *    它一显一隐就是 ~17px 的跳变,other 不再是常量,方程立刻开始左右横跳。所以那句话挪到了
 *    节头右侧(和「看全部 →」同一行,节头恒在),见 settings.tsx。
 */

export type FitInput = {
  /** 面板高度上限(px)。取 `.butler-drawer` 的 computed `max-height` —— 那是 CSS 里 `--butler-h`
   *  求值后的结果,不受正在跑的高度动画影响。 */
  avail: number
  /** 面板当前这一帧的**自然**高度(px):卡的布局高 + 看板区被裁掉的那一截(scrollHeight - clientHeight)。
   *  顶到上限之前后一项是 0;顶到之后卡的高被夹住,超出的量全在后一项里。 */
  natural: number
  /** 这一帧实际渲染了几行(倒推 `other` 用的,不是"想显示几行")。 */
  shown: number
  /** 一行占多高(px),含行间距。 */
  rowH: number
  /** 一共有几件。 */
  total: number
  /** 保底行数 —— 空间实在不够时也要露这么多(那时看板区自己滚)。 */
  min: number
}

/**
 * 算「今天」节这一帧该显示几行。
 *
 * 量不出来(还没渲染、行高是 0、上限读成 NaN)时一律退回 `min` —— 那是改动之前的老行为,
 * 宁可少显示几行,也不能因为一个 NaN 把面板撑爆。
 */
export function fitRows({ avail, natural, shown, rowH, total, min }: FitInput): number {
  if (!Number.isFinite(avail) || !Number.isFinite(natural) || avail <= 0 || rowH <= 0) return Math.min(min, total)
  const other = natural - shown * rowH
  // 严格 floor,**不放任何富余量**:多放 1px 就等于允许"差一点点也算装得下",而那一点点会让
  // 面板顶到上限、看板区改走内部滚动 —— 那正是这次要消灭的东西。
  const fits = Math.floor((avail - other) / rowH)
  return Math.max(Math.min(min, total), Math.min(total, fits))
}
