// 动效的共用件:读时长、判"该不该动"、给条件渲染的浮层补一段退场。
//
// 为什么单独一个文件而不是塞进 ui-shared:这几件东西的共同点是**它们都得跟 CSS 对齐**
// —— 时长的唯一那口时钟在 styles.css 的 `--dur-*`,"该不该动"的判据要和
// `:root[data-motion]` 逐条对上。放一起才看得出这层耦合。
//
// ⚠️ 秘书面板(butler)**不用这里的 `useLeave`/`cssMs`/token 化 CSS**,它有自己那一套
//    (`useButler.ts` 的 `useButlerLeave` / `butlerLeaveMs`、`--butler-morph-*` /
//    `--butler-leave-*`)。2026-08-14 用户把那块划为禁区:它的动效是逐帧调出来的
//    (判据见 `e2e/butler-morph-probe.mjs` 的 MJ/REV/STALL/GAP),不许顺手重构。所以这里的
//    `useLeave` 和那边的 `useButlerLeave` 是**两份近似代码** —— 那是刻意付的代价,不是没看见。
//    要不要合并由用户定。
//
// ⚠️ 但「该不该动」这一个布尔判据是共用的:`prefersStill()` 2026-09-02 起也被 `useButlerLeave`
//    /`useVinePhysics`(butler-hanger.tsx)/ WAAPI 高度形变(settings.tsx)拿去判「要不要进
//    退场态 / 要不要起摆 / 要不要跑高度动画」—— 秘书那套自己的动画照旧不接 CSS token,但
//    「起不起跑」这个开关现在和应用内 设置 → 外观 → 动效 三档一致了(此前只认系统的
//    「减弱动态效果」,漏了这个开关,是用户报的 bug)。

import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/**
 * 读一个 CSS 时长变量,单位一律换算成 ms。读不到返回 0。
 *
 * ⚠️ 返回 0 的语义是「**不要动画**」而不是「用个默认值」—— 这条照抄 `butlerLeaveMs`
 *    (`useButler.ts:164`)的取舍并且理由相同:定时器比动画短会把动画切掉,长了会让一张
 *    点不动的浮层多赖一会儿。猜一个数出来,两边迟早分叉;返回 0 则是"这一档没有退场",
 *    行为是确定的。
 *
 * ⚠️⚠️ **读数是缓存的,不许改回每次现读。** `getComputedStyle(...).getPropertyValue` 发生在
 *    React 提交之后的 layout effect 里(useFlip / useArrival / usePanels…),那一刻 DOM 刚被
 *    改过,这一读会逼浏览器**当场把整页排完**。2026-12-21 切项目的 trace:4.4 万元素的页面上
 *    这一行触发了 3 次整页强制重排,每次约 1s(Layout 的触发栈就是 cssMs),合计 3.3s 主线程
 *    堵死。见 `durCacheKey` 的失效条件。
 */
export function cssMs(name: string): number {
  const key = durCacheKey()
  if (key !== durKey) {
    durKey = key
    durCache.clear()
  }
  const hit = durCache.get(name)
  if (hit !== undefined) return hit
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const parsed = raw.endsWith('ms') ? parseFloat(raw) : parseFloat(raw) * 1000
  const ms = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  durCache.set(name, ms)
  return ms
}

const durCache = new Map<string, number>()
let durKey = ''
/** `<head>` 里样式表的代数:增删 `<style>`/`<link>`、改 `<style>` 的文本都 +1。 */
let sheetGen = 0
let sheetWatch: MutationObserver | null = null

/**
 * `--dur-*` 的值能从哪里变,缓存就从哪里失效 —— 两条,一条同步一条异步:
 *
 *   · **`<html>` 上的属性**(同步):`data-motion` 三档是今天唯一真会改时长的开关
 *     (styles.css 的 `:root[data-motion]`),顺带 `data-skin` 一类主题属性和 inline style
 *     (在 `<html>` 的 style 上直接写一个时长变量 —— 单测就是这么挂 token 的)。每次调用现拼一遍属性串 —— 读属性
 *     不碰样式/布局,几十个字符的拼接,和它要省掉的那次整页重排差着五六个数量级。同步比对的
 *     好处:改完属性**同一拍**再读就是新值,不用等观察者回调。
 *   · **`<head>` 里的样式表**(MutationObserver + `<link>` 的 load,异步):皮肤插件化之后皮肤 CSS 会在运行时
 *     注入/替换。观察者回调是微任务,所以"换皮肤的同一个同步段里立刻读"会拿到旧值 ——
 *     那最坏只是一次动画用了上一套皮的时长,而换皮本身也会改 `<html>` 的属性。
 *
 * 看不见的口子:`adoptedStyleSheets`、`insertRule` 改规则都不触发 MutationObserver。今天渲染层
 * 两样都没用;哪天谁用它们改 `--dur-*`,要在这里补一条失效。
 */
function durCacheKey(): string {
  if (!sheetWatch && typeof MutationObserver !== 'undefined' && document.head) {
    sheetWatch = new MutationObserver(() => {
      sheetGen += 1
    })
    sheetWatch.observe(document.head, { childList: true, subtree: true, characterData: true })
    // `<link rel=stylesheet>` 插进来时规则还没到,插入那一下失效后可能又缓存了旧值 ——
    // 等它加载完再失效一次。load 不冒泡,捕获阶段在 head 上收得到。
    document.head.addEventListener('load', () => (sheetGen += 1), true)
  }
  let k = String(sheetGen)
  for (const a of document.documentElement.attributes) k += `\n${a.name}=${a.value}`
  return k
}

/**
 * 「现在该不该动」—— 系统的减弱动态效果,**或**用户自己在 设置 → 外观 → 动效 里关掉了。
 *
 * ⚠️⚠️ **凡是 CSS 管不到的动画都必须自己调这个**。styles.css 开头那张全局网压的是
 *    `animation-duration` / `transition-duration`,它管不到:
 *      · `element.animate()`(WAAPI)—— 秘书那边 `settings.tsx:1352` 早就踩过并记下了;
 *      · `requestAnimationFrame` 手写的每一帧;
 *      · `scrollTo({ behavior: 'smooth' })`。
 *    忘了判的表现是"设置里关掉了动效,但这一处还在动" —— 而且**不报错**。
 *
 * ⚠️ 认不出的值(以及属性还没落上去的首帧)一律当 `full`,和 CSS 那边一致:
 *    `:root[data-motion]` 只给 `reduced` / `off` 写了规则,别的值命中不上任何一档、
 *    退回 `:root` 的基线值。两边对同一个输入必须给同一个答案,否则就是 CSS 在动、
 *    JS 以为不该动(或者反过来)。
 */
export function prefersStill(): boolean {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
  const m = document.documentElement.dataset.motion
  return m === 'reduced' || m === 'off'
}

/**
 * 「关掉」和「真的从 DOM 里消失」之间的那一小段 —— 给 `{open && <Overlay/>}` 这类
 * 条件渲染的浮层补一段退场。
 *
 * 用法(三态,`mounted = shown || leaving`):
 * ```tsx
 * const leaving = useLeave(open, '--dur-2')
 * if (!open && !leaving) return null
 * return <div className={`scratch${leaving ? ' is-leaving' : ''}`}>…</div>
 * ```
 *
 * ⚠️⚠️ **必须是 `useLayoutEffect`,不能是 `useEffect`** —— 这条是逐帧探针当场抓到的,
 *    原始记录在 `useButler.ts:189-193`:用 `useEffect` 的话,`shown` 落下的那一次渲染会先
 *    按"已经关了"的样子(`display:none` / `return null`)**画出一帧**,effect 之后才翻成
 *    `is-leaving`。于是退场变成"先整块消失一帧、再冒出来淡掉",比没有退场更难看。
 *    layout effect 在绘制**之前**跑完,类名直接从常态走到 `is-leaving`。
 *
 * ⚠️ 少动效档下**直接不进退场态**(而不是"进了但时长为 0"):那一档 `--dur-*` 是 0ms,
 *    真进了就是"浮层原样停在屏幕上 0ms 再瞬间消失" —— 多一次无谓的重渲染,还可能闪。
 *
 * ⚠️ 退场期间那一层已经**点不动了**(它在演消失),所以调用方的 CSS 要给 `.is-leaving`
 *    配上 `pointer-events: none`,否则鼠标会打在一层看得见、按下去没反应的东西上。
 */
export function useLeave(shown: boolean, durVar: string): boolean {
  const [leaving, setLeaving] = useState(false)
  /** 上一次的 `shown` —— 首次挂载时就是 false,不能把"从来没开过"当成"刚关上"。 */
  const wasShown = useRef(shown)
  useLayoutEffect(() => {
    const was = wasShown.current
    wasShown.current = shown
    // 又开了(包括退场演到一半就再点一次):立刻退出退场态,入场动画照常从头跑。
    if (shown) {
      setLeaving(false)
      return
    }
    if (!was) return
    if (prefersStill()) return
    const ms = cssMs(durVar)
    if (!ms) return
    setLeaving(true)
    const id = window.setTimeout(() => setLeaving(false), ms)
    return () => window.clearTimeout(id)
  }, [shown, durVar])
  /**
   * ⚠️⚠️ **`shown` 落下的那一次渲染就得报 true**,不能等上面那个 layout effect 翻 state ——
   * 同 `useLeaving` 底下那段(同一个坑,那边先修了)。等 effect 的话那一次提交里
   * `shown || leaving` 两头都是假,layout effect 再同步补一次渲染把它翻回真:
   *  · 条件渲染型(`{(open || leaving) && <X/>}`)**卸载再重挂**一个新实例,挂载期的
   *    focus() 把刚还回去的焦点抢走(2026-09-21 草稿纸,当时是在调用点逐处补 `if (leaving)`);
   *  · 常驻型(待办 `active={tasksOpen || tasksLeaving}`)的 `active` 假→真**回弹一次**,
   *    「刚打开就把焦点停到清单上」那个 effect 又跑一遍,把 App 刚还给输入框的焦点拽回
   *    清单,0.18s 后层藏起来,焦点掉 body(2026-12-18 `⌥M a a` 探针抓到;普通 Esc 关待办同病)。
   * 两条都不画到屏幕上(layout effect 在绘制前),只有焦点/挂载这类副作用看得见。
   * `wasShown` 只在 layout effect 里改,所以这一次渲染读到的还是"上一次开着"。
   */
  const closingNow = wasShown.current && !shown && !prefersStill() && cssMs(durVar) > 0
  return leaving || closingNow
}

/**
 * `useLeave` 的**带数据版** —— 给 `{thing && <C thing={thing}/>}` 这种"开关和内容是同一个
 * 状态"的浮层用。
 *
 * 为什么需要它:光有 `leaving` 标志不够。`thing` 一变 null,组件手上就没有可画的东西了 ——
 * 灯箱要淡出,可它已经不知道该显示哪张图。所以退场期间得把**最后那份非空值**留住。
 *
 * ```tsx
 * const { held: img, leaving } = useLeaving(lightbox, '--dur-2')
 * {img && <Lightbox image={img} leaving={leaving} onClose={() => setLightbox(null)} />}
 * ```
 *
 * ⚠️ 演完之后要**放手**(把 held 置空)。留着的可能是一整张图片的 data URL,没理由为了一个
 *    已经不在屏幕上的东西一直占着。
 */
export function useLeaving<T>(value: T | null | undefined, durVar: string): { held: T | null; leaving: boolean } {
  const [leaving, setLeaving] = useState(false)
  const [held, setHeld] = useState<T | null>(value ?? null)
  const prev = useRef<T | null>(value ?? null)

  useLayoutEffect(() => {
    const was = prev.current
    prev.current = value ?? null
    if (value != null) {
      setHeld(value)
      setLeaving(false)
      return
    }
    // 本来就是关着的 —— 不算"刚关上"。
    if (was == null) {
      setHeld(null)
      setLeaving(false)
      return
    }
    const ms = cssMs(durVar)
    if (prefersStill() || !ms) {
      setHeld(null)
      setLeaving(false)
      return
    }
    // ⚠️ 这里**只动 leaving,不动 held** —— held 保持着旧值,那正是退场期间要画的东西。
    setLeaving(true)
    const id = window.setTimeout(() => {
      setLeaving(false)
      setHeld(null) // 演完放手:留着的可能是一整张图片。
    }, ms)
    return () => window.clearTimeout(id)
  }, [value, durVar])

  /**
   * ⚠️⚠️ 渲染期**优先用活的 `value`**、`held` 只做退场期间的后备 —— 不能反过来写成
   * `held ?? value`,也不能让"要不要渲染"这件事去问 `leaving`。
   *
   * 踩过(被本文件的单测当场抓到):第一版是 `value ?? (leaving ? last.current : null)`。
   * `value` 变 null 的**那一次渲染** `leaving` 还是 false(它要等 layout effect 才翻),
   * 于是这一下算出来是 null ⇒ 子组件**卸载了再重挂**。layout effect 在绘制前跑完,所以
   * 屏幕上看不见这一帧,但卸载重挂是真的:入场动画重播一遍、里面的焦点和输入状态全丢。
   * 现在这个写法在那一次渲染里 `value` 是 null 而 `held` 还是旧值,节点原地不动。
   */
  return { held: value ?? held, leaving }
}

/**
 * FLIP —— 让**因为别人增删而挪了位置**的那些行/格子滑过去,而不是瞬移。
 *
 * 用法:容器挂这里返回的 ref,每个要动的孩子挂 `data-flip="<稳定 id>"`。
 * ```tsx
 * const flip = useFlip<HTMLDivElement>(tabs.map((t) => t.id).join())
 * <div className="tabbar" ref={flip}>{tabs.map((t) => <div key={t.id} data-flip={t.id}>…</div>)}</div>
 * ```
 *
 * 走的是计划里的**路线 C(WAAPI)**:Invert 那一步要"同一帧量完→设 transform→下一帧清掉",
 * 用类名切换得手动强制一次 reflow;`element.animate(..., { fill: 'none' })` 一步到位、
 * 跑完自动把元素交还给 CSS。这套经验直接借 `settings.tsx` 那处秘书高度 morph(**只借写法,
 * 不碰那段代码** —— 它在禁区里)。
 *
 * ⚠️⚠️ **只动 transform**。这不只是"合成器属性更省":`App.tsx` 记过一次事故 —— 标签上那颗
 *    `.tabnum` 做宽度动画,把"切项目后自动滚到当前标签"的落点算差了 **114px**。FLIP 只写
 *    transform,元素的 `offsetLeft` / `scrollWidth` 一个都不变,那套自动滚动读到的仍是终点
 *    布局。换句话说:这里能和自动滚动共存,靠的就是不碰布局。
 *
 * ⚠️⚠️ **WAAPI 不吃 CSS 那张全局网** —— `:root[data-motion]` 压的是 CSS 的
 *    `animation-duration` / `transition-duration`,`element.animate()` 完全绕开它。所以这里
 *    必须自己判 `prefersStill()`(理由和出处见它的注释)。
 *
 * ⚠️ 只有**上一轮见过**的元素才会动:新加进来的没有旧位置,让它直接出现在终点(它的入场
 *    该由它自己的 CSS 管);被删掉的元素已经不在 DOM 里,FLIP 追不上它 —— 这是 FLIP 的固有
 *    边界,不是漏做。
 *
 * ⚠️⚠️ 量的是 **`offsetLeft/offsetTop`,不是 `getBoundingClientRect()`** —— 后者是**视口**
 *    坐标,会把容器自己的滚动算进差值里。项目标签条那条是会滚的,而且切项目时
 *    `reveal()` 正在跑一段 `behavior: 'smooth'`:用视口坐标的话 FLIP 会把那段滚动也
 *    "撤销"一遍,两边对着拉。offset 系是相对 offsetParent 的,滚动多少都不变。
 *
 * @param key 变了才重新量。传一串能代表"这个列表现在长什么样"的东西(通常是 id 拼起来)。
 * @param durVar 时长取哪支 CSS 变量。默认 `--dur-2`;**两条标签条传 `--dur-3`** —— 它们同一帧
 *   里还有一块滑动指示条在跑(`useTabIndicator`,那边写死 `--dur-3`),两个时钟不对齐就是
 *   "标签先到位、胶囊还在追",正是那套动效反复点名的"影子没追上"。
 */
export function useFlip<T extends HTMLElement>(key: unknown, durVar = '--dur-2'): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  /** 上一轮每个孩子的位置(offsetParent 坐标系)。只用来算差值。 */
  const last = useRef(new Map<string, { x: number; y: number }>())
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const items = box.querySelectorAll<HTMLElement>('[data-flip]')
    const now = new Map<string, { x: number; y: number }>()
    const still = prefersStill()
    const ms = still ? 0 : cssMs(durVar)
    for (const el of items) {
      const id = el.dataset.flip
      if (!id) continue
      const x = el.offsetLeft
      const y = el.offsetTop
      now.set(id, { x, y })
      if (!ms) continue
      const was = last.current.get(id)
      if (!was) continue
      const dx = was.x - x
      const dy = was.y - y
      // 半像素级的抖动不值得演一段动画(而且 fill:'none' 的动画也会挡住 hover 的即时反馈)。
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: ms,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', // = --ease-out。WAAPI 读不到 CSS 变量,只能抄一份。
        fill: 'none'
      })
    }
    last.current = now
  }, [key, durVar])
  return ref
}

/**
 * 标签条(`.tabbar`)的滑动指示条 —— 活动标签换了之后,那块高亮/强调线从旧标签的矩形
 * **滑**到新标签的矩形,而不是瞬间切换。手法和上面 `useSegIndicator` 同源(量
 * `offsetLeft/Top/Width/Height`、写成 CSS 变量、交给伪元素的 transition 去滑),但**不
 * 复用它的 ref/选择器**:`useSegIndicator` 认的是 `SEG_ON`(`[data-seg-on]` 或
 * `aria-pressed="true"` 之类),而右侧标签条的容器里还混着一颗真正带 `aria-pressed` 的
 * 按钮(铺满/还原,`.tabbar__max`)——直接复用会把指示条错认到那颗按钮上。这里选择器写死
 * `.tab.is-active`,不会认错,变量名也换了一套(`--tab-ind-*`),两套指示条互不干扰。
 *
 * 容器 ref **由调用方传进来**,不像 `useSegIndicator` 那样自己发一个——两条标签条本来就已经
 * 把 `.tabbar` 的 ref 喂给 `useFlip` 了,这里的 `useLayoutEffect` 只读 `.current`,不写,
 * 和 `useFlip` 共用同一个 ref 对象没有冲突,省得再拼一个 mergeRefs。
 *
 * 外观(填色块用 `::before`,强调线用 `::after`,要不要生成、长什么样)完全交给各
 * tabstyle/skin 自己在 CSS 里定,见 styles.css「标签条的滑动指示条」。
 *
 * @param containerRef `.tabbar` 的 ref(通常就是 `useFlip` 返回的那个)。
 * @param activeKey 当前激活的是哪一个,变了就重新量。
 */
export function useTabIndicator(containerRef: RefObject<HTMLElement | null>, activeKey: unknown): void {
  /** 第一次量不算「滑」。挂载时指示条是**直接出现**在活动标签上的(`data-tab-ind-ready`
   *  要到第二帧才补,就是为了不让它从左上角飞一次),没有行程,也就没有下面那桩
   *  「横穿别人」要躲,不该白淡一次。 */
  const slid = useRef(false)
  /**
   * 容器节点本身当依赖 —— **ref 不是响应式的**,`ref.current` 从 null 变成节点不会触发任何
   * effect。而右侧面板那条标签条是**可收起**的(`{previewOpen && activeTab && …}`):App 第一
   * 次渲染时它根本不在 DOM 里,下面那支 effect 拿到的是 null、直接 return;等用户展开面板,
   * `activeRightKey` 没变 ⇒ effect 不重跑 ⇒ **这条标签条一辈子没被量过**。
   *   2026-09-17 真机实测(`e2e/labs/_dy-orphan-mark-probe.mjs`):展开右面板后它的
   *   `--tab-ind-x/y/w/h` 四支全是"未设",倒影皮的花橙竖条于是吃默认值 0,`translate` 算成
   *   `9px -6px` —— 一根孤零零的橙条贴在轨的左上角、还探出轨顶 6px。这正是用户报的那根。
   * 会话那条不会中招:它和 App 一起挂载,第一支 effect 就拿得到节点。
   *
   * ⚠️ 用 state 而不是"每次渲染都重量":measure() 读 `offsetLeft` 会**强制一次 layout**,
   *    而流式期间 App 每 16ms 重渲染一次,那就是每帧一次 reflow。这里每次渲染只做一次引用
   *    比较,只有节点**真的换了**(挂上/卸掉/换成另一个)才触发下面那支 effect 重跑一遍。
   */
  const [box, setBox] = useState<HTMLElement | null>(null)
  // **故意不给依赖数组**:这支 effect 的任务就是"每次渲染看一眼 ref 指向变没变"。按规则提示
  // 写成 [containerRef, box] 反而正好复原这个 bug —— ref 不是响应式的,容器从 null 变成节点时
  // 这两个依赖一个都不变,effect 不跑,后挂载的标签条又一次量不到。无脑 setState 会死循环,
  // 所以先比较、不同才设(引用比较,一次渲染一次,比 measure() 那次强制 layout 便宜得多)。
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 理由见上
  useLayoutEffect(() => {
    if (containerRef.current !== box) setBox(containerRef.current)
  })
  useLayoutEffect(() => {
    if (!box) return
    const measure = (): void => {
      const on = box.querySelector<HTMLElement>(':scope > .tab.is-active')
      if (!on) {
        // 这条标签条里一个活动标签都没有(右面板关掉最后一格预览之后就是这样:rightMode 还是
        // preview ⇒ 代码那格不 active,而 activeRightId 被写成了空)。
        // ⚠️ **把两个伪元素整个收掉**,不能只靠这里的 `--tab-ind-w: 0`:归零只对"宽度吃 w"的
        //    档位(chrome/safari/firefox/editor 的填色块)有效,而倒影皮的花橙竖条是写死的
        //    3×12px、几何完全不吃 w —— 归零拦不住它,照样画,只是回到默认坐标上去画。
        //    w 仍然归零是给那几档兜底(它们不认这个属性也不该有残留宽度)。
        box.setAttribute('data-tab-ind-none', '')
        box.style.setProperty('--tab-ind-w', '0px')
        return
      }
      // 量到 0 宽 = 这条标签条此刻**没有被排版**(祖先 display:none、面板还没展开、或者这一
      // 帧标签刚进 DOM 还没布局)。**直接不写**,让指示条停在上一次的位置 —— 写下去的后果是
      // 胶囊塌成 0 宽、倒影皮的竖条退回默认坐标,而这一轮 effect 不会再跑第二次。
      // (`useSegIndicator` 那边同一条纪律,理由也一样;下面的 ResizeObserver 在 0 ↔ N 两个
      //  方向都会响,所以重新排版时会自己量回来。)
      if (!on.offsetWidth) return
      box.removeAttribute('data-tab-ind-none')
      box.style.setProperty('--tab-ind-x', `${on.offsetLeft}px`)
      box.style.setProperty('--tab-ind-y', `${on.offsetTop}px`)
      box.style.setProperty('--tab-ind-w', `${on.offsetWidth}px`)
      box.style.setProperty('--tab-ind-h', `${on.offsetHeight}px`)
      if (!box.hasAttribute('data-tab-ind-ready')) {
        requestAnimationFrame(() => box.setAttribute('data-tab-ind-ready', ''))
      }
    }
    measure()
    // ── 滑行期:`data-tab-ind-moving` ──────────────────────────────────────────
    // 给「在途中」开一扇窗,让皮肤能在这段时间里把指示条**收起来**。
    //
    // 为什么需要:`.tabbar::after` 有 `z-index: 2`(见 styles.css「标签条的滑动指示条」:
    // 不给就会被 `z-index: 1` 的活动标签盖住、肉眼什么都看不见),而非活动标签是
    // `z-index: auto` —— 于是指示条从旧标签滑到新标签的**途中**,会从沿路那些标签的
    // `.tab__fav`(转圈 / 等你回答的黄点)**上面**压过去。倒影皮的花橙竖条纵向居中、
    // 高 12px,和 14px 的 fav 纵向几乎完全重叠,压上去就是一根橙棍插在转圈里。
    //   2026-09-15 实测(e2e 逐帧,t1↔t4 来回 20 趟):20 趟**全部**至少有一帧真的相交,
    //   但 519 帧里只有 20 帧(3.9%)—— 所以用户报的是"概率性重叠",实际是"每次必然
    //   发生,只是只有 4% 的帧画得出来"。ease-out 前段极快(一帧能跳 75px、整格标签
    //   直接跨过去),落在哪一格纯看帧落点,这也是为什么转圈和黄点两种他都撞见过。
    // editor/underline 两档的强调线不受影响(它们贴在标签**底边**,纵向碰不到 fav),
    // 所以这里只开窗口、不做判断,收不收由各皮自己的 CSS 决定。
    //
    // ⚠️ 只按住**半程**(`--dur-3 / 2`),不是按满。按满的话竖条要等滑动完全停下才开始
    //    淡回来,比背景填色块(`::before`)晚整整一个淡入,正好撞上这套动效反复强调的
    //    那条禁忌:"一块瞬间到位、一块还在滑,读作'影子没追上'"。半程放手,淡入的尾巴
    //    和滑行的尾巴叠在一起,读作一个动作。半程时竖条离终点只剩二十来 px,而最近的
    //    fav 还在 19px 开外(静止时竖条与同一标签 fav 的净距),这段尾巴撞不着人。
    let hold: number | undefined
    if (slid.current && !prefersStill()) {
      const ms = cssMs('--dur-3')
      if (ms) {
        box.setAttribute('data-tab-ind-moving', '')
        // 认**这一轮量到的那个 box**,不是 `containerRef.current`:要摘的就是自己挂上去
        // 的那一个,节点换了也轮不到这支 timeout 去动新的(react-hooks 那条 ref-in-cleanup
        // 警告说的也是这件事)。脱离文档树的节点上 removeAttribute 是无害的。
        hold = window.setTimeout(() => box.removeAttribute('data-tab-ind-moving'), ms / 2)
      }
    }
    slid.current = true
    // 标签条宽度变(拖宽窗口、字号变)或某个标签自己变宽(编号亮起/常驻)都要跟着重量。
    const ro = new ResizeObserver(measure)
    const watch = (): void => {
      ro.disconnect()
      ro.observe(box)
      for (const el of box.children) ro.observe(el)
    }
    watch()
    /**
     * ⚠️ 孩子是**会换的**,而这支 effect 只在 `activeKey`/`box` 变了才重跑 —— 少了这个
     * MutationObserver,「容器已经在、标签后到」那一路就没人量:存档里的 `activeTabId` 是
     * 第一帧就有的(activeKey 因此从头到尾没变过),而 `tabs` 要等 store 回来才进 DOM,于是
     * 第一次 measure 量的是一条空标签条 ⇒ 指示条停在 0 宽,**再也没有第二次**。
     * 上面那个 ResizeObserver 救不了:它 observe 的是那一刻的 `box.children` 快照,后进来的
     * 标签一个都不在名单里;`box` 自己的尺寸也可能一点没变。
     *   实测(e2e/tab-ind-click-probe.mjs 的 TI0):冷启动后 `--tab-ind-w` 量到 0px 而活动
     *   标签实际 110px —— 间歇性复现(两趟里中一趟),表现是刚起来时活动标签没有胶囊。
     * 这和 `setBox` 那段是同一类坑的两半:那边管"容器后到",这边管"孩子后到"。
     */
    const mo = new MutationObserver(() => {
      watch() // 名单要跟着换:新标签也得纳入 ResizeObserver,否则它变宽时同样没人重量
      measure()
    })
    mo.observe(box, { childList: true })
    return () => {
      ro.disconnect()
      mo.disconnect()
      if (hold !== undefined) window.clearTimeout(hold)
      // 连点标签时上一趟的窗口要立刻让位给下一趟(cleanup 先于新一轮 effect 跑),
      // 否则旧的 setTimeout 会在新一趟的半途把窗口关掉。
      box.removeAttribute('data-tab-ind-moving')
    }
  }, [activeKey, box])
}

/**
 * 「哪一格是选中的」。
 *
 * ⚠️ `data-seg-on` 只能用**属性存在**来表达,不能写 `data-seg-on={false}` —— React 只对
 *    真正的布尔属性(`disabled` 等)认 false,`data-*` 一律原样序列化,`false` 会渲染成
 *    字符串 "false",于是 `[data-seg-on]` 把每一格都选中。写法固定是
 *    `{...(on ? { 'data-seg-on': '' } : {})}`。
 */
const SEG_ON = '[data-seg-on],[aria-checked="true"],[aria-pressed="true"]'

/**
 * 分段控件的滑动指示条 —— 那块高亮从旧格子**滑**到新格子,而不是这边灭、那边亮。
 *
 * 一条 hook 管住三处(编辑器左列三档 / 待办的时间粒度 / 设置里的 `.segmented`),
 * 靠的是一份**约定**而不是一份组件:
 *   · 容器挂 `className="… seg-track"` 和这里返回的 ref;
 *   · 活动的那一格能被 `SEG_ON` 选中 —— 优先认 ARIA(`aria-checked="true"` /
 *     `aria-pressed="true"`),因为"这一格被选中了"本来就该由 ARIA 说,而这几处控件早就
 *     写了(它们是 radiogroup)。ARIA 上说不通的场合(`.tv-seg` 是 `role="group"`)才
 *     退到 `data-seg-on`;
 *   · 画高亮的是容器的 `::before`(见 styles.css「分段控件的滑动指示条」),位置尺寸由这里
 *     量出来写进 `--seg-x/y/w/h`。
 *
 * 为什么必须量:四处的格子**宽度都不等**(「文件/搜索/Git」三个字数不同)。等宽的话
 * `translateX(calc(var(--i) * 100%))` 纯 CSS 就够了,不等宽只能量。
 *
 * ⚠️ 首帧不滑:第一次落位时容器还没有 `data-seg-ready`,CSS 那边的 transition 就挂在
 *    `[data-seg-ready]` 上。少了这一步,每次这个控件挂载(切 tab、开设置)指示条都要从
 *    左边缘飞进来一次 —— 和 `usePanels` 的 `entering` 是同一类首帧问题,理由也一样:
 *    那不是用户此刻的动作,是在恢复上次的状态。
 *
 * ⚠️ 容器被 `display: none` 藏起来时量到的是 0 —— 这里**直接不写**,让指示条停在旧位置。
 *    不然"藏起来 ⇒ 塌成 0 宽 ⇒ 再显示时从左边缘长出来"。ResizeObserver 在 0 ↔ N 两个
 *    方向都会触发,所以重新显示时会自己量回来,不需要额外的 effect。
 *
 * ⚠️ 不判 `prefersStill()`:动的是 CSS transition(时长取 `--dur-2`),少动效/关动效两档
 *    在 `:root[data-motion]` 那儿已经把这口时钟压到 0 了,指示条自然退化成硬切的高亮块。
 *    这正是它比 WAAPI 好的地方 —— 白得一条 JS 分支。
 *
 * @param key 活动项的标识。变了就重新量。传 `treeMode` / `mode` / `gran` 这类值即可。
 */
export function useSegIndicator<T extends HTMLElement>(key: unknown): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const measure = (): void => {
      const on = box.querySelector<HTMLElement>(SEG_ON)
      // 一个都没选中(比如历史栏的标签过滤全清空)⇒ 收起指示条,而不是留在最后那一格上。
      if (!on || !on.offsetWidth) {
        box.style.setProperty('--seg-w', '0px')
        return
      }
      // offsetLeft/Top 是相对 offsetParent 的,而 `.seg-track` 带 `position: relative`
      // ⇒ offsetParent 就是容器本身。这条是 CSS 和这段 JS 之间的硬耦合,别把那行删了。
      box.style.setProperty('--seg-x', `${on.offsetLeft}px`)
      box.style.setProperty('--seg-y', `${on.offsetTop}px`)
      box.style.setProperty('--seg-w', `${on.offsetWidth}px`)
      box.style.setProperty('--seg-h', `${on.offsetHeight}px`)
      if (!box.hasAttribute('data-seg-ready')) {
        // 落位和"开启 transition"必须**跨一帧**:同一帧里设完 --seg-x 再加 ready,
        // 浏览器合并成一次样式计算,transition 照样会从 0 位置起跑。
        requestAnimationFrame(() => ref.current?.setAttribute('data-seg-ready', ''))
      }
    }
    measure()
    // 容器变宽变窄(侧栏拖宽、字号变、窄面板下换短文案)也要跟着量。
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    for (const el of box.children) ro.observe(el)
    return () => ro.disconnect()
  }, [key])
  return ref
}

/**
 * 憋住不演的**硬上限**(ms)。`hold` 迟迟不松开时到点照样开演。
 *
 * 为什么必须有:憋着的那段时间屏幕上是**空的** —— 旧那份在 `display` 翻转那一刻就没了,
 * 新那份又被摁在 opacity 0。落位待办正常情况下几帧就收账,可它的兜底是 **3 秒**
 * (App.tsx 那个 `bail`),而且还有几条清账路径(人自己滚了、自己发了话)没接进这个信号。
 * 没有上限的话,最坏情况是对话区白 3 秒 —— 那比不遮沉降糟得多。
 *
 * 150 的来历:常驻那条路根本不挂待办(`hold` 恒假,一帧都不憋);真憋的只有被常驻集淘汰过、
 * 正在重挂的那条,它几帧就落位。150ms 给足了余量,又短到即使真憋满也只是"顿一下"而不是
 * "白了一下"。
 */
const HOLD_CAP_MS = 150

/**
 * 「这一块刚换了内容」—— **所有大幅度的内容切换**共用的那层淡入。`key` 一变(以及挂载时
 * 就有 key)进到达态,`--dur-3` 之后自己退出。返回的是**类名**,调用方直接拼进 className。
 *
 * 为什么这类切换需要一层动画:内容换掉那一刻,新的这份往往要连着好几帧才稳得下来。以对话区
 * 为例(最早接的就是它)——
 *   ① 虚拟化是挂在 `active` 上的(chat-views.tsx 的 `virtualEligible`),切过来才开始窗口化,
 *      整个行窗口重算一遍;
 *   ② 藏着的那几份和活跃那份共用一个滚动容器,藏着时 rect 全是 0,高度缓存是空的;
 *   ③ 滚动恢复本身是个**多帧待办**,反复重试到残差 < 1px(App.tsx 的 `scrollRestoreRef`);
 *   ④ ClampBody 还会晚一拍纠偏、长胖几十像素。
 * 每一条都有各自的注释解释为什么只能是这样,跳动没法靠"算得更准"消掉,只能让它们**发生在
 * 低不透明度下**。所以这层淡入是遮沉降的,不是装饰 —— 也正因为如此它只做淡入、不做淡出:
 * 淡出会在"人已经按下切换"和"新内容出现"之间硬插一段等待,那是反效果。
 * 右侧面板(代码 / 文档 / 文件预览)换内容时是同一类问题:Monaco 要重新 layout、文件树和 git
 * 状态要复算。
 *
 * @param key 这块**现在装的是什么**。变了就演一次;传假值(null/false/空串)表示这块此刻没
 *            内容,不算到达。给活跃与否的场合传 `active && id` 即可。
 *            ⚠️ key 要能**区分内容**而不只是区分位置 —— 切项目时右侧面板还是那块 DOM,但装的
 *            是另一个项目的编辑器,所以那边的 key 里拌了 `pid`。
 * @param hold 传真表示「先别开演」——内容还在落位(比如 App.tsx 的 `scrollRestoreRef` 待办还
 *             挂着)。憋住期间挂 `is-held`,CSS 那边把动画 `paused` 在第 0 帧(= opacity 0),
 *             等它松开再继续。**最多憋 `HOLD_CAP_MS`**。
 *
 * ⚠️ 必须自己判 `prefersStill()`。CSS 那张全局网压的是时长,而这里决定的是**类名挂不挂**;
 *    少动效/关动效两档下 `--dur-3` 是 0,`cssMs` 返回 0 ⇒ 一帧都不挂。
 *
 * ⚠️ `was` 的初值是 `null` 而不是首个 `key`:这样"挂载时就已经有内容"(切到一个被常驻集淘汰
 *    过、正在重挂的会话)也算一次到达。否则那种**最需要遮**的情况反而一次都不演。
 *
 * ⚠️⚠️ 憋住只能用 `animation-play-state`,**不能**改 `animation-name`/`duration` 再改回来。
 *    CSS 的规则是这两者一变就**重新启动**动画;`play-state` 是纯粹的暂停/继续,不重头来。
 *    这条是拿逐帧探针换来的:第一版用 `animation: none` 压 `.tl` 的行动画,摘掉那一刻满屏
 *    12 行齐刷刷掉回 opacity 0 重演了一遍(整段账记在 styles.css 的 `.tl` 和「内容切出来的
 *    淡入」两处)。
 *
 * ⚠️ **淡不了的东西别接**:右侧面板的站点预览是个原生 WebContentsView,永远画在 DOM 之上
 *    (src/main/close-guard.test.ts 那条注释),页面 `opacity` 根本管不到它;而且它常驻在主
 *    进程里、切回来直接贴上,本来就没有要遮的沉降。接了只会得到"框在淡、里面的网页硬切"。
 *    那一档在 App.tsx 里显式排除。
 */
export function useArrival(key: unknown, hold = false, durVar = '--dur-3'): string {
  const [arriving, setArriving] = useState(false)
  // 憋到什么时候为止 —— 上限一到就翻假,之后 `hold` 再说什么都不听。
  const [capped, setCapped] = useState(false)
  const was = useRef<unknown>(null)
  useLayoutEffect(() => {
    const prev = was.current
    was.current = key
    // 切走(或这块此刻没内容)那一下要立刻摘掉类:留着的话下次切回来 React 复用的是同一个
    // 节点、类名没变过 ⇒ 动画不会重头演(`display:none` 只终止动画,不会重置类名)。
    if (!key) {
      setArriving(false)
      return
    }
    if (key === prev) return
    const ms = cssMs(durVar)
    if (prefersStill() || !ms) {
      setArriving(false)
      return
    }
    setArriving(true)
    setCapped(false)
    const cap = window.setTimeout(() => setCapped(true), HOLD_CAP_MS)
    return () => window.clearTimeout(cap)
  }, [key, durVar])

  const held = arriving && hold && !capped
  // 退场计时**从真正开演那一刻起算**,不是从切过来起算 —— 憋着的时候动画是暂停的,
  // 那段时间不该算进 `--dur-3` 里,否则憋多久就从淡入里白扣掉多久(憋满 150ms 的话,
  // 280ms 的淡入只剩 130ms 能演,越是需要遮的场合遮得越少,正好反了)。
  useLayoutEffect(() => {
    if (!arriving || held) return
    const ms = cssMs(durVar)
    if (!ms) {
      setArriving(false)
      return
    }
    const id = window.setTimeout(() => setArriving(false), ms)
    return () => window.clearTimeout(id)
  }, [arriving, held, durVar])

  return arriving ? (held ? 'is-arriving is-held' : 'is-arriving') : ''
}
