import { describe, expect, it } from 'vitest'
import { indentsFor, type CodeLine } from './reindent'

// 这儿喂的是分好词的行,只测「该缩几列」。读 Monaco 分词、选中几行、撤销退一步那半边在 emacs-keys.test.ts。

/**
 * 一段字 → 分好词的几行。只认用例里用得上的:整行的注释(两种都认)、多行的反引号字符串。
 * 行首写 `~` 的是没选中的(不许动)。
 */
function lines(text: string): CodeLine[] {
  let open: CodeLine['inside']
  return text.split('\n').map((raw) => {
    const keep = raw.startsWith('~')
    const line = keep ? raw.slice(1) : raw
    const body = line.trim()
    const inside = open
    if (open === 'comment' || (!open && body.startsWith('/*'))) open = body.endsWith('*/') ? undefined : 'comment'
    else if (body.split('`').length % 2 === 0) open = open ? undefined : 'string'
    const note = inside === 'comment' || /^\/[/*]/.test(body)
    // 字符串里的字换成引号,和 reindent.ts 的 read 一样
    const code = note ? '' : inside === 'string' ? body.replace(/^[^`]*/, (s) => '"'.repeat(s.length)) : body
    return { indent: line.length - line.trimStart().length, code, note: !!body && note, inside, keep }
  })
}

/** 重排一遍。括号对不上的给 null。 */
function indent(text: string, lang = 'typescript', unit = 2): string | null {
  const wants = indentsFor(lines(text), unit, lang)
  if (!wants) return null
  return text
    .split('\n')
    .map((l, i) => (l.trim() ? ' '.repeat(wants[i]) + l.replace(/^~?\s*/, '') : l))
    .join('\n')
}

const flat = (text: string): string => text.replace(/^[ \t]+/gm, '')

const SAMPLES: [name: string, lang: string, text: string][] = [
  [
    'ts:分支、case、对象、回调',
    'typescript',
    `export function pick(a: number): string {
  if (a > 1) {
    return 'x'
  } else if (a < 0) {
    return 'y'
  }
  switch (a) {
    case 0:
      run(() => {
        stop()
      })
      break
    default:
      return 'z'
  }
  const o = {
    a: 1,
    b: [
      1,
      2
    ]
  }
  // 说一句
  return o.a
}`
  ],
  ['json', 'json', '{\n  "a": [\n    1,\n    { "b": 2 }\n  ],\n  "c": {}\n}'],
  ['css:选择器拿 . > : 开头也是新的一句', 'css', '.a {\n  color: red;\n  .b {\n    margin: 0;\n  }\n}\n.c,\n.d {\n  top: 0;\n}'],
  ['go:case 和 switch 齐', 'go', 'func f() {\n  switch a {\n  case 1:\n    b()\n  default:\n    c()\n  }\n  *p = 1\n  <-done\n}']
]

describe('indentsFor', () => {
  it.each(SAMPLES)('%s:排好的不动', (_name, lang, text) => {
    expect(indent(text, lang)).toBe(text)
  })

  it.each(SAMPLES.filter(([, lang]) => lang !== 'typescript'))('%s:缩进全没了也排得回来', (_name, lang, text) => {
    expect(indent(flat(text), lang)).toBe(text)
  })

  it('ts 的 case 缩不缩进两种写法都认;全没缩进的,case 和 switch 齐', () => {
    const out = 'switch (a) {\ncase 0:\n  b()\n}'
    expect(indent(out)).toBe(out)
    expect(indent('switch (a) {\n  case 0:\n    b()\n}')).toBe('switch (a) {\n  case 0:\n    b()\n}')
    expect(indent(flat(out))).toBe(out)
    // 缩得不三不四的按常见写法来
    expect(indent('switch (a) {\n     case 0:\n b()\n}')).toBe('switch (a) {\n  case 0:\n    b()\n}')
  })

  it('一格四列', () => {
    expect(indent('{\n"a": [\n1\n]\n}', 'json', 4)).toBe('{\n    "a": [\n        1\n    ]\n}')
  })

  it('一句话断成几行:后几行跟着第一行平移,各人的写法不改', () => {
    expect(indent('function f() {\nconst a = b\n    ? c\n    : d\nx\n  .map(y)\n  .filter(z)\n}')).toBe(
      'function f() {\n  const a = b\n      ? c\n      : d\n  x\n    .map(y)\n    .filter(z)\n}'
    )
    // 全贴着左边的:断在运算符上的那一行多缩一格
    expect(indent('const a =\nb +\nc\nd()')).toBe('const a =\n  b +\n  c\nd()')
  })

  it('不带花括号的 if / else:身子多一格,再下一行回来', () => {
    expect(indent('if (a)\nb()\nelse\nc()\nd()')).toBe('if (a)\n  b()\nelse\n  c()\nd()')
    expect(indent('for (const a of b)\n{\nc()\n}')).toBe('for (const a of b)\n{\n  c()\n}')
  })

  it('开括号后面同一行还有字的:里面对齐着写的留着', () => {
    const text = 'call(a,\n     b,\n     c)\nnext()'
    expect(indent(text)).toBe(text)
    expect(indent('{\ncall(a,\n     b)\n}')).toBe('{\n  call(a,\n       b)\n}')
  })

  it.each([
    'if (a &&\n    b) {\n  c()\n} else if (d ||\n           e) {\n  g()\n}',
    'if (a\n    && b) {\n  c()\n}',
    'if (f(a,\n      b)) {\n  c({\n    d\n  })\n}',
    "for (const [k, v] of [['a', 1],\n                      ['b', 2]]) {\n  c(k)\n}",
    'function f(a: number,\n           b: number): void {\n  c()\n}',
    'x.map((a,\n       b) => {\n  c()\n})',
    'export class A extends B\n  implements C {\n  d = 1\n}'
  ])('★ 开头断成两行的:花括号里的跟着这一句的第一行 %j', (text) => {
    expect(indent(text)).toBe(text)
    expect(indent(`{\n${text}\n}`)).toBe(`{\n${text.replace(/^/gm, '  ')}\n}`)
  })

  it('右括号自己起一行再接 `{` 的:花括号里的跟着那个右括号', () => {
    const text = 'type A =\n  | ((\n      a: B\n    ) => {\n      c: D\n    })'
    expect(indent(text)).toBe(text)
  })

  it('整行的注释和下一行代码走;括号里最后那行注释按里面的缩', () => {
    expect(indent('{\n// 甲\na()\n// 乙\n}')).toBe('{\n  // 甲\n  a()\n  // 乙\n}')
    // 注释原来和下一行齐:续行平移多少,它也平移多少
    expect(indent('{\nconst a = [b]\n    // 甲\n    .map(c)\n}')).toBe('{\n  const a = [b]\n      // 甲\n      .map(c)\n}')
  })

  it('多行注释整块平移,里面的排版不动', () => {
    expect(indent('{\n/*\n * 甲\n     乙\n */\na()\n}')).toBe('{\n  /*\n   * 甲\n       乙\n   */\n  a()\n}')
  })

  it('多行字符串里头一个字都不碰', () => {
    expect(indent('{\nconst a = `\n甲 {\n   乙\n`\nb()\n}')).toBe('{\n  const a = `\n甲 {\n   乙\n`\n  b()\n}')
  })

  it('没选中的行不动,选中的照它们现在的样子接着排', () => {
    expect(indent('~    function f() {\na()\nif (b) {\nc()\n}\n~    }')).toBe(
      '    function f() {\n      a()\n      if (b) {\n        c()\n      }\n    }'
    )
  })

  it('空行原样', () => {
    expect(indent('{\n\na()\n   \n}')).toBe('{\n\n  a()\n   \n}')
  })

  it.each(['f(]', '}', '{\n)', '(\n[\n)'])('括号对不上:%j 不排', (text) => {
    expect(indent(text)).toBeNull()
  })

  it('没合上的不算错:选中的可能只是前半截', () => {
    expect(indent('f(() => {\na()')).toBe('f(() => {\n  a()')
  })
})
