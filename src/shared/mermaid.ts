// ```mermaid 源码 → SVG。**两端共用的那一半**(电脑端 renderer/mermaid-blocks.ts、
// 手机端 mobile/src/mermaid.ts 都调它)。
//
// 为什么这个文件在 shared 而 DOM 后处理不在:两端「怎么把图塞回那段 HTML 里」是**不一样**的
//  · 电脑端:`pre > code.language-mermaid` 整个换成一个 `.md-mermaid`(聊天那条路更是走
//    react-markdown 的组件,压根没有 `pre` 可换);
//  · 手机端:每个 `pre` 外面已经被 md.ts 包了一层 `.codeblock` + 一颗复制键,要换的是里层。
// 而「怎么画出这张 SVG」两端必须逐字一样 —— 同一条回话在两块屏上不能是两张图。所以切在这儿:
// 上面这一半共用,下面那一半各写各的。
//
// ⚠️ **这个文件碰 `document`,主进程不许 import。** 它只在两个渲染端跑;mermaid 的 render()
//    要把图挂进一个临时 DOM 里量文字宽度,Node 里没有这东西(mermaid-cli 为此背了个
//    puppeteer)。shared 下大多数文件是纯函数,这个不是。
//
// 为什么是 dynamic import:mermaid 打包后 min 约 2.8 MB(核心那一块就 1.1 MB),按图种还会
// 各自再拉一个 chunk。绝大多数会话里一张图都没有,不能让所有人替它买单 —— 手机端尤其,
// 那道冷启动闸只有 164kB(mobile/src/boundary.test.ts)。

/** 一次渲染的结果:成了给 svg,没成给 err(语法错在边写边看时是常态,不是异常)。 */
export type MermaidResult = { svg: string; err?: undefined } | { svg?: undefined; err: string }

/**
 * 一张 skin 给的调色板。**这个文件不去读它** —— 由调用方算好传进来。
 *
 * 为什么不在这儿读:token 要从 DOM 上的 `--mmd-*` 解析(`renderer/src/skins/mermaid-theme.ts`),
 * 而这个文件是**两端共用**的 —— 手机端没有 skin 这一层,也没有那些 token。让它去 import
 * 渲染端的模块就把 shared → renderer 的依赖方向反过来了,手机端还会被迫打包一段用不到的
 * 代码。所以形状是:**shared 只管"拿到调色板就用它",谁有 skin 谁自己算。**
 *
 * `id` 必须编进调色板里**每一个**值:它同时是缓存键和「要不要重新 initialize」的判据,
 * 少编一个,那个值改了就会读到上一张缓存的图 —— 而且不报错。
 */
export type MermaidPalette = { id: string; vars: Record<string, string | boolean> }

/** 渲染过的图缓存。键含主题**和 skin 调色板** —— 换主题/换皮必须重画,mermaid 的配色是**烤进 SVG** 的。
 *  失败也缓存:聊天流式渲染时同一个残缺片段会被反复问到,不缓存就是每帧一次 parse。
 *
 *  存的是 **Promise 而不是结果**:这样"还在画"和"画完了"是同一件东西,同一张图被并发问到
 *  时第二个人直接搭上第一个人的车。手机上这一下省的是 683kB 的 chunk 拉两遍。 */
const cache = new Map<string, Promise<MermaidResult>>()
/**
 * 已经画完的那些图的**同步**副本,键同 `cache`。
 *
 * 为什么光有上面那份 Promise 缓存不够:调用方拿到的永远是个 Promise,哪怕图早就画好了,
 * 结果也要等一个微任务才回得来。对**重新挂载**的调用方(`MermaidFigure` 把 svg 存在自己的
 * useState 里,组件一卸载就归零)这一拍是致命的 —— 它那一帧只能先按 fallback(原样的代码块)
 * 布局,下一拍才换成图,于是这张图的高度当场变一次。一两张无所谓,聊天时间线拖选时临时
 * 扩容成全量渲染(chat-views.tsx 的 `selectExpand`)会一口气重挂几十张,几十次高度变化叠起来
 * 就是几百上千像素的位移 —— 人正按着鼠标拖选,画面在他手底下漂,选中的于是不是他划过的那段。
 * 有了这份同步副本,画过的图重新挂载时**首帧就是终值高度**,根本不产生那次位移。
 */
const ready = new Map<string, MermaidResult>()
let seq = 0
/** 上一张图画完之前不开下一张,见 `render` 头上那段。 */
let chain: Promise<unknown> = Promise.resolve()
let mermaidP: Promise<typeof import('mermaid').default> | null = null
let elkP: Promise<void> | null = null
let confLoaded: string | null = null

type MermaidTheme = 'dark' | 'default'
/** `dagre` 是 mermaid 自带的默认布局;`elk` 要额外注册,见 `wantsElk`。 */
type MermaidLayout = 'dagre' | 'elk'

/**
 * 这段源码该不该走 ELK 布局。**只认 flowchart(`graph` 是它的老写法)**,别的一律 dagre。
 *
 * 为什么值得开:拿 设计文档 那张真图量过(浏览器里逐配置画、量重叠面积和
 * 斜线段占比),dagre 下 43% 的线段是斜的、41% 的边标签被子图边框压住;ELK 的正交路由下
 * 斜线段 8%、被压标签 0 个、画布还窄了 35%。`curve: step` 能把斜线压到 3% 但标签照样被压,
 * 治不了根 —— 标签被压是**布局**没给它留位置,不是连线画法的事。
 *
 * 为什么要挑图种,而不是全局开:`layout` 是**全局配置**,可 ELK 只实现了一部分图种。
 * 12 种图种逐个试下来,**mindmap 在 `layout:'elk'` 下直接抛**
 * `Cannot read properties of null (reading 're')`;时序图/甘特/饼图那些不受影响,状态机和
 * 类图能画但尺寸变了 —— 也就是说 ELK 的影响面比"只管 flowchart"要宽,不挑就是拿一张图的
 * 排版去赌另外十一种。而用户实际抱怨的、ELK 也确实修好的,就是 flowchart 这一种。
 *
 * 判定前要剥掉两种前缀,它们都合法且常见:YAML frontmatter(`---` 夹的那段)、
 * `%%{init: …}%%` 指令和 `%%` 注释行。剥完取第一个词。
 */
export function wantsElk(src: string): boolean {
  // trimStart() 连 BOM 一起吃掉 —— U+FEFF 在 ECMAScript 里就属于 WhiteSpace。
  let s = src.trimStart()
  if (s.startsWith('---')) {
    const end = s.indexOf('\n---', 3)
    if (end >= 0) s = s.slice(s.indexOf('\n', end + 1) + 1).trimStart()
  }
  // `%%{…}%%` 指令可以连着写好几条,`%%` 注释行也可能夹在中间。
  for (;;) {
    const t = s.replace(/^%%\{[\s\S]*?\}%%[ \t]*\r?\n?/, '').replace(/^%%[^\n]*\r?\n/, '')
    if (t === s) break
    s = t.trimStart()
  }
  return /^(flowchart|graph)\b/.test(s)
}

/** `initialize()` 要传的那一整份配置,主路径和「临时调大 state 间距重渲一次」共用同一份构造 —
 *  两边若各写一遍,改一处(比如 `wrappingWidth`)就很容易漏改另一处。 */
function buildConf(
  theme: MermaidTheme,
  layout: MermaidLayout,
  palette: MermaidPalette | null,
  stateOverride?: { rankSpacing: number; nodeSpacing: number }
) {
  return {
    startOnLoad: false, // 我们自己控制时机;它默认会去扫全文档
    securityLevel: 'strict' as const, // 禁掉图里的 <script>/click 回调
    // 有皮就走 `base` + 覆盖:mermaid 会拿我们给的色**往下推**没列到的那一百多个变量。
    // 走 `dark` + 覆盖的话,没列到的仍是 VS 那套灰蓝,两套色相语言硬撞
    // (理由和 monaco-theme.ts 的 `inherit: false` 逐字相同)。
    theme: palette ? ('base' as const) : theme,
    ...(palette ? { themeVariables: palette.vars } : {}),
    layout,
    fontFamily: 'var(--font-ui, system-ui), sans-serif',
    // flowchart 节点框的宽度是量出来的,但量法有个真缺口:`labelHelper()`(dagre 和 elk
    // 两条路都一样,mermaid.core 的 chunk-GMAD6QVW.mjs:487 / OSK3NFVY.mjs:349 与
    // layout-elk 的 chunk-WBNQJVSO.mjs:181 逐字同一份代码)先把标签 div 的 CSS 宽度**钉死**
    // 在 `flowchart.wrappingWidth`(不给就是 mermaid 内置的 200px),再拿这个已经被钉宽的
    // div 去 `getBoundingClientRect()`。div 有显式 CSS `width`,这个 API 报的就是那个宽度
    // 本身,不会因为里头有一段**折不开**的英文/标识符(没有空格,`fail-open:body_too_large`
    // 这种)溢出去就跟着变宽——于是节点框按 200px 定案,而真实文字比 200px 宽的那一截照样
    // 画出来,视觉上就是文字探出框外。
    // 2026-09-15 实测复现(falcon-5 的 docs/rate-limit-design.md §1,倒影皮暗色皮,
    // macOS 真机):`allow · fail-open:body_too_large` 这类无空格长标识符被切在框外;同一段
    // 源码在这台 Linux 沙盒里换个字体量出来又刚好卡在 200px 内侧,所以本地一直复现不了
    // ——这条 bug 本身**不挑字体**,是字体度量结果卡没卡过 200 这根线的运气问题。
    // 修法不是去改 mermaid 的量法(那是三方包内部实现,改不了),是把这根线本身挪宽,让
    // Selena 实际会画的这类技术标识符(蛇形/点号连接,常见 20~30 字符)大概率量不到它。
    // 320 只是"够用不夸张"的取值,不是量出来的精确下限——真要求精确下限得反过来对着每种
    // 字体/DPI 扫一遍,投入产出不成比例。
    flowchart: { wrappingWidth: 320 },
    // 只有 mermaid-collision.ts 发现 stateDiagram-v2 自环标签和别的标签重叠时才会传这个 ——
    // 调大 dagre 的排布间距,让它重新把图撑开(取舍见 mermaid-collision.ts 头注释)。
    ...(stateOverride ? { state: stateOverride } : {})
  }
}

async function getMermaid(
  theme: MermaidTheme,
  layout: MermaidLayout,
  palette: MermaidPalette | null,
  stateOverride?: { rankSpacing: number; nodeSpacing: number }
): Promise<typeof import('mermaid').default> {
  if (!mermaidP) mermaidP = import('mermaid').then((m) => m.default)
  const m = await mermaidP
  if (layout === 'elk') {
    // 注册本身几乎不要钱:包的入口只有 543 字节,真正的 elkjs(约 1.3 MB)藏在它每个
    // layout 的 `loader` 后面,mermaid 只有在真的用这个布局画图时才去 import。
    // 也就是说不画 flowchart 的会话一个字节都不下载。
    if (!elkP)
      elkP = import('./mermaid-elk').then((e) => {
        m.registerLayoutLoaders(e.default)
      })
    await elkP
  }
  // initialize 是幂等的、可重复调 —— 换主题/换布局/换皮时必须再调一次,它没有单独的 setter。
  // 能这么随便重调是因为 render 是**串行**的(见下面那段),不存在"改到一半被别人看见"。
  //
  // ⚠️ 这里**依赖 initialize 是"整份重置"而不是"往上合并"**,而这一点是查过实现的,不是猜的:
  //   `initialize` → `setSiteConfig(conf)`,而它第一句是 `siteConfig = assignWithDepth({}, defaultConfig)`
  //   然后才合并 conf(mermaid 11 的 config.ts)。所以从点阵皮切回 Selena 时,上一次给的
  //   `themeVariables` 会被**整份丢掉**,不会有半套皮色黏在内置主题上。要是哪天它改成合并语义,
  //   表现就是「切回 Selena 后 mermaid 还是 PICO-8 色」—— 那时的修法是显式传一份空覆盖,
  //   而不是在这儿加缓存判断。§10 那支探针(MM3)专门盯这个方向。
  //
  // `stateOverride` 这条路**不走这份缓存判断**:它是「临时调大间距重渲一次」用的,每次都要
  // 真 initialize,而且用完必须让下一次正常调用强制重新 initialize(见调用处 `confLoaded = null`)
  // —— 否则这份放大过的 state 间距会黏在下一张完全无关的图上。
  if (stateOverride) {
    m.initialize(buildConf(theme, layout, palette, stateOverride))
    return m
  }
  const conf = theme + '/' + layout + '/' + (palette?.id ?? '-')
  if (confLoaded !== conf) {
    m.initialize(buildConf(theme, layout, palette))
    confLoaded = conf
  }
  return m
}

/**
 * stateDiagram-v2 的自环标签不参与 dagre 的间距协商,长一点就可能和相邻边标签撞上
 * (病根见 mermaid-collision.ts 头注释)。检测到之后**重渲**(不是事后拼接 SVG 坐标)——
 * 逐级调大 `state.rankSpacing`/`nodeSpacing`,图会变高,但实测这组取值单调消除重叠
 * (`.wave-probe/overlap-sweep.mjs` 2026-10-16)。每一级都是 dagre 的一次真实合法布局,
 * 不是在猜一个"看起来空"的坐标去硬塞——这是它能比 `widenEdgeLabels`/`deJogSvg` 更敢重试
 * 好几次的原因:那两个「只在确定空的地方动一点」,这个「重新布一次完整的局」。
 */
const STATE_RETRY_SPACINGS = [
  { rankSpacing: 110, nodeSpacing: 60 },
  { rankSpacing: 150, nodeSpacing: 60 },
  { rankSpacing: 200, nodeSpacing: 60 },
  { rankSpacing: 260, nodeSpacing: 60 }
]

/**
 * Chromium 在懒加载的图种 chunk(`stateDiagram-v2-*.js` 这类)在磁盘上已经不在时,会原样把
 * fetch 失败的整条文件路径甩出来。这不是这段源码写错了——是**这个窗口里已经跑起来的 JS**
 * 引用的还是上一次构建的哈希文件名,而磁盘上(`scripts/package.sh` 的 `--install`:先 `mv` 走
 * 旧 app 再整份 `cp -R` 新的进去,不等窗口里已加载的 JS 换血)已经是下一次构建、哈希对不上了。
 * 把它认出来换成人话,别把一整条 `file:///Applications/Selena.app/...` 甩给用户当报错看。
 */
function isStaleChunkError(message: string): boolean {
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(
    message
  )
}

/**
 * mermaid 的 pipe 边标签(`-->|label|`)不加引号时,标签里裸着的 `(`/`)` 会被它的词法分析器
 * 当成另一种 token 的起点(圆角节点 `A(text)` 那一路)而不是纯文本,`.task(id:)` 这种
 * 函数调用式的标签于是直接 parse 失败——而这类标签是**常见写法**(方法名、接口签名),没有
 * 任何视觉提示告诉作者"这儿必须加引号"。
 *
 * 实测确认(node + jsdom + 真 mermaid 11.17):`|.task(id:)|` 报 parse error,`|".task(id:)"|`
 * 原样画出来——加引号是解析器认的转义方式,不是猜的。
 *
 * 只在 `render()` 的 catch 分支里当兜底用,不在成功路径上碰源码:这样不会动到本来就画得出来
 * 的图,出错时才试着「看起来像边标签且含裸括号」的那几处自动补引号再画一次。
 */
function quoteUnquotedPipeLabels(src: string): string {
  return src.replace(/\|([^|\n]*)\|/g, (whole: string, label: string) => {
    const trimmed = label.trim()
    if (!trimmed || (trimmed.startsWith('"') && trimmed.endsWith('"'))) return whole
    if (!/[()]/.test(trimmed)) return whole
    return `|"${label.replace(/"/g, '&quot;')}"|`
  })
}

/**
 * 一段 mermaid 源码 → SVG 字符串。**永不抛异常**,语法错走 `err`。
 *
 * 同一段源码 + 同一个主题只会真的画一次,并发问到的人共用同一个 Promise。
 */
export function mermaidSvg(
  src: string,
  dark: boolean,
  palette: MermaidPalette | null = null
): Promise<MermaidResult> {
  const theme: MermaidTheme = dark ? 'dark' : 'default'
  // ⚠️ 调色板的 id 必须进键。少了它,从 Selena 切到点阵皮之后同一段源码会命中**上一张皮**
  //   画的那张缓存图 —— 而且那不是"没生效",是"生效了但看不出来什么时候会生效"
  //   (只有从没画过的图才是新色)。这类 bug 最难看出来,所以键里宁可多编。
  const key = cacheKey(src, theme, palette)
  let p = cache.get(key)
  if (!p) {
    // 排到队尾。`chain` 只用来定次序,前一张画砸了不能挡住后一张 —— render 自己
    // 已经吞掉了所有异常,这里再 catch 一次是防它哪天不吞了。
    p = chain.then(
      () => render(src, theme, palette),
      () => render(src, theme, palette)
    )
    chain = p
    cache.set(key, p)
    // 画完了同步存一份,给 `mermaidSvgReady` 用(见 `ready` 的头注)。`render` 永不抛、
    // 上面那两个 handler 也兜过一层,所以这里的 then 不会有未处理的 rejection。
    void p.then((r) => ready.set(key, r))
  }
  return p
}

/** `cache`/`ready` 共用的键。⚠️ 调色板的 id 必须在里头,理由见 `mermaidSvg` 里那条 ⚠️。 */
function cacheKey(src: string, theme: MermaidTheme, palette: MermaidPalette | null): string {
  return theme + '/' + (palette?.id ?? '-') + '\n' + src
}

/**
 * 这段源码在这个主题/调色板下**已经画完**的结果;还没画过(或还在画)就返回 null。
 *
 * 同步,不排队、不触发渲染 —— 纯粹是查一下 `ready`。调用方该有的形状是"有就直接用,没有
 * 就照常 `mermaidSvg()` 去画",而不是拿它当判据决定要不要画。
 */
export function mermaidSvgReady(
  src: string,
  dark: boolean,
  palette: MermaidPalette | null = null
): MermaidResult | null {
  return ready.get(cacheKey(src, dark ? 'dark' : 'default', palette)) ?? null
}

/**
 * 真正画一张图。**串行**执行(由 `mermaidSvg` 的 `chain` 保证),原因有两条,都不是性能:
 *
 * ① **mermaid 是全局单例。** `initialize()` 是进程级的,主题和布局都存在它那儿(见
 *    `getMermaid`)。两张配置不同的图并排画,后 initialize 的那次会把前一张改掉 ——
 *    自从布局也按图种切(`wantsElk`),这条从"换主题时才发生"变成了**每一张图都可能发生**。
 * ② **它在渲染中途会让出事件循环。** v11 的 render 是
 *    「建临时容器 `#d<id>` → `await Diagram.fromText()` → 回来 `select('#d<id>').node().firstChild`」,
 *    那个 await 第一次要现下这张图对应的图种 chunk(flowchart 61kB),手机 5G 上是几百毫秒到
 *    几秒。这段窗口里 body 上同时挂着好几个临时容器,谁的清理错一格,别人就拿到 null,
 *    表现是 **`null is not an object (evaluating 'C.firstChild')`** —— 2026-08-23 手机端
 *    第一次真用起来就是炸在这儿(见 mermaid.test.ts 头上那段)。
 *
 * 串行之后 body 上任何时刻最多一个临时容器,①②一起没了。代价是三张图的耗时相加,
 * 但它们本来就抢同一个 JS 线程,而 mermaid 的 chunk 只在第一张时下载。
 */
async function render(
  src: string,
  theme: MermaidTheme,
  palette: MermaidPalette | null,
  layout: MermaidLayout = wantsElk(src) ? 'elk' : 'dagre'
): Promise<MermaidResult> {
  // id 必须每次唯一:mermaid 用它给 SVG 内部的 class 加前缀,重了两张图会串样式。
  const id = `md-mmd-${++seq}`
  try {
    const m = await getMermaid(theme, layout, palette)
    let { svg } = await m.render(id, src)
    // 只在 mermaid 自己宣称这是 stateDiagram 时才查、且源码里没有作者自己写的 `%%{init}%%`
    // 指令时才接管(有就说明作者对配置有自己的想法,别覆盖——`fixNodeContrast`/`widenEdgeLabels`
    // 都没有这条顾虑是因为它们只补一个作者大概率没手调过的细节,这里要动的是整体间距,
    // 冲突面更大)。只在**真检测到重叠**时才重渲,没问题的状态图一次都不会多画。
    if (svg.includes('aria-roledescription="stateDiagram"') && !/%%\{[\s\S]*?\}%%/.test(src)) {
      const { hasOverlap } = await import('./mermaid-collision')
      if (hasOverlap(svg)) {
        for (const spacing of STATE_RETRY_SPACINGS) {
          const retryId = `md-mmd-${++seq}`
          try {
            const retryM = await getMermaid(theme, layout, palette, spacing)
            const retried = await retryM.render(retryId, src)
            svg = retried.svg // 即使没能清零,间距越大重叠越少(实测单调),留着目前这版总比原图强
            if (!hasOverlap(svg)) break
          } finally {
            document.getElementById(`d${retryId}`)?.remove()
          }
        }
        // 用完临时放大的 state 间距,强制下一次正常调用(不管画的是不是状态图)重新 initialize,
        // 别把这份放大值黏在下一张无关的图上。
        confLoaded = null
      }
    }
    // 边标签(边上那行字)顶到 mermaid 写死的 200px 就探框——dagre、elk 两条布局路都有
    // 这个缺口,且不认 `flowchart.wrappingWidth`(病根见 mermaid-edgelabel.ts 头注释),
    // 所以这一步**不按 layout 分支**,两条路都要走。同样是 dynamic import,理由和下面
    // mermaid-jog 那条一致:非急用,不该占手机端冷启动的份额。
    const { widenEdgeLabels } = await import('./mermaid-edgelabel')
    svg = widenEdgeLabels(svg)
    // 节点被 `style X fill:...` 单独调过底色,文字色没跟着调就可能撞成同一档亮度看不清
    // (病根见 mermaid-contrast.ts 头注释)。和上面 widenEdgeLabels 同一个理由用 dynamic import。
    const { fixNodeContrast } = await import('./mermaid-contrast')
    svg = fixNodeContrast(svg)
    // ELK 的正交路由会在连线快出节点的地方留下十来像素的小台阶(病根和取舍见 mermaid-jog.ts)。
    // 只在 ELK 这条路上抹:dagre 画的是三次贝塞尔,一个台阶都没有(语料实测 0/235)。
    //
    // ⚠️ **必须是 dynamic import**,理由和上面 mermaid 本身那条一模一样:这个文件是**急加载**
    //   的(手机端 index chunk 里),而 mermaid-jog 只有真画了 flowchart 才用得上。写成静态
    //   import 实测把手机端冷启动从 171.x kB 顶到 172.1 kB —— 正好撞破 boundary.test.ts 那道
    //   172kB 的闸。走到这儿时 2.8MB 的 mermaid 早就在下了,这一下不额外花任何东西。
    if (layout !== 'elk') return { svg }
    const { deJogSvg } = await import('./mermaid-jog')
    return { svg: deJogSvg(svg) }
  } catch (e) {
    // ELK 砸了就退回 dagre 再画一次。图丑总好过一行报错 —— 而且这条路是我们**替作者选的**
    // (源码里没写要用 ELK),选错了不该由他来承担。mindmap 已经证明 ELK 会整个抛。
    if (layout === 'elk') {
      document.getElementById(`d${id}`)?.remove()
      return render(src, theme, palette, 'dagre')
    }
    const message = (e instanceof Error ? e.message : String(e || '渲染失败')).split('\n')[0]
    if (isStaleChunkError(message)) return { err: 'Selena 有新版本,重启应用后再画这张图' }
    // 裸括号边标签那条兜底:只试一次,失败就回原始错误——改过的源码画出来的报错位置
    // 对不上作者写的那份,比原始错误更误导人。
    const fixed = quoteUnquotedPipeLabels(src)
    if (fixed !== src) {
      document.getElementById(`d${id}`)?.remove()
      const retried = await render(fixed, theme, palette, layout)
      if (retried.svg) return retried
    }
    return { err: message }
  } finally {
    // 语法错时 mermaid 会把临时容器留在 body 上 —— 它的 `throw` 在自己那句
    // removeTempElements() 之前,画成功的那条路它自己收拾。不摘掉就一直堆。
    // ⚠️ 这里只能摘**自己这一个**(`d` + 本次 id)。原先写的是全局 `seq`,那是上面
    //    ② 那个 bug 的来源:先画完的把后画的容器删了。
    document.getElementById(`d${id}`)?.remove()
  }
}
