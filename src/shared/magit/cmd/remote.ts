// 推、拉、取、远端:magit-push.el / magit-pull.el / magit-fetch.el / magit-remote.el。
import type { Cmds, Cx } from '../cx'
import {
  confirm, currentRemote, die, fullRef, isAncestor, isBranch, localBranches, must, primaryRemote, q, qLines, readBranch,
  readLocalOrCommit, readName, readOtherLocalBranch, readRemote, readRemoteBranch, readRemoteOrUrl, readTag, readUpstream,
  remoteBranchAt, remoteBranches, setConfig, splitRemote, unsetConfig, upstream
} from '../cx'

const cur = (x: Cx): string => x.c.branch ?? die('No branch is checked out')

export const pushRemoteName = (x: Cx, b: string | null): string | null =>
  (b && x.c.cfg(`branch.${b}.pushremote`)) || x.c.cfg('remote.pushdefault')
const pushKey = (x: Cx): string => (x.c.branch ? `branch.${x.c.branch}.pushRemote` : 'remote.pushDefault')

/** `/path`、`user@host`、URL:没起名字的上游(magit--unnamed-upstream-p)。 */
export const unnamed = (remote: string | null, merge: string | null): boolean =>
  !!remote && /^\.{0,2}\/|[:@]/.test(remote) && !!merge?.startsWith('refs/')
export const valid = (x: Cx, remote: string | null, merge: string | null): boolean =>
  !!remote && (remote === '.' || x.c.remotes.includes(remote)) && !!merge?.startsWith('refs/')

/** 跟踪引用 → 它在远端叫什么。 */
export function tracked(x: Cx, name: string): [string, string] | null {
  const ref = fullRef(x, name)
  if (!ref) return null
  for (const r of x.c.remotes) for (const spec of x.c.cfgAll(`remote.${r}.fetch`)) {
    const m = /^\+?([^:]+):(.+)$/.exec(spec)
    if (!m) continue
    const [src, dst] = [m[1], m[2]]
    if (!dst.includes('*')) {
      if (dst === ref) return [r, src]
      continue
    }
    const [a, b] = dst.split('*')
    if (ref.startsWith(a) && ref.endsWith(b) && ref.length > a.length + b.length) {
      return [r, src.replace('*', ref.slice(a.length, ref.length - b.length))]
    }
  }
  return null
}

async function selectPush(x: Cx, then: string): Promise<{ b: string; remote: string; changed: boolean }> {
  const b = cur(x)
  const had = pushRemoteName(x, b)
  if (had && x.arg === null && x.c.remotes.includes(had)) return { b, remote: had, changed: false }
  const remote = await readRemote(x, `Set ${pushKey(x)} and ${then}`)
  await setConfig(x, pushKey(x), remote)
  return { b, remote, changed: true }
}

const PA = (x: Cx): string[] => x.args('magit-push')
async function push(x: Cx, src: string, target: string, args: string[]): Promise<void> {
  const [remote, name] = splitRemote(x, target) ?? die(`\`${target}' doesn't have the form REMOTE/BRANCH`)
  await must(x, ['push', '-v', ...args, remote, `${src}:${tracked(x, target) ? '' : 'refs/heads/'}${name}`])
}
const joined = (r: [string, string]): string => r.join('/')

export const PUSH: Cmds = {
  async 'magit-push-current-to-pushremote'(x) {
    const a = PA(x)
    const { b, remote, changed } = await selectPush(x, 'push there')
    if (changed) await confirm(x, `Really use "${remote}" as push-remote and push "${b}" there`)
    await must(x, ['push', '-v', ...a, remote, `refs/heads/${b}:refs/heads/${b}`])
  },
  async 'magit-push-current-to-upstream'(x) {
    let a = PA(x)
    const b = cur(x)
    let remote = x.c.cfg(`branch.${b}.remote`), merge = x.c.cfg(`branch.${b}.merge`)
    if (x.arg !== null || !(upstream(x, b) || unnamed(remote, merge) || valid(x, remote, merge))) {
      const list = [...new Set([...x.c.remotes.map((r) => `${r}/${b}`), ...remoteBranches(x)])]
      const at = await remoteBranchAt(x)
      const up = await x.read(`Set upstream of ${b} and push there`, list, { def: [at, 'origin/master'].find((v) => v && list.includes(v)) })
      const t = tracked(x, up) ?? splitRemote(x, up) ?? die(`\`${up}' doesn't have the form REMOTE/BRANCH`)
      remote = t[0]
      merge = t[1].startsWith('refs/') ? t[1] : `refs/heads/${t[1]}`
      await confirm(x, `Really use "${up}" as upstream and push "${b}" there`)
      if (!a.includes('--set-upstream')) a = ['--set-upstream', ...a]
    }
    await must(x, ['push', '-v', ...a, remote!, `${b}:${merge}`])
  },
  async 'magit-push-current'(x) {
    const b = cur(x)
    const t = await readRemoteBranch(x, `Push ${b} to`, { local: b })
    await push(x, b, joined(t), PA(x))
  },
  async 'magit-push-other'(x) {
    const src = await readLocalOrCommit(x, 'Push')
    let def: string | null = null
    const target = (b: string | null): string | null => {
      const r = b && pushRemoteName(x, b)
      return (r ? `${r}/${b}` : null) ?? (b ? upstream(x, b) : null)
    }
    if (localBranches(x).includes(src)) def = target(src)
    else if (await isAncestor(x, src, 'HEAD')) def = target(x.c.branch)
    const t = await readRemoteBranch(x, `Push ${src} to`, { def, local: src })
    await push(x, src, joined(t), PA(x))
  },
  async 'magit-push-refspecs'(x) {
    const remote = await readRemote(x, 'Push to remote')
    const v = await x.read('Push refspec,s', ['HEAD', ...localBranches(x)], { multi: true })
    await must(x, ['push', '-v', ...PA(x), remote, ...v.split(',').filter(Boolean)])
  },
  async 'magit-push-matching'(x) {
    const r = await readRemote(x, 'Push matching branches to', null, true)
    await must(x, ['push', '-v', ...PA(x), r, ':'])
  },
  async 'magit-push-tags'(x) {
    const r = await readRemote(x, 'Push tags to remote', null, true)
    await must(x, ['push', r, '--tags', ...PA(x)])
  },
  async 'magit-push-tag'(x) {
    const t = await readTag(x, 'Push tag')
    const r = await readRemote(x, `Push ${t} to remote`, null, true)
    await must(x, ['push', r, t, ...PA(x)])
  },
  async 'magit-push-notes-ref'(x) {
    const n = await readNotesRef(x, 'Push notes')
    const r = await readRemote(x, `Push ${n} to remote`, null, true)
    await must(x, ['push', r, n, ...PA(x)])
  }
}

export async function readNotesRef(x: Cx, p: string): Promise<string> {
  const def = x.c.cfg('core.notesref')?.replace(/^refs\/notes\//, '')
  const v = await x.read(p, (await qLines(x, 'for-each-ref', '--format=%(refname)', 'refs/notes')).map((r) => r.slice('refs/notes/'.length)), { must: true, def })
  return v.startsWith('refs/') ? v : `refs/notes/${v}`
}

const LA = (x: Cx): string[] => x.args('magit-pull')

export const PULL: Cmds = {
  async 'magit-pull-from-pushremote'(x) {
    const a = LA(x)
    const { b, remote } = await selectPush(x, 'pull from there')
    await must(x, ['pull', ...a, remote, b])
  },
  async 'magit-pull-from-upstream'(x) {
    const a = LA(x)
    const b = cur(x)
    let remote = x.c.cfg(`branch.${b}.remote`), merge = x.c.cfg(`branch.${b}.merge`)
    if (x.arg !== null || !(upstream(x, b) || unnamed(remote, merge))) {
      const up = await readUpstream(x, b, `Set upstream of ${b} and pull from there`)
      await must(x, ['branch', '--set-upstream-to', up, b])
      const c = await x.fresh()
      remote = c.cfg(`branch.${b}.remote`)
      merge = c.cfg(`branch.${b}.merge`)
    }
    await must(x, ['pull', ...a, remote!, merge!])
  },
  async 'magit-pull-branch'(x) {
    const a = LA(x)
    const t = await readRemoteBranch(x, 'Pull', { must: true })
    const src = tracked(x, joined(t)) ?? t
    await must(x, ['pull', ...a, ...src])
  }
}

/** 变基到「推的那头 / 上游」:跟 pull 一样会顺手把没设过的设上。 */
export const REBASE_ONTO: Cmds = {
  async 'magit-rebase-onto-pushremote'(x) {
    const { b, remote } = await selectPush(x, 'rebase onto that')
    await must(x, ['rebase', ...x.args('magit-rebase'), `${remote}/${b}`])
  },
  async 'magit-rebase-onto-upstream'(x) {
    const b = cur(x)
    let up = upstream(x, b)
    if (x.arg !== null || !up) {
      up = await readUpstream(x, b, `Set upstream of ${b} and rebase onto that`)
      await must(x, ['branch', '--set-upstream-to', up, b])
    }
    await must(x, ['rebase', ...x.args('magit-rebase'), up])
  }
}

const FA = (x: Cx): string[] => x.args('magit-fetch')
/** ls-remote 给的全名;标签的 `^{}` 不要。 */
export const remoteRefs = async (x: Cx, remote: string, ...f: string[]): Promise<string[]> => {
  const r = await x.git(['ls-remote', ...f, remote])
  if (!r.ok) die(r.err.trim() || `Cannot reach ${remote}`)
  return r.out.split('\n').map((l) => l.split('\t')[1]).filter((n) => n && !n.endsWith('^{}'))
}

export const FETCH: Cmds = {
  async 'magit-fetch-from-pushremote'(x) {
    let r = pushRemoteName(x, x.c.branch)
    if (x.arg !== null || !r || !x.c.remotes.includes(r)) {
      r = await readRemote(x, `Set ${pushKey(x)} and fetch from there`)
      await setConfig(x, pushKey(x), r)
    }
    await must(x, ['fetch', r, ...FA(x)])
  },
  async 'magit-fetch-from-upstream'(x) {
    const b = x.c.branch
    const [r, m] = b ? [x.c.cfg(`branch.${b}.remote`), x.c.cfg(`branch.${b}.merge`)] : [null, null]
    const remote = (unnamed(r, m) ? r : null) ?? currentRemote(x) ?? die('The "current" remote could not be determined')
    await must(x, ['fetch', remote, ...FA(x)])
  },
  'magit-fetch-other': async (x) => { await must(x, ['fetch', await readRemote(x, 'Fetch remote'), ...FA(x)]) },
  async 'magit-fetch-branch'(x) {
    const r = await readRemoteOrUrl(x, 'Fetch from remote or url')
    const list = x.c.remotes.includes(r)
      ? remoteBranches(x, r).map((b) => b.slice(r.length + 1))
      : (await remoteRefs(x, r, '--heads')).map((n) => n.replace(/^refs\/heads\//, ''))
    await must(x, ['fetch', r, await x.read('Fetch branch', list, {}), ...FA(x)])
  },
  async 'magit-fetch-refspec'(x) {
    const r = await readRemoteOrUrl(x, 'Fetch from remote or url')
    await must(x, ['fetch', r, await x.read('Fetch using refspec', await remoteRefs(x, r), {}), ...FA(x)])
  },
  'magit-fetch-all': async (x) => { await must(x, ['fetch', '--all', ...FA(x)]) },
  'magit-fetch-all-prune': async (x) => { await must(x, ['remote', 'update', '--prune']) },
  'magit-fetch-all-no-prune': async (x) => { await must(x, ['remote', 'update']) },
  'magit-fetch-modules': async (x) => {
    const a = x.args('magit-fetch-modules')
    await must(x, ['fetch', ...(a.includes('--verbose') ? ['--verbose'] : []), '--recurse-submodules', ...a.filter((v) => v !== '--verbose')])
  }
}

async function cleanupPush(x: Cx, old: string, now?: string): Promise<void> {
  const keys = [...(x.c.cfg('remote.pushdefault') === old ? ['remote.pushDefault'] : []),
    ...(await qLines(x, 'config', '--name-only', '--get-regexp', '^branch\\.[^.]*\\.pushremote', `^${old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))]
  for (const k of keys) await (now ? setConfig(x, k, now) : unsetConfig(x, k))
}

/** 把本地分支里跟着旧默认分支的上游都换过去(magit--set-default-branch)。 */
async function switchDefault(x: Cx, now: string, old: string): Promise<void> {
  const remote = primaryRemote(x) ?? die('Cannot determine primary remote')
  const list = (await qLines(x, 'for-each-ref', 'refs/heads', '--format=%(refname:short)%09%(upstream:short)')).map((l) => l.split('\t'))
  const e = list.find((l) => l[0] === old)
  if (e && !list.some((l) => l[0] === now)) {
    await must(x, ['branch', '-m', old, now])
    e[0] = now
    await x.fresh()
  }
  const to = isBranch(x, now) ? now : `${remote}/${now}`
  for (const [b, up] of list) {
    if (up === old) await must(x, ['branch', '--set-upstream-to', to, b])
    else if (up === `${remote}/${old}`) await must(x, ['branch', '--set-upstream-to', `${remote}/${now}`, b])
  }
}

const REFSPEC = /^(\+)?([^:]+):(.*)$/
const globRe = (s: string): RegExp => new RegExp(`^${s.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)

export const REMOTE: Cmds = {
  async 'magit-remote-add'(x) {
    const a = x.args('magit-remote')
    const origin = x.c.cfg('remote.origin.url')
    const name = await readName(x, 'Remote name')
    const m = origin ? /([^:/]+)\/[^/]+(\.git)?$/.exec(origin) : null
    const init = origin && m ? origin.slice(0, m.index) + name + origin.slice(m.index + m[1].length) : null
    const url = await readName(x, 'Remote url', init)
    const set = !x.c.cfg('remote.pushdefault') && (await x.yn(`Set \`remote.pushDefault' to "${name}"? `))
    await must(x, ['remote', 'add', ...a, name, url])
    if (set) await setConfig(x, 'remote.pushDefault', name)
  },
  async 'magit-remote-rename'(x) {
    const old = await readRemote(x, 'Rename remote')
    const now = await readName(x, `Rename ${old} to`)
    if (old === now) return
    await must(x, ['remote', 'rename', old, now])
    await cleanupPush(x, old, now)
  },
  async 'magit-remote-remove'(x) {
    const r = await readRemote(x, 'Delete remote')
    await must(x, ['remote', 'rm', r])
    await cleanupPush(x, r)
  },
  'magit-remote-prune': async (x) => { await must(x, ['remote', 'prune', await readRemote(x, 'Prune stale branches of remote')]) },
  async 'magit-remote-prune-refspecs'(x) {
    const r = await readRemote(x, 'Prune refspecs of remote')
    const mine = [...x.c.refs.keys()].filter((n) => n.startsWith(`refs/remotes/${r}/`))
    const theirs = await remoteRefs(x, r)
    const key = `remote.${r}.fetch`
    const specs = x.c.cfgAll(key)
    const stale = specs.flatMap((s): { s: string; refs: string[] }[] => {
      const m = REFSPEC.exec(s)
      if (!m || theirs.some((n) => globRe(m[2]).test(n))) return []
      return [{ s, refs: mine.filter((n) => globRe(m[3]).test(n)) }]
    })
    if (!stale.length) {
      x.msg(`No stale refspecs for remote "${r}"`)
      return
    }
    if (stale.length === specs.length) {
      const k = await x.char(`All of ${r}'s refspecs are stale.  replace with [d]efault refspec, [r]emove remote, or [a]abort `, 'dra')
      if (k === 'a') die('Abort')
      if (k === 'r') {
        await must(x, ['remote', 'rm', r])
        return
      }
      await must(x, ['config', '--replace-all', key, `+refs/heads/*:refs/remotes/${r}/*`])
    }
    const total = stale.reduce((n, e) => n + e.refs.length, 0)
    await confirm(x, stale.length === 1
      ? `Prune stale refspec ${stale[0].s} and ${stale[0].refs.length === 1 ? `branch ${stale[0].refs[0]}` : `${stale[0].refs.length} branches`}`
      : `${stale.map((e) => [e.s, ...e.refs.map((n) => `  ${n}`)].join('\n')).join('\n')}\n\nPrune ${stale.length} stale refspecs and ${total} branches`)
    for (const e of stale) {
      await x.git(['config', '--unset', key, `^${e.s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`], { quiet: true })
      for (const n of e.refs) await must(x, ['update-ref', '-d', n])
    }
  },
  async 'magit-remote-set-head'(x) {
    const r = await readRemote(x, 'Set HEAD for remote')
    const b = x.arg !== null ? (await readBranch(x, `Set ${r}/HEAD to`)).slice(r.length + 1) : '--auto'
    await must(x, ['remote', 'set-head', r, b])
  },
  'magit-remote-unset-head': async (x) => { await must(x, ['remote', 'set-head', await readRemote(x, 'Unset HEAD for remote'), '--delete']) },
  async 'magit-remote-unshallow'(x) {
    const r = currentRemote(x) ?? (await readRemote(x, 'Delete remote'))
    const specs = x.c.cfgAll(`remote.${r}.fetch`)
    const std = `+refs/heads/*:refs/remotes/${r}/*`
    if (specs.length === 1 && !specs[0].includes('*') && (await x.yn(`Also replace refspec ${specs[0]} with ${std}? `))) {
      await setConfig(x, `remote.${r}.fetch`, std)
    }
    await must(x, ['fetch', '--unshallow', r])
  },
  async 'magit-update-default-branch'(x) {
    const remote = primaryRemote(x) ?? die('Cannot determine primary remote')
    const read = async (): Promise<string | null> =>
      (await q(x, 'symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`))?.slice(remote.length + 1) || null
    let old = await read()
    await must(x, ['fetch', '--prune'])
    await must(x, ['remote', 'set-head', '--auto', remote])
    const now = (await read()) ?? die('Cannot determine new default branch')
    await x.fresh()
    if (old === now) {
      old = await x.text(`Name of default branch is still \`${old}', but the upstreams of some local branches might need updating.\nName of upstream branches to replace with \`${now}'`)
      if (old) await switchDefault(x, now, old)
      return
    }
    old ??= await readOtherLocalBranch(x, `Name of old default branch to be renamed to \`${now}'`, now, 'master')
    if (!(await x.yn(`Default branch changed from \`${old}' to \`${now}' on ${remote}.  Do the same locally?`))) die('Abort')
    await switchDefault(x, now, old)
  }
}
