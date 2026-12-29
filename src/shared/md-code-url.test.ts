// remarkCodeUrlLinks —— 反引号里的 URL 可点。样本来自 2026-12-21 扫的历史会话(见 md-code-url.ts 文件头)。

import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { InlineCode, Link, Paragraph, PhrasingContent, Root } from 'mdast'
import { codeUrlHref, remarkCodeUrlLinks } from './md-code-url'

function para(md: string): PhrasingContent[] {
  const p = unified().use(remarkParse).use(remarkGfm).use(remarkCodeUrlLinks)
  return ((p.runSync(p.parse(md)) as Root).children[0] as Paragraph).children
}

describe('codeUrlHref', () => {
  it.each([
    ['http://devhost:8181', 'http://devhost:8181'],
    ['http://10.20.1.8:8182', 'http://10.20.1.8:8182'],
    ['https://tmsearch.uspto.gov/prod-v1-0-0/tmsearch', 'https://tmsearch.uspto.gov/prod-v1-0-0/tmsearch'],
    ['https://x.com/a?b=1&c=2#h', 'https://x.com/a?b=1&c=2#h'],
    ['localhost:8181', 'http://localhost:8181'],
    ['127.0.0.1:5180/index.html', 'http://127.0.0.1:5180/index.html'],
    ['  https://sbj.cnipa.gov.cn  ', 'https://sbj.cnipa.gov.cn']
  ])('认 %s', (raw, href) => {
    expect(codeUrlHref(raw)).toBe(href)
  })

  it.each([
    'curl http://127.0.0.1:8181/files/a.jpg', // 命令
    'POST https://dnspod.cloud.tencent.com/cgi/capi?action=CheckDomain',
    'GH_PROXY=https://gh-proxy.com/', // 赋值,不以协议开头
    'https://wanwang.aliyun.com/tlds/<后缀>', // 占位
    'http://<NAS IP>:8181',
    'https://api.x.com/users/{id}',
    'http://$HOST:8080',
    'https://*.example.com',
    'https://x.com/…',
    'http://[2408:8207::1]:7890',
    'devhost:8181', // 不带协议、不是本机
    '23.94.194.37:22',
    'https://git.你的域名', // 中文主机名 = 占位
    'https://example.com/d2', // 保留的示例域名
    'http://api.example.org/v1',
    'http://foo.test',
    'ftp://x.com/a', // 只认 http(s)
    'https://', // 没有主机
    'src/main/index.ts'
  ])('不认 %s', (raw) => {
    expect(codeUrlHref(raw)).toBeNull()
  })
})

describe('remarkCodeUrlLinks', () => {
  it('整段是地址的行内代码 → link 包着原来的 inlineCode(仍按代码样式画)', () => {
    const kids = para('服务在 `http://devhost:8181` 上')
    const link = kids[1] as Link
    expect(link.type).toBe('link')
    expect(link.url).toBe('http://devhost:8181')
    expect(link.children).toHaveLength(1)
    expect((link.children[0] as InlineCode).type).toBe('inlineCode')
    expect((link.children[0] as InlineCode).value).toBe('http://devhost:8181')
  })

  it('命令 / 占位的行内代码原样不动', () => {
    const kids = para('跑 `curl http://127.0.0.1:8181/a` 或打开 `http://<NAS IP>:8181`')
    expect(kids.filter((k) => k.type === 'link')).toHaveLength(0)
    expect(kids.filter((k) => k.type === 'inlineCode')).toHaveLength(2)
  })

  it('已经在链接里的不再套一层', () => {
    const kids = para('[`http://a.com`](http://b.com)')
    const link = kids[0] as Link
    expect(link.url).toBe('http://b.com')
    expect(link.children[0].type).toBe('inlineCode')
  })

  it('加粗里的、表格里的也认', () => {
    const strong = para('**`http://a.com/x`**')[0] as { children: PhrasingContent[] }
    expect((strong.children[0] as Link).url).toBe('http://a.com/x')
    const p = unified().use(remarkParse).use(remarkGfm).use(remarkCodeUrlLinks)
    const t = p.runSync(p.parse('| a | b |\n|---|---|\n| `localhost:6080` | x |')) as Root
    expect(JSON.stringify(t)).toContain('"url":"http://localhost:6080"')
  })

  it('代码块里的 URL 不动', () => {
    const p = unified().use(remarkParse).use(remarkGfm).use(remarkCodeUrlLinks)
    const t = p.runSync(p.parse('```\nhttp://a.com\n```')) as Root
    expect(t.children[0].type).toBe('code')
  })
})

describe('接线:秘书 / 方案那档认,md 文件预览不认', () => {
  it('parseMarkdown(聊天那档)吐出 <a><code>', async () => {
    const { parseMarkdown } = await import('./markdown-desktop')
    expect(parseMarkdown('服务在 `http://devhost:8181` 上')).toContain(
      '<a href="http://devhost:8181"><code>http://devhost:8181</code></a>'
    )
  })

  it('parseMarkdown(source=true,文件预览)原样是代码', async () => {
    const { parseMarkdown } = await import('./markdown-desktop')
    const html = parseMarkdown('服务在 `http://devhost:8181` 上', true)
    expect(html).toContain('<code>http://devhost:8181</code>')
    expect(html).not.toContain('<a ')
  })
})
