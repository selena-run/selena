// csv / tsv 的「表格」视图背后的算术 —— **纯函数,零 React、零 DOM**(画在 csv-view.tsx)。
//
// 三件事:解析(papaparse)、排序、估列宽。拆出来是为了能单测 —— 这三件事坏了都不报错,
// 只是表格"看着有点不对":错列、排出来的顺序不对、一列被挤成三个点。
//
// ## 解析为什么用 papaparse 而不是 split(',')
//
// 引号里的逗号、引号里的换行、`""` 转义 —— 这三样手写正则都能写,但会在第一个"Excel 导出、
// 地址字段里带换行"的文件上错列,而且错列是**静默**的(后面每一行都往右挪一格,数还是数)。
// papaparse 照 RFC 4180 走,还会猜分隔符(`,` / `\t` / `;` / `|`),欧洲区域导出的分号 csv
// 不用另写一条路。
//
// ## 三类"读出来不对"必须说出来,不能默默画一张错表
//
// ① **编码**:主进程一律按 UTF-8 解(fs-core.ts 的 `readFileIn`)。Excel 在中文系统上默认导出
//    GBK,UTF-8 解出来每个汉字都是 U+FFFD。表格照样画得出来,只是全是 `�` —— 所以数一下 U+FFFD,
//    非零就由视图挂一条提示。**这里不去猜 GBK 再解一遍**:那得改主进程的读路径,而编辑器存盘
//    走的是同一份 `content`,读按 GBK、写按 UTF-8 等于一存就把原文件转码了。
// ② **引号没闭合**:papaparse 会把后面整段吞进一个单元格,从那一行起全错位。报出第一处在哪一行。
// ③ **字段数参差**:和表头列数对不上的行。常见且多半无害(行尾少几个空字段),只计数。
//
// ## 为什么不放进 worker
//
// 2026-10-26 实测(tsx,本机):10 MB / 11 万行 / 12 列的合成表,解析 115~133ms,数字列排序
// ~55ms,全不重复的文本列排序 ~24ms。这是上限情形(再大就被 READ_CAP 挡住了),一次性 0.1 秒
// 和那 10 MB 字符串过 IPC 本身是同一个量级 —— 为它引一个 worker 和一套异步状态不划算。
//
// 超过读取上限(READ_CAP)的文件根本不会到这里 —— 主进程那时回的是空串 + `truncated`,
// 调用方据此不给表格视图。所以这里**不会**遇到"被截成半行的最后一行"。

import Papa from 'papaparse'

export interface CsvTable {
  /** 第一行当表头。列数不足 `cols` 的部分由视图补「列 N」,这里不造假名字。 */
  header: string[]
  /** 数据行(不含表头)。**不补齐**:短行就是短的,视图按缺省空串画 —— 补齐等于多拷一遍整张表。 */
  rows: string[][]
  /** 最宽那一行的字段数(含表头)。 */
  cols: number
  /** 实际用的分隔符。 */
  delimiter: string
  /** 引号类解析错误的条数。 */
  quoteErrors: number
  /** 第一处引号错误落在第几个**数据行**(0 起,落在表头上也记成 0);没有为 -1。 */
  firstQuoteErrorRow: number
  /** 字段数和表头对不上的数据行数。 */
  raggedRows: number
  /** 正文里 U+FFFD 的个数 —— 非零 ≈ 这份文件不是 UTF-8(多半是 GBK)。 */
  replacementChars: number
}

/** 分隔符的人话名字(底栏要说出来:错猜成分号时,这是用户唯一看得出"为什么只有一列"的地方)。 */
export function delimiterName(d: string): string {
  if (d === ',') return '逗号'
  if (d === '\t') return 'Tab'
  if (d === ';') return '分号'
  if (d === '|') return '竖线'
  return JSON.stringify(d)
}

export function parseCsv(text: string, path: string): CsvTable {
  // BOM:Node 的 `readFileSync(…, 'utf8')` **不剥** U+FEFF,不剥的话第一列表头前面粘着一个看不见的字符,
  // 按表头找列(以后要做的话)会静默失配。papaparse 自己也不剥。
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const res = Papa.parse<string[]>(src, {
    // .tsv 就是 Tab,不让它猜:一份每行都带逗号的 tsv(比如某列是 "a, b" 这样的说明文字)
    // 会被猜成逗号分隔。.csv 才交给它猜。
    delimiter: /\.tsv$/i.test(path) ? '\t' : '',
    // `true` 而不是 `'greedy'`:greedy 会把 `,,,` 这种"全是空字段"的行也吞掉,那是真实的一行
    // (数据里的空记录),吞了之后行号和行数都对不上。`true` 只跳真正的空行(含末尾那个换行)。
    skipEmptyLines: true
  })
  const all = res.data
  let cols = 0
  for (const r of all) if (r.length > cols) cols = r.length
  const header = all[0] ?? []
  const rows = all.slice(1)
  let ragged = 0
  for (const r of rows) if (r.length !== header.length) ragged++
  let quoteErrors = 0
  let firstQuoteErrorRow = -1
  for (const e of res.errors) {
    if (e.type !== 'Quotes') continue
    quoteErrors++
    // papaparse 的 row 是**含表头**的下标,换成数据行下标(落在表头上的记成 0)。
    const at = typeof e.row === 'number' ? Math.max(0, e.row - 1) : 0
    if (firstQuoteErrorRow < 0 || at < firstQuoteErrorRow) firstQuoteErrorRow = at
  }
  let replacementChars = 0
  for (let i = src.indexOf('�'); i >= 0; i = src.indexOf('�', i + 1)) replacementChars++
  return {
    header,
    rows,
    cols,
    delimiter: res.meta.delimiter,
    quoteErrors,
    firstQuoteErrorRow,
    raggedRows: ragged,
    replacementChars
  }
}

// ── 排序 ─────────────────────────────────────────────────────────────────────

export type SortDir = 'asc' | 'desc'
export interface SortKey {
  col: number
  dir: SortDir
}

/** 点表头的三态循环:没排 → 升序 → 降序 → 没排(回到文件原顺序)。点另一列从升序开始。 */
export function nextSort(cur: SortKey | null, col: number): SortKey | null {
  if (!cur || cur.col !== col) return { col, dir: 'asc' }
  return cur.dir === 'asc' ? { col, dir: 'desc' } : null
}

// 认作数字的形状:整数 / 小数 / 科学计数 / 千分位 / 末尾百分号。**不认**货币符号和单位
// (`¥12`、`3kg`)—— 认了就得决定 `¥12` 和 `$12` 谁大,那不是排序该替人拿的主意。
const NUM_RE = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:[eE][-+]?\d+)?%?$/

/** 单元格的数值;不是数字(或是空)返回 NaN。 */
export function cellNumber(s: string): number {
  const t = s.trim()
  if (!t || !NUM_RE.test(t) || !/\d/.test(t)) return NaN
  const n = Number(t.replace(/,/g, '').replace(/%$/, ''))
  return n
}

/**
 * 这一列按数字排还是按文字排:**所有非空格子都是数字**才按数字。
 *
 * 一列里混着一个 `N/A` 就退回文字排序 —— 而文字排序用的 collator 开了 `numeric`,整数部分
 * 照样按数值比(`9` < `10`),只是小数和负数会不准。比"把 N/A 当 0 塞进中间"诚实。
 */
export function isNumericColumn(rows: readonly string[][], col: number): boolean {
  let seen = false
  for (const r of rows) {
    const v = r[col]
    if (v === undefined || v.trim() === '') continue
    if (Number.isNaN(cellNumber(v))) return false
    seen = true
  }
  return seen
}

// `numeric: true`:`第2页` < `第10页`;`sensitivity: 'base'` 外加 tie-break 保证大小写不同的
// 两格有确定顺序(Array.prototype.sort 是稳定的,但我们自己的下标 tie-break 更明确)。
const COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

/**
 * 排好之后的**行下标**序列(指向 `rows`)。`key` 为 null 时就是 0..n-1。
 *
 * ⚠️ 空格子**永远排在最后**,升降序都是 —— 降序时要是把空的翻到最上面,一列稀疏的数据
 *    点一下"降序"看到的是一屏空白,读作"排序坏了"。
 * ⚠️ 相等时按原下标升序:同一组里保持文件里的先后,两次点同一个表头结果一样。
 */
export function sortedOrder(rows: readonly string[][], key: SortKey | null): number[] {
  const idx = Array.from({ length: rows.length }, (_, i) => i)
  if (!key) return idx
  const { col } = key
  const sign = key.dir === 'asc' ? 1 : -1
  if (isNumericColumn(rows, col)) {
    // 预先算好数值,比较函数里不再反复 trim + 正则(10 万行时这是几十万次比较)。
    const nums = rows.map((r) => cellNumber(r[col] ?? ''))
    idx.sort((a, b) => {
      const x = nums[a]
      const y = nums[b]
      const xe = Number.isNaN(x)
      const ye = Number.isNaN(y)
      if (xe || ye) return xe === ye ? a - b : xe ? 1 : -1
      return x === y ? a - b : (x < y ? -1 : 1) * sign
    })
    return idx
  }
  const strs = rows.map((r) => r[col] ?? '')
  idx.sort((a, b) => {
    const x = strs[a]
    const y = strs[b]
    const xe = x.trim() === ''
    const ye = y.trim() === ''
    if (xe || ye) return xe === ye ? a - b : xe ? 1 : -1
    const c = COLLATOR.compare(x, y)
    return c === 0 ? a - b : c * sign
  })
  return idx
}

// ── 列宽 ─────────────────────────────────────────────────────────────────────

/** 列宽的上下限,单位 `ch`。上限挡住"一列长文本把别的列全挤出视口";下限让一位数的列也点得中表头。 */
export const COL_MIN_CH = 4
export const COL_MAX_CH = 36
/** 估列宽时只看前多少行。全表扫一遍在 10 万行时是实打实的卡顿,而前几百行已经足够代表一列的形状。 */
export const WIDTH_SAMPLE_ROWS = 300

// 东亚宽字符(CJK、假名、谚文、全角标点)。在比例字体下一个汉字约是 `0` 的 1.7~2 倍宽,取 2:
// 宁可宽一点留白,不要一列中文刚好被截掉最后一个字。
const WIDE_RE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/

/** 一段文字大约多少个 `ch` 宽(只看第一行 —— 单元格是单行画的,换行会被折成空格)。 */
export function textWidthCh(s: string): number {
  let w = 0
  for (const ch of s) {
    if (ch === '\n' || ch === '\r') break
    w += WIDE_RE.test(ch) ? 2 : 1
  }
  return w
}

/**
 * 每一列的宽度(`ch`)。表头多留 2 个给排序箭头 —— 不留的话,点了排序之后表头文字被箭头挤成省略号,
 * 而那一刻用户正盯着这一格看。
 */
export function columnWidthsCh(table: Pick<CsvTable, 'header' | 'rows' | 'cols'>): number[] {
  const out = new Array<number>(table.cols).fill(0)
  for (let c = 0; c < table.cols; c++) out[c] = textWidthCh(table.header[c] ?? '') + 2
  const n = Math.min(table.rows.length, WIDTH_SAMPLE_ROWS)
  for (let i = 0; i < n; i++) {
    const r = table.rows[i]
    for (let c = 0; c < r.length && c < table.cols; c++) {
      const w = textWidthCh(r[c])
      if (w > out[c]) out[c] = w
    }
  }
  return out.map((w) => Math.max(COL_MIN_CH, Math.min(COL_MAX_CH, w)))
}
