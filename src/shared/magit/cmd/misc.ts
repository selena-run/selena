// bisect、worktree、稀疏检出、子模块、subtree、补丁、bundle、clone,以及界面级的命令。
import type { Cmds, Cx } from '../cx'
import {
  anyModified, anyStaged, anyUnstaged, bisecting, confirm, confirmFiles, die, fileAt, fileOf, here, isAncestor, itemsPrompt,
  localBranches, must, q, qItems, qLines, readBranch, branchOrCommitAt, readBranchOrCommit, readName, readNewBranch, readOtherBranchOrCommit,
  readRemote, readRemoteOrUrl, readTag, refnames, regionValues, upstream, valueIf
} from '../cx'
import { assertCommit, stamp } from './commit'
import { readRange } from './diff'
import { rewritable } from './sequence'
import { remoteRefs } from './remote'

const optOf = (args: string[], name: string): string | null => args.find((a) => a.startsWith(name))?.slice(name.length) ?? null
const noDash = (v: string): string => (v.startsWith('-') ? die(`Invalid value: ${v}`) : v)

// ── bisect ─────────────────────────────────────────────────────────────────────

async function bisect(x: Cx, ...args: string[]): Promise<void> {
  if (args[0] !== 'start' && !(await bisecting(x))) die('Not bisecting')
  x.msg('Bisecting...')
  const r = await must(x, ['bisect', ...args])
  await x.fs({ op: 'bisect-output', text: r.out })
  x.msg('Bisecting...done')
}
async function terms(x: Cx): Promise<[string, string]> {
  const t = ((await x.io.file(`${x.c.gitDir}/BISECT_TERMS`)) ?? '').split('\n')
  return t[0] && t[1] ? [t[0], t[1]] : die('Not bisecting')
}

export const BISECT: Cmds = {
  async 'magit-bisect-start'(x) {
    if (await bisecting(x)) die('Already bisecting')
    const args = x.args('magit-bisect')
    const nw = optOf(args, '--term-new='), old = optOf(args, '--term-old=')
    const bad = await readBranchOrCommit(x, `Start bisect with ${nw ?? 'bad'} revision`)
    const good = await readOtherBranchOrCommit(x, `${old ?? 'Good'} revision`, bad)
    if (!(await isAncestor(x, good, bad))) die(`The ${old ?? 'good'} revision (${good}) has to be an ancestor of the ${nw ?? 'bad'} one (${bad})`)
    if (await anyModified(x)) die('Cannot bisect with uncommitted changes')
    await bisect(x, 'start', ...args, bad, good)
  },
  async 'magit-bisect-reset'(x) {
    await confirm(x, 'Reset bisect')
    await must(x, ['bisect', 'reset'])
    await x.fs({ op: 'bisect-output', text: null })
  },
  'magit-bisect-good': async (x) => bisect(x, (await terms(x))[1]),
  'magit-bisect-bad': async (x) => bisect(x, (await terms(x))[0]),
  async 'magit-bisect-mark'(x) {
    const [nw, old] = await terms(x)
    await bisect(x, (await x.char(`Mark HEAD as ${nw} ([n]ew) or ${old} ([o]ld)`, 'no')) === 'n' ? nw : old)
  },
  'magit-bisect-skip': async (x) => bisect(x, 'skip')
}

// ── worktree ───────────────────────────────────────────────────────────────────

export interface Worktree { path: string; commit: string | null; branch: string | null; bare: boolean }
export async function worktrees(x: Cx): Promise<Worktree[]> {
  const out: Worktree[] = []
  for (const l of await qItems(x, 'worktree', 'list', '--porcelain', '-z')) {
    const [k, ...r] = l.split(' ')
    const v = r.join(' ')
    if (k === 'worktree') out.push({ path: v, commit: null, branch: null, bare: false })
    else if (k === 'HEAD') out[out.length - 1].commit = v
    else if (k === 'branch') out[out.length - 1].branch = v.replace('refs/heads/', '')
    else if (k === 'bare') out[out.length - 1].bare = true
  }
  return out
}
/** 默认放在旁边:`<仓库名>_<分支>`。 */
async function readTreeDir(x: Cx, rev: string, isBr: boolean): Promise<string> {
  const top = x.io.root.replace(/\/+$/, '')
  const cut = top.lastIndexOf('/') + 1
  const name = top.slice(cut).replace(/_.*$/, '')
  return x.path(`Checkout ${rev} in new worktree: `, { dir: true, base: top.slice(0, cut), def: `${name}_${isBr ? rev.replaceAll('/', '-') : ''}` })
}
const isMain = async (x: Cx, w: string): Promise<boolean> => (await worktrees(x))[0]?.path === w.replace(/\/+$/, '')

export const WORKTREE: Cmds = {
  async 'magit-worktree-checkout'(x) {
    const used = (await worktrees(x)).map((w) => w.branch)
    const names = [...refnames(x), ...(await headRefs(x))].filter((b) => !used.includes(b))
    const at = await branchOrCommitAt(x)
    const c = noDash(await x.read('In new worktree; checkout', at && !names.includes(at) && !used.includes(at) ? [at, ...names] : names, {
      def: at && !used.includes(at) ? at : null
    }))
    const dir = await readTreeDir(x, c, localBranches(x).includes(c))
    await must(x, ['worktree', 'add', dir, c])
    x.status(dir)
  },
  async 'magit-worktree-branch'(x) {
    const { name, start } = await readNewBranch(x, 'In new worktree; checkout new branch')
    const dir = await readTreeDir(x, name, true)
    await must(x, ['worktree', 'add', '-b', name, dir, start])
    x.status(dir)
  },
  async 'magit-worktree-move'(x) {
    const list = (await worktrees(x)).slice(1).map((w) => w.path)
    const w = await x.read('Move worktree', list, { must: true, def: valueIf(x, 'worktree') })
    const to = await x.path('Move worktree to: ', { dir: true })
    if (await isMain(x, w)) die('You may not move the main working tree')
    const inside = (await x.fs({ op: 'exists', path: to })).ok
    const r = await x.git(['worktree', 'move', w, to])
    if (r.ok && w === x.io.root.replace(/\/+$/, '')) x.status(inside ? `${to.replace(/\/+$/, '')}/${w.split('/').at(-1)}` : to)
  },
  async 'magit-worktree-delete'(x) {
    const all = await worktrees(x)
    const w = await x.read('Delete worktree', all.slice(1).map((v) => v.path), { must: true, def: valueIf(x, 'worktree') })
    if (await isMain(x, w)) die(`Deleting ${w} would delete the shared .git directory`)
    await confirmFiles(x, 'Trash', [w])
    const r = await x.fs({ op: 'trash', files: [w] })
    if (!r.ok) die(r.error ?? 'Could not move the worktree to the trash')
    const self = w === x.io.root.replace(/\/+$/, '')
    await must(x, ['worktree', 'prune'], self ? { dir: all[0].path } : {})
    if (self) x.status(all[0].path)
  },
  async 'magit-worktree-status'(x) {
    const top = x.io.root.replace(/\/+$/, '')
    x.status(valueIf(x, 'worktree') ?? (await x.read('Show status for worktree', (await worktrees(x)).map((w) => w.path).filter((p) => p !== top), { must: true })))
  }
}
const headRefs = async (x: Cx): Promise<string[]> => {
  const have = await x.io.list(x.c.gitDir)
  return ['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].filter((h) => have.includes(h))
}

// ── 稀疏检出 ───────────────────────────────────────────────────────────────────

const onoff = async (x: Cx, k: string): Promise<boolean> => (await q(x, 'config', '--type=bool', '--get', k)) === 'true'
async function coneOn(x: Cx): Promise<void> {
  if (!(await onoff(x, 'core.sparseCheckout'))) await must(x, ['sparse-checkout', 'init', '--cone'])
  else if (!(await onoff(x, 'core.sparseCheckoutCone'))) die("Magit's sparse checkout functionality requires cone mode")
}
const headDirs = async (x: Cx): Promise<string[]> =>
  (await qItems(x, 'ls-tree', '-r', '-d', '-z', '--name-only', 'HEAD')).map((d) => `${d}/`)
const readDirs = async (x: Cx, p: string, dirs: string[]): Promise<string[]> =>
  (await x.read(p, dirs, { must: true, multi: true })).split(',').map((d) => noDash(d.trim())).filter(Boolean)

export const SPARSE: Cmds = {
  'magit-sparse-checkout-enable': async (x) => void (await must(x, ['sparse-checkout', 'init', '--cone', ...x.args('magit-sparse-checkout')])),
  async 'magit-sparse-checkout-set'(x) {
    const d = await readDirs(x, 'Include these directories: ', await headDirs(x))
    await coneOn(x)
    await must(x, ['sparse-checkout', 'set', ...d])
  },
  async 'magit-sparse-checkout-add'(x) {
    const have = (await onoff(x, 'core.sparseCheckoutCone')) ? (await qLines(x, 'sparse-checkout', 'list')).map((d) => `${d}/`) : []
    const d = await readDirs(x, 'Add these directories: ', (await headDirs(x)).filter((v) => !have.some((h) => v.startsWith(h))))
    await coneOn(x)
    await must(x, ['sparse-checkout', 'add', ...d])
  },
  'magit-sparse-checkout-reapply': async (x) => void (await must(x, ['sparse-checkout', 'reapply'])),
  'magit-sparse-checkout-disable': async (x) => void (await must(x, ['sparse-checkout', 'disable']))
}

// ── 子模块 ─────────────────────────────────────────────────────────────────────

export const modulePaths = async (x: Cx): Promise<string[]> =>
  (await qItems(x, 'ls-files', '-z', '--stage')).flatMap((l) => /^160000 [0-9a-f]{40,} 0\t(.+)$/.exec(l)?.[1] ?? [])
const populated = async (x: Cx, m: string): Promise<boolean> => (await x.io.list(`${x.io.root}/${m}`)).includes('.git')
const moduleAt = (x: Cx): string | null => {
  const m = [...x.at].reverse().find((s) => s.t === 'module')
  return m?.v ?? null
}

async function readModules(x: Cx, verb: string, want?: boolean): Promise<string[]> {
  const fits = async (m: string): Promise<boolean> => want === undefined || (await populated(x, m)) === want
  const pick = async (l: string[]): Promise<string[]> => {
    const ok = await Promise.all(l.map(fits))
    return l.filter((_, i) => ok[i])
  }
  if (x.arg !== null) {
    const all = await pick(await modulePaths(x))
    return all.length ? all : die(want === undefined ? 'No modules available' : `No modules satisfying magit-module-${want ? '' : 'no-'}worktree-p available`)
  }
  const sel = regionValues(x, ['module'])
  if (sel?.length) {
    const ok = await pick(sel)
    if (!ok.length) die('No modules satisfying the predicate selected')
    if (sel.length > 1) await confirm(x, itemsPrompt((m) => `${verb} ${m}`, (n) => `${verb} ${n} modules`, ok))
    return ok
  }
  const at = moduleAt(x)
  return [await x.read(`${verb} module`, await pick(await modulePaths(x)), { must: true, def: at && (await fits(at)) ? at : null })]
}
const subArgs = (x: Cx, ...allow: string[]): string[] => x.args('magit-submodule').filter((a) => allow.includes(a))
const sub = (verb: string, want: boolean | undefined, argv: string[], ...allow: string[]) => async (x: Cx): Promise<void> => {
  await must(x, ['submodule', ...argv, ...subArgs(x, ...allow), '--', ...(await readModules(x, verb, want))])
}

export const SUBMODULE: Cmds = {
  async 'magit-submodule-add'(x) {
    const url = await readName(x, 'Add submodule (remote url)')
    const path = (await x.path('Add submodules at path: ', { dir: true, def: /([^./]+)(\.git)?$/.exec(url)?.[1] })).replace(/\/+$/, '')
    const known = (await qLines(x, 'config', '--list', '-f', '.gitmodules')).find((l) => l.startsWith('submodule.') && l.endsWith(`.path=${path}`))
    const def = known ? known.slice(10, known.length - path.length - 6) : path
    const name = (await x.text('Submodule name', { def })).trim() || def
    await must(x, ['submodule', 'add', '--name', name, ...subArgs(x, '--force'), '--', url, path])
    await x.git(['submodule', 'absorbgitdirs', path], { quiet: true })
  },
  'magit-submodule-register': sub('Register', false, ['init']),
  'magit-submodule-populate': sub('Populate', false, ['update', '--init'], '--recursive'),
  'magit-submodule-update': sub('Update', true, ['update'], '--force', '--remote', '--recursive', '--checkout', '--rebase', '--merge', '--no-fetch'),
  'magit-submodule-synchronize': sub('Synchronize', true, ['sync'], '--recursive'),
  'magit-submodule-unpopulate': sub('Unpopulate', undefined, ['deinit'], '--force'),
  async 'magit-submodule-remove'(x) {
    const sel = regionValues(x, ['module'], true)
    if (sel) await confirm(x, itemsPrompt(String, (n) => `Remove ${n} modules`, sel))
    let mods = sel ?? [await x.read('Remove module', await modulePaths(x), { must: true, def: moduleAt(x) })]
    const args = subArgs(x, '--force')
    const dirty: string[] = []
    for (const m of mods) {
      if ((await populated(x, m)) && (await x.git(['status', '--porcelain', '--untracked-files=no'], { dir: m, quiet: true })).out.trim()) dirty.push(m)
    }
    if (dirty.length) {
      if (args.includes('--force') && (await x.yn(itemsPrompt((m) => `Remove dirty module ${m}`, (n) => `Remove ${n} dirty modules`, dirty)))) {
        for (const m of dirty) await must(x, ['stash', 'push', '-m', 'backup before removal of this module'], { dir: m })
      } else {
        if (!args.includes('--force')) {
          x.msg(dirty.length > 1 ? `Omitting ${dirty.length} modules with uncommitted changes: ${dirty.join(', ')}`
            : `Omitting module ${dirty[0]}, it has uncommitted changes`)
        }
        mods = mods.filter((m) => !dirty.includes(m))
      }
    }
    if (!mods.length) return
    const names = new Map<string, string>()
    for (const l of x.arg !== null ? await qLines(x, 'config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$') : []) {
      const i = l.indexOf(' ')
      names.set(l.slice(i + 1), l.slice(10, i - 5))
    }
    await must(x, ['submodule', 'absorbgitdirs', '--', ...mods])
    await must(x, ['submodule', 'deinit', ...args, '--', ...mods])
    await must(x, ['rm', ...args, '--', ...mods])
    if (x.arg === null || !(await x.yn(itemsPrompt((m) => `Trash gitdir of module ${m}`, (n) => `Trash gitdirs of ${n} modules`, mods)))) return
    await x.fs({ op: 'trash', files: mods.flatMap((m) => (names.get(m) ? [`${x.c.gitDir}/modules/${names.get(m)}`] : [])) })
  },
  async 'magit-submodule-visit'(x) {
    const m = moduleAt(x) ?? (await x.read('Visit module', await modulePaths(x), { must: true }))
    if (!(await populated(x, m))) {
      if (!(await x.yn(`Initialize submodule '${m}' first?`))) { x.ui('magit-dired-jump', m); return }
      await must(x, ['submodule', 'update', '--init', '--', m])
    }
    x.status(m)
  },
  'magit-list-submodules': async (x) => x.open({ mode: 'submodules' })
}

// ── subtree ────────────────────────────────────────────────────────────────────

async function subtree(x: Cx, cmd: string, menu: 'import' | 'export', prompt: string, rest: () => Promise<string[]>): Promise<void> {
  const args = x.args(`magit-subtree-${menu}`)
  let prefix = optOf(args, '--prefix=')
  if (!prefix) {
    prefix = await x.path(`${prompt}: `, { dir: true, base: x.io.root })
    if (prefix.startsWith('/')) {
      const top = x.io.root.replace(/\/*$/, '/')
      prefix = prefix.startsWith(top) ? prefix.slice(top.length) : die(`${prefix} isn't inside the repository at ${top}`)
    }
  }
  const tail = await rest()
  await must(x, ['subtree', cmd, `--prefix=${prefix}`, ...args.filter((a) => !a.startsWith('--prefix=')), ...tail.map(noDash)])
}
const fromRepo = (x: Cx) => async (): Promise<string[]> => {
  const r = await readRemoteOrUrl(x, 'From repository')
  return [r, await x.read('Ref', x.c.remotes.includes(r) ? await remoteRefs(x, r) : [])]
}
const commitArg = (x: Cx) => async (): Promise<string[]> => [await readName(x, 'Commit')]

export const SUBTREE: Cmds = {
  'magit-subtree-add': (x) => subtree(x, 'add', 'import', 'Add subtree', fromRepo(x)),
  'magit-subtree-add-commit': (x) => subtree(x, 'add', 'import', 'Add subtree', commitArg(x)),
  'magit-subtree-merge': (x) => subtree(x, 'merge', 'import', 'Merge into subtree', commitArg(x)),
  'magit-subtree-pull': (x) => subtree(x, 'pull', 'import', 'Pull into subtree', fromRepo(x)),
  'magit-subtree-push': (x) => subtree(x, 'push', 'export', 'Push subtree',
    async () => [await readRemoteOrUrl(x, 'To repository'), await readName(x, 'To reference')]),
  'magit-subtree-split': (x) => subtree(x, 'split', 'export', 'Split subtree', commitArg(x))
}

// ── 补丁 / bundle ──────────────────────────────────────────────────────────────

async function bundle(x: Cx, file: string, refs: string[], args: string[]): Promise<void> {
  await must(x, ['bundle', 'create', file, ...refs.map(noDash), ...args])
}

export const PATCH: Cmds = {
  async 'magit-patch-create'(x) {
    const some = regionValues(x, ['commit'], true)
    let range = some ? `${some.at(-1)}^..${some[0]}` : await readRange(x, 'Create patches for range or commit', (await branchOrCommitAt(x)) ?? x.c.branch)
    if (!range.includes('..')) range = `${range}~..${range}`
    const args = x.args('magit-patch-create')
    await must(x, ['format-patch', range, ...args, '--', ...x.files('magit-patch-create')])
    if (!args.includes('--cover-letter')) return
    const dir = optOf(args, '--output-directory='), n = optOf(args, '--reroll-count=')
    x.visit(`${dir ? dir.replace(/\/*$/, '/') : ''}${n ? `v${n}-` : ''}0000-cover-letter.patch`, '{worktree}')
  },
  async 'magit-patch-apply'(x) {
    const file = await x.path('Apply patch: ', { must: true, def: fileAt(x) ?? undefined })
    await must(x, ['apply', ...x.args('magit-patch-apply'), '--', file])
  },
  async 'magit-bundle-create'(x) {
    const file = await x.path('Create bundle: ', { def: `${x.io.root.replace(/\/+$/, '').split('/').at(-1)}.bundle` })
    const refs = (await x.read('Refnames (zero or more): ', refnames(x), { multi: true })).split(',').map((s) => s.trim()).filter(Boolean)
    await bundle(x, file, refs, x.args('magit-bundle-create'))
  },
  async 'magit-patch-save'(x) {
    if (x.buf.mode !== 'diff') { await x.path('Write patch file: ', {}); die('Only diff buffers can be saved as patches') }
    const file = await x.path('Write patch file: ', {})
    // magit-patch-save-arguments 的默认值是 (exclude "--stat"):C-u 才把它留下。
    const args = (x.buf.args ?? []).filter((a) => x.arg !== null || a !== '--stat')
    const { revs, typearg, files } = x.buf
    const text = await x.io.read(['diff', ...(revs?.[0] ? [revs[0]] : []), '-p', ...(typearg ? [typearg] : []), ...args, '--', ...(files ?? [])], { okCodes: [0, 1] })
    const r = await x.fs({ op: 'write', path: file, text: text ?? '' })
    if (!r.ok) die(r.error ?? 'Could not write the patch')
  },
  async 'magit-request-pull'(x) {
    const remote = await readRemote(x, 'Remote')
    const start = await readBranchOrCommit(x, 'Start', upstream(x))
    const end = await readBranchOrCommit(x, 'End')
    const r = await must(x, ['request-pull', start, x.c.cfg(`remote.${remote}.url`) ?? remote, end])
    x.show('*mail*', r.out)
  },
  async 'magit-bundle-create-tracked'(x) {
    const tag = await readTag(x, 'Track bundle using tag')
    const branch = await readBranch(x, 'Bundle branch')
    const more = (await x.read('Additional refnames (zero or more): ', refnames(x), { must: true, multi: true })).split(',').map((s) => s.trim()).filter(Boolean)
    const file = await x.path('File: ', { def: `${tag}.bundle` })
    const refs = branch === x.c.branch ? ['HEAD', ...more] : more
    const args = x.args('magit-bundle-create')
    await bundle(x, file, [branch, ...refs], args)
    const el = (v: string[]): string => (v.length ? `(${v.map((s) => JSON.stringify(s)).join(' ')})` : 'nil')
    await must(x, ['tag', '--force', tag, branch, '-m',
      `;; git-bundle tracking\n((file . ${JSON.stringify(file)})\n (branch . ${JSON.stringify(branch)})\n (refs${tail(el(refs))})\n (args${tail(el(args))}))\n`])
  },
  async 'magit-bundle-update-tracked'(x) {
    const tag = await readTag(x, 'Update bundle tracked by tag')
    const msg = (await q(x, 'for-each-ref', '--format=%(contents)', `refs/tags/${tag}`)) ?? ''
    const str = (k: string): string | null => {
      const m = new RegExp(`\\(${k}\\s+\\.\\s+("(?:[^"\\\\]|\\\\.)*")\\)`).exec(msg)
      return m ? (JSON.parse(m[1]) as string) : null
    }
    // `(refs . ("HEAD" "main"))` 印出来是 `(refs "HEAD" "main")`。
    const list = (k: string): string[] =>
      [...(new RegExp(`\\(${k}((?:\\s+"(?:[^"\\\\]|\\\\.)*")*)\\)`).exec(msg)?.[1] ?? '').matchAll(/"(?:[^"\\]|\\.)*"/g)].map((m) => JSON.parse(m[0]) as string)
    const file = str('file'), branch = str('branch')
    if (!file || !branch) die(`Tag ${tag} does not appear to track a bundle`)
    await bundle(x, file, [`${tag}..${branch}`, ...list('refs')], list('args'))
    await must(x, ['tag', '--force', tag, branch, '-m', msg])
  },
  async 'magit-bundle-verify'(x) {
    const f = await x.path('Verify bundle: ', { must: true, def: fileAt(x) ?? undefined })
    await x.git(['bundle', 'verify', f])
    await x.call('magit-process-buffer')
  },
  async 'magit-bundle-list-heads'(x) {
    const f = await x.path('List heads of bundle: ', { must: true, def: fileAt(x) ?? undefined })
    await x.git(['bundle', 'list-heads', f])
    await x.call('magit-process-buffer')
  }
}
/** pp 印 `(refs . nil)` 成 `(refs)`,印 `(refs . ("a"))` 成 `(refs "a")`。 */
const tail = (v: string): string => (v === 'nil' ? '' : ' ' + v.slice(1, -1))

// ── clone / init ───────────────────────────────────────────────────────────────

const urlName = (u: string): string | null => /([^/:]+?)(\/?\.git)?$/.exec(u)?.[1] ?? null
const HOSTS: [RegExp, string, string, (h: string, n: string) => string][] = [
  [/^(?:github:|gh:)?([^:]+)$/, 'github.com', 'github.user', (h, n) => `git@${h}:${n}.git`],
  [/^(?:gitlab:|gl:)([^:]+)$/, 'gitlab.com', 'gitlab.user', (h, n) => `git@${h}:${n}.git`],
  [/^(?:sourcehut:|sh:)([^:]+)$/, 'git.sr.ht', 'sourcehut.user', (h, n) => `git@${h}:~${n}`]
]
function nameUrl(x: Cx, name: string): string {
  for (const [re, host, key, fmt] of HOSTS) {
    const repo = re.exec(name)?.[1]
    if (!repo) continue
    const user = x.c.cfg(key)
    if (!repo.includes('/') && !user) die(`Set "${key}" or specify owner explicitly`)
    return fmt(host, repo.includes('/') ? repo : `${user}/${repo}`)
  }
  return die("Not an url and no matching entry in `magit-clone-name-alist'")
}
async function readRepo(x: Cx): Promise<string> {
  const k = await x.char('Clone from [u]rl or name, [p]ath, [l]ocal url, or [b]undle ', 'uplb')
  if (k === 'u') {
    const s = await readName(x, 'Clone from url or name')
    return /:\/\/|@/.test(s) ? s : nameUrl(x, s)
  }
  if (k === 'p') return x.path('Clone repository: ', { dir: true })
  if (k === 'l') return `file://${await x.path('Clone repository: file://', { dir: true })}`
  return x.path('Clone from bundle: ')
}
const clone = (extra?: (x: Cx) => Promise<string[]>, o: { bare?: boolean; sparse?: boolean } = {}) => async (x: Cx): Promise<void> => {
  const repo = await readRepo(x)
  let dir = await x.path('Clone to: ', { dir: true, def: urlName(repo) ?? undefined })
  const args = [...(extra ? await extra(x) : []), ...x.args('magit-clone')]
  const remote = optOf(args, '--origin=') ?? x.c.cfg('clone.defaultRemote') ?? 'origin'
  const push = !o.bare && (await x.yn(`Set \`remote.pushDefault' to "${remote}"? `))
  const have = await x.fs({ op: 'exists', path: dir })
  if (have.ok) {
    if (have.out === 'file') die(`${dir} already exists and is not a directory`)
    if ((await x.io.list(dir)).length) {
      const n = urlName(repo)
      dir = `${dir.replace(/\/+$/, '')}/${n ?? ''}`
      if (!n || (await x.fs({ op: 'exists', path: dir })).ok) die(`${dir} already exists`)
    }
  }
  await must(x, ['clone', ...args, '--', repo, dir])
  if (!o.bare) {
    if (push) await must(x, ['config', 'remote.pushDefault', remote], { dir })
    await x.git(['remote', 'set-head', remote, '--delete'], { dir, quiet: true })
  }
  if (o.sparse) {
    await must(x, ['sparse-checkout', 'init', '--cone'], { dir })
    const b = (await x.git(['symbolic-ref', '--short', 'HEAD'], { dir })).out.trim()
    if (b) await must(x, ['checkout', b], { dir })
  }
  x.status(dir)
}

export const CLONE: Cmds = {
  'magit-clone-regular': clone(),
  'magit-clone-shallow': clone(async (x) => [`--depth=${x.arg !== null ? await x.num('Depth: ', 1) : 1}`]),
  'magit-clone-shallow-since': clone(async (x) => [`--shallow-since=${await x.text('Exclude commits before')}`]),
  'magit-clone-shallow-exclude': clone(async (x) => [`--shallow-exclude=${await x.text('Exclude commits reachable from')}`]),
  'magit-clone-bare': clone(async () => ['--bare'], { bare: true }),
  'magit-clone-mirror': clone(async () => ['--mirror'], { bare: true }),
  'magit-clone-sparse': clone(async () => ['--no-checkout'], { sparse: true }),
  async 'magit-init'(x) {
    const dir = await x.path('Create repository in: ', { dir: true })
    const at = await x.fs({ op: 'exists', path: `${dir.replace(/\/+$/, '')}/.git` })
    if (at.ok && !(await x.yn(`Reinitialize existing repository ${dir}? `))) die('Abort')
    await must(x, ['init', dir])
    x.status(dir)
  }
}

// ── 提交里靠外部程序的两条、记日志、整段改日期 ────────────────────────────────

async function spread(x: Cx, tool: 'absorb' | 'autofixup'): Promise<void> {
  const menu = `magit-commit-${tool}`
  const probe = await x.git([tool, '-h'], { quiet: true })
  if (/is not a git command/.test(probe.err)) {
    die(tool === 'absorb' ? 'This command requires the git-absorb executable, which is available from https://github.com/tummychow/git-absorb'
      : 'This command requires the git-autofixup script, which is available from https://github.com/torbiak/git-autofixup')
  }
  if (tool === 'autofixup') { if (!(await anyModified(x))) die('There are no changes that could be absorbed') }
  else if (!(await anyStaged(x))) {
    if (!(await anyUnstaged(x))) die('There are no changes that could be absorbed')
    if (!(await x.yn('Nothing staged.  Absorb all unstaged changes? '))) die('Abort')
    await must(x, ['add', '-u', '.'])
  }
  const up = upstream(x)
  const c = await x.pick('Type %p to select commit at point, or %q to abort', up ? await rewritable(x, up, { delay: true }) : null)
  const at = await rewritable(x, c, { delay: true })
  if (!at) return
  await must(x, tool === 'absorb' ? ['absorb', ...x.args(menu), '-b', at] : ['autofixup', ...x.args(menu), at])
}

export const EXTRA_COMMIT: Cmds = {
  'magit-commit-absorb': (x) => spread(x, 'absorb'),
  'magit-commit-autofixup': (x) => spread(x, 'autofixup'),
  /** 说明写到一半时是往里加一行;没在写就先起一次提交,说明以这一行开头。 */
  async 'magit-commit-add-log'(x) {
    const file = fileAt(x) ?? die('Cannot determine file to visit')
    const h = here(x)
    const fn = h?.t === 'hunk' ? /^@@.*?@@\s*(?:.*\s)?([\w$.]+)\s*\(/.exec(h.raw?.[0] ?? '')?.[1] : undefined
    const line = fn ? `* ${file} (${fn}): ` : `* ${file}: `
    const a = await assertCommit(x, [])
    if (!a) return
    await must(x, ['commit', '--edit', '-m', line, ...a])
  },
  async 'magit-reshelve-since'(x) {
    const b = x.c.branch ?? die('Refusing to reshelve detached head')
    const backup = `refs/original/refs/heads/${b}`
    if ((await q(x, 'rev-parse', '--verify', '-q', backup)) && !(await x.yn(`Backup ref ${backup} already exists.  Override? `))) die('Abort')
    const key = optOf(x.args('magit-rebase'), '--gpg-sign=')
    const c = await x.pick('Type %p on a commit to reshelve it and the commits above it,')
    const range = `${c}^..${b}`
    const revs = await qLines(x, 'rev-list', '--reverse', range)
    const text = await x.text('Date for first commit: ', { init: stamp(new Date(Date.now() - revs.length * 60_000)) })
    const at = Date.parse(text.replace(' ', 'T').replace(/ ([+-]\d\d)(\d\d)$/, '$1:$2'))
    if (Number.isNaN(at)) die(`Invalid date: ${text}`)
    const t0 = Math.floor(at / 1000)
    const cases = revs.map((r, i) => `${r}) export GIT_AUTHOR_DATE="${t0 + i * 60}"; export GIT_COMMITTER_DATE="${t0 + i * 60}";;`)
    await must(x, ['filter-branch', '--force', '--env-filter', `case $GIT_COMMIT in ${cases.join(' ')}\nesac`,
      ...(key !== null ? ['--commit-filter', `git commit-tree --gpg-sign=${key} "$@";`] : []), range, '--'])
    await must(x, ['update-ref', '-d', backup])
  }
}

// ── 交给界面的 ─────────────────────────────────────────────────────────────────

/** 光标、折叠、margin、历史这些只动画面的命令,名字原样递给界面。 */
export const UI_COMMANDS = [
  'magit-section-forward', 'magit-section-backward', 'magit-section-forward-sibling', 'magit-section-backward-sibling', 'magit-section-up',
  'magit-section-toggle', 'magit-section-cycle', 'magit-section-cycle-global',
  ...[1, 2, 3, 4].flatMap((n) => [`magit-section-show-level-${n}`, `magit-section-show-level-${n}-all`]),
  'magit-next-line', 'magit-previous-line', 'magit-next-reference', 'magit-previous-reference', 'magit-back-to-indentation',
  'magit-go-backward', 'magit-go-forward', 'magit-refresh', 'magit-refresh-all', 'magit-mode-bury-buffer', 'magit-log-bury-buffer',
  'magit-bury-or-kill-buffer', 'magit-toggle-buffer-lock', 'magit-toggle-margin', 'magit-toggle-margin-details', 'magit-cycle-margin-style',
  'magit-toggle-log-margin-style', 'magit-log-select-pick', 'magit-log-select-quit', 'magit-process-buffer', 'magit-process-kill',
  'magit-display-repository-buffer', 'magit-dired-jump', 'magit-describe-section', 'magit-info', 'magit-pop-revision-stack',
  'magit-repolist-mark', 'magit-repolist-unmark', 'magit-repolist-fetch', 'magit-repolist-status', 'magit-repolist-find-file-other-frame'
]

/** 要跑任意 shell / 起外部图形程序的:Selena 的 git 通道刻意不放,给一句明白话。 */
export const BOUNDARY: Record<string, string> = {
  'magit-git-command': 'Running arbitrary git commands is disabled in Selena; use a terminal tab',
  'magit-git-command-topdir': 'Running arbitrary git commands is disabled in Selena; use a terminal tab',
  'magit-shell-command': 'Running shell commands is disabled in Selena; use a terminal tab',
  'magit-shell-command-topdir': 'Running shell commands is disabled in Selena; use a terminal tab',
  'magit-do-async-shell-command': 'Running shell commands is disabled in Selena; use a terminal tab',
  'magit-bisect-run': 'Running a bisect script is disabled in Selena; use a terminal tab',
  'magit-run-gitk': 'gitk is an external program and is not available in Selena',
  'magit-run-gitk-all': 'gitk is an external program and is not available in Selena',
  'magit-run-gitk-branches': 'gitk is an external program and is not available in Selena',
  'magit-git-mergetool': 'git-mergetool runs an external program and is not available in Selena; use E to resolve conflicts',
  'magit-run-git-gui': 'git-gui is an external program and is not available in Selena'
}

/** Emacs 自己的东西(dired、ChangeLog、按函数定义追溯),在这里没有对应物。 */
export const NO_EQUIVALENT: Record<string, string> = {
  'magit-dired-log': 'There is no Dired buffer here',
  'magit-dired-stage': 'There is no Dired buffer here',
  'magit-dired-unstage': 'There is no Dired buffer here',
  'magit-add-change-log-entry': 'ChangeLog files are an Emacs feature and are not supported',
  'magit-add-change-log-entry-other-window': 'ChangeLog files are an Emacs feature and are not supported',
  'magit-log-trace-definition': 'No function at point found',
  'magit-diff-trace-definition': 'No function at point found'
}

export const VIEW: Cmds = {
  ...Object.fromEntries(UI_COMMANDS.map((n) => [n, async (x: Cx) => x.ui(n, x.arg === null ? undefined : String(x.arg))])),
  ...Object.fromEntries(Object.entries({ ...BOUNDARY, ...NO_EQUIVALENT }).map(([n, m]) => [n, async () => die(m)])),
  'magit-status-quick': async (x) => x.open({ mode: 'status' }),
  async 'magit-status-here'(x) {
    const f = fileOf(x)
    x.open({ mode: 'status' })
    if (f) x.jump('file', f)
  }
}
