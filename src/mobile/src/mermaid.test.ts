// @vitest-environment jsdom
//
// ```mermaid → 一张图,手机端这一半。这里钉五件"错了不报错、只表现成手机上看不到图"的事:
//  ① 交给 mermaid 的源码里 `<` 必须是 `<` —— 2026-12-16 之前 md.ts 解析前把它转成 `&lt;`,
//     类图/`<br/>` 一个都画不出来,而屏幕上只有一句 `Parse error on line 2`;
//  ② 流式那条消息(`.is-run`)里一个都不碰 —— 连那 683kB 的 chunk 都不许去拉;
//  ③ 换上去的那张图身上带着源码,不然旁边那颗复制键点了粘出来是空的;
//  ④ 画不出来时**保留代码块** + 一行红字(而不是把内容弄丢);
//  ⑤ 慢渲染回来时那些节点可能早就被换掉了 —— 不能往已经离开文档的 DOM 上写。
//
// `mermaidSvg` 在这儿是桩:真跑一次要拉进整个 mermaid(它还必须有真布局才量得出文字宽度,
// jsdom 里量出来的全是 0)。「图画得对不对」由肉眼和电脑端那份共用代码保证,这里只管
// 「把图塞回这段 DOM 里」那一半 —— 而那一半正是两端唯一不同的地方。

import { describe, it, expect, vi, beforeEach } from 'vitest'

const svgOf = vi.fn<(src: string, dark: boolean) => { svg: string; err: string }>(() => ({
  svg: '<svg data-fake="1"></svg>',
  err: ''
}))

vi.mock('@shared/mermaid', () => ({
  mermaidSvg: (src: string, dark: boolean) => Promise.resolve(svgOf(src, dark))
}))

import { hydrateMermaid } from './mermaid'
import { mdHtml } from './md'
import { wireCopy } from './copy'

/** 把一段 markdown 走**真的** mdHtml 铺进 DOM —— 转义那条链路只有真跑一遍才算数。 */
function mount(md: string, cls = ''): HTMLElement {
  document.body.innerHTML = `<div class="md ${cls}">${mdHtml(md)}</div>`
  return document.body.firstElementChild as HTMLElement
}

const fence = (src: string): string => '```mermaid\n' + src + '\n```'

beforeEach(() => {
  svgOf.mockClear()
  svgOf.mockImplementation(() => ({ svg: '<svg data-fake="1"></svg>', err: '' }))
})

describe('hydrateMermaid', () => {
  // ★ 这条是整份测试的地基:证明"从 markdown 原文到喂给 mermaid 的那个字符串"整条链路上
  //   `<` 活下来了。md.ts 那道过滤要是又在字符层面转义 `<`,拿到的就是字面的 `&lt;`。
  it('喂给 mermaid 的是原样源码', async () => {
    const root = mount(fence('classDiagram\n  Animal <|-- Duck'))
    // DOM 里的代码块本身就得是原样 —— 那颗复制键和这张图读的是同一段字。
    expect(root.querySelector('code.language-mermaid')?.textContent).toContain('Animal <|-- Duck')
    await hydrateMermaid(root)
    expect(svgOf).toHaveBeenCalledTimes(1)
    // 末尾那个 `\n` 是围栏自带的(marked 的 `code` token 就是这样),mermaid 不在意 ——
    // 但这里写成逐字相等而不是 `toContain`:这条断言的全部价值就在"一个字符都没走样"。
    expect(svgOf.mock.calls[0][0]).toBe('classDiagram\n  Animal <|-- Duck\n')
  })

  it('画出来的图换掉 pre,复制键留在原地', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'))
    await hydrateMermaid(root)
    expect(root.querySelector('pre')).toBeNull()
    const fig = root.querySelector('.md-mermaid') as HTMLElement
    expect(fig.querySelector('svg')).not.toBeNull()
    // 外面那层要标出来:图不需要代码块那身等宽底色和内边距。
    expect(fig.parentElement?.classList.contains('codeblock--mermaid')).toBe(true)
    // 那颗键还在,而且还是图的兄弟(copy.ts 靠 parentElement 找源码)。
    expect(fig.parentElement?.querySelector('[data-copy="code"]')).not.toBeNull()
  })

  it('源码留在图身上,复制键点下去拿得到', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'))
    await hydrateMermaid(root)
    expect((root.querySelector('.md-mermaid') as HTMLElement).dataset.mermaidSrc).toBe('flowchart LR\n  A --> B\n')

    // 真按一下 —— "点了复制粘出来是空的"这种错,只有走完 copy.ts 那条委托才看得见。
    const wrote: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (t: string) => (wrote.push(t), Promise.resolve()) }
    })
    wireCopy(root, () => undefined)
    ;(root.querySelector('[data-copy="code"]') as HTMLElement).click()
    await Promise.resolve()
    expect(wrote).toEqual(['flowchart LR\n  A --> B\n'])
  })

  // ★ 她一边写你一边收,`flowchart LR\n A --` 这种残缺中间态每个 token 都会经过一次。
  //   判据不是"画错了没有",是**一次都不许调到画图那一步**(调了就等于在流式中途去拉
  //   那个 chunk)。
  it('流式那条消息里的一个都不碰', async () => {
    const root = mount(fence('flowchart LR\n  A --'), 'is-run')
    await hydrateMermaid(root)
    expect(svgOf).not.toHaveBeenCalled()
    expect(root.querySelector('pre')).not.toBeNull()
    expect(root.querySelector('.md-mermaid')).toBeNull()
  })

  it('落定之后再画就画了', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'), 'is-run')
    await hydrateMermaid(root)
    expect(svgOf).not.toHaveBeenCalled()
    root.classList.remove('is-run')
    await hydrateMermaid(root)
    expect(root.querySelector('.md-mermaid')).not.toBeNull()
  })

  // 99% 的重画里没有图,不该为它们付一次 dynamic import 的钱。
  it('没有 mermaid 块时一步都不走', async () => {
    const root = mount('```js\nconsole.log(1)\n```\n\n普通一段话')
    await hydrateMermaid(root)
    expect(svgOf).not.toHaveBeenCalled()
    expect(root.querySelector('pre')).not.toBeNull()
  })

  it('几块就画几块', async () => {
    const root = mount(fence('flowchart LR\n  A --> B') + '\n\n中间一段\n\n' + fence('sequenceDiagram\n  A->>B: hi'))
    await hydrateMermaid(root)
    expect(svgOf).toHaveBeenCalledTimes(2)
    expect(root.querySelectorAll('.md-mermaid')).toHaveLength(2)
  })

  // ★ 画不出来时**内容不能丢** —— 源码留着,人还能自己复制出去看。
  it('画不出来:留着代码块,补一行红字', async () => {
    svgOf.mockImplementation(() => ({ svg: '', err: 'Parse error on line 2' }))
    const root = mount(fence('flowchart LR\n  A -->'))
    await hydrateMermaid(root)
    expect(root.querySelector('pre')).not.toBeNull()
    expect(root.querySelector('.md-mermaid')).toBeNull()
    expect(root.querySelector('.md-mermaid-err')?.textContent).toContain('Parse error on line 2')
  })

  // 对话那块每来一个 token 就重画一次,红字会一次次往上摞成一堵墙。
  it('同一块画不出来,红字只有一行', async () => {
    svgOf.mockImplementation(() => ({ svg: '', err: 'boom' }))
    const root = mount(fence('flowchart LR\n  A -->'))
    await hydrateMermaid(root)
    await hydrateMermaid(root)
    await hydrateMermaid(root)
    expect(root.querySelectorAll('.md-mermaid-err')).toHaveLength(1)
  })

  // ★ 慢渲染回来时那一行可能已经被 syncRows 换掉了 —— 往那儿写等于把图画进一段没人看的 DOM,
  //   而更糟的一种是把它写回**新的**那一行(内容对不上)。
  it('这次调用已经不算数了就不写 DOM', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'))
    await hydrateMermaid(root, () => false)
    expect(root.querySelector('pre')).not.toBeNull()
    expect(root.querySelector('.md-mermaid')).toBeNull()
  })

  it('节点已经离开文档就不写', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'))
    root.remove()
    await hydrateMermaid(root)
    expect(root.querySelector('pre')).not.toBeNull()
  })

  // 空的围栏(```mermaid 后面什么都没有)在流式里必然会出现一瞬间。
  it('空源码不去画', async () => {
    const root = mount('```mermaid\n\n```')
    await hydrateMermaid(root)
    expect(svgOf).not.toHaveBeenCalled()
  })

  it('画过一遍之后再调不会重画', async () => {
    const root = mount(fence('flowchart LR\n  A --> B'))
    await hydrateMermaid(root)
    await hydrateMermaid(root)
    // 第二次已经没有 `pre > code.language-mermaid` 了 —— 图不是代码块。
    expect(svgOf).toHaveBeenCalledTimes(1)
  })
})
