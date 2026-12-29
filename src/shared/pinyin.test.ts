// shared/pinyin.ts 的闸。
//
// 两件事必须钉住:
//  ① **该中的要中** —— 首字母 / 全拼 / 混合三种打法都是用户真会用的,漏一种这功能就白做。
//  ② **打英文时行为不变** —— 拼音是兜底档。这一组红了,说明它开始抢原有子串匹配的活,
//     用户会看到一堆莫名其妙的条目冒出来。

import { describe, expect, it } from 'vitest'
import { matchesPinyin, matchesWords } from './pinyin'

describe('该中的几种打法', () => {
  it('首字母 —— 最常用的那种', () => {
    expect(matchesPinyin('写周报', 'zhb')).toBe(true)
    expect(matchesPinyin('提交代码到主干', 'tjdm')).toBe(true)
  })
  it('全拼', () => {
    expect(matchesPinyin('写周报', 'zhoubao')).toBe(true)
  })
  it('混合:头一个字打全拼、后面偷懒用首字母', () => {
    expect(matchesPinyin('周会纪要', 'zhouhjy')).toBe(true)
    expect(matchesPinyin('周会纪要', 'zhhjy')).toBe(true)
  })
  it('不从头开始也算 —— 想到哪个词就打哪个', () => {
    expect(matchesPinyin('写周报', 'bao')).toBe(true)
  })
  it('多音字按词读 —— 「重庆」是 chongqing 不是 zhongqing', () => {
    expect(matchesPinyin('重庆火锅', 'cq')).toBe(true)
  })
  it('中英混排的标题照样能按中文部分找', () => {
    expect(matchesPinyin('修复 bug 的那条', 'xf')).toBe(true)
  })
  it('拼音对不上就是不中', () => {
    expect(matchesPinyin('写周报', 'xyz')).toBe(false)
  })
  it('大小写不敏感', () => {
    expect(matchesPinyin('写周报', 'ZHB')).toBe(true)
  })
})

describe('三条闸门各自短路', () => {
  it('query 不是纯 ASCII 字母 —— 用户已经在打中文/数字/符号了,交给原有子串匹配', () => {
    expect(matchesPinyin('写周报', '周报')).toBe(false)
    expect(matchesPinyin('写周报 2 期', 'zhb2')).toBe(false)
    expect(matchesPinyin('写周报', 'zh b')).toBe(false)
  })
  it('text 里没有汉字 —— 直接不进词典(这道闸是 69 倍的性能差)', () => {
    expect(matchesPinyin('src/main/store.ts', 'src')).toBe(false)
    expect(matchesPinyin('', 'abc')).toBe(false)
  })
  it('空 query / 超长 query', () => {
    expect(matchesPinyin('写周报', '')).toBe(false)
    expect(matchesPinyin('写周报', '   ')).toBe(false)
    expect(matchesPinyin('写周报', 'z'.repeat(65))).toBe(false)
  })
  it('query 两头的空白不算数', () => {
    expect(matchesPinyin('写周报', '  zhb  ')).toBe(true)
  })
})

describe('打英文关键词时不该把中文条目捞进来', () => {
  // 12 条真实感的中文待办 × 用户真会打的英文词。'any' 精度下 `a` 会命中全部 12 条 ——
  // 这一组就是当初否掉 'any'、选定 'start' 的那份实测,固化在这儿防止有人回头改精度。
  const TITLES = [
    '写周报',
    '周会纪要同步',
    '排查线上接口超时',
    '给云海回消息',
    '提交代码评审',
    '订会议室',
    '看看监控告警',
    '更新部署脚本',
    '和产品对齐需求',
    '整理季度目标',
    '修复登录态失效',
    '把配置迁到新集群'
  ]
  const noise = (q: string): string[] => TITLES.filter((t) => matchesPinyin(t, q))

  it('单字母不该扫中一大片', () => {
    expect(noise('a')).toEqual([])
    expect(noise('e')).toEqual([])
  })
  it('常见英文缩写不该乱命中', () => {
    for (const q of ['git', 'api', 'todo', 'mr', 'log', 'test', 'fix', 'k8s', 'pr', 'ci']) {
      expect(noise(q)).toEqual([])
    }
  })
  it('拼音真对得上的那种"误命中"是可以接受的 —— db = 季「度」目「标」', () => {
    expect(noise('db')).toEqual(['整理季度目标'])
  })
})

describe('matchesWords —— 一句话里的几个词都要中', () => {
  it('★ 每个词各自命中,不要求挨着/顺序/同一份', () => {
    expect(matchesWords(['快捷键', '输入'], '输入 快捷')).toBe(true)
    expect(matchesWords(['快捷键', '输入'], '快捷 外观')).toBe(false)
  })
  it('★ 拼音逐词兜底;大小写不敏感;空查询给 true', () => {
    expect(matchesWords(['写周报'], 'zhb')).toBe(true)
    expect(matchesWords(['Leader 前缀键', '输入'], 'leader qzj')).toBe(true)
    expect(matchesWords(['任何'], '   ')).toBe(true)
  })
})
