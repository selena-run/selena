// `/` 菜单的排序(slash-match.ts)。
//
// 这一份钉的两件事,都是"错了也跑得下去"的那种:
//  · 分档的**相对顺序** —— 错了菜单还是会弹,只是第一条不是你想要的那条,而人会怪自己记错;
//  · frecency 是**弱信号** —— 一旦让它跨档插队,同样的输入今天和昨天给的第一条不一样。

import { describe, it, expect } from 'vitest'
import {
  coerceRecentSlash,
  coerceSlashCounts,
  findSlashCommand,
  hotSlashNames,
  noteSlashCount,
  noteSlashUsed,
  rankSlashCommands,
  slashUsedOnSend,
  SLASH_COUNT_KEEP
} from './slash-match'
import type { SlashCommandInfo } from '../../shared/agent'

const c = (name: string, description = '', extra: Partial<SlashCommandInfo> = {}): SlashCommandInfo => ({
  name,
  description,
  argumentHint: '',
  ...extra
})
const names = (list: SlashCommandInfo[]): string[] => list.map((x) => x.name)

describe('rankSlashCommands —— 分档', () => {
  const pool = [c('context-usage'), c('usage'), c('compact', '整理当前对话的上下文'), c('code-review')]

  it('精确等于排第一,哪怕它在表里靠后', () => {
    expect(names(rankSlashCommands('usage', pool))[0]).toBe('usage')
  })

  it('★ 前缀单独成档,压过"连续子串"', () => {
    // `/usage` 和 `/context-usage` 在子串那一档上并列 —— 打 `usa` 想要的显然是前者。
    expect(names(rankSlashCommands('usa', pool))).toEqual(['usage', 'context-usage'])
  })

  it('连续子串 > 子序列', () => {
    expect(names(rankSlashCommands('pact', pool))).toEqual(['compact'])
    expect(names(rankSlashCommands('cmpt', pool))).toEqual(['compact']) // 子序列
  })

  it('描述是兜底档 —— 名字命中的排在它前面', () => {
    const p = [c('summarize', '把上下文整理一下'), c('compact', '整理上下文')]
    // 打 `整理` 两条描述都中,保持引擎顺序;打 `comp` 时名字命中的那条必须在前。
    expect(names(rankSlashCommands('整理', p))).toEqual(['summarize', 'compact'])
    expect(names(rankSlashCommands('comp', p))).toEqual(['compact'])
  })

  it('同义名参与匹配,但给出来的是主名', () => {
    // SDK 原话:/cost 和 /stats 都指向 /usage(sdk.d.ts:8206)。
    const p = [c('usage', '', { aliases: ['cost', 'stats'] })]
    expect(names(rankSlashCommands('cost', p))).toEqual(['usage'])
    expect(names(rankSlashCommands('stat', p))).toEqual(['usage'])
  })

  it('主名前缀压过同义名前缀', () => {
    const p = [c('usage', '', { aliases: ['costs'] }), c('costing')]
    expect(names(rankSlashCommands('cost', p))).toEqual(['costing', 'usage'])
  })

  it('★ 但**打全了的同义名**是精确档,压过别人的主名前缀', () => {
    // 打全 `cost` 的人想要的就是 `/cost`(CLI 里它直接指向 /usage,sdk.d.ts:8206)——
    // 这一档和"打全主名"同级,理由一样:打全了却不是第一条,人会以为菜单坏了。
    const p = [c('usage', '', { aliases: ['cost'] }), c('costing')]
    expect(names(rankSlashCommands('cost', p))).toEqual(['usage', 'costing'])
  })

  it('一条都不中 → 空(菜单不弹)', () => {
    expect(rankSlashCommands('zzzz', pool)).toEqual([])
  })
})

describe('rankSlashCommands —— terminal 与空查询', () => {
  it('★ terminal 的那几条不进菜单(这里没有终端可退)', () => {
    const p = [c('exit', '', { terminal: true }), c('compact')]
    expect(names(rankSlashCommands('', p))).toEqual(['compact'])
    // 打全了也不给 —— 滤的是"能不能用",不是"搜不搜得到"。
    expect(rankSlashCommands('exit', p)).toEqual([])
  })

  it('空查询 = 最近用过的排前面,其余保持引擎顺序', () => {
    const p = [c('a'), c('b'), c('c')]
    expect(names(rankSlashCommands('', p))).toEqual(['a', 'b', 'c'])
    expect(names(rankSlashCommands('', p, { recent: ['c', 'b'] }))).toEqual(['c', 'b', 'a'])
  })

  it('名字是空串的条目直接丢(引擎/缓存里的脏数据)', () => {
    expect(names(rankSlashCommands('', [c(''), c('ok')]))).toEqual(['ok'])
  })

  // ★ 真实现场(用户 2026-09-18):引擎报了四条一模一样的 `selena-skills:archify`,
  //   菜单画了六行,而 ⌃N/⌃P 只能在最后两行之间来回。重名 = `key={c.name}` 撞车,代价
  //   落在**列表变短**那一刻:旧节点不走(实测 6→2 只掉到 5),那四行是僵尸,导航够不着。
  //   SDK 会给重复项是已知的,agent-helpers.ts:305 记着 2026-09-11 那次同源现场。
  it('★ 同名只留一条 —— 重名让旧行赖在 DOM 里,屏幕上的行数和结果数对不上', () => {
    const dup = [c('archify', '画架构'), c('archify', '画架构'), c('archify', '画架构'), c('debug')]
    expect(names(rankSlashCommands('', dup))).toEqual(['archify', 'debug'])
    expect(names(rankSlashCommands('arch', dup))).toEqual(['archify'])
  })

  it('同名留**第一条** —— 和 dedupeCapabilityNames 一个口径,不去挑"哪条更全"', () => {
    const dup = [c('x', '先来的'), c('x', '后来的,描述更长')]
    expect(rankSlashCommands('', dup)[0]?.description).toBe('先来的')
  })
})

describe('frecency 是弱信号', () => {
  it('★ 只在同档内排序,绝不跨档插队', () => {
    const p = [c('compact'), c('completion')]
    // `compact` 和 `completion` 打 `comp` 时同为前缀档 → 最近用过的赢。
    expect(names(rankSlashCommands('comp', p, { recent: ['completion'] }))).toEqual(['completion', 'compact'])
    // 但打全 `compact` 时它是精确档,再"最近"也顶不上来。
    expect(names(rankSlashCommands('compact', p, { recent: ['completion'] }))[0]).toBe('compact')
  })

  it('同档同名次时按引擎顺序 —— 同样的输入永远给同样的结果', () => {
    const p = [c('ax'), c('ay')]
    expect(names(rankSlashCommands('a', p))).toEqual(['ax', 'ay'])
    expect(names(rankSlashCommands('a', p))).toEqual(['ax', 'ay'])
  })

  it('limit 截断', () => {
    const p = [c('a1'), c('a2'), c('a3')]
    expect(names(rankSlashCommands('a', p, { limit: 2 }))).toEqual(['a1', 'a2'])
    expect(names(rankSlashCommands('', p, { limit: 1 }))).toEqual(['a1'])
  })
})

describe('noteSlashUsed / coerceRecentSlash', () => {
  it('顶到最前 + 去重', () => {
    expect(noteSlashUsed(['b', 'a'], 'a')).toEqual(['a', 'b'])
    // 不去重的话连按五次同一条,前五名全是它 —— 正好把常用的另外几条挤出榜。
    expect(noteSlashUsed(['a'], 'a')).toEqual(['a'])
  })

  it('★ coerce 不拿"已知命令表"筛 —— 渲染层没有那张表', () => {
    // 斜杠命令是引擎报上来的,随技能增删而变。留一条早就删掉的命令是无害的:
    // 它匹配不上任何候选,自然不会出现在菜单里。
    expect(coerceRecentSlash(['gone-long-ago', 'compact'])).toEqual(['gone-long-ago', 'compact'])
  })

  it('脏数据只做形状检查', () => {
    expect(coerceRecentSlash(null)).toEqual([])
    expect(coerceRecentSlash('不是数组')).toEqual([])
    expect(coerceRecentSlash(['a', 7, '', null, 'a', 'b'])).toEqual(['a', 'b'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 火苗记号(§4.3.1)。它和排序**吃的是两份不同的数据**,这一段钉的就是那条分界:
// 用户 2026-09-17 的原话「挂火苗的应该是高频使用的,不是最近使用的」。
// 混起来的后果不报错,只是记号开始说谎 —— 一条昨天偶然用过一次的命令顶着火苗排在
// 你天天用的那条前面,而人会以为自己记错了哪条常用。
// ─────────────────────────────────────────────────────────────────────────────
describe('hotSlashNames —— 挂火苗的是"用得多"的', () => {
  it('★ 按次数取前三,不是按最近', () => {
    const hot = hotSlashNames({ compact: 9, usage: 5, init: 3, 'code-review': 2 })
    expect([...hot].sort()).toEqual(['compact', 'init', 'usage'])
    // 第四名进不来 —— 封顶三枚,理由见 HOT_SLASH_MAX 的注释(用久了每条都用过 = 记号失效)。
    expect(hot.has('code-review')).toBe(false)
  })

  it('★ 只用过一次的不算"高频"', () => {
    // 头几天一枚火苗都没有是**对的**:那时确实还没有"高频"这回事。
    expect(hotSlashNames({ compact: 1, usage: 1 }).size).toBe(0)
    expect(hotSlashNames({ compact: 2 })).toEqual(new Set(['compact']))
  })

  it('并列时按名字定序 —— 同样的数据永远给同样的三枚', () => {
    const a = hotSlashNames({ d: 4, a: 4, c: 4, b: 4 })
    expect([...a]).toEqual(['a', 'b', 'c'])
  })

  it('空表 / 缺席 / 脏值', () => {
    expect(hotSlashNames(undefined).size).toBe(0)
    expect(hotSlashNames({}).size).toBe(0)
  })
})

describe('noteSlashCount / coerceSlashCounts', () => {
  it('次数 +1,不动别人', () => {
    expect(noteSlashCount({ a: 2 }, 'a')).toEqual({ a: 3 })
    expect(noteSlashCount({ a: 2 }, 'b')).toEqual({ a: 2, b: 1 })
  })

  it('★ 纯函数 —— 原对象一个字节都不动(调用点是 setState 的 updater)', () => {
    const prev = { a: 1 }
    noteSlashCount(prev, 'a')
    expect(prev).toEqual({ a: 1 })
  })

  it('超长时砍掉**次数最少**的那些,不是整表清零', () => {
    const big: Record<string, number> = {}
    for (let i = 0; i < SLASH_COUNT_KEEP; i++) big[`c${i}`] = i + 1
    const next = noteSlashCount(big, 'newcomer')
    expect(Object.keys(next).length).toBe(SLASH_COUNT_KEEP)
    // 次数最高的那条必须还在 —— 清零会让"高频"每隔一阵重来一遍。
    expect(next[`c${SLASH_COUNT_KEEP - 1}`]).toBe(SLASH_COUNT_KEEP)
    // 被砍的是垫底那条(次数 1),而不是刚进来的新条目。
    expect(next['c0']).toBeUndefined()
    expect(next['newcomer']).toBe(1)
  })

  it('存档里的脏值只做形状检查', () => {
    expect(coerceSlashCounts(null)).toEqual({})
    expect(coerceSlashCounts([1, 2])).toEqual({})
    // 负数 / 小数 / 0 / 非数字一律丢:它们只可能来自手改存档,而排序拿它们会给出
    // 一个谁都解释不了的顺序。
    expect(coerceSlashCounts({ a: 3, b: -1, c: 1.5, d: 0, e: '7', '': 9 })).toEqual({ a: 3 })
  })
})

describe('slashUsedOnSend —— 手打全名也要算一次', () => {
  // ★ 用户 2026-09-18 的现场:「为什么我始终没有看到火焰图标」。在这之前次数只在
  //   `selectSlash`(从菜单里选中)那一下涨,而他一直是手打 `/help` 回车 —— 一次都不算。
  const pool = [
    c('compact', '整理上下文'),
    c('usage', '看额度', { aliases: ['cost', 'stats'] }),
    c('exit', '退出终端', { terminal: true })
  ]

  it('★ 手打全名 + 参数 → 记在这条命令头上', () => {
    expect(slashUsedOnSend('/compact 保留重点', pool)).toBe('compact')
  })

  it('只打了命令、还没打空格也算 —— 这是最常见的一句', () => {
    expect(slashUsedOnSend('/compact', pool)).toBe('compact')
  })

  it('别名算在**规范名**头上 —— 菜单画的是规范名,火苗也挂在它上面', () => {
    expect(slashUsedOnSend('/cost', pool)).toBe('usage')
    expect(slashUsedOnSend('/STATS 这周', pool)).toBe('usage') // 大小写不敏感
  })

  it('★ 池子里查不到的**一律不记** —— 这是这个函数存在的全部理由', () => {
    // 打错字、或者这台引擎上根本没有的命令。记进去就永远占着 SLASH_COUNT_KEEP 的一格,
    // 而它连菜单都进不去 —— 只有后果,没有现场。
    expect(slashUsedOnSend('/compcat', pool)).toBeNull()
    expect(slashUsedOnSend('/help', pool)).toBeNull()
  })

  it('terminal 的那几条不记 —— 它们进不了菜单(SL9),口径跟着菜单走', () => {
    expect(slashUsedOnSend('/exit', pool)).toBeNull()
  })

  it('★ 正文里的斜杠一个都不记 —— 口径复用 matchSlash,不另写一份正则', () => {
    // 这四句在菜单那边也都不弹(matchSlash 要求 `/` 在第 0 个字符)。两处口径一旦分叉,
    // 表现就是"菜单根本没弹的东西却被记了一笔",没有任何报错。
    expect(slashUsedOnSend('看一下 src/main/store.ts', pool)).toBeNull()
    expect(slashUsedOnSend('9/17 那次会议', pool)).toBeNull()
    expect(slashUsedOnSend(' /compact', pool)).toBeNull() // 前面有空格 = 菜单也不弹
    expect(slashUsedOnSend('/', pool)).toBeNull() // 光一个斜杠,还没打命令名
  })

  it('池子还没到手时不抛(冷启动那一刻 tab.commands 是 undefined)', () => {
    expect(slashUsedOnSend('/compact', undefined)).toBeNull()
    expect(slashUsedOnSend('/compact', null)).toBeNull()
    expect(slashUsedOnSend('/compact', [])).toBeNull()
  })

  it('两次之后就够门槛了 —— 这才是用户要的那枚火苗', () => {
    let counts: Record<string, number> = {}
    for (const line of ['/compact 第一次', '/compact 第二次']) {
      const used = slashUsedOnSend(line, pool)
      if (used) counts = noteSlashCount(counts, used)
    }
    expect(counts).toEqual({ compact: 2 })
    expect([...hotSlashNames(counts)]).toEqual(['compact'])
  })
})

describe('findSlashCommand —— 两个调用点共用的那套别名规则', () => {
  const pool = [c('usage', '看额度', { aliases: ['cost'] }), c('exit', '', { terminal: true })]

  it('名字或别名都认,大小写不敏感', () => {
    expect(findSlashCommand(pool, 'usage')?.name).toBe('usage')
    expect(findSlashCommand(pool, 'Cost')?.name).toBe('usage')
    expect(findSlashCommand(pool, 'nope')).toBeNull()
  })

  it('★ 这一层**不**滤 terminal —— 滤不滤是调用点的决定', () => {
    // 计数那一路要滤(记号跟着菜单走),参数提示那一路不滤(它只是照着正文解释)。
    expect(findSlashCommand(pool, 'exit')?.name).toBe('exit')
  })

  it('空 token / 空池子不抛', () => {
    expect(findSlashCommand(pool, undefined)).toBeNull()
    expect(findSlashCommand(pool, '')).toBeNull()
    expect(findSlashCommand(null, 'usage')).toBeNull()
  })
})
