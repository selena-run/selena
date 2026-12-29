// svgbob 管线的**回归基线**:29 段中文 ASCII 图,走完整管线(闸门 → 真 wasm → 收拾输出),
// 钉住每一张的判定和几何。
//
// ━━ 为什么钉 SVG 的宽高而不只钉「画出来了」 ━━
//
// 这条管线最危险的失效方式**不报错**:归一化器是在替一个具体的 svgbob 版本纠错
// (shared/svgbob-normalize.ts 的 `Quirks`),配错了的症状是**图悄悄窄两列** —— 框还是闭合的,
// 没有异常、没有 skip,只有肉眼盯着才看得出右边框贴到了字上。宽度是唯一会红的指标。
// 具体到今天:`SVGBOB_WASM_1_0.quoteCjkShift` 若被改成 true,L3/q2 会从 176 变成 160。
//
// ━━ 这些数字从哪来 ━━
//
// 2026-08-24 用真 wasm 跑出来、**逐张目视复核**过的。不是「先跑一遍再把输出粘进来」——
// 这批用例的每一张都和 kroki 上的 svgbob 0.7.6 做过形状级比对(27/29 逐坐标相同,
// 不同的 2 张 wasm 更好),所以它们是**双后端交叉验证过的**地面真相。
//
// ⚠️ 模板字符串里的图**必须顶格写**。缩进是这些图的内容(corpus/03 的入口框就靠 8 个前导
//    空格居中),任何 dedent 都会改变被测对象。丑,但这里丑是正确的。

import { describe, it, expect, vi } from 'vitest'

// svgbob.ts 顶层 import electron 只为了 `app.getAppPath()` 找那个 .wasm。
// 指到 cwd(仓库根)⇒ 找到 node_modules/svgbob-wasm/,于是这套测试跑的是**真引擎**。
vi.mock('electron', () => ({ app: { getAppPath: () => process.cwd() } }))

import { renderSvgbob, shapeSvg, unglueCjk, wasmSearchPaths } from './svgbob'
import { SVGBOB_WASM_1_0 } from '../shared/svgbob-normalize'

type Case = {
  name: string
  src: string
  /** 闸门放行没有。 */
  ok: boolean
  /** ok=false 时被哪条判据拦下(Note 的 kind)。 */
  why?: string
  /** ok=true 时真 wasm 画出来的几何。 */
  g?: { w: number; h: number; shapes: number; texts: number }
}

/** 从 SVG 里量出可比较的几件事。`-1` 是那个铺底的 `<rect class="backdrop">`,它不是图形。 */
function geo(svg: string): { w: number; h: number; shapes: number; texts: number } {
  const m = svg.match(/width="(\d+)" height="(\d+)"/)
  if (!m) throw new Error('SVG 上没有 width/height:' + svg.slice(0, 120))
  const n = (re: RegExp): number => [...svg.matchAll(re)].length
  return { w: +m[1], h: +m[2], shapes: n(/<(rect|line|path|circle|polygon)\b/g) - 1, texts: n(/<text\b/g) }
}

const CASES: Case[] = [
  {
    name: 'corpus/01-两框',
    src: `+----------+      +----------+
|  控制面  | ---> |  执行面  |
+----------+      +----------+`,
    ok: true,
    g: { w: 248, h: 64, shapes: 9, texts: 6 }
  },
  {
    name: 'corpus/02-三层',
    src: `+--------------------+
|      渲染层        |
+--------------------+
|      主进程        |
+--------------------+
|     harness        |
+--------------------+`,
    ok: true,
    g: { w: 184, h: 128, shapes: 11, texts: 7 }
  },
  {
    name: 'corpus/03-分叉',
    src: `        +---------+
        |  入口   |
        +----+----+
             |
      +------+------+
      |             |
      v             v
 +---------+   +---------+
 | 本地执行 |   | 远端执行 |
 +---------+   +---------+`,
    ok: true,
    g: { w: 216, h: 176, shapes: 17, texts: 10 }
  },
  {
    name: 'corpus/04-时序',
    src: `渲染层        主进程        harness
  |             |             |
  |--发起请求-->|             |
  |             |--转译------>|
  |             |<--流式回包--|
  |<--推送------|             |
  |             |             |`,
    ok: true,
    g: { w: 288, h: 128, shapes: 20, texts: 19 }
  },
  {
    name: 'corpus/05-嵌套',
    src: `+--------------------------+
|  Selena 控制面           |
|  +--------------------+  |
|  |   会话管理器        |  |
|  +--------------------+  |
+--------------------------+`,
    ok: true,
    g: { w: 232, h: 112, shapes: 7, texts: 9 }
  },
  {
    name: 'corpus/06-带标签箭头',
    src: `+--------+   IPC 通道    +--------+
| 渲染层 | ------------> | 主进程 |
+--------+               +--------+`,
    ok: true,
    g: { w: 288, h: 64, shapes: 9, texts: 9 }
  },
  {
    name: 'corpus/07-状态机',
    src: `  +--------+  启动   +--------+  完成   +--------+
  |  空闲  | ------> |  运行  | ------> |  结束  |
  +--------+         +--------+         +--------+`,
    ok: true,
    g: { w: 408, h: 64, shapes: 12, texts: 10 }
  },
  {
    name: 'corpus/08-中英混',
    src: `+------------------+      +------------------+
| agent-ipc 主进程 | ---> | harness 执行进程 |
+------------------+      +------------------+`,
    ok: true,
    g: { w: 376, h: 64, shapes: 10, texts: 10 }
  },
  {
    name: 'corpus/09-管道',
    src: `+------+    +------+    +------+    +------+
| 输入 |--->| 解析 |--->| 转译 |--->| 输出 |
+------+    +------+    +------+    +------+`,
    ok: true,
    g: { w: 360, h: 64, shapes: 24, texts: 8 }
  },
  {
    name: 'corpus/10-左右分栏',
    src: `+---------------+---------------+
|    本地模式    |    远端模式    |
+---------------+---------------+
|  直接起进程    |  走 SSH 隧道   |
|  无网络依赖    |  需要凭据      |
+---------------+---------------+`,
    ok: true,
    // texts 26 而不是 25:`走 SSH` 命中 `eatsCjkSpace`,svgbob 发的是一个 `走SSH`,
    // 被 unglueCjk 拆成两段(`走`@154 + `SSH`@178,中间那格空格补回来了)。
    g: { w: 272, h: 112, shapes: 11, texts: 26 }
  },
  {
    name: 'corpus/11-拓扑',
    src: `              +----------+
              |  网关    |
              +-----+----+
                    |
        +-----------+-----------+
        |           |           |
   +---------+ +---------+ +---------+
   | 节点 A  | | 节点 B  | | 节点 C  |
   +---------+ +---------+ +---------+`,
    ok: true,
    // texts 11 而不是 8:三个 `点 A/B/C` 都命中 `eatsCjkSpace`,各拆出一段。
    g: { w: 312, h: 160, shapes: 16, texts: 11 }
  },
  {
    name: 'corpus/12-单列',
    src: `+--------------+
|  读取配置    |
+--------------+
       |
       v
+--------------+
|  校验凭据    |
+--------------+
       |
       v
+--------------+
|  建立连接    |
+--------------+`,
    ok: true,
    g: { w: 136, h: 224, shapes: 12, texts: 12 }
  },
  {
    name: 'corpus/13-注释引线',
    src: `+-------------+
|  会话缓冲   |  <-- 这里会溢出
+-------------+`,
    ok: true,
    g: { w: 248, h: 64, shapes: 8, texts: 9 }
  },
  {
    name: 'corpus/14-斜线',
    // String.raw:那两根 `\` 是图元,普通模板字符串里 `\ ` 会被当转义吃掉。
    src: String.raw`     +--------+
     |  入口  |
     +--------+
      /      \
     v        v
+-------+  +-------+
| 左分支 |  | 右分支 |
+-------+  +-------+`,
    ok: true,
    g: { w: 168, h: 144, shapes: 12, texts: 8 }
  },
  {
    name: 'corpus/15-圆角',
    src: `.----------.      .----------.
|  控制面  |----->|  执行面  |
'----------'      '----------'`,
    ok: true,
    g: { w: 248, h: 64, shapes: 16, texts: 6 }
  },
  {
    name: 'corpus/16-emoji',
    src: `+-------------+      +-------------+
|  ✅ 成功    | ---> |  ❌ 失败    |
+-------------+      +-------------+`,
    ok: true,
    g: { w: 296, h: 64, shapes: 9, texts: 4 }
  },
  {
    name: 'corpus/17-长标签',
    src: `+----------------------------------+
|  这是一个比较长的中文说明文字      |
+----------------------------------+`,
    ok: true,
    g: { w: 296, h: 64, shapes: 6, texts: 14 }
  },
  {
    name: 'corpus/18-矩阵',
    src: `+--------+--------+--------+
|  运行时 |  位置  |  后端  |
+--------+--------+--------+
|  本地   |  同机  |  直连  |
+--------+--------+--------+
|  远端   |  跨网  |  隧道  |
+--------+--------+--------+`,
    ok: true,
    g: { w: 232, h: 128, shapes: 13, texts: 19 }
  },
  {
    name: 'corpus/19-树',
    src: `项目根目录
  |
  +-- src/
  |    |
  |    +-- 主进程
  |    +-- 渲染层
  |
  +-- 配置文件`,
    ok: false,
    why: 'file-tree'
  },
  {
    name: 'corpus/20-混合',
    src: `+-----------+  注册   +-----------+
|  插件 A   |-------->|           |
+-----------+         |  调度中心  |
+-----------+  注册   |           |
|  插件 B   |-------->|           |
+-----------+         +-----+-----+
                            |
                            v
                      +-----------+
                      |  执行队列  |
                      +-----------+`,
    ok: true,
    // texts 18 而不是 16:两处 `件 A/B` 命中 `eatsCjkSpace`,各拆出一段。
    g: { w: 288, h: 192, shapes: 22, texts: 18 }
  },
  {
    name: 'lim/L1-无边框行',
    src: `渲染层        主进程       harness
  |             |            |
  |--发起请求-->|            |
  |             |--转译----->|
  |<--推送------|            |`,
    ok: true,
    g: { w: 280, h: 96, shapes: 17, texts: 15 }
  },
  {
    // 唯一「归一化动了手、结果仍是坏的」那一类:内容行被推宽,上下边框跟不上。
    name: 'lim/L2-内容超长',
    src: `+--------+      +--------+
| 这个标签特别长 | ---> |  短  |
+--------+      +--------+`,
    ok: false,
    why: 'overflow'
  },
  {
    // 引号里 4 个宽字符。`quoteCjkShift` 若被误开,这里会从 176 缩到 160 —— 这条是那个开关的哨兵。
    name: 'lim/L3-引号含中文',
    src: `+-------------------+
| "控制面/执行面"   |
+-------------------+`,
    ok: true,
    g: { w: 176, h: 64, shapes: 6, texts: 1 }
  },
  {
    name: 'lim/L4-树带斜杠',
    src: `项目根目录/
  +-- src/
  +-- 配置/`,
    ok: false,
    why: 'file-tree'
  },
  {
    name: 'q/q1-slash',
    // String.raw:`\c` 里那根反斜杠要原样进 svgbob(引号段里它是文本,不是转义)。
    src: String.raw`+-----------+      +---------------+
| "src/"    | ---> | "a/b\c*d|e"   |
+-----------+      +---------------+`,
    ok: true,
    g: { w: 296, h: 64, shapes: 9, texts: 2 }
  },
  {
    name: 'q/q2-cjk-in-quote',
    src: `+-------------------+
| "控制面/执行面"   |
+-------------------+`,
    ok: true,
    g: { w: 176, h: 64, shapes: 6, texts: 1 }
  },
  {
    name: 'q/q3-cjk-before-quote',
    src: `+---------------------------+
|  控制面 "a/b" 执行面      |
+---------------------------+`,
    ok: true,
    g: { w: 240, h: 64, shapes: 6, texts: 7 }
  },
  {
    // 「整行加引号想躲开图元」—— 人遇到目录树时的第一反应,而它比不加引号更坏(upstream #79)。
    name: 'q/q4-tree',
    src: `"project/"
"├── src/"
"│   ├── main/"
"│   └── renderer/"
"└── package.json"`,
    ok: false,
    why: 'file-tree'
  },
  {
    name: 'q/q5-markers',
    src: `+---------------------+
| "o--> * x -- . ' /" |
+---------------------+`,
    ok: true,
    g: { w: 192, h: 64, shapes: 6, texts: 1 }
  }
]

describe('svgbob 语料回归', () => {
  it('29 张全部对得上基线', () => {
    // 一次跑完再一起断言:29 张里错一张就红,但报告里能看到**全部**差异 ——
    // 逐张 `it()` 的话第一张红了后面照跑,却要翻 29 条结果才拼得出「哪几张变了」。
    const got: string[] = []
    const want: string[] = []
    for (const c of CASES) {
      const r = renderSvgbob(c.src)
      want.push(c.ok ? `${c.name} ok ${JSON.stringify(c.g)}` : `${c.name} skip(${c.why})`)
      if (!r.svg) got.push(`${c.name} skip → ${r.skip}`)
      else got.push(`${c.name} ok ${JSON.stringify(geo(r.svg))}`)
    }
    // ok=false 的那几张只比「被拦了」和原因关键词,不比整句文案(文案是给人看的,会改)。
    for (let i = 0; i < CASES.length; i++) {
      const c = CASES[i]
      if (c.ok) expect(got[i], c.name).toBe(want[i])
      else expect(got[i], c.name).toMatch(/ skip → /)
    }
    expect(CASES.filter((c) => c.ok).length).toBe(25)
  })

  it('被拦的 4 张,原因说得出所以然', () => {
    const reason = (name: string): string => {
      const c = CASES.find((x) => x.name === name)
      if (!c) throw new Error('没有这个用例:' + name)
      return renderSvgbob(c.src).skip ?? ''
    }
    // 目录树:三张都得指向 upstream #79,不能退化成笼统的「对齐失败」。
    for (const n of ['corpus/19-树', 'lim/L4-树带斜杠', 'q/q4-tree']) expect(reason(n), n).toContain('#79')
    // 超长:得说出是**第几行**,不然人无从改起。
    expect(reason('lim/L2-内容超长')).toMatch(/第 2 行/)
  })

  it('画出来的 SVG 里没有 <style>,根节点带 class="svgbob"', () => {
    // 这两条是「切主题不用重画」和「不污染同页 mermaid」的物理前提,不是风格偏好。
    const r = renderSvgbob(CASES[0].src)
    expect(r.svg).toBeTruthy()
    expect(r.svg).not.toContain('<style>')
    expect(r.svg).toMatch(/^<svg class="svgbob"/)
  })

  it('同一页两张图的内部 id 不撞', () => {
    // svgbob 的 marker 叫写死的 `arrow`/`circle`/…,不加前缀就是一页上的重复 id。
    const a = renderSvgbob(CASES[0].src).svg ?? ''
    const b = renderSvgbob(CASES[8].src).svg ?? ''
    const ids = (s: string): string[] => [...s.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
    expect(ids(a).length).toBeGreaterThan(0)
    expect(ids(a).filter((x) => ids(b).includes(x))).toEqual([])
  })

  it('汉字是逐字发的独立 <text>,所以 textLength 不碰它们', () => {
    // 这条是「加 textLength 不会把汉字拉变形」的依据 —— 依据在**引擎的行为**上,
    // 不在我们的代码里,所以必须由测试盯着:哪天它改成整段发,这里先红。
    const svg = renderSvgbob(CASES[0].src).svg ?? ''
    expect(svg).toMatch(/<text[^>]*>控<\/text>/)
    // 单字符不加 textLength(加了是空操作,还徒增 30 字节)
    expect(svg).not.toMatch(/<text[^>]*textLength[^>]*>控<\/text>/)
    // 01 号图里**一个** textLength 都不该有 —— 六段文字全是单个汉字。
    expect(svg).not.toContain('textLength')
    // 而 ASCII 段是整段发的,必须被钉在网格上:`harness` 7 个字符 = 7 格 = 56px。
    const mixed = renderSvgbob(CASES[7].src).svg ?? ''
    expect(mixed).toMatch(/textLength="56" lengthAdjust="spacing">harness</)
  })

  it('垃圾输入不抛,只是不画', () => {
    for (const s of ['', '   ', '一段普通的中文句子,没有任何框', '\u0000\u0001']) {
      expect(() => renderSvgbob(s)).not.toThrow()
    }
  })
})

describe('shapeSvg', () => {
  const RAW =
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="16">' +
    '<style>line{stroke:black}</style>' +
    '<defs><marker id="arrow"><polygon points="0,0"/></marker></defs>' +
    '<line marker-end="url(#arrow)" x1="0" y1="0" x2="8" y2="0"/>' +
    '<text x="4" y="12">abcd</text><text x="20" y="12">控</text></svg>'

  it('删 style、加 class、给 id 和 url(#…) 同时加前缀', () => {
    const s = shapeSvg(RAW, 'zz')
    expect(s).not.toContain('<style>')
    expect(s).toContain('<svg class="svgbob"')
    expect(s).toContain('id="zz-arrow"')
    expect(s).toContain('url(#zz-arrow)')
  })

  it('textLength = 显示格数 × 8,单字符跳过', () => {
    const s = shapeSvg(RAW, 'zz')
    expect(s).toContain('<text x="4" y="12" textLength="32" lengthAdjust="spacing">abcd</text>')
    expect(s).toContain('<text x="20" y="12">控</text>')
  })

  it('按显示宽度算,不是按字符数', () => {
    // 「控制」两个汉字 = 4 格 = 32px。按 `length` 算会得出 16px,窄一半。
    const s = shapeSvg('<svg width="1" height="1"><text x="0">控制</text></svg>', 't')
    expect(s).toContain('textLength="32"')
  })

  it('吞空格:同段里的宽→窄边界拆开,并补回那一格', () => {
    const s = shapeSvg('<svg width="1" height="1"><text x="50" y="60">程wasm</text></svg>', 't')
    // `程` 拆出来是单字符,按 ③ 那道闸不标 textLength;`wasm` 4 格 = 32
    expect(s).toContain('<text x="50" y="60">程</text>')
    expect(s).toContain('<text x="74" y="60" textLength="32" lengthAdjust="spacing">wasm</text>')
  })

  it('引号段豁免 —— 它整段发出来,里面的宽→窄不是被吞的空格', () => {
    const raw = '<svg width="1" height="1"><text x="18" y="28">控制面/执行面</text></svg>'
    // 不给源码 ⇒ 认不出引号 ⇒ 在 `面/` 处误拆(这正是 shapeSvg 第 4 参存在的理由)
    expect(shapeSvg(raw, 't')).toContain('x="74"')
    // 给了源码 ⇒ 整段留着,textLength = 13 格 × 8
    const ok = shapeSvg(raw, 't', SVGBOB_WASM_1_0, '| "控制面/执行面" |')
    expect(ok).toContain('<text x="18" y="28" textLength="104" lengthAdjust="spacing">控制面/执行面</text>')
  })

  it('实体先还原再量宽度', () => {
    // `&amp;` 是 1 格不是 5 格 —— 不还原的话这段文字会被拉成 5 倍宽。
    const s = shapeSvg('<svg width="1" height="1"><text x="0">a&amp;b</text></svg>', 't')
    expect(s).toContain('textLength="24"')
  })
})

describe('unglueCjk', () => {
  /**
   * 这张表是**受控实验的记录**,不是我们设计的接口 —— 左列是 svgbob 真实发出来的段
   * (跑 `renderSvgbob` 抓 `<text>` 得到的),右列是它本该是的样子。改这里之前先重跑实验。
   *
   * 判据只有一条:同段内出现「宽字符紧跟窄字符」⇒ 那里有一个被 svgbob 吃掉的空格。
   */
  const T: Array<[string, number, Array<[number, string]>, string]> = [
    ['宽→窄:拆,并把吞掉的一格还回去', 50, [[50, '程'], [74, 'wasm']], '`主进程 wasm` 的尾段'],
    ['窄→宽:不能拆', 18, [[18, 'a主']], '源码里它们本就紧贴,拆了会凭空插一个空格'],
    ['纯汉字:不碰', 18, [[18, '进程']], '没有窄字符,没有边界'],
    ['纯 ASCII:不碰', 18, [[18, 'wasm']], '同上'],
    ['数字也算窄', 34, [[34, '程'], [58, '458']], '`进程 458 KB`'],
    ['ambiguous 算 1 列 ⇒ 不中招', 18, [[18, '①a']], '① 宽度 1,窄→窄,没有宽→窄边界'],
    // `主 a主 b` ⇒ svgbob 发成一段 `主a主b`@18。两处宽→窄边界(主→a、主→b)各断一次,
    // 中间的 `a主` 合在一起无害:它渲染出来就是 a@42 + 主@50,和拆开逐字发完全同址。
    ['一段里两处边界:累积右移', 18, [[18, '主'], [42, 'a主'], [74, 'b']], '`主 a主 b`'],
    ['宽→窄→宽:只在宽→窄处断一次', 18, [[18, '主'], [42, 'a主']], '`主 a主`'],
    ['单字符不动', 18, [[18, '主']], '长度 1,循环里根本不会出现边界']
  ]
  for (const [name, x, want, why] of T) {
    it(`${name} —— ${why}`, () => {
      const text = want.map(([, t]) => t).join('')
      expect(unglueCjk(x, text)).toEqual(want.map(([gx, t]) => ({ x: gx, text: t })))
    })
  }

  it('拆点之后的坐标可以对得上真图', () => {
    // corpus/10 的实测值:走@154 占 2 格到 170,补回吞掉的 8px ⇒ SSH@178,3 格结束在 202,
    // 而 svgbob 自己发的下一段「隧」在 210 —— 正好隔一格空格。偏移不传染,所以这样就闭合了。
    expect(unglueCjk(154, '走SSH')).toEqual([
      { x: 154, text: '走' },
      { x: 178, text: 'SSH' }
    ])
  })
})

describe('wasmSearchPaths', () => {
  it('dev 和打包两种布局都指向 node_modules 里那份', () => {
    const p = wasmSearchPaths({ appPath: '/repo', resourcesPath: '/app/Contents/Resources' })
    expect(p[0]).toBe('/repo/node_modules/svgbob-wasm/svgbob_wasm_bg.wasm')
    // 兜底那条只在哪天开了 asar 时才用得上,但落点得是对的
    expect(p[1]).toBe('/app/Contents/Resources/app.asar.unpacked/node_modules/svgbob-wasm/svgbob_wasm_bg.wasm')
  })
})
