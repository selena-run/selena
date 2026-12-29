// 记待办录入框(task-quickadd-fab.tsx)的**行内补全** —— 敲 `+ # @ ^` 在光标下弹候选。
//
// 纯函数,不碰 React / DOM,能直接单测。比稿页:设计文档。
// UI 那半边(菜单位置、按键、焦点)留在 fab 组件里。
//
// 用户 2026-11-13 定的四条:
//  · 补 `+项目` `#标签` `@计划日` `^截止`;`!A` `~2h` 不补(三个字母 / 自由数字,弹了碍事)。
//  · Tab 恒补全;⏎ 只在「打的还不是完整名字」时补全 —— 已打全就让回车照常换行
//    (`+SRE⏎` 是「对下面几行生效」的写法,回车被吃掉就每次多按一下)。判据见 `isFull`。
//  · 项目按**总条数**排(含已完成),不按最近一次用。
//  · ⌃N/⌃P 选(和 ↑↓ 同义,走 list-nav.ts 的 listNavKey —— 全仓候选列表一个判断)。

import { matchesPinyin } from '../../shared/pinyin'
import { addDays, dayStart } from '../../shared/task-capacity'
import { parseDateWord, parseQuickAdd, QUICK_WRAP, quickMark } from '../../shared/task-quickadd'
import { nextSwatch, type TaskProject } from '../../shared/task-sched'
import { taskTags, type OrgTask } from '../../shared/tasks'

export type QuickSigil = '+' | '#' | '@' | '^'

/** 一个正在被补全的记号。 */
export interface QuickTrigger {
  sigil: QuickSigil
  /** 引导符之后、光标之前那一截(可能是空串)。 */
  token: string
  /** 引导符的下标。 */
  start: number
  /** 光标。 */
  end: number
  /** 光标所在**整词**的末尾 —— 光标停在词中间时,补全要连后半截一起换掉,不然成了 `+多云迁移迁移`。 */
  wordEnd: number
  /**
   * 光标在括号写法里(`+[AI 网|`、`#【对外 文|档】`):开括号是哪个。此时 token 是括号里
   * 光标前那一截(trim 过),wordEnd 在闭括号之后(没闭合就到光标后那截非空白的末尾)。
   */
  wrap?: '[' | '【'
}

/**
 * 光标处是不是一个要补的记号。
 *
 * ⚠️ 引导符前面必须是**行首或空白** —— 和 shared/task-quickadd.ts 的解析器同一条判据
 *    (`C++`、`a+b`、`提醒运维@` 都是标题,不是记号)。这和聊天框 `@` 的「前面是什么都弹」
 *    (inline-complete.ts 的 matchMention)**故意不同**:那边弹错了无害,这边补进去就真成了
 *    一个项目 / 一个日期。`[#A]` 也因此天然不弹(`#` 前面是 `[`)。
 */
export function matchQuickToken(value: string, caret: number): QuickTrigger | null {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1
  const before = value.slice(lineStart, caret)
  // 括号写法要先认:`+[AI 网` 里有空格,下面那条 `\S*` 的判据会把它当成「词打完了」。
  // 括号里不能出现同种开 / 闭括号 —— 和解析器(shared/task-quickadd.ts 的 WORD)同一条判据,
  // 这样「补全要换掉的那一段」和「解析器认成一个词的那一段」永远是同一段。
  const b = /(?:^|\s)([+#])(?:\[([^[\]]*)|【([^【】]*))$/.exec(before)
  if (b) {
    const open = b[2] !== undefined ? '[' : '【'
    const inner = (b[2] ?? b[3]) as string
    const lineEndRaw = value.indexOf('\n', caret)
    const after = value.slice(caret, lineEndRaw < 0 ? value.length : lineEndRaw)
    const close = after.indexOf(QUICK_WRAP[open] as string)
    // 闭括号之前又碰到同种开括号 = 这个括号其实没闭合(`+[AI| 写方案 [#A]`),
    // 按没闭合处理:只换光标后那截非空白,别把后面的标题和 `[#A]` 一起吞掉。
    const closed = close >= 0 && !after.slice(0, close).includes(open)
    const tailLen = closed ? close + 1 : (/^\S*/.exec(after)?.[0].length ?? 0)
    return {
      sigil: b[1] as QuickSigil,
      token: inner.trim(),
      start: caret - inner.length - 2,
      end: caret,
      wordEnd: caret + tailLen,
      wrap: open
    }
  }
  const m = /(?:^|\s)([+#@^])(\S*)$/.exec(before)
  if (!m) return null
  const token = m[2] as string
  const tail = /^\S*/.exec(value.slice(caret))?.[0] ?? ''
  return { sigil: m[1] as QuickSigil, token, start: caret - token.length - 1, end: caret, wordEnd: caret + tail.length }
}

export interface QuickCand {
  /** 补进正文的那一截(不含引导符)。 */
  text: string
  /** `new` = 菜单底部那条「新建项目 / 新标签」。 */
  kind: 'project' | 'tag' | 'date' | 'new'
  /** 右边那列淡字。 */
  meta: string
  /** 淡字换成提醒色(`@周二` 本周已过、顺延到下周)。 */
  warn?: boolean
  /** 项目药丸的颜色。 */
  color?: string
  /** 还没设成项目(本次草稿里新写的 / `new` 那条)—— 药丸画虚框。 */
  fresh?: boolean
}

export interface QuickMenu {
  trigger: QuickTrigger
  /** 菜单顶上一句说明(只有 `^` 有:截止落在当天 18:00)。 */
  head?: string
  items: QuickCand[]
}

export interface QuickSources {
  projects: readonly TaskProject[]
  tasks: readonly Pick<OrgTask, 'tags' | 'userTags'>[]
}

/** 菜单最多几条(不含底部「新建」)。再多就该多打一个字了。 */
export const QUICK_MAX = 8

/**
 * 「已打全」:这条候选补进去之后正文不会变。此时 ⏎ 让给换行,Tab 只补一个空格。
 * 光标在词中间不算 —— 那时补全会换掉后半截,不是无操作。
 *
 * 括号写法里恒不算:闭合了光标就在 `]` 前(⏎ 放行会在括号里换行,把这个词拆坏);没闭合
 * 补进去会变样(`+[SRE` → `+SRE `)。光标跨过 `]` 之后菜单本来就不弹,⏎ 自然是换行。
 */
export function isFull(t: QuickTrigger, c: QuickCand | undefined): boolean {
  return !!c && !t.wrap && c.text === t.token && t.end === t.wordEnd
}

/**
 * 选中一条之后的新正文和新光标。引导符到整词末尾整段换掉;后面不是空白就补一个空格,
 * 光标落在空格之后 —— 人接着写下一个词。名字带空格的补成 `+[AI 网关]`(quickMark),
 * 不然解析器按空白一切,`网关` 就进了标题。
 */
export function applyQuickCand(
  value: string,
  t: QuickTrigger,
  c: QuickCand
): { value: string; caret: number; insert: string } {
  const rest = value.slice(t.wordEnd)
  const sep = /^[ \t]/.test(rest) ? '' : ' '
  // `[t.start, t.wordEnd)` 换成 `insert`。
  const insert = (t.sigil === '+' || t.sigil === '#' ? quickMark(t.sigil, c.text) : t.sigil + c.text) + sep
  const head = value.slice(0, t.start) + insert
  // 原来后面已经有空格:光标跨过那个空格,和「补了一个」落在同一个位置。
  return { value: head + rest, caret: head.length + (sep ? 0 : 1), insert }
}

/**
 * 命中档,小的在前;-1 = 不命中。精确 0 / 前缀 1 / 连续子串 2 / 拼音 3。
 * 拼音只扩大结果集、永远排在原文命中后面(shared/pinyin.ts 头注的约定)——
 * 英文状态敲 `+dy` 找「多云迁移」靠的就是这一档。
 */
export function quickTier(name: string, q: string): number {
  if (!q) return 0
  const n = name.toLowerCase()
  const k = q.toLowerCase()
  if (n === k) return 0
  if (n.startsWith(k)) return 1
  if (n.includes(k)) return 2
  if (matchesPinyin(name, q)) return 3
  return -1
}

interface Named {
  name: string
  count: number
  color?: string
  fresh?: boolean
}

function rank(pool: Named[], q: string): Named[] {
  return pool
    .map((p) => ({ p, t: quickTier(p.name, q) }))
    .filter((x) => x.t >= 0)
    .sort((a, b) => a.t - b.t || b.p.count - a.p.count || a.p.name.localeCompare(b.p.name, 'zh'))
    .slice(0, QUICK_MAX)
    .map((x) => x.p)
}

/** 正文去掉正在打的那个记号再解析 —— 不然 `+dy` 自己会作为「本次新写的项目」出现在候选里。 */
function draftLines(value: string, t: QuickTrigger, now: number) {
  return parseQuickAdd(value.slice(0, t.start) + value.slice(t.wordEnd), now)
}

function projectItems(src: QuickSources, value: string, t: QuickTrigger, now: number): QuickCand[] {
  const counts = new Map<string, number>()
  for (const task of src.tasks) for (const g of taskTags(task)) counts.set(g, (counts.get(g) ?? 0) + 1)
  const pool: Named[] = src.projects.map((p) => ({ name: p.tag, count: counts.get(p.tag) ?? 0, color: p.color }))
  // 草稿里别的行刚写的 `+新项目`:还没设成项目,但第二行接着用它是很自然的事。颜色按加入时
  // 会配的那个算(submit 里同样是按出现顺序逐个 nextSwatch)。
  let ps = [...src.projects]
  for (const l of draftLines(value, t, now)) {
    if (!l.project || ps.some((p) => p.tag === l.project)) continue
    const color = nextSwatch(ps)
    ps = [...ps, { tag: l.project, color }]
    pool.push({ name: l.project, count: 0, color, fresh: true })
  }
  const items: QuickCand[] = rank(pool, t.token).map((p) => ({
    text: p.name,
    kind: 'project',
    meta: p.fresh ? '本次新写' : `${p.count} 条`,
    ...(p.color ? { color: p.color } : {}),
    ...(p.fresh ? { fresh: true } : {})
  }))
  if (t.token && !pool.some((p) => p.name === t.token)) {
    items.push({ text: t.token, kind: 'new', meta: '新建项目 · 加入时设成项目', color: nextSwatch(ps), fresh: true })
  }
  return items
}

function tagItems(src: QuickSources, value: string, t: QuickTrigger, now: number): QuickCand[] {
  const proj = new Set(src.projects.map((p) => p.tag))
  // 口径是 `userTags`(人手打的 + 收下的自动标签),不收日历镜像的 `tags` —— 待办池几乎全是
  // 同步来的会议,收了的话候选一屏全是会议分类。已设成项目的剔掉,那些走 `+`。
  const counts = new Map<string, number>()
  for (const task of src.tasks) {
    for (const g of new Set(task.userTags ?? [])) if (!proj.has(g)) counts.set(g, (counts.get(g) ?? 0) + 1)
  }
  const pool: Named[] = [...counts].map(([name, count]) => ({ name, count }))
  for (const l of draftLines(value, t, now)) {
    for (const g of l.tags) if (!proj.has(g) && !pool.some((p) => p.name === g)) pool.push({ name: g, count: 0, fresh: true })
  }
  const items: QuickCand[] = rank(pool, t.token).map((p) => ({
    text: p.name,
    kind: 'tag',
    meta: p.fresh ? '本次新写' : String(p.count)
  }))
  if (t.token && !proj.has(t.token) && !pool.some((p) => p.name === t.token)) {
    items.push({ text: t.token, kind: 'new', meta: '新标签' })
  }
  return items
}

const WD = '日一二三四五六'
const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const REL = ['今天', '明天', '后天']
const DATE_WORDS = [...REL, ...WEEK.map((w) => `周${w}`), ...WEEK.map((w) => `下周${w}`)]

function md(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}-${d.getDate()}`
}

/** 日期候选的右列:`11-16 周一 · 本周已过 → 下周` 这种。 */
function dateMeta(word: string, ms: number, today: number): { meta: string; warn?: boolean } {
  const wd = `周${WD[new Date(ms).getDay()]}`
  const diff = Math.round((ms - today) / 86400000)
  const parts = [word.endsWith(wd) ? md(ms) : `${md(ms)} ${wd}`]
  if (!REL.includes(word) && diff >= 0 && diff <= 2) parts.push(REL[diff] as string)
  // `周X` 本周已经过了(或就是今天之前)→ parseDateWord 顺延到下周。这是这份补全最想让人看见
  // 的东西:周五写 `@周二`,指的是 11-17 而不是三天前。
  const m = /^周(.)$/.exec(word)
  if (m) {
    const monOff = (new Date(today).getDay() + 6) % 7
    if (WEEK.indexOf(m[1] as string) < monOff) return { meta: [...parts, '本周已过 → 下周'].join(' · '), warn: true }
  }
  return { meta: parts.join(' · ') }
}

function dateItems(value: string, t: QuickTrigger, now: number): { items: QuickCand[]; head?: string } {
  const today = dayStart(now)
  // `^`:同一行已经写了 `@计划日` 的话,早于它的截止不给 —— 那是一条自相矛盾的待办。
  let min = -Infinity
  if (t.sigil === '^') {
    const lineStart = value.lastIndexOf('\n', t.start - 1) + 1
    const lineEndRaw = value.indexOf('\n', t.wordEnd)
    const line = value.slice(lineStart, t.start) + value.slice(t.wordEnd, lineEndRaw < 0 ? value.length : lineEndRaw)
    const sch = parseQuickAdd(line, now)[0]?.scheduled
    // 取那一天的 0 点:计划日带钟点(`@周四15:00`)时候选都是 0 点,直接比会把「同一天」也筛掉。
    if (sch !== undefined) min = dayStart(sch)
  }
  type D = { word: string; ms: number; tier: number }
  let pool: D[]
  if (/^\d/.test(t.token)) {
    // `@11-2` → 11-20 ~ 11-29。只往后看两个月:更远的日子人会把整个日期打全,不靠补。
    pool = []
    for (let i = 0; i < 62; i++) {
      const ms = addDays(today, i)
      if (md(ms).startsWith(t.token)) pool.push({ word: md(ms), ms, tier: 1 })
    }
  } else {
    pool = []
    for (const word of DATE_WORDS) {
      const ms = parseDateWord(word, now)
      const tier = quickTier(word, t.token)
      if (ms !== null && tier >= 0) pool.push({ word, ms, tier })
    }
    if (!t.token) {
      // 什么都没打:同一天只留一个说法(周五时「周六」就是「明天」),先到先得 ——
      // DATE_WORDS 的顺序就是优先级:今天/明天/后天 > 周X > 下周X。
      const seen = new Set<number>()
      pool = pool.filter((d) => (seen.has(d.ms) ? false : (seen.add(d.ms), true)))
    }
  }
  const items = pool
    .filter((d) => d.ms >= min)
    .sort((a, b) => a.tier - b.tier || a.ms - b.ms)
    .slice(0, QUICK_MAX + 2)
    .map((d): QuickCand => {
      const dm: { meta: string; warn?: boolean } = /^\d/.test(d.word) ? { meta: `周${WD[new Date(d.ms).getDay()]}` } : dateMeta(d.word, d.ms, today)
      if (d.ms === min) dm.meta += ' · 同计划日'
      return { text: d.word, kind: 'date', ...dm }
    })
  if (t.sigil !== '^') return { items }
  return { items, head: `截止默认当天 18:00,可接钟点(^周四17:00)${min > -Infinity ? ` · 不早于计划日 ${md(min)}` : ''}` }
}

/** 光标处该弹什么菜单;不该弹 / 没有候选 → null。 */
export function buildQuickMenu(value: string, caret: number, src: QuickSources, now: number): QuickMenu | null {
  const t = matchQuickToken(value, caret)
  if (!t) return null
  if (t.sigil === '+') {
    const items = projectItems(src, value, t, now)
    return items.length ? { trigger: t, items } : null
  }
  if (t.sigil === '#') {
    const items = tagItems(src, value, t, now)
    return items.length ? { trigger: t, items } : null
  }
  const { items, head } = dateItems(value, t, now)
  return items.length ? { trigger: t, items, ...(head ? { head } : {}) } : null
}

/** 菜单的身份 —— Esc 关掉之后,同一个记号原地不许再开(改一个字 / 挪一下光标才回来)。 */
export const quickMenuKey = (t: QuickTrigger): string => `${t.start}:${t.sigil}${t.token}`
