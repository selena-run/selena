// 分支:magit-branch.el。
import type { Cmds, Cx } from '../cx'
import {
  anyModified, branchAt, branches, confirm, die, fullRef, GitFailed, isAncestor, isBranch, localBranches, mainBranch, must,
  previousBranch, q, qLines, readBranchOrCommit, readLocalBranch, readName, readNewBranch, readOtherBranchOrCommit,
  readOtherLocalBranch, readStart, readUpstream, regionValues, remoteBranches, revEq, setConfig, splitRemote,
  unsetConfig, upstream
} from '../cx'

const A = (x: Cx): string[] => x.args('magit-branch')
const heads = (b: string): string => `refs/heads/${b}`

/** magit-branch-unset-pushRemote */
export async function dropPushRemote(x: Cx, b: string): Promise<void> {
  if (x.c.cfg(`branch.${b}.pushremote`)) await unsetConfig(x, `branch.${b}.pushRemote`)
}

/** spin-off / spin-out 共用:把当前分支上没推的提交挪到新分支。 */
async function spin(x: Cx, name: string, checkout: boolean): Promise<void> {
  const from = regionValues(x, ['commit'])?.at(-1) ?? null
  if (isBranch(x, name)) die(`Cannot spin off ${name}.  It already exists`)
  if (!checkout && (await anyModified(x))) {
    x.msg('Staying on HEAD due to uncommitted changes')
    checkout = true
  }
  const cur = x.c.branch
  if (!cur) {
    await must(x, checkout ? ['checkout', '-b', name] : ['branch', name])
    return
  }
  const up = upstream(x, cur)
  if (from) {
    if (!(await isAncestor(x, from, cur))) die(`Cannot spin off ${name}.  ${from} is not reachable from ${cur}`)
    if (up && (await isAncestor(x, from, up))) die(`Cannot spin off ${name}.  ${from} is ancestor of upstream ${up}`)
  }
  await must(x, checkout ? ['checkout', '-b', name, cur] : ['branch', name, cur])
  const base = up && (from ? `${from}^` : await q(x, 'merge-base', cur, up))
  if (!base || (await revEq(x, base, cur))) return
  if (checkout) await must(x, ['update-ref', '-m', `reset: moving to ${base}`, heads(cur), base])
  else await must(x, ['reset', '--hard', base])
}

/** magit-branch-merged-p:先看它自己的上游,再看 `target`(缺省是当前分支)。 */
const isMerged = async (x: Cx, b: string, target?: string | true | null): Promise<boolean> => {
  const ref = fullRef(x, b) ?? b
  const up = localBranches(x).includes(b) ? upstream(x, b) : null
  if (up && !(await isAncestor(x, ref, up))) return false
  // 要脱离 HEAD 再删:别的随便哪条本地分支包着它就算数。
  if (target === true) {
    return (await qLines(x, 'for-each-ref', '--format=%(refname:short)', `--contains=${ref}`, 'refs/heads')).some((h) => h !== b)
  }
  const t = target ?? x.c.branch
  return !!t && isAncestor(x, ref, t)
}

async function deleteCurrent(x: Cx, b: string, sure: boolean): Promise<void> {
  const main = mainBranch(x)
  const to = main && main !== b ? main : null
  const k = await x.char(`Branch ${b} is checked out.  [d]etach HEAD & delete, ${to ? `[c]heckout ${to} & delete, ` : ''}or [a]bort `, to ? 'dca' : 'da')
  if (k === 'a') die('Abort')
  if (!sure && !(await isMerged(x, b, k === 'c' ? to : true))) await confirm(x, `Delete unmerged branch ${b}`)
  await must(x, k === 'c' && to ? ['checkout', to] : ['checkout', '--detach'])
}

async function deleteRemote(x: Cx, list: string[], force: boolean): Promise<void> {
  const refs = list.map((b) => `refs/remotes/${b}`)
  const remote = splitRemote(x, list[0])?.[0] ?? die(`Cannot determine remote of ${list[0]}`)
  const names = list.map((b) => b.slice(remote.length + 1))
  const all = await x.yn(list.length === 1
    ? `Deleting local ${refs[0]}.  Also delete on ${remote}? `
    : `${refs.join('\n')}\n\nDeleting ${refs.length} local refs.  Also delete on ${remote}? `)
  if (!all) {
    for (const r of refs) await must(x, ['update-ref', '-d', r])
    return
  }
  const r = await x.git(['push', ...(force ? ['--no-verify'] : []), remote, ...names.map((n) => `:${n}`)])
  if (r.ok) return
  if (r.code !== 1) throw new GitFailed(r)
  // 远端早就没有了:只抹本地的跟踪引用。
  const left = (await qLines(x, 'ls-remote', '--heads', remote)).map((l) => l.split('\t')[1]?.slice('refs/heads/'.length))
  await x.fresh()
  x.msg('Some remote branches no longer exist.  Deleting just the local tracking refs instead...')
  for (const n of names) if (!left.includes(n) && x.c.refs.has(`refs/remotes/${remote}/${n}`)) await x.git(['update-ref', '-d', `refs/remotes/${remote}/${n}`])
}

async function del(x: Cx): Promise<void> {
  const force = x.arg !== null
  let list = regionValues(x, ['branch'], true)
  if (list) await confirm(x, `${list.join('\n')}\n\nDelete ${list.length} branches`)
  else list = [await readPreferOther(x, force ? 'Force delete branch' : 'Delete branch')]
  let sure = force
  if (!force) {
    const un: string[] = []
    for (const b of list) if (!(await isMerged(x, b))) un.push(b)
    if (un.length) {
      const yes = await x.yn(un.length === 1 ? `Delete unmerged branch ${un[0]}? ` : `${un.join('\n')}\n\nDelete ${un.length} unmerged branches? `)
      if (yes) sure = true
      else {
        list = list.filter((b) => !un.includes(b))
        if (!list.length) die('Abort')
      }
    }
  }
  if (remoteBranches(x).includes(list[0]) && !localBranches(x).includes(list[0])) {
    await deleteRemote(x, list, force)
    return
  }
  if (list.length > 1) list = list.filter((b) => b !== x.c.branch)
  else if (list[0] === x.c.branch) {
    await deleteCurrent(x, list[0], sure)
    sure = true
  }
  for (const b of list) await dropPushRemote(x, b)
  await must(x, ['branch', sure ? '-D' : '-d', ...list])
}

async function readPreferOther(x: Cx, prompt: string): Promise<string> {
  const s = x.at.at(-1)
  const list = branches(x)
  let def = s?.t === 'branch' ? s.v ?? null : null
  if (!def) {
    const at = s?.t === 'commit' && s.v ? await qLines(x, 'for-each-ref', '--format=%(refname:short)', '--points-at', s.v, 'refs/heads', 'refs/remotes') : []
    const have = at.filter((b) => list.includes(b))
    def = (have.length === 1 ? have[0] : have.find((b) => b !== x.c.branch)) ?? (await previousBranch(x)) ?? have[0] ?? null
  }
  return x.read(prompt, list, { must: true, def })
}

const SHELF = 'refs/shelved/'
async function readShelved(x: Cx, prompt: string): Promise<string> {
  const list = (await qLines(x, 'for-each-ref', '--format=%(refname)', SHELF)).map((r) => r.slice(SHELF.length))
  const at = x.at.at(-1)?.v ?? null
  return x.read(prompt, list, { must: true, def: at && list.includes(at) ? at : null })
}

export const BRANCH: Cmds = {
  async 'magit-checkout'(x) {
    await must(x, ['checkout', ...A(x), await readOtherBranchOrCommit(x, 'Checkout')])
  },
  async 'magit-branch-create'(x) {
    const { name, start } = await readNewBranch(x, 'Create branch')
    await must(x, ['branch', name, start])
  },
  async 'magit-branch-and-checkout'(x) {
    const { name, start } = await readNewBranch(x, 'Create and checkout branch')
    if (/^stash@\{\d+\}$/.test(start)) await must(x, ['stash', 'branch', name, start])
    else await must(x, ['checkout', ...A(x), '-b', name, start])
  },
  async 'magit-branch-checkout'(x) {
    const local = localBranches(x)
    const tail = (b: string): string => b.slice(b.indexOf('/') + 1)
    const remote = remoteBranches(x).filter((b) => !['HEAD', ...local].includes(tail(b)))
    const list = [...local.filter((b) => b !== x.c.branch), ...remote]
    const at = await branchAt(x)
    const pick = await x.read('Checkout branch', list, { def: at && [at, tail(at)].find((b) => list.includes(b)) })
    if (/^-|\s/.test(pick)) die(`Invalid name: ${pick}`)
    if (local.includes(pick)) {
      await must(x, ['checkout', ...A(x), pick])
      return
    }
    const track = remote.includes(pick)
    const name = track ? tail(pick) : pick
    const start = track ? pick : await readStart(x, 'Create', name)
    if (await anyModified(x, true)) die('Cannot checkout when there are uncommitted changes')
    await must(x, ['checkout', ...A(x), '-b', name, start])
    const s = remoteBranches(x).includes(start) ? splitRemote(x, start) : null
    if (s && s[1] === name && s[0] !== x.c.cfg('remote.pushdefault')) await setConfig(x, `branch.${name}.pushRemote`, s[0])
  },
  async 'magit-branch-orphan'(x) {
    const { name, start } = await readNewBranch(x, 'Create and checkout orphan branch')
    await must(x, ['checkout', '--orphan', name, start])
  },
  'magit-branch-spinoff': async (x) => spin(x, await readName(x, 'Spin off branch'), true),
  'magit-branch-spinout': async (x) => spin(x, await readName(x, 'Spin out branch'), false),
  async 'magit-branch-reset'(x) {
    const b = await readLocalBranch(x, 'Reset branch')
    const to = await readBranchOrCommit(x, `Reset ${b} to`, upstream(x, b), b)
    if (b === x.c.branch) {
      if (await anyModified(x)) await confirm(x, 'Uncommitted changes will be lost.  Proceed')
      await must(x, ['reset', '--hard', to, '--'])
    } else await must(x, ['update-ref', '-m', `reset: moving to ${to}`, heads(b), to])
    if (x.arg !== null && isBranch(x, to)) await must(x, ['branch', `--set-upstream-to=${to}`, b])
  },
  'magit-branch-delete': del,
  async 'magit-branch-rename'(x) {
    const old = await readLocalBranch(x, 'Rename branch')
    const name = await readName(x, `Rename branch '${old}' to`)
    if (old === name) die('Old and new branch names are the same')
    const force = x.arg !== null
    await must(x, ['branch', force ? '-M' : '-m', old, name])
    const def = x.c.cfg('remote.pushdefault')
    const own = x.c.cfg(`branch.${old}.pushremote`)
    const other = x.c.cfg(`branch.${name}.pushremote`)
    // `git branch -m` 自己会把 branch.<old>.* 整段搬过去,这里只管它搬完之后还差的。
    if (own && other && force) await setConfig(x, `branch.${name}.pushRemote`, own)
    const remote = own ?? def
    if ((force ? own : other ?? own) !== own || !remote) return
    if (!x.c.refs.has(`refs/remotes/${remote}/${old}`) || x.c.refs.has(`refs/remotes/${remote}/${name}`)) return
    if (await x.yn(`Also rename "${old}" to "${name}" on "${remote}"?`)) {
      await must(x, ['push', '-v', remote, `${remote}/${old}:refs/heads/${name}`, `:refs/heads/${old}`])
    }
  },
  async 'magit-branch-shelve'(x) {
    const b = await readOtherLocalBranch(x, 'Shelve branch')
    const old = heads(b)
    const day = (await q(x, 'show', '-s', '--format=%cs', old)) ?? ''
    const to = `${SHELF}${day}-${b}`
    await must(x, ['update-ref', to, old, ''])
    await x.fs({ op: 'move-reflog', from: old, to })
    await dropPushRemote(x, b)
    await must(x, ['branch', '-D', b])
  },
  async 'magit-branch-unshelve'(x) {
    const b = await readShelved(x, 'Unshelve branch')
    const name = b.replace(/^\d{4}-\d\d-\d\d-/, '')
    await must(x, ['update-ref', heads(name), SHELF + b, ''])
    await x.fs({ op: 'move-reflog', from: SHELF + b, to: heads(name) })
    await must(x, ['update-ref', '-d', SHELF + b])
  },
  async 'magit-delete-shelved-branch'(x) {
    const b = await readShelved(x, 'Delete shelved branch')
    await must(x, ['update-ref', '-d', SHELF + b])
  },
  async 'magit-branch.<branch>.merge/remote'(x) {
    const b = x.c.branch ?? (await readLocalBranch(x, 'Configure branch'))
    if (upstream(x, b)) {
      await unsetConfig(x, `branch.${b}.merge`)
      await unsetConfig(x, `branch.${b}.remote`)
      return
    }
    const up = await readUpstream(x, b)
    await must(x, ['branch', `--set-upstream-to=${up}`, b])
  }
}
