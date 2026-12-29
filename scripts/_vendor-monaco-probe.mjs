// 临时量具(下划线前缀 = 不进 package.json):monaco 单独走 lib 模式打出来**长什么样**。
//
//   node scripts/_vendor-monaco-probe.mjs
//
// 要回答的三个问题(mermaid 那一档全都没遇到,所以没有现成答案):
//   ① 那 224KB 的 monaco CSS 落到哪儿、叫什么名字、有没有人去引它
//      (renderer 那趟是 `out/renderer/index.html` 里一条 <link>,lib 模式没有 html)
//   ② 4 个 `?worker&inline` 还是不是自包含 blob;monaco 0.56 自己那套
//      `new URL("css.worker-*.js", import.meta.url)` 的内建 worker 会不会也跟着吐文件
//   ③ chunk 形状 —— 会不会被切成多块。切了就正面撞上 P3-6 记的那个
//      `Cannot read properties of undefined (reading 'serviceIds')`:monaco 的
//      contrib ↔ platform 之间有一圈循环引用,拆到两个物理文件就没了初始化顺序保证。
//
// 产物落 `.selena-out/vendor-monaco-probe/`,**不碰 out/ 也不碰真正的 vendor 缓存**。
import { build } from 'vite'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = resolve(ROOT, '.selena-out/vendor-monaco-probe')

const t0 = performance.now()
let modules = 0

await build({
  root: ROOT,
  configFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@renderer': resolve(ROOT, 'src/renderer/src') } },
  build: {
    outDir: OUT,
    emptyOutDir: true,
    target: 'chrome130',
    cssTarget: 'chrome130',
    minify: 'esbuild',
    sourcemap: false,
    assetsInlineLimit: 0,
    // lib 模式下 `cssCodeSplit` 默认是 false(整趟的 CSS 并成一个 `<包名>.css`,没人引)。
    // `--css-split` 量的是:开了之后 Vite 会不会改成"由 JS 自己去加载它" —— 那样就不用动
    // index.html,是最干净的一种结局。
    cssCodeSplit: process.argv.includes('--css-split'),
    lib: {
      entry: { monaco: resolve(ROOT, 'src/renderer/vendor/monaco.ts') },
      formats: ['es'],
      fileName: (_f, name) => `${name}.js`
    },
    rollupOptions: {
      output: { chunkFileNames: '[name]-[hash].js', assetFileNames: '[name]-[hash][extname]' }
    }
  },
  plugins: [{ name: 'probe-count', moduleParsed: () => void modules++ }]
})

console.log(`\n── 用时 ${Math.round(performance.now() - t0)}ms / 模块 ${modules} 个 ──\n`)

const files = readdirSync(OUT).sort()
for (const f of files) {
  const size = statSync(join(OUT, f)).size
  console.log(`  ${String((size / 1024).toFixed(1)).padStart(9)} KB  ${f}`)
}

// ① CSS:有没有、叫什么、谁引
const css = files.filter((f) => f.endsWith('.css'))
console.log(`\n① CSS:${css.length ? css.join(', ') : '(没有)'}`)
for (const c of css) {
  const refs = files.filter((f) => f.endsWith('.js') && readFileSync(join(OUT, f), 'utf8').includes(c))
  console.log(`   ${c} —— 被 ${refs.length ? refs.join(' / ') : '**没有人**'} 引用`)
}

// ② worker:内联 blob 走 createObjectURL,外联文件走 new URL(…, import.meta.url)
const entry = readFileSync(join(OUT, 'monaco.js'), 'utf8')
const all = files.filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(OUT, f), 'utf8'))
const blobs = all.reduce((n, s) => n + (s.match(/createObjectURL/g) ?? []).length, 0)
const workerFiles = files.filter((f) => /\.worker-/.test(f))
console.log(`\n② worker:createObjectURL ${blobs} 处;吐成独立文件的 worker ${workerFiles.length} 个`)
for (const w of workerFiles) {
  const refs = files.filter((f) => f.endsWith('.js') && readFileSync(join(OUT, f), 'utf8').includes(w))
  console.log(`   ${w} —— 被 ${refs.length ? refs.join(' / ') : '**没有人**'} 引用`)
}

// ③ chunk 形状
const js = files.filter((f) => f.endsWith('.js') && !/\.worker-/.test(f))
console.log(`\n③ chunk:${js.length} 个 —— ${js.join(', ')}`)
console.log(`   入口 monaco.js 自身 ${(statSync(join(OUT, 'monaco.js')).size / 1024 / 1024).toFixed(2)}MB`)
const staticImports = [...entry.matchAll(/(?:^|[^.\w])import\s*(?:[^"']*?from\s*)?["']([^"']+)["']/g)].map((m) => m[1])
const dynImports = [...entry.matchAll(/import\(\s*["']([^"']+)["']/g)].map((m) => m[1])
console.log(`   入口的静态 import:${staticImports.length ? staticImports.join(', ') : '(无)'}`)
console.log(`   入口的动态 import:${dynImports.length ? dynImports.join(', ') : '(无)'}`)
