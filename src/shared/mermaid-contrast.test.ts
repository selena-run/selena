// 钉的是「节点底色被 `style` 调淡/调深,文字色没跟着调」这支纯函数 —— 见 mermaid-contrast.ts
// 头上的病根。节点 HTML 和全局 `<style>` 片段都是**从真 mermaid 里抠出来的**
// (倒影皮 docs/handoffs/IOS-TABBAR-TRANSITION-HANDOFF 那张"方案 C"图,dagre 布局,dark 主题,
// `style T fill:#e8e8f0`)——手编的标签证明不了「正则认得出真实输出的属性顺序」。

import { describe, expect, it } from 'vitest'

import { fixNodeContrast } from './mermaid-contrast'

/** 全局默认文字色规则,所有没被作者单独覆盖的节点都在吃这一条。 */
const DEFAULT_INK_RULE = '#g1 span{fill:#ccc;color:#ccc;}'

/** `style T fill:#e8e8f0` —— 没写 color,文字吃全局 `#ccc`,和浅底撞成同一档亮度。 */
const LOW_CONTRAST_NODE =
  '<g class="node default" id="g1-flowchart-T-0" data-look="classic" transform="translate(425.765625, 84.5)">' +
  '<rect class="basic label-container" style="fill:#e8e8f0 !important" x="-78.4609375" y="-39" width="156.921875" height="78"></rect>' +
  '<g class="label" style="" transform="translate(-48.4609375, -24)"><rect></rect>' +
  '<foreignObject width="96.921875" height="48">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 320px; text-align: center;">' +
  '<span class="nodeLabel"><p>TabView<br>(拥有 tab bar)</p></span></div></foreignObject></g></g>'

/** `style T fill:#e8e8f0,color:#1a1a2e` —— 作者自己把两个都配对了,对比度够,不该被动。 */
const GOOD_CONTRAST_NODE =
  '<g class="node default" id="g1-flowchart-T-0" data-look="classic" transform="translate(68.09375, 35)">' +
  '<rect class="basic label-container" style="fill:#e8e8f0 !important" x="-60.09375" y="-27" width="120.1875" height="54"></rect>' +
  '<g class="label" style="color:#1a1a2e !important" transform="translate(-30.09375, -12)"><rect></rect>' +
  '<foreignObject width="60.1875" height="24">' +
  '<div style="color: rgb(26, 26, 46) !important; display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 200px; text-align: center;" xmlns="http://www.w3.org/1999/xhtml">' +
  '<span style="color:#1a1a2e !important" class="nodeLabel"><p>TabView</p></span></div></foreignObject></g></g>'

/** 没被 `style`/`classDef` 碰过的默认节点——`rect` 的 `style=""` 是空的。 */
const DEFAULT_NODE =
  '<g class="node default" id="g1-flowchart-D2-12" data-look="classic" transform="translate(358.3203125, 213.5)">' +
  '<rect class="basic label-container" style="" x="-78.8984375" y="-39" width="157.796875" height="78"></rect>' +
  '<g class="label" style="" transform="translate(-48.8984375, -24)"><rect></rect>' +
  '<foreignObject width="97.796875" height="48">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell; white-space: nowrap; line-height: 1.5; max-width: 320px; text-align: center;">' +
  '<span class="nodeLabel"><p>ChatScreen<br>(push 进来的)</p></span></div></foreignObject></g></g>'

function wrap(nodeHtml: string): string {
  return `<svg><style>${DEFAULT_INK_RULE}</style><g class="nodes">${nodeHtml}</g></svg>`
}

describe('fixNodeContrast', () => {
  it('浅底配全局浅字(没写 color):强制在 span 上钉黑字', () => {
    const out = fixNodeContrast(wrap(LOW_CONTRAST_NODE))
    expect(out).toContain('<span class="nodeLabel" style="color:#000 !important;">')
    // fill、文字内容、其余结构不该被动。
    expect(out).toContain('fill:#e8e8f0 !important')
    expect(out).toContain('TabView<br>(拥有 tab bar)')
  })

  it('作者自己配好对比度的 fill+color:原样放过', () => {
    expect(fixNodeContrast(wrap(GOOD_CONTRAST_NODE))).toBe(wrap(GOOD_CONTRAST_NODE))
  })

  it('没被 style 过的默认节点:原样放过,不会被误伤', () => {
    expect(fixNodeContrast(wrap(DEFAULT_NODE))).toBe(wrap(DEFAULT_NODE))
  })

  it('浅色皮里深底配全局深字(没写 color):钉白字而不是黑字', () => {
    // 模拟浅色主题:全局默认文字色也是深的(`#333`),和作者调的深底撞在一起。
    const lightThemeSvg =
      '<svg><style>#g1 span{fill:#333;color:#333;}</style><g class="nodes">' +
      LOW_CONTRAST_NODE.replace('fill:#e8e8f0', 'fill:#1a1a2e') +
      '</g></svg>'
    const out = fixNodeContrast(lightThemeSvg)
    expect(out).toContain('color:#fff !important;')
  })

  it('看不懂就原样放过,不抛异常', () => {
    expect(fixNodeContrast('<svg>不成形的内容</svg>')).toBe('<svg>不成形的内容</svg>')
    expect(fixNodeContrast('')).toBe('')
  })

  it('找不到任何基准文字色(没有全局规则、节点也没写 color):原样放过,不瞎猜', () => {
    const noInk = `<svg><g class="nodes">${LOW_CONTRAST_NODE}</g></svg>`
    expect(fixNodeContrast(noInk)).toBe(noInk)
  })
})
