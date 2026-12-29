// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { parseMarkdown } from '../../shared/markdown-desktop'
import { renderMathIn, texToHtml } from './math-render'

function host(md: string): HTMLElement {
  const h = document.createElement('div')
  h.innerHTML = parseMarkdown(md, true)
  return h
}

describe('KaTeX 排版(math-render.ts)', () => {
  it('块级 / 行内 / ```math 都换成排好的式子,源码留在 data-tex', () => {
    const h = host('设 \\(x^2\\) 为正。\n\n$$\n\\frac{a}{b}\n$$\n\n```math\n\\sqrt{2}\n```\n')
    renderMathIn(h, () => true)
    const inl = h.querySelector('p > span.md-math--inline')
    expect(inl?.getAttribute('data-tex')).toBe('x^2')
    expect(inl?.querySelector('.katex')).toBeTruthy()
    const blocks = [...h.querySelectorAll(':scope > div.md-math--display')]
    expect(blocks.map((b) => b.getAttribute('data-tex'))).toEqual(['\\frac{a}{b}', '\\sqrt{2}\n'])
    expect(blocks[0].querySelector('.katex-display')).toBeTruthy()
    expect(h.querySelector('pre, code.language-math')).toBeNull()
  })

  it('★ 排不出来的原样留着(还是代码),块级的上面挂一行原因,不吞内容', () => {
    const h = host('$$\n\\frac{a\n$$\n\n行内 \\(\\badcmd\\) 完')
    renderMathIn(h, () => true)
    expect(h.querySelector(':scope > .md-math-err')?.textContent).toMatch(/^公式排不出来:/)
    expect(h.querySelector('pre > code.language-math')?.textContent).toBe('\\frac{a')
    const inl = h.querySelector('p > code.math-inline')
    expect(inl?.textContent).toBe('\\badcmd')
    expect(inl?.getAttribute('title')).toMatch(/^公式排不出来:/)
    // 再跑一遍(主题切换后 effect 会重跑)提示不叠第二条
    renderMathIn(h, () => true)
    expect(h.querySelectorAll('.md-math-err')).toHaveLength(1)
  })

  it('trust 关着:\\href 这类往 DOM 塞链接的命令不认', () => {
    // 源码会原样出现在 MathML 的 <annotation> 里(那是文本),要查的是有没有生成链接元素
    for (const tex of ['\\href{javascript:alert(1)}{x}', '\\href{https://a.com}{x}', '\\url{https://a.com}']) {
      const html = texToHtml(tex, false).html ?? ''
      expect(html, tex).not.toMatch(/<a[\s>]|href=/)
    }
  })

  it('公式里夹中文不算错(strict: false)', () => {
    expect(texToHtml('面积 = \\pi r^2', false).html).toBeTruthy()
  })
})
