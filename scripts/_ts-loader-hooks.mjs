// 【一次性】给探针用的 TS 加载钩子。配套入口:`_ts-resolve-hook.mjs`。
//
// Node 自带的 `--experimental-strip-types` 不够用,两处顶在产品代码上:
//  ① 产品 TS 写的是无后缀相对 import(`'./unzip'`,bundler 风格,tsc / vite 都认),
//     而 Node ESM 要求写全后缀 —— 直接跑会在第二层 import 上 `ERR_MODULE_NOT_FOUND`,
//     报的是 `.../unzip` 找不到,看着像文件没了。
//  ② strip-only 模式**不支持 TS 参数属性**(`constructor(readonly x: string)`),
//     而 `client.ts` 的两个错误类就是那么写的 —— 直接 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。
//
// 所以这里改用仓库里已有的 esbuild 真转译一遍。⚠️ 只给探针用,产品构建走 electron-vite。

import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transform } from 'esbuild'

const EXTS = ['.ts', '.tsx', '/index.ts', '/index.tsx']

export async function resolve(specifier, context, next) {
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

// `pathToFileURL` 这儿没用上,留着是因为改这个文件的人十有八九会要它。
void pathToFileURL
