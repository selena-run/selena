// 插件面板 `log` 块的日志流(方案 plugin-panel-2026-12-26.md §4.1)。全是纯逻辑,三处各用一截:
//
//   插件宿主  LogBatch      append 攒着,每 100ms 冲一批;限速,太快就丢最早的
//   主进程    LogBuffer     拼行、认 `\r`、丢控制序列、封顶;给快照和增量
//   渲染层    applyLogDelta 快照 + 增量 → 手上那份;对不上返回 null,重新要快照
//
// ━━ 每一行自带完整颜色 ━━
// 颜色会跨行(`ESC[31m` 之后十行都是红的)。这里在拼行时就把当时的颜色折成一条从零开始的 SGR 写在行首,
// 所以任何一行单独拿出来都画得对:超限丢掉前面的行不会让后面变色,虚拟列表也不用从头算起。
// 存下来的行里只剩「文字 + 折好的 SGR」,别的控制序列在这一步就没了。
//
// ━━ 增量按绝对行号对齐 ━━
// 行号从这一代的第一行数起,丢掉的也算。快照和增量重叠的部分按行号跳过,所以「先订阅再要快照」
// 还是反过来都不会重复;中间缺了行(`from` 比手上的末尾大)就返回 null。

import { applySgr, plainStyle, sgrOf, type SgrStyle } from './sgr'

export const LOG_LIMITS = {
  /** 每条流最多留几行。 */
  lines: 5000,
  /** 每条流最多留多少字符(按 UTF-16 码元数,ASCII 日志约等于字节)。 */
  chars: 2 * 1024 * 1024,
  /** 一行最多几个可见字符,后面的不留、只数个数。 */
  lineChars: 4096,
  /** 宿主每秒最多往主进程送多少字符(每条流)。 */
  charsPerSec: 2 * 1024 * 1024,
  /** 宿主合批间隔。 */
  flushMs: 100,
  /** 每个面板最多几条流。 */
  streams: 4
} as const

export interface LogLine {
  /** 文字 + 折好的 SGR。 */
  text: string
  /** 这一行太长,后面还有几个字符没留。 */
  cut?: number
  /** 这不是日志,是一处缺口:来得太快,这里有几行没收下。`text` 是空串。 */
  lost?: number
}

/** 一条流此刻的样子(也是渲染层手上那份)。 */
export interface LogView {
  /** 第几代:清空、插件重启都换代。越大越新。 */
  gen: number
  /** 这一代里的第几次变化。 */
  rev: number
  /** 前面丢掉了几行(= `lines[0]` 的绝对行号)。 */
  dropped: number
  lines: LogLine[]
  /** 末尾还没换行的那半行。 */
  tail: LogLine | null
}

export interface LogDelta {
  gen: number
  rev: number
  dropped: number
  /** `add[0]` 的绝对行号。 */
  from: number
  add: LogLine[]
  tail: LogLine | null
}

/** 宿主 → 主进程的一批。先清空,再记缺口,再接文字。 */
export interface LogChunk {
  clear?: true
  /** `text` 之前丢了几行。 */
  lost?: number
  text: string
}

// ── 宿主:合批 + 限速 ────────────────────────────────────────────────────────

/**
 * 一条流的待发队列。丢的时候只在换行处断:断在半行、`\r` 或颜色序列中间,后面整片都会错。
 * 一直没有换行的(整屏 `\r` 进度条灌了几 MB)丢到下一个换行为止。
 */
export class LogBatch {
  private parts: string[] = []
  private size = 0
  private lost = 0
  private clearFirst = false
  /** 正在丢一条没完的长行,等换行。 */
  private skipping = false
  private tokens: number
  private at: number

  constructor(
    now: number,
    private readonly perSec: number = LOG_LIMITS.charsPerSec
  ) {
    this.tokens = perSec
    this.at = now
  }

  append(text: string): void {
    let t = text
    if (this.skipping) {
      const nl = t.indexOf('\n')
      if (nl < 0) return
      this.skipping = false
      this.lost++
      t = t.slice(nl + 1)
    }
    if (!t) return
    this.parts.push(t)
    this.size += t.length
    // 攒到两倍才真的裁:每次 append 都裁的话,灌满之后每来一小段就要拷一遍整个队列。
    if (this.size > this.perSec * 2) this.trim()
  }

  clear(): void {
    this.parts = []
    this.size = 0
    this.lost = 0
    this.skipping = false
    this.clearFirst = true
  }

  /** 还有没有要发的(没有就不用再排下一次冲)。 */
  get idle(): boolean {
    return this.size === 0 && this.lost === 0 && !this.clearFirst
  }

  /** 取一批。额度用完了剩下的留到下次;没东西可发返回 null。 */
  take(now: number): LogChunk | null {
    this.tokens = Math.min(this.perSec, this.tokens + (Math.max(0, now - this.at) * this.perSec) / 1000)
    this.at = now
    if (this.size > this.perSec) this.trim()
    if (this.idle) return null
    const all = this.parts.join('')
    const text = all.slice(0, Math.floor(this.tokens))
    const rest = all.slice(text.length)
    // 一个字都发不出去、也没有要先说的:等额度。
    if (!text && !this.lost && !this.clearFirst) return null
    this.tokens -= text.length
    this.parts = rest ? [rest] : []
    this.size = rest.length
    const out: LogChunk = { text }
    if (this.clearFirst) out.clear = true
    if (this.lost) out.lost = this.lost
    this.clearFirst = false
    this.lost = 0
    return out
  }

  private trim(): void {
    const all = this.parts.join('')
    const nl = all.indexOf('\n', all.length - this.perSec - 1)
    const end = nl < 0 ? all.length : nl + 1
    for (let i = all.indexOf('\n'); i >= 0 && i < end; i = all.indexOf('\n', i + 1)) this.lost++
    if (nl < 0) this.skipping = true
    const rest = all.slice(end)
    this.parts = rest ? [rest] : []
    this.size = rest.length
  }
}

// ── 主进程:拼行 ────────────────────────────────────────────────────────────

/** 正文里要停下来处理的字符:C0(除了 Tab)、DEL、C1。 */
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g
/** 一条转义最长多少;再长就当它坏了,后面照正文算(不然一个没收尾的 OSC 会把整份日志吞掉)。 */
const ESC_MAX = 4096

let lastGen = 0

export class LogBuffer {
  private gen = ++lastGen
  private rev = 0
  private dropped = 0
  private lines: LogLine[] = []
  private chars = 0
  /** 已经随增量发出去的末尾(绝对行号)。 */
  private sent = 0
  private dirty = false

  // 正在拼的这一行
  private cur = ''
  /** 可见字符数(封顶之后继续数,算 `cut` 用)。 */
  private curLen = 0
  /** 此刻生效的样式,跨行延续。 */
  private style: SgrStyle = plainStyle()
  /** `cur` 末尾生效的样式(和 `style` 不同时,下一个可见字符之前补一条 SGR)。null = 行首,还是默认样式。 */
  private written: string | null = null
  /** 收到了 `\r`,还不知道后面是不是 `\n`。 */
  private cr = false
  /** 没收完的转义序列(带开头的 ESC)。 */
  private esc = ''

  constructor(private readonly limits: { lines: number; chars: number; lineChars: number } = LOG_LIMITS) {}

  push(c: LogChunk): void {
    if (c.clear) this.clear()
    if (c.lost) this.gap(c.lost)
    if (c.text) this.append(c.text)
  }

  append(text: string): void {
    if (!text) return
    let i = 0
    while (i < text.length) {
      if (this.esc) {
        i = this.escape(text, i)
        continue
      }
      CONTROL.lastIndex = i
      const m = CONTROL.exec(text)
      const end = m ? m.index : text.length
      if (end > i) this.visible(text.slice(i, end))
      if (!m) break
      i = end + 1
      const ch = m[0]
      if (ch === '\n') this.newline()
      else if (ch === '\r') this.cr = true
      else if (ch === '\x1b') this.esc = ch
      // 其余控制字符(响铃、退格……)丢掉。
    }
    this.trim()
    this.touch()
  }

  /** 这里有几行没收下:当前半行就此收口,放一条缺口标记,颜色复位。 */
  gap(n: number): void {
    if (this.curLen > 0) this.newline()
    this.resetLine()
    this.style = plainStyle()
    this.esc = ''
    this.lines.push({ text: '', lost: n })
    this.trim()
    this.touch()
  }

  /** 清空并换代(插件调 clear、插件进程重启后从头送)。 */
  clear(): void {
    this.gen = ++lastGen
    this.rev = 0
    this.dropped = 0
    this.lines = []
    this.chars = 0
    this.sent = 0
    this.resetLine()
    this.style = plainStyle()
    this.esc = ''
    this.touch()
  }

  snapshot(): LogView {
    return { gen: this.gen, rev: this.rev, dropped: this.dropped, lines: this.lines.slice(), tail: this.tail() }
  }

  /** 上次取走之后的变化;没变返回 null。 */
  takeDelta(): LogDelta | null {
    if (!this.dirty) return null
    this.dirty = false
    const from = Math.max(this.sent, this.dropped)
    const add = this.lines.slice(from - this.dropped)
    this.sent = this.dropped + this.lines.length
    return { gen: this.gen, rev: this.rev, dropped: this.dropped, from, add, tail: this.tail() }
  }

  private touch(): void {
    this.rev++
    this.dirty = true
  }

  /** 处理转义里的字符,返回下一个要看的位置。 */
  private escape(text: string, at: number): number {
    let i = at
    for (; i < text.length; i++) {
      const ch = text[i] as string
      const kind = this.esc[1]
      // 换行、回车永远算数:半截转义到行尾为止,不许吞掉后面的行。
      if (ch === '\n' || ch === '\r') {
        this.esc = ''
        return i
      }
      if (kind === undefined) {
        if (ch === '\x1b') continue
        // `ESC 中`:不是转义,丢掉 ESC,字照留。
        if (ch < ' ' || ch > '~') {
          this.esc = ''
          return i
        }
        this.esc += ch
        // 两字节的到此为止;`[` `]` 和几种字符串、带中间字节的(`ESC ( B`)继续收。
        if (!/[[\]PX^_ -/]/.test(ch)) return this.endEsc(i)
        continue
      }
      if (kind === ']' || 'PX^_'.includes(kind)) {
        // OSC / DCS……:以 BEL 或 ESC \ 结束。
        if (ch === '\x07') return this.endEsc(i)
        if (this.esc.endsWith('\x1b')) {
          if (ch === '\\') return this.endEsc(i)
          // ESC 后面不是 `\`:前一条没收尾,从这个 ESC 重新认。
          this.esc = '\x1b'
          return i
        }
      } else {
        if (ch === '\x1b') {
          this.esc = '\x1b'
          return i + 1
        }
        // CSI 收到终止字节为止;`ESC (` 这类收到 0–~ 为止。混进来的别的字符 = 坏序列,字照留。
        if (ch < ' ' || ch > '~') {
          this.esc = ''
          return i
        }
        if (kind === '[' ? ch >= '@' : ch >= '0') {
          this.esc += ch
          if (kind === '[' && ch === 'm') {
            const ps = this.esc.slice(2, -1)
            if (/^[0-9;:]*$/.test(ps)) this.style = applySgr(this.style, ps)
          }
          return this.endEsc(i)
        }
      }
      this.esc += ch
      if (this.esc.length > ESC_MAX) return this.endEsc(i)
    }
    return i
  }

  private endEsc(i: number): number {
    this.esc = ''
    return i + 1
  }

  private visible(t: string): void {
    // `\r` 后面又来了字:从行首重写,前面的不要(颜色是延续的,在 style 里)。
    if (this.cr) this.resetLine()
    const room = this.limits.lineChars - this.curLen
    this.curLen += t.length
    if (room <= 0) return
    const sgr = sgrOf(this.style)
    if (sgr !== (this.written ?? PLAIN)) {
      this.cur += sgr
      this.written = sgr
    }
    this.cur += room < t.length ? t.slice(0, room) : t
  }

  private newline(): void {
    const l = this.tail() ?? { text: '' }
    this.lines.push(l)
    this.chars += l.text.length
    this.resetLine()
  }

  private resetLine(): void {
    this.cur = ''
    this.curLen = 0
    this.written = null
    this.cr = false
  }

  private tail(): LogLine | null {
    if (this.curLen === 0) return null
    const cut = this.curLen - this.limits.lineChars
    // 封顶正好切在一个代理对中间(或半个 emoji 刚到)时,别留半个字。
    const text = this.cur.replace(/[\ud800-\udbff]$/, '')
    return cut > 0 ? { text, cut } : { text }
  }

  private trim(): void {
    let k = 0
    while (this.lines.length - k > this.limits.lines || (this.chars > this.limits.chars && k < this.lines.length)) {
      this.chars -= (this.lines[k] as LogLine).text.length
      k++
    }
    if (!k) return
    this.lines.splice(0, k)
    this.dropped += k
  }
}

const PLAIN = sgrOf(plainStyle())

// ── 渲染层:合并 ────────────────────────────────────────────────────────────

/**
 * 手上那份 + 一条增量 → 新的一份。过时的增量原样返回手上那份;中间断了返回 null = 重新要快照。
 */
export function applyLogDelta(view: LogView | null, d: LogDelta): LogView | null {
  if (view && (d.gen < view.gen || (d.gen === view.gen && d.rev <= view.rev))) return view
  const same = view !== null && view.gen === d.gen
  // 增量从现存的第一行开始 = 它自己就是完整的(刚换代、或者一口气来的比上限还多)。
  if (d.from === d.dropped) return { gen: d.gen, rev: d.rev, dropped: d.dropped, lines: d.add, tail: d.tail }
  if (!same) return null
  const end = view.dropped + view.lines.length
  if (d.from > end) return null
  const lines = view.lines.slice(Math.max(0, d.dropped - view.dropped)).concat(d.add.slice(end - d.from))
  return { gen: d.gen, rev: d.rev, dropped: d.dropped, lines, tail: d.tail }
}
