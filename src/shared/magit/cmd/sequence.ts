// 挑提交 / 撤提交 / 打补丁序列 / 变基:magit-sequence.el。
import type { Cmds, Cx, Todo } from '../cx'
import {
  anyStaged, assertAmend, anyUnstaged, applying, commitAt, confirm, die, fullRef, gitDirLine, inGitDir, isAncestor, isBranch, must,
  picking, publishedIn, q, qLines, readBranchOrCommit, readNewBranch, readOtherBranch, readOtherBranchOrCommit, rebasing,
  regionValues, revEq, revParse, reverting, unmergedFiles, upstream, fileAt
} from '../cx'

// ── cherry-pick / revert ────────────────────────────────────────────────────────

const parents = async (x: Cx, c: string): Promise<number> =>
  ((await q(x, 'rev-list', '-1', '--parents', c)) ?? '').split(' ').length - 1

async function pick(x: Cx, commits: string[], args: string[], revert = false): Promise<void> {
  const verb = revert ? 'revert' : 'cherry-pick'
  let list = commits
  if (list.length === 1 && list[0].includes('..')) list = list[0].split('..')
  const n = await Promise.all(list.map((c) => parents(x, c)))
  const merges = n.filter((v) => v > 1).length
  let a = args
  if (!merges) a = args.filter((v) => !v.startsWith('--mainline='))
  else if (merges !== list.length) die(`Cannot ${verb} merge and non-merge commits at once`)
  else if (!args.some((v) => v.startsWith('--mainline='))) a = [`--mainline=${await x.num('Replay merges relative to parent')}`, ...args]
  await must(x, [verb, ...a, ...list])
}

/** 画面上新的在前,挑的时候要旧的在前。 */
const oldestFirst = (x: Cx): string[] | null => regionValues(x, ['commit'])?.reverse() ?? null
const P = (x: Cx): string[] => x.args('magit-cherry-pick')

async function moveArgs(x: Cx, verb: string, away: boolean, detachedOk = false): Promise<{ commits: string[]; cur: string }> {
  const p = `${verb[0].toUpperCase()}${verb.slice(1)} cherry`
  const commits = oldestFirst(x) ?? [await (away ? readBranchOrCommit(x, p) : readOtherBranchOrCommit(x, p))]
  const cur = x.c.branch ?? (detachedOk ? await revParse(x, 'HEAD') : null) ?? die(`Cannot ${verb} cherries while HEAD is detached`)
  const reach = await isAncestor(x, commits[0], cur)
  if (reach !== away) die(`Cannot ${verb} cherries that are ${away ? 'not ' : ''}reachable from HEAD`)
  return { commits, cur }
}

/** magit--cherry-move:挑到 dst,成了再从 src 上拿掉。 */
async function move(x: Cx, commits: string[], src: string | null, dst: string, start: string | null, stayOnDst: boolean): Promise<void> {
  const args = P(x)
  if (!isBranch(x, dst)) await must(x, ['branch', dst, ...(start ? [start] : [])])
  if (dst !== x.c.branch) await must(x, ['checkout', dst])
  if (!src) return pick(x, commits, args)
  const tip = (await revParse(x, commits.at(-1)!)) ?? commits.at(-1)!
  const keep = `${await revParse(x, commits[0])}^`
  const hashes = (await Promise.all(commits.map((c) => revParse(x, c)))).filter((c): c is string => !!c)
  await pick(x, commits, args)
  if (await revEq(x, tip, src)) {
    await must(x, ['update-ref', '-m', `reset: moving to ${keep}`, fullRef(x, src) ?? src, keep, tip])
    if (!stayOnDst) await must(x, ['checkout', src])
    return
  }
  await must(x, ['checkout', src])
  await must(x, ['rebase', '-i', keep], { todo: { act: 'drop', hashes } })
  if (stayOnDst) await must(x, ['checkout', dst])
}

async function spin(x: Cx, verb: string, stay: boolean): Promise<void> {
  const { commits, cur } = await moveArgs(x, verb, true)
  const { name, start } = await readNewBranch(x, `Create branch from ${commits.length} cherries`, upstream(x, cur))
  await move(x, commits, cur, name, start, stay)
}

async function seqContinue(x: Cx): Promise<void> {
  const rv = await reverting(x)
  if (!rv && !(await picking(x))) die('No cherry-pick or revert in progress')
  if ((await unmergedFiles(x)).length) die('Cannot continue due to unresolved conflicts')
  await must(x, [rv ? 'revert' : 'cherry-pick', '--continue'])
}

async function revert(x: Cx, p: string, extra: string[]): Promise<void> {
  const list = regionValues(x, ['commit']) ?? [await readBranchOrCommit(x, p)]
  await pick(x, list, [...extra, ...x.args('magit-revert')], true)
}

// ── rebase ──────────────────────────────────────────────────────────────────────

export const rebaseArgs = (x: Cx): string[] => x.args('magit-rebase')
const R = rebaseArgs

/** 确认过「已经发布也要改」的仓库,继续变基时不再问第二遍。 */
const confirmed = new Set<string>()

/** magit-rebase-interactive-assert。null = 人说「换一个」。 */
export async function rewritable(x: Cx, since: string, o: { delay?: boolean; merges?: boolean } = {}): Promise<string | null> {
  const commit = since.replace(/\^$/, '')
  const pub = await publishedIn(x, commit)
  confirmed.delete(x.io.root)
  const allTips = pub.length > 0 && (await Promise.all(pub.map((b) => revEq(x, b, commit)))).every(Boolean)
  if (pub.length && !(o.delay && allTips)) {
    const what = pub.length === 1 ? pub[0] : `${pub.length} public branches`
    await confirm(x, `${pub.length > 1 ? pub.join('\n') + '\n\n' : ''}Some of these commits have already been published to ${what}.\nDo you really want to modify them`)
    confirmed.add(x.io.root)
  }
  if (!o.merges && (await qLines(x, 'rev-list', '--merges', `${since}..HEAD`)).length) {
    const k = await x.char('Proceed despite merge in rebase range?  [c]ontinue, [s]elect other, or [a]bort ', 'csa')
    if (k === 'a') die('Quit')
    if (k === 's') return null
  }
  return since
}

interface From { todo?: Todo; delay?: boolean; noassert?: boolean; confirm?: boolean; exact?: boolean; noedit?: boolean; msg?: string }

/** magit-rebase-interactive-1:从 `commit` 起交互式变基;没给就进 log 里挑。 */
export async function rebaseFrom(x: Cx, commit: string | null, args: string[], o: From): Promise<void> {
  let c = commit
  let { confirm: ask, exact } = o
  for (;;) {
    let root = false
    if (c) {
      if (!(await isAncestor(x, c, 'HEAD'))) die(`${c} isn't an ancestor of HEAD`)
      if (!(await parents(x, c))) root = true
      else if (!exact) c = `${c}^`
      if (!o.noassert && !root) c = await rewritable(x, c, { delay: o.delay, merges: args.some((a) => a.startsWith('--rebase-merges')) })
    }
    if (c && !ask) {
      await must(x, ['rebase', '-i', ...(root ? ['--root'] : []), ...args, ...(root ? [] : [c])], { todo: o.todo, noedit: o.noedit })
      return
    }
    c = await x.pick(o.msg ?? 'Type %p on a commit to select it,')
    ask = exact = false
  }
}

/** 改 todo 里第一条(就是选中的那个提交)。 */
const single = (act: 'edit' | 'reword' | 'remove', msg: string, o: From = {}) => async (x: Cx): Promise<void> => {
  await rebaseFrom(x, commitAt(x), R(x), { ...o, msg, todo: { act } })
}

const inRebase = async (x: Cx): Promise<void> => {
  if (!(await rebasing(x))) die('No rebase in progress')
}

export const SEQUENCE: Cmds = {
  'magit-cherry-copy': async (x) => pick(x, oldestFirst(x) ?? [await readOtherBranchOrCommit(x, 'Cherry-pick')], P(x)),
  'magit-cherry-apply': async (x) =>
    pick(x, oldestFirst(x) ?? [await readOtherBranchOrCommit(x, 'Apply changes from commit')], ['--no-commit', ...P(x).filter((a) => a !== '--ff')]),
  async 'magit-cherry-harvest'(x) {
    const { commits, cur } = await moveArgs(x, 'harvest', false)
    const from = await qLines(x, 'for-each-ref', '--format=%(refname:short)', `--contains=${commits[0]}`, 'refs/heads')
    const n = commits.length
    const src = from.length > 1
      ? await x.read(n === 1 ? 'Remove 1 cherry from branch' : `Remove ${n} cherries from branch`, from, { must: true })
      : from[0] ?? null
    await move(x, commits, src, cur, null, true)
  },
  async 'magit-cherry-donate'(x) {
    const { commits, cur } = await moveArgs(x, 'donate', true, true)
    const n = commits.length
    const dst = await readOtherBranch(x, n === 1 ? 'Move 1 cherry to branch' : `Move ${n} cherries to branch`)
    await move(x, commits, cur, dst, null, false)
  },
  'magit-cherry-spinout': (x) => spin(x, 'spinout', false),
  'magit-cherry-spinoff': (x) => spin(x, 'spinoff', true),
  'magit-revert-and-commit': (x) => revert(x, 'Revert commit', []),
  'magit-revert-no-commit': (x) => revert(x, 'Revert changes', ['--no-commit']),
  'magit-sequencer-continue': seqContinue,
  async 'magit-sequencer-skip'(x) {
    if (!(await picking(x)) && !(await reverting(x))) die('No cherry-pick or revert in progress')
    await must(x, ['reset', '--hard'])
    await seqContinue(x)
  },
  async 'magit-sequencer-abort'(x) {
    const rv = await reverting(x)
    if (!rv && !(await picking(x))) die('No cherry-pick or revert in progress')
    await confirm(x, `Really abort ${rv ? 'revert' : 'cherry-pick'}`)
    await must(x, [rv ? 'revert' : 'cherry-pick', '--abort'])
  },

  async 'magit-am-apply-patches'(x) {
    const at = fileAt(x)
    const files = regionValues(x, ['file']) ?? [await x.path(at ? `Apply patch (${at})` : 'Apply patch', { def: at ?? undefined })]
    await must(x, ['am', ...x.args('magit-am'), '--', ...files])
  },
  async 'magit-am-apply-maildir'(x) {
    await must(x, ['am', ...x.args('magit-am'), await x.path('Apply mbox or Maildir')])
  },
  async 'magit-am-continue'(x) {
    if (!(await applying(x))) die('Not applying any patches')
    if (await anyUnstaged(x)) die('Cannot continue due to unstaged changes')
    await must(x, ['am', '--continue'])
  },
  async 'magit-am-skip'(x) {
    if (!(await applying(x))) die('Not applying any patches')
    await must(x, ['am', '--skip'])
  },
  async 'magit-am-abort'(x) {
    if (!(await applying(x))) die('Not applying any patches')
    await must(x, ['am', '--abort'])
  },

  'magit-rebase-branch': async (x) => { await must(x, ['rebase', ...R(x), await readOtherBranchOrCommit(x, 'Rebase onto')]) },
  async 'magit-rebase-subset'(x) {
    const onto = await readOtherBranchOrCommit(x, 'Rebase subset onto', null, x.c.branch ? upstream(x, x.c.branch) : null)
    const c = await x.pick(`Type %p on a commit to rebase it and commits above it onto ${onto},`)
    await must(x, ['rebase', '--onto', onto, `${c}^`, ...R(x)])
  },
  'magit-rebase-interactive': (x) =>
    rebaseFrom(x, commitAt(x), R(x), { delay: true, msg: 'Type %p on a commit to rebase it and all commits above it,' }),
  async 'magit-rebase-autosquash'(x) {
    const up = x.arg === null && x.c.branch ? upstream(x, x.c.branch) : null
    const base = up ? await q(x, 'merge-base', up, 'HEAD') : null
    await rebaseFrom(x, base, ['--autosquash', '--keep-empty', ...R(x)], {
      todo: { act: 'keep' }, delay: true, exact: true, msg: 'Type %p on a commit to squash into it and then rebase as necessary,'
    })
  },
  'magit-rebase-edit-commit': single('edit', 'Type %p on a commit to edit it,', { delay: true }),
  'magit-rebase-reword-commit': single('reword', 'Type %p on a commit to reword its message,'),
  'magit-rebase-remove-commit': single('remove', 'Type %p on a commit to remove it,', { confirm: true }),
  async 'magit-rebase-continue'(x) {
    await inRebase(x)
    if (await anyUnstaged(x)) die('Cannot continue rebase with unstaged changes')
    if ((await anyStaged(x)) && (await inGitDir(x, 'rebase-merge')) && !confirmed.has(x.io.root)) {
      await assertAmend(x, (await gitDirLine(x, 'rebase-merge/orig-head')) ?? 'HEAD')
    }
    await must(x, ['rebase', '--continue'], { noedit: x.arg !== null })
  },
  async 'magit-rebase-skip'(x) {
    await inRebase(x)
    await must(x, ['rebase', '--skip'])
  },
  async 'magit-rebase-edit'(x) {
    await inRebase(x)
    await must(x, ['rebase', '--edit-todo'])
  },
  async 'magit-rebase-abort'(x) {
    await inRebase(x)
    await confirm(x, 'Abort this rebase')
    await must(x, ['rebase', '--abort'])
  }
}
