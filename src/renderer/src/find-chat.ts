// **⌘F 在对话记录这一侧的内核** —— 找、数、画高亮、把当前那个滚进视野。
//
// ── 它和 isearch / swoop 是三件事,不是三份重复 ──────────────────────────────
// 三条共用同一个"找"的口径(isearch.ts 的 `allHits` + `flatten`,smart case),分歧全在
// **怎么把结果给人看**:
//   · isearch(⌃R)—— 一次只给一个命中,⌃G 回得到出发的地方。
//   · swoop(⌃S)—— 把命中**列出来**挑一条(几千行的对话里"哪一处才是我要的")。
//   · ⌘F(这里)—— **全部命中同时亮着**,当前那个另一个颜色,`3/17` 告诉你在哪儿。
//     这是浏览器那条查找栏的形状,也是唯一能和预览容器共用同一记键的形状。
//
// ── 高亮走 CSS Custom Highlight API,不动 DOM ────────────────────────────────
// 「把命中包一层 <mark>」是这类功能最常见的写法,在**这个**仓库里它是错的:对话记录是
// React 渲染的,插进去的节点会在她下一次流式输出时被 diff 掉(或者更糟 —— 把 React 的
// 节点树和真实 DOM 弄拧,那类 bug 表现为"偶尔某条消息整段消失")。
// `CSS.highlights` 画的是**一组 Range**,一个节点都不插,重渲染时最坏的结果是高亮失效,
// 而下一次按键就重算了。
//
// ⚠️ **画不出来时功能不能塌**:jsdom(单测)和老 Chromium 上 `CSS.highlights` 不存在 ——
//    那时跳转、计数、滚动一样不少,只是没有那层黄色。所以下面每一处都是"有就画,没有就算了",
//    没有一处拿它当前提。
//
// ── 落点为什么还要动 point ──────────────────────────────────────────────────
// 高亮是画给眼睛看的,`setPoint` 是把**光标**放到命中处 —— 收起查找栏之后 ⌃N/⌃P 从这儿接着
// 走、⌥W 能把这段拿走,这两件事只认光标。
// ⚠️ 用的是 `setPoint`(只记地址)而**不是** `placeAt`(连活选区一起搬)。搬的话查找栏那个
//    输入框会当场失去插入点,第二个字就打不进去了 —— 整段账记在 point.ts 的 setPoint 上。
//
// ── 命中落在折叠内容里 ──────────────────────────────────────────────────────
// 数的是 DOM 里的字,人看的是画出来的字,而对话记录里这两者不是一回事(工具卡裁到 214px、
// 长提问裁到三行、思考块收在 `<details>` 里)。分档处理在 reveal-fold.ts,这里只负责接线:
// 收着的 details 就地展开,裁切退到那张卡并把 `folded` 报给查找栏。
//
// 配套的那半件事**不在这个文件里**:开栏那一记要往跳转环压一次出发点(App.tsx 的
// `onFindInPage` 里 `pushSite(siteNow())`),于是 ⌥, 回得到"我搜之前在看的地方"。
// 这是查找栏相对 isearch 唯一真正丢掉的东西(Esc 停在命中处,不回原地),补上它才算没破。
// 压在 App 而不是压在这里:这里每按一记键都跑一趟,而"出发点"一次搜索只有一个。

import { addrAt, allHits, flatten } from './isearch'
import {
  pointVisible,
  rangeOf,
  recenterPoint,
  revealElement,
  revealPoint,
  setPoint,
  type PointAddr,
  type PointScope
} from './point'
import { clipperOf, foldCardOf, openDetailsAt } from './reveal-fold'

/**
 * 一次最多画多少段高亮。
 *
 * **数命中是廉价的**(一次 `indexOf` 扫平串),**画高亮不是** —— 每一段都要 `rangeOf` 两次
 * (各走一趟 TreeWalker)。在一条几千行的对话里搜「的」会命中上万处,一次全画等于每敲一个
 * 字卡半秒,而中文输入法**每个组合字符**都触发一次(swoop 第一版栽的就是这个,见那儿的 ①)。
 *
 * ⚠️ **被截掉的只有"亮不亮",不是那个数字**:`total` 永远是真实的总数(它不走这条路),
 *    所以抬头上那个 `3/8621` 不是假话。截取的窗口跟着当前命中走 —— 眼睛看得见的那一屏
 *    必然在窗口里,而 400 段以外的高亮本来也在屏幕外。
 */
const HL_CAP = 400

/** 全部命中那层高亮的名字(styles.css 里 `::highlight(selena-find)`)。 */
const HL_ALL = 'selena-find'
/** 当前那一个 —— 另一个颜色,`::highlight(selena-find-on)`。 */
const HL_ON = 'selena-find-on'

/**
 * ⚠️ TypeScript 5.9 的 `lib.dom.d.ts` 里 `HighlightRegistry` 只声明了 `forEach`
 * (maplike 那半没展开),`set` / `delete` 取不到 —— 直接写 `CSS.highlights.set(...)` 编译不过。
 * 这里就地补一份**最窄**的形状,而不是去动 tsconfig 的 lib:那会把整个渲染层的 DOM 类型
 * 换一档,为了两个方法不值当。
 */
interface HighlightRegistryLike {
  set: (name: string, hl: Highlight) => void
  delete: (name: string) => void
}

function registry(): HighlightRegistryLike | null {
  // 两样都要有:`CSS.highlights`(注册表)和 `Highlight`(构造器)。jsdom 两样都没有。
  if (typeof CSS === 'undefined' || typeof Highlight === 'undefined') return null
  const r = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  return r ?? null
}

/** 战果 —— 查找栏上那个 `3/17`。 */
export interface FindTally {
  /** 总命中数。 */
  total: number
  /** 停在第几个,**从 1 数**;没有命中时 0。 */
  at: number
  /**
   * 当前这一个**落在折叠起来的内容里**(工具卡裁掉的那半截 / 长提问收起来的那几行)。
   *
   * ⚠️ 这一格不是装饰,它是那一档**唯一的反馈**:命中所在的卡片往往整个就在眼前,
   *    只有被裁掉的下半截藏着 —— 那时没有任何地方可滚,滚动一动不动是对的,而
   *    "看起来完全没动"正是用户 2026-09-04 报的那个症状。栏上说出来才算修好。
   *    整段分档理由在 reveal-fold.ts 的文件头。
   *
   * 预览容器那条路不填(那份文档在另一个进程里,Chromium 自己按渲染判可见性)。
   */
  folded?: boolean
}

const NOTHING: FindTally = { total: 0, at: 0 }

/**
 * 当前命中所在的那张**折叠卡**上打的记号(styles.css 里那条静态描边)。
 *
 * 属性而不是类名:它是**契约**,同 `data-find-input` / `data-focus-region` 那一套 ——
 * 类名会因为改样式而改,而"⌘F 此刻指着这张卡"是行为。
 *
 * ⚠️ 描边是**静态的,不闪**。用户 2026-09-04 明确说过闪一下是噪音(那次是待办那个
 *    搜索框),这里遵同一条:连按 ⏎ 在同一张卡里走三个命中时,一直亮着的边框读起来是
 *    "还在这张卡",而每次重播一遍动画读起来是"又出事了"。
 */
const FOLD_MARK = 'data-find-folded'

/** 摘掉上一次那张卡的记号。查找栏收起、换命中、没命中,三处都要叫。 */
function clearFoldMark(): void {
  for (const el of document.querySelectorAll(`[${FOLD_MARK}]`)) el.removeAttribute(FOLD_MARK)
}

/**
 * 在 `scope`(对话记录)里找 `query`,停在第 `index` 个命中上(**0 起**,允许越界:
 * 环形取模,所以「最后一个再按下一个」回到第一个,和浏览器一致)。
 *
 * **每次都从头重算**,不缓存 —— 她流式回答时 DOM 一直在换,缓存下来的 Range 指向的可能
 * 已经是被换掉的文本节点(同 isearch.ts 里 `text()` 每次重算的理由)。几千行的对话上
 * 这一趟是一次 `textContent` 遍历 + 一次 `indexOf` 扫描,量级和 swoop 打一个字一样。
 */
export function runChatFind(scope: PointScope, query: string, index: number): FindTally {
  const { text, segs } = flatten(scope)
  const starts = allHits(text, query)
  if (starts.length === 0) {
    clearChatFind()
    return NOTHING
  }
  const n = starts.length
  const i = ((index % n) + n) % n
  const len = query.length

  // 只画当前命中周围那一窗(见 HL_CAP)。窗口按 i 居中,贴到两头时整体推回去 ——
  // 这样 i 恒在窗口里,「当前那个没被高亮」这种事不会发生。
  let from = 0
  let to = n
  if (n > HL_CAP) {
    from = Math.max(0, Math.min(i - (HL_CAP >> 1), n - HL_CAP))
    to = from + HL_CAP
  }
  const others: Range[] = []
  let current: Range | null = null
  for (let k = from; k < to; k++) {
    const r = rangeFor(scope, segs, starts[k], len)
    if (!r) continue
    if (k === i) current = r
    else others.push(r)
  }
  paint(others, current)

  // 落点 + 滚动。**先落点再判可见** —— 判的是"新的这个命中在不在眼前",
  // 在眼前就一格都不滚(浏览器的查找栏就是这样:同一屏里跳来跳去时页面不该抖)。
  //
  // ⚠️⚠️ **`setPoint` 而不是 `placeAt`** —— 差别是后者会把浏览器的活选区也搬到命中处,
  //      而这条路跑的时候焦点正在**查找栏那个输入框**里。搬走它的选区之后,输入框
  //      `document.activeElement` 照旧、插入点却没了 ⇒ **第二个字打不进去**。
  //      这不是推测,是 2026-09-04 两支真 Electron 探针量出来的(整段账记在 point.ts 的
  //      `setPoint` 上,那儿还写了 isearch 为什么反过来必须用 placeAt)。
  const a = addrAt(segs, starts[i])
  let folded = false
  clearFoldMark()
  if (a) {
    setPoint(scope, a)
    // ── 命中可能落在"折叠起来的东西"里 ────────────────────────────────────────
    // 分两档处理,理由(以及为什么不能一视同仁)全在 reveal-fold.ts 的文件头:
    //  ③ 收着的 `<details>`(思考块)→ **就地展开**,和浏览器 ⌘F 一样。展开必须排在
    //     量矩形**之前**:没展开时 Range 的矩形是 0×0,拿它判可见 / 算居中都会跑偏。
    //  ①② 裁切(工具卡 IN/OUT、长提问)→ **不展开**(①的「展开全部」是个 Monaco 弹窗,
    //     连按 ⏎ 走命中时弹模态不能接受,用户 2026-09-04 拍板)。退到那张卡当落点,
    //     并把它标出来 —— 卡片常常整个就在眼前,那时**不滚才是对的**,反馈只能靠记号。
    const r = rangeOf(a, scope)
    if (r) openDetailsAt(r.startContainer, scope)
    // 展开会改布局,矩形必须**展开之后重量一次**(getBoundingClientRect 会强制同步布局)。
    const box = rangeOf(a, scope)?.getBoundingClientRect()
    const clipper = box ? clipperOf(r?.startContainer ?? null, scope, box) : null
    if (clipper) {
      folded = true
      // ⚠️ 标记与滚动都退到**那张卡**(裁切容器往上一层),不是裁切容器本身:
      //    「展开全部」那颗按钮是裁切容器的兄弟,框在裁切容器上时那圈边正好切在按钮上沿
      //    (用户 2026-09-04:「高亮框没有包含"展开更多"部分」)。理由在 foldCardOf 上。
      const card = foldCardOf(clipper, scope)
      card.setAttribute(FOLD_MARK, '')
      revealElement(scope, card)
    } else if (pointVisible(scope)) revealPoint(scope)
    else recenterPoint(scope)
  }
  // `folded` **只在真折叠时才出现在返回值里**,不写 `folded: false`。
  // 不是为了省字节:上面每一条数数的单测都是 `toEqual({ total, at })` 精确匹配,于是
  // "这一个不在折叠里"被它们**顺带断言了 11 次** —— 哪天判据写反、把普通命中也算成折叠,
  // 那 11 条会当场红。写成恒有的 `folded: false` 反而要在每条数数的断言里加一格噪音,
  // 换来的覆盖是一样的。(注意别退化成 `folded: undefined`:那个 toEqual 认成"没有"。)
  return folded ? { total: n, at: i + 1, folded: true } : { total: n, at: i + 1 }
}

/** swoop 预览时那一处命中(styles.css 里 `::highlight(selena-swoop)`)。 */
const HL_SWOOP = 'selena-swoop'

/**
 * swoop 预览:把 `[a, a+len)` 这一段亮出来,**不碰活选区**。
 *
 * 2026-11-11 之前 swoop 的预览走的是 `placeAt` + isearch 的 `highlight`,两样都是把浏览器
 * 选区搬进对话记录 —— 而那时焦点在 helm 的输入框里,于是和 ⌘F 当年一模一样:打一个字、
 * followAuto 预览第一条、第二个字再也打不进去(用户报的「输入一个字母后无法操作」)。
 * 画法照抄上面 ⌘F 那套(Range 进 `CSS.highlights`,一个节点都不插);画不出来就不亮,
 * 落点和滚动照常 —— 同文件头「画不出来时功能不能塌」。
 */
export function paintSwoopHit(scope: PointScope, a: PointAddr, len: number): void {
  const ra = rangeOf(a, scope)
  const rb = rangeOf({ row: a.row, offset: a.offset + len }, scope)
  if (!ra || !rb) {
    clearSwoopHit()
    return
  }
  try {
    const range = document.createRange()
    range.setStart(ra.startContainer, ra.startOffset)
    range.setEnd(rb.startContainer, rb.startOffset)
    paintSwoopRange(range)
  } catch {
    clearSwoopHit() // 跨节点拼不出来(上一帧刚被换掉的节点)—— 少亮一次,别抛
  }
}

/** 同一层高亮,落点已经是一段 Range 的(草稿纸)。 */
export function paintSwoopRange(range: Range): void {
  const r = registry()
  if (!r) return
  try {
    const hl = new Highlight(range)
    hl.priority = 2 // 压在 ⌘F 两层之上:两样同时开着时,眼睛该先看见正在预览的那一处
    r.set(HL_SWOOP, hl)
  } catch {
    r.delete(HL_SWOOP)
  }
}

/** swoop 收工(落定或取消)时摘掉预览高亮。幂等。 */
export function clearSwoopHit(): void {
  registry()?.delete(HL_SWOOP)
}

/** 收工:两层高亮都摘掉,折叠卡上那个记号也摘掉。幂等 —— 没画过的时候叫它什么都不会发生。 */
export function clearChatFind(): void {
  clearFoldMark()
  const r = registry()
  if (!r) return
  r.delete(HL_ALL)
  r.delete(HL_ON)
}

/** 平串里 `[start, start+len)` 这一段 → 一个真实的 Range。拼不出来给 null(跳过这一个)。 */
function rangeFor(
  scope: PointScope,
  segs: ReturnType<typeof flatten>['segs'],
  start: number,
  len: number
): Range | null {
  const a = addrAt(segs, start)
  const b = addrAt(segs, start + len)
  if (!a || !b) return null
  const ra = rangeOf(a, scope)
  const rb = rangeOf(b, scope)
  if (!ra || !rb) return null
  try {
    const r = document.createRange()
    r.setStart(ra.startContainer, ra.startOffset)
    r.setEnd(rb.startContainer, rb.startOffset)
    return r
  } catch {
    // 跨节点边界拼不出来(上一帧刚被换掉的节点)。丢掉这一个 —— 少亮一处,
    // 好过整条路上抛出去把查找栏一起打死。
    return null
  }
}

function paint(others: Range[], current: Range | null): void {
  const r = registry()
  if (!r) return
  r.set(HL_ALL, new Highlight(...others))
  // 当前那个**单独一层**而不是"从 all 里挑一个出来"——`::highlight()` 没有"第几个"这种
  // 选择器,同一层里的每一段样式必然相同。
  const on = current ? new Highlight(current) : new Highlight()
  // ⚠️ `priority` 要显式给。两层的段落此刻并不重叠(当前那个没进 others),所以今天看不出
  //    差别 —— 但规范里同 priority 是按**注册顺序**决胜的,而"注册顺序"是这个文件里最容易
  //    在重构中被调换的东西。写死 1 之后,谁先 set 都不影响哪层压在上面。
  on.priority = 1
  r.set(HL_ON, on)
}
