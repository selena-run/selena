// md 预览里那些任务框(`- [ ] 写完`)点一下就改**源文件**的那半 —— 纯函数,不碰 DOM/IPC。
// 接线在 ui-shared.tsx 的 MarkdownView(`onEdit`),落盘走编辑器现成的 save/auto-save。
//
// 这是「预览页可编辑」的第一档(阶段 0)。整套的思路是**块级就地编辑**:每块记住自己在源
// markdown 里的字符区间,编辑时只替换那一段原文 —— 而不是把渲染出来的 HTML 反推回 markdown
// (turndown 那条路会把用户没碰过的字节也重写一遍:`*` 列表变 `-`、表格对齐被重排、front
// matter 丢失。在一个 git 仓库里那是灾难性的 diff 噪音)。任务框是这套映射最小的一格:
// 要改的只有 `[` 和 `]` 中间那**一个字符**。
//
// ── 为什么是逐行扫描,不是 marked 的 token 树 ──
// marked 的 token 只有 `raw`,没有绝对位置。顶层 token 还能靠 raw 累加算出来,但任务框大量
// 长在**嵌套**列表里,而 `item.tokens` 是**剥掉缩进之后**再解析的 —— 子 token 的 raw 拼起来
// 比 `item.raw` 短,累加立刻错位。而错一个字节就是往用户的文件里写乱码。
// 任务框的语法本身是**行级**的(GFM 只认列表项第一行开头的 `[ ] `),所以行扫描既够用又能逐条测。
//
// ── 宁可多跳过,不可少跳过 ──
// 扫描器对围栏代码块的判定故意放宽(任意缩进都当围栏开头)。多跳一行的后果是**漏掉**一个
// 任务框,而漏掉会被调用方那道「数量必须和 DOM 里的 checkbox 一样多」的闸挡成整篇只读 ——
// 用户看到的是"这份文件的框点不动",不是"点了一下改错了地方"。反过来少跳一行(把代码块里
// 的示例 `- [ ] x` 也算进来)会让**其后每一个**框的 offset 整体串位,而那是静默写坏文件。

import { frontmatterEnd } from '../../shared/markdown'

/**
 * 一行任务项的开头。GFM 的判定(marked 的 `/^\[[ xX]\] /`)要求方括号后面**跟一个空白**,
 * 所以这里的 lookahead 不含行尾 —— `- [x]` 单独一行在 marked 眼里不是任务框,只是字面文字。
 *
 * 前缀允许:缩进(嵌套)、`>`(引用里的任务框 marked 照样渲染成 checkbox)、有序标记 `1.` / `1)`。
 */
const TASK_RE = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?=[ \t])/

/** 围栏代码块的开头/结尾行(``` 或 ~~~,三个起)。缩进故意不限,理由见文件头「宁可多跳过」。 */
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/

/**
 * 源文本里每个任务框**标记字符**(`[` 和 `]` 之间那个 ` ` / `x`)的绝对下标,按文档顺序。
 *
 * 顺序这件事是调用方的地基:渲染出来的 `<input type="checkbox">` 在 DOM 里也是文档顺序,
 * 两边**按下标一一对应**。所以这里不能为了"稳"而排序或去重 —— 扫描顺序就是文档顺序。
 */
export function taskMarks(src: string): number[] {
  const out: number[] = []
  /** 当前所在围栏的开头(``` 或 ~~~ 那一串原样);null = 不在围栏里。 */
  let fence: string | null = null
  // 文件开头的 front matter 渲染成代码块、里面不出 checkbox(shared/markdown.ts),YAML 里一行
  // `  - [x] foo` 不能算进来 —— 判据用渲染那边同一个函数,从 front matter 之后开扫。
  const fmEnd = frontmatterEnd(src)
  let i = fmEnd < 0 ? 0 : fmEnd
  for (;;) {
    const nl = src.indexOf('\n', i)
    const line = src.slice(i, nl === -1 ? src.length : nl)
    const f = FENCE_RE.exec(line)
    if (fence !== null) {
      // 闭围栏:同一种字符、不短于开头那串、后面除空白外什么都没有(info string 只许出现在开头)。
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && /^[ \t\r]*$/.test(f[2])) fence = null
    } else if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      // ⚠️ 反引号围栏的 info string 里**不许有反引号**(CommonMark)—— 不判这一条的话,
      //    正文里一句 ```` ```js 是这样用的``` ```` 会被当成围栏开头,从此整篇都被当代码块跳过。
      fence = f[1]
    } else {
      const m = TASK_RE.exec(line)
      // m[0] 一定以 `[x]` 结尾(lookahead 不计长度),标记字符就在倒数第二个。
      if (m) out.push(i + m[0].length - 2)
    }
    if (nl === -1) return out
    i = nl + 1
  }
}

/**
 * 把 `at` 处的任务框标记翻一面,返回**新的整份源文本**;`at` 指的不是任务框就返回 null。
 *
 * null 不是"什么都没发生"的同义词,是**自检没过**:调用方拿到 null 必须把那个 checkbox 的
 * 视觉状态还原、并且什么都不写。offset 会不会和源文本对不上,这里是最后一道 —— 它不信任
 * 参数,自己去看 `at` 两侧是不是真的夹着一对方括号(整段理由在文件头)。
 *
 * 勾上一律写小写 `x`:GitHub / VSCode 自己也这么写,大写只在读的时候认(见 TASK_RE)。
 */
export function toggleTaskMark(src: string, at: number): string | null {
  if (!Number.isInteger(at) || at < 1 || at + 1 >= src.length) return null
  if (src[at - 1] !== '[' || src[at + 1] !== ']') return null
  const cur = src[at]
  const next = cur === ' ' ? 'x' : cur === 'x' || cur === 'X' ? ' ' : null
  if (next === null) return null
  return src.slice(0, at) + next + src.slice(at + 1)
}
