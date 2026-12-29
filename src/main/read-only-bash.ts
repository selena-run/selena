// ─────────────────────────────────────────────────────────────────────────────
// 只读命令不问就跑(多引擎 Broker 的快放一步)—— 纯函数,无 electron
// ─────────────────────────────────────────────────────────────────────────────
//
// 为什么要它(多引擎方案 §5.7「Codex 下只读命令也弹卡」):Codex 会话用 `approvalPolicy: 'untrusted'`,
// `cat` / `head` / `grep` 这类也来审批;Claude 那边是 CLI 自己放掉的,根本不进 canUseTool。于是同一件事
// 在 Codex 里每条都要点一下。这里给 Selena 模拟模式的引擎(simulateModes)补上这一步。
//
// 判定原则和 edit-mode-bash.ts 一样:**判不准一律 false**(不放 = 多弹一张卡,放错 = 没看过的命令跑了)。
//   · 只认一份固定的命令名单,每个都是「只读文件、只往 stdout 写」的;能写文件 / 能执行别的程序的那几个
//     选项单独拦(find -exec/-delete、sort -o、rg --pre …);GNU 长选项能缩写(`sort --outp=x`),按前缀拦;
//   · 每个不是选项的词都当成路径,必须落在会话目录里(`..` 先归一化)。grep 的模式、tr 的字符集也按路径判 ——
//     它们是相对词,自然「在里面」;以 `/` 开头的模式会被误判成项目外路径,结果只是多弹一张卡;
//   · 词里出现任何 shell 会展开的东西(`$`、反引号、`~`、花括号、方括号、反斜杠)→ 不放;单引号里是字面量,放;
//   · 没加引号、又以通配开头的词(`*`、`*.txt`)不给 rg / sort / find 放:仓库里可以有名叫 `--pre=sh`、`-delete`
//     的文件,展开之后它就是选项(`rg foo *` → `rg foo --pre=sh a.txt` = 把 a.txt 当脚本跑)。前面有目录的
//     (`src/*`)展开出来带着 `src/`,当不成选项;
//   · 重定向只认丢弃输出的那几种(`2>/dev/null`、`2>&1` …),别的 `>` / `<` 一律不放;
//   · 每一段(`|`、`&&`、`;` 切开的)都要过,`$( )` 的体作为独立段也要过,占位符本身带 `$` 所以外层段不放。
// 符号链接不 realpath(同 Write/Edit 的 isInsideCwd 口径);读项目里一个指向外面的链接,和 Read 工具同等对待。
//
// 不放进名单的(都想过):sed(`w` 命令写文件、`e` 执行)、awk(system())、env / printenv、jq(`$ENV` 能读环境变量,
// 都等于把密钥打进对话)、tree(-o 写文件)、file(-C 写 magic 库)、xargs、cd(之后的相对路径基准变了,裸 `cd` 回家目录)。
// **uniq 不放**:第二个位置参数是输出文件。按个数拦拦不住 —— `uniq - .git/config` 里 `-` 是标准输入,
// `uniq *.txt` 展开成几个词这里看不见;两种写法都真的改写过文件。
// **git 也不放**:status / diff / log 会照仓库配置跑外部程序(`core.fsmonitor`、diff 驱动)。edit 模式的自动放行已经
// 不含 `.git/`(permission-core 的 isProtectedPath),但配置还可能是人点了允许的命令、或别的工具写进去的。

import { splitBashSegments } from './bash-segments'
import { isInsideCwd } from './permission-core'

/** 只读、只往 stdout 写的命令。值 = 这个命令额外要拦的选项判定(回 true = 这个选项不放)。 */
const COMMANDS: ReadonlyMap<string, (flag: string) => boolean> = new Map<string, (flag: string) => boolean>([
  ['cat', none],
  ['head', none],
  ['tail', none],
  // --files0-from:要读哪些文件写在另一个文件里,路径判看不到(wc / du / sort 都有)。
  ['wc', (f) => longPrefixOf(f, ['files0-from'])],
  ['ls', none],
  ['stat', none],
  ['du', (f) => longPrefixOf(f, ['files0-from'])],
  ['nl', none],
  ['cut', none],
  ['tr', none],
  ['diff', none],
  ['cmp', none],
  ['comm', none],
  ['pwd', none],
  ['echo', none],
  ['true', none],
  ['basename', none],
  ['dirname', none],
  ['realpath', none],
  ['readlink', none],
  ['which', none],
  ['grep', none],
  ['egrep', none],
  ['fgrep', none],
  // rg --pre / --pre-glob 对每个文件跑一个外部程序;--hostname-bin 跑一个程序拿主机名;-z / --search-zip 调解压程序。
  // rg 的长选项不认缩写;短选项能并写(`-nz`)。
  ['rg', (f) => /^--(pre|pre-glob|hostname-bin|search-zip)(=|$)/.test(f) || /^-[A-Za-z0-9]*z/.test(f)],
  // sort -o / --output 写文件;--compress-program 执行程序;-T / --temporary-directory 往指定目录写临时文件。
  // 短选项可以并写(`-ro out`),含 o / T 就拦;长选项 getopt 认唯一前缀(`--outp=x`),按前缀拦。
  [
    'sort',
    (f) =>
      /^-[A-Za-z0-9]*[oT]/.test(f) ||
      longPrefixOf(f, ['output', 'compress-program', 'temporary-directory', 'files0-from'])
  ],
  // find 的动作里能执行、删除、写文件的;-files0-from 从文件里读起点(同 wc 那条)。
  ['find', (f) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls|files0-from)$/.test(f)]
])

/** 有危险选项的命令:没加引号、以通配开头的词可能展开成选项 → 不放(文件头有例子)。 */
const GLOB_CAN_BE_OPTION: ReadonlySet<string> = new Set(['rg', 'sort', 'find'])

/** 只丢输出、不碰文件的重定向。 */
const HARMLESS_REDIRECTS: ReadonlySet<string> = new Set(['2>/dev/null', '>/dev/null', '1>/dev/null', '&>/dev/null', '2>&1'])

/** 不带引号时一个词里只许出现这些字符(`*` `?` 通配放:展开结果仍在字面前缀那个目录里,`..` 照样被路径判拦)。 */
const PLAIN = /^[A-Za-z0-9._/+@%:,=*?^-]+$/

const DOT_GLOB = /(^|\/)\.[^/]*[*?]/

/** 选项:`-x`、`-abc`、`-n5`、`--long`、`--long=value`(value 另当路径判)。`-f/etc/x` 这种贴着路径的不认。 */
const SHORT_FLAG = /^-[A-Za-z0-9]+$/
const LONG_FLAG = /^--[A-Za-z0-9][A-Za-z0-9-]*(=(.*))?$/

function none(): boolean {
  return false
}

/** `--xx[=v]` 的名字是不是 names 里某一个的前缀(getopt_long 的缩写规则)。 */
function longPrefixOf(flag: string, names: readonly string[]): boolean {
  const m = /^--([^=]+)/.exec(flag)
  if (!m) return false
  return names.some((n) => n.startsWith(m[1]))
}

interface Word {
  /** 去掉引号之后的字面。 */
  text: string
  /** 词头就是没加引号的通配:展开出来的头几个字符由文件名说了算。 */
  globHead: boolean
}

/**
 * 把一段文本切成词,同时去掉引号。认不出 / 带展开的 → null。
 * 单引号:字面量,原样收;双引号:里面出现 `$` 反引号 `\` 就放弃(会展开);不带引号:只许 {@link PLAIN}。
 */
function words(text: string): Word[] | null {
  const out: Word[] = []
  let cur = ''
  let globHead = false
  let inWord = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === ' ') {
      if (inWord) out.push({ text: cur, globHead })
      cur = ''
      globHead = false
      inWord = false
      i++
      continue
    }
    inWord = true
    if (ch === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return null
      cur += text.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      const end = text.indexOf('"', i + 1)
      if (end < 0) return null
      const body = text.slice(i + 1, end)
      if (/[$`\\]/.test(body)) return null
      cur += body
      i = end + 1
      continue
    }
    // 不带引号的一段:读到空格或引号为止,整段过 PLAIN(重定向词另判,见 segmentAllowed)。
    let j = i
    while (j < text.length && text[j] !== ' ' && text[j] !== "'" && text[j] !== '"') j++
    const raw = text.slice(i, j)
    if (!PLAIN.test(raw) && !HARMLESS_REDIRECTS.has(raw)) return null
    // 以点开头的路径段里带通配(`.*`、`.?`):bash 3.2(mac 自带)下会匹配到 `..`,路径判按字面算不出来。
    if (DOT_GLOB.test(raw)) return null
    // `''*` 这种前面垫空引号的,字面还是空的,照样算词头。
    if (cur === '' && /^[*?]/.test(raw)) globHead = true
    cur += raw
    i = j
  }
  if (inWord) out.push({ text: cur, globHead })
  return out
}

function segmentAllowed(text: string, cwd: string): boolean {
  const ws = words(text)
  if (!ws || ws.length === 0) return false
  const cmd = ws[0].text
  const blocked = COMMANDS.get(cmd)
  if (!blocked) return false
  let endOfOptions = false
  for (const { text: w, globHead } of ws.slice(1)) {
    if (globHead && GLOB_CAN_BE_OPTION.has(cmd)) return false
    if (HARMLESS_REDIRECTS.has(w)) continue
    if (w === '-') continue
    if (w === '--' && !endOfOptions) {
      endOfOptions = true
      continue
    }
    if (w.startsWith('-')) {
      // `--` 之后还有横线开头的词:那个 `--` 可能是被前一个选项吃掉的(`rg -e -- --pre=sh x`、`find -name -- -delete`、
      // `sort --random-source -- -o out`),后面的对程序来说照样是选项。
      if (endOfOptions) return false
      const long = LONG_FLAG.exec(w)
      if (!long && !SHORT_FLAG.test(w)) {
        // find 的表达式词(`-name`、`-type`)是 SHORT_FLAG 形状;`-newer` 之类也是。别的怪形状不认。
        return false
      }
      if (blocked(w)) return false
      // `--file=/etc/x` 的值当路径判。
      if (long?.[2] !== undefined && long[2] !== '' && !isInsideCwd(long[2], cwd)) return false
      continue
    }
    // 词里带 `>` `<` 的只可能是没认出来的重定向(PLAIN 不含它们,能到这里的只有 HARMLESS_REDIRECTS,上面已跳过)。
    if (!isInsideCwd(w, cwd)) return false
  }
  return true
}

/** 这条命令是不是「只读、全部落在会话目录里」,能不问就跑。红线、名单、gate 的判断归调用方。 */
export function readOnlyBashAllowed(command: string, cwd: string): boolean {
  if (!command.trim() || !cwd) return false
  const segs = splitBashSegments(command)
  if (!segs || segs.length === 0) return false
  return segs.every((s) => s.heredocs.length === 0 && segmentAllowed(s.text, cwd))
}
