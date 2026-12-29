// ⌥ 组合键的「别漏字形」闸 —— 冒泡到 window 的**最后一道**。
//
// ── 它修的是什么 ────────────────────────────────────────────────────────────
// macOS 上 ⌥+字母 会合成字形:⌥W→`∑`、⌥P→`π`、⌥Y→`¥`、⌥D→`∂`、⌥V→`√`、⌥M→`µ`……
// 2026-08-15「⌥ 接管 Meta」之后,emacs 那一族全落在 ⌥ 上,于是**每一条没被人接住的
// ⌥ 键都会往输入框里落一个符号**。用户当天就报了:「∑π¥这几个还是出字符」。
//
// 漏的形状都是同一个 —— **没人 preventDefault**:
//   · `⌥W` `⌥Y` `⌥D`:焦点在一个**没人认 emacs 键的框**里,没有人去认这条命令 ⇒ 落一个
//     `∑` / `¥` / `∂`。
//   · `⌥P`(翻历史):它**只在底栏和输入框两层登记**,别的框里根本没有 handler 认领;
//     主进程那边 `resolveKey` 也因为层不对返回 null、routeShortcut 返回 false ⇒ `π`。
//
// 共同点:**命令是绑着的,只是这一刻不该动作**。emacs 在这种时候报一句 "M-p is undefined",
// **不往缓冲区里插字符**。所以「吞掉 + 什么都不做」才是对的语义。
//
// ── 为什么这道闸在渲染层,不在主进程 ────────────────────────────────────────
// 主进程 preventDefault(`before-input-event` 返回 true)= 这一记**根本不派发给页面** ——
// renderer-local 那一族就再也执行不了了。那正是 main/menu.ts 里「不给 renderer-local 开
// 第二条执行路」那条纪律的另一面。所以只能等页面这边所有人都表过态之后再收尾。
//
// ── 为什么挂在冒泡末端(capture: false) ──────────────────────────────────────
// 判据是 `e.defaultPrevented` ——「刚才有没有人接住这一记」。捕获阶段问这个恒为 false
// (那时谁都还没轮到),所以必须等冒泡走完:target → … → document → window。浏览器的
// **默认动作在整条派发结束之后才执行**,所以在 window 上 preventDefault 依然拦得住。
//
// ── 判据为什么是「整张表里绑着」而不是 resolveKey ──────────────────────────
// `resolveKey(sig, layers, bindings)` 在没登记的那些层对 `⌥P` 返回 null —— 正好把要修的
// 那一条漏掉。这里问的是另一个问题:「这记键**是不是本应用的键位**」。是,就不该有字符
// 掉出来,不管它此刻在哪一层。
//
// ⚠️ 反过来也要守住:**没绑的 ⌥ 键照常能打字**。⌥O 打 `ø`、⌥5 打 `∞` 一律不碰 ——
//    用户把某条解绑了就是要它不响应(同 emacs-keys.ts 文件头那条),而合成字形本身是
//    macOS 的正常功能,不是我们的地盘。

// ── 死键(dead key)是另一半,preventDefault 对它无效 ────────────────────────
//
// 上面整段说的是**合字**:⌥W→`∑`、⌥C→`ç` —— 布局直接给出字符,`e.key` 就是那个字形,
// preventDefault 拦得住(2026-08-17 在真 ABC 布局上实测:⌥C 基线就不漏 `ç`)。
//
// **死键**(⌥U→`¨`、⌥N→`˜`、⌥E→`´`、⌥I→`ˆ`)是另一条路:它由 macOS 的输入法在
// **NSView** 那一层消费,变成 marked text(组合态)。同一天实测的四个变体:
//
//   ① window 冒泡末端 preventDefault ······ 照漏 `¨`
//   ② window **捕获最前端** preventDefault · 照漏 `¨`
//   ③ ⌥ 按下那一刻就摘输入上下文 ·········· 照漏(间隔拉到 500ms 也一样 ——
//                                            NSView 在按键序列中途不重新查 inputContext)
//   ④ 发键**之前**元素就是 readOnly ······· ✅ `¨` 根本不产生
//
// 也就是说 Chromium 这边的每一道闸都太晚 —— 和 leader-ime.ts 文件头那段是同一个结论,
// 只是那边发作在前缀键上、这边发作在字形上。
//
// ── 那 `¨` 是怎么进到 value 里的 ─────────────────────────────────────────────
// marked text **不在 `el.value` 里**(只 focus 不动手时,框里读出来干干净净)。把它固化
// 进去的是**我们自己**:`upcase-word` 用原生 setter 写 value 那一下,顺手把组合态一起
// 提交了 —— 于是屏幕上是 `HELLO¨ world`。所以要赶在命令写值**之前**把组合态摘掉。
//
// 代码编辑器里不用谁去固化:Monaco 收到组字事件就直接写进文件内容,命令那边怎么写都一样漏。好在
// 组字那条消息排在 keydown 后面 —— keydown 里就把它的 `editContext` 摘了,那条消息到的时候没有人接。
//
// ── 摘法:关掉输入法(leader-ime.ts 的 imeSwitch),**一小会儿之后**再还原 ────
// 同一 tick 内翻转(`readOnly = true; readOnly = false`)**无效** —— TextInputState 还没
// 同步到浏览器进程就被改回去了,NSView 那边什么都没看见。
//
// 但隔一个 tick(`setTimeout(…, 0)`)也**不够**,这是 2026-08-17 探针上量出来的:D1(⌥U)
// 自己是绿的,紧跟着的 D1b(⌥C)却冒出 `Hello¨ç world` —— 那个 `¨` 是 D1 留下的。往 D1b
// 里插两次 `readField`(两次 IPC 往返、几十毫秒)之后 D1b 就绿了,加进去的只有时间。
// ⇒ readOnly 一还回去,NSView 重新拿到输入上下文,**还没被丢弃的 marked text 又活了**,
//   一直悬到下一次写值把它固化进 value。摘得够久,它才会真的没了。
//
// 那要多久?没有"丢弃完成"的信号可等(marked text 在 Chromium 这边完全不可见),所以只能
// 取一个够大的固定值。100ms:探针上稳定绿,而人连击同一族命令(M-u M-u 连着大写几个词)
// 的间隔在 150ms 以上,吃不到。这个数是**量出来的下限往上取整**,不是拍的 —— 要改先把
// deadkey-probe.mjs 的 D1/D1b 连跑两轮。
//
// ⚠️ **只摘绑着命令的那些死键。** ⌥I 本仓没绑 ⇒ 不碰 ⇒ `î` 照常打得出来 ——
//    和上面「没绑的 ⌥ 键照常能打字」是同一条纪律。代价是 ⌥N:它只在底栏和输入框两层绑着
//    (翻历史),但判据和 shouldSwallowAltGlyph 一样是**整张表**,于是别的框里也摘 ——
//    那儿打不出 `ñ` 了。这个取舍和 ⌥P 的 `π` 完全同形,见上面那段。
//    终端另算:那儿的 ⌥ 整个当 Meta 用(term-meta.ts),开着就全摘,关着就全放。

import { useEffect } from 'react'
import { directCandidates } from '../../shared/key-aliases'
import type { KeybindAction } from '../../shared/store'
import { composingKey, imeSwitch } from './leader-ime'
import { optionIsMeta } from './term-meta'
import { eventSignature, kbRef } from './ui-shared'

/** 这一记是不是本应用的键位 —— 主键或附加键,不管它此刻在哪一层。 */
const isBoundKey = (sig: string, bindings: Record<KeybindAction, string>): boolean =>
  Object.values(bindings).includes(sig) || directCandidates(sig, bindings).length > 0

/**
 * 这一记该被吞掉吗(= 它是一条绑着的 ⌥ 键,而刚才没有人接住它)。
 *
 * 纯判断、不改任何状态 —— 调用方拿到 true 才 `preventDefault()`。
 */
export function shouldSwallowAltGlyph(
  e: KeyboardEvent,
  bindings: Record<KeybindAction, string>
): boolean {
  // 已经有人接住了。这是常态里最先返回的一条:绝大多数按键连 altKey 都不是,
  // 但真正走到这儿的 ⌥ 键里,「被接住」才是多数。
  if (e.defaultPrevented) return false
  // **只有裸 ⌥(可带 ⇧)才会合成字形**。⌘⌥W / ⌃⌥W 在 macOS 上不产出任何字符,
  // 吞它们没有收益,却会莫名其妙地拦掉别人(系统的、Monaco 的)的默认动作。
  if (!e.altKey || e.metaKey || e.ctrlKey) return false
  // 输入法正在组字 —— 这一记归 IME,不归我们。硬吞会把组字状态搅坏,
  // 而那是个比多一个 `∑` 坏得多的失效。
  if (composingKey(e)) return false
  // **终端例外**:那里头的 ⌥ 归 xterm 自己管,两档都轮不到这道闸(见 term-meta.ts)——
  //  · 设置开着(默认):⌥W 由它翻成 ESC w 送给 shell,并且自己 preventDefault、不再冒泡;
  //  · 设置关着:人就是要在终端里打出那个字形,吞掉它等于这个开关白给。
  // emacs 那一族的 layers 里本来就不含 terminal(shared/commands.ts 那条纪律),
  // 这里是同一条边界在 DOM 上的兑现。
  const t = e.target
  if (t instanceof Element && t.closest('.xterm')) return false
  const sig = eventSignature(e)
  if (!sig) return false
  // 精确签名匹配。`alt+num`(magit 的 M-1..M-4)天然不会命中 —— 那一族的实际签名是
  // `alt+3` 这样的,和表里的 `alt+num` 对不上;它由 tab-numbers 在**捕获阶段**吞
  // (还带 stopImmediatePropagation,所以这道闸连见都见不到它)。
  return isBoundKey(sig, bindings)
}

/**
 * 这一记死键另有去处吗 —— 绑着命令,或者要当 Meta 送给终端(= 该把它留下的组合态摘掉)。
 *
 * 纯判断、不改任何状态。判据刻意和 `shouldSwallowAltGlyph` 同形,只差两处:
 *   · 不看 `e.defaultPrevented` —— 这条闸在**捕获**阶段跑(必须赶在命令写值之前),
 *     那时它恒为 false,问了等于没问。
 *   · 认的是 `e.key === 'Dead'` 而不是任意字形 —— 合字那半边归上面那道闸,
 *     preventDefault 就够,不该为它摘输入法。
 */
export function shouldParkDeadKey(
  e: KeyboardEvent,
  bindings: Record<KeybindAction, string>
): boolean {
  if (e.key !== 'Dead') return false
  if (!e.altKey || e.metaKey || e.ctrlKey) return false
  // 已经在组字中间了(比如中文输入法开着)—— 那一整段归 IME,别插手。
  if (composingKey(e)) return false
  // 终端里不看绑没绑,看那格设置。开着时字母上的死键归 shell:xterm 送得出 ESC n,可它管不到系统的
  // 输入法,那个 `˜` 还留在那儿等下一个字母,接着打的 n 就成了 `ñ`。关着时人就是要打 `ñ`。
  // ⌥` 不在内:xterm 的死键只认字母,这一记它什么都不送,摘了就两头落空。
  const t = e.target
  if (t instanceof Element && t.closest('.xterm')) return optionIsMeta() && e.code.startsWith('Key')
  const sig = eventSignature(e)
  // ⚠️ 死键的 `e.key` 是 `'Dead'`,拼不出签名 —— 靠 keySignature 在 alt 按下时**从
  //    `e.code` 回取**(store.ts 那段)。所以 ⌥U 的签名照样是 `alt+u`,和表里对得上。
  if (!sig) return false
  return isBoundKey(sig, bindings)
}

/** 摘多久。见上面那段:0 不够,100 是探针上量出来的下限往上取整。 */
const PARK_MS = 100

/** 漏还的表现是「突然打不了字」—— 比原 bug 坏得多,所以留一道看门狗。 */
const PARK_WATCHDOG_MS = 800

/** 正被摘着的那些框。 */
const parked = new WeakSet<Element>()

/** 这个框的只读是死键那 100ms 临时盖上去的,不是真只读 —— 后面判「能不能改」的人要问一句。 */
export function parkedForDeadKey(el: Element): boolean {
  return parked.has(el)
}

/** 这个框从现在起真的要只读(终端进了拷贝模式):死键那 100ms 到点时别把它改回可写。 */
export function claimReadOnly(el: Element): void {
  parked.delete(el)
}

/**
 * 摘掉当前焦点元素的输入上下文一个 tick,把死键的组合态连根带走。
 *
 * 返回是否真的动手了(测试和探针用)。
 */
export function parkDeadKeyComposition(): boolean {
  // 本来就只读的框给的是 null。幂等也靠它:重入时那一处已经没有输入法可摘,不会叠出第二个 timer。
  const ime = imeSwitch(document.activeElement)
  if (!ime) return false
  ime.set(false)
  parked.add(ime.el)
  const restore = (): void => {
    // 还过了就撤掉看门狗:它到点的时候,同一处可能正被等待态(leader-ime.ts)或者下一记死键摘着。
    clearTimeout(watchdog)
    if (parked.delete(ime.el)) ime.set(true)
  }
  setTimeout(restore, PARK_MS)
  // 主 timer 被节流/页面隐藏之类的原因吞掉时兜底。
  const watchdog = setTimeout(restore, PARK_WATCHDOG_MS)
  return true
}

/**
 * 挂上这道闸。由 emacs-field-fallback.ts 的 `useFieldFallback` 带着挂(先后要紧,见那边),
 * 不返回值、不引起重渲染。
 *
 * 读的是活的 `kbRef` —— 设置页里改完键位立刻生效,不用重挂监听。
 */
export function useAltGlyphGuard(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!shouldSwallowAltGlyph(e, kbRef.current)) return
      e.preventDefault()
    }
    // ⚠️ **冒泡阶段**(第三个参数不传 = false)。改成捕获,`defaultPrevented` 就恒为 false
    //    (那时谁都还没轮到),整条判据退化成「凡是表里绑着的 ⌥ 键一律吞」—— 决定权就从
    //    各层 handler 手里被抢过来了,而这道闸的立身之本正是**只做收尾、不做决定**。
    window.addEventListener('keydown', onKeyDown)

    const onDeadKey = (e: KeyboardEvent): void => {
      if (!shouldParkDeadKey(e, kbRef.current)) return
      parkDeadKeyComposition()
    }
    // ⚠️ **捕获阶段**(true),而且是 window 上的捕获 = 整条派发链的**最前端**。必须赶在
    //    各层 handler 之前:命令(upcase-word 之类)用原生 setter 写 value 那一下会把
    //    marked text 一起固化进去,那正是 `HELLO¨` 的来历。晚一步就来不及。
    //    这里**不** preventDefault —— 命令还要照跑,我们只摘输入上下文。
    window.addEventListener('keydown', onDeadKey, true)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onDeadKey, true)
    }
  }, [])
}
