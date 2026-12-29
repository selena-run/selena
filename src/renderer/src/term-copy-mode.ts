// **终端的拷贝模式**(vterm 的 `C-c C-t`)—— 键盘暂时不归 shell:在那段输出里走动、选中、复制。
// 两处终端共用(editor/terminal.tsx、pty-pane.tsx),进来靠 `⌥M c t` 或 M-x。
//
// 位置是一个数:`行 × (列数 + 1) + 列`。多出来的那一列给「行尾」用 —— 一行正好写满时,行尾在最右一列
// 的后面,和下一行的开头得分得开。所有移动都先把那一行接成字符串(折行接回去,宽字符只算一个字)、
// 在字符串上走,再换回格子:在格子上走的话,中文会停到半个字上。
//
// 输出照常往里滚,行号会跟着变(回滚区满了还会从头上掉),所以光标、选区起点、画面第一行都挂在 xterm
// 的标记(marker)上,用的时候现换成数。程序重画那几行会让标记失效,每批输出进来之后对一遍(settle)。
//
// 只 import type:这个文件主包也要引(context-commands / panel-help),别把 xterm 拖进去。

import type { IDecoration, IMarker, Terminal } from '@xterm/xterm'
import { claimReadOnly } from './alt-glyph-guard'
import { CANCEL_LEVEL, registerCancel } from './cancel-stack'
import { message } from './echo'
import { allHits } from './isearch'
import { wordEdge } from './emacs/word'
import { copyText, noteOtherCommand } from './kill-ring'
import { eventSignature, formatLeaderStep, kbRef } from './ui-shared'

type CopyCommand =
  | 'down'
  | 'up'
  | 'right'
  | 'left'
  | 'home'
  | 'end'
  | 'word-right'
  | 'word-left'
  | 'page-down'
  | 'page-up'
  | 'top'
  | 'bottom'
  | 'mark'
  | 'find-down'
  | 'find-up'
  | 'copy'
  | 'quit'

/** 拷贝模式自己的键。`name` 是帮助面板里的那一行。 */
const COPY_MODE_KEYS: readonly { cmd: CopyCommand; keys: readonly string[]; name: string }[] = [
  { cmd: 'down', keys: ['ctrl+n', 'arrowdown'], name: '下一行' },
  { cmd: 'up', keys: ['ctrl+p', 'arrowup'], name: '上一行' },
  { cmd: 'right', keys: ['ctrl+f', 'arrowright'], name: '后一个字' },
  { cmd: 'left', keys: ['ctrl+b', 'arrowleft'], name: '前一个字' },
  { cmd: 'home', keys: ['ctrl+a', 'home'], name: '行首' },
  { cmd: 'end', keys: ['ctrl+e', 'end'], name: '行尾' },
  { cmd: 'word-right', keys: ['alt+f'], name: '后一个词' },
  { cmd: 'word-left', keys: ['alt+b'], name: '前一个词' },
  { cmd: 'page-down', keys: ['ctrl+v', 'pagedown'], name: '下一屏' },
  { cmd: 'page-up', keys: ['alt+v', 'pageup'], name: '上一屏' },
  { cmd: 'top', keys: ['alt+shift+,'], name: '到最上面' },
  { cmd: 'bottom', keys: ['alt+shift+.'], name: '到最下面' },
  // 第二个是 `C-@`:⌃⎵ 在 mac 上常被系统拿去切输入法(同 store.ts 的 set-mark-alt)。
  { cmd: 'mark', keys: ['ctrl+space', 'ctrl+shift+2'], name: '从这儿开始选' },
  { cmd: 'find-down', keys: ['ctrl+s'], name: '往下找' },
  { cmd: 'find-up', keys: ['ctrl+r'], name: '往上找' },
  { cmd: 'copy', keys: ['enter', 'alt+w'], name: '复制并退出(没选就复制这一行)' },
  { cmd: 'quit', keys: ['q', 'ctrl+g', 'escape'], name: '退出,不复制' }
]

// formatLeaderStep:单个字母画成小写的 `q`,按 ⇧Q 可不算。
const cap = (sig: string): string => formatLeaderStep(sig, window.api.platform === 'darwin')

/** 帮助面板里的那几行。 */
export const copyModeRows = (): { key: string; keys: string; name: string }[] =>
  COPY_MODE_KEYS.map(({ cmd, keys, name }) => ({ key: cmd, keys: cap(keys[0]), name }))

/** 一条输出。窗口窄,它可能折成了 `first`–`last` 好几排;`at[i]` 是第 i 个字的位置,末尾多一格是行尾。 */
interface Line {
  first: number
  last: number
  text: string
  at: number[]
}

export function lineAt(term: Terminal, row: number): Line {
  const b = term.buffer.active
  const wide = term.cols + 1
  const cell = b.getNullCell()
  let first = row
  while (first > 0 && b.getLine(first)?.isWrapped) first--
  const at: number[] = []
  let text = ''
  let last = first
  let col = 0
  for (let y = first; y === first || b.getLine(y)?.isWrapped; y++) {
    last = y
    col = 0 // 这一排接到第几列了
    const cells = b.getLine(y)
    for (let x = 0; x < term.cols; x++) {
      const c = cells?.getCell(x, cell)
      const chars = c?.getChars()
      if (!c || !chars) continue // 没写过的格子,或者宽字符的后半格
      // 中间空着的补成空格;排尾空着的不算字(宽字符放不下、提前折行时会空一格)。
      for (; col < x; col++) {
        text += ' '
        at.push(y * wide + col)
      }
      for (let i = 0; i < chars.length; i++) at.push(y * wide + x)
      text += chars
      col = x + c.getWidth()
    }
  }
  at.push(last * wide + col)
  return { first, last, text, at }
}

export interface CopyMode {
  /** 要写进 pty 的东西先过这儿:true = 拷贝模式收下了,别再写。 */
  take: (data: string) => boolean
  dispose: () => void
}

interface Pin {
  mark: IMarker
  /** 标记上一次在哪一行。 */
  row: number
  col: number
  /** 那条输出的第一排,和它是其中第几个字 —— 改了宽度重新折行之后,靠这个找回来。 */
  head: IMarker
  nth: number
}
interface Find {
  dir: 1 | -1
  q: string
  /** 出发的地方,⌃G 回这儿。 */
  home: Pin
  /** 命中的另一头(光标在这一头)。还没找到过 = null。 */
  other: Pin | null
  /** 刚才那一下没找到。 */
  bad: boolean
  /** `3/17` */
  count: string
}
interface Session {
  at: Pin
  /** 选区起点(⌃⎵)。 */
  from: Pin | null
  /** 画面第一行 —— 新输出不许把它顶走。 */
  top: Pin
  /** 屏幕上沿外面那一行(还没有回滚区就没有)。用处见 settle。 */
  sill: { mark: IMarker; row: number } | null
  /** ⌃N ⌃P 想回到的那一列(路过短行时不丢)。 */
  goal: number
  find: Find | null
  /** 屏幕上那段高亮是不是这儿画的(false = 人拿鼠标选的、⌘A 全选的,别动它)。 */
  ours: boolean
  dot: IDecoration | undefined
  off: () => void
}

/** 开着的一个终端。 */
export interface OpenTerm {
  term: Terminal
  enter: () => void
  /** 光标的位置:拷贝模式里是它自己的那个,不在里面就是 shell 光标。 */
  point: () => number
}

/** 终端所在的那块区域 → 那个终端。 */
export const openTerms = new Map<Element, OpenTerm>()

/** 让焦点所在的终端进拷贝模式。焦点不在终端里 ⇒ false。 */
export function enterCopyMode(): boolean {
  const host = document.activeElement?.closest('[data-focus-region="terminal"]')
  const here = host && openTerms.get(host)
  here?.enter()
  return !!here
}

/** 上一次找的词 —— ⌃S ⌃S 接着找它。 */
let lastQuery = ''

export function attachCopyMode(term: Terminal, host: HTMLElement): CopyMode {
  let s: Session | null = null

  const buf = (): Terminal['buffer']['active'] => term.buffer.active
  const wide = (): number => term.cols + 1
  const rowOf = (p: number): number => Math.floor(p / wide())
  const markRow = (row: number): IMarker => term.registerMarker(row - buf().baseY - buf().cursorY)
  const pin = (p: number): Pin => {
    const row = rowOf(p)
    const l = lineAt(term, row)
    return { mark: markRow(row), row, col: p % wide(), head: markRow(l.first), nth: l.at.findIndex((a) => a >= p) }
  }
  const unpin = (p: Pin | null | undefined): void => {
    p?.mark.dispose()
    p?.head.dispose()
  }
  const posOf = (p: Pin): number => p.row * wide() + Math.min(p.col, term.cols)
  /** 能走到的最后一行:shell 光标那行;有的程序把东西画在光标下面,那就到那儿。 */
  const lastRow = (): number => {
    const cursor = buf().baseY + buf().cursorY
    let y = buf().length - 1
    while (y > cursor && !buf().getLine(y)?.translateToString(true).trim()) y--
    return y
  }

  const sillNow = (): Session['sill'] => {
    const row = buf().baseY - 1
    return row < 0 ? null : { mark: markRow(row), row }
  }

  /** 把记着的每一处换成 `to` 算出来的新位置(null = 不用动)。 */
  const repin = (x: Session, to: (p: Pin) => number | null): void => {
    const next = (p: Pin): Pin => {
      const at = to(p)
      if (at === null) return p
      unpin(p)
      return pin(at)
    }
    x.at = next(x.at)
    x.top = next(x.top)
    if (x.from) x.from = next(x.from)
    if (x.find) x.find.home = next(x.find.home)
    if (x.find?.other) x.find.other = next(x.find.other)
    x.sill?.mark.dispose()
    x.sill = sillNow()
  }

  /**
   * 进来一批输出之后,把每一处重新对上。标记失效有两种:那一行从回滚区头上掉了(退到最上面),或者程序把
   * 那几行擦掉重画(进度条、整屏刷新,画面还在原处,那就留在原处)。xterm 不说是哪种,所以看屏幕上沿外面
   * 那一行:擦不到它,它往上挪了几行,头上就掉了几行。
   */
  const settle = (x: Session): void => {
    const gone = x.sill ? x.sill.row - x.sill.mark.line : 0
    repin(x, (p) => {
      if (p.mark.line >= 0) p.row = p.mark.line
      if (p.mark.line >= 0 && p.head.line >= 0) return null
      const row = p.mark.line >= 0 ? p.row : p.row - gone
      return row < 0 ? 0 : Math.min(row, buf().length - 1) * wide() + p.col
    })
  }

  // ── 画 ──────────────────────────────────────────────────────────────────

  const badge = document.createElement('div')
  badge.className = 'terminal__copybadge'
  badge.setAttribute('role', 'status')

  const label = (x: Session): string => {
    const f = x.find
    if (!f) return x.from ? '拷贝模式 · 正在选' : '拷贝模式'
    if (f.bad) return `找不到:${f.q}(再按一次从头找)`
    return `${f.dir > 0 ? '往下找' : '往上找'}:${f.q}${f.count && ` ${f.count}`}`
  }

  /** 选中的那段(没定起点时是找到的那处);两头是同一处就算没有。 */
  const region = (x: Session): [number, number] | null => {
    const p = posOf(x.at)
    const other = x.from ?? x.find?.other
    const q = other ? posOf(other) : p
    return p === q ? null : [Math.min(p, q), Math.max(p, q)]
  }
  /** 光标盖住几格(宽字符两格)。 */
  const widthAt = (p: number): number =>
    buf().getLine(rowOf(p))?.getCell(Math.min(p % wide(), term.cols - 1))?.getWidth() || 1

  const paint = (x: Session): void => {
    const p = posOf(x.at)
    // 全屏程序里 xterm 不画 decoration,拿一格选区当光标。
    const r = region(x) ?? (buf().type === 'alternate' ? [p, p + widthAt(p)] : null)
    const cell = (p: number): number => rowOf(p) * term.cols + (p % wide())
    const start = r ? cell(r[0]) : 0
    const len = r ? cell(r[1]) - start : 0
    if (len > 0) term.select(start % term.cols, Math.floor(start / term.cols), len)
    else term.clearSelection()
  }

  const dot = (x: Session): void => {
    const p = posOf(x.at)
    x.dot?.dispose()
    x.dot = term.registerDecoration({
      marker: x.at.mark,
      x: Math.min(p % wide(), term.cols - 1),
      width: widthAt(p),
      layer: 'top'
    })
    x.dot?.onRender((el) => el.classList.add('terminal__copypoint'))
  }

  const draw = (x: Session): void => {
    dot(x)
    x.ours = true
    paint(x)
    badge.textContent = label(x)
  }

  // ── 走 ──────────────────────────────────────────────────────────────────

  const setTop = (x: Session, row: number): void => {
    const to = Math.max(0, Math.min(row, buf().baseY))
    term.scrollToLine(to)
    unpin(x.top)
    x.top = pin(to * wide())
  }

  const go = (x: Session, p: number, keepGoal = false): void => {
    unpin(x.at)
    x.at = pin(p)
    if (!keepGoal) x.goal = x.at.col
    const row = rowOf(p)
    const over = row - buf().viewportY
    // 差一行就挪一行;跳得远就摆到中间,前后文都看得见。
    if (over === -1) setTop(x, row)
    else if (over === term.rows) setTop(x, row - term.rows + 1)
    else if (over < 0 || over > term.rows) setTop(x, row - Math.floor(term.rows / 2))
    draw(x)
  }

  const edge = (dir: number): void => message(dir > 0 ? '已经到底了' : '已经到顶了')

  const moveRows = (x: Session, n: number, page: boolean): void => {
    const row = rowOf(posOf(x.at))
    const to = Math.max(0, Math.min(row + n, lastRow()))
    if (to === row) return edge(n)
    if (page) setTop(x, buf().viewportY + n)
    const base = to * wide()
    const p = lineAt(term, to).at.findLast((a) => a <= base + x.goal) ?? base
    go(x, Math.max(base, p), true)
  }

  const moveChar = (x: Session, dir: 1 | -1): void => {
    const p = posOf(x.at)
    const l = lineAt(term, rowOf(p))
    const to = dir > 0 ? l.at.find((a) => a > p) : l.at.findLast((a) => a < p)
    if (to !== undefined) return go(x, to)
    const next = dir > 0 ? l.last + 1 : l.first - 1
    if (next < 0 || next > lastRow()) return edge(dir)
    go(x, dir > 0 ? next * wide() : lineAt(term, next).at.at(-1)!)
  }

  const moveWord = (x: Session, dir: 1 | -1): void => {
    const p = posOf(x.at)
    let l = lineAt(term, rowOf(p))
    let i = l.at.findIndex((a) => a >= p)
    if (i < 0) i = l.text.length
    for (;;) {
      // 多垫一格:走到垫的那格上,就是这一行那个方向没有词了(只剩标点也算没有)。
      const j = dir > 0 ? wordEdge(l.text + ' ', i, 'forward') : wordEdge(' ' + l.text, i + 1, 'backward') - 1
      if (j in l.at) return go(x, l.at[j])
      const next = dir > 0 ? l.last + 1 : l.first - 1
      const end = dir > 0 ? l.at.at(-1)! : l.at[0]
      if (next < 0 || next > lastRow()) return end === p ? edge(dir) : go(x, end)
      l = lineAt(term, next)
      i = dir > 0 ? 0 : l.text.length
    }
  }

  // ── 找 ──────────────────────────────────────────────────────────────────

  /** `near` = 从光标这儿起(打字);否则是「下一处」。 */
  const seek = (x: Session, f: Find, near: boolean): void => {
    const p = posOf(x.at)
    const other = f.other ? posOf(f.other) : p
    const [lo, hi] = [Math.min(p, other), Math.max(p, other)]
    const hits: [number, number][] = []
    for (let y = 0; y < buf().length; ) {
      const l = lineAt(term, y)
      for (const i of allHits(l.text, f.q)) hits.push([l.at[i], l.at[i + f.q.length]])
      y = l.last + 1
    }
    const wrap = !near && f.bad
    const ok = ([a, b]: [number, number]): boolean => {
      if (wrap) return true
      if (f.dir > 0) return a >= (near ? lo : hi)
      return near && f.other ? a <= lo : b <= lo
    }
    const k = f.dir > 0 ? hits.findIndex(ok) : hits.findLastIndex(ok)
    f.bad = k < 0 && f.q !== ''
    f.count = k < 0 ? '' : `${k + 1}/${hits.length}`
    if (k < 0) return draw(x)
    const [a, b] = hits[k]
    unpin(f.other)
    f.other = pin(f.dir > 0 ? a : b)
    go(x, f.dir > 0 ? b : a)
  }

  /** 换了词重找。删字时从出发的地方重来 —— 停在后面那处的话,前面更近的会被跳过去。 */
  const setQuery = (x: Session, f: Find, q: string): void => {
    const longer = q.startsWith(f.q)
    f.q = q
    if (!longer) {
      unpin(f.other)
      f.other = null
      go(x, posOf(f.home))
    }
    seek(x, f, true)
  }

  const find = (x: Session, dir: 1 | -1): void => {
    const f = x.find
    if (!f) {
      x.find = { dir, q: '', home: pin(posOf(x.at)), other: null, bad: false, count: '' }
      typing(true)
      return draw(x)
    }
    if (f.dir !== dir) f.bad = false // 换了方向,从这处接着找,不是从头来
    f.dir = dir
    if (f.q) return seek(x, f, false)
    if (lastQuery) return setQuery(x, f, lastQuery)
    message('还没找过东西 —— 先打几个字')
    draw(x)
  }

  const endFind = (x: Session, back = false): void => {
    const f = x.find
    if (!f) return
    if (f.q) lastQuery = f.q
    const home = posOf(f.home)
    unpin(f.home)
    unpin(f.other)
    x.find = null
    typing(false)
    if (back) go(x, home)
    else draw(x)
  }

  /** 拿鼠标选、⌘A 全选,就听它们的:键盘那段选区作废。 */
  const handOver = (x: Session): void => {
    unpin(x.from)
    x.from = null
    x.ours = false
    badge.textContent = label(x)
  }

  // ── 进、出 ────────────────────────────────────────────────────────────────

  /**
   * 只有在打查找词的时候,那个隐藏输入框才收字。平时设成只读:中文输入法开着的话,按 q 出来的是
   * 候选框,根本轮不到我们;只读的输入框不起输入法。
   */
  const typing = (on: boolean): void => {
    if (!term.textarea) return
    term.textarea.readOnly = !on
    if (!on) claimReadOnly(term.textarea)
  }

  const enter = (): void => {
    if (s) return message(`已经在拷贝模式里了,按 ${cap('q')} 退出`)
    const b = buf()
    // 光标从 shell 光标那儿起;人已经滚上去看了,就从看得见的最后一行起。
    const cursor = b.baseY + b.cursorY
    const row = Math.min(cursor, b.viewportY + term.rows - 1)
    const start = row * wide() + (row === cursor ? b.cursorX : 0)
    term.options.allowProposedApi = true // registerDecoration 要它
    const scroll = term.options.scrollOnUserInput
    term.options.scrollOnUserInput = false // 用输入法打查找词时,xterm 会自己滚回底部
    const x: Session = {
      at: pin(start),
      from: null,
      top: pin(b.viewportY * wide()),
      sill: sillNow(),
      goal: start % wide(),
      find: null,
      ours: false,
      dot: undefined,
      off: () => {}
    }
    const subs = [
      // 画面在底部时 xterm 会跟着新输出走,拉回来。
      term.onWriteParsed(() => {
        settle(x)
        if (buf().viewportY !== x.top.row) term.scrollToLine(x.top.row)
        if (x.dot?.isDisposed) dot(x) // 光标那行重画过,画在上面的光标也跟着没了
        if (x.ours) paint(x)
      }),
      // 走到这儿还不一样,就是人自己滚的(滚轮、滚动条)—— 从这儿接着守。
      term.onRender(() => {
        if (buf().viewportY === x.top.row) return
        unpin(x.top)
        x.top = pin(buf().viewportY * wide())
      }),
      // 重新折过行,行号列号都不算数了,按「那条输出的第几个字」找。
      term.onResize(() => {
        repin(x, (p) => {
          if (p.head.line < 0) return 0
          const { at } = lineAt(term, p.head.line)
          return at.at(p.nth) ?? at.at(-1)!
        })
        setTop(x, x.top.row)
        go(x, posOf(x.at), true)
      }),
      term.buffer.onBufferChange(() => leave('终端换了一屏内容,拷贝模式退出了'))
    ]
    const onMouse = (): void => handOver(x)
    host.addEventListener('mousedown', onMouse, true)
    // INLINE 档:插件弹的那个终端长在浮层里,Esc 该先退这个。
    const offCancel = registerCancel(CANCEL_LEVEL.INLINE, () => {
      if (!host.contains(document.activeElement)) return false
      run('quit')
      return true
    })
    x.off = () => {
      for (const d of subs) d.dispose()
      host.removeEventListener('mousedown', onMouse, true)
      offCancel()
      term.options.scrollOnUserInput = scroll
      if (term.textarea) term.textarea.readOnly = false
    }
    s = x
    typing(false)
    badge.textContent = label(x)
    host.append(badge)
    go(x, start)
    message(`拷贝模式:${cap('ctrl+space')} 开始选,${cap('enter')} 复制,${cap('q')} 退出`)
  }

  const leave = (say: string): void => {
    const x = s
    if (!x) return
    s = null
    x.off()
    for (const p of [x.at, x.from, x.top, x.find?.home, x.find?.other]) unpin(p)
    x.sill?.mark.dispose()
    x.dot?.dispose()
    badge.remove()
    term.clearSelection()
    term.scrollToBottom()
    if (say) message(say)
  }

  const copy = (x: Session): void => {
    const r = x.ours ? region(x) : null
    // 没选的时候,屏幕上那段顶多是我们拿来当光标的那一格。
    if (x.ours && !r) term.clearSelection()
    // 选到下一行的开头 = 连换行一起要,xterm 会把末尾那个换行省掉。
    const nl = r && r[1] % wide() === 0 && !buf().getLine(rowOf(r[1]))?.isWrapped
    const picked = term.getSelection() + (nl ? '\n' : '')
    const text = picked || lineAt(term, rowOf(posOf(x.at))).text
    if (!text) {
      draw(x)
      return message(`这一行是空的,没有可复制的 —— 按 ${cap('ctrl+space')} 开始选`)
    }
    // 两头都断开:别和之前、之后剪的东西接成一条。
    noteOtherCommand()
    copyText(text)
    leave(picked ? '已复制选中的内容' : '没有选,复制了光标那一行')
  }

  const run = (cmd: CopyCommand): void => {
    const x = s
    if (!x) return
    if (cmd === 'find-down' || cmd === 'find-up') return find(x, cmd === 'find-down' ? 1 : -1)
    if (x.find) {
      if (cmd === 'quit') return endFind(x, true)
      endFind(x) // 别的命令 = 停在这处,接着执行
    }
    const line = lineAt(term, rowOf(posOf(x.at)))
    switch (cmd) {
      case 'down':
        return moveRows(x, 1, false)
      case 'up':
        return moveRows(x, -1, false)
      // 翻一屏留两行接得上(同 emacs 的 next-screen-context-lines)。
      case 'page-down':
        return moveRows(x, Math.max(1, term.rows - 2), true)
      case 'page-up':
        return moveRows(x, -Math.max(1, term.rows - 2), true)
      case 'right':
        return moveChar(x, 1)
      case 'left':
        return moveChar(x, -1)
      case 'word-right':
        return moveWord(x, 1)
      case 'word-left':
        return moveWord(x, -1)
      case 'home':
        return go(x, line.at[0])
      case 'end':
        return go(x, line.at.at(-1)!)
      case 'top':
        return go(x, 0)
      case 'bottom':
        return go(x, lineAt(term, lastRow()).at.at(-1)!)
      case 'mark':
        unpin(x.from)
        x.from = pin(posOf(x.at))
        return draw(x)
      case 'copy':
        return copy(x)
      case 'quit':
        return leave('')
    }
  }

  const onKey = (e: KeyboardEvent): boolean => {
    const x = s
    const sig = eventSignature(e)
    const enterSig = kbRef.current['terminal-copy-mode']
    if (!x) {
      if (e.type !== 'keydown' || !sig || sig !== enterSig) return true
      e.preventDefault()
      enter()
      return false
    }
    // 输入法组着字(只会在打查找词时发生)归 xterm 接;⌘ 组合归系统和 Selena。
    // ⌥N ⌥E 这些死键的键码也是 229,可它不是组字:放过去的话 xterm 照样往 shell 送 ESC n。
    const ime = e.isComposing || (e.keyCode === 229 && e.key !== 'Dead')
    if (sig === 'meta+a' && e.type === 'keydown') handOver(x) // 全选是 xterm 自己接的
    if (ime || e.metaKey || !sig) return true
    if (e.type !== 'keydown') return false
    e.preventDefault()
    const f = x.find
    if (f && e.key.length === 1 && !e.ctrlKey && !e.altKey) setQuery(x, f, f.q + e.key)
    else if (f && sig === 'backspace') setQuery(x, f, f.q.slice(0, -1))
    else if (f && sig === 'enter') endFind(x)
    else {
      const cmd = COPY_MODE_KEYS.find((k) => k.keys.includes(sig))?.cmd
      if (cmd) run(cmd)
      else message(`拷贝模式里没有这个键,按 ${cap('q')} 退出`)
    }
    return false
  }
  term.attachCustomKeyEventHandler(onKey)
  openTerms.set(host, { term, enter, point: () => (s ? posOf(s.at) : (buf().baseY + buf().cursorY) * wide() + buf().cursorX) })

  return {
    take: (data) => {
      if (!s) return false
      const text = data.replace(/^\x1b\[200~|\x1b\[201~$/g, '')
      // 终端自己的回话(光标在哪、是什么终端),里面的程序在等。
      if (text === data && data.startsWith('\x1b')) return false
      if (s.find) setQuery(s, s.find, s.find.q + text.split(/[\r\n]/)[0])
      else message(`拷贝模式里打字、粘贴都进不了终端,先按 ${cap('q')} 退出`)
      return true
    },
    dispose: () => {
      openTerms.delete(host)
      leave('')
    }
  }
}
