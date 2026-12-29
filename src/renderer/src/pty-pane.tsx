// 浮层里的那块 xterm:跑一路核心 pty,外加「粘贴不靠焦点」那一套(见下面 onPasteKey 那段)。
// 用它的是插件 `terminal.open` 弹的终端浮层(plugin-terminal.tsx)—— 那多半是登录 / 输验证码,
// 恰好是「切去浏览器复制、切回来粘贴」那条最容易丢焦点的流程。
// 刻意**不从 ./editor import**:这个文件被 lazy() 包着,为的是让 xterm 别进主 bundle。
import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { xtermTheme } from './skins/term-theme'
import { monoFont } from './skins/read-token'
import { attachCopyMode } from './term-copy-mode'
import { followOptionIsMeta } from './term-meta'

export function PtyPane({
  termId,
  start,
  onExit
}: {
  termId: string
  /**
   * 起那一路 pty。异步的话,等完要先看 `alive()` —— 组件可能已经拆了(StrictMode 的挂-拆-挂、
   * 切标签飞快点两下),拆了还去 start 就会多起一路。行列用 `size()` **在真要 start 的那一刻**读:
   * 等的那段时间里 fit 可能又量过一次,而 pty 起来之前发的 resize 是落空的。
   */
  start: (size: () => { cols: number; rows: number }, alive: () => boolean) => void | Promise<void>
  onExit: (code: number) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const onExitRef = useRef(onExit)
  onExitRef.current = onExit
  const startRef = useRef(start)
  startRef.current = start

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const id = termId
    // 配色和编辑器里那个终端**共用一份**(`skins/term-theme.ts`)。原来这里是那边的手抄本:
    // 只有 background 走 token,fg/cursor/selection 写死成 Selena 色,换皮不跟。
    // 那个文件不 import xterm,所以引它不会破坏这个文件"xterm 只在懒加载块里"的纪律。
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
    try {
      fit.fit()
    } catch {
      /* host not sized yet */
    }
    const offData = window.api.terminal.onData((tid, data) => {
      if (tid === id) term.write(data)
    })
    const offExit = window.api.terminal.onExit((tid, code) => {
      if (tid === id) onExitRef.current(code)
    })
    const copyMode = attachCopyMode(term, host)
    /** 打的字、粘的字都走这儿。 */
    const send = (d: string): void => {
      if (!copyMode.take(d)) window.api.terminal.write(id, d)
    }
    term.onData(send)
    let cancelled = false
    void (async () => {
      // 让出一个微任务再 start:StrictMode 的挂-拆-挂在同一个同步段里,第一趟到这儿已经 cancelled。
      // 不让的话两趟都会发 start,第二趟被主进程以「已经起过」拒掉,浮层就误报「没能起来」。
      await Promise.resolve()
      if (cancelled) return
      await startRef.current(() => ({ cols: term.cols, rows: term.rows }), () => !cancelled)
      if (!cancelled) requestAnimationFrame(() => term.focus())
    })()
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
        window.api.terminal.resize(id, term.cols, term.rows)
      } catch {
        /* mid-teardown */
      }
    })
    ro.observe(host)

    // ── 粘贴那一记(⌘V / ⌃⇧V)—— **在 window 上截,不在 xterm 里截** ──────────────────
    //
    // 用户报的就是这条:「登录之后 Authentication code 粘不进去,⌘V 没有回显、也不报错」。
    // 原生粘贴要走「Chromium 的 paste 编辑命令 → 当前聚焦的可编辑元素 → xterm 那个隐藏
    // textarea 的 paste 事件」这条链,而这个终端的使用流程**必然**打断它:弹出 → 自动开
    // 浏览器 → 人在浏览器里复制授权码 → 切回 Selena。切回来只恢复"窗口"焦点,不保证恢复到
    // 窗口内部具体哪个 DOM 元素;焦点落在 body 上时 ⌘V 没有粘贴目标,于是**一个事件都不
    // 派发**、一个字都不打 —— 和"键位被谁吞了"长得一模一样,谁都查不出来。
    //
    // 所以这里挂在 window 的**捕获**阶段:只要这一记键到得了渲染层,不管焦点在哪都接得住。
    // 组件只在终端浮层里挂载,所以作用域天然就是"浮层开着的时候",不会污染别处的 ⌘V。
    //
    // ⚠️ **一次粘贴只能进去一次**,这是这段代码全部的复杂度来源。两条路可能同时成立:
    //    ① 焦点正好在 textarea 上 → 原生 paste 事件真的会派发(mac 上是 NSMenu 的
    //       `role:'paste'` → `webContents.paste()`,Linux 上是 Chromium 自己);
    //    ② 焦点不对 → 一个事件都没有。
    //    keydown 里直接读剪贴板写进去的话,①会粘两遍。而 mac 上那条 NSMenu 的粘贴**不受
    //    DOM preventDefault 管**(menu.ts 里量过:⌘M 照样最小化),拦不住它。
    //    于是改成:keydown 只**记一个时刻**,真正写入交给下面两条中先到的那个 ——
    //    paste 事件到了就用它带的字(并 stopPropagation 掉,别让 xterm 再粘一遍);
    //    等了 PASTE_GRACE_MS 还没有,才认定"原生那条根本没派发",自己去读剪贴板补上。
    const PASTE_GRACE_MS = 140
    /** 这一发粘贴的令牌。写入的一方先把它清成 null,另一方看到 null 就知道自己晚了。 */
    let pasteToken: { done: boolean } | null = null
    const isPasteCombo = (e: KeyboardEvent): boolean => {
      if (e.key.toLowerCase() !== 'v') return false
      // mac:⌘V。Windows/Linux:⌃⇧V —— 裸 ⌃V 在终端里另有含义(literal-next),不能动。
      if (e.metaKey && !e.ctrlKey && !e.altKey) return true
      return e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey
    }
    const onPasteKey = (e: KeyboardEvent): void => {
      if (!isPasteCombo(e)) return
      const token = { done: false }
      pasteToken = token
      setTimeout(() => {
        if (token.done || pasteToken !== token) return
        token.done = true
        // 原生那条一个事件都没派发 ⇒ 焦点不对。主进程读剪贴板(不看 DOM 焦点),直接写 pty。
        void window.api.clipboard.readText().then((text) => {
          if (text) send(text)
        })
      }, PASTE_GRACE_MS)
    }
    const onPasteEvent = (e: ClipboardEvent): void => {
      const text = e.clipboardData?.getData('text') ?? ''
      if (!text) return
      // 捕获阶段就把它截下来:再往下走就是 xterm 那个 textarea 自己的 paste handler,
      // 那会再粘一遍(preventDefault 管的是浏览器默认行为,管不了别的监听器)。
      e.preventDefault()
      e.stopPropagation()
      if (pasteToken) pasteToken.done = true
      pasteToken = null
      send(text)
    }
    window.addEventListener('keydown', onPasteKey, true)
    window.addEventListener('paste', onPasteEvent, true)

    // 切去浏览器授权再切回来 —— 把焦点还给终端,不然回来第一记键落在 body 上。
    const onWindowFocus = (): void => {
      requestAnimationFrame(() => term.focus())
    }
    window.addEventListener('focus', onWindowFocus)

    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onTheme = (): void => {
      term.options.theme = xtermTheme()
    }
    mq?.addEventListener?.('change', onTheme)
    window.addEventListener('selena:themechange', onTheme)
    return () => {
      cancelled = true
      ro.disconnect()
      window.removeEventListener('keydown', onPasteKey, true)
      window.removeEventListener('paste', onPasteEvent, true)
      window.removeEventListener('focus', onWindowFocus)
      mq?.removeEventListener?.('change', onTheme)
      window.removeEventListener('selena:themechange', onTheme)
      offMeta()
      offData()
      offExit()
      copyMode.dispose()
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 锚点和底部终端同名:焦点在这儿时也算终端层,⌃X、⌥. 这些键归里面的程序(见 editor/terminal.tsx)。
  return (
    <div
      className="loginterm__host"
      data-focus-region="terminal"
      ref={hostRef}
      onMouseDown={() => termRef.current?.focus()}
    />
  )
}
