#!/usr/bin/env node
/**
 * 秘书抽屉 · 新皮就绪度 —— 回答「再加一套新皮,抽屉还会不会踩 2026-09-04 那个坑」。
 *
 * 起因:待办领域卡 `.butler__taskcard` 的底写着 `var(--panel-alt, var(--hover))`。
 * `--panel-alt` 在 `:root` 是全局定义的(浅 #fafbfc / 深 #232631),fallback 是死代码,
 * 深色主题下拿到 #232631 压着抽屉写死的近黑墨水,实测 1.20:1。查完发现同类病一共 14 处,
 * 全部在 `styles.css` 抽屉那几张登记表里补掉了(见那一轮的 diff)。
 *
 * 这支要回答的不是"这 14 处修完没有",是**这类错误的机制会不会在下一套皮/下一次改动时
 * 复发**。抽屉是全仓唯一一块**极性由 skin 定、不吃全局主题色**的区域(Selena:浅玻璃深墨,
 * 深色主题下换成深玻璃浅墨;点阵皮:深绿屏 + 浅墨,浅屏那档又翻回来)。所以抽屉里每个颜色使用处只有
 * 两种是安全的:
 *   ① 读 `--butler-*` 或抽屉本地重定义过的 token —— 新皮覆盖它就跟着变;
 *   ② 读两个应用主题同值的单态全局 token —— 不翻。
 * 不安全的只有一种:
 *   ★ 读 `:root` 的**两态** token(--muted/--accent/--err/--panel-alt…)。它跟着**应用
 *     明暗主题**翻,而抽屉的极性跟着**皮**走 —— 两个自变量无关,所以必有一档反掉。
 *     2026-09-04 那 14 处的病根全是这一条。
 *
 * ⚠️ 必须看**胜出**的那条声明,不是基规则。这一轮的修法是「基规则不动 + 加一条
 *    `.butler-drawer` 覆盖」——基规则继续读 `--muted` 是**对的**(hub 弹窗 `.settings.butler`
 *    里那一份跟应用主题走)。数基规则会得出一个假的大数字。
 *
 * class 组合从 settings.tsx 的两段 JSX 里按**同一个元素上真实会同时出现的 class 集合**
 * 抓(见 `comboOf`),不是把出现过的 token 拍扁进一个全局池子 —— 拍扁会把"同一个元素上
 * 还有另一个类,那个类才是真正赢层叠的那个"这种情况判成假阳性(`.markdown-body` 那次)。
 *
 * 已知盲区(按代价排序,都在下面对应位置有 ⚠️ 注释):
 *   · `createPortal` 出 `.butler-drawer` 子树的内容(目前只有 `.picker__*` 那一处)—— 已排除
 *   · 抽屉根节点自己的 `className={cardClass}`(变量拼接,非模板字面量)—— 放弃解析,
 *     不影响结论:它的颜色不读任何两态 token(自己起一套 `--butler-*`)
 *   · 三元表达式之外的动态 class(`${x}` 不是三元)—— 贡献的 token 被丢弃,只影响"该元素
 *     还有没有别的类"的判断,不会漏判"两态 token 被读到"这件事本身
 *
 * 跑法: node e2e/butler-skin-readiness.mjs [--list]
 * 棘轮: styles.lint.test.ts 吃这支的 `readinessBad`,基线见 e2e/butler-skin-readiness-baseline.json
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import postcss from 'postcss'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CSS = readFileSync(join(ROOT, 'src/renderer/src/styles.css'), 'utf8')
// 2026-09-05(P2-2):ButlerHub 连同它专属的会话渲染器/领域卡整簇一起从 settings.tsx 搬进了
// butler-hub.tsx,这支跟着改了读取的文件。NotificationCenter 也搬出去了(notification-center.tsx,
// 独立文件),不再和抽屉本体同文件 —— 原来那道"从 3236 起排除 NotificationCenter"的手动切口
// 因此也一起退役了:整份 butler-hub.tsx 现在就是纯粹的抽屉内容,不必再挑行号。
const TSX = readFileSync(join(ROOT, 'src/renderer/src/butler-hub.tsx'), 'utf8').split('\n')

// ── 抽屉 DOM 的取样范围 ───────────────────────────────────────────────────────
// 整份 butler-hub.tsx(会话渲染器 + 抽屉本体,头部/看板各节/composer/deck 全在这一份里)。
// ⚠️ 这个范围随 butler-hub.tsx 改动会漂,漂了的表现是"该测的元素没测到"而不是报错 ——
//    往这份文件里挪东西进/出时留意它是否还是"纯抽屉内容,没有别的弹窗混进来"。
const RANGES = [[1, TSX.length]]

/**
 * `<AnchoredPopover>…</AnchoredPopover>`(ui-shared.tsx)把内容 `createPortal` 到
 * `document.body`,渲染出来的 DOM **不在** `.butler-drawer` 子树里 —— 它跟着应用主题走
 * 是对的,不是这支要抓的坑。range [300,1500] 里唯一一处用它的是设置项选择器(`.picker__*`),
 * 打开的菜单/搜索框/选项列表全在传给它的 children 里,连同 `className="picker__menu …"`
 * 那个 prop 本身(它是 AnchoredPopover **自己**的根,同样被 portal 出去)。
 * ⚠️ 只有触发它的那颗按钮(`.picker__btn` / `-name` / `.picker__caret`)留在原地 —— 这三个
 *    仍然算抽屉 DOM,不在排除之列。 */
function stripPortals(lines) {
  const out = []
  let depth = 0
  for (const line of lines) {
    if (depth === 0 && /<AnchoredPopover\b/.test(line)) {
      depth += (line.match(/<AnchoredPopover\b/g) || []).length
      continue
    }
    if (depth > 0) {
      depth += (line.match(/<AnchoredPopover\b/g) || []).length
      depth -= (line.match(/<\/AnchoredPopover>/g) || []).length
      continue
    }
    out.push(line)
  }
  return out
}

/**
 * 从一个 `className="..."` / `className={\`...\`}` 里枚举「真实会同时出现在同一个元素上」
 * 的 class 组合(combo)。处理三种形状:静态字面串、单个三元 `${c ? 'a' : 'b'}`(允许模板
 * 里出现多个,笛卡尔积展开)、非三元的动态插值 `${item.kind}`(值推不出来,整段丢弃 ——
 * 丢弃而不是当字面 token 提取,是为了不让 `item`/`kind` 这类和表达式无关的词混进 combo,
 * 万一哪天真有条选择器叫 `.item` 就会被这坨噪声误判命中)。这三种覆盖本文件全部用例。
 */
function comboOf(raw) {
  const parts = [] // 每项要么 {lit: string[]},要么 {choices: string[][]}(三元的两个分支)
  let rest = raw
  while (rest.length) {
    const m = rest.match(/\$\{([^}]*)\?\s*'([^']*)'\s*:\s*'([^']*)'\}/)
    if (!m) {
      // 没有(更多)三元了。先挖掉剩余部分里所有 `${...}` 动态插值(非三元,值推不出来),
      // 剩下才是纯字面 token。
      parts.push({ lit: rest.replace(/\$\{[^}]*\}/g, ' ').match(/[\w-]+/g) ?? [] })
      break
    }
    parts.push({ lit: rest.slice(0, m.index).replace(/\$\{[^}]*\}/g, ' ').match(/[\w-]+/g) ?? [] })
    parts.push({ choices: [m[2].match(/[\w-]+/g) ?? [], m[3].match(/[\w-]+/g) ?? []] })
    rest = rest.slice(m.index + m[0].length)
  }
  let combos = [[]]
  for (const p of parts) {
    combos = p.lit
      ? combos.map((c) => [...c, ...p.lit])
      : combos.flatMap((c) => p.choices.map((ch) => [...c, ...ch]))
  }
  return combos.map((c) => new Set(c))
}

const COMBOS = []
for (const [a, b] of RANGES) {
  for (const line of stripPortals(TSX.slice(a - 1, b))) {
    for (const m of line.matchAll(/\bclassName=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
      COMBOS.push(...comboOf(m[1] ?? m[2] ?? ''))
    }
  }
}
const CLASSES = new Set(COMBOS.flatMap((c) => [...c]))

const root = postcss.parse(CSS)

// ── :root 的两态 token / 抽屉本地重定义的 token ───────────────────────────────
const light = new Map(), dark = new Map()
root.walkRules((r) => {
  const isLight = r.selectors.includes(':root')
  const isDark = r.selectors.some((s) => s === ":root[data-theme='dark']" || s === ":root:not([data-theme='light'])")
  if (!isLight && !isDark) return
  for (const d of r.nodes || []) if (d.type === 'decl' && d.prop.startsWith('--')) (isDark ? dark : light).set(d.prop, d.value.trim())
})
const TWO_STATE = new Set([...dark.keys()].filter((k) => light.has(k) && light.get(k) !== dark.get(k)))
const DRAWER_LOCAL = new Set()
root.walkRules((r) => {
  if (!r.selectors.includes('.butler-drawer')) return
  for (const d of r.nodes || []) if (d.type === 'decl' && d.prop.startsWith('--')) DRAWER_LOCAL.add(d.prop)
})

// ── 层叠裁决 ───────────────────────────────────────────────────────────────────
const spec = (sel) => {
  const s = sel.replace(/::[\w-]+/g, '')
  return (s.match(/#[\w-]+/g) || []).length * 100 + (s.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) || []).length
}
const rules = []
let order = 0
root.walkRules((r) => { order += 1; const o = order; for (const sel of r.selectors) rules.push({ sel, o, node: r }) })

/**
 * el = {combo, anc}。`combo` 是**同一个元素**真实会同时带着的那一组 class(见上面
 * `comboOf`);`anc` 是抽屉里出现过的祖先 class 名并集(本仓抽屉里的后代选择器不存在
 * 顺序歧义 —— 各条后代规则的祖先段互不重叠)。
 *
 * ⚠️ 两条**必须**的保守剪枝,少一条这支就失真:
 *   ① 主语 compound 里**每一个** class 都必须在 `combo` 里 —— 一个都不能在 combo 外,
 *      否则是"选择器多要求了一个这个元素身上不存在的 class",不该算命中。
 *   ② 组合符(> + ~)、伪元素、结构性伪类(:nth-child…)、交互态(:hover…)一律放弃匹配 ——
 *      这几种的命中范围由 DOM 结构/用户交互决定,静态分析推不出来。
 */
function matches(sel, el) {
  if (/[>+~]|::/.test(sel)) return false
  const parts = sel.trim().split(/\s+/)
  for (const a of parts.slice(0, -1)) for (const c of a.match(/\.[\w-]+/g) || []) if (!el.anc.has(c.slice(1))) return false
  const last = parts[parts.length - 1]
  const cls = last.match(/\.[\w-]+/g) || []
  if (!cls.length) return false                                    // ①(元素/伪类选择器,放弃)
  for (const c of cls) if (!el.combo.has(c.slice(1))) return false  // ①
  if (/:(?!not\()[\w-]+/.test(last)) return false                  // ②
  return true
}
function win(el, prop) {
  let best = null
  for (const { sel, o, node } of rules) {
    if (!matches(sel, el)) continue
    for (const d of node.nodes || []) {
      if (d.type !== 'decl' || d.prop !== prop) continue
      const sp = spec(sel)
      if (!best || sp > best.sp || (sp === best.sp && o >= best.o)) best = { sp, o, sel, val: d.value, line: d.source.start.line }
    }
  }
  return best
}

// ── 逐个 combo(=一个真实元素的完整 class 集合)× 四个属性,看胜出值里有没有两态 token ──
const ANC = new Set(['butler-drawer', 'butler-drawer__chat', 'butler__chat', ...CLASSES])
const bad = []
const okCount = { n: 0 }
const seenBad = new Set()
for (const combo of COMBOS) {
  // background 与 background-color 合成一档比:简写和长写在层叠里是同一个位置,分开数会
  // 把「简写赢了、长写还留着旧值」误报成两处。取两者里胜出者更晚/更重的那一条。
  for (const prop of ['color', 'background', 'border', 'border-color']) {
    let w = win({ combo, anc: ANC }, prop)
    if (prop === 'background') {
      const wc = win({ combo, anc: ANC }, 'background-color')
      if (wc && (!w || wc.sp > w.sp || (wc.sp === w.sp && wc.o >= w.o))) w = wc
    }
    if (!w) continue
    const vars = [...w.val.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1])
    const flip = vars.filter((n) => TWO_STATE.has(n) && !DRAWER_LOCAL.has(n) && !n.startsWith('--butler'))
    // 同一条胜出规则会被多个 combo 命中(比如「有 is-running」和「没有」两个 combo 都会
    // 撞到没被 is-running 覆盖的那条基规则)—— 按「胜出规则的行号 + 属性」去重,报一次就够。
    // 棘轮用的 key 取「胜出选择器 + 属性」而不是行号 —— 行号会随文件改动漂,选择器文本
    // (`.foo` 或分组选择器里排在最前的那一条,层叠不看逗号后面那几个)更稳。
    const key = `${w.sel}::${prop}`
    if (flip.length) {
      if (!seenBad.has(key)) { seenBad.add(key); bad.push({ combo: [...combo].join('.'), prop, key, ...w, flip }) }
    } else {
      okCount.n += 1
    }
  }
}
bad.sort((a, b) => a.key.localeCompare(b.key))

// ── 给 styles.lint.test.ts 的棘轮测试用(和 skin-leak-audit.mjs 同一个套路:
//    分类逻辑只有一份,CLI 输出是其中一种消费方式,不是唯一出口)──────────────
export const readinessBad = bad
export const readinessTotal = { bad: bad.length, ok: okCount.n }

const isCli = process.argv[1] && process.argv[1].endsWith('butler-skin-readiness.mjs')
if (isCli) {
  const LIST = process.argv.includes('--list')
  const C = { d: (s) => `\x1b[2m${s}\x1b[0m`, b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m` }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ items: bad.map((f) => f.key) }, null, 2))
  } else {
    console.log(C.b('\n助理抽屉 · 新皮就绪度(按真层叠算胜出声明)'))
    console.log(C.d(`  抽屉 DOM class 组合 ${COMBOS.length} 个(含 ${CLASSES.size} 个不同类名)· :root 两态 token ${TWO_STATE.size} 个 · 抽屉本地重定义 ${DRAWER_LOCAL.size} 个`))
    console.log(C.g(`\n安全  ${okCount.n} 处`) + C.d('(胜出值只读 --butler-* / 抽屉本地 token / 单态全局 token)'))
    console.log((bad.length ? C.r : C.g)(`极性会反  ${bad.length} 处`))
    for (const f of bad) {
      console.log(`  ${C.b('.' + f.combo)} ${f.prop}: ${f.val.slice(0, 56)}  ${C.r('← ' + f.flip.join(' '))}`)
      if (LIST) console.log(C.d(`      胜出规则 styles.css:${f.line}  「${f.sel}」 spec=${f.sp}`))
    }
    if (!LIST && bad.length) console.log(C.d('  (加 --list 看每一处胜出规则的行号;加 --json 拿棘轮基线格式)'))
  }
}
