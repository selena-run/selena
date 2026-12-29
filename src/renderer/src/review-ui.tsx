// 「逐行评论」的界面零件:diff 行上的 +、就地编辑框、评论卡、输入框上方那条「待发评论」。
// 数据层在 review-comments.ts(篮子、拼消息、行号)。
//
// ── 键位跟输入框走,不照搬 Claude ────────────────────────────────────────────
//   Claude Code 桌面版是「⌘⏎ 全部提交」。这个应用的输入框早就定了另一套(composer-expand.ts):
//   ⌘⏎ **只换行**(主流 IM 的约定,2026-09-10)、⌘⇧⏎ **强制发送**(2026-09-15)。评论框要是另起
//   一套,同一记 ⌘⏎ 在两个框里一个换行一个发送 —— 手指记忆会在最要命的地方(发出去)出错。所以:
//     Enter = 添加这条 · ⇧⏎ / ⌘⏎ = 换行 · ⌘⇧⏎ = 添加并把这一批发出去 · Esc = 取消这条
//
// ── + 不进 Tab 序列 ────────────────────────────────────────────────────────────
//   一个 300 行的 diff 就是 300 个 Tab 停靠点,横在「暂存 / 丢弃」那几颗按钮之间。
//   所以行上的 + 是 tabIndex=-1,只给鼠标;键盘评论要另做入口(没做,见收尾报告)。

import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import {
  addComment,
  clearComments,
  commentWhere,
  removeComment,
  spanOf,
  updateComment,
  useReviewComments,
  type ReviewComment
} from './review-comments'

/** 这棵子树里的评论落进哪一格(会话 id)。'' = 这里不能评(权限卡、没有会话的地方)。 */
export const ReviewKeyCtx = createContext<string>('')
/** 把某一格的评论立刻作为一条消息发出去 —— App 提供,引用稳定。null = 只能攒、不能当场发。 */
export const ReviewSendCtx = createContext<((key: string) => void) | null>(null)

/**
 * 让外面那层 ClampBody(时间线里工具卡的「最多显示这么高」)暂时别裁。
 *
 * 编辑框和评论卡是**往卡片里插**的:插在靠下那几行底下时,正好落在被裁掉的那截里 ——
 * 框是开了,人看不见、也打不了字。所以有编辑框开着或者有评论挂着时,卡片整张摊开。
 * 用计数而不是布尔:一张卡里好几个 hunk 各自登记,谁先撤都不该把别人的那份一起撤了。
 */
export const ClampHoldCtx = createContext<(() => () => void) | null>(null)

const isMac = (): boolean => (window as unknown as { api?: { platform?: string } }).api?.platform === 'darwin'

/** 在 textarea 光标处插一个换行(⌘⏎ 不会自己换行,得手动插)。 */
function insertNewline(el: HTMLTextAreaElement, value: string, onChange: (v: string) => void): void {
  const a = el.selectionStart ?? value.length
  const b = el.selectionEnd ?? value.length
  onChange(value.slice(0, a) + '\n' + value.slice(b))
  requestAnimationFrame(() => {
    el.selectionStart = el.selectionEnd = a + 1
  })
}

export function CommentEditor({
  value,
  onChange,
  onSave,
  onCancel,
  onSaveAndSend,
  saveLabel = '添加评论',
  where,
  autoFocus = true
}: {
  value: string
  onChange: (v: string) => void
  onSave: () => void
  onCancel: () => void
  /** 缺席 = 这里不能当场发(只能攒着)。 */
  onSaveAndSend?: () => void
  saveLabel?: string
  /** 编辑框顶上那行「评的是哪儿」—— 选了一段时尤其要看得到范围。 */
  where?: string
  /** 挂上就把焦点抢过来。text-comment.tsx 关掉它自己管:那边的框会跟着正文重挂,不是每次都该抢。 */
  autoFocus?: boolean
}) {
  useCancelable(CANCEL_LEVEL.INLINE, () => {
    onCancel()
    return true
  })
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || !autoFocus) return
    el.focus({ preventScroll: true })
    el.scrollIntoView?.({ block: 'nearest' })
    // 只看挂上那一刻
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const can = value.trim().length > 0
  const mod = isMac() ? '⌘' : 'Ctrl+'
  return (
    <div className="rvedit" onClick={(e) => e.stopPropagation()}>
      {where && <div className="rvedit__where">{where}</div>}
      <textarea
        ref={ref}
        className="rvedit__input"
        rows={2}
        value={value}
        placeholder="想让 AI 怎么改这里?"
        aria-label="评论"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
          const mod = e.metaKey || e.ctrlKey
          if (mod && e.shiftKey) {
            e.preventDefault()
            if (can) (onSaveAndSend ?? onSave)()
            return
          }
          if (e.shiftKey) return // 原生换行
          e.preventDefault()
          if (mod) return insertNewline(e.currentTarget, value, onChange)
          if (can) onSave()
        }}
      />
      <div className="rvedit__foot">
        <span className="rvedit__hint">
          Enter 添加 · ⇧Enter 换行{onSaveAndSend ? ` · ${mod}⇧Enter 添加并发出` : ''}
        </span>
        <span className="rvedit__spacer" />
        <button type="button" className="rvbtn" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="rvbtn is-primary" disabled={!can} onClick={onSave}>
          {saveLabel}
        </button>
      </div>
    </div>
  )
}

export function CommentCard({
  c,
  onEdit,
  onRemove,
  showQuote = false
}: {
  c: ReviewComment
  onEdit: () => void
  onRemove: () => void
  /** 卡片上多一行「评的是哪段」。回答上的评论要:一块段落里可能挂着评不同半句的好几条,
   *  光看底下的高亮分不清哪张卡对哪段。diff / 方案按行 / 按块评,卡就贴在那一行底下,不需要。 */
  showQuote?: boolean
}) {
  const text = <p className="rvcard__text">{c.text}</p>
  return (
    <div className="rvcard" onClick={(e) => e.stopPropagation()}>
      {showQuote && c.quote.trim() ? (
        <div className="rvcard__body">
          <div className="rvcard__quote" title={c.quote}>
            「{c.quote.replace(/\s+/g, ' ').trim()}」
          </div>
          {text}
        </div>
      ) : (
        text
      )}
      <span className="rvcard__acts">
        <button type="button" className="rvbtn" onClick={onEdit}>
          改
        </button>
        <button type="button" className="rvbtn" aria-label="删除这条评论" onClick={onRemove}>
          删
        </button>
      </span>
    </div>
  )
}

export interface ReviewRow {
  cls: 'add' | 'del' | 'ctx' | 'gap'
  sign: string
  text: string
  /** 行号;null = 拿不到(Edit 卡)或这一行不是文件里的一行(折叠行、`\ No newline`)。 */
  num: { line: number; side: 'new' | 'old' } | null
  /** 折叠行 / `\` 标记行不能评。 */
  commentable: boolean
}

const parseAnchor = (a: string): { start: number; end: number } | null => {
  const m = /:(\d+)-(\d+)$/.exec(a)
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null
}

/**
 * 一段可以评论的 diff 行。不可评的场合(没有会话、权限卡)调用方不该用它,直接画普通行。
 *
 * `anchorBase` 是这段行在界面上的身份(`turn:<路径>#<hunk>` / `tool:<toolUseId>#<hunk>`)——
 * 评论卡靠它认领自己该画在哪一行底下;只要 diff 本身不变,关了再开也画回原处。
 */
export function CommentableRows({
  rows,
  anchorBase,
  path,
  numbers,
  storeKey
}: {
  rows: readonly ReviewRow[]
  anchorBase: string
  path: string
  /** 画不画行号那一栏(Edit 卡没有行号,不留空栏)。 */
  numbers: boolean
  storeKey: string
}) {
  const send = useContext(ReviewSendCtx)
  const hold = useContext(ClampHoldCtx)
  const all = useReviewComments(storeKey)
  const mine = useMemo(() => {
    const out: Array<{ c: ReviewComment; start: number; end: number }> = []
    for (const c of all) {
      if (!c.anchor || !c.anchor.startsWith(`${anchorBase}:`)) continue
      const r = parseAnchor(c.anchor)
      // 锚点指出了这段行的范围(diff 变短了)—— 不画,但它仍在篮子里,输入框上方那条看得到。
      if (r && r.end < rows.length) out.push({ c, ...r })
    }
    return out
  }, [all, anchorBase, rows.length])
  const [draft, setDraft] = useState<{ anchor: number; start: number; end: number; text: string } | null>(null)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)

  const active = !!draft || !!editing || mine.length > 0
  useEffect(() => {
    if (!active || !hold) return
    return hold()
  }, [active, hold])

  const pick = (j: number, extend: boolean): void => {
    setEditing(null)
    setDraft((d) =>
      extend && d ? { ...d, start: Math.min(d.anchor, j), end: Math.max(d.anchor, j) } : { anchor: j, start: j, end: j, text: d?.text ?? '' }
    )
  }

  const save = (sendNow: boolean): void => {
    if (!draft || !draft.text.trim()) return
    const seg = rows.slice(draft.start, draft.end + 1)
    addComment(storeKey, {
      source: 'diff',
      path,
      ...(numbers ? spanOf(seg.map((r) => r.num)) : {}),
      quote: seg
        .filter((r) => r.commentable)
        .map((r) => `${r.sign} ${r.text}`)
        .join('\n'),
      text: draft.text.trim(),
      anchor: `${anchorBase}:${draft.start}-${draft.end}`
    })
    setDraft(null)
    if (sendNow) send?.(storeKey)
  }

  const draftWhere = (): string | undefined => {
    if (!draft) return undefined
    const seg = rows.slice(draft.start, draft.end + 1)
    const span = numbers ? spanOf(seg.map((r) => r.num)) : {}
    const n = seg.filter((r) => r.commentable).length
    const where = commentWhere({ id: '', source: 'diff', path, quote: '', text: '', ...span })
    return n > 1 ? `${where} · 选了 ${n} 行(⇧ 点另一行的 + 可以改范围)` : `${where} · ⇧ 点另一行的 + 可以选一段`
  }

  const inRange = (j: number, r: { start: number; end: number } | null): boolean => !!r && j >= r.start && j <= r.end

  return (
    <>
      {rows.map((r, j) => (
        <Fragment key={j}>
          <div
            className={`diffrow diffrow--${r.cls}${inRange(j, draft) ? ' is-picked' : ''}${mine.some((m) => inRange(j, m)) ? ' is-commented' : ''}`}
          >
            {numbers && (
              <span className="diffrow__num" aria-hidden="true">
                {r.num?.line ?? ''}
              </span>
            )}
            {r.commentable && (
              <button
                type="button"
                className="diffrow__plus"
                tabIndex={-1}
                aria-label="评论这一行"
                title="评论这一行 · 按住 ⇧ 再点另一行的 + = 评论一段"
                onClick={(e) => {
                  e.stopPropagation()
                  pick(j, e.shiftKey)
                }}
              >
                +
              </button>
            )}
            <span className="diffrow__sign" aria-hidden="true">
              {r.sign}
            </span>
            <span className="diffrow__text">{r.text || ' '}</span>
          </div>
          {mine
            .filter((m) => m.end === j)
            .map((m) =>
              editing?.id === m.c.id ? (
                <CommentEditor
                  key={m.c.id}
                  value={editing.text}
                  onChange={(text) => setEditing({ id: m.c.id, text })}
                  onCancel={() => setEditing(null)}
                  onSave={() => {
                    if (editing.text.trim()) updateComment(storeKey, m.c.id, editing.text.trim())
                    setEditing(null)
                  }}
                  saveLabel="保存"
                  where={commentWhere(m.c)}
                />
              ) : (
                <CommentCard
                  key={m.c.id}
                  c={m.c}
                  onEdit={() => {
                    setDraft(null)
                    setEditing({ id: m.c.id, text: m.c.text })
                  }}
                  onRemove={() => removeComment(storeKey, m.c.id)}
                />
              )
            )}
          {draft && draft.end === j && (
            <CommentEditor
              value={draft.text}
              onChange={(text) => setDraft((d) => (d ? { ...d, text } : d))}
              onCancel={() => setDraft(null)}
              onSave={() => save(false)}
              onSaveAndSend={send ? () => save(true) : undefined}
              where={draftWhere()}
            />
          )}
        </Fragment>
      ))}
    </>
  )
}

/** ClampBody 那一侧:登记一次 +1,撤销 -1;>0 就整张摊开。 */
export function useClampHold(): { held: boolean; acquire: () => () => void } {
  const [n, setN] = useState(0)
  const acquire = useCallback(() => {
    setN((x) => x + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      setN((x) => x - 1)
    }
  }, [])
  return { held: n > 0, acquire }
}

/**
 * 输入框上方那条「N 条评论会随下一条消息发出」。可以展开看每一条、逐条删、全部清掉。
 *
 * ⚠️ 这条必须**一直看得见**(只要篮子不空):评论是会被"顺带"发出去的 —— 你下一句话不管
 *    打的是什么,它们都会拼在后面。不让人看见就是在替他做决定。
 */
export function ReviewBasketBar({
  storeKey,
  onSendNow,
  sendLabel = '现在就发',
  hint = '会拼在你下一条消息后面一起发出'
}: {
  storeKey: string
  onSendNow?: () => void
  sendLabel?: string
  /** 这批评论**会怎么出去** —— 输入框上方和方案底下的出口不一样,得各说各的。 */
  hint?: string
}): ReactNode {
  const all = useReviewComments(storeKey)
  const [open, setOpen] = useState(false)
  if (!all.length) return null
  return (
    <div className="rvbasket" role="region" aria-label="待发的评论">
      <div className="rvbasket__head">
        <button type="button" className="rvbasket__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span className="rvbasket__count">{all.length} 条评论</span>
          <span className="rvbasket__hint">{hint}</span>
          <span className="rvbasket__chev" aria-hidden="true">
            {open ? '收起' : '展开'}
          </span>
        </button>
        {onSendNow && (
          <button type="button" className="rvbtn is-primary" onClick={onSendNow}>
            {sendLabel}
          </button>
        )}
        <button type="button" className="rvbtn" onClick={() => clearComments(storeKey)}>
          清空
        </button>
      </div>
      {open && (
        <ol className="rvbasket__list">
          {all.map((c) => (
            <li key={c.id} className="rvbasket__item">
              <span className="rvbasket__where">{commentWhere(c)}</span>
              <span className="rvbasket__text">{c.text}</span>
              <button type="button" className="rvbtn" aria-label="删除这条评论" onClick={() => removeComment(storeKey, c.id)}>
                删
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
