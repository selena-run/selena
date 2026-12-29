// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bottomMoved, followHold, pageDirOf, pageScrolled, scrollsY, wheelDeaf } from './follow-hold'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function make(): { hold: ReturnType<typeof followHold>; pin: ReturnType<typeof vi.fn>; hush: ReturnType<typeof vi.fn>; at: { stuck: boolean; moved: boolean } } {
  const at = { stuck: true, moved: true }
  const pin = vi.fn()
  const hush = vi.fn()
  return { hold: followHold(() => at.stuck, pin, () => at.moved, hush), pin, hush, at }
}
/** 停手:150ms,再加一帧。 */
const STOP = 150 + 16

/** 滚轮事件:时间戳就是现在。`late` 是晚了多少毫秒才轮到我们处理。 */
const spin = (deltaY: number, late = 0): { deltaY: number; ctrlKey: boolean; timeStamp: number } => ({ deltaY, ctrlKey: false, timeStamp: Date.now() - late })

it('没人在滚:来一次贴一次', () => {
  const { hold, pin } = make()
  hold.follow()
  hold.follow()
  expect(pin).toHaveBeenCalledTimes(2)
})

it('正往上滚:一次都不贴;每来一格都重新计时', () => {
  const { hold, pin } = make()
  for (let i = 0; i < 10; i++) {
    hold.wheel(spin(-10))
    hold.follow()
    vi.advanceTimersByTime(100)
  }
  expect(hold.holding()).toBe(true)
  expect(pin).not.toHaveBeenCalled()
})

it('停手时还贴着底:欠的补一次,之后照常跟', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  hold.follow()
  vi.advanceTimersByTime(STOP)
  expect(pin).toHaveBeenCalledTimes(1)
  hold.follow()
  expect(pin).toHaveBeenCalledTimes(2)
})

it('停手时已经离开了底:欠的作废', () => {
  const { hold, pin, at } = make()
  hold.wheel(spin(-10))
  hold.follow()
  at.stuck = false
  vi.advanceTimersByTime(1000)
  expect(pin).not.toHaveBeenCalled()
})

it('滚的时候没来新内容:停手也不去动它', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  vi.advanceTimersByTime(1000)
  expect(pin).not.toHaveBeenCalled()
})

it('滚的时候叫过它、底其实没动(行高的小数抖了一下):停手也不拉回去', () => {
  const { hold, pin, at } = make()
  at.moved = false
  hold.wheel(spin(-10))
  hold.follow()
  vi.advanceTimersByTime(1000)
  expect(pin).not.toHaveBeenCalled()
  // 没人在滚的时候照旧来一次贴一次
  hold.follow()
  expect(pin).toHaveBeenCalledTimes(1)
})

it('底动了才算动:差 1px 是取整,不算', () => {
  const box = (scrollHeight: number): HTMLElement => ({ scrollHeight, clientHeight: 500 }) as HTMLElement
  expect(bottomMoved(box(1500), 1000)).toBe(false)
  expect(bottomMoved(box(1501), 1000)).toBe(false)
  expect(bottomMoved(box(1499), 1000)).toBe(false)
  expect(bottomMoved(box(1502), 1000)).toBe(true)
  expect(bottomMoved(box(1498), 1000)).toBe(true)
  expect(bottomMoved(null, 1000)).toBe(false)
})

it('停手才放:150ms 到了还握着,再过一帧才放', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  vi.advanceTimersByTime(150)
  expect(hold.holding()).toBe(true)
  expect(pin).not.toHaveBeenCalled()
  vi.advanceTimersToNextFrame()
  expect(hold.holding()).toBe(false)
  expect(pin).toHaveBeenCalledTimes(1)
})

it('改成往下滚:立刻恢复跟着,还贴着底的话欠的当场补', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  hold.wheel(spin(10))
  expect(hold.holding()).toBe(false)
  expect(pin).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1000)
  expect(pin).toHaveBeenCalledTimes(1)
})

it('翻远了再往下滚一点:没回到底就不替他贴', () => {
  const { hold, pin, at } = make()
  hold.wheel(spin(-10))
  hold.follow()
  at.stuck = false
  hold.wheel(spin(10))
  vi.advanceTimersByTime(1000)
  expect(pin).not.toHaveBeenCalled()
})

it('斜着滑夹进来的纯横向格:不打断,也不续时', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  hold.wheel(spin(0))
  expect(hold.holding()).toBe(true)
  expect(pin).not.toHaveBeenCalled()
  vi.advanceTimersByTime(100)
  hold.wheel(spin(0))
  vi.advanceTimersByTime(STOP - 100)
  expect(hold.holding()).toBe(false)
  expect(pin).toHaveBeenCalledTimes(1)
})

it('双指捏合不算滚', () => {
  const { hold } = make()
  hold.wheel({ ...spin(-10), ctrlKey: true })
  expect(hold.holding()).toBe(false)
})

it('明确要去最底:欠的作废,同一阵剩下的惯性也不再握住', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  hold.drop()
  expect(hold.holding()).toBe(false)
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(16)
    hold.wheel(spin(-10))
    expect(hold.holding()).toBe(false)
  }
  hold.follow()
  expect(pin).toHaveBeenCalledTimes(1)
  // 惯性停了、人又重新往上滚:这回是新的一滚
  vi.advanceTimersByTime(STOP)
  expect(pin).toHaveBeenCalledTimes(1)
  hold.wheel(spin(-10))
  expect(hold.holding()).toBe(true)
})

it('明确要去最底之后,剩下的惯性停下来以前都算「得按在底上」', () => {
  const { hold } = make()
  hold.wheel(spin(-10))
  expect(hold.homing()).toBe(false)
  hold.drop()
  for (let i = 0; i < 20; i++) {
    vi.advanceTimersByTime(16)
    hold.wheel(spin(-10))
    expect(hold.homing()).toBe(true)
  }
  vi.advanceTimersByTime(STOP)
  expect(hold.homing()).toBe(false)
  hold.wheel(spin(-10))
  expect(hold.homing()).toBe(false)
})

it('计时到了、堵着的那几格在下一帧里才派发:还没停,照旧握着', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  vi.advanceTimersByTime(150)
  hold.wheel(spin(-10, 120))
  vi.advanceTimersByTime(150)
  expect(hold.holding()).toBe(true)
  expect(pin).not.toHaveBeenCalled()
})

it('主线程堵了一阵,剩下的惯性晚到:还是同一阵,照旧按在底上', () => {
  const { hold } = make()
  hold.wheel(spin(-10))
  hold.drop()
  vi.advanceTimersByTime(300)
  hold.wheel(spin(-10, 270)) // 离上一格其实只隔了 30ms
  expect(hold.holding()).toBe(false)
  expect(hold.homing()).toBe(true)
  // 堵着的几格并成了一格、只留最新的时间:计时到了,可堵完的那一帧还没过去
  const c = make().hold
  c.wheel(spin(-10))
  c.drop()
  vi.advanceTimersByTime(150)
  c.wheel(spin(-40))
  expect(c.holding()).toBe(false)
  expect(c.homing()).toBe(true)
  // 先堵住、再发的消息也一样
  const b = make().hold
  b.wheel(spin(-10))
  vi.advanceTimersByTime(300)
  b.drop()
  expect(b.homing()).toBe(false)
  b.wheel(spin(-10, 270))
  expect(b.homing()).toBe(true)
})

it('没在往上滚时去最底:不连累下一次往上滚', () => {
  const { hold } = make()
  hold.drop()
  expect(hold.homing()).toBe(false)
  hold.wheel(spin(-10))
  expect(hold.holding()).toBe(true)
  hold.wheel(spin(10))
  hold.drop()
  hold.wheel(spin(-10))
  expect(hold.holding()).toBe(true)
})

it('滚轮没停就按翻屏键:发消息那次作废了,剩下的惯性重新算往上滚,停手为止都认得出翻过屏', () => {
  const { hold } = make()
  hold.wheel(spin(-10))
  hold.drop()
  expect(hold.homing()).toBe(true)
  hold.page(-1)
  expect([hold.homing(), hold.holding(), hold.paged()]).toEqual([false, true, -1])
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(16)
    hold.wheel(spin(-10))
    expect([hold.homing(), hold.holding(), hold.paged()]).toEqual([false, true, -1])
  }
  vi.advanceTimersByTime(STOP)
  expect([hold.holding(), hold.paged()]).toEqual([false, 0])
  hold.wheel(spin(-10))
  expect(hold.paged()).toBe(0)
})

it('停着按翻屏键:没有惯性可说,不连累下一次滚', () => {
  const { hold } = make()
  hold.page(-1)
  expect([hold.holding(), hold.paged()]).toEqual([false, 0])
  hold.wheel(spin(10))
  expect([hold.holding(), hold.paged()]).toEqual([false, 0])
})

it('往下的惯性没停就往上翻屏:剩下那几格往下的不算改主意', () => {
  const { hold, pin, hush } = make()
  hold.wheel(spin(10))
  hold.page(-1)
  hold.follow()
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(16)
    hold.wheel(spin(10))
    expect([hold.holding(), hold.paged()]).toEqual([true, -1])
  }
  expect(pin).not.toHaveBeenCalled()
  // 也不让它滚,到停手为止
  expect(hush).toHaveBeenCalledTimes(1)
  expect(hush).toHaveBeenLastCalledWith(true)
  vi.advanceTimersByTime(STOP)
  expect(hush).toHaveBeenLastCalledWith(false)
})

it('翻完屏滚轮自己换了方向:人改主意了,从那一格起照滚轮的算', () => {
  const { hold, hush } = make()
  hold.wheel(spin(-10))
  hold.page(-1)
  hold.wheel(spin(10))
  expect([hold.holding(), hold.paged()]).toEqual([false, 0])
  hold.wheel(spin(-10))
  expect([hold.holding(), hold.paged()]).toEqual([true, 0])
  // 顺着翻的那边一直照滚;逆着的那一阵里换了方向,当场就让它滚
  expect(hush).not.toHaveBeenCalledWith(true)
  hold.page(1)
  expect(hush).toHaveBeenLastCalledWith(true)
  hold.wheel(spin(10))
  expect(hush).toHaveBeenLastCalledWith(false)
})

it('往上的惯性没停就往下翻屏:欠的当场补,剩下那几格往上的不再握住', () => {
  const { hold, pin } = make()
  hold.wheel(spin(-10))
  hold.follow()
  hold.page(1)
  expect(pin).toHaveBeenCalledTimes(1)
  hold.wheel(spin(-10))
  expect([hold.holding(), hold.paged()]).toEqual([false, 1])
})

it('翻完屏又去最底:翻屏那一下跟着作废', () => {
  const { hold, hush } = make()
  hold.wheel(spin(10))
  hold.page(-1)
  hold.drop()
  expect([hold.homing(), hold.paged()]).toEqual([false, 0])
  expect(hush).toHaveBeenLastCalledWith(false)
  hold.wheel(spin(-10))
  hold.page(-1)
  hold.drop()
  expect([hold.homing(), hold.paged()]).toEqual([true, 0])
})

it('翻屏派的滚动事件认得出往哪边;别的合成事件不算', () => {
  expect([pageDirOf(pageScrolled(1)), pageDirOf(pageScrolled(-1)), pageDirOf(new Event('scroll'))]).toEqual([1, -1, 0])
})

it('先不认滚轮的滚动区仍然算会滚的那一层,放开以后样式不留痕', () => {
  const el = document.body.appendChild(document.createElement('div'))
  expect(scrollsY(el)).toBe(false)
  el.style.overflowY = 'auto'
  expect(scrollsY(el)).toBe(true)
  el.removeAttribute('style')
  el.style.overflowX = 'hidden'
  const was = el.getAttribute('style')
  wheelDeaf(el, true)
  expect([el.style.overflowY, scrollsY(el)]).toEqual(['hidden', true])
  wheelDeaf(el, false)
  expect(el.getAttribute('style')).toBe(was)
})
