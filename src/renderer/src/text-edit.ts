// **改字、但不进粘贴环的那些命令** —— emacs 的 `C-d` `C-t` `M-t` `M-u` `M-l` `M-c`,还有并行、并空白、
// 对调两行、并段那一批(算法在 emacs/edit-ops.ts),在输入框里的实现。
//
// 这一族和它的两个邻居的分工,值得一次说清(三处的注释指向的是同一条线):
//   · point.ts    —— 只动光标,一个字都不改。判据是"有正文可走"(层:text)。
//   · kill-ring.ts —— 改字,而且**改掉的那段进粘贴环**(⌃Y 粘得回来)。判据是"可改"。
//   · 这儿        —— 改字,但**一个字都不进环**。emacs 里 `C-t` `M-u` 也确实不进 kill-ring:
//                    它们是 undo 的事,不是 yank 的事。
// 这一族之所以要独立成一个模块而不是塞进 kill-ring.ts,理由就是最后那一句:那个文件里
// 每一条命令的最后一步都是 `killText(...)`,混进这些不 kill 的命令会让那条纪律读不出来了。
//
// ── 为什么要自己做,而不是让浏览器做 ──────────────────────────────────────────
// macOS 的文本框自带一批 emacs 绑定(⌃F ⌃B ⌃A ⌃E ⌃D ⌃K…),point.ts 里那段
// TEXTAREA_HANDLED 的注释写着「浏览器自己就做了的我们不做,做了就是一记按键走两格」。
// 那条纪律在这儿**不适用**,三个理由,按重要性排:
//  ① 除了 `⌃D`,这一族 Chromium 在文本框里**根本没有**(它的 mac secondary 绑定表里只有
//     移动和删除那几条)。不做就是没有。
//  ② `⌃D` 有,但它只在**按键**这条路上有。这一族同时还挂在 M-x、宏重放、⌃X 前缀树上,
//     那三条路上没有"一记按键"可以漏给浏览器 —— 让浏览器做的话,面板上列着一条
//     选中之后什么都不发生的命令,而**面板撒谎比面板不存在更糟**。
//  ③ 自己做才有单一落点:都走同一个 `replaceIn`。
//
// ── 光标停在哪儿 ────────────────────────────────────────────────────────────
// 按字、按词的那几条全停在 `from + insert.length`(删完停在删掉那处,对调完停在后一半的末尾,
// 改大小写停在词尾 —— emacs 就是这样),所以 `EditPatch.caret` 不给就是它。不在那儿的才各自给一个:
// 并行、并段这些一次换掉好几处的,和带了负数的(`⌃U -2 ⌃T`:光标跟着那个字往回走,停在它后面;
// `⌃U -2 ⌥U`:光标不动)。

import { EMACS_EDIT_ACTIONS, type EmacsEditAction, type LineAction } from '../../shared/store'
import { message } from './echo'
import {
  bracketAt,
  deleteBlankLines,
  deleteHorizontalSpace,
  joinLines,
  justOneSpace,
  matchBracket,
  transposeLines,
  unfill,
  caseRegion,
  type EditPatch
} from './emacs/edit-ops'
import { lineOp } from './emacs/line-ops'
import { toArg, type Given } from './emacs/prefix-arg'
import { transpose } from './emacs/transpose'
import { nextGrapheme, prevGrapheme } from './emacs/word'
import { activeEnd, clearTextMark, pointTo, wordEdge } from './point'
import { sayNoRoom, sayNoText } from './prefix-arg'
import { checkpointBeforeEdit, noteWritten } from './undo-ring'

type Field = HTMLTextAreaElement | HTMLInputElement

/**
 * 写值必须走**原型上的原生 setter**,不能 `el.value = …`。
 *
 * React 会在**节点自己身上**装一层 value 的 getter/setter(它的 value tracker,用来判
 * "这次事件到底有没有改值")。直接赋值走的正是那一层,tracker 当场把新值记成"当前值";
 * 等 input 事件派发过去,React 拿 `node.value` 和 tracker 的记账一比 —— 一模一样 ——
 * 于是判定"没变化",**把这记事件整个丢掉**,onChange 根本不触发。
 *
 * 表现就是 ⌃Y 粘进去的字**一闪就没**:DOM 确实改了(所以看得见),但 state 没变,
 * 下一次重渲染(比如 setSelectionRange 引出的 onSelect → updateMention)把它还原。
 * 从原型上取 setter 绕开实例上那一层,tracker 记的还是旧值,React 才认这次变化。
 *
 * ⚠️ 2026-08-17 从 kill-ring.ts 搬到这儿。**这段话不许出现第二份** —— 它说的是"React 的
 *    受控输入框怎么写值",和杀死环没有任何关系;留在那儿的话,这个文件里的命令
 *    迟早会有人用 `el.value = …` 再写一遍,而那个 bug 的表现("改完一闪就没")
 *    和写值这件事看起来毫无关系。
 */
function setNativeValue(el: Field, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value // 兜底:取不到就退回直接赋值,至少 DOM 是对的
}

/**
 * 写一次值 + 光标(或选区)回字段,并派发 input 事件——React 的受控组件靠那个事件才知道
 * 值变了。`replaceIn` 和撤销/重做(undo-ring.ts 的 computeUndo/computeRedo)最后都落在
 * 这一步,所以从这儿单独拆出来、导出:两边**共用同一处"写值必须走原型 setter"的写法**
 * (警告见 setNativeValue 头上那段),别在 undo-ring.ts 里再抄一份。
 *
 * ⚠️ `noteWritten` 要在派发**之前**:撤销环也听着 input,不先说一声的话,这一次写值会被
 * 它当成有人从外面换掉了正文,把整条历史作废。
 */
export function writeValue(el: Field, value: string, selectionStart: number, selectionEnd: number): void {
  setNativeValue(el, value)
  el.setSelectionRange(selectionStart, selectionEnd)
  noteWritten(el)
  // ⚠️ **必须派发**:光改 DOM 绕过了 React 的合成事件,受控组件的 state 不会变,
  //    下一次重渲染就把用户刚粘进去的东西**整个抹掉**。
  //    `bubbles: true` 是 React 事件委托的前提(它挂在根节点上)。
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/**
 * 往输入框里替换一段。光标停在替换进去那段的末尾,`caret` 给了就停在那儿(`⌃U ⌃Y` 停在前面)。
 * 别在调用处再补一次 setSelectionRange:补了之后两处就有两个"光标该在哪"的说法。
 *
 * ⚠️ **改字之前先记一个撤销检查点**——`checkpointBeforeEdit` 是改字命令进撤销环唯一的
 * 入口,漏调的表现是"这条命令按了,但 ⌃/ 撤不回去",而且不会有任何报错。kill-ring.ts
 * 和这个文件自己的命令(runEditCommand)全部走这一个函数,所以这一处钩子就接住了
 * "kill-ring 改字管线"上的每一条命令,不用在每条命令里各挂一次。
 */
export function replaceIn(el: Field, from: number, to: number, text: string, caret = from + text.length): void {
  checkpointBeforeEdit(el)
  // 单行框会把换行整个删掉,字数对不上,光标和下一记 ⌥Y 就都落错地方。先换成空格,和原生粘贴一样。
  if (el instanceof HTMLInputElement) text = text.replace(/[\r\n]/g, ' ')
  const v = el.value
  writeValue(el, v.slice(0, from) + text + v.slice(to), caret, caret)
}

/** `C-j` 插进去的那段:换行,加上光标这一行开头的空白(光标就在那段空白里的,只带到光标为止)。 */
export function newlineIndent(v: string, at: number): string {
  const line = v.slice(v.lastIndexOf('\n', at - 1) + 1, at)
  return `\n${/^\s*/.exec(line)?.[0] ?? ''}`
}

/**
 * 三条大小写命令共用的那一段。
 *
 * emacs 的语义是「**从 point 到词尾**」,不是「整个词」—— 光标停在 `foo|Bar` 中间按 ⌥U
 * 只把 `Bar` 变大写。这一条必须照做:改成"整个词"的话,在一串驼峰里根本没法只改后半截,
 * 而那正是这几个键在 emacs 里最常见的用法。
 *
 * `capitalize` 那一支要先跳到词首再动手 —— 光标在词**前面**时,首字母是那个词的首字母,
 * 不是空格或者括号。三条走同一个区间、只有变换函数不同,所以写在一处。
 */
function caseEdit(v: string, from: number, how: EmacsEditAction): EditPatch | null {
  const end = wordEdge(v, from, 'forward')
  if (end <= from) return null // 后面没有词了
  const seg = v.slice(from, end)
  if (how === 'upcase-word') return { from, to: end, insert: seg.toUpperCase() }
  if (how === 'downcase-word') return { from, to: end, insert: seg.toLowerCase() }
  // capitalize:词前面的原样留着,第一个**字**大写、其余小写。
  const head = Math.max(from, wordEdge(v, end, 'backward'))
  const [first = '', ...rest] = v.slice(head, end)
  return { from, to: end, insert: v.slice(from, head) + first.toUpperCase() + rest.join('').toLowerCase() }
}

/**
 * `C-t` —— 对调光标两侧的字。
 *
 * 两种情形,emacs 里都成立,少一种就会在最常用的场合失效:
 *  · 光标在**行尾 / 文末**:对调**前面那两个**字。`teh` 打完光标正好在末尾,这是 ⌃T 存在
 *    的头号理由 —— 只实现"两侧对调"的话这一下什么都不会发生。
 *  · 其余:对调前后各一个字,光标往后挪一格(于是连按会把一个字一路往后拖)。
 * 换行也算一个字(emacs 和代码编辑器都是),所以行首按一下会把头一个字送到上一行。
 */
function transposeChars(v: string, at: number): EditPatch | null {
  const atEnd = at >= v.length || v[at] === '\n'
  const mid = atEnd ? prevGrapheme(v, at) : at
  const from = prevGrapheme(v, mid)
  const to = atEnd ? at : nextGrapheme(v, at)
  if (from === mid) return null
  return { from, to, insert: v.slice(mid, to) + v.slice(from, mid) }
}

/**
 * `M-t` —— 对调光标前后那两个词,光标停在后一个词(现在是前一个词的内容)的末尾。
 * 夹在中间的标点、空白、换行原地不动:`foo, bar` → `bar, foo`。
 *
 * ⚠️ **只有一侧有词时的退让是刻意的**:前面没有就对调接下来那两个(emacs 也是这个行为),
 *    后面没有就对调前面那两个。后半句是我们自己加的 —— emacs 会报「没有两样东西可对调」,
 *    而人刚打完两个写反了的词、光标正停在末尾,这时候要的就是这个。
 */
function transposeWords(v: string, at: number): EditPatch | null {
  let e1 = wordEdge(v, wordEdge(v, at, 'backward'), 'forward')
  let s1 = wordEdge(v, e1, 'backward')
  let e2 = wordEdge(v, e1, 'forward')
  let s2 = wordEdge(v, e2, 'backward')
  if (s2 < e1) {
    e2 = e1
    s2 = s1
    s1 = wordEdge(v, s2, 'backward')
    e1 = wordEdge(v, s1, 'forward')
  }
  if (s1 === s2 || e1 > s2) return null // 一共就一个词
  return { from: s1, to: e2, insert: v.slice(s2, e2) + v.slice(e1, s2) + v.slice(s1, e1) }
}

/** ⌃U 后面的数是「做几个」的那几条。别的要么拿它当别的意思,要么不认。 */
export const COUNTS: ReadonlySet<EmacsEditAction> = new Set<EmacsEditAction>([
  'delete-char',
  'transpose-chars',
  'transpose-words',
  'transpose-lines',
  'transpose-sexps',
  'transpose-sentences',
  'transpose-paragraphs',
  'upcase-word',
  'downcase-word',
  'capitalize-word'
])

const NOTHING: Partial<Record<EmacsEditAction, string>> = {
  'transpose-chars': '这里没有两样东西可以对调',
  'transpose-words': '这里没有两样东西可以对调',
  'transpose-lines': '只有一行,没有可以对调的',
  'transpose-sexps': '光标前后没有两段可以对调',
  'transpose-sentences': '光标前后没有两句可以对调',
  'transpose-paragraphs': '光标前后没有两段可以对调',
  'open-line': '行数得是正数,这一下没断开',
  'delete-horizontal-space': '光标两侧没有空白',
  'just-one-space': '这里已经是一个空格了',
  'delete-indentation': '没有可以并上来的行',
  'delete-blank-lines': '这附近没有空行',
  'unfill-paragraph': '这一段没有断开的行'
}

/** 没什么可改时说的那一句 —— 输入框和编辑器共用。`picked`:此刻选中着字。 */
export function nothingToEdit(cmd: EmacsEditAction, picked = false): void {
  if (cmd === 'upcase-region') message(picked ? '选中的文字里没有小写字母' : '没有选中文字')
  else if (cmd === 'downcase-region') message(picked ? '选中的文字里没有大写字母' : '没有选中文字')
  else message(NOTHING[cmd] ?? '后面没有内容了')
}

/** 改不了的框里按了改字的命令。 */
export const READ_ONLY = '这份内容是只读的,改不了'

/** 单行框里放不下换行:会被压成空格,字全挤在一起。 */
export const ONE_LINE = '这个框只有一行,放不下'

/** 按 ⌥⇧5 时括号只有一半 —— 输入框和编辑器共用。 */
export const UNPAIRED = '这个括号没有配对的另一半'

/** `⌥⇧5`:在括号上就跳到另一半那儿,不在就打一个 `%`(⌃U N 打 N 个)。 */
function matchParen(el: Field, n: number): void {
  const at = activeEnd(el)
  const i = bracketAt(el.value, at)
  if (i < 0) {
    if (n < 1) return sayNoText(n)
    const [from, to] = [el.selectionStart ?? at, el.selectionEnd ?? at]
    clearTextMark(el)
    replaceIn(el, from, to, '%'.repeat(n))
    return
  }
  const to = matchBracket(el.value, i)
  if (to < 0) message(UNPAIRED)
  else pointTo(el, to)
}

/** 从 `at` 走 `n` 个字(负数往前)。没有那么多字给 `null`。 */
function hop(v: string, at: number, n: number): number | null {
  for (let i = Math.abs(n); i > 0; i--) {
    const next = n > 0 ? nextGrapheme(v, at) : prevGrapheme(v, at)
    if (next === at) return null
    at = next
  }
  return at
}

/** ⌥/ 要看上一条命令是什么(dabbrev.ts),⌃Q 要等下一记键(quoted-insert.ts),各自成一份。 */
export type FieldEdit = Exclude<EmacsEditAction, 'dabbrev-expand' | 'quoted-insert'>

/**
 * `⌃U n ⌃T` —— 把光标前面那个字往后拖 `n` 个字(负数往前拖),光标跟着它走。
 * 前后没有那么多字就整个不做。
 */
function dragChar(v: string, at: number, n: number): EditPatch | null {
  const s = prevGrapheme(v, at)
  const to = hop(v, n > 0 ? at : s, n)
  if (s === at || to === null) return null
  const char = v.slice(s, at)
  if (n > 0) return { from: s, to, insert: v.slice(at, to) + char }
  return { from: to, to: at, insert: char + v.slice(to, s), caret: to + char.length }
}

/** `⌃U n ⌥T` —— 光标前面那个词往后越过 `n` 个词(负数往前)。词不够就整个不做。 */
function dragWord(v: string, at: number, n: number): EditPatch | null {
  const ahead = n > 0 ? 'forward' : 'backward'
  const back = n > 0 ? 'backward' : 'forward'
  const s1 = wordEdge(v, at, 'backward')
  const e1 = wordEdge(v, s1, 'forward')
  if (s1 === e1) return null
  let far = n > 0 ? e1 : s1
  for (let k = Math.abs(n); k > 0; k--) {
    const next = wordEdge(v, far, ahead)
    // 这一步越过的是不是真有一个词:从落点往回走,得回得到出发处这一侧。
    const start = wordEdge(v, next, back)
    if (n > 0 ? start < far : start > far) return null
    far = next
  }
  let near = far
  for (let k = Math.abs(n); k > 0; k--) near = wordEdge(v, near, back)
  const word = v.slice(s1, e1)
  if (n > 0) return { from: s1, to: far, insert: v.slice(near, far) + v.slice(e1, near) + word }
  return { from: far, to: e1, insert: word + v.slice(near, s1) + v.slice(far, near), caret: far + word.length }
}

/** `⌃U n ⌥U` 那三条:后面 `n` 个词一起改,停在末尾;负数改前面那几个,光标不动。 */
function caseWords(v: string, at: number, how: EmacsEditAction, n: number): EditPatch | null {
  let from = at
  for (let k = n; k < 0; k++) from = wordEdge(v, from, 'backward')
  const text = n < 0 ? v.slice(0, at) : v
  let to = from
  let insert = ''
  for (let k = Math.abs(n); k > 0; k--) {
    const p = caseEdit(text, to, how)
    if (!p) break
    insert += p.insert
    to = p.to
  }
  if (to <= from) return null
  return n > 0 ? { from, to, insert } : { from, to, insert, caret: at + insert.length - (to - from) }
}

/**
 * 在输入框里执行一条改字命令。返回**有没有处理**(false ⇒ 别 preventDefault)。`given` 见 {@link editPatch}。
 *
 * ⚠️ 「没什么可做」和「不归我管」是**两件事**,返回值不一样:
 *    · 到了文末按 ⌃D、一行只有一个词按 ⌥T —— **返回 true**。这一记是我们的,只是这一刻
 *      没东西可改;放行的话它会落回浏览器再做一遍(⌃D)或者往输入框里落一个 `†`(⌥T),
 *      两种都是"按了之后莫名其妙"。
 *    · 不在这一族里 —— 返回 false,原样交给别人。
 */
export function runEditCommand(cmd: FieldEdit, el: Field, given: Given = null): boolean {
  const arg = toArg(given)
  if (cmd === 'goto-match-paren') {
    matchParen(el, arg.n)
    return true
  }
  const v = el.value
  const [from, to] = [el.selectionStart ?? 0, el.selectionEnd ?? 0]
  const patch = editPatch(v, from, to, cmd, activeEnd(el), arg)
  if (!patch) {
    if (arg.given && COUNTS.has(cmd)) sayNoRoom(arg)
    else nothingToEdit(cmd, from < to)
    return true
  }
  if (cmd === 'open-line' && el instanceof HTMLInputElement) {
    message(ONE_LINE)
    return true
  }
  // 字要改了,选择状态到此为止(emacs 也是);留着的话,下一记移动会从旧 mark 拉出一段选区。
  // 先撤再改:撤销会照改之前的样子还原,选区跟着回来的话,接着打的字就把它盖掉了。
  clearTextMark(el)
  const caret = patch.caret ?? patch.from + patch.insert.length
  // 只挪光标的(⌥⎵ 停在唯一那个空格前面)不写值:写了就多出一步什么都不变的撤销。
  if (v.slice(patch.from, patch.to) === patch.insert) el.setSelectionRange(caret, caret)
  else replaceIn(el, patch.from, patch.to, patch.insert, caret)
  return true
}

/**
 * 这一条命令在 `v` 上、选中 `[from, to)` 时**该改成什么** —— 纯函数,不碰 DOM。
 *
 * `at` = 光标在哪一头:选中着的时候,只有不带参数的 ⌃D 和那几条「对选区」的是冲着那一段去的,
 * 别的都从光标算起。`given` = ⌃U 的那一份:按个数来的几条做那么多个(整个算一次改动,撤销也就
 * 一步;做不到那么多就 `null`),⌥⎵ 留那么多个空格,⌥⇧6 只看给没给,其余不认。
 *
 * ⚠️ 之所以要把它从 `runEditCommand` 里拆出来导出:**Monaco 那一侧要用同一份变换**
 *    (editor/emacs-keys.ts 的 runWordEdit,喂给它的是光标前后各两个词那一段)。抄第二份的话,
 *    「⌥T 在输入框里对调的是这两个词,在编辑器里对调的是另外两个」这种走散不会有任何报错,
 *    而它恰恰是最难被人发现的一类不一致。
 */
export function editPatch(
  v: string,
  from: number,
  to: number,
  cmd: Exclude<FieldEdit, 'goto-match-paren'>,
  at = to,
  given: Given = null
): EditPatch | null {
  const { n, given: counted } = toArg(given)
  if (counted && n === 0 && COUNTS.has(cmd)) return null
  switch (cmd) {
    // `C-d`。**有选中就删选中那段** —— emacs 的 delete-char 在 region 活着时删的正是它,
    // 而人此刻眼睛里看到的就是那一片高亮。带了数字就是冲着字数来的,不看选区。
    case 'delete-char': {
      if (from !== to && !counted) return { from, to, insert: '' }
      const end = hop(v, at, n)
      return end === null ? null : { from: Math.min(at, end), to: Math.max(at, end), insert: '' }
    }
    case 'transpose-chars':
      return counted ? dragChar(v, at, n) : transposeChars(v, at)
    case 'transpose-words':
      return counted ? dragWord(v, at, n) : transposeWords(v, at)
    case 'upcase-word':
    case 'downcase-word':
    case 'capitalize-word':
      return counted ? caseWords(v, at, cmd, n) : caseEdit(v, at, cmd)
    case 'upcase-region':
    case 'downcase-region':
      return caseRegion(v, from, to, at, cmd === 'upcase-region')
    case 'delete-horizontal-space':
      return deleteHorizontalSpace(v, at, counted)
    case 'just-one-space':
      return justOneSpace(v, at, n)
    case 'delete-indentation':
      return joinLines(v, from, to, counted)
    case 'delete-blank-lines':
      return deleteBlankLines(v, at)
    case 'transpose-lines':
      return transposeLines(v, at, n)
    case 'transpose-sexps':
    case 'transpose-sentences':
    case 'transpose-paragraphs':
      return transpose(v, at, cmd, n)
    // 选着的那段不换掉:断开的是光标那儿,光标也留在原处。
    case 'open-line':
      return n < 1 ? null : { from: at, to: at, insert: '\n'.repeat(n), caret: at }
    case 'unfill-paragraph':
      return unfill(v, from, to, at)
    default: {
      // 穷尽 switch:这一族里加了一条却忘了在这儿实现,TS 当场点名。
      const never: never = cmd
      return never
    }
  }
}

/**
 * 光标那个词往后(负 = 往前)越过 `n` 个词,⌥M x . 的 h / l 用。词不够给 null —— 不走 ⌥T 不带数字的那一份:
 * 那份在末尾会改成对调前面两个,按着「往右挪」的人看到的就是词往左跑了。
 */
export const swapWords = (v: string, at: number, n: number): EditPatch | null =>
  editPatch(v, at, at, 'transpose-words', at, n)

/** 在输入框里跑一条按行整理的(M-x 里那几条,见 emacs/line-ops.ts)。⌃U 的数字是复制几份。 */
export function runLineCommand(cmd: LineAction, el: Field, given: Given = null): void {
  const [from, to] = [el.selectionStart ?? 0, el.selectionEnd ?? 0]
  const { patch, say } = lineOp(el.value, from, to, cmd, activeEnd(el), toArg(given).n)
  if (!patch) return message(say)
  if (el.readOnly || el.disabled) return message(READ_ONLY)
  // 单行框会把换行压成空格:复制出来的那一行、排开的 JSON 全挤在一起。
  if (el instanceof HTMLInputElement && patch.insert.includes('\n')) return message(ONE_LINE)
  clearTextMark(el)
  replaceIn(el, patch.from, patch.to, patch.insert, patch.caret)
  if (say) message(say)
}

/** 一个动作 id 是不是这一族里的(收窄类型,给按键分发用)。 */
export function isEditCommand(id: string): id is EmacsEditAction {
  return (EMACS_EDIT_ACTIONS as readonly string[]).includes(id)
}
