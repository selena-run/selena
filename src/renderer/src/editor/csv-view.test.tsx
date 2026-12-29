// @vitest-environment jsdom
//
// csv 表格视图接到 DOM 上之后的几件事(算术那半在 csv-table.test.ts):
//   ① 虚拟滚动真的只挂一窗,而且滚动之后窗口跟着走 —— 全挂的话一万行首屏要几百毫秒,
//      窗口不跟着走的话滚下去是一片空白;两种坏法都不报错。
//   ② 点表头三态循环、aria-sort 跟着变;换一个文件排序作废。
//   ③ 读出来不对的时候(GBK、引号没闭合)屏幕上有话,不是默默画一张错表。
//   ④ 空 → 非空是一次全新挂载(测量用的 layout effect 只跑一次,见 CsvView 的注释)。
//
// 做法同 image-view.test.tsx:文件级 docblock 开 jsdom,react-dom/client + act()。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CsvView } from './csv-view'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
// rAF 同步执行:滚动合并那一层只是性能手段,测的是"滚完之后窗口在哪"。
globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
  cb(0)
  return 0
}
globalThis.cancelAnimationFrame = (): void => {}
// jsdom 不排版:视口给 600 高;行高量不到(getBoundingClientRect 恒 0)就停在兜底的 28。
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 })

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function show(text: string, path = 'data.csv'): void {
  act(() => root.render(<CsvView text={text} path={path} />))
}
const bodyRows = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('.csvview__grid > [role="row"]:not(.csvview__head)')]
const rowNums = (): string[] => bodyRows().map((r) => r.querySelector('.csvview__num')?.textContent ?? '')
const firstCol = (): string[] => bodyRows().map((r) => r.querySelectorAll('[role="cell"]')[1]?.textContent ?? '')
const headBtn = (i: number): HTMLButtonElement => host.querySelectorAll<HTMLButtonElement>('.csvview__sort')[i]
const headCell = (i: number): HTMLElement => host.querySelectorAll<HTMLElement>('.csvview__head [role="columnheader"]')[i + 1]

function bigCsv(n: number): string {
  const lines = ['id,name']
  for (let i = 0; i < n; i++) lines.push(`${i},n${i}`)
  return lines.join('\n')
}

describe('虚拟滚动', () => {
  it('一万行只挂一窗;aria-rowcount 说的是全量', () => {
    show(bigCsv(10000))
    const n = bodyRows().length
    expect(n).toBeGreaterThan(10)
    expect(n).toBeLessThan(60)
    expect(host.querySelector('[role="table"]')?.getAttribute('aria-rowcount')).toBe('10001')
    expect(rowNums()[0]).toBe('1')
  })

  it('滚到中间,窗口跟着走(第 5000 行附近挂出来了,第 1 行卸掉了)', () => {
    show(bigCsv(10000))
    const box = host.querySelector<HTMLElement>('.csvview__scroll')!
    act(() => {
      box.scrollTop = 5000 * 28
      box.dispatchEvent(new Event('scroll'))
    })
    const nums = rowNums().map(Number)
    expect(nums).not.toContain(1)
    expect(Math.min(...nums)).toBeLessThanOrEqual(5001)
    expect(Math.max(...nums)).toBeGreaterThan(5001)
  })
})

describe('排序', () => {
  const csv = '金额,名字\n10,b\n9,a\n,c\n100,d'

  it('点表头:升序 → 降序 → 回到原顺序,aria-sort 跟着变;数字列按数值且空的沉底', () => {
    show(csv)
    expect(firstCol()).toEqual(['10', '9', '', '100'])
    act(() => headBtn(0).click())
    expect(firstCol()).toEqual(['9', '10', '100', ''])
    expect(headCell(0).getAttribute('aria-sort')).toBe('ascending')
    // 行号是**原文件里的行号**,排序之后不重新编 —— 不然没法对回源码
    expect(rowNums()).toEqual(['2', '1', '4', '3'])
    act(() => headBtn(0).click())
    expect(firstCol()).toEqual(['100', '10', '9', ''])
    expect(headCell(0).getAttribute('aria-sort')).toBe('descending')
    act(() => headBtn(0).click())
    expect(firstCol()).toEqual(['10', '9', '', '100'])
    expect(headCell(0).getAttribute('aria-sort')).toBe('none')
  })

  it('换一个文件,排序作废;同一个文件内容刷新,排序保留', () => {
    show(csv, 'a.csv')
    act(() => headBtn(0).click())
    show(csv + '\n1,e', 'a.csv')
    expect(headCell(0).getAttribute('aria-sort')).toBe('ascending')
    expect(firstCol()[0]).toBe('1')
    show(csv, 'b.csv')
    expect(headCell(0).getAttribute('aria-sort')).toBe('none')
  })

  it('数字列右对齐,文字列不', () => {
    show(csv)
    const cells = bodyRows()[0].querySelectorAll('[role="cell"]')
    expect(cells[1].classList.contains('is-num')).toBe(true)
    expect(cells[2].classList.contains('is-num')).toBe(false)
  })
})

describe('读出来不对的时候要说出来', () => {
  it('U+FFFD → 提示可能是 GBK', () => {
    show('a,b\n��,1')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('GBK')
  })

  it('引号没闭合 → 说出从第几行起可能错列', () => {
    show('a,b\n1,2\n3,"oops\n5,6')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('第 2 行')
  })

  it('干净的文件没有提示条', () => {
    show('a,b\n1,2')
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('底栏说出行列数、分隔符、参差行', () => {
    // 3 列而不是 2 列:papaparse 只拿前 10 行猜分隔符,且要求平均字段数 > 1.99 —— 2 列的分号表
    // 前 10 行里有一行短行就会被判成"逗号、1 列"。那是库的猜法,底栏正是为它说出分隔符的。
    show('a;b;c\n1;2;3\n4')
    const foot = host.querySelector('.csvview__foot')?.textContent ?? ''
    expect(foot).toContain('2 行 × 3 列')
    expect(foot).toContain('分号分隔')
    expect(foot).toContain('1 行字段数和表头不一致')
  })
})

describe('空表', () => {
  it('空文件给一句话;之后被写进内容,表格(连同行高探针)正常挂出来', () => {
    show('')
    expect(host.textContent).toContain('空文件')
    expect(host.querySelector('.csvview__probe')).toBeNull()
    show('a,b\n1,2')
    expect(host.querySelector('.csvview__probe')).not.toBeNull()
    expect(bodyRows()).toHaveLength(1)
  })

  it('只有表头 → 说清楚没有数据行', () => {
    show('a,b\n')
    expect(host.textContent).toContain('只有表头,没有数据行')
  })

  it('表头缺名字的列显示「列 N」', () => {
    show('a,\n1,2,3')
    expect(headBtn(1).textContent).toContain('列 2')
    expect(headBtn(2).textContent).toContain('列 3')
  })
})
