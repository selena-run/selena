// 把 point 上的改动搬进 / 搬出索引与工作区:magit-apply.el。整文件走 add / reset / checkout,一块或几行走 git apply。
import type { Section } from '../buffer'
import type { Cmds, Cx } from '../cx'
import {
  anyStaged, anyUnstaged, confirm, confirmFiles, die, fileAt, fileStatus, here, itemsPrompt, must, parent, qItems,
  stagedFiles, unstagedFiles, untrackedFiles
} from '../cx'
import { isSection } from '../buffer'

export type DiffType = 'staged' | 'unstaged' | 'untracked' | 'committed' | 'undefined' | string
export type Scope = 'region' | 'hunk' | 'hunks' | 'file' | 'files' | 'list' | null

const kids = (s: Section): Section[] => (s.b ?? []).filter(isSection)
const isFile = (s?: Section): boolean => s?.t === 'file' || s?.t === 'module'

/** 选中的 hunk / 文件(至少两段才算)。 */
function siblings(x: Cx): Section[] | null {
  const r = x.region
  return r && r.length > 1 && r.every((s) => ['hunk', 'file', 'module'].includes(s.t)) ? r : null
}

/** magit-diff-type */
export async function diffType(x: Cx): Promise<DiffType> {
  const s = here(x)
  switch (x.buf.mode) {
    case 'revision': case 'stash': return 'committed'
    case 'diff': case 'merge-preview':
      if (x.buf.typearg === '--no-index') return 'undefined'
      return x.buf.dtype ?? (x.buf.typearg === '--cached' ? 'staged' : x.buf.revs?.[0] ? 'committed' : 'unstaged')
    case 'status':
      for (let i = x.at.length - 1; i > 0; i--) {
        const n = x.at[i]
        if (['staged', 'unstaged', 'tracked', 'untracked'].includes(n.t)) return n.t
        if (n.t !== 'hunk' && !isFile(n)) return isFile(s) || s?.t === 'hunk' ? n.t : 'undefined'
      }
      return 'undefined'
    default: return 'undefined'
  }
}

/** magit-diff-scope */
export function diffScope(x: Cx): Scope {
  const many = siblings(x)
  const s = many?.[0] ?? here(x)
  if (!s) return null
  if (s.t === 'hunk') return many ? 'hunks' : x.lines ? 'region' : 'hunk'
  if (isFile(s)) return many ? 'files' : 'file'
  return ['staged', 'unstaged', 'untracked'].includes(s.t) ? 'list' : null
}

function selection(x: Cx): Section[] | null {
  const many = siblings(x)
  if (many) return many
  const s = here(x)
  if (s && (s.t === 'hunk' || isFile(s))) return [s]
  if (s && ['staged', 'unstaged', 'stashed-index', 'stashed-worktree', 'stashed-untracked'].includes(s.t)) return kids(s)
  return s?.t === 'untracked' ? [] : null
}
const selected = (x: Cx): Section[] => selection(x) ?? die("Cannot apply this, it's not a change")

/** diffstat 里的文件行没有补丁,去正文里找同名的那一段。 */
function diffs(x: Cx, secs: Section[]): Section[] {
  if (parent(x)?.t !== 'diffstat' || here(x)?.t !== 'file') return secs
  return secs.map((s) => kids(x.at[0]).find((f) => f.t === 'file' && f.v === s.v) ?? die('Cannot get required diff headers'))
}

// ── 拼补丁 ─────────────────────────────────────────────────────────────────────

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const heading = (h: Section): string => h.h.map((s) => (typeof s === 'string' ? s : s[0])).join('')
const text = (h: Section): string =>
  [heading(h), ...(h.b ?? []).map((l) => (isSection(l) ? '' : l.s.map((s) => (typeof s === 'string' ? s : s[0])).join(''))), ...(h.raw ?? [])].join('\n') + '\n'
const isMeta = (h: Section): boolean => h.v === '(chmod)' || h.v === '(rename)'

/** 整个文件的补丁:改模式 / 改名那几行要紧跟在 `diff --git` 后面。 */
function filePatch(f: Section): string {
  const i = (f.hdr ?? '').indexOf('\n') + 1
  const hs = kids(f)
  return (f.hdr ?? '').slice(0, i) + hs.filter(isMeta).map(text).join('') + (f.hdr ?? '').slice(i) + hs.filter((h) => !isMeta(h)).map(text).join('')
}
/** 只动内容、不动名字:两边都写成新名字。 */
const noRename = (f: Section): string => (f.hdr ?? '').replace(/^--- .+/m, () => (/^--- \/dev\/null/m.test(f.hdr ?? '') ? '--- /dev/null' : `--- ${f.v}`))

/** 只应用其中几块时,新文件一侧的起始行要减掉前面没应用的那些块带来的偏移。 */
function shift(hunks: string[]): string[] {
  const m = HUNK.exec(hunks[0]) ?? die('Header hunks have to be applied individually')
  const off = Number(m[3]) - Number(m[1])
  return off ? hunks.map((h) => h.replace(/^(@@ -\S+ \+)(\d+)/, (_, a: string, n: string) => a + (Number(n) - off))) : hunks
}

/** 只留选中的行:没选中的增(减)行丢掉,没选中的减(增)行变成上下文,再把行数重新数一遍。 */
export function regionPatch(h: Section, [from, to]: [number, number], reverse: boolean): string {
  const op = reverse ? '+' : '-'
  const out: string[] = []
  let kept = true
  for (const [i, l] of (h.raw ?? []).entries()) {
    if (l[0] === '\\') { if (kept) out.push(l); continue }
    kept = true
    if (l[0] === ' ' || (i >= from && i <= to)) out.push(l)
    else if (l[0] === op) out.push(' ' + l.slice(1))
    else kept = false
  }
  const n = (c: string): number => out.filter((l) => l[0] === ' ' || l[0] === c).length
  return heading(h).replace(HUNK, (_, a: string, _b, c: string) => `@@ -${a},${n('-')} +${c},${n('+')} @@`) + '\n' + out.join('\n') + '\n'
}

const LOOSE = ['--ignore-cr-at-eol', '--ignore-space-at-eol', '--ignore-space-change', '--ignore-all-space', '--ignore-blank-lines']
export function contextOf(x: Cx): number {
  const u = x.buf.args?.map((a) => /^(?:-U|--unified=)(\d+)$/.exec(a)).find(Boolean)
  return Number(u?.[1] ?? x.c.cfg('diff.context') ?? 3)
}

async function patch(x: Cx, args: string[], body: string): Promise<void> {
  if (contextOf(x) === 0) die('Not enough context to apply patch.  Increase the context')
  const loose = (x.buf.args ?? []).some((a) => LOOSE.includes(a))
  await must(x, ['apply', ...args, '-p0', loose ? '-C0' : `-C${contextOf(x)}`, '--ignore-space-change', '-'], { stdin: body })
}

async function applyTo(x: Cx, secs: Section[], scope: Scope, args: string[]): Promise<void> {
  if (scope === 'file' || scope === 'files' || scope === 'list') return patch(x, args, diffs(x, secs).map(filePatch).join(''))
  const f = parent(x) ?? die('Cannot apply this change')
  if (/^diff --(combined|cc)/.test(f.hdr ?? '')) die('Cannot un-/stage resolution hunks.  Stage the whole file')
  const h = secs[0]
  if (scope === 'hunks') return patch(x, args, (f.hdr ?? '') + shift(secs.map(text)).join(''))
  if (scope === 'region' && x.lines) return patch(x, args, (f.hdr ?? '') + shift([regionPatch(h, x.lines, args.includes('--reverse'))])[0])
  if (isMeta(h)) return patch(x, args, (f.hdr ?? '').split('\n')[0] + '\n' + text(h))
  return patch(x, args, noRename(f) + shift([text(h)])[0])
}

/** diff 忽略了空白,整文件暂存就会把看不见的空白改动也带上 —— 这时改走补丁。 */
const asPatch = (x: Cx, secs: Section[], scope: Scope): boolean =>
  (scope === 'file' || scope === 'files' || scope === 'list') &&
  (x.buf.args ?? []).some((a) => LOOSE.slice(1).includes(a)) && !secs.some((s) => s.bin)

const byPatch = (x: Cx, secs: Section[], scope: Scope): boolean => scope === 'region' || scope === 'hunk' || scope === 'hunks' || asPatch(x, secs, scope)
const vals = (secs: Section[]): string[] => secs.map((s) => s.v ?? '')

// ── 暂存 / 取消暂存 ─────────────────────────────────────────────────────────────

async function stageModified(x: Cx): Promise<void> {
  if (await anyStaged(x)) await confirm(x, 'Stage all changes')
  const f = x.buf.files ?? []
  await must(x, ['add', x.arg !== null ? '--all' : '-u', ...(f.length ? ['--', ...f] : ['.'])])
}

export async function unstage(x: Cx, files: string[]): Promise<void> {
  await must(x, x.c.head ? ['reset', 'HEAD', '--', ...files] : ['rm', '--cached', '--', ...files])
}

async function unstageAll(x: Cx): Promise<void> {
  if (!(await anyStaged(x))) die('Nothing to unstage')
  if ((await anyUnstaged(x)) || (await untrackedFiles(x)).length) await confirm(x, 'Unstage all changes')
  await must(x, ['reset', 'HEAD', '--', ...(x.buf.files ?? [])])
}

async function readFiles(x: Cx, prompt: string, choices: string[]): Promise<string[]> {
  const at = fileAt(x)
  const v = await x.read(prompt, choices, { must: true, multi: true, def: at && choices.includes(at) ? at : null })
  return v.split(',').map((f) => f.trim()).filter(Boolean)
}

// ── 丢弃 ──────────────────────────────────────────────────────────────────────

async function discardApply(x: Cx, secs: Section[], scope: Scope): Promise<void> {
  if ((await diffType(x)) === 'unstaged') return applyTo(x, secs, scope, ['--reverse'])
  const f = isFile(secs[0]) ? secs[0].v : parent(x)?.v
  if (await anyUnstaged(x, f ?? '')) {
    await applyTo(x, secs, scope, ['--reverse', '--cached'])
    return applyTo(x, secs, scope, ['--reverse', '--reject'])
  }
  return applyTo(x, secs, scope, ['--reverse', '--index'])
}

const STAGES: Record<string, string> = { o: '--ours', t: '--theirs', c: '--merge' }

/** magit-checkout-stage */
export async function checkoutStage(x: Cx, file: string, how: string): Promise<void> {
  if (how === '--merge') { await must(x, ['checkout', '--merge', '--', file]); return }
  const [, X, Y] = (await fileStatus(x, file)).get(file) ?? [null, ' ', ' ']
  const gone = how === '--ours' ? X === 'D' || X + Y === 'UA' : Y === 'D' || X + Y === 'AU'
  if (gone) { await must(x, ['rm', '--', file]); return }
  await must(x, ['checkout', how, '--', file])
  await must(x, ['add', '-u', '--', file])
}
export const readStage = async (x: Cx, file: string): Promise<string> =>
  STAGES[await x.char(`For ${file} checkout: [o]ur stage, [t]heir stage, or restore [c]onflict `, 'otc')]

async function resolve(x: Cx, files: string[]): Promise<void> {
  let how: string | undefined
  if (files.length > 1) {
    how = STAGES[await x.char(`For these ${files.length} files\n${files.map((f) => `  ${f}`).join('\n')}\ncheckout:\n[o]ur stage, [t]heir stage, [c]onflict, or decide [i]ndividually `, 'otci')]
  }
  for (const f of files) await checkoutStage(x, f, how ?? (await readStage(x, f)))
}

const trash = async (x: Cx, files: string[]): Promise<void> => {
  const r = await x.fs({ op: 'trash', files })
  if (!r.ok) die(r.error ?? 'Cannot trash files')
}

type Status = Map<string, [string | null, string, string]>

async function remove(x: Cx, files: string[], status: Status, type: DiffType): Promise<void> {
  await confirmFiles(x, 'Trash', files)
  if (type !== 'staged') return trash(x, files)
  for (const f of files) {
    const Y = status.get(f)?.[2]
    // 工作区已经删了、索引里还有:先放回来,废纸篓里才留得下一份。
    if (Y === 'D') await must(x, ['checkout', '--', f])
    await trash(x, [f])
    await must(x, ['rm', '--cached', ...(Y === ' ' ? [] : ['--force']), '--', f])
  }
}

async function undoRename(x: Cx, files: string[], status: Status): Promise<void> {
  const from = (f: string): string => status.get(f)?.[0] ?? f
  await confirm(x, itemsPrompt((i) => `Undo rename ${i}`, (n) => `Undo ${n} renames`, files.map((f) => `${from(f)} -> ${f}`)))
  for (const f of files) {
    const orig = from(f)
    if ((await x.fs({ op: 'exists', path: f })).ok) {
      if (orig.includes('/')) await x.fs({ op: 'mkdir', path: orig.slice(0, orig.lastIndexOf('/')) })
      await must(x, ['mv', f, orig])
    } else {
      await must(x, ['rm', '--cached', '--', f])
      await must(x, ['reset', '--', orig])
    }
  }
}

const binaries = async (x: Cx, ...a: string[]): Promise<string[]> =>
  (await qItems(x, 'diff', '-z', '--numstat', '--ignore-submodules', ...a)).flatMap((l) => /^-\t-\t(.+)/s.exec(l)?.[1] ?? [])

async function discardChanges(x: Cx, secs: Section[], fresh: string[], type: DiffType): Promise<void> {
  await confirmFiles(x, `Discard ${type} changes in`, [...vals(secs), ...fresh])
  if (type === 'unstaged') { await must(x, ['checkout', '--', ...vals(secs)]); return }
  if (fresh.length) {
    await must(x, ['add', '--', ...fresh])
    await must(x, ['reset', '--', ...fresh])
  }
  const bin = await binaries(x, '--cached')
  const plain = secs.filter((s) => !bin.includes(s.v ?? ''))
  if (plain.length) await discardApply(x, plain, 'files')
  const mine = vals(secs).filter((f) => bin.includes(f))
  if (!mine.length) return
  const dirty = await unstagedFiles(x)
  const clean = mine.filter((f) => !dirty.includes(f))
  if (clean.length) await must(x, ['reset', '--', ...clean])
  if (clean.length < mine.length) die('Cannot discard staged changes to binary files, which also have unstaged changes.  Unstage instead.')
}

async function discardFiles(x: Cx, secs: Section[]): Promise<void> {
  const type = await diffType(x)
  const st = await fileStatus(x)
  const del: string[] = [], back: string[] = [], ren: string[] = [], fresh: string[] = [], conf: string[] = [], disc: Section[] = []
  for (const s of secs) {
    const f = s.v ?? ''
    const e = st.get(f)
    const X = e?.[1] ?? '', Y = e?.[2] ?? ''
    if (type === 'untracked') {
      if (!e) del.push(...(await untrackedFiles(x, false, f)))
      else del.push(f)
    } else if (X + Y === 'DD' || X + Y === 'AA' || X === 'U' || Y === 'U') conf.push(f)
    else if (type === 'unstaged') { if (Y === 'M' || Y === 'T') disc.push(s); else if (Y === 'D') back.push(f) }
    else if (X === 'M' || X === 'T') disc.push(s)
    else if (X === 'A' || X === 'C') (Y === 'M' ? fresh : del).push(f)
    else if (X === 'D') back.push(f)
    else if (X === 'R') ren.push(f)
  }
  if (conf.length) await resolve(x, conf)
  if (back.length) {
    await confirmFiles(x, 'Resurrect', back)
    await must(x, type === 'staged' ? ['reset', '--', ...back] : ['checkout', '--', ...back])
  }
  if (del.length) await remove(x, del, st, type)
  if (ren.length) await undoRename(x, ren, st)
  if (disc.length || fresh.length) await discardChanges(x, disc, fresh, type)
}

// ── 反转 ──────────────────────────────────────────────────────────────────────

async function reverse(x: Cx, extra: string[]): Promise<void> {
  const secs = selected(x)
  const type = await diffType(x)
  const scope = diffScope(x)
  if (type === 'untracked' || type === 'unstaged') die(`Cannot reverse ${type} changes`)
  const args = ['--reverse', ...extra, ...(extra.includes('--3way') ? [] : ['--reject'])]
  if (scope === 'region' || scope === 'hunk') { await confirm(x, `Reverse ${scope}`); return applyTo(x, secs, scope, args) }
  if (scope === 'hunks') { await confirm(x, `Reverse ${secs.length} hunks from ${parent(x)?.v}`); return applyTo(x, secs, scope, args) }
  const range = x.buf.mode === 'revision' ? `${x.buf.revs?.[0]}^..${x.buf.revs?.[0]}` : x.buf.mode === 'diff' ? x.buf.revs?.[0] : null
  const bin = await binaries(x, range ?? '--cached')
  const plain = secs.filter((s) => !bin.includes(s.v ?? ''))
  await confirmFiles(x, 'Reverse', vals(plain))
  if (plain.length) await applyTo(x, plain, 'files', args)
  if (plain.length < secs.length) die('Cannot reverse binary files')
}

// ── 冲突块 ─────────────────────────────────────────────────────────────────────

/** point 对应到新(旧)文件的第几行。在标题上就落到第一处改动。 */
export function hunkLine(h: Section, raw: number | null, old = false): number {
  const ranges = (h.v ?? '').split(' ').filter((r) => /^[-+]\d/.test(r))
  const r = old ? ranges[0] : ranges.filter((v) => v[0] === '+').at(-1)
  const start = Number(/\d+/.exec(r ?? '')?.[0] ?? 1)
  const pre = h.cmb ? Math.max(1, ranges.length - 1) : 1
  const lines = h.raw ?? []
  const stop = raw ?? lines.findIndex((l) => /^[-+]/.test(l)) + 1
  return start + lines.slice(0, stop).filter((l) => !l.slice(0, pre).includes(old ? '+' : '-')).length
}

type Keep = 'current' | 'upper' | 'base' | 'lower' | 'all'

/** 在整份文件里找包着(或紧跟着)第 line 行的那处冲突,留下一边。 */
export function keepSide(src: string, line: number, keep: Keep, next: boolean): { out: string } | 'outside' | 'ambiguous' {
  const ls = src.split('\n')
  let hit: { a: number; b: number; m: number; z: number } | null = null
  for (let i = 0; i < ls.length; i++) {
    if (!/^<{7}( |$)/.test(ls[i])) continue
    let b = -1, m = -1, z = -1
    for (let j = i + 1; j < ls.length; j++) {
      if (/^\|{7}( |$)/.test(ls[j]) && m < 0) b = j
      else if (/^={7}$/.test(ls[j]) && m < 0) m = j
      else if (/^>{7}( |$)/.test(ls[j])) { z = j; break }
    }
    if (m < 0 || z < 0) continue
    const inside = line - 1 >= i && line - 1 <= z
    if (inside || (next && i >= line - 1)) { hit = { a: i, b: b < 0 ? m : b, m, z }; break }
    i = z
  }
  if (!hit) return 'outside'
  const { a, b, m, z } = hit
  const upper = ls.slice(a + 1, b), base = b < m ? ls.slice(b + 1, m) : [], lower = ls.slice(m + 1, z)
  let k = keep
  if (k === 'current') {
    const p = line - 1
    k = p > a && p < b ? 'upper' : p > b && p < m ? 'base' : p > m && p < z ? 'lower' : 'current'
    if (k === 'current') return 'ambiguous'
  }
  const body = k === 'upper' ? upper : k === 'base' ? base : k === 'lower' ? lower : [...upper, ...base, ...lower]
  return { out: [...ls.slice(0, a), ...body, ...ls.slice(z + 1)].join('\n') }
}

async function smerge(x: Cx, keep: Keep, ask = false): Promise<void> {
  const file = fileAt(x) ?? die('No file at point')
  const s = here(x)
  const h = s?.t === 'hunk' ? s : s ? kids(s).find((k) => k.t === 'hunk' && !isMeta(k)) : undefined
  const src = await x.io.file(`${x.io.root}/${file}`) ?? die(`Cannot read ${file}`)
  const line = h ? hunkLine(h, s === h ? x.raw : null) : 1
  let r = keepSide(src, line, keep, keep !== 'current')
  if (typeof r === 'string' && ask) {
    const k = await x.char('Keep side: [o]urs/upper, [b]ase, or [t]heirs/lower ', 'obt')
    r = keepSide(src, line, k === 'o' ? 'upper' : k === 'b' ? 'base' : 'lower', true)
  }
  if (r === 'ambiguous') die('Not inside a version of the conflict')
  if (r === 'outside') die('Point not in conflict region')
  const w = await x.fs({ op: 'write', path: file, text: r.out })
  if (!w.ok) die(w.error ?? `Cannot write ${file}`)
}

export const APPLY: Cmds = {
  async 'magit-apply'(x) {
    const secs = selected(x)
    const type = await diffType(x)
    if (type === 'staged' || type === 'unstaged') die('Change is already in the working tree')
    if (type === 'untracked') return x.call('magit-am')
    if (type === 'rebase-sequence') return x.call('magit-patch-apply')
    await applyTo(x, secs, diffScope(x), x.arg !== null ? ['--3way'] : [])
  },
  async 'magit-stage'(x) {
    const secs = selection(x)
    if (!secs) return x.buf.mode === 'blob' ? x.call('magit-stage-files') : die("Cannot apply this, it's not a change")
    const type = await diffType(x)
    const scope = diffScope(x)
    if (type === 'untracked') {
      const files = scope === 'list' ? await untrackedFiles(x) : vals(secs)
      await must(x, ['add', ...(x.arg !== null ? ['--intent-to-add'] : []), '--', ...files])
      return
    }
    if (type === 'staged') die('Already staged')
    if (type === 'committed') die('Cannot stage committed changes')
    if (type !== 'unstaged') die('Cannot stage this change')
    if (byPatch(x, secs, scope)) return applyTo(x, secs, scope, ['--cached'])
    if (scope === 'list') return stageModified(x)
    await must(x, ['add', '-u', '--', ...vals(secs)])
  },
  async 'magit-stage-files'(x) {
    const force = x.arg !== null
    const choices = force ? await qItems(x, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory')
      : [...(await unstagedFiles(x)), ...(await untrackedFiles(x))]
    const files = await readFiles(x, force ? 'Stage ignored file,s' : 'Stage file,s', choices)
    if (files.length) await must(x, ['add', ...(force ? ['--force'] : []), '--', ...files])
  },
  'magit-stage-modified': stageModified,
  async 'magit-unstage'(x) {
    const secs = selected(x)
    const type = await diffType(x)
    const scope = diffScope(x)
    if (type === 'untracked') die('Cannot unstage untracked changes')
    if (type === 'unstaged') {
      // `add -N` 过的文件算在「未暂存」里,但索引里确实有它。
      const staged = scope === 'file' || scope === 'files' ? await qItems(x, 'diff', '-z', '--name-only', '--cached', '--ita-visible-in-index') : []
      const intent = vals(secs).filter((f) => staged.includes(f))
      if (!intent.length) die('Already unstaged')
      return unstage(x, intent)
    }
    if (type === 'committed') return reverse(x, ['--cached'])
    if (type !== 'staged') die('Cannot unstage this change')
    if (byPatch(x, secs, scope)) return applyTo(x, secs, scope, ['--reverse', '--cached'])
    if (scope === 'list') return unstageAll(x)
    await unstage(x, vals(secs))
  },
  async 'magit-unstage-files'(x) {
    const files = await readFiles(x, 'Unstage file,s', await stagedFiles(x))
    if (files.length) await unstage(x, files)
  },
  'magit-unstage-all': unstageAll,
  async 'magit-discard'(x) {
    const secs = selected(x)
    const type = await diffType(x)
    const scope = diffScope(x)
    if (type === 'committed') die('Cannot discard committed changes')
    if (type === 'undefined') die('Cannot discard this change')
    if (type === 'untracked' && scope === 'list') return remove(x, await untrackedFiles(x), new Map(), type)
    if (scope === 'region') { await confirm(x, 'Discard region'); return discardApply(x, secs, scope) }
    if (scope === 'hunk') {
      await confirm(x, 'Discard hunk')
      const f = parent(x)?.v ?? ''
      const [, X, Y] = (await fileStatus(x, f)).get(f) ?? [null, '', '']
      return X + Y === 'UU' ? smerge(x, 'current', true) : discardApply(x, secs, scope)
    }
    if (scope === 'hunks') { await confirm(x, `Discard ${secs.length} hunks from ${parent(x)?.v}`); return discardApply(x, secs, scope) }
    await discardFiles(x, secs)
  },
  'magit-reverse': async (x) => reverse(x, x.arg !== null ? ['--3way'] : []),
  'magit-reverse-in-index': async (x) => reverse(x, ['--cached']),
  'magit-smerge-keep-current': async (x) => smerge(x, 'current'),
  'magit-smerge-keep-upper': async (x) => smerge(x, 'upper'),
  'magit-smerge-keep-base': async (x) => smerge(x, 'base'),
  'magit-smerge-keep-lower': async (x) => smerge(x, 'lower'),
  'magit-smerge-keep-all': async (x) => smerge(x, 'all'),
  async 'magit-checkout-stage'(x) {
    const f = fileAt(x) ?? (await x.read('Checkout file', await stagedFiles(x), { must: true }))
    await checkoutStage(x, f, await readStage(x, f))
  }
}
