// 快捷键提示面板(emacs 的 which-key)。
//
// 按一下前缀键 ⌥M 进入等待态 → **手停住不动**约 0.4 秒 → 这块浮出来,列出接下来能按什么。
// 按得快的人一辈子看不到它 —— 那正是它该有的样子:它是给「按下 ⌥M 之后卡住了」的那一刻
// 准备的,不是给每一次操作加一道弹窗。
//
// 等待态本身住在**主进程**(shared/leader.ts 判断、main/leader.ts 状态、main/index.ts 路由)——
// 焦点落在原生预览视图里时渲染层一个键盘事件都收不到。这里只管两件事:什么时候把面板画出来,
// 以及画成什么样。
//
// ── 这一格状态**故意不放进 React state** ─────────────────────────────────────
// 理由整段写在 tab-numbers.tsx 的 useHotNumberFamily 上面,不抄一遍,只记结论:那格状态曾经
// 住在 App 的 useState 里,于是**每按一次修饰键整棵 App 树重渲染一次**,还当过「秘书回答
// 复制不了」那个 bug 的引信(重渲染重写 innerHTML、把选区折叠掉,而最容易撞上的一次正是
// 你按下 ⌘C 的那个 ⌘)。
//
// 前缀键的处境**更糟一档**:标签编号至少是「按住才亮」,而 leader 是「按一下进、再按一下出」——
// 一次完整的 ⌥M T 会产生**两次**状态翻转,放进 App 就是两次全树重渲染。
// which-key.test.tsx 里有一条专门盯着这件事的断言(★ App 不重渲染)。

import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { buildLeaderView, type LeaderSignal, type LeaderView } from '../../shared/keybinds'
import { BARE_MOD, LEADER_GROUPS, leaderCrumbs } from '../../shared/leader'
// ⚠️ 2026-08-16 这儿曾 import `kbRef`(当前生效键位):参考组要拿它查每个动作的直接键。
//    参考组撤了之后,面板要画的东西**全部**来自主进程那条 LeaderSignal —— 面板不再需要
//    知道键位表长什么样,这是个好信号(它本来就只该回答"接下来按什么")。
import { message } from './echo'
import { composingKey } from './leader-ime'
import { pressingForCommand } from './prefix-arg'
import { formatLeaderPath, formatLeaderStep, formatSignature, PopoverPortal } from './ui-shared'

export type LeaderPlacement = 'bar' | 'top' | 'card' | 'center'

export const LEADER_PLACEMENT_OPTIONS: Array<{ id: LeaderPlacement; name: string }> = [
  { id: 'bar', name: '底部横条' },
  { id: 'top', name: '顶部横条' },
  { id: 'card', name: '右下角' },
  { id: 'center', name: '屏幕中央' }
]

export const LEADER_DELAY_MIN = 0
export const LEADER_DELAY_MAX = 2000
/**
 * 停多久才弹(ms)。
 *
 * emacs 默认 1.0s 是给终端的,GUI 里 1 秒读作「是不是卡住了」;练熟的和弦在 250ms 以内就按完了。
 * 400 正好落在「已经会了,别烦我」和「怎么还没反应」之间。
 */
export const LEADER_DELAY_DEFAULT = 400

const PLACEMENTS = new Set<string>(LEADER_PLACEMENT_OPTIONS.map((o) => o.id))
const DELAY_KEY = 'selena.leaderDelayMs'
const PLACE_KEY = 'selena.leaderPlacement'

export interface LeaderPrefs {
  delayMs: number
  placement: LeaderPlacement
}

function clampDelay(v: number): number {
  if (!Number.isFinite(v)) return LEADER_DELAY_DEFAULT
  return Math.min(LEADER_DELAY_MAX, Math.max(LEADER_DELAY_MIN, Math.round(v)))
}

/** 读盘上的偏好 —— 模块加载时读一次,之后都在内存里。 */
function loadLeaderPrefs(): LeaderPrefs {
  let delayMs = LEADER_DELAY_DEFAULT
  let placement: LeaderPlacement = 'bar'
  try {
    const raw = localStorage.getItem(DELAY_KEY)
    if (raw !== null) delayMs = clampDelay(Number(raw))
    const p = localStorage.getItem(PLACE_KEY)
    if (p && PLACEMENTS.has(p)) placement = p as LeaderPlacement
  } catch {
    /* private mode / quota —— 用默认值,这一会话照常能用 */
  }
  return { delayMs, placement }
}

// ── 两格模块级状态 + 订阅(见文件头那段)─────────────────────────────────────

/**
 * 面板此刻该画什么。`null` = 不画。
 *
 * ⚠️ 存的是**已经建好的** view 对象,不是原始信号:getSnapshot 必须返回**稳定引用**,在里面
 * 现建一个对象会让 React 抛 "The result of getSnapshot should be cached" 并陷进死循环。
 */
let shown: LeaderView | null = null
/** 等待态收到信号了、但面板可能还在停顿里(见 isLeaderArmed)。刻意不进 shownSubs —— 它不改画面。 */
let armed = false
const shownSubs = new Set<() => void>()
const getShown = (): LeaderView | null => shown

/**
 * 等待态**活着没有** —— 主进程一发前缀信号它就为真,不等面板画出来(停顿那几百毫秒里
 * 1-9 一样是后续键)。
 *
 * 存在的理由只有一个(2026-08-16 补):标签编号有**两条**点亮通道 —— 主进程的
 * `shortcut:mods-family` 和渲染层自己的 keydown 监听(tab-numbers.tsx 的 ①)。主进程那条
 * 早就在 `trackMods` 里按 `leader.active` 关掉了,渲染层那条一直没关 ⇒ 在等待态里按住 ⌘
 * 编号照样亮,而那一刻的 1-9 是**后续键、不是标签号**。半道闸等于没有闸,所以把判据导出来。
 */
export const isLeaderArmed = (): boolean => armed || shown !== null
const subscribeShown = (cb: () => void): (() => void) => {
  shownSubs.add(cb)
  return () => {
    shownSubs.delete(cb)
  }
}
function setShown(next: LeaderView | null): void {
  if (shown === next) return
  shown = next
  for (const cb of shownSubs) cb()
}

let prefs: LeaderPrefs = loadLeaderPrefs()
const prefSubs = new Set<() => void>()
const subscribePrefs = (cb: () => void): (() => void) => {
  prefSubs.add(cb)
  return () => {
    prefSubs.delete(cb)
  }
}

export const getLeaderPrefs = (): LeaderPrefs => prefs

/** 整块替换成新对象 —— 原地改字段的话 getSnapshot 的引用永远不变,React 收不到变更信号。 */
export function setLeaderPrefs(next: LeaderPrefs): void {
  prefs = { delayMs: clampDelay(next.delayMs), placement: PLACEMENTS.has(next.placement) ? next.placement : 'bar' }
  try {
    localStorage.setItem(DELAY_KEY, String(prefs.delayMs))
    localStorage.setItem(PLACE_KEY, prefs.placement)
  } catch {
    /* ignore —— 内存里的值这一会话仍然生效 */
  }
  for (const cb of prefSubs) cb()
}

export function useLeaderPrefs(): LeaderPrefs {
  return useSyncExternalStore(subscribePrefs, getLeaderPrefs, getLeaderPrefs)
}

/** 面板该画什么。订阅它的**只有 <LeaderPanel /> 自己**。 */
function useLeaderView(): LeaderView | null {
  return useSyncExternalStore(subscribeShown, getShown, getShown)
}

/**
 * 盯住主进程的等待态,决定面板什么时候浮出来。**在 App 里调用一次**,不返回值、自己不持有
 * React state —— 所以按下前缀键不会让 App 掉一帧。
 *
 * 熄灭的**第一顺位永远是主进程的退出信号**(它管着 Esc / ⌃G、再按一次、没绑的键、失焦、超时)。
 * 底下那几道是网,不是主力:
 *  ① 窗口失焦 / 页面切走 —— 键盘焦点都不在这儿了(同 tab-numbers 的两道硬熄灭);
 *  ② mousedown 的**捕获阶段** —— 人去动鼠标了,这块提示就该让路。听 mousedown 不听 click,
 *     理由同 AnchoredPopover(被点的节点可能在 click 冒泡到 document 之前就没了);
 *  ③ 任何**非纯修饰键**的 keydown —— 真前缀键系统里,下一记非修饰键无论如何都会结束等待态。
 *     ⚠️ 它只是半张网:主进程执行动作时会 preventDefault 掉那记 keyDown,渲染层根本收不到
 *     (同一个坑 tab-numbers 头注释里记过)。所以它只兜得住主进程没吃掉的键。
 *
 * **刻意不设超时看门狗**:面板 pointer-events 是 none,用户的任何一次点击或按键都能把它熄掉,
 * 物理上卡不住;而超时会在人按下 ⌥M 停下来想事情时把面板抽走 —— 那恰恰是他最需要它的一刻。
 * (真正的安全阀在主进程,管的是「等待态吃掉裸键」那个风险,不是这块面板。)
 */
export function useLeaderPrefix(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    let pending: LeaderSignal | null = null

    const clear = (): void => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      pending = null
      armed = false
      setShown(null)
    }
    const reveal = (): void => {
      timer = null
      if (!pending) return
      // view 在这一刻建**一次**,之后原样存在模块格子里(getSnapshot 要稳定引用)。
      setShown(buildLeaderView(pending))
    }
    const onLeader = (signal: LeaderSignal | null): void => {
      if (!signal) {
        clear()
        return
      }
      pending = signal
      armed = true
      // 已经在屏上了(换了一层前缀):**立刻换内容,不重新延迟** —— 面板已经在了,再让它闪一下
      // 消失 N 毫秒又回来,是纯粹的噪音。⌃H / ? 同样不等:那一记就是「拿给我看」。
      // 连按态也不等:它会改几个裸键的意思,不当场摆出来,人不知道自己还在里面。
      if (shown || signal.full || signal.stay) {
        if (timer !== null) clearTimeout(timer)
        reveal()
        return
      }
      if (timer !== null) clearTimeout(timer)
      const delay = getLeaderPrefs().delayMs
      if (delay <= 0) {
        reveal() // 0 = 立即,别排一个 0ms 的 timer 白掉一帧
        return
      }
      timer = setTimeout(reveal, delay)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!pending && !shown) return // 常态:一次判断就返回
      if (BARE_MOD.has(e.key.toLowerCase())) return
      // 输入法吃掉的那一记也不算「下一记键」——「还没有一记真正的按键到达」。主进程那边
      // 同一条判断在 resolveLeaderKey 的分支 ①b(理由整段写在那儿),它 swallow: false,
      // 所以这记 keydown 是**真的会到这儿来**的,漏判就等于那边白判:面板照样被撤掉。
      // ⚠️ 两个条件都要:`isComposing` 在组字第一记上有时还是 false,而 `Process` 才是
      //    Chromium 对"这一记归输入法"的稳定标记(同 isearch.ts 顶上那段)。
      if (composingKey(e) || e.key === 'Process') return
      // 按住不放的自动重复不算「下一记键」—— 人正按着前缀键在读这块面板。
      // 主进程那边同一条判断在 resolveLeaderKey 的分支 ⓪(理由整段写在那儿),它会把重复的
      // 前缀键吞掉、渲染层根本收不到;这一行是给它没吞的那些键兜底,别指望它单独成立。
      if (e.repeat) return
      // 连按态里重复的那条命令替人按的:主进程还停在里面,这儿先撤了的话,点鼠标就没人去告诉它。
      if (pressingForCommand()) return
      clear()
    }
    const onMouseDown = (): void => {
      if (!pending && !shown) return
      clear()
      // 主进程看不见鼠标(before-input-event 只管键盘)—— 它那边的等待态得由我们告诉它。
      window.api.shortcuts.cancelLeader()
    }

    // 焦点进了网页预览 / 秘书那块独立的 view:窗口本身没失焦,主进程那边不知道人走了。连按态接着
    // 活着的话,在那边按的 n、d 还会被它收走,而说着「现在按 n 是下一个标签」的面板已经撤了。
    const onBlur = (): void => {
      if (pending?.stay) window.api.shortcuts.cancelLeader()
      clear()
    }

    const off = window.api.shortcuts.onLeader(onLeader)
    // 前缀后面按了一串没绑的键:主进程已经把它吞了,这儿说一声(emacs 的 `C-x C-y is undefined`)。
    const offUndefined = window.api.shortcuts.onLeaderUndefined((sequence) =>
      message(`${formatLeaderPath(sequence.split(' '), window.api.platform === 'darwin')} 没有绑定`)
    )
    window.addEventListener('blur', onBlur)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('visibilitychange', clear)
    return () => {
      off()
      offUndefined()
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('visibilitychange', clear)
      clear() // 卸载时顺带把 timer 清了
    }
  }, [])
}

/**
 * 一屏装不下时怎么分页。多列版式本来就是「填满一栏再起下一栏」,把栏高钉在装得下的那么高,
 * 多出来的栏就往右边排出去 —— 一页正好是整数栏,翻页是把那一排往左挪一整页的宽,一行都不会
 * 被劈开。返回此刻是第几页、一共几页(都装得下就是 1 / 1)。
 */
function layPages(cols: HTMLElement, turned: number): { at: number; of: number } {
  cols.style.height = ''
  cols.style.transform = ''
  if (cols.scrollHeight <= cols.clientHeight + 1) return { at: 1, of: 1 }
  cols.style.height = `${cols.clientHeight}px`
  const gap = parseFloat(getComputedStyle(cols).columnGap) || 0
  const step = cols.clientWidth + gap
  // 减的那一点是给取整留的:量出来的宽度是整数,正好装满时别因为半个像素多数一页。
  const of = Math.max(1, Math.ceil((cols.scrollWidth + gap) / step - 0.02))
  const at = ((turned % of) + of) % of
  if (at) cols.style.transform = `translateX(${-at * step}px)`
  return { at: at + 1, of }
}

/** 顶部那一档贴在标题栏**下面**:盖住标题栏就连窗口的红绿灯一起盖了。它没有固定高度,现量。 */
const titlebarBottom = (): number => document.querySelector('.titlebar')?.getBoundingClientRect().bottom ?? 0

/** 翻页键此刻写哪一对:⌃N / ⌃P 里有一个在这一层绑着命令,就写另外那一对(见 LEADER_PAGE_KEYS)。 */
const pageKeys = (v: LeaderView): readonly string[] =>
  v.groups.some((g) => g.rows.some((r) => /^ctrl\+[np]( |$)/.test(r.sig))) ? ['pagedown', 'pageup'] : ['ctrl+n', 'ctrl+p']

const hasGroup = (v: LeaderView): boolean => v.groups.some((g) => g.rows.some((r) => r.group))
const liveCount = (v: LeaderView): number => v.groups.find((g) => g.tone === 'live')?.rows.length ?? 0

/**
 * 提示面板。**没有 props** —— 该画什么是它自己订阅的(见文件头);包一层 memo,于是 App 每次
 * 渲染它连渲染函数都不进(空 props 恒等浅比较相等)。
 *
 * 必须 portal 到 body:壁纸模式给面板加了 backdrop-filter,那让它成为 position:fixed 的
 * 包含块**和**层叠上下文 —— 不 portal 的话「底部横条」会贴在某块 pane 的底边而不是窗口底边,
 * z-index 再高也压不过秘书抽屉(实测数字与理由在 ui-shared.tsx 顶部)。
 */
export const LeaderPanel = memo(function LeaderPanel(): React.JSX.Element {
  const view = useLeaderView()
  const { placement } = useLeaderPrefs()
  // 全摊开时一行是一条命令,一屏常常装不下,而面板不能滚(纪律见 styles.css)—— 装没装下量过才知道。
  const cols = useRef<HTMLDivElement>(null)
  const [pages, setPages] = useState({ at: 1, of: 1 })
  useLayoutEffect(() => {
    if (cols.current) setPages(layPages(cols.current, view?.page ?? 0))
  }, [view, placement])
  const mac = window.api.platform === 'darwin'
  // 抬头那一串「我是怎么走到这儿的」。**两种画法,别合并**:
  //   · 抬头那一记是前缀键本身,一个完整签名(`alt+m`)—— 走 formatSignature,⌥ 要画出来。
  //   · 后面每一记是**前缀路径的一段** —— 走 formatLeaderStep,那儿 `g` 和 `shift+g`
  //     必须画成 `g` 和 `G`(不然大小写敏感在界面上看不出来)。
  //
  // 抬头是 ⌥M 还是 ⌃X,由 leaderCrumbs 说了算(2026-08-17 加的第二个前缀根):`C-x` 那棵树
  // 的 path 里带着根本身,直接摆出来会读成「⌥M ⌃X」—— 两个入口叠在一起,像是真要连按。
  const crumbs = view ? leaderCrumbs(view.prefix, view.path) : null
  const steps = crumbs
    ? [formatSignature(crumbs.head, mac), ...crumbs.rest.map((s) => formatLeaderStep(s, mac))]
    : []
  // 读屏那一句仍然要一段连读的文本 —— 一串 `<span class="kbd">` 念出来是逐字母的噪音。
  const crumb = steps.join(' ')
  // 此刻这一层的**名字**(`⌥M w …` 的那个 w 是「面板」组)。顶层没有名字。
  // 它答的是「我按到的是不是我想要的那一组」—— 上一层面板上写的是 `+面板`,这儿写「面板」,
  // 两处对得上,人才敢确认自己没按错。查不到就不写(兜底恒是那一记键本身,而键已经画在左边了)。
  const here = view && view.path.length > 0 ? (LEADER_GROUPS[view.path.join(' ')] ?? '') : ''
  return (
    <PopoverPortal>
      {/*
        读屏那一路:面板本体整块 aria-hidden(二十几行键帽念出来是灾难,同 TabNum 的做法),
        真正报出去的是这一句一行的摘要。role="status" 的元素必须**一直在 DOM 里**才可靠播报,
        等到要念的时候才插进去多数读屏根本不播 —— 所以它常驻,平时是空串。
        不用 role="dialog":它不是模态、不接焦点、AT 也关不掉它。
      */}
      <span className="whichkey__sr" role="status">
        {!view
          ? ''
          : view.stay
            ? `${view.stay},连着按,${liveCount(view)} 个键可按`
            : `前缀 ${crumb},${liveCount(view)} 个后续键可按`}
      </span>
      {view && (
        // 全摊开时一律用整宽的横条:行数是平时的好几倍,那两种小卡要翻好多页。
        <div
          className={`whichkey whichkey--${view.full && placement !== 'top' ? 'bar' : placement}`}
          style={placement === 'top' ? { top: titlebarBottom() } : undefined}
          aria-hidden="true"
        >
          <div className={`whichkey__box${view.full ? ' is-full' : ''}`}>
            <div className="whichkey__head">
              {/*
                抬头把**已经按过的那几记**原样摆出来 —— 深一层之后「我是怎么走到这儿的」是
                用户唯一会问的问题。2026-08-16 从一行文本(`⌥M w …`)改成**键帽序列**:
                下面每一行都是键帽,抬头也是键帽,同一样东西才长同一个样;末尾那个 ▌ 是
                「等着下一记」,比省略号更明确(省略号也读得成"后面还有内容没显示")。
                `.whichkey__prefix` 这个类名留着 —— 探针和组件测都按它取整条面包屑的文本。
              */}
              <span className="whichkey__prefix">
                {/* 连按态是「已经做了、还能接着来」,不是「走到半路」—— 不摆走过的那几记。 */}
                {!view.stay && steps.map((s, i) => (
                  <span className="whichkey__crumb" key={`${i}:${s}`}>
                    <span className="whichkey__cap kbd">{s}</span>
                    <span className="whichkey__sep" aria-hidden="true">
                      ›
                    </span>
                  </span>
                ))}
                <span className="whichkey__caret">▌</span>
                {view.stay ? (
                  <span className="whichkey__here">{view.stay} · 接着按</span>
                ) : (
                  here && <span className="whichkey__here">{here}</span>
                )}
              </span>
              {/* 出口。深一层才画 ⌫ —— 顶层(⌥M / ⌃X 刚按完)没有"上一层"可退。
                  ⌃H 只在它有用时画:底下还有组,或者这一屏没列全。摊开之后留一句「已全部摊开」——
                  没有组的那一层按下去内容一个字都不变,没这句就是"按了没反应"。 */}
              <span className="whichkey__esc">
                {view.full ? (
                  pages.of > 1 ? (
                    <>
                      第 {pages.at} / {pages.of} 页{' '}
                      {pageKeys(view).map((s) => (
                        <span className="kbd kbd--wide" key={s}>
                          {formatSignature(s, mac)}
                        </span>
                      ))}{' '}
                      翻页 ·{' '}
                    </>
                  ) : (
                    <>已全部摊开 · </>
                  )
                ) : (
                  (hasGroup(view) || pages.of > 1) && (
                    <>
                      {pages.of > 1 && '没列全 · '}
                      <span className="kbd kbd--wide">{formatSignature('ctrl+h', mac)}</span> 全部摊开 ·{' '}
                    </>
                  )
                )}
                {!!crumbs?.rest.length && (
                  <>
                    <span className="kbd kbd--wide">⌫</span> 退一层 ·{' '}
                  </>
                )}
                {view.stay && <>按别的键照常执行 · </>}
                <span className="kbd kbd--wide">Esc</span> {view.stay ? '退出' : '取消'}
              </span>
            </div>
            {/*
              ⚠️ **组标题不画**(2026-08-16):面板现在恒是一组(见 shared/keybinds 的
              buildLeaderView),而一个独占整块面板的组,标题是纯废行 —— 它上面那行面包屑
              已经说清了这是哪一层。标题字段本身留着,读屏那句摘要在用。
            */}
            <div className="whichkey__cols" ref={cols}>
              {view.groups.map((g) =>
                g.rows.map((r) => (
                  <div
                    className={`whichkey__row${r.group ? ' is-group' : ''}`}
                    key={`${r.sig}:${r.action || r.label}`}
                  >
                    {/* 全摊开时一行是一整串(`g p`),一记一个键帽;连按态里是几种按法,中间画一道斜杠。 */}
                    {r.sig.split(' ').map((s, i) => (
                      <Fragment key={i}>
                        {view.stay && i > 0 && <span className="whichkey__sep">/</span>}
                        <span className="whichkey__cap kbd kbd--live">{formatLeaderStep(s, mac)}</span>
                      </Fragment>
                    ))}
                    <span className="whichkey__name">{r.label}</span>
                  </div>
                ))
              )}
            </div>
            {/*
              撤掉参考区(直接键 / 标签编号 / 只在某处生效 / 固定不变)之后**必须**留的一句:
              全表没有消失,它在 `h b` 后面。只在顶层画 —— 深一层时用户读的是这一组里有什么,
              而那时候 `h` 已经不在手边了(要先 Esc 退回顶层)。
            */}
            {view.path.length === 0 && !view.stay && (
              <div className="whichkey__foot">
                <span className="whichkey__cap kbd">h</span>
                <span className="whichkey__cap kbd">b</span>
                <span className="whichkey__name">全部键位表(设置 → 输入 → 快捷键)</span>
              </div>
            )}
          </div>
        </div>
      )}
    </PopoverPortal>
  )
})
