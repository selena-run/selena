import { describe, it, expect } from 'vitest'
import {
  candidateHits,
  capRings,
  coerceHistories,
  MINIBUFFER_HISTORY_MAX,
  MINIBUFFER_RINGS_MAX,
  parseCount,
  pushHistory,
  rankCandidates,
  stepHistory
} from './minibuffer'

describe('pushHistory —— 历史环', () => {
  it('压进去的在最前', () => {
    expect(pushHistory(['a'], 'b')).toEqual(['b', 'a'])
  })

  // emacs 的 history-delete-duplicates。少了它,同一个分支名切三次之后 ⌘P 要按三下
  // 才翻得到上一个**不同**的名字。
  it('★ 去重提前,不是再来一份', () => {
    expect(pushHistory(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b'])
  })

  // 上层拿"数组变没变"当持久化的触发信号。
  it('★ 已经在最前时返回原数组(不触发一次写盘)', () => {
    const ring = ['a', 'b']
    expect(pushHistory(ring, 'a')).toBe(ring)
  })

  it('空串 / 纯空白不入环 —— 它会在翻页时变成一格空档', () => {
    const ring = ['a']
    expect(pushHistory(ring, '')).toBe(ring)
    expect(pushHistory(ring, '   ')).toBe(ring)
  })

  it('两头的空白去掉再入环', () => {
    expect(pushHistory([], '  main  ')).toEqual(['main'])
  })

  it('封顶,挤掉最早的', () => {
    const full = Array.from({ length: MINIBUFFER_HISTORY_MAX }, (_, i) => `x${i}`)
    const out = pushHistory(full, 'new')
    expect(out).toHaveLength(MINIBUFFER_HISTORY_MAX)
    expect(out[0]).toBe('new')
    expect(out).not.toContain(`x${MINIBUFFER_HISTORY_MAX - 1}`)
  })
})

describe('stepHistory —— 翻到第几条', () => {
  // -1 = 还没开始翻(框里是你自己打的那版)
  it('从 -1 往更早翻 = 0(最近一条)', () => {
    expect(stepHistory(3, -1, 1)).toBe(0)
  })

  it('往回翻到 -1 就还给你自己打的那版', () => {
    expect(stepHistory(3, 0, -1)).toBe(-1)
  })

  // ★ emacs 翻到头是报「Beginning of history」,不是绕回去 —— 回绕会把用户自己打的那版
  //   弄没,而那是唯一没法从别处找回来的东西。
  it('★ 两头都夹住,不回绕', () => {
    expect(stepHistory(3, 2, 1)).toBe(2)
    expect(stepHistory(3, -1, -1)).toBe(-1)
  })

  it('空环恒 -1', () => {
    expect(stepHistory(0, -1, 1)).toBe(-1)
    expect(stepHistory(0, 5, -1)).toBe(-1)
  })
})

describe('parseCount —— 数字收口', () => {
  // ★ 这一条守的是一个具体的失效:原来那行 `clampRepeat(Number(raw))` 把空串算成 0,
  //   于是「什么都没填就回车」= 重放 0 遍,而人以为自己取消了。
  it('★ 空串 / 纯空白给 null,不是 0', () => {
    expect(parseCount('', 1, 10)).toBeNull()
    expect(parseCount('   ', 1, 10)).toBeNull()
  })

  it('不是整数的给 null', () => {
    expect(parseCount('abc', 1, 10)).toBeNull()
    expect(parseCount('3.5', 1, 10)).toBeNull()
    expect(parseCount('1e3', 1, 10)).toBeNull()
  })

  it('夹在 [min, max] 里', () => {
    expect(parseCount('5', 1, 10)).toBe(5)
    expect(parseCount('99', 1, 10)).toBe(10)
    expect(parseCount('-4', 1, 10)).toBe(1)
  })

  it('两头的空白不算错', () => {
    expect(parseCount(' 7 ', 1, 10)).toBe(7)
  })
})

describe('coerceHistories —— 存档里那坨东西', () => {
  it('形状不对时给空对象,不抛', () => {
    for (const bad of [null, undefined, 42, 'x', [], true]) {
      expect(coerceHistories(bad)).toEqual({})
    }
  })

  it('丢掉非字符串项与空串项', () => {
    expect(coerceHistories({ k: ['a', 1, null, '', '  ', 'b'] })).toEqual({ k: ['a', 'b'] })
  })

  it('整条都是垃圾时那个键也不留', () => {
    expect(coerceHistories({ k: [1, 2], j: 'not-an-array' })).toEqual({})
  })

  it('每个环各自封顶', () => {
    const long = Array.from({ length: MINIBUFFER_HISTORY_MAX + 10 }, (_, i) => `x${i}`)
    expect(coerceHistories({ k: long }).k).toHaveLength(MINIBUFFER_HISTORY_MAX)
  })
})

describe('capRings —— 环的个数封顶', () => {
  // ⚠️ 这道闸防的是「historyKey 里拼进了可变的东西」:环的个数会无上界地涨,
  //    而它每次都整份落盘。
  it('★ 超了就只留最早那批键', () => {
    const many: Record<string, number> = {}
    for (let i = 0; i < MINIBUFFER_RINGS_MAX + 5; i++) many[`k${i}`] = i
    const out = capRings(many)
    expect(Object.keys(out)).toHaveLength(MINIBUFFER_RINGS_MAX)
    expect(out['k0']).toBe(0)
    expect(out[`k${MINIBUFFER_RINGS_MAX}`]).toBeUndefined()
  })

  it('没超时返回原对象', () => {
    const few = { a: 1 }
    expect(capRings(few)).toBe(few)
  })
})

describe('rankCandidates —— 候选排序', () => {
  // 候选列表本身的顺序常常是有意义的(分支按最近提交排),打字之前不该动它。
  it('★ 空 query 原样给全部,不重排', () => {
    const list = ['zeta', 'alpha', 'main']
    expect(rankCandidates('', list)).toEqual(list)
    expect(rankCandidates('   ', list)).toEqual(list)
  })

  // rankPath 拿 `/` 之后那一段当 basename:`feature/x` 的末段是 `x`(不含 feature,
  // 只有整条含 ⇒ 第 1 档),`feature-b` 的末段就是它自己(⇒ 第 0 档)。
  // ⚠️ 反例值得写在这儿:`['feature/hotfix', 'fix-b']` 打 `fix` 时**两条都是第 0 档**
  //    (末段 `hotfix` 也含 fix),那时保持原序才是对的 —— 见下面「同分保持原序」那条。
  it('末段的连续子串排在整条的前面', () => {
    expect(rankCandidates('feature', ['feature/x', 'feature-b'])).toEqual(['feature-b', 'feature/x'])
  })

  it('模糊子序列也算命中,但排在后面', () => {
    expect(rankCandidates('mn', ['main', 'mn'])).toEqual(['mn', 'main'])
  })

  it('压根不匹配的不出现', () => {
    expect(rankCandidates('zzz', ['main', 'dev'])).toEqual([])
  })

  // 拼音是**兜底档**:它只扩大结果集,不改变本来就能命中的那些的次序(pinyin.ts 那条纪律)。
  it('★ 中文候选用拼音首字母也筛得到', () => {
    expect(rankCandidates('xzb', ['写周报', '提交代码'])).toEqual(['写周报'])
  })

  it('★ 同分时保持原始顺序(不按长度排 —— 那是文件路径才要的)', () => {
    expect(rankCandidates('a', ['aaa', 'ab', 'ac'])).toEqual(['aaa', 'ab', 'ac'])
  })

  // 用户 2026-11-13 截图:切换项目里打「nginx pub」→「没有匹配的」。老版本连空格一起当一整串比。
  it('★ 空格分词,词与词 AND,不要求相邻也不要求顺序', () => {
    const list = ['nginx-conf', 'pub-nginx-online', 'publish', 'nginx_publish']
    expect(rankCandidates('nginx pub', list)).toEqual(['pub-nginx-online', 'nginx_publish'])
    expect(rankCandidates('pub nginx', list)).toEqual(['pub-nginx-online', 'nginx_publish'])
    expect(rankCandidates('  nginx   pub  ', list)).toEqual(['pub-nginx-online', 'nginx_publish'])
  })

  it('多词按最勉强的那个词定档:两个都连续命中的排在有一个只模糊命中的前面', () => {
    // 'n-g-i-n-x pub' 里 nginx 只是子序列(第 2 档),'nginx pub' 里是连续子串(第 0 档)。
    expect(rankCandidates('nginx pub', ['n-g-i-n-x pub', 'nginx pub'])).toEqual(['nginx pub', 'n-g-i-n-x pub'])
  })

  it('★ 拼音逐词兜底,中英混打也成立', () => {
    expect(rankCandidates('luren pifu', ['路人日记皮肤', '路人笔记'])).toEqual(['路人日记皮肤'])
    expect(rankCandidates('路人 pf', ['路人日记皮肤', '路人笔记'])).toEqual(['路人日记皮肤'])
  })
})

describe('candidateHits —— 加粗的字', () => {
  it('★ 多词各自的命中都亮', () => {
    expect(candidateHits('nginx pub', 'pub-nginx-online')).toEqual([
      [0, 3],
      [4, 9]
    ])
  })

  // 这一行是按好几个字段拼起来筛的(M-x:id + 中文名),画的时候一列一列各算各的。
  // 全有全无的话「git 推送」两列都不亮。
  it('★ 某个词不在这一列里就跳过它,别让整列都不亮', () => {
    expect(candidateHits('git 推送', 'git-push')).toEqual([[0, 3]])
    expect(candidateHits('git 推送', '推送到远端')).toEqual([[0, 2]])
  })

  it('拼音那个词亮到对应的汉字上', () => {
    // 路人日记皮肤:「路人」直接命中 [0,2),pf 拼音命中 皮肤 [4,6)
    expect(candidateHits('路人 pf', '路人日记皮肤')).toEqual([
      [0, 2],
      [4, 6]
    ])
  })
})
