// 中文输入法下让前缀键(⌥M)真的按得动 —— **等待态期间把文本输入上下文摘掉**。
//
// ── 修的是什么 ──────────────────────────────────────────────────────────────
// 用户报的现场:输入法在中文模式,按 ⌥M 面板正常弹出来,**再按下一个字母面板立刻就没了**。
// 实测(2026-08-17 截图)那一记字母是被输入法吃掉的 —— 拼音落进了输入框、候选框弹了出来。
//
// 于是主进程在等待态里收到的根本不是 `w`:IME 组字中的 keydown,`key` 是 `'Process'`
// (isearch.ts 顶上那段早就实测过渲染层是这样)。`keySignature` 拼出来是 `'process'`,
// 哪一层都对不上 ⇒ 落到 `resolveLeaderKey` 的分支 ⑧「没绑的键 → 退出并吞掉」。
//
// ── 为什么只能从**焦点元素**下手,不能在按键那一路上救 ────────────────────────
// macOS 的 IME 是在 **NSView** 那一层消费按键的,比 Chromium 的任何一道闸都早。
// 无论主进程 `before-input-event` 返回什么、渲染层 preventDefault 与否,组字都已经发生了。
// 所以「从 `input.code` 把物理键还原出来」那条路只能做到「面板照常下沉,但拼音仍然进输入框」——
// 治不了病。
//
// 唯一的杠杆在焦点元素上:Blink 的 `InputMethodController::TextInputType()` 对
// `IsDisabledOrReadOnly()` 的元素返回 `kWebTextInputTypeNone`,macOS 侧的
// `RenderWidgetHostViewCocoa` 于是让 `-inputContext` 返回 nil —— **那一记键根本不进 IME**。
//
// ── 三种能打字的地方,三种摘法 ────────────────────────────────────────────────
//
//   · `input` / `textarea` → `readOnly = true`。
//   · 代码编辑器 → 把 `editContext` 置空。Monaco 的焦点在一个普通 div 上,输入法挂在它的 `editContext`
//     上,那个 div 本身不可编辑;置空之后它就只是一块有焦点的 div。还的时候还**同一个**对象:Monaco 的
//     监听都挂在那个对象上,换一个新的,打字就再也进不去了。
//   · contenteditable(待办详情的备注)→ `-webkit-user-modify: read-only`,没有 `tabindex` 的先补一个。
//     不可编辑又没有 `tabindex` 的元素没资格拿焦点,Chromium 会把焦点收走。用这条 CSS 而不改
//     `contenteditable` 属性:满仓都拿那个属性认「这儿在打字」,改了它,摘着的这段时间就全认错了。
//
// 三种摘完,浏览器进程收到的输入类型都是 0(NONE),和只读输入框分毫不差 —— `-inputContext` 看的就是
// 这个数。e2e/ime-park-probe.mjs 从 Chromium 的 trace 里直接读它。
//
// ── 为什么不是 blur ──────────────────────────────────────────────────────────
// blur 也能摘掉输入上下文,而且更彻底。但这仓里 `onBlur` 上挂着一排**提交动作**:
// history-sidebar.tsx:308(改名提交)、task-detail.tsx:355(存标题)、editor/index.tsx:72
// (存文件)、App.tsx:8598(关 mention 浮层)、settings.tsx 里一整排保存。按一下 ⌥M 就触发
// 一轮保存,是比原 bug 坏得多的失效。
//
// 上面三种都不动焦点,于是:onBlur 一个都不发、**层栈也不变**(context 类命令照常按得动,
// 见 shared/leader.ts 的 isLeaderEligible 那段纪律)、光标位置原样留着、撤销历史也不断。
// 量的也是同一支探针。
//
// Monaco 自带一个关输入法的开关(`IME.disable()`),它的做法是把焦点挪到旁边一个只读的 textarea 上 ——
// 那就是一次 blur,所以不用它。
//
// ── 时序 ────────────────────────────────────────────────────────────────────
// 摘的动作发生在收到等待态信号之后(一次主→渲染 IPC),再经一次渲染层→浏览器进程的
// TextInputState 同步才在 NSView 上生效 —— 加起来几十毫秒。
// 人按前缀键之后的第二记键最快也要 60ms 以上,而 which-key 的用户本来就是在**停下来读面板**。
// 那道缝由主进程那条 IME 分支兜着(收到 `'Process'` 时**留在等待态**,不猜也不退出)。

import { useEffect } from 'react'
import { BARE_MOD, LEADER_TIMEOUT_MS } from '../../shared/leader'
import { pressingForCommand } from './prefix-arg'

/** 一块能打字的地方,和它的输入法开关。 */
interface ImeSwitch {
  el: HTMLElement
  set: (on: boolean) => void
}

/** `editContext` 不在 TypeScript 的 lib.dom 里(只有 Chromium 有)。 */
type EditContextHost = HTMLElement & { editContext?: EventTarget | null }

const USER_MODIFY = '-webkit-user-modify'

/**
 * 这一处的输入法怎么摘、怎么还。不是打字的地方、或者此刻没有输入法可摘的,给 null。
 *
 * ⚠️ 「没有可摘的」那几句不只是省一步:摘了就要还,而还是无条件的 —— 本来只读的输入框会被**悄悄改成
 *    可写的**;别人(alt-glyph-guard.ts)正摘着的那一处,会被两边各还一次。
 */
export function imeSwitch(el: Element | null): ImeSwitch | null {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.readOnly || el.disabled) return null
    return { el, set: (on) => void (el.readOnly = !on) }
  }
  if (!(el instanceof HTMLElement)) return null
  const host: EditContextHost = el
  const context = host.editContext
  if (context) return { el, set: (on) => void (host.editContext = on ? context : null) }
  if (!el.matches('[contenteditable]:not([contenteditable="false"])')) return null
  if (el.style.getPropertyValue(USER_MODIFY)) return null
  const focusable = el.hasAttribute('tabindex')
  return {
    el,
    set: (on) => {
      if (!on && !focusable) el.tabIndex = -1
      if (on) el.style.removeProperty(USER_MODIFY)
      else el.style.setProperty(USER_MODIFY, 'read-only')
      if (on && !focusable) el.removeAttribute('tabindex')
    }
  }
}

/** 摘掉的是谁。`null` = 此刻没摘任何东西。 */
let parked: ImeSwitch | null = null

/**
 * 组字组到一半的是哪一处;`code` = 那是代码编辑器。
 *
 * 记的是**哪一处**而不是「在不在」:组字会无声收场 —— 那个框被代码写了值、从页面上拿掉了,都等不到
 * `compositionend`。只记一个「在」就从此都算在组字,Esc 和所有快捷键一起没反应。
 */
let composing: { host: Element | null; code: boolean } | null = null

/** 输入法正在组字吗。焦点已经不在那一处了,就没有人还在组。 */
export const imeComposing = (): boolean => !!composing && composing.host === document.activeElement

/**
 * 这一记键归输入法吗。凡是听得到代码编辑器里的键的地方都问它,别只看 `isComposing`:代码编辑器的组字
 * 事件发在 `EditContext` 对象上,不经过 DOM,组字中那几记 keydown 的 `isComposing` 一律是 false。
 *
 * 只有代码编辑器用得着自己记的那份:别处浏览器答得准,无声收场的那种也答得对。
 *
 * 也别改成看 keyCode 229:mac 的 ⌥U 是死键,那一记可能也带 229,而绑在上面的命令要照常认。它先于组字
 * 开始,所以这儿答得对。
 */
export const composingKey = (e: { isComposing: boolean }): boolean =>
  e.isComposing || (!!composing?.code && imeComposing())

/** 该摘,但那一刻正在组字:欠着,这段字了结了再摘。 */
let owed = false

/**
 * 看门狗:超时就强行还回去。
 *
 * 不是洁癖 —— 漏还的表现是**突然打不了字了**,而用户不会把它和几秒前按过的 ⌥M
 * 联系起来,只会以为应用卡死。主进程那边有 LEADER_TIMEOUT_MS 的安全阀会推 `null` 过来,
 * 这一格是它的 IPC 万一没到(窗口被关、渲染层重载中)时的最后一道。
 * 多给 2 秒,免得两条闸抢在同一刻。
 */
const WATCHDOG_MS = LEADER_TIMEOUT_MS + 2_000
let watchdog: ReturnType<typeof setTimeout> | null = null

/** 有浮层要它一直摘着(见 keepParked)。 */
let kept = false

/** 前缀键正等着下一记。 */
let leading = false

/** 此刻摘着没有。导出只为单测和排查用,业务代码不该读它。 */
export const isTextInputParked = (): boolean => parked !== null

/**
 * 摘掉当前焦点元素的文本输入上下文。返回**真的摘了**没有。
 *
 * 幂等:已经摘着就直接返回真(等待态里下沉一层会再推一次信号,不能因此摘第二个元素)。
 *
 * @param composing 此刻输入法**正在组字**吗。组字中一律不摘:代码编辑器会把半截拼音强行上屏,而用户按
 *   ⌥M 的意思不包含"把我这半个字上屏";输入框和富文本更糟,那段拼音从此了结不了,后面的键全被当成
 *   还在组字,没人接。先欠着,等人把这段字选完或者取消,再摘。
 */
export function parkTextInput({ composing }: { composing: boolean }): boolean {
  if (parked) return true
  owed = composing
  if (composing) return false
  const ime = imeSwitch(document.activeElement)
  if (!ime) return false
  ime.set(false)
  parked = ime
  if (watchdog) clearTimeout(watchdog)
  watchdog = setTimeout(release, WATCHDOG_MS)
  return true
}

/** 原样还回去。没摘过就是空操作(每条退出路径都会调它,重复调用必须无害)。 */
export function unparkTextInput(): void {
  owed = false
  if (watchdog) {
    clearTimeout(watchdog)
    watchdog = null
  }
  const ime = parked
  if (!ime) return
  parked = null
  // 摘着的时候那块编辑器可能已经卸载了(换了文件、关了标签)。照还:没有焦点的元素拿回它的
  // `editContext` 什么也不会发生,而只是暂时离开页面、待会儿还回来的那一块,不还就再也打不了字。
  ime.set(true)
}

/**
 * 前缀键那边完事了(按完了、超时了、窗口没焦点了):还回去。浮层还开着的不还,它自己关的时候会还。
 *
 * 先还、等下一次按键再摘回来不行:⌥M 等到超时、窗口从后台回来,后面都没有这么一记键,接着打的字母就成了
 * 草稿里的拼音。
 */
function release(): void {
  if (!kept) unparkTextInput()
}

/**
 * 从现在起一直摘着,直到调用返回的那个函数。给 ⌘J 那种「浮层开着就等着打字母」的用。
 *
 * 只有放行一记带 ⌘ 的键时还一下(⌘V 要粘得进去),手一松开就重新摘上:下一个字母总在它后面,放行的那一记
 * 也已经做完了。松手松在别的窗口里的(⌘` 切走),等窗口回来再摘。焦点换了框就改摘新的那个。
 */
export function keepParked(): () => void {
  const park = (): void => void parkTextInput({ composing: imeComposing() })
  const follow = (): void => {
    unparkTextInput()
    park()
  }
  kept = true
  park()
  window.addEventListener('keyup', park, true)
  window.addEventListener('focus', park)
  document.addEventListener('focusin', follow)
  return () => {
    kept = false
    window.removeEventListener('keyup', park, true)
    window.removeEventListener('focus', park)
    document.removeEventListener('focusin', follow)
    // 是前缀键把它收掉的:接着的那一记还得躲着输入法,等前缀键那边完事再还。
    if (!leading) unparkTextInput()
  }
}

/**
 * 替那一处执行一条命令。连按态里它一直摘着(⌃X z 重复的可能正是「撤销」),而撤销会拒绝只读的
 * 框 —— 先还回去,做完再摘。前后在同一拍里,输入法那边看不见这一下。
 */
export function withTextInput<T>(run: () => T): T {
  const ime = parked
  if (!ime) return run()
  ime.set(true)
  try {
    return run()
  } finally {
    if (parked === ime) ime.set(false)
  }
}

/**
 * 把摘/还接到主进程的三条信号上。**在 App 里调用一次**,不返回值、不引起重渲染。
 *
 * 两个「等着你按下一记键」的状态都要摘,它们是同一个毛病的两处发作:
 *  · **前缀等待态**(`onLeader`)—— 非空信号进,`null` 出。下沉一层是非空 → 幂等地留着。
 *  · **`C-h k`「这记键是什么」**(`onDescribeArm` / `onDescribeKey`)—— 它由 `⌥M h k`
 *    触发,而那一记 fire 会先把等待态退掉(主进程 `leader.exit('fired')` 推 `null`)。
 *    也就是说这里必然走一遍「还回去 → 立刻再摘一次」,焦点全程没动,所以第二次摘得到。
 *    漏掉它的话,中文模式下 `C-h k` 永远只会回答「process 没有绑定」。
 */
export function useLeaderImePark(): void {
  useEffect(() => {
    const park = (): void => {
      parkTextInput({ composing: imeComposing() })
    }
    // 组字状态。捕获阶段听 —— 组字发生在最深处那个输入框上,而 composition 事件虽然冒泡,
    // 中途被 stopPropagation 掉一次这格就永远歪了(那会让「组字中不摘」这道闸失效)。
    const onCompositionStart = (): void => {
      composing = { host: document.activeElement, code: false }
    }
    const onCodeCompositionStart = (): void => {
      composing = { host: document.activeElement, code: true }
    }
    const onCompositionEnd = (): void => {
      composing = null
      if (owed) park()
    }
    window.addEventListener('compositionstart', onCompositionStart, true)
    window.addEventListener('compositionend', onCompositionEnd, true)
    // 代码编辑器的那一份(见 composingKey):焦点到了哪块就听哪块,编辑器卸了重建的那一块也有 focusin。
    // 回来过的不会听两遍 —— 同一个函数挂第二次等于没挂。
    const unhear = new AbortController()
    const hear = (): void => {
      const context = (document.activeElement as EditContextHost | null)?.editContext
      context?.addEventListener('compositionstart', onCodeCompositionStart, { signal: unhear.signal })
      context?.addEventListener('compositionend', onCompositionEnd, { signal: unhear.signal })
    }
    hear()

    // 连按态(shared/transient.ts)和普通的等待态有两处不一样:它跨过好几条命令,中途焦点会换地方
    // (换标签之后光标落进另一个框),所以焦点一动就改摘新的那个;它也待得久,每一记都重新摘一遍,
    // 看门狗才跟着往后推。
    let staying = false
    const repark = (): void => {
      unparkTextInput()
      park()
    }
    const offLeader = window.api.shortcuts.onLeader((signal) => {
      staying = !!signal?.stay
      leading = !!signal
      if (!signal) release()
      else if (staying) repark()
      else park()
    })
    const onFocusIn = (): void => {
      composing = null // 焦点一动,上一处的组字就了结了
      hear()
      if (staying) repark()
    }
    // 等待态里还能走到页面来的,除了修饰键和输入法那一记,只有一种:退出,并且照常执行。退出的信号
    // 是另一条路过来的,不保证赶在这一记前面 —— 不当场还回去,按下的那个字就进不了框。
    const onKeyDown = (e: KeyboardEvent): void => {
      if (pressingForCommand()) return // 连按态里重复的那条命令替人按的,人还在里面
      // 无声收场的组字(见 composing)在这儿对一次账,不然 ⌥M 一直当它还在组,输入法摘不掉。
      // 按 ⌥M 之前总先有一记单独的 ⌥ 到这儿来,所以赶得上。
      if (composing && !composing.code && !e.isComposing) composing = null
      if (!parked || e.isComposing || e.key === 'Process' || BARE_MOD.has(e.key.toLowerCase())) return
      staying = false
      unparkTextInput()
    }
    document.addEventListener('focusin', onFocusIn)
    window.addEventListener('keydown', onKeyDown, true)
    const offArm = window.api.shortcuts.onDescribeArm(park)
    const offKey = window.api.shortcuts.onDescribeKey(release)

    // 两道硬还原,同 which-key.tsx 那两道硬熄灭:键盘焦点都不在这儿了,等待态也就不该活着
    // (主进程在 blur 上确实会 exit,见 main/index.ts 的两处 `leader.exit('blur')`)。
    // 它们是网不是主力 —— 主力永远是上面那条 `null` 信号。
    window.addEventListener('blur', release)
    document.addEventListener('visibilitychange', release)

    return () => {
      window.removeEventListener('compositionstart', onCompositionStart, true)
      window.removeEventListener('compositionend', onCompositionEnd, true)
      unhear.abort()
      composing = null
      leading = false
      document.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('keydown', onKeyDown, true)
      offLeader()
      offArm()
      offKey()
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', release)
      unparkTextInput() // 卸载时别让人家留在打不了字的样子
    }
  }, [])
}
