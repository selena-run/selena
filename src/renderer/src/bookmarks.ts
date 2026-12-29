// 书签(⌃X r m / b / l)记的是什么、过后怎么认回那一处。纯函数,没有 DOM。
//
// 三种都不指望「第几个」原封不动:代码在上面加一行就全错位,对话的条目编号每次载入都重排。
// 所以各带一份**原文**(那一行 / 那一节的标题 / 那一条的开头),跳的时候拿它去对,对不上就是没了。

interface CodeAt {
  kind: 'code'
  /** 项目相对路径;项目外面的是绝对路径。 */
  path: string
  /** 从 1 数起。 */
  line: number
  /** 那一行的原文。 */
  text: string
}
interface FileAt {
  kind: 'file'
  path: string
  /** 停在哪一节(正文里那个标题的 id);说不出是哪一节就是空串。 */
  anchor: string
  /** 那一节的标题。 */
  heading: string
}
export interface ChatAt {
  kind: 'chat'
  sessionId: string
  /** 对话的标题 —— 给人看,也是重新打开它时标签上的字。 */
  title: string
  who: 'user' | 'assistant'
  /** 那一条自己的编号,没有就是空串:从历史里载回来的多半没有。 */
  uuid: string
  /** 那一条的开头。 */
  text: string
  /** 开头一样的里头它是第几条(「继续」能说上十遍)。 */
  nth: number
  /** 光标停在那一条的第几个字。 */
  offset: number
}
export type BookmarkAt = CodeAt | FileAt | ChatAt
export type Bookmark = BookmarkAt & { name: string }

/** 每个项目一串,最近记的在最前。 */
export type Bookmarks = Readonly<Record<string, readonly Bookmark[]>>

/** 原文记多长。认得出就够,一行几十万字的压缩产物不能整行进存档。 */
const TEXT_MAX = 200
const clip = (s: string): string => s.trim().slice(0, TEXT_MAX)
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

export const lineText = (source: string, line: number): string => clip(source.split('\n')[line - 1] ?? '')

/** 那一行现在在第几行:原来那行还是它就是它,不是就往两头找最近的。null = 整份里都没有。 */
export function findLine(source: string, line: number, text: string): number | null {
  const lines = source.split('\n')
  for (let d = 0; d < lines.length + line; d++) {
    for (const at of [line - d, line + d]) if (at >= 1 && at <= lines.length && clip(lines[at - 1]) === text) return at
  }
  return null
}

/** 对话里的一条。开着的对话和盘上那份记录字段名一样,所以两边都拿它认。 */
export interface Said {
  kind: string
  text?: string
  rewindUuid?: string
  sourceUuid?: string
}

const uuidOf = (m: Said): string => m.rewindUuid ?? m.sourceUuid ?? ''
/** 按「开头是它」认:记的时候她可能还没说完。 */
const sameStart = (b: Pick<ChatAt, 'who' | 'text'>, m: Said): boolean => m.kind === b.who && clip(m.text ?? '').startsWith(b.text)

/** `at` 那一条;它不是谁说的话(工具卡、通知)就往前退到最近的一句。null = 前面一句都没有。 */
export function saidAt(items: readonly Said[], at: number): (Pick<ChatAt, 'who' | 'uuid' | 'text' | 'nth'> & { at: number }) | null {
  for (let i = at; i >= 0; i--) {
    const m = items[i]
    if (m?.kind !== 'user' && m?.kind !== 'assistant') continue
    const it = { who: m.kind, text: clip(m.text ?? '') } as const
    return { ...it, uuid: uuidOf(m), nth: items.slice(0, i).filter((x) => sameStart(it, x)).length, at: i }
  }
  return null
}

/** 那一条现在排第几。-1 = 没有了。 */
export function findSaid(items: readonly Said[], b: ChatAt): number {
  const byId = b.uuid ? items.findIndex((m) => uuidOf(m) === b.uuid) : -1
  if (byId >= 0) return byId
  const same = items.flatMap((m, i) => (sameStart(b, m) ? [i] : []))
  return same[b.nth] ?? same.at(-1) ?? -1
}

/** 底栏里预填的名字。 */
export function defaultName(b: BookmarkAt): string {
  if (b.kind === 'code') return `${base(b.path)}:${b.line}`
  if (b.kind === 'file') return base(b.path) + (b.heading && ` › ${b.heading}`)
  return `${b.title} › ${oneLine(b.text).slice(0, 20) || '(图片)'}`
}

/** 名字旁边那行小字:它在哪儿。 */
export function whereOf(b: BookmarkAt): string {
  if (b.kind === 'code') return `${b.path}:${b.line}  ${b.text}`
  if (b.kind === 'file') return b.path + (b.heading && ` › ${b.heading}`)
  return `对话「${b.title}」 ${oneLine(b.text)}`
}

/** 同名的换成这一枚。 */
export const put = (had: readonly Bookmark[], b: Bookmark): Bookmark[] => [b, ...had.filter((x) => x.name !== b.name)]

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const count = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0)

function coerceOne(raw: unknown): Bookmark | null {
  const o = (raw ?? {}) as Record<string, unknown>
  const name = str(o['name'])
  const path = str(o['path'])
  const text = str(o['text'])
  if (!name) return null
  if (o['kind'] === 'code') return path && count(o['line']) ? { name, kind: 'code', path, line: count(o['line']), text } : null
  if (o['kind'] === 'file') return path ? { name, kind: 'file', path, anchor: str(o['anchor']), heading: str(o['heading']) } : null
  const { who } = o
  const sessionId = str(o['sessionId'])
  if (o['kind'] !== 'chat' || !sessionId || (who !== 'user' && who !== 'assistant')) return null
  return { name, kind: 'chat', sessionId, title: str(o['title']), who, uuid: str(o['uuid']), text, nth: count(o['nth']), offset: count(o['offset']) }
}

/** 存档里读回来的。一枚认不出就丢那一枚,别的照留。 */
export function coerceBookmarks(raw: unknown): Bookmarks {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, Bookmark[]> = {}
  for (const [pid, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue
    const kept = list.map(coerceOne).filter((b) => b !== null)
    if (kept.length > 0) out[pid] = kept
  }
  return out
}
