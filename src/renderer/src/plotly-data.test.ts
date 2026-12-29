import { describe, expect, it } from 'vitest'
import { MAX_GRID, inlineSources, parseDataFile, parseDelimited, sourcesOf, tableFromJson, type Table } from './plotly-data'

const ok = (r: Table | { err: string }): Table => {
  if ('err' in r) throw new Error(r.err)
  return r
}
const col = (t: Table, k: string): unknown[] | undefined => t.cols.get(k)
/** inlineSources 成功时的 spec(失败给 { err } 原样,方便 toEqual 报错) */
const inl = (spec: unknown, tables: Map<string, Table>): unknown => {
  const r = inlineSources(spec, tables)
  return 'err' in r ? r : r.spec
}

describe('parseDelimited', () => {
  it('首行列名;数字变数字、空格子是 null、别的留字符串', () => {
    const t = ok(parseDelimited('x,y,name\n1,2.5,a\n-3,,b\n1e3,.5,\n', ',', 'a.csv'))
    expect(t.rows).toBe(3)
    expect(col(t, 'x')).toEqual([1, -3, 1000])
    expect(col(t, 'y')).toEqual([2.5, null, 0.5])
    expect(col(t, 'name')).toEqual(['a', 'b', null])
  })
  it('引号:里面的逗号、换行、"" 转义;CRLF;BOM', () => {
    const t = ok(parseDelimited('﻿a,b\r\n"1,5","说""好""\n第二行"\r\n2,x\r\n', ',', 'q.csv'))
    expect(col(t, 'a')).toEqual(['1,5', 2])
    expect(col(t, 'b')).toEqual(['说"好"\n第二行', 'x'])
  })
  it('短行补 null;空列名给「列N」;重名列取第一个', () => {
    const t = ok(parseDelimited('a,,a\n1\n', ',', 's.csv'))
    expect([...t.cols.keys()]).toEqual(['a', '列2'])
    expect(col(t, 'a')).toEqual([1])
    expect(col(t, '列2')).toEqual([null])
  })
  it('NaN / null / NA 当空洞', () => {
    expect(col(ok(parseDelimited('z\nNaN\nnull\nNA\n4', ',', 'n.csv')), 'z')).toEqual([null, null, null, 4])
  })
  it('tsv 用制表符', () => {
    expect(col(ok(parseDataFile('d.tsv', 'x\ty\n1\t2')), 'y')).toEqual([2])
  })
  it('引号没闭合、空文件报错', () => {
    expect(parseDelimited('a\n"1', ',', 'b.csv')).toEqual({ err: 'b.csv:有一个引号没闭合' })
    expect(parseDelimited('\n\n', ',', 'e.csv')).toEqual({ err: 'e.csv 是空的' })
  })
})

describe('tableFromJson / parseDataFile', () => {
  it('列对象和行数组两种', () => {
    expect(col(ok(tableFromJson({ x: [1, 2], z: [[1, 2], [3, 4]] }, 'a.json')), 'z')).toEqual([[1, 2], [3, 4]])
    const t = ok(tableFromJson([{ x: 1, y: 2 }, { x: 3, k: 9 }], 'b.json'))
    expect(col(t, 'y')).toEqual([2, null])
    expect(col(t, 'k')).toEqual([null, 9])
  })
  it('形状不对、JSON 坏、扩展名不认,都说清', () => {
    expect('err' in tableFromJson({ x: 1 }, 'a.json')).toBe(true)
    expect('err' in tableFromJson([1, 2], 'a.json')).toBe(true)
    expect(parseDataFile('a.json', '{').toString()).toBeTruthy()
    expect((parseDataFile('a.json', '{') as { err: string }).err).toMatch(/^a\.json 不是合法的 JSON/)
    expect(parseDataFile('a.xlsx', '')).toEqual({ err: 'a.xlsx:只认 .csv / .tsv / .json' })
  })
})

describe('sourcesOf', () => {
  it('去重、只收字符串', () => {
    expect(sourcesOf({ data: [{ src: 'a.csv' }, { src: 'a.csv' }, { src: 'b.json' }, { src: 3 }, {}] })).toEqual(['a.csv', 'b.json'])
    expect(sourcesOf(null)).toEqual([])
    expect(sourcesOf({ data: 'x' })).toEqual([])
  })
})

describe('inlineSources', () => {
  const pts = ok(parseDelimited('lon,lat,depth,label\n1,2,3,a\n4,5,6,b', ',', 'p.csv'))
  it('列名换成那一列,删掉 src,其他字段原样,不改入参', () => {
    const spec = { data: [{ type: 'scatter3d', src: 'p.csv', x: 'lon', y: 'lat', z: 'depth', text: 'label', mode: 'markers' }], layout: { a: 1 } }
    const r = inl(spec, new Map([['p.csv', pts]]))
    expect(r).toEqual({ data: [{ type: 'scatter3d', x: [1, 4], y: [2, 5], z: [3, 6], text: ['a', 'b'], mode: 'markers' }], layout: { a: 1 } })
    expect(spec.data[0].src).toBe('p.csv')
  })
  it('嵌套字段 marker.color;text 写的不是列名就当常量', () => {
    const r = inl(
      { data: [{ type: 'scatter3d', src: 'p.csv', x: 'lon', y: 'lat', z: 'depth', text: '常量', marker: { color: 'depth', size: 3 } }] },
      new Map([['p.csv', pts]])
    ) as { data: Record<string, unknown>[] }
    expect(r.data[0].marker).toEqual({ color: [3, 6], size: 3 })
    expect(r.data[0].text).toBe('常量')
  })
  it('没写的按同名列自动填', () => {
    const t = ok(parseDelimited('x,y,z\n1,2,3', ',', 'xyz.csv'))
    const r = inl({ data: [{ type: 'scatter3d', src: 'xyz.csv' }] }, new Map([['xyz.csv', t]])) as { data: Record<string, unknown>[] }
    expect(r.data[0]).toMatchObject({ x: [1], y: [2], z: [3] })
  })
  it('x/y/z 写了不存在的列:报错并列出有的列', () => {
    const r = inl({ data: [{ type: 'scatter3d', src: 'p.csv', x: 'lon', y: 'lat', z: 'deep' }] }, new Map([['p.csv', pts]]))
    expect(r).toEqual({ err: '第 1 个 trace(p.csv):没有列「deep」(z 要写列名)。有的列:lon、lat、depth、label' })
  })
  it('缺必需的维度:报错', () => {
    const r = inl({ data: [{ type: 'scatter3d', src: 'p.csv', x: 'lon', y: 'lat' }] }, new Map([['p.csv', pts]]))
    expect((r as { err: string }).err).toMatch(/没指定 z 用哪一列/)
  })
  it('src 和 fn 不能一起;表没读到要报', () => {
    expect((inl({ data: [{ src: 'p.csv', fn: 'x' }] }, new Map([['p.csv', pts]])) as { err: string }).err).toMatch(/二选一/)
    expect((inl({ data: [{ src: 'q.csv' }] }, new Map()) as { err: string }).err).toMatch(/没读到/)
  })
  it('不带 src 的 trace 原样', () => {
    const tr = { type: 'surface', z: [[1]] }
    expect((inl({ data: [tr] }, new Map()) as { data: unknown[] }).data[0]).toBe(tr)
  })

  describe('曲面长表铺网格', () => {
    const grid = ok(parseDelimited('x,y,z,c\n2,0,5,50\n1,0,4,40\n1,1,6,60\n2,1,7,70\n3,1,8,80', ',', 'g.csv'))
    it('x、y 去重排序,z[yi][xi],缺的格子留洞;surfacecolor 跟着铺', () => {
      const r = inl({ data: [{ type: 'surface', src: 'g.csv', surfacecolor: 'c' }] }, new Map([['g.csv', grid]])) as { data: Record<string, unknown>[] }
      expect(r.data[0].x).toEqual([1, 2, 3])
      expect(r.data[0].y).toEqual([0, 1])
      expect(r.data[0].z).toEqual([
        [4, 5, null],
        [6, 7, 8]
      ])
      expect(r.data[0].surfacecolor).toEqual([
        [40, 50, null],
        [60, 70, 80]
      ])
    })
    it('json 里已经是矩阵的 z 不铺', () => {
      const t = ok(tableFromJson({ z: [[1, 2], [3, 4]] }, 'm.json'))
      const r = inl({ data: [{ type: 'surface', src: 'm.json' }] }, new Map([['m.json', t]])) as { data: Record<string, unknown>[] }
      expect(r.data[0].z).toEqual([[1, 2], [3, 4]])
      expect(r.data[0].x).toBeUndefined()
    })
    it('长表缺 x / y:报错;网格太大:报错', () => {
      const onlyZ = ok(parseDelimited('z\n1\n2', ',', 'z.csv'))
      expect((inl({ data: [{ type: 'surface', src: 'z.csv' }] }, new Map([['z.csv', onlyZ]])) as { err: string }).err).toMatch(/x、y、z 三列/)
      const n = Math.ceil(Math.sqrt(MAX_GRID)) + 1
      const rows = Array.from({ length: n }, (_, i) => `${i},${i},1`).join('\n')
      const big = ok(parseDelimited(`x,y,z\n${rows}`, ',', 'big.csv'))
      expect((inl({ data: [{ type: 'surface', src: 'big.csv' }] }, new Map([['big.csv', big]])) as { err: string }).err).toMatch(/超过上限/)
    })
  })
})

it('spec 顶层恰好有个 err 键也不会被当成报错', () => {
  const t = ok(parseDelimited('x,y,z\n1,2,3', ',', 'a.csv'))
  const r = inlineSources({ err: 'mine', data: [{ type: 'scatter3d', src: 'a.csv' }] }, new Map([['a.csv', t]]))
  expect('spec' in r && (r.spec as { err: string }).err).toBe('mine')
})
