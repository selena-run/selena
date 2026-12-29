// ```ansi 代码块:终端输出按 SGR 转义上色(2026-12-17)。纯函数,聊天时间线和 md 预览共用。
//
// ━━ 认哪几种「ESC」━━
// 真 ESC(U+001B)之外,markdown 里常见的是**写成文字**的转义 —— 模型或人从脚本里抄来的:
// `\e[` `\033[` `\x1b[` `\u001b[` `^[[` `␛[`(U+241B,有些终端复制出来是它)。还有一种是 ESC 在
// 复制时已经丢了,只剩 `[31m`;这种只认**带数字**的(`[0m` / `[1;32m`),`a[m]` 这类下标不会被吃。
// 作者既然声明了 ```ansi,这些就都按转义读。
//
// ━━ 认哪些 SGR ━━
// 粗 / 暗 / 斜 / 下划线 / 反显 / 删除线及其关闭;前景 / 背景的 16 色(30–37、90–97、40–47、100–107)、
// 256 色(38;5;n)、真彩(38;2;r;g;b);39 / 49 回默认。别的 CSI(光标移动、`\e[K` 擦行)和 OSC
// (`\e]8;;url\a` 超链接、改标题)整段丢掉 —— 静态文本里它们没有意义,留着就是乱码。
// `\r`(进度条那种回到行首重画):一行里只留最后一个 `\r` 之后的部分,和终端最后停住的样子一致。
//
// ━━ 颜色从哪来 ━━
// 16 色出**类名**(`ansi-fg-1`),配色在 styles.css 的 `pre.ansi-block`:优先用这支皮给终端定的
// `--term-ansi-*`,没定义的皮用 :root 里分明暗的 `--ansi-*` 默认。块的底 / 边框照旧是各皮的代码块,
// 不改成终端底 —— 手账的奶白卡 + 墨线这类皮的「物件感」不该被一块终端黑打断。
// 256 色 / 真彩是作者点名的具体颜色,出内联 style。

import { applySgr, plainStyle, type SgrStyle } from '../../shared/sgr'

/** 文字形式的 ESC(真 ESC 也在里面)。 */
const ESC = String.raw`(?:\x1b|\\e|\\033|\\x1[bB]|\\u001[bB]|\^\[|␛)`
/** CSI:ESC [ 参数 终止字节。只有 `m` 是 SGR,其余丢弃。 */
const CSI = new RegExp(String.raw`${ESC}\[([0-9;:?]*)([@-~])`, 'g')
/** OSC:ESC ] … 以 BEL 或 ESC \ 结束。 */
const OSC = new RegExp(String.raw`${ESC}\][^\x07\x1b]*?(?:\x07|\\a|${ESC}\\)`, 'g')
/** ESC 丢了只剩 `[31m`:只认带数字的。 */
const BARE = /\[(\d{1,3}(?:;\d{1,3})*)m/g

const escapeHtml = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function open(s: SgrStyle): string {
  const cls: string[] = []
  const css: string[] = []
  // 反显:前景背景对调;没设的一边用 `fg` / `bg` 两个特殊类(= 代码块自己的字色 / 底色)。
  const fg = s.inverse ? s.bg : s.fg
  const bg = s.inverse ? s.fg : s.bg
  if (fg && 'idx' in fg) cls.push(`ansi-fg-${fg.idx}`)
  else if (fg) css.push(`color:${fg.rgb}`)
  else if (s.inverse) cls.push('ansi-fg-bg')
  if (bg && 'idx' in bg) cls.push(`ansi-bg-${bg.idx}`)
  else if (bg) css.push(`background-color:${bg.rgb}`)
  else if (s.inverse) cls.push('ansi-bg-fg')
  if (s.bold) cls.push('ansi-bold')
  if (s.dim) cls.push('ansi-dim')
  if (s.italic) cls.push('ansi-italic')
  if (s.underline) cls.push('ansi-underline')
  if (s.strike) cls.push('ansi-strike')
  if (!cls.length && !css.length) return ''
  return `<span${cls.length ? ` class="${cls.join(' ')}"` : ''}${css.length ? ` style="${css.join(';')}"` : ''}>`
}

/** 每行只留最后一个 `\r` 之后的部分(`\r\n` 不算)。 */
function collapseCR(t: string): string {
  return t
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n')
}

/** 一段带 ANSI 转义的文本 → 安全的 HTML(只含 `<span class/style>`,文字已转义)。 */
export function ansiToHtml(src: string): string {
  const text = collapseCR(src.replace(OSC, ''))
  let html = ''
  let st = plainStyle()
  let openTag = ''
  let last = 0
  const emit = (chunk: string): void => {
    if (!chunk) return
    html += openTag ? openTag + escapeHtml(chunk) + '</span>' : escapeHtml(chunk)
  }
  // CSI 和裸 `[31m` 合成一趟扫描,按出现顺序处理。
  const re = new RegExp(`${CSI.source}|${BARE.source}`, 'g')
  for (const m of text.matchAll(re)) {
    emit(text.slice(last, m.index))
    last = m.index + m[0].length
    const sgr = m[2] === 'm' ? m[1] : m[3]
    if (sgr === undefined) continue // 非 SGR 的 CSI:丢掉
    st = applySgr(st, sgr)
    openTag = open(st)
  }
  emit(text.slice(last))
  return html
}

/** 去掉所有转义,给「复制」用:贴到别处要的是文字,不是 `\e[31m`。 */
export function stripAnsi(src: string): string {
  const re = new RegExp(`${CSI.source}|${BARE.source}`, 'g')
  return collapseCR(src.replace(OSC, '')).replace(re, '')
}

/** 真 ESC 开头的任何东西:完整的 CSI(第 1 组 = SGR 的参数)、OSC、两字节序列,以及行尾没写完的半截。 */
const LOG_ESC = /\x1b(?:\[(?:([0-9;:]*)m|[0-?]*[ -/]*[@-~]?)|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~]?)/g

/**
 * 插件面板 `log` 块的一行 → 安全的 HTML。和 {@link ansiToHtml} 的区别:**只认真 ESC**。
 * 那边是给「转义符已经丢了 / 写成了文字」的 ```ansi 块用的,拿来画日志会吃掉正文里的 `[30m]` 和 `\e[31m`,
 * 行尾截断的转义还会漏成乱码。颜色映射两边是同一份。
 *
 * 不需要传上一行结束时的样式:`shared/log-lines.ts` 存下来的每一行都自带完整颜色。
 */
export function logLineToHtml(line: string): string {
  let html = ''
  let openTag = ''
  let st = plainStyle()
  let last = 0
  const emit = (chunk: string): void => {
    if (chunk) html += openTag ? openTag + escapeHtml(chunk) + '</span>' : escapeHtml(chunk)
  }
  for (const m of line.matchAll(LOG_ESC)) {
    emit(line.slice(last, m.index))
    last = m.index + m[0].length
    if (m[1] === undefined) continue
    st = applySgr(st, m[1])
    openTag = open(st)
  }
  emit(line.slice(last))
  return html
}

/** 日志一行的纯文字(「复制」用)。同样只认真 ESC。 */
export const logLineText = (line: string): string => line.replace(LOG_ESC, '')

/**
 * md 预览 / 秘书 / 方案 tab 那条「HTML 字符串 → DOM 后处理」路:把 `root` 里的 ```ansi 代码块就地上色。
 * 幂等:已经处理过的 `<pre>` 带 `ansi-block`,跳过(innerHTML 被重写回原始代码块时类名也没了,会重做)。
 */
export function colorAnsiBlocks(root: HTMLElement): void {
  for (const code of root.querySelectorAll<HTMLElement>('pre:not(.ansi-block) > code.language-ansi')) {
    const pre = code.parentElement!
    code.innerHTML = ansiToHtml(code.textContent ?? '')
    pre.classList.add('ansi-block')
  }
}
