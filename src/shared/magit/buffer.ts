// magit 画面的数据形状:主进程把 git 输出排成「一棵段落树」,渲染层只管画、折叠和光标。
// 段的类型名、face 名都沿用 magit 的原名 —— 键位表(spec.gen.ts)按段类型改派命令,对不上名字就改派不了。

/** 一小段文字;带 face 时是 `[文字, face]`,多个 face 用空格隔开。 */
export type Span = string | [string, string]

/** 右边 margin:作者与时间(秒)。 */
export interface Margin {
  a: string
  t: number
}

export interface Line {
  s: Span[]
  m?: Margin
}

export interface Section {
  /** magit 的段类型(file / hunk / commit / unstaged …)。 */
  t: string
  /** 段的值(路径、提交、分支名 …)。 */
  v?: string
  /** 标题行。空数组 = 没有标题(容器段)。 */
  h: Span[]
  m?: Margin
  b?: (Line | Section)[]
  /** hunk 正文原样的行(不拆 span,省一大截体积;face 由首字符推出)。 */
  raw?: string[]
  /** hunk 正文在新文件里的起始行。 */
  at?: number
  /** 三方合并的 hunk(前两列都是标记)。 */
  cmb?: boolean
  /** 默认折起。 */
  hide?: boolean
  /** 有正文但不能折。 */
  nf?: boolean
  /** 正文没取,展开时再取(refs 的 cherry、超大 diff)。 */
  lazy?: boolean
  /** 文件段:拼补丁用的头、改名前的名字、是不是二进制。 */
  hdr?: string
  src?: string
  bin?: boolean
  /** blame 的一块(段值是提交):那边的文件名与起始行、这边的起始行与行数、再往前一版。 */
  bl?: { file: string; line: number; at: number; n: number; prev?: [string, string] }
}

export type BufferMode =
  | 'status'
  | 'log'
  | 'log-select'
  | 'reflog'
  | 'cherry'
  | 'refs'
  | 'diff'
  | 'revision'
  | 'stash'
  | 'stashes'
  | 'merge-preview'
  | 'blob'
  | 'blame'
  | 'process'
  | 'submodules'
  | 'repos'

/** 一个 buffer 是由什么决定的。同样的请求 = 同一个 buffer(刷新就是把它再发一遍)。 */
export interface BufferReq {
  mode: BufferMode
  /** log 的范围 / diff 的范围 / revision 的提交 / refs 与 cherry 的对比基准。 */
  revs?: string[]
  /** diff 参数(status 里也用它)。 */
  args?: string[]
  /** log 参数(只有 status 需要两份)。 */
  logArgs?: string[]
  files?: string[]
  /** `--cached` / `--no-index`。 */
  typearg?: string
  /** 只有「当前文件的 diff」要单独说:范围写的是分支,改动却算未暂存。 */
  dtype?: 'unstaged'
  /** `F` 收起来的文件过滤。 */
  parked?: string[]
  /** refs:哪些行显示提交数。 */
  counts?: 'all' | 'branches' | 'none'
}

export interface BufferRes {
  ok: boolean
  error?: string
  /** 顶上那条 header line。 */
  header?: string
  section?: Section
  root?: string
  prefix?: string
}

export const isSection = (x: Line | Section): x is Section => 't' in x

export const spanText = (s: Span): string => (typeof s === 'string' ? s : s[0])
export const lineText = (s: Span[]): string => s.map(spanText).join('')

/** diff 正文一行的 face。 */
export function diffFace(line: string, combined = false): string {
  if (combined) {
    if (/^\+\+(<{7}|>{7}|={7}|\|{7})/.test(line)) return 'magit-diff-conflict-heading'
    const two = line.slice(0, 2)
    if (two.includes('+')) return 'magit-diff-added'
    if (two.includes('-')) return 'magit-diff-removed'
    return 'magit-diff-context'
  }
  const c = line[0]
  return c === '+' ? 'magit-diff-added' : c === '-' ? 'magit-diff-removed' : 'magit-diff-context'
}

/** 整棵树摊成纯文本(与真 magit 的 buffer-string 对照用)。 */
export function flatten(sec: Section, skipHidden = false): string {
  let out = ''
  const walk = (s: Section): void => {
    if (s.h.length) out += lineText(s.h) + '\n'
    if (skipHidden && s.hide) return
    for (const r of s.raw ?? []) out += r + '\n'
    for (const x of s.b ?? []) if (isSection(x)) walk(x)
      else out += lineText(x.s) + '\n'
  }
  walk(sec)
  return out
}

const AGE: [string, string, string, number][] = [
  ['Y', 'year', 'years', 31556952],
  ['M', 'month', 'months', 2629746],
  ['w', 'week', 'weeks', 604800],
  ['d', 'day', 'days', 86400],
  ['h', 'hour', 'hours', 3600],
  ['m', 'minute', 'minutes', 60],
  ['s', 'second', 'seconds', 1]
]

/** magit--age:多久以前,`[数, 单位]`。 */
export function age(t: number, now = Date.now() / 1000, abbreviate = false): [number, string] {
  const a = Math.abs(now - t)
  for (let i = 0; i < AGE.length; i++) {
    const [ch, one, many, w] = AGE[i]
    if (i === AGE.length - 1 || a / w >= 1) {
      const n = Math.round(a / w)
      return [n, abbreviate ? ch : n === 1 ? one : many]
    }
  }
  return [0, 'seconds']
}
