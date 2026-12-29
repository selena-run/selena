// 临时量具(下划线前缀 = 不进 package.json,用完可删):renderer 生产构建的**时间构成**。
//
//   node scripts/_pkg-bench-renderer.mjs                 # 基线(复刻 electron.vite.config.ts 的 renderer)
//   node scripts/_pkg-bench-renderer.mjs --no-react      # 去掉 @vitejs/plugin-react,JSX 交给 esbuild
//   node scripts/_pkg-bench-renderer.mjs --no-minify     # 不 minify
//   node scripts/_pkg-bench-renderer.mjs --no-sourcemap  # (默认就没有,占位)
//
// ⚠️ 产物落 .selena-out/bench-renderer/,**不碰 out/renderer** —— 这个工作区同时有别的会话在用。
// 阶段切分用 rollup 钩子打时间戳:
//   buildStart → buildEnd        = 解析 + transform(作者注释里说的"87%")
//   renderStart → generateBundle = 生成 chunk + minify
//   → writeBundle                = 落盘
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const noReact = argv.includes('--no-react')
const noMinify = argv.includes('--no-minify')

const marks = []
const t0 = performance.now()
const mark = (name) => marks.push([name, performance.now() - t0])

let modules = 0
const byPkg = new Map()

function stopwatch() {
  return {
    name: 'bench-stopwatch',
    buildStart() {
      mark('buildStart')
    },
    buildEnd() {
      mark('buildEnd(transform 完)')
    },
    moduleParsed(info) {
      modules++
      const id = info.id
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id)
      const key = m ? m[1] : 'src/(本仓源码)'
      const cur = byPkg.get(key) ?? { n: 0, bytes: 0 }
      cur.n++
      cur.bytes += (info.code ?? '').length
      byPkg.set(key, cur)
    },
    renderStart() {
      mark('renderStart')
    },
    generateBundle() {
      mark('generateBundle(chunk+minify 完)')
    },
    writeBundle() {
      mark('writeBundle(落盘完)')
    }
  }
}

function chunkMonacoAndD3(id) {
  if (!id.includes('node_modules')) return undefined
  if (
    id.includes('/monaco-editor/esm/vs/editor/') ||
    id.includes('/monaco-editor/esm/vs/base/') ||
    id.includes('/monaco-editor/esm/vs/platform/') ||
    id.includes('/monaco-editor/esm/vs/features/')
  )
    return 'monaco-core'
  if (
    id.includes('/monaco-editor/esm/vs/languages/') ||
    id.includes('/monaco-editor/esm/external/') ||
    id.includes('/monaco-editor-nginx/')
  )
    return 'monaco-lang'
  if (/\/node_modules\/d3(-[a-z0-9-]+)?\//.test(id)) return 'vendor-d3'
  return undefined
}

// ── 把某个第三方包整棵摘掉,量它值多少秒 ──────────────────────────────────────
// 用 `resolveId` 返回虚拟模块,**不用 alias**:alias 是前缀替换,
// `monaco-editor/editor/editor.worker?worker&inline` 会被替换成 `<stub>/...?worker&inline`,
// 那个 `?worker` 查询串还在 → Vite 照样起一次嵌套 worker 构建,正是要摘掉的那部分开销。
// resolveId 回一个 `\0` 开头的虚拟 id,查询串一起没了,整棵子树连同 worker 子构建全不见。
//
// ⚠️ 摘掉之后产物是**跑不起来的**(monaco.editor 是 undefined),这个量具只量时间,
//    落点在 .selena-out/bench-renderer/,不进 out/。
// ⚠️ `syntheticNamedExports: 'default'` 不能省。少了它 rollup 会对每一个具名 import 报
//    `"languages" is not exported by …` 并**整个构建失败**(第一版就是这么挂的,而且因为
//    日志被 grep 过滤掉了,表现成"这一档没有读数",差点被读成"它很快")。
//    有了它,任何取不到的具名导出都回落到 default 的同名属性。
function stubPkg(name, re, body = 'const s = new Proxy({}, { get: () => s });\nexport default s;\n') {
  const VIRT = `\0bench-stub-${name}`
  return {
    name: `bench-stub-${name}`,
    enforce: 'pre',
    resolveId(source) {
      return re.test(source) ? { id: VIRT, syntheticNamedExports: 'default' } : null
    },
    load(id) {
      return id === VIRT ? body : null
    }
  }
}

const plugins = [stopwatch()]
// `--no-monaco` / `--no-mermaid` / `--no-workers`:A/B 摘包,量"预构建 vendor 最多能省多少"。
// `--no-workers` 单摘那 4 个 `?worker&inline` —— 每一个都是一次**独立的嵌套 Vite 构建**,
// 而且和本仓源码零耦合,是三档里最容易真摘出去的一档,所以要单独有个数。
if (argv.includes('--no-monaco')) plugins.unshift(stubPkg('monaco', /^monaco-editor(-nginx)?(\/|$)/))
// ⚠️ 这条正则**必须带上 `@mermaid-js/layout-elk`**。第一版只写 `/^mermaid$/`,于是 layout-elk
//    连同它拖的 elkjs(7.7MB 源码)全留在图里 —— 那一档我预测省 15~27%,真做出来实测省 59%,
//    差的就是这里。摘包量具的规则:摘的边界要和真外部化的边界**逐字一致**。
if (argv.includes('--no-mermaid')) plugins.unshift(stubPkg('mermaid', /^(mermaid|@mermaid-js\/layout-elk)$/))
if (argv.includes('--no-workers'))
  plugins.unshift(stubPkg('workers', /\.worker\?worker&inline$/, 'export default class {}\n'))
if (!noReact) plugins.unshift(react())

await build({
  root: resolve(ROOT, 'src/renderer'),
  configFile: false,
  logLevel: 'info',
  resolve: { alias: { '@renderer': resolve(ROOT, 'src/renderer/src') } },
  esbuild: noReact ? { jsx: 'automatic' } : undefined,
  build: {
    outDir: resolve(ROOT, '.selena-out/bench-renderer'),
    emptyOutDir: true,
    modulePreload: false,
    assetsInlineLimit: 0,
    minify: noMinify ? false : 'esbuild',
    rollupOptions: { output: { manualChunks: chunkMonacoAndD3 } }
  },
  plugins
})

mark('全程')
console.log(`\n── 阶段(${argv.join(' ') || 'baseline'} / 模块 ${modules} 个)──`)
let prev = 0
for (const [name, at] of marks) {
  console.log(`  ${String(Math.round(at - prev)).padStart(6)}ms  ${name}`)
  prev = at
}
console.log(`  ${String(Math.round(marks.at(-1)[1])).padStart(6)}ms  合计`)

const top = [...byPkg.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 14)
const totalBytes = [...byPkg.values()].reduce((s, v) => s + v.bytes, 0)
console.log(`\n── 进了 transform 的源(共 ${(totalBytes / 1e6).toFixed(1)}MB)──`)
for (const [pkg, v] of top) {
  console.log(
    `  ${String(v.n).padStart(5)} 个模块  ${(v.bytes / 1e6).toFixed(2).padStart(6)}MB  ` +
      `${String(Math.round((v.bytes / totalBytes) * 100)).padStart(3)}%  ${pkg}`
  )
}
