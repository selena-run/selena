// log / reflog / cherry / shortlog / refs / wip:magit-log.el、magit-reflog.el、magit-refs.el、magit-wip.el。
import type { BufferReq } from '../buffer'
import { age } from '../buffer'
import type { Cmds, Cx } from '../cx'
import {
  anyStaged, branchOrCommitAt, commitAt, die, fileOf, gitDirLine, here, inGitDir, isBranch, localBranches, must,
  previousBranch, q, readBranch, readBranchOrCommit, readOtherBranch, refnames, revFormat, revParse, revShort, specials, upstream
} from '../cx'
import { pushTargetOf } from '../ctx'

export function logArgs(x: Cx): Pick<BufferReq, 'args' | 'files'> {
  if (x.menu === 'magit-log' || x.menu === 'magit-log-refresh') return { args: x.args(x.menu), files: x.files(x.menu) }
  const b = x.buf.mode === 'log' ? x.buf : x.other('log')
  return b?.args ? { args: b.args, files: b.files } : { args: x.args('magit-log'), files: [] }
}
const log = (x: Cx, revs: string[], focus?: string): void => x.open({ mode: 'log', revs, ...logArgs(x) }, focus)
const cur = (x: Cx): string => x.c.branch ?? 'HEAD'
const some = (x: Cx, ...a: string[]): string[] => (x.c.branch ? a : ['HEAD', ...a])

async function related(x: Cx): Promise<string[]> {
  let b = x.c.branch, head: string | null = null
  if (!b) {
    const dir = (await inGitDir(x, 'rebase-merge/head-name')) ? 'rebase-merge' : 'rebase-apply'
    const r = await gitDirLine(x, `${dir}/head-name`)
    if (r) { b = r.replace('refs/heads/', ''); head = 'HEAD' } else b = await previousBranch(x)
  }
  if (!b) return ['HEAD']
  const push = pushTargetOf(x.c, b), up = upstream(x, b)
  const upup = up && localBranches(x).includes(up) ? upstream(x, up) : null
  return [b, head, push && isBranch(x, push) ? push : null, up, upup].filter((r): r is string => !!r)
}

const limit = (f: (n: number) => number | null) => async (x: Cx): Promise<void> => {
  const args = x.buf.args ?? []
  const arg = args.find((a) => /^-n\d*$/.test(a))
  const n = arg ? f(Number(arg.slice(2))) : 256
  const rest = args.filter((a) => a !== arg)
  x.set({ args: n ? [`-n${n}`, ...rest] : rest })
}

const reflog = (x: Cx, ref: string): void => x.open({ mode: 'reflog', revs: [ref], args: ['-n256'] })
const refsArgs = (x: Cx): string[] =>
  x.menu === 'magit-show-refs' ? x.args(x.menu) : (x.buf.mode === 'refs' ? x.buf : x.other('refs'))?.args ?? x.args('magit-show-refs')
const refs = (x: Cx, rev: string): void => x.open({ mode: 'refs', revs: [rev], args: refsArgs(x) })

async function shortlog(x: Cx, rev: string): Promise<void> {
  x.show('*magit-shortlog*', (await x.io.read(['shortlog', ...x.args('magit-shortlog'), rev, '--'])) ?? '')
}

export const wipRef = (x: Cx, which: 'index' | 'wtree'): string => `refs/wip/${which}/${x.c.branch ? `refs/heads/${x.c.branch}` : 'HEAD'}`

async function wip(x: Cx, which: 'index' | 'wtree', msg: string): Promise<void> {
  const ref = x.c.branch ? `refs/heads/${x.c.branch}` : 'HEAD'
  const target = wipRef(x, which), name = which === 'index' ? 'index' : 'worktree'
  const tip = await revParse(x, target)
  let from = tip && (await q(x, 'merge-base', target, ref)) === (await revParse(x, ref)) ? target : ref
  const tmp = 'index.magit.wip'
  if (which === 'wtree') {
    await must(x, ['read-tree', '--reset', '-i', from], { index: tmp })
    await must(x, ['add', '-u', '.'], { index: tmp })
  }
  const tree = (await must(x, ['write-tree'], which === 'wtree' ? { index: tmp } : {})).out.trim()
  if (which === 'wtree') await x.fs({ op: 'drop-index', index: tmp })
  const put = async (m: string, t: string): Promise<void> => {
    const c = (await must(x, ['commit-tree', '--no-gpg-sign', '-p', from, '-m', m, t])).out.trim()
    await must(x, ['update-ref', '--create-reflog', '-m', m, target, c])
  }
  if (from !== target) { await put(`start autosaving ${name}`, `${from}^{tree}`); from = target }
  if ((await q(x, 'diff-tree', '--quiet', from, tree, '--')) === null) await put(msg, tree)
}

export const LOG: Cmds = {
  'magit-log-current': async (x) => log(x, [cur(x)]),
  'magit-log-head': async (x) => log(x, ['HEAD']),
  'magit-log-related': async (x) => log(x, await related(x)),
  async 'magit-log-other'(x) {
    const v = await x.read('Log rev,s: ', [...refnames(x), ...(await specials(x))], { multi: true, def: (await branchOrCommitAt(x)) ?? x.c.branch })
    const revs = v.split(/[, ]+/).filter(Boolean)
    const bad = revs.find((r) => r.startsWith('-'))
    if (bad) die(`Not a valid revision: ${bad}`)
    log(x, revs)
  },
  'magit-log-branches': async (x) => log(x, some(x, '--branches')),
  'magit-log-all-branches': async (x) => log(x, some(x, '--branches', '--remotes')),
  'magit-log-all': async (x) => log(x, ['--all']),
  'magit-log-matching-branches': async (x) => log(x, ['HEAD', `--branches=${await x.text('Type a pattern to pass to --branches')}`]),
  'magit-log-matching-tags': async (x) => log(x, ['HEAD', `--tags=${await x.text('Type a pattern to pass to --tags')}`]),
  async 'magit-log-buffer-file'(x) {
    const f = fileOf(x) ?? die("Buffer isn't visiting a file")
    const rev = x.buf.revs?.[0]
    let args = logArgs(x).args ?? []
    if (x.arg !== null && !args.includes('--follow')) args = ['--follow', ...args]
    const [a, b] = x.lines ?? []
    if (a !== undefined) args = [`-L${a},${b}:${f}`, ...args.filter((v) => !v.startsWith('-L'))]
    x.open({ mode: 'log', revs: [rev && !rev.startsWith('{') ? rev : cur(x)], args, files: a !== undefined ? [] : [f] })
  },
  async 'magit-log-merged'(x) {
    const commit = await readBranchOrCommit(x, 'Log merge of commit')
    const branch = await readOtherBranch(x, 'Merged into', commit)
    const r = await x.git(['when-merged', '-c', `--abbrev=${x.c.abbrev}`, commit, branch], { quiet: true })
    if (/is not a git command/.test(r.err)) die('This command requires git-when-merged (https://github.com/mhagger/git-when-merged)')
    const line = r.out.split('\n')[0]
    if (r.ok) { log(x, [`${line}^1..${line}`], commit); return }
    const why = line.slice(line.indexOf(' ')).trim()
    if (why !== 'Commit is directly on this branch.') die(`Could not find when ${commit} was merged into ${branch}: ${why}`)
    let from = `${commit}~10`
    const n = Number((await q(x, 'rev-list', '--count', '--first-parent', `${commit}..${branch}`)) ?? 0) - 10
    if (!(await revParse(x, `${from}^{commit}`))) from = (await q(x, 'rev-list', '--max-parents=0', commit)) ?? commit
    const a = logArgs(x)
    x.open({ mode: 'log', revs: [`${from}..${n <= 0 ? branch : `${branch}~${n}`}`], args: ['--first-parent', ...(a.args ?? [])], files: a.files }, commit)
  },
  'magit-log-toggle-commit-limit': limit(() => null),
  'magit-log-double-commit-limit': limit((n) => n * 2),
  'magit-log-half-commit-limit': limit((n) => Math.trunc(n / 2)),
  async 'magit-log-move-to-parent'(x) {
    const s = here(x)
    if (s?.t !== 'commit' || x.buf.mode !== 'log') return
    const p = `${s.v}^${x.arg ?? 1}`
    const h = await q(x, 'rev-parse', '--short', '--verify', '-q', p)
    if (!h) die(`Parent ${p} does not exist`)
    if (!x.jump('commit', h)) die(`Parent ${h} not found.  Try typing + first`)
  },
  async 'magit-log-move-to-revision'(x) {
    const at = commitAt(x)
    const fix = at ? /^(?:fixup|squash|amend)! (.+)/.exec(await revFormat(x, '%s', at)) : null
    const target = fix ? await q(x, 'rev-parse', '--short', '-q', '--verify', `${at}^{/^${fix[1].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}}`) : null
    const rev = await x.read('In log, jump to', [...refnames(x), ...(await specials(x))], { def: target ?? x.c.branch })
    if (rev.startsWith('-')) die(`Not a valid revision: ${rev}`)
    const h = await revShort(x, `${rev}^{commit}`)
    if (x.buf.mode !== 'log') { log(x, some(x, '--branches', '--remotes'), h); return }
    if (!x.jump('commit', h)) die(`${rev} isn't visible in the current log buffer`)
  },

  'magit-reflog-current': async (x) => reflog(x, cur(x)),
  'magit-reflog-head': async (x) => reflog(x, 'HEAD'),
  async 'magit-reflog-other'(x) {
    const at = await branchOrCommitAt(x)
    const ref = await x.read('Show reflog for', [...localBranches(x), ...x.c.refs.keys()], { def: at && isBranch(x, at) ? at : x.c.branch })
    if (ref.startsWith('-')) die(`Not a valid revision: ${ref}`)
    reflog(x, ref)
  },
  async 'magit-cherry'(x) {
    const head = await readBranch(x, 'Cherry head')
    const up = await readOtherBranch(x, 'Cherry upstream', head, upstream(x, head))
    x.open({ mode: 'cherry', revs: [head, up] })
  },
  async 'magit-shortlog-since'(x) {
    const tag = /^(.+)-\d+-g[0-9a-z]+$/.exec((await q(x, 'describe', '--long', '--tags')) ?? '')?.[1]
    await shortlog(x, `${await readBranchOrCommit(x, 'Shortlog since', tag)}..`)
  },
  async 'magit-shortlog-range'(x) {
    const v = (await x.read('Shortlog for revision or range', refnames(x), { multi: true, def: x.c.branch })).trim()
    if (v.startsWith('-')) die(`Not a valid revision: ${v}`)
    await shortlog(x, v)
  },

  'magit-show-refs-head': async (x) => refs(x, 'HEAD'),
  'magit-show-refs-current': async (x) => refs(x, cur(x)),
  'magit-show-refs-other': async (x) => refs(x, await readOtherBranch(x, 'Compare with')),
  async 'magit-refs-set-show-commit-count'(x) {
    const k = await x.char('Show commit counts for [a]ll refs, [b]ranches only, or [n]othing ', 'abn')
    x.set({ counts: k === 'a' ? 'all' : k === 'b' ? 'branches' : 'none' })
  },

  async 'magit-wip-commit'(x) {
    if (!(await revParse(x, 'HEAD'))) return
    const msg = x.arg !== null ? await x.text('Wip commit message') : 'wip-save tracked files'
    await wip(x, 'index', msg)
    await wip(x, 'wtree', msg)
  },
  'magit-wip-log-index': async (x) => log(x, [wipRef(x, 'index')]),
  'magit-wip-log-worktree': async (x) => log(x, [wipRef(x, 'wtree')])
}

// ── 一份文件的前后版本 ─────────────────────────────────────────────────────────

const pairs = (out: string | null): [string, string][] => {
  const l = (out ?? '').split('\n').filter(Boolean)
  return l.flatMap((v, i) => (i % 2 ? [] : [[v, l[i + 1]] as [string, string]]))
}
async function blob(x: Cx, [rev, file]: [string, string]): Promise<void> {
  x.visit(file, rev)
  if (rev.startsWith('{')) return
  const [n, unit] = age(Number(await revFormat(x, '%ct', rev)), Date.now() / 1000)
  x.msg(`${await revFormat(x, '%s', rev)} (${n} ${unit} ago)`)
}

export const BLOB: Cmds = {
  async 'magit-blob-previous'(x) {
    const file = fileOf(x) ?? die("Buffer isn't visiting a file or blob")
    const rev = x.buf.revs?.[0] ?? '{worktree}'
    if (rev === '{worktree}' && (await anyStaged(x, file))) return blob(x, ['{index}', file])
    if (rev.startsWith('{')) return blob(x, [await revShort(x, 'HEAD'), file])
    const prev = pairs(await q(x, 'log', '-2', '--format=%h', '--name-only', '--follow', rev, '--', file))[1]
    if (!prev) die('You have reached the beginning of time')
    await blob(x, prev)
  },
  async 'magit-blob-next'(x) {
    const file = fileOf(x) ?? die("Buffer isn't visiting a file or blob")
    const rev = x.buf.revs?.[0] ?? '{worktree}'
    if (rev === '{worktree}') die('You have reached the end of time')
    if (rev === '{index}') return blob(x, ['{worktree}', file])
    const all = pairs(await q(x, 'log', '--format=%h', '--name-only', '--follow', 'HEAD', '--', file))
    const i = all.findIndex(([h]) => h === rev)
    await blob(x, i > 0 ? all[i - 1] : [(await anyStaged(x, file)) ? '{index}' : '{worktree}', file])
  },
  'magit-blob-visit-file': async (x) => x.visit(fileOf(x) ?? die('Not visiting a blob'), '{worktree}')
}
