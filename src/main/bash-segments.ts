// ─────────────────────────────────────────────────────────────────────────────
// Bash 命令分段 —— 「额外放行」规则按段匹配用的最小切分器(纯函数,无 electron)
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要它(2026-11-15):「额外放行」里的 `Bash(xxx*)` 规则原来是**整条命令**做前缀匹配,
// 于是 `Bash(cd*)` 放行了 `cd /repo && git push --force`,`Bash(git commit*)` 放行了
// `git commit -m x && git push`——规则的名字说的是一件事,实际放行的是「以这件事开头的任何
// 一串命令」。反过来,「永久允许」只记命令的第一个词,`git add -A && git commit` 记下的是
// `Bash(git add*)`,下一次 `git commit` 照样弹卡。两个方向的毛病是同一个根:没有把一串命令
// 拆成一段一段的简单命令。这个文件只做「拆」这一件事,判定在 permission-core 里。
//
// **失败就返回 null,调用方一律按 fail-closed 处理**(放行判不中 → 照旧弹卡;「永久允许」
// 不给按钮)。Shell 不是这几百行能完整解析的东西,所以这里的原则是:
//   · 认得的结构(引号、`$( )`、反引号、`<( )`、heredoc、子 shell、`{ }`、if/for/while 的
//     关键字)按 bash 的真实语义处理;
//   · 不认得的(`case`、函数定义、`((算术))`、`${…}` 里藏命令替换 …)直接放弃 —— 少放行
//     一次的代价是多弹一张卡,多放行一次的代价是没被看过的命令跑了。
//
// heredoc 结束行按 bash/zsh 的真实规则**逐字**比对(`<<-` 只剥前导 tab),不做「trim 一下更
// 宽容」:宽容的结束判定会比 shell 更早结束正文,把正文里的一个引号当成命令行上的引号,
// 从而把真正的下一条命令吞进一个看似无害的参数里。
//
// **和 shell 判得不一样 = 藏命令。** 段一旦被藏起来(当成注释、当成 heredoc 正文、两个词被拼成
// 一个),按段放行就会把它当成不存在。所以每一处细节都对着 bash 5.2 实测过(`\⏎` 是删掉不是空格、
// `#` 只在词首、不带引号的正文先拼续行再比结束行 …),对不上的写法宁可 fail。zsh 没有实测。

/** 一段简单命令。 */
export interface BashSegment {
  /**
   * 这一段的文本:空白折叠成单个空格;前导保留字(`if`/`then`/`do`/`!`/`{` …)已剥掉;
   * `for x in a b` 的头部写成 `x=a x=b`;
   * 命令替换 / 进程替换的**整个体**换成占位符 {@link SUBST_PLACEHOLDER}(体本身作为独立的
   * 段另外列出)。不含 heredoc 正文。保留原大小写。
   */
  text: string
  /**
   * 挂在这一段上的 heredoc 正文。定界符不带引号(`<<EOF`)时,正文里的 `$( )`/反引号
   * 会被 shell 展开执行 —— 那些已经作为独立的段列出来了。
   */
  heredocs: string[]
  /**
   * `heredocs` 里定界符**不带引号**的那几份(同一个字符串,续行已经按 bash 拼好)。shell 会对它们
   * 做参数 / 算术展开 —— `${x@P}`、`$((x))` 这种在正文里也会执行代码,判「中性」时要连它们一起看。
   */
  expanding: string[]
  /**
   * 和 `heredocs` 一一对应:正文在**传进 splitBashSegments 的原文**里的位置 `[start, end)`(到结束行
   * 之前为止,含最后一行正文的换行;没有结束行就到原文末尾),以及定界符带没带引号。正文不是原文里
   * 连续的一段时(反引号体、heredoc 正文里的命令替换 —— 这些是另外拼出来的串)→ null。
   * 红线检查剥数据正文用(permission-core 的 redlineView),位置必须是 shell 认的那个位置,
   * 不能拿正则另找一遍。
   */
  heredocSpans: Array<HeredocSpan | null>
}

export interface HeredocSpan {
  start: number
  end: number
  quoted: boolean
}

/** 命令替换体在外层段文本里的占位符。 */
export const SUBST_PLACEHOLDER = '$(…)'

/** 嵌套上限(`$( $( $( … )))`)—— 防病态输入把递归打爆;超了按解析失败处理。 */
const MAX_DEPTH = 32

/**
 * heredoc 正文的总字数上限 = 原文长度 × 这个倍数 + {@link HEREDOC_BUDGET_SLACK}。不带引号的正文里套
 * `$( … <<X … )` 会被递归再读一遍,每套一层,里面的正文就多存一份、多分析一遍 —— 套 33 层能把 1MB
 * 的命令放大成主进程里同步卡 8 秒(第二轮对抗复核)。正常命令一层,总字数不超过原文长度。超了按解析失败。
 */
const HEREDOC_BUDGET_FACTOR = 4
const HEREDOC_BUDGET_SLACK = 4096

class BashParseError extends Error {}

function fail(): never {
  throw new BashParseError()
}

interface Cur {
  buf: string
  /** `buf` 的最后一个字符(空串 = buf 为空)。只通过 put() 写,见那里的说明。 */
  tail: string
  heredocs: string[]
  expanding: string[]
  heredocSpans: Array<HeredocSpan | null>
  /** 这一段里出现过 `( … )` 分组:分组之后只允许跟重定向。 */
  afterGroup: boolean
}

const newCur = (): Cur => ({ buf: '', tail: '', heredocs: [], expanding: [], heredocSpans: [], afterGroup: false })

/**
 * 往段缓冲里追加,顺手记下最后一个字符。别去读 `buf[buf.length - 1]`:`+=` 拼出来的串在 V8 里是
 * rope,按下标读一次就要把整串拍平一遍,`echo >&1 >&1 …` 这种输入就成了平方(128KB 要 370ms,
 * 而这是在主进程里同步跑的)。
 */
function put(cur: Cur, t: string): void {
  if (t === '') return
  cur.buf += t
  cur.tail = t[t.length - 1]
}

interface PendingDoc {
  delim: string
  stripTabs: boolean
  quoted: boolean
  owner: Cur
}

/** 段首可以剥掉的保留字(后面必须是空白或段尾)。 */
const LEADING_RESERVED = /^(?:if|then|else|elif|do|while|until|time|!|\{|\}|fi|done)(?: |$)/
/** `for x in a b` / `for x`(遍历位置参数)。别的写法(`for x do …`、`for x { …`)命令就跟在头里,不认。 */
const FOR_HEAD = /^for ([A-Za-z_][A-Za-z0-9_]*)(?: in(?: ([^]*))?)?$/
/** 只做重定向的单个 token(`>`、`2>&1`、`>>log`、`&>/dev/null` …)。 */
const REDIRECT_OP_ONLY = /^\d*(?:&>>?|>>?|<>?|>&|<&|>\|)$/
const REDIRECT_WITH_TARGET = /^\d*(?:&>>?|>>?|<>?|>&|<&|>\|)\S+$/

function isRedirectOnly(t: string): boolean {
  if (!t) return true
  const toks = t.split(' ')
  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k]
    if (REDIRECT_OP_ONLY.test(tok)) {
      if (k + 1 >= toks.length) return false
      k++
      continue
    }
    if (REDIRECT_WITH_TARGET.test(tok)) continue
    return false
  }
  return true
}

/** 写文件的重定向(`>`、`>>`、`&>`、`>|`、`<>` 读写打开);目标是 `/dev/null` 或 `&N`/`&-`(复制 / 关闭 fd)的不算。 */
const WRITE_REDIRECT = /^\d*(&>>?|>>?|>\||<>)([^]*)$/

function redirectWritesFile(t: string): boolean {
  const toks = t.split(' ')
  for (let k = 0; k < toks.length; k++) {
    const m = WRITE_REDIRECT.exec(toks[k])
    if (!m) continue
    let target = m[2]
    if (target === '') target = toks[++k] ?? ''
    if (target === '/dev/null' || /^&(\d+|-)$/.test(target)) continue
    return true
  }
  return false
}

/**
 * 不带引号的 heredoc 正文里,这一行是不是以续行的 `\` 结尾。正文里反斜杠只转义 `\`、`$`、反引号和
 * 换行,所以只看行尾那一串连续的反斜杠:奇数个 → 最后一个是续行(`a\\\` 是一个字面 `\` 加续行),
 * 偶数个 → 全是字面反斜杠。和 bash 5.2 实测一致。
 */
function endsWithLineContinuation(line: string): boolean {
  let k = 0
  while (k < line.length && line[line.length - 1 - k] === '\\') k++
  return k % 2 === 1
}

/**
 * 空白折成单个空格,去掉头尾。只认 bash 拿来断词的那三种:JS 的 `\s` 还包含 NBSP、U+3000、\r……,折了它们,
 * 一个词(仓库里可以真有名叫 `a<NBSP>b` 的链接)就变成了两个,判的路径不是 shell 写的那个。
 */
function squeeze(t: string): string {
  return t.replace(/[ \t\n]+/g, ' ').replace(/^ | $/g, '')
}

function stripReserved(t: string): { rest: string; stripped: boolean } {
  let rest = t
  let stripped = false
  for (;;) {
    const m = LEADING_RESERVED.exec(rest)
    if (!m) return { rest, stripped }
    rest = rest.slice(m[0].length)
    stripped = true
  }
}

class Parser {
  i = 0

  /**
   * `budget`:整棵解析共用的 heredoc 正文剩余字数。`positional`:`s` 就是原文(只有根解析器是;
   * 子解析器读的是拼出来的串,下标对不上原文)。
   */
  constructor(
    private readonly s: string,
    private readonly out: BashSegment[],
    private readonly depth: number,
    private readonly budget: { left: number },
    private readonly positional: boolean
  ) {
    if (depth > MAX_DEPTH) fail()
  }

  private sub(s: string): Parser {
    return new Parser(s, this.out, this.depth + 1, this.budget, false)
  }

  private emit(cur: Cur): void {
    const { rest, stripped } = stripReserved(squeeze(cur.buf))
    // `for x in a b` 就是给 x 赋值,照赋值列出来(`x=a x=b`):`for PATH in ./tools` 之后的 `cat` 跑的是 ./tools/cat,
    // 藏起来的话后面只看得到一个 `cat`。单词里的展开(`$((PATH=5))` 也会赋值)跟着留在文本里,由调用方判。
    if (/^for(?: |$)/.test(rest)) {
      const m = FOR_HEAD.exec(rest)
      if (!m || cur.afterGroup || cur.heredocs.length) fail()
      this.out.push({ text: (m[2] ?? '').split(' ').map((w) => `${m[1]}=${w}`).join(' '), heredocs: [], expanding: [], heredocSpans: [] })
      return
    }
    // 这几种结构这里不解析 —— 宁可整条判不中。
    if (/^(?:case|function|coproc|select)(?: |$)/.test(rest)) fail()
    if (cur.afterGroup) {
      // `( … ) > log 2>&1`:分组后面只该有重定向。别的东西(`(a) b`)bash 本身就是语法错。
      if (!isRedirectOnly(rest)) fail()
      this.pushStructureRedirect(rest)
      return
    }
    if (rest === '') {
      if (cur.heredocs.length) fail() // heredoc 挂在一个空命令上 —— 不认
      return
    }
    // `} > log`、`done > log`:关键字后面只跟重定向,是给整个结构做的重定向,不是一条命令。
    if (stripped && isRedirectOnly(rest)) {
      this.pushStructureRedirect(rest)
      return
    }
    this.out.push({ text: rest, heredocs: cur.heredocs, expanding: cur.expanding, heredocSpans: cur.heredocSpans })
  }

  /**
   * 给整个结构做的重定向(`( … ) > log`、`done > out.txt`、`} >> ~/.bashrc`)。只读 / 丢弃的
   * (`< in`、`2>&1`、`> /dev/null`)不用管;**写文件**的单独列成一段 —— 否则
   * `{ echo x; } > ~/.bashrc` 拆完只剩一个只读的 `echo`,跟着任何一条被批准的命令就能改写任意
   * 文件。这一段没有命令头:写不出「永久允许」规则,也没有前缀规则能覆盖它(只有不带参数的
   * `Bash`),于是整条回到「问」。
   */
  private pushStructureRedirect(rest: string): void {
    if (redirectWritesFile(rest)) this.out.push({ text: rest, heredocs: [], expanding: [], heredocSpans: [] })
  }

  /**
   * 解析一串命令,直到 `close`(`)`)或输入结束(`null`)。命令替换 / 子 shell 递归进来。
   */
  parseList(close: ')' | null): void {
    const s = this.s
    let cur = newCur()
    const pending: PendingDoc[] = []
    const flush = (): void => {
      this.emit(cur)
      cur = newCur()
    }
    // 下一个字符是不是落在词首。`#` 只有在词首才开始注释(`echo \ #; x` 里的 `#` 跟在一个转义
    // 空格后面,是词的一部分,`; x` 照样执行)。拿不准的位置(重定向符、`)` 之后)一律算「不在
    // 词首」:把真注释当成命令只会多看几段,把命令当成注释就把它藏起来了。
    let wordStart = true
    while (this.i < s.length) {
      const c = s[this.i]
      const n = s[this.i + 1]
      const atWord: boolean = wordStart // 显式标注:下面 `wordStart = atWord` 会让控制流推断绕成环(TS7022)
      wordStart = false
      if (c === '\\') {
        if (n === '\n') {
          // 续行:bash 把 `\⏎` **整个删掉**,不是换成空格 —— `git pu\⏎sh` 跑的是 `git push`。
          // 删掉的地方也不改变词首状态:`echo a \⏎#x` 的 `#` 仍然在词首(是注释)。
          let k = this.i + 2
          while (s[k] === '\\' && s[k + 1] === '\n') k += 2
          // 续行把一个**多字符记号**拆成了两半(第四轮复核):bash 先删续行再认记号,这里认记号只看原文的
          // 下一个字符 —— `<\⏎<EOF` 在 bash 是 heredoc、这里是两个 `<`(heredoc 少登记一个,它会展开的正文
          // 被同一行另一个 heredoc 当成数据吞掉);`$\⏎(`、`$\⏎{`、`$\⏎[`、`$\⏎'` 在 bash 是展开 / ANSI-C 串,
          // 这里是字面 `$`;`(\⏎(` 在 bash 是 `((` 算术。不去模拟,放弃。
          const p = s[this.i - 1]
          if (p === '$' || (p === '<' && s[k] === '<') || (p === '(' && s[k] === '(')) fail()
          wordStart = atWord
          this.i = k
          continue
        }
        if (n === undefined) {
          this.i++
          continue
        }
        put(cur, c + n)
        this.i += 2
        continue
      }
      if (c === "'") {
        put(cur, this.readSingle())
        continue
      }
      if (c === '$' && n === "'") {
        put(cur, this.readAnsiC())
        continue
      }
      if (c === '"') {
        put(cur, this.readDouble())
        continue
      }
      if (c === '`') {
        put(cur, this.readBacktick())
        continue
      }
      if (c === '$' && n === '(') {
        put(cur, this.readDollarParen())
        continue
      }
      if (c === '$' && n === '{') {
        put(cur, this.readBrace())
        continue
      }
      // `$[ … ]`(老式算术):bash 把它当成一个能跨行的词,heredoc 正文要等 `]` 那一行之后才开始。
      // 不去模拟 —— 在这里按换行读正文就和 bash 错开一块。
      if (c === '$' && n === '[') fail()
      if ((c === '<' || c === '>') && n === '(') {
        this.i += 2
        this.parseList(')')
        put(cur, SUBST_PLACEHOLDER)
        continue
      }
      if (c === '#' && atWord) {
        const nl = s.indexOf('\n', this.i)
        this.i = nl === -1 ? s.length : nl
        continue
      }
      if (c === '\n') {
        this.i++
        flush()
        if (pending.length) this.readHeredocBodies(pending.splice(0), close !== null)
        wordStart = true
        continue
      }
      if (c === ';') {
        if (n === ';' || n === '&') fail() // `;;` / `;&` 只出现在 case 里
        this.i++
        flush()
        wordStart = true
        continue
      }
      if (c === '&') {
        if (n === '&') {
          this.i += 2
          flush()
          wordStart = true
          continue
        }
        if (n === '>') {
          put(cur, '&>')
          this.i += 2
          continue
        }
        if (cur.tail === '>' || cur.tail === '<') {
          put(cur, c)
          this.i++
          continue
        }
        this.i++ // 后台 `&` —— 同样是一条独立的命令
        flush()
        wordStart = true
        continue
      }
      if (c === '|') {
        if (n === '|' || n === '&') {
          this.i += 2
          flush()
          wordStart = true
          continue
        }
        if (cur.tail === '>') {
          put(cur, c) // `>|` 强制覆盖重定向
          this.i++
          continue
        }
        this.i++
        flush()
        wordStart = true
        continue
      }
      if (c === '<' && n === '<') {
        if (s[this.i + 2] === '<') {
          put(cur, '<<<') // here-string:后面那个词是数据
          this.i += 3
          continue
        }
        this.i += 2
        put(cur, '<<')
        pending.push(this.readHeredocHead(cur))
        continue
      }
      if (c === '(') {
        // 只认段首的子 shell / 分组;`f() {`、`a=(1 2)`、`((i++))` 这类一律不认。
        if (n === '(' || stripReserved(squeeze(cur.buf)).rest !== '' || cur.afterGroup) fail()
        // 同一行上已经登记了 heredoc(`cat <<EOF; ( echo a⏎…`):bash 在子 shell 里的第一个换行就
        // 收正文,这里的 pending 却挂在外层,要等 `)` 之后外层碰到换行才读 —— 两边的正文错开一块,
        // 后面真会执行的行会被当成正文。不去对齐,直接放弃。
        if (pending.length) fail()
        cur.buf = ''
        cur.tail = ''
        this.i++
        this.parseList(')')
        cur.afterGroup = true
        continue
      }
      if (c === ')') {
        if (close !== ')') fail()
        if (pending.length) fail()
        this.i++
        flush()
        return
      }
      put(cur, c)
      this.i++
      if (c === ' ' || c === '\t') wordStart = true
    }
    if (close !== null) fail()
    flush()
    // 输入在 heredoc 声明之后直接结束:正文为空(bash 也是读到 EOF 为止),不影响分段。
  }

  /** `'…'`:到下一个单引号为止,中间一律字面。 */
  private readSingle(): string {
    const j = this.s.indexOf("'", this.i + 1)
    if (j === -1) fail()
    const raw = this.s.slice(this.i, j + 1)
    this.i = j + 1
    return raw
  }

  /** `$'…'`:ANSI-C 引号,反斜杠可以转义单引号。 */
  private readAnsiC(): string {
    const s = this.s
    let j = this.i + 2
    while (j < s.length) {
      if (s[j] === '\\') {
        j += 2
        continue
      }
      if (s[j] === "'") break
      j++
    }
    if (j >= s.length) fail()
    const raw = s.slice(this.i, j + 1)
    this.i = j + 1
    return raw
  }

  /**
   * `"…"`:里面的 `$( )`、反引号照样会执行 —— 递归成独立的段,外层文本里换成占位符。
   */
  private readDouble(): string {
    const s = this.s
    let out = '"'
    this.i++
    while (this.i < s.length) {
      const c = s[this.i]
      const n = s[this.i + 1]
      if (c === '"') {
        this.i++
        return out + '"'
      }
      if (c === '\\') {
        if (n === undefined) fail()
        if (n !== '\n') out += c + n // 双引号里的 `\⏎` 同样是续行,整个删掉(`"pu\⏎sh"` 就是 `"push"`)
        this.i += 2
        continue
      }
      // `"$\⏎(…)"`:删掉续行就是命令替换,下面认 `$(` 只看原文的下一个字符,会漏掉一段(第四轮复核)。放弃。
      if (c === '$' && n === '\\' && s[this.i + 2] === '\n') fail()
      if (c === '$' && n === '(') {
        out += this.readDollarParen()
        continue
      }
      if (c === '$' && n === '{') {
        out += this.readBrace()
        continue
      }
      if (c === '`') {
        out += this.readBacktick(true)
        continue
      }
      out += c
      this.i++
    }
    fail()
  }

  /**
   * 反引号命令替换:取出体(按 bash 规则去掉 `\``/`\\`/`\$` 的转义)再递归分段。
   * `\⏎` 整个删掉(第四轮复核):bash 读反引号体时就删,`EO\⏎F` 是结束行 `EOF`;原来原样留着,
   * 分段器在体里找不到结束行,把下一行真会执行的命令算进了正文。在双引号里的反引号,`\"` 也只剩 `"`。
   */
  private readBacktick(inDouble = false): string {
    const s = this.s
    let j = this.i + 1
    let inner = ''
    while (j < s.length) {
      const c = s[j]
      if (c === '\\' && j + 1 < s.length) {
        const nx = s[j + 1]
        if (nx !== '\n') inner += nx === '`' || nx === '\\' || nx === '$' || (inDouble && nx === '"') ? nx : c + nx
        j += 2
        continue
      }
      if (c === '`') break
      inner += c
      j++
    }
    if (j >= s.length) fail()
    this.i = j + 1
    this.sub(inner).parseList(null)
    return SUBST_PLACEHOLDER
  }

  /** `$( … )` 命令替换(递归分段)或 `$(( … ))` 算术展开(纯数据,但里面不许藏命令替换)。 */
  private readDollarParen(): string {
    const s = this.s
    if (s[this.i + 2] === '(') {
      // bash 的判定:`$((` 只有在配对的两个右括号**紧挨着**(`))`)时才是算术;否则是
      // 「命令替换里套一个子 shell」——`$((rm -rf x); echo)` 会真的执行 rm。紧挨不上就放弃,
      // 不能当成数据跳过去。
      let depth = 0
      let j = this.i + 1
      for (; j < s.length; j++) {
        if (s[j] === '(') depth++
        else if (s[j] === ')') {
          depth--
          if (depth === 1) {
            if (s[j + 1] !== ')') fail()
            j++
            break
          }
        }
      }
      if (j >= s.length) fail()
      const raw = s.slice(this.i, j + 1)
      if (/\$\(|`|[;\n]/.test(raw.slice(2))) fail()
      this.i = j + 1
      return raw
    }
    this.i += 2
    this.parseList(')')
    return SUBST_PLACEHOLDER
  }

  /**
   * `${ … }` 参数展开。里面再藏命令替换 / 引号 / 反斜杠的写法不解析(fail-closed)。
   * bash 在 `${…}` 里只把 `${` 算作嵌套(`${x:-{a}b}` 输出 `{ab}`),`\{` `\}` 是转义 ——
   * 收尾位置差一个字,后面 heredoc 正文的起点就跟着错开。
   */
  private readBrace(): string {
    const s = this.s
    let depth = 0
    let j = this.i + 1
    for (; j < s.length; j++) {
      if (s[j] === '\\') fail()
      if (s[j] === '{') {
        if (s[j - 1] === '$') depth++
      } else if (s[j] === '}') {
        depth--
        if (depth === 0) break
      }
    }
    if (j >= s.length) fail()
    const raw = s.slice(this.i, j + 1)
    // 跨行的 `${ … }`:里面的换行不是命令行的换行,heredoc 正文的起点全靠收尾位置对得上 bash ——
    // `$${x⏎` 这种(bash 读成 `$$` + 字面 `{x`)就对不上。不认。
    if (/\$\(|`|["'\n]/.test(raw)) fail()
    this.i = j + 1
    return raw
  }

  /** `<<` 之后:可选的 `-`、空白、定界符(可带引号/反斜杠)。 */
  private readHeredocHead(owner: Cur): PendingDoc {
    const s = this.s
    let stripTabs = false
    if (s[this.i] === '-') {
      stripTabs = true
      put(owner, '-')
      this.i++
    }
    while (s[this.i] === ' ' || s[this.i] === '\t') {
      put(owner, s[this.i])
      this.i++
    }
    let delim = ''
    let quoted = false
    const start = this.i
    while (this.i < s.length) {
      const c = s[this.i]
      // `<<$'EOF'`/`<<$"EOF"`:bash 5.2 的结束行是 `EOF`,不是 `$EOF`;各 shell、各版本对带 `$`
      // 的定界符说法不一 —— 不去猜。定界符里的续行(`<<E\⏎OF`)同理。
      if (c === '$' || (c === '\\' && s[this.i + 1] === '\n')) fail()
      if (c === "'" || c === '"') {
        const j = s.indexOf(c, this.i + 1)
        if (j === -1) fail()
        const inner = s.slice(this.i + 1, j)
        // 双引号里 bash 还要做引号去除(`"E\$"` 的结束行是 `E$`、`"EO\"F"` 的引号根本不在 `\"` 处收),
        // `$( … )`/反引号还会改变它在哪收尾 —— 一概不模拟。
        if (c === '"' && /[\\`$]/.test(inner)) fail()
        delim += inner
        quoted = true
        this.i = j + 1
        continue
      }
      if (c === '\\') {
        if (this.i + 1 >= s.length) fail()
        delim += s[this.i + 1]
        quoted = true
        this.i += 2
        continue
      }
      // bash 只在空格 / tab / 换行和元字符处断开定界符这个词。JS 的 `\s` 还包含 \r、\v、NBSP、
      // U+3000……,这些在 bash 里是定界符的一部分(`<<EOF\r` 等的结束行是 `EOF\r`,不是 `EOF`)——
      // 在这里断开就会越过 bash 的真结束行,把后面真会执行的命令读成正文。
      if (c === ' ' || c === '\t' || c === '\n' || /[;&|<>()]/.test(c)) break
      // 不带引号的部分只认常见字符:哪个字符在定界符里算什么,不再和 bash 赌第二次
      if (!/[A-Za-z0-9_.+:/=@%,-]/.test(c)) fail()
      delim += c
      this.i++
    }
    if (!delim) fail()
    // 引号 / 反斜杠里带进来的控制字符、非 ASCII、换行:同上,不认
    if (!/^[\x20-\x7e]+$/.test(delim)) fail()
    put(owner, s.slice(start, this.i))
    return { delim, stripTabs, quoted, owner }
  }

  /**
   * 命令行的换行之后,按声明顺序读掉每一个 heredoc 的正文。结束行**逐字**等于定界符
   * (`<<-` 先剥前导 tab)—— 和 shell 的判定一模一样,见文件头。
   * 定界符不带引号时:正文里的 `\⏎` 是续行,**拼好之后**才比结束行(bash 里 `EN\⏎D` 这一行就是
   * `END`,正文到此为止,下一行起是命令);`$( )`/反引号会被 shell 展开执行 → 照双引号里的规则
   * 递归成段。
   * `inParen`:正文在 `( … )`/`$( … )` 里。bash 在命令替换里还认 `EOF)` 这种「定界符紧跟右括号」
   * 的结束行 —— 这里不去模拟那条规则,碰到以定界符开头、又不完全等于它的行就放弃。
   */
  private readHeredocBodies(docs: PendingDoc[], inParen: boolean): void {
    const s = this.s
    for (const doc of docs) {
      const lines: string[] = []
      let joined = ''
      const start = this.i
      let end = s.length // 没有结束行:正文到原文末尾
      let lineStart = this.i // 当前这一行(续行拼起来的算一行)从哪开始
      while (this.i < s.length) {
        if (joined === '') lineStart = this.i
        const nl = s.indexOf('\n', this.i)
        const phys = s.slice(this.i, nl === -1 ? s.length : nl)
        this.i = nl === -1 ? s.length : nl + 1
        if (!doc.quoted && nl !== -1 && endsWithLineContinuation(phys)) {
          if (doc.stripTabs) fail() // `<<-` 剥 tab 和拼续行谁先谁后,不值得去对
          joined += phys.slice(0, -1)
          continue
        }
        const line = joined + phys
        joined = ''
        const probe = doc.stripTabs ? line.replace(/^\t+/, '') : line
        if (probe === doc.delim) {
          end = lineStart
          break
        }
        if (inParen && probe.startsWith(doc.delim)) fail()
        lines.push(line)
      }
      if (joined) lines.push(joined)
      // 没有结束行:bash 读到输入末尾为止(会警告)。在 `$( … )` 里这意味着右括号被吞进了正文,
      // 外层随后会因为找不到 `)` 而失败 —— 不用在这里另判。
      const body = lines.join('\n')
      this.budget.left -= body.length
      if (this.budget.left < 0) fail()
      // 正文读到的时候,owner 那一段多半已经 emit 了(换行先触发 flush)—— push 进同一个数组
      // 引用仍然对得上;别往 owner 上挂按值拷贝的标量,那种 emit 时还没赋值。
      doc.owner.heredocs.push(body)
      doc.owner.heredocSpans.push(this.positional ? { start, end, quoted: doc.quoted } : null)
      if (!doc.quoted) {
        doc.owner.expanding.push(body)
        if (/\$\(|`/.test(body)) this.sub(body).scanExpansions()
      }
    }
  }

  /** 把整个输入当成双引号里的内容扫一遍,只为了把里面的命令替换递归成段。 */
  scanExpansions(): void {
    const s = this.s
    while (this.i < s.length) {
      const c = s[this.i]
      const n = s[this.i + 1]
      if (c === '\\') {
        this.i += 2
        continue
      }
      if (c === '$' && n === '(') {
        this.readDollarParen()
        continue
      }
      if (c === '$' && n === '{') {
        this.readBrace()
        continue
      }
      if (c === '`') {
        this.readBacktick()
        continue
      }
      this.i++
    }
  }
}

/**
 * 把一条 Bash 命令拆成简单命令段(含命令替换 / 进程替换 / 子 shell 里的段,一律展平)。
 * 解析不了 → `null`,调用方必须按 fail-closed 处理。
 */
export function splitBashSegments(command: string): BashSegment[] | null {
  const out: BashSegment[] = []
  try {
    const budget = { left: command.length * HEREDOC_BUDGET_FACTOR + HEREDOC_BUDGET_SLACK }
    new Parser(command, out, 0, budget, true).parseList(null)
  } catch (err) {
    if (err instanceof BashParseError) return null
    if (err instanceof RangeError) return null // 兜底:调用栈
    throw err
  }
  return out
}
