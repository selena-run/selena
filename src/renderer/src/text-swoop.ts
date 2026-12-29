// **一份按行的纯文本上的 swoop** —— 代码编辑器(editor/editor-swoop.ts)、草稿纸
// (scratch-swoop.ts)和文档预览(doc-swoop.ts)的 ⌃S。2026-12-25 用户要的:
// 「输入框、编辑器和草稿纸的 ⌃S 都改成 swoop」(他的 Emacs 里 `C-s` 就是全局的 helm-swoop)。
//
// 查询语法、预填、「停在离刚才最近的那条」全和对话记录那份 swoop.ts 是同一份代码。分开的只有
// 落点:那边要在渲染后的 DOM 里找字,这边行号和列号就是答案 —— 所以各家只交五件事
// ({@link TextSurface}),面板的事都在这儿。
//
// 两条从 swoop.ts 搬来的规矩,各家实现时都得守:
//   · **预览不许碰焦点和浏览器选区**。那会儿焦点在 helm 的输入框里,搬走了第二个字就打不进去。
//   · **预览要让位**:命中得落在面板上方那块里(`helmPanelTop()`),文件末尾那几行也一样。

import { message } from './echo'
import { helmOpen, openHelm } from './helm'
import { macroListening, notInMacro } from './emacs-keys'
import { noteSearch, pushSite, siteNow } from './isearch'
import { nearestLine, swoopHits, swoopQuery, wordAt } from './swoop'
import type { HelmSource } from './emacs/helm'
import { agHighlights } from '../../shared/ag-query'
import type { MatchRange } from '../../shared/path-match'

/** 正文里的一段:第几行(0 起)、从第几个字起、多长。 */
export interface TextSpan {
  line: number
  col: number
  len: number
}

export interface TextSurface {
  /** 源抬头上那个名字(文件名 /「草稿纸」)。 */
  title: () => string
  placeholder: string
  /**
   * 开面板那一刻:交出全文和光标,**并记下出发的样子**(cancel 要还回去的那些)。
   * ⌥M r l 恢复上一次的 swoop 时会再叫一次 —— 正文可能已经改过了。那块地方没了就给 null。
   * `col` 给 null = 这儿没有光标(文档预览):不预填「光标处的词」,这一趟也录不进宏。
   */
  begin: () => { lines: readonly string[]; line: number; col: number | null; selected: string } | null
  /** 看一眼。`stay` = 这一条要是已经看得见就别滚(刚开面板,什么都还没做)。 */
  preview: (at: TextSpan, stay: boolean) => void
  /** 落定:收掉预览的痕迹,光标和焦点放过去。`text` 是选中的那一行,用来认正文换没换。 */
  land: (at: TextSpan, text: string) => void
  /** 没落定(取消,或者只是复制了一行):回到 begin 时的样子。 */
  cancel: () => void
  /** 落定要不要进跳转环(⌥, 能回来)。草稿纸不是环认得的地方,记了会回到纸底下那一层去。 */
  jumps: boolean
  /** 行末不标行号:渲染出来的文档里「第几行」对不上任何东西。 */
  unnumbered?: boolean
}

export interface TextRow {
  i: number
  /** 去掉首尾空白的正文。空行不进单子。 */
  text: string
  /** 去掉了多少个字的缩进 —— 落点要加回来。 */
  indent: number
}

export function textRows(lines: readonly string[]): TextRow[] {
  const out: TextRow[] = []
  lines.forEach((raw, i) => {
    const text = raw.trim()
    if (text) out.push({ i, text, indent: raw.length - raw.trimStart().length })
  })
  return out
}

/** 这一行里该点亮的那段(第一处命中)。没有可点亮的(空查询串、只有 `!词`)⇒ 整行。 */
export function spanOf(row: TextRow, query: string): TextSpan {
  const [a, b] = agHighlights(swoopQuery(query), row.text)[0] ?? [0, row.text.length]
  return { line: row.i, col: row.indent + a, len: b - a }
}

/**
 * 预填什么:选中了一段(一行以内)就是它,否则是光标处的词。
 *
 * 选中的那段按**字面**搜 —— 查询串里空格是分词、括号是正则,不转义的话选中 `foo(a, b)` 再
 * 按 ⌃S 搜的是另一件事。光标紧贴在词尾也算在词上(刚打完一个字就是这个位置)。
 */
export function seedOf(lines: readonly string[], line: number, col: number | null, selected: string): string {
  if (selected.trim() && !selected.includes('\n')) return selected.trim().replace(/[\\^$.*+?()[\]{}| ]/g, '\\$&')
  if (col === null) return ''
  const text = lines[line] ?? ''
  return wordAt(text, col) || (col > 0 ? wordAt(text, col - 1) : '')
}

/** 开面板时停在哪一行:光标那行;光标在空行上就取它后面最近的一行,后面没有了取最后一行。 */
export function rowAt(rows: readonly TextRow[], line: number): TextRow | undefined {
  return rows.find((r) => r.i >= line) ?? rows[rows.length - 1]
}

export function openTextSwoop(t: TextSurface): void {
  // begin 会动那块地方(留出滚动余量),开不出来的那一趟不该留下痕迹。
  if (helmOpen()) return
  let q = ''
  let start: number | undefined
  let rows: TextRow[] = []
  let site: ReturnType<typeof siteNow> = null
  let home: ReturnType<TextSurface['begin']> = null

  const begin = (): ReturnType<TextSurface['begin']> => {
    const b = (home = t.begin())
    rows = b ? textRows(b.lines) : []
    start = undefined
    site = t.jumps ? siteNow() : null
    return b
  }
  const b = begin()
  if (!b) return
  let fresh = true
  // 等面板真的卸载、焦点还回来之后再还原(同 swoop.ts)。
  const back = (): void => void requestAnimationFrame(() => t.cancel())

  const source: HelmSource<TextRow> = {
    id: 'swoop-text',
    title: t.title(),
    candidates: (raw) => {
      q = raw.trim()
      return swoopHits(rows, q)
    },
    keyOf: (r) => String(r.i),
    render: (r, raw) => ({
      main: r.text,
      mainHits: agHighlights(swoopQuery(raw), r.text) as MatchRange[],
      meta: t.unnumbered ? undefined : String(r.i + 1),
      title: r.text
    }),
    followAuto: true,
    follow: (r) => {
      start ??= r.i
      t.preview(spanOf(r, q), r.i === start)
    },
    actions: [
      {
        key: 'g',
        label: '跳到这儿',
        hint: t.jumps ? '把光标落在这一处(进跳转环,⌥, 能回来)' : '把光标落在这一处',
        bulk: false,
        run: (rs) => {
          const r = rs[0]
          if (!r) return
          pushSite(site)
          const at = spanOf(r, q)
          if (home?.col === null) notInMacro('在文档里搜')
          else if (home && macroListening()) {
            const { lines, line, col } = home
            const index = (l: number, c: number): number => lines.slice(0, l).reduce((n, s) => n + s.length + 1, c)
            const [from, to] = [index(line, col), index(at.line, at.col)]
            // 选中的那段预填进来时转义过(seedOf),还原成字面。写了正则、分了词的就对不上,那种录不了。
            if (from !== to) noteSearch(q.replace(/\\(.)/g, '$1'), lines.join('\n'), from, to, 'start')
          }
          requestAnimationFrame(() => t.land(at, r.text))
        }
      },
      {
        key: 'w',
        label: '复制这一行',
        run: (rs) => {
          window.api.clipboard.writeText(rs.map((r) => r.text).join('\n'))
          message(`复制了 ${rs.length} 行`)
          back() // 跑了动作不算取消,onCancel 不会来 —— 预览的痕迹得自己收
        }
      }
    ]
  }

  const here = rowAt(rows, b.line)
  void openHelm({
    name: 'swoop',
    initial: seedOf(b.lines, b.line, b.col, b.selected),
    initialSelect: true,
    initialAt: here ? String(here.i) : undefined,
    settleAt: nearestLine,
    placeholder: t.placeholder,
    idleHint: '这里还没有字',
    sources: [source],
    // 第一次开的那份 begin 上面已经做过;⌥M r l 恢复时重来一遍,正文和出发点都是新的。
    onOpen: () => {
      if (!fresh) begin()
      fresh = false
    },
    onCancel: back
  })
}
