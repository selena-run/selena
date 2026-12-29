// xterm 的 theme 对象 —— **两处终端共用这一份**。
//
// 原来是两份:`editor/terminal.tsx` 和浮层终端(今天的 `pty-pane.tsx`)各写了一个几乎一样的
// `termTheme()`(后者是前者的手抄本,连注释都少了一半)。两份都把 fg/cursor/selection
// **写死**成 Selena 的 #1f2328 / #e6e8ec,只有 background 走 token —— 于是换到点阵皮:
// 底是 #0d0d17,前景却按 isDarkTheme() 给 #e6e8ec。灰白字压在近黑底上不难看,所以这处
// 漏掉了整整一轮都没人发现;它坏的是"皮换了终端不跟"这件事,不是"看不清"。
//
// `pty-pane.tsx` 刻意不从 `./editor` import(注释里写了:让 xterm 留在懒加载块里)。
// 这个文件因此放在 `skins/` 而不是 `editor/`:它**不 import xterm**,只返回一个纯对象,
// 所以两边都能引,而且不会把 xterm 拖进任何新的 chunk。
import { isDarkTheme } from '../ui-shared'
import { tokenColor, ansiPalette } from './read-token'

/** xterm `ITheme` 里我们真的会给的那几项。不 import xterm 的类型(见文件头)。 */
export type XtermTheme = {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
} & Partial<Record<string, string>>

export function xtermTheme(): XtermTheme {
  // 兜底值只在**读不到 token** 时用(见 read-token.ts:探针挂不上、或者 token 被谁删了)。
  // 刻意保留 isDarkTheme() 分支:兜底要兜到「和这一步之前完全一样的行为」,不能兜到某一档。
  const dark = isDarkTheme()
  const fb = dark
    ? { bg: '#17181c', fg: '#e6e8ec', sel: 'rgba(230, 232, 236, 0.3)' }
    : { bg: '#f5f6f8', fg: '#1f2328', sel: 'rgba(31, 35, 40, 0.25)' }

  // ⚠️ background 必须是**具体颜色,永不透明**。两条独立的理由,任何一条都够:
  //   ① xterm 用 theme.background 回答 TUI 的 OSC 11「你的底色是什么」,claude 的 auto
  //      主题据此判明暗 —— 透明会被读成**黑**,于是浅色应用里 TUI 整片翻暗;
  //   ② xterm.css 自带一层写死的黑 .xterm-viewport 兜底,透明层会把它透出来。
  //   所以 --term-bg 刻意不被 macOS 毛玻璃那个 scope 重指(--bg 会),见 styles.css 那条注。
  //   claude 自己只在启动时问一次 OSC 11 —— 应用切主题后 TUI 要下次开才重上色,这是终端
  //   程序固有的,不是这里能修的。
  const background = tokenColor('--term-bg', fb.bg)
  const foreground = tokenColor('--term-fg', fb.fg)
  const theme: XtermTheme = {
    background,
    foreground,
    // cursor 必须显式给:xterm 的默认光标是**白**的,在浅色档的白底上等于没有光标
    //("看不到光标"那个 bug)。selection 同理。
    cursor: tokenColor('--term-cursor', foreground),
    // 光标块底下那个字形的颜色 —— 恒等于底色,这样块状光标里的字总是"挖空"的。
    cursorAccent: background,
    selectionBackground: tokenColor('--term-selection', fb.sel)
  }

  // ANSI 16:**全有或全无**(read-token.ts 的 ansiPalette 少一个就返回 null)。
  // 拿不到就整段不给 —— xterm 用它自己的内置调色板,而不是一半皮色一半默认色。
  // 今天只有点阵皮定义了这 16 个;Selena 走这条 null 路径,所以它的终端**像素级不变**,
  // skin-pixel-baseline(逐像素基线探针)的零 diff 继续算得上证据。
  const ansi = ansiPalette()
  if (ansi) Object.assign(theme, ansi)
  return theme
}
