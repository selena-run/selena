// **swoop** —— 对话记录的「一屏之内找一句话」。helm-swoop 的形态,**长在 helm 框架上**。
//
// ── 为什么对话记录里不能只有 isearch ────────────────────────────────────────
// isearch(⌃R)是个**没有输入框**的临时态:查询串是从 keydown 一个字符一个字符攒起来的。
// 这在英文里没问题,在中文里是**根本打不进去** —— 中文要走输入法的组合事件,而 Chromium
// 只在可编辑元素上开输入法。更要紧的是**一次只看得见一个命中**:对话动辄几千行,"这个词
// 出现在哪几处、哪一处才是我要的"在 isearch 里只能一次次按同一记键去猜。swoop 的答案是把所有
// 命中**列出来**,选哪条原文就滚到哪条 —— 找的过程从"猜"变成"看"。
//
// ── ⚠️ 这是第二版。第一版(2026-08-17 当天写的、当天推翻的)错在哪 ────────────
// 五条,新版逐条对应 —— 写在这儿是因为其中三条**很容易在改动里重现**:
//   ① 每敲一个键全量扫 DOM(`querySelectorAll('[data-row]')` + 每格一遍 TreeWalker)。
//      几千行的对话每键几十毫秒,而中文输入法**每个组合字符**都触发一次。
//      ⇒ 新版候选来自**数据模型**(ChatItem 的文本按 `\n` 切),打字路径上一个 DOM 都不碰。
//   ② 空查询串列 400 行:面板一开就渲染 400 个按钮,follow 立刻把正文滚走 —— 什么都没搜
//      就已经被带离原地。⇒ 2026-12-25 起照原版 helm-swoop **空着也列全部**,但坏掉的那两样
//      都不会回来:面板只画看得见的那几行,而且一开就停在**光标所在那一行**、不动滚动位置。
//   ③ 预览用 `recenterPoint` 居中。面板占着下面 46vh,而"容器的正中"就在面板底下 ——
//      表现是**「选中了,原文没动」**,这一条最致命,它让这个功能的唯一卖点失效。
//      ⇒ 新版用 `recenterPointAbove(scope, helmPanelTop())`。
//   ④ 行是从渲染后的 DOM 按块级边界切的:代码块、表格、工具卡全被切成碎片,列表里满是
//      `import { useEffect` 这种半行,几百行 bash 输出还把对话正文淹掉。
//      ⇒ 新版按数据模型切,而且**工具输出自成一源、空查询时折起来**(helm 的 source 分组
//      正好是这条的解药 —— 既不淹没正文,也没有被丢掉)。
//   ⑤ 取消时硬还原 `scrollTop`。follow 期间她还在流式输出、DOM 已经重排,那个数值指向的
//      已经不是同一处。⇒ 新版还原的是**地址**(PointAddr),还不回去就待在原地不动。
//
// ── 搜的是**屏幕上看得见的字**,不是 markdown 源文本(2026-12-04)────────────
// 她的回话(assistant / result)是 markdown 渲染出来的。之前候选按源文本切:`**会议**纪要`
// 屏幕上是「会议纪要」,搜它 0 条;链接 URL、`**` 这些看不见的字反倒搜得到。现在这两类先过
// md-visible.ts —— 用和渲染**同一份** remark 插件解析,按 react-markdown 会画出来的样子取字
// (mermaid / svgbob 这类画成图的代码块整块不收:屏幕上是图,源码看不见)。我说的、工具卡、
// 通知本来就是原样画的纯文本,不用过这一道。
//
// ── 候选在数据模型里,落点在 DOM 里:两个口径怎么对上 ────────────────────────
// `PointAddr.offset` 数的是**那一格 DOM 文本里的第几个字符**,而候选是从数据模型里取的
// 字 —— 偏移量对不齐(格里还有别的字:工具卡的按钮、气泡上的提示)。所以偏移量**不预先
// 算**,跳过去的那一刻现算:把这一格的各行按顺序在 DOM 文本里往后找,找到这一行从哪儿
// 开始,再从那儿往后找命中的那几个字(见 {@link addrOfLine})。
//
// 兜底:那一行找不到就停在上一行之后;命中的字找不到就退到这一格里它第一次出现的地方,
// 再退到那一行开头 —— 跳到的那一**格**永远是对的,错的只是格内落点。

import { message } from './echo'
import { notInMacro } from './emacs-keys'
import { scrollsY } from './follow-hold'
import { helmPanelTop, openHelm } from './helm'
import { pushSite, siteNow } from './isearch'
import { clearSwoopHit, paintSwoopHit } from './find-chat'
import {
  landPoint,
  placeAt,
  pointOf,
  pointVisible,
  rangeOf,
  recenterPointAbove,
  rowElement,
  scrollerFor,
  setPoint,
  type PointAddr,
  type PointScope
} from './point'
import { visibleLines } from './md-visible'
import type { ChatItem } from './chat-types'
import type { HelmSource } from './emacs/helm'
import { agHighlights, parseAgQuery, splitAgPattern, type AgQuery } from '../../shared/ag-query'
import type { MatchRange } from '../../shared/path-match'

/**
 * 阶段 6(聊天虚拟滚动)—— 挂载兜底。swoop.ts 对 `PointScope` 一无所知,只认 `[data-row]`,
 * 完全不知道"虚拟化"这回事(composer/scratch 也走同一套 `point.ts`,它们没有这个烦恼,
 * 不该被这里牵连)。真正知道"目标行不在挂载窗口里该怎么办"的是调用方(chat 那边的
 * `App.tsx`)——这个类型是喂给它的接口:目标行不在场时调一次,挂出来了(或者判定挂不出来)
 * 调 `done()`。不给这个参数 = 这个 `scope` 没有虚拟化这层烦恼,遇到 `rowElement` 返回 `null`
 * 就照旧静默 no-op(阶段 2 之前一直有的退化行为,不是新缺陷)。
 */
export type EnsureRowMounted = (scope: PointScope, row: string, done: () => void) => void

// ── 数据模型 → 行 ───────────────────────────────────────────────────────────

/** **按"谁在说话"分**,不是按 ChatItem 的 kind —— 那是界面上看得见的分法。 */
export type Who = 'me' | 'her' | 'aside'

export interface SwoopLine {
  /** 这一行属于哪一格 —— `data-row` 的值,也就是 `ChatItem.id`(跳过去时按它找 DOM)。 */
  row: string
  who: Who
  /** 第几轮。界面上那个 `#12`,数的是**这条对话的第几次提问**(和滚动条上看得见的分段一致)。 */
  turn: number
  /** 这一行的正文(已去掉首尾空白;纯空白的行不进来)。 */
  text: string
  /** 整条对话里的第几行。候选的身份,也是「离刚才那条最近」的尺子。 */
  i: number
}

/**
 * 一条 ChatItem 拿什么去搜。给 null = 它在这张单子上没有意义。
 *
 * ⚠️ **`thinking` 刻意不收**:她的思考渲染在一个默认关着的 `<details>` 里,而关着的
 * `<details>` 里取 Range 量出来的矩形是全零 —— 列得出来、跳过去却什么都看不见。
 * 「面板撒谎比面板不存在更糟」。`todos` / `checkpoint` / `model-switch` 是控件不是文字。
 */
export function textOf(it: ChatItem): { who: Who; text: string; md?: true } | null {
  switch (it.kind) {
    case 'user':
      return { who: 'me', text: it.text }
    case 'assistant':
      return { who: 'her', text: it.text, md: true }
    case 'summary':
      // 「本轮:…」那条是纯文本(`<span>本轮:{text}</span>`),不过 markdown。
      return { who: 'her', text: it.text }
    case 'tool':
      // 卡片上那几段各自成行:名字 / 参数摘要 / 她自己写的那句说明 / IN / OUT。
      // ⚠️ IN、OUT 只在**有内容**时才渲染(见 chat-views 的 ToolItem)——
      // 不渲染的时候跳过去只到卡片,到不了那一行。这是上面说的兜底,不是 bug。
      return {
        who: 'aside',
        text: [it.label, it.argSummary, it.brief, it.detail, it.output].filter(Boolean).join('\n')
      }
    case 'notice':
      return { who: 'aside', text: it.text }
    case 'result':
      return { who: 'aside', text: it.summary, md: true }
    default:
      return null
  }
}

/** 这条对话里的话,新的在前 —— ⌥/ 补全拿它找词(dabbrev.ts)。 */
export function spoken(items: readonly ChatItem[]): string[] {
  return items.flatMap((it) => textOf(it)?.text ?? []).reverse()
}

/**
 * 整条对话切成行。**纯函数,不碰 DOM** —— 那正是第 ① 条的解药。
 *
 * 轮次:每遇到一条提问就 +1,所以第一次提问之前那些(载入历史时的通知)算第 0 轮。
 */
export function swoopLines(items: readonly ChatItem[]): SwoopLine[] {
  const out: SwoopLine[] = []
  let turn = 0
  for (const it of items) {
    if (it.kind === 'user') turn += 1
    const t = textOf(it)
    if (!t) continue
    // markdown 渲染的那几类按**看得见的字**切(见文件头);其余是原样画的纯文本,按 \n 切。
    const lines = t.md ? visibleLines(t.text) : t.text.split('\n')
    for (const raw of lines) {
      const text = raw.trim()
      if (!text) continue
      out.push({ row: String(it.id), who: t.who, turn, text, i: out.length })
    }
  }
  return out
}

// ── 查询串 ──────────────────────────────────────────────────────────────────

/**
 * 语法和 helm-ag 同一套(空格分词、同一行都得有、`!词` 排除、每个词是正则、带大写才分大小写),
 * 只差一条:**写坏了的正则按字面找**,不报错。这儿是边打边看的,`foo(` 的半路不该把列表清空。
 */
export function swoopQuery(raw: string): AgQuery {
  const words = splitAgPattern(raw.trim()).map((w) => {
    const no = w.length > 1 && w.startsWith('!')
    let body = no ? w.slice(1) : w
    try {
      new RegExp(body)
    } catch {
      body = body.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    }
    return (no ? '!' : '') + body.replace(/ /g, '\\ ')
  })
  return parseAgQuery(words.join(' '))
}

/** 筛。**空查询串 = 全部**(helm-swoop 就这样:它是"这条对话的每一行",打字才是缩小)。 */
export function swoopHits<T extends { text: string }>(lines: readonly T[], query: string): readonly T[] {
  const q = swoopQuery(query)
  if (!q.ok) return lines
  const re = new RegExp(q.regex, q.caseSensitive ? '' : 'i')
  return lines.filter((l) => re.test(l.text))
}

/** 这一行里**实际命中**的那几个字(第一处)。没有可点亮的(空查询串、只有 `!词`)⇒ 整行。 */
function needleOf(text: string, query: string): string {
  const hit = agHighlights(swoopQuery(query), text)[0]
  return hit ? text.slice(hit[0], hit[1]) : text
}

// ── 落点:哪一行 → PointAddr ────────────────────────────────────────────────

/** 一格里各行在 `text`(那一格的 DOM 文本)里的起点,按顺序往后找。 */
function lineStarts(text: string, rowLines: readonly SwoopLine[]): number[] {
  let from = 0
  return rowLines.map((l) => {
    let p = text.indexOf(l.text, from)
    // 表格一行、带公式的一行,DOM 里不是连着的一串 —— 认开头那一截。
    if (p < 0) p = text.indexOf(l.text.slice(0, 24), from)
    if (p < 0) return from
    from = p + 1
    return p
  })
}

/**
 * 这一行(里命中的那几个字)在 DOM 里的地址。那一格不在页面上(切了标签、被虚拟化掉)时给 null。
 * `len` = 该点亮多长;0 = 字没找着,只能停在那儿。
 */
export function addrOfLine(
  scope: PointScope,
  line: SwoopLine,
  lines: readonly SwoopLine[],
  query: string
): { addr: PointAddr; len: number } | null {
  const el = rowElement(scope, line.row)
  if (!el) return null
  const text = rowSearchText(el)
  const mine = lines.filter((l) => l.row === line.row)
  const start = lineStarts(text, mine)[mine.findIndex((l) => l.i === line.i)] ?? 0
  const needle = needleOf(line.text, query)
  let p = text.indexOf(needle, start)
  if (p < 0) p = text.indexOf(needle)
  return { addr: { row: line.row, offset: p < 0 ? start : p }, len: p < 0 ? 0 : needle.length }
}

/** 光标(某一格的第几个字)在哪一行上。那一格没有行(思考、待办)就取它后面最近的一行。 */
export function lineAt(
  scope: PointScope,
  lines: readonly SwoopLine[],
  items: readonly ChatItem[],
  at: PointAddr
): SwoopLine | null {
  const mine = lines.filter((l) => l.row === at.row)
  const el = rowElement(scope, at.row)
  if (mine.length > 0 && el) {
    const starts = lineStarts(rowSearchText(el), mine)
    let k = 0
    starts.forEach((p, i) => {
      if (p <= at.offset) k = i
    })
    return mine[k]
  }
  const order = new Map(items.map((it, i) => [String(it.id), i]))
  const here = order.get(at.row) ?? 0
  return lines.find((l) => (order.get(l.row) ?? 0) >= here) ?? lines[lines.length - 1] ?? null
}

/** 屏幕上看得见的第一行(光标不在屏幕上时,"你正在看的"就是它)。 */
function firstLineInView(scope: PointScope, lines: readonly SwoopLine[]): SwoopLine | null {
  const view = scrollerFor(scope).getBoundingClientRect()
  for (const el of scope.querySelectorAll<HTMLElement>('[data-row]')) {
    const box = el.getBoundingClientRect()
    if (box.bottom <= view.top || box.height === 0) continue
    if (box.top >= view.bottom) return null
    const row = el.getAttribute('data-row') ?? ''
    const mine = lines.filter((l) => l.row === row)
    const starts = lineStarts(rowSearchText(el), mine)
    for (let k = 0; k < mine.length; k++) {
      const r = rangeOf({ row, offset: starts[k] }, scope)?.getBoundingClientRect()
      if (r && r.height > 0 && r.top >= view.top) return mine[k]
    }
  }
  return null
}

/** 光标处的词(helm-swoop 拿它预填)。标识符整个取;中文按词切,不把一整句当一个词。 */
export function wordAt(text: string, offset: number): string {
  const isSym = (c: string | undefined): boolean => !!c && /[\w-]/.test(c)
  if (isSym(text[offset])) {
    let a = offset
    let b = offset
    while (isSym(text[a - 1])) a -= 1
    while (isSym(text[b])) b += 1
    return text.slice(a, b).replace(/^-+|-+$/g, '')
  }
  if (!/\p{L}/u.test(text[offset] ?? '')) return ''
  const from = Math.max(0, offset - 40)
  for (const s of new Intl.Segmenter('zh', { granularity: 'word' }).segment(text.slice(from, offset + 40))) {
    if (from + s.index + s.segment.length > offset) return s.isWordLike ? s.segment : ''
  }
  return ''
}

/** 一格里不算「看得见的字」的那些子树:画出来的图(mermaid / svgbob 的 SVG 标签)、气泡上的旁注。 */
const NOT_SEARCHED = '.codeblock--mermaid, .msg__orphan'

/**
 * 一格的 DOM 文本,**和 textContent 逐字符等长**(`PointAddr.offset` 数的就是 textContent 的下标),
 * 只是把不该参与计数的字换掉,让 DOM 这边找的口径和候选那边(md-visible.ts)一致:
 *  · {@link NOT_SEARCHED} 里的字 → `\0`:图里的节点文字候选那边不收,这边要是算进去,落点
 *    会停在图里的同一个字上;
 *  · `\n` → 空格:react-markdown 在块与块之间、`<br>` 之后都插一个 `\n` 文本节点,它们不是字;
 *    换成空格保证查询串里的空格不会跨块误命中别的字(候选那边按行切,跨行的查询本来就不命中)。
 */
function rowSearchText(el: HTMLElement): string {
  let s = ''
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const t = (n as Text).data
    const skip = n.parentElement?.closest(NOT_SEARCHED)
    s += skip && el.contains(skip) ? '\0'.repeat(t.length) : t.replace(/\n/g, ' ')
  }
  return s
}

// ── 源 ──────────────────────────────────────────────────────────────────────

/** 这一轮的查询串。两个源共用一份 —— follow / 落定都要拿它去找命中的字。 */
interface Held {
  q: string
  /** 一开面板停的那一行。它在屏幕上看得见的话**不滚** —— 什么都还没做,正文不该动。 */
  start?: number
  /** 开面板之前光标在哪儿。跳过去之后它进 mark 的历史。 */
  from?: PointAddr | null
}

/**
 * 两个源:**对话**(我说的和她说的混在一起、按原文顺序 —— 一份单子才读得出上下文)和
 * **工具输出**(默认折着:几百行 bash 输出会把正文淹掉,第 ④ 条)。
 */
function sourceFor(
  kind: 'talk' | 'aside' | 'mine',
  lines: readonly SwoopLine[],
  scope: PointScope,
  held: Held,
  onLand: () => void,
  onStay: () => void,
  ensureMounted?: EnsureRowMounted
): HelmSource<SwoopLine> {
  const mine = lines.filter((l) => (l.who === 'aside') === (kind === 'aside'))
  const src: HelmSource<SwoopLine> = {
    id: `swoop-${kind}`,
    title: { talk: '对话', aside: '工具输出', mine: '我的提问' }[kind],
    foldByDefault: kind === 'aside',
    candidates: (q) => {
      // 查询串记在这儿,不从 follow 的签名里要:`HelmSource.follow` 只收候选。
      held.q = q.trim()
      return swoopHits(mine, held.q)
    },
    // 身份要跨查询串稳(标记是跨查询串活着的)。不能用行文本 —— 两行一模一样是常事。
    keyOf: (l) => String(l.i),
    render: (l, q) => ({
      main: l.text,
      mainHits: agHighlights(swoopQuery(q), l.text) as MatchRange[],
      // 主列是一句中文,不是路径也不是标识符 —— 等宽画出来字距会散开。
      mainProse: true,
      meta: `${kind === 'mine' ? '' : l.who === 'me' ? '我 ' : l.who === 'her' ? '她 ' : ''}#${l.turn}`,
      // 一行可能很长(列表里省略号截着),悬停给整行。
      title: l.text
    }),
    // ⚠️ **这就是这块面板存在的理由**:选哪条,原文滚到哪条。所以 followAuto 开着 ——
    // 不需要额外按一记键(helm 的 follow-mode 默认开)。
    followAuto: true,
    // 阶段 6:目标行如果不在挂载窗口里,`addrOfLine`(经 `rowElement`)拿到的是 `null`——
    // 先落到 `land()`(可以直接落地,也可以是 `ensureMounted` 挂出来之后回调进来的)。
    // `follow` 的类型签名是同步 void,但这不妨碍它内部**发起**一次异步的挂载兜底再回调
    // (`gotoSec`/`gotoBubbleIndex` 也是同一个"不等,发出去就返回"的写法)。
    follow: (h) => {
      const land = (): void => {
        const a = addrOfLine(scope, h, lines, held.q)
        if (!a) return
        // ⚠️⚠️ **`setPoint` + 自绘高亮,不是 `placeAt` + 选区高亮**。预览发生时焦点在 helm 的
        //      输入框里;搬走浏览器选区 ⇒ 输入框 activeElement 照旧、插入点没了 ⇒ 打一个字、
        //      followAuto 预览第一条、**第二个字再也打不进去**(2026-11-11 用户报的就是这个,
        //      ⌘F 查找栏 2026-09-04 栽过同一个坑,账记在 point.ts 的 setPoint 上)。
        //      光标真正落进选区的那一下留给「跳到这儿」——那时面板已经卸载、焦点已经还回来了。
        setPoint(scope, a.addr)
        if (a.len > 0) paintSwoopHit(scope, a.addr, a.len)
        else clearSwoopHit()
        held.start ??= h.i
        if (h.i === held.start && seenAbovePanel(scope, a.addr)) return
        // ⚠️ 让位,不是居中 —— 第 ③ 条。面板顶边现问一次(高度写死,但窗口会变)。
        makeRoom(scope)
        recenterPointAbove(scope, helmPanelTop())
      }
      const already = rowElement(scope, h.row)
      if (already || !ensureMounted) {
        land()
        return
      }
      ensureMounted(scope, h.row, land)
    },
    actions: [
      {
        // 纪律 ②:第一条就是回车。
        key: 'g',
        label: '跳到这儿',
        hint: '把光标落在这一行上(进跳转环,⌥, 能回来)',
        // 跳到三条上没有意义 —— 而"没有意义"要说出来,不能默默只跳第一条。
        bulk: false,
        run: (hs) => {
          const h = hs[0]
          if (!h) return
          notInMacro('在对话里搜')
          const commit = (): void => {
            clearSwoopHit()
            const a = addrOfLine(scope, h, lines, held.q)
            if (!a) return
            onLand()
            // ⚠️ 等面板真的卸载了再滚:动作是在 `close()` 之后的一个微任务里跑的,那会儿
            // 面板往往还挂在 DOM 上,`helmPanelTop()` 会给出一个马上就不存在的遮挡边,
            // 于是落点偏高半屏。rAF 落在这一帧画完之后,那时面板已经没了。
            requestAnimationFrame(() => {
              giveBackRoom(scope)
              // 「跳到这儿」= 光标**和焦点**都落进对话记录。只搬选区不给焦点的话,从输入框里
              // ⌥M c s 进来的那一趟会把输入框的插入点搬走、焦点却还留在输入框上 —— 回来
              // 一个字都打不进去,和预览那个坑同一个形状。
              if (!scope.contains(document.activeElement)) scope.focus({ preventScroll: true })
              landPoint(scope, a.addr, held.from ?? null)
              recenterPointAbove(scope, helmPanelTop())
            })
          }
          // 阶段 6:目标行隔着一大段没挂载(选中的是被虚拟化滚出窗口的候选)——先让调用方
          // 把它拽进来,挂出来了再 `commit()`;没挂载兜底(非 chat 场景,或者阈值以下压根
          // 不需要)就照旧直接尝试,拿不到地址就是静默 no-op(阶段 2 之前的退化行为)。
          const already = rowElement(scope, h.row)
          if (already || !ensureMounted) {
            commit()
            return
          }
          ensureMounted(scope, h.row, commit)
        }
      },
      {
        key: 'w',
        label: '复制这一行',
        // 多条时一行一条 —— 那正是要粘回对话里的形状。
        run: (hs) => {
          window.api.clipboard.writeText(hs.map((h) => h.text).join('\n'))
          message(hs.length > 1 ? `复制了 ${hs.length} 行` : `复制了「${clip(hs[0]?.text ?? '')}」`)
          onStay() // 跑了动作不算取消,onCancel 不会来 —— 预览的痕迹得自己收
        }
      }
    ]
  }
  return src
}

/** 掐短了给人看的一小段(回显区一行装不下一整段回答)。 */
function clip(s: string): string {
  return s.length > 24 ? `${s.slice(0, 24)}…` : s
}

/** 装着这段正文、会滚的那一层。和 `scrollerFor` 不同:内容还不够长、此刻滚不动的也算。 */
function viewOf(scope: PointScope): HTMLElement {
  for (let el: HTMLElement | null = scope; el; el = el.parentElement) {
    if (scrollsY(el)) return el
  }
  return scope
}

/**
 * 在正文末尾垫出面板盖住的那一截。不垫的话,对话已经滚到底时最后几条没有地方可滚,
 * 命中就压在面板底下 —— 而从输入框按 ⌃S 的人多半正停在最底下(2026-12-25)。
 *
 * ⚠️ 垫的是正文的**外边距**,不是滚动层的内边距:App 盯着这两层的尺寸(ResizeObserver),
 * 一变就按它记的旧位置把滚动条摆回去 —— 用内边距时 Esc 还原的那一下当场被它盖掉
 * (swoop-probe S5)。外边距不算进元素自己的尺寸,总高照样长。
 */
function makeRoom(scope: PointScope): void {
  if (scope.style.marginBottom) return
  const hidden = viewOf(scope).getBoundingClientRect().bottom - helmPanelTop()
  if (hidden > 0) scope.style.marginBottom = `${hidden + parseFloat(getComputedStyle(scope).marginBottom)}px`
}

function giveBackRoom(scope: PointScope): void {
  scope.style.marginBottom = ''
}

/** 这一处此刻露在面板上方吗。 */
function seenAbovePanel(scope: PointScope, a: PointAddr): boolean {
  const r = rangeOf(a, scope)?.getBoundingClientRect()
  if (!r || r.height === 0) return false
  const view = scrollerFor(scope).getBoundingClientRect()
  return r.top >= view.top && r.bottom <= Math.min(view.bottom, helmPanelTop())
}

/** 这条对话的两个源。`lines` 只切一次 —— 在源里切等于每键切两次。 */
export function swoopSources(
  lines: readonly SwoopLine[],
  scope: PointScope,
  held: Held = { q: '' },
  onLand: () => void = () => {},
  onStay: () => void = () => {},
  ensureMounted?: EnsureRowMounted,
  mine = false
): HelmSource<SwoopLine>[] {
  const kinds = mine ? (['mine'] as const) : (['talk', 'aside'] as const)
  return kinds.map((k) => sourceFor(k, lines, scope, held, onLand, onStay, ensureMounted))
}

/** 我的提问,一条一行(取它的头一行)。`i` 照旧是整条对话里的行号:两份单子用的是同一把尺子。 */
export function promptLines(lines: readonly SwoopLine[]): SwoopLine[] {
  return lines.filter((l, k) => l.who === 'me' && lines[k - 1]?.row !== l.row)
}

/** 改了查询串之后停在哪:**离刚才那条最近的命中**(按原文里的行距)。一样近取靠前的。 */
export function nearestLine(entries: readonly { item: unknown }[], last: { item: unknown } | null): number {
  if (!last) return 0
  const from = (last.item as { i: number }).i
  let best = 0
  entries.forEach((e, k) => {
    const d = Math.abs((e.item as { i: number }).i - from)
    if (d < Math.abs((entries[best].item as { i: number }).i - from)) best = k
  })
  return best
}

/**
 * 开一块 swoop。落地 = 面板关掉(跳过去了,或者取消了)—— 回来的布尔就是这两者之分
 * (true = 跳了)。三个调用点都 `void` 掉它,原样透出去是因为 `openHelm` 本来就给这一格。
 *
 * ── 「出发的地方」到底是哪儿 ────────────────────────────────────────────────
 * 两个候选,而且它们在本仓**是会脱节的**:点光标(只有键盘操作才动)和滚动位置(滚轮一
 * 拨就变)。所以判据是**看得见的那个才算**:
 *   · 内容没长高 ⇒ 按 scrollTop 原样还,一个像素都不差;
 *   · 长高了(她正在流式输出,DOM 已经重排,记下来的 scrollTop 指向的已经不是同一处 —— 第 ⑤ 条)
 *     ⇒ 光标在屏幕上时按它的**地址**还。
 * 两条都不成立就**待在原地不动** —— 停在最后预览的那一处,总好过滚到一个算错的位置。
 *
 * ⚠️ 不管按哪一条还视图,**点光标都要摆回 origin**:预览一路 setPoint 过去,不摆回来的话
 * 面板关掉之后光标就停在最后看的那条命中上,而人以为自己什么都没做。
 *
 * `mine` = 只列我的提问(⌥G i),一开停在正看着的那一轮上。
 */
export function openSwoop(
  scope: PointScope,
  items: readonly ChatItem[],
  ensureMounted?: EnsureRowMounted,
  mine = false
): Promise<boolean> {
  const origin = pointOf(scope)
  const anchored = origin !== null && pointVisible(scope)
  const sc = scrollerFor(scope)
  const top = sc.scrollTop
  const grownTo = sc.scrollHeight
  const site = siteNow()
  const all = swoopLines(items)
  const lines = mine ? promptLines(all) : all
  const seen = anchored ? lineAt(scope, all, items, origin) : firstLineInView(scope, all)
  const here = seen && mine ? (lines.findLast((l) => l.i <= seen.i) ?? lines[0]) : seen
  // 预填光标处的词 —— 只在**人真的站在对话记录里**时。从输入框叫它出来的人要找的是脑子里
  // 那个词,替他填一个几分钟前光标停过的词只会让他先删掉它。
  const el = !mine && anchored && scope.contains(document.activeElement) ? rowElement(scope, origin.row) : null
  const word = el && origin ? wordAt(rowSearchText(el), origin.offset) : ''
  // ⚠️ 等面板真的卸载了再滚(rAF):这一句跑在卸载之前,那会儿 `helmPanelTop()` 给的是
  //    一个马上就不存在的遮挡边。
  const back = (): void => {
    clearSwoopHit()
    requestAnimationFrame(() => {
      giveBackRoom(scope)
      // 取消 = 回到出发前的样子,**包括焦点在哪儿**。焦点还回去的地方不在对话记录里(从输入框
      // ⌃S / ⌥M c s 进来的)⇒ 只记地址,不搬选区 —— 搬了的话还回去的那个输入框又打不进字了。
      if (origin) {
        if (scope.contains(document.activeElement)) placeAt(scope, origin)
        else setPoint(scope, origin)
      }
      // 内容没长高 ⇒ 原样还回去;长高了才按地址认(那时 scrollTop 指的已经不是同一处)。
      if (sc.scrollHeight === grownTo) sc.scrollTop = top
      else if (anchored) recenterPointAbove(scope, helmPanelTop())
    })
  }
  return openHelm({
    name: mine ? '我的提问' : 'swoop',
    initial: word,
    // 选中着给:光标停在哪个词上多半不是刻意的,接着打字应该是换掉它而不是接在后面。
    initialSelect: true,
    initialAt: here ? String(here.i) : undefined,
    settleAt: nearestLine,
    placeholder: mine ? '哪一句 —— 上下走是看一眼,回车才真的跳' : '在这条对话里找(中文直接打)',
    idleHint: mine ? '这条对话里你还没提过问' : '这条对话里还没有字',
    sources: swoopSources(
      lines,
      scope,
      { q: '', from: origin },
      () => {
        // 落定了才入跳转环 —— 环里存的是"我从哪儿跳走的",一次"看看而已"的搜索不该留痕。
        pushSite(site)
      },
      back,
      ensureMounted,
      mine
    ),
    onCancel: back
  })
}
