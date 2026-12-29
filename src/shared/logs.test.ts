import { describe, it, expect } from 'vitest'
import {
  UNCAT,
  MAX_TEXT,
  catGroup,
  catName,
  coerceEntry,
  collapseRuns,
  countByCat,
  countByLevel,
  formatArgs,
  fullCat,
  matchLog,
  parsePrefix,
  type LogEntry
} from './logs'

const mk = (p: Partial<LogEntry>): LogEntry => ({ seq: 1, ts: 0, level: 'info', cat: 'butler', text: '', ...p })

describe('parsePrefix', () => {
  it('认得一级和二级前缀,并把前缀从正文里摘掉', () => {
    expect(parsePrefix('[remote] 已启动: https://x')).toEqual({ cat: 'remote', text: '已启动: https://x' })
    expect(parsePrefix('[butler:scan] judge took 3.2s')).toEqual({ cat: 'butler', sub: 'scan', text: 'judge took 3.2s' })
  })

  // 仓里真实出现过的几种前缀,一条都不能认错(它们决定了界面上分到哪一类)。
  it('认得仓里现有的全部前缀', () => {
    for (const [raw, cat, sub] of [
      ['[sdk:stderr] x', 'sdk', 'stderr'],
      ['[alarm:judge] x', 'alarm', 'judge'],
      ['[attention:reply-judge] x', 'attention', 'reply-judge'],
      ['[calendar:clock] x', 'calendar', 'clock'],
      ['[lark:auth] x', 'lark', 'auth'],
      ['[main] startup failed', 'main', undefined]
    ] as const) {
      const p = parsePrefix(raw)
      expect([p.cat, p.sub]).toEqual([cat, sub])
    }
  })

  // 这条是判据收窄的理由:正文里带方括号的东西一抓一大把,放宽一点点就全被当成类别。
  it('不把正文里的方括号当类别', () => {
    for (const s of ['[2026-08-09] 开始', '[ERROR] boom', '[上一条重复了 3 次]', '[]空的', '[a b] x']) {
      expect(parsePrefix(s).cat).toBe(UNCAT)
    }
  })

  it('认不出前缀时正文原样保留', () => {
    expect(parsePrefix('  裸的一句话')).toEqual({ cat: UNCAT, text: '裸的一句话' })
  })
})

describe('类别表', () => {
  it('登记过的给中文名与分组', () => {
    expect(catName('butler')).toBe('助理')
    expect(catGroup('butler')).toBe('助理')
  })

  // 这条守的是 LOG_CATS 那句「是装饰不是白名单」:没登记的类别必须照样能显示。
  it('没登记的类别用原名、归到「其他」,而不是消失', () => {
    expect(catName('brandnew')).toBe('brandnew')
    expect(catGroup('brandnew')).toBe('其他')
  })

  it('fullCat 拼二级', () => {
    expect(fullCat({ cat: 'butler', sub: 'scan' })).toBe('butler:scan')
    expect(fullCat({ cat: 'main' })).toBe('main')
  })
})

describe('matchLog', () => {
  const e = mk({ level: 'warn', cat: 'lark', sub: 'auth', text: 'requesting 12 scope(s)' })

  it('空筛选全放行', () => {
    expect(matchLog(e, {})).toBe(true)
    expect(matchLog(e, { levels: [], cats: [], q: '  ' })).toBe(true)
  })

  it('按级别和顶层类别筛', () => {
    expect(matchLog(e, { levels: ['warn'] })).toBe(true)
    expect(matchLog(e, { levels: ['error'] })).toBe(false)
    expect(matchLog(e, { cats: ['lark'] })).toBe(true)
    expect(matchLog(e, { cats: ['butler'] })).toBe(false)
  })

  it('关键词大小写不敏感,且能命中类别名', () => {
    expect(matchLog(e, { q: 'SCOPE' })).toBe(true)
    // 这一行正文里一个中文都没有 —— 搜「飞书」还能命中,靠的是类别的中文名也参与匹配。
    expect(matchLog(e, { q: '飞书' })).toBe(true)
    expect(matchLog(e, { q: 'lark:auth' })).toBe(true)
    expect(matchLog(e, { q: '没有这个词' })).toBe(false)
  })

  it('多条件是「与」不是「或」', () => {
    expect(matchLog(e, { levels: ['warn'], cats: ['butler'] })).toBe(false)
  })
})

describe('collapseRuns', () => {
  const at = (seq: number, text: string, cat = 'ui', level: LogEntry['level'] = 'error'): LogEntry =>
    mk({ seq, ts: seq * 1000, text, cat, level })

  it('相邻的同一句折成一条,并记住次数与最后一次的时刻', () => {
    const runs = collapseRuns([at(1, 'dup key'), at(2, 'dup key'), at(3, 'dup key')])
    expect(runs).toHaveLength(1)
    expect([runs[0].count, runs[0].entry.ts, runs[0].lastTs]).toEqual([3, 1000, 3000])
  })

  // 只折相邻的 —— 中间隔了别的事就是两段不同的事实(同 audit 那条「批准两次就是两个事实」)。
  it('中间隔了别的就分成两段,不做全局去重', () => {
    const runs = collapseRuns([at(1, 'A'), at(2, 'A'), at(3, 'B'), at(4, 'A')])
    expect(runs.map((r) => [r.entry.text, r.count])).toEqual([
      ['A', 2],
      ['B', 1],
      ['A', 1]
    ])
  })

  it('正文一样但级别或类别不同就不折 —— 那是两件事', () => {
    expect(collapseRuns([at(1, 'x', 'ui', 'error'), at(2, 'x', 'ui', 'warn')])).toHaveLength(2)
    expect(collapseRuns([at(1, 'x', 'ui'), at(2, 'x', 'main')])).toHaveLength(2)
  })

  it('二级类别不同也不折(sdk:caps 与 sdk:usage 是两回事)', () => {
    const a = mk({ seq: 1, cat: 'sdk', sub: 'caps', text: 'failed' })
    const b = mk({ seq: 2, cat: 'sdk', sub: 'usage', text: 'failed' })
    expect(collapseRuns([a, b])).toHaveLength(2)
  })

  it('空输入回空,没重复时原样一条一项', () => {
    expect(collapseRuns([])).toEqual([])
    expect(collapseRuns([at(1, 'A'), at(2, 'B')]).map((r) => r.count)).toEqual([1, 1])
  })
})

describe('计数', () => {
  const list = [mk({ cat: 'butler', level: 'info' }), mk({ cat: 'butler', level: 'error' }), mk({ cat: 'lark', level: 'info' })]
  it('按类别', () => expect(countByCat(list)).toEqual({ butler: 2, lark: 1 }))
  it('按级别(没有的档也要是 0,否则界面上那个按钮会缺)', () =>
    expect(countByLevel(list)).toEqual({ error: 1, warn: 0, info: 2, debug: 0 }))
})

describe('coerceEntry', () => {
  it('认得完好的一条', () => {
    expect(coerceEntry({ seq: 7, ts: 123, level: 'warn', cat: 'lark', sub: 'auth', text: 'x' })).toEqual({
      seq: 7,
      ts: 123,
      level: 'warn',
      cat: 'lark',
      sub: 'auth',
      text: 'x'
    })
  })

  // 缺字段一律整行扔掉 —— 补默认值等于编造事实(同 butler-log 的 coerceLines)。
  it('缺字段/字段类型不对的整行扔掉', () => {
    for (const bad of [
      null,
      'not an object',
      { ts: 1, level: 'warn', cat: 'a', text: '' }, // 没 seq
      { seq: 1, level: 'warn', cat: 'a', text: '' }, // 没 ts
      { seq: 1, ts: 1, level: 'fatal', cat: 'a', text: '' }, // 级别不认识
      { seq: 1, ts: 1, level: 'warn', cat: '', text: '' }, // 空类别
      { seq: 1, ts: 1, level: 'warn', cat: 'a' } // 没正文
    ]) {
      expect(coerceEntry(bad)).toBeNull()
    }
  })

  it('空正文是合法的(有些行只有前缀)', () => {
    expect(coerceEntry({ seq: 1, ts: 1, level: 'info', cat: 'a', text: '' })?.text).toBe('')
  })
})

describe('formatArgs', () => {
  it('字符串原样、多参用空格连', () => {
    expect(formatArgs(['[tasks]', 'kept', 42])).toBe('[tasks] kept 42')
  })

  // 栈必须留:它正是终端里唯一有用的那一部分。
  it('Error 带栈', () => {
    const err = new Error('boom')
    expect(formatArgs([err])).toContain('boom')
    expect(formatArgs([err]).split('\n').length).toBeGreaterThan(1)
  })

  it('对象走 JSON', () => {
    expect(formatArgs([{ a: 1 }])).toBe('{"a":1}')
  })

  // 序列化不了也不许丢这一条 —— 静默的空是本仓栽过四次的那类失效。
  it('循环引用不抛,退到 String()', () => {
    const cyc: Record<string, unknown> = {}
    cyc['self'] = cyc
    expect(() => formatArgs([cyc])).not.toThrow()
    expect(formatArgs([cyc])).toBe('[object Object]')
  })

  it('null/undefined 有形状', () => {
    expect(formatArgs([null, undefined])).toBe('null undefined')
  })

  it('超长截断,并把「被截断了」说出来', () => {
    const out = formatArgs(['x'.repeat(MAX_TEXT + 500)])
    expect(out.length).toBeLessThan(MAX_TEXT + 60)
    expect(out).toContain('被截断')
  })
})
