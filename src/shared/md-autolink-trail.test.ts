// remarkFixAutolinkTrail —— 字面自动链接吞掉紧跟的中文说明文字这个洞。
//
// 重心在**复现用户报的那条**(URL 后面无空格直接跟中文,見 md-autolink-trail.ts 文件头),
// 然后钉住不该动的几种:显式 `[text](url)` 语法、URL 和后面文字之间本来就有空格的、以及
// 纯 ASCII 收尾没有任何非 ASCII 尾巴的。

import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { Link, Paragraph, PhrasingContent, Root, Text } from 'mdast'
import { remarkFixAutolinkTrail } from './md-autolink-trail'

function tree(md: string): Root {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFixAutolinkTrail)
  return processor.runSync(processor.parse(md)) as Root
}

/** 拿到第一段(paragraph)底下的顶层 children,免得每条用例都手写这串路径。 */
function paraChildren(root: Root): PhrasingContent[] {
  return (root.children[0] as Paragraph).children
}

describe('remarkFixAutolinkTrail', () => {
  it('★ 用户报的那条:URL 后面无空格直接跟中文说明,截断到 URL 本身', () => {
    const md = '预览稿链接不变:https://claude.ai/code/artifact/506769d5-5100-47ab-af04-77f118d055d0（第③屏「兴趣图谱」）。'
    const kids = paraChildren(tree(md))
    const link = kids.find((k: PhrasingContent) => k.type === 'link') as Link | undefined
    expect(link?.url).toBe('https://claude.ai/code/artifact/506769d5-5100-47ab-af04-77f118d055d0')
    expect((link?.children[0] as Text).value).toBe(link?.url)
    // 被砍下来的尾巴退回成 link 后面紧跟的纯文本,不再是链接的一部分。
    const linkIdx = kids.indexOf(link as Link)
    const after = kids[linkIdx + 1] as Text
    expect(after.type).toBe('text')
    expect(after.value).toBe('（第③屏「兴趣图谱」）。')
  })

  it('`www.` 开头的字面自动链接同样按 URL 本身截断', () => {
    const kids = paraChildren(tree('见 www.example.com你好'))
    const link = kids.find((k: PhrasingContent) => k.type === 'link') as Link | undefined
    expect(link?.url).toBe('http://www.example.com')
    expect((link?.children[0] as Text).value).toBe('www.example.com')
  })

  it('URL 和后面文字之间本来就有空格 —— 不该有尾巴可砍,link 后面不多出节点', () => {
    const kids = paraChildren(tree('见 https://example.com/a 你好'))
    const link = kids.find((k: PhrasingContent) => k.type === 'link') as Link | undefined
    expect(link?.url).toBe('https://example.com/a')
    const linkIdx = kids.indexOf(link as Link)
    // 中间那个空格本来就是普通文本节点,不是我们的插入物。
    expect((kids[linkIdx + 1] as Text).value.startsWith(' ')).toBe(true)
  })

  it('纯 ASCII 收尾,没有非 ASCII 尾巴 —— 原样不动', () => {
    const kids = paraChildren(tree('见 https://example.com/a?b=1.'))
    const link = kids.find((k: PhrasingContent) => k.type === 'link') as Link | undefined
    // GFM 自己的 ASCII 拖尾表已经把结尾的 `.` 摘出去了,这条链接本来就是对的。
    expect(link?.url).toBe('https://example.com/a?b=1')
  })

  it('★ 2026-12-16 demo-dispatcher 那条:`**URL**《…` —— 链接到 URL 为止,两个 ** 配成加粗', () => {
    const md =
      '飞书文档已经建好：**https://example.feishu.cn/docx/fake-doc-token-0000**《demo-dispatcher 端到端测试报告》，用你'
    const kids = paraChildren(tree(md))
    expect(kids.map((k) => k.type)).toEqual(['text', 'strong', 'text'])
    expect((kids[0] as Text).value).toBe('飞书文档已经建好：')
    const strong = kids[1] as { children: PhrasingContent[] }
    expect(strong.children).toHaveLength(1)
    const link = strong.children[0] as Link
    expect(link.type).toBe('link')
    expect(link.url).toBe('https://example.feishu.cn/docx/fake-doc-token-0000')
    expect((link.children[0] as Text).value).toBe(link.url)
    expect((kids[2] as Text).value).toBe('《demo-dispatcher 端到端测试报告》，用你')
  })

  it('尾巴以 ASCII 收尾、中间夹着中文 —— 从第一个非 ASCII 处切', () => {
    const kids = paraChildren(tree('见 https://example.com/a。下一步跑 test 再看'))
    const link = kids.find((k) => k.type === 'link') as Link
    expect(link.url).toBe('https://example.com/a')
    expect((kids[kids.indexOf(link) + 1] as Text).value).toBe('。下一步跑 test 再看')
  })

  it('切点前的 ASCII 拖尾标点(. 和 _)也摘掉,带括号的 URL 括号配平的保留', () => {
    const a = paraChildren(tree('见 https://example.com/a.中文')).find((k) => k.type === 'link') as Link
    expect(a.url).toBe('https://example.com/a')
    const b = paraChildren(tree('见 https://en.wikipedia.org/wiki/Foo_(bar)中文')).find((k) => k.type === 'link') as Link
    expect(b.url).toBe('https://en.wikipedia.org/wiki/Foo_(bar)')
  })

  it('URL 文字里的 _ / * 不会被重解析成强调', () => {
    const kids = paraChildren(tree('见 https://x.com/a_b_c*d*e中文'))
    const link = kids.find((k) => k.type === 'link') as Link
    expect(link.url).toBe('https://x.com/a_b_c*d*e')
    expect(link.children).toHaveLength(1)
    expect((link.children[0] as Text).value).toBe('https://x.com/a_b_c*d*e')
  })

  it('被吞的尾巴里还藏着第二条 URL —— 两条都切对', () => {
    const kids = paraChildren(tree('https://a.com/x（旧）https://b.com/y（新）'))
    const links = kids.filter((k) => k.type === 'link') as Link[]
    expect(links.map((l) => l.url)).toEqual(['https://a.com/x', 'https://b.com/y'])
  })

  it('代码里的 URL 不动', () => {
    const root = tree('`https://x.com/a**中文**`')
    const code = paraChildren(root)[0]
    expect(code.type).toBe('inlineCode')
    expect((code as { value: string }).value).toBe('https://x.com/a**中文**')
  })

  it('★ 2026-12-21 dev server 那条:`**URL**(dev …` —— 吞进去的尾巴全是 ASCII,也切在收尾 ** 处', () => {
    const md = '预览地址是 **http://127.0.0.1:5180/**(dev server 还在后台跑)。'
    const kids = paraChildren(tree(md))
    expect(kids.map((k) => k.type)).toEqual(['text', 'strong', 'text'])
    const link = (kids[1] as { children: PhrasingContent[] }).children[0] as Link
    expect(link.url).toBe('http://127.0.0.1:5180/')
    expect((link.children[0] as Text).value).toBe('http://127.0.0.1:5180/')
    expect((kids[2] as Text).value).toBe('(dev server 还在后台跑)。')
  })

  it('加粗不紧贴 URL(`**地址 URL**(…`)也切;~~ 同理', () => {
    const a = paraChildren(tree('**地址 http://x.com/a**(备注) 完'))
    expect(a[0].type).toBe('strong')
    const link = (a[0] as { children: PhrasingContent[] }).children.find((k) => k.type === 'link') as Link
    expect(link.url).toBe('http://x.com/a')
    const b = paraChildren(tree('~~http://x.com/old~~(已废) 完'))
    expect(b[0].type).toBe('delete')
    expect(((b[0] as { children: PhrasingContent[] }).children[0] as Link).url).toBe('http://x.com/old')
  })

  it('单个 * / _ 只在链接紧前面有同样的开头符时才切;URL 里的 _ 平时不动', () => {
    const a = paraChildren(tree('*http://x.com/a*(备注) 完'))
    expect(a[0].type).toBe('emphasis')
    expect(((a[0] as { children: PhrasingContent[] }).children[0] as Link).url).toBe('http://x.com/a')
    const b = paraChildren(tree('见 https://x.com/a_b_c(x) 完')).find((k) => k.type === 'link') as Link
    expect(b.url).toBe('https://x.com/a_b_c(x)')
  })

  it('全 ASCII 的字面链接(标准 GFM 行为)不改写', () => {
    const kids = paraChildren(tree('**https://x.com/a** done'))
    expect(kids[0].type).toBe('strong')
    expect(((kids[0] as { children: PhrasingContent[] }).children[0] as Link).url).toBe('https://x.com/a')
  })

  it('显式 `[text](url)` 语法不碰 —— 就算 text 和 url 长得一样', () => {
    const md = '[https://example.com/你好](https://example.com/你好)'
    const kids = paraChildren(tree(md))
    expect(kids).toHaveLength(1)
    const link = kids[0] as Link
    expect(link.url).toBe('https://example.com/你好')
  })
})
