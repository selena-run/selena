// 工具详情弹窗(Bash / MCP 的 OUT)要不要给「渲染」这一档、默认落在哪一档。
//
// 三档:
//   · none   —— 不出「原文 / 渲染」切换,只有原文。非 md 的输出(git diff、rg -n、JSON、
//               ls)硬渲染只会出错,而且错得不像错(`*.ts` 的星号变斜体、diff 的 `-` 变列表),
//               给出这个选项本身就是误导。
//   · weak   —— 出切换,默认「原文」。
//   · strong —— 出切换,默认「渲染」。
//
// ⚠️ 取舍:**宁可漏判,不可误判**。漏判 = 真 md 只能看原文,和改之前一样;误判 = 非 md 的输出
//    一打开就被 markdown 改写了内容。所以单独一个 `#` 标题或 `- ` 列表不算数 —— shell/python
//    注释、YAML、`git log --stat` 里到处都是;真 md 很少只用一种结构。
//
// 纯函数,没有 DOM 依赖,单测在 md-detect.test.ts。

export type MdLevel = 'none' | 'weak' | 'strong'

/** 渲染一份过大的输出既慢又没意义(没人逐字读几万行渲染稿),超过就不给渲染档。 */
const MAX_RENDER_CHARS = 200_000

/**
 * 失败的 Bash 结果开头那行 `Exit code N`(SDK 拼进 tool_result 的)剥出来 —— 它是状态,
 * 不是输出,该进标题栏;留在正文里,渲染档会把它当成第一段话。
 */
export function splitExitCode(out: string): { exitCode: number | null; body: string } {
  const m = /^Exit code (\d+)[ \t]*(?:\r?\n|$)/.exec(out)
  if (!m) return { exitCode: null, body: out }
  return { exitCode: Number(m[1]), body: out.slice(m[0].length).replace(/^(?:[ \t]*\r?\n)+/, '') }
}

/** 命令里提到了 md 文件。 */
const CMD_MD = /\.(?:md|markdown|mdx)\b/i
/** 命令里提到了代码/配置文件 —— 读出来的是代码,代码里的 `#`/`*`/`-` 不是 md 语法。 */
const CMD_CODE =
  /\.(?:[cm]?[jt]sx?|go|py|rs|java|kts?|swift|m|mm|c|h|cc|cpp|hpp|sh|bash|zsh|fish|ya?ml|toml|json|jsonc|ini|conf|css|s[ac]ss|less|html?|xml|sql|rb|php|lua|proto|gradle|lock)\b/i

/**
 * 按**引号外**的 `; | && || 换行` 切段。⚠️ 不能直接 split:awk 脚本 `'NR>=1 && NR<=9'`
 * 里的 `&&` 会把一段命令从中间劈开,`$f` 就跑到一个首词不是 awk 的段里去了。
 */
function splitShell(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (q) {
      if (c === '\\' && q === '"') {
        cur += c + (cmd[i + 1] ?? '')
        i++
        continue
      }
      if (c === q) q = null
      cur += c
      continue
    }
    if (c === "'" || c === '"') {
      q = c
      cur += c
      continue
    }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && cmd[i + 1] === '&')) {
      out.push(cur)
      cur = ''
      if ((c === '|' && cmd[i + 1] === '|') || c === '&') i++
      continue
    }
    cur += c
  }
  out.push(cur)
  return out
}

/** 把文件内容原样(或切一段)吐出来的命令。只有它们读的文件类型才说明得了输出是什么。 */
const READERS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'gawk', 'bat', 'less', 'more', 'nl', 'cut', 'tac', 'grep', 'egrep', 'rg'])

/**
 * 命令读的是 md 还是代码 —— **按段看,只认读文件的那几个命令**。
 *
 * ⚠️ 不能对整条命令做一次正则:`git add docs/x.md && git commit` 不是在读 md;`python3 report.py`
 *    跑出来的常常正是一张 md 表格,不能因为 `.py` 一刀否决。
 * ⚠️ 支持 `f=docs/x.md; awk '…' $f` 这种先赋值再引用的写法(用户报的那条就是)。
 */
export function cmdReads(cmd: string): { md: boolean; code: boolean } {
  const vars = new Map<string, string>()
  let md = false
  let code = false
  for (const raw of splitShell(cmd)) {
    const seg = raw.trim()
    const assign = /^(\w+)=(\S+)$/.exec(seg)
    if (assign) {
      vars.set(assign[1], assign[2].replace(/^['"]|['"]$/g, ''))
      continue
    }
    const first = /^(?:sudo\s+)?(\S+)/.exec(seg)?.[1]
    if (!first || !READERS.has(first.replace(/^.*\//, ''))) continue
    // 把 $f / ${f} 换成赋值时的路径再判扩展名。
    const expanded = seg.replace(/\$\{?(\w+)\}?/g, (m, v: string) => vars.get(v) ?? m)
    if (CMD_MD.test(expanded)) md = true
    else if (CMD_CODE.test(expanded)) code = true
  }
  return { md, code }
}

/** GFM 表格的分隔行:`| --- | :--: |`、`---|---`。至少一列、必须带 `|`。 */
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/
const TABLE_ROW = /^\s*\|.*\|\s*$/

/** 输出里出现了哪几种 md 结构(按种类计,不按次数)。导出给单测和量具用。 */
export function mdKinds(text: string): Set<string> {
  const kinds = new Set<string>()
  const lines = text.split('\n')
  let listLines = 0
  let fence = false
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (/^\s*(?:```|~~~)/.test(l)) {
      // 成对出现才算:单个 ``` 可能只是输出里的一行。
      if (fence) kinds.add('fence')
      fence = !fence
      continue
    }
    if (TABLE_SEP.test(l) && i > 0 && TABLE_ROW.test(lines[i - 1])) kinds.add('table')
    if (/^#{1,6} \S/.test(l)) kinds.add('heading')
    // ⚠️ 正好一个空格再 `* ` 是 JSDoc / C 块注释的续行(` * 说明`),不是列表 —— 不排掉的话,
    //    读任何一段带块注释的 TS/Go 输出都会凑出"列表"这一种结构。
    if (/^\s{0,3}(?:[-*+]|\d{1,3}[.)]) \S/.test(l) && !/^ \* /.test(l)) listLines++
    if (/^> ?\S/.test(l)) kinds.add('quote')
  }
  if (listLines >= 2) kinds.add('list')
  if (/(?:^|[^*\w])\*\*[^*\s](?:[^*\n]*[^*\s])?\*\*(?!\*)/m.test(text)) kinds.add('bold')
  if (/\[[^\]\n]+\]\((?:https?:\/\/|\.{0,2}\/|#)[^)\s]*\)/.test(text)) kinds.add('link')
  return kinds
}

/**
 * 单独出现时也足以说明"这是 md"的结构 —— heading/list/quote 不在里面(见文件头)。
 * ⚠️ bold 也不在:真实会话量出来,只有 `**` 一种结构的 Bash 输出 2339 条,抽样几乎全是代码
 *    注释 / grep 片段里碰巧带的 `**`,不是 md(.selena-out/md-bench.mts,2026-11-18)。
 */
const SELF_EVIDENT = ['table', 'fence', 'link']

/**
 * @param cmd  IN(Bash 的命令;MCP 的参数)。可缺。
 * @param out  OUT,**已剥掉** `Exit code N`(见 splitExitCode)。
 */
export function detectMarkdown(cmd: string | undefined, out: string): MdLevel {
  const text = out.trim()
  if (!text || text.length > MAX_RENDER_CHARS) return 'none'

  // ── 否决:这几类输出里的 md 记号全是巧合 ──
  if (/\x1b\[[0-9;]*[A-Za-z]/.test(text)) return 'none' // ANSI 着色:终端输出
  if (/^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+)/m.test(text)) return 'none' // diff
  if (/^\d+(?:,\d+)?[acd]\d+(?:,\d+)?$/m.test(text)) return 'none' // 经典 diff(`12,14c12`,后面 `<`/`>` 会被当成引用)
  if (/^[[{]/.test(text)) {
    try {
      JSON.parse(text)
      return 'none'
    } catch {
      /* 不是 JSON,接着判 */
    }
  }
  const nonEmpty = text.split('\n').filter((l) => l.trim())
  {
    // ⚠️ 不设最少行数:`grep -n x HANDOFF.md` 只命中两行时同样是片段,不是文档。
    // `path:12:` 是多文件 grep / tsc 报错;`12:` `12-` 是单文件 `grep -n -A/-B`、`nl`、`cat -n`。
    const grepLike = nonEmpty.filter((l) => /^(?:[^\s:|]+:)?\s*\d+[:\-\t]/.test(l)).length
    if (grepLike * 2 > nonEmpty.length) return 'none'
  }
  const reads = cmd ? cmdReads(cmd) : { md: false, code: false }
  const readsMd = reads.md
  if (reads.code && !readsMd) return 'none'

  // ── 计分 ──
  const kinds = mdKinds(text)
  if (kinds.size === 0) return 'none'
  const base: MdLevel =
    (kinds.has('table') && kinds.size >= 2) || kinds.size >= 3
      ? 'strong'
      : kinds.size >= 2 || SELF_EVIDENT.some((k) => kinds.has(k))
        ? 'weak'
        : 'none'
  // 读的是 md 文件 → **往上提一档**,不直接判 strong。
  // ⚠️ 直接判 strong 的那版在真实会话里把 218 条「读 md + 只有一处 **」判成了默认渲染,
  //    抽样多是 grep 出来的零星几行、或循环里混着读了别的文件 —— 渲染零星片段没意义。
  if (readsMd) {
    // 同一条命令里**既读了代码又读了 md**(`head -40 X.swift; cat CLAUDE.md`):输出是两种东西
    // 拼起来的,整段渲染会把代码那半改写掉 —— 给渲染档,但不默认。
    if (reads.code) return 'weak'
    return base === 'none' ? 'weak' : 'strong'
  }
  return base
}
