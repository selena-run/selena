// 每一种 magit buffer 怎么从 git 排出来。段的顺序、标题、默认折叠都照 magit 4.5.0 的 inserter 写,
// golden 测试(render.test.ts)拿真 magit 导出的文本逐行比。
import type { BufferReq, BufferRes, Line, Section, Span } from '../../shared/magit/buffer'
import {
  GLOBAL_ARGS, first, hasRemoteRef, lines, loadCtx, pushRemoteOf, pushTargetOf, upstreamOf, type Ctx, type GitIo
} from '../../shared/magit/ctx'
import { parseDiff, type DiffOpts } from './diff-parse'
import { refFace, refLabels, summary } from './labels'
import { fillMargins, limitOf, logSections, parseCherry, parseReflog, parseStashes } from './log-parse'
import { insertSequences } from './sequence'
import { blame, blob, process, repos, submodules, type RenderDeps } from './more'

export type Body = (Line | Section)[]
export const BLANK: Line = { s: [] }
export const HEAD = 'magit-section-heading'
const NOMSG = '(no commit message)'
const FILE_LIMIT = 100

export const heading = (s: string, n?: number | string): Span[] =>
  n === undefined || n === 0 ? [[s, HEAD]] : [[s, HEAD], [' (', 'magit-section-child-count'], String(n), [')', 'magit-section-child-count']]

const secs = (b: Body): Section[] => b.filter((x): x is Section => 't' in x)

export async function fmt(c: Ctx, f: string, rev: string): Promise<string | null> {
  const o = await c.io.read(['log', '-1', '--no-show-signature', `--format=${f}`, rev, '--'])
  return o === null ? null : o.replace(/\n$/, '')
}

async function diff(c: Ctx, cmd: string[], args: string[], tail: string[], o: DiffOpts = {}, okCodes?: number[]): Promise<Body> {
  const stat = args.includes('--stat')
  const a = stat ? ['--numstat', ...args] : args
  const out = await c.io.read([...GLOBAL_ARGS, cmd[0], '--ita-visible-in-index', ...cmd.slice(1), ...a, '--no-prefix', ...tail], { okCodes })
  return out ? parseDiff(out, { ...o, stat }) : []
}

/** magit--age 之外的「左边 10 格」关键字。 */
const key10 = (s: string): string => s.padEnd(10)

async function headers(c: Ctx, q: BufferReq): Promise<Body> {
  if (!c.head) return [{ s: ['In the beginning there was darkness'] }, BLANK]
  const upstream = upstreamOf(c)
  const push = pushTargetOf(c)
  const hs: Section[] = []
  const [headMsg, upMsg, pushMsg, cur, next] = await Promise.all([
    fmt(c, '%h %s', 'HEAD'),
    upstream ? fmt(c, '%s', upstream) : null,
    push && hasRemoteRef(c, push) ? fmt(c, '%s', push) : null,
    c.io.read(['describe', '--long', '--tags']),
    c.io.read(['describe', '--contains', 'HEAD'])
  ])
  const ignore = c.cfg('diff.ignoreSubmodules')
  const filt = [ignore ? `--ignore-submodules=${ignore}` : '', (q.files ?? []).join(' ')].filter(Boolean).join(' -- ')
  if (filt) hs.push({ t: 'filter', h: [[key10('Filter! '), HEAD], filt] })
  if (headMsg !== null) {
    const i = headMsg.indexOf(' ')
    const abbrev = headMsg.slice(0, i)
    const msg = summary(headMsg.slice(i + 1) || NOMSG)
    hs.push(
      c.branch
        ? { t: 'branch', v: c.branch, h: [key10('Head: '), [c.branch, 'magit-branch-local'], ' ', ...msg] }
        : { t: 'commit', v: abbrev, h: [key10('Head: '), [abbrev, 'magit-hash'], ' ', ...msg] }
    )
  }
  if (c.branch) {
    const remote = c.cfg(`branch.${c.branch}.remote`)
    const merge = c.cfg(`branch.${c.branch}.merge`)
    if (remote || merge) {
      const own = c.cfg(`branch.${c.branch}.rebase`)
      const reb = own === 'true' ? true : own === 'false' ? false : /^(true|yes|on|1)$/i.test(c.cfg('pull.rebase') ?? '')
      const k = key10(reb ? 'Rebase: ' : 'Merge: ')
      let s: Span[]
      if (upstream) s = [[upstream, remote === '.' ? 'magit-branch-local' : 'magit-branch-remote'], ' ', ...summary(upMsg || NOMSG)]
      else if (remote && merge && /[:@/]/.test(remote) && !c.remotes.includes(remote)) s = [[merge, 'magit-branch-remote'], ' from ', [remote, 'bold']]
      else if (remote === '.' && merge) s = [[merge, 'magit-branch-local'], ' ', ['does not exist', 'magit-branch-warning']]
      else if (remote && merge && c.remotes.includes(remote))
        s = [[merge, 'magit-branch-remote'], ' ', ['does not exist on', 'magit-branch-warning'], ' ', [remote, 'magit-branch-remote']]
      else s = [['invalid upstream configuration', 'magit-branch-warning']]
      hs.push({ t: 'branch', ...(upstream ? { v: upstream } : {}), h: [k, ...s] })
    }
    if (push) {
      const r = pushRemoteOf(c)!
      const s: Span[] = hasRemoteRef(c, push)
        ? [[push, 'magit-branch-remote'], ' ', ...summary(pushMsg || NOMSG)]
        : c.remotes.includes(r)
          ? [[push, 'magit-branch-remote'], ' ', ['does not exist', 'magit-branch-warning']]
          : [[r, 'magit-branch-remote'], ' ', ['remote does not exist', 'magit-branch-warning']]
      hs.push({ t: 'branch', v: push, h: [key10('Push: '), ...s] })
    }
  }
  const tag = await tagInfo(c, 'HEAD', cur, next)
  if (tag.cur || tag.next) {
    const s: Span[] = [key10(tag.cur && tag.next ? 'Tags: ' : 'Tag: ')]
    const put = (t: [string, number], face: string): void => {
      s.push([t[0], 'magit-tag'])
      if (t[1] > 0) s.push(' (', [String(t[1]), face], ')')
    }
    if (tag.cur) put(tag.cur, 'magit-branch-local')
    if (tag.cur && tag.next) s.push(', ')
    if (tag.next) put(tag.next, 'magit-tag')
    hs.push({ t: 'tag', v: (tag.cur ?? tag.next)![0], h: s })
  }
  if (!hs.length) return []
  // magit 把第一条头当成其余几条的父段:在 Head 上折叠,收起的是下面几行。
  return [{ ...hs[0], ...(hs.length > 1 ? { b: hs.slice(1) } : {}) }, BLANK]
}

export async function tagInfo(
  c: Ctx, rev: string, cur: string | null, next: string | null
): Promise<{ cur: [string, number] | null; next: [string, number] | null }> {
  const cm = /^(.+)-(\d+)-g[0-9a-z]+$/.exec(first(cur))
  const curT: [string, number] | null = cm ? [cm[1], Number(cm[2])] : null
  const nm = /^[^^~]+/.exec(first(next))?.[0]
  if (!nm || nm === curT?.[0]) return { cur: curT, next: null }
  const cnt = await c.io.read(['rev-list', '--count', `${rev}..${nm}`, '--'])
  return { cur: curT, next: [nm, Number(first(cnt)) || 0] }
}

async function status(c: Ctx, q: BufferReq): Promise<Section> {
  const files = q.files ?? []
  const dargs = q.args ?? ['--no-ext-diff']
  const largs = q.logArgs ?? ['-n256', '--decorate']
  const upstream = upstreamOf(c)
  const push = pushTargetOf(c)
  const pushOk = hasRemoteRef(c, push) && push !== upstream
  const unt = c.cfg('status.showuntrackedfiles')
  const untMode = /^(no|off|false|0)$/.test(unt ?? '') ? 'no' : unt === 'all' ? 'all' : 'normal'
  const st = await c.io.read(['status', '-z', '--porcelain', `--untracked-files=${untMode}`, '--', ...files])
  const untracked: string[] = []
  const unmerged = new Map<string, string>()
  const ent = (st ?? '').split('\0')
  for (let i = 0; i < ent.length; i++) {
    const e = ent[i]
    if (e.startsWith('?? ')) untracked.push(e.slice(3))
    else if (/^(DD|AU|UD|UA|DU|AA|UU) /.test(e)) unmerged.set(e.slice(3), e.slice(0, 2))
    else if (/^[RC]/.test(e) || /^.[RC]/.test(e)) i++
  }
  const log = (revs: string[], args = largs): Promise<Body> => logSections(c, { revs, args }).then((x) => x ?? [])
  const ahead = !!upstream && !!c.head && (await c.io.read(['merge-base', '--is-ancestor', 'HEAD', upstream])) === null
  const recentArgs = ['-n10', ...largs.filter((a) => !a.startsWith('-n'))]
  const [head, seqs, un, staged, stash, toPush, toUp, fromPush, fromUp] = await Promise.all([
    headers(c, q),
    insertSequences(c, largs),
    diff(c, ['diff'], dargs, ['--', ...files], { status: true, unmerged }),
    diff(c, ['diff', '--cached'], dargs, ['--', ...files], { status: true, cached: true, unmerged }),
    c.refs.has('refs/stash') ? c.io.read(['reflog', '--format=%gd%x00%aN%x00%at%x00%gs', 'refs/stash', '--']) : null,
    pushOk ? log([`${push}..`]) : [],
    ahead ? log(['@{upstream}..']) : c.head ? log([], recentArgs) : [],
    pushOk ? log([`..${push}`]) : [],
    upstream ? log(['..@{upstream}']) : []
  ])
  const b: Body = [...head, ...seqs]
  if (untracked.length) {
    const more = untracked.length - FILE_LIMIT
    b.push({
      t: 'untracked',
      h: heading('Untracked files', untracked.length),
      hide: true,
      b: [
        ...untracked.slice(0, FILE_LIMIT).map((f): Section => ({ t: 'file', v: f, h: [[f, 'magit-filename']] })),
        ...(more > 0 ? [{ t: 'info', h: [[`${more} files not listed`, 'warning']] } as Section] : []),
        BLANK
      ]
    })
  }
  if (secs(un).length) b.push({ t: 'unstaged', h: heading('Unstaged changes', secs(un).length), b: un })
  if (secs(staged).length) b.push({ t: 'staged', h: heading('Staged changes', secs(staged).length), b: staged })
  if (stash) {
    const list = parseStashes(stash)
    b.push({ t: 'stashes', v: 'refs/stash', hide: true, h: heading('Stashes', list.length), b: [...list, BLANK] })
  }
  const lim = limitOf(largs)
  const range = (t: string, v: string, pre: string, ref: string, list: Body, hide: boolean): void => {
    if (!list.length) return
    const local = ref === upstream && c.cfg(`branch.${c.branch}.remote`) === '.'
    const n = list.length === lim ? `${list.length}+` : list.length
    b.push({
      t, v, ...(hide ? { hide } : {}),
      h: [[`${pre} `, HEAD], [ref, `${local ? 'magit-branch-local' : 'magit-branch-remote'}`], [' (', 'magit-section-child-count'], String(n), [')', 'magit-section-child-count']],
      b: [...list, BLANK]
    })
  }
  if (push) range('unpushed', `${push}..`, 'Unpushed to', push, toPush, true)
  if (ahead && upstream) range('unpushed', '@{upstream}..', 'Unmerged into', upstream, toUp, false)
  else if (toUp.length) b.push({ t: 'unpushed', v: '@{upstream}..', h: heading('Recent commits'), hide: true, b: [...toUp, BLANK] })
  if (push) range('unpulled', `..${push}`, 'Unpulled from', push, fromPush, true)
  if (upstream) range('unpulled', '..@{upstream}', 'Unpulled from', upstream, fromUp, true)
  return { t: 'status', h: [], b }
}

async function refs(c: Ctx, q: BufferReq): Promise<Section> {
  const focus = q.revs?.[0] ?? 'HEAD'
  const args = q.args ?? []
  const counts = q.counts === 'all' || q.counts === 'branches'
  const gargs = args
  const F = '%(HEAD)%00%(refname:short)%00%(refname)%00%(upstream:short)%00%(upstream)%00%(upstream:track)%00%(push:remotename)%00%(push)%00%(push:track)%00%(subject)'
  const [loc, tagOut, ...rem] = await Promise.all([
    c.io.read(['for-each-ref', `--format=${F}`, 'refs/heads', ...gargs]),
    c.io.read(['tag', '--list', '-n', ...gargs]),
    ...c.remotes.map((r) => c.io.read(['for-each-ref', '--format=%(symref:short)%00%(refname:short)%00%(refname)%00%(subject)', `refs/remotes/${r}`, ...gargs]))
  ])
  const w = counts ? 5 : 1
  const cnt = async (ref: string): Promise<Span[]> => {
    const o = first(await c.io.read(['rev-list', '--count', '--left-right', `${focus}...${ref}`, '--']))
    const [be, ah] = o.split('\t').map(Number)
    const s = ah > 0 ? `<${ah}` : be > 0 ? `${be}>` : '='
    return [[s.padStart(w), 'magit-dimmed'], ' ']
  }
  const col = async (ref: string | null, isHead = false, tag = false): Promise<Span[]> => {
    if (ref === focus || (isHead && focus === 'HEAD')) return [[(focus === 'HEAD' ? '@' : '*').padEnd(w), HEAD], ' ']
    if (ref && (tag ? q.counts === 'all' : counts)) return cnt(ref)
    return [' '.repeat(w + 1)]
  }
  interface Row { branch: string | null; head: boolean; name: Span[]; ua: string; ub: string; pa: string; pb: string; up: Span[]; pu: Span[]; msg: string; w: number }
  const rows: Row[] = lines(loc).map((l) => {
    const [h, branch, ref, up, upRef, ut, pr, pRef, pt, ...m] = l.split('\0')
    const n = (s: string, re: RegExp): string => re.exec(s)?.[1] ?? ''
    const pushp = !!pr && c.refs.has(pRef) && pRef !== upRef
    const ua = n(ut, /ahead (\d+)/), ub = n(ut, /behind (\d+)/)
    const pa = pushp ? n(pt, /ahead (\d+)/) : '', pb = pushp ? n(pt, /behind (\d+)/) : ''
    const r: Row = {
      branch, head: h === '*', name: [[branch, refFace(ref)[1] + (h === '*' ? ' magit-branch-current' : '')]],
      ua: ua && `${ua}>`, ub: ub && `<${ub}`, pa: pa && `${pa}>`, pb: pb && `<${pb}`,
      up: up ? [[up, ut === '[gone]' ? 'error' : refFace(upRef)[1]], ' '] : [],
      pu: pushp ? [...(pb ? [[`<${pb}`, 'magit-dimmed'] as Span] : []), [pr, 'magit-branch-remote'], ' '] : [],
      msg: m.join('\0'), w: 0
    }
    r.w = branch.length + r.ua.length + r.pa.length + r.ub.length + 1
    return r
  })
  if (!c.branch && c.head) {
    const msg = (await fmt(c, '%s', 'HEAD')) ?? ''
    rows.unshift({ branch: null, head: true, name: [['(detached)', 'magit-branch-warning']], ua: '', ub: '', pa: '', pb: '', up: [], pu: [], msg, w: 11 })
  }
  const width = Math.min(32, Math.max(16, ...rows.map((r) => r.w)))
  const cherries = (): Pick<Section, 'lazy' | 'hide'> => ({ lazy: true, hide: true })
  const local = await Promise.all(rows.map(async (r): Promise<Section> => {
    const used = r.w - 1
    return {
      t: r.branch ? 'branch' : 'commit', v: r.branch ?? c.head!, ...cherries(),
      h: [
        ...(await col(r.branch, r.head)), ...r.name,
        ...(r.ua ? [[r.ua, 'magit-dimmed'] as Span] : []), ...(r.pa ? [[r.pa, 'magit-branch-remote'] as Span] : []),
        ' '.repeat(Math.max(1, width - used)), ...(r.ub ? [[r.ub, 'magit-dimmed'] as Span] : []), ...r.up, ...r.pu, ...summary(r.msg)
      ]
    }
  }))
  const b: Body = [{ t: 'local', h: heading('Branches', local.length), b: [...local, BLANK] }]
  for (let k = 0; k < c.remotes.length; k++) {
    const r = c.remotes[k]
    let head = ''
    const rs: Section[] = []
    for (const l of lines(rem[k])) {
      const [sym, br, ref, ...m] = l.split('\0')
      if (sym) { head = sym; continue }
      if (ref === `refs/remotes/${r}/HEAD`) continue
      const short = br.slice(r.length + 1)
      rs.push({ t: 'branch', v: br, ...cherries(), h: [...(await col(br)), [short, 'magit-branch-remote'], ' '.repeat(Math.max(1, width - short.length)), ...summary(m.join('\0'))] })
    }
    for (const s of rs) if (s.v === head) s.h = s.h.map((x) => (Array.isArray(x) && x[1] === 'magit-branch-remote' ? [x[0], 'magit-branch-remote-head'] : x))
    const url = [c.cfg(`remote.${r}.url`), c.cfg(`remote.${r}.pushurl`)].filter(Boolean).join(', ')
    b.push({ t: 'remote', v: r, h: [['Remote ', HEAD], [r, 'magit-branch-remote'], [` (${url})`, HEAD], ...(rs.length ? heading('', rs.length).slice(1) : [])], b: [...rs, BLANK] })
  }
  const tags = lines(tagOut)
  if (tags.length) {
    const ts = await Promise.all(tags.map(async (l): Promise<Section> => {
      const m = /^([^ \t]+)[ \t]*(.*)$/.exec(l)!
      return { t: 'tag', v: m[1], ...cherries(), h: [...(await col(m[1], false, true)), [m[1], 'magit-tag'], ' '.repeat(Math.max(1, width - m[1].length)), ...summary(m[2])] }
    }))
    b.push({ t: 'tags', h: heading('Tags', ts.length), b: [...ts, BLANK] })
  }
  const all = [...local, ...secs(b).filter((s) => s.t === 'remote').flatMap((s) => secs(s.b ?? []))]
  await fillMargins(c, all, 'c')
  return { t: 'branchbuf', h: [], b }
}

export async function revision(c: Ctx, q: BufferReq): Promise<Section> {
  const rev = q.revs?.[0] ?? 'HEAD'
  const args = q.args ?? ['--stat', '--no-ext-diff']
  const files = q.files ?? []
  const type = first(await c.io.read(['cat-file', '-t', rev]))
  const b: Body = []
  if (type === 'tag') b.push(...(await tagSections(c, rev)))
  const deref = `${rev}^{commit}`
  const [body, merged, contained, cur, next, notes, dif] = await Promise.all([
    fmt(c, '%B', deref).then((x) => x ?? ''),
    c.io.read(['branch', '--format=%(refname)', '--merged', deref]),
    c.io.read(['branch', '--format=%(refname)', '--contains', deref]),
    c.io.read(['describe', '--long', '--tags', deref]),
    c.io.read(['describe', '--contains', deref]),
    notesOf(c, deref),
    diff(c, ['show', '-p', '--format='], args, [deref, '--', ...files], { revision: true })
  ])
  const meta = (await c.io.read(['log', '-1', '--decorate=full',
    '--format=%D%x00%H%x00%P%x00Author:     %aN <%aE>%nAuthorDate: %ad%nCommit:     %cN <%cE>%nCommitDate: %cd', deref, '--'])) ?? ''
  const [decor, hash, parents, ...hd] = meta.replace(/\n$/, '').split('\0')
  const labels = refLabels(c, decor)
  const h: Body = hd.join('\0').split('\n').map((l) => ({ s: [l] }))
  h.push(BLANK)
  for (const p of (parents ?? '').split(' ').filter(Boolean)) {
    const l = (await fmt(c, '%h %s', p)) ?? p
    const i = l.indexOf(' ')
    h.push({ t: 'commit', v: p, h: ['Parent:     ', [l.slice(0, i), 'magit-hash'], ' ', l.slice(i + 1)] })
  }
  const rel = (title: string, o: string | null): void => {
    const names = lines(o).filter((r) => r.startsWith('refs/')).map((r) => refFace(r))
    if (names.length) h.push({ t: 'related-refs', h: [`${title}:`.padEnd(11), ...names.flatMap(([n, f]): Span[] => [' ', [n, f]])] })
  }
  rel('Merged', merged)
  rel('Contained', contained)
  const tag = await tagInfo(c, deref, cur, next)
  if (tag.cur) h.push({ t: 'tag', v: tag.cur[0], h: ['Follows:    ', [tag.cur[0], 'magit-tag'], ' (', [String(tag.cur[1]), 'magit-branch-local'], ')'] })
  if (tag.next) h.push({ t: 'tag', v: tag.next[0], h: ['Precedes:   ', [tag.next[0], 'magit-tag'], ' (', [String(tag.next[1]), 'magit-tag'], ')'] })
  h.push(BLANK)
  b.push({ t: 'headers', v: hash, h: [...labels, ...(labels.length ? [' '] : []), [hash, 'magit-hash']], b: h })
  const msg = body.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')
  if (msg.length === 1 && !msg[0]) b.push({ t: 'commit-message', h: ['(no message)'], b: [BLANK], nf: true })
  else {
    const rest = await hashes(c, msg)
    b.push({ t: 'commit-message', v: hash, h: rest[0].map((s): Span => (typeof s === 'string' ? [s, 'magit-diff-revision-summary'] : s)), b: [...rest.slice(1).map((s): Line => ({ s })), BLANK] })
  }
  b.push(...notes, ...dif)
  return { t: 'commitbuf', v: hash, h: [], b }
}

/** 说明里像 hash 又真是提交的那些词标出来。 */
async function hashes(c: Ctx, msg: string[]): Promise<Span[][]> {
  const cand = new Set(msg.join('\n').match(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g) ?? [])
  const real = new Set<string>()
  if (cand.size) {
    const out = await c.io.read(['cat-file', '--batch-check=%(objecttype)'], { stdin: [...cand].join('\n') + '\n' })
    lines(out).forEach((l, i) => { if (l === 'commit') real.add([...cand][i]) })
  }
  return msg.map((l) => {
    const out: Span[] = []
    let last = 0
    for (const m of l.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
      if (!real.has(m[0])) continue
      if (m.index > last) out.push(l.slice(last, m.index))
      out.push([m[0], 'magit-hash'])
      last = m.index + m[0].length
    }
    if (last < l.length) out.push(l.slice(last))
    return out
  })
}

async function notesOf(c: Ctx, rev: string): Promise<Section[]> {
  const def = c.cfg('core.notesref') ?? 'refs/notes/commits'
  const all = new Set([def, ...c.cfgAll('notes.displayref')].flatMap((p) => (p.endsWith('*') ? [...c.refs.keys()].filter((r) => r.startsWith(p.slice(0, -1))) : c.refs.has(p) ? [p] : [])))
  const out: Section[] = []
  for (const ref of all) {
    const t = await c.io.read(['-c', `core.notesRef=${ref}`, 'notes', 'show', rev])
    if (!t) continue
    const ls = t.replace(/\n+$/, '').split('\n')
    out.push({ t: 'notes', v: ref, h: [[`${ls[0]} (`, 'magit-diff-revision-summary'], [ref.replace(/^refs\/notes\//, ''), 'magit-refname'], [')', 'magit-diff-revision-summary']], b: [...ls.slice(1).map((s): Line => ({ s: [s] })), BLANK], hide: ref !== def })
  }
  return out
}

async function tagSections(c: Ctx, rev: string): Promise<Section[]> {
  const t = (await c.io.read(['cat-file', 'tag', rev])) ?? ''
  const [head, ...rest] = t.split('\n\n')
  const who = /^tagger ([^<]+) <([^>]+)>/m.exec(head)
  const text = rest.join('\n\n').replace(/-----BEGIN (PGP|SSH) SIGNATURE-----[\s\S]*$/, '').replace(/\n+$/, '').split('\n')
  const msg: Section = { t: 'message', h: [[text[0] ?? '', 'magit-diff-revision-summary']], b: [...text.slice(1).map((s): Line => ({ s: [s] })), BLANK] }
  return [{ t: 'taginfo', v: rev, h: [[who ? `Tagger: ${who[1]} <${who[2]}>` : `Tag: ${rev}`, 'magit-section-secondary-heading']], b: [msg, BLANK] }]
}

async function stash(c: Ctx, q: BufferReq): Promise<Section> {
  const s = q.revs?.[0] ?? 'stash@{0}'
  const args = q.args ?? ['--no-ext-diff']
  const files = q.files ?? []
  const b: Body = []
  const notes = await c.io.read(['notes', 'show', s])
  if (notes) b.push({ t: 'note', h: heading('Notes'), b: [...lines(notes).map((l): Line => ({ s: [l] })), BLANK] })
  const part = async (rev: string, range: string, name: string, fs = files): Promise<void> => {
    const d = await diff(c, ['diff', range, '-p'], args, ['--', ...fs])
    if (d.length) b.push({ t: 'commit', v: rev, h: heading(name), b: d })
  }
  await part(`${s}^2`, `${s}^..${s}^2`, 'Staged')
  await part(s, `${s}^2..${s}`, 'Unstaged')
  if ((await c.io.read(['rev-parse', '--verify', '-q', `${s}^3`])) !== null) await part(`${s}^3`, `${s}^..${s}^3`, 'Untracked files', files)
  return { t: 'stash', v: s, h: [], b }
}

function diffHeader(q: BufferReq): string {
  const f = q.files ?? []
  const range = q.revs?.[0]
  if (q.typearg === '--no-index') return `Differences between ${f[0]} and ${f[1]}`
  const cached = q.typearg === '--cached'
  let s: string
  if (range) {
    const end = cached ? 'index' : 'working tree'
    s = /\.\.|\^-/.test(range) ? `Changes in ${range}` : q.args?.includes('-R') ? `Changes from ${end} to ${range}` : `Changes from ${range} to ${end}`
  } else s = cached ? 'Staged changes' : 'Unstaged changes'
  return s + (f.length === 1 ? ` in file ${f[0]}` : f.length ? ` in files ${f.join(', ')}` : '')
}

export async function renderBuffer(io: GitIo, q: BufferReq, deps: RenderDeps = {}): Promise<BufferRes> {
  if (q.mode === 'blob') return blob(io, q)
  if (q.mode === 'blame') return blame(io, q)
  if (q.mode === 'process') return process(io, deps)
  if (q.mode === 'submodules') return submodules(io)
  if (q.mode === 'repos') return repos(deps)
  const c = await loadCtx(io)
  const revs = q.revs ?? []
  const args = q.args ?? []
  const files = q.files ?? []
  switch (q.mode) {
    case 'status':
      return { ok: true, section: await status(c, q) }
    case 'log':
    case 'log-select': {
      const b = await logSections(c, { revs, args, files, more: true })
      if (!b) return { ok: false, error: `git log 失败:${revs.join(' ')}` }
      const L = args.find((a) => a.startsWith('-L'))
      const header = `Commits in ${revs.join(' ')}${args.includes('--reverse') ? ' in reverse' : ''}${files.length ? ` touching ${files.join(' ')}` : ''}${L ? ` ${L}` : ''}`
      return { ok: true, header, section: { t: 'logbuf', h: [], b } }
    }
    case 'reflog': {
      const ref = revs[0] ?? 'HEAD'
      const o = await io.read(['reflog', 'show', '--format=%h%x00%aN%x00%gd%x00%gs', '--date=raw', ...args, ref, '--'])
      return { ok: o !== null, header: `Reflog for ${ref}`, section: { t: 'reflogbuf', h: [], b: parseReflog(o ?? '', limitOf(args)) }, ...(o === null ? { error: `没有 ${ref} 的 reflog` } : {}) }
    }
    case 'cherry': {
      const [head, up] = revs
      const [hm, um, out] = await Promise.all([fmt(c, '%s', head), fmt(c, '%s', up), io.read(['cherry', '-v', '--abbrev', up, head])])
      if (out === null) return { ok: false, error: `git cherry 失败:${up} ${head}` }
      const list = parseCherry(out)
      await fillMargins(c, list)
      const face = (n: string): string => (c.refs.has(`refs/remotes/${n}`) ? 'magit-branch-remote' : 'magit-branch-local')
      const heads: Section = { t: 'branch', v: head, h: [key10('Head: '), [head, 'magit-branch-local'], ' ', ...summary(hm || NOMSG)] }
      const conf = c.cfg(`branch.${head}.remote`) || c.cfg(`branch.${head}.merge`)
      if (conf) heads.b = [{ t: 'branch', v: up, h: ['Upstream: ', [up, face(up)], ' ', ...summary(um || NOMSG)] }]
      const b: Body = [heads, BLANK]
      if (list.length) b.push({ t: 'cherries', h: heading('Cherry commits', list.length), b: [...list, BLANK] })
      return { ok: true, section: { t: 'cherry', h: [], b } }
    }
    case 'refs':
      return { ok: true, header: [revs[0] ?? 'HEAD', ...args].join(' '), section: await refs(c, q) }
    case 'diff': {
      const no = q.typearg === '--no-index'
      const b = await diff(c, ['diff', ...revs, '-p', ...(q.typearg ? [q.typearg] : [])], args, ['--', ...files], {}, no ? [1] : undefined)
      return { ok: true, header: diffHeader(q), section: { t: 'diffbuf', h: [], b } }
    }
    case 'merge-preview': {
      const base = first(await io.read(['merge-base', 'HEAD', revs[0]]))
      const o = await io.read([...GLOBAL_ARGS, 'merge-tree', base, 'HEAD', revs[0]])
      return { ok: o !== null, header: `Preview merge of ${revs[0]} into ${c.branch ?? 'HEAD'}`, section: { t: 'diffbuf', h: [], b: o ? parseDiff(o) : [] }, ...(o === null ? { error: 'git merge-tree 失败' } : {}) }
    }
    case 'revision': {
      const rev = revs[0]
      const type = first(await io.read(['cat-file', '-t', rev]))
      if (!type) return { ok: false, error: `没有这个提交:${rev}` }
      const header = `commit ${rev}${files.length === 1 ? ` limited to file ${files[0]}` : files.length ? ` limited to files ${files.join(', ')}` : ''}`
      return { ok: true, header, section: await revision(c, q) }
    }
    case 'stash': {
      const s = revs[0]
      return { ok: true, header: `${s[0].toUpperCase()}${s.slice(1)} ${(await fmt(c, '%s', s)) ?? ''}`, section: await stash(c, q) }
    }
    case 'stashes': {
      const ref = revs[0] ?? 'refs/stash'
      const o = await io.read(['reflog', '--format=%gd%x00%aN%x00%at%x00%gs', ref, '--'])
      const list = parseStashes(o ?? '')
      return { ok: true, section: { t: 'stashesbuf', h: heading(ref === 'refs/stash' ? 'Stashes' : `Stashes [${ref}]`, list.length), b: list } }
    }
    default:
      return { ok: false, error: `不认识的 buffer:${q.mode}` }
  }
}

/** refs buffer 里展开一条引用时的 cherry 列表。 */
export async function refCherries(io: GitIo, focus: string, ref: string): Promise<Body> {
  const c = await loadCtx(io)
  const list = parseCherry((await io.read(['cherry', '-v', '--abbrev', focus, ref])) ?? '')
  await fillMargins(c, list)
  return list.length ? [...list, BLANK] : []
}
