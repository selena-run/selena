// md 预览里点任务框改源文件(阶段 0)的两个纯函数。
//
// 这一份里最值钱的是末尾那条 ★:拿 **marked 真的渲染一遍**,数出来的 `<input type=checkbox>`
// 必须和 `taskMarks` 数出来的一样多。两边一旦对不上,渲染层那道数量闸就会把整篇打成只读
// —— 功能悄悄失效,而单独测 `taskMarks` 是看不出来的(它自己数得好好的)。

import { describe, it, expect } from 'vitest'
import { marked } from 'marked'
import { taskMarks, toggleTaskMark } from './md-task-toggle'

/** `src` 里第 n 个任务框的标记字符 —— 断言 offset 时比写死数字可读得多。 */
const markChars = (src: string): string[] => taskMarks(src).map((at) => src[at])

describe('taskMarks', () => {
  it('认出无序/有序/嵌套/引用里的任务框,顺序就是文档顺序', () => {
    const src = ['- [ ] 一', '- [x] 二', '  - [X] 嵌套', '', '1. [ ] 有序', '2) [x] 也是有序', '', '> - [ ] 引用里'].join('\n')
    expect(markChars(src)).toEqual([' ', 'x', 'X', ' ', 'x', ' '])
  })

  it('给的是标记字符本身的下标(两侧夹着方括号)', () => {
    const src = '- [ ] 一\n'
    const [at] = taskMarks(src)
    expect(src.slice(at - 1, at + 2)).toBe('[ ]')
  })

  it('front matter 里长得像任务框的 YAML 行不算(它渲染成代码块,DOM 里没有 checkbox)', () => {
    const src = '---\nitems:\n  - [x] yaml\n---\n\n- [ ] 真的\n'
    expect(taskMarks(src)).toEqual([src.indexOf('[ ]') + 1])
  })

  it('普通列表项、正文里的方括号都不算', () => {
    expect(taskMarks('- 普通\n- 也普通\n')).toEqual([])
    expect(taskMarks('一段话里写了 [ ] 和 [x]\n')).toEqual([])
    // GFM 要求方括号后**跟一个空白**才算任务框(marked 的 `/^\[[ xX]\] /`),行尾直接结束的不算。
    expect(taskMarks('- [x]\n')).toEqual([])
    // 方括号里只认 ` ` / `x` / `X`
    expect(taskMarks('- [o] 别的字\n')).toEqual([])
  })

  it('围栏代码块里的示例不算(少跳一行会让其后每个框都串位)', () => {
    const src = ['- [ ] 真的', '', '```md', '- [ ] 假的', '- [x] 也是假的', '```', '', '- [x] 又一个真的'].join('\n')
    expect(markChars(src)).toEqual([' ', 'x'])
  })

  it('~~~ 围栏、以及比开头更长的收尾都认', () => {
    const src = ['~~~', '- [ ] 假的', '~~~~', '', '- [ ] 真的'].join('\n')
    expect(markChars(src)).toEqual([' '])
  })

  it('info string 里带反引号的那一行不是围栏开头', () => {
    // 不判这一条的话,这一行会被当成围栏开头,从此**整篇**都被跳过。
    const src = ['正文里写 ```js 这样用``` 提一句', '', '- [ ] 还要能点'].join('\n')
    expect(markChars(src)).toEqual([' '])
  })

  it('没有收尾的围栏一直吃到文件末尾(宁可漏,不可串位)', () => {
    expect(taskMarks('```\n- [ ] 在没关的围栏里\n')).toEqual([])
  })

  it('空输入 / 没有换行结尾都不崩', () => {
    expect(taskMarks('')).toEqual([])
    expect(markChars('- [ ] 末行没有换行')).toEqual([' '])
  })
})

describe('toggleTaskMark', () => {
  it('空框勾上写小写 x,勾上的(含大写)取消成空格', () => {
    const src = '- [ ] 一\n- [x] 二\n- [X] 三\n'
    const [a, b, c] = taskMarks(src)
    expect(toggleTaskMark(src, a)).toBe('- [x] 一\n- [x] 二\n- [X] 三\n')
    expect(toggleTaskMark(src, b)).toBe('- [ ] 一\n- [ ] 二\n- [X] 三\n')
    expect(toggleTaskMark(src, c)).toBe('- [ ] 一\n- [x] 二\n- [ ] 三\n')
  })

  it('只动那一个字符,长度不变、别处一个字节都不改', () => {
    const src = '# 标题\n\n- [ ] 一\n\n正文 [ ] 不是框\n'
    const [at] = taskMarks(src)
    const next = toggleTaskMark(src, at) ?? '' // null 会让下面两条当场红,不需要再单断言一次
    expect(next).toHaveLength(src.length)
    expect([...src].filter((ch, i) => ch !== next[i])).toEqual([' '])
  })

  it('offset 对不上就返回 null —— 这是最后一道自检,不是"没事发生"', () => {
    const src = '- [ ] 一\n'
    expect(toggleTaskMark(src, 0)).toBeNull() // 行首的 `-`
    expect(toggleTaskMark(src, 2)).toBeNull() // `[` 本身
    expect(toggleTaskMark(src, 6)).toBeNull() // 正文
    expect(toggleTaskMark(src, -1)).toBeNull()
    expect(toggleTaskMark(src, 999)).toBeNull()
    expect(toggleTaskMark(src, 1.5)).toBeNull()
    expect(toggleTaskMark('', 1)).toBeNull()
    // 夹在方括号里但不是任务框的字符也不许动
    expect(toggleTaskMark('见 [o] 处\n', 3)).toBeNull()
  })

  it('翻两次回到原样', () => {
    const src = '  - [X] 嵌套的\n'
    const [at] = taskMarks(src)
    const once = toggleTaskMark(src, at) ?? ''
    // 大写 X 取消后再勾上写的是小写 x —— 只有这一处和原文不同(见 toggleTaskMark 的注释)。
    expect(toggleTaskMark(once, at)).toBe('  - [x] 嵌套的\n')
  })
})

// ★ 两边数出来的必须一样多 —— 对不上的表现是整篇静默变回只读。
describe('★ 和 marked 渲染出来的 checkbox 一一对应', () => {
  // 渲染层用的是同一套开关(shared/markdown.ts),这里就地设一次,别把那个模块拖进来
  // (它会顺带 import 一堆渲染期的东西)。
  marked.setOptions({ gfm: true, breaks: true })
  const count = (md: string): number => (marked.parse(md) as string).match(/<input[^>]*type="checkbox"/g)?.length ?? 0

  const CASES: Record<string, string> = {
    '扁平列表': '- [ ] 一\n- [x] 二\n- [ ] 三\n',
    '嵌套': '- [x] 父\n  - [ ] 子\n    - [x] 孙\n',
    '有序': '1. [ ] 一\n2. [x] 二\n',
    '引用里': '> - [ ] 一\n> - [x] 二\n',
    '和普通项混排': '- 普通\n- [ ] 任务\n- 又普通\n- [x] 任务\n',
    '代码块夹在中间': '- [ ] 前\n\n```sh\n- [ ] 示例\n```\n\n- [x] 后\n',
    '标题正文夹杂': '# 标题\n\n一段话,里面有 [ ] 这样的方括号。\n\n- [ ] 真框\n\n## 二级\n\n- [x] 又一个\n',
    '一个都没有': '# 只有标题\n\n一段话。\n'
  }

  for (const [name, md] of Object.entries(CASES)) {
    it(name, () => {
      expect(taskMarks(md)).toHaveLength(count(md))
    })
  }
})
