// 排期看板上跨天那件事的几段卡之间的连接线(用户 2026-11-09:「横线、竖线和圆角连接线构成,参考 elk 的
// 算法逻辑,颜色与卡片项目颜色一致」)。
//
// 这里只有纯几何:输入每一跳两端在 `.tp-days` 内容坐标里的位置,输出 SVG path。量 DOM 的那一半在
// task-board.tsx 的 SpanLinks 里。
//
// ── 走线规则(ELK layered 的正交走线 —— OrthogonalRoutingGenerator 那一套的缩小版) ─────────────
//  · 从前一段的右沿出、进后一段的左沿,两端都是水平进出(ELK 的东 / 西端口)。
//  · 同高 → 一条横线;不同高 → 横 · 竖 · 横,两个拐角是圆角。
//  · 竖段只走在两列之间那条缝里。同一条缝里有好几根要拐弯的,**每根一条独立竖道**(ELK 的 slot
//    分配),按「不交叉」排先后:
//      往下拐的,起点越靠上竖道越靠右 —— 反过来的话,后一根的出线会横穿前一根的竖段;
//      往上拐的镜像过来:起点越靠下越靠右。
//    上下两组之间没法一般地保证不交叉(ELK 也是在这里做最小化而不是消除),往下那组放右边、往上
//    那组放左边。
//  · 竖道在缝里均分;圆角半径夹在「半个高差」和「离缝两边的距离」之内,缝窄 / 高差小的时候自动收小,
//    不会拐出缝去。
//  · 两端各一颗端点(用户 2026-11-10「连接线增加端点」)。圆心离卡沿一个半径、整颗落在缝里 ——
//    线层在卡片底下,圆心压在卡沿上的话会被卡片吃掉一半;提到卡片上层又跟不上卡片悬停浮起的那一下。

export interface LinkHop {
  /** 跨天那件事的 id —— 同色、同悬停高亮用。 */
  id: string
  /** 第几跳(0 = 第 1 段 → 第 2 段)。 */
  k: number
  color: string
  /** 出点:前一段卡的右沿。 */
  x1: number
  y1: number
  /** 进点:后一段卡的左沿。 */
  x2: number
  y2: number
}

export interface LinkPath {
  id: string
  k: number
  color: string
  d: string
  /** 两颗端点的圆心:出点那颗、进点那颗。 */
  ends: [[number, number], [number, number]]
}

/** 端点半径。缝是 20px,两颗各占 2×DOT,中间还剩 10px 给线。 */
export const DOT = 2.5

/** 比这还小的高差当作同高(亚像素抖动不该拐两个弯)。 */
const FLAT = 1.5
const R = 6

const n1 = (v: number): string => String(Math.round(v * 10) / 10)
const r1 = (v: number): number => Math.round(v * 10) / 10

function linkOf(h: LinkHop, d: string): LinkPath {
  return { id: h.id, k: h.k, color: h.color, d, ends: [[r1(h.x1 + DOT), r1(h.y1)], [r1(h.x2 - DOT), r1(h.y2)]] }
}

/** 一根线的 path。`x` = 竖道的横坐标;同高时忽略。 */
export function hopPath(h: Pick<LinkHop, 'x1' | 'y1' | 'x2' | 'y2'>, x: number): string {
  const { x1, y1, x2, y2 } = h
  const dy = y2 - y1
  if (Math.abs(dy) < FLAT) return `M${n1(x1)} ${n1(y1)}H${n1(x2)}`
  const s = dy > 0 ? 1 : -1
  const r = Math.max(0, Math.min(R, Math.abs(dy) / 2, x - x1, x2 - x))
  // 先横着走到竖道、转弯、竖着走、再转弯横着进。y 朝下的坐标系里:往右走再往下拐是顺时针(sweep=1),
  // 往下走再往右拐是逆时针(sweep=0);往上的两个弯正好反过来。
  const a = s > 0 ? 1 : 0
  const b = s > 0 ? 0 : 1
  return (
    `M${n1(x1)} ${n1(y1)}H${n1(x - r)}` +
    `A${n1(r)} ${n1(r)} 0 0 ${a} ${n1(x)} ${n1(y1 + s * r)}` +
    `V${n1(y2 - s * r)}` +
    `A${n1(r)} ${n1(r)} 0 0 ${b} ${n1(x + r)} ${n1(y2)}` +
    `H${n1(x2)}`
  )
}

/**
 * 给一批跳排竖道、出 path。缝按出点的横坐标(四舍五入)分组 —— 同一列出来的都在同一条缝里。
 * 进点在出点左边的(两周看板上周五 → 下周一,换了一行)不画:那条线得横穿整块看板,卡上的
 * `→ 周一` 已经说清楚了。
 */
export function routeLinks(hops: readonly LinkHop[]): LinkPath[] {
  const out: LinkPath[] = []
  const gaps = new Map<number, LinkHop[]>()
  for (const h of hops) {
    if (h.x2 <= h.x1) continue
    if (Math.abs(h.y2 - h.y1) < FLAT) {
      out.push(linkOf(h, hopPath(h, h.x1)))
      continue
    }
    const key = Math.round(h.x1)
    const g = gaps.get(key)
    if (g) g.push(h)
    else gaps.set(key, [h])
  }
  for (const g of gaps.values()) {
    // 从左到右:往上那组(起点越靠上越靠左),再往下那组(起点越靠下越靠左)。
    const ups = g.filter((h) => h.y2 < h.y1).sort((a, b) => a.y1 - b.y1 || a.id.localeCompare(b.id))
    const downs = g.filter((h) => h.y2 > h.y1).sort((a, b) => b.y1 - a.y1 || a.id.localeCompare(b.id))
    const order = [...ups, ...downs]
    order.forEach((h, i) => {
      const x = h.x1 + ((h.x2 - h.x1) * (i + 1)) / (order.length + 1)
      out.push(linkOf(h, hopPath(h, x)))
    })
  }
  return out.sort((a, b) => a.id.localeCompare(b.id) || a.k - b.k)
}
