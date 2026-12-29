// 把 ELK 给 flowchart 连线留下的**小台阶**抹平。纯字符串 → 字符串,不碰 DOM,两端共用。
//
// ── 病症 ────────────────────────────────────────────────────────────────────────
// 用户 2026-09-10 报的:菱形出来的「是」那条线,刚离开节点二十来像素就地拐了个十来像素的
// 台阶再走直线,像"绕了个弯"。还原出来的折线是
//
//     (333,125) →24→ (356,132) →20→ (376,132) →11→ (376,143) →290→ (665,143) → …
//                                    └── 这两段就是那个弯 ──┘
//
// ── 病根 ────────────────────────────────────────────────────────────────────────
// ELK 默认**一条边在节点上分一个自己的 port**,port 的位置是按这条边上边的条数均分出来的;
// 而这条边真正要走的那条**车道**(跨层时那个 dummy 节点的位置)是布局另算的。两个数差多少,
// 正交路由就在出节点后就地拐一个多大的台阶补上。差 11px 就是 11px 的台阶。
//
// ── 为什么不在布局层治 ──────────────────────────────────────────────────────────
// mermaid 只把 ELK 的六个开关透出来(mergeEdges / nodePlacementStrategy / …)。
// 全扫过一遍(e2e/labs/_mermaid-route-bench.mjs):
//  · `nodePlacementStrategy` 那一排治不了(39 处 → 37)—— 它管节点摆哪儿,台阶是 port 摆哪儿;
//  · `mergeEdges: true` 能治(39 → 3),但它是"一个节点只留一个接点",**代价是同源/同宿的边
//    共用一段主干**。给它看过之后否掉了:A→B 和 B→A 会叠成一根竖干,方向读不出来,而且整张
//    图明显变挤。**布局本身是好的,不该为一个十来像素的瑕疵动它。**
//
// ── 所以在画完之后动几何 ────────────────────────────────────────────────────────
// 台阶分两种,各治各的,但**共用同一条安全性质**:改出来的线一定落在原折线那几段张成的
// **矩形里面**。原来的线走的是这个矩形的两条边,矩形里侧本来就是空的 —— 所以新线
// **不可能撞上原本没撞的东西**。这条性质是这整个做法敢上的唯一理由。
//
//  ① 短—短(`dropJogs`):**把 L 形拐角换成它的弦**,直接删掉那个拐点。
//     只在两边都短的拐角上做(阈值 `JOG`):那才是"台阶";一边长一边短是正常的进出线,
//     两边都长是真正的绕行,都不动。
//
//  ② 长—短—长(`smoothRamp`):删不得 —— 拐点一删,那条几百像素的直线整根就歪了。
//     加大圆角也没用:mermaid 的切角是 `min(r/sin(θ/2), len1/2, len2/2)`,被短段的一半
//     (11/2 = 5.5px)卡死,半径写多大都一样。改成**把台阶摊成斜坡**:两个拐点各沿自己
//     那条长边往外挪 `RAMP`,直角台阶就变成一段 2·RAMP 宽的缓坡。
//
// 语料实测(e2e/labs/_mermaid-route-bench.mjs,34 张图 231 条边):
// 小弯 39 → ①之后 17 → ①②之后 1;标签压节点 0、陌生边重叠 0、总面积 61.4Mpx 三项全程不变
// —— 即**布局一个字没动**。

/** 一个拐点。 */
export type Pt = [number, number]

/**
 * 「短」的判据(px)。两条邻边都短于它的拐角才算台阶。
 *
 * 26 是量出来的:实测的台阶在 8~20px 之间,而语料里正常的进出引线是 36~46px、换车道的竖段
 * 29~45px。26 落在这两堆中间的空档里,上下各有 6px 余量。
 */
export const JOG = 26

const dist = (a: Pt, b: Pt): number => Math.hypot(b[0] - a[0], b[1] - a[1])

/**
 * 反复删掉「两条邻边都短于 `k`」的拐点,每轮先删最"扁"的那个(两边中较长的那条最短)。
 *
 * **首尾两点永不动** —— 它们是连线贴着节点的落点和箭头尖,动了就会脱开节点 / 箭头改朝向。
 *
 * 为什么是迭代而不是扫一遍:删掉一个拐点之后,它两边的段合成了一条更长的弦,原本"一边长
 * 一边短"的邻居可能因此变成"两边都短"(用户那张图正是如此:先删 (376,132),(356,132) 的
 * 两条邻边才双双落到 24/23,第二轮才轮到它)。扫一遍只能治一半。
 */
export function dropJogs(pts: readonly Pt[], k = JOG): Pt[] {
  const out = pts.slice()
  for (;;) {
    let best = -1
    let bestLen = Infinity
    for (let i = 1; i < out.length - 1; i++) {
      const worse = Math.max(dist(out[i - 1], out[i]), dist(out[i], out[i + 1]))
      if (worse < k && worse < bestLen) {
        best = i
        bestLen = worse
      }
    }
    if (best < 0) return out
    out.splice(best, 1)
  }
}

/**
 * 斜坡的宽度(px,单边)。台阶两侧各往外挪这么多。
 *
 * 12 是量出来的:再小(6)坡太陡,和原来的台阶几乎一样;再大(20)坡会伸进相邻拐角的地盘,
 * 被 `inLen/2` 的夹子截住反而不稳定。12 在语料里让所有「长—短—长」都落到 26px 判据之外,
 * 同时最短的那条长边(29px)也还有 2.5px 余量。
 */
export const RAMP = 12

/**
 * 把「长—短—长」的换道台阶摊成斜坡。**首尾两点永不动**(理由同 `dropJogs`)。
 *
 * 拐点 B、C 之间那段短于 `k` 就是台阶,把
 *   B 沿 BA 方向退 `d1`、C 沿 CD 方向进 `d2`(`d1/d2` 各不许超过所在长边的一半,
 *   免得把相邻的拐角也搅了)。
 *
 * 安全性:B′ 落在线段 AB 上、C′ 落在线段 CD 上,新的斜边 B′C′ 落在 B′→B→C→C′ 这段原折线
 * 张成的矩形里 —— 和 `dropJogs` 是同一条性质。
 *
 * 只处理**两条外侧边都不短**的情况:有一条也短,那是 `dropJogs` 的活,不该走到这儿
 * (`deJogPath` 里 `dropJogs` 先跑,跑完剩下的必然满足这个前提)。
 */
export function smoothRamp(pts: readonly Pt[], ramp = RAMP, k = JOG): Pt[] {
  if (ramp <= 0 || pts.length < 4) return pts.slice()
  const out: Pt[] = pts.map((p) => [p[0], p[1]])
  for (let i = 1; i + 2 < out.length; i++) {
    const a = out[i - 1]
    const b = out[i]
    const c = out[i + 1]
    const e = out[i + 2]
    if (dist(b, c) >= k) continue // 中间那段不短,不是台阶
    const inLen = dist(a, b)
    const outLen = dist(c, e)
    if (inLen < k || outLen < k) continue
    const d1 = Math.min(ramp, inLen / 2)
    const d2 = Math.min(ramp, outLen / 2)
    out[i] = [b[0] - ((b[0] - a[0]) / inLen) * d1, b[1] - ((b[1] - a[1]) / inLen) * d1]
    out[i + 1] = [c[0] + ((e[0] - c[0]) / outLen) * d2, c[1] + ((e[1] - c[1]) / outLen) * d2]
    i++ // B/C 这一对处理完了,跳过 C
  }
  return out
}

/**
 * 折线 → `d`。**逐字照抄 mermaid 自己的 `generateRoundedPath(points, 5)`**
 * (node_modules/mermaid/dist/chunks/mermaid.core/chunk-OSK3NFVY.mjs)。
 *
 * ⚠️ 这里必须是"照抄"而不是"另写一个好看的":同一张图里只有**被我们改过**的那几条边会走
 *   这个函数,其余的还是 mermaid 画的。圆角半径、切角长度、共线时不加 Q —— 有一处不一样,
 *   那几条边就会和邻居长得不一样,比原来那个台阶还显眼。
 *   `applyMarkerOffsetsToPoints` 不用管:我们解析的 `d` 已经是它处理过之后的了。
 */
export function roundedPath(pts: readonly Pt[], radius = 5): string {
  if (pts.length < 2) return ''
  const eps = 1e-5
  let d = ''
  for (let i = 0; i < pts.length; i++) {
    const [cx, cy] = pts[i]
    if (i === 0) {
      d += `M${cx},${cy}`
      continue
    }
    if (i === pts.length - 1) {
      d += `L${cx},${cy}`
      continue
    }
    const [px, py] = pts[i - 1]
    const [nx, ny] = pts[i + 1]
    const dx1 = cx - px
    const dy1 = cy - py
    const dx2 = nx - cx
    const dy2 = ny - cy
    const len1 = Math.hypot(dx1, dy1)
    const len2 = Math.hypot(dx2, dy2)
    if (len1 < eps || len2 < eps) {
      d += `L${cx},${cy}`
      continue
    }
    const ux1 = dx1 / len1
    const uy1 = dy1 / len1
    const ux2 = dx2 / len2
    const uy2 = dy2 / len2
    const angle = Math.acos(Math.max(-1, Math.min(1, ux1 * ux2 + uy1 * uy2)))
    if (angle < eps || Math.abs(Math.PI - angle) < eps) {
      d += `L${cx},${cy}`
      continue
    }
    const cut = Math.min(radius / Math.sin(angle / 2), len1 / 2, len2 / 2)
    d += `L${cx - ux1 * cut},${cy - uy1 * cut}`
    d += `Q${cx},${cy} ${cx + ux2 * cut},${cy + uy2 * cut}`
  }
  return d
}

/**
 * `d` → 折线。**看不懂就返回 null**,调用方原样放过。
 *
 * 只认 `M`/`L`/`Q` 这三种命令(`generateRoundedPath` 只会吐这三种)。dagre 那条路画的是三次
 * 贝塞尔(`C`),会在这儿被挡下来 —— 这正是我们要的:台阶是 ELK 的毛病,dagre 一处都没有
 * (语料实测 0/235),没有理由去改它的曲线。
 *
 * `Q cx,cy x,y` 的**控制点就是磨圆之前的那个拐点**,而 `x,y` 只是圆角的出口(落在下一段上)。
 * 所以取:`M` 的点 + 每个 `Q` 的控制点 + 最后一个点。中间那些 `L` 要么是圆角的入口(落在上
 * 一段上),要么是共线点 —— 两种都不是拐点,丢掉不改变形状。
 */
export function pathToPoints(d: string): Pt[] | null {
  const tokens = d.match(/[A-Za-z][^A-Za-z]*/g)
  if (!tokens || tokens.length < 2) return null
  const pts: Pt[] = []
  for (let i = 0; i < tokens.length; i++) {
    const cmd = tokens[i][0]
    const nums = tokens[i]
      .slice(1)
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (nums.some((n) => !Number.isFinite(n))) return null
    if (cmd === 'M' || cmd === 'L') {
      if (nums.length !== 2) return null
      // 中间的 L 是圆角入口或共线点,只有最后一个 L 是真终点。没有 Q 的路径(直线段)
      // 每个 L 都得留。
      if (cmd === 'M' || i === tokens.length - 1 || !d.includes('Q')) pts.push([nums[0], nums[1]])
    } else if (cmd === 'Q') {
      if (nums.length !== 4) return null
      pts.push([nums[0], nums[1]])
    } else return null
  }
  if (pts.length < 2) return null
  return pts
}

/**
 * 一条边的 `d` → 抹平之后的 `d`。看不懂 / 没台阶可抹,原样返回(**同一个字符串**,
 * 让调用方能靠 `===` 判断"这条没动过"、连 `d=` 属性都不用重写)。
 *
 * 顺序有讲究:先 `dropJogs` 把「短—短」删干净,剩下的「长—短—长」才交给 `smoothRamp`。
 * 反过来的话,斜坡会先把短段变成两条斜的中长段,`dropJogs` 就认不出它了。
 */
export function deJogPath(d: string, k = JOG, ramp = RAMP): string {
  const pts = pathToPoints(d)
  if (!pts || pts.length < 3) return d
  const kept = smoothRamp(dropJogs(pts, k), ramp, k)
  if (kept.length === pts.length && kept.every((p, i) => p[0] === pts[i][0] && p[1] === pts[i][1])) return d
  return roundedPath(kept)
}

/** flowchart 的连线,`class` 里有它。节点边框、箭头 marker 都没有,不会误伤。 */
const LINK = 'flowchart-link'

/**
 * 一整张 SVG → 抹平连线台阶之后的 SVG。**永不抛**:哪一条看不懂就放过哪一条。
 *
 * ⚠️ 只改 `d`,**不改 `data-points`**。那个 base64 是 mermaid 记的**布局器原始输出**,
 *   留着它,右键检查还能看到 ELK 本来想怎么走 —— 我们只是改了画法,不是改了布局。
 */
export function deJogSvg(svg: string, k = JOG, ramp = RAMP): string {
  return svg.replace(/<path\b[^>]*>/g, (tag) => {
    if (!tag.includes(LINK)) return tag
    return tag.replace(/\sd="([^"]*)"/, (whole, d: string) => {
      const next = deJogPath(d, k, ramp)
      return next === d ? whole : ` d="${next}"`
    })
  })
}
