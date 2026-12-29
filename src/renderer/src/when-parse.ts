// 「什么时候」的解析与默认时刻 —— **纯函数**,不 import react/electron,所以能直接单测
// (when-parse.test.ts)。日期算术全部走原生 Date 的**本地**时间:桌面应用按用户的墙上时钟
// 排期,"明天下午三点"指的是他那儿的三点。
//
// 为什么要自己写解析器而不是拿 datetime-local:那个控件要逐段点年月日时分,清空只能逐段删,
// 而日常最常用的操作根本不是"选一个精确时刻",是"明天下午三点""下周一"。
//
// 一条贯穿的纪律:**认不出来一律回 null,绝不猜**。猜错的日期比空着糟得多 —— 空着看得见,
// 猜错的会安静地把事情排到错的一天。

/** 带时刻的两个字段。名字与 OrgTask 上的字段同名,免得两套叫法。 */
export type WhenField = 'scheduled' | 'deadline'

/**
 * 只给日子、没说点钟时,落在哪一刻。**两个字段刻意不同,且都取自主人的作息**:
 *
 *  - `scheduled` 10:30 —— 10 点上班,先开个早会,真正动手就是十点半。
 *  - `deadline` 19:00 —— 下班时间。「这事明天之前做完」对他就是"明天下班前"。
 *
 * ⚠️ 截止**刻意不跟着计划落 10:30**:那样点一下「截止 · 明天」,明天中午就开始报逾期。
 * 19:00 是用户 2026-08-01 拍的板(此前默认 23:59 = "那一天之内",口径更松、绝不误报,
 * 但对他不够贴切,而且清单行显示成 `⚑ 08-02 23:59` 也读着别扭)。**代价照单记下**:
 * 19:00 之后才做完的事会显示成逾期 —— 这是他知情选择的,别当 bug 修回去。
 *
 * ⚠️ 这是**唯一真值**。原型阶段这个数字曾散在四处(解析器 / 快捷键 / 下周一 / 日历首次点选),
 * 改一处漏三处是迟早的事。
 */
export const DEFAULT_TIME: Record<WhenField, readonly [number, number]> = {
  scheduled: [10, 30],
  deadline: [19, 0]
}

export function defaultTimeFor(field: WhenField): readonly [number, number] {
  return DEFAULT_TIME[field]
}

export interface ParsedWhen {
  date: Date
  /** 用户自己说了点钟(而不是吃了上面那个默认)—— 界面据此提示"没说点钟,按 10:30"。 */
  hadTime: boolean
}

const CN_NUM: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10
}

/** 「三」「十一」「二十三」「7」→ 数字;认不出回 null。 */
function cnNum(t: string): number | null {
  if (/^\d+$/.test(t)) return parseInt(t, 10)
  if (t in CN_NUM) return CN_NUM[t] as number
  let m = /^十([一二三四五六七八九])$/.exec(t)
  if (m) return 10 + (CN_NUM[m[1] as string] as number)
  m = /^([二三四五六七八九])十([一二三四五六七八九])?$/.exec(t)
  if (m) return (CN_NUM[m[1] as string] as number) * 10 + (m[2] ? (CN_NUM[m[2]] as number) : 0)
  return null
}

/** 「周X」的 X → getDay() 的 0-6(周日=0)。 */
const WEEKDAY: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 0
}

export function startOfDay(d: Date): Date {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

/**
 * 把一句中文/数字的时间说法解析成具体时刻。
 *
 * 认得:今天/明天/后天/大后天 · 本周X 与 下周X / 下下周X · 周X · N 天后 / N 周后 / N 个月后 ·
 * 8月5日 / 8/5 / 08-05 / 2027-01-03 · 上午下午晚上中午 + X 点(半/N 分) · 15:00 · 以及组合。
 *
 * @param def 只给日子时用的时刻 —— 由调用方按字段传(见 DEFAULT_TIME)。
 */
export function parseWhen(raw: string, base: Date, def: readonly [number, number]): ParsedWhen | null {
  const s = String(raw ?? '').trim().replace(/\s+/g, '')
  if (!s) return null

  let d = startOfDay(base)
  let gotDate = false
  let gotTime = false
  let hh = def[0]
  let mm = def[1]
  let rest = s

  // ① 相对日
  const REL: Array<[string, number]> = [
    ['大后天', 3], ['后天', 2], ['明天', 1], ['明日', 1], ['今天', 0], ['今日', 0]
  ]
  for (const [word, add] of REL) {
    if (rest.startsWith(word)) {
      d.setDate(d.getDate() + add)
      gotDate = true
      rest = rest.slice(word.length)
      break
    }
  }

  // ② N 天/周/月后
  if (!gotDate) {
    const m = /^(\d+|[一二两三四五六七八九十]+)(天|日|周|星期|个?月)(后|之后|以后)/.exec(rest)
    if (m) {
      const n = cnNum(m[1] as string)
      if (n !== null) {
        const unit = m[2] as string
        if (unit === '天' || unit === '日') d.setDate(d.getDate() + n)
        else if (unit === '周' || unit === '星期') d.setDate(d.getDate() + n * 7)
        else d.setMonth(d.getMonth() + n)
        gotDate = true
        rest = rest.slice(m[0].length)
      }
    }
  }

  // ③ 本周X / 下周X / 下下周X / 周X
  //
  // ⚠️「下周一」**不是**"最近的那个周一再加七天" —— 中文里一周从**周一**起算,今天周六时
  // 本周还没过完,下周一就是三天后那个。原型第一版按"最近的+7"算,整整差了一周(而快捷键那颗
  // 「下周一」是对的 → 同一句话两个答案)。带前缀时一律从**本周一**起算。
  if (!gotDate) {
    const m = /^(下下|下|这|本)?(?:周|星期|礼拜)([一二三四五六日天1-7])/.exec(rest)
    if (m) {
      const target = WEEKDAY[m[2] as string] as number
      if (m[1]) {
        const idx = target === 0 ? 6 : target - 1 // 周一=0 … 周日=6
        const weeks = m[1] === '下' ? 1 : m[1] === '下下' ? 2 : 0
        const monday = new Date(d)
        monday.setDate(d.getDate() - ((d.getDay() + 6) % 7))
        d = new Date(monday)
        d.setDate(monday.getDate() + weeks * 7 + idx)
      } else {
        // 不带前缀的「周五」= 从今天往后最近的那个(今天就是周五时指今天)
        d.setDate(d.getDate() + ((target - d.getDay() + 7) % 7))
      }
      gotDate = true
      rest = rest.slice(m[0].length)
    }
  }

  // ④ 绝对日期
  if (!gotDate) {
    const m = /^(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})日?/.exec(rest)
    if (m) {
      if (m[1]) d.setFullYear(parseInt(m[1], 10))
      d.setMonth(parseInt(m[2] as string, 10) - 1)
      d.setDate(parseInt(m[3] as string, 10))
      // 没写年份且已经过去 → 明年(十二月说「1月2日」多半是明年)
      if (!m[1] && d < startOfDay(base)) d.setFullYear(d.getFullYear() + 1)
      gotDate = true
      rest = rest.slice(m[0].length)
    }
  }

  // ⑤ 时刻
  rest = rest.replace(/^[的,，]/, '')
  let ampm = ''
  const mA = /^(上午|早上|早晨|中午|下午|傍晚|晚上|夜里)?/.exec(rest)
  if (mA?.[0]) {
    ampm = mA[0]
    rest = rest.slice(mA[0].length)
  }
  const mT = /^(\d{1,2}|[一二两三四五六七八九十]+)(?::|：|点|时)(\d{1,2}|半|正)?分?/.exec(rest)
  if (mT) {
    const h = cnNum(mT[1] as string)
    if (h !== null && h >= 0 && h <= 24) {
      // ⚠️ 说了点钟 ⇒ 分钟从 0 起,**不能**继承默认时刻的分钟位。漏了这一句,截止的默认
      // 23:59 会让「明天下午3点」变成 15:59(原型阶段单测抓到的)。
      hh = h
      mm = 0
      gotTime = true
      if (mT[2] === '半') mm = 30
      else if (mT[2] && mT[2] !== '正') {
        const mi = cnNum(mT[2])
        if (mi !== null && mi < 60) mm = mi
      }
      rest = rest.slice(mT[0].length)
    }
  } else if (ampm === '中午') {
    hh = 12
    mm = 0
    gotTime = true
  }

  if (gotTime) {
    if ((ampm === '下午' || ampm === '傍晚' || ampm === '晚上' || ampm === '夜里') && hh < 12) hh += 12
    if ((ampm === '上午' || ampm === '早上' || ampm === '早晨') && hh === 12) hh = 0
    // 不带上午下午、又是个小数字 —— 按办公时间理解(「3点」= 15:00)。刻意的:上班族说「3点」
    // 几乎不会是凌晨三点。8 点以上不动(「8点」保持早上八点,晚上会说「晚上8点」)。
    if (!ampm && hh >= 1 && hh <= 7) hh += 12
  }

  if (!gotDate && !gotTime) return null
  // 有没吃掉的残余 = 没完全看懂。宁可回 null 让用户换个写法,也不能把「明天早上再说吧」
  // 解析成「明天」——那等于替他把话说完了。
  if (rest.length > 0) return null

  // 只给了点钟没给日子 → 今天;若今天这个点已经过了 → 明天
  if (!gotDate && gotTime) {
    d = startOfDay(base)
    const probe = new Date(d)
    probe.setHours(hh, mm, 0, 0)
    if (probe < base) d.setDate(d.getDate() + 1)
  }
  d.setHours(hh, mm, 0, 0)
  return { date: d, hadTime: gotTime }
}

/**
 * 只认时刻(给日历里那个「几点」输入框)。
 *
 * 先试严格 `HH:MM` —— 敲 `04:00` 就是凌晨四点,**不做**上面那条"1-7 点按下午理解"的推断:
 * 那条推断是给「明天3点」这种口语的,而在一个专门填时刻的框里,用户写的是几点就是几点。
 * 严格式不匹配时才落回中文解析(「下午4点半」)。
 */
export function parseClock(raw: string): [number, number] | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  const m = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(s)
  if (m) {
    const h = parseInt(m[1] as string, 10)
    const mi = parseInt(m[2] as string, 10)
    return h < 24 && mi < 60 ? [h, mi] : null
  }
  const r = parseWhen(s, new Date(), DEFAULT_TIME.scheduled)
  return r?.hadTime ? [r.date.getHours(), r.date.getMinutes()] : null
}

export type QuickKind = 'today' | 'tomorrow' | 'nextMonday' | 'nextWeek'

/** 快捷日期。时刻取该字段的默认(见 DEFAULT_TIME)。 */
export function quickWhen(kind: QuickKind, field: WhenField, base: Date = new Date()): Date {
  const d = startOfDay(base)
  if (kind === 'tomorrow') d.setDate(d.getDate() + 1)
  else if (kind === 'nextWeek') d.setDate(d.getDate() + 7)
  else if (kind === 'nextMonday') {
    // 下一个周一;今天就是周一时指下周那个
    const add = (1 - d.getDay() + 7) % 7
    d.setDate(d.getDate() + (add === 0 ? 7 : add))
  }
  const [h, m] = defaultTimeFor(field)
  d.setHours(h, m, 0, 0)
  return d
}

const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 「今天」「明天」「周三」「还有 12 天」—— 给解析回显用,让人一眼确认没排错日子。 */
export function humanWhen(d: Date, now: Date = new Date()): string {
  const days = Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / 86_400_000)
  if (days === 0) return '今天'
  if (days === 1) return '明天'
  if (days === 2) return '后天'
  if (days === -1) return '昨天'
  if (days > 2 && days < 7) return WEEKDAY_CN[d.getDay()] as string
  if (days < 0) return `${-days} 天前`
  return `还有 ${days} 天`
}

/** `HH:MM`。 */
export function clockText(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}
