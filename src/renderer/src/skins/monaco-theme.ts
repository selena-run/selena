// Monaco 的 per-skin 主题 —— 设计文档 §8 的第二个非 CSS 表面。
//
// 为什么必须单独一层:Monaco 自己管着一套**和 CSS 完全平行**的颜色系统(编辑器里的每个
// 像素都由它的 themeService 画,`.editor__monaco` 上一条颜色声明都没有)。所以整个 skin
// 机制对它完全不生效 —— 三处 `monaco.editor.create` 原来一律写 `isDarkTheme() ? 'vs-dark' : 'vs'`,
// 换到点阵皮只会得到 VS Code 的深灰 #1e1e1e 贴在一套 PICO-8 的界面里。
//
// ── 两条设计取舍,写错任何一条这层就会变成"看起来生效了" ──────────────────────
// ① **全有或全无。** `codePalette()` 里 20 个 token 少一个就整套返回 null,退回内置的
//    vs/vs-dark。理由和 ANSI 十六色那处一样(read-token.ts):半套皮色 + 半套 VS 色是两套
//    色相语言硬撞,比整套用默认更难读。也正因如此 **Selena 一个都不定义** —— 它走 null 这条
//    路,vs/vs-dark 原样,像素级不变;手抄 vs-dark 那上百条语法规则只会引进漂移。
// ② **主题名带 skin + 明暗 + 序号,不复用同一个名字。** Monaco 的 theme 是**页面全局**的
//    单例服务(standaloneCodeEditor.js:`create({theme})` 直接调 themeService.setTheme,
//    没有 per-instance 主题)。而 `defineTheme` 对"正在生效的那个名字"要不要重新应用,是
//    monaco 内部实现细节 —— 赌它会重放,就是赌一个不报错的行为。改成:调色板签名变了就换一个
//    **新名字**,`setTheme(新名字)` 必然重放。名字数量有界(每个真正出现过的调色板一个)。
import monaco from '../monaco'
import { CODE_TOKENS, codePalette, toHex, type CodePalette } from './code-palette'

// `toHex` / `CODE_TOKENS` / `codePalette()` 在 code-palette.ts —— md/聊天代码块高亮要用同一个
// 「全有或全无」判定,又不能为此 import 这个文件(顶上是整个 monaco)。
// ⚠️ toHex 的硬性要求:read-token 返回的是浏览器计算值(总是 rgb()/rgba()),而 Monaco 的
//   `colors` 映射用 `Color.fromHex` 解析,**只认 # 开头的十六进制**;喂 rgb() 进去它静默丢掉
//   那一条(文件头那句"看起来生效了"的由来)。`rules[].foreground` 更严:不带 # 的六位、无 alpha。

/** `#rrggbb[aa]` 换成给定透明度(丢掉原有 alpha)—— 从皮的实色 token 派生 Monaco 自己的半透明 UI 色。 */
function alpha(hex: string, a: number): string {
  return hex.slice(0, 7) + Math.round(a * 255).toString(16).padStart(2, '0')
}

/** 语法规则用的形式:六位、不带 #、丢掉 alpha(Monaco 的 rules 不支持透明度)。 */
function toRuleHex(css: string): string | null {
  const h = toHex(css)
  return h ? h.slice(1, 7) : null
}

/** 调色板 → 稳定签名,用来判"要不要换个新主题名"(取舍 ②)。 */
function signature(p: CodePalette): string {
  return CODE_TOKENS.map((k) => p[k]).join('|')
}

const defined = new Map<string, string>() // 签名 → 主题名
let seq = 0

function defineFor(p: CodePalette, skin: string, dark: boolean): string {
  const sig = signature(p)
  const hit = defined.get(sig)
  if (hit) return hit
  const name = `selena-code-${skin || 'default'}-${dark ? 'dark' : 'light'}-${++seq}`
  const rule = (token: string, key: keyof CodePalette, fontStyle?: string) => {
    const foreground = toRuleHex(p[key])
    return foreground ? [{ token, foreground, ...(fontStyle ? { fontStyle } : {}) }] : []
  }
  monaco.editor.defineTheme(name, {
    // base 只决定"算亮还是算暗"(影响 Monaco 给那两百个没指定的 workbench 颜色取什么默认值)。
    base: dark ? 'vs-dark' : 'vs',
    // ⚠️ inherit: false —— **刻意不继承 vs-dark 的语法规则**。继承的话,凡是下面没列到的
    //   scope 都会拿 VS Code 的色(而 vs-dark 里有 #4864AA 这种压在 #0d0d17 上只有 2.4 的),
    //   于是又变成"两套色相语言硬撞"。不继承的代价是:没列到的 scope 退成 --code-fg 的素色
    //   —— 这是**可读**的降级,而且整个主题里每一个颜色都是这里写下的,§13 的探针才能逐条量。
    inherit: false,
    rules: [
      { token: '', foreground: toRuleHex(p.fg) ?? 'ffffff', background: toRuleHex(p.bg) ?? '000000' },
      // 这两条只给字形,不给颜色 —— markdown/注释里的强调要保住。
      { token: 'emphasis', fontStyle: 'italic' },
      { token: 'strong', fontStyle: 'bold' },
      ...rule('comment', 'comment'),
      ...rule('comment.doc', 'comment'),
      ...rule('keyword', 'keyword'),
      ...rule('keyword.json', 'keyword'),
      ...rule('tag', 'keyword'), // HTML/XML 的标签名,语义上等同关键字
      ...rule('metatag', 'keyword'),
      ...rule('string', 'string'),
      ...rule('string.escape', 'regexp'),
      ...rule('attribute.value', 'string'), // 它就是个字符串
      ...rule('number', 'number'),
      ...rule('constant', 'number'),
      ...rule('type', 'type'),
      ...rule('type.identifier', 'type'),
      ...rule('namespace', 'type'),
      ...rule('attribute.name', 'type'),
      ...rule('function', 'func'),
      ...rule('predefined', 'func'),
      ...rule('variable.predefined', 'func'),
      ...rule('key', 'func'), // JSON/YAML 的键
      ...rule('identifier', 'fg'),
      ...rule('variable', 'fg'),
      ...rule('operator', 'punct'),
      ...rule('operators', 'punct'),
      ...rule('delimiter', 'punct'),
      ...rule('regexp', 'regexp'),
      ...rule('annotation', 'regexp'),
      ...rule('invalid', 'invalid')
    ],
    colors: {
      'editor.background': p.bg,
      'editor.foreground': p.fg,
      'editorCursor.foreground': p.cursor,
      'editor.lineHighlightBackground': p['line-hl'],
      'editor.selectionBackground': p.selection,
      'editor.inactiveSelectionBackground': p['line-hl'],
      'editor.selectionHighlightBackground': p['line-hl'],
      'editor.wordHighlightBackground': p['line-hl'],
      'editorGutter.background': p.bg,
      'editorLineNumber.foreground': p.gutter,
      'editorLineNumber.activeForeground': p['gutter-active'],
      'editorWhitespace.foreground': p.gutter,
      'editorIndentGuide.background1': p.gutter,
      'editorIndentGuide.activeBackground1': p['gutter-active'],
      // diff:整行档 + 字符档。两边按**抬升**配对(点阵皮插件的 CSS 那条 ⚠️ 解释了为什么不按 α)。
      'diffEditor.insertedLineBackground': p['diff-add-line'],
      'diffEditor.insertedTextBackground': p['diff-add-text'],
      'diffEditor.removedLineBackground': p['diff-del-line'],
      'diffEditor.removedTextBackground': p['diff-del-text'],
      // 折叠"未改动大段"的那条按钮带(hideUnchangedRegions,见 MonacoDiffHost)。
      'diffEditor.unchangedRegionBackground': p['line-hl'],
      // 滚动条滑块 + diff 右侧总览条的视口块(style.css `.diffViewport` 吃的就是 scrollbarSlider.*)。
      // 不给就是 VS 的中性灰 #64646466 / #79797966 —— 2026-12-08 手账皮 diff 截图右边那整条灰柱:
      // 文件短时视口块占满总览条全高,一根冷灰压在暖纸色上。取行号色(每套皮里"次要 UI 墨"那档)
      // 按 VS 原来的三档透明度递进,但起步更轻(0.4 → 0.22),它是个位置指示,不该比代码抢眼。
      'scrollbarSlider.background': alpha(p.gutter, 0.22),
      'scrollbarSlider.hoverBackground': alpha(p.gutter, 0.4),
      'scrollbarSlider.activeBackground': alpha(p.gutter, 0.55),
      // 并排 diff 里"这一侧没有对应行"的斜线填充,默认 #22222233 / #cccccc33 同理是中性灰。
      'diffEditor.diagonalFill': alpha(p.gutter, 0.25)
    }
  })
  defined.set(sig, name)
  return name
}

/**
 * 当前该用哪个 Monaco 主题名。
 *
 * 读不到整套 `--code-*` 就返回内置的 `vs` / `vs-dark` —— 今天 Selena 走的就是这条。
 * 每次主题/皮切换都要**重新调一遍**再 `setTheme`,别把返回值缓存在组件里。
 */
export function monacoThemeName(dark: boolean): string {
  const pal = codePalette()
  if (!pal) return dark ? 'vs-dark' : 'vs'
  return defineFor(pal, document.documentElement.dataset.skin ?? '', dark)
}
