// 作者工具要用的那几样核心判据(加载闸、清单校验、内置皮表、槽位名字表)都是 TypeScript;
// 这里用 esbuild 现场打一份 ESM 到 node_modules/.cache/selena-skin/,几十毫秒,不用先 build 整个应用。
// 判据只有一份:Selena 加载插件时跑的就是这些源码。

import { mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as esbuild } from 'esbuild'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export async function loadCore() {
  const out = join(ROOT, 'node_modules/.cache/selena-skin/core.mjs')
  mkdirSync(dirname(out), { recursive: true })
  await esbuild({
    stdin: {
      contents: [
        "export { checkSkinCss } from './src/main/skins/gate'",
        "export { validateManifest, PLUGIN_API_VERSION, satisfiesRange } from './src/shared/plugins'",
        "export { BUILTIN_SKINS } from './src/shared/skin-catalog'",
        "export { GLYPH_NAMES, SLOT_NAMES } from './src/shared/glyph-slots'"
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['postcss'],
    outfile: out,
    logLevel: 'error'
  })
  return import(pathToFileURL(out).href + `?t=${statSync(out).mtimeMs}`)
}
