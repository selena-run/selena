// 草稿纸里算一个式子 —— 数字、+ - * / %、** 和括号,自己拆自己算。
//
// 不交给 JS 去求值:打包版的 CSP 是 `script-src 'self'`,`Function` / `eval` 在那儿一律抛错,单测和
// dev 里却都好好的。自己拆也就不存在「把纸上的字当代码跑」这回事。
//
// 优先级照数学和 JS:乘除高于加减,** 最高而且从右往左。有两种读法的不猜。

const TOKEN = /\s*(\d+(?:\.\d*)?|\.\d+|\*\*|[-+*/%()])/y

const UNKNOWN = '只算数字和 + - * / % ** ( ),别的字符认不出来'
const BROKEN = '这个表达式解析不了'
const TWO_WAYS = '负号和 ** 连着写有两种读法,先加上括号'

/** 算出来的数;算不了给一句为什么。 */
export function calc(src: string): number | string {
  const toks: string[] = []
  TOKEN.lastIndex = 0
  for (const text = src.trimEnd(); TOKEN.lastIndex < text.length; ) {
    const m = TOKEN.exec(text)
    if (!m) return UNKNOWN
    toks.push(m[1])
  }

  let i = 0
  const eat = (...ops: string[]): string | null => (ops.includes(toks[i]) ? toks[i++] : null)
  const atom = (): number => {
    if (eat('(')) {
      const v = sum()
      if (!eat(')')) throw new Error(BROKEN)
      return v
    }
    const n = Number(toks[i++] ?? NaN)
    if (Number.isNaN(n)) throw new Error(BROKEN)
    return n
  }
  const signed = (after = false): number => {
    const sign = eat('+', '-')
    if (sign) return sign === '-' ? -signed(true) : signed(true)
    const base = atom()
    if (!eat('**')) return base
    if (after) throw new Error(TWO_WAYS)
    return base ** signed()
  }
  const product = (): number => {
    let v = signed()
    for (let op = eat('*', '/', '%'); op; op = eat('*', '/', '%')) {
      const r = signed()
      v = op === '*' ? v * r : op === '/' ? v / r : v % r
    }
    return v
  }
  const sum = (): number => {
    let v = product()
    for (let op = eat('+', '-'); op; op = eat('+', '-')) v = op === '+' ? v + product() : v - product()
    return v
  }

  try {
    const v = sum()
    if (i < toks.length) return BROKEN
    return Number.isFinite(v) ? v : '算出来的不是一个有限的数'
  } catch (e) {
    // 括号套得太深会撑爆调用栈,那句英文别念给人听。
    return e instanceof RangeError ? BROKEN : (e as Error).message
  }
}
