// **换一种命名写法**(⌥M x i 那一组:foo_bar、FOO_BAR、FooBar、fooBar、foo-bar)。纯函数。
//
// 拆词、拼词、轮换的次序照 string-inflection 包。有意不同的几处:
//   · 选中了一段时那个包只把空白换成下划线,不管按的是哪一条;这里换完接着照那一条写
//     (轮换的那条还是停在下划线)。选中的有换行、有别的标点,就一个名字一个名字地换,不去动中间的
//   · 减号在哪儿算名字的一部分看是什么文字:CSS、HTML、写话的地方算,拿它当减号的语言不算
//   · 名字头尾的下划线留着:`_private` 换成驼峰是 `_private`,那个包会把它丢掉
//   · 汉字不算名字:「把foo_bar改掉」换的只有中间那截

import { isWide } from '../../../shared/run-labels'
import type { Cut } from './edit-ops'
import { headOf, isPicked, tailOf, type One, type Sel } from './text-op'

export type Style = 'kebab-case' | 'lower-camelcase' | 'camelcase' | 'underscore' | 'upcase' | 'all-cycle'

/** 减号就是减号的那些语言。 */
const MINUS = new Set(
  ('javascript typescript python java go rust c cpp csharp kotlin swift php ruby scala dart lua perl r julia sql mysql pgsql ' +
    'objective-c solidity').split(' ')
)

const snake = (s: string): string =>
  s
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1_$2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1_$2')
    .replace(/[-_]+/g, '_')
    .toLowerCase()
const pieces = (s: string): string[] => snake(s).split('_')
const capital = (s: string): string => {
  const [first = '', ...rest] = s
  return first.toUpperCase() + rest.join('')
}
const pascal = (s: string): string => pieces(s).map(capital).join('')
const camel = (s: string): string => pieces(s).map((p, i) => (i ? capital(p) : p)).join('')
const kebab = (s: string): string => snake(s).replace(/_/g, '-')
const upper = (s: string): string => snake(s).toUpperCase()
const capitalSnake = (s: string): string => pieces(s).map(capital).join('_')

/** 现在是哪一种,就换成下一种。 */
function cycle(s: string): string {
  if (/^[\p{Ll}\p{N}_]+$/u.test(s)) return upper(s)
  if (/^[\p{Lu}\p{N}_]+$/u.test(s)) return pascal(s)
  if (/^\p{Lu}[\p{L}\p{N}]+$/u.test(s)) return camel(s)
  if (/^\p{Ll}[\p{L}\p{N}]+$/u.test(s)) return kebab(s)
  return s.includes('-') ? capitalSnake(s) : snake(s)
}

const STYLES: Readonly<Record<Style, readonly [how: (s: string) => string, name: string]>> = {
  'kebab-case': [kebab, 'kebab-case'],
  'lower-camelcase': [camel, 'lowerCamelCase'],
  camelcase: [pascal, 'CamelCase'],
  underscore: [snake, 'snake_case'],
  upcase: [upper, 'UPPER_CASE'],
  'all-cycle': [cycle, '']
}

function restyle(name: string, style: Style): string {
  const [, lead, core, tail] = /^(_*)(.*?)(_*)$/s.exec(name)!
  return core ? lead + STYLES[style][0](core) + tail : name
}

const inName = (ch: string): boolean => /[\p{L}\p{M}\p{N}_]/u.test(ch) && !isWide(ch.codePointAt(0)!)

/** `[lo, hi)` 里的每一个名字从哪儿到哪儿。`dash` = 夹在中间的减号也算。 */
function namesIn(v: string, lo: number, hi: number, dash: boolean): [number, number][] {
  const out: [number, number][] = []
  for (let i = lo; i < hi; ) {
    if (!inName(v[i])) {
      i++
      continue
    }
    let e = i
    while (e < hi && (inName(v[e]) || (dash && v[e] === '-' && e + 1 < hi && inName(v[e + 1])))) e++
    // 光有数字的不是名字。
    if (/\p{L}/u.test(v.slice(i, e))) out.push([i, e])
    i = e
  }
  return out
}

/** 光标挨着的那个名字。`last` = 上一下刚换出来的几段:减号是我们自己写上的,接着换时算在里头。 */
function nameAt(v: string, at: number, dash: boolean, last: readonly (readonly [number, number])[]): readonly [number, number] | null {
  const ours = last.find(([a, b]) => a <= at && at <= b)
  if (ours) return ours
  const from = v.lastIndexOf('\n', at - 1) + 1
  const end = v.indexOf('\n', at)
  return namesIn(v, from, end < 0 ? v.length : end, dash).findLast(([a, b]) => a <= at && at <= b) ?? null
}

/** 换一个选区:选中的那段,没选中就是光标挨着的那个名字。 */
export function inflectOp(v: string, s: Sel, lang: string, style: Style, last: readonly (readonly [number, number])[] = []): One | string {
  const dash = !MINUS.has(lang)
  const already = (text: string): string => (STYLES[style][1] ? `已经是 ${STYLES[style][1]} 了` : `「${text}」只有这一种写法`)
  if (!isPicked(s)) {
    const name = nameAt(v, s.at, dash, last)
    if (!name) return '光标不在名字上(字母、数字、下划线连成的那种)'
    const was = v.slice(...name)
    const text = restyle(was, style)
    if (text === was) return already(was)
    const at = Math.min(s.at, name[0] + text.length)
    return { cuts: [[name[0], name[1], text]], sel: { at, mark: at } }
  }
  const [from, to] = [headOf(s), tailOf(s)]
  const text = v.slice(from, to)
  // 几个词要连成一个名字。
  const glued = /^([ \t]*)([\p{L}\p{M}\p{N}_-]+(?:[ \t]+[\p{L}\p{M}\p{N}_-]+)+)([ \t]*)$/u.exec(text)
  if (glued && [...glued[2]].every((ch) => /[ \t-]/.test(ch) || inName(ch))) {
    const a = from + glued[1].length
    const joined = glued[2].replace(/[ \t]+/g, '_')
    const name = style === 'all-cycle' ? joined : restyle(joined, style)
    const at = s.at < s.mark ? a : a + name.length
    return { cuts: [[a, a + glued[2].length, name]], sel: { at, mark: at } }
  }
  const names = namesIn(v, from, to, dash)
  if (!names.length) return '选中的文字里没有名字(字母、数字、下划线连成的那种)'
  const cuts = names.map(([a, b]): Cut => [a, b, restyle(v.slice(a, b), style)]).filter(([a, b, t]) => v.slice(a, b) !== t)
  if (!cuts.length) return already(v.slice(...names[0]))
  const grown = cuts.reduce((sum, [a, b, t]) => sum + t.length - (b - a), 0)
  const place = (p: number): number => (p === from ? from : to + grown)
  return { cuts, sel: { at: place(s.at), mark: place(s.mark) } }
}
