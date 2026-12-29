import { describe, it, expect } from 'vitest'
import { parseMarkdownNoHtml } from './markdown'
import { parseMarkdown } from './markdown-desktop'

const chat = (md: string): string => parseMarkdown(md).replace(/\n/g, '')

describe('> [!NOTE] 提示块(md-gfm-extras.ts)', () => {
  it('五种类型,类名和标题照 GitHub;标记后面那个换行不变成 <br>', () => {
    for (const [k, title] of [['NOTE', 'Note'], ['tip', 'Tip'], ['Important', 'Important'], ['WARNING', 'Warning'], ['CAUTION', 'Caution']]) {
      expect(chat(`> [!${k}]\n> 正文`)).toBe(
        `<div class="markdown-alert markdown-alert-${k.toLowerCase()}"><p class="markdown-alert-title">${title}</p><p>正文</p></div>`
      )
    }
  })

  it('里面的 markdown 照常;多段也行', () => {
    expect(chat('> [!TIP]\n> **粗** 一\n>\n> 二')).toBe(
      '<div class="markdown-alert markdown-alert-tip"><p class="markdown-alert-title">Tip</p><p><strong>粗</strong> 一</p><p>二</p></div>'
    )
  })

  it('★ 不认的照旧是引用块:同一行带正文、未知类型、标记不在第一行', () => {
    expect(chat('> [!NOTE] 同一行')).toBe('<blockquote><p>[!NOTE] 同一行</p></blockquote>')
    expect(chat('> [!FOO]\n> x')).toMatch(/^<blockquote>/)
    expect(chat('> 先说\n> [!NOTE]')).toMatch(/^<blockquote>/)
  })

  it('文件预览那一档也认;手机那一档不认', () => {
    expect(parseMarkdown('> [!NOTE]\n> x', true)).toContain('markdown-alert-note')
    expect(parseMarkdownNoHtml('> [!NOTE]\n> x')).not.toContain('markdown-alert')
  })
})

describe('==高亮==', () => {
  it('切成 <mark>,一段里可以有好几处', () => {
    expect(chat('a ==甲== b ==乙 丙== c')).toBe('<p>a <mark>甲</mark> b <mark>乙 丙</mark> c</p>')
  })

  it('★ 比较式、代码里、空的都不碰', () => {
    expect(chat('若 a == b == c')).toBe('<p>若 a == b == c</p>')
    expect(chat('`x==y==z` 和 ====')).toBe('<p><code>x==y==z</code> 和 ====</p>')
    expect(chat('```\n==a==\n```')).toBe('<pre><code>==a==</code></pre>')
  })

  it('手机那一档不认', () => {
    expect(parseMarkdownNoHtml('==a==')).toBe('<p>==a==</p>\n')
  })
})
