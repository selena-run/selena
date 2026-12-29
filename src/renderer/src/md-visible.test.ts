// md-visible:聊天 markdown → 屏幕上看得见的字。每一条对照的是 react-markdown + 本仓
// MD_COMPONENTS 实际画出来的样子;拿真 ChatBubble 渲染结果逐字核对的是 md-visible-parity.test.tsx。
import { describe, it, expect } from 'vitest'
import { visibleLines } from './md-visible'

describe('visibleLines', () => {
  it('★ 行内标记只剩字:加粗 / 斜体 / 删除线 / 行内代码 / 链接文字', () => {
    expect(visibleLines('**会议**纪要')).toEqual(['会议纪要'])
    expect(visibleLines('*斜*体 ~~删~~ 跑 `npm test`')).toEqual(['斜体 删 跑 npm test'])
    expect(visibleLines('见[会议室](http://x/room)预订')).toEqual(['见会议室预订'])
  })

  it('★ 中文里收不了尾的加粗也收得了尾(cjk-friendly 插件和渲染那边是同一份)', () => {
    // 没有这个插件时两个 ** 会原样露出来 —— 那样的话屏幕上真有星号,这里也该有。
    expect(visibleLines('**适合做，但要收窄范围。**只做')).toEqual(['适合做，但要收窄范围。只做'])
  })

  it('单个 ~ 是范围,不是删除线(singleTilde:false 和渲染那边一致)', () => {
    expect(visibleLines('69~98 → 1649~1678')).toEqual(['69~98 → 1649~1678'])
  })

  it('裸网址自动成链接,链接文字就是网址本身 —— 看得见,所以收', () => {
    expect(visibleLines('看 https://example.com/a 这里')).toEqual(['看 https://example.com/a 这里'])
  })

  it('图片没有字(alt 不上屏)', () => {
    expect(visibleLines('前![示意图](a.png)后')).toEqual(['前后'])
  })

  it('段落一段一行;段内单换行和硬换行一样另起一行(聊天挂 remark-breaks)', () => {
    expect(visibleLines('一\n二\n\n三')).toEqual(['一', '二', '三'])
    expect(visibleLines('一  \n二')).toEqual(['一', '二'])
    expect(visibleLines('一\\\n二')).toEqual(['一', '二'])
  })

  it('标题 / 列表 / 引用 / 任务列表:符号不上屏,字各成一行', () => {
    expect(visibleLines('## 结论\n\n- 甲\n- [x] 乙\n\n1. 丙\n\n> 丁')).toEqual(['结论', '甲', '乙', '丙', '丁'])
  })

  it('表格一行一条,格与格之间隔开(不让查询跨格命中)', () => {
    expect(visibleLines('| 名 | 值 |\n| - | - |\n| 甲 | **1** |')).toEqual(['名  值', '甲  1'])
  })

  it('代码块逐行原样(含 markdown 符号 —— 代码块里的 ** 就是屏幕上的 **)', () => {
    expect(visibleLines('```ts\nconst a = 1\n**b**\n```')).toEqual(['const a = 1', '**b**'])
  })

  it('★ 画成图的代码块整块不收:mermaid / svgbob / bob / 被认成框图的裸代码块', () => {
    expect(visibleLines('```mermaid\ngraph TD\n  A --> B\n```\n\n后')).toEqual(['后'])
    expect(visibleLines('```svgbob\n+--+\n|  |\n+--+\n```')).toEqual([])
    expect(visibleLines('```bob\n+--+\n|  |\n+--+\n```')).toEqual([])
    const box = '+-----+     +-----+\n| 甲  |---->| 乙  |\n+-----+     +-----+'
    expect(visibleLines('```\n' + box + '\n```')).toEqual([])
    // 不像图的裸代码块照常是代码
    expect(visibleLines('```\nls -la\n```')).toEqual(['ls -la'])
  })

  it('原始 HTML 按画出来的样子取字:标签摘掉,块级 / <br> 断行(时间线接了 rehype-sanitized-raw)', () => {
    expect(visibleLines('a <b>粗</b> c')).toEqual(['a 粗 c'])
    expect(visibleLines('<details>\n<summary>点开</summary>\n</details>')).toEqual(['点开'])
    expect(visibleLines('设 \\(x\\) 为正,价格 $5\n\n$$\nE=mc^2\n$$\n\n后')).toEqual(['设 x 为正,价格 $5', '后'])
    expect(visibleLines('按 <kbd>⌘</kbd>+<kbd>K</kbd> 打开')).toEqual(['按 ⌘+K 打开'])
    expect(visibleLines('甲<br>乙')).toEqual(['甲', '乙'])
    expect(visibleLines('> [!TIP]\n> 小心 ==这里==')).toEqual(['Tip', '小心 这里'])
    expect(visibleLines('<div>\n<script>alert(1)</script><!-- 注 -->A &lt;B&gt; &#x4e2d;\n</div>')).toEqual(['A <B> 中'])
  })

  it('脚注:正文里是按引用顺序编的号,定义挪到文末「Footnotes」小节,带回跳箭头', () => {
    expect(visibleLines('脚注[^n]\n\n[^n]: 注释内容')).toEqual(['脚注1', 'Footnotes', '注释内容 ↩'])
    expect(visibleLines('甲[^b]乙[^a]丙[^b]\n\n[^a]: 阿\n[^b]: 贝\n[^c]: 没人引用')).toEqual([
      '甲1乙2丙1',
      'Footnotes',
      '贝 ↩ ↩2',
      '阿 ↩'
    ])
    // 没有定义的 [^x] 不是脚注,是字面文字
    expect(visibleLines('没定义的[^x]照原样')).toEqual(['没定义的[^x]照原样'])
  })

  it('空 / 纯空白回空数组', () => {
    expect(visibleLines('')).toEqual([])
    expect(visibleLines('  \n\n ')).toEqual([])
  })

  it('★ 开头是像样的 front matter:按代码块逐行收字,没有假标题', () => {
    expect(visibleLines('---\ntitle: x\ntags: [a, b]\n---\n\n正文')).toEqual(['title: x', 'tags: [a, b]', '正文'])
  })

  it('过不了闸的 --- 开头:hr 没字,两根 --- 夹的那行是 setext 标题(和以前一样)', () => {
    expect(visibleLines('---\n**总结**:改了三处\n---\n后文')).toEqual(['总结:改了三处', '后文'])
  })

  it('上下标只剩字、emoji 短码收的是画出来的 emoji(swoop 搜「H2O」搜得到)', () => {
    expect(visibleLines('H~2~O 和 2^10^ 是 :+1:')).toEqual(['H2O 和 210 是 👍'])
  })
})

