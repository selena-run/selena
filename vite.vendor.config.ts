// ─────────────────────────────────────────────────────────────────────────────
// vendor —— renderer 的第三方预构建。mermaid 一家 + monaco 一家。
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要单独一趟:vite/rollup 的**生产构建没有增量缓存**,`vite build` 每趟都从入口全量
// 解析。于是每改一行 renderer 的源码,mermaid 那 1513 个模块、monaco 那 1106 个模块都要重新
// parse + transform + minify 一遍 —— 而它们一年也变不了几次。
//
// 实测(2026-10-22,这台 Linux 节点,A/B 各 3~4 趟、逐轮反转顺序抵消顺序效应,两组读数零重叠):
//   基线 renderer 构建                     5691 个模块   均值 36.9s
//   摘掉 mermaid                           3502 个模块   均值 13.9s
//   摘掉 mermaid + monaco                  2396 个模块   均值  5.5s
// 也就是说这两家加起来占了 renderer 构建的 **85%**。
//
// 代价是第一趟、以及每次输入变动后多打一趟 vendor。判据和跳过逻辑在
// `scripts/vendor-renderer.mjs`,那里的文件头写了指纹取什么。
//
// ⚠️ monaco 这一档的输入里有一个**我们自己的源文件**(`src/renderer/src/monaco.ts`,
//    理由见 `src/renderer/vendor/monaco.ts` 的文件头)—— 它变了就要重打整趟 vendor,
//    包括和它毫无关系的 mermaid。接受这个代价是因为实测它很少动:仓库 1298 次提交里,
//    monaco.ts 改过 8 次、package-lock.json 改过 32 次,合计约 3%。
//    哪天这个比例上去了,就把 vendor 拆成两趟构建两个闸 —— 那是纯粹的工程量,没有新难题。
//
// ⚠️ 产物落 `.selena-out/vendor-renderer/`(**不是** out/renderer/vendor):
//    renderer 那趟构建的 `emptyOutDir` 会把 `out/renderer/` 整个清空,vendor 放进去会被
//    第二天的任何一次 renderer 重打抹掉,而那正是要跳过重打的那种场合 —— 缓存会在"命中"
//    的那一刻消失。所以 vendor 存在一个 renderer 碰不到的地方,再由脚本同步进去。
//
// ⚠️ 这一趟和 renderer 那趟是**两个独立的模块图**,所以 `electron.vite.config.ts` 里的
//    `manualChunks`(monaco-core / monaco-lang / vendor-d3)对这儿不生效,也不需要生效:
//    d3 本来就只经 mermaid 进来,现在整家都在这份产物里。

import { defineConfig, type Plugin } from 'vite'
import { resolve } from 'path'

// ─────────────────────────────────────────────────────────────────────────────
// monaco 内建 worker 回落 —— 摘掉
// ─────────────────────────────────────────────────────────────────────────────
//
// monaco 的 `languages/features/{css,html,json,typescript}/workerManager.js` 第 40 行写着
//
//     createWorker: () => new Worker(new URL('css.worker.js', import.meta.url), { type: "module" })
//
// 这是 **Vite 的静态分析模式**:看到 `new Worker(new URL(…, import.meta.url))` 就会给那个
// 文件单独打一整趟 worker 构建。代价在这个仓库里是 **2.1MB**
// (css 1.05MB + html 714KB + json 404KB),而且它们**一行都不会被执行**:
//
//   `internal/common/workers.js:101` 的 `getWorker()` 先看 `MonacoEnvironment.getWorker`
//   (第 105 行),命中就直接 return;`descriptor.createWorker`(第 116 行)只有在
//   `MonacoEnvironment` 既没 `getWorker` 也没 `getWorkerUrl` 时才轮得到。
//   而我们的 barrel 在**模块加载那一刻**就设了 `getWorker`(`src/renderer/src/monaco.ts:120`),
//   早于任何一个编辑器实例被创建 —— 那四个 worker 我们自己用 `?worker&inline` 打成 blob 了。
//
// 所以这里把那行改写掉:没有了 `new Worker(new URL(…))` 这个字面形状,Vite 就不再给它
// 单独打包。改写成一个**会抛的函数**而不是整条删掉,是为了万一哪天 `getWorker` 被谁摘了,
// 得到的是一句说得清的错,而不是 monaco 自己那句泛泛的 "You must define …"。
//
// ⚠️ 配平的那道闸在 `scripts/vendor-renderer.mjs` 的 `assertShape`:产物里出现任何
//    `*.worker-*.js` 就红。monaco 升级把第 40 行写法改了的话,这个插件会静默失配、
//    2.1MB 原样回来,而构建/单测/探针全绿 —— 只有产物形状这一层看得见。
//    下面 `transform` 里那个 `throw` 是第二道:文件进了图却没匹配上,当场红。
const MONACO_WORKER_MANAGER =
  /monaco-editor[\\/]esm[\\/]vs[\\/]languages[\\/]features[\\/][^\\/]+[\\/]workerManager\.js$/
const FALLBACK_WORKER =
  /createWorker: \(\) => new Worker\(new URL\('[^']+', import\.meta\.url\), \{ type: "module" \}\)/

function dropMonacoFallbackWorkers(): Plugin {
  return {
    name: 'selena-drop-monaco-fallback-workers',
    transform(code, id) {
      if (!MONACO_WORKER_MANAGER.test(id)) return null
      if (!FALLBACK_WORKER.test(code)) {
        throw new Error(
          `selena-drop-monaco-fallback-workers: ${id} 里没找到那行 ` +
            `\`createWorker: () => new Worker(new URL(…, import.meta.url), { type: "module" })\`。\n` +
            `monaco 大概升级后改了写法 —— 对着新写法改上面的 FALLBACK_WORKER 正则,` +
            `否则那 2.1MB 永远打不掉的死 worker 会原样回到 vendor 产物里。`
        )
      }
      return {
        code: code.replace(
          FALLBACK_WORKER,
          'createWorker: () => { throw new Error("[selena] monaco 内建的 worker 回落已在 vendor 构建里摘掉' +
            '(vite.vendor.config.ts)。走到这儿说明 MonacoEnvironment.getWorker 没设上 —— 见 src/renderer/src/monaco.ts。") }'
        ),
        map: null
      }
    }
  }
}

export default defineConfig({
  plugins: [dropMonacoFallbackWorkers()],
  build: {
    outDir: resolve('.selena-out/vendor-renderer'),
    // outDir 在 root 之外,Vite 要求显式表态才肯清空。这儿清空是对的:残留的旧 chunk 会被
    // `outSignature` 算进指纹,结果是指纹永远对不上、永远重打,而且没有任何提示。
    emptyOutDir: true,
    // ⚠️ 这个值是**下限**,不是"和 renderer 对齐"。electron-vite 给 renderer 算的是
    //    `chrome142`(electron 44 不在它那张表里,走回落取表中最高的那档)。这里刻意取更低的
    //    一档,因为两边**不需要**一致:产物是两个独立文件,各自语法合法就行。方向上
    //    取低是安全的那一侧(多降级一点语法,Chromium 照样跑),取高才会炸(运行期 SyntaxError)。
    //    chrome130 = electron 33,留了十来个大版本的余量;mermaid 要的那些语法远在这之下。
    target: 'chrome130',
    cssTarget: 'chrome130',
    minify: 'esbuild',
    sourcemap: false,
    // 和 renderer 同一条理由(electron.vite.config.ts 里那段):别把小资源内联成 data URI。
    //
    // ⚠️ 实测 lib 模式**不完全听这个值**:monaco 那枚 codicon 字体(141KB ttf)是从 CSS 的
    //    `url()` 引的,照样被内联成了 data URI(所以 monaco.css 是 337KB 而不是 224KB)。
    //    这件事在这儿是**好事**,不用去治:CSS 里的相对 url() 要正确,得先知道 CSS 自己落在
    //    哪一层,而 vendor 的 CSS 是跨构建被 index.html 引的;内联掉就没有这个问题了。
    //    CSP 那边 `font-src 'self' data:` 本来就放行 data:。
    assetsInlineLimit: 0,
    // lib 模式默认 `cssCodeSplit: false` —— 整趟的 CSS 并成一个按**包名**命名的
    // `selena-<hash>.css`。开成 true 之后它按 chunk 命名(`monaco.css`),名字才有意义。
    //
    // ⚠️ 开了也**不会**有人去加载它。实测两档都一样:lib 模式下 Vite 从不往 JS 里注入
    //    CSS 的加载代码(没有 html 可注入,也不走 `__vitePreload`)。所以这份 CSS 的消费者是
    //    `electron.vite.config.ts` 的 `vendorCssLink()`,它往 index.html 写死一条 <link>。
    //    两边靠**固定文件名**对上,所以下面 `assetFileNames` 对 .css 特意不带 hash。
    //    漏了那条 <link> 的症状:编辑器能用,但一点样式都没有(白底黑字、光标、行号全乱),
    //    而构建、单测、typecheck 全绿 —— `scripts/vendor-renderer.mjs` 里有一道断言钉它。
    cssCodeSplit: true,
    // lib 模式而不是 app 模式:app 模式会把 entry 当"有副作用的入口"处理,**不保留它的
    // export**,于是 `import('../vendor/mermaid.js')` 拿到的命名空间对象上没有 `default`,
    // 症状是运行期 `m.default is not a function`。lib 模式的 `preserveEntrySignatures:
    // 'strict'` 才是这儿要的语义。
    //
    // 实测这一趟不吐任何 CSS —— 吐了的话 out/renderer/index.html
    // 还得多挂一条 <link>,那是另一摊事。哪天 mermaid 开始带 CSS 了,表现是 vendor 目录里
    // 多一个 .css 而没人引它(图能画出来但没样式),所以 `vendor-renderer.mjs` 里有一道断言。
    lib: {
      entry: {
        mermaid: resolve('src/renderer/vendor/mermaid.ts'),
        'layout-elk': resolve('src/renderer/vendor/layout-elk.ts'),
        monaco: resolve('src/renderer/vendor/monaco.ts')
      },
      formats: ['es'],
      // 入口文件名必须是 `<名字>.js`,因为 `electron.vite.config.ts` 的外部化插件把
      // `import('mermaid')` 原样改写成了 `import('../vendor/mermaid.js')` —— 两边是**字面量
      // 对字面量**。lib 模式默认给 es 格式吐 `.mjs`,所以这里得自己定。
      fileName: (_format, entryName) => `${entryName}.js`
    },
    rollupOptions: {
      output: {
        // 扁平放,不要再套一层 assets/。vendor 目录整个是机器生成的,少一层好对账。
        chunkFileNames: '[name]-[hash].js',
        // CSS **不带 hash**:它是被 index.html 里一条写死的 <link> 引的,而那条 <link> 由
        // 另一趟构建写(见上面 cssCodeSplit 那段)。带 hash 就得让两趟构建互相通信,
        // 而 file:// 下没有 HTTP 缓存要破,hash 在这儿除了添乱没有任何作用。
        // 其余资源照旧带 hash(目前只有 monaco 内建那几个 worker,它们由 monaco 自己按
        // 相对路径引,hash 不hash 都对)。
        assetFileNames: (info) =>
          (info.names?.[0] ?? '').endsWith('.css') ? '[name].css' : '[name]-[hash][extname]'
      }
    }
  }
})
