// 方案(右侧那份 PlanView)上的「按块评论」。数据进 review-comments.ts 的 `planKey(tabId)` 那一格,
// 出口是「让 AI 调整」(见那边文件头 key 那一节:方案在等批准时,能让 AI 改方案的只有那条路)。
//
// ── 粒度:块,不是行 ───────────────────────────────────────────────────────────
//   方案是渲染过的 markdown,没有「第几行」可言。能评的是一块:段落、列表的一项、标题、代码块、
//   引用、表格的一行、一张图。想评一块里的半句 —— 先选中那半句再点 +,引的就只是选中的那段。
//
// ── 卡片插进正文里,不是另开一栏 ──────────────────────────────────────────────
//   和 diff 上一样,评论贴着它评的那块。正文是 MarkdownView 用 dangerouslySetInnerHTML 直出的,
//   插进去的节点会在 innerHTML 被重写时(换主题、方案换了一版)整片抹掉 —— 所以插槽由这里自己
//   记账、MutationObserver 看着,丢了就补回去;卡片本身是 React portal 进插槽的,状态不在 DOM 里。
//
// ── 第几块 = 正文里第几个可评元素 ──────────────────────────────────────────────
//   不给块打 id(那要改和手机端共用的 shared/markdown.ts,同 md-blocks.ts 文件头的取舍)。
//   锚点带一个方案正文的指纹:方案换了一版,旧评论不再往新正文上画(块的序号已经对不上了),
//   但它们还在篮子里 —— 评论条上看得到、照样随「让 AI 调整」发出去,不默默丢。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PlanDoc } from './chat-types'
import { useDocKeys } from './doc-keys'
import { CommentCard, CommentEditor, ReviewBasketBar } from './review-ui'
import {
  addComment,
  clearComments,
  formatReviewMessage,
  getComments,
  planKey,
  removeComment,
  updateComment,
  useReviewComments,
  type ReviewComment
} from './review-comments'
import { MarkdownView, useDocRegion } from './ui-shared'

/** 能评的块。表格按行(整张表太粗),列表按项;图是一整块。 */
const BLOCK_SEL = 'p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,tr,.md-mermaid,.md-svgbob,.md-diagram'
const SLOT_CLS = 'rvplan-slot'
/** 这些东西**里面**的元素不算块:图里的文字标签、我们自己插进去的评论卡。 */
const SKIP_IN = `.md-mermaid,.md-svgbob,.md-diagram,.${SLOT_CLS}`
const MARK_COMMENTED = 'rvplan-commented'
const MARK_PICKED = 'rvplan-picked'
/** 引用一块原文最多带多少字 —— 一整段长段落原样塞进去没有用,AI 拿前一截就能定位。 */
const QUOTE_MAX_CHARS = 280

/** 正文里所有可评的块,按文档顺序。下标就是锚点里的序号。 */
export function planBlocks(doc: Element): HTMLElement[] {
  return [...doc.querySelectorAll<HTMLElement>(BLOCK_SEL)].filter((el) => !el.parentElement?.closest(SKIP_IN))
}

/** 方案正文的指纹(FNV-1a)。只用来判「还是不是同一版」,不是安全用途。 */
export function planVersion(markdown: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < markdown.length; i++) {
    h ^= markdown.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

const clip = (s: string): string => (s.length > QUOTE_MAX_CHARS ? `${s.slice(0, QUOTE_MAX_CHARS)}…` : s)

/** 一块的原文(给 AI 定位用的那段引用)。 */
export function blockQuote(el: HTMLElement): string {
  if (el.tagName === 'TR') {
    return clip([...el.children].map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim()).join(' | '))
  }
  if (el.tagName === 'PRE') return clip((el.textContent ?? '').replace(/\s+$/, ''))
  if (el.matches('.md-mermaid,.md-svgbob,.md-diagram')) {
    const words = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    return clip(words ? `(图)${words}` : '(图)')
  }
  // 列表项:嵌套的子列表是**别的项**,不算这一项的原文。
  let src: Element = el
  if (el.tagName === 'LI' && el.querySelector('ul,ol')) {
    src = el.cloneNode(true) as Element
    src.querySelectorAll('ul,ol').forEach((n) => n.remove())
  }
  return clip((src.textContent ?? '').replace(/\s+/g, ' ').trim())
}

/** 选区碰到了这一块 ⇒ 用选中的那段当引用;否则空串(调用方退回整块)。 */
function selectionQuote(el: HTMLElement): string {
  const sel = window.getSelection?.()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return ''
  // 不用 `sel.containsNode(el, true)`:「部分包含」在规范里不含"选区整个落在这块里面"那种,
  // 各家实现不一(jsdom 就判 false)。intersectsNode 的定义没有歧义。
  if (!sel.getRangeAt(0).intersectsNode(el)) return ''
  return clip(sel.toString().replace(/\s+$/, '').trim())
}

/** 这一块落在哪一节底下:往前找最近的标题(自己就是标题就是自己)。 */
function sectionOf(blocks: readonly HTMLElement[], idx: number): string | undefined {
  for (let i = idx; i >= 0; i--) {
    if (/^H[1-6]$/.test(blocks[i].tagName)) return (blocks[i].textContent ?? '').replace(/\s+/g, ' ').trim() || undefined
  }
  return undefined
}

/** 插槽放在哪个元素后面。表格的行不能塞 div(会把表格撑坏),插到整张表后面。 */
function slotAfter(el: HTMLElement): Element {
  return el.tagName === 'TR' ? (el.closest('table') ?? el) : el
}

const parseIdx = (anchor: string | undefined, prefix: string): number | null => {
  if (!anchor?.startsWith(prefix)) return null
  const n = Number(anchor.slice(prefix.length))
  return Number.isInteger(n) && n >= 0 ? n : null
}

/**
 * 方案正文上的评论层:悬停一块时左边冒一个 +,点开就地写;写好的卡片插在那块底下。
 *
 * @param root `.planview` 那个元素(定位参照,`position: relative`)。正文是它里面的 `.planview__doc`。
 * @param onSendNow 「添加并发出」= 立刻走一次「让 AI 调整」(带上篮子里的全部和那句备注)。
 */
export function PlanCommentLayer({
  root,
  markdown,
  storeKey,
  onSendNow,
  readOnly = false
}: {
  root: HTMLElement | null
  markdown: string
  storeKey: string
  onSendNow?: () => void
  /** 方案已经定了:不再冒 +(新评论没有出口),已有的卡照画。 */
  readOnly?: boolean
}): ReactNode {
  const prefix = `plan:${useMemo(() => planVersion(markdown), [markdown])}:`
  const all = useReviewComments(storeKey)
  const byIdx = useMemo(() => {
    const m = new Map<number, ReviewComment[]>()
    for (const c of all) {
      const i = parseIdx(c.anchor, prefix)
      if (i !== null) m.set(i, [...(m.get(i) ?? []), c])
    }
    return m
  }, [all, prefix])
  const [hover, setHover] = useState<{ idx: number; top: number; left: number } | null>(null)
  const [draft, setDraft] = useState<{ idx: number; quote: string; section?: string; text: string } | null>(null)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const [slots, setSlots] = useState<ReadonlyMap<number, HTMLElement>>(() => new Map())
  const slotsRef = useRef<ReadonlyMap<number, HTMLElement>>(new Map())
  const markedRef = useRef<HTMLElement[]>([])
  const [tick, setTick] = useState(0)

  // 方案换了一版 / 定了:手上的草稿对着的是旧正文、或者已经没有出口了,一起作废。
  useEffect(() => {
    setDraft(null)
    setEditing(null)
    setHover(null)
  }, [prefix, readOnly])

  const doc = root?.querySelector<HTMLElement>('.planview__doc') ?? null

  // ── 插槽 + 块上的标记 ──
  const wanted = useMemo(() => {
    const s = new Set(byIdx.keys())
    if (draft) s.add(draft.idx)
    return [...s].sort((a, b) => a - b)
  }, [byIdx, draft])
  const wantedKey = wanted.join(',')
  const draftIdx = draft?.idx ?? -1
  useLayoutEffect(() => {
    for (const el of markedRef.current) el.classList.remove(MARK_COMMENTED, MARK_PICKED)
    markedRef.current = []
    if (!doc) return
    const blocks = planBlocks(doc)
    const next = new Map<number, HTMLElement>()
    const tail = new Map<Element, Element>() // 同一个插入点(同一张表)上已经排到哪儿了 —— 保持块的先后顺序
    for (const idx of wanted) {
      const el = blocks[idx]
      if (!el) continue
      const at = slotAfter(el)
      const prev = slotsRef.current.get(idx)
      const slot = prev?.isConnected ? prev : Object.assign(document.createElement('div'), { className: SLOT_CLS })
      const after = tail.get(at) ?? at
      if (after.nextSibling !== slot) after.after(slot)
      tail.set(at, slot)
      next.set(idx, slot)
      el.classList.add(idx === draftIdx ? MARK_PICKED : MARK_COMMENTED)
      markedRef.current.push(el)
    }
    for (const [idx, s] of slotsRef.current) if (next.get(idx) !== s) s.remove()
    slotsRef.current = next
    setSlots(next)
    // `wanted` 由 wantedKey 代表;tick = innerHTML 被重写过,得整套重来一遍。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, wantedKey, draftIdx, tick])

  // 卸载时把插进正文的东西收干净(方案 tab 关掉、换会话)。
  useEffect(
    () => () => {
      for (const s of slotsRef.current.values()) s.remove()
      for (const el of markedRef.current) el.classList.remove(MARK_COMMENTED, MARK_PICKED)
    },
    []
  )

  // innerHTML 被重写(换主题;mermaid 把 <pre> 换成图)⇒ 插槽 / 标记丢了 ⇒ 补回去。
  useEffect(() => {
    if (!doc || typeof MutationObserver === 'undefined') return
    const mo = new MutationObserver(() => {
      const lost =
        [...slotsRef.current.values()].some((s) => !s.isConnected) || markedRef.current.some((el) => !el.isConnected)
      if (lost) setTick((t) => t + 1)
    })
    mo.observe(doc, { childList: true, subtree: true })
    return () => mo.disconnect()
  }, [doc])

  // ── 悬停 → + ──
  useEffect(() => {
    if (!root || !doc || readOnly) return setHover(null)
    const onOver = (e: MouseEvent): void => {
      const t = e.target as Element | null
      if (!t || !doc.contains(t)) return // + 自己、底下的决定区:不动
      if (t.closest(`.${SLOT_CLS}`)) return // 评论卡上:留着原来那颗
      const blocks = planBlocks(doc)
      let el = t.closest<HTMLElement>(BLOCK_SEL)
      const pic = t.closest<HTMLElement>('.md-mermaid,.md-svgbob,.md-diagram')
      if (pic) el = pic // 图里的文字标签 → 整张图
      const idx = el ? blocks.indexOf(el) : -1
      if (!el || idx < 0) return setHover(null)
      const r = el.getBoundingClientRect()
      const rr = root.getBoundingClientRect()
      const dr = doc.getBoundingClientRect()
      setHover({ idx, top: Math.max(r.top, dr.top) - rr.top, left: dr.left - rr.left + 2 })
    }
    const off = (): void => setHover(null)
    doc.addEventListener('mouseover', onOver)
    doc.addEventListener('scroll', off, { passive: true })
    root.addEventListener('mouseleave', off)
    return () => {
      doc.removeEventListener('mouseover', onOver)
      doc.removeEventListener('scroll', off)
      root.removeEventListener('mouseleave', off)
    }
  }, [root, doc, readOnly])

  const open = (idx: number): void => {
    if (!doc) return
    const blocks = planBlocks(doc)
    const el = blocks[idx]
    if (!el) return
    setEditing(null)
    setDraft((d) => ({
      idx,
      quote: selectionQuote(el) || blockQuote(el),
      section: sectionOf(blocks, idx),
      text: d?.text ?? ''
    }))
  }

  const save = (sendNow: boolean): void => {
    if (!draft || !draft.text.trim()) return
    addComment(storeKey, {
      source: 'plan',
      ...(draft.section ? { section: draft.section } : {}),
      quote: draft.quote,
      text: draft.text.trim(),
      anchor: `${prefix}${draft.idx}`
    })
    setDraft(null)
    if (sendNow) onSendNow?.()
  }

  const where = (section?: string): string => (section ? `方案 · ${section}` : '方案')

  return (
    <>
      {hover && (
        <button
          type="button"
          className="rvplan__plus"
          style={{ top: hover.top, left: hover.left }}
          tabIndex={-1}
          aria-label="评论这一块"
          title="评论这一块 · 先选中一段再点 = 只引选中的那段"
          // 按下时别把正文里的选区折叠掉 —— 选中半句再点 + 的那半句就靠它。
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => open(hover.idx)}
        >
          +
        </button>
      )}
      {[...slots].map(([idx, slot]) =>
        createPortal(
          <>
            {(byIdx.get(idx) ?? []).map((c) =>
              editing?.id === c.id ? (
                <CommentEditor
                  key={c.id}
                  value={editing.text}
                  onChange={(text) => setEditing({ id: c.id, text })}
                  onCancel={() => setEditing(null)}
                  onSave={() => {
                    if (editing.text.trim()) updateComment(storeKey, c.id, editing.text.trim())
                    setEditing(null)
                  }}
                  saveLabel="保存"
                  where={where(c.section)}
                />
              ) : (
                <CommentCard
                  key={c.id}
                  c={c}
                  onEdit={() => {
                    setDraft(null)
                    setEditing({ id: c.id, text: c.text })
                  }}
                  onRemove={() => removeComment(storeKey, c.id)}
                />
              )
            )}
            {draft?.idx === idx && (
              <CommentEditor
                value={draft.text}
                onChange={(text) => setDraft((d) => (d ? { ...d, text } : d))}
                onCancel={() => setDraft(null)}
                onSave={() => save(false)}
                onSaveAndSend={onSendNow ? () => save(true) : undefined}
                where={`${where(draft.section)} · ${draft.quote.length > 40 ? `${draft.quote.slice(0, 40)}…` : draft.quote}`}
              />
            )}
          </>,
          slot,
          `rvplan-${idx}`
        )
      )}
    </>
  )
}

/**
 * C6: the Plan-Mode proposal, rendered as sanitized HTML with Approve/Adjust.
 *
 * 2026-11-19 从 App.tsx 搬来:加了按块评论之后它和上面那层是一体的,而且 App.tsx 里的东西
 * 没法单独挂起来测。
 */
export function PlanView({
  plan,
  tabId,
  onApprove,
  onAdjust,
  findBar
}: {
  /** 会话上那份方案(`tab.plan`)。理论上有 doc 标签就有它;真为 null 时说一句,别白屏。 */
  plan: PlanDoc | null
  /** 方案评论落在哪一格(`planKey(tabId)`),以及方案已经定了时把没发的评论转给哪条会话。 */
  tabId: string
  onApprove: () => void
  onAdjust: (message?: string) => void
  /** ⌘F 那条查找栏。**必须画在这块 `.planview` 里面** —— 整段理由在 FilePreviewPane 的
   *  同名 prop 上(一句话:栏的输入框落在区域锚点外面,再按一记 ⌘F 就被判成 chat)。 */
  findBar?: ReactNode
}) {
  // The note lets the user tell the AI *what* to change; an empty note falls back
  // to a bare "rethink it" so「让 AI 调整」never sends a reasonless deny.
  const [note, setNote] = useState('')
  // 「右面板那份文档」的焦点锚点(同 md 文件预览那一档)。⚠️ 这一句必须在
  // `if (!plan)` 那条提前 return **上面** —— hooks 不能条件调用。
  // key 给一个常量:一条会话只有一份方案,换会话时整个 PlanView 跟着重挂。
  const docRef = useDocRegion<HTMLDivElement>('plan')
  // 评论层要拿 `.planview` 当定位参照、在里面找正文 —— 和焦点锚点共用同一个 ref 回调。
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const rootRef = useCallback(
    (el: HTMLDivElement | null) => {
      docRef(el)
      setRoot(el)
    },
    [docRef]
  )
  const docKeys = useDocKeys(!!plan)
  const reviewKey = planKey(tabId)
  const pending = useReviewComments(reviewKey).length
  /** 「让 AI 调整」:备注 + 方案上攒的全部评论,拼成一段一次发出去。读篮子要现读(⌘⇧⏎ 是刚加完就发)。 */
  const adjust = (): void => {
    const cs = getComments(reviewKey)
    onAdjust(cs.length ? formatReviewMessage(cs, note) : note.trim() || undefined)
    clearComments(reviewKey)
  }
  /** 方案已经定了(别处批准 / 手机上批的),评论还没发 —— 转进这条会话的输入框篮子,随下一条消息走。 */
  const moveToComposer = (): void => {
    for (const { id: _id, ...c } of getComments(reviewKey)) addComment(tabId, c)
    clearComments(reviewKey)
  }
  if (!plan) return <div className="planview planview--empty empty-state empty-state--panel">这个对话还没有方案。</div>
  return (
    /* `data-focus-region="doc"` + `tabIndex={-1}` 成对出现,见 useDocRegion。
       ⚠️ 空态那一档(上面那条提前 return)**不挂**:那儿一个字的正文都没有,挂了就是
          "⌘F 开出一条搜什么都是 0/0 的栏"。 */
    <div className="planview" data-focus-region="doc" tabIndex={-1} ref={rootRef} onKeyDown={docKeys}>
      {findBar}
      {/* MarkdownView(memo):在下面那个 textarea 里打字**不能**重写方案正文的 innerHTML ——
          否则你在方案里选中一段想复制,一敲字选区就没了(和秘书那条同一个坑,见它的注释)。 */}
      <MarkdownView className="planview__doc markdown-body" text={plan.markdown} />
      {/* 方案定了就不再接新评论(没有出口了);已经挂着的卡还画着,底下那条负责把它们转走。 */}
      <PlanCommentLayer
        root={root}
        markdown={plan.markdown}
        storeKey={reviewKey}
        onSendNow={plan.decided ? undefined : adjust}
        readOnly={!!plan.decided}
      />
      {plan.decided ? (
        <>
          <ReviewBasketBar
            storeKey={reviewKey}
            hint="方案已经定了,这些没发出去"
            sendLabel="转到输入框"
            onSendNow={moveToComposer}
          />
          <div className="planview__decided">{plan.decided === 'allow' ? '✓ 已批准,AI 开始执行' : '已请 AI 调整方案'}</div>
        </>
      ) : (
        <div className="planview__decide">
          <ReviewBasketBar storeKey={reviewKey} hint="会随「让 AI 调整」一起发出 · 要批准得先清空" />
          <textarea
            className="planview__note"
            rows={2}
            placeholder={
              pending
                ? '再补一句总的说法(可留空,评论会一起发出)'
                : '想让 AI 怎么改?说一句它就照着改(留空 = 让它自己重想)· 鼠标停在方案某一块上,左边的 + 可以对着那块评'
            }
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (
                (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) &&
                !e.nativeEvent.isComposing &&
                (note.trim() || pending)
              ) {
                e.preventDefault()
                adjust()
              }
            }}
          />
          <div className="planview__actions">
            <button className="btn btn--ghost" type="button" onClick={adjust}>
              {pending ? `让 AI 调整(带 ${pending} 条评论)` : '让 AI 调整'}
            </button>
            {/* 有评论没发时不让批准:批准 = 照原样执行,那些评论就白写了 —— 而且是悄悄白写。 */}
            <button
              className="btn"
              type="button"
              onClick={onApprove}
              disabled={pending > 0}
              title={pending ? `还有 ${pending} 条评论没发 —— 发给 AI 调整,或者先清空再批准` : undefined}
            >
              批准方案
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
