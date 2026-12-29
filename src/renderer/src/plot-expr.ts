// ```plotly 函数糖里的 `fn` 表达式:`sin(x)*cos(y)`、`x^2 - y^2` 这种(2026-12-17)。
//
// 为什么自己写而不用 vega-expression(方案稿 设计文档 §10 ①,用户定):
//   · 那是 JS 语法:没有 `^`,得写 `pow(x,2)`;模型和人都习惯写 `x^2`,写成 JS 的 `^` 是按位异或,静默算错。
//   · 它会把 vega 的一块拖进 plotly 那个懒加载 chunk。
// 这里只做数学:四则、`^`(右结合)、括号、数字、白名单里的变量 / 常量 / 函数。**不生成代码**(生产 CSP 也不许
// `new Function`),解析成一棵闭包树逐点求值。白名单外的名字一律报错 —— 不是「当成 0」也不是「当成 undefined」。
//
// 语法(优先级从低到高):
//   add   := mul (('+' | '-') mul)*
//   mul   := unary (('*' | '/') unary | 隐式乘)*      隐式乘只认「数字紧跟名字或左括号」:`2x`、`3(x+1)`
//   unary := ('-' | '+') unary | pow                   所以 `-x^2` = -(x^2),和数学习惯一致
//   pow   := atom (('^' | '**') unary)?                右结合:`2^3^2` = 2^9;指数可以带负号:`2^-1`
//   atom  := 数字 | 名字 | 名字 '(' 参数 ')' | '(' add ')'

export class PlotExprError extends Error {}

type Node = (v: Readonly<Record<string, number>>) => number

/** 函数白名单:名字 → [实现, 参数个数(-1 = 至少 1 个)]。`log` 是自然对数(和 Math.log、numpy 一致)。 */
const FUNCS: Readonly<Record<string, readonly [(...a: number[]) => number, number]>> = {
  sin: [Math.sin, 1],
  cos: [Math.cos, 1],
  tan: [Math.tan, 1],
  asin: [Math.asin, 1],
  acos: [Math.acos, 1],
  atan: [Math.atan, 1],
  atan2: [Math.atan2, 2],
  sinh: [Math.sinh, 1],
  cosh: [Math.cosh, 1],
  tanh: [Math.tanh, 1],
  exp: [Math.exp, 1],
  log: [Math.log, 1],
  ln: [Math.log, 1],
  log10: [Math.log10, 1],
  log2: [Math.log2, 1],
  sqrt: [Math.sqrt, 1],
  cbrt: [Math.cbrt, 1],
  abs: [Math.abs, 1],
  floor: [Math.floor, 1],
  ceil: [Math.ceil, 1],
  round: [Math.round, 1],
  sign: [Math.sign, 1],
  pow: [Math.pow, 2],
  min: [Math.min, -1],
  max: [Math.max, -1],
  hypot: [Math.hypot, -1]
}

const CONSTS: Readonly<Record<string, number>> = { pi: Math.PI, 'π': Math.PI, e: Math.E }

export const PLOT_FUNCS = Object.keys(FUNCS)

/** 表达式最长多少字符。函数糖是给「能写成解析式的曲面」用的,写到几百字就该换成直接给数据了。 */
export const MAX_EXPR_LEN = 500

/**
 * 编译一条表达式。`vars` 是允许出现的变量名(曲面是 `['x','y']`)。
 * 语法错 / 名字不认识 → 抛 `PlotExprError`,消息是给人看的一句话,带出错位置(第几个字符,从 1 数)。
 * 返回的函数**不抛**:定义域外(`sqrt(-1)`、`1/0`)照 Math 的规矩给 NaN / ±Infinity,由调用方决定怎么处理。
 */
export function compileExpr(src: string, vars: readonly string[]): Node {
  if (src.length > MAX_EXPR_LEN) throw new PlotExprError(`表达式太长(${src.length} 字符,上限 ${MAX_EXPR_LEN})`)
  let i = 0
  const at = (): string => `第 ${i + 1} 个字符`
  const skip = (): void => {
    while (i < src.length && /\s/.test(src[i])) i++
  }
  const peek = (s: string): boolean => {
    skip()
    return src.startsWith(s, i)
  }
  const eat = (s: string): boolean => {
    if (!peek(s)) return false
    i += s.length
    return true
  }

  const number = (): Node | null => {
    skip()
    const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))
    if (!m) return null
    // `2e` 后面不是数字:那个 e 是常量,不是指数 —— 上面的正则要求 e 后跟数字,不会误吞。
    i += m[0].length
    const n = Number(m[0])
    return () => n
  }

  const name = (): string | null => {
    skip()
    const m = /^[A-Za-z_π][A-Za-z0-9_]*/.exec(src.slice(i))
    if (!m) return null
    i += m[0].length
    return m[0]
  }

  const unknown = (id: string): PlotExprError =>
    new PlotExprError(
      `"${id}" 不认识。能用的变量:${vars.join(' ')};常量:pi e;函数:${PLOT_FUNCS.join(' ')}`
    )

  const atom = (): Node => {
    skip()
    if (i >= src.length) throw new PlotExprError(`${at()}:表达式不完整,这里还缺一个数或变量`)
    if (eat('(')) {
      const inner = add()
      if (!eat(')')) throw new PlotExprError(`${at()}:缺右括号`)
      return inner
    }
    const num = number()
    if (num) return num
    const start = i
    const id = name()
    if (id === null) throw new PlotExprError(`${at()}:不认识的符号 "${src[i]}"`)
    if (peek('(')) {
      // 一律 hasOwn:`constructor` / `toString` 这些原型链上的名字不能算「认识」
      const f = Object.hasOwn(FUNCS, id.toLowerCase()) ? FUNCS[id.toLowerCase()] : undefined
      if (!f) {
        i = start
        throw unknown(id)
      }
      eat('(')
      const args: Node[] = []
      if (!peek(')')) {
        do args.push(add())
        while (eat(','))
      }
      if (!eat(')')) throw new PlotExprError(`${at()}:${id}( 缺右括号`)
      const [impl, arity] = f
      if (arity >= 0 ? args.length !== arity : args.length < 1)
        throw new PlotExprError(`${id} 要 ${arity >= 0 ? arity : '至少 1'} 个参数,写了 ${args.length} 个`)
      if (args.length === 1) {
        const a = args[0]
        return (v) => impl(a(v))
      }
      if (args.length === 2) {
        const [a, b] = args
        return (v) => impl(a(v), b(v))
      }
      return (v) => impl(...args.map((a) => a(v)))
    }
    if (vars.includes(id)) return (v) => v[id]
    if (Object.hasOwn(CONSTS, id)) {
      const c = CONSTS[id]
      return () => c
    }
    i = start
    throw unknown(id)
  }

  const pow = (): Node => {
    const base = atom()
    if (eat('**') || eat('^')) {
      const ex = unary()
      return (v) => Math.pow(base(v), ex(v))
    }
    return base
  }

  const unary = (): Node => {
    if (eat('-')) {
      const a = unary()
      return (v) => -a(v)
    }
    if (eat('+')) return unary()
    return pow()
  }

  const mul = (): Node => {
    let left = unary()
    for (;;) {
      skip()
      // `**` 是乘方,不是两个乘号 —— pow 那层已经吃掉了,走到这里的 `*` 后面不会再跟 `*`。
      if (src[i] === '*' && src[i + 1] !== '*') {
        i++
        const l = left
        const r = unary()
        left = (v) => l(v) * r(v)
      } else if (src[i] === '/') {
        i++
        const l = left
        const r = unary()
        left = (v) => l(v) / r(v)
      } else if (i > 0 && /[\d.]/.test(src[i - 1]) && /[A-Za-zπ(]/.test(src[i] ?? '')) {
        // 隐式乘:只在「数字紧跟名字 / 左括号」时成立(中间没有空格),`2x`、`3(x+1)`、`2pi`
        const l = left
        const r = unary()
        left = (v) => l(v) * r(v)
      } else return left
    }
  }

  const add = (): Node => {
    let left = mul()
    for (;;) {
      if (eat('+')) {
        const l = left
        const r = mul()
        left = (v) => l(v) + r(v)
      } else if (eat('-')) {
        const l = left
        const r = mul()
        left = (v) => l(v) - r(v)
      } else return left
    }
  }

  if (!src.trim()) throw new PlotExprError('表达式是空的')
  const root = add()
  skip()
  if (i < src.length) {
    if (src[i] === ')') throw new PlotExprError(`${at()}:多了一个右括号`)
    throw new PlotExprError(`${at()}:看不懂 "${src.slice(i, i + 12)}"`)
  }
  return root
}
