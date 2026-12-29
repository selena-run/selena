// csv / tsv 的「表格」视图 —— 只读,点表头排序。算术(解析 / 排序 / 列宽)在 csv-table.ts。
//
// ## 为什么是自己画的 DOM 表,不是表格库
//
// · canvas 那一类(Glide Data Grid 等)最快,但三套皮的 CSS 变量全部够不着 —— 倒影皮的
//   `--bw: 0`、点阵皮的点阵字、低调分层的口味得在它的 theme 对象里再写一遍,两边迟早漂开;
//   原生的文字选中也没了。
// · AG Grid / TanStack Table 是给"能排能筛能分组能编辑"的表准备的,只读预览用不到那套模型。
// · 虚拟滚动的窗口算术仓库里已经有了(virtual-rows.ts,magit / 聊天 / git 改动列表三处在用),
//   而 csv 每一行等高,是那套算术最简单的用法。READ_CAP 是 10 MB,最坏也就十来万行,
//   DOM 只挂看得见的那一窗,用不着 canvas。
//
// ## 行高从探针量,不从 CSS 变量读
//
// 同 git.tsx 的改动列表那条:一个不可见、恒定挂着的 `.csvview__row` 探针,量出来就是真实行高
// (跟着皮的字号走)。读 CSS 变量的做法(magit)要在 styles.css 和这里各写一处同一个数。
//
// ## 列宽用 `ch`
//
// `ch` 是**当前字体**里 `0` 的宽度,换皮换字体时列宽跟着缩放,不用量 DOM。估算本身在
// csv-table.ts 的 `columnWidthsCh`(只采样前几百行)。

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  columnWidthsCh,
  delimiterName,
  isNumericColumn,
  nextSort,
  parseCsv,
  sortedOrder,
  textWidthCh,
  type CsvTable,
  type SortKey
} from './csv-table'
import { windowFor } from './virtual-rows'

/** 单元格左右内边距之和(px)—— 和 styles.css 里 `.csvview__cell` 的 `padding: 0 12px` 是同一个数。 */
const CELL_PAD_X = 24
/** 探针量到之前先用的行高。⚠️ 不能是 0:除以 0 会把整窗算成 NaN,一行都不挂。 */
const ROW_H_FALLBACK = 28
/** 视口高度量到之前先用的值 —— 足够首屏挂满,量到之后立刻收窄。 */
const VIEW_H_FALLBACK = 800

export function CsvView({ text, path }: { text: string; path: string }) {
  const table = useMemo(() => parseCsv(text, path), [text, path])
  // 空表单独一支、在**外层**判:里面那层的测量 effect 只在挂载时跑一次,要是空表也由它画
  // (提前 return、探针和滚动盒都不在),之后文件被写进内容时那两个测量就永远拿不到元素。
  // 分成两层,空 → 非空就是一次全新的挂载。
  if (table.cols === 0) return <div className="editor__empty">空文件</div>
  return <CsvGrid table={table} path={path} />
}

function CsvGrid({ table, path }: { table: CsvTable; path: string }) {
  const widths = useMemo(() => columnWidthsCh(table), [table])
  // 数字列右对齐 —— 一列金额左对齐时,位数不同的数字小数点对不齐,大小一眼比不出来。
  const numeric = useMemo(() => {
    const out: boolean[] = []
    for (let c = 0; c < table.cols; c++) out.push(isNumericColumn(table.rows, c))
    return out
  }, [table])

  // 排序键**挂在路径上**:换了一个文件自动作废,不用 effect 去清(effect 会先用旧键画一帧)。
  // 同一个文件被磁盘刷新(她改了这份 csv)时键保留 —— 列数变少了就当没排。
  const [sortState, setSortState] = useState<{ path: string; key: SortKey | null }>({ path, key: null })
  const sort = sortState.path === path && sortState.key && sortState.key.col < table.cols ? sortState.key : null
  const order = useMemo(
    () => sortedOrder(table.rows, sort),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按键的内容而不是对象身份
    [table.rows, sort?.col, sort?.dir]
  )
  // 等高行 ⇒ 前缀和就是 0,1,2,…,n。仍然走 virtual-rows 的同一套 windowFor,不另写一份窗口算术。
  const pre = useMemo(() => Array.from({ length: order.length + 1 }, (_, i) => i), [order.length])

  const boxRef = useRef<HTMLDivElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)
  const [rowH, setRowH] = useState(ROW_H_FALLBACK)
  const [viewH, setViewH] = useState(VIEW_H_FALLBACK)
  const [top, setTop] = useState(0)
  const rafRef = useRef(0)

  // ⚠️ 两个测量都是 layout effect:第一帧先按兜底值挂一窗,在浏览器画出来之前就收窄成真实那一窗
  //    (同 git.tsx 那处的理由 —— useEffect 会先闪一下兜底那一窗)。
  useLayoutEffect(() => {
    const el = probeRef.current
    if (!el) return
    const measure = (): void => {
      const h = el.getBoundingClientRect().height
      if (h > 0) setRowH((cur) => (Math.abs(cur - h) > 0.5 ? h : cur))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const measure = (): void => {
      if (box.clientHeight > 0) setViewH(box.clientHeight)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [])
  // 换文件回到左上角。同一个实例会被连着用来看好几份 csv(「代码」tab 里点另一个文件不卸载它),
  // 不归位的话打开第二份时停在第一份滚到的那一行。
  useLayoutEffect(() => {
    const box = boxRef.current
    if (box) {
      box.scrollTop = 0
      box.scrollLeft = 0
    }
    setTop(0)
  }, [path])
  useLayoutEffect(() => () => cancelAnimationFrame(rafRef.current), [])

  // 窗口按整个滚动盒的高度算,而表头是 sticky 地压在顶上的 —— 算出来的窗口比真正露出来的
  // 多出表头那一截,是个超集,只是多挂一两行,不会漏。
  const win = windowFor(pre, rowH, top, viewH, 6)
  const template = useMemo(
    () => [rowNumCh(table.rows.length), ...widths].map((w) => `calc(${w}ch + ${CELL_PAD_X}px)`).join(' '),
    [widths, table.rows.length]
  )

  const warnings: string[] = []
  if (table.replacementChars > 0)
    warnings.push(
      `有 ${table.replacementChars} 处字节不是有效的 UTF-8,显示成了「�」—— 这份文件多半是 GBK 编码(Excel 中文版的默认导出)。在 Excel 里「另存为 → CSV UTF-8」之后再看。`
    )
  if (table.quoteErrors > 0)
    warnings.push(
      `第 ${table.firstQuoteErrorRow + 1} 行附近有没闭合的引号(共 ${table.quoteErrors} 处),从那里往后的内容可能整体错列。`
    )

  const sortLabel = sort ? `按「${headerName(table.header, sort.col)}」${sort.dir === 'asc' ? '升序' : '降序'}` : ''

  return (
    <div className="csvview">
      {warnings.map((w) => (
        <div key={w} className="editor__guard" role="status">
          <span className="csvview__warn-text">{w}</span>
        </div>
      ))}
      <div
        className="csvview__scroll"
        ref={boxRef}
        tabIndex={0}
        onScroll={(e) => {
          const t = e.currentTarget.scrollTop
          cancelAnimationFrame(rafRef.current)
          rafRef.current = requestAnimationFrame(() => setTop(t))
        }}
      >
        <div
          className="csvview__grid"
          role="table"
          aria-label={path}
          aria-rowcount={table.rows.length + 1}
          aria-colcount={table.cols}
          style={{ '--csv-cols': template } as CSSProperties}
        >
          <div className="csvview__row csvview__head" role="row" aria-rowindex={1}>
            <div className="csvview__cell csvview__num" role="columnheader" />
            {Array.from({ length: table.cols }, (_, c) => {
              const name = table.header[c] ?? ''
              const dir = sort?.col === c ? sort.dir : null
              return (
                <div
                  key={c}
                  className="csvview__cell"
                  role="columnheader"
                  aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
                >
                  <button
                    type="button"
                    className={`csvview__sort${numeric[c] ? ' is-num' : ''}${dir ? ' is-active' : ''}`}
                    title={`${name || headerName(table.header, c)} —— 点一下升序,再点降序,第三下回到文件原顺序`}
                    onClick={() => setSortState({ path, key: nextSort(sort, c) })}
                  >
                    <span className={`csvview__sort-name${name ? '' : ' is-blank'}`}>{name || headerName(table.header, c)}</span>
                    <span className="csvview__sort-mark" aria-hidden>
                      {dir === 'asc' ? '↑' : dir === 'desc' ? '↓' : ''}
                    </span>
                  </button>
                </div>
              )
            })}
          </div>
          <div style={{ height: win.padTop }} aria-hidden />
          {order.slice(win.from, win.to).map((ri, k) => {
            const r = table.rows[ri]
            return (
              <div key={ri} className="csvview__row" role="row" aria-rowindex={win.from + k + 2}>
                <div className="csvview__cell csvview__num" role="cell">
                  {ri + 1}
                </div>
                {Array.from({ length: table.cols }, (_, c) => {
                  const v = r[c] ?? ''
                  // 只有放不下(或带换行、被折成单行)的格子才挂 title —— 每格都挂的话鼠标扫过一行
                  // 就是一串没意义的悬浮提示。
                  const clipped = v.includes('\n') || textWidthCh(v) > widths[c]
                  return (
                    <div
                      key={c}
                      className={`csvview__cell${numeric[c] ? ' is-num' : ''}`}
                      role="cell"
                      title={clipped ? v : undefined}
                    >
                      {v}
                    </div>
                  )
                })}
              </div>
            )
          })}
          <div style={{ height: win.padBottom }} aria-hidden />
        </div>
        {table.rows.length === 0 && <div className="csvview__note">只有表头,没有数据行</div>}
      </div>
      <div className="csvview__foot">
        <span>
          {table.rows.length.toLocaleString()} 行 × {table.cols} 列
        </span>
        <span>{delimiterName(table.delimiter)}分隔</span>
        {sortLabel && <span>{sortLabel}</span>}
        {table.raggedRows > 0 && (
          <span title="这些行的字段个数和表头不一样多,缺的格子画成空白">
            {table.raggedRows.toLocaleString()} 行字段数和表头不一致
          </span>
        )}
      </div>
      {/* 行高探针:恒定挂着、不可见,量出来的就是这套皮下一行的真实高度(见文件头)。 */}
      <div className="csvview__row csvview__probe" ref={probeRef} aria-hidden>
        <div className="csvview__cell">0</div>
      </div>
    </div>
  )
}

/** 行号那一列的宽度(ch):按最大行号的位数,至少 2 位。 */
function rowNumCh(n: number): number {
  return Math.max(2, String(n).length)
}

/** 表头为空(或这一列根本没有表头)时显示的名字。 */
function headerName(header: readonly string[], c: number): string {
  return header[c] || `列 ${c + 1}`
}
