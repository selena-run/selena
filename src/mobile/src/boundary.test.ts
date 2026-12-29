// 移动端的边界:**它不许碰渲染层**。
//
// 为什么是机制不是纪律:两边共用 `src/shared`,而 `@renderer/*` 只差一个 import 就能拉进来 ——
// 一旦拉进来,`ui-shared.tsx` 在**模块顶层**就读 `window.api.platform`(preload 桥),
// 手机上那儿什么都没有,页面当场白屏。e2e 里那台"手机" `preload: undefined` 能抓到它,
// 但要等跑到 e2e;这条在单测就红。
//
// 顺带钉住入口体积:手机端要在移动网络上冷启动,把 monaco/xterm 那种东西拖进来是灾难性的
// (桌面主包 12MB 的那个 chunk 就是前车之鉴)。

import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const DIR = __dirname

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return sources(p)
    return /\.tsx?$/.test(e.name) && !e.name.endsWith('.test.ts') ? [p] : []
  })
}

/**
 * 一个文件引了哪些模块 —— **静态 `import … from '…'` 和动态 `import('…')` 都算**。
 *
 * 动态那一半是后加的:`scan.ts` 里 `await import('jsqr')` 原本从这三条断言下面整个溜过去了
 * (正则要求 `import` 前面只有空白)。按需加载是对的,但"这个依赖存在"必须仍然被看见 ——
 * 不然哪天有人动态 import 了 `@renderer/ui-shared`,这道围栏一声不响就破了。
 */
function importsOf(text: string): string[] {
  return [
    ...[...text.matchAll(/(?:^|\n)\s*import\s[^'"]*['"]([^'"]+)['"]/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]!)
  ]
}

describe('手机端只许依赖 shared', () => {
  const files = sources(DIR)

  it('至少扫到了几个文件(不然这条测试是空转)', () => {
    expect(files.length).toBeGreaterThan(4)
  })

  // ★ `ui-shared.tsx` 在模块顶层读 `window.api.platform` —— 手机上没有那座桥,
  //   一旦被拉进来页面当场白屏。别用"记得不要 import"来防,用这条。
  it('不 import 渲染层 / monaco / xterm / React', () => {
    const bad: string[] = []
    for (const f of files) {
      for (const spec of importsOf(readFileSync(f, 'utf8'))) {
        if (/^@renderer\//.test(spec) || /(^|\/)(monaco-editor|@xterm|react|react-dom)($|\/)/.test(spec)) {
          bad.push(`${f.slice(DIR.length + 1)} → ${spec}`)
        }
        // 相对路径爬出 src/mobile 也算(`../../renderer/...`)
        if (spec.startsWith('.') && /\.\.\/\.\.\//.test(spec) && !spec.includes('/shared/')) {
          bad.push(`${f.slice(DIR.length + 1)} → ${spec}`)
        }
      }
    }
    expect(bad).toEqual([])
  })

  // ★ 跨目录只许走 `@shared/*` —— 那是两端共用判据的地方(重采样、行的样子、线格式)。
  //
  //   ⚠️ 这条规则**看不见**经 `@shared/*` 转手进来的第三方包 —— `@shared/mermaid` 里那句
  //     `import('mermaid')` 就是。那不是漏洞而是分工:这一条守的是"手机端别碰渲染层",
  //     而"别把一个重依赖拖进冷启动"由下面「入口体积」那一节守着(mermaid 一个字节都不在
  //     index.html 里)。把 shared 也拉进这条正则的话,两端共用的每一份判据都得先在这儿报备。
  //
  //   **例外只有一条,而且是白名单**:`jsqr`(扫码配对的解码器)。它进得来的理由:
  //     ① 本仓已经有它(扫码在用),不是为手机新加的依赖;
  //     ② 纯计算、不碰 DOM 也不碰 window.api —— 上面那条"白屏"的失效模式对它不成立;
  //     ③ 它是**按需 import** 的(见 scan.ts ①),冷启动一个字节都不下载。
  //   ③ 由下面「入口体积」那一节守着:一旦有人把它改成静态 import,入口会当场超闸。
  const EXTERNAL_OK = new Set(['jsqr'])

  it('跨目录的 import 只有 @shared/*(外部包白名单除外)', () => {
    const out: string[] = []
    for (const f of files) {
      for (const spec of importsOf(readFileSync(f, 'utf8'))) {
        const external = !spec.startsWith('.') && !spec.startsWith('@shared/') && !EXTERNAL_OK.has(spec)
        // 裸模块名里只允许 CSS(./style.css 是相对的,这里指的是包)
        if (external) out.push(`${f.slice(DIR.length + 1)} → ${spec}`)
      }
    }
    expect(out).toEqual([])
  })
})

describe('入口体积', () => {
  // ★ 手机要在移动网络上冷启动。这两个数字不是精确目标,是**闸** —— 红了通常意味着
  //   有人把一个重依赖拖进来了(桌面主包那 12MB 的 monaco chunk 就是前车之鉴)。
  //
  // ⚠️ 量的是**冷启动真的要下载多少**,不是"产物目录里最大的那个文件"。这一条原来写的是
  //    "每一个 .js 都不许超过 120kB",而那在只有一个 chunk 的时候恰好等价 —— 加了按需加载的
  //    jsQR(130kB,只在有人按「扫一下二维码」时才取)之后它就红了,而冷启动其实一个字节
  //    都没多。判据只能是「index.html 里引到的那些」。
  // ⚠️ **抬这个数之前先看一眼产物里多出来的是什么。** 它防的是"谁把一个包拖进了冷启动",
  //    不是"代码不许长"。抬过的记在这儿:
  //    · 120 → 125(2026-08-08,顶栏账号用量):多出来的是 mobile/src/usage.ts +
  //      shared/usage.ts 的自有代码,**没有新依赖** —— 冷启动实测 120.2kB,刚好把原来那道
  //      闸顶出去 0.2kB。抬 5 是为了不让下一个改这块的人再来动这一行。
  //    · 125 → 132(2026-08-09,会话行左滑关闭):实测 128.6kB,**全是自有代码,没有新依赖**。
  //      多出来的 3.6kB 是两批:1.2kB 在这一改之前就已经把闸顶红了(同一分支上的日志面板
  //      那几个文件),2.4kB 是 swipe-row.ts 那套手势 + `.crow` 多出来的两层结构。
  //    · 132 → 140(2026-08-09,手机上改档位):实测 129.4 → 136.1kB,**全是自有代码,
  //      没有新依赖**。多出来的 6.7kB 有一半是**数据不是代码**:模型/用心程度/编辑模式那三张
  //      单子(shared/agent-choices.ts,含每档的中文说明)第一次进手机包 —— 它们和电脑端共用
  //      同一份(两块屏不许对同一段对话说出两个不同的档位),所以这几百字节的中文字符串是
  //      买"只有一处真值"付的钱。另一半是 chat-opts.ts + main.ts 里那颗胶囊和那张面板。
  //      **刻意没有把面板拆成按需 chunk**:那颗胶囊(要模型名/档位名)每进一段对话就要画,
  //      拆完真正省下的只有面板 HTML 那不到 1kB,换来的是一次网络往返和一条异步路径。
  //    · 140 → 148(2026-08-09,手机上看图片/PDF/markdown):实测 137.0 → 139.1KiB,
  //      **全是自有代码,没有新依赖** —— 这一改最贵的那件事(markdown 渲染)一个字节都没多:
  //      `marked` 早就在冷启动包里(对话里她的回话就是 mdHtml 画的),这一屏只是把同一个函数
  //      又调了一次;图片/PDF 那条路是浏览器自己的 `<img>`/`<iframe>`,连解析器都不需要。
  //      多出来的 2.1KiB 是 file-view.ts 里那几条分支 + shared/file-kind.ts 那张表。
  //      抬 8 而不是抬 2:抬之前只剩 0.9KiB 余量,下一个人改一行注释就会红。
  //    · 148 → 156(2026-08-10,正文里的文件名可点开):实测 147.4 → 149.2KiB,
  //      **全是自有代码,没有新依赖**。多出来的 1.8KiB 三份:shared/file-mention.ts
  //      (判据 + 那张扩展名白名单 —— 白名单是**数据**,占了其中大半,而它必须和电脑端
  //      逐字一致,不然同一条回话在两块屏上变蓝的字不一样)、md.ts 的 markMentions、
  //      chat-view.ts 的 hydrateMentions。
  //      **没有拆按需 chunk**:这两个函数在 `paintChat` 里,流式每个 token 都要走一次 ——
  //      拆出去换来的是每次重画一条异步路径,而省下的不到 2KiB。
  //      ⚠️ 同一天又加了「复制」(见下条),所以现在实测是 151.2 而不是 149.2 —— 闸没有再抬。
  //    · (同日,未抬闸)手机端两颗复制键:149.2 → 151.2KiB,**全是自有代码,没有新依赖**。
  //      多出来的 2.0KiB 是 copy.ts(剪贴板两条路 + 那一下反馈 + 委托)、md.ts 的 addCodeCopy、
  //      chat-view 里那颗键。剩 4.8KiB 余量 —— 下一个人再加东西之前先量一次。
  //    · 156 → 164(2026-08-13,清单摊全 + 增量重画 + 往前翻):实测 153.7 → 156.5KiB
  //      (拿 HEAD 建了一份干净工作树各 build 一次量的),**全是自有代码,没有新依赖**。
  //      多出来的 2.8KiB 三份:
  //        ① chat-view 的 `syncRows` / `rowIndex` —— 按行对账的增量重画,外加"这颗复制键
  //           在第几行"改成从 DOM 上数(那颗键上因此不再带 `data-i`,反而省了几十字节);
  //        ② 清单卡的折叠(`is-more` + 「还有 N 条」那行)—— 数据不再砍到 8 条之后,
  //           读不完是显示的事,折叠在这一层做;
  //        ③ 往前翻那一套(`earlier` 段、`paintEarlier`、`loadEarlier`、接缝那条 meta)。
  //      **没有拆按需 chunk**:①在 `paintChat` 里(流式每个 token 走一次),③和它共用同一份
  //      状态 —— 拆出去换来的是每次重画一条异步路径,而省下的不到 3KiB(同上面文件提及那条)。
  //      抬 8 而不是抬 1:抬之前余量已经是**负的**,只抬到刚好够用的话下一个人加一行注释就会红。
  //    · 164 → 172(2026-08-23,手机上画 mermaid):实测 160.4 → 162.7KiB(拿 HEAD 建了一份
  //      干净工作树各 build 一次量的),**mermaid 本体一个字节都不在里面** —— 它在
  //      `@shared/mermaid` 那句 `import('mermaid')` 后面,落在下面 vendor/ 那批按需 chunk 里。
  //      多出来的 2.3KiB 全是胶水:mobile/src/mermaid.ts(换 DOM、还原 `<`、主题重画)+
  //      shared/mermaid.ts(主题/缓存/唯一 id,和电脑端共用)+ 三处接线。
  //      ⚠️ 抬 8 的另一半理由:抬之前**只剩 1.3KiB 余量**(160.4 已经很贴 164),
  //      也就是说这道闸在这一改之前就快自己红了,和 mermaid 无关。
  //    · 172 → 180(2026-09-25,**没有单独的"这一改"**):HEAD(3ee7349)干净工作树 build
  //      出来就是 176152B = 172.02KiB,自己超 0.02KiB —— 是上一次抬闸(2026-08-23)之后
  //      20 笔手机侧功能提交累积的,不归任何一笔。照这道闸自己定的规矩先看了多出来的是什么:
  //      `src/mobile/src/**` 里**一条第三方 import 都没有**(非相对 import 全是 `@shared/*`;
  //      `node:fs`/`node:path`/`vitest` 只出现在测试文件里),eager chunk 里也扫不到任何
  //      node_modules 路径 —— 也就是说它防的那件事("谁把一个包拖进了冷启动")没有发生,
  //      红的是自有代码在长。仍然抬 8 不抬 1,理由同上面两条:抬到刚够用等于把下一个人
  //      改一行注释就会红这件事留给下一个人。
  //    · 180 → 462(2026-09-30,shared/markdown.ts 从 marked 换成 remark/rehype-raw,
  //      详见该文件顶部注释):HEAD 干净 build 出来 465180B = 454.28KiB,抬到 462 留约 8KiB
  //      余量。**这次多出来的是新依赖,不是自有代码**——`marked`(40.6KB)换成
  //      unified + remark-parse + remark-gfm + remark-rehype + rehype-raw 全家桶(这几个包
  //      minified 实测约 343KB),净增约 280KB。根因是 marked 的 token 流是扁平的:
  //      `<details>`/`<summary>` 这类容器型原始 HTML,marked 只当成两个独立的 html token,
  //      渲染出来的真实 DOM 却是嵌套的——这个"流是平的、DOM 是嵌套的"落差让桌面端「双击块
  //      编辑」的对齐算法和标题锚点在带 `<details>` 的文档里整篇失效。rehype-raw 用 parse5
  //      (真正符合规范的 HTML5 解析器)重新解析原始 HTML 片段,容器天然被正确嵌套——这是
  //      marked 的 token 模型结构性做不到的,不是靠多写代码能补的洞。
  //      手机端此前特意绕开 remark 全家桶,就是为了不撞这道体积闸(md.ts 头部注释里写得
  //      明明白白);这次改动是用户在看过实测体积(342.8KB 全套 remark)后明确要求接受
  //      这个代价换正确性,不是谁顺手加的依赖——但仍然按这道闸自己的规矩把代价写在这儿,
  //      免得下一个人看到 462 这个数字以为它是凭空定的。
  //    · 462 → 486(2026-11-05,中文加粗/删除线收不了尾):同一棵树上 A/B 各 build 一次,
  //      466.6 → 478.1KiB。**两笔要分开看**:
  //        ① 不加插件就已经是 466.6,超闸 4.6KiB —— 上次抬闸之后累积的,不归这一改;
  //        ② 这一改 +11.5KiB,**是新依赖**:remark-cjk-friendly + remark-cjk-friendly-gfm-
  //           strikethrough(都用 /parseOnly 入口,micromark 扩展 + CJK 字符判定表)。
  //      为什么接受:`**适合做，但要收窄范围。**只做` 这种中文里加粗收不了尾、`**` 原样露出来,
  //      CommonMark 定界规则本身的洞,不加插件就只能自己重写 attention 分词器。它必须进
  //      shared/markdown.ts(桌面聊天 / md 预览 / 手机共用一份),拆不到按需 chunk 里 ——
  //      `mdHtml` 流式每个 token 都要走它。手机 PWA 已搁置,这 11.5KiB 实际没人在蜂窝网上下。
  //      仍然抬到 478.1 + 8,理由同上面几条。
  //    · 486 → 496(2026-12-13,md 文件开头的 front matter 画成代码块,f8d4c62c):A/B 在同一份
  //      干净 worktree 上各 build 一次,f8d4c62c^ 482.3 → f8d4c62c 487.6KiB(HEAD 也是 487.6)。
  //      482.3 那一半是上次抬闸后累积的,没超;超闸的 +5.3KiB **是新依赖** remark-frontmatter
  //      (micromark 的 frontmatter 扩展 + mdast 转换)。它也必须在 shared/markdown.ts 里静态
  //      import:`frontmatterEnd()`(md-blocks.ts 双击块编辑的块对齐用)和带 front matter 的 processor 都同步要它,
  //      拆进按需 chunk 就得把这两条同步 API 改成异步。不用它的话,就得自己手写 yaml/toml
  //      定界识别,等于重写一个刚落地的功能,只为了一个已搁置的 PWA。抬到 487.6 + 8,理由同上面几条。
  const MAX_EAGER_KB = 496
  /** 我们自己的按需 chunk 上限 —— 卡得死一点,红了通常就是代码在乱长。 */
  const MAX_LAZY_KB = 200
  /**
   * `assets/vendor/` 里那些**纯第三方**按需 chunk 的上限(谁进这个目录由
   * vite.mobile.config.ts 的 `chunkFileNames` 定:chunk 里的模块全在 node_modules 下)。
   *
   * 为什么不能和上面共用一个数:一整个库按需拉进来时,判据不可能是"小"。mermaid 按图种拆成
   * 六十来个 chunk,核心那个 683kB、最大的 cynefin 688kB —— 而**真正会下载的是其中一小撮**:
   * 一张流程图 = core + flowDiagram + layout + dagre ≈ 790kB(gzip 后约 205kB,服务端会压,
   * 见 main/phone-server.ts 的 `sendStatic`;而且带哈希的文件名让它只下这一次,
   * 见同一处的 `staticCache`),别的图种一个字节都不取。
   *
   * 那这道闸还守着什么?**守"没人在这条路上偷偷塞进 monaco"** —— 它那个主 chunk 是 11.6MB,
   * 一撞就红。数字取在"比 mermaid 最大那块宽裕一点,比任何一个编辑器/终端都小得多"。
   */
  const MAX_VENDOR_KB = 800
  /**
   * 明确放行的**单个**超标 chunk,键是文件名前缀。宁可一条条列,也不把上面那个数抬上去
   * —— 抬闸是一次性放行"所有以后的胖依赖",列白名单是只放行这一个、且下一个人能看见理由。
   *
   * · `vendor/elk.bundled-` = **elkjs**,@mermaid-js/layout-elk 的布局引擎。独立成一块是因为有两处
   *   引它:适配层自己,和给它改行为的 `@shared/mermaid-elk`(两处必须是同一份实例)。
   *   elkjs 是 GWT 把 Java 版 ELK 编译出来的,1.4MB min / 439kB gzip,没有更小的替代 ——
   *   这就是正交路由的价钱。为什么还是要它:同一张真图(设计文档 那张)
   *   在 dagre 下 43% 的线段是斜的、41% 的边标签被子图边框压住;ELK 下斜线段 8%、
   *   被压标签 0 个、画布窄 35%。
   *   为什么手机也得付这笔钱:`@shared/mermaid` 头上那条不变式 ——「同一条回话在两块屏上
   *   不能是两张图」。只给电脑端开就是把它作废。
   *   真实代价没有 1.4MB 那么吓人:它挂在 `wantsElk()` 后面,**只有真画流程图那一次**才下,
   *   带哈希的文件名让它只下这一次(main/phone-server.ts 的 `staticCache`),而且服务端压过
   *   (`sendStatic`)—— 落到蜂窝网上是 439kB 的一次性开销(适配层那块 `vendor/render-` 另算,没超上面的闸)。
   */
  const OVERSIZE_OK: Record<string, number> = { 'vendor/elk.bundled-': 1500 }

  const dir = join(DIR, '..', '..', '..', 'out', 'mobile', 'assets')
  const html = join(DIR, '..', '..', '..', 'out', 'mobile', 'index.html')

  /** 产物里的 JS,相对 `assets/` 的路径。**要下潜一层** —— 第三方按需 chunk 在 vendor/ 里。 */
  function bundles(): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? readdirSync(join(dir, e.name))
            .filter((f) => f.endsWith('.js'))
            .map((f) => `${e.name}/${f}`)
        : e.name.endsWith('.js')
          ? [e.name]
          : []
    )
  }

  /** index.html 里引到的那些 —— 页面一打开就会去取的,也就是"冷启动"。 */
  const eagerSet = (): Set<string> =>
    new Set([...readFileSync(html, 'utf8').matchAll(/(?:src|href)="[^"]*?assets\/([^"]+\.js)"/g)].map((m) => m[1]!))

  it('冷启动就要下的 JS 加起来不超过闸值', () => {
    if (!existsSync(dir) || !existsSync(html)) return // 没 build 过就跳过(单测不该强制先 build)
    // 入口 `<script type="module">` + vite 为同步子 chunk 插的 `<link rel="modulepreload">`
    // —— 页面一打开就会去取的,全在这份 HTML 里。
    const eager = eagerSet()
    expect(eager.size, 'index.html 里应该至少引到一个 JS(引不到就说明这条断言在空转)').toBeGreaterThan(0)
    const total = [...eager].reduce((s, f) => s + statSync(join(dir, f)).size / 1024, 0)
    expect(total, `冷启动 JS = ${total.toFixed(1)}kB(${[...eager].join(', ')})`).toBeLessThan(MAX_EAGER_KB)
  })

  // ★ 「手机上能画 mermaid」这件事**整个立在这条不变式上**:它按需加载,所以冷启动不变。
  //   单独写一条而不是靠上面那个总量:总量闸有几 KiB 的松动,而 mermaid 真漏进来是 683kB ——
  //   那时它会以一种看不出根因的方式炸(「怎么突然超了 500kB」)。这条直接把话说出来。
  it('mermaid 那批第三方 chunk 一个都不在冷启动里', () => {
    if (!existsSync(dir) || !existsSync(html)) return
    const eager = [...eagerSet()]
    expect(eager.filter((f) => f.startsWith('vendor/')), 'vendor/ 是按需的家,index.html 不该引到它').toEqual([])
    // 门槛是 MAX_EAGER_KB 不是 MAX_LAZY_KB(2026-09-30 前是后者):MAX_LAZY_KB 管的是
    // *我们自己*按需 chunk 的预算,和"冷启动里混进一个大文件"这件事是两回事——只是此前
    // 冷启动只有一个几十 KB 的入口文件,200 这个数刚好也顺手卡住了那件事。换成 remark 之后
    // 入口本身就有 454KiB(见 MAX_EAGER_KB 上面的 2026-09-30 记录),再拿 200 当"大文件"
    // 门槛这条测试就会对着一个已经被批准的数字常年报警。真正要防的还是同一件事:
    // 有没有一个单文件大到接近/超过整个冷启动预算——那正是 MAX_EAGER_KB 该管的数。
    const fat = eager.filter((f) => statSync(join(dir, f)).size / 1024 > MAX_EAGER_KB)
    expect(fat, '冷启动里出现了大 chunk —— 多半是谁把一个按需依赖改成静态 import 了').toEqual([])
  })

  it('按需 chunk 也各有上限', () => {
    if (!existsSync(dir) || !existsSync(html)) return
    const eager = eagerSet()
    for (const f of bundles().filter((f) => !eager.has(f))) {
      const kb = statSync(join(dir, f)).size / 1024
      const named = Object.entries(OVERSIZE_OK).find(([p]) => f.startsWith(p))?.[1]
      const cap = named ?? (f.startsWith('vendor/') ? MAX_VENDOR_KB : MAX_LAZY_KB)
      expect(kb, `${f} = ${kb.toFixed(1)}kB`).toBeLessThan(cap)
    }
  })

  // 白名单是给**已知**的胖依赖开的口子,不是给"以后可能有的"。前缀哪天对不上任何产物
  // (比如 mermaid 换了 layout 包、或者我们不用 ELK 了),这条会先红 —— 提醒把口子收回去,
  // 而不是让它一直留着替下一个碰巧同名的 chunk 挡枪。
  it('放行名单里的每一条都还对得上真实产物', () => {
    if (!existsSync(dir)) return
    const all = bundles()
    for (const p of Object.keys(OVERSIZE_OK))
      expect(all.filter((f) => f.startsWith(p)), `${p} 已经没有对应的 chunk 了`).not.toEqual([])
  })
})
