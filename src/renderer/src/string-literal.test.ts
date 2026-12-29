// 认出光标处的字符串、摊开、改完转义回去(./string-literal.ts)。

import { describe, expect, it } from 'vitest'
import { literalAt, type StringLiteral } from './string-literal'

/** 一行代码,`|` 是光标。 */
const at = (marked: string, ext = 'ts'): StringLiteral | { error: string } | null => {
  const i = marked.indexOf('|')
  return literalAt(marked.slice(0, i) + marked.slice(i + 1), i, ext)
}
const lit = (marked: string, ext?: string): StringLiteral => {
  const r = at(marked, ext)
  if (!r || 'error' in r) throw new Error(JSON.stringify(r))
  return r
}
const text = (marked: string, ext?: string): string => lit(marked, ext).text
/** 改成 `next` 之后引号里写什么。 */
const put = (marked: string, next: string, ext?: string): string => {
  const r = lit(marked, ext).put(next)
  return 'raw' in r ? r.raw : `! ${r.error}`
}
const why = (marked: string, ext?: string): string | null => {
  const r = at(marked, ext)
  return r && 'error' in r ? r.error : null
}

describe('在这一行里认出它', () => {
  it('光标在里头、碰着引号都算,离开了不算', () => {
    const line = 'const a = "one", b = "two"'
    expect(literalAt(line, 12, 'ts')).toMatchObject({ from: 10, to: 15, open: 1, text: 'one' })
    expect(literalAt(line, 10, 'ts')).toMatchObject({ text: 'one' })
    expect(literalAt(line, 15, 'ts')).toMatchObject({ text: 'one' })
    expect(literalAt(line, 18, 'ts')).toBeNull()
    expect(literalAt(line, 23, 'ts')).toMatchObject({ text: 'two' })
  })

  it('两个挨着:在里头的那个优先于只碰着的', () => {
    expect(text('"a""|b"')).toBe('b')
    expect(text('f("a"|"b")')).toBe('a')
  })

  it('别的引号、转义过的引号不算收尾', () => {
    expect(text(`x = 'say "h|i"'`)).toBe('say "hi"')
    expect(text(String.raw`x = "say \"h|i\""`)).toBe('say "hi"')
    expect(text(String.raw`x = "tail\\" + "ne|xt"`)).toBe('next')
  })

  it('★ 撇号不是引号:don\'t 后头的字符串照认', () => {
    expect(text(`// don't use 'th|is'`)).toBe('this')
    expect(at(`// don't touch t|his`)).toBeNull()
    expect(at(`it's the user's n|ame`)).toBeNull()
  })

  it('没合上的不算(跨行的不管)', () => {
    expect(at('x = "abc|')).toBeNull()
    expect(at('`a|')).toBeNull()
  })

  it('反引号:JS 一族和 Go 里是字符串,别处不是', () => {
    expect(text('`a|b`', 'tsx')).toBe('ab')
    expect(text('`a|b`', 'go')).toBe('ab')
    expect(at('echo `da|te`', 'sh')).toBeNull()
    expect(at('see `co|de` here', '')).toBeNull()
  })

  it('三个引号的写在一行里也认;空的那种不会被当成三个', () => {
    expect(lit('s = """a "b|" c"""', 'py')).toMatchObject({ open: 3, text: 'a "b" c' })
    expect(lit('f("|")')).toMatchObject({ open: 1, text: '' })
  })

  it('Rust 的生命周期不是字符串', () => {
    expect(text(`fn f<'a>(x: &'a str) { g("h|i") }`, 'rs')).toBe('hi')
    expect(at(`fn f<'a>(x|: &'a str)`, 'rs')).toBeNull()
    expect(text(`let c = '|x';`, 'rs')).toBe('x')
  })

  it('★ Lisp 的单引号是取符号,里头那个字符串照认', () => {
    expect(lit(`(set 'a "o|ne" 'b)`, 'el')).toMatchObject({ text: 'one', from: 8 })
    expect(at(`(set 'a|b 'c)`, 'el')).toBeNull()
  })
})

describe('摊开', () => {
  it('引号、反斜杠、换行、制表符', () => {
    expect(text(String.raw`"a\n\tb \"c\" \\d|"`)).toBe('a\n\tb "c" \\d')
  })

  it('光标落在摊开之后的同一个字上;停在转义正中间就靠前', () => {
    expect(lit(String.raw`"a\n|b"`).at).toBe(2)
    expect(lit(String.raw`"a\|nb"`).at).toBe(1)
    expect(lit(String.raw`"a\\|b"`).at).toBe(2)
    expect(lit('|"abc"').at).toBe(0)
    expect(lit('"abc"|').at).toBe(3)
  })

  it.each([
    [String.raw`"\u4f60|"`, 'ts', String.raw`\u`],
    [String.raw`"\x1b[0m|"`, 'ts', String.raw`\x`],
    [String.raw`"a\r\n|"`, 'ts', String.raw`\r`],
    ['`a\\${b}|`', 'ts', '\\$'],
    [String.raw`"cost \$5|"`, 'sh', String.raw`\$`]
  ])('★ 摊平了就还原不回去的不碰:%s', (line, ext, odd) => {
    expect(why(line, ext)).toBe(`里头有 ${odd},摊不开`)
  })

  it.each([
    ['r#"a|"#', 'rs'],
    ['@"C:\\te|mp"', 'cs'],
    ['R"(a|)"', 'cpp'],
    [String.raw`r"a|\"`, 'py'],
    [String.raw`content: "a|\"b";`, 'css']
  ])('★ 收尾另有一套规矩的不碰:%s', (line, ext) => {
    expect(why(line, ext)).toBe('这种写法的字符串摊不开')
  })
})

describe('放回去', () => {
  it('★ 改成什么,摊开再看就还是什么', () => {
    const tricky = ['', 'a"b', "it's", 'a\\', '\\n', 'l1\nl2\n', '\ttab', '你好 "世界" \\ `x`', '\\\\"', '$HOME']
    for (const [open, ext] of [['"', 'ts'], ["'", 'ts'], ['`', 'ts'], ['"', 'py'], ['"', 'go'], ['"', 'json'], ["'", 'rb']]) {
      const base = `x = ${open}|old${open}`
      for (const t of tricky) {
        const raw = put(base, t, ext)
        const line = `x = ${open}${raw}${open}`
        // 引号里直接写着换行的那几种这一行就切断了,摊开归别的用例。
        if (raw.includes('\n')) continue
        expect(literalAt(line, 5, ext), `${ext} ${JSON.stringify(t)} → ${line}`).toMatchObject({ from: 4, to: line.length, text: t })
      }
    }
  })

  it('只转义围着它的那种引号', () => {
    expect(put('"|"', `it's "ok"`)).toBe(String.raw`it's \"ok\"`)
    expect(put("'|'", `it's "ok"`)).toBe(String.raw`it\'s "ok"`)
  })

  it('反斜杠是字面的那几种原样放,放不下的说清', () => {
    expect(text(String.raw`re.compile(r"\d+|\s")`, 'py')).toBe(String.raw`\d+\s`)
    expect(put(String.raw`r"\d|"`, String.raw`\w+`, 'py')).toBe(String.raw`\w+`)
    expect(put('r"a|"', 'say "hi"', 'py')).toBe('! 这种字符串里放不下 "')
    expect(put('r"a|"', 'a\nb', 'py')).toBe('! 这种字符串里放不下换行')
    expect(put('r"a|"', 'C:\\', 'py')).toBe('! 这种字符串不能用反斜杠结尾')
    expect(put("p = 'a|'", 'C:\\x', 'toml')).toBe('C:\\x')
    expect(put('`a|`', 'l1\nl2', 'go')).toBe('l1\nl2')
  })

  it('shell:单引号里没有转义,双引号里的变量照旧是变量', () => {
    expect(put("echo 'a|'", 'x\\n"$y"', 'sh')).toBe('x\\n"$y"')
    expect(put("echo 'a|'", "it's", 'sh')).toBe("! 这种字符串里放不下 '")
    expect(text('echo "$HO|ME\\d"', 'zsh')).toBe('$HOME\\d')
    expect(put('echo "$HO|ME\\d"', '$HOME\\d "x"', 'zsh')).toBe('$HOME\\d \\"x\\"')
  })

  // 当成有转义的来写,换行会变成 `\n` 两个字、引号前会多一个反斜杠 —— 页面上原样看得见。
  it('★ 标签的属性里没有转义:反斜杠是字面的,同一种引号放不下;写在 JS 里的还放不下换行', () => {
    for (const ext of ['html', 'vue', 'xml', 'tsx', 'js']) {
      const tag = String.raw`<a href="x" title="C:\ne|w">`
      expect(text(tag, ext), ext).toBe(String.raw`C:\new`)
      expect(put(tag, 'C:\\t', ext), ext).toBe('C:\\t')
      expect(put(tag, 'say "hi"', ext), ext).toBe('! 这种字符串里放不下 "')
    }
    expect(put('  title="|"', 'l1\nl2', 'html')).toBe('l1\nl2')
    expect(put('  title="|"', 'l1\nl2', 'jsx')).toBe('! 这种字符串里放不下换行')
  })

  it('同一份文件里不是属性的照旧转义', () => {
    for (const line of ['const a = "|"', 'const a="|"', 'f("|")', '<A b={"|"}>', 'a === "|"']) expect(put(line, 'l1\nl2', 'tsx'), line).toBe('l1\\nl2')
    expect(put('  a="|"', 'l1\nl2', 'ts')).toBe('l1\\nl2')
  })

  it('★ CSS 里 \\e900 是字符编号、没有 \\n;批处理、CSV 里反斜杠就是反斜杠', () => {
    expect(text(String.raw`content: "\e9|00"`, 'css')).toBe(String.raw`\e900`)
    expect(put(String.raw`content: "\e9|00"`, String.raw`\e901`, 'scss')).toBe(String.raw`\e901`)
    expect(put('content: "|"', 'a\nb', 'css')).toBe('! 这种字符串里放不下换行')
    expect(put('content: "|"', 'a\\', 'css')).toBe('! 这种字符串不能用反斜杠结尾')
    expect(put('cd "|"', 'C:\\new\\', 'bat')).toBe('C:\\new\\')
    expect(put("p = '|'", 'C:\\new\\', 'toml')).toBe('C:\\new\\')
  })

  it('PHP / Ruby 的单引号:\\n 是两个字', () => {
    expect(text(String.raw`'a\n|'`, 'php')).toBe('a\\n')
    expect(put("'|'", "a\\n it's", 'rb')).toBe(String.raw`a\n it\'s`)
  })
})
