// 待办面板的两块纯逻辑:**看哪段时间** / **筛掉哪些**。
//
// 单独成文件而不是塞进 task-types.ts,是为了能在 vitest 里直接跑 —— 这里每一条都是"算错了
// 界面上看不出来"的那类判据(范围少带一类任务、筛选把真事吃掉),而它们
// 在 React 组件里没法断言。不 import react / electron / ui-shared。
//
// 2026-08-03 定稿(用户在比稿台上按 A3 / B2 / D3 挑的),取代了原先的 `periodWindow` 三档
// (今天 / 本周 / 全部)与 `sparkBuckets`。

import type { OrgTask, TaskWorkflow } from '../../shared/tasks'
import { NO_PRIORITY_FACET, WAITING_FACET, isTrashedTask, isWaitingTask, searchTags, taskTags } from '../../shared/tasks'
import { occurrencesIn } from '../../shared/recurrence'
import { matchesPinyin, pinyinHits } from '../../shared/pinyin'
import type { MatchRange } from '../../shared/path-match'
import { isPlacedTask, spanOf, workdaysFrom } from '../../shared/task-capacity'

const DAY = 86400000

function dayStart(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// ── 时间范围(A3) ─────────────────────────────────────────────────────────────

export type Gran = 'day' | 'week' | 'all'
export const GRANS: { id: Gran; label: string }[] = [
  { id: 'day', label: '日' },
  { id: 'week', label: '周' },
  { id: 'all', label: '全部' }
]

/** 「看哪段」= 粒度 + 偏移量。offset 0 恒为"含今天的那一格"。 */
export interface TimeScope {
  gran: Gran
  off: number
}

export interface ScopeWindow {
  gran: Gran
  /** 闭区间 [from,to] 的毫秒。'all' 是 (-∞, +∞)。 */
  from: number
  to: number
  /** 主标题:「8月3日」/「8月3日 – 8月9日」/「全部」。 */
  title: string
  /** 相对说法:「今天」「明天」「上周」「周四」…… 'all' 为空。 */
  rel: string
  /** 这一格是不是含今天的那一格 —— 逾期与「随时」只挂在它上面(见 inScope)。 */
  isNow: boolean
}

const REL_DAY: Record<number, string> = { 0: '今天', 1: '明天', 2: '后天', [-1]: '昨天', [-2]: '前天' }
const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 周一为一周之首(中文习惯)—— 与 when-parse 的「下周一」同口径。 */
function weekStart(ms: number): number {
  const d0 = dayStart(ms)
  const dow = (new Date(d0).getDay() + 6) % 7
  return d0 - dow * DAY
}

export function scopeWindow(scope: TimeScope, now: number): ScopeWindow {
  if (scope.gran === 'all') {
    return { gran: 'all', from: -Infinity, to: Infinity, title: '全部', rel: '', isNow: false }
  }
  if (scope.gran === 'week') {
    const from = weekStart(now) + scope.off * 7 * DAY
    const to = from + 7 * DAY - 1
    const a = new Date(from)
    const b = new Date(to)
    const rel =
      scope.off === 0 ? '本周' : scope.off === 1 ? '下周' : scope.off === -1 ? '上周'
        : scope.off > 0 ? `${scope.off} 周后` : `${-scope.off} 周前`
    return {
      gran: 'week',
      from,
      to,
      title: `${a.getMonth() + 1}月${a.getDate()}日 – ${b.getMonth() + 1}月${b.getDate()}日`,
      rel,
      isNow: scope.off === 0
    }
  }
  const from = dayStart(now) + scope.off * DAY
  const d = new Date(from)
  return {
    gran: 'day',
    from,
    to: from + DAY - 1,
    title: `${d.getMonth() + 1}月${d.getDate()}日`,
    rel: REL_DAY[scope.off] ?? WD[d.getDay()] ?? '',
    isNow: scope.off === 0
  }
}

export function shiftScope(scope: TimeScope, by: number): TimeScope {
  return scope.gran === 'all' ? scope : { gran: scope.gran, off: scope.off + by }
}

/** 小日历点了某一天 → 换算成偏移量(周粒度下跳到那一天所在的周)。 */
export function scopeForDay(gran: Gran, dayMs: number, now: number): TimeScope {
  if (gran === 'all') return { gran, off: 0 }
  if (gran === 'week') return { gran, off: Math.round((weekStart(dayMs) - weekStart(now)) / (7 * DAY)) }
  return { gran, off: Math.round((dayStart(dayMs) - dayStart(now)) / DAY) }
}

/** 一条待办的时间锚点(计划优先,没有就用截止)。NaN = 没排期。 */
export function taskWhen(t: OrgTask): number {
  const a = t.scheduled ? Date.parse(t.scheduled) : NaN
  if (Number.isFinite(a)) return a
  const b = t.deadline ? Date.parse(t.deadline) : NaN
  return Number.isFinite(b) ? b : NaN
}

/**
 * 这条**未完成**的待办要不要出现在这一格里。
 *
 * ⚠️ 这儿有一处刻意的**不对称**(用户拍板):只有"含今天的那一格"额外带上**逾期**和**没排期
 * 的「随时」** —— 因为它回答的是"我现在该干什么"。翻到明天/上周就只显示排在那一格里的事:
 * 带上逾期就不叫明天了,而"随时"更是既不属于明天也不属于昨天。
 */
export function inScope(t: OrgTask, w: ScopeWindow): boolean {
  if (w.gran === 'all') return true
  const m = taskWhen(t)
  if (Number.isNaN(m)) return w.isNow // 「随时」只挂在当前那一格
  if (w.isNow && m < w.from) return true // 逾期
  if (m >= w.from && m <= w.to) return true
  // 跨天的事:起始日在这一格之前、后几段落进来 —— 翻到周三也看得到周二起、跨两天的那件。
  // 按它真占的那几个工作日判(周五起跨两天 = 周五、下周一),周末那一格不算。
  if (m >= w.from || !isPlacedTask(t) || spanOf(t) <= 1) return false
  return workdaysFrom(m, spanOf(t)).some((d) => d >= w.from && d <= w.to)
}

// ── 重复的**预告**(2026-08-04) ───────────────────────────────────────────────

/**
 * 一条重复待办按规则推算出的、落在这一格里的某一次。`task` 是那条真待办(id 相同),
 * `at` 是**推算**的时刻 —— 它没有落盘,清单里那条的 `scheduled` 还停在"下一次"。
 */
export interface GhostOccurrence {
  task: OrgTask
  at: number
}

/**
 * 这一格里的**重复预告**。
 *
 * 修的是一条一眼看不出的谎:清单里一条重复待办只有**一个** `scheduled`(= 下一次),于是翻到
 * 后天,「每天巡检」既不在 `[from,to]` 里、也不逾期,那一格就显示「后天没有安排」—— 而它显然
 * 有。这里把后面那几次现算出来(引擎在 shared/recurrence.ts,和落盘推进**同一套步进**)。
 *
 * 三条边界都在 `occurrencesIn` 里:不含当前 scheduled 那一次、只往后不往前、不吃 catchUp。
 * 这儿只多挡一样:**'all' 不投影** —— 那一格无界,投出来是一列无穷,而且「全部」问的是
 * "我有哪些事",不是"这些事各会发生几次"。
 */
export function ghostsIn(tasks: OrgTask[], w: ScopeWindow): GhostOccurrence[] {
  if (w.gran === 'all' || !Number.isFinite(w.from) || !Number.isFinite(w.to)) return []
  const out: GhostOccurrence[] = []
  for (const t of tasks) {
    for (const at of occurrencesIn(t, w.from, w.to)) out.push({ task: t, at })
  }
  return out.sort((a, b) => a.at - b.at)
}

/**
 * 月历上「这天有安排」的小点:真排期 + 重复预告,取当天 0 点的毫秒。
 *
 * 预告必须一起进来,否则同一个谎换了个地方讲 —— 月历上"每天巡检"只有一个点,读作"后面几天
 * 没事"。范围由调用方按**看得见的那几周**给(月历固定 42 格),不是一个写死的地平线:那样
 * 往后翻几个月就会静默地没有点了。
 */
export function markedDays(tasks: OrgTask[], from: number, to: number): Set<number> {
  const set = new Set<number>()
  const add = (ms: number): void => {
    if (Number.isNaN(ms)) return
    set.add(dayStart(ms))
  }
  for (const t of tasks) {
    // 回收站里的不点(B4):清单那边 open/doneTasks 早就筛掉了它,这里不筛的话点进那天是空的。
    if (isTrashedTask(t)) continue
    add(taskWhen(t))
    for (const at of occurrencesIn(t, from, to)) add(at)
  }
  return set
}

/** 已完成的按**关闭时刻**落格(它问的是"那天做完了什么")。 */
export function doneInScope(t: OrgTask, w: ScopeWindow): boolean {
  if (w.gran === 'all') return true
  const c = t.closedAt ? Date.parse(t.closedAt) : NaN
  return Number.isFinite(c) && c >= w.from && c <= w.to
}

/**
 * 过去那一格里**记过钟**的待办 → 它在这一格里最早那段钟的开始(排序用)。用户 2026-11-17 选的:
 * 回看昨天问的是"昨天干了什么",钟是最直接的证据 —— 只认「排在那天 / 那天完成」的话,一件「随时」
 * 的周报昨天记了 31 分钟、清单却说「昨天没有安排」,时间栏上点它还落个「不在这一屏」。
 *
 * 只对**整格都在过去**的那几格生效:含今天的那一格已经带着逾期和「随时」,再加一段会让同一件事
 * 出现在两段里;未来没有钟。'all' 也不用(它本来就全列)。钟段与 [from,to] 有交集就算,开着的按 now 收。
 */
export function clockedInScope(
  clocks: readonly { taskId: string; start: string; end: string | null }[],
  w: ScopeWindow,
  now: number
): Map<string, number> {
  const out = new Map<string, number>()
  if (w.gran === 'all' || w.isNow || !(w.to < now)) return out
  for (const c of clocks) {
    const a = Date.parse(c.start)
    const b = c.end === null ? now : Date.parse(c.end)
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= w.from || a > w.to) continue
    const first = Math.max(a, w.from)
    const cur = out.get(c.taskId)
    if (cur === undefined || first < cur) out.set(c.taskId, first)
  }
  return out
}

// ── 过滤(B2) ────────────────────────────────────────────────────────────────

export interface TaskFilter {
  /** 工作流关键词,外加 `WAITING_FACET`(「等别人」是旗标不是状态,见 shared/tasks.ts)。 */
  states: string[]
  /** `'A'|'B'|'C'`,外加 `NO_PRIORITY_FACET`(「没标」自成一档,见那儿的 ⚠️)。 */
  prios: string[]
  sources: string[]
  tags: string[]
  q: string
}

export const EMPTY_FILTER: TaskFilter = { states: [], prios: [], sources: [], tags: [], q: '' }

const MAX_FILTER_ITEMS = 40

/** localStorage 里的东西是 UNTRUSTED(用户改得到、旧版本写过别的形状)。 */
export function coerceFilter(raw: unknown): TaskFilter {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const list = (v: unknown): string[] =>
    Array.isArray(v)
      ? Array.from(new Set(v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()))).slice(0, MAX_FILTER_ITEMS)
      : []
  return {
    states: list(o['states']),
    prios: list(o['prios']),
    sources: list(o['sources']),
    tags: list(o['tags']),
    q: typeof o['q'] === 'string' ? o['q'].slice(0, 200) : ''
  }
}

/**
 * 有几个**浮层里的**条件在生效(状态 / 优先级 / 来源 / 标签)—— 「筛选」按钮上那个角标,
 * 也是"要不要显示『正在筛』那一条"的判据。
 *
 * ⚠️ **刻意不数搜索词。** 2026-09-02 搜索词搬去 head 之后,浮层里压根没有它了 —— 数进来
 *    就成了"按钮上写着 1、点开浮层一项没选",而「面板撒谎比面板不存在更糟」在这儿是字面
 *    意思。同理它也不在「正在筛」那条里摊(它自己就写在框里,旁边一颗 ✕)。
 * ⚠️ 这个函数以前叫 `filterActive`、把词算在内。改名不是洁癖:留着旧名字的话,下一个人
 *    看到"active"会理所当然地以为它涵盖全部条件,而那正是角标撒谎的由来。
 */
export function facetsActive(f: TaskFilter): number {
  return f.states.length + f.prios.length + f.sources.length + f.tags.length
}

/**
 * 这条待办算哪几个状态档。
 *
 * 「等别人」是**附加**的一档、不是替代 —— 一件在等别人的事仍然是一条 TODO,筛「TODO」时把它
 * 藏起来才是意外。已完成的不给这一档(做完了就不在等了,哪怕旗标还留着)。
 */
export function stateFacets(t: OrgTask, workflow: TaskWorkflow): string[] {
  const out = [t.state]
  if (isWaitingTask(t) && !workflow.done.includes(t.state)) out.push(WAITING_FACET)
  return out
}

/**
 * 搜标题框里的 `#标签` 语法:`#AI #LOG 运维` = 同时带 AI、LOG 两个标签 **且** 标题里有「运维」。
 *
 * 只在这一个框里生效,跟浮层里的「标签」筛选(`f.tags`,任一命中)是两回事 —— 那边是点一次
 * 生效一次的开关,这儿是打字边筛,而且语义故意不同:浮层是"任一"(标签本来就该能叠着看),
 * 这儿是"全部"(用户敲出来的是一句连续的话,`#AI #LOG` 读作"两个都要"更符合直觉)。
 *
 * 大小写不敏感 —— `#ai` 也该命中标签 `AI`(org 标签的字面大小写用户不一定记得住)。
 *
 * 2026-09-10:**最后一个 `#词` 若手还没打完(原始字符串不以空白收尾),按前缀算** —— 敲
 * `#A` 时标签 `AI` 该先冒出来当候选看,不然用户得把整个标签名字打全才看得到东西,而标签名
 * 本来就是为了少打字。一旦后面跟了个空格(`#A `,这个词已经"交卷"了),就改回精确匹配 ——
 * 这时候 `#A` 不再是"正在敲的前缀",而是用户明确要筛的标签本身,若真的只有 `AI` 没有 `A`,
 * 筛空是对的,不是 bug。判据只看原始字符串**结尾**是不是空白,不看每个词各自后面跟没跟——
 * 只有"最后一个 # 词"才有"是不是还在敲"这个状态,前面那些词早被后面的字符"交卷"过了。
 */
export function parseSearchQuery(raw: string): { tags: string[]; tagPrefix: string | null; text: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  const committed = /\s$/.test(raw) // 原始串以空白收尾 = 最后一个词也交卷了,没有"正在敲"的
  const tags: string[] = []
  const words: string[] = []
  let tagPrefix: string | null = null
  tokens.forEach((raw, i) => {
    // 中文输入法下打出来的是全角 `＃`(2026-12-04):不认它的话 `＃AI` 被当成标题词去筛,
    // 而标题里不会有那个全角符号 —— 筛空,看着像"标签搜索坏了"。
    const tok = raw.startsWith('＃') ? `#${raw.slice(1)}` : raw
    if (tok.length <= 1 || !tok.startsWith('#')) {
      words.push(tok)
      return
    }
    const name = tok.slice(1)
    if (i === tokens.length - 1 && !committed) tagPrefix = name
    else tags.push(name)
  })
  return { tags, tagPrefix, text: words.join(' ') }
}

/**
 * 这条待办算哪一档优先级 —— **恰好一档**(和 `stateFacets` 不同,那边「等别人」是附加的)。
 * 没 cookie 的归 `NO_PRIORITY_FACET` 而不是 `PRIORITY_DEFAULT`,理由写在那个常量上。
 */
export function priorityFacet(t: Pick<OrgTask, 'priority'>): string {
  return t.priority ?? NO_PRIORITY_FACET
}

export function matchesFilter(t: OrgTask, f: TaskFilter, workflow: TaskWorkflow): boolean {
  if (f.sources.length && !f.sources.includes(t.source.kind)) return false
  if (f.prios.length && !f.prios.includes(priorityFacet(t))) return false
  // 筛选/搜索一律按**并集**(镜像的 ∪ 人自己加的)—— 只看 `t.tags` 的话,日历待办上人自己
  // 打的标签在这儿全是隐形的,筛出来的条数会静默低报(见 shared/tasks.ts 的 `taskTags`)。
  if (f.tags.length && !taskTags(t).some((g) => f.tags.includes(g))) return false
  if (f.states.length && !stateFacets(t, workflow).some((s) => f.states.includes(s))) return false
  const { tags: qTags, tagPrefix, text } = parseSearchQuery(f.q)
  if (qTags.length || tagPrefix) {
    // 搜索这一段走 `searchTags`(比上面的 facet 多吃一份 `autoTags`)—— 自动标签在清单行里
    // 是**看得见**的(L1 档),"看见 `#网关` 却搜不出来"是个说不通的行为。两个口径的分工写在
    // shared/tasks.ts 的 `searchTags` 头注上。
    const allTags = searchTags(t).map((g) => g.toLowerCase())
    if (qTags.length && !qTags.every((g) => allTags.includes(g.toLowerCase()))) return false
    if (tagPrefix && !allTags.some((g) => g.startsWith(tagPrefix!.toLowerCase()))) return false
  }
  // 标题词**逐个都要命中**(2026-12-04,之前整串当一个子串:「周会 纪要」只认标题里字面
  // 带着那个空格的,而人敲空格的意思是"两个词都要",和上面 `#AI #LOG` 是同一个语义)。
  // 拼音是**兜底档**:打 `zhb` 也能找到「写周报」,但打英文时结果与以前逐条一致
  // (它只扩大命中,从不改变原本就命中的那些)。见 shared/pinyin.ts。
  const title = t.title.toLowerCase()
  for (const w of titleWords(text)) if (!title.includes(w) && !matchesPinyin(t.title, w)) return false
  return true
}

/** 标题那一段拆成词(小写)。`matchesFilter` 和 `titleHitRanges` 共用 —— 筛和亮必须是同一套词。 */
function titleWords(text: string): string[] {
  return text.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/**
 * 清单顶上那排项目快筛点了一下之后的 `filter.tags`。项目就是标签(task-sched 的 `TaskProject`),
 * 所以不另开一档 facet —— 走 `tags`,持久化、「正在筛」、「全部清除」、被筛掉几条全都现成对得上。
 *
 * - 普通点 = **只看这个项目**:换掉 tags 里所有项目标签,非项目标签原样留着(浮层里另筛的那些不动);
 *   点的正好是唯一选中的那个 = 取消。
 * - `additive`(⌘/⌃ 点)= 在已选项目里加 / 减这一个,和浮层里点标签 chip 一样是"任一命中"。
 * - `tag === null`(「全部」)= 摘掉所有项目标签。
 */
export function pickProjectTags(tags: readonly string[], projectTags: readonly string[], tag: string | null, additive = false): string[] {
  const isProj = new Set(projectTags)
  const rest = tags.filter((g) => !isProj.has(g))
  const cur = tags.filter((g) => isProj.has(g))
  if (tag === null) return rest
  if (additive) return cur.includes(tag) ? tags.filter((g) => g !== tag) : [...tags, tag]
  return cur.length === 1 && cur[0] === tag ? rest : [...rest, tag]
}

/**
 * 标题上该亮哪几段(配 ui-shared 的 `markHits` 用,`hits` 那个候选列表——⌘P/M-x/minibuffer——
 * 三处共用的同一个渲染函数,标题这儿是第四处,别再画一份高亮框的样式)。
 *
 * 子串命中就**每一处**都亮(标题里这词出现两次,两次都该亮,不是只亮第一次)。子串没中、
 * 是拼音兜底命中的(跟 `matchesFilter` 同一条件)→ 退到 `pinyinHits` 给的单字下标 ——
 * `zhb` 命中「写周报」时能亮出来的只有那几个对应的汉字,查询串和汉字不是一一对应,
 * 没有更细的粒度(见 shared/pinyin.ts 的模块级注释)。
 */
export function titleHitRanges(title: string, text: string): MatchRange[] {
  const lower = title.toLowerCase()
  const raw: MatchRange[] = []
  for (const q of titleWords(text)) {
    let at = 0
    let any = false
    for (;;) {
      const i = lower.indexOf(q, at)
      if (i === -1) break
      raw.push([i, i + q.length])
      any = true
      at = i + q.length
    }
    if (!any) for (const i of pinyinHits(title, q)) raw.push([i, i + 1])
  }
  // 多个词的命中会交叠/乱序(「周会议」里「周会」「会议」两个词都吃到同一个「会」),markHits
  // 要的是升序、不重叠的段 —— 排序后把**压着的**并起来。只是挨着的不并:「运维运维」两处命中
  // 各是一段(和单词时的形状一致)。
  raw.sort((a, b) => a[0] - b[0])
  const out: MatchRange[] = []
  for (const r of raw) {
    const last = out[out.length - 1]
    if (last && r[0] < last[1]) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}

/**
 * 这个标签该不该亮、亮哪一段。`qTags`(已经交卷的、精确匹配)命中就整段亮 —— 这个词已经打完
 * 了,标签也是整个对上的。`tagPrefix`(还在敲的最后那个 `#词`)只亮匹配到的前缀那几个字符,
 * 不是整个标签:标签比如 `AI地图` 只打了 `#AI` 时,亮全部会让人以为已经打完了后两个字。
 */
export function tagHitRange(tag: string, qTags: string[], tagPrefix: string | null): MatchRange | null {
  const lower = tag.toLowerCase()
  if (qTags.some((g) => g.toLowerCase() === lower)) return [0, tag.length]
  if (tagPrefix && lower.startsWith(tagPrefix.toLowerCase())) return [0, tagPrefix.length]
  return null
}

export interface FacetCounts {
  states: Map<string, number>
  prios: Map<string, number>
  sources: Map<string, number>
  tags: Map<string, number>
}

/**
 * 每个选项后面那个条数。**按全部待办数、不按当前时间格数** —— 否则你翻到「明天」再打开筛选,
 * 会看到一整排 0,读作"这些筛选没用",而它们只是在这一天没有命中。
 */
export function facetCounts(tasks: OrgTask[], workflow: TaskWorkflow): FacetCounts {
  const states = new Map<string, number>()
  const prios = new Map<string, number>()
  const sources = new Map<string, number>()
  const tags = new Map<string, number>()
  const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1)
  for (const t of tasks) {
    // 回收站里的不计数(B4):浮层上的数字得和底下列出来的对得上,而列表本来就不含它。
    if (isTrashedTask(t)) continue
    for (const s of stateFacets(t, workflow)) bump(states, s)
    bump(prios, priorityFacet(t))
    bump(sources, t.source.kind)
    for (const g of taskTags(t)) bump(tags, g)
  }
  return { states, prios, sources, tags }
}
