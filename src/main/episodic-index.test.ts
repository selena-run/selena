// 分词与查询构造。这些用例来自**真机实测**:FTS5 的两个内置分词器都对不了中文
// (unicode61 把连续汉字当一个 token;trigram 要 ≥3 字,「授权」就命中 0 条),所以 token 必须
// 我们自己切。下面每一条都对应一个当时踩到的具体失效。
import { describe, it, expect } from 'vitest'
import { indexTokens, queryTerms, queryTokens, prefixUpper, segment, snippetAround } from './episodic-index'

describe('segment', () => {
  it('两字中文词就是一个 token(trigram 在这里命中 0 条,这是换掉它的原因)', () => {
    // 末字是 v2 另存的单字 token(见下面「单字查询」那组)
    expect(segment('授权')).toEqual(['授权', '权'])
    expect(segment('周报')).toEqual(['周报', '报'])
  })

  it('三字以上滑窗取双字组,所以「会议室」能被「会议」也能被「议室」命中', () => {
    expect(segment('会议室')).toEqual(['会议', '议室', '室'])
  })

  it('单个汉字原样保留(否则一字查询会切出 0 个 token,永远查不到)', () => {
    expect(segment('我')).toEqual(['我'])
  })

  it('标识符保持完整 —— find_room / v1.2 / C++ 正是这个索引最有用的查询词', () => {
    expect(segment('find_room')[0]).toBe('find_room')
    expect(segment('v1.2-rc')[0]).toBe('v1.2-rc')
    expect(segment('C++')).toEqual(['c++'])
  })

  it('复合标识符另存各段(v2):查 room / token 能找到 find_room / auth-token', () => {
    expect(segment('find_room')).toEqual(['find_room', 'find', 'room'])
    expect(segment('auth-token')).toEqual(['auth-token', 'auth', 'token'])
    // 单字符段不存(`2`),只会让倒排表变胖
    expect(segment('v1.2-rc')).toEqual(['v1.2-rc', 'v1', 'rc'])
  })

  it('ASCII 词去掉首尾的 . -(v2):句末的「bug.」原来存成 bug. ,查 bug 永远对不上', () => {
    expect(segment('修了一个 bug.')).toContain('bug')
    expect(segment('修了一个 bug.')).not.toContain('bug.')
    expect(segment('--force')).toEqual(['force'])
    expect(segment('...')).toEqual([])
  })

  it('全角字母数字先 NFKC 归一(v2):原来 ＡＰＩ 被当成分隔符整个丢掉', () => {
    expect(segment('ＡＰＩ')).toEqual(['api'])
    expect(queryTokens('ＡＰＩ')).toEqual(['api'])
  })

  it('中英混排各按各的规则切,标点当分隔符', () => {
    expect(segment('订会议室要先 find_room 拿 id')).toEqual(['订会', '会议', '议室', '室要', '要先', '先', 'find_room', 'find', 'room', '拿', 'id'])
  })

  it('空/非字符串回空数组', () => {
    expect(segment('')).toEqual([])
    expect(segment(undefined)).toEqual([])
    expect(segment(42)).toEqual([])
    expect(segment('。。,,')).toEqual([])
  })

  it('indexTokens 去重(同一个 token 在一条文本里只存一行)', () => {
    expect(indexTokens('授权 授权 scope')).toEqual(['授权', '权', 'scope'])
  })
})

describe('queryTokens', () => {
  // 不用 FTS5 之后这里没有语法面了:token 直接当**参数**去做等值匹配,无需转义。
  // (FTS5 的 MATCH 语法里 `-` 是 NOT,find_room / v1.2-rc 这类 token 得逐个加引号才不报错。)
  it('原样给出 token,不做任何转义', () => {
    expect(queryTokens('v1.2-rc')).toEqual(['v1.2-rc'])
    expect(queryTokens('飞书 授权')).toEqual(['飞书', '授权'])
  })

  it('去重(重复 token 只会让 INTERSECT 多跑一遍)', () => {
    expect(queryTokens('授权 授权')).toEqual(['授权'])
  })

  it('空查询回空数组,调用方据此不查', () => {
    expect(queryTokens('')).toEqual([])
    expect(queryTokens('  、。 ')).toEqual([])
    expect(queryTokens(null)).toEqual([])
  })

  it('整段话糊进来时截断 token 数', () => {
    expect(queryTokens('一二三四五六七八九十十一十二十三十四十五')).toHaveLength(12)
  })
})

describe('queryTerms', () => {
  it('两字以上的汉字只出双字组,不出末字 —— 末字再当一个 AND 条件会误杀 v1 入的库', () => {
    expect(queryTerms('会议室')).toEqual([
      { token: '会议', prefix: false },
      { token: '议室', prefix: false }
    ])
  })

  it('ASCII 只出主 token、不拆段:auth-token 就该整词命中', () => {
    expect(queryTerms('auth-token')).toEqual([{ token: 'auth-token', prefix: false }])
  })

  it('单个汉字出前缀条件', () => {
    expect(queryTerms('会')).toEqual([{ token: '会', prefix: true }])
    expect(queryTerms('飞书 会')).toEqual([
      { token: '飞书', prefix: false },
      { token: '会', prefix: true }
    ])
  })
})

// 单字查询:v1 里「今天开会了」查「会」是 0 条 —— 双字组里有「开会」「会了」,但没有「会」本身。
// v2 的办法是「入库存末字 + 查询按前缀」,两边**合起来**才成立,所以这里用一个和 SQL 同口径的
// 前缀区间判定把两边接起来测(真库端到端见 episodic.test.ts)。
describe('单字查询(入库 × 查询两侧合起来)', () => {
  const hit = (text: string, ch: string): boolean => {
    const [t] = queryTerms(ch)
    const hi = prefixUpper(t.token)
    return indexTokens(text).some((tok) => tok >= t.token && tok < hi)
  }

  it('★ 一段里任何位置的字都查得到(段首 / 段中 / 段末 / 独字)', () => {
    for (const ch of '今天开会了') expect(hit('今天开会了', ch), ch).toBe(true)
    expect(hit('嗯', '嗯')).toBe(true)
  })

  it('不在文本里的字查不到(前缀区间不会罩到相邻码点)', () => {
    expect(hit('今天开会了', '伙')).toBe(false) // U+4F19,紧挨着「会」U+4F1A 的前一个
    expect(hit('今天开会了', '伛')).toBe(false) // U+4F1B,后一个
  })

  it('prefixUpper 是下一个码点', () => {
    expect(prefixUpper('会')).toBe('伛')
  })
})

describe('snippetAround', () => {
  it('短文本原样返回(折叠空白)', () => {
    expect(snippetAround('订会议室   要先查 id', '会议室')).toBe('订会议室 要先查 id')
  })

  it('长文本围着命中词截,两端加省略号', () => {
    const text = `${'前'.repeat(200)}授权失败${'后'.repeat(200)}`
    const s = snippetAround(text, '授权', 60)
    expect(s).toContain('授权')
    expect(s.startsWith('…')).toBe(true)
    expect(s.endsWith('…')).toBe(true)
    expect(s.length).toBeLessThanOrEqual(62)
  })

  it('命中词不在原文里时退回开头一段(不返回空)', () => {
    const s = snippetAround('啊'.repeat(300), '找不到的词', 50)
    expect(s).toHaveLength(51) // 50 + '…'
  })
})
