// 【一次性探针】加载钩子 —— 抄 `_ts-loader-hooks.mjs`(同样的理由:无后缀 import + TS
// 参数属性顶不住 `--experimental-strip-types`),多做一件事:把 `harness/remote-fs.ts` 里
// `from './registry'` 重定向到 `_lsp-download-rpc-fixture-registry.mjs`(见那个文件的文件头)。
//
// 只拦这一条 specifier + 这一个 importer,别的 import 原样走 next() —— 这是「只换网络层,
// 不碰 remote-fs.ts 自己的校验逻辑」这条承诺的全部实现。

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { transform } from 'esbuild'

const EXTS = ['.ts', '.tsx', '/index.ts', '/index.tsx']
const FIXTURE_REGISTRY = new URL('./_lsp-download-rpc-fixture-registry.mjs', import.meta.url).href

export async function resolve(specifier, context, next) {
  if (specifier === './registry' && (context.parentURL ?? '').includes('/harness/remote-fs.ts')) {
    return { url: FIXTURE_REGISTRY, shortCircuit: true }
  }
  try {
    return await next(specifier, context)
  } catch (e) {
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) throw e
    for (const ext of EXTS) {
      try {
        return await next(specifier + ext, context)
      } catch {
        /* 试下一个 */
      }
    }
    throw e
  }
}

export async function load(url, context, next) {
  if (!/\.tsx?$/.test(url)) return next(url, context)
  const src = await readFile(fileURLToPath(url), 'utf8')
  const { code } = await transform(src, {
    loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'esm',
    target: 'node22',
    sourcefile: url
  })
  return { format: 'module', source: code, shortCircuit: true }
}
