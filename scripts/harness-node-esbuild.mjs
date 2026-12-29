// 执行节点 bundle 的 esbuild 插件。单独一份:build-harness-node.mjs 真打包用它,
// engine-boundary.test.ts 判「零 electron」也用它 —— 两边换的不是同一套模块,那道体检就是假的。
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/main')

/** 主进程的模块 → 节点里换成哪份(绝对路径、不带扩展名 → 带扩展名)。 */
const SWAPS = new Map([[join(MAIN, 'git-where'), join(MAIN, 'harness/node/git-where.ts')]])

/** 把上表里的模块换成节点那一份。 */
export function nodeSwaps() {
  return {
    name: 'harness-node-swaps',
    setup(b) {
      b.onResolve({ filter: /\/git-where$/ }, (args) => {
        const to = SWAPS.get(resolve(args.resolveDir, args.path))
        return to ? { path: to } : undefined
      })
    }
  }
}
