// 「这套皮有没有自己的代码配色」—— Monaco 主题和 md/聊天代码块高亮共用的**同一个**判定。
//
// 为什么从 monaco-theme.ts 拆出来:那个文件顶上 `import monaco`(几 MB 的 chunk),而
// md 预览/聊天的代码高亮只需要知道「整套 `--code-*` 在不在」,不能为这一句把 Monaco 拖进首屏。
//
// 为什么两边必须是同一个判定:Monaco 是「全有或全无」(monaco-theme.ts 取舍 ①)—— 20 个里
// 少一个就整套退回 vs/vs-dark。代码块高亮如果另写一套「逐个 token 回落」,同一个皮下编辑器
// 是 VS 配色、md 预览里是半套皮色半套 VS 色,正是那条取舍要防的「两套色相语言硬撞」。
import { tokenColorOrNull } from './read-token'

/** `rgb(a, b, c)` / `rgba(a, b, c, d)` → `#rrggbb` / `#rrggbbaa`。理由见 monaco-theme.ts 的调用处。 */
export function toHex(css: string): string | null {
  const m = css.match(/^rgba?\(([^)]+)\)$/)
  if (!m) return /^#[0-9a-f]{6,8}$/i.test(css) ? css.toLowerCase() : null
  const p = m[1].split(/[,\s/]+/).filter(Boolean)
  if (p.length < 3) return null
  const two = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  const rgb = '#' + p.slice(0, 3).map((v) => two(parseFloat(v))).join('')
  if (p.length < 4) return rgb
  const a = parseFloat(p[3])
  if (!(a >= 0 && a < 1)) return rgb
  return rgb + two(a * 255)
}

export const CODE_TOKENS = [
  'bg',
  'fg',
  'cursor',
  'line-hl',
  'selection',
  'gutter',
  'gutter-active',
  'comment',
  'keyword',
  'string',
  'number',
  'type',
  'func',
  'punct',
  'regexp',
  'invalid',
  'diff-add-line',
  'diff-add-text',
  'diff-del-line',
  'diff-del-text'
] as const

export type CodePalette = Record<(typeof CODE_TOKENS)[number], string>

/** 读整套 `--code-*`。**少一个就返回 null**(monaco-theme.ts 取舍 ①)。
 *
 * ⚠️ 判"没定义"必须走 `tokenColorOrNull`(它把哨兵放在 `var()` 的 fallback 位上)。
 *   **不能**读完再看值像不像哨兵 —— 第一版就是那么写的,而 CSS 的规矩是:`var(--没定义的)`
 *   让整条声明在计算值时刻无效,`color` 这种继承属性于是退成 `inherit`,读回来是
 *   **祖先链上那个完全合法的字色**。实测 Selena 下 20 个 `--code-*` 全"读到"了同一个
 *   #e6e8ec,闸门放行,Monaco 被 defineTheme 成一整片同色。见 read-token.ts 那条 ⚠️⚠️。 */
export function codePalette(): CodePalette | null {
  const out = {} as CodePalette
  for (const k of CODE_TOKENS) {
    const v = tokenColorOrNull(`--code-${k}`)
    if (!v) return null
    const h = toHex(v)
    if (!h) return null
    out[k] = h
  }
  return out
}

/** 当前生效的明暗 —— 和 ui-shared.tsx 的 isDarkTheme 同一口径(那边没导出,而且 ui-shared 很重)。 */
function effectiveDark(): boolean {
  const forced = document.documentElement.dataset.theme
  if (forced === 'dark') return true
  if (forced === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

export type CodePaletteMode = 'skin' | 'vs' | 'vs-dark'

/**
 * 把判定结论盖到 `<html data-code-palette>` 上,styles.css 的代码块高亮按它选色:
 *   · `skin`    —— 整套 `--code-*` 都在:高亮吃皮的色,代码块底色**不动**(用户 2026-12-12 定的 A 档)
 *   · `vs` / `vs-dark` —— 回落:高亮吃 Monaco 内置 vs/vs-dark 的色,代码块底也换成那张编辑器底(B 档)
 *
 * 为什么 JS 盖属性而不是纯 CSS:CSS 判不了「一整套变量全在」,只能逐个 `var(--x, 回落)`,
 * 那就是上面说的半套混色。明暗也一起盖进去,CSS 那边就不用再抄一遍 `prefers-color-scheme`
 * 的双选择器(styles.css 里 `theme='auto'` 是清掉 data-theme 交给媒体查询的)。
 */
export function syncCodePaletteAttr(): CodePaletteMode {
  const mode: CodePaletteMode = codePalette() ? 'skin' : effectiveDark() ? 'vs-dark' : 'vs'
  const root = document.documentElement
  if (root.dataset.codePalette !== mode) root.dataset.codePalette = mode
  return mode
}

let installed = false

/** 启动时调一次:立刻算一遍,之后跟着 `selena:themechange`(换皮/换明暗)和系统明暗切换重算。
 *
 * ⚠️ 监听 themechange 是对的时序:App.tsx / theme-attrs.ts 都是**先盖属性、再同步派发**事件,
 *   所以监听器里读到的已经是新皮新明暗。 */
export function installCodePaletteAttr(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  syncCodePaletteAttr()
  const run = (): void => void syncCodePaletteAttr()
  window.addEventListener('selena:themechange', run)
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', run)
}
