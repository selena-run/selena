// **helm-ag 的批量编辑**(原版 `C-c C-e` = helm-ag-edit)的纯逻辑:取行、守行数、写回。
//
// 界面在 editor/ag-edit-pane.tsx(一块 Monaco,每行 = 一条命中)。这里不碰 DOM 也不碰
// window.api,磁盘由调用方以 {@link AgEditFs} 递进来 —— 「写错了哪个文件的哪一行」是这个功能
// 唯一真正要命的错,它必须能被单测直接开一遍。
//
// 写回的三条规矩:
//  ① **写之前重读一遍**,而且那一行必须仍是进来时那样;对不上就不写、点名。文件在这期间被
//     别人(多半是她)改过时行号会整体错位,照旧行号写就是把字写到别的行上。
//  ② 只动改过的行。别的行(连同 CRLF、BOM、文件末尾有没有换行)一个字节都不变。
//  ③ 没写成的留在面板里,不当成写过了丢掉。

import type { FsReadResult, FsWriteResult, SearchHit } from '../../shared/fs'

export interface AgEditFs {
  read: (path: string) => Promise<FsReadResult | null>
  write: (path: string, content: string, expectMtime: number) => Promise<FsWriteResult>
}

/** 一条能改的命中。 */
export interface AgRow {
  path: string
  /** 1 起。 */
  line: number
  /** 磁盘上那一整行(按 `\n` 切,CRLF 的 `\r` 和首行的 BOM 都还在)—— 写回时拿它核对。 */
  raw: string
  /** 画在编辑器里的那一段(去掉了 `\r` 和 BOM)。 */
  text: string
}

export interface AgSkip {
  path: string
  line: number
  why: string
}

/** 一次批量编辑:进面板时现读出来的那一份。 */
export interface AgEditSession {
  id: number
  projectId: string
  rows: AgRow[]
  /** 编辑器里一开始是什么。通常就是各行原文;写回只成了一部分时是没写成那几行**改过的**样子。 */
  texts: string[]
  /** 有几条命中没能放进来,以及为什么。 */
  skipped: AgSkip[]
  /** 搜索被截断过(命中太多)—— 这里不是全部命中。 */
  capped: boolean
}

const BOM = '\ufeff'

/** 一行原文 = 不给改的头(BOM)+ 正文 + 不给改的尾(CRLF 的 `\r`)。 */
function peel(raw: string): { head: string; text: string; tail: string } {
  const head = raw.startsWith(BOM) ? BOM : ''
  const tail = raw.endsWith('\r') ? '\r' : ''
  return { head, text: raw.slice(head.length, raw.length - tail.length), tail }
}

/** 这份文件能不能改 —— 不能时给一句理由。 */
function fileTrouble(r: FsReadResult | null): string | null {
  if (!r) return '读不出来'
  if (r.binary) return '是二进制文件'
  if (r.truncated) return '太大了'
  // 读进来是按 UTF-8 解的,解不开的字节都变成了 �;原样写回去就把那些字节毁了。
  if (r.content.includes('\ufffd')) return '不是 UTF-8 编码(或本来就含有 �),写回去会改坏别的字'
  return null
}

const READ_AT_ONCE = 16

/** 同时最多读 {@link READ_AT_ONCE} 个。 */
async function readAll(paths: readonly string[], fs: AgEditFs): Promise<Map<string, FsReadResult | null>> {
  const out = new Map<string, FsReadResult | null>()
  for (let i = 0; i < paths.length; i += READ_AT_ONCE) {
    const batch = paths.slice(i, i + READ_AT_ONCE)
    const got = await Promise.all(batch.map((p) => fs.read(p).catch(() => null)))
    batch.forEach((p, n) => out.set(p, got[n]))
  }
  return out
}

/**
 * 命中 → 能改的行。`SearchHit.preview` 掐过头尾空白、还截到 200 字,不能拿来写回,所以这里
 * 按文件现读整行。
 */
export async function loadAgRows(
  hits: readonly SearchHit[],
  fs: AgEditFs
): Promise<{ rows: AgRow[]; skipped: AgSkip[] }> {
  const files = await readAll([...new Set(hits.map((h) => h.path))], fs)
  const lines = new Map<string, string[]>()
  const rows: AgRow[] = []
  const skipped: AgSkip[] = []
  for (const h of hits) {
    const file = files.get(h.path) ?? null
    const trouble = fileTrouble(file)
    if (trouble || !file) {
      skipped.push({ path: h.path, line: h.line, why: trouble ?? '读不出来' })
      continue
    }
    let ls = lines.get(h.path)
    if (!ls) lines.set(h.path, (ls = file.content.split('\n')))
    const raw = ls[h.line - 1]
    // 和后端造 preview 用的是同一道算式(main/fs-core.ts 的 searchProject)。
    if (raw === undefined || raw.trim().slice(0, 200) !== h.preview) {
      skipped.push({ path: h.path, line: h.line, why: '搜完之后这一行又变了' })
      continue
    }
    const { text } = peel(raw)
    // 行中间孤零零一个 \r:编辑器会把它当换行,一条命中就变成了两行。
    if (text.includes('\r')) {
      skipped.push({ path: h.path, line: h.line, why: '行里夹着回车符' })
      continue
    }
    rows.push({ path: h.path, line: h.line, raw, text })
  }
  return { rows, skipped }
}

/**
 * 编辑器里这一步能不能留。编辑器的第 N 行**就是**第 N 条命中,行数一变、或者行与行换了位置,
 * 后面每一行都会写到别人的文件里去。
 *
 *  · `count`   多了 / 少了一行(回车、多行粘贴、在行首退格);
 *  · `reorder` 行数没变但几行互换了位置(⌥↑ / ⌥↓ 搬行、排序)。
 */
export function lineBreach(prev: readonly string[], next: readonly string[]): 'count' | 'reorder' | null {
  if (prev.length !== next.length) return 'count'
  const at: number[] = []
  for (let i = 0; i < next.length; i++) if (prev[i] !== next[i]) at.push(i)
  if (at.length < 2) return null
  const a = at.map((i) => prev[i]).sort()
  const b = at.map((i) => next[i]).sort()
  return a.every((s, i) => s === b[i]) ? 'reorder' : null
}

/** 改过的(含标了删除的)那几行的下标。 */
export function touchedRows(
  rows: readonly AgRow[],
  texts: readonly string[],
  deleted: ReadonlySet<number>
): number[] {
  return rows.flatMap((r, i) => (deleted.has(i) || texts[i] !== r.text ? [i] : []))
}

export interface AgWriteResult {
  /** 写进去的:改了几行、删了几行、分别在几个文件里。 */
  changed: number
  removed: number
  files: number
  /** 没写成的。`line` 已按这一趟在同一个文件里删掉的行数挪过。 */
  failed: { index: number; line: number; why: string }[]
}

export async function writeAgEdits(
  rows: readonly AgRow[],
  texts: readonly string[],
  deleted: ReadonlySet<number>,
  fs: AgEditFs
): Promise<AgWriteResult> {
  const byFile = new Map<string, number[]>()
  for (const i of touchedRows(rows, texts, deleted)) {
    const at = byFile.get(rows[i].path)
    if (at) at.push(i)
    else byFile.set(rows[i].path, [i])
  }
  const out: AgWriteResult = { changed: 0, removed: 0, files: 0, failed: [] }
  // 一个一个来:顺序写慢不了多少,而出错时「写到哪儿了」是说得清的。
  for (const [path, touched] of byFile) {
    const failAll = (why: string): void => {
      for (const index of touched) out.failed.push({ index, line: rows[index].line, why })
    }
    const file = await fs.read(path).catch(() => null)
    const trouble = fileTrouble(file)
    if (trouble || !file) {
      failAll(trouble ?? '读不出来')
      continue
    }
    const lines = file.content.split('\n')
    const good = touched.filter((i) => lines[rows[i].line - 1] === rows[i].raw)
    if (good.length === 0) {
      failAll('这一行在磁盘上又变了')
      continue
    }
    // 从后往前,删一行不会挪动还没处理的那几行。
    for (const i of [...good].sort((a, b) => rows[b].line - rows[a].line)) {
      const at = rows[i].line - 1
      if (deleted.has(i)) lines.splice(at, 1)
      else {
        const { head, tail } = peel(rows[i].raw)
        lines[at] = head + texts[i] + tail
      }
    }
    const w = await fs.write(path, lines.join('\n'), file.mtime).catch(() => null)
    if (!w?.ok) {
      failAll(w?.conflict ? '写的那一刻文件正好被别人改了' : '写不进去(只读?)')
      continue
    }
    const gone = good.filter((i) => deleted.has(i))
    out.files += 1
    out.removed += gone.length
    out.changed += good.length - gone.length
    for (const index of touched) {
      if (good.includes(index)) continue
      const above = gone.filter((g) => rows[g].line < rows[index].line).length
      out.failed.push({ index, line: rows[index].line - above, why: '这一行在磁盘上又变了' })
    }
  }
  return out
}

/** 「改了 3 行、删了 1 行 · 2 个文件」。 */
export function describeWrite(r: Pick<AgWriteResult, 'changed' | 'removed' | 'files'>): string {
  const parts = [r.changed ? `改了 ${r.changed} 行` : '', r.removed ? `删了 ${r.removed} 行` : ''].filter(Boolean)
  return `${parts.join('、')} · ${r.files} 个文件`
}

/** 没能改 / 没写成的,按「文件:行 理由」列头几条。 */
export function describeSkips(skips: readonly AgSkip[], max = 3): string {
  const head = skips.slice(0, max).map((s) => `${s.path}:${s.line} ${s.why}`)
  return head.join(';') + (skips.length > max ? `;还有 ${skips.length - max} 条` : '')
}
