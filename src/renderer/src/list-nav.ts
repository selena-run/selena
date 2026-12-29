// 键盘驱动的列表里,「下一个 / 上一个」到底按什么键 —— 一处定义,三处共用
// (⌘P 快速打开、composer「+」里的项目文件、composer 的 @ 引用)。
//
// 为什么要抽出来:同一个手势在其中一处不成立就是坑 —— 三个长得一样的候选列表,
// 一个认 ⌃N 另一个不认,用户只会觉得"有时候好使"。纯函数、零依赖,所以能单测。

/** ↑↓ 与 emacs 的 ⌃N/⌃P 都算导航;null = 不是导航键,调用方照旧处理这一记按键。 */
export type ListNav = 'next' | 'prev' | null

/**
 * 这一记按键是不是「下一个 / 上一个」?
 *
 * 认两套:方向键 ↑↓,以及 emacs 的 **⌃N / ⌃P**(用户 2026-08-05 要求「等同于上下键」)。
 * 只认**纯** ⌃(不带 ⌘/⌥/⇧)—— ⌃⇧N 之类留给别人,免得把将来的绑定一起吞掉。
 *
 * ⚠️ **非 mac 上浮层里的 ⌃P 到不了这里**:那边 `quick-open` 的默认键位就是 `ctrl+p`,
 * 主进程的 `before-input-event` 会先匹配上并 `preventDefault`(见 main/index.ts 的
 * routeShortcut),于是这一记按键根本不进渲染层。⌃N 不受影响,方向键也不受影响。
 * mac 上 mod=⌘,`quick-open` 是 ⌘P,与 ⌃P 不冲突 —— 两个键各干各的。
 *
 * 取 `key` 而不是 `code`:⌃N 在任何键盘布局下 `key` 都是 'n',而这里要的正是"字母 n"。
 */
export function listNavKey(e: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): ListNav {
  if (e.key === 'ArrowDown') return 'next'
  if (e.key === 'ArrowUp') return 'prev'
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null
  const k = e.key.toLowerCase()
  if (k === 'n') return 'next'
  if (k === 'p') return 'prev'
  return null
}

/**
 * 同一个问题的**横排**版本:方向键 ←→,以及 emacs 的 **⌃F / ⌃B**(forward / backward char)。
 *
 * 为什么要单独一个而不是让 listNavKey 把四个方向都收了:竖列表里 ←→ 已经另有含义 ——
 * 文件树用它展开/收起目录。一个函数收四个方向,那两处就得再写规则把 ←→ 摘回去,
 * 而"摘回去"这种反向规则是看不见的。**轴是调用方的事实**,所以由调用方选函数。
 *
 * ⚠️ 和 listNavKey 同一个坑:非 mac 上 mod=Ctrl,所以 ⌃F/⌃B 有可能被主进程的 global
 * 键位抢在前面(`before-input-event` 先匹配、先 preventDefault)。默认表里这两个位子是空的,
 * 但用户改绑之后就说不准 —— 方向键那条路不受影响,是这一族的兜底。
 */
export function rowNavKey(e: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): ListNav {
  if (e.key === 'ArrowRight') return 'next'
  if (e.key === 'ArrowLeft') return 'prev'
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null
  const k = e.key.toLowerCase()
  if (k === 'f') return 'next'
  if (k === 'b') return 'prev'
  return null
}

/** 把 `nav` 应用到一个 0-based 游标上,**钳在两端**(不环绕:候选列表里"从末尾跳回开头"
 *  会让人以为自己按错了)。`count <= 0` 时恒为 0。`step` = 一次走几格(⌃U N)。 */
export function moveActive(index: number, nav: Exclude<ListNav, null>, count: number, step = 1): number {
  if (count <= 0) return 0
  const next = nav === 'next' ? index + step : index - step
  return Math.min(Math.max(next, 0), count - 1)
}

/**
 * 同上,给**光标可能还没落在任何一行上**的面板用(刚跳进来,`at < 0`):头一步先落到 `start`
 * (已经选中的那行),没有就按方向落到一端,⌃U N 剩下的步数从那儿接着走(负数 = 反着走)。
 */
export function moveRowCursor(
  at: number,
  start: number,
  nav: Exclude<ListNav, null>,
  count: number,
  step = 1
): number {
  if (at >= 0) return moveActive(at, nav, count, step)
  if (step < 0) return moveRowCursor(at, start, nav === 'next' ? 'prev' : 'next', count, -step)
  const from = start >= 0 ? start : nav === 'next' ? 0 : count - 1
  return moveActive(from, nav, count, Math.max(step - 1, 0))
}

/**
 * 翻一屏之后,光标该落在**第几行**。
 *
 * 为什么不是 `moveActive(i, nav, n, 一屏几行)`:那要先有"一屏几行"这个数,而它只在
 * **等高**的列表里存在。这几块地方没一个是等高的 —— 待办卡片带不带备注高度就不一样,
 * helm 的候选之间还夹着分组标题。拿第一行的高度去除,长列表里累积的误差能差出小半屏,
 * 而那种偏差没有任何报错,只表现为"⌃V 翻得时多时少"。
 *
 * 所以这里按**行的实际位置**算:`tops` 是每一行的顶边(调用方用
 * `getBoundingClientRect().top` 量 —— 取相对视口而不是 `offsetTop`,因为后者的基准是各自的
 * `offsetParent`,分组一旦带上 `position: relative` 两组行就不在同一把尺子上了),`span` 是
 * 这一屏要跨过的像素距离(见 emacs-scroll.ts 的 `pageSpan`,它替翻页和这儿共用同一个"一屏
 * 有多长"的定义,含那一截刻意留下的重叠)。只用到 `tops` 的**差**,所以量的基准是什么不重要,
 * 只要一次量全、彼此一致。
 *
 * ⚠️ **至少挪一行**:目标位置落回自己身上时(一行比一屏还高 —— 一条备注很长的待办就会
 * 这样),不给这条保证的话 ⌃V 就是"按了没反应",而屏幕上没有任何东西解释为什么。
 * ⚠️ 同 `moveActive`,**钳在两端不环绕**。
 */
export function pageRowIndex(
  tops: readonly number[],
  from: number,
  dir: 1 | -1,
  span: number
): number {
  const n = tops.length
  if (n === 0) return 0
  const at = Math.min(Math.max(from, 0), n - 1)
  const goal = tops[at] + dir * Math.max(0, span)
  let to = at
  if (dir === 1) {
    // 最后一个**顶边还没越过**目标的行 —— 越过了就说明它已经在下一屏了。
    for (let i = at + 1; i < n && tops[i] <= goal; i += 1) to = i
    return Math.min(n - 1, Math.max(to, at + 1))
  }
  for (let i = at - 1; i >= 0 && tops[i] >= goal; i -= 1) to = i
  return Math.max(0, Math.min(to, at - 1))
}

/**
 * 多列网格版的「下一行 / 上一行」——给草稿纸工具菜单那种自动折行的网格用(scratch.tsx)。
 *
 * `rows` 不是猜出来的,是调用方拿真实 DOM(`offsetTop` 分桶)量出来的「第几行有哪几个下标」——
 * 网格用 CSS `grid-auto-flow` 自动折行,每组还带一个跨列的分组标题,列数由容器宽度决定,
 * 没有一个能提前算出来的"每行 N 个"常数,只能量了再问。`step` 默认 1(方向键/⌃N⌃P 挪一行),
 * 传更大的值就是「翻页」(⌃V/⌥V)——见 moveActive 那句注释,**同样不环绕**:已经在首/尾行时
 * `next`/`prev` 撞到边界就停在原地,不是"翻到最后一行"和"翻到第一行"来回跳。
 *
 * 找不到 `index` 落在哪一行(理论上不该发生,防御性地原样返回)、或目标行是空行,也原样返回。
 */
export function moveGridVertical(
  index: number,
  nav: Exclude<ListNav, null>,
  rows: readonly (readonly number[])[],
  step = 1
): number {
  let ri = -1
  let ci = -1
  for (let r = 0; r < rows.length; r += 1) {
    const c = rows[r].indexOf(index)
    if (c >= 0) {
      ri = r
      ci = c
      break
    }
  }
  if (ri < 0) return index
  const targetRow =
    nav === 'next' ? Math.min(ri + step, rows.length - 1) : Math.max(ri - step, 0)
  if (targetRow === ri) return index
  const row = rows[targetRow]
  if (!row.length) return index
  // 目标行比当前行短(组的最后一行没填满整排)——钳到那一行的最后一列,不是掉出数组。
  return row[Math.min(ci, row.length - 1)]
}
