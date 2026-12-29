// 「逐块看这一轮的 diff」—— 横条 ⛁ 清单里那条出口打开的弹窗。
//
// 数据链:一轮首尾两张工作区快照(turn-snap.ts 挂在用户气泡上)→ `git.turnPair` 拼成一条
// 对比提交 → `commitDetail` 拿文件清单 → 逐文件 `commitDiff` 拿 hunk → `commitApply`
// 按块暂存(`target:'index'`)/ 丢弃(工作区 `reverse`)。主进程那一半见 main/turn-snapshot.ts
// 和 main/git-apply.ts 的 `applyFromCommit`。
//
// 壳子借 `.tooldetail`(工具详情弹窗)那一套:限定在对话正文区域里,不盖右侧面板 ——
// 「打开这个文件」之后右边的代码面板和这块弹窗是并排看的。

import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { GitCommitFile } from '../../shared/git'
import type { GitDiffFile, GitDiffLine, GitHunk } from '../../shared/git-diff'
import { CANCEL_LEVEL, useCancelable } from './cancel-stack'
import { hunkLineNumbers, useReviewComments } from './review-comments'
import { CommentableRows, ReviewKeyCtx, ReviewSendCtx, type ReviewRow } from './review-ui'

/** 一打开就取 diff 的文件数上限 —— 再多的给一颗「取这个文件的 diff」,不一口气发几百次 IPC。 */
export const TURN_DIFF_EAGER_FILES = 40
const LOAD_CONCURRENCY = 4

type HunkAct = 'staged' | 'discarded'
type Op = 'stage' | 'unstage' | 'discard' | 'restore'

const OP_REQ: Record<Op, { direction: 'forward' | 'reverse'; target: 'worktree' | 'index' }> = {
  stage: { direction: 'forward', target: 'index' },
  unstage: { direction: 'reverse', target: 'index' },
  discard: { direction: 'reverse', target: 'worktree' },
  restore: { direction: 'forward', target: 'worktree' }
}

type PairState = { s: 'loading' } | { s: 'err'; text: string } | { s: 'ok'; hash: string; files: GitCommitFile[] }
type DiffState = 'loading' | { err: string } | GitDiffFile

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const dir = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const STATUS_WORD: Record<GitCommitFile['status'], string> = { M: '改', A: '新', D: '删', R: '名', C: '复' }
const ROW_CLASS: Record<GitDiffLine['kind'], ReviewRow['cls']> = { '+': 'add', '-': 'del', ' ': 'ctx', '\\': 'gap' }
const SIGN: Record<GitDiffLine['kind'], string> = { '+': '+', '-': '-', ' ': ' ', '\\': ' ' }

/** git hunk → 可评论的行(行号:未变 / 新增取新版,删掉的取旧版)。 */
function reviewRows(h: GitHunk): ReviewRow[] {
  const nums = hunkLineNumbers(h)
  return h.lines.map((l, j) => ({ cls: ROW_CLASS[l.kind], sign: SIGN[l.kind], text: l.text, num: nums[j], commentable: l.kind !== '\\' }))
}

function countLines(lines: readonly GitDiffLine[]): { add: number; del: number } {
  let add = 0
  let del = 0
  for (const l of lines) {
    if (l.kind === '+') add++
    else if (l.kind === '-') del++
  }
  return { add, del }
}

export function TurnDiffModal({
  from,
  to,
  skipped,
  projectId,
  onClose,
  onOpenFile
}: {
  from: string
  to: string
  /** 收尾那张快照没拍进来的未跟踪文件个数。 */
  skipped: number
  projectId: string
  onClose: () => void
  onOpenFile: (path: string) => void
}) {
  const git = window.api.git
  // 评论落进这条会话的篮子(App 在 TurnHud 外面套的 ReviewKeyCtx)。'' = 不可评。
  const reviewKey = useContext(ReviewKeyCtx)
  const sendReview = useContext(ReviewSendCtx)
  const pending = useReviewComments(reviewKey)
  // 在弹窗里发出去 = 关掉弹窗:要看的是她接下来怎么改,不是这张已经过时的 diff。
  const sendAndClose = useMemo(
    () =>
      sendReview
        ? (key: string): void => {
            sendReview(key)
            onClose()
          }
        : null,
    [sendReview, onClose]
  )
  const [pair, setPair] = useState<PairState>({ s: 'loading' })
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({})
  const [acts, setActs] = useState<Record<string, HunkAct>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; err?: boolean } | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useCancelable(CANCEL_LEVEL.OVERLAY, () => {
    onClose()
    return true
  })

  const loadDiff = async (hash: string, f: GitCommitFile, alive: () => boolean): Promise<void> => {
    setDiffs((d) => ({ ...d, [f.path]: 'loading' }))
    let next: DiffState
    try {
      const r = await git.commitDiff(hash, f.path, f.renamedFrom ? { origPath: f.renamedFrom } : undefined, projectId)
      next = r.ok ? r : { err: r.blockedWhy || '取不到这个文件的 diff。' }
    } catch (e) {
      next = { err: String((e as Error)?.message ?? e) }
    }
    if (alive()) setDiffs((d) => ({ ...d, [f.path]: next }))
  }

  useEffect(() => {
    let live = true
    const alive = (): boolean => live
    void (async () => {
      const p = await git.turnPair(from, to, projectId).catch((e: unknown) => ({ ok: false as const, error: String(e) }))
      if (!live) return
      if (!p.ok) return setPair({ s: 'err', text: p.error })
      const detail = await git.commitDetail(p.hash, projectId).catch(() => null)
      if (!live) return
      if (!detail) return setPair({ s: 'err', text: '读不到这一轮的文件清单。' })
      setPair({ s: 'ok', hash: p.hash, files: detail.files })
      const eager = detail.files.slice(0, TURN_DIFF_EAGER_FILES)
      let at = 0
      const worker = async (): Promise<void> => {
        while (live && at < eager.length) await loadDiff(p.hash, eager[at++], alive)
      }
      await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, worker))
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只认这一对快照;git/projectId 换了等于换了一个弹窗
  }, [from, to, projectId])

  const totals = useMemo(() => {
    let add = 0
    let del = 0
    for (const d of Object.values(diffs)) {
      if (typeof d !== 'object' || 'err' in d) continue
      for (const h of d.hunks) {
        const c = countLines(h.lines)
        add += c.add
        del += c.del
      }
    }
    return { add, del }
  }, [diffs])

  const run = async (hash: string, f: GitCommitFile, d: GitDiffFile, idxs: number[], op: Op): Promise<void> => {
    if (!idxs.length || busy) return
    const key = `${f.path}#${idxs.join(',')}`
    setBusy(key)
    setNote(null)
    try {
      const r = await git.commitApply(
        {
          hash,
          path: f.path,
          ...(f.renamedFrom ? { origPath: f.renamedFrom } : {}),
          selection: { hunks: idxs.map((index) => ({ index })) },
          token: d.token,
          ...OP_REQ[op],
          ...(OP_REQ[op].target === 'worktree' ? { sourceIsBackup: true } : {})
        },
        projectId
      )
      if (!r.ok) {
        setNote({ text: r.error || '没做成。', err: true })
        return
      }
      setActs((a) => {
        const n = { ...a }
        for (const i of idxs) {
          const k = `${f.path}#${i}`
          if (op === 'stage') n[k] = 'staged'
          else if (op === 'discard') n[k] = 'discarded'
          else delete n[k]
        }
        return n
      })
      const lines = r.added + r.removed
      const what = { stage: '暂存了', unstage: '撤回了暂存的', discard: '丢掉了', restore: '放回了' }[op]
      setNote({ text: `${base(f.path)}:${what} ${lines} 行。${op === 'discard' ? '关掉这个窗口之前都能撤销。' : ''}` })
    } catch (e) {
      setNote({ text: String((e as Error)?.message ?? e), err: true })
    } finally {
      setBusy(null)
    }
  }

  const jump = (path: string): void => {
    // 不拼选择器:路径里什么字符都可能有(引号、方括号),逐个比 dataset 最省心。
    const els = bodyRef.current?.querySelectorAll<HTMLElement>('[data-turndiff-file]') ?? []
    for (const el of els) {
      if (el.dataset.turndiffFile === path) return el.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
  }

  const files = pair.s === 'ok' ? pair.files : []

  return (
    <div className="tooldetail turndiff" role="dialog" aria-modal="true" aria-label="这一轮的改动" onClick={onClose}>
      <div className="tooldetail__panel" onClick={(e) => e.stopPropagation()}>
        <div className="tooldetail__head">
          <span className="tooldetail__title">这一轮的改动</span>
          {pair.s === 'ok' && <span className="tooldetail__file">{files.length} 个文件</span>}
          {!!(totals.add || totals.del) && (
            <span className="toolitem__chip">
              {totals.add ? <em className="toolitem__added">+{totals.add}</em> : null}
              {totals.del ? <em className="toolitem__removed">−{totals.del}</em> : null}
            </span>
          )}
          <span className="tooldetail__spacer" />
          <button className="tooldetail__close" type="button" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="turndiff__notes">
          <p>比的是这一轮开始和结束时的整个工作区:同一目录里别的会话、你自己手动改的也会算进来;被 .gitignore 忽略的文件不在里面。</p>
          {skipped > 0 && <p>另有 {skipped} 个未跟踪文件太大或太多,没拍进快照,它们的改动不在下面。</p>}
          {note && (
            <p className={`turndiff__note${note.err ? ' is-err' : ''}`} role="status">
              {note.text}
            </p>
          )}
        </div>
        {pair.s === 'loading' && <div className="turndiff__empty">正在拼这一轮的 diff…</div>}
        {pair.s === 'err' && <div className="turndiff__empty is-err">{pair.text}</div>}
        {pair.s === 'ok' && files.length === 0 && (
          <div className="turndiff__empty">按快照比,这一轮工作区没有变化。改动如果落在被忽略的文件里,这里看不到。</div>
        )}
        {pair.s === 'ok' && files.length > 0 && (
          <div className="turndiff__grid">
            <nav className="turndiff__index" aria-label="文件">
              {files.map((f) => (
                <button key={f.path} type="button" className="turndiff__indexrow" title={f.path} onClick={() => jump(f.path)}>
                  <span className={`turndiff__st turndiff__st--${f.status}`}>{STATUS_WORD[f.status]}</span>
                  <span className="turndiff__name">{base(f.path)}</span>
                  <span className="turndiff__dir">{dir(f.path)}</span>
                </button>
              ))}
            </nav>
            <ReviewSendCtx.Provider value={sendAndClose}>
              <div className="turndiff__body" ref={bodyRef}>
                {files.map((f) => (
                  <TurnDiffFile
                    key={f.path}
                    file={f}
                    diff={diffs[f.path]}
                    acts={acts}
                    busy={busy}
                    reviewKey={reviewKey}
                    onLoad={() => void loadDiff(pair.hash, f, () => true)}
                    onOpen={() => onOpenFile(f.path)}
                    onRun={(d, idxs, op) => void run(pair.hash, f, d, idxs, op)}
                  />
                ))}
              </div>
            </ReviewSendCtx.Provider>
          </div>
        )}
        {/* 篮子不空才出现。数的是**这条会话**整篮(时间线 Edit 卡上留的也算)—— 发出去的就是
            这一整篮,只数弹窗里这几条会让人以为另外那几条不会跟着走。 */}
        {reviewKey && pending.length > 0 && (
          <div className="turndiff__foot">
            <span className="turndiff__footcount">{pending.length} 条评论待发</span>
            <span className="tooldetail__spacer" />
            <span className="turndiff__foothint">关掉也不会丢,会拼在你下一条消息后面</span>
            {sendAndClose && (
              <button type="button" className="rvbtn is-primary" onClick={() => sendAndClose(reviewKey)}>
                发给 AI
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function TurnDiffFile({
  file,
  diff,
  acts,
  busy,
  reviewKey,
  onLoad,
  onOpen,
  onRun
}: {
  file: GitCommitFile
  diff: DiffState | undefined
  acts: Record<string, HunkAct>
  busy: string | null
  /** 评论落进哪一格;'' = 不可评(只画行)。 */
  reviewKey: string
  onLoad: () => void
  onOpen: () => void
  onRun: (d: GitDiffFile, idxs: number[], op: Op) => void
}) {
  const ok = diff && typeof diff === 'object' && !('err' in diff) ? diff : null
  const actOf = (i: number): HunkAct | undefined => acts[`${file.path}#${i}`]
  const fresh = ok ? ok.hunks.map((_, i) => i).filter((i) => !actOf(i)) : []
  const blocked = ok?.blocked ? ok.blockedWhy || '这个文件不支持按块操作。' : ok?.applyBlockedWhy || ''
  return (
    <section className="turndiff__file" data-turndiff-file={file.path}>
      <header className="turndiff__filehead">
        <button type="button" className="turndiff__path" title="在右侧代码面板里打开" onClick={onOpen}>
          {file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path}
        </button>
        <span className="tooldetail__spacer" />
        {ok && !blocked && fresh.length > 1 && (
          <>
            <button type="button" className="turndiff__act" disabled={!!busy} title="这个文件里还没动过的块全部暂存(只进索引,工作区不动)" onClick={() => onRun(ok, fresh, 'stage')}>
              全部暂存
            </button>
            <button type="button" className="turndiff__act" disabled={!!busy} title="这个文件里还没动过的块全部从工作区反做掉" onClick={() => onRun(ok, fresh, 'discard')}>
              全部丢弃
            </button>
          </>
        )}
      </header>
      {diff === undefined && (
        <button type="button" className="turndiff__load" onClick={onLoad}>
          取这个文件的 diff
        </button>
      )}
      {diff === 'loading' && <p className="turndiff__msg">取 diff…</p>}
      {diff && typeof diff === 'object' && 'err' in diff && <p className="turndiff__msg is-err">{diff.err}</p>}
      {ok?.blocked && <p className="turndiff__msg">{ok.blockedWhy || '这个文件不支持按块操作。'}</p>}
      {ok && !ok.blocked && ok.hunks.length === 0 && <p className="turndiff__msg">只改了权限位或内容没变。</p>}
      {ok && !ok.blocked && ok.applyBlockedWhy && <p className="turndiff__msg">{ok.applyBlockedWhy}</p>}
      {ok &&
        !ok.blocked &&
        ok.hunks.map((h, i) => {
          const act = actOf(i)
          const c = countLines(h.lines)
          const mine = busy === `${file.path}#${i}`
          return (
            <div key={i} className={`turndiff__hunk${act ? ` is-${act}` : ''}`}>
              <div className="turndiff__hunkhead">
                {/* `header` 是 git 给的**整行**(`@@ -a,b +c,d @@ 函数名`,见 shared/git-diff.ts 的解析器),
                    原样画 —— 第一版自己又拼了一遍坐标,画出来是两截 `@@`。 */}
                <span className="turndiff__at" title={h.header}>
                  {h.header}
                </span>
                <span className="turndiff__count">
                  {c.add ? <b className="is-add">+{c.add}</b> : null}
                  {c.del ? <b className="is-del">−{c.del}</b> : null}
                </span>
                <span className="tooldetail__spacer" />
                {act === 'staged' && (
                  <>
                    <span className="turndiff__tag">已暂存</span>
                    <button type="button" className="turndiff__act" disabled={!!busy} onClick={() => onRun(ok, [i], 'unstage')}>
                      撤销
                    </button>
                  </>
                )}
                {act === 'discarded' && (
                  <>
                    <span className="turndiff__tag">已丢弃</span>
                    <button type="button" className="turndiff__act" disabled={!!busy} onClick={() => onRun(ok, [i], 'restore')}>
                      撤销
                    </button>
                  </>
                )}
                {!act && !blocked && (
                  <>
                    <button type="button" className="turndiff__act" disabled={!!busy} aria-busy={mine || undefined} title="把这一块记进下一次提交(只进索引,工作区不动)" onClick={() => onRun(ok, [i], 'stage')}>
                      暂存
                    </button>
                    <button type="button" className="turndiff__act" disabled={!!busy} title="把这一块从工作区里反做掉;关掉这个窗口之前都能撤销" onClick={() => onRun(ok, [i], 'discard')}>
                      丢弃
                    </button>
                  </>
                )}
              </div>
              <div className="turndiff__lines">
                {reviewKey ? (
                  <CommentableRows rows={reviewRows(h)} anchorBase={`turn:${file.path}#${i}`} path={file.path} numbers storeKey={reviewKey} />
                ) : (
                  h.lines.map((l, j) => (
                    <div key={j} className={`diffrow diffrow--${ROW_CLASS[l.kind]}`}>
                      <span className="diffrow__sign" aria-hidden="true">
                        {SIGN[l.kind]}
                      </span>
                      <span className="diffrow__text">{l.text || ' '}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )
        })}
    </section>
  )
}
