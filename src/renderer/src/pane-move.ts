// ⌥M w ⇥(回上一块待过的面板)和 ⌥M w 加方向键(光标往那个方向挪一块)。
//
// ⌃X o 那一圈的先后是写死的(pane-cycle.ts),这两样都不能照抄:「上一块」要记得人去过哪儿,
// 「左边」要看这一刻屏幕上谁在左边 —— 栏会收、草稿纸会占半边、文件树只在「代码」那一档里有。
//
// 只算「该去谁」,真正把光标送过去的是 App.tsx 的 focusPane。

import { onScreen, stepPane, type PaneId } from './pane-cycle'

// ── 上一块 ──────────────────────────────────────────────────────────────────

/** 待过的那几块,最近的在前。 */
let recent: readonly PaneId[] = []

/** 光标到了这一块。null(点了空白处、在助理面板里)不算去过哪儿。 */
export function notePane(pane: PaneId | null): void {
  if (pane && recent[0] !== pane) recent = [pane, ...recent.filter((p) => p !== pane)]
}

export const recentPanes = (): readonly PaneId[] => recent

/** 清空(单测用)。 */
export const resetRecentPanes = (): void => void (recent = [])

/**
 * 上一块待过、此刻还看得见的。看得见的几块里只待过眼前这一块时,就是 ⌃X o 会去的那块 ——
 * Emacs 里只要还有第二扇窗,这个键就一定换得过去。null = 没有第二块。
 */
export function lastPane(panes: readonly PaneId[], from: PaneId | null, order: readonly PaneId[]): PaneId | null {
  return order.find((p) => p !== from && panes.includes(p)) ?? stepPane(panes, from, 1)
}

// ── 往一个方向走 ────────────────────────────────────────────────────────────

export type Direction = 'left' | 'down' | 'up' | 'right'
export type Box = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>

/** 栏和栏之间可能隔着一条能拖的缝,也可能互相压着一两个像素。 */
const SLACK = 6

const gap = (a: Box, b: Box, dir: Direction): number =>
  dir === 'left' ? a.left - b.right : dir === 'right' ? b.left - a.right : dir === 'up' ? a.top - b.bottom : b.top - a.bottom

/** 另一个方向上并排着多长。不并排的(左上角对右下角)不算「在那一边」。 */
const facing = (a: Box, b: Box, dir: Direction): number =>
  dir === 'left' || dir === 'right'
    ? Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    : Math.min(a.right, b.right) - Math.max(a.left, b.left)

/**
 * `from` 那一边紧挨着的一块。null = 那一边没有了。
 *
 * 紧挨着的不止一块时(终端上面是历史、对话、右侧一整排),去最近待过的那块,都没待过就去挨着最长的。
 * Emacs 看的是光标在第几列 —— 照那样办,终端的光标几乎总贴着左边,往上就老是跳进历史栏。
 */
export function paneToward(
  boxes: ReadonlyMap<PaneId, Box>,
  from: PaneId,
  dir: Direction,
  order: readonly PaneId[]
): PaneId | null {
  const here = boxes.get(from)
  if (!here) return null
  const there = [...boxes].filter(([id, b]) => id !== from && gap(here, b, dir) >= -SLACK && facing(here, b, dir) > SLACK)
  const nearest = Math.min(...there.map(([, b]) => gap(here, b, dir)))
  const rank = (id: PaneId): number => (order.includes(id) ? order.indexOf(id) : order.length)
  const [best] = there
    .filter(([, b]) => gap(here, b, dir) <= nearest + SLACK)
    .sort(([p, a], [q, b]) => rank(p) - rank(q) || facing(here, b, dir) - facing(here, a, dir))
  return best?.[0] ?? null
}

/** 走 `n` 块;半路没有了就停在最边上那块。一步都走不动才是 null。 */
export function walkPanes(
  boxes: ReadonlyMap<PaneId, Box>,
  from: PaneId,
  dir: Direction,
  n: number,
  order: readonly PaneId[]
): PaneId | null {
  let at = from
  for (let i = 0; i < Math.max(1, n); i++) {
    const to = paneToward(boxes, at, dir, order)
    if (!to) break
    at = to
  }
  return at === from ? null : at
}

// ── 每一块此刻在屏幕上的哪儿 ────────────────────────────────────────────────

const ELEMENT: Readonly<Record<PaneId, readonly string[]>> = {
  // 占半边的草稿纸只有那张纸算数;占满的几层铺的都是 `.panes` 那一片,终端还在它下面。
  cover: ['.scratch.is-left .scratch__box, .scratch.is-right .scratch__box', '.panes'],
  result: ['.scratch__resultdrawer'],
  composer: ['.panes > .pane--chat'],
  right: ['.panes > .pane--preview'],
  filetree: ['.editor__tree:not(.editor__tree--collapsed)'],
  terminal: ['.termdock:not(.termdock--hidden)'],
  history: ['.panes > .sidebar']
}

function boxOf(pane: PaneId): Box | null {
  // 各个项目的编辑器都留在页面里,藏着的那几份没有大小。
  const el = ELEMENT[pane].flatMap(onScreen).find((e) => e.getBoundingClientRect().width > 0)
  if (!el) return null
  const { left, top, right, bottom } = el.getBoundingClientRect()
  return { left, top, right, bottom }
}

/** 盖住 / 分走了一条竖的之后还剩哪一截。 */
const cut = (b: Box, by: Box): Box =>
  by.left - b.left < b.right - by.right ? { ...b, left: Math.max(b.left, by.right) } : { ...b, right: Math.min(b.right, by.left) }

/** 草稿纸让出结果抽屉那一条之后的正文。抽屉贴着右边或者下边,离哪头的左上角远就是贴着哪边。 */
const besideDrawer = (paper: Box, drawer: Box): Box =>
  drawer.left - paper.left > drawer.top - paper.top ? { ...paper, right: drawer.left } : { ...paper, bottom: drawer.top }

/**
 * `panes` 里每一块露着的那一片。`docFull` 时右侧那份文档占着整个窗口。
 * 被草稿纸整个盖住的不在里头。
 */
export function paneBoxes(panes: readonly PaneId[], docFull: boolean): Map<PaneId, Box> {
  const boxes = new Map<PaneId, Box>()
  for (const id of panes) {
    const box = docFull && id === 'right' ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : boxOf(id)
    if (box) boxes.set(id, box)
  }
  const [right, tree, cover, drawer] = (['right', 'filetree', 'cover', 'result'] as const).map((id) => boxes.get(id))
  // 文件树长在右侧面板里头,占它一条。
  if (right && tree) boxes.set('right', cut(right, tree))
  if (cover) {
    for (const [id, b] of boxes) {
      if (id === 'cover' || id === 'result' || facing(b, cover, 'left') <= 0 || facing(b, cover, 'up') <= 0) continue
      const left = cut(b, cover)
      if (left.right - left.left > SLACK) boxes.set(id, left)
      else boxes.delete(id)
    }
    if (drawer) boxes.set('cover', besideDrawer(cover, drawer))
  }
  return boxes
}
