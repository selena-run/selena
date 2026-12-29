// isearch —— 输入框、草稿纸、代码编辑器里的增量搜索:⌃R 往上,⌃⌥S 往下(按正则)。⌃S 在这几处是
// swoop;没有 swoop 的(秘书输入框、对比视图、批量编辑)⌃S 也是它,往下。对话里两个键都是 swoop,
// 不进这里。**进来以后**两个键照 emacs:⌃S 下一个,⌃R 上一个。
//
// ── 它不是一个搜索框 ────────────────────────────────────────────────────────
// emacs 的增量搜索是一个**带自己 keymap 的临时态**:打字即时跳到下一个命中、再按 ⌃S 跳
// 下一个、`⌃G` **回到出发的地方**(不是留在命中处)、`Enter` 停在命中处并把**起点**压进
// 跳转环。这三件事里最容易被做丢的是第二件 —— 做成搜索框的话 Esc 只会关掉框、人停在
// 命中处,于是"搜一下看看"这个动作变成了一次不可逆的跳走。
//
// ── 几个文件怎么分 ──────────────────────────────────────────────────────────
//   · emacs/isearch.ts —— 找、退、回绕、历史的全部判断,逐条对过真 Emacs;
//   · field-hits.ts —— 在 textarea 上把命中画出来、滚过去;
//   · editor/editor-isearch.ts —— 同一件事在代码编辑器里的那份;
//   · 这里 —— 按键、焦点、输入法,和底栏那一行话(走 echo.ts 的 `message()`)。
//
// ── 别的键 ──────────────────────────────────────────────────────────────────
// 按了一记不归它管的键(⌃N、⌥F、⌃K、方向键……)= 先落定,再把那一记**照原样执行**。
// 焦点此时在隐形的 input 上,所以得把这一记转给那块输入框,见 {@link passOn}。
//
// ── 终端层不注册 ────────────────────────────────────────────────────────────
// `ISEARCH_LAYERS`(shared/commands.ts)里没有 terminal:⌃S 在终端里是 **XOFF**(冻住输出)、
// ⌃R 是 readline 的反向历史搜索。抢走它们的表现是"终端里这两个键坏了",而且没有报错。
// commands.test.ts 有一条断言把这件事钉死。
//
// ── 起点为什么在**开始的那一刻**抓 ──────────────────────────────────────────
// `JumpSite` 里带 `scrollTop`。等到按下 Enter 再去抓,抓到的是命中处 —— 那样跳转环里
// 存的"来处"就是"去处",`⌥,` 回不去。所以 start 时抓一份,Enter 时才压进环;⌃G 中止
// 时**不入环**(什么都没发生的一次搜索不该在历史里留痕)。

import { CANCEL_LEVEL, registerCancel } from './cancel-stack'
import { clearMessage, message } from './echo'
import { macroListening, notInMacro } from './emacs-keys'
import { searchStep, type SearchStep } from './emacs/kbd-macro'
import { openFieldHits } from './field-hits'
import { noteOtherCommand, readForYank } from './kill-ring'
import {
  hasMark,
  hasTextMark,
  landField,
  landPoint,
  placeAt,
  pointOf,
  rangeOf,
  revealPoint,
  wordEdge,
  type PointAddr,
  type PointScope
} from './point'
import { onCommandArrive } from './prefix-arg'
import { fieldPoint } from './text-mark'
import { eventSignature, kbRef } from './ui-shared'
import { Isearch, pushSearch, type IsearchMemory } from './emacs/isearch'
import type { JumpSite } from './emacs/jump-ring'
import { ISEARCH_ACTIONS, type IsearchAction, type KeybindAction } from '../../shared/store'

/** 搜到一半转去换字时交出去的:搜的词、怎么找的、停在了哪一处(还没找到过是 null)。 */
export interface Sought {
  text: string
  regexp: boolean
  search: RegExp | null
  at: number | null
}

/** 落点:只读正文(对话记录)、一个输入框,或者一个代码编辑器。 */
export type IsearchTarget =
  | { kind: 'text'; scope: PointScope }
  | { kind: 'field'; el: HTMLTextAreaElement }
  | {
      kind: 'model'
      /** 编辑器那块 DOM。看不见的输入框挂在里面,编辑器才不当成焦点走了。 */
      host: HTMLElement
      view: () => IsearchView
      /** 接着一处一处地换这个词。 */
      replace: (word: Sought) => void
    }

export type IsearchDir = 'forward' | 'backward'

// ── 跳转环的注入口 ──────────────────────────────────────────────────────────
// `jumpRef` 住在 App 组件里(App.tsx 的 `useRef(emptyRing())`),模块级的这里够不着。
// 照 cancel-stack 的 `configureCancelRouting` 那个先例:留一个注入点,App 启动时调一次。
// **没调过时是个安全的降级** —— 搜索照常能用,只是起点不入跳转环(组件单测就是这种情况)。
let io: {
  siteNow: () => JumpSite | null
  pushSite: (s: JumpSite) => void
  /** ⌥⇧5:接着换正在搜的这个词(query-replace.ts)。 */
  replace: () => void
} | null = null

export function configureIsearch(opts: NonNullable<typeof io>): void {
  io = opts
}

/**
 * 逐个替换也有一套自己的底栏提示和吞键,两边不能同时开着。后开的收掉先开的:替换开始时走
 * {@link takeIsearch},这边开始时叫它一声。
 */
let stopReplacing = (): void => {}
export function onIsearchStart(f: () => void): void {
  stopReplacing = f
}

/** 搜过的词,新的在前。字面和正则各一份(emacs 的 `search-ring` / `regexp-search-ring`),只在内存里。 */
const rings: { plain: IsearchMemory[]; regexp: IsearchMemory[] } = { plain: [], regexp: [] }

export interface IsearchView {
  /** 这块内容此刻的平串。**每次都重算** —— 她流式回答时 DOM 一直在换。 */
  text: () => string
  /** 光标此刻在平串的哪一位;没有光标时给 null。 */
  caret: () => number | null
  /** 走了一步:画高亮 + 滚进视野。`hits` = 全文每一处。 */
  show: (iso: Isearch, hits: readonly (readonly [number, number])[]) => void
  /** 当前那处在屏幕上的位置,给输入法的候选框用。 */
  rect: () => DOMRect | null
  /** 落定:光标停在第 `at` 位。 */
  finish: (at: number) => void
  /** ⌃G:回到出发的样子。 */
  restore: () => void
  /** 收掉高亮。 */
  close: () => void
  /** 出发时正选着:落定后选区从 mark 拉过来。 */
  marked: boolean
  /** 最多数到多少处。不给 = 全数。 */
  most?: number
}

interface Session {
  target: IsearchTarget
  iso: Isearch
  view: IsearchView
  /** 出发点;正文里没有光标时按方向取头或尾。 */
  origin: number
  /** 录宏:从这儿往后的还没记(搜到一半记过一次的,接着从停着的那处算)。 */
  unnoted: number
  site: JumpSite | null
  /** 输入法正在组字:叫它一次就退回组字之前(候选每变一次都从那儿重来)。 */
  uncompose: (() => void) | null
  off: () => void
}

let session: Session | null = null

export function isearchActive(): boolean {
  return session !== null
}

// ── 只读正文这一侧:平串 ⇄ PointAddr ────────────────────────────────────────
// 各格(`[data-row]`)的纯文本按文档序拼起来,**格与格之间插一个 `\n`**。
// 插分隔符不是为了好看:不插的话一个命中可能横跨两个气泡,而那种命中换算回 PointAddr
// 是没有意义的(它落在哪一格?)。插了之后,只有查询串里自己带着换行(isearch 的 ⌃J、⌃Y)
// 才跨得过去,那是人明确要的。

export interface Seg {
  row: string
  base: number
  len: number
}

/**
 * ⚠️ **这两个(flatten / addrAt)对外了**(2026-09-04),给 ⌘F 那条查找栏用(find-chat.ts)。
 *
 * 别再抄一份:这里有两条不显眼的口径,抄的那份必然对不上 ——
 *  ① 格与格之间插一个 `\n`(见上面那段:不插的话命中会横跨两个气泡,换算不回 PointAddr);
 *  ② `addrAt` 落在**格末**时算这一格的、不算下一格的开头(`i <= base + len`)。
 * 口径一旦分岔,表现是"⌘F 数出来 17 个、⌃S 按下去只有 16 次",而两边看起来都对。
 */
export function flatten(scope: PointScope): { text: string; segs: Seg[] } {
  const segs: Seg[] = []
  const parts: string[] = []
  let base = 0
  for (const el of scope.querySelectorAll<HTMLElement>('[data-row]')) {
    const id = el.getAttribute('data-row')
    if (!id) continue
    const t = el.textContent ?? ''
    segs.push({ row: id, base, len: t.length })
    parts.push(t)
    base += t.length + 1 // +1 = 分隔用的 \n
  }
  return { text: parts.join('\n'), segs }
}

export function addrAt(segs: Seg[], i: number): PointAddr | null {
  for (const s of segs) {
    if (i <= s.base + s.len) return { row: s.row, offset: Math.max(0, i - s.base) }
  }
  const last = segs[segs.length - 1]
  return last ? { row: last.row, offset: last.len } : null
}

export function flatIndexOf(segs: Seg[], addr: PointAddr): number | null {
  const s = segs.find((x) => x.row === addr.row)
  return s ? s.base + Math.min(addr.offset, s.len) : null
}

/**
 * 跳转环的两头,给 swoop 复用 —— 它和 isearch 是同一件事的两种形态,
 * 「从哪儿跳走的」该进同一个环(不然 ⌥, 回去的地方取决于你用了哪一个,那是两套历史)。
 */
export function siteNow(): JumpSite | null {
  return io ? io.siteNow() : null
}
export function pushSite(site: JumpSite | null): void {
  if (site && io) io.pushSite(site)
}

/** 把选区摆成从 a 到 b —— 命中的高亮。摆不成就算了(下一记按键会重来)。 */
export function highlight(scope: PointScope, a: PointAddr, b: PointAddr): void {
  const ra = rangeOf(a, scope)
  const rb = rangeOf(b, scope)
  const sel = window.getSelection()
  if (!ra || !rb || !sel) return
  try {
    sel.removeAllRanges()
    const r = document.createRange()
    r.setStart(ra.startContainer, ra.startOffset)
    r.setEnd(rb.startContainer, rb.startOffset)
    sel.addRange(r)
  } catch {
    // 选区 API 对着一个刚被重渲染换掉的节点会抛。高亮没画上不影响落点,吞掉。
  }
}

function fieldView(el: HTMLTextAreaElement): IsearchView {
  const [from, to, dir, top] = [el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop]
  const origin = fieldPoint(el)
  const hits = openFieldHits(el)
  return {
    text: () => el.value,
    caret: () => origin,
    show: (iso, all) => hits.paint(all, iso.s.error ? null : iso.span, iso.s.at),
    rect: hits.rect,
    // 出发时正选着的接着选(emacs:搜到哪儿选到哪儿),没在选就把出发的地方记进 mark 的历史。
    finish: (at) => landField(el, at, origin),
    restore: () => {
      el.setSelectionRange(from, to, dir)
      el.scrollTop = top
    },
    close: hits.close,
    marked: hasTextMark(el)
  }
}

function textView(scope: PointScope): IsearchView {
  const at = (i: number): PointAddr | null => addrAt(flatten(scope).segs, i)
  const caret = (): number | null => {
    const p = pointOf(scope)
    return p && flatIndexOf(flatten(scope).segs, p)
  }
  const origin = caret()
  // 找的时候高亮归命中用,mark 先放下;出发时正选着的,落定和 ⌃G 都要接着选。
  const selecting = hasMark(scope)
  return {
    text: () => flatten(scope).text,
    caret,
    show: (iso) => {
      const p = at(iso.s.at)
      if (!p || (!iso.span && origin === null)) return
      placeAt(scope, p)
      revealPoint(scope)
      const [a, b] = (iso.span ?? []).map(at)
      if (a && b) highlight(scope, a, b)
    },
    rect: () => {
      const sel = window.getSelection()
      return sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null
    },
    finish: (i) => {
      const p = at(i)
      if (p) landPoint(scope, p, origin === null ? null : at(origin), selecting)
    },
    restore: () => {
      const p = origin === null ? null : at(origin)
      if (!p) return
      landPoint(scope, p, null, selecting)
      revealPoint(scope)
    },
    close: () => {},
    marked: selecting
  }
}

// ── 找 ──────────────────────────────────────────────────────────────────────

// 下面这两个(fold / allHits)是 ⌘F 和 swoop 用的那份「找」:字面、smart case。isearch 自己的
// 在 emacs/isearch.ts —— 它还管正则、空白、往哪个方向退。

/**
 * 大小写:查询串**全小写时不分大小写**,带了大写就精确匹配。
 *
 * 这是 emacs 的 `case-fold-search` + smart case,不是随手加的方便:全小写打 "todo"
 * 的人想找到 "TODO",而特意打 "TODO" 的人是在筛。
 */
function fold(s: string, needle: string): string {
  return /[A-Z]/.test(needle) ? s : s.toLowerCase()
}

/**
 * 这屏里所有命中的起点(按文档序,不管此刻往哪个方向搜)。
 *
 * ⚠️ 命中**允许重叠**地数吗?不 —— 步进用的是 `i + n.length` 而不是 `i + 1`:
 * 在 `aaaa` 里搜 `aa`,emacs 的 isearch 给的是 2 个而不是 3 个(它接着找的位置是命中
 * 的末尾)。数出来的总数必须和「一路按 ⌃S 会停几次」对得上,不然那个 `/17` 是句假话。
 */
export function allHits(hay: string, needle: string): number[] {
  if (!needle) return []
  const h = fold(hay, needle)
  const n = fold(needle, needle)
  const out: number[] = []
  for (let i = h.indexOf(n); i >= 0; i = h.indexOf(n, i + n.length)) out.push(i)
  return out
}

/**
 * 底栏那一行。必须有的两样:
 * ① `3/17` —— 「这个词在这儿有几个、我在第几个」决定的是接着按 ⌃S 还是改词;
 * ② ⌃G 会做什么 —— 这是 isearch 和「一个搜索框」最大的区别,而且它有两种:找得到时回原处,
 *    找不到时只退回最近一次找得到的那段。人恰恰是**打完字之后**才想知道怎么退回去。
 */
function prompt(s: Session, hits: readonly (readonly [number, number])[], note?: string): string {
  const { iso } = s
  const { q, ok, forward, wrapped, error, fold, word } = iso.s
  // 组字中的拼音当然找不到,这时候报「找不到」是在打扰人选字。
  const lost = !ok && !s.uncompose
  const tags = [
    word ? '整词' : iso.regexp && '正则',
    fold === 'exact' && '分大小写',
    wrapped && !lost && (iso.over ? '绕了一圈,又过了出发点' : forward ? '已从头开始' : '已从末尾开始')
  ].filter(Boolean)
  const head = `${lost ? '找不到' : forward ? '往下找' : '往上找'}${tags.length ? `(${tags.join(',')})` : ''}:${q.replace(/\n/g, '↵')}`
  const says = note ?? error
  if (says) return `${head}${q ? ' · ' : ''}${says}`
  if (!q) return `${head}(打字开始找,⌥P 翻找过的词,⌃G 回到出发的地方)`
  if (lost) {
    const again = hits.length ? `再按一次从${forward ? '头' : '末尾'}找,` : ''
    return `${head}(${again}⌃G 退回${iso.lastGood === q ? '上一处' : iso.lastGood ? `「${iso.lastGood}」` : '重打'})`
  }
  // 第几个:按文档序数,和方向无关 —— 往上搜时数字从大往小走,那正是"我在往回走"的样子。
  // 整词搜索里正打着的那个词会先停在半个词上,那不算一处,就不报第几个。
  const at = hits.findIndex((h) => h[0] === iso.span?.[0]) + 1
  const { most = Infinity } = s.view
  const many = hits.length > most && ` · ${at ? `第 ${at} 处,` : ''}一共超过 ${most} 处`
  return `${head}${many || (at ? ` ${at}/${hits.length}` : '')} · ⌃G 回原处`
}

/** 走完一步:画、滚、说。`note` = 这一记没做成什么(⌃W 后面没字了……)。 */
function refresh(s: Session, note?: string): void {
  const hits = s.iso.hits(s.view.text(), (s.view.most ?? Infinity) + 1) // 多数一处才知道超没超
  s.view.show(s.iso, hits)
  placeSink() // 输入法的候选框跟到命中处
  // sticky:它说的是「你此刻在搜索里」。5 秒一过自己消失的话,键盘还被它接管着,而屏幕上什么都没写。
  message(prompt(s, hits, note), { sticky: true })
}

// ── 输入法的落脚点 ──────────────────────────────────────────────────────────
// 查询串是从 `keydown` 一个字符一个字符攒起来的,而中文走的是输入法的组合事件 —— 组合中的
// keydown 只有 `key === 'Process'`(且 `isComposing` 为真,下面那个 handler 直接放行),真正的字
// 在 `compositionend.data` 里。所以摆一个**看不见的 input** 接住输入法:
// ① 它挂在搜索的那块地方**里面**(不是 body):App 那边判「焦点还在这块区域里」靠的是
//    `box.contains(document.activeElement)` —— 挂出去的话光标会灭、层栈会塌回 global;
// ② 它跟着命中处走(placeSink),否则候选框会飘在屏幕左上角,离你正在看的地方最远;
// ③ 普通 ASCII 仍然走原来的 keydown 那条路(那一记被吃掉,进不了这个 input),
//    这里只认组合事件 —— 两条路各管各的,input 的 value 永远是空的。
let sink: HTMLInputElement | null = null
/** 搜完焦点还给谁。 */
let home: HTMLElement | null = null

const onCompose = (e: CompositionEvent): void => {
  const s = session
  if (!s) return
  if (sink) sink.value = ''
  s.uncompose?.()
  // 组合中就拿未定的候选去找:找得到就一路高亮着走,和打拼音时看着结果变是一回事。
  s.uncompose = e.type === 'compositionend' ? null : s.iso.mark()
  s.iso.type(s.view.text(), e.data ?? '')
  refresh(s)
}

/**
 * 把这个隐形 input 挪到命中处 —— 输入法的候选框跟着它走。
 *
 * 差多少挪多少,不直接写坐标:秘书卡带 `backdrop-filter`,`position: fixed` 在它里面是对着
 * 那张卡算的,不是对着窗口。
 */
function placeSink(): void {
  const r = session?.view.rect()
  if (!sink || !r || (r.width === 0 && r.height === 0)) return
  const now = sink.getBoundingClientRect()
  sink.style.left = `${Math.round(parseFloat(sink.style.left) + r.left - now.left)}px`
  sink.style.top = `${Math.round(parseFloat(sink.style.top) + r.top - now.top)}px`
}

/**
 * 焦点被别人拿走了(M-x、切标签):落定,但不把焦点抢回来。
 *
 * 换窗口时 `activeElement` 还是它自己,那不算 —— 回来接着搜。
 */
const onSinkBlur = (): void => {
  if (document.activeElement !== sink) endIsearch(false)
}

function openSink(target: IsearchTarget): void {
  dropSink()
  const el = document.createElement('input')
  el.type = 'text'
  el.tabIndex = -1
  el.setAttribute('aria-hidden', 'true')
  el.dataset.isearchSink = '' // 失焦即存的框(md 改块)靠它认出「只是借走一下」
  // 1×1 的透明方块。⚠️ 不能用 `display:none` / `visibility:hidden` / `width:0` ——
  // 那三种在 Chromium 上都拿不到焦点,也就开不了输入法。
  el.style.cssText =
    'position:fixed;left:0;top:0;width:1px;height:1em;padding:0;margin:0;border:0;outline:0;opacity:0;background:transparent;color:transparent;caret-color:transparent;z-index:-1'
  const host = target.kind === 'text' ? target.scope : target.kind === 'model' ? target.host : (target.el.parentElement ?? document.body)
  host.appendChild(el)
  el.addEventListener('compositionstart', onCompose)
  el.addEventListener('compositionupdate', onCompose)
  el.addEventListener('compositionend', onCompose)
  home = target.kind === 'field' ? target.el : (document.activeElement as HTMLElement | null)
  sink = el
  el.focus({ preventScroll: true })
  el.addEventListener('blur', onSinkBlur)
}

/** 收掉 input。`back` = 焦点还给出发的地方;不还的话焦点落在 body 上,下一记按键谁都收不到。 */
function closeSink(back: boolean): void {
  const [el, to] = [sink, home]
  sink = home = null
  if (!el) return
  el.removeEventListener('blur', onSinkBlur)
  if (back) {
    el.remove()
    if (to?.isConnected) to.focus({ preventScroll: true })
    return
  }
  // 拿走焦点的那块浮层记着「我是从这个 input 上被叫出来的」,收起时会来还焦点。所以它先留着,
  // 等那一下到了再转给输入框。没等到的话,下一次搜索开头会收走它。
  left = el
  el.addEventListener('focus', () => {
    dropSink()
    if (to?.isConnected) to.focus({ preventScroll: true })
  })
}

let left: HTMLInputElement | null = null
function dropSink(): void {
  left?.remove()
  left = null
}

// ── 起、落、退 ──────────────────────────────────────────────────────────────

/**
 * 进入增量搜索。已经在搜的时候再按 = 跳下一个(顺带换方向)。`regexp` = 起手就按正则找。
 *
 * 返回 true = 这一记被吃掉了,调用方 preventDefault。底栏自己的多行框给 false:找的那句提示正好被它盖住。
 */
export function startIsearch(dir: IsearchDir, target: IsearchTarget, regexp = false): boolean {
  if (session) {
    again(session, dir)
    return true
  }
  if (target.kind === 'field' && target.el.closest('[data-layer-transparent]')) return false
  stopReplacing()
  noteOtherCommand() // 杀死环的追加链在这儿断开(isearch 是"另一条命令")
  const view = target.kind === 'model' ? target.view() : target.kind === 'field' ? fieldView(target.el) : textView(target.scope)
  const origin = view.caret() ?? (dir === 'forward' ? 0 : view.text().length)
  // 档位取 INLINE:它开在草稿纸、秘书抽屉里面,按 ⌃G / Esc 该先退搜索,再按一次才关那块面板。
  const offCancel = registerCancel(CANCEL_LEVEL.INLINE, () => {
    abortIsearch()
    return true
  })
  const offArrive = onCommandArrive((id) => {
    if (!OURS.has(id)) endIsearch(true)
  })
  const s: Session = {
    target,
    iso: new Isearch(origin, dir === 'forward'),
    view,
    origin,
    unnoted: origin,
    site: siteNow(),
    uncompose: null,
    off: () => {
      offCancel()
      offArrive()
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onPointer, true)
      view.close()
    }
  }
  if (regexp) s.iso.toggleRegexp()
  session = s
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('pointerdown', onPointer, true)
  openSink(target)
  refresh(s)
  return true
}

/** 那几条「搜起来」的命令各是怎么起手的。 */
export function isearchBy(id: IsearchAction, target: IsearchTarget): boolean {
  const back = id === 'isearch-backward' || id === 'isearch-backward-regexp'
  return startIsearch(back ? 'backward' : 'forward', target, id.endsWith('-regexp'))
}

/** 主进程送来的命令里,还归这次搜索管的那几条;别的一律先落定。 */
const OURS: ReadonlySet<unknown> = new Set<KeybindAction>([
  ...ISEARCH_ACTIONS,
  'isearch-toggle-word',
  'query-replace'
])

/**
 * 录宏:从 `from` 找 `text`,落在了 `at` 那一处的哪一头。中间按了几下 ⌃S 不记,放的时候数第几处。
 * swoop 落定也走这儿(text-swoop.ts)。
 */
export function noteSearch(text: string, hay: string, from: number, at: number, edge: 'start' | 'end'): void {
  if (!macroListening()) return
  const step = searchStep(text, allHits(hay, text), from, at, edge)
  if (step) window.api.shortcuts.noteLocalCommand({ ...step })
  else notInMacro('这样搜')
}

/**
 * 录宏:搜到此刻这一段该记成哪一步,没有新走的给 null。记不下来的当场说一句。
 *
 * 平时落定时才记;搜到一半主进程要往宏里记一条命令、或者停录,得先把这一步要过去
 * (useMacros.ts)—— 等落定再记,它就排到那条命令后面去了。
 */
export function takeSearchStep(): SearchStep | null {
  return session && stepOf(session)
}

function stepOf(s: Session): SearchStep | null {
  const { at } = s.iso.s
  const { span } = s.iso
  const from = s.unnoted
  if (!macroListening() || !span || at === from) return null
  s.unnoted = at
  const hay = s.view.text()
  const word = s.iso.landed(hay)
  const step = word && searchStep(word, allHits(hay, word), from, span[0], at === span[0] ? 'start' : 'end')
  if (!step) notInMacro('这样搜')
  return step ? { ...step, ...(s.view.marked ? { mark: true } : {}) } : null
}

/** ⌃S / ⌃R 又一记。 */
function again(s: Session, dir: IsearchDir): void {
  s.iso.repeat(s.view.text(), dir === 'forward', ringOf(s))
  refresh(s)
}

/** ⌥S W:搜着就开关「只找整词」;没在搜就在 `target` 里从光标往下搜起来。没处可搜给 false。 */
export function toggleWordSearch(target: IsearchTarget | null): boolean {
  if (!session && !(target && startIsearch('forward', target))) return false
  session!.iso.toggleWord()
  refresh(session!)
  return true
}

const ringOf = (s: Session): IsearchMemory[] => rings[s.iso.regexp ? 'regexp' : 'plain']

/**
 * 落定:停在最近一次找到的地方,**起点**进跳转环,查询串进历史。没在搜就什么都不做。
 * `back` = 焦点还给出发的地方。
 */
export function endIsearch(back: boolean): void {
  const s = session
  if (!s) return
  session = null
  s.uncompose?.() // 没选定的拼音不算查过的词
  const { q, fold, word, at, other } = s.iso.s
  rings[s.iso.regexp ? 'regexp' : 'plain'] = pushSearch(ringOf(s), { q, fold, word })
  if (other !== null) s.view.finish(at)
  // 没挪过窝的搜索不进环 —— 环里存的是"我从哪儿跳走的",没跳就没有来处。
  if (at !== s.origin) pushSite(s.site)
  s.off()
  closeSink(back)
  clearMessage()
  const step = stepOf(s)
  if (step) window.api.shortcuts.noteLocalCommand({ ...step })
}

/** 搜到一半转去换字:照回车那样落定,交出搜的词、怎么找的、在哪儿搜、停在了哪一处。没在搜给 null。 */
export function takeIsearch(): (Sought & { target: IsearchTarget }) | null {
  const s = session
  if (!s) return null
  endIsearch(true)
  const { iso, target } = s
  return { text: iso.s.q, regexp: iso.regexp, search: iso.pattern, at: iso.span?.[0] ?? null, target }
}

/** ⌃G / Esc:此刻找不到就只退回最近一次找得到的那段;否则回到出发的地方,**什么都不留**。 */
function abortIsearch(): void {
  const s = session
  if (!s) return
  if (!s.iso.abort()) {
    refresh(s)
    return
  }
  session = null
  s.view.restore()
  s.off()
  closeSink(true)
  clearMessage()
}

/** 鼠标点下去 = 去做别的了。先把焦点还回去,这一下点到哪儿照旧由它自己决定。 */
const onPointer = (): void => endIsearch(true)

// ── 临时态自己的 keymap ─────────────────────────────────────────────────────
// 挂在**捕获阶段**:这一态开着的时候,普通字符不能落进输入框、⌃S 不能再被别人认领。
//
// ⚠️ `Escape` 与 ⌃G **不在这里处理** —— 它们走 cancel-stack 那条唯一的链(上面注册的那条)。
//    两边各写一套的话,迟早在某个浮层上行为不一致。

/** 固定键(emacs 的 `isearch-mode-map`,⇧⏎ 那两条是 Spacemacs 加的)。返回一句 = 这一记没做成什么。 */
const KEYS: Record<string, (s: Session, text: string) => string | void> = {
  enter: () => endIsearch(true),
  'ctrl+m': () => endIsearch(true),
  'shift+enter': (s) => again(s, 'forward'),
  'alt+shift+enter': (s) => again(s, 'backward'),
  'ctrl+j': (s, text) => s.iso.type(text, '\n'),
  backspace: (s) => (s.iso.del() ? undefined : '已经退到头了'),
  // 打完大写 ⇧ 常常还没松。当成别的键的话,这一记删的是输入框里的字。
  'shift+backspace': (s) => (s.iso.del() ? undefined : '已经退到头了'),
  'ctrl+w': (s, text) => (s.iso.yankWord(text, (v, from) => wordEdge(v, from, 'forward')) ? undefined : '后面没有字了'),
  'ctrl+y': (s) => {
    void readForYank().then((clip) => {
      if (session !== s) return
      noteOtherCommand() // 粘进的是查询串 —— 落定之后的 ⌥Y 不该去换输入框里的字
      s.iso.yank(s.view.text(), clip)
      refresh(s, clip ? undefined : '没有可粘的字')
    })
  },
  'alt+p': (s, text) => (s.iso.recall(text, ringOf(s), true) ? undefined : '还没搜过别的词'),
  'alt+n': (s, text) => (s.iso.recall(text, ringOf(s), false) ? undefined : '还没搜过别的词'),
  'alt+c': (s) => s.iso.toggleCase(),
  'alt+r': (s) => s.iso.toggleRegexp(),
  // Emacs 的 M-%。只在搜着的时候是它,别处 ⌥⇧5 不归这儿。
  'alt+shift+5': () => (io ? io.replace() : '这儿换不了')
}

const onKey = (e: KeyboardEvent): void => {
  const s = session
  if (!s) return
  if (e.isComposing || (e.keyCode === 229 && e.key !== 'Dead')) {
    // 输入法组合中:候选框是它自己的事,别抢。只是别让回显区把它当成「下一记命令」擦掉提示。
    // mac 的死键(⌥N)也带 229,它是命令。
    e.stopImmediatePropagation()
    return
  }
  // 这块地方被拆掉了:切项目、关面板,或者只有那块输入框换了一个(秘书收起 / 展开对话)。
  if (!sink?.isConnected || home?.isConnected === false) return endIsearch(true)
  if (e.key === 'Escape') return // ← cancel-stack 接管
  const sig = eventSignature(e)
  // 按下 Shift 准备打大写而已,不算"别的命令"。
  if (!sig || /^(CapsLock|Fn|AltGraph|NumLock|Unidentified)$/.test(e.key)) return
  const kb = kbRef.current
  if (sig === kb.cancel) return // ⌃G,同上

  let run = KEYS[sig]
  if (sig === kb['isearch-forward'] || sig === kb['isearch-forward-regexp']) run = (x) => again(x, 'forward')
  else if (sig === kb['isearch-backward'] || sig === kb['isearch-backward-regexp']) run = (x) => again(x, 'backward')
  else if (sig === kb['isearch-toggle-word']) run = (x) => x.iso.toggleWord()
  // 一个可打印字符 = 加进查询串。带 ⌘/⌃/⌥ 的一律不是(那些是命令)。
  else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) run = (x, text) => x.iso.type(text, e.key)
  // 没绑命令的死键(⌥E 打 é)归输入法,它接下来会走组合事件。
  else if (!run && e.key === 'Dead' && !Object.values(kb).includes(sig)) return

  if (!run) return passOn(e)
  e.preventDefault()
  // 用 Immediate:这一记到此为止。回显区也在 window 上听着「下一记按键就擦掉」,话没变的时候
  // (又一次「已经退到头了」)它会把刚说的这句擦没。
  e.stopImmediatePropagation()
  const note = run(s, s.view.text())
  if (session === s) refresh(s, note ?? undefined)
}

/**
 * 不归 isearch 管的键 = 落定,再把这一记照原样执行(emacs 的 `isearch-exit` + 重读这一记)。
 *
 * 这一记是朝着那个隐形 input 来的,那块输入框自己的 onKeyDown 收不到,得派一份副本给它。
 * 有人接了就到此为止;没人接就把**原来那一记**放行 —— 副本不带浏览器的默认动作,而方向键、⌘V、
 * mac 自带的 ⌃N ⌃A 全靠那个,它会落在已经拿回焦点的输入框上。
 */
function passOn(e: KeyboardEvent): void {
  const to = home
  endIsearch(true)
  if (!to?.isConnected) return
  e.stopImmediatePropagation()
  if (!to.dispatchEvent(new KeyboardEvent(e.type, e))) e.preventDefault()
}

/** 单测 / 热更新用:把这一态连同监听一起拆掉。 */
export function resetIsearch(): void {
  session?.off()
  session = null
  closeSink(true)
  dropSink()
  rings.plain = rings.regexp = []
  io = null
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    session?.off()
    session = null
  })
}
