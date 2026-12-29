// @vitest-environment jsdom
//
// 钉的是 `mermaidSvg` 的**并发**行为,不是它画得对不对(画得对不对由真 mermaid 负责,
// 这儿把它整个 mock 掉了)。
//
// 为什么专门有这一份:2026-08-23 手机端第一次真用起来就炸了 ——
// `mermaid 画不出来:null is not an object (evaluating 'C.firstChild')`。根因是清理临时
// 容器那句读的是**全局** seq 而不是本次的 id,于是先画完的那张把后画的那张的容器删了。
// 而 mermaid 内部长这样(dist/mermaid.core.mjs,v11.17):
//
//     appendDivSvgG(root, id, enclosingDivID)        // ← 建容器 #d<id>
//     diag = await Diagram.fromText(text, ...)       // ← **让出事件循环**,第一次要现下图种 chunk
//     const element = root.select('#d' + id).node()  // ← 容器没了就是 null
//     const svg = element.firstChild                 // ← 炸在这里(minify 后 element 叫 C)
//
// 那个 await 在本机是几毫秒、在手机 5G 上是几百毫秒到几秒 —— 所以电脑端一直没露头。
// 下面的假 render 逐段复刻了这个结构(建容器 → await → 回来检查容器还在),少了中间那个
// await 这条测试就永远是绿的,看不出任何问题。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 每个 src 在「让出事件循环」那一步要停多久(毫秒),用来编排谁先谁后完成。 */
let delay: Record<string, number> = {}
/** render 被真正调用了几次,拿来验 in-flight 去重。 */
let calls: string[] = []
/** initialize 收到过的主题,验换主题时确实重新 initialize 了。 */
let themes: string[] = []
/** initialize 收到过的布局,验按图种切 dagre/elk。 */
let layouts: string[] = []
/** initialize 收到过的 themeVariables,验换 skin 时那份覆盖真的换了(§8 mermaid 那一行)。 */
let themeVars: unknown[] = []
/** ELK 的 layout loader 注册了几次 —— 只该一次,而且不画 flowchart 时一次都没有。 */
let elkRegs = 0
/** 让哪些源码在 elk 布局下抛,用来验退回 dagre。 */
let elkBoom = new Set<string>()

vi.mock('@mermaid-js/layout-elk', () => ({ default: [{ name: 'elk' }] }))

vi.mock('mermaid', () => ({
  default: {
    initialize: (opt: { theme: string; layout?: string; themeVariables?: unknown }) => {
      themes.push(opt.theme)
      layouts.push(opt.layout ?? 'dagre')
      themeVars.push(opt.themeVariables)
    },
    registerLayoutLoaders: () => {
      elkRegs++
    },
    render: async (id: string, src: string) => {
      calls.push(src)
      const div = document.createElement('div')
      div.id = 'd' + id
      div.innerHTML = '<svg></svg>'
      document.body.append(div)

      await new Promise((r) => setTimeout(r, delay[src] ?? 0))

      const element = document.getElementById('d' + id)
      // 真 mermaid 在这儿是 `element.firstChild`;容器被人删掉就是这句报的错。
      if (!element) throw new TypeError("null is not an object (evaluating 'C.firstChild')")
      // 语法错那条路径 mermaid 是 `throw` 在 removeTempElements() **之前**,容器会留在
      // body 上 —— 所以这儿故意不删,由被测代码负责收拾。ELK 抛也一样(实测 mindmap),
      // 所以这条也摆在删容器之前:退回 dagre 时上一次的容器还挂着,得有人收。
      if (elkBoom.has(src) && layouts[layouts.length - 1] === 'elk')
        throw new TypeError("Cannot read properties of null (reading 're')")
      if (src.includes('BOOM')) throw new Error('Parse error on line 2:\n  ^^^')
      if (src.includes('STALE_CHUNK'))
        throw new TypeError(
          'Failed to fetch dynamically imported module: file:///Applications/Selena.app/Contents/Resources/app/out/renderer/assets/stateDiagram-v2-MP3YSRHH-BezyHCMA.js'
        )
      element.remove()
      return { svg: `<svg data-src="${src}"></svg>` }
    }
  }
}))

type Mod = typeof import('./mermaid')
let mermaid: Mod

beforeEach(async () => {
  delay = {}
  calls = []
  themes = []
  layouts = []
  themeVars = []
  elkRegs = 0
  elkBoom = new Set()
  document.body.innerHTML = ''
  // 模块级的 cache / seq 会跨用例串,每条都拿一份新的。
  vi.resetModules()
  mermaid = await import('./mermaid')
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('mermaidSvg', () => {
  it('两张图并发画,先画完的那张不许删掉后画那张的容器', async () => {
    // A 先完成、B 后完成 —— 这个次序是必须的:出事的是「A 的清理落在 B 的 await 窗口里」。
    delay['A'] = 0
    delay['B'] = 30
    const [a, b] = await Promise.all([mermaid.mermaidSvg('A', false), mermaid.mermaidSvg('B', false)])
    expect(a.err, 'A 自己应该好好的').toBeUndefined()
    // 修之前这里是 err: "null is not an object (evaluating 'C.firstChild')"
    expect(b.err, 'B 被 A 的清理误伤了').toBeUndefined()
    expect(b.svg).toContain('data-src="B"')
  })

  it('三张图并发,一张都不能少', async () => {
    delay['X'] = 0
    delay['Y'] = 10
    delay['Z'] = 20
    const out = await Promise.all(['X', 'Y', 'Z'].map((s) => mermaid.mermaidSvg(s, false)))
    expect(out.map((r) => r.err)).toEqual([undefined, undefined, undefined])
  })

  it('同一张图并发问两次,只画一次(手机上那一次是 683kB 的 chunk)', async () => {
    delay['same'] = 20
    const [p, q] = await Promise.all([mermaid.mermaidSvg('same', false), mermaid.mermaidSvg('same', false)])
    expect(calls).toEqual(['same'])
    expect(p.svg).toBe(q.svg)
  })

  it('画完不留垃圾:成功和失败都不能把临时容器落在 body 上', async () => {
    await mermaid.mermaidSvg('ok', false)
    expect(document.body.children.length, '成功路径 mermaid 自己会清').toBe(0)
    const bad = await mermaid.mermaidSvg('BOOM', false)
    expect(bad.err).toBe('Parse error on line 2:')
    // 失败路径 mermaid 不清(它 throw 在 removeTempElements 之前),得我们收拾。
    expect(document.body.children.length, '失败路径的容器没人收').toBe(0)
  })

  it('同一张图换个主题要重画,而且 initialize 跟着换', async () => {
    await mermaid.mermaidSvg('t', false)
    await mermaid.mermaidSvg('t', true)
    expect(calls).toEqual(['t', 't'])
    expect(themes).toEqual(['default', 'dark'])
    // 换回来走缓存,不再 initialize
    await mermaid.mermaidSvg('t', false)
    expect(calls).toEqual(['t', 't'])
  })

  // skin 那一路的三条,合成一个用例 —— 它们是同一条链上的三个环节(键 / 主题名 / 覆盖),
  // 拆开写会让"换皮之后拿到上一张皮的缓存图"这个真实故障分散在三个绿灯里。
  it('换 skin 也要重画:调色板 id 进缓存键,themeVariables 跟着换,不给皮就回内置主题', async () => {
    const A = { id: 'mint:aaa', vars: { background: '#0d0d17', darkMode: true } }
    const B = { id: 'other:bbb', vars: { background: '#ffffff', darkMode: false } }
    await mermaid.mermaidSvg('t', true, A)
    await mermaid.mermaidSvg('t', true, B)
    // 同一段源码 + 同一个明暗,只有皮不同 —— 必须画两次。少了这一条,换皮之后看到的是
    // 上一张皮画的那张缓存图(而且只有"从没画过的图"才是新色,最难看出来)。
    expect(calls).toEqual(['t', 't'])
    // 有皮就走 base:没列到的一百多个变量由 mermaid 从我们给的色往下推(见 getMermaid 那条注)。
    expect(themes).toEqual(['base', 'base'])
    expect(themeVars).toEqual([A.vars, B.vars])
    // 回到第一张皮:走缓存,不重画
    await mermaid.mermaidSvg('t', true, A)
    expect(calls).toEqual(['t', 't'])
    // 不给皮 = 又一个键,而且主题名回到内置的 dark、**不带任何覆盖**
    await mermaid.mermaidSvg('t', true)
    expect(calls).toEqual(['t', 't', 't'])
    expect(themes.at(-1)).toBe('dark')
    expect(themeVars.at(-1)).toBeUndefined()
  })

  it('失败也进缓存:同一段坏源码不会画第二次', async () => {
    const one = await mermaid.mermaidSvg('BOOM', false)
    const two = await mermaid.mermaidSvg('BOOM', false)
    expect(calls).toEqual(['BOOM'])
    expect(two.err).toBe(one.err)
  })

  it('图种 chunk 拉不到时不把整条 file:// 路径甩给用户,换成「有新版本」', async () => {
    const bad = await mermaid.mermaidSvg('STALE_CHUNK', false)
    expect(bad.err).toBe('Selena 有新版本,重启应用后再画这张图')
  })

  it('永不抛:mermaid 怎么炸都只走 err', async () => {
    delay['A'] = 0
    delay['B'] = 30
    const r = await Promise.all([mermaid.mermaidSvg('A', false), mermaid.mermaidSvg('BOOM-x', false)])
    expect(r[1].err).toBeTruthy()
    expect(r[1].svg).toBeUndefined()
  })
})

// 起因:用户抱怨流程图「线上标签被覆盖、连线弯弯扭扭」。实测同一张真图(设计文档
// 那张)在 dagre 下 43% 的线段是斜的、41% 的边标签被子图边框压住;换 ELK 之后斜线段 8%、被压
// 标签 0 个、画布还窄了 35%。但 ELK 是**全局** layout 配置而它只覆盖一部分图种(mindmap 在它
// 底下直接抛),所以只能按图种挑着开 —— 下面钉的就是「挑得对」和「挑错了能退回来」。
describe('wantsElk', () => {
  const yes = ['flowchart TB\n A-->B', 'graph LR\n A-->B', '  \n\nflowchart LR\n A-->B']
  const no = [
    'sequenceDiagram\n A->>B: x',
    'mindmap\n root((r))\n  A', // ELK 下会整个抛,绝不能进
    'stateDiagram-v2\n [*] --> A',
    'flowchartish\n A-->B' // \b 边界:别把前缀相同的图种也算进来
  ]

  it('只有 flowchart / graph 走 ELK', async () => {
    for (const s of yes) expect(mermaid.wantsElk(s), s).toBe(true)
    for (const s of no) expect(mermaid.wantsElk(s), s).toBe(false)
  })

  it('开头的 BOM 不影响判定', () => {
    // 靠的是 trimStart():U+FEFF 在 ECMAScript 里算 WhiteSpace,不用单独 replace。
    const BOM = String.fromCharCode(0xfeff) // 写成字面量会被 no-irregular-whitespace 拦下
    expect(mermaid.wantsElk(BOM + 'flowchart TB\n A-->B')).toBe(true)
  })

  it('剥掉 frontmatter 再看第一个词', () => {
    expect(mermaid.wantsElk('---\ntitle: 架构\n---\nflowchart TB\n A-->B')).toBe(true)
    expect(mermaid.wantsElk('---\ntitle: 时序\n---\nsequenceDiagram\n A->>B: x')).toBe(false)
  })

  it('剥掉 %%{init}%% 指令和 %% 注释', () => {
    expect(mermaid.wantsElk("%%{init: {'theme':'dark'}}%%\nflowchart TB\n A-->B")).toBe(true)
    expect(mermaid.wantsElk('%% 这是注释\n%% 还有一行\ngraph LR\n A-->B')).toBe(true)
    // 两种前缀混着来 —— 剥前缀是个循环,不是只剥一次。
    expect(mermaid.wantsElk("---\ntitle: t\n---\n%%{init: {}}%%\n%% c\nflowchart TB\n A-->B")).toBe(true)
  })
})

describe('ELK 布局', () => {
  const FLOW = 'flowchart TB\n  A-->B'
  const SEQ = 'sequenceDiagram\n  A->>B: x'

  it('flowchart 走 elk,别的走 dagre,注册只发生一次', async () => {
    await mermaid.mermaidSvg(FLOW, false)
    expect(layouts).toEqual(['elk'])
    expect(elkRegs).toBe(1)
    await mermaid.mermaidSvg(SEQ, false)
    expect(layouts).toEqual(['elk', 'dagre'])
    await mermaid.mermaidSvg(FLOW + '\n  B-->C', false)
    expect(layouts).toEqual(['elk', 'dagre', 'elk'])
    // registerLayoutLoaders 只该调一次 —— 它后面挂着那 1.3 MB 的 elkjs loader。
    expect(elkRegs).toBe(1)
  })

  it('整段会话没有 flowchart 时,elk 那个包一个字节都不碰', async () => {
    await mermaid.mermaidSvg(SEQ, false)
    await mermaid.mermaidSvg('pie title p\n "A" : 1', false)
    expect(layouts).toEqual(['dagre'])
    expect(elkRegs).toBe(0)
  })

  it('ELK 砸了退回 dagre 重画一次,用户看到的是图不是报错', async () => {
    elkBoom.add(FLOW)
    const r = await mermaid.mermaidSvg(FLOW, false)
    expect(r.err, '不该把我们自己选 ELK 的锅甩给作者').toBeUndefined()
    expect(r.svg).toContain('data-src=')
    expect(layouts).toEqual(['elk', 'dagre'])
    expect(calls).toEqual([FLOW, FLOW])
    // 退回前那一次的临时容器得收干净,不然下一张图的 firstChild 又是 null。
    expect(document.body.children.length).toBe(0)
  })

  it('退回后的 dagre 也画不出来,才轮到 err —— 而且只退一次', async () => {
    const src = 'flowchart TB\n  BOOM'
    elkBoom.add(src)
    const r = await mermaid.mermaidSvg(src, false)
    expect(r.err).toBe('Parse error on line 2:')
    expect(calls).toEqual([src, src])
    expect(document.body.children.length).toBe(0)
  })
})
