// ─────────────────────────────────────────────────────────────────────────────
// Bash 命令的分析与名单规则 —— 从 permission-core 拆出来的(2026-11-15)
// ─────────────────────────────────────────────────────────────────────────────
//
// 一条 Bash 命令拆成段(bash-segments)之后:每段属于哪一类(安装 / 部署 / 推送 / 强删 …)、哪些段
// 是「中性」的(cd、echo、只给脚本自己赋值 …,不需要规则)、「额外放行 / 永不允许」名单怎么按段匹配、
// 「永久允许」该记哪几条规则。permission-core 用这些结果写权限卡和做放行判定。
//
// 和 permission-core 一样是**纯**的:不碰 electron、文件系统、Selena 的注册表 —— Mac 主进程和
// headless 节点跑的是同一份。拆出来只是因为 permission-core 超了 800 行(eslint max-lines);
// 对外的名字照旧从 permission-core / permission 导出,调用方不用改。
//
// ⚠️ 安全相关:按段放行成立的前提是「段都看得见」(分段器和 bash 判得一样)和「中性段真的什么都
// 做不了」—— 改这里之前先读 isNeutralSegment / neutralArgsUnsafe 上面的注释,改完跑
// permission.test.ts 里「按段放行的两个前提」那一组。

import { coerceRuleList, MAX_PERM_RULES } from '../shared/perm-rules'
import { splitBashSegments } from './bash-segments'
import { matchesAnyToolRule, matchesToolRule } from './tool-rules'

/** Flags/targets of one `rm` argument list (everything after the word `rm`). */
export function rmArgs(rest: string): { recursiveForce: boolean; targets: string[] } {
  const tokens = rest.trim().split(/\s+/).filter(Boolean)
  let flags = ''
  const targets: string[] = []
  for (const tok of tokens) {
    if (tok === '--recursive' || tok === '-r' || tok === '-R') flags += 'r'
    else if (tok === '--force') flags += 'f'
    else if (tok.startsWith('--')) continue
    else if (tok.startsWith('-')) flags += tok.slice(1)
    else targets.push(tok)
  }
  return { recursiveForce: /r/i.test(flags) && /f/.test(flags), targets }
}

/**
 * Sub-commands that carry the real meaning in their SECOND word — "always allow
 * `npm`" is far too broad when what the user approved was `npm install`.
 */
const TWO_WORD_COMMANDS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'git', 'docker', 'brew', 'cargo', 'go', 'uv', 'pip'])

/**
 * The narrowest durable rule for ONE simple command: `Bash(curl*)`, `Bash(npm install*)`.
 * Deliberately derived from the command HEAD only — the tail (urls, paths, flags)
 * differs every time, so including it would make the rule match exactly once.
 * 命令头可以是裸命令名,也可以是一段路径(`/usr/bin/ssh`、`.venv/bin/python`);前面的
 * `NAME=字面值` 环境变量**原样**带进规则(`Bash(SELENA_E2E_XVFB=1 xvfb-run*)`)—— 环境是
 * 卡片上那条命令的一部分,不替用户推广成「任何环境下都行」。
 * Returns undefined when the head isn't readable that way (`$X …`、`~/…`、值里有展开或引号的
 * 环境变量、子 shell)or when the rule wouldn't survive storage ({@link coerceRuleList} 按
 * 形状 / 80 字上限丢弃 —— 那样用户点了「永久允许」下次照样问) — better no button than a rule
 * that means something other than what the card showed.
 *
 * ⚠️ 只管**一段**。一整条命令(`cd x && git add -A && git commit …`)要用
 * {@link bashPersistRules}:2026-11-15 之前这里直接吃整条命令,只记第一个词,于是记下的是
 * `Bash(cd*)`——它既放不过下一次 `git commit`,又(在老的整条前缀匹配下)放行了以 `cd` 开头的
 * 任何东西,包括 `cd /repo && git push --force`。
 */
export function bashPersistRule(command: string): string | undefined {
  const tokens = command.replace(/\s+/g, ' ').trim().split(' ')
  let i = 0
  while (i < tokens.length && ENV_LITERAL_RE.test(tokens[i])) i++
  const head = tokens[i] ?? ''
  // Codex 往开着的终端里敲字也走命令审批,写成 `write_stdin --session-id 1 'rm -rf x\n'`。规则只看命令头,记成
  // `Bash(write_stdin*)` 就等于以后敲什么都放,所以只能一次一次批。
  if (head === 'write_stdin') return undefined
  const plain = PLAIN_WORD_RE.test(head)
  const path = !plain && isFilePathHead(head)
  if (!plain && !path) return undefined
  const second = tokens[i + 1] ?? ''
  const useTwo = plain && TWO_WORD_COMMANDS.has(head.toLowerCase()) && PLAIN_WORD_RE.test(second)
  const rule = `Bash(${[...tokens.slice(0, i), head, ...(useTwo ? [second] : [])].join(' ')}*)`
  return coerceRuleList([rule])[0] === rule ? rule : undefined
}

const PLAIN_WORD_RE = /^[A-Za-z][\w.-]*$/

/**
 * 能记成规则的路径头:指向一个**文件**(`./run.sh`、`/usr/bin/ssh`、`../tools/x`)。只收路径字符、
 * 得有字母;开头的 `/`、`./`、`../` 之后不许再有 `.`/`..`/空的一节,也不许以 `/` 结尾 ——
 * `./scripts/`、`/usr/bin/`、`/a/..` 跑起来只是「Is a directory」,记下来却成了一整个目录的前缀
 * (`Bash(/usr/bin/*)` 放行 `/usr/bin/bash -c …`)。`.`(source)、`./`、`/` 同样挡在外面。
 * 匹配时路径头只认整词、区分大小写,见 prefixCovers。
 */
function isFilePathHead(head: string): boolean {
  if (!head.includes('/') || !/^[\w./-]+$/.test(head) || !/[A-Za-z]/.test(head)) return false
  const parts = head.split('/')
  let k = parts[0] === '' ? 1 : 0
  while (k < parts.length - 1 && (parts[k] === '.' || parts[k] === '..')) k++
  return parts.slice(k).every((p) => p !== '' && p !== '.' && p !== '..')
}
/** `NAME=字面值` —— 值里没有展开、引号、通配,原样记进规则才和卡片上的是一回事。 */
const ENV_LITERAL_RE = /^[A-Za-z_][A-Za-z0-9_]*=[\w.:/-]*$/

// ── Bash 规则按段匹配(2026-11-15) ────────────────────────────────────────────
//
// 「额外放行」里的 `Bash(前缀*)` 原来拿**整条命令**做前缀匹配。一条命令通常是几段简单命令
// 用 `&&`/`;`/`|` 串起来的,于是:
//   · 放得太宽 —— `Bash(cd*)` 放行 `cd /repo && git push --force`、`cdk destroy`;
//     `Bash(git commit*)` 放行 `git commit -m x && git push`;
//   · 记得太窄 —— 「永久允许」只记第一个词,`git add -A && git commit` 记成 `Bash(git add*)`,
//     下一条 `git commit` 照样弹卡(真实语料里一半以上的命令第一个词是 `cd`)。
// 现在的语义:
//   ① 用 bash-segments 把命令拆成简单命令段(命令替换 / 子 shell 里的也算);拆不了 → 只有
//      不带参数的 `Bash` 规则能放行(fail-closed 到「问」)。
//   ② **每一段**都要被某条规则覆盖。只做导航的段(`cd`)、几种只读、不执行参数的过滤器
//      (`head`/`grep`/`wc` …,不带写文件的重定向)和给脚本自己变量的纯赋值(`n=0`、`f=$(…)`,
//      全大写多字母的名字不算 —— 可能是继承来的环境变量)不需要规则 —— 它们只能跟着一条已被
//      批准的命令一起跑;整条命令只有这些段时,其中**一段**被规则覆盖就行(卡片问的就是它们,
//      见 coverageTarget)。
//   ③ 前缀落在词边界上:`cd*` 不再命中 `cdk`,`rm*` 不命中 `rmdir`(前缀以字母数字结尾时,
//      后面紧跟的不能是字母/下划线;数字、`.`、`-` 可以 —— `python*` 照样命中 `python3`)。
//   ④ 不可逆的段(推送 / 部署 / 递归强删,判定同 describeBash)只认**前缀本身就是这类操作**
//      的规则(手写的 `Bash(git push*)`)或不带参数的 `Bash`。`Bash(timeout*)`、`Bash(ssh*)`
//      这种「包一层」的规则不会顺带放行里面的 `git push`。
//   ⑤ 「永不允许」:老的整条前缀匹配 **或** 任何一段命中,只会比原来更严。

export type BashCategory = 'install' | 'deploy' | 'push' | 'rmrf' | 'commit' | 'build' | 'generic'
export const IRREVERSIBLE_BASH: ReadonlySet<BashCategory> = new Set<BashCategory>(['deploy', 'push', 'rmrf'])

// 和 describeBash 原来那几条判得一模一样(整条文本的老判定还在用它们);逐段判定时喂的是小写文本。
const PM_WORD = /\b(?:npm|pnpm|yarn|bun)\b/g
const INSTALL_WORD = /\b(?:install|add|ci)\b/g
const RUN_WORD = /\brun\b/g
const BUILD_WORD = /\bbuild\b/g
const BUILD_TOOL_WORD = /\b(?:vite|tsc|webpack|next)\b/g
/** 不跨行:正则里 `.` 不匹配的那四个字符。 */
const LINE_BREAK = /[\n\r\u2028\u2029]/

/**
 * 同一行里依次出现 parts[0]、parts[1] … —— 正则 `A.*B.*C` 的线性版。原来就写成
 * `/\b(npm|…)\b.*\b(install|…)\b/`,匹配失败时是平方:每个 `npm` 都把 `.*` 推到行尾再一路回溯,
 * 一条 200KB、满是 `npm run build` 的命令能把主进程卡住 20 秒(逐段判定又多跑了几遍)。
 * 每一步取**最靠前**的那个就够:各 part 都是整词,不同位置的匹配互不重叠,前面的接得上的后面也接得上。
 * 和原来那几条正则在语料 + 随机串上逐条比过。
 */
function inOrderOnLine(text: string, parts: readonly RegExp[]): boolean {
  return text.split(LINE_BREAK).some((line) => inOrder(line, parts))
}

/**
 * `text` 里依次出现 parts[0]、parts[1] …(每个取上一个结尾之后最靠前的那个)。parts 必须带 `g`,
 * 不能匹配空串。`A[^|]*B[^|]*C` 这类正则的线性版:先按 `|` 切开,每片调一次。
 */
export function inOrder(text: string, parts: readonly RegExp[]): boolean {
  let pos = 0
  for (const re of parts) {
    re.lastIndex = pos
    const m = re.exec(text)
    if (!m) return false
    pos = m.index + m[0].length
  }
  return true
}
export const isInstallText = (t: string): boolean => inOrderOnLine(t, [PM_WORD, INSTALL_WORD])
export const isBuildText = (t: string): boolean =>
  inOrderOnLine(t, [PM_WORD, RUN_WORD, BUILD_WORD]) || inOrderOnLine(t, [BUILD_TOOL_WORD, BUILD_WORD])
export const INSTALL_I_RE = /\b(npm|pnpm|yarn|bun)\s+i\b/
export const DEPLOY_RE = /\b(vercel|netlify|gh-pages|surge)\b|\bnpm\s+publish\b|\bdeploy\b/
export const PUSH_RE = /\bgit\s+push\b/
export const COMMIT_RE = /\bgit\s+commit\b/
/** 段首就是包管理器的安装子命令:后面的东西只是包名(`npm i -D vercel` 不是部署)。 */
const INSTALL_HEAD_RE = /^(?:npm|pnpm|yarn|bun) (?:install|add|ci|i)(?: |$)/
/**
 * 逐段判定额外认的写法(整条文本的老判定不用,免得改动老误报的面):主命令和子命令之间只夹着
 * 选项 —— `git -C /r push`、`git --no-pager push`、`git -c a=b push`、`npm --registry x publish`;
 * 以及 npm 以外的包管理器发布(`pnpm`/`yarn`/`bun publish`)。选项后面可以跟一个不以 `-` 开头的参数。
 *
 * 按词扫,线性。⚠️ 别换回等价的正则 `\bgit(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+push\b`:它在
 * `git -a git -a …` 上是平方级(实测 70KB 一秒、350KB 二十四秒),而这条判定在主进程里同步跑。
 * 线性的依据:扫描从某个 `git` 出发时被当成选项参数吞掉的后续 `git`,从它自己出发也会得到同样的
 * 结果(两种起点之后的状态都是「后面不能再跟参数」),所以可以直接跳过。
 */
function hasSubcommand(text: string, mains: ReadonlySet<string>, sub: string): boolean {
  const toks = text.split(/[\s;&|()`]+/)
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (!mains.has(t.slice(t.lastIndexOf('/') + 1))) continue
    let j = i + 1
    let argOk = false
    for (; j < toks.length; j++) {
      const u = toks[j]
      if (u === sub) return true
      // `$x` 展开成什么不知道:可能是空(不带引号的空变量连词都不剩)、可能是个选项 —— 当选项跳过
      // (`git $x push`)。只会多判。
      if (u.startsWith('-') || u.startsWith('$')) argOk = true
      else if (argOk) argOk = false
      else break
    }
    i = j - 1
  }
  return false
}
const GIT_MAIN: ReadonlySet<string> = new Set(['git'])
const PM_MAIN: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])
/** 一段里任何位置出现的递归强删 —— `timeout 5 rm -rf x`、`xargs rm -rf`、`bash -c 'rm -rf x'`。 */
const RM_ANYWHERE_RE = /(?:^|[\s;&|(`'"=])(?:[\w./~-]*\/)?rm\s+([^;&|\n]*)/g

function rmRecursiveForceAnywhere(text: string): boolean {
  for (const m of text.matchAll(RM_ANYWHERE_RE)) if (rmArgs(m[1] ?? '').recursiveForce) return true
  return false
}

/** 只导航、不做事的段。 */
const NAV_COMMANDS: ReadonlySet<string> = new Set(['cd', 'pushd', 'popd'])
/**
 * 不改任何状态、也不会把参数当命令执行的段(前提:没有写文件的重定向)。
 * 刻意**不收**:`sed`(`-i` 改文件、GNU 的 `e` 执行命令)、`awk`(`system()`)、`find`
 * (`-delete`/`-exec`)、`xargs`、`tee`、`rg`(`--pre` 执行命令)、`hostname`(带参数会改主机名)、
 * `read`(`read PATH < f` 和 `PATH=…` 一样改掉后面每个程序的环境;真实语料里一共 5 次,不值得
 * 为它解析选项)。收了的几个里,参数能让它越界的(`printf -v`、`sort -o`、`test -v` …)见
 * neutralArgsUnsafe;任何命令里会把变量值当代码求值的展开见 evaluatesVariableText。
 * ⚠️ 加新命令之前先查它的**每个**选项(含 GNU 长选项缩写)会不会写文件 / 执行程序 / 给变量赋值。
 */
const NEUTRAL_COMMANDS: ReadonlySet<string> = new Set([
  'true', 'false', ':', 'break', 'continue', 'exit', 'return', 'wait', 'sleep',
  '[', '[[', 'test',
  'echo', 'printf', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'cut', 'tr', 'sort', 'uniq', 'nl', 'seq', 'jq',
  'ls', 'pwd', 'basename', 'dirname', 'which', 'date', 'stat', 'du', 'df', 'uname', 'whoami', 'id'
])
/** heredoc 正文只是数据的命令(正文不进不可逆扫描,免得提交说明里写了 "git push" 就把提交判成推送)。 */
const DATA_HEREDOC_HEADS: ReadonlySet<string> = new Set(['cat', 'tee', 'git', 'head', 'tail', 'wc', 'grep', 'sort', 'jq'])

/** 跳过从 `i` 开始的一段引号(`'…'`、`$'…'`、`"…"`),返回收尾引号的下标;没收尾 → -1。 */
function skipQuoted(t: string, i: number): number {
  if (t[i] === "'") return t.indexOf("'", i + 1)
  const close = t[i] === '"' ? '"' : "'"
  for (let j = t[i] === '"' ? i + 1 : i + 2; j < t.length; j++) {
    if (t[j] === '\\') j++
    else if (t[j] === close) return j
  }
  return -1
}

/**
 * 有没有写文件的重定向(目标是 `/dev/null` 或 `&N`/`&-` 的不算)。按 shell 的规则扫:引号里的 `>` 是
 * 字面;引号外的 `>` 不管粘在哪个词上都是重定向 —— `echo x>package.json`、`cat key>/dev/tcp/…`
 * (2026-11-15 之前只认独立成词的 `>`,粘着写的整个漏掉)。`<>`(读写打开)也算写。
 * `[[ a > b ]]` 里的比较号会被当成重定向 —— 只会多判。没收尾的引号同样按「写」算。
 */
function writesFileViaRedirect(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === "'" || c === '"' || (c === '$' && value[i + 1] === "'")) {
      const end = skipQuoted(value, i)
      if (end === -1) return true
      i = end
      continue
    }
    if (c !== '>') continue
    let j = i + 1
    if (value[j] === '>' || value[j] === '|') j++
    const dup = value[j] === '&'
    if (dup) j++
    while (value[j] === ' ') j++
    let k = j
    while (k < value.length && !/[\s;&|<>]/.test(value[k])) k++
    const target = value.slice(j, k)
    if (dup ? /^(\d+|-)$/.test(target) : target === '/dev/null') {
      i = k - 1
      continue
    }
    return true
  }
  return false
}

/** 一个 shell 词:`bare` 去掉了引号和反斜杠;`dyn` 里有展开;`splits` 有**引号外**的展开(会被拆成好几个词)。 */
interface ShellWord {
  raw: string
  bare: string
  dyn: boolean
  splits: boolean
}

/**
 * 按 shell 的引号规则切词(只为判几种命令的参数,不求精确)。`$?`、`$#`、`$$`、`$!`、`$-`、`$0`–`$9`
 * 展开出来只会是数字 / 字母,不当成展开。
 */
function shellWords(text: string): ShellWord[] {
  const out: ShellWord[] = []
  let w: ShellWord = { raw: '', bare: '', dyn: false, splits: false }
  let started = false
  const push = (): void => {
    if (started) out.push(w)
    w = { raw: '', bare: '', dyn: false, splits: false }
    started = false
  }
  const expands = (k: number): boolean => text[k] === '`' || (text[k] === '$' && /[A-Za-z_{([]/.test(text[k + 1] ?? ''))
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === ' ' || c === '\t' || c === '\n') {
      push()
      continue
    }
    started = true
    if (c === '\\') {
      w.raw += c + (text[i + 1] ?? '')
      w.bare += text[i + 1] ?? ''
      i++
      continue
    }
    if (c === "'" || c === '"' || (c === '$' && text[i + 1] === "'")) {
      let end = skipQuoted(text, i)
      if (end === -1) end = text.length - 1
      const body = text.slice(i, end + 1)
      if (c === '$') w.dyn = true // `$'\x2dv'` 就是 `-v`
      for (let k = i; k <= end; k++) if (c === '"' && expands(k)) w.dyn = true
      w.raw += body
      w.bare += body.replace(/^\$?['"]|['"]$/g, '').replace(/\\/g, '')
      i = end
      continue
    }
    if (expands(i)) {
      w.dyn = true
      w.splits = true
    }
    w.raw += c
    w.bare += c
  }
  push()
  return out
}

/**
 * `${…}` 里只读值、不求值的写法:`${x}`、`${#x}`、`${1}`、`${x:-默认}`、`${x%.*}`、`${x//a/b}`、`${x^^}` ……
 * 数组下标只放过纯数字和 `@`/`*`(`${PIPESTATUS[0]}`、`${a[@]}`、`${#a[*]}`);`${a[i]}` 的下标是算术,
 * 会把 i 的值再求值一遍(bash 5.2 实测)。
 * 只匹配「名字 + 运算符」这个头(sticky);带运算符的还要求后面某处有 `}`。不把操作数一起匹配进来,
 * 是为了 `${x:-${x:-${x:-…}}}` 这种嵌套不变成平方级 —— 操作数里的 `${` 会在自己的位置上再判一次。
 */
const PLAIN_BRACE_HEAD_RE =
  /\$\{(?:#?(?:[a-z_][a-z0-9_]*(?:\[(?:[0-9]+|[@*])\])?|[0-9]+|[@*#?$!-])\}|[a-z_][a-z0-9_]*(?:\[(?:[0-9]+|[@*])\])?(?::?[-+?]|##?|%%?|\/[/#%]?|\^\^?|,,?))/y

/**
 * 会把**变量的值**当代码再求值一遍的写法。bash 5.2 实测:`x='a[$(cmd)]'` 之后,`$((x))`、`$[x]`、
 * `${a[x]}`、`${PATH:x}`(偏移是算术)、`${!x}`(间接)、`${y@P}`(提示符展开)都会执行 cmd。值可以来自
 * 同一条命令里的任何地方(`x=$(cat 文件)` 读进来的也算),所以只能在「用」的这一头拦。
 * 放过的:只有数字和运算符的 `$((…))`(`$((1+2))`)和 {@link PLAIN_BRACE_HEAD_RE} 那几种不求值的 `${…}`。
 * 引号不看 —— `'$((x))'` 也算,只会多判。线性:`$((` 的体不含 `$`(含就直接判「会」),各段互不重叠。
 */
function evaluatesVariableText(text: string): boolean {
  const t = text.toLowerCase()
  const lastClose = t.lastIndexOf('}')
  for (let i = t.indexOf('$'); i !== -1; i = t.indexOf('$', i + 1)) {
    const n = t[i + 1]
    if (n === '[') return true // 老式算术 `$[…]`,几乎没人写
    if (n === '(' && t[i + 2] === '(') {
      let depth = 0
      let k = i + 2
      for (; k < t.length; k++) {
        const ch = t[k]
        if (ch === '(') depth++
        else if (ch === ')' && --depth === 0) break
        else if (/[a-z_$`]/.test(ch)) return true
      }
      if (k >= t.length) return true
      i = k
    } else if (n === '{') {
      PLAIN_BRACE_HEAD_RE.lastIndex = i
      const m = PLAIN_BRACE_HEAD_RE.exec(t)
      if (!m || (!m[0].endsWith('}') && lastClose < i)) return true
    }
  }
  return false
}

/** `test`/`[`/`[[` 里会去求值的那几种:`-v`/`-R`(变量名带下标)、`[[ ]]` 里的算术比较。 */
const TEST_EVAL_OPS: ReadonlySet<string> = new Set(['-v', '-R'])
const ARITH_CMP_OPS: ReadonlySet<string> = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge'])

/**
 * 这几个「中性」命令的参数会不会让它做中性以外的事。参数里的展开(`$x`)会变成任何选项,所以
 * 对选项敏感的命令一律按「会」算;GNU 长选项可以缩写(`sort --com=…` 就是 `--compress-program`)。
 */
function neutralArgsUnsafe(head: string, args: ShellWord[]): boolean {
  switch (head) {
    case 'sort': // `-o`/`--output` 写文件,`--compress-program` 执行程序
      return args.some((a) => a.dyn || /^--[co]/.test(a.bare) || /^-[^-]*o/.test(a.bare))
    case 'date': // `-s`/`--set` 改系统时间
      return args.some((a) => a.dyn || /^--s/.test(a.bare) || /^-[^-]*s/.test(a.bare))
    case 'uniq': // `uniq 输入 输出` 写第二个参数
      return args.some((a) => a.dyn) || args.filter((a) => a.bare === '-' || !a.bare.startsWith('-')).length > 1
    case 'printf': {
      // `printf -v PATH …` 给变量赋值(同 read)。选项只认格式串之前的,所以只看第一个参数 ——
      // 它得是写死的、不以 `-` 开头(`-""v`、`$'-v'`、`$v` 都会变成 -v)。
      const first = args[0]
      return first !== undefined && (first.dyn || first.bare.startsWith('-'))
    }
    case 'test':
    case '[':
      // `-v 'a[$(cmd)]'` 会执行 cmd。引号外的展开会被拆成好几个词,拆出一个 `-v` 就是同一回事。
      return args.some((a) => TEST_EVAL_OPS.has(a.bare) || a.splits)
    case '[[':
      // `[[ ]]` 不拆词,但算术比较两边都按算术求值(`[[ x -eq 1 ]]` 就会求 x 的值)。
      return args.some((a) => TEST_EVAL_OPS.has(a.raw) || ARITH_CMP_OPS.has(a.raw))
    default:
      return false
  }
}

/**
 * 脚本自己的变量名:有小写字母,或者只有一个字母。继承来的环境变量按惯例全大写多字母
 * (`PATH`、`NODE_OPTIONS`、`GIT_SSH_COMMAND` …)—— 给已导出的变量赋值,它仍然是导出的,
 * 会改掉后面每个程序的行为(`PATH=/tmp/x:$PATH; git status` 让 `Bash(git status*)` 跑任意程序)。
 * 小写里的例外是代理变量和 npm 的配置变量,它们按惯例就是小写导出的。
 */
function isScriptLocalVarName(name: string): boolean {
  if (/_proxy$/i.test(name) || /^npm_config_/i.test(name)) return false
  return /^[A-Za-z]$/.test(name) || /[a-z]/.test(name)
}

/** 整段只是给脚本自己的变量赋值(`n=0`、`f=$(…)`):本身不跑任何程序;`$(…)` 里的命令另算一段。 */
function isLocalAssignmentOnly(text: string): boolean {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .every((t) => {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(t)
      return m !== null && isScriptLocalVarName(m[1])
    })
}

/**
 * 这一段能不能不要规则、跟着别的段一起跑。`expanding` 是挂在这一段上、定界符不带引号的 heredoc 正文
 * (shell 会展开它们,见 BashSegment.expanding)。
 */
function isNeutralSegment(value: string, head: string, text: string, expanding: readonly string[]): boolean {
  if (writesFileViaRedirect(value)) return false
  if (evaluatesVariableText(value) || expanding.some(evaluatesVariableText)) return false
  if (isLocalAssignmentOnly(text)) return true
  if (!NAV_COMMANDS.has(head) && !NEUTRAL_COMMANDS.has(head)) return false
  return !neutralArgsUnsafe(head, shellWords(text).slice(1))
}

/**
 * 一段命令属于哪一类。`value`/`scan` 是小写文本(`scan` = 段文本加上会被执行的 heredoc 正文),
 * `text` 是原大小写的段文本。
 * 不可逆的几类先判(除非段首就是包管理器安装:`npm i -D vercel` 不是部署),随处搜、宁多勿少;
 * 带 allowKey 的三类反过来,**只认段首**,见 keyedCategory。
 */
function segmentCategory(value: string, scan: string, text: string): BashCategory {
  if (INSTALL_HEAD_RE.test(value)) return 'install'
  return irreversibleCategory(scan) ?? keyedCategory(text) ?? 'generic'
}

/**
 * 文本里有没有推送 / 部署 / 递归强删(小写文本)。拆不开的整条命令也用它判(见 describeBash)。
 * 原文和拼词还原后的文本(bareText)各看一遍 —— 只会多判,不会少判。
 * ⚠️ 静态判定认不出的:变量间接(`G=git; $G push`、`git pu$x`)、通配、`$'\x70ush'` 这种转义、
 *    git 别名、写进脚本再执行。宽规则(`Bash(git*)`)和「包一层」的规则(`Bash(timeout*)`)本来就
 *    等于「什么都能跑」(`git -c alias.x='!…' x`),按段只挡得住看得见的,见 DECISIONS。
 */
export function irreversibleCategory(scan: string): 'deploy' | 'push' | 'rmrf' | undefined {
  const bare = bareText(scan)
  if (DEPLOY_RE.test(scan) || DEPLOY_RE.test(bare) || hasSubcommand(bare, PM_MAIN, 'publish')) return 'deploy'
  if (PUSH_RE.test(scan) || hasSubcommand(bare, GIT_MAIN, 'push')) return 'push'
  if (rmRecursiveForceAnywhere(scan) || rmRecursiveForceAnywhere(bare)) return 'rmrf'
  return undefined
}

/**
 * shell 拼词用的写法还原成拼出来的词:引号、反斜杠去掉(`"git" push`、`g\it push`);`$'…'`/`$"…"`
 * 的 `$` 去掉;命令替换(段文本里是占位符 `$(…)`,正文里是原文)、`${…}`、空的反引号对按空串读
 * (`git pu$()sh`、`git pu${x}sh`);花括号展开的 `{` `,` `}` 按空格读(`git {push,origin,main}`)。
 * 每个替换都是一遍扫过去,线性。
 */
function bareText(scan: string): string {
  return scan
    .replace(/\$(?=['"])/g, '')
    .replace(/\$\([^()]*\)|``|\$\{[^{}]*\}/g, '')
    .replace(/['"\\]/g, '')
    .replace(/[{},]/g, ' ')
}

const KEYED_PM: ReadonlySet<string> = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const INSTALL_SUBS: ReadonlySet<string> = new Set(['install', 'add', 'ci', 'i'])
const RUN_SUBS: ReadonlySet<string> = new Set(['run', 'run-script'])
const GIT_COMMIT_SUBS: ReadonlySet<string> = new Set(['commit', 'add'])
const BUILD_TOOLS: ReadonlySet<string> = new Set(['vite', 'tsc', 'webpack', 'next'])
/**
 * 子命令前面认得的选项 → 它吃掉后面几个词。只收这几个:不认识的选项不知道吃不吃参数,
 * `git -C commit difftool -x …` 里的 commit 是 `-C` 的参数、跑的是 difftool;
 * `npm --prefix install exec -- …` 跑的是 exec。分不清就不给 allowKey。
 * git 刻意不收 `-c` / `--config-env` / `--exec-path`:能在命令行上塞配置(`-c core.fsmonitor=…`
 * 直接执行命令)。
 */
const GIT_HEAD_OPTIONS: ReadonlyMap<string, number> = new Map([['-C', 1], ['--no-pager', 0], ['-P', 0], ['--no-optional-locks', 0]])
const PM_HEAD_OPTIONS: ReadonlyMap<string, number> = new Map([
  ['--prefix', 1], ['-C', 1], ['--dir', 1], ['--filter', 1], ['-F', 1], ['--cwd', 1], ['-w', 1], ['--workspace', 1],
  ['-s', 0], ['--silent', 0], ['-g', 0], ['--global', 0]
])
/** `npm run` 和脚本名之间认得的选项(都不带参数)。 */
const RUN_FLAGS: ReadonlySet<string> = new Set(['-s', '--silent', '--if-present'])

/** 被 shell 展开以后可能变成好几个词(或别的词)的写法:花括号、变量、命令替换、引号、通配、转义。 */
const EXPANDS_RE = /[{}$`*?[\]'"\\]/

/**
 * 从第二个词起跳过认得的选项,落到子命令上;落点不在 `subs` 里(或碰到不认得的选项)→ -1。
 * 被跳过的选项参数必须是字面的普通词:`git -C {.,-c,core.fsmonitor=…} add` 按空格切是「-C 带一个
 * 参数」,bash 展开后是 `-C . -c core.fsmonitor=…`,把配置塞进来了(第三轮复核实测执行了注入的命令)。
 */
function headSubcommand(words: readonly string[], subs: ReadonlySet<string>, options: ReadonlyMap<string, number>): number {
  let j = 1
  while (j < words.length && words[j].startsWith('-')) {
    const n = options.get(words[j])
    if (n === undefined) return -1
    for (let k = j + 1; k <= j + n; k++) if (k >= words.length || EXPANDS_RE.test(words[k])) return -1
    j += 1 + n
  }
  return j < words.length && subs.has(words[j]) ? j : -1
}

/**
 * 「本次运行始终允许」按类别记(`bash:install` / `bash:git-commit` / `bash:build`),所以类别必须是
 * **这一段跑的那个程序**说了算 —— 段的第一个词就是包管理器 / git / 构建工具(裸命令名,不带路径,
 * 前面不带 `NAME=值`:`GIT_*`、`npm_config_*` 这类环境变量本身就能让它执行别的东西)。按原大小写比:
 * `git -C 目录` 和 `git -c 配置` 只差大小写。
 * 2026-11-15 之前是在整段文本里随处搜:`sh -c '任意命令' git commit`、`python3 -c '…' npm install`
 * 都拿到了 allowKey,用户批过一次真的提交,以后这些就不再问(第二轮对抗复核)。
 * 刻意不管的:被批准的程序自己会跑项目里的代码(git 钩子、package.json 的脚本、vite 配置)——
 * 批「构建」本来就是批「跑项目定义的构建」。
 */
function keyedCategory(text: string): 'install' | 'commit' | 'build' | undefined {
  const words = text.split(' ')
  const head = words[0] ?? ''
  if (KEYED_PM.has(head)) {
    if (headSubcommand(words, INSTALL_SUBS, PM_HEAD_OPTIONS) !== -1) return 'install'
    const run = headSubcommand(words, RUN_SUBS, PM_HEAD_OPTIONS)
    if (run === -1) return undefined
    let k = run + 1
    while (k < words.length && RUN_FLAGS.has(words[k])) k++
    return k < words.length && /\bbuild\b/.test(words[k]) ? 'build' : undefined
  }
  if (head === 'git') return headSubcommand(words, GIT_COMMIT_SUBS, GIT_HEAD_OPTIONS) !== -1 ? 'commit' : undefined
  // `npx vite build`、`npx -y vite build`;npx 别的选项(`-p 包`、`--package=…`)会换掉跑的是哪个包。
  const t = head === 'npx' ? (words[1] === '-y' || words[1] === '--yes' ? 2 : 1) : 0
  if (BUILD_TOOLS.has(words[t] ?? '') && words.slice(t + 1).some((w) => /\bbuild\b/.test(w))) return 'build'
  return undefined
}

export interface BashSeg {
  /** 段文本,原大小写(生成「永久允许」规则用)。 */
  text: string
  /** 小写 —— 规则匹配用。 */
  value: string
  nav: boolean
  /** 整段只是给脚本自己的变量赋值。 */
  assign: boolean
  neutral: boolean
  category: BashCategory
}

export function analyzeBash(command: string): BashSeg[] | null {
  const segs = splitBashSegments(command)
  if (!segs) return null
  return segs.map((s) => {
    const value = s.text.toLowerCase()
    const head = value.split(' ')[0] ?? ''
    const neutral = isNeutralSegment(value, head, s.text, s.expanding)
    const scan =
      s.heredocs.length > 0 && !DATA_HEREDOC_HEADS.has(head) ? `${value}\n${s.heredocs.join('\n').toLowerCase()}` : value
    return {
      text: s.text,
      value,
      nav: neutral && NAV_COMMANDS.has(head),
      assign: neutral && isLocalAssignmentOnly(s.text),
      neutral,
      category: neutral ? 'generic' : segmentCategory(value, scan, s.text)
    }
  })
}

/**
 * 要规则覆盖哪些段、怎么算覆盖:
 *  · 有非中性的段 → 这些段**每一段**都要被覆盖(`all`);
 *  · 整条都是中性段(`ls | head`、`echo "$(date)"`、`cd x`)→ **一段**被覆盖就行(`any`)。候选先取真正
 *    跑程序的段,没有再取纯赋值,最后才是导航。中性段本来就能跟着任何一条被批准的命令一起跑;整条只有
 *    它们的时候还要求每一段各有一条规则,只会让 `ls | head` 在批过 `Bash(ls*)` 之后照样弹卡。
 */
function coverageTarget(segs: BashSeg[]): { need: 'all' | 'any'; segs: BashSeg[] } {
  const real = segs.filter((s) => !s.neutral)
  if (real.length > 0) return { need: 'all', segs: real }
  const run = segs.filter((s) => !s.nav && !s.assign)
  if (run.length > 0) return { need: 'any', segs: run }
  const nonNav = segs.filter((s) => !s.nav)
  return { need: 'any', segs: nonNav.length > 0 ? nonNav : segs }
}

/** `p` 小写;`raw` 是原大小写(空白已折叠)—— 带 `/` 或 `=` 的前缀按它区分大小写比,见 prefixCovers。 */
type BashRule = { kind: 'all' } | { kind: 'prefix'; p: string; raw: string; pathHead: boolean } | { kind: 'exact'; p: string }

/** 一条名单规则对 Bash 意味着什么;和 Bash 无关 → null。语法与 {@link matchesToolRule} 相同。 */
function bashRuleOf(rule: string): BashRule | null {
  const orig = rule.trim()
  const r = orig.toLowerCase()
  if (!r) return null
  const scoped = /^([^()]+)\((.*)\)$/.exec(orig)
  if (!scoped) return matchesToolRule('Bash', r) ? { kind: 'all' } : null
  if (!matchesToolRule('Bash', scoped[1])) return null
  const pat = scoped[2].trim().replace(/\s+/g, ' ')
  if (!pat) return null
  if (!pat.endsWith('*')) return { kind: 'exact', p: pat.toLowerCase() }
  const raw = pat.slice(0, -1)
  // `Bash( *)` 也落在这里:老匹配器同样先 trim 括号里的东西,它从来就等于 `Bash(*)`。
  if (raw === '') return { kind: 'all' }
  // 每条规则算一次,别在 prefixCovers 里每段重算
  return { kind: 'prefix', p: raw.toLowerCase(), raw, pathHead: PATH_HEAD_ONLY_RE.test(raw) }
}

/**
 * 前缀只有命令头(可带 `NAME=值` 前缀),而命令头是一段路径:`./run.sh`、`/usr/bin/ssh`。
 * 赋值词写成 `\S[^\s=]*=` 而不是 `\S+=`:一个词里有好几个 `=` 时,后者每个 `=` 都能断,
 * w 个词就是 m^w 种切法,手写一条 79 字的 `Bash(a=== a=== … x *)` 就能让一次判定卡 1.5 秒
 * (第三轮复核)。现在每个词只在第一个不在开头的 `=` 处断,判定和原式逐条比过一致。
 */
const PATH_HEAD_ONLY_RE = /^(?:\S[^\s=]*=\S*\s)*[^\s=]*\/[^\s=]*$/

/**
 * 前缀落没落在词边界上(见 ③)。两处比老匹配器严:
 *  · 前缀里有 `/` 或 `=`(路径、环境变量)→ 区分大小写:`./Run.sh` 和 `./run.sh` 是两个文件,
 *    `path=…` 和 `PATH=…` 是两个变量 —— 老的整条匹配一律转小写,那时「永久允许」也从不记这两种;
 *  · 前缀就是一个路径头 → 只认整词:`Bash(./run.sh*)` 不放 `./run.sh.evil`、`./run.sh-x`,
 *    `Bash(/usr/bin/ssh*)` 不放 `/usr/bin/ssh-keygen`。
 */
function prefixCovers(rule: { p: string; raw: string; pathHead: boolean }, seg: BashSeg): boolean {
  const cs = /[/=]/.test(rule.raw)
  const subject = cs ? seg.text : seg.value
  const p = cs ? rule.raw : rule.p
  if (!subject.startsWith(p)) return false
  const next = subject[p.length]
  if (next === undefined) return true
  if (rule.pathHead) return next === ' '
  if (!p.endsWith(' ') && gluesWord(subject, p.length)) return false
  return !(/[A-Za-z0-9_]$/.test(p) && /[A-Za-z_]/.test(next))
}

/** 从 `at` 到词尾的这一截。 */
const WORD_REST_RE = /\S*/y
/**
 * 前缀停在一个词的中间,而这个词剩下的部分里有 shell 拼词的东西:引号、反斜杠、`$`、反引号、
 * 花括号、通配。bash 去引号 / 展开之后它们**不产生词边界**:`git diff''tool`、`git diff\tool`、
 * `v=tool; git diff$v`、`git diff{tool,}` 跑的都是 `git difftool`(它的 `-x` 执行任意命令),
 * `git diff?ool` 碰上目录里有个叫 difftool 的文件也一样。看字面的「下一个字符不是字母」认不出这些
 * (2026-11-15 第二轮对抗复核)。宁可回到问。
 */
function gluesWord(subject: string, at: number): boolean {
  WORD_REST_RE.lastIndex = at
  const rest = WORD_REST_RE.exec(subject)?.[0] ?? ''
  return /['"\\$`{}[\]*?]/.test(rest)
}

function ruleCoversSegment(rule: BashRule, seg: BashSeg): boolean {
  if (rule.kind === 'all') return true
  if (rule.kind === 'exact') return seg.value === rule.p
  if (!prefixCovers(rule, seg)) return false
  if (!IRREVERSIBLE_BASH.has(seg.category)) return true
  const p = rule.p.trim()
  return !INSTALL_HEAD_RE.test(p) && irreversibleCategory(p) !== undefined
}

function bashRulesOf(rules: readonly string[] | undefined): BashRule[] {
  if (!Array.isArray(rules)) return []
  const out: BashRule[] = []
  for (const r of rules) {
    const b = typeof r === 'string' ? bashRuleOf(r) : null
    if (b) out.push(b)
  }
  return out
}

/** 「额外放行」名单放不放行这条 Bash 命令(按段,见上面 ①–④)。 */
export function bashAllowedByRules(command: string, rules: readonly string[] | undefined): boolean {
  const parsed = bashRulesOf(rules)
  if (parsed.length === 0) return false
  if (parsed.some((r) => r.kind === 'all')) return true
  const segs = analyzeBash(command)
  if (!segs || segs.length === 0) return false
  const target = coverageTarget(segs)
  const covered = (s: BashSeg): boolean => parsed.some((r) => ruleCoversSegment(r, s))
  return target.need === 'all' ? target.segs.every(covered) : target.segs.some(covered)
}

/** 「永不允许」名单拦不拦这条 Bash 命令:老的整条前缀匹配,或者任何一段命中(见上面 ⑤)。 */
export function bashDeniedByRules(command: string, rules: readonly string[] | undefined): boolean {
  if (!Array.isArray(rules)) return false
  if (matchesAnyToolRule('Bash', rules as string[], command)) return true
  const parsed = bashRulesOf(rules)
  if (parsed.length === 0) return false
  const segs = splitBashSegments(command)
  // 拆不了就退回按分隔符硬切 —— 对「拦」来说多切出几段只会更严。
  const texts = (segs ? segs.map((s) => s.text) : command.split(/\n|;|&&|\|\||\||&/)).map((t) =>
    t.replace(/\s+/g, ' ').trim().toLowerCase()
  )
  return texts.some(
    (v) => v !== '' && parsed.some((r) => r.kind === 'all' || (r.kind === 'exact' ? v === r.p : v.startsWith(r.p)))
  )
}

export function persistRulesFrom(command: string, segs: BashSeg[]): string[] | undefined {
  const target = coverageTarget(segs)
  if (target.segs.length === 0) return undefined
  if (target.need === 'any') {
    // 全是中性段:记一条就够。挑命令名在原文里最先出现的那段 —— `echo "$(date)"` 记 echo 而不是
    // date、`ls | head` 记 ls。这只决定**建议哪一条**;记下的规则覆盖其中一段,就一定放行整条。
    // 位置一遍扫出来(原来在排序比较里对整条命令 indexOf,几千段的命令要卡一秒多)。
    const first = firstWordPositions(command.toLowerCase())
    const keyed = target.segs.map((s) => ({ s, at: first.get(s.value.split(' ')[0] ?? '') ?? Infinity }))
    for (const { s } of keyed.sort((a, b) => a.at - b.at)) {
      const r = bashPersistRule(s.text)
      if (r) return [r]
    }
    return undefined
  }
  const rules = new Set<string>()
  for (const s of target.segs) {
    if (IRREVERSIBLE_BASH.has(s.category)) return undefined
    const r = bashPersistRule(s.text)
    if (!r) return undefined // 有一段写不出规则 → 整条不给按钮:记下来的必须真能放行这条命令
    rules.add(r)
    // 设置里一副名单最多存 MAX_PERM_RULES 条(多的被 coerceRuleList 截掉)—— 一条命令就要这么多,
    // 点了也记不全,不如不给按钮。
    if (rules.size > MAX_PERM_RULES) return undefined
  }
  return [...rules]
}

/** 小写原文里每个词第一次出现的位置。词按 shell 的分隔符和引号、`$` 切。 */
function firstWordPositions(lower: string): Map<string, number> {
  const pos = new Map<string, number>()
  for (const m of lower.matchAll(/[^\s;&|()<>`'"$]+/g)) if (!pos.has(m[0])) pos.set(m[0], m.index)
  return pos
}

/**
 * 一整条 Bash 命令的「永久允许」规则 —— 每一段需要规则的命令各一条(去重)。
 * 拆不了、有一段写不出规则、或者有一段不可逆 → undefined(不给按钮)。
 * 生成出来的规则集合**一定能放行这条命令本身**(测试钉着)。
 */
export function bashPersistRules(command: string): string[] | undefined {
  const segs = analyzeBash(command)
  return segs ? persistRulesFrom(command, segs) : undefined
}
