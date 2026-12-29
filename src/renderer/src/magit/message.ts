// 提交说明的规则,照 git-commit.el:哪些字要上色、尾注插在哪、交回去之前查什么。纯逻辑。
import type { Span } from '../../../shared/magit/buffer'

export const SUMMARY_MAX = 68

const TRAILER = /^([a-zA-Z0-9-]+)(: )(.*)$/
const KNOWN = /^(?:Acked-by|Modified-by|Reviewed-by|Signed-off-by|Tested-by|Cc|Reported-by|Suggested-by|Co-authored-by|Co-developed-by)$/
const COMMENT = 'font-lock-comment-face', HEAD = 'git-commit-comment-heading'

const keywords = (s: string, face: string): Span[] =>
  s.split(/(\[[^\][]+\])/).filter(Boolean).map((p): Span => (/^\[[^\][]+\]$/.test(p) ? [p, `${face} git-commit-keyword`.trim()] : face ? [p, face] : p))

/** 整份说明逐行上色。每行的文字原样拼回去就是原文。 */
export function paint(text: string, cc = '#'): Span[][] {
  const ls = text.split('\n')
  const own = (l: string): boolean => !l.startsWith(cc)
  const first = ls.findIndex((l) => l.trim() !== '' && own(l))
  let cut = false
  return ls.map((l, i): Span[] => {
    if (cut) return diffLine(l)
    if (/^. -+ >8 -+$/.test(l)) { cut = true; return [[l, COMMENT]] }
    if (!own(l)) return comment(l)
    if (i === first) {
      if (l.length <= SUMMARY_MAX) return keywords(l, 'git-commit-summary')
      return [...keywords(l.slice(0, SUMMARY_MAX), 'git-commit-summary'), [l.slice(SUMMARY_MAX), 'git-commit-overlong-summary']]
    }
    if (i === first + 1 && l) return [[l, 'git-commit-nonempty-second-line']]
    const m = TRAILER.exec(l)
    if (m && (KNOWN.test(m[1]) || inTrailers(ls, i, cc))) return [[m[1], 'git-commit-trailer-token'], m[2], [m[3], 'git-commit-trailer-value']]
    return keywords(l, '')
  })
}
/** 说明末尾连着的一段 `Token: value`。 */
function inTrailers(ls: string[], i: number, cc: string): boolean {
  let end = ls.findIndex((l) => l.startsWith(cc))
  if (end < 0) end = ls.length
  while (end > 0 && !ls[end - 1].trim()) end--
  if (i >= end) return false
  for (let j = i; j < end; j++) if (!TRAILER.test(ls[j]) && !/^\s/.test(ls[j])) return false
  let top = i
  while (top > 0 && (TRAILER.test(ls[top - 1]) || /^\s+\S/.test(ls[top - 1]))) top--
  return top > 1 && !ls[top - 1].trim()
}
function comment(l: string): Span[] {
  let m = /^(. On branch )(.*)$/.exec(l) ?? /^(. (?:Your branch is.*?|and) ')([^']+)(.*)$/.exec(l)
  if (m) return [[m[1], COMMENT], [m[2], m[3] === undefined ? 'magit-branch-local' : 'magit-branch-remote'], ...(m[3] ? [[m[3], COMMENT] as Span] : [])]
  if ((m = /^(. )(HEAD detached at)( .*)$/.exec(l))) return [[m[1], COMMENT], [m[2], 'git-commit-comment-detached'], [m[3], 'git-commit-comment-branch']]
  if ((m = /^(. )((?:Changes to be committed|Untracked files|Changed but not updated|Changes not staged for commit|Unmerged paths|Author|Date):)(.*)$/.exec(l))) return [[m[1], COMMENT], [m[2], HEAD], [m[3], COMMENT]]
  if ((m = /^(.\t)([^:]+: +)?(.+)$/.exec(l))) return [[m[1], COMMENT], ...(m[2] ? [[m[2], 'git-commit-comment-action'] as Span] : []), [m[3], 'git-commit-comment-file']]
  return [[l, COMMENT]]
}
/** `git commit -v` 接在剪切线下面的 diff。 */
const diffLine = (l: string): Span[] =>
  [[l, /^@@/.test(l) ? 'magit-diff-hunk-heading' : /^(diff |index |--- |\+\+\+ |new file|deleted file|rename |similarity )/.test(l) ? 'magit-diff-file-heading' : l[0] === '+' ? 'magit-diff-added' : l[0] === '-' ? 'magit-diff-removed' : 'magit-diff-context']]

/** 去掉注释之后人真正写的那部分;`null` = 没写。 */
export function body(text: string, cc = '#'): string | null {
  const cut = text.search(/^. -+ >8 -+$/m)
  const s = (cut < 0 ? text : text.slice(0, cut)).split('\n').filter((l) => !l.startsWith(cc)).join('\n').replace(/^\s*\n/, '').trimEnd()
  return s ? s + '\n' : null
}

/** 换掉人写的那部分,注释原样留着。 */
export function setBody(text: string, msg: string, cc = '#'): string {
  const i = text.split('\n').findIndex((l) => l.startsWith(cc))
  if (i < 0) return msg
  return `${msg.replace(/\n*$/, '\n')}\n${text.split('\n').slice(i).join('\n')}`
}

/** 插一条尾注:`[新全文, 光标]`。已有尾注就跟在最后一条后面,否则放在注释之前、隔一行。 */
export function addTrailer(text: string, token: string, value: string, cc = '#'): [string, number] {
  const ls = text.split('\n')
  let end = ls.findIndex((l) => l.startsWith(cc))
  if (end < 0) end = ls.length
  let last = -1, row: number
  for (let i = 0; i < end; i++) { const m = TRAILER.exec(ls[i]); if (m && KNOWN.test(m[1])) last = i }
  const line = `${token}: ${value}`
  if (last >= 0) { ls.splice(last + 1, 0, line); row = last + 1 }
  else {
    let at = end
    while (at > 0 && !ls[at - 1].trim()) at--
    const tail = ls.slice(end)
    ls.splice(at, ls.length - at, ...(at ? ['', line] : ['', '', line]), '', ...tail)
    row = at + (at ? 1 : 2)
  }
  return [ls.join('\n'), ls.slice(0, row + 1).join('\n').length]
}

/** 交回去之前的样式检查,一条一问。 */
export function check(text: string, cc = '#'): string[] {
  const b = body(text, cc)
  if (!b) return []
  const ls = b.split('\n'), out: string[] = []
  if (ls[1]) out.push('Second line is not empty.  Commit anyway? ')
  return out
}

export const TOKENS: Record<string, { token: string; self: boolean }> = {
  'git-commit-ack': { token: 'Acked-by', self: true }, 'git-commit-modified': { token: 'Modified-by', self: true }, 'git-commit-review': { token: 'Reviewed-by', self: true },
  'git-commit-signoff': { token: 'Signed-off-by', self: true }, 'git-commit-test': { token: 'Tested-by', self: true }, 'git-commit-cc': { token: 'Cc', self: false },
  'git-commit-reported': { token: 'Reported-by', self: false }, 'git-commit-suggested': { token: 'Suggested-by', self: false },
  'git-commit-co-authored': { token: 'Co-authored-by', self: false }, 'git-commit-co-developed': { token: 'Co-developed-by', self: false }
}

export const FILL = 72
const wide = (s: string): number => [...s].reduce((n, c) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(c) ? 2 : 1), 0)
/** 刚敲完空格 / 回车(光标在 at):那一行超宽就给出该换成换行的那个空格的位置。 */
export function autofill(text: string, at: number, cc = '#'): number | null {
  const end = at - 1, a = text.lastIndexOf('\n', end - 1) + 1, line = text.slice(a, end)
  if (line.startsWith(cc) || wide(line) <= FILL) return null
  let best: number | null = null
  for (let i = line.indexOf(' ', /^\s*/.exec(line)![0].length); i > 0; i = line.indexOf(' ', i + 1)) {
    if (best !== null && wide(line.slice(0, i)) > FILL) break
    best = i
  }
  return best === null ? null : a + best
}
