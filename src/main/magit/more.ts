// 不是 diff / log 的那几屏:某一版的文件、blame、命令记录、子模块表、仓库表。
import type { BufferReq, BufferRes, Section, Span } from '../../shared/magit/buffer'
import { GLOBAL_ARGS, loadCtx, pushTargetOf, upstreamOf, type Ctx, type GitIo } from '../../shared/magit/ctx'

/** magit-main-branch-names。 */
const MAIN_BRANCHES = ['main', 'master', 'trunk', 'development']

export interface RenderDeps {
  procs?: () => { id: number; dir: string; argv: string[]; code: number | null; out: string }[]
  repos?: () => { name: string; dir: string; io: GitIo }[]
}

const splitLines = (s: string): string[] => { const l = s.split('\n'); if (l.at(-1) === '') l.pop(); return l }
/** Emacs 的 shell-quote-argument。 */
export const shq = (s: string): string => (s === '' ? "''" : s.replace(/[^-0-9a-zA-Z_./:=@\n]/g, '\\$&').replace(/\n/g, "'\n'"))

/** 某一版的文件内容;`{worktree}` 工作区、`{index}` 暂存区。 */
async function content(io: GitIo, rev: string, file: string): Promise<string | null> {
  if (rev === '{worktree}') return io.file(`${io.root}/${file}`)
  return io.read(['show', `${rev === '{index}' ? '' : rev}:${file}`])
}

export async function blob(io: GitIo, q: BufferReq): Promise<BufferRes> {
  const rev = q.revs?.[0] ?? '{worktree}', file = q.files?.[0] ?? ''
  const text = await content(io, rev, file)
  if (text === null) return { ok: false, error: `${file} does not exist in ${rev}` }
  if (text.includes('\0')) return { ok: false, error: `${file} is a binary file` }
  return { ok: true, header: rev === '{worktree}' ? file : `${file}.~${rev}~`, section: { t: 'blobbuf', v: file, h: [], raw: splitLines(text) } }
}

interface Chunk { rev: string; line: number; at: number; n: number; file: string; prev?: [string, string] }
export function parseBlame(out: string): { chunks: Chunk[]; info: Map<string, Record<string, string>> } {
  const chunks: Chunk[] = [], info = new Map<string, Record<string, string>>()
  let c: Chunk | null = null
  for (const l of out.split('\n')) {
    if (!c) {
      const m = /^([0-9a-f]{40,}) (\d+) (\d+) (\d+)$/.exec(l)
      if (m) { c = { rev: m[1], line: +m[2], at: +m[3], n: +m[4], file: '' }; if (!info.has(m[1])) info.set(m[1], {}) }
      continue
    }
    const i = l.indexOf(' '), k = l.slice(0, i), v = l.slice(i + 1)
    if (k === 'filename') { c.file = v; chunks.push(c); c = null } else if (k === 'previous') c.prev = [v.slice(0, v.indexOf(' ')), v.slice(v.indexOf(' ') + 1)]
    else if (i > 0) info.get(c.rev)![k] = v
  }
  chunks.sort((a, b) => a.at - b.at)
  const out2: Chunk[] = []
  for (const x of chunks) {
    const p = out2.at(-1)
    if (p && p.rev === x.rev && p.at + p.n === x.at) p.n += x.n
    else out2.push(x)
  }
  return { chunks: out2, info }
}

const two = (n: number): string => String(n).padStart(2, '0')
const stamp = (sec: string): string => { const d = new Date(+sec * 1000); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}` }

export async function blame(io: GitIo, q: BufferReq): Promise<BufferRes> {
  const rev = q.revs?.[0] ?? '{worktree}', file = q.files?.[0] ?? '', type = q.typearg ?? 'addition'
  const real = rev.startsWith('{') ? [] : [rev]
  const rm = type === 'removal'
  const [text, out] = await Promise.all([
    content(io, rev, file),
    io.read([...GLOBAL_ARGS, 'blame', '--incremental', ...(rm || type === 'final' ? ['--reverse'] : []), ...(q.args ?? []), ...real, '--', file])
  ])
  if (text === null) return { ok: false, error: `${file} does not exist in ${rev}` }
  const lines = splitLines(text), { chunks, info } = parseBlame(out ?? '')
  if (out === null && lines.length) return { ok: false, error: `Cannot blame ${file}` }
  if (rm) {
    // 反向时要看的是「哪个提交把它删了」,也就是 previous 那一版;它的作者信息得另问。
    for (const c of chunks) if (c.prev) { const o: [string, string] = [c.rev, c.file]; [c.rev, c.file] = c.prev; c.prev = o }
    await Promise.all([...new Set(chunks.map((c) => c.rev))].filter((r) => !info.get(r)?.summary || !info.get(r)?.author).map(async (r) => {
      const [summary = '', author = '', t = ''] = ((await io.read(['log', '-1', '--no-walk', '--format=%s%x0b%an%x0b%ct', r, '--'])) ?? '').trimEnd().split('\v')
      info.set(r, { summary, author, 'committer-time': t })
    }))
  }
  const b = chunks.map((c): Section => {
    const i = info.get(c.rev) ?? {}, F = (f: string): string => `${f} magit-blame-heading`
    const h: Span[] = /^0{40,}$/.test(c.rev)
      ? [['Not Yet Committed', 'magit-blame-heading']]
      : [[(i.author ?? '').padEnd(20), F('magit-blame-name')], [' ', 'magit-blame-heading'], [i['committer-time'] ? stamp(i['committer-time']) : '', F('magit-blame-date')], [' ', 'magit-blame-heading'], [i.summary ?? '', F('magit-blame-summary')]]
    return { t: 'chunk', v: c.rev, h, raw: lines.slice(c.at - 1, c.at - 1 + c.n), bl: { file: c.file, line: c.line, at: c.at, n: c.n, ...(c.prev ? { prev: c.prev } : {}) } }
  })
  return { ok: true, header: real.length ? `${file}.~${rev}~` : file, section: { t: 'blamebuf', v: file, h: [], b } }
}

export function process(io: GitIo, d: RenderDeps): BufferRes {
  const list = d.procs?.() ?? []
  return {
    ok: true,
    section: {
      t: 'processbuf', h: [],
      b: list.map((p): Section => {
        const rel = p.dir === io.root ? '' : p.dir.startsWith(`${io.root}/`) ? p.dir.slice(io.root.length + 1) : p.dir
        const code: Span = p.code === null ? 'run ' : [`${String(p.code).padStart(3)} `, p.code === 0 ? 'magit-process-ok' : 'magit-process-ng']
        // 只收 CR 前最后那一截:进度条是靠回车原地刷新的。
        // 自己取消编辑时,git 跟着抱怨的那两句不留(magit-process-remove-bogus-errors)。
        const out = /^Canceled by user$/m.test(p.out) ? p.out.replace(/^(error: There was a problem with the editor|Please supply the message using either -m or -F option).*\n?/gm, '') : p.out
        const body = splitLines(out).map((l) => l.replace(/\r$/, '').replace(/^.*\r/, ''))
        return {
          t: 'process', v: String(p.id), ...(p.code === 0 ? { hide: true } : {}),
          h: [code, ...(rel ? [`${rel} `] : []), [`git … ${p.argv.map(shq).join(' ')}`, 'magit-section-heading']],
          b: body.length ? [...body.map((l) => ({ s: l ? [l] : [] })), { s: [] }] : []
        }
      })
    }
  }
}

// ── 两张表(tabulated-list)────────────────────────────────────────────────────

type Col = [title: string, width: number, get: (c: Ctx, name: string) => Promise<Span | null> | Span | null, right?: true]
const plain = (s: Span | null): string => (s === null ? '' : typeof s === 'string' ? s : s[0])
function cell(s: Span | null, w: number, right?: boolean): Span[] {
  const t = plain(s), cut = t.length > w ? `${t.slice(0, w - 1)}…` : t, pad = ' '.repeat(w - cut.length)
  const v: Span = s !== null && typeof s !== 'string' ? [cut, s[1]] : cut
  return right ? [pad, v] : [v, pad]
}
const count = (n: number, normal = 0): Span => [String(n), n > normal ? 'bold' : 'shadow']
const diffCount = async (c: Ctx, to: string | null, which: 0 | 1): Promise<Span | null> => {
  if (!to) return null
  const o = (await c.io.read(['rev-list', '--count', '--left-right', `HEAD...${to}`, '--']))?.trim()
  return o ? count(Number(o.split('\t')[which])) : null
}
async function version(c: Ctx): Promise<Span | null> {
  const v = (await c.io.read(['describe', '--tags', '--dirty']))?.trim() || (await c.io.read(['log', '-1', '--no-walk', '--format=%cd-g%h', '--date=format:%Y%m%d.%H%M', 'HEAD', '--']))?.trim()
  return v ? (/^\d/.test(v) ? ` ${v}` : v) : null
}
const up = (c: Ctx): string | null => upstreamOf(c)
const push = (c: Ctx): string | null => pushTargetOf(c)
const BPU: Col = ['B<U', 3, (c) => diffCount(c, up(c), 1), true], BUU: Col = ['B>U', 3, (c) => diffCount(c, up(c), 0), true]
const n = async (c: Ctx, a: string[]): Promise<number> => splitLines((await c.io.read(a)) ?? '').length
const MODULE_COLS: Col[] = [
  ['Path', 25, (_c, p) => p], ['Version', 25, version],
  ['Branch', 20, (c) => (c.branch && MAIN_BRANCHES.includes(c.branch) ? [c.branch, 'shadow'] : c.branch)],
  ['B<P', 3, (c) => diffCount(c, push(c), 1), true], BPU, ['B>P', 3, (c) => diffCount(c, push(c), 0), true], BUU,
  ['S', 3, async (c) => count(await n(c, ['stash', 'list'])), true], ['B', 3, async (c) => count(await n(c, ['for-each-ref', '--format=%(refname)', 'refs/heads']), 1), true]
]
const REPO_COLS: Col[] = [['Name', 25, (_c, p) => p], ['Version', 25, version], BPU, BUU, ['Path', 99, (c) => c.io.root]]

async function table(cols: Col[], rows: { name: string; v: string; io: GitIo }[], t: string): Promise<BufferRes> {
  const b: Section[] = []
  // 一个仓库要问七八条 git,一次放三个,别把机器压住。
  for (let i = 0; i < rows.length; i += 3) b.push(...(await Promise.all(rows.slice(i, i + 3).map(async (r): Promise<Section> => {
    const c = await loadCtx(r.io)
    const cells = await Promise.all(cols.map((k) => k[2](c, r.name)))
    return { t, v: r.v, h: cells.flatMap((s, j) => [...(j ? [' '] : []), ...cell(s, cols[j][1], cols[j][3])]) }
  }))))
  return { ok: true, header: cols.map(([title, w, , right]) => (right ? title.padStart(w) : title.padEnd(w))).join(' '), section: { t: `${t}list`, h: [], b } }
}

export async function submodules(io: GitIo): Promise<BufferRes> {
  const mods = ((await io.read(['ls-files', '-z', '--stage'])) ?? '').split('\0').filter((l) => l.startsWith('160000 ')).map((l) => l.slice(l.indexOf('\t') + 1))
  const rows: { name: string; v: string; io: GitIo }[] = []
  for (const m of mods) {
    const root = `${io.root}/${m}`
    // 没填充的目录是空的;在里面跑 git 会问到外层仓库去。
    if ((await io.list(root)).includes('.git')) rows.push({ name: m, v: m, io: { ...io, root, read: (a, o) => io.read(['-C', root, ...a], o) } })
  }
  return table(MODULE_COLS, rows, 'module')
}
export const repos = (d: RenderDeps): Promise<BufferRes> => table(REPO_COLS, (d.repos?.() ?? []).map((r) => ({ name: r.name, v: r.dir, io: r.io })), 'repo')
