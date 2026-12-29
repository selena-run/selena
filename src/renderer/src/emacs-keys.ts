// 「这一记按键是 emacs 那一族里的哪一条」—— 渲染层这一侧的裁决。
//
// ── 为什么渲染层要自己判一次 ────────────────────────────────────────────────
// 这一族走 **renderer-local** 投递(shared/commands.ts 的 CommandDeliver):主进程认得它们
// (所以 `⌥M h` 描述得出来、设置→快捷键 改得动、which-key 列得出来),但**不投递** ——
// 一记移动一趟 IPC 等于键盘发涩,而且主进程手里根本没有"选区"这个东西。
// 于是 `routeShortcut` 原样放行,这一记落到渲染层,由这里认出它是谁。
//
// ── 两处判断为什么不会走散 ──────────────────────────────────────────────────
// 主进程用 `resolveKey(sig, layers, bindings)`,这里用同一个 `eventSignature` + 同一份
// `kbRef`(设置页改绑之后两边同时变)+ 同一张 `layersOf`。三样都是共用的,没有第二份记账。
// **唯一的差别**是这里知道自己在哪一层(调用方就长在那块面板上),不用等层栈上报。
//
// ⚠️ 别在这里加"如果没绑就用默认键"之类的兜底:用户把某条解绑了,那就是他要它不响应。
//    兜底会让「解绑」这个功能变成假的,而那是个没有任何提示的失效。

import { layersOf } from '../../shared/commands'
import { digitArgOf } from '../../shared/digit-arg'
import { directCandidates, pickByLayer } from '../../shared/key-aliases'
import type { MacroNote } from '../../shared/api/shortcuts'
import type { ConcreteLayerId } from '../../shared/layers'
import {
  EMACS_EDIT_ACTIONS,
  EMACS_KILL_ACTIONS,
  EMACS_POINT_ACTIONS,
  EMACS_UNDO_ACTIONS,
  ISEARCH_ACTIONS,
  LINE_ACTIONS,
  TEXT_ACTIONS,
  canonicalPointAction,
  isIsearchAction,
  isEmacsEditAction,
  isEmacsKillAction,
  isEmacsPointAction,
  isEmacsUndoAction,
  isLineAction,
  isTextAction,
  type EmacsEditAction,
  type EmacsKillAction,
  type EmacsPointAction,
  type EmacsUndoAction,
  type IsearchAction,
  type KeybindAction,
  type LineAction,
  type TextAction
} from '../../shared/store'
import type { Rule } from './emacs/align'
import { isArgDigit, toArg, type Arg, type Given } from './emacs/prefix-arg'
import { parkedForDeadKey } from './alt-glyph-guard'
import { isRigid } from './emacs/text-ops'
import { streakOf } from './command-chain'
import { expandInField } from './dabbrev'
import { message } from './echo'
import { pageScreenDir } from './emacs-scroll'
import {
  answeredAlready,
  askChar,
  askText,
  handlesKill,
  killChars,
  noteOtherCommand,
  runKillCommand,
  runKillCommandReadonly,
  yankPending,
  type Zap
} from './kill-ring'
import { composingKey, withTextInput } from './leader-ime'
import { commandFocus, localRunnerAt, type LocalResult } from './local-command'
import { activeEnd, clearTextMark, revealField, runPointCommand, runTextPointCommand, stepInField, type PointScope } from './point'
import { quoteNext, type QuoteIn } from './quoted-insert'
import { READ_ONLY, replaceIn, runEditCommand, runLineCommand, writeValue } from './text-edit'
import { whileUndoing } from './text-mark'
import { runTextInField } from './text-ops-field'
import { endRigid, ruleFrom } from './text-ops-run'
import { computeRedo, computeUndo, undoBoundary } from './undo-ring'
import {
  argPending,
  pushDigit,
  pushDigitKey,
  pushMinus,
  pushMinusKey,
  pushUniversal,
  sayNoRoom,
  sayNoText,
  takeArg,
  takeFullArg
} from './prefix-arg'
import { eventSignature, kbRef } from './ui-shared'

/** 这一族里的一条(光标 / 杀死环 / 行内编辑 / 撤销重做 / 按行整理 / ⌥M x 那一组)。调用方按 `isEmacsKillAction` 等谓词分派。 */
export type EmacsAction = EmacsPointAction | EmacsKillAction | EmacsEditAction | EmacsUndoAction | LineAction | TextAction

/**
 * 这一记按键在 `layer` 这一层里是 emacs 那两族的哪一条?不是就给 null。
 *
 * `layer` 由调用方声明,不猜 —— 同一个函数被对话记录、输入框、草稿纸三处调用,
 * 而"我是哪一层"是**调用处的事实**,不是能从事件里推出来的东西
 * (同 list-nav.ts 里「轴由调用方按组声明」的理由)。
 *
 * ⚠️ **三族一起查、一次遍历**:分成三个函数的话调用处要写三遍"先问 A 再问 B 再问 C",
 * 而其中一处漏掉最后一问的表现是"⌃K 在某个输入框里不好使" —— 没有报错的那种。
 */
export function emacsCommandFor(e: KeyboardEvent, layer: ConcreteLayerId): EmacsAction | null {
  // 组字中的键归输入法:鼠须管在候选里走一步就是 ⌃N / ⌃F,⌃K 也不该剪到半截拼音。
  if (composingKey(e)) return null
  const sig = eventSignature(e)
  if (!sig) return null
  const kb = kbRef.current
  for (const a of [
    ...EMACS_POINT_ACTIONS,
    ...EMACS_KILL_ACTIONS,
    ...EMACS_EDIT_ACTIONS,
    ...EMACS_UNDO_ACTIONS,
    ...LINE_ACTIONS,
    ...TEXT_ACTIONS
  ] as EmacsAction[]) {
    // 空串 = 用户解绑了(或者非 mac 上默认就没绑)。空签名永远不该匹配 ——
    // 不挡的话一记连修饰键都没有的按键会 match 上一整片解绑的动作。
    if (!kb[a] || kb[a] !== sig) continue
    // 别名(⌃@ → set-mark)在这儿就解掉:下游的 switch、宏记账看到的都是本尊。
    // 层按别名自己查 —— 它和本尊同族同层,查谁都一样,但查自己才不依赖那个巧合。
    return layersOf(a).includes(layer) ? (canonicalPointAction(a) as EmacsAction) : null
  }
  // 附加键(⌃⇧- 也是撤销)。主键已经认下这一记的话候选恒为空,所以放在最后不会抢谁。
  const extra = pickByLayer(directCandidates(sig, kb), [layer])?.action
  if (!extra || !isEmacsAction(extra)) return null
  return canonicalPointAction(extra) as EmacsAction
}

const isEmacsAction = (a: string): a is EmacsAction =>
  isEmacsPointAction(a) || isEmacsKillAction(a) || isEmacsEditAction(a) || isEmacsUndoAction(a) || isLineAction(a) || isTextAction(a)

/**
 * 这一记是不是 `set-mark` 的**任意一个键**(⌃⎵ 或它的别名 ⌃@)。
 *
 * 给那几块**自己写死了 ⌃⎵** 的地方用(magit 的放 mark、helm 的标记候选)—— 它们不走
 * emacsCommandFor(层不归 text),但「⌃@ 等于 ⌃⎵」在 emacs 里是处处成立的,不能只在正文里成立。
 * ⚠️ 只认别名那一记**当前绑的签名**:用户把 `set-mark-alt` 解绑了,这里就不响应。
 */
export function isSetMarkAltKey(e: KeyboardEvent): boolean {
  const alt = kbRef.current['set-mark-alt']
  return !!alt && eventSignature(e) === alt
}

/**
 * 这一记按键是 isearch 那几条之一吗?不是就给 null。
 *
 * ⚠️ **单独一个函数,不并进 `emacsCommandFor`**:那两族的返回值都是"就地跑一下就完"的
 * 命令,而 isearch 按下去是**进入一个临时态**(它接下来会吃掉所有按键)。混在一个返回
 * 类型里的话,调用处会顺手把它交给 `runEmacsInText` —— 那里的 switch 是穷尽的,加进去
 * 就得在 point.ts 里给它编一个"移动"语义,而它根本不是移动。
 */
export function isearchCommandFor(e: KeyboardEvent, layer: ConcreteLayerId): IsearchAction | null {
  if (composingKey(e)) return null // 组字中的键归输入法,同 emacsCommandFor
  const sig = eventSignature(e)
  if (!sig) return null
  const kb = kbRef.current
  for (const a of ISEARCH_ACTIONS) {
    if (!kb[a] || kb[a] !== sig) continue
    return layersOf(a).includes(layer) ? a : null
  }
  const extra = pickByLayer(directCandidates(sig, kb), [layer])?.action
  return extra && isIsearchAction(extra) ? extra : null
}

/**
 * 这一记是**自带 ⌃ 的参数**吗(emacs 的 `C-5` / `C--`),在 `layer` 这一层按得动吗。数字给那个数,
 * 负号给 `'-'`,都不是给 null。和 ⌃U 攒的是同一份,只是由它开头也行。
 *
 * 组字中的归输入法(229 = 输入法正拿着的那一记,同 consumeArgKey)。
 */
export function argKeyOf(e: KeyboardEvent, layer: ConcreteLayerId): number | '-' | null {
  if (composingKey(e) || e.keyCode === 229) return null
  const sig = eventSignature(e)
  if (!sig) return null
  const kb = kbRef.current
  if (sig === kb['negative-argument']) return layersOf('negative-argument').includes(layer) ? '-' : null
  const d = digitArgOf(sig, e.code, kb)
  return d !== null && layersOf('digit-argument').includes(layer) ? d : null
}

function pushArgKey(e: KeyboardEvent, layer: ConcreteLayerId): boolean {
  const arg = argKeyOf(e, layer)
  if (arg === null) return false
  if (arg === '-') pushMinusKey()
  else pushDigitKey(arg)
  return true
}

/**
 * **前缀参数正在等吗** —— 在等,而且这一记是参数的一位(或者该把它插 N 遍),就吃掉并返回 true。
 *
 * ⚠️ 每一个接 emacs 键的地方都要**先问它**,而且要在 `emacsCommandFor` 之前:
 * `⌃U 5` 里那个 `5` 不是任何一条命令,它是参数的一位。不先问的话那一记会被
 * 原样打进输入框 —— 表现是"按 ⌃U 之后打数字会漏字"。
 *
 * ⚠️ 只吃**裸数字**(isArgDigit 里判的)和 `⌃5` 那种(argKeyOf)。`⌘3` 是切标签,吃掉它的话
 * 「⌃U 之后想切个对话」会变成什么都没发生。
 *
 * `layer` 给底栏和搜索面板用:不说的话按「输入框 / 不是输入框」猜,那两处会猜成输入框。
 */
export function consumeArgDigit(e: KeyboardEvent, layer?: ConcreteLayerId): boolean {
  const field = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement
  return consumeArgKey(e, layer ?? (field ? 'composer' : 'chat'), (text) => insertIntoField(e.target, text))
}

/**
 * 上面那条的底子,「插进去」由调用方给 —— 输入框写 value,代码编辑器走 Monaco 的编辑事务。
 *
 * 四种去向:数字和打头的负号(带不带 ⌃ 都是)→ 参数的一位;在 `layer` 这一层绑着命令的(和翻屏)→ 不碰,
 * 留给那条命令去取参数;
 * 可打印的字 → 插 N 遍(emacs 的 `C-u 8 *`);别的一律**取走参数、放行这一记**。最后这条漏了
 * 的话,等待态会一直挂着,后面打的数字全被吃掉。⚠️ 层非问不可:⌃K 在对话记录里没有人接,
 * 当它「有命令」就没人来取这个参数了。
 *
 * `insert` 返回 false = 这儿插不了(只读),那一记原样放行。
 */
export function consumeArgKey(e: KeyboardEvent, layer: ConcreteLayerId, insert: (text: string) => boolean): boolean {
  if (pushArgKey(e, layer)) return true
  if (!argPending()) return false
  // 输入法开头的那一记(229)归它,拿来重复会插进半截拼音。
  const ime = e.isComposing || e.keyCode === 229
  const digit = ime ? null : isArgDigit(e)
  // 参数已经收口了(`⌃U 6 ⌃U 1`):这个数字是要插的字,接着往下走。
  if (digit !== null && pushDigit(digit)) return true
  // 单按修饰键 / 有命令要用这个参数。
  if (!eventSignature(e) || emacsCommandFor(e, layer) || pageScreenDir(e)) return false
  const types = !ime && [...e.key].length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey
  if (types && e.key === '-' && pushMinus()) return true
  const n = takeArg()
  if (!types) return false
  if (n > 0) return insert(e.key.repeat(n))
  sayNoText(n)
  return true
}

/**
 * 同一件事在**没有字可打的地方**(对话记录、文件树、待办、改动列表……):⌃U、⌃5 开始等,数字和负号接上去。
 * 别的键一律不碰 —— `⌃U 3 n` 里的 `n` 是那块面板的单键,由它自己取参数。
 */
export function consumeListArg(e: KeyboardEvent, layer: ConcreteLayerId): boolean {
  if (pushArgKey(e, layer)) return true
  const digit = isArgDigit(e)
  const minus = e.key === '-' && !e.ctrlKey && !e.metaKey && !e.altKey
  if ((digit !== null && pushDigit(digit)) || (minus && pushMinus())) return true
  if (emacsCommandFor(e, layer) !== 'universal-argument') return false
  pushUniversal()
  return true
}

function insertIntoField(el: EventTarget | null, text: string): boolean {
  if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLInputElement)) return false
  if (el.readOnly || el.disabled) return false
  noteOtherCommand()
  replaceIn(el, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length, text)
  noteMacroText(text)
  return true
}

/**
 * 在**输入框**里跑一条。返回有没有处理 —— 调用方据此 preventDefault。
 *
 * ⚠️ 返回值必须是**同步**判出来的:`yank` 要先读一次系统剪贴板(一趟 IPC),而
 * preventDefault 在 await 之后调是无效的(那时事件已经派发完了)。所以这里的形状是
 * 「先同步问『我接不接』,接了再把活儿甩出去」,而不是 `await` 完再回答。
 *
 * ⚠️ 每一条**非 kill/yank** 的命令都要 `noteOtherCommand()` —— 那是杀死环追加链的
 * 唯一断点。漏了的表现:移动一下光标再 ⌃K,新剪的被追加到上一条上,而人以为自己
 * 剪了新的一条。
 *
 * 撤销那边的断点一条都不分:跑过任何命令,后面打的字都另起一步。放在最前面,这一记最后
 * 放行给浏览器(mac 的 ⌃F ⌃B 那几条)也算。
 *
 * `given` 只有不是从按键来的时候才传(见 `timesFor`)。
 */
export function runEmacsInField(
  pressed: EmacsAction,
  el: HTMLTextAreaElement | HTMLInputElement,
  given?: Given
): boolean {
  undoBoundary(el)
  if (!isRigid(pressed)) endRigid()
  if (pressed === 'universal-argument') {
    pushUniversal()
    return true
  }
  // 先取参数再问接不接:改不了的框里 ⌃K 放行,参数也不能留着。
  const { cmd, times, arg } = timesFor(pressed, given)
  // 光标那一族自己报(point.ts),在这儿再报一次就成了「连按两下」。
  if (!isEmacsPointAction(cmd)) streakOf(cmd, el)
  if (isEmacsKillAction(cmd)) {
    if (!handlesKill(el, cmd)) return false
    if (cmd === 'zap-to-char') {
      askZap(arg, () => el.focus(), (zap) => {
        if (el.isConnected) void runKillCommand(cmd, el, null, zap)
        else message('输入框已经收起来了,没有剪')
      })
      return true
    }
    yankPending(runKillCommand(cmd, el, arg))
    noteMacroStep(cmd, 1, arg)
    return true
  }
  if (cmd === 'delete-char' && arg.given) {
    killChars(el, arg)
    noteMacroStep(cmd, 1, arg)
    return true
  }
  if (isEmacsEditAction(cmd)) {
    // ⚠️ 这一支必须在 kill 那一支**之后**、点位那一支**之前**:三族的谓词互斥,顺序本身
    //    不影响结果,但把它放在最后一支之前才对得上"兜底 = 光标族"那句注释的语气。
    // 写值走的是原型 setter,不看 readOnly:不在这儿挡,只读的框就真被改了。
    if (el.disabled || (el.readOnly && !parkedForDeadKey(el))) {
      message(READ_ONLY)
      return true
    }
    if (cmd === 'dabbrev-expand') {
      expandInField(el, arg.n)
      noteMacroStep(cmd, 1, arg)
      return true
    }
    noteOtherCommand()
    if (cmd === 'quoted-insert') {
      askQuoted(arg, el instanceof HTMLInputElement ? 'line' : 'field', (text) => {
        const at = activeEnd(el)
        clearTextMark(el)
        replaceIn(el, at, at, text)
      })
      return true
    }
    runEditCommand(cmd, el, arg)
    noteMacroStep(cmd, 1, arg)
    return true
  }
  noteOtherCommand()
  if (isTextAction(cmd)) {
    if (cmd !== 'align-repeat') runTextInField(cmd, el, arg)
    else askAlign(arg, () => el.focus(), (rule) => {
      if (el.isConnected) runTextInField(cmd, el, arg, rule)
      else message('输入框已经收起来了,没有对齐')
    })
    if (cmd !== 'align-repeat') noteMacroStep(cmd, 1, arg)
    return true
  }
  if (isLineAction(cmd)) {
    // Emacs 的排序带 ⌃U 是反着排。
    if (cmd === 'sort-lines' && arg.given) runTextInField('sort-lines-reverse', el, arg)
    else runLineCommand(cmd, el, arg)
    noteMacroStep(cmd, 1, arg)
    return true
  }
  const done = repeat(times, () =>
    isEmacsUndoAction(cmd) ? runUndoCommand(cmd, el) : runTextPointCommand(cmd, el, arg)
  )
  noteMacroStep(cmd, done, COUNTS_ITSELF.has(cmd) ? arg : null)
  if (times === 0) sayNoRoom(arg)
  return done > 0 || times === 0
}

/**
 * `⌥Z` 的前半:在底栏问「剪到哪个字符」,答了交给 `cut`。输入框和代码编辑器共用。
 * `focus` 把焦点还回去(底栏借走了)。答的那个字跟命令记成一步,放宏时不用再问。
 */
export function askZap(given: Given, focus: () => void, cut: (zap: Zap) => void): void {
  const arg = toArg(given)
  if (arg.n === 0) return sayNoRoom(arg)
  const note = answerNoter('zap-to-char', arg)
  yankPending(
    askChar('剪到哪个字符').then((ch) => {
      focus()
      if (ch === null) return
      // 答案隔一拍才到:停在「接着按 e」里放宏时,输入框那会儿又摘成只读的了。
      withTextInput(() => cut({ ch, nth: arg.n }))
      note(ch)
    })
  )
}

/** `⌥M x a r` 的前半:问按哪个正则对齐,答了交给 `run`。焦点、录宏同上。 */
export function askAlign(given: Given, focus: () => void, run: (rule: Rule) => void): void {
  const arg = toArg(given)
  const note = answerNoter('align-repeat', arg)
  yankPending(
    askText('对齐哪个正则', '每一处都对齐,空白补在它前面(带 ⌃U 补在后面);空着就是对齐每一段空白', 'align-repeat').then((typed) => {
      focus()
      const rule = typed === null ? null : ruleFrom(typed, arg)
      if (typed === null || !rule) return
      withTextInput(() => run(rule))
      note(typed)
    })
  )
}

/**
 * `⌃Q` 的前半:等下一记键(quoted-insert.ts),`⌃U n` 份一起交给 `put`。几处能打字的地方共用。
 * `where` = 往哪种地方插,有的字符在那儿放不下。记宏同 {@link askZap}。
 */
export function askQuoted(given: Given, where: QuoteIn, put: (text: string) => void): void {
  const arg = toArg(given)
  const listening = macroListening()
  quoteNext(arg, where, (ch) => {
    put(ch.repeat(arg.n))
    if (listening) window.api.shortcuts.noteLocalCommand({ ...argStep('quoted-insert', arg), text: ch })
  })
}

/**
 * `C-/` / `C-⇧/`(⌘Z / ⌘⇧Z 同)在输入框里的实现——翻 undo-ring.ts 的环,翻到了就写回字段。
 *
 * 打字和改字命令在同一条环里,按发生的先后一步步往回走;哪些字合成一步写在 undo-ring.ts
 * 头上。
 *
 * ⚠️ 环里没有东西可翻时**仍然返回 `true`**——同 text-edit.ts 的 `editPatch` 对
 * 「到了文末按 ⌃D」的判例:这一记是我们的,只是这一刻没东西可撤。放行的话 ⌘Z 会落到浏览器自己
 * 那份对不上的历史上,没人接 mac 还要响一声。提示一句让人知道
 * "没反应"是因为没有历史,不是键位没接上。
 */
function runUndoCommand(cmd: EmacsUndoAction, el: HTMLTextAreaElement | HTMLInputElement): boolean {
  const snap = cmd === 'undo' ? computeUndo(el) : computeRedo(el)
  if (!snap) {
    message(cmd === 'undo' ? '没有可以撤销的改动了' : '没有可以重做的改动了')
    return true
  }
  const write = (): void => writeValue(el, snap.value, snap.selectionStart, snap.selectionEnd)
  if (cmd === 'undo') whileUndoing(write)
  else write()
  revealField(el, snap.selectionEnd)
  return true
}

/** 在**只读正文**(对话记录)里跑一条。返回有没有处理。`given` 同上。 */
export function runEmacsInText(pressed: EmacsAction, scope: PointScope, given?: Given): boolean {
  if (pressed === 'universal-argument') {
    pushUniversal()
    return true
  }
  const { cmd, times, arg } = timesFor(pressed, given)
  if (!isEmacsPointAction(cmd)) streakOf(cmd, scope)
  if (isEmacsKillAction(cmd)) {
    const ok = runKillCommandReadonly(cmd, scope)
    noteMacroStep(cmd, ok ? 1 : 0)
    return ok
  }
  // 行内编辑那一族在**只读**正文里没有意义(它每一条都要改字),`layersOf` 里也确实没给
  // 它 `chat` 这一层。这儿再挡一次不是冗余:`EmacsAction` 现在包含这一族,不挡的话
  // 下面那个穷尽 switch(point.ts 的 runPointCommand)会被迫给它编一个"移动"语义。
  if (isEmacsEditAction(cmd)) return false
  // 撤销/重做、按行整理同理:对话记录只读,没有字可改也就没有环可翻,`layersOf` 里同样没给
  // 它们 `chat` 层。
  if (isEmacsUndoAction(cmd) || isLineAction(cmd) || isTextAction(cmd)) return false
  noteOtherCommand()
  const done = repeat(times, () => runPointCommand(cmd, scope, arg))
  noteMacroStep(cmd, done, COUNTS_ITSELF.has(cmd) ? arg : null)
  if (times === 0) sayNoRoom(arg)
  return done > 0 || times === 0
}

// ── 录进宏:renderer-local 那一族的记账 ──────────────────────────────────────
//
// 这一族不经过主进程的 `fireAction`,而录制的挂钩点就在那儿(shared/commands.ts 的
// `deliver: 'renderer-local'` 那条纪律的代价)。补法是执行完之后**只在录制中**捎一条
// 记账 IPC 回去,由主进程按它自己的步序 append —— 主进程是步序的唯一权威,渲染层本地
// append 会和真正走 fireAction 的那些步互相插队。
//
// ⚠️ **非录制状态一条 IPC 都不发**。⌃N 是按住不放会连发的键,常态开销在这儿是不可接受的,
//    所以这个闸必须在渲染层这一侧(主进程那边也有一道,但那是防不可信载荷的,不是省开销的)。

/** 主进程说了算的录制态。App 订 `onMacroRecord` 之后转进来。 */
let recording = false

/** 正在执行主进程送来的命令,或者正在放宏 —— 前者主进程自己已经记过账了,后者不是人按的。 */
let fromMain = false

export function setMacroRecording(on: boolean): void {
  recording = on
}

/** 此刻人按的、打的要不要记进宏。 */
export const macroListening = (): boolean => recording && !fromMain

/** 执行主进程送来的一条、放宏里的一段字:`run` 里头做的一律不记进宏。 */
export function fromMainProcess<T>(run: () => T): T {
  fromMain = true
  try {
    return run()
  } finally {
    fromMain = false
  }
}

const argStep = (id: KeybindAction, { given, n, bare }: Arg): MacroNote & object => ({
  kind: 'command',
  id,
  ...(given ? { n } : {}),
  ...(bare ? { bare: true } : {})
})

/**
 * 要问一句的命令,答的那句怎么记进宏。问之前就得调:答完再看,就分不出是谁按的了。
 * 主进程送来的(前缀键、M-x)它自己记过一步,那时还没有答案,`late` 是补到那一步上去。
 */
function answerNoter(id: KeybindAction, arg: Arg): (text: string) => void {
  if (!recording || answeredAlready()) return () => {}
  const late = fromMain ? { late: true } : {}
  return (text) => window.api.shortcuts.noteLocalCommand({ ...argStep(id, arg), text, ...late })
}

/**
 * 把这一条记进宏 —— **重复了几次就记几条**。
 *
 * ⚠️ 为什么按次数展开,而不是记一条 `universal-argument` 再记一条命令:
 * `⌃U 5` 里那个 `5` 被 `consumeArgDigit` 吃掉了,它**不是一条命令**,录不进去。
 * 只录 `universal-argument` 的话重放出来是 `⌃U`(=4)——一个静默的错数字,
 * 比不录更坏。展开成 5 条 `next-line`,重放的结果和当初按出来的完全一样。
 *
 * 自己认参数的那几条(COUNTS_ITSELF)展不开,记一条、参数写在上面(`given`)。
 */
export function noteMacroStep(cmd: KeybindAction, times: number, given: Given = null): void {
  if (!macroListening()) return
  const arg = toArg(given)
  for (let i = 0; i < times; i++) window.api.shortcuts.noteLocalCommand(arg.given ? argStep(cmd, arg) : cmd)
}

/** 打的字(写法见 emacs/kbd-macro.ts 的 MacroStep)。连着的由收的那头合成一步。 */
export function noteMacroText(text: string): void {
  if (macroListening() && text) window.api.shortcuts.noteLocalCommand({ kind: 'text', text })
}

/** 从候选里挑一条补进来(在改之前调):当成退掉那几个字再打。光标得在那段末尾,不然退的是别的字。 */
export function noteMacroPick(el: HTMLTextAreaElement, from: number, to: number, text: string): void {
  if (el.selectionStart !== to || el.selectionEnd !== to) notInMacro('这样补字')
  else noteMacroText('\b'.repeat([...el.value.slice(from, to)].length) + text)
}

/** 录不进宏的一下:当场说,别等放的时候才发现少了一步。没在录就什么都不做。 */
export function notInMacro(what: string): void {
  if (macroListening()) message(`${what},录不进宏`)
}

/**
 * 主进程请渲染层就地执行的一条(M-x、前缀键、宏重放)。它不是一记按键,没有「调用处知道自己
 * 在哪一层」这件事,只能问焦点:最近的登记者(代码编辑器)→ 输入框 / 草稿纸 → 对话记录。
 *
 * `n` 是 ⌃U 的参数,没给就是 null。`unknown` = 这儿没人认识它,由调用方接着想办法、把话说出来。
 */
export function runLocalCommandAtFocus(rawId: string, n: Given): LocalResult {
  // M-x 里点「开始选(C-@)」也会走到这儿(别名动作本身是一条可执行的命令)。
  const id = canonicalPointAction(rawId)
  const el = commandFocus()
  return fromMainProcess(() => {
    // ⚠️ 登记者说不认识就到此为止,不许往下落:编辑器的焦点停在 Monaco 自己那个隐藏的 textarea
    //    上,落下去会被当成普通输入框,把字改进那里面。没登记的富文本同理,别退到对话记录里去。
    const owner = localRunnerAt(el)
    if (owner) return owner.run(id, n)
    if (el?.closest('.monaco-editor, [contenteditable="true"]')) return 'unknown'
    if (!isEmacsAction(id)) return 'unknown'
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      if (!layersOf(id).includes('composer')) return 'unknown'
      // 后半:mac 上不带数字、不放 mark 时的 ⌃F ⌃N 那几条归浏览器自己走,而这儿没有那一记键给它。
      return runEmacsInField(id, el, n) || stepInField(id, el) ? 'done' : 'nothing'
    }
    const box = chatLogFor(el)
    if (!box || !layersOf(id).includes('chat')) return 'unknown'
    return runEmacsInText(id, box, n) ? 'done' : 'nothing'
  })
}

/**
 * 焦点在对话里就用它那一份;在输入区的按钮上、或者哪儿都不在(重放时很常见 —— 上一步可能把焦点
 * 挪走了)退回**活跃**的那一份。焦点在别的面板里给 null:人看着待办,不该去动对话里的光标。
 *
 * ⚠️ 不能裸 querySelector('.chat__log'):每个标签都渲染一份,不活跃的用 display:none 藏着,认
 * data-focus-region 才是"键盘认得的那块"(同 App 的 activeChatLog)。
 */
export function chatLogFor(el: Element | null): HTMLElement | null {
  const own = el?.closest<HTMLElement>('.chat__log')
  if (own) return own
  const region = el?.closest<HTMLElement>('[data-focus-region]')?.dataset.focusRegion
  if (region && region !== 'composer') return null
  return document.querySelector<HTMLElement>('.chat__log[data-focus-region="chat"]')
}

/**
 * 参数在这些命令手里**不是「再来一遍」**,得原样交给它:`⌃U 3 ⌃K` 是三整行、`⌃U 3 ⌃Y` 是环里
 * 第三条、`⌃U ⌃⎵` 是跳回上一个标记、`⌃U 3 ⌥⎵` 是留三个空格;`⌃U 3 ⌥D` 跑三遍倒也对,但三个词
 * 该是**一条**进环、一步撤销。
 *
 * 按括号走的自己认正负:⌃⌥F 要么走够那么多段、要么不动,⌃⌥U ⌃⌥D 反过来走也没有现成的一条可换。
 *
 * 剩下那几条是跑几遍没有意义的:行首 / 行尾的第二下是「再往里 / 往外一格」,对调端点换偶数次等于没换,
 * 复制完选区就收了、再来一遍会变成复制行尾那段,排过的行再排还是那样、反转两遍等于没反转。
 */
export const COUNTS_ITSELF: ReadonlySet<EmacsAction> = new Set<EmacsAction>([
  'set-mark',
  'exchange-point-and-mark',
  'beginning-of-line',
  'end-of-line',
  'recenter',
  'move-to-window-line-top-bottom',
  'mark-paragraph',
  'mark-whole-buffer',
  'beginning-of-buffer',
  'end-of-buffer',
  'forward-sexp',
  'backward-sexp',
  'forward-list',
  'backward-list',
  'backward-up-list',
  'down-list',
  'mark-sexp',
  'universal-argument',
  ...EMACS_KILL_ACTIONS,
  ...EMACS_EDIT_ACTIONS,
  ...LINE_ACTIONS,
  ...TEXT_ACTIONS
])

/** 负数 = 反着走。没列在这儿的自己认负数。 */
const REVERSED: Partial<Record<EmacsAction, Exclude<EmacsAction, TextAction>>> = {
  'forward-char': 'backward-char',
  'backward-char': 'forward-char',
  'next-line': 'previous-line',
  'previous-line': 'next-line',
  'forward-word': 'backward-word',
  'backward-word': 'forward-word',
  'forward-sentence': 'backward-sentence',
  'backward-sentence': 'forward-sentence',
  'forward-paragraph': 'backward-paragraph',
  'backward-paragraph': 'forward-paragraph',
  undo: 'redo',
  redo: 'undo'
}

/**
 * 定下来到底跑哪一条、跑几遍、把什么参数交给它。
 *
 * ⚠️ 不管用不用得上,参数都要被取走。留着不清的话它会溜给下一条命令,表现是"我明明按的
 * 是 ⌃N,它一下走了五行" —— 而人早就忘了自己按过 ⌃U。
 *
 * ⚠️ **按键那条路上,参数只在这儿取。** 主进程送来的命令在进门处已经取过了
 * (prefix-arg.ts 的 startCommandArgs),由 `given` 传进来 —— `null` 是「没给」,
 * 不是「再去取一次」。
 */
export function timesFor<C extends EmacsAction>(
  cmd: C,
  given?: Given
): { cmd: C | Exclude<EmacsAction, TextAction>; times: number; arg: Arg } {
  const arg = given === undefined ? takeFullArg() : toArg(given)
  const back = arg.n < 0 ? REVERSED[cmd] : undefined
  if (back) return { cmd: back, times: -arg.n, arg: { ...arg, n: -arg.n } }
  return { cmd, times: COUNTS_ITSELF.has(cmd) ? 1 : arg.n, arg }
}

/**
 * 跑 n 遍,返回**真的跑成了几遍**(0 = 这一记不该被 preventDefault)。
 *
 * 中途某一遍不成就停 —— 走到文件头还在往上走,后面几遍是白跑的,而且第一遍已经动了,
 * 所以整体算"处理了"。
 *
 * ⚠️ 返回的是**次数**不是布尔:录进宏时要按真实成功次数展开(见 noteMacroStep)。
 * 走到文件头只成了 2 遍却录进去 5 条,重放时那多出来的 3 条会接着往下啃别的内容。
 */
export function repeat(n: number, once: () => boolean): number {
  let done = 0
  for (let i = 0; i < n; i++) {
    if (!once()) break
    done++
  }
  return done
}
