// 「什么时候」解析器的单测。
//
// 这一组不是补写的:原型阶段它当场抓出**两个真 bug** —— ①「下周一」按"最近的周一 +7"算,
// 整整差了一周(而快捷键那颗是对的 → 同一句话两个答案);②把默认时刻参数化之后,截止的
// 23:59 渗进了"说了点钟但没说分钟"的路径,「明天下午3点」变成 15:59。两条都留了回归用例。
//
// 基准固定在 2026-08-01(周六)—— 相对日期的测试必须钉死"今天是星期几",否则跑在周三就绿、
// 跑在周日就红。

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_TIME,
  clockText,
  defaultTimeFor,
  humanWhen,
  parseClock,
  parseWhen,
  quickWhen,
  startOfDay
} from './when-parse'

/** 2026-08-01 10:00 本地时间,周六。用本地构造(不是 ISO Z),测试才和解析器同一个时区。 */
const BASE = new Date(2026, 7, 1, 10, 0, 0, 0)
const PLAN = DEFAULT_TIME.scheduled
const DUE = DEFAULT_TIME.deadline

/** "08-02 15:00 周日" —— 一次断言日期+时刻+星期,错在哪一维都看得出来。 */
function show(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 周${'日一二三四五六'[d.getDay()]}`
}
function plan(s: string): string {
  const r = parseWhen(s, BASE, PLAN)
  return r ? show(r.date) : 'null'
}
function due(s: string): string {
  const r = parseWhen(s, BASE, DUE)
  return r ? show(r.date) : 'null'
}

describe('parseWhen · 相对日', () => {
  it('今天/明天/后天/大后天', () => {
    expect(plan('今天')).toBe('08-01 10:30 周六')
    expect(plan('明天')).toBe('08-02 10:30 周日')
    expect(plan('后天')).toBe('08-03 10:30 周一')
    expect(plan('大后天')).toBe('08-04 10:30 周二')
  })

  it('N 天/周/月后,中文数字也认', () => {
    expect(plan('3天后')).toBe('08-04 10:30 周二')
    expect(plan('三天后')).toBe('08-04 10:30 周二')
    expect(plan('2周后')).toBe('08-15 10:30 周六')
    expect(plan('1个月后')).toBe('09-01 10:30 周二')
  })
})

describe('parseWhen · 星期', () => {
  // ⚠️ 回归:基准是**周六**,本周(7/27-8/2)还没过完 → 下周一 = 8/3,不是 8/10。
  it('「下周X」从本周一起算,不是"最近的那个再加七天"', () => {
    expect(plan('下周一')).toBe('08-03 10:30 周一')
    expect(plan('下周三')).toBe('08-05 10:30 周三')
    expect(plan('下周日')).toBe('08-09 10:30 周日')
  })

  it('「下下周X」再往后一周', () => {
    expect(plan('下下周二')).toBe('08-11 10:30 周二')
  })

  it('「本周X」指本周那一天(可能已经过去 —— 用户明说了本周,不替他改成下周)', () => {
    expect(plan('本周日')).toBe('08-02 10:30 周日')
    expect(plan('本周三')).toBe('07-29 10:30 周三')
  })

  it('不带前缀的「周X」= 往后最近的那个;今天就是周X 时指今天', () => {
    expect(plan('周五')).toBe('08-07 10:30 周五')
    expect(plan('周六')).toBe('08-01 10:30 周六')
    expect(plan('星期一')).toBe('08-03 10:30 周一')
    expect(plan('礼拜三')).toBe('08-05 10:30 周三')
  })
})

describe('parseWhen · 绝对日期', () => {
  it('三种写法', () => {
    expect(plan('8月5日')).toBe('08-05 10:30 周三')
    expect(plan('8/5')).toBe('08-05 10:30 周三')
    expect(plan('08-05')).toBe('08-05 10:30 周三')
  })

  it('带年份的按年份走', () => {
    const r = parseWhen('2027-01-03', BASE, PLAN)
    expect(r?.date.getFullYear()).toBe(2027)
  })

  it('没写年份且已过去 → 明年', () => {
    const r = parseWhen('1月2日', BASE, PLAN)
    expect(r?.date.getFullYear()).toBe(2027)
    expect(show(r!.date)).toBe('01-02 10:30 周六')
  })
})

describe('parseWhen · 时刻', () => {
  it('上午下午晚上 + 点/半/分', () => {
    expect(plan('明天下午3点')).toBe('08-02 15:00 周日')
    expect(plan('明天下午三点')).toBe('08-02 15:00 周日')
    expect(plan('下午3点半')).toBe('08-01 15:30 周六')
    expect(plan('晚上8点')).toBe('08-01 20:00 周六')
    expect(plan('中午')).toBe('08-01 12:00 周六')
    expect(plan('8月5日10点30分')).toBe('08-05 10:30 周三')
  })

  it('不带上午下午的 1-7 点按办公时间理解,8 点以上不动', () => {
    expect(plan('明天3点')).toBe('08-02 15:00 周日')
    expect(plan('明天8点')).toBe('08-02 08:00 周日')
  })

  it('冒号写法', () => {
    expect(plan('今天15:00')).toBe('08-01 15:00 周六')
    expect(plan('周五18:00')).toBe('08-07 18:00 周五')
    expect(plan('周五 18:00')).toBe('08-07 18:00 周五')
  })

  it('只给点钟不给日子 → 今天;今天已过 → 明天', () => {
    expect(plan('21:30')).toBe('08-01 21:30 周六') // 基准 10:00,晚上还没到
    expect(plan('9:00')).toBe('08-02 09:00 周日') // 已经过了 → 明天
  })

  it('hadTime 如实报告用户有没有说点钟', () => {
    expect(parseWhen('明天', BASE, PLAN)?.hadTime).toBe(false)
    expect(parseWhen('明天下午3点', BASE, PLAN)?.hadTime).toBe(true)
  })
})

describe('parseWhen · 默认时刻按字段区分', () => {
  it('计划落 10:30,截止落 19:00(下班时间)', () => {
    expect(plan('明天')).toBe('08-02 10:30 周日')
    expect(due('明天')).toBe('08-02 19:00 周日')
    expect(due('下周一')).toBe('08-03 19:00 周一')
  })

  // ⚠️ 回归:把默认时刻参数化时,`mm` 初始化成了 def[1],于是"说了点钟但没说分钟"会把
  // 默认的分钟位继承过去 —— 截止默认还是 23:59 时,「明天下午3点」曾变成 15:59。
  it('说了点钟就不许继承默认的分钟位', () => {
    expect(due('明天下午3点')).toBe('08-02 15:00 周日')
    expect(due('今天18点')).toBe('08-01 18:00 周六')
    expect(plan('明天9点')).toBe('08-02 09:00 周日') // 计划的 :30 也不能渗进来
  })
})

describe('parseWhen · 认不出来就回 null(绝不猜)', () => {
  it.each(['随便', '下个季度', 'asdf', '8月', '', '   ', '下周'])('%s', (s) => {
    expect(parseWhen(s, BASE, PLAN)).toBeNull()
  })

  // 有没吃掉的残余 = 没完全看懂。把「明天早上再说吧」解析成「明天」等于替他把话说完了。
  it('有没解析掉的尾巴时整句作废', () => {
    expect(parseWhen('明天早上再说吧', BASE, PLAN)).toBeNull()
    expect(parseWhen('下周一之前搞定', BASE, PLAN)).toBeNull()
  })
})

describe('parseClock', () => {
  it('严格 HH:MM 不做下午推断 —— 填时刻的框里写几点就是几点', () => {
    expect(parseClock('16:37')).toEqual([16, 37])
    expect(parseClock('04:00')).toEqual([4, 0])
    expect(parseClock('4:00')).toEqual([4, 0])
    expect(parseClock('9:5')).toEqual([9, 5])
  })

  it('落回中文', () => {
    expect(parseClock('下午4点半')).toEqual([16, 30])
    expect(parseClock('晚上八点')).toEqual([20, 0])
    expect(parseClock('16点37')).toEqual([16, 37])
  })

  it('越界/认不出 → null', () => {
    expect(parseClock('25:00')).toBeNull()
    expect(parseClock('10:70')).toBeNull()
    expect(parseClock('abc')).toBeNull()
    expect(parseClock('')).toBeNull()
    expect(parseClock('明天')).toBeNull() // 只给日子,没有时刻
  })
})

describe('quickWhen', () => {
  it('今天/明天/一周后 —— 时刻取该字段的默认', () => {
    expect(show(quickWhen('today', 'scheduled', BASE))).toBe('08-01 10:30 周六')
    expect(show(quickWhen('tomorrow', 'scheduled', BASE))).toBe('08-02 10:30 周日')
    expect(show(quickWhen('nextWeek', 'scheduled', BASE))).toBe('08-08 10:30 周六')
    expect(show(quickWhen('today', 'deadline', BASE))).toBe('08-01 19:00 周六')
  })

  // 与解析器必须给同一个答案 —— 原型阶段这两条路曾差了一周。
  it('「下周一」与解析器一致', () => {
    expect(show(quickWhen('nextMonday', 'scheduled', BASE))).toBe(plan('下周一'))
  })

  it('今天就是周一时,「下周一」指下周那个', () => {
    const monday = new Date(2026, 7, 3, 10, 0, 0, 0)
    expect(show(quickWhen('nextMonday', 'scheduled', monday))).toBe('08-10 10:30 周一')
  })
})

describe('humanWhen', () => {
  it.each([
    [new Date(2026, 7, 1), '今天'],
    [new Date(2026, 7, 2), '明天'],
    [new Date(2026, 7, 3), '后天'],
    [new Date(2026, 6, 31), '昨天'],
    [new Date(2026, 7, 5), '周三'],
    [new Date(2026, 7, 20), '还有 19 天'],
    [new Date(2026, 6, 20), '12 天前']
  ])('%s → %s', (d, want) => {
    expect(humanWhen(d as Date, BASE)).toBe(want)
  })
})

describe('小工具', () => {
  it('defaultTimeFor', () => {
    expect(defaultTimeFor('scheduled')).toEqual([10, 30])
    expect(defaultTimeFor('deadline')).toEqual([19, 0])
  })

  it('clockText 补零', () => {
    expect(clockText(new Date(2026, 7, 1, 9, 5))).toBe('09:05')
  })

  it('startOfDay 不改原对象', () => {
    const d = new Date(2026, 7, 1, 15, 30)
    expect(clockText(startOfDay(d))).toBe('00:00')
    expect(clockText(d)).toBe('15:30')
  })
})
