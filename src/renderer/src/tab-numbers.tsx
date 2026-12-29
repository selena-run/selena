// 标签编号 —— ⌘1-9 / ⌥1-9 / ⌘⌥1-9 早就能切标签了(main 的 routeShortcut 路由的),
// 但在界面上一个字都看不见:只有把鼠标停在标签上等 title 浮出来才知道自己是第几号。
// 这里补的就是那块「看得见」。
//
// 默认**按住修饰键 150ms 才浮现**(方案 B):平时一个像素都不占,按住 ⌘ 一会儿只有对话那一条
// 亮起金色键帽 —— 哪个键管哪条,一按就学会了。亮起的键帽是**浮层**,盖在标签左缘、不参与排版,
// 所以按住时标签宽度和位置一个像素都不变(styles.css「标签编号」块)。想要它常驻的人去设置里开
// 「始终显示标签编号」(showTabNumbers),那时是流内一格安静的灰、不带键帽底。
//
// 只有 1-9 按得出来,所以第 10 个标签起**不给编号**(位置留空)。写一个按不出来的号,
// 比不写更糟。

import { useEffect, useSyncExternalStore } from 'react'
import { directKeyAt, tabFamilyAt } from '../../shared/focus-tabs'
import { TAB_NUM_ACTION, TAB_NUM_FAMILIES, type TabNumFamily } from '../../shared/store'
import { focusLayers } from './layer-report'
import { kbRef, shortcutCaptureRef } from './ui-shared'
import { isLeaderArmed } from './which-key'

/** 三条各自编号的标签条('chat' / 'right' / 'project')。判断规则在 shared/store,
 *  主进程与渲染层共用一份 —— 两边各写一遍,用户改过键位就会一边亮一边不亮。 */
export type NumFamily = TabNumFamily

/** 编号只到 9(main 只路由 Digit1-9)。 */
export const MAX_NUMBERED = 9

/** 这一刻按住的修饰键,对应哪条标签条?读的是当前生效的键位(kbRef,含用户改过的)和焦点在哪一边。 */
const familyFor = (e: KeyboardEvent): NumFamily | null =>
  tabFamilyAt({ meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey }, kbRef.current, focusLayers())

/** 主进程推来的那个字符串是不是一族的名字(IPC 上来的值不能当然可信)。 */
const asFamily = (raw: string): NumFamily | null =>
  (TAB_NUM_FAMILIES as readonly string[]).includes(raw) ? (raw as NumFamily) : null

/**
 * ── 「此刻按住的是哪一族」这一格状态,**故意不放在 React state 里** ─────────────────
 *
 * 它曾经是 App 里的一个 useState:于是**每按一次 ⌘/⌥,整棵 App 树重渲染一次** ——
 * 标题栏、标签条、聊天记录、秘书面板全都跟着走一遍。为按一下修饰键做这么大一次功,本身就不划算。
 *
 * 更要紧的是它当过一次**引信**:2026-08-05 用户报「秘书的回答复制不了」,真凶是
 * dangerouslySetInnerHTML 会在任何一次重渲染里重写 innerHTML、把选区折叠掉(根治在
 * ui-shared 的 MarkdownView)—— 而"任何一次重渲染"里最容易撞上的一次,正是**你按下 ⌘C 的那个 ⌘**。
 * 引信拆掉,是因为「按一下修饰键 = 全应用重渲染」这件事本来就不该成立,不是因为它是根因。
 *
 * 所以改成模块级的一格值 + 订阅:只有真正画数字的那几个 <TabNum> 订阅它,别的地方一帧都不动。
 * 键盘监听仍然由 App 挂一次(useTabNumberKeys),它自己**不持有状态、不重渲染**。
 */
let hotFam: NumFamily | null = null
const hotSubs = new Set<() => void>()

/** 非 React 的读法——`project-switch.ts` 的 `jumpAndFlash` 要靠它判断"⌘⌥这两个修饰键
 *  松开了没",借用的就是这同一份"此刻按住的是哪一族"状态,不是另起一份。
 *  ⚠️ 这是**即时**的按住态,不吃下面那 150ms —— 「松开了没」晚报 150ms 就是框多赖 150ms。 */
export const getHotFam = (): NumFamily | null => hotFam
export const subscribeHotFam = (cb: () => void): (() => void) => {
  hotSubs.add(cb)
  return () => {
    hotSubs.delete(cb)
  }
}
const setHotFam = (next: NumFamily | null): void => {
  if (hotFam !== next) {
    hotFam = next
    for (const cb of hotSubs) cb()
  }
  syncShown()
}

/**
 * ── 按住 150ms 才浮现 ─────────────────────────────────────────────────────────────
 *
 * 「按住的是哪一族」(上面,即时)和「编号亮没亮」(这里,延迟)是两格状态。不延迟的话,
 * 每一次 ⌘C / ⌘V / ⌘S 那个一按就松的 ⌘ 都会让编号闪一下(用户 2026-12-11 定的 350ms,12-13 嫌慢缩到 150ms,同时去掉了淡入)。
 * 顺手按 ⌘2 的人本来就知道要几号,看不见没损失;拿不准时多按住一下就出来。
 *
 *  - 松手:**立刻**灭,同时取消还没到点的那次浮现。
 *  - 已经亮着时换了一族(⌘ → ⌘⌥):立刻换过去 —— 手一直按着,没理由再等一轮。
 *  - 等待期间按了**别的键**(⌘C、⌘V、⌘S ……):这一轮就不浮现了,直到松手。不然按住 ⌘
 *    连着 ⌘C、⌘V 超过 150ms,编号照样冒出来 —— 延迟想挡的正是这种。已经亮着就不受影响
 *    (「切完标签、手还按着 → 数字留着」那条不变式,见 useTabNumberKeys)。
 *  - **本族的 1-9 不算「别的键」**:那就是在用编号切标签,计时照走。⌘/ 把编号当场熄掉之后
 *    (主进程 clearMods),手没松接着按 ⌘1,编号要能回来 —— 算成别的键的话就成了死结,
 *    非得松手重按(e2e/shortcut-mods-probe.mjs 的 S7 守这条)。
 */
export const SHOW_DELAY_MS = 150
let shownFam: NumFamily | null = null
const shownSubs = new Set<() => void>()
let showTimer: ReturnType<typeof setTimeout> | null = null
/** 这一轮按住已经被一记非修饰键「用掉」了 —— 松手前不再浮现。 */
let suppressed = false

const setShown = (next: NumFamily | null): void => {
  if (shownFam === next) return
  shownFam = next
  for (const cb of shownSubs) cb()
}
const cancelTimer = (): void => {
  if (showTimer !== null) clearTimeout(showTimer)
  showTimer = null
}
function syncShown(): void {
  if (hotFam === null) {
    suppressed = false
    cancelTimer()
    setShown(null)
    return
  }
  if (shownFam !== null) {
    setShown(hotFam)
    return
  }
  if (suppressed || showTimer !== null) return // 到点时读的是那一刻的 hotFam,不用重排
  showTimer = setTimeout(() => {
    showTimer = null
    if (hotFam !== null && !suppressed) setShown(hotFam)
  }, SHOW_DELAY_MS)
}
/** 等待期间来了一记非修饰键:取消这一轮浮现。已经亮着的不动。 */
const consumePendingShow = (): void => {
  if (showTimer === null) return
  cancelTimer()
  suppressed = true
}

const getShownFam = (): NumFamily | null => shownFam
const subscribeShownFam = (cb: () => void): (() => void) => {
  shownSubs.add(cb)
  return () => {
    shownSubs.delete(cb)
  }
}

/** 这一刻该点亮哪条标签条(已经过了 150ms 那道)。订阅的只有 <TabNum> 自己 —— 见上面那段。 */
export function useHotNumberFamily(): NumFamily | null {
  return useSyncExternalStore(subscribeShownFam, getShownFam, getShownFam)
}

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift', 'OS', 'AltGraph', 'CapsLock', 'Fn'])

/**
 * 盯住修饰键:更新「该点亮哪条标签条」。**在 App 里调用一次**,它不返回值也不引起重渲染。
 *
 * **唯一的不变式:数字在不在,只等于「这个修饰键此刻还按着吗」。** 别的都不算理由 ——
 * 尤其「刚切完一个标签」不算:手还按着就得留着(好接着按下一个号),松手才灭。
 * (2026-12-11 起「亮」这一侧多了 150ms 的门槛,以及"等待期间按了别的键这一轮就不亮",
 *  见 SHOW_DELAY_MS;「灭」这一侧仍然是松手立刻灭。这里维护的 hotFam 本身不延迟。)
 *
 * 这条不变式有**两处**破例:
 *
 * **破例一(在主进程)**:按了 ⌘/ ⌘. ⌘W ⌘T 这类 global 快捷键之后,那记 keyDown 被
 * preventDefault 掉,于是 keyUp 从此不再派发(两侧都收不到,实测见 e2e/shortcut-mods-probe.mjs
 * 的 S6)。「松手」这个信号物理上消失了,只能由主进程当场推一次熄灭(main/index.ts 的
 * clearMods ②)。⌘/⌥+数字 那三条不在其中 —— 它们不 preventDefault。
 *
 * **破例二(两侧各一半)**:leader 等待态里一律不亮 —— 那时的 1-9 是 leader 的**后续键**,
 * 不是标签号。主进程那半在 trackMods 里(`leader.active` 时推空族),渲染层那半在下面的
 * `sync` 里(查 `isLeaderArmed()`)。**两半缺一不可**:主进程那半只管通道②,焦点在应用内时
 * 先到的是通道①。2026-08-16 之前只有主进程那一半,所以等待态里按住 ⌘ 编号照样亮。
 *
 * 于是三路信号,报的都是同一件事(此刻按住的是哪一族),谁先到都对:
 *
 *  ① **渲染层自己的 keydown/keyup**(捕获阶段挂 window,免得被 Monaco / xterm 半路吃掉)
 *     —— 本地、零 IPC 延迟,焦点在应用内时它先到。
 *  ② **主进程**(`onModsFamily`)—— 它的 before-input-event 挂在**每一个** webContents 上,
 *     所以焦点一旦进了内嵌视图(预览、应用内浏览器),按下和松开只有它看得见:渲染层那时
 *     一个键盘事件都收不到。用户报的「⌥2 切完、松手数字还挂着」根因就在这儿。
 *     **按住不放时焦点换了边**也归它推:⌘1–9 跟着焦点走(shared/focus-tabs.ts),而那一刻没有键可等。
 *  ③ **鼠标事件里的修饰键状态** —— 鼠标一动顺带核对一次。这同样是在读真实按键状态,
 *     不是"猜它该灭了"。
 *
 * 外加两道硬熄灭:窗口失焦、页面切走 —— 键盘焦点都不在这儿了,按着也不算按着。
 * 全程只读修饰键状态、不 preventDefault,所以谁都不受影响。
 */
export function useTabNumberKeys(): void {
  useEffect(() => {
    const set = setHotFam
    const clear = (): void => set(null)
    /**
     * ⚠️ leader 等待态里**一律不亮**。那一刻按下的 1-9 是 leader 的**后续键**、不是标签号 ——
     * 亮着编号等于当面撒谎:用户以为按下去会切标签,实际走的是 `⌥M 1` 这条 leader 路径。
     *
     * 这道闸主进程那半早就有了(main/index.ts 的 trackMods:`shortcutCapture || leader.active`
     * 时推空族),但通道①(渲染层自己的 keydown)从来没兑现过 —— 于是等待态里按住 ⌘ 编号照样
     * 亮。两条通道只堵一条 = 没堵,而 index.ts 那段注释在声称它堵住了。2026-08-16 补齐。
     *
     * 只关「点亮」,**不碰下面的 swallow**:等待态里的数字由 resolveLeaderKey 显式处理并
     * preventDefault,那条路自己是通的,动 swallow 只会引入回归。
     */
    const sync = (e: KeyboardEvent): void => set(isLeaderArmed() ? null : familyFor(e))
    /**
     * 「修饰键+数字」这一族的另一半:主进程已经把「切到第 N 个」发出去了,但它**故意不**
     * preventDefault —— 那样会连之后所有 keyUp 一起吃掉,松手就没人看得见(实测,见 N14)。
     * 于是拦下页面这一侧的活儿归这里:别让 ⌥2 在输入框里打出个「™」,也别让 Monaco / 终端
     * 把它当成自己的键。在**捕获阶段**就吞掉,所以谁都轮不到它;而 keyUp 照旧一路畅通。
     */
    const swallow = (e: KeyboardEvent): void => {
      if (shortcutCaptureRef.current) return // 设置里正在录这一族的键位,原样交给录制器
      if (!/^Digit[1-9]$/.test(e.code)) return
      if (!familyFor(e)) return // 修饰键组合没绑到任何一族 —— 与我们无关
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      sync(e) // 先记状态:swallow 会掐断传播,顺序不能反
      // ⌘C 这类:这一轮不浮现;本族的 1-9 除外(见 SHOW_DELAY_MS)
      const ownDigit = /^Digit[1-9]$/.test(e.code) && familyFor(e) !== null
      if (!MODIFIER_KEYS.has(e.key) && !ownDigit) consumePendingShow()
      swallow(e)
    }
    // 鼠标事件也带修饰键状态:万一某一路漏了 keyup,用户一动鼠标编号就灭 —— 不留死结。
    // 常态(没亮着)一次读取就返回:这是**每次鼠标移动**都跑的回调。
    const syncPointer = (e: MouseEvent): void => {
      if (!hotFam) return
      if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) clear()
    }
    const offMain = window.api.shortcuts.onModsFamily((fam) => set(asFamily(fam)))
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', sync, true)
    window.addEventListener('blur', clear)
    window.addEventListener('pointerdown', syncPointer, true)
    window.addEventListener('pointermove', syncPointer, true)
    document.addEventListener('visibilitychange', clear)
    return () => {
      cancelTimer()
      offMain()
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', sync, true)
      window.removeEventListener('blur', clear)
      window.removeEventListener('pointerdown', syncPointer, true)
      window.removeEventListener('pointermove', syncPointer, true)
      document.removeEventListener('visibilitychange', clear)
    }
  }, [])
}

/**
 * 一个标签上的编号槽。`i` 是这条标签条里的 0 起序号。
 *
 * 三种状态:
 *  - 熄灭:opacity 0 的浮层(常驻关 + 没按键)—— 不占位,标签该多宽还是多宽
 *  - 常驻:流内一格安静的灰(设置里开了 showTabNumbers,`is-always`)
 *  - 点亮:品牌金键帽(按住这条的修饰键满 150ms)—— 全 app 只有这一处这么用金色;
 *    常驻关时是盖在标签左缘的浮层,常驻开时就是流内那一格换了颜色
 *
 * 数字本身对读屏没意义(真正有用的是 aria-keyshortcuts,挂在标签上),所以 aria-hidden。
 *
 * 「按住的是哪一族」是它**自己订阅**的,不由上面传进来 —— 上面传的话,那格状态就得住在 App 里,
 * 于是按一下修饰键就是一次全应用重渲染(见 useHotNumberFamily 上面那段)。
 */
export function TabNum({
  i,
  fam,
  always,
  className = 'tabnum'
}: {
  i: number
  fam: NumFamily
  always: boolean
  className?: string
}): React.ReactElement | null {
  const hot = useHotNumberFamily()
  if (i >= MAX_NUMBERED) return null
  const lit = hot === fam
  // is-always:常驻档留在流内,按住才亮的那档是不占位的浮层(styles.css「标签编号」块)。
  const cls = `${className}${lit ? ' is-lit' : ''}${lit || always ? ' is-on' : ''}${always ? ' is-always' : ''}`
  return (
    <span className={cls} aria-hidden="true">
      {i + 1}
    </span>
  )
}

/**
 * 这个标签此刻的快捷键,给 aria-keyshortcuts 用(读屏会报出来)。第 10 个起、焦点在另一边时返回 undefined。
 * 形状是 W3C 那套写法(`Meta+1`),不是给人看的 ⌘1 —— 后者归 title 提示。
 */
export function tabKeyShortcut(i: number, fam: NumFamily): string | undefined {
  if (i >= MAX_NUMBERED) return undefined
  const sig = directKeyAt(TAB_NUM_ACTION[fam], kbRef.current, focusLayers())
  if (!sig.endsWith('num')) return undefined
  const mods = sig
    .slice(0, -'num'.length)
    .split('+')
    .filter(Boolean)
    .map((m) => (m === 'meta' ? 'Meta' : m === 'ctrl' ? 'Control' : m === 'alt' ? 'Alt' : 'Shift'))
  return [...mods, String(i + 1)].join('+')
}
