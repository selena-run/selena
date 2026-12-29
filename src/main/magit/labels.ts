// 引用标签与各种「一行提交」的排法。对应 magit-git.el 的 magit-format-ref-labels 与 magit-log.el 的 wash-rev。
import type { Span } from '../../shared/magit/buffer'
import { pushTargetOf, upstreamOf, type Ctx } from '../../shared/magit/ctx'

const NS: [RegExp, string][] = [
  [/^(HEAD)$/, 'magit-head'],
  [/^refs\/tags\/(.+)/, 'magit-tag'],
  [/^refs\/heads\/(.+)/, 'magit-branch-local'],
  [/^refs\/remotes\/(.+)/, 'magit-branch-remote'],
  [/^refs\/bisect\/(bad)/, 'magit-bisect-bad'],
  [/^refs\/bisect\/(skip.*)/, 'magit-bisect-skip'],
  [/^refs\/bisect\/(good.*)/, 'magit-bisect-good'],
  [/^(refs\/stash)$/, 'magit-refname-stash'],
  [/^refs\/wip\/(.+)/, 'magit-refname-wip'],
  [/^refs\/pullreqs\/(.+)/, 'magit-refname-pullreq'],
  [/^(.+)/, 'magit-refname']
]

export function refFace(ref: string): [string, string] {
  for (const [re, face] of NS) {
    const m = re.exec(ref)
    if (m) return [m[1], face]
  }
  return [ref, 'magit-refname']
}

/** `%D --decorate=full` → 一串标签,之间已带空格(末尾不带)。 */
export function refLabels(c: Ctx, decor: string): Span[] {
  const refs = decor.replace(/tag: |HEAD -> /g, '').split(', ').filter(Boolean)
  let state: Span[] | null = null
  let head: Span[] | null = null
  let up: Span[] | null = null
  const tags: string[] = []
  const branches: string[] = []
  let remotes: string[] = []
  const other: Span[][] = []
  for (const r of refs) {
    const [name, face] = refFace(r)
    if (face.startsWith('magit-bisect')) state = [[name, face]]
    else if (face === 'magit-head') head = [['@', 'magit-head']]
    else if (face === 'magit-tag') tags.push(name)
    else if (face === 'magit-branch-local') branches.push(name)
    else if (face === 'magit-branch-remote') { if (!/^[^/]*\/HEAD$/.test(name)) remotes.push(name) }
    else other.push([[name, face]])
  }
  const remoteFace = (n: string): string => {
    const r = n.slice(0, n.indexOf('/'))
    return c.refs.get(`refs/remotes/${r}/HEAD`)?.sym === `refs/remotes/${n}` ? 'magit-branch-remote-head' : 'magit-branch-remote'
  }
  const amb = (n: string, pre: string): string => (c.refs.has(`refs/tags/${n}`) ? `${pre}/${n}` : n)
  const target = upstreamOf(c)
  const combined: { name: string; s: Span[] }[] = []
  for (const b of branches) {
    const push = pushTargetOf(c, b)
    const pre: Span[] = []
    if (push && remotes.includes(push)) {
      remotes = remotes.filter((x) => x !== push)
      pre.push([push.slice(0, push.indexOf('/') + 1), remoteFace(push)])
    }
    const label = amb(b, 'heads')
    if (b === c.branch) head = [...pre, [label, 'magit-branch-local magit-branch-current']]
    else if (b === target) up = [...pre, [label, 'magit-branch-upstream magit-branch-local']]
    else combined.push({ name: b, s: [...pre, [label, 'magit-branch-local']] })
  }
  if (!up && target && remotes.includes(target)) {
    up = [[target, `${remoteFace(target)} magit-branch-upstream`]]
    remotes = remotes.filter((x) => x !== target)
  }
  const all: Span[][] = [
    ...(state ? [state] : []),
    ...(head ? [head] : []),
    ...(up ? [up] : []),
    ...tags.map((t): Span[] => [[t, 'magit-tag']]),
    ...combined.map((x) => x.s),
    ...remotes.map((r): Span[] => [[r, remoteFace(r)]]),
    ...other
  ]
  return all.flatMap((x, i) => (i ? [' ', ...x] : x))
}

/** 提交标题里 `[tag]`、`fixup!` 之类的着色(magit-log-propertize-keywords / squash-marks)。 */
export function summary(s: string): Span[] {
  const out: Span[] = []
  let rest = s
  const sq = /^(?:squash|fixup|amend)! /.exec(rest)
  if (sq) {
    out.push([sq[0].trimEnd(), 'magit-keyword-squash'], ' ')
    rest = rest.slice(sq[0].length)
  }
  let last = 0
  for (const m of rest.matchAll(/\[[^[\]]*\]/g)) {
    if (m.index > last) out.push(rest.slice(last, m.index))
    out.push([m[0], 'magit-keyword'])
    last = m.index + m[0].length
  }
  if (last < rest.length) out.push(rest.slice(last))
  return out
}

const REFLOG_FACE: Record<string, string> = {
  commit: 'commit', amend: 'amend', merge: 'merge', checkout: 'checkout', branch: 'checkout', reset: 'reset',
  rebase: 'rebase', rewritten: 'rebase', 'cherry-pick': 'cherry-pick', initial: 'commit', pull: 'remote',
  clone: 'remote', autosave: 'commit', restart: 'reset'
}

/** reflog 的「动作」那一列(16 宽)。 */
export function reflogLabel(sub: string): Span[] {
  const m = /^([^ ]+) ?((?:-?-[^ ]+ ?)+)?(?: ?\(([^)]+)\))?/.exec(sub)
  const cmd = m?.[1] ?? sub
  const type = m?.[3]
  const label = cmd === 'commit' ? type || cmd : cmd
  const text = cmd === 'commit' ? label : [cmd, m?.[2]?.trim(), type].filter(Boolean).join(' ')
  return [[text, `magit-reflog-${REFLOG_FACE[label] ?? 'other'}`], ' '.repeat(Math.max(0, 16 - text.length) + 1)]
}

