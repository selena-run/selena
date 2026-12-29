// renderer/emacs/avy.ts 的闸。
//
// 头一组钉的是**那次纠正**:ace-pinyin 里「周报」是 `zb`(每字单首字母),不是 `zhb`
// (跨字缩写,那是 shared/pinyin.ts 干的活)。两个文件的语义相反,谁把它们合并了这组会红。

import { describe, expect, it } from 'vitest'
import {
  assignAvyLabels,
  avyInitials,
  avyMatches,
  avyMatchesPrefix,
  avySpots,
  AVY_LABEL_KEYS,
  AVY_MAX_HITS,
  isAvyKey
} from './avy'

describe('每个汉字压成单个首字母', () => {
  it('「周报」是 zb —— 不是 zhb', () => {
    expect(avyMatches('写周报', 'zb')).toBe(true)
    expect(avyMatches('写周报', 'zhb')).toBe(false) // 长度不是 2,压根不是合法输入
  })
  it('「周会」是 zh —— 声母不作整体', () => {
    expect(avyInitials('周会纪要')).toBe('zhjy')
    expect(avyMatches('周会纪要', 'zh')).toBe(true)
  })
  it('多音字按词判断:「重庆」是 cq 不是 zq', () => {
    expect(avyMatches('重庆火锅', 'cq')).toBe(true)
    expect(avyMatches('重庆火锅', 'zq')).toBe(false)
  })
  it('繁体字照样认', () => {
    expect(avyMatches('週報會議', 'zb')).toBe(true)
  })
})

describe('匹配的是相邻两个字符,不是缩写', () => {
  it('隔着字就不算', () => {
    // 「周会纪要」= z h j y,相邻对只有 zh / hj / jy
    expect(avyMatches('周会纪要', 'zj')).toBe(false)
    expect(avyMatches('周会纪要', 'hj')).toBe(true)
    expect(avyMatches('周会纪要', 'jy')).toBe(true)
  })
  it('从哪儿开始都行,不必是开头', () => {
    expect(avyMatches('写周报', 'xz')).toBe(true)
    expect(avyMatches('写周报', 'zb')).toBe(true)
  })
})

describe('非汉字', () => {
  it('英文界面元素按字面匹配(大小写不敏感)', () => {
    expect(avyMatches('Commit', 'co')).toBe(true)
    expect(avyMatches('Commit', 'CO')).toBe(true)
    expect(avyInitials('Push')).toBe('push')
  })
  it('中英混排:两边都参与,交界处也能匹配', () => {
    expect(avyInitials('修复 bug')).toBe('xf bug')
    expect(avyMatches('修复 bug', 'xf')).toBe(true)
    expect(avyMatches('修复 bug', 'bu')).toBe(true)
  })
  it('emoji 不打乱后面的字', () => {
    expect(avyMatches('🎉周报', 'zb')).toBe(true)
  })
  it('空文本 / 空输入', () => {
    expect(avyInitials('')).toBe('')
    expect(avyMatches('', 'zb')).toBe(false)
    expect(avyMatches('写周报', '')).toBe(false)
    expect(avyMatches('写周报', 'z')).toBe(false) // 一个字符不是完整输入
  })
  it('整块跳的目标只看开头那一截 —— 焦点指不到第几个字', () => {
    expect(avyMatches('啊'.repeat(200) + '周报', 'zb')).toBe(false)
  })
})

describe('正文里的每一处', () => {
  it('★ 下标和原文对得上:emoji 占两格,İ 小写之后会变长,都不能把后面的挤歪', () => {
    const text = '🎉İ写周报,Zb 重庆'
    expect(avyInitials(text)).toHaveLength(text.length)
    expect(avySpots(text, 'zb').map((i) => text.slice(i, i + 2))).toEqual(['周报', 'Zb'])
    expect(avySpots(text, 'cq').map((i) => text.slice(i, i + 2))).toEqual(['重庆'])
  })
  it('挨着的命中都要:哈哈哈里打 hh 有两处', () => {
    expect(avySpots('哈哈哈', 'hh')).toEqual([0, 1])
  })
  it('一个字符也问得出有几处', () => {
    expect(avySpots('周 z 中', 'z')).toEqual([0, 2, 4])
    expect(avySpots('周', '')).toEqual([])
  })
  it('中文标点按同一颗键的英文标点打', () => {
    expect(avySpots('好。(对)「x」、', '.(')).toEqual([1])
    expect(avySpots('好。(对)「x」、', "'x")).toEqual([5])
    expect(avySpots('、', '\\')).toEqual([0])
  })
  // 写成 \uFFxx:全角和半角长得太像,字面写错了看不出来。
  it.each([
    ['\uff0c', ','],
    ['\uff1f', '?'],
    ['\uff1a', ':'],
    ['\uff01', '!'],
    ['\uff1b', ';'],
    ['\uff08', '('],
    ['\uff09', ')'],
    ['\uff5e', '~'],
    ['\uffe5', '$'],
    ['\u00a5', '$'],
    ['\u300a', '<'],
    ['\u201c', '"']
  ])('★ 全角的 %s 打 %s 就找得到', (full, key) => {
    expect(avySpots(`见周报${full}好`, `b${key}`)).toEqual([2])
  })
  it('长正文后半截的也找得到', () => {
    expect(avySpots('啊'.repeat(500) + '周报', 'zb')).toEqual([500])
  })
})

describe('打第一个字符时的预筛', () => {
  it('告诉用户打下去还有没有戏', () => {
    expect(avyMatchesPrefix('写周报', 'z')).toBe(true)
    expect(avyMatchesPrefix('写周报', 'q')).toBe(false)
  })
  it('只收一个字符', () => {
    expect(avyMatchesPrefix('写周报', 'zb')).toBe(false)
  })
})

describe('候选标签', () => {
  it('按 home row 发,和 emacs 的 avy-keys 同一串', () => {
    expect(AVY_LABEL_KEYS).toBe('asdfghjkl')
    expect(assignAvyLabels(3).labels).toEqual(['a', 's', 'd'])
    expect(assignAvyLabels(3).hidden).toBe(0)
  })
  it('零个候选', () => {
    expect(assignAvyLabels(0)).toEqual({ labels: [], hidden: 0 })
  })
})

describe('9 个键不够就往下长一层,排在前面的留着短标签', () => {
  it('9 个以内一位', () => {
    expect(assignAvyLabels(9).labels).toEqual('asdfghjkl'.split(''))
    expect(assignAvyLabels(9).hidden).toBe(0)
  })
  // 期望值拿 avy 的 avy-subdiv 在真 Emacs 里算过:10 → (1 1 1 1 1 1 1 1 2),40 → (1 1 1 1 1 8 9 9 9)。
  it('10 个:前 8 个还是一位,最后一个键底下分两个', () => {
    expect(assignAvyLabels(10).labels).toEqual([...'asdfghjk', 'la', 'ls'])
  })
  it('40 个:前 5 个一位,其余两位', () => {
    const { labels } = assignAvyLabels(40)
    expect(labels.slice(0, 5)).toEqual([...'asdfg'])
    expect(labels.slice(5).every((l) => l.length === 2)).toBe(true)
    expect(labels.filter((l) => l[0] === 'h')).toHaveLength(8)
  })
  it('没有一个标签是另一个的前缀 —— 标签打完就跳,不用等歧义超时', () => {
    for (const n of [2, 10, 17, 18, 40, 81, 82, 200, AVY_MAX_HITS]) {
      const { labels, hidden } = assignAvyLabels(n)
      expect(labels).toHaveLength(n)
      expect(hidden).toBe(0)
      expect(labels.filter((a) => labels.some((b) => b !== a && b.startsWith(a)))).toEqual([])
      expect(new Set(labels).size).toBe(n)
      expect(labels.map((l) => l.length)).toEqual(labels.map((l) => l.length).sort((a, b) => a - b))
    }
  })
  it('太多就封顶,而且把条数报出来 —— 不许静默截断', () => {
    const r = assignAvyLabels(AVY_MAX_HITS + 7)
    expect(r.labels).toHaveLength(AVY_MAX_HITS)
    expect(r.hidden).toBe(7)
  })
  it('换一串键也照算', () => {
    expect(assignAvyLabels(2, 'jk').labels).toEqual(['j', 'k'])
    expect(assignAvyLabels(3, 'jk').labels).toEqual(['j', 'kj', 'kk'])
  })
})

describe('哪些键算合法输入', () => {
  it('字母、数字、标点收,别的不收', () => {
    expect(isAvyKey('z')).toBe(true)
    expect(isAvyKey('3')).toBe(true)
    expect(isAvyKey('Z')).toBe(false) // 调用方先转小写
    expect([...'/(;[`~@'].every(isAvyKey)).toBe(true)
    expect(isAvyKey(' ')).toBe(false)
    expect(isAvyKey('Enter')).toBe(false)
    expect(isAvyKey('周')).toBe(false)
  })
})
