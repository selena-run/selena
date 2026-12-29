// **isearch 的状态机** —— 一次增量搜索从头到尾的全部判断,不碰 DOM。DOM 那半边在 ../isearch.ts。
//
// 照抄 Emacs 29.3 的 isearch.el。每条语义都拿真 Emacs 跑过,结果钉在 isearch.test.ts 里 ——
// 改这里之前先去那份表里找对应的一行。几条光看使用感受猜不出来的:
//   · **每一步压一格栈**:一个字、一次 ⌃S、一次 ⌃W 各一格。⌫ 就是弹一格,于是查询串、停在哪儿、
//     往哪个方向、回绕没回绕一起退回去。
//   · **⌃G 分两种**:此刻找不到(或正则没写完)⇒ 弹到最近一次找得到的那格;否则才是真的退出。
//   · **到底不自动回绕**:第一下说找不到,再按一下才从头来 —— 自动绕的话人会以为结果在下面。
//   · **往上找时先原地变长**:光标停在命中的开头,接着打字只要这儿还匹配就不挪窝。
//   · **换方向先停在同一处的另一头**,再按才走。
//   · **整词搜索时正打着的那个词不算完**:`fo` 停得到 foo 上,按了 ⌃S 才真的要求两头都是词界。
//
// 正则用的是 JS 的写法(`|` `{}` 不用加反斜杠),和这个 app 里别处的正则搜索一个口味。

import { wordSearch } from './word'

/** 一格状态。`at` 是光标,`other` 是命中的另一头;还没命中过就是 null。 */
export interface IsearchStep {
  q: string
  at: number
  other: number | null
  ok: boolean
  forward: boolean
  wrapped: boolean
  /** 正则不合法 / 没有上一次可搜。空着 = 没事。 */
  error: string | null
  /** 最近一次 ⌃S/⌃R 从哪儿起的。正则里的 `|` 把范围放宽时退到这儿,再往前就越过人已经翻过的地方了。 */
  barrier: number
  /** `auto` = 查询串全小写就不分大小写;`exact` / `any` 是带了大写或按过 ⌥C 之后定死的。 */
  fold: 'auto' | 'exact' | 'any'
  /** 只找整个的词。 */
  word: boolean
}

/** 历史里的一条。大小写怎么分、是不是整词跟着词走 —— 翻回来的那次搜索得和当时是同一次。 */
export interface IsearchMemory {
  q: string
  fold: IsearchStep['fold']
  word?: boolean
}

/** emacs 的 `search-ring-max`。 */
export const SEARCH_RING_MAX = 16

export function pushSearch(ring: readonly IsearchMemory[], entry: IsearchMemory): IsearchMemory[] {
  if (!entry.q) return [...ring]
  return [entry, ...ring.filter((x) => x.q !== entry.q)].slice(0, SEARCH_RING_MAX)
}

/** 带没带大写。正则里 `\S` `\W` 的大写是写法不是字,先摘掉。 */
export function hasUpper(q: string, regexp: boolean): boolean {
  const s = regexp ? q.replace(/\\./g, '') : q
  return s !== s.toLowerCase()
}

const quote = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')

/** 字面搜索里一串空格对得上任意长的空白(emacs 的 `isearch-lax-whitespace`)。 */
function compile(q: string, regexp: boolean, fold: boolean, flag: 'g' | 'y'): RegExp {
  return new RegExp(regexp ? q : quote(q).replace(/ +/g, '[ \\t]+'), `m${fold ? 'i' : ''}${flag}`)
}

/** 末尾那个反斜杠是不是在等下一个字(`\` 算,`\\` 不算)。 */
const dangling = (q: string): boolean => (/\\*$/.exec(q)?.[0].length ?? 0) % 2 === 1

/** 末项可有可无(`a*` `a?` `a+` `a{2}`),或者那个 `{2,` 还没写完 —— 这种格子不能当「上一次真的找到了」用。 */
const shaky = (q: string): boolean => /(^|[^\\])(\\\\)*([*?+}]|\{[\d,]*)$/.test(q)

type Span = [number, number]

export class Isearch {
  s: IsearchStep
  regexp = false
  private readonly origin: number
  private stack: IsearchStep[]
  /** 还没真的找过一次 —— 空命中要不要先挪一格看它。 */
  private fresh = true
  /** 起点已经被挪过(放宽正则),这一步别再从命中处退回去重来。 */
  private adjusted = false
  /** 历史翻到第几条;null = 还没翻过。 */
  private ringAt: number | null = null
  /** 找不到之后接着按 ⌃W:从上次取到的地方往下取,而不是反复取同一个词。 */
  private yankedTo: number | null = null

  constructor(origin: number, forward: boolean) {
    this.origin = origin
    this.s = {
      q: '',
      at: origin,
      other: null,
      ok: true,
      forward,
      wrapped: false,
      error: null,
      barrier: origin,
      fold: 'auto',
      word: false
    }
    this.stack = [{ ...this.s }]
  }

  /** 此刻那处命中;一次都没命中过给 null。 */
  get span(): Span | null {
    const { at, other } = this.s
    return other === null ? null : [Math.min(at, other), Math.max(at, other)]
  }

  /** 回绕之后又越过了出发的地方 —— 再往下就是看过的了。 */
  get over(): boolean {
    const { wrapped, forward, at } = this.s
    return wrapped && (forward ? at > this.origin : at < this.origin)
  }

  /** 此刻照什么找的,给逐个替换接着用;正则还没写好是 null。 */
  get pattern(): RegExp | null {
    return this.compiled('g').re
  }

  /** 找不到的时候 ⌃G 会退回哪一段。 */
  get lastGood(): string {
    return this.stack.findLast((x) => x.ok && !x.error)?.q ?? ''
  }

  /**
   * 停着的这一处是拿哪段字找到的 —— 只在「全小写不分大小写」那条规矩下照字面就找得回来时才给。
   * 带正则符号的、整词、⌥C 拨过的、一个空格对上了好几个的,光凭那段字说不清,给 null。
   */
  landed(text: string): string | null {
    const { q, fold, word } = this.s.ok && !this.s.error ? this.s : (this.stack.findLast((x) => x.ok && !x.error) ?? this.s)
    const [a, b] = this.span ?? [0, 0]
    const plain = (!this.regexp || quote(q) === q) && !word && (fold === 'auto' || (fold === 'exact') === hasUpper(q, false))
    const found = text.slice(a, b)
    return plain && q && (found === q || found.toLowerCase() === q.toLowerCase()) ? q : null
  }

  /** 打进来一段(通常是一个字;输入法上屏是一整段,算一步)。 */
  type(text: string, str: string): void {
    if (!str) return
    if (str.length === 1) this.loosen(str)
    this.extend(text, str, false)
  }

  /** ⌃Y / ⌃W:外面来的文字。正则里按字面,全小写规则也不该被它带的大写改掉。 */
  yank(text: string, str: string): void {
    if (!str) return
    const plain = this.s.fold === 'exact' ? str : str.toLowerCase()
    this.extend(text, this.regexp ? quote(plain) : plain, true)
  }

  /**
   * ⌃W:命中后面那个词接进来。标点一次取一个(挨着词的那个空格连词一起取),和 emacs 一样。
   * 后面没字了给 false。
   */
  yankWord(text: string, wordEnd: (text: string, from: number) => number): boolean {
    const { s } = this
    let from = !s.forward && s.other !== null ? s.other : s.at
    if (!s.ok && this.yankedTo !== null) from = this.yankedTo
    if (from >= text.length) return false
    const word = /^.?[\p{L}\p{N}]/su.test(text.slice(from, from + 4))
    const to = word ? wordEnd(text, from) : from + String.fromCodePoint(text.codePointAt(from)!).length
    this.yankedTo = s.ok ? null : to
    this.yank(text, text.slice(from, to))
    return true
  }

  /** ⌃S / ⌃R 再按一记。 */
  repeat(text: string, forward: boolean, ring: readonly IsearchMemory[]): void {
    const { s } = this
    if (s.forward !== forward) {
      s.forward = forward
      s.ok = true
    } else if (!s.q) {
      if (!this.take(ring, 1)) s.error = '还没搜过别的词'
    } else if (!s.ok) {
      s.wrapped = true
      s.at = forward ? 0 : text.length
    }
    s.barrier = s.at
    if (!s.q) s.ok = true
    else if (s.ok && s.at === s.other && !this.fresh) {
      // 空命中(`^`):不先挪一格就永远停在原地。
      if (s.at === (forward ? text.length : 0)) s.ok = false
      else {
        s.at += forward ? 1 : -1
        this.search(text)
      }
    } else this.search(text)
    this.push()
  }

  /** ⌥P(更早)/ ⌥N(更近)。环空给 false。 */
  recall(text: string, ring: readonly IsearchMemory[], older: boolean): boolean {
    if (!this.take(ring, older ? 1 : -1)) return false
    this.search(text)
    this.push()
    return true
  }

  /** ⌫。只剩出发那一格时给 false。 */
  del(): boolean {
    if (this.stack.length < 2) return false
    this.stack.pop()
    this.s = { ...this.stack[this.stack.length - 1] }
    // 压那一格的时候可能还没切成正则(或者反过来),合不合法得按现在的写法算。
    if (this.s.q) this.s.error = this.compiled('g').error
    return true
  }

  /** ⌃G。true = 此刻是找得到的,该真的退出了。 */
  abort(): boolean {
    if (this.s.ok && !this.s.error) return true
    while ((!this.s.ok || this.s.error) && this.del());
    return false
  }

  /** ⌥C。只换规矩不重新找(下一步才用上),也不占一格 —— 和 emacs 一样。 */
  toggleCase(): void {
    this.s.fold = this.s.fold === 'exact' ? 'any' : 'exact'
    this.toggled()
  }

  /** ⌥R。 */
  toggleRegexp(): void {
    this.setRegexp(!this.regexp)
    if (this.regexp) this.s.word = false
    this.toggled()
  }

  /** ⌥S W。和正则只能开一个。 */
  toggleWord(): void {
    this.s.word = !this.s.word
    this.setRegexp(false)
    this.toggled()
  }

  /** 输入法组字用:候选每变一次就从这里重来,上屏时整段只占一格。 */
  mark(): () => void {
    const [depth, s, fresh] = [this.stack.length, { ...this.s }, this.fresh]
    return () => {
      this.stack.length = depth
      this.s = { ...s }
      this.fresh = fresh
    }
  }

  /** 每一处(不重叠,空命中不算),给计数和高亮用。`max` 处就停;`from`–`to` = 只要开头落在这一段里的。 */
  hits(text: string, max = Infinity, from = 0, to = text.length): Span[] {
    if (!this.s.q) return []
    const { re } = this.compiled('g')
    if (!re) return []
    const out: Span[] = []
    re.lastIndex = from
    for (let m = re.exec(text); m && m.index < to && out.length < max; m = re.exec(text)) {
      if (m[0]) out.push([m.index, m.index + m[0].length])
      else re.lastIndex++
    }
    return out
  }

  // ── 里头 ──────────────────────────────────────────────────────────────────

  private push(): void {
    this.stack.push({ ...this.s })
    this.adjusted = false
  }

  private toggled(): void {
    this.s.ok = true
    // 切成正则那一刻查询串可能就不合法(`foo(`),得当场说;切回来则一定没事了。
    this.s.error = this.compiled('g').error
  }

  private setRegexp(on: boolean): void {
    if (on === this.regexp) return
    this.regexp = on
    // 两种写法各有一份历史,指针不能带过去。
    this.ringAt = null
  }

  private take(ring: readonly IsearchMemory[], step: 1 | -1): boolean {
    if (!ring.length) return false
    this.ringAt = ((this.ringAt ?? (step > 0 ? -1 : 0)) + step + ring.length) % ring.length
    const { q, fold, word = this.s.word } = ring[this.ringAt]
    Object.assign(this.s, { q, fold, word })
    return true
  }

  /** `open` = 查询串还在往后加(只对整词有差别,见 {@link wordSearch})。 */
  private compiled(flag: 'g' | 'y', open = false): { re: RegExp | null; error: string | null } {
    const { q, fold, word } = this.s
    try {
      const insensitive = fold === 'any' || (fold === 'auto' && !hasUpper(q, this.regexp))
      if (word) return { re: new RegExp(wordSearch(q, open), `mu${insensitive ? 'i' : ''}${flag}`), error: null }
      return { re: compile(q, this.regexp, insensitive, flag), error: null }
    } catch (e) {
      const partial = dangling(q) || /Unterminated|Incomplete/.test(String(e))
      return { re: null, error: partial ? '正则还没写完' : '正则写错了' }
    }
  }

  private extend(text: string, str: string, yanked: boolean): void {
    const { s } = this
    s.q += str
    // 字面搜索已经找不到了,再加字只会更找不到;正则不一定(`a[` → `a[b]`)。
    if (s.ok || this.regexp) {
      const limit = Math.min(this.origin, s.barrier)
      const here = s.forward || this.adjusted ? null : this.matchHere(text)
      if (here !== null && (yanked || here <= limit)) {
        s.ok = true
        s.error = null
        s.other = here
        this.settleFold()
      } else {
        if (s.other !== null && !this.adjusted) s.at = s.forward ? s.other : Math.min(limit, s.other + 1)
        this.search(text, true)
      }
    }
    this.push()
  }

  /** 从光标处往后匹配到哪儿;不匹配给 null。 */
  private matchHere(text: string): number | null {
    const { re } = this.compiled('y', true)
    if (!re) return null
    re.lastIndex = this.s.at
    const m = re.exec(text)
    return m ? m.index + m[0].length : null
  }

  /** 带过一次大写就一直分大小写,直到 ⌫ 退回那一格之前。 */
  private settleFold(): void {
    if (this.s.fold === 'auto' && hasUpper(this.s.q, this.regexp)) this.s.fold = 'exact'
  }

  private search(text: string, open = false): void {
    const { s } = this
    this.settleFold()
    const { re, error } = this.compiled(s.forward ? 'g' : 'y', open)
    s.error = error
    if (re) {
      const from = Math.min(s.at, text.length)
      const hit = s.forward ? ahead(re, text, from) : behind(re, text, from)
      this.fresh = false
      s.ok = hit !== null
      if (hit) [s.other, s.at] = s.forward ? hit : [hit[1], hit[0]]
    }
    if (!s.ok) s.at = this.stack[this.stack.length - 1].at
  }

  /**
   * `*` `?` `}` `|` 能让一条正则**早一点**就匹配上,所以打它们的那一记得先退回去再找:
   * 前三个退到「加上末项之前」停的地方,`|` 连整条都放宽了,退到上一次 ⌃S 起的地方。
   */
  private loosen(ch: string): void {
    const { s, stack } = this
    if (!this.regexp || !'*?}|'.includes(ch) || dangling(s.q)) return
    if (ch !== '}' && s.error && stack[stack.length - 2]?.error) return
    this.adjusted = true
    if (ch === '|') {
      s.at = s.barrier
      return
    }
    let i = stack.length - 1
    while (i > 0 && (stack[i].error || shaky(stack[i].q))) i--
    const from = stack[i - 1]?.other ?? s.barrier
    s.at = s.forward ? Math.max(from, s.barrier) : Math.min(from, s.barrier)
  }
}

function ahead(re: RegExp, text: string, from: number): Span | null {
  re.lastIndex = from
  const m = re.exec(text)
  return m && [m.index, m.index + m[0].length]
}

/**
 * 往上找:从光标往前一个位置一个位置地试,而且**整处都得在光标前面** ——
 * `aaaa` 里停在第 3 位搜 `a+`,给的是第 2 个 a,不是一直吃到末尾的那一串。
 */
function behind(re: RegExp, text: string, from: number): Span | null {
  const before = text.slice(0, from)
  for (let i = from; i >= 0; i--) {
    re.lastIndex = i
    const m = re.exec(before)
    if (!m) continue
    const end = m.index + m[0].length
    // 贴着切口的要拿全文复核:`foo$` 对得上切口,可那儿根本不是行尾。
    if (end === from && from < text.length) {
      re.lastIndex = i
      const whole = re.exec(text)
      if (!whole || whole.index + whole[0].length < end) continue
    }
    return [m.index, end]
  }
  return null
}
