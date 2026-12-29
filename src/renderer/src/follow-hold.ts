/**
 * 跟着新内容贴底的滚动区(对话、助理面板):人正往上滚的时候先别跟。
 *
 * "离底 48px 以内算贴着底"本身没错,可她正往外说话时每来一个字都要贴一次底,把人刚滚上去的那
 * 几像素写回去 —— 两个字之间攒不到 48px 就永远出不去。猛地一甩能走,轻轻往上滑等于滚不动
 * (e2e/chat-scroll-away-probe.mjs 的 A-5:一小格 10px,滚了 230px 还在原地)。
 *
 * 所以往上滚的那一阵,该贴的底先欠着:走出 48px 就是离开了,欠的作废;停手之后还在 48px 以内,
 * 就是没打算走,把欠的补上。底没动过就不补,蹭上去的几像素照旧留在那儿。
 *
 * ⚠️ 这一阵里"走出 48px"要量离**上次贴的底**多远,不能量离现在的底:新来一段字
 * 就能把底推开上百像素,人只蹭了十几像素也会被算成走了,从此不跟最新。
 */

/**
 * 滚轮停了这么久才算停手 —— 触控板没有"松手"这个事件。
 *
 * 到点了还要再等一帧:主线程一堵,计时先到,堵着的那几格滚轮和滚动要到下一帧才派发;那一帧里它们
 * 都排在 rAF 前头。
 */
const QUIET_MS = 150

/** 底离上次贴的地方(`scrollHeight - clientHeight`)动了没有。总高带小数时取整会差 1,不算。 */
export const bottomMoved = (el: HTMLElement | null, pinned: number): boolean =>
  !!el && Math.abs(el.scrollHeight - el.clientHeight - pinned) > 1

/**
 * 翻屏键滚完当场派的那一下 `scroll`,带着往哪边翻(1 往下、-1 往上)。浏览器自己派的 `isTrusted` 为真,
 * 两种分得开。
 */
export const pageScrolled = (dir: 1 | -1): Event => new CustomEvent('scroll', { detail: dir })
/** 这一下 `scroll` 是翻屏键派的:往哪边翻;不是就 0。 */
export const pageDirOf = (e: Event): 1 | -1 | 0 => (e.isTrusted ? 0 : ((e as CustomEvent<1 | -1 | null>).detail ?? 0))

const deaf = new WeakSet<Element>()
/**
 * 让这块滚动区先不认滚轮;写 `scrollTop` 照样好使。
 *
 * 只在 scroll 事件里写回去不够:触控板那种滚动由合成线程先画,写回去要晚一帧 —— 画面先冲出去几十像素,
 * 再随着惯性变小一点点缩回来。滚动条的位置给它留着,免得正文忽然变宽。
 */
export function wheelDeaf(el: HTMLElement | null, on: boolean): void {
  if (!el || deaf.has(el) === on) return
  if (on) deaf.add(el)
  else deaf.delete(el)
  el.style.overflowY = on ? 'hidden' : ''
  el.style.scrollbarGutter = on ? 'stable' : ''
}
/** 这一层能不能竖着滚。先不认滚轮的那块也算。 */
export const scrollsY = (el: Element): boolean => deaf.has(el) || /auto|scroll|overlay/.test(getComputedStyle(el).overflowY)

export interface FollowHold {
  /** 滚动区上的每一个 wheel 事件都喂进来。 */
  wheel(e: Pick<WheelEvent, 'deltaY' | 'ctrlKey' | 'timeStamp'>): void
  /** 来新内容了,该贴底:人正往上滚就先欠着。 */
  follow(): void
  /** 人正在往上滚。 */
  holding(): boolean
  /**
   * 人明确要去最底(发消息、点「回到最新」、换到另一条对话):刚才那一滚不算数了。
   * 那一阵剩下的惯性也不算 —— 触控板甩一下,事件还要接着来大半秒,只作废眼前这一格的话,
   * 下一格又握住了,人就停在半截。
   */
  drop(): void
  /**
   * `drop()` 之后那一阵惯性还没停。滚动本身拦不住,调用方这时只要还吸着,就得把它按回底上:
   * 发完消息她要过一两秒才开口,这当中没有新内容来贴底,光剩下的惯性就够滚出 48px、从此跟丢。
   */
  homing(): boolean
  /**
   * 人按了翻屏键。滚轮还没停的话,这一阵剩下的往哪边算都由这一键说了算:先前那次 `drop()` 到此为止
   * (人又要走了),逆着它的那几格惯性不当成改了主意、也不再让它滚。滚轮自己换了方向才是人改了主意,到那
   * 一格为止。
   */
  page(dir: 1 | -1): void
  /** 滚轮还没停、而这一阵里按过翻屏键:往哪边翻的。没按过、停手了、滚轮换了方向都是 0。 */
  paged(): 1 | -1 | 0
}

/**
 * 四个都要能长期拿着用(只读 ref)。
 *
 * @param stuck 此刻算不算贴着底。
 * @param pin   真去贴底。
 * @param moved 底离上次贴的地方动了没有。来一次 `follow()` 不等于有新内容:长对话往上滚会换窗口,行高的
 *              小数抖一下也会叫它,照补的话,没人说话时轻轻往上滑也次次被拉回来。
 * @param hush  滚动区从现在起认不认滚轮(`wheelDeaf`):剩下的惯性逆着刚翻的那一屏时不认。
 */
export function followHold(stuck: () => boolean, pin: () => void, moved: () => boolean, hush: (on: boolean) => void): FollowHold {
  /** 这一阵滚动还没停。 */
  let timer: ReturnType<typeof setTimeout> | undefined
  let frame = 0
  let up = false
  let owed = false
  /**
   * 这一阵剩下的都不算往上滚。发完消息正好要重画一大片,主线程一堵,后头的格晚到一两百毫秒,不能
   * 就当成"停过手又滚了"。还没 `release()` 的就是同一阵;放过了才来的,再看滚轮事件自己的时间戳。
   * ⚠️ 光看时间戳不够:堵着的那几格会并成一格、只留最新的时间,一量还是断了那么久。
   */
  let muted = false
  let paged: 1 | -1 | 0 = 0
  let last = { at: -Infinity, up: false }
  const turn = (dir: 1 | -1 | 0): void => {
    paged = dir
    hush(dir !== 0 && dir < 0 !== last.up)
  }
  const release = (): void => {
    const pay = owed && stuck() && moved()
    up = owed = false
    if (pay) pin()
  }
  return {
    wheel(e) {
      // 触控板双指捏合也走 wheel,那是缩放。斜着滑会夹进几格纯横向的,不等于不往上滚了。
      if (e.ctrlKey || !e.deltaY) return
      if (e.deltaY > 0 || (timer === undefined && e.timeStamp - last.at >= QUIET_MS)) muted = false
      if (e.deltaY < 0 !== last.up) turn(0)
      last = { at: e.timeStamp, up: e.deltaY < 0 }
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      timer = setTimeout(() => {
        frame = requestAnimationFrame(() => {
          timer = undefined
          turn(0)
          release()
        })
      }, QUIET_MS)
      if (paged ? paged > 0 : e.deltaY > 0) release()
      else up = !muted
    },
    follow() {
      if (up) owed = true
      else pin()
    },
    holding: () => up,
    drop() {
      muted ||= last.up
      turn(0)
      up = owed = false
    },
    homing: () => muted && timer !== undefined,
    page(dir) {
      if (timer === undefined) return
      muted = false
      turn(dir)
      if (dir > 0) release()
      else up = true
    },
    paged: () => paged
  }
}
