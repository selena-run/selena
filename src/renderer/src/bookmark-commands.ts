// **书签**:⌃X r m 在这儿记一枚,⌃X r b 打名字跳过去,⌃X r l 列出来(跳 / 改名 / 删)。
// 记的是什么、怎么认回来在 bookmarks.ts;打开文件、切对话要 App 动手,由它摆成 BookmarkHost 递进来。
//
// 三种落点都**先对上再动身**:要去的那一处已经没了,就说清楚没的是什么、问一句删不删 ——
// 照着旧行号硬跳,人会停在一行不相干的代码上而不自知。

import {
  defaultName,
  findLine,
  findSaid,
  put,
  saidAt,
  whereOf,
  type Bookmark,
  type BookmarkAt,
  type ChatAt,
  type Said
} from './bookmarks'
import { message } from './echo'
import { candidateHits } from './emacs/minibuffer'
import { openHelm } from './helm'
import { rankBy } from './helm-sources'
import { commandFocus } from './local-command'
import { readString } from './minibuffer'
import { addrOf, pointOf, pointVisible, scrollerFor, type PointAddr } from './point'
import { baseName, renderMarkdown } from './ui-shared'
import type { HelmSource } from './emacs/helm'

export interface BookmarkHost {
  /** 这个项目的,最近记的在最前。现问现答:列表能被 helm-resume 原样开回来。 */
  all: () => readonly Bookmark[]
  save: (change: (had: readonly Bookmark[]) => Bookmark[]) => void
  /** 动手前问一句:列出来的这些、这么做,对吗。 */
  ask: (title: string, label: string, rows: readonly string[]) => Promise<boolean>
  /** 要动身了:记下此刻这一处,好让 ⌥, 回得来;再把光标从正打着字的地方放开,不然新打开的那份不敢接。 */
  leave: () => void

  /** null = 没有这个文件,**或者节点没连上**(读文件那条路分不出这两种);`truncated` = 太大或者是二进制,正文不全。 */
  read: (path: string) => Promise<{ content: string; truncated: boolean } | null>
  /** 这个项目的节点答不答话。 */
  connected: () => Promise<boolean>
  openCode: (path: string, line: number) => void
  /** 右侧露着的那份文档、图片,停在哪一节(说不出就是空串)。露着的不是文件(网页、方案)给 null。 */
  docAtHand: () => { path: string; anchor: string } | null
  openDoc: (path: string, anchor: string) => void

  /** 眼前这条对话。`log` = 它的对话记录画在哪。 */
  chatAtHand: () => { sessionId: string | null; title: string; items: readonly ChatRow[]; log: HTMLElement | null } | null
  /** 这个项目开着的标签里,是这条对话的那个。 */
  openTab: (sessionId: string) => { id: string; items: readonly Said[] } | null
  /** 一条对话在盘上记着的那份。`error` = 够不着存它的那台机器,不等于没有。 */
  transcript: (sessionId: string) => Promise<{ items: readonly Said[] | null; error?: string }>
  /** 切到那个标签(null = 从历史里重新打开)的那一条上。 */
  showSaid: (tabId: string | null, at: ChatAt) => void
}
type ChatRow = Said & { id: number }

const NONE = '这个项目还没有书签 —— 先在代码、文档或对话里记一枚'
const errorOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const short = (s: string): string => (s.length > 60 ? `${s.slice(0, 60)}…` : s)

/** 对话里眼下是哪一处:光标在记录里而且看得见就是它,不然是眼前正中那一条(跳回来时也摆在正中)。 */
function eyeIn(log: HTMLElement): PointAddr | null {
  const point = log.contains(commandFocus()) && pointVisible(log) ? pointOf(log) : null
  if (point) return point
  const view = scrollerFor(log).getBoundingClientRect()
  const mid = view.top + view.height / 2
  const hit = document.caretRangeFromPoint?.(view.left + view.width / 2, mid)
  const at = hit && log.contains(hit.startContainer) ? addrOf(hit.startContainer, hit.startOffset) : null
  if (at) return at
  const rows = [...log.querySelectorAll<HTMLElement>('.chat__row')]
  const row = rows.find((el) => el.getBoundingClientRect().bottom > mid) ?? rows.at(-1)
  return row ? { row: row.dataset.row ?? '', offset: 0 } : null
}

/** 眼前这条对话记成书签。一句话 = 记不了,为什么。 */
export function chatBookmark(chat: ReturnType<BookmarkHost['chatAtHand']>): BookmarkAt | string {
  if (!chat?.sessionId) return '这个对话还没发过话,没东西可记'
  const at = chat.log && eyeIn(chat.log)
  const i = at ? chat.items.findIndex((m) => String(m.id) === at.row) : -1
  // 那一格不是时间线里的一条(末尾那张等你答的卡)就从最后一条往前认。
  const said = saidAt(chat.items, i < 0 ? chat.items.length - 1 : i)
  if (!said) return '这个对话里还没有能记的话'
  const { at: row, ...rest } = said
  return { kind: 'chat', sessionId: chat.sessionId, title: chat.title, ...rest, offset: row === i && at ? at.offset : 0 }
}

/** ⌃X r m。`at` 是一句话时说的是为什么记不了。 */
export async function setBookmark(h: BookmarkHost, at: BookmarkAt | string): Promise<void> {
  if (typeof at === 'string') return message(at)
  const name = (
    await readString({ prompt: '书签叫什么', initial: defaultName(at), hint: short(whereOf(at)), okLabel: '记下' })
  )?.trim()
  if (!name) return
  const moved = h.all().some((b) => b.name === name)
  h.save((had) => put(had, { ...at, name }))
  message(moved ? `「${name}」改成记这儿了` : `记下了书签「${name}」`)
}

const drop = (h: BookmarkHost, bs: readonly Bookmark[]): void => {
  const names = new Set(bs.map((b) => b.name))
  h.save((had) => had.filter((b) => !names.has(b.name)))
  message(bs.length === 1 ? `删掉了书签「${bs[0].name}」` : `删掉了 ${bs.length} 枚书签`)
}

async function goTo(h: BookmarkHost, b: Bookmark): Promise<void> {
  // 底栏、列表收起时还要把光标送回原处,排在它后面动身。
  await new Promise((r) => requestAnimationFrame(r))
  const gone = async (why: string): Promise<void> => {
    if (await h.ask(why, '删掉这枚书签', [b.name])) drop(h, [b])
  }
  if (b.kind === 'chat') {
    const open = h.openTab(b.sessionId)
    if (!open || findSaid(open.items, b) < 0) {
      // 开着的那份可能正在载入、没载成,或者刚回退过 —— 有没有这一条以盘上的为准。
      const log = await h.transcript(b.sessionId).catch((e: unknown) => ({ items: null, error: errorOf(e) }))
      if (log.error) return message(`读不到对话「${b.title}」:${log.error}`)
      if (!log.items?.length) return gone(`对话「${b.title}」已经不在了`)
      if (findSaid(log.items, b) < 0) return gone(`对话「${b.title}」里已经没有这一条了:${short(b.text)}`)
      if (open) return message(`「${b.title}」那个标签里还没有这一条 —— 等它载完再跳,或者关掉它再跳(会从历史里打开)`)
    }
    h.leave()
    return h.showSaid(open?.id ?? null, b)
  }
  const f = await h
    .read(b.path)
    .then(async (got) => got ?? ((await h.connected()) ? null : '节点没连上'))
    .catch(errorOf)
  if (typeof f === 'string') return message(`读不到 ${b.path}:${f}`)
  if (!f) return gone(`没有 ${b.path} 这个文件了`)
  if (b.kind === 'file') {
    // 网页里有哪几节在这头看不出来,只管打开。正文里的 id 由排版那一步给,所以照它排一遍再找。
    const isMd = /\.(md|markdown)$/i.test(b.path)
    if (b.anchor && isMd && !f.truncated && !renderMarkdown(f.content, true).includes(`id="${b.anchor}"`))
      return gone(`${baseName(b.path)} 里已经没有「${b.heading}」这一节了`)
    h.leave()
    return h.openDoc(b.path, b.anchor)
  }
  const line = f.truncated ? b.line : findLine(f.content, b.line, b.text)
  if (line === null) return gone(`${baseName(b.path)} 里已经没有这一行了:${short(b.text)}`)
  h.leave()
  h.openCode(b.path, line)
  if (line === b.line) return
  h.save((had) => had.map((x) => (x.name === b.name ? { ...b, line } : x)))
  message(`「${b.name}」现在在第 ${line} 行 —— 记的时候是第 ${b.line} 行`)
}

/** ⌃X r b。 */
export async function jumpBookmark(h: BookmarkHost): Promise<void> {
  if (h.all().length === 0) return message(NONE)
  const where = new Map(h.all().map((b) => [b.name, short(whereOf(b))]))
  const name = await readString({
    prompt: '跳到哪一枚书签',
    candidates: [...where.keys()],
    meta: (n) => where.get(n) ?? '',
    requireMatch: true,
    takeTop: true,
    okLabel: '跳过去',
    historyKey: 'bookmark'
  })
  const b = h.all().find((x) => x.name === name)
  if (b) await goTo(h, b)
}

export function bookmarkSource(h: BookmarkHost): HelmSource<Bookmark> {
  const line = (b: Bookmark): string => `${b.name} ${whereOf(b)}`
  return {
    id: 'bookmarks',
    title: '书签',
    keyOf: (b) => b.name,
    candidates: (q) => rankBy(q, h.all(), line),
    render: (b, q) => {
      const hits = candidateHits(q, line(b))
      return {
        main: b.name,
        mainHits: hits,
        mainProse: true,
        meta: whereOf(b),
        metaHits: hits,
        metaOffset: b.name.length + 1,
        title: whereOf(b)
      }
    },
    actions: [
      { key: 'j', label: '跳过去', bulk: false, run: ([b]) => goTo(h, b) },
      {
        key: 'r',
        label: '改名',
        chord: 'alt+shift+r',
        bulk: false,
        run: async ([b]) => {
          const name = (await readString({ prompt: '改叫什么', initial: b.name, okLabel: '改名' }))?.trim()
          if (!name || name === b.name) return
          if (h.all().some((x) => x.name === name)) return message(`已经有一枚叫「${name}」的了,没改`)
          h.save((had) => had.map((x) => (x.name === b.name ? { ...x, name } : x)))
          message(`改名成「${name}」`)
        }
      },
      { key: 'd', label: '删掉', chord: 'alt+shift+d', run: (bs) => drop(h, bs) }
    ]
  }
}

/** ⌃X r l。 */
export function listBookmarks(h: BookmarkHost): void {
  if (h.all().length === 0) return message(NONE)
  void openHelm({ name: '书签', placeholder: '跳到哪一枚', sources: [bookmarkSource(h)] })
}
