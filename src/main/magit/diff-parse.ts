// git diff / show 的输出 → 段落树。对应 magit-diff.el 里那一串 wash 函数。
import type { Line, Section, Span } from '../../shared/magit/buffer'

const HEADLINE = /^(@@|diff|Submodule|\* Unmerged path|merged|changed in both|added in|removed in)/

/** git 给特殊文件名加的引号与转义。 */
export function unquote(p: string): string {
  if (!(p.startsWith('"') && p.endsWith('"') && p.length > 1)) return p
  const bytes: number[] = []
  const src = Buffer.from(p.slice(1, -1), 'utf8')
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== 92) { bytes.push(src[i]); continue }
    const oct = /^[0-7]{3}/.exec(src.toString('latin1', i + 1, i + 4))
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3 }
    else bytes.push(esc[String.fromCharCode(src[++i])] ?? src[i])
  }
  return Buffer.from(bytes).toString('utf8')
}

const FILE = 'magit-diff-file-heading'
const pad = (s: string, n: number): string => s.padEnd(n)

export interface DiffOpts {
  /** 状态页:文件默认折起。 */
  status?: boolean
  /** 提交页:合并提交的 combined diff 叫 resolved 而不是 unmerged。 */
  revision?: boolean
  /** 已暂存那段才列 `* Unmerged path`。 */
  cached?: boolean
  stat?: boolean
  /** 冲突文件的两位状态码(`UU` …)。 */
  unmerged?: Map<string, string>
}

const UNMERGED: Record<string, string> = {
  DD: ' (both deleted)', DU: ' (deleted by us)', UD: ' (deleted by them)',
  AA: ' (both added)', AU: ' (added by us)', UA: ' (added by them)'
}

/** `diff --git a a` 里的文件名(没有前缀,两半相同)。 */
function sameHalf(rest: string): string | null {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") \1$/.exec(rest)
    return m ? m[1] : null
  }
  const n = (rest.length - 1) / 2
  return Number.isInteger(n) && rest[n] === ' ' && rest.slice(0, n) === rest.slice(n + 1) ? rest.slice(0, n) : null
}

/** 解析 `--numstat --stat` 那一截。`i` 指在第一行;回新位置。 */
export function parseStat(ls: string[], i: number, out: (Line | Section)[]): number {
  let j = i
  const paths: string[] = []
  const stats: Section[] = []
  while (j < ls.length) {
    const l = ls[j]
    const num = /^[-0-9]+\t[-0-9]+\t(.+)$/.exec(l)
    const st = /^ ?(.*)( +\| +)([0-9]+|Bin(?: +[0-9]+ -> [0-9]+ bytes)?$)(?: (\+*)(-*))?(.*)$/.exec(l)
    const sum = /^ ?([0-9]+ files? change.*)$/.exec(l)
    if (num) {
      let f = num[1]
      f = f.replace(/\{.* => (.*)\}/, '$1').replace(/^.* => /, '').replace('//', '/')
      paths.push(unquote(f))
    } else if (sum) {
      stats.forEach((s, k) => (s.v = paths[k] ?? s.v))
      out.push({ t: 'diffstat', h: [[sum[1], FILE]], b: [...stats, { s: [] }] })
      j++
      if (ls[j] === '') j++
      return j
    } else if (st) {
      const trail = / +$/.exec(st[1])?.[0] ?? ''
      const name = st[1].slice(0, st[1].length - trail.length)
      const s: Span[] = [[name, 'magit-filename'], `${trail}${st[2]}${st[3]} `]
      if (st[4]) s.push([st[4], 'magit-diffstat-added'])
      if (st[5]) s.push([st[5], 'magit-diffstat-removed'])
      stats.push({ t: 'file', v: name, h: s })
    } else if (l !== '') return i
    j++
  }
  return i
}

/** 从 `ls[i]` 起把 diff 排成文件段。 */
export function parseDiff(text: string, o: DiffOpts = {}): (Line | Section)[] {
  const ls = text.replace(/\n$/, '').split('\n')
  const out: (Line | Section)[] = []
  let i = 0
  if (o.stat) {
    while (i < ls.length && ls[i] === '') i++
    i = parseStat(ls, i, out)
  }
  const files: Section[] = []
  while (i < ls.length && !HEADLINE.test(ls[i])) i++
  while (i < ls.length) {
    const l = ls[i]
    const um = /^\* Unmerged path (.*)$/.exec(l)
    if (um) {
      i++
      if (o.status && !o.cached) continue
      const f = unquote(um[1])
      files.push({ t: 'file', v: f, h: [[`unmerged   ${f}${UNMERGED[o.unmerged?.get(f) ?? ''] ?? ''}`, FILE]] })
      continue
    }
    if (l.startsWith('Submodule ')) { i = parseSubmodule(ls, i, files); continue }
    const cf = /^(merged|changed in both|(?:added|removed) in (?:both|local|remote))$/.exec(l)
    if (cf) {
      const long = cf[1]
      i++
      let file = '', orig = '', base = ''
      for (; i < ls.length; i++) {
        const m = /^ {2}([^ ]+) +\d{6} [a-z0-9]{40,} (.+)$/.exec(ls[i])
        if (!m) break
        if (m[1] === 'our') orig = m[2]
        else if (m[1] === 'base') base = m[2]
        else file = m[2]
      }
      const st = long === 'merged' ? 'merged' : long.startsWith('added') ? 'new file' : long.startsWith('changed') ? 'changed' : 'removed'
      const f: Section = { t: 'file', v: unquote(file || base), h: [[pad(st, 11) + unquote(file || base), FILE], ...(long === 'merged' ? [] : [` (${long})`])], b: [], hide: long.startsWith('removed') }
      void orig
      i = parseHunks(ls, i, f)
      files.push(f)
      continue
    }
    const dm = /^diff --(?:(git) (.*)|(?:cc|combined) (.*))$/.exec(l)
    if (!dm) { i++; continue }
    let status = dm[1] ? 'modified' : o.revision ? 'resolved' : 'unmerged'
    let file = dm[1] ? sameHalf(dm[2]) ?? '' : dm[3]
    let orig = ''
    let bin = false
    const header = [l]
    const extra: Section[] = []
    i++
    for (; i < ls.length && !HEADLINE.test(ls[i]); i++) {
      const h = ls[i]
      let m: RegExpExecArray | null
      if (h.startsWith('old mode ') && ls[i + 1]?.startsWith('new mode ')) {
        extra.push({ t: 'hunk', v: '(chmod)', h: [h], b: [{ s: [ls[i + 1]] }], nf: true })
        i++
        continue
      }
      if ((m = /^rename from (.+)$/.exec(h))) {
        orig = m[1]
        file = /^rename to (.+)$/.exec(ls[i + 1] ?? '')?.[1] ?? file
        status = 'renamed'
        extra.push({ t: 'hunk', v: '(rename)', h: [h], b: [{ s: [ls[i + 1]] }], nf: true })
        i++
        continue
      }
      if ((m = /^copy from (.+)$/.exec(h))) {
        orig = m[1]
        file = /^copy to (.+)$/.exec(ls[i + 1] ?? '')?.[1] ?? file
        status = 'new file'
        header.push(h, ls[i + 1])
        i++
        continue
      }
      if (h.startsWith('deleted file ')) status = 'deleted'
      else if (h.startsWith('new file ')) status = 'new file'
      else if ((m = /^--- (.+?)\t?$/.exec(h))) { if (m[1] !== '/dev/null') orig = m[1] }
      else if ((m = /^\+\+\+ (.+?)\t?$/.exec(h))) { if (m[1] !== '/dev/null') file = m[1] }
      else if (/^Binary files /.test(h)) bin = true
      else if (h.startsWith('GIT binary patch')) { bin = true; while (i + 1 < ls.length && !HEADLINE.test(ls[i + 1])) header.push(ls[++i]) }
      else if (!/^(similarity|dissimilarity|index|mode) /.test(h)) break
      header.push(h)
    }
    orig = unquote(orig)
    file = unquote(file || orig)
    const src = orig && orig !== file ? orig : ''
    const f: Section = {
      t: 'file',
      v: file,
      h: [[pad(status, 11) + (src ? `${src} -> ${file}` : file), FILE], ...(bin ? [' (binary)'] : [])],
      b: extra,
      hide: status === 'deleted' || !!o.status,
      hdr: header.join('\n') + '\n',
      ...(src ? { src } : {}),
      ...(bin ? { bin } : {})
    }
    i = parseHunks(ls, i, f)
    files.push(f)
  }
  if (files.length) out.push(...files, { s: [] })
  return out
}

function parseHunks(ls: string[], start: number, f: Section): number {
  let i = start
  for (;;) {
    const m = /^(@{2,}) (.+?) @{2,}(?: (.*))?$/.exec(ls[i] ?? '')
    if (!m) return i
    const ranges = m[2].split(' ')
    const raw: string[] = []
    i++
    while (i < ls.length && /^[-+ \\]/.test(ls[i])) raw.push(ls[i++])
    const at = /^\+(\d+)/.exec(ranges.at(-1) ?? '')
    f.b!.push({
      t: 'hunk',
      v: `${ranges.join(' ')} ${m[3] ?? ''}`,
      h: [[ls[i - raw.length - 1], 'magit-diff-hunk-heading']],
      raw,
      at: at ? Number(at[1]) : 0,
      ...(m[1].length > 2 ? { cmb: true } : {})
    })
  }
}

function parseSubmodule(ls: string[], start: number, files: Section[]): number {
  let i = start
  const name = /^Submodule ([^ ]+)/.exec(ls[i])![1]
  let untracked = false, modified = false
  if (ls[i] === `Submodule ${name} contains untracked content`) { untracked = true; i++ }
  if (ls[i] === `Submodule ${name} contains modified content`) { modified = true; i++ }
  const head = (st: string): Span => [pad(st, 11) + name, FILE]
  const dirt = [modified && 'modified', untracked && 'untracked'].filter(Boolean).join(' and ')
  const same = (l?: string): boolean => !!l && l.startsWith(`Submodule ${name} `)
  const a = same(ls[i]) ? /^Submodule [^ ]+ ([^ :]+)( \(rewind\))?:$/.exec(ls[i]) : null
  const b = same(ls[i]) ? /^Submodule [^ ]+ ([^ ]+) \(([^)]+)\)$/.exec(ls[i]) : null
  if (a) {
    i++
    const body: Section[] = []
    for (let m; (m = /^ {2}([<>]) (.*)$/.exec(ls[i] ?? '')); i++)
      body.push({ t: 'module-commit', h: [[m[1], m[1] === '<' ? 'magit-cherry-equivalent' : 'magit-cherry-unmatched'], ` ${m[2]}`] })
    const kind = a[2] ? 'rewind' : a[1].includes('...') ? 'non-ff' : 'new commits'
    files.push({ t: 'module', v: name, h: [head('modified'), ` (${kind}${dirt ? `, ${dirt} content` : ''})`], b: body, hide: true })
  } else if (b) {
    i++
    files.push({ t: 'module', v: name, h: [head('submodule'), ` (${b[2]})`] })
  } else {
    if (i === start) i++
    files.push({ t: 'module', v: name, h: [head('modified'), ` (${dirt} content)`] })
  }
  return i
}
