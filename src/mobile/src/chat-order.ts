// 会话列表上"哪些会话归一张卡、哪个项目排前面"这一件事。
//
// 单独拎出来,是因为它有两样在 `innerHTML` 里看不见的东西:一份**记忆**(上一次的先后)和
// 一条反直觉的规矩(**差得不够多就别动**)。混在渲染里的话,这两样只能靠盯着屏幕看会不会
// 抖来验 —— 而"抖"恰恰是那种看十遍都没赶上、上线才被人截到的毛病。

/**
 * 项目之间的先后**差得不够这么多就不动**(5 分钟)。
 *
 * 为什么要这道闸:两个项目并着干活时,每聊一句它俩的"最新时间"就互相反超一次,而列表
 * 每隔几秒重画一遍 —— 于是整块卡片在屏幕上来回跳,人正读着的那一行会突然换地方。
 * 2026-08-13 用户给的规矩,原话:"项目最新会话时间差在 5 分钟以上时才触发调整顺序
 * (比如项目 A 最新会话是 1 分钟前的,B 是 4 分钟前的,此时 B 在 A 前,由于差不到 5 分钟,
 * 所以保持项目顺序不动)"。
 */
export const ORDER_HYSTERESIS_MS = 5 * 60_000

export interface ProjectGroup<T> {
  id: string
  name: string
  /** 这个项目里**最近动过**的那一段是什么时候(epoch ms);一段都没有时是 0。 */
  latest: number
  items: T[]
}

/** 分组只认这三样 —— 打开着的那些(Summary)和历史那些(Hist)都有,所以两节共用同一套。 */
interface Row {
  projectId: string
  projectName: string
  at: number
}

/**
 * 按项目聚成组。
 *
 * ⚠️ 聚的是**同一个 projectId 的全部**,不是"挨着的那几条"。原来那版按相邻合并,而列表是
 *    按时间混排的 —— 于是同一个项目会在屏幕上摊成好几张卡(2026-08-13 用户截图:「日常
 *    工作台」出现了两次,中间隔着 FuncTree)。
 *
 * 组内**保持传进来的先后**(电脑那头已经按时间排好了,这一层不该再排一遍);组之间的先后
 * 是"第一次出现"的先后,真正的排序交给 `orderProjects` —— 它需要记忆,而这个函数不该有。
 *
 * `at` 认 0 = 不知道(同 Summary.at 的约定),那种只会把 `latest` 压不下去,不会拉高它。
 */
export function groupByProject<T extends Row>(rows: readonly T[]): Array<ProjectGroup<T>> {
  const byId = new Map<string, ProjectGroup<T>>()
  for (const r of rows) {
    const g = byId.get(r.projectId)
    if (g) {
      g.items.push(r)
      if (r.at > g.latest) g.latest = r.at
    } else {
      byId.set(r.projectId, { id: r.projectId, name: r.projectName, latest: r.at, items: [r] })
    }
  }
  return [...byId.values()]
}

/**
 * 项目的先后:各自**最新那一段**的时间,新的在前 —— 但**差得不够多就不动**(见
 * `ORDER_HYSTERESIS_MS`)。
 *
 * `prev` 是上一次的先后,也就是此刻屏幕上的样子。算法就三步:
 *  1. 以 `prev` 为底稿(这次不在场的项目直接丢掉 —— 它们的位置没有意义了);
 *  2. 这次**新出现**的项目按时间插进去,**不迟滞**:它上一次根本不在屏幕上,谈不上"跳" ——
 *     而一段刚开的新对话必须当场出现在它该在的位置,不能卡在最后一张卡下面;
 *  3. 相邻两个里,后面那个比前面新到**够一个闸门**时才换位,反复直到不再有可换的。
 *
 * ⚠️ 第 3 步是**冒泡而不是 `sort`**:这条"差得不够就相等"的比较**没有传递性**
 *    (A 比 B 新 3 分钟、B 比 C 新 3 分钟、A 比 C 新 6 分钟 —— 前两对"相等"、第三对不等),
 *    而 `Array.sort` 对这种比较器的结果是没有定义的(引擎换个实现就换个答案)。冒泡一定
 *    收敛:每换一次就少一对"差够了却排反了"的,而这种对子数量有限、换位又不会造出新的。
 *
 * ⚠️ **代价如实记:闸门是按相邻两个算的,不是任意两个。** 上面那个 A/B/C 就是个例子 ——
 *    屏幕上是 C、B、A,首尾差了 6 分钟(够一个闸门),但 A 想挪到 C 前面就得先越过 B,
 *    而它和 B 差不到闸门。这时**整列不动**。
 *    这不是没想到,是那三条要求本身凑不齐:「A 排 C 前」+「B 保持在 A 前」+「C 保持在 B 前」
 *    是个环,必须破一条。破"别动"那条就等于让屏幕跳 —— 而防跳正是这道闸门存在的理由,
 *    所以宁可让先后**滞后一点**,也不在人眼皮底下重排。
 */
export function orderProjects(groups: ReadonlyArray<{ id: string; latest: number }>, prev: readonly string[]): string[] {
  const latest = new Map(groups.map((g) => [g.id, g.latest]))
  const at = (id: string): number => latest.get(id) ?? 0

  const order = prev.filter((id) => latest.has(id))
  for (const g of groups) {
    if (order.includes(g.id)) continue
    const i = order.findIndex((id) => at(id) < g.latest)
    if (i < 0) order.push(g.id)
    else order.splice(i, 0, g.id)
  }

  for (let pass = 0; pass < order.length; pass++) {
    let moved = false
    for (let i = 0; i + 1 < order.length; i++) {
      if (at(order[i + 1]!) - at(order[i]!) >= ORDER_HYSTERESIS_MS) {
        const tmp = order[i]!
        order[i] = order[i + 1]!
        order[i + 1] = tmp
        moved = true
      }
    }
    if (!moved) break
  }
  return order
}

/**
 * 按给定的先后把组排好。
 *
 * 顺序里没有的排在最后并保持原有先后 —— 只可能发生在"先渲染、后拿到顺序"那一瞬,
 * 而那时**摆出来**比空着强(排序错一次没人会注意,列表少一张卡人会以为对话丢了)。
 */
export function sortGroups<T>(groups: ReadonlyArray<ProjectGroup<T>>, order: readonly string[]): Array<ProjectGroup<T>> {
  const rank = new Map(order.map((id, i) => [id, i]))
  return [...groups].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
}
