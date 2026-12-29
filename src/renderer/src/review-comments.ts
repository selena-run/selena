// 「在改动 / 方案 / 文档 / 回答上评论,攒一批一次发回」—— 评论篮的数据层。
//
// ── 为什么是一个模块级的篮子,不是哪个组件的 state ─────────────────────────────
//   评论来自好几处:时间线里的 Edit 卡、「这一轮的改动」弹窗、右侧的方案、md 文件的预览。而发出去的地方
//   只有一个(输入框,或者方案的「让 AI 调整」)。这几处在组件树上隔得很远,弹窗关了再开、
//   会话切走再切回来,评论都得还在 —— 所以按 key 存在模块里,谁要谁订阅。
//
// ── key ───────────────────────────────────────────────────────────────────────
//   改动上的评论按**会话**(tab id)攒,随这条会话的下一条消息发出;方案上的评论另放一格
//   (`planKey`),因为它们的出口不一样:方案在等批准时,能让 AI 改方案的只有「让 AI 调整」
//   那条路(它答的是 ExitPlanMode 那次权限请求),往输入框里发一条普通消息解决不了这件事。
//
// ── 只在内存里 ────────────────────────────────────────────────────────────────
//   刻意不落盘:这是"还没发出去的草稿",重启之后锚点(行号、diff 里的位置)多半已经变了,
//   留着反而会把一条对着旧代码的评论发出去。代价是重启会丢掉没发的评论。

import { useSyncExternalStore } from 'react'

export interface ReviewComment {
  id: string
  /** chat = 在会话里 AI 的某段回答上选中一段评的(chat-comment.tsx);
   *  doc = 在一份 md 文件的渲染预览上选中一段评的(doc-comment.tsx)。 */
  source: 'diff' | 'plan' | 'doc' | 'chat'
  /** diff / doc:文件路径(弹窗里是仓库相对路径,Edit 卡上是工具给的那个路径,常是绝对路径)。 */
  path?: string
  /** diff / doc:行号(1 起)。拿不到(Edit 卡、对不回源文本的 md)就不填,靠 quote 让 AI 自己找。 */
  line?: number
  /** 区间评论的末行(含)。等于 line 或缺席 = 单行。 */
  endLine?: number
  /** 行号是哪一侧的:删掉的行只有旧版行号。 */
  side?: 'new' | 'old'
  /** plan / doc / chat:评论落在哪一节底下(最近的那个标题),给 AI 一个能 grep 的锚。 */
  section?: string
  /** 被评的原文。diff 行带上 `+ ` / `- ` / `  ` 前缀(AI 要知道这一行是加的还是删的)。 */
  quote: string
  /** 评论正文。 */
  text: string
  /** 界面锚点:这条评论画在哪一行底下。**不发出去**,只给视图认领用。 */
  anchor?: string
  /** doc / chat:选中的那段在正文文字流里的**原样**字串。**不发出去** —— 只给视图核对锚点还对不对
   *  (正文前面有张图从代码块变成 SVG 时偏移会挪,拿它重新找回原处)。 */
  pin?: string
}

const store = new Map<string, readonly ReviewComment[]>()
const subs = new Set<() => void>()
const EMPTY: readonly ReviewComment[] = []
let seq = 0

const emit = (): void => {
  for (const fn of subs) fn()
}

const set = (key: string, next: readonly ReviewComment[]): void => {
  if (next.length) store.set(key, next)
  else store.delete(key)
  emit()
}

/** 方案评论那一格的 key。 */
export const planKey = (tabId: string): string => `plan:${tabId}`

export function getComments(key: string): readonly ReviewComment[] {
  return store.get(key) ?? EMPTY
}

export function addComment(key: string, c: Omit<ReviewComment, 'id'>): string {
  const id = `rc${++seq}`
  set(key, [...getComments(key), { ...c, id }])
  return id
}

export function updateComment(key: string, id: string, text: string): void {
  set(
    key,
    getComments(key).map((c) => (c.id === id ? { ...c, text } : c))
  )
}

/** 正文变了,这条评论的位置跟着挪(行号、锚点)。 */
export function patchComment(key: string, id: string, patch: Partial<ReviewComment>): void {
  set(
    key,
    getComments(key).map((c) => (c.id === id ? { ...c, ...patch } : c))
  )
}

export function removeComment(key: string, id: string): void {
  set(
    key,
    getComments(key).filter((c) => c.id !== id)
  )
}

export function clearComments(key: string): void {
  if (store.has(key)) set(key, EMPTY)
}

/** 只给测试用:清掉所有格子。 */
export function resetReviewComments(): void {
  store.clear()
  emit()
}

const subscribe = (fn: () => void): (() => void) => {
  subs.add(fn)
  return () => {
    subs.delete(fn)
  }
}

/** 订阅一格。返回的数组引用只在这一格变了时才换(没有评论时恒为同一个空数组)。 */
export function useReviewComments(key: string): readonly ReviewComment[] {
  return useSyncExternalStore(
    subscribe,
    () => getComments(key),
    () => EMPTY
  )
}

// ── 拼成发给 AI 的那段话 ──────────────────────────────────────────────────────

/** 一条评论引用的原文最多带几行。再多就截掉并写明共几行 —— 不默默截(截了 AI 会当成全部)。 */
export const QUOTE_MAX_LINES = 12

/** 这条评论在哪儿 —— AI 拿它去定位,所以写成它能直接用的形状(`path:line`)。 */
export function commentWhere(c: ReviewComment): string {
  if (c.source === 'plan') return c.section ? `方案 · ${c.section}` : '方案'
  if (c.source === 'chat') return c.section ? `回答 · ${c.section}` : '回答'
  const path = c.path || '(未命名文件)'
  const span = c.endLine != null && c.endLine !== c.line ? `${c.line}-${c.endLine}` : `${c.line}`
  if (c.source === 'doc') return `${path}${c.line == null ? '' : `:${span}`}${c.section ? ` · ${c.section}` : ''}`
  if (c.line == null) return path
  return c.side === 'old' ? `${path}(旧版第 ${span} 行,已删)` : `${path}:${span}`
}

const SOURCE_NAME: Record<ReviewComment['source'], string> = { diff: '改动', plan: '方案', doc: '文档', chat: '回答' }

/** 抬头里「在什么上」:改动 / 方案 / 文档 / 你的回答,混着来就按这个顺序连起来(改动、方案和回答)。 */
function whatOf(comments: readonly ReviewComment[]): string {
  const names = (['diff', 'plan', 'doc', 'chat'] as const).filter((s) => comments.some((c) => c.source === s)).map((s) => SOURCE_NAME[s])
  // 单独评回答时说「你的回答」—— 读的是 AI,"回答"二字不带主语它会以为是别人的回答。
  if (names.length === 1) return names[0] === '回答' ? '你的回答' : names[0]
  return `${names.slice(0, -1).join('、')}和${names[names.length - 1]}`
}

function quoteBlock(quote: string): string {
  const lines = quote.replace(/\s+$/, '').split('\n')
  const shown = lines.slice(0, QUOTE_MAX_LINES).map((l) => `> ${l}`)
  if (lines.length > QUOTE_MAX_LINES) shown.push(`> …(共 ${lines.length} 行,只引了前 ${QUOTE_MAX_LINES} 行)`)
  return shown.join('\n')
}

/**
 * 一批评论 → 一段用户消息。`lead` 是用户自己在输入框里打的那句话(有就放最前面 —— 那是他
 * 对这批评论的总说法,比如"按这些改,改完跑一下测试")。
 *
 * 形状(给 AI 看的,也是气泡里用户看得到的那段):
 *
 *     我在改动上留了 2 条评论,请逐条处理:
 *
 *     1. src/a.ts:42
 *     > + const x = 1
 *     改成常量。
 */
export function formatReviewMessage(comments: readonly ReviewComment[], lead = ''): string {
  if (!comments.length) return lead.trim()
  const head = `我在${whatOf(comments)}上留了 ${comments.length} 条评论,请逐条处理:`
  const body = comments
    .map((c, i) => {
      const parts = [`${i + 1}. ${commentWhere(c)}`]
      if (c.quote.trim()) parts.push(quoteBlock(c.quote))
      parts.push(c.text.trim())
      return parts.join('\n')
    })
    .join('\n\n')
  const t = lead.trim()
  return t ? `${t}\n\n${head}\n\n${body}` : `${head}\n\n${body}`
}

// ── diff 行号 ──────────────────────────────────────────────────────────────────

/**
 * git hunk 里每一行的行号:未变 / 新增的行取**新版**行号,删掉的行只有**旧版**行号。
 * `\ No newline at end of file` 那种标记不是一行,返回 null(它不该有评论入口)。
 */
export function hunkLineNumbers(
  hunk: { oldStart: number; newStart: number; lines: ReadonlyArray<{ kind: string }> }
): Array<{ line: number; side: 'new' | 'old' } | null> {
  let o = hunk.oldStart
  let n = hunk.newStart
  return hunk.lines.map((l) => {
    if (l.kind === ' ') {
      o++
      return { line: n++, side: 'new' }
    }
    if (l.kind === '+') return { line: n++, side: 'new' }
    if (l.kind === '-') return { line: o++, side: 'old' }
    return null
  })
}

/**
 * 一段选中的行 → 评论上写的那个行号区间。
 *
 * 区间里只要有一行在新版里(未变 / 新增),就按**新版**行号报 —— AI 改的是现在的文件,
 * 旧版行号对它没用;删掉的那几行照样进 quote(带 `- `),它看得到。整段都是删掉的行,
 * 才退回报旧版行号。
 */
export function spanOf(
  nums: ReadonlyArray<{ line: number; side: 'new' | 'old' } | null>
): Pick<ReviewComment, 'line' | 'endLine' | 'side'> {
  const real = nums.filter((x): x is { line: number; side: 'new' | 'old' } => x != null)
  const news = real.filter((x) => x.side === 'new')
  const pick = news.length ? news : real
  if (!pick.length) return {}
  const line = pick[0].line
  const end = pick[pick.length - 1].line
  return { line, ...(end !== line ? { endLine: end } : {}), side: news.length ? 'new' : 'old' }
}
