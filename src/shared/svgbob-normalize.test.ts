// 归一化器的**纯函数单测**。跨后端的那 29 张端到端基线在 `src/main/svgbob.test.ts`;
// 这里钉的是「为什么那 29 张能过」——宽度表、锚点、引号段、四条判据,一条一条拆开看。
//
// 这个模块几乎每条规则都反直觉,而且反的方向都是「按常识写会静默地错」:
//   · ambiguous(`─ │ →`)在 svgbob 眼里是 **1** 列,不是中文终端里看到的 2 列;
//   · 变体选择符 U+FE0F 在 svgbob 眼里是 **1** 格,不是 unicode-width 说的 0;
//   · 圆角的 `.` `'` 只在纯边框行上算锚点,在正文里算了就会把句号当竖线;
//   · 引号段里的 `|` `/` 是文本不是图元。
// 所以下面每条断言都带一句「写错了会怎样」——没有那句话的断言,一年后没人敢改。

import { describe, it, expect } from 'vitest'
import {
  anchorsOf,
  cellsOfCodePoint,
  drawnForCjkTerminal,
  inspect,
  lineCells,
  looksLikeDiagram,
  looksLikeFileTree,
  misalignedMarks,
  normalize,
  quotedWideCount,
  SVGBOB_0_7_6,
  SVGBOB_WASM_1_0
} from './svgbob-normalize'

const cp = (s: string): number => s.codePointAt(0) as number

describe('显示宽度', () => {
  it('CJK / 全角 = 2 格', () => {
    for (const ch of ['控', '。', '，', 'Ａ', '　', '한', 'あ']) expect(cellsOfCodePoint(cp(ch)), ch).toBe(2)
  })

  it('ASCII = 1 格', () => {
    for (const ch of ['a', '|', '+', '-', ' ', '/']) expect(cellsOfCodePoint(cp(ch)), ch).toBe(1)
  })

  it('ambiguous 的框线/箭头 = 1 格,不是 2', () => {
    // 这一条是整个模块的地基。svgbob 调的是 unicode-width 的 `width()`(ambiguous 恒 1),
    // 不是 `width_cjk()` —— 全仓 svgbob 源码零个 `width_cjk`。
    // 按 2 算的后果:中文终端里「看起来齐」的图我们也认为齐,于是不修,喂进去必崩。
    for (const ch of ['─', '│', '┌', '→', '←', '▲', '●', '○']) expect(cellsOfCodePoint(cp(ch)), ch).toBe(1)
  })

  it('emoji = 2 格', () => {
    for (const ch of ['✅', '❌', '🚀', '⌚']) expect(cellsOfCodePoint(cp(ch)), ch).toBe(2)
  })

  it('变体选择符 U+FE0F = 1 格,不是 0', () => {
    // svgbob 的 StringBuffer 是「每个字符先 push 一格,宽的再补一格」,
    // 所以 unicode-width 返回 0 的字符在它那儿仍占 1 格。
    // 这就是 `⚠️`(U+26A0 U+FE0F)在图里占 2 格却只画出 1 个字宽的原因 —— 不是字体问题。
    expect(cellsOfCodePoint(0xfe0f)).toBe(1)
    expect(cellsOfCodePoint(0x26a0)).toBe(1) // U+26A0 本身是 ambiguous
    expect(lineCells('⚠️')).toBe(2)
  })

  it('按码点数,不按 UTF-16 码元', () => {
    // '🚀'.length === 2(代理对)。按 .length 遍历会把它数成 2 个字符 4 格。
    expect('🚀'.length).toBe(2)
    expect(lineCells('🚀')).toBe(2)
    expect(lineCells('✅ 成功')).toBe(7) // 2 + 1 + 2 + 2
  })
})

describe('锚点', () => {
  it('只从纯边框行取', () => {
    // 内容行本身就是歪的,让它参与统计等于让要修的东西自己定义什么叫「对」——
    // 第一版就是这么写的,结果是越修越歪。
    expect(anchorsOf(['+------+', '|  控制  |', '+------+'])).toEqual([0, 7])
  })

  it('圆角的 . 和 \' 在边框行上算锚点', () => {
    // 少了这条,`.----.` / `'----'` 这种框整张图取不到锚点,一根竖线都对不上(corpus/15)。
    expect(anchorsOf(['.----.', '| ab |', "'----'"])).toEqual([0, 5])
  })

  it('内容行里的句点/撇号不算锚点', () => {
    // `v1.2`、`it's` 在正文里太常见,一并进 MARK 就会把每个句点当竖线吸到锚点列上、撕开文字。
    // 这里只有一行边框,锚点就该只有它给的两列 —— 内容行里那两个 `.` 不许挤进来。
    expect(anchorsOf(['+------+', "| v1.2 |", "| it's |"])).toEqual([0, 7])
  })

  it('空行给不出锚点', () => {
    expect(anchorsOf(['', '   ', ''])).toEqual([])
  })
})

describe('错位计数', () => {
  it('竖线没落在边框列上就算一个', () => {
    expect(misalignedMarks(['+------+', '|  控制  |', '+------+'])).toBe(1) // 右边框在第 8 列
    expect(misalignedMarks(['+------+', '|  控制|', '+------+'])).toBe(0)
  })

  it('引号段里的 | 不算图元', () => {
    // 少了 quoteMask,`"a/b\\c*d|e"` 里那个 `|` 会被当成右边框,整行被吸附算法拦腰折断
    // (实测 q1-slash:错位数从 1「修」成 1,越修越乱)。
    const lines = ['+---------------+', '| "a/b|c"       |', '+---------------+']
    expect(misalignedMarks(lines)).toBe(0)
  })

  it('没有锚点就不下结论', () => {
    // 时序图天然没有横边框。返回 0 = 「我判断不了」,由 inspect 用 no-anchor 那条兜。
    expect(misalignedMarks(['a | b', 'c | d'])).toBe(0)
  })
})

describe('正文里的加号不是竖边框', () => {
  // 起因:设计文档 那张图每行都是整齐的 80 格,却被这个模块推宽成
  // 87/93 格 —— `= remote-server.ts + agent` 里的加号被当成右边框吸走了。

  it('两侧留白的加号是正文', () => {
    const lines = ['+----------------+', '|  a + b         |', '+----------------+']
    expect(misalignedMarks(lines)).toBe(0)
    expect(normalize(lines.join('\n')).changed).toBe(false)
  })

  it('C++ 里的两个加号不互相作保', () => {
    // 判据只认横线,不认另一个 `+`。否则 `++` 会自己证明自己是图元。
    const lines = ['+----------------+', '|  C++ 运行时    |', '+----------------+']
    expect(misalignedMarks(lines)).toBe(0)
  })

  it('接在横线上的加号仍然是图元', () => {
    // `--+--` 是真的交叉点,不能因为怕误伤就一并放过。
    expect(misalignedMarks(['+------+', '|  a --+ |', '+------+'])).toBe(1)
  })

  it('那张 80 格的图现在原样通过', () => {
    const lines = [
      '┌─ 宿主 ──────────────┐  ┌─ VM ────────────────┐',
      '│                     │  │                     │',
      '│  浏览器 tab         │  │  = server.ts + agent│',
      '│  (SPA)              │  │    运行时 + MCP     │',
      '└─────────────────────┘  └─────────────────────┘'
    ]
    for (const l of lines) expect(lineCells(l)).toBe(48) // 前提:这张图本来就是齐的
    const v = inspect(lines.join('\n'))
    expect(v.ok).toBe(true)
    expect(v.text).toBe(lines.join('\n'))
  })
})

describe('引号段', () => {
  it('数的是引号里的宽字符', () => {
    expect(quotedWideCount('| "控制面/执行面"   |')).toBe(6)
    expect(quotedWideCount('| "abc"   |')).toBe(0)
    expect(quotedWideCount('| 控制面 "abc" |')).toBe(0) // 引号**外**的中文不算
  })

  it('落单的引号不成段', () => {
    // 和 svgbob 的 util.rs::escape_string 一致(upstream #96:那种行本来就渲染不对)。
    expect(quotedWideCount('| "控制面 |')).toBe(0)
  })

  it('\\" 不是段界', () => {
    expect(quotedWideCount(String.raw`| "a\"控" |`)).toBe(1)
  })
})

describe('归一化', () => {
  const BOX = '+------+\n|  控制  |\n+------+'

  it('把内容行吸到锚点列上,不动边框行', () => {
    const r = normalize(BOX)
    expect(r.text).toBe('+------+\n|  控制|\n+------+')
    expect(r.changed).toBe(true)
    expect(misalignedMarks(r.text.split('\n'))).toBe(0)
  })

  it('本来就对的一个字不改', () => {
    // 21/29 张语料属于这一类。「不回归」比「能修」更重要:改坏一张原本好的图是净损失。
    const good = '+------+\n| 控制 |\n+------+'
    const r = normalize(good)
    expect(r.text).toBe(good)
    expect(r.changed).toBe(false)
  })

  it('没有纯边框行就原样返回', () => {
    // 没有标尺就别猜。强行按最长行对齐只会把时序图弄得更坏。
    // ⚠️ 注意 corpus/04 那种时序图**是有**锚点的 —— 它那几行光秃秃的 `  |   |   |`
    //    本身就是纯边框行。真正落进这条分支的是**每一行都带字**的图,像下面这个。
    const seq = '渲染层        主进程\n  |--发起请求-->|\n  |<--推送------|'
    expect(anchorsOf(seq.split('\n'))).toEqual([])
    const r = normalize(seq)
    expect(r.changed).toBe(false)
    expect(r.notes.map((n) => n.kind)).toContain('no-anchor')
  })

  it('内容撑破框时记 overflow,而且**不截断**', () => {
    // 唯一「动了手结果仍坏」的情况:内容行被推宽,上下边框跟不上。宁可推宽让闸门拦下,
    // 也不能悄悄吃掉字 —— 少几个字的图比不画更坏,读者看不出来。
    const r = normalize('+--+\n| 这个标签特别长 |\n+--+')
    expect(r.notes.some((n) => n.kind === 'overflow')).toBe(true)
    expect(r.text).toContain('这个标签特别长')
  })

  it('行尾空格一律去掉', () => {
    expect(normalize('+--+   \n|ab|  \n+--+').text).toBe('+--+\n|ab|\n+--+')
  })

  it('\\r\\n 和结尾空行都吃掉', () => {
    expect(normalize('+--+\r\n|ab|\r\n+--+\r\n\r\n').text).toBe('+--+\n|ab|\n+--+')
  })
})

describe('后端怪癖开关', () => {
  // 引号里 6 个宽字符。这是 lim/L3 == q/q2,两个后端唯一判得不一样的那张。
  const QUOTED = '+-------------------+\n| "控制面/执行面"   |\n+-------------------+'

  it('默认(svgbob-wasm@1.0.0)不做补偿', () => {
    // 实测这一版**没有** #38:引号内 CJK 数 0→4 时矩形恒为 x=4 width=104。
    // 开着补偿反而会把框弄窄 6 列 —— 而且不报错,只是图悄悄变窄。
    expect(SVGBOB_WASM_1_0.quoteCjkShift).toBe(false)
    const r = normalize(QUOTED)
    expect(r.notes.some((n) => n.kind === 'quote-cjk' || n.kind === 'quote-stuck')).toBe(false)
    expect(r.text).toBe(QUOTED)
    expect(inspect(QUOTED).ok).toBe(true)
  })

  it('0.7.6 那版会补偿,补不动就说清楚差几列', () => {
    // 这张的引号后面只有 3 个空格,要抵消 6 列不够扣 ⇒ quote-stuck,而不是硬扣把别的挤坏。
    const r = normalize(QUOTED, SVGBOB_0_7_6)
    const stuck = r.notes.find((n) => n.kind === 'quote-stuck')
    expect(stuck).toMatchObject({ kind: 'quote-stuck', shift: 6 })
    const v = inspect(QUOTED, SVGBOB_0_7_6)
    expect(v.ok).toBe(false)
    // 报错得给数字 —— 这条是人重画一次就能过的,不给数字就只能瞎试。
    expect(v.reason).toMatch(/6 个宽字符/)
    expect(v.reason).toMatch(/把框加宽/)
  })

  it('空格够扣时,补偿成功且闸门放行', () => {
    // ⚠️ 这条盯的是一个**曾经存在的死代码**:闸门原先量的是补偿**之后**的文本,
    //    而补偿的本意就是故意错开 N 列去抵消后端偏移 —— 于是补偿越成功、越被判死,
    //    整条路径永远走不到 ok=true。现在量的是 `aligned`(补偿前),见那个字段的注释。
    const wide = '+---------------------------+\n| "控制面/执行面"           |\n+---------------------------+'
    expect(inspect(wide).ok).toBe(true) // 默认后端:压根不补偿
    const r = normalize(wide, SVGBOB_0_7_6)
    expect(r.notes.find((n) => n.kind === 'quote-cjk')).toMatchObject({ shift: 6 })
    // 补偿后的文本确实短了 6 列(这正是要喂给 0.7.6 的东西)……
    expect(r.text.split('\n')[1]).toBe('| "控制面/执行面"     |')
    // ……但 `aligned` 还是齐的,所以闸门放行。
    expect(misalignedMarks(r.aligned.split('\n'))).toBe(0)
    expect(inspect(wide, SVGBOB_0_7_6).ok).toBe(true)
  })

  it('后端没有 #38 时 aligned 和 text 逐字节相同', () => {
    // 今天的默认路径上这两者必须是同一个东西,否则上面那条修复就悄悄改变了现网行为。
    for (const s of ['+------+\n|  控制  |\n+------+', '+--+\n|ab|\n+--+']) {
      const r = normalize(s)
      expect(r.aligned).toBe(r.text)
    }
  })
})

describe('中文终端里画的图', () => {
  it('认出「ambiguous 按 2 列」画的图', () => {
    // 横线的**根数**就少了一半,补空格补不出横线来 ⇒ 归一化救不了,只能拦。
    const a2 = '┌─────┐\n│ 控制面   │\n└─────┘'
    expect(drawnForCjkTerminal(a2)).toBe(true)
    expect(inspect(a2).ok).toBe(false)
    expect(inspect(a2).reason).toMatch(/2 列/)
  })

  it('按 1 列画对了的不误伤', () => {
    const a1 = '┌──────────┐\n│ 控制面   │\n└──────────┘'
    expect(drawnForCjkTerminal(a1)).toBe(false)
  })

  it('纯 ASCII 的图不看这一条', () => {
    // 没有 ambiguous 字符就没有这个问题,不能因为「每行等宽」就往这条判据上撞。
    expect(drawnForCjkTerminal('+--+\n|ab|\n+--+')).toBe(false)
  })
})

describe('目录树', () => {
  it('Unicode 树枝', () => {
    expect(looksLikeFileTree('project/\n├── src/\n└── package.json')).toBe(true)
  })

  it('ASCII 树枝', () => {
    expect(looksLikeFileTree('项目根目录/\n  +-- src/\n  +-- 配置/')).toBe(true)
  })

  it('整行加引号也照样认出来', () => {
    // 「加引号躲开图元」是人遇到这个问题的第一反应,而那条路更坏(upstream #79:
    // 五行只渲染出 `pr` 两个字母和一个 `├` 碎片),不能因为多了一对引号就漏判。
    expect(looksLikeFileTree('"project/"\n"├── src/"\n"└── main.ts"')).toBe(true)
  })

  it('分叉流程图不算树', () => {
    // `+--` 开头但没有路径特征(结尾的 `/` 或扩展名)⇒ 是流程图,该画。
    expect(looksLikeFileTree('+---------+\n|  入口   |\n+---------+')).toBe(false)
  })

  it('只有一根树枝不算', () => {
    expect(looksLikeFileTree('说明\n└── src/')).toBe(false)
  })
})

describe('裸代码块的准入判据', () => {
  // 这道闸和 `inspect` 的方向**相反**:那儿"宁可判成不能画",这儿"宁可判成不是图"。
  // 因为放行一段本来是日志/代码的文本 = 我们擅自把用户的文档改坏了,而漏判只是维持现状。
  // 所以下面反例的分量比正例重 —— 每一条都是一类真会出现在代码块里的东西。

  it('Unicode 框图 —— 真实世界里它们基本不标语言', () => {
    // 设计文档:55 那张图的骨架。裸 ``` 围栏,这条能力就是为它加的。
    const s = [
      '┌─ macOS 宿主 ────────┐     ┌─ colima VM ────────┐',
      '│                     │     │                    │',
      '│  浏览器 tab         │ ws  │  Selena 后端       │',
      '└─────────────────────┘     └────────────────────┘'
    ].join('\n')
    expect(looksLikeDiagram(s)).toBe(true)
  })

  it('ASCII 框图', () => {
    expect(looksLikeDiagram('+------+\n| 控制 |\n+------+')).toBe(true)
  })

  it("圆角框 —— `.` 和 `'` 只在纯边框行上算柱子", () => {
    expect(looksLikeDiagram(".------.\n| 控制 |\n'------'")).toBe(true)
  })

  it('markdown 表格源码不算 —— 分隔行只有一行', () => {
    // `|---|---|` 是纯边框行且含 `|`,一行就放行的话,任何贴在代码块里的表格都会被画成图。
    // 这正是柱子行要**两**行的理由。
    expect(looksLikeDiagram('| 名字 | 说明 |\n|------|------|\n| a | 第一个 |')).toBe(false)
  })

  it('shell 管道不算 —— 有文字的行不是纯边框行', () => {
    expect(looksLikeDiagram('cat a.txt | grep foo | wc -l\nps aux | head\nls | sort')).toBe(false)
  })

  it('C 块注释不算 —— `/` `*` 不是竖向标记', () => {
    // `/*` 和 ` */` 确实是纯边框行(两个字符都在 BORDER_CH 里),但 MARK 里没有它们,
    // 所以一个柱子行都数不出来。少了「含竖向标记」这一条,每段块注释都会被画成图。
    expect(looksLikeDiagram('/*\n * 说明文字\n * 第二行\n */')).toBe(false)
  })

  it('横分隔线不算 —— 光有横线没有柱子', () => {
    expect(looksLikeDiagram('========\n标题\n========\n正文')).toBe(false)
  })

  it('figlet banner 不算 —— `_` 不在边框字符里', () => {
    expect(looksLikeDiagram(' ___ \n|   |\n|___|')).toBe(false)
  })

  it('少于三行不算', () => {
    // 上边框 + 内容 + 下边框是一张框图的最小形态。
    expect(looksLikeDiagram('+---+\n+---+')).toBe(false)
  })

  it('空框不算 —— 框里没装东西', () => {
    // ③ 那条要求「内容行的竖线落在锚点上」。纯空框没有内容行,漏判它没有损失。
    expect(looksLikeDiagram('+---+\n|   |\n+---+')).toBe(false)
  })

  it('垃圾输入不抛', () => {
    for (const s of ['', '   ', '\n\n', '一句普通的话', '|'.repeat(500), '│\n│\n│'])
      expect(() => looksLikeDiagram(s), JSON.stringify(s)).not.toThrow()
  })
})

describe('闸门', () => {
  it('放行时 after 必为 0', () => {
    const v = inspect('+------+\n|  控制  |\n+------+')
    expect(v.ok).toBe(true)
    expect(v.before).toBe(1)
    expect(v.after).toBe(0)
    expect(v.reason).toBe('')
  })

  it('拦下时 reason 非空 —— 那串字会直接显示给用户', () => {
    for (const s of ['+--+\n| 这个标签特别长 |\n+--+', 'a/\n├── b/\n└── c.ts', '┌─────┐\n│ 控制面   │\n└─────┘']) {
      const v = inspect(s)
      expect(v.ok, s).toBe(false)
      expect(v.reason.length, s).toBeGreaterThan(10)
    }
  })

  it('垃圾输入不抛', () => {
    for (const s of ['', '   ', '\n\n', '一句普通的话', '|'.repeat(500)]) {
      expect(() => inspect(s), JSON.stringify(s)).not.toThrow()
    }
  })
})
