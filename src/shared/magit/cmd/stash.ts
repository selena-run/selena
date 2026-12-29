// 贮藏:magit-stash.el。`git stash` 只能整个收;只收索引 / 只收工作区要自己拼那三个提交。
import type { Cmds, Cx } from '../cx'
import {
  confirm, die, here, merging, must, q, qItems, readName, readStash, regionValues, revFormat,
  revParse, stagedFiles, stashAt, unstagedFiles, untrackedFiles
} from '../cx'

type Untracked = 'all' | 'yes' | null
interface What { index: boolean; tree: boolean; untracked: Untracked; keep?: 'all' | 'worktree' | 'index' }

const readMsg = async (x: Cx): Promise<string> => {
  const b = x.c.branch ?? '(no branch)'
  const def = `On ${b}: ${await revFormat(x, '%h %s')}`
  return (await x.text('Stash message (default: On…:…)', { def })) || def
}
function untrackedArg(x: Cx): Untracked {
  const a = x.args('magit-stash')
  if (x.arg === 16 || a.includes('--all')) return 'all'
  return x.arg === 4 || a.includes('--include-untracked') ? 'yes' : null
}
const summary = async (x: Cx): Promise<string> => `${x.c.branch ?? '(no branch)'}: ${await revFormat(x, '%h %s')}`

/** 把索引(可以是临时的)写成一棵树再提交,不动任何分支。 */
async function commitTree(x: Cx, msg: string, parents: string[], index?: string): Promise<string> {
  const tree = (await must(x, ['write-tree'], { index })).out.trim()
  return (await must(x, ['commit-tree', '-m', msg, ...parents.flatMap((p) => ['-p', p]), tree], { nosign: true })).out.trim()
}
const addFiles = (x: Cx, files: string[], index: string): Promise<unknown> =>
  must(x, ['update-index', '--add', '--remove', '-z', '--stdin'], { index, stdin: files.map((f) => `${f}\0`).join('') })

async function create(x: Cx, msg: string, w: What): Promise<string> {
  if (!(await revParse(x, 'HEAD'))) die('You do not have the initial commit yet')
  const sum = await summary(x)
  const head = w.tree && !w.index ? await commitTree(x, 'pre-stash index', ['HEAD']) : 'HEAD'
  const index = await commitTree(x, `index on ${sum}`, [head])
  const parents = [head, index]
  try {
    if (w.untracked) {
      const files = await untrackedFiles(x, w.untracked === 'all')
      await addFiles(x, files, 'stash-untracked')
      parents.push(await commitTree(x, `untracked files on ${sum}`, [], 'stash-untracked'))
    }
    await must(x, ['read-tree', index], { index: 'stash-worktree' })
    if (w.tree) await addFiles(x, await qItems(x, 'diff', '-z', '--name-only', head), 'stash-worktree')
    return await commitTree(x, msg, parents, 'stash-worktree')
  } finally {
    await x.fs({ op: 'drop-index', index: 'stash-untracked' })
    await x.fs({ op: 'drop-index', index: 'stash-worktree' })
  }
}

async function save(x: Cx, msg: string, w: What, ref = 'refs/stash'): Promise<void> {
  const any = (w.index && (await stagedFiles(x)).length) || (w.tree && (await unstagedFiles(x)).length) ||
    (w.untracked && (await untrackedFiles(x, w.untracked === 'all')).length)
  if (!any) die(`No ${!w.index ? 'unstaged' : !w.tree ? 'staged' : 'local'} changes to save`)
  const c = await create(x, msg, w)
  await must(x, ['update-ref', '--create-reflog', '-m', msg, ref, c, (await revParse(x, ref)) ?? ''])
  if (w.keep === 'all') return
  if (w.keep === 'worktree') {
    // 只拿走已暂存的那部分:索引和工作区各反着打一遍。
    const patch = (await x.io.read(['diff', '--cached', '--no-ext-diff', '--binary'])) ?? ''
    await x.git(['apply', '--reverse', '--cached', '--ignore-space-change', '-'], { stdin: patch })
    await x.git(['apply', '--reverse', '--ignore-space-change', '-'], { stdin: patch })
    return
  }
  await must(x, w.keep === 'index' ? ['checkout', '--', '.'] : ['reset', '--hard', 'HEAD', '--'])
  if (w.untracked) await must(x, ['clean', '--force', '-d', ...(w.untracked === 'all' ? ['-x'] : [])])
}

/** 先原样(含索引)放回,再退到不管索引,还不行就用补丁。 */
export async function applyStash(x: Cx, action: 'apply' | 'pop', s: string): Promise<void> {
  const run = async (...a: string[]): Promise<boolean> => {
    const r = await x.git(['stash', ...a], { quiet: true })
    // 0 = 干净;1 且不是一上来就 error: = 冲突已经写进工作区。
    return r.ok || (r.code === 1 && !/^error: /.test(r.err || r.out))
  }
  if (await run(action, '--index', s)) return
  if (await run('apply', s)) return
  const range = `${s}^..${s}`
  const stashed = await qItems(x, 'diff', '-z', '--name-only', range, '--')
  const bad = [...new Set([...(await unstagedFiles(x, ...stashed)), ...(await untrackedFiles(x, false, ...stashed))])].sort()
  let how = '--3way'
  if (bad.length) {
    const k = await x.char(`Could not apply stash because of unstaged changes.\n\nTo do a tree-way merge, these files have to be staged\n${bad.map((f) => `  ${f}`).join('\n')}\n\n[s] stage file${bad.length > 1 ? 's' : ''} and apply with "git apply --3way", \n[r] apply with "git apply --reject", or \n[c] cancel `, 'src')
    if (k === 'c') return
    if (k === 'r') how = '--reject'
    else await must(x, ['add', '--', ...bad])
  }
  await must(x, ['apply', how, '-'], { stdin: (await x.io.read(['diff', '--binary', range])) ?? '' })
}

const snapshot = (w: (x: Cx) => What) => async (x: Cx): Promise<void> => save(x, `WIP on ${await summary(x)}`, w(x))

export const STASH: Cmds = {
  async 'magit-stash-both'(x) {
    if ((await merging(x)) && !(await x.yn("Stashing and resetting during a merge conflict.  Applying the resulting stash won't restore the merge state.  Proceed anyway? "))) die('Abort')
    await save(x, await readMsg(x), { index: true, tree: true, untracked: untrackedArg(x) })
  },
  'magit-stash-index': async (x) => save(x, await readMsg(x), { index: true, tree: false, untracked: null, keep: 'worktree' }),
  'magit-stash-worktree': async (x) => save(x, await readMsg(x), { index: false, tree: true, untracked: untrackedArg(x), keep: 'index' }),
  'magit-stash-keep-index': async (x) => save(x, await readMsg(x), { index: true, tree: true, untracked: untrackedArg(x), keep: 'index' }),
  'magit-snapshot-both': snapshot((x) => ({ index: true, tree: true, untracked: untrackedArg(x), keep: 'all' })),
  'magit-snapshot-index': snapshot(() => ({ index: true, tree: false, untracked: null, keep: 'all' })),
  'magit-snapshot-worktree': snapshot((x) => ({ index: false, tree: true, untracked: untrackedArg(x), keep: 'all' })),
  async 'magit-stash-push'(x) {
    const files = x.files('magit-stash-push')
    await must(x, ['stash', 'push', ...x.args('magit-stash-push'), ...(files.length ? ['--', ...files] : [])])
  },
  'magit-stash-apply': async (x) => applyStash(x, 'apply', await readStash(x, 'Apply stash')),
  'magit-stash-pop': async (x) => applyStash(x, 'pop', await readStash(x, 'Pop stash')),
  async 'magit-stash-drop'(x) {
    let list = regionValues(x, ['stash'])
    if (list) await confirm(x, list.length === 1 ? `Drop ${list[0]}` : `${list.join('\n')}\n\nDrop ${list.length} stashes`)
    else list = [await readStash(x, 'Drop stash')]
    // 从后往前删:前面的先删,后面的编号就全变了。
    const n = (s: string): number => Number(/\d+/.exec(s)?.[0] ?? 0)
    for (const s of [...list].sort((a, b) => n(b) - n(a))) {
      x.msg(`Deleted refs/${s} (was ${await q(x, 'rev-parse', '--short', s)})`)
      await must(x, ['rev-parse', s])
      await must(x, ['stash', 'drop', s])
    }
  },
  async 'magit-stash-clear'(x) {
    const s = here(x)
    const ref = s?.t === 'stashes' && s.v ? s.v : 'refs/stash'
    await confirm(x, `Drop all stashes in ${ref}`)
    await must(x, ['update-ref', '-d', ref])
  },
  async 'magit-stash-branch'(x) {
    const s = await readStash(x, 'Branch stash')
    await must(x, ['stash', 'branch', await readName(x, 'Branch name'), s])
  },
  async 'magit-stash-branch-here'(x) {
    const s = await readStash(x, 'Branch stash')
    await must(x, ['checkout', '-b', await readName(x, 'Branch name'), x.c.branch ?? 'HEAD'])
    await applyStash(x, 'apply', s)
  },
  async 'magit-stash-format-patch'(x) {
    const s = await readStash(x, 'Create patch from stash')
    const r = await x.fs({ op: 'write', path: await revFormat(x, '0001-%f.patch', s), text: (await x.io.read(['stash', 'show', '-p', s])) ?? '' })
    if (!r.ok) die(r.error ?? 'Cannot write patch')
  },
  'magit-stash-list': async (x) => x.open({ mode: 'stashes', revs: ['refs/stash'] }),
  async 'magit-stash-show'(x) {
    const s = (x.arg === null ? stashAt(x) : null) ?? (await readStash(x, 'Show stash'))
    x.open({ mode: 'stash', revs: [s], args: x.args('magit-diff').filter((a) => a !== '--stat'), files: x.files('magit-diff') })
  }
}
