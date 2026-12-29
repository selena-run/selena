// 命令重放:用真 magit 那次录音里同样的答法喂我们的命令,记下问了什么、要发哪条 git。
// 录音在 oracle/trace.json(scripts/magit-oracle/trace.el 导出),答法必须和那边的桩一致。
import { flatten, isSection, type BufferReq, type Section, type Span } from '../../shared/magit/buffer'
import { loadCtx } from '../../shared/magit/ctx'
import { COMMANDS, opensMenu } from '../../shared/magit/commands'
import { GitFailed, Quit, UserError, type Cx, type GitOut, type ReadOpts, type RunOpts } from '../../shared/magit/cx'
import { renderBuffer } from './render'
import { testIo } from './testutil'

export type Ev = (string | null)[]
export interface Run { reads: string[][]; end: string; ev: Ev[]; argv: { argv: string[]; o: RunOpts }[] }
export interface Spot { buf: BufferReq; at: Section[]; span: Span | null; region?: Section[] }

/** 按类型和文字找一段,给出根到它的路径。 */
export function find(root: Section, ok: (s: Section, path: Section[]) => boolean, path: Section[] = [root]): Section[] | null {
  for (const s of (root.b ?? []).filter(isSection)) {
    const p = [...path, s]
    if (ok(s, p)) return p
    const d = find(s, ok, p)
    if (d) return d
  }
  return null
}

export async function spots(repo: string, dir: string): Promise<Record<string, Spot>> {
  const io = testIo(repo, dir)
  const draw = async (q: BufferReq): Promise<Section> => {
    const r = await renderBuffer(io, q)
    if (!r.section) throw new Error(r.error)
    return r.section
  }
  const sq: BufferReq = { mode: 'status' }, lq: BufferReq = { mode: 'log', revs: ['HEAD'], args: ['--graph', '--decorate', '-n256'] }
  const st = await draw(sq), lg = await draw(lq)
  const at = (r: Section, f: Parameters<typeof find>[1]): Section[] => find(r, f) ?? (() => { throw new Error('no such section') })()
  return {
    status: { buf: sq, at: at(st, (s) => s.t === 'branch'), span: null },
    commit: { buf: lq, at: at(lg, (s) => s.t === 'commit' && flatten(s).includes('Topic work')), span: null },
    file: { buf: sq, at: at(st, (s, p) => s.t === 'file' && s.v === 'b.js' && p.some((x) => x.t === 'unstaged')), span: null },
    stash: { buf: sq, at: at(st, (s) => s.t === 'stash'), span: null }
  }
}

class Stop extends Error {}

export async function run(cmd: string, spot: Spot, repo: string, dir: string, o: { answers?: Partial<Cx>; go?: boolean; other?: BufferReq[] } = {}): Promise<Run> {
  const raw = testIo(repo, dir), reads: string[][] = []
  const io = { ...raw, read: (a: string[], ro?: Parameters<typeof raw.read>[1]) => { reads.push(a); return raw.read(a, ro) } }
  const ev: Ev[] = [], argv: Run['argv'] = []
  const stop = (why: string): never => { throw new Stop(why) }
  const make = async (name: string, menu: string | null): Promise<Cx> => {
    const c = await loadCtx(io)
    return {
      cmd: name, arg: null, menu, buf: spot.buf, at: spot.at, span: spot.span, raw: null, col: 0, region: spot.region ?? null, lines: null,
      c, io, fresh: () => loadCtx(io), args: () => [], files: () => [],
      async read(p: string, choices: string[], r: ReadOpts = {}) {
        if (r.multi) { ev.push(['complete-multi', p]); return choices[0] ?? 'NAME' }
        ev.push(['complete', p, r.def ?? null, choices.join(' ')])
        return r.def ?? (r.init || null) ?? choices[0] ?? 'NAME'
      },
      async text(p: string, r: ReadOpts = {}) { ev.push(['string', p]); return r.init || r.def || 'NAME' },
      async num(p: string, d?: number) { ev.push(['number', p]); return d ?? 1 },
      async path(p: string, r = {}) { ev.push([r.dir ? 'dir' : 'file', p]); return r.dir ? '/tmp/DIR' : '/tmp/FILE' },
      async yn(p: string) { ev.push(['yn', p]); return true },
      async char(p: string, keys: string) { ev.push(['char', p]); return keys[0] },
      async git(a: string[], ro: RunOpts = {}): Promise<GitOut> {
        argv.push({ argv: a, o: ro })
        ev.push(['git', ...a])
        return { ok: true, code: 0, out: a[0] === 'commit-tree' || a[0] === 'write-tree' ? '0'.repeat(40) : '', err: '' }
      },
      async fs(op) { ev.push(['fs', op.op]); return { ok: op.op !== 'exists' } },
      open(q: BufferReq) { ev.push(['view', q.mode, (q.revs ?? []).join(' '), q.typearg ?? '', (q.files ?? []).join(' ')]); stop('view') },
      set() { ev.push(['set']) },
      visit(f: string, rev: string, line?: number) { ev.push(['visit', f, rev, String(line ?? '')]); stop('visit') },
      compare(a, b) { ev.push(['compare', a.file, a.rev, b.file, b.rev]); stop('compare') },
      show(t: string) { ev.push(['show', t]) },
      status(d: string) { ev.push(['view', 'status', d]); stop('view') },
      msg() { /* 只是说一声 */ },
      copy(s: string) { ev.push(['kill-new', s]) },
      browse(u: string) { ev.push(['browse', u]) },
      async pick() { ev.push(['view', 'log-select']); return stop('view') },
      jump(t: string, v?: string) { ev.push(['jump', t, v ?? '']); return false },
      async call(n: string) {
        if (opensMenu(n, null, null)) { ev.push(['menu', n]); return }
        await COMMANDS[n](await make(n, null))
      },
      ui(n: string, v?: string) { ev.push(['ui', n, v ?? '']) },
      other: (m) => o.other?.find((b) => b.mode === m) ?? null,
      ...o.answers
    }
  }
  try {
    await COMMANDS[cmd](await make(cmd, null))
    return { end: 'returned', ev, argv, reads }
  } catch (e) {
    if (e instanceof Stop) return { end: e.message, ev, argv, reads }
    if (e instanceof UserError) return { end: `error: ${e.message}`, ev, argv, reads }
    if (e instanceof Quit) return { end: 'quit', ev, argv, reads }
    if (e instanceof GitFailed) return { end: `git failed: ${e.message}`, ev, argv, reads }
    throw e
  }
}
