// 软折行到底算不算换行 —— 聊天和 .md 文件的答案是**相反**的。
//
// 2026-08-21 用户报「md 预览右侧大量空白,把面板调宽也不重排」。根因不在布局:
// `breaks: true` 把源文件里每一处 80 列手动折行都变成了 `<br>`,行长被源文件定死,
// 面板拖多宽都没用。改成按 `source` 分档之后,这份测试钉住两边都别再被人顺手统一掉。
import { describe, expect, it } from 'vitest'
import { buildProcessor, frontmatterEnd, headingSlug, looksLikeFrontmatter, parseMarkdownNoHtml, run } from './markdown'
import { DESKTOP_EXTRAS, parseMarkdown } from './markdown-desktop'

const wrapped = '这是被作者在八十列处手动折过的一行,\n这是同一个段落的续行。'

describe('parseMarkdown 的软折行', () => {
  it('聊天正文(默认):单换行 = <br>,一行一条的列举不会糊成一段', () => {
    expect(parseMarkdown(wrapped)).toContain('<br>')
  })

  it('★ 文件预览(source=true):单换行不是 <br>,正文才能跟着面板宽度重排', () => {
    const html = parseMarkdown(wrapped, true)
    expect(html).not.toContain('<br>')
    // 仍然是同一个段落,不是被拆成两个
    expect(html.match(/<p>/g)).toHaveLength(1)
  })

  it('两个换行(空行)在两种模式下都分段', () => {
    for (const source of [false, true]) {
      expect(parseMarkdown('上一段。\n\n下一段。', source).match(/<p>/g)).toHaveLength(2)
    }
  })

  it('行尾两个空格是 CommonMark 的硬换行 —— 文件模式下也要留着', () => {
    expect(parseMarkdown('这一行结尾有两个空格  \n下一行', true)).toContain('<br>')
  })

  it('gfm 两边都开(表格不受影响)', () => {
    for (const source of [false, true]) {
      expect(parseMarkdown('| a | b |\n| - | - |\n| 1 | 2 |', source)).toContain('<table>')
    }
  })
})

// —— 标题的 id:文档内锚点唯一的落点 ——
//
// 2026-08-31 用户报「预览文档中的链接为什么点击不跳转」。根因是 marked 从 v5 起不再生成
// `headerIds`,而这一层是**唯一**能补上的地方(手机端用的也是它)。滚动那一半在
// renderer/link-open.tsx,钉在 md-link-click.test.tsx 的 A 组。
//
// 这份测试的用途是**钉住规则和 GitHub 一致**,别在这儿"顺手宽松一点":那些 .md 不是只给
// Selena 看的,在 Selena 里跳得动而推上去在 GitHub 上跳不动,是更难查的坏法。

const SEC11 = '§11 实施:一段骨架 + 一个循环,不是五期瀑布'

describe('headingSlug —— github-slugger 那套规则', () => {
  it('★ 用户报的那条:§ 是符号,GitHub 会删掉它', () => {
    // SKIN-DESIGN.md:18 原先手写成 `#§11-…`,于是在 GitHub 上点也是坏的。
    expect(headingSlug(SEC11)).toBe('11-实施一段骨架--一个循环不是五期瀑布')
  })

  it('标点只删字符、不占位 —— `骨架 + 一个` 出来是两个连字符', () => {
    // 这不是 bug:`+` 被删,它两侧的空格各变一个 `-`。GitHub 就是这么出的,
    // 谁要是觉得"多一个 -"顺手压掉,文档里写对的锚点会集体失效。
    expect(headingSlug('a + b')).toBe('a--b')
    expect(headingSlug('决定记录:八条 + 一条')).toBe('决定记录八条--一条')
  })

  it('中文 / 数字 / ⑪ 这类数字符号 / `_` / `-` 都保留,emoji 和标点删掉', () => {
    expect(headingSlug('§15 ⑪')).toBe('15-⑪')
    expect(headingSlug('snake_case-and-CAPS')).toBe('snake_case-and-caps')
    // 开头一个 emoji ⇒ id 以 `-` 起头(它后面那个空格照样变连字符)。看着别扭,但 GitHub 上
    // `## 🎉 发布` 的锚点就是 `#-发布` —— 这是"删字符不占位"那条规则的同一个面。
    expect(headingSlug('🎉 发布')).toBe('-发布')
  })

  it('整条都进不了 slug 就返回空串(调用方据此不挂 id)', () => {
    expect(headingSlug('🎉')).toBe('')
    expect(headingSlug('(!?)')).toBe('')
  })

  it('HTML 实体整条删掉 —— 不删的话 `&amp;` 里那个 amp 会混进 id', () => {
    expect(headingSlug('a &amp; b')).toBe('a--b')
  })
})

describe('parseMarkdown 给标题挂 id', () => {
  it('★ 标题挂上 id,锚点才有落点', () => {
    expect(parseMarkdown(`## ${SEC11}`, true)).toContain('<h2 id="11-实施一段骨架--一个循环不是五期瀑布">')
  })

  it('聊天正文和文件预览都挂 —— 会话里贴一段带目录的 md 同样要能跳', () => {
    for (const source of [false, true]) expect(parseMarkdown('# 标题', source)).toContain('id="标题"')
  })

  it('判据是**渲染后的文本**,不是原始 markdown', () => {
    // `_` 是 slug 保留的字符,所以这一条只有顺着 token 树取纯文本才对:
    // 拿 `token.text`(原文 `_a_`)算会得到 id="_a_",GitHub 上是 `a`。
    expect(parseMarkdown('## _a_ `b`', true)).toContain('id="a-b"')
  })

  it('重名标题按 GitHub 的办法让位:-1、-2', () => {
    const html = parseMarkdown('### 做法\n#### 做法\n##### 做法\n', true)
    expect(html).toContain('id="做法"')
    expect(html).toContain('id="做法-1"')
    expect(html).toContain('id="做法-2"')
  })

  it('★ 重名计数每份文档从零开始 —— 跨次解析不许累积', () => {
    // 计数器是模块级的(marked 的 renderer 不是 per-call)。忘了清就会出现
    // 「昨天开过的那份文档把今天这份的第一个标题顶成了 做法-7」,而锚点全指着 做法。
    const once = parseMarkdown('### 做法', true)
    expect(parseMarkdown('### 做法', true)).toBe(once)
  })

  it('纯 emoji 标题不挂空 id', () => {
    expect(parseMarkdown('## 🎉', true)).toBe('<h2>🎉</h2>\n')
  })
})

// —— 删除线只认双波浪线 ——
// 2026-11-05 devhost 会话:模型写 `69~98 → 1649~1678` 表示范围,remark-gfm 默认
// singleTilde:true 把两个单 `~` 配成一对,渲染成 69<del>98 → 1649</del>1678。
describe('parseMarkdown 的删除线', () => {
  it('★ 一行里两个单 `~` 是范围,不是删除线,`~` 原样保留', () => {
    for (const source of [false, true]) {
      const html = parseMarkdown('69~98 → 1649~1678:今天 01:09 建的', source)
      expect(html).not.toContain('<del>')
      expect(html).toContain('69~98 → 1649~1678')
    }
  })

  it('`~~x~~` 仍然是删除线(对照组:证明上一条不是整个删除线被关掉了)', () => {
    for (const source of [false, true]) {
      expect(parseMarkdown('旧值 ~~28~30~~ 新值', source)).toContain('<del>28~30</del>')
    }
  })
})

// —— 中文里的加粗/删除线要能收尾 ——
// CommonMark:左边是标点的 `**`,右边必须是空白或标点才能收尾。中文不打空格,
// `**适合做，但要收窄范围。**只做` 原样露出两个 `**`(2026-11-05 用户截图)。
// 修法是 remark-cjk-friendly(+ gfm-strikethrough 那一个),见 buildProcessor。
describe('parseMarkdown 的 CJK 定界', () => {
  const cases: [string, string][] = [
    ['结论：**适合做，但要收窄范围。**只做', '<strong>适合做，但要收窄范围。</strong>只做'],
    ['他说**“好”**然后', '<strong>“好”</strong>然后'],
    ['~~作废的结论。~~改成', '<del>作废的结论。</del>改成'],
  ]
  it.each(cases)('★ %s', (src, want) => {
    for (const source of [false, true]) expect(parseMarkdown(src, source)).toContain(want)
  })

  it('英文的定界规则不变(对照组:插件只对 CJK 放宽)', () => {
    expect(parseMarkdown('foo**bar.**baz')).not.toContain('<strong>')
    expect(parseMarkdown('a **b** c')).toContain('<strong>b</strong>')
  })

  it('★ 删除线插件替换了 gfm 的分词器 —— 单 `~` 不能因此又变回删除线', () => {
    expect(parseMarkdown('69~98 → 1649~1678')).not.toContain('<del>')
    expect(parseMarkdown('~~作废~~ 69~98')).toContain('<del>作废</del> 69~98')
  })
})

// 2026-12-12:`---\ntitle: x\n---` 以前画成 <hr> + <h2>title: x</h2>(还往目录里塞一条假标题)。
describe('front matter', () => {
  const fm = '---\ntitle: x\ntags: [a, b]\n---\n\n# 正文\n'
  /** 对照:聊天那档**不带** front matter 的原样输出(就是这功能之前的 chatProcessor)。 */
  const chatNoFm = (md: string): string => run(buildProcessor(true, false, false, DESKTOP_EXTRAS), md)

  it('★ 文件预览:开头的 YAML 画成一个 pre.md-frontmatter 代码块,不再是 hr + 假标题', () => {
    const html = parseMarkdown(fm, true)
    expect(html).toContain('<pre class="md-frontmatter"><code class="language-yaml">title: x\ntags: [a, b]\n</code></pre>')
    expect(html).not.toContain('<hr>')
    expect(html).not.toContain('<h2')
    expect(html).toContain('<h1 id="正文">正文</h1>')
  })

  it('TOML(+++)同理', () => {
    expect(parseMarkdown('+++\ntitle = "x"\n+++\n', true)).toContain('<code class="language-toml">title = "x"\n</code>')
  })

  it('★ 聊天那档(秘书/方案 tab):过了闸也画成 pre.md-frontmatter,不再是 hr + 假标题', () => {
    const html = parseMarkdown(fm)
    expect(html).toContain('<pre class="md-frontmatter"><code class="language-yaml">title: x\ntags: [a, b]\n</code></pre>')
    expect(html).not.toContain('<hr>')
    expect(html).not.toContain('<h2')
    expect(parseMarkdown('+++\ntitle = "x"\n[extra]\nk = 1\n+++\n')).toContain('<code class="language-toml">')
  })

  it('★ 聊天那档过不了闸的 --- 开头回话,照旧是分隔线 + 原样的字(和没这功能时逐字节相同)', () => {
    // 每一条都是「开头 ---、隔几行又一个 ---」,micromark 的扩展会全部吃成 yaml。
    for (const md of [
      '---\n**总结**:改了三处\n---\n后文', // 加粗开头
      '---\nNote: 这里要注意\n---\n', // 大写键 = 英文句子
      '---\n注意:别删\n---\n', // 中文「键」
      '---\n先说结论\n---\n', // 纯句子
      '---\ntitle: x\n这一行不是配置\n---\n', // 第一行像、后面不像
      '---\n\n---\n' // 空块
    ]) {
      const html = parseMarkdown(md)
      expect(html, md).not.toContain('md-frontmatter')
      expect(html, md).toBe(chatNoFm(md))
    }
  })

  it('手机那条管线(parseMarkdownNoHtml)不认,哪怕过得了闸', () => {
    const html = parseMarkdownNoHtml(fm)
    expect(html).not.toContain('md-frontmatter')
    expect(html).toContain('<hr>')
  })

  it('不在文件开头的 --- 块不是 front matter', () => {
    expect(parseMarkdown('正文\n\n---\ntitle: x\n---\n', true)).not.toContain('md-frontmatter')
  })

  it('frontmatterEnd 指向收尾 fence 的行尾;没有就是 -1', () => {
    expect(frontmatterEnd(fm)).toBe(fm.indexOf('---\n\n#') + 3)
    expect(frontmatterEnd('# 没有\n')).toBe(-1)
    expect(frontmatterEnd('---\n\n正文\n')).toBe(-1) // 一根 hr 后面没有收尾
    expect(frontmatterEnd('正文\n---\na: 1\n---\n')).toBe(-1)
  })
})

describe('looksLikeFrontmatter —— 聊天里认 front matter 的那道闸', () => {
  it.each([
    ['---\ntitle: x\n---\n', true],
    ['---\nname: foo\ndescription: 一段说明\n---\n正文', true], // SKILL.md 的样子
    ['---\ntags:\n  - a\n  - b\ndraft: false\n---\n', true], // 列表 + 缩进
    ['---\ntitle: x\n# 注释\n\nlayout: post\n---\n', true], // 注释、空行
    ['---\r\ntitle: x\r\n---\r\n', true], // CRLF
    ['---  \ntitle: x\n---\n', true], // fence 行尾空白
    ['+++\ntitle = "x"\n[params]\nk = 1\n+++\n', true],
    ['---\ntitle: x\n', false], // 没收尾
    ['----\ntitle: x\n----\n', false], // 四根不是 fence
    [' ---\ntitle: x\n---\n', false], // 不在第一个字符
    ['\n---\ntitle: x\n---\n', false],
    ['---\nTitle: x\n---\n', false], // 大写键
    ['---\ntitle:x\n---\n', false], // 冒号后没空格(yaml 里不是键值)
    ['---\n- a\n---\n', false], // 第一行有内容的必须是键
    ['---\ntitle: x\nbody text\n---\n', false],
    ['+++\ntitle: x\n+++\n', false], // toml 那档认 = 不认 :
    ['---\ntitle = "x"\n---\n', false],
    ['---\n---\n', false],
    ['正文\n---\ntitle: x\n---\n', false]
  ])('%j → %s', (md, want) => {
    expect(looksLikeFrontmatter(md)).toBe(want)
  })
})
