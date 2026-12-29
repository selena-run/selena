// @vitest-environment jsdom
//
// 缩放的**不动点算术**。这三条式子是整套手感里唯一容易写错、而且错了不报错的地方 ——
// 表现是"放大之后视野莫名跳到别处",人会以为是手势抖了。所以这里不测"公式长什么样",
// 测的是那条**不变式**:缩放前后,光标底下的那个内容点仍然落在光标下。
//
// 反向验算按的是各自的正向映射(推导都写在 zoom-focal.ts 的每个函数上):
//   挂法① 层在滚动容器里:屏幕位置 = layerStart - (scroll' - scroll) + p*k'
//   挂法② 横轴(缩放容器自己):屏幕位置 = p*k' + pan'
//   挂法② 纵轴:内容位置 = scroll' + cursor/k'
import { describe, it, expect, vi } from 'vitest'
import {
  ZOOM_ANIM_MS,
  animateProgress,
  centerScrollOfLayer,
  clamp,
  easeOutCubic,
  focalPanOfSelf,
  focalScrollOfLayer,
  focalScrollOfSelf,
  lerp,
  reducedMotion
} from './zoom-focal'

describe('focalScrollOfLayer(挂法①:缩放层在滚动容器里)', () => {
  /** 缩放后,光标底下那个内容点在屏幕上的位置。 */
  const whereOnScreen = (k: number, kNext: number, scroll: number, layerStart: number, cursor: number): number => {
    const scrollNext = focalScrollOfLayer(k, kNext, scroll, layerStart, cursor)
    const p = (cursor - layerStart) / k
    return layerStart - (scrollNext - scroll) + p * kNext
  }

  it('★ 不动点:放大后光标底下还是同一个内容点', () => {
    expect(whereOnScreen(1, 1.5, 0, 100, 200)).toBeCloseTo(200, 6)
    expect(whereOnScreen(1, 1.5, 137, 40, 615)).toBeCloseTo(615, 6)
    // 缩小回去也一样(轻点第二下)。
    expect(whereOnScreen(1.5, 1, 250, 40, 615)).toBeCloseTo(615, 6)
    // 非整数倍率(捏合停在半路时再轻点)。
    expect(whereOnScreen(1.37, 2.6, 88, 12, 430)).toBeCloseTo(430, 6)
  })

  it('光标正压在缩放层的起始边上 ⇒ 滚动量一点不用动(那儿本来就是 origin)', () => {
    expect(focalScrollOfLayer(1, 1.5, 300, 120, 120)).toBe(300)
    expect(focalScrollOfLayer(2, 0.5, 300, 120, 120)).toBe(300)
  })

  it('放大 ⇒ 往内容深处滚(值变大);在同一点缩回去,回到原处', () => {
    const scroll = 100
    const layerStart = 0
    const inn = focalScrollOfLayer(1, 2, scroll, layerStart, 400)
    expect(inn).toBeGreaterThan(scroll)
    // ⚠️ 回程**不能**再传同一个 layerStart:它是层此刻在**屏幕上**的起始边,滚动量一变它就
    //    跟着挪(滚下去 Δ,层往上走 Δ)。传旧值 = 假装滚动没发生,算出来自然回不到原处 ——
    //    这也正是 preview-zoom.tsx 里每次 toggle 都要**重新读一次 rect** 的原因。
    const layerStartAfter = layerStart - (inn - scroll)
    const out = focalScrollOfLayer(2, 1, inn, layerStartAfter, 400)
    // ★ 来回一趟回到原处 —— 轻点两下的净效果必须是"什么都没变"。
    expect(out).toBeCloseTo(scroll, 6)
  })

  it('倍率不变时是恒等式(reset 到当前倍率不该把视野挪走)', () => {
    expect(focalScrollOfLayer(1.5, 1.5, 220, 30, 500)).toBeCloseTo(220, 6)
  })
})

describe('centerScrollOfLayer(挂法①横轴的另一种目标:把某一块居中)', () => {
  /**
   * 缩放并按算出来的 scrollLeft 滚过去之后,那一块在屏幕上的 [左, 右](相对**可视区**左边)。
   *
   * ⚠️ 这个脚手架**从布局这一侧独立地摆坐标**,而不是从被测函数的假设里推:
   *    `pad` 是滚动容器到缩放层之间的 padding,`scroll` 是当前滚动量,于是
   *    `layerStart = viewStart + pad - scroll`。第一版没有 `pad`、也没让 `scroll` 独立
   *    (它是照 `layerStart = -scroll` 反推的),那正好和函数当时漏掉的两项**同一个错**,
   *    于是三条断言全绿、真机上偏 28px —— 整段账记在 `centerScrollOfLayer` 的注释里。
   *    真机上 `.editor__mdview` 的 padding 就是 28px 那一档,所以下面的例子里刻意都带 pad。
   */
  const spanOnScreen = (o: {
    k: number
    kNext: number
    /** 那一块的左边在层内的**本地**坐标(内容坐标系)。 */
    local: number
    /** 那一块的**本地**宽度。 */
    localW: number
    scroll: number
    pad: number
    viewStart: number
    viewW: number
  }): [number, number] => {
    const layerStart = o.viewStart + o.pad - o.scroll
    const blockStart = layerStart + o.local * o.k
    const blockW = o.localW * o.k
    const slNext = centerScrollOfLayer(o.k, o.kNext, o.scroll, layerStart, blockStart, blockW, o.viewStart, o.viewW)
    // 滚过去之后层的屏幕起始边(同一条布局关系,换一个 scroll)
    const layerNext = o.viewStart + o.pad - slNext
    const left = layerNext + o.local * o.kNext - o.viewStart
    return [left, left + o.localW * o.kNext]
  }

  it('★ 居中:缩放后那一块两侧的余白一样宽 —— padding / 已有滚动量都不许影响它', () => {
    for (const c of [
      { k: 1, kNext: 2, local: 100, localW: 200, scroll: 0, pad: 0, viewStart: 0, viewW: 900 },
      { k: 1, kNext: 4, local: 41, localW: 41, scroll: 0, pad: 28, viewStart: 120, viewW: 400 },
      { k: 1, kNext: 3.5, local: 640, localW: 120, scroll: 220, pad: 28, viewStart: 0, viewW: 900 },
      { k: 1.4, kNext: 2.8, local: 130, localW: 280, scroll: 60, pad: 16, viewStart: 300, viewW: 760 }
    ]) {
      const [l, r] = spanOnScreen(c)
      expect(r - l).toBeCloseTo(c.localW * c.kNext, 6)
      // 左余白 === 右余白
      expect(l).toBeCloseTo(c.viewW - r, 6)
    }
  })

  it('★ padding 那一项漏掉的话这条会红 —— 它正是真机上偏掉的那 28px', () => {
    const base = { k: 1, kNext: 4, local: 41, localW: 41, scroll: 0, viewStart: 0, viewW: 400 }
    const [l0] = spanOnScreen({ ...base, pad: 0 })
    const [l28] = spanOnScreen({ ...base, pad: 28 })
    // 有没有 padding,居中的结果都得一样(否则就是 padding 漏进了滚动量)
    expect(l28).toBeCloseTo(l0, 6)
  })

  it('那一块比可视区还宽 ⇒ 两侧余白都是负的(一样多地溢出去),不是偏向一边', () => {
    const [l, r] = spanOnScreen({ k: 1, kNext: 2, local: 0, localW: 800, scroll: 0, pad: 12, viewStart: 0, viewW: 900 })
    expect(l).toBeLessThan(0)
    expect(l).toBeCloseTo(900 - r, 6)
  })

  it('倍率不变时也照样居中(不是恒等式)—— 它换的是目标,不只是补缩放', () => {
    // 一块 200 宽、本地左边在 500 的东西,900 宽的可视区里居中 ⇒ 该卷走 500 - 350 = 150。
    expect(centerScrollOfLayer(1, 1, 0, 0, 500, 200, 0, 900)).toBeCloseTo(150, 6)
  })
})

describe('focalPanOfSelf(挂法②横轴:缩放容器自己 + translateX)', () => {
  const whereOnScreen = (k: number, kNext: number, pan: number, cursor: number): number => {
    const panNext = focalPanOfSelf(k, kNext, pan, cursor)
    const p = (cursor - pan) / k
    return p * kNext + panNext
  }

  it('★ 不动点:放大后光标底下还是同一个内容点', () => {
    expect(whereOnScreen(1, 1.5, 0, 200)).toBeCloseTo(200, 6)
    expect(whereOnScreen(1.5, 1, -120, 640)).toBeCloseTo(640, 6)
    expect(whereOnScreen(1.5, 1.5, -120, 640)).toBeCloseTo(640, 6)
  })

  it('从原大放大:平移一定是**负的**(内容往左让,右边露出来的靠滑动看)', () => {
    expect(focalPanOfSelf(1, 1.5, 0, 200)).toBe(-100)
    expect(focalPanOfSelf(1, 1.5, 0, 0)).toBe(0) // 光标贴左边 ⇒ 不用挪
  })

  it('还原到原大时平移回到 0 —— 否则内容会歪着停住', () => {
    // 放大 → 平移 -100;在同一点还原。
    const pan = focalPanOfSelf(1, 1.5, 0, 200)
    expect(focalPanOfSelf(1.5, 1, pan, 200)).toBeCloseTo(0, 6)
  })
})

describe('focalScrollOfSelf(挂法②纵轴:缩放容器自己的 scrollTop)', () => {
  /** 缩放后,光标那一行指着的内容位置(本地空间)。 */
  const contentAt = (k: number, kNext: number, scroll: number, cursor: number): number =>
    focalScrollOfSelf(k, kNext, scroll, cursor) + cursor / kNext

  it('★ 不动点:光标那一行指的还是同一处内容', () => {
    expect(contentAt(1, 1.5, 100, 300)).toBeCloseTo(100 + 300, 6)
    expect(contentAt(1.5, 1, 200, 300)).toBeCloseTo(200 + 300 / 1.5, 6)
  })

  it('光标贴着可视区顶边 ⇒ scrollTop 不动', () => {
    expect(focalScrollOfSelf(1, 1.5, 480, 0)).toBe(480)
  })

  it('放大 ⇒ scrollTop 变大(顶上那截被推出可视区);来回一趟回到原处', () => {
    const inn = focalScrollOfSelf(1, 1.5, 100, 300)
    expect(inn).toBeGreaterThan(100)
    expect(focalScrollOfSelf(1.5, 1, inn, 300)).toBeCloseTo(100, 6)
  })
})

describe('clamp / lerp / easeOutCubic', () => {
  it('clamp 夹两头', () => {
    expect(clamp(5, 0, 10)).toBe(5)
    expect(clamp(-1, 0, 10)).toBe(0)
    expect(clamp(11, 0, 10)).toBe(10)
  })

  it('★ 上界比下界还小时取下界 —— 内容比可视区小,压根没有可滚的余量', () => {
    // 真实来源:`scrollHeight - clientHeight` 在内容不满一屏时是负数。夹成负值会把
    // scrollTop 写成负数(浏览器当 0),但我们自己的插值起点会跟着错。
    expect(clamp(3, 0, -50)).toBe(0)
    expect(clamp(-3, 0, -50)).toBe(0)
  })

  it('lerp 两端精确落位', () => {
    expect(lerp(1, 1.5, 0)).toBe(1)
    expect(lerp(1, 1.5, 1)).toBe(1.5)
    expect(lerp(1, 1.5, 0.5)).toBeCloseTo(1.25, 6)
  })

  it('easeOutCubic:两端钉死、单调、起手比线性快', () => {
    expect(easeOutCubic(0)).toBe(0)
    expect(easeOutCubic(1)).toBe(1)
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5) // ease-**out** = 前段快
    expect(easeOutCubic(0.3)).toBeLessThan(easeOutCubic(0.6))
    // 区间外不许越界(rAF 的时间戳偶尔会给出 >1 的进度)。
    expect(easeOutCubic(1.4)).toBe(1)
    expect(easeOutCubic(-2)).toBe(0)
  })
})

describe('animateProgress', () => {
  it('ms=0(捏合那一档)⇒ 同步一帧到位,不排 rAF', () => {
    const seen: number[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    animateProgress((p) => seen.push(p), 0)
    expect(seen).toEqual([1])
    expect(raf).not.toHaveBeenCalled()
    raf.mockRestore()
  })

  it('★ 最后一帧一定是 1 —— 收尾差一点点的话,倍率会永远停在 1.497 那种数上', async () => {
    const seen: number[] = []
    animateProgress((p) => seen.push(p), 16)
    await new Promise((r) => setTimeout(r, 120))
    expect(seen.length).toBeGreaterThan(0)
    expect(seen[seen.length - 1]).toBe(1)
    // 单调不减(ease 出来的进度不许回头)。
    expect([...seen].sort((a, b) => a - b)).toEqual(seen)
  })

  it('★ rAF 的时间戳和 performance.now() 不同基时也照样收尾(否则死循环)', () => {
    // 这条钉的是一个真实的坑:jsdom(vitest 5)里 `performance.now()` 已经 307ms 时,rAF 头
    // 一帧给的时间戳才 48.9ms。若拿 `performance.now()` 当起点,`now - t0` 恒为负 ⇒ p 恒为
    // 0 ⇒ `p < 1` 一直成立 ⇒ 永远排下一帧。这里把时基故意错开 1e6ms 来复现。
    const queue: Array<(t: number) => void> = []
    let clock = 1 // ← 远远小于 performance.now()
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queue.push(cb as (t: number) => void)
      return queue.length
    })
    try {
      const seen: number[] = []
      animateProgress((p) => seen.push(p), 100)
      // 手动泵帧,每帧 +30ms;正确实现下第 5 帧之前必然收在 1。
      for (let i = 0; i < 8; i++) {
        const cb = queue.shift()
        if (!cb) break
        cb(clock)
        clock += 30
      }
      expect(seen[seen.length - 1]).toBe(1)
      expect(queue.length).toBe(0) // 收尾后不再排帧
    } finally {
      raf.mockRestore()
    }
  })

  it('★ 取消之后不再有帧 —— 连点两下时上一段必须真的停住(不然两段动画抢着写 DOM)', async () => {
    const seen: number[] = []
    const cancel = animateProgress((p) => seen.push(p), 400)
    await new Promise((r) => setTimeout(r, 40))
    cancel()
    const n = seen.length
    expect(n).toBeGreaterThan(0) // 40ms 里至少走过一帧,否则下面那条断言是空的
    await new Promise((r) => setTimeout(r, 80))
    expect(seen.length).toBe(n)
    expect(seen[n - 1]).toBeLessThan(1) // 取消**不**补最后一帧(见函数注释)
  })

  it('系统关了动效 ⇒ 一帧到位(缩放本身照旧生效,只是不补间)', () => {
    // ⚠️ 不能 `vi.spyOn(window, 'matchMedia')`:jsdom 里这个属性**存在但值是 undefined**
    //    (实测 `'matchMedia' in window === true` 而 `typeof window.matchMedia === 'undefined'`),
    //    spyOn 会直接报 "can only spy on a function"。所以自己装一个再摘掉。
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({ matches: true }) as unknown as MediaQueryList
    })
    try {
      expect(reducedMotion()).toBe(true)
      const seen: number[] = []
      animateProgress((p) => seen.push(p), ZOOM_ANIM_MS)
      expect(seen).toEqual([1])
      expect(raf).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: undefined })
      raf.mockRestore()
    }
  })

  it('matchMedia 压根不在(jsdom / 老 webview)时不抛,当成没关动效', () => {
    // jsdom 就是这个样子 —— 这条不用桩任何东西,直接测的就是那道 try/catch。
    expect(window.matchMedia).toBeUndefined()
    expect(reducedMotion()).toBe(false)
  })
})
