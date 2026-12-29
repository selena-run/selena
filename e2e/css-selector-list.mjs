// 选择器列表的切分 + `:is()` / `:where()` 展开 —— 给纯解析 CSS 的探针用(skin-contrast-static-probe)。
//
// 为什么单拎出来:那支探针原来用 `sel.split(',')` 切选择器列表,不管括号层级。
// `:root[data-skin='x'] :is(.a, .b)` 会被切成 `…:is(.a` 和 `.b)` 两截废选择器,哪个都并不到基座的
// `.a` / `.b` 上 —— 皮肤里用 `:is()` 写的覆盖,探针一律看不见,照旧按基座报红。手账皮因此立过
// 一条"覆盖不许用 :is() 打包"的绕行规矩(手账皮插件的 CSS 那段注释)。2026-12-09 在副本里复现过:
// 倒影皮用 `:is()` 把 `.titlebar__badge-dot` 改成黑字白底,探针照报 3.84;同一条写成普通
// 选择器,探针当场报「已经不上榜」。
//
// ⚠️ 展开是**文本替换**,不是选择器引擎:
//   · `A :is(x, y) B` ⇒ `A x B`、`A y B` —— `:is()` 前面是空格(独占一个复合选择器)时,语义完全一致;
//   · `A:is(.x, [y])` ⇒ `A.x`、`A[y]` —— 贴在复合选择器上、备选项都是类/属性/伪类时也一致;
//   · 贴着写、而备选项以标签名开头或者自己带组合符(`.a:is(div, .b > .c)`)时,拼出来的东西语义不对
//     ⇒ **不展开,原样留着**(匹配不上任何东西,等于修之前的状态,不会更坏)。
//   `:not()` / `:has()` 不展开 —— 前者是取反,后者匹配的不是这个元素;它们只需要切分时别被切开。

/** 在深度 0 的逗号处切开。圆括号/方括号/引号里的逗号不算。 */
export function splitSelectorList(s) {
  const out = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === ',' && depth === 0) {
      out.push(s.slice(start, i))
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out.map((x) => x.trim()).filter(Boolean)
}

/** 从 `open`(指向 `(`)找到配对的 `)`,返回它的下标;找不到返回 -1。 */
function matchParen(s, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return i
  }
  return -1
}

const COMBINATOR = /[\s>+~]/

/** 一条复杂选择器(不含顶层逗号)里的 `:is()` / `:where()` 全部展开成平铺的选择器。 */
export function expandIs(sel) {
  const m = /:(?:is|where)\(/i.exec(sel)
  if (!m) return [sel]
  const open = m.index + m[0].length - 1
  const close = matchParen(sel, open)
  if (close < 0) return [sel]
  const head = sel.slice(0, m.index)
  const tail = sel.slice(close + 1)
  const alts = splitSelectorList(sel.slice(open + 1, close))
  // 贴在前一个复合选择器上(前面不是空白/组合符,也不在开头)⇒ 备选项要能直接拼上去。
  const attached = head.length > 0 && !COMBINATOR.test(head[head.length - 1])
  if (attached) {
    const unsafe = alts.some((a) => /^[a-z*|]/i.test(a) || splitTopLevel(a).some((ch) => COMBINATOR.test(ch)))
    if (unsafe) return [sel]
  }
  return alts.flatMap((a) => expandIs(head + a + tail))
}

/** 把字符串拆成「深度 0 的单个字符」列表,括号/引号里的整体跳过 —— 只为判断顶层有没有组合符。 */
function splitTopLevel(s) {
  const out = []
  let depth = 0
  let quote = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0) out.push(ch)
  }
  return out
}

/** 选择器列表 ⇒ 平铺的单条选择器(切分 + 展开)。探针拿它替掉 `sel.split(',')`。 */
export function flattenSelectorList(s) {
  return splitSelectorList(s).flatMap(expandIs)
}
