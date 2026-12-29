#!/usr/bin/env node
// build-plugins —— 把插件源码打成宿主进程 require 的那一个 CJS 文件。
//
//   node scripts/build-plugins.mjs                 全部(plugins/<组>/* 里要构建的)
//   node scripts/build-plugins.mjs foreground      只打这几个
//   node scripts/build-plugins.mjs --dev           不压缩、带 inline sourcemap(本机调试)
//   node scripts/build-plugins.mjs --if-stale      产物比源码新就跳过(npm run dev / e2e/build-if-stale 用)
//   node scripts/build-plugins.mjs --stage <目录>  打完把每个插件的「清单 + 产物 + README」收进 <目录>/<id>/
//                                                  (scripts/package.sh 用,electron-builder 从那儿拷进 .app)
//
// 每个插件:<dir>/src/index.ts → <dir>/<清单的 main>(一般是 dist/main.cjs)。npm 依赖(zod、nanoid…)
// 整个打进去 —— 插件目录装到用户机器上时没有 node_modules。
//
// `import text from './x.sh?raw'` 把文件原文当字符串打进产物(同 Vite 的写法,vitest 原生认,类型在
// src/plugin-api/text-import.d.ts)—— `--stage` 只收清单、产物、README 和 licenses/(打进产物的第三方代码的许可证),
// 插件要带脚本 / 模板文件只能这么带。
//
// `import bytes from 'x/y.wasm'`(或 `.ttf`)把文件原样当 Uint8Array 打进产物(esbuild 的 binary loader,base64 内联;类型同在
// text-import.d.ts)。同一个理由:`--stage` 不收 dist/ 里的别的文件。代价是产物大约胖出原文件的 4/3 倍。
//
// 两道边界在这儿也拦一次(方案 §4.3 B1):electron 和 src/main 被 import 就直接构建失败,不等运行时
// utilityProcess 里 require 炸。边界测试(plugins-boundary.test.ts)按源码再查一遍,两道互不依赖。
//
// 外观插件(清单里没有 main、有 skins):不打 JS,走 scripts/skin-build.mjs —— src/<皮>.css + 字体 / 图片 / 图标
// 拼成 skins[].css 指的那一份(一般是 dist/<皮>.css)。`--stage` 收清单 + 每份皮的 CSS + README + licenses/。
//
// dist/ 在 .gitignore 里。

import { build } from 'esbuild'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSkinPlugin, isSkinOnly, skinPluginFresh } from './skin-build.mjs'
import { PLUGIN_LIB, PLUGIN_ROOTS, pluginDirs } from './plugin-roots.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_MAIN = join(ROOT, 'src', 'main') + sep

const args = process.argv.slice(2)
const dev = args.includes('--dev')
const ifStale = args.includes('--if-stale')
const stageAt = args.indexOf('--stage')
const stageDir = stageAt >= 0 ? args[stageAt + 1] : null
if (stageAt >= 0 && (!stageDir || stageDir.startsWith('--'))) {
  console.error('--stage 后面要跟一个目录')
  process.exit(1)
}
const only = args.filter((a, i) => !a.startsWith('--') && !(stageAt >= 0 && i === stageAt + 1))

/** 目录里最新的 mtime(递归;跳过 node_modules / dist)。 */
function newestIn(p) {
  if (!existsSync(p)) return 0
  const st = statSync(p)
  if (!st.isDirectory()) return st.mtimeMs
  let m = 0
  for (const name of readdirSync(p)) {
    if (name === 'node_modules' || name === 'dist') continue
    m = Math.max(m, newestIn(join(p, name)))
  }
  return m
}

/**
 * 插件产物新不新鲜:比插件自己的源码 + 清单,和它会 import 的那三处(plugin-api、shared、plugins/lib —— 有运行期
 * 函数会被打进去)。判错的方向只许是「多打一次」。
 */
function isFresh(dir, outfile) {
  if (!existsSync(outfile)) return false
  const out = statSync(outfile).mtimeMs
  const src = Math.max(newestIn(join(dir, 'src')), newestIn(join(dir, 'selena-plugin.json')), newestIn(join(dir, 'package.json')), newestIn(join(ROOT, 'src', 'plugin-api')), newestIn(join(ROOT, 'src', 'shared')), newestIn(join(ROOT, PLUGIN_LIB)))
  return out > src && src <= Date.now()
}

/** 清单读得出来、而且是外观插件。 */
function skinOnlyDir(dir) {
  try {
    return isSkinOnly(JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8')))
  } catch {
    return false
  }
}

/** 找全部插件目录:有清单、有 src/index.ts 的;外观插件(清单没有 main、有 skins)有 src/ 就算。 */
export function discover() {
  // 不用构建的(hello 直接写 main.cjs、hello-skin 直接写 CSS)没有 src/,自然跳过。
  const out = []
  for (const { id, dir } of pluginDirs(ROOT)) {
    if (existsSync(join(dir, 'src', 'index.ts'))) out.push({ id, dir })
    else if (existsSync(join(dir, 'src')) && skinOnlyDir(dir)) out.push({ id, dir, skinOnly: true })
  }
  return out
}

/** esbuild 插件:越界的 import 直接报错。 */
const boundary = {
  name: 'selena-plugin-boundary',
  setup(b) {
    b.onResolve({ filter: /^electron(\/.*)?$/ }, (a) => ({ errors: [{ text: `插件不能 import electron(${relative(ROOT, a.importer)})—— 插件跑在 utilityProcess 里,用 ctx 上的能力` }] }))
    b.onResolve({ filter: /^\.\.?\// }, (a) => {
      const target = resolve(a.resolveDir, a.path)
      if (target.startsWith(SRC_MAIN)) return { errors: [{ text: `插件不能 import src/main(${relative(ROOT, a.importer)} → ${relative(ROOT, target)})` }] }
      return undefined
    })
  }
}

/** esbuild 插件:`?raw` 后缀 → 文件原文(字符串)。只认插件自己目录里的文件。 */
function rawText(dir) {
  const own = resolve(dir) + sep
  return {
    name: 'selena-plugin-raw',
    setup(b) {
      b.onResolve({ filter: /\?raw$/ }, (a) => {
        const target = resolve(a.resolveDir, a.path.slice(0, -'?raw'.length))
        if (!target.startsWith(own)) return { errors: [{ text: `?raw 只能引插件自己目录里的文件(${relative(ROOT, a.importer)} → ${relative(ROOT, target)})` }] }
        return { path: target, namespace: 'selena-raw' }
      })
      b.onLoad({ filter: /.*/, namespace: 'selena-raw' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text', watchFiles: [a.path] }))
    }
  }
}

async function buildOne({ id, dir, skinOnly }) {
  const manifest = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
  if (manifest.id !== id) throw new Error(`${relative(ROOT, dir)}:目录名 ${id} 和清单 id ${manifest.id} 不一致`)
  if (skinOnly) {
    if (ifStale && skinPluginFresh(dir)) {
      console.log(`\x1b[2m✓ ${id} 产物已是最新,跳过\x1b[0m`)
      return
    }
    const t0 = Date.now()
    const outs = buildSkinPlugin(dir)
    console.log(`✓ ${id} → ${outs.map((o) => `${relative(ROOT, o)}(${(statSync(o).size / 1024).toFixed(0)}KB)`).join('、')}(${Date.now() - t0}ms)`)
    return
  }
  const outfile = join(dir, manifest.main || 'dist/main.cjs')
  if (ifStale && isFresh(dir, outfile)) {
    console.log(`\x1b[2m✓ ${id} 产物已是最新,跳过\x1b[0m`)
    return
  }
  const t0 = Date.now()
  await build({
    entryPoints: [join(dir, 'src', 'index.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    // Electron 44 带的 node 是 24.x;往下留一点余量
    target: 'node22',
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    legalComments: 'none',
    logLevel: 'warning',
    loader: { '.wasm': 'binary', '.ttf': 'binary' },
    plugins: [rawText(dir), boundary],
    banner: { js: `// ${id} ${manifest.version} —— 由 scripts/build-plugins.mjs 生成,别手改。` }
  })
  console.log(`✓ ${id} → ${relative(ROOT, outfile)}(${Date.now() - t0}ms)`)
}

const all = discover()
const picked = only.length ? all.filter((p) => only.includes(p.id)) : all
const missing = only.filter((id) => !all.some((p) => p.id === id))
if (missing.length) {
  console.error(`找不到插件:${missing.join('、')}(在 ${PLUGIN_ROOTS.join(' / ')} 下找有 selena-plugin.json + src/index.ts 的目录)`)
  process.exit(1)
}
let failed = false
for (const p of picked) {
  try {
    await buildOne(p)
  } catch (e) {
    failed = true
    console.error(`✗ ${p.id}:${e.message.split('\n')[0]}`)
  }
}
if (!picked.length) console.log('没有要构建的插件')
if (stageDir && !failed) {
  const dest = resolve(ROOT, stageDir)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const { id, dir, skinOnly } of picked) {
    const manifest = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
    const files = skinOnly ? ['selena-plugin.json', ...manifest.skins.map((d) => d.css), 'README.md', 'licenses'] : ['selena-plugin.json', manifest.main || 'dist/main.cjs', 'README.md', 'licenses']
    for (const f of files) {
      if (!existsSync(join(dir, f))) continue
      mkdirSync(dirname(join(dest, id, f)), { recursive: true })
      cpSync(join(dir, f), join(dest, id, f), { recursive: true })
    }
  }
  console.log(`✓ 收进 ${relative(ROOT, dest) || dest}:${picked.map((p) => p.id).join('、')}`)
}
process.exit(failed ? 1 : 0)
