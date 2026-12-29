// 一行往左划,右边露出「关闭」,再点它才真关 —— iOS 列表的操作习惯。
//
// 为什么要它:那颗 `×` 原来就常驻在每一行右边,而"关掉这一段"和"点进这一段"只隔着几毫米,
// 单手滑列表时拇指擦过去就关掉了一段(用户实测:"容易误点")。左滑把这颗按钮**藏到一次
// 有意的手势后面** —— 误碰的代价从"这段没了"降到"什么都没发生"。
//
// 划过头还能**一划到底直接关**(full-swipe,同 iOS 邮件):越过阈值时那颗按钮会自己长满整行
// —— 那一下变形就是"松手就执行了"的预告。⚠️ 约束写在 `decideRowSwipe` 和 `FULL_*` 上,
// 最要紧的一条:**划得快不能替代划得远**(见 ⑦)。
//
// 七条不显然的:
//  ① **判定要等一等**。落下的头几像素方向是噪音;先看清横竖(`AXIS_MIN`),判成竖的就整段
//     作废 —— 否则每次上下滚列表都会把行拽歪一点。这条和 swipe.ts 是同一套道理。
//  ② **和「右滑返回」不打架**。那条只接 `dx > 0` 且只在有上一层时接(列表页 `back` 是
//     hidden,于是它整段不接);这条只在**行内**接,而且往左才跟手。两者的活动区间不相交。
//  ③ **同一时刻只开一行**。开第二行时第一行自己收起 —— 否则滑过一屏之后满屏都是敞开的
//     按钮,比常驻那颗更容易误点。
//  ④ **敞着的时候,点别处的第一下只用来收起**。iOS 就是这样;少了这一条,你想收起它却
//     点进了那段对话 —— 而那正是刚才想避开的误触。这一下在 **capture 阶段**吞掉,
//     行自己的 click 监听根本收不到。
//  ⑤ **划完那一下也要吞掉**。松手时浏览器还会补一个 click(落点就在标题上),不吞的话
//     "划开"和"点进去"会同时发生。⚠️ 判据是**时间窗**(`TAP_AFTER_SWIPE_MS`),不是一个
//     "下一次 click 一律吞"的旗子:补的那一下在几十毫秒内到,而人看清按钮再抬手去点
//     怎么也得两三百毫秒。第一版用旗子,于是划开之后**人真正的第一次点击被白吞了一下**
//     (真机上因为紧跟着有 touchstart 帮着清旗子看不出来,拿鼠标调这一页时当场露馅)。
//  ⑥ **吸附宽度问 DOM 要**(`offsetWidth`),CSS 改宽度手势自动跟上;拿不到(jsdom、
//     display:none)才退到 `ACT_W`。两处各写一个数迟早会对不上。
//  ⑦ **一划到底(full-swipe)只认划了多远,不认划得多快**。别的判定都是"位移**或**速度,
//     够一样就算" —— 那是给"露出一颗按钮"这种**可以反悔**的动作用的。而一划到底是当场
//     执行:让速度也能算数的话,快甩 40px 就关掉一段对话,和这次改动要修的误触是同一类
//     事故。所以它的唯一判据是"真的划过去了半行"(划得慢也算,一把甩过去也算)。
//     同理它**只在这一段是从收着的状态起手时**才算:已经敞着的时候往左推是在调整,
//     不该顺势变成执行。

/** 动作区默认宽度(px)。CSS 里的 `--crow-act-w` 是同一个数 —— 改一处要改两处。 */
export const ACT_W = 84

/** 方向判定的门槛(px):位移小于它的时候还看不出是横还是竖。 */
const AXIS_MIN = 10
/** 横向要比纵向明显这么多倍才算"横划"。 */
const AXIS_RATIO = 1.2
/** 快甩:够这么远 + 够这么快(px/ms)就按方向直接定,不看划到了哪儿。 */
const FLICK_DIST = 24
const FLICK_SPEED = 0.3
/**
 * 松手之后这么久之内的 click 算"浏览器补的",吞掉(见文件头 ⑤)。
 *
 * 补的那一下紧跟着 touchend 派发(几十毫秒内);人得先看见按钮才点得下去。
 * ⚠️ **宁短勿长**:漏掉一个补来的 click,后果只是那一行自己又收起来(难看,但点第二下就好);
 *    而窗口太长会**吃掉手快的人真正的第一次点击**,那一下人是不会知道自己被吞了的。
 *    350 试过太长 —— e2e 里"划开→点关闭"这条真路径就卡在边界上(实测间隔约 330ms)。
 */
const TAP_AFTER_SWIPE_MS = 250
/** 划过这么多**行宽**就算"一划到底"。iOS 邮件差不多也是半行。 */
const FULL_RATIO = 0.5
/**
 * 但至少要划过动作区的这么多倍才算 —— 行很窄时(窄屏、分屏)半行可能还没露全那颗按钮,
 * 那时"露出来"和"直接执行"会挤在同一段行程里,手一抖就执行了。
 */
const FULL_MIN_ACTS = 2

export type RowState = 'open' | 'closed' | 'full'

/** 一划到底的门槛(px)。行宽拿不到(jsdom)时退到"动作区的 2 倍"。 */
export function fullThreshold(rowW: number, width = ACT_W): number {
  return Math.max(rowW * FULL_RATIO, width * FULL_MIN_ACTS)
}

/**
 * 松手时这一行该敞着、收回,还是**当场执行**(一划到底)—— **纯函数,单测钉的就是它**。
 *
 * @param from  起手时这一行已经偏了多少(0 = 收着,-width = 敞着)。⚠️ 少了它,
 *              "从敞开状态往回推"就永远推不上:位置一直在半宽之外,判定恒为 open。
 * @param dx    这一段划了多远,向右为正
 * @param dt    毫秒
 * @param width 动作区宽度
 * @param fullAt 划过这么远就是"一划到底";省略 = 不给这一行开这条路
 */
export function decideRowSwipe(from: number, dx: number, dt: number, width = ACT_W, fullAt = Infinity): RowState {
  // ★ 一划到底**先判、而且只看位置**(见文件头 ⑦):它是当场执行的动作,不能让"快甩一下"
  //   够得着。也只认从收着的状态起手的那一段 —— 已经敞着时往左推是在调整,不是在下决心。
  if (from === 0 && -dx >= fullAt) return 'full'
  // 快甩优先:短促一甩的落点常常还没过半,但那一下的意思很明确。慢慢拖则看落点 ——
  // 只看速度会让慢拖失效,只看落点会让快甩失效(同 swipe.ts 那条)。
  if (dt > 0 && Math.abs(dx) >= FLICK_DIST && Math.abs(dx) / dt >= FLICK_SPEED) {
    return dx < 0 ? 'open' : 'closed'
  }
  const at = Math.min(0, Math.max(-width, from + dx))
  return -at >= width / 2 ? 'open' : 'closed'
}

export interface SwipeRows {
  /** 现在敞着的是哪一行(没有就是 null)—— 单测和调用方判断状态都问它。 */
  openRow(): HTMLElement | null
  /** 收起(不带动画地立刻归位)。列表重画前调,别让状态挂在已经不存在的节点上。 */
  reset(): void
  /** 摘掉监听。 */
  destroy(): void
}

/**
 * 把「左滑露出操作」接到 `host` 里所有的行上。
 *
 * **事件委托,只挂一次**:`host` 的内容会被整片 `innerHTML` 重画,挂在行上的监听每次都得
 * 重新接;挂在 host 上则一次到位 —— 但重画之后要 `reset()`,因为记着的那一行已经没了。
 *
 * 行的形状(两个 data 属性就是全部约定):
 * ```html
 * <div data-swipe>            <!-- 裁切容器,动作层贴在它右边 -->
 *   <div data-swipe-slide>…</div>   <!-- 跟手平移的那一层(盖住动作层) -->
 *   <div class="…__act">…</div>     <!-- 露出来的按钮 -->
 * </div>
 * ```
 */
export function wireSwipeRows(host: HTMLElement, sel = '[data-swipe]'): SwipeRows {
  /** 此刻敞着的那一行。 */
  let opened: HTMLElement | null = null
  /** 这一段手势作用在哪一行(null = 这一段不接)。 */
  let row: HTMLElement | null = null
  let from = 0
  let width = ACT_W
  /** 这一行有多宽(jsdom 里量不到 ⇒ 0)。一划到底的门槛和跟手上限都从它来。 */
  let rowW = 0
  /** 划过这么远就是"一划到底"(px)。 */
  let fullAt = Infinity
  let x0 = 0
  let y0 = 0
  let t0 = 0
  /** null = 还没判出方向;false = 判成竖的(整段作废);true = 横划,跟手中。 */
  let horiz: boolean | null = null
  /**
   * 最后一次划动是什么时候松的手(事件时间轴,0 = 还没划过)。
   * 紧跟着它的那个 click 是浏览器补的,不是人点的 —— 见 TAP_AFTER_SWIPE_MS。
   */
  let swipedAt = 0

  const slideOf = (r: HTMLElement): HTMLElement | null => r.querySelector('[data-swipe-slide]')

  /** 这一行的动作区有多宽 —— 问 DOM,拿不到才用默认值(见文件头 ⑥)。 */
  const actWidth = (r: HTMLElement): number => {
    const act = r.querySelector('[data-swipe-act]') as HTMLElement | null
    return act?.offsetWidth || ACT_W
  }

  /** 动作按钮:一划到底时"替人按下"的就是它 —— 于是两条路走的是同一段代码。 */
  const actBtn = (r: HTMLElement): HTMLElement | null =>
    r.querySelector('[data-swipe-act] button, [data-swipe-act] [role="button"]')

  const put = (r: HTMLElement, dx: number, anim: boolean): void => {
    const el = slideOf(r)
    if (!el) return
    el.style.transition = anim ? 'transform .22s cubic-bezier(.32,.72,0,1)' : 'none'
    el.style.transform = dx ? `translateX(${dx}px)` : ''
    // ⚠️ 跟手时把 transition 设成 'none' 之后**必须还原**,否则下一次吸附是瞬移。
    if (!anim) return
    host.ownerDocument.defaultView?.setTimeout(() => {
      el.style.transition = ''
    }, 240)
  }

  const shut = (anim = true): void => {
    if (!opened) return
    const r = opened
    opened = null
    r.classList.remove('is-swiped', 'is-full')
    if (anim) return put(r, 0, true)
    // 不带动画 = 列表马上要被重画/摘掉了:把 inline 样式**清干净**再走。
    // ⚠️ 不能走 `put(r, 0, false)` —— 那条会把 `transition` 留在 'none' 上,
    //    要是这个节点其实没被换掉,它的下一次吸附就是瞬移。
    const el = slideOf(r)
    if (el) {
      el.style.transition = ''
      el.style.transform = ''
    }
  }

  const openIt = (r: HTMLElement, w: number): void => {
    if (opened && opened !== r) shut()
    opened = r
    r.classList.add('is-swiped')
    r.classList.remove('is-full')
    put(r, -w, true)
  }

  /**
   * 一划到底:**替人按下那颗动作按钮** —— 于是"划到底"和"点按钮"走的是同一段代码
   * (chat-view 那边的乐观删除、失败回滚一处都不用重写)。
   *
   * ⚠️ 先让整行滑出去再按,别当场执行:立刻消失的话人分不清"我刚才划成了什么"。
   * ⚠️ 按之前要**把内部状态摆成"这一行正敞着"**:那一下 click 会经过自己的 capture 监听,
   *    不这样的话它会被当成"敞着时点了别处"而吞掉 —— 手势看着走完了,却什么都没发生。
   */
  const fire = (r: HTMLElement): void => {
    const btn = actBtn(r)
    // 这一行没有可按的动作 ⇒ 退回"敞开"。悄悄什么都不做是最坏的结局:手势明明走完了。
    if (!btn) return openIt(r, width)
    if (opened && opened !== r) shut()
    r.classList.add('is-full')
    put(r, -(rowW || width * 3), true)
    host.ownerDocument.defaultView?.setTimeout(() => {
      opened = r
      swipedAt = 0
      btn.click()
    }, 160)
  }

  const onStart = (e: TouchEvent): void => {
    row = null
    horiz = null
    if (e.touches.length !== 1) return
    const target = e.target instanceof Element ? e.target : null
    const r = target?.closest(sel) as HTMLElement | null
    if (!r || !slideOf(r)) return
    // 落在按钮上的那一下不是手势 —— 让它安安静静地当一次点击。
    if (target?.closest('[data-swipe-act]')) return
    row = r
    width = actWidth(r)
    rowW = r.offsetWidth
    fullAt = fullThreshold(rowW, width)
    // 上一段可能停在"预告要执行"的样子上(手势被打断、动作没跑成)—— 新的一段从干净的开始。
    r.classList.remove('is-full')
    // 起手时这一行已经敞着 ⇒ 这一段是"往回推",基准不是 0(见 decideRowSwipe 的 from)。
    from = r === opened ? -width : 0
    const t = e.touches[0]!
    x0 = t.clientX
    y0 = t.clientY
    t0 = e.timeStamp
  }

  const onMove = (e: TouchEvent): void => {
    if (!row || e.touches.length !== 1) return
    const t = e.touches[0]!
    const dx = t.clientX - x0
    const dy = t.clientY - y0
    if (horiz === null) {
      if (Math.abs(dx) < AXIS_MIN && Math.abs(dy) < AXIS_MIN) return
      horiz = Math.abs(dx) > Math.abs(dy) * AXIS_RATIO
      if (!horiz) {
        // 判成竖的:**当场松手**,让浏览器接着滚列表(这一段里再也不看它)。
        row = null
        return
      }
    }
    // 跟手期间拦住页面自己的滚动,否则会一边横移一边上下窜。
    if (e.cancelable) e.preventDefault()
    // 跟手能一直划到整行让开 —— 一划到底要划过半行,夹在 84px 上就永远够不着那个门槛。
    put(row, Math.min(0, Math.max(-Math.max(rowW, width), from + dx)), false)
    // ★ 越过门槛就把按钮撑满整行(CSS 的 `.is-full`)。**这一下变形就是"松手即执行"的预告**
    //   —— 少了它,一划到底和普通划开在手指底下长得一模一样,而两者的后果差着一段对话。
    row.classList.toggle('is-full', from === 0 && -dx >= fullAt)
  }

  const onEnd = (e: TouchEvent): void => {
    const r = row
    row = null
    if (!r || !horiz) return
    horiz = null
    // 这一段是**划**过的(不是点)—— 紧跟着补来的那个 click 要吞掉。
    swipedAt = e.timeStamp
    const t = e.changedTouches[0]
    const dx = t ? t.clientX - x0 : 0
    const st = decideRowSwipe(from, dx, e.timeStamp - t0, width, fullAt)
    if (st === 'full') fire(r)
    else if (st === 'open') openIt(r, width)
    else if (r === opened) shut()
    else put(r, 0, true)
  }

  const onCancel = (): void => {
    if (row && horiz) {
      row.classList.remove('is-full')
      put(row, opened === row ? -width : 0, true)
    }
    row = null
    horiz = null
  }

  /**
   * capture 阶段:该吞的两种点击在这儿吞掉 —— 行自己的监听在冒泡阶段,收不到这一下。
   *  · 刚划完那一下(浏览器补的);
   *  · 敞着的时候点在别处(第一下只用来收起)。
   */
  const onClick = (e: MouseEvent): void => {
    const target = e.target instanceof Element ? e.target : null
    // 紧跟着松手那一下 = 浏览器补的,不是人点的。⚠️ 只吞它,**并且不动敞开状态** ——
    // 划开之后紧接着又自己收起来,人会以为"这一划没生效"。
    if (swipedAt && e.timeStamp - swipedAt < TAP_AFTER_SWIPE_MS) {
      swipedAt = 0
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (!opened) return
    // 点的正是敞出来的那颗按钮 ⇒ 放行(这一下就是"我要关")。
    if (target?.closest('[data-swipe-act]')?.closest(sel) === opened) return
    e.preventDefault()
    e.stopPropagation()
    shut()
  }

  host.addEventListener('touchstart', onStart, { passive: true })
  // ⚠️ `passive: false` 是必需的 —— 跟手时要 preventDefault 压住列表滚动,
  //    passive 的监听里那一句会被忽略(而且控制台会警告)。
  host.addEventListener('touchmove', onMove, { passive: false })
  host.addEventListener('touchend', onEnd, { passive: true })
  host.addEventListener('touchcancel', onCancel, { passive: true })
  host.addEventListener('click', onClick, true)

  return {
    openRow: () => opened,
    reset: () => {
      shut(false)
      row = null
      horiz = null
      swipedAt = 0
    },
    destroy: () => {
      host.removeEventListener('touchstart', onStart)
      host.removeEventListener('touchmove', onMove)
      host.removeEventListener('touchend', onEnd)
      host.removeEventListener('touchcancel', onCancel)
      host.removeEventListener('click', onClick, true)
      shut(false)
    },
  }
}
