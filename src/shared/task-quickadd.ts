// FAB 批量录入的逐行解析 —— 纯函数,渲染层边打字边预览、提交时同一份结果送去 addMany。
//
// 语法(设计文档 P2-1,比稿页 §2):
//
//   写 B 区切流方案 !A ~3h +多云迁移 #文档 @周二 ^周四
//
//   !A / [#A]        优先级
//   ~2h ~30m ~1:30   估时(裸数 = 分钟,见 task-capacity 的 parseEffort)
//   +项目            项目(一个被设成「项目」的标签;没设过的会在预览里标「新项目」)
//   #标签            普通标签
//   @今天 @明天 @后天 @周X @下周X @M-D @YYYY-MM-DD   计划日
//   ^同上            截止
//
//   钟点(可选,2026-12-18):日期后面紧贴 `@周一15:00`,或隔一个空格 `@周一 15:00` / `@12-20 9:30`;
//   只写钟点 `@15:00` = 今天。全角冒号 `15：00` 同义(中文输入法下敲出来的)。
//   - 计划日写了钟点 = **钉住**(`pinned:true`,用户 12-18 定):到点提醒、AI 排期不挪。
//     手敲的钟点就是意图;不想钉就只写日期。
//   - 截止写了钟点就用那个钟点,不写仍是当天 18:00。
//   - `0:00` 不收(进 errs):盘上 0 点就是「只有日期」(isDateOnlyMs),会静默丢掉钟点和钉住。
//   - 隔空格那种只认**紧跟在日期记号后面**的那一个词,别处的 `15:00` 照旧是标题。
//
//   单独一行只有 `+项目` = 对它下面的行生效,直到下一个这样的行。
//
//   +[AI 网关] / +【AI 网关】 / #[带 空格]   名字里有空格的项目 / 标签(补全会自动包上)。
//   括号没闭合(`+[AI 网关`)进 errs —— 拆开的话 `+[AI` 成了项目、`网关` 混进标题。
//
// ⚠️ **看不懂的记号不并进标题**(`~3x`、`@下下周`):并进去的话,标题里多出一截乱码,
//    而人以为那个估时/日期已经生效了。它们进 `errs`,预览里标红,提交时**照样丢掉**。
// ⚠️ 只有以这几个符号**开头**的整词才算记号 —— `C++`、`a+b`、`#` 单独一个都是标题。

import { coercePriority } from './tasks'
import { addDays, dayStart, isDateOnlyMs, parseEffort } from './task-capacity'

export interface QuickLine {
  kind: 'blank' | 'ctx' | 'task'
  /** 原文行号(0 起)—— 预览里左边那条状态槽和行对齐用。 */
  line: number
  title: string
  project?: string
  priority?: string
  effortMin?: number
  tags: string[]
  /** 本地时刻 ms:只写日期 = 当天 0 点;写了钟点就是那个钟点(判据 isDateOnlyMs,0:00 不收)。 */
  scheduled?: number
  deadline?: number
  errs: string[]
}

const WD = '日一二三四五六'

/**
 * 日期词 → 本地 0 点 ms;读不懂回 null。
 *
 * - `周X` = **这一周**的周X(周一起算);已经过了的就是下周的那天 —— 周五说「周四」,
 *   指的不可能是昨天。
 * - `下周X` = 下一周(周一起算)的周X,不管今天周几。
 * - `M-D` 没写年:默认今年;比今天早两个月以上就当明年(12 月底写 `1-5`)。
 */
export function parseDateWord(word: string, now: number): number | null {
  const today = dayStart(now)
  const s = word.trim()
  if (s === '今天') return today
  if (s === '明天') return addDays(today, 1)
  if (s === '后天') return addDays(today, 2)
  let m = s.match(/^(下)?周([一二三四五六日天])$/)
  if (m) {
    const w = WD.indexOf(m[2] === '天' ? '日' : (m[2] as string))
    const cur = new Date(today).getDay()
    const monOff = (cur + 6) % 7 // 今天距本周一几天
    const tgtOff = (w + 6) % 7 // 目标距周一几天
    let delta = tgtOff - monOff
    if (m[1]) delta += 7
    else if (delta < 0) delta += 7
    return addDays(today, delta)
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]))
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})$/)
  if (m) {
    const y = new Date(today).getFullYear()
    const d = validDate(y, Number(m[1]), Number(m[2]))
    if (d === null) return null
    return d < addDays(today, -60) ? validDate(y + 1, Number(m[1]), Number(m[2])) : d
  }
  return null
}

/** 单独一个钟点词:`15:00` / `9:30` / `15：00`。 */
const CLOCK_WORD = /^\d{1,2}[:：]\d{2}$/
/** 词尾的钟点;前面那截(可能空)是日期词。懒惰前缀保证 `12-2015:00` 切成 `12-20` + `15:00`。 */
const TRAILING_CLOCK = /^(.*?)(\d{1,2})[:：](\d{2})$/

/** `H`、`MM` → 当天第几分钟;越界或 0:00 回 null(0:00 见文件头)。 */
function clockMin(h: string, m: string): number | null {
  const hh = Number(h)
  const mm = Number(m)
  if (hh > 23 || mm > 59 || (hh === 0 && mm === 0)) return null
  return hh * 60 + mm
}

function atClock(day: number, min: number): number {
  const d = new Date(day)
  d.setHours(Math.floor(min / 60), min % 60, 0, 0)
  return d.getTime()
}

/**
 * `@` / `^` 后面那一截 → 时刻 ms:只有日期 = 当天 0 点,带钟点(`周一15:00`、单写 `15:00` = 今天)
 * 就落在那个钟点。读不懂回 null。
 */
export function parseWhenWord(word: string, now: number): number | null {
  const s = word.trim()
  const m = TRAILING_CLOCK.exec(s)
  if (!m) return parseDateWord(s, now)
  const day = m[1] ? parseDateWord(m[1], now) : dayStart(now)
  const min = clockMin(m[2] as string, m[3] as string)
  return day === null || min === null ? null : atClock(day, min)
}

function validDate(y: number, mo: number, d: number): number | null {
  const dt = new Date(y, mo - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return dt.getTime()
}

/** 括号写法的两对括号:半角 `[]`、中文输入法下敲出来的 `【】`。 */
export const QUICK_WRAP: Readonly<Record<string, string>> = { '[': ']', '【': '】' }

/**
 * 一行切成词。`+[带 空格]` / `#【带 空格】` 整体是一个词;其余按空白切。
 *
 * 括号写法只在**词首**认 —— 后一个分支 `\S+` 会把整段非空白吃掉,下一次匹配必然从空白之后
 * 开始,所以 `a+[b c]`、`[#A]` 走不到第一个分支。
 *
 * 括号里不许再出现同种开括号:`+[AI 写方案 [#A]` 是忘了闭合,不是一个叫「AI 写方案 [#A」
 * 的项目 —— 不拦的话那条 `[#A]` 连同中间的标题一起被吞进项目名。
 */
const WORD = /([+#])(?:\[([^[\]\n]*)\]|【([^【】\n]*)】)|\S+/g

/** `+项目` / `#标签` 的写法:名字带空白就包括号(名字里有 `[` `]` 就换 `【】`),否则裸写。 */
export function quickMark(sigil: '+' | '#', name: string): string {
  if (!/\s/.test(name)) return sigil + name
  return /[[\]]/.test(name) ? `${sigil}【${name}】` : `${sigil}[${name}]`
}

interface Word {
  tok: string
  /** 括号写法:`+` / `#` 和括号里的名字(已 trim,可能是空串)。 */
  sigil?: '+' | '#'
  name?: string
}

function splitWords(s: string): Word[] {
  const out: Word[] = []
  for (const m of s.matchAll(WORD)) {
    const sigil = m[1] as '+' | '#' | undefined
    out.push(sigil ? { tok: m[0], sigil, name: (m[2] ?? m[3] ?? '').trim() } : { tok: m[0] })
  }
  return out
}

/** 整段录入框 → 逐行结果(空行、上下文行也在里面,行号对得上原文)。 */
export function parseQuickAdd(text: string, now: number): QuickLine[] {
  let ctx: string | undefined
  return text.split('\n').map((raw, line): QuickLine => {
    const s = raw.trim()
    if (!s) return { kind: 'blank', line, title: '', tags: [], errs: [] }
    const toks = splitWords(s)
    const only = toks.length === 1 ? toks[0] : undefined
    const ctxName = only?.sigil === '+' ? only.name : only && /^\+[^[【]/.test(only.tok) ? only.tok.slice(1) : ''
    if (ctxName) {
      ctx = ctxName
      return { kind: 'ctx', line, title: '', project: ctx, tags: [], errs: [] }
    }
    const it: QuickLine = { kind: 'task', line, title: '', tags: [], errs: [] }
    if (ctx) it.project = ctx
    const words: string[] = []
    // 上一个词是只有日期的 `@` / `^`:紧跟着的那个 `15:00` 是它的钟点(`@周一 15:00`)。
    let dateOnlyPrev: 'scheduled' | 'deadline' | null = null
    for (const w of toks) {
      const tok = w.tok
      const prev = dateOnlyPrev
      dateOnlyPrev = null
      let m: RegExpMatchArray | null
      if (prev && CLOCK_WORD.test(tok)) {
        const at = it[prev] as number
        const c = TRAILING_CLOCK.exec(tok) as RegExpExecArray
        const min = clockMin(c[2] as string, c[3] as string)
        if (min !== null) it[prev] = atClock(at, min)
        else it.errs.push(tok)
      } else if (w.sigil) {
        if (!w.name) it.errs.push(tok)
        else if (w.sigil === '+') it.project = w.name
        else if (!it.tags.includes(w.name)) it.tags.push(w.name)
      } else if (/^[+#][[【]/.test(tok)) {
        // 括号没闭合:`+[AI` 当项目、`网关` 进标题都是错的,标红丢掉,让人看见去补 `]`。
        it.errs.push(tok)
      } else if ((m = tok.match(/^!([A-Za-z])$/)) || (m = tok.match(/^\[#([A-Za-z])\]$/))) {
        const p = coercePriority(m[1])
        if (p) it.priority = p
        else it.errs.push(tok)
      } else if (tok.length > 1 && tok.startsWith('~')) {
        const e = parseEffort(tok.slice(1))
        if (e !== null) it.effortMin = e
        else it.errs.push(tok)
      } else if (tok.length > 1 && tok.startsWith('+')) it.project = tok.slice(1)
      else if (tok.length > 1 && tok.startsWith('#') && !tok.startsWith('[#')) {
        const g = tok.slice(1)
        if (!it.tags.includes(g)) it.tags.push(g)
      } else if (tok.length > 1 && (tok.startsWith('@') || tok.startsWith('^'))) {
        const field = tok.startsWith('@') ? 'scheduled' : 'deadline'
        const d = parseWhenWord(tok.slice(1), now)
        if (d === null) it.errs.push(tok)
        else {
          it[field] = d
          if (isDateOnlyMs(d)) dateOnlyPrev = field
        }
      } else words.push(tok)
    }
    it.title = words.join(' ')
    return it
  })
}

/** 只要能建的那几行(有标题的 task 行)。 */
export function quickTasks(lines: readonly QuickLine[]): QuickLine[] {
  return lines.filter((l) => l.kind === 'task' && l.title !== '')
}

/**
 * 一行 → 送给 `tasks.addMany` 的草稿。项目写进 `userTags`(不写 `tags`:那是日历镜像,
 * 见 plan §1.3)—— 普通 `#标签` 也一并进 `userTags`,手建的待办没有镜像那一侧。
 *
 * 只写日期的截止落在当天 18:00 而不是 0 点:`^周四` 的意思是"周四下班前",0 点的截止会在周四一早
 * 就标成逾期;写了钟点(`^周四15:00`)就用那个钟点。计划日只写日期就保持 0 点(= 只有日期,见
 * task-capacity 的 isDateOnlyTask);写了钟点就落那个钟点并**钉住**(文件头「钟点」那段)。
 * 只写开始、不写 `scheduledEnd`:写了 end 会被 isBlockTask 认成会议(plan §7.1 第 3 条)。
 */
export function quickLineToDraft(l: QuickLine): Record<string, unknown> {
  const userTags = [...(l.project ? [l.project] : []), ...l.tags.filter((g) => g !== l.project)]
  const d: Record<string, unknown> = { title: l.title }
  if (userTags.length) d['userTags'] = userTags
  if (l.priority) d['priority'] = l.priority
  if (l.effortMin) d['effortMin'] = l.effortMin
  if (l.scheduled !== undefined) {
    d['scheduled'] = new Date(l.scheduled).toISOString()
    if (!isDateOnlyMs(l.scheduled)) d['pinned'] = true
  }
  if (l.deadline !== undefined) {
    const dl = new Date(l.deadline)
    if (isDateOnlyMs(l.deadline)) dl.setHours(18, 0, 0, 0)
    d['deadline'] = dl.toISOString()
  }
  return d
}
