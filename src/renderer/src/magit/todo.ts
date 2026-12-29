// 变基清单(git-rebase-todo)的编辑规则,照 git-rebase.el。纯逻辑:一串行进、一串行出。
import type { Line, Section, Span } from '../../../shared/magit/buffer'

export interface Action { type: 'commit' | 'exec' | 'bare' | 'label' | 'merge'; act: string; opt: string; target: string; trailer: string; off: boolean }

const ALIAS: Record<string, string> = {
  d: 'drop', e: 'edit', f: 'fixup', p: 'pick', r: 'reword', s: 'squash', x: 'exec', b: 'break', l: 'label', t: 'reset', u: 'update-ref', m: 'merge'
}
const COMMIT = /^(drop|edit|fixup|pick|reword|squash|[defprs])( -[cC])? ([0-9a-f]{4,64})(?: (?:# )?(.*))?$/
const EXEC = /^(exec|x) (.*)$/
const BARE = /^(break|noop|b) *$/
const LABEL = /^(label|reset|update-ref|[ltu]) (\S+)(?: (?:# )?(.*))?$/
const MERGE = /^(merge|m)( -[cC] [0-9a-f]{4,64})? (\S+)(?: (?:# )?(.*))?$/

export function parse(line: string, cc = '#'): Action | null {
  const off = line.startsWith(cc + ' ')
  const s = off ? line.slice(cc.length + 1) : line
  const full = (a: string): string => ALIAS[a] ?? a
  let m = COMMIT.exec(s)
  if (m) return { type: 'commit', act: full(m[1]), opt: (m[2] ?? '').trim(), target: m[3], trailer: m[4] ?? '', off }
  if ((m = EXEC.exec(s))) return { type: 'exec', act: 'exec', opt: '', target: '', trailer: m[2], off }
  if ((m = BARE.exec(s))) return { type: 'bare', act: full(m[1]), opt: '', target: '', trailer: '', off }
  if ((m = LABEL.exec(s))) return { type: 'label', act: full(m[1]), opt: '', target: m[2], trailer: m[3] ?? '', off }
  if ((m = MERGE.exec(s))) return { type: 'merge', act: 'merge', opt: (m[2] ?? '').trim(), target: m[3], trailer: m[4] ?? '', off }
  return null
}

export interface Todo {
  lines: string[]
  /** 说明那一段从第几行起(前面才是能改的清单)。 */
  help: number
  cc: string
  /** 描述前面带不带 `# `(git ≥ 2.50 的写法)。 */
  mark: boolean
}

export function open(text: string, cc = '#'): Todo {
  const lines = text.replace(/\n$/, '').split('\n')
  let help = lines.findIndex((l, i) => l === '' && (lines[i + 1] ?? '').startsWith(cc))
  if (help < 0) help = lines.findIndex((l) => l.startsWith(cc) && !parse(l, cc))
  if (help < 0) help = lines.length
  return { lines: [...lines.slice(0, help), ...explain(lines.slice(help), cc)], help, cc, mark: lines.some((l) => /^\S+(?: -[cC])? [0-9a-f]{4,64} # /.test(l)) }
}
export const text = (t: Todo): string => t.lines.join('\n') + '\n'

const DOC: [string, string][] = [
  ['C-c C-c', 'tell Git to make it happen'], ['C-c C-k', 'tell Git that you changed your mind, i.e., abort'], ['p', 'move point to previous line'], ['n', 'move point to next line'],
  ['M-p', 'move the commit at point up'], ['M-n', 'move the commit at point down'], ['SPC', 'show the commit at point in another buffer'],
  ['RET', 'show the commit at point in another buffer and select its window'], ['C-/', 'undo last change'], ['c', 'pick = use commit'], ['r', 'reword = use commit, but edit the commit message'],
  ['e', 'edit = use commit, but stop for amending'], ['s', 'squash = use commit, but meld into previous commit'], ['f', 'fixup = like "squash" but keep only the previous commit\'s log message'],
  ['S', 'squish = like "fixup" but use this commit\'s message, opening the editor'], ['A', 'alter = like "fixup" but use this commit\'s message'],
  ['d', 'drop the commit at point'], ['k', 'un-/comment current line'], ['b', 'break = stop here (continue rebase later with "git rebase --continue")'], ['l', 'label = label current HEAD with a name'],
  ['t', 'reset = reset HEAD to a label'], ['M M', 'merge = create a merge commit'], ['M t', 'toggle whether to edit the merge message'], ['u', 'update-ref = track a placeholder for the ref'],
  ['y', 'insert a line for an arbitrary commit'], ['z', 'add noop action at point']
]
/** git 的单字母说明换成这里真正管用的键。 */
function explain(help: string[], cc: string): string[] {
  const a = help.findIndex((l) => l.startsWith(`${cc} Commands:`))
  if (a < 0) return help
  let b = a + 1
  while (b < help.length && help[b] !== cc && help[b].startsWith(cc)) b++
  return [...help.slice(0, a + 1), ...DOC.map(([k, d]) => `${cc} ${k.padEnd(8)} ${d}`), ...help.slice(b)]
}

const at = (t: Todo, i: number): Action | null => (i < t.help ? parse(t.lines[i] ?? '', t.cc) : null)
const put = (t: Todo, i: number, del: number, ...ins: string[]): Todo => {
  const lines = [...t.lines]
  lines.splice(i, del, ...ins)
  return { ...t, lines, help: t.help + ins.length - del }
}
const show = (t: Todo, a: Action): string => {
  const tail = a.trailer ? ` ${a.type !== 'exec' && t.mark ? '# ' : ''}${a.trailer}` : ''
  return `${a.off ? t.cc + ' ' : ''}${a.act}${a.opt ? ' ' + a.opt : ''}${a.target ? ' ' + a.target : ''}${tail}`
}

/** 改 [a, b] 这几行的动作;`null` = 注释掉 / 恢复。一行都改不了给 null。 */
export function setAction(t: Todo, a: number, b: number, act: string | null): Todo | null {
  let out = t, hit = false
  for (let i = a; i <= b; i++) {
    const x = at(t, i)
    if (!x) continue
    if (act === null) { hit = true; out = put(out, i, 1, show(t, { ...x, off: !x.off })); continue }
    if (x.type !== 'commit') continue
    const [name, opt = ''] = act.split(' ')
    hit = true
    out = put(out, i, 1, show(t, { ...x, act: name, opt, off: false }))
  }
  return hit ? out : null
}

/** 整块上下挪 n 行;越界给 null。 */
export function move(t: Todo, a: number, b: number, n: number): Todo | null {
  if (a + n < 0 || b + n >= t.help || b >= t.help) return null
  const lines = [...t.lines], block = lines.splice(a, b - a + 1)
  lines.splice(a + n, 0, ...block)
  return { ...t, lines }
}

/** 在第 i 行后面加一行;清单是空的或停在说明区就加在清单末尾。返回新行的行号。 */
export function insert(t: Todo, i: number, line: string): [Todo, number] {
  const to = Math.min(i + 1, t.help)
  return [put(t, to, 0, line), to]
}
export const remove = (t: Todo, i: number): Todo => (i < t.help ? put(t, i, 1) : t)
export const replace = (t: Todo, i: number, line: string): Todo => put(t, i, 1, line)
export const actionAt = at
export const labels = (t: Todo): string[] => t.lines.slice(0, t.help).flatMap((l) => { const x = parse(l, t.cc); return x?.act === 'label' ? [x.target] : [] })

/** `merge -c` ⇄ `merge -C`。 */
export function toggleMergeEdit(t: Todo, i: number): Todo | null {
  const x = at(t, i)
  if (x?.type !== 'merge' || !x.opt) return null
  return put(t, i, 1, show(t, { ...x, opt: (x.opt.startsWith('-c') ? '-C' : '-c') + x.opt.slice(2) }))
}

export function toSection(t: Todo): Section {
  const comment = 'font-lock-comment-face'
  const line = (l: string, i: number): Span[] => {
    const x = i < t.help ? parse(l, t.cc) : null
    if (!x) {
      if (!l.startsWith(t.cc)) return [l]
      const key = i >= t.help ? /^(\S+ )(C-c C-[ck]|M [Mt]|\S{1,3})( {2,})(.+)$/.exec(l) : null
      const head = /^(\S+ )(Rebase )(\S+?)( onto )(\S+)(.*)$/.exec(l)
      if (head) return [[head[1] + head[2], 'git-rebase-comment-heading'], [head[3], 'git-rebase-comment-hash'], [head[4], 'git-rebase-comment-heading'], [head[5], 'git-rebase-comment-hash'], [head[6], comment]]
      if (/^\S+ Commands:/.test(l)) return [[l, 'git-rebase-comment-heading']]
      return key ? [[key[1], comment], [key[2], 'transient-key'], [key[3] + key[4], comment]] : [[l, comment]]
    }
    if (x.off) return [[l, 'git-rebase-killed-action']]
    const m = /^(\S+(?: -[cC](?= [0-9a-f]))?)( )?(.*)$/.exec(l)
    const out: Span[] = [[m?.[1] ?? l, 'git-rebase-action'], ...(m?.[2] ? [' '] : [])]
    const rest = m?.[3] ?? ''
    if (x.type === 'exec' || x.type === 'bare') return [...out, rest]
    const p = /^((?:[0-9a-f]{4,64} (?=\S))?)(\S+)( # | )?(.*)$/.exec(rest)
    if (x.type === 'merge' && p) return [...out, ...(p[1] ? [[p[1], 'git-rebase-hash'] as Span] : []), [p[2], 'git-rebase-label'], ...(p[3] ? [p[3], [p[4], 'git-rebase-description'] as Span] : [])]
    const q = /^(\S+)( # | )?(.*)$/.exec(rest)
    return [...out, [q?.[1] ?? '', x.type === 'commit' ? 'git-rebase-hash' : 'git-rebase-label'], ...(q?.[2] ? [q[2], [q[3], 'git-rebase-description'] as Span] : [])]
  }
  return { t: 'todo', h: [], b: t.lines.map((l, i): Line => ({ s: line(l, i) })) }
}
