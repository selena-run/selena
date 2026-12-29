// 列表上"哪些归一张卡、谁排前面"。这一组钉的是两件在屏幕上不会报错、只会让人烦的事:
// 同一个项目摊成好几张卡,以及两个并着干活的项目让整块列表来回跳。

import { describe, it, expect } from 'vitest'
import { ORDER_HYSTERESIS_MS as HYST, groupByProject, orderProjects, sortGroups } from './chat-order'

const MIN = 60_000
const row = (projectId: string, at: number, id = `${projectId}-${at}`): { id: string; projectId: string; projectName: string; at: number } => ({
  id,
  projectId,
  projectName: projectId === 'p1' ? '甲项目' : projectId === 'p2' ? '乙项目' : '日常工作台',
  at
})

describe('按项目聚成组', () => {
  // ★★ 2026-08-13 用户截图报的就是这件事:列表按时间混排,而原来那版按**相邻**合并 ——
  //    于是「日常工作台」出现两次,中间隔着 FuncTree。
  it('★★ 同一个项目不管隔多远都只出一组', () => {
    const gs = groupByProject([row('p1', 900), row('p2', 800), row('p1', 700)])
    expect(gs.map((g) => g.id)).toEqual(['p1', 'p2'])
    expect(gs[0]!.items.map((r) => r.at)).toEqual([900, 700])
  })

  // 组内不重排 —— 电脑那头已经按时间排好了,这一层再排一遍就有两份"什么叫最近"。
  it('组内保持传进来的先后', () => {
    const gs = groupByProject([row('p1', 100), row('p1', 900)])
    expect(gs[0]!.items.map((r) => r.at)).toEqual([100, 900])
  })

  it('每组记着自己最近动过的那一下', () => {
    const gs = groupByProject([row('p1', 100), row('p1', 900), row('p1', 500)])
    expect(gs[0]!.latest).toBe(900)
    expect(gs[0]!.name).toBe('甲项目')
  })

  // `at: 0` = 不知道(同 Summary.at 的约定)。它不该把整组的"最近"压成 0。
  it('时间不知道的那些不拉低整组', () => {
    expect(groupByProject([row('p1', 0), row('p1', 900)])[0]!.latest).toBe(900)
  })

  it('空列表就是空的', () => {
    expect(groupByProject([])).toEqual([])
  })
})

describe('项目的先后(差得不够就不动)', () => {
  const g = (id: string, latest: number): { id: string; latest: number } => ({ id, latest })
  const now = 1_800_000_000_000

  // 头一回没有底稿 ⇒ 就按时间来。
  it('第一次:新的在前', () => {
    expect(orderProjects([g('a', now - 9 * MIN), g('b', now)], [])).toEqual(['b', 'a'])
  })

  // ★★ 用户给的那个例子:A 是 1 分钟前、B 是 4 分钟前,此刻 B 在 A 前面 —— 差 3 分钟不到
  //    一个闸门,那就**别动**。这条是这个模块存在的全部理由。
  it('★★ 差不到 5 分钟 ⇒ 屏幕上是什么样就还是什么样', () => {
    const got = orderProjects([g('a', now - 1 * MIN), g('b', now - 4 * MIN)], ['b', 'a'])
    expect(got).toEqual(['b', 'a'])
  })

  // ★ 差够了才动 —— 闸门本身是"够到就算"(5 分钟整要动)。
  it('★ 差够一个闸门就换位', () => {
    expect(orderProjects([g('a', now), g('b', now - 5 * MIN)], ['b', 'a'])).toEqual(['a', 'b'])
    expect(orderProjects([g('a', now), g('b', now - 5 * MIN + 1)], ['b', 'a'])).toEqual(['b', 'a'])
    expect(HYST).toBe(5 * MIN)
  })

  // ★ 新出现的项目**不迟滞**:它上一次不在屏幕上,谈不上"跳"。刚开的一段新对话必须
  //   当场落在它该在的位置,而不是卡在最后一张卡下面等五分钟。
  it('★ 这次才出现的按时间插进去,不受闸门约束', () => {
    expect(orderProjects([g('a', now - 1 * MIN), g('new', now)], ['a'])).toEqual(['new', 'a'])
  })

  it('不在场的项目从先后里去掉', () => {
    expect(orderProjects([g('a', now)], ['gone', 'a'])).toEqual(['a'])
  })

  // ★★ **闸门按相邻两个算,不是任意两个** —— 这一条钉的是那个已知代价,不是"正好这样"。
  //    屏幕上是 c、b、a,首尾差 6 分钟够一个闸门,但 a 要挪到 c 前面就得先越过 b,而它和 b
  //    差不到闸门。于是整列不动。那三条要求(a 排 c 前 / b 保持在 a 前 / c 保持在 b 前)
  //    本身是个环,必须破一条 —— 破"别动"那条就是让屏幕在人眼皮底下跳,而那正是这道闸门
  //    要拦的事。所以先后宁可**滞后**。
  it('★★ 链式的"各差 3 分钟":首尾虽然差够了,整列仍然不动(闸门只看相邻)', () => {
    const got = orderProjects([g('c', now - 6 * MIN), g('b', now - 3 * MIN), g('a', now)], ['c', 'b', 'a'])
    expect(got).toEqual(['c', 'b', 'a'])
  })

  // ★ 但只要**相邻**那一对差够了就动 —— 上面那条不是"链子里永远不动"。
  //   c 最旧(9 分钟前),b 和 a 都能越过它;而 b、a 之间只差 3 分钟,原有先后照旧。
  it('★ 链子里相邻差够的那一对照样换', () => {
    const got = orderProjects([g('c', now - 9 * MIN), g('b', now - 3 * MIN), g('a', now)], ['c', 'b', 'a'])
    expect(got).toEqual(['b', 'a', 'c'])
  })

  // 一次算完就得稳:把上一轮的结果再喂回去,不能又换一次(那在屏幕上就是每秒抖一下)。
  it('结果是稳的 —— 再算一遍不再动', () => {
    const gs = [g('c', now - 6 * MIN), g('b', now - 3 * MIN), g('a', now)]
    const once = orderProjects(gs, ['c', 'b', 'a'])
    expect(orderProjects(gs, once)).toEqual(once)
  })
})

describe('按先后把组排好', () => {
  it('照给的顺序来', () => {
    const gs = groupByProject([row('p1', 1), row('p2', 2)])
    expect(sortGroups(gs, ['p2', 'p1']).map((x) => x.id)).toEqual(['p2', 'p1'])
  })

  // 顺序里没有的**摆出来**、排在最后 —— 排错一次没人注意,少一张卡人会以为对话丢了。
  it('顺序里没提到的排最后,不丢', () => {
    const gs = groupByProject([row('p1', 1), row('p2', 2)])
    expect(sortGroups(gs, ['p2']).map((x) => x.id)).toEqual(['p2', 'p1'])
  })
})
