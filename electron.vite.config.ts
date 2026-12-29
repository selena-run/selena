import { readdirSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

// A3 (production CSP): the packaged app loads the renderer via file://, where
// response-header CSP doesn't apply — the <meta> tag in index.html is the ONLY
// enforcement point. index.html ships the LOOSE dev policy (Vite HMR needs inline
// scripts + ws:); this plugin swaps in the STRICT policy when building for
// production. Kept strict-compatible with our stack: scripts are bundled ('self',
// no inline), Monaco/xterm inject <style> (style-src 'unsafe-inline' stays) and
// spawn blob workers (worker-src blob:), images may be data: (pasted previews).
// frame-src selena-preview: 是编辑器里 .html / .pdf 的预览 iframe(src/main/html-preview.ts);
// default-src 'self' 会把它挡掉,而症状只是一块空白,控制台那条违规极易被当成别的问题。
// media-src selena-preview: 是编辑器里音视频那个 <video>/<audio> —— 同一条坑,且**只在打包版
// 才踩**(dev 那份 CSP 宽)。2026-08-19 实测:少这一条,audio.error.code=4 + 一条
// "Loading media from 'selena-preview://…' violates … default-src 'self'";加上就解得出时长。
// ⚠️ Keep img-src in sync with the response-header PROD_CSP in src/main/index.ts:
// the browser enforces the INTERSECTION of this <meta> policy and that header, so a
// scheme missing here (e.g. selena-img: for persisted wallpaper/chat images) is
// blocked in prod even though the header allows it.
const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: selena-img:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' selena-preview:; media-src 'self' selena-preview:; base-uri 'self'; form-action 'self'"

/** 认 index.html 里那枚 CSP meta 的 content。改 index.html 的排版时这条要跟着走。 */
const CSP_META = /(http-equiv="Content-Security-Policy"\s*\n?\s*content=")[^"]*(")/

function prodCsp(): Plugin {
  return {
    name: 'selena-prod-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const out = html.replace(CSP_META, `$1${PROD_CSP}$2`)
      // 匹配不上就**炸掉构建**。这是整条链路上唯一"该响却不会响"的地方:index.html 里那枚
      // meta 的排版/属性顺序一变,替换就静默失败,于是宽松的 dev 策略(script-src
      // 'unsafe-inline' + ws:)原样出货到生产 —— 构建绿、测试绿、没有任何报错,而应用的
      // 脚本注入防线已经没了。宁可在这里让人修构建,也不要那种沉默。
      if (out === html) {
        throw new Error(
          'selena-prod-csp: 没能在 index.html 里替换 CSP meta —— 严格策略没进构建产物。\n' +
            '  很可能是那枚 <meta http-equiv="Content-Security-Policy"> 的排版变了,\n' +
            '  把 electron.vite.config.ts 的 CSP_META 正则跟着改一下。'
        )
      }
      return out
    }
  }
}

// ── 悬空 require 自检(main / preload) ────────────────────────────────────────
//
// 主/preload 是 **CJS** bundle,而 rollup **不解析 `require()`**:源码里写一句
// `require('./model-config')`,它会**原样**留在 `out/main/index.js` 里,指向一个
// `out/main/` 下根本不存在的文件。typecheck 绿、build 绿、单测绿、e2e 也可能绿 ——
// 只有运行到那一行才 `Cannot find module './model-config'` 闪退。
// 2026-08-26 就这么炸过:那句 require 在 ipc-context 的 `makeSession()` 里,于是
// **主对话第一次提问**必崩,而秘书走的是静态 import 的另一条路、全程正常 —— 症状看着
// 像"某个功能坏了",实际是产物里有个洞。同类源码写法里 `require('electron')` 之所以没事,
// 是因为 electron 是 external(真的在 node_modules 语义下能解析到)。
//
// 判据取"本次 emit 的文件表 ∪ 落盘后 out 里的文件",两者取并是为了不误伤别的插件/脚本
// 拷进去的资源(那类文件运行期真的在)。挂 `writeBundle` 而不是 `generateBundle`,就是为了
// 等文件真的落盘之后再看磁盘。**`npm run dev` 也走这条**(dev 下 main/preload 同样过 rollup),
// 所以不必等打包才发现。
//
// 认不出的一种写法:`require(变量)`。那是另一类风险,这里不管 —— 别以为绿了就等于零风险。
const CJS_CANDIDATES = ['', '.js', '.json', '.node', '/index.js', '/index.json']

/** 产物里的相对 `require('./x')` / `import('./x')`;只认字面量。 */
const RELATIVE_SPEC = /(?:require|import)\(\s*(['"`])(\.[^'"`]*)\1\s*\)/g

/** 递归列出 dir 下的文件,返回相对 dir 的 posix 路径。 */
function listFiles(dir: string, base: string = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

function noDanglingRequires(target: 'main' | 'preload'): Plugin {
  return {
    name: `selena-no-dangling-requires-${target}`,
    writeBundle(options, bundle) {
      if (!options.dir) return
      const present = new Set<string>([...Object.keys(bundle), ...listFiles(options.dir)])
      const bad: string[] = []
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk') continue
        const here = posix.dirname(fileName)
        for (const [, , spec] of chunk.code.matchAll(RELATIVE_SPEC)) {
          const resolved = posix.normalize(posix.join(here, spec))
          if (resolved.startsWith('..')) {
            // 逃出 out/ 之外,这里核不了。真有意图这么写的话,改这段代码顺便说明理由。
            bad.push(`  ${fileName}: require('${spec}') 指到 out/ 外面,无法核实`)
            continue
          }
          if (!CJS_CANDIDATES.some((ext) => present.has(resolved + ext))) {
            bad.push(`  ${fileName}: require('${spec}') → 产物里没有 ${resolved}`)
          }
        }
      }
      if (bad.length) {
        throw new Error(
          `selena-no-dangling-requires(${target}): 产物里有解析不到的相对 require —— ` +
            '运行到那一行就是 `Cannot find module` 闪退。\n' +
            bad.join('\n') +
            '\n  多半是源码里写了 CJS 的 `require(\'./x\')`(rollup 不解析它,原样抄进产物)。\n' +
            '  改成静态 `import`;真要懒加载就用 `await import()`(见 src/main/agent-ipc.ts)。'
        )
      }
    }
  }
}

// ── ⚰️ P3-6 的 manualChunks 已于 2026-10-22 整个删除 ───────────────────────────
//
// 它分的三块(monaco-core / monaco-lang / vendor-d3)**现在一块都不剩**:
//   · d3 只经 mermaid 进来,mermaid 外部化之后 renderer 的图里根本没有 d3;
//   · monaco 两块同理,barrel 整个外部化到了 `out/renderer/vendor/monaco.js`。
// 留着等于留三条永远返回 undefined 的规则。
//
// 顺手修掉了一个**它自己造出来的 bug**:实测删掉前,入口 chunk 的第一行是
//   `import { _ as __vitePreload } from "./monaco-core-BUZhDS6z.js"`
// —— 入口为了拿那个 1KB 的预加载辅助函数,**静态** import 了 8.09MB 的 monaco-core,
// 于是整个 monaco 在开窗口时就被求值了。这和 P3-15「把 Monaco 挡在主包外」的意图相反:
// 那条只做到了"单独一个文件",没做到"用到才加载"。成因是 manualChunks 把 monaco 钉死在一个
// 命名块里之后,rollup 把这个人人都用的小模块也分配了进去,结果所有人都得 import 那一整块。
// ⚠️ 这是**读产物读出来的**(`head -c 400 out/renderer/assets/index-*.js`),不是推的;
//    启动端到端值多少毫秒是另一个量,见下面 `docs/` 里那一节。
//
// 下面这段是当时的实测记录,规则虽然删了,**两条教训必须留着**,因为它们约束的是以后怎么分块:
//
// (原文)renderer 最大单 chunk
// 12.4MB,minify 阶段吃 2GB+ 堆是 build 在小内存机器上必炸的根因(见 scripts/vite-build.mjs 的
// FLOOR_MB 注释)。实测(`npx vite build` 后量 out/renderer/assets/*.js):
//   · index-*.js 12.4MB —— 懒加载的"编辑器"域全部挤一块,里面几乎全是 monaco-editor
//     (`node_modules/monaco-editor/esm/vs/**`,P3-15 已经把它挡在主包外,但域内部自己没再切)。
//   · render-*.js 4.65MB —— mermaid 好几种图共用的那个 rollup 自动共享块。
// 下面这个 manualChunks 只做**物理搬家**,不改任何执行语义——rollup 按 chunk 依赖图保证初始化
// 顺序,谁在哪个文件只影响"程序读哪个文件",不影响"代码何时跑"——**这句承诺在
// monaco-editor 内部被打破过一次,记录在下面**:
//   · monaco-core —— vs/editor + vs/base + vs/platform + vs/features(编辑器本体、DI 容器、
//     内置贡献点),仍然是一整块(2.1MB)。**第一次实测按 vs/editor/contrib 单独分块、
//     vs/{base,platform,features} 再分一块,build 是绿的,但真正跑起来一开窗口就
//     `TypeError: Cannot read properties of undefined (reading 'serviceIds')`
//     (`createDecorator`,platform/instantiation 的服务注册表)——manualChunks 只保证
//     **单个 chunk 内**模块按依赖图正确排序初始化,contrib 和 platform 之间那圈循环引用一旦
//     被拆到两个物理文件,谁先跑谁后跑就没了保证,contrib 顶层代码在 platform 的 DI 容器初始化
//     完之前就执行了。**这是 e2e:magitleader 从 4/4 绿到「等 15s 连 titlebar 都等不到」现场
//     抓到的**——不是靠读代码猜的,靠 stash A/B 对比确认过是这次改动引入的、又靠
//     `page.on('pageerror')` 挂个临时脚本才挖到堆栈。教训:monaco 内部这圈 DI 依赖不能再往细分,
//     所以这里把 vs/editor 全须全尾和 vs/base+platform+features 放回同一块。
//   · monaco-lang —— vs/languages(我们静态 import 的 json/css/html "features/register",
//     typescript 那份 12MB 源码没被任何地方静态引用,不会进产物)+ vs/external
//     (vscode-*-languageservice/jsonc-parser/vscode-uri/…)+ monaco-editor-nginx。这条边界
//     实测是安全的(e2e:monaco 4/4:查找框、右键菜单、CSS/HTML 补全全过)——大概率是因为
//     "语言服务"本来就是 monaco 自己文档里承诺的可插拔边界,不像 contrib/platform 那样是
//     核心 DI 容器内部的循环引用。
//   · vendor-d3 —— 整个 d3 生态(`node_modules/d3/` 和所有 `node_modules/d3-*/`)。抽出来只有
//     201KB(d3 meta 包虽然整个重新导出,但都是无副作用的 ESM re-export,rollup 的 tree-shake
//     本来就动得了),体量不大但确实是和 mermaid 本体正交的第三方库,该有自己的边界。
//     ⚠️ 同一批实测里还试过把 `node_modules/elkjs`(mermaid 备选的 ELK 布局引擎,7.7MB 源码)
//     也摘成独立 chunk 去动 render-*.js 那 4.65MB——结果那一块单独就有 10.3MB,比原来的共享块
//     还大:elkjs 本来只在**少数**真正用到 ELK 布局的图类型自己的懒 chunk 里各摘一小份
//     (rollup 按"谁真的引用了哪些具体 export"自然切),强行合并成一整块反而废了这种按需自然
//     切法。这条规则做完实测立刻撤了——4.65MB 比 12.4MB 好太多,没必要为了凑数字换一个更大的
//     单块;render-*.js 保留现状,略超 4MB 是有意接受的结果,不是没试过。
// 结论:最大单 chunk 从 12.4MB 降到 4.65MB(render-*.js);heap floor(scripts/vite-build.mjs
// 的 floorMb)实测**没能**降到 2560 以下(2048/2304 两档仍 OOM,和拆分前一致)——这条改动
// 是结构性收益(不再有一坨吞掉几乎全部堆的单块、monaco/mermaid 的第三方依赖边界更清楚),
// 不是"撤掉 P0-4 堆上调"意义上的 OOM 根治,下限保持不变。
//
// ⚠️ 2026-10-22 补记:上面这句"下限保持不变"**已经过期了**。monaco + mermaid 外部化成
//    vendor 之后主 chunk 降到 2.6MB,重新量(scripts/_peak-rss.mjs)electron 这一趟在
//    1024MB 堆下就跑得过去、峰值仅 1137MB —— 于是 `scripts/vite-build.mjs` 的下限从一个
//    全局 2560 改成了**按 target 分档**(electron 1536 / mobile·ios 2048 / vendor 2560)。
//    也就是说:当初那句"没能降下来"是真的,降下来靠的不是这里的 manualChunks,是外部化。
//
// ── 带进 vendor 那条路的两条 ────────────────────────────────────────────────
// ① monaco 的 contrib ↔ platform 不能分到两个物理文件。vendor 那趟靠"整个 barrel 一个入口"
//    满足它:实测 monaco 的核心全在**一个** 7.4MB chunk 里,比这里分的两块还少一刀。
//    另外 24 个小 chunk 是 monaco 自己 `languages.onLanguage` 的懒加载边界(cpp/go/sql/…),
//    不是我们切的,也正是上面说"语言服务是 monaco 承诺的可插拔边界"的那一档。
// ② 别为了凑"最大单块"的数字去合并本来按需切的东西(elkjs 那次)。

// ── vendor 外部化(2026-10-22)────────────────────────────────────────────────
//
// 把 mermaid 整棵(1513 个模块)挡在 renderer 这趟构建之外,改成运行期去取**另一趟**构建
// 打好的 `out/renderer/vendor/mermaid.js`。为什么值得这么做、省多少、代价多少 ——
// 全写在 `vite.vendor.config.ts` 和 `scripts/vendor-renderer.mjs` 的文件头里。
//
// 机制上只有一句话:`resolveId` 把 `mermaid` 解析成一个 **external 的相对路径**,
// rollup 就把源码里那句 `import('mermaid')`(src/shared/mermaid.ts:144)**原样**改写成
// `import('../vendor/mermaid.js')`,命名空间对象照常透传,`.default` 还是 mermaid。
// 不需要 shim 模块,不需要 top-level await。
//
// ⚠️ 为什么路径是写死的 `../vendor/…`:rollup **不会**替外部化的相对 specifier 重新算路径
//    (实测,`scripts/_vendor-extern-probe.mjs`:故意把源文件放深三层,产物里仍是原样的
//    `../vendor/mermaid.js`)。也就是说这条路径是在赌"引用它的那个 chunk 落在
//    `out/renderer/assets/` 这一层" —— 赌对了是对的,赌错了是运行期 404。
//    所以下面 `vendorExternal` 自带一道 `writeBundle` 自检,把这个赌注**变成断言**。
//
// ⚠️ `apply: 'build'` 不能去掉。dev 下没有 out/renderer/vendor 这个东西,
//    `npm run dev` 要照旧走 node_modules 里的 mermaid(而且 dev 本来就有 esbuild 预打包,
//    这个优化在那条路上没有意义)。少了这一行的症状:开发模式下所有 mermaid 图全白。
//
// ⚠️ 这个插件**只挂在 renderer**。`vite.mobile.config.ts` / `vite.ios.config.ts` 共用同一份
//    `src/shared/mermaid.ts`,但它们各自把 mermaid 打进自己的产物里,和这儿无关 ——
//    所以源码一个字都不用改,这也是先拿 mermaid 开刀而不是 monaco 的原因之一。
const VENDOR_EXTERNALS: Record<string, string> = {
  mermaid: '../vendor/mermaid.js'
}

// ── monaco 为什么按**文件**外部化而不是按包名(2026-10-22)─────────────────────
//
// monaco 的外部化单位是我们自己那个 barrel `src/renderer/src/monaco.ts`,不是裸的
// `monaco-editor` —— 完整理由写在 `src/renderer/vendor/monaco.ts` 的文件头,一句话版:
// 那个 barrel 对 monaco-editor 有 25 条 import,大半是只为副作用的注册,按包名外部化就得
// 变成 25 个 vendor 入口,而那正是 P3-6 那个 `serviceIds` DI 爆炸的触发条件。
//
// 于是 specifier 不再是一个固定字符串(三个 importer 写的都是 `'../monaco'`,但它们在不同
// 目录下),所以这张表的键是**解析后的绝对路径**,`resolveId` 里现算。
const VENDOR_EXTERNAL_FILES: Record<string, string> = {
  [resolve('src/renderer/src/monaco.ts')]: '../vendor/monaco.js',
  // 外部化的是我们包的那一层,不是 `@mermaid-js/layout-elk` 本身:它要改的 elkjs 必须和适配层
  // 用的是同一份实例,留在 renderer 这趟里就成了另一份(理由见那个文件的头注释)。
  [resolve('src/shared/mermaid-elk.ts')]: '../vendor/layout-elk.js'
}

/** vendor 入口自己所在的目录 —— 它们 import 的正是被外部化的那些文件,必须豁免。 */
const VENDOR_SRC_DIR = resolve('src/renderer/vendor')

/** 产物目录下 `assets/` 这一层 —— 上面那条 `../vendor/…` 成立的前提。 */
const ASSETS_DEPTH = 1

/** 所有会出现在产物里的 vendor specifier(落点自检要扫的就是这些字面量)。 */
const VENDOR_SPECS = [...Object.values(VENDOR_EXTERNALS), ...Object.values(VENDOR_EXTERNAL_FILES)]

function vendorExternal(): Plugin {
  return {
    name: 'selena-vendor-external',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      const byName = VENDOR_EXTERNALS[source]
      if (byName) return { id: byName, external: true }
      if (!importer || !source.startsWith('.')) return null
      // ⚠️ 这个豁免不能省:`src/renderer/vendor/monaco.ts` 自己 import 的就是
      //    `../src/monaco` —— 不豁免的话它会被外部化成"import 我自己",而那是一个
      //    **构建期不报错**的死循环(vendor 那趟用的是另一份 config,今天碰不到这儿,
      //    但这是一行就能挡住的脚)。
      if (importer.startsWith(VENDOR_SRC_DIR + sep)) return null
      const base = resolve(dirname(importer), source)
      for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
        const to = VENDOR_EXTERNAL_FILES[cand]
        if (to) return { id: to, external: true }
      }
      return null
    },
    writeBundle(_options, bundle) {
      // 把"引用它的 chunk 一定在 assets/ 这一层"从赌注变成断言。
      // 这件事会悄悄变:哪天有人给 renderer 配了 `build.assetsDir` 或者加了多入口,
      // chunk 的落点就变了,而构建依然全绿 —— 坏在运行期,表现是点开一张 mermaid 图之后
      // 控制台一条 404,图是白的。那种现场没人会怀疑到构建配置头上。
      const specs = VENDOR_SPECS
      const bad: string[] = []
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk') continue
        const used = specs.filter((s) => chunk.code.includes(s))
        if (!used.length) continue
        const depth = fileName.split('/').length - 1
        if (depth !== ASSETS_DEPTH) {
          bad.push(`  ${fileName}(深度 ${depth},应为 ${ASSETS_DEPTH})引了 ${used.join(' / ')}`)
        }
      }
      if (bad.length) {
        throw new Error(
          'selena-vendor-external: 引用 vendor 的 chunk 没落在 out/renderer/assets/ 这一层 ——\n' +
            bad.join('\n') +
            `\n  那条写死的 '../vendor/…' 相对路径于是指错了地方,运行期是 404(图白掉,无报错)。\n` +
            '  要么把 chunk 放回 assets/,要么把 VENDOR_EXTERNALS 里的路径和 ASSETS_DEPTH 一起改。'
        )
      }
    }
  }
}

// ── vendor 的那张样式表(2026-10-22)──────────────────────────────────────────
//
// monaco 的 CSS(337KB,含被内联进去的 codicon 字体)在 vendor 那趟里被吐成
// `out/renderer/vendor/monaco.css`,**而 lib 模式不会生成任何加载它的代码** ——
// 实测 `cssCodeSplit` 开关两档都一样,Vite 只在有 html 入口或 `__vitePreload` 的时候才注入,
// lib 模式两样都没有。所以加载它的只能是这里:往 index.html 写死一条 <link>。
//
// ⚠️ 位置必须在**应用自己那张样式表之前**。今天(外部化之前)产物里的顺序就是
//    `monaco-core-*.css` → `index-*.css`,后者会覆盖前者的若干规则。插到末尾的话顺序反过来,
//    症状是编辑器周边有几处 monaco 内建样式压过了皮肤 —— 很淡、很局部,review 和截图都看不出来。
//
// ⚠️ 锚点找不到就**炸掉构建**,和 `prodCsp()` 同一条纪律。这是链路上又一处"该响却不会响"的
//    地方:Vite 换了注入 <link> 的写法,替换静默失败,于是编辑器一点样式都没有 ——
//    而构建、typecheck、单测全绿。
//
// ⚠️ `apply: 'build'` + 和 `vendorExternal()` 成对:dev 下 monaco 走 node_modules,
//    CSS 由 Vite dev server 自己管,这条 <link> 会 404。
const APP_STYLESHEET = /<link rel="stylesheet"[^>]*>/
const VENDOR_CSS_LINK = '<link rel="stylesheet" crossorigin href="./vendor/monaco.css">'

function vendorCssLink(): Plugin {
  return {
    name: 'selena-vendor-css-link',
    apply: 'build',
    transformIndexHtml: {
      // `order: 'post'` —— 要等 Vite 把它自己那几条 <link>/<script> 注入完,
      // 不然锚点(第一条 stylesheet)还不存在。
      order: 'post',
      handler(html) {
        const out = html.replace(APP_STYLESHEET, (m) => `${VENDOR_CSS_LINK}\n    ${m}`)
        if (out === html) {
          throw new Error(
            'selena-vendor-css-link: index.html 里找不到任何 <link rel="stylesheet"> 作锚点 ——\n' +
              `  那条 ${VENDOR_CSS_LINK} 没进产物,打包版的编辑器会一点样式都没有。\n` +
              '  要么是 Vite 改了注入写法(跟着改 APP_STYLESHEET 正则),\n' +
              '  要么是应用自己真的不出 CSS 了(那就改成无条件 append 到 </head> 前)。'
          )
        }
        return out
      }
    }
  }
}

// electron-vite auto-detects the three targets from the canonical layout:
//   main    -> src/main/index.ts
//   preload -> src/preload/index.ts
//   renderer-> src/renderer/index.html (React source under src/renderer/src)
// `externalizeDepsPlugin` keeps package.json `dependencies` as real node_modules
// requires in the main/preload bundles instead of inlining them.
const ALL_TARGETS = {
  main: {
    plugins: [externalizeDepsPlugin(), noDanglingRequires('main')],
    build: {
      rollupOptions: {
        // plugin-host = 插件宿主进程(utilityProcess)的入口,见 src/main/plugins/host-process.ts。
        // cursor-host = 跑 @cursor/sdk 的子进程,见 src/main/harness/cursor-local.ts。
        // 写了 input 就要把 index 一起写上 —— 它会顶掉 electron-vite 的默认入口。
        input: {
          index: resolve('src/main/index.ts'),
          'plugin-host': resolve('src/main/plugins/host-entry.ts'),
          'cursor-host': resolve('src/main/harness/cursor/host/main.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin(), noDanglingRequires('preload')]
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    // ⚠️ **试过 `server.warmup`,量不出收益,已撤(2026-09-09)。** 别再顺手加回来。
    //
    // 想法是对的:dev 首屏那 1.85s 是 250 个模块被**按需**逐个 transform 出来的串行瀑布
    // (请求 A → 发现它 import B → 再请求 B),warmup 能让 dev server 一起来就先转好最贵的几个。
    // 实测三轮(判据是渲染层的 `[boot-ui] 首帧 t=…ms` + 主进程的 `[boot] ready-to-show`,
    // 后者要 `SELENA_BOOT_TRACE=1`;探针 `e2e/labs/_dev-boot-timing.mjs`):
    //
    //   不预热              窗口 1971ms   界面 3390ms
    //   预热 6 个首屏大文件  窗口 2588ms   界面 3205ms   ← 界面早 185ms,窗口**晚 617ms**
    //   只预热 App.tsx      窗口 3810ms   界面 4595ms   ← 开销更小却更差 ⇒ 是噪声在说话
    //
    // 第三轮的方向和结果自相矛盾,说明在这台 4 核执行节点上(而且常有别的会话在跑东西)
    // 噪声 ±1.2s 比效应 ±0.2s 大一个量级 —— **测不出来的收益不该留在配置里**。
    // 另外即便第二轮那组数字为真,它也是笔坏交易:界面早 185ms,换窗口晚 617ms,而人等的是窗口。
    // 真要再试,先找一台空闲的机器,并且一次只改一个变量。
    build: {
      // The packaged renderer loads via file://, so don't inject <link rel=modulepreload>
      // into the entry HTML — Chromium won't fetch those over file:// and the strict prod
      // CSP would reject them. The lazy editor chunk (P3-15) still loads fine: its dynamic
      // import() is a relative path, its extracted CSS is applied via a <link rel=stylesheet>
      // (file://-compatible), and Vite's preload helper swallows any prefetch failure
      // (Promise.allSettled) before running the real import().
      modulePreload: false,
      // 别把小资源内联成 data URI(设计文档 P1-3)。
      //
      // icons/index.tsx 用 `import.meta.glob('./material/svg/*.svg', {query:'?url', eager:true})`
      // 引 1250 个文件类型图标,注释写着「eager 只加载那些短短的 URL 字符串,浏览器只在 <img>
      // 真挂上去时才取实际 SVG」—— **意图正确,但被 Vite 默认的 4096 字节内联阈值悄悄推翻了**:
      // 其中 1216 个小于 4 KB,于是全被编码进 JS。字节级实测:主包 3069 KB 里有 1046 KB(34.1%)
      // 是这些 data URI,而用它们的编辑器域本身是懒加载的 —— P3-15 特意把 Monaco 挡在主包外,
      // 图标又把 1 MB 拉了回来。
      //
      // 设成 0 = 一律产出独立文件,主包只留 1225 条短路径字符串。这恰恰就是那句注释承诺的行为。
      assetsInlineLimit: 0
    },
    plugins: [react(), prodCsp(), vendorExternal(), vendorCssLink()]
  }
}

// ── per-target 增量:这里少一个 key,那个 target 就不打(2026-10-04)────────────
//
// electron-vite 的 build 是 `for (const t of ['main','preload','renderer']) if (config[t]) …`
// (node_modules/electron-vite/dist/chunks/lib-BkLsMF4i.js:26-35)—— **config 里没有的 target
// 原地跳过**,不报错、不清目录。`scripts/build-targets.mjs` 据此做增量:改一行主进程代码就
// 不必再等 renderer 那 34s(实测它占 electron 全程的 95%,而且在 10 核 mac 上和 4 核上一样慢,
// 因为瓶颈是单线程的 transform —— 理由和全套实测数字都在那个文件的头注里)。
//
// ⚠️ `SELENA_BUILD_TARGETS` **是编排器算出来的内部接口,不是给人手敲的开关**。手敲它不会
//    污染判据(`out/.targets-stamp.json` 只由编排器写,所以下一趟仍然会把漏掉的那个打上),
//    但这一趟的产物会和源码对不上,而且没有任何提示。要强制全量用反方向那个:
//    `SELENA_BUILD_ALL=1 npm run build`。
//
// ⚠️ 挑 target 这一步本身是 filter,认不出的名字会被**当没写** —— 那等于静默少打一个产物。
//    所以 filter 之前先拿名单对一遍,拼错了当场 throw。
const want = process.env.SELENA_BUILD_TARGETS
if (want) {
  const unknown = want.split(',').filter((t) => !(t in ALL_TARGETS))
  if (unknown.length) {
    throw new Error(
      `SELENA_BUILD_TARGETS 里有认不出的 target:${unknown.join(', ')} —— ` +
        `能写的只有 ${Object.keys(ALL_TARGETS).join(' / ')}。拼错了会静默少打一个产物,所以这里直接红。`
    )
  }
}
const picked = want
  ? Object.fromEntries(Object.entries(ALL_TARGETS).filter(([k]) => want.split(',').includes(k)))
  : ALL_TARGETS

export default defineConfig(picked as typeof ALL_TARGETS)
