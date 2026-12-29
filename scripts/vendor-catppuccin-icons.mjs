// 把 Catppuccin 的 VSCode 文件图标(github.com/catppuccin/vscode-icons,MIT)vendor 进
// src/renderer/src/icons/catppuccin/ —— 文件树「文件图标主题」里的第三套(见 icons/index.tsx)。
//
// ── 为什么取仓库里的 icons/css-variables/,不取 latte/mocha 那几份 ─────────────────
// css-variables 那份是官方给的"颜色全写成 var(--vscode-ctp-<色名>)"的版本,同一份 SVG
// 深浅色都能用:深浅两套色值交给 styles.css 的 `--ctp-*`,手账这类皮还能在自己的 CSS 里
// 整体换色,一行 JS 不动。Material 那套是 `<img>`,CSS 改不了它的颜色,这是两套的根本区别。
//
// ── 产物里对 SVG 做的三件事 ─────────────────────────────────────────────────────
//  ① `stroke="var(--vscode-ctp-x)"` 这类**表现属性**改写成 `style="stroke:var(--ctp-x)"`。
//     var() 写在表现属性里不在规范里,写进 style 一定生效;顺手去掉 vscode- 前缀。
//  ② 外层 `<svg>` 剥掉,只留内部正文 —— 渲染时由 React 套统一的 16×16 外壳、内联进 DOM。
//  ③ 带 id 的几枚(clipPath / mask / 渐变)把 id 加上图标名前缀:内联 SVG 的 id 是整页
//     共享的,两枚不同图标都叫 `a` 的话,后一枚的 url(#a) 会引用到前一枚的形状。
// 内联 = `dangerouslySetInnerHTML`,所以这里**白名单**卡标签和属性(没有 script /
// foreignObject / on* / 外链 href),不合规直接失败,不静默放过。
//
// ── 映射 ────────────────────────────────────────────────────────────────────────
// 取仓库 src/defaults/fileIcons.ts / folderIcons.ts 里的对象字面量(vm 空上下文求值,只求
// 字面量那一段,不执行文件尾部的 reduce)。languageIds 丢掉:文件树只有文件名,没有语言 id。
//
// 跑法:
//     node scripts/vendor-catppuccin-icons.mjs                # 按下面钉死的 SHA 从 GitHub 拉
//     node scripts/vendor-catppuccin-icons.mjs --from <dir>   # 用已经下载好的仓库目录
// 升级:改 SHA 重跑,diff 一下产物里的 fileExtensions / fileNames 看新增了什么。

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'fs'
import { resolve, dirname, join } from 'path'
import { fileURLToPath } from 'url'
import vm from 'vm'

const SHA = 'b6915da9f6889b683a110aa747de96c2820a537d' // main @ 2025-10-12
const REPO = 'catppuccin/vscode-icons'
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = resolve(ROOT, 'src/renderer/src/icons/catppuccin')

/** 产物里出现的色名必须在这张表里 —— styles.css 的 `--ctp-*` 只定义了这些。 */
const CTP_COLORS = [
  'rosewater', 'flamingo', 'pink', 'mauve', 'red', 'maroon', 'peach', 'yellow',
  'green', 'teal', 'sky', 'sapphire', 'blue', 'lavender', 'text', 'overlay1'
]
const TAGS = new Set([
  'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
  'defs', 'clipPath', 'mask', 'radialGradient', 'linearGradient', 'stop'
])

async function readRepo() {
  const fromArg = process.argv.indexOf('--from')
  if (fromArg !== -1) {
    const dir = resolve(process.argv[fromArg + 1])
    const svgDir = join(dir, 'icons/css-variables')
    const svgs = {}
    for (const f of readdirSync(svgDir)) if (f.endsWith('.svg')) svgs[f.slice(0, -4)] = readFileSync(join(svgDir, f), 'utf8')
    const rd = (p) => readFileSync(join(dir, p), 'utf8')
    return { svgs, fileTs: rd('src/defaults/fileIcons.ts'), folderTs: rd('src/defaults/folderIcons.ts'), license: rd('LICENSE') }
  }
  const raw = (p) => `https://raw.githubusercontent.com/${REPO}/${SHA}/${p}`
  const get = async (url) => {
    for (let i = 0; ; i++) {
      const r = await fetch(url)
      if (r.ok) return r.text()
      if (i >= 3) throw new Error(`${r.status} ${url}`)
    }
  }
  const tree = JSON.parse(await get(`https://api.github.com/repos/${REPO}/git/trees/${SHA}?recursive=1`))
  const paths = tree.tree.map((e) => e.path).filter((p) => /^icons\/css-variables\/[^/]+\.svg$/.test(p))
  const svgs = {}
  // 12 路并发:600 多个小文件,串行在慢网上要好几分钟
  for (let i = 0; i < paths.length; i += 12) {
    await Promise.all(paths.slice(i, i + 12).map(async (p) => {
      svgs[p.slice(p.lastIndexOf('/') + 1, -4)] = await get(raw(p))
    }))
  }
  return {
    svgs,
    fileTs: await get(raw('src/defaults/fileIcons.ts')),
    folderTs: await get(raw('src/defaults/folderIcons.ts')),
    license: await get(raw('LICENSE'))
  }
}

/** 取 `const <name>: T = { … }` 那段对象字面量求值。 */
function literal(src, name) {
  const at = src.indexOf(`const ${name}`)
  const end = src.indexOf('\nconst {', at)
  if (at === -1 || end === -1) throw new Error(`找不到 ${name} 的字面量 —— 上游文件结构变了`)
  const body = src.slice(src.indexOf('=', at) + 1, end).trim()
  return vm.runInNewContext(`(${body})`, Object.create(null), { timeout: 2000 })
}

/** 单枚 SVG → 内联正文(见文件头 ①②③)。 */
function transformSvg(name, svg) {
  const open = svg.indexOf('>', svg.indexOf('<svg'))
  const close = svg.lastIndexOf('</svg>')
  if (open === -1 || close === -1) throw new Error(`${name}: 不是 svg`)
  let body = svg.slice(open + 1, close).replace(/>\s+</g, '><').trim()

  if (/<!--|<!\[CDATA\[|<\?/.test(body)) throw new Error(`${name}: 含注释 / CDATA / 处理指令`)
  body = body.replace(/<([a-zA-Z]+)((?:\s+[^\s=>/]+="[^"]*")*)\s*(\/?)>/g, (_m, tag, attrs, selfClose) => {
    if (!TAGS.has(tag)) throw new Error(`${name}: 不在白名单的标签 <${tag}>`)
    const styles = []
    const kept = []
    for (const [, k, v] of attrs.matchAll(/\s+([^\s=>/]+)="([^"]*)"/g)) {
      if (/^on/i.test(k) || /^(xlink:)?href$/.test(k) && !v.startsWith('#')) {
        throw new Error(`${name}: 不允许的属性 ${k}="${v}"`)
      }
      if (k === 'style') {
        // 上游只有 wally 一枚带 `style="mask-type:alpha"`;只放行「属性:值」且值里没有括号的
        // (挡掉 url() / expression() 这类会发请求或执行的写法),和改写出来的颜色合进同一个 style。
        if (!/^\s*[a-z-]+\s*:\s*[^;()]+(;\s*[a-z-]+\s*:\s*[^;()]+)*;?\s*$/.test(v)) {
          throw new Error(`${name}: 不放行的 style="${v}"`)
        }
        styles.push(...v.split(';').map((s) => s.trim()).filter(Boolean))
        continue
      }
      const cv = /^var\(--vscode-ctp-([a-z0-9]+)\)$/.exec(v)
      if (cv) {
        if (!CTP_COLORS.includes(cv[1])) throw new Error(`${name}: 未知色名 ${cv[1]}(去 CTP_COLORS 和 styles.css 的 --ctp-* 一起补)`)
        styles.push(`${k}:var(--ctp-${cv[1]})`)
        continue
      }
      if (/var\(/.test(v)) throw new Error(`${name}: 认不出的变量写法 ${k}="${v}"`)
      kept.push(` ${k}="${v}"`)
    }
    if (styles.length) kept.push(` style="${styles.join(';')}"`)
    return `<${tag}${kept.join('')}${selfClose ? '/' : ''}>`
  })
  // 闭合标签也得在白名单里(上面只扫了开标签)
  for (const [, tag] of body.matchAll(/<\/([a-zA-Z]+)>/g)) if (!TAGS.has(tag)) throw new Error(`${name}: </${tag}>`)

  const ids = [...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
  for (const id of ids) {
    const nid = `ctp-${name}-${id}`
    body = body
      .split(`id="${id}"`).join(`id="${nid}"`)
      .split(`url(#${id})`).join(`url(#${nid})`)
      .split(`href="#${id}"`).join(`href="#${nid}"`)
  }
  return body
}

const { svgs, fileTs, folderTs, license } = await readRepo()
const icons = {}
for (const name of Object.keys(svgs).sort()) icons[name] = transformSvg(name, svgs[name])

const fileIcons = literal(fileTs, 'fileIcons')
const folderIcons = literal(folderTs, 'folderIcons')
const fileExtensions = {}
const fileNames = {}
const folderNames = {}
const missing = []
for (const [icon, def] of Object.entries(fileIcons)) {
  if (!icons[icon]) { missing.push(icon); continue }
  for (const e of def.fileExtensions ?? []) fileExtensions[e.toLowerCase()] = icon
  for (const n of def.fileNames ?? []) fileNames[n.toLowerCase()] = icon
}
for (const [key, def] of Object.entries(folderIcons)) {
  const icon = `folder_${key}`
  if (!icons[icon] || !icons[`${icon}_open`]) { missing.push(icon); continue }
  for (const n of def.folderNames ?? []) folderNames[n.toLowerCase()] = icon
}
for (const need of ['_file', '_folder', '_folder_open']) if (!icons[need]) throw new Error(`缺默认图标 ${need}`)

const sortObj = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
mkdirSync(OUT, { recursive: true })
writeFileSync(
  join(OUT, 'catppuccin-icons.json'),
  JSON.stringify({
    source: `${REPO}@${SHA}`,
    file: '_file',
    folder: '_folder',
    folderExpanded: '_folder_open',
    fileExtensions: sortObj(fileExtensions),
    fileNames: sortObj(fileNames),
    folderNames: sortObj(folderNames),
    icons
  }) + '\n'
)
writeFileSync(join(OUT, 'LICENSE'), license)
console.log(
  `icons ${Object.keys(icons).length} · ext ${Object.keys(fileExtensions).length} · names ${Object.keys(fileNames).length}` +
    ` · folders ${Object.keys(folderNames).length}${missing.length ? ` · 映射里有但没有 svg:${missing.join(' ')}` : ''}`
)
if (!existsSync(join(OUT, 'catppuccin-icons.json'))) process.exit(1)
