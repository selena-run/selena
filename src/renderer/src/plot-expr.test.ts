import { describe, it, expect } from 'vitest'
import { compileExpr, PlotExprError } from './plot-expr'

const ev = (s: string, x = 0, y = 0): number => compileExpr(s, ['x', 'y'])({ x, y })
const err = (s: string): string => {
  try {
    compileExpr(s, ['x', 'y'])
  } catch (e) {
    expect(e).toBeInstanceOf(PlotExprError)
    return (e as Error).message
  }
  throw new Error(`应该报错却编译通过了:${s}`)
}

describe('compileExpr:算得对', () => {
  it('四则和优先级', () => {
    expect(ev('1 + 2 * 3')).toBe(7)
    expect(ev('(1 + 2) * 3')).toBe(9)
    expect(ev('10 - 4 - 3')).toBe(3) // 左结合
    expect(ev('12 / 3 / 2')).toBe(2)
  })
  it('^ 右结合,** 是同一个', () => {
    expect(ev('2^3^2')).toBe(512)
    expect(ev('2**3**2')).toBe(512)
    expect(ev('2^-1')).toBe(0.5)
  })
  it('一元负号比 ^ 低:-x^2 = -(x^2)', () => {
    expect(ev('-x^2', 3)).toBe(-9)
    expect(ev('(-x)^2', 3)).toBe(9)
    expect(ev('--x', 3)).toBe(3)
  })
  it('变量、常量、函数', () => {
    expect(ev('sin(x)*cos(y)', Math.PI / 2, 0)).toBeCloseTo(1)
    expect(ev('x^2 - y^2', 3, 2)).toBe(5)
    expect(ev('pi')).toBeCloseTo(Math.PI)
    expect(ev('e')).toBeCloseTo(Math.E)
    expect(ev('atan2(y, x)', 1, 1)).toBeCloseTo(Math.PI / 4)
    expect(ev('max(x, y, 7)', 1, 2)).toBe(7)
    expect(ev('log(e)')).toBeCloseTo(1) // 自然对数
    expect(ev('SIN(0)')).toBe(0) // 函数名不分大小写
  })
  it('数字写法', () => {
    expect(ev('.5 + 1.5')).toBe(2)
    expect(ev('1e3')).toBe(1000)
    expect(ev('2.5E-1')).toBe(0.25)
  })
  it('隐式乘只认「数字紧跟名字 / 左括号」', () => {
    expect(ev('2x', 3)).toBe(6)
    expect(ev('3(x+1)', 1)).toBe(6)
    expect(ev('2pi')).toBeCloseTo(2 * Math.PI)
    expect(ev('2e')).toBeCloseTo(2 * Math.E) // e 后面不是数字:常量,不是指数
  })
  it('定义域外不抛,给 NaN / Infinity', () => {
    expect(ev('sqrt(-1)')).toBeNaN()
    expect(ev('1/x', 0)).toBe(Infinity)
  })
})

describe('compileExpr:拒绝', () => {
  it('白名单外的名字(包括 JS 全局)', () => {
    for (const s of ['alert(1)', 'constructor', 'constructor(x)', 'toString(x)', '__proto__', 'window', 'z', 'Math.sin(x)', 'this', 'x2']) {
      expect(err(s)).toMatch(/不认识|看不懂/)
    }
    expect(err('foo(x)')).toContain('"foo" 不认识')
    expect(err('foo(x)')).toContain('sin') // 列出能用的
  })
  it('参数个数', () => {
    expect(err('sin(x, y)')).toBe('sin 要 1 个参数,写了 2 个')
    expect(err('atan2(x)')).toBe('atan2 要 2 个参数,写了 1 个')
    expect(err('max()')).toBe('max 要 至少 1 个参数,写了 0 个')
  })
  it('括号和残缺', () => {
    expect(err('sin(x')).toMatch(/第 6 个字符:sin\( 缺右括号/)
    expect(err('(x + 1')).toMatch(/缺右括号/)
    expect(err('x + 1)')).toMatch(/第 6 个字符:多了一个右括号/)
    expect(err('x +')).toMatch(/不完整/)
    expect(err('')).toBe('表达式是空的')
    expect(err('x # y')).toMatch(/看不懂/)
  })
  it('JS 语法不放行:分号、赋值、字符串、方括号', () => {
    for (const s of ['x; y', 'x = 1', '"a"', 'x[0]', '`x`', 'x => x']) err(s)
  })
  it('长度封顶', () => {
    expect(err('x+'.repeat(300) + 'x')).toMatch(/太长/)
    expect(() => compileExpr('x+'.repeat(249) + 'x', ['x'])).not.toThrow()
  })
})
