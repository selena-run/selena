// 插件皮的加载闸 G1–G6:原来只在本仓库单测里执行的判据,搬到**加载时**对每份插件 CSS 执行。
// 方案见 设计文档 §5.4。G7(清单字段白名单)在 shared/skin-plugin.ts,
// G7 的「id 不撞」在 ./catalog.ts(要看见别的插件才判得了)。
//
// 不合格 = **整套皮不加载**,设置页那一行写明第几行、违反哪一条。判的是「会不会弄坏别处」,
// 不是「好不好看」:对比度、泄漏棘轮、秘书抽屉就绪度只进作者工具,不拦在这里。

import postcss, { type AtRule, type ChildNode, type Container, type Rule } from 'postcss'
import { blankCssComments, resolveSkinBg } from '../../shared/skin-css-bg'
import { SKIN_CSS_MAX_BYTES, type PluginSkinDecl, type SkinGateProblem } from '../../shared/skin-plugin'

/** 一套皮最多报这么多条:一份写坏的 CSS 可能每条规则都违反 G1,列几千行没人看。 */
export const MAX_PROBLEMS = 20

/** G3:允许的 at-rule。`@import` 不许(CSP 本来就拦外链,这里提前报错,免得作者以为是 bug)。 */
const ALLOWED_AT_RULES = new Set(['media', 'supports', 'keyframes', '-webkit-keyframes', 'font-face', 'property'])

export interface GateInput {
  decl: PluginSkinDecl
  /** CSS 原文。 */
  css: string
  /** 字节数(G6)。读文件的一方已经知道,省得再编码一遍。 */
  bytes: number
  /** ③④ 两级的 `--bg`(styles.css 的 `:root` / `:root[data-theme='dark']`),= selena 的 bootBg。 */
  baseBg: { light: string; dark: string }
}

export function checkSkinCss({ decl, css, bytes, baseBg }: GateInput): SkinGateProblem[] {
  const id = decl.id
  const out: SkinGateProblem[] = []
  const push = (p: SkinGateProblem): void => {
    if (out.length < MAX_PROBLEMS) out.push(p)
  }

  // G6 在解析之前:一份 400MB 的文件不该先被 postcss 吃一遍。
  if (bytes > SKIN_CSS_MAX_BYTES) {
    return [{ gate: 'G6', message: `CSS 有 ${(bytes / 1024 / 1024).toFixed(1)}MB,超过单份 ${SKIN_CSS_MAX_BYTES / 1024 / 1024}MB 的上限` }]
  }

  let root: postcss.Root
  try {
    root = postcss.parse(css)
  } catch (e) {
    const err = e as { line?: number; reason?: string; message: string }
    return [{ gate: 'G3', message: `CSS 解析不了:${err.reason ?? err.message}`, ...(err.line ? { line: err.line } : {}) }]
  }

  const prefix = `${id}-`
  const skinAttr = `[data-skin='${id}']`
  const lineOf = (n: ChildNode): number | undefined => n.source?.start?.line

  root.walk((n) => {
    if (n.type === 'atrule') {
      const a = n as AtRule
      const name = a.name.toLowerCase()
      if (!ALLOWED_AT_RULES.has(name)) {
        push({ gate: 'G3', message: `不允许 @${a.name}(只许 @media / @supports / @keyframes / @font-face / @property)`, line: lineOf(a) })
        return
      }
      // G2:自己定义的全局名带 `<id>-` 前缀,防两套皮互相覆盖。不做自动改名(作者在 DevTools 里会对不上)。
      if (name === 'keyframes' || name === '-webkit-keyframes') {
        const kf = a.params.trim().replace(/^["']|["']$/g, '')
        if (!kf.startsWith(prefix)) push({ gate: 'G2', message: `@keyframes ${kf} 要以 "${prefix}" 开头`, line: lineOf(a) })
      } else if (name === 'property') {
        const prop = a.params.trim()
        if (!prop.startsWith(`--${prefix}`)) push({ gate: 'G2', message: `@property ${prop} 要以 "--${prefix}" 开头`, line: lineOf(a) })
      } else if (name === 'font-face') {
        a.walkDecls(/^font-family$/i, (d) => {
          const fam = d.value.trim().replace(/^["']|["']$/g, '')
          if (!fam.startsWith(prefix)) push({ gate: 'G2', message: `@font-face 的 font-family "${fam}" 要以 "${prefix}" 开头`, line: lineOf(d) })
        })
      }
      return
    }
    if (n.type === 'decl') {
      // G3:url() 只许 data:。字体、图形都打成 data URI;外链 CSP 会拦,这里提前说清楚。
      for (const u of urlsIn(n.value)) {
        if (!/^data:/i.test(u)) push({ gate: 'G3', message: `url() 只许 data:(现在是 ${JSON.stringify(u.length > 60 ? u.slice(0, 60) + '…' : u)})`, line: lineOf(n) })
      }
      return
    }
    if (n.type === 'rule') {
      const r = n as Rule
      if (insideKeyframes(r)) return
      // G1:每个选择器的第一个复合选择器以 `:root` 开头,且含 `[data-skin='<id>']`。
      for (const sel of r.selectors) {
        const first = firstCompound(sel.trim())
        if (!first.startsWith(':root') || !first.includes(skinAttr)) {
          push({ gate: 'G1', message: `选择器 ${JSON.stringify(sel.trim())} 要以 :root${skinAttr} 开头(写在第一段里,单引号)`, line: lineOf(r) })
        }
      }
    }
  })

  // G4:bootBg 两档等于 CSS 里按四级层叠解出的 --bg(和 styles.lint.test.ts 同一份判据)。
  const flat = blankCssComments(css)
  for (const dark of [false, true]) {
    const k = dark ? 'dark' : 'light'
    // 只有一态的皮,另一态的 bootBg 写同值(清单的形状要求);按它支持的那一态解。
    const solveDark = decl.modes.length === 1 ? decl.modes[0] === 'dark' : dark
    const want = resolveSkinBg(flat, id, solveDark, (d) => (d ? baseBg.dark : baseBg.light))
    if (want && want.toLowerCase() !== decl.bootBg[k].toLowerCase()) {
      push({
        gate: 'G4',
        message: `bootBg.${k} 是 ${decl.bootBg[k]},CSS 里${solveDark ? '暗' : '明'}态的 --bg 是 ${want}(两处要一致,不然冷启动会闪一下错色)`
      })
    }
  }

  // G5:写了 `@media (prefers-color-scheme: dark)` 的暗色块,就要和 `[data-theme='dark']` 那块逐字一致。
  if (decl.modes.includes('dark')) for (const p of darkPairProblems(root, id)) push(p)

  return out
}

/** 值里所有 `url(…)` 的参数(去引号)。 */
function urlsIn(value: string): string[] {
  const out: string[] = []
  const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi
  for (let m = re.exec(value); m; m = re.exec(value)) out.push((m[1] ?? m[2] ?? m[3] ?? '').trim())
  return out
}

function insideKeyframes(n: ChildNode): boolean {
  for (let p: Container | undefined = n.parent as Container | undefined; p && p.type !== 'root'; p = p.parent as Container | undefined) {
    if (p.type === 'atrule' && /keyframes$/i.test((p as AtRule).name)) return true
  }
  return false
}

/** 选择器的第一个复合选择器:到第一个顶层组合符(空白 / > / + / ~)为止。方括号、圆括号里的不算。 */
export function firstCompound(sel: string): string {
  let depth = 0
  let quote = ''
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = ''
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '[' || c === '(') depth++
    else if (c === ']' || c === ')') depth--
    else if (depth === 0 && (c === ' ' || c === '>' || c === '+' || c === '~' || c === '\n' || c === '\t')) return sel.slice(0, i)
  }
  return sel
}

const norm = (r: Rule): string =>
  r.nodes
    .filter((x) => x.type === 'decl')
    .map((d) => `${(d as postcss.Declaration).prop}:${(d as postcss.Declaration).value.replace(/\s+/g, ' ').trim()}${(d as postcss.Declaration).important ? '!important' : ''}`)
    .join(';')

function darkPairProblems(root: postcss.Root, id: string): SkinGateProblem[] {
  const forced = new Map<string, Rule>()
  root.each((n) => {
    if (n.type === 'rule' && n.selector.includes("[data-theme='dark']")) forced.set(n.selector.replace("[data-theme='dark']", '<D>'), n)
  })
  const out: SkinGateProblem[] = []
  root.walkAtRules(/^media$/i, (a) => {
    if (!/prefers-color-scheme\s*:\s*dark/i.test(a.params)) return
    a.each((n) => {
      if (n.type !== 'rule') return
      if (!n.selector.includes(":not([data-theme='light'])")) return
      const key = n.selector.replace(":not([data-theme='light'])", '<D>')
      const twin = forced.get(key)
      const line = n.source?.start?.line
      if (!twin) {
        out.push({ gate: 'G5', message: `媒体查询里的 ${n.selector} 没有对应的 [data-theme='dark'] 块(${id} 的两种暗色走法要是同一套值)`, ...(line ? { line } : {}) })
      } else if (norm(twin) !== norm(n)) {
        out.push({ gate: 'G5', message: `${n.selector} 和 ${twin.selector} 两块暗色声明不一致(要逐字相同)`, ...(line ? { line } : {}) })
      }
    })
  })
  return out
}
