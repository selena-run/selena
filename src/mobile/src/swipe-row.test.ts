// @vitest-environment jsdom
//
// 行内左滑露出「关闭」。这里守的是**五件会让这个手势变危险的事**,每一件都对着一种真会犯的错:
//  ① 上下滚列表时不许把行拽歪(方向判定);
//  ② 敞开之后往回推得能收上 —— 忘了把"起手时已经偏了多少"算进去的话,它永远收不回来;
//  ③ 划完那一下不许同时点进那段对话(浏览器会补一个 click);
//  ④ 敞着的时候点别处,第一下只收起 —— 否则你想收它却进了那段对话,正是它要避开的误触;
//  ⑤ 同一时刻只敞一行。
//
// jsdom 没有真 TouchEvent 的手感,但**事件序列**能造:这里造的就是"落下 → 移动 → 松手"。
// ⚠️ jsdom 里 `offsetWidth` 恒为 0,所以吸附宽度落到 `ACT_W` —— 下面的坐标都按它算。

import { describe, it, expect, vi } from 'vitest'
import { ACT_W, decideRowSwipe, fullThreshold, wireSwipeRows } from './swipe-row'

describe('松手时这一行该敞着还是收回', () => {
  it('慢慢拖过半 ⇒ 敞开', () => {
    expect(decideRowSwipe(0, -60, 900)).toBe('open')
  })

  it('慢慢拖没过半 ⇒ 收回', () => {
    expect(decideRowSwipe(0, -30, 900)).toBe('closed')
  })

  // ★ 只看落点的话这一下会被吞掉 —— 而"快甩一下"正是熟手最常用的姿势。
  it('快甩:没到一半但够快也敞开', () => {
    expect(decideRowSwipe(0, -30, 60)).toBe('open')
  })

  // ★ 这条守的是 from:忘了它的话,起点一直在半宽之外,判定恒为 open —— 敞开就再也收不回去。
  it('从敞着的状态往回推 ⇒ 收回', () => {
    expect(decideRowSwipe(-ACT_W, 50, 900)).toBe('closed')
    expect(decideRowSwipe(-ACT_W, 30, 60)).toBe('closed') // 快甩往右也是收
  })

  it('往回推一点点就松手 ⇒ 还是敞着', () => {
    expect(decideRowSwipe(-ACT_W, 10, 900)).toBe('open')
  })

  it('右划超出边界不会翻出正数(位置夹在 [-W, 0])', () => {
    expect(decideRowSwipe(0, 400, 900)).toBe('closed')
    expect(decideRowSwipe(-ACT_W, -400, 900)).toBe('open')
  })
})

describe('一划到底(划过去就直接执行)', () => {
  const FULL = fullThreshold(390) // 390px 宽的行 ⇒ 门槛 195

  it('门槛是"半行",但窄行上至少要两个动作区那么远', () => {
    expect(fullThreshold(390)).toBe(195)
    // ★ 行很窄时半行还没露全那颗按钮 —— "露出来"和"直接执行"会挤在同一段行程里。
    expect(fullThreshold(200)).toBe(ACT_W * 2)
    expect(fullThreshold(0)).toBe(ACT_W * 2) // 量不到行宽(jsdom)时的退路
  })

  it('慢慢划过半行 ⇒ 当场执行', () => {
    expect(decideRowSwipe(0, -FULL, 900, ACT_W, FULL)).toBe('full')
    expect(decideRowSwipe(0, -300, 900, ACT_W, FULL)).toBe('full')
  })

  it('没划过门槛 ⇒ 还是普通的"敞开"', () => {
    expect(decideRowSwipe(0, -FULL + 1, 900, ACT_W, FULL)).toBe('open')
  })

  // ★★ 这一条是整个 full-swipe 的安全闸:别的判定都是"位移**或**速度够一样就算",
  //    而它**只认划了多远** —— 划得快不能替代划得远。不然快甩 40px 就关掉一段对话,
  //    和这次改动要修的误触是同一类事故。
  it('划得快不能替代划得远(够快但没划够 ⇒ 只是敞开)', () => {
    expect(decideRowSwipe(0, -60, 40, ACT_W, FULL)).toBe('open')
    expect(decideRowSwipe(0, -150, 60, ACT_W, FULL)).toBe('open')
  })

  // ★ 反过来也要成立:真划过了半行就是有意的,不管划得慢还是一把甩过去。
  it('划够了就算,快慢都一样', () => {
    expect(decideRowSwipe(0, -300, 60, ACT_W, FULL)).toBe('full') // 一把甩过去
    expect(decideRowSwipe(0, -300, 2000, ACT_W, FULL)).toBe('full') // 慢慢拖过去
  })

  // ★ 已经敞着的时候往左推是在**调整**,不是在下决心 —— 顺势变成执行太吓人了。
  it('从已经敞开的状态再往左推,不会变成执行', () => {
    expect(decideRowSwipe(-ACT_W, -300, 900, ACT_W, FULL)).toBe('open')
  })

  it('不给门槛(默认)就整个没有这条路', () => {
    expect(decideRowSwipe(0, -900, 900)).toBe('open')
  })
})

/** 造一串触摸事件。jsdom 里 `TouchEvent` 不全,拿 Event + 自己挂 touches 就够。 */
function touch(el: HTMLElement, type: string, x: number, y: number, ts: number): void {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>
  const list = [{ clientX: x, clientY: y }]
  e['touches'] = type === 'touchend' ? [] : list
  e['changedTouches'] = list
  Object.defineProperty(e, 'timeStamp', { value: ts })
  el.dispatchEvent(e)
}

interface Bed {
  host: HTMLElement
  rows: HTMLElement[]
  go: HTMLElement[]
  x: HTMLElement[]
  hits: string[]
}

/** 两行,每行"点进去 / 关掉"两颗按钮 —— 和 chat-view 的 `.crow` 同形。 */
function bed(): Bed {
  document.body.innerHTML = `<div id="host">${[1, 2]
    .map(
      (i) => `<div class="crow" data-swipe data-i="${i}">
        <div class="crow__slide" data-swipe-slide><button data-open="t${i}">标题 ${i}</button></div>
        <div class="crow__act" data-swipe-act><button data-close="t${i}">关闭</button></div>
      </div>`
    )
    .join('')}</div>`
  const host = document.getElementById('host') as HTMLElement
  const hits: string[] = []
  const q = <T extends Element>(s: string): T[] => Array.from(host.querySelectorAll(s)) as unknown as T[]
  const go = q<HTMLElement>('[data-open]')
  const x = q<HTMLElement>('[data-close]')
  for (const el of [...go, ...x]) {
    el.addEventListener('click', () => hits.push(el.dataset.open ? `open:${el.dataset.open}` : `close:${el.dataset.close}`))
  }
  return { host, rows: q<HTMLElement>('.crow'), go, x, hits }
}

/**
 * 在某一行上划一下(dx 向右为正)。松手时刻固定在 `dt`,好让下面按时间轴造 click。
 */
function swipe(row: HTMLElement, dx: number, dy = 0, dt = 300): void {
  const from = row.querySelector('[data-swipe-slide]') as HTMLElement
  touch(from, 'touchstart', 200, 400, 0)
  touch(from, 'touchmove', 200 + dx / 2, 400 + dy / 2, dt / 2)
  touch(from, 'touchmove', 200 + dx, 400 + dy, dt)
  touch(from, 'touchend', 200 + dx, 400 + dy, dt)
}

/**
 * 点一下,**自己指定时刻** —— 「补的那一下」和「人真的点了一下」的区别只在时间上
 * (见 swipe-row 的 TAP_AFTER_SWIPE_MS)。`el.click()` 给不出这个,只能自己造。
 */
function tapAt(el: HTMLElement, ts: number): void {
  const e = new MouseEvent('click', { bubbles: true, cancelable: true })
  Object.defineProperty(e, 'timeStamp', { value: ts })
  el.dispatchEvent(e)
}

describe('接到行上', () => {
  it('左划够远 ⇒ 这一行敞开(跟手时就跟着走)', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    const slide = b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement
    touch(slide, 'touchstart', 200, 400, 0)
    touch(slide, 'touchmove', 160, 401, 60)
    expect(slide.style.transform).toBe('translateX(-40px)') // 跟手,不是一下子跳过去
    touch(slide, 'touchend', 140, 401, 300)
    expect(sw.openRow()).toBe(b.rows[0])
    expect(b.rows[0]!.classList.contains('is-swiped')).toBe(true)
    expect(slide.style.transform).toBe(`translateX(-${ACT_W}px)`)
  })

  it('敞开之后往回推 ⇒ 收上,样式归零', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    expect(sw.openRow()).toBe(b.rows[0])
    swipe(b.rows[0]!, 70)
    expect(sw.openRow()).toBeNull()
    expect((b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement).style.transform).toBe('')
  })

  // ★ 这条守的是"上下滚时不许把行拽歪":判成竖的之后整段作废。
  it('竖着滚 ⇒ 不动这一行、也不敞开', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -14, -120)
    expect(sw.openRow()).toBeNull()
    expect((b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement).style.transform).toBe('')
  })

  // ★ 松手时浏览器还会补一个 click,落点就在标题上 —— 不吞的话"划开"和"点进去"同时发生。
  //   ⚠️ 而且**不能顺手把它收起来**:划开之后自己又合上,读作"这一划没生效"。
  it('划完紧跟着补来的那一下:吞掉,而且还敞着', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90) // 松手在 t=300
    tapAt(b.go[0]!, 340) // 补的那一下,40ms 后
    expect(b.hits).toEqual([])
    expect(sw.openRow()).toBe(b.rows[0])
  })

  // ★ 少了这一条,你想收起它却点进了那段对话 —— 正是这个手势要避开的那种误触。
  it('敞着的时候点标题:那一下只收起,再点才进去', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    tapAt(b.go[0]!, 1500) // 人看清之后点的 —— 早过了"补那一下"的窗口
    expect(sw.openRow()).toBeNull()
    expect(b.hits).toEqual([])
    tapAt(b.go[0]!, 2000)
    expect(b.hits).toEqual(['open:t1'])
  })

  // ★ 这条守的是"时间窗不是旗子":第一版拿一个布尔量吞"下一次 click",于是人真正的
  //   第一次点击被白吞了一下(真机上紧跟着的 touchstart 帮它清了旗子,看不出来;
  //   拿鼠标调这一页时当场露馅)。
  it('隔了一会儿再点,不该被当成"补的那一下"吞掉', () => {
    const b = bed()
    wireSwipeRows(b.host)
    swipe(b.rows[1]!, -6, -80) // 竖着滚一下,没敞开任何行
    tapAt(b.go[1]!, 1500)
    expect(b.hits).toEqual(['open:t2'])
  })

  it('敞着的时候点那颗「关闭」⇒ 放行', () => {
    const b = bed()
    wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    tapAt(b.x[0]!, 1500)
    expect(b.hits).toEqual(['close:t1'])
  })

  // ★ 满屏敞着的按钮比常驻那颗更容易误点。
  it('开第二行 ⇒ 第一行自己收起', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    swipe(b.rows[1]!, -90)
    expect(sw.openRow()).toBe(b.rows[1])
    expect(b.rows[0]!.classList.contains('is-swiped')).toBe(false)
    expect((b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement).style.transform).toBe('')
  })

  // ★ 列表是整片 innerHTML 重画的:重画前不 reset,状态就挂在一个已经不存在的节点上,
  //   于是"明明什么都没敞着,点标题的第一下却被吞了"。
  it('reset 之后既不记着那一行,也不再吞点击', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    sw.reset()
    expect(sw.openRow()).toBeNull()
    tapAt(b.go[0]!, 1500)
    expect(b.hits).toEqual(['open:t1'])
  })

  it('落在那颗「关闭」上的划动不当手势(它就是一次点击)', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    touch(b.x[0]!, 'touchstart', 200, 400, 0)
    touch(b.x[0]!, 'touchmove', 160, 401, 60)
    touch(b.x[0]!, 'touchend', 150, 401, 120)
    expect(sw.openRow()).toBeNull()
    tapAt(b.x[0]!, 130) // 紧跟着松手 —— 但这一段压根没被当成手势,所以不该被吞
    expect(b.hits).toEqual(['close:t1'])
  })

  // ⚠️ jsdom 里 `offsetWidth` 恒为 0 ⇒ 门槛落到 `ACT_W * 2` = 168px。下面的 -200 就是
  //    "划过了那道门槛",-120 是"划开了但没到底"。
  it('★ 一划到底:替你按下那颗「关闭」(两条路走同一段代码)', () => {
    vi.useFakeTimers()
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -200)
    expect(b.hits).toEqual([]) // 还没执行 —— 先让整行滑出去,人才看得清刚才划成了什么
    expect(b.rows[0]!.classList.contains('is-full')).toBe(true)
    vi.advanceTimersByTime(200)
    expect(b.hits).toEqual(['close:t1'])
    expect(sw.openRow()).toBe(b.rows[0])
    vi.useRealTimers()
  })

  // ★ 那一下 click 会经过自己的 capture 监听。不把状态摆成"这一行正敞着"的话,它会被
  //   当成"敞着时点了别处"吞掉 —— 手势看着走完了,却什么都没发生。
  it('替你按的那一下不会被自己的 capture 吞掉', () => {
    vi.useFakeTimers()
    const b = bed()
    wireSwipeRows(b.host)
    swipe(b.rows[1]!, -90) // 先让**另一行**敞着 —— 最容易吞掉那一下的情形
    swipe(b.rows[0]!, -200)
    vi.advanceTimersByTime(200)
    expect(b.hits).toEqual(['close:t1'])
    vi.useRealTimers()
  })

  it('划开了但没到底 ⇒ 照旧只是敞开,什么都没执行', () => {
    vi.useFakeTimers()
    const b = bed()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -120)
    vi.advanceTimersByTime(300)
    expect(b.hits).toEqual([])
    expect(sw.openRow()).toBe(b.rows[0])
    expect(b.rows[0]!.classList.contains('is-full')).toBe(false)
    vi.useRealTimers()
  })

  // ★ 这是"松手就执行了"的预告。少了它,一划到底和普通划开在手指底下长得一模一样。
  it('跟手越过门槛就预告(再退回来要撤掉)', () => {
    const b = bed()
    wireSwipeRows(b.host)
    const slide = b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement
    touch(slide, 'touchstart', 300, 400, 0)
    touch(slide, 'touchmove', 100, 401, 100)
    expect(b.rows[0]!.classList.contains('is-full')).toBe(true)
    touch(slide, 'touchmove', 240, 401, 200)
    expect(b.rows[0]!.classList.contains('is-full')).toBe(false)
    touch(slide, 'touchend', 240, 401, 260)
  })

  // ★ 没有可按的动作时**别把手势吃掉**:悄悄什么都不做是最坏的结局(手势明明走完了)。
  it('这一行没有动作按钮 ⇒ 退回"敞开",不是什么都不做', () => {
    vi.useFakeTimers()
    const b = bed()
    b.x[0]!.remove()
    const sw = wireSwipeRows(b.host)
    swipe(b.rows[0]!, -200)
    vi.advanceTimersByTime(200)
    expect(sw.openRow()).toBe(b.rows[0])
    expect(b.hits).toEqual([])
    vi.useRealTimers()
  })

  it('摘掉之后手势失效', () => {
    const b = bed()
    const sw = wireSwipeRows(b.host)
    sw.destroy()
    swipe(b.rows[0]!, -90)
    expect(sw.openRow()).toBeNull()
    expect((b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement).style.transform).toBe('')
  })

  it('吸附完把 transition 还原(不然下一次跟手是硬跳)', () => {
    vi.useFakeTimers()
    const b = bed()
    wireSwipeRows(b.host)
    swipe(b.rows[0]!, -90)
    const slide = b.rows[0]!.querySelector('[data-swipe-slide]') as HTMLElement
    expect(slide.style.transition).not.toBe('')
    vi.advanceTimersByTime(300)
    expect(slide.style.transition).toBe('')
    vi.useRealTimers()
  })
})
