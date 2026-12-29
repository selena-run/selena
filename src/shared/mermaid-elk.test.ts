// 「框里互不相连的节点排成一行」的判定与兜底(病根见 mermaid-elk.ts 头注释)。
//
// 这儿只钉**给哪些子图加选项**。加了之后真排成一行、顺序对不对,是 elkjs 的事,归
// e2e/mermaid-vendor-probe.mjs 的 MV-5 在真产物里量。
import { describe, expect, it, vi } from 'vitest'
import { MAX_ROW_WIDTH, rowUpLooseSubgraphs, withLooseRows, type ElkGraphNode } from './mermaid-elk'

const kids = (...ids: string[]): ElkGraphNode[] => ids.map((id) => ({ id, width: 100 }))
const sub = (id: string, over: Partial<ElkGraphNode> = {}): ElkGraphNode => ({
  id,
  dir: 'TB',
  children: kids(`${id}1`, `${id}2`, `${id}3`),
  layoutOptions: { 'elk.hierarchyHandling': 'SEPARATE_CHILDREN' },
  ...over
})
const graph = (children: ElkGraphNode[], edges: [string, string][] = [], dir = 'DOWN'): ElkGraphNode => ({
  id: 'root',
  layoutOptions: { 'elk.direction': dir },
  children,
  edges: edges.map(([a, b]) => ({ sources: [a], targets: [b] }))
})
const hit = (g: ElkGraphNode): string[] => rowUpLooseSubgraphs(g).map((n) => n.id)

describe('rowUpLooseSubgraphs', () => {
  it('只在框与框之间连线的分层图:每个框都加,原有选项留着', () => {
    const g = graph([sub('S'), sub('K')], [['S', 'K']])
    expect(hit(g)).toEqual(['S', 'K'])
    expect(g.children![0]!.layoutOptions).toEqual({
      'elk.hierarchyHandling': 'SEPARATE_CHILDREN',
      'elk.separateConnectedComponents': 'false',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES'
    })
  })

  it('没写 direction 的也加(治的是顺序),横向、超宽都不拦', () => {
    const bare = { dir: undefined, layoutOptions: {} }
    expect(hit(graph([sub('S', bare)]))).toEqual(['S'])
    expect(hit(graph([sub('S', bare)], [], 'RIGHT'))).toEqual(['S'])
    expect(hit(graph([sub('S', { ...bare, children: kids('a', 'b').map((k) => ({ ...k, width: 900 })) })]))).toEqual(['S'])
  })

  it('框里有一个节点连着线就不碰', () => {
    expect(hit(graph([sub('S'), sub('K')], [['S1', 'S2']]))).toEqual(['K'])
  })

  it('有连线穿出去的子图不碰 —— 加了 ELK 会抛', () => {
    expect(hit(graph([sub('S', { layoutOptions: { 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' } })]))).toEqual([])
  })

  it('横向的不碰:direction LR/RL,以及整张图横着走', () => {
    expect(hit(graph([sub('S', { dir: 'LR' }), sub('K', { dir: 'RL' })]))).toEqual([])
    expect(hit(graph([sub('S')], [], 'RIGHT'))).toEqual([])
    expect(hit(graph([sub('S')], [], 'UP'))).toEqual(['S'])
  })

  it('一行放不下就还让 ELK 折行,卡点算上间距', () => {
    const two = (w: number): ElkGraphNode => sub('S', { children: kids('a', 'b').map((k) => ({ ...k, width: w })) })
    expect(hit(graph([two((MAX_ROW_WIDTH - 30) / 2)]))).toEqual(['S'])
    expect(hit(graph([two((MAX_ROW_WIDTH - 30) / 2 + 1)]))).toEqual([])
  })

  it('嵌套的框逐层判', () => {
    expect(hit(graph([sub('O', { children: [sub('X'), ...kids('z')] })]))).toEqual(['X', 'O'])
  })
})

describe('withLooseRows', () => {
  it('加了选项排不出来,就撤掉选项按原样再排一次', async () => {
    const seen: unknown[] = []
    const layout = withLooseRows(async (g) => {
      const o = g.children![0]!.layoutOptions!
      seen.push({ ...o })
      if ('elk.separateConnectedComponents' in o) throw new TypeError("reading 'a'")
      return 'ok'
    })
    await expect(layout(graph([sub('S')]))).resolves.toBe('ok')
    expect(seen).toHaveLength(2)
    expect(seen[1]).toEqual({ 'elk.hierarchyHandling': 'SEPARATE_CHILDREN' })
  })

  it('没动过的图砸了直接往外抛(留给 mermaid.ts 退回 dagre),不白跑第二遍', async () => {
    const inner = vi.fn(async () => {
      throw new Error('x')
    })
    await expect(withLooseRows(inner)(graph([sub('S', { dir: 'LR' })]))).rejects.toThrow('x')
    expect(inner).toHaveBeenCalledTimes(1)
  })
})
