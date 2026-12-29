// ─────────────────────────────────────────────────────────────────────────────
// Permission policy — the ELECTRON-FREE core.  (M1 / A1)
// ─────────────────────────────────────────────────────────────────────────────
//
// Selena's three-tier policy over the SDK's fixed six-step permission pipeline
// (PreToolUse hooks → deny rules → ask rules → mode → allow rules → canUseTool),
// per 设计文档 §7.2 / ADR #6:
//
//   Tier 1  在沙箱内改文件 / 读     → 自动放行,不打扰
//                                    (`acceptEdits` for cwd edits + allow-list reads)
//   Tier 2  真正危险 / 难撤销        → `canUseTool` 弹大白话确认
//                                    (npm install、越界写、git push、部署、rm -rf、单纯的 sudo…)
//   Tier 3  明确红线                → `PreToolUse` hook 强制拦截(deny)
//                                    (curl|sh、rm -rf / 、sudo 叠加另一条灾难命令等)
//
// sudo/doas 单独降了一级(2026-10-17):裸 sudo(`sudo apt install x`)不再是不可商量的硬拒,
// 而是强制升级成 Tier-2 的「每次都要人工确认」—— 卡片上**没有**「始终允许」/「永久允许」按钮
// (`describeBash` 不给它 allowKey/persistRule),且 settings 里手打的 `Bash(sudo*)` allow 规则
// 对它无效(agent.ts canUseTool 在 allow-list 检查之前就把它摘出来走确认流程)。但 sudo 叠加另一
// 条独立红线(`sudo rm -rf /`、`wget … | sudo bash`)仍然是**不可绕过**的硬拒 —— 见下面
// `isRedlineBash` 里「先查其他红线、sudo/doas 放最后」的顺序,以及 `parseRm` 对 `sudo `/`doas `
// 前缀的识别。秘书(butler-permissions.ts)复用同一个 `isRedlineBash`,但只认 `.blocked`、不认
// `forceAsk`——秘书没有确认弹窗,所以对它来说 sudo 仍然是硬拒,行为不变。
//
// WHY a PreToolUse hook and not just canUseTool/disallowedTools for redlines:
// the hook runs FIRST and its `deny` holds even under permissive modes, whereas
// canUseTool is silently skipped once a call is pre-approved by an allow rule or
// the mode. The hook is therefore the AUTHORITATIVE redline enforcer here; it
// also force-`ask`s recursive-force deletes that `acceptEdits` would otherwise
// auto-approve inside the sandbox. (See 设计文档 §7.2 "两个必须避开的陷阱".)
//
// WHY this file is split out from ./permission (2026-08-23, H4e): everything here is
// PURE — no `electron`, no filesystem, no Selena registry. The ONE coupling the policy
// had to Selena's MCP registry (server name + trust tier, opsModeEnabled) is now an
// INJECTED {@link McpGate}, so the exact same tested safety code runs both in the Electron
// main process (./permission binds the real gate) and in the headless colima VM node
// (no MCP tools → the fail-closed {@link STRICT_GATE}). Duplicating this logic for the VM
// would be far worse than parameterizing one lookup: the redline/describe code is
// security-critical and must never drift between the two surfaces.

import { isAbsolute, relative, resolve, sep } from 'path'
import type { HookCallbackMatcher, HookEvent, HookJSONOutput, Options } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionRules } from '../shared/perm-rules'
import { coercePermRules, emptyPermRules, MAX_MERGED_PERM_RULES } from '../shared/perm-rules'
import type { McpTrustTier } from '../shared/mcp'
import { HOST_EXEC_MCP_SERVER } from '../shared/host-exec'
import { mentionsSudo } from '../shared/sudo-target'
import { splitBashSegments, type BashSegment } from './bash-segments'
import { matchesAnyToolRule } from './tool-rules'
import { selenaToolMeta } from './butler-tools/meta'
import { bashPolicyRedline, bashPolicyNotes } from './bash-policy'
import {
  analyzeBash,
  bashAllowedByRules,
  bashDeniedByRules,
  COMMIT_RE,
  DEPLOY_RE,
  inOrder,
  INSTALL_I_RE,
  IRREVERSIBLE_BASH,
  irreversibleCategory,
  isBuildText,
  isInstallText,
  persistRulesFrom,
  PUSH_RE,
  rmArgs,
  type BashCategory,
  type BashSeg
} from './bash-rules'

// 拆出去的两块(tool-rules / bash-rules)原来就从这里导出,调用方照旧从这里拿。
export { matchesAnyToolRule, matchesToolRule } from './tool-rules'
export { bashAllowedByRules, bashDeniedByRules, bashPersistRule, bashPersistRules } from './bash-rules'

/**
 * The ONLY dependency this policy has on Selena's MCP registry (which lives in ./mcp and
 * loads electron), expressed as an injected interface so the core stays electron-free.
 *  - `serverMeta(server, tool)` → the server's plain-language name + trust tier, or null/undefined
 *    when the registry doesn't recognize it (fail-closed: unknown ⇒ strictest tier).
 *  - `opsModeEnabled()` → whether the user turned on 运维模式 (gates ops-tier MCP tools).
 * On mac, ./permission binds this to the real getMcpServerMeta/opsModeEnabled.
 */
export interface McpGate {
  serverMeta: (server: string, tool: string) => { name: string; trustTier: McpTrustTier } | null | undefined
  opsModeEnabled: () => boolean
  /**
   * 外部集成(integrations/registry)按**工具**判读写:read / local 放行档,write 每次问。
   * 不是集成的 server 回 undefined,走上面的 trustTier 老路。缺省(VM 节点)= 没有集成。
   */
  toolClass?: (server: string, tool: string) => 'read' | 'write' | 'local' | undefined
  /** 集成写工具卡上的人话;回 null 就退回通用文案 + 原始参数。 */
  describeTool?: (server: string, tool: string, input: Record<string, unknown>) => { title: string; summary: string } | null
}

/**
 * Fail-closed default gate: every server is unknown (→ strictest 'ops' tier) and 运维模式 is
 * off. This is EXACTLY the fallback the mac code already applied when a lookup returned null
 * (`meta?.name ?? '外部服务'`, `meta?.trustTier ?? 'ops'`), so an un-gated call behaves like a
 * call about a server the registry doesn't recognize — never more permissive. Used by the
 * colima VM node, which has no MCP tools at all.
 */
export const STRICT_GATE: McpGate = {
  serverMeta: () => null,
  opsModeEnabled: () => false
}

/** Parse an MCP tool id `mcp__<serverKey>__<tool>` → parts (tool may contain `_`). */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null
  const rest = name.slice(5)
  const i = rest.indexOf('__')
  if (i < 0) return null
  return { server: rest.slice(0, i), tool: rest.slice(i + 2) }
}

// ── Redline detection ────────────────────────────────────────────────────────
// Best-effort, coarse safety net. Shell is not truly parseable; anything NOT
// matched here that is still dangerous falls through to the tier-2 canUseTool
// prompt (the user is asked), so a miss here fails SAFE, not open.

/**
 * 红线检查看的文本:原文去掉 `cat` 的 heredoc **数据正文**,外加同一次解析出的段(拆不开 → null)。
 *
 * 为什么要剥(2026-10-17,真实事故):CLAUDE.md 要求提交说明一律走 `git commit -m "$(cat <<'EOF' … EOF)"`。
 * 一条只是**讨论**了危险词的提交说明(比如解释 sudo/doas 改动的那条)被下面的 sudo 文本检查当成真的
 * `sudo`,给一次 `git commit` 弹了确认卡。`cat` 只把 stdin 原样吐出来,正文是数据,不该进扫描。
 *
 * ⚠️ 2026-11-15 改成由分段器给位置。原来是一条正则自己找 `cat <<X` 和结束行,和 bash 判得不一样的地方
 * 都能把**真会执行的命令**剥掉,红线就看不见了(HEAD 上实测:`rm -rf ~` 藏在下面这些写法后面既不硬拦、
 * 危险级别还是普通,「允许所有操作」下直接执行):引号里的 `echo "cat <<EOF"`、结束行宽容(`A;`、
 * 前导空格)、续行拼出来的结束行、`<<'EOF'x`、头那一行 `;` 后面的命令被一起吞掉、
 * `python3 <<B; cat <<A`(先读的是 B 的正文)、第一行就是结束行;不带引号的正文里的 `$( )` 会执行,
 * 原来也被剥了。
 * 现在只剥分段器认出来的 heredoc 正文,位置用分段器在原文里记下的那个(BashSegment.heredocSpans),
 * 并且:段文本以 `cat <<` 开头(和原来那条正则的范围一样 —— `cat > f <<EOF` 原来不剥,现在也不剥,
 * 危险级别不比原来松);定界符带引号,或者正文里没有 `$(`、`$[`、反引号。拆不开 → 不剥:宁可让提交
 * 说明里的 sudo 多弹一张卡。
 * 交给解释器的正文(`bash <<'EOF'`、`python3 <<EOF`)照旧整段扫描 —— 它们真会被执行。
 *
 * ⚠️ 第三轮复核(同日)又补了两道:
 * - 剥的位置全靠分段器和 bash 对正文起止的判断一致。分段器错开过五次(子 shell 里换行、定界符后面
 *   跟 \r/NBSP、`${x:-\{}`、双引号定界符里的转义、跨行的 `$[`),每一次都把后面真会执行的 rm 剥掉 ——
 *   **段也是同一个分段器给的,rm 那一行进了正文就不在任何段里**,所以硬拦 / 强制问 / 危险级别全跟着丢。
 *   分段器那五处都改成了拆不开;这里再加一道:定界符必须是原来那条正则认的形状(`EOF`/`'EOF'`/`"EOF"`
 *   这类标识符),`<<\EOF`、`<<"7"`、`<<'E-1'` 不剥 —— 将来分段器再错开,影响面也不超出原来。
 * - `cat` 的输出被交给解释器(`cat <<'EOF' | sh`、`eval "$(cat <<…)"`、`bash <(cat <<…)`、
 *   `sh -c "$(cat …)"`、`| xargs …`):正文就是要执行的命令。同一条里只要有一段是解释器 / eval / source /
 *   xargs(第四轮又补了紧贴重定向、带引号 / 展开的命令词、awk / sed / at / ssh 这类,见 feedsExecutor),
 *   整条不剥。原来那条正则也不管这个,是一起补上的老缺口。
 *
 * ⚠️ 第四轮复核:分段器又错开了(续行把 `<<`、`$(`、`${` 拆成两半,反引号里的续行),而且每轮都有新的。
 * 红线于是**按两种读法各判一遍**:这里的,加上老正则的(oldStripView),任一边拦就拦 —— 不比 HEAD 松。
 */
const CAT_HEREDOC_SEG_RE = /^cat <<-? ?(['"]?)[A-Za-z_][A-Za-z0-9_]*\1(?: |$)/
// 名字后面紧贴重定向也算(`| sh>/dev/null`、`| bash<&0`)。`;|&()` 在段文本里只会出现在引号里,不算。
const EXEC_CONSUMER_RE =
  /(?:^|[\s/])(?:sh|bash|zsh|dash|ksh|mksh|fish|eval|source|exec|xargs|python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|osascript|pwsh|tclsh)(?=\s|[<>$]|&>|$)|^\.(?=\s|[<>$]|&>|$)/
// 段首命令词(跳过赋值和 env / nice / timeout 这类包一层的):常见英文词(at、make)只在这个位置算,
// 不像上面那张表在整段里任何位置都算 —— `--title "look at this"` 不该让提交说明整段被扫。
const HEAD_PREFIX = String.raw`^(?:(?:[A-Za-z_][A-Za-z0-9_]*\+?=(?:"[^"]*"|'[^']*'|[^\s"'])*|command|builtin|env|nohup|time|nice|timeout|stdbuf|sudo|doas|exec|-\S*|\d\S*)\s+)*`
const HEAD_CONSUMER_RE = new RegExp(
  HEAD_PREFIX +
    String.raw`(?:` +
    // 命令词带引号 / 反斜杠 / 展开:`"sh"`、`s\h`、`s''h`、`$BASH`、`${SHELL}`、`$l`,以及命令替换的结果
    // 直接当命令跑(`$(cat <<'EOF' …)`,段文本是占位符 `$(…)`)、反引号 —— 看不出跑的是谁,按执行算
    String.raw`[^\s"'\\$\x60=]*["'\\$\x60]` +
    // `command .`、`builtin .`
    String.raw`|\.(?=\s|$)` +
    // 会把 stdin 当程序 / 命令跑的:awk / sed 的 system() 和 e 命令、make -f -、at / batch / crontab、
    // ssh 远端 shell、su、busybox sh、parallel
    String.raw`|(?:\S*\/)?(?:awk|gawk|mawk|nawk|sed|gsed|busybox|make|gmake|parallel|su|at|batch|crontab|ssh)(?=\s|[<>]|&>|$)` +
    String.raw`)`
)

// 同一条里先把正文写成文件(`cat <<'EOF' > x.sh`、`| tee x.sh`),再按路径跑(`./x.sh`、`d/x.sh`)
const PATH_HEAD_RE = new RegExp(HEAD_PREFIX + String.raw`[^\s/]*\/`)

function feedsExecutor(segs: BashSegment[]): boolean {
  if (segs.some((seg) => EXEC_CONSUMER_RE.test(seg.text) || HEAD_CONSUMER_RE.test(seg.text))) return true
  const writesFile = segs.some((seg) => (seg.heredocs.length > 0 && />/.test(seg.text)) || /^tee(?:\s|$)/.test(seg.text))
  return writesFile && segs.some((seg) => PATH_HEAD_RE.test(seg.text))
}

function redlineView(command: string): { text: string; segs: BashSegment[] | null } {
  const segs = splitBashSegments(command)
  if (!segs) return { text: command, segs }
  // 原来只看「自己不带 heredoc 的」段:`| bash 3<<'X'`(heredoc 挂在别的 fd 上,stdin 还是 cat 的输出)就
  // 绕过去了(第四轮复核)。现在任何一段是解释器就整条不剥 —— 代价是 `python3 <<B; cat <<A` 里 A 的正文也扫。
  if (feedsExecutor(segs)) return { text: command, segs }
  const cut: Array<{ start: number; end: number }> = []
  for (const seg of segs) {
    if (seg.heredocs.length !== 1 || !CAT_HEREDOC_SEG_RE.test(seg.text)) continue
    const span = seg.heredocSpans[0]
    if (span && (span.quoted || !/\$[([]|`/.test(seg.heredocs[0] ?? ''))) cut.push(span)
  }
  if (cut.length === 0) return { text: command, segs }
  cut.sort((a, b) => a.start - b.start)
  let text = ''
  let from = 0
  for (const c of cut) {
    text += command.slice(from, c.start)
    from = c.end
  }
  return { text: text + command.slice(from), segs }
}

/**
 * 原来那条正则剥出来的文本(逐字节一样,但是线性的)。红线按两种读法各判一遍,任一边拦就拦。
 *
 * 为什么(第四轮复核,2026-11-15):剥的位置和段都来自分段器,它只要和 bash 在正文起止上错开一处,
 * 真会执行的那一行就同时从剥后文本和所有段里消失。四轮复核每轮都找到新的错开写法(第四轮是续行把
 * `<<` 拆成 `<\⏎<`、反引号里的续行),修一处补一处没有尽头。老正则也会错,但错在别的地方 ——
 * 两边都判,红线至少不比原来松,不管分段器还有没有没找到的错位;也把「老正则正文读短了 / 没有结束行
 * 就不剥 / 一行两个 cat 只剥第一个」这些老正则恰好拦住、新读法放过去的写法一起兜住。
 * 代价:老正则多扫出来的(把提交说明当命令)照旧多弹卡 —— 和原来一样,不比原来多。
 *
 * 原正则 `/\bcat\s+<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=[^A-Za-z0-9_]|$)/g`,
 * 替换成 `cat <<${q}${d}${q}\n${d}`。直接跑它,每个头都往后扫到底找结束行:`cat <<A\n` × 3 万要 2.6 秒。
 * 这里结束行候选按「行首空白后的整个词」先分好桶,每个头只在自己定界符那一桶里往后挪指针。
 * 正则会回溯的地方要照搬:不带引号的定界符找不到结束行时,会退成更短的前缀再找(`<<EOFX` 退成 `EOF`)。
 */
const OLD_CAT_HEAD_RE = /\bcat\s+<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g

function isWordCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

export function oldStripView(command: string): string {
  if (!command.includes('<<')) return command
  // 结束行候选:换行 q 之后跳过 [ \t]*,紧接着的整个 [A-Za-z0-9_]+ 词 → 桶(q 升序)
  const terms = new Map<string, { qs: number[]; ends: number[]; i: number }>()
  for (let q = command.indexOf('\n'); q !== -1; q = command.indexOf('\n', q + 1)) {
    let a = q + 1
    while (command[a] === ' ' || command[a] === '\t') a++
    let b = a
    while (b < command.length && isWordCode(command.charCodeAt(b))) b++
    if (b === a) continue
    const w = command.slice(a, b)
    let bucket = terms.get(w)
    if (!bucket) terms.set(w, (bucket = { qs: [], ends: [], i: 0 }))
    bucket.qs.push(q)
    bucket.ends.push(b)
  }
  const re = new RegExp(OLD_CAT_HEAD_RE)
  let out = ''
  let from = 0
  let nl = -1 // 头后面第一个换行(头只会往后走,缓存住:同一行几万个头不用各扫一遍)
  for (let m = re.exec(command); m; m = re.exec(command)) {
    if (nl < re.lastIndex) nl = command.indexOf('\n', re.lastIndex)
    if (nl === -1) break
    const quote = m[1] ?? ''
    const ident = m[2] ?? ''
    let end = -1
    let delim = ident
    // 带引号的只有一种读法;不带引号的从长到短试前缀(正则的回溯顺序)
    for (let len = ident.length; len >= (quote ? ident.length : 1); len--) {
      const bucket = terms.get(ident.slice(0, len))
      if (!bucket) continue
      while (bucket.i < bucket.qs.length && bucket.qs[bucket.i] <= nl) bucket.i++
      if (bucket.i < bucket.qs.length) {
        end = bucket.ends[bucket.i]
        delim = ident.slice(0, len)
        break
      }
    }
    if (end === -1) {
      re.lastIndex = m.index + 1
      continue
    }
    out += command.slice(from, m.index) + `cat <<${quote}${delim}${quote}\n${delim}`
    from = end
    re.lastIndex = end
  }
  return out + command.slice(from)
}

const CATASTROPHIC_RM_TARGETS = new Set([
  '/', '/*', '~', '~/', '.', './', '..', '../', '*', '$HOME', '${HOME}'
])

function stripQuotes(t: string): string {
  return t.replace(/^["']|["']$/g, '')
}

function isCatastrophicTarget(raw: string): boolean {
  const t = stripQuotes(raw)
  if (CATASTROPHIC_RM_TARGETS.has(t)) return true
  // Absolute path into a system / root location.
  if (/^\/(bin|sbin|etc|usr|var|sys|boot|lib|opt|dev|System|Library|Applications|Users)(\/|$)/.test(t)) return true
  if (t === '/') return true
  // Home-anchored wipe.
  if (/^~($|\/)/.test(t) || t.startsWith('$HOME') || t.startsWith('${HOME}')) return true
  return false
}

/** 拆不了的命令里任何位置的 `rm …`(参数截到分隔符 / 右括号 / 反引号为止)。 */
const RM_IN_UNPARSED_RE = /(?:^|[\s;&|(`'"=$])(?:[\w./~-]*\/)?rm\s+([^;&|\n)`]*)/g

/** Best-effort parse of EVERY `rm` invocation in a (possibly chained) command.
 *  Tolerates a leading `sudo `/`doas ` — `sudo rm -rf /` must stay caught HERE (the
 *  catastrophic-target hard block) independent of the separate, waivable bare-sudo
 *  check in {@link isRedlineBash}; without this the two could never both fire and
 *  "sudo rm -rf /" would wrongly fall through to the softer sudo-only treatment.
 *
 *  ⚠️ 2026-11-15:原来只看**第一个** `rm` 就 return —— `rm -f a.log && rm -rf ~` 第一段不是
 *  递归删除,于是整条既不硬拒也不强制确认。现在每一段都看。段的来源是两份的并集:老的
 *  按分隔符硬切(heredoc 交给解释器跑的那种正文也会被切到,`bash <<EOF\nrm -rf /\nEOF`
 *  照旧拦),加上 bash-segments 的真分段(补上 `echo $(rm -rf ~)` 这种藏在命令替换里的)。
 *  真分段拆不了的(`echo $((rm -rf ~); echo)`、`${x:-$(rm -rf ~)}` —— bash 照样会执行里面的
 *  rm)退成「文本里任何位置的 rm」:看不懂的命令按最坏的读法判。
 *  并集只会多判出,不会少判出。 */
function parseRmAll({ text: command, segs }: { text: string; segs: BashSegment[] | null }): Array<{ recursiveForce: boolean; targets: string[] }> {
  const texts = command.split(/\n|;|&&|\|\||\|/)
  if (segs) for (const s of segs) texts.push(s.text)
  else for (const m of command.matchAll(RM_IN_UNPARSED_RE)) texts.push(`rm ${m[1] ?? ''}`)
  const found: Array<{ recursiveForce: boolean; targets: string[] }> = []
  for (const seg of texts) {
    // `[\s\S]*` 不是 `.*`:片段中间留着 \r / U+2028 时,`.*$` 会从首词里的每一个 `/rm` 起扫到它再退回,
    // 平方回溯(`'/rm'×4万 + '\rx'` 要几秒)。bash 也不在 \r 处断词,后面的本来就是 rm 的参数。
    const m = seg.trim().match(/^(?:sudo\s+|doas\s+)?(?:\S*\/)?rm\b([\s\S]*)$/)
    if (m) found.push(rmArgs(m[1]))
  }
  return found
}

/**
 * Tier-3 redline check for a Bash command. `blocked: true` → NEVER run, even if
 * some upstream rule would approve it. `reason` is phrased for the end user.
 */
/**
 * `curl … | sh` — the classic "run whatever the internet hands you" installer.
 *
 * The danger is precise: the PROGRAM ITSELF comes off the network. It does NOT cover
 * piping remote *data* into an interpreter that runs a script written right there in
 * the command (`curl …/weather.json | python3 -c 'import json,sys; …'`) — the code
 * being run is visible in the command, reviewed like any other. The old rule matched
 * on the interpreter name alone and blocked that too; a redline that fires on safe,
 * common calls trains people to stop reading redlines (and this one can't be waived).
 *
 * So: block only when the interpreter would take its program from stdin — no `-c`
 * (inline script), no `-m` (module), no script-file argument. Bare `| bash`, and the
 * explicit `| bash -s -- …` installer form, both still block.
 */
function isNetworkPipeToInterpreter(cmd: string): boolean {
  // 按 `|` 切开逐片看:第 i 片有下载命令、第 i+1 片以解释器开头。原来是一条
  // `\b(curl|…)\b[^|]*\|…` 的正则,每个 curl 都往后扫到下一个 `|`,`curl curl curl …` 就是平方
  // (128KB 卡 3 秒,第二轮对抗复核)。顺带:原来只看第一处匹配,`curl a | python3 -c x; curl b | sh`
  // 判成不拦,现在每一处都看。
  const pieces = cmd.split('|')
  for (let i = 0; i + 1 < pieces.length; i++) {
    if (!NET_FETCH_RE.test(pieces[i])) continue
    const m = PIPE_INTERPRETER_RE.exec(pieces[i + 1])
    if (m && interpreterReadsStdin(interpreterArgs(m[3] ?? ''))) return true
  }
  return false
}

const NET_FETCH_RE = /\b(?:curl|wget|fetch)\b/
// `s`:片里可能带换行(调用处传的是没压空白的原文,换行要留给 interpreterArgs 当分隔符)。
const PIPE_INTERPRETER_RE = /^\s*(sudo\s+)?(sh|bash|zsh|dash|python[0-9.]*|node|ruby|perl)\b(.*)$/s

/**
 * 解释器名后面那截里**属于它自己的参数**:截到第一个命令分隔符(`;` `&` 换行 `)`),再去掉重定向。
 *
 * ⚠️ 原来整截直接交给 interpreterReadsStdin,`curl … | sh; echo x` 的 `;` 被当成「脚本文件参数」⇒ 判成
 *    stdin 只是数据、不拦 —— 光秃秃的 `| sh` 才拦,后面跟任何东西(`&& x`、`2>&1`、`>log`、子 shell 的 `)`)
 *    都漏(12-22 Codex e2e 撞出来的,所有引擎共用这条红线)。分隔符之后是下一条命令,重定向不提供程序,
 *    两者都不能说明「程序不从 stdin 来」。`< 文件` 也一起去掉:那样 stdin 换成了文件,拦下来是往严的方向错。
 */
function interpreterArgs(rest: string): string {
  // 按词过滤而不是全局 replace:`\d*[<>]` 这类不锚定的正则遇上一长串数字是平方回溯(这个文件挨过几轮 ReDoS 复核)。
  const words = (rest.split(/[;&\n)]/)[0] ?? '').trim().split(/\s+/)
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (!w) continue
    const redir = REDIRECT_WORD_RE.exec(w)
    if (!redir) {
      out.push(w)
      continue
    }
    // 只有操作符、目标在下一个词(`> log`、`2> err`):连下一个词一起丢。`2>&1` 的 `&` 已经被上面当分隔符切掉,剩 `2>`。
    if (redir[1] === '') i++
  }
  return out.join(' ')
}
/** 一个以重定向开头的词:`>x`、`>>x`、`2>x`、`<x`、`&>x`;捕获组是操作符后面的目标(可能为空)。 */
const REDIRECT_WORD_RE = /^(?:\d+|&)?(?:>>?|<)&?(.*)$/

/** 解释器自己的参数(到下一个 `|` 为止)说明程序从 stdin 读。 */
function interpreterReadsStdin(rest: string): boolean {
  if (!rest) return true // bare `| bash` → program comes from stdin
  const tokens = rest.split(/\s+/)
  for (const t of tokens) {
    if (t === '--') continue
    // Program supplied inline or as a module → stdin is just data.
    if (t === '-c' || t === '-m' || t === '-e' || t.startsWith('--command')) return false
    if (t === '-s' || t === '-') return true // explicitly "read the script from stdin"
    if (t.startsWith('-')) continue // some other flag (-x, -u, …) — keep looking
    return false // a script FILE argument → stdin is data
  }
  return true // flags only → still reading the program from stdin
}

/**
 * `dd … of=/dev/…`、`chmod … -R … 777 /…`(同一个 `|` 片里依次出现)。原来是 `[^|]*` 连起来的正则,
 * `chmod -R chmod -R …` 回溯成三次方(16KB 卡 7 秒,而且 hook 和 canUseTool 各跑一遍);
 * 现在按 `|` 切开、每片顺序扫一遍(inOrder),判定不变。
 */
const DD_TO_DEVICE = [/\bdd\b/g, /\bof=\/dev\//g]
const CHMOD_OPEN_ROOT = [/\bchmod\b/g, /\s-R\b/g, /\s(?:777|a\+rwx)\s+\//g]

type RedlineVerdict = { blocked: boolean; reason?: string; forceAsk?: boolean }

/**
 * 红线判定 = 核心自己的判定,再加插件贡献的红线(bash-policy.ts,方案 §4.6)。
 *
 * 顺序是刻意的:核心先判,判出**任何**一档(硬拦 / 强制确认)就原样返回,插件连看都看不到;核心说
 * 「不拦」时插件的红线才有机会把它**升**成强制确认。插件能贡献的只有这一个方向 —— 这里没有任何一条
 * 路径能让核心的判定变松。
 */
export function isRedlineBash(rawCommand: string): RedlineVerdict {
  const core = coreRedlineBash(rawCommand)
  if (core.blocked) return core
  const hit = bashPolicyRedline(rawCommand)
  if (!hit) return core
  return { blocked: true, forceAsk: true, reason: `${hit.reason} —— 每次都需要你手动确认后才会执行(规则来自插件「${hit.ownerName}」)。` }
}

function coreRedlineBash(rawCommand: string): RedlineVerdict {
  const view = redlineView(rawCommand)
  const verdict = judgeRedline(view)
  if (verdict.blocked && !verdict.forceAsk) return verdict
  // 老正则的读法再判一遍(见 oldStripView)。段给空:rm 只按分隔符切(和原来一样),不拿「拆不开 → 文本里
  // 任何位置的 rm」那条更宽的兜底去扫老正则没剥的正文 —— 那会比原来多弹卡。
  const old = oldStripView(rawCommand)
  if (old === view.text) return verdict
  const oldVerdict = judgeRedline({ text: old, segs: [] })
  if (oldVerdict.blocked && !oldVerdict.forceAsk) return oldVerdict
  return verdict.blocked ? verdict : oldVerdict
}

function judgeRedline(view: { text: string; segs: BashSegment[] | null }): RedlineVerdict {
  const command = view.text
  const cmd = command.replace(/\s+/g, ' ').trim()
  const pieces = cmd.split('|')

  // These all fire regardless of a `sudo `/`doas ` prefix (substring checks, or — for
  // `parseRm` — an explicit tolerated prefix), so a sudo-elevated catastrophic command is
  // caught HERE and hard-blocked, before the softer bare-sudo check at the bottom runs.
  // 用没压空白的 command:换行是命令分隔符,压成空格后 `| sh⏎echo x` 的 echo 会被当成脚本文件参数。
  if (isNetworkPipeToInterpreter(command))
    return { blocked: true, reason: '这个操作会从网上下载脚本并直接运行,风险太高,Selena 不会执行。' }

  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command))
    return { blocked: true, reason: '检测到会耗尽系统资源的危险命令,已拦截。' }

  if (/\bmkfs(\.\w+)?\b/.test(cmd) || pieces.some((p) => inOrder(p, DD_TO_DEVICE)))
    return { blocked: true, reason: '这个操作会格式化或覆写磁盘,已拦截。' }

  if (/>\s*\/dev\/(sd|nvme|disk|hd)\w*/.test(cmd))
    return { blocked: true, reason: '这个操作会直接写入磁盘设备,已拦截。' }

  if (pieces.some((p) => inOrder(p, CHMOD_OPEN_ROOT)))
    return { blocked: true, reason: '这个操作会危险地放开系统级文件权限,已拦截。' }

  if (parseRmAll(view).some((rm) => rm.recursiveForce && rm.targets.some(isCatastrophicTarget)))
    return { blocked: true, reason: '这个操作会删除系统目录、主目录或整个工作区,已拦截。' }

  // Bare sudo/doas, not combined with any of the above: downgraded to Tier-2 (`forceAsk`) —
  // every call still needs a human to confirm it on the spot, but it's no longer an
  // unconditional refusal. Callers that only check `.blocked` (the butler, which has no
  // confirmation UI) keep treating this as a hard deny; only the main-chat hook/canUseTool
  // read `forceAsk` to route it to a confirmation card instead.
  //
  // 用 `mentionsSudo`(shared/sudo-target.ts)不用手搓的"前面必须是空白"判定
  // (2026-10-20,P5 #19,堵今天的旁路):老判定要求 sudo 前面是空白字符,
  // `<远程启动脚本> host <账户> -c 'sudo x'` 这种 sudo 前面是引号的写法会漏判——于是红线对
  // "远程启动脚本 + sudo" 这整条链路结构性失效,现实中的绕法就是把远端命令塞进 `-c` 的引号里。
  // `mentionsSudo` 把引号/括号也算作词边界,专门是为了堵这个洞(它的 JSDoc 举的例子
  // 就是这一条)。
  if (mentionsSudo(cmd))
    return { blocked: true, forceAsk: true, reason: '这个操作需要管理员权限,风险较高 —— 每次都需要你手动确认后才会执行。' }

  return { blocked: false }
}

/**
 * Tier-2 escalation: a recursive-force delete of ANYTHING should be confirmed by
 * the user, even though `acceptEdits` would auto-approve `rm` inside the sandbox.
 * (Catastrophic targets are already `deny`d by {@link isRedlineBash}.)
 */
export function shouldForceAsk(command: string): boolean {
  const view = redlineView(command)
  if (parseRmAll(view).some((rm) => rm.recursiveForce)) return true
  // 和 isRedlineBash 一样,老正则的读法也判一遍
  const old = oldStripView(command)
  return old !== view.text && parseRmAll({ text: old, segs: [] }).some((rm) => rm.recursiveForce)
}

// ── Friendly, plain-language descriptions ────────────────────────────────────
// UI never shows the raw command as primary text (设计文档 §7.2 / §7.5):
// `summary` is the consequence sentence; `technical` is the opt-in detail.

export interface ToolDescription {
  title: string
  summary: string
  danger: 'normal' | 'irreversible'
  technical: string
  /**
   * A STABLE, narrowly-scoped identity for "always allow this KIND of operation"
   * (「本次运行始终允许」—— lives in memory, dies with the app run).
   *
   * Present for recognized categories ('bash:install', 'write') and — since
   * 2026-09-21 — for external MCP tools, keyed `mcp:<server>:<tool>` so the grant
   * covers EXACTLY the one tool the card described. Still ABSENT for generic/arbitrary
   * Bash (a bare `Bash` key would blanket-approve every future command) and for the
   * host-exec channel. The rationale for opening it to MCP is in {@link describeMcp}.
   *
   * ⚠️ A present allowKey no longer implies `danger === 'normal'` — an ops-tier MCP tool
   * is irreversible AND grantable. Call sites must check the two independently
   * (agent.ts / headless-query-driver.ts both do).
   */
  allowKey?: string
  /**
   * The exact allow-list rule that「永久允许」would write into the user's settings —
   * i.e. the DURABLE counterpart of {@link allowKey} (which only lives for this app
   * run). Present under the same conditions plus argument-scoped Bash: the rule is
   * always as narrow as the call it came from (`WebSearch`, `Bash(curl*)`, the exact
   * `mcp__server__tool`), never a bare `Bash` and never `mcp__server__*`. Absent for
   * irreversible Bash (push/deploy/rm -rf) and for the host-exec channel.
   *
   * Computed in main and carried to the card so the button can say exactly what it
   * will write — the renderer never invents a rule of its own.
   *
   * ⚠️ 2026-11-15 起 Bash 一条命令可能对应**多条**规则(每一段一条,见 `bashPersistRules`):
   * 那时这里是给卡片显示的「、」连接串,**不是**一条能写进设置的规则 —— 写的一律是
   * {@link persistRules}。只有一条时两者相同。
   */
  persistRule?: string
  /**
   * 「永久允许」真正要写进设置的规则(Bash 多段命令时有多条)。缺席 = 就是 `persistRule` 那一条。
   * 写设置的代码一律读 `persistRules ?? [persistRule]`。
   */
  persistRules?: string[]
  /**
   * A compact VS Code-plugin-style one-line digest of the call's salient arguments
   * (e.g. "App.tsx (lines 12-40)"), shown after the tool name in the timeline
   * instead of a raw JSON dump. Purely presentational — absent for tools whose useful
   * detail already shows elsewhere (Bash command → IN box; MCP args → IN box).
   */
  argSummary?: string
  /**
   * 每次都要人点:「额外放行」名单、「允许所有操作」、狂飙模式(session-allow-all)都放不过去,
   * 也不给「始终允许」/「永久允许」。目前只有外部集成的写工具(以用户的身份改外部系统)带它。
   */
  mustAsk?: boolean
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Last path segment of a path (basename), tolerant of trailing slashes and both
 *  separators — for the VS Code-style tool row (`Read App.tsx (lines …)`). */
function baseNameOf(p: string): string {
  const clean = p.replace(/[/\\]+$/, '')
  const i = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return i >= 0 ? clean.slice(i + 1) : clean
}

/** A VS Code-plugin-style one-line digest of a tool call's key arguments, shown after
 *  the tool name in the timeline. Empty string ⇒ no arg subtitle (the row then
 *  shows the model's `description` or the category title). Bash/MCP return '' on
 *  purpose: their command/args already render in the IN box below the row. */
function summarizeArgs(tool: string, input: Record<string, unknown>): string {
  const s = (k: string): string => str(input[k])
  const num = (k: string): number | null => (typeof input[k] === 'number' ? (input[k] as number) : null)
  switch (tool) {
    case 'Read': {
      const name = baseNameOf(s('file_path')) || '(未命名)'
      const off = num('offset')
      const lim = num('limit')
      if (off != null && lim != null) return `${name} (lines ${off}-${off + lim - 1})`
      if (off != null) return `${name} (from line ${off})`
      if (lim != null) return `${name} (first ${lim} lines)`
      return name
    }
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return baseNameOf(s('file_path')) || '(未命名)'
    case 'NotebookEdit':
      return baseNameOf(s('notebook_path')) || '(未命名)'
    case 'Glob': {
      const pat = s('pattern')
      const path = s('path')
      return pat && path ? `${pat} in ${baseNameOf(path)}` : pat
    }
    case 'Grep': {
      const pat = s('pattern')
      const where = s('path') ? baseNameOf(s('path')) : s('glob')
      return pat && where ? `${pat} in ${where}` : pat
    }
    case 'LS':
      return baseNameOf(s('path')) || s('path') || '.'
    case 'WebFetch': {
      const url = s('url')
      try {
        const u = new URL(url)
        return u.pathname && u.pathname !== '/' ? `${u.host}${u.pathname}` : u.host
      } catch {
        return url
      }
    }
    case 'WebSearch':
      return s('query')
    // ⚠️ 设计文档 §4:`ToolInputSchemas` 里这个工具叫 `AgentInput`,但当前
    // harness 暴露的工具名是 `Agent`——`Task` 疑似旧名。两个都留着,别把 'Task' 直接改成
    // 'Agent':万一某个版本的 CLI 两个名字都出现过,删掉一个就是让老版本静默退回「一个操作」。
    case 'Task':
    case 'Agent':
      return s('description') || s('subagent_type')
    // ⚠️ `Skill` 不在 `ToolInputSchemas` 里(技能是动态发现的,SDK 没给它的入参形状定类型)——
    // 防御性地认两种可能的字段名,没有类型系统兜底,别指望 tsc 帮忙挡形状漂移。
    case 'Skill':
      return s('skill') || s('name') || s('command')
    case 'Workflow':
      return s('name') || s('description')
    case 'BashOutput':
    case 'KillShell':
      return s('shell_id') || s('bash_id')
    default:
      return ''
  }
}

/** Human-readable fallback for a tool's raw input (indented, real newlines). */
function prettyJson(input: Record<string, unknown>): string {
  try {
    return JSON.stringify(input, null, 2)
  } catch {
    return String(input)
  }
}

/**
 * 「额外放行」名单放不放行这次调用 —— agent.ts / headless-query-driver.ts 的 canUseTool 共用。
 * Bash 走按段的 {@link bashAllowedByRules};其余工具照旧 {@link matchesAnyToolRule}。
 * `arg` 是 Bash 的命令(或别的工具拿来做参数限定的那个字符串),没有就传 ''。
 */
export function allowListCovers(tool: string, rules: string[] | undefined, arg: string): boolean {
  return tool === 'Bash' ? bashAllowedByRules(arg, rules) : matchesAnyToolRule(tool, rules, arg)
}

/** 「永不允许」名单拦不拦这次调用 —— canUseTool 和 PreToolUse hook 共用。见 {@link allowListCovers}。 */
export function denyListHits(tool: string, rules: string[] | undefined, arg: string): boolean {
  return tool === 'Bash' ? bashDeniedByRules(arg, rules) : matchesAnyToolRule(tool, rules, arg)
}

/** 整条文本的老判定(2026-11-15 之前 describeBash 的分支顺序,原样保留)。 */
function legacyBashCategory(command: string, cmd: string): BashCategory {
  if (isInstallText(cmd) || INSTALL_I_RE.test(cmd)) return 'install'
  if (DEPLOY_RE.test(cmd)) return 'deploy'
  if (PUSH_RE.test(cmd)) return 'push'
  if (COMMIT_RE.test(cmd)) return 'commit'
  if (shouldForceAsk(command)) return 'rmrf'
  if (isBuildText(cmd)) return 'build'
  return 'generic'
}

/** 所有需要规则的段都属于同一个带 allowKey 的类别 → 那个类别。 */
function uniformKeyedCategory(segs: BashSeg[]): 'install' | 'commit' | 'build' | undefined {
  const real = segs.filter((s) => !s.neutral)
  const first = real[0]?.category
  if (first !== 'install' && first !== 'commit' && first !== 'build') return undefined
  return real.every((s) => s.category === first) ? first : undefined
}

/** 核心的描述,再把插件的附加说明(bash-policy.ts)接在 summary 后面 —— 只加话,不动危险级别和放行键。 */
function describeBash(command: string): ToolDescription {
  const d = describeBashCore(command)
  const notes = bashPolicyNotes(command)
  return notes.length ? { ...d, summary: `${d.summary} ${notes.join(' ')}` } : d
}

function describeBashCore(command: string): ToolDescription {
  const cmd = command.replace(/\s+/g, ' ').trim()
  const technical = command

  // sudo/doas, checked FIRST so a command like `sudo npm install x` can't slip through
  // the friendlier "安装依赖" branch below and pick up its allowKey/persistRule — every
  // admin-elevated command gets this irreversible, no-"always allow" treatment regardless
  // of what else it looks like. (Catastrophic sudo combos were already hard-denied earlier,
  // in isRedlineBash — describeBash only ever sees this for the ones that reach canUseTool.)
  //
  // 用 `mentionsSudo` 不用手搓的空白判定(2026-10-20,P5 #19):和 `isRedlineBash` 同一个
  // 理由——`<远程启动脚本> host <账户> -c 'sudo x'` 的 sudo 前面是引号,老判定看不见,会导致
  // `isRedlineBash` 已经判了 `forceAsk: true`,这张卡却读不出"为什么要确认",退化成
  // 下面某条更友好的描述(甚至拿不到 `danger: 'irreversible'`)——两边必须用同一条判定,
  // 不能各判各的。
  if (mentionsSudo(cmd))
    return {
      title: '以管理员权限运行',
      summary: '这条命令会用 sudo/doas 申请系统管理员权限,一旦出错很难撤销 —— 请看清下面这条命令具体要做什么。每次都需要你手动确认,无法设为「此类免问」。',
      danger: 'irreversible',
      technical
    }

  // 插件贡献的红线(方案 §4.6):isRedlineBash 已经因为它判了 forceAsk,卡片得说出是哪条规则、为什么。
  // 只在核心自己没判出不可逆时才轮到它 —— 上面 sudo 那条分支的措辞优先。
  const policy = bashPolicyRedline(cmd)
  if (policy)
    return {
      title: policy.title || '插件要求确认的命令',
      summary: `${policy.reason} —— 这条规则来自插件「${policy.ownerName}」。每次都需要你手动确认,无法设为「此类免问」。`,
      danger: 'irreversible',
      technical
    }

  // 这几条的措辞不假设项目形态(后端/CLI/库/前端都会走到这里)。**命令原文不必塞进
  // summary** —— `technical` 就是它,而权限卡上技术细节
  // 恒展开(overlays.tsx 的 PermissionCard,没有折叠开关),所以 summary 只回答
  // "这一下会怎样、可不可逆",命令由 technical 回答"到底要跑什么"。
  //
  // ⚠️ 2026-11-15:原来是对**整条文本**按「安装 → 部署 → 推送 → 提交 → 强删 → 构建」取第一个
  // 命中的分支,于是 `npm install && git push --force` 落进「安装依赖」—— 普通危险级别、带
  // `bash:install` 的 allowKey,「本次运行始终允许」或「允许所有操作」之后就不再问了。现在危险
  // 级别取**并集**:整条文本的老判定说不可逆、或者任何一段(bash-segments 拆出来的)不可逆,
  // 就是不可逆。并集只会比原来更严,老判定里那些误报(提交说明里写了 deploy)原样保留。
  const segs = analyzeBash(command)
  const legacy = legacyBashCategory(command, cmd)
  // 拆不开的命令(segs 为 null)没有逐段判定,整条文本按段的同一套判法再看一遍 —— 老判定认不出
  // `git "push"`、`git pu$()sh` 这类拼出来的写法(第二轮对抗复核)。拆不开的不给 allowKey、不给永久规则,
  // 剩下的只有危险级别,而「允许所有操作」放行普通级别,所以这里宁可多判。
  const irreversible = IRREVERSIBLE_BASH.has(legacy)
    ? legacy
    : segs
      ? segs.find((s) => IRREVERSIBLE_BASH.has(s.category))?.category
      : irreversibleCategory(command.toLowerCase())
  if (irreversible === 'deploy')
    return { title: '部署 / 发布到外部', summary: '会把产物发布到外部(公网或包仓库)。发出去就公开可见,难以撤销 —— 先看清下面这条命令的目标。', danger: 'irreversible', technical }
  if (irreversible === 'push')
    return { title: '推送到远端', summary: '会把提交推到远端仓库。别人马上就能拉到,难以撤销 —— 下面这条命令里写着推到哪个远端、哪个分支。', danger: 'irreversible', technical }
  if (irreversible === 'rmrf')
    return { title: '删除文件夹', summary: '会删掉一整个文件夹及其中的全部内容。', danger: 'irreversible', technical }

  // 「永久允许」:每一段各一条规则(见 bashPersistRules)。`persistRule` 是给卡片**显示**的那一行,
  // 多条时用「、」连起来;真正写进设置的是 `persistRules`。
  const rules = segs ? persistRulesFrom(command, segs) : undefined
  const persist = rules ? { persistRule: rules.join('、'), persistRules: rules } : {}
  // 「本次运行始终允许」的 allowKey 是一个**类别**,只有当需要规则的每一段都是卡片标题说的那一类
  // 时才给(`cd x && npm install 2>&1 | tail -5` 给;`npm install && python3 x.py` 不给 ——
  // 否则点一次「安装依赖」就顺带放行了以后所有「装依赖 + 任意命令」)。
  const uniform = segs ? uniformKeyedCategory(segs) : undefined
  const keyed = (cat: 'install' | 'commit' | 'build', allowKey: string): { allowKey?: string } =>
    uniform === cat ? { allowKey } : {}

  if (legacy === 'install')
    return { title: '安装依赖', summary: '会按下面这条命令装依赖,可能要几十秒,并会改动 lockfile。', danger: 'normal', technical, ...keyed('install', 'bash:install'), ...persist }

  if (legacy === 'commit')
    return { title: '提交一次改动', summary: '会把已暂存的改动提交到当前分支(只动本地,可以改)。', danger: 'normal', technical, ...keyed('commit', 'bash:git-commit'), ...persist }

  if (legacy === 'build')
    return { title: '打包构建', summary: '会跑一次构建(通常会重写产物目录)。', danger: 'normal', technical, ...keyed('build', 'bash:build'), ...persist }

  // Generic / arbitrary command: reversible-looking but unscoped — NEVER offer the
  // session-wide「始终允许」(no allowKey), or one click would blanket-approve every
  // future command. A DURABLE rule is still offered, because it is argument-scoped:
  // `Bash(curl*)` approves curl and nothing else (redlines still apply on top).
  return { title: '运行一个命令', summary: 'AI 想在你的项目里运行一个命令。', danger: 'normal', technical, ...persist }
}

/** Friendly description for an MCP tool. Fail-closed: unknown server / non-readonly →
 *  irreversible + NO allowKey (never "always allow"), and the card flags it as external. */
// 卡上那句「这一步会动到什么」的几种说法。**按工具实际做的事分**,不按 server 分 —— selena 这一台
// 里读写混住,还有好几件是联网的(IM / 监控 / 代码托管)。2026-12-18 之前所有内置工具共用一句
// 「只影响本机的待办/提醒」,查监控(联网)、建日历会议(改别人的日历)都被说成了本机小事。
/**
 * 宿主执行那三件工具的人话名。
 *
 * 为什么要特判:`selena_host` 是**执行节点自己起的** in-process MCP server,它不在 mac 这侧
 * 的 MCP 注册表里 ⇒ `serverMeta()` 回 null ⇒ 卡上写的是「外部工具 · 外部服务」。那句话三重
 * 不对:它不外部(就是这台 mac)、不是别人的服务(是 Selena 自己的通道)、也没说清她要干嘛。
 *
 * ⚠️ **只换标题和这句话**。危险级别(`irreversible`)和"没有 allowKey"是 §4.2 定下的:
 *    外部 MCP 永不给「始终允许」,而这条通道是在用户的 mac 上跑任意命令 —— 比外部 MCP 更该守着
 *    这条。免答那一路走的是宿主执行自己的豁免表(只跳过第④道门),和这里无关。
 */
const HOST_EXEC_COPY: Record<string, { title: string; summary: (input: Record<string, unknown>) => string }> = {
  run_on_host: {
    title: '在这台 mac 上运行',
    summary: (input) => {
      const cmd = str(input['command'])
      // 命令全文照抄,不截断 —— 同 describeBash 那条纪律:看不全等于不知道自己批了什么。
      return `AI 想在你这台 mac 上跑一条命令:${cmd ? `「${cmd}」` : '(未给命令)'}。代码会先同步到验证镜像里跑,不碰你正在编辑的工作区。`
    }
  },
  check_host_run: {
    title: '查看后台任务',
    summary: () => 'AI 想看一条已经转到后台的命令现在跑到哪儿了(只读,不起新进程)。'
  },
  stop_host_run: {
    title: '停止后台任务',
    summary: () => 'AI 想掐掉一条还在你这台 mac 上跑的命令。'
  }
}

function describeMcp(tool: string, input: Record<string, unknown>, gate: McpGate): ToolDescription {
  const parsed = parseMcpToolName(tool)
  const meta = parsed ? gate.serverMeta(parsed.server, parsed.tool) : null
  // 外部集成(项目管理平台…):按工具分档,不按整台 server。
  //   read / local → normal 档,可以「始终允许」;
  //   write        → irreversible + mustAsk:没有 allowKey / persistRule,「允许所有操作」、
  //                  狂飙模式、手打的放行名单都放不过去 —— 以用户的身份改外部系统,每次都问。
  const integClass = parsed ? gate.toolClass?.(parsed.server, parsed.tool) : undefined
  if (parsed && integClass) {
    const copy = gate.describeTool?.(parsed.server, parsed.tool, input) ?? null
    const name = meta?.name ?? parsed.server
    if (integClass === 'write') {
      return {
        title: copy?.title ?? `${name} · ${parsed.tool}`,
        summary: `${copy?.summary ?? `AI 想以你的身份在「${name}」执行「${parsed.tool}」,会改动那边的数据。`} 这类操作每次都会问你。`,
        danger: 'irreversible',
        technical: prettyJson(input),
        mustAsk: true
      }
    }
    return {
      title: copy?.title ?? `${name} · ${parsed.tool}`,
      summary: copy?.summary ?? `AI 想用「${name}」的「${parsed.tool}」${integClass === 'read' ? '(只读)' : '(只改 Selena 这边)'}。`,
      danger: 'normal',
      technical: prettyJson(input),
      allowKey: `integ:${parsed.server}:${parsed.tool}`,
      persistRule: tool
    }
  }
  const tier = meta?.trustTier ?? 'ops' // unknown → strictest
  const action = parsed?.tool ?? tool
  // Selena's OWN in-process tools (the 秘书 tool layer): reversible local actions on Selena's
  // own data — treat like Selena's native UI actions. Normal danger + an allowKey so the user
  // can「始终允许」. Unlike external MCP, these carry an allowKey ON PURPOSE (they're internal).
  if (tier === 'builtin') {
    // 中文名:「Selena 内置 · <中文名>」一眼就知道是哪件事,「… · <tool_name>」还得在脑子里
    // 翻译一下。缺表项就回落成工具名、说明改成"看技术细节"(不好看,但不会替它编一句)。
    //
    // ⚠️ 前缀**不写「秘书」**(2026-12-18 改)。秘书自己的会话从不弹卡(butler-permissions.ts 文件头),
    //    走到这儿的永远是**主对话**里的 AI 调了这些工具 —— 写「秘书 · …」读起来像在批秘书,批错了人。
    // 文案由工具自己带(butler-tools/meta/<域>.ts)。
    const copy = selenaToolMeta(action)
    const label = copy?.label ?? action
    return {
      title: `Selena 内置 · ${label}`,
      summary: copy
        ? `AI 想用 Selena 内置的「${label}」:${copy.effect}。`
        : `AI 想用 Selena 内置的「${label}」。这个工具还没写说明,具体会做什么请看下面的技术细节。`,
      danger: 'normal',
      technical: prettyJson(input),
      allowKey: `builtin:${parsed?.server ?? 'selena'}:${action}`,
      persistRule: tool
    }
  }
  const note = tier === 'readonly' ? '只读查询' : tier === 'office' ? '会联系或改动外部服务' : '运维/高危外部操作'
  // `''` = 连 `mcp__server__tool` 都没解析出来(畸形工具名)。那种情况下既说不出 key,也不该
  // 给任何放行按钮 —— 下面两处判据都拿它当"不认识"。
  const serverKey = parsed?.server ?? ''
  const isHostExec = serverKey === HOST_EXEC_MCP_SERVER
  const host = isHostExec ? HOST_EXEC_COPY[action] : undefined
  // 注册表认不出这个 server 时,**把 key 说出来**。原先一律写「外部服务」——那四个字读起来像
  // 一个已知的东西,而真相是"Selena 的 MCP 设置里压根没有它,所以按最严档处理"。看不见 key 就
  // 没人修得了它:2026-09-21 排查「几十次授权」时,卡上这四个字正是唯一挡住定位的东西。
  // `selena_host` 除外 —— 那台 server 是执行节点自己起的,mac 侧注册表里没有它是**设计**,
  // 说它"未登记"才是假话(它的三件工具另有 HOST_EXEC_COPY 的人话)。
  const unregistered = !meta && !isHostExec && serverKey !== ''
  const serverName = meta?.name ?? (unregistered ? `未登记的服务(${serverKey})` : '外部服务')
  const hint = unregistered
    ? `⚠️ 设置 → 扩展 → MCP 服务器 里没有登记这个服务(key: ${serverKey}),所以按最严的运维档处理。登记上、并把查询类的档位设成「只读」,这类调用就不会每次都问你。`
    : ''
  // ── 「本次运行始终允许」/「永久允许」──────────────────────────────────────────
  // 2026-09-21 改口。原先这里刻意两个都不给(§4.2 / must-fix M1:"外部 MCP 永不 always-allow"),
  // 理由是一次点击不该 blanket-approve 一整类外部工具。但那条纪律**只挡住了按钮,没挡住事**:
  // 用户在 设置 → 模型 → 额外放行的工具 里手打同一条 `mcp__x__y`,写进的是同一个数组、
  // 走的是同一个 `matchesToolRule`,效果逐字节相同。于是它没有减少任何风险,只是把同一个决定
  // 的成本放大了几十倍 —— 真实后果是人闭着眼连点几十次「允许」,那比给按钮更危险(问了但没被读)。
  //
  // 守住的是**粒度**,不是按钮的有无:
  //  · `persistRule` 恒为**精确工具名**,永远不给 `mcp__server__*` —— 批的就是刚看见的那一个;
  //  · `danger` 不动(office/ops 仍是 irreversible)⇒ ⚠️ 横幅、强制展开的技术细节、"不进批量卡"
  //    (perm-batch 对 irreversible 一条都不合并)全部照旧;
  //  · 「允许所有操作」仍然只覆盖 `danger:'normal'`,ops/office 永远不在它的射程里;
  //  · 运维模式关着时 tier-3 hook 在 canUseTool **之前**就 deny 了 —— 放行名单打不开那扇门。
  //
  // ⛔ 宿主执行通道(`selena_host`)除外:那是在用户的 mac 上跑任意命令,比外部 MCP 更该守住这条。
  //    它自己的卡由控制面(harness/host-exec.ts)发,有自己的一套放行,不走这里。
  const grantable = serverKey !== '' && !isHostExec
  return {
    title: host?.title ?? `外部工具 · ${serverName}`,
    summary: (host ? host.summary(input) : `AI 想通过「${serverName}」执行「${action}」(${note})。`) + (hint ? ` ${hint}` : ''),
    danger: tier === 'readonly' ? 'normal' : 'irreversible',
    technical: prettyJson(input),
    ...(grantable ? { allowKey: `mcp:${serverKey}:${action}`, persistRule: tool } : {})
  }
}

/** Translate a tool call into friendly language for a permission card, plus a compact
 *  VS Code-style `argSummary` for the timeline row. `gate` resolves MCP server
 *  name/tier; defaults to the fail-closed {@link STRICT_GATE} (the VM node's world — no
 *  MCP tools). On mac, ./permission passes Selena's real registry gate. */
export function describeToolCall(
  tool: string,
  input: Record<string, unknown>,
  gate: McpGate = STRICT_GATE
): ToolDescription {
  const base = describeToolCallBase(tool, input, gate)
  const raw = summarizeArgs(tool, input).replace(/\s+/g, ' ').trim()
  const argSummary = raw.length > 120 ? `${raw.slice(0, 120)}…` : raw
  return argSummary ? { ...base, argSummary } : base
}

function describeToolCallBase(tool: string, input: Record<string, unknown>, gate: McpGate): ToolDescription {
  if (tool.startsWith('mcp__')) return describeMcp(tool, input, gate)
  switch (tool) {
    case 'Bash':
      return describeBash(str(input['command']))
    case 'Write':
      return { title: '新建文件', summary: `AI 想新建文件「${str(input['file_path']) || '(未命名)'}」。`, danger: 'normal', technical: str(input['file_path']), allowKey: 'write', persistRule: 'Write' }
    case 'Edit':
    case 'MultiEdit':
      return { title: '修改文件', summary: `AI 想修改文件「${str(input['file_path']) || '(未命名)'}」。`, danger: 'normal', technical: str(input['file_path']), allowKey: 'edit', persistRule: tool }
    case 'Read':
    case 'Glob':
    case 'Grep':
      return { title: '查看文件', summary: 'AI 想查看你项目里的文件。', danger: 'normal', technical: prettyJson(input), persistRule: tool }
    case 'WebFetch':
      return { title: '访问网址', summary: `AI 想访问一个网址获取内容:${str(input['url']) || '(未知)'}。`, danger: 'normal', technical: str(input['url']), allowKey: 'webfetch', persistRule: 'WebFetch' }
    case 'WebSearch':
      return { title: '联网搜索', summary: `AI 想在网上搜索:${str(input['query']) || '(未知)'}。`, danger: 'normal', technical: str(input['query']), allowKey: 'websearch', persistRule: 'WebSearch' }
    case 'AskUserQuestion':
      // Never shown in the permission card (a wizard handles it); this technical
      // only surfaces in tool lines — keep it a concise question list.
      return { title: 'AI 想问你一个问题', summary: 'AI 需要你确认一些细节才能继续。', danger: 'normal', technical: describeQuestions(input) }
    case 'ExitPlanMode':
      // The plan is Markdown — hand it through raw so the card renders it nicely.
      return { title: '查看执行方案', summary: 'AI 已经规划好接下来的步骤,确认后就开始动手。', danger: 'normal', technical: str(input['plan']) || prettyJson(input) }
    // ⚠️ 同 summarizeArgs 那条注释:两个名字都留着,'Task' 可能是旧版本用的名字。
    case 'Task':
    case 'Agent': {
      const desc = str(input['description']) || str(input['subagent_type']) || '一件事'
      return { title: '派一个子代理', summary: `AI 想派一个子代理去做:「${desc}」。`, danger: 'normal', technical: prettyJson(input) }
    }
    case 'Skill': {
      // 不在 ToolInputSchemas 里(技能是动态发现的),字段名防御性地多认几种。
      const name = str(input['skill']) || str(input['name']) || str(input['command']) || '一份技能'
      return { title: '使用技能', summary: `AI 想用「${name}」这份技能。`, danger: 'normal', technical: prettyJson(input) }
    }
    case 'Workflow': {
      const name = str(input['name']) || str(input['description']) || '一套流程'
      return { title: '跑多代理流程', summary: `AI 想启动一套多代理编排:「${name}」—— 会派出多个子代理并行/串行干活。`, danger: 'normal', technical: prettyJson(input) }
    }
    default:
      return { title: '一个操作', summary: `AI 想执行操作「${tool}」。`, danger: 'normal', technical: prettyJson(input) }
  }
}

/** Concise, human list of the questions an AskUserQuestion call is asking. */
function describeQuestions(input: Record<string, unknown>): string {
  const raw = input['questions']
  if (!Array.isArray(raw)) return prettyJson(input)
  const lines = raw
    .map((q) => (q && typeof q === 'object' ? str((q as Record<string, unknown>)['question']) : ''))
    .filter(Boolean)
  return lines.length ? lines.join('\n') : prettyJson(input)
}

// ── The PreToolUse redline hook + the permission-related option block ─────────

function denyHook(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
}
function askHook(reason: string): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }
}

/** Does `filePath` resolve inside the project sandbox `cwd`? (No path → let canUseTool decide.) */
export function isInsideCwd(filePath: string, cwd: string): boolean {
  if (!filePath) return true
  // resolve() normalizes `..` and, for an absolute path, ignores cwd — so this catches
  // both absolute escapes (/tmp/…) and relative traversal (../../). No realpath: the
  // target may not exist yet (Write creates it).
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath)
  const root = resolve(cwd)
  return abs === root || abs.startsWith(root + sep)
}

/** 项目里「改一个字就能让别的程序替你跑命令」的目录。 */
const PROTECTED_DIRS: ReadonlySet<string> = new Set(['.git', '.codex', '.cursor', '.claude'])

/**
 * 路径是不是落在受保护的目录里(按 `cwd` 往下的路径段判,`.git` 本身也算 —— worktree 里它是个文件,
 * 写着真仓库在哪)。编辑模式的自动放行不含这些:`.git/config` 的 `core.fsmonitor`、`.git/hooks`、
 * `.codex/config.toml` 的 MCP、`.cursor/hooks.json`、`.claude/settings.json` 的 hook 都是「写进去、之后别人来
 * 执行」,查一次 git 状态、下次开一段对话就跑了。不管这段对话是哪家引擎:Codex 写的 `.claude` 归 Claude 执行。
 *
 * 例外:`.claude/worktrees/<名>/…` 是另一份工作树,里面是普通源码,不因为外面那层 `.claude` 算进来;
 * 工作树自己的 `.git` / `.claude` 照算。
 *
 * 不分大小写(mac 上 `.GIT` 是同一个目录);先归一化再去掉不显示的字符(HFS+ 比文件名时不看它们)。
 * 只看字面;软链指进来的由碰得到盘的那一层判(fs-core 的 `editLandsClear`)。
 */
export function isProtectedPath(filePath: string, cwd: string): boolean {
  if (!filePath) return false
  const root = resolve(cwd)
  const segs = relative(root, resolve(root, filePath))
    .split(sep)
    .map((s) => s.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase())
  // 后面至少还有 worktrees、名字、里面的一段,才是「工作树里的东西」。
  const inWorktree = (i: number): boolean => segs[i] === '.claude' && segs[i + 1] === 'worktrees' && segs.length > i + 3
  return segs.some((s, i) => PROTECTED_DIRS.has(s) && !inWorktree(i))
}

/**
 * 交给 {@link gateToolCall} 的一次工具调用,**规范形状** = Claude Code 的工具名 + 参数键。
 *
 * 闸只读这几样,别的引擎的驱动把自己的调用翻译成这个形状再交进来(方案
 * 设计文档 §4):
 *
 * | tool | 闸读的参数 | Codex app-server / ACP 里对应的 |
 * |---|---|---|
 * | `Bash` | `command` | `commandExecution` / ACP `execute` |
 * | `Write` / `Edit` / `MultiEdit` | `file_path` | `fileChange`(新建 → Write,其余 → Edit;一个文件一次调用)/ ACP `edit` |
 * | `mcp__<server>__<tool>` | —(按名字查 gate) | `mcpToolCall` / ACP 带 server 的 `other` |
 * | 其它任何名字 | —(只有「永不允许」名单里的纯工具名规则能命中) | |
 *
 * ⚠️ 翻译时宁可落到上面这几个名字,也别发明新名字:一个闸不认识的名字只会被名单的纯名字
 * 规则看见,红线、沙箱边界、MCP 档位一样都不过。
 */
export interface CanonToolCall {
  tool: string
  input: Record<string, unknown>
}

/** {@link gateToolCall} 的结论。`pass` = 闸不管,交给下一层(Claude:SDK 的 mode + canUseTool)。 */
export type GateVerdict = { kind: 'pass' } | { kind: 'deny'; reason: string } | { kind: 'ask'; reason: string }

/**
 * 闸看的名单 = 一副 {@link PermissionRules} + 主进程才有的一个状态。
 *
 * `unreadable`:名单所在的配置文件**存在但读不出来**(坏 JSON / 没权限)时给人看的说明 —— 此时
 * allow/deny 是默认值,用户的「永不允许」到底有哪些不知道。只由 model-config 的
 * `getAgentPermissions` 填,不落盘。刻意不加进 shared 的 `PermissionRules`:那个类型
 * 会生成进手机协议(Proto.swift 的 ButlerPermissions),而这是主进程内部状态。
 *
 * 远程会话:随 `SessionConfig.permissions` 过 wire,节点那头用 {@link coerceGatePerms} 收(0-5 远程那半)。
 */
export type GatePerms = PermissionRules & { unreadable?: string }

/** `unreadable` 那句说明的长度上限(wire 入站 UNTRUSTED,只是给人看的一句话)。 */
const MAX_UNREADABLE_LEN = 500

/**
 * wire 进来的名单兜底:{@link coercePermRules} 之外**保留** `unreadable`(非空字符串才算,截长)。
 * 以前节点那头只过 coercePermRules,把它剥掉了 —— mac 上设置文件坏了时本机会话 fail-closed(本该
 * 放行的改成先问),远程会话却照常放行。
 */
export function coerceGatePerms(raw: unknown): GatePerms {
  const p = coercePermRules(raw, MAX_MERGED_PERM_RULES) // 过 wire 的是几层合好的,别按单层的上限截
  const u = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['unreadable'] : undefined
  return typeof u === 'string' && u.trim() ? { ...p, unreadable: u.slice(0, MAX_UNREADABLE_LEN) } : p
}

const PASS: GateVerdict = { kind: 'pass' }

/**
 * The authoritative tier-3 gate, engine-agnostic. Runs before every tool call, before the
 * mode, and its `deny`/`ask` hold even under permissive modes:
 *  - the user's「永不允许」list;
 *  - Bash: deny catastrophic commands; force-ask bare sudo/doas and recursive deletes.
 *  - Write/Edit/MultiEdit: force-ask writes that resolve OUTSIDE the project dir, so
 *    `acceptEdits` can't silently approve an out-of-sandbox write (e.g. the agent
 *    writing the project to /tmp). DESIGN §7.2: "越界仍会提示".
 *  - MCP: tiers per server / integration tool class (fail-closed for unknown servers).
 *
 * Pure and synchronous: `perms` is read by the caller per call (so editing the lists in
 * settings applies to live sessions). Claude reaches it through the PreToolUse hook
 * ({@link permissionOptions}); other engines call it from their approval handler with a
 * {@link CanonToolCall}. Never weaken it for one engine — MULTI-HARNESS §5.1.
 *
 * `perms.unreadable`(名单文件坏了,「永不允许」有哪些不知道):本来 pass 的一律改成 ask
 * (fail-closed)。这个 ask 和「项目外写文件」那种一样:压过 auto/bypass/edit 模式,零副作用工具
 * 照旧直接放(approval-broker 第 2 步)。deny 与别的 ask 保持原样 —— 红线照拒,不能被它降成
 * "问一下"。不做成全拒:那会把所有会话卡死。理由原样给人看(文件在哪、怎么恢复)。
 */
export function gateToolCall(call: CanonToolCall, cwd: string, perms: GatePerms, gate: McpGate = STRICT_GATE): GateVerdict {
  const v = gateKnownRules(call, cwd, perms, gate)
  return v.kind === 'pass' && perms.unreadable ? { kind: 'ask', reason: perms.unreadable } : v
}

function gateKnownRules(call: CanonToolCall, cwd: string, perms: PermissionRules, gate: McpGate): GateVerdict {
  const { tool, input } = call

  // The user's persistent deny list — FIRST, and here in the hook because a hook `deny`
  // holds under every permission mode (even `bypassPermissions`) and even when some
  // upstream rule pre-approves the call and skips canUseTool. That makes it a real
  // escape hatch, not a suggestion.
  // (Order deny → redline is deliberate; see MODEL-CONFIG-BACKLOG §2/§5. Both refuse,
  // so only the WORDING differs — and "you banned this tool" is the truer reason.)
  // `str(input['command'])` lets argument-scoped rules (`Bash(curl*)`) apply here too;
  // for every other tool it's '' and only plain tool-name rules can match.
  // Bash 按段判(`cd x && rm …` 也会被 `Bash(rm*)` 拦下),见 denyListHits。
  if (tool && denyListHits(tool, perms.deny, str(input['command']))) {
    return { kind: 'deny', reason: `「${tool}」在设置里被你列入了「永不允许」,所以我没有执行。` }
  }

  if (tool === 'Bash') {
    const command = str(input['command'])
    if (!command) return PASS
    const redline = isRedlineBash(command)
    if (redline.blocked) {
      // forceAsk (bare sudo/doas): downgraded to Tier-2 — fall through to canUseTool's
      // confirmation card instead of an outright deny. Everything else stays a hard deny.
      if (redline.forceAsk) return { kind: 'ask', reason: redline.reason ?? '该操作需要你确认。' }
      return { kind: 'deny', reason: redline.reason ?? '该操作被安全策略禁止。' }
    }
    if (shouldForceAsk(command)) return { kind: 'ask', reason: '删除操作需要你确认。' }
    return PASS
  }

  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') {
    if (!isInsideCwd(str(input['file_path']), cwd)) {
      return { kind: 'ask', reason: 'AI 想在你的项目文件夹之外读写文件,需要你确认。' }
    }
  }

  // MCP tools (§4.2): force a confirmation for anything beyond a readonly server —
  // this `ask` holds even under `auto`/`bypass`, so external side-effect / ops tools
  // can never be auto-approved. Unknown server → treated as the strictest (fail-closed).
  if (tool.startsWith('mcp__')) {
    const parsed = parseMcpToolName(tool)
    // 外部集成按工具判:写 → ask(auto/bypass 下也问);读 / 本地 → 照常走 canUseTool。
    const integClass = parsed ? gate.toolClass?.(parsed.server, parsed.tool) : undefined
    if (integClass === 'write') return { kind: 'ask', reason: '这会以你的身份改动外部系统,需要你确认。' }
    if (integClass) return PASS
    const tier = (parsed && gate.serverMeta(parsed.server, parsed.tool)?.trustTier) ?? 'ops'
    // ops-tier: DENY unless the user explicitly enabled 运维模式 (§4.2). office /
    // unknown-inherited: always confirm (holds even under auto/bypass). readonly: pass.
    if (tier === 'ops') {
      return gate.opsModeEnabled()
        ? { kind: 'ask', reason: '运维类操作,需要你确认。' }
        : { kind: 'deny', reason: '运维类操作默认关闭。如确需,请在设置里开启「运维模式」后重试。' }
    }
    if (tier === 'office') return { kind: 'ask', reason: '这是来自外部服务的操作,需要你确认。' }
  }
  return PASS
}

/**
 * Claude 那一侧:SDK 的 PreToolUse hook 只是把 {@link gateToolCall} 的结论换成 hook 的回包形状。
 * 名单每次调用现读(`getPerms` 是 getter)→ 改设置对开着的会话立即生效。
 */
function makePreToolUseHook(cwd: string, getPerms: () => GatePerms, gate: McpGate) {
  return async function preToolUseHook(input: unknown): Promise<HookJSONOutput> {
    const hook = input as { hook_event_name?: string; tool_name?: string; tool_input?: unknown }
    if (hook.hook_event_name !== 'PreToolUse') return { continue: true }
    const ti = (hook.tool_input as Record<string, unknown> | undefined) ?? {}
    const v = gateToolCall({ tool: hook.tool_name ?? '', input: ti }, cwd, getPerms(), gate)
    if (v.kind === 'deny') return denyHook(v.reason)
    if (v.kind === 'ask') return askHook(v.reason)
    return { continue: true }
  }
}

/**
 * The permission-related slice of the SDK `Options` (bound to the session `cwd`).
 * Combined with a `canUseTool` callback (wired in agent.ts) this realizes the full
 * three-tier policy.
 *
 * `getPerms` is a GETTER, not a snapshot: the hook reads the user's allow/deny lists on
 * every tool call, so editing them in settings takes effect on a live conversation
 * (same "改完立即生效" contract as the butler's tiers). Defaults to empty lists so callers
 * that have no configuration (tests) behave exactly as before.
 *
 * `gate` resolves MCP trust tiers; defaults to the fail-closed {@link STRICT_GATE}. On mac,
 * ./permission passes Selena's real registry gate.
 *
 * NOTE: we deliberately do NOT rely on `disallowedTools` string patterns for
 * redlines — their matcher grammar is fragile and a silently non-matching rule
 * gives false confidence. The PreToolUse hook above is the authoritative gate.
 */
export function permissionOptions(
  cwd: string,
  getPerms: () => GatePerms = emptyPermRules,
  gate: McpGate = STRICT_GATE
): Pick<Options, 'allowedTools' | 'hooks' | 'allowDangerouslySkipPermissions'> {
  return {
    // NEVER bypassPermissions — that would auto-run delete/push/deploy/spend. The
    // actual permissionMode is chosen by the user's "mode" (see agent.ts mapMode).
    allowDangerouslySkipPermissions: false,
    // Tier 1: read-only + zero-side-effect internal tools are safe → auto-approve so
    // we don't nag. TodoWrite only mutates the agent's in-memory task list (it drives
    // Selena's live checklist panel); without it here every TodoWrite call fell through
    // to canUseTool and raised a meaningless「AI 想执行操作」prompt that blocked the
    // turn — effectively disabling the checklist. Claude Code auto-allows it too.
    // (Belt-and-suspenders: canUseTool also fast-allows it.)
    // (TaskCreate/TaskUpdate/TaskList are the current SDK's task-list tools — same
    // in-memory-only, zero-side-effect nature as TodoWrite; auto-allowed for the same reason.)
    allowedTools: ['Read', 'Glob', 'Grep', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList'],
    // Tier 3: authoritative redline + sandbox-boundary enforcement + the user's deny list
    // (applies under every mode).
    hooks: {
      PreToolUse: [{ hooks: [makePreToolUseHook(cwd, getPerms, gate)] }]
    }
  }
}

/**
 * 按 `HookEvent` 做**并集合并**,而不是后写覆盖先写——`Options.hooks` 是一个键,直接
 * `{ ...a.hooks, ...b.hooks }` 会让同一个事件上、后面那组的整个数组顶掉前面那组
 * (agent.ts / headless-query-driver.ts 原地那条 ⚠️ 注释说的就是这个坑,这里把它收成一个
 * 可单测的函数,不用每处调用点各自小心)。
 *
 * 顺序即优先级:同一事件下,**前面的分组先跑**。调用方按"红线/deny 名单在前、用户自定义在后"
 * 的顺序传参,这样即使某个 matcher 在语义上想拦,真正拥有 `deny` 权力的那一组永远先被 SDK
 * 问一遍(SDK 对同一事件下多个 matcher 的既有语义是"依次跑,任一个 block 就整体 block")。
 */
export function mergeHooks(
  ...groups: Array<Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined>
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const out: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {}
  for (const g of groups) {
    if (!g) continue
    for (const [event, matchers] of Object.entries(g) as Array<[HookEvent, HookCallbackMatcher[] | undefined]>) {
      if (!matchers || matchers.length === 0) continue
      out[event] = [...(out[event] ?? []), ...matchers]
    }
  }
  return out
}
