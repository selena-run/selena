// 会话时间线里「在 AI 的回答上选中一段 → 评论」。数据进 review-comments.ts 里**这条会话**那一格
// (tab id)—— 和 Edit 卡 / 「这一轮的改动」上的 diff 评论同一个篮子,随下一条消息发出。
// 选区、插槽、高亮这些和 md 文档共用的部分在 text-comment.tsx,这里只说「回答」是什么。
//
// ── 粒度:选区,不是块 ─────────────────────────────────────────────────────────
//   方案那边按块评(左边冒 +),因为方案是一份要逐块过的文档。回答是聊天,要评的常常是半句话
//   (「峰值 48 份」这个数怎么来的),所以入口是**选区**:选中一段,选区上方浮起「评论」。
//   只在 AI 回答里、选区两端落在同一条回答里时出现;流式输出中那条不出现(字还在长,偏移会挪)。
//   例外是三击整段:最后一段的终点会被 Chromium 拖到下一行开头 —— 越出去那截没选中别的字就收回来
//   (见 text-comment.tsx 的 overshootOnly)。
//   有没有浮钮只看「此刻有没有合格选区」,不看选区是怎么来的(拖、双击、三击、Shift+方向键)。
//   ⌘C 照常复制 —— 这颗按钮不抢任何已有的键,自己那记 ⌘⇧M 只在有合格选区时才认。

import type { ReactNode, RefObject } from 'react'
import { elOf, pickInScope, TextCommentLayer, type CommentTarget, type TargetPick } from './text-comment'

const MSG_SEL = '.msg--assistant'
/** 时间线上夹在两行之间的零碎(开始时刻、「09:18 · 用时 3 分钟」、日期线),不算谁的内容。 */
const CHROME_SEL = '.tl__who,.tl__time,.tl__daybreak'
/** `chat:<item id>:<起>-<止>` */
const ANCHOR_RE = /^chat:(.+):(\d+)-(\d+)$/

/** 此刻的选区能不能评:两端在同一条、已经说完的回答里,且选中的不全是空白。 */
export function pickFromSelection(root: Element): TargetPick | null {
  const sel = root.ownerDocument.getSelection()
  if (!sel || sel.rangeCount !== 1) return null
  const msg = elOf(sel.getRangeAt(0).startContainer)?.closest(MSG_SEL)
  if (!msg || !root.contains(msg) || msg.classList.contains('is-streaming')) return null
  const scopeId = msg.closest('.chat__row')?.getAttribute('data-row')
  const span = scopeId ? pickInScope(msg, CHROME_SEL) : null
  return span && { scopeId: scopeId!, ...span }
}

const CHAT_TARGET: CommentTarget = {
  pick: pickFromSelection,
  scopeOf: (root, id) => root.querySelector(`.chat__row[data-row="${CSS.escape(id)}"] ${MSG_SEL}`),
  parse: (c) => {
    const m = c.source === 'chat' && c.anchor ? ANCHOR_RE.exec(c.anchor) : null
    return m && { scopeId: m[1], start: Number(m[2]), end: Number(m[3]) }
  },
  comment: (p) => ({
    source: 'chat',
    ...(p.section ? { section: p.section } : {}),
    quote: p.quote,
    anchor: `chat:${p.scopeId}:${p.start}-${p.end}`,
    pin: p.pin
  })
}

/**
 * @param rootRef 这条会话的 `.chat__log`。
 * @param active  活跃那份才接选区 / 快捷键;藏着的那几份只负责把已有的卡画在原处。
 */
export function ChatCommentLayer(props: {
  rootRef: RefObject<HTMLElement | null>
  storeKey: string
  active: boolean
}): ReactNode {
  return <TextCommentLayer {...props} target={CHAT_TARGET} />
}
