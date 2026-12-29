// 菜单里按下一个参数 / git 变量:怎么问、问完怎么落。照 transient-infix-read 与 magit 各 reader。
import type { MenuItem } from './spec-types'
import {
  branches, die, fileAt, must, q, qItems, qLines, readFileFrom, readUpstream, refnames, revParse, stagedFiles, unstagedFiles, type Cx
} from './cx'
import { nextChoice, nextVar, scopeOf, setArg, varOf, type MenuFacts, type MenuValue, type Var } from './menu'

const PROMPT: Record<string, string> = {
  'magit-core.notesRef': 'Set local core.notesRef', 'magit-notes.displayRef': 'Set local notes.displayRef',
  'magit-global-core.notesRef': 'Set global core.notesRef', 'magit-global-notes.displayRef': 'Set global notes.displayRef'
}
/** 有值时再按也照问,不是清掉。 */
const ALWAYS = ['magit-diff:--diff-algorithm', 'magit-diff:--diff-merges']

type Case = [prompt: string, keys: Record<string, [string, string]>]
const CASES: Record<string, Case> = {
  'magit-diff-select-algorithm': ['', { u: ['[u]nspecified', ''], d: ['[d]efault', 'default'], m: ['[m]inimal', 'minimal'], p: ['[p]atience', 'patience'], h: ['[h]istogram', 'histogram'] }],
  'magit-diff-select-merges': ['', { u: ['[u]nspecified', ''], o: ['[o]ff', 'off'], f: ['[f]irst-parent', 'first-parent'], c: ['[c]ombined', 'combined'], d: ['[d]ense-combined', 'dense-combined'] }],
  'magit-diff-select-ignore-submodules': ['Ignore submodules ', { u: ['[u]ntracked', 'untracked'], d: ['[d]irty', 'dirty'], a: ['[a]ll', 'all'] }],
  'magit-diff-select-color-moved-mode': ['Color moved ', { d: ['[d]efault', 'default'], p: ['[p]lain', 'plain'], b: ['[b]locks', 'blocks'], z: ['[z]ebra', 'zebra'], Z: ['[Z] dimmed-zebra', 'dimmed-zebra'] }],
  'magit-diff-select-color-moved-ws-mode': ['Ignore whitespace ', {
    i: ['[i]ndentation', 'allow-indentation-change'], e: ['[e]nd of line', 'ignore-space-at-eol'], s: ['[s]pace change', 'ignore-space-change'], a: ['[a]ll space', 'ignore-all-space'], n: ['[n]o', 'no']
  }],
  'magit-format-patch-select-thread-style': ['Thread style ', { d: ['[d]eep', 'deep'], s: ['[s]hallow', 'shallow'] }],
  'magit-format-patch-select-description-mode': ['Use description as ', { m: ['[m]essage', 'message'], s: ['[s]ubject', 'subject'], a: ['[a]uto', 'auto'], n: ['[n]othing', 'none'] }],
  'magit-rebase-merges-select-mode': ['', { n: ['[n]o-rebase-cousins', 'no-rebase-cousins'], r: ['[r]ebase-cousins', 'rebase-cousins'] }]
}

const noteRef = (r: string): string => (r.startsWith('refs/') ? r : `refs/notes/${r}`)
const noteShort = (r: string): string => r.replace(/^refs\/notes\//, '')
const commas = (s: string): string[] => s.split(',').map((v) => v.trim()).filter(Boolean)
const quote = (s: string): string => s.replace(/[$*+.?[\\\]^]/g, '\\$&')

async function mergetool(x: Cx, prompt: string): Promise<string> {
  const out = (await x.git(['mergetool', '--tool-help'], { quiet: true })).out
  const names = [...out.matchAll(/^\t\t(\S+)/gm)].map((m) => m[1])
  return x.read(prompt, names, { must: names.length > 0 })
}
const notes = async (x: Cx): Promise<string[]> => (await qLines(x, 'for-each-ref', '--format=%(refname)', 'refs/notes')).map(noteShort)

/** 问一个参数的值。空串 = 没要。 */
async function ask(x: Cx, it: MenuItem, prompt: string): Promise<string> {
  const r = it.r ?? ''
  const c = CASES[r]
  if (c) {
    const keys = c[1], labels = Object.values(keys).map((k) => k[0])
    return keys[await x.char(`${c[0]}${labels.slice(0, -1).join(', ')} or ${labels.at(-1)}`, Object.keys(keys).join(''))][1]
  }
  switch (r) {
    case 'transient-read-number-N+': case 'transient-read-number-N0': {
      const min = r.endsWith('+') ? 1 : 0
      const v = (await x.text(prompt)).trim()
      if (v && !(/^\d+$/.test(v) && Number(v) >= min)) die(min ? 'Please enter a natural number' : 'Please enter a non-negative number')
      return v
    }
    case 'magit-transient-read-person':
      return x.read(prompt, (await qLines(x, 'shortlog', '-n', '-s', '-e', 'HEAD')).map((l) => l.replace(/^\s*\d+\t/, '')))
    case 'magit-transient-read-revision':
      return x.read(prompt, ['HEAD', ...refnames(x)], { def: x.c.branch })
    case 'magit-format-patch-select-base': return x.read(prompt, ['auto', ...refnames(x)], { def: 'auto' })
    case 'magit-format-patch-select-range-diff': return x.read(prompt, refnames(x), { def: x.c.branch })
    case 'magit-read-reuse-message': return x.read(prompt, refnames(x), { def: (await revParse(x, 'ORIG_HEAD')) ? 'ORIG_HEAD' : null })
    case 'magit-read-ref-sort': return x.read(prompt, ['-committerdate', '-authordate', 'committerdate', 'authordate'])
    case 'magit-clone-read-filter': return x.read(prompt, ['blob:none', 'tree:0'])
    case 'magit-notes-read-ref': {
      const def = x.c.cfg('core.notesRef')
      const v = await x.read(prompt, await notes(x), { must: true, init: def ? noteShort(def) : null })
      return v && noteRef(v)
    }
    case 'magit-notes-read-refs':
      return commas(await x.read(prompt, await notes(x), { multi: true, init: x.c.cfgAll('notes.displayRef').map(noteShort).join(',') })).map(noteRef).join(',')
    case 'magit-read-file-trace': {
      const f = await readFileFrom(x, 'HEAD', 'File')
      const t = await x.text('Trace')
      return `${t}:${f}`
    }
    case 'magit-read-gpg-signing-key': return x.read(prompt, [x.c.cfg('user.signingKey')].flatMap((k) => k ?? []), { def: x.c.cfg('user.signingKey') })
    case 'magit--read-mergetool': return mergetool(x, prompt)
    case 'magit-subtree-read-prefix': return x.path(prompt, { dir: true })
    case 'transient-read-directory': return x.path(prompt, { dir: true })
    case 'transient-read-existing-directory': return x.path(prompt, { dir: true, must: true })
  }
  // `trailer:` 后面还要接字,不能要求正好是候选之一。
  if (it.ch) return x.read(prompt, it.ch, { must: !it.ch.some((v) => v.endsWith(':')) })
  return x.text(prompt)
}

async function askFiles(x: Cx, it: MenuItem, cur: string[]): Promise<string[]> {
  const list = it.r === 'magit-read-files' ? await qItems(x, 'ls-files', '-z', '--full-name') : [...new Set([...(await unstagedFiles(x)), ...(await stagedFiles(x))])]
  return commas(await x.read('Limit to file,s', list, { multi: true, init: cur.length ? cur.join(',') : null, def: cur.length ? null : fileAt(x) }))
}

/** 按下一个参数。变量会当场写进 git 配置,菜单的值不变。 */
export async function press(x: Cx, f: MenuFacts, menu: string, v: MenuValue, it: MenuItem): Promise<MenuValue> {
  const cur = it.a === undefined ? undefined : v.on.get(it.a)
  switch (it.t) {
    case 'switch': return setArg(menu, v, it, cur === undefined ? '' : null)
    case 'choice': return setArg(menu, v, it, nextChoice(it, cur))
    case 'files': return { on: v.on, files: await askFiles(x, it, v.files) }
    case 'option': {
      if (cur !== undefined && !ALWAYS.includes(it.c)) return setArg(menu, v, it, null)
      const a = it.a ?? ''
      const got = await ask(x, it, a)
      return setArg(menu, v, it, got === '' && !it.e ? null : got)
    }
    case 'var': await pressVar(x, f, menu, it)
  }
  return v
}

async function pressVar(x: Cx, f: MenuFacts, menu: string, it: MenuItem): Promise<void> {
  const scope = scopeOf(f, menu)
  if (it.v?.includes('%s') || it.v === 'upstream') {
    if (!scope) die(menu.startsWith('magit-remote') ? 'No remote' : 'No branch')
  }
  if (it.v === 'upstream') {
    if (x.c.cfg(`branch.${scope}.remote`) && x.c.cfg(`branch.${scope}.merge`)) { await must(x, ['branch', '--unset-upstream', scope ?? '']); return }
    const up = await readUpstream(x, scope ?? '', 'Upstream')
    await must(x, ['branch', `--set-upstream-to=${up}`, scope ?? ''])
    return
  }
  if (it.v === 'branch.%s.description') { await must(x, ['branch', '--edit-description', scope ?? '']); return }
  const vr = varOf(f, menu, it)
  if (vr.choices) {
    if (x.arg === null) return write(x, vr, one(nextVar(vr)))
    const fall = 'unset'
    const got = await x.read(`Set \`${vr.key}' to`, [...vr.choices, fall], { must: true })
    return write(x, vr, one(got === fall ? null : got))
  }
  const prompt = PROMPT[it.c] ?? vr.key
  if (vr.multi) {
    const got = it.r ? await ask(x, it, prompt) : await x.text(prompt, { init: vr.values.join(',') })
    return write(x, vr, commas(got))
  }
  // 有值再按就是清掉。
  if (vr.values.length) return write(x, vr, [])
  return write(x, vr, one((await ask(x, it, prompt)) || null))
}
const one = (v: string | null): string[] => (v === null ? [] : [v])

async function write(x: Cx, v: Var, to: string[]): Promise<void> {
  const where = v.global ? '--global' : '--local'
  const url = /^remote\.(.+)\.(url|pushurl)$/i.exec(v.key)
  if (url) {
    const push = url[2].toLowerCase() === 'pushurl' ? ['--push'] : []
    for (const u of to.filter((n) => !v.values.includes(n))) await must(x, ['remote', 'set-url', ...push, '--add', url[1], u])
    for (const u of v.values.filter((n) => !to.includes(n))) await must(x, ['remote', 'set-url', ...push, '--delete', url[1], `^${quote(u)}$`])
    return
  }
  if (v.multi) {
    if (v.values.length) await must(x, ['config', where, '--unset-all', v.key])
    for (const s of to) await must(x, ['config', where, '--add', v.key, s])
    return
  }
  if (to.length) await must(x, ['config', where, v.key, to[0]])
  else if (v.values.length) await must(x, ['config', where, '--unset', v.key])
}

/** 从父菜单进配置菜单时,先问是哪个分支 / 远端。 */
export async function readScope(x: Cx, menu: string): Promise<string | null> {
  if (menu === 'magit-branch-configure') return x.read('Configure branch', branches(x).filter((b) => x.c.refs.has(`refs/heads/${b}`)), { must: true, def: x.c.branch })
  if (menu === 'magit-remote-configure') return x.read('Configure remote', x.c.remotes, { must: true, def: (await q(x, 'config', `branch.${x.c.branch}.remote`)) ?? x.c.remotes[0] })
  return null
}
