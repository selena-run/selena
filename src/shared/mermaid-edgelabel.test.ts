// 钉的是「撑宽顶到 200px 上限的边标签框」这支纯函数 —— 见 mermaid-edgelabel.ts 头上的病根。
// 用的 HTML 是**从真 mermaid 里抠出来的**(e2e/labs/_mermaid-edgelabel-run.mjs 跑
// falcon-5/docs/rate-limit-design.md §1 那张图,ELK 布局,`callout POST /v1/check-request`
// 那条边)——手编的标签证明不了「正则认得出真实输出的属性顺序」,而那正是这支函数最容易
// 悄悄失配的一半。

import { describe, expect, it } from 'vitest'

import { EDGE_LABEL_FROM, EDGE_LABEL_TO, widenEdgeLabels } from './mermaid-edgelabel'

/** 顶到 200px 上限、真的被 mermaid 切成 `break-spaces` 换行的边标签(`callout POST /v1/check-request`)。 */
const OVERFLOWING =
  '<g class="edgeLabel" transform="translate(206.765625, 154)">' +
  '<g class="label" data-id="L_A_B_0" transform="translate(-100, -24)">' +
  '<foreignObject width="200" height="48">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table; white-space: break-spaces; line-height: 1.5; max-width: 200px; text-align: center; width: 200px;">' +
  '<span class="edgeLabel"><p>callout POST /v1/check-request</p></span>' +
  '</div></foreignObject></g></g>'

/** 短标签("是")——自然宽度没顶到上限,mermaid 自己就没切成 break-spaces,维持 nowrap。 */
const SHORT =
  '<g class="edgeLabel" transform="translate(156, 400)">' +
  '<g class="label" data-id="L_C_Z1_0" transform="translate(-8, -12)">' +
  '<foreignObject width="16" height="24">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" class="labelBkg" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 200px; text-align: center;">' +
  '<span class="edgeLabel"><p>是</p></span>' +
  '</div></foreignObject></g></g>'

/** 节点标签——`labelHelper()` 给纯文本节点传 `addSvgBackground: false`,class 是 `nodeLabel` 不是 `labelBkg`。 */
const NODE_LABEL =
  '<g class="label" transform="translate(-93.34375, -19)">' +
  '<foreignObject width="186.6875" height="38">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" style="display: table; white-space: break-spaces; line-height: 1.5; max-width: 200px; text-align: center; width: 200px;">' +
  '<span class="nodeLabel"><p>webapp check_request</p></span>' +
  '</div></foreignObject></g>'

describe('widenEdgeLabels', () => {
  it('顶到 200px 上限的边标签:撑宽 foreignObject/div 的宽度,并重新对中 transform', () => {
    const out = widenEdgeLabels(OVERFLOWING)
    expect(out).toContain(`<foreignObject width="${EDGE_LABEL_TO}" height="48">`)
    expect(out).toContain(`max-width: ${EDGE_LABEL_TO}px`)
    expect(out).toContain(`width: ${EDGE_LABEL_TO}px;`)
    // 新宽度的一半(160),对中挪到 -160 —— 原来是 -(200/2)=-100。
    expect(out).toContain(`transform="translate(-${EDGE_LABEL_TO / 2}, -24)"`)
    // 内容和外层 edgeLabel 的定位点不该被动。
    expect(out).toContain('callout POST /v1/check-request')
    expect(out).toContain('<g class="edgeLabel" transform="translate(206.765625, 154)">')
  })

  it('没顶到上限的短标签(nowrap):原样放过', () => {
    expect(widenEdgeLabels(SHORT)).toBe(SHORT)
  })

  it('节点标签(class 不是 labelBkg):原样放过,不会被误伤', () => {
    expect(widenEdgeLabels(NODE_LABEL)).toBe(NODE_LABEL)
  })

  it('看不懂就原样放过,不抛异常', () => {
    expect(widenEdgeLabels('<svg>不成形的内容</svg>')).toBe('<svg>不成形的内容</svg>')
    expect(widenEdgeLabels('')).toBe('')
  })

  it('自定义 from/to 也认', () => {
    const out = widenEdgeLabels(OVERFLOWING, EDGE_LABEL_FROM, 260)
    expect(out).toContain('<foreignObject width="260" height="48">')
    expect(out).toContain('transform="translate(-130, -24)"')
  })
})
