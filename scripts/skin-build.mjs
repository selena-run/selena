// 外观插件(皮肤)的构建:把作者写的 CSS 和图片拼成加载闸认的那一份 CSS(设计文档 第 4 期)。
//
// 插件目录的约定(只认清单里**没有 `main`、有 `skins`** 的插件):
//
//   selena-plugin.json   skins[].css 写产物路径,一般是 `dist/<皮 id>.css`
//   src/<皮 id>.css      作者写的 CSS。里面 `url('./…')` 指向的相对文件(字体、图片)构建时内联成 data: URL
//   src/glyphs/<槽位>[@<变体>].svg
//                        可选:单色图标。每张生成一条 `svg[data-glyph=…]` 的 mask 规则,拼在 CSS 末尾。
//                        变体里的空格在文件名里写成 `+`(布局图标 `layout@left+right.svg`)
//   licenses/            可选:字体等第三方素材的许可文本,打包时原样带上
//
// 为什么要这一步:加载闸 G3 只许 `data:` 的 url()(插件皮拿不到网络,也不该引包外文件),
// 而 2MB 的字体、上百张图标手写成 data URL 没法维护。源文件留着给人改,产物给闸和注入用。
//
// 被 scripts/build-plugins.mjs 调用;也能单跑:
//   node scripts/skin-build.mjs <插件目录>
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MIME = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

/** 一个文件的 data: URL。SVG 走 encodeURIComponent(可读、通常比 base64 短),其余 base64。 */
export function dataUrl(file) {
  const mime = MIME[extname(file).toLowerCase()]
  if (!mime) throw new Error(`不认识的素材类型:${file}(认 ${Object.keys(MIME).join(' ')})`)
  if (mime === 'image/svg+xml') return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(readFileSync(file, 'utf8').trim())}`
  return `data:${mime};base64,${readFileSync(file).toString('base64')}`
}

/** CSS 里 `url(./x)` / `url('./x')` / `url("./x")`(只认 `./` 或 `../` 开头的相对路径)换成 data: URL。 */
export function inlineUrls(css, baseDir, rootDir = baseDir) {
  const root = resolve(rootDir) + sep
  return css.replace(/url\(\s*(['"]?)(\.\.?\/[^'")]+)\1\s*\)/g, (_, _q, rel) => {
    const abs = resolve(baseDir, rel)
    if (!(abs + sep).startsWith(root) && !abs.startsWith(root)) throw new Error(`url(${rel}) 指到插件目录外面了`)
    if (!existsSync(abs)) throw new Error(`url(${rel}) 指的文件不存在`)
    return `url("${dataUrl(abs)}")`
  })
}

/** 文件名 → { glyph, variant }。`layout@left+right.svg` → { 'layout', 'left right' }。 */
export function parseGlyphFile(name) {
  const m = name.match(/^([a-z0-9-]+)(?:@([a-z0-9+-]+))?\.svg$/)
  if (!m) return null
  return { glyph: m[1], variant: (m[2] ?? '').replace(/\+/g, ' ') }
}

/**
 * 按 `data-glyph` 换图的 CSS。`glyphs` = [{ glyph, variant, svg }]。
 * 带变体的槽位:每个变体精确匹配(`=`,不是 `~=`),没变体那份用 `:not([data-glyph-variant])` ——
 * 同一个槽位只要有一份带变体,没变体那份就必须加 :not,否则它的选择器也会命中带变体的那些。
 */
export function glyphCss(skin, glyphs, header = '') {
  const hasVariants = new Set(glyphs.filter((g) => g.variant).map((g) => g.glyph))
  const sel = (g) =>
    `:root[data-skin='${skin}'] svg[data-glyph='${g.glyph}']` +
    (g.variant ? `[data-glyph-variant='${g.variant}']` : hasVariants.has(g.glyph) ? ':not([data-glyph-variant])' : '')
  const sorted = [...glyphs].sort((a, b) => (a.glyph + '\u0000' + a.variant).localeCompare(b.glyph + '\u0000' + b.variant))
  const swapped = [...new Set(sorted.map((g) => g.glyph))]
  let css = header
  if (!swapped.length) return css
  css += `${swapped.map((n) => `:root[data-skin='${skin}'] svg[data-glyph='${n}'] > *`).join(',\n')} {\n  display: none;\n}\n`
  for (const g of sorted) {
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(g.svg.trim())}`
    css += `${sel(g)} {\n  background: currentColor;\n  mask: url("${url}") center / contain no-repeat;\n}\n`
  }
  return css
}

/** 读 `src/glyphs/` 下的全部图标。 */
export function readGlyphDir(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.svg')) continue
    const p = parseGlyphFile(f)
    if (!p) throw new Error(`图标文件名不合约定:${f}(要 <槽位>[@<变体>].svg,变体里的空格写成 +)`)
    out.push({ ...p, svg: readFileSync(join(dir, f), 'utf8') })
  }
  return out
}

/** 清单里没有 main、有 skins —— 不含代码的外观插件。 */
export const isSkinOnly = (manifest) => manifest && manifest.main === undefined && Array.isArray(manifest.skins) && manifest.skins.length > 0

/** 这一个插件的全部皮:src/<id>.css → <skins[].css>。返回产物路径列表。 */
export function buildSkinPlugin(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
  if (!isSkinOnly(manifest)) throw new Error('不是外观插件(清单里有 main,或者没有 skins)')
  const outs = []
  for (const decl of manifest.skins) {
    const css = skinCssOf(dir, decl.id)
    const out = join(dir, decl.css)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, css)
    outs.push(out)
  }
  return outs
}

/** 一套皮的产物 CSS(不落盘):src/<id>.css 内联 url() + 末尾接 src/glyphs/ 生成的槽位规则。
 *  单测(main/skins/gate.test.ts)拿它在内存里过加载闸,不依赖 dist/ 是不是新的。 */
export function skinCssOf(dir, id) {
  const src = join(dir, 'src', `${id}.css`)
  if (!existsSync(src)) throw new Error(`没有源文件 ${relative(dir, src)}`)
  let css = inlineUrls(readFileSync(src, 'utf8'), dirname(src), dir)
  const glyphs = readGlyphDir(join(dir, 'src', 'glyphs'))
  if (glyphs.length) {
    css += '\n' + glyphCss(id, glyphs, `/* ── 图标槽位:由 scripts/skin-build.mjs 按 src/glyphs/ 生成(${glyphs.length} 张),改图请改那里的 SVG ── */\n`)
  }
  return css
}

/** 产物比源新吗(src/、清单都算源)。判错的方向只许是「多打一次」。 */
export function skinPluginFresh(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'selena-plugin.json'), 'utf8'))
  const newest = (p) => {
    if (!existsSync(p)) return 0
    const st = statSync(p)
    if (!st.isDirectory()) return st.mtimeMs
    let m = st.mtimeMs
    for (const n of readdirSync(p)) m = Math.max(m, newest(join(p, n)))
    return m
  }
  const src = Math.max(newest(join(dir, 'src')), newest(join(dir, 'selena-plugin.json')))
  return manifest.skins.every((d) => existsSync(join(dir, d.css)) && statSync(join(dir, d.css)).mtimeMs > src) && src <= Date.now()
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('用法: node scripts/skin-build.mjs <插件目录>')
    process.exit(2)
  }
  for (const o of buildSkinPlugin(resolve(dir))) console.log(`✓ ${relative(process.cwd(), o)}(${(statSync(o).size / 1024).toFixed(0)}KB)`)
}
