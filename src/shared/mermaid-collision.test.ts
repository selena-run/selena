// 钉的是「stateDiagram-v2 自环标签和普通边标签重叠」这支纯几何函数 —— 见 mermaid-collision.ts
// 头上的病根。下面三段 edgeLabel 和一段 node 都是**从真 mermaid 输出里原样抠出来的**
// (composer 滚动折叠那张状态机图,.wave-probe/state-raw.svg,2026-10-16 实测结果,dagre 布局)——
// 手编的标签证明不了「正则认得出真实输出的属性顺序」,而且这三个数字(1778/2859px²)正是
// mermaid-collision.ts 头注里引用的、驱动这次修复立项的真实重叠面积。

import { describe, expect, it } from 'vitest'

import { extractBoxes, hasOverlap } from './mermaid-collision'

/** edge1:"scrollViewWillBeginDragging..." 边标签,和 edge5 自环标签重叠 1778px²。 */
const EDGE1 =
  '<g class="edgeLabel" transform="translate(129.72187500074506, 161)"><g class="label" data-id="edge1" transform="translate(-101.671875, -24)"><foreignObject width="203.34375" height="48"><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table; white-space: break-spaces; line-height: 1.5; max-width: 200px; text-align: center; width: 200px;"><span class="edgeLabel"><p>scrollViewWillBeginDragging<br>且键盘不可见、未录音</p></span></div></foreignObject></g></g>'

/** edge3:"滚动停止 1.5s 后" 边标签,和 edge5 自环标签重叠 2859px²。 */
const EDGE3 =
  '<g class="edgeLabel" transform="translate(310.96406250074506, 161)"><g class="label" data-id="edge3" transform="translate(-59.5703125, -12)"><foreignObject width="119.140625" height="24"><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 200px; text-align: center;"><span class="edgeLabel"><p>滚动停止 1.5s 后</p></span></div></foreignObject></g></g>'

/** edge5:"滚动中但键盘可见或正在消失...(硬例外)" —— 展开态的自环标签,病根里说的那个 200×72。 */
const EDGE5 =
  '<g class="edgeLabel" transform="translate(291.87421875074506, 176)"><g class="label" data-id="edge5" transform="translate(-100, -36)"><foreignObject width="200" height="72"><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table; white-space: break-spaces; line-height: 1.5; max-width: 200px; text-align: center; width: 200px;"><span class="edgeLabel"><p>滚动中但键盘可见或正在消失<br>或正在录音 (硬例外)</p></span></div></foreignObject></g></g>'

/** 空边标签(mermaid 给每条边都起手放一个占位,文字是空的,不该参与重叠判定)。 */
const EMPTY_EDGE =
  '<g class="edgeLabel"><g class="label" data-id="edge0" transform="translate(0, 0)"><foreignObject width="0" height="0"><div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 200px; text-align: center;"><span class="edgeLabel"></span></div></foreignObject></g></g>'

/** 节点"展开态"——markdown 渲染的 `nodeLabel markdown-node-label`,不是普通 `nodeLabel`。
 *  实测中这个节点的 y 范围和 edge5 不重叠,用来验证"节点↔自环标签没事时不会被误判"。 */
const NODE_展开态 =
  '<g class="node  statediagram-state" id="g1-state-展开态-5" data-look="classic" transform="translate(291.87421875074506, 92)"><rect class="basic label-container" style="" rx="5" ry="5" x="-32" y="-20" width="64" height="40"></rect><g class="label" style="" transform="translate(-24, -12)"><rect></rect><foreignObject width="48" height="24"><div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 320px; text-align: center;"><span class="nodeLabel markdown-node-label"><p>展开态</p></span></div></foreignObject></g></g>'

function wrap(...parts: string[]): string {
  return `<svg><g class="nodes">${NODE_展开态}</g><g class="edgeLabels">${parts.join('')}</g></svg>`
}

describe('extractBoxes', () => {
  it('算出来的边标签绝对坐标和真实重叠面积对得上(1778px²/2859px²)', () => {
    const { edgeLabels } = extractBoxes(wrap(EDGE1, EDGE3, EDGE5))
    expect(edgeLabels).toHaveLength(3) // EMPTY_EDGE 不在这组里,这里先只验三条真实标签
    const byText = (t: string) => edgeLabels.find((e) => e.text.includes(t))!.box
    const e1 = byText('scrollViewWillBeginDragging')
    const e5 = byText('硬例外')
    // (291.874-100, 176-36) ~ (+200, +72)
    expect(e5.x0).toBeCloseTo(191.874, 1)
    expect(e5.y0).toBeCloseTo(140, 1)
    expect(e5.x1).toBeCloseTo(391.874, 1)
    expect(e5.y1).toBeCloseTo(212, 1)
    // 和病根注释里引用的真实重叠面积对账,而不是只验"大于某个数"。
    const area = (a: typeof e1, b: typeof e1) =>
      Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0))
    expect(Math.round(area(e1, e5))).toBe(1778)
    expect(Math.round(area(byText('滚动停止'), e5))).toBe(2859)
  })

  it('空标签(没写文字的占位边)不进结果', () => {
    const { edgeLabels } = extractBoxes(wrap(EMPTY_EDGE, EDGE1))
    expect(edgeLabels).toHaveLength(1)
  })

  it('节点用的是 rect 的 x/y/width/height 累加 transform,不是 foreignObject 那一套', () => {
    const { nodes } = extractBoxes(wrap())
    expect(nodes).toHaveLength(1)
    // (291.874-32, 92-20) ~ (+64, +40)
    expect(nodes[0].box).toEqual({ x0: 259.87421875074506, y0: 72, x1: 323.87421875074506, y1: 112 })
    expect(nodes[0].text).toBe('展开态') // markdown-node-label 变体也要认得出来
  })
})

describe('hasOverlap', () => {
  it('真实故障现场(edge1+edge3+edge5 同框):判定重叠', () => {
    expect(hasOverlap(wrap(EDGE1, EDGE3, EDGE5))).toBe(true)
  })

  it('去掉自环标签 edge5,剩下两条互不相交的边标签:不该判重叠', () => {
    expect(hasOverlap(wrap(EDGE1, EDGE3))).toBe(false)
  })

  it('节点和自环标签这一对本来就没撞(y 范围不相交):不会被误判', () => {
    // 只放节点 + edge5,没有 edge1/edge3 牵线搭桥,真实数据里这一对确认不重叠。
    expect(hasOverlap(`<svg><g class="nodes">${NODE_展开态}</g><g class="edgeLabels">${EDGE5}</g></svg>`)).toBe(false)
  })

  it('看不懂就当没重叠,不抛异常', () => {
    expect(hasOverlap('<svg>不成形的内容</svg>')).toBe(false)
    expect(hasOverlap('')).toBe(false)
  })
})
