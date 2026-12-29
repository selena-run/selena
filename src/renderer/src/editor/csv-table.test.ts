// csv 表格视图的纯函数。DOM 那半(虚拟滚动、点表头)见 csv-view.test.tsx。
import { describe, expect, it } from 'vitest'
import {
  cellNumber,
  COL_MAX_CH,
  COL_MIN_CH,
  columnWidthsCh,
  delimiterName,
  isNumericColumn,
  nextSort,
  parseCsv,
  sortedOrder,
  textWidthCh
} from './csv-table'
import { isCsvPath } from '../../../shared/file-kind'

describe('isCsvPath', () => {
  it('csv / tsv 认,大小写不敏感;别的不认', () => {
    expect(isCsvPath('a/b.csv')).toBe(true)
    expect(isCsvPath('B.TSV')).toBe(true)
    expect(isCsvPath('a.csv.bak')).toBe(false)
    expect(isCsvPath('csv')).toBe(false)
  })
})

describe('parseCsv', () => {
  it('引号里的逗号、换行、"" 转义都不错列', () => {
    const t = parseCsv('名字,地址\n张三,"北京, 朝阳\n二单元"\n李四,"说 ""好"""\n', 'a.csv')
    expect(t.header).toEqual(['名字', '地址'])
    expect(t.rows).toEqual([
      ['张三', '北京, 朝阳\n二单元'],
      ['李四', '说 "好"']
    ])
    expect(t.cols).toBe(2)
    expect(t.quoteErrors).toBe(0)
    expect(t.raggedRows).toBe(0)
  })

  it('剥 BOM —— 不剥的话第一格表头前粘着一个看不见的 U+FEFF', () => {
    const t = parseCsv('﻿id,v\n1,2', 'a.csv')
    expect(t.header[0]).toBe('id')
  })

  it('.csv 猜分隔符(分号);.tsv 写死 Tab,即使每行都带逗号', () => {
    expect(parseCsv('a;b\n1;2\n3;4', 'x.csv').delimiter).toBe(';')
    const tsv = parseCsv('说明\t值\na, b\t1\nc, d\t2', 'x.tsv')
    expect(tsv.delimiter).toBe('\t')
    expect(tsv.rows[0]).toEqual(['a, b', '1'])
  })

  it('`,,,` 这种全空字段的行是真实的一行,不能被当空行吞掉;真正的空行才跳', () => {
    const t = parseCsv('a,b\n1,2\n,\n\n3,4\n', 'a.csv')
    expect(t.rows).toEqual([['1', '2'], ['', ''], ['3', '4']])
  })

  it('字段数参差:cols 取最宽那行,短行不补齐,计入 raggedRows', () => {
    const t = parseCsv('a,b\n1\n1,2,3\n1,2', 'a.csv')
    expect(t.cols).toBe(3)
    expect(t.rows[0]).toEqual(['1'])
    expect(t.raggedRows).toBe(2)
  })

  it('引号没闭合:报条数和第一处所在的数据行', () => {
    const t = parseCsv('a,b\n1,2\n3,"oops\n5,6', 'a.csv')
    expect(t.quoteErrors).toBeGreaterThan(0)
    expect(t.firstQuoteErrorRow).toBe(1)
  })

  it('数 U+FFFD(GBK 被当 UTF-8 解的痕迹);干净的文件是 0', () => {
    expect(parseCsv('a,b\n��,1', 'a.csv').replacementChars).toBe(2)
    expect(parseCsv('a,b\n中文,1', 'a.csv').replacementChars).toBe(0)
  })

  it('空文件:没有表头、没有行,不抛', () => {
    const t = parseCsv('', 'a.csv')
    expect(t.header).toEqual([])
    expect(t.rows).toEqual([])
    expect(t.cols).toBe(0)
  })
})

describe('delimiterName', () => {
  it('常见四种给中文名,其余原样带引号', () => {
    expect(delimiterName(',')).toBe('逗号')
    expect(delimiterName('\t')).toBe('Tab')
    expect(delimiterName('^')).toBe('"^"')
  })
})

describe('nextSort', () => {
  it('同一列:无 → 升 → 降 → 无;换一列从升序开始', () => {
    const a = nextSort(null, 2)
    expect(a).toEqual({ col: 2, dir: 'asc' })
    const b = nextSort(a, 2)
    expect(b).toEqual({ col: 2, dir: 'desc' })
    expect(nextSort(b, 2)).toBeNull()
    expect(nextSort(b, 0)).toEqual({ col: 0, dir: 'asc' })
  })
})

describe('cellNumber / isNumericColumn', () => {
  it('认整数、小数、负数、科学计数、千分位、百分号;不认货币和单位', () => {
    expect(cellNumber(' 42 ')).toBe(42)
    expect(cellNumber('-3.5')).toBe(-3.5)
    expect(cellNumber('.5')).toBe(0.5)
    expect(cellNumber('1e3')).toBe(1000)
    expect(cellNumber('1,234,567.8')).toBe(1234567.8)
    expect(cellNumber('12.5%')).toBe(12.5)
    expect(cellNumber('¥12')).toBeNaN()
    expect(cellNumber('3kg')).toBeNaN()
    expect(cellNumber('1,23')).toBeNaN()
    expect(cellNumber('')).toBeNaN()
    expect(cellNumber('.')).toBeNaN()
    expect(cellNumber('%')).toBeNaN()
  })

  it('空格子不算反例;全空的列不算数字列;混一个 N/A 就退回文字', () => {
    expect(isNumericColumn([['1'], [''], ['2']], 0)).toBe(true)
    expect(isNumericColumn([[''], ['']], 0)).toBe(false)
    expect(isNumericColumn([['1'], ['N/A']], 0)).toBe(false)
    // 短行(这一列根本不存在)也当空
    expect(isNumericColumn([['1', '5'], ['2']], 1)).toBe(true)
  })
})

describe('sortedOrder', () => {
  const pick = (rows: string[][], order: number[], col: number): string[] => order.map((i) => rows[i][col] ?? '')

  it('没有排序键 = 原顺序', () => {
    expect(sortedOrder([['b'], ['a']], null)).toEqual([0, 1])
  })

  it('数字列按数值,不是按字典序(10 不排在 9 前面)', () => {
    const rows = [['10'], ['9'], ['-1'], ['2.5']]
    expect(pick(rows, sortedOrder(rows, { col: 0, dir: 'asc' }), 0)).toEqual(['-1', '2.5', '9', '10'])
    expect(pick(rows, sortedOrder(rows, { col: 0, dir: 'desc' }), 0)).toEqual(['10', '9', '2.5', '-1'])
  })

  it('★ 空格子升降序都沉底 —— 降序把空的翻上来,稀疏列一点降序就是一屏空白', () => {
    const rows = [['3'], [''], ['1'], ['  '], ['2']]
    const asc = sortedOrder(rows, { col: 0, dir: 'asc' })
    const desc = sortedOrder(rows, { col: 0, dir: 'desc' })
    expect(pick(rows, asc, 0)).toEqual(['1', '2', '3', '', '  '])
    expect(pick(rows, desc, 0)).toEqual(['3', '2', '1', '', '  '])
    // 文字列同理
    const t = [['b'], [''], ['a']]
    expect(pick(t, sortedOrder(t, { col: 0, dir: 'desc' }), 0)).toEqual(['b', 'a', ''])
  })

  it('文字列:自然序(第2页 < 第10页);相等的保持文件原先后', () => {
    const rows = [['第10页', 'x'], ['第2页', 'y'], ['第2页', 'z']]
    const o = sortedOrder(rows, { col: 0, dir: 'asc' })
    expect(o).toEqual([1, 2, 0])
    // 降序时相等的那两行仍然按原下标升序
    expect(sortedOrder(rows, { col: 0, dir: 'desc' })).toEqual([0, 1, 2])
  })

  it('短行在被排的那一列上按空处理', () => {
    const rows = [['a', '2'], ['b'], ['c', '1']]
    expect(sortedOrder(rows, { col: 1, dir: 'asc' })).toEqual([2, 0, 1])
  })
})

describe('列宽', () => {
  it('汉字按 2 个 ch 算;只看第一行', () => {
    expect(textWidthCh('ab')).toBe(2)
    expect(textWidthCh('中文')).toBe(4)
    expect(textWidthCh('ab\ncdefgh')).toBe(2)
  })

  it('表头多留 2 个给排序箭头;夹在上下限之间', () => {
    const w = columnWidthsCh({
      header: ['标题', 'x', 'long'],
      rows: [['a', '1', 'y'.repeat(200)]],
      cols: 4
    })
    expect(w[0]).toBe(6) // 「标题」4 + 2
    expect(w[1]).toBe(COL_MIN_CH)
    expect(w[2]).toBe(COL_MAX_CH)
    expect(w[3]).toBe(COL_MIN_CH) // 表头缺的那一列
  })
})
