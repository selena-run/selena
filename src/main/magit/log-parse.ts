// git log / cherry / reflog / stash 列表 → 提交行。对应 magit-log.el 的 magit-log-wash-log。
import type { Line, Section, Span } from '../../shared/magit/buffer'
import { GLOBAL_ARGS, lines, type Ctx } from '../../shared/magit/ctx'
import { parseDiff } from './diff-parse'
import { reflogLabel, refLabels, summary } from './labels'

const SIG: Record<string, string> = {
  G: 'magit-signature-good', B: 'magit-signature-bad', U: 'magit-signature-untrusted', X: 'magit-signature-expired',
  Y: 'magit-signature-expired-key', R: 'magit-signature-revoked', E: 'magit-signature-error'
}
const GRAPH = /^[-_/|\\*o<>. ]*/

/** `-n256` / `-n 256` / `--max-count=…` 里的上限。 */
export function limitOf(args: string[]): number | null {
  for (const a of args) {
    const m = /^(?:-n ?|--max-count=)(\d+)$/.exec(a)
    if (m) return Number(m[1])
  }
  return null
}

/** ANSI 着色的图形 → span。 */
function ansi(s: string): Span[] {
  if (!s.includes('\x1b')) return s ? [[s, 'magit-log-graph']] : []
  const out: Span[] = []
  let face = 'magit-log-graph'
  let last = 0
  for (const m of s.matchAll(/\x1b\[([\d;]*)m/g)) {
    if (m.index > last) out.push([s.slice(last, m.index), face])
    const codes = (m[1] || '0').split(';').map(Number)
    const col = codes.find((x) => (x >= 30 && x <= 37) || (x >= 90 && x <= 97))
    face = col === undefined ? 'magit-log-graph' : `ansi-${col}${codes.includes(1) ? ' bold' : ''}`
    last = m.index + m[0].length
  }
  if (last < s.length) out.push([s.slice(last), face])
  return out
}
const bare = (s: string): string => s.replace(/\x1b\[[\d;]*m/g, '')

/** magit--insert-log 的参数改写(顺序选项、decorate=full、reverse 去图 …)。 */
export function logArgs(raw: string[]): { args: string[]; header: boolean; sign: boolean; graph: boolean; stat: boolean; color: boolean } {
  let args = [...raw]
  const limit = limitOf(args)
  if (args.some((a) => /^(--follow|-G|-S|-L)/.test(a))) args = args.filter((a) => a !== '--graph')
  let color = args.includes('--color')
  if (color && (!args.includes('--graph') || !limit || limit > 256)) color = false
  args = args.filter((a) => a !== '--color')
  const sign = args.includes('--show-signature') && !!limit && limit <= 256
  args = args.filter((a) => a !== '--show-signature')
  const header = args.includes('++header')
  args = args.filter((a) => a !== '++header')
  const order = args.find((a) => a.startsWith('++order='))
  if (order) args = [`--${order.slice(8)}-order`, ...args.filter((a) => a !== order)]
  if (args.includes('--decorate')) args = ['--decorate=full', ...args.filter((a) => a !== '--decorate')]
  if (args.includes('--reverse')) args = args.filter((a) => a !== '--graph')
  const stat = args.includes('--stat')
  if (stat) args.unshift('--numstat')
  if (color) args.unshift('--color=always')
  return { args, header, sign, graph: args.includes('--graph'), stat, color }
}

export interface LogReq {
  revs: string[]
  args: string[]
  files?: string[]
  /** 到了上限时补一行「按 = 看更多」。 */
  more?: boolean
}

export async function logSections(c: Ctx, q: LogReq): Promise<(Line | Section)[] | null> {
  const a = logArgs(q.args)
  const files = q.files ?? []
  const args = files.length === 1 ? a.args : a.args.filter((x) => x !== '--follow')
  const fmt =
    '--format=%x01' +
    (args.includes('--left-right') && !a.graph ? '%m ' : '') +
    `%h%x0c${args.includes('--decorate=full') ? '%D' : ''}%x0c${a.sign ? '%G?' : ''}%x0c%aN%x0c%at%x0c%s` +
    (a.header ? '%x02Author:     %aN <%aE>%nAuthorDate: %ad%nCommit:     %cN <%cE>%nCommitDate: %cd%x03' : '')
  const out = await c.io.read([...GLOBAL_ARGS, 'log', fmt, ...args, '--use-mailmap', '--no-prefix', ...q.revs, '--', ...files])
  if (out === null) return null
  return parseLog(c, out, { ...a, more: q.more, limit: limitOf(q.args) })
}

export function parseLog(
  c: Ctx,
  out: string,
  o: { graph?: boolean; stat?: boolean; more?: boolean; limit?: number | null }
): (Line | Section)[] {
  const ls = out.replace(/\n$/, '').split('\n')
  const res: (Line | Section)[] = []
  const align = !o.stat
  let n = 0
  let i = 0
  while (i < ls.length) {
    const l = ls[i]
    const k = l.indexOf('\x01')
    if (k < 0) { i++; continue }
    n++
    const graph = l.slice(0, k)
    let rest = l.slice(k + 1)
    let hdr: string[] | null = null
    i++
    const hb = rest.indexOf('\x02')
    if (hb >= 0) {
      hdr = [rest.slice(hb + 1)]
      rest = rest.slice(0, hb)
      while (i < ls.length && !hdr.at(-1)!.includes('\x03')) hdr.push(ls[i++])
      hdr = hdr.map((x) => x.replace(/\x03.*$/, ''))
    }
    const side = /^[<>^-] /.exec(rest)?.[0] ?? ''
    const [hash, decor, gpg, author, date, ...msg] = rest.slice(side.length).split('\f')
    const hs: Span = [hash, SIG[gpg?.[0]] ?? 'magit-hash']
    const refs = refLabels(c, decor ?? '')
    const h: Span[] = []
    if (align) h.push(hs, ' ')
    h.push(...(side ? [side as Span] : []), ...ansi(graph))
    if (!align) h.push(hs, ' ')
    if (refs.length) h.push(...refs, ' ')
    h.push(...summary(msg.join('\f')))
    const sec: Section = { t: 'commit', v: hash, h, m: { a: author ?? '', t: Number(date) || 0 } }
    const body: (Line | Section)[] = []
    const follow: string[] = []
    while (i < ls.length && !ls[i].includes('\x01')) follow.push(ls[i++])
    if (hdr) body.push(...hdr.map((x): Line => ({ s: [bare(x)] })), { s: [] })
    const plain = follow.map(bare)
    const isDiff = plain.some((x) => /^(---|diff |[-0-9]+\t)/.test(x))
    if (isDiff) {
      if (plain[0] === '---' || plain[0] === '') follow.shift()
      body.push(...parseDiff(follow.map(bare).join('\n'), { stat: o.stat }))
    } else if (o.graph && follow.length) {
      const padS = align ? ' '.repeat(c.abbrev + 1) : ''
      for (const f of follow) body.push({ s: [padS, ...ansi(f)] })
      const g = GRAPH.exec(plain.at(-1) ?? '')?.[0] ?? ''
      // 图里还有竖线没收完时补一行,免得和下一条贴死(只在正好读到头时出现)。
      if (!/[/\\.]/.test(g) && !hdr) body.push({ s: [padS + g] })
      sec.nf = !hdr
    }
    if (body.length) sec.b = body
    res.push(sec)
  }
  if (o.more && o.limit && n === o.limit) res.push({ t: 'longer', h: ['Type + to show more history'] })
  return res
}

/** `git cherry -v` 的行。真 magit 把它倒过来(新的在上)。 */
export function parseCherry(out: string, indent = 0): Section[] {
  return lines(out)
    .reverse()
    .flatMap((l) => {
      const m = /^([-+]) ([0-9a-f]+) ?(.*)$/.exec(l)
      if (!m) return []
      const s: Section = {
        t: 'commit',
        v: m[2],
        h: [
          ...(indent ? [' '.repeat(indent) as Span] : []),
          [m[1], m[1] === '-' ? 'magit-cherry-equivalent' : 'magit-cherry-unmatched'],
          ' ',
          [m[2], 'magit-hash'],
          ' ',
          ...summary(m[3])
        ]
      }
      return [s]
    })
}

/** 给一串提交补上作者与时间(cherry / refs 的 margin 用)。 */
export async function fillMargins(c: Ctx, secs: Section[], who: 'a' | 'c' = 'a'): Promise<void> {
  const revs = secs.map((s) => s.v!).filter(Boolean)
  if (!revs.length) return
  const out = await c.io.read(['log', '--no-walk=unsorted', `--format=%h%x00%${who}N%x00%ct`, '--stdin'], { stdin: revs.join('\n') + '\n' })
  const ls = lines(out)
  if (ls.length !== revs.length) return
  secs.forEach((s, i) => {
    const [, a, t] = ls[i].split('\0')
    s.m = { a, t: Number(t) }
  })
}

export function parseReflog(out: string, more?: number | null): Section[] {
  const res: Section[] = []
  lines(out).forEach((l) => {
    const [hash, author, gd, ...g] = l.split('\0')
    const dm = /@\{(\d+)/.exec(gd ?? '')
    if (!dm) return
    const gs = g.join('\0')
    const m = /^(merge |autosave |restart |rewritten |[^:\n]+: )?(.*)$/.exec(gs)
    const sub = m?.[1]
    const label = sub ? reflogLabel(sub.includes(':') ? sub.slice(0, -2) : sub.slice(0, -1)) : []
    res.push({
      t: 'commit',
      v: hash,
      h: [[hash, 'magit-hash'], ' ', `${String(res.length).padEnd(2)} `, ...label, ...summary(m?.[2] ?? gs)],
      m: { a: author, t: Number(dm[1]) }
    })
  })
  if (more && res.length === more) res.push({ t: 'longer', h: ['Type + to show more history'] })
  return res
}

export function parseStashes(out: string): Section[] {
  return lines(out).flatMap((l) => {
    const [ref, author, date, ...msg] = l.split('\0')
    if (!ref) return []
    return [{ t: 'stash', v: ref, h: [[ref, 'magit-hash'], ' ', ...summary(msg.join('\0'))] as Span[], m: { a: author, t: Number(date) } }]
  })
}
