// 文件、忽略规则、ediff、blame、复制 / 打开 point 上的东西:magit-files.el、magit-gitignore.el、magit-ediff.el、magit-blame.el。
import type { Cmds, Cx } from '../cx'
import {
  branchOrCommitAt, confirmFiles, die, fileAt, fileOf, here, must, parent, qItems, readBranchOrCommit, readChoice,
  readFileFrom, readStash, readTracked, refnames, regionValues, revParse, specials, stagedFiles, trackedFiles, unmergedFiles,
  unstagedFiles, untrackedFiles, valueIf
} from '../cx'
import { readRange, splitRange, dwim, editLine } from './diff'
import { diffType, unstage } from './apply'
import { pushRemoteName } from './remote'

const visiting = (x: Cx, msg = 'Not visiting a file'): string => {
  const f = fileOf(x)
  return f && (x.buf.revs?.[0] ?? '{worktree}') === '{worktree}' ? f : die(msg)
}
const isTracked = async (x: Cx, f: string): Promise<boolean> => (await qItems(x, 'ls-files', '-z', '--', f)).includes(f)

async function readAnyFile(x: Cx, prompt: string): Promise<string> {
  const all = [...(await trackedFiles(x)), ...(await untrackedFiles(x))]
  const at = valueIf(x, 'file') ?? fileOf(x)
  return x.read(prompt, all, { must: true, def: at && all.includes(at) ? at : null })
}

export const FILES: Cmds = {
  async 'magit-find-file'(x) {
    const rev = await x.read('Find file from revision', ['{worktree}', '{index}', ...refnames(x), ...(await specials(x))], {
      must: false, def: x.buf.mode === 'blob' ? x.buf.revs?.[0] : (await branchOrCommitAt(x)) ?? x.c.branch
    })
    if (rev.startsWith('-')) die(`Not a valid revision: ${rev}`)
    x.visit(await readFileFrom(x, rev, 'Find file'), rev)
  },
  async 'magit-file-stage'(x) {
    const f = visiting(x)
    const ignored = (await qItems(x, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', f)).includes(f)
    if (ignored && !(await x.yn('Visited file is ignored; stage anyway?'))) die('Abort')
    await must(x, ['add', ...(ignored ? ['--force'] : []), '--', f])
  },
  'magit-file-unstage': async (x) => unstage(x, [visiting(x)]),
  async 'magit-file-untrack'(x) {
    const sel = regionValues(x, ['file'], true)
    if (sel) {
      if (!(await isTracked(x, sel[0]))) die('Already untracked')
      await confirmFiles(x, 'Untrack', sel)
    }
    const files = sel ?? [await readTracked(x, 'Untrack file')]
    await must(x, ['rm', '--cached', ...(x.arg !== null ? ['--force'] : []), '--', ...files])
  },
  async 'magit-file-rename'(x) {
    const f = await readAnyFile(x, 'Rename file')
    const cut = f.lastIndexOf('/') + 1
    const to = await x.path(`Move ${f} to destination: `, { base: f.slice(0, cut) })
    const dst = to.endsWith('/') ? to + f.slice(cut) : to
    if ((await x.fs({ op: 'exists', path: dst })).ok) die(`${dst} already exists`)
    const dir = dst.slice(0, dst.lastIndexOf('/') + 1)
    if (dir && !(await x.fs({ op: 'exists', path: dir })).ok) die(`Destination directory ${dir} does not exist`)
    if (await isTracked(x, f)) await x.git(['mv', '--', f, to])
    else {
      const r = await x.fs({ op: 'mv', from: f, to: dst })
      if (!r.ok) die(r.error ?? 'Rename failed')
    }
  },
  async 'magit-file-delete'(x) {
    const sel = regionValues(x, ['file'], true)
    if (sel) await confirmFiles(x, 'Delete', sel)
    const files = sel ?? [await readAnyFile(x, 'Delete file')]
    if (await isTracked(x, files[0])) await x.git(['rm', ...(x.arg !== null ? ['--force'] : []), '--', ...files])
    else await x.fs({ op: 'trash', files })
  },
  async 'magit-file-checkout'(x) {
    const at = x.buf.mode === 'blob' && !x.buf.revs?.[0]?.startsWith('{') ? x.buf.revs?.[0] : null
    const rev = await readBranchOrCommit(x, 'Checkout from revision', at)
    await must(x, ['checkout', rev, '--', await readFileFrom(x, rev, 'Checkout file', true)])
  }
}

// ── 忽略 ───────────────────────────────────────────────────────────────────────

const ext = (f: string): string => /[^./]\.([^./]+)$/.exec(f)?.[1] ?? ''

async function readPattern(x: Cx): Promise<string> {
  const base = x.buf.files?.[0]?.endsWith('/') ? [x.buf.files[0]] : []
  const dirs = (await qItems(x, 'ls-files', '-z', '--other', '--exclude-standard', '--directory', '--no-empty-directory', '--', ...base))
    .filter((f) => f.endsWith('/'))
  const files = [...(await untrackedFiles(x, false, ...base)), ...dirs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const choices = [...new Set(files.flatMap((f) => {
    const e = ext(f)
    return ['/' + f, ...(e ? [`/${f.slice(0, f.lastIndexOf('/') + 1)}*.${e}`, `*.${e}`] : [])]
  }))]
  const at = fileAt(x)
  const def = at ? [`/${at}`, `*.${ext(at)}`].find((c) => choices.includes(c)) : null
  return (await x.read('File or pattern to ignore', choices, { def })).replace(/\\/g, '\\\\')
}
async function ignore(x: Cx, where: 'top' | 'gitdir' | 'system' | { sub: string }, line: string): Promise<string> {
  const r = await x.fs({ op: 'append', where, line })
  if (!r.ok) die(r.error ?? 'Could not write the ignore file')
  return r.out ?? '.gitignore'
}

const listed = async (x: Cx, flag: '-t' | '-v'): Promise<string[]> =>
  (await qItems(x, 'ls-files', '-z', flag)).filter((l) => (flag === '-t' ? l[0] === 'S' : /[a-z]/.test(l[0]))).map((l) => l.slice(2))
const indexFlag = (prompt: string, flag: '-t' | '-v', option: string, on: boolean) => async (x: Cx): Promise<void> => {
  const have = await listed(x, flag)
  const files = on ? (await trackedFiles(x)).filter((f) => !have.includes(f)) : have
  await must(x, ['update-index', option, '--', await readChoice(x, prompt, files)])
}

export const IGNORE: Cmds = {
  async 'magit-gitignore-in-topdir'(x) {
    await must(x, ['add', '--', await ignore(x, 'top', await readPattern(x))])
  },
  async 'magit-gitignore-in-subdir'(x) {
    const rule = await readPattern(x)
    const dir = await x.path('Limit rule to files in: ', { dir: true })
    await must(x, ['add', '--', await ignore(x, { sub: dir }, rule)])
  },
  async 'magit-gitignore-in-gitdir'(x) { await ignore(x, 'gitdir', await readPattern(x)) },
  async 'magit-gitignore-on-system'(x) {
    const rule = await readPattern(x)
    if (!x.c.cfg('core.excludesFile')) die("Variable `core.excludesFile' isn't set")
    await ignore(x, 'system', rule)
  },
  'magit-skip-worktree': indexFlag('Skip worktree for', '-t', '--skip-worktree', true),
  'magit-no-skip-worktree': indexFlag('Do not skip worktree for', '-t', '--no-skip-worktree', false),
  'magit-assume-unchanged': indexFlag('Assume file to be unchanged', '-v', '--assume-unchanged', true),
  'magit-no-assume-unchanged': indexFlag('Do not assume file to be unchanged', '-v', '--no-assume-unchanged', false)
}

// ── ediff:原生开三个窗口,这里开并排对比 ─────────────────────────────────────

const WT = '{worktree}', IX = '{index}'
const changed = async (x: Cx, a: string, b: string | null): Promise<string[]> =>
  qItems(x, 'diff', '-z', '--name-only', ...(b ? [`${a}..${b}`] : [a]))
async function renames(x: Cx, a: string, b: string | null): Promise<Map<string, string>> {
  const it = await qItems(x, 'diff', '-z', '--name-status', '-M', '--diff-filter=R', ...(b ? [`${a}..${b}`] : [a]))
  const m = new Map<string, string>()
  for (let i = 0; i + 2 < it.length; i += 3) m.set(it[i + 2], it[i + 1])
  return m
}
const inRev = async (x: Cx, rev: string | null): Promise<string[]> =>
  rev ? qItems(x, 'ls-tree', '-r', '-z', '--name-only', rev) : trackedFiles(x)

async function readFiles(x: Cx, a: string, b: string | null, want?: string | null): Promise<[string, string]> {
  const bn = b ?? 'the working tree'
  const fb = want && (await inRev(x, b)).includes(want) ? want
    : await readChoice(x, `File to compare between ${a} and ${bn}`, await changed(x, a, b), `No changed files between ${a} and ${bn}`)
  if ((await inRev(x, a)).includes(fb)) return [fb, fb]
  return [(await renames(x, a, b)).get(fb)
    ?? (await readChoice(x, `File in ${a} to compare with ${fb} in ${bn}`, await changed(x, a, b), `No files have changed between ${a} and ${b}`)), fb]
}
async function compare(x: Cx, a: string, b: string | null, want?: string | null): Promise<void> {
  const [fa, fb] = await readFiles(x, a, b, want)
  x.compare({ file: fa, rev: a }, { file: fb, rev: b ?? WT })
}
async function between(x: Cx, range: string): Promise<[string, string | null]> {
  const r = await splitRange(x, range)
  return r ? r : [range, null]
}
const own = async (x: Cx): Promise<string | null> => fileAt(x)
const readUnmerged = async (x: Cx): Promise<string> => {
  const files = await unmergedFiles(x)
  return readChoice(x, 'Resolve file', files, 'There are no unresolved conflicts')
}
const pickFile = async (x: Cx, p: string, files: string[], none: string): Promise<string> => {
  const at = x.cmd === 'magit-ediff-dwim' ? await own(x) : null
  return at && files.includes(at) ? at : readChoice(x, p, files, none)
}

export const EDIFF: Cmds = {
  async 'magit-ediff-dwim'(x) {
    const d = await dwim(x)
    const t = await diffType(x)
    if (d === 'staged' || d === 'unstaged' || t === 'staged' || t === 'unstaged') {
      return x.call((await unmergedFiles(x)).length ? 'magit-ediff-resolve-rest' : 'magit-ediff-stage')
    }
    if (d && typeof d === 'object') {
      if ('commit' in d) return compare(x, `${d.commit}^`, d.commit, await own(x))
      if ('stash' in d) return compare(x, `${d.stash}^1`, d.stash, await own(x))
      return compare(x, ...(await between(x, d.range)), await own(x))
    }
    const k = await x.char('Failed to read your mind; do you want to [c]ommit, [r]ange, [s]tage, [m] resolve remaining conflicts, or [M] resolve all conflicts ', 'crsmM')
    await x.call({ c: 'magit-ediff-show-commit', r: 'magit-ediff-compare', s: 'magit-ediff-stage', m: 'magit-ediff-resolve-rest', M: 'magit-ediff-resolve-all' }[k] ?? die('Quit'))
  },
  async 'magit-ediff-stage'(x) {
    const f = fileAt(x) ?? fileOf(x), all = await trackedFiles(x)
    const file = await x.read('Selectively stage file', all, { must: true, def: f && all.includes(f) ? f : null })
    x.compare({ file, rev: IX }, { file, rev: WT })
  },
  async 'magit-ediff-compare'(x) {
    await compare(x, ...(await between(x, await readRange(x, 'Compare range or commit', null, x.arg !== null))))
  },
  async 'magit-ediff-show-unstaged'(x) {
    const file = await pickFile(x, 'Show unstaged changes for file', await unstagedFiles(x), 'No unstaged files')
    x.compare({ file, rev: IX }, { file, rev: WT })
  },
  async 'magit-ediff-show-staged'(x) {
    const file = await pickFile(x, 'Show staged changes for file', await stagedFiles(x), 'No staged files')
    x.compare({ file, rev: 'HEAD' }, { file, rev: IX })
  },
  async 'magit-ediff-show-working-tree'(x) {
    const file = await pickFile(x, 'Show changes in file', await changed(x, 'HEAD', null), 'No changed files')
    x.compare({ file, rev: 'HEAD' }, { file, rev: WT })
  },
  async 'magit-ediff-show-commit'(x) {
    const c = await readBranchOrCommit(x, 'Revision')
    await compare(x, `${c}^`, c, await own(x))
  },
  async 'magit-ediff-show-stash'(x) {
    const s = await readStash(x, 'Stash')
    await compare(x, `${s}^1`, s)
  },
  'magit-ediff-resolve-rest': async (x) => x.ui('magit-ediff-resolve-rest', await readUnmerged(x)),
  'magit-ediff-resolve-all': async (x) => x.ui('magit-ediff-resolve-all', await readUnmerged(x))
}

// ── blame ──────────────────────────────────────────────────────────────────────

const blame = (type: 'addition' | 'removal' | 'final' | 'echo') => async (x: Cx): Promise<void> => {
  const file = fileOf(x)
  const rev = x.buf.revs?.[0] ?? WT
  if (type === 'removal' || type === 'final') { if (!file || rev === WT) die('Only blob buffers can be blamed in reverse') }
  if (!file) die("Buffer isn't visiting a file")
  if (type === 'echo' && rev !== WT) die("Blob buffers aren't supported")
  if (x.buf.mode === 'blame' && x.buf.typearg === type) {
    const b = here(x)?.bl ?? die('Still blaming, commit data not available yet')
    const [r, f] = b.prev ?? die('Chunk has no further history')
    return x.open({ ...x.buf, revs: [r], files: [f] }, String(b.line))
  }
  x.open({ mode: 'blame', revs: [rev], files: [file], args: x.args('magit-blame'), typearg: type })
}
const ui = (name: string) => async (x: Cx): Promise<void> => x.ui(name)
const chunk = (name: string) => async (x: Cx): Promise<void> => (x.buf.mode === 'blame' ? x.ui(name) : die('Buffer is not being blamed'))

export const BLAME: Cmds = {
  'magit-blame-addition': blame('addition'),
  'magit-blame-removal': blame('removal'),
  'magit-blame-reverse': blame('final'),
  'magit-blame-echo': blame('echo'),
  'magit-blame-quit': chunk('magit-blame-quit'),
  'magit-blame-next-chunk': chunk('magit-blame-next-chunk'),
  'magit-blame-next-chunk-same-commit': chunk('magit-blame-next-chunk-same-commit'),
  'magit-blame-previous-chunk': chunk('magit-blame-previous-chunk'),
  'magit-blame-previous-chunk-same-commit': chunk('magit-blame-previous-chunk-same-commit'),
  'magit-blame-cycle-style': ui('magit-blame-cycle-style'),
  async 'magit-blame-copy-hash'(x) {
    const c = valueIf(x, 'chunk')
    if (c) x.copy((await revParse(x, c)) ?? c)
  },
  async 'magit-edit-line-commit'(x) {
    const file = fileOf(x) ?? die('Buffer does not visit a tracked file')
    await editLine(x, file, x.buf.revs?.[0] ?? null, (x.raw ?? 0) + 1, x.arg !== null)
  }
}

// ── 复制 / 跳转 / 历史 ─────────────────────────────────────────────────────────

const nothing = (what: string) => async (): Promise<void> => die(`There is no thing at point that ${what}`)
const jumper = (heading: string, type: string, v?: string) => async (x: Cx): Promise<void> => {
  if (!x.jump(type, v, x.arg !== null)) x.msg(`Section "${heading}" wasn't found`)
}
const pushremote = (x: Cx): string | null => {
  const b = x.c.branch, r = pushRemoteName(x, b)
  return b && r ? `${r}/${b}` : null
}
const jumpPush = (heading: string, type: string, f: (r: string) => string) => async (x: Cx): Promise<void> => {
  const r = pushremote(x)
  if (!r || !x.jump(type, f(r), x.arg !== null)) x.msg(`Section "${heading}" wasn't found`)
}

export const POINT: Cmds = {
  'magit-visit-thing': nothing('could be visited'),
  'magit-edit-thing': nothing('could be edited'),
  'magit-browse-thing': nothing('could be browsed'),
  'magit-copy-thing': nothing('we know how to copy'),
  'magit-delete-thing': nothing('could be deleted'),
  async 'magit-copy-section-value'(x) {
    const s = here(x)
    if (x.lines && s?.t === 'hunk') {
      const [a, b] = x.lines
      const ls = (s.raw ?? []).slice(a, b + 1)
      if (x.arg === null) { x.copy(ls.join('\n')); return }
      const drop = x.arg < 0 ? '+' : '-'
      x.copy(ls.filter((l) => l[0] !== drop).map((l) => l.replace(/^[ +-]/, '')).join('\n'))
      return
    }
    if (x.region) { x.ui('copy-region-as-kill'); return }
    if (!s?.v) return
    let v = s.v
    if (['branch', 'commit', 'module-commit', 'tag'].includes(s.t)) {
      const dir = s.t === 'module-commit' ? parent(x)?.v : undefined
      const full = dir ? (await x.git(['rev-parse', v], { dir })).out.trim() : await revParse(x, v)
      v = x.arg !== null && s.t !== 'commit' && s.t !== 'module-commit' ? v : full || v
    }
    x.copy(v)
    x.msg(v)
  },
  async 'magit-copy-buffer-revision'(x) {
    if (x.region || x.lines) { x.ui('copy-region-as-kill'); return }
    const m = x.buf.mode, r = x.buf.revs?.[0]
    const rev = m === 'diff' ? (/\.\.\.?(.+)/.exec(r ?? '')?.[1] ?? r) : m === 'status' ? 'HEAD'
      : ['revision', 'stash', 'blob', 'blame', 'merge-preview'].includes(m) ? r : null
    const full = rev && !rev.startsWith('{') ? await revParse(x, `${rev}^{commit}`) : null
    if (!full) return
    x.copy(full)
    x.msg(full)
  },
  async 'magit-jump-to-diffstat-or-diff'(x) {
    const s = here(x), p = parent(x)
    const ok = s?.t === 'file' && p?.t === 'diffstat' ? x.jump('file', s.v, x.arg !== null)
      : s?.t === 'file' ? x.jump('diffstat/file', s.v, x.arg !== null)
      : s?.t === 'hunk' ? x.jump('diffstat/file', p?.v, x.arg !== null) : x.jump('diffstat', undefined, x.arg !== null)
    if (!ok) die('No diffstat in this buffer')
  },
  'magit-jump-to-revision-headers': jumper('Headings', 'headers'),
  'magit-jump-to-revision-message': jumper('Message', 'commit-message'),
  'magit-jump-to-revision-notes': jumper('Notes', 'notes'),
  'magit-jump-to-revision-diffstat': jumper('Diffstat', 'diffstat'),
  async 'magit-jump-to-revision-diff'(x) { if (!x.jump('file', undefined, x.arg !== null)) x.msg('No diff sections found') },
  'magit-jump-to-stashes': jumper('Stashes', 'stashes', 'refs/stash'),
  'magit-jump-to-untracked': jumper('Untracked files', 'untracked'),
  'magit-jump-to-tracked': jumper('Tracked files', 'tracked'),
  'magit-jump-to-ignored': jumper('Ignored files', 'ignored'),
  'magit-jump-to-skip-worktree': jumper('Skip-worktree files', 'skip-worktree'),
  'magit-jump-to-assume-unchanged': jumper('Assume-unchanged files', 'assume-unchanged'),
  'magit-jump-to-unstaged': jumper('Unstaged changes', 'unstaged'),
  'magit-jump-to-staged': jumper('Staged changes', 'staged'),
  'magit-jump-to-unpulled-from-upstream': jumper('Unpulled from @{upstream}', 'unpulled', '..@{upstream}'),
  'magit-jump-to-unpushed-to-upstream': jumper('Unmerged into @{upstream}', 'unpushed', '@{upstream}..'),
  'magit-jump-to-unpulled-from-pushremote': jumpPush('Unpulled from <push-remote>', 'unpulled', (r) => `..${r}`),
  'magit-jump-to-unpushed-to-pushremote': jumpPush('Unpushed to <push-remote>', 'unpushed', (r) => `${r}..`)
}
