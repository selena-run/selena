// ─────────────────────────────────────────────────────────────────────────────
// 「记忆」那一档 —— agent 替这个项目攒的那份笔记,只读。RENDERER ONLY。
// ─────────────────────────────────────────────────────────────────────────────
//
// ⚠️ 和设置页那个「记忆」不是一回事。那个是 Selena 自己的长期记忆库(`memory.json`,条目会
//    被拼进系统提示);这一档是 harness 自己写在磁盘上的 markdown
//    (`<harness 家目录>/projects/<slug>/memory/*.md`),我们只读。界面上两处都叫「记忆」,
//    代码里按 `notes` / `memory` 分 —— 整段在 shared/notes.ts。
//
// ── 为什么正文是一块 `<pre>` 而不是渲染过的 markdown ──────────────────────────
//   ① 他要的就是「像查看代码文件那样看」;
//   ② 这些文件的 frontmatter(`name` / `description` / `type`)**是内容的一部分** ——
//      渲染一遍反而把它吞掉或者变成一坨奇怪的标题;
//   ③ 渲染出来的链接会骗人:`MEMORY.md` 里那些 `[标题](file.md)` 指的是**这个目录**里的
//      兄弟文件,而全局的链接处理(link-open.tsx,document 上的捕获阶段监听)会拿它去项目
//      根里找,找不到就报一句「这个路径在本项目里不存在」。要让它们可点就得在那边再开一个
//      判据,而这一档根本不值当 —— 想要渲染版的随时按「在编辑器中打开」。
//   代价如实记着:长文件在这儿是一长条等宽字,不折行的地方要横滚。
//
// ── 没有 watcher,所以有一颗「刷新」─────────────────────────────────────────────
//   这些文件是**她工作时自己在改**的,而 `fs.watch` 那套只盯项目根(记忆在根之外)。与其
//   让人盯着一份可能已经过时的正文,不如把刷新摆在脸上。

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { FsEntry, FsReadResult } from '../../shared/fs'
import type { NotesState } from '../../shared/notes'
import { useDocKeys } from './doc-keys'
import { useDocRegion } from './ui-shared'

/** 索引文件 —— 有它就默认先摊开它(它是这堆文件的目录)。 */
const INDEX_NAME = 'MEMORY.md'

/** 一条笔记在清单上显示成什么样:去掉 `.md`,别的原样。 */
function labelOf(name: string): string {
  return name.endsWith('.md') ? name.slice(0, -3) : name
}

export function NotesPane({
  projectId,
  onOpenFile,
  findBar
}: {
  projectId: string
  /**
   * 「在编辑器中打开」—— 递的是**绝对路径**(记忆在项目根之外)。编辑器那条路认绝对路径,
   * 而且会把它记进文件树的「外部」节点(editor/external-files.ts),于是看过一次之后在树上
   * 也找得回来。
   */
  onOpenFile: (abs: string) => void
  /** ⌘F / `/` 那条查找栏。必须画在这块锚点里面,理由见 FilePreviewPane 的同名 prop。 */
  findBar?: ReactNode
}): React.JSX.Element {
  const [state, setState] = useState<NotesState | null>(null)
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [sel, setSel] = useState<string | null>(null)
  const [read, setRead] = useState<FsReadResult | null>(null)
  const [busy, setBusy] = useState(false)
  /**
   * 「刷新按了第几次」。进了下面那个读正文的 effect 的依赖 —— 否则刷新时若选中的还是同一份,
   * 那个 effect 不会重跑,清单更新了而**正文还是旧的**(而这一档正是用来看她刚改了什么的)。
   */
  const [nonce, setNonce] = useState(0)
  /** 只认最后一次请求的答案 —— 切项目 / 连点刷新时,先发的那趟回来得晚是常事。
   *  清单和正文各记各的:共用一个计数器会让后发的那一趟把另一条的答案误判成过期。 */
  const listSeq = useRef(0)
  const readSeq = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const mine = ++listSeq.current
    setBusy(true)
    const st = await window.api.notes.state(projectId)
    const rows = st.dir && st.exists ? await window.api.notes.list(projectId) : []
    if (listSeq.current !== mine) return
    setState(st)
    setEntries(rows)
    setBusy(false)
    setNonce((n) => n + 1)
    // 默认摊开索引那一份(它是这堆文件的目录);没有索引就第一条。
    // ⚠️ 用 `setSel(prev => …)` 读上一次的选择:刷新时**不该**把人正在看的那条顶掉。
    setSel((prev) => {
      if (prev && rows.some((r) => r.name === prev)) return prev
      return rows.find((r) => r.name === INDEX_NAME)?.name ?? rows[0]?.name ?? null
    })
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!sel) {
      setRead(null)
      return
    }
    const mine = ++readSeq.current
    void window.api.notes.read(sel, projectId).then((r) => {
      if (readSeq.current === mine) setRead(r)
    })
  }, [sel, projectId, nonce])

  const dir = state?.dir ?? null
  // 选中了一份才是「一份文档」:空态没有正文可翻可搜,同 PlanView 的空态。
  const docRef = useDocRegion<HTMLDivElement>(sel)
  const docKeys = useDocKeys(sel !== null)

  return (
    <div
      className="notes"
      data-focus-region={sel === null ? undefined : 'doc'}
      tabIndex={sel === null ? undefined : -1}
      ref={docRef}
      onKeyDown={docKeys}
    >
      <div className="notes__bar">
        <span className="notes__title" title={dir ?? undefined}>
          记忆
        </span>
        {/* 路径摆在脸上:这一档读的是**另一台机器上另一个根**下的文件(远程项目是 VM 里的
            `~/.claude/…`),不说清楚的话"这是哪儿来的东西"只能靠猜。窄的时候它先被挤掉。 */}
        {dir && (
          <span className="notes__dir" title={dir}>
            {dir}
          </span>
        )}
        <button
          className="notes__refresh"
          type="button"
          onClick={() => void load()}
          disabled={busy}
          title="重新读一遍(她随时在改这些文件,这一档没有自动刷新)"
        >
          刷新
        </button>
        {dir && sel && (
          <button
            className="notes__open"
            type="button"
            onClick={() => onOpenFile(`${dir}/${sel}`)}
            title="在「代码」里打开这一份(可以看渲染后的 markdown;打开过的会留在文件树的「外部」里)"
          >
            在编辑器中打开
          </button>
        )}
      </div>
      {/* 换一份就重挂:查询串和命中都是上一份的。 */}
      <Fragment key={sel}>{findBar}</Fragment>
      {/* 三档说三句不同的话(见 shared/notes.ts 的 NotesState)——「没有这回事」和「还没记过」
          合并成一张空清单的话,后者读起来像"记过但全丢了"。 */}
      {!state ? (
        <div className="notes__empty empty-state empty-state--panel">读取中…</div>
      ) : !state.dir ? (
        <div className="notes__empty empty-state empty-state--panel">这个项目没有「记忆」这回事 —— 它绑的执行节点没报出记忆目录。</div>
      ) : !state.exists ? (
        <div className="notes__empty empty-state empty-state--panel">她还没在这个项目里记下什么。记下第一条之后这儿就有了。</div>
      ) : entries.length === 0 ? (
        <div className="notes__empty empty-state empty-state--panel">记忆目录在,但里面是空的。</div>
      ) : (
        <div className="notes__split">
          <ul className="notes__list">
            {entries.map((e) => (
              <li key={e.name}>
                <button
                  type="button"
                  className={`notes__item${sel === e.name ? ' is-selected' : ''}`}
                  onClick={() => setSel(e.name)}
                  title={e.name}
                >
                  {labelOf(e.name)}
                </button>
              </li>
            ))}
          </ul>
          <div className="notes__body" data-find-doc="">
            {read === null ? (
              <div className="notes__empty empty-state empty-state--panel">读不到这一份。</div>
            ) : (
              /* `pre` 原样给正文(见文件头那段「为什么不渲染」)。`truncated` 时如实说一句,
                 不假装这就是全部 —— 记忆文件不该大到这一步,真到了那说明有别的问题。 */
              <>
                {read.truncated && <div className="notes__trunc">文件太大,只显示了前面一段。</div>}
                <pre className="notes__pre">{read.content}</pre>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
