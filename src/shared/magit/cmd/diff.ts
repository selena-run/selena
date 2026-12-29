// 看 diff、看提交、跳到文件:magit-diff.el。「point 上最该看的 diff」由 dwim 一处决定,visit / ediff / 暂存都用它。
import type { BufferReq, Section } from '../buffer'
import { isSection } from '../buffer'
import type { Cmds, Cx } from '../cx'
import {
  anyModified, anyStaged, branchOrCommitAt, die, fileOf, fileStatus, here, isAncestor, merging, must, nameBranch, parent, q, readBranchOrCommit,
  refnames, regionValues, revShort, trackedFiles, upstream, within
} from '../cx'
import { contextOf, diffScope, hunkLine } from './apply'
import { rebaseArgs, rebaseFrom } from './sequence'

export type Dwim = 'staged' | 'unstaged' | 'unmerged' | 'undefined' | { commit: string } | { stash: string } | { range: string } | null

const kids = (s?: Section): Section[] => (s?.b ?? []).filter(isSection)
/** `fork/main..` 这种缺一头的范围补上 HEAD。 */
const endpoints = (v = ''): string => v.replace(/^(\.\.\.?)/, 'HEAD$1').replace(/(\.\.\.?)$/, '$1HEAD')

/** magit-diff--dwim */
export async function dwim(x: Cx): Promise<Dwim> {
  const many = regionValues(x, ['commit', 'branch'], true)
  if (many) return { range: `${many.at(-1)}..${many[0]}` }
  const m = x.buf.mode
  if (m === 'blob' || m === 'blame') return x.buf.revs?.[0] && !x.buf.revs[0].startsWith('{') ? { commit: x.buf.revs[0] } : null
  if (m === 'stash') return { commit: [...x.at].reverse().find((s) => s.t === 'commit')?.v ?? x.buf.revs?.[0] ?? '' }
  if (m === 'revision') return { commit: x.buf.revs?.[0] ?? 'HEAD' }
  if (m === 'diff') {
    if (x.buf.typearg === '--no-index') return 'undefined'
    if (x.buf.dtype) return x.buf.dtype
    if (x.buf.typearg === '--cached') return 'staged'
    return x.buf.revs?.[0] ? { range: x.buf.revs[0] } : 'unstaged'
  }
  const s = here(x)
  if (!s) return null
  if (within(x, 'unstaged')) return 'unstaged'
  if (within(x, 'staged')) return 'staged'
  switch (s.t) {
    case 'unmerged': return 'unmerged'
    case 'unpushed': case 'unpulled': return { range: endpoints(s.v) }
    case 'branch': {
      const cur = x.c.branch
      if (s.v !== cur) return { range: `${cur ?? 'HEAD'}...${s.v}` }
      const up = upstream(x)
      if (up) return { range: `${up}...${cur}` }
      return (await anyModified(x)) ? { range: cur ?? 'HEAD' } : { commit: cur ?? 'HEAD' }
    }
    case 'commit': return { commit: s.v ?? '' }
    case 'stash': return { stash: s.v ?? '' }
    case 'file': case 'hunk': {
      const c = [...x.at].reverse().find((p) => p.t === 'commit')
      return c ? { commit: c.v ?? '' } : null
    }
    default: return null
  }
}

/** 菜单上的参数;不从菜单来就用正开着的那屏的,再没有才用默认。 */
export function diffArgs(x: Cx, mode: 'diff' | 'revision' = 'diff'): Pick<BufferReq, 'args' | 'files'> {
  if (x.menu === 'magit-diff' || x.menu === 'magit-diff-refresh') return { args: x.args(x.menu), files: x.files(x.menu) }
  const b = x.buf.mode === mode ? x.buf : x.other(mode)
  return b?.args ? { args: b.args, files: b.files } : { args: x.args('magit-diff'), files: [] }
}

export function showArgs(x: Cx): Pick<BufferReq, 'args' | 'files'> {
  const a = diffArgs(x, 'revision')
  if (x.buf.mode !== 'log') return a
  return { args: a.args, files: x.buf.args?.includes('--follow') ? [] : x.buf.files }
}

const show = (x: Cx, range: string | null, typearg?: string): void =>
  x.open({ mode: 'diff', ...(range ? { revs: [range] } : {}), ...(typearg ? { typearg } : {}), ...diffArgs(x) })

export async function readRange(x: Cx, prompt: string, def?: string | null, mbase = false): Promise<string> {
  const r = regionValues(x, ['commit', 'branch'], true)
  if (r) {
    const a = r.at(-1) ?? '', b = r[0]
    if (!mbase) return `${a}..${b}`
    const base = await q(x, 'merge-base', a, b)
    if (base && base === (await q(x, 'rev-parse', a))) return `${a}..${b}`
    if (base && base === (await q(x, 'rev-parse', b))) return `${b}..${a}`
    const main = await x.read('View changes along', [a, b], { must: true, def: b })
    return `${main === b ? a : b}...${main}`
  }
  // 自由输入:可以是一个提交,也可以是 A..B / A...B。
  const v = (await x.read(prompt, refnames(x), { def: def ?? x.c.branch, multi: true })).trim()
  if (v.startsWith('-')) die(`Not a valid revision: ${v}`)
  return v
}
async function dwimRange(x: Cx): Promise<string | null> {
  const d = await dwim(x)
  if (d && typeof d === 'object') return 'commit' in d ? `${d.commit}^..${d.commit}` : 'range' in d ? d.range : null
  return null
}

async function commitOf(x: Cx, prompt: string): Promise<string> {
  const at = x.arg === null ? await branchOrCommitAt(x) : null
  return at ?? readBranchOrCommit(x, prompt)
}
export async function showCommit(x: Cx, rev: string): Promise<void> {
  if (!(await q(x, 'rev-parse', '--verify', '-q', `${rev}^{commit}`))) die(`${rev} is not a commit`)
  x.open({ mode: 'revision', revs: [rev], ...showArgs(x) })
}

// ── 跳到文件 ───────────────────────────────────────────────────────────────────

/** `beg` / `end` 两头;三个点要换成分叉点。 */
export async function splitRange(x: Cx, range: string): Promise<[string, string] | null> {
  const m = /^(.*?)(\.\.\.?)(.*)$/.exec(range)
  if (!m) return null
  const b = m[1] || 'HEAD', e = m[3] || 'HEAD'
  if (m[2] === '..') return [await abbrev(x, b), await abbrev(x, e)]
  const base = await q(x, 'merge-base', b, e)
  return base ? [await revShort(x, base), await abbrev(x, e)] : null
}
const abbrev = async (x: Cx, r: string): Promise<string> => (/^[0-9a-f]{40,}$/.test(r) ? revShort(x, r) : r)

/** 旧文件第 line 行,在 `git diff rev -- file` 之后是第几行。 */
export async function shiftLine(x: Cx, file: string, revs: string[], line: number): Promise<number> {
  const out = (await x.io.read(['diff', '--no-ext-diff', ...revs, '--', file])) ?? ''
  const ls = out.split('\n')
  let off = 0
  for (let i = 0; i < ls.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(ls[i])
    if (!m) continue
    const beg = Number(m[1]), len = Number(m[2] ?? 1), to = Number(m[3] ?? 1)
    if (beg > line) break
    if (beg + len < line) { off += to - len; continue }
    let rest = line - beg
    for (let j = i + 1; rest > 0 && j < ls.length; j++) {
      const c = ls[j][0]
      if (c === ' ' || c === undefined) rest--
      else if (c === '-') { off--; rest-- } else if (c === '+') off++
    }
    break
  }
  return line + off
}

function fileSection(x: Cx): Section | undefined {
  const s = here(x)
  const scope = diffScope(x)
  if (scope === 'hunk' || scope === 'region' || scope === 'hunks') return parent(x)
  if (scope === 'file' || scope === 'files') return s
  return scope === 'list' ? kids(s)[0] : undefined
}

interface Place { file: string; rev: string; line?: number; col?: number }
async function visit(x: Cx, worktree: boolean): Promise<void> {
  const f = fileSection(x) ?? die('Cannot determine file to visit')
  if (f.t === 'module') return x.call('magit-submodule-visit')
  if (f.v?.endsWith('/')) { x.status(f.v); return }
  const p = await placeAt(x, f, worktree, true)
  x.visit(p.file, p.rev, p.line, p.col)
}
/** point 压着的那行在哪个版本的哪一行;`prev` = 减号行去看旧版本。 */
async function placeAt(x: Cx, f: Section, worktree: boolean, prev: boolean): Promise<Place> {
  const name = f.v ?? ''
  const h = here(x)?.t === 'hunk' ? here(x) : kids(f).find((k) => k.t === 'hunk' && k.v !== '(chmod)' && k.v !== '(rename)')
  const raw = here(x)?.t === 'hunk' ? x.raw : null
  const noIndex = x.buf.typearg === '--no-index'
  const minus = raw !== null && !h?.cmb && h?.raw?.[raw]?.[0] === '-'
  const old = prev && !worktree && !noIndex && minus
  const line = h?.raw ? hunkLine(h, raw, old) : undefined
  const col = raw === null || (!old && minus) ? 0 : Math.max(0, x.col - (h?.cmb ? 2 : 1))
  if (noIndex) return { file: name, rev: '{worktree}', line, col }

  const d = await dwim(x)
  const orig = f.src || name
  let from = '{worktree}', to = '{worktree}'
  if (d === 'staged') { from = await revShort(x, 'HEAD'); to = '{index}' }
  else if (d === 'unstaged') from = (await anyStaged(x, orig)) ? '{index}' : await revShort(x, 'HEAD')
  else if (d && typeof d === 'object') {
    const pair = 'range' in d ? await splitRange(x, d.range) : null
    const c = 'commit' in d ? d.commit : 'stash' in d ? d.stash : ''
    if (pair) [from, to] = pair
    else if (c) { from = await revShort(x, `${c}^`); to = await abbrev(x, c) }
    else if ('range' in d) from = await abbrev(x, d.range)
  }
  if (worktree) {
    const at = line === undefined || to === '{worktree}' ? line : await shiftLine(x, name, to === '{index}' ? [] : [to], line)
    return { file: name, rev: '{worktree}', line: at, col }
  }
  return { file: old ? orig : name, rev: old ? from : to, line, col }
}

/** magit-edit-line-commit:把加进(带前缀参数则是删掉)这一行的提交停下来改。 */
export async function editLine(x: Cx, file: string, rev: string | null, line: number, removal: boolean): Promise<void> {
  const out = await q(x, 'blame', '--porcelain', ...(removal ? ['--reverse'] : []), '-L', `${line},+1`, ...(rev && !rev.startsWith('{') ? [rev] : []), '--', file)
  if (out === null) die('Buffer does not visit a tracked file')
  const commit = out.split(' ')[0]
  if (/^0+$/.test(commit)) { x.msg('This line has not been committed yet'); return }
  if (await isAncestor(x, commit, 'HEAD')) await rebaseFrom(x, commit, rebaseArgs(x), { delay: true, todo: { act: 'edit' } })
  else await must(x, ['checkout', (await nameBranch(x, commit, 'local')) ?? commit])
  x.visit(/^filename (.+)$/m.exec(out)?.[1] ?? file, '{worktree}')
}

// ── 看或滚 ─────────────────────────────────────────────────────────────────────

const scrollOrShow = (dir: 'up' | 'down') => async (x: Cx): Promise<void> => {
  const s = here(x)
  if (s && ['branch', 'commit', 'tag'].includes(s.t)) { x.ui(`magit-diff-scroll-${dir}`, s.v); return }
  if (s?.t === 'stash') { x.ui(`magit-stash-scroll-${dir}`, s.v); return }
  if (x.buf.mode === 'blame') { x.ui(`magit-diff-scroll-${dir}`); return }
  await x.call('magit-show-commit')
}

const withContext = (f: (n: number) => number | null) => async (x: Cx): Promise<void> => {
  if (x.buf.mode === 'merge-preview') die(`Cannot use ${x.cmd} in magit-merge-preview-mode`)
  const def = Number(x.c.cfg('diff.context') ?? 3)
  const n = f(contextOf(x))
  const rest = (x.buf.args ?? []).filter((a) => !/^-U\d*$/.test(a))
  x.set({ args: n === null || n === def ? rest : [`-U${n}`, ...rest] })
}

const RANGE = /^(.*?)(\.\.\.?)(.*)$/

export const DIFF: Cmds = {
  async 'magit-diff-dwim'(x) {
    const s = here(x)
    if (s?.t === 'module-commit') { await x.call('magit-show-commit'); return }
    const d = await dwim(x)
    if (d === 'unmerged') return x.call('magit-diff-unmerged')
    if (d === 'unstaged') return show(x, null)
    if (d === 'staged') {
      const f = s?.t === 'file' ? s.v : s?.t === 'hunk' ? parent(x)?.v : null
      const st = f ? (await fileStatus(x, f)).get(f) : null
      if (f && st?.[1] === 'D' && st[2] === 'U') {
        x.open({ mode: 'diff', revs: [await mergeRange(x)], ...diffArgs(x), files: [f] })
        return
      }
      return show(x, null, '--cached')
    }
    if (d && typeof d === 'object') {
      if ('stash' in d) { x.open({ mode: 'stash', revs: [d.stash], args: (diffArgs(x).args ?? []).filter((a) => a !== '--stat') }); return }
      return show(x, 'commit' in d ? `${d.commit}^..${d.commit}` : d.range)
    }
    await x.call('magit-diff-range')
  },
  'magit-diff-range': async (x) => show(x, await readRange(x, 'Diff for range', await dwimRange(x), x.arg !== null)),
  'magit-diff-working-tree': async (x) => show(x, x.arg !== null ? await readBranchOrCommit(x, 'Diff working tree and commit') : 'HEAD'),
  async 'magit-diff-staged'(x) {
    show(x, x.arg !== null ? await readBranchOrCommit(x, 'Diff index and commit') : null, '--cached')
  },
  'magit-diff-unstaged': async (x) => show(x, null),
  async 'magit-diff-unmerged'(x) {
    if (!(await merging(x))) die('No merge is in progress')
    show(x, await mergeRange(x))
  },
  'magit-diff-while-committing': async () => die('No commit in progress'),
  async 'magit-diff-buffer-file'(x) {
    const f = fileOf(x) ?? die("Buffer isn't visiting a file")
    const rev = x.buf.revs?.[0]
    if (rev && !rev.startsWith('{')) x.open({ mode: 'revision', revs: [rev], args: showArgs(x).args, files: [f] })
    else x.open({ mode: 'diff', revs: [x.c.branch ?? 'HEAD'], args: diffArgs(x).args, files: [f], dtype: 'unstaged' })
  },
  async 'magit-diff-paths'(x) {
    const a = await x.path('First file: ', { must: true }), b = await x.path('Second file: ', { must: true })
    x.open({ mode: 'diff', typearg: '--no-index', files: [a, b] })
  },
  'magit-show-commit': async (x) => showCommit(x, await commitOf(x, 'Show commit')),
  async 'magit-visit-ref'(x) {
    const s = here(x)
    if (x.arg !== null && x.buf.mode === 'refs' && (s?.t === 'branch' || s?.t === 'tag')) {
      x.open({ mode: 'refs', revs: [s.v ?? 'HEAD'], args: x.buf.args })
      return
    }
    await x.call('magit-show-commit')
  },
  async 'magit-diff-switch-range-type'(x) {
    const m = x.buf.mode === 'diff' ? RANGE.exec(x.buf.revs?.[0] ?? '') : null
    if (!m) die('No range to change')
    x.set({ revs: [`${m[1]}${m[2] === '..' ? '...' : '..'}${m[3]}`] })
  },
  async 'magit-diff-flip-revs'(x) {
    const m = x.buf.mode === 'diff' ? RANGE.exec(x.buf.revs?.[0] ?? '') : null
    if (!m) die('No range to swap')
    x.set({ revs: [`${m[3]}${m[2]}${m[1]}`] })
  },
  async 'magit-diff-toggle-file-filter'(x) {
    if (['log', 'cherry', 'reflog'].includes(x.buf.mode)) {
      if (!x.other('revision')) { x.msg('No revision buffer'); return }
      x.ui('magit-diff-toggle-file-filter')
      return
    }
    if (!['diff', 'revision', 'stash', 'status', 'merge-preview'].includes(x.buf.mode)) die('Cannot toggle file filter in this buffer')
    const { files = [], parked = [] } = x.buf
    if (files.length || parked.length) { x.set({ files: parked, parked: files }); return }
    const v = await x.read('Limit to file,s', await trackedFiles(x), { multi: true })
    x.set({ files: v.split(',').map((f) => f.trim()).filter(Boolean) })
  },
  'magit-diff-toggle-refine-hunk': async (x) => x.ui('magit-diff-toggle-refine-hunk', x.arg !== null ? 'all' : undefined),
  'magit-diff-less-context': async (x) => withContext((n) => Math.max(0, n - (x.arg ?? 1)))(x),
  'magit-diff-more-context': async (x) => withContext((n) => n + (x.arg ?? 1))(x),
  'magit-diff-default-context': withContext(() => null),
  'magit-diff-visit-file': async (x) => visit(x, false),
  'magit-diff-visit-file-other-window': async (x) => visit(x, false),
  'magit-diff-visit-file-other-frame': async (x) => visit(x, false),
  'magit-diff-visit-worktree-file': async (x) => visit(x, true),
  'magit-diff-visit-worktree-file-other-window': async (x) => visit(x, true),
  'magit-diff-visit-worktree-file-other-frame': async (x) => visit(x, true),
  'magit-diff-show-or-scroll-up': scrollOrShow('up'),
  'magit-diff-show-or-scroll-down': scrollOrShow('down'),
  async 'magit-diff-edit-hunk-commit'(x) {
    const f = fileSection(x) ?? die('Cannot determine file to visit')
    const p = await placeAt(x, f, false, false)
    x.visit(p.file, p.rev, p.line, p.col)
    await editLine(x, p.file, p.rev, p.line ?? 1, false)
  }
}

/** magit--merge-range:分叉点到被合进来的那一头。 */
const mergeRange = async (x: Cx): Promise<string> => {
  const full = (await q(x, 'rev-parse', '--verify', '-q', 'MERGE_HEAD')) ?? die('No merge is in progress')
  const head = (await q(x, 'name-rev', '--name-only', '--no-undefined', '--refs=refs/heads/*', full)) ?? (await revShort(x, full))
  return `${(await q(x, 'merge-base', '--octopus', 'HEAD', full)) ?? 'HEAD'}..${head}`
}
