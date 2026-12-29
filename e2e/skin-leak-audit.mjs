// skin 泄漏审计 —— 找出「skin 换了但它不会跟着变」的样式。
//
// 判据只有一条,但它是整套 skin 机制成立的前提:
//
//   **声明的属性名以 `--` 开头 ⇒ 那是 token 定义,里面写字面值天经地义。**
//   **其余的都是使用处 ⇒ 使用处出现字面值,就是一个 skin 够不到的地方。**
//
// 这条判据不看选择器、不看嵌套,所以 @media / :root / .butler-drawer 这些
// 局部 scope 全都自动归类正确 —— 在 scope 里重定义 --fill-1 是对的做法(§5),
// 在同一个 scope 里写死 rgba() 才是漏。
//
// 用法:node e2e/skin-leak-audit.mjs            人读的报告
//       node e2e/skin-leak-audit.mjs --json    机器读(将来喂给 styles.lint.test.ts 当棘轮)
//
// ⚠️ 它**不是**判定「有 N 处漏就失败」的测试。§7 的立场是棘轮:数只许降。
//    真要当断言用,把 --json 的 totals 存成基线,新数大于基线就红。
//
// ⚠️ **2026-08-31 修过一个解析器 bug**(§11 阶段 0 的 0.6 做秘书抽屉那一步时发现):
//    原来的解析器用两个缓冲区(`selBuf` 记选择器、`declBuf` 记声明),按 `depth>0` 切换写
//    哪一个 —— 这个判据对 `@media (...) { .sel { decl: val; } }` 这种**嵌套一层以上**的结构
//    是错的:进了 `@media` 的 `{` 之后 `depth` 已经 >0,于是紧跟着的 `.sel` 选择器文本被当成
//    declBuf 的内容,真正遇到 `.sel {` 时 `selBuf` 是空的 —— 那条规则的选择器被记成 `'?'`。
//    声明本身没有丢(count 不受影响,`uses.length`/`RULES` 的总数是对的),但凡是**按选择器
//    过滤**的用法(这份脚本自己的「最集中」榜单、外部脚本按 `sel` 做筛选)在 `@media` 嵌套
//    的部分会静默漏掉。改法是单缓冲区:遇到 `{` 就把当前缓冲区当选择器,遇到 `;`/`}` 就当
//    声明 —— 不再靠 depth 猜该往哪个缓冲区写。

import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

// 按文件位置找,不按 cwd:作者工具(scripts/selena-skin.mjs)会从别的目录 import 这一份。
const CSS = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/renderer/src/styles.css')
const src = readFileSync(CSS, 'utf8')

// 去注释。注释里全是对比度笔记(4.52 / ΔE76 ≥25)和色值示例,不去掉会把统计打歪。
const css = src.replace(/\/\*[\s\S]*?\*\//g, '')

// ── 把文件拆成「声明」,并记住每条声明属于哪个选择器 ─────────────────────────
// 用括号配对扫,不用正则 —— 正则处理 @media 嵌套会把选择器串错行。单缓冲区(见上面 ⚠️)。
// 导出给作者工具(scripts/selena-skin.mjs 的「泄漏审计,只算这一份」)对一份皮的 CSS 单独跑。
export function parseDecls(css) {
  const decls = []
  const stack = []
  let buf = ''
  let depth = 0
  const pushDecl = (text) => {
    const t = text.trim()
    if (!t) return
    const k = t.indexOf(':')
    if (k < 0) return
    const prop = t.slice(0, k).trim()
    const value = t.slice(k + 1).trim()
    if (!prop || prop.startsWith('@')) return
    decls.push({ prop, value, sel: stack[stack.length - 1] || '?' })
  }
  for (let i = 0; i < css.length; i++) {
    const c = css[i]
    if (c === '{') {
      stack.push(buf.trim().split('\n').pop().trim())
      depth++
      buf = ''
    } else if (c === '}') {
      if (buf.trim()) pushDecl(buf)
      stack.pop()
      depth--
      buf = ''
    } else if (c === ';' && depth > 0) {
      pushDecl(buf)
      buf = ''
    } else {
      buf += c
    }
  }
  return decls
}
const decls = parseDecls(css)

// ── 分类 ────────────────────────────────────────────────────────────────────
const tokenDefs = decls.filter((d) => d.prop.startsWith('--'))
const uses = decls.filter((d) => !d.prop.startsWith('--'))

const hasColorLiteral = (v) =>
  /#[0-9a-fA-F]{3,8}\b/.test(v) ||
  /\brgba?\s*\(/.test(v) ||
  /\bhsla?\s*\(/.test(v) ||
  /\b(?:white|black|silver|gray|grey|red|blue|green|yellow|orange|purple|pink|brown|cyan|magenta)\b/.test(v)

// 长度字面值:排除 0、排除纯 var()。
// ⚠️ 必须带上 % —— `border-radius: 50%` 画圆,点阵风要把它压成方的,它是漏点不是例外。
const hasLenLiteral = (v) => /(?<![\w-])\d*\.?\d+(?:px|rem|em|%)/.test(v.replace(/\b0(?:px|rem|em|%)?\b/g, ''))

/** 字面色的**出现次数**(一条 gradient 声明里三个 stop 算 3)。
 *  和「声明数」是两个口径:§2 那个 303 是出现次数,这里两个都报,免得对不上账时以为谁数错了。 */
const colorOccurrences = (v) =>
  (v.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length +
  (v.match(/\b(?:rgba?|hsla?)\s*\(/g) || []).length

export const RULES = [
  {
    key: 'color',
    title: '字面色(使用处)',
    axis: '整个调色板',
    hit: (d) => hasColorLiteral(d.value),
    note: '每一处都是 skin 换了它不动的地方。§2 数过 303,这里按使用处重数'
  },
  {
    // ⚠️ 必须排掉 var(--r-sm, 6px) 这种**带兜底的 var**(是好写法,不是漏)
    //    和 calc(var(--r-md) - 2px) 这种派生(锚点一换自动跟)。
    //    第一版没排,把它们算成了漏点。
    key: 'radius',
    title: '字面 border-radius(px)',
    axis: '--r-xs…--r-pill',
    hit: (d) =>
      /^border(-[a-z]+)*-radius$|^border-radius$/.test(d.prop) &&
      !/var\(|calc\(/.test(d.value) &&
      /(?<![\w-])\d*\.?\d+(?:px|rem|em)/.test(d.value.replace(/\b0(?:px|rem|em)?\b/g, '')),
    note: '点阵风要 0 圆角,这些不跟'
  },
  {
    key: 'radiuspct',
    title: '  其中百分比圆角(50% 等)',
    axis: '设计决定,非机械',
    hit: (d) =>
      /^border(-[a-z]+)*-radius$|^border-radius$/.test(d.prop) && !/var\(|calc\(/.test(d.value) && /%/.test(d.value),
    note: '画圆(头像/圆点)。点阵风要不要把圆压成方是**设计决定**,不能机械替换'
  },
  {
    // 真正的 elevation 漏点 = **有模糊半径且颜色写死**。
    // ⚠️ 第一版把「0 blur 的 box-shadow」也算进来了,那是错的 —— 那些是用 shadow
    //    画边框/焦点环/左侧强调条,不是阴影,归到下面的描边宽度那一类。
    key: 'shadow',
    title: '字面阴影(有模糊+写死色)',
    axis: '--elev-1/2/3',
    hit: (d) =>
      /shadow$/.test(d.prop) &&
      !/var\(--elev|var\(--brand-mark-shadow/.test(d.value) &&
      [...d.value.matchAll(/(?:inset\s+)?-?[\d.]+px\s+-?[\d.]+px\s+(-?[\d.]+)px/g)].some((m) => +m[1] > 0) &&
      hasColorLiteral(d.value),
    note: '实测为 0 —— 阴影层早就全走 --elev-* 了,这一类**不是**漏点'
  },
  {
    key: 'borderw',
    title: '字面描边宽度',
    axis: '--bw(新增)',
    hit: (d) =>
      (/^border(-(top|right|bottom|left))?(-width)?$|^outline(-width)?$/.test(d.prop) &&
        hasLenLiteral(d.value) &&
        !/var\(--bw/.test(d.value)) ||
      // 用 box-shadow 画的边/环/强调条(0 blur):几何是字面 px,和 border 是同一类问题
      (/^box-shadow$/.test(d.prop) &&
        !/var\(--elev|var\(--brand-mark-shadow/.test(d.value) &&
        /[\d.]+px/.test(d.value) &&
        ![...d.value.matchAll(/(?:inset\s+)?-?[\d.]+px\s+-?[\d.]+px\s+(-?[\d.]+)px/g)].some((m) => +m[1] > 0)),
    note: '⚠️ 方案里没数过。点阵风是 2px 实边,这些卡在 1px —— 含 69 处用 box-shadow 画的环/条'
  },
  {
    key: 'blur',
    title: '字面 blur()',
    axis: '--butler-blur',
    hit: (d) => /^(-webkit-)?(backdrop-)?filter$/.test(d.prop) && /blur\s*\(\s*[\d.]+/.test(d.value),
    note: '⚠️ 方案里只数了助理抽屉那一处。点阵风必须能把毛玻璃关到 0'
  },
  {
    key: 'tracking',
    title: '字面 letter-spacing',
    axis: '--tracking(新增)',
    hit: (d) => d.prop === 'letter-spacing' && hasLenLiteral(d.value) && !/var\(--tracking/.test(d.value),
    note: '⚠️ 方案里没数过。点阵字体和宋体的字距诉求完全不同'
  },
  {
    key: 'fontsize',
    title: '字面 font-size',
    axis: '--fs-*',
    hit: (d) => d.prop === 'font-size' && hasLenLiteral(d.value) && !/var\(--fs-/.test(d.value),
    note: '§14 数过 129(70 处半像素 + 59 处整数)'
  },
  {
    key: 'fontfamily',
    title: '字面 font-family',
    axis: '--font-ui/display/mono',
    hit: (d) => d.prop === 'font-family' && !/var\(--font/.test(d.value),
    note: '§2 数过 100'
  },
  {
    key: 'motion',
    title: '字面动画时长',
    axis: 'motion 轴',
    hit: (d) => /^(transition|animation)(-duration)?$/.test(d.prop) && /[\d.]+m?s\b/.test(d.value),
    note: '和 skin 关系较弱(motion 是独立的轴),列出来只为知道规模'
  }
]

const results = RULES.map((r) => {
  const hits = uses.filter(r.hit)
  const bySel = {}
  for (const h of hits) bySel[h.sel] = (bySel[h.sel] || 0) + 1
  const top = Object.entries(bySel).sort((a, b) => b[1] - a[1]).slice(0, 4)
  // 字面色额外报「出现次数」,和 §2 的 303 对账用
  const occ = r.key === 'color' ? hits.reduce((n, h) => n + colorOccurrences(h.value), 0) : null
  return { ...r, count: hits.length, occ, top }
})

// ── 分流分析:一个字面值如果**恰好等于某个已有 token 的值**,它就是「忘了写 var()」,
//    机械可收、逐像素零差异可验;否则它是一个**需要判断指向谁**的决定,只能进 §11 那个循环。
//    这条区分是「该不该在阶段 0 一次性统一」的唯一硬判据。
const norm = (v) => {
  let s = v.trim().toLowerCase().replace(/\s+/g, ' ')
  const m = s.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/)
  if (m) s = `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`
  return s
}
// 值 → 定义它的 token 名(只收字面值 token,含 var()/color-mix 的跳过 —— 那些是派生档)
const valueToToken = new Map()
for (const d of tokenDefs) {
  if (/var\(|color-mix\(/.test(d.value)) continue
  const k = norm(d.value)
  if (!valueToToken.has(k)) valueToToken.set(k, d.prop)
}

function triage(hits, extract) {
  let mech = 0
  let judge = 0
  const unmatched = new Map()
  for (const h of hits) {
    for (const lit of extract(h.value)) {
      const k = norm(lit)
      if (valueToToken.has(k)) mech++
      else {
        judge++
        unmatched.set(k, (unmatched.get(k) || 0) + 1)
      }
    }
  }
  const top = [...unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  return { mech, judge, distinct: unmatched.size, top }
}

const EXTRACT = {
  color: (v) => (v.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\s*\([^)]*\)/g) || []),
  radius: (v) => [v],
  shadow: (v) => [v],
  tracking: (v) => [v],
  fontsize: (v) => [v]
}

// ── 给 styles.lint.test.ts 的棘轮测试用(§11 阶段 0 的 0.8)───────────────────
// 导出而不是让测试再拿正则数一遍:分类逻辑只有一份,测试和这个 CLI 共用,不会各自
// 维护一份、慢慢长歪。CLI 输出(下面 `--json` 等分支)照旧,只是从「唯一出口」
// 变成「其中一种消费方式」。
export const leakTotals = Object.fromEntries(results.map((r) => [r.key, r.count]))
export const leakTokenDefs = tokenDefs.length
export const leakUses = uses.length

// process.argv[1] 是「谁把我当程序跑」——vitest import 这个文件时它是 vitest 自己的入口,
// 不是这份脚本,下面这坨 console.log + process.exit 不会跟着跑起来(否则整个测试进程被
// 一句 process.exit(0) 干掉,而且是那种「测试文件一多就随机死给你看」的诡异死法)。
const isCli = process.argv[1] && process.argv[1].endsWith('skin-leak-audit.mjs')
if (isCli) {
  if (process.argv.includes('--triage')) {
    console.log('\n分流:字面值能不能对上一个已有 token 的值?\n')
    console.log('  对得上 = 忘了写 var(),机械可收,逐像素零差异可验 ⇒ 该进阶段 0')
    console.log('  对不上 = 要判断它该指向谁(或该不该跟主题)⇒ 只能进 §11 循环\n')
    for (const r of RULES) {
      const ex = EXTRACT[r.key]
      if (!ex) continue
      const t = triage(uses.filter(r.hit), ex)
      const tot = t.mech + t.judge
      const pct = tot ? Math.round((t.mech / tot) * 100) : 0
      console.log(`  ${r.title.padEnd(24)} 机械 ${String(t.mech).padStart(4)} / ${String(tot).padEnd(4)} (${pct}%)   要判断 ${t.judge},去重后 ${t.distinct} 个不同的值`)
      if (t.top.length) console.log(`      对不上的里最常见:${t.top.map(([v, n]) => `${v} ×${n}`).join('  ')}`)
    }
    console.log('')
  } else if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ tokenDefs: leakTokenDefs, uses: leakUses, totals: leakTotals }, null, 2))
  } else {
    console.log(`\nstyles.css —— 声明总数 ${decls.length}(token 定义 ${tokenDefs.length} / 使用处 ${uses.length})\n`)
    console.log('  判据:属性名以 -- 开头 = token 定义(字面值合法);其余 = 使用处(字面值即泄漏)\n')
    for (const r of results) {
      const flag = r.note.startsWith('⚠️') ? '⚠️ ' : '   '
      const occStr = r.occ != null ? `(出现 ${r.occ} 次)` : ''
      console.log(`${flag}${r.title.padEnd(24)} ${String(r.count).padStart(4)} 条声明 ${occStr}  → 该走 ${r.axis}`)
      console.log(`     ${r.note}`)
      if (r.top.length) {
        console.log(`     最集中:${r.top.map(([s, n]) => `${s} (${n})`).join('  ')}`)
      }
      console.log('')
    }
    console.log('  ⚠️ = 设计文档 里还没记过这一类,是这次审计新发现的\n')
  }
}
