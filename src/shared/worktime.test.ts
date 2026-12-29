// 「工作时间」的边界。这些数字是产品行为的一部分(用户的真实作息),所以**默认档的真值必须
// 有单测钉住** —— 同 main/test-clock.ts 文件头立的那条纪律:一个手滑改成 9:00 的常量,
// 会从代码审查和 e2e 两边同时溜过去。
import { describe, it, expect } from 'vitest'
import {
  LUNCH_END_MIN,
  LUNCH_START_MIN,
  OVERTIME_END_MIN,
  WORK_END_MIN,
  WORK_HOURS_LABEL,
  WORK_START_MIN,
  dayKey,
  formatHhMm,
  isWeekend,
  isWorkHours,
  isWorkday,
  minutesOfDay,
  parseHhMm
} from './worktime'

/** 2026-08-06 是**周四**(工作日);2026-08-08 周六、08-09 周日。 */
const at = (hh: number, mm = 0, day = 6): Date => new Date(2026, 7, day, hh, mm, 0, 0)

describe('作息常量', () => {
  it('钉住默认档的真值', () => {
    expect(WORK_START_MIN).toBe(600) // 10:00
    expect(LUNCH_START_MIN).toBe(750) // 12:30
    expect(LUNCH_END_MIN).toBe(840) // 14:00
    expect(WORK_END_MIN).toBe(1140) // 19:00
    expect(OVERTIME_END_MIN).toBe(1200) // 20:00
  })

  it('WORK_HOURS_LABEL 是那句会被念给用户听的话', () => {
    expect(WORK_HOURS_LABEL).toBe('工作日 10:00–19:00(午休 12:30–14:00不算)')
  })
})

describe('isWorkHours', () => {
  // 上班/下班/午休三对边界,每对都取"差一分钟"的两侧 —— 边界写错时 09:59 与 10:00 会一起错,
  // 只测中间点(比如 11:00)是发现不了的。
  it('上班边界:09:59 不算,10:00 算', () => {
    expect(isWorkHours(at(9, 59))).toBe(false)
    expect(isWorkHours(at(10, 0))).toBe(true)
  })

  it('午休开始:12:29 算,12:30 不算', () => {
    expect(isWorkHours(at(12, 29))).toBe(true)
    expect(isWorkHours(at(12, 30))).toBe(false)
  })

  it('午休结束:13:59 不算,14:00 算', () => {
    expect(isWorkHours(at(13, 59))).toBe(false)
    expect(isWorkHours(at(14, 0))).toBe(true)
  })

  it('下班边界:18:59 算,19:00 不算', () => {
    expect(isWorkHours(at(18, 59))).toBe(true)
    expect(isWorkHours(at(19, 0))).toBe(false)
  })

  // 加班那一小时刻意**不算**工作时间:要把它算进来得用 RuleWindow 的 from/to 显式写
  // (见 shared/worktime.ts 里 isWorkHours 的注释 —— 只留一个定义,不给可选参数)。
  it('19:00–20:00 的加班不算(那要用 from/to 显式写)', () => {
    expect(isWorkHours(at(19, 30))).toBe(false)
  })

  it('凌晨与深夜都不算', () => {
    expect(isWorkHours(at(3, 0))).toBe(false)
    expect(isWorkHours(at(23, 0))).toBe(false)
  })

  it('周末任何时刻都不算', () => {
    expect(isWorkHours(at(11, 0, 8))).toBe(false) // 周六上午
    expect(isWorkHours(at(15, 0, 9))).toBe(false) // 周日下午
  })
})

describe('isWorkday / isWeekend', () => {
  it('周四是工作日,周六周日不是', () => {
    expect(isWorkday(at(11, 0, 6))).toBe(true)
    expect(isWeekend(at(11, 0, 6))).toBe(false)
    expect(isWorkday(at(11, 0, 8))).toBe(false)
    expect(isWeekend(at(11, 0, 8))).toBe(true)
    expect(isWorkday(at(11, 0, 9))).toBe(false)
    expect(isWeekend(at(11, 0, 9))).toBe(true)
  })

  // 节假日刻意不判(理由在文件头:一份会过期的年历会静默给错答案)。这条测的是**刻意的行为**,
  // 不是遗漏 —— 将来谁想加节假日表,会先在这儿看到这个决定。
  it('刻意不判节假日:国庆里的周三照样算工作日', () => {
    expect(isWorkHours(new Date(2026, 9, 7, 11, 0))).toBe(true) // 2026-10-07 周三
  })
})

describe('minutesOfDay', () => {
  it('本地时的当天第几分钟', () => {
    expect(minutesOfDay(at(0, 0))).toBe(0)
    expect(minutesOfDay(at(10, 30))).toBe(630)
    expect(minutesOfDay(at(23, 59))).toBe(1439)
  })
})

describe('parseHhMm', () => {
  it('认得 HH:mm 与 H:mm', () => {
    expect(parseHhMm('10:00')).toBe(600)
    expect(parseHhMm('9:05')).toBe(545)
    expect(parseHhMm('23:59')).toBe(1439)
    expect(parseHhMm(' 18:30 ')).toBe(1110)
  })

  // 「认不出一律回 null,绝不猜」—— 同 when-parse.ts 的纪律。一条把 '25:00' 兜底成 '00:00' 的
  // 规则,会在一个用户完全想不到的时刻响。
  it('格式不对一律回 null', () => {
    expect(parseHhMm('25:00')).toBeNull()
    expect(parseHhMm('10:60')).toBeNull()
    expect(parseHhMm('1000')).toBeNull()
    expect(parseHhMm('十点')).toBeNull()
    expect(parseHhMm('')).toBeNull()
    expect(parseHhMm(600)).toBeNull()
    expect(parseHhMm(undefined)).toBeNull()
  })
})

describe('formatHhMm', () => {
  it('补零并夹到合法区间', () => {
    expect(formatHhMm(0)).toBe('00:00')
    expect(formatHhMm(630)).toBe('10:30')
    expect(formatHhMm(1439)).toBe('23:59')
    expect(formatHhMm(-5)).toBe('00:00')
    expect(formatHhMm(99_999)).toBe('23:59')
  })

  it('与 parseHhMm 往返', () => {
    for (const s of ['00:00', '09:05', '12:30', '19:00', '23:59']) {
      const mins = parseHhMm(s)
      expect(mins, s).not.toBeNull()
      expect(formatHhMm(mins ?? -1)).toBe(s)
    }
  })
})

describe('dayKey', () => {
  it('本地 YYYY-MM-DD,月与日补零', () => {
    expect(dayKey(new Date(2026, 0, 3, 23, 30))).toBe('2026-01-03')
    expect(dayKey(at(11, 0))).toBe('2026-08-06')
  })

  // ⚠️ 与 main/butler-jobs.ts 那个私有 dateKey 必须逐字相同:'at' 型规则的去重键和
  // dailyScan 用的是同一套语义,两处漂了就会出现"当天补跑了两次"这类只在跨天时现形的 bug。
  it('与 butler-jobs 的 dateKey 逐字相同', () => {
    const dateKeyLocal = (now: Date): string =>
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    for (const d of [new Date(2026, 0, 1), new Date(2026, 11, 31, 23, 59), at(11, 0)]) {
      expect(dayKey(d)).toBe(dateKeyLocal(d))
    }
  })
})
