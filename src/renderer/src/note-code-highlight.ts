// 待办备注(MDXEditor)代码块的语法色接 `--hl-*`(2026-12-12)。
//
// MDXEditor 4.2.3 的代码块是 CodeMirror 6,主题在 plugins/codemirror/CodeMirrorEditor.js 里**写死**成
// cm6-theme-basic-light(白底 + Nord 浅色语法色),不给换。所以所有皮的夜篇里,备注代码块都是一块白板。
// 拿不掉它,只能叠一层:
//   · 这里再挂一个 highlighter,给每类 token 额外打上 `hl-<档>` 类名(档名 = `--hl-*` 的后缀,
//     和 code-highlight.ts 的 SCOPES 同一套口径)。CodeMirror 会把所有 highlighter 的类名叠在同一个
//     span 上,basicLight 自己那份(`.ͼN`,单类名)照旧在,颜色由 styles.css 里特异性更高的
//     `.tv-note … .hl-*` 规则盖掉;
//   · 底色 / 行号槽 / 选区 / 光标也在 styles.css 那段一起改(搜「备注代码块」)。
// 于是备注代码块和 md 预览、聊天里的 shiki 代码块吃的是同一张色表,换皮换明暗不用重建编辑器。
//
// 分类对着 SCOPES 抄。拿 lezer 的 tag 对 TextMate scope 不是一一对应的,两处有意的取舍:
//   · propertyName 留素色:JS 的成员访问(`a.b`,TextMate 里是 variable.other.property → 素色)和
//     JSON / CSS 的键(support.type.property-name → func)在 lezer 里是同一个 tag,分不开,按多数的 JS 走。
//   · meta 留素色:lezer 里它既是装饰器又是 shebang / 预处理行,只有前者在 SCOPES 里归 regexp。
// 还有一处是做不到:`const greet = (x) => …` 的 greet,TextMate 语法认得出「赋值成箭头函数」给 func 色,
// lezer 只知道它是个变量定义 —— 备注里它是素色,md 预览里是函数色。
import { syntaxHighlighting } from '@codemirror/language'
import { tagHighlighter, tags as t } from '@lezer/highlight'

const hl = tagHighlighter([
  { tag: t.comment, class: 'hl-comment' },
  // `=>` 在 lezer 里是 function(punctuation);TextMate 归 storage.type → keyword,md 预览里它是关键字色
  { tag: [t.keyword, t.bool, t.null, t.self, t.atom, t.tagName, t.function(t.punctuation)], class: 'hl-keyword' },
  { tag: [t.string, t.special(t.string), t.character, t.attributeValue], class: 'hl-string' },
  { tag: [t.regexp, t.escape, t.annotation], class: 'hl-regexp' },
  { tag: [t.number, t.unit, t.color, t.constant(t.name), t.constant(t.variableName)], class: 'hl-number' },
  { tag: [t.typeName, t.className, t.namespace, t.attributeName], class: 'hl-type' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], class: 'hl-func' },
  { tag: [t.punctuation, t.operator], class: 'hl-punct' },
  { tag: t.invalid, class: 'hl-invalid' },
  { tag: t.strong, class: 'hl-strong' },
  { tag: t.emphasis, class: 'hl-em' }
])

/**
 * 传给 `codeMirrorPlugin({ codeMirrorExtensions })`。**必须是模块级常量**:MDXEditor 把这个数组
 * 展开进 useEffect 的依赖(CodeMirrorEditor.js),每次渲染给新数组 = 每次渲染都销毁重建编辑器。
 */
export const NOTE_CM_EXTENSIONS = [syntaxHighlighting(hl)]
