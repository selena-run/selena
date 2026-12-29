// @vitest-environment jsdom
//
// 聊天时间线里「图画不出来」到底说不说 —— 这份钉的是**那张判定表**,不是渲染结果。
//
// 为什么值得单独钉:2026-10-12 用户报「会话中的图没有渲染,显示成了代码」,查下来根因是
// `MermaidFigure` 把 `r.err` 直接扔了(`if (!live || !r.svg) return`),界面上**一个字的
// 线索都没有** —— 最后是靠 jsdom 里跑 `mermaid.parse()` 才隔离出是标签里的裸方括号。
// 现在改成会说了,但"会说"有两条必须同时成立的闸,而且两条都是**看不见的失效**:
//   · 漏了 `MdStreaming` ⇒ 流式中每个残缺 token 闪一行红字(退化成噪音);
//   · 漏了 `declared` ⇒ 对着一段作者根本没说是图的纯文本报一个不存在的故障。
// 两条退化在类型上都成立、跑起来也不抛,只有盯着这张表才拦得住。
//
// 照 md-link-click.test.tsx 的路子:文件级 jsdom + 真挂载 + act(),不引 testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// ⚠️ `vi.hoisted`:ui-shared 在**模块加载那一刻**就读 `window.api.platform`(kbRef 的初值),
// 而 ESM 的 import 全排在 beforeEach 前面 —— 晚一步整个文件都 import 不进来。
const { mermaidSvg, svgbobSvg } = vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = { platform: 'darwin' }
  return { mermaidSvg: vi.fn(), svgbobSvg: vi.fn() }
})

// 两个模块都是组件里 `import()` 动态加载的 —— vi.mock 照样拦得住。
// 真货一个都不能进来:mermaid 本体 2.8 MB,svgbob 那边还要走 IPC 问主进程。
vi.mock('./mermaid-blocks', () => ({
  mermaidSvg,
  // 同步查询口:返回 null = "这张图没画过",组件于是走异步那条路。
  mermaidSvgReady: () => null
}))
vi.mock('./svgbob-blocks', () => ({ svgbobSvg }))

const { MdStreaming, MermaidFigure, SvgbobFigure } = await import('./ui-shared')

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.clearAllMocks()
})

/** 挂上去,再把动态 import + promise 那两拍都冲干净。 */
async function mount(node: React.ReactNode): Promise<void> {
  await act(async () => {
    root.render(node)
    // `import()` 一拍 + `.then()` 一拍 + setState 一拍 —— 一次 flush 不够。
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })
}

const FALLBACK = <pre data-testid="src">源码</pre>

describe('MermaidFigure:画不出来时的提示', () => {
  it('封口之后挂红字,文案和 md 预览那条路逐字一样', async () => {
    mermaidSvg.mockResolvedValue({ err: 'Parse error on line 3:' })
    await mount(<MermaidFigure src="flowchart LR\n A[x[].y]" fallback={FALLBACK} />)

    const tip = host.querySelector('.md-mermaid-err')
    expect(tip?.textContent).toBe('mermaid 画不出来:Parse error on line 3:')
    // ⚠️ 提示是**加**上去的,代码块必须还在 —— 用户要的是「降级为源代码显示,但给个提示」。
    expect(host.querySelector('[data-testid="src"]')).not.toBeNull()
  })

  it('流式中途一个字都不说', async () => {
    mermaidSvg.mockResolvedValue({ err: 'Parse error on line 1:' })
    await mount(
      <MdStreaming.Provider value={true}>
        <MermaidFigure src="flowchart LR\n A --" fallback={FALLBACK} />
      </MdStreaming.Provider>
    )

    expect(host.querySelector('.md-mermaid-err')).toBeNull()
    expect(host.querySelector('[data-testid="src"]')).not.toBeNull()
  })

  it('画出来了就没有提示', async () => {
    mermaidSvg.mockResolvedValue({ svg: '<svg id="ok"></svg>' })
    await mount(<MermaidFigure src="flowchart LR\n A --> B" fallback={FALLBACK} />)

    expect(host.querySelector('.md-mermaid-err')).toBeNull()
    expect(host.querySelector('.md-mermaid svg#ok')).not.toBeNull()
  })
})

describe('SvgbobFigure:画不出来时的提示', () => {
  it('作者自己写了 ```svgbob ⇒ 封口后挂灰字', async () => {
    svgbobSvg.mockResolvedValue({ skip: '内容比框宽' })
    await mount(<SvgbobFigure src="+---+" declared={true} fallback={FALLBACK} />)

    expect(host.querySelector('.md-svgbob-skip')?.textContent).toBe('这张图没画成:内容比框宽')
  })

  it('我们自己探出来的(declared=false)⇒ 永远不吭声', async () => {
    svgbobSvg.mockResolvedValue({ skip: '内容比框宽' })
    await mount(<SvgbobFigure src="+---+" declared={false} fallback={FALLBACK} />)

    // 作者压根没说这是图,是我们自作主张拿它当图试画的。
    // 自作主张失败时报一行"这张图没画成",等于对着一段本来就该是代码块的文本报假故障。
    expect(host.querySelector('.md-svgbob-skip')).toBeNull()
    expect(host.querySelector('[data-testid="src"]')).not.toBeNull()
  })

  it('流式中途不吭声,哪怕是声明过的', async () => {
    svgbobSvg.mockResolvedValue({ skip: '内容比框宽' })
    await mount(
      <MdStreaming.Provider value={true}>
        <SvgbobFigure src="+---+" declared={true} fallback={FALLBACK} />
      </MdStreaming.Provider>
    )

    expect(host.querySelector('.md-svgbob-skip')).toBeNull()
  })
})
