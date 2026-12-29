// 杀死环在**渲染层**的这一半:活着的那个环、last-command、以及两套执行器。
//
// 纯逻辑在 `renderer/emacs/kill-ring.ts`(环怎么长、追加规则、剪贴板怎么接);这里只管
// 三件它管不了的事:**谁是当前的环**、**上一条命令是什么**、**文字从哪儿剪、粘到哪儿**。
//
// ── 为什么 last-command 住在这儿而不是环里 ──────────────────────────────────
// 两条规则都要它:
//   · 连续的 `⌃K` 追加到同一条(不是三条)
//   · `⌥Y`(yank-pop)**紧接着** yank / yank-pop 是轮换,否则是打开粘贴列表
// emacs 里这叫 `last-command`,是解释器的状态,不是数据结构的一部分。把它塞进 KillRing
// 会让那个纯函数开始记"上一次发生了什么" —— 也就不再是纯的、也就测不动了。
//
// ⚠️ 「紧接着」要两道都过:
//    ① 中间没跑过别的命令 —— 每条非 kill / 非 yank 的命令都调 noteOtherCommand。
//    ② **现场没变**(Spot)—— 打字、点鼠标、撤销、别人改了内容,这些都不经过我们的命令,
//       只有拿光标和内容比一比才知道。只靠 ① 的话,打几个字再 ⌃K 会接到上一条后面。
//
// ── 系统剪贴板:剪之前先收,而且排队 ────────────────────────────────────────
// 剪 / 复制会把系统剪贴板盖掉。里面要是别处复制来的,先收进环(`⌃Y ⌥Y` 找得回)。
// 但读剪贴板是一趟 IPC,按键不能等它 —— 所以环当场就改好,剪贴板那边「先读后写」放进一条
// 队里慢慢做(outbox)。⌃Y 会先等这条队走完,于是刚剪完就粘也不会粘到旧的。

import {
  adoptClipboard,
  emptyRing,
  kill,
  tuck,
  yankAt,
  yankText,
  type KillRing
} from './emacs/kill-ring'
import { CLIPBOARD_READ_MAX } from '../../shared/api/system'
import type { EmacsKillAction } from '../../shared/store'
import { message } from './echo'
import { sentenceEdge, zapTarget } from './emacs/edit-ops'
import { sexpsTo } from './emacs/sexp'
import type { CompletingRead } from './emacs/minibuffer'
import { toArg, type Given } from './emacs/prefix-arg'
import { codeStart, killLineSpan, lineStart } from './emacs/text-lines'
import {
  activeEnd,
  clearMark,
  clearTextMark,
  hasTextMark,
  pointOf,
  regionText,
  restOfLine,
  wordEdge,
  type PointScope
} from './point'
// ⚠️ `replaceIn`(连同它底下那段"写值必须走原型 setter"的 React value-tracker 警告)
//    2026-08-17 搬去了 text-edit.ts —— 那段话讲的是受控输入框怎么写值,和杀死环无关,
//    而这个文件和那个文件都要用。**别在这儿再抄一份**,理由写在那边的函数头上。
import { editPatch, replaceIn } from './text-edit'
import { fieldMarks, pushFieldMark } from './text-mark'
import { sayNoRoom } from './prefix-arg'

/** 活着的那个环。**全局唯一一份** —— 在编辑器里 ⌃K、回到输入框 ⌃Y 粘得出来,那才是 emacs。 */
let ring: KillRing = emptyRing()

/** 一处能剪能粘的地方此刻的样子:是哪一块,光标和内容什么样(怎么写成一串由各处自己定)。 */
export interface Spot {
  on: object
  look: string
}

/**
 * 上一条剪切 / 粘贴 / 补全(⌥/),和它**做完那一刻**的现场。`null` = 上一条是别的命令(或者刚启动)。
 * ⚠️ 复制(⌥W)不算剪:它之后的 ⌃K 要另起一条,所以也是 `null`。
 */
let last: { kind: 'kill' | 'yank' | 'expand'; spot?: Spot } | null = null

/** 上一条就是 `kind`,而且从那以后现场一点没变。 */
function rightAfter(kind: 'kill' | 'yank' | 'expand', spot?: Spot): boolean {
  if (last?.kind !== kind) return false
  return last.spot === spot || (!!spot && last.spot?.on === spot.on && last.spot.look === spot.look)
}

/** 剪完 / 粘完 / 补完、字也改完了 —— 记下现场,给下一记比。 */
export function landed(kind: 'kill' | 'yank' | 'expand', spot: Spot): void {
  last = { kind, spot }
}

/**
 * 这一串 `⌥Y` 已经连着翻过几条了(`⌃Y` 那一记不算)。
 *
 * 用途只有一个:输入框里**第三记 `⌥Y` 摆出整个环让人选**,前两记照旧盲翻。为什么不是第一记就摆
 * 列表 —— 盲翻是这颗键的**肌肉记忆**,而绝大多数 yank-pop 只翻一两下(刚剪的那几条就在
 * 环头附近)。第一记就弹一张要读的列表,等于把最常见那条路上加了一次阅读。
 * 反过来,翻到第三条还没找到就说明"我记不清它在哪儿了" —— 那时列表才是省事的。
 */
let popStreak = 0

/** 刚粘的那段在光标**后面**吗(`⌃U ⌃Y`)。接着的 ⌥Y 要据此去找该换掉的是哪一段。 */
let inFront = false

/** 别的命令跑过了 —— 断掉追加链。**每一条非 kill/yank 的 emacs 命令都要调它。** */
export function noteOtherCommand(): void {
  last = null
  popStreak = 0
}

/** 刚才那一条是粘贴、粘完也没动过吗 —— 只有这时 ⌥Y 才是换一条,否则它是打开粘贴列表。 */
export function canYankPop(spot?: Spot): boolean {
  return rightAfter('yank', spot)
}

/** 上一条是 ⌥/ 补全、补完也没动过吗 —— 只有这时再按才是换下一个。 */
export function stillExpanded(spot?: Spot): boolean {
  return rightAfter('expand', spot)
}

/** 这一串 ⌥Y 翻过几条了(见 popStreak)。 */
export function yankPopStreak(): number {
  return popStreak
}

/**
 * 粘贴列表怎么弹 —— **注进来**,不 import。
 *
 * ⚠️ 这里不能 `import { completingRead } from './minibuffer'`:那是个 React 模块,它这条
 * import 链上有一句**模块加载时**就读 `window.api.platform` 的代码(ui-shared 的 kbRef
 * 初值)。kill-ring 是底层模块(Monaco 那套 `editor/emacs-kill.ts` 也用它),把 React 和
 * 一个 window 依赖拖进来的第一个受害者是单测:静态 import 会被提到文件顶,于是任何引用
 * kill-ring 的测试都得先立一个假的 `window.api` 才能加载。
 * 照 isearch 的 `configureIsearch` 那个先例:留一个注入点,App 启动时调一次。
 *
 * **2026-09-21:连类型也不从那儿拿了。** 原来这儿写的是 `typeof completingRead`,靠一句
 * `import type` 指着 minibuffer.tsx —— 编译后那句会被抹掉,运行时没有这条边,但**源码里
 * 有**:`import-cycles.test.ts` 因此把它算成一条环,更要紧的是 IDE 的自动导入随时会把
 * 那句 `import type` 改成值 import,而那一刻上面这段话描述的事就会当场发生。现在类型
 * (`CompletingRead`)住在 `./emacs/minibuffer` 这个纯逻辑叶子里,这个错误变成不可能犯。
 * 形状漂了照样会被逮到:`completingRead` 真改了签名,`App.tsx` 那句 `configureKillRingUi
 * (completingRead)` 会先红。
 *
 * 没注过(秘书那扇独立窗口):第三记 ⌥Y 照旧盲翻,单独一记 ⌥Y 说一句「打不开」。
 */
let pickUi: CompletingRead | null = null

export function configureKillRingUi(fn: CompletingRead): void {
  pickUi = fn
}

/** ⌥M x l k 没得剪时说的 —— 输入框、编辑器、待办备注共用。 */
export const AT_INDENT = '光标就在行首缩进后面,没有可剪的'

/** 替人答好的那个字:放宏时用录下来的,不再问一遍。 */
let answer: string | null = null
export function answerChar(ch: string | null): void {
  answer = ch
}
export const answeredChar = (): string | null => answer

/** 正在放宏,答案是录下来的那个。 */
export const answeredAlready = (): boolean => answer !== null

/** 在底栏问一个字(⌥Z)。打进去就算答完,不用回车。取消了、问不了给 null。 */
export async function askChar(prompt: string): Promise<string | null> {
  if (answer !== null) return answer
  if (pickUi) return pickUi({ prompt, candidates: [], oneChar: true })
  message('这个窗口里问不了话')
  return null
}

/** 在底栏问一句(对齐哪个正则)。空着回车给空串;取消了、问不了给 null。放宏时同上。 */
export async function askText(prompt: string, hint: string, historyKey: string): Promise<string | null> {
  if (answer !== null) return answer
  if (pickUi) return pickUi({ prompt, hint, historyKey, allowEmpty: true, candidates: [] })
  message('这个窗口里问不了话')
  return null
}

/** 环里有几条 —— 单测与调试用。 */
export function ringSnapshot(): KillRing {
  return ring
}

/** 重置(单测用)。 */
export function resetKillRing(): void {
  ring = emptyRing()
  last = null
  popStreak = 0
  split = null
  inFront = false
  sent = null
  answer = null
  outbox = Promise.resolve()
}

// ─────────────────────────────────────────────────────────────────────────────
// 三个原语 —— 输入框那套和 **Monaco 那套**(editor/emacs-kill.ts)共用
// ─────────────────────────────────────────────────────────────────────────────
//
// 两处各写一份的话,「连按 ⌃K 追加」「粘之前同步剪贴板」这两条规则迟早在其中一边走丢,
// 而表现是"在编辑器里好使、在输入框里不好使"(或者反过来)—— 没有报错的那一种。

/** 我们自己最后一次写进系统剪贴板的那段 —— 剪贴板里不是它,就是有人在别处复制过。 */
let sent: string | null = null

/** 环头换过几条新的。剪贴板读回来时,靠它算出「当时剪的那条」现在排第几。 */
let pushes = 0

/** 还没写完的剪贴板。先读后写,一件接一件:乱了序,自己写出去的会被当成外来的。 */
let outbox: Promise<void> = Promise.resolve()

/**
 * 读不到(没权限、桥断了)就当剪贴板是空的 —— 不能因此连剪都剪不了。
 *
 * 自己写出去的那段太长时,读回来只剩开头一截:要认出来、换回完整的,不然它会被当成别处复制的
 * 收进环,⌃K ⌃Y 粘回来的就悄悄少了一截。
 */
async function readClipboard(): Promise<string> {
  try {
    const clip = await window.api.clipboard.readText()
    return clip.length === CLIPBOARD_READ_MAX && sent?.startsWith(clip) ? sent : clip
  } catch {
    return ''
  }
}

/** 把环头同步给系统剪贴板;写之前先把里面外来的那段收进环(见文件头)。 */
function syncOut(): void {
  const text = yankText(ring)
  const mine = pushes
  outbox = outbox
    .then(async () => {
      const was = await readClipboard()
      if (was !== sent) ring = tuck(ring, was, pushes - mine)
      // 同步写出去 —— 环和剪贴板是通着的(emacs 的 select-enable-clipboard)。
      // 单向的话,在 Selena 里 ⌃K 剪掉一段、切到别的应用 ⌘V,粘到的是上一次复制的东西。
      window.api.clipboard.writeText(text)
      sent = text
    })
    .catch(() => {}) // 写不出去只影响这一条;队伍断在这儿的话,后面的 ⌃Y 全都等不到
}

/**
 * 几个光标一起剪的最近一条:环里存的那条(各剪各的,按行拼起来),和原来各是哪一段。
 * 只看拼好的那条分不回去 —— 有人剪的就是一个换行。
 */
let split: { text: string; parts: readonly string[] } | null = null

/** `n` 个光标粘 `text`,各粘哪一段:一起剪的按剪的时候分,别处来的行数对得上就一人一行。分不成给 null。 */
export function shareOut(text: string, n: number): readonly string[] | null {
  if (n < 2) return null
  const parts = split?.text === text ? split.parts : text.replace(/\r?\n$/, '').split(/\r?\n/)
  return parts.length === n ? parts : null
}

/**
 * 剪一段进环,并同步给系统剪贴板。`spot` 是**剪之前**的现场:和上一次剪完时一样,就接着拼。
 * 字改完之后调用方还要 {@link landed} 一次,不然下一记永远接不上。
 *
 * 给一串 = 几个光标各剪了哪一段(从前往后排)。接着剪时各接各的。
 */
export function killText(cut: string | readonly string[], where: 'end' | 'start' = 'end', spot?: Spot): void {
  let parts = typeof cut === 'string' ? [cut] : cut
  if (parts.every((p) => !p)) return
  let append = rightAfter('kill', spot)
  if (parts.length > 1) {
    const was = append && split?.text === ring.entries[0] && split.parts.length === parts.length ? split.parts : null
    // 接着剪:环头换成重新拼过的那条
    if (was) {
      parts = parts.map((p, i) => (where === 'start' ? p + was[i] : was[i] + p))
      ring = { ...ring, entries: ring.entries.slice(1) }
      pushes--
    }
    append = false
    split = { text: parts.join('\n'), parts }
  }
  ring = kill(ring, parts.join('\n'), { append, where })
  if (!append) pushes++
  last = { kind: 'kill' }
  syncOut()
}

/**
 * 复制一段(⌥W)。紧跟在一次剪切后面时也是接着拼 —— emacs 就是这样:`M-d M-w` 粘出来是
 * 连着的一整段。反过来不成立,见 `last`。光标在这段开头的接到前面,同 ⌃W。
 */
export function copyText(text: string | readonly string[], spot?: Spot, where: 'end' | 'start' = 'end'): void {
  killText(text, where, spot)
  noteOtherCommand()
}

/**
 * `⌃⌥W`:当成刚剪过,下一次剪切、复制于是接到环头上。中间隔了别的命令、打了字就不算了,同连着剪一个规矩。
 */
export function appendNextKill(spot: Spot): void {
  landed('kill', spot)
  message('下一次剪切或复制会和上一条接成一条,往回剪的接在前面')
}

/** 剪到哪个字,从光标起第几个(负数往前找)。 */
export interface Zap {
  ch: string
  nth: number
}

/** ⌥Z 要的那个字后面没有。emacs 里这也算一条别的命令:后面再剪的另起一条。 */
export function noChar({ ch, nth }: Zap): void {
  noteOtherCommand()
  const nthText = Math.abs(nth) > 1 ? `第 ${Math.abs(nth)} 个` : ''
  message(`${nth < 0 ? '前面' : '后面'}没有${nthText}「${ch}」`)
}

/** 没东西可剪时说的那一句。 */
export function nothingToKill(back = false): void {
  message(back ? '前面没有内容了' : '后面没有内容了')
}

/** ⌃⎵ 之后光标没动就按 `⌃W`:选中的是空的一段。真 Emacs 这时一个字不剪,只把标记收起来。 */
export function nothingPicked(): void {
  message('标记就在光标这儿,没选中东西')
}

/**
 * `⌥W` 没选中:复制光标到行尾那段(`rest`),说一声复制了什么 —— 画面上什么都没变,
 * 不说的话不知道有没有按上。行尾只剩空白时不碰剪贴板:那会把里面有用的东西盖掉。
 */
export function copyRest(rest: string, spot?: Spot): void {
  if (!rest.trim()) {
    noteOtherCommand()
    message('这一行后面没有内容,没有复制')
    return
  }
  copyText(rest, spot)
  message(`已复制到行尾:${oneLine(rest, 40)}`)
}

/**
 * **粘之前先把系统剪贴板接进来**(见 renderer/emacs/kill-ring.ts 的 adoptClipboard)。
 *
 * ⚠️ 别删。没有它,⌃Y 只看得见 Selena 自己环里的东西 ——「在别处复制、回来 ⌃Y 粘不出来」
 * 是个没有报错的坏法。
 */
async function adoptNow(): Promise<void> {
  await outbox
  const clip = await readClipboard()
  const next = adoptClipboard(ring, clip)
  if (next !== ring) pushes++
  ring = next
  if (clip) sent = clip
}

/**
 * 取"这一次 ⌃Y 该粘什么"。
 *
 * 异步:读剪贴板要走一趟 IPC。粘贴慢一帧可以接受(移动键不行,那是另一回事)。
 * 顺带把 last-command 记成 'yank',这样紧接着的 ⌥Y(yank-pop)才是轮换;粘完之后调用方要
 * {@link landed} 一次。
 *
 * `⌃U n ⌃Y` 是第 n 条(从环里此刻指着的那条数起,它算第 1 条),指针就停在那儿 —— 再 ⌃Y
 * 还是它。⚠️ 这一趟不写剪贴板:写了的话,下一次 ⌃Y 会把它当成从别处复制来的又压一遍环。
 */
export async function readForYank(given: Given = null): Promise<string> {
  const arg = toArg(given)
  await adoptNow()
  if (arg.given && !arg.bare) turnRing(arg.n - 1)
  inFront = arg.bare
  const text = yankText(ring)
  if (text) {
    last = { kind: 'yank' }
    // 新的一次 ⌃Y ⇒ 这是一串新的 yank-pop 的开头。不归零的话上一串翻剩下的计数会漏过来,
    // 表现是"刚粘完第一下 ⌥Y 就弹出了列表"。
    popStreak = 0
  } else message('粘贴环是空的')
  return text
}

/** 粘贴要先读一趟剪贴板,字是之后才落的。放宏要等它落完再走下一步。 */
let yanking: Promise<unknown> = Promise.resolve()
export function yankPending(p: Promise<unknown>): void {
  yanking = p
}
export const yankSettled = (): Promise<unknown> => yanking

/** 环里的指针挪 `by` 条(可以往回),到头绕过去。 */
function turnRing(by: number): void {
  const size = ring.entries.length
  if (size) ring = yankAt(ring, (((ring.at + by) % size) + size) % size)
}

/** 刚粘的那段在光标后面吗(见 inFront)。 */
export function yankedInFront(): boolean {
  return inFront
}

/** 环头此刻是什么(不读剪贴板、不改状态)。 */
export function yankHead(): string {
  return yankText(ring)
}

/**
 * `M-y`(⌥Y)紧跟在 `⌃Y` 后面 —— 往回翻 `by` 条(`⌃U -1 ⌥Y` 是翻回来)。返回**翻之前**那条
 * (调用方要拿它的长度把刚粘进去的那段换掉);没跟在后面时给 `null`(= 该打开列表,见
 * {@link pickForYank})。
 *
 * ⚠️ **不写系统剪贴板**。写了的话,翻到的那条会被下一次 ⌃Y 当成别处复制来的,又压进环里一份。
 */
export function rotateYank(spot?: Spot, by = 1): string | null {
  return rightAfter('yank', spot) ? rotate(by) : null
}

/** 往回翻,给回翻之前那条。 */
function rotate(by = 1): string {
  const prev = yankText(ring)
  turnRing(by)
  popStreak++
  return prev
}

/**
 * `⌥Y` 没跟在 `⌃Y` 后面:摆出整个环,挑一条来粘(emacs 28 起就是这样)。给回选中的那段;
 * 取消、环空、弹不出来都是 `null`,后两种会说一声。
 */
export async function pickForYank(): Promise<string | null> {
  noteOtherCommand()
  await adoptNow()
  if (!ring.entries.length) message('粘贴环是空的')
  else if (!pickUi) message('这个窗口里打不开粘贴列表')
  else return chooseFromRing(`粘贴环 ${ring.entries.length} 条 · 选中的插到光标处`)
  return null
}

/** 把压成一行、截到 `max` 个字的样子。换行压成 `⏎`(而不是丢掉):几行和一行得看得出区别。 */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\n/g, ' ⏎ ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/**
 * 环里那几条摆成一行一条的样子。
 *
 * ⚠️ **序号前缀不是装饰**:候选是按字符串匹配回索引的(completingRead 给回来的就是那个串),
 * 同一段文字剪两次、或者两条压扁截断之后长得一样时,没有序号就分不出选的是哪一条。
 */
export function ringLabels(entries: readonly string[]): string[] {
  return entries.map((t, i) => `${i + 1}. ${oneLine(t, 64)}`)
}

/**
 * 走**现成的** `completingRead` —— 匹配高亮、历史环、Esc 取消全是白得的,而另起一个
 * "环浏览器"就是第二份候选列表。选中之后指针停在那条上:再 ⌃Y 粘的还是它。
 * `takeTop`:这儿只能从环里挑,弹出来直接回车就该粘高亮的那条,不是回一句「要从列表里选一条」。
 */
async function chooseFromRing(hint: string): Promise<string | null> {
  const { entries } = ring
  const labels = ringLabels(entries)
  const picked = await pickUi?.({ prompt: '粘环里的哪一条', candidates: labels, requireMatch: true, takeTop: true, hint })
  const text = picked ? entries[labels.indexOf(picked)] : undefined
  if (text === undefined) return null
  ring = yankAt(ring, ring.entries.indexOf(text))
  return text
}

// ─────────────────────────────────────────────────────────────────────────────
// 输入框(textarea / input)
// ─────────────────────────────────────────────────────────────────────────────

type Field = HTMLTextAreaElement | HTMLInputElement

/** 列表借走了焦点,而有的框失焦就收起(md 改块、改名):选中的那条粘不进去了。 */
const GONE = '输入框已经收起来了,没粘进去 · 选中的这条按 ⌃Y 就能粘'

function spotOf(el: Field): Spot {
  return { on: el, look: `${el.selectionStart},${el.selectionEnd}\n${el.value}` }
}

/**
 * 第三记 `⌥Y`:把整个环摆出来选一条(emacs 的 `browse-kill-ring` / consult 的
 * `consult-yank-pop`),换掉刚粘进去的那段。
 *
 * 取消(Esc)= **什么都不动**:刚粘进去的那段留在原地。这条很重要 —— 人打开列表看了一眼
 * 发现"算了还是刚才那条",此时把文字改掉是最坏的结果。
 *
 * 输入框和备注编辑器(editor/mdx-emacs-kill.ts)共用:`focus` 把焦点还给正文,`swap` 把刚粘的
 * 那段 `prev` 换成现在的环头。
 */
export async function pickFromRing(focus: () => void, swap: (prev: string) => void): Promise<void> {
  // 只有一条(或空)时没什么可选的,退回盲翻 —— 弹一张只有一行的列表是纯噪音。
  // 没注过 UI 时同理(见 configureKillRingUi:降级成盲翻,不是什么都不做)。
  if (!pickUi || ring.entries.length <= 1) return swap(rotate())
  const prev = yankText(ring)
  const text = await chooseFromRing(`环里 ${ring.entries.length} 条 · 前两记 ⌥Y 是盲翻,这是第三记`)
  // ⚠️ 焦点被底栏借走了,得先还回来 —— 不还的话 setSelectionRange 落在一个没焦点的框上,
  //    人接着打字会发现光标"跳回了原来的位置"。
  focus()
  if (text !== null) swap(prev)
}

/**
 * `⌃Y` 的另一半(2026-08-16 用户要的):剪贴板里是**一张图**时,把这一记 ⌃Y 当成一次 ⌘V。
 *
 * 返回**有没有人真的接住了这张图**,不是"剪贴板里有没有图"——两者差很远,见下面第三段。
 *
 * ── 为什么是派发一个 paste 事件,而不是把图直接塞进 state ──────────────────────
 * 图片落地这件事在渲染层已经有三份实现(主对话输入区 App.tsx 的 `addImageFiles`、
 * 秘书输入框 settings.tsx、插件卡片的拖放块 integ-blocks.tsx),每一份都挂在自己的
 * `onPaste` 上、每一份的落点都是**它自己的 React state**。kill-ring 是个没有 React
 * 上下文的模块,要"直接塞"就得把这三份 state 全拉进来 —— 那是三条新耦合,而且以后
 * 每多一个能粘图的输入框就得回来改这里一次。
 * 派发一次 `paste` 事件则是零耦合:谁挂了 onPaste 谁就接得住,三处一次全覆盖。
 *
 * ── 返回值为什么要看 dispatchEvent ────────────────────────────────────────────
 * `dispatchEvent` 返回的是 `!defaultPrevented`。三处 onPaste 接住图之后第一件事都是
 * `e.preventDefault()`(React 的 SyntheticEvent 会把它传导到原生事件上),所以:
 *   · 有人接住 ⇒ defaultPrevented ⇒ 这里返回 true ⇒ 这一记 ⌃Y 到此为止
 *   · 没人接(比如一个只收文字的普通 input)⇒ 返回 false ⇒ **回落去粘文本**
 * 少了这个判据、无条件返回 true 的话,在不收图的输入框里按 ⌃Y 会**什么都不发生** ——
 * 又是个没有报错的坏法。`cancelable: true` 是这条判据成立的前提,别删。
 *
 * ── 为什么手搓 clipboardData 而不用原生 DataTransfer/ClipboardEvent ───────────
 * jsdom 里没有 `DataTransfer`,原生 `ClipboardEvent` 也造不出带数据的实例 —— 用它们
 * 就意味着这条路**在单测里根本跑不到**,只能靠手测。手搓一个最小对象两边都跑得动,
 * 于是"测的就是线上跑的那条"。三处消费方要的都只是 `clipboardData.files`
 * (App.tsx / settings.tsx 是 `Array.from(...files)`,integ-blocks 是 `[...files]`),
 * `types`/`getData` 只是把形状补齐,免得将来有人顺手读一下就拿到 undefined。
 */
async function yankImageInto(el: Field): Promise<boolean> {
  try {
    // `?.()` 不是多余的:单测里的 window.api 桩可能只有 readText(这个方法是后加的)。
    const img = await window.api.clipboard.readImage?.()
    if (!img) return false
    const bin = atob(img.dataBase64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], 'clipboard.png', { type: img.mediaType })
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', {
      value: { files: [file], items: [], types: ['Files'], getData: () => '' }
    })
    return !el.dispatchEvent(ev)
  } catch {
    // 读不出来/造不出来就当"剪贴板里没图",让调用方去走文本那条路。
    // 这里抛出去的话,一记 ⌃Y 会连**文本**都粘不了 —— 退化得比原来还糟。
    return false
  }
}

/** 选中区间(有 mark 时是 mark ↔ 光标,否则就是浏览器自己的选区)。 */
function selectionOf(el: Field): { from: number; to: number } {
  return { from: el.selectionStart ?? 0, to: el.selectionEnd ?? 0 }
}

/** 剪掉一段。`where` = 接着上一次剪的时候拼在哪一头。 */
function cutField(el: Field, from: number, to: number, where: 'end' | 'start'): void {
  killText(el.value.slice(from, to), where, spotOf(el))
  // 字要改了,选择状态到此为止(emacs 也是)。先撤再改:撤销会照改之前的样子还原,选区别跟着回来。
  clearTextMark(el)
  replaceIn(el, from, to, '')
  landed('kill', spotOf(el))
}

/**
 * 在输入框里执行一条杀死环命令。
 *
 * 异步是因为 `yank` 要先读一次系统剪贴板。调用方拿到的 Promise 只用来 await,
 * **preventDefault 必须在同步阶段做** —— 所以这个函数只负责干活,拦不拦由调用方按
 * `handlesKill(cmd)` 提前判。
 *
 * 剪和粘都从**光标那一头**算起(`at`),不是选区的开头:反着选的时候光标在前面。
 *
 * `given` = ⌃U 的那一份。剪几个词、几句是**一条**进环,不是几条。
 * `zap` 只有 `zap-to-char` 用:问来的那个字,和要第几个。
 */
export async function runKillCommand(
  cmd: EmacsKillAction,
  el: Field,
  given: Given = null,
  zap?: Zap
): Promise<void> {
  const arg = toArg(given)
  const v = el.value
  const { from, to } = selectionOf(el)
  const at = activeEnd(el)
  const spot = spotOf(el)
  /** 剪光标到 `edge` 那段。`back` = 冲着前面去的。 */
  const cut = (edge: number, back = edge < at): void => {
    if (edge !== at) cutField(el, Math.min(at, edge), Math.max(at, edge), back ? 'start' : 'end')
    else if (arg.given) sayNoRoom(arg)
    else nothingToKill(back)
  }
  /** 走 `n` 步(负数往回),走过的那段一次剪掉,**一条**进环。 */
  const cutSteps = (step: (v: string, at: number, dir: 'forward' | 'backward') => number, n: number): void => {
    let edge = at
    for (let i = Math.abs(n); i > 0; i--) edge = step(v, edge, n < 0 ? 'backward' : 'forward')
    cut(edge, n < 0)
  }
  switch (cmd) {
    // `C-k` —— 剪到行尾。**后面只剩空白时连换行一起剪**(emacs 的行为:连按会把
    // 一行一行连着吃掉)。少了这一支,在空行上按 ⌃K 什么都不会发生,人会连按好几次。
    case 'kill-line': {
      const span = killLineSpan(v, at, arg)
      return cut(span.from < at ? span.from : span.to)
    }
    // `C-w`。没选中 = 往回剪一个词(用户那份 Emacs 配置),和 ⌥⌫ 完全一样。
    case 'kill-region':
      if (from === to && fieldMarks(el).active) {
        clearTextMark(el)
        return nothingPicked()
      }
      return from === to ? cutSteps(wordEdge, -arg.n) : cutField(el, from, to, at === from ? 'start' : 'end')
    // `M-w`。没选中 = 复制到行尾。
    case 'kill-ring-save': {
      if (from === to) {
        // 焦点恰好在密码框里、从 M-x 点进来的:这儿会把内容原样写到底栏上。
        if (el.type === 'password') return message('密码框里不复制')
        copyRest(v.slice(at).split('\n', 1)[0], spot)
      } else copyText(v.slice(from, to), spot, at === from ? 'start' : 'end')
      // ⚠️ 复制**不动内容也不动光标**(反着选的停在开头),但要把选中态撤掉 —— emacs 的 M-w
      //    之后 mark 就不再活跃了。留着的话下一次移动会继续扩选区,而人以为自己已经"拿走了"。
      clearTextMark(el)
      el.setSelectionRange(at, at)
      return
    }
    case 'yank': {
      await outbox // 刚剪的那段还没写进剪贴板的话,探到的会是它要盖掉的那张旧图
      // ⚠️ **先探图,再探文,顺序不能倒。** 倒过来的话,只要环里还留着上一条文字,
      //    `readForYank()` 就会把那条旧的粘出来 —— 而人刚刚才 ⇧⌘4 截了张图。
      //    这和 `adoptClipboard` 是同一个哲学:剪贴板此刻是什么,优先于环里存着什么。
      //    (主进程那边"有文本就不认图",所以这两条不会互相抢:见 system-ipc.ts。)
      if (await yankImageInto(el)) {
        // 粘进去的是图、不是文字 ⇒ 断掉 yank 链。留着的话紧接着一记 ⌥Y(yank-pop)
        // 会拿环头去换**上一次粘的那段文字**,而屏幕上刚发生的事是"多了一张图"。
        noteOtherCommand()
        return
      }
      const text = await readForYank(arg)
      if (!text) return
      // 粘完两头都有着落:光标在一头,标记在另一头 —— `⌃X ⌃X` 就选中刚粘的这段。
      if (!arg.bare) pushFieldMark(el, from)
      replaceIn(el, from, to, text, arg.bare ? from : undefined)
      if (arg.bare) pushFieldMark(el, from + text.length)
      landed('yank', spotOf(el))
      return
    }
    // `M-y` —— 紧接着 yank / yank-pop 是轮换,否则打开粘贴列表。
    case 'yank-pop': {
      if (!canYankPop(spot)) {
        const text = await pickForYank()
        el.focus() // 焦点被底栏借走了
        if (text === null) return
        if (!el.isConnected) return message(GONE)
        const sel = selectionOf(el)
        pushFieldMark(el, sel.from)
        replaceIn(el, sel.from, sel.to, text)
        return
      }
      // 把刚粘进去的那段换成新的那条。光标原来在它哪头,换完还在哪头。
      const swap = (prev: string): void => {
        if (!el.isConnected) return message(GONE)
        if (inFront) replaceIn(el, at, at + prev.length, yankHead(), at)
        else replaceIn(el, Math.max(0, at - prev.length), at, yankHead())
        landed('yank', spotOf(el))
      }
      // ★ 前两记盲翻,第三记开始摆出整个环来选(见 popStreak 上面那段:老路子必须留着)。
      if (popStreak >= 2 && !arg.given) await pickFromRing(() => el.focus(), swap)
      else swap(rotate(arg.n))
      return
    }
    // ⚠️ 这两条的"一个词"走 emacs/word.ts 的 `wordEdge` —— 和 ⌥F/⌥B 走的是**同一个函数**。
    //    另抄一份循环的话,走散之后的表现是「⌥F 走到这儿、⌥D 却剪掉更多一点」,而那是
    //    翻一个文件看不出来的。
    case 'kill-word':
      return cutSteps(wordEdge, arg.n)
    // `M-DEL` —— 剪掉前面一个词。
    //
    // ⚠️ macOS 的 ⌥⌫ 本来就删前一个词,所以这条看着像重复登记。它多出来的东西只有一样,
    //    但那一样正是这一族的全部意义:**删掉的那段进粘贴环**,⌃Y 粘得回来。原生那条不进。
    case 'backward-kill-word':
      return cutSteps(wordEdge, -arg.n)
    case 'kill-sentence':
      return cutSteps(sentenceEdge, arg.n)
    case 'kill-back-to-indentation': {
      const to = codeStart(v, lineStart(v, at, 0))
      // 往回剪的,可是接着上一记剪的时候拼在后面:Emacs 那条就是这样写的。
      return to === at ? message(AT_INDENT) : cut(to, false)
    }
    case 'kill-sexp': {
      const { to, say } = sexpsTo(v, at, 'forward-sexp', arg.n)
      return say ? message(say) : cut(to, arg.n < 0)
    }
    case 'zap-to-char': {
      if (!zap) return
      const edge = zapTarget(v, at, zap.ch, zap.nth)
      return edge < 0 ? noChar(zap) : cut(edge)
    }
    // 什么都不剪,选着的也还选着 —— 接着按 ⌃W 剪的就是它。
    case 'append-next-kill':
      return appendNextKill(spot)
    default: {
      const never: never = cmd
      return never
    }
  }
}

/** `⌃U n ⌃D`:删 n 个字(负数往前)。和不带参数的不一样,它**进环**(emacs 也这样)。 */
export function killChars(el: Field, given: Given): void {
  const at = activeEnd(el)
  const cut = editPatch(el.value, at, at, 'delete-char', at, given)
  if (cut) return cutField(el, cut.from, cut.to, cut.from < at ? 'start' : 'end')
  noteOtherCommand()
  sayNoRoom(toArg(given))
}

// ─────────────────────────────────────────────────────────────────────────────
// 只读正文(对话记录)
// ─────────────────────────────────────────────────────────────────────────────

/** 这段是往回选的吗:光标在它的开头。 */
function backward(sel: Selection): boolean {
  const { startContainer, startOffset } = sel.getRangeAt(0)
  return sel.focusNode === startContainer && sel.focusOffset === startOffset
}

/**
 * 在只读正文里执行。**只有「复制」和「下一次接上」**能走到这儿 —— 其余几条都会改内容,
 * 而它们在对话记录里压根没登记(见 shared/commands.ts 的 KILL_LAYERS)。
 *
 * 选中的那段有两种来历:⌃⎵ 之后走出来的,和鼠标拖出来的,都算。都没有就复制到行尾。
 */
export function runKillCommandReadonly(cmd: EmacsKillAction, scope: PointScope): boolean {
  if (cmd !== 'kill-ring-save' && cmd !== 'append-next-kill') return false
  const marked = regionText(scope)
  const sel = window.getSelection()
  const dragged = !marked && sel && scope.contains(sel.anchorNode) ? sel.toString() : ''
  // 正文自己会长(正说着话),所以现场只认光标在哪一处、选中的是哪一段。
  const at = pointOf(scope)
  const spot: Spot = { on: scope, look: `${at?.row}:${at?.offset}\n${marked || dragged}` }
  if (cmd === 'append-next-kill') {
    appendNextKill(spot)
    return true
  }
  if (marked || dragged) copyText(marked || dragged, spot, sel && backward(sel) ? 'start' : 'end')
  else if (at) copyRest(restOfLine(scope), spot)
  else message('还没选中东西')
  // 同 textarea 那边:复制之后选中态就该撤掉(emacs 的 M-w)。
  clearMark(scope)
  if (dragged) sel?.collapse(sel.focusNode, sel.focusOffset)
  return true
}

/**
 * 这条命令在输入框里由我们接管吗 —— 调用方用它决定同步阶段要不要 preventDefault。
 * 改不了的框里只剩复制(和它前面那记「接上」)还有意义,别的原样放行。
 */
export function handlesKill(el: Field, cmd: EmacsKillAction): boolean {
  return cmd === 'kill-ring-save' || cmd === 'append-next-kill' || !(el.readOnly || el.disabled)
}

/** 输入框里有没有活跃的选中态 —— 只是把 point.ts 那个转出来,免得调用方再引一个模块。 */
export { hasTextMark }
