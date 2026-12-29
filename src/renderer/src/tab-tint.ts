/**
 * 会话标签的「色签」:0..TAB_TINTS-1 的一个整数,存在 `Tab.tint` 上、随存档落盘,渲染成 `.tab` 的
 * `data-tint`。只有认这个属性的皮会上色(目前只有手账皮的索引贴,见手账皮插件的 CSS「④ 标签
 * 索引贴」);别的皮不认。
 *
 * 规则(用户 2026-12-11 定):
 * - **建好就有颜色**:新标签一进 `tabs[]` 就分一个,「新对话」也不例外。
 * - **分好就固定**:改名、拖动重排、重启都不变 —— 颜色是这张标签的,不是标题的、也不是位置的。
 * - **同项目内去重**:在同项目已经开着的标签里挑用得最少的那一色;并列时避开紧挨着它的左邻
 *   (新标签总是追加在末尾,左邻就是同项目的上一张),再按固定顺序取第一个。于是同项目 ≤5 张时
 *   一定互不相同;第 6 张起才会重复,而且不会和左邻撞。
 * - 从历史「继续」开出来的是一张新标签,按新标签重新分 —— 不沿用原来那张的颜色。
 *
 * 不在 `emptyTab` 里分:那一刻还不知道同项目有谁,有的路径(继续/分叉)甚至是建出来之后才改
 * `projectId` 的。所以统一在"把标签放进数组"那一步过一遍 `fillTints`,它只补缺席/越界的,已有的一个
 * 不碰 —— 新建、手机存根认领、开窗读回、老存档迁移(没有这个字段的)走的都是这一个函数。
 */
export const TAB_TINTS = 5

const valid = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < TAB_TINTS

/** `used`:同项目其他标签已占的色;`left`:紧挨着的左邻那张的色(没有就不传)。 */
export function pickTint(used: readonly number[], left?: number): number {
  const count = new Array<number>(TAB_TINTS).fill(0)
  for (const u of used) if (valid(u)) count[u]++
  const min = Math.min(...count)
  const ties = count.flatMap((c, i) => (c === min ? [i] : []))
  const pick = ties.length > 1 ? ties.filter((i) => i !== left) : ties
  return pick[0]
}

interface Tintable {
  projectId: string
  tint?: number
}

/** 给缺色签(或越界)的标签按数组顺序补上;一个都不用补就原样返回同一个数组(别白触发一轮渲染)。 */
export function fillTints<T extends Tintable>(tabs: readonly T[]): T[] {
  let out: T[] | null = null
  for (let i = 0; i < tabs.length; i++) {
    const arr: readonly T[] = out ?? tabs
    const t = arr[i]
    if (valid(t.tint)) continue
    const used: number[] = []
    let left: number | undefined
    for (let j = 0; j < arr.length; j++) {
      const x = arr[j]
      if (j === i || x.projectId !== t.projectId || !valid(x.tint)) continue
      used.push(x.tint)
      if (j < i) left = x.tint
    }
    out ??= [...tabs]
    out[i] = { ...t, tint: pickTint(used, left) }
  }
  return out ?? (tabs as T[])
}
