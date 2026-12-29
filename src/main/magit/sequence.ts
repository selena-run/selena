// 「做了一半」的那几段:merge / rebase / am / cherry-pick / revert / bisect。
import type { Line, Section, Span } from '../../shared/magit/buffer'
import { GLOBAL_ARGS, first, lines, type Ctx } from '../../shared/magit/ctx'
import { refLabels, summary } from './labels'
import { logSections } from './log-parse'

type Body = (Line | Section)[]
const BLANK: Line = { s: [] }
const HEAD = 'magit-section-heading'

const fileLines = async (c: Ctx, p: string): Promise<string[]> => lines(await c.io.file(`${c.gitDir}/${p}`)).filter(Boolean)
const fileLine = async (c: Ctx, p: string): Promise<string> => (await fileLines(c, p))[0] ?? ''

async function rev(c: Ctx, r: string): Promise<string> {
  return first(await c.io.read(['rev-parse', '--verify', '-q', `${r}^{commit}`]))
}

function row(type: string, hash: string, face: string, abbrev: string, msg: string): Section {
  return { t: 'commit', v: hash, h: [[type, face], ' ', [abbrev, 'magit-hash'], ' ', ...summary(msg)] }
}

async function commitRow(c: Ctx, type: string, hash: string, face: string): Promise<Section> {
  const l = first(await c.io.read(['log', '-1', '--format=%h%x00%s', hash, '--']))
  const [a, m] = l.split('\0')
  return row(type, hash, face, a || hash.slice(0, c.abbrev), m ?? '')
}

async function patchId(c: Ctx, r: string): Promise<string> {
  const d = await c.io.read(['diff-tree', '-u', r])
  return d ? first(await c.io.read(['patch-id', '--stable'], { stdin: d })).split(' ')[0] : ''
}

/** magit-sequence-insert-sequence:已经落地的那几条 + stop + onto。 */
async function done(c: Ctx, stop0: string, onto0: string, orig = ''): Promise<Section[]> {
  const head = c.head ?? ''
  const onto = onto0 ? await rev(c, onto0) : head
  let stop = stop0 ? await rev(c, stop0) : ''
  const list = lines(await c.io.read(['log', '--format=%H%x00%h%x00%s', `${onto}..HEAD`, '--'])).filter(Boolean).map((l) => l.split('\0'))
  const out: Section[] = []
  if (stop && !list.some(([h]) => h === stop)) {
    const id = await patchId(c, stop)
    let match = ''
    for (const [h] of list) if (id && (await patchId(c, h)) === id) { match = h; break }
    if (match) stop = match
    else {
      const unmerged = first(await c.io.read(['ls-files', '--unmerged']))
      const dirty = (await c.io.read(['diff', '--quiet', 'HEAD'])) === null
      if (unmerged) out.push(await commitRow(c, 'join', stop, 'magit-sequence-part'))
      else if (dirty) out.push(await commitRow(c, await wip(c, stop, id), stop, 'magit-sequence-part'))
      else out.push(await commitRow(c, 'gone', stop, 'magit-sequence-drop'))
      stop = ''
    }
  }
  for (const [h, a, m] of list) {
    if (h === stop) {
      const same = h === head && !!orig && (await patchId(c, h)) === (await patchId(c, orig))
      out.push(row(same ? 'stop' : 'like', h, h === head ? 'magit-sequence-head' : 'magit-sequence-stop', a, m))
    } else out.push(row('done', h, h === head ? 'magit-sequence-head' : 'magit-sequence-done', a, m))
  }
  out.push(await commitRow(c, 'onto', onto, onto === head ? 'magit-sequence-head' : 'magit-sequence-onto'))
  return out
}

/** 停在一条上、工作区有改动:和原提交一模一样叫 goal,补丁相同叫 same,否则 work。
 *  真 magit 为此临时造提交对象;这里只比 diff,不往仓库里写东西。 */
async function wip(c: Ctx, stop: string, id: string): Promise<string> {
  for (const a of [['--cached'], []]) {
    if ((await c.io.read(['diff', '--quiet', ...a, stop])) !== null) return 'goal'
    const d = await c.io.read(['diff', ...a, 'HEAD'])
    const p = d ? first(await c.io.read(['patch-id', '--stable'], { stdin: d })).split(' ')[0] : ''
    if (p && p === id) return 'same'
  }
  return 'work'
}

const SHORT: Record<string, string> = { p: 'pick', r: 'reword', e: 'edit', s: 'squash', f: 'fixup', x: 'exec', b: 'break', d: 'drop', l: 'label', t: 'reset', m: 'merge', u: 'update-ref' }

async function todoRows(c: Ctx): Promise<Section[]> {
  const cc = c.cfg('core.commentchar') ?? '#'
  const rows = (await fileLines(c, 'rebase-merge/git-rebase-todo')).filter((l) => !l.startsWith(cc)).reverse()
  const out: Section[] = []
  for (const l of rows) {
    const m = /^(\S+)(?: (.*))?$/.exec(l.trim())
    if (!m) continue
    const act = SHORT[m[1]] ?? m[1]
    const rest = m[2] ?? ''
    const mm = act === 'merge' ? /^-[cC] ([^ ]+) (.*)$/.exec(rest) : null
    const cm = /^(pick|reword|edit|squash|fixup|drop)$/.test(act) ? /^((?:-[cC] )?)([^ ]+) ?(?:# )?(.*)$/.exec(rest) : null
    if (cm || mm) {
      const h = (cm ? cm[2] : mm![1])!
      const ab = first(await c.io.read(['rev-parse', '--short', h])) || h
      out.push(row(act, h, 'magit-sequence-pick', ab, cm ? cm[3] : mm![2].replace(/^\S+ (?:# )?/, '')))
    } else {
      const target = rest.replace(/ #.*$/, '')
      out.push({ t: 'rebase-step', v: l, h: [[act, 'magit-sequence-pick'], ...(target ? [' ', [target, 'git-rebase-label'] as Span] : [])] })
    }
  }
  return out
}

async function nameRev(c: Ctx, r: string, pat: string): Promise<string> {
  return first(await c.io.read(['name-rev', '--name-only', '--no-undefined', `--refs=${pat}`, r]))
}

async function shortname(c: Ctx, r: string): Promise<string> {
  for (const p of ['refs/tags/*', 'refs/heads/*', 'refs/remotes/*']) {
    const n = await nameRev(c, r, p)
    if (n) return n.replace(/^(tags|remotes)\//, '')
  }
  return first(await c.io.read(['rev-parse', '--short', r]))
}

export async function insertSequences(c: Ctx, logArgs: string[]): Promise<Section[]> {
  const top = new Set(await c.io.list(c.gitDir))
  const out: Section[] = []
  if (top.has('MERGE_HEAD')) {
    const heads = await Promise.all((await fileLines(c, 'MERGE_HEAD')).map((h) => shortname(c, h)))
    const base = first(await c.io.read(['merge-base', '--octopus', 'HEAD', heads[0]]))
    const range = `${base}..${heads[0]}`
    const list = (await logSections(c, { revs: [range], args: logArgs })) ?? []
    out.push({ t: 'unmerged', v: range, h: [[`Merging ${heads.join(', ')}`, HEAD], [' (', 'magit-section-child-count'], String(list.length), [')', 'magit-section-child-count']], b: [...list, BLANK] })
  }
  const merge = top.has('rebase-merge')
  const apply = top.has('rebase-apply') ? new Set(await c.io.list(`${c.gitDir}/rebase-apply`)) : null
  if (merge || apply?.has('onto')) {
    const d = merge ? 'rebase-merge' : 'rebase-apply'
    const [ref, ontoH] = await Promise.all([fileLine(c, `${d}/head-name`), fileLine(c, `${d}/onto`)])
    const onto = (await nameRev(c, ontoH, ref)) || (await nameRev(c, ontoH, 'refs/heads/*')) || ontoH
    const name = ref.replace(/^refs\/heads\//, '')
    const b: Body = []
    if (merge) {
      b.push(...(await todoRows(c)))
      const last = (await fileLines(c, 'rebase-merge/done')).at(-1)?.split(' ')[1] ?? ''
      b.push(...(await done(c, await fileLine(c, 'rebase-merge/stopped-sha'), ontoH, last)))
    } else {
      const rew = new Set((await fileLines(c, 'rebase-apply/rewritten')).map((l) => l.split(' ')[0]))
      const stop = await fileLine(c, 'rebase-apply/original-commit')
      for (const p of [...apply!].filter((f) => /^\d{4}$/.test(f)).sort().slice(1).reverse()) {
        const h = (await fileLine(c, `rebase-apply/${p}`)).split(' ')[1]
        if (h && !rew.has(h) && h !== stop) b.push(await commitRow(c, 'pick', h, 'magit-sequence-pick'))
      }
      b.push(...(await done(c, stop, ontoH)))
    }
    out.push({ t: 'rebase-sequence', h: [[`Rebasing ${name} onto ${onto}`, HEAD]], b: [...b, BLANK] })
  } else if (apply) {
    const b: Body = []
    const cur = Number(await fileLine(c, 'rebase-apply/next'))
    let i = Number(await fileLine(c, 'rebase-apply/last'))
    for (const p of [...apply].filter((f) => /^\d{4}$/.test(f)).sort().reverse()) {
      if (i < cur) break
      const text = (await c.io.file(`${c.gitDir}/rebase-apply/${p}`)) ?? ''
      const h = first(text).split(' ')[1]
      const ok = h ? await rev(c, h) : ''
      const [type, face] = i === cur ? ['stop', 'magit-sequence-stop'] : ['pick', 'magit-sequence-pick']
      if (ok) b.push(await commitRow(c, type, ok, face))
      else b.push({ t: 'file', v: `.git/rebase-apply/${p}`, h: [[type, face], ' ', [p, 'magit-hash'], ' ', /^Subject: (.*)$/m.exec(text)?.[1] ?? ''] })
      i--
    }
    b.push(...(await done(c, '', 'ORIG_HEAD')))
    out.push({ t: 'rebase-sequence', h: [['Applying patches', HEAD]], b: [...b, BLANK] })
  }
  const seq = top.has('sequencer') ? await fileLines(c, 'sequencer/todo') : []
  const pick = top.has('CHERRY_PICK_HEAD') || (!top.has('REVERT_HEAD') && /^(pick|p) /.test(seq[0] ?? ''))
  if (!merge && (pick || top.has('REVERT_HEAD') || /^revert /.test(seq[0] ?? ''))) {
    const b: Body = []
    // 第一条是正在做(或刚手动提交掉)的那个,不算「还没做的」。
    for (const l of seq.slice(1).reverse()) {
      const m = /^(pick|revert) ([^ ]+) (?:# )?(.*)$/.exec(l)
      if (m) b.push(row(m[1], m[2], 'magit-sequence-pick', m[2], m[3]))
    }
    b.push(...(await done(c, await fileLine(c, pick ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD'), await fileLine(c, 'sequencer/head'))))
    out.push({ t: 'sequence', h: [[pick ? 'Cherry Picking' : 'Reverting', HEAD]], b: [...b, BLANK] })
  }
  if (top.has('BISECT_LOG')) out.push(...(await bisect(c)))
  return out
}

async function bisect(c: Ctx): Promise<Section[]> {
  let out = await fileLines(c, 'BISECT_CMD_OUTPUT')
  if (!out.length)
    out = [
      'Bisecting: (no saved bisect output)',
      'It appears you have invoked `git bisect\' from a shell.',
      'There is nothing wrong with that, we just cannot display',
      'anything useful here.  Consult the shell output instead.'
    ]
  const bad = out.find((l) => /^[a-z0-9]{40,} is the first bad commit$/.test(l))
  if (bad) out = out.filter((l) => l !== bad)
  const h = bad ?? out.shift()!
  const res: Section[] = [
    { t: bad ? 'commit' : 'bisect-output', ...(bad ? { v: bad.split(' ')[0] } : {}), h: [[h, HEAD]], b: [...out.map((s): Line => ({ s: [s] })), BLANK] }
  ]
  const vis = await c.io.read([...GLOBAL_ARGS, 'bisect', 'visualize', 'git', 'log', '--format=%x01%h%x00%D%x00%s', '--decorate=full', '--graph'])
  const rest: Body = []
  let n = 0
  for (const l of lines(vis)) {
    const k = l.indexOf('\x01')
    if (k < 0) { rest.push({ s: [' '.repeat(c.abbrev + 1) + l] }); continue }
    n++
    const [hash, decor, msg] = l.slice(k + 1).split('\0')
    const refs = refLabels(c, decor ?? '')
    rest.push({ t: 'commit', v: hash, h: [[hash, 'magit-hash'], ' ', l.slice(0, k), ...refs, ...(refs.length ? [' '] : []), ...summary(msg ?? '')] })
  }
  if (n) res.push({ t: 'bisect-view', h: [['Bisect Rest', HEAD], [' (', 'magit-section-child-count'], String(n), [')', 'magit-section-child-count']], b: [...rest, BLANK] })
  const items: Section[] = []
  let cur: Section[] = []
  for (const l of lines(await c.io.read(['bisect', 'log']))) {
    const m = /^# ([^: \n]+:) \[([^\]\n]+)\] (.*)$/.exec(l)
    const fb = /^# first bad commit: \[([a-z0-9]{40,})\]/.exec(l)
    if (fb) items.push({ t: 'bisect-item', h: [`${fb[1]} is the first bad commit`] })
    else if (m) {
      const [t, face] = [m[1], /^bad/.test(m[1]) ? 'magit-bisect-bad' : /^skip/.test(m[1]) ? 'magit-bisect-skip' : 'magit-bisect-good']
      cur.push({ t: 'commit', v: m[2], h: [[m[2].slice(0, c.abbrev), 'magit-hash'], ' ', [t.replace(/:$/, ''), face], ' ', ...summary(m[3])] })
    } else if (l.startsWith('git bisect')) {
      items.push({ t: 'bisect-item', v: l, h: [[l, 'magit-section-secondary-heading']], b: [...cur, BLANK], hide: true })
      cur = []
    }
  }
  res.push({ t: 'bisect-log', h: [['Bisect Log', HEAD], [' (', 'magit-section-child-count'], String(items.length), [')', 'magit-section-child-count']], b: [...items, BLANK] })
  return res
}
