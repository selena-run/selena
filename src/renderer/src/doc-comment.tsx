// md 文件的渲染预览里「选中一段 → 评论」(「代码」标签里的预览、右侧标签条上的文件预览)。
// 做法和会话里评回答完全一样(text-comment.tsx),进的也是**当前对话**那一格篮子,随它的下一条
// 消息发出。这里只说「文档」是什么:正文是哪个元素、写成 `path:line · 小节`。
//
// 文档和回答不一样的两处:
//   · **它会被改**。你在预览里改一段、AI 照着上一批评论改了文件,正文整片重写 —— 卡片靠原文
//     找回原处,行号跟着重算(`refresh`);那段字被改没了就不画,评论仍在篮子里。
//   · **这块面板会被卸载**(切标签、切文件)。没写完的框按「对话 + 路径」留着,切回来接着写。
//
// 双击、编辑模式下的单击归块编辑(md-block-edit.tsx),这边只在选区还在时才冒按钮,两边不打架。

import { useCallback, useContext, useMemo, useRef, type ReactNode } from 'react'
import { DOC_ATTR } from './find-doc'
import { sourceLines } from './md-source-line'
import type { ReviewComment } from './review-comments'
import { ReviewKeyCtx } from './review-ui'
import { locateIn, pickInScope, TextCommentLayer, type CommentTarget, type Located } from './text-comment'

/** `doc:<路径>:<起>-<止>`(路径里可以有冒号,贪婪匹配吃到最后一个)。 */
const ANCHOR_RE = /^doc:(.+):(\d+)-(\d+)$/
const anchorOf = (path: string, at: { start: number; end: number }): string => `doc:${path}:${at.start}-${at.end}`

const bodyOf = (root: Element): Element | null => root.querySelector(`[${DOC_ATTR}]`)

export function docTarget(path: string, text: string): CommentTarget {
  const place = (at: Located): Pick<ReviewComment, 'line' | 'endLine' | 'anchor'> => {
    const { line, endLine } = sourceLines(text, at.scope, at.range)
    return { line, endLine, anchor: anchorOf(path, at) }
  }
  return {
    pick: (root) => {
      const body = bodyOf(root)
      const span = body && pickInScope(body)
      return span && { scopeId: path, ...span }
    },
    scopeOf: (root, id) => (id === path ? bodyOf(root) : null),
    parse: (c) => {
      const m = c.source === 'doc' && c.anchor ? ANCHOR_RE.exec(c.anchor) : null
      return m && m[1] === path ? { scopeId: path, start: Number(m[2]), end: Number(m[3]) } : null
    },
    comment: (p, root) => {
      const at = locateIn(bodyOf(root), p.start, p.end, p.pin)
      return {
        source: 'doc',
        path,
        ...(at ? place(at) : { anchor: anchorOf(path, p) }),
        ...(p.section ? { section: p.section } : {}),
        quote: p.quote,
        pin: p.pin
      }
    },
    refresh: (c, at) => {
      const next = place(at)
      return next.line === c.line && next.endLine === c.endLine && next.anchor === c.anchor ? null : next
    },
    focusHome: '[data-focus-region]'
  }
}

/**
 * 放在 MarkdownView 的**旁边**、同一个父元素里(它自己不占地方)。
 *
 * @param path 缺席 = 这份不能评(验证镜像里的文件:路径和项目里的同名文件分不开,AI 会改错那份)。
 */
export function DocCommentLayer({ path, text }: { path: string | undefined; text: string }): ReactNode {
  const storeKey = useContext(ReviewKeyCtx)
  const rootRef = useRef<HTMLElement | null>(null)
  const mark = useCallback((el: HTMLElement | null): void => {
    rootRef.current = el?.parentElement ?? null
  }, [])
  const target = useMemo(() => (path ? docTarget(path, text) : null), [path, text])
  if (!storeKey || !target) return null
  const keep = `${storeKey}\n${path}`
  return (
    <>
      <span hidden ref={mark} />
      <TextCommentLayer key={keep} keep={keep} rootRef={rootRef} storeKey={storeKey} active target={target} />
    </>
  )
}
