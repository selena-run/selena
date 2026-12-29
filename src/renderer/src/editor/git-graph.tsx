// Commit-graph layout + rendering — extracted from editor/index.tsx as part of the pure
// code split. Leaf module: depends only on react + shared git types.
import { memo, type ReactNode } from 'react'
import type { GitLogCommit } from '../../../shared/git'

// ── Commit graph layout ───────────────────────────────────────────────────────
//
// Standard lane algorithm over a newest-first commit list: each lane "expects" the
// next hash it will meet going down. A commit takes the first lane expecting it
// (other matching lanes merge into its dot), a tip opens a new lane, the first
// parent continues the commit's lane, extra parents branch out (or join a lane
// that already expects them). Freed lanes are reused, so width stays compact.

interface GraphLanePt {
  lane: number
  color: number
}
interface GraphRow {
  commit: GitLogCommit
  lane: number
  color: number
  /** Lines entering the dot from the row's top edge (children ending here). */
  tops: GraphLanePt[]
  /** Lanes passing straight through this row. */
  passes: GraphLanePt[]
  /** Lines leaving the dot to the row's bottom edge (parents). */
  bottoms: GraphLanePt[]
  /** Lanes used by this row (for the shared column width). */
  width: number
}

function layoutGraph(commits: GitLogCommit[]): GraphRow[] {
  const lanes: Array<{ hash: string; color: number } | null> = []
  let nextColor = 0
  const freeLane = (): number => {
    const i = lanes.findIndex((l) => l === null)
    if (i !== -1) return i
    lanes.push(null)
    return lanes.length - 1
  }
  const rows: GraphRow[] = []
  for (const c of commits) {
    const tops: GraphLanePt[] = []
    const matching: number[] = []
    lanes.forEach((l, i) => {
      if (l?.hash === c.hash) matching.push(i)
    })
    let lane: number
    let color: number
    if (matching.length > 0) {
      lane = matching[0]
      color = lanes[lane]!.color
      for (const i of matching) {
        tops.push({ lane: i, color: lanes[i]!.color })
        if (i !== lane) lanes[i] = null // merged-in lines end at the dot
      }
    } else {
      lane = freeLane() // a tip nothing above pointed at
      color = nextColor++
      lanes[lane] = { hash: c.hash, color }
    }
    const passes: GraphLanePt[] = []
    lanes.forEach((l, i) => {
      if (l && i !== lane) passes.push({ lane: i, color: l.color })
    })
    const bottoms: GraphLanePt[] = []
    if (c.parents.length > 0) {
      const p0 = c.parents[0]
      const existing = lanes.findIndex((l, i) => i !== lane && l?.hash === p0)
      if (existing !== -1) {
        // The first parent is already awaited elsewhere — this line merges into it.
        bottoms.push({ lane: existing, color: lanes[existing]!.color })
        lanes[lane] = null
      } else {
        lanes[lane] = { hash: p0, color }
        bottoms.push({ lane, color })
      }
      for (const p of c.parents.slice(1)) {
        const ex = lanes.findIndex((l) => l?.hash === p)
        if (ex !== -1) {
          bottoms.push({ lane: ex, color: lanes[ex]!.color })
        } else {
          const k = freeLane()
          const col = nextColor++
          lanes[k] = { hash: p, color: col }
          bottoms.push({ lane: k, color: col })
        }
      }
    } else {
      lanes[lane] = null // root commit — the line ends
    }
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
    const used = [lane, ...tops.map((t) => t.lane), ...passes.map((p) => p.lane), ...bottoms.map((b) => b.lane)]
    rows.push({ commit: c, lane, color, tops, passes, bottoms, width: Math.max(...used) + 1 })
  }
  return rows
}

// ── 当前分支的主干线 ──────────────────────────────────────────────────────────
//
// 切分支只会换「哪一行有 HEAD 装饰」,那张图本身是 `--branches --tags --remotes` 的**全局**
// 拓扑,跟你站在哪根本无关 —— 所以从前切完分支底下的图一动不动,人只能靠高亮行去认。这里
// 沿 HEAD 的第一父链走一遍,标出「你现在站的那条线」,让线本身跟着 HEAD 变。
//
// ⚠️ 标的单位是 (行, **段**),不是 (行, 泳道)。按泳道号整行标会误伤一种线:别的分支汇入
//    主干时,它那条斜线的落点就在主干泳道上(`layoutGraph` 里 `lanes.findIndex(hash === p)`
//    命中的那一格),但那条线不是主干。三种段分开记就没这个歧义。

/** 一行里属于主干的那些段。空集合 = 这一段没有主干。 */
interface TrunkRow {
  /** 直通这一行的主干线(中间行);按 `GraphRow.passes` 的 lane 号。 */
  passes: Set<number>
  /** 从上边缘进 dot 的主干线(链上的行,HEAD 那行除外——它上面没有主干)。 */
  tops: Set<number>
  /** 从 dot 出去的第一父那条线(链上的行)。 */
  bottoms: Set<number>
  /** 这一行的点本身在主干上。 */
  dot: boolean
}

/** `%D` 里的 HEAD 装饰:`HEAD -> main`,detached 时是光秃秃一个 `HEAD`。 */
const isHeadRef = (r: string): boolean => r === 'HEAD' || r.startsWith('HEAD -> ')

/**
 * HEAD 顺第一父往下那条链 → `提交 hash → 这一行的哪些段属于主干`。
 *
 * 没标到的行(以及 HEAD 根本不在这批提交里时的**全部**行)在 map 里取不到值,调用方按
 * 「不是主干」处理 —— 筛子把 HEAD 滤掉了、或 HEAD 还在下一页,都退化成从前那张图,而不是
 * 把某条别的线错标成当前分支。
 *
 * 键用 hash 不用行号:magit 那张 log buffer 是虚拟滚动 + 树形展开,手上只有 hash
 * (`graphByHash`),拿不到"这是第几行"。
 */
function headTrunk(rows: GraphRow[]): Map<string, TrunkRow> {
  const out = new Map<string, TrunkRow>()
  const start = rows.findIndex((r) => r.commit.refs.some(isHeadRef))
  if (start === -1) return out
  // 主干当前走在哪条泳道上 —— 它会变:第一父被别的泳道等着时,主干就汇过去(见下面 bottoms[0])。
  let lane = rows[start].lane
  let want: string | undefined = rows[start].commit.hash
  for (let i = start; i < rows.length && want !== undefined; i++) {
    const row = rows[i]
    if (row.commit.hash !== want) {
      // 中间行:主干只是从这儿穿过去。`lane` 这一格上等着的正是 `want`,在遇到它之前不会被
      // 释放、也就不会被 `freeLane()` 分给别人,所以这一行的 passes 里那条就是主干。
      out.set(row.commit.hash, { passes: new Set([lane]), tops: new Set(), bottoms: new Set(), dot: false })
      continue
    }
    // 链上的一环。`bottoms[0]` 就是第一父那条线 —— `layoutGraph` 先 push 第一父再 push
    // 额外的父(`parents.slice(1)`),这个顺序是那边的约定,不是巧合。
    const b = row.bottoms[0]
    out.set(row.commit.hash, {
      passes: new Set(),
      tops: i === start ? new Set() : new Set([lane]),
      bottoms: b ? new Set([b.lane]) : new Set(),
      dot: true
    })
    if (b) lane = b.lane
    want = row.commit.parents[0] // 根提交时是 undefined,循环条件把链停在这儿
  }
  return out
}

// Lane palette — mid-saturation hues that read on both light and dark themes.
// ⚠️ 不是写死的 hex —— 每个都是 `var(--graph-cN, <这个 hex>)`:`--graph-cN` 由 `:root` /
// 各皮的 css 定义(styles.css 那八条 + 点阵皮插件的 CSS 的 override),这个数组只是**读不到变量时
// 的兜底**,让这份颜色即使某处 CSS 没挂上也仍然是这八个值,不是全黑或全灰。见下面
// `readGraphCurve` 那条注释 —— 泳道"画法"(曲线/直线)和"配色"是同一件"这套皮想要什么
// 图线"的事,颜色这半用 CSS 变量就能表达(浏览器自己解析,不用读 skinId),画法那半没法
// 只靠 CSS(SVG 路径的 M/C/L 命令没有变量语法),才需要那个函数。
const GRAPH_COLORS = ['#3f8cff', '#3fb950', '#a371f7', '#e05661', '#d29922', '#39c5cf', '#f778ba', '#8e9196']
const laneColor = (i: number): string => {
  const idx = i % GRAPH_COLORS.length
  return `var(--graph-c${idx}, ${GRAPH_COLORS[idx]})`
}

/**
 * 泳道是曲线还是直线 —— 由 `--graph-curve` 决定(`:root` 里 `1` = 曲线,点阵皮那条
 * override 成 `0` = 直线)。这是「一套皮想让分支图长什么样」唯一一处躲不开 JS 分支的地方,
 * 调用方(`git.tsx`)在自己的 `useMemo(..., [])` 里读一次就够 —— 只读**这一个数**,不引入 skinId 本身
 * (skinId 目前只穿到了顶栏/设置页那几个组件,见 ui-shared.tsx 的同款注释)。
 */
export function readGraphCurve(): boolean {
  if (typeof document === 'undefined') return true
  return getComputedStyle(document.documentElement).getPropertyValue('--graph-curve').trim() !== '0'
}

// Compact metrics — the graph lives in the narrow left column (VSCode SCM style).
const GROW_H = 22 // graph row height (px)
const LANE_W = 11 // px per lane
const laneX = (l: number): number => 6 + l * LANE_W
// The row's left padding (see .gitrow) = the graph SVG's x-origin in list space. The
// inline expansion's rail lines & file indent align to this so the lane line reads as
// unbroken through the expanded region.
const GRAPH_X0 = 2

/** Lanes that continue downward past a row (straight-through passes + parent lines) —
 *  used to draw the rail through an expanded commit's inline file list. */
function railLanes(row: GraphRow): GraphLanePt[] {
  const byLane = new Map<number, number>()
  for (const p of row.passes) byLane.set(p.lane, p.color)
  for (const b of row.bottoms) if (!byLane.has(b.lane)) byLane.set(b.lane, b.color)
  return [...byLane].map(([lane, color]) => ({ lane, color }))
}

// Dot size scales with how much a commit changed (insertions + deletions), so bigger
// commits read as bigger nodes. RELATIVE normalization: the loaded commits' actual
// smallest change → DOT_MIN, largest → DOT_MAX, so the biggest node on screen is
// exactly 2× the smallest. Non-linear (log) in between so the huge range compresses.
// Trade-off: a commit's size is relative to the current set, so it can change as more
// pages load. `lo`/`hi` are min/max of log1p(changed) across the loaded commits.
const DOT_MIN = 3
const DOT_MAX = 6 // 2 × DOT_MIN
function dotRadius(changed: number, lo: number, hi: number): number {
  if (hi <= lo) return DOT_MIN // no spread (0 or 1 commit, or all equal)
  const t = (Math.log1p(Math.max(0, changed)) - lo) / (hi - lo)
  return DOT_MIN + (DOT_MAX - DOT_MIN) * t
}

/** The per-row SVG cell: pass-through lines, merge/branch curves, and the dot.
 *  `lo`/`hi` are the loaded commits' log1p(changed) range, for relative dot sizing.
 *  行高恒为 `GROW_H`,线条正好顶到上下边缘 —— 差一两像素,相邻行之间就有条看得见的缝。 */
// memo:`row` 的引用由上游 `useMemo(() => layoutGraph(...), [log])` 保证稳定(分页 slice
// 出来的是同一批对象),`GitChangesPanel` 却跟着 fs-watch tick(300ms)整体重渲——包一层
// memo 之后,`log` 没变的那些 tick 里,可视区内的提交图 svg 就不用重新画一遍。
const GraphRowSvg = memo(function GraphRowSvg({
  row,
  width,
  lo,
  hi,
  curve = true,
  trunk,
  dimOthers = false
}: {
  row: GraphRow
  width: number
  lo: number
  hi: number
  /** 这一行属于当前分支主干的那些段(`headTrunk(rows).get(i)`)。`undefined` = 这一行整行
   *  都不是主干。 */
  trunk?: TrunkRow
  /** 这张图里**存在**主干(`headTrunk` 没返回空 map)—— 只有这时才该把非主干的线压暗。
   *  ⚠️ 不能用 `trunk === undefined` 代替:HEAD 被筛子滤掉 / 还在下一页时每一行的 `trunk`
   *  都是 undefined,那时压暗等于把整张图全压暗,比不高亮更糟。 */
  dimOthers?: boolean
  /** 分叉/合并那一小段是贝塞尔曲线还是直的斜线 —— 缺省曲线。见 `readGraphCurve` 的注释:
   *  这是「这套皮想要什么画法」唯一没法用 CSS 表达的部分,调用方读一次 `--graph-curve`
   *  传进来,这个组件本身不管"现在是哪套皮"。 */
  curve?: boolean
}) {
  const mid = GROW_H / 2
  const xd = laneX(row.lane)
  // 主干那几段单独收 —— 它们要画在**最后**(SVG 没有 z-index,画的顺序就是叠的顺序)。不分开
  // 的话,加粗的主干线会被后面画的同行别的线压掉一截,看着像断了。
  const els: ReactNode[] = []
  const hot: ReactNode[] = []
  const put = (on: boolean, node: ReactNode): void => void (on ? hot : els).push(node)
  row.passes.forEach((p, i) => {
    const x = laneX(p.lane)
    put(
      trunk?.passes.has(p.lane) === true,
      <path key={`p${i}`} className={trunk?.passes.has(p.lane) ? 'is-trunk' : undefined} d={`M ${x} 0 L ${x} ${GROW_H}`} stroke={laneColor(p.color)} />
    )
  })
  row.tops.forEach((t, i) => {
    const x = laneX(t.lane)
    const d =
      x === xd
        ? `M ${x} 0 L ${xd} ${mid}`
        : curve
          ? `M ${x} 0 C ${x} ${mid}, ${xd} 0, ${xd} ${mid}`
          : `M ${x} 0 L ${xd} ${mid}`
    const on = trunk?.tops.has(t.lane) === true
    put(on, <path key={`t${i}`} className={on ? 'is-trunk' : undefined} d={d} stroke={laneColor(t.color)} />)
  })
  row.bottoms.forEach((b, i) => {
    const x = laneX(b.lane)
    const d =
      x === xd
        ? `M ${xd} ${mid} L ${x} ${GROW_H}`
        : curve
          ? `M ${xd} ${mid} C ${xd} ${GROW_H}, ${x} ${mid}, ${x} ${GROW_H}`
          : `M ${xd} ${mid} L ${x} ${GROW_H}`
    // ⚠️ 只认 `i === 0`:第一父那条才是主干。`bottoms` 里后面那些额外的父和第一父**可能落在
    //    同一条泳道**上(两个父都被同一格等着),只按 lane 号判会把侧枝那条也点亮。
    const on = i === 0 && b !== undefined && trunk?.bottoms.has(b.lane) === true
    put(on, <path key={`b${i}`} className={on ? 'is-trunk' : undefined} d={d} stroke={laneColor(b.color)} />)
  })
  put(
    trunk?.dot === true,
    <circle
      key="dot"
      className={trunk?.dot ? 'is-trunk' : undefined}
      cx={xd}
      cy={mid}
      r={dotRadius(row.commit.changed, lo, hi)}
      fill={laneColor(row.color)}
    />
  )
  return (
    <svg
      className={`gitrow__graph${curve ? '' : ' gitrow__graph--straight'}${dimOthers ? ' gitrow__graph--focus' : ''}`}
      width={width}
      height={GROW_H}
      aria-hidden="true"
    >
      {els}
      {hot}
    </svg>
  )
})

export {
  layoutGraph,
  headTrunk,
  GRAPH_COLORS,
  laneColor,
  GROW_H,
  LANE_W,
  laneX,
  GRAPH_X0,
  railLanes,
  DOT_MIN,
  DOT_MAX,
  dotRadius,
  GraphRowSvg
}
export type { GraphLanePt, GraphRow, TrunkRow }
