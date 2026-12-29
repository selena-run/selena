// **JSON 图形化** —— 结果抽屉里「图形」模式的渲染层,配合 scratch-json-tree.tsx 的「树形」模式。
//
// 把 JSON 容器值画成一组互相用虚线箭头连接的表格框,样式仿 PlantUML `@startjson` 的渲染惯例:
// 对象画两列表(key 列加底色),数组画单列表;一旦某一行的值本身是容器(对象/数组),原地画一
// 个圆点占位,容器内容另起一个框摆在右边一列,点和框之间拉一条虚线箭头。跟树形视图"同一个节点
// 原地展开/折叠"不是一回事——这里容器之间的层级关系是靠空间位置和箭头表达的,所以没有展开状态,
// 也不需要 key。

import { Fragment, useLayoutEffect, useRef, useState } from 'react'

type ScalarType = 'string' | 'number' | 'boolean' | 'null'

interface ScalarCell {
  kind: 'scalar'
  text: string
  type: ScalarType
}

interface RefCell {
  kind: 'ref'
  boxId: number
}

type Cell = ScalarCell | RefCell

interface Row {
  /** 数组元素没有 key。 */
  key?: string
  cell: Cell
}

interface Box {
  id: number
  kind: 'object' | 'array'
  rows: Row[]
  depth: number
}

interface ParentLink {
  parentId: number
  rowIndex: number
}

interface BoxDims {
  hasKeyCol: boolean
  keyColW: number
  valColW: number
  width: number
  height: number
}

interface Edge {
  id: string
  /** 起点 = 引用圆点圆心。 */
  x1: number
  y1: number
  /** 源框右边缘 —— 圆点到这儿是一段水平直线,曲线从框外才开始弯。 */
  xs: number
  /** 终点 = 箭头尖。 */
  x2: number
  y2: number
}

const ROW_H = 26
// 等宽字体在 12px(--fs-sm)下的近似字宽 —— **只是首帧的估算**。真实宽度由 JsonGraphView 的
// layout effect 在 paint 之前从 DOM 量回来(getComputedTextLength)再重排一次:2026-11-03 用户
// 截图里长字符串值探出框外几十像素,纯估算对不上真实字体/字重/中文/emoji,别再只靠它。
const CHAR_W = 7.2
const CELL_PAD_X = 10
const MIN_KEY_W = 44
const BULLET_R = 3.5
// 刚好够放下圆点本身的左右留白,不比圆点实际需要的宽多少。
const BULLET_CELL_W = (CELL_PAD_X + BULLET_R) * 2
const COL_GAP = 60
const BOX_GAP_Y = 20
const PADDING = 12
// 箭头终点往回缩这么多,让箭头尖停在框边缘外,不嵌进框里。
const ARROW_GAP = 3
// 箭头前那段水平直线的长度。没有它时,纵向落差大、横向只有 COL_GAP 那点距离的边(数组里
// 第一个/最后一个元素),整条贝塞尔几乎是竖的,只在最后几个像素才拐平 —— 箭头按终点切线
// 朝右画,看着就是一根竖线旁边挂着个朝右的三角,和线脱节(2026-11-03 用户截图)。
const ARROW_STUB = 12

function typeOf(v: unknown): ScalarType | 'array' | 'object' {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  return typeof v as ScalarType | 'object'
}

function formatScalar(v: unknown, t: ScalarType): string {
  if (t === 'string') return `"${v as string}"`
  if (t === 'boolean') return (v as boolean) ? '☑ true' : '☐ false'
  return String(v)
}

// 谚文 / CJK 部首到彝文 / 谚文音节 / CJK 兼容表意 / CJK 兼容标点 / 全角 ASCII / 全角符号,外加 emoji。
const WIDE_CHAR =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u

/** 首帧估算:CJK/全角/emoji 这类宽字符按两格算,其余一格(按码点数,不按 UTF-16 长度)。 */
function estimateWidth(s: string): number {
  let cols = 0
  for (const ch of s) cols += WIDE_CHAR.test(ch) ? 2 : 1
  return Math.ceil(cols * CHAR_W)
}

/** 量宽的 key:key 列是粗体,同一串字在两列里宽度可能不一样,分开记。 */
type MeasureKind = 'k' | 'v'
const measureKey = (kind: MeasureKind, s: string): string => `${kind}:${s}`
type TextWidth = (kind: MeasureKind, s: string) => number

/** 递归建图:每个容器值(对象/数组)变成一个 box,嵌套容器值变成「引用单元格」+ 一条父子边。
 *  标量根(字符串/数字等)没什么可画的,返回 null 交给调用方退回纯文本。 */
function buildBoxes(
  root: unknown
): { boxes: Box[]; rootId: number; parentOf: Record<number, ParentLink> } | null {
  const rootType = typeOf(root)
  if (rootType !== 'array' && rootType !== 'object') return null

  const boxes: Box[] = []
  const parentOf: Record<number, ParentLink> = {}

  function build(value: unknown, depth: number): number {
    const kind: 'array' | 'object' = Array.isArray(value) ? 'array' : 'object'
    const id = boxes.length
    boxes.push({ id, kind, rows: [], depth })

    const entries: Array<readonly [string | undefined, unknown]> =
      kind === 'array'
        ? (value as unknown[]).map((v) => [undefined, v] as const)
        : Object.entries(value as Record<string, unknown>)

    const rows: Row[] = entries.map(([key, v], idx) => {
      const vt = typeOf(v)
      if (vt === 'array' || vt === 'object') {
        const childId = build(v, depth + 1)
        parentOf[childId] = { parentId: id, rowIndex: idx }
        return { key, cell: { kind: 'ref', boxId: childId } }
      }
      return { key, cell: { kind: 'scalar', text: formatScalar(v, vt), type: vt } }
    })

    if (rows.length === 0) {
      rows.push({ cell: { kind: 'scalar', text: kind === 'array' ? '[ ]' : '{ }', type: 'null' } })
    }

    boxes[id].rows = rows
    return id
  }

  const rootId = build(root, 0)
  return { boxes, rootId, parentOf }
}

function measureBox(box: Box, textWidth: TextWidth): BoxDims {
  const hasKeyCol = box.rows.some((r) => r.key !== undefined)
  let keyColW = hasKeyCol ? MIN_KEY_W : 0
  // 没有下限:一列如果只装引用点,就只按点的实际需要给宽度,不跟着文本列的下限走。
  let valColW = 0
  for (const row of box.rows) {
    if (hasKeyCol && row.key !== undefined) {
      keyColW = Math.max(keyColW, textWidth('k', row.key) + CELL_PAD_X * 2)
    }
    const cellW =
      row.cell.kind === 'ref' ? BULLET_CELL_W : textWidth('v', row.cell.text) + CELL_PAD_X * 2
    valColW = Math.max(valColW, cellW)
  }
  return { hasKeyCol, keyColW, valColW, width: keyColW + valColW, height: box.rows.length * ROW_H }
}

/**
 * Reingold–Tilford 树布局的单轴精简版:横坐标已经被"深度=第几列"钉死,只需要纵向这一步——
 * 自底向上算每个 box 连同它所有后代占用的纵向区间(`subtreeH`),再自顶向下把每个父 box 摆在
 * 它自己子树区间的正中间。根 box 的子树区间等于它两个孩子(array 框、object 框)前后相接的
 * 总高度,根就会被摆在这段总高度的中点——这样第一列和第二列的纵向中心自然对齐,不用额外猜。
 */
function layoutBoxes(
  boxes: Box[],
  rootId: number,
  parentOf: Record<number, ParentLink>,
  textWidth: TextWidth
): { dims: BoxDims[]; x: number[]; y: number[]; width: number; height: number; edges: Edge[] } {
  const dims = boxes.map((b) => measureBox(b, textWidth))
  const maxDepth = boxes.reduce((m, b) => Math.max(m, b.depth), 0)
  const columns: number[][] = Array.from({ length: maxDepth + 1 }, () => [])
  boxes.forEach((b) => columns[b.depth].push(b.id))

  const colX: number[] = []
  let xCursor = PADDING
  for (let d = 0; d <= maxDepth; d++) {
    colX[d] = xCursor
    const colW = columns[d].reduce((m, id) => Math.max(m, dims[id].width), 0)
    xCursor += colW + COL_GAP
  }
  const width = xCursor - COL_GAP + PADDING

  // 按 rowIndex 升序列出每个 box 的直接孩子(子树里的顺序要跟它们在父 box 里出现的行序一致)。
  const childrenOf: number[][] = Array.from({ length: boxes.length }, () => [])
  Object.entries(parentOf)
    .map(([childId, link]) => ({ childId: Number(childId), ...link }))
    .sort((a, b) => a.rowIndex - b.rowIndex)
    .forEach(({ childId, parentId }) => childrenOf[parentId].push(childId))

  const subtreeH: number[] = new Array(boxes.length)
  function subtreeHeight(id: number): number {
    if (subtreeH[id] !== undefined) return subtreeH[id]
    const kids = childrenOf[id]
    const h =
      kids.length === 0
        ? dims[id].height
        : Math.max(
            dims[id].height,
            kids.reduce((s, k) => s + subtreeHeight(k), 0) + BOX_GAP_Y * (kids.length - 1)
          )
    subtreeH[id] = h
    return h
  }
  subtreeHeight(rootId)

  const x: number[] = new Array(boxes.length)
  const y: number[] = new Array(boxes.length)
  function place(id: number, top: number): void {
    x[id] = colX[boxes[id].depth]
    y[id] = top + (subtreeH[id] - dims[id].height) / 2
    let cursor = top
    for (const kid of childrenOf[id]) {
      place(kid, cursor)
      cursor += subtreeH[kid] + BOX_GAP_Y
    }
  }
  place(rootId, PADDING)

  const height = boxes.reduce((m, b) => Math.max(m, y[b.id] + dims[b.id].height), 0) + PADDING

  const edges: Edge[] = boxes.flatMap((box) =>
    box.rows.flatMap((row, rowIndex) => {
      if (row.cell.kind !== 'ref') return []
      const d = dims[box.id]
      const bulletCx = x[box.id] + (d.hasKeyCol ? d.keyColW : 0) + CELL_PAD_X + BULLET_R
      const bulletCy = y[box.id] + rowIndex * ROW_H + ROW_H / 2
      const targetId = row.cell.boxId
      const targetDims = dims[targetId]
      // 目标点往回缩一点,让箭头尖恰好停在框的左边缘外侧,不扎进框里。
      const targetX = x[targetId] - ARROW_GAP
      const targetY = y[targetId] + Math.min(ROW_H, targetDims.height) / 2
      return [
        {
          id: `${box.id}-${rowIndex}`,
          x1: bulletCx,
          y1: bulletCy,
          xs: x[box.id] + d.width,
          x2: targetX,
          y2: targetY
        }
      ]
    })
  )

  return { dims, x, y, width, height, edges }
}

function renderBox(box: Box, dims: BoxDims, ox: number, oy: number): React.JSX.Element {
  const { hasKeyCol, keyColW, width, height } = dims
  const clipId = `jgraph-clip-${box.id}`
  return (
    <g key={box.id} transform={`translate(${ox}, ${oy})`}>
      <defs>
        <clipPath id={clipId}>
          <rect width={width} height={height} rx={8} ry={8} />
        </clipPath>
      </defs>
      {hasKeyCol && (
        <g clipPath={`url(#${clipId})`}>
          <rect width={keyColW} height={height} className="jgraph__keybg" />
        </g>
      )}
      <rect width={width} height={height} rx={8} ry={8} className="jgraph__outline" />
      {hasKeyCol && <line x1={keyColW} y1={0} x2={keyColW} y2={height} className="jgraph__sep" />}
      {box.rows.slice(1).map((_, i) => (
        <line
          key={i}
          x1={0}
          y1={(i + 1) * ROW_H}
          x2={width}
          y2={(i + 1) * ROW_H}
          className="jgraph__sep"
        />
      ))}
      {box.rows.map((row, i) => {
        const midY = i * ROW_H + ROW_H / 2
        const valX = (hasKeyCol ? keyColW : 0) + CELL_PAD_X
        return (
          <Fragment key={i}>
            {row.key !== undefined && (
              <text
                x={CELL_PAD_X}
                y={midY}
                dominantBaseline="central"
                className="jgraph__key"
                data-mk={measureKey('k', row.key)}
              >
                {row.key}
              </text>
            )}
            {row.cell.kind === 'ref' ? (
              <circle
                cx={(hasKeyCol ? keyColW : 0) + CELL_PAD_X + BULLET_R}
                cy={midY}
                r={BULLET_R}
                className="jgraph__bullet"
              />
            ) : (
              <text
                x={valX}
                y={midY}
                dominantBaseline="central"
                className={`jgraph__val jgraph__val--${row.cell.type}`}
                data-mk={measureKey('v', row.cell.text)}
              >
                {row.cell.text}
              </text>
            )}
          </Fragment>
        )
      })}
    </g>
  )
}

export function JsonGraphView({ data }: { data: unknown }): React.JSX.Element {
  const svgRef = useRef<SVGSVGElement>(null)
  /** DOM 里量回来的真实文字宽度(key 见 measureKey)。没量到的串(首帧、新数据里新出现的串、
   *  jsdom 这种没有 getComputedTextLength 的环境)落回 estimateWidth。 */
  const [measured, setMeasured] = useState<ReadonlyMap<string, number>>(() => new Map())
  // 量宽:读每个带 data-mk 的 <text> 的 getComputedTextLength —— 量的是**已经画出来的那个元素**,
  // 字体回退、字重、继承的 letter-spacing、中文/emoji 的真实字宽全算在里面,不用自己猜。
  // layout effect 在 paint 之前跑,setState 触发的那次重排也在同一帧内完成,首帧的估算值不会被看见。
  // 只批量读不写,整轮只触发一次布局。字体是网络/本地异步加载的(Fira Code),fonts.ready 之后再量一次。
  // 不会死循环:重排后串没变,量出来的 map 和上一轮相同,setMeasured 原样返回 prev,不再渲染。
  useLayoutEffect(() => {
    let dead = false
    const run = (): void => {
      const svg = svgRef.current
      if (dead || !svg) return
      const next = new Map<string, number>()
      svg.querySelectorAll<SVGTextElement>('text[data-mk]').forEach((t) => {
        const k = t.dataset.mk
        if (!k || typeof t.getComputedTextLength !== 'function') return
        next.set(k, Math.ceil(t.getComputedTextLength()))
      })
      if (next.size === 0) return
      setMeasured((prev) =>
        prev.size === next.size && [...next].every(([k, w]) => prev.get(k) === w) ? prev : next
      )
    }
    run()
    void document.fonts?.ready.then(run)
    return () => {
      dead = true
    }
  }, [data])

  const built = buildBoxes(data)
  if (!built) {
    const t = typeOf(data)
    return (
      <div className="jgraph jgraph--scalar">
        {t === 'string' || t === 'number' || t === 'boolean' || t === 'null'
          ? formatScalar(data, t)
          : String(data)}
      </div>
    )
  }
  const { boxes, rootId, parentOf } = built
  const { dims, x, y, width, height, edges } = layoutBoxes(
    boxes,
    rootId,
    parentOf,
    (kind, s) => measured.get(measureKey(kind, s)) ?? estimateWidth(s)
  )

  return (
    <div className="jgraph">
      <svg
        ref={svgRef}
        className="jgraph__svg"
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
      >
        <defs>
          <marker
            id="jgraph-arrowhead"
            viewBox="0 0 10 10"
            refX="10"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            {/* refX=10 让箭头尖(路径里的 L10,5 那个点)正好落在路径终点上,三角形整体
                都落在终点之前,不会有部分探出到终点另一侧(也就是目标框内部)。 */}
            <path d="M0,0 L10,5 L0,10 z" className="jgraph__arrowhead" />
          </marker>
        </defs>
        {edges.map((e) => {
          // 三段:圆点 → 源框右边缘的水平线(只在圆点自己那一行里走,不再斜穿同框别的值)、
          // 框外的贝塞尔(两端切线水平,和前后两段直线平滑相接)、箭头前 ARROW_STUB 的水平线。
          const cx = e.x2 - ARROW_STUB
          const k = (cx - e.xs) * 0.5
          return (
            <path
              key={e.id}
              d={`M${e.x1},${e.y1} H${e.xs} C${e.xs + k},${e.y1} ${cx - k},${e.y2} ${cx},${e.y2} H${e.x2}`}
              className="jgraph__edge"
              markerEnd="url(#jgraph-arrowhead)"
            />
          )
        })}
        {boxes.map((box) => renderBox(box, dims[box.id], x[box.id], y[box.id]))}
      </svg>
    </div>
  )
}
