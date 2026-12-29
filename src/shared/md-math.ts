// 数学公式的**解析**(2026-12-17)。只给电脑端的聊天 / 秘书 / 方案 / 文件预览用,手机端不接
// (它没有 KaTeX,见 markdown.ts 的 buildProcessor)。
//
// 认哪几种写法(用户定的):
//   · `$$…$$` —— 块级(独占几行)和行内都认,remark-math 自带;
//   · `\(…\)` —— 行内,下面这个 micromark 扩展补的。模型写 LaTeX 很爱用这种;
//   · ```math 代码块 —— 不用解析,remark-rehype 本来就给它挂 `language-math`,渲染那一步一并认
//     (GitHub 也这么认)。
// **聊天那几处不认单个 `$`**(`singleDollarTextMath: false`):中文回答里「$5 到 $10」这种价钱写法
// 太常见,一对单 `$` 当公式会把中间那段吃掉 —— 和单 `~` 不当删除线是同一个道理。模型那边由提示词
// 引到 `\(…\)`(agent-system-prompt.ts 的 DIAGRAM_RULE)。
// **md 文件预览认单个 `$`**(`{ singleDollar: true }`,2026-12-17 用户定):仓库里的 md 是写给
// GitHub 看的,GitHub 认 `$x$`、不认 `\(…\)`;预览跟它对齐。价钱写法另用 pandoc 的判据挡掉
// (`dropPriceLikeMath`):开头 `$` 后面、收尾 `$` 前面不能是空白,收尾 `$` 后面不能紧跟数字。
//   · `` $`…`$ ``(美元 + 反引号,GitHub / GitLab 都认的行内写法)—— 两档都认,见 `dollarBacktickMath`。
//     它没有价钱歧义(反引号夹在中间),所以聊天那档也开。
//
// 解析出来是 mdast 的 `math` / `inlineMath`,到 hast 是
//   `<pre><code class="language-math math-display">` / `<code class="language-math math-inline">`
// —— 还是代码的样子。真正画成公式是渲染层懒加载 KaTeX 之后的事(renderer/src/math-render.ts):
// 没加载完、或者 KaTeX 认不出来,看到的是 TeX 源码,不是一块空白。
import remarkMath from 'remark-math'
import type { Processor } from 'unified'
import type { Root, Text } from 'mdast'
import type { InlineMath } from 'mdast-util-math'
import { visit } from 'unist-util-visit'
import type { Code, Construct, Effects, State, TokenizeContext } from 'micromark-util-types'

// token 名和 micromark-extension-math 的 mathText 构造**逐字一样** —— mdast-util-math 的 fromMarkdown 按名字认。
// 那个包往 TokenTypeMap 里合并了这几个名字,但它不是这儿的直接依赖,所以本地断言一次。
type Tok = Parameters<Effects['enter']>[0]
const MATH_TEXT = 'mathText' as Tok
const MATH_SEQ = 'mathTextSequence' as Tok
const MATH_DATA = 'mathTextData' as Tok

const BACKSLASH = 92
const PAREN_OPEN = 40
const PAREN_CLOSE = 41

/**
 * `\(…\)` → 和 `$$…$$` 行内一样的 token(`mathText` / `mathTextSequence` / `mathTextData`),
 * 于是 mdast-util-math 的 fromMarkdown 原样接得住,不用另写一份建树逻辑。
 *
 * 规则(刻意从严,宁可不认也别误吃正文):
 *   · 必须在同一行内收尾 —— 跨行的不认,原样是字(`\(` 照 CommonMark 是转义,显示成 `(`);
 *   · 里面的 `\x` 两个字符一起吃掉,所以 `\\)`(TeX 的换行 + 一个括号)不会被当成收尾;
 *   · 空的 `\(\)` 不认;
 *   · 前面再有一个 `\`(`\\(`)时根本走不到这儿:那个 `\` 先被 CommonMark 的字符转义吃掉了。
 *
 * micromark 合并扩展时,扩展的构造排在内置构造**前面**先试 —— 所以它能抢在 characterEscape
 * 把 `\(` 吃成 `(` 之前;认不出来就 nok,characterEscape 照常接手。
 */
const mathParen: Construct = {
  name: 'mathParenText',
  tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
    let empty = true
    const start: State = (code: Code) => {
      if (code !== BACKSLASH) return nok(code)
      effects.enter(MATH_TEXT)
      effects.enter(MATH_SEQ)
      effects.consume(code)
      return open
    }
    const open: State = (code: Code) => {
      if (code !== PAREN_OPEN) return nok(code)
      effects.consume(code)
      effects.exit(MATH_SEQ)
      return between
    }
    // 在公式里、还没开 data token 的位置(刚开头,或者刚吃完一个 `\x`)。
    const between: State = (code: Code) => {
      if (code === null || code < 0) return nok(code) // 文件尾 / 换行(micromark 的行尾码是负数)
      if (code === BACKSLASH) return backslash(code)
      effects.enter(MATH_DATA)
      return data(code)
    }
    const data: State = (code: Code) => {
      if (code === null || code < 0) return nok(code)
      if (code === BACKSLASH) {
        effects.exit(MATH_DATA)
        return backslash(code)
      }
      empty = false
      effects.consume(code)
      return data
    }
    // 看见 `\`:后面是 `)` 就收尾,否则 `\x` 两个字一起算公式内容。
    const backslash: State = (code: Code) => {
      return effects.check({ tokenize: closeAhead, partial: true }, close, escaped)(code)
    }
    const close: State = (code: Code) => {
      if (empty) return nok(code)
      effects.enter(MATH_SEQ)
      effects.consume(code) // `\`
      return closeParen
    }
    const closeParen: State = (code: Code) => {
      effects.consume(code) // `)`
      effects.exit(MATH_SEQ)
      effects.exit(MATH_TEXT)
      return ok
    }
    const escaped: State = (code: Code) => {
      effects.enter(MATH_DATA)
      effects.consume(code) // `\`
      return escapedNext
    }
    const escapedNext: State = (code: Code) => {
      if (code === null || code < 0) return nok(code)
      empty = false
      effects.consume(code)
      effects.exit(MATH_DATA)
      return between
    }
    return start
  }
}

/** `\` 后面紧跟 `)` 吗(只看不吃)。 */
function closeAhead(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
  return (code: Code) => {
    if (code !== BACKSLASH) return nok(code)
    effects.enter(MATH_SEQ)
    effects.consume(code)
    return (next: Code) => {
      if (next !== PAREN_CLOSE) return nok(next)
      effects.consume(next)
      effects.exit(MATH_SEQ)
      return ok(next)
    }
  }
}

/** inlineMath 节点,数据挂法和 mdast-util-math 的 enterMathText / exitMathText 一字不差(hChildren 才是真正进 hast 的那份)。 */
function inlineMathNode(value: string, position: InlineMath['position']): InlineMath {
  return {
    type: 'inlineMath',
    value,
    position,
    data: { hName: 'code', hProperties: { className: ['language-math', 'math-inline'] }, hChildren: [{ type: 'text', value }] }
  }
}

/** `` `x` `` / ``` ``x`` ``` 这种反引号包着的,取里面(两头空白去掉,KaTeX 也不在乎);不是就 null。 */
function unwrapBackticks(s: string): string | null {
  const m = /^(`+)([\s\S]*?[^`][\s\S]*?)\1$/.exec(s)
  return m ? m[2].trim() : null
}

/**
 * 单个 `$` 配出来的行内公式(只在 `singleDollar` 那一档出现):
 *   ① 源码是 `` $`…`$ `` → 剥掉反引号,留里面的 TeX(不剥的话两个反引号也进了 KaTeX);
 *   ② 否则**像价钱**的退回原文。
 *
 * ② 的判据照 pandoc 的 `tex_math_dollars`:开头 `$` 后面是空白、收尾 `$` 前面是空白、或者收尾 `$`
 * 后面紧跟数字 —— 有一条就不是公式。「$5 到 $10」配出来的是 `$5 到 $`(收尾前是空格)→ 退回。
 *
 * ⚠️ 必须看**源码**,不能看节点的 value:micromark 和行内代码一样,两头各有一个空格时会剥掉
 *   (`$ y $` 的 value 是 `y`)。`$$…$$` / `\(…\)` 也是 inlineMath,按源码开头两个字排除。
 * ⚠️ 退回的是一整段**纯文字**:夹在里面的 markdown(`$5 **便宜** $10` 的加粗)不会再解析 ——
 *   要重解析就得在分词阶段判,micromark-extension-math 没留这个口子,这点代价认了。
 * 拿不到源码(调用方 runSync 没把原文递进来)时什么都不做 —— `shared/markdown.ts` 的 `run()` 会递。
 */
function dropPriceLikeMath(tree: Root, src: string | null): void {
  if (src === null) return
  visit(tree, 'inlineMath', (node, index, parent) => {
    const a = node.position?.start.offset
    const b = node.position?.end.offset
    if (a === undefined || b === undefined || !parent || index === undefined) return
    const raw = src.slice(a, b)
    if (raw.startsWith('$$') || !raw.startsWith('$')) return
    const inner = raw.slice(1, -1)
    const tex = inner.startsWith('`') ? unwrapBackticks(node.value) : null
    if (tex !== null) {
      parent.children.splice(index, 1, inlineMathNode(tex, node.position))
      return
    }
    if (!/^\s|\s$/.test(inner) && !/^\d/.test(src.charAt(b))) return
    const text: Text = { type: 'text', value: raw, position: node.position }
    parent.children.splice(index, 1, text)
  })
}

/**
 * `` $`…`$ `` 在**不认单个 `$`** 的那档(聊天)里被解析成「文字 `$` + 行内代码 + 文字 `$`」—— 这里把三段
 * 并回一个 inlineMath。文件预览那档大多数已经在 ① 里处理掉了,剩下的是价钱判据退回之后才露出来的
 * (`价格 $5 和 $`x`$`:`$5 和 $` 先配成一对被退回,后面才是这个形状),所以两档都跑、排在 ② 后面。
 *
 * 判据:行内代码**紧贴**前一段文字末尾的 `$` 和后一段文字开头的 `$`(位置相连);`$` 前面是 `\`
 * (作者转义了,想要字面 `$`)就不认 —— 这一条要看源码,拿不到源码时放过。
 */
function dollarBacktickMath(tree: Root, src: string | null): void {
  visit(tree, 'inlineCode', (node, index, parent) => {
    if (!parent || index === undefined || index === 0) return
    const prev = parent.children[index - 1]
    const next = parent.children[index + 1]
    if (prev?.type !== 'text' || next?.type !== 'text') return
    if (!prev.value.endsWith('$') || prev.value.endsWith('$$') || !next.value.startsWith('$') || next.value.startsWith('$$')) return
    const a = node.position?.start.offset
    const b = node.position?.end.offset
    if (a === undefined || b === undefined) return
    if (prev.position?.end.offset !== a || next.position?.start.offset !== b) return
    if (src !== null && (src.charAt(a - 1) !== '$' || src.charAt(b) !== '$' || src.charAt(a - 2) === '\\')) return
    const start = prev.position.end
    const end = next.position.start
    const math = inlineMathNode(node.value, {
      start: { line: start.line, column: start.column - 1, offset: a - 1 },
      end: { line: end.line, column: end.column + 1, offset: b + 1 }
    })
    prev.value = prev.value.slice(0, -1)
    prev.position.end = math.position!.start
    next.value = next.value.slice(1)
    next.position.start = math.position!.end
    const repl = [...(prev.value ? [prev] : []), math, ...(next.value ? [next] : [])]
    parent.children.splice(index - 1, 3, ...repl)
    return index - 1 + repl.length
  })
}

/**
 * unified 插件:remark-math + `\(…\)` + `` $`…`$ ``。remark-math 和 `\(` 构造各管各的起始字符,顺序无所谓。
 * `singleDollar`:md 文件预览那一档开,认单个 `$`(带价钱防护);聊天那几处不开(见文件头)。
 */
export function remarkMathDesktop(this: Processor, opts?: { singleDollar?: boolean }): (tree: Root, file: { value?: unknown }) => void {
  const single = opts?.singleDollar === true
  remarkMath.call(this, { singleDollarTextMath: single })
  const data = this.data()
  const list = (data.micromarkExtensions ??= [])
  list.push({ text: { [BACKSLASH]: mathParen } })
  return (tree, file) => {
    const src = typeof file.value === 'string' ? file.value : null
    if (single) dropPriceLikeMath(tree, src)
    dollarBacktickMath(tree, src)
  }
}
