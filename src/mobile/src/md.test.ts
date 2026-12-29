// @vitest-environment jsdom
//
// 手机端的 markdown 渲染。要 jsdom 是因为 `fixLinks` 用 `<template>` 走一遍真 DOM
// (正则改 HTML 属性是"平时对、遇到 href 里带引号就悄悄改错地方"的做法)。
//
// 只钉四件"错了不会报错、只会安静地坏掉"的事:过滤真的挡住了、链接不会把 PWA 导航走、
// 缓存是 LRU(不是 FIFO)、以及她的回话里那些排版记号真的变成了结构。

import { describe, it, expect } from 'vitest'
import { mdHtml, mdParses } from './md'

/**
 * 把渲染结果当成**真 DOM**来问,而不是对着 HTML 串做子串匹配。
 *
 * 这一点是被打脸打出来的:`[x](" onmouseover="alert(1))` 整条留在正文里当**文字**
 * (`&quot; onmouseover=&quot;…`),字符串里当然搜得到 `onmouseover=` —— 用子串断言
 * 会红,而代码其实是对的。反过来更危险:真挂上了事件属性,子串断言也可能因为写法不同
 * 而漏掉。问 DOM「有没有元素带 on* 属性」才是这条测试真正想问的。
 */
function dom(html: string): HTMLElement {
  const box = document.createElement('div')
  box.innerHTML = html
  return box
}
/** 渲染结果里所有元素的属性名(小写)。 */
function attrNames(html: string): string[] {
  return [...dom(html).querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.name.toLowerCase()))
}

describe('markdown → HTML', () => {
  it('列表变成真的 <ul>,不是行首挂个裸 `-`', () => {
    const html = mdHtml('先这样:\n\n- 一\n- 二\n')
    expect(html).toContain('<ul>')
    expect(html).toContain('<li>一</li>')
  })

  it('代码块保留语言 class,行内码是 <code>', () => {
    expect(mdHtml('```js\nconst a = 1\n```')).toMatch(/<pre><code class="language-js">/)
    // ⚠️ 这儿的例子**刻意不是文件名**:形如路径的行内码会被额外打上 `data-mention`
    //    (2026-08-10 加的,见下面「正文里的文件提及」那组),裸的 `<code>` 断言会撞上它。
    //    这一条钉的是"行内码渲染成 code",别把它和标记那件事混在一起测。
    expect(mdHtml('调 `useState` 就行')).toContain('<code>useState</code>')
  })

  it('GFM 表格真的渲染(这一条正是手机上原来看着最糟的)', () => {
    const html = mdHtml('| 名 | 值 |\n| --- | --- |\n| a | 1 |')
    expect(html).toContain('<table>')
    expect(html).toContain('<td>a</td>')
  })

  it('单个换行就是换行(breaks:true)—— 她的回话是聊天,不是排版好的文档', () => {
    expect(mdHtml('第一行\n第二行')).toContain('<br>')
  })
})

// 手机端**不带 DOMPurify**(28.5kB,入口有 120kB 的闸)——过滤就是"原始 HTML 在 mdast 层换成
// 字面文字"这一手(shared/markdown.ts 的 remarkHtmlAsText;2026-12-16 之前是解析前把 `<` 全转义)。
// 它到底够不够,只能靠这一组逐条钉住;这里每一条都对应一次真跑过的探测。
describe('过滤(原始 HTML 当字面文字)', () => {
  it('<script> 进不来 —— 变成字面文字,不是一个标签', () => {
    const html = mdHtml('看这个 <script>alert(1)</script> 完事')
    expect(html).not.toContain('<script')
    // hast-util-to-html 转义文字里的 `<` 用的是数字实体 `&#x3C;` 不是命名实体 `&lt;`,
    // 两种写法对浏览器是同一个字符。
    expect(html).toContain('&#x3C;script')
  })

  // 她的回话里原样贴一段网页/文件内容是家常便饭,`onerror=` 就是这么进来的。
  it('带事件属性的标签也只是文字(压根没生成 <img>)', () => {
    const html = mdHtml('<img src=x onerror="alert(1)">')
    expect(html).not.toMatch(/<img/i)
    expect(html).toContain('&#x3C;img')
  })

  // ★ 这条是转义**挡不住**的那一种:`javascript:` 是合法 markdown 链接,marked 会原样吐出。
  //   摁死它的是下面「链接」那节的同一段代码(fixLinks),所以这两处是一套。
  it('javascript: 链接不留下 href', () => {
    expect(mdHtml('[点我](javascript:alert(1))')).not.toMatch(/href="javascript:/i)
  })

  it('属性逃逸不出去 —— 渲染结果里一个 on* 属性都没有', () => {
    for (const evil of [
      '[x](" onmouseover="alert(1))',
      '![i](" onerror="alert(1))',
      '```js" onload="alert(1)\nconst a = 1\n```',
      '<div onclick="alert(1)">x</div>'
    ]) {
      expect(attrNames(mdHtml(evil)).filter((n) => n.startsWith('on')), evil).toEqual([])
    }
  })

  // ★ 这两条钉的是"不在字符层面转义"—— 有人顺手在解析前把 `&`/`>` 转了的话,
  //   坏的不是安全而是功能,而且坏得很安静(链接少个参数、引用块变成一行 `>` 开头的字)。
  it('`&` 不转义:带 & 的正常链接参数一个不少', () => {
    const a = dom(mdHtml('[链接](https://example.com/?a=1&b=2)')).querySelector('a')
    // 串里是 `&amp;b=2`(HTML 属性里的 `&` 本来就该这么写),真正的 href 是这个:
    expect(a?.getAttribute('href')).toBe('https://example.com/?a=1&b=2')
  })

  it('`>` 不转义:引用块还是引用块', () => {
    expect(mdHtml('> 她说的原话')).toContain('<blockquote>')
  })

  // ★ 下面三条是 2026-12-16 换掉"解析前转义 `<`"的原因(设计文档 §5-①②)。
  //   CommonMark 在代码里**不解码实体**,字符层面的转义会把代码里的 `<` 永久变成字面的 `&lt;`;
  //   iOS「看完整输出」把整段工具输出包进代码块,所以任何带 `<` 的输出都中招。
  it('代码里的 `<` 显示成 `<`,不是 `&lt;`(行内码和代码块都是)', () => {
    const d = dom(mdHtml('调 `Array<T>` 就行\n\n```ts\nconst xs: Array<T> = []\nif (a < b) {}\n```'))
    expect(d.querySelector('p code')?.textContent).toBe('Array<T>')
    expect(d.querySelector('pre code')?.textContent).toBe('const xs: Array<T> = []\nif (a < b) {}\n')
  })

  it('尖括号链接 `<https://…>` 指向它自己,不把 `>` 吃进地址', () => {
    const a = dom(mdHtml('见 <https://example.com/a>')).querySelector('a')
    expect(a?.getAttribute('href')).toBe('https://example.com/a')
    expect(a?.textContent).toBe('https://example.com/a')
  })

  // 块级 HTML(独占几行的 `<details>`)换成文字时要包成段落 —— 不包的话是一串没有容器的裸字。
  it('块级 HTML 也只是文字,而且包在段落里', () => {
    const html = mdHtml('<details><summary>展开</summary>\n\n正文\n\n</details>')
    expect(html).not.toMatch(/<details|<summary/i)
    const ps = Array.from(dom(html).querySelectorAll('p')).map((p) => p.textContent)
    expect(ps).toEqual(['<details><summary>展开</summary>', '正文', '</details>'])
  })
})

describe('链接', () => {
  it('http(s) 开新窗口 —— PWA 里原地导航等于把应用关了', () => {
    const html = mdHtml('见 [文档](https://example.com/a)')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })

  // ★ 「点了没反应」是这一屏上最难受的一种失效,所以打不开的链接干脆不做成链接。
  it('手机上打不开的(相对路径 / file://)去掉 href 并标成不可点', () => {
    const rel = mdHtml('见 [那个文件](./src/main/agent.ts)')
    expect(rel).not.toContain('href=')
    expect(rel).toContain('data-dead="1"')
    expect(rel).toContain('那个文件') // 文字还在,只是不再假装能点
    expect(mdHtml('[本地](file:///Users/x/a.txt)')).toContain('data-dead="1"')
  })
})

describe('代码块的复制键', () => {
  it('每个代码块包一层 .codeblock,里面一颗 data-copy="code"', () => {
    const h = mdHtml('```js\nconst a = 1\n```')
    expect(h).toContain('class="codeblock"')
    expect(h).toContain('data-copy="code"')
  })

  // ★ 按钮必须在 pre **外面**。放里面的话代码一横滑那颗键就跟着滑走了,而长代码正是
  //   最需要它的那种 —— 这条只有真 DOM 验得到(字符串断言看不出父子关系)。
  it('★ 按钮是 pre 的兄弟,不是它的孩子', () => {
    const box = document.createElement('div')
    box.innerHTML = mdHtml('```\nx\n```')
    const btn = box.querySelector('.mdcopy') as HTMLElement
    const pre = box.querySelector('pre') as HTMLElement
    expect(btn.parentElement).toBe(pre.parentElement)
    expect(pre.contains(btn)).toBe(false)
  })

  // ★ 图标是伪元素画的,所以按钮里没有文本节点 —— 谁以后改成"从 DOM 取文本来复制",
  //   也不会把一个 ⧉ 复制走。
  it('★ 按钮里不含任何文字', () => {
    const box = document.createElement('div')
    box.innerHTML = mdHtml('```\nx\n```')
    expect((box.querySelector('.mdcopy') as HTMLElement).textContent).toBe('')
  })

  it('行内码不包 —— 只有代码块有这颗键', () => {
    expect(mdHtml('调 `useState`')).not.toContain('codeblock')
  })
})

describe('缓存', () => {
  it('同一段文本第二次不再解析', () => {
    const text = `缓存自检 ${Math.random()}`
    mdHtml(text)
    const n = mdParses()
    expect(mdHtml(text)).toBe(mdHtml(text))
    expect(mdParses()).toBe(n)
  })

  // ★ 这一条是整个缓存成立与否的判据。流式那条回话每来一个 token 就是一个新 key,
  //   500 个中间态足够把 240 条的缓存冲两遍 —— 写成 FIFO 的话上面那些稳定的行会被
  //   反复淘汰再反复重新解析,缓存就白加了(而界面上只表现为"越聊越卡",不报错)。
  //   LRU 的做法是"读到就顶到队尾",所以每次重画都会被读到的行淘汰不掉。
  it('是 LRU 不是 FIFO:长回话刷 500 个中间态,上面那条稳定的行一次都没被重新解析', () => {
    const stable = `稳定的一行 ${Math.random()}`
    mdHtml(stable)
    const before = mdParses()
    for (let i = 0; i < 500; i++) {
      mdHtml(stable) // 每次重画都会读到它(paintChat 是整块重画)
      mdHtml(`她正在说的话 ${i}`)
    }
    // 正好 500 次 = 只有那些新的中间态被解析过。多一次都说明 stable 被挤出去过。
    expect(mdParses() - before).toBe(500)
  })
})

// ── 正文里的文件提及 ────────────────────────────────────────────────────────
//
// 这里只钉**标记**这一半(哪些行内码被认成文件名)。能不能点是另一半,在 chat-view 的
// hydrateMentions 里 —— 分两段的理由见 md.ts markMentions 上那段注释(索引会变,不能进缓存)。
describe('正文里的文件提及:标记', () => {
  it('行内码里的文件名被打上 data-mention', () => {
    expect(mdHtml('我改了 `src/mobile/src/style.css` 那一行')).toContain('data-mention="src/mobile/src/style.css"')
  })

  it('带行号', () => {
    const h = mdHtml('见 `App.tsx:2931`')
    expect(h).toContain('data-mention="App.tsx"')
    expect(h).toContain('data-mention-line="2931"')
  })

  it('带行号区间', () => {
    const h = mdHtml('见 `a.ts:10-20`')
    expect(h).toContain('data-mention-line="10"')
    expect(h).toContain('data-mention-end-line="20"')
  })

  // ★ 代码块一个都不碰:一段示例代码里出现的文件名不是"她在说这个文件",而且整块都是
  //   等宽字,标了也看不出来。判据是 parent 为 pre —— 和电脑端 rehype 插件同一条。
  it('★ 代码块里的文件名不标', () => {
    const h = mdHtml('```\nsrc/a/b.ts\n```')
    expect(h).toContain('<pre>')
    expect(h).not.toContain('data-mention')
  })

  // ★ 反例照旧比正例重要(见 shared/file-mention.ts 文件头那段取舍)。
  it('★ 不是文件名的行内码不标', () => {
    expect(mdHtml('调 `window.api.preview.sync` 就行')).not.toContain('data-mention')
    expect(mdHtml('监听 `0.0.0.0:8080`')).not.toContain('data-mention')
    expect(mdHtml('升到 `1.2.3`')).not.toContain('data-mention')
  })

  // 标记这一步和 fixLinks 共用同一个 template(见 polish)—— 一行里两样都有时不能互相吃掉。
  it('同一行里既有链接又有文件名,两件事都做了', () => {
    const h = mdHtml('见 [文档](https://x.com) 和 `a.ts`')
    expect(h).toContain('target="_blank"')
    expect(h).toContain('data-mention="a.ts"')
  })
})
