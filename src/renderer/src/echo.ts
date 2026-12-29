// **回显区**(emacs 的 echo area)—— 「说一句就完」的那条线。
//
// emacs 里它和 minibuffer 是**同一行**:没在问你话的时候,那行用来说一句
// (「Beginning of history」「放完了 3 遍」「没有更早的位置了」)。本仓在这之前有一个
// 雏形,但它是**被挪用**出来的:`macroNote` 是键盘宏的状态条,跳转栈用
// `jumpNoteRef.current = setMacroNote` 借了过去(App.tsx:726)。两个调用方还能凑合,
// 第三个进来就该打架了 —— 而阶段 3 一次带来了四个(minibuffer 取消、历史翻到头、
// 数字输错、magit 的提示)。
//
// ── 为什么是模块级而不是一个 React context ──────────────────────────────────
// 调用方大多**不是组件**:kill-ring 的 yank-pop、前缀参数的等待态、minibuffer 的
// 命令式 API —— 它们全是模块级函数。走 context 就得让每一个调用方先拿到一个 hook,
// 而那正是本仓已经拒绝过一次的形状(见 cancel-stack.ts 的「自挂监听」那段:
// "取消"这件事不该依赖谁记得去挂)。
//
// ── 下一记命令会擦掉,5 秒没人理也自己走 ──────────────────────────────────────
// emacs 的 echo area 不定时清 —— 它被**下一条消息**或**下一次交互**覆盖掉。本仓原先也照抄
// 了「不定时」,理由是定时消失的东西有一个具体的坏处:一句"停在第 2 遍的第 3 步"如果自己
// 没了,而用户那时正低头看键盘,他就不知道宏没跑完。
//
// 2026-12-13 改成**10 秒自动隐藏**(`AUTO_HIDE_MS`),用户拍的板。原因是那条论证的代价
// 算漏了一边:`.echobar` 是盖在最底下一整条上的浮层,用户的下一步常常是**去点被它盖住的
// 底部按钮** —— 那一下点在条上,按钮收不到。「低头看键盘」的风险换成了「最多 10 秒」,
// 而按键 / 点击 / ⌃G 当场清掉的那几条照旧,谁先到算谁。
// 2026-12-15 用户再收到 **5 秒**:10 秒挡底部还是嫌久。
// **例外只给还在进行的状态**(`message(s, { sticky: true })`),目前三处:useMacros 的「重放中…」、
// query-replace 问「这一处换不换」、isearch 的提示。前两件超过 5 秒就定时清掉,会让人以为已经完了;
// 搜索没退出时键盘归它管,那行字没了人就不知道自己还在里面。收尾那句「放完了 / 停在…」「换了 N 处」
// 是普通的话,照样 5 秒走。
// sticky 只免定时,不免「下一记命令擦掉」和 ⌃G —— 你按了键就是往下走了。
// 别把它当成「重要的话」的通用开关往别处加:要留着的是**进行中的状态**,不是**要紧的结论**。
//
// ⚠️ 「下一次交互」这半句原本**只写在这段注释里,没有实现**(2026-09-20 补上)。于是能清掉
// 它的只剩 `clearMessage()`(⌃G / 那颗「知道了」)和下一条消息 —— 说过一句话又没再触发别的,
// 它就永久贴在底部。而 `.echobar` 是 `position:fixed` 的浮层(styles.css),挡掉的是正文
// 最后一行,不是留白。用户的原话是"经常常驻,很干扰我看底部的内容"。
//
// 补上的就是 emacs 本来那条规则:**下一记命令开始时擦掉**,见下面的 `arm()`。它和上面那段
// 论证不冲突 —— 你低头看键盘、一记没按的时候那句话一直在;你按了,说明你已经往下走了。
// 三条例外,每一条都对应一种"话被弄丢"的坏法:
//   · 修饰键单按不算 —— 按住 ⌘ 正要按下一记,不该在这个中间态就把话清了
//   · 滚轮不算 —— 往下滚常常**正是**为了看那句话说的那块内容
//   · 说出这句话的那记按键自己不算 —— 最坏的一种,因为它的表现是界面上什么都不出现(见 `arm()`)
//
// 键盘宏**不受影响**:重放走的是 `window.api.shortcuts.replayCommand`(useMacros.ts),
// 不合成 DOM 键盘事件,所以"重放中…"不会被它自己放出来的步骤擦掉。

let text = ''
const subs = new Set<(s: string) => void>()

/** 单按这些不是「一记命令」—— 按住修饰键的那个中间态把话清掉是最坏的一种丢法。 */
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Dead'])

let armTimer: ReturnType<typeof setTimeout> | null = null
let armed = false

/** 说完一句话之后,没人理它多久自己走(见文件头「5 秒没人理也自己走」那段)。 */
export const AUTO_HIDE_MS = 5_000
let hideTimer: ReturnType<typeof setTimeout> | null = null

function cancelHide(): void {
  if (hideTimer === null) return
  clearTimeout(hideTimer)
  hideTimer = null
}

/** 从**此刻**重新计 5 秒。每说一句都要重来 —— 否则上一句的计时器会把新说的话提前清掉。 */
function scheduleHide(): void {
  cancelHide()
  hideTimer = setTimeout(() => {
    hideTimer = null
    clearMessage()
  }, AUTO_HIDE_MS)
}

function onInteraction(e: Event): void {
  if (e.type === 'keydown' && MODIFIERS.has((e as KeyboardEvent).key)) return
  clearMessage()
}

/** 拆掉监听(和还没来得及挂上的那次)。`message('')` 与 `resetEcho()` 都要走它。 */
function disarm(): void {
  if (armTimer !== null) {
    clearTimeout(armTimer)
    armTimer = null
  }
  if (!armed) return
  armed = false
  window.removeEventListener('keydown', onInteraction, true)
  window.removeEventListener('pointerdown', onInteraction, true)
}

/**
 * 说完一句话之后开始听「下一记命令」。
 *
 * 要防的坏法只有一种,但它最坏:**说出这句话的那记按键把它自己当场清掉** —— 真机上
 * `message()` 几乎都是从某个里层元素的 keydown 处理器里调的,事件还在往 window 冒的路上。
 * 表现是界面上什么都不出现,而且不报错。
 *
 * 这里有**两道各自够用的闸**(2026-09-20 实测:拆掉任一道 echo.test.ts 都还绿,两道都拆
 * 才红 —— 所以别看见"冗余"就删其中一道,单测拦不住你):
 *   ① `capture: true` —— 捕获阶段挂,而此刻事件早过了捕获阶段,冒泡回来不命中 capture 监听。
 *      (选它的本来理由是另一个:中途 `stopPropagation` 的处理器不少,走冒泡会漏掉整类按键。)
 *   ② 延一个**宏任务**再挂 —— 与传播阶段无关的兜底,防的是以后有人为了别的原因把 ① 改掉。
 *      `queueMicrotask` 其实也够(事件派发是同步跑完的),用 setTimeout 只是多一层余量、
 *      代价为零,而且不必依赖"没有任何调用方在微任务里派发事件"这个更细的前提。
 */
function arm(): void {
  disarm()
  armTimer = setTimeout(() => {
    armTimer = null
    armed = true
    window.addEventListener('keydown', onInteraction, true)
    window.addEventListener('pointerdown', onInteraction, true)
  }, 0)
}

/**
 * 说一句话。空串 = 清掉(等价于 clearMessage)。
 *
 * ⚠️ **同一句话重复说不通知订阅者** —— 每记按键都 message('没有更早的位置了') 的话,
 * 不去重就是每记按键一次整棵 App 重渲染。但**计时照样重来**:同一句又说了一遍,
 * 说明它又一次成立了,该再给满 5 秒,而重新计时不碰订阅者、没有渲染代价。
 *
 * `sticky` —— 不定时清,只给**还在进行**的状态用(见文件头)。重复说同一句时以
 * **这一次**的 sticky 为准。
 */
export function message(s: string, opts?: { sticky?: boolean }): void {
  const sticky = opts?.sticky === true
  if (s === text) {
    if (s) {
      if (sticky) cancelHide()
      else scheduleHide()
    }
    return
  }
  text = s
  // 说了话就开始听下一记命令、(非 sticky 的)开始计 5 秒;清空就两样都撤(见文件头那段)。
  if (s) {
    arm()
    if (sticky) cancelHide()
    else scheduleHide()
  } else {
    disarm()
    cancelHide()
  }
  for (const cb of subs) cb(text)
}

/** 清掉。 */
export function clearMessage(): void {
  message('')
}

/** 此刻说着的那句(没有就是空串)。 */
export function currentMessage(): string {
  return text
}

/** 订阅。返回退订。**订阅时立刻收到一次当前值** —— 挂载晚的组件不该看见空白。 */
export function onMessage(cb: (s: string) => void): () => void {
  subs.add(cb)
  cb(text)
  return () => {
    subs.delete(cb)
  }
}

/** 单测用:清空正文、订阅者、那对监听与隐藏计时器(模块级状态会跨用例活下来)。 */
export function resetEcho(): void {
  disarm()
  cancelHide()
  text = ''
  subs.clear()
}
