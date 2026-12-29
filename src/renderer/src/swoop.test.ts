// @vitest-environment jsdom
//
// swoop 的**切行**与**落点**。
//
// 只测这两件事,理由和 isearch.test.ts 一样:其余部分(摆选区、滚到面板上方那块的正中)
// 只有真浏览器验得到 —— 那半边归 e2e/swoop-probe.mjs。而这两件事错了**不会报错**:
// 切行错了单子上就是一堆碎句,落点错了人被带到那一行的错的字上,列表看起来完全正常。
//
// ⚠️ 这一版和上一版测的**不是同一件事**。老版的候选是从渲染后的 DOM 现切的,所以那时
// 测的是「块级边界怎么切、textContent 的偏移怎么数」;新版候选来自**数据模型**,DOM 只在
// "跳过去"那一步用。于是关键的那条变成了:源文本和渲染文本对不齐时,**按行的先后往后找**
// 能不能把落点找回来(见 swoop.ts 文件头)。

import { describe, it, expect } from 'vitest'

;(window as unknown as { api: unknown }).api = { platform: 'darwin' }

const { addrOfLine, lineAt, nearestLine, promptLines, swoopHits, swoopLines, swoopSources, textOf, wordAt } = await import('./swoop')

type Item = Parameters<typeof textOf>[0]

const user = (id: number, text: string): Item => ({ id, kind: 'user', text })
const her = (id: number, text: string): Item => ({ id, kind: 'assistant', text })

describe('swoopLines', () => {
  /** ★ 切行不碰 DOM —— 那正是老版每敲一键几十毫秒的根子。她的回话按**段**切(见下面 markdown 那组)。 */
  it('★ 一条消息切成行,空行丢掉', () => {
    expect(swoopLines([her(1, '第一行\n\n  \n第二行')]).map((l) => l.text)).toEqual([
      '第一行',
      '第二行'
    ])
  })

  it('row 是 ChatItem.id 的字符串 —— 那就是 data-row 的值', () => {
    expect(swoopLines([her(42, '甲')])[0].row).toBe('42')
  })

  /** 轮次数的是**第几次提问**,和滚动条上看得见的分段一致(界面上那个 `#12`)。 */
  it('轮次跟着提问走,提问之前的算第 0 轮', () => {
    const lines = swoopLines([
      { id: 1, kind: 'notice', level: 'info', text: '载入历史' },
      user(2, '问一句'),
      her(3, '答一句'),
      user(4, '再问'),
      her(5, '再答')
    ])
    expect(lines.map((l) => [l.text, l.turn])).toEqual([
      ['载入历史', 0],
      ['问一句', 1],
      ['答一句', 1],
      ['再问', 2],
      ['再答', 2]
    ])
  })

  /** 三个源是按**谁在说话**分的,不是按 kind —— kind 是界面上的分法。 */
  it('who:提问 = me,回答 = her,工具/通知/结果 = aside', () => {
    const lines = swoopLines([
      user(1, 'a'),
      her(2, 'b'),
      { id: 3, kind: 'tool', toolUseId: 't', label: 'Bash', tool: 'Bash', done: true, output: 'c' },
      { id: 4, kind: 'notice', level: 'warn', text: 'd' },
      { id: 5, kind: 'result', ok: true, summary: 'e' }
    ])
    // 工具那格出两行(名字 + OUT),所以 aside 有四条 —— 见下面那条用例。
    expect(lines.map((l) => l.who)).toEqual(['me', 'her', 'aside', 'aside', 'aside', 'aside'])
  })

  /**
   * ★ `thinking` 一条都不收。理由不是"没意思",是**跳过去什么都看不见**:她的思考渲染在
   * 一个默认关着的 `<details>` 里,关着的时候取 Range 量出来的矩形全是零。
   * 「面板撒谎比面板不存在更糟」。
   */
  it('★ 思考不进候选(它在关着的 details 里,跳过去看不见)', () => {
    expect(textOf({ id: 1, kind: 'thinking', text: '想了很久' })).toBeNull()
    expect(swoopLines([{ id: 1, kind: 'thinking', text: '想了很久' }])).toEqual([])
  })

  it('待办 / 检查点 / 换模型是控件不是文字,也不进', () => {
    expect(textOf({ id: 1, kind: 'todos', todos: [] })).toBeNull()
    expect(textOf({ id: 2, kind: 'checkpoint', uuid: 'u', fileCount: 1 })).toBeNull()
    expect(textOf({ id: 3, kind: 'model-switch', model: 'opus' })).toBeNull()
  })

  /** 工具卡上那几段各自成行 —— 缺哪段就少一行,不留空行。 */
  it('工具那格:名字 / 参数 / 说明 / IN / OUT 各成一行', () => {
    const lines = swoopLines([
      {
        id: 7,
        kind: 'tool',
        toolUseId: 't',
        label: '运行命令',
        tool: 'Bash',
        done: true,
        brief: '跑一下测试',
        detail: 'npm test',
        output: '1 passed\n0 failed'
      }
    ])
    expect(lines.map((l) => l.text)).toEqual(['运行命令', '跑一下测试', 'npm test', '1 passed', '0 failed'])
  })
})

// 她的回话是 markdown:单个 \n 是段内软换行(屏幕上是空格,`.md { white-space: normal }`),
// 要分成几行得空一行 —— 所以下面造"多行"的数据一律用 \n\n。
describe('swoopHits', () => {
  const lines = swoopLines([her(1, '今天天气\n\n明天下雨\n\n明天再说')])

  /** 空着 = 全部:helm-swoop 列的就是"这条对话的每一行",打字才是缩小。 */
  it('★ 空查询串列全部', () => {
    expect(swoopHits(lines, '').map((l) => l.text)).toEqual(['今天天气', '明天下雨', '明天再说'])
  })

  /** ★ 中文搜得到 —— 这正是这块面板存在的头号理由(isearch 那边打不进中文)。 */
  it('★ 中文命中', () => {
    expect(swoopHits(lines, '明天').map((l) => l.text)).toEqual(['明天下雨', '明天再说'])
  })

  it('★ 空格隔开的词同一行都得有,顺序不限;`!词` 排除', () => {
    expect(swoopHits(lines, '雨 明天').map((l) => l.text)).toEqual(['明天下雨'])
    expect(swoopHits(lines, '明天 !雨').map((l) => l.text)).toEqual(['明天再说'])
  })

  it('★ 写坏了的正则按字面找 —— 打到一半的 `foo(` 不该把列表清空', () => {
    const l = swoopLines([her(1, 'call foo(1)\n\nfoo bar')])
    expect(swoopHits(l, 'foo(').map((x) => x.text)).toEqual(['call foo(1)'])
    expect(swoopHits(l, 'f.o b').map((x) => x.text)).toEqual(['foo bar'])
  })

  /** 大小写规矩和 isearch 共用一份(allHits):全小写不分大小写,带了大写就是在筛。 */
  it('smart case 跟 isearch 一致', () => {
    const l = swoopLines([her(1, 'TODO 一件事')])
    expect(swoopHits(l, 'todo')).toHaveLength(1)
    expect(swoopHits(l, 'ToDo')).toHaveLength(0)
  })
})

describe('addrOfLine', () => {
  function scopeOf(...rows: [string, string][]): HTMLElement {
    const box = document.createElement('div')
    for (const [id, html] of rows) {
      const r = document.createElement('div')
      r.setAttribute('data-row', id)
      r.innerHTML = html
      box.appendChild(r)
    }
    return box
  }

  /**
   * ★★ 这一条是新版的心脏。源文本是 `**明天**下雨`,渲染出来是 `明天下雨` ——
   * 偏移量差着两个星号。在渲染后的字里按行往后找就对得上。
   */
  it('★★ markdown 语法被渲染吃掉了,照样定得准', () => {
    const lines = swoopLines([her(1, '今天天气\n\n**明天**下雨')])
    const hits = swoopHits(lines, '明天')
    const scope = scopeOf(['1', '<p>今天天气</p><p><strong>明天</strong>下雨</p>'])
    // 渲染后的纯文本是「今天天气明天下雨」,第 0 个「明天」在下标 4。
    expect(addrOfLine(scope, hits[0], lines, '明天')?.addr).toEqual({ row: '1', offset: 4 })
  })

  it('★ 同一格里第 2 个命中就落到第 2 个上,不是又落回第 1 个', () => {
    const lines = swoopLines([her(1, 'aa 甲\n\naa 乙')])
    const hits = swoopHits(lines, 'aa')
    const scope = scopeOf(['1', '<p>aa 甲</p><p>aa 乙</p>'])
    expect(addrOfLine(scope, hits[0], lines, 'aa')?.addr).toEqual({ row: '1', offset: 0 })
    expect(addrOfLine(scope, hits[1], lines, 'aa')?.addr).toEqual({ row: '1', offset: 4 })
  })

  /**
   * ★ 兜底:DOM 里那一格根本没有这个词(图没画成退回了别的样子、格还没长完)。
   * **退到格首,不给 null** —— 格是数据模型给的,那一半是确定的,滚到这一格总比"按了没反应"强。
   */
  it('★ DOM 文本里找不到时退到格首(格永远是对的)', () => {
    const lines = swoopLines([her(1, '看这里,明天再说')])
    const hits = swoopHits(lines, '明天')
    const scope = scopeOf(['1', '<p>(还没画出来)</p>'])
    expect(addrOfLine(scope, hits[0], lines, '明天')?.addr).toEqual({ row: '1', offset: 0 })
  })

  it('这一行往后找不到就退到这一格里第一次出现的地方', () => {
    const lines = swoopLines([her(1, 'aa\n\naa\n\naa')])
    const hits = swoopHits(lines, 'aa')
    const scope = scopeOf(['1', '<p>aa</p>']) // 渲染出来只剩一个
    expect(addrOfLine(scope, hits[2], lines, 'aa')?.addr).toEqual({ row: '1', offset: 0 })
  })

  /** 那一格已经不在页面上(切了标签)⇒ null。跳不过去要说"跳不过去",不能瞎跳一格。 */
  it('那一格不在了就给 null', () => {
    const lines = swoopLines([her(9, '甲')])
    const hits = swoopHits(lines, '甲')
    expect(addrOfLine(scopeOf(['1', '<p>甲</p>']), hits[0], lines, '甲')).toBeNull()
  })
})

// ── 2026-12-04:按屏幕上看得见的字搜,不按 markdown 源文本 ────────────────────────
// 之前 `**会议**纪要` 搜「会议纪要」0 条 —— 人看得见的是渲染后的字。逐类规则在 md-visible.test.ts,
// 这里钉的是接到 swoop 上之后的两头:候选(看得见什么就列什么)和落点(DOM 那边按同一个口径数序数)。
describe('swoop × markdown 渲染后的字', () => {
  const tool = (id: number, output: string): Item => ({ id, kind: 'tool', toolUseId: 't', label: 'Bash', tool: 'Bash', done: true, output })

  it('★ 加粗 / 行内代码 / 链接把词拆开,照样搜得到', () => {
    const l = swoopLines([her(1, '**会议**纪要\n\n跑 `npm` test\n\n见[会议室](http://x/room)预订')])
    expect(swoopHits(l, '会议纪要').map((h) => h.text)).toEqual(['会议纪要'])
    expect(swoopHits(l, 'npm test')).toHaveLength(1)
    expect(swoopHits(l, '会议室预订')).toHaveLength(1)
  })

  it('★ 看不见的字搜不到:标记符号、链接 URL、mermaid 源码', () => {
    const l = swoopLines([her(1, '见[会议室](http://x/room)\n\n**粗**\n\n```mermaid\ngraph TD\n  A[会议] --> B\n```')])
    expect(swoopHits(l, 'room')).toEqual([])
    expect(swoopHits(l, '**')).toEqual([])
    expect(swoopHits(l, 'graph')).toEqual([])
  })

  it('result 那格也是 markdown;我说的、工具输出原样(它们本来就不过 markdown)', () => {
    const l = swoopLines([
      { id: 1, kind: 'result', ok: true, summary: '**完成**了' },
      user(2, '把 **这个** 改掉'),
      tool(3, '**raw**')
    ])
    expect(swoopHits(l, '完成了').map((h) => h.row)).toEqual(['1'])
    expect(swoopHits(l, '**这个**').map((h) => h.row)).toEqual(['2'])
    expect(swoopHits(l, '**raw**').map((h) => h.row)).toEqual(['3'])
  })

  it('段内单换行另起一行:聊天挂了 remark-breaks,屏幕上是两行,就该是两条候选', () => {
    const l = swoopLines([her(1, '第一句\n第二句')])
    expect(l.map((x) => x.text)).toEqual(['第一句', '第二句'])
  })

  function scopeOf(...rows: [string, string][]): HTMLElement {
    const box = document.createElement('div')
    for (const [id, html] of rows) {
      const r = document.createElement('div')
      r.setAttribute('data-row', id)
      r.innerHTML = html
      box.appendChild(r)
    }
    return box
  }

  /**
   * ★★ 图里的字不参与 DOM 那边的查找。候选那边不收 mermaid 源码,DOM 那边要是认 SVG 里的
   * 节点文字,就会落在图里那个字上 —— 看起来还很像对的。
   */
  it('★★ 图里的节点文字不算,落点不停在图里', () => {
    const lines = swoopLines([her(1, '```mermaid\ngraph TD\n  A[会议]\n```\n\n明天开会议')])
    const hits = swoopHits(lines, '会议')
    expect(hits.map((h) => h.text)).toEqual(['明天开会议'])
    const scope = scopeOf([
      '1',
      '<div class="codeblock codeblock--mermaid"><svg><text>会议</text></svg></div>\n<p>明天开会议</p>'
    ])
    // textContent = 「会议」(2) + \n(1) + 「明天开会议」→ 第二个「会议」在下标 3+3 = 6
    expect(addrOfLine(scope, hits[0], lines, '会议')?.addr).toEqual({ row: '1', offset: 6 })
  })

  it('单换行画成 <br>:跨行的查询不命中,第二行的命中按 DOM 里 `<br>` 后那个 \\n 数下标', () => {
    const lines = swoopLines([her(1, '甲乙\n丙丁')])
    expect(swoopHits(lines, '乙 丙')).toEqual([])
    const hits = swoopHits(lines, '丙')
    expect(hits).toHaveLength(1)
    // react-markdown 画 break 是 `<br>` 再跟一个 "\n" 文本节点
    const scope = scopeOf(['1', '<p>甲乙<br>\n丙丁</p>'])
    expect(addrOfLine(scope, hits[0], lines, '丙')?.addr).toEqual({ row: '1', offset: 3 })
  })
})

describe('查询串首尾空白', () => {
  /** 中文输入法上屏常带一个空格;行是 trim 过的,不剥的话行尾那一处就漏了,序数也对不上。 */
  it('★ 「周会 」和「周会」给同一批候选,held.q 记的是剥过的', () => {
    const held = { q: '' }
    const [src] = swoopSources(swoopLines([her(1, '下午开周会'), her(2, '周会纪要')]), {} as never, held)
    // swoop 的源是同步的(candidates 当场给数组);类型上是 HelmSource 那个同步/异步并集
    const bare = src.candidates('周会')
    expect(src.candidates(' 周会 ')).toEqual(bare)
    expect(bare).toHaveLength(2)
    expect(held.q).toBe('周会')
  })
})

// ── 照 helm-swoop 的那几条(准绳:scripts/helm-oracle 的 swoop 场景)────────────────────
describe('停在哪', () => {
  const items = [user(1, '头一句'), her(2, 'aa\n\nbb\n\naa cc'), user(3, 'aa 尾')]
  const lines = swoopLines(items)

  it('★ 我说的和她说的在同一份单子里,按原文顺序;工具输出另一档、默认折着', () => {
    const [talk, aside] = swoopSources(lines, {} as never)
    expect((talk.candidates('') as readonly { text: string }[]).map((l) => l.text)).toEqual(['头一句', 'aa', 'bb', 'aa cc', 'aa 尾'])
    expect(talk.foldByDefault).toBe(false)
    expect(aside.foldByDefault).toBe(true)
  })

  it('★ 只列我的提问:一条一行取头一行,行号还是整条对话里的', () => {
    const mine = promptLines(swoopLines([user(1, '头一句\n接着说'), her(2, 'aa'), user(3, '第二句')]))
    expect(mine.map((l) => [l.text, l.row, l.i])).toEqual([['头一句', '1', 0], ['第二句', '3', 3]])
    const [only, more] = swoopSources(mine, {} as never, undefined, undefined, undefined, undefined, true)
    expect(more).toBeUndefined()
    expect((only.candidates('') as readonly unknown[])).toHaveLength(2)
    expect(only.foldByDefault).toBe(false)
  })

  it('★ 改了查询串 ⇒ 停在离刚才那条最近的命中,不是回到第一条', () => {
    const at = (i: number) => ({ item: lines[i] })
    // 刚才在 bb(第 2 行),「aa」命中第 1、3、4 行 ⇒ 1 和 3 一样近,取靠前的
    expect(nearestLine([at(1), at(3), at(4)], at(2))).toBe(0)
    expect(nearestLine([at(1), at(3), at(4)], at(4))).toBe(2)
    expect(nearestLine([at(1)], null)).toBe(0)
  })

  it('★ 光标在哪一行', () => {
    const box = document.createElement('div')
    box.innerHTML = '<div data-row="2"><p>aa</p><p>bb</p><p>aa cc</p></div>'
    // DOM 文本「aabbaa cc」
    expect(lineAt(box, lines, items, { row: '2', offset: 1 })?.text).toBe('aa')
    expect(lineAt(box, lines, items, { row: '2', offset: 3 })?.text).toBe('bb')
    expect(lineAt(box, lines, items, { row: '2', offset: 8 })?.text).toBe('aa cc')
  })

  it('★ 同一格里两行一样的字,各落各的', () => {
    const l = swoopLines([her(1, 'x = 1\n\n中间\n\nx = 1')])
    const box = document.createElement('div')
    box.innerHTML = '<div data-row="1"><p>x = 1</p><p>中间</p><p>x = 1</p></div>'
    expect(addrOfLine(box, l[0], l, 'x')?.addr.offset).toBe(0)
    expect(addrOfLine(box, l[2], l, 'x')?.addr.offset).toBe(7)
    expect(addrOfLine(box, l[2], l, '')).toEqual({ addr: { row: '1', offset: 7 }, len: 5 })
  })
})

describe('wordAt', () => {
  it('标识符整个取,中文按词切,空白给空', () => {
    expect(wordAt('call foo_bar(1)', 7)).toBe('foo_bar')
    expect(wordAt('跑 npm-run 一下', 4)).toBe('npm-run')
    expect(wordAt('明天开会议', 0)).toBe('明天')
    expect(wordAt('a  b', 1)).toBe('')
    expect(wordAt('abc', 3)).toBe('')
  })
})
