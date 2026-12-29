// Integrated terminal (xterm.js) — extracted from editor/index.tsx as part of the
// pure code split. Lazy-loaded via editor/index so xterm stays out of the main bundle.
import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { xtermTheme } from '../skins/term-theme'
import { monoFont } from '../skins/read-token'
import { attachCopyMode } from '../term-copy-mode'
import { followOptionIsMeta } from '../term-meta'
import { drawerExitNote } from './terminal-exit'
import type { ExitReason } from '../../../shared/api/terminal'

/** The editor drawer: file tree on the left, CodeMirror on the right (S5). */
let termSeq = 0
/** Integrated terminal (xterm.js ↔ main node-pty). Used for the bottom dock's dev
 *  terminal (interactive login shell, chrome bar with close) and for attaching to a pty
 *  that main already started (`mode="attached"`). `active=false` keeps it mounted+alive
 *  but hidden (so switching projects preserves each terminal's running session).
 *  主进程 `terminal:start` 的 `command` 参数这里不用。 */
/**
 * 这块面板和它那路 pty 是什么关系。
 *
 * 收成一个枚举而不是三个布尔 prop(要不要自己 start / 卸载时要不要杀 / 要不要补屏):
 * 对 attached 来说这三件事永远同时出现,拆开只会造出三种表达不出的非法组合。
 *
 *  · `shell`    —— 自己起一路交互 shell,卸载时杀掉。
 *  · `attached` —— pty 由 `run:start` 在主进程那边起好了,这块面板只是**接上去**:
 *                  挂载时先 replay 补屏再接流,**卸载时绝不杀**。
 *
 * ⚠️ attached 不杀这条是安全要求,不是优化。main.tsx 开着 StrictMode,mount→cleanup→mount
 * 是真会发生的;保留 unmount-kill 的话,那个 cleanup→mount 恰好就是"杀完立刻起",正落进
 * terminal.ts:62-82 那条竞态注释里 —— 而这里被杀掉的可能是一次正在跑的生产发布。
 */
type TermMode = 'shell' | 'attached'

function TerminalPanel({
  termId,
  active = true,
  autoFocus = true,
  projectId,
  mode,
  onExit,
  onClose
}: {
  termId?: string
  active?: boolean
  /**
   * 变成可见的那一下要不要**抢焦点**。默认要(终端就是拿来敲字的)。
   *
   * 关掉它的是嵌在会话卡里那一路:那块终端是她起的、不是人点开的,抢走焦点等于人正打字
   * 打到一半,下一个字符进了一条正在跑的命令里。点一下面板照样能接管(下面那个
   * `onMouseDown`),所以关掉的只是"自动"那一半。
   */
  autoFocus?: boolean
  /** Which project's dir this shell runs in. It also STAMPS the pty as that project's,
   *  so removing the project reclaims it — pass it whenever the terminal belongs to a
   *  project (the editor drawer does, via the pane's scope). */
  projectId?: string
  mode?: TermMode
  /** pty 结束了。**必须看 reason** —— 只看 code 会把「我停的」画成「成功了」。 */
  onExit?: (code: number, reason: ExitReason) => void
  onClose?: () => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const genId = useRef(`t-${(termSeq += 1)}`)
  const id = termId ?? genId.current
  const attached = (mode ?? 'shell') === 'attached'
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  // The mount effect below runs once ([]), so it reads the latest onClose via a ref.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const onExitRef = useRef(onExit)
  onExitRef.current = onExit
  // Same reason: the once-only mount effect needs the current project id.
  const pidRef = useRef(projectId)
  pidRef.current = projectId
  const autoFocusRef = useRef(autoFocus)
  autoFocusRef.current = autoFocus
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // 整套配色(底色 / 前景 / 光标 / 选区 / ANSI 16)都在 `skins/term-theme.ts` 里,
    // 登录终端与这里共用同一份 —— 原来两边各写一份手抄本,fg/cursor/selection 是**写死**的
    // Selena 色,换皮不跟。那个文件的注里写清了 background 为什么必须是具体色(OSC 11)。
    const term = new Terminal({
      fontSize: 12,
      fontFamily: monoFont(),
      cursorBlink: true,
      theme: xtermTheme()
    })
    const offMeta = followOptionIsMeta(term)
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      /* host not sized yet */
    }
    const offData = window.api.terminal.onData((tid, data) => {
      if (tid === id) term.write(data)
    })
    const offExit = window.api.terminal.onExit((tid, code, reason) => {
      if (tid !== id) return
      onExitRef.current?.(code, reason)
      // 命令 tab:在原地留一行结论。**「我停的」和「跑成功了」必须长得不一样** —— 被信号
      // 杀死时 exitCode 常常是 0,只看 code 就会给一次用户主动的停止画一个绿勾。
      //
      // ⚠️ 三处横幅都以 `\x1b[0m` **开头**,不只是结尾。这一条是实测逼出来的:横幅本身用
      //   ANSI 8(`\x1b[90m`),而进程死掉的那一刻 SGR 状态是它留下的什么样就是什么样 ——
      //   跑崩的构建/npm 很容易留一个没复位的 dim(SGR 2)。xterm 画 dim 的办法是把字色的
      //   **alpha 乘 0.5**(DOM 渲染器逐条注入 `.xterm-fg-N.xterm-dim { color: rgba(…,.5) }`),
      //   于是 dim × ANSI 8 在像素 skin 上实测只有 **1.98**(e2e/labs/_pixel-term-dim-probe.mjs,
      //   底色 #0d0d17):这行字等于没有。同一支探针量到的其它档:
      //     默认前景 17.28 / 单 dim 4.87 / 单 ANSI 8 4.56 / dim×yellow 3.14 / dim×white 3.44
      //   ⚠️ 别指望 xterm 的 `minimumContrastRatio` 兜这个 —— 实测它对 **dim 那几档一动不动**
      //     (1/3/4.5/7 四档同值),因为 dim 是在配色算完之后按 alpha 叠的,兜底看不见它。
      //   我们能保证的只有**自己写进去的那几个字节**:先复位,再上色。
      if (attached) {
        const ok = reason === 'exit' && code === 0
        const say =
          reason === 'killed' ? '已停止' : ok ? '完成(退出码 0)' : `失败(退出码 ${code}${reason === 'signal' ? `,信号 ${reason}` : ''})`
        term.write(`\r\n\x1b[0m\x1b[90m── ${say} ──\x1b[0m\r\n`)
      }
      // 抽屉终端:干净收工才顺手关掉这块面板,**失败退出留在原地**(否则 SSH_FAIL_MSG 那句
      // 人话会被一起撕走)。规则和它的理由都在 drawerExitNote 里。
      else if (onCloseRef.current) {
        const note = drawerExitNote(code, reason)
        if (note === null) onCloseRef.current()
        else term.write(`\r\n\x1b[0m\x1b[90m── ${note} ──\x1b[0m\r\n`)
      } else term.write('\r\n\x1b[0m\x1b[90m[进程已退出]\x1b[0m\r\n')
    })
    const copyMode = attachCopyMode(term, host)
    term.onData((d) => {
      if (!copyMode.take(d)) window.api.terminal.write(id, d)
    })
    if (attached) {
      // pty 已经在跑了(或已经跑完了)。**先补屏再接流**:重载那一瞬间的输出没人接收,
      // 不补的话一个跑了三分钟的 package:install 就是一块黑屏加一行「运行中」。
      void window.api.terminal.replay(id).then((backlog) => {
        if (backlog) term.write(backlog)
      })
      window.api.terminal.resize(id, term.cols, term.rows)
    } else {
      window.api.terminal.start(id, term.cols, term.rows, undefined, pidRef.current)
    }
    // Focus AFTER paint: a synchronous focus() right after open() can land before the
    // DOM settles, leaving the hidden helper textarea unfocused → keystrokes never reach
    // onData (the "TUI can't accept typing" bug). rAF defers past the commit.
    if (active && autoFocusRef.current) requestAnimationFrame(() => term.focus())
    const ro = new ResizeObserver(() => {
      // Hidden panes (display:none) report a 0×0 host. FitAddon already bails on the
      // resulting NaN geometry, but with several resident panes this fires a lot — skip
      // it outright rather than relying on that, and never resize the pty to a
      // degenerate size.
      if (host.clientWidth < 2 || host.clientHeight < 2) return
      try {
        fit.fit()
        window.api.terminal.resize(id, term.cols, term.rows)
      } catch {
        /* mid-teardown */
      }
    })
    ro.observe(host)
    // Re-theme live on OS flip (auto) or the manual theme switch.
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onTheme = (): void => {
      term.options.theme = xtermTheme()
    }
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    return () => {
      ro.disconnect()
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      offMeta()
      offData()
      offExit()
      copyMode.dispose()
      // ★ attached **绝不在卸载时杀**:那路 pty 可能正在发生产,而这块面板只是它的一个视图。
      //   关 UI 与停进程被拆成两个动作之后,「误杀」这个类别就整个消失了 —— 剩下的只有
      //   用户明确点了停止。同时这也拆掉了 StrictMode 的 kill→start 竞态窗口。
      if (!attached) window.api.terminal.kill(id)
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Refit + focus when this terminal becomes the visible one (xterm mis-sizes hidden).
  useEffect(() => {
    if (!active) return
    try {
      fitRef.current?.fit()
      const t = termRef.current
      if (t) window.api.terminal.resize(id, t.cols, t.rows)
      // Defer focus past the show/refit so the now-visible textarea actually takes it.
      if (t && autoFocus) requestAnimationFrame(() => t.focus())
    } catch {
      /* ignore */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])
  return (
    <div
      // `termpanel`, NOT `terminal`: xterm.js adds `terminal` to its OWN root element,
      // so a `.terminal` panel class would leak our layout styles into xterm internals
      // (mis-sized viewport → the misplaced-scrollbar bug).
      className={`termpanel${active ? '' : ' termpanel--hidden'}`}
      // Safety net: clicking anywhere in the panel re-focuses the terminal, so a lost
      // focus (after a tab switch / overlay close) is always one click away from typing.
      onMouseDown={() => termRef.current?.focus()}
    >
      {/* Chrome bar only for the dock's dev terminal (the one with an onClose). */}
      {onClose && (
        <div className="terminal__bar">
          <span className="terminal__title">终端</span>
          <span className="terminal__spacer" />
          <button className="terminal__x" type="button" aria-label="关闭终端" onClick={onClose}>
            ×
          </button>
        </div>
      )}
      {/* ⚠️ `data-focus-region="terminal"` 是 2026-08-17 补上的,补的是一个**从来没接上过**
          的洞:layer-report.ts 的 REGION_TO_LAYER 早就给 terminal 留了位置,但 DOM 里没有
          任何元素挂着这个锚点 —— 于是 `terminal` 层**永远进不了活跃层栈**,主进程那边
          在终端里看到的恒是 `['global']`(e2e/emacs-keys-probe 的 E2 在 08-14 就记下了
          这件事,当时只是记着没修)。

          为什么现在必须修:`C-x` 成了前缀根,而它在终端里要让路(nano 的退出就是 ⌃X)。
          那条让路规则查的就是层栈里有没有 `terminal` —— 锚点不接上,规则写了也是死的。

          挂在 host 而不是外层 pane 上:xterm 把焦点放在它自己那个隐藏的 helper textarea
          里,而那东西就在 host 内部,`closest` 一步就找得到。
          放大风险很小:`LAYER_PARENTS.terminal = []`(一个父都不认),而登记在 terminal 层上的
          只有拷贝模式一条,它没有直接键 —— 所以这一格只**多**认一个层,不抢 shell 的任何一记。 */}
      <div className="terminal__host" data-focus-region="terminal" ref={hostRef} />
    </div>
  )
}

export { TerminalPanel }
