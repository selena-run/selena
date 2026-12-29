import { describe, it, expect } from 'vitest'
import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import { NO_PRIORITY_FACET, WAITING_FACET } from '../../shared/tasks'
import {
  EMPTY_FILTER,
  clockedInScope,
  coerceFilter,
  doneInScope,
  facetCounts,
  facetsActive,
  ghostsIn,
  inScope,
  markedDays,
  matchesFilter,
  parseSearchQuery,
  pickProjectTags,
  priorityFacet,
  scopeForDay,
  scopeWindow,
  shiftScope,
  stateFacets,
  tagHitRange,
  taskWhen,
  titleHitRanges
} from './task-scope'

// ─────────────────────────────────────────────────────────────────────────────
// 待办面板的两块纯逻辑。**都是"算错了界面上看不出来"的那类判据** —— 范围少带一类任务
// (逾期悄悄消失)、筛选把真事吃掉,一眼全看不出,所以必须在这儿钉住。
// ─────────────────────────────────────────────────────────────────────────────

// 2026-08-03(周一)14:36 —— 固定"现在",否则跨午夜跑会飘。
const NOW = new Date(2026, 7, 3, 14, 36).getTime()
const DAY = 86400000
const WF: TaskWorkflow = { active: ['TODO'], done: ['DONE', 'CANCELLED'] }

function task(over: Partial<OrgTask> = {}): OrgTask {
  return {
    id: 't1',
    title: '一件事',
    state: 'TODO',
    tags: [],
    recurrence: null,
    createdAt: new Date(NOW - DAY).toISOString(),
    source: { kind: 'manual' },
    ...over
  }
}
const at = (dayOff: number, h = 10, m = 0): string => {
  const d = new Date(NOW)
  d.setDate(d.getDate() + dayOff)
  d.setHours(h, m, 0, 0)
  return d.toISOString()
}

describe('scopeWindow 的标题与相对说法', () => {
  it('日粒度:今天 / 明天 / 昨天 / 后天,再远就用星期', () => {
    expect(scopeWindow({ gran: 'day', off: 0 }, NOW)).toMatchObject({ title: '8月3日', rel: '今天', isNow: true })
    expect(scopeWindow({ gran: 'day', off: 1 }, NOW)).toMatchObject({ title: '8月4日', rel: '明天', isNow: false })
    expect(scopeWindow({ gran: 'day', off: -1 }, NOW)).toMatchObject({ title: '8月2日', rel: '昨天' })
    expect(scopeWindow({ gran: 'day', off: 2 }, NOW).rel).toBe('后天')
    expect(scopeWindow({ gran: 'day', off: 4 }, NOW).rel).toBe('周五')
  })

  it('日粒度的窗口正好是那一整天(不含隔天 0 点)', () => {
    const w = scopeWindow({ gran: 'day', off: 0 }, NOW)
    expect(new Date(w.from).getHours()).toBe(0)
    expect(w.to - w.from).toBe(DAY - 1)
  })

  it('周粒度从**周一**起算(中文习惯),并给出上周/本周/下周', () => {
    const w = scopeWindow({ gran: 'week', off: 0 }, NOW)
    expect(new Date(w.from).getDay()).toBe(1) // 周一
    expect(w).toMatchObject({ title: '8月3日 – 8月9日', rel: '本周', isNow: true })
    expect(scopeWindow({ gran: 'week', off: 1 }, NOW).rel).toBe('下周')
    expect(scopeWindow({ gran: 'week', off: -1 }, NOW)).toMatchObject({ title: '7月27日 – 8月2日', rel: '上周' })
    expect(scopeWindow({ gran: 'week', off: 3 }, NOW).rel).toBe('3 周后')
  })

  it("'全部' 是无界的,而且 isNow 为假 —— 否则它会把逾期单独分一段", () => {
    const w = scopeWindow({ gran: 'all', off: 0 }, NOW)
    expect(w.from).toBe(-Infinity)
    expect(w.isNow).toBe(false)
  })

  it("shiftScope 在 'all' 上是空操作(那儿没有上一个/下一个)", () => {
    expect(shiftScope({ gran: 'all', off: 0 }, 1)).toEqual({ gran: 'all', off: 0 })
    expect(shiftScope({ gran: 'day', off: -2 }, 1)).toEqual({ gran: 'day', off: -1 })
  })
})

describe('scopeForDay(小日历跳转)', () => {
  it('日粒度:偏移量 = 差几天', () => {
    expect(scopeForDay('day', NOW + 5 * DAY, NOW)).toEqual({ gran: 'day', off: 5 })
    expect(scopeForDay('day', NOW - 1 * DAY, NOW)).toEqual({ gran: 'day', off: -1 })
  })

  it('周粒度:点周中任意一天都跳到**那一周**(不是差几天除以七)', () => {
    // 8月3日是周一;8月8日(周六)仍在本周 → off 0
    expect(scopeForDay('week', NOW + 5 * DAY, NOW)).toEqual({ gran: 'week', off: 0 })
    // 8月10日(下周一)→ off 1
    expect(scopeForDay('week', NOW + 7 * DAY, NOW)).toEqual({ gran: 'week', off: 1 })
    // 7月31日(上周五)→ off -1
    expect(scopeForDay('week', NOW - 3 * DAY, NOW)).toEqual({ gran: 'week', off: -1 })
  })
})

describe('inScope —— 只有"含今天那一格"额外带逾期与「随时」', () => {
  const today = scopeWindow({ gran: 'day', off: 0 }, NOW)
  const tomorrow = scopeWindow({ gran: 'day', off: 1 }, NOW)
  const yesterday = scopeWindow({ gran: 'day', off: -1 }, NOW)
  const thisWeek = scopeWindow({ gran: 'week', off: 0 }, NOW)
  const nextWeek = scopeWindow({ gran: 'week', off: 1 }, NOW)

  const overdue = task({ id: 'od', scheduled: at(-2) })
  const someday = task({ id: 'sd' }) // 没排期
  const tmr = task({ id: 'tm', scheduled: at(1) })

  it('今天:逾期在、没排期的在、明天的不在', () => {
    expect(inScope(overdue, today)).toBe(true)
    expect(inScope(someday, today)).toBe(true)
    expect(inScope(tmr, today)).toBe(false)
  })

  // ⚠️ 这两条是那处**刻意的不对称**的回归闸:把 `w.isNow` 判断拿掉,它们会立刻变红。
  it('明天:逾期不在、「随时」也不在 —— 带上它们就不叫明天了', () => {
    expect(inScope(overdue, tomorrow)).toBe(false)
    expect(inScope(someday, tomorrow)).toBe(false)
    expect(inScope(tmr, tomorrow)).toBe(true)
  })

  it('昨天:同样只显示排在那天的事', () => {
    expect(inScope(someday, yesterday)).toBe(false)
    expect(inScope(task({ scheduled: at(-1, 15) }), yesterday)).toBe(true)
    expect(inScope(overdue, yesterday)).toBe(false) // 前天的事不属于昨天
  })

  it('本周带逾期与「随时」,下周都不带', () => {
    expect(inScope(overdue, thisWeek)).toBe(true)
    expect(inScope(someday, thisWeek)).toBe(true)
    expect(inScope(someday, nextWeek)).toBe(false)
    expect(inScope(task({ scheduled: at(8) }), nextWeek)).toBe(true)
  })

  // 用户 2026-11-10:排期看板上跨两天的那件,第二天在「日」视图里看不到(起始日不在那一格)。
  it('跨天的事:后几段所在的那一格也在;周末那一格不算;单天的对照不在', () => {
    const span2 = task({ id: 'sp', scheduled: at(0, 0), spanDays: 2 }) // 周一起 → 周一、周二
    expect(inScope(span2, tomorrow)).toBe(true)
    expect(inScope(span2, scopeWindow({ gran: 'day', off: 2 }, NOW))).toBe(false)
    expect(inScope(task({ id: 'one', scheduled: at(0, 0) }), tomorrow)).toBe(false)
    const fri = task({ id: 'fr', scheduled: at(4, 0), spanDays: 2 }) // 周五起 → 周五、下周一
    expect(inScope(fri, scopeWindow({ gran: 'day', off: 5 }, NOW))).toBe(false) // 周六
    expect(inScope(fri, scopeWindow({ gran: 'day', off: 7 }, NOW))).toBe(true) // 下周一
    expect(inScope(fri, nextWeek)).toBe(true)
    // 带钟点的跨天同样算(§7,同看板 / dayLoads);会议形状(带 scheduledEnd)不算
    expect(inScope(task({ id: 'tm2', scheduled: at(0, 10), spanDays: 2 }), tomorrow)).toBe(true)
    expect(inScope(task({ id: 'mt2', scheduled: at(0, 10), scheduledEnd: at(0, 11), spanDays: 2 }), tomorrow)).toBe(false)
  })

  it("'全部' 什么都在", () => {
    const all = scopeWindow({ gran: 'all', off: 0 }, NOW)
    for (const t of [overdue, someday, tmr]) expect(inScope(t, all)).toBe(true)
  })

  it('没有 scheduled 时退到 deadline —— 「随时」的判据是两个都没有', () => {
    expect(taskWhen(task({ deadline: at(1) }))).toBe(Date.parse(at(1)))
    expect(inScope(task({ deadline: at(1) }), tomorrow)).toBe(true)
    expect(Number.isNaN(taskWhen(someday))).toBe(true)
  })
})

// ⚠️ 这一组是「翻到后天看不见巡检」那个 bug 的回归闸(2026-08-04 用户报的)。清单里一条重复
// 待办只有一个 scheduled(下一次),不投影的话未来那几格就在说"没有安排"。
describe('ghostsIn —— 重复的预告', () => {
  const daily = task({
    id: 'patrol',
    title: '巡检',
    scheduled: at(0, 10),
    recurrence: { every: 1, unit: 'day', from: 'scheduled' }
  })
  const once = task({ id: 'once', scheduled: at(2, 10) }) // 不重复的:一次都不该投

  it('后天那一格里有它,时刻是推算出来的那一次', () => {
    const g = ghostsIn([daily, once], scopeWindow({ gran: 'day', off: 2 }, NOW))
    expect(g).toHaveLength(1)
    expect(g[0]?.task.id).toBe('patrol')
    expect(g[0]?.at).toBe(Date.parse(at(2, 10)))
  })

  it('今天那一格**没有**预告 —— 今天那次是真数据,inScope 已经在管', () => {
    expect(ghostsIn([daily], scopeWindow({ gran: 'day', off: 0 }, NOW))).toEqual([])
  })

  it('下周那一格给出七天,按时间升序', () => {
    const g = ghostsIn([daily], scopeWindow({ gran: 'week', off: 1 }, NOW))
    expect(g).toHaveLength(7)
    expect(g.map((x) => x.at)).toEqual([...g.map((x) => x.at)].sort((a, b) => a - b))
  })

  it("过去的日子不投(历史在 completions 里),「全部」也不投(无界)", () => {
    expect(ghostsIn([daily], scopeWindow({ gran: 'day', off: -3 }, NOW))).toEqual([])
    expect(ghostsIn([daily], scopeWindow({ gran: 'all', off: 0 }, NOW))).toEqual([])
  })

  it('markedDays:月历的小点把预告一起算进去', () => {
    const from = NOW - 7 * DAY
    const to = NOW + 14 * DAY
    const days = markedDays([daily, once], from, to)
    const dayOf = (off: number): number => {
      const d = new Date(NOW + off * DAY)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    }
    expect(days.has(dayOf(0))).toBe(true) // 真排期那天
    expect(days.has(dayOf(2))).toBe(true) // 预告那天
    expect(days.has(dayOf(9))).toBe(true)
    expect(days.has(dayOf(-3))).toBe(false) // 往前不投
  })

  // B4:清单本身(open / doneTasks)早就筛掉了回收站,月历的小点没有 —— 那天点进去是空的。
  it('markedDays:回收站里的不点小点(真排期、重复预告都不点;对照:同一条不在回收站就点)', () => {
    const from = NOW - 7 * DAY
    const to = NOW + 14 * DAY
    const dayOf = (off: number): number => {
      const d = new Date(NOW + off * DAY)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    }
    const live = task({ id: 'r', scheduled: at(3), recurrence: { every: 1, unit: 'week', from: 'scheduled' } })
    expect(markedDays([live], from, to).has(dayOf(3))).toBe(true)
    expect(markedDays([live], from, to).has(dayOf(10))).toBe(true)
    expect(markedDays([{ ...live, deletedAt: at(-1) }], from, to).size).toBe(0)
  })
})

describe('doneInScope 按**关闭时刻**落格', () => {
  it('那天做完的算那天的,哪怕它本来排在别的日子', () => {
    const w = scopeWindow({ gran: 'day', off: -1 }, NOW)
    // 排期在上周,昨天才点的完成 → 归昨天
    expect(doneInScope(task({ scheduled: at(-7), closedAt: at(-1, 18) }), w)).toBe(true)
    expect(doneInScope(task({ scheduled: at(-1), closedAt: at(0, 9) }), w)).toBe(false)
  })

  it('没有 closedAt 的(手改过数据/旧数据)不算进任何一格,除了「全部」', () => {
    const t = task({ state: 'DONE' })
    expect(doneInScope(t, scopeWindow({ gran: 'day', off: 0 }, NOW))).toBe(false)
    expect(doneInScope(t, scopeWindow({ gran: 'all', off: 0 }, NOW))).toBe(true)
  })
})

describe('clockedInScope —— 过去那一格里记过钟的', () => {
  const clk = (taskId: string, start: string, end: string | null): { taskId: string; start: string; end: string | null } => ({
    taskId,
    start,
    end
  })
  const yday = scopeWindow({ gran: 'day', off: -1 }, NOW)

  it('昨天记过钟 ⇒ 在;值是这格里最早那段的开始', () => {
    const m = clockedInScope([clk('a', at(-1, 15), at(-1, 15, 30)), clk('a', at(-1, 9), at(-1, 9, 20))], yday, NOW)
    expect(m.get('a')).toBe(Date.parse(at(-1, 9)))
  })

  it('跨午夜的钟:前天 23:30 → 昨天 00:30 算昨天的,值截在昨天 0 点', () => {
    const m = clockedInScope([clk('a', at(-2, 23, 30), at(-1, 0, 30))], yday, NOW)
    expect(m.get('a')).toBe(yday.from)
  })

  it('边界:正好在昨天 0 点结束的不算;别的日子的不算', () => {
    const m = clockedInScope([clk('a', at(-2, 23), at(-1, 0)), clk('b', at(0, 9), at(0, 10)), clk('c', at(-3, 9), at(-3, 10))], yday, NOW)
    expect([...m.keys()]).toEqual([])
  })

  it('含今天的那一格、未来、「全部」都回空 —— 只给整格在过去的', () => {
    const c = [clk('a', at(0, 9), at(0, 10)), clk('b', at(-1, 9), at(-1, 10))]
    expect(clockedInScope(c, scopeWindow({ gran: 'day', off: 0 }, NOW), NOW).size).toBe(0)
    expect(clockedInScope(c, scopeWindow({ gran: 'week', off: 0 }, NOW), NOW).size).toBe(0)
    expect(clockedInScope(c, scopeWindow({ gran: 'day', off: 1 }, NOW), NOW).size).toBe(0)
    expect(clockedInScope(c, scopeWindow({ gran: 'all', off: 0 }, NOW), NOW).size).toBe(0)
    // 对照组:同一份钟,昨天那格非空 —— 上面四个空不是因为数据造坏了
    expect(clockedInScope(c, yday, NOW).has('b')).toBe(true)
  })

  it('上周那一格同样认', () => {
    const m = clockedInScope([clk('a', at(-5, 9), at(-5, 10))], scopeWindow({ gran: 'week', off: -1 }, NOW), NOW)
    expect(m.has('a')).toBe(true)
  })
})

describe('过滤', () => {
  it('coerceFilter 把 localStorage 里的垃圾清干净', () => {
    expect(coerceFilter(null)).toEqual(EMPTY_FILTER)
    expect(coerceFilter({ states: 'TODO' })).toEqual(EMPTY_FILTER) // 不是数组
    expect(coerceFilter({ states: ['TODO', 'TODO', '', 42, ' NEXT '] })).toMatchObject({ states: ['TODO', 'NEXT'] })
    expect(coerceFilter({ q: 123 }).q).toBe('')
    expect(coerceFilter({ tags: Array.from({ length: 99 }, (_, i) => `t${i}`) }).tags).toHaveLength(40)
  })

  it('facetsActive 只数浮层里那几组,**不**数搜索词', () => {
    // 由来(2026-09-02:搜索词搬到 head、浮层里没有它了):角标若把词算进去,就会出现
    // 「按钮上写着 1、点开浮层一项没选」—— 面板撒谎比面板不存在更糟。
    expect(facetsActive(EMPTY_FILTER)).toBe(0)
    expect(facetsActive({ ...EMPTY_FILTER, q: '周报' })).toBe(0)
    expect(facetsActive({ states: ['TODO'], prios: ['A'], sources: ['butler'], tags: ['SRE'], q: '周报' })).toBe(4)
  })

  it('来源 / 标签 / 标题各自生效,标签是"任一命中"', () => {
    const t = task({ tags: ['SRE', '笔记'], source: { kind: 'butler' }, title: 'nginx 超时' })
    expect(matchesFilter(t, { ...EMPTY_FILTER, sources: ['butler'] }, WF)).toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, sources: ['manual'] }, WF)).toBe(false)
    expect(matchesFilter(t, { ...EMPTY_FILTER, tags: ['无关', '笔记'] }, WF)).toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: 'NGINX' }, WF)).toBe(true) // 不分大小写
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: 'redis' }, WF)).toBe(false)
  })

  // 2026-12-04:之前整串当一个子串,「周会 纪要」只认标题里字面带着那个空格的。
  it('★ 标题多个词:逐个都要命中,不要求挨着、不要求顺序;拼音逐词兜底', () => {
    const t = task({ title: '周三产品周会的纪要' })
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: '周会 纪要' }, WF)).toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: '纪要 周会' }, WF)).toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: '周会 复盘' }, WF), '一个词没中就不算').toBe(false)
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: 'zh jy' }, WF), '拼音逐词兜底').toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: '周会 #AI' }, WF), '标签那一段照旧全部要').toBe(false)
  })

  it('★ 全角 ＃(中文输入法打出来的那个)也是标签', () => {
    expect(parseSearchQuery('＃AI 运维')).toEqual({ tags: ['AI'], tagPrefix: null, text: '运维' })
    expect(parseSearchQuery('＃AI')).toEqual({ tags: [], tagPrefix: 'AI', text: '' })
    expect(parseSearchQuery('＃')).toEqual({ tags: [], tagPrefix: null, text: '#' })
    const t = task({ tags: ['AI'], title: '运维巡检' })
    expect(matchesFilter(t, { ...EMPTY_FILTER, q: '＃AI 运维' }, WF)).toBe(true)
  })

  // 2026-09-10:搜标题框里的 `#标签` —— 跟浮层里的「标签」筛选故意不是同一套语义
  // (那边任一命中,这儿全部都要,见 parseSearchQuery 的注释)。
  describe('搜标题框里的 #标签(全部命中,标题词兜底)', () => {
    it('parseSearchQuery 把 # 词跟标题词分开;末尾那个还没交卷的 # 词算前缀', () => {
      // `#LOG` 后面跟着 `运维`,已经被空格"交卷"过 → 精确
      expect(parseSearchQuery('#AI #LOG 运维')).toEqual({ tags: ['AI', 'LOG'], tagPrefix: null, text: '运维' })
      // 光一个 `#AI`、字符串没以空白收尾 → 它是"正在敲"的那个,算前缀
      expect(parseSearchQuery('#AI')).toEqual({ tags: [], tagPrefix: 'AI', text: '' })
      // 敲完之后按了个空格 → 交卷,改精确
      expect(parseSearchQuery('#AI ')).toEqual({ tags: ['AI'], tagPrefix: null, text: '' })
      expect(parseSearchQuery('运维 巡检')).toEqual({ tags: [], tagPrefix: null, text: '运维 巡检' })
      expect(parseSearchQuery('  #AI   运维  ')).toEqual({ tags: ['AI'], tagPrefix: null, text: '运维' })
      // 光一个 # 号(没跟标签名)不当标签词处理,原样留在标题词里 —— 免得用户手滑
      // 打了个空标签就悄悄筛没了。
      expect(parseSearchQuery('#')).toEqual({ tags: [], tagPrefix: null, text: '#' })
    })

    it('`#AI #LOG 运维`:两个标签都要 + 标题含「运维」', () => {
      const hasBoth = task({ tags: ['AI', 'LOG', 'SRE'], title: '运维值班' })
      const missOne = task({ tags: ['AI'], title: '运维值班' })
      const wrongTitle = task({ tags: ['AI', 'LOG'], title: '发布公告' })
      expect(matchesFilter(hasBoth, { ...EMPTY_FILTER, q: '#AI #LOG 运维' }, WF)).toBe(true)
      expect(matchesFilter(missOne, { ...EMPTY_FILTER, q: '#AI #LOG 运维' }, WF)).toBe(false)
      expect(matchesFilter(wrongTitle, { ...EMPTY_FILTER, q: '#AI #LOG 运维' }, WF)).toBe(false)
    })

    it('只打 `#AI`(还没敲完的前缀):标题不设限,只要标签前缀命中就算', () => {
      const t = task({ tags: ['AI'], title: '随便什么标题' })
      const other = task({ tags: ['LOG'], title: '随便什么标题' })
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#AI' }, WF)).toBe(true)
      expect(matchesFilter(other, { ...EMPTY_FILTER, q: '#AI' }, WF)).toBe(false)
    })

    it('前缀匹配:`#A` 命中 `AI`(还没打完就先给候选看)', () => {
      const t = task({ tags: ['AI'], title: '随便' })
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#A' }, WF)).toBe(true)
    })

    // ★★ 2026-09-18:自动标签在清单行里是**看得见**的(L1 档,用户挑的)。
    //    "看见 `#多活架构` → 搜 `#多活架构` → 这条消失"是个说不通的行为,所以搜索这一段
    //    走 `searchTags`(比 facet 多吃一份 `autoTags`)。两个口径的分工写在 shared/tasks.ts。
    it('搜得到秘书猜的标签(行里看得见就得搜得到)', () => {
      const t = task({ tags: [], autoTags: ['多活架构'], title: '过下各组件容量方案' })
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#多活架构 ' }, WF)).toBe(true)
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#多活' }, WF)).toBe(true)
    })

    // 另一半:facet 那排**不**吃 —— 几十个还没人点过头的词会把筛选面板挤爆。
    it('但筛选面板那排标签不吃 autoTags', () => {
      const t = task({ tags: [], autoTags: ['多活架构'] })
      expect(matchesFilter(t, { ...EMPTY_FILTER, tags: ['多活架构'] }, WF)).toBe(false)
    })

    it('打完再敲个空格("#A ")就交卷、改精确匹配 —— 没有叫"A"的标签,筛空是对的', () => {
      const t = task({ tags: ['AI'], title: '随便' })
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#A ' }, WF)).toBe(false)
    })

    it('标签大小写不敏感,前缀和精确都一样', () => {
      const t = task({ tags: ['AI'], title: '随便' })
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#ai' }, WF)).toBe(true) // 前缀
      expect(matchesFilter(t, { ...EMPTY_FILTER, q: '#ai ' }, WF)).toBe(true) // 精确
    })
  })

  // 2026-09-10:命中的字符要能亮出来(task-row.tsx 用 ui-shared 的 markHits 渲染这两个函数
  // 算出来的下标)—— 算错了界面上是"高亮的位置对不上字",肉眼一看就露馅,但没有单测的话
  // 只有真渲染出来才会发现,这儿先把下标本身钉住。
  describe('高亮下标:标题的 titleHitRanges / 标签的 tagHitRange', () => {
    it('标题子串命中:每一处都给,不是只给第一处', () => {
      expect(titleHitRanges('运维运维值班', '运维')).toEqual([[0, 2], [2, 4]])
      expect(titleHitRanges('nginx 超时', 'NGINX')).toEqual([[0, 5]]) // 不分大小写
      expect(titleHitRanges('随便什么标题', '')).toEqual([]) // 没词就不亮
      expect(titleHitRanges('随便什么标题', '不存在的词')).toEqual([])
    })

    it('标题子串没命中、退到拼音兜底命中的下标(zhb → 写周报,只中第 2、3 个字)', () => {
      expect(titleHitRanges('写周报', 'zhb')).toEqual([[1, 2], [2, 3]])
    })

    it('★ 多个词各自亮;升序,交叠的并成一段(markHits 只吃升序不重叠的形状)', () => {
      expect(titleHitRanges('周三产品周会的纪要', '纪要 周会')).toEqual([[4, 6], [7, 9]])
      expect(titleHitRanges('周会议', '周会 会议')).toEqual([[0, 3]]) // [0,2]+[1,3] 压着,并成一段
      expect(titleHitRanges('周会会议', '周会 会议')).toEqual([[0, 2], [2, 4]]) // 只是挨着,不并
      expect(titleHitRanges('写周报 nginx', 'nginx zhb')).toEqual([[1, 2], [2, 3], [4, 9]]) // 词序无关,输出升序
    })

    it('标签:精确命中(qTags)整段亮,前缀命中(tagPrefix)只亮匹配到的那几个字符', () => {
      expect(tagHitRange('AI', ['AI'], null)).toEqual([0, 2])
      expect(tagHitRange('AI', [], 'A')).toEqual([0, 1])
      expect(tagHitRange('AI', [], 'ai')).toEqual([0, 2]) // 前缀等于整段时也只是"恰好一样长"
      expect(tagHitRange('LOG', ['AI'], 'A')).toBe(null) // 两边都对不上
      expect(tagHitRange('ai', ['AI'], null)).toEqual([0, 2]) // 大小写不敏感
    })
  })

  // ⚠️ 这一组是「等别人是旗标不是状态」的回归闸:把它做成"替代"而不是"附加",第一条就红。
  it('「等别人」是**附加**的一档 —— 筛「TODO」时它照样在', () => {
    const w = task({ waiting: true })
    expect(stateFacets(w, WF)).toEqual(['TODO', WAITING_FACET])
    expect(matchesFilter(w, { ...EMPTY_FILTER, states: ['TODO'] }, WF)).toBe(true)
    expect(matchesFilter(w, { ...EMPTY_FILTER, states: [WAITING_FACET] }, WF)).toBe(true)
    expect(matchesFilter(task(), { ...EMPTY_FILTER, states: [WAITING_FACET] }, WF)).toBe(false)
  })

  it('做完了就不算在等 —— 哪怕旗标还留在那条数据上', () => {
    const done = task({ state: 'DONE', waiting: true })
    expect(stateFacets(done, WF)).toEqual(['DONE'])
    expect(matchesFilter(done, { ...EMPTY_FILTER, states: [WAITING_FACET] }, WF)).toBe(false)
  })

  it('facetCounts:「等别人」单独计数,而且那条 TODO 两边都算一次', () => {
    const c = facetCounts([task({ id: 'a' }), task({ id: 'b', waiting: true }), task({ id: 'c', state: 'DONE' })], WF)
    expect(c.states.get('TODO')).toBe(2)
    expect(c.states.get(WAITING_FACET)).toBe(1)
    expect(c.states.get('DONE')).toBe(1)
    expect(c.sources.get('manual')).toBe(3)
  })

  // B4:筛选浮层的数字要和底下列出来的对得上 —— 列表早已筛掉回收站,计数没有,于是
  // "TODO 3" 点进去只有 2 条。回收站那条除 deletedAt 外与对照同形(同状态/标签/来源/优先级)。
  it('facetCounts:回收站里的不计数(列表里本来就没有它)', () => {
    const live = task({ id: 'a', tags: ['工作'], priority: 'A' })
    const gone = task({ id: 'b', tags: ['工作'], priority: 'A', deletedAt: at(-1) })
    const c = facetCounts([live, gone], WF)
    expect(c.states.get('TODO')).toBe(1)
    expect(c.tags.get('工作')).toBe(1)
    expect(c.prios.get('A')).toBe(1)
    expect(c.sources.get('manual')).toBe(1)
  })

  // ⚠️ 这一组钉的是「排序里没标≡B、筛选里没标自成一档」这条分叉。把 priorityFacet 写成
  //    `t.priority ?? PRIORITY_DEFAULT` 的话,下面第二、三条当场红。
  describe('优先级这一档', () => {
    it('priorityFacet:恰好一档,没 cookie 的归「没标」而不是 B', () => {
      expect(priorityFacet({ priority: 'A' })).toBe('A')
      expect(priorityFacet({})).toBe(NO_PRIORITY_FACET)
    })

    it('筛 A/B/C 只筛**显式标了**的,筛「没标」只筛没 cookie 的', () => {
      const a = task({ id: 'a', priority: 'A' })
      const b = task({ id: 'b', priority: 'B' })
      const none = task({ id: 'n' })
      expect(matchesFilter(a, { ...EMPTY_FILTER, prios: ['A'] }, WF)).toBe(true)
      expect(matchesFilter(b, { ...EMPTY_FILTER, prios: ['A'] }, WF)).toBe(false)
      // ★ 这两条是分叉本身:没标的既不算 B,B 也不算没标。
      expect(matchesFilter(none, { ...EMPTY_FILTER, prios: ['B'] }, WF)).toBe(false)
      expect(matchesFilter(b, { ...EMPTY_FILTER, prios: [NO_PRIORITY_FACET] }, WF)).toBe(false)
      expect(matchesFilter(none, { ...EMPTY_FILTER, prios: [NO_PRIORITY_FACET] }, WF)).toBe(true)
      // 多选是"任一命中",和别的 facet 一样
      expect(matchesFilter(b, { ...EMPTY_FILTER, prios: ['A', 'B'] }, WF)).toBe(true)
      // 一个都没选 = 这一档不设限(别筛成空)
      expect(matchesFilter(none, EMPTY_FILTER, WF)).toBe(true)
    })

    it('facetCounts:四档加起来恰好等于总条数(没标也占一档)', () => {
      const list = [task({ id: 'a', priority: 'A' }), task({ id: 'b', priority: 'A' }), task({ id: 'c', priority: 'C' }), task({ id: 'n' })]
      const c = facetCounts(list, WF)
      expect(c.prios.get('A')).toBe(2)
      expect(c.prios.get('B')).toBeUndefined() // 一条都没有 → 浮层里显示 0、压淡
      expect(c.prios.get('C')).toBe(1)
      expect(c.prios.get(NO_PRIORITY_FACET)).toBe(1)
      expect([...c.prios.values()].reduce((s, n) => s + n, 0)).toBe(list.length)
    })

    it('coerceFilter 认 prios,「全部清除」(EMPTY_FILTER)把它一起清掉', () => {
      expect(coerceFilter({ prios: ['A', 'A', ' B ', 7] })).toMatchObject({ prios: ['A', 'B'] })
      expect(coerceFilter({}).prios).toEqual([])
      expect(EMPTY_FILTER.prios).toEqual([])
    })
  })
})

describe('pickProjectTags(清单顶上的项目快筛)', () => {
  const P = ['网关', '多活']
  it('普通点 = 只看这一个,换掉别的项目、留着非项目标签', () => {
    expect(pickProjectTags([], P, '网关')).toEqual(['网关'])
    expect(pickProjectTags(['笔记', '多活'], P, '网关')).toEqual(['笔记', '网关'])
    expect(pickProjectTags(['网关', '多活'], P, '网关')).toEqual(['网关']) // 多选时点其中一个 = 收窄到它
  })
  it('点唯一选中的那个 = 取消', () => {
    expect(pickProjectTags(['笔记', '网关'], P, '网关')).toEqual(['笔记'])
  })
  it('⌘/⌃ 点 = 加减这一个', () => {
    expect(pickProjectTags(['网关'], P, '多活', true)).toEqual(['网关', '多活'])
    expect(pickProjectTags(['网关', '多活', '笔记'], P, '网关', true)).toEqual(['多活', '笔记'])
  })
  it('「全部」= 摘掉所有项目标签', () => {
    expect(pickProjectTags(['网关', '笔记', '多活'], P, null)).toEqual(['笔记'])
  })
  it('选了项目就真的筛出来 —— 走 tags facet,认 userTags', () => {
    const t = { ...task(), userTags: ['网关'] }
    expect(matchesFilter(t, { ...EMPTY_FILTER, tags: pickProjectTags([], P, '网关') }, WF)).toBe(true)
    expect(matchesFilter(t, { ...EMPTY_FILTER, tags: pickProjectTags([], P, '多活') }, WF)).toBe(false)
  })
})
