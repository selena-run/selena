// 外观插件(皮肤)的静态检查 —— 作者工具 `scripts/selena-skin.mjs check` 的判据,纯函数、不起应用。
// 方案见 设计文档 §7;对外的说明在 PLUGINS.md「外观插件」一节。
//
// 加载闸 G1–G7 不在这里(那是主进程的 src/main/skins/gate.ts,作者工具现场打包它来跑,判据只有一份)。
// 这里是闸**不拦**的那几样 —— 不会弄坏别处,但会让这套皮「安静地不对」:
//
//   scanContrast    对比度静态普查:同一条规则里既写了 color 又写了 background 的自洽对,按皮的 token
//                   代入求 WCAG 比值。
//   leakOfSkin      泄漏审计,只算这一份皮:使用处写死的字面值(分类同 e2e/skin-leak-audit.mjs)。
//   butlerReadiness 秘书抽屉就绪度(设计文档「新增一套 skin?这份必查清单」第 2、4 条):
//                   抽屉的颜色 token 有没有重新赋值、三个局部重定义、待办勾选框的三个色号。
//   classCoverage   皮里用到的类名,核心里还有没有(类名不在稳定面里,核心改名不另行通知 —— §5.7)。
//   slotNames       `[data-glyph=…]` / `[data-slot=…]` 写的名字在不在名字表里。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import postcss from 'postcss'
import { flattenSelectorList } from '../e2e/css-selector-list.mjs'
import { parseDecls, RULES } from '../e2e/skin-leak-audit.mjs'

/** 去掉 url(...) 的内容:构建产物里的 data: URL 带 `;`,会把按分号切声明的解析器切碎。 */
export const blankUrls = (css) => css.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\)/g, 'url()')

// ── 对比度静态普查 ────────────────────────────────────────────────────────────────

/**
 * 规则里设了 color、但元素身上**没有文本**的:静态分析看不出这件事(那是 DOM 的事),
 * 所以只能列名单。每一条都得写清为什么它没有字,否则这个名单会变成藏 bug 的地方。
 */
export const NON_TEXT_DEFAULT = new Map([
  ['.butler-brief__dot', '6×6 border-radius:50% 的圆点,没有文本;color 是收字面值时一起带进来的,currentColor 无人引用'],
  ['.butler-drawer .butler-brief__dot', '同上'],
  ['.butler-drawer__badges .butler-brief__dot', '同上']
])

/**
 * 一套皮(一态)的自洽对普查。
 *
 * `mode`:不给 = 两态混算、后写的赢(老口径);'light' = 选择器里带 `[data-theme='dark']` /
 * `:not([data-theme='light'])` 的规则和 token 一律不收(基座和皮都是);'dark' = 全收,并且皮里
 * `:root[data-skin='x'][data-theme='dark'] .foo` 也剥前缀并到 `.foo` 上。
 * 拆态的由来(2026-12-09):混算在昼夜两篇配色差很大的皮上直接出假红 —— 夜篇根块的 token 被收进全局表,
 * 夜篇的使用处规则却因前缀多一节没被剥掉 ⇒ 昼篇规则配夜篇 token,算出一串 1.14。
 *
 * `engravedSel`:刻意低对比的浮雕/刻痕字(选择器 → 理由)。WCAG 只看 color↔background 两个数,不建模
 * text-shadow 那道 1px 高光,而「凹槽」质感恰恰靠高光读出来。这类照常返回(`engraved`),不计入 findings。
 */
export function scanContrast({ baseCss, skinCss = '', skinId, mode, engravedSel = new Map(), nonText = NON_TEXT_DEFAULT }) {
  const SKIN = skinId
  const MODE = mode
  const isDarkSel = (s) => /data-theme=['"]dark['"]|:not\(\[data-theme=['"]light['"]\]\)/.test(s)
  const keepSel = (s) => MODE !== 'light' || !isDarkSel(s)
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')
  const base = strip(baseCss)
  const skin = strip(skinCss)

  // ── 把 CSS 拆成 { selector, decls } ──────────────────────────────────────────
  // 手写深度扫描,不引依赖。规则体里还有 `{` 的(@media / @supports)只下钻,不当规则。
  function rules(css) {
    const out = []
    let i = 0
    const n = css.length
    while (i < n) {
      const open = css.indexOf('{', i)
      if (open < 0) break
      const sel = css.slice(i, open).trim().split(/[{}]/).pop().trim()
      // 找到配对的 }
      let d = 1
      let j = open + 1
      while (j < n && d > 0) {
        if (css[j] === '{') d++
        else if (css[j] === '}') d--
        j++
      }
      const body = css.slice(open + 1, j - 1)
      if (body.includes('{')) {
        // @media / @supports / 嵌套 —— 下钻,外层选择器丢掉(这里只关心叶子规则)
        out.push(...rules(body))
      } else if (sel) {
        // 按括号深度切 + 展开 :is()/:where()。原来是 `sel.split(',')`,会把 `:is(.a, .b)` 切成两截
        // 废选择器,皮肤里用 :is() 写的覆盖一律看不见(见 css-selector-list.mjs 文件头)。
        for (const s of flattenSelectorList(sel)) out.push({ sel: s, body })
      }
      i = j
    }
    return out
  }

  const baseRules = rules(base).filter((r) => keepSel(r.sel))
  const skinRules = skin ? rules(skin).filter((r) => keepSel(r.sel)) : []

  // ── token 表:后写的覆盖先写的 ───────────────────────────────────────────────
  const decl = (body, prop) => {
    let v = null
    const re = new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+)`, 'g')
    let m
    while ((m = re.exec(body))) v = m[1].trim() // 取最后一条(层叠)
    return v
  }

  function tokenMap(selMatch) {
    const map = new Map()
    for (const { sel, body } of [...baseRules, ...skinRules]) {
      if (!selMatch(sel)) continue
      for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) map.set(m[1], m[2].trim())
    }
    return map
  }

  // 全局:styles.css 的 :root(+ forced-dark 那块也叫 :root...,一并吃,后写覆盖)
  //       + 皮的 :root[data-skin='<id>']
  // ⚠️ 带后代选择器的(有空格)不收:`:root[data-platform='darwin'] .pane--chat { --panel: frost }` 只管
  // 对话面板那棵子树,收进全局表会把半透明 frost 当成**到处**的 --panel —— 曾因此在标题栏的用量浮层
  // (.uzd__tip / .uzd-tr__tip,3.09,真值 13.13)和 portal 到 body 的 .runpop__chip.is-on(1.88,真值 4.74)
  // 上报了三条假红,其中两条还被当成存量写进了基线。
  const GLOBAL = tokenMap((s) => /^:root/.test(s) && !/data-skin/.test(s) && !s.includes(' '))
  for (const [k, v] of tokenMap((s) => new RegExp(`data-skin=['"]${SKIN}['"]`).test(s) && !s.includes(' '))) {
    GLOBAL.set(k, v)
  }
  // 抽屉局部作用域(§5 的 --butler-*)。只吃**抽屉级**的那一层(选择器正好以 .butler-drawer
  // 结尾),不吃皮在抽屉子区(`__badges/__info/__sheet` 这类)里再嵌一层的覆盖 —— 那一层要区分
  // 就得知道元素在哪个子树里,静态无解。所以子区里的字在这支拿到的是**抽屉级**的值,数字可能
  // 偏乐观也可能偏悲观;子区要在真窗口里算。
  const BUTLER = new Map(GLOBAL)
  for (const [k, v] of tokenMap((s) => /\.butler-drawer$/.test(s))) BUTLER.set(k, v)

  // ── 求值:var() 递归展开 + 颜色解析 ─────────────────────────────────────────
  function resolve(val, map, depth = 0) {
    if (!val || depth > 12) return null
    let v = val.trim()
    let guard = 0
    while (v.includes('var(') && guard++ < 12) {
      v = v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/, (_, name, fb) => {
        const hit = map.get(name)
        return hit != null ? hit : (fb ?? '__UNRESOLVED__')
      })
    }
    return v.includes('__UNRESOLVED__') || v.includes('var(') ? null : v
  }

  const HEX = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
  function parseColor(v) {
    if (!v) return null
    v = v.trim()
    if (HEX.test(v)) {
      let h = v.slice(1)
      if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('')
      const p = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
      return [...p, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1]
    }
    const m = v.match(/^rgba?\(([^)]+)\)$/i)
    if (m) {
      const p = m[1]
        .split(/[,\s/]+/)
        .filter(Boolean)
        .map((s) => (s.endsWith('%') ? (parseFloat(s) / 100) * 255 : parseFloat(s)))
      if (p.length < 3 || p.some(Number.isNaN)) return null
      return [p[0], p[1], p[2], p.length > 3 ? (p[3] > 1 ? p[3] / 255 : p[3]) : 1]
    }
    if (v === 'white') return [255, 255, 255, 1]
    if (v === 'black') return [0, 0, 0, 1]
    return null // color-mix / oklch / gradient / transparent / currentColor…
  }

  const lum = (c) => {
    const f = (x) => (x / 255 <= 0.03928 ? x / 255 / 12.92 : Math.pow((x / 255 + 0.055) / 1.055, 2.4))
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)]
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
  }
  const over = (s, d) => [0, 1, 2].map((i) => s[i] * s[3] + d[i] * (1 - s[3])).concat(1)
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')

  // ── 收集「同规则里 bg + color 都有」的自洽对 ─────────────────────────────────
  const ENGRAVED = engravedSel
  const NON_TEXT = nonText

  // 先把 skin 的覆盖并进来:同选择器在 skin 里改了 color / background 的,以 skin 为准。
  // ⚠️ skin 的使用处覆盖长这样:`:root[data-skin='<id>'] .logs__times` —— 要把前缀剥掉
  // 才能并到基规则的 `.logs__times` 上,否则 skin 里修好的东西这支照旧报红。
  const dePrefix = (s) =>
    (MODE === 'dark'
      ? s.replace(/^:root\[data-skin=['"][\w-]+['"]\](?:\[data-theme=['"]dark['"]\])?\s+/, '')
      : s.replace(/^:root\[data-skin=['"][\w-]+['"]\]\s+/, '')
    ).trim()
  const merged = new Map()
  for (const { sel, body } of [...baseRules, ...skinRules]) {
    // ⚠️ 顺序要紧:先剥前缀再判 `^:root`。反过来的话 skin 的使用处覆盖(全都以 :root 开头)
    // 会被这一行提前扔掉,于是「skin 里已经修好的」照旧报红 —— 这个 bug 真的发生过一次。
    const k = dePrefix(sel)
    if (/^:root|^@|^(from|to|\d+%)$/.test(k)) continue
    if (NON_TEXT.has(k)) continue
    const prev = merged.get(k)
    merged.set(k, prev ? { sel: k, body: prev.body + ';' + body } : { sel: k, body })
  }

  const bgColorOf = (body) => {
    const bc = decl(body, 'background-color')
    if (bc) return bc
    const bg = decl(body, 'background')
    if (!bg) return null
    if (/gradient|url\(/.test(bg)) return '__GRADIENT__'
    // shorthand:取第一个像颜色的 token
    const first = bg.split(/\s+(?![^(]*\))/)[0]
    return first
  }

  const findings = []
  const engraved = []
  const skippedMix = []
  for (const { sel, body } of merged.values()) {
    const scope = /butler/.test(sel) ? BUTLER : GLOBAL
    // ⚠️ 规则**自己**声明的自定义属性优先。`var()` 是在"用它的那个元素"上求值的,而同一条
    // 规则里的 `--x: …` 恰恰就作用在这个元素上 —— 它必须压过上面那两张按选择器猜出来的表。
    // 不加这一条会报假红:一条子区规则同时声明了 `--butler-ink: <亮色>` 和 `color: var(--butler-ink)`,
    // 而 BUTLER 表里存的是抽屉级的深色 ⇒ 静态求出 2.55,真窗口实测是 5.78。2026-09-02 真的报过一次。
    const map = new Map(scope)
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) map.set(m[1], m[2].trim())
    const rawFg = decl(body, 'color')
    const rawBg = bgColorOf(body)
    if (!rawFg || !rawBg) continue
    if (rawBg === '__GRADIENT__') continue
    const fgV = resolve(rawFg, map)
    const bgV = resolve(rawBg, map)
    const fg0 = parseColor(fgV)
    const bg0 = parseColor(bgV)
    if (!fg0 || !bg0) {
      if (fgV && bgV && /color-mix|oklch/.test(fgV + bgV)) skippedMix.push(sel)
      continue
    }
    if (bg0[3] < 1) continue // 半透明底 —— 静态算不出它压在谁身上,交给真窗口探针
    const fg = fg0[3] < 1 ? over(fg0, bg0) : fg0
    const size = parseFloat(resolve(decl(body, 'font-size'), map) || '') || null
    const weight = parseInt(resolve(decl(body, 'font-weight'), map) || '', 10) || 400
    const large = size != null && (size >= 24 || (size >= 18.66 && weight >= 700))
    const need = large ? 3 : 4.5
    const r = ratio(fg, bg0)
    if (r < need) {
      const row = { sel, r, need, fg: hex(fg), bg: hex(bg0), size, weight, rawFg, rawBg }
      if (ENGRAVED.has(sel)) engraved.push({ ...row, why: ENGRAVED.get(sel) })
      else findings.push(row)
    }
  }

  findings.sort((a, b) => a.r - b.r)
  return { findings, engraved, skippedMix, ruleCount: merged.size }
}

// ── 泄漏审计(只算这一份)────────────────────────────────────────────────────────────

/**
 * 皮自己的 CSS 里,使用处写死的字面值,按 e2e/skin-leak-audit.mjs 的分类数。
 * 对一套皮来说字面值不算错(皮就是在挑颜色),它回答的是「哪些值只能改这份 CSS 才动得了」——
 * 写在 token 里的,明暗两态、抽屉局部作用域都能各给一份;写在使用处的,换态时不跟。
 */
export function leakOfSkin(css) {
  const uses = parseDecls(blankUrls(css.replace(/\/\*[\s\S]*?\*\//g, ''))).filter((d) => !d.prop.startsWith('--'))
  return RULES.map((r) => {
    const hits = uses.filter(r.hit)
    const bySel = {}
    for (const h of hits) bySel[h.sel] = (bySel[h.sel] || 0) + 1
    return { key: r.key, title: r.title.trim(), axis: r.axis, count: hits.length, top: Object.entries(bySel).sort((a, b) => b[1] - a[1]).slice(0, 3) }
  })
}

// ── 秘书抽屉就绪度 ──────────────────────────────────────────────────────────────────

const COLORISH = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|color-mix|gradient|oklch|\b(?:transparent|white|black)\b/i

/** 规则(叶子)列表:{ sel, decls: Map<prop, value> }。@media / @supports 里的规则也收。 */
function leafRules(css) {
  const out = []
  let root
  try {
    root = postcss.parse(blankUrls(css))
  } catch {
    return out
  }
  root.walkRules((r) => {
    if (r.parent?.type === 'atrule' && /keyframes$/i.test(r.parent.name)) return
    const decls = new Map()
    // 回调别写成 `n.type === 'decl' && …`:each() 见到回调返回 false 就停,第一条注释就把后面的声明全丢了。
    r.each((n) => {
      if (n.type === 'decl') decls.set(n.prop, n.value)
    })
    for (const sel of flattenSelectorList(r.selector)) out.push({ sel, decls })
  })
  return out
}

/** 核心定义过的抽屉**颜色** token(值里有颜色,或转发一个非 --butler- 的全局 token)。几何 / 动效的不算。 */
export function butlerColorTokens(baseCss) {
  const vals = new Map()
  for (const r of leafRules(baseCss)) {
    for (const [p, v] of r.decls) if (p.startsWith('--butler-')) (vals.get(p) ?? vals.set(p, []).get(p)).push(v)
  }
  return [...vals].filter(([, vs]) => vs.some((v) => COLORISH.test(v) || /^var\(--(?!butler-)/.test(v.trim()))).map(([p]) => p).sort()
}

/**
 * 设计文档 必查清单第 2、4 条:
 *   · 核心的每个抽屉颜色 token,皮里有没有重新赋值(没有 = 那一处照用 Selena 的抽屉配色)
 *   · `--fill-1` / `--hover` / `--border-soft` 有没有在 `.butler-drawer` 的规则里局部重定义
 *   · `--tc-line` / `--tc-hi` / `--tc-ok` 有没有在 `.taskcheck` 的规则里给
 * 只判「有没有给、给没给对地方」,不判好不好看。
 */
export function butlerReadiness({ baseCss, skinCss }) {
  const rules = leafRules(skinCss)
  const defined = new Set(rules.flatMap((r) => [...r.decls.keys()]))
  const inScope = (scope, prop) => rules.some((r) => r.sel.includes(scope) && r.decls.has(prop))
  return {
    butlerMissing: butlerColorTokens(baseCss).filter((t) => !defined.has(t)),
    localMissing: ['--fill-1', '--hover', '--border-soft'].filter((t) => !inScope('.butler-drawer', t)),
    taskcheckMissing: ['--tc-line', '--tc-hi', '--tc-ok'].filter((t) => !inScope('.taskcheck', t))
  }
}

// ── 类名覆盖 ────────────────────────────────────────────────────────────────────────

/**
 * 皮里选择器用到的类名(去重、按出现顺序)。只看选择器,不看值(`.5s` 之类不算);
 * 属性选择器里的字符串先抹掉(`[data-x='a.b']` 里的 `.b` 不是类名)。
 */
export function skinClasses(css) {
  const out = new Set()
  for (const r of leafRules(css)) {
    const s = r.sel.replace(/\[[^\]]*\]/g, '[]')
    for (const m of s.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) out.add(m[1])
  }
  return [...out]
}

/** 不是核心源码里写出来、而是第三方库运行时生成的类名(markdown 的任务列表)。 */
const GENERATED = new Set(['task-list-item', 'contains-task-list'])

/**
 * 核心源码的「名字索引」:出现过的全部标识符形状的词,和模板字符串里 `前缀${` 的前缀
 * (`tv-sect--${s.kind}` ⇒ `tv-sect--` 开头的类名都算有)。
 */
export function coreNameIndex(root) {
  const words = new Set()
  const prefixes = new Set()
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(tsx?|css|html)$/.test(name) && !/\.test\./.test(name)) {
        const t = readFileSync(p, 'utf8')
        for (const m of t.matchAll(/[A-Za-z_][\w-]*/g)) words.add(m[0])
        // 只认「类名拼接」形状的前缀:紧跟在反引号 / 空格 / 引号后面、以 - 或 _ 结尾、至少 3 个字符。
        // 原先是任何 `x${` 都收,收进来 48 个 e / t / p 这种一两个字母的「前缀」,`e` 一条就让所有 e 开头
        // 的类名永远算「还在」—— 核心改名 engpop__chip → engpop__pill,倒影的 .engpop__chip--warn 照样过。
        for (const m of t.matchAll(/(?<=[`\s'"])([A-Za-z_][\w-]*[-_])\$\{/g)) if (m[1].length >= 3) prefixes.add(m[1])
      }
    }
  }
  for (const d of ['src/renderer', 'src/shared']) if (existsSync(join(root, d))) walk(join(root, d))
  return { words, prefixes }
}

/** 皮里用了、核心里找不到的类名 —— 多半是核心改了名,或者拼错了。 */
export function classCoverage(css, index) {
  const classes = skinClasses(css)
  const prefixes = [...index.prefixes]
  const missing = classes.filter((c) => !GENERATED.has(c) && !index.words.has(c) && !prefixes.some((p) => c.startsWith(p) && c.length > p.length))
  return { classes, missing }
}

// ── 槽位名 ──────────────────────────────────────────────────────────────────────────

/** `[data-glyph=…]` / `[data-slot=…]` 写了名字表里没有的名字(打错 = 那条换图规则命中不了任何东西,不报错)。 */
export function unknownSlotNames(css, { glyphs, slots }) {
  const g = new Set(glyphs)
  const s = new Set(slots)
  const bad = new Set()
  const text = blankUrls(css.replace(/\/\*[\s\S]*?\*\//g, ''))
  for (const m of text.matchAll(/\[data-glyph\s*[~|^$*]?=\s*['"]?([\w-]+)/g)) if (!g.has(m[1])) bad.add(`data-glyph=${m[1]}`)
  for (const m of text.matchAll(/\[data-slot\s*[~|^$*]?=\s*['"]?([\w-]+)/g)) if (!s.has(m[1])) bad.add(`data-slot=${m[1]}`)
  return [...bad]
}
