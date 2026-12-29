import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '' } }))

import { AI_RE, mergeNews, parseRss } from './recommend-news'

// 两份样本照 2026-11-27 实抓的 qbitai.com/feed、infoq.cn/feed 结构裁的。
const QBITAI = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>量子位</title><link>https://www.qbitai.com</link>
<item>
  <title>DeepSeek APP突然更新账单，网友：要收费了？</title>
  <link>https://www.qbitai.com/2026/11/513305.html</link>
  <dc:creator><![CDATA[文婷]]></dc:creator>
  <pubDate>Fri, 27 Nov 2026 07:29:10 +0000</pubDate>
  <description><![CDATA[网页App双端亮出聊天账单]]></description>
</item>
<item>
  <title><![CDATA[刚刚，首个带跨任务空间记忆的原生基模开源！]]></title>
  <link>https://www.qbitai.com/2026/11/513227.html</link>
  <pubDate>Fri, 27 Nov 2026 07:01:20 +0000</pubDate>
</item>
<item><title>没有链接的条目</title><pubDate>Fri, 27 Nov 2026 06:00:00 +0000</pubDate></item>
</channel></rss>`

const INFOQ = `<rss version="2.0"><channel><title>InfoQ</title>
<item>
  <title>给 AI 编码智能体装上知识库，反而更费 Token？</title>
  <link>https://www.infoq.cn/article/Ql4G?utm_source=rss&amp;utm_medium=article</link>
  <description>&lt;div align=&#39;right&#39;&gt;点击查看原文&lt;/div&gt;</description>
  <pubDate>Fri, 27 Nov 2026 15:00:00 GMT</pubDate>
</item>
<item>
  <title>Netflix Titus为容器增加单租户VM隔离</title>
  <link>https://www.infoq.cn/article/QqEg</link>
  <pubDate>Fri, 27 Nov 2026 14:00:00 GMT</pubDate>
</item>
</channel></rss>`

describe('parseRss', () => {
  it('取 title/link/pubDate,CDATA 剥壳、实体解码、时间转 ISO;没链接的丢掉;频道自己的 title 不算条目', () => {
    expect(parseRss(QBITAI, { source: '量子位' })).toEqual([
      { title: 'DeepSeek APP突然更新账单，网友：要收费了？', url: 'https://www.qbitai.com/2026/11/513305.html', source: '量子位', publishedAt: '2026-11-27T07:29:10.000Z' },
      { title: '刚刚，首个带跨任务空间记忆的原生基模开源！', url: 'https://www.qbitai.com/2026/11/513227.html', source: '量子位', publishedAt: '2026-11-27T07:01:20.000Z' }
    ])
  })

  it('keep 过滤:InfoQ 只留 AI 相关;链接里的 &amp; 解成 &', () => {
    const got = parseRss(INFOQ, { source: 'InfoQ', keep: (t) => AI_RE.test(t) })
    expect(got.map((n) => n.title)).toEqual(['给 AI 编码智能体装上知识库，反而更费 Token？'])
    expect(got[0].url).toBe('https://www.infoq.cn/article/Ql4G?utm_source=rss&utm_medium=article')
  })

  it('非 http(s) 链接(javascript: 之类)丢掉', () => {
    const xml = '<item><title>x</title><link>javascript:alert(1)</link></item>'
    expect(parseRss(xml, { source: 's' })).toEqual([])
  })

  it('pubDate 解析不了就不带时间', () => {
    const xml = '<item><title>x</title><link>https://a/b</link><pubDate>昨天</pubDate></item>'
    expect(parseRss(xml, { source: 's' })[0].publishedAt).toBeUndefined()
  })
})

describe('AI_RE', () => {
  it.each(['用AI打开企业增长', '大模型推理成本', 'Claude Code 核心班底', '智能体编排', 'LLM 评测'])('命中:%s', (t) => {
    expect(AI_RE.test(t)).toBe(true)
  })
  it.each(['JEP 543 定稿结构化并发', 'Postgres 持久化工作流', 'Gmail 新功能', 'PingCAP 数据泄露'])('不命中:%s', (t) => {
    expect(AI_RE.test(t)).toBe(false)
  })
})

describe('mergeNews', () => {
  it('按 url 和(去空白后的)标题去重,按时间倒序,没时间的排最后', () => {
    const a = { title: '甲 乙', url: 'https://x/1', source: 'A', publishedAt: '2026-11-27T01:00:00.000Z' }
    const dupTitle = { title: '甲乙', url: 'https://y/9', source: 'B', publishedAt: '2026-11-27T05:00:00.000Z' }
    const b = { title: '丙', url: 'https://x/2', source: 'A', publishedAt: '2026-11-27T03:00:00.000Z' }
    const noTime = { title: '丁', url: 'https://x/3', source: 'B' }
    const dupUrl = { title: '戊', url: 'https://x/2', source: 'B', publishedAt: '2026-11-27T09:00:00.000Z' }
    expect(mergeNews([[a, b], [dupTitle, noTime, dupUrl]]).map((n) => n.title)).toEqual(['丙', '甲 乙', '丁'])
  })
})
