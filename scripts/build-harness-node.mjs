// ─────────────────────────────────────────────────────────────────────────────
// build-harness-node —— 把 colima 执行节点打成**自包含 CJS**,拷进 VM 内部磁盘直接跑。
// ─────────────────────────────────────────────────────────────────────────────
//
//  入口:src/main/harness/node/main.ts(bootstrap shim)
//  产物:dist/harness-node/selena-harness-node.cjs(连 `ws` 一并 bundle)
//  跑法:在 colima VM 内 `SELENA_NODE_TOKEN=... SELENA_NODE_CWD_ROOT=/... node selena-harness-node.cjs`
//
//  ⚠️ **需要 VM 内 node_modules/@anthropic-ai/claude-agent-sdk**(标了 external,见下)。理由:SDK 的
//     `query()` 要 spawn 平台原生 `claude` 二进制,它靠**自身包目录**去 resolve 那个二进制;一旦把 SDK
//     打进 bundle,这条 resolve 就断了(会去 .cjs 旁边找,找不到)。而 VM 里 node_modules 早已装好(H4b
//     的 103 包),external 化既让 bundle 小一大截,又走的是 spike 已证明能跑的那条 resolve 路径。
//
//  为什么 CJS:VM 里以单文件直接 `node x.cjs` 跑,CJS 对「单文件 + 顶层 require」最省心,
//  不牵扯 package.json 的 "type":"module" 或 .mjs 扩展名协调。format 定死 cjs。
//
//  esbuild 来源:直接 devDependency(2026-09-05 起,`^0.25.12` 与 electron-vite 传递引入的同版,
//  npm 去重后磁盘上还是一份)。此前刻意只吃传递依赖、不声明,赌的是 electron-vite 永远带着它 ——
//  但这支脚本和 e2e/harness.mjs 都拿它当硬依赖,electron-vite 哪天换 minifier 这两处会同时断,
//  一行 devDep 就买断这个风险。下面的 try/catch 兜底照留(声明了也可能没装,比如 --omit=dev)。

import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { nodeSwaps } from './harness-node-esbuild.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = join(root, 'src/main/harness/node/main.ts')
const outdir = join(root, 'dist/harness-node')
const outfile = join(outdir, 'selena-harness-node.cjs')

let esbuild
try {
  esbuild = await import('esbuild')
} catch {
  console.error(
    '[build-harness-node] 找不到 esbuild。它本应经 electron-vite 传递引入;' +
      '若已不在,请 `npm i -D esbuild` 后重试。'
  )
  process.exit(1)
}

await mkdir(outdir, { recursive: true })

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  target: 'node22', // VM 内 node v22.x
  format: 'cjs',
  outfile,
  // external:
  //  · @anthropic-ai/claude-agent-sdk —— **必须** external(见文件头):从 VM 的 node_modules resolve,
  //    否则 query() 找不到平台原生 claude 二进制。
  //  · bufferutil / utf-8-validate —— ws 的可选原生加速依赖:装了更快、没装走纯 JS。external 免 esbuild
  //    因解析不到而报错。
  external: ['@anthropic-ai/claude-agent-sdk', 'bufferutil', 'utf-8-validate'],
  banner: {
    js: '// selena-harness-node — esbuild 自包含 CJS,跑在 colima VM 内(纯 node,零 electron)。请勿手改。'
  },
  // 主进程专属的模块换成节点那一份(目前只有 git-where)。
  plugins: [nodeSwaps()],
  legalComments: 'none',
  minify: false, // 保留可读性,便于 VM 内出问题时直接看栈
  sourcemap: false,
  metafile: true,
  logLevel: 'info'
})

// 体检:产物里绝不该出现对 electron 的 require(出现即说明 import 链被污染 —— permission-core /
// agent-input-queue / agent-system-prompt 这几处 electron-free 抽离,守的就是这条线)。**硬失败**,
// 不只是打印:一旦有人无意间让 headless-query-driver 的 import 链牵进 electron,build 当场红,不至于
// 把一个在纯 Node 里 `require('electron')` 返回路径字符串、跑起来才诡异崩的产物拷进 VM。
const { readFileSync } = await import('node:fs')
const bundled = readFileSync(outfile, 'utf8')
const electronRequire = /require\((['"])electron\1\)/.exec(bundled)
if (electronRequire) {
  console.error(
    `[build-harness-node] ✗ 体检失败:产物里出现 ${electronRequire[0]} —— import 链被 electron 污染了。` +
      '排查:headless-query-driver.ts 及其 import 的每个模块都必须 electron-free(别 import ./permission、' +
      './mcp、./model-config、./store、./memory、electron 本身等)。'
  )
  process.exit(1)
}

const outputs = Object.keys(result.metafile.outputs)
console.log('[build-harness-node] 产物:', outputs.join(', '))
console.log('[build-harness-node] 体检通过:产物零 electron require。')
console.log(`[build-harness-node] 完成 → ${outfile}`)
