import { describe, expect, it } from 'vitest'
import type { LspSymbol } from '../../../shared/lsp'
import { defunEnd, defunNear, defunNext, defunStart, defunsByIndent, defunsFromSymbols, type Defun } from './defun'

const PY = `import x

# about f
def f():
    a = 1
    def inner():
        b = 2
        return b
    return a

class C:
    x = 1

    def m1(self):
        pass

    def m2(self):
        pass

y = 2
`.split('\n')

const names = (lines: readonly string[]): string[] => defunsByIndent(lines).map((d) => `${d.from}-${d.to}${d.fn ? '' : ' 类'}`)

describe('按缩进猜', () => {
  it('Python:顶格的一整块,加上里面的 def', () => {
    expect(names(PY)).toEqual(['4-9', '6-8', '11-18 类', '14-15', '17-18'])
  })

  it.each([
    ['参数写成几行、大括号单独一行', 'int\nmain(\n  int a\n)\n{\n  x();\n}\nint b;', ['2-7']],
    ['else 不另起一段,if 里面的不算', 'function f() {\n  if (a) {\n    b\n  } else {\n    c\n  }\n}', ['1-7']],
    ['类里的方法,没有关键字', 'class A {\n  run(a) {\n    if (a) {\n      b\n    }\n  }\n}', ['1-7 类', '2-6']],
    ['块注释不算', '/**\n * a\n */\nx', []],
    ['shell', 'f() {\n  a\n}\nif b; then\n  c\nfi', ['1-3', '4-6']],
    ['制表符缩进', 'func f() {\n\ta\n}\n', ['1-3']]
  ])('%s', (_name, text, want) => {
    expect(names(text.split('\n'))).toEqual(want)
  })
})

describe('去哪个函数(对照 Emacs 29.3 的 python-mode)', () => {
  const all = defunsByIndent(PY)
  const p = (lineNumber: number, column = 5): { lineNumber: number; column: number } => ({ lineNumber, column })

  it.each([
    ['在里层函数里 → 里层开头', p(7), 6],
    ['已经在里层开头 → 外层开头', p(6, 1), 4],
    ['外层里、里层后面 → 外层开头', p(9), 4],
    ['第二个方法开头 → 第一个方法', p(17, 1), 14],
    ['第一个方法开头 → 类', p(14, 1), 11],
    ['类后面 → 类,不是它最后一个方法', p(20, 1), 11],
    ['头一个函数前面 → 没有了', p(2, 1), null]
  ])('往上:%s', (_name, from, want) => {
    expect(defunStart(all, from)).toBe(want)
  })

  it.each([
    ['在里层函数里 → 里层', p(7), 6],
    ['里层末尾之后 → 外层', p(9, 1), 4],
    ['在第一个方法里', p(15), 14],
    ['两个方法之间 → 下一个方法', p(16, 1), 17],
    ['在类那一行 → 整个类', p(11, 1), 11],
    ['函数之间 → 下一个', p(10, 1), 11],
    ['函数里、里层函数上面:还是外面这个', p(5, 5), 4],
    ['后面没有了', p(20, 1), null]
  ])('往下 / 选中:%s', (_name, from, want) => {
    expect(defunNear(all, from)?.from ?? null).toBe(want)
  })

  it.each([
    ['在第二个方法里 → 第一个方法后面', p(17), 15],
    ['类后面 → 类,不是它最后一个方法', p(20, 1), 18],
    ['类的第一行 → 前一个函数', p(11, 1), 9],
    ['外层函数里、里层后面:套在里头的不算', p(9), null]
  ])('⌃U - ⌃⌥E,往上找末尾:%s', (_name, from, want) => {
    expect(defunEnd(all, from)).toBe(want)
  })

  it.each([
    ['函数里 → 同一层的下一个', p(4, 1), 11],
    ['第一个方法里 → 第二个方法', p(14, 1), 17],
    ['最后一个方法里 → 没有了', p(17, 1), null],
    ['头一个函数前面 → 头一个', p(2, 1), 4]
  ])('⌃U - ⌃⌥A,往下找开头:%s', (_name, from, want) => {
    expect(defunNext(all, from)).toBe(want)
  })

  it('最后一个方法后面、还在类里:类的末尾', () => {
    const kls: Defun[] = [{ from: 1, to: 9, fn: false }, { from: 2, to: 4, fn: true }]
    expect(defunNear(kls, p(6))?.to).toBe(9)
  })
})

describe('语言服务给的符号表', () => {
  const sym = (name: string, kind: number, text: string, over: Partial<LspSymbol> = {}): [LspSymbol, string] => {
    const rows = text.split('\n')
    return [
      { name, kind, line: 1, column: 1, depth: 0, serverId: 'ts', range: { startLine: 1, startColumn: 1, endLine: rows.length, endColumn: rows.at(-1)!.length + 1 }, ...over },
      text
    ]
  }
  const isFn = ([s, text]: [LspSymbol, string]): boolean => !!defunsFromSymbols([s], () => text)?.some((d) => d.fn)

  it.each([
    ['const f = () => {', 'f = () => {\n}'],
    ['带类型标注', 'f: (a: string) => void = (a) => {\n}'],
    ['参数拆成几行', 'const F: FC<Props> = ({\n  a\n}) => {\n}'],
    ['包了一层', 'F = React.memo(function F() {\n})'],
    ['async、单个参数', 'f = async x => {\n}'],
    ['对象里的一项', 'onClick: (e) => {\n}'],
    ['有返回类型', 'f = (a: number): Promise<void> => {\n}'],
    ['参数里还有括号', 'f = (a: (x: number) => void, { b = g(1) } = {}): void => {\n}'],
    ['标注里有大括号', 'f: (a: { b: string }) => void = (a) => {\n}'],
    ['泛型', 'f = async <K extends keyof T>(k: K): T[K] => {\n}'],
    ['get x() {', 'get x(): number {\n}'],
    ['static set x(v) {', 'static set x(v) {\n}']
  ])('变量装着函数:%s', (_name, text) => {
    expect(isFn(sym('f', 14, text))).toBe(true)
  })

  it.each([
    ['对象里装着函数', 'table = {\n  a: () => 1\n}'],
    ['带标注的对象', 'table: Rec = {\n  a: () => 1\n}'],
    ['数组', 'xs = [\n  () => 1\n]'],
    ['链式调用的结果', 'xs = items.map((i) => {\n})'],
    ['括号里包着一段 JSX', 'body = (\n  <a onClick={() => f(1)} />\n)'],
    ['括号里先算一段再链着调', 'xs = (a ?? [])\n  .map((i) => i)'],
    ['当场就调掉的', 'x = (() => {\n  return 1\n})()'],
    ['对象里的一项,里面还有函数', 'api: {\n  a: 1,\n  b: () => { const c = (d) => d }\n}'],
    ['名字叫 get 的表', 'get: {\n  a: 1\n}'],
    ['一行的变量', 'f = () => 1']
  ])('不算函数:%s', (_name, text) => {
    // 另放一个真函数,免得整份被当成「用不上」
    const got = defunsFromSymbols([sym('t', 14, text)[0], sym('g', 12, 'a\nb')[0]], () => text)
    expect(got).toHaveLength(1)
  })

  it('匿名回调不算;范围末尾停在下一行行首的,那一行不算;类不是函数', () => {
    const [cb] = sym('useEffect() callback', 12, 'a\nb')
    const [c] = sym('C', 5, 'a\nb\n')
    expect(defunsFromSymbols([cb, c], () => '')).toEqual([{ from: 1, to: 2, fn: false }])
  })

  it('没有范围、范围只有名字那么大:用不上', () => {
    expect(defunsFromSymbols([], () => '')).toBeNull()
    expect(defunsFromSymbols([sym('f', 12, 'f')[0]], () => '')).toBeNull()
    expect(defunsFromSymbols([sym('f', 12, 'a\nb', { range: undefined })[0]], () => '')).toBeNull()
  })
})
