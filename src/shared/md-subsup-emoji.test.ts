// 上下标 / emoji 短码(md-subsup-emoji.ts)。走真管线(parseMarkdown,秘书/方案 tab 和文件预览那两档),
// 时间线那份清单另在 rehype-sanitized-raw.test.ts 里和秘书逐结构比对。
import { describe, expect, it } from 'vitest'
import { parseMarkdown } from './markdown-desktop'

/** 去掉外面那层 <p>,只看行内。 */
const inline = (md: string, source = false): string =>
  parseMarkdown(md, source).trim().replace(/^<p>|<\/p>$/g, '')

describe('上下标', () => {
  it.each([
    ['H~2~O', 'H<sub>2</sub>O'],
    ['CO~2~ 排放', 'CO<sub>2</sub> 排放'],
    ['x~i+1~', 'x<sub>i+1</sub>'],
    ['2^10^ = 1024', '2<sup>10</sup> = 1024'],
    ['E=mc^2^', 'E=mc<sup>2</sup>'],
    ['第 n^th^ 次', '第 n<sup>th</sup> 次'],
    ['H~2~O 和 2^10^ 同一行', 'H<sub>2</sub>O 和 2<sup>10</sup> 同一行']
  ])('★ %s', (md, want) => {
    expect(inline(md)).toBe(want)
    expect(inline(md, true)).toBe(want) // 文件预览那档同样认
  })

  it.each([
    ['69~98 → 1649~1678'], // 中间有空白
    ['3~5天和7~9天'], // ~ 前面是数字(范围)—— pandoc 的规则挡不住这条
    ['第 1~3,5~7 页'], // 纯 ASCII 的连写范围:只有「~ 前面不能是数字」挡得住
    ['周一~周五~周日'], // 中文不在允许的字符里
    ['约~5分钟,约~10分钟'],
    ['看 ~/.claude~ 目录'], // `/` 不认
    ['x^2+y^2 = r^2'], // 收尾的 ^ 后面紧跟 2:没收尾的幂
    ['a^b c^d'],
    ['开心 ^.^ 呵呵 ~-~'], // 颜文字:中间一个字母数字都没有
    ['没定义的[^x]照原样[^y]'], // 脚注没定义时留在文本里的 [^x]
    ['~~删除线~~'] // 对照:删除线仍是删除线,不是两层下标
  ])('不认:%s', (md) => {
    const html = inline(md)
    expect(html).not.toContain('<sub>')
    expect(html).not.toContain('<sup>')
  })

  it('~~删除线~~ 照旧是 <del>(对照:上一条不是因为整个 ~ 处理坏了)', () => {
    expect(inline('~~删~~ 和 H~2~O')).toBe('<del>删</del> 和 H<sub>2</sub>O')
  })

  it('代码 / 公式 / 链接地址里的不碰', () => {
    expect(inline('`H~2~O`')).toBe('<code>H~2~O</code>')
    expect(inline('看 https://x.com/a~b~c 这里')).toContain('href="https://x.com/a~b~c"')
    expect(inline('看 https://x.com/a~b~c 这里')).toContain('>https://x.com/a~b~c</a>')
  })

  it('★ 反斜杠转义的不认(对照组就是上面那条正例)', () => {
    expect(inline('H\\~2~O')).toBe('H~2~O')
    expect(inline('2\\^10^')).toBe('2^10^')
  })
})

describe('emoji 短码', () => {
  it.each([
    [':smile:', '😄'],
    ['好 :+1: 了', '好 👍 了'],
    [':100: 分', '💯 分'],
    [':+1::tada:', '👍🎉'],
    ['中文:rocket:中文', '中文🚀中文'] // 两边是中文不算贴着字母数字
  ])('★ %s', (md, want) => {
    expect(inline(md)).toBe(want)
    expect(inline(md, true)).toBe(want)
  })

  it.each([
    ['10:30:45'], // 时间:贴着数字
    ['比例 1:100:2'], // `100` 真在表里,但贴着数字
    ['a:smile:'], // 贴着字母
    [':not_an_emoji_name:'], // 表里没有的原样
    ['`:smile:`'], // 代码里
    ['\\:smile:'] // 转义
  ])('不认:%s', (md) => {
    expect(inline(md)).not.toMatch(/[😄💯]/u)
  })

  it('自动链接里的不碰(地址和字都原样)', () => {
    // (网址末尾的 `:` 会被 GFM 当标点剔出链接,所以 `:smile:` 后面得还有路径)
    const html = inline('看 https://x.com/:smile:/a 这里')
    expect(html).toContain('href="https://x.com/:smile:/a"')
    expect(html).toContain('>https://x.com/:smile:/a</a>')
  })
})
