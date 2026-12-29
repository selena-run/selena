// 给 Monaco 自带的 TS/JS Monarch 语法补一种 token:**函数名**(后面紧跟 `(` 的标识符)。
//
// 为什么要补:monaco-theme.ts 把 `--code-func` 挂在 `function` 这个 token 上,但 monaco-editor
// 0.56 的 typescript.js 只产出 `identifier` / `type.identifier` / `keyword`(它词表里那个
// "function" 是**关键字**列表的一项,不是 token 名)。结果是有 `--code-*` 的三套皮(点阵皮 /
// 倒影皮 / 手账皮)在 .ts/.js 里一个函数名都不着色,`--code-func` 是一支死 token ——
// 2026-12-08 手账皮真 app 截图采到 func 0 px 才发现。
//
// 做法:克隆语法、在 `common` 状态最前面插一条前瞻规则。**不改原对象** —— javascript.js 直接
// 复用 typescript.js 的同一个 tokenizer 对象,原地改会两种语言一起改两遍。
//   · 只认小写/`_`/`$`/`#` 开头:大写开头的是 `type.identifier`(`new Foo(`),原规则照旧。
//   · 关键字照旧走 `@keywords`(`if (` / `for (` / `function (` 不会被当成函数名)。
// Selena 皮走内建 vs/vs-dark,那两套主题里没有 `function` 规则,于是退回正文色 —— 像素不变。

type Rule = unknown
type Language = { tokenizer: Record<string, Rule[]>; [k: string]: unknown }

export const FUNC_CALL_RULE: Rule = [
  /#?[a-z_$][\w$]*(?=\s*\()/,
  { cases: { '@keywords': 'keyword', '@default': 'function' } }
]

export function withFunctionCalls<T extends Language>(language: T): T {
  const common = language.tokenizer.common
  if (!Array.isArray(common)) return language // 语法结构变了就原样放行,别把高亮整个弄坏
  return { ...language, tokenizer: { ...language.tokenizer, common: [FUNC_CALL_RULE, ...common] } }
}
