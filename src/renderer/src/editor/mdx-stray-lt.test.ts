// mdx-stray-lt.ts 的判据。解析扩展照抄 MDXEditor corePlugin 的 MDX 那组(mdxJsx() + mdxMd()),
// 接线(真的在 realm 里接住报错、光打开不落盘)见 e2e/labs/_note-mdx-lt-probe.mjs。
import { describe, expect, it } from 'vitest'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { mdxJsx } from 'micromark-extension-mdx-jsx'
import { mdxMd } from 'micromark-extension-mdx-md'
import { mdxJsxFromMarkdown, mdxJsxToMarkdown } from 'mdast-util-mdx-jsx'
import { toMarkdown } from 'mdast-util-to-markdown'
import type { Root } from 'mdast'
import { culpritLt, escapeStrayLt, notesAutolink } from './mdx-stray-lt'

const parseTree = (md: string): Root => fromMarkdown(md, { extensions: [mdxJsx(), mdxMd()], mdastExtensions: [mdxJsxFromMarkdown()] })
const parse = (md: string): void => void parseTree(md)
const fix = (md: string): string | null => escapeStrayLt(md, parse)

describe('解析得了的原样返回', () => {
  it.each(['普通一段', '<b>粗</b> 和 <u>下划线</u> 和 H<sub>2</sub>O', '代码 `a<b` 和\n\n```ts\nconst x: Array<T> = []\n```', '已转义 x\\<3', ''])('%j', (md) => {
    expect(fix(md)).toBe(md)
  })
})

describe('只给闯祸的 `<` 补反斜杠', () => {
  it.each([
    ['延迟 x<3 毫秒', '延迟 x\\<3 毫秒'],
    ['见 <https://a.com>', '见 \\<https://a.com>'],
    ['泛型 Array<T> 不在代码里', '泛型 Array\\<T> 不在代码里'],
    ['<T>\n\n段', '\\<T>\n\n段'],
    ['列表\n\n- 项 a<b\n- 二', '列表\n\n- 项 a\\<b\n- 二'],
    ['| a | b |\n|---|---|\n| 1 | b<c |', '| a | b |\n|---|---|\n| 1 | b\\<c |'],
    ['a <b>x', 'a \\<b>x'],
    // 多处:每处各补一个,合法的标签和代码里的 `<` 不动
    ['x<3 与 <b>粗</b> 与 `y<4` 与 Array<T> 与 <https://a.com>', 'x\\<3 与 <b>粗</b> 与 `y<4` 与 Array\\<T> 与 \\<https://a.com>'],
    // 第二行开始才出事:行列换算对
    ['第一行\n第二行 Map<K, V> 尾', '第一行\n第二行 Map\\<K, V> 尾']
  ])('%j', (md, want) => {
    expect(() => parse(md)).toThrow() // 前提:原文确实打不开
    expect(fix(md)).toBe(want)
  })
  it('合法标签的 `<u>` 仍是 JSX 元素,不是被一起转义成文字', () => {
    const t = parseTree(fix('x<3 和 <u>下划线</u>') as string)
    expect(JSON.stringify(t)).toContain('"mdxJsxTextElement"')
  })
})

describe('culpritLt', () => {
  it('往回找时跳过已经转义的 `\\<`(否则补成 `\\\\<`,反斜杠自己被转义、`<` 又露出来)', () => {
    expect(culpritLt('a<b \\<c', { place: { offset: 6 } })).toBe(1)
    expect(culpritLt('a\\\\<b', { place: { offset: 4 } })).toBe(3) // 两个反斜杠 = 字面反斜杠,`<` 没被转义
  })
})

describe('修不好就放手', () => {
  it('解析错误不是 `<` 引起的、找不到 `<`:返回 null', () => {
    const boom = (): void => {
      throw Object.assign(new Error('x'), { place: { offset: 3 } })
    }
    expect(escapeStrayLt('abcdef', boom)).toBeNull()
  })
  it('补了也没进展:到步数上限返回 null,不死循环', () => {
    const always = (): void => {
      throw Object.assign(new Error('x'), { place: { offset: 100 } })
    }
    const calls = { n: 0 }
    const counting = (): void => {
      calls.n++
      always()
    }
    expect(escapeStrayLt('a<'.repeat(20), counting, 5)).toBeNull()
    expect(calls.n).toBe(6)
  })
})

// 编辑器里实际的那组:core 的 mdxJsx()+mdxMd(),再加本插件 init 里挂的 notesAutolink(排在后面 = 先试)
describe('尖括号链接(notesAutolink)', () => {
  const ext = [mdxJsx(), mdxMd(), notesAutolink]
  const tree = (md: string): Root => fromMarkdown(md, { extensions: ext, mdastExtensions: [mdxJsxFromMarkdown()] })
  const fixed = (md: string): string | null =>
    escapeStrayLt(md, (m) => void tree(m))

  it.each([
    ['见 <https://a.com/x?y=1> 尾', 'https://a.com/x?y=1'],
    ['邮件 <a@b.com>', 'mailto:a@b.com']
  ])('%j 解析成链接,不再需要补反斜杠', (md, url) => {
    expect(fixed(md)).toBe(md)
    const t = JSON.stringify(tree(md))
    expect(t).toContain('"type":"link"')
    expect(t).toContain(JSON.stringify(url))
  })

  it('存回去仍是 `<url>`:原文不变(要靠 resourceLink:false 盖过 mdxJsxToMarkdown 的 true)', () => {
    const md = '见 <https://a.com/x> 尾\n'
    // 选项和编辑器导出时一样摆:扩展在 extensions 里,插件拨的选项摊在外面
    expect(toMarkdown(tree(md), { extensions: [mdxJsxToMarkdown()], resourceLink: false })).toBe(md)
    // 对照:不拨回去就被改写成 [url](url) —— 这条证明上面那条不是白绿
    expect(toMarkdown(tree(md), { extensions: [mdxJsxToMarkdown()] })).toBe('见 [https://a.com/x](https://a.com/x) 尾\n')
  })

  it('标签照旧是标签,`x<3` 照旧要补反斜杠', () => {
    expect(JSON.stringify(tree('<u>下</u> 和 <b>粗</b>'))).toContain('"mdxJsxTextElement"')
    expect(fixed('x<3 和 <https://a.com>')).toBe('x\\<3 和 <https://a.com>')
  })
})
