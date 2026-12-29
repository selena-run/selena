import { describe, it, expect } from 'vitest'
import { headTrunk, layoutGraph } from './git-graph'
import type { GitLogCommit } from '../../../shared/git'

// `headTrunk` 标的是「当前分支那条主干线」—— 切分支时提交图的拓扑一个字都不会变(它画的是
// `--branches --tags --remotes` 的**全局**拓扑),会变的只有这条线落在哪儿。下面这些用例
// 钉的是它的三个易错处:主干换泳道、别的分支汇入主干的那条斜线不能算主干、HEAD 不在这批
// 提交里时必须整个退化(空 map),而不是错标一条。

const c = (hash: string, parents: string[], refs: string[] = []): GitLogCommit => ({
  hash,
  parents,
  refs,
  author: 'a',
  date: 0,
  subject: hash,
  changed: 0
})

describe('headTrunk', () => {
  it('一条直链:每一条都在主干上,中间没有 pass', () => {
    const rows = layoutGraph([c('a', ['b'], ['HEAD -> main']), c('b', ['c']), c('c', [])])
    const t = headTrunk(rows)
    expect([...t.keys()]).toEqual(['a', 'b', 'c'])
    expect(t.get('a')!.dot).toBe(true)
    expect(t.get('c')!.dot).toBe(true)
    // HEAD 那一行上面没有主干线可接 —— tops 必须是空的,否则会点亮一条不属于它的进线。
    expect([...t.get('a')!.tops]).toEqual([])
    expect([...t.get('b')!.tops]).toEqual([0])
  })

  it('HEAD 不在这批提交里 → 空 map(整张图退化,而不是错标一条)', () => {
    const rows = layoutGraph([c('a', ['b']), c('b', [])])
    expect(headTrunk(rows).size).toBe(0)
  })

  it('detached HEAD(光秃秃一个 HEAD 装饰)也认得出来', () => {
    const rows = layoutGraph([c('a', ['b'], ['HEAD']), c('b', [])])
    expect(headTrunk(rows).get('a')?.dot).toBe(true)
  })

  it('侧枝上的提交不在主干上,主干只是从它那一行穿过去', () => {
    //   a (HEAD) ─┐
    //   s (side)  │   ← 侧枝的尖端,先于 b 出现在拓扑序里
    //   b ────────┘
    const rows = layoutGraph([c('a', ['b'], ['HEAD -> main']), c('s', ['b'], ['side']), c('b', [])])
    const t = headTrunk(rows)
    expect(t.get('a')!.dot).toBe(true)
    expect(t.get('b')!.dot).toBe(true)
    // s 这一行主干只是穿过:不是点、也不是进出线。
    expect(t.get('s')!.dot).toBe(false)
    expect(t.get('s')!.passes.size).toBe(1)
    expect(t.get('s')!.tops.size + t.get('s')!.bottoms.size).toBe(0)
  })

  it('侧枝汇入主干的那条斜线不算主干(它落在主干泳道上,但不是主干)', () => {
    const rows = layoutGraph([c('a', ['b'], ['HEAD -> main']), c('s', ['b'], ['side']), c('b', [])])
    const sRow = rows[1]
    const sTrunk = headTrunk(rows).get('s')!
    // s 的第一父就是 b —— 它那条 bottom 指向的正是主干等着 b 的那条泳道。
    expect(sRow.bottoms.map((x) => x.lane)).toContain(0)
    // 但它不能被标成主干:按泳道号整行标就会在这儿误伤。
    expect(sTrunk.bottoms.size).toBe(0)
  })

  it('第一父被别的泳道等着时,主干跟着换泳道', () => {
    //   s (side)   lane 0,等着 b
    //   a (HEAD)   lane 1,第一父也是 b → 汇进 lane 0
    //   b          lane 0
    const rows = layoutGraph([c('s', ['b'], ['side']), c('a', ['b'], ['HEAD -> main']), c('b', [])])
    const t = headTrunk(rows)
    expect(rows[1].lane).toBe(1) // a 自己在 lane 1
    expect([...t.get('a')!.bottoms]).toEqual([0]) // 出线弯到 lane 0
    expect([...t.get('b')!.tops]).toEqual([0]) // 下一环从 lane 0 接进来,不是 lane 1
    expect(t.get('b')!.dot).toBe(true)
  })

  it('合并提交只跟第一父走,第二父那条线不算主干', () => {
    const rows = layoutGraph([c('m', ['a', 'x'], ['HEAD -> main']), c('a', ['b']), c('x', ['b']), c('b', [])])
    const t = headTrunk(rows)
    expect(t.get('a')!.dot).toBe(true)
    expect(t.get('x')!.dot).toBe(false) // 第二父那一支不在主干上
    // m 出去两条线,只有第一条(第一父 a)是主干。
    expect(rows[0].bottoms.length).toBe(2)
    expect(t.get('m')!.bottoms.size).toBe(1)
  })

  it('HEAD 在列表中间(它上面还有别的分支的提交)时,上面那些行不标', () => {
    const rows = layoutGraph([c('n', ['a'], ['other']), c('a', ['b'], ['HEAD -> main']), c('b', [])])
    const t = headTrunk(rows)
    expect(t.has('n')).toBe(false)
    expect(t.get('a')!.dot).toBe(true)
  })
})
