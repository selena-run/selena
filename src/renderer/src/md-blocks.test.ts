// @vitest-environment jsdom
//
// 块级就地编辑的地基(md-blocks.ts)。jsdom 是为了 `alignBlocks` —— 它要把 token 和真的
// 解析出来的 DOM 对上;这份测试一个像素都不看,不需要布局。
//
// 末尾那条 ★ 是最值钱的:拿**本仓所有 .md** 真渲染一遍,量"能块编辑的文档占多少"。
// 这个数掉下去是静默的 —— 功能不会报错,只是越来越多文档双击没反应。

import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import DOMPurify from 'dompurify'
import { parseMarkdown } from '../../shared/markdown-desktop'
import {
  blockSpans,
  alignBlocks,
  blockText,
  replaceBlock,
  removeBlock,
  moveBlock,
  insertBlock,
  tableCells,
  tableRegions,
  replaceCell,
  listItems,
  replaceItem,
  spanShift,
  type BlockSpan,
  type CellSpan
} from './md-blocks'

/** 走**真实那条渲染链路**(marked → DOMPurify),不是手搓 HTML —— 对齐验的就是这两者的关系。 */
function render(src: string): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = DOMPurify.sanitize(parseMarkdown(src, true))
  return host
}

/** 这两个是「本该成功」的那一侧 —— 失败当场报出来,比在每个断言后面挂一个 `!` 清楚。 */
function spansOf(src: string): BlockSpan[] {
  const spans = blockSpans(src)
  expect(spans, '这份靶子的自检不该失败').not.toBeNull()
  return spans ?? []
}
function elsOf(host: Element, spans: BlockSpan[]): HTMLElement[] {
  const els = alignBlocks(host, spans)
  expect(els, '这份靶子该对得上').not.toBeNull()
  return els ?? []
}
function mustQuery(root: ParentNode, sel: string): Element {
  const el = root.querySelector(sel)
  expect(el, `没找到 ${sel}`).toBeTruthy()
  return el ?? document.createElement('div')
}

const MD = ['# 标题', '', '第一段。', '', '- 一', '- 二', '', '> 引用', '', '```js', 'const a = 1', '```', '', '| a | b |', '| - | - |', '| 1 | 2 |', ''].join('\n')

describe('blockSpans', () => {
  it('切出每个顶层块,区间就是原文里的那一段', () => {
    const spans = spansOf(MD)
    expect(spans.map((s) => s.type)).toEqual(['heading', 'paragraph', 'list', 'blockquote', 'code', 'table'])
    // 逐块回切必须还原成原文的片段(这是整套映射的地基)。
    // ⚠️ 块**之间的空行不属于任何块** —— marked 把它切成独立的 space token,而 space 被跳过。
    //    所以这些区间是首尾相接但**不铺满**文档的,replaceBlock 也因此不必替人保管那些空行。
    //    标题连自己那个换行都不含(它也归 space),段落则会把尾部空行吃进 raw —— 两种都有,
    //    所以 replaceBlock 必须原样保留块尾那一截,不能自己补换行。
    expect(MD.slice(spans[0].start, spans[0].end)).toBe('# 标题')
    expect(blockText(MD, spans[1])).toBe('第一段。')
    expect(blockText(MD, spans[4])).toBe('```js\nconst a = 1\n```')
  })

  it('区间顺序递增、互不重叠(中间允许有不属于任何块的空行)', () => {
    const spans = spansOf(MD)
    let at = 0
    for (const s of spans) {
      expect(s.start).toBeGreaterThanOrEqual(at) // 不重叠;`>` 的那部分就是块间空行
      expect(s.end).toBeGreaterThan(s.start)
      at = s.end
    }
    expect(at).toBeLessThanOrEqual(MD.length)
  })

  it('空输入 = 没有块,不是自检失败', () => {
    expect(blockSpans('')).toEqual([])
  })

  it('HTML 注释不算块(它在 DOM 里不是元素)', () => {
    const spans = spansOf('<!-- 留个注 -->\n\n正文。\n')
    expect(spans.map((s) => s.type)).toEqual(['paragraph'])
  })

  it('★ <details> 开合之间不管夹几个 token,揉成一个 details 块(2026-09-30 之前这里是整篇放弃)', () => {
    const src = ['<details><summary>收起来</summary>', '', '里面一段。', '', '</details>', '', '外面一段。', ''].join('\n')
    const spans = blockSpans(src)
    expect(spans).not.toBeNull()
    expect(spans?.map((s) => s.type)).toEqual(['details', 'paragraph'])
    // 这一块的区间盖住整个 <details>…</details>,不含后面那段外面的
    expect(spans?.[0].end).toBe(src.indexOf('</details>') + '</details>'.length)
  })

  it('★ 文件开头的 front matter 是一块(连着后面的空行),渲染出来的 pre 和它对得上', () => {
    const src = '---\ntitle: x\n---\n\n# 标题\n\n一段。\n'
    const spans = spansOf(src)
    expect(spans.map((s) => s.type)).toEqual(['frontmatter', 'heading', 'paragraph'])
    expect(blockText(src, spans[0])).toBe('---\ntitle: x\n---')
    const els = elsOf(render(src), spans)
    expect(els.map((e) => e.tagName)).toEqual(['PRE', 'H1', 'P'])
    expect(els[0].classList.contains('md-frontmatter')).toBe(true)
  })

  it('改 front matter 只换那一段,后面的字节不动', () => {
    const src = '---\ntitle: x\n---\n\n正文。\n'
    const span = spansOf(src)[0]
    expect(replaceBlock(src, span, '---\ntitle: y\n---')).toBe('---\ntitle: y\n---\n\n正文。\n')
  })

  it('front matter 只能待在开头:把它往下挪、或者往它上面插一块,都被结构自检拒掉', () => {
    const src = '---\ntitle: x\n---\n\n一段。\n'
    const spans = spansOf(src)
    expect(moveBlock(src, spans, 0, 1)).toBeNull()
    expect(moveBlock(src, spans, 1, -1)).toBeNull()
    expect(insertBlock(src, spans, 0, -1)).toBeNull()
    expect(removeBlock(src, spans, 0)).toBe('一段。\n')
  })

  it('<details> 开合同在一个 token 里(同一行,中间没有块级内容)也是 details 块', () => {
    const src = '<details><summary>x</summary>内容</details>\n\n外面一段。\n'
    expect(blockSpans(src)?.map((s) => s.type)).toEqual(['details', 'paragraph'])
  })

  it('嵌套 <details>:内层的收尾不会把外层提前收掉', () => {
    const src = [
      '<details><summary>外层</summary>',
      '',
      '<details><summary>内层</summary>',
      '',
      '里面。',
      '',
      '</details>',
      '',
      '</details>',
      ''
    ].join('\n')
    const spans = blockSpans(src)
    expect(spans?.map((s) => s.type)).toEqual(['details'])
    expect(spans?.[0].end).toBe(src.length)
  })

  it('没等到匹配的 </details> ⇒ 整篇放弃(结构没兜住,不猜)', () => {
    const src = '<details><summary>没收尾</summary>\n\n里面一段。\n'
    expect(blockSpans(src)).toBeNull()
  })

  it('居中的 <p align>(README 页眉)是一个段落块,和渲染出来的 P 对得上', () => {
    const head = '<p align="center">\n  <a href="https://example.com"><img src="a.svg" width="880" alt="x"></a><br>\n  <b>说明</b>\n</p>'
    const src = `${head}\n\n---\n\n正文。\n`
    const spans = spansOf(src)
    expect(spans.map((s) => s.type)).toEqual(['paragraph', 'hr', 'paragraph'])
    expect(blockText(src, spans[0])).toBe(head)
    expect(elsOf(render(src), spans).map((e) => e.tagName)).toEqual(['P', 'HR', 'P'])
  })

  it.each([
    ['里面有块级标签', '<p align="center"><div>x</div></p>'],
    ['一个 token 里两个 <p>', '<p>一</p>\n<p>二</p>'],
    ['没收尾', '<p align="center">\n一段'],
    ['收尾后面还有字', '<p>一</p> 二'],
    ['别的容器', '<div align="center">x</div>']
  ])('<p> 认不准的几种照旧整篇放弃:%s', (_, html) => {
    expect(blockSpans(`${html}\n\n正文。\n`)).toBeNull()
  })
})

describe('alignBlocks', () => {
  it('每个块对上一个顶层元素', () => {
    const spans = spansOf(MD)
    const els = elsOf(render(MD), spans)
    expect(els.map((e) => e.tagName)).toEqual(['H1', 'P', 'UL', 'BLOCKQUOTE', 'PRE', 'TABLE'])
  })

  it('mermaid 后处理把 <pre> 换成了 div.md-mermaid ⇒ 照样对得上', () => {
    const src = '# 图\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n收尾。\n'
    const spans = spansOf(src)
    const host = render(src)
    // 真实后处理做的两件事(mermaid-blocks.ts):pre.replaceWith(div.md-mermaid)
    const pre = mustQuery(host, 'pre')
    const wrap = document.createElement('div')
    wrap.className = 'md-mermaid'
    pre.replaceWith(wrap)
    const els = elsOf(host, spans)
    expect(els.map((e) => e.tagName)).toEqual(['H1', 'DIV', 'P'])
  })

  it('图画不出来时插在 pre 前面的那条提示不算一块', () => {
    const src = '```mermaid\nflowchart LR\n  A --> B\n```\n\n收尾。\n'
    const spans = spansOf(src)
    const host = render(src)
    const tip = document.createElement('div')
    tip.className = 'md-mermaid-err'
    mustQuery(host, 'pre').before(tip)
    expect(alignBlocks(host, spans)).not.toBeNull()
  })

  it('$$ 公式块(marked 不认,lex 成段落)按 code 对上;KaTeX 排好换成 div.md-math 也对得上', () => {
    const src = '前一段。\n\n$$\nE=mc^2\n$$\n\n行内 $$a+b$$ 一段。\n'
    const spans = spansOf(src)
    expect(spans.map((s) => s.type)).toEqual(['paragraph', 'code', 'paragraph'])
    const host = render(src)
    expect(elsOf(host, spans).map((e) => e.tagName)).toEqual(['P', 'PRE', 'P'])
    const wrap = document.createElement('div')
    wrap.className = 'md-math md-math--display'
    mustQuery(host, 'pre').replaceWith(wrap)
    const tip = document.createElement('div')
    tip.className = 'md-math-err'
    wrap.before(tip)
    expect(elsOf(host, spans).map((e) => e.tagName)).toEqual(['P', 'DIV', 'P'])
  })

  it('> [!NOTE] 提示块渲染成 div.markdown-alert,对得上;普通引用块照旧是 BLOCKQUOTE', () => {
    const src = '> [!NOTE]\n> 注意这个。\n\n> 普通引用\n\n收尾。\n'
    const spans = spansOf(src)
    expect(spans.map((s) => s.type)).toEqual(['alert', 'blockquote', 'paragraph'])
    expect(elsOf(render(src), spans).map((e) => e.tagName)).toEqual(['DIV', 'BLOCKQUOTE', 'P'])
  })

  it('数量对不上 / 类型对不上 ⇒ null', () => {
    const spans = spansOf(MD)
    const host = render(MD)
    host.children[0]?.remove()
    expect(alignBlocks(host, spans)).toBeNull()
    // 数量凑巧相等但类型错位的那一种(光数数看不出来)
    const swapped = render(MD)
    swapped.prepend(mustQuery(swapped, 'table'))
    expect(alignBlocks(swapped, spans)).toBeNull()
  })

  it('★ <details> 真渲染出来是一个 DETAILS 元素,和它对应的 details 块对得上', () => {
    const src = ['<details><summary>收起来</summary>', '', '里面一段。', '', '</details>', '', '外面一段。', ''].join('\n')
    const spans = spansOf(src)
    const els = elsOf(render(src), spans)
    expect(els.map((e) => e.tagName)).toEqual(['DETAILS', 'P'])
    // details 里嵌的那段真的**嵌在** DETAILS 元素下面,不是顶层兄弟 —— 这正是要修的错位。
    expect(els[0].querySelector('p')?.textContent).toBe('里面一段。')
  })
})

describe('replaceBlock', () => {
  it('只换那一块,前后的字节一个都不动', () => {
    const spans = spansOf(MD)
    const next = replaceBlock(MD, spans[1], '改过的一段。') ?? ''
    expect(next).toBe(MD.replace('第一段。', '改过的一段。'))
  })

  it('块尾那串空行原样留着(它是段落之间的排版,不属于这一块)', () => {
    const src = '一段。\n\n\n下一段。\n'
    const spans = spansOf(src)
    expect(blockText(src, spans[0])).toBe('一段。')
    expect(replaceBlock(src, spans[0], '改了。')).toBe('改了。\n\n\n下一段。\n')
  })

  it('用户在框里多敲的尾部空白不会写进文件', () => {
    const spans = spansOf(MD)
    expect(replaceBlock(MD, spans[1], '改过的一段。\n\n\n')).toBe(MD.replace('第一段。', '改过的一段。'))
  })

  it('改成多行、改变块类型都行(换的是原文,不是 HTML)', () => {
    const spans = spansOf(MD)
    const next = replaceBlock(MD, spans[1], '## 变成标题\n\n再带一段。') ?? ''
    expect(spansOf(next).map((s) => s.type)).toEqual([
      'heading',
      'heading',
      'paragraph',
      'list',
      'blockquote',
      'code',
      'table'
    ])
  })

  it('清空 ⇒ null(当取消,不当删块 —— 删块要顺带规整空行,那是下一期)', () => {
    const spans = spansOf(MD)
    expect(replaceBlock(MD, spans[1], '')).toBeNull()
    expect(replaceBlock(MD, spans[1], '   \n  ')).toBeNull()
  })
})

describe('removeBlock', () => {
  it('删中间那块 ⇒ 前后各留一个空行,别处一个字节不动', () => {
    const src = '一段。\n\n中间这段要没。\n\n三段。\n'
    expect(removeBlock(src, spansOf(src), 1)).toBe('一段。\n\n三段。\n')
  })

  it('删首块 ⇒ 文档不以空行开头', () => {
    const src = '一段。\n\n二段。\n'
    expect(removeBlock(src, spansOf(src), 0)).toBe('二段。\n')
  })

  it('删末块 ⇒ 尾巴收成一个换行,不留一串空行', () => {
    const src = '一段。\n\n二段。\n'
    expect(removeBlock(src, spansOf(src), 1)).toBe('一段。\n')
  })

  it('★ 删标题(raw 里**不含**尾换行的那一支)—— 光切区间会留下开头的空行', () => {
    const src = '# 标题\n\n正文。\n'
    // 标题的 raw 就是 '# 标题',那两个换行是独立的 space token。切掉区间剩 '\n\n正文。\n',
    // 不规整的话文档就以两个空行开头了。
    expect(src.slice(spansOf(src)[0].end)).toBe('\n\n正文。\n') // 先把前提钉住
    expect(removeBlock(src, spansOf(src), 0)).toBe('正文。\n')
  })

  it('★ 删了会让前后两块黏成一块的 ⇒ 不做(返回 null)', () => {
    // 中间这段一没,上下两个列表就合并成**一个** list —— 源文本上只少一段,渲染出来是另一份文档。
    const src = '- 一\n\n隔在中间。\n\n- 二\n'
    expect(spansOf(src).map((s) => s.type)).toEqual(['list', 'paragraph', 'list'])
    expect(removeBlock(src, spansOf(src), 1)).toBeNull()
  })

  it('删到只剩一块 / 删光都不出错', () => {
    const src = '就这一段。\n'
    expect(removeBlock(src, spansOf(src), 0)).toBe('')
    const two = '一段。\n\n二段。\n'
    const once = removeBlock(two, spansOf(two), 0) ?? ''
    expect(removeBlock(once, spansOf(once), 0)).toBe('')
  })

  it('下标越界 ⇒ null,不是抛', () => {
    expect(removeBlock(MD, spansOf(MD), 99)).toBeNull()
    expect(removeBlock(MD, spansOf(MD), -1)).toBeNull()
  })
})

describe('moveBlock', () => {
  it('上移 / 下移就是和邻居换位', () => {
    const src = '甲。\n\n乙。\n\n丙。\n'
    expect(moveBlock(src, spansOf(src), 1, -1)).toBe('乙。\n\n甲。\n\n丙。\n')
    expect(moveBlock(src, spansOf(src), 1, 1)).toBe('甲。\n\n丙。\n\n乙。\n')
  })

  it('★ 换位时尾巴上的换行**留在原地** —— 标题被移到文末也不会丢掉和上一段之间的空行', () => {
    const src = '# 标题\n\n正文。\n'
    // 标题自己的 raw 没有尾换行、段落有。要是连着尾巴一起搬,结果会是 '正文。# 标题\n'。
    expect(moveBlock(src, spansOf(src), 0, 1)).toBe('正文。\n\n# 标题\n')
  })

  it('到头了就是到头了(null,不是原样返回)', () => {
    const spans = spansOf(MD)
    expect(moveBlock(MD, spans, 0, -1)).toBeNull()
    expect(moveBlock(MD, spans, spans.length - 1, 1)).toBeNull()
  })

  it('换位只换那两块,别的块逐字节不变', () => {
    const spans = spansOf(MD)
    const next = moveBlock(MD, spans, 2, 1) ?? '' // list 和 blockquote 换位
    const after = spansOf(next)
    expect(after.map((s) => s.type)).toEqual(['heading', 'paragraph', 'blockquote', 'list', 'code', 'table'])
    // 没动的那四块,文本一个字都不能变
    for (const [k, want] of [
      [0, '# 标题'],
      [1, '第一段。'],
      [4, '```js\nconst a = 1\n```']
    ] as const) {
      expect(blockText(next, after[k])).toBe(want)
    }
  })

  it('★ 换完会黏成一块的 ⇒ 不做', () => {
    // 两个列表之间只隔着这一段,把它换到列表外面去,剩下的两个列表就合并了。
    const src = '- 一\n\n隔在中间。\n\n- 二\n\n收尾。\n'
    expect(moveBlock(src, spansOf(src), 1, 1)).toBeNull()
  })
})

describe('insertBlock', () => {
  it('在前面 / 在后面插一段,前后各隔一个空行', () => {
    const src = '甲。\n\n乙。\n'
    expect(insertBlock(src, spansOf(src), 1, -1, '新的')).toBe('甲。\n\n新的\n\n乙。\n')
    expect(insertBlock(src, spansOf(src), 1, 1, '新的')).toBe('甲。\n\n乙。\n\n新的\n')
  })

  it('★ 插在文首不留前导空行、插在文末留一个换行(和 removeBlock 同一套接缝规矩)', () => {
    const src = '甲。\n\n乙。\n'
    const head = insertBlock(src, spansOf(src), 0, -1, '新的') ?? ''
    expect(head.startsWith('新的\n\n')).toBe(true)
    const tail = insertBlock(src, spansOf(src), 1, 1, '新的') ?? ''
    expect(tail.endsWith('新的\n')).toBe(true)
    expect(tail.endsWith('\n\n')).toBe(false)
  })

  it('★ 插在标题后面也隔一个空行(标题的 raw 不含尾换行,是最容易漏的那一支)', () => {
    const src = '# 标题\n\n正文。\n'
    expect(insertBlock(src, spansOf(src), 0, 1, '新的')).toBe('# 标题\n\n新的\n\n正文。\n')
  })

  it('插完块的类型序列正好多一个 paragraph,别的块逐字节不变', () => {
    const spans = spansOf(MD)
    const next = insertBlock(MD, spans, 2, 1, '插在列表后面') ?? ''
    const after = spansOf(next)
    expect(after.map((s) => s.type)).toEqual([
      'heading',
      'paragraph',
      'list',
      'paragraph',
      'blockquote',
      'code',
      'table'
    ])
    expect(blockText(next, after[3])).toBe('插在列表后面')
    expect(blockText(next, after[5])).toBe('```js\nconst a = 1\n```')
  })

  it('★ 空白的占位文字 ⇒ null。markdown 里没有"空段落",插完文件变了屏幕上却什么都没变', () => {
    const src = '甲。\n\n乙。\n'
    expect(insertBlock(src, spansOf(src), 0, 1, '   \n  ')).toBeNull()
  })

  it('★ 插完会和邻居黏成一块的 ⇒ 不做', () => {
    // 插进列表**中间**那个位置时,`- 二` 会被新段落顶成另一个 list,而那是改文档结构。
    // 这里用更直白的一支:插一段 `---`,它会把上面那行吃成 setext 标题。
    const src = '甲。\n\n乙。\n'
    expect(insertBlock(src, spansOf(src), 0, 1, '---')).toBeNull()
  })

  it('下标越界 ⇒ null', () => {
    const src = '甲。\n'
    expect(insertBlock(src, spansOf(src), 3, 1, '新的')).toBeNull()
  })
})

describe('tableCells / replaceCell', () => {
  /** 靶子里第 `r` 行第 `c` 格的原文。 */
  const cellText = (src: string, rows: CellSpan[][], r: number, c: number): string =>
    src.slice(rows[r][c].start, rows[r][c].end)
  const tableOf = (src: string): CellSpan[][] => {
    const spans = spansOf(src)
    const rows = tableCells(src, spans[spans.length - 1])
    expect(rows, '这张表该切得开').not.toBeNull()
    return rows ?? []
  }

  const T = '| 列一 | 列二 |\n| --- | :-: |\n| 1 | 2 |\n'

  it('切出表头和每一行,**对齐行不算一行**', () => {
    const rows = tableOf(T)
    expect(rows).toHaveLength(2)
    expect(cellText(T, rows, 0, 1)).toBe('列二')
    expect(cellText(T, rows, 1, 0)).toBe('1')
  })

  it('两侧的空白不进区间 —— 框里显示的是 `1`,不是 ` 1 `', () => {
    const rows = tableOf(T)
    expect(T.slice(rows[1][0].start - 1, rows[1][0].end + 1)).toBe(' 1 ')
  })

  it('行首/行尾那两根边界 `|` 可有可无', () => {
    const src = '列一 | 列二\n--- | ---\n1 | 2\n'
    const rows = tableOf(src)
    expect(rows[0].map((c) => src.slice(c.start, c.end))).toEqual(['列一', '列二'])
    expect(rows[1].map((c) => src.slice(c.start, c.end))).toEqual(['1', '2'])
  })

  it('★ `\\|` 是转义,不切格;而行内代码里的 `|` **照切**(GFM 就这么定的)', () => {
    const src = '| a | b |\n| --- | --- |\n| x\\|y | `p|q` |\n'
    const rows = tableOf(src)
    // 第三行在**源文本**里是三格:`x\|y`、`` `p ``、`` q` ``。marked 渲染时按表头截成两格,
    // 所以第三格点不到 —— 但它在源里确实存在,切的时候不能装作没有。
    expect(rows[1]).toHaveLength(3)
    expect(cellText(src, rows, 1, 0)).toBe('x\\|y')
    expect(cellText(src, rows, 1, 1)).toBe('`p')
  })

  it('★ 格子数比表头少 ⇒ 源里就是没有那一格(渲染时补的空 td 在源文本里没有落点)', () => {
    const src = '| a | b |\n| --- | --- |\n| 只有一格 |\n'
    const rows = tableOf(src)
    expect(rows[0]).toHaveLength(2)
    expect(rows[1]).toHaveLength(1) // 不是 2 —— 补出来的那一格不可编辑
  })

  it('空格子是零宽的,替换 = 往那儿插', () => {
    const src = '| a | b |\n| --- | --- |\n| 1 |  |\n'
    const rows = tableOf(src)
    expect(rows[1][1].start).toBe(rows[1][1].end)
    expect(replaceCell(src, rows[1][1], '补上')).toBe('| a | b |\n| --- | --- |\n| 1 | 补上 |\n')
  })

  it('改一格,别的字节一个不动', () => {
    const rows = tableOf(T)
    expect(replaceCell(T, rows[0][0], '改了')).toBe('| 改了 | 列二 |\n| --- | :-: |\n| 1 | 2 |\n')
  })

  it('★ 框里敲裸 `|` ⇒ 自动转义(不然它会在原地多切出一格);再提交一次结果不变', () => {
    const rows = tableOf(T)
    const once = replaceCell(T, rows[1][0], 'a|b')
    expect(once).toBe('| 列一 | 列二 |\n| --- | :-: |\n| a\\|b | 2 |\n')
    // 幂等:把框里原样的 `a\|b` 再提交一遍,写出来还是 `a\|b`
    const again = tableOf(once)
    expect(replaceCell(once, again[1][0], 'a\\|b')).toBe(once)
  })

  it('★ 粘进来的换行压成空格 —— 留着会把这张表劈成两半', () => {
    const rows = tableOf(T)
    expect(replaceCell(T, rows[1][1], '上\n下')).toContain('| 1 | 上 下 |')
  })

  it('不是表格的块 ⇒ null', () => {
    const spans = spansOf(MD)
    expect(tableCells(MD, spans[1])).toBeNull()
  })
})

// ★ 2026-09-25 用户报的:列表里的表格双击一格,给的是整个列表块。
//   根因是单元格那一层原来按**顶层块类型**判(`span.type !== 'table'` 就退回),而表格缩在
//   列表项里时顶层块是 list —— 可它确确实实渲染成了 <table>。
describe('tableRegions(不看顶层块,只认表格本身)', () => {
  const NEST = [
    '- **A 过滤降噪**:剔除静态资源',
    '- **B 分类打标**:',
    '',
    '  | 判定 | 输出 |',
    '  | --- | --- |',
    '  | URI 写操作 | `httpDo.log` |',
    '',
    '- **C LLM 分级研判**',
    ''
  ].join('\n')

  it('★ 缩在列表项里的表格照样扫得到(顶层块是 list)', () => {
    expect(spansOf(NEST).map((s) => s.type)).toEqual(['list']) // 先把前提钉住:顶层只有一个 list
    const regions = tableRegions(NEST)
    expect(regions).toHaveLength(1)
    expect(NEST.slice(regions[0].start, regions[0].end)).toBe('  | 判定 | 输出 |\n  | --- | --- |\n  | URI 写操作 | `httpDo.log` |')
  })

  it('★ 缩进的表格切得开单元格(自检要先把公共缩进剥掉,否则会被当成缩进代码块)', () => {
    const rows = tableCells(NEST, tableRegions(NEST)[0])
    expect(rows, '缩进的表格该切得开').not.toBeNull()
    expect((rows ?? []).map((r) => r.map((c) => NEST.slice(c.start, c.end)))).toEqual([
      ['判定', '输出'],
      ['URI 写操作', '`httpDo.log`']
    ])
  })

  it('★ 画出来的框线不是表格(`├──┼──┤` 里没有 ASCII 的 `-`)', () => {
    const fake = ['- B 分类打标:', '', '  | 判定 | 输出 |', '  ├──┼──┤', '  | URI 写操作 | httpDo.log |', ''].join('\n')
    expect(tableRegions(fake)).toEqual([])
  })

  it('★ 围栏代码块里画的表格不算 —— 那是给人看的文本', () => {
    const src = ['```', '| a | b |', '| --- | --- |', '| 1 | 2 |', '```', '', '| c | d |', '| --- | --- |', '| 3 | 4 |', ''].join('\n')
    const regions = tableRegions(src)
    expect(regions).toHaveLength(1)
    expect(src.slice(regions[0].start, regions[0].end)).toContain('| c | d |')
  })

  it('★ setext 标题不是表格(`正文 | 文` + `---`:两行的格数对不上)', () => {
    expect(tableRegions('带 | 竖线的标题\n---\n\n正文。\n')).toEqual([])
  })

  it('顶层表格走的是同一条路(不再有两套口径)', () => {
    const regions = tableRegions(MD)
    expect(regions).toHaveLength(1)
    expect(MD.slice(regions[0].start, regions[0].end)).toBe('| a | b |\n| - | - |\n| 1 | 2 |')
  })

  it('一份文档里的多张表按文档顺序给出来(调用方靠这个和 DOM 对齐)', () => {
    const src = `${MD}\n\n${NEST}`
    expect(tableRegions(src)).toHaveLength(2)
  })
})

// ★ 真实语料:这个数掉下去 = 越来越多文档双击没反应,而不会有任何报错。
describe('listItems / replaceItem', () => {
  /** 靶子里第 `k` 项的原文;`null` = 那一项不给项级编辑。 */
  const itemText = (src: string, k: number): string | null => {
    const s = listItems(src)[k]
    return s ? src.slice(s.start, s.end) : null
  }
  /** 渲染出来有几个 `<li>` —— 数量闸的另一侧,靶子先得自己对得上。 */
  const liCount = (src: string): number => render(src).querySelectorAll('li').length

  it('每一项给的是**标记后面**那段内容,项数和渲染出来的 <li> 数相等', () => {
    const src = '- 一\n- 二\n- 三\n'
    expect(listItems(src)).toHaveLength(liCount(src))
    expect([0, 1, 2].map((k) => itemText(src, k))).toEqual(['一', '二', '三'])
  })

  it('有序列表、任务项一样切(`[ ]` 属于内容,人改得着)', () => {
    expect(itemText('1. 甲\n2) 乙\n', 0)).toBe('甲')
    expect(itemText('1. 甲\n2) 乙\n', 1)).toBe('乙')
    expect(itemText('- [ ] 一件事\n', 0)).toBe('[ ] 一件事')
  })

  it('★ 嵌套:子项是独立的一条,父项只占它自己那一行', () => {
    const src = '- 父\n  - 子一\n  - 子二\n'
    expect(listItems(src)).toHaveLength(liCount(src)) // 3
    expect([0, 1, 2].map((k) => itemText(src, k))).toEqual(['父', '子一', '子二'])
  })

  it('★ 不止一行的项一律 null —— 给半条比不给更糟', () => {
    expect(itemText('- 一\n  缩进的续行\n', 0)).toBeNull()
    expect(itemText('- 一\n懒续行(不缩进也算这一项)\n', 0)).toBeNull()
    expect(itemText('- 一\n\n  隔了空行的第二段\n', 0)).toBeNull()
    expect(itemText('- 一\n\n  ```js\n  const a = 1\n  ```\n', 0)).toBeNull()
    // 但"空行之后回到顶格"是列表结束了,不是这一项的续行
    expect(itemText('- 一\n\n外面的一段。\n', 0)).toBe('一')
  })

  it('★ 围栏里画的清单不算 —— 那是给人看的文本', () => {
    const src = '```\n- 假的一条\n- 假的两条\n```\n\n- 真的一条\n'
    expect(listItems(src)).toHaveLength(liCount(src)) // 1
    expect(itemText(src, 0)).toBe('真的一条')
  })

  it('★ 引用块里的项扫不出来 ⇒ 数量对不上,调用方整篇退回(不猜)', () => {
    const src = '> - 引用里的一条\n> - 还有一条\n'
    expect(listItems(src)).toHaveLength(0)
    expect(liCount(src)).toBe(2)
  })

  it('替换只动那一项的字节,标记和缩进一个字都不变', () => {
    const src = '- 父\n  - 子一\n  - 子二\n'
    const span = listItems(src)[1]
    expect(span).not.toBeNull()
    expect(replaceItem(src, span ?? { start: 0, end: 0 }, '改过')).toBe('- 父\n  - 改过\n  - 子二\n')
  })

  it('★ 换行压成空格(粘进来两行不该把这一条劈开);清空 ⇒ null', () => {
    const src = '- 一\n- 二\n'
    const span = listItems(src)[1] ?? { start: 0, end: 0 }
    expect(replaceItem(src, span, '二\n还有一行')).toBe('- 一\n- 二 还有一行\n')
    expect(replaceItem(src, span, '   ')).toBeNull()
  })
})

/** git 跑不起来(比如宿主执行的验证镜像没有 .git)就退回自己走目录 —— 同 source-hygiene.test.ts。 */
function mdFiles(): string[] {
  try {
    return execSync('git ls-files "*.md"', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim()
      .split('\n')
  } catch {
    const root = join(__dirname, '..', '..', '..')
    const found: string[] = []
    const rec = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue
        const p = join(dir, e.name)
        if (e.isDirectory()) rec(p)
        else if (e.name.endsWith('.md')) found.push(p)
      }
    }
    rec(root)
    return found
  }
}

describe('★ 本仓 .md 的对齐率', () => {
  const files = mdFiles()

  // 2026-09-30 换成 remark/rehype-raw 之后 parseMarkdown 本身变重了(rehype-raw 每份都要
  // 拿 parse5 完整重解析一遍序列化出来的 HTML)——76 份真文档跑下来摸到 5s 默认超时,
  // 加宽到 15s。这条测试要的是"扫一遍仓库有多少文档能块编辑",不是量 parseMarkdown 的
  // 单次延迟,批量扫描慢一点不影响它要钉住的那件事。
  // 比例而不是绝对份数:仓库里有多少份 .md 会变,写死「至少 N 份」迟早假红,而它要钉的本来就是「绝大多数能块编辑、没有一份崩」。语料下限 3 份防的是
  // mdFiles() 静默返回空数组时这条测试空转变绿。
  it(`${files.length} 份里至少九成能块编辑`, () => {
    expect(files.length).toBeGreaterThanOrEqual(3)
    const bad: string[] = []
    let good = 0
    for (const f of files) {
      const src = readFileSync(f, 'utf8')
      const spans = blockSpans(src)
      if (spans && alignBlocks(render(src), spans)) good++
      else bad.push(f)
    }
    // 下限而不是等号:仓里的 .md 每天都在变,钉死一个数等于让别人写文档时踩雷。
    expect(good / files.length, `对不上的:${bad.join(', ')}`).toBeGreaterThanOrEqual(0.9)
    // 但**每一份**都至少要能算出区间或明确放弃 —— 不许崩。
    expect(files.length - good).toBeLessThan(5)
  }, 15000)
})

describe('spanShift:别处改过之后,这一段挪了多少', () => {
  const at = (src: string, part: string): CellSpan => ({ start: src.indexOf(part), end: src.indexOf(part) + part.length })
  const OLD = '甲\n\n乙乙\n\n丙\n'
  const B = at(OLD, '乙乙\n\n')

  it.each([
    ['后面改了', '甲\n\n乙乙\n\n丙丙丙\n', 0],
    ['后面插了一段', '甲\n\n乙乙\n\n新的\n\n丙\n', 0],
    ['前面加了', '新\n\n甲\n\n乙乙\n\n丙\n', 3],
    ['前面删光了', '乙乙\n\n丙\n', -3],
    ['前后都改了', '甲甲\n\n乙乙\n\n丁\n', 1],
    ['它自己变长了', '甲\n\n乙乙乙\n\n丙\n', null],
    ['它自己没了', '甲\n\n丙\n', null],
    ['前后都改了,又多出一段一样的', '甲甲\n\n乙乙\n\n乙乙\n\n丁\n', null]
  ])('%s', (_name, now, want) => {
    expect(spanShift(OLD, now, B)).toBe(want)
  })

  it('一格 / 一条按整行认:同一行后面接了字,不算没动过', () => {
    const src = '- foo\n- bar\n'
    expect(spanShift(src, '- foobar\n- bar\n', at(src, 'foo'))).toBeNull()
    expect(spanShift(src, '- foo\n- barbar\n', at(src, 'foo'))).toBe(0)
    expect(spanShift(src, '- 头\n- foo\n- bar\n', at(src, 'bar'))).toBe(4)
  })

  it('最后一段没有换行收尾:接着写长了算改到它身上,另起一段不算', () => {
    const src = '甲\n\n尾'
    expect(spanShift(src, '甲\n\n尾巴', at(src, '尾'))).toBeNull()
    expect(spanShift(src, '甲\n\n尾\n\n新', at(src, '尾'))).toBe(0)
  })

  it('空格子是零宽的,也认得准', () => {
    const src = '| a | b |\n| - | - |\n|  | 2 |\n'
    const cell = { start: src.lastIndexOf('|  |') + 1, end: src.lastIndexOf('|  |') + 1 }
    expect(spanShift(src, '头\n\n' + src, cell)).toBe(3)
    expect(spanShift(src, src.replace('| 2 |', '| 3 |'), cell)).toBeNull()
  })
})
