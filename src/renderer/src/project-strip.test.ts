import { describe, expect, it } from 'vitest'
import {
  cycleProject,
  landingAfterClose,
  nextResident,
  reconcileOpen,
  residentRenderOrder,
  stateAfterClose,
  RESIDENT_EDITOR_CAP,
  stateAfterRemove,
  stripOrder,
  moveToEnd,
  moveNextTo,
  projectLocalKeys,
  scrollLeftToReveal,
  reorderRightZones,
  PIN_SEP
} from './project-strip'

const P = (id: string, kind = 'opened'): { id: string; kind: string } => ({ id, kind })

describe('stripOrder', () => {
  it('pins 日常 first, keeps registry order for the rest', () => {
    expect(stripOrder([P('a'), P('general', 'general'), P('b')]).map((p) => p.id)).toEqual(['general', 'a', 'b'])
  })
})

describe('cycleProject', () => {
  // Positional, NOT most-recently-used: an MRU flip only works with two projects and
  // ping-pongs between the last two from three on, leaving the others unreachable.
  const three = [P('general', 'general'), P('a'), P('b')]
  it('steps forward through every project and wraps', () => {
    expect(cycleProject(three, 'general', 1)).toBe('a')
    expect(cycleProject(three, 'a', 1)).toBe('b')
    expect(cycleProject(three, 'b', 1)).toBe('general')
  })
  it('steps backward and wraps', () => {
    expect(cycleProject(three, 'general', -1)).toBe('b')
    expect(cycleProject(three, 'b', -1)).toBe('a')
  })
  it('degenerates to the old two-project flip (so nothing was traded away)', () => {
    const two = [P('general', 'general'), P('a')]
    expect(cycleProject(two, 'general', 1)).toBe('a')
    expect(cycleProject(two, 'a', 1)).toBe('general')
  })
  it('has nowhere to go with fewer than two projects', () => {
    expect(cycleProject([P('general', 'general')], 'general', 1)).toBeNull()
    expect(cycleProject([], '', 1)).toBeNull()
  })
  it('starts from the head when the current id is unknown (removed / stale)', () => {
    expect(cycleProject(three, 'gone', 1)).toBe('a')
  })
})

describe('nextResident', () => {
  const clean = { dirty: false }
  it('keeps everything under the cap, active first', () => {
    expect(nextResident(['a', 'b'], 'c', {})).toEqual(['c', 'a', 'b'])
  })
  it('evicts the oldest once over the cap', () => {
    const r = nextResident(['a', 'b', 'c', 'd'], 'e', { a: clean, b: clean, c: clean, d: clean })
    expect(r).toEqual(['e', 'a', 'b', 'c'])
    expect(r).toHaveLength(RESIDENT_EDITOR_CAP)
  })
  // `mounted` is MRU-ordered NEWEST first, so in ['d','c','b','a'] the eviction
  // candidate is 'a' — which is exactly the pane these two tests protect.
  it('NEVER evicts a pane with unsaved edits — it would be lost silently', () => {
    const vitals = { a: { dirty: true }, b: clean, c: clean, d: clean }
    const r = nextResident(['d', 'c', 'b', 'a'], 'e', vitals)
    expect(r).toContain('a')
    expect(r).not.toContain('b') // the next-oldest UNPROTECTED pane goes instead
    expect(r).toEqual(['e', 'd', 'c', 'a'])
    expect(r).toHaveLength(RESIDENT_EDITOR_CAP)
  })
  it('stays OVER the cap rather than destroying work when every candidate is protected', () => {
    const busy = { dirty: true }
    const r = nextResident(['a', 'b', 'c', 'd'], 'e', { a: busy, b: busy, c: busy, d: busy })
    expect(r).toEqual(['e', 'a', 'b', 'c', 'd'])
    expect(r.length).toBeGreaterThan(RESIDENT_EDITOR_CAP)
  })
  it('keeps the active pane even when it reports nothing', () => {
    const r = nextResident(['a', 'b', 'c', 'd'], 'e', {})
    expect(r[0]).toBe('e')
  })
  it('re-showing an already-mounted pane just reorders (no churn)', () => {
    expect(nextResident(['a', 'b', 'c'], 'c', { a: clean, b: clean, c: clean })).toEqual(['c', 'a', 'b'])
  })
})

describe('residentRenderOrder', () => {
  // 这一族守的是同一件事:**已经挂着的那些面板,相对顺序永远不许变**。变了 React 就会去移动
  // DOM 节点,而 iframe 一被重新挂接就必然重新导航(用户看到的是"切个项目预览整份重跑",
  // e2e 的 PF8)。所以下面每一条都在比"两次渲染之间的相对顺序",不是在比"排出来长什么样"。
  it('切回一块已经挂着的面板(MRU 把它提到最前)不改变渲染顺序 —— 这条是那个 bug 的正身', () => {
    // nextResident(['a','b','c'], 'c') = ['c','a','b'];两份存着的顺序不同,画出来必须相同。
    expect(residentRenderOrder(['a', 'b', 'c'])).toEqual(residentRenderOrder(['c', 'a', 'b']))
  })

  it('一串真实的切换序列走下来:任意相邻两次渲染,共有的那些面板顺序都没动过', () => {
    // 直接拿 `nextResident` 生成状态,而不是手写数组 —— 这条要守的是"这两个函数配起来"的性质,
    // 手写的话哪天 MRU 规则改了,这里会继续绿着。序列里混了新挂(pd)和淘汰(cap=4 时 pa 出局)。
    const clean = { dirty: false }
    let mounted: string[] = []
    const renders: string[][] = []
    for (const id of ['pa', 'pc', 'pb', 'pc', 'pa', 'pd', 'pb', 'pe']) {
      mounted = nextResident(mounted, id, { pa: clean, pb: clean, pc: clean, pd: clean, pe: clean })
      renders.push(residentRenderOrder(mounted))
    }
    for (let i = 1; i < renders.length; i++) {
      const keep = (a: string[], b: string[]): string[] => a.filter((id) => b.includes(id))
      expect(keep(renders[i], renders[i - 1])).toEqual(keep(renders[i - 1], renders[i]))
    }
  })

  it('不改原数组(调用点还要拿那份 MRU 序去做淘汰)', () => {
    const mounted = ['c', 'a', 'b']
    residentRenderOrder(mounted)
    expect(mounted).toEqual(['c', 'a', 'b'])
  })
})

describe('stateAfterRemove', () => {
  const state = {
    tabs: [
      { id: 't1', projectId: 'a' },
      { id: 't2', projectId: 'b' },
      { id: 't3', projectId: 'a' }
    ],
    resident: ['a', 'b'],
    byProject: { a: 'code', b: 'tasks' }
  }
  it('drops the project everywhere at once and reports the dropped tabs', () => {
    const next = stateAfterRemove(state, 'a')
    expect(next.tabs.map((t) => t.id)).toEqual(['t2'])
    expect(next.droppedTabs.map((t) => t.id)).toEqual(['t1', 't3'])
    expect(next.resident).toEqual(['b'])
    expect(next.byProject).toEqual({ b: 'tasks' })
  })
  it('leaves other projects untouched when the id is unknown', () => {
    const next = stateAfterRemove(state, 'nope')
    expect(next.tabs).toHaveLength(3)
    expect(next.droppedTabs).toHaveLength(0)
  })
})

describe('projectLocalKeys', () => {
  it('names the per-project editor keys so removal cleans them up', () => {
    // ⚠️ 这条断言是**全等**而不是 `toContain` —— 它的职责就是"新增一格 per-project 存储时
    //    有人会在这儿被绊一下,顺手去看移除项目那条路清没清干净"。2026-10-13 的 `.external`
    //    (文件树「外部」那个虚拟节点记的那张便签)就是这么被接进来的。别改成宽松断言。
    expect(projectLocalKeys('p1')).toEqual([
      'selena.ed.p1.expanded',
      'selena.ed.p1.file',
      'selena.ed.p1.external',
      'selena.ed.p1.previewTheme'
    ])
  })
})

describe('reconcileOpen', () => {
  const reg = [P('general', 'general'), P('a'), P('b'), P('c')]
  it('always keeps 日常 open (something has to be), and the current project', () => {
    expect(reconcileOpen([], reg, 'b')).toEqual(['general', 'b'])
  })
  it('drops ids the registry no longer knows (stale localStorage → no phantom tab)', () => {
    expect(reconcileOpen(['a', 'gone'], reg, 'general')).toEqual(['general', 'a'])
  })
  it('returns STRIP order, not the order they were opened in', () => {
    expect(reconcileOpen(['c', 'a'], reg, 'general')).toEqual(['general', 'a', 'c'])
  })
  it('dedupes', () => {
    expect(reconcileOpen(['a', 'a'], reg, 'a')).toEqual(['general', 'a'])
  })
})

describe('landingAfterClose', () => {
  const reg = [P('general', 'general'), P('a'), P('b')]
  it('closing a BACKGROUND project does not move you', () => {
    expect(landingAfterClose(['a', 'b'], reg, 'b', 'a')).toBeNull()
  })
  it('closing the current project lands on its left neighbour', () => {
    expect(landingAfterClose(['a', 'b'], reg, 'b', 'b')).toBe('a')
  })
  it('falls back to 日常 when there is no left neighbour', () => {
    expect(landingAfterClose(['a'], reg, 'a', 'a')).toBe('general')
  })
})

describe('stateAfterClose', () => {
  const state = {
    tabs: [
      { id: 't1', projectId: 'a' },
      { id: 't2', projectId: 'b' }
    ],
    resident: ['a', 'b'],
    byProject: { a: 'code', b: 'tasks' }
  }
  it('KEEPS the conversations — that is what makes close different from remove', () => {
    const next = stateAfterClose(state, 'a')
    expect(next.resident).toEqual(['b'])
    expect(next.byProject).toEqual({ b: 'tasks' })
    expect(next.keptTabs.map((t) => t.id)).toEqual(['t1']) // reported, not deleted
    // ...whereas removal drops them.
    expect(stateAfterRemove(state, 'a').tabs.map((t) => t.id)).toEqual(['t2'])
  })
})

describe('scrollLeftToReveal', () => {
  const box = { scrollLeft: 100, clientWidth: 200 } // 可视区 = 内容坐标 [100, 300)
  it('已经完整露着 ⇒ null(调用方据此不写 scrollLeft,不掐惯性滚动)', () => {
    expect(scrollLeftToReveal(box, { left: 140, width: 100 })).toBeNull()
  })
  it('在左边被切 ⇒ 左对齐,并留出渐隐的余量', () => {
    expect(scrollLeftToReveal(box, { left: 90, width: 60 })).toBe(90 - 16)
  })
  it('在右边被切 ⇒ 右对齐,同样留余量', () => {
    // 尾巴在 310,要露到 310+16=326 ⇒ scrollLeft = 326 − 200
    expect(scrollLeftToReveal(box, { left: 250, width: 60 })).toBe(126)
  })
  it('第一个标签靠左时不会算出负的 scrollLeft', () => {
    expect(scrollLeftToReveal({ scrollLeft: 40, clientWidth: 200 }, { left: 0, width: 60 })).toBe(0)
  })
  it('比可视区还宽的标签左对齐(而不是把名字滚出去只留个 ×)', () => {
    expect(scrollLeftToReveal({ scrollLeft: 0, clientWidth: 100 }, { left: 20, width: 300 })).toBe(4)
  })
  it('还没布局(clientWidth 0)⇒ 什么都不做', () => {
    expect(scrollLeftToReveal({ scrollLeft: 0, clientWidth: 0 }, { left: 999, width: 60 })).toBeNull()
  })
})

describe('moveToEnd(「最后打开的排最后」)', () => {
  it('把项目挪到末尾,其余保持原相对顺序', () => {
    expect(moveToEnd(['general', 'a', 'b', 'c'], 'a')).toEqual(['general', 'b', 'c', 'a'])
  })
  it('已经在末尾 ⇒ 序列不变', () => {
    expect(moveToEnd(['a', 'b'], 'b')).toEqual(['a', 'b'])
  })
  it('不在表里的 id ⇒ 原样返回,不会凭空多出一个', () => {
    expect(moveToEnd(['a', 'b'], 'zzz')).toEqual(['a', 'b'])
  })
})

describe('moveNextTo(拖拽落位)', () => {
  const ids = ['general', 'a', 'b', 'c', 'd']
  it('往右拖、落在目标后面', () => {
    expect(moveNextTo(ids, 'a', 'c', true)).toEqual(['general', 'b', 'c', 'a', 'd'])
  })
  it('往右拖、落在目标前面 —— 先删后插,不会少走一位', () => {
    expect(moveNextTo(ids, 'a', 'c', false)).toEqual(['general', 'b', 'a', 'c', 'd'])
  })
  it('往左拖', () => {
    expect(moveNextTo(ids, 'd', 'b', false)).toEqual(['general', 'a', 'd', 'b', 'c'])
    expect(moveNextTo(ids, 'd', 'b', true)).toEqual(['general', 'a', 'b', 'd', 'c'])
  })
  it('拖到自己身上 / 目标或自己不在表里 ⇒ 不动', () => {
    expect(moveNextTo(ids, 'b', 'b', true)).toEqual(ids)
    expect(moveNextTo(ids, 'zzz', 'b', true)).toEqual(ids)
    expect(moveNextTo(ids, 'b', 'zzz', true)).toEqual(ids)
  })
  it('关着的项目(不在标签条上)夹在中间时,可见标签的相对顺序仍然对', () => {
    // 'hidden' 是个关着的项目,拖动 a→c 之后它该留在原地。
    const withHidden = ['general', 'a', 'hidden', 'b', 'c']
    expect(moveNextTo(withHidden, 'a', 'c', true)).toEqual(['general', 'hidden', 'b', 'c', 'a'])
  })
})

describe('reorderRightZones(常驻区／会话区之间的拖放)', () => {
  it('同区重排 —— 目标是会话区里的一个真实标签,哨兵原地不动', () => {
    const r = reorderRightZones(['p1'], ['s1', 's2', 's3'], 's1', 's3', true)
    expect(r).toEqual({ pinnedIds: ['p1'], sessionIds: ['s2', 's3', 's1'] })
  })
  it('跨区且定点 —— 会话标签拖到某个常驻标签旁边,即设为常驻', () => {
    const r = reorderRightZones(['p1', 'p2'], ['s1', 's2'], 's1', 'p2', true)
    expect(r).toEqual({ pinnedIds: ['p1', 'p2', 's1'], sessionIds: ['s2'] })
  })
  it('跨区且定点 —— 常驻标签拖到某个会话标签旁边,即取消常驻', () => {
    const r = reorderRightZones(['p1', 'p2'], ['s1', 's2'], 'p1', 's1', false)
    expect(r).toEqual({ pinnedIds: ['p2'], sessionIds: ['p1', 's1', 's2'] })
  })
  it('跨区落在空区 —— 常驻区是空的,拖到分隔线上即设为常驻', () => {
    const r = reorderRightZones([], ['s1', 's2'], 's2', PIN_SEP, false)
    expect(r).toEqual({ pinnedIds: ['s2'], sessionIds: ['s1'] })
  })
  it('跨区落在空区 —— 会话区是空的,常驻标签拖到分隔线上即取消常驻', () => {
    const r = reorderRightZones(['p1', 'p2'], [], 'p1', PIN_SEP, true)
    expect(r).toEqual({ pinnedIds: ['p2'], sessionIds: ['p1'] })
  })
})
