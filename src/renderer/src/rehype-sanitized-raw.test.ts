// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import DOMPurify from 'dompurify'
import { CHAT_REMARK_PLUGINS, chatRemarkPlugins } from './md-chat-remark'
import { rehypeSanitizedRaw } from './rehype-sanitized-raw'
import { rehypeFileMentions } from './file-mentions'
import { parseMarkdown } from '../../shared/markdown-desktop'

/** 和 chat-views.tsx 的时间线同一套插件(MD_COMPONENTS 不影响这里要钉的东西)。 */
function timeline(md: string): string {
  return renderToStaticMarkup(
    createElement(ReactMarkdown, {
      remarkPlugins: chatRemarkPlugins(md),
      rehypePlugins: [rehypeSanitizedRaw, rehypeFileMentions],
      children: md
    })
  )
}

/** 秘书 / 方案 tab 那一档(ui-shared.tsx 的 renderMarkdown)。 */
function butler(md: string): string {
  return DOMPurify.sanitize(parseMarkdown(md))
}

/** 只比较 DOM 结构:两边序列化器的空白、自闭合写法不同,不算差别。 */
function norm(html: string): string {
  const d = document.createElement('div')
  d.innerHTML = html
  const walk = (n: Node): string => {
    if (n.nodeType === 3) return (n.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (n.nodeType !== 1) return ''
    const el = n as Element
    const attrs = [...el.attributes].map((a) => `${a.name}=${a.value}`).sort().join(',')
    const kids = [...el.childNodes].map(walk).filter(Boolean).join('')
    return `<${el.tagName.toLowerCase()}${attrs ? ' ' + attrs : ''}>${kids}</>`
  }
  return [...d.childNodes].map(walk).filter(Boolean).join('')
}

describe('时间线原始 HTML 画成标签,过滤口径和秘书 / 方案 tab 一样', () => {
  it('容器型 <details> 跨好几个 raw 节点也嵌得对,里面的 markdown 照常解析', () => {
    const out = timeline('<details>\n<summary>点开</summary>\n\n**粗**\n\n</details>')
    const d = document.createElement('div')
    d.innerHTML = out
    const details = d.querySelector('details')
    expect(details?.querySelector('summary')?.textContent).toBe('点开')
    expect(details?.querySelector('p > strong')?.textContent).toBe('粗')
  })

  it('行内标签:<kbd>/<sub>/<u>/<br> 都是真元素,不是字面文字', () => {
    const out = timeline('按 <kbd>⌘</kbd> 键,H<sub>2</sub>O,<u>下划</u>,甲<br>乙')
    expect(out).toContain('<kbd>⌘</kbd>')
    expect(out).toContain('<sub>2</sub>')
    expect(out).toContain('<u>下划</u>')
    expect(out).not.toContain('&lt;')
  })

  it('★ 危险的摘掉:script、on* 事件、javascript: 链接', () => {
    const out = timeline('<img src="x" onerror="alert(1)">\n\n<script>alert(2)</script>\n\n<a href="javascript:alert(3)">点</a>')
    expect(out).not.toMatch(/onerror|<script|alert\(2\)|javascript:/i)
    expect(out).toContain('<img src="x"')
    expect(out).toContain('>点</a>')
  })

  it('★ 和秘书那一档逐结构一致(含 style 属性、表格、嵌套 markdown)', () => {
    const cases = [
      '<div style="color:red">红</div>',
      '<details open><summary>s</summary>\n\n- a\n- b\n\n</details>',
      '| a | b |\n| - | - |\n| <b>x</b> | <i>y</i> |',
      '<table><tr><td>1</td></tr></table>',
      '<a href="https://x.com" title="t">x</a> 和 <span onclick="x()">y</span>'
    ]
    for (const md of cases) expect(norm(timeline(md)), md).toBe(norm(butler(md)))
  })

  it('没有 HTML 的消息原样放过(不转那一圈,文件名标记照打)', () => {
    const out = timeline('看 `src/a.ts` 这个文件\n\n```ts\nconst a: Array<T> = []\n```')
    expect(out).toContain('data-file-path="src/a.ts"')
    expect(out).toContain('Array&lt;T&gt;')
  })

  it('有 HTML 的消息里,文件名标记照打(插件顺序:先过滤再标)', () => {
    const out = timeline('<b>注意</b> 看 `src/a.ts`')
    expect(out).toContain('<b>注意</b>')
    expect(out).toContain('data-file-path="src/a.ts"')
  })

  it('代码里的 `<` 不是 HTML,原样是字', () => {
    const out = timeline('行内 `<div>` 和\n\n```html\n<script>x</script>\n```')
    expect(out).toContain('<code>&lt;div&gt;</code>')
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;')
  })
})

// 2026-12-17:聊天里认 front matter(闸是 shared/markdown.ts 的 looksLikeFrontmatter)。
describe('front matter —— 时间线和秘书同一道闸', () => {
  const fm = '---\nname: foo\ndescription: 一段说明\n---\n\n# 正文'

  it('★ 时间线:过了闸画成 yaml 代码块,不是 hr + 假 h2', () => {
    const html = timeline(fm)
    expect(html).toContain('<pre><code class="language-yaml">name: foo\ndescription: 一段说明\n</code></pre>')
    expect(html).not.toContain('<hr')
    expect(html).not.toContain('<h2')
  })

  it('秘书那边同样认(class 多一个 md-frontmatter,样式表里没有单给它的规则)', () => {
    expect(butler(fm)).toContain('<pre class="md-frontmatter"><code class="language-yaml">name: foo')
  })

  it('★ 过不了闸:时间线的输出和完全不带 front matter 插件时逐字节相同', () => {
    const md = '---\n**总结**:改了三处\n---\n后文'
    const plain = renderToStaticMarkup(
      createElement(ReactMarkdown, { remarkPlugins: CHAT_REMARK_PLUGINS, rehypePlugins: [rehypeSanitizedRaw, rehypeFileMentions], children: md })
    )
    expect(timeline(md)).toBe(plain)
    expect(plain).toContain('<hr/>')
    expect(plain).toContain('<h2>')
  })
})

// 2026-12-17:上下标 / emoji 短码(md-subsup-emoji.ts),时间线那份清单和秘书那份要一致。
describe('上下标 / emoji —— 时间线和秘书同一套', () => {
  it('★ 时间线画出 sub / sup / emoji', () => {
    const html = timeline('H~2~O、2^10^、好 :+1:')
    expect(html).toContain('H<sub>2</sub>O')
    expect(html).toContain('2<sup>10</sup>')
    expect(html).toContain('好 👍')
  })

  it('和秘书那一档逐结构一致(正例 + 不该认的)', () => {
    for (const md of ['H~2~O、2^10^、好 :+1:', '3~5天和7~9天', 'x^2+y^2', '10:30:45', '~~删~~ 和 CO~2~']) {
      expect(norm(timeline(md)), md).toBe(norm(butler(md)))
    }
  })
})

