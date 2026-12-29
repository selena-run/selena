// 五个非 CSS 表面共用的 token 读取器 —— 设计文档 §8。
//
// ── 为什么不能用 `getPropertyValue('--x')` ────────────────────────────────────
// 自定义属性的**计算值就是那串 token 原文**;`light-dark()` / `color-mix()` 要到它被代入
// 某个真实颜色属性时才解析。实测(`e2e/lightdark-probe.mjs` 的 Q3):
//
//     getComputedStyle(root).getPropertyValue('--bg')
//     // 浅态 → "light-dark(#f5f6f8, #17181c)"
//     // 深态 → "light-dark(#f5f6f8, #17181c)"    ← 一模一样,没解析
//
// 直接把这串喂给 xterm 的 `theme.background`,得到的是一个 xterm 不认识的值 ——
// **它不报错**,而这一处的坏法在 `styles.css` `--term-bg` 那条注里已经写明:背景解析失败
// 会被 TUI 的 OSC 11 读成黑,**把整个 claude TUI 翻暗**。Monaco 那边同理:`defineTheme`
// 拿到非法色值时静默丢掉那一条,于是"主题生效了一半"。
//
// 今天这份 CSS 里还没有 `light-dark()`(§15 ⑧ 推迟了),所以 `getPropertyValue` **暂时**
// 能用 —— 浮层终端原来就是那么写的。但那是一条**不报错**的坏法,而且 §15 ⑧
// 落地那一刻就会兑现,所以现在就写对:成本是零,等那一轮再回来改是白跑一趟。
//
// ── 做法:读一个探针元素的**计算属性**,不读自定义属性 ────────────────────────
// `probe.style.color = 'var(--x)'` 之后,`getComputedStyle(probe).color` 是浏览器**真的
// 算完**的结果("rgb(23, 24, 28)")—— var()、light-dark()、color-mix() 全部展开。
//
// ⚠️ 探针必须挂在 `<body>` 下:
//   · 它要继承 `:root` 上的 `data-skin` / `data-theme` / `color-scheme`,挂在别处就读不到;
//   · 特别是别挂进某个局部改过 `color-scheme` 的容器,那会让 `light-dark()` 解析成另一半。
//
// ⚠️⚠️ **「读不到」不会返回空串,也不会返回 transparent —— 它会返回继承来的字色。**
//   这一条是 2026-09-03 被探针抓出来的,第一版就是错的:
//   `--code-bg` 在 Selena 下压根没定义,我以为 `probe.style.color = 'var(--code-bg)'` 之后
//   会读到 `rgba(0, 0, 0, 0)`,实测读到 **`rgb(230, 232, 236)`** —— 也就是 `--text`。
//
//   原因是 CSS 的规矩:`var()` 里的自定义属性没定义 ⇒ 这条声明在**计算值时刻无效**
//   (invalid at computed-value time)⇒ 对 `color` 这种**继承**属性,它退成 `inherit`,
//   于是拿到的是祖先链上那个完全合法的颜色。**不是空,不是透明,是一个看起来很正常的颜色。**
//
//   后果有多重:`monaco-theme.ts` 的「全有或全无」闸门靠"读到哨兵值就算没定义"判断,
//   而它永远读不到哨兵 —— 于是 Selena 下 20 个 `--code-*` 全都"读到"了同一个 #e6e8ec,
//   闸门放行,Monaco 被 defineTheme 成一整片同色。**探针不写这一条,这个 bug 就出厂了。**
//
//   正确的机制是把哨兵放进 **var() 自己的 fallback**:`var(--x, rgb(1, 2, 3))`。
//   token 没定义时 fallback 被代入 ⇒ 声明合法 ⇒ 计算值就是哨兵,读得到、认得出。
//   (顺带也就不再有"保留上一次计算值"那个隐患,因为声明永远合法。`style.color = ''`
//   那一步照旧留着:万一 fallback 本身写错成非法色值,清一下至少不会读到上一个 token。)

let probe: HTMLSpanElement | null = null

function getProbe(): HTMLSpanElement | null {
  if (typeof document === 'undefined') return null
  if (probe?.isConnected) return probe
  probe = document.createElement('span')
  // aria-hidden + 零尺寸:它只是一把尺子,不该被读屏念出来,也不该占布局。
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden;pointer-events:none'
  document.body.appendChild(probe)
  return probe
}

/**
 * 「这个 token 没定义」的哨兵。放在 `var()` 的 fallback 位上 —— 唯一可靠的判法,见文件头 ⚠️⚠️。
 *
 * ⚠️ 代价:一个**真的**等于 `rgb(1, 2, 3)` 的 token 会被判成没定义。所以哨兵取了一个不会
 *   出现在任何调色板里的近黑值(#010203)。别把它改成 `#000` 之类真的有人会用的颜色。
 */
const MISS = 'rgb(1, 2, 3)'

/**
 * 读一个颜色 token 的**真实解析值**;没定义 / 解析不出来 → `null`。
 *
 * 需要"没定义就整套不要"的调用方(ANSI 十六色、Monaco 那 20 个)用这个;
 * 需要兜底值的用 `tokenColor`。
 */
export function tokenColorOrNull(name: string): string | null {
  const el = getProbe()
  if (!el) return null
  el.style.color = ''
  el.style.color = `var(${name}, ${MISS})`
  const v = getComputedStyle(el).color
  if (!v || v === MISS) return null
  // token 真的就是 transparent 的话也不该喂给 xterm/Monaco —— 背景透明会被 TUI 的 OSC 11
  // 读成黑(见 --term-bg 那条注),Monaco 那边则是把编辑器底画穿。
  if (v === 'rgba(0, 0, 0, 0)' || v === 'transparent') return null
  return v
}

/**
 * 读一个颜色 token,拿不到就返回 `fallback`。
 *
 * @param name  token 名,带 `--`
 * @param fallback 读不到时返回什么。**调用方必须给** —— 见文件头那条 ⚠️⚠️:
 *   这里绝不能静默返回一个"看起来正常"的颜色。
 */
export function tokenColor(name: string, fallback: string): string {
  return tokenColorOrNull(name) ?? fallback
}

/**
 * 读一个**字体栈** token(`--font-mono` 等),拿不到就返回 `fallback`。
 *
 * ⚠️ 这个函数**故意**走 `getPropertyValue`,和文件头那条"不要用 getPropertyValue 读
 *    token"的告诫不冲突 —— 那条针对的是**颜色**:颜色 token 里有 `light-dark()` /
 *    `color-mix()`,自定义属性的计算值就是那串未解析的原文,喂给 xterm/Monaco 会静默坏掉,
 *    所以颜色必须走探针读**计算属性**。字体栈是一串纯字面量,没有任何待解析的函数,
 *    原文就是我们要的东西 —— 反过来,拿探针读 `getComputedStyle(probe).fontFamily`
 *    只会拿到浏览器**选中的那一个** family,整条回退链就丢了。
 *
 * ⚠️ 文件头那条"读不到会返回继承来的字色、不是空"的坑也不适用:那是探针路子的性质
 *    (声明 invalid ⇒ 继承属性退成 inherit)。直接读自定义属性,没定义就是**空串**,
 *    falsy,`||` 接得住。
 *
 * 存在的理由:xterm 两处 + Monaco 两处都要在 JS 里给 fontFamily,而它们**读不到 CSS**。
 * 2026-09-09 把 `--font-mono` 换成 Fira Code Retina 时,这四处原本各写一份字面量,
 * 一个都不会跟 —— 终端和编辑器留在 Menlo,旁边的代码块变 Fira,界面上两种代码字体。
 * 和当年 fg/cursor 写死导致"换皮终端不跟"是同一个病(见 term-theme.ts 文件头)。
 */
export function tokenFont(name: string, fallback: string): string {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  } catch {
    return fallback
  }
}

/** 代码/终端/编辑器共用的等宽栈 = styles.css 的 `--font-mono`。 */
export const MONO_FALLBACK = 'ui-monospace, SFMono-Regular, Menlo, monospace'
export function monoFont(): string {
  return tokenFont('--font-mono', MONO_FALLBACK)
}

/**
 * 一次读一批,省掉 N 次 `getComputedStyle`(它每次都会强制样式重算)。
 * key 是调用方自己的名字,value 是 `[tokenName, fallback]`。
 */
export function tokenColors<K extends string>(spec: Record<K, [string, string]>): Record<K, string> {
  const out = {} as Record<K, string>
  for (const k of Object.keys(spec) as K[]) {
    const [name, fallback] = spec[k]
    out[k] = tokenColor(name, fallback)
  }
  return out
}

/**
 * ANSI 16 色。**没定义就返回 `null`** —— 调用方据此把整个 `ansi` 段留空,让 xterm 用它
 * 自己的内置调色板,而不是喂 16 个 fallback 进去。
 *
 * 为什么是「全有或全无」:ANSI 十六色是一套**互相之间**要能分辨的东西(`ls` 的目录/可执行、
 * git diff 的加减、TUI 的边框)。混着一半 skin 的色一半 xterm 的默认色,得到的是两套色相
 * 语言硬撞 —— 那比整套用默认更难读。
 */
const ANSI_NAMES = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
] as const

export type AnsiName = (typeof ANSI_NAMES)[number]

/** token 名:`--term-ansi-black` … `--term-ansi-bright-white`(短横线分词)。 */
function ansiTokenName(n: AnsiName): string {
  return '--term-ansi-' + n.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

export function ansiPalette(): Record<AnsiName, string> | null {
  const out = {} as Record<AnsiName, string>
  for (const n of ANSI_NAMES) {
    // 少一个就整套不要,理由见上面那段。判"少一个"必须走 tokenColorOrNull 的哨兵法。
    const v = tokenColorOrNull(ansiTokenName(n))
    if (!v) return null
    out[n] = v
  }
  return out
}
