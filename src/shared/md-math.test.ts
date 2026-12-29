import { describe, it, expect } from 'vitest'
import { parseMarkdown } from './markdown-desktop'

/** 聊天那一档(chatProcessor,秘书 / 方案 tab 用)。 */
const chat = (md: string): string => parseMarkdown(md).trim()

describe('公式的解析(md-math.ts)', () => {
  it('$$ 独占几行 = 块级公式', () => {
    expect(chat('$$\nE=mc^2\n$$')).toBe('<pre><code class="language-math math-display">E=mc^2</code></pre>')
  })

  it('一行里的 $$…$$ 和 \\(…\\) = 行内公式', () => {
    expect(chat('甲 $$a+b$$ 乙')).toBe('<p>甲 <code class="language-math math-inline">a+b</code> 乙</p>')
    expect(chat('设 \\(x^2\\) 为正')).toBe('<p>设 <code class="language-math math-inline">x^2</code> 为正</p>')
    expect(chat('\\(\\frac{1}{2}\\)')).toContain('<code class="language-math math-inline">\\frac{1}{2}</code>')
  })

  it('★ 单个 $ 不是公式:价钱写法原样', () => {
    expect(chat('价格 $5 到 $10')).toBe('<p>价格 $5 到 $10</p>')
  })

  it('\\(…\\) 里的 \\x 两个字一起算:`\\\\)` 不收尾', () => {
    expect(chat('\\(a \\\\) b\\)')).toContain('<code class="language-math math-inline">a \\\\) b</code>')
  })

  it('不认的几种,照 CommonMark 是转义后的括号', () => {
    expect(chat('\\(\\)')).toBe('<p>()</p>') // 空的
    expect(chat('\\\\(x\\)')).toBe('<p>\\(x)</p>') // 前面又一个 `\`,先被字符转义吃掉
    expect(chat('跨\\(a\nb\\)行')).not.toContain('math') // 跨行
    expect(chat('\\(a 没收尾')).toBe('<p>(a 没收尾</p>')
  })

  it('代码里的不算', () => {
    expect(chat('`\\(x\\)` 和 `$$y$$`')).toBe('<p><code>\\(x\\)</code> 和 <code>$$y$$</code></p>')
  })

  describe('md 文件预览那一档:单个 $ 认(对齐 GitHub),价钱写法挡掉', () => {
    const file = (md: string): string => parseMarkdown(md, true).trim()
    const INLINE = (tex: string): string => `<code class="language-math math-inline">${tex}</code>`

    it('★ $x$ = 行内公式;同一句在聊天那档还是字', () => {
      expect(file('设 $x^2$ 为正')).toBe(`<p>设 ${INLINE('x^2')} 为正</p>`)
      expect(chat('设 $x^2$ 为正')).toBe('<p>设 $x^2$ 为正</p>')
    })

    it('★ 价钱写法原样(收尾 $ 前是空白)', () => {
      expect(file('价格 $5 到 $10')).toBe('<p>价格 $5 到 $10</p>')
      expect(file('costs $5 and $10 total')).toBe('<p>costs $5 and $10 total</p>')
    })

    it('★ 开头 $ 后是空白 / 收尾 $ 后紧跟数字,都不算', () => {
      expect(file('a $ x$ b')).toBe('<p>a $ x$ b</p>')
      expect(file('从 $3$4 起')).toBe('<p>从 $3$4 起</p>')
    })

    it('退回一对之后,后面正经的公式照认', () => {
      expect(file('价格 $5 到 $10,而 $y$ 是公式')).toBe(`<p>价格 $5 到 $10,而 ${INLINE('y')} 是公式</p>`)
    })

    it('$$…$$ 行内 和 \\(…\\) 不受价钱判据影响(源码开头不是单个 $)', () => {
      expect(file('甲 $$ a $$ 乙')).toContain(INLINE('a'))
      expect(file('甲 \\( a \\) 乙')).toContain('math-inline')
    })
  })

  describe('$`…`$(GitHub / GitLab 的美元 + 反引号写法):两档都认', () => {
    const file = (md: string): string => parseMarkdown(md, true).trim()
    const INLINE = (tex: string): string => `<code class="language-math math-inline">${tex}</code>`

    it('★ 聊天档:并成一个行内公式,反引号不进 TeX', () => {
      expect(chat('甲 $`a^2+b^2`$ 乙')).toBe(`<p>甲 ${INLINE('a^2+b^2')} 乙</p>`)
    })

    it('★ 文件档:单 $ 配出来的那个剥掉反引号', () => {
      expect(file('甲 $`a^2+b^2`$ 乙')).toBe(`<p>甲 ${INLINE('a^2+b^2')} 乙</p>`)
    })

    it('★ 文件档:前面的价钱先被退回,后面露出来的 $`x`$ 照认', () => {
      expect(file('价格 $5 和 $`x`$')).toBe(`<p>价格 $5 和 ${INLINE('x')}</p>`)
    })

    it('双反引号包着的(里面有单反引号)', () => {
      expect(chat('$``a`b``$')).toBe(`<p>${INLINE('a`b')}</p>`)
    })

    it('不认:转义的 \\$、只有一边贴着 $、普通行内代码', () => {
      expect(chat('\\$`x`$')).toBe('<p>$<code>x</code>$</p>')
      expect(file('\\$`x`$')).toBe('<p>$<code>x</code>$</p>')
      expect(chat('a $`x` b')).toBe('<p>a $<code>x</code> b</p>')
      expect(chat('`x`')).toBe('<p><code>x</code></p>')
    })
  })

  it('文件预览那一档也认;手机那一档(parseMarkdownNoHtml)不认', async () => {
    expect(parseMarkdown('$$\nx\n$$', true)).toContain('math-display')
    const { parseMarkdownNoHtml } = await import('./markdown')
    expect(parseMarkdownNoHtml('$$\nx\n$$')).not.toContain('math')
    expect(parseMarkdownNoHtml('\\(x\\)')).toBe('<p>(x)</p>\n')
  })
})
