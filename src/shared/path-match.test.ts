// shared/path-match.ts 的闸。
//
// 它存在的理由:**高亮的字符必须就是"让这条结果被选中"的那些字符。** rankPath(main 筛选)
// 和 matchRanges(⌘P 高亮)是同一套分层的两个出口,一旦有人只改一边,下面第三组会红。

import { describe, expect, it } from 'vitest'
import { isContiguousMatch, matchRanges, rankMatches, rankPath } from './path-match'

/** 用区间把命中的字符抠出来,方便断言"到底亮了哪几个字"。 */
function hit(q: string, path: string): string {
  return matchRanges(q, path)
    .map(([a, b]) => path.slice(a, b))
    .join('|')
}

describe('rankPath 的分层', () => {
  it('文件名里的连续子串最优(0)', () => {
    expect(rankPath('alarm', 'src/main/alarm-judge.ts')).toBe(0)
  })
  it('只在目录里连续命中排第二(1)', () => {
    expect(rankPath('main', 'src/main/store.ts')).toBe(1)
  })
  it('打散了但顺序对的算模糊命中(2)', () => {
    // r(1) … m(13)a(14)t(15) —— 既不是 basename 子串也不是整条路径的子串
    expect(rankPath('rmat', 'src/renderer/material.svg')).toBe(2)
  })
  it('顺序不对就是不匹配(-1)', () => {
    expect(rankPath('mrala', 'src/main/alarm.ts')).toBe(-1)
  })
})

describe('matchRanges 亮哪几个字', () => {
  it('文件名命中时只亮文件名那一段 —— 目录里同名的字不跟着亮', () => {
    expect(hit('main', 'src/main/main.ts')).toBe('main')
    expect(matchRanges('main', 'src/main/main.ts')).toEqual([[9, 13]]) // basename 从 9 开始
  })
  it('文件名里没有才退到目录', () => {
    expect(matchRanges('main', 'src/main/store.ts')).toEqual([[4, 8]])
  })
  it('模糊命中把相邻的字符并成一段,不切碎', () => {
    expect(hit('srcmain', 'src/main/x.ts')).toBe('src|main')
  })
  it('大小写不敏感,但区间落在原始大小写的路径上', () => {
    expect(hit('README', 'docs/readme.md')).toBe('readme')
  })
  it('空 query / 不匹配都返回空数组(= 不高亮)', () => {
    expect(matchRanges('', 'src/main/x.ts')).toEqual([])
    expect(matchRanges('  ', 'src/main/x.ts')).toEqual([])
    expect(matchRanges('zzz', 'src/main/x.ts')).toEqual([])
  })
})

describe('rankMatches(⌘P 与 main 共用的那个出口)', () => {
  const PATHS = [
    'src/main/alarm-judge.ts',
    'src/main/alarm-probe.test.ts',
    'src/renderer/src/icons/material/svg/alarm.svg',
    'src/shared/store.ts'
  ]
  it('空 query = 不筛,给前 limit 条(原样顺序)', () => {
    expect(rankMatches('', PATHS, 2)).toEqual(PATHS.slice(0, 2))
  })
  it('命中的都在,不匹配的被筛掉;同分按路径长短排', () => {
    // 'alarm' 在前三条的文件名里(都是 score 0),store.ts 压根不匹配 → 只剩三条,
    // 顺序由路径长度决定(23 < 28 < 44)。
    expect(rankMatches('alarm', PATHS, 10)).toEqual([
      'src/main/alarm-judge.ts',
      'src/main/alarm-probe.test.ts',
      'src/renderer/src/icons/material/svg/alarm.svg'
    ])
  })
  it('同分时短路径先出来', () => {
    const ranked = rankMatches('alarm', PATHS, 10)
    expect(ranked[0].length).toBeLessThanOrEqual(ranked[1].length)
  })
  it('limit 是硬上限', () => {
    expect(rankMatches('s', PATHS, 2)).toHaveLength(2)
  })
})

// 「最近碰过的文件排前面」这一路(renderer/frecency.ts + ⌥M p f 的三档)。
// 这一组盯的是**它的边界**:recency 只在同档内起作用,以及 exclude 减的是不是这一轮画的。
describe('rankMatches 的 recent / exclude(⌥M p f 分档用)', () => {
  const PATHS = [
    'src/main/alarm-judge.ts',
    'src/main/alarm-probe.test.ts',
    'src/renderer/src/icons/material/svg/alarm.svg',
    'src/shared/store.ts'
  ]

  it('同档内「最近碰过」的排前面 —— 盖过"短路径优先"那条老规则', () => {
    // 三条都是 score 0(文件名里有 alarm),原本按长度排;把最长那条标成最近之后它进第一名。
    const svg = 'src/renderer/src/icons/material/svg/alarm.svg'
    expect(rankMatches('alarm', PATHS, 10, { recent: [svg] })[0]).toBe(svg)
  })

  it('recent 之间按位次排(最近的更前)', () => {
    const a = 'src/main/alarm-probe.test.ts'
    const b = 'src/renderer/src/icons/material/svg/alarm.svg'
    expect(rankMatches('alarm', PATHS, 10, { recent: [b, a] }).slice(0, 2)).toEqual([b, a])
    expect(rankMatches('alarm', PATHS, 10, { recent: [a, b] }).slice(0, 2)).toEqual([a, b])
  })

  it('★ 不跨档插队 —— 打全了名字的那条必须还在第一名', () => {
    // 'store' 连续命中 store.ts 的 basename(0 档);`todo-core.ts` 只是模糊子序列命中
    // (s·t·o·r·e 散落在整条路径里,2 档)。把后者标成"刚打开过",它也不许越过 0 档那条。
    // 这正是用户否掉的那个"插队资格闸门"想解决的问题 —— 直接不让它跨档,比加闸门简单。
    const fuzzy = 'src/renderer/todo-core.ts'
    const ranked = rankMatches('store', [...PATHS, fuzzy], 10, { recent: [fuzzy] })
    expect(ranked).toEqual(['src/shared/store.ts', fuzzy])
  })

  it('recent 里有表里已经不存在的路径 —— 忽略,不炸也不占位', () => {
    expect(rankMatches('alarm', PATHS, 10, { recent: ['deleted/gone.ts'] })).toEqual(
      rankMatches('alarm', PATHS, 10)
    )
  })

  it('exclude 把已经画在上面几档的那些减掉(有 query / 空 query 都减)', () => {
    const shown = new Set(['src/main/alarm-judge.ts'])
    expect(rankMatches('alarm', PATHS, 10, { exclude: shown })).toEqual([
      'src/main/alarm-probe.test.ts',
      'src/renderer/src/icons/material/svg/alarm.svg'
    ])
    expect(rankMatches('', PATHS, 2, { exclude: shown })).toEqual([
      'src/main/alarm-probe.test.ts',
      'src/renderer/src/icons/material/svg/alarm.svg'
    ])
  })

  it('★ 空 query 时 recent **不**改顺序 —— 否则「文件」档变成第三个「最近」档', () => {
    const svg = 'src/renderer/src/icons/material/svg/alarm.svg'
    expect(rankMatches('', PATHS, 4, { recent: [svg] })).toEqual(PATHS)
  })

  it('两个选项都不给时,和老签名一个字不差(泛化不改行为)', () => {
    expect(rankMatches('alarm', PATHS, 10, {})).toEqual(rankMatches('alarm', PATHS, 10))
  })
})

describe('多词查询(空格分词,词与词 AND)', () => {
  const PATHS = [
    'src/mobile/index.html',
    'architecture/index.html',
    'src/main/latest-html.ts',
    'src/renderer/index.html',
    'design-mockups/helm.html'
  ]
  it('"index html" 命中所有 index.html —— 老版本把空格当字面字符匹配,一条都找不到', () => {
    expect(rankMatches('index html', PATHS, 10)).toEqual([
      'src/mobile/index.html',
      'architecture/index.html',
      'src/renderer/index.html'
    ])
  })
  it('两个词都要命中同一条路径,只有一个词命中不算', () => {
    // 'helm' 只在 helm.html 里,'index' 不在 —— AND 之后应该什么都筛不出来
    expect(rankMatches('index helm', PATHS, 10)).toEqual([])
  })
  it('多余的空白(连续空格 / 首尾空格)不影响分词', () => {
    expect(rankMatches('  index   html  ', PATHS, 10)).toEqual(rankMatches('index html', PATHS, 10))
  })
  it('matchRanges 对多词也是 AND:两个词的区间都给,合并相邻/重叠的段', () => {
    // 'index' 命中 [0,5),'html' 命中 [6,10) —— 中间隔着一个 '.',不相邻,两段都在
    expect(matchRanges('index html', 'index.html')).toEqual([
      [0, 5],
      [6, 10]
    ])
  })
  it('matchRanges 只有一个词命中时,整条 query 判不匹配 —— 返回空数组', () => {
    expect(matchRanges('index helm', 'index.html')).toEqual([])
  })
  it('rankMatches 与 matchRanges 在多词场景下也保持"匹配 ⟺ 有高亮区间"一致', () => {
    for (const p of PATHS) {
      const ranked = rankMatches('index html', PATHS, PATHS.length).includes(p)
      expect(matchRanges('index html', p).length > 0).toBe(ranked)
    }
  })
})

describe('两个出口对同一条路径的判断一致', () => {
  const PATHS = [
    'src/main/alarm-judge.ts',
    'src/main/alarm-probe.test.ts',
    'src/renderer/src/icons/material/svg/angular-component.svg',
    'src/shared/store.ts',
    'README.md'
  ]
  const QUERIES = ['alarm', 'main', 'arm', 'sst', 'zzz', 'RE', 'svg', 'a']
  it('rankPath 说匹配 ⟺ matchRanges 给出区间', () => {
    for (const p of PATHS) {
      for (const q of QUERIES) {
        const matched = rankPath(q.trim().toLowerCase(), p.toLowerCase()) >= 0
        expect([q, p, matched]).toEqual([q, p, matchRanges(q, p).length > 0])
      }
    }
  })
  it('区间抠出来的字符,拼起来正好是 query(忽略大小写)', () => {
    for (const p of PATHS) {
      for (const q of QUERIES) {
        const picked = hit(q, p).replace(/\|/g, '')
        if (picked) expect(picked.toLowerCase()).toBe(q.trim().toLowerCase())
      }
    }
  })
})

describe('isContiguousMatch —— 文件树过滤框只要连续子串命中', () => {
  const paths = [
    'applications/infra/kafka-demo-server/base/deployment.yaml',
    'applications/dify-system/dify/base/dify-worker.deployment.yaml',
    'applications/infra/foo/kd.yaml',
    'applications/infra/foo/base/service.yaml',
  ]

  it('截图那个案例:kd.yaml 只剩真叫 kd.yaml 的那条,不再命中 kafka…/deployment.yaml', () => {
    const r = rankMatches('kd.yaml', paths, 200).filter((p) => isContiguousMatch('kd.yaml', p))
    expect(r).toEqual(['applications/infra/foo/kd.yaml'])
  })

  it('路径里的连续子串也算(base/deploy),多词仍是 AND', () => {
    expect(isContiguousMatch('base/deploy', paths[0])).toBe(true)
    expect(isContiguousMatch('kafka deploy', paths[0])).toBe(true)
    expect(isContiguousMatch('kafka worker', paths[0])).toBe(false)
  })

  it('有一个词只是模糊子序列命中,整条就不算', () => {
    expect(rankPath('kdpl', paths[0].toLowerCase())).toBe(2) // 前提:确实是模糊命中
    expect(isContiguousMatch('kdpl', paths[0])).toBe(false)
    expect(isContiguousMatch('kafka kdpl', paths[0])).toBe(false)
  })

  it('截断后再筛不会漏严格命中 —— 严格命中整体排在所有模糊命中前面', () => {
    // 造 300 条模糊命中 + 3 条严格命中,严格的故意放在最后、路径还更长
    const fuzzy = Array.from({ length: 300 }, (_, i) => `k${i}/d/a.yaml`)
    const strict = ['very/long/prefix/that/sorts/late/kd.yaml', 'x/kd.yaml.bak', 'y/kd.yaml']
    const r = rankMatches('kd.yaml', [...fuzzy, ...strict], 200)
    expect(r.filter((p) => isContiguousMatch('kd.yaml', p)).sort()).toEqual([...strict].sort())
  })
})

// ── 新引擎 × 旧实现的随机对照(2026-12-11)────────────────────────────────────
//
// rankIndex 换了算法(预算 + 位掩码快拒 + 分桶 + 边打字边收窄),声称**打分规则一个字没改**。
// 这一组钉的就是这句话:下面 `rankMatchesRef` 是换引擎之前 rankMatches 的原样拷贝,两边在
// 随机路径表 × 随机查询 × 随机 exclude/recent/limit 上逐条比(含同分条目的先后)。
// 收窄是有状态的,所以同一个 PathIndex 上连续喂"打字序列"(延长、退格、加词、换词混着来),
// 每一步都和无状态的旧实现比 —— 状态用错了(该全量扫却拿了旧幸存者)这里会红。
import { preparePaths, rankIndex, splitTokens } from './path-match'

function rankMatchesRef(rawQuery: string, paths: readonly string[], limit: number, opts?: { recent?: readonly string[]; exclude?: ReadonlySet<string> }): string[] {
  const exclude = opts?.exclude
  const pool = exclude && exclude.size > 0 ? paths.filter((p) => !exclude.has(p)) : paths
  const tokens = splitTokens(rawQuery)
  if (tokens.length === 0) return pool.slice(0, limit)
  const rank = new Map<string, number>()
  if (opts?.recent) opts.recent.forEach((p, i) => { if (!rank.has(p)) rank.set(p, i) })
  const recentRank = (p: string): number => rank.get(p) ?? Number.MAX_SAFE_INTEGER
  type C = { path: string; lower: string; sum: number; worst: number }
  let cs: C[] = pool.map((path) => ({ path, lower: path.toLowerCase(), sum: 0, worst: -1 }))
  for (const token of tokens) {
    const next: C[] = []
    for (const c of cs) {
      const s = rankPath(token, c.lower)
      if (s < 0) continue
      next.push({ path: c.path, lower: c.lower, sum: c.sum + s, worst: Math.max(c.worst, s) })
    }
    cs = next
    if (cs.length === 0) break
  }
  cs.sort((a, b) => a.worst - b.worst || a.sum - b.sum || recentRank(a.path) - recentRank(b.path) || a.path.length - b.path.length)
  return cs.slice(0, limit).map((c) => c.path)
}

/** 可复现的伪随机(mulberry32)—— 红了能按种子重放。 */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 字母表刻意小、带大写/数字/中文/符号:小字母表才会大量出现同分、子序列命中和掩码碰撞。
const ALPHA = ['a', 'b', 'c', 'd', 'e', 'A', 'B', '1', '7', '-', '.', '_', '会', '议', 'İ']
function randPaths(r: () => number, n: number): string[] {
  const seg = (): string => Array.from({ length: 1 + Math.floor(r() * 5) }, () => ALPHA[Math.floor(r() * ALPHA.length)]).join('')
  const out = new Set<string>()
  while (out.size < n) out.add(Array.from({ length: 1 + Math.floor(r() * 4) }, seg).join('/'))
  return [...out]
}
function randQuery(r: () => number): string {
  const words = 1 + Math.floor(r() * 3)
  return Array.from({ length: words }, () => Array.from({ length: 1 + Math.floor(r() * 4) }, () => ALPHA[Math.floor(r() * ALPHA.length)]).join('')).join(' ')
}

describe('rankIndex(新引擎)与旧实现逐条一致', () => {
  it('★★ 随机路径 × 随机查询 × 随机 exclude/recent/limit', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed)
      const paths = randPaths(r, 300)
      const idx = preparePaths(paths)
      for (let q = 0; q < 40; q++) {
        const query = randQuery(r)
        const limit = r() < 0.3 ? Number.MAX_SAFE_INTEGER : 1 + Math.floor(r() * 60)
        const recent = r() < 0.5 ? paths.filter(() => r() < 0.05) : undefined
        const exclude = r() < 0.5 ? new Set(paths.filter(() => r() < 0.1)) : undefined
        const want = rankMatchesRef(query, paths, limit, { recent, exclude })
        const got = rankIndex(query, idx, limit, { recent, exclude })
        expect(got.hits, `seed=${seed} q=${JSON.stringify(query)}`).toEqual(want)
        expect(got.total).toBe(rankMatchesRef(query, paths, Number.MAX_SAFE_INTEGER, { recent, exclude }).length)
      }
    }
  })

  it('★★ 同一个索引上连续打字(延长 / 退格 / 加词 / 换词)每一步都一致 —— 收窄状态不许串', () => {
    for (let seed = 100; seed < 130; seed++) {
      const r = rng(seed)
      const paths = randPaths(r, 400)
      const idx = preparePaths(paths)
      let query = ''
      for (let step = 0; step < 60; step++) {
        const op = r()
        const ch = ALPHA[Math.floor(r() * ALPHA.length)] as string
        if (op < 0.5) query += ch // 延长 —— 走收窄
        else if (op < 0.65) query = query.slice(0, -1) // 退格 —— 必须全量
        else if (op < 0.8) query += ' ' + ch // 加词 —— 走收窄
        else if (op < 0.9) query = ch // 换词 —— 必须全量
        else query = query.toUpperCase() // 大小写变了但词没变 —— 仍是"延长"(等长)
        const exclude = r() < 0.3 ? new Set(paths.filter(() => r() < 0.1)) : undefined
        const want = rankMatchesRef(query, paths, 50, { exclude })
        expect(rankIndex(query, idx, 50, { exclude }).hits, `seed=${seed} step=${step} q=${JSON.stringify(query)}`).toEqual(want)
      }
    }
  })

  it('★ 收窄状态跟着索引对象走:换一份索引(重建)后,新文件立刻搜得到', () => {
    const a = preparePaths(['src/alpha.ts', 'src/beta.ts'])
    expect(rankIndex('alp', a, 10).hits).toEqual(['src/alpha.ts'])
    const b = preparePaths(['src/alpha.ts', 'src/alphabet.ts', 'src/beta.ts'])
    expect(rankIndex('alph', b, 10).hits).toEqual(['src/alpha.ts', 'src/alphabet.ts'])
  })

  it('total 是 exclude 之后、截断之前的命中数', () => {
    const idx = preparePaths(['a/x.ts', 'b/x.ts', 'c/x.ts', 'd/y.ts'])
    expect(rankIndex('x', idx, 1, { exclude: new Set(['b/x.ts']) })).toEqual({ hits: ['a/x.ts'], total: 2 })
  })
})
