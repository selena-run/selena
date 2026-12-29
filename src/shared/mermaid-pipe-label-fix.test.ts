// @vitest-environment jsdom
//
// 回归:2026-10-14 用户贴的真图画不出来 —— `C -->|.task(id:)| D[...]` 报
// `Parse error on line 5`。根因是 pipe 边标签(`-->|label|`)不加引号时,mermaid 的词法
// 分析器把裸着的 `(`/`)` 当成圆角节点语法的起点,不是纯文本 —— 这一点已经拿真 mermaid
// 11.17 的 `mermaid.parse()`(node + jsdom,不需要完整 DOM 布局)核过:
// `|.task(id:)|` 报错,`|".task(id:)"|` 原样画出来。
//
// 这份测试不走真 mermaid 的 `render()`:它要把图挂进临时 DOM 量文字宽度,jsdom 缺
// `CSSStyleSheet`,会在拿到正确解析结果之后又在布局这一步假死(jsdom-mermaid-needs-
// local-electron 这条坑)。钉的是 `shared/mermaid.ts` 里**我们自己写的**兜底控制流 ——
// 解析失败时试着补引号重画一次,成了就用,不成就回原始错误 —— mock 掉 mermaid 本身,
// 照真解析器那条规则模拟 throw/成功,这样不依赖 jsdom 的布局能力也能测到这条分支。
// 真图在真 Electron 里画得出来由 e2e/labs/_mermaid-pipe-paren-probe.mjs 验。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let calls: string[] = []

/** 照真 mermaid 11.17 的行为模拟:pipe 边标签里裸着 `(`/`)`(没有用引号包起来)就 parse error。 */
function hasUnquotedParenPipeLabel(src: string): boolean {
  return Array.from(src.matchAll(/\|([^|\n]*)\|/g)).some(([, label]) => {
    const t = label.trim()
    if (t.startsWith('"') && t.endsWith('"')) return false
    return /[()]/.test(t)
  })
}

vi.mock('mermaid', () => ({
  default: {
    initialize: () => {},
    render: async (id: string, src: string) => {
      calls.push(src)
      // 'BOOM' 代表一个补引号救不回来的、不相干的语法错误 —— 用来验证「补引号也没用时
      // 要退回原始错误」那条分支,不是真的因为 BOOM 这个词有什么特殊含义。
      if (src.includes('BOOM')) throw new Error('Parse error on line 4:\n  ^^^')
      if (hasUnquotedParenPipeLabel(src)) throw new Error('Parse error on line 4:\n  ^^^')
      const div = document.createElement('div')
      div.id = 'd' + id
      document.body.append(div)
      return { svg: `<svg data-src="${src}"></svg>` }
    }
  }
}))

type Mod = typeof import('./mermaid')
let mermaid: Mod

beforeEach(async () => {
  calls = []
  document.body.innerHTML = ''
  vi.resetModules()
  mermaid = await import('./mermaid')
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('pipe 边标签裸括号兜底', () => {
  it('不加引号的标签画不出来时,自动补引号重试一次,画出来,作者的原文不变', async () => {
    const src = [
      'flowchart LR',
      '  B -->|onSweepFinished| C["forgetMisses()"]',
      '  C -->|.task(id:)| D["ItemThumbnail"]'
    ].join('\n')
    const r = await mermaid.mermaidSvg(src, false)
    expect(r.err, r.err).toBeUndefined()
    // 第一次用原文画(失败),第二次用补过引号的版本画(成功)—— 画了两次,不是一次。
    expect(calls).toHaveLength(2)
    expect(calls[0]).toBe(src)
    expect(calls[1]).toContain('|".task(id:)"|')
    // 调用方(desktop/mobile 两端挂 data-mermaid-src 用的)拿到的还是作者的原文。
    expect(r.svg).toContain(`data-src="${calls[1]}"`)
  })

  it('补完引号还是画不出来,报的是原始错误,不是改过源码之后的新错误', async () => {
    // 'BOOM' 模拟一个补引号也救不回来的、不相干的语法错误 —— 补完引号之后 BOOM 这个词
    // 照样留在源码里,retry 还是会炸。
    const src = 'flowchart LR\n  A -->|has(BOOMparen| B[x]'
    const r = await mermaid.mermaidSvg(src, false)
    expect(r.err).toBe('Parse error on line 4:')
    expect(calls).toEqual([src, src.replace('|has(BOOMparen|', '|"has(BOOMparen"|')])
  })

  it('已经加过引号的标签不重试,只画一次', async () => {
    const src = 'flowchart LR\n  A -->|"already quoted (ok)"| B[x]'
    const r = await mermaid.mermaidSvg(src, false)
    expect(r.err, r.err).toBeUndefined()
    expect(calls).toEqual([src])
  })

  it('没有括号的标签不触发兜底,只画一次', async () => {
    const src = 'flowchart LR\n  A -->|plain label| B[x]'
    const r = await mermaid.mermaidSvg(src, false)
    expect(r.err, r.err).toBeUndefined()
    expect(calls).toEqual([src])
  })
})
