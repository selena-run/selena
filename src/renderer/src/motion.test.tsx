// @vitest-environment jsdom
//
// `motion.ts` —— 动效的三件共用件。钉的是两类**都不会报错**的坏法:
//
//   ① `prefersStill()` 与 CSS 的 `:root[data-motion]` 对同一个输入给出**不同**答案。
//      表现是"设置里关了动效,但某几处还在动"(JS 侧漏判),或者反过来"选了完整,
//      但 WAAPI 那几处不动"(JS 侧多判)。两种都只有肉眼能发现。
//      ⚠️ 尤其是**认不出的值**和**属性还没落上去的首帧**:CSS 那边命中不上任何一档、
//         退回 :root 的基线(= 完整),JS 这边必须给同一个答案。
//
//   ② `useLeave` 的状态位算错 —— 该进不进 = 又回到一帧消失;该出不出 = 一层点不动的
//      浮层赖在屏幕上(调用方给 `.is-leaving` 配了 pointer-events: none,所以它还会
//      吃掉一次点击,用户只觉得"这一下点空了")。
//
// 路子照 butler-leave.test.tsx(它钉的是秘书那份 useButlerLeave —— 两份是刻意分开的,
// 见 motion.ts 文件头)。真挂载 + act(),不引 testing-library。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { cssMs, prefersStill, useArrival, useLeave, useLeaving, useTabIndicator } from './motion'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 每次渲染读到的 leaving —— 用例断言的就是它的时间序。 */
let leaving = false
/** 同上,每一次渲染的 `shown || leaving` —— 「中间有没有一次两头都是假」只有序列看得出来。 */
let upTrace: boolean[] = []
function Probe({ shown }: { shown: boolean }): React.ReactElement {
  leaving = useLeave(shown, '--dur-2')
  upTrace.push(shown || leaving)
  return <div />
}

/**
 * useLeaving 的观测点:退场期间它必须还能交出**旧**内容。
 *
 * ⚠️ 记的是**每一次渲染**的值(`trace`),不只是最后一次 —— 这条是被一次失败的变异验证逼出来的:
 *    只看末值的话,「`value` 变 null 的那一次渲染算出了 null ⇒ 子组件卸载重挂」这个 bug
 *    **测不出来**(下一次渲染又对了,末值一样)。而那一帧不会被绘制却是真卸载:入场动画重播、
 *    焦点和输入状态全丢。所以判据必须落在序列上。
 */
let trace: Array<{ held: string | null; leaving: boolean }> = []
let heldSeen: string | null = null
let leavingSeen = false
function HeldProbe({ value }: { value: string | null }): React.ReactElement {
  const r = useLeaving(value, '--dur-2')
  heldSeen = r.held
  leavingSeen = r.leaving
  trace.push({ held: r.held, leaving: r.leaving })
  return <div />
}

let host: HTMLDivElement
let root: Root

/** 系统那条「减弱动态效果」。jsdom 自带的 matchMedia 恒 matches: false,要造假才测得到。 */
function setReduceMotion(on: boolean): void {
  ;(window as unknown as { matchMedia: unknown }).matchMedia = vi.fn((q: string) => ({
    matches: on && /reduce/.test(q),
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }))
}

beforeEach(() => {
  vi.useFakeTimers()
  leaving = false
  setReduceMotion(false)
  delete document.documentElement.dataset.motion
  // jsdom 不加载 styles.css,token 得自己挂上 —— hook 读的是**计算样式**,所以挂在
  // documentElement 的内联样式上(和真实运行时同一个读取路径)。
  document.documentElement.style.setProperty('--dur-2', '180ms')
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.documentElement.style.removeProperty('--dur-2')
  delete document.documentElement.dataset.motion
  vi.useRealTimers()
})

describe('cssMs · 时长只有 CSS 一口时钟', () => {
  it('ms 与 s 两种写法都换算成 ms', () => {
    expect(cssMs('--dur-2')).toBe(180)
    document.documentElement.style.setProperty('--dur-2', '0.55s')
    expect(cssMs('--dur-2')).toBe(550)
  })

  it('读不到 / 为 0 一律返回 0(语义是「不要动画」,不是「用个默认值」)', () => {
    document.documentElement.style.removeProperty('--dur-2')
    expect(cssMs('--dur-2')).toBe(0)
    // `off` 档给的就是 0ms —— 它必须和"读不到"落到同一个分支,否则会进一个时长为 0 的退场态。
    document.documentElement.style.setProperty('--dur-2', '0ms')
    expect(cssMs('--dur-2')).toBe(0)
  })
})

// 缓存的理由见 cssMs 的注释:layout effect 里每读一次计算样式就是一次整页强制重排。
// 这组钉两件事:① 值没变就真的不再读计算样式;② 能改时长的几条路一改,下一次读就是新值。
describe('cssMs · 读数缓存', () => {
  it('同一个变量连读:只碰一次 getComputedStyle', () => {
    document.documentElement.setAttribute('data-cssms-probe', String(Math.random())) // 打破上一条用例留下的缓存
    const spy = vi.spyOn(window, 'getComputedStyle')
    expect(cssMs('--dur-2')).toBe(180)
    expect(cssMs('--dur-2')).toBe(180)
    expect(cssMs('--dur-2')).toBe(180)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    document.documentElement.removeAttribute('data-cssms-probe')
  })

  it('改 <html> 的属性(data-motion 档位)同一拍就失效', () => {
    expect(cssMs('--dur-2')).toBe(180)
    document.documentElement.dataset.motion = 'off'
    // jsdom 没有 styles.css,模拟 `:root[data-motion='off']` 把它压成 0ms
    document.documentElement.style.setProperty('--dur-2', '0ms')
    expect(cssMs('--dur-2')).toBe(0)
    delete document.documentElement.dataset.motion
    document.documentElement.style.setProperty('--dur-2', '180ms')
    expect(cssMs('--dur-2')).toBe(180)
  })

  it('<head> 里注入样式表:观察者回调之后失效', async () => {
    document.documentElement.style.removeProperty('--dur-2')
    expect(cssMs('--dur-3')).toBe(0)
    const st = document.createElement('style')
    st.textContent = ':root { --dur-3: 280ms }'
    document.head.appendChild(st)
    await Promise.resolve() // MutationObserver 回调是微任务
    try {
      expect(cssMs('--dur-3')).toBe(280)
      st.textContent = ':root { --dur-3: 0.4s }'
      await Promise.resolve()
      expect(cssMs('--dur-3')).toBe(400)
    } finally {
      st.remove()
    }
  })
})

describe('prefersStill · 必须和 CSS 的 [data-motion] 给同一个答案', () => {
  it('系统的减弱动态效果:真', () => {
    setReduceMotion(true)
    expect(prefersStill()).toBe(true)
  })

  it('data-motion 的三档', () => {
    document.documentElement.dataset.motion = 'full'
    expect(prefersStill()).toBe(false)
    document.documentElement.dataset.motion = 'reduced'
    expect(prefersStill()).toBe(true)
    document.documentElement.dataset.motion = 'off'
    expect(prefersStill()).toBe(true)
  })

  // ★ 这两条是这份文件存在的主要理由 —— CSS 那边 `:root[data-motion='reduced'|'off']`
  //   只写了两条规则,别的一切(没有属性、拼错的值)都命中不上、退回 :root 的基线时长。
  //   JS 这边必须**同样**判成"可以动",否则就是 CSS 在动、JS 以为不该动。
  it('属性还没落上去(首帧):当完整,和 CSS 退回基线一致', () => {
    delete document.documentElement.dataset.motion
    expect(prefersStill()).toBe(false)
  })

  it('认不出的值:当完整,和 CSS 命中不上任何一档一致', () => {
    document.documentElement.dataset.motion = 'sonic'
    expect(prefersStill()).toBe(false)
  })

  it('系统那条与设置那条是**或**的关系,不是后者覆盖前者', () => {
    setReduceMotion(true)
    document.documentElement.dataset.motion = 'full'
    expect(prefersStill()).toBe(true)
  })
})

describe('useLeave · 关了之后还留多久', () => {
  it('从开到关:先进退场态,一个时长之后自己退出', () => {
    act(() => root.render(<Probe shown={true} />))
    expect(leaving).toBe(false)

    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(true)

    // 差一点点的时候还在演 —— 定时器比动画早一步的话,最后那几帧会被卸载切掉。
    act(() => vi.advanceTimersByTime(179))
    expect(leaving).toBe(true)

    act(() => vi.advanceTimersByTime(1))
    expect(leaving).toBe(false)
  })

  // ★ 末值测不出来的那条(同 useLeaving 的 trace):关上的**那一次渲染**如果算出 false,
  //   layout effect 马上补一次渲染翻回 true,末值照样对 —— 可中间那一次 `shown || leaving`
  //   是假的:条件渲染型卸载重挂、常驻型(待办的 active)回弹一次,焦点被挂载期的 effect 抢走。
  it('关上的那一次渲染就已经在退场态 —— `shown || leaving` 从头到尾不断档', () => {
    act(() => root.render(<Probe shown={true} />))
    upTrace = []
    act(() => root.render(<Probe shown={false} />))
    expect(upTrace.length).toBeGreaterThan(0)
    expect(upTrace).not.toContain(false)
    // 演完照常放手。
    act(() => vi.advanceTimersByTime(180))
    expect(upTrace.at(-1)).toBe(false)
  })

  it('不进退场态的档(减弱动效)关上那一次就是假 —— 不为了"不断档"把它多留一拍', () => {
    setReduceMotion(true)
    act(() => root.render(<Probe shown={true} />))
    upTrace = []
    act(() => root.render(<Probe shown={false} />))
    expect(upTrace.length).toBeGreaterThan(0)
    expect(upTrace).not.toContain(true)
  })

  it('首次挂载就是关着的 ⇒ 不算"刚关上",不进退场态', () => {
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
    act(() => vi.advanceTimersByTime(500))
    expect(leaving).toBe(false)
  })

  it('退场演到一半又打开:立刻退出退场态(入场动画从头跑,不和退场叠着)', () => {
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    act(() => vi.advanceTimersByTime(100))
    expect(leaving).toBe(true)

    act(() => root.render(<Probe shown={true} />))
    expect(leaving).toBe(false)
    // ⚠️ 旧定时器必须已经作废:它要是还活着,80ms 后会把 leaving 再置一次 —— 那一下会把正在
    //    跑的入场动画换成退场的类名(浮层当场淡出),而 shown 明明是 true。
    act(() => vi.advanceTimersByTime(500))
    expect(leaving).toBe(false)
  })

  it('变量读不到就**不进**退场态 —— 宁可没有动画,也不要一层浮层卡在屏幕上', () => {
    document.documentElement.style.removeProperty('--dur-2')
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })

  it('系统的减弱动态效果:直接一帧消失,不进退场态', () => {
    setReduceMotion(true)
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })

  // ★ 动效档那条路:`off` 档下 --dur-* 会被压成 0ms,但**不能只靠这个** —— 万一将来某档
  //   把时长留成非零,退场态照样不该进。所以 useLeave 是先判 prefersStill 再读时长,
  //   这条钉的就是那个顺序。
  it('设置里选了「关闭」:不进退场态(即使时长变量还是非零)', () => {
    document.documentElement.dataset.motion = 'off'
    document.documentElement.style.setProperty('--dur-2', '180ms')
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })

  it('设置里选了「减弱」:同样不进退场态', () => {
    document.documentElement.dataset.motion = 'reduced'
    act(() => root.render(<Probe shown={true} />))
    act(() => root.render(<Probe shown={false} />))
    expect(leaving).toBe(false)
  })
})

describe('useLeaving · 退场期间还要交得出旧内容', () => {
  beforeEach(() => {
    heldSeen = null
    leavingSeen = false
    trace = []
  })

  // ★★ 这条钉的是「不许有卸载那一帧」—— 见 HeldProbe 上面那段。判据落在**整个序列**上:
  //    从有值到演完之前,**没有任何一次渲染**能交出 null。
  it('值变 null 之后,中间没有任何一次渲染交出 null(否则子组件会卸载重挂)', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    trace = []
    act(() => root.render(<HeldProbe value={null} />))
    expect(trace.length).toBeGreaterThan(0)
    // noneWhere:一次都不许是 null。
    expect(trace.filter((f) => f.held === null)).toEqual([])
    // someWhere:退场态确实进过(防"什么都没发生"的空过)。
    expect(trace.some((f) => f.leaving)).toBe(true)
  })

  it('有值时原样透传', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    expect(heldSeen).toBe('a.png')
    expect(leavingSeen).toBe(false)
  })

  // ★ 这条是它存在的理由:值已经变 null 了,组件还得知道该画哪张图。
  it('值变 null 之后,退场期间交出的仍是**旧**值', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    act(() => root.render(<HeldProbe value={null} />))
    expect(leavingSeen).toBe(true)
    expect(heldSeen).toBe('a.png')
  })

  it('演完之后 held 变 null —— 调用方那一层这才真的不渲染', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    act(() => root.render(<HeldProbe value={null} />))
    act(() => vi.advanceTimersByTime(180))
    expect(leavingSeen).toBe(false)
    expect(heldSeen).toBe(null)
  })

  // ★ 演完必须**放手**。ref 留着旧值的话,灯箱那张图(可能是几 MB 的 data URL)会一直被
  //   引用着;而且下一次开一个**新**的东西时,万一 leaving 抢先一帧,会闪一下上一张图。
  it('演完之后 ref 真的放手了 —— 再关一次不会闪出上一次的内容', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    act(() => root.render(<HeldProbe value={null} />))
    act(() => vi.advanceTimersByTime(180))
    // 从"关着"直接再渲染一次关着:不算"刚关上",不该进退场态,更不该交出 a.png。
    act(() => root.render(<HeldProbe value={null} />))
    expect(leavingSeen).toBe(false)
    expect(heldSeen).toBe(null)
  })

  it('换成另一个值:立刻是新值,不经过退场', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    act(() => root.render(<HeldProbe value="b.png" />))
    expect(leavingSeen).toBe(false)
    expect(heldSeen).toBe('b.png')
  })

  it('退场演到一半又开:立刻是新值', () => {
    act(() => root.render(<HeldProbe value="a.png" />))
    act(() => root.render(<HeldProbe value={null} />))
    act(() => vi.advanceTimersByTime(90))
    expect(heldSeen).toBe('a.png')
    act(() => root.render(<HeldProbe value="c.png" />))
    expect(leavingSeen).toBe(false)
    expect(heldSeen).toBe('c.png')
  })
})

/**
 * `useArrival` —— 会话切出来那一下的淡入。钉的同样是**不报错**的坏法:
 *   · 憋住(`hold`)一直不松 ⇒ 对话区白在那儿。硬上限是唯一的保险,它一旦失效,现象是
 *     "偶尔切过去黑屏几秒",而且只在被常驻集淘汰过的长会话上才复现 —— 肉眼极难归因。
 *   · 退场计时从"切过来"而不是"真正开演"起算 ⇒ 憋多久就从淡入里白扣多久,越需要遮的场合
 *     遮得越少(正好反了)。这条在真机上表现为"有时候淡入短一截",同样不会报错。
 *
 * 真机那半边(暂停在第 0 帧、松开后跑满全程)已经用逐帧探针量过;这里补的是真机触发不了的
 * 上限路径和时序。
 */
let arrivalCls = ''
function ArrivalProbe({ k, hold }: { k: unknown; hold: boolean }): React.ReactElement {
  arrivalCls = useArrival(k, hold, '--dur-2')
  return <div />
}

describe('useArrival · 内容切出来的淡入', () => {
  beforeEach(() => {
    arrivalCls = ''
  })

  it('key 从空变成有 ⇒ 进到达态,一个时长之后自己退出', () => {
    act(() => root.render(<ArrivalProbe k={false} hold={false} />))
    expect(arrivalCls).toBe('')
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('is-arriving')
    act(() => vi.advanceTimersByTime(180))
    expect(arrivalCls).toBe('')
  })

  it('★ key **换成另一个**也演(切项目/换右侧标签:同一块 DOM,装的是另一份内容)', () => {
    act(() => root.render(<ArrivalProbe k="code|p1" hold={false} />))
    act(() => vi.advanceTimersByTime(180))
    expect(arrivalCls).toBe('')
    act(() => root.render(<ArrivalProbe k="code|p2" hold={false} />))
    expect(arrivalCls).toBe('is-arriving')
  })

  it('key 没变 ⇒ 不重演(重渲染不该让它闪一下)', () => {
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    act(() => vi.advanceTimersByTime(180))
    expect(arrivalCls).toBe('')
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('')
  })

  it('挂载时就有 key ⇒ 也算一次到达(被常驻集淘汰过的那条,正是最需要遮的)', () => {
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('is-arriving')
  })

  it('憋住期间挂 is-held;松开才开演', () => {
    act(() => root.render(<ArrivalProbe k="a" hold />))
    expect(arrivalCls).toBe('is-arriving is-held')
    // 憋着的时候时长走完也不许退场 —— 动画是暂停的,一帧都没演。
    act(() => vi.advanceTimersByTime(100))
    expect(arrivalCls).toBe('is-arriving is-held')
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('is-arriving')
  })

  it('★ 退场计时从**真正开演**起算,憋住的那段不从淡入里扣', () => {
    act(() => root.render(<ArrivalProbe k="a" hold />))
    act(() => vi.advanceTimersByTime(100)) // 憋了 100ms
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    // 从这一刻起才是 180ms。差一点都还在演 —— 扣掉憋的那 100ms 的话这里已经退场了。
    act(() => vi.advanceTimersByTime(179))
    expect(arrivalCls).toBe('is-arriving')
    act(() => vi.advanceTimersByTime(1))
    expect(arrivalCls).toBe('')
  })

  it('★ hold 一直不松:到硬上限(150ms)自己开演,不会把内容区白在那儿', () => {
    act(() => root.render(<ArrivalProbe k="a" hold />))
    expect(arrivalCls).toBe('is-arriving is-held')
    act(() => vi.advanceTimersByTime(150))
    // 上限到了 ⇒ 即使 hold 还是真,也摘掉 is-held 开始演。
    expect(arrivalCls).toBe('is-arriving')
    act(() => vi.advanceTimersByTime(180))
    expect(arrivalCls).toBe('')
  })

  it('关了动效 ⇒ 一帧都不挂(那一档本来就什么都不该演)', () => {
    document.documentElement.dataset.motion = 'off'
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('')
  })

  it('时长变量读不到 ⇒ 同样不挂(语义同 useLeave:宁可没有动画)', () => {
    document.documentElement.style.removeProperty('--dur-2')
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('')
  })

  it('key 变空(切走 / 这块没内容)⇒ 立刻摘掉,下次回来才演得起来', () => {
    act(() => root.render(<ArrivalProbe k="a" hold={false} />))
    expect(arrivalCls).toBe('is-arriving')
    act(() => root.render(<ArrivalProbe k={null} hold={false} />))
    expect(arrivalCls).toBe('')
  })
})

/**
 * 标签条那层滑动指示条(`--tab-ind-*`)。钉的两条都是**不报错、只画错**的坏法,而且都只在
 * 「右侧面板」那条标签条上才够得着 —— 它是**可收起**的,会话那条和 App 同生共死。
 *
 * ① 容器后挂载 ⇒ 一辈子没量过。ref 不是响应式的,`ref.current` 从 null 变成节点不触发任何
 *    effect;而面板展开时 activeKey 往往没变。四支变量全是"未设" ⇒ 吃默认值 0 ⇒ 倒影皮的
 *    花橙竖条画在轨的左上角 (9px, -6px)。用户 2026-09-17 报的就是这根孤条。
 * ② 一个活动标签都没有时,只归零 `--tab-ind-w` 拦不住"尺寸写死"的那种指示条(倒影皮的
 *    竖条是 3×12px,不吃 w),所以要有 `data-tab-ind-none` 这个**显式**状态给 CSS 收。
 */
describe('useTabIndicator · 指示条量的是哪个矩形', () => {
  /** jsdom 里 offset* 恒为 0,量出来全是 "0px",分不出"量过"和"没量过"。从 data-* 里读。 */
  const OFFSETS = ['offsetLeft', 'offsetTop', 'offsetWidth', 'offsetHeight'] as const
  let ro: PropertyDescriptor | undefined

  function TabbarProbe({ shown, active }: { shown: boolean; active: string | null }): React.ReactElement {
    const ref = useRef<HTMLDivElement | null>(null)
    useTabIndicator(ref, active)
    if (!shown) return <div />
    return (
      <div className="tabbar" ref={ref}>
        <div
          className={`tab${active === 'a' ? ' is-active' : ''}`}
          data-offsetleft="16"
          data-offsettop="5"
          data-offsetwidth="110"
          data-offsetheight="28"
        />
        <div
          className={`tab${active === 'b' ? ' is-active' : ''}`}
          data-offsetleft="128"
          data-offsettop="5"
          data-offsetwidth="110"
          data-offsetheight="28"
        />
      </div>
    )
  }

  const bar = (): HTMLElement => {
    const el = host.querySelector<HTMLElement>('.tabbar')
    if (!el) throw new Error('标签条没渲染出来')
    return el
  }
  const ind = (k: string): string => bar().style.getPropertyValue(`--tab-ind-${k}`)

  beforeEach(() => {
    for (const k of OFFSETS) {
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get(this: HTMLElement) {
          return Number(this.dataset[k.toLowerCase()] ?? 0)
        }
      })
    }
    ro = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  })

  afterEach(() => {
    for (const k of OFFSETS) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k]
    if (ro) Object.defineProperty(globalThis, 'ResizeObserver', ro)
    else delete (globalThis as unknown as Record<string, unknown>).ResizeObserver
  })

  it('容器一起挂载:量得到', () => {
    act(() => root.render(<TabbarProbe shown active="a" />))
    expect(ind('x')).toBe('16px')
    expect(ind('w')).toBe('110px')
  })

  it('★ 容器**后**挂载(右面板展开)也要量 —— activeKey 没变,靠的不能是它', () => {
    act(() => root.render(<TabbarProbe shown={false} active="a" />))
    act(() => root.render(<TabbarProbe shown active="a" />))
    expect(ind('x')).toBe('16px')
    expect(ind('y')).toBe('5px')
    expect(ind('h')).toBe('28px')
  })

  it('切换活动标签:滑到新的那个矩形上', () => {
    act(() => root.render(<TabbarProbe shown active="a" />))
    act(() => root.render(<TabbarProbe shown active="b" />))
    expect(ind('x')).toBe('128px')
  })

  it('★ 一个活动标签都没有 ⇒ 挂 data-tab-ind-none(只归零 w 拦不住尺寸写死的指示条)', () => {
    act(() => root.render(<TabbarProbe shown active={null} />))
    expect(bar().hasAttribute('data-tab-ind-none')).toBe(true)
    expect(ind('w')).toBe('0px')
  })

  it('活动标签回来了 ⇒ 立刻摘掉那个属性', () => {
    act(() => root.render(<TabbarProbe shown active={null} />))
    act(() => root.render(<TabbarProbe shown active="b" />))
    expect(bar().hasAttribute('data-tab-ind-none')).toBe(false)
    expect(ind('x')).toBe('128px')
  })
})
